import type { BotText } from '../i18n/index.js'
import type { Team, WorldRect } from '../tactical-map/model.js'
import type { ScoutPositionForecast, ScoutPositionMap } from './positions.js'

const PANEL = 366
const GAP = 12
const MARGIN = 18
const MIN_SECOND_VEHICLE_CHANCE = 0.1
const percent = (chance: number): string => `${Math.min(99, Math.round(chance * 100))}%`
const xml = (text: string): string => text.replace(/[&<>"']/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]!)

/** The ground grid uses lettered rows and one-based columns. */
export function scoutCellLabel(cell: WorldRect, grid: ScoutPositionMap['grid']): string {
  return gridLabel((cell.x0 + cell.x1) / 2, (cell.z0 + cell.z1) / 2, grid)
}

function gridLabel(x: number, z: number, grid: ScoutPositionMap['grid']): string {
  const row = Math.floor((grid.zeroZ - z) / grid.step)
  const column = Math.floor((x - grid.zeroX) / grid.step)
  if (row < 0 || row >= 26 || column < 0 || column >= 99) return ''
  return `${String.fromCharCode(65 + row)}${column + 1}`
}

export function scoutSectorLabel(bounds: WorldRect, grid: ScoutPositionMap['grid']): string {
  const dx = Math.min(1e-3, (bounds.x1 - bounds.x0) / 2)
  const dz = Math.min(1e-3, (bounds.z1 - bounds.z0) / 2)
  const first = gridLabel(bounds.x0 + dx, bounds.z1 - dz, grid)
  const last = gridLabel(bounds.x1 - dx, bounds.z0 + dz, grid)
  return first && last && first !== last ? `${first}–${last}` : first || last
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
  const b = sector.bounds
  const clip = (value: number) => Math.max(0, Math.min(PANEL, value))
  const left = clip(x(b.x0))
  const top = clip(y(b.z1))
  const width = clip(x(b.x1)) - left
  const height = clip(y(b.z0)) - top
  if (width < 2 || height < 2) return ''
  const cx = left + width / 2
  const cy = top + height / 2
  const label = percent(sector.atLeastOne)
  const second = sector.atLeastTwo >= MIN_SECOND_VEHICLE_CHANCE ? `≥2 ${percent(sector.atLeastTwo)}` : ''
  const probability = Math.max(0, Math.min(1, sector.atLeastOne))
  const marks = width >= 28 && height >= 20 ? [
    `<text x="${cx}" y="${cy + (second && height >= 43 ? -2 : 5)}" fill="#fff8ea" text-anchor="middle" font-size="15" font-weight="700" paint-order="stroke" stroke="#17202b" stroke-width="3">${label}</text>`,
    ...(second && height >= 43 ? [`<text x="${cx}" y="${cy + 15}" fill="#fff8ea" text-anchor="middle" font-size="12" paint-order="stroke" stroke="#17202b" stroke-width="3">${second}</text>`] : []),
  ] : []
  return `<rect x="${left}" y="${top}" width="${width}" height="${height}" fill="#f58445" fill-opacity="${(0.16 + probability * 0.58).toFixed(2)}" stroke="#ffbf8d" stroke-opacity=".92"/>${marks.join('')}`
}

/** Base images are local tactical maps embedded by the worker. A schematic still shows the same coordinates. */
export function scoutPositionMapSvg(
  forecast: ScoutPositionForecast,
  map: ScoutPositionMap,
  backgrounds: Partial<Record<Team, string>>,
  t: BotText['scout']['positions'],
): string | null {
  const { alternatives } = forecast
  if (!alternatives.some(side => side.horizons.some(h => h.sectors.length > 0))) return null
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
        const shapes = h?.sectors.map(sector => sectorOverlay(sector, map.view)).join('') ?? ''
        const note = shapes ? t.teams(h!.referenceTeams) : t.insufficient
        return `<g transform="translate(${x} ${y + 23})"><text x="0" y="16" font-size="15" fill="#dbe7f3">${xml(t.time(seconds))}</text><g transform="translate(0 24)"><use href="#map-${side}"/>${shapes}</g><text x="0" y="${PANEL + 43}" font-size="12" fill="#b4c7db">${xml(note)}</text></g>`
      }).join('')
  }).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs>${defs.join('')}</defs><rect width="${width}" height="${height}" fill="#111923"/><g font-family="sans-serif"><text x="${MARGIN}" y="29" font-size="21" font-weight="700" fill="#f0f5ff">${xml(t.title)}</text>${forecast.enemySide === null ? `<text x="${MARGIN}" y="52" font-size="14" fill="#b4c7db">${xml(t.unknownSide)}</text>` : ''}${rows}<text x="${MARGIN}" y="${height - 12}" font-size="13" fill="#dbe7f3">${xml(t.chanceLegend)}</text></g></svg>`
}
