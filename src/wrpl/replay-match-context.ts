import { parseBlk, type BlkMap, type BlkValue } from './blk.js'
import { REPLAY_STREAM_HEADER_SIZE, type ReplayLineupRanks, type ReplayPlayerResult, type ReplayResultCounters, type WrplHeader } from './replay.js'

type SettingValue = string | number | boolean
type Settings = Record<string, SettingValue>

export interface ReplayMatchContext {
  formatVersion: number
  recordedGameVersion?: string
  listedGameVersion?: string
  header: { difficulty: number; visibility: string; timeLimit: number; scoreLimit: number; battleClass: string }
  settingsState: 'missing' | 'decoded' | 'unreadable'
  settings?: Settings
  allowedUnitTypes?: Settings
  stars?: Settings
  missionRules?: Settings[]
  playerResults: { userId: string; lineup?: ReplayLineupRanks; counters?: ReplayResultCounters }[]
}

const GENERAL_KEYS = [
  'level', 'type', 'environment', 'weather', 'locName', 'scoreLimit', 'timeLimit',
  'deathPenaltyMul', 'postfix', 'useAlternativeMapCoord', 'allowedKillStreaks', 'randomSpawnTeams',
  'remapAiTankModels', 'battleAreaColorPreset', 'showTacticalMapCellSize', 'country_axis', 'country_allies',
  'restoreType', 'optionalTakeOff', 'difficulty', 'ctaCaptureZoneEqualPenaltyMul', 'remapTeams',
]
const UNIT_KEYS = ['isAirplanesAllowed', 'isTanksAllowed', 'isShipsAllowed', 'isHelicoptersAllowed']
const SKY_KEYS = ['latitude', 'longitude', 'year', 'month', 'day', 'localTime']

function pickSettings(value: BlkValue | undefined, keys: readonly string[]): Settings | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const picked: Settings = {}
  for (const key of keys) {
    const field = value[key]
    if (typeof field === 'boolean' || typeof field === 'number' && Number.isFinite(field)
      || typeof field === 'string' && field.length <= 256) picked[key] = field
  }
  return Object.keys(picked).length ? picked : undefined
}

export function buildReplayMatchContext(
  part: Buffer,
  header: WrplHeader,
  players: readonly ReplayPlayerResult[],
): ReplayMatchContext {
  let settingsState: ReplayMatchContext['settingsState'] = 'missing'
  let settings: BlkMap | undefined
  if (header.partNumber === 0 && header.settingsBlkSize > 0) {
    const end = REPLAY_STREAM_HEADER_SIZE + header.settingsBlkSize
    settingsState = 'unreadable'
    if (end <= part.length) {
      try {
        settings = parseBlk(part.subarray(REPLAY_STREAM_HEADER_SIZE, end))
        settingsState = 'decoded'
      } catch {
        // Mission settings are optional; the packet stream can still be decoded.
      }
    }
  }
  const general = pickSettings(settings, GENERAL_KEYS)
  const allowedUnitTypes = pickSettings(settings?.['allowedUnitTypes'], UNIT_KEYS)
  const stars = pickSettings(settings?.['stars'], SKY_KEYS)
  const mission = settings?.['mission']
  const missionRules = (Array.isArray(mission) ? mission : [mission]).slice(0, 16)
    .map(entry => pickSettings(entry, GENERAL_KEYS))
    .filter((entry): entry is Settings => entry !== undefined)
  return {
    formatVersion: header.version,
    ...(header.recordedGameVersion ? { recordedGameVersion: header.recordedGameVersion } : {}),
    ...(header.gameVersion ? { listedGameVersion: header.gameVersion } : {}),
    header: {
      difficulty: header.difficulty, visibility: header.visibility, timeLimit: header.timeLimit,
      scoreLimit: header.scoreLimit, battleClass: header.battleClass,
    },
    settingsState,
    ...(general ? { settings: general } : {}),
    ...(allowedUnitTypes ? { allowedUnitTypes } : {}),
    ...(stars ? { stars } : {}),
    ...(missionRules.length ? { missionRules } : {}),
    playerResults: players.filter(player => /^-?[1-9]\d{0,19}$/.test(player.userId)).slice(0, 256).map(player => ({
      userId: player.userId,
      ...(player.lineupRanks ? { lineup: { ...player.lineupRanks, vehicles: player.lineupRanks.vehicles.slice(0, 64) } } : {}),
      ...(player.extraCounters && Object.keys(player.extraCounters).length ? { counters: player.extraCounters } : {}),
    })),
  }
}
