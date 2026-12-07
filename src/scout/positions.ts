import type { MapSpawn, TacticalMapModel, Team } from '../tactical-map/model.js'
import { isAiDrivenSlot, vehicleIdOfModel } from '../wrpl/player-events.js'
import type { ReplayEvents, ReplayKill, ReplayUnitPath, SpaceTime } from '../wrpl/replay-events.js'
import type { VehicleClass } from '../wrpl/vehicles.js'
import {
  OFF_MAP_GROUND_CELL, SCOUT_GROUND_RADIUS_M, scoutGroundCell, scoutGroundGrid, scoutGroundPoint, scoutGroundPointEstimator,
  scoutGroundTeamCounts, type ScoutGroundGrid,
} from './ground-position-grid.js'
import type { ScoutClass, VehicleChance } from './model.js'

export const SCOUT_POSITION_HORIZONS = [60, 90, 120] as const
export type ScoutPositionHorizon = (typeof SCOUT_POSITION_HORIZONS)[number]
type ScoutSpawn = Pick<MapSpawn, 'team' | 'x' | 'z'> & { kind: string }
export type ScoutPositionMap = Pick<TacticalMapModel, 'grid' | 'view' | 'zones'> & { spawns: readonly ScoutSpawn[] }
export type ScoutPositionPoint = readonly [x: number, z: number]
export type ScoutPositionSample = ScoutPositionPoint | 'unspawned' | 'destroyed' | null
export type ScoutAirSector = 'approach' | 'left' | 'right' | 'objectives' | 'beyond'

type Samples<T> = readonly [T, T, T]
type ClassOf = (vehicleId: string) => VehicleClass
type GroundClass = 'T' | 'L' | 'AA'
type AirClass = 'F' | 'H'

export interface ScoutPositionRosterPlayer {
  userId: string
  /** Replay team index, independent of where the team spawned. */
  team: number
  clanTag?: string | null
  vehicle?: string | null
  nick?: string | null
  name?: string | null
  botUserId?: string | null
  slotNick?: string | null
}

export interface ScoutPositionHistoryPlayer {
  userId: string
  vehicleId: string | null
  cls: VehicleClass
  /** The first unit at each horizon. Null is a gap, including a first spawn with no track. */
  positions: Samples<ScoutPositionSample>
  /** Relative to the battle's own BR-dependent airfields or helipads. */
  airSectors?: Samples<ScoutAirSector | null>
}

export interface ScoutPositionHistoryTeam {
  side: Team
  clanTag: string | null
  players: readonly ScoutPositionHistoryPlayer[]
}

export interface ScoutPositionHistory {
  br: number | null
  teams: readonly ScoutPositionHistoryTeam[]
}

export interface ScoutPositionForecastPlayer {
  userId: string
  nick: string
  classChances: Readonly<Record<ScoutClass, number>>
  vehicles: readonly VehicleChance[]
  newVehicles?: readonly VehicleChance[]
}

export interface ScoutPositionForecastInput {
  /** Finished battles of this exact mission, available at the time of the prediction. */
  history: readonly ScoutPositionHistory[]
  groundMap: ScoutPositionMap
  airMap?: ScoutPositionMap | null
  br: number | null
  enemySide: Team | null
  squadronTags?: readonly string[]
  players: readonly ScoutPositionForecastPlayer[]
  classOf: ClassOf
  expectedClasses?: Readonly<Partial<Record<ScoutClass, number>>>
}

export interface ScoutGroundSector {
  point: ScoutPositionPoint
  /** Joint team occupancy within SCOUT_GROUND_RADIUS_M of the point. */
  atLeastOne: number
  atLeastTwo: number
}

export interface ScoutGroundVehiclePosition {
  /** Null conditions on a ground start of any model. */
  vehicleId: string | null
  point: ScoutPositionPoint
  /** Chance within SCOUT_GROUND_RADIUS_M, conditional on an active first ground track. */
  chance: number
}

export interface ScoutGroundPlayerPosition {
  nick: string
  groundChance: number
  referenceTracks: number
  referencePlayerTracks: number
  points: ScoutGroundVehiclePosition[]
}

export interface ScoutAirPosition {
  cls: AirClass
  referenceTracks: number
  expectedPlayers: number
  /** Directions conditional on an active first aircraft of this class. */
  sectors: { sector: ScoutAirSector; chance: number }[]
}

export interface ScoutAirPlayerPosition {
  nick: string
  cls: AirClass
  /** Probability that this class is the first spawn. */
  spawnChance: number
  referenceTracks: number
  /** Same-side tracks used for the personal prior. */
  referencePlayerTracks: number
  /** Directions conditional on an active first aircraft of this class. */
  sectors: { sector: ScoutAirSector; chance: number }[]
}

