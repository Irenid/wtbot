import {
  CLAN_FULL_CRAWL_KEY,
  CLAN_TOP_CRAWL_PLACES,
  getBotState,
  getClanNameByTag,
  getClanRosterRefreshedAt,
  getClanSeasonContext,
  getSquadronFigures,
  saveClanLeaderboard,
  saveClanLogEvents,
  saveOfficialClanSeason,
  setBotState,
  type ClanLeaderboardEntry,
  type ClanRequirements,
  type ClanSeasonRewards,
  type OfficialClanSeason,
} from '../../db/index.js'
import { decodeHtmlEntities } from '../../html-text.js'
import { readResponseText } from '../../http-response.js'
import { fetchRatingsForTags } from '../../wrpl/clan-info.js'
import { plainClanTag } from '../../wrpl/render-battle.js'
import { isCharServiceReady } from './wt-char-service.js'
import {
  CHAR_LEADERBOARD_PAGE_SIZE,
  fetchCharClanLeaderboardPage,
  fetchCharClanLog,
} from './wt-clans-char.js'
import { fetchWtResponse } from './wt-request.js'
import type { ParserSource } from '../types.js'

/**
 * Официальный лидерборд полков warthunder.com: полный тег с украшениями
 * («╁0NYX╂») → имя клана («0NYX») для страницы claninfo и статистика клана —
 * рейтинг полковых боёв текущего сезона (dr_era5_hist), место, состав, бои,
 * победы.
 *
 * Зачем: в реплее лежит только тег, а личный клановый рейтинг (ПКР)
 * участников виден на странице клана, которая открывается по имени. Рейтинг
 * же самого клана — только здесь: снимки ПКР есть лишь у кланов, чьи бои бот
 * рисовал, и сумма по ним теряла лидеров сезона.
 *
 * Каждый запуск читает первые TOP_PAGES страниц (20 кланов на каждой) — сотню
 * лидеров, которую показывает сайт. Раз в 12 часов обход идёт дальше, пока у
 * кланов ненулевой рейтинг сезона: активные кланы, чьи бои и попадают в
 * реплеи, все в этой части списка. Пишем не в items, а в clans и
 * clan_rating_history (см. db/index.ts).
 */

const LB_URL = 'https://warthunder.com/en/community/getclansleaderboard/dif/_hist/page'
const PAGE_SIZE = 20
const TOP_PAGES = CLAN_TOP_CRAWL_PLACES / PAGE_SIZE
/**
 * Предел полного обхода — 2000 кланов. В октябре 2026 кланов с ненулевым
 * рейтингом было 567; упор в предел виден в статусе источника, иначе хвост
 * молча выпал бы из словаря «тег → имя».
 */
const MAX_PAGES = 100
const INTERVAL_MS = 20 * 60_000
const FULL_CRAWL_INTERVAL_SEC = 12 * 60 * 60
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const MAX_TEXT_LENGTH = 256
const MAX_DESCRIPTION_LENGTH = 2_048
const MAX_REWARDS = 100
const MAX_REQUIREMENTS = 8
const GAME_MARKUP = /<\/?(?:color|b|i|u|size)(?:=[^<>]*)?>/gi
/**
 * Ростер и ПКР участников со страницы claninfo раньше читались только для
 * кланов из нарисованных боёв: у лидера, не игравшего при боте, страница
 * клана была пустой. Каждый запуск обновляет ростер нескольких лидеров, чей
 * ростер старше суток: 5 за 20 минут — вся сотня примерно за 7 часов.
 */
const ROSTERS_PER_RUN = 5
const ROSTER_MAX_AGE_SEC = 24 * 60 * 60
const TARGETED_REFRESH_GAP_MS = 20_000
const CLAN_LOGS_PER_RUN = 5
const CLAN_LOG_SYNC_AGE_SEC = 12 * 60 * 60
const lastClanLogSyncAt = new Map<number, number>()

/** Лидеры, чей ростер claninfo пора обновить: по месту в лидерборде, не больше limit. */
export function pickRostersToRefresh(
  clans: readonly ClanLeaderboardEntry[],
  refreshedAt: ReadonlyMap<string, number>,
  nowSec: number,
  limit = ROSTERS_PER_RUN,
): string[] {
  return [...clans]
    .filter((clan) => clan.rating !== null && clan.rating > 0)
    .filter((clan) => nowSec - (refreshedAt.get(clan.tag) ?? 0) >= ROSTER_MAX_AGE_SEC)
    .sort((left, right) => (left.position ?? Number.MAX_SAFE_INTEGER) - (right.position ?? Number.MAX_SAFE_INTEGER))
    .slice(0, limit)
    .map((clan) => clan.tag)
}

