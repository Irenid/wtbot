import { parseBlk, type BlkMap, type BlkValue } from './blk.js'
import { MAX_REPLAY_PARTS, replayUrlStructureProblem } from './replay-url-policy.js'
import {
  cachedReplayPartsAvailable,
  fetchReplayPart,
  replayPartExists,
  ReplayPartRequestError,
  type ReplayCdnFetchOptions,
} from './replay-cache.js'
import { readReplayPartIdentity } from './replay-part-integrity.js'
import { runWorkerTask, transferableBuffer, type WorkerPriority } from '../workers/pool.js'

/**
 * Разбор контейнера .wrpl (серверный реплей War Thunder).
 *
 * Структура файла (смещения проверены на реальных реплеях версии 2.57,
 * формат описан в Go-библиотеке wrpl-inspector, AGPL-3.0):
 *
 *   0     магия e5 ac 00 10
 *   4     версия (i32)
 *   8     карта, 128 байт ("levels/avg_finland.bin")
 *   684   смещение results-BLK (i32; 0 — в этой части результатов нет)
 *   732   session id (u64)
 *   740   номер части реплея (u8); байт 742 == 0x5a — серверный реплей
 *   748   размер settings-BLK (u16), сам BLK лежит после заголовка (1226)
 *   780   локализованное имя миссии, 128 байт
 *   908   время начала боя (unix, u32)
 *   1226  конец заголовка
 *
 * Результаты боя (таблица игроков) лежат в конце ПОСЛЕДНЕЙ части реплея
 * в формате BLK — для них пакетный поток распаковывать не нужно.
 */

const HEADER_SIZE = 1226
export const REPLAY_STREAM_HEADER_SIZE = 1234

export interface WrplHeader {
  version: number
  /** Version supplied by the Replay API. */
  gameVersion?: string
  /** Build recorded at the end of the WRPL header. */
  recordedGameVersion?: string
  level: string
  battleType: string
  environment: string
  visibility: string
  resultsBlkOffset: number
  difficulty: number
  sessionId: string
  sessionIdHex: string
  partNumber: number
  isServer: boolean
  settingsBlkSize: number
  locName: string
  startTime: number
  timeLimit: number
  scoreLimit: number
  battleClass: string
}

export function parseWrplHeader(buf: Buffer): WrplHeader {
  if (buf.length < HEADER_SIZE) throw new Error(`файл короче заголовка (${buf.length} байт)`)
  if (!(buf[0] === 0xe5 && buf[1] === 0xac && buf[2] === 0x00 && buf[3] === 0x10)) {
    throw new Error('неверная магия — это не .wrpl файл')
  }
  const cstr = (off: number, len: number): string => {
    const chunk = buf.subarray(off, off + len)
    const end = chunk.indexOf(0)
    return chunk.subarray(0, end < 0 ? len : end).toString('utf8')
  }
  const { sessionId, partNumber } = readReplayPartIdentity(buf)
  const build = buf.length >= REPLAY_STREAM_HEADER_SIZE
    ? [1232, 1230, 1228, 1226].map(offset => buf.readUInt16LE(offset))
    : []
  const buildMajor = build[0]
  const recordedGameVersion = buildMajor !== undefined && buildMajor > 0 && buildMajor < 100
    ? build.join('.') : undefined
  return {
    version: buf.readInt32LE(4),
    ...(recordedGameVersion ? { recordedGameVersion } : {}),
    level: cstr(8, 128),
    battleType: cstr(396, 128),
    environment: cstr(524, 128),
    visibility: cstr(652, 32),
    resultsBlkOffset: buf.readInt32LE(684),
    difficulty: buf[688]!,
    sessionId: sessionId.toString(10),
    sessionIdHex: sessionId.toString(16).padStart(16, '0'),
    partNumber,
    isServer: buf[742] === 0x5a,
    settingsBlkSize: buf.readUInt16LE(748),
    locName: cstr(780, 128),
    startTime: buf.readUInt32LE(908),
    timeLimit: buf.readUInt32LE(912),
    scoreLimit: buf.readUInt32LE(916),
    battleClass: cstr(968, 128),
  }
}

