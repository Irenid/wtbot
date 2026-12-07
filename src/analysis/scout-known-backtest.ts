// Backtest & 100% work-stealing multi-threaded trainer for the /scout picture path
// (`predictKnownTeam`, src/scout/model.ts) invoked by:
//   npm run scout:backtest -- <copy.db> --known-team [--fit | --fit-all] [--statshark]
//     [--split YYYY-MM-DD] [--fit-from YYYY-MM-DD] [--threads N] [--variants REGEX]
//     [--unread-live] [--full-moments] [--save-weights out.json] [--load-weights in.json]
//
// Architecture:
//   1. Single fast main-thread pass builds compact read-only global indices (stages,
//      leaderboard crawls, StatShark snapshots, packed Int32/Uint16 SharedArrayBuffer
//      stage/squadron spawns, compact teamStats, squadron history & rematch meetings).
//   2. Every heavy stage (warm extraction/fitting, new-vehicle extraction/fitting,
//      495-state factor graph prep/fitting, setup calibration, air knots, and full
//      holdout evaluation) runs across ALL logical threads via dynamic work-stealing
//      (`SharedArrayBuffer` + `Atomics.add`) over small chunks so hybrid P+E cores
//      stay flat ~98–100% utilized with zero swap and strict training/serving parity.
// The benchmark uses read-only SQLite connections and an explicit evidence cutoff.
import { readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { recommendedStageAt } from '../clan-season.js'
import { getClanCrawls, SCOUT_HUMAN_SQUADRON } from '../db/index.js'
import {
  capFlagPrior, dictionaryFlags, IN_VEHICLE_WITH_ICON, IN_VEHICLE_WITHOUT_ICON,
  inferOperatorPriorFromAllyFlags, type FlagEvidence,
} from '../scout/flag-evidence.js'
import { previousCapPeriods, priorStagePeriods } from '../scout/history.js'
import { likelyScoutClass } from '../scout/format.js'
import {
  AIR_CALIBRATION,
  COMPOSITION_CALIBRATION,
  GROUP_MIN_SHARED,
  KILL_LIKELIHOODS,
  KNOWN_TEAM_AIR_KNOTS,
  KNOWN_TEAM_SETUP_CALIBRATION,
  KNOWN_TEAM_VEHICLE_REGIME_WEIGHTS,
  NEW_VEHICLE_FEATURES,
  NEW_VEHICLE_REGIME_WEIGHTS,
  NEW_VEHICLE_SET_MLP,
  OPPONENT_AIR_WEIGHTS,
  PRIOR_CAP_BLEND_THRESHOLD,
  SCOUT_CLASSES,
  SESSION_GAP_SEC,
  STATSHARK_FRESH_SEC,
  TEAM_COMP5_COUNT,
  TEAM_COMP5_LIST,
  TEAM_POTENTIAL_5_FEATURES,
  TEAM_POTENTIAL_5_MODEL,
  TEAM_POTENTIAL_MODEL,
  TEAM_SIZE,
  VEHICLE_FEATURES,
  VEHICLE_WEIGHTS,
  WARM_SET_MLP,
  airCalibrationFeatures,
  blendPriorCapSpawns,
  buildTeamPotential5Context,
  capClassShares,
  compositionCalibrationFeatures,
  exactTeamDist5,
  mapChance,
  newVehicleFeatures,
  opponentAir,
  periodBounds,
  playerBackground,
  predictKnownTeam,
  previousCapUsage,
  stageAt,
  teamComp5Index,
  teamPotential5Features,
  vehicleChoiceFeatures,
  vehicleHistories,
  type AirKnotMode,
  type CapAirWeights,
  type ChanceKnots,
  type KillColumns,
  type KillTable,
  type KnownTeamInput,
  type KnownTeamPrediction,
  type PlayerBackground,
  type PreviousCapUsage,
  type ScoutBattle,
  type ScoutClass,
  type ScoutPlayerPrediction,
  type ScoutSquadronTeamStats,
  type ScoutStage,
  type SetMlpWeights,
  type SetupCalibration,
  type TeamPotential5Context,
  type TeamPotential5Model,
  type TeamPotentialModel,
  type VehicleChance,
} from '../scout/model.js'
import { saveScoutWeightsBundle, scoutWeightsHash } from '../scout/weights-store.js'
import { decodeEventsPayload } from '../wrpl/events-codec.js'
import { vehicleIdOfModel } from '../wrpl/player-events.js'
import type { ReplayEvents } from '../wrpl/replay-events.js'
import type { VehicleClass, VehicleDict } from '../wrpl/vehicles.js'
import { attachVehicleRatingHistory, vehicleBrOf } from '../wrpl/vehicle-ratings.js'

const QUERY_DELAY_SEC = 20
const IMAGE_HISTORY_SEC = 9 * 86_400
const BACKGROUND_SEC = 120 * 86_400
const ALLY_AIR_SEC = 14 * 86_400
const MOMENTS = ['all', 10, 30, 60, 120, 180, 300] as const
type Moment = (typeof MOMENTS)[number]
const EARLY_FIT_MOMENTS = ['all', 30] as const
const EARLY_AIR_MOMENTS = [null, 'all', 30] as const
const FIT_MOMENTS = [10, 30, 60, 120] as const
const MOMENTS_ALL = [null, ...MOMENTS] as const

const L2 = 0.05
const SHARK_L2 = 4.0
const PROB_EDGES = [0, 0.1, 0.3, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 1.0001]
const COMPOSITION_EDGES = [0, 0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 1.0001]

const VEHICLE_DIM = VEHICLE_FEATURES.length // 91
const NEW_DIM = NEW_VEHICLE_FEATURES.length // 42
const PHI5_DIM = TEAM_POTENTIAL_5_FEATURES.length // 52
const TEAM5_PARAM_DIM = 4 + PHI5_DIM // 56: [tau0, tauWon, tauLost, tauGap, w0..w51]
const WARM_MLP_HIDDEN = 32
const NEW_MLP_HIDDEN = 24
const NO_CAP_AIR_WEIGHTS: CapAirWeights = { noFlags: [0, 0], flags: [0, 0], flagsAllIn: [0, 0] }
const SQUADRON_SETUP: Record<'flags' | 'noFlags', SetupCalibration> = {
  flags: { air: AIR_CALIBRATION, composition: COMPOSITION_CALIBRATION },
  noFlags: { air: AIR_CALIBRATION, composition: COMPOSITION_CALIBRATION },
}

// Direct SAB record layout for 495-state team factor graph fitting:
// [baseDist(495), ctx(18), truthState(1)] = 514 Float32s (2,056 bytes/sample).
const TEAM5_CTX_LEN = 18
const TEAM5_REC_STRIDE = TEAM_COMP5_COUNT + TEAM5_CTX_LEN + 1 // 514
const CHUNK_TEAMS_EXTRACT = 256
const CHUNK_EVENTS_WARM = 256
const CHUNK_EVENTS_NEW = 64
const CHUNK_TEAMS_POT5 = 64

type Bins = [number, number, number][]
const emptyBins = (edges: readonly number[]): Bins => edges.slice(1).map(() => [0, 0, 0])
function addToBins(bins: Bins, edges: readonly number[], p: number, y: number): void {
  for (let i = 0; i + 1 < edges.length; i += 1) {
    if (p >= edges[i]! && p < edges[i + 1]!) {
      bins[i]![0] += p
      bins[i]![1] += y
      bins[i]![2] += 1
      return
    }
  }
}
const pct = (value: number): string => `${(value * 100).toFixed(1)}%`
const format = (weights: readonly number[]): string => `[${weights.map((w) => Number(w.toFixed(3))).join(', ')}]`
const roundArr = (weights: readonly number[], digits = 4): number[] => {
  const m = 10 ** digits
  return weights.map((v) => Math.round(v * m) / m)
}
const core = (tag: string): string => tag.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase()
const probabilityFloor = (p: number): number => Math.max(1e-6, Math.min(1 - 1e-6, p))

export interface KnownWeights {
  vehicle: { session: number[]; break: number[] }
  vehicleNeural: SetMlpWeights | null
  newVehicle: { cold: number[]; warm: number[] }
  newVehicleNeural: SetMlpWeights | null
  opponentAir: Partial<Record<ScoutClass, number>>
  teamPotential5: Record<'flags' | 'noFlags', TeamPotential5Model>
  teamPotential: Record<'flags' | 'noFlags', TeamPotentialModel>
  setup: Record<'flags' | 'noFlags', SetupCalibration>
  kills: KillTable
  airKnots: Record<AirKnotMode, ChanceKnots>
  capAir: CapAirWeights
}

type ModelKind = 'before' | 'guess' | 'full'
type FitMode = 'train' | 'all' | 'air' | 'warm' | 'first-vehicle'

interface Variant {
  name: string
  model: ModelKind
  moment: Moment | null
  flag: 'operator' | 'nation'
  icons: boolean
  statshark: boolean
  kills: 'moment' | 'unknown' | null
}

interface Tally {
  n: number
  top1: number
  top3: number
  loss: number
  lumped: number
  classTop1: number
  classN: number
  classLoss: number
  coldN: number
  coldTop1: number
  coldTop3: number
  coldLoss: number
  coldClassN: number
  coldClassLoss: number
  neverN: number
  neverTop1: number
  neverTop3: number
  neverLoss: number
  stage3hN: number
  stage3hTop1: number
  stage3hLoss: number
  unreadN: number
  shark: { n: number; top1: number; loss: number }
  bins: Bins
  teams: number
  inVehicle: number
  lines: number[]
  operator: number
  setupTeams: number
  compHit: number
  compSaid: number
  comp: Bins
  air: Bins
  airLoss: number
  airBrier: number
  airHit: number
  airError: number
}

const emptyTally = (): Tally => ({
  n: 0, top1: 0, top3: 0, loss: 0, lumped: 0, classTop1: 0, classN: 0, classLoss: 0,
  coldN: 0, coldTop1: 0, coldTop3: 0, coldLoss: 0, coldClassN: 0, coldClassLoss: 0,
  neverN: 0, neverTop1: 0, neverTop3: 0, neverLoss: 0,
  stage3hN: 0, stage3hTop1: 0, stage3hLoss: 0,
  unreadN: 0, shark: { n: 0, top1: 0, loss: 0 },
  bins: emptyBins(PROB_EDGES), teams: 0, inVehicle: 0, lines: new Array<number>(9).fill(0), operator: 0,
  setupTeams: 0, compHit: 0, compSaid: 0, comp: emptyBins(COMPOSITION_EDGES), air: emptyBins(PROB_EDGES),
  airError: 0, airLoss: 0, airBrier: 0, airHit: 0,
})

function mergeTally(target: Tally, source: Tally): void {
  for (const key of [
    'n', 'top1', 'top3', 'loss', 'lumped', 'classTop1', 'classN', 'classLoss',
    'coldN', 'coldTop1', 'coldTop3', 'coldLoss', 'coldClassN', 'coldClassLoss',
    'neverN', 'neverTop1', 'neverTop3', 'neverLoss',
    'stage3hN', 'stage3hTop1', 'stage3hLoss',
    'unreadN', 'teams', 'inVehicle', 'operator', 'setupTeams', 'compHit', 'compSaid',
    'airError', 'airLoss', 'airBrier', 'airHit',
  ] as const) {
    target[key] += source[key]
  }
  target.shark.n += source.shark.n
  target.shark.top1 += source.shark.top1
  target.shark.loss += source.shark.loss
  source.lines.forEach((count, i) => { target.lines[i]! += count })
  for (const key of ['bins', 'comp', 'air'] as const) {
    source[key].forEach((bin, i) => {
      target[key][i]![0] += bin[0]
      target[key][i]![1] += bin[1]
      target[key][i]![2] += bin[2]
    })
  }
}

interface Timeline {
  spawn: number
  loss: number
  kills: { t: number; air: boolean }[]
}

function battleTimeline(
  db: DatabaseSync,
  sessionId: string,
  teamOf: ReadonlyMap<string, number>,
  classOf: (id: string) => VehicleClass,
): Map<string, Timeline> | null {
  const row = db.prepare('SELECT events_blob FROM battle_events WHERE session_id = ?').get(sessionId) as { events_blob: Uint8Array } | undefined
  if (!row) return null
  const events = decodeEventsPayload(row.events_blob) as Pick<ReplayEvents, 'units' | 'kills'>
  const first = new Map<string, { t: number; vehicle: string }>()
  for (const unit of events.units) {
    const point = unit.path[0]
    if (unit.userId === '' || !point) continue
    const known = first.get(unit.userId)
    if (!known || point.t < known.t) first.set(unit.userId, { t: point.t, vehicle: vehicleIdOfModel(unit.model) })
  }
  if (first.size === 0) return null
  const t0 = Math.min(...[...first.values()].map((spawn) => spawn.t))
  const timelines = new Map<string, Timeline>()
  for (const [userId, spawn] of first) {
    const losses = events.kills.filter((kill) => kill.victimId === userId && vehicleIdOfModel(kill.victimModel) === spawn.vehicle && kill.time >= spawn.t)
    timelines.set(userId, { spawn: (spawn.t - t0) / 1000, loss: losses.length > 0 ? (Math.min(...losses.map((kill) => kill.time)) - t0) / 1000 : Infinity, kills: [] })
  }
  for (const kill of events.kills) {
    const killer = timelines.get(kill.killerId)
    const team = teamOf.get(kill.killerId)
    if (!killer || team === undefined || teamOf.get(kill.victimId) === team) continue
    const cls = classOf(vehicleIdOfModel(kill.victimModel))
    const air = cls === 'F' || cls === 'H' || (cls === '?' && !kill.victimModel.startsWith('tankModels/'))
    killer.kills.push({ t: (kill.time - t0) / 1000, air })
  }
  return timelines
}

interface CompactTeamStat {
  f: number; h: number; t: number; l: number; aa: number
  air: number; coreIdx: number; core: string; players: number; teamWon: number
}

/**
 * 100% zero-copy SharedArrayBuffer global index (~40 MiB total shared across all 28 workers).
 * Eliminates ~10+ GiB of structuredClone duplication and boots 28 workers in <0.2 s.
 */
interface SharedGlobalIndex {
  vehList: string[]
  coreList: string[]
  stages: ScoutStage[]
  topClans: readonly (readonly [capturedAt: number, cores: readonly number[]])[]
  // Concatenated stage spawns sorted by avail per stage
  stageAvailSab: SharedArrayBuffer // Int32Array
  stageVidSab: SharedArrayBuffer // Uint16Array
  stageMeta: [number, number, number][] // [from, start, len]
  // Concatenated per-squadron-cap spawns indexed by sorted (BigInt(from) << 20n) | BigInt(coreIdx)
  sqCapKeySab: SharedArrayBuffer // BigUint64Array
  sqCapSpanSab: SharedArrayBuffer // Int32Array, stride 2: [start, len]
  sqCapAvailSab: SharedArrayBuffer // Int32Array
  sqCapVidSab: SharedArrayBuffer // Uint16Array
  // Compact team stats indexed by sorted BigInt(sessionId); stride 4 Int32 = [t1_w0, t1_w1, t2_w0, t2_w1]
  tsSessSab: SharedArrayBuffer // BigUint64Array
  tsValSab: SharedArrayBuffer // Int32Array
  // Squadron history indexed by coreIdx: span [start, len], data stride 4 [startTime, endTime, availableAt, air | (wonCode << 8)]
  sqTeamsSpanSab: SharedArrayBuffer // Int32Array
  sqTeamsDataSab: SharedArrayBuffer // Int32Array
  // Rematch meetings indexed by sorted (BigInt(myCoreIdx) << 20n) | BigInt(oppCoreIdx)
  meetPairSab: SharedArrayBuffer // BigUint64Array
  meetSpanSab: SharedArrayBuffer // Int32Array, stride 2: [start, len]
  meetDataSab: SharedArrayBuffer // Int32Array, stride 3: [endTime, availableAt, oppAir | (wonCode << 8)]
  // StatShark snapshots packed into SABs
  sharkUsers: string[] // sorted lexicographically
  sharkUserSpanSab: SharedArrayBuffer // Int32Array, stride 2: [snapStart, snapLen]
  sharkSnapSab: SharedArrayBuffer // Int32Array, stride 3: [fetchedAt, rowStart, rowLen]
  sharkRowsSab: SharedArrayBuffer // Int32Array, stride 3: [vehIdx, battles, rbBattles]
  // Candidate teams packed into SABs (chunked by CHUNK_TEAMS_EXTRACT)
  candSessSab: SharedArrayBuffer // BigUint64Array
  candMetaSab: SharedArrayBuffer // Int32Array, stride 2: [team | (train<<2) | (test<<3), startTime]
  numCands: number
  numChunks: number
}

interface CandTeam {
  idx: number
  sessionId: string
  team: number
  startTime: number
  train: boolean
  test: boolean
}

function bsearchBigU64(arr: BigUint64Array, target: bigint): number {
  let lo = 0
  let hi = arr.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const v = arr[mid]!
    if (v === target) return mid
    if (v < target) lo = mid + 1
    else hi = mid - 1
  }
  return -1
}

function bsearchStr(arr: readonly string[], target: string): number {
  let lo = 0
  let hi = arr.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const v = arr[mid]!
    if (v === target) return mid
    if (v < target) lo = mid + 1
    else hi = mid - 1
  }
  return -1
}

function packCtx5(ctx: TeamPotential5Context, out: Float32Array, off: number): void {
  out[off] = ctx.capAirMean
  out[off + 1] = ctx.hasLastTeam ? 1 : 0
  out[off + 2] = ctx.lastCounts.F
  out[off + 3] = ctx.lastCounts.H
  out[off + 4] = ctx.lastCounts.T
  out[off + 5] = ctx.lastCounts.L
  out[off + 6] = ctx.lastCounts.AA
  out[off + 7] = ctx.hasLastTeam && ctx.anchorWon === true ? 1 : 0
  out[off + 8] = ctx.hasLastTeam && ctx.anchorWon === false ? 1 : 0
  out[off + 9] = ctx.hasLastTeam && ctx.lossStreak2 ? 1 : 0
  out[off + 10] = ctx.hasLastTeam ? ctx.sharedFrac : 0
  out[off + 11] = ctx.hasLastTeam ? ctx.lastGapSec : 0
  out[off + 12] = ctx.sqAir0Rate
  out[off + 13] = ctx.sqAir4Rate
  out[off + 14] = ctx.sqAir ?? Number.NaN
  out[off + 15] = ctx.opponentAir ?? Number.NaN
  out[off + 16] = ctx.rematchOppAir ?? Number.NaN
  out[off + 17] = ctx.isTop20 ? 1 : 0
}

