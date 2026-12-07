import {
  getPlayerHangarSnapshot,
  savePlayerHangarSnapshot,
} from '../db/index.js'
import { isCharServiceReady, readCharService } from '../parsers/sources/wt-char-service.js'

const WINDOWS_EPOCH_OFFSET_SEC = 11_644_473_600
const MIN_TIMESTAMP = 1_325_376_000
const MAX_TIMESTAMP = 4_102_444_800
const DEFAULT_HANGAR_TTL_SEC = 24 * 60 * 60

export type CrewQualification = 'basic' | 'expert' | 'ace'

export interface CharHangarVehicleEntry {
  vehicleId: string
  trained: boolean
  qualification: CrewQualification
  bestCrewLevel: number | null
  eliteStatus: number | null
  modificationComplete: number | null
  battlesCount: number | null
  hasScoutUav: boolean
  customPresetCount: number
  lastWeapon: string | null
}

export interface CharHangarSnapshot {
  wtUserId: string
  fetchedAt: number
  clanId: number | null
  clanTag: string | null
  clanName: string | null
  registeredAt: number | null
  vehicles: CharHangarVehicleEntry[]
}

export interface EligibleCapVehicle extends CharHangarVehicleEntry {
  br: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function nonNegInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.round(value)
  if (typeof value === 'string' && /^\d{1,16}$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }
  return null
}

/**
 * Converts Windows FILETIME (100-ns ticks since 1601-01-01 UTC) or direct Unix
 * seconds into validated Unix seconds.
 */
export function filetimeToUnixSeconds(value: unknown): number | null {
  let unixSec: number | null = null
  if (typeof value === 'string' && /^\d{10,20}$/.test(value.trim())) {
    const raw = BigInt(value.trim())
    unixSec = raw > 100_000_000_000n
      ? Number(raw / 10_000_000n - BigInt(WINDOWS_EPOCH_OFFSET_SEC))
      : Number(raw)
  } else if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    unixSec = value > 100_000_000_000
      ? Math.floor(value / 1e7 - WINDOWS_EPOCH_OFFSET_SEC)
      : Math.floor(value)
  }
  if (unixSec === null || !Number.isSafeInteger(unixSec)) return null
  return unixSec >= MIN_TIMESTAMP && unixSec <= MAX_TIMESTAMP ? unixSec : null
}

function specToQualification(spec: unknown): CrewQualification {
  if (spec === 2) return 'ace'
  if (spec === 1) return 'expert'
  return 'basic'
}

const QUAL_RANK: Readonly<Record<CrewQualification, number>> = {
  basic: 0,
  expert: 1,
  ace: 2,
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
  if (typeof value === 'string' && value.trim() !== '') return [value.trim()]
  return []
}

function asNumberArray(value: unknown): number[] {
  if (Array.isArray(value)) return value.map((item) => (typeof item === 'number' && Number.isFinite(item) ? item : 0))
  if (typeof value === 'number' && Number.isFinite(value)) return [value]
  return []
}

/**
 * Decodes foreign-account FAT BLK output from `ano_get_bin` into compact crew,
 * hangar, modification (incl. Scout UAV), and weapon preset readiness records.
 */
export function parseCharHangarBin(
  wtUserId: string,
  data: unknown,
  fetchedAt = Math.floor(Date.now() / 1_000),
): CharHangarSnapshot {
  if (!isRecord(data)) throw new Error('CHAR ano_get_bin returned a non-object payload')

  const vehicles = new Map<string, CharHangarVehicleEntry>()
  const ensureVehicle = (vehicleId: string): CharHangarVehicleEntry => {
    let entry = vehicles.get(vehicleId)
    if (!entry) {
      entry = {
        vehicleId,
        trained: false,
        qualification: 'basic',
        bestCrewLevel: null,
        eliteStatus: null,
        modificationComplete: null,
        battlesCount: null,
        hasScoutUav: false,
        customPresetCount: 0,
        lastWeapon: null,
      }
      vehicles.set(vehicleId, entry)
    }
    return entry
  }

  // 1. Crews: trained vehicles, qualification (0=basic, 1=expert, 2=ace), crew levels.
  const crews = isRecord(data['crews']) ? data['crews'] : null
  if (crews !== null) {
    for (const crewBlock of Object.values(crews)) {
      if (!isRecord(crewBlock)) continue
      const level = Math.max(
        nonNegInt(crewBlock['crewLevelAircraft']) ?? 0,
        nonNegInt(crewBlock['crewLevelTank']) ?? 0,
        nonNegInt(crewBlock['crewLevelShip']) ?? 0,
      )
      const aircrafts = isRecord(crewBlock['aircrafts']) ? crewBlock['aircrafts'] : null
      if (!aircrafts) continue
      const trained = asStringArray(aircrafts['trained'])
      const specs = asNumberArray(aircrafts['spec'])
      for (let i = 0; i < trained.length; i += 1) {
        const vehicleId = trained[i]!.trim()
        if (!vehicleId) continue
        const entry = ensureVehicle(vehicleId)
        entry.trained = true
        const qual = specToQualification(specs[i] ?? 0)
        if (QUAL_RANK[qual] > QUAL_RANK[entry.qualification]) entry.qualification = qual
        if (level > 0 && (entry.bestCrewLevel === null || level > entry.bestCrewLevel)) {
          entry.bestCrewLevel = level
        }
      }
    }
  }

  // 2. Hangar: modification completion, elite/spaded status, battles, last weapon.
  const hangar = isRecord(data['hangar']) ? data['hangar'] : null
  if (hangar !== null) {
    for (const [vehicleId, block] of Object.entries(hangar)) {
      if (!vehicleId.trim() || !isRecord(block)) continue
      const entry = ensureVehicle(vehicleId.trim())
      entry.eliteStatus = nonNegInt(block['eliteStatus'])
      entry.modificationComplete = nonNegInt(block['modificationComplete'])
      entry.battlesCount = nonNegInt(block['battlesCount'])
      entry.lastWeapon = cleanString(block['lastWeapon'])
    }
  }

  // 3. Modifications: detect unlocked Scout UAV (`<vehicleId>_tank_support_ucav`).
  const modifications = isRecord(data['modifications']) ? data['modifications'] : null
  if (modifications !== null) {
    for (const [modKey, modVal] of Object.entries(modifications)) {
      if (!modKey.endsWith('_tank_support_ucav')) continue
      const unlocked = isRecord(modVal)
        ? (nonNegInt(modVal['count']) ?? 0) > 0
        : (nonNegInt(modVal) ?? 0) > 0
      if (!unlocked) continue
      const vehicleId = modKey.slice(0, -'_tank_support_ucav'.length)
      if (!vehicleId) continue
      ensureVehicle(vehicleId).hasScoutUav = true
    }
  }

  // 4. Custom weapon presets per aircraft/helicopter.
  const weaponPresets = isRecord(data['weaponPresets']) ? data['weaponPresets'] : null
  if (weaponPresets !== null) {
    for (const [vehicleId, presets] of Object.entries(weaponPresets)) {
      if (!vehicleId.trim() || !isRecord(presets)) continue
      const count = Object.keys(presets).length
      if (count > 0) ensureVehicle(vehicleId.trim()).customPresetCount = count
    }
  }

  const rawClanId = nonNegInt(data['clanId'])
  return {
    wtUserId,
    fetchedAt,
    clanId: rawClanId !== null && rawClanId > 0 ? rawClanId : null,
    clanTag: cleanString(data['clanTag']),
    clanName: cleanString(data['clanName']),
    registeredAt: filetimeToUnixSeconds(data['registerTime']),
    vehicles: [...vehicles.values()].sort((a, b) => a.vehicleId.localeCompare(b.vehicleId)),
  }
}

