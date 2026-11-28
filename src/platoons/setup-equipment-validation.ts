import { availableParallelism } from 'node:os'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { mapConcurrent } from '../concurrency.js'
import { evaluateSetupEquipmentPairs, type SetupEquipmentPairExample, type SetupEquipmentPairMetrics } from './setup-equipment-fit.js'
import { SETUP_EQUIPMENT_HABITS, setupEquipmentBrFeature, setupEquipmentWeights,
  type SetupEquipmentFit, type SharedSetupEquipmentFit } from './setup-equipment-model.js'
import seed from './setup-equipment-seed.json' with { type: 'json' }
import type { SetupNeuralExamples } from './setup-neural-data.js'
import { runSetupTrainingWorker, setupTrainingWorkerUrl } from './setup-neural-workers.js'

const DAY = 86_400
const TRAIN_DAYS = 120
const WIDTH = SETUP_EQUIPMENT_HABITS

export interface SetupEquipmentComparison extends SetupEquipmentPairExample {
  cap: number
  sideDifference: number
  sameOpponent: boolean
  sameOpponentRoster: boolean
  withheld: boolean
  capMatches: number
}

export interface SetupEquipmentStage {
  from: number
  until: number
  cap: number
}

interface Calibration { intercept: number; slope: number }
interface Example extends SetupEquipmentComparison {
  input: readonly number[]; weight: number; baseline: number; genericLogOdds: number
}
type Family = 'withoutBr' | 'sharedBr' | 'specialists' | 'balancedBr'
interface FitOptions { ridge: number }
interface Variant extends FitOptions { gain: number; limit: number }
interface Sample { from: number; until: number; calibration: Calibration; training: Example[]; validation: Example[] }
interface Fold { kind: 'setup-equipment-fold'; cap: number; transfer: boolean; tuning: Sample; holdout: Sample; publish?: boolean }

const OPTIONS: Record<Family, readonly FitOptions[]> = {
  withoutBr: [{ ridge: 250 }],
  sharedBr: [{ ridge: 160 }],
  specialists: [{ ridge: 125 }, { ridge: 350 }],
  balancedBr: [{ ridge: 100 }, { ridge: 160 }, { ridge: 300 }],
}

const clamp = (value: number, limit: number): number => Math.max(-limit, Math.min(limit, value))
const sigmoid = (logit: number): number => 1 / (1 + Math.exp(-logit))
const cauchy = (value: number, scale: number): number => 1 / (1 + (value / scale) ** 2)
const dot = (features: readonly number[], weights: readonly number[]): number =>
  features.reduce((total, value, index) => total + value * weights[index]!, 0)

function originalFit(cap: number, before: number, transfer: boolean): SetupEquipmentFit {
  return (transfer ? undefined : seed.fits.find(fit => Math.round(fit.cap * 10) === cap && fit.trainedThrough <= before)) ?? seed.transfer
}

function calibrate(data: SetupNeuralExamples, before: number, excludedCap: number): Calibration {
  const samples: number[] = []
  const clans = data.matchRoles!.clans
  for (let match = 0; match < data.startsAt.length; match++) {
    const at = data.startsAt[match]!
    if (at >= before - 26 * DAY && at < before && data.availableAt[match]! < before && data.caps[match] !== excludedCap
      && !data.withheldClans?.has(clans[2 * match]!) && !data.withheldClans?.has(clans[2 * match + 1]!)) samples.push(match)
  }
  let intercept = 0
  let slope = 1
  for (let iteration = 0; iteration < 14; iteration++) {
    let interceptGradient = -0.05 * intercept
    let slopeGradient = -0.05 * (slope - 1)
    let interceptCurvature = 0.05
    let slopeCurvature = 0.05
    let jointCurvature = 0
    for (const match of samples) {
      const margin = data.baseline[match]!
      const probability = sigmoid(intercept + slope * margin)
      const residual = data.winner[match]! - probability
      const variance = probability * (1 - probability)
      interceptGradient += residual
      slopeGradient += residual * margin
      interceptCurvature += variance
      slopeCurvature += variance * margin ** 2
      jointCurvature += variance * margin
    }
    const determinant = interceptCurvature * slopeCurvature - jointCurvature ** 2
    intercept = clamp(intercept + (slopeCurvature * interceptGradient - jointCurvature * slopeGradient) / determinant, 1)
    slope = Math.max(0.3, Math.min(3, slope + (interceptCurvature * slopeGradient - jointCurvature * interceptGradient) / determinant))
  }
  return { intercept, slope }
}

