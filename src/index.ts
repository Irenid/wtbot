import { config, requireDiscordToken } from './config.js'
import path from 'node:path'
import {
  closeDb,
  DB_BACKGROUND_WARMUP_SQL,
  getPlayerIdentityByWtUserId,
  initDb,
} from './db/index.js'
import { startBot, stopBotWork } from './bot/index.js'
import { getLinkedDiscordPlayer, getLinkedPlayerByReportAlias } from './bot/discord-player-link.js'
import type { ScoutStatSharkSource } from './scout/report.js'
import { startVoiceTracker } from './bot/voice-tracker.js'
import { requestPlayerBoardRefresh, startPlayerBoardPublisher } from './bot/player-board.js'
import { buildServer } from './web/index.js'
import { DASHBOARD_PATH } from './web/routes/pages.js'
import type { RuntimeStats } from './web/types.js'
import { startParserBackground, stopParserBackground } from './parsers/background.js'
import { runParserNow } from './parsers/index.js'
import { ParserServiceClient } from './parsers/service-client.js'
import { requestFullClanCrawl, requestSquadronLeaderboardRefresh } from './parsers/sources/wt-clans.js'
import { isCharServiceConfigured, setCharReadService } from './parsers/sources/wt-char-service.js'
import { setWtPlayerService } from './parsers/sources/wt-player.js'
import { setClanRatingsService, setClanTagLookup } from './wrpl/clan-info.js'
import { getIngestRuntime } from './wrpl/ingest-runtime.js'
import { setReplayPartService } from './wrpl/replay-cache.js'
import { BOT_REPLAY_BUDGET_CAP_MB, configureReplayRuntime } from './wrpl/replay-runtime.js'
import { ensureUpdatedVehicleDict, startVehicleDictRefresh } from './wrpl/vehicles.js'
import { requestSquadronSetup, type SetupAccountRefresh } from './platoons/setup-data.js'
import {
  reviseSetupDecision, setupDecisionReceipt, setupDecisionReport, startSetupDecisionLinker, stopSetupDecisionLinker, writeSetupDecision,
} from './platoons/setup-decision-service.js'
import { closeWorkerPool, runWorkerTask, workerPoolSnapshot } from './workers/pool.js'
import {
  OFFICIAL_PROFILE_PARSER_VERSION,
  OFFICIAL_PROFILE_SOURCE,
} from './player-stats/normalizer.js'
import { OfficialProfileProvider } from './player-stats/providers/official-profile.js'
import {
  CHAR_USERSTAT_PARSER_VERSION,
  CHAR_USERSTAT_SOURCE,
  CharProfileProvider,
} from './player-stats/providers/char-profile.js'
import { fetchAndStoreCharHangar } from './player-stats/char-hangar.js'
import {
  COMPANION_PROFILE_PARSER_VERSION,
  COMPANION_PROFILE_SOURCE,
  CompanionProfileProvider,
} from './player-stats/providers/companion-profile.js'
import { StatSharkProvider } from './player-stats/providers/statshark.js'
import {
  STATSHARK_PARSER_VERSION,
  STATSHARK_SOURCE,
} from './player-stats/statshark-normalizer.js'
import { PlayerStatsService } from './player-stats/service.js'
import { PlayerStatsCoordinator, resolveKnownPlayer } from './player-stats/comparison.js'
import { defaultWtUserIdLookupSteps, WtUserIdResolver } from './player-stats/id-lookup.js'
import { closeWtBrowser } from './parsers/sources/wt-browser.js'
import {
  acquireRecoverableFileLock,
  FileLockTimeoutError,
  type OwnedFileLock,
} from './recoverable-file-lock.js'

// Точка входа: main thread владеет Discord, Fastify и SQLite; тяжёлые
// WRPL/zlib/Resvg-задачи уходят в ограниченный пул worker_threads.

let app: ReturnType<typeof buildServer> | null = null
let client: Awaited<ReturnType<typeof startBot>> | null = null
let voiceTracker: ReturnType<typeof startVoiceTracker> | null = null
let playerStats: PlayerStatsCoordinator | null = null
let playerIdLookup: WtUserIdResolver | null = null
let shuttingDown = false
let stopVehicleDictRefresh: (() => void) | undefined
let requestedExitCode = 0
let eventLoopCurrentLagMs = 0
let eventLoopMaxLagMs = 0
let previousCpuUsage = process.cpuUsage()
let previousCpuSampleAt = performance.now()
let instanceLock: OwnedFileLock | null = null
const PRODUCER_DRAIN_MS = 10_000

