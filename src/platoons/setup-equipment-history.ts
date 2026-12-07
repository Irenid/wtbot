import { PLATOON_SIZE } from './plan.js'
import { vehicleRatingKey } from '../wrpl/vehicle-ratings.js'
import type { NeuralRole } from './setup-neural-features.js'

const DAY = 86_400
const HALF_LIFE_DAYS = 28
const DECAY = Float64Array.from({ length: 367 }, (_, day) => 2 ** (-day / HALF_LIFE_DAYS))
const ROLE_INDEX: Record<NeuralRole, number> = { tank: 0, air: 1, spaa: 2 }
const ROLE_PRIOR = [0.49, 0.39, 0.12]
const ROLE_SHRINKAGE = 8
const VEHICLE_SHRINKAGE = 12
const SYNERGY_SHRINKAGE = 12
const TEAM_PAIR_COUNT = PLATOON_SIZE * (PLATOON_SIZE - 1) / 2
const ACCOUNT_RANGE = 2 ** 18
const VEHICLE_RANGE = 2 ** 16

export interface SetupEquipmentSeat {
  accountId: string | number
  vehicleId: string | number
  groundRbBr?: number | undefined
  role: NeuralRole
}

/** Role use, joint roles and exact vehicle use, first across all caps and then at the selected cap. */
export type SetupEquipmentHabits = readonly [number, number, number, number, number, number]
/** Outcome-adjusted teammate synergy: role-pair and vehicle-pair residuals, overall and at the selected cap. */
export type SetupEquipmentSynergy = readonly [number, number, number, number]

interface Count { mass: number; day: number }
interface OutcomeCount { mass: number; residual: number; day: number }
interface IndexedSeat { account: number | undefined; role: number; vehicle: number | undefined }
interface PreparedSeat extends IndexedSeat { roleUse: number; vehicleUse: number }

function mass(count: Count | undefined, day: number): number {
  if (!count) return 0
  return count.mass * DECAY[Math.min(Math.max(0, day - count.day), DECAY.length - 1)]!
}

function outcomeStats(count: OutcomeCount | undefined, day: number): readonly [number, number] {
  if (!count) return [0, 0]
  const decay = DECAY[Math.min(Math.max(0, day - count.day), DECAY.length - 1)]!
  return [count.mass * decay, count.residual * decay]
}

function increment(map: Map<number, Count>, key: number, day: number, weight: number): void {
  const count = map.get(key)
  if (count) {
    count.mass = weight + mass(count, day)
    count.day = day
  } else map.set(key, { mass: weight, day })
}

function incrementOutcome(map: Map<number, OutcomeCount>, key: number, day: number, weight: number, residual: number): void {
  const count = map.get(key)
  if (count) {
    const [oldMass, oldRes] = outcomeStats(count, day)
    count.mass = weight + oldMass
    count.residual = weight * residual + oldRes
    count.day = day
  } else map.set(key, { mass: weight, residual: weight * residual, day })
}

function intern(keys: Map<string | number, number>, id: string | number, range: number): number {
  const existing = keys.get(id)
  if (existing !== undefined) return existing
  const index = keys.size
  if (index >= range) throw new RangeError('Too many distinct setup equipment history identifiers')
  keys.set(id, index)
  return index
}

const accountPair = (first: number, second: number): number => first * ACCOUNT_RANGE + second
const unitPair = (first: number, second: number, vehicle: number): number => accountPair(first, second) * VEHICLE_RANGE + vehicle

class EquipmentCounts {
  private readonly ownRoles = new Map<number, Count>()
  private readonly ownVehicles = new Map<number, Count>()
  private readonly pairedRoles = new Map<number, Count>()
  private readonly pairedVehicles = new Map<number, Count>()
  private readonly pairedRoleOutcomes = new Map<number, OutcomeCount>()
  private readonly pairedVehicleOutcomes = new Map<number, OutcomeCount>()

