import { config } from '../../config.js'
import {
  getBotState, getLastSuccessfulParseAt, getParseHistory, hasItem,
  planReplayRecovery, retryReplayRecovery, setBotState, type ParsedItem,
} from '../../db/index.js'
import { readResponseJson } from '../../http-response.js'
import type { ParseOutput, ParserSource } from '../types.js'
import {
  fetchWtResponse,
  retryAfterWtSessionRefresh,
  WtRequestError,
  WT_USER_AGENT,
} from './wt-request.js'

/**
 * War Thunder squadron battle replays (warthunder.com/en/tournament/replay/).
 *
 * POST /en/api/replay returns pages of recent battles (20 a page),
 * GET /en/api/replay/{sessionId} the links to the replay files (.wrpl).
 *
 * The API answers an anonymous visitor HTTP 200 with an empty list, so it
 * needs a signed-in session: WT_COOKIE seeds the jar (wt-cookies.ts). A
 * sign-in lives 14 days however often it is used (identity_sid rotates in
 * responses, the sign-in does not slide); wt-request.ts renews it through
 * Gaijin (wt-sign-in.ts). When that fails the source fails with the advice in
 * collectFreshReplays, on the dashboard and in /stats.
 */

const LIST_URL = 'https://warthunder.com/en/api/replay'

interface WtPlayer {
  userId: string
  name: string
  fakeName: string
}

export interface WtReplay {
  sessionId: string
  missionName: string
  startTime: number
  endTime: number
  url: string
  gameVersion: string
  gameType: string
  gameMode: string
  statisticGroup: string
  partsCount: number
  players: Record<string, WtPlayer[]>
}

export interface WtListResponse {
  items: WtReplay[]
  count: number
  total_count: number
}

const REPLAY_PAGE_SIZE = 20
/** Allow a larger response than requested while bounding the API schema. */
const MAX_ITEMS_PER_PAGE = 100
const MAX_REPLAY_TEXT_LENGTH = 2_048

function isShortString(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_REPLAY_TEXT_LENGTH
}

/**
 * Минимальная runtime-схема записи Replay API: TypeScript-тип JSON не
 * проверяет. Поля, которые сразу используются (id, время, заголовок, ссылки),
 * должны иметь ожидаемые типы; ссылки и число частей дополнительно проверяет
 * resolveReplayPartUrls при скачивании.
 */
export function isWellFormedReplay(value: unknown): value is WtReplay {
  if (typeof value !== 'object' || value === null) return false
  const replay = value as Record<string, unknown>
  return typeof replay['sessionId'] === 'string'
    && /^\d{1,20}$/.test(replay['sessionId'])
    && typeof replay['startTime'] === 'number'
    && Number.isFinite(replay['startTime'])
    && isShortString(replay['missionName'])
    && isShortString(replay['gameMode'])
    && isShortString(replay['url'])
    && typeof replay['partsCount'] === 'number'
    && (replay['players'] === undefined || (typeof replay['players'] === 'object' && replay['players'] !== null))
}

function assertListResponse(data: WtListResponse, label: string): void {
  if (typeof data !== 'object' || data === null || !Array.isArray(data.items)
    || !Number.isSafeInteger(data.total_count) || data.total_count < data.items.length
    || data.items.length > MAX_ITEMS_PER_PAGE) {
    throw new Error(`${label}: unexpected Replay API response format`)
  }
}

interface WtDetailResponse {
  replay?: WtReplay
  replay_parts?: string[]
}

function baseHeaders(): Record<string, string> {
  return {
    accept: 'application/json, text/plain, */*',
    'user-agent': WT_USER_AGENT,
    referer: 'https://warthunder.com/en/tournament/replay/',
  }
}

async function requireJsonContentType(response: Response, label: string): Promise<void> {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
  if (!contentType.includes('json')) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`${label}: the server returned no JSON (Content-Type: ${contentType || 'missing'})`)
  }
}

interface ReplayTimeRange {
  sinceTs: number
  untilTs: number
}

const REPLAY_RANGE_PADDING_SEC = 60

