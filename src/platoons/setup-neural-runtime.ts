import { NIGHTLY_WORK_TIME, nextDailyRun } from '../daily-schedule.js'
import { getBotState, getClanSeasonContext, getDbWorkerPath, setBotState } from '../db/index.js'
import { workerResourcePlan } from '../runtime-options.js'
import { isWorkerPoolSchedulingError, runWorkerTask } from '../workers/pool.js'
import { plainClanTag } from '../wrpl/render-battle.js'
import { SETUP_NEURAL_FEATURES } from './setup-neural-features.js'
import {
  compatibleSetupNeuralModel, SETUP_NEURAL_HYBRID_VERSION, supportsSetupNeuralCap, usesSetupNeuralBrHistory, usesSetupOpening,
  type SetupNeuralModel,
} from './setup-neural-model.js'
import populationSeed from './setup-neural-population.json' with { type: 'json' }
import seed from './setup-neural-seed.json' with { type: 'json' }
import sharedSeed from './setup-neural-shared.json' with { type: 'json' }
import transferSeed from './setup-neural-transfer.json' with { type: 'json' }

const DAY_SEC = 24 * 3_600
const START_MINUTE_MS = 60_000
const MAX_MODEL_AGE_SEC = 21 * DAY_SEC
const MAX_STATE_CHARS = 1024 * 1024
const MAX_CACHED_CLANS = 32
// Full-history extraction and concurrent fitting peaked near 2.8 GiB on 28 threads.
const FULL_HISTORY_WORKING_MB = 3_200
// Decoding trajectory blobs needs additional memory.
const OPENING_WORKING_MB = 5_120
const OPENING_FRESH_SECONDS = 2 * DAY_SEC
const KEY = 'platoon-neural:'
const seededModel = compatibleSetupNeuralModel(seed.model, SETUP_NEURAL_FEATURES.length) ? seed.model : undefined
const populationModels = (populationSeed.models as unknown[])
  .filter((model): model is SetupNeuralModel => compatibleSetupNeuralModel(model, SETUP_NEURAL_FEATURES.length))
  .sort((first, second) => second.validatedThrough - first.validatedThrough)
const transferModel = compatibleSetupNeuralModel(transferSeed, SETUP_NEURAL_FEATURES.length) && transferSeed.transfer ? transferSeed : undefined
const sharedModel = compatibleSetupNeuralModel(sharedSeed, SETUP_NEURAL_FEATURES.length) && sharedSeed.brHistory ? sharedSeed : undefined

export function transferSetupNeuralModel(now: number, cap?: number): SetupNeuralModel | undefined {
  return transferModel && transferModel.validatedThrough <= now && (cap === undefined || supportsSetupNeuralCap(transferModel, cap))
    ? transferModel : undefined
}

interface StoredModel {
  checkedAt: number
  model: SetupNeuralModel | null
}

let cachedPath: string | null = null
const cache = new Map<string, StoredModel>()
let training = false

function useDbPath(dbPath: string): void {
  if (cachedPath === dbPath) return
  cachedPath = dbPath
  cache.clear()
}

function restrictHybridToCap(model: SetupNeuralModel, cap: number): SetupNeuralModel {
  const { transfer: _transfer, brHistory: _brHistory, ...weights } = model
  return { ...weights, caps: [Math.round(cap * 10)] }
}

function load(clan: string): StoredModel {
  try {
    const raw = getBotState(KEY + clan)
    if (!raw || raw.length > MAX_STATE_CHARS) return { checkedAt: 0, model: null }
    const { checkedAt, model } = JSON.parse(raw) as Partial<StoredModel>
    if (typeof checkedAt === 'number' && Number.isSafeInteger(checkedAt) && checkedAt > 0
      && (model === null || compatibleSetupNeuralModel(model, SETUP_NEURAL_FEATURES.length))) {
      if (model?.version === SETUP_NEURAL_HYBRID_VERSION && (model.transfer || model.brHistory)) {
        // Earlier nightly fits kept their training BRs and could pass without any games from this squadron.
        return { checkedAt, model: null }
      }
      return { checkedAt, model }
    }
  } catch {
    // A malformed or older model is replaced on the next successful fit.
  }
  return { checkedAt: 0, model: null }
}