// Без Discord-токена основной процесс бесполезен: проверяем до lock, SQLite и сети.
requireDiscordToken()
const parserService = config.parserSocket ? new ParserServiceClient(config.parserSocket) : null
const stopWatchingReplayTunnels = configureReplayRuntime(parserService === null)
if (parserService) {
  setWtPlayerService(parserService)
  setCharReadService(parserService)
  setClanRatingsService((tags, opts) => parserService.fetchRatings(tags, opts ?? {}))
  setReplayPartService(parserService)
}

try {
  instanceLock = await acquireRecoverableFileLock({
    lockFile: `${path.resolve(config.dbPath)}.process.lock`,
    timeoutMs: 350,
    staleMs: 2_000,
    retryMinMs: 25,
    retryMaxMs: 50,
    onRecovered: (_lockFile, owner) => {
      console.warn(`[core] Восстановлен stale process lock${owner ? ` PID ${owner.pid}` : ''}`)
    },
  })
} catch (error) {
  if (error instanceof FileLockTimeoutError) {
    console.error('[core] Другой экземпляр wtbot уже запущен для этой SQLite; повторный старт отменён')
    process.exit(1)
  }
  // Ошибка файловой системы (права, диск) — не выдавать её за второй экземпляр.
  console.error('[core] Не удалось захватить process lock SQLite:', error)
  process.exit(1)
}

process.once('SIGINT', () => requestShutdown('SIGINT'))
process.once('SIGTERM', () => requestShutdown('SIGTERM'))
process.on('unhandledRejection', (reason: unknown) => {
  console.error('[core] необработанный rejection, запускаю аварийный shutdown:', reason)
  requestShutdown('unhandledRejection', 1)
})
process.on('uncaughtException', (error: unknown) => {
  console.error('[core] необработанное исключение, запускаю аварийный shutdown:', error)
  requestShutdown('uncaughtException', 1)
})

// Сторожок event loop: длинная синхронная работа в main thread замораживает
// и Discord, и веб. Порог 500 мс — предупреждение с длительностью, чтобы
// виновник был виден в консоли, а не выглядел как «бот завис».
{
  const WATCHDOG_INTERVAL_MS = 250
  let lastTick = process.hrtime.bigint()
  const watchdog = setInterval(() => {
    const now = process.hrtime.bigint()
    const drift = Math.max(0, Number(now - lastTick) / 1e6 - WATCHDOG_INTERVAL_MS)
    lastTick = now
    eventLoopCurrentLagMs = drift
    eventLoopMaxLagMs = Math.max(eventLoopMaxLagMs, drift)
    if (drift > 500) {
      console.warn(`[watchdog] event loop был заблокирован ~${Math.round(drift)} мс — синхронная работа в main thread`)
    }
  }, WATCHDOG_INTERVAL_MS)
  watchdog.unref()
}

// 1. База данных
initDb(config.dbPath, { allowCreate: config.allowNewDb })
console.log(`[db] SQLite: ${config.dbPath}`)
console.log('[db] Прогрев страниц отложен до открытия Discord и web')
const officialPlayerStatsService = config.playerStatsEnabled
  ? new PlayerStatsService({
      provider: new OfficialProfileProvider(),
      parserVersion: OFFICIAL_PROFILE_PARSER_VERSION,
    })
  : null
function refreshOfficialNickname(identityId: number): void {
  const service = officialPlayerStatsService
  if (service === null || shuttingDown) return
  // An in-flight check gets the first chance to use the new nickname.
  void Promise.resolve(service.pending(identityId)).catch(() => undefined).then(() => {
    if (!shuttingDown) service.request(identityId)
  }).catch((error: unknown) => console.warn('[player-stats] official nickname refresh unavailable:', error))
}

// Browser-free CHAR userstat provider runs when WT_CHAR_SESSION_FILE (or parser socket) is active.
const charUserstatPlayerStatsService = config.charPlayerStatsEnabled && isCharServiceConfigured()
  ? new PlayerStatsService({
      provider: new CharProfileProvider(),
      parserVersion: CHAR_USERSTAT_PARSER_VERSION,
      onNicknameChanged: refreshOfficialNickname,
    })
  : null