function replayDateFields(range: ReplayTimeRange | undefined) {
  // Round outwards to the precision of the site's day/month/time controls.
  const from = range && new Date(Math.floor((range.sinceTs - REPLAY_RANGE_PADDING_SEC) / 60) * 60_000)
  const to = range && new Date(Math.ceil((range.untilTs + REPLAY_RANGE_PADDING_SEC) / 60) * 60_000)
  return {
    timeRangeFrom: from?.toISOString() ?? '',
    timeRangeTo: to?.toISOString() ?? '',
    timeRangeFromDay: from?.getUTCDate() ?? 8,
    timeRangeFromMonth: from?.getUTCMonth() ?? 2,
    timeRangeFromTime: from?.toISOString().slice(11, 16) ?? '10:00',
    timeRangeToDay: to?.getUTCDate() ?? 10,
    timeRangeToMonth: to?.getUTCMonth() ?? 5,
    timeRangeToTime: to?.toISOString().slice(11, 16) ?? '14:00',
  }
}

async function fetchPage(page: number, range?: ReplayTimeRange): Promise<WtListResponse> {
  const res = await fetchWtResponse(LIST_URL, {
    method: 'POST',
    headers: { ...baseHeaders(), 'content-type': 'application/json' },
    signal: AbortSignal.timeout(20_000),
    // An unfiltered request uses the site's default disabled date controls.
    body: JSON.stringify({
      gameMode: ['arcade', 'realistic', 'simulation'],
      gameType: 'clanBattle',
      techType: 'all',
      findMissionValue: '',
      findUserValue: '',
      findUserType: 'USERNAME',
      isUserOwnReplays: false,
      rankRange: '',
      ...replayDateFields(range),
      limit: REPLAY_PAGE_SIZE,
      page,
    }),
  }, `replay list, page ${page}`)
  await requireJsonContentType(res, `replay list, page ${page}`)
  return readResponseJson<WtListResponse>(res, 4 * 1024 * 1024, `replay list, page ${page}`)
}

/** The replay's .wrpl file links; null on an error, and the replay is saved without them */
async function fetchParts(sessionId: string): Promise<string[] | null> {
  let res: Response
  try {
    res = await fetchWtResponse(`${LIST_URL}/${sessionId}`, {
      headers: baseHeaders(),
      signal: AbortSignal.timeout(20_000),
    }, `replay details ${sessionId}`)
  } catch (error) {
    if (error instanceof WtRequestError && [401, 403, 429].includes(error.status)) throw error
    return null
  }
  try {
    await requireJsonContentType(res, `replay details ${sessionId}`)
    const detail = await readResponseJson<WtDetailResponse>(res, 2 * 1024 * 1024, 'replay details')
    return detail.replay_parts ?? null
  } catch {
    return null
  }
}

export interface ReplayCollectionDeps {
  hasCookie(): boolean
  fetchPage(page: number, range?: ReplayTimeRange): Promise<WtListResponse>
  fetchParts(sessionId: string): Promise<string[] | null>
  isKnownReplay(sessionId: string): boolean
  retryFirstPage(
    request: () => Promise<WtListResponse>,
    isInvalid: (response: WtListResponse) => boolean,
    label: string,
  ): Promise<WtListResponse>
}

const DEFAULT_COLLECTION_DEPS: ReplayCollectionDeps = {
  hasCookie: () => config.wtCookie !== '',
  fetchPage,
  fetchParts,
  isKnownReplay: (sessionId) => hasItem('wt-replays', sessionId),
  retryFirstPage: retryAfterWtSessionRefresh,
}