  add(day: number, weight: number, seats: readonly IndexedSeat[], outcomeResidual?: number): void {
    const trackOutcome = outcomeResidual !== undefined && Number.isFinite(outcomeResidual)
    for (const [position, own] of seats.entries()) {
      const account = own.account!
      const vehicle = own.vehicle!
      increment(this.ownRoles, 3 * account + own.role, day, weight)
      increment(this.ownVehicles, account * VEHICLE_RANGE + vehicle, day, weight)
      for (let other = position + 1; other < seats.length; other++) {
        const teammate = seats[other]!
        const opposite = teammate.account!
        const [first, second] = account < opposite ? [own, teammate] : [teammate, own]
        const roleKey = 9 * accountPair(first.account!, second.account!) + 3 * first.role + second.role
        increment(this.pairedRoles, roleKey, day, weight)
        const vehKeyA = unitPair(account, opposite, vehicle)
        const vehKeyB = unitPair(opposite, account, teammate.vehicle!)
        increment(this.pairedVehicles, vehKeyA, day, weight)
        increment(this.pairedVehicles, vehKeyB, day, weight)
        if (trackOutcome) {
          incrementOutcome(this.pairedRoleOutcomes, roleKey, day, weight, outcomeResidual)
          incrementOutcome(this.pairedVehicleOutcomes, vehKeyA, day, weight, outcomeResidual)
          incrementOutcome(this.pairedVehicleOutcomes, vehKeyB, day, weight, outcomeResidual)
        }
      }
    }
  }

  synergyEdge(day: number, a: IndexedSeat, b: IndexedSeat): readonly [number, number] {
    if (a.account === undefined || b.account === undefined || a.account === b.account) return [0, 0]
    const [first, second] = a.account < b.account ? [a, b] : [b, a]
    const roleKey = 9 * accountPair(first.account!, second.account!) + 3 * first.role + second.role
    const [rMass, rRes] = outcomeStats(this.pairedRoleOutcomes.get(roleKey), day)
    const roleSynergy = rMass >= 0.05 ? rRes / (rMass + SYNERGY_SHRINKAGE) : 0
    const vehA = a.vehicle === undefined ? [0, 0] as const : outcomeStats(this.pairedVehicleOutcomes.get(unitPair(a.account, b.account, a.vehicle)), day)
    const vehB = b.vehicle === undefined ? [0, 0] as const : outcomeStats(this.pairedVehicleOutcomes.get(unitPair(b.account, a.account, b.vehicle)), day)
    const vehSynergy = (vehA[0] >= 0.05 ? vehA[1] / (vehA[0] + SYNERGY_SHRINKAGE) : 0)
      + (vehB[0] >= 0.05 ? vehB[1] / (vehB[0] + SYNERGY_SHRINKAGE) : 0)
    return [roleSynergy, vehSynergy]
  }

  prepare(day: number, seat: IndexedSeat): PreparedSeat {
    const account = seat.account
    if (account === undefined) return { ...seat, roleUse: ROLE_PRIOR[seat.role]!, vehicleUse: 0.1 / 6 }
    const roleCounts = ROLE_PRIOR.map((_, role) => mass(this.ownRoles.get(3 * account + role), day))
    const total = roleCounts[0]! + roleCounts[1]! + roleCounts[2]!
    const vehicle = seat.vehicle === undefined ? 0 : mass(this.ownVehicles.get(account * VEHICLE_RANGE + seat.vehicle), day)
    return { ...seat, roleUse: (roleCounts[seat.role]! + 6 * ROLE_PRIOR[seat.role]!) / (total + 6), vehicleUse: (vehicle + 0.1) / (total + 6) }
  }

  pairMatches(day: number, a: number, b: number): number {
    const start = 9 * accountPair(Math.min(a, b), Math.max(a, b))
    let matches = 0
    for (let cell = 0; cell < 9; cell++) matches += mass(this.pairedRoles.get(start + cell), day)
    return matches
  }

  edge(day: number, a: PreparedSeat, b: PreparedSeat): readonly [number, number, number] {
    if (a.account === undefined || b.account === undefined || a.account === b.account) return [0, 0, 0]
    const [first, second] = a.account < b.account ? [a, b] : [b, a]
    const pair = 9 * accountPair(first.account!, second.account!)
    let total = 0
    let firstRole = 0
    let secondRole = 0
    let jointRole = 0
    for (let cell = 0; cell < 9; cell++) {
      const observed = mass(this.pairedRoles.get(pair + cell), day)
      total += observed
      const matchesFirst = Math.floor(cell / 3) === first.role
      const matchesSecond = cell % 3 === second.role
      if (matchesFirst) firstRole += observed
      if (matchesSecond) secondRole += observed
      if (matchesFirst && matchesSecond) jointRole = observed
    }
    if (total < 0.05) return [0, 0, 0]

    const firstUse = (firstRole + ROLE_SHRINKAGE * first.roleUse) / (total + ROLE_SHRINKAGE)
    const secondUse = (secondRole + ROLE_SHRINKAGE * second.roleUse) / (total + ROLE_SHRINKAGE)
    const independentPair = firstUse * secondUse
    const observedPair = (jointRole + ROLE_SHRINKAGE * independentPair) / (total + ROLE_SHRINKAGE)
    const vehicleUse = (seat: PreparedSeat, teammate: PreparedSeat): number => {
      const observed = seat.vehicle === undefined ? 0 : mass(this.pairedVehicles.get(unitPair(seat.account!, teammate.account!, seat.vehicle)), day)
      return (observed + VEHICLE_SHRINKAGE * seat.vehicleUse) / (total + VEHICLE_SHRINKAGE)
    }
    return [Math.log(firstUse / first.roleUse) + Math.log(secondUse / second.roleUse),
      Math.log(observedPair / independentPair), Math.log(vehicleUse(a, b) / a.vehicleUse) + Math.log(vehicleUse(b, a) / b.vehicleUse)]
  }
}

