import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { config } from '../config.js'
import {
  getSiteBattleEventsBlob,
  getSiteBattleSceneRevision,
  getSiteBattleSummary,
} from '../db/index.js'
import { runWorkerTask } from '../workers/pool.js'
import { writeFileAtomic } from '../atomic-file.js'
import { ensureGameAirMap, ensureGameTacticalMap, ensureGameTacticalMaps } from '../tactical-map/index.js'
import type { Team } from '../tactical-map/model.js'
import { ensureTacticalMap, loadCachedTacticalMap, loadLocalTacticalMap } from './battle-assets.js'
import { battleBalanceLevel, enforceBattleCacheCap } from './battle-media.js'
import { fetchMissionInfo } from './mission-info.js'
import { BATTLE_SCENE_VERSION, type SceneAir, type ScenePrepareInput } from './battle-scene-core.js'

// The battle scene's orchestration (main thread): the database, the mission,
// the map and the cache. The heavy work (gunzip, thinning, gzip, drawing the
// air view) runs in worker tasks; data goes in and out as transferable
// buffers (the worker does not see the database).

const CACHE_DIR = './data/battles'
const MAX_SCENE_BYTES = 16 * 1024 * 1024
/** Concurrent scene builds: different sessions must not take the whole pool. */
const MAX_ACTIVE_BUILDS = 2
const SCENE_TIMEOUT_MS = 120_000
const AIR_MAP_TIMEOUT_MS = 60_000

type SceneRevision = NonNullable<ReturnType<typeof getSiteBattleSceneRevision>>

function sceneCacheKey(source: SceneRevision): string {
  return `${source.session_hex}-scene-v${BATTLE_SCENE_VERSION}-r${source.scene_revision}`
}

function isCurrentScene(sessionId: string, key: string): boolean {
  const current = getSiteBattleSceneRevision(sessionId)
  return current !== null && sceneCacheKey(current) === key
}

const isGzip = (data: Buffer): boolean => data.length > 2 && data[0] === 0x1f && data[1] === 0x8b
const isJpeg = (data: Buffer): boolean => data.length > 3 && data[0] === 0xff && data[1] === 0xd8

export type BattleSceneResult =
  | { status: 'ok'; sceneGzip: Buffer; air?: SceneAir | null }
  | { status: 'not_found' }
  /** The battle is parsed but has no events blob: the player falls back to a message. */
  | { status: 'no_events' }
  /** Every scene build slot is busy; the client retries in a few seconds. */
  | { status: 'busy' }

const inflightScenes = new Map<string, Promise<BattleSceneResult>>()
const inflightAirMaps = new Map<string, Promise<{ data: Buffer; mime: 'image/jpeg' } | null>>()
let activeBuilds = 0

