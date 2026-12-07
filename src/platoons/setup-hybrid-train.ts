import { availableParallelism } from 'node:os'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { PLATOON_SIZE } from './plan.js'
import { evaluateSetupGbdt, trainSetupGbdt, type SetupGbdtModel, type SetupGbdtTrainOptions } from './setup-gbdt.js'
import type { SetupNeuralExamples } from './setup-neural-data.js'
import {
  SETUP_NEURAL_FEATURES, SETUP_NEURAL_TRANSFER_ASSIGN_INPUTS, SETUP_NEURAL_TRANSFER_PLAYER_INPUTS,
  SETUP_NEURAL_V10_ASSIGN_INPUTS, SETUP_NEURAL_V9_PLAYER_INPUTS, setupNeuralPlayerSupported,
} from './setup-neural-features.js'
import {
  boundSetupNeuralAdjustment, compatibleSetupNeuralModel, quantizeSetupNeuralFeature, SETUP_NEURAL_FEATURE_QUANTIZATION,
  SETUP_NEURAL_HYBRID_VERSION, setupNeuralAdjustment, supportsSetupNeuralCap, usesSetupNeuralBrHistory, usesSetupOpening,
  validSetupNeuralModel, type SetupHybridComponent, type SetupNeuralModel, type SetupNeuralWeights,
} from './setup-neural-model.js'
import { fitSetupPairOrderIntercept, frozenPairIndices, setupFrozenPairControls, setupPairLogit, teamWon } from './setup-neural-pairs.js'
import { setupSharedArray, setupTrainingWorkerUrl } from './setup-neural-workers.js'

const DAY = 86_400
const SIX_HOURS = DAY / 4
const SEATS = 2 * PLATOON_SIZE
const MIN_TRAINING = 4_000
const MIN_TUNING = 1_200
const MIN_HOLDOUT = 500
const MIN_HOLDOUT_DAYS = 3
const MIN_TARGET_MATCHES = 30
const MIN_RESERVED_MATCHES = 100
const MIN_CAP_PAIRS = 80
const MIN_IMPROVEMENT = 0.0001
const PAIR_TUNING_WEIGHT = 0.3
const LATE_REPLAY_WEIGHT = 0.25
const GBDT_WEIGHTS = [0, 0.2, 0.35, 0.5, 0.65, 0.75, 0.85, 1] as const
const BLENDS = [0.25, 0.4, 0.55, 0.7, 0.85, 1] as const
const ASSIGNMENT_BLENDS = [0.0625, 0.1, 0.16, ...BLENDS] as const
const BATCH_SIZE = 192

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
const sigmoid = (logit: number) => 1 / (1 + Math.exp(-logit))
const logLoss = (target: number, logit: number) => Math.max(0, logit) + Math.log1p(Math.exp(-Math.abs(logit))) - target * logit
const round6 = (value: number) => Math.round(1e6 * value) / 1e6

interface Calibration { intercept: number; slope: number }
type GbdtSpec = SetupGbdtTrainOptions & { downweightLate?: boolean }

interface AssignmentTuningSeats {
  features: Float32Array
  support: Uint8Array
}

interface AssignmentTuningPair {
  base: number
  target: number
  weight: number
}

interface AssignmentTuning extends AssignmentTuningSeats {
  pairs: AssignmentTuningPair[]
  slope: number
}

interface Mlp2Options {
  h1: number
  h2: number
  epochs: number
  learningRate: number
  weightDecay: number
  maxAdjustment: number
  halfLifeDays: number | null
  seed: number
  activation: 'tanh' | 'silu'
  linear: boolean
  downweightLate?: boolean
}

interface Mlp2Work {
  kind: 'setup-hybrid-mlp2'
  id: number
  features: Float32Array
  width: number
  columns: readonly number[]
  means: readonly number[]
  scales: readonly number[]
  support: Uint8Array
  winner: Uint8Array
  startsAt: Uint32Array
  baseOffset: Float64Array
  trainIndices: Uint32Array
  matchWeights?: Float32Array
  tuneIndices: Uint32Array
  assignmentTuning?: AssignmentTuningSeats
  tuneStartsAt: number
  calibration: Calibration
  options: Mlp2Options
}

interface GbdtWork {
  kind: 'setup-hybrid-gbdt'
  id: number
  features: Float32Array
  width: number
  columns: readonly number[]
  support: Uint8Array
  winner: Uint8Array
  startsAt: Uint32Array
  baseOffset: Float64Array
  trainIndices: Uint32Array
  matchWeights?: Float32Array
  tuneIndices: Uint32Array
  assignmentTuning?: AssignmentTuningSeats
  tuneStartsAt: number
  calibration: Calibration
  options: SetupGbdtTrainOptions
}

interface ScoreWork {
  kind: 'setup-hybrid-score'
  model: SetupNeuralModel
  features: Float32Array
  support: Uint8Array
  caps: Uint8Array
  width: number
  indices: Uint32Array
  offset: number
  stride: number
  output: Float64Array
  baseline?: Float32Array
}

interface ComponentCandidate {
  id: number
  family: 'mlp' | 'gbdt'
  mlp?: SetupNeuralWeights
  gbdt?: SetupGbdtModel
  /** Per-seat predictions for tuning matches, followed by both sides of each frozen assignment pair. */
  tuneSeats: Float32Array
  tuneLoss: number
}

export interface SetupHybridMetric {
  count: number
  referenceLoss: number | null
  candidateLoss: number | null
  referenceAccuracy: number | null
  candidateAccuracy: number | null
  difference: number | null
  upper95: number | null
  days: number
  improvedDays: number
}

export interface SetupHybridTrainOptions {
  threads?: number
  holdoutDays?: number
  tuningDays?: number
  playerOnly?: boolean
  transferWithoutBrHistory?: boolean
  requireSquadronHoldout?: boolean
  /** When true, trains on all data up to `now` (last `tuningDays` as tuning) for production publishing. */
  publish?: boolean
  benchmark?: SetupNeuralModel | null
  previous?: SetupNeuralModel | null
}

export interface SetupHybridTrainResult {
  model: SetupNeuralModel | null
  adopted: boolean
  reason: 'adopted' | 'published' | 'insufficient-history' | 'insufficient-new-results' | 'no-improvement'
  trainingCount: number
  tuningCount: number
  holdoutCount: number
  fitCount: number
  workers: number
  split: {
    tuningStartsAt: number
    holdoutStartsAt: number
    earlierLabelsFromReservedSquadrons: number
    delayedTrainingLabels: number
    trainingLabelsMoreThanOneDayLate: number
  }
  evaluation: {
    all: SetupHybridMetric
    cap: SetupHybridMetric
    clan: SetupHybridMetric
    playerOnly: SetupHybridMetric
    capSameRoster: SetupHybridMetric
    capCloseSameRoster: SetupHybridMetric
    capSameOpponentRoster: SetupHybridMetric
    capSameOpponentAssignment: SetupHybridMetric
    capDistinctMatchPairs: number
    assignmentSameRoster: SetupHybridMetric
    reserved?: { squadrons: number; all: SetupHybridMetric; cap: SetupHybridMetric; playerOnly: SetupHybridMetric; capSameRoster: SetupHybridMetric }
    benchmark?: SetupHybridMetric
    benchmarkReserved?: SetupHybridMetric
    previous?: SetupHybridMetric
    previousCap?: SetupHybridMetric
    previousClan?: SetupHybridMetric
    previousReserved?: SetupHybridMetric
    previousReservedCap?: SetupHybridMetric
    previousCapSameRoster?: SetupHybridMetric
    previousCapCloseSameRoster?: SetupHybridMetric
    previousCapSameOpponentAssignment?: SetupHybridMetric
  } | null
}

function calibrate(winner: Uint8Array, indices: ArrayLike<number>, baseOffset: Float64Array, pred?: Float64Array, blend = 1): Calibration {
  let intercept = 0
  let slope = 1
  for (let iteration = 0; iteration < 14; iteration++) {
    let gA = 0.01 * intercept
    let gB = 0.01 * (slope - 1)
    let hAA = 0.01
    let hBB = 0.01
    let hAB = 0
    for (let i = 0; i < indices.length; i++) {
      const m = indices[i]!
      const raw = baseOffset[m]! + blend * (pred?.[m] ?? 0)
      const prob = sigmoid(intercept + slope * raw)
      const err = prob - winner[m]!
      const cur = prob * (1 - prob)
      gA += err
      gB += err * raw
      hAA += cur
      hBB += cur * raw * raw
      hAB += cur * raw
    }
    const det = hAA * hBB - hAB * hAB
    const nextA = clamp(intercept - (hBB * gA - hAB * gB) / det, -2, 2)
    const nextB = clamp(slope - (hAA * gB - hAB * gA) / det, 0.05, 4)
    if (Math.abs(intercept - nextA) + Math.abs(slope - nextB) < 1e-7) break
    intercept = nextA
    slope = nextB
  }
  return { intercept, slope }
}