function unpackCtx5(rec: Float32Array, off: number): TeamPotential5Context {
  const hasLastTeam = rec[off + 1]! === 1
  const sqAirRaw = rec[off + 14]!
  const oppAirRaw = rec[off + 15]!
  const remAirRaw = rec[off + 16]!
  return {
    capAirMean: rec[off]!,
    hasLastTeam,
    lastCounts: {
      F: rec[off + 2]!,
      H: rec[off + 3]!,
      T: rec[off + 4]!,
      L: rec[off + 5]!,
      AA: rec[off + 6]!,
    },
    anchorWon: rec[off + 7]! === 1 ? true : rec[off + 8]! === 1 ? false : null,
    lossStreak2: rec[off + 9]! === 1,
    sharedFrac: rec[off + 10]!,
    lastGapSec: rec[off + 11]!,
    sqAir0Rate: rec[off + 12]!,
    sqAir4Rate: rec[off + 13]!,
    sqAir: Number.isNaN(sqAirRaw) ? null : sqAirRaw,
    opponentAir: Number.isNaN(oppAirRaw) ? null : oppAirRaw,
    rematchOppAir: Number.isNaN(remAirRaw) ? null : remAirRaw,
    isTop20: rec[off + 17]! === 1,
  }
}

// --- Work-stealing worker: handles DB-backed team streaming AND SAB numerical compute ---

interface WorkerBoot {
  kind: 'scout-known-v7'
  role: 'stream' | 'compute'
  workerId: number
  dbPath?: string
  dict?: VehicleDict
  globalIdx?: SharedGlobalIndex
  unreadLive?: boolean
  fullMoments?: boolean
  statsharkEnabled?: boolean
  // SAB handles for compute workers
  numEvents?: number
  dim?: number
  evStartSab?: SharedArrayBuffer
  evCountSab?: SharedArrayBuffer
  evChosenSab?: SharedArrayBuffer
  evFlagsSab?: SharedArrayBuffer
  featsSab?: SharedArrayBuffer
  recSab?: SharedArrayBuffer
  ctrlSab?: SharedArrayBuffer
  paramSab?: SharedArrayBuffer
  gradOutSab?: SharedArrayBuffer
}

