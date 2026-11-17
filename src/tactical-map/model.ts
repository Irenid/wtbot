import type { BlkMap, BlkValue } from '../wrpl/blk.js'
import { interpretMission, type AreaShape, type MissionDescriptor, type MissionDifficulty, type MissionMap } from './mission.js'

/**
 * What the game's tactical map shows for a mission, in world coordinates
 * (x east, z north; metres), reverse-engineered from linux64/aces (build of
 * 2026-10-08) and checked on 158 in-game respawn-map snapshots (wt-tools): the
 * predicted grid lines are within 3 px of the snapshot's in all of them.
 *
 * The tank map record (level loader 0x266f570): map_min/map_max from
 * tankMapCoord0/1 (the texture's world rect), grid zero from
 * tankGridZeroPoint (default: the rect's north-west corner), size from
 * tankGridSize (default: the rect), steps from tankGridSteps (default 1, 1:
 * no grid) through adjustGridSteps. With useAlternativeMapCoord (the mission
 * setting after its difficulty override) a key of the level's
 * alternativeMapCoord block wins over the level's own (point getter 0x1bc55b0).
 *
 * The mission (0x266ef00): every area a missionBattleArea action marks
 * ground and mapArea (any team) joins one XZ bounding box; it replaces the
 * grid zero (its north-west corner) and size, and the steps are recomputed
 * with the action's newGridHorizontalCellCount. The texture rect stays.
 *
 * The respawn map shows a square of the grid's longer side around its centre,
 * moved back inside the texture rect when it overhangs; the grid lattice runs
 * through the whole view.
 *
 * The air map (the airplane record, the map of aircraft in a ground battle):
 * map_min/map_max from mapCoord0/1, the texture customLevelMap or
 * "<level>_map", colour mapColorMult, grid zero gridZeroPoint (default the
 * north-west corner), steps gridSteps (default 2000) through adjustGridSteps,
 * and no grid size key: the grid spans the whole rect (0x266fb5f). Areas a
 * missionBattleArea marks air and airMapArea replace its zero and size;
 * squadron missions mark none (their actions say air: false), so their air
 * map is the level's: 65 536 m, a 6 500 m grid.
 */

export interface WorldRect {
  x0: number
  z0: number
  x1: number
  z1: number
}

export type Team = 'A' | 'B'

/** The game's map types drawn here: the tank map (respawn screen of ground vehicles) and the air map. */
export type MapKind = 'tank' | 'air'

export interface MapZone {
  letter: string
  x: number
  z: number
  radius: number
}

export type SpawnKind = 'tank' | 'fighter' | 'bomber' | 'helicopter' | 'ucav' | 'airfield' | 'other'

export interface MapSpawn {
  team: Team
  x: number
  z: number
  kind: SpawnKind
}

/** A battle-area shape on the ground plane: a convex polygon (a box, an ellipse's outline) or a circle. */
export type GroundShape =
  | { kind: 'polygon'; points: [number, number][] }
  | { kind: 'circle'; x: number; z: number; r: number }

export interface MapBattleAreas {
  /** Where the team may drive: battle areas that are neither kill nor detection areas. */
  allowed: GroundShape[]
  /** Kill areas (exclusions): out of bounds although inside the allowed areas. */
  kill: GroundShape[]
  /**
   * The tank map's detection areas: where the team shows on the enemy's minimap, the enemy's spawn
   * zones (team_killareas_template t1/t2_killarea; kill areas in simulator battles only).
   */
  detection: GroundShape[]
}