function calibrateSubset(winner: Uint8Array, indices: ArrayLike<number>, baseOffset: Float64Array, pred: Float64Array, blend: number): Calibration {
  let intercept = 0
  let slope = 1
  for (let iteration = 0; iteration < 14; iteration++) {
    let gA = 0.01 * intercept
    let gB = 0.01 * (slope - 1)
    let hAA = 0.01
    let hBB = 0.01
    let hAB = 0
    for (let i = 0; i < indices.length; i++) {
      const m = indices[i]!
      const raw = baseOffset[m]! + blend * pred[i]!
      const prob = sigmoid(intercept + slope * raw)
      const err = prob - winner[m]!
      const cur = prob * (1 - prob)
      gA += err
      gB += err * raw
      hAA += cur
      hBB += cur * raw * raw
      hAB += cur * raw
    }
    const det = hAA * hBB - hAB * hAB
    const nextA = clamp(intercept - (hBB * gA - hAB * gB) / det, -2, 2)
    const nextB = clamp(slope - (hAA * gB - hAB * gA) / det, 0.05, 4)
    if (Math.abs(intercept - nextA) + Math.abs(slope - nextB) < 1e-7) break
    intercept = nextA
    slope = nextB
  }
  return { intercept, slope }
}

function computeNorm(features: Float32Array, width: number, columns: readonly number[], support: Uint8Array, trainIndices: ArrayLike<number>) {
  const d = columns.length
  const sums = new Float64Array(d)
  const squares = new Float64Array(d)
  let count = 0
  for (let i = 0; i < trainIndices.length; i++) {
    const first = trainIndices[i]! * SEATS
    for (let s = 0; s < SEATS; s++) {
      const seat = first + s
      if (!support[seat]) continue
      count++
      const off = seat * width
      for (let j = 0; j < d; j++) {
        const val = features[off + columns[j]!]!
        sums[j] = sums[j]! + val
        squares[j] = squares[j]! + val * val
      }
    }
  }
  const means = Array.from(sums, sum => round6(count ? sum / count : 0))
  const scales = Array.from(squares, (sq, j) => round6(Math.sqrt(Math.max(1e-4, count ? sq / count - means[j]! ** 2 : 1))))
  return { means, scales }
}

function runMlp2Worker(work: Mlp2Work): ComponentCandidate {
  const { width, columns, means, scales, winner, startsAt, baseOffset, trainIndices, matchWeights,
    tuneIndices, tuneStartsAt, calibration, options } = work
  const d = columns.length
  const nTrain = trainIndices.length
  const nTune = tuneIndices.length
  const q = SETUP_NEURAL_FEATURE_QUANTIZATION

  const quantizeSubset = (source: AssignmentTuningSeats, count: number, indices?: ArrayLike<number>) => {
    const norm = new Int8Array(count * SEATS * d)
    const sup = new Uint8Array(count * SEATS)
    for (let i = 0; i < count; i++) {
      const gFirst = (indices?.[i] ?? i) * SEATS
      const lFirst = i * SEATS
      for (let s = 0; s < SEATS; s++) {
        const gSeat = gFirst + s
        if (!source.support[gSeat]) continue
        const lSeat = lFirst + s
        sup[lSeat] = 1
        const srcOff = gSeat * width
        const dstOff = lSeat * d
        for (let j = 0; j < d; j++) {
          norm[dstOff + j] = quantizeSetupNeuralFeature(source.features[srcOff + columns[j]!]!, means[j]!, scales[j]!)
        }
      }
    }
    return { norm, sup }
  }
  const { norm: trainNorm, sup: trainSup } = quantizeSubset(work, nTrain, trainIndices)
  const { norm: tuneNorm, sup: tuneSup } = quantizeSubset(work, nTune, tuneIndices)

  let rng = options.seed | 0
  const rand = () => {
    rng ^= rng << 13
    rng ^= rng >>> 17
    rng ^= rng << 5
    return (rng >>> 0) / 0x1_0000_0000
  }

  const { h1, h2, maxAdjustment } = options
  const b1S = d * h1
  const w2S = b1S + h1
  const b2S = w2S + h1 * h2
  const outS = b2S + h2
  const linS = outS + h2
  const pCount = linS + (options.linear ? d : 0)
  const params = new Float64Array(pCount)
  const s1 = Math.sqrt(2 / (d + h1))
  const s2 = Math.sqrt(2 / (h1 + h2))
  for (let i = 0; i < b1S; i++) params[i] = (2 * rand() - 1) * s1
  for (let i = w2S; i < b2S; i++) params[i] = (2 * rand() - 1) * s2

  const grad = new Float64Array(pCount)
  const m1 = new Float64Array(pCount)
  const m2 = new Float64Array(pCount)
  const z1 = new Float64Array(SEATS * h1)
  const a1 = new Float64Array(SEATS * h1)
  const z2 = new Float64Array(SEATS * h2)
  const a2 = new Float64Array(SEATS * h2)
  const adjArr = new Float64Array(SEATS)
  const dh1 = new Float64Array(h1)
  const useSilu = options.activation === 'silu'
  const act = (x: number) => useSilu ? x / (1 + Math.exp(-x)) : Math.tanh(x)
  const dAct = (x: number, y: number) => {
    if (!useSilu) return 1 - y * y
    const s = sigmoid(x)
    return s * (1 + x * (1 - s))
  }

  const forwardSeat = (norm: Int8Array, sup: Uint8Array, seat: number, ci: number): number => {
    if (!sup[seat]) {
      adjArr[ci] = 0
      return 0
    }
    const off = seat * d
    let raw = 0
    if (options.linear) {
      for (let j = 0; j < d; j++) raw += norm[off + j]! * params[linS + j]!
      raw /= q
    }
    const o1 = ci * h1
    const o2 = ci * h2
    for (let u = 0; u < h1; u++) {
      let inner = 0
      const ws = u * d
      for (let j = 0; j < d; j++) inner += norm[off + j]! * params[ws + j]!
      const zv = params[b1S + u]! + inner / q
      z1[o1 + u] = zv
      a1[o1 + u] = act(zv)
    }
    for (let v = 0; v < h2; v++) {
      let inner = params[b2S + v]!
      const ws = w2S + v * h1
      for (let u = 0; u < h1; u++) inner += a1[o1 + u]! * params[ws + u]!
      z2[o2 + v] = inner
      const av = act(inner)
      a2[o2 + v] = av
      raw += av * params[outS + v]!
    }
    const out = boundSetupNeuralAdjustment(raw, maxAdjustment)
    adjArr[ci] = out
    return out
  }

  const backwardSeat = (seat: number, ci: number, err: number): void => {
    if (!trainSup[seat]) return
    const off = seat * d
    const o1 = ci * h1
    const o2 = ci * h2
    const se = err * (1 - (adjArr[ci]! / maxAdjustment) ** 2)
    if (options.linear) {
      const fe = se / q
      for (let j = 0; j < d; j++) grad[linS + j] = grad[linS + j]! + fe * trainNorm[off + j]!
    }
    dh1.fill(0)
    for (let v = 0; v < h2; v++) {
      const av = a2[o2 + v]!
      const dz2 = se * dAct(z2[o2 + v]!, av) * params[outS + v]!
      grad[outS + v] = grad[outS + v]! + se * av
      grad[b2S + v] = grad[b2S + v]! + dz2
      const ws = w2S + v * h1
      for (let u = 0; u < h1; u++) {
        grad[ws + u] = grad[ws + u]! + dz2 * a1[o1 + u]!
        dh1[u] = dh1[u]! + dz2 * params[ws + u]!
      }
    }
    for (let u = 0; u < h1; u++) {
      const dz1 = dh1[u]! * dAct(z1[o1 + u]!, a1[o1 + u]!)
      grad[b1S + u] = grad[b1S + u]! + dz1
      const fe = dz1 / q
      const ws = u * d
      for (let j = 0; j < d; j++) grad[ws + j] = grad[ws + j]! + fe * trainNorm[off + j]!
    }
  }

  const order = Int32Array.from({ length: nTrain }, (_, i) => i)
  const mWeights = new Float64Array(nTrain)
  for (let i = 0; i < nTrain; i++) {
    const m = trainIndices[i]!
    const recency = options.halfLifeDays === null ? 1 : 2 ** ((startsAt[m]! - tuneStartsAt) / (DAY * options.halfLifeDays))
    mWeights[i] = (matchWeights?.[m] ?? 1) * recency
  }
  const totalSteps = options.epochs * Math.ceil(nTrain / BATCH_SIZE)
  let step = 0
  let bestTuneLoss = Infinity
  const bestParams = new Float64Array(pCount)

  for (let epoch = 0; epoch < options.epochs; epoch++) {
    for (let i = nTrain - 1; i > 0; i--) {
      const j = Math.floor((i + 1) * rand())
      const tmp = order[i]!
      order[i] = order[j]!
      order[j] = tmp
    }
    for (let s0 = 0; s0 < nTrain; s0 += BATCH_SIZE) {
      const s1 = Math.min(nTrain, s0 + BATCH_SIZE)
      let totalWeight = 0
      for (let k = s0; k < s1; k++) {
        const li = order[k]!
        const m = trainIndices[li]!
        const first = li * SEATS
        let corr = 0
        for (let s = 0; s < SEATS; s++) corr += (s < PLATOON_SIZE ? 1 : -1) * forwardSeat(trainNorm, trainSup, first + s, s)
        const logit = calibration.intercept + calibration.slope * (baseOffset[m]! + corr)
        const weight = mWeights[li]!
        const err = weight * calibration.slope * (sigmoid(logit) - winner[m]!)
        for (let s = 0; s < SEATS; s++) backwardSeat(first + s, s, s < PLATOON_SIZE ? err : -err)
        totalWeight += weight
      }
      step++
      const lr = options.learningRate * (0.05 + 0.95 * 0.5 * (1 + Math.cos(Math.PI * step / totalSteps)))
      const c1 = 1 - 0.9 ** step
      const c2 = 1 - 0.999 ** step
      for (let i = 0; i < pCount; i++) {
        const isBias = (i >= b1S && i < w2S) || (i >= b2S && i < outS)
        const gv = grad[i]! / totalWeight
        m1[i] = 0.9 * m1[i]! + 0.1 * gv
        m2[i] = 0.999 * m2[i]! + 0.001 * gv * gv
        if (!isBias) params[i] = params[i]! * (1 - lr * options.weightDecay)
        params[i] = params[i]! - (lr * m1[i]! / c1) / (Math.sqrt(m2[i]! / c2) + 1e-8)
      }
      grad.fill(0)
    }
    if (nTune > 0) {
      let tLoss = 0
      for (let i = 0; i < nTune; i++) {
        const m = tuneIndices[i]!
        const first = i * SEATS
        let corr = 0
        for (let s = 0; s < SEATS; s++) corr += (s < PLATOON_SIZE ? 1 : -1) * forwardSeat(tuneNorm, tuneSup, first + s, 0)
        tLoss += logLoss(winner[m]!, calibration.intercept + calibration.slope * (baseOffset[m]! + corr))
      }
      tLoss /= nTune
      if (tLoss < bestTuneLoss) {
        bestTuneLoss = tLoss
        bestParams.set(params)
      }
    } else {
      bestParams.set(params)
    }
  }
  for (let i = 0; i < pCount; i++) params[i] = round6(bestParams[i]!)

  const pairSeats = work.assignmentTuning?.support.length ?? 0
  const tuneSeats = new Float32Array(nTune * SEATS + pairSeats)
  for (let i = 0; i < nTune; i++) {
    const first = i * SEATS
    for (let s = 0; s < SEATS; s++) tuneSeats[first + s] = forwardSeat(tuneNorm, tuneSup, first + s, 0)
  }
  if (work.assignmentTuning) {
    const { norm, sup } = quantizeSubset(work.assignmentTuning, pairSeats / SEATS)
    for (let s = 0; s < pairSeats; s++) tuneSeats[nTune * SEATS + s] = forwardSeat(norm, sup, s, 0)
  }
  const mlp: SetupNeuralWeights = {
    inputWeights: Array.from(params.subarray(0, b1S)),
    hiddenBias: Array.from(params.subarray(b1S, w2S)),
    hidden2Weights: Array.from(params.subarray(w2S, b2S)),
    hidden2Bias: Array.from(params.subarray(b2S, outS)),
    outputWeights: Array.from(params.subarray(outS, linS)),
    activation: options.activation,
    maxAdjustment,
    ...(options.linear ? { linearWeights: Array.from(params.subarray(linS)) } : {}),
  }
  return { id: work.id, family: 'mlp', mlp, tuneSeats, tuneLoss: bestTuneLoss }
}

