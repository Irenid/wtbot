import {
  getClanIdByTag,
  getClanSeasonContext,
  getClanNameByTag,
  getClanRatingsWithDelta,
  saveClanLeaderboard,
  saveClanRatingSnapshots,
  type ClanRating,
} from '../db/index.js'
import { mapConcurrent } from '../concurrency.js'
import { decodeHtmlEntities } from '../html-text.js'
import { readResponseText } from '../http-response.js'
import { isCharServiceReady } from '../parsers/sources/wt-char-service.js'
import { fetchCharClanRoster, findCharClansByTagPrefix } from '../parsers/sources/wt-clans-char.js'
import { deferRequestSlot, retryAfterMs, waitForRequestSlot } from '../parsers/sources/wt-request.js'
import { plainClanTag } from './render-battle.js'

/**
 * Members' personal squadron rating (PSR) from the squadron page
 * warthunder.com/en/community/claninfo/<name> (public, no cookies).
 *
 * Cloudflare does not check this page, so a plain fetch reads it, without the
 * browser transport and the cookie jar. The request spacing and the pause
 * after 429 are shared by all of warthunder.com: a request takes a slot of the
 * shared queue.
 *
 * The page is addressed by the squadron name, a replay has only the tag: the
 * name comes from the clans dictionary that wt-clans fills from the
 * leaderboard. A tag missing from it (a squadron that began playing after the
 * last full crawl) is looked up by an out-of-schedule full crawl
 * (lookupUnknownClanTags). Every successful request stores a snapshot in
 * clan_rating_snapshots, and the delta "gained/lost" is the difference of the
 * nick's two latest snapshots. With one snapshot (the clan's first render)
 * there is a rating and no delta.
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0'
/** Не дёргать страницу клана чаще, чем раз в 2 минуты (спам-рендеры одного боя) */
const COOLDOWN_MS = 2 * 60_000
/** Клан, чья страница не открылась, не запрашивается снова до конца паузы. */
const FAILURE_COOLDOWN_MS = 10 * 60_000
/**
 * 404 подряд у стольких разных кланов значит, что страницы кланов отключены
 * на сайте целиком (так было 2026-09-29), — запросы claninfo встают на паузу,
 * а каждый рендер боя берёт ПКР из сохранённых снимков.
 */
const PAGES_DOWN_THRESHOLD = 3
const PAGES_DOWN_PAUSE_MS = FAILURE_COOLDOWN_MS
const CLAN_FETCH_CONCURRENCY = 4

/** Очередь запросов к warthunder.com: слот перед запросом и пауза после 429. */
export interface WtRequestQueue {
  wait(): Promise<void>
  defer(delayMs: number): void
}

const sharedRequestQueue: WtRequestQueue = { wait: waitForRequestSlot, defer: deferRequestSlot }

const lastFetch = new Map<string, { at: number; seasonId: string | null }>()
const lastFailure = new Map<string, number>()
const notFoundTags = new Set<string>()
let pagesDownUntil = 0
let requestQueue = sharedRequestQueue

/**
 * Every lookup is a full leaderboard crawl (~30 pages in October 2026). A tag
 * it did not resolve (a squadron with zero rating is not in the active part)
 * waits LOOKUP_RETRY_MS, doubled per miss up to the scheduled full crawl
 * interval: a squadron that keeps playing never makes the bot crawl nonstop.
 */
const LOOKUP_RETRY_MS = 15 * 60_000
const LOOKUP_RETRY_MAX_MS = 12 * 60 * 60_000
/** Reads the leaderboard for the given tags; wired at startup (src/index.ts). */
export type ClanTagLookup = (tags: readonly string[]) => Promise<unknown>
let clanTagLookup: ClanTagLookup | null = null
/** Lookups of tags still unknown: the last attempt and the attempt count. */
const lookupMisses = new Map<string, { at: number; misses: number }>()
let lookupInFlight: Promise<void> | null = null

function lookupRetryMs(misses: number): number {
  return Math.min(LOOKUP_RETRY_MS * 2 ** Math.min(misses - 1, 16), LOOKUP_RETRY_MAX_MS)
}

export type { ClanRating }

/** Страница клана ответила не 2xx. */
export class ClanPageHttpError extends Error {
  constructor(
    readonly status: number,
    clanName: string,
  ) {
    super(`HTTP ${status} на странице клана ${clanName}`)
    this.name = 'ClanPageHttpError'
  }
}

/**
 * Resets the claninfo cooldowns, the pause and the tag lookup (test
 * isolation); `queue` replaces the shared warthunder.com queue so a test does
 * not wait for its spacing.
 */
