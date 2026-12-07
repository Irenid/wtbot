import type { DatabaseSync } from 'node:sqlite'
import { STAGE_SWITCH_DELAY_SEC } from '../clan-season.js'
import { getScoutStages, iteratePlatoonSetupMetaBattles } from '../db/index.js'
import { vehicleIdOfModel } from '../wrpl/player-events.js'
import { plainClanTag } from '../wrpl/render-battle.js'
import type { VehicleDict } from '../wrpl/vehicles.js'
import { vehicleBrOf, vehicleRatingKey, type VehicleBrOf } from '../wrpl/vehicle-ratings.js'
import { PLATOON_SIZE } from './plan.js'
import { SETUP_NEURAL_HISTORY_SEC, setupNeuralRole, setupRelativeScore, type NeuralRole } from './setup-neural-features.js'
import { setupSharedArray } from './setup-neural-workers.js'
import { MAX_SETUP_AIR, setupVehicleRoles } from './setup.js'
import type { Stage } from './strength.js'

const DAY_SEC = 86_400
const WARMUP_SEC = 22 * DAY_SEC
const CLAN_MAJORITY = 5
const ELO_K = 18
const ELO_SCALE = Math.LN10 / 400
const MIN_RATED_GAMES = 5
const LINEUP_HALF_LIFE_SEC = 21 * DAY_SEC
const LINEUP_STEP = 0.04
const LINEUP_LIMIT = 0.4
const LINEUP_CLAN_WEIGHT = 0.65
const PRIOR_INFORMATION = 32
const MIN_MATCHES = 50
const MIN_CLANS = 10
const MIN_DAYS = 2
const CROSS_PRIOR_HALF_LIFE_DAYS = 45
const CROSS_PRIOR_DECAY = Float64Array.from({ length: 367 }, (_, days) => 2 ** (-days / CROSS_PRIOR_HALF_LIFE_DAYS))
const CROSS_PRIOR_GLOBAL_SHRINK = 40
const CROSS_PRIOR_LOCAL_SHRINK = 25
const CROSS_PRIOR_LIMIT = 0.35
const CROSS_PRIOR_BR_WINDOW = 15
export const SETUP_PRIOR_REFRESH_SEC = 15 * 60
export const SETUP_OPPONENT_REFRESH_SEC = 60 * 60
export const setupOpponentSampleAt = (at: number): number => Math.floor(at / SETUP_OPPONENT_REFRESH_SEC) * SETUP_OPPONENT_REFRESH_SEC

/** The sampler only uses games finished and ingested before this UTC quarter hour. */
export function setupPriorSampleAt(startsAt: number, now: number): number | null {
  const sample = Math.floor(now / SETUP_PRIOR_REFRESH_SEC) * SETUP_PRIOR_REFRESH_SEC
  return sample >= startsAt + DAY_SEC ? sample : null
}

export type SetupMetaSlot = readonly [
  team: 1 | 2, clanTag: string, firstVehicle: unknown, accountId: string,
  kills?: number, deaths?: number, assists?: number, airKills?: number, score?: number,
]
type Slot = SetupMetaSlot
type Side = readonly Slot[]
type Sides = readonly [Side, Side]
type Clans = readonly [string, string]
export interface SetupPreviousOpponent {
  expected: number
  strength: number
  lineupExpected?: number
}

interface LineupResult {
  sides: readonly [readonly string[], readonly string[]]
  residual: number
}

interface PendingResult {
  availableAt: number
  clans: Clans
  probability: number
  residual: number
  day: number
  deltas?: Map<string, number>
  lineup?: LineupResult
}

/** Keep only the Elo updates whose results were still unknown at the last start. */
class PendingResults {
  private readonly heap: PendingResult[] = []

  push(result: PendingResult): void {
    let index = this.heap.length
    this.heap.push(result)
    while (index > 0) {
      const parent = (index - 1) >> 1
      const previous = this.heap[parent]!
      if (previous.availableAt <= result.availableAt) break
      this.heap[index] = previous
      index = parent
    }
    this.heap[index] = result
  }

  takeBefore(cutoff: number): PendingResult | undefined {
    const first = this.heap[0]
    if (!first || first.availableAt >= cutoff) return undefined
    const tail = this.heap.pop()!
    if (!this.heap.length) return first
    let parent = 0
    for (let left = 1; left < this.heap.length; left = 2 * parent + 1) {
      const right = left + 1
      const child = right < this.heap.length && this.heap[right]!.availableAt < this.heap[left]!.availableAt
        ? right : left
      if (this.heap[child]!.availableAt >= tail.availableAt) break
      this.heap[parent] = this.heap[child]!
      parent = child
    }
    this.heap[parent] = tail
    return first
  }
}

interface VehicleEvidence {
  residual: number
  information: number
  matches: number
  clans: Set<string>
  days: Set<number>
}

function clanOf(side: Side, cores: Map<string, string>): string | null {
  const counts = new Map<string, number>()
  for (const [, tag] of side) {
    let clan = cores.get(tag)
    if (clan === undefined) {
      clan = plainClanTag(tag)
      cores.set(tag, clan)
    }
    if (!clan) continue
    const count = (counts.get(clan) ?? 0) + 1
    if (count >= CLAN_MAJORITY) return clan
    counts.set(clan, count)
  }
  return null
}

function spawnDeltas(
  sides: Sides, cap: number, vehicles: VehicleDict, brOf: VehicleBrOf,
): Map<string, number> | null {
  const deltas = new Map<string, number>()
  for (const [index, side] of sides.entries()) {
    const direction = index === 0 ? 1 : -1
    let air = 0
    for (const [, , firstVehicle] of side) {
      if (typeof firstVehicle !== 'string') return null
      const id = vehicleIdOfModel(firstVehicle)
      const info = vehicles[id]
      const br = brOf(id)
      if (!info || br === undefined || br > cap || setupVehicleRoles(id, info).length === 0) return null
      if ((info.cls === 'F' || info.cls === 'H') && ++air > MAX_SETUP_AIR) return null
      const key = vehicleRatingKey(id, br)
      deltas.set(key, (deltas.get(key) ?? 0) + direction)
    }
  }
  return deltas
}

