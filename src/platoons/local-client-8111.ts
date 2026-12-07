import { readResponseJson } from '../http-response.js'
import type { ScoutLocalMapEvidence } from '../scout/feed.js'
import type { Team } from '../tactical-map/model.js'
import { plainClanTag } from '../wrpl/render-battle.js'
import type { SetupMatchObservation } from './setup-match-context.js'

export const LOCAL_WT_DEFAULT_ORIGIN = 'http://127.0.0.1:8111'
const LOCAL_FETCH_TIMEOUT_MS = 2_000
const LOCAL_JSON_MAX_BYTES = 1 * 1024 * 1024
const TELEMETRY_TTL_SEC = 20 * 60
const MAX_STORED_CLANS = 64

export interface LocalMapInfo {
  valid: boolean
  mapGeneration: number
  bounds: { x0: number; z0: number; x1: number; z1: number }
  grid: { zeroX: number; zeroZ: number; sizeX: number; sizeZ: number; stepX: number; stepZ: number }
}

export interface LocalMissionObjective {
  primary: boolean
  status: string
  text: string
}

export interface LocalMissionInfo {
  status: string
  objectives: LocalMissionObjective[]
}

export interface LocalHudMessage {
  id: number
  msg: string
  sender: string | null
  enemy: boolean
  time: number | null
}

export interface LocalHudFeed {
  events: LocalHudMessage[]
  damage: LocalHudMessage[]
  nextEvtId: number
  nextDmgId: number
}

export interface LocalDamageLogEntry {
  id: number
  msg: string
  time: number | null
}

export interface LocalDamageLogFeed {
  entries: LocalDamageLogEntry[]
  nextId: number
}

export interface LocalClientPollCursors {
  lastEvt: number
  lastDmg: number
  lastDmId: number
}

export interface LocalClientTelemetrySnapshot {
  inBattle: boolean
  capturedAt: number
  mapGeneration: number | null
  localMap: ScoutLocalMapEvidence | null
  mission: LocalMissionInfo | null
  hud: LocalHudFeed
  dmLog: LocalDamageLogFeed
  observedVehicles: string[]
}

export interface StoredLocalMatchTelemetry {
  clan: string
  inBattle: boolean
  mapGeneration: number | null
  mission: string | null
  side: Team | null
  opponent: string | null
  enemyVehicles: string[]
  objectives: string[]
  observedAt: number
  updatedAt: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function twoNumbers(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length < 2) return null
  const a = finiteNumber(value[0])
  const b = finiteNumber(value[1])
  return a !== null && b !== null ? [a, b] : null
}

function cleanText(value: unknown, maxLen = 240): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen)
}

/** Rejects any non-loopback origin so local telemetry polling cannot SSRF remote hosts. */
export function assertLoopbackOrigin(origin: string): string {
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    throw new Error(`Invalid local War Thunder origin: ${origin}`)
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('Local War Thunder client endpoint must use http://')
  }
  const host = parsed.hostname.toLowerCase()
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    throw new Error(`Local War Thunder origin must be loopback (127.0.0.1 / localhost), got ${host}`)
  }
  return parsed.origin
}

export function parseLocalMapInfo(data: unknown): LocalMapInfo | null {
  if (!isRecord(data)) return null
  const valid = data['valid'] === true
  const mapMin = twoNumbers(data['map_min'])
  const mapMax = twoNumbers(data['map_max'])
  const gridZero = twoNumbers(data['grid_zero'])
  const gridSize = twoNumbers(data['grid_size'])
  const gridSteps = twoNumbers(data['grid_steps'])
  const rawGen = finiteNumber(data['map_generation'])
  if (!valid || !mapMin || !mapMax || !gridZero || !gridSize || !gridSteps) return null
  if (mapMin[0] >= mapMax[0] || mapMin[1] >= mapMax[1]) return null
  if (gridSize[0] <= 0 || gridSize[1] <= 0 || gridSteps[0] <= 0 || gridSteps[1] <= 0) return null
  return {
    valid: true,
    mapGeneration: rawGen !== null && Number.isSafeInteger(rawGen) && rawGen >= 0 ? rawGen : 0,
    bounds: { x0: mapMin[0], z0: mapMin[1], x1: mapMax[0], z1: mapMax[1] },
    grid: {
      zeroX: gridZero[0],
      zeroZ: gridZero[1],
      sizeX: gridSize[0],
      sizeZ: gridSize[1],
      stepX: gridSteps[0],
      stepZ: gridSteps[1],
    },
  }
}

