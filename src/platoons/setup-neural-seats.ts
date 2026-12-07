import { availableParallelism } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'
import { platoonOpeningReplayReader } from '../db/index.js'
import type { VehicleDict } from '../wrpl/vehicles.js'
import { PLATOON_SIZE } from './plan.js'
import type { SetupNeuralExamples } from './setup-neural-data.js'
import {
  SETUP_CROSS_VEHICLE_META_SIZE, ZERO_CROSS_VEHICLE_META, setupOpponentSampleAt, type SetupCrossVehicleMeta, type SetupPreviousOpponent,
} from './setup-meta.js'
import {
  SETUP_NEURAL_HISTORY_ROWS, SETUP_NEURAL_HISTORY_SEC, SETUP_NEURAL_OPENING_ROWS, SetupNeuralHistory,
  setupRelativeScore, setupScorePerMinute, type SetupNeuralVehicle,
} from './setup-neural-features.js'
import { runSetupTrainingWorker, setupSharedArray, setupTrainingWorkerUrl } from './setup-neural-workers.js'
import { decodeSetupOpening, encodeSetupOpening, type SetupOpeningPlayer } from './setup-opening.js'

const CHUNK_SIZE = 65_536
const SLOTS = 2 * PLATOON_SIZE

export type SetupTrainingSlot = readonly [
  accountId: string, team: 1 | 2, clanTag: string, nick: string, first: string | null,
  kills: number, deaths: number, assists: number, captures: number, teamKills: number, disconnected: number,
  airKills: number, score: number,
]

/** The scan links each observation to the previous row for its account. Only the scan holds account IDs. */
function historyChunk() {
  const column = <T>(type: { new (buffer: SharedArrayBuffer): T; readonly BYTES_PER_ELEMENT: number }) => setupSharedArray(type, CHUNK_SIZE)
  return {
    previous: column(Int32Array), startsAt: column(Uint32Array), availableAt: column(Uint32Array), cap: column(Uint8Array),
    vehicle: column(Uint16Array), br: column(Uint8Array), win: column(Uint8Array), kills: column(Int32Array), deaths: column(Int32Array),
    assists: column(Int32Array), captures: column(Int32Array), teamKills: column(Int32Array), disconnects: column(Uint8Array),
    airKills: column(Int32Array), scorePerMinute: column(Float32Array), relativeScore: column(Float32Array),
    expected: column(Float32Array), opponent: column(Float32Array), lineupExpected: column(Float32Array),
    openingAt: column(Uint32Array), openingOutcome: column(Uint16Array),
  }
}

export class SetupTrainingHistories {
  readonly chunks: ReturnType<typeof historyChunk>[] = []
  private readonly latest = new Map<string, number>()
  private size = 0

  head(account: string): number {
    return this.latest.get(account) ?? -1
  }

  get length(): number { return this.size }

  add(slot: SetupTrainingSlot, startsAt: number, availableAt: number, cap: number, vehicle: number, winner: number,
    duration: number, teamScore: number, opponent?: SetupPreviousOpponent, br?: number): void {
    const index = this.size++
    const offset = index % CHUNK_SIZE
    if (!offset) this.chunks.push(historyChunk())
    const row = this.chunks[Math.floor(index / CHUNK_SIZE)]!
    row.previous[offset] = this.head(slot[0])
    row.startsAt[offset] = startsAt
    row.availableAt[offset] = availableAt
    row.cap[offset] = cap
    row.vehicle[offset] = vehicle
    row.br[offset] = Math.round((br ?? 0) * 10)
    row.win[offset] = winner === 1 || winner === 2 ? Number(slot[1] === winner) : 2
    row.kills[offset] = slot[5]
    row.deaths[offset] = slot[6]
    row.assists[offset] = slot[7]
    row.captures[offset] = slot[8]
    row.teamKills[offset] = slot[9]
    row.disconnects[offset] = Number(slot[10] > 0)
    row.airKills[offset] = slot[11]
    row.scorePerMinute[offset] = setupScorePerMinute(slot[12], duration)
    row.relativeScore[offset] = setupRelativeScore(slot[12], teamScore)
    row.expected[offset] = opponent?.expected ?? NaN
    row.opponent[offset] = opponent?.strength ?? 0
    row.lineupExpected[offset] = opponent?.lineupExpected ?? NaN
    this.latest.set(slot[0], index)
  }
}