export interface TacticalMapModel {
  mission: string
  level: string
  kind: MapKind
  difficulty: MissionDifficulty
  /** The world rect the map image shows. */
  view: WorldRect
  /** The texture's world rect (tankMapCoord0/1, mapCoord0/1). */
  texture: { name: string; rect: WorldRect; colorMult: [number, number, number, number] }
  /** The air view's detailed ground texture, registered by tankMapCoord0/1. */
  detailTexture?: TacticalMapModel['texture']
  /** Grid lattice: lines at zero.x + k·step and zero.z − k·step. */
  grid: { zeroX: number; zeroZ: number; step: number; sizeX: number; sizeZ: number }
  showCellSize: boolean
  /** battleAreaColorPresets entry of the mission (hud.blk), or null. */
  battleAreaPreset: string | null
  areas: Record<Team, MapBattleAreas>
  zones: MapZone[]
  spawns: MapSpawn[]
  missionMap: MissionMap
}

export type BlkSource = (archive: 'mis.vromfs.bin' | 'aces.vromfs.bin', name: string) => BlkMap | null

/**
 * The session descriptor of squadron battles, which the server keeps (neither
 * the client nor the replay has it): force_plane_airfield_spawn sends every
 * aircraft but bombers to the runway (t1_airfield) and bombers to the
 * "_arcade" air spawns at any rank, instead of the rank's air spawns. Of
 * 230,242 aircraft in 49,771 battles (2026-07-15..10-12, BR caps 8.0–10.7),
 * every first track point lies within 3 km of the bases this draws: a runway
 * end (median 1,633 m from the airfield object), a helipad, or an "_arcade"
 * spawn (median 127 m). Measurements: docs/tactical-maps.md.
 */
export const SQUADRON_BATTLE_DESCRIPTOR: MissionDescriptor = { force_plane_airfield_spawn: true }

/** gameplay.blk tacticalMap tables of 2026-10-09: row x is the grid's longer side in metres. */
const DEFAULT_CELL_COUNT: [number, number][] = [[0, 7], [4999, 7], [5000, 10]]
const DEFAULT_GRID_STEP_DIV: [number, number][] = [[0, 5], [299, 5], [300, 10], [1399, 10], [1400, 25], [2599, 25], [2600, 50], [9999, 50], [10000, 100]]

const isMap = (value: BlkValue | undefined): value is BlkMap =>
  value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value)

const point2 = (value: BlkValue | undefined): [number, number] | null => {
  // A repeated key holds its occurrences; the game reads the first one.
  const first = Array.isArray(value) && Array.isArray(value[0]) ? value[0] : value
  return Array.isArray(first) && first.length >= 2 && typeof first[0] === 'number' && typeof first[1] === 'number'
    ? [first[0], first[1]]
    : null
}

/** A gameplay.blk table: `row` points (x, value), sorted by x. */
function table(node: BlkValue | undefined, fallback: [number, number][]): [number, number][] {
  const rows = isMap(node) ? node['row'] : undefined
  const list = Array.isArray(rows) && Array.isArray(rows[0]) ? rows : rows === undefined ? [] : [rows]
  const parsed = list.map(point2).filter((row): row is [number, number] => row !== null).sort((a, b) => a[0] - b[0])
  return parsed.length > 0 ? parsed : fallback
}

/** 0x266d6e0's lookup: linear between rows, clamped at both ends. */
function lerpTable(rows: [number, number][], x: number): number {
  if (x <= rows[0]![0]) return rows[0]![1]
  if (x >= rows[rows.length - 1]![0]) return rows[rows.length - 1]![1]
  for (let i = 1; i < rows.length; i++) {
    const [x0, v0] = rows[i - 1]!
    const [x1, v1] = rows[i]!
    if (x < x1) return v0 + ((v1 - v0) * (x - x0)) / (x1 - x0)
  }
  return rows[rows.length - 1]![1]
}

/**
 * adjustSteps (0x266d6e0): a step of 1 or less keeps the grid as it is; a
 * cell count gives size / cells; otherwise floor(m / (cells(m)·unit(m)))·unit(m)
 * for the longer side m. The step is square: the x step is used for both.
 */
