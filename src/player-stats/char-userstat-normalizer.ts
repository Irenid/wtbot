import { extractLeaderboardRanks, type PlayerAccount } from './account.js'
import type {
  NormalizedPlayerExternalCountry,
  NormalizedPlayerExternalTotal,
  NormalizedPlayerExternalVehicle,
  NormalizedPlayerStats,
} from './types.js'

export const CHAR_USERSTAT_SOURCE = 'char-userstat'
export const CHAR_USERSTAT_PARSER_VERSION = 'wt-char-userstat-v1'

/**
 * Exact 100-level XP thresholds from CHAR `cmn_get_config_bin rank`
 * (`body.exp_for_playerRank.rank1..rank100`, live-verified 2026-12-07).
 */
export const PLAYER_RANK_EXP_THRESHOLDS: readonly number[] = [
  500, 1800, 5000, 11600, 23500, 42700, 71700, 113200, 170100, 245600,
  322600, 401400, 482100, 564600, 648900, 735000, 822900, 912700, 1004300, 1097700,
  1192900, 1290000, 1388900, 1489600, 1592100, 1696500, 1802700, 1910700, 2020500, 2132200,
  2245700, 2361000, 2478100, 2597100, 2717900, 2840500, 2964900, 3091200, 3219300, 3349200,
  3480900, 3614500, 3749900, 3887100, 4026100, 4167000, 4309700, 4454200, 4600500, 4748700,
  4898700, 5050500, 5204100, 5359600, 5516900, 5676000, 5836900, 5999600, 6164200, 6330600,
  6498800, 6668800, 6840700, 7014400, 7189900, 7367200, 7546400, 7727400, 7910200, 8094800,
  8281300, 8469600, 8659700, 8851600, 9045400, 9241000, 9438400, 9637600, 9838700, 10041600,
  10246300, 10452800, 10661200, 10871400, 11083400, 11297200, 11512900, 11730400, 11949700, 12170800,
  12393800, 12618600, 12845200, 13073600, 13303900, 13536000, 13769900, 14005600, 14243100, 14482500,
]

const COUNTRY_LABELS: Readonly<Record<string, string>> = {
  country_usa: 'USA',
  country_germany: 'Germany',
  country_ussr: 'USSR',
  country_britain: 'Great Britain',
  country_japan: 'Japan',
  country_china: 'China',
  country_italy: 'Italy',
  country_france: 'France',
  country_sweden: 'Sweden',
  country_israel: 'Israel',
}

const PVP_CLASS_KEYS = [
  'fighter',
  'bomber',
  'assault',
  'tank',
  'heavy_tank',
  'tank_destroyer',
  'SPAA',
  'helicopter',
  'ship',
  'torpedo_boat',
  'gun_boat',
  'torpedo_gun_boat',
  'submarine_chaser',
  'destroyer',
  'naval_ferry_barge',
  'cruiser',
] as const

const AIR_CLASS_KEYS = new Set<string>(['fighter', 'bomber', 'assault', 'helicopter'])
const GROUND_CLASS_KEYS = new Set<string>(['tank', 'heavy_tank', 'tank_destroyer', 'SPAA'])

const MIN_TIMESTAMP = 1_325_376_000
const MAX_TIMESTAMP = 4_102_444_800

export class CharUserstatSchemaError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CharUserstatSchemaError'
  }
}

export interface NormalizedCharUserstat {
  wtUserId: string
  nick: string
  sourceUpdatedAt: number | null
  ownedVehicles: string[]
  stats: NormalizedPlayerStats
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonNegInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value)
  }
  if (typeof value === 'string' && /^\d+(?:\.0+)?$/.test(value.trim())) {
    const parsed = Math.round(Number(value.trim()))
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }
  return null
}

function validTimestamp(value: unknown): number | null {
  const num = nonNegInt(value)
  return num !== null && num >= MIN_TIMESTAMP && num <= MAX_TIMESTAMP ? num : null
}

function cleanText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  const text = value.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return text === '' || text.length > maxLength ? null : text
}

/** Exact War Thunder account level (1..100) from total account XP (`exp`). */
export function playerLevelFromExp(exp: number): number {
  if (!Number.isFinite(exp) || exp < PLAYER_RANK_EXP_THRESHOLDS[0]!) return 1
  let low = 0
  let high = PLAYER_RANK_EXP_THRESHOLDS.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (PLAYER_RANK_EXP_THRESHOLDS[mid]! <= exp) low = mid + 1
    else high = mid
  }
  return Math.max(1, Math.min(100, low))
}

function leaderboardDeaths(root: Record<string, unknown>, lbMode: string): number | null {
  const lb = isRecord(root['leaderboard']) ? root['leaderboard'] : null
  const modeBlock = isRecord(lb?.[lbMode]) ? lb[lbMode] : null
  const total = isRecord(modeBlock?.['value_total']) ? modeBlock['value_total'] : null
  const deaths = isRecord(total?.['deaths']) ? total['deaths'] : null
  return nonNegInt(deaths?.['value_total'])
}

