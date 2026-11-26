import type { Team, WorldRect } from '../tactical-map/model.js'
import type { ScoutLocalMapEvidence } from './feed.js'
import { matchingScoutMissions, type ScoutMissionCandidate } from './mission-context.js'
import type { ScoutPositionMap } from './positions.js'

export interface ScoutPositionGeometry {
  ground: ScoutPositionMap
  air: ScoutPositionMap | null
  bounds: readonly WorldRect[]
}

export interface ScoutPositionMission<T extends ScoutMissionCandidate = ScoutMissionCandidate> {
  mission: T
  enemySide: Team | null
  source: 'scoreboard' | 'local'
}

const opposite = (team: Team): Team => team === 'A' ? 'B' : 'A'

function closeRect(a: WorldRect, b: WorldRect): boolean {
  const distance = Math.max(12, 0.006 * Math.min(b.x1 - b.x0, b.z1 - b.z0))
  return Math.abs(a.x0 - b.x0) <= distance && Math.abs(a.x1 - b.x1) <= distance
    && Math.abs(a.z0 - b.z0) <= distance && Math.abs(a.z1 - b.z1) <= distance
}

function spawnMatch(spawn: ScoutLocalMapEvidence['spawns'][number], geometry: ScoutPositionGeometry): { side: Team; distance: number } | null {
  const spawns = (spawn.kind === 'tank' ? geometry.ground : geometry.air)?.spawns ?? []
  const distances: Record<Team, number> = { A: Infinity, B: Infinity }
  for (const candidate of spawns) {
    if (candidate.kind !== spawn.kind) continue
    distances[candidate.team] = Math.min(distances[candidate.team], Math.hypot(spawn.x - candidate.x, spawn.z - candidate.z))
  }
  const side: Team = distances.A <= distances.B ? 'A' : 'B'
  const distance = distances[side]
  const otherDistance = distances[opposite(side)]
  const limit = spawn.kind === 'tank' ? 160 : 500
  return distance <= limit && otherDistance - distance > limit ? { side, distance } : null
}

function localMatch(evidence: ScoutLocalMapEvidence, geometry: ScoutPositionGeometry): number | null {
  const { grid } = geometry.ground
  const localGrid = evidence.grid
  const step = Math.abs(grid.step - localGrid.stepX) <= 3 && Math.abs(grid.step - localGrid.stepZ) <= 3
  const gridOrigin = Math.abs(grid.zeroX - localGrid.zeroX) <= 18 && Math.abs(grid.zeroZ - localGrid.zeroZ) <= 18
  const gridMatch = step && gridOrigin
  const bounds = geometry.bounds.some(candidate => closeRect(evidence.bounds, candidate))
  const zoneTolerance = Math.max(20, Math.min(50, grid.step * 0.2))
  const zones = new Set<number>()
  let zoneError = 0
  for (const observed of evidence.zones) {
    const scores = geometry.ground.zones.map((zone, index) => ({
      index,
      distance: observed.label && zone.letter !== observed.label ? Infinity : Math.hypot(zone.x - observed.x, zone.z - observed.z),
    })).filter(candidate => !zones.has(candidate.index))
    const best = scores.reduce<(typeof scores)[number] | null>((closest, score) => !closest || score.distance < closest.distance ? score : closest, null)
    if (!best || best.distance > zoneTolerance) return null
    zones.add(best.index)
    zoneError += best.distance
  }
  const spawns = new Set(evidence.spawns.flatMap(spawn => {
    const match = spawnMatch(spawn, geometry)
    return match ? [`${spawn.kind}:${match.side}`] : []
  }))
  const sameZones = zones.size > 0 && zones.size === geometry.ground.zones.length
  if (!(sameZones && zones.size >= 2) && !(sameZones && (gridMatch || bounds || spawns.size >= 2))
    && !(zones.size === 0 && gridMatch && bounds && spawns.size >= 2)) return null

  // Modes that differ in capture layout cannot win on coincident bounds alone.
  return (sameZones ? 10 + zones.size : zones.size) + Number(step) + 2 * Number(gridMatch) + 2 * Number(bounds)
    + Math.min(3, spawns.size) - zoneError / (Math.max(1, zones.size) * zoneTolerance)
}

export function scoutEnemySpawnSide(evidence: ScoutLocalMapEvidence, geometry: ScoutPositionGeometry): Team | null {
  const votes = new Set<Team>()
  for (const spawn of evidence.spawns) {
    if (spawn.side === 'unknown') continue
    const match = spawnMatch(spawn, geometry)
    if (match) votes.add(spawn.side === 'enemy' ? match.side : opposite(match.side))
  }
  return votes.size === 1 ? [...votes][0]! : null
}

export function resolveScoutPositionMission<T extends ScoutMissionCandidate>(
  missionLines: readonly string[],
  missions: readonly T[],
  local: ScoutLocalMapEvidence | null,
  geometryOf: (mission: T) => ScoutPositionGeometry | null,
): ScoutPositionMission<T> | null {
  const matching = matchingScoutMissions(missionLines, missions)
  const text = [...new Map(matching.map(candidate => [candidate.mission, candidate])).values()]
  if (text.length === 1) {
    const mission = text[0]!
    const geometry = local ? geometryOf(mission) : null
    return { mission, enemySide: local && geometry && localMatch(local, geometry) !== null ? scoutEnemySpawnSide(local, geometry) : null, source: 'scoreboard' }
  }
  if (!local) return null

  const candidates = [...new Map((text.length > 0 ? text : missions).map(mission => [mission.mission, mission])).values()]
  const scored = candidates.flatMap(mission => {
    const geometry = geometryOf(mission)
    const score = geometry ? localMatch(local, geometry) : null
    return score === null || !geometry ? [] : [{ mission, geometry, score }]
  }).sort((a, b) => b.score - a.score)
  const first = scored[0]
  if (!first || first.score - (scored[1]?.score ?? -Infinity) < 1.5) return null
  return { mission: first.mission, enemySide: scoutEnemySpawnSide(local, first.geometry), source: 'local' }
}
