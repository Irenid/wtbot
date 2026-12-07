import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { writeFileAtomic as writeAtomic } from '../atomic-file.js'
import { readResponseBuffer, readResponseJson } from '../http-response.js'
import {
  attachVehicleRatingHistory, GAME_VERSION, hasVehicleRatingRevision, recordVehicleRatingSnapshot, snapshotVehicleRatings,
  type VersionedVehicleRatings,
} from './vehicle-ratings.js'
import {
  runWorkerTask,
  transferableBuffer,
  type WorkerPriority,
  type WorkerTaskControl,
} from '../workers/pool.js'

/**
 * War Thunder vehicle dictionary: internal id → display name, vehicle class
 * and country, built from the game datamine
 * (https://github.com/gszabi99/War-Thunder-Datamine):
 *
 *   lang/units.csv        — localized names ("us_m1a1_hc_abrams" → "M1A1 HC")
 *   config/wpcost.blkx    — unitClass and country of every vehicle (~30 MB)
 *   config/unittags.blkx  — light tanks (type_light_tank) and the operator
 *                           country (operatorCountry: the flag the game shows)
 *
 * The current catalog is cached in data/wt-vehicles.json. Rating snapshots
 * survive catalog rebuilds in data/wt-vehicle-ratings/. All source files in a
 * rebuild use one revision.
 */

/** F — aircraft, H — helicopter, T — tank, L — light tank, AA — SPAA, ? — unknown */
export type VehicleClass = 'F' | 'H' | 'T' | 'L' | 'AA' | '?'

export interface VehicleInfo {
  name: string
  cls: VehicleClass
  /** The research tree's nation. */
  country: string
  /** The operator's flag when it is not the tree's (`norway` for the Swedish tree's K9 Vidar; unittags operatorCountry). */
  operator?: string
  /** Base Ground RB rating, including the ground-mode rating of aircraft. */
  groundRbBr?: number
  /** Highest Ground RB rating in the aircraft's modification data. Absent in older dictionaries. */
  groundRbMaxBr?: number
  /** Air RB rating when it differs from Ground RB rating (aircraft/helicopters). */
  airRbBr?: number
  /** The researchable Scout UAV modification is present in the vehicle configuration. */
  scoutDrone?: true
  /** Premium purchase includes the tiered combat modifications. */
  modificationsIncluded?: true
}

export type VehicleDict = Record<string, VehicleInfo>

const DATAMINE_REPOSITORY = 'gszabi99/War-Thunder-Datamine'
const RAW_BASE = `https://raw.githubusercontent.com/${DATAMINE_REPOSITORY}`
const DATAMINE_REF = `https://api.github.com/repos/${DATAMINE_REPOSITORY}/git/ref/heads/master`
const CACHE_FILE = './data/wt-vehicles.json'
const CACHE_REVISION_FILE = './data/wt-vehicles.revision'
const CACHE_REVISION_PREFIX = '2:'
const TMP_DIR = './data/wt-dict'
const REFRESH_AFTER_MS = 7 * 24 * 3600 * 1000
const REFRESH_RETRY_MS = 6 * 3600 * 1000
const REVISION_CHECK_MS = 15 * 60 * 1000
const REVISION_RETRY_MS = 5 * 60 * 1000
const REFRESH_TICK_MS = 60 * 1000
const DATAMINE_SHA = /^[a-f0-9]{40}$/
const WPCOST_PATH = 'char.vromfs.bin_u/config/wpcost.blkx'
/** A rebuild with fewer vehicles than this share of the old one means a datamine format change. */
const MIN_REFRESH_RATIO = 0.9

let loaded: VehicleDict | null = null
let loading: Promise<VehicleDict> | null = null
let loadingPriority: WorkerPriority = 'normal'
let loadingControl: WorkerTaskControl | null = null
let refreshDueAt = Number.POSITIVE_INFINITY
let revisionCheckDueAt = 0
let loadedRevision: string | undefined
let legacyObservedAt: number | undefined
let refreshing = false

