import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { stageAt } from '../clan-season.js'
import { getClanSeasonContext, getScoutStages, getSiteClanDictionary, iteratePlatoonNeuralBattles, iteratePlatoonNeuralRatings,
  platoonNeuralExampleBounds } from '../db/index.js'
import { plainClanTag } from '../wrpl/render-battle.js'
import type { VehicleDict } from '../wrpl/vehicles.js'
import { PLATOON_SIZE } from './plan.js'
import {
  lookupCrossVehicleMeta, lookupCrossVehiclePrior, SETUP_CROSS_VEHICLE_META_SIZE, setupMatchHistory,
  setupMatchHistoryFrom, type SetupCrossVehicleMetaTable, type SetupCrossVehicleTable,
} from './setup-meta.js'
import { SETUP_PAIR_SESSION_SEC, SetupAssignmentPairMatcher, teamWon } from './setup-neural-pairs.js'
import { MAX_SETUP_AIR, setupVehicleEffect } from './setup.js'
import {
  GAME_VERSION, hasVehicleRatingVersion, readVehicleRatingArchive, vehicleRatingKey, vehicleRatingOf,
  type VehicleRating, type VehicleRatingOf,
} from '../wrpl/vehicle-ratings.js'
import {
  SETUP_NEURAL_FEATURES, SETUP_NEURAL_HISTORY_SEC, SETUP_NEURAL_V5_FEATURE_COUNT, setupNeuralRole, type SetupNeuralVehicle,
} from './setup-neural-features.js'
import {
  copyFirstAssignments, SetupTrainingHistories, setupTrainingSeats, writeSetupTrainingFeatures, type SetupOpeningReplay,
  type SetupTrainingFeatures, type SetupTrainingSeats, type SetupTrainingSlot as Slot,
} from './setup-neural-seats.js'
import { setupSharedArray } from './setup-neural-workers.js'
import { setupRoleMixKey } from './setup-role-mix.js'

const LABEL_AGE_SEC = 35 * 86_400
export const SETUP_NEURAL_LOOKBACK_SEC = LABEL_AGE_SEC + SETUP_NEURAL_HISTORY_SEC
const MAX_EXAMPLES = 80_000
const SLOTS = 2 * PLATOON_SIZE
// Count against the same width for comparable backtests. The current tensor uses up to about 920 MiB.
const SEAT_BYTES = SETUP_NEURAL_V5_FEATURE_COUNT * Float32Array.BYTES_PER_ELEMENT + 1
const HEADER_BYTES = SLOTS * SEAT_BYTES + 45
const MIB = 1024 * 1024
const FULL_HISTORY_HEADERS = Math.floor(640 * MIB / HEADER_BYTES)
const TENSOR_BYTES = 768 * MIB
const POPULATION_TENSOR_BYTES = 1_024 * MIB

type VehicleRatings = ReadonlyMap<string, ReadonlyMap<string, VehicleRating>>

/** The training CLI accepts Ground RB ratings keyed by exact replay client version. */
export async function readSetupVehicleRatings(file: string): Promise<VehicleRatings> {
  const archive = await readVehicleRatingArchive(file)
  const versions = new Map(Object.entries(archive).map(([version, catalog]) => [
    version, new Map(Object.entries(catalog)),
  ]))
  if (!versions.size) throw new Error('No Ground RB catalogs supplied')
  return versions
}

export function setupNeuralArchiveFrom(now: number, fullHistory = false): number {
  return fullHistory ? 0 : Math.max(0, now - SETUP_NEURAL_LOOKBACK_SEC)
}

export interface SetupNeuralFrozenPairs {
  /** Two raw team indices per comparison, earlier appearance first. */
  teams: Uint32Array
  /** Both recorded assignments reconstructed before the first appearance, eight seats per team. */
  features: Float32Array
  support: Uint8Array
  /** Own opening score less that actual opponent's score, both frozen at the first decision. */
  baseline: Float32Array
}

