import type { BattleScene } from '../api'
import { containsPoint, gridStep, sampleTrack, type MapProjection, type ScreenPoint, type WorldPoint } from '../lib/scene-map'

const TRAIL_MS = 45_000
const KILL_MARK_MS = 12_000
const TEAM_1 = '#7f9bff'
const TEAM_2 = '#f2984a'
const NEUTRAL = '#ddd7ca'
const INK = '#101014'
const KILL = '#ffc2cb'

export interface SceneLayers {
  team1: boolean
  team2: boolean
  air: boolean
  trajectories: boolean
  kills: boolean
  zones: boolean
  other: boolean
}

export type ScenePlayers = ReadonlyMap<string, BattleScene['players'][number]>

export type SceneMapHit = { at: ScreenPoint } & (
  | { kind: 'kill'; index: number }
  | { kind: 'unit'; userId: string }
)

interface SceneFrame {
  scene: BattleScene
  bounds: BattleScene['worldBounds']
  image: HTMLImageElement | null
  zonesOnImage: boolean
  players: ScenePlayers
  layers: SceneLayers
  focusUserId: string | null
  selectedKill: number | null
  overview: boolean
  time: number
  zoom: number
  formatDistance: (meters: number) => string
}

function teamVisible(layers: SceneLayers, team: number | undefined): boolean {
  return team === 1 ? layers.team1 : team === 2 ? layers.team2 : true
}

function grid(ctx: CanvasRenderingContext2D, map: MapProjection, bounds: SceneFrame['bounds']): void {
  const [x0, z0, x1, z1] = bounds
  const step = gridStep(bounds)
  ctx.fillStyle = '#1d2024'
  ctx.fillRect(map.left, map.top, map.mapWidth, map.mapHeight)
  ctx.beginPath()
  const firstX = Math.ceil(x0 / step)
  const firstZ = Math.ceil(z0 / step)
  for (let i = 0; i <= Math.floor(x1 / step) - firstX; i += 1) {
    const x = (firstX + i) * step
    const [px] = map.project([x, z0])
    ctx.moveTo(px, map.top)
    ctx.lineTo(px, map.top + map.mapHeight)
  }
  for (let i = 0; i <= Math.floor(z1 / step) - firstZ; i += 1) {
    const z = (firstZ + i) * step
    const [, py] = map.project([x0, z])
    ctx.moveTo(map.left, py)
    ctx.lineTo(map.left + map.mapWidth, py)
  }
  ctx.strokeStyle = '#3c4249'
  ctx.lineWidth = 1
  ctx.stroke()
}

function zones(ctx: CanvasRenderingContext2D, map: MapProjection, frame: SceneFrame): void {
  ctx.font = 'bold 11px system-ui, sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  for (const { name, x, z } of frame.scene.zones) {
    const [px, py] = map.project([x, z])
    ctx.beginPath()
    ctx.arc(px, py, 9, 0, 2 * Math.PI)
    ctx.fillStyle = INK
    ctx.fill()
    ctx.strokeStyle = '#f0ebdf'
    ctx.lineWidth = 1.4
    ctx.stroke()
    ctx.fillStyle = '#f0ebdf'
    ctx.fillText(name, px, py)
  }
}

function ruler(ctx: CanvasRenderingContext2D, map: MapProjection, format: SceneFrame['formatDistance']): void {
  const target = 90 / map.scale
  const magn = 10 ** Math.floor(Math.log10(target))
  const meters = (target >= 5 * magn ? 5 : target >= 2 * magn ? 2 : 1) * magn
  const length = meters * map.scale
  const label = format(meters)
  const x = Math.max(0, map.left) + 12
  const y = Math.min(map.height, map.top + map.mapHeight) - 17
  ctx.font = '11px system-ui, sans-serif'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'bottom'
  ctx.fillStyle = 'rgba(16, 16, 20, 0.85)'
  ctx.fillRect(x - 6, y - 21, Math.max(length, ctx.measureText(label).width) + 12, 30)
  ctx.strokeStyle = '#fff9ee'
  ctx.lineWidth = 1.6
  ctx.beginPath()
  ctx.moveTo(x, y - 4)
  ctx.lineTo(x, y)
  ctx.lineTo(x + length, y)
  ctx.lineTo(x + length, y - 4)
  ctx.stroke()
  ctx.fillStyle = '#fff9ee'
  ctx.fillText(label, x, y - 6)
}