function parseRgb(raw: Record<string, unknown>): [number, number, number] | null {
  const arr = raw['color[]']
  if (Array.isArray(arr) && arr.length >= 3) {
    const r = finiteNumber(arr[0])
    const g = finiteNumber(arr[1])
    const b = finiteNumber(arr[2])
    if (r !== null && g !== null && b !== null) return [r, g, b]
  }
  const hex = typeof raw['color'] === 'string' ? raw['color'].trim() : ''
  const match = /^#([0-9a-f]{6})$/i.exec(hex)
  if (!match) return null
  const v = Number.parseInt(match[1]!, 16)
  return [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]
}

function sideFromColor(raw: Record<string, unknown>): 'friendly' | 'enemy' | 'unknown' {
  const rgb = parseRgb(raw)
  if (!rgb) return 'unknown'
  const [r, , b] = rgb
  if (b - r >= 40) return 'friendly'
  if (r - b >= 40) return 'enemy'
  return 'unknown'
}

/**
 * Converts `/map_info.json` + `/map_obj.json` into `ScoutLocalMapEvidence` so it
 * plugs directly into `resolveScoutPositionMission` and `scoutEnemySpawnSide`.
 */
export function buildLocalMapEvidence(
  mapInfo: LocalMapInfo,
  mapObjects: unknown,
  capturedAtMs: number,
): ScoutLocalMapEvidence {
  const { bounds, grid, mapGeneration } = mapInfo
  const spanX = bounds.x1 - bounds.x0
  const spanZ = bounds.z1 - bounds.z0
  const toWorld = (nx: number, ny: number): { x: number; z: number } | null => {
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || nx < 0 || nx > 1 || ny < 0 || ny > 1) return null
    return {
      x: bounds.x0 + nx * spanX,
      // Local map image Y grows downward; world Z is inverted (see src/scout/feed.ts).
      z: bounds.z0 + (1 - ny) * spanZ,
    }
  }

  const zones: ScoutLocalMapEvidence['zones'] = []
  const spawns: ScoutLocalMapEvidence['spawns'] = []

  if (Array.isArray(mapObjects)) {
    for (const raw of mapObjects) {
      if (!isRecord(raw)) continue
      const type = cleanText(raw['type'], 64).toLowerCase()
      const icon = cleanText(raw['icon'], 64)

      if (type === 'capture_zone') {
        const x = finiteNumber(raw['x'])
        const y = finiteNumber(raw['y'])
        const pos = x !== null && y !== null ? toWorld(x, y) : null
        if (!pos) continue
        const letterMatch = /([A-Z0-9])$/u.exec(icon.toUpperCase())
        const label = letterMatch ? letterMatch[1]! : null
        zones.push({ label, x: pos.x, z: pos.z })
        continue
      }

      if (type === 'airfield') {
        const sx = finiteNumber(raw['sx'])
        const sy = finiteNumber(raw['sy'])
        const ex = finiteNumber(raw['ex'])
        const ey = finiteNumber(raw['ey'])
        const pos = sx !== null && sy !== null && ex !== null && ey !== null
          ? toWorld((sx + ex) / 2, (sy + ey) / 2)
          : null
        if (!pos) continue
        spawns.push({ kind: 'airfield', side: sideFromColor(raw), x: pos.x, z: pos.z })
        continue
      }

      let kind: 'tank' | 'fighter' | 'helicopter' | null = null
      if (type === 'respawn_base_tank') kind = 'tank'
      else if (type === 'respawn_base_fighter' || type === 'respawn_base_bomber') kind = 'fighter'
      else if (type === 'respawn_base_helicopter') kind = 'helicopter'

      if (kind !== null) {
        const x = finiteNumber(raw['x'])
        const y = finiteNumber(raw['y'])
        const pos = x !== null && y !== null ? toWorld(x, y) : null
        if (!pos) continue
        spawns.push({ kind, side: sideFromColor(raw), x: pos.x, z: pos.z })
      }
    }
  }

  return {
    capturedAt: Math.floor(capturedAtMs),
    generation: mapGeneration,
    bounds,
    grid,
    zones: zones.slice(0, 32),
    spawns: spawns.slice(0, 384),
  }
}

export function parseLocalMissionInfo(data: unknown): LocalMissionInfo | null {
  if (!isRecord(data)) return null
  const status = cleanText(data['status'], 64) || 'unknown'
  const rawObjectives = Array.isArray(data['objectives']) ? data['objectives'] : []
  const objectives: LocalMissionObjective[] = []
  for (const item of rawObjectives.slice(0, 32)) {
    if (!isRecord(item)) continue
    const text = cleanText(item['text'], 200)
    if (!text) continue
    objectives.push({
      primary: item['primary'] === true,
      status: cleanText(item['status'], 40) || 'unknown',
      text,
    })
  }
  return { status, objectives }
}

