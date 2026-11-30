import path from 'node:path'
import { emitBattleLifecycle, subscribeBattleLifecycle } from '../battle-lifecycle.js'
import {
  BATTLE_INGEST_MAX_ATTEMPTS,
  getIngestStats,
  getPendingBattleDiscoveries,
  getPendingBattleItems,
  hasBattle,
  markBattleIngestForItem,
  queueGroundTrackRepairs,
  type PendingBattleItem,
  type PendingBattleOrder,
} from '../db/index.js'
import { isSqliteWriteContention } from '../db/sqlite-errors.js'
import { MAX_INGEST_CONCURRENCY } from '../runtime-options.js'
import {
  parsePreparedBattleData,
  prepareBattleData,
  type BattleLoadPhaseEvent,
  type BattleLoadTiming,
  type LoadedBattle,
  type PreparedBattleData,
} from './battle-data.js'
import { refreshEcsHashesJson } from './ecs.js'
import {
  isWorkerExecutionTimeout,
  isWorkerPoolSchedulingError,
  runWorkerTask,
  transferableBuffer,
} from '../workers/pool.js'
import { ExecTimeoutBudget } from '../workers/exec-timeout-budget.js'
import { dropBattleArtifacts } from './battle-media.js'
import {
  dropReplayCache,
  invalidateReplayPart,
  ReplayPartRequestError,
  replayCdnNotBefore,
  replayFetchAdmissionSnapshot,
  replayFetchSlotIdle,
} from './replay-cache.js'
import {
  ReplayPartsFetchError,
  isReplayByteBudgetSchedulingError,
  replayProcessByteBudgetSnapshot,
} from './replay-events.js'
import {
  fakeNamesFromItem,
  listedUserIdsFromItem,
  planReplayPartDownloads,
  realNamesFromItem,
  resolveReplayPartUrls,
} from './replay.js'
import {
  IngestWindow,
  ReplayPartWaitList,
  hasFinalReplayResults,
  type IngestOutcome,
} from './ingest-scheduler.js'
import {
  IngestTelemetryAccumulator,
  type IngestBattleTelemetry,
  type IngestTelemetrySnapshot,
} from './ingest-telemetry.js'
import {
  IngestAdmissionController,
  type IngestAdmissionSnapshot,
} from './ingest-admission.js'
import { IngestReadyQueue } from './ingest-ready-queue.js'

/**
 * Фоновый разбор боёв (ingest).
 *
 * Парсер wt-replays кладёт в items только ответ сайта (карта, время, ники) —
 * фрагов, очков, техники и победителя там нет. Всё это лежит в самом файле
 * реплея на CDN, который живёт ~2 недели. Воркер берёт ещё не разобранные
 * записи, скачивает части, разбирает results-BLK и пакетный поток и
 * раскладывает бой по нормализованным таблицам (battles / battle_players /
 * battle_kills / battle_chat). После успеха части реплея с диска удаляются —
 * данные уже в БД, реплей больше не нужен.
 *
 * Это разбирает и накопленный бэклог (все item'ы, что собраны до включения
 * воркера), и новые бои по мере их появления. Новые (больший id) идут
 * первыми: их части точно ещё живы на CDN.
 */

const STAGED_INITIAL_DOWNLOADERS = 4
/** Cadence for queued work and replays waiting for a CDN upload. */
const TICK_MS = 10_000
/** Attempt limit for errors outside the replay download retry path. */
export const INGEST_MAX_ATTEMPTS = BATTLE_INGEST_MAX_ATTEMPTS
/** Минимальный интервал между стартами загрузки разных боёв — вежливость к CDN. */
const PAUSE_MS = 500
const LIVE_REPLAY_MAX_AGE_MS = 10 * 60_000
const TELEMETRY_LOG_MS = 60_000
const READY_QUEUE_HIGH_COUNT = 4
const READY_QUEUE_LOW_COUNT = 2
const READY_QUEUE_HIGH_BYTES = 256 * 1024 * 1024
const READY_QUEUE_LOW_BYTES = 128 * 1024 * 1024
/**
 * Сколько таймаутов разбора подряд прощается без расхода попытки. Таймауты
 * записи в SQLite (медленный диск) бьют по всем боям сразу и попытку не
 * расходуют никогда: иначе перегрузка диска превратилась бы в потерю боёв.
 */
const PARSE_EXEC_TIMEOUTS_BEFORE_ERROR = 3
const parseExecTimeouts = new ExecTimeoutBudget(PARSE_EXEC_TIMEOUTS_BEFORE_ERROR)
/** Свежие бои, чьи части ещё не выложены на CDN (см. ReplayPartWaitList). */
const partWaitList = new ReplayPartWaitList()

