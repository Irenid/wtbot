import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '../atomic-file.js'
import seedJson from './scout-weights.json' with { type: 'json' }

export const SCOUT_WEIGHTS_VERSION = 7

export const SCOUT_WEIGHTS_SCHEMA = {
  roster: 28,
  vehicle: 91,
  newVehicle: 42,
  teamPotential5: 52,
} as const

export interface SetMlpWeights {
  readonly dim: number
  readonly hidden: number
  /** Per-option input projection, row-major [hidden * dim]. */
  readonly w1: readonly number[]
  /** Cross-option mean-pool context projection, row-major [hidden * dim]. */
  readonly wMean: readonly number[]
  /** Cross-option max-pool context projection, row-major [hidden * dim]. */
  readonly wMax: readonly number[]
  /** Hidden biases [hidden]. */
  readonly b1: readonly number[]
  /** Primary regime output weights (session for warm, cold for new-vehicle) [hidden]. */
  readonly vPrimary: readonly number[]
  /** Secondary regime output weights (break for warm, warm-unseen for new-vehicle) [hidden]. */
  readonly vSecondary: readonly number[]
}

export interface ScoutTeamPotential5Weights {
  readonly tau0: number
  readonly tauWon: number
  readonly tauLost: number
  readonly tauGap: number
  readonly weights: readonly number[]
}

export interface ScoutSetupCalibrationWeights {
  readonly air: readonly number[]
  readonly composition: readonly number[]
}

export type ScoutChanceKnots = readonly (readonly [number, number])[]

export interface ScoutSquadronWeightsSection {
  readonly roster: Readonly<Record<'session' | 'break', readonly number[]>>
  readonly vehicle: Readonly<Record<'session' | 'break', readonly number[]>>
  readonly teamPotential5: ScoutTeamPotential5Weights
  readonly setup: ScoutSetupCalibrationWeights
  readonly airKnots: ScoutChanceKnots
}

export interface ScoutKnownTeamWeightsSection {
  readonly vehicle: Readonly<Record<'session' | 'break', readonly number[]>>
  readonly vehicleNeural: SetMlpWeights | null
  readonly newVehicle: Readonly<Record<'cold' | 'warm', readonly number[]>>
  readonly newVehicleNeural: SetMlpWeights | null
  readonly teamPotential5: Readonly<Record<'noFlags' | 'flags', ScoutTeamPotential5Weights>>
  readonly setup: Readonly<Record<'noFlags' | 'flags', ScoutSetupCalibrationWeights>>
  readonly airKnots: Readonly<Record<'noFlags' | 'flags' | 'flagsAllIn', ScoutChanceKnots>>
}

/**
 * Versioned JSON weight artifact for `/scout` (both `/scout squadron` and the
 * screenshot path). Packaged as `src/scout/scout-weights.json` (guaranteed seed)
 * and optionally overridden at runtime by `data/scout-weights.json`.
 */
export interface ScoutWeightsBundle {
  readonly version: typeof SCOUT_WEIGHTS_VERSION
  readonly trainedThrough: string
  readonly schema: {
    readonly roster: number
    readonly vehicle: number
    readonly newVehicle: number
    readonly teamPotential5: number
  }
  readonly squadron: ScoutSquadronWeightsSection
  readonly knownTeam: ScoutKnownTeamWeightsSection
}

const MAX_HIDDEN = 64
const MAX_ABS_WEIGHT = 100
const MAX_KNOTS = 64
const HOT_RELOAD_POLL_MS = 30_000
/** Guard against reading an unexpectedly huge override file on the main thread (~110 KiB in practice). */
const MAX_EXTERNAL_WEIGHTS_BYTES = 4 * 1024 * 1024

function isFiniteNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

function isFiniteArray(value: unknown, length: number, min = -MAX_ABS_WEIGHT, max = MAX_ABS_WEIGHT): value is number[] {
  return Array.isArray(value)
    && value.length === length
    && value.every((entry) => isFiniteNumber(entry, min, max))
}