export interface CollectOpts {
  /** Предел страниц; без значения листаем до нормальной границы. */
  maxPages?: number | undefined
  /** Resume a recovery scan without repeating the pages already saved. */
  startPage?: number
  /** Include known replays so recovery can refresh failed ingest metadata. */
  includeKnown?: boolean
  /**
   * true — оборвать обход, как только на странице встретился уже известный
   * бой (инкрементальный режим: догоняем от новых к последнему виденному).
   * false — идти дальше, ограничиваясь maxPages/sinceTs (бэкфилл).
   */
  stopAtKnown: boolean
  /** Не собирать бои, начавшиеся раньше этого unix-времени (бэкфилл по дате) */
  sinceTs?: number | undefined
  /** Fixed server-side time window, with local boundary deduplication. */
  timeRange?: ReplayTimeRange | undefined
  /** Return pages already read so a recovery scan can checkpoint past them. */
  keepProgressOnPageFailure?: boolean
  /**
   * Дозапрашивать точные ссылки на .wrpl отдельным запросом на каждый бой.
   * По умолчанию да (инкрементально — заодно подтверждает готовность свежего
   * боя). Для бэкфилла тысяч боёв — false: ссылки строятся из url+partsCount
   * (проверено — совпадают), лишние N запросов не нужны.
   */
  fetchDetails?: boolean | undefined
  /** Отмена обхода при остановке планировщика; проверяется между запросами. */
  signal?: AbortSignal | undefined
}

export interface CollectResult {
  items: ParsedItem[]
  totalOnSite: number
  pagesRead: number
  /** Записи API, отброшенные runtime-схемой. */
  rejected: number
  /** true — упёрлись в maxPages, не встретив границы (известный бой/дата) */
  hitCap: boolean
  /** The provider stopped serving new pages before its advertised total. */
  truncated: boolean
  emptyRange: boolean
  rangeMismatch: boolean
  pageFailure: { page: number; message: string } | null
}

/**
 * Catch-up pages per cycle (20 replays a page): while pages are entirely new
 * the walk goes on to the first stored battle. Requests run one after another
 * through the shared queue, so a long catch-up adds no parallel load.
 */
export const PLANNED_REPLAYS_MAX_PAGES = 50
const RECOVERY_PAGES = 15
const RECOVERY_PAGE_OVERLAP = 2
const RECOVERY_GAP_SEC = 120
const RECOVERY_TIME_OVERLAP_SEC = 3600
const RECOVERY_RECENT_INTERVAL_SEC = 30 * 60
const RECOVERY_FULL_INTERVAL_SEC = 86_400
const REPLAY_RETENTION_SEC = 14 * 86_400
const RECOVERY_RANGE_WIDTH_SEC = 2 * 86_400
const RECOVERY_MIN_RANGE_SEC = 60 * 60
const RECOVERY_RANGE_RETRY_SEC = 60
const RECOVERY_KEY = 'wt-replays:recovery-v1'

type ReplayRecovery = NonNullable<ParseOutput['replayRecovery']>
type RecoveryCursor = Omit<ReplayRecovery, 'retryIds'>
let startupRecoveryPending = true

function readRecoveryCursor(): RecoveryCursor | null {
  const raw = getBotState(RECOVERY_KEY)
  if (raw === null) return null
  const [startedAt, sinceTs, nextPage, lastFullAt = startedAt, rangeEndTs, rangeWidthSec,
    rangeVerificationPage, rangeVerificationRetryAt] = raw.split(':').map(Number)
  if (startedAt === undefined || sinceTs === undefined || nextPage === undefined || lastFullAt === undefined
    || ![startedAt, sinceTs, nextPage, lastFullAt].every(value => Number.isSafeInteger(value) && value >= 0)) return null
  if (rangeEndTs === undefined && rangeWidthSec === undefined) return { startedAt, sinceTs, nextPage, lastFullAt }
  if (rangeEndTs === undefined || rangeWidthSec === undefined || !Number.isSafeInteger(rangeEndTs)
    || !Number.isSafeInteger(rangeWidthSec) || rangeEndTs < sinceTs || rangeEndTs > startedAt
    || rangeWidthSec < RECOVERY_MIN_RANGE_SEC || rangeWidthSec > RECOVERY_RANGE_WIDTH_SEC) return null
  if (rangeVerificationPage !== undefined && (!Number.isSafeInteger(rangeVerificationPage) || rangeVerificationPage < 1)) return null
  if (rangeVerificationRetryAt !== undefined && (rangeVerificationPage === undefined
    || nextPage === 0 || !Number.isSafeInteger(rangeVerificationRetryAt) || rangeVerificationRetryAt < startedAt)) return null
  return {
    startedAt, sinceTs, nextPage, lastFullAt, rangeEndTs, rangeWidthSec,
    ...(rangeVerificationPage === undefined ? {} : { rangeVerificationPage }),
    ...(rangeVerificationRetryAt === undefined ? {} : { rangeVerificationRetryAt }),
  }
}