function recordEvidence(
  evidence: Map<string, VehicleEvidence>, deltas: ReadonlyMap<string, number>, clans: Clans,
  day: number, probability: number, residual: number,
): void {
  const variance = probability * (1 - probability)
  for (const [vehicle, delta] of deltas) {
    if (delta === 0) continue
    let cell = evidence.get(vehicle)
    if (!cell) {
      cell = { residual: 0, information: 0, matches: 0, clans: new Set(), days: new Set() }
      evidence.set(vehicle, cell)
    }
    cell.residual += delta * residual
    cell.information += delta ** 2 * variance
    cell.matches++
    cell.clans.add(clans[delta > 0 ? 0 : 1])
    cell.days.add(day)
  }
}

function matchSides(roster: readonly Slot[], cores: Map<string, string>): { sides: Sides; clans: Clans } | null {
  if (roster.length !== 2 * PLATOON_SIZE) return null
  const sides: [Slot[], Slot[]] = [[], []]
  for (const slot of roster) sides[slot[0] === 1 ? 0 : 1].push(slot)
  if (sides[0].length !== PLATOON_SIZE || sides[1].length !== PLATOON_SIZE) return null
  const first = clanOf(sides[0], cores)
  const second = clanOf(sides[1], cores)
  return first && second && first !== second ? { sides, clans: [first, second] } : null
}

/** The input is in start order. Both squadron ratings and vehicle effects arrive with the actual result. */
class StageHistory {
  private readonly evidence = new Map<string, VehicleEvidence>()
  private readonly ratings = new Map<string, number>()
  private readonly completed = new Map<string, number>()
  private readonly pending = new PendingResults()
  private readonly lineupRatings = new Map<string, { value: number; at: number }>()

  private lineupRating(account: string, at: number): number {
    const rating = this.lineupRatings.get(account)
    return rating ? rating.value * 2 ** ((rating.at - at) / LINEUP_HALF_LIFE_SEC) : 0
  }

  advance(before: number): void {
    for (let result = this.pending.takeBefore(before); result; result = this.pending.takeBefore(before)) {
      const { clans, day, probability, residual, deltas, lineup, availableAt } = result
      const [first, second] = clans
      const change = ELO_K * residual
      this.ratings.set(first, (this.ratings.get(first) ?? 0) + change)
      this.ratings.set(second, (this.ratings.get(second) ?? 0) - change)
      this.completed.set(first, (this.completed.get(first) ?? 0) + 1)
      this.completed.set(second, (this.completed.get(second) ?? 0) + 1)
      if (deltas) recordEvidence(this.evidence, deltas, clans, day, probability, residual)
      if (!lineup) continue
      for (const [side, accounts] of lineup.sides.entries()) {
        const step = (side === 0 ? 1 : -1) * LINEUP_STEP * lineup.residual
        for (const account of accounts) {
          const value = this.lineupRating(account, availableAt) + step
          this.lineupRatings.set(account, { value: Math.max(-LINEUP_LIMIT, Math.min(LINEUP_LIMIT, value)), at: availableAt })
        }
      }
    }
  }

  observe(startTime: number, availableAt: number, winner: number, clans: Clans, deltas?: Map<string, number> | null,
    accounts?: LineupResult['sides']):
  readonly [SetupPreviousOpponent, SetupPreviousOpponent] | undefined {
    this.advance(startTime)
    const first = this.ratings.get(clans[0]) ?? 0
    const second = this.ratings.get(clans[1]) ?? 0
    const difference = first - second
    const clanLogit = difference * ELO_SCALE
    const probability = 1 / (1 + Math.exp(-clanLogit))
    const residual = Number(winner === 1) - probability
    let lineupExpected: number | undefined
    if (accounts) {
      // The squadron rating still anchors lineups with little player history.
      const sum = (side: readonly string[]) => side.reduce((total, account) => total + this.lineupRating(account, startTime), 0)
      lineupExpected = 1 / (1 + Math.exp(-(LINEUP_CLAN_WEIGHT * clanLogit + sum(accounts[0]) - sum(accounts[1]))))
    }
    const lineup = accounts && lineupExpected !== undefined ? { sides: accounts,
      residual: (Number(winner === 1) - lineupExpected) * 2 ** (-Math.max(0, availableAt - startTime) / LINEUP_HALF_LIFE_SEC) } : undefined
    this.pending.push({ availableAt, clans, probability, residual, day: Math.floor(startTime / DAY_SEC),
      ...(deltas ? { deltas } : {}), ...(lineup ? { lineup } : {}) })
    if (clans.every(clan => (this.completed.get(clan) ?? 0) >= MIN_RATED_GAMES)) {
      const expected = Math.fround(probability)
      const roster = lineupExpected === undefined ? undefined : Math.fround(lineupExpected)
      return [
        { expected, strength: Math.fround(second), ...(roster === undefined ? {} : { lineupExpected: roster }) },
        { expected: Math.fround(1 - expected), strength: Math.fround(first),
          ...(roster === undefined ? {} : { lineupExpected: Math.fround(1 - roster) }) },
      ]
    }
    return undefined
  }

  values(): Record<string, number> {
    return Object.fromEntries([...this.evidence].flatMap(([vehicle, cell]) =>
      cell.matches >= MIN_MATCHES && cell.clans.size >= MIN_CLANS && cell.days.size >= MIN_DAYS
        ? [[vehicle, cell.residual / (cell.information + PRIOR_INFORMATION)]]
        : []))
  }
}

