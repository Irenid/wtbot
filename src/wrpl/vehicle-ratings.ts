import { randomUUID } from 'node:crypto'
import { link, readdir, readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { writeFileAtomic } from '../atomic-file.js'
import { validBattleRating } from '../clan-season.js'
import type { VehicleDict, VehicleInfo } from './vehicles.js'

// Ground RB base BR, or [base BR, highest aircraft loadout BR].
export type VehicleRating = number | readonly [number, number]
type Ratings = Readonly<Record<string, VehicleRating>>
export type VehicleBrOf = (id: string) => number | undefined
export type VehicleRatingOf = (id: string) => VehicleRating | undefined
export type VersionedVehicleRatings = Readonly<Record<string, Ratings>>

export const VEHICLE_RATING_DIRECTORY = './data/wt-vehicle-ratings'
const ARCHIVE = 'archive.json'
const REVISION = /^[a-f0-9]{40}$/
export const GAME_VERSION = /^\d+\.\d+\.\d+\.\d+$/

export interface VehicleRatingSnapshot {
  revision: string
  gameVersion: string
  observedAt: number
  ratings: Ratings
}

interface History {
  snapshots: readonly VehicleRatingSnapshot[]
  byVersion: ReadonlyMap<string, readonly VehicleRatingSnapshot[]>
  archive: VersionedVehicleRatings
}

// The live dictionary stays a plain ID-to-info object on disk, over HTTP and in worker messages.
const historyOf = new WeakMap<VehicleDict, History>()
let cached: { directory: string; stamp: string; history: Promise<History> } | undefined
const NO_RATINGS: Ratings = Object.freeze({})

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validBr(value: unknown): value is number {
  return typeof value === 'number' && validBattleRating(value)
}

function isRatings(value: unknown): value is Ratings {
  return isRecord(value) && Object.keys(value).length > 0 && Object.values(value).every(rating =>
    validBr(rating) || (Array.isArray(rating) && rating.length === 2
      && validBr(rating[0]) && validBr(rating[1]) && rating[1] >= rating[0]))
}

function parseArchive(value: unknown): VersionedVehicleRatings {
  if (!isRecord(value) || !Object.entries(value).every(([version, ratings]) => GAME_VERSION.test(version) && isRatings(ratings))) {
    throw new Error('Invalid vehicle BR archive')
  }
  return value as VersionedVehicleRatings
}

async function optionalRead<T>(file: string, parse: (value: unknown) => T): Promise<T | undefined> {
  try {
    return parse(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function readHistory(directory: string): Promise<History> {
  const files = (await readdir(directory)).filter(file => REVISION.test(path.basename(file, '.json')) && file.endsWith('.json'))
  const archive = await optionalRead(path.join(directory, ARCHIVE), parseArchive) ?? {}
  const snapshots: VehicleRatingSnapshot[] = []
  for (const file of files) {
    const snapshot = await optionalRead(path.join(directory, file), (value): VehicleRatingSnapshot => {
      const { revision, gameVersion, observedAt, ratings } = isRecord(value) ? value : {}
      if (revision !== path.basename(file, '.json') || typeof gameVersion !== 'string' || !GAME_VERSION.test(gameVersion)
        || typeof observedAt !== 'number' || !Number.isSafeInteger(observedAt) || observedAt <= 0
        || !isRatings(ratings)) throw new Error(`Invalid vehicle BR snapshot: ${file}`)
      return { revision, gameVersion, observedAt, ratings }
    })
    if (snapshot) snapshots.push(snapshot)
  }
  snapshots.sort((a, b) => a.observedAt - b.observedAt || a.revision.localeCompare(b.revision))
  const byVersion = new Map<string, VehicleRatingSnapshot[]>()
  for (const snapshot of snapshots) {
    const versions = byVersion.get(snapshot.gameVersion) ?? []
    versions.push(snapshot)
    byVersion.set(snapshot.gameVersion, versions)
  }
  return { snapshots, byVersion, archive }
}

/** Bind the history to the dictionary loaded in this process. File publication invalidates each worker's cache. */
export async function attachVehicleRatingHistory(vehicles: VehicleDict, directory = VEHICLE_RATING_DIRECTORY): Promise<VehicleDict> {
  const absolute = path.resolve(directory)
  const info = await stat(absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!info) return vehicles
  const stamp = `${info.ino}:${info.mtimeMs}`
  if (cached?.directory !== absolute || cached.stamp !== stamp) {
    const history = readHistory(absolute)
    cached = { directory: absolute, stamp, history }
  }
  const { history } = cached
  try {
    const index = await history
    if (index.snapshots.length || Object.keys(index.archive).length) historyOf.set(vehicles, index)
  } catch (error) {
    if (cached?.history === history) cached = undefined
    throw error
  }
  return vehicles
}

function ratingsAt(vehicles: VehicleDict, at: number | undefined, gameVersion: string | null | undefined): Ratings | undefined {
  const history = at === undefined ? undefined : historyOf.get(vehicles)
  if (!history || at === undefined) return undefined
  if (gameVersion && GAME_VERSION.test(gameVersion)) {
    const observations = history.byVersion.get(gameVersion)
    const observed = observations?.findLast(snapshot => snapshot.observedAt <= at)
    // Exact-version data can describe a replay even if it was archived after the replay.
    return observed?.ratings ?? (Object.hasOwn(history.archive, gameVersion) ? history.archive[gameVersion] : undefined)
      ?? observations?.[0]?.ratings ?? NO_RATINGS
  }
  return history.snapshots.findLast(snapshot => snapshot.observedAt <= at)?.ratings ?? NO_RATINGS
}

export function vehicleBrOf(vehicles: VehicleDict, at?: number, gameVersion?: string | null): VehicleBrOf {
  const ratings = ratingsAt(vehicles, at, gameVersion)
  if (ratings === undefined) return id => vehicles[id]?.groundRbBr
  return id => {
    const rating = Object.hasOwn(ratings, id) ? ratings[id] : undefined
    return typeof rating === 'number' ? rating : rating?.[0]
  }
}

/** Use the replay patch's loadout ceiling where the source records one. */
export function vehicleRatingOf(vehicles: VehicleDict, at?: number, gameVersion?: string | null): VehicleRatingOf {
  const ratings = ratingsAt(vehicles, at, gameVersion)
  if (ratings !== undefined) return id => Object.hasOwn(ratings, id) ? ratings[id] : undefined
  return id => {
    const info = Object.hasOwn(vehicles, id) ? vehicles[id] : undefined
    const base = info?.groundRbBr
    const maximum = info?.groundRbMaxBr
    return base === undefined || maximum === undefined ? base : [base, maximum]
  }
}

export function hasVehicleRatingVersion(vehicles: VehicleDict, gameVersion: string): boolean {
  const history = historyOf.get(vehicles)
  return history !== undefined && (history.byVersion.has(gameVersion) || Object.hasOwn(history.archive, gameVersion))
}

export function hasVehicleRatingRevision(vehicles: VehicleDict, revision: string): boolean {
  return historyOf.get(vehicles)?.snapshots.some(snapshot => snapshot.revision === revision) === true
}

/** Historical validation uses the contemporaneous base and aircraft loadout bounds. */
export function vehicleCatalogAt(vehicles: VehicleDict, at: number, gameVersion?: string | null): VehicleDict {
  const ratings = ratingsAt(vehicles, at, gameVersion)
  if (ratings === undefined) return vehicles
  return Object.fromEntries(Object.entries(vehicles).map(([id, { groundRbBr, groundRbMaxBr, ...info }]) => {
    const historical = Object.hasOwn(ratings, id) ? ratings[id] : undefined
    const value: VehicleInfo = { ...info }
    if (typeof historical === 'number') value.groundRbBr = historical
    else if (historical) [value.groundRbBr, value.groundRbMaxBr] = historical
    return [id, value]
  }))
}

/** Keep equipment outcomes for different BRs of the same vehicle separate. */
export function vehicleRatingKey(id: string | number, br: number | undefined): string {
  return br === undefined ? String(id) : `${id}@${br}`
}

/** A one-step BR change leaves roughly half the weight of an otherwise comparable observation. */
export function vehicleBrSimilarity(before: number | undefined, current: number | undefined): number {
  return before === undefined || current === undefined ? 1 : 1 / (1 + 3 * Math.abs(before - current))
}

export function snapshotVehicleRatings(vehicles: VehicleDict): Ratings {
  const ratings: Record<string, VehicleRating> = Object.create(null) as Record<string, VehicleRating>
  for (const [id, { groundRbBr, groundRbMaxBr }] of Object.entries(vehicles)) {
    if (!validBr(groundRbBr)) continue
    ratings[id] = validBr(groundRbMaxBr) && groundRbMaxBr >= groundRbBr
      ? [groundRbBr, groundRbMaxBr] : groundRbBr
  }
  return ratings
}

/** Revision files are immutable and independent of the current dictionary and imported archive. */
export async function recordVehicleRatingSnapshot(snapshot: VehicleRatingSnapshot, directory = VEHICLE_RATING_DIRECTORY): Promise<void> {
  const { revision, gameVersion, observedAt, ratings } = snapshot
  if (!REVISION.test(revision) || !GAME_VERSION.test(gameVersion)
    || !Number.isSafeInteger(observedAt) || observedAt <= 0 || !isRatings(ratings)) throw new Error('Invalid vehicle BR snapshot')
  const file = path.join(directory, `${revision}.json`)
  const exists = await stat(file).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false
    throw error
  })
  if (exists) return
  const staged = `${file}.${randomUUID()}.tmp`
  await writeFileAtomic(staged, JSON.stringify(snapshot))
  try {
    // A racing refresh can publish the same revision. Keep the first complete observation.
    await link(staged, file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
  } finally {
    await rm(staged, { force: true })
  }
}

export async function readVehicleRatingArchive(file: string): Promise<VersionedVehicleRatings> {
  return parseArchive(JSON.parse(await readFile(file, 'utf8')))
}

export async function importVehicleRatingArchive(archive: VersionedVehicleRatings, directory = VEHICLE_RATING_DIRECTORY): Promise<number> {
  const file = path.join(directory, ARCHIVE)
  const existing = await optionalRead(file, parseArchive) ?? {}
  const merged = { ...existing }
  for (const [version, ratings] of Object.entries(archive)) {
    const previous = existing[version]
    // Re-importing a base-only catalog must preserve a known loadout ceiling for that same BR.
    merged[version] = Object.fromEntries(Object.entries(ratings).map(([id, br]) => {
      const old = previous?.[id]
      return [id, typeof br === 'number' && typeof old !== 'number' && old?.[0] === br ? old : br]
    }))
  }
  await writeFileAtomic(file, JSON.stringify(merged))
  return Object.keys(merged).length
}