export interface LeaderboardPage {
  status: string
  /** Элементов на странице; пустая страница — конец лидерборда. */
  size: number
  /** Кланы с тегом и именем; элементы без них пропускаются. */
  clans: ClanLeaderboardEntry[]
  /** Хотя бы у одного клана ненулевой рейтинг сезона. */
  hasActive: boolean
  /** Официальный сезон (clanSeasonRatingRewards первого клана с ним). */
  season: OfficialClanSeason | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A non-negative integer leaderboard field; missing — null, another type — a schema error. */
function optionalCount(value: unknown, field: string, page: number, index: number): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`leaderboard, page ${page}: item ${index} has an invalid ${field}`)
  }
  return value
}

/**
 * Строка украшения (регион, тип, слоган, награда): чистый текст, ограниченный
 * по длине, пустой — null. Лидерборд отдаёт её экранированной для HTML
 * (&lt;, &amp;, &#039;) и с разметкой игры (<color=#…>, <b>, <br>); снимаются
 * только известные теги игры, текст в угловых скобках остаётся.
 */
export function leaderboardText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = decodeHtmlEntities(value)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(GAME_MARKUP, '')
    .replace(/\s+/g, ' ')
    .trim()
  return text === '' ? null : text.slice(0, MAX_TEXT_LENGTH)
}

/**
 * Многострочный текст лидерборда (описание, объявление): как leaderboardText,
 * но переносы строк остаются, пустые строки подряд схлопываются в одну.
 */
export function leaderboardMultilineText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = decodeHtmlEntities(value)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(GAME_MARKUP, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/[^\S\n]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return text === '' ? null : text.slice(0, MAX_DESCRIPTION_LENGTH)
}

function boundedCount(value: unknown, max: number): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null
}

/**
 * Условия вступления (membership_req). Пустой массив — условий нет.
 * Украшение, а не схема: незнакомые ключи и элементы пропускаются.
 */
export function parseClanRequirements(value: unknown): ClanRequirements | null {
  if (!isRecord(value)) return null
  let ranks: ClanRequirements['ranks'] = null
  const rawRanks = value['ranks']
  if (isRecord(rawRanks)) {
    const items: { unitType: string; rank: number; count: number }[] = []
    for (const item of Object.values(rawRanks)) {
      if (!isRecord(item) || item['type'] !== 'rank') continue
      const unitType = item['unitType']
      const rank = boundedCount(item['rank'], 100)
      const count = boundedCount(item['count'], 1_000)
      if (typeof unitType !== 'string' || !/^[A-Za-z_]{1,32}$/.test(unitType) || rank === null || count === null) continue
      if (items.length < MAX_REQUIREMENTS) items.push({ unitType, rank, count })
    }
    if (items.length > 0) ranks = { mode: rawRanks['type'] === 'or' ? 'or' : 'and', items }
  }
  const battles: ClanRequirements['battles'] = []
  for (const [key, item] of Object.entries(value)) {
    if (!key.startsWith('battles_') || !isRecord(item) || item['type'] !== 'battles') continue
    const difficulty = item['difficulty']
    const count = boundedCount(item['count'], 10_000_000)
    if (typeof difficulty !== 'string' || !/^[a-z_]{1,32}$/.test(difficulty) || count === null) continue
    if (battles.length < MAX_REQUIREMENTS) battles.push({ difficulty, count })
  }
  return ranks === null && battles.length === 0 ? null : { ranks, battles }
}

/** Дата лидерборда вида {"$date": мс} → Unix-секунды; иное — null. */
function mongoDateSec(value: unknown): number | null {
  const ms = isRecord(value) ? value['$date'] : undefined
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1_000) : null
}

function seasonNumber(value: unknown): number | null {
  const match = typeof value === 'string' ? /^seasonId(\d{1,4})_/.exec(value) : null
  return match ? Number(match[1]) : null
}

/**
 * Награды прошлых сезонов: лучшие (clanBestRewards) и все (clanRewardLog).
 * Украшение, а не схема: незнакомый формат элемента пропускается.
 */