function sample(data: SetupNeuralExamples, rows: readonly SetupEquipmentComparison[], cap: number, from: number, until: number,
  transfer: boolean, tuning: boolean): Sample {
  const excludedCap = transfer ? cap : 0
  const calibration = calibrate(data, from, excludedCap)
  const training: Example[] = []
  const validation: Example[] = []
  for (const row of rows) {
    const earlier = row.earlierAt >= from - TRAIN_DAYS * DAY && row.laterAt < from && row.resultsAvailableAt < from
      && row.cap !== excludedCap && !row.withheld
    const later = row.earlierAt >= from && row.laterAt < until && row.resultsAvailableAt < until
      && (tuning ? !row.withheld && row.cap !== excludedCap : row.cap === cap)
    if (!earlier && !later) continue
    const original = originalFit(row.cap, from, transfer)
    const baseline = row.sideDifference * calibration.intercept + calibration.slope * row.incumbentDifference
    const raw = (reference: SetupEquipmentFit) => reference.blend * calibration.slope / reference.baselineSlope
      * dot(row.difference, reference.weights)
    const logOdds = (reference: SetupEquipmentFit, value: number) =>
      baseline + clamp(value, reference.maxPairLogit * calibration.slope / reference.baselineSlope)
    const genericRaw = raw(seed.transfer)
    const input = transfer ? [...row.difference.slice(0, 3), 0, 0, 0] : row.difference
    const weight = cauchy(baseline, 0.8) * 2 ** ((row.earlierAt - from) / (45 * DAY))
    const example = { ...row, capMatches: transfer ? 0 : row.capMatches, baseline, input, weight,
      genericLogOdds: logOdds(seed.transfer, genericRaw),
      incumbentLogOdds: logOdds(original, raw(original)) }
    if (earlier) training.push(example)
    else validation.push(example)
  }
  return { from, until, calibration, training, validation }
}

function fit(rows: readonly Example[], cap: number, family: Family, options: FitOptions): number[] {
  const balanced = family === 'balancedBr'
  const dynamic = family === 'sharedBr' || balanced
  const columns = WIDTH * (dynamic ? 2 : 1)
  const caps = new Map<number, number>()
  const sums = Array<number>(columns).fill(0)
  const raw = rows.map(row => {
    caps.set(row.cap, (caps.get(row.cap) ?? 0) + 1)
    const br = setupEquipmentBrFeature(row.cap / 10)
    const input = dynamic ? [...row.input, ...row.input.map(value => value * br)] : row.input
    for (let column = 0; column < columns; column++) {
      const value = balanced ? input[column]! : row.input[column % WIDTH]!
      sums[column]! += value ** 2
    }
    return { row, input }
  })
  const scales = sums.map(sum => Math.max(0.015, Math.sqrt(sum / Math.max(1, rows.length))))
  const meanCaps = rows.length / Math.max(1, caps.size)
  const training = raw.map(({ row, input }) => ({ row, input: input.map((value, column) => value / scales[column]!),
    weight: row.weight * (balanced ? Math.sqrt(meanCaps / caps.get(row.cap)!)
      : family === 'specialists' ? 0.18 + 0.82 * cauchy((row.cap - cap) / 10, 0.9) : 1) }))
  const penalties = Array.from({ length: columns }, (_, index) => options.ridge * (index < WIDTH ? 1 : 2.25))
  const weights = penalties.map(() => 0)
  const iterations = balanced ? 72 : 65
  const rate = balanced ? 0.17 : 0.19
  for (let iteration = 0; iteration < iterations; iteration++) {
    const gradient = weights.map((weight, index) => -penalties[index]! * weight)
    const curvature = penalties.slice()
    for (const { row, input, weight } of training) {
      const p = sigmoid(row.genericLogOdds + dot(input, weights))
      const residual = weight * (Number(row.firstWon) - p)
      const variance = weight * p * (1 - p)
      for (let index = 0; index < weights.length; index++) {
        gradient[index]! += residual * input[index]!
        curvature[index]! += variance * input[index]! ** 2
      }
    }
    for (let index = 0; index < weights.length; index++) {
      weights[index] = clamp(weights[index]! + rate * gradient[index]! / curvature[index]!, 0.8)
    }
  }
  const result = Array<number>(2 * WIDTH).fill(0)
  for (const [index, weight] of weights.entries()) {
    result[index] = weight / scales[index]!
  }
  return result
}

function predict(row: Example, model: SharedSetupEquipmentFit, slope: number): number {
  const { weights, maxDelta } = setupEquipmentWeights(model, row.cap / 10, row.capMatches)
  return row.baseline + slope * clamp(dot(row.input, weights), maxDelta)
}

