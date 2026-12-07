import type { VehicleClass, VehicleDict, VehicleInfo } from '../wrpl/vehicles.js'
import { vehicleBrOf, vehicleRatingKey } from '../wrpl/vehicle-ratings.js'
import { PLATOON_SIZE } from './plan.js'
import type { ReplayAtCap, SetupRole } from './setup.js'
import {
  lookupCrossVehicleMeta, lookupCrossVehiclePrior, ZERO_CROSS_VEHICLE_META,
  type SetupCrossVehicleMeta, type SetupCrossVehicleMetaTable, type SetupCrossVehicleTable, type SetupPreviousOpponent,
} from './setup-meta.js'
import { STRENGTH, type Stage } from './strength.js'

const DAY = 86_400
export const SETUP_NEURAL_HISTORY_ROWS = 800
export const SETUP_NEURAL_HISTORY_SEC = 120 * DAY
/** The live worker looks up teammate scores once per distinct battle in this window. */
export const SETUP_NEURAL_TEAM_ROWS = 64
export const SETUP_NEURAL_OPENING_ROWS = 64
const WEIGHTS = Float64Array.from({ length: SETUP_NEURAL_HISTORY_ROWS }, (_, index) => 2 ** (-(index + 1) / STRENGTH.halfLifeBattles))

export const SETUP_NEURAL_FEATURES = [
  'win', 'kills', 'deaths', 'assists', 'psr', 'psrAbove1400', 'experiencePenalty',
  'roleKills', 'roleDeaths', 'roleAssists', 'roleExperience', 'roleSparse', 'experience', 'capExperience',
  'recentWin', 'recentKills', 'recentDeaths', 'recentAssists',
  'weekWin', 'weekKills', 'weekDeaths', 'weekAssists',
  'recentRoleWin', 'recentRoleCombat', 'recentRoleExperience',
  'vehicleExperience', 'vehicleCapExperience', 'vehicleWin', 'vehicleCombat', 'vehicleRecentDelta', 'vehicleRecency',
  'br', 'brGap', 'air', 'helicopter', 'spaa', 'light', 'psrKnown',
  'captures', 'teamKills', 'disconnects', 'weekCaptures', 'weekTeamKills', 'weekDisconnects', 'roleCaptures', 'vehicleCaptures',
  'airKills', 'roleAirKills', 'vehicleAirKills', 'scorePerMinute', 'roleScorePerMinute', 'vehicleScorePerMinute',
  'relativeScore', 'roleRelativeScore', 'vehicleRelativeScore', 'roleUse', 'vehicleUse', 'sessionStarts',
  'roleWinDelta', 'classUse', 'classWinDelta', 'classCombatDelta', 'classRelativeScoreDelta',
  'ratedStarts', 'opponentStrength', 'expectedWinDelta', 'aboveExpected', 'aboveExpectedCap',
  'aboveExpectedRecent', 'aboveExpectedRole', 'aboveExpectedVehicle',
  'openingRoleStarts', 'openingRoleKills', 'openingRoleAirKills', 'openingRoleLosses',
  'openingVehicleStarts', 'openingVehicleKills', 'openingVehicleAirKills', 'openingVehicleLosses',
  'lineupExpectationDelta', 'aboveLineupExpected', 'aboveLineupExpectedCap', 'aboveLineupExpectedRecent',
  'aboveLineupExpectedRole', 'aboveLineupExpectedVehicle',
  'nearbyExperience', 'nearbyWin', 'nearbyCombat', 'nearbyScorePerMinute', 'nearbyRelativeScore',
  'nearbyAboveExpected', 'nearbyAboveLineup',
  'hasVehicleHistory', 'nearbyRoleExperience', 'nearbyRoleWin', 'nearbyRoleCombat', 'nearbyRoleAboveLineup',
  'crossVehiclePrior', 'brGapAir', 'brGapGround',
  'crossVehicleWinBridged', 'crossVehicleMetaElo', 'crossVehiclePickShare', 'crossVehicleRelScore',
  'crossVehicleCombat', 'crossVehicleAirKills', 'crossVehicleSurvival',
  'brGapFighter', 'brGapHeli', 'brGapSpaa', 'brGapLight', 'brGapTank',
  'brHeadroom', 'isPremium', 'hasScoutDrone',
] as const
export const SETUP_NEURAL_V5_FEATURE_COUNT = SETUP_NEURAL_FEATURES.indexOf('openingRoleStarts')
export const SETUP_NEURAL_V6_FEATURE_COUNT = SETUP_NEURAL_FEATURES.indexOf('lineupExpectationDelta')
export const SETUP_NEURAL_V7_FEATURE_COUNT = SETUP_NEURAL_FEATURES.indexOf('nearbyExperience')
export const SETUP_NEURAL_V9_FEATURE_COUNT = SETUP_NEURAL_FEATURES.indexOf('crossVehicleWinBridged')
const FEATURE = Object.fromEntries(SETUP_NEURAL_FEATURES.map((name, index) => [name, index])) as
  Record<typeof SETUP_NEURAL_FEATURES[number], number>