export function gridStep(sizeX: number, sizeZ: number, cells: number, current: number, cellCount = DEFAULT_CELL_COUNT, stepDiv = DEFAULT_GRID_STEP_DIV): number {
  if (current <= 1) return current
  if (cells > 0) return sizeX / cells
  const m = Math.max(sizeX, sizeZ)
  const unit = lerpTable(stepDiv, m)
  return Math.floor(m / (lerpTable(cellCount, m) * unit)) * unit
}

/**
 * An area's XZ bounds as the game computes them (0x1e3f1f0; the loader stores the tm's axes a, b, c
 * unchanged, 0x1e03712): a box or cylinder spans the rotated unit cube [-0.5, 0.5]³, a cylinder at
 * least its radius |a| on each axis; a sphere ±0.5·max(|a|, |b|, |c|).
 */
export function areaRect(area: AreaShape): WorldRect {
  const [a, b, c, p] = area.tm
  if (area.type === 'Point') return { x0: p[0]!, z0: p[2]!, x1: p[0]!, z1: p[2]! }
  if (area.type === 'Sphere') {
    const r = 0.5 * Math.max(Math.hypot(...a), Math.hypot(...b), Math.hypot(...c))
    return { x0: p[0]! - r, z0: p[2]! - r, x1: p[0]! + r, z1: p[2]! + r }
  }
  const min = area.type === 'Cylinder' ? Math.hypot(...a) : 0
  const hx = Math.max(0.5 * (Math.abs(a[0]!) + Math.abs(b[0]!) + Math.abs(c[0]!)), min)
  const hz = Math.max(0.5 * (Math.abs(a[2]!) + Math.abs(b[2]!) + Math.abs(c[2]!)), min)
  return { x0: p[0]! - hx, z0: p[2]! - hz, x1: p[0]! + hx, z1: p[2]! + hz }
}

/** Outline vertices of an elliptic footprint: 0.2 m off a 700 m semi-axis. */
const ELLIPSE_SEGMENTS = 128

/**
 * The area's footprint as the game tests a point in the area's frame (0x1e3f3a0): a box's corners
 * in order; a cylinder the unit circle, a sphere the circle of radius 0.5, so the ellipse
 * p + k·(cos t·a + sin t·c), k = 1 or 0.5: a circle when a and c are equal and orthogonal.
 */
export function groundShape(area: AreaShape): GroundShape | null {
  const [a, , c, p] = area.tm
  if (area.type === 'Box') {
    const corner = (u: number, v: number): [number, number] => [p[0]! + (u * a[0]! + v * c[0]!) / 2, p[2]! + (u * a[2]! + v * c[2]!) / 2]
    return { kind: 'polygon', points: [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)] }
  }
  if (area.type === 'Point') return null
  const k = area.type === 'Sphere' ? 0.5 : 1
  const ra = k * Math.hypot(a[0]!, a[2]!)
  const rc = k * Math.hypot(c[0]!, c[2]!)
  const cos = (a[0]! * c[0]! + a[2]! * c[2]!) / (Math.hypot(a[0]!, a[2]!) * Math.hypot(c[0]!, c[2]!) || 1)
  if (Math.abs(ra - rc) <= 1e-3 * Math.max(ra, rc) && Math.abs(cos) <= 1e-3) return { kind: 'circle', x: p[0]!, z: p[2]!, r: Math.max(ra, rc) }
  const points: [number, number][] = []
  for (let i = 0; i < ELLIPSE_SEGMENTS; i++) {
    const t = (2 * Math.PI * i) / ELLIPSE_SEGMENTS
    points.push([p[0]! + k * (Math.cos(t) * a[0]! + Math.sin(t) * c[0]!), p[2]! + k * (Math.cos(t) * a[2]! + Math.sin(t) * c[2]!)])
  }
  return { kind: 'polygon', points }
}