export interface ScoutPositionHorizonForecast {
  seconds: ScoutPositionHorizon
  referenceTeams: number
  referenceSquadronTeams: number
  /** Coverage of historical samples, rather than positional accuracy. */
  confidence: 'low' | 'medium' | 'high'
  sectors: ScoutGroundSector[]
  players: ScoutGroundPlayerPosition[]
  air: ScoutAirPosition[]
  airPlayers: ScoutAirPlayerPosition[]
}

export interface ScoutPositionSideForecast {
  side: Team
  horizons: ScoutPositionHorizonForecast[]
}

export interface ScoutPositionForecast {
  enemySide: Team | null
  alternatives: ScoutPositionSideForecast[]
}

const GROUND_CLASSES: readonly GroundClass[] = ['T', 'L', 'AA']
const AIR_CLASSES: readonly AirClass[] = ['F', 'H']
const TEAM_SIZE = 8
const MIN_TEAM_HISTORY = 25
const MIN_SQUADRON_HISTORY = 8
const MIN_GROUND_TRACKS = 100
const MIN_AIR_TRACKS = 25
const MIN_AIR_VEHICLE_TRACKS = 12
const MIN_PERSONAL_AIR_TRACKS = 5
const LIKELY_AIR_CHANCE = 0.5
const MIN_AIR_CLASS_CHANCE = 0.25
const GROUND_SPAWN_DISTANCE_M = 225
const AIR_SPAWN_DISTANCE_M = 3000
const SIDE_VOTE_WINDOW_MS = 45_000
const AIR_CENTRE_DISTANCE_M = 2000
const MAX_TEAM_SECTORS = 6
const MAX_GROUND_VEHICLE_POINTS = 2
const MIN_GROUND_VEHICLE_CHANCE = 0.05
const MAX_AIR_SECTORS = 2

const isGround = (cls: VehicleClass): cls is GroundClass => cls === 'T' || cls === 'L' || cls === 'AA'
const isAir = (cls: VehicleClass): cls is AirClass => cls === 'F' || cls === 'H'
const opposite = (side: Team): Team => side === 'A' ? 'B' : 'A'
const pointOf = (point: { x: number; z: number }): ScoutPositionPoint => [point.x, point.z]
const finitePoint = (point: SpaceTime): boolean => Number.isFinite(point.t) && Number.isFinite(point.x) && Number.isFinite(point.z)
const distance = (a: ScoutPositionPoint, b: ScoutPositionPoint): number => Math.hypot(a[0] - b[0], a[1] - b[1])
const isPoint = (p: ScoutPositionSample): p is ScoutPositionPoint => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])
const tagKey = (tag: string): string => tag.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase()
const boundedChance = (chance: number): number => Number.isFinite(chance) ? Math.max(0, Math.min(chance, 1)) : 0

function sampleHorizons<T>(sample: (horizon: ScoutPositionHorizon) => T): Samples<T> {
  return [sample(60), sample(90), sample(120)]
}

interface FirstTrack {
  unit: ReplayUnitPath
  start: SpaceTime
  vehicleId: string
  cls: VehicleClass
}

interface TrackSeat {
  player: ScoutPositionRosterPlayer
  track: FirstTrack | undefined
}

function firstTracks(units: ReplayEvents['units'], ids: ReadonlySet<string>, classOf: ClassOf): Map<string, FirstTrack[]> {
  const tracks = new Map<string, FirstTrack[]>()
  for (const unit of units) {
    const start = unit.path[0]
    if (!ids.has(unit.userId) || !start || !finitePoint(start)) continue
    const vehicleId = vehicleIdOfModel(unit.model)
    if (!vehicleId || /(?:^|[_/])(?:uav|ucav|drone)(?:[_/]|$)/iu.test(vehicleId)) continue
    const cls = classOf(vehicleId)
    if (cls === '?' && !unit.model.toLowerCase().startsWith('tankmodels/')) continue
    const track = { unit, start, vehicleId, cls }
    const list = tracks.get(unit.userId)
    if (list) list.push(track)
    else tracks.set(unit.userId, [track])
  }
  for (const entries of tracks.values()) {
    entries.sort((a, b) => a.start.t - b.start.t || preferredTrack(b) - preferredTrack(a))
  }
  return tracks
}

/** Equal-time tracks sometimes describe both the ground and air interpolation of one object. */
function preferredTrack(track: FirstTrack): number {
  return Number(track.unit.source === (isAir(track.cls) ? 'air' : 'ground'))
}

function nearestSide(spawns: readonly ScoutSpawn[], at: ScoutPositionPoint, maxDistance: number, resolution = 0): Team | null {
  const best: Record<Team, number> = { A: Infinity, B: Infinity }
  for (const spawn of spawns) best[spawn.team] = Math.min(best[spawn.team], distance(at, pointOf(spawn)))
  if (Math.min(best.A, best.B) > maxDistance || Math.abs(best.A - best.B) <= resolution) return null
  return best.A < best.B ? 'A' : best.B < best.A ? 'B' : null
}