export interface SetupOpeningReplay {
  sessionId: string
  ingestedAt: number
  availableAt: number
  firstRow: number
  trainingTarget: boolean
  players: readonly SetupOpeningPlayer[]
}

interface OpeningWork {
  kind: 'platoon-training-opening'
  dbPath: string
  histories: SetupTrainingHistories['chunks']
  battles: readonly SetupOpeningReplay[]
  vehicles: VehicleDict
}

function readOpeningWork({ dbPath, histories, battles, vehicles }: OpeningWork): number {
  using database = new DatabaseSync(dbPath, { readOnly: true })
  database.exec('PRAGMA busy_timeout = 5000')
  const read = platoonOpeningReplayReader(database)
  let observed = 0
  for (const { sessionId, ingestedAt, availableAt, firstRow, players } of battles) {
    const replay = read(sessionId, ingestedAt)
    if (!replay) continue
    const results = decodeSetupOpening(replay.blob, players, vehicles)
    for (const [index, [id]] of players.entries()) {
      const result = results.get(id)
      if (!result) continue
      const seat = firstRow + index
      const chunk = histories[Math.floor(seat / CHUNK_SIZE)]!
      const offset = seat % CHUNK_SIZE
      chunk.openingAt[offset] = availableAt
      chunk.openingOutcome[offset] = encodeSetupOpening(result)
      observed++
    }
  }
  return observed
}

/** Each reader fills a disjoint set of replay seats before feature generation begins. */
export async function loadSetupTrainingOpenings(dbPath: string, histories: SetupTrainingHistories['chunks'],
  batches: readonly (readonly SetupOpeningReplay[])[], vehicles: VehicleDict, targetsOnly = false,
): Promise<number> {
  const url = setupTrainingWorkerUrl(import.meta.url)
  const workBatches = targetsOnly ? batches.map(batch => batch.filter(replay => replay.trainingTarget)) : batches
  const results = await Promise.allSettled(workBatches.filter(batch => batch.length > 0).map(battles => {
    const work: OpeningWork = { kind: 'platoon-training-opening', dbPath, histories, battles, vehicles }
    return batches.length === 1 ? readOpeningWork(work) : runSetupTrainingWorker<number>(url, work)
  }))
  let observed = 0
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason
    observed += result.value
  }
  return observed
}

export function setupTrainingSeats(size: number) {
  return {
    head: setupSharedArray(Int32Array, size), at: setupSharedArray(Uint32Array, size),
    cap: setupSharedArray(Uint8Array, size), vehicle: setupSharedArray(Uint16Array, size), br: setupSharedArray(Uint8Array, size),
    maxBr: setupSharedArray(Uint8Array, size),
    psr: setupSharedArray(Float64Array, size), prior: setupSharedArray(Float64Array, size),
    crossPrior: setupSharedArray(Float32Array, size),
    crossMeta: setupSharedArray(Float32Array, size * SETUP_CROSS_VEHICLE_META_SIZE),
  }
}

export type SetupTrainingSeats = ReturnType<typeof setupTrainingSeats>

type Output = Pick<SetupNeuralExamples, 'features' | 'support' | 'baseline' | 'frozenPairs' | 'openingTargets'>
export interface SetupTrainingFeatures {
  histories: SetupTrainingHistories['chunks']
  catalog: readonly (SetupNeuralVehicle | undefined)[]
  matches: SetupTrainingSeats
  pairs: SetupTrainingSeats
  output: Output
  width: number
  /** Start of this match's completed observations, in the same seat order as its forecasts. */
  matchHistoryRows?: Uint32Array
  /** A fit can supervise on opening outcomes without depending on replay blobs at inference time. */
  includeOpeningInputs?: boolean
  transfer?: boolean
}