// Gaijin's companion API answers a profile only to a logged-in session.
const companionCookieSet = config.companionCookie.trim() !== ''
const companionProfilePlayerStatsService = config.companionProfilePlayerStatsEnabled && companionCookieSet
  ? new PlayerStatsService({
      provider: new CompanionProfileProvider(),
      parserVersion: COMPANION_PROFILE_PARSER_VERSION,
      onNicknameChanged: refreshOfficialNickname,
    })
  : null
const statSharkPlayerStatsService = config.statSharkPlayerStatsEnabled
  ? new PlayerStatsService({
      provider: new StatSharkProvider(),
      parserVersion: STATSHARK_PARSER_VERSION,
      onNicknameChanged: refreshOfficialNickname,
    })
  : null
// Precedence: CHAR userstat (browser-free) when configured, Gaijin's companion next,
// warthunder.com profile, then StatShark fallback.
const playerStatsServices = [
  charUserstatPlayerStatsService,
  companionProfilePlayerStatsService,
  officialPlayerStatsService,
  statSharkPlayerStatsService,
].filter((service): service is PlayerStatsService => service !== null)

const refreshSetupSources: SetupAccountRefresh = (userIds, missingRosterNicks, onUpdated) => {
  if (shuttingDown || playerStatsServices.length === 0) return
  const refreshAccount = (userId: string) => {
    try {
      let identity = getPlayerIdentityByWtUserId(userId)
      if (identity === null) {
        const resolved = resolveKnownPlayer(userId)
        if (resolved.status !== 'ok' || resolved.identity.wtUserId !== userId) return
        identity = resolved.identity
      }
      for (const service of playerStatsServices) {
        const pending = service.queueSetupRefresh(identity)
        if (pending === null || onUpdated === undefined) continue
        void pending.then((updated) => {
          if (updated && !shuttingDown) onUpdated()
        }).catch((error: unknown) => console.warn('[player-stats] account refresh failed:', error))
      }
      if (charUserstatPlayerStatsService !== null) {
        void fetchAndStoreCharHangar(userId).catch((error: unknown) => {
          console.warn('[player-stats] hangar snapshot unavailable:', error)
        })
      }
    } catch (error) {
      console.warn('[player-stats] account refresh unavailable:', error)
    }
  }
  for (const userId of userIds) refreshAccount(userId)
  if (playerIdLookup === null) return
  for (const nick of missingRosterNicks) {
    void playerIdLookup.resolve(nick).then((result) => {
      if (shuttingDown || result.status !== 'found') return
      refreshAccount(result.wtUserId)
      onUpdated?.(nick)
    }).catch((error: unknown) => console.warn('[player-stats] account lookup unavailable:', error))
  }
}

const linkedDiscordIds = [...config.discordPlayerLinks.keys()]
let nextLinkedAccount = 0

/** Check a rotating batch on the publisher's minute tick, including while their owners are offline. */
function refreshLinkedAccounts(): void {
  if (shuttingDown || linkedDiscordIds.length === 0) return
  const batch = linkedDiscordIds.slice(nextLinkedAccount, nextLinkedAccount + 8)
  nextLinkedAccount = (nextLinkedAccount + batch.length) % linkedDiscordIds.length
  const userIds: string[] = []
  for (const discordId of batch) {
    try {
      const link = getLinkedDiscordPlayer(discordId)
      if (link !== undefined) userIds.push(link.wtUserId)
    } catch (error) {
      console.warn('[player-stats] linked account unavailable:', error)
    }
  }
  refreshSetupSources([...new Set(userIds)], [])
}
// /scout pictures queue per-vehicle refreshes for the enemies they read: CHAR userstat when
// configured (browser-free), otherwise StatShark. One at a time, 24 h TTL.
const scoutAccountService = charUserstatPlayerStatsService ?? statSharkPlayerStatsService
const scoutStatShark: ScoutStatSharkSource | null = scoutAccountService === null
  ? null
  : {
      refresh(userId) {
        const resolution = resolveKnownPlayer(userId)
        if (resolution.status !== 'ok') return null
        return scoutAccountService.queueScoutRefresh(resolution.identity)
      },
    }