function teamSide(seats: readonly TrackSeat[], start: number, ground: ScoutPositionMap, air: ScoutPositionMap | null): Team | null {
  const tanks = ground.spawns.filter(spawn => spawn.kind === 'tank')
  const aircraft = air?.spawns.filter(spawn => spawn.kind === 'airfield' || spawn.kind === 'fighter' || spawn.kind === 'bomber') ?? []
  const helipads = air?.spawns.filter(spawn => spawn.kind === 'helicopter') ?? []
  const groundVotes = { A: 0, B: 0 }
  const airVotes = { A: 0, B: 0 }
  for (const { track } of seats) {
    if (!track || track.start.t > start + SIDE_VOTE_WINDOW_MS) continue
    if (isAir(track.cls)) {
      const side = nearestSide(track.cls === 'F' ? aircraft : helipads, pointOf(track.start), AIR_SPAWN_DISTANCE_M, 400)
      if (side) airVotes[side]++
    } else {
      const side = nearestSide(tanks, pointOf(track.start), GROUND_SPAWN_DISTANCE_M)
      if (side) groundVotes[side]++
    }
  }
  if (groundVotes.A + groundVotes.B > 0) return majoritySide(groundVotes)
  return majoritySide(airVotes)
}

function majoritySide(votes: Record<Team, number>): Team | null {
  return votes.A === votes.B ? null : votes.A > votes.B ? 'A' : 'B'
}

/** Label replay team 1 only when both teams have distinct, corroborated ground starts. */
export function inferScoutReplaySide(units: ReplayEvents['units'], roster: readonly Pick<ScoutPositionRosterPlayer, 'userId' | 'team'>[],
  ground: ScoutPositionMap, classOf: ClassOf): Team | null {
  const tanks = ground.spawns.filter(spawn => spawn.kind === 'tank')
  if (!tanks.some(spawn => spawn.team === 'A') || !tanks.some(spawn => spawn.team === 'B')) return null
  const tracks = firstTracks(units, new Set(roster.map(row => row.userId)), classOf)
  const observations = roster.flatMap(({ userId, team }) => {
    const track = tracks.get(userId)?.[0]
    return track && (team === 1 || team === 2) ? [{ team, track }] : []
  })
  const start = observations.reduce((first, { track }) => Math.min(first, track.start.t), Infinity)
  const votes = [{ A: 0, B: 0 }, { A: 0, B: 0 }]
  for (const { team, track } of observations) {
    if (!isGround(track.cls) || track.start.t > start + SIDE_VOTE_WINDOW_MS) continue
    const side = nearestSide(tanks, pointOf(track.start), GROUND_SPAWN_DISTANCE_M, 80)
    if (side) votes[team - 1]![side]++
  }
  const [first, second] = votes as [Record<Team, number>, Record<Team, number>]
  if (first.A >= 2 && first.B === 0 && second.B >= 2 && second.A === 0) return 'A'
  if (first.B >= 2 && first.A === 0 && second.A >= 2 && second.B === 0) return 'B'
  return null
}

function teamTag(seats: readonly TrackSeat[]): string | null {
  const tags = new Map<string, number>()
  for (const { player } of seats) {
    const tag = tagKey(player.clanTag ?? '')
    if (!tag) continue
    tags.set(tag, (tags.get(tag) ?? 0) + 1)
  }
  return [...tags].find(([, count]) => count >= 5)?.[0] ?? null
}

function unitEnd(track: FirstTrack, later: readonly FirstTrack[], kills: readonly ReplayKill[]): { destroyed: number; switched: number } {
  const path = track.unit.path
  const lastTime = path.at(-1)!.t
  let switched = Infinity
  for (const next of later) {
    if (next.start.t <= track.start.t + 2500) continue
    if (next.vehicleId !== track.vehicleId || next.start.t > lastTime) {
      switched = next.start.t
      break
    }
  }
  let destroyed = Infinity
  for (const kill of kills) {
    if (kill.time < track.start.t || kill.time >= switched) continue
    if (kill.victimModel && vehicleIdOfModel(kill.victimModel) !== track.vehicleId) continue
    destroyed = Math.min(destroyed, kill.time)
  }
  return { destroyed, switched }
}

function samplePath(path: readonly SpaceTime[], time: number, air: boolean): ScoutPositionPoint | null {
  if (time < path[0]!.t || time > path.at(-1)!.t) return null
  let low = 0
  let high = path.length - 1
  while (low < high) {
    const middle = (low + high) >>> 1
    if (path[middle]!.t < time) low = middle + 1
    else high = middle
  }
  const after = path[low]!
  if (after.t === time) return finitePoint(after) ? pointOf(after) : null
  const before = path[low - 1]
  if (!before || !finitePoint(before) || !finitePoint(after)) return null
  const gap = after.t - before.t
  const metres = distance(pointOf(before), pointOf(after))
  // A long stationary interval survives the replay's track thinning. A moving gap does not resolve a position.
  if (gap <= 0 || gap > 45_000 || (gap > (air ? 5000 : 10_000) && metres > 30)) return null
  if (metres * 1000 / gap > (air ? 1100 : 95)) return null
  const through = (time - before.t) / gap
  return [Math.round(before.x + (after.x - before.x) * through), Math.round(before.z + (after.z - before.z) * through)]
}