export function resetClanInfoState(queue: WtRequestQueue = sharedRequestQueue): void {
  lastFetch.clear()
  lastFailure.clear()
  notFoundTags.clear()
  pagesDownUntil = 0
  requestQueue = queue
  clanTagLookup = null
  lookupMisses.clear()
  lookupInFlight = null
}

/**
 * Wires the lookup of tags missing from the clans dictionary: the bot process
 * runs an out-of-schedule full wt-clans crawl; without it (CLIs, tests) an
 * unknown tag stays without PSR.
 */
export function setClanTagLookup(lookup: ClanTagLookup | null): void {
  clanTagLookup = lookup
}

export interface ClanRatingsOptions {
  force?: boolean
  cachedOnly?: boolean
  freshAfter?: number
}

let remoteClanRatings: typeof fetchRatingsForTags | null = null

export function setClanRatingsService(fetchRatings: typeof fetchRatingsForTags): void {
  remoteClanRatings = fetchRatings
}

/** Tags without a name in the clans dictionary: claninfo cannot be opened for them. */
export function unknownClanTags(tags: readonly string[]): string[] {
  return [...new Set(tags)].filter((tag) => tag !== '' && getClanNameByTag(tag) === null)
}

/**
 * Looks up tags missing from the clans dictionary. One lookup runs at a time
 * and covers every tag missing when it starts; a caller with other tags waits
 * for it and starts the next one. A tag still unknown afterwards is retried
 * with backoff (lookupRetryMs). Never throws.
 */
async function resolveMissingTagsViaChar(missing: readonly string[]): Promise<string[]> {
  if (!isCharServiceReady() || missing.length === 0) return [...missing]
  const unresolved: string[] = []
  const nowSec = Math.floor(Date.now() / 1_000)
  for (const tag of missing) {
    const core = plainClanTag(tag)
    if (!core) {
      unresolved.push(tag)
      continue
    }
    try {
      const matches = await findCharClansByTagPrefix(core)
      const exact = matches.find((entry) => entry.tag === tag)
        ?? matches.find((entry) => plainClanTag(entry.tag) === core)
      if (exact) {
        saveClanLeaderboard(
          [{ ...exact, tag }],
          nowSec,
          { targeted: true },
        )
        continue
      }
    } catch (error) {
      console.warn(`[clan-info] CHAR prefix lookup failed for ${tag}: ${error instanceof Error ? error.message : String(error)}`)
    }
    unresolved.push(tag)
  }
  return unresolved
}

