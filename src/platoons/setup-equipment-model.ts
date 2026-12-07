import { validBattleRating } from '../clan-season.js'
import type { SetupEquipmentHabits, SetupEquipmentSynergy } from './setup-equipment-history.js'
import seed from './setup-equipment-seed.json' with { type: 'json' }

export interface SetupEquipmentFit {
  trainedThrough: number
  validatedThrough: number
  weights: readonly number[]
  baselineSlope: number
  blend: number
  maxPairLogit: number
  /** Slopes in the same order as the habit features. */
  brWeights?: readonly number[]
  /** Optional outcome-adjusted teammate role/vehicle synergy weights [roleAll, vehicleAll, roleCap, vehicleCap]. */
  synergyWeights?: readonly number[]
  /** Pooled coefficients used when the eight have little shared history at the requested cap. */
  cold?: {
    weights: readonly number[]
    brWeights: readonly number[]
    synergyWeights?: readonly number[]
    maxPairLogit: number
  }
}

export const SETUP_EQUIPMENT_HABITS = 6
export const SETUP_EQUIPMENT_SYNERGY = 4

export interface SharedSetupEquipmentFit extends SetupEquipmentFit {
  brWeights: readonly number[]
}

export function validatedEquipmentFit(cap: number, now: number): SetupEquipmentFit | undefined {
  if (seed.version !== 1 || !validBattleRating(cap)) return undefined
  const weightsFit = (weights: readonly number[]) => weights.length === SETUP_EQUIPMENT_HABITS && weights.every(Number.isFinite)
  const synergyFit = (weights: readonly number[] | undefined) =>
    weights === undefined || (weights.length === SETUP_EQUIPMENT_SYNERGY && weights.every(Number.isFinite))
  const candidates: readonly (SetupEquipmentFit | undefined)[] =
    [seed.adaptive, seed.shared, seed.fits.find(candidate => candidate.cap === cap), seed.transfer]
  return candidates.find(fit => fit
    && fit.trainedThrough < fit.validatedThrough && fit.validatedThrough <= now && weightsFit(fit.weights)
    && (fit.brWeights === undefined || weightsFit(fit.brWeights)) && synergyFit(fit.synergyWeights)
    && Number.isFinite(fit.baselineSlope) && fit.baselineSlope > 0
    && fit.blend > 0 && fit.blend <= 1 && Number.isFinite(fit.maxPairLogit) && fit.maxPairLogit > 0
    && (fit.cold === undefined || (weightsFit(fit.cold.weights) && weightsFit(fit.cold.brWeights)
      && synergyFit(fit.cold.synergyWeights) && Number.isFinite(fit.cold.maxPairLogit) && fit.cold.maxPairLogit > 0)))
}

export function setupEquipmentCorrectionRejected(cap: number, at: number): boolean {
  return seed.rejectedCaps.some(review => review.cap === cap && review.checkedThrough <= at)
}

const BR_FEATURE_SCALE = 0.9

/** Taper the BR-specific interaction as a forecast moves outside the replay range. */
export function setupEquipmentBrFeature(cap: number): number {
  const distance = (cap - 9.7) / 4.7
  const bounded = Math.max(-1.05, Math.min(1.05, distance))
  return BR_FEATURE_SCALE * bounded / Math.max(1, Math.abs(distance))
}

export function setupEquipmentWeights(fit: SetupEquipmentFit, cap: number, capMatches: number):
  { weights: SetupEquipmentHabits; synergyWeights?: SetupEquipmentSynergy; maxDelta: number } {
  const br = setupEquipmentBrFeature(cap)
  const cold = fit.cold
  // A quarter of the evidence in one full-roster replay gives both fits equal weight.
  const experienced = cold ? capMatches / (0.25 + capMatches) : 1
  const scale = fit.blend / fit.baselineSlope
  const weights = fit.weights.map((weight, index) => {
    const warm = weight + br * (fit.brWeights?.[index] ?? 0)
    if (!cold) return scale * warm
    const crossBr = cold.weights[index]! + br * cold.brWeights[index]!
    return scale * (experienced * warm + (1 - experienced) * crossBr)
  }) as unknown as SetupEquipmentHabits
  let synergyWeights: SetupEquipmentSynergy | undefined
  if (fit.synergyWeights || cold?.synergyWeights) {
    synergyWeights = Array.from({ length: SETUP_EQUIPMENT_SYNERGY }, (_, index) => {
      const warm = fit.synergyWeights?.[index] ?? 0
      if (!cold) return scale * warm
      const crossBr = cold.synergyWeights?.[index] ?? warm
      return scale * (experienced * warm + (1 - experienced) * crossBr)
    }) as unknown as SetupEquipmentSynergy
  }
  // Keep the established correction bound at the center of the BR feature.
  const limitWeight = experienced * Math.min(1, Math.abs(br) / BR_FEATURE_SCALE)
  const limit = cold ? cold.maxPairLogit + limitWeight * (fit.maxPairLogit - cold.maxPairLogit) : fit.maxPairLogit
  return { weights, ...(synergyWeights ? { synergyWeights } : {}), maxDelta: limit / fit.baselineSlope }
}
