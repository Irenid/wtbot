import { buildVehicleDict, type VehicleDict } from './vehicles.js'

export interface VehicleBrChange {
  vehicleId: string
  name: string
  field: 'groundRbBr' | 'groundRbMaxBr' | 'airRbBr'
  before: number | null
  after: number | null
}

export interface VehicleConfigDiff {
  added: string[]
  removed: string[]
  brChanges: VehicleBrChange[]
  totalChanges: number
}

export interface ClanDuelConfigCheck {
  topPlayersCount: number | null
  otherPlayersDivisor: number | null
  tier1Limit: number | null
  tier2Limit: number | null
  rewardPeriodDays: number | null
  matchesExpected: boolean
  discrepancies: string[]
}

const EXPECTED_CLAN_DUEL = {
  topPlayersCount: 20,
  otherPlayersDivisor: 20,
  rewardPeriodDays: 14,
} as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Extracts `{ configVersion, body }` from a decoded CHAR `cmn_get_config_bin` FAT BLK. */
export function unwrapCharConfigBin(data: unknown): { configVersion: number | null; body: Record<string, unknown> } {
  if (!isRecord(data)) throw new Error('CHAR config bin returned a non-object payload')
  const configVersion = finiteNumber(data['configVersion'])
  const body = isRecord(data['body']) ? data['body'] : data
  return { configVersion, body }
}

/**
 * Builds a `VehicleDict` directly from CHAR `cmn_get_config_bin` `wpcost` and
 * `unittags` bodies while preserving human-readable display names from the
 * existing dictionary.
 */
export function buildVehicleDictFromCharConfig(
  wpcostBody: Record<string, unknown>,
  unittagsBody: Record<string, unknown>,
  existingDict: VehicleDict = {},
): VehicleDict {
  const dict = buildVehicleDict('', JSON.stringify(wpcostBody), JSON.stringify(unittagsBody))
  for (const [id, info] of Object.entries(dict)) {
    const existing = existingDict[id]
    if (existing?.name && info.name === id) {
      info.name = existing.name
    }
  }
  return dict
}

/** Computes added/removed vehicles and Ground/Air RB BR changes between two dictionaries. */
export function diffVehicleConfigs(before: VehicleDict, after: VehicleDict): VehicleConfigDiff {
  const added: string[] = []
  const removed: string[] = []
  const brChanges: VehicleBrChange[] = []

  for (const [id, next] of Object.entries(after)) {
    const prev = before[id]
    if (!prev) {
      added.push(id)
      continue
    }
    for (const field of ['groundRbBr', 'groundRbMaxBr', 'airRbBr'] as const) {
      const oldVal = prev[field] ?? null
      const newVal = next[field] ?? null
      if (oldVal !== newVal) {
        brChanges.push({
          vehicleId: id,
          name: next.name,
          field,
          before: oldVal,
          after: newVal,
        })
      }
    }
  }
  for (const id of Object.keys(before)) {
    if (!Object.hasOwn(after, id)) removed.push(id)
  }

  added.sort()
  removed.sort()
  brChanges.sort((a, b) => a.vehicleId.localeCompare(b.vehicleId) || a.field.localeCompare(b.field))
  return {
    added,
    removed,
    brChanges,
    totalChanges: added.length + removed.length + brChanges.length,
  }
}

/**
 * Cross-checks live `game_settings.body.clanDuel` parameters against the
 * hardcoded SRE rating formula and reward cadence assumptions.
 */
export function crossCheckClanDuelConfig(gameSettingsBody: unknown): ClanDuelConfigCheck {
  const body = isRecord(gameSettingsBody) ? gameSettingsBody : {}
  const clanDuel = isRecord(body['clanDuel']) ? body['clanDuel'] : {}
  const reward = isRecord(clanDuel['reward']) ? clanDuel['reward'] : {}

  const topPlayersCount = finiteNumber(clanDuel['topPlayersCountForClanRating'])
  const otherPlayersDivisor = finiteNumber(clanDuel['otherPlayersDivisorForClanRating'])
  const tier1Limit = finiteNumber(clanDuel['tier1Limit'])
  const tier2Limit = finiteNumber(clanDuel['tier2Limit'])
  const rewardPeriodDays = finiteNumber(reward['rewardPeriodDays'])

  const discrepancies: string[] = []
  if (topPlayersCount !== null && topPlayersCount !== EXPECTED_CLAN_DUEL.topPlayersCount) {
    discrepancies.push(`topPlayersCount=${topPlayersCount} (expected ${EXPECTED_CLAN_DUEL.topPlayersCount})`)
  }
  if (otherPlayersDivisor !== null && otherPlayersDivisor !== EXPECTED_CLAN_DUEL.otherPlayersDivisor) {
    discrepancies.push(`otherPlayersDivisor=${otherPlayersDivisor} (expected ${EXPECTED_CLAN_DUEL.otherPlayersDivisor})`)
  }
  if (rewardPeriodDays !== null && rewardPeriodDays !== EXPECTED_CLAN_DUEL.rewardPeriodDays) {
    discrepancies.push(`rewardPeriodDays=${rewardPeriodDays} (expected ${EXPECTED_CLAN_DUEL.rewardPeriodDays})`)
  }

  return {
    topPlayersCount,
    otherPlayersDivisor,
    tier1Limit,
    tier2Limit,
    rewardPeriodDays,
    matchesExpected: discrepancies.length === 0,
    discrepancies,
  }
}

export function summarizeShopAndMissions(shopBody: unknown, mislistBody: unknown): {
  shopCountries: number
  missionSections: number
} {
  const shopCountries = isRecord(shopBody) ? Object.keys(shopBody).length : 0
  const missionSections = isRecord(mislistBody) ? Object.keys(mislistBody).length : 0
  return { shopCountries, missionSections }
}
