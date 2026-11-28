import { availableParallelism } from 'node:os'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { mapConcurrent } from '../concurrency.js'
import { PLATOON_SIZE } from './plan.js'
import type { SetupNeuralExamples } from './setup-neural-data.js'
import {
  SETUP_NEURAL_FEATURES, SETUP_NEURAL_PLAYER_INPUTS, SETUP_NEURAL_V5_FEATURE_COUNT, SETUP_NEURAL_V6_FEATURE_COUNT,
  setupNeuralPlayerSupported,
} from './setup-neural-features.js'
import {
  boundSetupNeuralAdjustment, compatibleSetupNeuralModel, quantizeSetupNeuralFeature,
  SETUP_NEURAL_FEATURE_QUANTIZATION, SETUP_NEURAL_MAX_ADJUSTMENT, SETUP_NEURAL_OPENING_VERSION, SETUP_NEURAL_VERSION,
  setupNeuralAdjustment, setupNeuralOpeningAdjustment, usesSetupNeuralBrHistory, usesSetupOpening,
  type SetupNeuralModel, type SetupNeuralOpeningCorrection, type SetupNeuralWeights,
} from './setup-neural-model.js'
import {
  fitOpeningResidual, fitSetupOpeningTargets, fitSetupOpeningTargetsParallel, openingPredictorColumns,
  type OpeningResidualObservation, type SetupOpeningFit, type SetupOpeningFitInput,
} from './setup-neural-opening-fit.js'
import { frozenPairIndices, teamWon } from './setup-neural-pairs.js'
import { runSetupTrainingWorker, setupTrainingWorkerUrl } from './setup-neural-workers.js'
import { fitSetupRoleMix, type RoleMixObservation } from './setup-role-mix.js'

const DAY = 86_400
const HOLDOUT_DAYS = 6
const TUNING_DAYS = 5
const MIN_TRAINING = 6_000
const MIN_TUNING = 1_200
const MIN_HOLDOUT = 2_500
const MIN_HOLDOUT_DAYS = 4
const MIN_PRODUCTION_CAP_DAYS = 3
const MIN_TARGET = 30
const MIN_CAP = 500
const MIN_CAP_PAIRS = 80
const SEATS = PLATOON_SIZE * 2
const BATCH_SIZE = 192
const EPOCHS = 7
const LEARNING_RATE = 0.003
const MIN_IMPROVEMENT = 0.0001
const SIX_HOURS = DAY / 4
const BLENDS = [0.125, 0.25, 0.5, 0.75, 1] as const
const PAIR_TUNING_WEIGHT = 0.3
type Scope = 'assignment' | 'player'

interface FitConfig {
  scope: Scope
  hidden: number
  halfLifeDays: number | null
  penalty: number
  linear: boolean
  pairWeight: number
  nearbyCaps: boolean
  averageEpochs: number
  seed: number
}

const SHAPES = [
  { hidden: 6, halfLifeDays: null, penalty: 0.01 },
  { hidden: 8, halfLifeDays: 21, penalty: 0.014 },
  { hidden: 10, halfLifeDays: 7, penalty: 0.022 },
  { hidden: 6, halfLifeDays: 7, penalty: 0.032 },
  { hidden: 10, halfLifeDays: null, penalty: 0.032 },
  { hidden: 12, halfLifeDays: 21, penalty: 0.022 },
  { hidden: 6, halfLifeDays: 14, penalty: 0.045 },
]

interface Calibration { intercept: number; slope: number }

export interface SetupNeuralComparison {
  count: number
  referenceLoss: number | null
  candidateLoss: number | null
  referenceAccuracy: number | null
  candidateAccuracy: number | null
  difference: number | null
  upper95: number | null
  /** Bonferroni one-sided upper bound when both model scopes are tested. */
  upper975: number | null
  improvedDays: number
  days: number
}

export interface SetupNeuralTrainingResult {
  model: SetupNeuralModel | null
  adopted: boolean
  reason: 'adopted' | 'insufficient-history' | 'insufficient-new-results' | 'no-improvement'
  trainingCount: number
  tuningCount: number
  holdoutCount: number
  tuningStartsAt: number
  holdoutStartsAt: number
  fitCount: number
  workers: number
  openingTargets: number
  halfLifeDays: number | null
  selectedFits: readonly FitConfig[]
  selectedScope: Scope | null
  scopes: { scope: Scope; passed: boolean; fitCount: number; blend: number; openingCorrection: boolean;
    evaluation: NonNullable<SetupNeuralTrainingResult['evaluation']> }[]
  evaluation: {
    all: SetupNeuralComparison
    clan: SetupNeuralComparison
    cap: SetupNeuralComparison
    capClan: SetupNeuralComparison
    sameRoster: SetupNeuralComparison
    capSameRoster: SetupNeuralComparison
    /** Assignment changes with baseline odds between 1:2 and 2:1 at the requested BR. */
    capCloseSameRoster: SetupNeuralComparison
    /** Matched holdout comparison against the same fitted seat network without first-sortie supervision. */
    openingCorrection: { cap: SetupNeuralComparison; capSameRoster: SetupNeuralComparison;
      capCloseSameRoster: SetupNeuralComparison; adopted: boolean } | null
    roleMix: { cap: SetupNeuralComparison; changedRoles: SetupNeuralComparison; adopted: boolean } | null
    previous: SetupNeuralComparison | null
    previousClan: SetupNeuralComparison | null
    previousSameRoster: SetupNeuralComparison | null
    previousCloseSameRoster: SetupNeuralComparison | null
    /** Read-only comparison to a supplied earlier fit on the common BR and holdout. */
    benchmark: SetupNeuralComparison | null
    benchmarkSameRoster: SetupNeuralComparison | null
    benchmarkCloseSameRoster: SetupNeuralComparison | null
    /** Both the weights and their original promotion decision predate every match in these comparisons. */
    benchmarkFresh: SetupNeuralComparison | null
    benchmarkFreshSameRoster: SetupNeuralComparison | null
    /** The same cap after the time split, restricted to squadrons absent from fitting and tuning. */
    population?: { squadrons: number; matches: SetupNeuralComparison; sameRoster: SetupNeuralComparison }
  } | null
}

interface Normalization { means: number[]; scales: number[] }
type FitData = Pick<SetupNeuralExamples, 'winner' | 'baseline' | 'startsAt' | 'support' | 'caps'>
type MatchIndices = readonly number[] | Uint32Array
type SeatArrays = Pick<SetupNeuralExamples, 'features' | 'support'>

interface PairLocations {
  /** Raw match team IDs identify sides, labels, caps and timestamps. */
  teams: Uint32Array
  /** Each appearance's incumbent own-minus-opponent score at the shared earlier cutoff. */
  baseline: Float32Array
  /** Frozen feature rows start after the ordinary match-team rows. */
  teamOffset: number
}

function pairReference(pairs: PairLocations, first: number, calibration: Calibration, orderIntercept = 0): number {
  const sideDifference = 2 * (pairs.teams[first + 1]! % 2 - pairs.teams[first]! % 2)
  return orderIntercept + sideDifference * calibration.intercept + calibration.slope * (pairs.baseline[first]! - pairs.baseline[first + 1]!)
}

/** Estimate the win-stay/lose-shift pair order intercept on earlier pairs before fitting or scoring. */
function fitPairOrderIntercept(data: FitData, pairs: PairLocations, indices: Uint32Array, calibration: Calibration): number {
  if (indices.length < 20) return 0
  let intercept = 0
  for (let iteration = 0; iteration < 12; iteration++) {
    let gradient = -0.5 * intercept
    let curvature = 0.5
    for (let i = 0; i < indices.length; i++) {
      const offset = 2 * indices[i]!
      const target = teamWon(data.winner, pairs.teams[offset]!)
      const prob = sigmoid(pairReference(pairs, offset, calibration, intercept))
      gradient += target - prob
      curvature += prob * (1 - prob)
    }
    const step = clamp(gradient / curvature, -0.5, 0.5)
    intercept = clamp(intercept + step, -1.5, 1.5)
    if (Math.abs(step) < 1e-6) break
  }
  return intercept
}

interface Network {
  hidden: number
  width: number
  weights: Float64Array
  biasStart: number
  outputStart: number
  linearStart: number
  activations: Float64Array
  adjustments: Float64Array
}

interface Batch {
  gradient: Float64Array
  firstMoment: Float64Array
  secondMoment: Float64Array
  step: number
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
const sigmoid = (logit: number) => 1 / (1 + Math.exp(-logit))
const logLoss = (target: number, logit: number) => Math.max(0, logit) + Math.log1p(Math.exp(-Math.abs(logit))) - target * logit

function randomGenerator(seed: number): () => number {
  let state = seed | 0
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 0x1_0000_0000
  }
}

