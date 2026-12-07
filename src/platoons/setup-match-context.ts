import type { DatabaseSync } from 'node:sqlite'
import { stageAt } from '../clan-season.js'
import { getScoutStages, iteratePlatoonSetupMetaBattles, platoonOpeningReplayReader } from '../db/index.js'
import { readScoutGroundGeometry } from '../scout/position-worker.js'
import { inferScoutReplaySide } from '../scout/positions.js'
import type { Team } from '../tactical-map/model.js'
import { decodeEventsPayload } from '../wrpl/events-codec.js'
import { vehicleIdOfModel } from '../wrpl/player-events.js'
import { plainClanTag } from '../wrpl/render-battle.js'
import type { ReplayEvents } from '../wrpl/replay-events.js'
import type { VehicleDict } from '../wrpl/vehicles.js'
import { vehicleBrOf } from '../wrpl/vehicle-ratings.js'
import { PLATOON_SIZE } from './plan.js'
import { setupMatchHistory, setupMatchHistoryFrom, type SetupMetaSlot } from './setup-meta.js'
import { setupNeuralRole } from './setup-neural-features.js'
import { fitSetupRoleMix, setupRoleMixKey, SETUP_ROLE_MIX_SIZE, type RoleMixObservation } from './setup-role-mix.js'
import { MAX_SETUP_AIR, type SetupCounterScenario } from './setup.js'

export interface SetupMatchObservation {
  mission?: string
  /** Our physical spawn side. Replay team numbers do not identify it. */
  side?: Team
  /** An opposing squadron identified from the current match. */
  opponent?: string
  /** One verified opening vehicle per observed enemy. Unseen seats remain unknown. */
  enemyVehicles?: readonly string[]
}

interface ContextComparison {
  matches: number
  days: number
  referenceLoss: number | null
  contextLoss: number | null
  upper95: number | null
  accepted: boolean
}

interface MissionEffects {
  weight: number
  appearances: number[]
  roles: number[]
  side: number[]
  centre: number[]
}

export interface SetupMatchContextModel {
  cap: number
  sampledAt: number
  matches: number
  trainingMatches: number
  sideMatches: number
  pool: number[]
  appearances: number[]
  missions: Readonly<Record<string, MissionEffects>>
  opponentMixes: Readonly<Record<string, readonly number[]>>
  counters: number[]
  validation: Record<'pool' | 'mission' | 'side' | 'opponent' | 'enemy', ContextComparison>
}

interface ContextMatch {
  cap?: number
  mission: string | null
  level: string | null
  side: Team | null
  firstRoles: number[]
  secondRoles: number[]
  firstMix: number
  secondMix: number
  firstClan: number
  secondClan: number
  startsAt: number
  availableAt: number
  missionAvailableAt?: number
  sideAvailableAt?: number
  won: number
  opposition: number[]
}

interface SideEvidence {
  match: ContextMatch
  mission: string
  sessionId: string
  ingestedAt: number
  roster: { team: number; userId: string }[]
}

const MISSION = /^gamedata\/missions\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.blk$/u
const DAY = 86_400
const HISTORY = 120 * DAY
const SIDE_SCAN_LIMIT = 7_200
const SIDE_SCAN_BYTES = 144 * 1024 * 1024
const MAX_EFFECT = 0.15
const MAX_COUNTER_EFFECT = 0.30
const COUNTER_BR_HALF_LIFE = 2.0
const MIN_CAP_APPEARANCE_MASS = 200
const MIN_MAP_MATCHES = 80
const MIN_SIDE_MATCHES = 56
const MIN_OPPONENT_MATCHES = 16
const DEFAULT_PRIOR = 28
const AIR = 0
const SPAA = 1
const GROUND = 2
const STRIDE = PLATOON_SIZE + 1
const zeros = (length: number) => Array<number>(length).fill(0)
const opposite = (side: Team): Team => side === 'A' ? 'B' : 'A'
const sigmoid = (margin: number): number => 1 / (1 + Math.exp(-margin))
const logOdds = (p: number): number => Math.log(Math.max(.01, p) / Math.max(.01, 1 - p))
const loss = (margin: number, won: number): number => Math.log1p(Math.exp(-Math.abs(margin))) + Math.max(0, margin) - won * margin
const dot = (a: readonly number[], b: readonly number[]): number => a.reduce((sum, value, i) => sum + value * b[i]!, 0)
const limited = (value: number, limit = MAX_EFFECT): number => Math.max(-limit, Math.min(limit, value))

function vehicleRole(id: string, cap: number, vehicles: VehicleDict, br: number | undefined): number | null {
  const info = Object.hasOwn(vehicles, id) ? vehicles[id] : undefined
  if (!info || (br !== undefined && (!Number.isFinite(br) || br > cap))) return null
  const role = setupNeuralRole(id, info.cls)
  return role === 'air' ? AIR : role === 'spaa' ? SPAA : role === 'tank' ? GROUND : null
}

function mixOf(roles: readonly number[]): number {
  return setupRoleMixKey(roles.filter(role => role === AIR).length, roles.filter(role => role === SPAA).length)
}

function knownMix(mix: number): boolean {
  const air = Math.floor(mix / STRIDE)
  return air <= MAX_SETUP_AIR && air + mix % STRIDE <= PLATOON_SIZE
}