function isValidSetMlp(value: unknown, expectedDim: number): value is SetMlpWeights {
  if (!value || typeof value !== 'object') return false
  const mlp = value as Partial<SetMlpWeights>
  if (mlp.dim !== expectedDim) return false
  if (typeof mlp.hidden !== 'number' || !Number.isInteger(mlp.hidden) || mlp.hidden < 1 || mlp.hidden > MAX_HIDDEN) return false
  const matLen = mlp.hidden * expectedDim
  return isFiniteArray(mlp.w1, matLen)
    && isFiniteArray(mlp.wMean, matLen)
    && isFiniteArray(mlp.wMax, matLen)
    && isFiniteArray(mlp.b1, mlp.hidden)
    && isFiniteArray(mlp.vPrimary, mlp.hidden)
    && isFiniteArray(mlp.vSecondary, mlp.hidden)
}

function isValidTeamPotential5(value: unknown, expectedDim: number): value is ScoutTeamPotential5Weights {
  if (!value || typeof value !== 'object') return false
  const model = value as Partial<ScoutTeamPotential5Weights>
  return isFiniteNumber(model.tau0, 0.05, 5)
    && isFiniteNumber(model.tauWon, -5, 5)
    && isFiniteNumber(model.tauLost, -5, 5)
    && isFiniteNumber(model.tauGap, -5, 5)
    && isFiniteArray(model.weights, expectedDim)
}

function isValidSetupCalibration(value: unknown): value is ScoutSetupCalibrationWeights {
  if (!value || typeof value !== 'object') return false
  const setup = value as Partial<ScoutSetupCalibrationWeights>
  return isFiniteArray(setup.air, 3) && isFiniteArray(setup.composition, 2)
}

function isValidKnots(value: unknown): value is ScoutChanceKnots {
  if (!Array.isArray(value) || value.length > MAX_KNOTS) return false
  let prevX = -Infinity
  let prevY = -Infinity
  for (const pair of value) {
    if (!Array.isArray(pair) || pair.length !== 2) return false
    const [x, y] = pair as [unknown, unknown]
    if (!isFiniteNumber(x, 0, 1) || !isFiniteNumber(y, 0, 1)) return false
    if (x < prevX - 1e-9 || y < prevY - 1e-9) return false
    prevX = x
    prevY = y
  }
  return true
}

/** Validates a raw JSON object against the exact v7 scout feature schema and numeric bounds. */
export function validateScoutWeightsBundle(value: unknown): ScoutWeightsBundle | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Partial<ScoutWeightsBundle>
  if (raw.version !== SCOUT_WEIGHTS_VERSION) return null
  if (typeof raw.trainedThrough !== 'string' || raw.trainedThrough.trim() === '') return null
  if (!raw.schema || typeof raw.schema !== 'object') return null
  const schema = raw.schema
  if (
    schema.roster !== SCOUT_WEIGHTS_SCHEMA.roster
    || schema.vehicle !== SCOUT_WEIGHTS_SCHEMA.vehicle
    || schema.newVehicle !== SCOUT_WEIGHTS_SCHEMA.newVehicle
    || schema.teamPotential5 !== SCOUT_WEIGHTS_SCHEMA.teamPotential5
  ) {
    return null
  }
  const sq = raw.squadron
  if (!sq || typeof sq !== 'object') return null
  if (
    !sq.roster || !isFiniteArray(sq.roster.session, schema.roster) || !isFiniteArray(sq.roster.break, schema.roster)
    || !sq.vehicle || !isFiniteArray(sq.vehicle.session, schema.vehicle) || !isFiniteArray(sq.vehicle.break, schema.vehicle)
    || !isValidTeamPotential5(sq.teamPotential5, schema.teamPotential5)
    || !isValidSetupCalibration(sq.setup)
    || !isValidKnots(sq.airKnots)
  ) {
    return null
  }
  const kt = raw.knownTeam
  if (!kt || typeof kt !== 'object') return null
  if (
    !kt.vehicle || !isFiniteArray(kt.vehicle.session, schema.vehicle) || !isFiniteArray(kt.vehicle.break, schema.vehicle)
    || (kt.vehicleNeural !== null && !isValidSetMlp(kt.vehicleNeural, schema.vehicle))
    || !kt.newVehicle || !isFiniteArray(kt.newVehicle.cold, schema.newVehicle) || !isFiniteArray(kt.newVehicle.warm, schema.newVehicle)
    || (kt.newVehicleNeural !== null && !isValidSetMlp(kt.newVehicleNeural, schema.newVehicle))
    || !kt.teamPotential5
    || !isValidTeamPotential5(kt.teamPotential5.noFlags, schema.teamPotential5)
    || !isValidTeamPotential5(kt.teamPotential5.flags, schema.teamPotential5)
    || !kt.setup
    || !isValidSetupCalibration(kt.setup.noFlags)
    || !isValidSetupCalibration(kt.setup.flags)
    || !kt.airKnots
    || !isValidKnots(kt.airKnots.noFlags)
    || !isValidKnots(kt.airKnots.flags)
    || !isValidKnots(kt.airKnots.flagsAllIn)
  ) {
    return null
  }
  return raw as ScoutWeightsBundle
}