/** A membership score uses only inputs that stay identical across every role, vehicle and equipment fallback. */
const PLAYER_FEATURES = [
  'win', 'kills', 'deaths', 'assists', 'psr', 'psrAbove1400', 'experiencePenalty', 'experience', 'capExperience',
  'recentWin', 'recentKills', 'recentDeaths', 'recentAssists', 'weekWin', 'weekKills', 'weekDeaths', 'weekAssists',
  'br', 'psrKnown', 'captures', 'teamKills', 'disconnects', 'weekCaptures', 'weekTeamKills', 'weekDisconnects',
  'airKills', 'scorePerMinute', 'relativeScore', 'sessionStarts',
  'ratedStarts', 'opponentStrength', 'expectedWinDelta', 'aboveExpected', 'aboveExpectedCap', 'aboveExpectedRecent',
] as const satisfies readonly (typeof SETUP_NEURAL_FEATURES[number])[]

const V9_PLAYER_FEATURES = [
  ...PLAYER_FEATURES,
  'lineupExpectationDelta', 'aboveLineupExpected', 'aboveLineupExpectedCap', 'aboveLineupExpectedRecent',
  'nearbyExperience', 'nearbyWin', 'nearbyCombat', 'nearbyScorePerMinute', 'nearbyRelativeScore',
  'nearbyAboveExpected', 'nearbyAboveLineup',
] as const satisfies readonly (typeof SETUP_NEURAL_FEATURES[number])[]

export const SETUP_NEURAL_PLAYER_INPUTS: readonly number[] = PLAYER_FEATURES.map(name => FEATURE[name])
export const SETUP_NEURAL_V9_PLAYER_INPUTS: readonly number[] = V9_PLAYER_FEATURES.map(name => FEATURE[name])

const V9_PLAYER_SET = new Set<number>(SETUP_NEURAL_V9_PLAYER_INPUTS)
export const SETUP_NEURAL_V9_ASSIGN_INPUTS: readonly number[] = [
  FEATURE.br,
  ...SETUP_NEURAL_FEATURES.flatMap((_, index) =>
    index < SETUP_NEURAL_V9_FEATURE_COUNT && !V9_PLAYER_SET.has(index)
      && (index < SETUP_NEURAL_V5_FEATURE_COUNT || index >= SETUP_NEURAL_V6_FEATURE_COUNT) ? [index] : []),
]
/**
 * BR-invariant assignment inputs (61 features): omits raw `br` so vehicle/role value generalizes
 * across unseen BR stages and includes the 7 mirror-match-immune vehicle meta features plus 8 catalog signals.
 */
export const SETUP_NEURAL_V10_ASSIGN_INPUTS: readonly number[] = SETUP_NEURAL_FEATURES.flatMap((_, index) =>
  !V9_PLAYER_SET.has(index) && (index < SETUP_NEURAL_V5_FEATURE_COUNT || index >= SETUP_NEURAL_V6_FEATURE_COUNT) ? [index] : [])

const TRANSFER_PLAYER_FEATURES = [
  'win', 'kills', 'deaths', 'assists', 'psr', 'psrAbove1400', 'experiencePenalty', 'experience',
  'recentWin', 'recentKills', 'recentDeaths', 'recentAssists', 'weekWin', 'weekKills', 'weekDeaths', 'weekAssists',
  'psrKnown', 'captures', 'teamKills', 'disconnects', 'weekCaptures', 'weekTeamKills', 'weekDisconnects',
  'airKills', 'scorePerMinute', 'relativeScore', 'sessionStarts',
] as const satisfies readonly (typeof SETUP_NEURAL_FEATURES[number])[]

const TRANSFER_ASSIGN_FEATURES = [
  'roleKills', 'roleDeaths', 'roleAssists', 'roleExperience', 'roleSparse',
  'recentRoleWin', 'recentRoleCombat', 'recentRoleExperience',
  'vehicleExperience', 'vehicleWin', 'vehicleCombat', 'vehicleRecentDelta', 'vehicleRecency',
  'brGap', 'air', 'helicopter', 'spaa', 'light',
  'roleCaptures', 'vehicleCaptures',
  'roleAirKills', 'vehicleAirKills', 'roleScorePerMinute', 'vehicleScorePerMinute', 'roleRelativeScore', 'vehicleRelativeScore',
  'roleUse', 'vehicleUse', 'roleWinDelta', 'classUse', 'classWinDelta', 'classCombatDelta', 'classRelativeScoreDelta',
  'hasVehicleHistory', 'brGapAir', 'brGapGround',
  'brGapFighter', 'brGapHeli', 'brGapSpaa', 'brGapLight', 'brGapTank',
  'brHeadroom', 'isPremium', 'hasScoutDrone',
] as const satisfies readonly (typeof SETUP_NEURAL_FEATURES[number])[]

export const SETUP_NEURAL_TRANSFER_PLAYER_INPUTS: readonly number[] = TRANSFER_PLAYER_FEATURES.map(name => FEATURE[name])
export const SETUP_NEURAL_TRANSFER_ASSIGN_INPUTS: readonly number[] = TRANSFER_ASSIGN_FEATURES.map(name => FEATURE[name])

export function setupNeuralPlayerSupported(features: ArrayLike<number>, offset = 0): boolean {
  return features[offset + FEATURE.experience]! > 0 || features[offset + FEATURE.psrKnown] === 1
}

export type NeuralRole = 'air' | 'spaa' | 'tank'

export interface SetupNeuralVehicle { id: string; role: NeuralRole; info: VehicleInfo }