/** Settled squadron openings, indexed by available time. A caller may retain only the relevant accounts of a complete side. */
export class SetupEquipmentHistory {
  private readonly accounts = new Map<string | number, number>()
  private readonly vehicles = new Map<string, number>()
  private readonly all = new EquipmentCounts()
  private readonly caps = new Map<number, EquipmentCounts>()
  private latest = -Infinity

  add(availableAt: number, cap: number, seats: readonly SetupEquipmentSeat[], outcomeResidual?: number, startsAt = availableAt): void {
    if (!Number.isSafeInteger(availableAt) || availableAt < this.latest || !Number.isFinite(cap) || cap <= 0) {
      throw new RangeError('Setup equipment history requires ordered availability and a scheduled BR')
    }
    if (!Number.isSafeInteger(startsAt) || startsAt > availableAt) throw new RangeError('Setup equipment evidence begins at the battle start')
    if (!seats.length || seats.length > PLATOON_SIZE || new Set(seats.map(seat => seat.accountId)).size !== seats.length) return
    this.latest = availableAt
    const key = Math.round(10 * cap)
    let atCap = this.caps.get(key)
    if (!atCap) { atCap = new EquipmentCounts(); this.caps.set(key, atCap) }
    const indexed = seats.map(seat => ({ account: intern(this.accounts, seat.accountId, ACCOUNT_RANGE),
      role: ROLE_INDEX[seat.role], vehicle: intern(this.vehicles, vehicleRatingKey(seat.vehicleId, seat.groundRbBr), VEHICLE_RANGE) }))
    const day = Math.floor(availableAt / DAY)
    const weight = DECAY[Math.min(day - Math.floor(startsAt / DAY), DECAY.length - 1)]!
    this.all.add(day, weight, indexed, outcomeResidual)
    atCap.add(day, weight, indexed, outcomeResidual)
  }

  /** Decayed mean starts by a pair from this roster at the requested BR. */
  capMatches(at: number, cap: number, accounts: readonly (number | string)[]): number {
    if (!Number.isSafeInteger(at) || at <= this.latest) throw new RangeError('Use only equipment history available before the decision')
    const atCap = this.caps.get(Math.round(10 * cap))
    if (!atCap) return 0
    const day = Math.floor(at / DAY)
    const known = [...new Set(accounts)].flatMap(account => {
      const index = this.accounts.get(account)
      return index === undefined ? [] : [index]
    })
    let total = 0
    for (let first = 0; first < known.length; first++) {
      for (let second = first + 1; second < known.length; second++) total += atCap.pairMatches(day, known[first]!, known[second]!)
    }
    return total / TEAM_PAIR_COUNT
  }

  private prepare(at: number, cap: number): (a: SetupEquipmentSeat, b: SetupEquipmentSeat) => SetupEquipmentHabits {
    if (!Number.isSafeInteger(at) || at <= this.latest) throw new RangeError('Use only equipment history available before the decision')
    const day = Math.floor(at / DAY)
    const atCap = this.caps.get(Math.round(10 * cap))
    const cached = new Map<SetupEquipmentSeat, readonly [PreparedSeat, PreparedSeat | undefined]>()
    const seatFor = (seat: SetupEquipmentSeat): readonly [PreparedSeat, PreparedSeat | undefined] => {
      const existing = cached.get(seat)
      if (existing) return existing
      const indexed = { account: this.accounts.get(seat.accountId), role: ROLE_INDEX[seat.role],
        vehicle: this.vehicles.get(vehicleRatingKey(seat.vehicleId, seat.groundRbBr)) }
      const prepared = [this.all.prepare(day, indexed), atCap?.prepare(day, indexed)] as const
      cached.set(seat, prepared)
      return prepared
    }
    return (a, b) => {
      const [overallA, capA] = seatFor(a)
      const [overallB, capB] = seatFor(b)
      const overall = this.all.edge(day, overallA, overallB)
      const local = atCap && capA && capB ? atCap.edge(day, capA, capB) : [0, 0, 0] as const
      return [...overall, ...local]
    }
  }