const validatedSeed = validateScoutWeightsBundle(seedJson)
if (!validatedSeed) {
  throw new Error('Packaged src/scout/scout-weights.json failed schema validation')
}

/** Validated packaged seed bundle shipped with the codebase (zero filesystem I/O). */
export const SEED_SCOUT_WEIGHTS: ScoutWeightsBundle = validatedSeed

const bundleHashes = new WeakMap<ScoutWeightsBundle, string>()

/** Deterministic 12-hex-char fingerprint of a validated weight bundle for outcome records. */
export function scoutWeightsHash(bundle: ScoutWeightsBundle = SEED_SCOUT_WEIGHTS): string {
  let cached = bundleHashes.get(bundle)
  if (cached) return cached
  cached = createHash('sha256').update(JSON.stringify(bundle)).digest('hex').slice(0, 12)
  bundleHashes.set(bundle, cached)
  return cached
}

/** Default path for optional runtime weight updates that take effect without rebuilding the image. */
export function defaultExternalScoutWeightsPath(): string {
  return path.resolve(process.cwd(), 'data', 'scout-weights.json')
}

interface CacheEntry {
  checkedAt: number
  mtimeMs: number | null
  bundle: ScoutWeightsBundle
  warnedMtimeMs: number | null
}

const externalCache = new Map<string, CacheEntry>()

/**
 * Returns the active validated `/scout` weights bundle.
 *
 * When an external JSON override exists at `overridePath` (default `data/scout-weights.json`),
 * checks its `mtimeMs` at most once per 30 s (`forceCheck` bypasses the throttle) and atomically
 * hot-reloads it after strict schema validation. Missing or invalid overrides safely fall back
 * to the last valid bundle (or `SEED_SCOUT_WEIGHTS`).
 */