/** Estimate a shrunk opening-vehicle effect after adjusting for pre-battle squadron strength. */
export function readSetupVehiclePrior(
  stageStartsAt: number, cap: number, now: number, vehicles: VehicleDict, database: DatabaseSync,
): Record<string, number> {
  if (now <= stageStartsAt || Math.floor(now / DAY_SEC) === Math.floor(stageStartsAt / DAY_SEC)) return {}
  const clanCores = new Map<string, string>()
  const history = new StageHistory()
  for (const battle of iteratePlatoonSetupMetaBattles(Math.max(0, stageStartsAt - WARMUP_SEC), stageStartsAt, now, database)) {
    const match = matchSides(JSON.parse(battle.roster) as Slot[], clanCores)
    if (match) history.observe(battle.startTime, battle.availableAt, battle.winner, match.clans,
      battle.startTime >= stageStartsAt
        ? spawnDeltas(match.sides, cap, vehicles, vehicleBrOf(vehicles, battle.startTime, battle.gameVersion)) : null)
  }
  history.advance(now + 1)
  return history.values()
}

/** Include the entire Elo warmup of the first stage that intersects the requested history. */
export function setupMatchHistoryFrom(stages: readonly Stage[], earliest: number): number {
  let first = earliest
  for (const stage of stages) {
    if (stage.endsAt + STAGE_SWITCH_DELAY_SEC > earliest) first = Math.min(first, stage.startsAt + STAGE_SWITCH_DELAY_SEC - WARMUP_SEC)
  }
  return Math.max(0, first)
}

export type SetupCrossVehicleEntry = {
  readonly global: readonly [res: number, info: number]
  readonly byCap: Readonly<Record<number, readonly [res: number, info: number]>>
}
export type SetupCrossVehicleTable = Readonly<Record<string, SetupCrossVehicleEntry>>

/**
 * Seven strictly causal, mirror-match-immune cross-stage vehicle meta features:
 * [winPriorBridged, metaEloBias, metaPickShare, popRelScore, popCombat, popAirKills, popSurvival]
 */
export type SetupCrossVehicleMeta = readonly [number, number, number, number, number, number, number]
export const SETUP_CROSS_VEHICLE_META_SIZE = 7
export const ZERO_CROSS_VEHICLE_META: SetupCrossVehicleMeta = [0, 0, 0, 0, 0, 0, 0]

/** Compact decayed accumulators: [w, winRes, winInfo, eloSum, relSum, comSum, airSum, survSum]. */
export type SetupCrossMetaCell = readonly [number, number, number, number, number, number, number, number]

export interface SetupCrossVehicleMetaEntry {
  readonly global: SetupCrossMetaCell
  readonly byCap: Readonly<Record<number, SetupCrossMetaCell>>
}

export interface SetupCrossVehicleMetaTable {
  readonly vehicles: Readonly<Record<string, SetupCrossVehicleMetaEntry>>
  readonly baseIds: Readonly<Record<string, SetupCrossMetaCell>>
  readonly roleGlobal: readonly [SetupCrossMetaCell, SetupCrossMetaCell, SetupCrossMetaCell]
  readonly roleByCap: Readonly<Record<number, readonly [SetupCrossMetaCell, SetupCrossMetaCell, SetupCrossMetaCell]>>
}

const META_ROLE_INDEX: Record<NeuralRole, 0 | 1 | 2> = { tank: 0, air: 1, spaa: 2 }
const EMPTY_META_CELL: SetupCrossMetaCell = [0, 0, 0, 0, 0, 0, 0, 0]

interface DecayedPriorCell {
  res: number
  info: number
  day: number
}

interface DecayedMetaCell {
  w: number
  winRes: number
  winInfo: number
  eloSum: number
  relSum: number
  comSum: number
  airSum: number
  survSum: number
  day: number
}

interface PendingCrossSeat {
  vehKey: string
  vehId: string
  roleIdx: 0 | 1 | 2
  teamElo: number
  relScore: number
  combat: number
  airKills: number
  surv: number
}

interface PendingCrossVehicleResult {
  availableAt: number
  day: number
  weight: number
  capCode: number
  residual: number
  variance: number
  deltas: ReadonlyMap<string, number>
  baseDeltas?: ReadonlyMap<string, number>
  seats?: readonly PendingCrossSeat[]
}

class PendingCrossResults {
  private readonly heap: PendingCrossVehicleResult[] = []

  push(result: PendingCrossVehicleResult): void {
    let index = this.heap.length
    this.heap.push(result)
    while (index > 0) {
      const parent = (index - 1) >> 1
      const previous = this.heap[parent]!
      if (previous.availableAt <= result.availableAt) break
      this.heap[index] = previous
      index = parent
    }
    this.heap[index] = result
  }

  takeBefore(cutoff: number): PendingCrossVehicleResult | undefined {
    const first = this.heap[0]
    if (!first || first.availableAt >= cutoff) return undefined
    const tail = this.heap.pop()!
    if (!this.heap.length) return first
    let parent = 0
    for (let left = 1; left < this.heap.length; left = 2 * parent + 1) {
      const right = left + 1
      const child = right < this.heap.length && this.heap[right]!.availableAt < this.heap[left]!.availableAt ? right : left
      if (this.heap[child]!.availableAt >= tail.availableAt) break
      this.heap[parent] = this.heap[child]!
      parent = child
    }
    this.heap[parent] = tail
    return first
  }
}

const crossDecay = (days: number): number => CROSS_PRIOR_DECAY[Math.min(Math.max(0, days), CROSS_PRIOR_DECAY.length - 1)]!