const playerStatsCoordinator = new PlayerStatsCoordinator({
  externalServices: playerStatsServices,
  externalSource: playerStatsServices[0]?.source ?? OFFICIAL_PROFILE_SOURCE,
})
playerStats = playerStatsCoordinator
const charState = charUserstatPlayerStatsService !== null
  ? 'on (lazy, primary)'
  : !config.charPlayerStatsEnabled
    ? 'off'
    : 'off: WT_CHAR_SESSION_FILE is empty'
console.log(`[player-stats] ${CHAR_USERSTAT_SOURCE}: ${charState}`)
const companionState = companionProfilePlayerStatsService !== null
  ? 'on (lazy, primary)'
  : !config.companionProfilePlayerStatsEnabled
    ? 'off'
    : 'off: WT_COMPANION_COOKIE is empty'
console.log(`[player-stats] ${COMPANION_PROFILE_SOURCE}: ${companionState}`)
console.log(`[player-stats] warthunder.com profile: ${officialPlayerStatsService === null ? 'off' : 'on (lazy)'}`)
console.log(`[player-stats] ${STATSHARK_SOURCE}: ${statSharkPlayerStatsService === null ? 'off' : 'on (lazy, fallback)'}`)
if (playerStatsServices.length > 0 && config.playerIdLookupEnabled) {
  const withReplayApi = config.wtCookie.trim() !== ''
  const steps = defaultWtUserIdLookupSteps(withReplayApi, statSharkPlayerStatsService !== null, isCharServiceConfigured())
  playerIdLookup = new WtUserIdResolver({ steps })
  console.log(`[player-id] WT user id lookup: ${steps.map((step) => step.source).join(', ')}`)
} else {
  console.log('[player-id] WT user id lookup: off')
}
console.log(
  `[workers] CPU pool (${config.workerResources.explicitWorkerThreads ? 'ручной' : 'авто'}): ` +
    `${config.workerThreads}/${config.workerResources.availableCpus} потоков` +
    ` · резерв CPU ${config.workerResources.reservedCpus}` +
    ` · резерв интерактива ${config.workerResources.backgroundReserveSlots}` +
    ` · резерв RAM ${config.workerResources.reservedMemoryMb} МБ` +
    ` · ingest ×${config.workerResources.ingestConcurrency}`,
)

function getRuntimeStats(): RuntimeStats {
  const sampledAt = performance.now()
  const cpuDelta = process.cpuUsage(previousCpuUsage)
  const elapsedMs = Math.max(1, sampledAt - previousCpuSampleAt)
  previousCpuUsage = process.cpuUsage()
  previousCpuSampleAt = sampledAt

  const memory = process.memoryUsage()
  const workers = workerPoolSnapshot()
  const ingest = parserService
    ? parserService.status()?.ingest ?? { ...getIngestRuntime(), enabled: false }
    : getIngestRuntime()
  const plan = config.workerResources
  const cumulative = workers.cumulative

  return {
    process: {
      pid: process.pid,
      node: process.version,
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      externalBytes: memory.external,
      arrayBuffersBytes: memory.arrayBuffers,
      cpuPercent: (cpuDelta.user + cpuDelta.system) / (elapsedMs * 1_000) * 100,
    },
    eventLoop: {
      currentLagMs: eventLoopCurrentLagMs,
      maxLagMs: eventLoopMaxLagMs,
    },
    resources: {
      availableCpus: plan.availableCpus,
      totalMemoryMb: plan.totalMemoryMb,
      freeMemoryMb: plan.freeMemoryMb,
      reservedMemoryMb: plan.reservedMemoryMb,
      workerThreads: plan.workerThreads,
      backgroundReserveSlots: plan.backgroundReserveSlots,
      ingestConcurrency: plan.ingestConcurrency,
      replayProcessByteBudgetMb: parserService
        ? Math.min(plan.replayProcessByteBudgetMb, BOT_REPLAY_BUDGET_CAP_MB)
        : plan.replayProcessByteBudgetMb,
    },
    workers: {
      configured: workers.configuredWorkers,
      reserve: workers.backgroundReserveSlots,
      live: workers.workers.live,
      ready: workers.workers.ready,
      starting: workers.workers.starting,
      busy: workers.workers.busy,
      queued: workers.current.queued,
      running: workers.current.running,
      queuedBytes: workers.current.queuedInputTransferBytes,
      runningBytes: workers.current.runningInputTransferBytes,
      maxQueued: workers.highWater.queued,
      maxRunning: workers.highWater.running,
      submitted: cumulative.submitted,
      completed: cumulative.completed,
      succeeded: cumulative.succeeded,
      failed: cumulative.failed,
      rejected: cumulative.rejected,
      queueMsAvg: cumulative.completed > 0 ? cumulative.queueMsTotal / cumulative.completed : null,
      queueMsMax: cumulative.queueMsMax,
      executionMsAvg: cumulative.executionSamples > 0
        ? cumulative.executionMsTotal / cumulative.executionSamples
        : null,
      executionMsMax: cumulative.executionMsMax,
      workloads: workers.workloads.map((workload) => ({
        kind: workload.kind,
        priority: workload.priority,
        queued: workload.queued,
        running: workload.running,
        completed: workload.completed,
        failed: workload.failed,
        rejected: workload.rejected,
        queueMsMax: workload.queueMsMax,
        executionMsMax: workload.executionMsMax,
      })),
    },
    ingest,
    playerStats: playerStatsServices.map((service) => ({
      source: service.source,
      ...service.getMetrics(),
    })),
  }
}