/** The vehicle dictionary; the first run builds it, a stale one is rebuilt in the background. */
export function ensureVehicleDict(priority: WorkerPriority = 'normal'): Promise<VehicleDict> {
  if (loaded) {
    if (Date.now() >= refreshDueAt) refreshInBackground(loaded)
    return Promise.resolve(loaded)
  }
  if (loading) {
    promoteLoading(priority)
    return loading
  }
  loadingPriority = priority
  loading = loadVehicleDict().then((dict) => {
    loaded = dict
    if (Date.now() >= refreshDueAt) refreshInBackground(dict)
    return dict
  }).finally(() => {
    loading = null
    loadingControl = null
  })
  return loading
}

/** Setup callers check for rating changes without waiting for a network rebuild. */
export async function ensureUpdatedVehicleDict(priority: WorkerPriority = 'normal'): Promise<VehicleDict> {
  const dict = await ensureVehicleDict(priority)
  if (Date.now() >= revisionCheckDueAt) refreshInBackground(dict)
  return dict
}

export function publishedVehicleDictRevision(): string | undefined {
  return loadedRevision
}

/** Record patches even when no command or voice advice is requesting the catalog. */
export function startVehicleDictRefresh(): () => void {
  const check = () => {
    void ensureUpdatedVehicleDict('background').catch((error: unknown) => {
      console.warn('[vehicles] Could not load the dictionary:', error)
    })
  }
  check()
  const timer = setInterval(check, REFRESH_TICK_MS).unref()
  return () => clearInterval(timer)
}

/** The last published dictionary, with no network or cache writes in the reader. */
export async function loadCachedVehicleDict(): Promise<VehicleDict> {
  try {
    return await attachVehicleRatingHistory(JSON.parse(await readFile(CACHE_FILE, 'utf8')) as VehicleDict)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}

/** Повышает уже запущенную singleton-сборку, когда к фоновой media присоединился Discord. */
export function promoteVehicleDictLoad(priority: WorkerPriority): void {
  promoteLoading(priority)
}

async function loadVehicleDict(): Promise<VehicleDict> {
  try {
    const [text, info, revision] = await Promise.all([readFile(CACHE_FILE, 'utf8'), stat(CACHE_FILE), readCachedRevision()])
    const dict = await attachVehicleRatingHistory(JSON.parse(text) as VehicleDict)
    loadedRevision = revision
    legacyObservedAt = revision === undefined || hasVehicleRatingRevision(dict, revision) ? undefined : Math.floor(info.mtimeMs / 1000)
    // Keep serving a legacy cache during its background refresh.
    refreshDueAt = Object.values(dict).some((vehicle) => vehicle.groundRbBr !== undefined) ? info.mtimeMs + REFRESH_AFTER_MS : 0
    return dict
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  console.log('[vehicles] No dictionary: building it from the datamine (~40 MB)...')
  const revision = await readPublishedRevision()
  const dict = await buildFromDatamine(revision, loadingPriority, (control) => {
    loadingControl = control
    control.promote(loadingPriority)
  })
  await publishVehicleDict(dict, revision)
  refreshDueAt = Date.now() + REFRESH_AFTER_MS
  console.log(`[vehicles] Done: ${Object.keys(dict).length} vehicles → ${CACHE_FILE}`)
  return dict
}

/** Single-flight revision check and rebuild. A failed check or build keeps the available cache. */
function refreshInBackground(current: VehicleDict): void {
  if (refreshing) return
  refreshing = true
  refreshDueAt = Date.now() + REFRESH_RETRY_MS
  revisionCheckDueAt = Date.now() + REVISION_RETRY_MS
  void (async () => {
    const revision = await readPublishedRevision()
    if (loadedRevision && legacyObservedAt !== undefined && Object.values(current).some(vehicle => vehicle.groundRbBr !== undefined)) {
      // The old publisher already recorded the revision and the catalog's publication time.
      try {
        await storeVehicleRatings(current, loadedRevision, legacyObservedAt)
        legacyObservedAt = undefined
        await attachVehicleRatingHistory(current)
      } catch (error) {
        if (revision === loadedRevision) throw error
        console.warn('[vehicles] Could not archive the previous dictionary revision:', error)
      }
    }
    if (revision !== loadedRevision || !Object.values(current).some(vehicle => vehicle.groundRbBr !== undefined)) {
      const next = await buildFromDatamine(revision, 'background')
      const before = Object.keys(current).length
      const after = Object.keys(next).length
      if (after < before * MIN_REFRESH_RATIO) {
        throw new Error(`the rebuild has ${after} vehicles against ${before}`)
      }
      await publishVehicleDict(next, revision)
      loaded = next
      console.log(`[vehicles] Dictionary refreshed: ${before} → ${after} vehicles`)
    }
    refreshDueAt = Date.now() + REFRESH_AFTER_MS
    revisionCheckDueAt = Date.now() + REVISION_CHECK_MS
  })().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`[vehicles] Dictionary refresh failed, the old one stays: ${message}`)
  }).finally(() => {
    refreshing = false
  })
}