function runGbdtWorker(work: GbdtWork): ComponentCandidate {
  const result = trainSetupGbdt({
    features: work.features, width: work.width, columns: work.columns, support: work.support,
    winner: work.winner, startsAt: work.startsAt, baseOffset: work.baseOffset,
      trainIndices: work.trainIndices, ...(work.matchWeights ? { matchWeights: work.matchWeights } : {}), tuneIndices: work.tuneIndices,
      tuneStartsAt: work.tuneStartsAt, calibration: work.calibration,
  }, { ...work.options, skipAllMatchPredictions: true })
  const pairs = work.assignmentTuning
  let tuneSeats = result.tuneSeatPredictions
  if (pairs) {
    const offset = tuneSeats.length
    tuneSeats = new Float32Array(offset + pairs.support.length)
    tuneSeats.set(result.tuneSeatPredictions)
    for (let s = 0; s < pairs.support.length; s++) {
      if (pairs.support[s]) tuneSeats[offset + s] = evaluateSetupGbdt(result.model, pairs.features, s * work.width)
    }
  }
  return { id: work.id, family: 'gbdt', gbdt: result.model, tuneSeats, tuneLoss: result.bestTuneLoss }
}

function runScoreWorker(work: ScoreWork): null {
  const { model, features, support, caps, width, indices, offset, stride, output, baseline } = work
  for (let i = offset; i < indices.length; i += stride) {
    const m = indices[i]!
    const first = m * SEATS
    const cap = caps[m]! / 10
    let diff = 0
    for (let s = 0; s < SEATS; s++) {
      const off = (first + s) * width
      diff += (s < PLATOON_SIZE ? 1 : -1) * setupNeuralAdjustment(model, features.subarray(off, off + width), !!support[first + s], cap)
    }
    output[m] = (baseline ? baseline[m]! : 0) + diff
  }
  return null
}

/**
 * Selects the best hybrid ensemble using exact seat-level `evaluateHybridComponent` semantics
 * (`blend * boundSetupNeuralAdjustment(w * gbdt + (1 - w) * mlp, maxAdjustment)`).
 */
function selectHybridComponent(
  candidates: readonly ComponentCandidate[], columns: readonly number[], means: readonly number[], scales: readonly number[],
  maxAdjustment: number, winner: Uint8Array, tuneIndices: Uint32Array, baseOffset: Float64Array,
  assignment?: AssignmentTuning,
): { component: SetupHybridComponent; lossChange: number } {
  const nTune = tuneIndices.length
  const pairCount = assignment?.pairs.length ?? 0
  const count = nTune + pairCount
  const baseCal = calibrate(winner, tuneIndices, baseOffset)
  let baseLoss = 0
  for (const match of tuneIndices) baseLoss += logLoss(winner[match]!, baseCal.intercept + baseCal.slope * baseOffset[match]!)
  baseLoss /= nTune
  const pairMass = assignment?.pairs.reduce((sum, pair) => sum + pair.weight, 0) ?? 0
  const pairChange = (differences: Float64Array, blend: number): number => {
    if (!assignment) return 0
    let change = 0
    for (let i = 0; i < pairCount; i++) {
      const { base, target, weight } = assignment.pairs[i]!
      change += weight * (logLoss(target, base + assignment.slope * blend * differences[nTune + i]!) - logLoss(target, base))
    }
    return change / pairMass
  }
  const boundedDifference = (seats: ArrayLike<number>, index: number) => {
    let diff = 0
    for (let s = 0; s < SEATS; s++) {
      diff += (s < PLATOON_SIZE ? 1 : -1) * boundSetupNeuralAdjustment(seats[index * SEATS + s]!, maxAdjustment)
    }
    return diff
  }
  // Keep the strongest candidates on both objectives before searching the ensemble blends.
  const ranked = candidates.map(candidate => {
    if (!assignment) return { candidate, loss: candidate.tuneLoss }
    const differences = new Float64Array(count)
    for (let i = nTune; i < count; i++) differences[i] = boundedDifference(candidate.tuneSeats, i)
    return { candidate, loss: candidate.tuneLoss + PAIR_TUNING_WEIGHT * pairChange(differences, 1) }
  }).sort((a, b) => a.loss - b.loss).map(row => row.candidate)
  const topMlps = ranked.filter(c => c.family === 'mlp').slice(0, 4)
  const topGbdts = ranked.filter(c => c.family === 'gbdt').slice(0, 4)
  const avgSeats = (items: readonly ComponentCandidate[]): Float64Array => {
    const out = new Float64Array(count * SEATS)
    if (!items.length) return out
    const inv = 1 / items.length
    for (const item of items) {
      const seats = item.tuneSeats
      for (let idx = 0; idx < out.length; idx++) out[idx] = out[idx]! + seats[idx]! * inv
    }
    return out
  }

  let bestLoss = Infinity
  let bestMlps = topMlps.slice(0, 2)
  let bestGbdts = topGbdts.slice(0, 2)
  let bestWeight = 0.5
  let bestBlend = 1
  const matchBounded = new Float64Array(count)
  const combined = new Float64Array(count * SEATS)

  const mlpCounts = topMlps.length >= 2 ? [...new Set([2, Math.min(3, topMlps.length), Math.min(4, topMlps.length)])] : [topMlps.length]
  const gbdtCounts = topGbdts.length >= 2 ? [...new Set([2, Math.min(3, topGbdts.length), Math.min(4, topGbdts.length)])] : [topGbdts.length]
  for (const mc of mlpCounts) {
    const mSlice = topMlps.slice(0, mc)
    const mAvg = avgSeats(mSlice)
    for (const gc of gbdtCounts) {
      const gSlice = topGbdts.slice(0, gc)
      const gAvg = avgSeats(gSlice)
      const weights = mSlice.length && gSlice.length ? GBDT_WEIGHTS : gSlice.length ? [1] : [0]
      for (const gw of weights) {
        // The ensemble bound applies to each seat before summing either kind of comparison.
        for (let i = 0; i < combined.length; i++) {
          combined[i] = gSlice.length && mSlice.length ? gw * gAvg[i]! + (1 - gw) * mAvg[i]! : gSlice.length ? gAvg[i]! : mAvg[i]!
        }
        for (let i = 0; i < count; i++) matchBounded[i] = boundedDifference(combined, i)
        for (const blend of assignment ? ASSIGNMENT_BLENDS : BLENDS) {
          const pairLossChange = pairChange(matchBounded, blend)
          if (pairLossChange > 0) continue
          const cal = calibrateSubset(winner, tuneIndices, baseOffset, matchBounded, blend)
          let loss = 0
          for (let i = 0; i < nTune; i++) {
            const m = tuneIndices[i]!
            loss += logLoss(winner[m]!, cal.intercept + cal.slope * (baseOffset[m]! + blend * matchBounded[i]!))
          }
          loss = loss / nTune - baseLoss
          if (assignment && loss >= 0) continue
          loss += PAIR_TUNING_WEIGHT * pairLossChange
          if (loss < bestLoss) {
            bestLoss = loss
            bestMlps = gw === 1 ? [] : mSlice
            bestGbdts = gw === 0 ? [] : gSlice
            bestWeight = gw
            bestBlend = blend
          }
        }
      }
    }
  }

  const component: SetupHybridComponent = {
    columns: [...columns], means, scales,
    mlps: bestMlps.map(c => c.mlp!),
    gbdts: bestGbdts.map(c => c.gbdt!),
    ...(bestMlps.length && bestGbdts.length ? { gbdtWeight: bestWeight } : {}),
    blend: bestBlend, maxAdjustment,
  }
  return { component, lossChange: bestLoss }
}

