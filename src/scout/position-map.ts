import type { BotText } from '../i18n/index.js'
import type { Team, WorldRect } from '../tactical-map/model.js'
import { SCOUT_GROUND_RADIUS_M } from './ground-position-grid.js'
import type { ScoutPositionForecast, ScoutPositionHorizonForecast, ScoutPositionMap, ScoutPositionPoint } from './positions.js'

const PANEL = 366
const GAP = 12
const MARGIN = 18
const MIN_SECOND_VEHICLE_CHANCE = 0.1
const MIN_NAMED_GROUND_CHANCE = 0.3
const MARKER_LABEL_DIRECTIONS = [[0, -1], [1, -1], [-1, -1], [1, 0], [-1, 0], [1, 1], [-1, 1], [0, 1]] as const
const MARKER_LABEL_DISTANCES = [12, 21, 33, 48, 65] as const
export const SCOUT_NAMED_POSITION_SECONDS = 90
const percent = (chance: number): string => `${Math.min(99, Math.round(chance * 100))}%`
const xml = (text: string): string => text.replace(/[&<>"']/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]!)

export function scoutPointLabel([x, z]: ScoutPositionPoint, grid: ScoutPositionMap['grid']): string {
  const row = Math.floor((grid.zeroZ - z) / grid.step)
  const column = Math.floor((x - grid.zeroX) / grid.step)
  const coordinates = `(${Math.round(x)}, ${Math.round(z)})`
  if (row < 0 || row >= 26 || column < 0 || column >= 99) return coordinates
  return `${String.fromCharCode(65 + row)}${column + 1} ${coordinates}`
}

/** The same marker numbers are used in the map and its Discord text. */
export function scoutGroundMarkers(horizon: ScoutPositionHorizonForecast) {
  return horizon.players.filter(player => player.groundChance >= MIN_NAMED_GROUND_CHANCE && player.points.length > 0)
    .map((player, index) => ({ player, number: index + 1 }))
}

export function hasScoutGroundOverlay(horizon: ScoutPositionHorizonForecast): boolean {
  return horizon.sectors.length > 0 || (horizon.seconds === SCOUT_NAMED_POSITION_SECONDS && scoutGroundMarkers(horizon).length > 0)
}

function gridLines(map: ScoutPositionMap): string {
  const { view, grid } = map
  const lines = []
  const { x, y } = panelProjection(view)
  const firstX = Math.ceil((view.x0 - grid.zeroX) / grid.step)
  const firstZ = Math.ceil((grid.zeroZ - view.z1) / grid.step)
  for (let i = 0; i < 80; i++) {
    const x0 = x(grid.zeroX + (firstX + i) * grid.step)
    const z0 = y(grid.zeroZ - (firstZ + i) * grid.step)
    if (x0 < PANEL) lines.push(`<path d="M${x0} 0V${PANEL}"/>`)
    if (z0 < PANEL) lines.push(`<path d="M0 ${z0}H${PANEL}"/>`)
    if (x0 >= PANEL && z0 >= PANEL) break
  }
  return `<g stroke="#8394a4" stroke-opacity=".36">${lines.join('')}</g>`
}

function panelProjection(view: WorldRect) {
  const x = (v: number): number => Number(((v - view.x0) / (view.x1 - view.x0) * PANEL).toFixed(2))
  const y = (v: number): number => Number(((view.z1 - v) / (view.z1 - view.z0) * PANEL).toFixed(2))
  return { x, y }
}

function schematic(map: ScoutPositionMap, side: Team): string {
  const { x, y } = panelProjection(map.view)
  const spawns = map.spawns.filter(s => s.kind === 'tank').map(s => `<circle cx="${x(s.x)}" cy="${y(s.z)}" r="3" fill="${s.team === side ? '#ff775e' : '#72bfff'}"/>`)
  const zones = map.zones.map(z => `<circle cx="${x(z.x)}" cy="${y(z.z)}" r="10" fill="#202c38" stroke="#d8e5f2"/><text x="${x(z.x)}" y="${y(z.z) + 4}" text-anchor="middle" font-size="11" fill="#f0f8ff">${xml(z.letter)}</text>`)
  return `<rect width="${PANEL}" height="${PANEL}" fill="#202d39"/>${gridLines(map)}${spawns.join('')}${zones.join('')}`
}

function sectorOverlay(sector: ScoutPositionForecast['alternatives'][number]['horizons'][number]['sectors'][number], view: WorldRect): string {
  const { x, y } = panelProjection(view)
  const cx = x(sector.point[0])
  const cy = y(sector.point[1])
  const rx = x(view.x0 + SCOUT_GROUND_RADIUS_M)
  const ry = y(view.z1 - SCOUT_GROUND_RADIUS_M)
  const label = percent(sector.atLeastOne)
  const second = sector.atLeastTwo >= MIN_SECOND_VEHICLE_CHANCE
    ? `<tspan x="${cx}" dy="12" font-size="10">≥2 ${percent(sector.atLeastTwo)}</tspan>` : ''
  const probability = Math.max(0, Math.min(1, sector.atLeastOne))
  return `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="#f58445" fill-opacity="${(0.16 + probability * 0.58).toFixed(2)}" stroke="#ffbf8d" stroke-opacity=".92"/>`
    + `<text x="${cx}" y="${cy + (second ? -1 : 4)}" fill="#fff8ea" text-anchor="middle" font-size="12" font-weight="700" paint-order="stroke" stroke="#17202b" stroke-width="3">${label}${second}</text>`
}

interface LabelBox { left: number; top: number; right: number; bottom: number }

const labelBox = (cx: number, cy: number, halfWidth: number, halfHeight: number): LabelBox => ({
  left: cx - halfWidth, top: cy - halfHeight, right: cx + halfWidth, bottom: cy + halfHeight,
})

function markerLabel(cx: number, cy: number, length: number, occupied: LabelBox[]) {
  const width = 4 * length + 2
  const height = 8
  const labelAt = (x: number, y: number) => ({
    x: Math.max(width, Math.min(PANEL - width, x)),
    y: Math.max(height, Math.min(PANEL - height, y)),
  })
  for (const distance of MARKER_LABEL_DISTANCES) {
    for (const [dx, dy] of MARKER_LABEL_DIRECTIONS) {
      const label = labelAt(cx + dx * distance, cy + dy * distance)
      const box = labelBox(label.x, label.y, width, height)
      if (occupied.some(other => box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top)) continue
      occupied.push(box)
      return label
    }
  }
  return labelAt(cx, cy < 22 ? cy + 14 : cy - 14)
}

function playerOverlays(horizon: ScoutPositionHorizonForecast, view: WorldRect): string {
  const { x, y } = panelProjection(view)
  const groups = new Map<string, { cx: number; cy: number; numbers: number[] }>()
  for (const { player, number } of scoutGroundMarkers(horizon)) {
    const [worldX, worldZ] = player.points[0]!.point
    const key = `${worldX},${worldZ}`
    const previous = groups.get(key)
    if (previous) previous.numbers.push(number)
    else groups.set(key, { cx: x(worldX), cy: y(worldZ), numbers: [number] })
  }
  const occupied = horizon.sectors.map(sector => labelBox(x(sector.point[0]), y(sector.point[1]), 20,
    sector.atLeastTwo >= MIN_SECOND_VEHICLE_CHANCE ? 14 : 9))
  for (const { cx, cy } of groups.values()) occupied.push(labelBox(cx, cy, 5, 5))
  return [...groups.values()].map(({ cx, cy, numbers }) => {
    const label = numbers.join('·')
    const at = markerLabel(cx, cy, label.length, occupied)
    return `<path d="M${cx} ${cy}L${at.x} ${at.y}" stroke="#a4edff" stroke-opacity=".85"/>`
      + `<circle cx="${cx}" cy="${cy}" r="3" fill="#a4edff" stroke="#152333" stroke-width="1.5"/>`
      + `<text x="${at.x}" y="${at.y + 4}" text-anchor="middle" font-size="13" font-weight="700" fill="#a4edff" paint-order="stroke" stroke="#152333" stroke-width="3">${label}</text>`
  }).join('')
}

/** Base images are local tactical maps embedded by the worker. A schematic still shows the same coordinates. */
export function scoutPositionMapSvg(
  forecast: ScoutPositionForecast,
  map: ScoutPositionMap,
  backgrounds: Partial<Record<Team, string>>,
  t: BotText['scout']['positions'],
): string | null {
  const { alternatives } = forecast
  if (!alternatives.some(side => side.horizons.some(hasScoutGroundOverlay))) return null
  const moments = [...new Set(alternatives.flatMap(side => side.horizons.map(h => h.seconds)))].sort((a, b) => a - b)
  const width = (PANEL + GAP) * moments.length - GAP + MARGIN * 2
  const rowHeight = PANEL + 66
  const top = forecast.enemySide === null ? 76 : 56
  const height = top + alternatives.length * rowHeight + 32
  const defs = alternatives.map(({ side }) => backgrounds[side]
    ? `<image id="map-${side}" width="${PANEL}" height="${PANEL}" preserveAspectRatio="none" href="${backgrounds[side]}"/>`
    : `<g id="map-${side}">${schematic(map, side)}</g>`)
  const rows = alternatives.map(({ side, horizons }, row) => {
    const y = top + row * rowHeight
    return `<text x="${MARGIN}" y="${y + 15}" font-size="16" font-weight="700" fill="#ffd7bd">${xml(t.side(side))}</text>`
      + moments.map((seconds, column) => {
        const h = horizons.find(value => value.seconds === seconds)
        const x = MARGIN + column * (PANEL + GAP)
        const circles = h?.sectors.map(sector => sectorOverlay(sector, map.view)).join('') ?? ''
        const markers = h && seconds === SCOUT_NAMED_POSITION_SECONDS ? playerOverlays(h, map.view) : ''
        const note = h?.sectors.length ? t.teams(h.referenceTeams) : t.insufficient
        return `<g transform="translate(${x} ${y + 23})"><text x="0" y="16" font-size="15" fill="#dbe7f3">${xml(t.time(seconds))}</text><g transform="translate(0 24)" clip-path="url(#scout-panel)"><use href="#map-${side}"/>${circles}${markers}</g><text x="0" y="${PANEL + 43}" font-size="12" fill="#b4c7db">${xml(note)}</text></g>`
      }).join('')
  }).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><clipPath id="scout-panel"><rect width="${PANEL}" height="${PANEL}"/></clipPath>${defs.join('')}</defs><rect width="${width}" height="${height}" fill="#111923"/><g font-family="sans-serif"><text x="${MARGIN}" y="29" font-size="21" font-weight="700" fill="#f0f5ff">${xml(t.title)}</text>${forecast.enemySide === null ? `<text x="${MARGIN}" y="52" font-size="14" fill="#b4c7db">${xml(t.unknownSide)}</text>` : ''}${rows}<text x="${MARGIN}" y="${height - 12}" font-size="13" fill="#dbe7f3">${xml(t.chanceLegend(SCOUT_GROUND_RADIUS_M))}</text></g></svg>`
}