function parseRewards(best: unknown, log: unknown): ClanSeasonRewards | null {
  const rewards: ClanSeasonRewards = { best: [], log: [] }
  if (Array.isArray(best)) {
    for (const item of best.slice(0, MAX_REWARDS)) {
      if (!isRecord(item)) continue
      const season = seasonNumber(item['seasonName'])
      const title = leaderboardText(item['title'])
      if (season !== null && title !== null) rewards.best.push([season, title])
    }
  }
  if (isRecord(log)) {
    for (const [key, item] of Object.entries(log).slice(0, MAX_REWARDS)) {
      if (!isRecord(item)) continue
      const season = seasonNumber(key)
      const titles = Array.isArray(item['titles'])
        ? item['titles'].map(leaderboardText).filter((title): title is string => title !== null)
        : []
      if (season !== null && titles.length > 0) rewards.log.push([season, titles])
    }
    rewards.log.sort((left, right) => right[0] - left[0])
  }
  return rewards.best.length > 0 || rewards.log.length > 0 ? rewards : null
}

/** Официальные границы сезона: конец в лидерборде включающий (23:59:59). */
function parseSeason(value: unknown): OfficialClanSeason | null {
  if (!isRecord(value)) return null
  const seasonId = value['seasonId']
  const startsAt = mongoDateSec(value['seasonStartTimestamp'])
  const lastSecond = mongoDateSec(value['seasonEndTimestamp'])
  if (typeof seasonId !== 'number' || !Number.isSafeInteger(seasonId) || startsAt === null || lastSecond === null) {
    return null
  }
  return lastSecond >= startsAt ? { seasonId, startsAt, endsAt: lastSecond + 1 } : null
}

export function parseLeaderboardPage(raw: string, page: number): LeaderboardPage {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error(`leaderboard, page ${page}: invalid JSON`)
  }
  if (!isRecord(value) || typeof value['status'] !== 'string' || !Array.isArray(value['data'])) {
    throw new Error(`leaderboard, page ${page}: unexpected response schema`)
  }

  const clans: ClanLeaderboardEntry[] = []
  let hasActive = false
  let season: OfficialClanSeason | null = null
  for (const [index, rawClan] of value['data'].entries()) {
    if (!isRecord(rawClan)) {
      throw new Error(`leaderboard, page ${page}: item ${index} is not an object`)
    }
    const tag = rawClan['tag']
    const name = rawClan['name']
    const astat = rawClan['astat']
    if (tag !== undefined && typeof tag !== 'string') {
      throw new Error(`leaderboard, page ${page}: item ${index} has an invalid tag`)
    }
    if (name !== undefined && typeof name !== 'string') {
      throw new Error(`leaderboard, page ${page}: item ${index} has an invalid name`)
    }
    if (astat !== undefined && !isRecord(astat)) {
      throw new Error(`leaderboard, page ${page}: item ${index} has an invalid astat`)
    }
    const rating = optionalCount(astat?.['dr_era5_hist'], 'dr_era5_hist', page, index)
    if (rating !== null && rating > 0) hasActive = true
    season ??= parseSeason(rawClan['clanSeasonRatingRewards'])
    if (!tag || !name) continue
    // pos counts from zero; without it the place comes from the page.
    const pos = optionalCount(rawClan['pos'], 'pos', page, index)
    clans.push({
      tag,
      name,
      rating,
      position: pos === null ? (page - 1) * PAGE_SIZE + index + 1 : pos + 1,
      members: optionalCount(rawClan['members_cnt'], 'members_cnt', page, index),
      battles: optionalCount(astat?.['battles_hist'], 'battles_hist', page, index),
      wins: optionalCount(astat?.['wins_hist'], 'wins_hist', page, index),
      airKills: optionalCount(astat?.['akills_hist'], 'akills_hist', page, index),
      groundKills: optionalCount(astat?.['gkills_hist'], 'gkills_hist', page, index),
      deaths: optionalCount(astat?.['deaths_hist'], 'deaths_hist', page, index),
      flightTime: optionalCount(astat?.['ftime_hist'], 'ftime_hist', page, index),
      activity: optionalCount(astat?.['activity'], 'activity', page, index),
      region: leaderboardText(rawClan['region']),
      clanType: leaderboardText(rawClan['type']),
      foundedAt: mongoDateSec(rawClan['cdate']),
      slogan: leaderboardText(rawClan['slogan']),
      rewards: parseRewards(rawClan['clanBestRewards'], rawClan['clanRewardLog']),
      clanId: boundedCount(rawClan['_id'], Number.MAX_SAFE_INTEGER),
      description: leaderboardMultilineText(rawClan['desc']),
      announcement: leaderboardMultilineText(rawClan['announcement']),
      requirements: parseClanRequirements(rawClan['membership_req']),
      status: leaderboardText(rawClan['status']),
      autoAccept: typeof rawClan['autoaccept'] === 'boolean' ? rawClan['autoaccept'] : null,
      plainTag: leaderboardText(rawClan['lastPaidTag']),
      regalia: leaderboardText(rawClan['currentTagRegalia']),
    })
  }
  return { status: value['status'], size: value['data'].length, clans, hasActive, season }
}