/**
 * Этапы запуска с ожиданием сети. Сигнал может прийти во время любого await:
 * тогда shutdown уже идёт, и следующие этапы не стартуют — иначе парсеры,
 * ingest и трекеры начали бы писать в закрывающиеся SQLite и worker pool.
 */
async function startServices(): Promise<void> {
  // 2. Discord-бот (+трекер голосовых каналов — пишет присутствие в БД)
  const startedClient = await startBot({ scoutStatShark, refreshSetupSources })
  if (shuttingDown) {
    // shutdown мог уже пройти шаг закрытия Discord: этот клиент закрываем сами.
    await startedClient.destroy()
    return
  }
  client = startedClient
  // Табло запускается до первого voice-снимка: callback трекера сразу
  // перерисует его после синхронизации voice_presence.
  startPlayerBoardPublisher(startedClient, {
    playerStats: playerStatsCoordinator,
    playerIdLookup,
    refreshLinkedAccounts,
  })
  const startedVoiceTracker = startVoiceTracker(startedClient, {
    onPresenceChange: requestPlayerBoardRefresh,
  })
  voiceTracker = startedVoiceTracker

  // 3. Веб-дашборд
  app = buildServer(
    {
      getBotStatus: () => ({
        online: startedClient.isReady(),
        tag: startedClient.user?.tag ?? null,
        guilds: startedClient.guilds.cache.size,
        uptimeSec: Math.floor(process.uptime()),
      }),
      getRuntimeStats,
      requestSquadronLeaderboardRefresh: parserService
        ? (core) => parserService.refreshLeaderboard(core)
        : requestSquadronLeaderboardRefresh,
      ...(parserService ? { getParserServiceStatus: () => parserService.status() } : {}),
      requestSquadronSetup: (request, now, observation) => {
        if (!shuttingDown) void ensureUpdatedVehicleDict('background').catch((error: unknown) => {
          console.warn('[platoons] vehicle dictionary unavailable:', error)
        })
        return requestSquadronSetup(request, now, 'interactive', refreshSetupSources, observation)
      },
      setupDecisions: { record: writeSetupDecision, receipt: setupDecisionReceipt, report: setupDecisionReport, revise: reviseSetupDecision },
      refreshVoice: () => startedVoiceTracker.refresh(),
      playerStats: playerStatsCoordinator,
      playerIdLookup,
      discoverPlayer: async (nick) => {
        const linked = getLinkedPlayerByReportAlias(nick)
        if (linked !== undefined) return { status: 'found', wtUserId: linked.wtUserId }
        return playerIdLookup?.discover(nick) ?? { status: 'error', error: 'WT user id lookup is disabled' }
      },
    },
    undefined,
    { host: config.webHost, token: config.webToken, trustProxy: config.webTrustProxy },
  )
  await app.listen({ port: config.port, host: config.webHost })
  if (shuttingDown) return
  stopVehicleDictRefresh = startVehicleDictRefresh()
  startSetupDecisionLinker()
  console.log(`[web] Site: http://${config.webHost}:${config.port}, bot statistics: ${DASHBOARD_PATH}`)
  void runWorkerTask(
    {
      kind: 'warm-sqlite',
      input: { dbPath: config.dbPath, statements: [...DB_BACKGROUND_WARMUP_SQL] },
    },
    { priority: 'background', timeoutMs: 180_000 },
  ).then((result) => {
    console.log(`[db] Фоновый прогрев ${result.statements} запросов завершён за ${Math.round(result.elapsedMs)} мс`)
  }).catch((error: unknown) => {
    console.warn(`[db] Фоновый прогрев таблиц не завершён: ${
      error instanceof Error ? error.message : String(error)
    }`)
  })

  if (shuttingDown) return
  if (parserService) {
    setClanTagLookup((tags) => parserService.lookupClanTags(tags))
    parserService.start()
  } else {
    setClanTagLookup((tags) => {
      requestFullClanCrawl(tags)
      return runParserNow('wt-clans')
    })
    startParserBackground()
  }
}

