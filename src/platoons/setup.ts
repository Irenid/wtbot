import { recommendedStageAt, stageAt, validBattleRating } from '../clan-season.js'
import type { PlatoonSetupAccountEvidence, PlatoonSetupAccountVehicle } from '../db/index.js'
import type { VehicleDict, VehicleInfo } from '../wrpl/vehicles.js'
import { vehicleBrOf, vehicleBrSimilarity, vehicleRatingKey } from '../wrpl/vehicle-ratings.js'
import { PLATOON_SIZE } from './plan.js'
import { playerStrength, STRENGTH, type Stage, type StrengthRow } from './strength.js'
import { prepareSetupNeuralSeats, setupNeuralRole } from './setup-neural-features.js'
import {
  setupNeuralAssignmentAdjustment, setupNeuralPlayerAdjustment, supportsSetupNeuralCap, usesSetupNeuralBrHistory,
  type SetupNeuralModel,
} from './setup-neural-model.js'
import type { SetupCrossVehicleMetaTable, SetupCrossVehicleTable, SetupPreviousOpponent } from './setup-meta.js'
import type { SetupEquipmentSeat } from './setup-equipment-history.js'
import { setupRoleMixKey } from './setup-role-mix.js'

export const SETUP_ROLES = ['air', 'spaa', 'drone', 'tank'] as const
export type SetupRole = typeof SETUP_ROLES[number]
export type SetupCounts = Record<SetupRole, number>
export const MAX_SETUP_LOADOUTS = 32

export interface SetupConfirmedVehicle {
  id: string
  groundRbBr?: number
  scoutUav?: boolean
}

export interface SetupLockedAssignment {
  role: SetupRole
  vehicleId: string
}

export interface SetupCandidate {
  key: number
  nick: string
  wtUserId?: string
  required?: boolean
  /** When present, the player can use only these confirmed options. */
  confirmedVehicles?: readonly SetupConfirmedVehicle[]
  /** Internal match revision, applied before optimizing the flexible seats. */
  locked?: SetupLockedAssignment
}

export interface SetupRequest {
  clan: string
  at?: number
  /** Overrides the scheduled cap for a forecast. */
  br?: number
  candidates: SetupCandidate[]
  setup?: SetupCounts
  /** Internal voice board details. */
  vehicleAlternatives?: true
}

export interface SetupReplay extends StrengthRow {
  endTime: number
  gameVersion?: string
  airKills?: number
  score?: number
  /** Score of all eight human squadron players on this side, when the peer sample covers the battle. */
  teamScore?: number
  /** Replay-based evidence reconstructed at this battle's start. */
  opponent?: SetupPreviousOpponent
  /** Encoded performance of the first tracked vehicle, when the replay covers its opening. */
  openingOutcome?: number
  captures?: number
  teamKills?: number
  disconnected?: boolean
  /** The vehicles actually driven or flown in spawn order. */
  played: readonly string[]
  combat?: ReadonlyMap<string, VehicleCombat>
}

export interface VehicleCombat { kills: number; airKills: number; deaths: number }

export interface SetupPlayer {
  key: number
  accountId: string | null
  required: boolean
  psr: number | null
  rows: readonly SetupReplay[]
  /** Confirmed spawns in the full replay archive. */
  replayVehicleIds?: readonly string[]
  accountVehicles?: readonly PlatoonSetupAccountVehicle[]
  accountRealisticVehicles?: readonly string[]
  accountOtherModeVehicles?: readonly string[]
  accountRespawns?: PlatoonSetupAccountEvidence['respawns']
  confirmedVehicles?: readonly SetupConfirmedVehicle[]
  locked?: SetupLockedAssignment
}

export interface SetupContext {
  cap: number | null
  stages: readonly Stage[]
  players: readonly SetupPlayer[]
  vehicles: VehicleDict
  /** For a past decision, use the BR that was published when the choice was made. */
  selectionCatalog?: VehicleDict
  now: number
  setup?: SetupCounts
  stageStartsAt?: number
  vehiclePrior?: Readonly<Record<string, number>>
  crossVehiclePriors?: SetupCrossVehicleTable
  crossVehicleMeta?: SetupCrossVehicleMetaTable
  neuralModel?: SetupNeuralModel
  contextRoleMix?: readonly number[]
  equipmentFor?: (accounts: readonly string[]) => SetupEquipmentScoring | undefined
  vehicleAlternatives?: true
}

export type SetupEquipmentPairScore = (first: SetupEquipmentSeat, second: SetupEquipmentSeat) => number
export interface SetupEquipmentScoring { pairScore: SetupEquipmentPairScore; maxDelta: number }

export interface SetupVehicleAlternative {
  vehicleId: string
  vehicle: string
  /** Change in the setup score when only this seat's vehicle is replaced. */
  scoreDifference: number
}

export const SETUP_COUNTER_TRIGGERS = ['noEnemyAir', 'noEnemySpaa', 'heavyEnemySpaa', 'heavyEnemyAir'] as const
export type SetupCounterTrigger = typeof SETUP_COUNTER_TRIGGERS[number]

export interface SetupCounterSwapOption {
  key: number
  fromRole: SetupRole
  toRole: SetupRole
  vehicleId: string
  vehicle: string
  /** Estimated score change of switching this seat to the counter-pick vehicle. */
  scoreDifference: number
}

export interface SetupCounterPlan {
  trigger: SetupCounterTrigger
  swaps: SetupCounterSwapOption[]
}

export interface SetupAssignment {
  key: number
  role: SetupRole
  vehicle: string | null
  /** Squadron battles in which the player used this role's type of vehicle. */
  battles: number
  capBattles: number
  /** Evidence for this vehicle from a replay, account statistics or a submitted loadout. */
  evidence: 'played' | 'lineup' | 'account' | 'confirmed' | 'none'
  confirmed?: true
  locked?: true
  vehicleId?: string
  /** Observed first spawns with this particular vehicle at the selected cap. */
  vehicleCapStarts?: number
  /** First spawns at this cap made with a different recorded BR of the vehicle. */
  formerRatingCapStarts?: number
  /** Account vehicle use observed in AB or SB, without RB or squadron use in the available history. */
  otherModeUse?: true
  alternatives?: SetupVehicleAlternative[]
}

export interface SetupRecommendation {
  setup: SetupCounts
  assignments: SetupAssignment[]
  missing: SetupCounts
  /** The best comparable alternative for the same eight. */
  nearTie?: true
  /** 1-2 lowest-cost flex players recommended to hold in reserve for early enemy sightings. */
  reserveKeys?: number[]
  /** Independent counter-swap options before spawning. Only reserved seats can wait for sightings. */
  counterPlans?: SetupCounterPlan[]
}

export interface SetupResponse {
  ok: true
  cap: number | null
  recommendations: SetupRecommendation[]
}

export const MAX_SETUP_AIR = 4
const EMPTY: SetupCounts = { air: 0, spaa: 0, drone: 0, tank: 0 }
export const SETUP_NEAR_TIE_SCORE_GAP = 0.35
// BR differences in tenths, so adjacent decimal ratings compare exactly.
const NEAR_CAP_GAP = 7
const LARGE_CAP_GAP = 17
const MIN_RB_BATTLES = 30
const MAX_ADDITIONAL_STARTERS = 2
const MAX_EQUIPMENT_SEARCH_NODES = 24_000
const MAX_EQUIPMENT_ALTERNATE_NODES = 8_000
const WIDE_EQUIPMENT_SEARCH_NODES = 12_000
const WIDE_EQUIPMENT_ALTERNATE_NODES = 3_000
const WIDE_EQUIPMENT_STARTS = 160
// Empirical counter-pick thresholds (189,740 team-sides, 2026-12):
// gun-SPAA BRs (< 10.7) fight tanks so cutting air vs 2+ SPAA only pays off at SAM BRs (>= 10.7);
// radar/SAM SPAA counter vs 3-4 air starts at BR 7.0.
const COUNTER_SAM_MIN_BR = 10.7
const COUNTER_SPAA_MIN_BR = 7.0
const COUNTER_MAX_BR_GAP = 27
const COUNTER_SWAP_COST_LIMIT: Record<SetupCounterTrigger, number> = {
  noEnemyAir: -0.22,
  noEnemySpaa: -0.20,
  heavyEnemySpaa: -0.22,
  heavyEnemyAir: -0.15,
}
const COUNTER_TRIGGER_PRIORITY: Record<SetupCounterTrigger, number> = {
  noEnemyAir: 3,
  noEnemySpaa: 3,
  heavyEnemySpaa: 2,
  heavyEnemyAir: 2,
}

export function validSetup(setup: SetupCounts): boolean {
  return setup.air <= MAX_SETUP_AIR && SETUP_ROLES.every((role) => Number.isInteger(setup[role]) && setup[role] >= 0)
    && SETUP_ROLES.reduce((total, role) => total + setup[role], 0) === PLATOON_SIZE
}

/** The main vehicle stays a tank when the player is assigned to operate its scout UAV. */
export function setupVehicleRoles(id: string, info: VehicleInfo): readonly SetupRole[] {
  const role = setupNeuralRole(id, info.cls)
  if (info.cls === 'L' && info.scoutDrone && role === 'tank') return ['tank', 'drone']
  return role === null ? [] : [role]
}