async function readLeaderboardPage(page: number): Promise<LeaderboardPage> {
  const label = `leaderboard, page ${page}`
  const res = await fetchWtResponse(
    `${LB_URL}/${page}/sort/dr_era5`, { headers: { accept: 'application/json' } }, label, MAX_RESPONSE_BYTES,
  )
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    throw new Error(`HTTP ${res.status} on leaderboard page ${page}`)
  }
  const contentType = res.headers.get('content-type')?.toLowerCase() ?? ''
  if (contentType !== '' && !contentType.includes('json')) {
    await res.body?.cancel().catch(() => undefined)
    throw new Error(`${label}: the server returned non-JSON`)
  }
  return parseLeaderboardPage(await readResponseText(res, MAX_RESPONSE_BYTES, label), page)
}

let regularCrawlActive = false
let targetedRefresh: Promise<void> | undefined
let targetedRefreshAfter = 0
const targetedRefreshStop = new AbortController()

/** Read the last known page first, then its neighbours if the squadron moved. */
export async function findSquadronLeaderboardEntry(core: string, place: number, signal: AbortSignal,
  readPage = readLeaderboardPage): Promise<ClanLeaderboardEntry | undefined> {
  const knownPage = Math.ceil(place / PAGE_SIZE)
  // The search stops at the first match and shares the regular WT request queue.
  for (const page of [knownPage, knownPage - 1, knownPage + 1]) {
    if (page < 1 || page > MAX_PAGES) continue
    signal.throwIfAborted()
    const result = await readPage(page)
    signal.throwIfAborted()
    if (result.status !== 'ok') throw new Error(`leaderboard, page ${page}: ${result.status}`)
    const entry = result.clans.find(clan => plainClanTag(clan.tag) === core && clan.rating !== null)
    if (entry) return entry
  }
  return undefined
}

async function findSquadronLeaderboardEntryChar(
  core: string,
  place: number,
  signal: AbortSignal,
): Promise<ClanLeaderboardEntry | undefined> {
  const start = Math.floor(Math.max(0, place - 1) / CHAR_LEADERBOARD_PAGE_SIZE) * CHAR_LEADERBOARD_PAGE_SIZE
  for (const offset of [start, start - CHAR_LEADERBOARD_PAGE_SIZE, start + CHAR_LEADERBOARD_PAGE_SIZE]) {
    if (offset < 0 || offset >= MAX_PAGES * PAGE_SIZE) continue
    signal.throwIfAborted()
    const result = await fetchCharClanLeaderboardPage(offset, CHAR_LEADERBOARD_PAGE_SIZE)
    signal.throwIfAborted()
    const entry = result.clans.find((clan) => plainClanTag(clan.tag) === core && clan.rating !== null)
    if (entry) return entry
  }
  return undefined
}

export function requestSquadronLeaderboardRefresh(core: string): void {
  const signal = targetedRefreshStop.signal
  if (signal.aborted || regularCrawlActive || targetedRefresh || Date.now() < targetedRefreshAfter) return
  const place = getSquadronFigures(core)?.place
  if (!place) return
  targetedRefreshAfter = Date.now() + TARGETED_REFRESH_GAP_MS
  const lookup = isCharServiceReady()
    ? findSquadronLeaderboardEntryChar(core, place, signal).catch(() =>
        findSquadronLeaderboardEntry(core, place, signal),
      )
    : findSquadronLeaderboardEntry(core, place, signal)
  targetedRefresh = lookup.then(entry => {
    if (entry && !signal.aborted) {
      saveClanLeaderboard([entry], Math.floor(Date.now() / 1_000), { targeted: true })
    }
  }).catch((error: unknown) => {
    if (!signal.aborted) console.warn('[parser:wt-clans] Targeted leaderboard refresh failed:', error)
  }).finally(() => { targetedRefresh = undefined })
}