/** The view: a square of the grid's longer side around its centre, moved back inside `bounds`. */
export function viewRect(grid: { zeroX: number; zeroZ: number; sizeX: number; sizeZ: number }, bounds: WorldRect): WorldRect {
  const side = Math.max(grid.sizeX, grid.sizeZ)
  const cx = grid.zeroX + grid.sizeX / 2
  const cz = grid.zeroZ - grid.sizeZ / 2
  let x0 = cx - side / 2
  let z1 = cz + side / 2
  if (side <= bounds.x1 - bounds.x0) x0 = Math.min(Math.max(x0, bounds.x0), bounds.x1 - side)
  if (side <= bounds.z1 - bounds.z0) z1 = Math.max(Math.min(z1, bounds.z1), bounds.z0 + side)
  return { x0, z0: z1 - side, x1: x0 + side, z1 }
}

/**
 * Grid labels at the lattice cells whose centre is strictly inside the visible
 * rect (alaska_town_dom: 7.5 cells, no "8" and no "h" on the snapshot), named
 * from the map's own view: its first such column is "1", its first row "a". A
 * crop of the air map keeps the whole map's cell names; cells outside the view
 * get none.
 */
export function gridLabels(model: { grid: { zeroX: number; zeroZ: number; step: number }; view: WorldRect }, visible: WorldRect = model.view): { columns: { x: number; label: string }[]; rows: { z: number; label: string }[] } {
  const { grid, view } = model
  const columns: { x: number; label: string }[] = []
  const rows: { z: number; label: string }[] = []
  if (grid.step <= 1) return { columns, rows }
  const eps = 1e-3
  const step = grid.step
  // The view's first column and row: the first lattice cells whose centre is inside it.
  const firstColumn = Math.floor((view.x0 + eps - grid.zeroX) / step - 0.5) + 1
  const firstRow = Math.floor((grid.zeroZ - view.z1 + eps) / step - 0.5) + 1
  for (let k = Math.floor((visible.x0 - grid.zeroX) / step) - 1; grid.zeroX + (k + 0.5) * step < visible.x1 - eps; k++) {
    const x = grid.zeroX + (k + 0.5) * step
    if (x > visible.x0 + eps && x < view.x1 - eps && k >= firstColumn) columns.push({ x, label: String(k - firstColumn + 1) })
  }
  for (let k = Math.floor((grid.zeroZ - visible.z1) / step) - 1; grid.zeroZ - (k + 0.5) * step > visible.z0 + eps; k++) {
    const z = grid.zeroZ - (k + 0.5) * step
    if (z < visible.z1 - eps && z > view.z0 + eps && k >= firstRow && k - firstRow < 26) rows.push({ z, label: String.fromCharCode(97 + k - firstRow) })
  }
  return { columns, rows }
}

/**
 * The icon kind of a respawn base (hud.blk tacticalMap): tags name the unit
 * classes it spawns; a base without tags takes any aircraft
 * (t1_air_spawn_hardcore); isAirfield is a runway (t1_airfield) or, with
 * helicopter tags, a helipad.
 */
function spawnKind(tags: string[], isAirfield: boolean): SpawnKind {
  if (tags.includes('tank')) return 'tank'
  if (tags.some((tag) => tag.includes('helicopter'))) return 'helicopter'
  if (tags.includes('type_strike_ucav')) return 'ucav'
  if (isAirfield) return 'airfield'
  if (tags.some((tag) => tag.includes('bomber'))) return 'bomber'
  if (tags.length === 0 || tags.some((tag) => tag.includes('fighter') || tag === 'air' || tag === 'type_assault' || tag === 'type_interceptor')) return 'fighter'
  return 'other'
}