function confirmedSetupVehicleBr(loadout: SetupConfirmedVehicle, info: VehicleInfo | undefined): number | undefined {
  if (!info || info.groundRbBr === undefined) return undefined
  const base = info.groundRbBr
  const br = loadout.groundRbBr
  if (br !== undefined && !validBattleRating(br)) return undefined
  // Ground vehicles use the current catalog, even if a saved loadout carries an older rating.
  if (info.cls !== 'F' && info.cls !== 'H') return base
  if (br === undefined) return info.groundRbMaxBr
  return br >= base && br <= (info.groundRbMaxBr ?? Infinity) ? br : undefined
}

export function confirmedSetupVehicleRoles(loadout: SetupConfirmedVehicle, info: VehicleInfo | undefined, cap: number): readonly SetupRole[] {
  const rating = confirmedSetupVehicleBr(loadout, info)
  if (!info || info.groundRbBr === undefined || info.groundRbBr > cap || rating === undefined || rating > cap) return []
  return setupVehicleRoles(loadout.id, info).filter(role => role !== 'drone' || loadout.scoutUav === true)
}

interface UsableVehicle { id: string; name: string; roles: readonly SetupRole[]; br: number; baseBr: number | undefined }
type RecordedVehicleUse = 'replay' | 'realistic' | 'otherMode'
interface Observation {
  weight: number
  cap: number
  capStarts: number
  comparableCapStarts: number
  formerRatingCapStarts: number
  started: boolean
  comparableStarted: boolean
  played: number
  lineup: number
  accountBattles: number
  accountCombat?: PlatoonSetupAccountVehicle
  recordedUse?: RecordedVehicleUse
  combatWeight: number
  kills: number
  deaths: number
}
interface Option { assignment: SetupAssignment; score: number }
type PlayerOptions = Partial<Record<SetupRole, Option[]>>
interface VehicleCandidate {
  unit: UsableVehicle
  value: Observation
  score: number
  contribution: number
  modeled: boolean
  historyFallback: boolean
}
interface VehicleChoice extends VehicleCandidate {
  option: Option
}
export interface ReplayAtCap { row: SetupReplay; stage: Stage | null }

function usableVehicles(vehicles: VehicleDict, cap: number, stageSpawns: ReadonlySet<string>): Map<string, UsableVehicle> {
  const usable = new Map<string, UsableVehicle>()
  for (const [id, info] of Object.entries(vehicles)) {
    if (info.groundRbBr === undefined ? !stageSpawns.has(id) : info.groundRbBr > cap) continue
    const roles = setupVehicleRoles(id, info)
    if (roles.length) usable.set(id, { id, name: info.name || id, roles, br: info.groundRbBr ?? cap, baseBr: info.groundRbBr })
  }
  return usable
}

const emptyObservation = (): Observation => ({
  weight: 0, cap: 0, capStarts: 0, comparableCapStarts: 0, formerRatingCapStarts: 0, started: false, comparableStarted: false,
  played: 0, lineup: 0, accountBattles: 0, combatWeight: 0, kills: 0, deaths: 0,
})

function observations(rows: readonly ReplayAtCap[], catalog: VehicleDict, vehicles: ReadonlyMap<string, UsableVehicle>,
  cap: number, account: SetupPlayer['accountVehicles'],
): { units: Map<string, Observation>; roles: Record<SetupRole, { played: number; atCap: number }> } {
  const units = new Map<string, Observation>()
  const roles = {
    air: { played: 0, atCap: 0 }, spaa: { played: 0, atCap: 0 },
    drone: { played: 0, atCap: 0 }, tank: { played: 0, atCap: 0 },
  }
  const unit = (id: string): Observation => {
    let value = units.get(id)
    if (!value) {
      value = emptyObservation()
      units.set(id, value)
    }
    return value
  }
  for (const [index, item] of rows.entries()) {
    const { row, stage } = item
    const previousCap = stage?.maxBr
    const atCap = previousCap === cap
    const recency = 2 ** (-index / STRENGTH.halfLifeBattles)
    const weight = atCap ? recency : recency * 0.3 / (1 + Math.abs((previousCap ?? cap) - cap))
    const historicalBr = vehicleBrOf(catalog, row.startTime, row.gameVersion)
    const usedRoles = new Set<SetupRole>()
    for (const id of new Set(row.played)) {
      const info = catalog[id]
      if (info) {
        for (const role of setupVehicleRoles(id, info)) usedRoles.add(role)
      }
      const vehicle = vehicles.get(id)
      if (!vehicle) continue
      const value = unit(id)
      const oldBr = historicalBr(id)
      const similarity = vehicleBrSimilarity(oldBr, vehicle.baseBr)
      const missingBr = oldBr === undefined && vehicle.baseBr !== undefined
      // Old starts still establish familiarity. Combat has less predictive value after a BR move.
      const comparableWeight = weight * (missingBr ? 0.5 : similarity)
      value.played++
      value.weight += comparableWeight
      if (row.won !== null && row.played[0] === id) {
        value.started = true
        if (oldBr === vehicle.baseBr) value.comparableStarted = true
      }
      if (atCap) {
        value.cap += comparableWeight
        if (row.played[0] === id) {
          value.capStarts++
          if (similarity < 1) value.formerRatingCapStarts++
          else if (!missingBr) value.comparableCapStarts++
        }
      }
      const combat = row.combat?.get(id)
      if (combat) {
        value.combatWeight += comparableWeight
        value.kills += comparableWeight * Math.min(vehicle.roles.includes('spaa') ? combat.airKills : combat.kills, 5)
        value.deaths += comparableWeight * Math.min(combat.deaths, 3)
      }
      for (const role of vehicle.roles) usedRoles.add(role)
    }
    for (const role of usedRoles) {
      roles[role].played++
      roles[role].atCap += Number(atCap)
    }
    const lineup = row.played.length === 0 && row.vehicle ? [...row.lineup, row.vehicle] : row.lineup
    for (const id of new Set(lineup)) {
      if (vehicles.has(id)) unit(id).lineup += weight
    }
  }
  for (const entry of account ?? []) {
    const vehicle = vehicles.get(entry.vehicleId)
    if (!vehicle || entry.battles <= 0) continue
    const value = unit(entry.vehicleId)
    value.accountBattles = Math.max(value.accountBattles, entry.battles)
    const { flyouts, deaths, airKills, groundKills } = entry
    const hasKills = airKills !== undefined || (!vehicle.roles.includes('spaa') && groundKills !== undefined)
    if (flyouts && deaths !== undefined && hasKills
      && flyouts > (value.accountCombat?.flyouts ?? 0)) value.accountCombat = entry
  }
  return { units, roles }
}

const COMBAT_METRICS = ['kills', 'deaths', 'assists'] as const
const COMBAT_WEIGHT = { kills: 0.152, deaths: -0.122, assists: 0.112 }
const AIR_PRIOR = { kills: 0.897, deaths: 0.700, assists: 0.156 }
const SPAA_PRIOR = { kills: 0.975, deaths: 0.733, assists: 0.138 }
const GROUND_PRIOR = { kills: 0.663, deaths: 0.717, assists: 0.217 }
type Combat = ReturnType<typeof emptyCombat>
const emptyCombat = () => ({ weight: 0, kills: 0, deaths: 0, assists: 0 })
const combatSplit = () => ({ all: emptyCombat(), atCap: emptyCombat() })

function addCombat(sample: Combat, row: SetupReplay, weight: number): void {
  sample.weight += weight
  for (const metric of COMBAT_METRICS) sample[metric] += weight * Math.min(12, row[metric])
}

/** First-spawn role effects, after shrinking them toward the player's overall performance. */
function roleFit(rows: readonly ReplayAtCap[], vehicles: VehicleDict, cap: number): SetupCounts {
  const overall = combatSplit()
  const roles = { air: combatSplit(), spaa: combatSplit(), tank: combatSplit() }
  let decided = 0
  for (const { row, stage } of rows) {
    if (row.won === null) continue
    const weight = 2 ** (-(++decided) / STRENGTH.halfLifeBattles)
    const atCap = stage?.maxBr === cap
    addCombat(overall.all, row, weight)
    if (atCap) addCombat(overall.atCap, row, weight)
    const first = row.played[0]
    const role = first ? setupNeuralRole(first, vehicles[first]?.cls) : null
    if (!role) continue
    addCombat(roles[role].all, row, weight)
    if (atCap) addCombat(roles[role].atCap, row, weight)
  }
  const fit: SetupCounts = { ...EMPTY }
  const { priors, shrinkBattles, capShrinkBattles } = STRENGTH
  for (const role of ['air', 'spaa', 'tank'] as const) {
    const { all, atCap } = roles[role]
    const rolePrior = role === 'air' ? AIR_PRIOR : role === 'spaa' ? SPAA_PRIOR : GROUND_PRIOR
    let value = 0
    for (const metric of COMBAT_METRICS) {
      const overallRate = (overall.all[metric] + shrinkBattles * priors[metric]) / (overall.all.weight + shrinkBattles)
      const atCapRate = (overall.atCap[metric] + capShrinkBattles * overallRate) / (overall.atCap.weight + capShrinkBattles)
      const baseline = atCapRate - priors[metric]
      const roleEffect = (all[metric] - all.weight * rolePrior[metric] + 18 * baseline) / (all.weight + 18)
      const capEffect = (atCap[metric] - atCap.weight * rolePrior[metric] + 12 * roleEffect) / (atCap.weight + 12)
      value += COMBAT_WEIGHT[metric] * (capEffect - baseline)
    }
    const littleAtCap = (role === 'air' || role === 'spaa') && atCap.weight < 2
    fit[role] = value + 0.0167 * Math.log1p(atCap.weight + 0.2 * all.weight) - (littleAtCap ? 0.027 : 0)
  }
  // The first spawn identifies the ground vehicle. Its scout UAV operator is unobserved.
  fit.drone = fit.tank
  return fit
}