function newNetwork(width: number, config: FitConfig, random: () => number): Network {
  const { hidden, linear } = config
  const biasStart = width * hidden
  const outputStart = biasStart + hidden
  const linearStart = outputStart + hidden
  const weights = new Float64Array(linearStart + (linear ? width : 0))
  const scale = Math.sqrt(2 / (width + hidden))
  for (let i = 0; i < biasStart; i++) weights[i] = (2 * random() - 1) * scale
  return {
    hidden, width, weights, biasStart, outputStart, linearStart,
    activations: new Float64Array(SEATS * hidden), adjustments: new Float64Array(SEATS),
  }
}

function featureWidth(data: SetupNeuralExamples): number {
  const length = data.winner.length
  const width = data.features.length / (length * SEATS)
  const frozen = data.frozenPairs
  if (!Number.isSafeInteger(width) || width <= 0 || width > 128
    || data.baseline.length !== length || data.startsAt.length !== length || data.availableAt.length !== length
    || data.targetSide.length !== length || data.caps.length !== length || data.support.length !== length * SEATS
    || data.rosters.length !== 2 * length || data.assignments.length !== 2 * length
    || (data.openingTargets && data.openingTargets.length !== data.support.length)
    || (frozen && (frozen.teams.length % 2 !== 0 || frozen.baseline.length !== frozen.teams.length
      || frozen.support.length !== frozen.teams.length * PLATOON_SIZE || frozen.features.length !== frozen.support.length * width))) return 0
  return width
}

function normalization(data: SeatArrays, training: readonly number[], width: number, columns: readonly number[]): Normalization | null {
  const sums = new Float64Array(columns.length)
  const squares = new Float64Array(columns.length)
  let supported = 0
  for (const match of training) {
    const firstSeat = match * SEATS
    for (let seat = firstSeat; seat < firstSeat + SEATS; seat++) {
      if (!data.support[seat]) continue
      supported++
      const offset = seat * width
      for (let i = 0; i < columns.length; i++) {
        const value = data.features[offset + columns[i]!]!
        sums[i] = sums[i]! + value
        squares[i] = squares[i]! + value ** 2
      }
    }
  }
  if (!supported) return null
  const means = Array.from(sums, sum => sum / supported)
  const scales = Array.from(squares, (sum, i) => Math.sqrt(Math.max(0.0001, sum / supported - means[i]! ** 2)))
  return { means, scales }
}

function normalizeFeatures(data: SeatArrays, normalized: Int8Array, width: number, columns: readonly number[], { means, scales }: Normalization): void {
  for (let seat = 0; seat < data.support.length; seat++) {
    if (!data.support[seat]) continue
    const offset = seat * width
    const destination = seat * columns.length
    for (let i = 0; i < columns.length; i++) {
      normalized[destination + i] = quantizeSetupNeuralFeature(data.features[offset + columns[i]!]!, means[i]!, scales[i]!)
    }
  }
}

/** Pairwise probability calibration is fitted independently but on the same earlier dates. */
function calibrate(
  data: FitData, indices: MatchIndices, correction?: Float64Array, blend = 1,
): Calibration {
  let intercept = 0
  let slope = 1
  for (let iteration = 0; iteration < 12; iteration++) {
    let interceptGradient = 0.01 * intercept
    let slopeGradient = 0.01 * (slope - 1)
    let interceptCurvature = 0.01
    let slopeCurvature = 0.01
    let jointCurvature = 0
    for (let position = 0; position < indices.length; position++) {
      const index = indices[position]!
      const raw = data.baseline[index]! + blend * (correction?.[position] ?? 0)
      const probability = sigmoid(intercept + slope * raw)
      const error = probability - data.winner[index]!
      const curvature = probability * (1 - probability)
      interceptGradient += error
      slopeGradient += error * raw
      interceptCurvature += curvature
      jointCurvature += curvature * raw
      slopeCurvature += curvature * raw * raw
    }
    const determinant = interceptCurvature * slopeCurvature - jointCurvature ** 2
    const nextIntercept = clamp(intercept - (slopeCurvature * interceptGradient - jointCurvature * slopeGradient) / determinant, -2, 2)
    const nextSlope = clamp(slope - (interceptCurvature * slopeGradient - jointCurvature * interceptGradient) / determinant, 0.05, 4)
    if (Math.abs(intercept - nextIntercept) + Math.abs(slope - nextSlope) < 1e-7) break
    intercept = nextIntercept
    slope = nextSlope
  }
  return { intercept, slope }
}

function forwardTeam(network: Network, normalized: Int8Array, supported: Uint8Array, team: number, cache: number): number {
  const { weights, width, hidden, biasStart, outputStart, linearStart, activations, adjustments } = network
  const firstSeat = team * PLATOON_SIZE
  let correction = 0
  for (let seat = 0; seat < PLATOON_SIZE; seat++) {
    if (!supported[firstSeat + seat]) continue
    const start = (firstSeat + seat) * width
    let raw = 0
    if (linearStart < weights.length) {
      for (let feature = 0; feature < width; feature++) raw += normalized[start + feature]! * weights[linearStart + feature]!
      raw /= SETUP_NEURAL_FEATURE_QUANTIZATION
    }
    for (let neuron = 0; neuron < hidden; neuron++) {
      const weightStart = neuron * width
      let inner = 0
      for (let feature = 0; feature < width; feature++) inner += normalized[start + feature]! * weights[weightStart + feature]!
      const value = Math.tanh(weights[biasStart + neuron]! + inner / SETUP_NEURAL_FEATURE_QUANTIZATION)
      activations[(cache + seat) * hidden + neuron] = value
      raw += value * weights[outputStart + neuron]!
    }
    const adjustment = boundSetupNeuralAdjustment(raw)
    adjustments[cache + seat] = adjustment
    correction += adjustment
  }
  return correction
}

function backpropagate(
  network: Network, normalized: Int8Array, supported: Uint8Array, team: number, cache: number,
  error: number, gradient: Float64Array,
): void {
  const { weights, width, hidden, biasStart, outputStart, linearStart, activations, adjustments } = network
  const firstSeat = team * PLATOON_SIZE
  for (let seat = 0; seat < PLATOON_SIZE; seat++) {
    if (!supported[firstSeat + seat]) continue
    const start = (firstSeat + seat) * width
    const seatError = error * (1 - (adjustments[cache + seat]! / SETUP_NEURAL_MAX_ADJUSTMENT) ** 2)
    if (linearStart < weights.length) {
      const featureError = seatError / SETUP_NEURAL_FEATURE_QUANTIZATION
      for (let feature = 0; feature < width; feature++) {
        gradient[linearStart + feature] = gradient[linearStart + feature]! + featureError * normalized[start + feature]!
      }
    }
    for (let neuron = 0; neuron < hidden; neuron++) {
      const weightStart = neuron * width
      const value = activations[(cache + seat) * hidden + neuron]!
      const hiddenError = seatError * (1 - value ** 2) * weights[outputStart + neuron]!
      gradient[outputStart + neuron] = gradient[outputStart + neuron]! + seatError * value
      gradient[biasStart + neuron] = gradient[biasStart + neuron]! + hiddenError
      const featureError = hiddenError / SETUP_NEURAL_FEATURE_QUANTIZATION
      for (let feature = 0; feature < width; feature++) {
        const position = weightStart + feature
        gradient[position] = gradient[position]! + featureError * normalized[start + feature]!
      }
    }
  }
}

function updateWeights(network: Network, batch: Batch, total: number, penalty: number, totalSteps: number): void {
  const { weights, biasStart, outputStart } = network
  const { gradient, firstMoment, secondMoment } = batch
  const step = ++batch.step
  const lr = LEARNING_RATE * (0.1 + 0.9 * 0.5 * (1 + Math.cos(Math.PI * Math.min(step, totalSteps) / Math.max(1, totalSteps))))
  const firstCorrection = 1 - 0.9 ** step
  const secondCorrection = 1 - 0.999 ** step
  for (let i = 0; i < weights.length; i++) {
    const isBias = i >= biasStart && i < outputStart
    const value = gradient[i]! / total
    const first = 0.9 * firstMoment[i]! + 0.1 * value
    const second = 0.999 * secondMoment[i]! + 0.001 * value ** 2
    firstMoment[i] = first
    secondMoment[i] = second
    if (!isBias) weights[i] = weights[i]! * (1 - lr * penalty)
    weights[i] = weights[i]! - (lr * first / firstCorrection) / (Math.sqrt(second / secondCorrection) + 1e-8)
  }
  gradient.fill(0)
}

function shuffle(order: number[], random: () => number): void {
  for (let i = order.length - 1; i > 0; i--) {
    const swap = Math.floor((i + 1) * random())
    const held = order[i]!
    order[i] = order[swap]!
    order[swap] = held
  }
}

/** All stages retain weight. The local component falls to half at a distance of 2.0 BR. */
function capRelevance(cap: number, requestedCap: number): number {
  return requestedCap === 0 ? 1 : 0.25 + 0.75 / (1 + ((cap - requestedCap) / 20) ** 2)
}