async function readCachedRevision(): Promise<string | undefined> {
  try {
    const stored = (await readFile(CACHE_REVISION_FILE, 'utf8')).trim()
    if (!stored.startsWith(CACHE_REVISION_PREFIX)) return undefined
    const revision = stored.slice(CACHE_REVISION_PREFIX.length)
    return DATAMINE_SHA.test(revision) ? revision : undefined
  } catch {
    // The revision is optional metadata. A readable dictionary can still serve.
    return undefined
  }
}

async function readPublishedRevision(): Promise<string> {
  const response = await fetch(DATAMINE_REF, {
    headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} reading the datamine revision`)
  const value = await readResponseJson<{ object?: { sha?: unknown } }>(response, 4_096, 'datamine revision')
  const revision = value?.object?.sha
  if (typeof revision !== 'string' || !DATAMINE_SHA.test(revision)) throw new Error('Invalid datamine revision')
  return revision
}

async function publishVehicleDict(dict: VehicleDict, revision: string): Promise<void> {
  await storeVehicleRatings(dict, revision, Math.floor(Date.now() / 1000))
  await attachVehicleRatingHistory(dict)
  await writeAtomic(CACHE_FILE, JSON.stringify(dict))
  loadedRevision = revision
  legacyObservedAt = undefined
  revisionCheckDueAt = Date.now() + REVISION_CHECK_MS
  await writeAtomic(CACHE_REVISION_FILE, `${CACHE_REVISION_PREFIX}${revision}\n`).catch((error: unknown) => {
    console.warn('[vehicles] Could not record the dictionary revision:', error)
  })
}

async function storeVehicleRatings(dict: VehicleDict, revision: string, observedAt: number): Promise<void> {
  const response = await fetch(`${RAW_BASE}/${revision}/version`, { signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`HTTP ${response.status} reading the datamine version`)
  const gameVersion = (await readResponseBuffer(response, 128, 'datamine version')).toString('utf8').trim()
  await recordVehicleRatingSnapshot({ revision, gameVersion, observedAt, ratings: snapshotVehicleRatings(dict) })
}

/** Recover missed patches from exact datamine tags using the same BR parser as live refresh. */
export async function readDatamineVehicleRatings(version: string): Promise<VersionedVehicleRatings> {
  if (!GAME_VERSION.test(version)) throw new Error('Expected an exact War Thunder version')
  const url = `${RAW_BASE}/refs/tags/${version}/${WPCOST_PATH}`
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error(`HTTP ${response.status} reading vehicle ratings for ${version}`)
  const raw = await readResponseBuffer(response, 64 * 1024 * 1024, `vehicle ratings for ${version}`)
  const ratings = snapshotVehicleRatings(buildVehicleDict('', raw.toString('utf8'), '{}'))
  if (!Object.keys(ratings).length) throw new Error(`No Ground RB ratings for ${version}`)
  return { [version]: ratings }
}

/** Downloads the sources and builds the dictionary in a worker; sources survive only a failed download. */
async function buildFromDatamine(
  revision: string,
  priority: WorkerPriority,
  onControl?: (control: WorkerTaskControl) => void,
): Promise<VehicleDict> {
  const directory = path.join(TMP_DIR, revision)
  const raw = `${RAW_BASE}/${revision}`
  await mkdir(directory, { recursive: true })
  const [csvBuffer, wpcostBuffer, tagsBuffer] = await Promise.all([
    fetchOrCached(directory, 'units.csv', `${raw}/lang.vromfs.bin_u/lang/units.csv`),
    fetchOrCached(directory, 'wpcost.blkx', `${raw}/${WPCOST_PATH}`),
    fetchOrCached(directory, 'unittags.blkx', `${raw}/char.vromfs.bin_u/config/unittags.blkx`),
  ])
  const csv = transferableBuffer(csvBuffer)
  const wpcost = transferableBuffer(wpcostBuffer)
  const tags = transferableBuffer(tagsBuffer)
  try {
    return await runWorkerTask(
      { kind: 'build-vehicle-dict', input: { csv, wpcost, tags } },
      {
        priority,
        transferList: [csv, wpcost, tags],
        timeoutMs: 120_000,
        ...(onControl ? { onControl } : {}),
      },
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function promoteLoading(priority: WorkerPriority): void {
  const order: WorkerPriority[] = ['interactive', 'normal', 'background']
  if (order.indexOf(priority) >= order.indexOf(loadingPriority)) return
  loadingPriority = priority
  loadingControl?.promote(priority)
}

/** Название/класс машины; для неизвестных id — сам id и класс «?» */
export function vehicleInfo(dict: VehicleDict, id: string): VehicleInfo {
  return dict[id] ?? { name: id, cls: '?', country: '?' }
}

async function fetchOrCached(directory: string, file: string, url: string): Promise<Buffer> {
  const p = path.join(directory, file)
  try {
    return await readFile(p)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`)
  const data = await readResponseBuffer(res, 64 * 1024 * 1024, `datamine ${file}`)
  await writeAtomic(p, data)
  return data
}

