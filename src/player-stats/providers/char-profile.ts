import { CharReadError } from '../../parsers/sources/wt-char-read.js'
import {
  CharServiceUnavailableError,
  isCharServiceReady,
  readCharService,
} from '../../parsers/sources/wt-char-service.js'
import { resolveNicksBatch } from '../char-identity.js'
import {
  CHAR_USERSTAT_PARSER_VERSION,
  CHAR_USERSTAT_SOURCE,
  CharUserstatSchemaError,
  normalizeCharUserstat,
} from '../char-userstat-normalizer.js'
import type {
  PlayerReference,
  PlayerStatsFailureStatus,
  PlayerStatsProvider,
  RawPlayerStats,
} from '../types.js'

export { CHAR_USERSTAT_PARSER_VERSION, CHAR_USERSTAT_SOURCE }

export interface CharProfileProviderOptions {
  now?: () => number
  fetchUserstat?: (wtUserId: string) => Promise<unknown>
  resolveNick?: (nick: string) => Promise<string | null>
}

function platformFromNick(nick: string): string | null {
  return nick.match(/@(psn|live|epic)$/i)?.[1]?.toLowerCase() ?? null
}

function classifyError(error: unknown): PlayerStatsFailureStatus {
  if (error instanceof CharUserstatSchemaError) return 'schema_error'
  if (error instanceof CharServiceUnavailableError) return 'error'
  if (error instanceof CharReadError) {
    if (error.status === 429 || error.code === 'RATE_LIMITED') return 'rate_limited'
    if (error.status === 404 || error.code === 'USER_NOT_FOUND' || error.code === 'NO_USER' || error.code === 'NO_DATA_RECEIVED') {
      return 'not_found'
    }
    if (error.status === 403 || error.code === 'PRIVATE_PROFILE') return 'private'
  }
  return 'error'
}

export class CharProfileProvider implements PlayerStatsProvider {
  readonly source = CHAR_USERSTAT_SOURCE
  readonly requiresWtUserId = false
  private readonly now: () => number
  private readonly fetchUserstat: (wtUserId: string) => Promise<unknown>
  private readonly resolveNick: (nick: string) => Promise<string | null>

  constructor(options: CharProfileProviderOptions = {}) {
    this.now = options.now ?? (() => Math.floor(Date.now() / 1_000))
    this.fetchUserstat = options.fetchUserstat ?? (async (wtUserId) => {
      const response = await readCharService('ano_get_public_userstat', wtUserId)
      return response.data
    })
    this.resolveNick = options.resolveNick ?? (async (nick) => {
      if (!isCharServiceReady()) return null
      const resolved = await resolveNicksBatch([nick])
      return resolved.get(nick) ?? null
    })
  }

  async resolvePlayer(nick: string): Promise<PlayerReference[]> {
    const trimmed = nick.trim()
    if (trimmed === '') return []
    const uid = await this.resolveNick(trimmed)
    if (uid === null) return []
    return [{
      source: this.source,
      sourcePlayerId: uid,
      wtUserId: uid,
      nick: trimmed,
      platform: platformFromNick(trimmed),
    }]
  }

  async fetchPlayerStats(player: PlayerReference): Promise<RawPlayerStats> {
    if (player.source !== this.source) {
      throw new Error(`Cannot pass a PlayerReference from ${player.source} to ${this.source}`)
    }
    const fetchedAt = this.now()
    const wtUserId = player.wtUserId ?? player.sourcePlayerId
    if (!wtUserId || !/^[1-9]\d{0,19}$/.test(wtUserId)) {
      return {
        player,
        fetchedAt,
        sourceUpdatedAt: null,
        status: 'not_found',
        rawJson: null,
        error: 'CHAR userstat requires a numeric WT user ID',
        normalized: null,
      }
    }
    try {
      const data = await this.fetchUserstat(wtUserId)
      const normalized = normalizeCharUserstat(wtUserId, data)
      const resolvedPlayer: PlayerReference = {
        source: this.source,
        sourcePlayerId: normalized.wtUserId,
        wtUserId: normalized.wtUserId,
        nick: normalized.nick,
        platform: platformFromNick(normalized.nick) ?? player.platform,
      }
      return {
        player: resolvedPlayer,
        fetchedAt,
        sourceUpdatedAt: normalized.sourceUpdatedAt,
        status: 'ok',
        rawJson: JSON.stringify({
          source: this.source,
          parserVersion: CHAR_USERSTAT_PARSER_VERSION,
          fetchedAt,
          wtUserId: normalized.wtUserId,
          nick: normalized.nick,
          ownedVehiclesCount: normalized.ownedVehicles.length,
        }),
        error: null,
        normalized: normalized.stats,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        player,
        fetchedAt,
        sourceUpdatedAt: null,
        status: classifyError(error),
        rawJson: null,
        error: message,
        normalized: null,
      }
    }
  }
}

