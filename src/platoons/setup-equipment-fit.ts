import { setupEquipmentHabitScore, type SetupEquipmentHabits, type SetupEquipmentSynergy } from './setup-equipment-history.js'

const DAY = 86_400
const BLOCK_SECONDS = 6 * 3_600
const RIDGE = 30
const WIDTH = 6

/** Ordinary decided match used for unbiased equipment habit and outcome-synergy fitting. */
export interface SetupEquipmentOrdinaryExample {
  startsAt: number
  availableAt: number
  firstWon: boolean
  incumbentLogOdds: number
  habits: SetupEquipmentHabits
  synergy: SetupEquipmentSynergy
  weight?: number
}

/** Fit unbiased non-negative teammate habit + outcome-synergy weights directly on ordinary battles. */
export function fitSetupEquipmentOrdinary(
  examples: readonly SetupEquipmentOrdinaryExample[], from: number, before: number, ridge = 80,
): { habits: SetupEquipmentHabits; synergy: SetupEquipmentSynergy } | undefined {
  const rows = examples.filter(row => row.startsAt >= from && row.startsAt < before && row.availableAt < before)
  const dim = 10
  if (rows.length < 50) return undefined
  const get = (row: SetupEquipmentOrdinaryExample, i: number) => i < 6 ? row.habits[i]! : row.synergy[i - 6]!
  const scales = Array.from({ length: dim }, (_, i) =>
    Math.max(0.015, Math.sqrt(rows.reduce((sum, row) => sum + get(row, i) ** 2, 0) / rows.length)))
  const weights = new Float64Array(dim)
  for (let iteration = 0; iteration < 60; iteration++) {
    const gradient = new Float64Array(dim)
    const curvature = new Float64Array(dim).fill(ridge)
    for (let i = 0; i < dim; i++) gradient[i] = -ridge * weights[i]!
    for (const row of rows) {
      const w = row.weight ?? 1
      let logit = row.incumbentLogOdds
      for (let i = 0; i < dim; i++) logit += weights[i]! * get(row, i) / scales[i]!
      const prob = sigmoid(logit)
      const res = w * (Number(row.firstWon) - prob)
      const cur = w * prob * (1 - prob)
      for (let i = 0; i < dim; i++) {
        const x = get(row, i) / scales[i]!
        gradient[i] = gradient[i]! + res * x
        curvature[i] = curvature[i]! + cur * x * x
      }
    }
    for (let i = 0; i < dim; i++) {
      // Non-negative projection prevents lose-shift or noise artifacts from penalizing teammate synergy.
      weights[i] = Math.max(0, Math.min(0.8, weights[i]! + 0.22 * gradient[i]! / curvature[i]!))
    }
  }
  const scaled = Array.from(weights, (w, i) => w / scales[i]!)
  return {
    habits: scaled.slice(0, 6) as unknown as SetupEquipmentHabits,
    synergy: scaled.slice(6, 10) as unknown as SetupEquipmentSynergy,
  }
}

/** Opposite outcomes for two starts by the same eight, both profiled before the earlier start. */
export interface SetupEquipmentPairExample {
  earlierAt: number
  laterAt: number
  resultsAvailableAt: number
  firstWon: boolean
  incumbentDifference: number
  incumbentLogOdds: number
  difference: SetupEquipmentHabits
}

export interface SetupEquipmentPairMetrics {
  pairs: number
  days: number
  referenceLoss: number | null
  candidateLoss: number | null
  upper95: number | null
  corrected: number
  regressed: number
}

const clamp = (value: number, bound: number): number => Math.max(-bound, Math.min(bound, value))
const sigmoid = (logOdds: number): number => 1 / (1 + Math.exp(-logOdds))
const logLoss = (logOdds: number, won: boolean): number =>
  Math.max(logOdds, 0) + Math.log1p(Math.exp(-Math.abs(logOdds))) - Number(won) * logOdds

function availableWithin(row: SetupEquipmentPairExample, from: number, before: number): boolean {
  return row.earlierAt >= from && row.earlierAt <= row.laterAt && row.laterAt < before && row.resultsAvailableAt < before
}