function parseHudList(raw: unknown, currentCursor: number): { items: LocalHudMessage[]; nextCursor: number } {
  if (!Array.isArray(raw)) return { items: [], nextCursor: currentCursor }
  let nextCursor = currentCursor
  const items: LocalHudMessage[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const id = finiteNumber(entry['id'])
    const msg = cleanText(entry['msg'], 300)
    if (id === null || !Number.isSafeInteger(id) || id < 0 || !msg) continue
    if (id > nextCursor) nextCursor = id
    items.push({
      id,
      msg,
      sender: cleanText(entry['sender'], 80) || null,
      enemy: entry['enemy'] === true,
      time: finiteNumber(entry['time']),
    })
  }
  return { items, nextCursor }
}

export function parseLocalHudMessages(
  data: unknown,
  cursors: Pick<LocalClientPollCursors, 'lastEvt' | 'lastDmg'>,
): LocalHudFeed {
  if (!isRecord(data)) {
    return { events: [], damage: [], nextEvtId: cursors.lastEvt, nextDmgId: cursors.lastDmg }
  }
  const events = parseHudList(data['events'], cursors.lastEvt)
  const damage = parseHudList(data['damage'], cursors.lastDmg)
  return {
    events: events.items,
    damage: damage.items,
    nextEvtId: events.nextCursor,
    nextDmgId: damage.nextCursor,
  }
}

export function parseLocalDamageLog(data: unknown, lastId: number): LocalDamageLogFeed {
  const rawList = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data['events'])
      ? data['events']
      : isRecord(data) && Array.isArray(data['log'])
        ? data['log']
        : []
  let nextId = lastId
  const entries: LocalDamageLogEntry[] = []
  for (const item of rawList) {
    if (!isRecord(item)) continue
    const id = finiteNumber(item['id'])
    const msg = cleanText(item['msg'] ?? item['message'] ?? item['text'], 300)
    if (!msg) continue
    const numericId = id !== null && Number.isSafeInteger(id) && id >= 0 ? id : nextId + 1
    if (numericId > nextId) nextId = numericId
    entries.push({ id: numericId, msg, time: finiteNumber(item['time']) })
  }
  return { entries, nextId }
}

/** Extracts parenthesized vehicle names from War Thunder HUD damage/kill feed lines (e.g. `Nick (Leopard 2A7V)`). */
export function extractVehiclesFromHudMessages(messages: readonly string[]): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  const pattern = /\(([^()]{2,48})\)/g
  for (const msg of messages) {
    for (const match of msg.matchAll(pattern)) {
      const candidate = cleanText(match[1], 48)
      if (!candidate || /^\d+$/.test(candidate)) continue
      const key = candidate.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      found.push(candidate)
    }
  }
  return found
}

async function fetchLocalJson(url: string, signal?: AbortSignal): Promise<unknown | null> {
  const timeout = AbortSignal.timeout(LOCAL_FETCH_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  const response = await fetch(url, {
    redirect: 'error',
    signal: combined,
    headers: { accept: 'application/json' },
  })
  if (response.status === 404 || response.status === 204) {
    await response.body?.cancel().catch(() => undefined)
    return null
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`Local WT client ${new URL(url).pathname} returned HTTP ${response.status}`)
  }
  return readResponseJson<unknown>(response, LOCAL_JSON_MAX_BYTES, `WT local ${new URL(url).pathname}`)
}

export async function pollLocalClient8111(options: {
  origin?: string
  cursors?: LocalClientPollCursors
  signal?: AbortSignal
  nowMs?: number
} = {}): Promise<{ snapshot: LocalClientTelemetrySnapshot; nextCursors: LocalClientPollCursors }> {
  const origin = assertLoopbackOrigin(options.origin ?? LOCAL_WT_DEFAULT_ORIGIN)
  const cursors = options.cursors ?? { lastEvt: 0, lastDmg: 0, lastDmId: 0 }
  const nowMs = options.nowMs ?? Date.now()

  const mapInfoRaw = await fetchLocalJson(`${origin}/map_info.json`, options.signal)
  const mapInfo = parseLocalMapInfo(mapInfoRaw)
  if (!mapInfo) {
    return {
      snapshot: {
        inBattle: false,
        capturedAt: Math.floor(nowMs / 1_000),
        mapGeneration: null,
        localMap: null,
        mission: null,
        hud: { events: [], damage: [], nextEvtId: 0, nextDmgId: 0 },
        dmLog: { entries: [], nextId: 0 },
        observedVehicles: [],
      },
      nextCursors: { lastEvt: 0, lastDmg: 0, lastDmId: 0 },
    }
  }

  const [mapObjRaw, missionRaw, hudRaw, dmLogRaw] = await Promise.all([
    fetchLocalJson(`${origin}/map_obj.json`, options.signal).catch(() => null),
    fetchLocalJson(`${origin}/mission.json`, options.signal).catch(() => null),
    fetchLocalJson(`${origin}/hudmsg?lastEvt=${cursors.lastEvt}&lastDmg=${cursors.lastDmg}`, options.signal).catch(() => null),
    fetchLocalJson(`${origin}/dm_log?lastId=${cursors.lastDmId}`, options.signal).catch(() => null),
  ])

  const localMap = buildLocalMapEvidence(mapInfo, mapObjRaw, nowMs)
  const mission = parseLocalMissionInfo(missionRaw)
  const hud = parseLocalHudMessages(hudRaw, cursors)
  const dmLog = parseLocalDamageLog(dmLogRaw, cursors.lastDmId)
  const observedVehicles = extractVehiclesFromHudMessages([
    ...hud.damage.map((m) => m.msg),
    ...dmLog.entries.map((m) => m.msg),
  ])

  return {
    snapshot: {
      inBattle: true,
      capturedAt: Math.floor(nowMs / 1_000),
      mapGeneration: mapInfo.mapGeneration,
      localMap,
      mission,
      hud,
      dmLog,
      observedVehicles,
    },
    nextCursors: {
      lastEvt: hud.nextEvtId,
      lastDmg: hud.nextDmgId,
      lastDmId: dmLog.nextId,
    },
  }
}