// ---------- Exact per-mode leaderboard wrappers (ano_get_leaderboard_json / cln_get_leaderboard_json) ----------

export interface ExactLeaderboardRow {
  wtUserId: string
  nick: string
  /** 1-based rank in the queried leaderboard table (idx + 1). */
  place: number
  isSelf: boolean
  tableTotal: number | null
  victories: number | null
  battles: number | null
  winRate: number | null
  flyouts: number | null
  score: number | null
  deaths: number | null
  airKills: number | null
  groundKills: number | null
  navalKills: number | null
  averageRelativePosition: number | null
  averageScore: number | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function lbMetricValue(row: Record<string, unknown>, key: string, valueType: string): number | null {
  const block = isRecord(row[key]) ? row[key] : null
  const raw = block?.[valueType] ?? block?.['value_total'] ?? block?.['value_inhistory']
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null
}

export function parseExactLeaderboardJson(
  data: unknown,
  valueType: 'value_total' | 'value_inhistory' = 'value_total',
): { rows: ExactLeaderboardRow[]; endOfList: boolean } {
  if (!isRecord(data)) return { rows: [], endOfList: true }
  if (data['endOfList'] === true) return { rows: [], endOfList: true }
  const rows: ExactLeaderboardRow[] = []
  for (const [key, value] of Object.entries(data)) {
    if (!isRecord(value)) continue
    const rawId = value['_id']
    const wtUserId = typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0
      ? String(rawId)
      : typeof rawId === 'string' && /^[1-9]\d{0,19}$/.test(rawId)
        ? rawId
        : null
    const rawIdx = value['idx']
    if (wtUserId === null || typeof rawIdx !== 'number' || !Number.isSafeInteger(rawIdx) || rawIdx < 0) continue
    const meta = isRecord(value['$']) ? value['$'] : null
    const tableTotal = typeof meta?.['total'] === 'number' && Number.isSafeInteger(meta['total']) ? meta['total'] : null
    rows.push({
      wtUserId,
      nick: typeof value['name'] === 'string' && value['name'].trim() !== '' ? value['name'].trim() : key,
      place: rawIdx + 1,
      isSelf: value['self'] === true,
      tableTotal,
      victories: lbMetricValue(value, 'each_player_victories', valueType),
      battles: lbMetricValue(value, 'each_player_session', valueType),
      winRate: lbMetricValue(value, 'victories_battles', valueType),
      flyouts: lbMetricValue(value, 'flyouts', valueType),
      score: lbMetricValue(value, 'score', valueType),
      deaths: lbMetricValue(value, 'deaths', valueType),
      airKills: lbMetricValue(value, 'air_kills', valueType) ?? lbMetricValue(value, 'air_kills_player', valueType),
      groundKills: lbMetricValue(value, 'ground_kills', valueType) ?? lbMetricValue(value, 'ground_kills_player', valueType),
      navalKills: lbMetricValue(value, 'naval_kills', valueType) ?? lbMetricValue(value, 'naval_kills_player', valueType),
      averageRelativePosition: lbMetricValue(value, 'averageRelativePosition', valueType),
      averageScore: lbMetricValue(value, 'averageScore', valueType),
    })
  }
  rows.sort((left, right) => left.place - right.place)
  return { rows, endOfList: false }
}

export async function fetchExactPlayerLeaderboard(
  wtUserId: string,
  mode = 'historical',
  category = 'each_player_victories',
  valueType: 'value_total' | 'value_inhistory' = 'value_total',
): Promise<ExactLeaderboardRow | null> {
  const response = await readCharService(
    'ano_get_leaderboard_json',
    `${wtUserId}/${mode}/${category}/${valueType}`,
  )
  const parsed = parseExactLeaderboardJson(response.data, valueType)
  return parsed.rows.find((row) => row.wtUserId === wtUserId) ?? parsed.rows[0] ?? null
}

export async function fetchGlobalLeaderboardPage(
  mode = 'historical',
  category = 'each_player_victories',
  start = 0,
  count = 20,
  valueType: 'value_total' | 'value_inhistory' = 'value_total',
): Promise<{ rows: ExactLeaderboardRow[]; endOfList: boolean }> {
  const response = await readCharService(
    'cln_get_leaderboard_json',
    `${mode}/${category}/${start}/${count}/${valueType}`,
  )
  return parseExactLeaderboardJson(response.data, valueType)
}