/** Estimate only the assignment correction. Calibrate the incumbent separately and use its same odds in both arms. */
export function fitSetupEquipmentHabits(examples: readonly SetupEquipmentPairExample[], from: number, before: number): SetupEquipmentHabits | undefined {
  const rows = examples.filter(row => availableWithin(row, from, before))
  if (rows.length < WIDTH) return undefined
  const scales = Array.from({ length: WIDTH }, (_, i) =>
    Math.max(0.015, Math.sqrt(rows.reduce((sum, row) => sum + row.difference[i]! ** 2, 0) / rows.length)))
  const standardized = rows.map(row => ({ row, input: row.difference.map((value, i) => value / scales[i]!),
    weight: 1 / (1 + (row.incumbentDifference / 0.8) ** 2) }))
  const weights: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0]
  for (let iteration = 0; iteration < 55; iteration++) {
    const gradient = weights.map(weight => -RIDGE * weight)
    const curvature = Array<number>(WIDTH).fill(RIDGE)
    for (const { row, input, weight } of standardized) {
      const offset = input.reduce((value, feature, i) => value + weights[i]! * feature, row.incumbentLogOdds)
      const probability = sigmoid(offset)
      const residual = weight * (Number(row.firstWon) - probability)
      const variance = weight * probability * (1 - probability)
      for (let i = 0; i < WIDTH; i++) {
        gradient[i] = gradient[i]! + residual * input[i]!
        curvature[i] = curvature[i]! + variance * input[i]! ** 2
      }
    }
    for (let i = 0; i < WIDTH; i++) weights[i] = clamp(weights[i]! + 0.22 * gradient[i]! / curvature[i]!, 0.6)
  }
  for (let i = 0; i < WIDTH; i++) weights[i] = weights[i]! / scales[i]!
  return weights
}

/** Score later pairs with fixed weights and account for related results in six-hour blocks. */
export function evaluateSetupEquipmentHabits(examples: readonly SetupEquipmentPairExample[], from: number, before: number,
  weights: SetupEquipmentHabits, blend: number, maxChange: number): SetupEquipmentPairMetrics {
  return evaluateSetupEquipmentPairs(examples, from, before,
    row => row.incumbentLogOdds + clamp(blend * setupEquipmentHabitScore(row.difference, weights), maxChange))
}

export function evaluateSetupEquipmentPairs<T extends SetupEquipmentPairExample>(examples: readonly T[], from: number, before: number,
  predict: (row: T) => number): SetupEquipmentPairMetrics {
  const blocks = new Map<number, { pairs: number; difference: number }>()
  const days = new Set<number>()
  let pairs = 0
  let baseline = 0
  let candidate = 0
  let corrected = 0
  let regressed = 0
  for (const row of examples) {
    if (!availableWithin(row, from, before)) continue
    const current = row.incumbentLogOdds
    const updated = predict(row)
    const referenceLoss = logLoss(current, row.firstWon)
    const candidateLoss = logLoss(updated, row.firstWon)
    if ((current >= 0) !== (updated >= 0)) {
      if ((updated >= 0) === row.firstWon) corrected++
      else regressed++
    }
    baseline += referenceLoss
    candidate += candidateLoss
    pairs++
    const blockAt = Math.floor(row.laterAt / BLOCK_SECONDS)
    const block = blocks.get(blockAt) ?? { pairs: 0, difference: 0 }
    block.pairs++
    block.difference += candidateLoss - referenceLoss
    blocks.set(blockAt, block)
    days.add(Math.floor(row.laterAt / DAY))
  }
  const difference = pairs === 0 ? 0 : (candidate - baseline) / pairs
  const variance = [...blocks.values()].reduce((sum, block) => sum + (block.difference - difference * block.pairs) ** 2, 0)
  const upper95 = blocks.size > 1 ? difference + 1.96 * Math.sqrt(variance * blocks.size / (blocks.size - 1)) / pairs : null
  return { pairs, days: days.size, referenceLoss: pairs ? baseline / pairs : null, candidateLoss: pairs ? candidate / pairs : null,
    upper95, corrected, regressed }
}