interface SetupNeuralCoverage {
  fullHistory: boolean
  headerLimit: number
  consideredHeaders: number
  earliestCandidateAt: number | null
  truncated: boolean
  frozenPairsDropped: number
  versionedMatches: number
  excluded: Record<'outsideStage' | 'invalidRoster' | 'invalidAssignment', number>
  /** Rejected assignments whose exact replay patch has no verified BR catalog. */
  missingRatingVersions: Record<string, number>
}

export interface SetupNeuralExamples {
  /** Contest, team 1's eight slots, team 2's eight slots, then feature index within each slot. */
  features: Float32Array
  baseline: Float32Array
  winner: Uint8Array
  startsAt: Uint32Array
  availableAt: Uint32Array
  /** BR scaled by ten. */
  caps: Uint8Array
  /** 1 for a known earlier start on this vehicle, 0 for a fallback. */
  support: Uint8Array
  /** +1 when the configured squadron is team 1, −1 when team 2, 0 otherwise. */
  targetSide: Int8Array
  /** Opaque IDs per side for the same eight accounts and the same account-to-vehicle assignments. */
  rosters: Uint32Array
  assignments: Uint32Array
  /** Team role counts, opaque squadron IDs, and Elo estimates as of the match start. */
  matchRoles?: { mixes: Uint8Array; clans: Uint32Array; opposition: Float32Array; lineupExpected?: Float32Array }
  /** Squadrons whose matches must stay out of both fitting and tuning. */
  withheldClans?: ReadonlySet<number>
  /** Shared weights across caps. Older transfer fits project away exact-BR history. */
  transfer?: { withheldCaps?: ReadonlySet<number>; brHistory?: true }
  /** Recommended BR at the request time, scaled by ten, or zero outside a scheduled stage. */
  productionCap: number
  coverage?: SetupNeuralCoverage
  frozenPairs?: SetupNeuralFrozenPairs
  /** Packed first-sortie outcomes in match-seat order, with zero for missing or late labels. */
  openingTargets?: Uint16Array
  openingSeats?: number
}

interface KnownVehicle extends SetupNeuralVehicle { index: number }

interface DecisionContext {
  seasonStartsAt: number | null
  vehiclePrior: Readonly<Record<string, number>> | undefined
  crossSnapshot: SetupCrossVehicleTable | undefined
  crossMetaSnapshot: SetupCrossVehicleMetaTable | undefined
  personalRatings: Map<string, number | null>
}

/** A later encounter's opponent can have a different PSR reading by its start. Keep the one known at either decision. */
class HistoricalRatings {
  private readonly players = new Map<string, { seenAt: number; value: number }[]>()

  add(key: string, seenAt: number, value: number): void {
    const readings = this.players.get(key)
    if (!readings) {
      this.players.set(key, [{ seenAt, value }])
      return
    }
    readings.push({ seenAt, value })
    // Retain the last predecessor as well as every change within the comparison horizon.
    while (readings.length > 1 && readings[1]!.seenAt < seenAt - SETUP_PAIR_SESSION_SEC) readings.shift()
  }

  before(key: string, before: number, seasonStartsAt: number | null): number | null {
    if (seasonStartsAt === null) return null
    const reading = this.players.get(key)?.findLast(row => row.seenAt < before)
    return reading && reading.seenAt >= seasonStartsAt ? reading.value : null
  }
}

/** Preserve recent comparisons in chronological order if the additional tensor reaches its byte budget. */
class FrozenAssignments {
  readonly seats: SetupTrainingSeats
  private readonly teams: Uint32Array
  private readonly capacity: number
  private count = 0

  constructor(headers: number, private readonly width: number, tensorBytes: number) {
    const bytesPerPair = SLOTS * SEAT_BYTES + 16
    this.capacity = Math.min(headers, Math.floor((tensorBytes - headers * HEADER_BYTES) / bytesPerPair))
    this.teams = setupSharedArray(Uint32Array, 2 * this.capacity)
    this.seats = setupTrainingSeats(SLOTS * this.capacity)
  }

  next(earlier: number, later: number): number {
    const pair = this.count++ % this.capacity
    this.teams[2 * pair] = earlier
    this.teams[2 * pair + 1] = later
    return pair
  }