function sumNullable(values: readonly (number | null)[]): number | null {
  return values.every((v) => v === null)
    ? null
    : values.reduce<number>((acc, v) => acc + (v ?? 0), 0)
}

function extractCountries(raw: unknown): NormalizedPlayerExternalCountry[] {
  if (!isRecord(raw)) return []
  const out: NormalizedPlayerExternalCountry[] = []
  for (const [key, block] of Object.entries(raw)) {
    if (!isRecord(block)) continue
    const label = COUNTRY_LABELS[key] ?? (key.startsWith('country_') ? key.slice('country_'.length) : key)
    const vehicles = nonNegInt(block['numUnits'])
    const eliteVehicles = nonNegInt(block['numEliteUnits'])
    if (vehicles === null && eliteVehicles === null) continue
    out.push({ country: label, vehicles, eliteVehicles, medals: null })
  }
  return out
}

function extractOwnedVehicles(raw: unknown): string[] {
  if (!isRecord(raw)) return []
  const owned = new Set<string>()
  for (const countryBlock of Object.values(raw)) {
    if (!isRecord(countryBlock)) continue
    for (const [vehicleId, flag] of Object.entries(countryBlock)) {
      if (vehicleId.trim() !== '' && (flag === 1 || flag === true || (typeof flag === 'number' && flag > 0))) {
        owned.add(vehicleId.trim())
      }
    }
  }
  return [...owned].sort()
}

function extractVehicles(root: Record<string, unknown>): NormalizedPlayerExternalVehicle[] {
  const userstat = isRecord(root['userstat']) ? root['userstat'] : null
  if (userstat === null) return []
  const modeMap = [
    ['arcade', 'arcade'],
    ['historical', 'realistic'],
    ['simulation', 'simulator'],
  ] as const
  const result: NormalizedPlayerExternalVehicle[] = []
  for (const [wireMode, mode] of modeMap) {
    const modeBlock = isRecord(userstat[wireMode]) ? userstat[wireMode] : null
    const totalBlock = isRecord(modeBlock?.['total']) ? modeBlock['total'] : null
    if (totalBlock === null) continue
    for (const [vehicleId, rawStats] of Object.entries(totalBlock)) {
      if (!vehicleId.trim() || !isRecord(rawStats)) continue
      const flyouts = nonNegInt(rawStats['flyouts'])
      const victories = nonNegInt(rawStats['victories'])
      const defeats = nonNegInt(rawStats['defeats'])
      const deaths = nonNegInt(rawStats['deaths'])
      const airKills = nonNegInt(rawStats['air_kills'])
      const groundKills = nonNegInt(rawStats['ground_kills'])
      const navalKills = nonNegInt(rawStats['naval_kills'])
      if (
        (flyouts ?? 0) === 0
        && (victories ?? 0) === 0
        && (defeats ?? 0) === 0
        && (deaths ?? 0) === 0
        && (airKills ?? 0) === 0
        && (groundKills ?? 0) === 0
        && (navalKills ?? 0) === 0
      ) {
        continue
      }
      result.push({
        gameType: null,
        mode,
        vehicleId: vehicleId.trim(),
        flyouts,
        victories,
        defeats,
        deaths,
        airKills,
        groundKills,
        navalKills,
        timePlayedSec: null,
      })
    }
  }
  return result
}