function entryFor(clan: string, dbPath: string): StoredModel {
  useDbPath(dbPath)
  const existing = cache.get(clan)
  if (existing) return existing
  const entry = load(clan)
  if (cache.size >= MAX_CACHED_CLANS) {
    // Preserve the in-flight entry until its result can be committed.
    if (training) return entry
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(clan, entry)
  return entry
}

/** One player model serves every BR before the squadron earns a validated fit of its own. */
export function activeSetupNeuralModel(clanTag: string, now: number, cap?: number): SetupNeuralModel | undefined {
  const clan = plainClanTag(clanTag)
  const dbPath = getDbWorkerPath()
  if (!clan) return undefined
  if (dbPath === null) return transferSetupNeuralModel(now, cap)
  const stored = entryFor(clan, dbPath).model
  const packaged = clan === seed.clan ? seededModel : undefined
  let active: SetupNeuralModel | undefined
  for (const model of [stored, packaged]) {
    if (model && model.validatedThrough <= now && now - model.validatedThrough <= MAX_MODEL_AGE_SEC
      && (cap === undefined || supportsSetupNeuralCap(model, cap))
      && (!active || model.validatedThrough > active.validatedThrough
        || (model.validatedThrough === active.validatedThrough && model.version > active.version))) active = model
  }
  if (!active && sharedModel && sharedModel.validatedThrough <= now && (cap === undefined || supportsSetupNeuralCap(sharedModel, cap))) return sharedModel
  return active ?? populationModels.find(model => model.validatedThrough <= now
    && (cap === undefined || supportsSetupNeuralCap(model, cap))) ?? transferSetupNeuralModel(now, cap)
}

/** Only configured voice posts may start training. Requests use the current model while it runs. */
/** Refit qualifying squadrons serially so that each fit can use the worker threads. */
export function scheduleSetupNeuralTraining(squadrons: () => readonly string[]): () => void {
  let stopped = false
  let timer: NodeJS.Timeout | undefined

  async function train(scheduledAt: number): Promise<void> {
    for (const clan of new Set(squadrons().map(plainClanTag))) {
      if (stopped) return
      await refreshSetupNeuralModel(clan, Math.floor(Date.now() / 1000), scheduledAt)
    }
  }

  function schedule(): void {
    if (stopped) return
    const now = new Date()
    const at = nextDailyRun(now, NIGHTLY_WORK_TIME).getTime()
    timer = setTimeout(() => {
      if (stopped) return
      const lateBy = Date.now() - at
      if (lateBy < 0 || lateBy >= START_MINUTE_MS) {
        // A clock change or suspend can move the callback outside the start minute.
        schedule()
        return
      }
      void train(Math.floor(at / 1000)).catch((error: unknown) => {
        console.warn('[platoons] nightly setup training failed:', error)
      }).finally(schedule)
    }, at - now.getTime())
    timer.unref()
  }

  schedule()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

export async function refreshSetupNeuralModel(clanTag: string, now: number, scheduledAt: number): Promise<void> {
  const clan = plainClanTag(clanTag)
  const dbPath = getDbWorkerPath()
  if (!clan || dbPath === null || training || now < scheduledAt) return
  const cap = getClanSeasonContext(now).currentStage?.maxBr
  if (cap === undefined) return
  const current = entryFor(clan, dbPath)
  const active = activeSetupNeuralModel(clan, now, cap)
  // Compare with the active model whenever both fits use the same history projection.
  const previous = active && usesSetupNeuralBrHistory(active) ? active : undefined
  const lastCheck = Math.max(current.checkedAt <= now ? current.checkedAt : 0, active?.validatedThrough ?? 0)
  if (lastCheck >= scheduledAt) return
  const resources = workerResourcePlan()
  const freeMb = process.availableMemory() / (1024 * 1024) || resources.freeMemoryMb
  const trainingMb = freeMb - resources.reservedMemoryMb - resources.replayProcessByteBudgetMb
  const fullHistory = trainingMb >= FULL_HISTORY_WORKING_MB
  const firstSortie = previous !== undefined && usesSetupOpening(previous)
  // The incumbent must receive the same replay evidence in validation as in recommendations.
  if (firstSortie && (trainingMb < OPENING_WORKING_MB || now - previous.validatedThrough < OPENING_FRESH_SECONDS)) return
  training = true
  const hybrid = previous?.version === SETUP_NEURAL_HYBRID_VERSION
  const firstSortieTargets = !hybrid && trainingMb >= OPENING_WORKING_MB
  try {
    console.info('[platoons] starting nightly setup model training')
    const result = await runWorkerTask({ kind: 'train-setup-neural', input: { dbPath, clan, now, fullHistory, firstSortie, firstSortieTargets,
      ...(hybrid ? { hybrid: true } : {}),
      ...(previous ? { previous } : {}) } },
      { priority: 'background', timeoutMs: 10 * 60_000 })
    if (getDbWorkerPath() !== dbPath || cache.get(clan) !== current) return
    // The nightly comparison validates the requesting squadron at its current BR.
    const model = result.model && hybrid && result.adopted ? restrictHybridToCap(result.model, cap) : result.model
    if (model !== null && (!compatibleSetupNeuralModel(model, SETUP_NEURAL_FEATURES.length) || model.validatedThrough > now)) {
      throw new Error('Training returned invalid setup weights')
    }
    const state: StoredModel = { checkedAt: now, model: result.adopted ? model : current.model }
    setBotState(KEY + clan, JSON.stringify(state))
    current.model = state.model
    current.checkedAt = now
    console.info(`[platoons] setup model ${result.reason} (${result.holdoutCount} held-out battles, ${result.fitCount} fits on ${result.workers} threads)`)
  } catch (error) {
    if (!isWorkerPoolSchedulingError(error)) console.warn('[platoons] setup training unavailable:', error)
  } finally {
    training = false
  }
}