/** Replay-backed incumbent score for an observed first-spawn role. */
export function setupHistoryScore(rows: readonly ReplayAtCap[], stages: readonly Stage[], vehicles: VehicleDict,
  cap: number, psr: number | null, role: SetupRole,
): number {
  const strength = 0.853 * playerStrength(rows.map(({ row }) => row), stages, cap, psr).value
  return 0.74 * (strength + roleFit(rows, vehicles, cap)[role])
}

function accountVehicleFit(value: Observation, role: SetupRole): number {
  const combat = value.accountCombat
  if (!combat?.flyouts || combat.deaths === undefined || (role === 'spaa' && combat.airKills === undefined)) return 0
  const kills = (combat.airKills ?? 0) + (role === 'spaa' ? 0 : combat.groundKills ?? 0)
  return Math.max(-0.6, Math.min(1.5, (kills - 0.6 * combat.deaths) / (combat.flyouts + 30)))
}

/** Rank within each evidence tier. Cap distance is most useful when scouting a fallback vehicle. */
function vehicleChoice(value: Observation, vehicle: UsableVehicle, role: SetupRole, cap: number): number {
  const account = Math.log1p(value.accountBattles)
  const brGap = Math.min(3, Math.max(0, cap - vehicle.br - 0.7))
  const rbFit = accountVehicleFit(value, role)
  if (value.played > 0) {
    const replayFit = (value.kills - 0.6 * value.deaths) / (value.combatWeight + 8)
    return 20 + Math.log1p(value.cap * 2 + value.weight) + 0.25 * replayFit + 0.05 * rbFit - 0.08 * brGap
  }
  const lineup = Math.log1p(value.lineup)
  if (value.accountBattles > 0) return 10 + Math.min(4, account / 2) + 0.3 * lineup + 0.4 * rbFit - 0.6 * brGap
  return lineup - 0.4 * brGap
}

function keepBetterVehicle(choices: Map<SetupRole, VehicleChoice>, role: SetupRole, candidate: VehicleChoice): void {
  const current = choices.get(role)
  // Use vehicles from other modes or older records when the role has no stronger evidence.
  if (!current || (Number(current.historyFallback) - Number(candidate.historyFallback)
    || Number(candidate.modeled) - Number(current.modeled)
    || (candidate.modeled ? candidate.option.score - current.option.score : 0)
    || candidate.score - current.score
    || current.unit.id.localeCompare(candidate.unit.id)) > 0) {
    choices.set(role, candidate)
  }
}

/** Public-profile RB respawns support an uncertain role and convey no vehicle availability. */
function profileRoleFit(respawns: SetupPlayer['accountRespawns'], role: SetupRole): number {
  if (!respawns) return 0
  const count = respawns[role === 'drone' ? 'tank' : role]
  const total = respawns.air + respawns.spaa + respawns.tank
  return 0.05 * count / (count + 300) * Math.sqrt(count / (total + 100))
}

/** Validated stage population adjustment in the same logit units as the lineup score. */
export function setupVehicleEffect(prior: SetupContext['vehiclePrior'], id: string, br: number | undefined): number {
  const estimate = (br === undefined ? undefined : prior?.[vehicleRatingKey(id, br)]) ?? prior?.[id] ?? 0
  return Number.isFinite(estimate) ? 0.25 * Math.max(-0.4, Math.min(0.4, estimate)) : 0
}

function playerOptions(player: SetupPlayer, rows: readonly ReplayAtCap[], stages: readonly Stage[],
  vehicles: VehicleDict, selectionCatalog: VehicleDict, usable: ReadonlyMap<string, UsableVehicle>, cap: number, custom: boolean,
  vehiclePrior: SetupContext['vehiclePrior'], crossVehiclePriors: SetupContext['crossVehiclePriors'],
  crossVehicleMeta: SetupContext['crossVehicleMeta'],
  neuralModel: SetupNeuralModel | undefined, now: number, equipment: boolean,
  comparison?: PlayerOptions,
): PlayerOptions {
  const { units, roles } = observations(rows, vehicles, usable, cap, player.accountVehicles)
  const addRecordedUse = (ids: readonly string[] | undefined, recordedUse: RecordedVehicleUse) => {
    for (const id of ids ?? []) {
      if (!usable.has(id)) continue
      const value = units.get(id) ?? emptyObservation()
      value.recordedUse = recordedUse
      units.set(id, value)
    }
  }
  addRecordedUse(player.accountOtherModeVehicles, 'otherMode')
  addRecordedUse(player.accountRealisticVehicles, 'realistic')
  addRecordedUse(player.replayVehicleIds, 'replay')
  const strength = 0.853 * playerStrength(rows.map(({ row }) => row), stages, cap, player.psr).value
  const roleScores = roleFit(rows, vehicles, cap)
  const seatFor = neuralModel
    ? prepareSetupNeuralSeats(rows, stages, vehicles, cap, player.psr, now, !usesSetupNeuralBrHistory(neuralModel), crossVehiclePriors,
      selectionCatalog, crossVehicleMeta)
    : undefined
  const playerOnly = neuralModel?.scope === 'player'
  const decomposed = neuralModel?.scope === 'decomposed'
  const playerAdjustment = neuralModel && seatFor ? setupNeuralPlayerAdjustment(neuralModel, seatFor().features, cap) : 0
  const choices = new Map<SetupRole, VehicleChoice>()
  const nearCap = new Map<SetupRole, VehicleChoice>()
  const confirmed = player.confirmedVehicles && new Map(player.confirmedVehicles.map(loadout => {
    const info = selectionCatalog[loadout.id]
    return [loadout.id, { roles: confirmedSetupVehicleRoles(loadout, info, cap), br: confirmedSetupVehicleBr(loadout, info) }]
  }))
  const equipmentChoices = new Map<SetupRole, VehicleChoice[]>()
  const comparisonChoices = new Map<SetupRole, VehicleChoice[]>()
  for (const [id, loadout] of confirmed ?? []) {
    if (loadout.roles.length && !units.has(id)) units.set(id, emptyObservation())
  }
  const option = (role: SetupRole, choice: VehicleCandidate | undefined): Option => {
    const count = roles[role]
    // Historical use can confirm a vehicle at the same fit as a lineup sighting.
    const evidence = !choice ? 'none' : choice.value.played ? 'played' : choice.value.accountBattles ? 'account'
      : choice.value.lineup || choice.historyFallback ? 'lineup' : 'confirmed'
    const recordedUse = evidence === 'lineup' ? choice?.value.recordedUse : undefined
    const rbCombat = choice && evidence === 'account' ? accountVehicleFit(choice.value, role) : 0
    const accountFit = choice && evidence === 'account'
      ? 0.05 * (choice.value.accountBattles / (choice.value.accountBattles + 30)) + 0.02 * rbCombat
      : 0
    let adjustment: number
    if (evidence === 'played') {
      adjustment = roleScores[role]
    } else if (choice && count.played > 0) {
      // Preserve proven squadron role skill when upgrading to an unplayed near-cap, RB or confirmed vehicle.
      const rbFamiliarity = evidence === 'account'
        ? 0.035 * (choice.value.accountBattles / (choice.value.accountBattles + 60)) + 0.01 * Math.max(-0.5, Math.min(0.5, rbCombat))
        : 0
      const basePenalty = evidence === 'account' ? -0.055 : evidence === 'confirmed' ? -0.05 : -0.075
      adjustment = roleScores[role] + Math.min(-0.01, basePenalty + rbFamiliarity)
    } else {
      adjustment = (evidence === 'account' ? -0.12 : evidence === 'lineup' ? -0.19 : evidence === 'confirmed' ? -0.17 : -0.37)
        + accountFit + profileRoleFit(player.accountRespawns, role)
    }
    // Penalize undertiered vehicles with no demonstrated starts at this cap.
    // Decomposed models handle normal BR gaps directly; keep the safety floor only past LARGE_CAP_GAP.
    const severeGap = choice !== undefined && Math.round(10 * (cap - choice.unit.br)) >= LARGE_CAP_GAP
    const brGapPenalty = choice && choice.value.comparableCapStarts === 0 && (!decomposed || severeGap)
      ? -(role === 'air' ? 0.05 : 0.03) * Math.min(3, Math.max(0, cap - choice.unit.br - 0.7))
      : 0
    return {
      assignment: {
        key: player.key, role, vehicle: choice?.unit.name ?? null, battles: count.played, capBattles: count.atCap,
          evidence: recordedUse === 'replay' ? 'played' : recordedUse ? 'account' : evidence,
        ...(choice ? { vehicleId: choice.unit.id, vehicleCapStarts: choice.value.capStarts } : {}),
        ...(choice?.value.formerRatingCapStarts ? { formerRatingCapStarts: choice.value.formerRatingCapStarts } : {}),
          ...(recordedUse === 'otherMode' ? { otherModeUse: true } : {}),
        ...(confirmed ? { confirmed: true } : {}),
        ...(player.locked ? { locked: true } : {}),
      },
      score: 0.74 * (strength + adjustment) + brGapPenalty + playerAdjustment + (choice?.contribution ?? 0),
    }
  }
  for (const [id, value] of units) {
    const baseVehicle = usable.get(id)
    const loadout = confirmed?.get(id)
    const eligible = confirmed ? loadout?.roles ?? [] : baseVehicle?.roles ?? []
    if (!baseVehicle || !eligible.length || (player.locked && id !== player.locked.vehicleId)) continue
    const vehicle = loadout?.br === undefined || loadout.br === baseVehicle.br ? baseVehicle : { ...baseVehicle, br: loadout.br }
    const historyFallback = !confirmed && value.recordedUse !== undefined && !value.played && !value.lineup && !value.accountBattles
    const close = Math.round(10 * (cap - vehicle.br)) <= NEAR_CAP_GAP
      && (value.played > 0 || value.lineup > 0 || value.accountBattles >= MIN_RB_BATTLES)
    const prior = setupVehicleEffect(vehiclePrior, id, vehicle.baseBr)
    // The replay observes the opening vehicle. Assigning its scout UAV keeps the same ground start.
    // Decomposed v9 models score every eligible vehicle cleanly on top of the invariant player score.
    const seat = !playerOnly && (decomposed || value.started) ? seatFor?.(vehicle.roles[0]!, id, vehicle.br) : undefined
    const neural = neuralModel && seat ? setupNeuralAssignmentAdjustment(neuralModel, seat.features, seat.supported, cap) : 0
    const modeled = decomposed || (neuralModel?.scope === 'assignment' && seat?.supported === true)
    // Match training parity: add the stage prior only when the vehicle has a same-rating prior start.
    const priorSupported = seat ? seat.supported : value.comparableStarted
    const contribution = neural + (priorSupported ? prior : 0)
    for (const role of eligible) {
      if (player.locked && role !== player.locked.role) continue
      const score = vehicleChoice(value, vehicle, role, cap) + prior + neural
      const base: VehicleCandidate = { unit: vehicle, value, score, contribution, modeled, historyFallback }
      const candidate: VehicleChoice = { ...base, option: option(role, base) }
      if (comparison) {
        const list = comparisonChoices.get(role) ?? []
        list.push(candidate)
        comparisonChoices.set(role, list)
      }
      if (confirmed || (equipment && value.started && (close || value.comparableCapStarts > 0))) {
        const options = equipmentChoices.get(role) ?? []
        options.push(candidate)
        equipmentChoices.set(role, options)
      }
      if (!confirmed) {
        keepBetterVehicle(choices, role, candidate)
        if (close) keepBetterVehicle(nearCap, role, candidate)
      }
    }
  }
  const result: PlayerOptions = {}
  for (const role of SETUP_ROLES) {
    const best = choices.get(role)
    if (comparison) {
      comparison[role] = (comparisonChoices.get(role) ?? [])
        .filter(choice => !choice.historyFallback || best?.historyFallback)
        .map(choice => ({ ...choice.option, tie: choice.score }))
        .sort((a, b) => b.score - a.score || b.tie - a.tie || a.assignment.vehicleId!.localeCompare(b.assignment.vehicleId!))
    }
    const candidates = equipmentChoices.get(role)
    const ranked = candidates?.map(choice => ({ ...choice.option, tie: choice.score }))
      .sort((a, b) => b.score - a.score || b.tie - a.tie || a.assignment.vehicleId!.localeCompare(b.assignment.vehicleId!))
    if (confirmed) {
      if (ranked?.length) result[role] = equipment ? ranked : ranked.slice(0, 2)
      continue
    }
    // A demonstrated start at this cap can support a lower-BR specialist vehicle.
    const choice = best && best.value.comparableCapStarts === 0 && Math.round(10 * (cap - best.unit.br)) >= LARGE_CAP_GAP
      ? nearCap.get(role) ?? best : best
    if (!choice && role !== 'tank' && (!custom || role === 'drone')) continue
    const primary = choice ? choice.option : option(role, undefined)
    result[role] = [primary, ...(ranked ?? []).filter(item => item.assignment.vehicleId !== primary.assignment.vehicleId).slice(0, MAX_ADDITIONAL_STARTERS)]
  }
  return result
}