async function runStreamWorker(boot: WorkerBoot): Promise<void> {
  const dict = await attachVehicleRatingHistory(boot.dict!)
  const g = boot.globalIdx!
  const db = new DatabaseSync(boot.dbPath!, { readOnly: true })
  db.exec('PRAGMA busy_timeout = 5000;')
  db.exec('PRAGMA mmap_size = 1073741824;')
  db.exec('PRAGMA cache_size = -4096;')

  const classOf = (id: string): VehicleClass => dict[id]?.cls ?? '?'
  const nationOf = (id: string): string => dict[id]?.country ?? '?'
  const battleBrOf = (battle: ScoutBattle) => vehicleBrOf(dict, battle.startTime, battle.gameVersion)
  const isPremiumOf = (id: string): boolean => dict[id]?.modificationsIncluded === true
  const info = (id: string) => ({ nation: nationOf(id), cls: classOf(id) })
  const flagsOf = dictionaryFlags(dict)
  const operatorFlag = (id: string) => flagsOf(id)?.operator ?? dict[id]?.country ?? '?'

  const stages = g.stages
  const vehList = g.vehList
  const coreList = g.coreList
  const stageAvail = new Int32Array(g.stageAvailSab)
  const stageVid = new Uint16Array(g.stageVidSab)
  const stageMeta = new Map<number, [number, number]>()
  for (const [from, start, len] of g.stageMeta) stageMeta.set(from, [start, len])
  const sqCapKeys = new BigUint64Array(g.sqCapKeySab)
  const sqCapSpan = new Int32Array(g.sqCapSpanSab)
  const sqCapAvail = new Int32Array(g.sqCapAvailSab)
  const sqCapVid = new Uint16Array(g.sqCapVidSab)
  const tsSess = new BigUint64Array(g.tsSessSab)
  const tsVal = new Int32Array(g.tsValSab)
  const sqTeamsSpan = new Int32Array(g.sqTeamsSpanSab)
  const sqTeamsData = new Int32Array(g.sqTeamsDataSab)
  const meetPairs = new BigUint64Array(g.meetPairSab)
  const meetSpan = new Int32Array(g.meetSpanSab)
  const meetData = new Int32Array(g.meetDataSab)
  const sharkUsers = g.sharkUsers
  const sharkUserSpan = new Int32Array(g.sharkUserSpanSab)
  const sharkSnap = new Int32Array(g.sharkSnapSab)
  const sharkRows = new Int32Array(g.sharkRowsSab)
  const candSess = new BigUint64Array(g.candSessSab)
  const candMeta = new Int32Array(g.candMetaSab)
  const numCands = g.numCands
  const numChunks = g.numChunks

  const getChunkCands = (ci: number, predicate: (idx: number, train: boolean, test: boolean) => boolean): CandTeam[] => {
    const i0 = ci * CHUNK_TEAMS_EXTRACT
    const i1 = Math.min(numCands, i0 + CHUNK_TEAMS_EXTRACT)
    const out: CandTeam[] = []
    for (let i = i0; i < i1; i += 1) {
      const m0 = candMeta[i * 2]!
      const train = (m0 & 4) !== 0
      const test = (m0 & 8) !== 0
      if (!predicate(i, train, test)) continue
      out.push({
        idx: i,
        sessionId: candSess[i]!.toString(),
        team: m0 & 3,
        startTime: candMeta[i * 2 + 1]!,
        train,
        test,
      })
    }
    return out
  }

  const getTeamStat = (sessionId: string, team: number): CompactTeamStat | null => {
    const idx = bsearchBigU64(tsSess, BigInt(sessionId))
    if (idx < 0) return null
    const off = idx * 4 + (team === 2 ? 2 : 0)
    const w0 = tsVal[off]!
    const players = (w0 >>> 18) & 0xff
    if (players === 0) return null
    const w1 = tsVal[off + 1]!
    const coreIdx = w0 & 0x3ffff
    const f = w1 & 31
    const h = (w1 >>> 5) & 31
    return {
      f,
      h,
      t: (w1 >>> 10) & 31,
      l: (w1 >>> 15) & 31,
      aa: (w1 >>> 20) & 31,
      air: f + h,
      coreIdx,
      core: coreList[coreIdx] ?? '',
      players,
      teamWon: (w0 >>> 26) & 3,
    }
  }

  const spanSpawnsUpTo = (avail: Int32Array, vid: Uint16Array, start: number, len: number, now: number): Map<string, number> => {
    const out = new Map<string, number>()
    if (len === 0) return out
    let lo = 0
    let hi = len
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (avail[start + mid]! < now) lo = mid + 1
      else hi = mid
    }
    for (let i = 0; i < lo; i += 1) {
      const v = vehList[vid[start + i]!]!
      out.set(v, (out.get(v) ?? 0) + 1)
    }
    return out
  }

  const stageSpawnsUpTo = (from: number, now: number): Map<string, number> => {
    const span = stageMeta.get(from)
    return span ? spanSpawnsUpTo(stageAvail, stageVid, span[0], span[1], now) : new Map()
  }

  const sqCapSpawnsUpTo = (from: number, coreIdx: number, now: number): Map<string, number> | undefined => {
    if (coreIdx <= 0) return undefined
    const k = (BigInt(from) << 20n) | BigInt(coreIdx)
    const idx = bsearchBigU64(sqCapKeys, k)
    if (idx < 0) return undefined
    return spanSpawnsUpTo(sqCapAvail, sqCapVid, sqCapSpan[idx * 2]!, sqCapSpan[idx * 2 + 1]!, now)
  }

  const priorCapCache = new Map<string, Map<string, number>>()
  const priorCapFor = (stage: ScoutStage, now: number): Map<string, number> | undefined => {
    const capFrom = periodBounds(stage).from
    const key = `${capFrom}:${Math.floor(now / 300)}`
    const cached = priorCapCache.get(key)
    if (cached) return cached.size > 0 ? cached : undefined
    const merged = new Map<string, number>()
    for (const period of priorStagePeriods(stages, stage, now)) {
      const w = period.exact ? 1 : 0.6
      for (const [vehicle, count] of stageSpawnsUpTo(period.from, now)) {
        merged.set(vehicle, (merged.get(vehicle) ?? 0) + count * w)
      }
    }
    if (priorCapCache.size >= 256) priorCapCache.clear()
    priorCapCache.set(key, merged)
    return merged.size > 0 ? merged : undefined
  }

  const sharkSnapCache = new Map<number, { battles: Map<string, number>; rbBattles: Map<string, number> }>()
  const sharkAt = (userId: string, now: number) => {
    if (sharkUsers.length === 0) return null
    const uIdx = bsearchStr(sharkUsers, userId)
    if (uIdx < 0) return null
    const snapStart = sharkUserSpan[uIdx * 2]!
    const snapLen = sharkUserSpan[uIdx * 2 + 1]!
    let bestSnap = -1
    let bestFetched = 0
    for (let i = 0; i < snapLen; i += 1) {
      const sIdx = snapStart + i
      const fetchedAt = sharkSnap[sIdx * 3]!
      if (fetchedAt >= now) break
      bestSnap = sIdx
      bestFetched = fetchedAt
    }
    if (bestSnap < 0) return null
    let cached = sharkSnapCache.get(bestSnap)
    if (!cached) {
      if (sharkSnapCache.size > 2048) sharkSnapCache.clear()
      const rowStart = sharkSnap[bestSnap * 3 + 1]!
      const rowLen = sharkSnap[bestSnap * 3 + 2]!
      const battles = new Map<string, number>()
      const rbBattles = new Map<string, number>()
      for (let i = 0; i < rowLen; i += 1) {
        const off = (rowStart + i) * 3
        const v = vehList[sharkRows[off]!]!
        battles.set(v, sharkRows[off + 1]!)
        const rb = sharkRows[off + 2]!
        if (rb > 0) rbBattles.set(v, rb)
      }
      cached = { battles, rbBattles }
      sharkSnapCache.set(bestSnap, cached)
    }
    return { battles: cached.battles, rbBattles: cached.rbBattles, fresh: bestFetched >= now - STATSHARK_FRESH_SEC }
  }

  const recentMeeting = (myCoreIdx: number, oppCoreIdx: number, now: number): { oppAir: number; won: boolean | null } | null => {
    if (myCoreIdx <= 0 || oppCoreIdx <= 0) return null
    const idx = bsearchBigU64(meetPairs, (BigInt(myCoreIdx) << 20n) | BigInt(oppCoreIdx))
    if (idx < 0) return null
    const start = meetSpan[idx * 2]!
    const len = meetSpan[idx * 2 + 1]!
    let lo = 0
    let hi = len
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (meetData[(start + mid) * 3]! <= now) lo = mid + 1
      else hi = mid
    }
    for (let i = lo - 1; i >= 0; i -= 1) {
      const off = (start + i) * 3
      const endTime = meetData[off]!
      if (endTime < now - 3 * 3600) break
      const availableAt = meetData[off + 1]!
      if (availableAt > now) continue
      const packed = meetData[off + 2]!
      const wonCode = (packed >>> 8) & 3
      return { oppAir: packed & 0xff, won: wonCode === 2 ? true : wonCode === 1 ? false : null }
    }
    return null
  }

  const opponentAirAt = (oppCoreIdx: number, now: number): number | null => {
    if (oppCoreIdx <= 0) return null
    const start = sqTeamsSpan[oppCoreIdx * 2]!
    const len = sqTeamsSpan[oppCoreIdx * 2 + 1]!
    if (len === 0) return null
    const minEnd = now - ALLY_AIR_SEC
    let lo = 0
    let hi = len
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (sqTeamsData[(start + mid) * 4 + 1]! < minEnd) lo = mid + 1
      else hi = mid
    }
    const recent: { endTime: number; air: number }[] = []
    for (let i = lo; i < len; i += 1) {
      const off = (start + i) * 4
      const endTime = sqTeamsData[off + 1]!
      if (endTime > now) break
      if (sqTeamsData[off + 2]! <= now) recent.push({ endTime, air: sqTeamsData[off + 3]! & 0xff })
    }
    return opponentAir(recent)
  }

  const sqTeamStatsAt = (myCoreIdx: number, capFrom: number, now: number, anchorEnd: number | null, anchorWon: boolean | null): ScoutSquadronTeamStats | undefined => {
    if (myCoreIdx <= 0) return undefined
    const start = sqTeamsSpan[myCoreIdx * 2]!
    const len = sqTeamsSpan[myCoreIdx * 2 + 1]!
    if (len === 0) return undefined
    // Binary search for upper bound endTime <= now
    let lo = 0
    let hi = len
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (sqTeamsData[(start + mid) * 4 + 1]! <= now) lo = mid + 1
      else hi = mid
    }
    const recentAir: number[] = []
    let lossStreak2 = false
    let foundPrevForStreak = anchorEnd === null || anchorWon !== false
    for (let i = lo - 1; i >= 0; i -= 1) {
      const off = (start + i) * 4
      const startTime = sqTeamsData[off]!
      const endTime = sqTeamsData[off + 1]!
      if (endTime < capFrom - 3600) break
      if (startTime < capFrom || sqTeamsData[off + 2]! > now) continue
      const packed = sqTeamsData[off + 3]!
      if (recentAir.length < 20) recentAir.push(packed & 0xff)
      if (!foundPrevForStreak && endTime < anchorEnd!) {
        lossStreak2 = ((packed >>> 8) & 3) === 1
        foundPrevForStreak = true
      }
      if (recentAir.length >= 20 && foundPrevForStreak) break
    }
    let air0Rate = 0
    let air4Rate = 0
    let airMean: number | null = null
    if (recentAir.length >= 3) {
      let sAir = 0, s0 = 0, s4 = 0
      for (const air of recentAir) {
        sAir += air
        if (air === 0) s0 += 1
        else if (air >= 4) s4 += 1
      }
      air0Rate = s0 / recentAir.length
      air4Rate = s4 / recentAir.length
      airMean = sAir / recentAir.length
    }
    let firstFuture = g.topClans.length
    let firstPossible = 0
    while (firstPossible < firstFuture) {
      const mid = (firstPossible + firstFuture) >>> 1
      if (g.topClans[mid]![0] < now) firstPossible = mid + 1
      else firstFuture = mid
    }
    return { air0Rate, air4Rate, airMean, lossStreak2, isTop20: g.topClans[firstPossible - 1]?.[1].includes(myCoreIdx) ?? false }
  }

  const qTeamRoster = db.prepare(`
    SELECT bp.user_id, bp.bot_user_id, bp.nick, bp.vehicle, bp.clan_tag
    FROM battle_players bp
    WHERE bp.session_id = ? AND bp.team = ? AND bp.played_vehicles IS NOT NULL AND ${SCOUT_HUMAN_SQUADRON}
  `)
  const qPlayerHist = db.prepare(`
    SELECT bp.session_id, bp.team, bp.user_id, bp.nick,
           CASE WHEN bp.played_vehicles IS NOT NULL THEN bp.vehicle END AS vehicle, bp.vehicles,
           bp.kills, bp.ground_kills, bp.deaths, b.team_won, b.start_time, b.duration_sec, b.ingested_at, b.game_version
    FROM battle_players bp JOIN battles b ON b.session_id = bp.session_id
    WHERE bp.user_id = ? AND b.start_time >= ? AND b.start_time < ? AND b.duration_sec > 0
      AND ${SCOUT_HUMAN_SQUADRON}
    ORDER BY b.start_time
  `)

  interface HistRow {
    key: string; sessionId: string; team: number; userId: string; nick: string
    vehicle: string | null; lineup: string[]; startTime: number; endTime: number; availableAt: number
    gameVersion: string | undefined
    won: boolean | null; diedNoKills: boolean; hotHand: boolean; airKill: boolean
  }
  interface LoadedRosterRow {
    userId: string; botUserId: string | null; nick: string; vehicle: string; core: string
  }
  interface RosterQueryRow {
    user_id: string; bot_user_id: string | null; nick: string; vehicle: string | null; clan_tag: string
  }

  /** Loads all chunk rosters + indexed player histories for one small chunk (zero duplicate scans). */
  const loadChunk = (chunk: CandTeam[]) => {
    const minStart = chunk[0]!.startTime
    const maxStart = chunk[chunk.length - 1]!.startTime
    const chunkTeams: {
      cand: CandTeam; roster: LoadedRosterRow[]; oppRoster: LoadedRosterRow[]
      order: LoadedRosterRow[]; oppOrder: LoadedRosterRow[]; place: Map<string, number>
    }[] = []
    const chunkPlayers = new Set<string>()
    for (const cand of chunk) {
      const rows = qTeamRoster.all(cand.sessionId, cand.team) as unknown as RosterQueryRow[]
      if (rows.length !== TEAM_SIZE || rows.some((r) => !r.vehicle)) continue
      const roster: LoadedRosterRow[] = rows.map((r) => ({
        userId: r.user_id, botUserId: r.bot_user_id, nick: r.nick, vehicle: r.vehicle!, core: core(r.clan_tag),
      }))
      const oppRows = qTeamRoster.all(cand.sessionId, cand.team === 1 ? 2 : 1) as unknown as RosterQueryRow[]
      const oppRoster: LoadedRosterRow[] = oppRows
        .filter((r) => r.vehicle !== null)
        .map((r) => ({ userId: r.user_id, botUserId: r.bot_user_id, nick: r.nick, vehicle: r.vehicle!, core: core(r.clan_tag) }))
      const order = [...roster].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0))
      const oppOrder = [...oppRoster].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0))
      const place = new Map(order.map((r, i) => [r.userId, i]))
      chunkTeams.push({ cand, roster, oppRoster, order, oppOrder, place })
      for (const r of roster) chunkPlayers.add(r.userId)
    }
    const pHist = new Map<string, HistRow[]>()
    const lineupCache = new Map<string, string[]>()
    const histFrom = Math.max(0, minStart - Math.max(BACKGROUND_SEC, 180 * 86_400))
    for (const uid of chunkPlayers) {
      const rows = qPlayerHist.all(uid, histFrom, maxStart) as {
        session_id: string; team: number; user_id: string; nick: string; vehicle: string | null; vehicles: string
        kills: number; ground_kills: number; deaths: number; team_won: number; start_time: number; duration_sec: number; ingested_at: number
        game_version: string | null
      }[]
      const list: HistRow[] = new Array(rows.length)
      for (let i = 0; i < rows.length; i += 1) {
        const r = rows[i]!
        const endTime = r.start_time + r.duration_sec
        const availableAt = Math.max(endTime, r.ingested_at)
        let lu = lineupCache.get(r.vehicles)
        if (!lu) { lu = JSON.parse(r.vehicles) as string[]; lineupCache.set(r.vehicles, lu) }
        list[i] = {
          key: `${r.session_id}:${r.team}`, sessionId: r.session_id, team: r.team, userId: r.user_id, nick: r.nick,
          vehicle: r.vehicle, lineup: lu, startTime: r.start_time, endTime, availableAt,
          gameVersion: r.game_version ?? undefined,
          won: r.team_won > 0 ? r.team_won === r.team : null,
          diedNoKills: r.deaths > 0 && r.kills + r.ground_kills === 0,
          hotHand: r.kills + r.ground_kills >= 2,
          airKill: r.kills > 0,
        }
      }
      pHist.set(uid, list)
    }
    return { chunkTeams, pHist }
  }

  /** Builds complete per-team inputs matching production `scout/report.ts` identically. */
  const buildTeamBundle = (
    ct: ReturnType<typeof loadChunk>['chunkTeams'][number],
    pHist: Map<string, HistRow[]>,
    capCache: { key: string; map: Map<string, number>; total: number },
  ) => {
    const start = ct.cand.startTime
    const now = start + QUERY_DELAY_SEC
    const stage = recommendedStageAt(stages, now)
    if (!stage) return null
    const capFrom = periodBounds(stage).from
    // 5-minute bucket cache for global capSpawns inside a chronological chunk (fast & exact within <0.2%).
    const capKey = `${capFrom}:${Math.floor(now / 300)}`
    if (capCache.key !== capKey) {
      capCache.key = capKey
      capCache.map = stageSpawnsUpTo(capFrom, now)
      let tot = 0
      for (const c of capCache.map.values()) tot += c
      capCache.total = tot
    }
    const rawCapSpawns = capCache.map
    const priorCapSpawns = capCache.total < PRIOR_CAP_BLEND_THRESHOLD ? priorCapFor(stage, now) : undefined
    const lookup = vehicleBrOf(dict, now)
    const brOf = (id: string) => lookup(id) ?? null
    const effectiveCapSpawns = blendPriorCapSpawns(rawCapSpawns, priorCapSpawns, stage.maxBr, brOf)
    if (effectiveCapSpawns.size === 0) return null

    const myStat = getTeamStat(ct.cand.sessionId, ct.cand.team)
    const oppStat = getTeamStat(ct.cand.sessionId, ct.cand.team === 1 ? 2 : 1)
    const myCoreIdx = myStat?.coreIdx ?? 0
    const oppCoreIdx = oppStat?.coreIdx ?? 0
    const oppCore = oppStat?.core ?? ''
    const oppAirVal = opponentAirAt(oppCoreIdx, now)
    const rematch = recentMeeting(myCoreIdx, oppCoreIdx, now)
    const sqCap = sqCapSpawnsUpTo(capFrom, myCoreIdx, now)

    const prevPeriods = previousCapPeriods(stages, stage, now + 1)
    const bySession = new Map<string, ScoutBattle & { players: ScoutBattle['players'][number][] }>()
    const backgrounds = new Map<string, PlayerBackground>()
    const plainBackgrounds = new Map<string, PlayerBackground>()
    const previousCap = new Map<string, PreviousCapUsage>()
    const seenAtCap = new Map<string, Set<string>>()
    const knownPlayers = new Set<string>()
    for (const member of ct.roster) {
      const bgRows: { vehicle: string | null; lineup: readonly string[]; startTime: number; cap: number | null }[] = []
      const past: HistRow[] = []
      const seen = new Set<string>()
      for (const row of pHist.get(member.userId) ?? []) {
        if (row.startTime >= start) break
        if (row.availableAt >= now) continue
        if (prevPeriods.some((p) => row.startTime >= p.from && row.startTime < p.to)) past.push(row)
        if (row.startTime < now - BACKGROUND_SEC) continue
        bgRows.push({ vehicle: row.vehicle, lineup: row.lineup, startTime: row.startTime, cap: stageAt(stages, row.startTime)?.maxBr ?? null })
        if (row.startTime < now - IMAGE_HISTORY_SEC) continue
        let b = bySession.get(row.key)
        if (!b) {
          const ownS = getTeamStat(row.sessionId, row.team)
          const oppS = getTeamStat(row.sessionId, row.team === 1 ? 2 : 1)
          b = {
            sessionId: row.key, startTime: row.startTime, endTime: row.endTime, availableAt: row.availableAt,
            gameVersion: row.gameVersion,
            won: row.won, players: [],
            ...(oppS ? { oppAir: oppS.air, oppCore: oppS.core || null } : {}),
            ...(ownS && ownS.players >= 6 ? { teamAir: ownS.air, teamAA: ownS.aa } : {}),
            ...(ownS && ownS.players === TEAM_SIZE ? { teamCounts: { F: ownS.f, H: ownS.h, T: ownS.t, L: ownS.l, AA: ownS.aa } } : {}),
          }
          bySession.set(row.key, b)
        }
        b.players.push({
          userId: row.userId, nick: row.nick, vehicle: row.vehicle, lineup: row.lineup,
          diedNoKills: row.diedNoKills, hotHand: row.hotHand, airKill: row.airKill,
        })
        if (row.startTime >= capFrom && row.vehicle) {
          seen.add(row.vehicle)
          for (const lv of row.lineup) seen.add(lv)
        }
      }
      const plain = playerBackground(bgRows, info, null, false, { now, targetCap: stage.maxBr })
      if (past.length > 0) previousCap.set(member.userId, previousCapUsage(past, classOf))
      const shark = boot.statsharkEnabled ? sharkAt(member.userId, now) : null
      plainBackgrounds.set(member.userId, plain)
      backgrounds.set(member.userId, shark ? { ...plain, battles: shark.battles, rbBattles: shark.rbBattles, battlesFresh: shark.fresh } : plain)
      seenAtCap.set(member.userId, seen)
      if (bgRows.length > 0) knownPlayers.add(member.userId)
    }

    const battles = [...bySession.values()].sort((a, b) => a.endTime - b.endTime || a.startTime - b.startTime)
    const teamIds = new Set(ct.roster.map((r) => r.userId))
    let anchor: ScoutBattle | null = null
    let anchorCount = 0
    let group: ScoutBattle | null = null
    let groupCount = 0
    const groupSessionIds = new Set<string>()
    for (const b of battles) {
      const cnt = b.players.filter((p) => teamIds.has(p.userId)).length
      if (cnt >= 2 && cnt >= anchorCount) { anchor = b; anchorCount = cnt }
      if (cnt >= GROUP_MIN_SHARED) { group = b; groupCount = cnt; groupSessionIds.add(b.sessionId) }
    }
    if (group) { anchor = group; anchorCount = groupCount }
    const sqTeamStats = sqTeamStatsAt(myCoreIdx, capFrom, now, anchor?.endTime ?? null, anchor?.won ?? null)

    return {
      start, now, stage, capFrom, rawCapSpawns, priorCapSpawns, effectiveCapSpawns, brOf,
      sqCap, sqTeamStats, oppAirVal, oppCore, rematch, battles,
      backgrounds, plainBackgrounds, previousCap, seenAtCap, knownPlayers,
      anchor, anchorCount, groupSessionIds,
    }
  }

  let lastTimeline: { sessionId: string; value: Map<string, Timeline> | null } | undefined
  const timelineOf = (ct: ReturnType<typeof loadChunk>['chunkTeams'][number]) => {
    // Both sides of the same replay share one decoded timeline.
    if (lastTimeline?.sessionId === ct.cand.sessionId) return lastTimeline.value
    const teamOf = new Map<string, number>()
    for (const r of ct.roster) { teamOf.set(r.userId, ct.cand.team); if (r.botUserId) teamOf.set(r.botUserId, ct.cand.team) }
    const oppT = ct.cand.team === 1 ? 2 : 1
    for (const r of ct.oppRoster) { teamOf.set(r.userId, oppT); if (r.botUserId) teamOf.set(r.botUserId, oppT) }
    const value = battleTimeline(db, ct.cand.sessionId, teamOf, classOf)
    lastTimeline = { sessionId: ct.cand.sessionId, value }
    return value
  }

  const inVehicleAt = (times: Map<string, Timeline> | null, row: LoadedRosterRow, moment: Moment): boolean => {
    if (moment === 'all') return true
    const time = times?.get(row.botUserId ?? row.userId)
    return time !== undefined && time.spawn <= moment && time.loss > moment
  }

  const columnsAt = (times: Map<string, Timeline> | null, row: LoadedRosterRow, moment: number): KillColumns => {
    const kills = times?.get(row.botUserId ?? row.userId)?.kills ?? []
    let air = 0, ground = 0
    for (const k of kills) {
      if (k.t > moment) continue
      if (k.air) air += 1
      else ground += 1
    }
    return { air, ground, captures: null }
  }

  const evidenceAt = (
    ct: ReturnType<typeof loadChunk>['chunkTeams'][number],
    times: Map<string, Timeline> | null,
    moment: Moment | null,
    flag: 'operator' | 'nation',
    icons: boolean,
    capSpawns?: ReadonlyMap<string, number>,
  ): FlagEvidence | undefined | null => {
    if (moment === null) return undefined
    if (moment !== 'all' && !times) return null
    const flagOf = flag === 'operator' ? operatorFlag : nationOf
    const line: string[] = []
    for (const row of ct.order) {
      const icon = flagOf(row.vehicle)
      if (inVehicleAt(times, row, moment) && !line.includes(icon)) line.push(icon)
    }
    const capPrior = capSpawns && capSpawns.size > 0 ? capFlagPrior(capSpawns, flagsOf) : null
    let operatorPrior: number | undefined
    if (ct.oppOrder.length > 0 && capPrior) {
      const allyLine: string[] = []
      for (const row of ct.oppOrder) {
        const icon = flagOf(row.vehicle)
        if (inVehicleAt(times, row, moment) && !allyLine.includes(icon)) allyLine.push(icon)
      }
      if (allyLine.length > 0) {
        operatorPrior = inferOperatorPriorFromAllyFlags(allyLine.map((icon) => [{ icon, likelihood: 1 }]), capPrior)
      }
    }
    return {
      flags: line.map((icon) => [{ icon, likelihood: 1 }]),
      seats: ct.roster.map((row) => ({
        place: ct.place.get(row.userId)!,
        inVehicle: !icons ? null : inVehicleAt(times, row, moment) ? IN_VEHICLE_WITHOUT_ICON : IN_VEHICLE_WITH_ICON,
      })),
      flagsOf,
      operatorPrior,
      capFlagPrior: capPrior,
    }
  }

  const makePrediction = (
    ct: ReturnType<typeof loadChunk>['chunkTeams'][number],
    b: NonNullable<ReturnType<typeof buildTeamBundle>>,
    times: Map<string, Timeline> | null,
    model: ModelKind,
    flags: FlagEvidence | undefined,
    weights: KnownWeights,
    withShark = true,
    kills: { moment: number; known: boolean } | null = null,
  ): KnownTeamPrediction => {
    const recognised = boot.unreadLive ? ct.roster.filter((r) => b.knownPlayers.has(r.userId)) : ct.roster
    const unread = boot.unreadLive ? ct.roster.filter((r) => !b.knownPlayers.has(r.userId)) : []
    const seatOf = flags && new Map(ct.roster.map((r, i) => [r.userId, flags.seats[i]!]))
    const base: KnownTeamInput = {
      players: recognised.map((r) => ({ userId: r.userId, nick: r.nick })),
      unknownPlayers: unread.length,
      battles: b.battles,
      now: b.now,
      stages,
      classOf,
      brOf: b.brOf,
      battleBrOf,
      flags: flags && seatOf ? { ...flags, seats: [...recognised, ...unread].map((r) => seatOf.get(r.userId)!) } : flags,
      ...(kills ? {
        kills: recognised.map((r) => columnsAt(times, r, kills.moment)),
        unknownKills: unread.map((r) => columnsAt(times, r, kills.moment)),
        killMoment: kills.known ? kills.moment : null,
      } : {}),
    }
    const noKnots = { flags: [], noFlags: [], flagsAllIn: [] }
    if (model === 'before') {
      return predictKnownTeam({
        ...base,
        nationOf,
        weights: { vehicle: VEHICLE_WEIGHTS, vehicleNeural: null, teamPotential: null, teamPotential5: null, setup: SQUADRON_SETUP, airKnots: noKnots },
      })
    }
    const guess: KnownTeamInput = {
      ...base,
      capSpawns: b.rawCapSpawns,
      priorCapSpawns: b.priorCapSpawns,
      sqCapSpawns: b.sqCap,
      sqTeamStats: b.sqTeamStats,
      backgrounds: withShark ? b.backgrounds : b.plainBackgrounds,
      previousCap: b.previousCap,
      nationOf,
      isPremiumOf,
    }
    if (model === 'guess') {
      return predictKnownTeam({
        ...guess,
        weights: {
          vehicle: weights.vehicle,
          vehicleNeural: weights.vehicleNeural,
          newVehicle: weights.newVehicle,
          newVehicleNeural: weights.newVehicleNeural,
          teamPotential: null,
          teamPotential5: null,
          setup: SQUADRON_SETUP,
          airKnots: noKnots,
        },
      })
    }
    return predictKnownTeam({
      ...guess,
      opponentAir: b.oppAirVal,
      opponentCore: b.oppCore || null,
      rematch: b.rematch,
      weights,
    })
  }

  parentPort!.on('message', (msg: any) => {
    const capCache = { key: '', map: new Map<string, number>(), total: 0 }
    if (msg.op === 'extractWarm') {
      const ctrl = new Int32Array(msg.ctrlSab)
      const evStart = new Int32Array(msg.evStartSab)
      const evCount = new Uint16Array(msg.evCountSab)
      const evChosen = new Uint16Array(msg.evChosenSab)
      const evFlags = new Uint8Array(msg.evFlagsSab) // bit0: train, bit1: afterBreak
      const feats = new Float32Array(msg.featsSab)
      const maxEvents: number = msg.maxEvents
      const maxRows: number = msg.maxRows
      const trainStride: number = msg.trainStride
      const testStride: number = msg.testStride
      while (true) {
        const ci = Atomics.add(ctrl, 0, 1)
        if (ci >= numChunks) break
        const filtered = getChunkCands(ci, (idx, train, test) => (train && idx % trainStride === 0) || (test && testStride > 0 && idx % testStride === 0))
        if (filtered.length === 0) continue
        const { chunkTeams, pHist } = loadChunk(filtered)
        for (const ct of chunkTeams) {
          const b = buildTeamBundle(ct, pHist, capCache)
          if (!b) continue
          const capShares = capClassShares(b.effectiveCapSpawns, classOf)
          const histories = vehicleHistories(b.battles, b.stage, b.now, battleBrOf)
          const baseAir = capShares.F + capShares.H
          const baseAA = capShares.AA
          const pAirEst = new Float64Array(TEAM_SIZE)
          const pAAEst = new Float64Array(TEAM_SIZE)
          let totAirEst = 0, totAAEst = 0
          for (let i = 0; i < TEAM_SIZE; i += 1) {
            const own = histories.get(ct.roster[i]!.userId)
            if (own && own.length > 0) {
              const last = own[own.length - 1]!
              const c = classOf(last.vehicle)
              const stick = Math.max(0, b.now - last.endTime) <= SESSION_GAP_SEC ? 0.8 : 0.5
              pAirEst[i] = (c === 'F' || c === 'H' ? stick : 0) + (1 - stick) * baseAir
              pAAEst[i] = (c === 'AA' ? stick : 0) + (1 - stick) * baseAA
            } else {
              pAirEst[i] = baseAir; pAAEst[i] = baseAA
            }
            totAirEst += pAirEst[i]!; totAAEst += pAAEst[i]!
          }
          const anchorFresh = b.anchor !== null && Math.max(0, b.now - b.anchor.endTime) <= SESSION_GAP_SEC
          const anchorMemberSet = new Set(b.anchor ? b.anchor.players.map((p) => p.userId) : [])
          const anchorLost = anchorFresh && b.anchor!.won === false
          const anchorTeamAir = b.anchor?.teamCounts ? b.anchor.teamCounts.F + b.anchor.teamCounts.H : (b.anchor?.teamAir ?? -1)
          const anchorTeamAA = b.anchor?.teamCounts ? b.anchor.teamCounts.AA : (b.anchor?.teamAA ?? -1)
          let vacantAir = 0, vacantAA = 0
          if (anchorFresh && b.anchor && anchorTeamAir >= 0 && anchorTeamAA >= 0 && b.anchorCount >= 4 && b.anchorCount <= 7) {
            const teamIds = new Set(ct.roster.map((r) => r.userId))
            let presAir = 0, presAA = 0
            for (const p of b.anchor.players) {
              if (!teamIds.has(p.userId) || !p.vehicle) continue
              const c = classOf(p.vehicle)
              if (c === 'F' || c === 'H') presAir += 1
              else if (c === 'AA') presAA += 1
            }
            vacantAir = Math.max(0, anchorTeamAir - presAir)
            vacantAA = Math.max(0, anchorTeamAA - presAA)
          }
          for (let idx = 0; idx < TEAM_SIZE; idx += 1) {
            const member = ct.roster[idx]!
            const own = histories.get(member.userId) ?? []
            if (own.length === 0) continue
            const isSub = anchorFresh && b.anchorCount >= 4 && b.anchorCount <= 7 && !anchorMemberSet.has(member.userId)
            const vf = vehicleChoiceFeatures(own, b.now, {
              classOf, nationOf, opponentAir: b.oppAirVal, opponentCore: b.oppCore || null, rematch: b.rematch,
              capSpawns: b.effectiveCapSpawns, sqCapSpawns: b.sqCap,
              background: b.backgrounds.get(member.userId) ?? null,
              previousCap: b.previousCap.get(member.userId),
              maxBr: b.stage.maxBr, brOf: b.brOf, isPremiumOf,
              groupSessionIds: b.groupSessionIds,
              playerInAnchor: anchorFresh && anchorMemberSet.has(member.userId),
              isSub,
              teammateAir: totAirEst - pAirEst[idx]!,
              teammateAA: totAAEst - pAAEst[idx]!,
              vacantAir, vacantAA, anchorLost, anchorTeamAir,
              anchorSharedFrac: anchorFresh ? b.anchorCount / TEAM_SIZE : 0,
            })
            if (!vf) continue
            const K = vf.rows.length + 1
            const evIdx = Atomics.add(ctrl, 1, 1)
            const rowOff = Atomics.add(ctrl, 2, K)
            if (evIdx >= maxEvents || rowOff + K > maxRows) continue
            evStart[evIdx] = rowOff
            evCount[evIdx] = K
            const chIdx = vf.vehicles.indexOf(member.vehicle)
            evChosen[evIdx] = chIdx >= 0 ? chIdx : vf.rows.length
            evFlags[evIdx] = (ct.cand.train ? 1 : 0) | (vf.afterBreak ? 2 : 0)
            for (let r = 0; r < vf.rows.length; r += 1) feats.set(vf.rows[r]!, (rowOff + r) * VEHICLE_DIM)
            feats.set(vf.unseenRow, (rowOff + vf.rows.length) * VEHICLE_DIM)
          }
        }
      }
      parentPort!.postMessage(1)
    } else if (msg.op === 'extractNew') {
      const ctrl = new Int32Array(msg.ctrlSab)
      const evStart = new Int32Array(msg.evStartSab)
      const evCount = new Uint16Array(msg.evCountSab)
      const evChosen = new Uint16Array(msg.evChosenSab)
      const evFlags = new Uint8Array(msg.evFlagsSab) // bit0: train, bit1: isCold
      const feats = new Float32Array(msg.featsSab)
      const maxEvents: number = msg.maxEvents
      const maxRows: number = msg.maxRows
      const sampleStride: number = msg.sampleStride
      while (true) {
        const ci = Atomics.add(ctrl, 0, 1)
        if (ci >= numChunks) break
        const chunk = getChunkCands(ci, (_idx, train) => train)
        if (chunk.length === 0) continue
        const { chunkTeams, pHist } = loadChunk(chunk)
        for (const ct of chunkTeams) {
          const b = buildTeamBundle(ct, pHist, capCache)
          if (!b) continue
          let anyUnfamiliar = false
          for (const member of ct.roster) {
            if (!b.seenAtCap.get(member.userId)!.has(member.vehicle)) { anyUnfamiliar = true; break }
          }
          if (!anyUnfamiliar) continue
          const capShares = capClassShares(b.effectiveCapSpawns, classOf)
          const histories = vehicleHistories(b.battles, b.stage, b.now, battleBrOf)
          const baseAir = capShares.F + capShares.H
          const baseAA = capShares.AA
          const pAirEst = new Float64Array(TEAM_SIZE)
          const pAAEst = new Float64Array(TEAM_SIZE)
          let totAirEst = 0, totAAEst = 0
          for (let i = 0; i < TEAM_SIZE; i += 1) {
            const own = histories.get(ct.roster[i]!.userId)
            if (own && own.length > 0) {
              const last = own[own.length - 1]!
              const c = classOf(last.vehicle)
              const stick = Math.max(0, b.now - last.endTime) <= SESSION_GAP_SEC ? 0.8 : 0.5
              pAirEst[i] = (c === 'F' || c === 'H' ? stick : 0) + (1 - stick) * baseAir
              pAAEst[i] = (c === 'AA' ? stick : 0) + (1 - stick) * baseAA
            } else {
              pAirEst[i] = baseAir; pAAEst[i] = baseAA
            }
            totAirEst += pAirEst[i]!; totAAEst += pAAEst[i]!
          }
          const anchorFresh = b.anchor !== null && Math.max(0, b.now - b.anchor.endTime) <= SESSION_GAP_SEC
          const anchorMemberSet = new Set(b.anchor ? b.anchor.players.map((p) => p.userId) : [])
          const anchorTeamAir = b.anchor?.teamCounts ? b.anchor.teamCounts.F + b.anchor.teamCounts.H : (b.anchor?.teamAir ?? -1)
          const anchorTeamAA = b.anchor?.teamCounts ? b.anchor.teamCounts.AA : (b.anchor?.teamAA ?? -1)
          let vacantAir = 0, vacantAA = 0
          if (anchorFresh && b.anchor && anchorTeamAir >= 0 && anchorTeamAA >= 0 && b.anchorCount >= 4 && b.anchorCount <= 7) {
            const teamIds = new Set(ct.roster.map((r) => r.userId))
            let presAir = 0, presAA = 0
            for (const p of b.anchor.players) {
              if (!teamIds.has(p.userId) || !p.vehicle) continue
              const c = classOf(p.vehicle)
              if (c === 'F' || c === 'H') presAir += 1
              else if (c === 'AA') presAA += 1
            }
            vacantAir = Math.max(0, anchorTeamAir - presAir)
            vacantAA = Math.max(0, anchorTeamAA - presAA)
          }
          for (let idx = 0; idx < TEAM_SIZE; idx += 1) {
            const member = ct.roster[idx]!
            const seen = b.seenAtCap.get(member.userId)!
            if (seen.has(member.vehicle)) continue
            const bg = b.backgrounds.get(member.userId)!
            // Sample across the whole timeline independently of which worker gets the chunk.
            const stride = bg.battles === null ? sampleStride : Math.max(1, Math.floor(sampleStride / 3))
            const key = Math.imul(ct.cand.idx * TEAM_SIZE + idx, 2654435761) >>> 0
            if (key % stride !== 0) continue
            const own = histories.get(member.userId) ?? []
            const isSub = anchorFresh && b.anchorCount >= 4 && b.anchorCount <= 7 && !anchorMemberSet.has(member.userId)
            const nf = newVehicleFeatures(
              b.effectiveCapSpawns, bg, seen, info, b.previousCap.get(member.userId),
              {
                maxBr: b.stage.maxBr, brOf: b.brOf, lastVehicle: own[own.length - 1]?.vehicle ?? null,
                sqCapSpawns: b.sqCap, opponentAir: b.oppAirVal,
                teammateAir: totAirEst - pAirEst[idx]!, teammateAA: totAAEst - pAAEst[idx]!,
                isSub, vacantAir, vacantAA,
              },
            )
            if (nf.vehicles.length === 0) continue
            const K = nf.rows.length
            const evIdx = Atomics.add(ctrl, 1, 1)
            const rowOff = Atomics.add(ctrl, 2, K)
            if (evIdx >= maxEvents || rowOff + K > maxRows) continue
            evStart[evIdx] = rowOff
            evCount[evIdx] = K
            const chIdx = nf.vehicles.indexOf(member.vehicle)
            evChosen[evIdx] = chIdx >= 0 ? chIdx : K - 1
            evFlags[evIdx] = (ct.cand.train ? 1 : 0) | (nf.isCold ? 2 : 0)
            for (let r = 0; r < K; r += 1) feats.set(nf.rows[r]!, (rowOff + r) * NEW_DIM)
          }
        }
      }
      parentPort!.postMessage(1)
    } else if (msg.op === 'extractTeam5') {
      const ctrl = new Int32Array(msg.ctrlSab)
      const recNoFlags = new Float32Array(msg.noFlagsSab)
      const recFlags = new Float32Array(msg.flagsSab)
      const maxNF: number = msg.maxNF
      const maxFL: number = msg.maxFL
      const weights: KnownWeights = msg.weights
      const stride: number = msg.stride
      const noGraphW: KnownTeamInput['weights'] = {
        vehicle: weights.vehicle,
        vehicleNeural: weights.vehicleNeural,
        newVehicle: weights.newVehicle,
        newVehicleNeural: weights.newVehicleNeural,
        teamPotential: null,
        teamPotential5: null,
        setup: SQUADRON_SETUP,
        airKnots: { flags: [], noFlags: [], flagsAllIn: [] },
      }
      while (true) {
        const ci = Atomics.add(ctrl, 0, 1)
        if (ci >= numChunks) break
        const chunk = getChunkCands(ci, (idx, train) => train && idx % stride === 0)
        if (chunk.length === 0) continue
        const { chunkTeams, pHist } = loadChunk(chunk)
        for (const ct of chunkTeams) {
          const cCnt = [0, 0, 0, 0, 0]
          let ok = true
          for (const m of ct.roster) {
            const ciCls = SCOUT_CLASSES.indexOf(classOf(m.vehicle) as ScoutClass)
            if (ciCls < 0) { ok = false; break }
            cCnt[ciCls]! += 1
          }
          if (!ok) continue
          const truthState = teamComp5Index(cCnt[0]!, cCnt[1]!, cCnt[2]!, cCnt[3]!, cCnt[4]!)
          if (truthState < 0) continue
          const b = buildTeamBundle(ct, pHist, capCache)
          if (!b) continue
          const capShares = capClassShares(b.effectiveCapSpawns, classOf)
          const teamIds = new Set(ct.roster.map((r) => r.userId))
          const ctx5 = buildTeamPotential5Context(
            b.battles, b.anchor, b.anchorCount, b.now, b.capFrom, capShares, classOf,
            b.oppAirVal, b.rematch?.oppAir ?? null, b.sqTeamStats, teamIds,
          )
          const baseInput: KnownTeamInput = {
            players: ct.roster.map((r) => ({ userId: r.userId, nick: r.nick })),
            unknownPlayers: 0,
            battles: b.battles, now: b.now, stages, classOf, nationOf, brOf: b.brOf, battleBrOf, isPremiumOf,
            capSpawns: b.rawCapSpawns, priorCapSpawns: b.priorCapSpawns,
            sqCapSpawns: b.sqCap, sqTeamStats: b.sqTeamStats,
            backgrounds: b.backgrounds, previousCap: b.previousCap,
            opponentAir: b.oppAirVal, opponentCore: b.oppCore || null, rematch: b.rematch,
            weights: noGraphW,
          }
          const predNF = predictKnownTeam(baseInput)
          const distNF = exactTeamDist5(predNF.players)
          if (distNF[truthState]! > 1e-15) {
            const slot = Atomics.add(ctrl, 1, 1)
            if (slot < maxNF) {
              const off = slot * TEAM5_REC_STRIDE
              recNoFlags.set(distNF, off)
              packCtx5(ctx5, recNoFlags, off + TEAM_COMP5_COUNT)
              recNoFlags[off + TEAM_COMP5_COUNT + TEAM5_CTX_LEN] = truthState
            }
          }
          const times = timelineOf(ct)
          for (const moment of EARLY_FIT_MOMENTS) {
            const flags = evidenceAt(ct, times, moment, 'operator', true, b.effectiveCapSpawns)
            if (!flags) continue
            const predFL = predictKnownTeam({ ...baseInput, flags })
            if (!predFL.flags) continue
            const distFL = exactTeamDist5(predFL.players)
            if (distFL[truthState]! > 1e-15) {
              const slot = Atomics.add(ctrl, 2, 1)
              if (slot < maxFL) {
                const off = slot * TEAM5_REC_STRIDE
                recFlags.set(distFL, off)
                packCtx5(ctx5, recFlags, off + TEAM_COMP5_COUNT)
                recFlags[off + TEAM_COMP5_COUNT + TEAM5_CTX_LEN] = truthState
              }
            }
          }
        }
      }
      parentPort!.postMessage(1)
    } else if (msg.op === 'setupAndAir') {
      const ctrl = new Int32Array(msg.ctrlSab)
      const weights: KnownWeights = msg.weights
      const stride: number = msg.stride
      const kind: 'setup' | 'air' = msg.kind
      const wantTest: boolean = msg.test
      const preSpawnOnly = msg.preSpawnOnly === true
      const plainAirW: KnownWeights = { ...weights, airKnots: { flags: [], noFlags: [], flagsAllIn: [] } }
      const moments = preSpawnOnly ? [null] : kind === 'setup'
        ? (boot.fullMoments ? ([null, ...FIT_MOMENTS] as const) : ([null, ...EARLY_FIT_MOMENTS] as const))
        : (boot.fullMoments ? MOMENTS_ALL : EARLY_AIR_MOMENTS)
      const samples: number[] = []
      while (true) {
        const ci = Atomics.add(ctrl, 0, 1)
        if (ci >= numChunks) break
        const chunk = getChunkCands(ci, (idx, train, test) => (wantTest ? test : train) && idx % stride === 0)
        if (chunk.length === 0) continue
        const { chunkTeams, pHist } = loadChunk(chunk)
        for (const ct of chunkTeams) {
          const counts: Record<ScoutClass, number> = { F: 0, H: 0, T: 0, L: 0, AA: 0 }
          let knownCls = true
          for (const m of ct.roster) {
            const c = classOf(m.vehicle)
            if (c === '?') { knownCls = false; break }
            counts[c] += 1
          }
          if (!knownCls) continue
          const b = buildTeamBundle(ct, pHist, capCache)
          if (!b) continue
          const times = preSpawnOnly ? null : timelineOf(ct)
          for (const moment of moments) {
            const flags = evidenceAt(ct, times, moment, 'operator', true, b.effectiveCapSpawns)
            if (flags === null) continue
            const kills = kind === 'air' && boot.fullMoments && typeof moment === 'number' ? { moment, known: false } : null
            const pred = makePrediction(ct, b, times, 'full', flags, kind === 'air' ? plainAirW : weights, true, kills)
            if (kind === 'setup') {
              const top = pred.setup.compositions[0]
              if (!top) continue
              const hit = SCOUT_CLASSES.every((cls) => top.counts[cls] === counts[cls]) ? 1 : 0
              samples.push(pred.flags ? 1 : 0, top.raw, hit, pred.setup.rawAirChance, pred.lastHadAir ? 1 : 0, counts.F + counts.H > 0 ? 1 : 0)
            } else {
              const allIn = flags !== undefined && flags.seats.every((seat) => seat.inVehicle === IN_VEHICLE_WITHOUT_ICON)
              samples.push(pred.flags ? (allIn ? 2 : 1) : 0, pred.setup.airChance, counts.F + counts.H > 0 ? 1 : 0)
            }
          }
        }
      }
      parentPort!.postMessage(samples)
    } else if (msg.op === 'evaluate') {
      const ctrl = new Int32Array(msg.ctrlSab)
      const weights: KnownWeights = msg.weights
      const variants: Variant[] = msg.variants
      const tallies = variants.map(() => emptyTally())
      const usesTimeline = variants.some((v) => typeof v.moment === 'number')
      let teamsScored = 0
      const firstOf = (player: ScoutPlayerPrediction): VehicleChance | undefined => {
        const a = player.vehicles[0]
        const b = player.newVehicles[0]
        return !a ? b : !b ? a : b.chance > a.chance ? b : a
      }
      const truthChance = (player: ScoutPlayerPrediction, truth: string): number =>
        player.vehicles.find((v) => v.vehicleId === truth)?.chance
        ?? player.newVehicles.find((v) => v.vehicleId === truth)?.chance
        ?? Math.max(1e-9, player.unseenChance - player.newVehicles.reduce((sum, v) => sum + v.chance, 0))

      while (true) {
        const ci = Atomics.add(ctrl, 0, 1)
        if (ci >= numChunks) break
        const chunk = getChunkCands(ci, (_idx, _train, test) => test)
        if (chunk.length === 0) continue
        const { chunkTeams, pHist } = loadChunk(chunk)
        for (const ct of chunkTeams) {
          const times = usesTimeline ? timelineOf(ct) : null
          if (usesTimeline && !times) continue
          const b = buildTeamBundle(ct, pHist, capCache)
          if (!b) continue
          teamsScored += 1
          const truth = new Map(ct.roster.map((r) => [r.userId, r.vehicle]))
          const counts: Record<ScoutClass, number> = { F: 0, H: 0, T: 0, L: 0, AA: 0 }
          let classesKnown = true
          for (const r of ct.roster) {
            const c = classOf(r.vehicle)
            if (c === '?') classesKnown = false
            else counts[c] += 1
          }
          const isStage3h = b.now - b.capFrom <= 3 * 3600
          const histories = vehicleHistories(b.battles, b.stage, b.now, battleBrOf)
          const neverLineupTruth = new Set<string>()
          for (const r of ct.roster) {
            const own = histories.get(r.userId)
            if (!own || own.length === 0) continue
            const lastLu = own[own.length - 1]!.lineup
            if (lastLu.includes(r.vehicle) && !own.some((h) => h.vehicle === r.vehicle)) neverLineupTruth.add(r.userId)
          }

          for (let vi = 0; vi < variants.length; vi += 1) {
            const variant = variants[vi]!
            const flags = evidenceAt(ct, times, variant.moment, variant.flag, variant.icons, variant.model === 'full' ? b.effectiveCapSpawns : undefined)
            if (flags === null) continue
            const tally = tallies[vi]!
            const kills = variant.kills !== null && typeof variant.moment === 'number' ? { moment: variant.moment, known: variant.kills === 'moment' } : null
            const prediction = makePrediction(ct, b, times, variant.model, flags, weights, variant.statshark, kills)
            tally.teams += 1
            tally.unreadN += ct.roster.length - prediction.players.length
            tally.operator += prediction.flags?.operatorChance ?? 0
            if (flags) {
              tally.lines[flags.flags.length]! += 1
              tally.inVehicle += ct.roster.filter((r) => inVehicleAt(times, r, variant.moment!)).length
            }
            for (const player of prediction.players) {
              const actual = truth.get(player.userId)!
              const options = [...player.vehicles, ...player.newVehicles].sort((a, b2) => b2.chance - a.chance)
              const first = firstOf(player)
              const hit = first?.vehicleId === actual ? 1 : 0
              const hit3 = options.slice(0, 3).some((v) => v.vehicleId === actual) ? 1 : 0
              const chance = truthChance(player, actual)
              const loss = -Math.log(chance)
              tally.n += 1
              tally.top1 += hit
              tally.top3 += hit3
              tally.loss += loss
              const seen = player.vehicles.find((v) => v.vehicleId === actual)?.chance
              tally.lumped -= Math.log(Math.max(1e-9, seen ?? player.unseenChance))
              const actualClass = classOf(actual)
              if (actualClass !== '?') {
                const cLoss = -Math.log(Math.max(1e-9, player.classChances[actualClass]))
                tally.classN += 1
                tally.classLoss += cLoss
                if (likelyScoutClass(player, dict) === actualClass) tally.classTop1 += 1
                if (player.battlesAtCap === 0) {
                  tally.coldClassN += 1
                  tally.coldClassLoss += cLoss
                }
              }
              if (player.battlesAtCap === 0) {
                tally.coldN += 1; tally.coldTop1 += hit; tally.coldTop3 += hit3; tally.coldLoss += loss
              }
              if (neverLineupTruth.has(player.userId)) {
                tally.neverN += 1; tally.neverTop1 += hit; tally.neverTop3 += hit3; tally.neverLoss += loss
              }
              if (isStage3h) {
                tally.stage3hN += 1; tally.stage3hTop1 += hit; tally.stage3hLoss += loss
              }
              if (b.backgrounds.get(player.userId)?.battles) {
                tally.shark.n += 1; tally.shark.top1 += hit; tally.shark.loss += loss
              }
              if (first) addToBins(tally.bins, PROB_EDGES, first.chance, hit)
            }
            if (!classesKnown) continue
            const top = prediction.setup.compositions[0]
            if (!top) continue
            const compositionHit = SCOUT_CLASSES.every((cls) => top.counts[cls] === counts[cls]) ? 1 : 0
            tally.setupTeams += 1
            tally.compHit += compositionHit
            tally.compSaid += top.chance
            addToBins(tally.comp, COMPOSITION_EDGES, top.chance, compositionHit)
            const air = counts.F + counts.H > 0 ? 1 : 0
            const chance = prediction.setup.airChance
            addToBins(tally.air, PROB_EDGES, chance, air)
            tally.airLoss -= Math.log(probabilityFloor(air ? chance : 1 - chance))
            tally.airBrier += (chance - air) ** 2
            if (Number(chance >= 0.5) === air) tally.airHit += 1
            tally.airError += Math.abs(prediction.setup.expected.F + prediction.setup.expected.H - counts.F - counts.H)
          }
        }
      }
      parentPort!.postMessage({ tallies, teamsScored })
    } else if (msg.op === 'close') {
      db.close()
      parentPort!.close()
    }
  })
}