function trail(ctx: CanvasRenderingContext2D, color: string, width: number, air: boolean, alpha: number): void {
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  ctx.setLineDash(air ? [5, 5] : [])
  ctx.strokeStyle = INK
  ctx.lineWidth = width + 1.6
  ctx.globalAlpha = alpha * 0.77
  ctx.stroke()
  ctx.strokeStyle = color
  ctx.lineWidth = width
  ctx.globalAlpha = alpha
  ctx.stroke()
  ctx.setLineDash([])
  ctx.globalAlpha = 1
}

function unitMarker(ctx: CanvasRenderingContext2D, [x, y]: ScreenPoint, color: string, air: boolean, focused: boolean): void {
  const radius = focused ? 6 : 4.2
  ctx.beginPath()
  if (air) {
    ctx.moveTo(x, y - radius - 1)
    ctx.lineTo(x + radius, y)
    ctx.lineTo(x, y + radius + 1)
    ctx.lineTo(x - radius, y)
    ctx.closePath()
  } else {
    ctx.arc(x, y, radius, 0, 2 * Math.PI)
  }
  ctx.strokeStyle = focused ? '#fff9ee' : INK
  ctx.lineWidth = focused ? 2.4 : 2
  ctx.fillStyle = color
  ctx.stroke()
  ctx.fill()
}

function drawUnits(ctx: CanvasRenderingContext2D, map: MapProjection, frame: SceneFrame, hits: SceneMapHit[]): void {
  // Draw the highlighted driver's tracks above the rest.
  const passes = frame.focusUserId === null ? [false] : [false, true]
  for (const focusedPass of passes) {
    for (const unit of frame.scene.units) {
      const air = unit.source === 'air'
      if (air && !frame.layers.air) continue
      const player = unit.userId === null ? undefined : frame.players.get(unit.userId)
      if (!player && !frame.layers.other) continue
      const team = player?.team
      if (!teamVisible(frame.layers, team)) continue
      const focused = player !== undefined && player.userId === frame.focusUserId
      if (focused !== focusedPass) continue
      const dimmed = frame.focusUserId !== null && !focused
      const color = team === 1 ? TEAM_1 : team === 2 ? TEAM_2 : NEUTRAL

      if (frame.overview) {
        if (!frame.layers.trajectories || unit.path.length === 0) continue
        ctx.beginPath()
        for (const [index, [, x, z]] of unit.path.entries()) {
          const at = map.project([x, z])
          if (index === 0) ctx.moveTo(...at)
          else ctx.lineTo(...at)
        }
        trail(ctx, color, focused ? 2.7 : 1.6, air, dimmed ? 0.15 : focused ? 0.98 : 0.72)
        continue
      }

        const sample = sampleTrack(unit.path, frame.time, TRAIL_MS, unit.destroyedAt)
      if (!sample) continue
      const at = map.project(sample.position)
      if (frame.layers.trajectories) {
        ctx.beginPath()
        ctx.moveTo(...map.project(sample.start))
        for (let i = sample.from; i < sample.to; i += 1) {
          const [, x, z] = unit.path[i]!
          ctx.lineTo(...map.project([x, z]))
        }
        ctx.lineTo(...at)
        trail(ctx, color, focused ? 2.8 : 1.8, air, dimmed ? 0.18 : 0.9)
      }
        if ((unit.destroyedAt !== undefined && frame.time >= unit.destroyedAt)
          || !containsPoint(frame.bounds, sample.position)) continue
      ctx.globalAlpha = dimmed ? 0.38 : 1
      unitMarker(ctx, at, color, air, focused)
      if (player) {
        hits.push({ at, kind: 'unit', userId: player.userId })
        if (focused) {
          ctx.font = '600 12px system-ui, sans-serif'
          const rightEdge = Math.min(map.width, map.left + map.mapWidth)
          const fitsRight = at[0] + 9 + ctx.measureText(player.nick).width <= rightEdge
          ctx.textAlign = fitsRight ? 'left' : 'right'
          ctx.textBaseline = 'middle'
          ctx.lineWidth = 3
          ctx.strokeStyle = INK
          ctx.fillStyle = '#fff9ee'
          const labelX = at[0] + (fitsRight ? 9 : -9)
          ctx.strokeText(player.nick, labelX, at[1])
          ctx.fillText(player.nick, labelX, at[1])
        }
      }
      ctx.globalAlpha = 1
    }
  }
}