export function setupNeuralRole(id: string, cls: VehicleClass | undefined): NeuralRole | null {
  if (id.startsWith('uav_') || id.startsWith('ucav_')) return null
  switch (cls) {
    case 'F': case 'H': return 'air'
    case 'AA': return 'spaa'
    case 'T': case 'L': return 'tank'
    default: return null
  }
}

interface Totals {
  count: number
  win: number
  kills: number
  deaths: number
  assists: number
  captures: number
  teamKills: number
  disconnects: number
  airKills: number
  scorePerMinute: number
  relativeScore: number
  relativeCount: number
  rated: number
  opponent: number
  expectedDelta: number
  aboveExpected: number
  lineupRated: number
  lineupDelta: number
  aboveLineup: number
  openingCount: number
  openingKills: number
  openingAirKills: number
  openingLosses: number
}

const empty = (): Totals => ({
  count: 0, win: 0, kills: 0, deaths: 0, assists: 0, captures: 0, teamKills: 0, disconnects: 0,
  airKills: 0, scorePerMinute: 0, relativeScore: 0, relativeCount: 0,
  rated: 0, opponent: 0, expectedDelta: 0, aboveExpected: 0,
  lineupRated: 0, lineupDelta: 0, aboveLineup: 0,
  openingCount: 0, openingKills: 0, openingAirKills: 0, openingLosses: 0,
})
const METRICS = ['win', 'kills', 'deaths', 'assists'] as const
const RECENT = { win: FEATURE.recentWin, kills: FEATURE.recentKills, deaths: FEATURE.recentDeaths, assists: FEATURE.recentAssists }
const WEEK = { win: FEATURE.weekWin, kills: FEATURE.weekKills, deaths: FEATURE.weekDeaths, assists: FEATURE.weekAssists }
const ROLE = { kills: FEATURE.roleKills, deaths: FEATURE.roleDeaths, assists: FEATURE.roleAssists }
const OBJECTIVES = [
  ['captures', FEATURE.captures, FEATURE.weekCaptures],
  ['teamKills', FEATURE.teamKills, FEATURE.weekTeamKills],
  ['disconnects', FEATURE.disconnects, FEATURE.weekDisconnects],
] as const
const ROLE_PRIORS = {
  air: { kills: 0.897, deaths: 0.700, assists: 0.156 },
  spaa: { kills: 0.975, deaths: 0.733, assists: 0.138 },
  tank: { kills: 0.663, deaths: 0.717, assists: 0.217 },
}

function add(totals: Totals, weight: number, win: number, kills: number, deaths: number, assists: number): void {
  totals.count += weight
  totals.win += weight * win
  totals.kills += weight * kills
  totals.deaths += weight * deaths
  totals.assists += weight * assists
}

function addOpponent(totals: Totals, weight: number, win: number, opponent: SetupPreviousOpponent | undefined): void {
  if (!opponent) return
  totals.rated += weight
  totals.opponent += weight * opponent.strength / 400
  totals.expectedDelta += weight * (opponent.expected - 0.5)
  totals.aboveExpected += weight * (win - opponent.expected)
  if (opponent.lineupExpected !== undefined) {
    totals.lineupRated += weight
    totals.lineupDelta += weight * (opponent.lineupExpected - opponent.expected)
    totals.aboveLineup += weight * (win - opponent.lineupExpected)
  }
}

function adjustedWin(totals: Totals, prior: number, shrink: number): number {
  return (totals.aboveExpected + shrink * prior) / (totals.rated + shrink)
}

function lineupAdjustedWin(totals: Totals, prior: number, shrink: number): number {
  return (totals.aboveLineup + shrink * prior) / (totals.lineupRated + shrink)
}

/** A very short or corrupt replay must not turn a few scoreboard points into an extreme rate. */
export function setupScorePerMinute(score: number, duration: number): number {
  return Math.fround(Math.min(300, 60 * Math.max(0, score) / Math.max(120, duration)))
}

/** Zero is an equal share of a complete eight's score. Shrink low-scoring games toward that share. */
export function setupRelativeScore(score: number, teamScore: number): number {
  return teamScore > 0 ? Math.fround((PLATOON_SIZE * score - teamScore) / (teamScore + 400)) : NaN
}

function addRelativeScore(totals: Totals, weight: number, relativeScore: number): void {
  if (Number.isFinite(relativeScore)) {
    totals.relativeScore += weight * relativeScore
    totals.relativeCount += weight
  }
}

function addContribution(totals: Totals, weight: number, airKills: number, scorePerMinute: number, relativeScore: number): void {
  totals.airKills += weight * airKills
  totals.scorePerMinute += weight * scorePerMinute
  addRelativeScore(totals, weight, relativeScore)
}

const CONTRIBUTIONS = [
  ['airKills', 'count', FEATURE.airKills, FEATURE.roleAirKills, FEATURE.vehicleAirKills],
  ['scorePerMinute', 'count', FEATURE.scorePerMinute, FEATURE.roleScorePerMinute, FEATURE.vehicleScorePerMinute],
  ['relativeScore', 'relativeCount', FEATURE.relativeScore, FEATURE.roleRelativeScore, FEATURE.vehicleRelativeScore],
] as const

const OPENING_METRICS = [
  ['openingKills', FEATURE.openingRoleKills, FEATURE.openingVehicleKills],
  ['openingAirKills', FEATURE.openingRoleAirKills, FEATURE.openingVehicleAirKills],
  ['openingLosses', FEATURE.openingRoleLosses, FEATURE.openingVehicleLosses],
] as const