const STATE_BASE = PLATOON_SIZE + 1
const stateKey = (counts: SetupCounts): number =>
  ((counts.air * STATE_BASE + counts.spaa) * STATE_BASE + counts.drone) * STATE_BASE + counts.tank

interface State {
  counts: SetupCounts
  size: number
  next: (number | undefined)[]
}

function setupStates(limits: SetupCounts): State[] {
  const states: State[] = []
  for (let air = 0; air <= limits.air; air++) {
    for (let spaa = 0; spaa <= limits.spaa && air + spaa <= PLATOON_SIZE; spaa++) {
      for (let drone = 0; drone <= limits.drone && air + spaa + drone <= PLATOON_SIZE; drone++) {
        for (let tank = 0; tank <= limits.tank && air + spaa + drone + tank <= PLATOON_SIZE; tank++) {
          states.push({ counts: { air, spaa, drone, tank }, size: air + spaa + drone + tank, next: [] })
        }
      }
    }
  }
  const indices = new Map(states.map((state, index) => [stateKey(state.counts), index]))
  for (const state of states) {
    if (state.size < PLATOON_SIZE) {
      state.next = SETUP_ROLES.map((role) => indices.get(stateKey({ ...state.counts, [role]: state.counts[role] + 1 })))
    }
  }
  return states
}

interface Pick {
  score: number
  required: number
  equipped: number
  last?: SetupAssignment
  previous?: Pick
}

function betterPick(candidate: Pick, current: Pick | undefined): boolean {
  if (!current) return true
  if (candidate.required !== current.required) return candidate.required > current.required
  if (candidate.equipped !== current.equipped) return candidate.equipped > current.equipped
  return candidate.score > current.score + 1e-9
}

interface PlayerChoices {
  key: number
  accountId: string | null
  required: boolean
  locked?: SetupLockedAssignment
  options: PlayerOptions
  comparison?: PlayerOptions
}

/** Locks occupy their exact seats before the solver considers any flexible player. */
function assign(states: readonly State[], players: readonly PlayerChoices[], exclude?: SetupAssignment): (Pick | undefined)[] {
  let at = 0
  let fixed: Pick = { score: 0, required: 0, equipped: 0 }
  for (const player of players) {
    if (!player.locked) continue
    const step = states[at]!.next[SETUP_ROLES.indexOf(player.locked.role)]
    const option = player.options[player.locked.role]?.find(item => item.assignment.vehicleId === player.locked!.vehicleId)
    if (step === undefined || !option) return []
    at = step
    fixed = { score: fixed.score + option.score, required: fixed.required + Number(player.required),
      equipped: fixed.equipped + 1, last: option.assignment, previous: fixed }
  }
  let picks: (Pick | undefined)[] = []
  picks[at] = fixed
  for (const player of players) {
    if (player.locked) continue
    const next = picks.slice()
    const options = SETUP_ROLES.map(role => player.options[role]?.find(({ assignment }) => exclude?.key !== player.key
      || exclude.vehicleId !== assignment.vehicleId))
    for (const [index, state] of states.entries()) {
      const previous = picks[index]
      if (!previous) continue
      for (const [role, option] of options.entries()) {
        const step = state.next[role]
        if (step === undefined || !option) continue
        const candidate: Pick = {
          score: previous.score + option.score, required: previous.required + Number(player.required),
          equipped: previous.equipped + Number(option.assignment.vehicle !== null), last: option.assignment, previous,
        }
        if (betterPick(candidate, next[step])) next[step] = candidate
      }
    }
    picks = next
  }
  return picks
}

function distinctPlayers<T extends { key: number; accountId: string | null; required: boolean }>(players: readonly T[]): T[] {
  const byAccount = new Map<string, T>()
  for (const player of players) {
    const id = player.accountId === null ? `unknown:${player.key}` : player.accountId
    const previous = byAccount.get(id)
    if (!previous || (player.required && !previous.required)) byAccount.set(id, player)
  }
  return [...byAccount.values()]
}

/** A top-squadron starting mix breaks score ties. A drone operator occupies a ground slot. */
function compositionPreference(cap: number, setup: SetupCounts): number {
  const spaa = cap < 7 ? 0 : 1
  return -(MAX_SETUP_AIR - setup.air + Math.abs(setup.spaa - spaa))
}