  finish(): { pairs: SetupNeuralFrozenPairs; dropped: number } {
    const dropped = Math.max(0, this.count - this.capacity)
    const length = Math.min(this.count, this.capacity)
    const rotate = (values: Uint32Array | Int32Array | Uint16Array | Uint8Array | Float32Array | Float64Array, stride: number): void => {
      const split = dropped > 0 ? (this.count % this.capacity) * stride : 0
      if (split > 0) {
        // Restore chronological pair order before handing off the disjoint feature jobs.
        values.subarray(0, split).reverse()
        values.subarray(split).reverse()
        values.reverse()
      }
    }
    rotate(this.teams, 2)
    for (const [key, values] of Object.entries(this.seats)) {
      rotate(values, key === 'crossMeta' ? SLOTS * SETUP_CROSS_VEHICLE_META_SIZE : SLOTS)
    }
    return {
      dropped,
      pairs: { teams: this.teams.subarray(0, 2 * length), baseline: setupSharedArray(Float32Array, 2 * length),
          support: setupSharedArray(Uint8Array, SLOTS * length), features: setupSharedArray(Float32Array, SLOTS * this.width * length) },
    }
  }
}

function examples(size: number, productionCap: number, width: number): SetupNeuralExamples {
  return {
    features: setupSharedArray(Float32Array, size * SLOTS * width), baseline: setupSharedArray(Float32Array, size),
    winner: new Uint8Array(size), startsAt: new Uint32Array(size), availableAt: new Uint32Array(size),
    caps: new Uint8Array(size), support: setupSharedArray(Uint8Array, size * SLOTS), targetSide: new Int8Array(size),
    rosters: new Uint32Array(size * 2), assignments: new Uint32Array(size * 2), productionCap,
    matchRoles: { mixes: new Uint8Array(size * 2), clans: new Uint32Array(size * 2), opposition: new Float32Array(size),
      lineupExpected: new Float32Array(size) },
  }
}

function trim(data: SetupNeuralExamples, length: number, width: number): SetupNeuralExamples {
  const matchRoles = data.matchRoles!
  return {
    ...data,
    features: data.features.subarray(0, length * SLOTS * width), baseline: data.baseline.subarray(0, length),
    winner: data.winner.subarray(0, length), startsAt: data.startsAt.subarray(0, length),
    availableAt: data.availableAt.subarray(0, length), caps: data.caps.subarray(0, length),
    support: data.support.subarray(0, length * SLOTS), targetSide: data.targetSide.subarray(0, length),
    ...(data.openingTargets ? { openingTargets: data.openingTargets.subarray(0, length * SLOTS) } : {}),
    rosters: data.rosters.subarray(0, length * 2), assignments: data.assignments.subarray(0, length * 2),
    matchRoles: { mixes: matchRoles.mixes.subarray(0, length * 2), clans: matchRoles.clans.subarray(0, length * 2),
      opposition: matchRoles.opposition.subarray(0, length), lineupExpected: matchRoles.lineupExpected!.subarray(0, length) },
    productionCap: data.productionCap,
  }
}

/** Sequential IDs avoid leaking account identities into reports and preserve exact equality. */
function intern(ids: Map<string, number>, key: string): number {
  const existing = ids.get(key)
  if (existing !== undefined) return existing
  const id = ids.size + 1
  ids.set(key, id)
  return id
}

function majority(side: readonly Slot[], clanOf: (tag: string) => string): string | null {
  const counts = new Map<string, number>()
  for (const [, , tag] of side) {
    const clan = clanOf(tag)
    if (!clan) continue
    const count = (counts.get(clan) ?? 0) + 1
    if (count > PLATOON_SIZE / 2) return clan
    counts.set(clan, count)
  }
  return null
}