function measure({ from, until, calibration }: Sample, rows: readonly Example[], model: SharedSetupEquipmentFit): SetupEquipmentPairMetrics {
  return evaluateSetupEquipmentPairs(rows, from, until, row => predict(row, model, calibration.slope))
}

function makeFit({ from, until, calibration }: Sample, weights: readonly number[], variant: Variant): SharedSetupEquipmentFit {
  const original = seed.transfer
  const scale = calibration.slope / original.baselineSlope
  return { trainedThrough: from, validatedThrough: until, blend: 1, baselineSlope: calibration.slope,
    maxPairLogit: variant.limit * scale,
    weights: original.weights.map((weight, index) => weight * original.blend * scale + weights[index]! * variant.gain),
    brWeights: weights.slice(WIDTH, 2 * WIDTH).map(weight => weight * variant.gain) }
}

const improvement = ({ referenceLoss, candidateLoss }: SetupEquipmentPairMetrics): number =>
  referenceLoss === null || candidateLoss === null ? 0 : referenceLoss - candidateLoss

function fitFamily({ cap, tuning, holdout }: Fold, family: Family) {
  const grid = OPTIONS[family]
  let selected: Variant = { ...grid[0]!, gain: 0.65, limit: 0.32 }
  let lift = 0
  const tuningAtCap = family === 'specialists' ? tuning.validation.filter(row => row.cap === cap) : []
  const tuningRows = (tuningAtCap.length >= 80 ? tuningAtCap : tuning.validation)
    .map(row => ({ ...row, incumbentLogOdds: row.genericLogOdds }))
  if (tuning.training.length >= 200) {
    const gains = family === 'balancedBr' ? [0.65, 1, 1.25] : [0.65, 1]
    const limits = family === 'balancedBr' ? [0.2, 0.32, 0.42, 0.52, 0.65] : [0.2, 0.32, 0.42]
    for (const options of grid) {
      const fitted = fit(tuning.training, cap, family, options)
      for (const gain of gains) {
        for (const limit of limits) {
          const variant = { ...options, gain, limit }
          const estimate = improvement(measure(tuning, tuningRows, makeFit(tuning, fitted, variant)))
          if (estimate > lift) { selected = variant; lift = estimate }
        }
      }
    }
  }
  const weights = fit(holdout.training, cap, family, selected)
  return { family, selected, training: holdout.training.length, tuning: tuningRows.length, tuningLift: lift,
    model: makeFit(holdout, weights, selected) }
}

function compare(holdout: Sample, model: SharedSetupEquipmentFit, rows = holdout.validation) {
  const report = (where: (row: Example) => boolean) => measure(holdout, rows.filter(where), model)
  const all = report(() => true)
  const close = report(row => Math.abs(row.incumbentLogOdds) <= Math.LN2)
  const withheld = report(row => row.withheld)
  const rematch = report(row => row.sameOpponent)
  return { all, close, withheld, rematch }
}

function compareFold(fold: Fold) {
  const current = fitFamily(fold, 'sharedBr')
  const balanced = fold.transfer ? current : fitFamily(fold, 'balancedBr')
  const { weights, brWeights, maxPairLogit } = current.model
  const adaptive: SharedSetupEquipmentFit = { ...balanced.model, cold: { weights, brWeights, maxPairLogit } }
  const families: Family[] = fold.publish ? [] : fold.transfer ? ['withoutBr'] : ['withoutBr', 'specialists']
  const fits = [current, ...families.map(family => fitFamily(fold, family))]
    .map(({ model, ...fit }) => ({ ...fit, ...compare(fold.holdout, model), ...(fold.publish ? { model } : {}) }))
  const comparisonRows = fold.holdout.validation.map(row => ({ ...row,
    incumbentLogOdds: predict(row, current.model, fold.holdout.calibration.slope) }))
  return { cap: fold.cap / 10, transfer: fold.transfer, fits, upgrade: compare(fold.holdout, adaptive, comparisonRows),
    ...(fold.publish ? { adaptive: { model: adaptive, training: balanced.training, selected: balanced.selected } } : {}) }
}

function aggregate(fits: readonly ReturnType<typeof compare>[], scope: 'all' | 'close' | 'withheld' | 'rematch') {
  const metrics = fits.map(fit => fit[scope])
  const pairs = metrics.reduce((sum, fold) => sum + fold.pairs, 0)
  const average = (value: (fold: SetupEquipmentPairMetrics) => number | null) => pairs === 0 ? null
    : metrics.reduce((sum, fold) => sum + fold.pairs * (value(fold) ?? 0), 0) / pairs
  return { pairs, referenceLoss: average(fold => fold.referenceLoss), loss: average(fold => fold.candidateLoss),
    lift: average(improvement), weightedUpper: average(fold => fold.upper95),
    correctPickChange: metrics.reduce((sum, fold) => sum + fold.corrected - fold.regressed, 0) }
}