interface AirAxis {
  centre: ScoutPositionPoint
  unitX: number
  unitZ: number
}

function centreOf(points: readonly { x: number; z: number }[]): ScoutPositionPoint | null {
  if (!points.length) return null
  let x = 0
  let z = 0
  for (const point of points) {
    x += point.x
    z += point.z
  }
  return [x / points.length, z / points.length]
}

function airAxis(side: Team, cls: AirClass, ground: ScoutPositionMap, air: ScoutPositionMap | null | undefined): AirAxis | null {
  if (!air) return null
  const { x0, z0, x1, z1 } = ground.view
  const centre = centreOf(ground.zones) ?? [(x0 + x1) / 2, (z0 + z1) / 2]
  const spawns = air.spawns.filter(spawn => spawn.team === side)
  const base = cls === 'H'
    ? centreOf(spawns.filter(spawn => spawn.kind === 'helicopter'))
    : centreOf(spawns.filter(spawn => spawn.kind === 'airfield')) ?? centreOf(spawns.filter(spawn => spawn.kind === 'fighter' || spawn.kind === 'bomber'))
  if (!base) return null
  const x = centre[0] - base[0]
  const z = centre[1] - base[1]
  const length = Math.hypot(x, z)
  return length > 0 ? { centre, unitX: x / length, unitZ: z / length } : null
}

function airSector(at: ScoutPositionPoint, axis: AirAxis): ScoutAirSector {
  const x = at[0] - axis.centre[0]
  const z = at[1] - axis.centre[1]
  if (Math.hypot(x, z) <= AIR_CENTRE_DISTANCE_M) return 'objectives'
  const along = x * axis.unitX + z * axis.unitZ
  if (along < -AIR_CENTRE_DISTANCE_M) return 'approach'
  if (along > AIR_CENTRE_DISTANCE_M) return 'beyond'
  return axis.unitX * z - axis.unitZ * x > 0 ? 'left' : 'right'
}

/** Sample only first human units. Timestamps are relative to the first tracked human spawn of either side. */
export function extractScoutPositionHistory(
  events: Pick<ReplayEvents, 'units' | 'kills'>,
  roster: readonly ScoutPositionRosterPlayer[],
  groundMap: ScoutPositionMap,
  airMap: ScoutPositionMap | null,
  br: number | null,
  classOf: ClassOf,
): ScoutPositionHistory {
  const humans = new Map<string, ScoutPositionRosterPlayer>()
  for (const row of roster) {
    if ((row.team !== 1 && row.team !== 2) || !/^[1-9]\d*$/u.test(row.userId) || row.botUserId) continue
    const name = row.name || row.nick || ''
    if (isAiDrivenSlot({ userId: row.userId, name, slotNick: row.slotNick })) continue
    if (!humans.has(row.userId)) humans.set(row.userId, row)
  }
  const tracks = firstTracks(events.units, new Set(humans.keys()), classOf)
  let start = Infinity
  const seats: [TrackSeat[], TrackSeat[]] = [[], []]
  for (const player of humans.values()) {
    const track = tracks.get(player.userId)?.[0]
    if (track) start = Math.min(start, track.start.t)
    seats[player.team === 1 ? 0 : 1].push({ player, track })
  }
  const teams: ScoutPositionHistoryTeam[] = []
  if (!Number.isFinite(start)) return { br, teams }
  let side1 = teamSide(seats[0], start, groundMap, airMap)
  let side2 = teamSide(seats[1], start, groundMap, airMap)
  if (side1 === side2) return { br, teams }
  if (!side1 && side2) side1 = opposite(side2)
  if (!side2 && side1) side2 = opposite(side1)

  const deaths = new Map<string, ReplayKill[]>()
  for (const kill of events.kills) {
    if (!humans.has(kill.victimId) || !Number.isFinite(kill.time)) continue
    const list = deaths.get(kill.victimId)
    if (list) list.push(kill)
    else deaths.set(kill.victimId, [kill])
  }
  const pushTeam = (rows: readonly TrackSeat[], side: Team | null): void => {
    if (!side || !rows.length) return
    const planeAxis = airAxis(side, 'F', groundMap, airMap)
    const helicopterAxis = airAxis(side, 'H', groundMap, airMap)
    const players = rows.map(({ player, track }): ScoutPositionHistoryPlayer => {
      if (!track) return { userId: player.userId, vehicleId: player.vehicle ?? null, cls: '?', positions: [null, null, null] }
      const later = tracks.get(player.userId)!.slice(1)
      const { destroyed, switched } = unitEnd(track, later, deaths.get(player.userId) ?? [])
      const positions = sampleHorizons<ScoutPositionSample>(seconds => {
        const time = start + seconds * 1000
        if (time < track.start.t) return 'unspawned'
        if (time >= destroyed) return 'destroyed'
        if (time >= switched) return null
        return samplePath(track.unit.path, time, isAir(track.cls))
      })
      const axis = track.cls === 'F' ? planeAxis : track.cls === 'H' ? helicopterAxis : null
      const result = { userId: player.userId, vehicleId: track.vehicleId, cls: track.cls, positions }
      if (!axis) return result
      const sectorOf = (p: ScoutPositionSample): ScoutAirSector | null => isPoint(p) ? airSector(p, axis) : null
      return { ...result, airSectors: [sectorOf(positions[0]), sectorOf(positions[1]), sectorOf(positions[2])] }
    })
    teams.push({ side, clanTag: teamTag(rows), players })
  }
  pushTeam(seats[0], side1)
  pushTeam(seats[1], side2)
  return { br, teams }
}