function addOpening(totals: Totals, weight: number, encoded: number): void {
  if (!encoded) return
  const result = encoded - 1
  totals.openingCount += weight
  totals.openingKills += weight * (result & 15)
  totals.openingAirKills += weight * ((result >>> 4) & 15)
  totals.openingLosses += weight * (result >>> 8)
}

type RoleHistory = { all: Totals; atCap: Totals; recent: Totals; nearby: Totals }
const roleHistory = (): RoleHistory => ({ all: empty(), atCap: empty(), recent: empty(), nearby: empty() })

type ClassHistory = Pick<RoleHistory, 'all' | 'atCap'>

/** A player's difference between two groups shrinks toward the prior when either group has few starts. */
function shrunkDifference(part: Totals, group: Totals, metric: 'win' | 'combat' | 'relativeScore', prior: number, shrink: number): number {
  const count = metric === 'relativeScore' ? 'relativeCount' : 'count'
  if (group[count] === 0) return prior
  const share = part[count] / group[count]
  const excess = metric === 'combat' ? combat(part) - share * combat(group) : part[metric] - share * group[metric]
  return (excess + shrink * prior) / (part[count] * (1 - share) + shrink)
}

/** Transfer evidence from other caps when the player's current cap has few comparable starts. */
function capDifference(part: ClassHistory, group: ClassHistory, metric: 'win' | 'combat' | 'relativeScore'): number {
  const prior = shrunkDifference(part.all, group.all, metric, 0, 12)
  return shrunkDifference(part.atCap, group.atCap, metric, prior, 8)
}

type VehicleHistory = { all: Totals; atCap: Totals; recent: Totals; newest: number }
const vehicleHistory = (startTime: number): VehicleHistory => ({ ...roleHistory(), newest: startTime })

export interface SetupNeuralSeat {
  features: Float32Array
  /** Incumbent score for this role when supported by a tracked prior spawn. */
  baseline: number
  supported: boolean
}

/** Both training and inference accumulate available decided history in descending start order. */
export class SetupNeuralHistory {
  private readonly overall = empty()
  private readonly atCap = empty()
  private readonly nearby = empty()
  private readonly clipped = empty()
  private readonly clippedAtCap = empty()
  private readonly recent = empty()
  private readonly week = empty()
  private readonly roles = { air: roleHistory(), spaa: roleHistory(), tank: roleHistory() }
  private readonly classes: Partial<Record<VehicleClass, ClassHistory>> = {}
  private readonly vehicles = new Map<string, VehicleHistory>()
  private count = 0
  private capCount = 0
  private sessionStarts = 0

  constructor(
    private readonly cap: number,
    private readonly now: number,
    /** Training needs only the observed vehicle's history for each slot. */
    private readonly trainingVehicle?: SetupNeuralVehicle,
    private readonly useCapHistory = true,
  ) {}