function killMarker(ctx: CanvasRenderingContext2D, [x, y]: ScreenPoint, alpha: number, selected: boolean): void {
  const radius = selected ? 9 : 5
  ctx.globalAlpha = alpha
  ctx.beginPath()
  ctx.arc(x, y, radius, 0, 2 * Math.PI)
  ctx.fillStyle = INK
  ctx.fill()
  ctx.lineWidth = selected ? 2 : 1.25
  ctx.strokeStyle = selected ? '#ffdf8a' : KILL
  ctx.stroke()
  const cross = selected ? 4 : 2.1
  ctx.beginPath()
  ctx.moveTo(x - cross, y - cross)
  ctx.lineTo(x + cross, y + cross)
  ctx.moveTo(x + cross, y - cross)
  ctx.lineTo(x - cross, y + cross)
  ctx.stroke()
  ctx.globalAlpha = 1
}

function drawKills(ctx: CanvasRenderingContext2D, map: MapProjection, frame: SceneFrame, hits: SceneMapHit[]): void {
  let selectedAt: ScreenPoint | null = null
  for (const [index, kill] of frame.scene.kills.entries()) {
    if (kill.x === null || kill.z === null) continue
    const point: WorldPoint = [kill.x, kill.z]
    if (!containsPoint(frame.bounds, point)) continue
    const at = map.project(point)
    if (index === frame.selectedKill) {
      selectedAt = at
      continue
    }
    const killer = kill.killerId === null ? undefined : frame.players.get(kill.killerId)
    const victim = kill.victimId === null ? undefined : frame.players.get(kill.victimId)
    const visibleTeamInvolved = (killer && teamVisible(frame.layers, killer.team)) || (victim && teamVisible(frame.layers, victim.team))
    if ((killer || victim) && !visibleTeamInvolved) continue
    const age = frame.time - kill.t
    if (!frame.overview && (age < 0 || age > KILL_MARK_MS)) continue
    const involved = frame.focusUserId === null || frame.focusUserId === killer?.userId || frame.focusUserId === victim?.userId
    const alpha = !involved ? 0.34 : frame.overview ? 0.92 : 1 - 0.65 * age / KILL_MARK_MS
    killMarker(ctx, at, alpha, false)
    hits.push({ at, kind: 'kill', index })
  }
  if (selectedAt && frame.selectedKill !== null) {
    killMarker(ctx, selectedAt, 1, true)
    hits.push({ at: selectedAt, kind: 'kill', index: frame.selectedKill })
  }
}

export function drawSceneFrame(ctx: CanvasRenderingContext2D, map: MapProjection, frame: SceneFrame): SceneMapHit[] {
  ctx.fillStyle = INK
  ctx.fillRect(0, 0, map.width, map.height)
  ctx.save()
  ctx.beginPath()
  ctx.rect(map.left, map.top, map.mapWidth, map.mapHeight)
  ctx.clip()
  if (frame.image) ctx.drawImage(frame.image, map.left, map.top, map.mapWidth, map.mapHeight)
  else grid(ctx, map, frame.bounds)
  if (frame.layers.zones && !(frame.image && frame.zonesOnImage)) zones(ctx, map, frame)
  const hits: SceneMapHit[] = []
  drawUnits(ctx, map, frame, hits)
  if (frame.layers.kills) drawKills(ctx, map, frame, hits)
  if (frame.zoom > 1 || !frame.image) ruler(ctx, map, frame.formatDistance)
  ctx.restore()
  return hits
}
