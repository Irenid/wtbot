import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { stageAt } from '../clan-season.js'
import { getScoutMissionCatalog, getScoutPositionBattles, getScoutStages, scoutPositionReplayReader, type ScoutMissionRow } from '../db/index.js'
import { botText, type Locale } from '../i18n/index.js'
import { GameFiles, TACTICAL_MAP_SOURCES } from '../tactical-map/game-files.js'
import { buildTacticalMapModel, type TacticalMapModel, type Team } from '../tactical-map/model.js'
import { balanceBucket, balanceLevelOfBr } from '../tactical-map/perspective.js'
import { LABEL_FONT_FILE, TACTICAL_MAP_VERSION, tacticalMapSpec, type TacticalMapMeta } from '../tactical-map/spec.js'
import { decodeEventsPayload } from '../wrpl/events-codec.js'
import type { ReplayEvents } from '../wrpl/replay-events.js'
import { loadCachedVehicleDict, vehicleInfo } from '../wrpl/vehicles.js'
import { findWarThunderGameDir } from '../wrpl/wt-fonts.js'
import type { ScoutLocalMapEvidence } from './feed.js'
import type { ScoutClass } from './model.js'
import { scoutPositionMapSvg } from './position-map.js'
import { resolveScoutPositionMission, type ScoutPositionGeometry } from './position-mission.js'
import { extractScoutPositionHistory, predictScoutPositions, type ScoutPositionForecast, type ScoutPositionHistory } from './positions.js'

export interface ScoutMissionContextInput {
  dbPath: string
  br: number | null
  missionLines: readonly string[]
  localMap: ScoutLocalMapEvidence | null
}

export interface ScoutPositionsInput extends ScoutMissionContextInput {
  now: number
  squadronTags: readonly string[]
  players: Parameters<typeof predictScoutPositions>[0]['players']
  expectedClasses: Partial<Record<ScoutClass, number>>
  locale: Locale
}

export interface ScoutPositionsDisplay {
  mission: string
  title: string
  source: 'scoreboard' | 'local'
  enemySide?: Team | null
  grid: ScoutPositionGeometry['ground']['grid']
  forecast: ScoutPositionForecast
  image: ArrayBuffer | null
}

const CATALOG_TTL_MS = 5 * 60_000
const MAX_POSITION_BATTLES = 10_000
const MAX_CACHED_POSITION_BATTLES = 6_000
const MAX_CACHED_GEOMETRIES = 512
const MAP_CACHE_DIR = './data/maps/game'
const MAX_CACHED_IMAGE_BYTES = 2 * 1024 * 1024
const MAP_BACKGROUND_SIZE = 480
const MISSION_PATH = /^gamedata\/missions\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.blk$/

type MappedMission = ScoutPositionGeometry & { model: TacticalMapModel | null; exactBucket: boolean }
interface CachedGroundMap { meta: TacticalMapMeta; image: string }
interface MapSource {
  at: number
  signature: string
  files: GameFiles | null
  geometry: Map<string, MappedMission | null>
  local: Map<string, CachedGroundMap[]> | null
}

let cachedCatalog: { path: string; at: number; rows: ScoutMissionRow[] } | null = null
let cachedMaps: MapSource | null = null
const replayCache = new Map<string, { at: number; records: Map<string, ScoutPositionHistory | null> }>()

function missionCatalog(database: DatabaseSync, databasePath: string): ScoutMissionRow[] {
  if (cachedCatalog?.path === databasePath && Date.now() - cachedCatalog.at < CATALOG_TTL_MS) return cachedCatalog.rows
  const rows = getScoutMissionCatalog(database).filter(row => MISSION_PATH.test(row.mission))
  cachedCatalog = { path: databasePath, at: Date.now(), rows }
  return rows
}