function summarizeComparison(
  indices: readonly number[] | Uint32Array, startOf: (index: number) => number, winnerOf: (index: number) => number,
  refLogit: (index: number) => number, candLogit: (index: number) => number,
): SetupHybridMetric {
  if (!indices.length) {
    return { count: 0, referenceLoss: null, candidateLoss: null, referenceAccuracy: null, candidateAccuracy: null,
      difference: null, upper95: null, days: 0, improvedDays: 0 }
  }
  let ref = 0
  let cand = 0
  let refAcc = 0
  let candAcc = 0
  const blocks = new Map<number, { count: number; diff: number }>()
  const days = new Map<number, { count: number; diff: number }>()
  for (const index of indices) {
    const y = winnerOf(index)
    const start = startOf(index)
    const rl = logLoss(y, refLogit(index))
    const cl = logLoss(y, candLogit(index))
    ref += rl
    cand += cl
    refAcc += rl === Math.LN2 ? 0.5 : Number(rl < Math.LN2)
    candAcc += cl === Math.LN2 ? 0.5 : Number(cl < Math.LN2)
    const diff = cl - rl
    const bKey = Math.floor(start / SIX_HOURS)
    const blk = blocks.get(bKey) ?? { count: 0, diff: 0 }
    blk.count++
    blk.diff += diff
    blocks.set(bKey, blk)
    const dKey = Math.floor(start / DAY)
    const day = days.get(dKey) ?? { count: 0, diff: 0 }
    day.count++
    day.diff += diff
    days.set(dKey, day)
  }
  const count = indices.length
  const difference = (cand - ref) / count
  let sq = 0
  for (const blk of blocks.values()) sq += (blk.diff - blk.count * difference) ** 2
  const upper95 = blocks.size < 2 ? null : difference + 1.645 * Math.sqrt(sq * blocks.size / (blocks.size - 1)) / count
  let improvedDays = 0
  for (const day of days.values()) if (day.diff < 0) improvedDays++
  return { count, referenceLoss: ref / count, candidateLoss: cand / count, referenceAccuracy: refAcc / count,
    candidateAccuracy: candAcc / count, difference, upper95, days: days.size, improvedDays }
}

function reliablyBetter(metric: SetupHybridMetric): boolean {
  return (metric.difference ?? Infinity) < -MIN_IMPROVEMENT && (metric.upper95 ?? Infinity) < 0
    && metric.days >= MIN_HOLDOUT_DAYS && metric.improvedDays >= Math.ceil(0.6 * metric.days)
}

function preservesSetupRanking(metric: SetupHybridMetric): boolean {
  return metric.count >= MIN_CAP_PAIRS && (metric.difference ?? Infinity) <= 1e-9
}

function prepareAssignmentTuning(
  data: SetupNeuralExamples, width: number, train: readonly number[], tune: readonly number[], calibration: Calibration,
): AssignmentTuning | undefined {
  const pairs = data.frozenPairs
  const tuningPairs = frozenPairIndices(data, tune)
  if (!pairs || tuningPairs.length < MIN_CAP_PAIRS) return undefined
  const close = tuningPairs.filter(pair => Math.abs(setupPairLogit(pairs, 2 * pair, calibration)) <= Math.LN2)
  const comparisons = close.length >= MIN_CAP_PAIRS ? close : tuningPairs
  const orderIntercept = fitSetupPairOrderIntercept(data.winner, pairs, frozenPairIndices(data, train), calibration)
  const features = setupSharedArray(Float32Array, comparisons.length * SEATS * width)
  const support = setupSharedArray(Uint8Array, comparisons.length * SEATS)
  const cohort = Array.from(comparisons, (pair, index) => {
    const first = 2 * pair
    const match = Math.floor(pairs.teams[first]! / 2)
    const offset = index * SEATS * width
    features.set(pairs.features.subarray(pair * SEATS * width, (pair + 1) * SEATS * width), offset)
    for (let s = 0; s < SEATS; s++) support[index * SEATS + s] = Number(setupNeuralPlayerSupported(features, offset + s * width))
    return {
      target: teamWon(data.winner, pairs.teams[first]!),
      base: setupPairLogit(pairs, first, calibration, orderIntercept),
      weight: 2 ** (-Math.abs(data.caps[match]! - data.productionCap) / 20),
    }
  })
  return { features, support, pairs: cohort, slope: calibration.slope }
}

type HybridPoolWork = Mlp2Work | GbdtWork | ScoreWork
type HybridPoolRequest = { seq: number; work: HybridPoolWork }
type HybridPoolReply = { seq: number; value?: unknown; error?: string }

/** Reuses one bounded worker pool across Stage 1, exact Stage-1 scoring, Stage 2 and holdout evaluation. */
class HybridWorkerPool {
  private readonly workers: Worker[]
  private readonly idle: Worker[]
  private readonly queue: { work: HybridPoolWork; resolve: (value: unknown) => void; reject: (error: Error) => void }[] = []
  private readonly inflight = new Map<Worker, { seq: number; resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  private seq = 0
  private closed = false

  constructor(url: URL, size: number) {
    this.workers = Array.from({ length: size }, () => {
      const worker = new Worker(url, { workerData: { kind: 'setup-hybrid-pool' }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 256 } })
      worker.on('message', (reply: HybridPoolReply) => {
        const task = this.inflight.get(worker)
        if (!task || task.seq !== reply.seq) return
        this.inflight.delete(worker)
        if (reply.error !== undefined) task.reject(new Error(reply.error))
        else task.resolve(reply.value)
        if (!this.closed) this.dispatch(worker)
      })
      const fail = (error: Error) => {
        const task = this.inflight.get(worker)
        if (task) {
          this.inflight.delete(worker)
          task.reject(error)
        }
      }
      worker.on('error', err => fail(err instanceof Error ? err : new Error(String(err))))
      worker.on('exit', code => {
        if (!this.closed) fail(new Error(`Hybrid training worker exited unexpectedly (${code})`))
      })
      return worker
    })
    this.idle = [...this.workers]
  }

  private dispatch(worker: Worker): void {
    const next = this.queue.shift()
    if (!next) {
      this.idle.push(worker)
      return
    }
    const seq = ++this.seq
    this.inflight.set(worker, { seq, resolve: next.resolve, reject: next.reject })
    worker.postMessage({ seq, work: next.work } satisfies HybridPoolRequest)
  }

  run<T>(work: HybridPoolWork): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const entry = { work, resolve: resolve as (v: unknown) => void, reject }
      this.queue.push(entry)
      const worker = this.idle.shift()
      if (worker) this.dispatch(worker)
    })
  }

  runAll<T>(jobs: readonly HybridPoolWork[]): Promise<T[]> {
    return Promise.all(jobs.map(job => this.run<T>(job)))
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.allSettled(this.workers.map(worker => worker.terminate()))
  }
}

async function scoreModelMatchesParallel(
  model: SetupNeuralModel, features: Float32Array, support: Uint8Array, caps: Uint8Array, width: number,
  indices: readonly number[] | Uint32Array, threads: number, pool: HybridWorkerPool | null, baseline?: Float32Array,
): Promise<Float64Array> {
  const output = setupSharedArray(Float64Array, caps.length)
  const indicesShared = setupSharedArray(Uint32Array, indices.length)
  indicesShared.set(indices)
  const workers = pool && indices.length >= 500 ? threads : 1
  if (workers <= 1 || !pool) {
    runScoreWorker({ kind: 'setup-hybrid-score', model, features, support, caps, width, indices: indicesShared, offset: 0, stride: 1, output, ...(baseline ? { baseline } : {}) })
    return output
  }
  await pool.runAll<null>(Array.from({ length: workers }, (_, offset): ScoreWork => ({
    kind: 'setup-hybrid-score', model, features, support, caps, width, indices: indicesShared, offset, stride: workers, output,
    ...(baseline ? { baseline } : {}),
  })))
  return output
}

function makeShared<T extends Uint8Array | Uint32Array | Float32Array | Float64Array>(values: T): T {
  if (values.buffer instanceof SharedArrayBuffer) return values
  const Ctor = values.constructor as new (buffer: SharedArrayBuffer) => T
  const copy = new Ctor(new SharedArrayBuffer(values.byteLength))
  copy.set(values)
  return copy
}

/**
 * Train a v9 decomposed hybrid (Pairwise Histogram GBDT + 2-Layer Residual MLP) model
 * across all available logical CPU threads.
 */
