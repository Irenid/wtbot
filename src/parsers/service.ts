import { randomUUID } from 'node:crypto'
import { subscribeBattleLifecycle } from '../battle-lifecycle.js'
import { config } from '../config.js'
import { closeDb, initDb } from '../db/index.js'
import { closeWorkerPool } from '../workers/pool.js'
import { fetchRatingsForTags, setClanTagLookup, type ClanRatingsOptions } from '../wrpl/clan-info.js'
import { getIngestRuntime } from '../wrpl/ingest-runtime.js'
import { replayPartExists, type ReplayCdnFetchOptions } from '../wrpl/replay-cache.js'
import { fetchReplayPartsRetained, ReplayPartsFetchError } from '../wrpl/replay-events.js'
import { configureReplayRuntime } from '../wrpl/replay-runtime.js'
import { startParserBackground, stopParserBackground } from './background.js'
import { runParserNow } from './index.js'
import { startParserRpcServer, type ParserRpcReply } from './service-rpc.js'
import { getWtTransportStatus, type ParserServiceStatus } from './service-status.js'
import { closeWtBrowser } from './sources/wt-browser.js'
import { isServiceCharReadAction, readCharService } from './sources/wt-char-service.js'
import { requestFullClanCrawl, requestSquadronLeaderboardRefresh } from './sources/wt-clans.js'
import { collectPlayerItem, fetchPlayerProfileHtml, findReplayAccounts } from './sources/wt-player.js'

const MAX_RECENT_COMMITS = 64
const PRODUCER_DRAIN_MS = 10_000
const instance = randomUUID()
const commits: ParserServiceStatus['commits'] = []
let sequence = 0

function stringInput(value: unknown, max = 256): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    throw new Error('Invalid string in parser service request')
  }
  return value
}

function tagList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 128) throw new Error('Invalid tag list in parser service request')
  return value.map((tag: unknown) => stringInput(tag))
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid parser service request')
  return value as Record<string, unknown>
}

function readStatus(): ParserServiceStatus {
  return { instance, commits, ingest: getIngestRuntime(), wtTransport: getWtTransportStatus() }
}

async function crawlForTags(tags: readonly string[]): Promise<boolean> {
  requestFullClanCrawl(tags)
  return await runParserNow('wt-clans')
}

async function readReplayPart(url: string, options: ReplayCdnFetchOptions): Promise<ParserRpcReply> {
  try {
    const { signal, ...downloadOptions } = options
    const replay = await fetchReplayPartsRetained([url], signal, downloadOptions)
    return { body: replay.parts[0]!, release: replay.release }
  } catch (error) {
    if (error instanceof ReplayPartsFetchError) throw error.originalError
    throw error
  }
}

async function handle(action: string, input: unknown, signal: AbortSignal): Promise<ParserRpcReply> {
  signal.throwIfAborted()
  switch (action) {
    case 'status':
      return { value: readStatus() }
    case 'leaderboard':
      requestSquadronLeaderboardRefresh(stringInput(input))
      return { value: null }
    case 'clan-crawl':
      return { value: await crawlForTags(tagList(input)) }
    case 'player-profile':
      return { value: await fetchPlayerProfileHtml(stringInput(input)) }
    case 'player-accounts':
      return { value: await findReplayAccounts(stringInput(input)) }
    case 'player-item':
      return { value: await collectPlayerItem(stringInput(input)) }
    case 'clan-ratings': {
      const { tags, options } = record(input)
      const { force, cachedOnly, freshAfter } = record(options)
      const request: ClanRatingsOptions = {}
      if (typeof force === 'boolean') request.force = force
      if (typeof cachedOnly === 'boolean') request.cachedOnly = cachedOnly
      if (typeof freshAfter === 'number' && Number.isFinite(freshAfter)) request.freshAfter = freshAfter
      return { value: [...await fetchRatingsForTags(tagList(tags), request)] }
    }
    case 'char-read': {
      const { action: charAction, target } = record(input)
      const actionName = stringInput(charAction, 96)
      if (!isServiceCharReadAction(actionName)) {
        throw new Error('CHAR action is not allowed in parser service')
      }
      const targetValue = target === undefined || target === null ? undefined : stringInput(target, 2_048)
      return { value: await readCharService(actionName, targetValue) }
    }
    case 'replay-part':
    case 'replay-exists': {
      const { url: inputUrl, priority, retryRateLimited } = record(input)
      const url = stringInput(inputUrl, 2_048)
      const options: ReplayCdnFetchOptions = { signal }
      if (priority === 'live' || priority === 'normal' || priority === 'background') options.priority = priority
      if (typeof retryRateLimited === 'boolean') options.retryRateLimited = retryRateLimited
      if (action === 'replay-exists') return { value: await replayPartExists(url, options) }
      return await readReplayPart(url, options)
    }
    default:
      throw new Error('Unknown parser service action')
  }
}

if (!config.parserSocket) throw new Error('WTBOT_PARSER_SOCKET is required for the parser service')

initDb(config.dbPath, { existingSchema: true })
const stopWatchingReplayTunnels = configureReplayRuntime(true)
const unsubscribe = subscribeBattleLifecycle((event) => {
  if (event.kind !== 'committed') return
  commits.push({ sequence: ++sequence, sessionId: event.sessionId })
  if (commits.length > MAX_RECENT_COMMITS) commits.shift()
})
const stopServer = await startParserRpcServer(config.parserSocket, handle)
setClanTagLookup(crawlForTags)

let stopping = false
let exitCode = 0
function requestShutdown(reason: string, error?: unknown): void {
  if (error !== undefined) {
    console.error(`[parsers] ${reason}:`, error)
    exitCode = 1
  }
  if (stopping) return
  stopping = true
  void shutdown(reason).catch((failure: unknown) => {
    console.error('[parsers] Shutdown failed:', failure)
    process.exit(1)
  })
}

async function shutdown(reason: string): Promise<void> {
  console.log(`[parsers] Stopping after ${reason}`)
  stopWatchingReplayTunnels?.()
  const producers = Promise.allSettled([stopServer(), stopParserBackground()])
  let timer: NodeJS.Timeout | undefined
  const drained = await Promise.race([
    producers.then((results) => {
      for (const result of results) if (result.status === 'rejected') console.warn('[parsers] Shutdown:', result.reason)
      return true
    }),
    new Promise<boolean>((resolve) => { timer = setTimeout(resolve, PRODUCER_DRAIN_MS, false) }),
  ])
  clearTimeout(timer)
  if (!drained) console.warn('[parsers] Producers did not drain before the shutdown deadline')
  unsubscribe()
  await closeWtBrowser()
  await closeWorkerPool(10_000)
  closeDb()
  process.exit(exitCode)
}

process.once('SIGINT', () => requestShutdown('SIGINT'))
process.once('SIGTERM', () => requestShutdown('SIGTERM'))
process.on('unhandledRejection', (error: unknown) =>
  requestShutdown('unhandled rejection', error ?? new Error('Unknown rejection')),
)
process.on('uncaughtException', (error) => requestShutdown('uncaught exception', error))
try {
  startParserBackground()
  console.log('[parsers] Background service ready')
} catch (error) {
  requestShutdown('startup failed', error ?? new Error('Unknown startup error'))
}