/**
 * Applies a vehicle dictionary built directly from live CHAR configs
 * (`cmn_get_config_bin` `wpcost` + `unittags`), preserving existing display
 * names and recording a BR snapshot in `data/wt-vehicle-ratings/`.
 */
export async function applyCharConfigVehicleUpdate(
  next: VehicleDict,
  gameVersion: string,
  options: { configVersion?: number | null; observedAt?: number } = {},
): Promise<{ updated: boolean; count: number }> {
  const existing = loaded ?? await loadCachedVehicleDict()
  const before = Object.keys(existing).length
  const merged: VehicleDict = {}
  for (const [id, info] of Object.entries(next)) {
    const prev = existing[id]
    merged[id] = {
      ...info,
      name: info.name === id && prev?.name ? prev.name : info.name,
    }
  }
  const after = Object.keys(merged).length
  if (after === 0 || (before > 0 && after < before * MIN_REFRESH_RATIO)) {
    throw new Error(`CHAR vehicle config has ${after} vehicles against ${before}`)
  }
  const observedAt = options.observedAt ?? Math.floor(Date.now() / 1_000)
  const revision = createHash('sha1')
    .update(`char:${gameVersion}:${options.configVersion ?? 0}`)
    .digest('hex')
  if (GAME_VERSION.test(gameVersion)) {
    await recordVehicleRatingSnapshot({
      revision,
      gameVersion,
      observedAt,
      ratings: snapshotVehicleRatings(merged),
    })
  }
  await attachVehicleRatingHistory(merged)
  await writeAtomic(CACHE_FILE, JSON.stringify(merged))
  loaded = merged
  loadedRevision = revision
  legacyObservedAt = undefined
  revisionCheckDueAt = Date.now() + REVISION_CHECK_MS
  return { updated: true, count: after }
}