export function activeScoutWeights(
  overridePath = defaultExternalScoutWeightsPath(),
  options?: { forceCheck?: boolean; silent?: boolean },
): ScoutWeightsBundle {
  const now = Date.now()
  let entry = externalCache.get(overridePath)
  if (entry && !options?.forceCheck && now - entry.checkedAt < HOT_RELOAD_POLL_MS) {
    return entry.bundle
  }
  let mtimeMs: number | null = null
  let sizeBytes = 0
  try {
    const info = statSync(overridePath)
    mtimeMs = info.mtimeMs
    sizeBytes = info.size
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !options?.silent && entry?.warnedMtimeMs !== -1) {
      console.warn(`[scout] cannot stat external weights ${overridePath}; using packaged seed:`, error)
    }
    if (!entry) {
      entry = { checkedAt: now, mtimeMs: null, bundle: SEED_SCOUT_WEIGHTS, warnedMtimeMs: null }
      externalCache.set(overridePath, entry)
    } else {
      entry.checkedAt = now
      entry.mtimeMs = null
      entry.bundle = SEED_SCOUT_WEIGHTS
      entry.warnedMtimeMs = (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : -1
    }
    return entry.bundle
  }
  if (entry && entry.mtimeMs === mtimeMs) {
    entry.checkedAt = now
    return entry.bundle
  }
  if (sizeBytes > MAX_EXTERNAL_WEIGHTS_BYTES) {
    if (!options?.silent && entry?.warnedMtimeMs !== mtimeMs) {
      console.warn(`[scout] ignoring oversized external weights at ${overridePath} (${sizeBytes} bytes); keeping active weights`)
    }
    if (!entry) {
      entry = { checkedAt: now, mtimeMs: null, bundle: SEED_SCOUT_WEIGHTS, warnedMtimeMs: mtimeMs }
      externalCache.set(overridePath, entry)
    } else {
      entry.checkedAt = now
      entry.warnedMtimeMs = mtimeMs
    }
    return entry.bundle
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(overridePath, 'utf8'))
    const validated = validateScoutWeightsBundle(parsed)
    if (!validated) {
      if (!options?.silent && entry?.warnedMtimeMs !== mtimeMs) {
        console.warn(`[scout] ignoring incompatible external weights at ${overridePath}; keeping active weights`)
      }
      if (!entry) {
        entry = { checkedAt: now, mtimeMs: null, bundle: SEED_SCOUT_WEIGHTS, warnedMtimeMs: mtimeMs }
        externalCache.set(overridePath, entry)
      } else {
        entry.checkedAt = now
        entry.warnedMtimeMs = mtimeMs
      }
      return entry.bundle
    }
    const next: CacheEntry = { checkedAt: now, mtimeMs, bundle: validated, warnedMtimeMs: null }
    externalCache.set(overridePath, next)
    if (!options?.silent) {
      console.log(`[scout] loaded external weights from ${overridePath} (trainedThrough ${validated.trainedThrough}, hash ${scoutWeightsHash(validated)})`)
    }
    return validated
  } catch (error) {
    if (!options?.silent && entry?.warnedMtimeMs !== mtimeMs) {
      console.warn(`[scout] failed to parse external weights at ${overridePath}; keeping active weights:`, error)
    }
    if (!entry) {
      entry = { checkedAt: now, mtimeMs: null, bundle: SEED_SCOUT_WEIGHTS, warnedMtimeMs: mtimeMs }
      externalCache.set(overridePath, entry)
    } else {
      entry.checkedAt = now
      entry.warnedMtimeMs = mtimeMs
    }
    return entry.bundle
  }
}

/** Resets the in-memory hot-reload cache (used by tests). */
export function resetScoutWeightsCache(): void {
  externalCache.clear()
}

/** Merges a freshly fitted squadron or knownTeam section into an existing bundle and validates the result. */
export function mergeScoutWeightsBundle(
  base: ScoutWeightsBundle,
  update: {
    trainedThrough?: string
    squadron?: ScoutSquadronWeightsSection
    knownTeam?: ScoutKnownTeamWeightsSection
  },
): ScoutWeightsBundle {
  const candidate: ScoutWeightsBundle = {
    version: SCOUT_WEIGHTS_VERSION,
    trainedThrough: update.trainedThrough ?? base.trainedThrough,
    schema: { ...SCOUT_WEIGHTS_SCHEMA },
    squadron: update.squadron ?? base.squadron,
    knownTeam: update.knownTeam ?? base.knownTeam,
  }
  const validated = validateScoutWeightsBundle(candidate)
  if (!validated) throw new Error('Merged scout weights bundle failed schema validation')
  return validated
}

/** Atomically writes a validated weights bundle to `targetPath` (merging with any valid existing file there). */
export async function saveScoutWeightsBundle(
  targetPath: string,
  update: {
    trainedThrough: string
    squadron?: ScoutSquadronWeightsSection
    knownTeam?: ScoutKnownTeamWeightsSection
  },
): Promise<ScoutWeightsBundle> {
  let base = SEED_SCOUT_WEIGHTS
  try {
    const existing = validateScoutWeightsBundle(JSON.parse(readFileSync(targetPath, 'utf8')))
    if (existing) base = existing
  } catch {
    // Missing or unreadable target file starts cleanly from the packaged seed.
  }
  const merged = mergeScoutWeightsBundle(base, update)
  await writeFileAtomic(targetPath, `${JSON.stringify(merged)}\n`)
  return merged
}