const MIX_BASIS = Array.from({ length: SETUP_ROLE_MIX_SIZE }, (_, mix) => {
  const air = Math.floor(mix / STRIDE)
  const spaa = mix % STRIDE
  return [air / MAX_SETUP_AIR, spaa / 4, Number(spaa > 0), Math.max(0, air - 2) / 2]
})

/** Extended basis for anti-symmetric role-vs-role counter-picks: air, spaa, hasSpaa, heavyAir, noAir, tankShare, noSpaa. */
const COUNTER_BASIS = Array.from({ length: SETUP_ROLE_MIX_SIZE }, (_, mix) => {
  const air = Math.floor(mix / STRIDE)
  const spaa = mix % STRIDE
  const tank = Math.max(0, PLATOON_SIZE - air - spaa)
  return [air / MAX_SETUP_AIR, spaa / 4, Number(spaa > 0), Math.max(0, air - 2) / 2, Number(air === 0), tank / PLATOON_SIZE, Number(spaa === 0)]
})

/** A small penalized logistic fit for each supported interaction or nuisance control. */
function fit(rows: readonly ContextMatch[], at: number, dimensions: number, features: (row: ContextMatch) => number[],
  offset: (row: ContextMatch) => number, penalty = DEFAULT_PRIOR, limit = .5, weightOf?: (row: ContextMatch) => number): number[] {
  const weights = zeros(dimensions)
  const samples = rows.map(row => ({ row, x: features(row), offset: offset(row), weight: weightOf ? weightOf(row) : recency(row, at) }))
  for (let i = 0; i < 26; i++) {
    const gradient = weights.map(value => -penalty * value)
    const curvature = Array<number>(dimensions).fill(penalty)
    for (const { row, x, offset: base, weight } of samples) {
      const p = sigmoid(base + dot(weights, x))
      for (let j = 0; j < dimensions; j++) {
        gradient[j] = gradient[j]! + weight * (row.won - p) * x[j]!
        curvature[j] = curvature[j]! + weight * p * (1 - p) * x[j]! ** 2
      }
    }
    for (let j = 0; j < dimensions; j++) {
      weights[j] = Math.max(-limit, Math.min(limit, weights[j]! + .30 * gradient[j]! / curvature[j]!))
    }
  }
  return weights
}

const recency = (row: ContextMatch, at: number): number => 2 ** ((row.startsAt - at) / (35 * DAY))

function supported(rows: readonly ContextMatch[], minimum: number): boolean {
  if (rows.length < minimum) return false
  const days = new Set(rows.map(row => Math.floor(row.startsAt / DAY)))
  const clans = new Set(rows.flatMap(row => [row.firstClan, row.secondClan]))
  return days.size >= 2 && clans.size >= 12
}

function compare(rows: readonly ContextMatch[], baseline: (row: ContextMatch) => number,
  change: (row: ContextMatch) => number, minimum: number, weightOf?: (row: ContextMatch) => number): ContextComparison {
  let ref = 0
  let candidate = 0
  let count = 0
  let totalWeight = 0
  let squaredWeight = 0
  const blocks = new Map<number, { weight: number; sum: number }>()
  const days = new Set<number>()
  for (const row of rows) {
    const margin = baseline(row)
    const adjustment = change(row)
    if (Math.abs(adjustment) < 1e-8) continue
    const weight = weightOf?.(row) ?? 1
    const original = loss(margin, row.won)
    const updated = loss(margin + adjustment, row.won)
    count++
    totalWeight += weight
    squaredWeight += weight ** 2
    ref += weight * original
    candidate += weight * updated
    const key = Math.floor(row.startsAt / (6 * 3_600))
    const block = blocks.get(key) ?? { weight: 0, sum: 0 }
    block.weight += weight
    block.sum += weight * (updated - original)
    blocks.set(key, block)
    days.add(Math.floor(row.startsAt / DAY))
  }
  const delta = totalWeight ? (candidate - ref) / totalWeight : 0
  const variance = [...blocks.values()].reduce((sum, block) => sum + (block.sum - delta * block.weight) ** 2, 0)
  const upper95 = blocks.size < 2 ? null : delta + 1.645 * Math.sqrt(variance * blocks.size / (blocks.size - 1)) / totalWeight
  const effectiveCount = squaredWeight ? totalWeight ** 2 / squaredWeight : 0
  return { matches: count, days: days.size, referenceLoss: count ? ref / totalWeight : null, contextLoss: count ? candidate / totalWeight : null,
    upper95, accepted: effectiveCount >= minimum && days.size >= 3 && upper95 !== null && upper95 < 0 && delta < -0.0001 }
}