/** One player's battle results from the results-BLK. */
export interface ReplayPlayerResult {
  userId: string
  name: string
  clanTag: string
  team: number
  /** Air kills (players). */
  kills: number
  groundKills: number
  navalKills: number
  aiKills: number
  aiGroundKills: number
  assists: number
  deaths: number
  captureZone: number
  damageZone: number
  score: number
  awardDamage: number
  teamKills: number
  squadId: number
  autoSquad: boolean
  /** From the ECS slot; the results-BLK lacks them. */
  slot?: number | null
  title?: string | null
  /** The lineup (matchingInfo crafts_info): internal ids in slot order, not what was driven. */
  vehicles: string[]
  lineupRanks?: ReplayLineupRanks
  extraCounters?: ReplayResultCounters
  /** From the events (player-events.ts); undefined — unknown, readers use the lineup. */
  playedVehicles?: string[] | undefined
  /** The bot slot that played for this player (player-events.ts). */
  botUserId?: string | null | undefined
  /**
   * The player's nick from the ECS slot when the AI drove their own slot and
   * results-BLK names the row after the bot (player-events.ts); `name` keeps
   * the bot's name. undefined: unknown (no events read).
   */
  slotNick?: string | null | undefined
  /** The game's anonymiser name this player showed in the battle (fakeName of the Replay API item); null/absent — none. */
  fakeName?: string | null | undefined
}

export interface ReplayLineupRanks {
  mrank?: number
  vehicles: { model: string; index: number; rank?: number; mrank?: number; rankUnused?: boolean }[]
}

export interface ReplayResultCounters {
  humanKills?: number
  aiNavalKills?: number
  missileEvades?: number
  shellInterceptions?: number
}

export interface ReplayResults {
  status: string
  /** Длительность боя в секундах */
  timePlayed: number
  players: ReplayPlayerResult[]
}

const asArray = (v: BlkValue | undefined): BlkValue[] => (v === undefined ? [] : Array.isArray(v) ? v : [v])
const asMap = (v: BlkValue | undefined): BlkMap => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as BlkMap) : {})
const num = (m: BlkMap, k: string, def = -1): number => (typeof m[k] === 'number' ? (m[k] as number) : def)
const str = (m: BlkMap, k: string, def = ''): string => (typeof m[k] === 'string' ? (m[k] as string) : def)
const bool = (m: BlkMap, k: string, def = false): boolean => {
  const value = m[k]
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return /^(?:1|true|yes)$/i.test(value.trim())
  return def
}