  add(startTime: number, cap: number | undefined, opening: SetupNeuralVehicle | undefined,
    won: number, kills: number, deaths: number, assists: number, captures: number, teamKills: number, disconnected: number,
    airKills: number, scorePerMinute: number, teamRelativeScore: number, opponent?: SetupPreviousOpponent,
    openingOutcome = 0, historicalBr: number | null = opening?.info.groundRbBr ?? null): void {
    const weight = WEIGHTS[this.count]
    if (weight === undefined) return
    this.count++
    const same = this.useCapHistory && cap === this.cap
    const nearbyWeight = this.useCapHistory && cap !== undefined ? weight / (1 + ((cap - this.cap) / 1.5) ** 2) : 0
    const age = this.now - startTime
    if (age <= 6 * 3_600) this.sessionStarts++
    const priorAirKills = Math.min(12, airKills)
    const relativeScore = this.count <= SETUP_NEURAL_TEAM_ROWS ? teamRelativeScore : NaN
    const clippedKills = Math.min(kills, 12)
    const clippedDeaths = Math.min(deaths, 12)
    const clippedAssists = Math.min(assists, 12)
    const recent = age <= 2 * DAY
    const week = age <= 7 * DAY
    add(this.overall, weight, won, kills, deaths, assists)
    addOpponent(this.overall, weight, won, opponent)
    addContribution(this.overall, weight, priorAirKills, scorePerMinute, relativeScore)
    this.overall.captures += weight * captures
    this.overall.teamKills += weight * teamKills
    this.overall.disconnects += weight * disconnected
    add(this.clipped, weight, won, clippedKills, clippedDeaths, clippedAssists)
    if (same) {
      this.capCount++
      add(this.atCap, weight, won, kills, deaths, assists)
      addOpponent(this.atCap, weight, won, opponent)
      addContribution(this.atCap, weight, priorAirKills, scorePerMinute, relativeScore)
      add(this.clippedAtCap, weight, won, clippedKills, clippedDeaths, clippedAssists)
    }
    if (nearbyWeight > 0) {
      add(this.nearby, nearbyWeight, won, clippedKills, clippedDeaths, clippedAssists)
      addOpponent(this.nearby, nearbyWeight, won, opponent)
      addContribution(this.nearby, nearbyWeight, priorAirKills, scorePerMinute, relativeScore)
    }
    if (recent) add(this.recent, 1, won, clippedKills, clippedDeaths, clippedAssists)
    if (week) {
      add(this.week, 1, won, clippedKills, clippedDeaths, clippedAssists)
      addOpponent(this.week, 1, won, opponent)
      this.week.captures += captures
      this.week.teamKills += teamKills
      this.week.disconnects += disconnected
    }
    if (!opening) return
    if (this.count > SETUP_NEURAL_OPENING_ROWS) openingOutcome = 0
    const { role, id: vehicleId, info } = opening
    const roleSample = this.roles[role]
    add(roleSample.all, weight, won, clippedKills, clippedDeaths, clippedAssists)
    addOpponent(roleSample.all, weight, won, opponent)
    addContribution(roleSample.all, weight, priorAirKills, scorePerMinute, relativeScore)
    addOpening(roleSample.all, weight, openingOutcome)
    roleSample.all.captures += weight * captures
    if (same) {
      add(roleSample.atCap, weight, won, clippedKills, clippedDeaths, clippedAssists)
      addOpponent(roleSample.atCap, weight, won, opponent)
      addContribution(roleSample.atCap, weight, priorAirKills, scorePerMinute, relativeScore)
      addOpening(roleSample.atCap, weight, openingOutcome)
    }
    if (nearbyWeight > 0) {
      add(roleSample.nearby, nearbyWeight, won, clippedKills, clippedDeaths, clippedAssists)
      addOpponent(roleSample.nearby, nearbyWeight, won, opponent)
    }
    if (week) add(roleSample.recent, 1, won, clippedKills, clippedDeaths, clippedAssists)
    // Air seats span helicopters and fixed-wing aircraft. Tank seats span light and other ground vehicles.
    if (info.cls !== 'AA' && (!this.trainingVehicle || this.trainingVehicle.info.cls === info.cls)) {
      const byClass = this.classes[info.cls] ??= { all: empty(), atCap: empty() }
      add(byClass.all, weight, won, clippedKills, clippedDeaths, clippedAssists)
      addRelativeScore(byClass.all, weight, relativeScore)
      if (same) {
        add(byClass.atCap, weight, won, clippedKills, clippedDeaths, clippedAssists)
        addRelativeScore(byClass.atCap, weight, relativeScore)
      }
    }
    if (this.trainingVehicle !== undefined && this.trainingVehicle.id !== vehicleId) return
    const key = vehicleRatingKey(vehicleId, historicalBr ?? undefined)
    let vehicle = this.vehicles.get(key)
    if (!vehicle) {
      vehicle = vehicleHistory(startTime)
      this.vehicles.set(key, vehicle)
    }
    add(vehicle.all, weight, won, clippedKills, clippedDeaths, clippedAssists)
    addOpponent(vehicle.all, weight, won, opponent)
    addContribution(vehicle.all, weight, priorAirKills, scorePerMinute, relativeScore)
    addOpening(vehicle.all, weight, openingOutcome)
    vehicle.all.captures += weight * captures
    if (same) {
      add(vehicle.atCap, weight, won, clippedKills, clippedDeaths, clippedAssists)
      addOpponent(vehicle.atCap, weight, won, opponent)
      addContribution(vehicle.atCap, weight, priorAirKills, scorePerMinute, relativeScore)
      addOpening(vehicle.atCap, weight, openingOutcome)
    }
    if (week) add(vehicle.recent, 1, won, clippedKills, clippedDeaths, clippedAssists)
  }