function forecastSeat({ histories, catalog, width, includeOpeningInputs, transfer }: SetupTrainingFeatures, seats: SetupTrainingSeats, index: number) {
  const startsAt = seats.at[index]!
  const cap = seats.cap[index]! / 10
  const opening = catalog[seats.vehicle[index]!]!
  const summary = new SetupNeuralHistory(cap, startsAt, opening, !transfer)
  // Cold-start weights project away BR history. The recommendation still uses its cap-aware base score.
  const servingBaseline = transfer ? new SetupNeuralHistory(cap, startsAt, opening) : undefined
  const cutoff = startsAt - SETUP_NEURAL_HISTORY_SEC
  const opponentSampleAt = setupOpponentSampleAt(startsAt)
  let accepted = 0
  let decided = 0
  let next = seats.head[index]!
  while (next >= 0 && accepted < SETUP_NEURAL_HISTORY_ROWS) {
    const row = histories[Math.floor(next / CHUNK_SIZE)]!
    const offset = next % CHUNK_SIZE
    next = row.previous[offset]!
    const started = row.startsAt[offset]!
    if (started < cutoff) break
    if (row.availableAt[offset]! >= startsAt) continue
    // The live SQL limit includes finished battles without a decided winner.
    accepted++
    if (row.win[offset] === 2) continue
    decided++
    const pastCap = row.cap[offset]!
    const pastBr = row.br[offset]!
    const expected = row.expected[offset]!
    const lineupExpected = row.lineupExpected[offset]!
    const observation = [started, pastCap === 0 ? undefined : pastCap / 10, catalog[row.vehicle[offset]!],
      row.win[offset]!, row.kills[offset]!, row.deaths[offset]!, row.assists[offset]!,
      row.captures[offset]!, row.teamKills[offset]!, row.disconnects[offset]!,
      row.airKills[offset]!, row.scorePerMinute[offset]!, row.relativeScore[offset]!,
      transfer || row.availableAt[offset]! >= opponentSampleAt || Number.isNaN(expected) ? undefined : { expected, strength: row.opponent[offset]!,
        ...(Number.isNaN(lineupExpected) ? {} : { lineupExpected }) },
      // Archive recovery attests to scoreboard rows. The blob can come from a later reparse.
      !transfer && includeOpeningInputs !== false && decided <= SETUP_NEURAL_OPENING_ROWS && row.openingAt[offset]! < startsAt ? row.openingOutcome[offset] : 0,
      pastBr === 0 ? null : pastBr / 10] satisfies Parameters<SetupNeuralHistory['add']>
    summary.add(...observation)
    servingBaseline?.add(...observation)
  }
  const br = seats.br[index]! / 10
  const maxBr = seats.maxBr[index]! / 10
  const vehicle = { ...opening.info }
  if (br === 0) delete vehicle.groundRbBr
  else vehicle.groundRbBr = br
  if (maxBr === 0) delete vehicle.groundRbMaxBr
  else vehicle.groundRbMaxBr = maxBr
  const psr = seats.psr[index]!
  const rating = Number.isNaN(psr) ? null : psr
  const crossPrior = transfer ? 0 : seats.crossPrior[index]!
  const metaOff = index * SETUP_CROSS_VEHICLE_META_SIZE
  const crossMeta: SetupCrossVehicleMeta = transfer
    ? ZERO_CROSS_VEHICLE_META
    : [
      seats.crossMeta[metaOff]!, seats.crossMeta[metaOff + 1]!, seats.crossMeta[metaOff + 2]!,
      seats.crossMeta[metaOff + 3]!, seats.crossMeta[metaOff + 4]!, seats.crossMeta[metaOff + 5]!, seats.crossMeta[metaOff + 6]!,
    ]
  const seat = summary.seat(opening.role, opening.id, vehicle, rating, width, crossPrior, br === 0 ? null : br, crossMeta)
  if (servingBaseline) seat.baseline = servingBaseline.seat(opening.role, opening.id, vehicle, rating, width).baseline
  if (seat.supported) seat.baseline += seats.prior[index]!
  return seat
}

