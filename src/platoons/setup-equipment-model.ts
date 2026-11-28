import type { SetupEquipmentHabits, SetupEquipmentSynergy } from './setup-equipment-history.js'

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