export async function trainSetupHybridParallel(
  data: SetupNeuralExamples, now: number, options: SetupHybridTrainOptions = {},
): Promise<SetupHybridTrainResult> {
  const threads = Math.min(options.threads ?? availableParallelism(), availableParallelism())
  const width = data.features.length / data.support.length
  const holdoutDays = options.publish ? 0 : (options.holdoutDays ?? 6)
  const tuningDays = options.tuningDays ?? 5
  const transferOnly = options.transferWithoutBrHistory === true || (data.transfer !== undefined && !data.transfer.brHistory)
  const brHistory = !transferOnly
  const { previous, benchmark } = options
  // A fresh comparison already excludes matches at or before the incumbent's cutoff. Use that time for both splits.
  const holdoutStartsAt = options.publish ? now : Math.min(now, Math.max(now - holdoutDays * DAY, (previous?.validatedThrough ?? 0) + 1))
  for (const comparator of [previous, benchmark]) {
    if (comparator && (!compatibleSetupNeuralModel(comparator, SETUP_NEURAL_FEATURES.length) || comparator.validatedThrough > now
      || usesSetupNeuralBrHistory(comparator) !== brHistory || !supportsSetupNeuralCap(comparator, data.productionCap / 10))) {
      throw new Error('Compared setup models must support the target BR, use the same history and be available by the cutoff')
    }
  }
  const withheldClans = data.withheldClans
  const clans = data.matchRoles?.clans
  const isWithheld = (m: number) => !!withheldClans && !!clans && (withheldClans.has(clans[2 * m]!) || withheldClans.has(clans[2 * m + 1]!))

  const earlier: number[] = []
  const holdout: number[] = []
  let earlierLabelsFromReservedSquadrons = 0
  for (let m = 0; m < data.winner.length; m++) {
    const start = data.startsAt[m]!
    const available = data.availableAt[m]!
    if (available <= start || available >= now || data.winner[m]! > 1 || !Number.isFinite(data.baseline[m])) continue
    if (start < holdoutStartsAt && available < holdoutStartsAt) {
      // Reserve withheld squadrons during validation, but train on all squadrons when publishing.
      if (data.transfer?.withheldCaps?.has(data.caps[m]!)) continue
      if (!options.publish && isWithheld(m)) earlierLabelsFromReservedSquadrons++
      else earlier.push(m)
    } else if (start >= holdoutStartsAt) {
      holdout.push(m)
    }
  }
  earlier.sort((a, b) => data.startsAt[a]! - data.startsAt[b]!)
  holdout.sort((a, b) => data.startsAt[a]! - data.startsAt[b]!)

  let tuneStartsAt = holdoutStartsAt - tuningDays * DAY
  const tuneDays = new Set<number>()
  let firstTune = earlier.length
  for (let i = earlier.length - 1; i >= 0; i--) {
    const ts = data.startsAt[earlier[i]!]!
    if (ts < tuneStartsAt) {
      if (earlier.length - firstTune >= MIN_TUNING && tuneDays.size >= 3) break
      tuneStartsAt = Math.floor(ts / DAY) * DAY
    }
    firstTune = i
    tuneDays.add(Math.floor(ts / DAY))
  }
  const trainArr = earlier.slice(0, firstTune).filter(m => data.availableAt[m]! < tuneStartsAt)
  const tuneArr = earlier.slice(firstTune)
  const lateReplay = (m: number) => data.availableAt[m]! - data.startsAt[m]! > DAY
  const split = { tuningStartsAt: tuneStartsAt, holdoutStartsAt, earlierLabelsFromReservedSquadrons,
    delayedTrainingLabels: firstTune - trainArr.length, trainingLabelsMoreThanOneDayLate: trainArr.filter(lateReplay).length }
  const capHoldout = holdout.filter(m => data.caps[m] === data.productionCap)
  const targetHoldout = capHoldout.filter(m => data.targetSide[m] !== 0)

  if (!Number.isSafeInteger(width) || width !== SETUP_NEURAL_FEATURES.length
    || trainArr.length < MIN_TRAINING || tuneArr.length < MIN_TUNING || tuneDays.size < MIN_HOLDOUT_DAYS
    || [previous, benchmark].some(comparator => comparator && usesSetupOpening(comparator) && !data.openingSeats)) {
    return {
      model: null, adopted: false, reason: 'insufficient-history',
      trainingCount: trainArr.length, tuningCount: tuneArr.length, holdoutCount: holdout.length, fitCount: 0, workers: threads, split, evaluation: null,
    }
  }
  if (!options.publish && (capHoldout.length < MIN_HOLDOUT
    || new Set(capHoldout.map(m => Math.floor(data.startsAt[m]! / DAY))).size < MIN_HOLDOUT_DAYS
    || (options.requireSquadronHoldout && (targetHoldout.length < MIN_TARGET_MATCHES
      || new Set(targetHoldout.map(m => Math.floor(data.startsAt[m]! / DAY))).size < MIN_HOLDOUT_DAYS)))) {
    return {
      model: null, adopted: false, reason: 'insufficient-new-results',
      trainingCount: trainArr.length, tuningCount: tuneArr.length, holdoutCount: holdout.length, fitCount: 0, workers: threads, split, evaluation: null,
    }
  }

  const featuresShared = makeShared(data.features)
  const supportShared = makeShared(data.support)
  const capsShared = makeShared(data.caps)
  const baselineF32Shared = makeShared(data.baseline)
  const winnerShared = makeShared(data.winner)
  const startsShared = makeShared(data.startsAt)
  const baseShared = setupSharedArray(Float64Array, data.winner.length)
  baseShared.set(data.baseline)
  const trainShared = setupSharedArray(Uint32Array, trainArr.length)
  trainShared.set(trainArr)
  // Compare reduced weight for delayed rows with ordinary candidates. Histories use every causally available result.
  const replayWeights = setupSharedArray(Float32Array, data.winner.length)
  for (const m of trainArr) replayWeights[m] = lateReplay(m) ? LATE_REPLAY_WEIGHT : 1
  const tuneShared = setupSharedArray(Uint32Array, tuneArr.length)
  tuneShared.set(tuneArr)
  const playerSupport = setupSharedArray(Uint8Array, data.support.length)
  for (let seat = 0; seat < data.support.length; seat++) {
    playerSupport[seat] = Number(setupNeuralPlayerSupported(data.features, seat * width))
  }

  const playerColumns = transferOnly ? SETUP_NEURAL_TRANSFER_PLAYER_INPUTS : SETUP_NEURAL_V9_PLAYER_INPUTS
  const playerNorm = computeNorm(data.features, width, playerColumns, playerSupport, trainArr)
  const trainCal = calibrate(data.winner, trainArr, baseShared)
  const workerUrl = setupTrainingWorkerUrl(import.meta.url)
  const pool = threads > 1 ? new HybridWorkerPool(workerUrl, threads) : null
  const runBatch = (jobs: readonly (Mlp2Work | GbdtWork)[]): Promise<ComponentCandidate[]> => pool
    ? pool.runAll<ComponentCandidate>(jobs)
    : Promise.resolve(jobs.map(job => job.kind === 'setup-hybrid-mlp2' ? runMlp2Worker(job) : runGbdtWorker(job)))

  try {
  // Stage 1: 28 wall-clock-balanced jobs (20 fast histogram-subtracted GBDTs + 8 compact 2-layer MLPs) in 1 wave.
  const playerGbdtSpecs: GbdtSpec[] = [
    { maxDepth: 4, maxTrees: 170, learningRate: 0.045, lambda: 55, minChildHessian: 40, colSample: 0.65, rowSample: 0.85, halfLifeDays: null, seed: 11, maxAdjustment: 0.35 },
    { maxDepth: 4, maxTrees: 170, learningRate: 0.045, lambda: 65, minChildHessian: 45, colSample: 0.60, rowSample: 0.80, halfLifeDays: 45, seed: 22, maxAdjustment: 0.35 },
    { maxDepth: 4, maxTrees: 170, learningRate: 0.042, lambda: 50, minChildHessian: 35, colSample: 0.70, rowSample: 0.85, halfLifeDays: 28, seed: 33, maxAdjustment: 0.35 },
    { maxDepth: 4, maxTrees: 170, learningRate: 0.042, lambda: 70, minChildHessian: 45, colSample: 0.60, rowSample: 0.85, halfLifeDays: 21, seed: 44, maxAdjustment: 0.35 },
    { maxDepth: 4, maxTrees: 170, learningRate: 0.040, lambda: 80, minChildHessian: 50, colSample: 0.55, rowSample: 0.80, halfLifeDays: 60, seed: 49, maxAdjustment: 0.35 },
    { maxDepth: 4, leafWise: true, maxLeaves: 14, maxTrees: 170, learningRate: 0.042, lambda: 60, minChildHessian: 40, colSample: 0.65, rowSample: 0.85, halfLifeDays: 35, seed: 55, maxAdjustment: 0.35 },
    { maxDepth: 4, leafWise: true, maxLeaves: 12, maxTrees: 170, learningRate: 0.045, lambda: 50, minChildHessian: 35, colSample: 0.60, rowSample: 0.80, halfLifeDays: null, seed: 66, maxAdjustment: 0.35, downweightLate: true },
    { maxDepth: 4, leafWise: true, maxLeaves: 12, maxTrees: 170, learningRate: 0.045, lambda: 55, minChildHessian: 40, colSample: 0.70, rowSample: 0.85, halfLifeDays: 28, seed: 77, maxAdjustment: 0.35 },
    { maxDepth: 4, leafWise: true, maxLeaves: 10, maxTrees: 170, learningRate: 0.048, lambda: 45, minChildHessian: 35, colSample: 0.65, rowSample: 0.80, halfLifeDays: 14, seed: 88, maxAdjustment: 0.35 },
    { maxDepth: 4, leafWise: true, maxLeaves: 10, maxTrees: 170, learningRate: 0.045, lambda: 65, minChildHessian: 45, colSample: 0.55, rowSample: 0.85, halfLifeDays: 45, seed: 93, maxAdjustment: 0.35 },
    { maxDepth: 3, maxTrees: 190, learningRate: 0.050, lambda: 40, minChildHessian: 30, colSample: 0.65, rowSample: 0.85, halfLifeDays: 28, seed: 99, maxAdjustment: 0.35 },
    { maxDepth: 3, maxTrees: 190, learningRate: 0.050, lambda: 45, minChildHessian: 30, colSample: 0.70, rowSample: 0.85, halfLifeDays: 14, seed: 110, maxAdjustment: 0.35 },
    { maxDepth: 3, maxTrees: 190, learningRate: 0.048, lambda: 50, minChildHessian: 35, colSample: 0.60, rowSample: 0.80, halfLifeDays: null, seed: 121, maxAdjustment: 0.35 },
    { maxDepth: 3, maxTrees: 190, learningRate: 0.048, lambda: 35, minChildHessian: 30, colSample: 0.75, rowSample: 0.85, halfLifeDays: 45, seed: 132, maxAdjustment: 0.35 },
    { maxDepth: 3, maxTrees: 190, learningRate: 0.045, lambda: 60, minChildHessian: 40, colSample: 0.55, rowSample: 0.80, halfLifeDays: 60, seed: 143, maxAdjustment: 0.35 },
    { maxDepth: 3, maxTrees: 190, learningRate: 0.052, lambda: 40, minChildHessian: 30, colSample: 0.65, rowSample: 0.85, halfLifeDays: 21, seed: 154, maxAdjustment: 0.35 },
    { maxDepth: 3, maxTrees: 190, learningRate: 0.046, lambda: 55, minChildHessian: 35, colSample: 0.60, rowSample: 0.85, halfLifeDays: 35, seed: 165, maxAdjustment: 0.35 },
    { maxDepth: 3, maxTrees: 190, learningRate: 0.048, lambda: 45, minChildHessian: 30, colSample: 0.70, rowSample: 0.80, halfLifeDays: 28, seed: 176, maxAdjustment: 0.35, downweightLate: true },
    { maxDepth: 3, maxTrees: 190, learningRate: 0.045, lambda: 65, minChildHessian: 40, colSample: 0.65, rowSample: 0.85, halfLifeDays: null, seed: 187, maxAdjustment: 0.35 },
    { maxDepth: 3, maxTrees: 190, learningRate: 0.050, lambda: 50, minChildHessian: 35, colSample: 0.55, rowSample: 0.85, halfLifeDays: 14, seed: 198, maxAdjustment: 0.35 },
  ]
  const playerMlpSpecs: Mlp2Options[] = [
    { h1: 16, h2: 8, epochs: 8, learningRate: 0.0028, weightDecay: 0.14, maxAdjustment: 0.35, halfLifeDays: 28, seed: 201, activation: 'silu', linear: true },
    { h1: 16, h2: 8, epochs: 8, learningRate: 0.0028, weightDecay: 0.14, maxAdjustment: 0.35, halfLifeDays: null, seed: 202, activation: 'tanh', linear: true, downweightLate: true },
    { h1: 16, h2: 8, epochs: 8, learningRate: 0.0026, weightDecay: 0.16, maxAdjustment: 0.35, halfLifeDays: 14, seed: 203, activation: 'silu', linear: true },
    { h1: 16, h2: 8, epochs: 8, learningRate: 0.0026, weightDecay: 0.16, maxAdjustment: 0.35, halfLifeDays: 45, seed: 204, activation: 'tanh', linear: true },
    { h1: 12, h2: 6, epochs: 9, learningRate: 0.0030, weightDecay: 0.12, maxAdjustment: 0.35, halfLifeDays: 21, seed: 205, activation: 'silu', linear: true },
    { h1: 12, h2: 6, epochs: 9, learningRate: 0.0030, weightDecay: 0.12, maxAdjustment: 0.35, halfLifeDays: 35, seed: 206, activation: 'tanh', linear: true, downweightLate: true },
    { h1: 12, h2: 6, epochs: 9, learningRate: 0.0028, weightDecay: 0.14, maxAdjustment: 0.35, halfLifeDays: 60, seed: 207, activation: 'silu', linear: true },
    { h1: 12, h2: 6, epochs: 9, learningRate: 0.0028, weightDecay: 0.14, maxAdjustment: 0.35, halfLifeDays: null, seed: 208, activation: 'tanh', linear: true },
  ]
  const playerJobs: (Mlp2Work | GbdtWork)[] = [
    ...playerMlpSpecs.map((m, i): Mlp2Work => ({
      kind: 'setup-hybrid-mlp2', id: 100 + i, features: featuresShared, width, columns: playerColumns,
      means: playerNorm.means, scales: playerNorm.scales, support: playerSupport, winner: winnerShared, startsAt: startsShared,
      baseOffset: baseShared, trainIndices: trainShared, tuneIndices: tuneShared, tuneStartsAt, calibration: trainCal, options: m,
      ...(m.downweightLate ? { matchWeights: replayWeights } : {}),
    })),
    ...playerGbdtSpecs.map((g, i): GbdtWork => ({
      kind: 'setup-hybrid-gbdt', id: i, features: featuresShared, width, columns: playerColumns, support: playerSupport,
      winner: winnerShared, startsAt: startsShared, baseOffset: baseShared, trainIndices: trainShared, tuneIndices: tuneShared,
      tuneStartsAt, calibration: trainCal, options: g,
      ...(g.downweightLate ? { matchWeights: replayWeights } : {}),
    })),
  ]

  let fitCount = playerJobs.length
  const playerCandidates = await runBatch(playerJobs)
  const selectedPlayer = selectHybridComponent(
    playerCandidates, playerColumns, playerNorm.means, playerNorm.scales, 0.35, data.winner, tuneShared, baseShared,
  )

  let trainedThrough = 0
  const capsSet = new Set<number>()
  for (const list of [trainArr, tuneArr]) {
    for (const m of list) {
      trainedThrough = Math.max(trainedThrough, data.availableAt[m]!)
      capsSet.add(data.caps[m]!)
    }
  }
  const caps = [...capsSet].sort((a, b) => a - b)
  const basePlayerModel: SetupNeuralModel = {
    version: SETUP_NEURAL_HYBRID_VERSION,
    scope: 'player',
    means: [], scales: [], hiddenBias: [], inputWeights: [], outputWeights: [],
    hybrid: { width, player: selectedPlayer.component },
    blend: 1,
    caps: caps.length ? caps : [data.productionCap || 97],
    transfer: true,
    ...(brHistory ? { brHistory: true as const } : {}),
    trainedThrough,
    validatedThrough: now,
  }

  const pairs = data.frozenPairs
  const baseCal = calibrate(data.winner, tuneShared, baseShared)
  const tuningPairs = frozenPairIndices(data, tuneArr)
  const pairOrderIntercept = pairs ? fitSetupPairOrderIntercept(data.winner, pairs, tuningPairs, baseCal) : 0

  // Stage 2: Decomposed BR-invariant Assignment Residual Hybrid Ensemble on exact live Stage-1 outputs.
  let selectedAssign: SetupHybridComponent | undefined
  if (!options.playerOnly) {
    const fitIndices = [...trainArr, ...tuneArr]
    const afterPlayer = await scoreModelMatchesParallel(
      basePlayerModel, featuresShared, supportShared, capsShared, width, fitIndices, threads, pool, baselineF32Shared,
    )
    const assignColumns = transferOnly ? SETUP_NEURAL_TRANSFER_ASSIGN_INPUTS : SETUP_NEURAL_V10_ASSIGN_INPUTS
    const assignNorm = computeNorm(data.features, width, assignColumns, playerSupport, trainArr)
    const assignCal = calibrate(data.winner, trainArr, afterPlayer)
    const assignmentTuning = prepareAssignmentTuning(data, width, trainArr, tuneArr, trainCal)
    const pairInput = assignmentTuning && { features: assignmentTuning.features, support: assignmentTuning.support }
    const assignGbdtSpecs: GbdtSpec[] = [
      { maxDepth: 4, maxTrees: 150, learningRate: 0.035, lambda: 110, minChildHessian: 60, colSample: 0.65, rowSample: 0.85, halfLifeDays: null, seed: 301, maxAdjustment: 0.22 },
      { maxDepth: 4, maxTrees: 150, learningRate: 0.035, lambda: 130, minChildHessian: 70, colSample: 0.60, rowSample: 0.80, halfLifeDays: 45, seed: 302, maxAdjustment: 0.22 },
      { maxDepth: 4, maxTrees: 150, learningRate: 0.035, lambda: 100, minChildHessian: 55, colSample: 0.70, rowSample: 0.85, halfLifeDays: 28, seed: 303, maxAdjustment: 0.22 },
      { maxDepth: 4, maxTrees: 150, learningRate: 0.032, lambda: 140, minChildHessian: 75, colSample: 0.55, rowSample: 0.85, halfLifeDays: 21, seed: 304, maxAdjustment: 0.22 },
      { maxDepth: 4, maxTrees: 150, learningRate: 0.032, lambda: 160, minChildHessian: 80, colSample: 0.60, rowSample: 0.80, halfLifeDays: 60, seed: 300, maxAdjustment: 0.22 },
      { maxDepth: 4, leafWise: true, maxLeaves: 12, maxTrees: 150, learningRate: 0.035, lambda: 115, minChildHessian: 60, colSample: 0.65, rowSample: 0.85, halfLifeDays: 35, seed: 305, maxAdjustment: 0.22 },
      { maxDepth: 4, leafWise: true, maxLeaves: 10, maxTrees: 150, learningRate: 0.038, lambda: 100, minChildHessian: 55, colSample: 0.60, rowSample: 0.80, halfLifeDays: null, seed: 306, maxAdjustment: 0.22, downweightLate: true },
      { maxDepth: 4, leafWise: true, maxLeaves: 10, maxTrees: 150, learningRate: 0.038, lambda: 110, minChildHessian: 60, colSample: 0.70, rowSample: 0.85, halfLifeDays: 28, seed: 307, maxAdjustment: 0.22 },
      { maxDepth: 4, leafWise: true, maxLeaves: 8, maxTrees: 160, learningRate: 0.040, lambda: 90, minChildHessian: 50, colSample: 0.65, rowSample: 0.80, halfLifeDays: 14, seed: 308, maxAdjustment: 0.22 },
      { maxDepth: 4, leafWise: true, maxLeaves: 8, maxTrees: 160, learningRate: 0.038, lambda: 120, minChildHessian: 65, colSample: 0.55, rowSample: 0.85, halfLifeDays: 45, seed: 315, maxAdjustment: 0.22 },
      { maxDepth: 3, maxTrees: 170, learningRate: 0.040, lambda: 80, minChildHessian: 50, colSample: 0.65, rowSample: 0.85, halfLifeDays: 28, seed: 309, maxAdjustment: 0.22 },
      { maxDepth: 3, maxTrees: 170, learningRate: 0.040, lambda: 90, minChildHessian: 50, colSample: 0.60, rowSample: 0.80, halfLifeDays: 14, seed: 310, maxAdjustment: 0.22 },
      { maxDepth: 3, maxTrees: 170, learningRate: 0.038, lambda: 100, minChildHessian: 55, colSample: 0.70, rowSample: 0.85, halfLifeDays: null, seed: 311, maxAdjustment: 0.22 },
      { maxDepth: 3, maxTrees: 170, learningRate: 0.038, lambda: 120, minChildHessian: 65, colSample: 0.65, rowSample: 0.85, halfLifeDays: 45, seed: 312, maxAdjustment: 0.22 },
      { maxDepth: 3, maxTrees: 170, learningRate: 0.036, lambda: 140, minChildHessian: 70, colSample: 0.55, rowSample: 0.80, halfLifeDays: 60, seed: 313, maxAdjustment: 0.22 },
      { maxDepth: 3, maxTrees: 170, learningRate: 0.042, lambda: 85, minChildHessian: 50, colSample: 0.70, rowSample: 0.85, halfLifeDays: 21, seed: 314, maxAdjustment: 0.22 },
      { maxDepth: 3, maxTrees: 170, learningRate: 0.038, lambda: 110, minChildHessian: 60, colSample: 0.60, rowSample: 0.85, halfLifeDays: 35, seed: 316, maxAdjustment: 0.22, downweightLate: true },
      { maxDepth: 3, maxTrees: 170, learningRate: 0.040, lambda: 95, minChildHessian: 55, colSample: 0.65, rowSample: 0.80, halfLifeDays: 28, seed: 317, maxAdjustment: 0.22 },
      { maxDepth: 3, maxTrees: 170, learningRate: 0.036, lambda: 130, minChildHessian: 65, colSample: 0.65, rowSample: 0.85, halfLifeDays: null, seed: 318, maxAdjustment: 0.22 },
      { maxDepth: 3, maxTrees: 170, learningRate: 0.042, lambda: 105, minChildHessian: 55, colSample: 0.55, rowSample: 0.85, halfLifeDays: 14, seed: 319, maxAdjustment: 0.22 },
    ]
    const assignMlpSpecs: Mlp2Options[] = [
      // Non-linear MLPs (linear: false) prevent linear extrapolation outside training BRs.
      { h1: 14, h2: 7, epochs: 8, learningRate: 0.0022, weightDecay: 0.24, maxAdjustment: 0.22, halfLifeDays: 28, seed: 401, activation: 'silu', linear: false },
      { h1: 14, h2: 7, epochs: 8, learningRate: 0.0022, weightDecay: 0.24, maxAdjustment: 0.22, halfLifeDays: null, seed: 402, activation: 'tanh', linear: false, downweightLate: true },
      { h1: 14, h2: 7, epochs: 8, learningRate: 0.0020, weightDecay: 0.26, maxAdjustment: 0.22, halfLifeDays: 14, seed: 403, activation: 'silu', linear: false },
      { h1: 14, h2: 7, epochs: 8, learningRate: 0.0020, weightDecay: 0.26, maxAdjustment: 0.22, halfLifeDays: 45, seed: 404, activation: 'tanh', linear: false },
      { h1: 10, h2: 6, epochs: 9, learningRate: 0.0024, weightDecay: 0.22, maxAdjustment: 0.22, halfLifeDays: 21, seed: 405, activation: 'silu', linear: false },
      { h1: 10, h2: 6, epochs: 9, learningRate: 0.0024, weightDecay: 0.22, maxAdjustment: 0.22, halfLifeDays: 35, seed: 406, activation: 'tanh', linear: false, downweightLate: true },
      { h1: 10, h2: 6, epochs: 9, learningRate: 0.0022, weightDecay: 0.24, maxAdjustment: 0.22, halfLifeDays: 60, seed: 407, activation: 'silu', linear: false },
      { h1: 10, h2: 6, epochs: 9, learningRate: 0.0022, weightDecay: 0.24, maxAdjustment: 0.22, halfLifeDays: null, seed: 408, activation: 'tanh', linear: false },
    ]
    const assignJobs: (Mlp2Work | GbdtWork)[] = [
      ...assignMlpSpecs.map((m, i): Mlp2Work => ({
        kind: 'setup-hybrid-mlp2', id: 300 + i, features: featuresShared, width, columns: assignColumns,
        means: assignNorm.means, scales: assignNorm.scales, support: playerSupport, winner: winnerShared, startsAt: startsShared,
        baseOffset: afterPlayer, trainIndices: trainShared, tuneIndices: tuneShared, tuneStartsAt, calibration: assignCal, options: m,
        ...(pairInput ? { assignmentTuning: pairInput } : {}),
        ...(m.downweightLate ? { matchWeights: replayWeights } : {}),
      })),
      ...assignGbdtSpecs.map((g, i): GbdtWork => ({
        kind: 'setup-hybrid-gbdt', id: 200 + i, features: featuresShared, width, columns: assignColumns, support: playerSupport,
        winner: winnerShared, startsAt: startsShared, baseOffset: afterPlayer, trainIndices: trainShared, tuneIndices: tuneShared,
        tuneStartsAt, calibration: assignCal, options: g,
        ...(pairInput ? { assignmentTuning: pairInput } : {}),
        ...(g.downweightLate ? { matchWeights: replayWeights } : {}),
      })),
    ]
    fitCount += assignJobs.length
    const assignCandidates = await runBatch(assignJobs)
    const candidateAssign = selectHybridComponent(
      assignCandidates, assignColumns, assignNorm.means, assignNorm.scales, 0.22, data.winner, tuneShared, afterPlayer, assignmentTuning,
    )
    if (candidateAssign.lossChange < -1e-5) selectedAssign = candidateAssign.component
  }

  const scope = selectedAssign ? 'decomposed' as const : 'player' as const
  const model: SetupNeuralModel = {
    ...basePlayerModel,
    scope,
    hybrid: {
      width,
      player: selectedPlayer.component,
      ...(selectedAssign ? { assignment: selectedAssign } : {}),
    },
  }
  if (!validSetupNeuralModel(model, width)) throw new Error('Hybrid trainer produced an invalid v9 model')

  if (options.publish) {
    return {
      model, adopted: true, reason: 'published',
      trainingCount: trainArr.length, tuningCount: tuneArr.length, holdoutCount: 0, fitCount, workers: threads, split, evaluation: null,
    }
  }

  // Score the serialized model through the exact live inference path across all threads!
  const evalIndices = [...tuneArr, ...holdout]
  const fullScores = await scoreModelMatchesParallel(model, featuresShared, supportShared, capsShared, width, evalIndices, threads, pool)
  const playerScores = selectedAssign
    ? await scoreModelMatchesParallel(basePlayerModel, featuresShared, supportShared, capsShared, width, evalIndices, threads, pool)
    : fullScores
  const playerCal = calibrate(data.winner, tuneShared, baseShared, playerScores, 1)
  const fullCal = calibrate(data.winner, tuneShared, baseShared, fullScores, 1)

  const refLogit = (m: number) => baseCal.intercept + baseCal.slope * data.baseline[m]!
  const playerLogit = (m: number) => playerCal.intercept + playerCal.slope * (data.baseline[m]! + playerScores[m]!)
  const candLogit = (m: number) => fullCal.intercept + fullCal.slope * (data.baseline[m]! + fullScores[m]!)

  const compareMatches = (indices: readonly number[], reference: (m: number) => number, candidate = candLogit) =>
    summarizeComparison(indices, m => data.startsAt[m]!, m => data.winner[m]!, reference, candidate)
  const allMetric = compareMatches(holdout, refLogit)
  const capMetric = compareMatches(capHoldout, refLogit)
  const clanMetric = compareMatches(targetHoldout, refLogit)
  const playerOnlyMetric = compareMatches(holdout, refLogit, playerLogit)

  // Both observed assignments use the first game's player histories. The pair intercept comes from earlier results.
  const capPairs = frozenPairIndices(data, capHoldout)
  const pairTeam = (pair: number, appearance: number) => pairs!.teams[2 * pair + appearance]!
  const pairCaps = setupSharedArray(Uint8Array, (pairs?.teams.length ?? 0) / 2)
  for (const pair of capPairs) pairCaps[pair] = data.productionCap
  const pairReference = (pair: number) => setupPairLogit(pairs!, 2 * pair, baseCal, pairOrderIntercept)
  const roleScore = (reference: SetupNeuralModel, team: number) => reference.roleMix?.[data.matchRoles?.mixes[team] ?? -1] ?? 0
  const pairLogits = async (reference: SetupNeuralModel) => {
    const scores = pairs && capPairs.length
      ? await scoreModelMatchesParallel(reference, makeShared(pairs.features), makeShared(pairs.support), pairCaps, width, capPairs, threads, pool)
      : new Float64Array()
    return (pair: number) => pairReference(pair) + baseCal.slope * (scores[pair]!
      + roleScore(reference, pairTeam(pair, 0)) - roleScore(reference, pairTeam(pair, 1)))
  }
  const candidatePairLogit = await pairLogits(model)
  const comparePairs = (indices: Uint32Array, reference: (pair: number) => number) => summarizeComparison(
    indices, pair => data.startsAt[Math.floor(pairTeam(pair, 1) / 2)]!, pair => teamWon(data.winner, pairTeam(pair, 0)),
    reference, candidatePairLogit,
  )
  const closePairs = capPairs.filter(pair => Math.abs(setupPairLogit(pairs!, 2 * pair, baseCal)) <= Math.LN2)
  const sameOpponents = capPairs.filter(pair => data.rosters[pairTeam(pair, 0) ^ 1] === data.rosters[pairTeam(pair, 1) ^ 1])
  const { unchangedOpponents, distinctMatchPairs: capDistinctMatchPairs } = setupFrozenPairControls(data, capPairs)
  const capSameRoster = comparePairs(capPairs, pairReference)
  const capCloseSameRoster = comparePairs(closePairs, pairReference)
  const capSameOpponentRoster = comparePairs(sameOpponents, pairReference)
  const capSameOpponentAssignment = comparePairs(unchangedOpponents, pairReference)
  const assignmentSameRoster = comparePairs(capPairs, selectedAssign ? await pairLogits(basePlayerModel) : candidatePairLogit)

  let reserved: NonNullable<SetupHybridTrainResult['evaluation']>['reserved']
  if (withheldClans && clans) {
    const resHoldout = holdout.filter(isWithheld)
    const resCap = capHoldout.filter(isWithheld)
    const squads = new Set<number>()
    for (const m of resHoldout) {
      if (withheldClans.has(clans[2 * m]!)) squads.add(clans[2 * m]!)
      if (withheldClans.has(clans[2 * m + 1]!)) squads.add(clans[2 * m + 1]!)
    }
    reserved = {
      squadrons: squads.size,
      all: compareMatches(resHoldout, refLogit),
      cap: compareMatches(resCap, refLogit),
      playerOnly: compareMatches(resHoldout, refLogit, playerLogit),
      capSameRoster: comparePairs(capPairs.filter(pair => withheldClans.has(clans[pairTeam(pair, 0)]!)), pairReference),
    }
  }

  async function compareModel(reference: SetupNeuralModel) {
    const supported = (m: number) => supportsSetupNeuralCap(reference, data.caps[m]! / 10)
    const fresh = holdout.filter(m => data.startsAt[m]! > reference.validatedThrough && supported(m))
    const scores = await scoreModelMatchesParallel(reference, featuresShared, supportShared, capsShared, width, evalIndices, threads, pool)
    for (const m of evalIndices) scores[m] = scores[m]! + roleScore(reference, 2 * m) - roleScore(reference, 2 * m + 1)
    const calibration = calibrate(data.winner, tuneArr.filter(supported), baseShared, scores)
    const referenceLogit = (m: number) => calibration.intercept + calibration.slope * (data.baseline[m]! + scores[m]!)
    return {
      all: compareMatches(fresh, referenceLogit),
      cap: compareMatches(fresh.filter(m => data.caps[m] === data.productionCap), referenceLogit),
      clan: compareMatches(targetHoldout.filter(m => data.startsAt[m]! > reference.validatedThrough), referenceLogit),
      reserved: reserved ? compareMatches(fresh.filter(isWithheld), referenceLogit) : undefined,
      reservedCap: reserved ? compareMatches(fresh.filter(m => isWithheld(m) && data.caps[m] === data.productionCap), referenceLogit) : undefined,
    }
  }
  const bench = benchmark ? await compareModel(benchmark) : undefined
  const incumbent = previous ? await compareModel(previous) : undefined
  const previousPairLogit = previous ? await pairLogits(previous) : undefined
  const previousCapSameRoster = previousPairLogit ? comparePairs(capPairs, previousPairLogit) : undefined
  const previousCapCloseSameRoster = previousPairLogit ? comparePairs(closePairs, previousPairLogit) : undefined
  const previousCapSameOpponentAssignment = previousPairLogit ? comparePairs(unchangedOpponents, previousPairLogit) : undefined
  const preservesCloseRanking = (metric: SetupHybridMetric) => metric.count < MIN_CAP_PAIRS || preservesSetupRanking(metric)
  const preservesClan = (metric: SetupHybridMetric) => metric.count < MIN_TARGET_MATCHES || (metric.difference ?? Infinity) <= 0
  const passesReserved = (metric?: SetupHybridMetric) => !metric || (metric.count >= MIN_RESERVED_MATCHES && reliablyBetter(metric))
  const beatsPrevious = !incumbent || (reliablyBetter(incumbent.all) && reliablyBetter(incumbent.cap) && preservesClan(incumbent.clan)
    && passesReserved(incumbent.reserved) && passesReserved(incumbent.reservedCap) && preservesSetupRanking(previousCapSameRoster!)
    && preservesCloseRanking(previousCapCloseSameRoster!))
  const adopted = reliablyBetter(allMetric) && reliablyBetter(capMetric) && preservesClan(clanMetric)
    && passesReserved(reserved?.all) && passesReserved(reserved?.cap)
    && preservesSetupRanking(capSameRoster) && preservesSetupRanking(assignmentSameRoster) && preservesCloseRanking(capCloseSameRoster)
    && (!reserved || !selectedAssign || preservesSetupRanking(reserved.capSameRoster)) && beatsPrevious

  return {
    model: adopted ? model : null,
    adopted,
    reason: adopted ? 'adopted' : 'no-improvement',
    trainingCount: trainArr.length,
    tuningCount: tuneArr.length,
    holdoutCount: holdout.length,
    fitCount,
    workers: threads,
    split,
    evaluation: {
      all: allMetric, cap: capMetric, clan: clanMetric, playerOnly: playerOnlyMetric,
      capSameRoster, capCloseSameRoster, capSameOpponentRoster, capSameOpponentAssignment, capDistinctMatchPairs, assignmentSameRoster,
      ...(reserved ? { reserved } : {}),
      ...(bench ? { benchmark: bench.all, ...(bench.reserved ? { benchmarkReserved: bench.reserved } : {}) } : {}),
      ...(incumbent ? { previous: incumbent.all, previousCap: incumbent.cap, previousClan: incumbent.clan,
        ...(incumbent.reserved ? { previousReserved: incumbent.reserved } : {}),
        ...(incumbent.reservedCap ? { previousReservedCap: incumbent.reservedCap } : {}) } : {}),
      ...(previousCapSameRoster ? { previousCapSameRoster } : {}),
      ...(previousCapCloseSameRoster ? { previousCapCloseSameRoster } : {}),
      ...(previousCapSameOpponentAssignment ? { previousCapSameOpponentAssignment } : {}),
    },
  }
  } finally {
    await pool?.close()
  }
}

function executePoolWork(work: HybridPoolWork): unknown {
  if (work.kind === 'setup-hybrid-mlp2') return runMlp2Worker(work)
  if (work.kind === 'setup-hybrid-gbdt') return runGbdtWorker(work)
  return runScoreWorker(work)
}

if (!isMainThread) {
  const wd = workerData as { kind?: string } | null
  if (wd?.kind === 'setup-hybrid-pool') {
    parentPort!.on('message', (req: HybridPoolRequest) => {
      try {
        parentPort!.postMessage({ seq: req.seq, value: executePoolWork(req.work) } satisfies HybridPoolReply)
      } catch (err) {
        parentPort!.postMessage({ seq: req.seq, error: err instanceof Error ? err.message : String(err) } satisfies HybridPoolReply)
      }
    })
  } else if (wd?.kind === 'setup-hybrid-mlp2' || wd?.kind === 'setup-hybrid-gbdt' || wd?.kind === 'setup-hybrid-score') {
    parentPort!.postMessage(executePoolWork(wd as HybridPoolWork))
  }
}