function planResult(setup: SetupCounts, counts: SetupCounts, pick: Pick): SetupRecommendation {
  const assignments: SetupAssignment[] = []
  for (let node: Pick | undefined = pick; node?.last; node = node.previous) assignments.push(node.last)
  assignments.sort(compareSetupSeats)
  const missing = { air: setup.air - counts.air, spaa: setup.spaa - counts.spaa, drone: setup.drone - counts.drone, tank: setup.tank - counts.tank }
  return { setup, assignments, missing }
}

interface SetupGroup {
  keys: ReadonlySet<number>
  required: ReadonlySet<number>
  equipment?: boolean
}

export interface ScoredSetup {
  response: SetupResponse
  /** Score for a complete eight, in the same units across pools. */
  score: number | null
  /** The selected equipment's affinity in lineup-score units, independent of its comparison anchor. */
  equipment?: { affinity: number; maxDelta: number }
}

const setupAssignmentKey = (result: SetupRecommendation): string =>
  result.assignments.map(({ key, role, vehicleId }) => `${key}:${role}:${vehicleId ?? ''}`).join(',')

const compareSetupSeats = (a: SetupAssignment, b: SetupAssignment): number =>
  SETUP_ROLES.indexOf(a.role) - SETUP_ROLES.indexOf(b.role) || a.key - b.key

const boundedEquipmentDelta = (difference: number, maxDelta: number): number => Math.max(-maxDelta, Math.min(maxDelta, difference))

/** Exact comparison of two locked loadouts for a shared roster. */
export function setupLoadoutGap(first: ScoredSetup, second: ScoredSetup): number | null {
  if (first.score === null || second.score === null) return null
  const extra = first.equipment && second.equipment
    ? boundedEquipmentDelta(first.equipment.affinity - second.equipment.affinity, first.equipment.maxDelta) : 0
  return Math.abs(first.score - second.score + extra)
}

interface EquipmentPlan {
  plan: SetupRecommendation
  base: number
  affinity: number
}

type EquipmentEdge = (first: SetupAssignment, second: SetupAssignment) => number

interface EquipmentOption extends Option {
  id: number
  roleIndex: number
  futureAffinity: number
}

/** Search the same eight under the role limits. All present vehicle options are legal for their seat. */
function searchEquipmentPlans(seed: EquipmentPlan, proposals: Iterable<EquipmentPlan>, players: readonly PlayerChoices[],
  states: readonly State[], edge: EquipmentEdge, roleScore: (setup: SetupCounts) => number,
  anchor: number, maxDelta: number): { best: EquipmentPlan; alternate?: EquipmentPlan } {
  const size = PLATOON_SIZE
  const preferred = new Set(seed.plan.assignments)
  const choices = players.map(player => SETUP_ROLES.flatMap((role, roleIndex) => (player.options[role] ?? [])
    .filter(option => option.assignment.vehicleId)
    .map(option => ({ ...option, id: -1, roleIndex, futureAffinity: 0 } satisfies EquipmentOption)))
    .sort((a, b) => Number(preferred.has(b.assignment)) - Number(preferred.has(a.assignment)) || b.score - a.score))
    .sort((a, b) => a.length - b.length)
  if (choices.every(options => options.length === 1)) return { best: seed }

  const options = choices.flat()
  for (const [id, option] of options.entries()) option.id = id
  const width = options.length
  const wide = width >= 96 && choices.filter(available => available.length >= 8).length >= 4
  const shortlist = [...proposals]
  const edges = new Float64Array(width * width)
  for (let depth = 0; depth < size; depth++) {
    for (const first of choices[depth]!) {
      for (let later = depth + 1; later < size; later++) {
        let upper = -Infinity
        for (const second of choices[later]!) {
          const value = edge(first.assignment, second.assignment)
          edges[first.id * width + second.id] = value
          upper = Math.max(upper, value)
        }
        first.futureAffinity += upper
      }
    }
  }

  // Exact additive suffix scores for the remaining roles, and the largest attainable mix bonus.
  const remainingBase = states.map(state => state.size === size ? roleScore(state.counts) : -Infinity)
  const remainingMix = remainingBase.slice()
  for (let index = states.length - 1; index >= 0; index--) {
    const state = states[index]!
    if (state.size === size) continue
    for (const option of choices[state.size]!) {
      const next = state.next[option.roleIndex]
      if (next === undefined) continue
      remainingBase[index] = Math.max(remainingBase[index]!, option.score + remainingBase[next]!)
      remainingMix[index] = Math.max(remainingMix[index]!, remainingMix[next]!)
    }
  }

  const chosen: EquipmentOption[] = Array(size)
  const prefixEdges = choices.map(() => new Float64Array(width))
  const record = (pick: readonly EquipmentOption[], state: number, base: number, affinity: number): EquipmentPlan => ({
    plan: { ...seed.plan, setup: states[state]!.counts, assignments: pick.map(choice => choice.assignment).sort(compareSetupSeats) },
    base, affinity,
  })

  const fullStates = new Map(states.flatMap((state, index) => state.size === size ? [[stateKey(state.counts), index] as const] : []))
  const roleKeys = SETUP_ROLES.map(role => stateKey({ ...EMPTY, [role]: 1 }))
  const pairAffinity = (a: EquipmentOption, b: EquipmentOption) => edges[Math.min(a.id, b.id) * width + Math.max(a.id, b.id)]!
  const anchorScore = (base: number, affinity: number) => base + boundedEquipmentDelta(affinity - anchor, maxDelta)
  const pickedOptions = (plan: EquipmentPlan): EquipmentOption[] => {
    const assigned = new Set(plan.plan.assignments)
    return choices.map(available => available.find(option => assigned.has(option.assignment))!)
  }
  // Exact one- and two-seat changes give the bounded search a stronger starting point.
  const polish = (initial: EquipmentPlan): EquipmentPlan => {
    let best = initial
    let score = anchorScore(initial.base, initial.affinity)
    const pick = pickedOptions(initial)
    for (let pass = 0; pass < 3; pass++) {
      let improved = false
      for (let first = 0; first < size; first++) {
        for (let second = first + 1; second < size; second++) {
          if (choices[first]!.length === 1 && choices[second]!.length === 1) continue
          const currentFirst = pick[first]!
          const currentSecond = pick[second]!
          const roleKey = stateKey(best.plan.setup) - roleKeys[currentFirst.roleIndex]! - roleKeys[currentSecond.roleIndex]!
          const fixedBase = best.base - roleScore(best.plan.setup) - currentFirst.score - currentSecond.score
          const affinityToOthers = (option: EquipmentOption) => pick.reduce((sum, other, index) =>
            index === first || index === second ? sum : sum + pairAffinity(option, other), 0)
          const fixedAffinity = best.affinity - pairAffinity(currentFirst, currentSecond)
            - affinityToOthers(currentFirst) - affinityToOthers(currentSecond)
          const right = choices[second]!.map(option => ({ option, affinity: affinityToOthers(option) }))
          let move: { a: EquipmentOption; b: EquipmentOption; state: number; base: number; affinity: number } | undefined
          for (const a of choices[first]!) {
            const leftAffinity = affinityToOthers(a)
            for (const { option: b, affinity: rightAffinity } of right) {
              const state = fullStates.get(roleKey + roleKeys[a.roleIndex]! + roleKeys[b.roleIndex]!)
              if (state === undefined) continue
              const base = fixedBase + a.score + b.score + remainingBase[state]!
              const affinity = fixedAffinity + leftAffinity + rightAffinity + pairAffinity(a, b)
              const total = anchorScore(base, affinity)
              if (total <= score + 1e-9) continue
              score = total
              move = { a, b, state, base, affinity }
            }
          }
          if (move) {
            pick[first] = move.a
            pick[second] = move.b
            best = record(pick, move.state, move.base, move.affinity)
            improved = true
          }
        }
      }
      if (!improved) break
    }
    return best
  }

  // Get feasible incumbents from different equipment combinations while keeping every role fixed.
  const seedWideSearch = (initial: EquipmentPlan): EquipmentPlan => {
    const state = fullStates.get(stateKey(initial.plan.setup))!
    const sameRole = pickedOptions(initial).map((current, index) =>
      choices[index]!.filter(option => option.roleIndex === current.roleIndex))
    if (sameRole.every(available => available.length === 1)) return initial
    let best = initial
    let bestScore = anchorScore(initial.base, initial.affinity)
    const ceiling = remainingBase[0]! + maxDelta
    let random = 0x4ea2c701
    for (let start = 0; start < WIDE_EQUIPMENT_STARTS && bestScore < ceiling - 1e-9; start++) {
      const pick = sameRole.map(available => {
        // A fixed generator makes identical requests produce identical recommendations.
        random = (Math.imul(random, 1664525) + 1013904223) >>> 0
        return available[Math.floor(random / 2 ** 32 * available.length)]!
      })
      let base = remainingBase[state]!
      let affinity = 0
      for (const [i, option] of pick.entries()) {
        base += option.score
        for (let j = 0; j < i; j++) affinity += pairAffinity(option, pick[j]!)
      }
      for (let pass = 0; pass < 3; pass++) {
        let changed = false
        for (let i = 0; i < size; i++) {
          const index = (start + i) % size
          const current = pick[index]!
          const available = sameRole[index]!
          if (available.length < 2) continue
          const links = (option: EquipmentOption) => {
            let sum = 0
            for (let j = 0; j < size; j++) if (j !== index) sum += pairAffinity(option, pick[j]!)
            return sum
          }
          const fixedBase = base - current.score
          const fixedAffinity = affinity - links(current)
          let score = anchorScore(base, affinity)
          for (const option of available) {
            if (option === current) continue
            const nextBase = fixedBase + option.score
            const nextAffinity = fixedAffinity + links(option)
            const nextScore = anchorScore(nextBase, nextAffinity)
            if (nextScore <= score + 1e-9) continue
            score = nextScore
            base = nextBase
            affinity = nextAffinity
            pick[index] = option
            changed = true
          }
        }
        if (!changed) break
      }
      const score = anchorScore(base, affinity)
      if (score <= bestScore + 1e-9) continue
      shortlist.push(best)
      best = record(pick, state, base, affinity)
      bestScore = score
    }
    return best
  }

  const search = (reference: number, budget: number, initial?: EquipmentPlan, differentFrom?: EquipmentPlan): EquipmentPlan | undefined => {
    const evaluate = (base: number, affinity: number) => base + boundedEquipmentDelta(affinity - reference, maxDelta)
    const gear = differentFrom && new Map(differentFrom.plan.assignments.map(seat => [seat.key, seat.vehicleId]))
    const minScore = differentFrom ? differentFrom.base - SETUP_NEAR_TIE_SCORE_GAP : -Infinity
    const differentGear = (seat: SetupAssignment) => gear !== undefined && gear.get(seat.key) !== seat.vehicleId
    const comparable = (base: number, affinity: number) => !differentFrom
      || Math.abs(base - differentFrom.base + boundedEquipmentDelta(affinity - reference, maxDelta)) <= SETUP_NEAR_TIE_SCORE_GAP
    let best = initial
    let score = initial ? evaluate(initial.base, initial.affinity) : -Infinity
    let divided = false
    let limited = false
    if (gear) {
      for (const proposal of shortlist) {
        const value = evaluate(proposal.base, proposal.affinity)
        if (value > score + 1e-9 && comparable(proposal.base, proposal.affinity) && proposal.plan.assignments.some(differentGear)) {
          best = proposal
          score = value
        }
      }
      if (!options.some(option => differentGear(option.assignment))) return undefined
    }

    const visit = (depth: number, state: number, base: number, affinity: number, changedGear: boolean) => {
      const prefix = prefixEdges[depth]!
      const branches: { option: EquipmentOption; next: number; affinity: number; upper: number }[] = []
      for (const option of choices[depth]!) {
        const next = states[state]!.next[option.roleIndex]
        if (next === undefined || remainingBase[next] === -Infinity) continue
        if (budget <= 0) {
          limited = true
          break
        }
        budget--
        const nextBase = base + option.score
        const baseUpper = nextBase + remainingBase[next]!
        if (baseUpper + maxDelta <= score + 1e-9) continue
        const affinityNext = affinity + prefix[option.id]!
        const changed = changedGear || differentGear(option.assignment)
        if (depth + 1 === size) {
          const total = evaluate(baseUpper, affinityNext)
          if (total > score + 1e-9 && (!gear || changed) && comparable(baseUpper, affinityNext)) {
            if (!gear && best) shortlist.push(best)
            score = total
            chosen[depth] = option
            best = record(chosen, next, baseUpper, affinityNext)
          }
          continue
        }
        // Each future seat uses one option for every edge to the fixed prefix. Relax only
        // edges between future seats and their shared role limits to keep these bounds optimistic.
        const row = option.id * width
        let affinityUpper = affinityNext
        let combinedUpper = nextBase + affinityNext + remainingMix[next]!
        for (let later = depth + 1; later < size; later++) {
          let bestAffinity = -Infinity
          let bestCombined = -Infinity
          for (const other of choices[later]!) {
            if (states[next]!.next[other.roleIndex] === undefined) continue
            const gain = prefix[other.id]! + edges[row + other.id]! + other.futureAffinity
            bestAffinity = Math.max(bestAffinity, gain)
            bestCombined = Math.max(bestCombined, gain + other.score)
          }
          affinityUpper += bestAffinity
          combinedUpper += bestCombined
        }
        // The lower clamp can raise the joint score to base - maxDelta.
        const upper = Math.min(evaluate(baseUpper, affinityUpper), Math.max(baseUpper - maxDelta, combinedUpper - reference))
        if (upper >= minScore - 1e-9 && upper > score + 1e-9) branches.push({ option, next, affinity: affinityNext, upper })
      }
      branches.sort((a, b) => b.upper - a.upper)
      const split = wide && !divided && branches.length > 1
      if (split) divided = true
      const pathCost = split ? choices.slice(depth + 1).reduce((sum, available) => sum + available.length, 0) : 0
      for (const [index, branch] of branches.entries()) {
        if (branch.upper <= score + 1e-9) break
        if (budget <= 0) {
          limited = true
          break
        }
        const { option, next, affinity: affinityNext } = branch
        chosen[depth] = option
        const row = option.id * width
        const nextPrefix = prefixEdges[depth + 1]!
        for (let id = choices[depth + 1]![0]!.id; id < width; id++) nextPrefix[id] = prefix[id]! + edges[row + id]!
        // Reserve work for siblings, with enough evaluations to reach at least one leaf.
        const held = split ? Math.max(0, budget - Math.max(pathCost, Math.ceil(budget / (branches.length - index)))) : 0
        budget -= held
        visit(depth + 1, next, base + option.score, affinityNext, changedGear || differentGear(option.assignment))
        budget += held
      }
    }

    visit(0, 0, 0, 0, false)
    if (!gear && limited && best) {
      shortlist.push(best)
      return polish(best)
    }
    return best
  }

  const incumbent = polish(seed)
  const diverseSeed = wide ? seedWideSearch(incumbent) : incumbent
  const primarySeed = diverseSeed !== incumbent ? polish(diverseSeed) : incumbent
  const best = search(anchor, wide ? WIDE_EQUIPMENT_SEARCH_NODES : MAX_EQUIPMENT_SEARCH_NODES, primarySeed)!
  const alternate = best.plan.assignments.every(seat => seat.confirmed)
    ? search(best.affinity, wide ? WIDE_EQUIPMENT_ALTERNATE_NODES : MAX_EQUIPMENT_ALTERNATE_NODES, undefined, best) : undefined
  return { best, ...(alternate ? { alternate } : {}) }
}