function classified(
  side: readonly Slot[], cap: number, vehicles: ReadonlyMap<string, KnownVehicle>, ratingOf: VehicleRatingOf,
): KnownVehicle[] | null {
  const known: KnownVehicle[] = []
  let air = 0
  for (const [, , , , first] of side) {
    const vehicle = typeof first === 'string' ? vehicles.get(first) : undefined
    if (!vehicle) return null
    const rating = ratingOf(vehicle.id)
    const br = typeof rating === 'number' ? rating : rating?.[0]
    const maximum = typeof rating === 'number' ? undefined : rating?.[1]
    if (br === undefined || br > cap) return null
    if (vehicle.role === 'air' && ++air > MAX_SETUP_AIR) return null
    if (br === vehicle.info.groundRbBr && maximum === vehicle.info.groundRbMaxBr) known.push(vehicle)
    else {
      const info = { ...vehicle.info, groundRbBr: br }
      if (maximum === undefined) delete info.groundRbMaxBr
      else info.groundRbMaxBr = maximum
      known.push({ ...vehicle, info })
    }
  }
  return known
}

/** Read availability, opponents and PSR in one snapshot before any feature worker starts. */
export function collectSetupTrainingExamples(clan: string, now: number, vehicles: VehicleDict, database: DatabaseSync,
  archived = false, fullHistory = false, ratingsByVersion?: VehicleRatings, openingWorkers = 0,
  width: number = SETUP_NEURAL_FEATURES.length, { population = false, transfer = false, brHistory = false, recordHistoryRows = false }:
    { population?: boolean; transfer?: boolean; brHistory?: boolean; recordHistoryRows?: boolean } = {},
): { data: SetupNeuralExamples; work: SetupTrainingFeatures; openingBatches: SetupOpeningReplay[][] } {
  const openingBatches = Array.from({ length: openingWorkers }, (): SetupOpeningReplay[] => [])
  let openingBatch = 0
  const headerLimit = fullHistory ? FULL_HISTORY_HEADERS : MAX_EXAMPLES
  const from = fullHistory ? 0 : Math.max(0, now - LABEL_AGE_SEC)
  const bounds = platoonNeuralExampleBounds(from, now, headerLimit + 1, database, archived)
  const consideredHeaders = Math.min(bounds.count, headerLimit)
  const truncated = bounds.count > headerLimit
  let earliest = bounds.earliest
  let firstTimestampLimit = Infinity
  if (truncated && earliest !== null) {
    // Keep the newest headers even when several decided battles start at the cutoff second.
    const newer = platoonNeuralExampleBounds(earliest + 1, now, headerLimit, database, archived)
    if (newer.count === headerLimit) earliest = newer.earliest
    else firstTimestampLimit = headerLimit - newer.count
  }
  const productionCap = getClanSeasonContext(now, database).currentStage?.maxBr
  const data = examples(consideredHeaders, Math.round(10 * (productionCap ?? 0)), width)
  if (transfer) data.transfer = brHistory ? { brHistory: true } : {}
  const frozen = new FrozenAssignments(consideredHeaders, width, population ? POPULATION_TENSOR_BYTES : TENSOR_BYTES)
  const matches = setupTrainingSeats(SLOTS * consideredHeaders)
  const matchHistoryRows = openingWorkers || recordHistoryRows ? setupSharedArray(Uint32Array, consideredHeaders) : undefined
  if (openingWorkers) data.openingTargets = setupSharedArray(Uint16Array, SLOTS * consideredHeaders)
  data.coverage = {
    fullHistory, headerLimit, consideredHeaders, earliestCandidateAt: earliest, truncated, frozenPairsDropped: 0, versionedMatches: 0,
    excluded: { outsideStage: 0, invalidRoster: 0, invalidAssignment: 0 }, missingRatingVersions: {},
  }
  if (earliest === null) {
    data.frozenPairs = frozen.finish().pairs
    return { data, work: { output: data, histories: [], catalog: [], matches, pairs: frozen.seats, width }, openingBatches }
  }
  const stages = getScoutStages(database)
  const historyFrom = Math.max(0, earliest - SETUP_NEURAL_HISTORY_SEC)
  const observeMatch = setupMatchHistory(stages, historyFrom, now, { vehicles, from: earliest, sampleVehicleEvidence: true })
  const known = new Map<string, KnownVehicle>()
  const byIndex: (KnownVehicle | undefined)[] = [undefined]
  for (const [id, info] of Object.entries(vehicles)) {
    const role = setupNeuralRole(id, info.cls)
    if (!role) continue
    const vehicle = { id, role, info, index: byIndex.length }
    byIndex.push(vehicle)
    known.set(id, vehicle)
  }
  const histories = new SetupTrainingHistories()
  const rosters = new Map<string, number>()
  const assignments = new Map<string, number>()
  const clans = new Map<string, number>()
  const withheld = population ? new Set<number>() : undefined
  if (withheld) data.withheldClans = withheld
  // The official ID keeps a squadron and its earlier tags in the same split.
  const officialIds = population ? new Map(getSiteClanDictionary(database).flatMap(({ tag, clanId }) =>
    clanId !== null && clanId > 0 ? [[plainClanTag(tag), clanId] as const] : [])) : undefined
  const groupNumber = (tag: string): number => {
    if (!withheld) return intern(clans, tag)
    const official = officialIds?.get(tag)
    const key = official === undefined ? `tag:${tag}` : `id:${official}`
    const existing = clans.get(key)
    if (existing !== undefined) return existing
    const id = intern(clans, key)
    if (createHash('sha256').update(`setup-population:${key}`).digest()[0]! < 64) withheld.add(id)
    return id
  }
  const matchRoles = data.matchRoles!
  const normalizedTags = new Map<string, string>()
  const clanOf = (raw: string): string => {
    let normalized = normalizedTags.get(raw)
    if (normalized === undefined) {
      normalized = plainClanTag(raw)
      normalizedTags.set(raw, normalized)
    }
    return normalized
  }
  const target = clanOf(clan)
  let season = getClanSeasonContext(earliest, database).season
  let seasonCheckAt = season?.endsAt ?? 0
  const ratingKey = (nick: string, tag: string) => `${clanOf(tag)}\0${nick}`
  const ratings = new HistoricalRatings()
  const matcher = new SetupAssignmentPairMatcher()
  const decisions = new Map<number, DecisionContext>()
  let oldestDecision = 0
  const queueSeat = (seats: SetupTrainingSeats, index: number, slot: Slot, model: KnownVehicle, at: number,
    cap: number, context: DecisionContext, psr: number | null): void => {
    seats.head[index] = histories.head(slot[0])
    seats.at[index] = at
    seats.cap[index] = cap
    seats.vehicle[index] = model.index
    seats.br[index] = Math.round((model.info.groundRbBr ?? 0) * 10)
    seats.maxBr[index] = Math.round((model.info.groundRbMaxBr ?? 0) * 10)
    seats.psr[index] = psr ?? NaN
    seats.prior[index] = setupVehicleEffect(context.vehiclePrior, model.id, model.info.groundRbBr)
    seats.crossPrior[index] = lookupCrossVehiclePrior(context.crossSnapshot, model.id, cap / 10, model.info.groundRbBr)
    seats.crossMeta.set(lookupCrossVehicleMeta(context.crossMetaSnapshot, model.id, model.role, cap / 10, model.info.groundRbBr),
      index * SETUP_CROSS_VEHICLE_META_SIZE)
  }
  const ratingRows = iteratePlatoonNeuralRatings(season?.startsAt ?? earliest, now, database)[Symbol.iterator]()
  let nextRating = ratingRows.next()
  let size = 0
  try {
    const battles = iteratePlatoonNeuralBattles(setupMatchHistoryFrom(stages, historyFrom), now, database, archived)
    for (const { sessionId, startTime, availableAt, ingestedAt, winner, roster, duration, gameVersion } of battles) {
      const stage = stageAt(stages, startTime)
      const cap = stage?.maxBr
      const capCode = cap === undefined ? 0 : Math.round(10 * cap)
      const slots = JSON.parse(roster) as Slot[]
      const versionRatings = gameVersion ? ratingsByVersion?.get(gameVersion) : undefined
      const ratingOf = versionRatings ? (id: string) => versionRatings.get(id) : vehicleRatingOf(vehicles, startTime, gameVersion)
      const brOf = (id: string) => {
        const rating = ratingOf(id)
        return typeof rating === 'number' ? rating : rating?.[0]
      }
      const meta = winner === 1 || winner === 2
        ? observeMatch(startTime, availableAt, winner,
          slots.map(([id, team, tag, , first, kills, deaths, assists, , , , airKills, score]) =>
            [team, tag, first, id, kills, deaths, assists, airKills, score]),
          gameVersion, brOf)
        : undefined
      if (startTime < historyFrom) continue
      const firstSide = slots.filter(slot => slot[1] === 1)
      const secondSide = slots.filter(slot => slot[1] === 2)
      const sizeBefore = size
      const candidate = size < consideredHeaders && startTime >= earliest && (winner === 1 || winner === 2)
        && (startTime !== earliest || firstTimestampLimit-- > 0)
      if (candidate && cap === undefined) data.coverage.excluded.outsideStage++
      if (candidate && cap !== undefined) {
        const full = slots.length === SLOTS && firstSide.length === PLATOON_SIZE && secondSide.length === PLATOON_SIZE
        const firstClan = full ? majority(firstSide, clanOf) : null
        const secondClan = full ? majority(secondSide, clanOf) : null
        const a = firstClan ? classified(firstSide, cap, known, ratingOf) : null
        const b = secondClan ? classified(secondSide, cap, known, ratingOf) : null
        const versioned = versionRatings !== undefined || (gameVersion !== null && hasVehicleRatingVersion(vehicles, gameVersion))
        if (!firstClan || !secondClan || firstClan === secondClan) data.coverage.excluded.invalidRoster++
        else if (!a || !b) {
          data.coverage.excluded.invalidAssignment++
          if (!versioned && gameVersion && GAME_VERSION.test(gameVersion)) {
            const counts = data.coverage.missingRatingVersions
            counts[gameVersion] = (counts[gameVersion] ?? 0) + 1
          }
        } else {
          if (versioned) data.coverage.versionedMatches++
          if (startTime >= seasonCheckAt) {
            season = getClanSeasonContext(startTime, database).season
            // During a gap the next scheduled stage will determine when to check again.
            seasonCheckAt = season?.active ? season.endsAt : (stages.find(item => item.startsAt > startTime)?.startsAt ?? now)
          }
          for (; !nextRating.done && nextRating.value.seenAt < startTime; nextRating = ratingRows.next()) {
            const reading = nextRating.value
            ratings.add(ratingKey(reading.nick, reading.clanTag), reading.seenAt, reading.rating)
          }
          const context: DecisionContext = { seasonStartsAt: season?.active ? season.startsAt : null,
          vehiclePrior: meta?.vehiclePrior, crossSnapshot: meta?.crossPriors, crossMetaSnapshot: meta?.crossMeta, personalRatings: new Map() }
          const sides = [{ slots: firstSide, models: a, tag: firstClan }, { slots: secondSide, models: b, tag: secondClan }]
          for (const [sideIndex, { slots: side, models, tag }] of sides.entries()) {
            // Numeric account strings have no separators. Sorting keeps the IDs independent of team and slot order.
            const order = side.map(([id], index) => {
              const model = models[index]!
              return { id, model: vehicleRatingKey(model.index, model.info.groundRbBr) }
            })
              .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
            const rosterId = intern(rosters, order.map(slot => slot.id).join(','))
            data.rosters[2 * size + sideIndex] = rosterId
            data.assignments[2 * size + sideIndex] = intern(assignments, rosterId + ':' + order.map(slot => slot.model).join(','))
            const air = models.filter(model => model.role === 'air').length
            const spaa = models.filter(model => model.role === 'spaa').length
            matchRoles.mixes[2 * size + sideIndex] = setupRoleMixKey(air, spaa)
            matchRoles.clans[2 * size + sideIndex] = groupNumber(tag)
            for (const [index, slot] of side.entries()) {
              const model = models[index]!
              const psr = ratings.before(ratingKey(slot[3], tag), startTime, context.seasonStartsAt)
              context.personalRatings.set(slot[0], psr)
              const offset = size * SLOTS + sideIndex * PLATOON_SIZE + index
              queueSeat(matches, offset, slot, model, startTime, capCode, context, psr)
            }
          }
          data.winner[size] = Number(winner === 1)
          data.startsAt[size] = startTime
          data.availableAt[size] = availableAt
          if (matchHistoryRows) matchHistoryRows[size] = histories.length
          data.caps[size] = capCode
          data.targetSide[size] = firstClan === target ? 1 : secondClan === target ? -1 : 0
          const expected = meta?.opponents?.[0].expected ?? 0.5
          matchRoles.opposition[size] = Math.log(Math.max(0.001, expected) / Math.max(0.001, 1 - expected))
          matchRoles.lineupExpected![size] = meta?.opponents?.[0].lineupExpected ?? 0.5
          while (oldestDecision < size && data.startsAt[oldestDecision]! < startTime - SETUP_PAIR_SESSION_SEC) decisions.delete(oldestDecision++)
          decisions.set(size, context)
          for (let side = 0; side < 2; side++) {
            const later = 2 * size + side
            const earlier = matcher.previous(later, data.rosters[later]!, data.assignments[later]!, capCode, startTime,
              gameVersion, startTime + duration)
            // Only opposite outcomes enter the conditional loss. Matching has already consumed both appearances.
            if (earlier === null || teamWon(data.winner, earlier) === teamWon(data.winner, later)) continue
            const firstMatch = Math.floor(earlier / 2)
            const horizon = data.startsAt[firstMatch]!
            const earlierContext = decisions.get(firstMatch)!
            const pair = frozen.next(earlier, later)
            // The second encounter's actual opponent controls for match difficulty. Every player's history stops before the first match.
            for (const [index, other] of sides.entries()) {
              for (const [position, slot] of other.slots.entries()) {
                // The same account can rename itself between games. Keep its first decision's reading, including a missing PSR.
                const known = earlierContext.personalRatings.get(slot[0])
                const psr = known === undefined ? ratings.before(ratingKey(slot[3], other.tag), horizon, earlierContext.seasonStartsAt) : known
                const model = other.models[position]!
                queueSeat(frozen.seats, SLOTS * pair + PLATOON_SIZE * index + position, slot, model, horizon, capCode, earlierContext, psr)
              }
            }
          }
          size++
        }
      }
      // Even an incomplete team can contribute earlier history for its real players.
      if (openingWorkers && (winner === 1 || winner === 2) && ingestedAt < now
        && slots.some(slot => slot[4] !== null && known.has(slot[4]))) {
        const openingAt = Math.max(ingestedAt, startTime + duration)
        openingBatches[openingBatch++ % openingWorkers]!.push({ sessionId, ingestedAt, availableAt: openingAt,
          firstRow: histories.length, trainingTarget: size > sizeBefore && openingAt <= availableAt,
          players: [...firstSide, ...secondSide].map(([id, team, , , first]) => [id, team, first]),
        })
      }
      for (const side of [firstSide, secondSide]) {
        const teamScore = side.length === PLATOON_SIZE ? side.reduce((sum, slot) => sum + slot[12], 0) : 0
        for (const slot of side) {
          const first = slot[4]
          const vehicle = typeof first === 'string' ? known.get(first) : undefined
          histories.add(slot, startTime, availableAt, capCode, vehicle?.index ?? 0, winner,
            duration, teamScore, meta?.opponents?.[slot[1] - 1], vehicle ? brOf(vehicle.id) : undefined)
        }
      }
    }
  } finally {
    ratingRows.return?.()
  }
  const { pairs, dropped } = frozen.finish()
  data.frozenPairs = pairs
  data.coverage.frozenPairsDropped = dropped
  const output = trim(data, size, width)
  const work = { output, histories: histories.chunks, catalog: byIndex, matches, pairs: frozen.seats, width, transfer: transfer && !brHistory,
    ...(matchHistoryRows ? { matchHistoryRows: matchHistoryRows.subarray(0, size) } : {}) }
  return { data: output, work, openingBatches }
}

/** Synchronous path for small in-process fixtures. Training uses the same work on shared buffers. */
export function readSetupNeuralExamples(...args: Parameters<typeof collectSetupTrainingExamples>): SetupNeuralExamples {
  const { data, work } = collectSetupTrainingExamples(...args)
  writeSetupTrainingFeatures(work)
  copyFirstAssignments(data, work.width)
  return data
}