/** Each worker owns disjoint match and pair indices. Striding mixes sparse and dense history periods. */
export function writeSetupTrainingFeatures(work: SetupTrainingFeatures, offset = 0, stride = 1): void {
  const { matches, pairs, output, width, matchHistoryRows, histories } = work
  for (let match = offset; match < output.baseline.length; match += stride) {
    let baseline = 0
    for (let slot = 0; slot < SLOTS; slot++) {
      const index = match * SLOTS + slot
      const seat = forecastSeat(work, matches, index)
      output.features.set(seat.features, index * width)
      output.support[index] = Number(seat.supported)
      if (matchHistoryRows && output.openingTargets) {
        const observation = matchHistoryRows[match]! + slot
        const row = histories[Math.floor(observation / CHUNK_SIZE)]!
        const position = observation % CHUNK_SIZE
        // Recovered scoreboard availability does not attest to a blob from a later reparse.
        output.openingTargets[index] = row.openingAt[position]! <= row.availableAt[position]! ? row.openingOutcome[position]! : 0
      }
      baseline += (slot < PLATOON_SIZE ? 1 : -1) * seat.baseline
    }
    output.baseline[match] = baseline
  }
  const frozen = output.frozenPairs
  if (!frozen) return
  for (let pair = offset; pair < frozen.teams.length / 2; pair += stride) {
    const focalSide = frozen.teams[2 * pair + 1]! % 2
    let baseline = 0
    for (let slot = 0; slot < SLOTS; slot++) {
      const own = Math.floor(slot / PLATOON_SIZE) === focalSide
      const seat = forecastSeat(work, pairs, pair * SLOTS + slot)
      baseline += (own ? 1 : -1) * seat.baseline
      if (own) {
        const index = pair * SLOTS + PLATOON_SIZE + slot % PLATOON_SIZE
        frozen.features.set(seat.features, index * width)
        frozen.support[index] = Number(seat.supported)
      }
    }
    frozen.baseline[2 * pair + 1] = baseline
  }
}

/** The first assignment already has exactly the histories used by this pair. */
export function copyFirstAssignments(output: Output, width: number): void {
  const frozen = output.frozenPairs
  if (!frozen) return
  for (let pair = 0; pair < frozen.teams.length / 2; pair++) {
    const earlier = frozen.teams[2 * pair]!
    const source = PLATOON_SIZE * earlier
    const target = SLOTS * pair
    frozen.features.set(output.features.subarray(source * width, (source + PLATOON_SIZE) * width), target * width)
    frozen.support.set(output.support.subarray(source, source + PLATOON_SIZE), target)
    frozen.baseline[2 * pair] = (earlier % 2 === 0 ? 1 : -1) * output.baseline[Math.floor(earlier / 2)]!
  }
}

interface FeatureWork {
  kind: 'platoon-training-features'
  work: SetupTrainingFeatures
  offset: number
  stride: number
}

export async function buildSetupTrainingFeatures(work: SetupTrainingFeatures, threads = availableParallelism()): Promise<number> {
  if (!Number.isSafeInteger(threads) || threads < 1) throw new RangeError('Feature worker count must be a positive integer')
  const count = Math.min(work.output.baseline.length, threads, availableParallelism())
  if (count <= 1) writeSetupTrainingFeatures(work)
  else {
    const url = setupTrainingWorkerUrl(import.meta.url)
    const { features, support, baseline, frozenPairs, openingTargets } = work.output
    const sharedWork = { ...work, output: { features, support, baseline, ...(frozenPairs ? { frozenPairs } : {}),
      ...(openingTargets ? { openingTargets } : {}) } }
    // All writes are complete before any fit starts, including if one feature worker fails.
    const results = await Promise.allSettled(Array.from({ length: count }, (_, offset) => {
      const input: FeatureWork = { kind: 'platoon-training-features', work: sharedWork, offset, stride: count }
      return runSetupTrainingWorker<null>(url, input)
    }))
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }
  copyFirstAssignments(work.output, work.width)
  return count
}

if (!isMainThread && (workerData as Partial<FeatureWork> | null)?.kind === 'platoon-training-features') {
  const { work, offset, stride } = workerData as FeatureWork
  writeSetupTrainingFeatures(work, offset, stride)
  parentPort!.postMessage(null)
}

if (!isMainThread && (workerData as Partial<OpeningWork> | null)?.kind === 'platoon-training-opening') {
  parentPort!.postMessage(readOpeningWork(workerData as OpeningWork))
}