export function deserializeCharHangarSnapshot(record: {
  wtUserId: string
  fetchedAt: number
  clanId: number | null
  clanTag: string | null
  clanName: string | null
  registeredAt: number | null
  hangarJson: string
}): CharHangarSnapshot | null {
  try {
    const parsed = JSON.parse(record.hangarJson) as unknown
    if (!Array.isArray(parsed)) return null
    return {
      wtUserId: record.wtUserId,
      fetchedAt: record.fetchedAt,
      clanId: record.clanId,
      clanTag: record.clanTag,
      clanName: record.clanName,
      registeredAt: record.registeredAt,
      vehicles: parsed as CharHangarVehicleEntry[],
    }
  } catch {
    return null
  }
}

export async function fetchAndStoreCharHangar(
  wtUserId: string,
  options: { maxAgeSec?: number; force?: boolean; nowSec?: number } = {},
): Promise<CharHangarSnapshot | null> {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1_000)
  const maxAgeSec = options.maxAgeSec ?? DEFAULT_HANGAR_TTL_SEC
  if (!options.force) {
    const cached = getPlayerHangarSnapshot(wtUserId)
    if (cached && nowSec - cached.fetchedAt < maxAgeSec) {
      return deserializeCharHangarSnapshot(cached)
    }
  }
  if (!isCharServiceReady()) {
    const fallback = getPlayerHangarSnapshot(wtUserId)
    return fallback ? deserializeCharHangarSnapshot(fallback) : null
  }
  const response = await readCharService('ano_get_bin', wtUserId)
  const snapshot = parseCharHangarBin(wtUserId, response.data, nowSec)
  savePlayerHangarSnapshot({
    wtUserId: snapshot.wtUserId,
    fetchedAt: snapshot.fetchedAt,
    clanId: snapshot.clanId,
    clanTag: snapshot.clanTag,
    clanName: snapshot.clanName,
    registeredAt: snapshot.registeredAt,
    hangarJson: JSON.stringify(snapshot.vehicles),
  })
  return snapshot
}

/**
 * Selects crewed/hangar vehicles eligible for a weekly SRE BR cap, ranked by
 * BR descending, crew qualification (ace > expert > basic), crew level, and
 * modification completion.
 */
export function eligibleVehiclesForBrCap(
  snapshot: CharHangarSnapshot,
  brCap: number,
  brOf: (vehicleId: string) => number | null,
): EligibleCapVehicle[] {
  const eligible: EligibleCapVehicle[] = []
  for (const vehicle of snapshot.vehicles) {
    const br = brOf(vehicle.vehicleId)
    if (br === null || br > brCap + 1e-6) continue
    eligible.push({ ...vehicle, br })
  }
  return eligible.sort((left, right) =>
    right.br - left.br
    || Number(right.trained) - Number(left.trained)
    || QUAL_RANK[right.qualification] - QUAL_RANK[left.qualification]
    || (right.bestCrewLevel ?? 0) - (left.bestCrewLevel ?? 0)
    || (right.modificationComplete ?? 0) - (left.modificationComplete ?? 0)
    || left.vehicleId.localeCompare(right.vehicleId),
  )
}

export function hasScoutDroneMod(snapshot: CharHangarSnapshot, vehicleId: string): boolean {
  return snapshot.vehicles.some((vehicle) => vehicle.vehicleId === vehicleId && vehicle.hasScoutUav)
}