let timer: NodeJS.Timeout | null = null
let stopping = false
let activeTick: Promise<void> | null = null
let currentAbort: AbortController | null = null
let ingestConcurrency = 1
let ingestDbPath: string | null = null
let lastTelemetryLogAtMs = 0
let activeWindow: {
  downloads: IngestWindow<PendingBattleItem>
  ready: IngestReadyQueue<ReadyIngest>
  refillAfterCommit: boolean
} | null = null
const ingestTelemetry = new IngestTelemetryAccumulator()
let admission: IngestAdmissionController | null = null
let unsubscribeLifecycle: (() => void) | null = null
/**
 * SQLite допускает только одного writer. Сериализация оставляет один persist
 * task в полёте, а сам fsync/checkpoint выполняет CPU worker вне event loop.
 */
let sqliteCommitTail: Promise<void> = Promise.resolve()
let sqliteCommitActive = false

async function runSerializedSqliteCommit<T>(work: () => T | Promise<T>): Promise<T> {
  const previous = sqliteCommitTail
  let release!: () => void
  sqliteCommitTail = new Promise<void>((resolve) => {
    release = resolve
  })
  try {
    await previous
    await new Promise<void>((resolve) => setImmediate(resolve))
    sqliteCommitActive = true
    return await work()
  } finally {
    sqliteCommitActive = false
    release()
    if (activeWindow?.refillAfterCommit) {
      activeWindow.refillAfterCommit = false
      activeWindow.downloads.refresh()
    }
  }
}

/** The parse found a results-BLK in no part (parseBattleParts): the replay is not fully uploaded yet. */
function isIncompleteReplayParse(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.includes('no replay part holds a results-BLK')
}

function battleEndMs(item: PendingBattleItem): number | null {
  const end = (item.data as { endTime?: unknown } | null)?.endTime
  return typeof end === 'number' && Number.isFinite(end) && end > 0 ? end * 1_000 : null
}

/** Длительность боя по записи сайта, с; null — в записи нет времени. */
function listedDurationSec(item: PendingBattleItem): number | null {
  const data = item.data as { startTime?: unknown; endTime?: unknown } | null
  const start = data?.startTime
  const end = data?.endTime
  return typeof start === 'number' && typeof end === 'number' && Number.isFinite(start) && Number.isFinite(end)
    && end >= start
    ? end - start
    : null
}

/** Catch-up can discover an old replay today. Only recent battles get live CDN priority. */
function replayFetchPriority(item: PendingBattleItem, now = Date.now()): 'live' | 'background' {
  const seen = item.firstSeenAt * 1_000
  return now - Math.min(seen, battleEndMs(item) ?? seen) < LIVE_REPLAY_MAX_AGE_MS ? 'live' : 'background'
}

/** Missing parts or results wait for the upload window without spending an attempt. */
function deferOrExpire(
  item: PendingBattleItem,
  message: string,
  reason: 'missing-part' | 'incomplete' = 'missing-part',
): 'deferred' | 'expired' {
  const delayMs = partWaitList.defer(item.externalId, battleEndMs(item), item.firstSeenAt * 1_000, Date.now())
  if (delayMs !== null) {
    console.warn(
      `[ingest] Battle ${item.externalId}: ` +
        `${reason === 'incomplete' ? 'replay upload incomplete' : 'CDN part unavailable'} (${message}); ` +
        `retry in ${Math.round(delayMs / 1_000)} s`,
    )
    return 'deferred'
  }
  if (!markBattleIngestForItem(item, 'expired', message)) return 'deferred'
  console.warn(
    `[ingest] Battle ${item.externalId}: ` +
      `${reason === 'incomplete' ? 'replay is still incomplete after the upload window' : 'CDN part unavailable after the upload window'}`,
  )
  return 'expired'
}

function handleReplayRequestFailure(item: PendingBattleItem, error: unknown): IngestOutcome | null {
  const cause = error instanceof ReplayPartsFetchError ? error.originalError : error
  if (!(cause instanceof ReplayPartRequestError)) return null
  const { status, message } = cause
  if (status === 404 || status === 410) return deferOrExpire(item, message)
  if (status === null || status === 408 || status === 429 || (status >= 500 && status < 600)) {
    if (!markBattleIngestForItem(item, 'download_error', message)) return 'deferred'
    console.warn(`[ingest] battle ${item.externalId}: ${message}. Download retry scheduled.`)
    return 'error'
  }
  return null
}

function deferForEcsDictionary(item: PendingBattleItem, error: Error): 'error' | 'deferred' {
  if (!markBattleIngestForItem(item, 'download_error', error.message)) return 'deferred'
  console.warn(`[ingest] Battle ${item.externalId} is waiting for usable ECS component hashes`)
  return 'error'
}

interface PreparedIngest {
  prepared: PreparedBattleData
  tailProbeError?: ReplayPartRequestError
  listedOnly?: boolean
}

type ReadyIngest = PreparedIngest & { item: PendingBattleItem; telemetry: IngestBattleTelemetry }