/** The level keys of a map record (level loader 0x266f570) and the record's defaults. */
const RECORD_KEYS: Record<MapKind, {
  coord0: string
  coord1: string
  zero: string
  steps: string
  /** null: the record has no size key and the grid spans the texture rect. */
  size: string | null
  defaultSteps: number
  colorMult: string
  texture: string
  suffix: string
}> = {
  tank: { coord0: 'tankMapCoord0', coord1: 'tankMapCoord1', zero: 'tankGridZeroPoint', steps: 'tankGridSteps', size: 'tankGridSize', defaultSteps: 1, colorMult: 'tankMapColorMult', texture: 'customLevelTankMap', suffix: '_tankmap' },
  air: { coord0: 'mapCoord0', coord1: 'mapCoord1', zero: 'gridZeroPoint', steps: 'gridSteps', size: null, defaultSteps: 2000, colorMult: 'mapColorMult', texture: 'customLevelMap', suffix: '_map' },
}

function levelTexture(
  settings: BlkMap,
  get: (key: string) => [number, number] | null,
  level: string,
  kind: MapKind,
): TacticalMapModel['texture'] | null {
  const keys = RECORD_KEYS[kind]
  const min: [number, number] = get(keys.coord0) ?? [-15000, -15000]
  const max: [number, number] = get(keys.coord1) ?? [15000, 15000]
  if (![...min, ...max].every(Number.isFinite) || !(max[0] > min[0] && max[1] > min[1])) return null
  const name = (typeof settings[keys.texture] === 'string' ? settings[keys.texture] as string : `${level}${keys.suffix}`)
    .replace(/[*$?].*$/, '')
  const mult = settings[keys.colorMult]
  const colorMult: [number, number, number, number] = Array.isArray(mult) && mult.length === 4 && mult.every((x) => typeof x === 'number')
    // BLK colours are E3DCOLOR bytes: blue, green, red, alpha.
    ? [mult[2] as number, mult[1] as number, mult[0] as number, mult[3] as number]
    : [255, 255, 255, 255]
  return { name, rect: { x0: min[0], z0: min[1], x1: max[0], z1: max[1] }, colorMult }
}