function withVehicleAlternatives(result: ScoredSetup, players: readonly PlayerChoices[], edge?: EquipmentEdge): ScoredSetup {
  const primary = result.response.recommendations[0]
  if (!primary) return result
  const byKey = new Map(players.map(player => [player.key, player]))
  const maxDelta = edge ? result.equipment!.maxDelta : 0
  primary.assignments = primary.assignments.map(seat => {
    if (!seat.vehicleId || seat.locked) return seat
    const player = byKey.get(seat.key)!
    const selected = player.options[seat.role]!.find(option => option.assignment.vehicleId === seat.vehicleId)!
    const others = edge ? primary.assignments.filter(other => other !== seat) : []
    const selectedAffinity = edge ? others.reduce((sum, other) => sum + edge(seat, other), 0) : 0
    const alternatives: SetupVehicleAlternative[] = []
    for (const { assignment, score } of player.comparison?.[seat.role] ?? []) {
      if (assignment.vehicleId === seat.vehicleId) continue
      const base = score - selected.score
      if (alternatives.length === 2 && base + maxDelta <= alternatives[1]!.scoreDifference) break
      const affinity = edge ? others.reduce((sum, other) => sum + edge(assignment, other), 0) : 0
      alternatives.push({ vehicle: assignment.vehicle!, vehicleId: assignment.vehicleId!,
        scoreDifference: base + boundedEquipmentDelta(affinity - selectedAffinity, maxDelta) })
      alternatives.sort((a, b) => b.scoreDifference - a.scoreDifference)
      if (alternatives.length > 2) alternatives.pop()
    }
    return alternatives.length ? { ...seat, alternatives } : seat
  })
  return result
}

/**
 * Compute actionable reserve ("hold before spawn") and role counter-swap advice for a complete
 * eight-player primary recommendation using already-scored player options.
 */