function decayedCell(cell: DecayedPriorCell | undefined, day: number): readonly [number, number] {
  if (!cell) return [0, 0]
  const factor = crossDecay(day - cell.day)
  return [cell.res * factor, cell.info * factor]
}

function makeMetaCell(day: number): DecayedMetaCell {
  return { w: 0, winRes: 0, winInfo: 0, eloSum: 0, relSum: 0, comSum: 0, airSum: 0, survSum: 0, day }
}

function decayedMetaCell(cell: DecayedMetaCell | undefined, day: number): SetupCrossMetaCell {
  if (!cell) return EMPTY_META_CELL
  const f = crossDecay(day - cell.day)
  return [cell.w * f, cell.winRes * f, cell.winInfo * f, cell.eloSum * f, cell.relSum * f, cell.comSum * f, cell.airSum * f, cell.survSum * f]
}

function decayMetaInPlace(cell: DecayedMetaCell, day: number): void {
  const f = crossDecay(day - cell.day)
  if (f < 1) {
    cell.w *= f
    cell.winRes *= f
    cell.winInfo *= f
    cell.eloSum *= f
    cell.relSum *= f
    cell.comSum *= f
    cell.airSum *= f
    cell.survSum *= f
    cell.day = day
  }
}

function addSeatMeta(cell: DecayedMetaCell, day: number, weight: number, seat: PendingCrossSeat): void {
  decayMetaInPlace(cell, day)
  cell.w += weight
  cell.eloSum += weight * seat.teamElo
  cell.relSum += weight * seat.relScore
  cell.comSum += weight * seat.combat
  cell.airSum += weight * seat.airKills
  cell.survSum += weight * seat.surv
}

function computeCrossVehicleMeta(
  g: SetupCrossMetaCell | undefined,
  b: SetupCrossMetaCell | undefined,
  byCap: Iterable<readonly [number, SetupCrossMetaCell]>,
  roleGlobal: SetupCrossMetaCell,
  roleByCap: Iterable<readonly [number, SetupCrossMetaCell]>,
  cap: number,
): SetupCrossVehicleMeta {
  const capCode = Math.round(cap * 10)
  let rW = 0, rElo = 0, rRel = 0, rCom = 0, rAir = 0, rSurv = 0
  for (const [cCode, rc] of roleByCap) {
    const dc = cCode - capCode
    if (Math.abs(dc) > CROSS_PRIOR_BR_WINDOW) continue
    if (rc[0] < 0.25) continue
    const k = 1 / (1 + (dc / 10) ** 2)
    rW += k * rc[0]
    rElo += k * rc[3]
    rRel += k * rc[4]
    rCom += k * rc[5]
    rAir += k * rc[6]
    rSurv += k * rc[7]
  }
  const rBaseW = rW + 20
  const rgW = roleGlobal[0]
  const rMeanElo = (rElo + 20 * (rgW > 0 ? roleGlobal[3] / rgW : 0)) / rBaseW
  const rMeanRel = (rRel + 20 * (rgW > 0 ? roleGlobal[4] / rgW : 0)) / rBaseW
  const rMeanCom = (rCom + 20 * (rgW > 0 ? roleGlobal[5] / rgW : 0)) / rBaseW
  const rMeanAir = (rAir + 20 * (rgW > 0 ? roleGlobal[6] / rgW : 0)) / rBaseW
  const rMeanSurv = (rSurv + 20 * (rgW > 0 ? roleGlobal[7] / rgW : 0.3)) / rBaseW

  const gCell = g && (g[0] >= 0.5 || g[2] >= 0.5) ? g : undefined
  const bCell = b && (b[0] >= 0.5 || b[2] >= 0.5) ? b : undefined
  if (!gCell && !bCell) return ZERO_CROSS_VEHICLE_META

  let w = 0, winRes = 0, winInfo = 0, eloSum = 0, relSum = 0, comSum = 0, airSum = 0, survSum = 0
  if (gCell) {
    for (const [cCode, cell] of byCap) {
      const dc = cCode - capCode
      if (Math.abs(dc) > CROSS_PRIOR_BR_WINDOW) continue
      if (cell[0] < 0.25 && cell[2] < 0.25) continue
      const k = 1 / (1 + (dc / 10) ** 2)
      w += k * cell[0]
      winRes += k * cell[1]
      winInfo += k * cell[2]
      eloSum += k * cell[3]
      relSum += k * cell[4]
      comSum += k * cell[5]
      airSum += k * cell[6]
      survSum += k * cell[7]
    }
  }
  const bWinEst = bCell ? bCell[1] / (bCell[2] + 60) : 0
  const gWinEst = gCell ? (gCell[1] + 25 * bWinEst) / (gCell[2] + 55) : 0.6 * bWinEst
  const winPriorBridged = CROSS_PRIOR_LIMIT * Math.tanh(((winRes + 25 * gWinEst) / (winInfo + 25)) / CROSS_PRIOR_LIMIT)
  const gW = gCell ? gCell[0] : 0
  const bW = bCell ? bCell[0] : 0
  const gElo = gW > 0 ? gCell![3] / gW : bW > 0 ? bCell![3] / bW : rMeanElo
  const gRel = gW > 0 ? gCell![4] / gW : bW > 0 ? bCell![4] / bW : rMeanRel
  const gCom = gW > 0 ? gCell![5] / gW : bW > 0 ? bCell![5] / bW : rMeanCom
  const gAir = gW > 0 ? gCell![6] / gW : bW > 0 ? bCell![6] / bW : rMeanAir
  const gSurv = gW > 0 ? gCell![7] / gW : bW > 0 ? bCell![7] / bW : rMeanSurv
  return [
    winPriorBridged,
    (eloSum + 15 * gElo + 25 * rMeanElo) / (w + 40) - rMeanElo,
    Math.log((w + 0.5) / (rW + 200)),
    (relSum + 15 * gRel + 25 * rMeanRel) / (w + 40) - rMeanRel,
    (comSum + 15 * gCom + 25 * rMeanCom) / (w + 40) - rMeanCom,
    (airSum + 15 * gAir + 25 * rMeanAir) / (w + 40) - rMeanAir,
    (survSum + 15 * gSurv + 25 * rMeanSurv) / (w + 40) - rMeanSurv,
  ]
}