export async function stopSquadronLeaderboardRefresh(): Promise<void> {
  targetedRefreshStop.abort()
  await targetedRefresh
}

/** Tags from requestFullClanCrawl() the next run looks for. */
const requestedTags = new Set<string>()

/**
 * Makes the next run a full crawl while one of `tags` is still missing from
 * the dictionary. clan-info.ts asks for it when a battle has such a tag: a
 * squadron that began playing after the last full crawl would otherwise stay
 * without a name (so without PSR, roster and site data) for up to
 * FULL_CRAWL_INTERVAL_SEC.
 */
export function requestFullClanCrawl(tags: readonly string[]): void {
  for (const tag of tags) requestedTags.add(tag)
}

export const wtClans: ParserSource = {
  name: 'wt-clans',
  intervalMs: INTERVAL_MS,
  async run(signal) {
    regularCrawlActive = true
    try {
      // Serialize the writes so a regular crawl cannot overwrite a newer targeted reading.
      await targetedRefresh
      signal.throwIfAborted()
      return await runClanCrawl(signal)
    } finally {
      regularCrawlActive = false
    }
  },
}

async function crawlLeaderboardViaChar(
  full: boolean,
  signal: AbortSignal,
): Promise<{
  entries: ClanLeaderboardEntry[]
  season: OfficialClanSeason | null
  pages: number
  lastPageActive: boolean
  hitCap: boolean
}> {
  const maxClans = full ? MAX_PAGES * PAGE_SIZE : CLAN_TOP_CRAWL_PLACES
  const entries: ClanLeaderboardEntry[] = []
  const seenTags = new Set<string>()
  let season: OfficialClanSeason | null = null
  let pages = 0
  let lastPageActive = false
  for (let start = 0; start < maxClans; start += CHAR_LEADERBOARD_PAGE_SIZE) {
    signal.throwIfAborted()
    const count = Math.min(CHAR_LEADERBOARD_PAGE_SIZE, maxClans - start)
    const parsed = await fetchCharClanLeaderboardPage(start, count)
    if (parsed.size === 0) break
    pages += 1
    season ??= parsed.season
    for (const clan of parsed.clans) {
      if (seenTags.has(clan.tag)) continue
      seenTags.add(clan.tag)
      entries.push(clan)
    }
    lastPageActive = parsed.hasActive
    if (!parsed.hasActive || parsed.size < count) break
  }
  const hitCap = full && pages * CHAR_LEADERBOARD_PAGE_SIZE >= maxClans && lastPageActive
  return { entries, season, pages, lastPageActive, hitCap }
}

