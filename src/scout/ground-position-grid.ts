import type { ScoutPositionMap, ScoutPositionPoint } from './positions.js'

export const SCOUT_GROUND_RADIUS_M = 100

const MAX_GRID_SIDE = 440
const GRID_EPSILON = 1e-8

export interface ScoutGroundGrid {
  step: number
  firstColumn: number
  firstRow: number
  columns: number
  rows: number
  zeroX: number
  zeroZ: number
  view: ScoutPositionMap['view']
  radiusRows: readonly (readonly [rowOffset: number, columnReach: number])[]
}

export function scoutGroundGrid({ grid, view }: ScoutPositionMap): ScoutGroundGrid | null {
  const width = view.x1 - view.x0
  const height = view.z1 - view.z0
  if (![width, height, grid.step, grid.zeroX, grid.zeroZ].every(Number.isFinite)
    || width <= 0 || height <= 0 || grid.step <= 0) return null
  // Subdivide the in-game grid into cells of up to 25 m on normal ground maps.
  const subdivisions = 4 * Math.max(1, Math.ceil(grid.step / 100))
  const step = Math.max(grid.step / subdivisions, Math.max(width, height) / MAX_GRID_SIDE)
  const firstColumn = Math.floor((view.x0 - grid.zeroX) / step + GRID_EPSILON)
  const firstRow = Math.floor((grid.zeroZ - view.z1) / step + GRID_EPSILON)
  const columns = Math.max(1, Math.ceil((view.x1 - grid.zeroX) / step - GRID_EPSILON) - firstColumn)
  const rows = Math.max(1, Math.ceil((grid.zeroZ - view.z0) / step - GRID_EPSILON) - firstRow)
  if (![firstColumn, firstRow, columns, rows].every(Number.isSafeInteger)) return null
  const reach = Math.min(rows - 1, Math.floor(SCOUT_GROUND_RADIUS_M / step))
  const radiusRows = Array.from({ length: 2 * reach + 1 }, (_, index) => {
    const row = index - reach
    const radiusAtRow = Math.sqrt(Math.max(0, SCOUT_GROUND_RADIUS_M ** 2 - (row * step) ** 2))
    return [row, Math.min(columns - 1, Math.floor(radiusAtRow / step + GRID_EPSILON))] as const
  })
  return { step, firstColumn, firstRow, columns, rows, zeroX: grid.zeroX, zeroZ: grid.zeroZ, view, radiusRows }
}

export const OFF_MAP_GROUND_CELL = -1

export function scoutGroundCell(grid: ScoutGroundGrid, [x, z]: ScoutPositionPoint): number {
  const { view, step, zeroX, zeroZ, firstColumn, firstRow, columns, rows } = grid
  if (!(x >= view.x0 && x < view.x1 && z > view.z0 && z <= view.z1)) return OFF_MAP_GROUND_CELL
  const column = Math.max(0, Math.min(columns - 1, Math.floor((x - zeroX) / step) - firstColumn))
  const row = Math.max(0, Math.min(rows - 1, Math.floor((zeroZ - z) / step) - firstRow))
  return row * columns + column
}

export function scoutGroundPoint(grid: ScoutGroundGrid, cell: number): ScoutPositionPoint {
  const { view, zeroX, zeroZ, step } = grid
  const x = zeroX + (grid.firstColumn + cell % grid.columns) * step
  const z = zeroZ - (grid.firstRow + Math.floor(cell / grid.columns)) * step
  return [(Math.max(x, view.x0) + Math.min(x + step, view.x1)) / 2,
    (Math.max(z - step, view.z0) + Math.min(z, view.z1)) / 2]
}

/** Count vehicles jointly for each candidate centre in one historical team. */
export function scoutGroundTeamCounts(grid: ScoutGroundGrid, occupied: readonly number[], counts: Map<number, number>): void {
  const { columns, rows, radiusRows } = grid
  counts.clear()
  for (const cell of occupied) {
    const column = cell % columns
    const row = Math.floor(cell / columns)
    for (const [offset, reach] of radiusRows) {
      const target = row + offset
      if (target < 0 || target >= rows) continue
      const first = target * columns + Math.max(0, column - reach)
      const last = target * columns + Math.min(columns - 1, column + reach)
      for (let at = first; at <= last; at++) counts.set(at, (counts.get(at) ?? 0) + 1)
    }
  }
}

/** Find the circle containing the most probability mass. Off-map mass stays outside it. */
export function scoutGroundPointEstimator(grid: ScoutGroundGrid) {
  const { columns, rows, radiusRows } = grid
  const mass = new Float64Array(columns * rows)
  const prefix = new Float64Array(rows * (columns + 1))
  return (distribution: readonly (readonly [number, number])[]): { point: ScoutPositionPoint; chance: number } | null => {
    mass.fill(0)
    for (const [cell, chance] of distribution) if (cell >= 0) mass[cell] = chance
    for (let row = 0; row < rows; row++) {
      const start = row * (columns + 1)
      for (let column = 0; column < columns; column++) {
        prefix[start + column + 1] = prefix[start + column]! + mass[row * columns + column]!
      }
    }
    let bestCell = -1
    let bestChance = 0
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        let chance = 0
        for (const [offset, reach] of radiusRows) {
          const target = row + offset
          if (target < 0 || target >= rows) continue
          const start = target * (columns + 1)
          chance += prefix[start + Math.min(columns, column + reach + 1)]! - prefix[start + Math.max(0, column - reach)]!
        }
        const cell = row * columns + column
        if (chance > bestChance || (chance === bestChance && bestCell >= 0 && mass[cell]! > mass[bestCell]!)) {
          bestCell = cell
          bestChance = chance
        }
      }
    }
    return bestCell < 0 ? null : { point: scoutGroundPoint(grid, bestCell), chance: Math.min(1, bestChance) }
  }
}