export function normalizeCharUserstat(requestedUserId: string, payload: unknown): NormalizedCharUserstat {
  if (!isRecord(payload)) {
    throw new CharUserstatSchemaError('CHAR userstat: response is not an object')
  }
  const actualId = payload['userid'] !== undefined
    ? String(payload['userid']).trim()
    : requestedUserId
  if (!/^[1-9]\d{0,19}$/.test(actualId)) {
    throw new CharUserstatSchemaError('CHAR userstat: invalid userid')
  }
  if (actualId !== requestedUserId) {
    throw new CharUserstatSchemaError(`CHAR userstat: requested ${requestedUserId}, received ${actualId}`)
  }
  const nick = cleanText(payload['nick'], 64)
  if (nick === null) {
    throw new CharUserstatSchemaError('CHAR userstat: missing nick')
  }

  const summary = isRecord(payload['summary']) ? payload['summary'] : null
  const pvpPlayed = isRecord(summary?.['pvp_played']) ? summary['pvp_played'] : null
  const modeSpecs = [
    { summaryKey: 'arcade', lbKey: 'arcade', mode: 'arcade' },
    { summaryKey: 'realistic', lbKey: 'historical', mode: 'realistic' },
    { summaryKey: 'hardcore', lbKey: 'simulation', mode: 'simulator' },
  ] as const

  const pvpTotals: NormalizedPlayerExternalTotal[] = []
  const extraTotals: NormalizedPlayerExternalTotal[] = []

  for (const { summaryKey, lbKey, mode } of modeSpecs) {
    const block = isRecord(pvpPlayed?.[summaryKey]) ? pvpPlayed[summaryKey] : null
    if (block === null) continue
    const battles = nonNegInt(block['missionsComplete'])
    const victories = nonNegInt(block['victories'])
    const defeats = battles !== null && victories !== null && battles >= victories ? battles - victories : null

    let timePlayedSec = 0
    let respawns = 0
    let airKills = 0
    let groundKills = 0
    let navalKills = 0
    let airRespawns = 0
    let groundRespawns = 0
    let spaaRespawns = 0
    let hasClassData = false

    for (const cls of PVP_CLASS_KEYS) {
      const clsBlock = isRecord(block[cls]) ? block[cls] : null
      if (clsBlock === null) continue
      hasClassData = true
      const tp = nonNegInt(clsBlock['timePlayed']) ?? 0
      const sp = nonNegInt(clsBlock['respawns']) ?? 0
      const ak = nonNegInt(clsBlock['air_kills']) ?? 0
      const gk = nonNegInt(clsBlock['ground_kills']) ?? 0
      const nk = nonNegInt(clsBlock['naval_kills']) ?? 0
      timePlayedSec += tp
      respawns += sp
      airKills += ak
      groundKills += gk
      navalKills += nk
      if (AIR_CLASS_KEYS.has(cls)) airRespawns += sp
      if (GROUND_CLASS_KEYS.has(cls)) groundRespawns += sp
      if (cls === 'SPAA') spaaRespawns += sp
    }

    pvpTotals.push({
      gameType: 'all',
      mode,
      category: 'pvp',
      battles,
      victories,
      defeats,
      deaths: leaderboardDeaths(payload, lbKey),
      timePlayedSec: hasClassData ? timePlayedSec : null,
      respawns: hasClassData ? respawns : null,
      airKills: hasClassData ? airKills : null,
      groundKills: hasClassData ? groundKills : null,
      navalKills: hasClassData ? navalKills : null,
    })

    if (mode === 'realistic' && hasClassData) {
      extraTotals.push(
        {
          gameType: 'air',
          mode: 'realistic',
          category: 'all',
          battles: null,
          victories: null,
          defeats: null,
          deaths: null,
          timePlayedSec: null,
          respawns: airRespawns,
          airKills: null,
          groundKills: null,
          navalKills: null,
        },
        {
          gameType: 'ground',
          mode: 'realistic',
          category: 'all',
          battles: null,
          victories: null,
          defeats: null,
          deaths: null,
          timePlayedSec: null,
          respawns: groundRespawns,
          airKills: null,
          groundKills: null,
          navalKills: null,
        },
        {
          gameType: 'ground',
          mode: 'realistic',
          category: 'spaa',
          battles: null,
          victories: null,
          defeats: null,
          deaths: null,
          timePlayedSec: null,
          respawns: spaaRespawns,
          airKills: null,
          groundKills: null,
          navalKills: null,
        },
      )
    }
  }

  const paired = pvpTotals.filter((row) => row.battles !== null && row.victories !== null)
  const totalBattles = sumNullable(paired.map((row) => row.battles))
  const totalVictories = sumNullable(paired.map((row) => row.victories))
  const totalDefeats = totalBattles !== null && totalVictories !== null && totalBattles >= totalVictories
    ? totalBattles - totalVictories
    : null

  const totals: NormalizedPlayerExternalTotal[] = [
    {
      gameType: null,
      mode: null,
      category: null,
      battles: totalBattles,
      victories: totalVictories,
      defeats: totalDefeats,
      deaths: sumNullable(pvpTotals.map((row) => row.deaths)),
      timePlayedSec: sumNullable(pvpTotals.map((row) => row.timePlayedSec)),
      respawns: sumNullable(pvpTotals.map((row) => row.respawns)),
      airKills: sumNullable(pvpTotals.map((row) => row.airKills)),
      groundKills: sumNullable(pvpTotals.map((row) => row.groundKills)),
      navalKills: sumNullable(pvpTotals.map((row) => row.navalKills)),
    },
    ...pvpTotals,
    ...extraTotals,
  ]

  const exp = nonNegInt(payload['exp'])
  const registeredAt = validTimestamp(payload['registerDay'])
  const lastOnlineAt = validTimestamp(payload['lastDay'])
  const account: PlayerAccount = {
    level: exp !== null ? playerLevelFromExp(exp) : null,
    title: cleanText(payload['title'], 128),
    registeredAt,
    lastOnlineAt,
    squadrons: [],
    names: [],
    ranks: extractLeaderboardRanks(payload['leaderboard']),
    rankHistory: [],
  }

  return {
    wtUserId: actualId,
    nick,
    sourceUpdatedAt: lastOnlineAt,
    ownedVehicles: extractOwnedVehicles(payload['aircrafts']),
    stats: {
      totals,
      vehicles: extractVehicles(payload),
      countries: extractCountries(payload['unitsPerCountry']),
      account,
    },
  }
}