/** Разбирает results-BLK последней части реплея в таблицу результатов */
export function parseReplayResults(resultsBlk: Buffer): ReplayResults {
  const root = parseBlk(resultsBlk)

  const matchingInfo = asMap(root['matchingInfo'])
  const players: ReplayPlayerResult[] = []

  // Техника: matchingInfo.<userId>.crafts_info.{array0, array1, ...}.name
  const optionalCount = (source: BlkMap, key: string): number | undefined => {
    const value = source[key]
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
  }
  const lineupOf = (userId: string): ReplayLineupRanks => {
    const vehicles: ReplayLineupRanks['vehicles'] = []
    const player = asMap(matchingInfo[userId])
    const craftsInfo = asMap(player['crafts_info'])
    const slots = Object.keys(craftsInfo)
      .filter((k) => /^array\d+$/.test(k))
      .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))
    for (const slot of slots) {
      const craft = asMap(craftsInfo[slot])
      const model = str(craft, 'name')
      if (!model) continue
      const rank = optionalCount(craft, 'rank')
      const mrank = optionalCount(craft, 'mrank')
      const rankUnused = typeof craft['rankUnused'] === 'boolean' ? craft['rankUnused'] : undefined
      vehicles.push({
        model, index: Number(slot.slice(5)),
        ...(rank === undefined ? {} : { rank }), ...(mrank === undefined ? {} : { mrank }),
        ...(rankUnused === undefined ? {} : { rankUnused }),
      })
    }
    const mrank = optionalCount(player, 'mrank')
    return { vehicles, ...(mrank === undefined ? {} : { mrank }) }
  }

  for (const p of asArray(root['player'])) {
    const pm = asMap(p)
    const userId = str(pm, 'userId')
    if (!userId) continue
    const lineupRanks = lineupOf(userId)
    const humanKills = optionalCount(pm, 'humanKills')
    const aiNavalKills = optionalCount(pm, 'aiNavalKills')
    const missileEvades = optionalCount(pm, 'missileEvades')
    const shellInterceptions = optionalCount(pm, 'shellIntgerceptions')

    players.push({
      userId,
      name: str(pm, 'name'),
      clanTag: str(pm, 'clanTag'),
      team: num(pm, 'team'),
      kills: num(pm, 'kills'),
      groundKills: num(pm, 'groundKills'),
      navalKills: num(pm, 'navalKills'),
      aiKills: num(pm, 'aiKills'),
      aiGroundKills: num(pm, 'aiGroundKills'),
      assists: num(pm, 'assists'),
      deaths: num(pm, 'deaths'),
      captureZone: num(pm, 'captureZone'),
      damageZone: num(pm, 'damageZone'),
      score: num(pm, 'score'),
      awardDamage: num(pm, 'awardDamage'),
      teamKills: num(pm, 'teamKills'),
      squadId: num(pm, 'squadId'),
      autoSquad: bool(pm, 'autoSquad'),
      vehicles: lineupRanks.vehicles.map(vehicle => vehicle.model),
      lineupRanks,
      extraCounters: {
        ...(humanKills === undefined ? {} : { humanKills }), ...(aiNavalKills === undefined ? {} : { aiNavalKills }),
        ...(missileEvades === undefined ? {} : { missileEvades }),
        ...(shellInterceptions === undefined ? {} : { shellInterceptions }),
      },
    })
  }

  // Игрок попал в матч (есть в matchingInfo), но строки результатов нет —
  // отключился до конца боя, ник в реплее не сохранился. Добавляем запись
  // с пустым именем: рендер покажет её как «Unknown Player · Disconnected».
  const knownIds = new Set(players.map((p) => p.userId))
  for (const userId of Object.keys(matchingInfo)) {
    if (knownIds.has(userId)) continue
    const lineupRanks = lineupOf(userId)
    players.push({
      userId,
      name: '',
      clanTag: '',
      team: -1,
      kills: -1,
      groundKills: -1,
      navalKills: -1,
      aiKills: -1,
      aiGroundKills: -1,
      assists: -1,
      deaths: -1,
      captureZone: -1,
      damageZone: -1,
      score: -1,
      awardDamage: -1,
      teamKills: -1,
      squadId: -1,
      autoSquad: false,
      vehicles: lineupRanks.vehicles.map(vehicle => vehicle.model),
      lineupRanks,
    })
  }

  return {
    status: str(root, 'status'),
    timePlayed: num(root, 'timePlayed', 0),
    players,
  }
}

/** sessionId в БД хранится десятичным; принимаем и hex-вид из URL реплея */
export function normalizeSessionId(raw: string): string {
  return /^\d+$/.test(raw) ? raw : BigInt('0x' + raw.replace(/^0x/i, '')).toString(10)
}

export interface ReplayPartUrlSource {
  replayParts?: string[] | null
  url?: string
  partsCount?: number
}

export interface ReplayPartsResolution {
  urls: string[]
  /** Почему ссылки отклонены; null — ссылки корректны или их просто нет. */
  problem: string | null
}

function explicitPartUrls(parts: unknown): ReplayPartsResolution {
  if (!Array.isArray(parts)) return { urls: [], problem: 'replayParts is not an array' }
  if (parts.length > MAX_REPLAY_PARTS) {
    return { urls: [], problem: `${parts.length} replay parts exceed the limit of ${MAX_REPLAY_PARTS}` }
  }
  const byNumber = new Map<number, string>()
  let lastNumber = -1
  for (const part of parts) {
    if (typeof part !== 'string') return { urls: [], problem: 'replay part URL is not a string' }
    const problem = replayUrlStructureProblem(part, true)
    if (problem !== null) return { urls: [], problem }
    const number = Number(new URL(part).pathname.slice(-9, -5))
    if (number >= MAX_REPLAY_PARTS) return { urls: [], problem: `replay part number ${number} exceeds the limit` }
    if (!byNumber.has(number)) byNumber.set(number, part)
    lastNumber = Math.max(lastNumber, number)
  }
  const sample = byNumber.get(lastNumber)
  if (!sample) return { urls: [], problem: null }
  // Recover holes in the listing using the same URL template as for the unlisted tail.
  const urls = Array.from({ length: lastNumber + 1 }, (_, index) => byNumber.get(index) ?? replayPartUrlAt(sample, index)!)
  return { urls, problem: null }
}