await startServices().catch((error: unknown) => {
  // Раньше ошибка запуска (например, неверный Discord token) роняла процесс
  // без shutdown; теперь SQLite закрывается и process lock освобождается штатно.
  console.error('[core] запуск не удался, останавливаюсь:', error)
  requestShutdown('startup-error', 1)
})

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  requestedExitCode = Math.max(requestedExitCode, exitCode)
  if (shuttingDown) return
  shuttingDown = true
  stopVehicleDictRefresh?.()
  const shutdownStarted = performance.now()
  console.log(`\n[core] Получен ${signal} — останавливаюсь...`)
  stopWatchingReplayTunnels?.()
  parserService?.stop()
  const backgroundStopped = parserService ? Promise.resolve() : stopParserBackground()
  // Все вызовы сначала запрещают новую работу. Общий deadline важен: один
  // voice refresh может последовательно ждать несколько сетевых timeout, а
  // Fastify.close — тот же незавершённый request. После дедлайна process всё
  // равно безопасно закрывает client/pool/DB; кэши публикуются атомарно.
  const producerDrain = Promise.allSettled([
    backgroundStopped,
    stopSetupDecisionLinker(),
    app?.close() ?? Promise.resolve(),
    stopBotWork(PRODUCER_DRAIN_MS),
    voiceTracker?.stop() ?? Promise.resolve(),
    playerStats?.stop() ?? Promise.resolve(),
    playerIdLookup?.stop() ?? Promise.resolve(),
  ])
  let drainTimer: NodeJS.Timeout | undefined
  const drained = await Promise.race([
    producerDrain.then((results) => {
      for (const result of results) {
        if (result.status === 'rejected') console.warn('[core] ошибка остановки producer:', result.reason)
      }
      return true
    }),
    new Promise<boolean>((resolve) => {
      drainTimer = setTimeout(() => resolve(false), PRODUCER_DRAIN_MS)
    }),
  ])
  if (drainTimer) clearTimeout(drainTimer)
  if (!drained) console.warn(`[core] producers не завершились за ${PRODUCER_DRAIN_MS} мс — продолжаю shutdown`)
  console.log(
    `[core:shutdown] producers ${drained ? 'drained' : 'deadline'} за ` +
      `${Math.round(performance.now() - shutdownStarted)} мс`,
  )
  const browserStarted = performance.now()
  await closeWtBrowser()
  console.log(`[core:shutdown] browser закрыт за ${Math.round(performance.now() - browserStarted)} мс`)
  const discordStarted = performance.now()
  if (client) await client.destroy()
  console.log(`[core:shutdown] Discord закрыт за ${Math.round(performance.now() - discordStarted)} мс`)
  const poolStarted = performance.now()
  await closeWorkerPool(10_000)
  console.log(`[core:shutdown] CPU pool закрыт за ${Math.round(performance.now() - poolStarted)} мс`)
  const dbStarted = performance.now()
  closeDb()
  if (instanceLock) {
    await instanceLock.release().catch((error: unknown) => {
      console.warn(`[core] process lock не освобождён: ${error instanceof Error ? error.message : String(error)}`)
    })
    instanceLock = null
  }
  console.log(
    `[core:shutdown] SQLite закрыта за ${Math.round(performance.now() - dbStarted)} мс; ` +
      `весь shutdown ${Math.round(performance.now() - shutdownStarted)} мс`,
  )
  process.exit(requestedExitCode)
}

export function requestShutdown(signal: string, exitCode = 0): void {
  void shutdown(signal, exitCode).catch((error: unknown) => {
    console.error(`[core] shutdown после ${signal} завершился ошибкой:`, error)
    process.exit(1)
  })
}