  features(at: number, cap: number, seats: readonly SetupEquipmentSeat[]): SetupEquipmentHabits {
    const edge = this.prepare(at, cap)
    const totals: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0]
    for (const [position, own] of seats.entries()) {
      for (let other = position + 1; other < seats.length; other++) {
        const values = edge(own, seats[other]!)
        for (let i = 0; i < totals.length; i++) totals[i] = totals[i]! + values[i]! / TEAM_PAIR_COUNT
      }
    }
    return totals
  }

  synergyFeatures(at: number, cap: number, seats: readonly SetupEquipmentSeat[]): SetupEquipmentSynergy {
    if (!Number.isSafeInteger(at) || at <= this.latest) throw new RangeError('Use only equipment history available before the decision')
    const day = Math.floor(at / DAY)
    const atCap = this.caps.get(Math.round(10 * cap))
    const indexed = seats.map(seat => ({
      account: this.accounts.get(seat.accountId), role: ROLE_INDEX[seat.role],
      vehicle: this.vehicles.get(vehicleRatingKey(seat.vehicleId, seat.groundRbBr)),
    }))
    const totals: [number, number, number, number] = [0, 0, 0, 0]
    for (let i = 0; i < indexed.length; i++) {
      const a = indexed[i]!
      for (let j = i + 1; j < indexed.length; j++) {
        const b = indexed[j]!
        const overall = this.all.synergyEdge(day, a, b)
        totals[0] += overall[0] / TEAM_PAIR_COUNT
        totals[1] += overall[1] / TEAM_PAIR_COUNT
        if (atCap) {
          const local = atCap.synergyEdge(day, a, b)
          totals[2] += local[0] / TEAM_PAIR_COUNT
          totals[3] += local[1] / TEAM_PAIR_COUNT
        }
      }
    }
    return totals
  }

  /** Each edge is one 28th of the team correction. Prepare and use the scorer before adding more history. */
  pairScorer(
    at: number, cap: number, weights: SetupEquipmentHabits, synergyWeights?: SetupEquipmentSynergy,
  ): (a: SetupEquipmentSeat, b: SetupEquipmentSeat) => number {
    const edge = this.prepare(at, cap)
    if (!synergyWeights || synergyWeights.every(w => w === 0)) {
      return (a, b) => setupEquipmentHabitScore(edge(a, b), weights) / TEAM_PAIR_COUNT
    }
    const day = Math.floor(at / DAY)
    const atCap = this.caps.get(Math.round(10 * cap))
    const indexed = new Map<SetupEquipmentSeat, IndexedSeat>()
    const idxOf = (seat: SetupEquipmentSeat): IndexedSeat => {
      let entry = indexed.get(seat)
      if (!entry) {
        entry = { account: this.accounts.get(seat.accountId), role: ROLE_INDEX[seat.role],
          vehicle: this.vehicles.get(vehicleRatingKey(seat.vehicleId, seat.groundRbBr)) }
        indexed.set(seat, entry)
      }
      return entry
    }
    return (a, b) => {
      let score = setupEquipmentHabitScore(edge(a, b), weights)
      const ia = idxOf(a)
      const ib = idxOf(b)
      const overall = this.all.synergyEdge(day, ia, ib)
      score += overall[0] * synergyWeights[0]! + overall[1] * synergyWeights[1]!
      if (atCap) {
        const local = atCap.synergyEdge(day, ia, ib)
        score += local[0] * synergyWeights[2]! + local[1] * synergyWeights[3]!
      }
      return score / TEAM_PAIR_COUNT
    }
  }
}

export function setupEquipmentHabitScore(features: SetupEquipmentHabits, weights: SetupEquipmentHabits): number {
  return features.reduce((score, value, index) => score + value * weights[index]!, 0)
}

export function setupEquipmentSynergyScore(features: SetupEquipmentSynergy, weights: SetupEquipmentSynergy): number {
  return features.reduce((score, value, index) => score + value * weights[index]!, 0)
}