async function syncLeaderClanLogs(
  leaders: readonly ClanLeaderboardEntry[],
  capturedAt: number,
  signal: AbortSignal,
): Promise<number> {
  if (!isCharServiceReady()) return 0
  let synced = 0
  for (const clan of leaders) {
    if (synced >= CLAN_LOGS_PER_RUN || signal.aborted) break
    const clanId = clan.clanId
    if (!clanId) continue
    const last = lastClanLogSyncAt.get(clanId) ?? 0
    if (capturedAt - last < CLAN_LOG_SYNC_AGE_SEC) continue
    try {
      const log = await fetchCharClanLog(clanId, 30)
      if (log.events.length > 0) saveClanLogEvents(clanId, log.events)
      lastClanLogSyncAt.set(clanId, capturedAt)
      synced += 1
    } catch (error) {
      console.warn(
        `[parser:wt-clans] CHAR clan log failed for ${clan.tag}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      break
    }
  }
  return synced
}

async function runClanCrawl(signal: AbortSignal) {
  // One moment for the whole crawl: the site tells clans of the latest
  // crawl from earlier ones by the shared rating_at.
  const capturedAt = Math.floor(Date.now() / 1_000)
  const lastFullCrawl = Number(getBotState(CLAN_FULL_CRAWL_KEY) ?? 0)
  // A request made during this run is served by the next one; a tag an
  // earlier run already found needs no crawl.
  const onDemand = [...requestedTags].some((tag) => getClanNameByTag(tag) === null)
  requestedTags.clear()
  const full = onDemand
    || !Number.isFinite(lastFullCrawl)
    || capturedAt - lastFullCrawl >= FULL_CRAWL_INTERVAL_SEC * 0.9
  const maxPages = full ? MAX_PAGES : TOP_PAGES

  let entries: ClanLeaderboardEntry[] = []
  let season: OfficialClanSeason | null = null
  let pages = 0
  let hitCap = false
  let viaChar = false

  if (isCharServiceReady()) {
    try {
      const charResult = await crawlLeaderboardViaChar(full, signal)
      if (charResult.entries.length > 0) {
        entries = charResult.entries
        season = charResult.season
        pages = charResult.pages
        hitCap = charResult.hitCap
        viaChar = true
      }
    } catch (error) {
      if (signal.aborted) throw error
      console.warn(
        `[parser:wt-clans] CHAR leaderboard unavailable, falling back to warthunder.com: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  if (!viaChar) {
    const seenTags = new Set<string>()
    let lastPageActive = false
    // Pages are dependent: the end of the list and a zero rating stop the
    // crawl, and the shared warthunder.com queue runs requests one by one anyway.
    for (let page = 1; page <= maxPages; page++) {
      signal.throwIfAborted()
      const parsed = await readLeaderboardPage(page)
      if (parsed.status !== 'ok' || parsed.size === 0) break
      pages = page
      season ??= parsed.season
      // A clan can move to the next page during the crawl: the duplicate with
      // the lower place is dropped.
      for (const clan of parsed.clans) {
        if (seenTags.has(clan.tag)) continue
        seenTags.add(clan.tag)
        entries.push(clan)
      }
      // A page of zero-rated clans only: the rest are inactive.
      lastPageActive = parsed.hasActive
      if (!parsed.hasActive) break
    }
    hitCap = full && pages === MAX_PAGES && lastPageActive
  }

  if (entries.length === 0) {
    throw new Error('the leaderboard returned no clans: the response or access changed')
  }

  signal.throwIfAborted()
  saveClanLeaderboard(entries, capturedAt, { full })
  if (full) setBotState(CLAN_FULL_CRAWL_KEY, String(capturedAt))
  if (season) saveOfficialClanSeason(season)

  // Leader rosters: a claninfo failure is logged and does not fail the crawl.
  signal.throwIfAborted()
  const leaders = entries.slice(0, TOP_PAGES * PAGE_SIZE)
  const rosterTags = pickRostersToRefresh(leaders, getClanRosterRefreshedAt(leaders.map((clan) => clan.tag)), capturedAt)
  if (rosterTags.length > 0) await fetchRatingsForTags(rosterTags)
  const logsSynced = await syncLeaderClanLogs(leaders, capturedAt, signal)
  const rosterText = rosterTags.length > 0 ? ` · rosters: ${rosterTags.length}` : ''
  const logText = logsSynced > 0 ? ` · logs: ${logsSynced}` : ''
  const transportText = viaChar ? 'CHAR' : 'web'

  const leader = entries[0]!
  const leaderText = leader.rating === null ? '' : ` · leader ${leader.tag}: ${leader.rating}`
  const seasonText = season ? ` · season ${season.seasonId}${seasonMismatch(season)}` : ''
  const capText = hitCap
    ? ` · hit the ${MAX_PAGES * PAGE_SIZE}-clan cap, the tail is not read`
    : ''
  const fullText = onDemand ? 'full crawl for an unknown tag' : 'full crawl'
  return {
    summary: full
      ? `Clans on the leaderboard: ${entries.length} (${transportText}, pages: ${pages}, ${fullText})${capText}${leaderText}${seasonText}${rosterText}${logText}`
      : `Leaders updated: ${entries.length} clans (${transportText}, pages: ${pages})${leaderText}${seasonText}${rosterText}${logText}`,
  }
}

/**
 * The official season checked against the forum one (wt-clan-season): a
 * mismatch shows in the source status on the dashboard; the schedule stays.
 */
function seasonMismatch(official: OfficialClanSeason): string {
  const forum = getClanSeasonContext(official.startsAt).season
  if (forum === null) return ' (no such season on the forum)'
  return forum.startsAt === official.startsAt && forum.endsAt === official.endsAt
    ? ''
    : ' (dates differ from the forum)'
}