/** CPU-часть одноразовой сборки словаря; вызывается worker entry. */
export function buildVehicleDict(csv: string, wpcostRaw: string, tagsRaw: string): VehicleDict {
  const names = parseUnitsCsv(csv)
  const wpcost = JSON.parse(wpcostRaw) as Record<string, unknown>
  const unittags = JSON.parse(tagsRaw) as Record<string, unknown>
  const dict: VehicleDict = {}
  for (const [id, raw] of Object.entries(wpcost)) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const unit = raw as {
      unitClass?: unknown; country?: unknown; economicRankTankHistorical?: unknown; economicRankHistorical?: unknown
      costGold?: unknown; modifications?: unknown
    }
    if (typeof unit.unitClass !== 'string') continue
    let cls = classFromUnitClass(unit.unitClass)
    if (cls === 'T' && isLightTank(unittags[id])) cls = 'L'
    const country = typeof unit.country === 'string' ? unit.country.replace(/^country_/, '') : '?'
    const operator = operatorOf(unittags[id])
    const rank = unit.economicRankTankHistorical ?? unit.economicRankHistorical
    const groundRbBr = battleRating(rank)
    const airRbBr = (cls === 'F' || cls === 'H') ? battleRating(unit.economicRankHistorical) : undefined
    const groundRbMaxBr = (cls === 'F' || cls === 'H') && typeof rank === 'number' && groundRbBr !== undefined
      ? battleRating(rank + maxLoadoutRankOffset(unit.modifications)) : undefined
    const scoutDrone = cls === 'L' && unit.modifications !== null && typeof unit.modifications === 'object'
      && Object.hasOwn(unit.modifications, 'tank_support_ucav')
    dict[id] = {
      name: names.get(id) ?? id,
      cls,
      country,
      ...(operator !== null && operator !== country ? { operator } : {}),
      ...(groundRbBr === undefined ? {} : { groundRbBr }),
      ...(groundRbMaxBr === undefined ? {} : { groundRbMaxBr }),
      ...(airRbBr !== undefined && airRbBr !== groundRbBr ? { airRbBr } : {}),
      ...(scoutDrone ? { scoutDrone: true } : {}),
      ...(includedModifications(unit.costGold, unit.modifications) ? { modificationsIncluded: true } : {}),
    }
  }
  return dict
}

function includedModifications(price: unknown, modifications: unknown): boolean {
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0
    || modifications === null || typeof modifications !== 'object' || Array.isArray(modifications)) return false
  type Modification = { tier?: unknown; reqExp?: unknown; openCostGold?: unknown; costGold?: unknown }
  const upgrades = (Object.values(modifications) as (Modification | null)[])
    .filter((modification): modification is Modification =>
      modification !== null && typeof modification.tier === 'number' && modification.tier > 0)
  // Tier-zero cosmetics can still have RP costs. Consumables can have a per-use SL price.
  return upgrades.length > 0 && upgrades.every(modification => (modification.reqExp ?? 0) === 0
    && (modification.openCostGold ?? 0) === 0 && modification.costGold === 0)
}

function battleRating(rank: unknown): number | undefined {
  return typeof rank === 'number' && Number.isSafeInteger(rank) && rank >= 0
    ? Math.round((1 + rank / 3) * 10) / 10 : undefined
}

function maxLoadoutRankOffset(modifications: unknown): number {
  if (modifications === null || typeof modifications !== 'object') return 0
  let max = 0
  for (const modification of Object.values(modifications) as unknown[]) {
    if (modification === null || typeof modification !== 'object') continue
    const offset = (modification as { addMrank?: unknown }).addMrank
    if (typeof offset === 'number' && Number.isSafeInteger(offset)) max = Math.max(max, offset)
  }
  return max
}

function classFromUnitClass(unitClass: string): VehicleClass {
  switch (unitClass) {
    case 'exp_fighter':
    case 'exp_assault':
    case 'exp_bomber':
      return 'F'
    case 'exp_helicopter':
      return 'H'
    case 'exp_SPAA':
      return 'AA'
    case 'exp_tank':
    case 'exp_heavy_tank':
    case 'exp_tank_destroyer':
      return 'T'
    default:
      return '?' // корабли и прочее — в наземных боях не встречаются
  }
}

function operatorOf(tagsEntry: unknown): string | null {
  if (tagsEntry === null || typeof tagsEntry !== 'object') return null
  const operator = (tagsEntry as { operatorCountry?: unknown }).operatorCountry
  return typeof operator === 'string' && operator.startsWith('country_') ? operator.slice('country_'.length) : null
}

function isLightTank(tagsEntry: unknown): boolean {
  if (tagsEntry === null || typeof tagsEntry !== 'object') return false
  const tags = (tagsEntry as { tags?: Record<string, unknown> }).tags
  return tags !== undefined && tags['type_light_tank'] === true
}

/** units.csv: строки вида "id_shop";"English";... — берём английское название */
function parseUnitsCsv(csv: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const line of csv.split('\n')) {
    const m = /^"(.+?)_shop";"((?:[^"]|"")*)"/.exec(line)
    if (!m) continue
    map.set(m[1]!, m[2]!.replace(/""/g, '"'))
  }
  return map
}