type Cell = number
interface Histogram<T> {
  count: number
  values: Map<T, number>
}
interface Occupancy {
  count: number
  groundSum: number
  groundSquared: number
  values: Map<Cell, { one: number; two: number; groundWithOne: number; groundWithTwo: number }>
}

function histogram<T>(): Histogram<T> {
  return { count: 0, values: new Map() }
}

function record<T>(result: Histogram<T>, key: T): void {
  result.count++
  result.values.set(key, (result.values.get(key) ?? 0) + 1)
}

function recordGroup<K, T>(groups: Map<K, Histogram<T>>, group: K, key: T): void {
  let sample = groups.get(group)
  if (!sample) {
    sample = histogram<T>()
    groups.set(group, sample)
  }
  record(sample, key)
}

function occupancy(): Occupancy {
  return { count: 0, groundSum: 0, groundSquared: 0, values: new Map() }
}

function recordOccupancy(result: Occupancy, cells: ReadonlyMap<Cell, number>, groundSpawns: number): void {
  result.count++
  result.groundSum += groundSpawns
  result.groundSquared += groundSpawns * groundSpawns
  for (const [cell, players] of cells) {
    let count = result.values.get(cell)
    if (!count) {
      count = { one: 0, two: 0, groundWithOne: 0, groundWithTwo: 0 }
      result.values.set(cell, count)
    }
    count.one++
    count.groundWithOne += groundSpawns
    if (players >= 2) {
      count.two++
      count.groundWithTwo += groundSpawns
    }
  }
}

type Distribution<T> = readonly (readonly [T, number])[]

function distribution<T>(summary: Histogram<T>): Distribution<T> {
  return [...summary.values].map(([key, count]) => [key, count / summary.count])
}

/** The parent distribution was built from the same slice as the child, so it contains every child cell. */
function shrink<T>(parent: Distribution<T>, sample: Histogram<T> | undefined, weight: number): Distribution<T> {
  if (!sample?.count) return parent
  return parent.map(([key, chance]) => [key, ((sample.values.get(key) ?? 0) + weight * chance) / (sample.count + weight)])
}

const classKey = (userId: string, cls: ScoutClass): string => `${userId}\0${cls}`
const vehicleKey = (userId: string, vehicleId: string): string => `${userId}\0${vehicleId}`

function vehicleWeights(player: ScoutPositionForecastPlayer): Map<string, number> {
  const weights = new Map<string, number>()
  for (const vehicle of [...player.vehicles, ...(player.newVehicles ?? [])]) {
    const chance = boundedChance(vehicle.chance)
    if (chance > 0) weights.set(vehicle.vehicleId, (weights.get(vehicle.vehicleId) ?? 0) + chance)
  }
  return weights
}

/** Weights outside the available vehicle history stay with the class and personal prior. */
function mixVehiclePositions<T>(
  classChance: number,
  residual: Distribution<T>,
  weights: ReadonlyMap<string, number>,
  candidate: (vehicleId: string) => Distribution<T> | null,
): Distribution<T> {
  const alternatives: { direction: Distribution<T>; weight: number }[] = []
  let used = 0
  for (const [vehicleId, weight] of weights) {
    const direction = candidate(vehicleId)
    if (!direction) continue
    alternatives.push({ direction, weight })
    used += weight
  }
  if (!alternatives.length) return residual
  const mixed = new Map<T, number>()
  for (const [key, chance] of residual) mixed.set(key, chance * Math.max(0, 1 - used / classChance))
  const denominator = Math.max(used, classChance)
  for (const { direction, weight } of alternatives) {
    for (const [key, chance] of direction) mixed.set(key, (mixed.get(key) ?? 0) + chance * weight / denominator)
  }
  return [...mixed]
}