function runComputeWorker(boot: WorkerBoot): void {
  const workerId = boot.workerId
  const numEvents = boot.numEvents!
  const D = boot.dim!
  const evStart = boot.evStartSab ? new Int32Array(boot.evStartSab) : null
  const evCount = boot.evCountSab ? new Uint16Array(boot.evCountSab) : null
  const evChosen = boot.evChosenSab ? new Uint16Array(boot.evChosenSab) : null
  const evFlags = boot.evFlagsSab ? new Uint8Array(boot.evFlagsSab) : null
  const feats = boot.featsSab ? new Float32Array(boot.featsSab) : null
  const rec5 = boot.recSab ? new Float32Array(boot.recSab) : null
  const ctrl = new Int32Array(boot.ctrlSab!)
  const paramBuf = new Float64Array(boot.paramSab!)
  const gradOutSab = boot.gradOutSab!
  const scores = new Float64Array(256)
  const probs = new Float64Array(256)

  parentPort!.on('message', (msg: any) => {
    if (msg.op === 'clogitMoments') {
      const wantSecondary: boolean = msg.secondary
      const chunkSize: number = msg.chunkSize
      const stride = D + D * D + 1
      const out = new Float64Array(gradOutSab, workerId * stride * 8, stride)
      out.fill(0)
      const mu = new Float64Array(D)
      const totalChunks = ctrl[1]!
      while (true) {
        const ch = Atomics.add(ctrl, 0, 1)
        if (ch >= totalChunks) break
        const e0 = ch * chunkSize
        const e1 = Math.min(numEvents, e0 + chunkSize)
        for (let e = e0; e < e1; e += 1) {
          const fl = evFlags![e]!
          if ((fl & 1) === 0) continue
          const isSec = (fl & 2) !== 0
          if (msg.splitMode === 'primary' && isSec) continue
          if (msg.splitMode === 'secondary' && !isSec) continue
          const K = evCount![e]!, baseRow = evStart![e]!, chosen = evChosen![e]!
          if (K === 0) continue
          let maxS = -Infinity
          for (let k = 0; k < K; k += 1) {
            const off = (baseRow + k) * D
            let s = 0
            for (let i = 0; i < D; i += 1) s += paramBuf[i]! * feats![off + i]!
            scores[k] = s
            if (s > maxS) maxS = s
          }
          let sumE = 0
          for (let k = 0; k < K; k += 1) { const ex = Math.exp(scores[k]! - maxS); probs[k] = ex; sumE += ex }
          const invSum = 1 / sumE
          for (let k = 0; k < K; k += 1) probs[k]! *= invSum
          out[D + D * D]! += Math.log(Math.max(1e-15, probs[chosen]!))
          mu.fill(0)
          for (let k = 0; k < K; k += 1) {
            const pk = probs[k]!, off = (baseRow + k) * D
            for (let i = 0; i < D; i += 1) mu[i]! += pk * feats![off + i]!
          }
          const cOff = (baseRow + chosen) * D
          for (let i = 0; i < D; i += 1) out[i]! += feats![cOff + i]! - mu[i]!
          for (let k = 0; k < K; k += 1) {
            const pk = probs[k]!, off = (baseRow + k) * D
            for (let i = 0; i < D; i += 1) {
              const di = feats![off + i]! - mu[i]!
              if (di === 0) continue
              const pdi = pk * di, rowOff = D + i * D
              for (let j = i; j < D; j += 1) out[rowOff + j]! += pdi * (feats![off + j]! - mu[j]!)
            }
          }
        }
      }
      void wantSecondary
      parentPort!.postMessage(1)
    } else if (msg.op === 'mlpStep') {
      // Split-head Cross-Option Set-MLP with mean + max pooling:
      // paramBuf layout: [linP(D), linS(D), w1(H*D), wMean(H*D), wMax(H*D), b1(H), vP(H), vS(H)]
      const H: number = msg.H
      const isEval: boolean = msg.isEval
      const chunkSize: number = msg.chunkSize
      const secBitIsPrimary: boolean = msg.secBitIsPrimary // true for newVehicle (bit1 = isCold = primary), false for warm (bit1 = afterBreak = secondary)
      const offLinP = 0
      const offLinS = D
      const offW1 = 2 * D
      const offWMean = offW1 + H * D
      const offWMax = offWMean + H * D
      const offB1 = offWMax + H * D
      const offVP = offB1 + H
      const offVS = offVP + H
      const P = offVS + H
      const outStride = isEval ? 12 : P + 2
      const out = new Float64Array(gradOutSab, workerId * outStride * 8, outStride)
      out.fill(0)
      const meanX = new Float64Array(D)
      const maxX = new Float64Array(D)
      const ctxH = new Float64Array(H)
      const dzSum = new Float64Array(H)
      const hAct = new Float64Array(256 * H)
      const nzIdx = new Int32Array(D)
      const nzVal = new Float64Array(D)
      const dzBuf = new Float64Array(H)
      const totalChunks = ctrl[1]!
      while (true) {
        const ch = Atomics.add(ctrl, 0, 1)
        if (ch >= totalChunks) break
        const e0 = ch * chunkSize
        const e1 = Math.min(numEvents, e0 + chunkSize)
        for (let e = e0; e < e1; e += 1) {
          const fl = evFlags![e]!
          const isTrain = (fl & 1) !== 0
          if (isEval ? isTrain : !isTrain) continue
          const bit1 = (fl & 2) !== 0
          const isPrimary = secBitIsPrimary ? bit1 : !bit1
          const linOff = isPrimary ? offLinP : offLinS
          const vOff = isPrimary ? offVP : offVS
          const K = evCount![e]!, baseRow = evStart![e]!, chosen = evChosen![e]!
          if (K === 0) continue
          const firstOff = baseRow * D
          for (let i = 0; i < D; i += 1) {
            const val = feats![firstOff + i]!
            meanX[i] = val
            maxX[i] = val
          }
          for (let k = 1; k < K; k += 1) {
            const off = (baseRow + k) * D
            for (let i = 0; i < D; i += 1) {
              const val = feats![off + i]!
              meanX[i]! += val
              if (val > maxX[i]!) maxX[i] = val
            }
          }
          const invK = 1 / K
          for (let i = 0; i < D; i += 1) meanX[i]! *= invK
          for (let h = 0; h < H; h += 1) {
            let acc = paramBuf[offB1 + h]!
            const wmOff = offWMean + h * D
            const wxOff = offWMax + h * D
            for (let i = 0; i < D; i += 1) acc += paramBuf[wmOff + i]! * meanX[i]! + paramBuf[wxOff + i]! * maxX[i]!
            ctxH[h] = acc
          }
          let maxS = -Infinity
          for (let k = 0; k < K; k += 1) {
            const off = (baseRow + k) * D
            let s = 0
            let nzLen = 0
            for (let i = 0; i < D; i += 1) {
              const val = feats![off + i]!
              if (val !== 0) {
                nzIdx[nzLen] = i
                nzVal[nzLen] = val
                nzLen += 1
                s += paramBuf[linOff + i]! * val
              }
            }
            const hBase = k * H
            for (let h = 0; h < H; h += 1) {
              let z = ctxH[h]!
              const wOff = offW1 + h * D
              for (let m = 0; m < nzLen; m += 1) z += paramBuf[wOff + nzIdx[m]!]! * nzVal[m]!
              const a = Math.tanh(z)
              hAct[hBase + h] = a
              s += paramBuf[vOff + h]! * a
            }
            scores[k] = s
            if (s > maxS) maxS = s
          }
          let sumE = 0
          for (let k = 0; k < K; k += 1) { const ex = Math.exp(scores[k]! - maxS); probs[k] = ex; sumE += ex }
          const invSum = 1 / sumE
          for (let k = 0; k < K; k += 1) probs[k]! *= invSum
          const loss = -Math.log(Math.max(1e-12, probs[chosen]!))
          if (isEval) {
            let better = 0
            if (chosen < K - 1) {
              const sc = scores[chosen]!
              for (let k = 0; k < K - 1; k += 1) if (scores[k]! > sc) better += 1
            } else better = 999
            const h1 = better === 0 ? 1 : 0
            const h3 = better < 3 ? 1 : 0
            out[0]! += 1; out[1]! += h1; out[2]! += h3; out[3]! += loss
            if (isPrimary) { out[4]! += 1; out[5]! += h1; out[6]! += h3; out[7]! += loss }
            else { out[8]! += 1; out[9]! += h1; out[10]! += h3; out[11]! += loss }
            continue
          }
          out[P]! += 1
          out[P + 1]! += loss
          dzSum.fill(0)
          for (let k = 0; k < K; k += 1) {
            const ds = (k === chosen ? 1 : 0) - probs[k]!
            if (ds === 0) continue
            const off = (baseRow + k) * D
            let nzLen = 0
            for (let i = 0; i < D; i += 1) {
              const val = feats![off + i]!
              if (val !== 0) {
                nzIdx[nzLen] = i
                nzVal[nzLen] = val
                nzLen += 1
                out[linOff + i]! += ds * val
              }
            }
            const hBase = k * H
            for (let h = 0; h < H; h += 1) {
              const a = hAct[hBase + h]!
              out[vOff + h]! += ds * a
              const dz = ds * paramBuf[vOff + h]! * (1 - a * a)
              dzSum[h]! += dz
              dzBuf[h] = dz
            }
            for (let h = 0; h < H; h += 1) {
              const dz = dzBuf[h]!
              const wOff = offW1 + h * D
              for (let m = 0; m < nzLen; m += 1) out[wOff + nzIdx[m]!]! += dz * nzVal[m]!
            }
          }
          // Shared context gradient aggregated once per event across all K options (150x faster!).
          for (let h = 0; h < H; h += 1) {
            const dz = dzSum[h]!
            if (dz === 0) continue
            out[offB1 + h]! += dz
            const wmOff = offWMean + h * D
            const wxOff = offWMax + h * D
            for (let i = 0; i < D; i += 1) {
              out[wmOff + i]! += dz * meanX[i]!
              out[wxOff + i]! += dz * maxX[i]!
            }
          }
        }
      }
      parentPort!.postMessage(1)
    } else if (msg.op === 'team5Moments') {
      const stride = TEAM5_PARAM_DIM + TEAM5_PARAM_DIM * TEAM5_PARAM_DIM + 1
      const out = new Float64Array(gradOutSab, workerId * stride * 8, stride)
      out.fill(0)
      const stateFeats = new Float64Array(TEAM_COMP5_COUNT * TEAM5_PARAM_DIM)
      const logP = new Float64Array(TEAM_COMP5_COUNT)
      const probs5 = new Float64Array(TEAM_COMP5_COUNT)
      const featBuf = new Float64Array(PHI5_DIM)
      const mean = new Float64Array(TEAM5_PARAM_DIM)
      const totalChunks = ctrl[1]!
      while (true) {
        const ch = Atomics.add(ctrl, 0, 1)
        if (ch >= totalChunks) break
        const e0 = ch * CHUNK_TEAMS_POT5
        const e1 = Math.min(numEvents, e0 + CHUNK_TEAMS_POT5)
        for (let e = e0; e < e1; e += 1) {
          const baseOff = e * TEAM5_REC_STRIDE
          const actual = rec5![baseOff + TEAM_COMP5_COUNT + TEAM5_CTX_LEN]!
          if (!(rec5![baseOff + actual]! > 1e-15)) continue
          const ctx = unpackCtx5(rec5!, baseOff + TEAM_COMP5_COUNT)
          const hL = ctx.hasLastTeam ? 1 : 0
          const won = hL && ctx.anchorWon === true ? 1 : 0
          const lost = hL && ctx.anchorWon === false ? 1 : 0
          const logGap = hL ? Math.log1p(Math.max(0, ctx.lastGapSec) / 300) : 0
          const tau = paramBuf[0]! + paramBuf[1]! * won + paramBuf[2]! * lost + paramBuf[3]! * logGap
          let maxLog = -Infinity
          for (let s = 0; s < TEAM_COMP5_COUNT; s += 1) {
            const p0 = rec5![baseOff + s]!
            if (!(p0 > 1e-15)) { logP[s] = -Infinity; continue }
            const lp0 = Math.log(p0)
            const sOff = s * TEAM5_PARAM_DIM
            stateFeats[sOff] = lp0
            stateFeats[sOff + 1] = lp0 * won
            stateFeats[sOff + 2] = lp0 * lost
            stateFeats[sOff + 3] = lp0 * logGap
            teamPotential5Features(TEAM_COMP5_LIST[s]!, ctx, featBuf)
            let score = tau * lp0
            for (let i = 0; i < PHI5_DIM; i += 1) {
              const v = featBuf[i]!
              stateFeats[sOff + 4 + i] = v
              score += paramBuf[4 + i]! * v
            }
            logP[s] = score
            if (score > maxLog) maxLog = score
          }
          let z = 0
          for (let s = 0; s < TEAM_COMP5_COUNT; s += 1) {
            if (Number.isFinite(logP[s])) {
              const ex = Math.exp(logP[s]! - maxLog)
              probs5[s] = ex
              z += ex
            } else probs5[s] = 0
          }
          if (!(z > 0)) continue
          const invZ = 1 / z
          for (let s = 0; s < TEAM_COMP5_COUNT; s += 1) probs5[s]! *= invZ
          out[TEAM5_PARAM_DIM + TEAM5_PARAM_DIM * TEAM5_PARAM_DIM]! += Math.log(Math.max(1e-300, probs5[actual]!))
          mean.fill(0)
          for (let s = 0; s < TEAM_COMP5_COUNT; s += 1) {
            const ps = probs5[s]!
            if (ps === 0) continue
            const sOff = s * TEAM5_PARAM_DIM
            for (let i = 0; i < TEAM5_PARAM_DIM; i += 1) mean[i]! += ps * stateFeats[sOff + i]!
          }
          const actOff = actual * TEAM5_PARAM_DIM
          for (let i = 0; i < TEAM5_PARAM_DIM; i += 1) out[i]! += stateFeats[actOff + i]! - mean[i]!
          for (let s = 0; s < TEAM_COMP5_COUNT; s += 1) {
            const ps = probs5[s]!
            if (ps === 0) continue
            const sOff = s * TEAM5_PARAM_DIM
            for (let i = 0; i < TEAM5_PARAM_DIM; i += 1) {
              const di = stateFeats[sOff + i]! - mean[i]!
              if (di === 0) continue
              const pdi = ps * di
              const hOff = TEAM5_PARAM_DIM + i * TEAM5_PARAM_DIM
              for (let j = i; j < TEAM5_PARAM_DIM; j += 1) out[hOff + j]! += pdi * (stateFeats[sOff + j]! - mean[j]!)
            }
          }
        }
      }
      parentPort!.postMessage(1)
    } else if (msg.op === 'close') {
      parentPort!.close()
    }
  })
}