function templatePartUrls(base: unknown, partsCount: unknown): ReplayPartsResolution {
  if (typeof base !== 'string' || typeof partsCount !== 'number') return { urls: [], problem: null }
  // partsCount — индекс последней части: частей partsCount + 1.
  if (!Number.isSafeInteger(partsCount) || partsCount < 0 || partsCount >= MAX_REPLAY_PARTS) {
    return { urls: [], problem: `некорректное число частей ${String(partsCount)}` }
  }
  if (base.includes('?') || base.includes('#') || !base.endsWith('/')) {
    return { urls: [], problem: 'базовый URL реплея должен заканчиваться на / без query' }
  }
  const urls = Array.from({ length: partsCount + 1 }, (_, i) => `${base}${String(i).padStart(4, '0')}.wrpl`)
  const problem = replayUrlStructureProblem(urls[0]!, true)
  return problem === null ? { urls, problem: null } : { urls: [], problem }
}

/**
 * Ссылки на части реплея из данных записи (с фолбэком по шаблону CDN) после
 * структурной проверки URL и предела частей: данные пришли из внешнего API.
 * Отказ здесь терминален (no_parts), поэтому allowlist WT_REPLAY_HOSTS
 * проверяется позже, при скачивании, как обычная повторяемая ошибка.
 */
export function resolveReplayPartUrls(data: ReplayPartUrlSource): ReplayPartsResolution {
  let explicitProblem: string | null = null
  if (data.replayParts !== undefined && data.replayParts !== null
    && !(Array.isArray(data.replayParts) && data.replayParts.length === 0)) {
    const explicit = explicitPartUrls(data.replayParts)
    if (explicit.problem === null) return explicit
    explicitProblem = explicit.problem
  }
  const templated = templatePartUrls(data.url, data.partsCount)
  if (templated.urls.length > 0) return templated
  return { urls: [], problem: templated.problem ?? explicitProblem }
}

/** Список проверенных ссылок на части реплея; пустой, если ссылок нет или они отклонены. */
export function replayPartUrls(data: ReplayPartUrlSource): string[] {
  return resolveReplayPartUrls(data).urls
}

/** Ссылка на часть номер index по образцу другой части (…/0003.wrpl → …/0007.wrpl); null — образец не по шаблону. */
export function replayPartUrlAt(sample: string, index: number): string | null {
  if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_REPLAY_PARTS) return null
  let url: URL
  try {
    url = new URL(sample)
  } catch {
    return null
  }
  if (!/\/\d{4}\.wrpl$/i.test(url.pathname)) return null
  url.pathname = url.pathname.replace(/\d{4}(\.wrpl)$/i, `${String(index).padStart(4, '0')}$1`)
  return url.toString()
}

/**
 * A listing may predate the replay's final part. Check the tail until the
 * CDN confirms a missing part. Other probe failures leave the list unverified.
 */
export async function withUnlistedReplayParts(
  urls: readonly string[],
  options: ReplayCdnFetchOptions = {},
): Promise<string[]> {
  return (await scanReplayPartTail(urls, options, false)).urls
}

export interface ReplayPartDownloadPlan {
  urls: string[]
  /** The caller must establish finality when the unlisted tail could not be checked. */
  tailProbeError?: ReplayPartRequestError
}

export function planReplayPartDownloads(
  urls: readonly string[],
  options: ReplayCdnFetchOptions = {},
): Promise<ReplayPartDownloadPlan> {
  return scanReplayPartTail(urls, options, true)
}

async function scanReplayPartTail(
  urls: readonly string[],
  options: ReplayCdnFetchOptions,
  allowCached: boolean,
): Promise<ReplayPartDownloadPlan> {
  const { urls: result, problem } = explicitPartUrls(urls)
  if (problem) throw new Error(problem)
  const sample = result.at(-1)
  if (sample === undefined) return { urls: result }
  // Each probe depends on the previous part existing.
  for (;;) {
    const next = replayPartUrlAt(sample, result.length)
    if (next === null) return { urls: result }
    try {
      if (!(await replayPartExists(next, options))) return { urls: result }
    } catch (error) {
      if (allowCached && error instanceof ReplayPartRequestError
        && (error.status === null || error.status === 408 || error.status === 429 || (error.status >= 500 && error.status <= 599))
        && await cachedReplayPartsAvailable(result, options.fallbackSessionId)) {
        options.signal?.throwIfAborted()
        return { urls: result, tailProbeError: error }
      }
      throw error
    }
    result.push(next)
  }
}

