/**
 * Compact Cross-Option Set-MLP residual networks for /scout vehicle choice
 * (warm choices and cold/warm-unseen choices).
 *
 * Each network adds a permutation-equivariant cross-option residual to the
 * regime-split linear logit score:
 *   score(k) = linear[head] · x_k + v[head]ᵀ tanh(W1 x_k + Wmean mean(x) + Wmax max(x) + b1)
 *
 * Weight arrays live in `src/scout/scout-weights.json` (validated on load by
 * `src/scout/weights-store.ts`) and can be updated at runtime via
 * `data/scout-weights.json` without rebuilding the image.
 */
import { SEED_SCOUT_WEIGHTS, type SetMlpWeights } from './weights-store.js'

export type { SetMlpWeights }

const EMPTY_SET_MLP = (dim: number): SetMlpWeights => ({
  dim,
  hidden: 0,
  w1: [],
  wMean: [],
  wMax: [],
  b1: [],
  vPrimary: [],
  vSecondary: [],
})

/**
 * Evaluates linear scores plus an optional Cross-Option Set-MLP residual.
 * When `mlp` is omitted, null, or its input dimension differs from the feature
 * rows (e.g. legacy truncated weight overrides in tests), returns pure linear scores.
 */
export function evalSetMlpScores(
  rows: readonly (readonly number[])[],
  linearWeights: readonly number[],
  mlp: SetMlpWeights | null | undefined,
  head: 'primary' | 'secondary',
): Float64Array {
  const count = rows.length
  const scores = new Float64Array(count)
  if (count === 0) return scores
  const featLen = rows[0]!.length
  const wLen = Math.min(linearWeights.length, featLen)
  for (let k = 0; k < count; k += 1) {
    const row = rows[k]!
    let s = 0
    for (let i = 0; i < wLen; i += 1) s += linearWeights[i]! * row[i]!
    scores[k] = s
  }
  if (!mlp || mlp.hidden <= 0 || mlp.dim !== featLen || linearWeights.length < mlp.dim) return scores

  const D = mlp.dim
  const H = mlp.hidden
  const v = head === 'primary' ? mlp.vPrimary : mlp.vSecondary
  let hasActiveHead = false
  for (let h = 0; h < H; h += 1) {
    if (v[h] !== 0) {
      hasActiveHead = true
      break
    }
  }
  if (!hasActiveHead) return scores

  const meanX = new Float64Array(D)
  const maxX = new Float64Array(D)
  const firstRow = rows[0]!
  for (let i = 0; i < D; i += 1) {
    const val = firstRow[i]!
    meanX[i] = val
    maxX[i] = val
  }
  for (let k = 1; k < count; k += 1) {
    const row = rows[k]!
    for (let i = 0; i < D; i += 1) {
      const val = row[i]!
      meanX[i]! += val
      if (val > maxX[i]!) maxX[i] = val
    }
  }
  const invK = 1 / count
  for (let i = 0; i < D; i += 1) meanX[i]! *= invK

  const ctxH = new Float64Array(H)
  const { w1, wMean, wMax, b1 } = mlp
  for (let h = 0; h < H; h += 1) {
    let acc = b1[h]!
    const off = h * D
    for (let i = 0; i < D; i += 1) {
      acc += wMean[off + i]! * meanX[i]! + wMax[off + i]! * maxX[i]!
    }
    ctxH[h] = acc
  }

  const nzIdx = new Int32Array(D)
  const nzVal = new Float64Array(D)
  for (let k = 0; k < count; k += 1) {
    const row = rows[k]!
    let nzLen = 0
    for (let i = 0; i < D; i += 1) {
      const val = row[i]!
      if (val !== 0) {
        nzIdx[nzLen] = i
        nzVal[nzLen] = val
        nzLen += 1
      }
    }
    let delta = 0
    for (let h = 0; h < H; h += 1) {
      const vh = v[h]!
      if (vh === 0) continue
      let z = ctxH[h]!
      const off = h * D
      for (let m = 0; m < nzLen; m += 1) z += w1[off + nzIdx[m]!]! * nzVal[m]!
      delta += vh * Math.tanh(z)
    }
    scores[k]! += delta
  }
  return scores
}

/** Packaged warm first-spawn Cross-Option Set-MLP residual (loaded from `src/scout/scout-weights.json`). */
export const WARM_SET_MLP: SetMlpWeights = SEED_SCOUT_WEIGHTS.knownTeam.vehicleNeural ?? EMPTY_SET_MLP(SEED_SCOUT_WEIGHTS.schema.vehicle)

/** Packaged unfamiliar/cold vehicle Cross-Option Set-MLP residual (loaded from `src/scout/scout-weights.json`). */
export const NEW_VEHICLE_SET_MLP: SetMlpWeights = SEED_SCOUT_WEIGHTS.knownTeam.newVehicleNeural ?? EMPTY_SET_MLP(SEED_SCOUT_WEIGHTS.schema.newVehicle)