function trainNetwork(input: FitInput, config: FitConfig): Network {
  const { data, normalized, width, training: indices, trainingPairs, trainingCalibration: calibration, tuningStartsAt, cap } = input
  const random = randomGenerator(config.seed)
  const network = newNetwork(width, config, random)
  const parameters = network.weights.length
  const batch: Batch = {
    gradient: new Float64Array(parameters), firstMoment: new Float64Array(parameters),
    secondMoment: new Float64Array(parameters), step: 0,
  }
  const order = [...indices]
  const pairOrder = config.pairWeight ? [...trainingPairs] : []
  const pairWeight = pairOrder.length ? config.pairWeight * order.length / pairOrder.length : 0
  const matchWeights = new Float64Array(data.winner.length)
  for (const index of indices) {
    const recency = config.halfLifeDays === null ? 1 : 2 ** ((data.startsAt[index]! - tuningStartsAt) / (DAY * config.halfLifeDays))
    matchWeights[index] = recency * (config.nearbyCaps ? capRelevance(data.caps[index]!, cap) : 1)
  }
  const averaged = new Float64Array(parameters)
  const totalSteps = EPOCHS * Math.ceil(order.length / BATCH_SIZE)
  for (let epoch = 0; epoch < EPOCHS; epoch++) {
    shuffle(order, random)
    shuffle(pairOrder, random)
    // AdamW moments and weights from each batch feed the next batch.
    for (let start = 0; start < order.length; start += BATCH_SIZE) {
      const end = Math.min(order.length, start + BATCH_SIZE)
      let total = 0
      for (let position = start; position < end; position++) {
        const index = order[position]!
        const first = 2 * index
        const second = first + 1
        const correction = forwardTeam(network, normalized, data.support, first, 0)
          - forwardTeam(network, normalized, data.support, second, PLATOON_SIZE)
        const logit = calibration.intercept + calibration.slope * (data.baseline[index]! + correction)
        const weight = matchWeights[index]!
        const error = weight * calibration.slope * (sigmoid(logit) - data.winner[index]!)
        backpropagate(network, normalized, data.support, first, 0, error, batch.gradient)
        backpropagate(network, normalized, data.support, second, PLATOON_SIZE, -error, batch.gradient)
        total += weight
      }
      // Both assignments and both encountered opponents use information from before the earlier battle.
      const pairEnd = Math.floor(end * pairOrder.length / order.length)
      for (let p = Math.floor(start * pairOrder.length / order.length); p < pairEnd; p++) {
        const offset = 2 * pairOrder[p]!
        const first = input.pairs.teamOffset + offset
        const second = first + 1
        const correction = forwardTeam(network, normalized, data.support, first, 0)
          - forwardTeam(network, normalized, data.support, second, PLATOON_SIZE)
        const logit = pairReference(input.pairs, offset, calibration, input.pairOrderIntercept) + calibration.slope * correction
        const weight = pairWeight * matchWeights[Math.floor(input.pairs.teams[offset + 1]! / 2)]!
        const error = weight * calibration.slope * (sigmoid(logit) - teamWon(data.winner, input.pairs.teams[offset]!))
        backpropagate(network, normalized, data.support, first, 0, error, batch.gradient)
        backpropagate(network, normalized, data.support, second, PLATOON_SIZE, -error, batch.gradient)
        total += weight
      }
      updateWeights(network, batch, total, config.penalty, totalSteps)
    }
    if (epoch >= EPOCHS - config.averageEpochs) {
      for (let i = 0; i < parameters; i++) averaged[i] = averaged[i]! + network.weights[i]!
    }
  }
  // Freeze the exact precision used by the compact JSON model before tuning and testing it.
  for (let i = 0; i < parameters; i++) network.weights[i] = Math.round(1e8 * averaged[i]! / config.averageEpochs) / 1e8
  return network
}

interface Candidate {
  model: SetupNeuralModel
  calibration: Calibration
  seatCalibration?: Calibration
  openingControlCalibration?: Calibration
  halfLifeDays: number | null
  fits: FitConfig[]
}

interface FitInput {
  data: FitData
  normalized: Int8Array
  width: number
  training: MatchIndices
  tuning: MatchIndices
  pairs: PairLocations
  trainingPairs: Uint32Array
  tuningPairs: Uint32Array
  cap: number
  tuningStartsAt: number
  trainingCalibration: Calibration
  pairOrderIntercept: number
}

interface FitResult {
  config: FitConfig
  network: Network
  tuningTeams: Float64Array
}

interface Selection {
  fits: FitResult[]
  calibration: Calibration
  blend: number
  tuningLoss: number
}

function fitConfiguration(input: FitInput, config: FitConfig): FitResult {
  const { data, normalized, tuning } = input
  const network = trainNetwork(input, config)
  const tuningTeams = new Float64Array(2 * (tuning.length + input.tuningPairs.length))
  for (let i = 0; i < tuning.length; i++) {
    for (let side = 0; side < 2; side++) tuningTeams[2 * i + side] = forwardTeam(network, normalized, data.support, 2 * tuning[i]! + side, 0)
  }
  for (let i = 0; i < input.tuningPairs.length; i++) {
    const first = input.pairs.teamOffset + 2 * input.tuningPairs[i]!
    for (let side = 0; side < 2; side++) {
      tuningTeams[2 * (tuning.length + i) + side] = forwardTeam(network, normalized, data.support, first + side, 0)
    }
  }
  return { config, network, tuningTeams }
}

function tuningCohort(input: FitInput, reference: Calibration) {
  const { data, tuning, tuningPairs, cap } = input
  const dayIndex = new Map<number, number>()
  const matches = Array.from(tuning, match => {
    const day = Math.floor(data.startsAt[match]! / DAY)
    if (!dayIndex.has(day)) dayIndex.set(day, dayIndex.size)
    return {
      target: data.winner[match]!, base: data.baseline[match]!, day: dayIndex.get(day)!,
      referenceLoss: logLoss(data.winner[match]!, reference.intercept + reference.slope * data.baseline[match]!),
      weight: capRelevance(data.caps[match]!, cap),
    }
  })
  const pairs = []
  for (let i = 0; tuningPairs.length >= MIN_CAP_PAIRS && i < tuningPairs.length; i++) {
    const offset = 2 * tuningPairs[i]!
    const base = pairReference(input.pairs, offset, reference, input.pairOrderIntercept)
    const target = teamWon(data.winner, input.pairs.teams[offset]!)
    const later = Math.floor(input.pairs.teams[offset + 1]! / 2)
    const day = dayIndex.get(Math.floor(data.startsAt[later]! / DAY))!
    const weight = capRelevance(data.caps[later]!, cap)
    const a = 2 * (tuning.length + i)
    pairs.push({ a, b: a + 1, base, target, day, weight, referenceLoss: logLoss(target, base) })
  }
  const matchMass = matches.reduce((sum, row) => sum + row.weight, 0)
  const pairMass = pairs.reduce((sum, row) => sum + row.weight, 0)
  for (const row of matches) row.weight /= matchMass
  for (const row of pairs) row.weight *= PAIR_TUNING_WEIGHT / pairMass
  const dayShares = new Float64Array(dayIndex.size)
  const mass = pairs.length ? 1 + PAIR_TUNING_WEIGHT : 1
  for (const rows of [matches, pairs]) {
    for (const row of rows) dayShares[row.day] = dayShares[row.day]! + row.weight / mass
  }
  return { matches, pairs, dayShares, slope: reference.slope }
}

function averageTuningTeams(fits: readonly FitResult[]): Float64Array {
  const teams = new Float64Array(fits[0]!.tuningTeams.length)
  for (const fit of fits) for (let i = 0; i < teams.length; i++) teams[i] = teams[i]! + fit.tuningTeams[i]! / fits.length
  return teams
}

function tuningFit(input: FitInput, teams: Float64Array, cohort: ReturnType<typeof tuningCohort>, blend: number) {
  const { data, tuning } = input
  const correction = Float64Array.from(tuning, (_, i) => teams[2 * i]! - teams[2 * i + 1]!)
  const calibration = calibrate(data, tuning, correction, blend)
  const days = new Float64Array(cohort.dayShares.length)
  for (let i = 0; i < tuning.length; i++) {
    const row = cohort.matches[i]!
    const logit = calibration.intercept + calibration.slope * (row.base + blend * correction[i]!)
    days[row.day] = days[row.day]! + row.weight * (logLoss(row.target, logit) - row.referenceLoss)
  }
  for (const row of cohort.pairs) {
    const logit = row.base + cohort.slope * blend * (teams[row.a]! - teams[row.b]!)
    days[row.day] = days[row.day]! + row.weight * (logLoss(row.target, logit) - row.referenceLoss)
  }
  const mean = days.reduce((sum, value) => sum + value, 0)
  // One paired day-cluster standard error downweights fits whose advantage comes from a single date.
  const variance = days.reduce((sum, value, day) => sum + (value - cohort.dayShares[day]! * mean) ** 2, 0)
  return { calibration, tuningLoss: mean + Math.sqrt(variance * days.length / (days.length - 1)) }
}