async function readOptional(file: string): Promise<Buffer | null> {
  try {
    return await readFile(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function readCachedScene(file: string): Promise<Buffer | null> {
  if (!config.battleCacheEnabled) return null
  const data = await readOptional(file)
  return data && data.byteLength <= MAX_SCENE_BYTES && isGzip(data) ? data : null
}

/** A null marker records a scene with no air view. An absent marker requires rebuilding. */
async function readSceneAir(key: string): Promise<SceneAir | null | undefined> {
  const data = await readOptional(path.join(CACHE_DIR, `${key}-air.json`))
  if (!data || data.byteLength > 4096) return undefined
  try {
    const air = JSON.parse(data.toString('utf8')) as SceneAir | null
    if (air === null) return null
    const { x0, z0, x1, z1 } = air.view
    const valid = [x0, z0, x1, z1].every((n) => typeof n === 'number' && Number.isFinite(n)) &&
      x1 > x0 && z1 > z0 && x1 - x0 <= 200_000 && z1 - z0 <= 200_000 && (air.team === 'A' || air.team === 'B')
    return valid ? { view: { x0, z0, x1, z1 }, team: air.team } : undefined
  } catch {
    return undefined
  }
}

/**
 * The battle scene for the player: gzip JSON (BattleScene in
 * battle-scene-core.ts). Reads the database only; the result is cached in
 * data/battles/ under the shared LRU cap. Parallel requests for the same
 * revision are merged.
 */
export async function buildBattleSceneGzip(sessionId: string): Promise<BattleSceneResult> {
  const source = getSiteBattleSceneRevision(sessionId)
  return source ? buildSceneGzip(sessionId, source, true) : { status: 'not_found' }
}

async function buildSceneGzip(sessionId: string, source: SceneRevision, reuseScene: boolean): Promise<BattleSceneResult> {
  // Ingest and maintenance can commit while a worker renders. An older build
  // can only publish its own files, even if the commit occurred during rename.
  const key = sceneCacheKey(source)
  const file = path.join(CACHE_DIR, `${key}.json.gz`)
  const cached = reuseScene ? await readCachedScene(file) : null
  if (!isCurrentScene(sessionId, key)) return { status: 'busy' }
  if (cached) return { status: 'ok', sceneGzip: cached }

  const existing = inflightScenes.get(key)
  if (existing) return existing
  if (activeBuilds >= MAX_ACTIVE_BUILDS) return { status: 'busy' }

  activeBuilds += 1
  const job = (async (): Promise<BattleSceneResult> => {
    const summary = getSiteBattleSummary(sessionId)
    if (!summary) return { status: 'not_found' }
    const blob = getSiteBattleEventsBlob(sessionId)
    if (!isCurrentScene(sessionId, key)) return { status: 'busy' }
    if (!blob || blob.byteLength === 0) return { status: 'no_events' }

    const battle = summary.battle
    const balanceLevel = battleBalanceLevel(battle.start_time)
    // Maps drawn from the game client first: their view is the scene's world rect. Either may fail
    // alone: without the ground maps the scene falls back to a snapshot and the air view takes its
    // perspective from the air map's bases; without the air map there is no air view.
    const [gameMaps, airMap] = battle.mission_settings
      ? await Promise.all([
          ensureGameTacticalMaps(battle.mission_settings, { balanceLevel, size: SCENE_MAP_SIZE, priority: 'interactive' }).catch(() => null),
          ensureGameAirMap(battle.mission_settings, { balanceLevel, priority: 'interactive' }).catch(() => null),
        ])
      : [null, null]
    const mission = gameMaps
      ? { area: gameMaps.A.meta.view, zones: gameMaps.A.meta.zones }
      : battle.mission_settings
        ? await fetchMissionInfo(battle.mission_settings, 'interactive').catch(() => null)
        : null
    // The map covers the mission's battleArea: without it no map is needed,
    // and the player draws a grid and zones.
    const mapSnapshot = !gameMaps && mission?.area
      ? (await ensureTacticalMap(battle.mission_name).catch(() => null)) !== null
      : false
    const mapAvailable = gameMaps !== null || mapSnapshot || Boolean(
      mission?.area && await loadLocalTacticalMap(battle.level).catch(() => null),
    )
    const botSlots = new Map(
      summary.players.flatMap((player) => (player.bot_user_id ? [[player.bot_user_id, player.user_id] as const] : [])),
    )

    const scene: ScenePrepareInput = {
      sessionId: battle.session_id,
      revision: source.scene_revision,
      missionName: battle.mission_name,
      gameMode: battle.game_mode,
      startTime: battle.start_time,
      durationSec: battle.duration_sec,
      teamWon: battle.team_won,
      missionArea: mission?.area ?? null,
      ...(mission ? { missionZones: mission.zones.map(({ letter, x, z }) => ({ name: letter, x, z })) } : {}),
      mapAvailable,
      mapSnapshot,
      mapSpawns: gameMaps?.A.meta.spawns ?? null,
      level: battle.level,
      // Team ≤ 0 is unknown; a paired bot slot's tracks belong to its player.
      players: summary.players
        .filter((player) => player.user_id !== '' && player.team > 0 && !botSlots.has(player.user_id))
        .map((player) => ({
          userId: player.user_id,
          // A slot the AI drove keeps the player's nick in slot_nick (player-events.ts)
          nick: player.slot_nick ?? player.nick,
          team: player.team,
          clanTag: player.clan_tag || null,
        })),
      botSlots: [...botSlots],
    }
    const air = airMap
      ? { view: airMap.spec.view, spawns: airMap.spec.spawns, paddingPercent: config.heatmapOptions.airPaddingPercent }
      : null

    // An exact ArrayBuffer, no SharedArrayBuffer branch: a copy of just the slice.
    const eventsAb = new ArrayBuffer(blob.byteLength)
    new Uint8Array(eventsAb).set(blob)
    const prepared = await runWorkerTask(
      { kind: 'prepare-scene', input: { eventsBlob: eventsAb, scene, air } },
      { priority: 'interactive', timeoutMs: SCENE_TIMEOUT_MS, transferList: [eventsAb] },
    )
    if (!isCurrentScene(sessionId, key)) return { status: 'busy' }
    const sceneGzip = Buffer.from(prepared.scene)
    // The air view before the scene that names it (map.png?kind=air draws from it). Like the PNG
    // artifacts: saved even with the read cache disabled, atomically, under the shared LRU cap.
    await writeFileAtomic(path.join(CACHE_DIR, `${key}-air.json`), JSON.stringify(prepared.air)).catch(() => undefined)
    if (sceneGzip.byteLength <= MAX_SCENE_BYTES) {
      await writeFileAtomic(file, sceneGzip).catch(() => undefined)
      await enforceBattleCacheCap(sceneGzip.byteLength).catch(() => undefined)
    }
    return isCurrentScene(sessionId, key) ? { status: 'ok', sceneGzip, air: prepared.air } : { status: 'busy' }
  })().finally(() => {
    activeBuilds -= 1
    inflightScenes.delete(key)
  })
  inflightScenes.set(key, job)
  return job
}

/** The scene's map size: the player's canvas scales it. */
const SCENE_MAP_SIZE = 1400

/**
 * The scene's air view as a JPEG: drawn on its first request (a worker task,
 * single-flight per session) from the view the scene build saved, then read
 * from the cache. A browser may keep a scene whose files the LRU evicted: the
 * scene is built again then.
 */
async function loadSceneAirMap(
  sessionId: string,
  source: SceneRevision,
  battle: { mission_settings: string; start_time: number },
): Promise<{ data: Buffer; mime: 'image/jpeg' } | null> {
  const key = sceneCacheKey(source)
  const image = path.join(CACHE_DIR, `${key}-air.jpg`)
  const cached = config.battleCacheEnabled ? await readOptional(image) : null
  if (!isCurrentScene(sessionId, key)) return null
  if (cached && isJpeg(cached)) return { data: cached, mime: 'image/jpeg' }
  let job = inflightAirMaps.get(key)
  if (!job) {
    job = (async () => {
      try {
        let air = await readSceneAir(key)
        if (air === undefined) {
          const scene = await buildSceneGzip(sessionId, source, false)
          if (scene.status !== 'ok') return null
          air = scene.air
        }
        if (!air || !isCurrentScene(sessionId, key)) return null
        const map = await ensureGameAirMap(battle.mission_settings, { balanceLevel: battleBalanceLevel(battle.start_time), priority: 'interactive' })
        if (!map) return null
        const jpeg = Buffer.from(await runWorkerTask(
          { kind: 'compose-tactical-map', input: { map, view: air.view, size: SCENE_MAP_SIZE, team: air.team } },
          { priority: 'interactive', timeoutMs: AIR_MAP_TIMEOUT_MS },
        ))
        if (!isCurrentScene(sessionId, key)) return null
        await writeFileAtomic(image, jpeg).catch(() => undefined)
        await enforceBattleCacheCap(jpeg.byteLength).catch(() => undefined)
        return isCurrentScene(sessionId, key) ? { data: jpeg, mime: 'image/jpeg' as const } : null
      } catch (error) {
        console.warn(`[maps] air view ${source.session_hex}: ${error instanceof Error ? error.message : String(error)}`)
        return null
      } finally {
        inflightAirMaps.delete(key)
      }
    })()
    inflightAirMaps.set(key, job)
  }
  return job
}

/**
 * The battle's map for the player; null when there is none. kind "air": the
 * scene's air view (loadSceneAirMap). With `team` (the scene's map.team) the
 * game-file ground map of that perspective, built on a miss (a worker task,
 * single-flight); otherwise only from disk: the wt-tools snapshot is
 * downloaded by the scene build, and the player asks for the map only when the
 * scene announced it.
 */
export async function loadBattleSceneMap(
  sessionId: string,
  team: Team | null = null,
  kind: 'ground' | 'air' = 'ground',
  revision?: string,
): Promise<{ data: Buffer; mime: 'image/png' | 'image/jpeg' } | null> {
  const source = getSiteBattleSceneRevision(sessionId)
  if (!source || (revision !== undefined && revision !== source.scene_revision)) return null
  const summary = getSiteBattleSummary(sessionId)
  if (!summary) return null
  const battle = summary.battle
  const key = sceneCacheKey(source)
  if (kind === 'air') {
    if (!battle.mission_settings || !isCurrentScene(sessionId, key)) return null
    return loadSceneAirMap(sessionId, source, { mission_settings: battle.mission_settings, start_time: battle.start_time })
  }
  if (team) {
    if (!battle.mission_settings) return null
    const map = await ensureGameTacticalMap(battle.mission_settings, {
      team,
      balanceLevel: battleBalanceLevel(battle.start_time),
      size: SCENE_MAP_SIZE,
      priority: 'interactive',
    }).catch(() => null)
    // The requested scene is in the game map's view. A snapshot covers the mission area.
    return map && isCurrentScene(sessionId, key) ? { data: map.image, mime: map.mime } : null
  }
  const snapshot = (await loadCachedTacticalMap(battle.mission_name).catch(() => null))
    ?? (await loadLocalTacticalMap(battle.level).catch(() => null))
  return snapshot && isCurrentScene(sessionId, key) ? { data: snapshot, mime: 'image/png' } : null
}