function withCounterPlans(result: ScoredSetup, players: readonly PlayerChoices[], cap: number,
  selectionCatalog: VehicleDict, edge?: EquipmentEdge): ScoredSetup {
  const primary = result.response.recommendations[0]
  if (!primary || primary.assignments.length !== PLATOON_SIZE) return result
  const byKey = new Map(players.map(player => [player.key, player]))
  const maxDelta = edge ? result.equipment!.maxDelta : 0
  const seatSelected = new Map<number, Option>()
  const seatAffinity = new Map<number, number>()
  for (const seat of primary.assignments) {
    if (!seat.vehicleId) continue
    const player = byKey.get(seat.key)
    const selected = player?.options[seat.role]?.find(option => option.assignment.vehicleId === seat.vehicleId)
    if (!selected) continue
    seatSelected.set(seat.key, selected)
    if (edge) {
      let sum = 0
      for (const other of primary.assignments) if (other !== seat && other.vehicleId) sum += edge(seat, other)
      seatAffinity.set(seat.key, sum)
    }
  }
  const bestSwapFor = (seat: SetupAssignment, toRole: SetupRole, minScoreDiff: number): SetupCounterSwapOption | undefined => {
    if (!seat.vehicleId || seat.locked || toRole === seat.role) return undefined
    const player = byKey.get(seat.key)
    const selected = seatSelected.get(seat.key)
    if (!player || !selected) return undefined
    const selectedAff = seatAffinity.get(seat.key) ?? 0
    let best: SetupCounterSwapOption | undefined
    for (const option of player.comparison?.[toRole] ?? player.options[toRole] ?? []) {
      const { vehicleId, vehicle, otherModeUse, confirmed, vehicleCapStarts } = option.assignment
      if (!vehicleId || !vehicle || otherModeUse) continue
      const br = selectionCatalog[vehicleId]?.groundRbBr
      const brGap = br === undefined ? 0 : Math.round(10 * (cap - br))
      if (!confirmed && br !== undefined && (brGap >= COUNTER_MAX_BR_GAP || (brGap >= LARGE_CAP_GAP && (vehicleCapStarts ?? 0) === 0))) continue
      let affinityDelta = 0
      if (edge) {
        let nextAff = 0
        for (const other of primary.assignments) if (other !== seat && other.vehicleId) nextAff += edge(option.assignment, other)
        affinityDelta = boundedEquipmentDelta(nextAff - selectedAff, maxDelta)
      }
      const scoreDifference = option.score - selected.score + affinityDelta
      if (scoreDifference < minScoreDiff) continue
      if (!best || scoreDifference > best.scoreDifference + 1e-9
        || (Math.abs(scoreDifference - best.scoreDifference) <= 1e-9 && vehicleId.localeCompare(best.vehicleId) < 0)) {
        best = { key: seat.key, fromRole: seat.role, toRole, vehicleId, vehicle, scoreDifference }
      }
    }
    return best
  }

  const counterPlans: SetupCounterPlan[] = []
  const bySwapScore = (a: SetupCounterSwapOption, b: SetupCounterSwapOption) => b.scoreDifference - a.scoreDifference || a.key - b.key
  const equippedSpaa = primary.assignments.filter(seat => seat.role === 'spaa' && seat.vehicleId)

  // Against an all-ground opening, use tanks. The enemy may still have air defense.
  const tankSwaps = equippedSpaa.map(seat => bestSwapFor(seat, 'tank', COUNTER_SWAP_COST_LIMIT.noEnemyAir))
    .filter(swap => swap !== undefined).sort(bySwapScore).slice(0, 2)
  if (tankSwaps.length) counterPlans.push({ trigger: 'noEnemyAir', swaps: tankSwaps })

  // An enemy without SPAA can still field aircraft. Keep one of our SPAA if available.
  if (primary.setup.air < MAX_SETUP_AIR) {
    const limit = Math.min(2, MAX_SETUP_AIR - primary.setup.air)
    let spareSpaa = Math.max(0, equippedSpaa.length - 1)
    const candidates = primary.assignments
      .filter(seat => seat.role === 'tank' || seat.role === 'drone' || (seat.role === 'spaa' && spareSpaa > 0))
      .map(seat => bestSwapFor(seat, 'air', COUNTER_SWAP_COST_LIMIT.noEnemySpaa))
      .filter(swap => swap !== undefined).sort(bySwapScore)
    const swaps: SetupCounterSwapOption[] = []
    for (const swap of candidates) {
      if (swap.fromRole === 'spaa') {
        if (spareSpaa === 0) continue
        spareSpaa--
      }
      swaps.push(swap)
      if (swaps.length === limit) break
    }
    if (swaps.length) counterPlans.push({ trigger: 'noEnemySpaa', swaps })
  }

  // 3. Enemy has 2+ SAM/SPAA at SAM BRs (>= 10.7) -> flex air into tanks (+4.9..+11.3 pp swing).
  if (cap >= COUNTER_SAM_MIN_BR && primary.setup.air >= 1) {
    const swaps = primary.assignments
      .filter(seat => seat.role === 'air')
      .map(seat => bestSwapFor(seat, 'tank', COUNTER_SWAP_COST_LIMIT.heavyEnemySpaa))
      .filter(swap => swap !== undefined).sort(bySwapScore).slice(0, 2)
    if (swaps.length) counterPlans.push({ trigger: 'heavyEnemySpaa', swaps })
  }

  // 4. Enemy has 3-4 air at radar/SAM BRs (>= 7.0) when our setup has 0 SPAA -> bring 1 SPAA.
  if (cap >= COUNTER_SPAA_MIN_BR && equippedSpaa.length === 0) {
    const swaps = primary.assignments
      .filter(seat => seat.role !== 'spaa')
      .map(seat => bestSwapFor(seat, 'spaa', COUNTER_SWAP_COST_LIMIT.heavyEnemyAir))
      .filter(swap => swap !== undefined).sort(bySwapScore).slice(0, 1)
    if (swaps.length) counterPlans.push({ trigger: 'heavyEnemyAir', swaps })
  }

  if (!counterPlans.length) return result
  const flex = new Map<number, { triggers: number; priority: number; primaryHits: number; bestScore: number }>()
  for (const plan of counterPlans) {
    const weight = COUNTER_TRIGGER_PRIORITY[plan.trigger]
    for (const [index, swap] of plan.swaps.entries()) {
      const entry = flex.get(swap.key) ?? { triggers: 0, priority: 0, primaryHits: 0, bestScore: -Infinity }
      entry.triggers++
      entry.priority += weight
      if (index === 0) entry.primaryHits++
      if (swap.scoreDifference > entry.bestScore) entry.bestScore = swap.scoreDifference
      flex.set(swap.key, entry)
    }
  }
  const reserveKeys = [...flex.entries()]
    .sort((a, b) => b[1].triggers - a[1].triggers || b[1].primaryHits - a[1].primaryHits
      || b[1].priority - a[1].priority || b[1].bestScore - a[1].bestScore || a[0] - b[0])
    .slice(0, 2)
    .map(([key]) => key)
  primary.reserveKeys = reserveKeys
  primary.counterPlans = counterPlans
  return result
}

function rankFixedEquipment(result: ScoredSetup, players: readonly PlayerChoices[], { pairScore, maxDelta }: SetupEquipmentScoring,
  solve: (choices: readonly PlayerChoices[]) => ScoredSetup, roleScore: (setup: SetupCounts) => number, states: readonly State[],
  compareVehicles: boolean, selectionCatalog: VehicleDict, cap: number): ScoredSetup {
  const byKey = new Map(players.map(player => [player.key, player]))
  const seats = new Map<SetupAssignment, SetupEquipmentSeat>()
  const seatOf = (assignment: SetupAssignment): SetupEquipmentSeat => {
    const cached = seats.get(assignment)
    if (cached) return cached
    const { key, role, vehicleId } = assignment
    const groundRbBr = selectionCatalog[vehicleId!]?.groundRbBr
    const seat = { accountId: byKey.get(key)!.accountId!, role: role === 'drone' ? 'tank' as const : role, vehicleId: vehicleId!, groundRbBr }
    seats.set(assignment, seat)
    return seat
  }
  const pairs = new Map<SetupAssignment, Map<SetupAssignment, number>>()
  const edge: EquipmentEdge = (first, second) => {
    const [a, b] = first.key < second.key ? [first, second] : [second, first]
    let row = pairs.get(a)
    if (!row) {
      row = new Map()
      pairs.set(a, row)
    }
    const cached = row.get(b)
    if (cached !== undefined) return cached
    const score = pairScore(seatOf(a), seatOf(b))
    row.set(b, score)
    return score
  }
  const candidates = new Map<string, EquipmentPlan>()
  let anchor: number | undefined
  let seed: EquipmentPlan | undefined
  let score = -Infinity
  const add = (plans: readonly SetupRecommendation[]) => {
    for (const plan of plans) {
      if (plan.assignments.length !== PLATOON_SIZE || plan.assignments.some(seat => !seat.vehicleId || !byKey.has(seat.key))) continue
      const key = setupAssignmentKey(plan)
      if (candidates.has(key)) continue
      let affinity = 0
      let base = roleScore(plan.setup)
      for (const [index, seat] of plan.assignments.entries()) {
        base += byKey.get(seat.key)!.options[seat.role]!.find(option => option.assignment.vehicleId === seat.vehicleId)!.score
        for (let prior = 0; prior < index; prior++) affinity += edge(seat, plan.assignments[prior]!)
      }
      anchor ??= affinity
      const candidate = { plan, base, affinity }
      candidates.set(key, candidate)
      const total = base + boundedEquipmentDelta(affinity - anchor, maxDelta)
      if (total > score + 1e-9) {
        score = total
        seed = candidate
      }
    }
  }
  const adjusted = (centre: SetupRecommendation): PlayerChoices[] => players.map(player => {
    const options: PlayerOptions = {}
    for (const role of SETUP_ROLES) {
      const choices = player.options[role]?.filter(option => option.assignment.vehicleId)
      if (!choices?.length) continue
      options[role] = choices.map(option => ({ ...option, score: centre.assignments.reduce((total, other) =>
        total + (other.key === player.key ? 0 : edge(option.assignment, other)), option.score) }))
        .sort((a, b) => b.score - a.score)
    }
    return { ...player, options }
  })

  add(result.response.recommendations)
  // Seed the bounded search with feasible proposals from marginal teammate contributions.
  for (let pass = 0; pass < 3; pass++) {
    const previous = seed
    add(solve(adjusted(seed!.plan)).response.recommendations)
    if (seed === previous) break
  }
  const { best, alternate } = searchEquipmentPlans(seed!, candidates.values(), players, states, edge, roleScore, anchor!, maxDelta)
  const recommendations = [best.plan, ...(alternate ? [{ ...alternate.plan, nearTie: true as const }] : [])]
  const listed = new Set(recommendations.map(setupAssignmentKey))
  recommendations.push(...result.response.recommendations.filter(plan => !listed.has(setupAssignmentKey(plan))))
  const optimized: ScoredSetup = { score: best.base, equipment: { affinity: best.affinity, maxDelta },
    response: { ...result.response, recommendations: recommendations.slice(0, 3) } }
  const withAlts = compareVehicles ? withVehicleAlternatives(optimized, players, edge) : optimized
  return withCounterPlans(withAlts, players, cap, selectionCatalog, edge)
}