function tunedSelection(input: FitInput, fits: FitResult[], cohort: ReturnType<typeof tuningCohort>): Selection {
  const teams = averageTuningTeams(fits)
  let best: Selection | undefined
  for (const blend of BLENDS) {
    const { calibration, tuningLoss } = tuningFit(input, teams, cohort, blend)
    if (!best || tuningLoss < best.tuningLoss) best = { fits, calibration, tuningLoss, blend }
  }
  return best!
}

function tuneRoleMix(data: SetupNeuralExamples, input: FitInput, selection: Selection, cohort: ReturnType<typeof tuningCohort>) {
  const roles = data.matchRoles
  if (!roles || selection.fits[0]!.config.scope !== 'assignment') return null
  const { intercept, slope } = input.trainingCalibration
  const relevance = (match: number): number => capRelevance(data.caps[match]!, input.cap)
    * 2 ** ((data.startsAt[match]! - input.tuningStartsAt) / (28 * DAY))
  const samples = Array.from(input.training, match => ({
    first: roles.mixes[2 * match]!, second: roles.mixes[2 * match + 1]!,
    firstClan: roles.clans[2 * match]!, secondClan: roles.clans[2 * match + 1]!,
    start: data.startsAt[match]!, won: data.winner[match]!, baselineLogit: intercept + slope * data.baseline[match]!,
    opposition: roles.opposition[match]!, weight: relevance(match),
  }))
  const paired: RoleMixObservation[] = []
  for (const pair of input.trainingPairs) {
    const first = input.pairs.teams[2 * pair]!
    const second = input.pairs.teams[2 * pair + 1]!
    if (roles.mixes[first] === roles.mixes[second]) continue
    const match = Math.floor(first / 2)
    // Frozen scores already control for the two opponents as of the first match.
    paired.push({ first: roles.mixes[first]!, second: roles.mixes[second]!, firstClan: roles.clans[first]!, secondClan: roles.clans[second]!,
      start: data.startsAt[match]!, won: teamWon(data.winner, first), baselineLogit: pairReference(input.pairs, 2 * pair, input.trainingCalibration, input.pairOrderIntercept),
      opposition: 0, weight: relevance(match) })
  }
  const candidates: RoleMixObservation[][] = [samples]
  if (paired.length >= MIN_CAP_PAIRS) {
    const sum = (rows: readonly RoleMixObservation[]) => rows.reduce((mass, row) => mass + row.weight, 0)
    const pairScale = 0.7 * sum(samples) / sum(paired)
    candidates.push(paired, [...samples, ...paired.map(row => ({ ...row, weight: row.weight * pairScale }))])
  }
  const seatTeams = averageTuningTeams(selection.fits)
  const tuningMixes = Uint8Array.from(seatTeams, (_, index) => {
    const team = index < input.tuning.length * 2
      ? 2 * input.tuning[Math.floor(index / 2)]! + index % 2
      : input.pairs.teams[2 * input.tuningPairs[Math.floor(index / 2) - input.tuning.length]! + index % 2]!
    return roles.mixes[team]!
  })
  let tuningLoss = selection.tuningLoss
  let best: { values: number[]; calibration: Calibration; tuningLoss: number } | null = null
  for (const rows of candidates) {
    const values = fitSetupRoleMix(rows, slope)
    if (!values.some(Boolean)) continue
    for (const weight of BLENDS) {
      const teams = seatTeams.map((score, index) => score + weight * values[tuningMixes[index]!]! / selection.blend)
      const fitted = tuningFit(input, teams, cohort, selection.blend)
      if (fitted.tuningLoss < tuningLoss) {
        tuningLoss = fitted.tuningLoss
        best = { values: values.map(score => weight * score), ...fitted }
      }
    }
  }
  return best
}

function tuningOpeningTeams(input: FitInput, features: readonly SetupNeuralOpeningCorrection[], bounded = false): number[][] {
  const { tuning, tuningPairs, pairs, normalized, width, data } = input
  return Array.from({ length: 2 * (tuning.length + tuningPairs.length) }, (_, position) => {
    const team = position < tuning.length * 2 ? 2 * tuning[Math.floor(position / 2)]! + position % 2
      : pairs.teamOffset + 2 * tuningPairs[Math.floor(position / 2) - tuning.length]! + position % 2
    return features.map(predictor => {
      let total = 0
      const firstSeat = team * PLATOON_SIZE
      for (let seat = firstSeat; seat < firstSeat + PLATOON_SIZE; seat++) {
        if (!data.support[seat]) continue
        if (bounded) {
          total += setupNeuralOpeningAdjustment(predictor, normalized, seat * width)
          continue
        }
        let raw = 0
        for (let i = 0; i < width; i++) raw += normalized[seat * width + i]! * predictor.weights[i]!
        total += predictor.bias + raw / SETUP_NEURAL_FEATURE_QUANTIZATION
      }
      return total
    })
  })
}

function tuneOpeningCorrection(input: FitInput, selection: Selection, cohort: ReturnType<typeof tuningCohort>, fit: SetupOpeningFit) {
  const { predictors } = fit
  if (!predictors.length || !cohort.pairs.length) return null
  const seats = averageTuningTeams(selection.fits)
  const profiles = tuningOpeningTeams(input, predictors)
  const rows: OpeningResidualObservation[] = []
  const add = (a: number, b: number, logit: number, slope: number, target: number, weight: number) => {
    const prediction = profiles[a]!.map((value, i) => slope * (value - profiles[b]![i]!))
    rows.push({ prediction, baselineLogit: logit + slope * selection.blend * (seats[a]! - seats[b]!), target, weight })
  }
  const { intercept, slope } = selection.calibration
  for (const [i, row] of cohort.matches.entries()) add(2 * i, 2 * i + 1, intercept + slope * row.base, slope, row.target, row.weight)
  for (const row of cohort.pairs) add(row.a, row.b, row.base, cohort.slope, row.target, row.weight)
  const scales = fitOpeningResidual(rows, predictors.length)
  const bias = predictors.reduce((sum, predictor, i) => sum + predictor.bias * scales[i]!, 0)
  const weights = Array.from({ length: input.width }, (_, column) =>
    predictors.reduce((sum, predictor, i) => sum + predictor.weights[column]! * scales[i]!, 0))
  const round = (value: number) => Math.round(1e8 * value) / 1e8
  let tuningLoss = selection.tuningLoss
  let best: { correction: SetupNeuralOpeningCorrection; calibration: Calibration; tuningLoss: number } | null = null
  for (const scale of BLENDS) {
    const correction = { bias: round(bias * scale), weights: weights.map(weight => round(weight * scale)) }
    if (!correction.weights.some(Boolean) && !correction.bias) continue
    const predictions = tuningOpeningTeams(input, [correction], true)
    const totals = seats.map((score, i) => score + predictions[i]![0]! / selection.blend)
    const fitted = tuningFit(input, totals, cohort, selection.blend)
    if (fitted.tuningLoss < tuningLoss) {
      tuningLoss = fitted.tuningLoss
      best = { correction, ...fitted }
    }
  }
  return best
}

/** Restore unused columns so each version remains a prefix of the live feature vector. */
function storedColumns(values: ArrayLike<number>, columns: readonly number[], width: number, omitted = 0): number[] {
  if (columns.length === width) return Array.from(values)
  const result = Array<number>(width).fill(omitted)
  for (const [i, column] of columns.entries()) result[column] = values[i]!
  return result
}

function networkWeights(network: Network, columns: readonly number[], storedWidth: number): SetupNeuralWeights {
  const { weights, width, hidden, biasStart, outputStart, linearStart } = network
  const inputWeights: number[] = []
  for (let neuron = 0; neuron < hidden; neuron++) {
    inputWeights.push(...storedColumns(weights.subarray(neuron * width, (neuron + 1) * width), columns, storedWidth))
  }
  return {
    inputWeights, hiddenBias: Array.from(weights.subarray(biasStart, outputStart)),
    outputWeights: Array.from(weights.subarray(outputStart, linearStart)),
    ...(weights.length > linearStart ? { linearWeights: storedColumns(weights.subarray(linearStart), columns, storedWidth) } : {}),
  }
}