export async function lookupUnknownClanTags(tags: readonly string[]): Promise<void> {
  for (;;) {
    const lookup = clanTagLookup
    if (!lookup) return
    if (lookupInFlight) {
      await lookupInFlight
      continue
    }
    const now = Date.now()
    let missing: string[]
    try {
      missing = unknownClanTags(tags).filter((tag) => {
        const miss = lookupMisses.get(tag)
        return miss === undefined || now - miss.at >= lookupRetryMs(miss.misses)
      })
    } catch (err) {
      console.warn(`[clan-info] squadron lookup skipped: ${err instanceof Error ? err.message : String(err)}`)
      return
    }
    if (missing.length === 0) return
    for (const [tag, miss] of lookupMisses) {
      if (now - miss.at >= 2 * LOOKUP_RETRY_MAX_MS) lookupMisses.delete(tag)
    }
    for (const tag of missing) lookupMisses.set(tag, { at: now, misses: (lookupMisses.get(tag)?.misses ?? 0) + 1 })
    console.log(`[clan-info] squadrons missing from the dictionary, looking up: ${missing.join(', ')}`)
    const run: Promise<void> = (async () => {
      try {
        const remaining = await resolveMissingTagsViaChar(missing)
        if (remaining.length > 0) await lookup(remaining)
        const unresolved = new Set(unknownClanTags(missing))
        for (const tag of missing) {
          if (!unresolved.has(tag)) lookupMisses.delete(tag)
        }
        if (unresolved.size > 0) {
          const next = [...unresolved].map((tag) => `${tag} in ${lookupRetryMs(lookupMisses.get(tag)?.misses ?? 1) / 60_000} min`)
          console.warn(`[clan-info] not found on the leaderboard, next lookup: ${next.join(', ')}`)
        }
      } catch (err) {
        console.warn(`[clan-info] squadron lookup failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    })().finally(() => {
      if (lookupInFlight === run) lookupInFlight = null
    })
    lookupInFlight = run
    await run
    return
  }
}

/** Участник со страницы claninfo; поля после ПКР — null, если вёрстка их не дала. */
export interface ClanPageMember {
  nick: string
  rating: number
  activity?: number | null
  /** Commander, Deputy, Officer, Sergeant, Private — как на английской странице. */
  role?: string | null
  /** Дата вступления, Unix-секунды (полночь UTC). */
  joinedAt?: number | null
}

const MEMBER_CELL_RE = /<div class="squadrons-members__grid-item[^"]*">\s*([^<]*?)\s*<\/div>/g
/** The page prints the deputy's role as its untranslated key "clan/deputy" (2026-10-05): the name is its tail. */
const ROLE_KEY_RE = /^clan\/([a-z]{1,31})$/i

/** «26.05.2021» → Unix-секунды полуночи UTC; иное — null. */
export function parseClanEntryDate(value: string): number | null {
  const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value)
  if (match === null) return null
  const [day, month, year] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const ms = Date.UTC(year, month - 1, day)
  const date = new Date(ms)
  if (year < 2012 || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  return ms / 1_000
}

/**
 * A member row's cells after the PSR: activity, role, join date, read up to the next member's link.
 * An unknown value is null, not an error: the roster and PSR do not depend on them.
 */
function memberDetails(tail: string): Pick<ClanPageMember, 'activity' | 'role' | 'joinedAt'> {
  const cells = [...tail.matchAll(MEMBER_CELL_RE)].slice(0, 3).map((cell) => decodeHtmlEntities(cell[1]!).trim())
  const [activity = '', roleCell = '', joined = ''] = cells
  const roleKey = ROLE_KEY_RE.exec(roleCell)?.[1]
  const role = roleKey === undefined ? roleCell : roleKey.charAt(0).toUpperCase() + roleKey.slice(1).toLowerCase()
  return {
    activity: /^\d{1,9}$/.test(activity) ? Number(activity) : null,
    role: /^[A-Za-z][A-Za-z ]{0,31}$/.test(role) ? role : null,
    joinedAt: parseClanEntryDate(joined),
  }
}

/** Участники клана с ПКР, активностью, ролью и датой вступления со страницы claninfo */
export async function fetchClanMembers(clanName: string): Promise<ClanPageMember[]> {
  await requestQueue.wait()
  const res = await fetch(`https://warthunder.com/en/community/claninfo/${encodeURIComponent(clanName)}`, {
    headers: { accept: 'text/html', 'user-agent': UA },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) {
    // 429 откладывает всю очередь warthunder.com, а не только страницы кланов.
    if (res.status === 429) requestQueue.defer(retryAfterMs(res))
    await res.body?.cancel().catch(() => undefined)
    throw new ClanPageHttpError(res.status, clanName)
  }
  const html = await readResponseText(res, 4 * 1024 * 1024, `страница клана ${clanName}`)

  // Между ссылкой участника и ячейкой ПКР у офицеров могут быть обёртки
  // noindex/robots-nocontent, которых нет у обычных участников.
  const members: ClanPageMember[] = []
  const rowRe =
    /userinfo\/\?nick=[^"]*"\s*>\s*([^<]+?)\s*<\/a>(?:(?!userinfo\/\?nick=)[\s\S]){0,1024}?<div class="squadrons-members__grid-item">\s*(\d+)\s*<\/div>/g
  for (const m of html.matchAll(rowRe)) {
    const tailStart = m.index + m[0].length
    const next = html.indexOf('userinfo/?nick=', tailStart)
    const tail = html.slice(tailStart, next < 0 ? tailStart + 2_048 : Math.min(next, tailStart + 2_048))
    members.push({ nick: decodeHtmlEntities(m[1]!), rating: Number(m[2]), ...memberDetails(tail) })
  }
  if (members.length === 0) throw new Error(`на странице клана ${clanName} не нашлась таблица участников`)
  // Список используется как ПОЛНЫЙ ростер (clan_roster): неполный парс молча
  // «выгонял» бы живых участников. Число якорей участников должно сойтись;
  // выброс сохраняет прежнюю деградацию (fallback на сохранённые рейтинги).
  const memberTable = html.slice(html.indexOf('squadrons-members'))
  const anchorCount = (memberTable.match(/userinfo\/\?nick=/g) ?? []).length
  if (anchorCount > 0 && members.length !== anchorCount) {
    throw new Error(
      `страница клана ${clanName}: распознано ${members.length} из ${anchorCount} участников — парс не полный`,
    )
  }
  // A page can list a nick twice, once with PSR 0 (one squadron, 2026-10-04..07): every read then
  // stored both in turn. The one with PSR plays.
  const byNick = new Map<string, ClanPageMember>()
  for (const member of members) {
    const listed = byNick.get(member.nick)
    if (listed === undefined || member.rating > listed.rating) byNick.set(member.nick, member)
  }
  return [...byNick.values()]
}

/**
 * Pause all squadron pages after 404s from several different squadrons.
 * Log once per pause; retry after the per-squadron failure cooldown.
 */
function noteClanPageFailure(tag: string, err: unknown): void {
  const now = Date.now()
  lastFailure.set(tag, now)
  if (!(err instanceof ClanPageHttpError) || err.status !== 404) return
  notFoundTags.add(tag)
  if (notFoundTags.size < PAGES_DOWN_THRESHOLD || now < pagesDownUntil) return
  pagesDownUntil = now + PAGES_DOWN_PAUSE_MS
  notFoundTags.clear()
  console.warn(
    `[clan-info] squadron pages return 404 (${PAGES_DOWN_THRESHOLD} different squadrons); ` +
      `using stored PSR, retry in ${PAGES_DOWN_PAUSE_MS / 60_000} min`,
  )
}

/** Сохранённые ПКР по тегам без сетевого обновления. */
function getStoredRatingsForTags(tags: string[]): Map<string, ClanRating> {
  const result = new Map<string, ClanRating>()
  for (const tag of tags) {
    if (!tag) continue
    for (const [nick, rating] of getClanRatingsWithDelta(tag)) {
      result.set(nick, rating)
    }
  }
  return result
}

/**
 * PSR and deltas of a battle's players by the tags of both teams: a
 * "nick → {rating, delta}" map. Unavailable clans are skipped (no name in
 * the dictionary, the site did not answer): their players get no PSR.
 * `force` ignores the cooldown (the forced refresh button), `cachedOnly`
 * returns stored snapshots without the network, `freshAfter` (unix ms)
 * re-reads a page last read before it, cooldown or not. An unknown tag is
 * looked up by lookupUnknownClanTags, which the caller awaits separately: it
 * may take a full leaderboard crawl.
 */
export async function fetchRatingsForTags(
  tags: string[],
  opts: ClanRatingsOptions = {},
): Promise<Map<string, ClanRating>> {
  if (opts.cachedOnly) return getStoredRatingsForTags(tags)
  if (remoteClanRatings) {
    try {
      return await remoteClanRatings(tags, opts)
    } catch (error) {
      console.warn('[clan-info] Parser service unavailable; using stored ratings:', error)
      return getStoredRatingsForTags(tags)
    }
  }

  const result = getStoredRatingsForTags(tags)
  const seasonId = getClanSeasonContext().season?.id ?? null
  const uniqueTags = [...new Set(tags.filter((tag) => tag !== ''))]
  const refreshed = await mapConcurrent(
    uniqueTags,
    CLAN_FETCH_CONCURRENCY,
    async (tag): Promise<Map<string, ClanRating> | null> => {
      try {
        const name = getClanNameByTag(tag)
        if (!name) return null // not in the dictionary: the lookup did not find it (yet)

        const now = Date.now()
        const last = lastFetch.get(tag)
        const due = opts.force || last?.seasonId !== seasonId || now - (last?.at ?? 0) > COOLDOWN_MS
          || (opts.freshAfter !== undefined && (last?.at ?? 0) < opts.freshAfter)
        const allowed = opts.force
          || (now >= pagesDownUntil && now - (lastFailure.get(tag) ?? 0) > FAILURE_COOLDOWN_MS)
        if (due && allowed) {
          let members: ClanPageMember[] | null = null
          if (isCharServiceReady()) {
            try {
              const clanId = getClanIdByTag(tag)
              const charRoster = await fetchCharClanRoster(clanId ?? name)
              members = charRoster.members
              if (charRoster.clan?.clanId && clanId === null) {
                saveClanLeaderboard([{ ...charRoster.clan, tag, rating: null }], Math.floor(Date.now() / 1_000), { targeted: true })
              }
            } catch (charErr) {
              console.warn(
                `[clan-info] CHAR roster unavailable for ${tag}, falling back to web claninfo: ${
                  charErr instanceof Error ? charErr.message : String(charErr)
                }`,
              )
            }
          }
          if (members === null) {
            try {
              members = await fetchClanMembers(name)
            } catch (err) {
              noteClanPageFailure(tag, err)
              throw err
            }
          }
          saveClanRatingSnapshots(tag, members)
          lastFetch.set(tag, { at: Date.now(), seasonId })
          lastFailure.delete(tag)
          notFoundTags.clear()
        }
        return getClanRatingsWithDelta(tag)
      } catch (err) {
        console.warn(`[clan-info] PSR of clan ${tag} not fetched: ${err instanceof Error ? err.message : String(err)}`)
        return null
      }
    },
  )
  for (const ratings of refreshed) {
    if (!ratings) continue
    for (const [nick, rating] of ratings) result.set(nick, rating)
  }
  return result
}