// --- Main thread linear algebra, optimization & orchestration ---

function solve(matrix: number[][], vector: number[]): number[] {
  const n = vector.length
  const a = matrix.map((row, i) => [...row, vector[i]!])
  for (let col = 0; col < n; col += 1) {
    let pivot = col
    for (let row = col + 1; row < n; row += 1) if (Math.abs(a[row]![col]!) > Math.abs(a[pivot]![col]!)) pivot = row
    ;[a[col], a[pivot]] = [a[pivot]!, a[col]!]
    const diag = a[col]![col]!
    if (Math.abs(diag) < 1e-12) continue
    for (let row = col + 1; row < n; row += 1) {
      const factor = a[row]![col]! / diag
      for (let k = col; k <= n; k += 1) a[row]![k]! -= factor * a[col]![k]!
    }
  }
  const x = new Array<number>(n).fill(0)
  for (let row = n - 1; row >= 0; row -= 1) {
    let s = a[row]![n]!
    for (let col = row + 1; col < n; col += 1) s -= a[row]![col]! * x[col]!
    x[row] = Math.abs(a[row]![row]!) < 1e-12 ? 0 : s / a[row]![row]!
  }
  return x
}

async function dampedNewton(
  start: readonly number[],
  moments: (w: number[]) => Promise<{ grad: number[]; hess: number[]; ll: number }>,
  penalties: readonly number[] = start.map(() => L2),
  maxIters = 25,
): Promise<number[]> {
  const dim = start.length
  const objective = (w: readonly number[], ll: number) => ll - w.reduce((sum, v, i) => sum + (penalties[i]! / 2) * v * v, 0)
  let w = [...start]
  let current = await moments(w)
  for (let iter = 0; iter < maxIters; iter += 1) {
    const g = current.grad.map((value, i) => value - penalties[i]! * w[i]!)
    const h = Array.from({ length: dim }, (_, i) => Array.from({ length: dim }, (_, j) => current.hess[i * dim + j]! + (i === j ? penalties[i]! + 1e-4 : 0)))
    const step = solve(h, g)
    let scale = 1
    let next = w
    let nextMoments = current
    for (let ls = 0; ls < 12; ls += 1) {
      next = w.map((value, i) => value + scale * step[i]!)
      nextMoments = await moments(next)
      if (objective(next, nextMoments.ll) >= objective(w, current.ll) - 1e-6) break
      scale *= 0.5
    }
    const moved = Math.max(...step.map((value) => Math.abs(value * scale)))
    w = next
    current = nextMoments
    if (moved < 1e-4) break
  }
  return w
}

function fitLogistic(xs: readonly number[][], ys: readonly number[]): Promise<number[]> {
  const dim = xs[0]!.length
  return dampedNewton(new Array<number>(dim).fill(0), async (w) => {
    const grad = new Array<number>(dim).fill(0)
    const hess = new Array<number>(dim * dim).fill(0)
    let ll = 0
    for (let n = 0; n < xs.length; n += 1) {
      const x = xs[n]!
      let s = 0
      for (let i = 0; i < dim; i += 1) s += x[i]! * w[i]!
      const p = 1 / (1 + Math.exp(-s))
      const y = ys[n]!
      ll += y === 1 ? Math.log(Math.max(1e-15, p)) : Math.log(Math.max(1e-15, 1 - p))
      for (let i = 0; i < dim; i += 1) {
        grad[i]! += (y - p) * x[i]!
        for (let j = 0; j < dim; j += 1) hess[i * dim + j]! += p * (1 - p) * x[i]! * x[j]!
      }
    }
    return { grad, hess, ll }
  }, new Array<number>(dim).fill(1e-2))
}

/** Recalibrate the shipped pre-spawn probabilities while shrinking toward their current odds. */
async function fitPreSpawnAirOdds(points: readonly [probability: number, outcome: number][], knots: ChanceKnots): Promise<ChanceKnots> {
  if (points.length < 1_000 || points.filter(([, outcome]) => outcome === 0).length < 50
    || points.filter(([, outcome]) => outcome === 1).length < 50) throw new Error('Insufficient earlier pre-spawn air outcomes')
  const logits = points.map(([raw]) => {
    const p = probabilityFloor(mapChance(raw, knots))
    return Math.log(p / (1 - p))
  })
  const [offset, scaleChange] = await dampedNewton([0, 0], async ([offset, scaleChange]) => {
    const grad = [0, 0]
    const hess = [0, 0, 0, 0]
    let ll = 0
    for (const [i, [, outcome]] of points.entries()) {
      const x = logits[i]!
      const p = probabilityFloor(1 / (1 + Math.exp(-(offset! + (1 + scaleChange!) * x))))
      const residual = outcome - p
      const curvature = p * (1 - p)
      grad[0]! += residual
      grad[1]! += residual * x
      hess[0]! += curvature
      hess[1]! += curvature * x
      hess[2]! += curvature * x
      hess[3]! += curvature * x * x
      ll += Math.log(outcome === 1 ? p : 1 - p)
    }
    return { grad, hess, ll }
  }, [25, 50])
  const scale = 1 + scaleChange!
  if (scale <= 0) throw new Error('Fitted air calibration must preserve probability ordering')
  console.log(`  Pre-spawn air odds: offset ${offset!.toFixed(4)}, slope ${scale.toFixed(4)} over ${points.length} earlier teams`)
  const grid = knots.length ? knots : Array.from({ length: 41 }, (_, i) => [i / 40, i / 40] as const)
  return grid.map(([x, chance]) => {
    const p = probabilityFloor(chance)
    return [x, 1 / (1 + Math.exp(-(offset! + scale * Math.log(p / (1 - p)))))]
  })
}