/** Multi-signal BR-kernel vehicle meta lookup with BR-patch bridging via base vehicle ID. */
export function lookupCrossVehicleMeta(
  table: SetupCrossVehicleMetaTable | undefined, vehicleId: string, role: NeuralRole, cap: number, br?: number,
): SetupCrossVehicleMeta {
  if (!table) return ZERO_CROSS_VEHICLE_META
  const roleIdx = META_ROLE_INDEX[role]
  const key = vehicleRatingKey(vehicleId, br)
  const entry = Object.hasOwn(table.vehicles, key) ? table.vehicles[key] : undefined
  const base = Object.hasOwn(table.baseIds, vehicleId) ? table.baseIds[vehicleId] : undefined
  if (!entry && !base) return ZERO_CROSS_VEHICLE_META
  const capEntries: [number, SetupCrossMetaCell][] = entry
    ? Object.entries(entry.byCap).map(([c, cell]) => [Number(c), cell]) : []
  const roleCaps: [number, SetupCrossMetaCell][] = Object.entries(table.roleByCap)
    .map(([c, cells]) => [Number(c), cells[roleIdx]!])
  return computeCrossVehicleMeta(entry?.global, base, capEntries, table.roleGlobal[roleIdx]!, roleCaps, cap)
}

function accumulateDecayed(map: Map<string, DecayedPriorCell>, key: string, day: number, res: number, info: number): void {
  const existing = map.get(key)
  if (existing) {
    const [oldRes, oldInfo] = decayedCell(existing, day)
    existing.res = res + oldRes
    existing.info = info + oldInfo
    existing.day = day
  } else {
    map.set(key, { res, info, day })
  }
}

/** Smooth BR-kernel vehicle meta effect from lineup-Elo residuals, decayed across stages. */
export function lookupCrossVehiclePrior(table: SetupCrossVehicleTable | undefined, vehicleId: string, cap: number, br?: number): number {
  if (!table) return 0
  const key = vehicleRatingKey(vehicleId, br)
  const entry = Object.hasOwn(table, key) ? table[key] : Object.hasOwn(table, vehicleId) ? table[vehicleId] : undefined
  if (!entry) return 0
  const globalEst = entry.global[0] / (entry.global[1] + CROSS_PRIOR_GLOBAL_SHRINK)
  const capCode = Math.round(cap * 10)
  let nearRes = 0
  let nearInfo = 0
  for (const [rawCap, cell] of Object.entries(entry.byCap)) {
    const dc = Number(rawCap) - capCode
    if (Math.abs(dc) > CROSS_PRIOR_BR_WINDOW) continue
    const kernel = 1 / (1 + (dc / 10) ** 2)
    nearRes += kernel * cell[0]
    nearInfo += kernel * cell[1]
  }
  const estimate = (nearRes + CROSS_PRIOR_LOCAL_SHRINK * globalEst) / (nearInfo + CROSS_PRIOR_LOCAL_SHRINK)
  return Math.max(-CROSS_PRIOR_LIMIT, Math.min(CROSS_PRIOR_LIMIT, estimate))
}

/** Tracks cross-stage lineup-Elo-adjusted vehicle effects strictly by availability time. */
export class CrossStageVehicleHistory {
  private readonly global = new Map<string, DecayedPriorCell>()
  private readonly byCap = new Map<string, Map<number, DecayedPriorCell>>()
  private readonly metaGlobal = new Map<string, DecayedMetaCell>()
  private readonly metaBase = new Map<string, DecayedMetaCell>()
  private readonly metaByCap = new Map<string, Map<number, DecayedMetaCell>>()
  private readonly roleGlobal: [DecayedMetaCell, DecayedMetaCell, DecayedMetaCell] = [makeMetaCell(0), makeMetaCell(0), makeMetaCell(0)]
  private readonly roleByCap = new Map<number, [DecayedMetaCell, DecayedMetaCell, DecayedMetaCell]>()
  private readonly pending = new PendingCrossResults()

  advance(before: number): void {
    for (let result = this.pending.takeBefore(before); result; result = this.pending.takeBefore(before)) {
      const { day, weight, capCode, residual, variance, deltas, baseDeltas, seats } = result
      for (const [vehicle, delta] of deltas) {
        if (delta === 0) continue
        const res = delta * residual
        const info = delta * delta * variance
        accumulateDecayed(this.global, vehicle, day, res, info)
        let capMap = this.byCap.get(vehicle)
        if (!capMap) {
          capMap = new Map()
          this.byCap.set(vehicle, capMap)
        }
        const existing = capMap.get(capCode)
        if (existing) {
          const [oldRes, oldInfo] = decayedCell(existing, day)
          existing.res = res + oldRes
          existing.info = info + oldInfo
          existing.day = day
        } else {
          capMap.set(capCode, { res, info, day })
        }
      }
      if (!seats?.length) continue
      let rCap = this.roleByCap.get(capCode)
      if (!rCap) {
        rCap = [makeMetaCell(day), makeMetaCell(day), makeMetaCell(day)]
        this.roleByCap.set(capCode, rCap)
      }
      for (const seat of seats) {
        addSeatMeta(this.roleGlobal[seat.roleIdx]!, day, weight, seat)
        addSeatMeta(rCap[seat.roleIdx]!, day, weight, seat)
        let g = this.metaGlobal.get(seat.vehKey)
        if (!g) { g = makeMetaCell(day); this.metaGlobal.set(seat.vehKey, g) }
        addSeatMeta(g, day, weight, seat)
        let b = this.metaBase.get(seat.vehId)
        if (!b) { b = makeMetaCell(day); this.metaBase.set(seat.vehId, b) }
        addSeatMeta(b, day, weight, seat)
        let cm = this.metaByCap.get(seat.vehKey)
        if (!cm) { cm = new Map(); this.metaByCap.set(seat.vehKey, cm) }
        let c = cm.get(capCode)
        if (!c) { c = makeMetaCell(day); cm.set(capCode, c) }
        addSeatMeta(c, day, weight, seat)
      }
      for (const [vk, delta] of deltas) {
        if (delta === 0) continue
        const r = delta * residual
        const info = delta * delta * variance
        const g = this.metaGlobal.get(vk)
        if (g) { g.winRes += r; g.winInfo += info }
        const c = this.metaByCap.get(vk)?.get(capCode)
        if (c) { c.winRes += r; c.winInfo += info }
      }
      for (const [vid, delta] of baseDeltas ?? []) {
        if (delta === 0) continue
        const b = this.metaBase.get(vid)
        if (b) { b.winRes += delta * residual; b.winInfo += delta * delta * variance }
      }
    }
  }