function historyForHorizon(input: ScoutPositionForecastInput, side: Team, tags: ReadonlySet<string>, index: number, grid: ScoutGroundGrid | null) {
  const team = occupancy()
  const squadron = occupancy()
  const ground = histogram<Cell>()
  const capGround = histogram<Cell>()
  const groundClasses = new Map<GroundClass, Histogram<Cell>>()
  const capClasses = new Map<GroundClass, Histogram<Cell>>()
  const squadronClasses = new Map<GroundClass, Histogram<Cell>>()
  const vehicles = new Map<string, Histogram<Cell>>()
  const playerClasses = new Map<string, Histogram<Cell>>()
  const playerVehicles = new Map<string, Histogram<Cell>>()
  const playerTracks = new Map<string, number>()
  const air = new Map<AirClass, Histogram<ScoutAirSector>>()
  const capAir = new Map<AirClass, Histogram<ScoutAirSector>>()
  const airVehicles = new Map<string, Histogram<ScoutAirSector>>()
  const airPlayers = new Map<string, Histogram<ScoutAirSector>>()
  const users = new Set(input.players.slice(0, TEAM_SIZE).map(p => p.userId))
  const options = new Set(input.players.slice(0, TEAM_SIZE).flatMap(p => [...p.vehicles, ...(p.newVehicles ?? [])]).map(p => p.vehicleId))
  const axes = { F: airAxis(side, 'F', input.groundMap, input.airMap), H: airAxis(side, 'H', input.groundMap, input.airMap) }
  const cellsInRadius = new Map<Cell, number>()
  for (const battle of input.history) {
    const atCap = input.br !== null && input.br === battle.br
    for (const past of battle.teams) {
      if (past.side !== side) continue
      const sameSquadron = past.clanTag !== null && tags.has(tagKey(past.clanTag))
      const groundCells: Cell[] = []
      let complete = past.players.length === TEAM_SIZE
      let groundSpawns = 0
      for (const player of past.players) {
        if (player.cls === '?') complete = false
        const sample = player.positions[index] ?? null
        if (isGround(player.cls)) {
          groundSpawns++
          if (!isPoint(sample)) {
            if (sample !== 'unspawned' && sample !== 'destroyed') complete = false
            continue
          }
          const fine = grid ? scoutGroundCell(grid, sample) : OFF_MAP_GROUND_CELL
          if (fine !== OFF_MAP_GROUND_CELL) groundCells.push(fine)
          record(ground, fine)
          recordGroup(groundClasses, player.cls, fine)
          if (atCap) {
            record(capGround, fine)
            recordGroup(capClasses, player.cls, fine)
          }
          if (sameSquadron) recordGroup(squadronClasses, player.cls, fine)
          if (player.vehicleId && options.has(player.vehicleId)) recordGroup(vehicles, player.vehicleId, fine)
          if (users.has(player.userId)) {
            recordGroup(playerClasses, classKey(player.userId, player.cls), fine)
            if (player.vehicleId && options.has(player.vehicleId)) recordGroup(playerVehicles, vehicleKey(player.userId, player.vehicleId), fine)
            playerTracks.set(player.userId, (playerTracks.get(player.userId) ?? 0) + 1)
          }
        } else if (isAir(player.cls) && isPoint(sample)) {
          const axis = axes[player.cls]
          const sector = player.airSectors?.[index] ?? (axis && atCap ? airSector(sample, axis) : null)
          if (!sector) continue
          recordGroup(air, player.cls, sector)
          if (atCap) recordGroup(capAir, player.cls, sector)
          if (player.vehicleId && options.has(player.vehicleId)) recordGroup(airVehicles, player.vehicleId, sector)
          if (users.has(player.userId)) recordGroup(airPlayers, classKey(player.userId, player.cls), sector)
        }
      }
      if (complete) {
        if (grid) scoutGroundTeamCounts(grid, groundCells, cellsInRadius)
        recordOccupancy(team, cellsInRadius, groundSpawns)
        if (sameSquadron) recordOccupancy(squadron, cellsInRadius, groundSpawns)
      }
    }
  }
  return { team, squadron, ground, capGround, groundClasses, capClasses, squadronClasses, vehicles, playerClasses, playerVehicles, playerTracks, air, capAir, airVehicles, airPlayers }
}

function expectedGroundCount(classes: ScoutPositionForecastInput['expectedClasses']): number | null {
  if (!classes) return null
  const ground = GROUND_CLASSES.map(cls => classes[cls] ?? 0)
  const counts = [...ground, ...AIR_CLASSES.map(cls => classes[cls] ?? 0)]
  if (counts.some(count => !Number.isFinite(count) || count < 0 || count > TEAM_SIZE)) return null
  const total = counts.reduce((sum, count) => sum + count, 0)
  return Math.abs(total - TEAM_SIZE) <= 0.1 ? ground.reduce((sum, count) => sum + count, 0) : null
}

const bySectorChance = (a: ScoutGroundSector, b: ScoutGroundSector): number => b.atLeastOne - a.atLeastOne || b.atLeastTwo - a.atLeastTwo || b.point[1] - a.point[1] || a.point[0] - b.point[0]

