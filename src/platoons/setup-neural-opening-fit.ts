import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { PLATOON_SIZE } from './plan.js'
import { SETUP_NEURAL_FEATURES } from './setup-neural-features.js'
import { SETUP_NEURAL_FEATURE_QUANTIZATION, type SetupNeuralOpeningCorrection } from './setup-neural-model.js'
import { runSetupTrainingWorker, setupTrainingWorkerUrl } from './setup-neural-workers.js'

const SEATS = 2 * PLATOON_SIZE
const TARGETS = 4
const LEARNING_FEATURES = new Set<string>([
  'air', 'spaa', 'helicopter', 'kills', 'deaths', 'assists', 'psr', 'experience', 'capExperience', 'recentKills', 'recentDeaths',
  'weekKills', 'weekDeaths', 'roleKills', 'roleDeaths', 'roleAssists', 'roleExperience', 'recentRoleCombat', 'vehicleExperience',
  'vehicleCapExperience', 'vehicleCombat', 'vehicleRecentDelta', 'brGap', 'light', 'captures', 'roleCaptures', 'vehicleCaptures',
  'airKills', 'roleAirKills', 'vehicleAirKills', 'scorePerMinute', 'roleScorePerMinute', 'vehicleScorePerMinute', 'relativeScore',
  'roleRelativeScore', 'vehicleRelativeScore', 'roleUse', 'vehicleUse', 'classCombatDelta', 'classRelativeScoreDelta',
  'opponentStrength', 'expectedWinDelta', 'lineupExpectationDelta',
])

export function openingPredictorColumns(columns: readonly number[]): number[] {
  return columns.flatMap((feature, index) => LEARNING_FEATURES.has(SETUP_NEURAL_FEATURES[feature]!) ? [index] : [])
}

export interface SetupOpeningFitInput {
  normalized: Int8Array
  support: Uint8Array
  /** Indexed only by ordinary match seats. The frozen assignment rows have no supervised targets. */
  targets: Uint16Array
  training: readonly number[] | Uint32Array
  matchWeights: Float64Array
  width: number
  columns: readonly number[]
}

interface Statistics {
  count: number
  gram: Float64Array
  cross: Float64Array
}

function trainingStatistics(input: SetupOpeningFitInput, offset: number, stride: number): Statistics {
  const { columns, training, matchWeights, support, targets, normalized, width } = input
  const size = columns.length + 1
  const gram = new Float64Array(size * size)
  const cross = new Float64Array(size * TARGETS)
  const predictors = new Float64Array(size)
  predictors[0] = 1
  let count = 0
  for (let index = offset; index < training.length; index += stride) {
    const match = training[index]!
    const weight = matchWeights[match]!
    const first = match * SEATS
    for (let seat = first; seat < first + SEATS; seat++) {
      const packed = targets[seat]!
      if (!support[seat] || !packed || !weight) continue
      count++
      const result = packed - 1
      const kills = Math.min(5, result & 15)
      const air = Math.min(5, (result >>> 4) & 15)
      const lost = Number(result >>> 8 !== 0)
      for (let i = 1; i < size; i++) predictors[i] = normalized[seat * width + columns[i - 1]!]! / SETUP_NEURAL_FEATURE_QUANTIZATION
      for (let i = 0; i < size; i++) {
        const value = weight * predictors[i]!
        const start = i * size
        for (let j = 0; j <= i; j++) gram[start + j] = gram[start + j]! + value * predictors[j]!
        cross[i] = cross[i]! + value * kills
        cross[size + i] = cross[size + i]! + value * Number(kills > 0)
        cross[2 * size + i] = cross[2 * size + i]! + value * air
        cross[3 * size + i] = cross[3 * size + i]! + value * lost
      }
    }
  }
  return { count, gram, cross }
}

/** The lower triangle stores the weighted normal equations for every output. */
function factorLower(matrix: Float64Array, size: number): boolean {
  for (let i = 0; i < size; i++) {
    for (let j = 0; j <= i; j++) {
      let diagonal = matrix[i * size + j]!
      for (let k = 0; k < j; k++) diagonal -= matrix[i * size + k]! * matrix[j * size + k]!
      if (i === j && !(diagonal > 0 && Number.isFinite(diagonal))) return false
      matrix[i * size + j] = i === j ? Math.sqrt(diagonal) : diagonal / matrix[j * size + j]!
    }
  }
  return true
}

function solveFactored(factor: Float64Array, result: Float64Array): Float64Array {
  const size = result.length
  for (let i = 0; i < size; i++) {
    for (let j = 0; j < i; j++) result[i] = result[i]! - factor[i * size + j]! * result[j]!
    result[i] = result[i]! / factor[i * size + i]!
  }
  for (let i = size - 1; i >= 0; i--) {
    for (let j = i + 1; j < size; j++) result[i] = result[i]! - factor[j * size + i]! * result[j]!
    result[i] = result[i]! / factor[i * size + i]!
  }
  return result
}