/** Build player options once for all of the eligible pools in a voice pass. */
export function prepareSquadronSetups(context: SetupContext): (group?: SetupGroup) => ScoredSetup {
  const { cap, stages, now, setup } = context
  if (cap === null) return () => ({ response: { ok: true, cap, recommendations: [] }, score: null })
  const players = context.players.map((player) => ({
    player,
    rows: player.rows.filter((row) => row.endTime <= now).sort((a, b) => b.startTime - a.startTime)
      .map((row) => ({ row, stage: stageAt(stages, row.startTime) })),
  }))
  const stageStartsAt = context.stageStartsAt ?? recommendedStageAt(stages, now)?.startsAt
  const stageSpawns = new Set<string>()
  for (const { rows } of players) {
    for (const item of rows) {
      if (item.stage?.maxBr === cap && item.stage.startsAt === stageStartsAt) {
        for (const id of item.row.played) stageSpawns.add(id)
      }
    }
  }
  const selectionCatalog = context.selectionCatalog ?? context.vehicles
  const usable = usableVehicles(selectionCatalog, cap, stageSpawns)
  const neuralModel = context.neuralModel && supportsSetupNeuralCap(context.neuralModel, cap) ? context.neuralModel : undefined
  const droneAvailable = [...usable.values()].some((vehicle) => vehicle.roles.includes('drone'))
  const lockedDrones = players.filter(({ player }) => player.locked?.role === 'drone').length
  const limits = setup ?? { air: MAX_SETUP_AIR, spaa: PLATOON_SIZE, drone: Math.max(lockedDrones, Number(droneAvailable)), tank: PLATOON_SIZE }
  const states = setupStates(limits)
  const options: PlayerChoices[] = players.map(({ player, rows }) => {
    const comparison: PlayerOptions | undefined = context.vehicleAlternatives ? {} : undefined
    return {
      key: player.key, accountId: player.accountId, required: player.required,
      ...(player.locked ? { locked: player.locked } : {}),
      ...(comparison ? { comparison } : {}),
      options: playerOptions(player, rows, stages, context.vehicles, selectionCatalog, usable, cap, setup !== undefined, context.vehiclePrior,
        context.crossVehiclePriors, context.crossVehicleMeta, neuralModel, now, context.equipmentFor !== undefined, comparison),
    }
  })
  return group => {
    const eligible = group ? options.filter(({ key }) => group.keys.has(key))
      .map((player) => ({ ...player, required: group.required.has(player.key) })) : options
    const distinct = distinctPlayers(eligible)
    const rank = (of: readonly PlayerChoices[], exclude?: SetupAssignment) =>
      rankSetups(cap, setup, states, assign(states, of, exclude), neuralModel?.roleMix, context.contextRoleMix)
    const result = rank(distinct)
    const best = result.response.recommendations[0]
    if (!best) return result
    const compareVehicles = context.vehicleAlternatives === true && group?.equipment !== false
    if (result.score === null) return compareVehicles ? withVehicleAlternatives(result, distinct) : result
    const keys = new Set(best.assignments.map(({ key }) => key))
    const sameEight = distinct.filter(player => keys.has(player.key))
    if (group?.equipment !== false && context.equipmentFor && best.assignments.every(seat => seat.vehicleId)) {
      const accounts = sameEight.flatMap(player => player.accountId === null ? [] : [player.accountId])
      const score = accounts.length === PLATOON_SIZE ? context.equipmentFor(accounts) : undefined
      if (score) return rankFixedEquipment(result, sameEight, score, rank, counts => {
        const mix = setupRoleMixKey(counts.air, counts.spaa)
        return (neuralModel?.roleMix?.[mix] ?? 0) + (context.contextRoleMix?.[mix] ?? 0)
      }, states, compareVehicles, selectionCatalog, cap)
    }
    if (best.assignments.every(assignment => assignment.confirmed)) {
      // Re-solve with each flexible seat's vehicle excluded to find an equipment change among the same eight.
      const bestScore = result.score
      const other = best.assignments.filter(assignment => !assignment.locked)
        .map(assignment => rank(sameEight, assignment)).filter(fit => fit.score !== null && fit.score >= bestScore - SETUP_NEAR_TIE_SCORE_GAP)
        .sort((a, b) => b.score! - a.score!)[0]?.response.recommendations[0]
      if (other) {
        const key = setupAssignmentKey(other)
        result.response.recommendations = [best, { ...other, nearTie: true as const }, ...result.response.recommendations.slice(1)
          .filter(recommendation => setupAssignmentKey(recommendation) !== key)].slice(0, 3)
      }
    }
    const withAlts = compareVehicles ? withVehicleAlternatives(result, distinct) : result
    return withCounterPlans(withAlts, sameEight, cap, selectionCatalog)
  }
}

function rankSetups(
  cap: number, setup: SetupCounts | undefined, states: State[], picks: (Pick | undefined)[], roleMix?: readonly number[],
  contextRoleMix?: readonly number[],
): ScoredSetup {
  // Every next state has a higher index. Propagate the best available subset once across
  // all role counts, including partial and confirmed teams whose exact target cannot be filled.
  const bestSubset = states.map((_, index) => picks[index] ? index : undefined)
  const compare = (a: number, b: number): number => {
    const first = picks[a]!
    const second = picks[b]!
    return first.required - second.required || states[a]!.size - states[b]!.size
      || first.equipped - second.equipped || first.score - second.score
  }
  for (const [index, state] of states.entries()) {
    const candidate = bestSubset[index]
    if (candidate === undefined) continue
    for (const step of state.next) {
      if (step === undefined) continue
      const previous = bestSubset[step]
      const difference = previous === undefined ? 1 : compare(candidate, previous)
      if (difference > 0 || (difference === 0 && candidate < previous!)) bestSubset[step] = candidate
    }
  }
  const plans = states.flatMap((state, index) => {
    if (state.size !== PLATOON_SIZE) return []
    const bestIndex = bestSubset[index]
    if (bestIndex === undefined) return []
    const pick = picks[bestIndex]!
    const matched = states[bestIndex]!
    // For a full equipped team this bonus is constant within the role-count state.
    const mix = setupRoleMixKey(matched.counts.air, matched.counts.spaa)
    const interaction = pick.equipped === PLATOON_SIZE ? (roleMix?.[mix] ?? 0) + (contextRoleMix?.[mix] ?? 0) : 0
    return [{ result: planResult(state.counts, matched.counts, pick), required: pick.required, size: matched.size,
      equipped: pick.equipped, score: pick.score + interaction, preference: compositionPreference(cap, state.counts) }]
  }).sort((a, b) => b.required - a.required || b.size - a.size || b.equipped - a.equipped
    || b.score - a.score || b.preference - a.preference)
  const recommendations: SetupRecommendation[] = []
  const seen = new Set<string>()
  const best = plans[0]
  if (!best) return { response: { ok: true, cap, recommendations }, score: null }
  const equallyFeasible = plans.filter((plan) => plan.required === best.required && plan.size === best.size
    && plan.equipped === best.equipped)
  const alternatives = setup ? [] : (['spaa', 'drone'] as const).flatMap((role) => {
    if ((role === 'spaa' && cap < 7) || best.result.setup[role] > 0) return []
    const alternative = equallyFeasible.find((plan) => plan.score >= best.score - SETUP_NEAR_TIE_SCORE_GAP
      && plan.result.assignments.some((assignment) => assignment.role === role))
    return alternative ? [alternative] : []
  })
  const ranked = [best, ...alternatives, ...equallyFeasible.slice(1)]
  for (const { result } of ranked) {
    const key = setupAssignmentKey(result)
    if (seen.has(key)) continue
    seen.add(key)
    recommendations.push(result)
    if (recommendations.length === 3) break
  }
  return { response: { ok: true, cap, recommendations }, score: best.size === PLATOON_SIZE ? best.score : null }
}

export function recommendSquadronSetups(context: SetupContext): SetupResponse {
  return prepareSquadronSetups(context)().response
}