  observe(
    startTime: number, availableAt: number, cap: number, winner: 1 | 2, probability: number,
    deltas: ReadonlyMap<string, number>, baseDeltas?: ReadonlyMap<string, number>, seats?: readonly PendingCrossSeat[],
  ): void {
    this.advance(startTime)
    const residual = Number(winner === 1) - probability
    const day = Math.floor(availableAt / DAY_SEC)
    const weight = crossDecay(day - Math.floor(startTime / DAY_SEC))
    this.pending.push({
      availableAt, day, weight, capCode: Math.round(cap * 10),
      residual: weight * residual, variance: weight * probability * (1 - probability), deltas,
      ...(baseDeltas ? { baseDeltas } : {}),
      ...(seats ? { seats } : {}),
    })
  }

  estimate(vehicleId: string, cap: number, at: number): number {
    this.advance(at)
    const gCell = this.global.get(vehicleId)
    if (!gCell) return 0
    const day = Math.floor(at / DAY_SEC)
    const [gRes, gInfo] = decayedCell(gCell, day)
    if (gInfo < 0.5) return 0
    const globalEst = gRes / (gInfo + CROSS_PRIOR_GLOBAL_SHRINK)
    const capCode = Math.round(cap * 10)
    let nearRes = 0
    let nearInfo = 0
    const capMap = this.byCap.get(vehicleId)
    if (capMap) {
      for (const [c, cell] of capMap) {
        const dc = c - capCode
        if (Math.abs(dc) > CROSS_PRIOR_BR_WINDOW) continue
        const [res, info] = decayedCell(cell, day)
        if (info < 0.25) continue
        const kernel = 1 / (1 + (dc / 10) ** 2)
        nearRes += kernel * res
        nearInfo += kernel * info
      }
    }
    const estimate = (nearRes + CROSS_PRIOR_LOCAL_SHRINK * globalEst) / (nearInfo + CROSS_PRIOR_LOCAL_SHRINK)
    return Math.max(-CROSS_PRIOR_LIMIT, Math.min(CROSS_PRIOR_LIMIT, estimate))
  }

  estimateMeta(vehicleId: string, role: NeuralRole, cap: number, at: number, br?: number): SetupCrossVehicleMeta {
    this.advance(at)
    const key = vehicleRatingKey(vehicleId, br)
    const gCell = this.metaGlobal.get(key)
    const bCell = this.metaBase.get(vehicleId)
    if (!gCell && !bCell) return ZERO_CROSS_VEHICLE_META
    const day = Math.floor(at / DAY_SEC)
    const roleIdx = META_ROLE_INDEX[role]
    const g = gCell ? decayedMetaCell(gCell, day) : undefined
    const b = bCell ? decayedMetaCell(bCell, day) : undefined
    const capEntries: [number, SetupCrossMetaCell][] = []
    for (const [cCode, cell] of this.metaByCap.get(key) ?? []) capEntries.push([cCode, decayedMetaCell(cell, day)])
    const roleCaps: [number, SetupCrossMetaCell][] = []
    for (const [cCode, cells] of this.roleByCap) roleCaps.push([cCode, decayedMetaCell(cells[roleIdx], day)])
    return computeCrossVehicleMeta(g, b, capEntries, decayedMetaCell(this.roleGlobal[roleIdx], day), roleCaps, cap)
  }

  snapshot(at: number): SetupCrossVehicleTable {
    this.advance(at)
    const day = Math.floor(at / DAY_SEC)
    const table: Record<string, SetupCrossVehicleEntry> = Object.create(null) as Record<string, SetupCrossVehicleEntry>
    for (const [vehicle, gCell] of this.global) {
      const [gRes, gInfo] = decayedCell(gCell, day)
      if (gInfo < 0.5) continue
      const caps: Record<number, readonly [number, number]> = Object.create(null) as Record<number, readonly [number, number]>
      for (const [capCode, cell] of this.byCap.get(vehicle) ?? []) {
        const [res, info] = decayedCell(cell, day)
        if (info >= 0.25) caps[capCode] = [res, info]
      }
      table[vehicle] = { global: [gRes, gInfo], byCap: caps }
    }
    return table
  }