function chooseCandidate(
  data: SetupNeuralExamples, { norm, input, columns, width }: PreparedVariant,
  cap: number, now: number, fits: readonly FitResult[], openingFit?: SetupOpeningFit,
): Candidate {
  let trainedThrough = 0
  const trainingCaps = new Set<number>()
  for (const indices of [input.training, input.tuning]) {
    for (const i of indices) {
      trainedThrough = Math.max(trainedThrough, data.availableAt[i]!)
      if (data.transfer) trainingCaps.add(data.caps[i]!)
    }
  }
  const cohort = tuningCohort(input, calibrate(input.data, input.tuning))
  const single = fits.map(fit => tunedSelection(input, [fit], cohort))
  let best = single.reduce((first, next) => next.tuningLoss < first.tuningLoss ? next : first)
  while (best.fits.length < 3) {
    // A member earns its place from its incremental predictions alongside the already selected members.
    const selected = best
    for (const fit of fits) {
      if (selected.fits.includes(fit)) continue
      const ensemble = tunedSelection(input, [...selected.fits, fit], cohort)
      if (ensemble.tuningLoss < best.tuningLoss) best = ensemble
    }
    if (best === selected) break
  }
  const { calibration, blend } = best
  const scope = best.fits[0]!.config.scope
  const networks = best.fits.map(fit => fit.network)
  const version = width === SETUP_NEURAL_V5_FEATURE_COUNT ? 5 : width === SETUP_NEURAL_V6_FEATURE_COUNT ? 6 : SETUP_NEURAL_VERSION
  const [primary, ...members] = networks.map(network => networkWeights(network, columns, width))
  let roleMix = data.transfer ? null : tuneRoleMix(data, input, best, cohort)
  let opening = openingFit ? tuneOpeningCorrection(input, best, cohort, openingFit) : null
  // Choose one residual during tuning. The same holdout never chooses between residual variants.
  if (opening && roleMix && roleMix.tuningLoss <= opening.tuningLoss) opening = null
  if (opening) roleMix = null
  return {
    model: {
      version: opening ? SETUP_NEURAL_OPENING_VERSION : version, scope,
      means: storedColumns(norm.means, columns, width), scales: storedColumns(norm.scales, columns, width, 1),
      ...primary!, ...(members.length ? { members } : {}), blend,
      caps: data.transfer ? [...trainingCaps].sort((a, b) => a - b) : [cap],
      ...(data.transfer ? { transfer: true as const } : {}),
      ...(data.transfer?.brHistory ? { brHistory: true as const } : {}),
      ...(roleMix ? { roleMix: roleMix.values } : {}),
      ...(opening ? { openingCorrection: { bias: opening.correction.bias,
        weights: storedColumns(opening.correction.weights, columns, width) } } : {}),
      ...(version === SETUP_NEURAL_VERSION && scope === 'assignment' && data.openingSeats ? { opening: true } : {}),
      trainedThrough, validatedThrough: now,
    },
    calibration: opening?.calibration ?? roleMix?.calibration ?? calibration, ...(roleMix ? { seatCalibration: calibration } : {}),
    ...(opening ? { openingControlCalibration: calibration } : {}),
    halfLifeDays: best.fits[0]!.config.halfLifeDays, fits: best.fits.map(fit => fit.config),
  }
}

function historicalTeam(model: SetupNeuralModel, data: SeatArrays, team: number, width: number): number {
  let score = 0
  for (let seat = 0; seat < PLATOON_SIZE; seat++) {
    const player = team * PLATOON_SIZE + seat
    const offset = player * width
    score += setupNeuralAdjustment(model, data.features.subarray(offset, offset + width), !!data.support[player])
  }
  return score
}

function mixScore(model: SetupNeuralModel, data: SetupNeuralExamples, team: number): number {
  return model.roleMix?.[data.matchRoles?.mixes[team] ?? -1] ?? 0
}

/** A player-only membership score cancels for the same eight, regardless of equipment evidence or seat order. */
function frozenDifference(model: SetupNeuralModel, data: SetupNeuralExamples, first: number, width: number): number {
  const frozen = data.frozenPairs!
  return model.scope === 'player' ? 0 : historicalTeam(model, frozen, first, width) - historicalTeam(model, frozen, first + 1, width)
    + mixScore(model, data, frozen.teams[first]!) - mixScore(model, data, frozen.teams[first + 1]!)
}

function historicalTeams(model: SetupNeuralModel, data: SetupNeuralExamples, indices: MatchIndices, width: number): Float64Array {
  const teams = new Float64Array(indices.length * 2)
  for (let i = 0; i < indices.length; i++) {
    const match = indices[i]!
    // The old and new fits use the same calibration cohort. The comparison itself is restricted to the validated BR.
    for (let side = 0; side < 2; side++) {
      const team = 2 * match + side
      teams[2 * i + side] = historicalTeam(model, data, team, width) + mixScore(model, data, team)
    }
  }
  return teams
}

interface Block { count: number; difference: number }

interface LossAccumulator {
  count: number
  reference: number
  candidate: number
  referenceCorrect: number
  candidateCorrect: number
  blocks: Map<number, Block>
  days: Map<number, Block>
}

const lossAccumulator = (): LossAccumulator => ({
  count: 0, reference: 0, candidate: 0, referenceCorrect: 0, candidateCorrect: 0, blocks: new Map(), days: new Map(),
})

function addBlock(blocks: Map<number, Block>, key: number, difference: number): void {
  const block = blocks.get(key) ?? { count: 0, difference: 0 }
  block.count++
  block.difference += difference
  blocks.set(key, block)
}

function accumulate(loss: LossAccumulator, timestamp: number, reference: number, candidate: number): void {
  loss.count++
  loss.reference += reference
  loss.candidate += candidate
  loss.referenceCorrect += reference === Math.LN2 ? 0.5 : Number(reference < Math.LN2)
  loss.candidateCorrect += candidate === Math.LN2 ? 0.5 : Number(candidate < Math.LN2)
  const difference = candidate - reference
  addBlock(loss.blocks, Math.floor(timestamp / SIX_HOURS), difference)
  addBlock(loss.days, Math.floor(timestamp / DAY), difference)
}

function summarize(loss: LossAccumulator): SetupNeuralComparison {
  const { count, reference, candidate, blocks, days } = loss
  if (!count) return { count, referenceLoss: null, candidateLoss: null, referenceAccuracy: null, candidateAccuracy: null,
    difference: null, upper95: null, upper975: null, improvedDays: 0, days: 0 }
  const difference = (candidate - reference) / count
  let sums = 0
  for (const block of blocks.values()) sums += (block.difference - block.count * difference) ** 2
  // Pair the same matches and cluster the loss differences in six-hour blocks.
  const error = blocks.size < 2 ? null : Math.sqrt(sums * blocks.size / (blocks.size - 1)) / count
  const upper95 = error === null ? null : difference + 1.645 * error
  const upper975 = error === null ? null : difference + 1.96 * error
  let improvedDays = 0
  for (const day of days.values()) if (day.difference < 0) improvedDays++
  return { count, referenceLoss: reference / count, candidateLoss: candidate / count,
    referenceAccuracy: loss.referenceCorrect / count, candidateAccuracy: loss.candidateCorrect / count,
    difference, upper95, upper975, improvedDays, days: days.size }
}

interface ComparisonModel {
  model: SetupNeuralModel
  calibration: Calibration
  teams: Float64Array
}

function comparisonModel(
  model: SetupNeuralModel | null, data: SetupNeuralExamples, tuning: MatchIndices, holdout: MatchIndices, width: number,
): ComparisonModel | null {
  if (!model) return null
  const corrections = historicalTeams(model, data, tuning, width)
  return {
    model,
    calibration: calibrate(data, tuning, Float64Array.from(tuning, (_, i) => corrections[2 * i]! - corrections[2 * i + 1]!)),
    teams: historicalTeams(model, data, holdout, width),
  }
}

function withoutOpeningCorrection(candidate: Candidate): Candidate | null {
  const calibration = candidate.openingControlCalibration
  if (!calibration) return null
  const { openingCorrection: _opening, ...model } = candidate.model
  return { model: { ...model, version: SETUP_NEURAL_VERSION }, calibration, halfLifeDays: candidate.halfLifeDays, fits: candidate.fits }
}

function withheldSide(data: SetupNeuralExamples, team: number): boolean {
  return data.withheldClans?.has(data.matchRoles?.clans[team] ?? 0) ?? false
}