export async function validateSetupEquipmentByBr(data: SetupNeuralExamples, rows: readonly SetupEquipmentComparison[],
  stages: readonly SetupEquipmentStage[], cutoff: number, threads = availableParallelism()) {
  const observedCaps = [...new Set(rows.map(row => row.cap))].sort((a, b) => a - b)
  const jobs: Fold[] = []
  for (const cap of observedCaps) {
    const stage = stages.findLast(({ from, until, cap: code }) => code === cap && rows.some(row => row.cap === cap
      && row.earlierAt >= from && row.laterAt < Math.min(until, cutoff) && row.resultsAvailableAt < Math.min(until, cutoff)))
    if (!stage) continue
    const until = Math.min(stage.until, cutoff)
    for (const transfer of [false, true]) {
      const from = stage.from + (transfer ? 0 : 2 * DAY)
      if (from >= until) continue
      const tuning = sample(data, rows, cap, from - (transfer ? 3 : 1.5) * DAY, from, transfer, true)
      const holdout = sample(data, rows, cap, from, until, transfer, false)
      jobs.push({ kind: 'setup-equipment-fold', cap, transfer, tuning, holdout })
    }
  }
  const finalTuning = sample(data, rows, 0, cutoff - 3 * DAY, cutoff, false, true)
  const finalTraining = sample(data, rows, 0, cutoff - 1, cutoff, false, false)
  jobs.push({ kind: 'setup-equipment-fold', cap: 0, transfer: false, tuning: finalTuning, holdout: finalTraining, publish: true })
  const workerUrl = setupTrainingWorkerUrl(import.meta.url)
  const workers = Math.min(threads, jobs.length)
  const results = await mapConcurrent(jobs, workers, fold => runSetupTrainingWorker<ReturnType<typeof compareFold>>(workerUrl, fold))
  const final = results.pop()!
  const modeSummary = (transfer: boolean) => (['withoutBr', 'sharedBr', 'specialists'] as const).flatMap(family => {
    const fits = results.filter(fold => fold.transfer === transfer).flatMap(fold => fold.fits.filter(fit => fit.family === family))
    return fits.length === 0 ? [] : [{ family, all: aggregate(fits, 'all'), close: aggregate(fits, 'close'),
      withheld: aggregate(fits, 'withheld'), rematch: aggregate(fits, 'rematch'), worstLossChange: Math.max(...fits.map(fit => -improvement(fit.all))) }]
  })
  const normal = modeSummary(false)
  const transfer = modeSummary(true)
  const upgradeSummary = (transfer: boolean) => {
    const fits = results.filter(fold => fold.transfer === transfer).map(fold => fold.upgrade)
    return { all: aggregate(fits, 'all'), close: aggregate(fits, 'close'), withheld: aggregate(fits, 'withheld'),
      rematch: aggregate(fits, 'rematch'), worstLossChange: fits.reduce((worst, fit) => Math.max(worst, -improvement(fit.all)), 0) }
  }
  const upgrade = { normal: upgradeSummary(false), transfer: upgradeSummary(true) }
  const known = upgrade.normal
  const unseen = upgrade.transfer
  const upgradePassed = known.all.pairs >= 500 && (known.all.lift ?? 0) > 0 && (known.close.lift ?? 0) > 0
    && (known.withheld.lift ?? 0) > 0 && known.close.correctPickChange >= 0 && known.worstLossChange <= 0.0015
    && unseen.all.pairs >= 500 && (unseen.all.lift ?? -Infinity) >= -1e-12 && unseen.close.correctPickChange >= 0
  const qualifies = (summary: ReturnType<typeof modeSummary>) => summary.some(fit => fit.family === 'sharedBr'
    && fit.all.pairs >= 500 && (fit.all.weightedUpper ?? Infinity) < 0 && (fit.close.lift ?? 0) > 0
    && (fit.withheld.lift ?? 0) > 0 && fit.worstLossChange <= 0.002)
  const shared = qualifies(normal) && qualifies(transfer) && final.fits[0]!.training >= 400 ? final.fits[0]!.model : undefined
  const adaptive = shared && upgradePassed && final.adaptive && final.adaptive.training >= 400 ? final.adaptive : undefined
  return { workers, observedCaps: observedCaps.map(cap => cap / 10), normal, transfer, upgrade, folds: results,
    published: adaptive ?? { ...final.fits[0]!, model: shared ?? null } }
}

if (!isMainThread && (workerData as Partial<Fold> | null)?.kind === 'setup-equipment-fold') parentPort!.postMessage(compareFold(workerData as Fold))