async function mapSource(): Promise<MapSource> {
  if (cachedMaps && Date.now() - cachedMaps.at < CATALOG_TTL_MS) return cachedMaps
  const gameDir = await findWarThunderGameDir()
  let files: GameFiles | null = null
  let assetStamp = 'no-client'
  for (const directory of [gameDir, path.resolve('data/wt-game')]) {
    if (!directory) continue
    try {
      const archives = [TACTICAL_MAP_SOURCES.missions, TACTICAL_MAP_SOURCES.config]
      const stamps = archives.map(file => statSync(path.join(directory, file))).map(s => `${s.mtimeMs}:${s.size}`)
      files = new GameFiles(directory)
      assetStamp = [directory, ...stamps].join('|')
      break
    } catch {
      // A cached tactical map can still supply ground geometry.
    }
  }
  cachedMaps = { at: Date.now(), signature: assetStamp, files, geometry: new Map(), local: null }
  return cachedMaps
}

function cachedGroundMaps(source: MapSource): Map<string, CachedGroundMap[]> {
  if (source.local) return source.local
  const local = new Map<string, CachedGroundMap[]>()
  source.local = local
  let names: string[]
  try {
    names = readdirSync(MAP_CACHE_DIR)
  } catch {
    return local
  }
  for (const name of names.filter(name => /-[AB]-r\d+-\d+-[a-f0-9]{12}\.json$/.test(name)).slice(0, 2048)) {
    try {
      const filename = path.join(MAP_CACHE_DIR, name)
      if (statSync(filename).size > 256 * 1024) continue
      const meta = JSON.parse(readFileSync(filename, 'utf8')) as TacticalMapMeta
      if (meta.version !== TACTICAL_MAP_VERSION || !MISSION_PATH.test(meta.mission)
        || ![meta.view?.x0, meta.view?.x1, meta.view?.z0, meta.view?.z1, meta.grid?.step, meta.grid?.zeroX, meta.grid?.zeroZ].every(Number.isFinite)
        || meta.view.x1 <= meta.view.x0 || meta.view.z1 <= meta.view.z0 || meta.grid.step <= 0
        || !Array.isArray(meta.spawns) || !Array.isArray(meta.zones)) continue
      const matches = local.get(meta.mission) ?? []
      matches.push({ meta, image: filename.replace(/\.json$/, '.jpg') })
      local.set(meta.mission, matches)
    } catch {
      // Ignore missing or interrupted cache entries.
    }
  }
  return local
}

function geometryFor(source: MapSource, mission: string, bucket: number): MappedMission | null {
  const key = `${mission}:${bucket}`
  if (source.geometry.has(key)) return source.geometry.get(key) ?? null
  if (source.geometry.size >= MAX_CACHED_GEOMETRIES) source.geometry.delete(source.geometry.keys().next().value!)
  let result: MappedMission | null = null
  const read = (archive: string, name: string) => source.files?.blk(archive, name) ?? null
  try {
    if (source.files) {
      const ground = buildTacticalMapModel(mission, read, { kind: 'tank', difficulty: 'realistic', balanceLevel: bucket })
      let air = null
      try {
        air = buildTacticalMapModel(mission, read, { kind: 'air', difficulty: 'realistic', balanceLevel: bucket })
      } catch {
        // The ground prediction can stand on its own.
      }
      const bounds = [ground.view, ground.texture.rect, ...(air ? [air.view, air.texture.rect] : [])]
      result = { ground, air, bounds, model: ground, exactBucket: true }
    }
  } catch {
    // Archived map metadata is a ground-only fallback when the client is unavailable.
  }
  if (!result) {
    const cached = cachedGroundMaps(source).get(mission) ?? []
    const meta = (cached.find(entry => entry.meta.balanceLevel === bucket) ?? cached[0])?.meta
    if (meta) {
      const grid = { ...meta.grid, sizeX: meta.view.x1 - meta.view.x0, sizeZ: meta.view.z1 - meta.view.z0 }
      result = { ground: { ...meta, grid }, air: null, bounds: [meta.view], model: null, exactBucket: meta.balanceLevel === bucket }
    }
  }
  source.geometry.set(key, result)
  return result
}

function resolveMissionContext(database: DatabaseSync, input: ScoutMissionContextInput, source: MapSource | null, bucket: number, exact = false) {
  return resolveScoutPositionMission(input.missionLines, missionCatalog(database, input.dbPath), input.localMap, item => {
    const geometry = source && geometryFor(source, item.mission, bucket)
    return !exact || (geometry?.exactBucket && input.br !== null) ? geometry : null
  })
}