function evaluate(data: SetupNeuralExamples, candidate: Candidate, preparation: PreparedTraining, input: FitInput):
NonNullable<SetupNeuralTrainingResult['evaluation']> {
  const { holdout, comparator, benchmark, cap: currentCap } = preparation
  const { tuning } = input
  const width = data.features.length / data.support.length
  const baseline = calibrate(data, tuning)
  const previous = comparisonModel(comparator, data, tuning, holdout, width)
  const external = comparisonModel(benchmark, data, tuning, holdout, width)
  const openingControl = withoutOpeningCorrection(candidate)
  const all = lossAccumulator()
  const clan = lossAccumulator()
  const cap = lossAccumulator()
  const capClan = lossAccumulator()
  const withheldClans = new Set<number>()
  const withheldMatches = lossAccumulator()
  const withheldPairs = lossAccumulator()
  const old = lossAccumulator()
  const oldClan = lossAccumulator()
  const bench = lossAccumulator()
  const benchFresh = lossAccumulator()
  const sameRoster = lossAccumulator()
  const capSameRoster = lossAccumulator()
  const capCloseSameRoster = lossAccumulator()
  const previousSameRoster = lossAccumulator()
  const previousCloseSameRoster = lossAccumulator()
  const benchmarkSameRoster = lossAccumulator()
  const benchmarkCloseSameRoster = lossAccumulator()
  const benchmarkFreshSameRoster = lossAccumulator()
  const roleMixMatches = lossAccumulator()
  const roleMixPairs = lossAccumulator()
  const openingMatches = lossAccumulator()
  const openingPairs = lossAccumulator()
  const openingClosePairs = lossAccumulator()
  for (let position = 0; position < holdout.length; position++) {
    const index = holdout[position]!
    const timestamp = data.startsAt[index]!
    const base = data.baseline[index]!
    const target = data.winner[index]!
    // Score the actual serialized model through the runtime's quantization, support and feature projection.
    const seatScore = base + historicalTeam(candidate.model, data, 2 * index, width) - historicalTeam(candidate.model, data, 2 * index + 1, width)
    const interaction = mixScore(candidate.model, data, 2 * index) - mixScore(candidate.model, data, 2 * index + 1)
    const fitted = seatScore + interaction
    const referenceLoss = logLoss(target, baseline.intercept + baseline.slope * base)
    const candidateLoss = logLoss(target, candidate.calibration.intercept + candidate.calibration.slope * fitted)
    accumulate(all, timestamp, referenceLoss, candidateLoss)
    const targetClan = !!data.targetSide[index]
    if (targetClan) accumulate(clan, timestamp, referenceLoss, candidateLoss)
    if (data.caps[index] !== currentCap) continue
    accumulate(cap, timestamp, referenceLoss, candidateLoss)
    if (targetClan) accumulate(capClan, timestamp, referenceLoss, candidateLoss)
    if (withheldSide(data, 2 * index) || withheldSide(data, 2 * index + 1)) {
      for (const team of [2 * index, 2 * index + 1]) {
        if (withheldSide(data, team)) withheldClans.add(data.matchRoles!.clans[team]!)
      }
      accumulate(withheldMatches, timestamp, referenceLoss, candidateLoss)
    }
    if (openingControl) {
      const { model, calibration } = openingControl
      const score = base + historicalTeam(model, data, 2 * index, width) - historicalTeam(model, data, 2 * index + 1, width)
      accumulate(openingMatches, timestamp, logLoss(target, calibration.intercept + calibration.slope * score), candidateLoss)
    }
    if (candidate.seatCalibration && interaction !== 0) {
      const { intercept, slope } = candidate.seatCalibration
      accumulate(roleMixMatches, timestamp, logLoss(target, intercept + slope * seatScore), candidateLoss)
    }
    for (const [other, losses] of [[previous, old], [external, bench]] as const) {
      if (!other) continue
      const score = base + other.teams[2 * position]! - other.teams[2 * position + 1]!
      const priorLoss = logLoss(target, other.calibration.intercept + other.calibration.slope * score)
      accumulate(losses, timestamp, priorLoss, candidateLoss)
      if (other === previous && targetClan) accumulate(oldClan, timestamp, priorLoss, candidateLoss)
      if (other === external && benchmark && timestamp > benchmark.validatedThrough) {
        accumulate(benchFresh, timestamp, priorLoss, candidateLoss)
      }
    }
  }
  for (const pair of frozenPairIndices(data, holdout)) {
    const a = 2 * pair
    const b = a + 1
    const first = input.pairs.teams[a]!
    const second = input.pairs.teams[b]!
    const later = Math.floor(second / 2)
    const timestamp = data.startsAt[later]!
    const target = teamWon(data.winner, first)
    const base = pairReference(input.pairs, a, baseline, input.pairOrderIntercept)
    // Both assignments and their opponent controls were reconstructed before the first battle started.
    const difference = frozenDifference(candidate.model, data, a, width)
    const referenceLoss = logLoss(target, base)
    const candidateLoss = logLoss(target, base + baseline.slope * difference)
    accumulate(sameRoster, timestamp, referenceLoss, candidateLoss)
    if (data.caps[later] !== currentCap) continue
    accumulate(capSameRoster, timestamp, referenceLoss, candidateLoss)
    if (withheldSide(data, first) && withheldSide(data, second)) accumulate(withheldPairs, timestamp, referenceLoss, candidateLoss)
    const close = Math.abs(base) <= Math.LN2
    if (close) accumulate(capCloseSameRoster, timestamp, referenceLoss, candidateLoss)
    if (openingControl) {
      const score = base + baseline.slope * frozenDifference(openingControl.model, data, a, width)
      const controlLoss = logLoss(target, score)
      accumulate(openingPairs, timestamp, controlLoss, candidateLoss)
      if (close) accumulate(openingClosePairs, timestamp, controlLoss, candidateLoss)
    }
    const interaction = mixScore(candidate.model, data, first) - mixScore(candidate.model, data, second)
    if (candidate.seatCalibration && interaction !== 0) {
      const seatLoss = logLoss(target, base + baseline.slope * (difference - interaction))
      accumulate(roleMixPairs, timestamp, seatLoss, candidateLoss)
    }
    for (const [other, losses] of [[previous, previousSameRoster], [external, benchmarkSameRoster]] as const) {
      if (!other) continue
      const oldDifference = frozenDifference(other.model, data, a, width)
      const priorLoss = logLoss(target, base + baseline.slope * oldDifference)
      accumulate(losses, timestamp, priorLoss, candidateLoss)
      if (other === previous && close) accumulate(previousCloseSameRoster, timestamp, priorLoss, candidateLoss)
      if (other === external && benchmark) {
        if (close) accumulate(benchmarkCloseSameRoster, timestamp, priorLoss, candidateLoss)
        if (data.startsAt[Math.floor(first / 2)]! > benchmark.validatedThrough) {
          accumulate(benchmarkFreshSameRoster, timestamp, priorLoss, candidateLoss)
        }
      }
    }
  }
  return {
    all: summarize(all), clan: summarize(clan), cap: summarize(cap), capClan: summarize(capClan),
    sameRoster: summarize(sameRoster), capSameRoster: summarize(capSameRoster), capCloseSameRoster: summarize(capCloseSameRoster),
    openingCorrection: openingControl ? { cap: summarize(openingMatches), capSameRoster: summarize(openingPairs),
      capCloseSameRoster: summarize(openingClosePairs), adopted: true } : null,
    roleMix: candidate.seatCalibration ? { cap: summarize(roleMixMatches), changedRoles: summarize(roleMixPairs), adopted: true } : null,
    previous: previous ? summarize(old) : null, previousClan: previous ? summarize(oldClan) : null,
    previousSameRoster: previous ? summarize(previousSameRoster) : null,
    previousCloseSameRoster: previous ? summarize(previousCloseSameRoster) : null,
    benchmark: external ? summarize(bench) : null, benchmarkSameRoster: external ? summarize(benchmarkSameRoster) : null,
    benchmarkCloseSameRoster: external ? summarize(benchmarkCloseSameRoster) : null,
    benchmarkFresh: external ? summarize(benchFresh) : null, benchmarkFreshSameRoster: external ? summarize(benchmarkFreshSameRoster) : null,
    ...(data.withheldClans ? { population: { squadrons: withheldClans.size, matches: summarize(withheldMatches),
      sameRoster: summarize(withheldPairs) } } : {}),
  }
}

function reliablyBetter(comparison: SetupNeuralComparison, minDays: number, multipleScopes: boolean): boolean {
  const upper = multipleScopes ? comparison.upper975 : comparison.upper95
  return (comparison.difference ?? Infinity) < -MIN_IMPROVEMENT && (upper ?? Infinity) < 0
    && comparison.days >= minDays && comparison.improvedDays >= Math.ceil(0.6 * comparison.days)
}

interface PreparedVariant {
  input: FitInput
  norm: Normalization
  columns: readonly number[]
  width: number
}

function openingFitInput(data: SetupNeuralExamples, variant: PreparedVariant | undefined, shared = false): SetupOpeningFitInput | null {
  const targets = data.openingTargets
  if (!targets?.length || !variant || variant.width !== SETUP_NEURAL_FEATURES.length
    || variant.input.tuningPairs.length < MIN_CAP_PAIRS) return null
  const { normalized, data: { support, startsAt, caps }, training, cap, tuningStartsAt, width } = variant.input
  const bytes = startsAt.length * Float64Array.BYTES_PER_ELEMENT
  const matchWeights = new Float64Array(shared ? new SharedArrayBuffer(bytes) : new ArrayBuffer(bytes))
  for (const match of training) {
    matchWeights[match] = capRelevance(caps[match]!, cap) * 2 ** ((startsAt[match]! - tuningStartsAt) / (28 * DAY))
  }
  return { normalized, support, targets: shared ? sharedArray(targets) : targets, training, matchWeights, width,
    columns: openingPredictorColumns(variant.columns) }
}