function observedMix(roles: readonly number[], appearances: readonly number[], neutral: readonly number[]): number[] {
  const counts = [0, 0, 0]
  for (const role of roles) counts[role] = counts[role]! + 1
  const mass = zeros(SETUP_ROLE_MIX_SIZE)
  let total = 0
  for (let mix = 0; mix < appearances.length; mix++) {
    const air = Math.floor(mix / STRIDE)
    const spaa = mix % STRIDE
    if (air < counts[0]! || spaa < counts[1]! || PLATOON_SIZE - air - spaa < counts[2]!) continue
    // Count the ways these roles could appear in a partial sighting, without replacing seats.
    const ways = (seats: number, seen: number): number => {
      let n = 1
      for (let i = 0; i < seen; i++) n *= (seats - i) / (i + 1)
      return n
    }
    const weight = appearances[mix]! * ways(air, counts[0]!) * ways(spaa, counts[1]!)
      * ways(PLATOON_SIZE - air - spaa, counts[2]!)
    mass[mix] = weight
    total += weight
  }
  if (!total) {
    if (roles.length === PLATOON_SIZE) {
      const exact = mixOf(roles)
      return knownMix(exact) ? [...COUNTER_BASIS[exact]!] : [...neutral]
    }
    for (let mix = 0; mix < SETUP_ROLE_MIX_SIZE; mix++) {
      if (!knownMix(mix)) continue
      const air = Math.floor(mix / STRIDE)
      const spaa = mix % STRIDE
      if (air < counts[0]! || spaa < counts[1]! || PLATOON_SIZE - air - spaa < counts[2]!) continue
      mass[mix] = 1
      total += 1
    }
    if (!total) return [...neutral]
  }
  const result = averageCounterBasis(mass)
  // The visible players need not be a random sample of the opposing team; square-root damping preserves strong partial signals.
  const reliability = Math.sqrt(roles.length / PLATOON_SIZE)
  return result.map((value, index) => reliability * value + (1 - reliability) * neutral[index]!)
}

function averageBasisOf(counts: readonly number[], basis: readonly (readonly number[])[]): number[] {
  const mass = counts.reduce((sum, value) => sum + value, 0)
  const totals = zeros(basis[0]!.length)
  if (mass <= 0) return totals
  for (const [mix, weight] of counts.entries()) {
    if (!weight) continue
    for (const [index, value] of basis[mix]!.entries()) totals[index] = totals[index]! + value * weight / mass
  }
  return totals
}

const averageBasis = (counts: readonly number[]): number[] => averageBasisOf(counts, MIX_BASIS)
const averageCounterBasis = (counts: readonly number[]): number[] => averageBasisOf(counts, COUNTER_BASIS)

function opponentCounts(neutral: readonly number[], opponent: readonly number[] | undefined): readonly number[] {
  if (!opponent) return neutral
  const total = neutral.reduce((sum, weight) => sum + weight, 0)
  if (!total) return neutral
  return neutral.map((weight, index) => 24 * weight / total + opponent[index]!)
}

function trainOpponentMixes(rows: readonly ContextMatch[], at: number, clanNames: readonly string[]): Record<string, number[]> {
  const squads = clanNames.map(() => ({ matches: 0, counts: zeros(SETUP_ROLE_MIX_SIZE), days: new Set<number>() }))
  for (const row of rows) {
    const day = Math.floor(row.startsAt / DAY)
    const weight = recency(row, at)
    for (const [clan, mix] of [[row.firstClan, row.firstMix], [row.secondClan, row.secondMix]]) {
      const squad = squads[clan!]!
      squad.matches++
      squad.counts[mix!] = squad.counts[mix!]! + weight
      squad.days.add(day)
    }
  }
  const result: Record<string, number[]> = Object.create(null) as Record<string, number[]>
  for (const [index, { matches, counts, days }] of squads.entries()) {
    if (matches >= MIN_OPPONENT_MATCHES && days.size >= 2) result[clanNames[index]!] = counts
  }
  return result
}

function against(ours: readonly number[], theirs: readonly number[]): number[] {
  return [
    ours[1]! * theirs[0]! - theirs[1]! * ours[0]!, // spaa vs air
    ours[2]! * theirs[3]! - theirs[2]! * ours[3]!, // hasSpaa vs heavyAir (3-4 air)
    ours[0]! * theirs[6]! - theirs[0]! * ours[6]!, // air vs noSpaa (4 air vs 0 SPAA)
    ours[5]! * theirs[1]! - theirs[5]! * ours[1]!, // tank vs spaa (heavy ground vs 2-3+ SAM/SPAA)
    ours[6]! * theirs[4]! - theirs[6]! * ours[4]!, // noSpaa vs noAir (drop SPAA vs 0 air)
  ]
}

const countersAgainst = (mix: number, expected: readonly number[], neutral: readonly number[]): number[] =>
  against(COUNTER_BASIS[mix]!, expected.map((value, index) => value - neutral[index]!))

const counterScore = (weights: readonly number[], mix: number, expected: readonly number[], neutral: readonly number[], limit = MAX_EFFECT): number =>
  limited(dot(weights, countersAgainst(mix, expected, neutral)) / 2, limit)

function mapScore(mission: MissionEffects | undefined, mix: number): number {
  if (!mission) return 0
  // These terms explain differences between mixes. Center on the map's usual mix before clipping.
  const basis = MIX_BASIS[mix]!
  return limited(mission.roles.reduce((score, weight, index) => score + weight * (basis[index]! - mission.centre[index]!), 0))
}

function sideScore(mission: MissionEffects | undefined, mix: number, side: Team): number {
  if (!mission?.side.length) return 0
  return limited((side === 'A' ? 1 : -1) * mission.side.slice(1).reduce((score, weight, index) =>
    score + weight * (MIX_BASIS[mix]![index]! - mission.centre[index]!), 0))
}