/** Verify the mission and any local side evidence without reading histories or rasterizing a map. */
export async function readScoutMissionContext(input: ScoutMissionContextInput): Promise<{ mission: string; enemySide: Team | null } | null> {
  if (!input.missionLines.length && input.localMap === null) return null
  const source = input.localMap === null ? null : await mapSource()
  const bucket = input.br === null ? 26 : balanceBucket(balanceLevelOfBr(input.br))
  using database = new DatabaseSync(input.dbPath, { readOnly: true })
  database.exec('PRAGMA busy_timeout = 5000;')
  const resolved = resolveMissionContext(database, input, source, bucket, true)
  return resolved ? { mission: resolved.mission.mission, enemySide: resolved.enemySide } : null
}

/** Context training uses spawn geometry for the exact BR bucket, including cached geometry. */
export async function readScoutGroundGeometry(br: number): Promise<(mission: string) => ScoutPositionGeometry['ground'] | null> {
  const source = await mapSource()
  const bucket = balanceBucket(balanceLevelOfBr(br))
  return (mission) => {
    if (!MISSION_PATH.test(mission)) return null
    const geometry = geometryFor(source, mission, bucket)
    return geometry?.exactBucket ? geometry.ground : null
  }
}

function historyFor(
  database: DatabaseSync,
  input: ScoutPositionsInput,
  mission: string,
  source: MapSource,
  classOf: Parameters<typeof extractScoutPositionHistory>[5],
  fallback: MappedMission,
): ScoutPositionHistory[] {
  const stages = getScoutStages(database)
  const olderThan = input.localMap === null ? input.now : Math.min(input.now, Math.floor(input.localMap.capturedAt / 1000))
  const battles = getScoutPositionBattles(mission, olderThan, MAX_POSITION_BATTLES, database)
  const key = `${input.dbPath}|${source.signature}|${mission}`
  const cached = replayCache.get(key)
  const past = cached && Date.now() - cached.at < CATALOG_TTL_MS ? cached.records : null
  const records = new Map<string, ScoutPositionHistory | null>()
  const history: ScoutPositionHistory[] = []
  const readReplay = scoutPositionReplayReader(database)
  for (const battle of battles) {
    const replayKey = `${battle.sessionId}:${battle.availableAt}`
    let record = past?.get(replayKey)
    if (record === undefined) {
      record = null
      const sourceReplay = readReplay(battle.sessionId)
      if (sourceReplay) {
        try {
          const br = stageAt(stages, battle.startTime)?.maxBr ?? null
          const bucket = br === null ? 26 : balanceBucket(balanceLevelOfBr(br))
          const maps = geometryFor(source, mission, bucket) ?? fallback
          const replay = decodeEventsPayload(sourceReplay.blob) as ReplayEvents
          record = extractScoutPositionHistory(replay, sourceReplay.roster, maps.ground, maps.air, br, classOf)
        } catch {
          // A corrupt or obsolete replay cannot suppress the other tracks.
        }
      }
    }
    records.set(replayKey, record)
    if (record) history.push(record)
  }
  replayCache.delete(key)
  if (records.size <= MAX_CACHED_POSITION_BATTLES) {
    let total = [...replayCache.values()].reduce((n, item) => n + item.records.size, records.size)
    while (replayCache.size > 0 && total > MAX_CACHED_POSITION_BATTLES) {
      const first = replayCache.keys().next().value!
      total -= replayCache.get(first)!.records.size
      replayCache.delete(first)
    }
    replayCache.set(key, { at: past && cached ? cached.at : Date.now(), records })
  }
  return history
}

function readCachedBackground(entry: CachedGroundMap | undefined): Buffer | null {
  if (!entry) return null
  try {
    return statSync(entry.image).size <= MAX_CACHED_IMAGE_BYTES ? readFileSync(entry.image) : null
  } catch {
    return null
  }
}