/** Called after saving the batch. A crash before this point safely rereads it. */
export function commitReplayRecovery(recovery: ReplayRecovery): number {
  const requeued = retryReplayRecovery(recovery.retryIds, recovery.startedAt)
  const fields = [recovery.startedAt, recovery.sinceTs, recovery.nextPage, recovery.lastFullAt]
  if (recovery.rangeEndTs !== undefined && recovery.rangeWidthSec !== undefined) {
    fields.push(recovery.rangeEndTs, recovery.rangeWidthSec)
    if (recovery.rangeVerificationPage !== undefined) {
      fields.push(recovery.rangeVerificationPage)
      if (recovery.rangeVerificationRetryAt !== undefined) fields.push(recovery.rangeVerificationRetryAt)
    }
  }
  setBotState(RECOVERY_KEY, fields.join(':'))
  startupRecoveryPending = false
  return requeued
}

function recoveryCursor(now: number, previous: number | null, failed: boolean, hitCap: boolean): RecoveryCursor | null {
  const saved = readRecoveryCursor()
  if (saved?.rangeVerificationRetryAt !== undefined && now < saved.rangeVerificationRetryAt) return saved
  const oldestAvailable = Math.max(0, now - REPLAY_RETENTION_SEC)
  const active = (saved?.nextPage ?? 0) > 0
  if (saved === null || (startupRecoveryPending && saved.nextPage === 0)
    || (!active && now - saved.lastFullAt >= RECOVERY_FULL_INTERVAL_SEC)) {
    return {
      startedAt: now,
      sinceTs: oldestAvailable,
      nextPage: 1,
      lastFullAt: now,
      ...(saved?.rangeWidthSec === undefined ? {} : { rangeEndTs: now, rangeWidthSec: RECOVERY_RANGE_WIDTH_SEC }),
    }
  }
  const gap = previous !== null && now - previous >= RECOVERY_GAP_SEC
  if (gap || (!active && (failed || hitCap || now - saved.startedAt >= RECOVERY_RECENT_INTERVAL_SEC))) {
    // Keep an unfinished scan's older cutoff when restarting after an outage.
    const cutoff = Math.min(now - RECOVERY_RECENT_INTERVAL_SEC, previous ?? now, saved.startedAt)
      - RECOVERY_TIME_OVERLAP_SEC
    return {
      startedAt: now,
      sinceTs: Math.max(oldestAvailable, active ? Math.min(saved.sinceTs, cutoff) : cutoff),
      nextPage: 1,
      lastFullAt: saved.lastFullAt,
      ...(saved.rangeWidthSec === undefined ? {} : { rangeEndTs: now, rangeWidthSec: RECOVERY_RANGE_WIDTH_SEC }),
    }
  }
  return active ? saved : null
}

/**
 * Pages through the battle list and collects battles the database lacks.
 * While a page is entirely new it goes on (catching up after downtime); the
 * limits are maxPages, the first known battle (incremental mode) and sinceTs.
 */