async function ingestOne(
  item: PendingBattleItem,
  signal: AbortSignal,
  telemetry: IngestBattleTelemetry,
  input: PreparedIngest | undefined = undefined,
): Promise<IngestOutcome> {
  let outcome: IngestOutcome = 'error'
  let terminalAtMs: number | undefined
  const data = item.data as {
    missionName?: string
    gameMode?: string
    gameVersion?: string
    replayParts?: string[] | null
    url?: string
    partsCount?: number
    players?: unknown
  }
  const { urls: parts, problem: partsProblem } = resolveReplayPartUrls(data)
  if (parts.length === 0) {
    outcome = markBattleIngestForItem(item, 'no_parts', partsProblem ?? 'No replay part links') ? 'no_parts' : 'deferred'
    telemetry.finish(outcome)
    return outcome
  }

  // Distinguish a parse failure from a failed SQLite write.
  let parsing = true
  let ecsHashesUsed: string | undefined
  let tailProbeError = input?.tailProbeError
  try {
    if (!input) telemetry.startDownload()
    const onPhase = (event: BattleLoadPhaseEvent): void => {
      if (event.phase === 'replay-ready') {
        telemetry.replayReady(event.replay, event.atMs)
      } else if (event.phase === 'worker-submitted') {
        telemetry.parseSubmitted(event.inputBytes, event.atMs)
      } else {
        telemetry.parseFinished(event.worker, event.atMs)
      }
    }
    let prepared = input?.prepared
    const priority = replayFetchPriority(item)
    if (!prepared) {
      const plan = await planReplayPartDownloads(parts, { signal, priority })
      tailProbeError = plan.tailProbeError
      prepared = await prepareBattleData(plan.urls, signal, onPhase, priority)
    }
    const realNames = realNamesFromItem(data)
    const meta = {
      missionName: data.missionName,
      gameMode: data.gameMode,
      gameVersion: data.gameVersion,
      listedUserIds: listedUserIdsFromItem(data),
      fakeNames: fakeNamesFromItem(data),
    }
    const parse = (replay: PreparedBattleData): Promise<LoadedBattle> => {
      ecsHashesUsed = replay.ecsHashesJson
      return parsePreparedBattleData(replay, realNames, meta, 'background', signal, undefined, onPhase)
    }
    const listedSec = listedDurationSec(item)
    const isFinal = (battle: LoadedBattle): boolean => (
      hasFinalReplayResults(battle.results, listedSec, battle.summary.finalPacket === true)
    )
    let loaded = await parse(prepared).catch((error: unknown) => {
      if (input?.listedOnly && isIncompleteReplayParse(error)) return null
      throw error
    })
    if (input?.listedOnly && (loaded === null || !isFinal(loaded))) {
      const plan = await planReplayPartDownloads(parts, { signal, priority, retryRateLimited: false })
      tailProbeError = plan.tailProbeError
      if (plan.urls.length > parts.length) {
        telemetry.startDownload()
        loaded = await parse(await prepareBattleData(plan.urls, signal, onPhase, priority, { retryRateLimited: false }))
      }
    }
    parsing = false
    parseExecTimeouts.clear(item.externalId)
    if (signal.aborted) {
      outcome = 'cancelled'
      return outcome
    }
    if (loaded && loaded.battle.sessionId !== item.externalId) {
      throw new Error('The downloaded replay belongs to a different session')
    }
    // Wait for the results from the final packet segment before committing and removing the cache.
    if (!loaded || !isFinal(loaded)) {
      const message = loaded
        ? `Only intermediate results are available (${Math.round(loaded.results.timePlayed)} s`
          + `${listedSec === null ? '' : ` of ${listedSec} s listed`})`
        : 'No replay part holds a results-BLK'
      outcome = handleReplayRequestFailure(item, tailProbeError) ?? deferOrExpire(
        item, message, 'incomplete',
      )
      return outcome
    }
    const dbPath = ingestDbPath
    if (!dbPath) throw new Error('Missing SQLite path for ingest')
    const sqliteQueuedAt = performance.now()
    const eventsBlob = transferableBuffer(loaded.battle.eventsBlob)
    telemetry.persistQueued(eventsBlob.byteLength)
    const persisted = await runSerializedSqliteCommit(async () => {
      if (signal.aborted || stopping) return null
      telemetry.persistStarted()
      return await runWorkerTask(
        {
          kind: 'persist-ingested-battle',
          input: {
            dbPath,
            sessionId: item.externalId,
              listing: data,
            battle: { ...loaded.battle, eventsBlob },
          },
        },
        {
          priority: 'normal',
          transferList: [eventsBlob],
          signal,
        },
      )
    })
    if (persisted === null) {
      outcome = 'cancelled'
      return outcome
    }
    const { committedAtMs, sqliteMs, transactionMs, checkpointMs } = persisted
    if (committedAtMs === null) {
      outcome = 'deferred'
      return outcome
    }
    terminalAtMs = committedAtMs
    telemetry.persistFinished(committedAtMs, sqliteMs)
    const sqliteQueueMs = Math.max(0, performance.now() - sqliteQueuedAt - sqliteMs)
    telemetry.persistTiming(sqliteQueueMs, transactionMs, checkpointMs)
    admission?.observePersist(sqliteQueueMs)
    // Invalidate stale media before announcing the new rows.
    try {
      await dropBattleArtifacts(loaded.header.sessionIdHex, true)
    } catch (error) {
      console.warn(
        `[ingest] Battle ${item.externalId}: Could not invalidate cached media: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      )
    }
    emitBattleLifecycle({ kind: 'committed', sessionId: item.externalId })
    await dropReplayCache(loaded.header.sessionIdHex)
    const events = loaded.summary
    console.log(
      `[ingest] Battle ${item.externalId} (${item.title.trim()}): ` +
        `players ${loaded.results.players.length}, kills ${events.kills}, ` +
        `winner ${events.teamWon > 0 ? `team ${events.teamWon}` : '?'}`,
    )
    logIngestTiming(
      item,
      loaded.timing,
      committedAtMs,
      sqliteQueueMs,
      sqliteMs,
      transactionMs,
      checkpointMs,
    )
    outcome = 'ok'
    return outcome
  } catch (err) {
    if (err instanceof ReplayPartsFetchError) {
      telemetry.replayFailed(err.timing)
      if (!signal.aborted) logReplayFailureTiming(item, err)
    }
    if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      outcome = 'cancelled'
      return outcome
    }
    const message = err instanceof Error ? err.message : String(err)
    if (!parsing && isSqliteWriteContention(err)) {
      console.warn('[ingest] SQLite writer is busy; persistence deferred')
      outcome = 'deferred'
      return outcome
    }
    if (isReplayByteBudgetSchedulingError(err)) {
      console.warn(`[ingest] Battle ${item.externalId}: Deferred at the replay memory limit (${message})`)
      outcome = 'deferred'
      return outcome
    }
    if (parsing && isWorkerExecutionTimeout(err)) {
      if (parseExecTimeouts.register(item.externalId)) {
        const recorded = markBattleIngestForItem(
          item,
          'error',
          `${message} (${PARSE_EXEC_TIMEOUTS_BEFORE_ERROR} consecutive parse timeouts)`,
        )
        if (recorded) console.warn(`[ingest] Battle ${item.externalId}: ${PARSE_EXEC_TIMEOUTS_BEFORE_ERROR} consecutive parse timeouts counted as one attempt`)
        outcome = recorded ? 'error' : 'deferred'
        return outcome
      }
      console.warn(
        `[ingest] Battle ${item.externalId}: Deferred after parse timeout ` +
          `${parseExecTimeouts.count(item.externalId)}/${PARSE_EXEC_TIMEOUTS_BEFORE_ERROR}`,
      )
      outcome = 'deferred'
      return outcome
    }
    if (isWorkerPoolSchedulingError(err)) {
      console.warn(`[ingest] Battle ${item.externalId}: Deferred by the worker pool (${message})`)
      outcome = 'deferred'
      return outcome
    }
    const requestOutcome = handleReplayRequestFailure(item, err)
    if (requestOutcome !== null) {
      outcome = requestOutcome
      return outcome
    }
    if (parsing && isIncompleteReplayParse(err)) {
      outcome = handleReplayRequestFailure(item, tailProbeError) ?? deferOrExpire(item, message, 'incomplete')
      return outcome
    }
    if (parsing && err instanceof Error && err.name === 'EcsDictionaryError') {
      // The next attempt can reuse the cached WRPL parts with the refreshed dictionary.
      const refreshed = ecsHashesUsed === undefined ? undefined : await refreshEcsHashesJson().catch(() => undefined)
      if (signal.aborted) {
        outcome = 'cancelled'
      } else if (refreshed !== undefined && refreshed !== ecsHashesUsed) {
        wakeIngestWorker()
        outcome = 'deferred'
      } else {
        outcome = deferForEcsDictionary(item, err)
      }
      return outcome
    }
    if (parsing && err instanceof Error && err.name === 'InvalidReplayPartError' && 'partNumber' in err
      && typeof err.partNumber === 'number' && /^\d{1,20}$/.test(item.externalId)) {
      const sessionHex = BigInt(item.externalId).toString(16).padStart(16, '0')
      await invalidateReplayPart(sessionHex, err.partNumber).catch(() => undefined)
      const recorded = markBattleIngestForItem(item, 'download_error', message)
      if (recorded) console.warn(`[ingest] Invalid replay part ${err.partNumber} for battle ${item.externalId}; download retry scheduled`)
      outcome = recorded ? 'error' : 'deferred'
      return outcome
    }
    const recorded = markBattleIngestForItem(item, 'error', message)
    if (recorded) console.warn(`[ingest] Battle ${item.externalId}: ${message}`)
    outcome = recorded ? 'error' : 'deferred'
    return outcome
  } finally {
    telemetry.finish(outcome, terminalAtMs)
  }
}

type PreparedIngestResult =
  | PreparedIngest
  | { outcome: IngestOutcome }

async function prepareIngest(
  item: PendingBattleItem,
  signal: AbortSignal,
  telemetry: IngestBattleTelemetry,
): Promise<PreparedIngestResult> {
  const data = item.data as {
    url?: string
    partsCount?: number
    replayParts?: string[] | null
  }
  const { urls: parts, problem: partsProblem } = resolveReplayPartUrls(data)
  if (parts.length === 0) {
    const outcome = markBattleIngestForItem(item, 'no_parts', partsProblem ?? 'No replay part links') ? 'no_parts' : 'deferred'
    telemetry.finish(outcome)
    return { outcome }
  }
  telemetry.startDownload()
  try {
    const priority = replayFetchPriority(item)
    // Stored archive replays can prove finality without asking the CDN for a missing part.
    const listedOnly = priority === 'background' && hasBattle(item.externalId)
    const plan = listedOnly ? { urls: parts } : await planReplayPartDownloads(parts, {
      signal, priority, retryRateLimited: false,
    })
    return {
      prepared: await prepareBattleData(plan.urls, signal, (event) => {
        if (event.phase === 'replay-ready') telemetry.replayReady(event.replay, event.atMs)
      }, priority, { retryRateLimited: false, reusePartRedirect: listedOnly }),
      listedOnly,
      ...(plan.tailProbeError ? { tailProbeError: plan.tailProbeError } : {}),
    }
  } catch (err) {
    if (err instanceof ReplayPartsFetchError) {
      telemetry.replayFailed(err.timing)
      if (!signal.aborted) logReplayFailureTiming(item, err)
    }
    if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      telemetry.finish('cancelled')
      return { outcome: 'cancelled' }
    }
    const message = err instanceof Error ? err.message : String(err)
    if (isReplayByteBudgetSchedulingError(err) || isWorkerPoolSchedulingError(err)) {
      telemetry.finish('deferred')
      return { outcome: 'deferred' }
    }
    if (err instanceof Error && err.name === 'EcsDictionaryError') {
      const outcome = deferForEcsDictionary(item, err)
      telemetry.finish(outcome)
      return { outcome }
    }
    const requestOutcome = handleReplayRequestFailure(item, err)
    const outcome = requestOutcome ?? (markBattleIngestForItem(item, 'error', message) ? 'error' : 'deferred')
    telemetry.finish(outcome)
    return { outcome }
  }
}

/** A failed runner releases its claims before another ingest sweep starts. */
async function runIngestRunners(runners: Promise<void>[], controller: AbortController): Promise<void> {
  const results = await Promise.allSettled(runners.map((runner) => runner.catch((error: unknown) => {
    controller.abort()
    throw error
  })))
  const failure = results.find((result) => result.status === 'rejected')
  if (failure) throw failure.reason
}

async function ingestRollingWindow(controller: AbortController): Promise<void> {
  const { signal } = controller
  const downloads = new IngestWindow<PendingBattleItem>({
    concurrency: () => admission?.concurrency() ?? ingestConcurrency,
    select: selectRollingBattles,
    isLive: (item) => replayFetchPriority(item) === 'live',
    cdnNotBefore: replayCdnNotBefore,
    startSpacingMs: PAUSE_MS,
    pollMs: TICK_MS,
  })
  const readyQueue = new IngestReadyQueue<ReadyIngest>(
    ingestConcurrency,
    READY_QUEUE_HIGH_COUNT,
    READY_QUEUE_LOW_COUNT,
    READY_QUEUE_HIGH_BYTES,
    READY_QUEUE_LOW_BYTES,
  )
  activeWindow = { downloads, ready: readyQueue, refillAfterCommit: false }
  const wakeQueue = (): void => {
    downloads.wake()
    readyQueue.abortWaiters()
  }
  signal.addEventListener('abort', wakeQueue, { once: true })
  const downloadRunner = async (): Promise<void> => {
    try {
      for (;;) {
        const item = await downloads.take(signal)
        if (!item) return
        const telemetry = ingestTelemetry.beginBattle(item.firstSeenAt * 1_000)
        let outcome: IngestOutcome | undefined = 'cancelled'
        try {
          if (signal.aborted) {
            telemetry.finish(outcome)
            return
          }
          const result = await prepareIngest(item, signal, telemetry)
          if ('outcome' in result) {
            outcome = result.outcome
            continue
          }
          let queued = false
          try {
            queued = await readyQueue.enqueue(
              { item, telemetry, ...result },
              result.prepared.inputBytes,
              signal,
              replayFetchPriority(item) === 'live',
            )
            if (queued) outcome = undefined
          } finally {
            if (!queued) {
              result.prepared.release()
              telemetry.finish('cancelled')
            }
          }
        } catch (error) {
          outcome = 'error'
          telemetry.finish(outcome)
          throw error
        } finally {
          downloads.downloadFinished(item.externalId, outcome)
        }
      }
    } finally {
      readyQueue.producerDone()
    }
  }
  const parseRunner = async (): Promise<void> => {
    while (!signal.aborted) {
      const next = await readyQueue.take(signal)
      if (!next) return
      let outcome: IngestOutcome = 'cancelled'
      try {
        if (signal.aborted) {
          next.prepared.release()
          next.telemetry.finish(outcome)
          return
        }
        outcome = await ingestOne(next.item, signal, next.telemetry, next)
      } finally {
        downloads.complete(next.item.externalId, outcome)
      }
    }
  }
  try {
    await runIngestRunners([
      ...Array.from({ length: ingestConcurrency }, () => downloadRunner()),
      ...Array.from({ length: Math.min(ingestConcurrency, 4) }, () => parseRunner()),
    ], controller)
  } finally {
    signal.removeEventListener('abort', wakeQueue)
    activeWindow = null
    for (const queued of readyQueue.drain()) {
      queued.prepared.release()
      queued.telemetry.finish('cancelled')
      downloads.complete(queued.item.externalId, 'cancelled')
    }
  }
}

function logIngestTiming(
  item: PendingBattleItem,
  timing: BattleLoadTiming,
  committedAtMs: number,
  sqliteQueueMs: number,
  sqliteMs: number,
  sqliteTransactionMs: number,
  sqliteCheckpointMs: number,
): void {
  const discoveredAtMs = item.firstSeenAt * 1000
  const replay = timing.replay
  const worker = timing.worker
  const phases = timing.parseProfile
  console.log(
    `[ingest:timing] бой ${item.externalId}: ` +
      `discovered→cache ${formatMs(timing.replayReadyAtMs - discoveredAtMs)}, ` +
      `replay ${formatMs(replay.totalMs)} ` +
      `(${replay.cacheHits}/${replay.requestedParts} cache, ${formatMiB(replay.bytes)}, ` +
      `${replay.retries} retry), ` +
      `cache→parsed ${formatMs(timing.workerFinishedAtMs - timing.replayReadyAtMs)} ` +
      `(input ${formatMs(timing.inputPrepareMs)}, queue ${formatMs(worker?.queueMs ?? 0)}, ` +
      `exec ${formatMs(worker?.executionMs ?? timing.workerWallMs)}; ` +
      `header/results ${formatMs(phases.headerResultsMs)}, ECS ${formatMs(phases.ecsHashesMs)}, ` +
      `events ${formatMs(phases.eventsMs)}, normalize ${formatMs(phases.normalizeMs)}, ` +
      `transform+gzip ${formatMs(phases.transformAndGzipMs)}), ` +
      `SQLite ${formatMs(sqliteMs)} (queue ${formatMs(sqliteQueueMs)}, ` +
      `write ${formatMs(sqliteTransactionMs)}, checkpoint ${formatMs(sqliteCheckpointMs)}), ` +
      `discovered→commit ${formatMs(committedAtMs - discoveredAtMs)}`,
  )
}

function logReplayFailureTiming(item: PendingBattleItem, error: ReplayPartsFetchError): void {
  const timing = error.timing
  console.warn(
    `[ingest:timing] бой ${item.externalId}: replay ${timing.outcome} за ${formatMs(timing.totalMs)}, ` +
      `${timing.completedParts}/${timing.requestedParts} частей, ` +
      `${timing.retries} retry, ${timing.httpErrors} HTTP errors, ${formatMiB(timing.bytes)}`,
  )
}

function formatMs(value: number): string {
  if (!Number.isFinite(value)) return '?'
  const duration = Math.max(0, value)
  if (duration >= 10_000) return `${(duration / 1000).toFixed(1)} с`
  return `${duration.toFixed(1)} мс`
}

function formatMiB(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} МиБ`
}

export function getIngestTelemetrySnapshot(): IngestTelemetrySnapshot & {
  replayProcessByteBudget: ReturnType<typeof replayProcessByteBudgetSnapshot>
  replayFetchAdmission: ReturnType<typeof replayFetchAdmissionSnapshot>
  admission: IngestAdmissionSnapshot | null
} {
  return {
    ...ingestTelemetry.snapshot(),
    replayProcessByteBudget: replayProcessByteBudgetSnapshot(),
    replayFetchAdmission: replayFetchAdmissionSnapshot(),
    admission: admission?.snapshot() ?? null,
  }
}

function logIngestTelemetry(force = false): void {
  const now = Date.now()
  if (!force && now - lastTelemetryLogAtMs < TELEMETRY_LOG_MS) return
  const snapshot = ingestTelemetry.snapshot(now)
  const byteBudget = replayProcessByteBudgetSnapshot()
  const fetchAdmission = replayFetchAdmissionSnapshot()
  const tunnelCounts = fetchAdmission.tunnelRequestsStarted
  const window = activeWindow?.downloads.snapshot()
  const admissionSnapshot = admission?.snapshot()
  const oldest = snapshot.backlog.oldestAgeMs ?? snapshot.backlog.oldestAgeLowerBoundMs
  const lowerBound = snapshot.backlog.oldestAgeMs === null ? '≥' : ''
  console.log(
    `[ingest:metrics] ${snapshot.battlesPerMinute} battles/min, ` +
      `pending ${snapshot.backlog.pendingCount ?? '?'}, ` +
      `selected ${snapshot.backlog.selectedCount}/${snapshot.backlog.selectionLimit}, ` +
      `oldest ${lowerBound}${formatMs(oldest)}, ` +
      `active download/parse/persist ` +
      `${snapshot.stages.download.currentActive}/${snapshot.stages.parse.currentActive}/` +
      `${snapshot.stages.persist.currentActive}, ` +
      `persist queue ${snapshot.stages.persist.currentQueued}, ` +
      `memory ${(byteBudget.usedBytes / 1024 / 1024).toFixed(0)}/` +
      `${(byteBudget.limitBytes / 1024 / 1024).toFixed(0)} MiB ` +
      `(wait ${byteBudget.queuedCount}), ` +
      `replay ${formatMiB(snapshot.replay.bytes)}, retry ${snapshot.replay.retries}, ` +
      `CDN attempts ${fetchAdmission.requestsStarted}` +
      (tunnelCounts.length ? ` (tunnels ${tunnelCounts.join('/')})` : '') + `, ` +
    (tunnelCounts.length
      ? `route failures ${fetchAdmission.routeTransportFailures.join('/')}, route fallbacks ${fetchAdmission.routeFallbacks}, `
        + `route 429 ${fetchAdmission.routeRateLimits.join('/')}, `
      : '') +
    `redirect hints ${fetchAdmission.redirectHintsUsed}/${fetchAdmission.redirectHintFallbacks} fallback, ` +
      `429 ${fetchAdmission.rateLimitEvents}, ` +
      `5xx ${snapshot.replay.status.server5xx}, ` +
      `CDN interval ${formatMs(fetchAdmission.currentIntervalMs)}, cooldown ${formatMs(fetchAdmission.cooldownRemainingMs)}, ` +
      `TTFB p95 ${formatMs(snapshot.replay.ttfbMs.p95Ms ?? 0)}, ` +
      (window ? `window ${window.buffered} buffered/${window.downloading} downloading/${window.claimed} claimed, ` : '') +
      `admission ${admissionSnapshot?.currentConcurrency ?? ingestConcurrency}/` +
      `${admissionSnapshot?.maxConcurrency ?? ingestConcurrency} ` +
      `(${admissionSnapshot?.reason ?? 'disabled'})`,
  )
  lastTelemetryLogAtMs = now
}

function selectRollingBattles(limit: number, excluded: ReadonlySet<string>, retained: number): PendingBattleItem[] {
  try {
    const now = Date.now()
    const nowSec = Math.floor(now / 1_000)
    const stats = getIngestStats(nowSec)
    const archiveCapacity = limit + retained - stats.pending
    let pendingCount = stats.pending
    if (archiveCapacity > 0) {
      // A main-thread archive transaction must not wait for our worker's write lock.
      if (sqliteCommitActive && activeWindow) activeWindow.refillAfterCommit = true
      else pendingCount += queueGroundTrackRepairs(archiveCapacity)
    }
    if (pendingCount === 0) {
      ingestTelemetry.recordSelection([], limit, now, { pendingCount })
      return []
    }
    const skip = excluded.size + partWaitList.waitingCount(now)
    const lookup = (count: number, order: PendingBattleOrder): PendingBattleItem[] => (
      getPendingBattleItems(INGEST_MAX_ATTEMPTS, count + skip, order, nowSec)
        .filter((item) => !excluded.has(item.externalId) && !partWaitList.isWaiting(item.externalId, now))
    )
    const liveLimit = limit - Math.max(1, Math.floor(limit / 8))
    const live = lookup(liveLimit, 'newest')
      .filter((item) => replayFetchPriority(item, now) === 'live')
      .slice(0, liveLimit)
    const liveIds = new Set(live.map((item) => item.externalId))
    const pending = [
      ...live,
      ...lookup(limit, 'oldest').filter((item) => !liveIds.has(item.externalId)).slice(0, limit - live.length),
    ]
    ingestTelemetry.recordSelection(pending.map((item) => item.firstSeenAt), limit, Date.now(), { pendingCount })
    return pending
  } catch (error) {
    console.warn(`[ingest] Could not refill the download window: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}

function observeIngestPressure(): void {
  const snapshot = ingestTelemetry.snapshot()
  const processBudget = replayProcessByteBudgetSnapshot()
  const fetchAdmission = replayFetchAdmissionSnapshot()
  const downloadStarved = activeWindow === null || (
    activeWindow.downloads.hasDownloadDemand
    && replayFetchSlotIdle(2 * TICK_MS)
    && !activeWindow.ready.backpressured
    && snapshot.stages.persist.currentQueued === 0
    && processBudget.queuedCount === 0
    && processBudget.usedBytes < processBudget.limitBytes * 0.9
  )
  admission?.observeReplay({
    retries: snapshot.replay.retries,
    rateLimited429: fetchAdmission.rateLimitEvents,
    sustainedRateLimit: fetchAdmission.sustainedRateLimit,
    server5xx: snapshot.replay.status.server5xx,
    processBudgetWaitMs: processBudget.waitMs.total,
    processBudgetQueuedCount: processBudget.queuedCount,
    processBudgetUsedBytes: processBudget.usedBytes,
    processBudgetLimitBytes: processBudget.limitBytes,
  }, Date.now(), downloadStarved)
}

export function startIngestWorker(
  concurrency = 1,
  dbPath = './data/wtbot.db',
  adaptiveAdmissionEnabled = false,
): void {
  if (ingestDbPath !== null) return
  stopping = false
  ingestConcurrency = Number.isFinite(concurrency)
    ? Math.min(MAX_INGEST_CONCURRENCY, Math.max(1, Math.floor(concurrency)))
    : 1
  admission = new IngestAdmissionController(
    ingestConcurrency,
    adaptiveAdmissionEnabled,
    Date.now(),
    STAGED_INITIAL_DOWNLOADERS,
  )
  ingestDbPath = path.resolve(dbPath)
  lastTelemetryLogAtMs = 0
  unsubscribeLifecycle?.()
  unsubscribeLifecycle = subscribeBattleLifecycle((event) => {
    if (event.kind !== 'discovered') return
    try {
      const now = Date.now()
      const candidates = getPendingBattleDiscoveries(
        event.sessionIds,
        Math.floor((now - LIVE_REPLAY_MAX_AGE_MS) / 1_000),
        Math.floor(now / 1_000),
      ).filter((item) => (
        replayFetchPriority(item, now) === 'live' && !partWaitList.isWaiting(item.externalId, now)
      ))
      if (candidates.length === 0) return
      activeWindow?.downloads.prioritize(candidates)
    } finally {
      wakeIngestWorker()
    }
  })
  const s = getIngestStats()
  console.log(
    `[ingest] started with ${s.ingested} ingested and ${s.pending} pending battles, ` +
      `concurrency ${admission.concurrency()}/${ingestConcurrency}`,
  )
  scheduleTick()
  timer = setInterval(() => {
    if (!activeWindow) {
      scheduleTick()
      return
    }
    observeIngestPressure()
    logIngestTelemetry()
    activeWindow.downloads.wake()
  }, TICK_MS)
  timer.unref()
}

export function wakeIngestWorker(): void {
  if (stopping || ingestDbPath === null) return
  if (activeWindow) {
    activeWindow.downloads.refresh()
    return
  }
  scheduleTick()
}

function scheduleTick(): void {
  if (activeTick || stopping) return
  const controller = new AbortController()
  currentAbort = controller
  activeTick = ingestRollingWindow(controller).catch((error: unknown) => {
    console.error(`[ingest] download window failed: ${error instanceof Error ? error.message : String(error)}`)
  }).finally(() => {
    if (currentAbort === controller) currentAbort = null
    activeTick = null
  })
}

export async function stopIngestWorker(): Promise<void> {
  stopping = true
  unsubscribeLifecycle?.()
  unsubscribeLifecycle = null
  currentAbort?.abort()
  if (timer) clearInterval(timer)
  timer = null
  await activeTick
  if (ingestDbPath) {
    try {
      const checkpoint = await runWorkerTask(
        {
          kind: 'checkpoint-ingest-database',
          input: { dbPath: ingestDbPath },
        },
        {
          priority: 'normal',
          timeoutMs: 30_000,
        },
      )
      console.log(`[ingest] shutdown WAL checkpoint ${formatMs(checkpoint.checkpointMs)}`)
    } catch (error) {
      console.warn(
        `[ingest] Shutdown WAL checkpoint failed: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  if (ingestTelemetry.snapshot().discoveredToTerminalMs.count > 0) logIngestTelemetry(true)
  ingestDbPath = null
}