async function mapBackgrounds(source: MapSource, geometry: MappedMission, mission: string, bucket: number, forecast: ScoutPositionForecast): Promise<Partial<Record<Team, string>>> {
  const backgrounds: Partial<Record<Team, string>> = {}
  const show = forecast.alternatives.filter(side => side.horizons.some(h => h.sectors.length > 0))
  if (show.length === 0) return backgrounds
  const files = source.files
  const spec = files && geometry.model ? tacticalMapSpec(geometry.model, bucket, name => {
    try {
      return files.file(TACTICAL_MAP_SOURCES.icons, `gameuiskin/${name}.svg`)?.toString('utf8')
    } catch {
      return undefined
    }
  }) : null
  const renderer = spec ? await import('../tactical-map/build.js').catch(() => null) : null
  for (const { side } of show) {
    const viewer: Team = side === 'A' ? 'B' : 'A'
    try {
      const cached = (cachedGroundMaps(source).get(mission) ?? []).filter(entry => entry.meta.team === viewer
        && entry.meta.balanceLevel === bucket && JSON.stringify(entry.meta.view) === JSON.stringify(geometry.ground.view))
        .sort((a, b) => Math.abs(a.meta.size - MAP_BACKGROUND_SIZE) - Math.abs(b.meta.size - MAP_BACKGROUND_SIZE))[0]
      let image = readCachedBackground(cached)
      if (!image && files && spec && renderer) {
        const picture = renderer.composeTacticalMap(spec, {
          gameDir: files.dir, size: MAP_BACKGROUND_SIZE, team: viewer,
          fontFile: path.resolve('data/fonts', LABEL_FONT_FILE),
        })
        image = renderer.encodeMapImage(picture, 'jpeg', 82)
      }
      if (image) backgrounds[side] = `data:image/jpeg;base64,${image.toString('base64')}`
    } catch {
      // The map overlays can still be drawn on the coordinate grid.
    }
  }
  return backgrounds
}

/** Reads the mission's archived tracks and produces a small result for the Discord reply. */
export async function readScoutPositions(
  input: ScoutPositionsInput,
  rasterize: (svg: string, fontFiles: string[]) => Promise<ArrayBuffer>,
): Promise<ScoutPositionsDisplay | null> {
  if (input.missionLines.length === 0 && input.localMap === null) return null
  const source = await mapSource()
  const bucket = input.br === null ? 26 : balanceBucket(balanceLevelOfBr(input.br))
  const db = new DatabaseSync(input.dbPath, { readOnly: true })
  let result: Omit<ScoutPositionsDisplay, 'image'>
  let maps: MappedMission
  try {
    db.exec('PRAGMA busy_timeout = 5000;')
    const resolved = resolveMissionContext(db, input, source, bucket)
    if (!resolved) return null
    const missionMaps = geometryFor(source, resolved.mission.mission, bucket)
    if (!missionMaps) return null
    maps = missionMaps
    const dict = await loadCachedVehicleDict()
    const classOf = (vehicleId: string) => vehicleInfo(dict, vehicleId).cls
    const history = historyFor(db, input, resolved.mission.mission, source, classOf, maps)
    const forecast = predictScoutPositions({
      history, groundMap: maps.ground, airMap: maps.air, br: input.br, enemySide: resolved.enemySide,
      squadronTags: input.squadronTags, players: input.players, expectedClasses: input.expectedClasses, classOf,
    })
    if (!forecast.alternatives.some(side => side.horizons.some(h => h.sectors.length || h.players.some(p => p.cells.length) || h.air.some(a => a.sectors.length)))) return null
    result = { mission: resolved.mission.mission, title: resolved.mission.title, source: resolved.source,
      enemySide: maps.exactBucket && input.br !== null ? resolved.enemySide : null, grid: maps.ground.grid, forecast }
  } finally {
    db.close()
  }
  let image: ArrayBuffer | null = null
  try {
    const backgrounds = await mapBackgrounds(source, maps, result.mission, bucket, result.forecast)
    const svg = scoutPositionMapSvg(result.forecast, maps.ground, backgrounds, botText(input.locale).scout.positions)
    image = svg ? await rasterize(svg, []) : null
  } catch (error) {
    console.warn('[scout] could not render the positions map:', error)
  }
  return { ...result, image }
}