export async function collectFreshReplays(
  opts: CollectOpts,
  deps: ReplayCollectionDeps = DEFAULT_COLLECTION_DEPS,
): Promise<CollectResult> {
  if (opts.maxPages !== undefined && (!Number.isInteger(opts.maxPages) || opts.maxPages < 1)) {
    throw new RangeError('maxPages must be a positive integer')
  }
  const startPage = opts.startPage ?? 1
  if (!Number.isSafeInteger(startPage) || startPage < 1) throw new RangeError('startPage must be a positive integer')
  if (opts.sinceTs !== undefined && (!Number.isSafeInteger(opts.sinceTs) || opts.sinceTs < 0)) {
    throw new RangeError('sinceTs must be a non-negative Unix time')
  }
  if (!deps.hasCookie()) {
    throw new Error('WT_COOKIE is not set in .env: copy the identity_* cookies from a browser (see .env.example)')
  }

  const range = opts.timeRange
  const fresh = new Map<string, WtReplay>()
  const seenIds = new Set<string>()
  let totalOnSite = 0
  let pagesRead = 0
  let rejected = 0
  let hitCap = true // cleared when the walk stops at a normal boundary, not at the cap
  let truncated = false
  let emptyRange = false
  let rangeMismatch = false
  let pageFailure: CollectResult['pageFailure'] = null
  // Pages depend on each other: each may stop the walk (known, cutoff, cap),
  // and the transport sends requests through the shared queue anyway.
  for (let page = startPage; opts.maxPages === undefined || pagesRead < opts.maxPages; page++) {
    opts.signal?.throwIfAborted()
    let data: WtListResponse
    let wellFormed: WtReplay[]
    try {
      data = page === startPage && !range
        ? await deps.retryFirstPage(
            () => deps.fetchPage(page),
              (response) => response?.total_count === 0 && Array.isArray(response.items) && response.items.length === 0,
            'Replay API returned an empty list',
          )
        : await deps.fetchPage(page, range)
      assertListResponse(data, `replay list, page ${page}`)
      if (data.total_count === 0 && data.items.length === 0) {
        if (range && page === 1) {
          // This also describes a broken date filter or an expired session.
          emptyRange = true
          hitCap = false
          pagesRead++
          break
        }
        throw new Error(
          'API returned an empty list: the WT session expired and renewing it failed; sign in once at '
          + 'https://login.gaijin.net in the bot\'s browser (VNC, README) or update WT_COOKIE in .env',
        )
      }
      wellFormed = data.items.filter(isWellFormedReplay)
      if (range && wellFormed.some(replay => !replayInRange(replay, range))) {
        rangeMismatch = true
        hitCap = false
        pagesRead++
        break
      }
    } catch (error) {
      opts.signal?.throwIfAborted()
      if (!opts.keepProgressOnPageFailure || pagesRead === 0) throw error
      pageFailure = { page, message: error instanceof Error ? error.message : String(error) }
      break
    }

    totalOnSite = data.total_count
    pagesRead++
    let reachedCutoff = false
    let knownOnPage = false
    const beforePage = seenIds.size
    rejected += data.items.length - wellFormed.length
    for (const replay of wellFormed) {
      seenIds.add(replay.sessionId)
      if (opts.sinceTs !== undefined && replay.startTime < opts.sinceTs) {
        reachedCutoff = true
        continue
      }
      const known = (!opts.includeKnown || opts.stopAtKnown) && deps.isKnownReplay(replay.sessionId)
      knownOnPage ||= known
      if (!known || opts.includeKnown) fresh.set(replay.sessionId, replay)
    }

    if (reachedCutoff && !range) { hitCap = false; break }
    // The live poll stops at the newest stored battle. Recovery includes known rows.
    if (opts.stopAtKnown && knownOnPage) { hitCap = false; break }
    const repeatedPage = wellFormed.length > 0 && seenIds.size === beforePage
    const nominalOffset = (page - 1) * REPLAY_PAGE_SIZE
    if (nominalOffset + data.items.length >= totalOnSite || data.items.length < REPLAY_PAGE_SIZE || repeatedPage) {
      const uniqueThroughPage = (startPage - 1) * REPLAY_PAGE_SIZE + seenIds.size
      truncated = repeatedPage || uniqueThroughPage < totalOnSite
      hitCap = truncated
      break
    }
  }

  const items: ParsedItem[] = []
  // Details go through the shared rate-limited transport too: a fan-out would
  // only pile up waiting promises without more throughput.
  for (const replay of fresh.values()) {
    let parts: string[] | null = null
    if (opts.fetchDetails !== false) {
      opts.signal?.throwIfAborted()
      parts = await deps.fetchParts(replay.sessionId)
    }
    items.push({
      externalId: replay.sessionId,
      title: `[${replay.gameMode}] ${replay.missionName.trim()}`,
      // parts === null: replayPartUrls builds the links from url + partsCount
      data: { ...replay, replayParts: parts },
    })
  }

  return { items, totalOnSite, pagesRead, hitCap, rejected, truncated, emptyRange, rangeMismatch, pageFailure }
}