function roleCounts(rows: readonly ContextMatch[], at: number, weightOf?: (row: ContextMatch) => number): number[] {
  const counts = zeros(SETUP_ROLE_MIX_SIZE)
  for (const row of rows) {
    const weight = weightOf ? weightOf(row) : recency(row, at)
    counts[row.firstMix] = counts[row.firstMix]! + weight
    counts[row.secondMix] = counts[row.secondMix]! + weight
  }
  return counts
}

function groupBy(rows: readonly ContextMatch[], keyOf: (row: ContextMatch) => string | null): Map<string, ContextMatch[]> {
  const groups = new Map<string, ContextMatch[]>()
  for (const row of rows) {
    const key = keyOf(row)
    if (!key) continue
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  return groups
}

const missionMode = (row: ContextMatch): string | null => /_(?:\d+_)?(dom|conq|bttl)\d*\.blk$/u.exec(row.mission ?? '')?.[1] ?? null

const roleFeatures = (row: ContextMatch): number[] => MIX_BASIS[row.firstMix]!
  .map((value, index) => value - MIX_BASIS[row.secondMix]![index]!)

function roleCorrection(values: readonly number[], row: ContextMatch): number {
  return dot(values, roleFeatures(row))
}

function validationStart(rows: readonly ContextMatch[], now: number): number {
  // Whole calendar days limit dependence between successive requeues in the two splits.
  const threshold = rows[Math.floor(rows.length * .78)]?.startsAt ?? now
  const dates = [...new Set(rows.map(row => Math.floor(row.startsAt / DAY)))].sort((a, b) => a - b)
  const latest = dates.at(-3) ?? 0
  const baseDay = Math.min(Math.floor(threshold / DAY), latest)
  const baseSplit = baseDay * DAY
  const supportedBefore = (cutoff: number): boolean => {
    let causal = 0
    return rows.some(row => row.startsAt < cutoff && row.availableAt < cutoff && ++causal >= MIN_MAP_MATCHES)
  }
  if (supportedBefore(baseSplit)) return baseSplit
  // A reparse may shift most of the training results past the default split.
  // Preserve at least three held-out days while looking for sufficient causal training.
  for (const day of dates) {
    if (day <= baseDay || day > latest) continue
    const candidate = day * DAY
    if (supportedBefore(candidate)) return candidate
  }
  return baseSplit
}

function contextEvidenceBefore(row: ContextMatch, cutoff: number): ContextMatch {
  if ((row.missionAvailableAt ?? row.availableAt) >= cutoff) return { ...row, mission: null, level: null, side: null }
  if (row.side !== null && (row.sideAvailableAt ?? row.availableAt) >= cutoff) return { ...row, side: null }
  return row
}

/** Fit complete matches in start order through the given snapshot time. Optional cross-cap rows train and validate BR-proximity-weighted counter-picks. */
export function fitSetupMatchContext(rows: readonly ContextMatch[], now: number, cap: number, clanNames: readonly string[],
  counterRows?: readonly ContextMatch[]): SetupMatchContextModel {
  const split = validationStart(rows, now)
  const training = rows.filter(row => row.startsAt < split && row.availableAt < split).map(row => contextEvidenceBefore(row, split))
  const recent = rows.filter(row => row.startsAt >= split && row.availableAt < now).map(row => contextEvidenceBefore(row, now))
  const capAppearances = roleCounts(training, split)
  const strengthFeatures = (row: ContextMatch) => [row.opposition[1]!, row.opposition[0]! - row.opposition[1]!]
  const strengths = fit(training, split, 2, strengthFeatures, () => 0, 12, 3)
  const strength = (row: ContextMatch) => dot(strengths, strengthFeatures(row))
  const globalRows: RoleMixObservation[] = training.map(row => ({ first: row.firstMix, second: row.secondMix,
    firstClan: row.firstClan, secondClan: row.secondClan, start: row.startsAt, won: row.won,
    baselineLogit: strength(row), opposition: 0, weight: recency(row, split) }))
  const global = fitSetupRoleMix(globalRows, 1)
  const baseline = (row: ContextMatch) => strength(row) + global[row.firstMix]! - global[row.secondMix]!
  const byMission = groupBy(training, row => row.mission)
  const modeEffects = new Map<string, number[]>()
  for (const [mode, group] of groupBy(training, missionMode)) {
    if (supported(group, MIN_MAP_MATCHES)) modeEffects.set(mode, fit(group, split, 4, roleFeatures, baseline))
  }
  const neutralRoles = zeros(4)
  const modeRoles = (row: ContextMatch): number[] => modeEffects.get(missionMode(row) ?? '') ?? neutralRoles
  const levelEffects = new Map<string, number[]>()
  for (const [level, group] of groupBy(training, row => row.level)) {
    if (supported(group, MIN_MAP_MATCHES)) levelEffects.set(level, fit(group, split, 4, roleFeatures,
      row => baseline(row) + roleCorrection(modeRoles(row), row)))
  }

  const missions: Record<string, MissionEffects> = Object.create(null) as Record<string, MissionEffects>
  for (const [mission, group] of byMission) {
    // Mode and level share evidence across sparse variants. Learn an exact offset only with its own support.
    const level = new Set(group.map(row => row.level)).size === 1 ? levelEffects.get(group[0]!.level ?? '') : undefined
    const parent = modeRoles(group[0]!).map((value, index) => value + (level?.[index] ?? 0))
    const exact = supported(group, MIN_MAP_MATCHES)
      ? fit(group, split, 4, roleFeatures, row => baseline(row) + roleCorrection(parent, row)) : neutralRoles
    const roles = parent.map((value, index) => value + exact[index]!)
    const empirical = roleCounts(group, split)
    const priorMass = capAppearances.reduce((sum, count) => sum + count, 0)
    const counts = empirical.map((count, mix) => count + (priorMass ? 24 * capAppearances[mix]! / priorMass : 0))
    missions[mission] = { weight: group.reduce((sum, row) => sum + recency(row, split), 0), appearances: counts,
      roles, side: [], centre: averageBasis(counts) }
  }
  const capMass = capAppearances.reduce((sum, value) => sum + value, 0)
  const mass = capMass / 2
  const pool = Array.from({ length: SETUP_ROLE_MIX_SIZE }, (_, mix) => !knownMix(mix) || !mass ? 0
    : Object.values(missions).reduce((sum, mission) => sum + mission.weight * mapScore(mission, mix) / mass, 0))
  const poolChange = (row: ContextMatch) => pool[row.firstMix]! - pool[row.secondMix]!
  const mapChange = (row: ContextMatch) => {
    const mission = row.mission ? missions[row.mission] : undefined
    return mapScore(mission, row.firstMix) - mapScore(mission, row.secondMix)
  }
  const poolValidation = compare(recent, baseline, poolChange, 400)
  const poolMargin = (row: ContextMatch) => baseline(row) + (poolValidation.accepted ? poolChange(row) : 0)
  const missionValidation = compare(recent, poolMargin, row => row.mission && missions[row.mission]
    ? mapChange(row) - (poolValidation.accepted ? poolChange(row) : 0) : 0, 300)
  const missionAt = (row: ContextMatch, mix: number) => missionValidation.accepted && row.mission && missions[row.mission]
    ? mapScore(missions[row.mission], mix) : poolValidation.accepted ? pool[mix]! : 0
  const missionMargin = (row: ContextMatch) => baseline(row) + missionAt(row, row.firstMix) - missionAt(row, row.secondMix)

  for (const [mission, effect] of Object.entries(missions)) {
    const confirmed = byMission.get(mission)!.filter(row => row.side !== null)
    if (!supported(confirmed, MIN_SIDE_MATCHES) || !confirmed.some(row => row.side === 'A') || !confirmed.some(row => row.side === 'B')) continue
    effect.side = fit(confirmed, split, 5, row => {
      const sign = row.side === 'A' ? 1 : -1
      return [sign, ...effect.centre.map((mean, index) => sign * (MIX_BASIS[row.firstMix]![index]! + MIX_BASIS[row.secondMix]![index]! - 2 * mean))]
    }, missionMargin)
  }
  const sideControl = (row: ContextMatch): number => {
    const coefficients = row.mission ? missions[row.mission]?.side : undefined
    return row.side && coefficients?.length ? coefficients[0]! * (row.side === 'A' ? 1 : -1) : 0
  }
  const sideChange = (row: ContextMatch) => {
    const mission = row.mission ? missions[row.mission] : undefined
    if (!row.side) return 0
    const first = missionAt(row, row.firstMix)
    const second = missionAt(row, row.secondMix)
    return limited(first + sideScore(mission, row.firstMix, row.side)) - first
      - limited(second + sideScore(mission, row.secondMix, opposite(row.side))) + second
  }
  // Share the physical-side intercept between both arms. A constant spawn advantage alone does not rank setups.
  const sideValidation = compare(recent, row => missionMargin(row) + sideControl(row), sideChange, 250)
  const sideMargin = (row: ContextMatch) => missionMargin(row) + sideControl(row) + (sideValidation.accepted ? sideChange(row) : 0)

  const settledRole = (row: ContextMatch, mission: MissionEffects | undefined, team: number, mix: number): number => {
    const physical = sideValidation.accepted && row.side ? team === 1 ? row.side : opposite(row.side) : null
    return limited(missionAt(row, mix) + (physical ? sideScore(mission, mix, physical) : 0))
  }
  const crossSource = counterRows && counterRows.length > 0 ? counterRows : undefined
  const crossSplit = crossSource ? validationStart(crossSource, now) : split
  const crossTraining = crossSource ? crossSource.filter(row => row.startsAt < crossSplit && row.availableAt < crossSplit) : []
  const crossRecent = crossSource ? crossSource.filter(row => row.startsAt >= crossSplit && row.availableAt < now) : []
  const useCrossCounters = crossTraining.length > 0
  let counterAppearances = capAppearances
  let counters: number[]
  let enemyValidation: ContextComparison

  if (useCrossCounters) {
    const proximity = (row: ContextMatch) => 2 ** (-Math.abs((row.cap ?? cap) - cap) / COUNTER_BR_HALF_LIFE)
    const rawWeight = (row: ContextMatch) => recency(row, crossSplit) * proximity(row)
    const sumRaw = crossTraining.reduce((sum, row) => sum + rawWeight(row), 0)
    const sumRec = crossTraining.reduce((sum, row) => sum + recency(row, crossSplit), 0)
    const scale = sumRaw > 0 ? sumRec / sumRaw : 1
    const counterWeight = (row: ContextMatch) => rawWeight(row) * scale
    counterAppearances = roleCounts(crossTraining, crossSplit, counterWeight)
    const crossMarginal = averageCounterBasis(counterAppearances)
    const crossStrengths = fit(crossTraining, crossSplit, 2, strengthFeatures, () => 0, 12, 3, counterWeight)
    const crossStrength = (row: ContextMatch) => dot(crossStrengths, strengthFeatures(row))
    const crossGlobal = fitSetupRoleMix(crossTraining.map(row => ({
      first: row.firstMix, second: row.secondMix, firstClan: row.firstClan, secondClan: row.secondClan,
      start: row.startsAt, won: row.won, baselineLogit: crossStrength(row), opposition: 0, weight: counterWeight(row),
    })), 1)
    const crossBase = (row: ContextMatch) => crossStrength(row) + crossGlobal[row.firstMix]! - crossGlobal[row.secondMix]!
    counters = fit(crossTraining, crossSplit, 5, row => {
      const forward = countersAgainst(row.firstMix, COUNTER_BASIS[row.secondMix]!, crossMarginal)
      const reverse = countersAgainst(row.secondMix, COUNTER_BASIS[row.firstMix]!, crossMarginal)
      return forward.map((value, index) => (value - reverse[index]!) / 2)
    }, crossBase, DEFAULT_PRIOR, 1, counterWeight)
    enemyValidation = compare(crossRecent, crossBase, row => {
      const count = 1 + (row.startsAt % 4)
      const first = observedMix(row.secondRoles.slice(0, count), counterAppearances, crossMarginal)
      const second = observedMix(row.firstRoles.slice(0, count), counterAppearances, crossMarginal)
      return counterScore(counters, row.firstMix, first, crossMarginal, MAX_COUNTER_EFFECT)
        - counterScore(counters, row.secondMix, second, crossMarginal, MAX_COUNTER_EFFECT)
      }, 400, proximity)
  } else {
    const capMarginal = averageCounterBasis(capAppearances)
    counters = fit(training, split, 5, row => {
      const neutral = row.mission && missions[row.mission] ? averageCounterBasis(missions[row.mission]!.appearances) : capMarginal
      const forward = countersAgainst(row.firstMix, COUNTER_BASIS[row.secondMix]!, neutral)
      const reverse = countersAgainst(row.secondMix, COUNTER_BASIS[row.firstMix]!, neutral)
      return forward.map((value, index) => (value - reverse[index]!) / 2)
    }, sideMargin, DEFAULT_PRIOR, 1)
    enemyValidation = { matches: 0, days: 0, referenceLoss: null, contextLoss: null, upper95: null, accepted: false }
  }

  const appearances = capMass >= MIN_CAP_APPEARANCE_MASS || !useCrossCounters ? capAppearances : counterAppearances
  const marginal = averageCounterBasis(appearances)
  const opponentMixes = trainOpponentMixes(training, split, clanNames)
  const tagChange = (row: ContextMatch) => {
    const mission = row.mission ? missions[row.mission] : undefined
    const mixCounts = mission?.appearances ?? appearances
    const neutral = mission ? averageCounterBasis(mission.appearances) : marginal
    const first = averageCounterBasis(opponentCounts(mixCounts, opponentMixes[clanNames[row.secondClan]!]))
    const second = averageCounterBasis(opponentCounts(mixCounts, opponentMixes[clanNames[row.firstClan]!]))
    const firstBefore = settledRole(row, mission, 1, row.firstMix)
    const secondBefore = settledRole(row, mission, 2, row.secondMix)
    return limited(firstBefore + counterScore(counters, row.firstMix, first, neutral)) - firstBefore
      - limited(secondBefore + counterScore(counters, row.secondMix, second, neutral)) + secondBefore
  }
  const opponentValidation = compare(recent, sideMargin, tagChange, 400)
  const tagMargin = (row: ContextMatch) => sideMargin(row) + (opponentValidation.accepted ? tagChange(row) : 0)
  if (!useCrossCounters) {
    enemyValidation = compare(recent, tagMargin, (row) => {
      // Hold back most of either real opening while evaluating the incomplete-evidence policy.
      const count = 1 + (row.startsAt % 4)
      const mission = row.mission ? missions[row.mission] : undefined
      const mixCounts = mission?.appearances ?? appearances
      const neutral = mission ? averageCounterBasis(mission.appearances) : marginal
      const firstCounts = opponentCounts(mixCounts, opponentValidation.accepted ? opponentMixes[clanNames[row.secondClan]!] : undefined)
      const secondCounts = opponentCounts(mixCounts, opponentValidation.accepted ? opponentMixes[clanNames[row.firstClan]!] : undefined)
      const first = observedMix(row.secondRoles.slice(0, count), firstCounts, averageCounterBasis(firstCounts))
      const second = observedMix(row.firstRoles.slice(0, count), secondCounts, averageCounterBasis(secondCounts))
      const firstBefore = settledRole(row, mission, 1, row.firstMix)
      const secondBefore = settledRole(row, mission, 2, row.secondMix)
      return limited(firstBefore + counterScore(counters, row.firstMix, first, neutral, MAX_COUNTER_EFFECT), MAX_COUNTER_EFFECT) - firstBefore
        - limited(secondBefore + counterScore(counters, row.secondMix, second, neutral, MAX_COUNTER_EFFECT), MAX_COUNTER_EFFECT) + secondBefore
        - (opponentValidation.accepted ? tagChange(row) : 0)
    }, 400)
  }
  return { cap, sampledAt: now, matches: rows.length, trainingMatches: training.length,
    sideMatches: rows.filter(row => contextEvidenceBefore(row, now).side !== null).length, pool, appearances, missions, opponentMixes, counters,
    validation: { pool: poolValidation, mission: missionValidation, side: sideValidation, opponent: opponentValidation, enemy: enemyValidation } }
}

/** Worker only. Keep the historical sample strictly within the finished, ingested, scheduled-BR window. */
export async function readSetupMatchContext(database: DatabaseSync, vehicles: VehicleDict, now: number, cap: number): Promise<SetupMatchContextModel> {
  const from = Math.max(0, now - HISTORY)
  const stages = getScoutStages(database)
  const observe = setupMatchHistory(stages, from, now)
  const replays = iteratePlatoonSetupMetaBattles(setupMatchHistoryFrom(stages, from), from, now - 1, database, true)
  const clans = new Map<string, number>()
  const clanNumber = (tag: string): number => {
    const existing = clans.get(tag)
    if (existing !== undefined) return existing
    clans.set(tag, clans.size)
    return clans.size - 1
  }
  const rows: ContextMatch[] = []
  const allRows: ContextMatch[] = []
  const sideEvidence: SideEvidence[] = []
  let sideCandidate = 0
  let seed = 100_811
  const sample = (count: number) => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
    return Math.floor(seed / 2 ** 32 * count)
  }
  for (const row of replays) {
    const slots = JSON.parse(row.roster) as SetupMetaSlot[]
    const ratings = observe(row.startTime, row.availableAt, row.winner, slots)?.opponents?.[0]
    const rowCap = stageAt(stages, row.startTime)?.maxBr
    if (row.startTime < from || rowCap === undefined || ratings?.lineupExpected === undefined || slots.length !== 2 * PLATOON_SIZE
      || new Set(slots.map(slot => slot[3])).size !== slots.length) continue
    const sides = ([1, 2] as const).map(team => slots.filter(slot => slot[0] === team).sort((a, b) => a[3].localeCompare(b[3])))
    const [first, second] = sides
    if (first!.length !== PLATOON_SIZE || second!.length !== PLATOON_SIZE) continue
    const majority = (players: readonly SetupMetaSlot[]): string | undefined => {
      const tags = players.map(slot => plainClanTag(slot[1]))
      return tags.find(tag => tag && tags.filter(value => value === tag).length > PLATOON_SIZE / 2)
    }
    const firstClan = majority(first!)
    const secondClan = majority(second!)
    if (!firstClan || !secondClan || firstClan === secondClan) continue
    const brOf = vehicleBrOf(vehicles, row.startTime, row.gameVersion)
    const roles = (players: readonly SetupMetaSlot[]): number[] => players.flatMap(([, , raw]) => {
      if (typeof raw !== 'string') return []
      const id = vehicleIdOfModel(raw)
      const role = vehicleRole(id, rowCap, vehicles, brOf(id))
      return role === null ? [] : [role]
    })
    const firstRoles = roles(first!)
    const secondRoles = roles(second!)
    const firstMix = mixOf(firstRoles)
    const secondMix = mixOf(secondRoles)
    if (firstRoles.length !== PLATOON_SIZE || secondRoles.length !== PLATOON_SIZE || !knownMix(firstMix) || !knownMix(secondMix)) continue
    const mission = row.mission && row.mission.length <= 200 && MISSION.test(row.mission) ? row.mission : null
    const level = row.level && row.level.length <= 180 ? row.level : null
    const missionAvailableAt = row.missionAvailableAt ?? row.availableAt
    const sideAvailableAt = Math.max(missionAvailableAt, row.ingestedAt ?? now)
    const match: ContextMatch = { cap: rowCap, mission, level, side: null, firstRoles, secondRoles, firstMix, secondMix,
      firstClan: clanNumber(firstClan), secondClan: clanNumber(secondClan), startsAt: row.startTime,
      availableAt: row.availableAt, missionAvailableAt, sideAvailableAt, won: Number(row.winner === 1),
      opposition: [logOdds(ratings.expected), logOdds(ratings.lineupExpected)] }
    allRows.push(match)
    if (rowCap !== cap) continue
    rows.push(match)
    if (mission && row.ingestedAt !== undefined && sideAvailableAt < now) {
      const seen = ++sideCandidate
      const index = seen <= SIDE_SCAN_LIMIT ? seen - 1 : sample(seen)
      if (index < SIDE_SCAN_LIMIT) {
        sideEvidence[index] = { match, mission, sessionId: row.sessionId, ingestedAt: row.ingestedAt,
          roster: slots.map(([team, , , userId]) => ({ team, userId })) }
      }
    }
  }
  const split = validationStart(rows, now)
  const sideMissions = new Set([...groupBy(rows.filter(row => row.startsAt < split && row.availableAt < split
    && (row.missionAvailableAt ?? row.availableAt) < split), row => row.mission)]
    .flatMap(([mission, group]) => supported(group, MIN_SIDE_MATCHES) ? [mission] : []))
  if (sideMissions.size) {
    // Sample across dates before spending the bounded decode budget, including the holdout.
    for (let i = sideEvidence.length - 1; i > 0; i--) {
      const swap = sample(i + 1)
      const value = sideEvidence[i]!
      sideEvidence[i] = sideEvidence[swap]!
      sideEvidence[swap] = value
    }
    const getGeometry = await readScoutGroundGeometry(cap)
    const replay = platoonOpeningReplayReader(database)
    let bytes = SIDE_SCAN_BYTES
    for (const { match, mission, sessionId, ingestedAt, roster } of sideEvidence) {
      if (!sideMissions.has(mission)) continue
      const geometry = getGeometry(mission)
      if (!geometry) continue
      const payload = replay(sessionId, ingestedAt)
      if (!payload) continue
      if ((bytes -= payload.blob.byteLength) < 0) break
      try {
        const events = decodeEventsPayload(payload.blob) as ReplayEvents
        match.side = inferScoutReplaySide(events.units, roster, geometry,
          id => (Object.hasOwn(vehicles, id) && vehicles[id]?.cls) || '?')
      } catch {
        // An unreadable track cannot label physical sides. Its roster still informs the map pool.
      }
    }
  }
  return fitSetupMatchContext(rows, now, cap, [...clans.keys()], allRows)
}