export interface LocalTelemetryUpdateInput {
  clan: string
  inBattle: boolean
  mapGeneration?: number | null
  mission?: string | null
  side?: Team | null
  opponent?: string | null
  enemyVehicles?: readonly string[]
  objectives?: readonly string[]
  observedAt?: number
}

/**
 * Ephemeral in-memory store for captain-side 127.0.0.1:8111 telemetry bound to
 * an active battle; automatically expires on battle end or after 20 minutes.
 */
export class LocalMatchTelemetryStore {
  private readonly entries = new Map<string, StoredLocalMatchTelemetry>()

  private prune(nowSec: number): void {
    for (const [key, entry] of this.entries) {
      if (nowSec - entry.updatedAt > TELEMETRY_TTL_SEC) this.entries.delete(key)
    }
  }

  update(input: LocalTelemetryUpdateInput, nowSec = Math.floor(Date.now() / 1_000)): StoredLocalMatchTelemetry | null {
    const clan = plainClanTag(input.clan)
    if (!clan) throw new Error('A valid squadron tag is required for local match telemetry')
    this.prune(nowSec)
    if (!input.inBattle) {
      this.entries.delete(clan)
      return null
    }
    const existing = this.entries.get(clan)
    const sameBattle = existing !== undefined
      && input.mapGeneration !== undefined
      && input.mapGeneration !== null
      && existing.mapGeneration === input.mapGeneration

    const mergedEnemies = sameBattle
      ? [...new Set([...existing.enemyVehicles, ...(input.enemyVehicles ?? [])])].slice(0, 8)
      : [...new Set(input.enemyVehicles ?? [])].slice(0, 8)

    const record: StoredLocalMatchTelemetry = {
      clan,
      inBattle: true,
      mapGeneration: input.mapGeneration ?? (sameBattle ? existing.mapGeneration : null),
      mission: input.mission !== undefined ? input.mission : (sameBattle ? existing.mission : null),
      side: input.side !== undefined ? input.side : (sameBattle ? existing.side : null),
      opponent: input.opponent !== undefined
        ? (input.opponent ? plainClanTag(input.opponent) || null : null)
        : (sameBattle ? existing.opponent : null),
      enemyVehicles: mergedEnemies,
      objectives: input.objectives !== undefined
        ? input.objectives.slice(0, 16)
        : (sameBattle ? existing.objectives : []),
      observedAt: input.observedAt ?? (sameBattle ? existing.observedAt : nowSec),
      updatedAt: nowSec,
    }
    this.entries.delete(clan)
    this.entries.set(clan, record)
    while (this.entries.size > MAX_STORED_CLANS) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    return record
  }

  get(clanTag: string, nowSec = Math.floor(Date.now() / 1_000)): StoredLocalMatchTelemetry | null {
    const clan = plainClanTag(clanTag)
    if (!clan) return null
    this.prune(nowSec)
    return this.entries.get(clan) ?? null
  }

  toObservation(clanTag: string, nowSec = Math.floor(Date.now() / 1_000)): {
    observation: SetupMatchObservation
    observedAt: number
  } | null {
    const active = this.get(clanTag, nowSec)
    if (!active || !active.inBattle) return null
    const observation: SetupMatchObservation = {
      ...(active.mission ? { mission: active.mission } : {}),
      ...(active.side ? { side: active.side } : {}),
      ...(active.opponent ? { opponent: active.opponent } : {}),
      ...(active.enemyVehicles.length > 0 ? { enemyVehicles: active.enemyVehicles } : {}),
    }
    if (Object.keys(observation).length === 0) return null
    return { observation, observedAt: active.observedAt }
  }

  clear(clanTag: string): void {
    const clan = plainClanTag(clanTag)
    if (clan) this.entries.delete(clan)
  }
}