  seat(role: NeuralRole, vehicleId: string, vehicle: VehicleInfo | undefined, psr: number | null,
    width: number = SETUP_NEURAL_FEATURES.length, crossVehiclePrior = 0, baseBr: number | null = vehicle?.groundRbBr ?? null,
    crossVehicleMeta: SetupCrossVehicleMeta = ZERO_CROSS_VEHICLE_META): SetupNeuralSeat {
    const { priors, weights, penalties, shrinkBattles, capShrinkBattles } = STRENGTH
    const { all, atCap, recent, nearby: nearbyRole } = this.roles[role]
    const observed = this.vehicles.get(vehicleRatingKey(vehicleId, baseBr ?? undefined))
    const overall = this.overall
    const same = this.atCap
    const features = new Float32Array(width)
    const rating = psr ?? 0
    const penalty = this.count < 10 ? penalties.fewBattles : this.capCount === 0 ? penalties.noCapBattle
      : this.capCount <= 2 ? penalties.fewCapBattles : 0
    features[FEATURE.psr] = rating / 1_000
    features[FEATURE.psrAbove1400] = Math.max(0, rating - 1_400) / 100
    features[FEATURE.experiencePenalty] = -penalty
    const roleExperience = Math.log1p(atCap.count + 0.2 * all.count)
    const sparse = role !== 'tank' && atCap.count < 2
    let strength = weights.psrPerThousand * rating / 1_000 + weights.psrAbove1400PerHundred * Math.max(0, rating - 1_400) / 100 - penalty
    let roleScore = 0.0167 * roleExperience - (sparse ? 0.027 : 0)
    for (const metric of METRICS) {
      const prior = priors[metric]
      const overallValue = (overall[metric] + prior * shrinkBattles) / (overall.count + shrinkBattles)
      const sameValue = (same[metric] + capShrinkBattles * overallValue) / (same.count + capShrinkBattles)
      features[FEATURE[metric]] = sameValue
      strength += weights[metric] * sameValue
      features[RECENT[metric]] = (this.recent[metric] + 5 * sameValue) / (this.recent.count + 5) - sameValue
      features[WEEK[metric]] = (this.week[metric] + 10 * sameValue) / (this.week.count + 10) - sameValue
      if (metric === 'win') continue
      const overallClipped = (this.clipped[metric] + shrinkBattles * prior) / (this.clipped.count + shrinkBattles)
      const roleBaseline = (this.clippedAtCap[metric] + capShrinkBattles * overallClipped) / (this.clippedAtCap.count + capShrinkBattles) - prior
      const rolePrior = ROLE_PRIORS[role][metric]
      const roleEffect = (all[metric] - all.count * rolePrior + 18 * roleBaseline) / (all.count + 18)
      const capEffect = (atCap[metric] - atCap.count * rolePrior + 12 * roleEffect) / (atCap.count + 12) - roleBaseline
      features[ROLE[metric]] = capEffect
      roleScore += (metric === 'kills' ? 0.152 : metric === 'deaths' ? -0.122 : 0.112) * capEffect
    }
    features[FEATURE.roleExperience] = roleExperience
    features[FEATURE.roleSparse] = Number(sparse)
    features[FEATURE.experience] = Math.log1p(this.count)
    features[FEATURE.capExperience] = Math.log1p(this.capCount)
    const roleWin = (all.win + 10 * features[FEATURE.win]!) / (all.count + 10)
    const roleCombat = combat(all) / (all.count + 12)
    features[FEATURE.recentRoleWin] = (recent.win + 8 * roleWin) / (recent.count + 8) - roleWin
    features[FEATURE.recentRoleCombat] = (combat(recent) + 5 * roleCombat) / (recent.count + 5) - roleCombat
    features[FEATURE.recentRoleExperience] = Math.log1p(recent.count)
    if (observed) {
      features[FEATURE.vehicleExperience] = Math.log1p(observed.all.count)
      features[FEATURE.vehicleCapExperience] = Math.log1p(observed.atCap.count)
      const vehicleWin = (observed.all.win + 12 * roleWin) / (observed.all.count + 12)
      const vehicleCombat = (combat(observed.all) + 12 * roleCombat) / (observed.all.count + 12)
      features[FEATURE.vehicleWin] = (observed.atCap.win + 8 * vehicleWin) / (observed.atCap.count + 8) - roleWin
      features[FEATURE.vehicleCombat] = (combat(observed.atCap) + 8 * vehicleCombat) / (observed.atCap.count + 8) - roleCombat
      features[FEATURE.vehicleRecentDelta] = (combat(observed.recent) + 6 * vehicleCombat) / (observed.recent.count + 6) - vehicleCombat
      features[FEATURE.vehicleRecency] = Math.log1p(Math.max(0, this.now - observed.newest) / DAY)
    }
    features[FEATURE.br] = this.cap / 15
    features[FEATURE.brGap] = Math.max(0, this.cap - (vehicle?.groundRbBr ?? this.cap))
    features[FEATURE.air] = Number(role === 'air')
    features[FEATURE.helicopter] = Number(vehicle?.cls === 'H')
    features[FEATURE.spaa] = Number(role === 'spaa')
    features[FEATURE.light] = Number(vehicle?.cls === 'L')
    features[FEATURE.psrKnown] = Number(psr !== null)
    for (const [metric, longFeature, weekFeature] of OBJECTIVES) {
      const rate = overall[metric] / (overall.count + 12)
      features[longFeature] = rate
      features[weekFeature] = (this.week[metric] + 8 * rate) / (this.week.count + 8) - rate
    }
    const roleCaptures = (all.captures + 14 * features[FEATURE.captures]!) / (all.count + 14)
    features[FEATURE.roleCaptures] = roleCaptures - features[FEATURE.captures]!
    if (observed) features[FEATURE.vehicleCaptures] = (observed.all.captures - observed.all.count * roleCaptures) / (observed.all.count + 12)
    for (const [metric, count, general, roleFeature, vehicleFeature] of CONTRIBUTIONS) {
      const past = overall[metric] / (overall[count] + 8)
      const atThisCap = (same[metric] + 12 * past) / (same[count] + 12)
      const roleRate = (all[metric] + 12 * past) / (all[count] + 12)
      const roleAtCap = (atCap[metric] + 8 * roleRate) / (atCap[count] + 8)
      features[general] = atThisCap
      features[roleFeature] = roleAtCap - atThisCap
      if (observed) {
        const vehicleRate = (observed.all[metric] + 12 * roleRate) / (observed.all[count] + 12)
        features[vehicleFeature] = (observed.atCap[metric] + 8 * vehicleRate) / (observed.atCap[count] + 8) - roleAtCap
      }
    }
    const roleUse = all.count / (overall.count + 4)
    features[FEATURE.roleUse] = (atCap.count + 8 * roleUse) / (same.count + 8)
    if (observed) {
      const vehicleUse = observed.all.count / (all.count + 4)
      features[FEATURE.vehicleUse] = (observed.atCap.count + 8 * vehicleUse) / (atCap.count + 8)
    }
    features[FEATURE.sessionStarts] = Math.log1p(this.sessionStarts)
    features[FEATURE.roleWinDelta] = capDifference(this.roles[role], { all: overall, atCap: same }, 'win')
    const byClass = vehicle && this.classes[vehicle.cls]
    if (byClass) {
      const classUse = byClass.all.count / (all.count + 4)
      features[FEATURE.classUse] = (byClass.atCap.count + 8 * classUse) / (atCap.count + 8)
      features[FEATURE.classWinDelta] = capDifference(byClass, this.roles[role], 'win')
      features[FEATURE.classCombatDelta] = capDifference(byClass, this.roles[role], 'combat')
      features[FEATURE.classRelativeScoreDelta] = capDifference(byClass, this.roles[role], 'relativeScore')
    }
    const above = adjustedWin(overall, 0, 12)
    const capAbove = adjustedWin(same, above, 12)
    const roleAbove = adjustedWin(all, above, 16)
    const capRoleAbove = adjustedWin(atCap, roleAbove, 12)
    features[FEATURE.ratedStarts] = Math.log1p(overall.rated)
    features[FEATURE.opponentStrength] = overall.opponent / (overall.rated + 12)
    features[FEATURE.expectedWinDelta] = overall.expectedDelta / (overall.rated + 12)
    features[FEATURE.aboveExpected] = above
    features[FEATURE.aboveExpectedCap] = capAbove
    features[FEATURE.aboveExpectedRecent] = adjustedWin(this.week, above, 10) - above
    features[FEATURE.aboveExpectedRole] = capRoleAbove - capAbove
    if (observed) {
      const vehicleAbove = adjustedWin(observed.all, roleAbove, 12)
      features[FEATURE.aboveExpectedVehicle] = adjustedWin(observed.atCap, vehicleAbove, 8) - capRoleAbove
    }
    if (width > SETUP_NEURAL_V5_FEATURE_COUNT) {
      features[FEATURE.openingRoleStarts] = Math.log1p(atCap.openingCount + 0.2 * all.openingCount)
      for (const [metric, roleFeature, vehicleFeature] of OPENING_METRICS) {
        const roleRate = all[metric] / (all.openingCount + 6)
        const capRate = (atCap[metric] + 8 * roleRate) / (atCap.openingCount + 8)
        features[roleFeature] = capRate
        if (observed) {
          const vehicleRate = (observed.all[metric] + 8 * roleRate) / (observed.all.openingCount + 8)
          features[vehicleFeature] = (observed.atCap[metric] + 6 * vehicleRate) / (observed.atCap.openingCount + 6) - capRate
        }
      }
      if (observed) features[FEATURE.openingVehicleStarts] = Math.log1p(observed.atCap.openingCount + 0.2 * observed.all.openingCount)
    }
    if (width > SETUP_NEURAL_V6_FEATURE_COUNT) {
      const lineup = lineupAdjustedWin(overall, 0, 12)
      const capLineup = lineupAdjustedWin(same, lineup, 12)
      const roleLineup = lineupAdjustedWin(all, lineup, 16)
      const capRoleLineup = lineupAdjustedWin(atCap, roleLineup, 12)
      features[FEATURE.lineupExpectationDelta] = overall.lineupDelta / (overall.lineupRated + 12)
      features[FEATURE.aboveLineupExpected] = lineup
      features[FEATURE.aboveLineupExpectedCap] = capLineup
      features[FEATURE.aboveLineupExpectedRecent] = lineupAdjustedWin(this.week, lineup, 10) - lineup
      features[FEATURE.aboveLineupExpectedRole] = capRoleLineup - capLineup
      if (observed) {
        const vehicleLineup = lineupAdjustedWin(observed.all, roleLineup, 12)
        features[FEATURE.aboveLineupExpectedVehicle] = lineupAdjustedWin(observed.atCap, vehicleLineup, 8) - capRoleLineup
      }
    }
    if (width > SETUP_NEURAL_V7_FEATURE_COUNT) {
      const near = this.nearby
      const baseWin = (overall.win + 7.5) / (overall.count + 15)
      const baseCombat = combat(this.clipped) / (this.clipped.count + 15)
      const baseSpm = overall.scorePerMinute / (overall.count + 10)
      const baseRel = overall.relativeScore / (overall.relativeCount + 10)
      const baseAE = adjustedWin(overall, 0, 12)
      const baseAL = lineupAdjustedWin(overall, 0, 12)
      const nearWin = (near.win + 12 * baseWin) / (near.count + 12)
      const nearCombat = (combat(near) + 12 * baseCombat) / (near.count + 12)
      const nearSpm = (near.scorePerMinute + 10 * baseSpm) / (near.count + 10)
      const nearRel = (near.relativeScore + 10 * baseRel) / (near.relativeCount + 10)
      const nearAE = adjustedWin(near, baseAE, 12)
      const nearAL = lineupAdjustedWin(near, baseAL, 12)
      features[FEATURE.nearbyExperience] = Math.log1p(near.count)
      features[FEATURE.nearbyWin] = nearWin - baseWin
      features[FEATURE.nearbyCombat] = nearCombat - baseCombat
      features[FEATURE.nearbyScorePerMinute] = nearSpm - baseSpm
      features[FEATURE.nearbyRelativeScore] = nearRel - baseRel
      features[FEATURE.nearbyAboveExpected] = nearAE - baseAE
      features[FEATURE.nearbyAboveLineup] = nearAL - baseAL
      features[FEATURE.hasVehicleHistory] = Number(observed !== undefined)
      features[FEATURE.nearbyRoleExperience] = Math.log1p(nearbyRole.count)
      features[FEATURE.nearbyRoleWin] = (nearbyRole.win + 10 * nearWin) / (nearbyRole.count + 10) - nearWin
      features[FEATURE.nearbyRoleCombat] = (combat(nearbyRole) + 10 * nearCombat) / (nearbyRole.count + 10) - nearCombat
      features[FEATURE.nearbyRoleAboveLineup] = lineupAdjustedWin(nearbyRole, nearAL, 10) - nearAL
      features[FEATURE.crossVehiclePrior] = crossVehiclePrior
      const cappedGap = Math.min(3, features[FEATURE.brGap]!)
      features[FEATURE.brGapAir] = role === 'air' ? cappedGap : 0
      features[FEATURE.brGapGround] = role === 'tank' ? cappedGap : 0
    }
    if (width > SETUP_NEURAL_V9_FEATURE_COUNT) {
      features[FEATURE.crossVehicleWinBridged] = crossVehicleMeta[0]
      features[FEATURE.crossVehicleMetaElo] = crossVehicleMeta[1]
      features[FEATURE.crossVehiclePickShare] = crossVehicleMeta[2]
      features[FEATURE.crossVehicleRelScore] = crossVehicleMeta[3]
      features[FEATURE.crossVehicleCombat] = crossVehicleMeta[4]
      features[FEATURE.crossVehicleAirKills] = crossVehicleMeta[5]
      features[FEATURE.crossVehicleSurvival] = crossVehicleMeta[6]
      const cappedGap = Math.min(3, features[FEATURE.brGap]!)
      const cls = vehicle?.cls
      features[FEATURE.brGapFighter] = cls === 'F' ? cappedGap : 0
      features[FEATURE.brGapHeli] = cls === 'H' ? cappedGap : 0
      features[FEATURE.brGapSpaa] = role === 'spaa' ? cappedGap : 0
      features[FEATURE.brGapLight] = cls === 'L' ? cappedGap : 0
      features[FEATURE.brGapTank] = role === 'tank' && cls !== 'L' ? cappedGap : 0
      // Confirmed armament affects its gap to the cap, while headroom describes the catalog vehicle.
      const vBr = baseBr ?? vehicle?.groundRbBr ?? this.cap
      const vMaxBr = vehicle?.groundRbMaxBr ?? vBr
      features[FEATURE.brHeadroom] = Math.max(0, vMaxBr - vBr)
      features[FEATURE.isPremium] = Number(vehicle?.modificationsIncluded === true)
      features[FEATURE.hasScoutDrone] = Number(vehicle?.scoutDrone === true)
    }
    return { features, baseline: 0.74 * (0.853 * strength + roleScore), supported: observed !== undefined }
  }
}