function contextPrior(model: SetupMatchContextModel, observation?: SetupMatchObservation) {
  const mission = observation?.mission && Object.hasOwn(model.missions, observation.mission) ? model.missions[observation.mission] : undefined
  const side = model.validation.side.accepted && (observation?.side === 'A' || observation?.side === 'B') ? observation.side : null
  const counts = mission?.appearances ?? model.appearances
  const tag = model.validation.opponent.accepted && observation?.opponent ? plainClanTag(observation.opponent) : ''
  const opponent = tag && Object.hasOwn(model.opponentMixes, tag) ? model.opponentMixes[tag] : undefined
  return { mission, side, neutral: averageCounterBasis(counts), prior: opponentCounts(counts, opponent), hasOpponent: !!opponent }
}

function contextRoleScore(model: SetupMatchContextModel, mix: number, mission: MissionEffects | undefined,
  side: Team | null, neutral: readonly number[], expected?: readonly number[], limit = MAX_EFFECT): number {
  const base = model.validation.mission.accepted && mission ? mapScore(mission, mix)
    : model.validation.pool.accepted ? model.pool[mix]! : 0
  const physical = side ? sideScore(mission, mix, side) : 0
  const opposition = expected ? counterScore(model.counters, mix, expected, neutral, limit) : 0
  return limited(base + physical + opposition, limit)
}

