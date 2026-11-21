export interface SpaceTime {
  /** Milliseconds since the replay started. */
  t: number
  /** World coordinates in metres. Y is vertical. */
  x: number
  y: number
  z: number
}

export const TRAJECTORY_COORDINATE_SCALE = 100

export function roundTrajectoryCoordinate(metres: number): number {
  return Math.round(metres * TRAJECTORY_COORDINATE_SCALE) / TRAJECTORY_COORDINATE_SCALE
}

const RETAIN_AFTER_MS = 500
const RETAIN_AFTER_DISTANCE_SQUARED = 4 ** 2
const MAX_INTERPOLATION_ERROR_SQUARED = 0.1 ** 2
// Bound lookahead even if many packets arrive at nearly the same time.
const MAX_SEGMENT_STEPS = 32

function fitsSegment(path: readonly SpaceTime[], from: number, to: number): boolean {
  const start = path[from]!
  const end = path[to]!
  const duration = end.t - start.t
  if (duration <= 0 || to - from > MAX_SEGMENT_STEPS) return false

  for (let index = from + 1; index < to; index++) {
    const point = path[index]!
    const fraction = (point.t - start.t) / duration
    if (fraction <= 0 || fraction >= 1) return false
    const dx = point.x - (start.x + (end.x - start.x) * fraction)
    const dy = point.y - (start.y + (end.y - start.y) * fraction)
    const dz = point.z - (start.z + (end.z - start.z) * fraction)
    if (!(dx * dx + dy * dy + dz * dz <= MAX_INTERPOLATION_ERROR_SQUARED)) return false
  }
  return true
}

/** Keep endpoints and bound the 3D interpolation error at skipped packet times. */
export function thinPath(path: SpaceTime[]): SpaceTime[] {
  if (path.length <= 2) return path
  const retained = [path[0]!]
  let from = 0
  for (let index = 1; index < path.length; index++) {
    if (index - from > 1 && !fitsSegment(path, from, index)) {
      from = index - 1
      retained.push(path[from]!)
    }
    const point = path[index]!
    const start = path[from]!
    const dx = point.x - start.x
    const dy = point.y - start.y
    const dz = point.z - start.z
    if (index === path.length - 1 || point.t - start.t >= RETAIN_AFTER_MS
      || dx * dx + dy * dy + dz * dz >= RETAIN_AFTER_DISTANCE_SQUARED) {
      retained.push(point)
      from = index
    }
  }
  return retained
}