function teamSectors(all: Occupancy, squadron: Occupancy, grid: ScoutGroundGrid, expectedGround: number | null): ScoutGroundSector[] {
  if (all.count < MIN_TEAM_HISTORY) return []
  const priorWeight = 12
  const useSquadron = squadron.count >= MIN_SQUADRON_HISTORY
  const mean = all.groundSum / all.count
  const variance = all.groundSquared / all.count - mean * mean
  // A quarter of the historical association with ground count improved the archived Tab Brier score.
  const correction = expectedGround === null || variance <= 0.01 ? 0
    : 0.25 * (expectedGround - mean) * all.count / (all.count + 80) / variance
  const candidates: { baseline: ScoutGroundSector; forecast: ScoutGroundSector }[] = []
  for (const [cell, counts] of all.values) {
    const point = scoutGroundPoint(grid, cell)
    const p1 = counts.one / all.count
    const p2 = counts.two / all.count
    const squad = squadron.values.get(cell)
    const baseOne = useSquadron ? (priorWeight * p1 + (squad?.one ?? 0)) / (priorWeight + squadron.count) : p1
    const baseTwo = useSquadron ? (priorWeight * p2 + (squad?.two ?? 0)) / (priorWeight + squadron.count) : p2
    const atLeastOne = boundedChance(baseOne + correction * (counts.groundWithOne / all.count - mean * p1))
    const atLeastTwo = Math.min(atLeastOne, boundedChance(baseTwo + correction * (counts.groundWithTwo / all.count - mean * p2)))
    candidates.push({ baseline: { point, atLeastOne: baseOne, atLeastTwo: baseTwo }, forecast: { point, atLeastOne, atLeastTwo } })
  }
  const sectors: ScoutGroundSector[] = []
  for (const { forecast } of candidates.sort((a, b) => bySectorChance(a.baseline, b.baseline))) {
    // Keep distinct circles when adjacent centres describe the same concentration.
    if (sectors.some(sector => distance(sector.point, forecast.point) < 2 * SCOUT_GROUND_RADIUS_M)) continue
    sectors.push(forecast)
    if (sectors.length === MAX_TEAM_SECTORS) break
  }
  return sectors.sort(bySectorChance)
}

type HorizonHistory = ReturnType<typeof historyForHorizon>

function likelyGroundPoints(input: ScoutPositionForecastInput, history: HorizonHistory, grid: ScoutGroundGrid): ScoutGroundPlayerPosition[] {
  if (history.ground.count < MIN_GROUND_TRACKS) return []
  const baseline = shrink(distribution(history.ground), history.capGround, 120)
  const classes = new Map<GroundClass, Distribution<Cell>>()
  for (const cls of GROUND_CLASSES) {
    let parent = shrink(baseline, history.groundClasses.get(cls), 24)
    parent = shrink(parent, history.capClasses.get(cls), 60)
    const squadron = history.squadronClasses.get(cls)
    if (squadron && squadron.count >= MIN_SQUADRON_HISTORY) parent = shrink(parent, squadron, 30)
    classes.set(cls, parent)
  }
  const players: ScoutGroundPlayerPosition[] = []
  const vehicleDistributions = new Map<string, Distribution<Cell>>()
  const estimate = scoutGroundPointEstimator(grid)
  for (const player of input.players.slice(0, TEAM_SIZE)) {
    const classesOf = GROUND_CLASSES.map(cls => ({ cls, chance: boundedChance(player.classChances[cls]) }))
    const groundChance = classesOf.reduce((total, row) => total + row.chance, 0)
    if (groundChance <= 0) continue
    const cells = new Map<Cell, number>()
    const include = (distribution: Distribution<Cell>, weight: number): void => {
      if (weight <= 0) return
      for (const [cell, chance] of distribution) cells.set(cell, (cells.get(cell) ?? 0) + chance * weight / groundChance)
    }
    const explicit = vehicleWeights(player)
    const personalVehicles = new Map<string, Distribution<Cell>>()
    const personalClasses = new Map<GroundClass, Distribution<Cell>>()
    for (const { cls, chance } of classesOf) {
      if (chance <= 0) continue
      const parent = classes.get(cls)!
      const personal = history.playerClasses.get(classKey(player.userId, cls))
      const residual = shrink(parent, personal, 10)
      personalClasses.set(cls, residual)
      const directions = mixVehiclePositions(chance, residual, explicit, vehicleId => {
        if (input.classOf(vehicleId) !== cls || !history.vehicles.has(vehicleId)) return null
        let vehicle = vehicleDistributions.get(vehicleId)
        if (!vehicle) {
          vehicle = shrink(parent, history.vehicles.get(vehicleId), 35)
          vehicleDistributions.set(vehicleId, vehicle)
        }
        const individual = history.playerVehicles.get(vehicleKey(player.userId, vehicleId)) ?? personal
        const result = shrink(vehicle, individual, 10)
        personalVehicles.set(vehicleId, result)
        return result
      })
      include(directions, chance)
    }
    const points: ScoutGroundVehiclePosition[] = []
    for (const [vehicleId, chance] of [...explicit].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
      if (chance < MIN_GROUND_VEHICLE_CHANCE) break
      const cls = input.classOf(vehicleId)
      if (!isGround(cls)) continue
      const locations = personalVehicles.get(vehicleId) ?? personalClasses.get(cls)
      const point = locations && estimate(locations)
      if (point) points.push({ vehicleId, ...point })
      if (points.length === MAX_GROUND_VEHICLE_POINTS) break
    }
    if (points.length === 0) {
      const point = estimate([...cells])
      if (point) points.push({ vehicleId: null, ...point })
    }
    if (points.length) players.push({
      nick: player.nick,
      groundChance: Math.min(1, groundChance),
      referenceTracks: history.ground.count,
      referencePlayerTracks: history.playerTracks.get(player.userId) ?? 0,
      points,
    })
  }
  return players
}