export function setupContextRoleMix(model: SetupMatchContextModel | undefined, vehicles: VehicleDict,
  observation?: SetupMatchObservation): readonly number[] | undefined {
  if (!model) return undefined
  const { mission, side, neutral, prior, hasOpponent } = contextPrior(model, observation)
  const ids = observation?.enemyVehicles ?? []
  const verified = model.validation.enemy.accepted && ids.length > 0 && ids.length <= PLATOON_SIZE
    ? ids.map(id => vehicleRole(id, model.cap, vehicles, vehicles[id]?.groundRbBr)) : []
  const roles = verified.filter((role): role is number => role !== null)
  const useEnemy = roles.length > 0 && knownMix(mixOf(roles))
  const known = hasOpponent ? averageCounterBasis(prior) : neutral
  const expected = useEnemy ? observedMix(roles, prior, known) : hasOpponent ? known : undefined
  const limit = useEnemy ? MAX_COUNTER_EFFECT : MAX_EFFECT
  const result = Array.from({ length: SETUP_ROLE_MIX_SIZE }, (_, mix) => knownMix(mix)
    ? contextRoleScore(model, mix, mission, side, neutral, expected, limit) : 0)
  return result.some(Boolean) ? result : undefined
}

/** Reuse the validated enemy adjustment when planning reserves before any enemy vehicle is observed. */
export function setupCounterScenarios(model: SetupMatchContextModel | undefined, neuralRoleMix?: readonly number[],
  observation?: SetupMatchObservation): readonly SetupCounterScenario[] | undefined {
  if (!model?.validation.enemy.accepted || observation?.enemyVehicles?.length) return undefined
  const { mission, side, neutral, prior } = contextPrior(model, observation)
  const mass = prior.reduce((sum, count) => sum + count, 0)
  if (mass <= 0) return undefined
  return prior.flatMap((count, enemy): SetupCounterScenario[] => {
    if (count <= 0 || !knownMix(enemy)) return []
    return [{
      air: Math.floor(enemy / STRIDE), spaa: enemy % STRIDE, weight: count / mass,
      adjustments: COUNTER_BASIS.map((_, own) => knownMix(own)
        ? (neuralRoleMix?.[own] ?? 0) + contextRoleScore(model, own, mission, side, neutral, COUNTER_BASIS[enemy]!, MAX_COUNTER_EFFECT)
        : 0),
    }]
  })
}