function combat(sample: Totals): number {
  return sample.kills - 0.6 * sample.deaths + 0.45 * sample.assists
}

export function prepareSetupNeuralSeats(rows: readonly ReplayAtCap[], _stages: readonly Stage[], vehicles: VehicleDict,
  cap: number, psr: number | null, now: number, transfer = false, crossVehiclePriors?: SetupCrossVehicleTable,
  selectionCatalog: VehicleDict = vehicles, crossVehicleMeta?: SetupCrossVehicleMetaTable,
): (role?: SetupRole, vehicleId?: string, effectiveBr?: number) => SetupNeuralSeat {
  const history = new SetupNeuralHistory(cap, now, undefined, !transfer)
  for (const { row, stage } of rows) {
    if (row.won === null || row.endTime >= now || row.endTime <= row.startTime || row.startTime < now - SETUP_NEURAL_HISTORY_SEC) continue
    const first = row.played[0]
    const info = first && vehicles[first]
    const role = first && info ? setupNeuralRole(first, info.cls) : null
    const opening = first && info && role ? { id: first, info, role } : undefined
    const historicalBr = opening ? vehicleBrOf(vehicles, row.startTime, row.gameVersion)(opening.id) : undefined
    history.add(row.startTime, stage?.maxBr, opening, Number(row.won), row.kills, row.deaths, row.assists,
      row.captures ?? 0, row.teamKills ?? 0, Number(row.disconnected === true),
      row.airKills ?? 0, setupScorePerMinute(row.score ?? 0, row.endTime - row.startTime),
      setupRelativeScore(row.score ?? 0, row.teamScore ?? 0), transfer ? undefined : row.opponent, transfer ? 0 : row.openingOutcome,
      historicalBr ?? null)
  }
  // With no assignment, only the player's invariant inputs are used by a player-scoped model.
  return (role = 'tank', vehicleId = '', effectiveBr) => {
    const vehicle = selectionCatalog[vehicleId]
    const selected = vehicle && effectiveBr !== undefined && effectiveBr !== vehicle.groundRbBr
      ? { ...vehicle, groundRbBr: effectiveBr } : vehicle
    const baseBr = vehicle?.groundRbBr
    const neuralRole = role === 'drone' ? 'tank' : role
    const crossPrior = transfer || !vehicleId ? 0 : lookupCrossVehiclePrior(crossVehiclePriors, vehicleId, cap, baseBr)
    const crossMeta = transfer || !vehicleId
      ? ZERO_CROSS_VEHICLE_META
      : lookupCrossVehicleMeta(crossVehicleMeta, vehicleId, neuralRole, cap, baseBr)
    return history.seat(neuralRole, vehicleId, selected, psr, SETUP_NEURAL_FEATURES.length, crossPrior, baseBr ?? null, crossMeta)
  }
}