interface PreparedTraining {
  result: SetupNeuralTrainingResult
  variants: Map<Scope, PreparedVariant>
  cap: number
  now: number
  comparator: SetupNeuralModel | null
  benchmark: SetupNeuralModel | null
  holdout: number[]
  minDays: number
}

function prepareTraining(
  data: SetupNeuralExamples, now: number, previous: SetupNeuralModel | null | undefined, shared: boolean,
  benchmark?: SetupNeuralModel | null,
): PreparedTraining | SetupNeuralTrainingResult {
  const width = featureWidth(data)
  const transfer = data.transfer !== undefined
  const brHistory = !transfer || data.transfer?.brHistory === true
  const incumbent = width && compatibleSetupNeuralModel(previous, width) && previous.validatedThrough <= now
    && usesSetupNeuralBrHistory(previous) === brHistory ? previous : null
  const earlier: number[] = []
  const holdout: number[] = []
  const holdoutDays = new Set<number>()
  const holdoutStartsAt = now - HOLDOUT_DAYS * DAY
  let tuningStartsAt = holdoutStartsAt - TUNING_DAYS * DAY
  const eligibleHoldout: number[] = []
  const cap = data.productionCap
  if (benchmark && (!compatibleSetupNeuralModel(benchmark, width) || (usesSetupOpening(benchmark) && !data.openingSeats)
    || usesSetupNeuralBrHistory(benchmark) !== brHistory || benchmark.trainedThrough >= holdoutStartsAt
    || (!benchmark.transfer && !benchmark.caps.includes(cap)))) {
    throw new Error('Benchmark must use compatible features, include the current cap and predate the holdout')
  }
  if (width) for (let index = 0; index < data.winner.length; index++) {
    const start = data.startsAt[index]!
    const available = data.availableAt[index]!
    if (available <= start || available >= now || data.winner[index]! > 1 || !Number.isFinite(data.baseline[index])) continue
      if (start < holdoutStartsAt && available < holdoutStartsAt) {
        if (!data.transfer?.withheldCaps?.has(data.caps[index]!) && !withheldSide(data, 2 * index) && !withheldSide(data, 2 * index + 1)) {
          earlier.push(index)
        }
      } else if (start >= holdoutStartsAt) eligibleHoldout.push(index)
  }
  // Reparses can make an entire recent week historically unavailable. Extend the tuning
  // period using timestamps and support only, before inspecting any winners or scores.
  const compareStarts = (a: number, b: number) => data.startsAt[a]! - data.startsAt[b]!
  earlier.sort(compareStarts)
  eligibleHoldout.sort(compareStarts)
  const tuningDays = new Set<number>()
  let firstTuning = earlier.length
  for (let i = earlier.length - 1; i >= 0; i--) {
    const timestamp = data.startsAt[earlier[i]!]!
    if (timestamp < tuningStartsAt) {
      if (earlier.length - firstTuning >= MIN_TUNING && tuningDays.size >= 3) break
      tuningStartsAt = Math.floor(timestamp / DAY) * DAY
    }
    firstTuning = i
    tuningDays.add(Math.floor(timestamp / DAY))
  }
  const training = earlier.slice(0, firstTuning).filter(index => data.availableAt[index]! < tuningStartsAt)
  const tuning = earlier.slice(firstTuning)
  const comparator = incumbent && (incumbent.transfer || incumbent.caps.includes(cap)) ? incumbent : null
  const firstFreshHoldout = Math.max(holdoutStartsAt, comparator ? comparator.validatedThrough + 1 : 0)
  let sameCapMatches = 0
  for (const index of eligibleHoldout) {
    const start = data.startsAt[index]!
    if (start < firstFreshHoldout) continue
    holdout.push(index)
    holdoutDays.add(Math.floor(start / DAY))
    if (data.caps[index] === cap) sameCapMatches++
  }
  const result: SetupNeuralTrainingResult = {
    model: incumbent, adopted: false, reason: 'insufficient-history',
    trainingCount: training.length, tuningCount: tuning.length, holdoutCount: holdout.length, tuningStartsAt, holdoutStartsAt,
    fitCount: 0, workers: 0, openingTargets: 0, halfLifeDays: null, selectedFits: [], selectedScope: null, scopes: [], evaluation: null,
  }
  if (incumbent && usesSetupOpening(incumbent) && !data.openingSeats) return result
  if (training.length < MIN_TRAINING || tuning.length < MIN_TUNING || tuningDays.size < 3) return result
  const minDays = comparator ? MIN_PRODUCTION_CAP_DAYS : MIN_HOLDOUT_DAYS
  if (holdout.length < MIN_HOLDOUT || holdoutDays.size < minDays || sameCapMatches < MIN_CAP || cap <= 0) {
    return { ...result, reason: 'insufficient-new-results' }
  }
  const frozen = data.frozenPairs
  const pairs = { teams: frozen?.teams ?? new Uint32Array(), baseline: frozen?.baseline ?? new Float32Array(),
    teamOffset: data.winner.length * 2 }
  const trainingCalibration = calibrate(data, training)
  const variants: PreparedTraining['variants'] = new Map()
  const scopes: readonly Scope[] = data.transfer?.brHistory ? ['player'] : ['assignment', 'player']
  for (const scope of scopes) {
    if (scope === 'player' && width !== SETUP_NEURAL_FEATURES.length && width !== SETUP_NEURAL_V5_FEATURE_COUNT
      && width !== SETUP_NEURAL_V6_FEATURE_COUNT) continue
    const storedWidth = scope === 'player' || (width === SETUP_NEURAL_V6_FEATURE_COUNT && !data.openingSeats)
      ? SETUP_NEURAL_V5_FEATURE_COUNT : width
    const columns = scope === 'player' ? SETUP_NEURAL_PLAYER_INPUTS
      : Array.from({ length: storedWidth }, (_, index) => index).filter(index => data.openingSeats
        || index < SETUP_NEURAL_V5_FEATURE_COUNT || index >= SETUP_NEURAL_V6_FEATURE_COUNT)
    const availability = scope === 'assignment' ? data.support : Uint8Array.from(data.support, (_, seat) =>
      Number(setupNeuralPlayerSupported(data.features, seat * width)))
    const rows = { features: data.features, support: availability }
    const norm = normalization(rows, training, width, columns)
    if (!norm || !norm.means.every(Number.isFinite) || !norm.scales.every(Number.isFinite)) continue
    const comparisons = scope === 'assignment' ? frozen : undefined
    const support = new Uint8Array(availability.length + (comparisons?.support.length ?? 0))
    support.set(availability)
    const inputSize = support.length * columns.length
    const normalized = shared ? new Int8Array(new SharedArrayBuffer(inputSize)) : new Int8Array(inputSize)
    normalizeFeatures(rows, normalized, width, columns, norm)
    if (comparisons) {
      normalizeFeatures(comparisons, normalized.subarray(availability.length * columns.length), width, columns, norm)
      support.set(comparisons.support, availability.length)
    }
    const fitData = { baseline: data.baseline, winner: data.winner, startsAt: data.startsAt, support, caps: data.caps }
    const trainingPairs = comparisons ? frozenPairIndices(data, training) : new Uint32Array()
    const tuningPairs = comparisons ? frozenPairIndices(data, tuning) : new Uint32Array()
    const pairOrderIntercept = fitPairOrderIntercept(fitData, pairs, trainingPairs, trainingCalibration)
    const input = { data: fitData, normalized, width: columns.length, training, tuning, pairs, tuningStartsAt,
      cap: transfer ? 0 : cap, trainingCalibration, pairOrderIntercept, trainingPairs, tuningPairs }
    variants.set(scope, { input, norm, columns, width: storedWidth })
  }
  if (!variants.size) return result
  return { result, variants, cap, now, comparator, benchmark: benchmark ?? null, holdout, minDays }
}