export interface SetupOpeningFit {
  count: number
  predictors: readonly SetupNeuralOpeningCorrection[]
}

function finishFit(statistics: readonly Statistics[], input: SetupOpeningFitInput): SetupOpeningFit {
  const [total, ...partials] = statistics
  if (!total) return { count: 0, predictors: [] }
  const { gram, cross } = total
  let count = total.count
  for (const part of partials) {
    count += part.count
    for (let i = 0; i < gram.length; i++) gram[i] = gram[i]! + part.gram[i]!
    for (let i = 0; i < cross.length; i++) cross[i] = cross[i]! + part.cross[i]!
  }
  const size = input.columns.length + 1
  // Weight the prior by observed mass so the same shrinkage applies to short and long histories.
  const penalty = 0.015 * gram[0]!
  for (let i = 1; i < size; i++) gram[i * size + i] = gram[i * size + i]! + penalty
  if (!factorLower(gram, size)) return { count, predictors: [] }
  const predictors = Array.from({ length: TARGETS }, (_, target) => {
    const fit = solveFactored(gram, cross.subarray(target * size, (target + 1) * size))
    const weights = Array<number>(input.width).fill(0)
    for (const [index, column] of input.columns.entries()) weights[column] = fit[index + 1]!
    return { bias: fit[0]!, weights }
  })
  return { count, predictors }
}

export function fitSetupOpeningTargets(input: SetupOpeningFitInput): SetupOpeningFit {
  return finishFit([trainingStatistics(input, 0, 1)], input)
}

interface OpeningFitWork {
  kind: 'setup-opening-fit'
  input: SetupOpeningFitInput
  offset: number
  stride: number
}

/** Reuse the shared training buffers. Each worker returns only its small normal-equation matrix. */
export async function fitSetupOpeningTargetsParallel(input: SetupOpeningFitInput, threads: number): Promise<SetupOpeningFit> {
  const count = Math.min(threads, input.training.length)
  if (count <= 1) return fitSetupOpeningTargets(input)
  const url = setupTrainingWorkerUrl(import.meta.url)
  const results = await Promise.allSettled(Array.from({ length: count }, (_, offset) => {
    const work: OpeningFitWork = { kind: 'setup-opening-fit', input, offset, stride: count }
    return runSetupTrainingWorker<Statistics>(url, work)
  }))
  // Each worker reads the same frozen arrays. Retry the fit locally after any startup or worker failure.
  const stats: Statistics[] = []
  for (const result of results) {
    if (result.status === 'rejected') return fitSetupOpeningTargets(input)
    stats.push(result.value)
  }
  return finishFit(stats, input)
}

export interface OpeningResidualObservation {
  prediction: readonly number[]
  baselineLogit: number
  target: number
  weight: number
}

/** Estimate a regularized win adjustment after the earlier supervised predictors have been frozen. */
export function fitOpeningResidual(observations: readonly OpeningResidualObservation[], width: number): Float64Array {
  const weights = new Float64Array(width)
  const penalty = 0.002
  for (let iteration = 0; iteration < 12; iteration++) {
    const gram = new Float64Array(width * width)
    const gradient = new Float64Array(width)
    for (const row of observations) {
      let logit = row.baselineLogit
      for (let j = 0; j < width; j++) logit += weights[j]! * row.prediction[j]!
      const probability = 1 / (1 + Math.exp(-logit))
      const error = row.weight * (row.target - probability)
      const curvature = row.weight * probability * (1 - probability)
      for (let i = 0; i < width; i++) {
        const x = row.prediction[i]!
        gradient[i] = gradient[i]! + x * error
        for (let j = 0; j <= i; j++) gram[i * width + j] = gram[i * width + j]! + x * row.prediction[j]! * curvature
      }
    }
    for (let i = 0; i < width; i++) {
      gram[i * width + i] = gram[i * width + i]! + penalty
      gradient[i] = gradient[i]! - penalty * weights[i]!
    }
    if (!factorLower(gram, width)) break
    const step = solveFactored(gram, gradient)
    if (step.every(value => Math.abs(value) < 1e-7)) break
    for (let i = 0; i < width; i++) weights[i] = weights[i]! + Math.max(-0.5, Math.min(0.5, step[i]!))
  }
  return weights
}

if (!isMainThread && (workerData as Partial<OpeningFitWork> | null)?.kind === 'setup-opening-fit') {
  const { input, offset, stride } = workerData as OpeningFitWork
  parentPort!.postMessage(trainingStatistics(input, offset, stride))
}