const AIR_KNOT_BINS = 20
export function isotonicKnots(points: { x: number; y: number }[]): [number, number][] {
  if (points.length < AIR_KNOT_BINS * 50) return []
  const sorted = [...points].sort((a, b) => a.x - b.x)
  const blocks: { x: number; y: number; n: number }[] = []
  for (let b = 0; b < AIR_KNOT_BINS; b += 1) {
    const slice = sorted.slice(Math.floor((b * sorted.length) / AIR_KNOT_BINS), Math.floor(((b + 1) * sorted.length) / AIR_KNOT_BINS))
    if (slice.length === 0) continue
    blocks.push({ x: slice.reduce((s, p) => s + p.x, 0) / slice.length, y: slice.reduce((s, p) => s + p.y, 0) / slice.length, n: slice.length })
  }
  for (let i = 0; i + 1 < blocks.length;) {
    if (blocks[i]!.y <= blocks[i + 1]!.y) { i += 1; continue }
    const [a, b] = [blocks[i]!, blocks[i + 1]!]
    blocks.splice(i, 2, { x: (a.x * a.n + b.x * b.n) / (a.n + b.n), y: (a.y * a.n + b.y * b.n) / (a.n + b.n), n: a.n + b.n })
    if (i > 0) i -= 1
  }
  return blocks.map((block) => [Number(block.x.toFixed(4)), Number(block.y.toFixed(4))])
}

function printBins(bins: Bins, edges: readonly number[], indent = '    '): void {
  bins.forEach(([sumP, sumY, n], i) => {
    if (n === 0) return
    console.log(`${indent}${edges[i]!.toFixed(2)}–${Math.min(1, edges[i + 1]!).toFixed(2)}: n=${n} said ${pct(sumP / n)}, happened ${pct(sumY / n)}`)
  })
}