function finishTraining(
  data: SetupNeuralExamples, preparation: PreparedTraining, fits: readonly FitResult[], workers: number, openingFit?: SetupOpeningFit,
): SetupNeuralTrainingResult {
  const { result, variants, cap, now, minDays } = preparation
  const width = featureWidth(data)
  // Both scopes finish tuning before either sees the holdout. The fixed priority prefers a model that also
  // qualifies to change assignments. Each scope gets a one-sided 2.5% threshold for a nominal 5% family error.
  const candidates = [...variants].map(([scope, variant]) => {
    const family = fits.filter(fit => fit.config.scope === scope)
    const candidate = chooseCandidate(data, variant, cap, now, family, scope === 'assignment' ? openingFit : undefined)
    return { scope, candidate, input: variant.input, fitCount: family.length }
  })
  const tests = candidates.map(({ scope, candidate, input, fitCount }) => {
    let model = candidate
    let evaluation = evaluate(data, model, preparation, input)
    const mix = evaluation.roleMix
    if (mix && candidate.seatCalibration && (mix.cap.count < MIN_CAP || !reliablyBetter(mix.cap, MIN_PRODUCTION_CAP_DAYS, true)
      || mix.changedRoles.count < MIN_CAP_PAIRS || (mix.changedRoles.difference ?? Infinity) > 0)) {
      // A tuned mix must stand on its own. Keep the independently tuned seat model when the extra term fails.
      const { roleMix: _rejected, ...seatModel } = candidate.model
      model = { model: seatModel, calibration: candidate.seatCalibration, halfLifeDays: candidate.halfLifeDays, fits: candidate.fits }
      evaluation = { ...evaluate(data, model, preparation, input), roleMix: { ...mix, adopted: false } }
    }
    const multiple = candidates.length > 1
    const opening = evaluation.openingCorrection
    if (opening && (opening.cap.difference! > 0 || opening.capSameRoster.count < MIN_CAP_PAIRS
      || !reliablyBetter(opening.capSameRoster, MIN_PRODUCTION_CAP_DAYS, multiple))) {
      // Like the role mix, the supervised head must add value on its own. The frozen control can qualify independently.
      model = withoutOpeningCorrection(candidate)!
      evaluation = { ...evaluate(data, model, preparation, input), openingCorrection: { ...opening, adopted: false } }
    }
      const population = evaluation.population
      const passed = compatibleSetupNeuralModel(model.model, width)
      && reliablyBetter(evaluation.all, minDays, multiple)
      && reliablyBetter(evaluation.cap, MIN_PRODUCTION_CAP_DAYS, multiple)
      && (evaluation.clan.count < MIN_TARGET || evaluation.clan.difference! <= 0)
      && (evaluation.capClan.count < MIN_TARGET || evaluation.capClan.difference! <= 0)
      && evaluation.capSameRoster.count >= MIN_CAP_PAIRS && evaluation.capSameRoster.difference! <= 0
        && (!population || (population.matches.count >= MIN_CAP && reliablyBetter(population.matches, MIN_PRODUCTION_CAP_DAYS, multiple)
          && (scope === 'player' || (population.sameRoster.count >= MIN_CAP_PAIRS && population.sameRoster.difference! <= 0))))
      && (!evaluation.previous || reliablyBetter(evaluation.previous, MIN_PRODUCTION_CAP_DAYS, multiple))
      && (!evaluation.previousClan || evaluation.previousClan.count < MIN_TARGET || evaluation.previousClan.difference! <= 0)
      && (!evaluation.previousSameRoster || (evaluation.previousSameRoster.difference ?? Infinity) <= 0)
    return { scope, candidate: model, fitCount, passed, evaluation }
  })
  const chosen = tests.find(test => test.passed) ?? tests[0]!
  const { passed: accepted, candidate, evaluation } = chosen
  return {
    ...result, model: accepted ? candidate.model : result.model, adopted: accepted, fitCount: fits.length, workers, openingTargets: openingFit?.count ?? 0,
    reason: accepted ? 'adopted' : 'no-improvement', halfLifeDays: candidate.halfLifeDays, selectedFits: candidate.fits, evaluation,
    selectedScope: accepted ? chosen.scope : null,
    scopes: tests.map(({ scope, fitCount, passed, candidate: fitted, evaluation: observed }) =>
      ({ scope, fitCount, passed, blend: fitted.model.blend, openingCorrection: !!fitted.model.openingCorrection, evaluation: observed })),
  }
}

/**
 * Refit from earlier results, choose recency and blend on a later tuning window,
 * and evaluate the frozen model on a separate chronological holdout.
 */
export function trainSetupNeural(
  data: SetupNeuralExamples, now: number, previous?: SetupNeuralModel | null, benchmark?: SetupNeuralModel | null,
): SetupNeuralTrainingResult {
  const preparation = prepareTraining(data, now, previous, false, benchmark)
  if (!('variants' in preparation)) return preparation
  const fits = parallelConfigurations(1, preparation).map(config => fitConfiguration(preparation.variants.get(config.scope)!.input, config))
  const openingInput = openingFitInput(data, preparation.variants.get('assignment'))
  return finishTraining(data, preparation, fits, 1, openingInput ? fitSetupOpeningTargets(openingInput) : undefined)
}

type FitArray = Uint8Array | Uint16Array | Uint32Array | Float32Array

function sharedArray<T extends FitArray>(values: T): T {
  if (values.buffer instanceof SharedArrayBuffer) return values
  const Constructor = values.constructor as new(buffer: SharedArrayBuffer) => T
  const result = new Constructor(new SharedArrayBuffer(values.byteLength))
  result.set(values)
  return result
}

function sharedIndices(indices: MatchIndices): Uint32Array {
  const result = new Uint32Array(new SharedArrayBuffer(indices.length * Uint32Array.BYTES_PER_ELEMENT))
  result.set(indices)
  return result
}

function parallelConfigurations(count: number, preparation: PreparedTraining): FitConfig[] {
  const grid: FitConfig[] = []
  for (const pairWeight of [0, 0.35]) {
    for (const linear of [false, true]) {
      // Spread BR transfer and checkpoint averaging across ordinary, linear and pair-trained candidates.
      for (const [index, shape] of SHAPES.entries()) {
        const variant = (index + Number(linear) + 2 * Number(pairWeight > 0)) % 4
        const base = { ...shape, linear, nearbyCaps: variant >= 2, averageEpochs: variant % 2 === 1 ? 3 : 1 }
        if (preparation.variants.has('assignment')) grid.push({ ...base, scope: 'assignment', pairWeight, seed: 0x51f15e })
        if (preparation.variants.has('player')) grid.push({ ...base, scope: 'player', pairWeight: 0, seed: 0x51f15e + Number(pairWeight > 0) })
      }
    }
  }
  // Small pools evaluate the same full grid. Additional available workers test independent starts.
  return Array.from({ length: Math.max(count, grid.length) }, (_, index) => {
    const config = grid[index % grid.length]!
    return { ...config, seed: config.seed + Math.floor(index / grid.length) }
  })
}

interface FitWork {
  kind: 'platoon-network-fit'
  input: FitInput
  config: FitConfig
}

/** Candidate fits share the same earlier features in memory and never receive the holdout index. */
export async function trainSetupNeuralParallel(
  data: SetupNeuralExamples, now: number, previous?: SetupNeuralModel | null, threads = availableParallelism(),
  benchmark?: SetupNeuralModel | null,
): Promise<SetupNeuralTrainingResult> {
  if (!Number.isSafeInteger(threads) || threads < 1) throw new RangeError('Fit worker count must be a positive integer')
  const count = Math.min(threads, availableParallelism())
  if (count === 1) return trainSetupNeural(data, now, previous, benchmark)
  const preparation = prepareTraining(data, now, previous, true, benchmark)
  if (!('variants' in preparation)) return preparation
  const inputs = new Map<Scope, FitInput>()
  const sharedMatches = { baseline: sharedArray(data.baseline), winner: sharedArray(data.winner),
    startsAt: sharedArray(data.startsAt), caps: sharedArray(data.caps) }
  for (const [scope, { input }] of preparation.variants) {
    const { pairs } = input
    inputs.set(scope, { ...input, data: { ...sharedMatches, support: sharedArray(input.data.support) },
      pairs: { teams: sharedArray(pairs.teams), baseline: sharedArray(pairs.baseline), teamOffset: pairs.teamOffset },
      training: sharedIndices(input.training), tuning: sharedIndices(input.tuning),
      trainingPairs: sharedArray(input.trainingPairs), tuningPairs: sharedArray(input.tuningPairs) })
  }
  const url = setupTrainingWorkerUrl(import.meta.url)
  const configurations = parallelConfigurations(count, preparation)
  const jobs = configurations.map((config, index) => {
    const input = inputs.get(config.scope)!
    return { index, config, input, work: config.hidden * input.width * (1 + Number(config.pairWeight > 0)) }
  }).sort((a, b) => b.work - a.work)
  const fits = new Array<FitResult>(jobs.length)
  // Start expensive fits first to keep the pool busy and retain grid order for deterministic ties.
  await mapConcurrent(jobs, count, async ({ index, input, config }) => {
    const work: FitWork = { kind: 'platoon-network-fit', input, config }
    fits[index] = await runSetupTrainingWorker<FitResult>(url, work)
  })
  const assignment = preparation.variants.get('assignment')
  const openingInput = openingFitInput(data, assignment && { ...assignment, input: inputs.get('assignment')! }, true)
  const openingFit = openingInput ? await fitSetupOpeningTargetsParallel(openingInput, count) : undefined
  return finishTraining(data, preparation, fits, count, openingFit)
}

if (!isMainThread && (workerData as Partial<FitWork> | null)?.kind === 'platoon-network-fit') {
  const { input, config } = workerData as FitWork
  parentPort!.postMessage(fitConfiguration(input, config))
}