export function buildTacticalMapModel(
  missionRel: string,
  source: BlkSource,
  options: { difficulty?: MissionDifficulty; balanceLevel?: number; kind?: MapKind; descriptor?: MissionDescriptor } = {},
): TacticalMapModel {
  const difficulty = options.difficulty ?? 'realistic'
  const kind = options.kind ?? 'tank'
  const keys = RECORD_KEYS[kind]
  const missionMap = interpretMission(missionRel, (rel) => source('mis.vromfs.bin', rel), {
    difficulty,
    balanceLevel: options.balanceLevel ?? 0,
    descriptor: options.descriptor ?? SQUADRON_BATTLE_DESCRIPTOR,
  })
  const level = missionMap.level.replace(/^.*[/\\]/, '').replace(/\.bin$/i, '')
  const settings = source('aces.vromfs.bin', `levels/${level}.blk`)
  if (!settings) throw new Error(`level ${level} has no settings in aces.vromfs.bin`)
  const gameplay = source('aces.vromfs.bin', 'config/gameplay.blk')
  const tactical = gameplay && isMap(gameplay['tacticalMap']) ? gameplay['tacticalMap'] : {}
  const cellCount = table(tactical['cellCount'], DEFAULT_CELL_COUNT)
  const stepDiv = table(tactical['gridStepDiv'], DEFAULT_GRID_STEP_DIV)

  const alternative = missionMap.settings['useAlternativeMapCoord'] === true && isMap(settings['alternativeMapCoord'])
    ? settings['alternativeMapCoord']
    : null
  const get = (key: string): [number, number] | null => point2(alternative?.[key]) ?? point2(settings[key])
  const texture = levelTexture(settings, get, level, kind)
  if (!texture) throw new Error(`level ${level} has an empty ${kind} map rect`)
  const textureRect = texture.rect
  const mapMin: [number, number] = [textureRect.x0, textureRect.z0]
  const mapMax: [number, number] = [textureRect.x1, textureRect.z1]
  const detailTexture = kind === 'air' ? levelTexture(settings, get, level, 'tank') : null
  const zero = get(keys.zero)
  const size = (keys.size === null ? null : get(keys.size)) ?? [mapMax[0] - mapMin[0], mapMax[1] - mapMin[1]]
  const levelStep = (get(keys.steps) ?? [keys.defaultSteps, keys.defaultSteps])[0]
  // "numY < 0! Incorrect tankGridZeroPoint" (0x266ffe3, gridZeroPoint 0x2670044): a zero below the rect falls back to its corner.
  const levelZero: [number, number] = zero && zero[1] > mapMin[1] ? zero : [mapMin[0], mapMax[1]]
  let grid = {
    zeroX: levelZero[0],
    zeroZ: levelZero[1],
    sizeX: size[0],
    sizeZ: size[1],
    step: gridStep(size[0], size[1], 0, levelStep, cellCount, stepDiv),
  }
  // The union (0x266ef00): flags ground|mapArea (0x30) for the tank map, air|airMapArea (0x401) for the air map.
  const mapAreas = missionMap.battleAreas.filter((area) => (kind === 'tank' ? area.mapArea && area.ground : area.airMapArea && area.air))
  if (mapAreas.length > 0) {
    const rects = mapAreas.map((area) => areaRect(area.area))
    const x0 = Math.min(...rects.map((r) => r.x0))
    const z0 = Math.min(...rects.map((r) => r.z0))
    const x1 = Math.max(...rects.map((r) => r.x1))
    const z1 = Math.max(...rects.map((r) => r.z1))
    const cells = mapAreas.find((area) => area.newGridHorizontalCellCount > 0)?.newGridHorizontalCellCount ?? 0
    grid = { zeroX: x0, zeroZ: z1, sizeX: x1 - x0, sizeZ: z1 - z0, step: gridStep(x1 - x0, z1 - z0, cells, grid.step, cellCount, stepDiv) }
  }
  const view = viewRect(grid, textureRect)

  // A team's battle areas of the map's unit class: ground areas on the tank map, air areas on the air map.
  const areasFor = (team: Team): MapBattleAreas => {
    const mine = missionMap.battleAreas.filter((area) => (kind === 'tank' ? area.ground : area.air) && (area.team === 'Both' || area.team === team))
    const shapes = (list: typeof mine): GroundShape[] =>
      list.map((area) => groundShape(area.area)).filter((shape): shape is GroundShape => shape !== null)
    return {
      allowed: shapes(mine.filter((area) => !area.killArea && !area.detectionArea)),
      kill: shapes(mine.filter((area) => area.killArea)),
      // The air map's own detection areas (air_spawn_template ada__*) are not drawn.
      detection: kind === 'tank' ? shapes(mine.filter((area) => area.detectionArea && !area.killArea)) : [],
    }
  }

  const zones = missionMap.captureZones.map((zone) => ({
    letter: String.fromCharCode(65 + zone.index),
    x: zone.area.tm[3][0]!,
    z: zone.area.tm[3][2]!,
    radius: (areaRect(zone.area).x1 - areaRect(zone.area).x0) / 2,
  }))

  const spawns: MapSpawn[] = []
  for (const base of missionMap.respawnBases) {
    if (!base.showOnMap || base.team === 'Both') continue
    const spawn = spawnKind(base.tags, base.isAirfield)
    for (const area of base.areas) spawns.push({ team: base.team, x: area.tm[3][0]!, z: area.tm[3][2]!, kind: spawn })
  }

  return {
    mission: missionRel,
    level,
    kind,
    difficulty,
    view,
    texture,
    ...(detailTexture ? { detailTexture } : {}),
    grid,
    showCellSize: missionMap.settings['showTacticalMapCellSize'] === true,
    battleAreaPreset: typeof missionMap.settings['battleAreaColorPreset'] === 'string' ? missionMap.settings['battleAreaColorPreset'] : null,
    areas: { A: areasFor('A'), B: areasFor('B') },
    zones,
    spawns,
    missionMap,
  }
}
