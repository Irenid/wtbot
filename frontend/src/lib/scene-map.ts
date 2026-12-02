import type { BattleScene, SceneUnit } from '../api'

export type MapKind = 'ground' | 'air'
export type WorldPoint = [x: number, z: number]
export type ScreenPoint = [x: number, y: number]
type WorldBounds = BattleScene['worldBounds']
type Track = SceneUnit['path']

export interface MapCamera {
  zoom: number
  center?: WorldPoint
}

export const FIT_CAMERA: MapCamera = { zoom: 1 }
export const MAX_MAP_ZOOM = 6
const UNIT_LINGER_MS = 5_000

export function formatReplayTime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

export function mapBounds(scene: BattleScene, kind: MapKind): WorldBounds {
  return kind === 'air' ? scene.map.air?.view ?? scene.worldBounds : scene.worldBounds
}

export function containsPoint([x0, z0, x1, z1]: WorldBounds, [x, z]: WorldPoint): boolean {
  return x >= x0 && x <= x1 && z >= z0 && z <= z1
}

/** Keep the perspective when it contains the event. Otherwise try the other map. */
export function mapForPoint(scene: BattleScene, current: MapKind, point: WorldPoint): MapKind | null {
  if (containsPoint(mapBounds(scene, current), point)) return current
  if (current === 'air') return containsPoint(scene.worldBounds, point) ? 'ground' : null
  return scene.map.air && containsPoint(scene.map.air.view, point) ? 'air' : null
}

export function mapProjection(
  [x0, z0, x1, z1]: WorldBounds,
  width: number,
  height: number,
  camera: MapCamera,
) {
  const worldWidth = Math.max(1, x1 - x0)
  const worldHeight = Math.max(1, z1 - z0)
  const scale = Math.min(width / worldWidth, height / worldHeight) * camera.zoom
  const mapWidth = worldWidth * scale
  const mapHeight = worldHeight * scale
  const [x, z] = camera.center ?? [(x0 + x1) / 2, (z0 + z1) / 2]
  const left = mapWidth <= width ? (width - mapWidth) / 2 : Math.min(0, Math.max(width - mapWidth, width / 2 - (x - x0) * scale))
  const top = mapHeight <= height ? (height - mapHeight) / 2 : Math.min(0, Math.max(height - mapHeight, height / 2 - (z1 - z) * scale))
  return {
    width, height, left, top, mapWidth, mapHeight, scale,
    project: ([wx, wz]: WorldPoint): ScreenPoint => [left + (wx - x0) * scale, top + (z1 - wz) * scale],
    worldAt: ([px, py]: ScreenPoint): WorldPoint => [x0 + (px - left) / scale, z1 - (py - top) / scale],
  }
}

export type MapProjection = ReturnType<typeof mapProjection>

export function gridStep([x0, z0, x1, z1]: WorldBounds): number {
  const span = Math.max(x1 - x0, z1 - z0)
  const base = span > 10_000 ? 5_000 : 500
  return Math.max(1, Math.ceil(span / (40 * base))) * base
}

/** First vertex strictly later than time. Stored tracks are ordered by timestamp. */
function nextVertex(path: Track, time: number): number {
  let lo = 0
  let hi = path.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (path[mid]![0] <= time) lo = mid + 1
    else hi = mid
  }
  return lo
}

function interpolate(path: Track, time: number, next: number): WorldPoint {
  const [at, ax, az] = path[next - 1]!
  const b = path[next]
  if (!b) return [ax, az]
  const fraction = (time - at) / (b[0] - at)
  return [ax + (b[1] - ax) * fraction, az + (b[2] - az) * fraction]
}

/** The exact trail window, clipped at destruction while the old trail fades. */
export function sampleTrack(path: Track, time: number, trailMs: number, destroyedAt?: number) {
  const first = path[0]
  const last = path.at(-1)
  const endTime = Math.min(time, destroyedAt ?? time)
  if (!first || !last || endTime < first[0] || endTime > last[0] + UNIT_LINGER_MS) return null
  const startTime = Math.max(first[0], time - trailMs)
  if (startTime > endTime) return null
  const from = nextVertex(path, startTime)
  const to = nextVertex(path, endTime)
  return { start: interpolate(path, startTime, from), from, to, position: interpolate(path, endTime, to) }
}