  snapshotMeta(at: number): SetupCrossVehicleMetaTable | undefined {
    this.advance(at)
    if (!this.metaGlobal.size && !this.metaBase.size) return undefined
    const day = Math.floor(at / DAY_SEC)
    const vehiclesTable: Record<string, SetupCrossVehicleMetaEntry> = Object.create(null) as Record<string, SetupCrossVehicleMetaEntry>
    for (const [vehKey, gCell] of this.metaGlobal) {
      const g = decayedMetaCell(gCell, day)
      if (g[0] < 0.5 && g[2] < 0.5) continue
      const byCap: Record<number, SetupCrossMetaCell> = Object.create(null) as Record<number, SetupCrossMetaCell>
      for (const [capCode, cell] of this.metaByCap.get(vehKey) ?? []) {
        const d = decayedMetaCell(cell, day)
        if (d[0] >= 0.25 || d[2] >= 0.25) byCap[capCode] = d
      }
      vehiclesTable[vehKey] = { global: g, byCap }
    }
    const baseIds: Record<string, SetupCrossMetaCell> = Object.create(null) as Record<string, SetupCrossMetaCell>
    for (const [vehId, bCell] of this.metaBase) {
      const b = decayedMetaCell(bCell, day)
      if (b[0] >= 0.5 || b[2] >= 0.5) baseIds[vehId] = b
    }
    const roleGlobal: [SetupCrossMetaCell, SetupCrossMetaCell, SetupCrossMetaCell] = [
      decayedMetaCell(this.roleGlobal[0], day), decayedMetaCell(this.roleGlobal[1], day), decayedMetaCell(this.roleGlobal[2], day),
    ]
    const roleByCap: Record<number, readonly [SetupCrossMetaCell, SetupCrossMetaCell, SetupCrossMetaCell]> =
      Object.create(null) as Record<number, readonly [SetupCrossMetaCell, SetupCrossMetaCell, SetupCrossMetaCell]>
    for (const [capCode, cells] of this.roleByCap) {
      const tuple: [SetupCrossMetaCell, SetupCrossMetaCell, SetupCrossMetaCell] = [
        decayedMetaCell(cells[0], day), decayedMetaCell(cells[1], day), decayedMetaCell(cells[2], day),
      ]
      if (tuple[0][0] >= 0.25 || tuple[1][0] >= 0.25 || tuple[2][0] >= 0.25) roleByCap[capCode] = tuple
    }
    return { vehicles: vehiclesTable, baseIds, roleGlobal, roleByCap }
  }
}

function spawnMetaSeats(
  sides: Sides, cap: number, vehicles: VehicleDict, brOf: VehicleBrOf, teamElos: readonly [number, number],
): { seats: PendingCrossSeat[]; baseDeltas: Map<string, number> } | undefined {
  if (typeof sides[0][0]?.[4] !== 'number' || typeof sides[0][0]?.[8] !== 'number') return undefined
  const seats: PendingCrossSeat[] = []
  const baseDeltas = new Map<string, number>()
  for (const [index, side] of sides.entries()) {
    const direction = index === 0 ? 1 : -1
    const teamElo = teamElos[index]!
    const teamScore = side.reduce((sum, slot) => sum + (slot[8] ?? 0), 0)
    for (const slot of side) {
      const firstVehicle = slot[2]
      if (typeof firstVehicle !== 'string') return undefined
      const vehId = vehicleIdOfModel(firstVehicle)
      const info = vehicles[vehId]
      const role = info ? setupNeuralRole(vehId, info.cls) : null
      const br = brOf(vehId)
      if (!info || !role || br === undefined || br > cap) return undefined
      const vehKey = vehicleRatingKey(vehId, br)
      baseDeltas.set(vehId, (baseDeltas.get(vehId) ?? 0) + direction)
      const rel = setupRelativeScore(slot[8] ?? 0, teamScore)
      const kills = Math.min(12, slot[4] ?? 0)
      const deaths = Math.min(12, slot[5] ?? 0)
      const assists = Math.min(12, slot[6] ?? 0)
      const airKills = Math.min(12, slot[7] ?? 0)
      seats.push({
        vehKey, vehId, roleIdx: META_ROLE_INDEX[role], teamElo,
        relScore: Number.isFinite(rel) ? rel : 0,
        combat: kills - 0.6 * deaths + 0.45 * assists,
        airKills, surv: deaths === 0 ? 1 : 0,
      })
    }
  }
  return { seats, baseDeltas }
}