function rankAirSectors(directions: Distribution<ScoutAirSector>): ScoutAirPosition['sectors'] {
  return [...directions].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, MAX_AIR_SECTORS)
    .map(([sector, chance]) => ({ sector, chance }))
}

function likelyAircraft(input: ScoutPositionForecastInput, history: HorizonHistory): Pick<ScoutPositionHorizonForecast, 'air' | 'airPlayers'> {
  const air: ScoutAirPosition[] = []
  const airPlayers: ScoutAirPlayerPosition[] = []
  const players = input.players.slice(0, TEAM_SIZE)
  const likelyPlayers = players.filter(player => boundedChance(player.classChances.F) + boundedChance(player.classChances.H) >= LIKELY_AIR_CHANCE)
    .map(player => ({ player, weights: vehicleWeights(player) }))
  for (const cls of AIR_CLASSES) {
    const summary = history.air.get(cls)
    if (!summary || summary.count < MIN_AIR_TRACKS) continue
    const expectedPlayers = input.expectedClasses?.[cls] ?? players.reduce((total, player) => total + boundedChance(player.classChances[cls]), 0)
    if ((input.expectedClasses?.[cls] !== undefined || input.players.length >= TEAM_SIZE) && expectedPlayers <= 0) continue
    const directions = shrink(distribution(summary), history.capAir.get(cls), 30)
    air.push({ cls, referenceTracks: summary.count, expectedPlayers: Number.isFinite(expectedPlayers) ? Math.max(0, Math.min(TEAM_SIZE, expectedPlayers)) : 0, sectors: rankAirSectors(directions) })
    for (const { player, weights } of likelyPlayers) {
      const spawnChance = boundedChance(player.classChances[cls])
      if (spawnChance < MIN_AIR_CLASS_CHANCE) continue
      const prior = history.airPlayers.get(classKey(player.userId, cls))
      // Air routes repeated much less often than ground routes on the same mission and side.
      const personal = prior && prior.count >= MIN_PERSONAL_AIR_TRACKS ? prior : undefined
      const residual = shrink(directions, personal, 50)
      const mixed = mixVehiclePositions(spawnChance, residual, weights, vehicleId => {
        const sample = history.airVehicles.get(vehicleId)
        if (!sample || sample.count < MIN_AIR_VEHICLE_TRACKS || input.classOf(vehicleId) !== cls) return null
        return shrink(shrink(directions, sample, 40), personal, 50)
      })
      airPlayers.push({ nick: player.nick, cls, spawnChance, referenceTracks: summary.count, referencePlayerTracks: personal?.count ?? 0, sectors: rankAirSectors(mixed) })
    }
  }
  airPlayers.sort((a, b) => b.spawnChance - a.spawnChance || a.nick.localeCompare(b.nick) || a.cls.localeCompare(b.cls))
  return { air, airPlayers: airPlayers.slice(0, TEAM_SIZE) }
}

/** Separate physical sides when the team's side is unknown. Missing labels never vote for empty sectors. */
export function predictScoutPositions(input: ScoutPositionForecastInput): ScoutPositionForecast {
  const sides: readonly Team[] = input.enemySide ? [input.enemySide] : ['A', 'B']
  const tags = new Set((input.squadronTags ?? []).map(tagKey).filter(Boolean))
  const grid = scoutGroundGrid(input.groundMap)
  const expectedGround = expectedGroundCount(input.expectedClasses)
  return {
    enemySide: input.enemySide,
    alternatives: sides.map(side => ({
      side,
      horizons: SCOUT_POSITION_HORIZONS.map((seconds, index): ScoutPositionHorizonForecast => {
          const history = historyForHorizon(input, side, tags, index, grid)
        const referenceTeams = history.team.count
        return {
          seconds,
          referenceTeams,
          referenceSquadronTeams: history.squadron.count,
          confidence: referenceTeams >= 120 ? 'high' : referenceTeams >= 50 ? 'medium' : 'low',
            sectors: grid ? teamSectors(history.team, history.squadron, grid, expectedGround) : [],
            players: grid ? likelyGroundPoints(input, history, grid) : [],
          ...likelyAircraft(input, history),
        }
      }),
    })),
  }
}