/** Deterministic PRNG for reproducible neural weight initialization. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Builds 100% zero-copy SharedArrayBuffer global index ONCE on the main thread (~6–9 s, ~45 MiB shared). */
function loadGlobalIndex(
  dbPath: string,
  dict: VehicleDict,
  split: number,
  fit: FitMode | null,
  fitFrom: number,
  statsharkEnabled: boolean,
  until: number,
): { globalIdx: SharedGlobalIndex; trainCount: number; testCount: number; sharedBytes: number } {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  db.exec('PRAGMA mmap_size = 1073741824;')
  const classOf = (id: string): VehicleClass => dict[id]?.cls ?? '?'
  const stages: ScoutStage[] = (db.prepare('SELECT starts_at, ends_at, max_br FROM clan_season_stages ORDER BY starts_at').all() as {
    starts_at: number; ends_at: number; max_br: number
  }[]).map((row) => ({ startsAt: row.starts_at, endsAt: row.ends_at, maxBr: row.max_br }))

  const vehList: string[] = []
  const vehIdxMap = new Map<string, number>()
  const vehIdx = (v: string): number => {
    let i = vehIdxMap.get(v)
    if (i === undefined) { i = vehList.length; vehList.push(v); vehIdxMap.set(v, i) }
    return i
  }
  const coreList: string[] = ['']
  const coreIdxMap = new Map<string, number>([['', 0]])
  const coreIdx = (c: string): number => {
    if (!c) return 0
    let i = coreIdxMap.get(c)
    if (i === undefined) { i = coreList.length; coreList.push(c); coreIdxMap.set(c, i) }
    return i
  }

  let sharkUsers: string[] = []
  let sharkUserSpanSab = new SharedArrayBuffer(0)
  let sharkSnapSab = new SharedArrayBuffer(0)
  let sharkRowsSab = new SharedArrayBuffer(0)
  if (statsharkEnabled) {
    const byPlayer = new Map<string, { fetchedAt: number; rows: [number, number, number][] }[]>()
    const bySnap = new Map<number, { fetchedAt: number; rows: [number, number, number][] }>()
    let totalSnaps = 0
    let totalRows = 0
    for (const r of db.prepare(`
      SELECT i.wt_user_id AS user_id, s.id AS snapshot_id, s.fetched_at, v.vehicle_id,
             sum(coalesce(v.victories, 0) + coalesce(v.defeats, 0)) AS battles,
             sum(CASE WHEN v.mode = 'realistic' THEN coalesce(v.victories, 0) + coalesce(v.defeats, 0) ELSE 0 END) AS rb_battles
      FROM player_external_snapshots s
      JOIN player_identities i ON i.id = s.identity_id
      JOIN player_external_vehicles v ON v.snapshot_id = s.id
      WHERE s.source = 'statshark' AND s.status = 'ok' AND i.wt_user_id IS NOT NULL
      GROUP BY s.id, v.vehicle_id
      ORDER BY s.fetched_at, s.id
    `).iterate() as Iterable<{ user_id: string; snapshot_id: number; fetched_at: number; vehicle_id: string; battles: number; rb_battles: number }>) {
      let snap = bySnap.get(r.snapshot_id)
      if (!snap) {
        snap = { fetchedAt: r.fetched_at, rows: [] }
        bySnap.set(r.snapshot_id, snap)
        let list = byPlayer.get(r.user_id)
        if (!list) byPlayer.set(r.user_id, (list = []))
        list.push(snap)
        totalSnaps += 1
      }
      snap.rows.push([vehIdx(r.vehicle_id), r.battles, r.rb_battles])
      totalRows += 1
    }
    sharkUsers = [...byPlayer.keys()].sort()
    sharkUserSpanSab = new SharedArrayBuffer(sharkUsers.length * 2 * 4)
    sharkSnapSab = new SharedArrayBuffer(totalSnaps * 3 * 4)
    sharkRowsSab = new SharedArrayBuffer(totalRows * 3 * 4)
    const uSpan = new Int32Array(sharkUserSpanSab)
    const sBuf = new Int32Array(sharkSnapSab)
    const rBuf = new Int32Array(sharkRowsSab)
    let sOff = 0
    let rOff = 0
    for (let u = 0; u < sharkUsers.length; u += 1) {
      const snaps = byPlayer.get(sharkUsers[u]!)!
      uSpan[u * 2] = sOff
      uSpan[u * 2 + 1] = snaps.length
      for (const s of snaps) {
        sBuf[sOff * 3] = s.fetchedAt
        sBuf[sOff * 3 + 1] = rOff
        sBuf[sOff * 3 + 2] = s.rows.length
        sOff += 1
        for (const [vid, bat, rb] of s.rows) {
          rBuf[rOff * 3] = vid
          rBuf[rOff * 3 + 1] = bat
          rBuf[rOff * 3 + 2] = rb
          rOff += 1
        }
      }
    }
  }

  const studyFrom = fit === null ? split : Math.min(fitFrom > 0 ? fitFrom : 0, split)
  const firstStage = stageAt(stages, studyFrom)
  const statsFrom = Math.max(0, Math.min(studyFrom - ALLY_AIR_SEC, firstStage ? periodBounds(firstStage).from : studyFrom))
  const priorStagesFrom = Math.max(0, studyFrom - 180 * 86_400)
  const topClans = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'clan_crawls'").get()
    ? getClanCrawls(Math.max(0, studyFrom - ALLY_AIR_SEC), db).filter(crawl => crawl.capturedAt < until)
      .map(crawl => [crawl.capturedAt, crawl.cores.slice(0, 20).map(coreIdx)] as const)
    : []

  const stageBuf = new Map<number, { avail: number[]; vid: number[] }>()
  const sqCapBuf = new Map<bigint, { avail: number[]; vid: number[] }>()
  interface RawStat {
    sessionId: string; sessBig: bigint; team: number; f: number; h: number; t: number; l: number; aa: number
    players: number; validVeh: number; startTime: number; endTime: number; availableAt: number
    teamWon: number; won: boolean | null; cores: Map<number, number>
  }
  const rawStats = new Map<string, RawStat>()

  for (const r of db.prepare(`
    SELECT bp.session_id, bp.team, bp.clan_tag,
           CASE WHEN bp.played_vehicles IS NOT NULL THEN bp.vehicle END AS vehicle,
           b.team_won, b.start_time, b.duration_sec, b.ingested_at
    FROM battle_players bp JOIN battles b ON b.session_id = bp.session_id
    WHERE b.start_time >= ? AND b.start_time < ? AND b.ingested_at < ?
      AND b.duration_sec > 0 AND ${SCOUT_HUMAN_SQUADRON}
  `).iterate(priorStagesFrom, until, until) as Iterable<{
    session_id: string; team: number; clan_tag: string; vehicle: string | null
    team_won: number; start_time: number; duration_sec: number; ingested_at: number
  }>) {
    const endTime = r.start_time + r.duration_sec
    const availableAt = Math.max(endTime, r.ingested_at)
    const st = stageAt(stages, r.start_time)
    const vId = r.vehicle ? vehIdx(r.vehicle) : -1
    if (vId >= 0 && st) {
      const from = periodBounds(st).from
      let sb = stageBuf.get(from)
      if (!sb) stageBuf.set(from, (sb = { avail: [], vid: [] }))
      sb.avail.push(availableAt); sb.vid.push(vId)
    }
    if (r.start_time < statsFrom) continue
    const cStr = core(r.clan_tag)
    const ci = coreIdx(cStr)
    if (vId >= 0 && st && periodBounds(st).to >= studyFrom) {
      const from = periodBounds(st).from
      if (ci > 0) {
        const sk = (BigInt(from) << 20n) | BigInt(ci)
        let qb = sqCapBuf.get(sk)
        if (!qb) sqCapBuf.set(sk, (qb = { avail: [], vid: [] }))
        qb.avail.push(availableAt); qb.vid.push(vId)
      }
    }
    const key = `${r.session_id}:${r.team}`
    let rs = rawStats.get(key)
    if (!rs) {
      rs = {
        sessionId: r.session_id, sessBig: BigInt(r.session_id), team: r.team, f: 0, h: 0, t: 0, l: 0, aa: 0,
        players: 0, validVeh: 0, startTime: r.start_time, endTime, availableAt,
        teamWon: r.team_won, won: r.team_won > 0 ? r.team_won === r.team : null, cores: new Map(),
      }
      rawStats.set(key, rs)
    }
    rs.players += 1
    if (ci > 0) rs.cores.set(ci, (rs.cores.get(ci) ?? 0) + 1)
    if (r.vehicle) {
      rs.validVeh += 1
      const cls = classOf(r.vehicle)
      if (cls === 'F') rs.f += 1
      else if (cls === 'H') rs.h += 1
      else if (cls === 'T') rs.t += 1
      else if (cls === 'L') rs.l += 1
      else if (cls === 'AA') rs.aa += 1
    }
  }
  db.close()

  // Pack stageSpawns into ONE concatenated Int32/Uint16 SAB pair
  let totalStageSpawns = 0
  for (const b of stageBuf.values()) totalStageSpawns += b.avail.length
  const stageAvailSab = new SharedArrayBuffer(totalStageSpawns * 4)
  const stageVidSab = new SharedArrayBuffer(totalStageSpawns * 2)
  const stageAvail = new Int32Array(stageAvailSab)
  const stageVid = new Uint16Array(stageVidSab)
  const stageMeta: [number, number, number][] = []
  let stOff = 0
  for (const [from, b] of stageBuf) {
    const n = b.avail.length
    const ord = Int32Array.from({ length: n }, (_, i) => i).sort((a, c) => b.avail[a]! - b.avail[c]!)
    for (let i = 0; i < n; i += 1) { stageAvail[stOff + i] = b.avail[ord[i]!]!; stageVid[stOff + i] = b.vid[ord[i]!]! }
    stageMeta.push([from, stOff, n])
    stOff += n
  }
  stageBuf.clear()

  // Pack ALL sqCapSpawns into ONE concatenated SAB pair + sorted BigUint64 key table
  const sqCapEntries = [...sqCapBuf.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  let totalSqCapSpawns = 0
  for (const [, b] of sqCapEntries) totalSqCapSpawns += b.avail.length
  const sqCapKeySab = new SharedArrayBuffer(sqCapEntries.length * 8)
  const sqCapSpanSab = new SharedArrayBuffer(sqCapEntries.length * 2 * 4)
  const sqCapAvailSab = new SharedArrayBuffer(totalSqCapSpawns * 4)
  const sqCapVidSab = new SharedArrayBuffer(totalSqCapSpawns * 2)
  const sqCapKeys = new BigUint64Array(sqCapKeySab)
  const sqCapSpan = new Int32Array(sqCapSpanSab)
  const sqCapAvail = new Int32Array(sqCapAvailSab)
  const sqCapVid = new Uint16Array(sqCapVidSab)
  let qcOff = 0
  for (let idx = 0; idx < sqCapEntries.length; idx += 1) {
    const [k, b] = sqCapEntries[idx]!
    const n = b.avail.length
    const ord = Int32Array.from({ length: n }, (_, i) => i).sort((a, c) => b.avail[a]! - b.avail[c]!)
    for (let i = 0; i < n; i += 1) { sqCapAvail[qcOff + i] = b.avail[ord[i]!]!; sqCapVid[qcOff + i] = b.vid[ord[i]!]! }
    sqCapKeys[idx] = k
    sqCapSpan[idx * 2] = qcOff
    sqCapSpan[idx * 2 + 1] = n
    qcOff += n
  }
  sqCapBuf.clear()

  // Pack teamStats (2 teams per session), sqTeams, meetings, and candidates into flat SABs
  const sessTeams = new Map<bigint, { t1?: { w0: number; w1: number; coreIdx: number; air: number }; t2?: { w0: number; w1: number; coreIdx: number; air: number } }>()
  const sqTeamsMap = new Map<number, [number, number, number, number][]>()
  const rawCands: { sessBig: bigint; sessionId: string; team: number; startTime: number; train: boolean; test: boolean }[] = []
  let trainCount = 0
  let testCount = 0
  for (const rs of rawStats.values()) {
    let bestCi = 0, bestN = 0
    for (const [ci, cnt] of rs.cores) if (cnt > bestN) { bestCi = ci; bestN = cnt }
    const air = rs.f + rs.h
    const w0 = (bestCi & 0x3ffff) | ((rs.players & 0xff) << 18) | ((rs.teamWon & 3) << 26)
    const w1 = (rs.f & 31) | ((rs.h & 31) << 5) | ((rs.t & 31) << 10) | ((rs.l & 31) << 15) | ((rs.aa & 31) << 20)
    let st = sessTeams.get(rs.sessBig)
    if (!st) sessTeams.set(rs.sessBig, (st = {}))
    const packed = { w0, w1, coreIdx: bestCi, air }
    if (rs.team === 1) st.t1 = packed
    else st.t2 = packed
    if (bestCi > 0 && rs.players >= 6) {
      let arr = sqTeamsMap.get(bestCi)
      if (!arr) sqTeamsMap.set(bestCi, (arr = []))
      const wonCode = rs.won === true ? 2 : rs.won === false ? 1 : 0
      arr.push([rs.startTime, rs.endTime, rs.availableAt, (air & 0xff) | (wonCode << 8)])
    }
    if (rs.players === TEAM_SIZE && rs.validVeh === TEAM_SIZE && bestN > TEAM_SIZE / 2 && rs.availableAt < until) {
      const test = fit !== 'all' && rs.startTime >= split
      const train = fit !== null && rs.startTime >= fitFrom && (fit === 'all' || rs.availableAt < split)
      if (train || test) {
        rawCands.push({ sessBig: rs.sessBig, sessionId: rs.sessionId, team: rs.team, startTime: rs.startTime, train, test })
        if (train) trainCount += 1
        if (test) testCount += 1
      }
    }
  }
  const meetingsMap = new Map<bigint, [number, number, number][]>()
  for (const rs of rawStats.values()) {
    if (rs.players < 4) continue
    const st = sessTeams.get(rs.sessBig)
    if (!st) continue
    const own = rs.team === 1 ? st.t1 : st.t2
    const opp = rs.team === 1 ? st.t2 : st.t1
    if (!own || !opp || own.coreIdx <= 0 || opp.coreIdx <= 0) continue
    const mk = (BigInt(own.coreIdx) << 20n) | BigInt(opp.coreIdx)
    let arr = meetingsMap.get(mk)
    if (!arr) meetingsMap.set(mk, (arr = []))
    const wonCode = rs.won === true ? 2 : rs.won === false ? 1 : 0
    arr.push([rs.endTime, rs.availableAt, (opp.air & 0xff) | (wonCode << 8)])
  }
  rawStats.clear()

  // Pack tsSessSab + tsValSab sorted by BigInt(sessionId)
  const sortedSess = [...sessTeams.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const tsSessSab = new SharedArrayBuffer(sortedSess.length * 8)
  const tsValSab = new SharedArrayBuffer(sortedSess.length * 4 * 4)
  const tsSess = new BigUint64Array(tsSessSab)
  const tsVal = new Int32Array(tsValSab)
  for (let i = 0; i < sortedSess.length; i += 1) {
    const [sb, st] = sortedSess[i]!
    tsSess[i] = sb
    if (st.t1) { tsVal[i * 4] = st.t1.w0; tsVal[i * 4 + 1] = st.t1.w1 }
    if (st.t2) { tsVal[i * 4 + 2] = st.t2.w0; tsVal[i * 4 + 3] = st.t2.w1 }
  }
  sessTeams.clear()

  // Pack sqTeamsSpanSab + sqTeamsDataSab sorted by endTime per coreIdx
  let totalSqTeams = 0
  for (const arr of sqTeamsMap.values()) totalSqTeams += arr.length
  const sqTeamsSpanSab = new SharedArrayBuffer(coreList.length * 2 * 4)
  const sqTeamsDataSab = new SharedArrayBuffer(totalSqTeams * 4 * 4)
  const sqTeamsSpan = new Int32Array(sqTeamsSpanSab)
  const sqTeamsData = new Int32Array(sqTeamsDataSab)
  let sqtOff = 0
  for (const [ci, arr] of sqTeamsMap) {
    arr.sort((a, b) => a[1] - b[1])
    sqTeamsSpan[ci * 2] = sqtOff
    sqTeamsSpan[ci * 2 + 1] = arr.length
    for (const [sT, eT, aT, pk] of arr) {
      sqTeamsData[sqtOff * 4] = sT
      sqTeamsData[sqtOff * 4 + 1] = eT
      sqTeamsData[sqtOff * 4 + 2] = aT
      sqTeamsData[sqtOff * 4 + 3] = pk
      sqtOff += 1
    }
  }
  sqTeamsMap.clear()

  // Pack meetPairSab + meetSpanSab + meetDataSab sorted by pair key & endTime
  const sortedMeetings = [...meetingsMap.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  let totalMeetings = 0
  for (const [, arr] of sortedMeetings) totalMeetings += arr.length
  const meetPairSab = new SharedArrayBuffer(sortedMeetings.length * 8)
  const meetSpanSab = new SharedArrayBuffer(sortedMeetings.length * 2 * 4)
  const meetDataSab = new SharedArrayBuffer(totalMeetings * 3 * 4)
  const meetPairs = new BigUint64Array(meetPairSab)
  const meetSpan = new Int32Array(meetSpanSab)
  const meetData = new Int32Array(meetDataSab)
  let mOff = 0
  for (let i = 0; i < sortedMeetings.length; i += 1) {
    const [pk, arr] = sortedMeetings[i]!
    arr.sort((a, b) => a[0] - b[0])
    meetPairs[i] = pk
    meetSpan[i * 2] = mOff
    meetSpan[i * 2 + 1] = arr.length
    for (const [eT, aT, val] of arr) {
      meetData[mOff * 3] = eT
      meetData[mOff * 3 + 1] = aT
      meetData[mOff * 3 + 2] = val
      mOff += 1
    }
  }
  meetingsMap.clear()

  // Pack candidates into candSessSab + candMetaSab
  rawCands.sort((a, b) => a.startTime - b.startTime || a.sessionId.localeCompare(b.sessionId) || a.team - b.team)
  const numCands = rawCands.length
  const candSessSab = new SharedArrayBuffer(numCands * 8)
  const candMetaSab = new SharedArrayBuffer(numCands * 2 * 4)
  const candSess = new BigUint64Array(candSessSab)
  const candMeta = new Int32Array(candMetaSab)
  for (let i = 0; i < numCands; i += 1) {
    const c = rawCands[i]!
    candSess[i] = c.sessBig
    candMeta[i * 2] = (c.team & 3) | (c.train ? 4 : 0) | (c.test ? 8 : 0)
    candMeta[i * 2 + 1] = c.startTime
  }
  const numChunks = Math.ceil(numCands / CHUNK_TEAMS_EXTRACT)

  const sharedBytes = stageAvailSab.byteLength + stageVidSab.byteLength
    + sqCapKeySab.byteLength + sqCapSpanSab.byteLength + sqCapAvailSab.byteLength + sqCapVidSab.byteLength
    + tsSessSab.byteLength + tsValSab.byteLength + sqTeamsSpanSab.byteLength + sqTeamsDataSab.byteLength
    + meetPairSab.byteLength + meetSpanSab.byteLength + meetDataSab.byteLength
    + sharkUserSpanSab.byteLength + sharkSnapSab.byteLength + sharkRowsSab.byteLength
    + candSessSab.byteLength + candMetaSab.byteLength

  const globalIdx: SharedGlobalIndex = {
    vehList, coreList, stages, topClans,
    stageAvailSab, stageVidSab, stageMeta,
    sqCapKeySab, sqCapSpanSab, sqCapAvailSab, sqCapVidSab,
    tsSessSab, tsValSab, sqTeamsSpanSab, sqTeamsDataSab,
    meetPairSab, meetSpanSab, meetDataSab,
    sharkUsers, sharkUserSpanSab, sharkSnapSab, sharkRowsSab,
    candSessSab, candMetaSab, numCands, numChunks,
  }
  return { globalIdx, trainCount, testCount, sharedBytes }
}

function defaultShippedWeights(): KnownWeights {
  return {
    vehicle: {
      session: [...KNOWN_TEAM_VEHICLE_REGIME_WEIGHTS.session],
      break: [...KNOWN_TEAM_VEHICLE_REGIME_WEIGHTS.break],
    },
    vehicleNeural: WARM_SET_MLP.hidden > 0 ? WARM_SET_MLP : null,
    newVehicle: {
      cold: [...NEW_VEHICLE_REGIME_WEIGHTS.cold],
      warm: [...NEW_VEHICLE_REGIME_WEIGHTS.warm],
    },
    newVehicleNeural: NEW_VEHICLE_SET_MLP.hidden > 0 ? NEW_VEHICLE_SET_MLP : null,
    opponentAir: { ...OPPONENT_AIR_WEIGHTS },
    teamPotential5: {
      noFlags: { ...TEAM_POTENTIAL_5_MODEL.noFlags, weights: [...TEAM_POTENTIAL_5_MODEL.noFlags.weights] },
      flags: { ...TEAM_POTENTIAL_5_MODEL.flags, weights: [...TEAM_POTENTIAL_5_MODEL.flags.weights] },
    },
    teamPotential: {
      noFlags: { tau: TEAM_POTENTIAL_MODEL.noFlags.tau, weights: [...TEAM_POTENTIAL_MODEL.noFlags.weights] },
      flags: { tau: TEAM_POTENTIAL_MODEL.flags.tau, weights: [...TEAM_POTENTIAL_MODEL.flags.weights] },
    },
    setup: { flags: { ...KNOWN_TEAM_SETUP_CALIBRATION.flags }, noFlags: { ...KNOWN_TEAM_SETUP_CALIBRATION.noFlags } },
    kills: KILL_LIKELIHOODS,
    airKnots: { flags: [...KNOWN_TEAM_AIR_KNOTS.flags], noFlags: [...KNOWN_TEAM_AIR_KNOTS.noFlags], flagsAllIn: [...KNOWN_TEAM_AIR_KNOTS.flagsAllIn] },
    capAir: NO_CAP_AIR_WEIGHTS,
  }
}

export async function knownTeamBacktest(
  dbPath: string,
  dict: VehicleDict,
  split: number,
  options: {
    fit: FitMode | null
    fitFrom: number
    until: number
    statshark: boolean
    threads: number
    variants?: RegExp | undefined
    unreadLive?: boolean
    fullMoments?: boolean
    saveWeights?: string | undefined
    loadWeights?: string | undefined
    writeBundle?: string | undefined
  },
): Promise<void> {
  const started = performance.now()
  const elapsed = () => `${((performance.now() - started) / 1000).toFixed(1)} s`
  const parts = Math.max(1, options.threads)

  const { globalIdx, trainCount, testCount, sharedBytes } = loadGlobalIndex(
    dbPath, dict, split, options.fit, options.fitFrom, options.statshark, options.until,
  )
  console.log(`known team v7: ${testCount} holdout teams from ${new Date(split * 1000).toISOString().slice(0, 10)}, ${trainCount} train teams (${globalIdx.numChunks} work-stealing chunks on ${parts} threads, ${(sharedBytes / 1048576).toFixed(1)} MiB zero-copy SAB; index built in ${elapsed()})`)

  const streamWorkers = Array.from({ length: parts }, (_, workerId) => new Worker(new URL(import.meta.url), {
    workerData: {
      kind: 'scout-known-v7', role: 'stream', workerId, dbPath, dict, globalIdx,
      unreadLive: options.unreadLive ?? false, fullMoments: options.fullMoments ?? false,
      statsharkEnabled: options.statshark,
    } satisfies WorkerBoot,
  }))
  const runStream = <T>(msg: Record<string, unknown>): Promise<T[]> => Promise.all(
    streamWorkers.map((w) => new Promise<T>((res, rej) => {
      const onM = (v: T) => { w.off('error', onE); res(v) }
      const onE = (e: Error) => { w.off('message', onM); rej(e) }
      w.once('message', onM); w.once('error', onE); w.postMessage(msg)
    })),
  )

  const weights: KnownWeights = options.loadWeights
    ? JSON.parse(readFileSync(options.loadWeights, 'utf8')) as KnownWeights
    : defaultShippedWeights()

  // Helper: fit split-head Cross-Option Set-MLP (mean + max pooling) on ONE SharedArrayBuffer using 28 work-stealing compute threads!
  const trainSetMlpOnSab = async (opts: {
    label: string
    dim: number
    hidden: number
    numEvents: number
    chunkSize: number
    secBitIsPrimary: boolean
    evStartSab: SharedArrayBuffer
    evCountSab: SharedArrayBuffer
    evChosenSab: SharedArrayBuffer
    evFlagsSab: SharedArrayBuffer
    featsSab: SharedArrayBuffer
    penalties: readonly number[]
    epochs: number
    lr0: number
    wdMlp: number
    seed: number
  }): Promise<{ linPrimary: number[]; linSecondary: number[]; mlp: SetMlpWeights }> => {
    const { dim: D, hidden: H, numEvents, chunkSize, secBitIsPrimary } = opts
    const P = 2 * D + 3 * H * D + 3 * H
    const linStride = D + D * D + 1
    const maxOutStride = Math.max(linStride, P + 2, 12)
    const ctrlSab = new SharedArrayBuffer(8)
    const ctrl = new Int32Array(ctrlSab)
    const paramSab = new SharedArrayBuffer(Math.max(D, P) * 8)
    const paramBuf = new Float64Array(paramSab)
    const gradOutSab = new SharedArrayBuffer(parts * maxOutStride * 8)

    const cWorkers = Array.from({ length: parts }, (_, workerId) => new Worker(new URL(import.meta.url), {
      workerData: {
        kind: 'scout-known-v7', role: 'compute', workerId, numEvents, dim: D,
        evStartSab: opts.evStartSab, evCountSab: opts.evCountSab, evChosenSab: opts.evChosenSab,
        evFlagsSab: opts.evFlagsSab, featsSab: opts.featsSab, ctrlSab, paramSab, gradOutSab,
      } satisfies WorkerBoot,
    }))
    const runCompute = (msg: Record<string, unknown>, totalChunks: number) => {
      ctrl[1] = totalChunks
      Atomics.store(ctrl, 0, 0)
      return Promise.all(cWorkers.map((w) => new Promise<void>((res, rej) => {
        const onM = () => { w.off('error', onE); res() }
        const onE = (e: Error) => { w.off('message', onM); rej(e) }
        w.once('message', onM); w.once('error', onE); w.postMessage(msg)
      })))
    }
    const totalChunks = Math.ceil(numEvents / chunkSize)

    // 1. Exact damped Newton fit for primary & secondary linear heads!
    const fitLinearSplit = async (splitMode: 'primary' | 'secondary') => {
      return dampedNewton(new Array<number>(D).fill(0), async (w) => {
        paramBuf.set(w, 0)
        await runCompute({ op: 'clogitMoments', splitMode, chunkSize }, totalChunks)
        const grad = new Array<number>(D).fill(0)
        const hess = new Array<number>(D * D).fill(0)
        let ll = 0
        for (let p = 0; p < parts; p += 1) {
          const out = new Float64Array(gradOutSab, p * linStride * 8, linStride)
          for (let i = 0; i < D; i += 1) grad[i]! += out[i]!
          for (let i = 0; i < D * D; i += 1) hess[i]! += out[D + i]!
          ll += out[D + D * D]!
        }
        for (let i = 0; i < D; i += 1) for (let j = 0; j < i; j += 1) hess[i * D + j] = hess[j * D + i]!
        return { grad, hess, ll }
      }, opts.penalties, 20)
    }
    // Note: in clogitMoments, bit1===0 is 'primary' and bit1===1 is 'secondary'.
    // For warm: bit1=afterBreak -> bit1===0 is session (primary), bit1===1 is break (secondary).
    // For newVehicle: bit1=isCold -> bit1===1 is cold (primary), bit1===0 is warm (secondary).
    const wBit0 = await fitLinearSplit('primary')
    const wBit1 = await fitLinearSplit('secondary')
    const linPInit = secBitIsPrimary ? wBit1 : wBit0
    const linSInit = secBitIsPrimary ? wBit0 : wBit1

    const evalMlp = async (params: Float64Array) => {
      paramBuf.set(params, 0)
      await runCompute({ op: 'mlpStep', H, isEval: true, chunkSize, secBitIsPrimary }, totalChunks)
      const t = new Float64Array(12)
      for (let p = 0; p < parts; p += 1) {
        const out = new Float64Array(gradOutSab, p * 12 * 8, 12)
        for (let i = 0; i < 12; i += 1) t[i]! += out[i]!
      }
      return t
    }

    // Evaluate pure linear baseline before MLP training
    const params = new Float64Array(P)
    params.set(linPInit, 0)
    params.set(linSInit, D)
    const linEv = await evalMlp(params)
    if (linEv[0]! > 0) {
      console.log(`  [${opts.label}] split linear OOS (n=${linEv[0]}): top1=${pct(linEv[1]! / linEv[0]!)} top3=${pct(linEv[2]! / linEv[0]!)} LL=${(linEv[3]! / linEv[0]!).toFixed(4)} | pri=${pct(linEv[5]! / Math.max(1, linEv[4]!))}/${(linEv[7]! / Math.max(1, linEv[4]!)).toFixed(4)} | sec=${pct(linEv[9]! / Math.max(1, linEv[8]!))}/${(linEv[11]! / Math.max(1, linEv[8]!)).toFixed(4)} (${elapsed()})`)
    }

    // 2. Initialize Set-MLP weights cleanly around exact Newton linear solution & run Full-Batch AdamW + Cosine LR!
    const rand = mulberry32(opts.seed)
    const offW1 = 2 * D
    const offWMean = offW1 + H * D
    const offWMax = offWMean + H * D
    const offB1 = offWMax + H * D
    const offVP = offB1 + H
    const offVS = offVP + H
    const scaleW = 0.08 / Math.sqrt(D)
    for (let i = offW1; i < offB1; i += 1) params[i] = (rand() * 2 - 1) * scaleW
    for (let h = 0; h < H; h += 1) {
      params[offB1 + h] = 0
      params[offVP + h] = (rand() * 2 - 1) * 0.015
      params[offVS + h] = (rand() * 2 - 1) * 0.015
    }
    const m = new Float64Array(P)
    const v = new Float64Array(P)
    const grad = new Float64Array(P)
    const beta1 = 0.9, beta2 = 0.999, eps = 1e-8
    const outStride = P + 2

    for (let ep = 1; ep <= opts.epochs; ep += 1) {
      paramBuf.set(params, 0)
      await runCompute({ op: 'mlpStep', H, isEval: false, chunkSize, secBitIsPrimary }, totalChunks)
      grad.fill(0)
      let nTr = 0, trLoss = 0
      for (let p = 0; p < parts; p += 1) {
        const out = new Float64Array(gradOutSab, p * outStride * 8, outStride)
        for (let i = 0; i < P; i += 1) grad[i]! += out[i]!
        nTr += out[P]!
        trLoss += out[P + 1]!
      }
      if (!(nTr > 0)) break
      const invN = 1 / nTr
      // Negative log-likelihood gradient + L2 regularization (matching Newton L2 on linear, wdMlp on neural weights).
      let gNorm2 = 0
      for (let i = 0; i < P; i += 1) {
        let g = -grad[i]! * invN
        if (i < D) g += (opts.penalties[i]! * invN) * params[i]!
        else if (i < 2 * D) g += (opts.penalties[i - D]! * invN) * params[i]!
        else if (i < offB1 || i >= offVP) g += opts.wdMlp * params[i]!
        grad[i] = g
        gNorm2 += g * g
      }
      const gNorm = Math.sqrt(gNorm2)
      const clip = gNorm > 5.0 ? 5.0 / gNorm : 1.0
      const lr = opts.lr0 * (0.04 + 0.96 * 0.5 * (1 + Math.cos((Math.PI * (ep - 1)) / opts.epochs)))
      const bc1 = 1 - beta1 ** ep
      const bc2 = 1 - beta2 ** ep
      for (let i = 0; i < P; i += 1) {
        const gi = grad[i]! * clip
        m[i] = beta1 * m[i]! + (1 - beta1) * gi
        v[i] = beta2 * v[i]! + (1 - beta2) * gi * gi
        const step = lr * (m[i]! / bc1) / (Math.sqrt(v[i]! / bc2) + eps)
        params[i]! -= step
      }
      if (ep === 1 || ep % 20 === 0 || ep === opts.epochs) {
        const ev = await evalMlp(params)
        const evStr = ev[0]! > 0
          ? ` | OOS top1=${pct(ev[1]! / ev[0]!)} top3=${pct(ev[2]! / ev[0]!)} LL=${(ev[3]! / ev[0]!).toFixed(4)} (pri=${(ev[7]! / Math.max(1, ev[4]!)).toFixed(4)} sec=${(ev[11]! / Math.max(1, ev[8]!)).toFixed(4)})`
          : ''
        console.log(`  [${opts.label}] ep ${ep}/${opts.epochs}: trainLL=${(trLoss / nTr).toFixed(4)} lr=${lr.toFixed(4)}${evStr} (${elapsed()})`)
      }
    }

    await Promise.all(cWorkers.map((w) => { w.postMessage({ op: 'close' }); return w.terminate() }))
    return {
      linPrimary: roundArr(Array.from(params.subarray(0, D)), 4),
      linSecondary: roundArr(Array.from(params.subarray(D, 2 * D)), 4),
      mlp: {
        dim: D,
        hidden: H,
        w1: roundArr(Array.from(params.subarray(offW1, offWMean)), 4),
        wMean: roundArr(Array.from(params.subarray(offWMean, offWMax)), 4),
        wMax: roundArr(Array.from(params.subarray(offWMax, offB1)), 4),
        b1: roundArr(Array.from(params.subarray(offB1, offVP)), 4),
        vPrimary: roundArr(Array.from(params.subarray(offVP, offVS)), 4),
        vSecondary: roundArr(Array.from(params.subarray(offVS, P)), 4),
      },
    }
  }

  if (options.fit === 'train' || options.fit === 'all' || options.fit === 'warm' || options.fit === 'first-vehicle') {
    const useAll = options.fit === 'all'
    // === STAGE A: Warm Regime-Split Linear + Cross-Option Set-MLP (D=91, H=32) ===
    // Cap warm SAB strictly <= 2.75 GiB (7.5M rows * 91 * 4 bytes) with uniform stride so zero late chunks truncate!
    const targetWarmTeams = 100_000
    const warmTrainStride = Math.max(1, Math.ceil(trainCount / targetWarmTeams))
    const warmTestStride = useAll ? 0 : Math.max(1, Math.ceil(testCount / 20_000))
    const maxWarmEvents = 1_150_000
    const maxWarmRows = 7_500_000
    {
      const extCtrlSab = new SharedArrayBuffer(12)
      const extCtrl = new Int32Array(extCtrlSab)
      const evStartSab = new SharedArrayBuffer(maxWarmEvents * 4)
      const evCountSab = new SharedArrayBuffer(maxWarmEvents * 2)
      const evChosenSab = new SharedArrayBuffer(maxWarmEvents * 2)
      const evFlagsSab = new SharedArrayBuffer(maxWarmEvents)
      const featsSab = new SharedArrayBuffer(maxWarmRows * VEHICLE_DIM * 4)
      await runStream({
        op: 'extractWarm', ctrlSab: extCtrlSab, evStartSab, evCountSab, evChosenSab, evFlagsSab, featsSab,
        maxEvents: maxWarmEvents, maxRows: maxWarmRows, trainStride: warmTrainStride, testStride: warmTestStride,
      })
      const numWarmEvents = Math.min(maxWarmEvents, extCtrl[1]!)
      const usedWarmRows = Math.min(maxWarmRows, extCtrl[2]!)
      console.log(`Stage A (warm): extracted ${numWarmEvents} events (${usedWarmRows} rows, ${(featsSab.byteLength / 1e9).toFixed(2)} GB SAB, stride=${warmTrainStride}) in ${elapsed()}`)
      const warmPenalties = VEHICLE_FEATURES.map((f) => (f === 'sharkLogBattles' || f === 'sharkNotPlayed') ? SHARK_L2 : L2)
      const fittedWarm = await trainSetMlpOnSab({
        label: 'WARM', dim: VEHICLE_DIM, hidden: WARM_MLP_HIDDEN, numEvents: numWarmEvents,
        chunkSize: CHUNK_EVENTS_WARM, secBitIsPrimary: false,
        evStartSab, evCountSab, evChosenSab, evFlagsSab, featsSab,
        penalties: warmPenalties, epochs: 70, lr0: 0.025, wdMlp: 3e-4, seed: 1337,
      })
      weights.vehicle = { session: fittedWarm.linPrimary, break: fittedWarm.linSecondary }
      weights.vehicleNeural = fittedWarm.mlp
    }
  }

  if (options.fit === 'train' || options.fit === 'all' || options.fit === 'first-vehicle') {
    // === STAGE B: Cold & Warm-Unseen Split Linear + Cross-Option Set-MLP (D=42, H=24) ===
    // Unseen outcomes can become the majority after bulk replay reparses.
    // Bound the fit by resampling the whole chronology if the sample exceeds the buffer.
    let sampleStride = Math.max(1, Math.ceil(trainCount * TEAM_SIZE / 20_000))
    const maxNewEvents = 32_000
    const maxNewRows = 3_600_000
    {
      const extCtrlSab = new SharedArrayBuffer(12)
      const extCtrl = new Int32Array(extCtrlSab)
      const evStartSab = new SharedArrayBuffer(maxNewEvents * 4)
      const evCountSab = new SharedArrayBuffer(maxNewEvents * 2)
      const evChosenSab = new SharedArrayBuffer(maxNewEvents * 2)
      const evFlagsSab = new SharedArrayBuffer(maxNewEvents)
      const featsSab = new SharedArrayBuffer(maxNewRows * NEW_DIM * 4)
      while (true) {
        extCtrl.fill(0)
        await runStream({
          op: 'extractNew', ctrlSab: extCtrlSab, evStartSab, evCountSab, evChosenSab, evFlagsSab, featsSab,
          maxEvents: maxNewEvents, maxRows: maxNewRows, sampleStride,
        })
        const overflow = Math.max(extCtrl[1]! / maxNewEvents, extCtrl[2]! / maxNewRows)
        if (overflow <= 1) break
        sampleStride = Math.ceil(sampleStride * overflow * 1.15)
      }
      const numNewEvents = extCtrl[1]!
      const usedNewRows = extCtrl[2]!
      console.log(`Stage B (new-vehicle): extracted ${numNewEvents} events (${usedNewRows} rows, ${(featsSab.byteLength / 1e9).toFixed(2)} GB SAB, stride=${sampleStride}) in ${elapsed()}`)
      const newPenalties = NEW_VEHICLE_FEATURES.map((f) => (f === 'logBattles' || f === 'notPlayed' || f === 'sharkRbLogBattles') ? SHARK_L2 : L2)
      const fittedNew = await trainSetMlpOnSab({
        label: 'NEW', dim: NEW_DIM, hidden: NEW_MLP_HIDDEN, numEvents: numNewEvents,
        chunkSize: CHUNK_EVENTS_NEW, secBitIsPrimary: true,
        evStartSab, evCountSab, evChosenSab, evFlagsSab, featsSab,
        penalties: newPenalties, epochs: 40, lr0: 0.025, wdMlp: 4e-4, seed: 2026,
      })
      weights.newVehicle = { cold: fittedNew.linPrimary, warm: fittedNew.linSecondary }
      weights.newVehicleNeural = fittedNew.mlp
    }
  }

  if (options.fit === 'train' || options.fit === 'all') {
    // === STAGE C: Exact 495-State 5-Class Joint Team Factor Graph (noFlags & flags) ===
    {
      const targetPotTeams = 80_000
      const potStride = Math.max(1, Math.ceil(trainCount / targetPotTeams))
      const maxNF = 95_000
      const maxFL = 190_000
      const extCtrlSab = new SharedArrayBuffer(12)
      const extCtrl = new Int32Array(extCtrlSab)
      const noFlagsSab = new SharedArrayBuffer(maxNF * TEAM5_REC_STRIDE * 4)
      const flagsSab = new SharedArrayBuffer(maxFL * TEAM5_REC_STRIDE * 4)
      await runStream({
        op: 'extractTeam5', ctrlSab: extCtrlSab, noFlagsSab, flagsSab, maxNF, maxFL, weights, stride: potStride,
      })
      const nNF = Math.min(maxNF, extCtrl[1]!)
      const nFL = Math.min(maxFL, extCtrl[2]!)
      console.log(`Stage C (495-state factor graph): extracted ${nNF} noFlags + ${nFL} flags samples in ${elapsed()}`)

      const fitPot5 = async (label: string, recSab: SharedArrayBuffer, count: number): Promise<TeamPotential5Model> => {
        const ctrlSab = new SharedArrayBuffer(8)
        const ctrl = new Int32Array(ctrlSab)
        const paramSab = new SharedArrayBuffer(TEAM5_PARAM_DIM * 8)
        const paramBuf = new Float64Array(paramSab)
        const strideOut = TEAM5_PARAM_DIM + TEAM5_PARAM_DIM * TEAM5_PARAM_DIM + 1
        const gradOutSab = new SharedArrayBuffer(parts * strideOut * 8)
        const cWorkers = Array.from({ length: parts }, (_, workerId) => new Worker(new URL(import.meta.url), {
          workerData: {
            kind: 'scout-known-v7', role: 'compute', workerId, numEvents: count, dim: TEAM5_PARAM_DIM,
            recSab, ctrlSab, paramSab, gradOutSab,
          } satisfies WorkerBoot,
        }))
        const totalChunks = Math.ceil(count / CHUNK_TEAMS_POT5)
        // Zero L2 on air5plus (index 4 + 4 = 8) so the illegal 5+-air cap is never shrunk!
        const penalties = [0.05, 0.05, 0.05, 0.05, ...TEAM_POTENTIAL_5_FEATURES.map((f) => f === 'air5plus' ? 0.0 : 0.5)]
        const start = [0.85, 0, 0, 0, ...new Array<number>(PHI5_DIM).fill(0)]
        start[4 + 4] = -8
        const fitted = await dampedNewton(start, async (p) => {
          paramBuf.set(p, 0)
          ctrl[1] = totalChunks
          Atomics.store(ctrl, 0, 0)
          await Promise.all(cWorkers.map((w) => new Promise<void>((res, rej) => {
            const onM = () => { w.off('error', onE); res() }
            const onE = (e: Error) => { w.off('message', onM); rej(e) }
            w.once('message', onM); w.once('error', onE); w.postMessage({ op: 'team5Moments' })
          })))
          const grad = new Array<number>(TEAM5_PARAM_DIM).fill(0)
          const hess = new Array<number>(TEAM5_PARAM_DIM * TEAM5_PARAM_DIM).fill(0)
          let ll = 0
          for (let wi = 0; wi < parts; wi += 1) {
            const out = new Float64Array(gradOutSab, wi * strideOut * 8, strideOut)
            for (let i = 0; i < TEAM5_PARAM_DIM; i += 1) grad[i]! += out[i]!
            for (let i = 0; i < TEAM5_PARAM_DIM * TEAM5_PARAM_DIM; i += 1) hess[i]! += out[TEAM5_PARAM_DIM + i]!
            ll += out[TEAM5_PARAM_DIM + TEAM5_PARAM_DIM * TEAM5_PARAM_DIM]!
          }
          for (let i = 0; i < TEAM5_PARAM_DIM; i += 1) {
            for (let j = 0; j < i; j += 1) hess[i * TEAM5_PARAM_DIM + j] = hess[j * TEAM5_PARAM_DIM + i]!
          }
          return { grad, hess, ll }
        }, penalties, 20)
        await Promise.all(cWorkers.map((w) => { w.postMessage({ op: 'close' }); return w.terminate() }))
        const model: TeamPotential5Model = {
          tau0: Number(fitted[0]!.toFixed(4)),
          tauWon: Number(fitted[1]!.toFixed(4)),
          tauLost: Number(fitted[2]!.toFixed(4)),
          tauGap: Number(fitted[3]!.toFixed(4)),
          weights: roundArr(fitted.slice(4), 3),
        }
        console.log(`  TEAM_POTENTIAL_5_MODEL.${label} (${count} samples): tau=(${model.tau0}, won=${model.tauWon}, lost=${model.tauLost}, gap=${model.tauGap}), air5+=${model.weights[4]} (${elapsed()})`)
        return model
      }

      weights.teamPotential5 = {
        noFlags: await fitPot5('noFlags', noFlagsSab, nNF),
        flags: await fitPot5('flags', flagsSab, nFL),
      }
    }

    // === STAGE D: Setup Calibrations & Monotone Air Knots ===
    {
      const setupStride = Math.max(1, Math.floor(trainCount / 45_000))
      const setupCtrl = new SharedArrayBuffer(4)
      const samples = (await runStream<number[]>({ op: 'setupAndAir', kind: 'setup', test: false, ctrlSab: setupCtrl, weights, stride: setupStride })).flat()
      const split6 = (list: number[], flagBit: number) => {
        const rows: number[][] = []
        for (let o = 0; o + 6 <= list.length; o += 6) if (list[o] === flagBit) rows.push(list.slice(o + 1, o + 6))
        return rows
      }
      for (const flagBit of [0, 1]) {
        const rows = split6(samples, flagBit)
        if (rows.length === 0) continue
        const composition = await fitLogistic(rows.map((r) => compositionCalibrationFeatures(r[0]!)), rows.map((r) => r[1]!))
        const airFit = await fitLogistic(rows.map((r) => airCalibrationFeatures(r[2]!, r[3] === 1)), rows.map((r) => r[4]!))
        weights.setup[flagBit ? 'flags' : 'noFlags'] = { air: roundArr(airFit, 3), composition: roundArr(composition, 3) }
        console.log(`  KNOWN_TEAM_SETUP_CALIBRATION.${flagBit ? 'flags' : 'noFlags'} air=${format(airFit)} comp=${format(composition)} (${rows.length} samples)`)
      }
      const airCtrl = new SharedArrayBuffer(4)
      const airParts = (await runStream<number[]>({ op: 'setupAndAir', kind: 'air', test: false, ctrlSab: airCtrl, weights, stride: setupStride })).flat()
      for (const [mode, tag] of [['noFlags', 0], ['flags', 1], ['flagsAllIn', 2]] as const) {
        const points: { x: number; y: number }[] = []
        for (let o = 0; o + 3 <= airParts.length; o += 3) if (airParts[o] === tag) points.push({ x: airParts[o + 1]!, y: airParts[o + 2]! })
        weights.airKnots[mode] = isotonicKnots(points)
      }
      console.log(`  KNOWN_TEAM_AIR_KNOTS fitted (${elapsed()})`)
    }

  }
  if (options.fit === 'air') {
    const parts = await runStream<number[]>({ op: 'setupAndAir', kind: 'air', test: false, stride: 1,
      ctrlSab: new SharedArrayBuffer(4), weights, preSpawnOnly: true })
    const points: [number, number][] = []
    for (const part of parts) {
      for (let i = 0; i + 2 < part.length; i += 3) points.push([part[i + 1]!, part[i + 2]!])
    }
    weights.airKnots.noFlags = await fitPreSpawnAirOdds(points, weights.airKnots.noFlags)
  }
  if (options.fit) {
    if (options.saveWeights) {
      writeFileSync(options.saveWeights, JSON.stringify(weights, null, 2))
      console.log(`Saved fitted v7 weights to ${options.saveWeights}`)
    }
    if (options.writeBundle) {
      const trainedThrough = new Date((Math.min(options.fit === 'all' ? options.until : split, options.until) - 1) * 1000).toISOString().slice(0, 10)
      const bundle = await saveScoutWeightsBundle(options.writeBundle, {
        trainedThrough,
        knownTeam: {
          vehicle: weights.vehicle,
          vehicleNeural: weights.vehicleNeural,
          newVehicle: weights.newVehicle,
          newVehicleNeural: weights.newVehicleNeural,
          teamPotential5: weights.teamPotential5,
          setup: weights.setup,
          airKnots: weights.airKnots,
        },
      })
      console.log(`Updated validated weights bundle at ${options.writeBundle} (trainedThrough ${bundle.trainedThrough}, hash ${scoutWeightsHash(bundle)})`)
    }
  }

  // === STAGE E: Strict Holdout Evaluation across ALL 28 Work-Stealing Threads ===
  const variants: Variant[] = []
  const add = (name: string, model: ModelKind, moment: Moment | null, flag: 'operator' | 'nation' = 'operator', icons = true, statshark = true, kills: Variant['kills'] = null) => {
    variants.push({ name, model, moment, flag, icons, statshark, kills })
  }
  if (options.fullMoments) {
    for (const model of ['before', 'guess', 'full'] as const) for (const moment of [null, 'all', 30, 180] as const) add(model, model, moment)
    for (const moment of [10, 60, 120, 300] as const) add('full', 'full', moment)
    for (const moment of ['all', 30, 180] as const) add('full, icons not in the picture', 'full', moment, 'operator', false)
    for (const moment of ['all', 30] as const) add('full, nation flags', 'full', moment, 'nation')
    if (options.statshark) for (const moment of [null, 'all'] as const) add('full without StatShark', 'full', moment, 'operator', true, false)
    for (const moment of [60, 120, 180, 300] as const) add('full + kills', 'full', moment, 'operator', true, true, 'moment')
    for (const moment of [120, 180, 300] as const) add('full + kills, timer not read', 'full', moment, 'operator', true, true, 'unknown')
  } else {
    for (const model of ['before', 'guess', 'full'] as const) for (const moment of [null, 'all'] as const) add(model, model, moment)
    add('full', 'full', 30)
    add('full, icons not in the picture', 'full', 30, 'operator', false)
    for (const moment of ['all', 30] as const) add('full, nation flags', 'full', moment, 'nation')
    if (options.statshark) add('full without StatShark', 'full', null, 'operator', true, false)
  }
  const label = (variant: Variant) => `${variant.name}, ${variant.moment === null ? 'no flags' : variant.moment === 'all' ? 'everyone in a vehicle' : `${variant.moment} s after the first spawn`}`
  if (options.variants) variants.splice(0, variants.length, ...variants.filter((v) => options.variants!.test(label(v))))

  if (testCount > 0 && variants.length > 0) {
    const evalCtrl = new SharedArrayBuffer(4)
    const evalParts = await runStream<{ tallies: Tally[]; teamsScored: number }>({ op: 'evaluate', ctrlSab: evalCtrl, weights, variants })
    const tallies = variants.map(() => emptyTally())
    for (const part of evalParts) part.tallies.forEach((tally, i) => mergeTally(tallies[i]!, tally))
    console.log(`scored ${evalParts.reduce((s, p) => s + p.teamsScored, 0)} teams (${elapsed()})`)
    variants.forEach((variant, index) => {
      const t = tallies[index]!
      if (t.n === 0) return
      const when = label(variant).slice(variant.name.length + 2)
      const detail = variant.moment === null ? '' : `; in a vehicle ${pct(t.inVehicle / (t.teams * TEAM_SIZE))}, operator flags said ${pct(t.operator / t.teams)}`
      const shark = t.shark.n > 0 ? `; with StatShark (${t.shark.n}) ${pct(t.shark.top1 / t.shark.n)} / ${(t.shark.loss / t.shark.n).toFixed(4)}` : ''
      const neverStr = t.neverN > 0 ? `; never-spawned lineup (${t.neverN}) top1 ${pct(t.neverTop1 / t.neverN)}, top3 ${pct(t.neverTop3 / t.neverN)}, LL ${(t.neverLoss / t.neverN).toFixed(3)}` : ''
      const s3hStr = t.stage3hN > 0 ? `; stage_0_3h (${t.stage3hN}) top1 ${pct(t.stage3hTop1 / t.stage3hN)}, LL ${(t.stage3hLoss / t.stage3hN).toFixed(3)}` : ''
      console.log(`  ${variant.name}, ${when}: first ${pct(t.top1 / t.n)} (${t.top1}/${t.n}), three ${pct(t.top3 / t.n)} (${t.top3}), log loss ${(t.loss / t.n).toFixed(4)} (new as one ${(t.lumped / t.n).toFixed(4)}), class ${pct(t.classTop1 / t.classN)} (loss ${(t.classLoss / t.classN).toFixed(4)}); cold (${t.coldN}) top1 ${pct(t.coldTop1 / Math.max(1, t.coldN))}, top3 ${pct(t.coldTop3 / Math.max(1, t.coldN))}, LL ${(t.coldLoss / Math.max(1, t.coldN)).toFixed(3)} (clsLL ${(t.coldClassLoss / Math.max(1, t.coldClassN)).toFixed(4)})${neverStr}${s3hStr}${shark}${detail}`)
      console.log(`    setup (${t.setupTeams} teams): most likely right ${pct(t.compHit / t.setupTeams)} (said ${pct(t.compSaid / t.setupTeams)}), aircraft off by ${(t.airError / t.setupTeams).toFixed(3)}; any air ${pct(t.airHit / t.setupTeams)} right, log loss ${(t.airLoss / t.setupTeams).toFixed(4)}, Brier ${(t.airBrier / t.setupTeams).toFixed(4)}`)
      if ((variant.moment === null || variant.moment === 'all') && variant.model === 'full' && variant.icons && variant.flag === 'operator' && variant.statshark) {
        console.log('    first vehicle, said → happened:')
        printBins(t.bins, PROB_EDGES, '      ')
        console.log('    most likely setup, said → happened:')
        printBins(t.comp, COMPOSITION_EDGES, '      ')
        console.log('    at least one aircraft, said → happened:')
        printBins(t.air, PROB_EDGES, '      ')
      }
    })
  }

  await Promise.all(streamWorkers.map((w) => { w.postMessage({ op: 'close' }); return w.terminate() }))
  console.log(`done in ${elapsed()}`)
}

if (!isMainThread && (workerData as WorkerBoot | null)?.kind === 'scout-known-v7') {
  const boot = workerData as WorkerBoot
  if (boot.role === 'stream') await runStreamWorker(boot)
  else runComputeWorker(boot)
}