/** Replay the same stage warmup and delayed outcomes in training and serving. */
export function setupMatchHistory(stages: readonly Stage[], earliest: number, now: number,
  prior?: { vehicles: VehicleDict; from: number; sampleVehicleEvidence?: boolean },
) {
  const windows = stages.map(stage => ({
    from: stage.startsAt + STAGE_SWITCH_DELAY_SEC, until: stage.endsAt + STAGE_SWITCH_DELAY_SEC, cap: stage.maxBr,
    history: new StageHistory(), sample: 0, values: undefined as Record<string, number> | undefined,
  })).filter(stage => stage.from < now && stage.until > earliest).sort((a, b) => a.from - b.from)
  const cores = new Map<string, string>()
  const crossHistory = prior ? new CrossStageVehicleHistory() : undefined
  const crossSamplingFrom = prior?.sampleVehicleEvidence ? setupOpponentSampleAt(prior.from) : Infinity
  let crossSampleAt = -1
  let crossPriors: SetupCrossVehicleTable | undefined
  let crossMeta: SetupCrossVehicleMetaTable | undefined
  return (startsAt: number, availableAt: number, winner: 1 | 2, slots: readonly Slot[], gameVersion?: string | null, brOf?: VehicleBrOf) => {
    while (windows[0] && startsAt >= windows[0].until) windows.shift()
    const first = windows[0]
    if (!first || startsAt < first.from - WARMUP_SEC) return undefined
    const current = startsAt >= first.from ? first : undefined
    const priorVehicles = prior && current && current.until > prior.from ? prior.vehicles : undefined
    const sample = current && priorVehicles ? setupPriorSampleAt(current.from, startsAt) : null
    if (current && sample !== null && current.sample !== sample) {
      current.history.advance(sample)
      current.values = current.history.values()
      current.sample = sample
    }
    if (crossHistory && current && startsAt >= crossSamplingFrom) {
      const sampleAt = setupOpponentSampleAt(startsAt)
      if (sampleAt !== crossSampleAt) {
        // Capture the hourly view before any decision or result later in that hour advances it.
        crossPriors = crossHistory.snapshot(sampleAt)
        crossMeta = crossHistory.snapshotMeta(sampleAt)
        crossSampleAt = sampleAt
      }
    }
    const match = matchSides(slots, cores)
    let opponents: readonly [SetupPreviousOpponent, SetupPreviousOpponent] | undefined
    if (match) {
      const resolvedBrOf = current && prior ? (brOf ?? vehicleBrOf(prior.vehicles, startsAt, gameVersion)) : undefined
      const deltas = current && prior && resolvedBrOf ? spawnDeltas(match.sides, current.cap, prior.vehicles, resolvedBrOf) : null
      const stageDeltas = priorVehicles ? deltas : null
      const accounts = [match.sides[0].map(slot => slot[3]), match.sides[1].map(slot => slot[3])] as const
      for (const window of windows) {
        if (startsAt < window.from - WARMUP_SEC) break
        const result = window.history.observe(startsAt, availableAt, winner, match.clans, window === current ? stageDeltas : null, accounts)
        if (window === current) opponents = result
      }
      if (current && crossHistory && deltas && prior && resolvedBrOf) {
        const probability = opponents?.[0].lineupExpected ?? opponents?.[0].expected ?? 0.5
        const teamElos: readonly [number, number] = opponents
          ? [opponents[1].strength / 400, opponents[0].strength / 400] : [0, 0]
        const meta = spawnMetaSeats(match.sides, current.cap, prior.vehicles, resolvedBrOf, teamElos)
        crossHistory.observe(startsAt, availableAt, current.cap, winner, probability, deltas, meta?.baseDeltas, meta?.seats)
      }
    }
    return current ? { vehiclePrior: current.values, opponents, crossPriors, crossMeta, crossHistory } : undefined
  }
}

/** Shared immutable history for interactive workers. Match IDs are numeric replay session keys. */
export interface SetupOpponentHistory {
  sessions: BigUint64Array
  expected: Float32Array
  strength: Float32Array
  lineupExpected: Float32Array
  crossVehiclePriors?: SetupCrossVehicleTable
  crossVehicleMeta?: SetupCrossVehicleMetaTable
}

export function readSetupOpponentHistory(now: number, database: DatabaseSync, vehicles?: VehicleDict): SetupOpponentHistory {
  const from = Math.max(0, now - SETUP_NEURAL_HISTORY_SEC)
  const stages = getScoutStages(database)
  const observe = setupMatchHistory(stages, from, now, vehicles ? { vehicles, from } : undefined)
  const samples: { session: bigint; opponents: readonly [SetupPreviousOpponent, SetupPreviousOpponent] }[] = []
  let crossHistory: CrossStageVehicleHistory | undefined
  for (const battle of iteratePlatoonSetupMetaBattles(setupMatchHistoryFrom(stages, from), vehicles ? from : Number.MAX_SAFE_INTEGER, now, database, false, vehicles !== undefined)) {
    const observed = observe(battle.startTime, battle.availableAt, battle.winner, JSON.parse(battle.roster) as Slot[], battle.gameVersion)
    if (observed?.crossHistory) crossHistory = observed.crossHistory
    const opponents = observed?.opponents
    if (battle.startTime >= from && opponents && /^[1-9]\d{0,19}$/.test(battle.sessionId)) {
      const session = BigInt(battle.sessionId)
      if (session <= (1n << 64n) - 1n) samples.push({ session, opponents })
    }
  }
  samples.sort((a, b) => a.session < b.session ? -1 : Number(a.session > b.session))
  const sessions = setupSharedArray(BigUint64Array, samples.length)
  const expected = setupSharedArray(Float32Array, samples.length)
  const strength = setupSharedArray(Float32Array, 2 * samples.length)
  const lineupExpected = setupSharedArray(Float32Array, samples.length)
  for (const [index, sample] of samples.entries()) {
    sessions[index] = sample.session
    expected[index] = sample.opponents[0].expected
    strength[2 * index] = sample.opponents[0].strength
    strength[2 * index + 1] = sample.opponents[1].strength
    lineupExpected[index] = sample.opponents[0].lineupExpected ?? NaN
  }
  const crossVehiclePriors = crossHistory?.snapshot(now + 1)
  const crossVehicleMeta = crossHistory?.snapshotMeta(now + 1)
  return {
    sessions, expected, strength, lineupExpected,
    ...(crossVehiclePriors ? { crossVehiclePriors } : {}),
    ...(crossVehicleMeta ? { crossVehicleMeta } : {}),
  }
}

export function setupPreviousOpponent(history: SetupOpponentHistory, sessionId: string, team: number): SetupPreviousOpponent | undefined {
  if ((team !== 1 && team !== 2) || !/^[1-9]\d{0,19}$/.test(sessionId)) return undefined
  const session = BigInt(sessionId)
  let lo = 0
  let hi = history.sessions.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const value = history.sessions[mid]!
    if (value === session) {
      const lineup = history.lineupExpected[mid]!
      return { expected: team === 1 ? history.expected[mid]! : Math.fround(1 - history.expected[mid]!),
        strength: history.strength[2 * mid + team - 1]!,
        ...(Number.isNaN(lineup) ? {} : { lineupExpected: team === 1 ? lineup : Math.fround(1 - lineup) }) }
    }
    if (value < session) lo = mid + 1
    else hi = mid
  }
  return undefined
}