/**
 * Реальные ники по userId из данных записи сайта. Игровой анонимайзер
 * (премиум-фича) подменяет ник в бою: в results-BLK реплея лежит
 * выдуманный (fakeName с сайта), из-за чего ломается показ ника и
 * поиск ПКР на клановой странице. Сайт отдаёт и настоящее имя, и подмену.
 */
export function realNamesFromItem(data: { players?: unknown }): Map<string, string> {
  const map = new Map<string, string>()
  if (data.players === null || typeof data.players !== 'object') return map
  for (const list of Object.values(data.players)) {
    if (!Array.isArray(list)) continue
    for (const raw of list) {
      const p = raw as { userId?: unknown; name?: unknown; fakeName?: unknown } | null
      if (
        p !== null &&
        typeof p.userId === 'string' &&
        typeof p.name === 'string' &&
        typeof p.fakeName === 'string' &&
        p.fakeName !== ''
      ) {
        map.set(p.userId, p.name)
      }
    }
  }
  return map
}

/**
 * Анонимное имя игрока в реплее (fakeName из записи Replay API) → настоящее.
 * Чат реплея подписан анонимными именами, а состав боя — настоящими: без
 * этой пары отправитель сообщения не совпадает ни с одним игроком боя.
 */
export function fakeNamesFromItem(data: { players?: unknown }): [string, string][] {
  const pairs: [string, string][] = []
  if (data.players === null || typeof data.players !== 'object') return pairs
  for (const list of Object.values(data.players)) {
    if (!Array.isArray(list)) continue
    for (const raw of list) {
      const p = raw as { name?: unknown; fakeName?: unknown } | null
      if (p === null || typeof p.name !== 'string' || typeof p.fakeName !== 'string') continue
      if (p.fakeName !== '' && p.name !== '' && p.fakeName !== p.name) pairs.push([p.fakeName, p.name])
    }
  }
  return pairs
}

/**
 * userId всех игроков боя из записи сайта (Replay API), включая ботов:
 * официальный состав, с которым сверяются игроки results-BLK.
 */
export function listedUserIdsFromItem(data: { players?: unknown }): string[] {
  const ids: string[] = []
  if (data.players === null || typeof data.players !== 'object') return ids
  for (const list of Object.values(data.players)) {
    if (!Array.isArray(list)) continue
    for (const raw of list) {
      const p = raw as { userId?: unknown } | null
      if (p !== null && typeof p.userId === 'string') ids.push(p.userId)
    }
  }
  return ids
}

/** Подменяет анонимные ники в results на реальные (по userId) */
export function applyRealNames(results: ReplayResults, names: Map<string, string>): void {
  if (names.size === 0) return
  for (const p of results.players) {
    const real = names.get(p.userId)
    // пустое имя — признак отключившегося, его не трогаем
    if (real !== undefined && p.name !== '') p.name = real
  }
}

/**
 * Скачивает части реплея и возвращает результаты боя.
 * Идёт с конца списка: results-BLK лежит в последней части.
 */
export async function fetchReplayResults(
  partUrls: string[],
  priority: WorkerPriority = 'interactive',
): Promise<{ header: WrplHeader; results: ReplayResults }> {
  if (partUrls.length === 0) throw new Error('пустой список частей реплея')
  for (let i = partUrls.length - 1; i >= 0; i--) {
    const url = partUrls[i]!
    const buf = await fetchReplayPart(url, {
      priority: priority === 'background' ? 'background' : 'live',
    })
    const part = transferableBuffer(buf)
    const parsed = await runWorkerTask(
      { kind: 'parse-results', input: { part, realNames: [] } },
      { priority, transferList: [part] },
    )
    if (parsed) return parsed
    // в этой части результатов нет — пробуем предыдущую
  }
  throw new Error('ни одна часть реплея не содержит results-BLK')
}