function replayInRange(replay: WtReplay, range: ReplayTimeRange): boolean {
  const from = Math.floor((range.sinceTs - REPLAY_RANGE_PADDING_SEC) / 60) * 60
  const to = Math.ceil((range.untilTs + REPLAY_RANGE_PADDING_SEC) / 60) * 60
  return (replay.startTime >= from && replay.startTime <= to)
    || (replay.endTime >= from && replay.endTime <= to)
}

export async function runReplayPoll(
  signal: AbortSignal,
  deps: ReplayCollectionDeps = DEFAULT_COLLECTION_DEPS,
  publishLiveItems?: (items: ParsedItem[]) => void,
): Promise<ParseOutput> {
  const now = Math.floor(Date.now() / 1000)
  const previous = getLastSuccessfulParseAt('wt-replays')
  const failed = getParseHistory('wt-replays', 1)[0]?.ok === false
  // Exact part URLs are rebuilt from url + partsCount, saving a request per battle.
  const { items, totalOnSite, pagesRead, hitCap, rejected, truncated } = await collectFreshReplays({
    maxPages: PLANNED_REPLAYS_MAX_PAGES,
    stopAtKnown: true,
    signal,
    fetchDetails: false,
  }, deps)

  let summary = `New replays: ${items.length} (on the site: ${totalOnSite})`
  if (pagesRead > 1) summary += ` · pages read: ${pagesRead}`
  if (truncated) summary += ' · Replay API truncated the live list'
  else if (hitCap) summary += ` · reached the ${PLANNED_REPLAYS_MAX_PAGES}-page cap`
  if (rejected > 0) summary += ` · malformed API items dropped: ${rejected}`
  const cursor = recoveryCursor(now, previous, failed, hitCap)
  if (!cursor) return { summary, items }
  const { rangeVerificationPage, rangeVerificationRetryAt, ...rangeCursor } = cursor
  const retryIn = (rangeVerificationRetryAt ?? 0) - Math.floor(Date.now() / 1_000)
  if (retryIn > 0) return { summary: `${summary} · recovery deferred for ${retryIn}s while the date range is unverified`, items }

  signal.throwIfAborted()
  if (items.length > 0) publishLiveItems?.(items)
  const remainingItems = publishLiveItems ? [] : items
  const timeRange = cursor.rangeEndTs === undefined || cursor.rangeWidthSec === undefined ? undefined : {
    sinceTs: Math.max(cursor.sinceTs, cursor.rangeEndTs - cursor.rangeWidthSec),
    untilTs: cursor.rangeEndTs,
  }
  const recoveryOptions = {
    maxPages: RECOVERY_PAGES, keepProgressOnPageFailure: true, stopAtKnown: false, includeKnown: true, fetchDetails: false, signal,
  }
  let recovery: CollectResult
  try {
    recovery = await collectFreshReplays({
      ...recoveryOptions,
      startPage: cursor.nextPage,
      sinceTs: cursor.sinceTs,
      timeRange,
    }, deps)
  } catch (error) {
    signal.throwIfAborted()
    const message = error instanceof Error ? error.message : String(error)
    // Save the live poll and retry this recovery batch on the next run.
    return { summary: `${summary} · recovery deferred (page ${cursor.nextPage}): ${message}`, items: remainingItems,
      replayRecovery: { ...cursor, retryIds: [] } }
  }

  let nextVerificationPage: number | undefined
  let nextVerificationRetryAt: number | undefined
  let verificationSummary = ''
  if (timeRange && (recovery.emptyRange || recovery.rangeMismatch)) {
    const checkPage = rangeVerificationPage ?? 1
    try {
      const verification = await collectFreshReplays({
        ...recoveryOptions,
        startPage: checkPage,
        sinceTs: timeRange.sinceTs,
      }, deps)
      const inRange = verification.items.filter(item => {
        const start = item.data['startTime']
        return typeof start === 'number' && start < timeRange.untilTs
      })
      recovery.items.push(...inRange)
      if (verification.truncated || verification.rejected > 0) {
        nextVerificationPage = checkPage
        nextVerificationRetryAt = Math.floor(Date.now() / 1_000) + RECOVERY_RANGE_RETRY_SEC
        verificationSummary = ', unable to verify the date range from the unfiltered list'
      } else if (verification.pageFailure) {
        nextVerificationPage = verification.pageFailure.page
        verificationSummary = `, unfiltered verification deferred at page ${verification.pageFailure.page}: ${verification.pageFailure.message}`
      } else if (verification.hitCap) {
        nextVerificationPage = checkPage + verification.pagesRead - RECOVERY_PAGE_OVERLAP
        verificationSummary = ', checking the date range against the unfiltered list'
      } else if (inRange.length > 0) {
        verificationSummary = ', recovered missing replays from the unfiltered list'
      }
    } catch (error) {
      signal.throwIfAborted()
      nextVerificationPage = checkPage
      const message = error instanceof Error ? error.message : String(error)
      verificationSummary = `, unfiltered verification deferred at page ${checkPage}: ${message}`
    }
  }
  let next: RecoveryCursor = {
    ...rangeCursor,
    nextPage: recovery.hitCap ? cursor.nextPage + recovery.pagesRead - RECOVERY_PAGE_OVERLAP : 0,
  }
  let suffix = next.nextPage ? '' : ', complete'
  if (recovery.pageFailure) {
    next = { ...rangeCursor, nextPage: recovery.pageFailure.page }
    suffix = `, recovery deferred at page ${recovery.pageFailure.page}: ${recovery.pageFailure.message}`
  } else if (nextVerificationPage !== undefined) {
    next = { ...rangeCursor, rangeVerificationPage: nextVerificationPage,
      ...(nextVerificationRetryAt === undefined ? {} : { rangeVerificationRetryAt: nextVerificationRetryAt }) }
    suffix = verificationSummary
  } else if (recovery.truncated) {
    if (!timeRange) {
      // A provider result cap hides older rows. Restart using stable date slices.
      next = { ...rangeCursor, nextPage: 1, rangeEndTs: cursor.startedAt, rangeWidthSec: RECOVERY_RANGE_WIDTH_SEC }
      suffix = ', API truncated the list, switching to date ranges'
    } else {
      const width = timeRange.untilTs - timeRange.sinceTs
      if (width > RECOVERY_MIN_RANGE_SEC) {
        next = { ...rangeCursor, nextPage: 1, rangeWidthSec: Math.max(RECOVERY_MIN_RANGE_SEC, Math.floor(width / 2)) }
        suffix = ', API truncated the range, narrowing the range'
      } else {
        next = rangeCursor
        suffix = ', recovery deferred because the API truncated the smallest date range'
      }
    }
  } else if (!recovery.hitCap && timeRange && timeRange.sinceTs > cursor.sinceTs) {
    next = { ...rangeCursor, nextPage: 1, rangeEndTs: timeRange.sinceTs }
    suffix = ', continuing with an older date range'
  }
  const recovered = planReplayRecovery([...new Map(recovery.items.map(item => [item.externalId, item])).values()], cursor.startedAt)
  const combined = [...new Map([...remainingItems, ...recovered.items].map(item => [item.externalId, item])).values()]
  summary += ` · recovery read ${recovery.pagesRead} pages (from page ${cursor.nextPage}${suffix})`
  if (nextVerificationPage === undefined && verificationSummary) summary += ` · ${verificationSummary.slice(2)}`
  if (recovery.rejected > 0) summary += ` · malformed recovery items dropped: ${recovery.rejected}`
  return { summary, items: combined, replayRecovery: { ...next, retryIds: recovered.retryIds } }
}

export const wtReplays: ParserSource = {
  name: 'wt-replays',
  intervalMs: 10_000,
  run: (signal, publishItems) => runReplayPoll(signal, DEFAULT_COLLECTION_DEPS, publishItems),
}
