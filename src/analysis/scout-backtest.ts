// Backtest & 100% work-stealing multi-threaded trainer for the /scout model
// (`predictScout`, src/scout/model.ts) on a copy of the database:
// every squadron team-battle is predicted as if /scout ran QUERY_DELAY_SEC after
// its start, from the battles the bot had stored by then (live ingest
// simulated for backfilled ones).
// --known-team instead scores/fits the picture path (scout-known-backtest.ts).
// Run: npm run scout:backtest -- <copy.db> [--fit | --fit-all] [--known-team [--statshark] [--unread-live] [--variants REGEX]]
//      [--split YYYY-MM-DD] [--fit-from YYYY-MM-DD] [--threads N] [--vehicles data/wt-vehicles.json]
//      [--save-weights path.json] [--load-weights path.json]
// Read-only; never point it at the live data/wtbot.db while the bot writes it.
import { existsSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { recommendedStageAt } from '../clan-season.js'
import {
  AIR_CALIBRATION,
  COMPOSITION_CALIBRATION,
  GROUP_MIN_SHARED,
  ROSTER_FEATURES,
  ROSTER_WEIGHTS,
  SCOUT_CLASSES,
  SESSION_GAP_SEC,
  SQUADRON_AIR_KNOTS,
  TEAM_COMP5_COUNT,
  TEAM_COMP5_LIST,
  TEAM_POTENTIAL_5_FEATURES,
  TEAM_POTENTIAL_5_MODEL,
  TEAM_SIZE,
  VEHICLE_FEATURES,
  VEHICLE_REGIME_WEIGHTS,
  airCalibrationFeatures,
  buildTeamPotential5Context,
  capClassShares,
  compositionCalibrationFeatures,
  exactTeamDist5,
  knownBattles,
  periodBounds,
  predictScout,
  rosterCandidates,
  stageAt,
  teamComp5Index,
  teamPotential5Features,
  vehicleChoiceFeatures,
  vehicleHistories,
  type ChanceKnots,
  type ScoutBattle,
  type ScoutClass,
  type ScoutStage,
  type SetupCalibration,
  type TeamPotential5Context,
  type TeamPotential5Model,
} from '../scout/model.js'
import { saveScoutWeightsBundle, scoutWeightsHash } from '../scout/weights-store.js'
import { isotonicKnots, knownTeamBacktest } from './scout-known-backtest.js'
import type { VehicleClass, VehicleDict } from '../wrpl/vehicles.js'
import { attachVehicleRatingHistory, vehicleBrOf } from '../wrpl/vehicle-ratings.js'

const QUERY_DELAY_SEC = 20
const SIMULATED_INGEST_SEC = 40
const LIVE_INGEST_MAX_SEC = 600
const MIN_SQUADRON_ROWS = 4
const HISTORY_SEC = 15 * 86_400
const L2 = 0.05
const ROSTER_DIM = ROSTER_FEATURES.length // 28
const VEHICLE_DIM = VEHICLE_FEATURES.length // 91
const PHI5_DIM = TEAM_POTENTIAL_5_FEATURES.length // 52
const TEAM5_PARAM_DIM = 4 + PHI5_DIM // 56
const TEAM5_CTX_LEN = 18
const TEAM5_REC_STRIDE = TEAM_COMP5_COUNT + TEAM5_CTX_LEN + 1 // 514
const CHUNK_ROSTER_ROWS = 4096
const CHUNK_VEH_EVENTS = 256
const CHUNK_POT5_EVENTS = 64
const PROB_EDGES = [0, 0.1, 0.3, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 1.0001]
const COMPOSITION_EDGES = [0, 0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.6, 1.0001]

type Regime = 'session' | 'break'
type Bins = [number, number, number][]

export interface SquadronFittedWeights {
  roster: Record<Regime, number[]>
  vehicle: Record<Regime, number[]>
  teamPotential5: TeamPotential5Model
  setup: SetupCalibration
  airKnots: ChanceKnots
}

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
function mergeBins(target: Bins, source: Bins): void {
  source.forEach((bin, i) => {
    target[i]![0] += bin[0]
    target[i]![1] += bin[1]
    target[i]![2] += bin[2]
  })
}
const pct = (value: number): string => `${(value * 100).toFixed(1)}%`
const format = (weights: readonly number[]): string => `[${weights.map((w) => Number(w.toFixed(3))).join(', ')}]`
const roundArr = (weights: readonly number[], digits = 4): number[] => {
  const m = 10 ** digits
  return weights.map((v) => Math.round(v * m) / m)
}
const core = (tag: string): string => tag.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase()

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
    lastCounts: { F: rec[off + 2]!, H: rec[off + 3]!, T: rec[off + 4]!, L: rec[off + 5]!, AA: rec[off + 6]! },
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

const BATTLE_META_COLUMNS = 7

interface PackedSquadrons {
  numSquadrons: number
  vehList: string[]
  gameVersions: string[]
  userBytesSab: SharedArrayBuffer
  userOffSab: SharedArrayBuffer
  sqMetaSab: SharedArrayBuffer // Int32Array(numSquadrons * 3): [batStart, batLen, isTop20]
  batSessSab: SharedArrayBuffer // BigUint64Array(numBattles)
  batMetaSab: SharedArrayBuffer // Int32Array: [startTime, endTime, availableAt, packed, pStart, pLen, versionIndex]
  playerMetaSab: SharedArrayBuffer // Int32Array(numPlayers * 3): [userIdx, vehIdxPlus1 | (luLen<<16) | (flags<<24), luStart]
  lineupVidSab: SharedArrayBuffer // Uint16Array(numLineup)
  stageAvailSab: SharedArrayBuffer // Int32Array
  stageVidSab: SharedArrayBuffer // Uint16Array
  stageMeta: [number, number, number][] // [from, start, len]
}

interface SharedSquadronBoot {
  kind: 'scout-squadron-v7'
  role: 'stream' | 'compute'
  workerId: number
  packed?: PackedSquadrons
  stages?: ScoutStage[]
  dict?: VehicleDict
  split?: number
  // Compute SABs
  nRows?: number
  numEvents?: number
  xSab?: SharedArrayBuffer
  ySab?: SharedArrayBuffer
  regSab?: SharedArrayBuffer
  testSab?: SharedArrayBuffer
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

async function runSquadronStreamWorker(boot: SharedSquadronBoot): Promise<void> {
  const pk = boot.packed!
  const stages = boot.stages!
  const dict = await attachVehicleRatingHistory(boot.dict!)
  const split = boot.split!
  const vehList = pk.vehList
  const numSquadrons = pk.numSquadrons
  const userBytes = new Uint8Array(pk.userBytesSab)
  const userOff = new Int32Array(pk.userOffSab)
  const sqMeta = new Int32Array(pk.sqMetaSab)
  const batSess = new BigUint64Array(pk.batSessSab)
  const batMeta = new Int32Array(pk.batMetaSab)
  const playerMeta = new Int32Array(pk.playerMetaSab)
  const lineupVid = new Uint16Array(pk.lineupVidSab)
  const stageAvail = new Int32Array(pk.stageAvailSab)
  const stageVid = new Uint16Array(pk.stageVidSab)
  const stageMeta = new Map<number, [number, number]>()
  for (const [from, start, len] of pk.stageMeta) stageMeta.set(from, [start, len])

  const classOf = (id: string): VehicleClass => dict[id]?.cls ?? '?'
  const nationOf = (id: string): string => dict[id]?.country ?? '?'
  const battleBrOf = (battle: ScoutBattle) => vehicleBrOf(dict, battle.startTime, battle.gameVersion)
  const forecastBrOf = (battle: ScoutBattle) => {
    const lookup = battleBrOf(battle)
    return (id: string) => lookup(id) ?? null
  }
  const isPremiumOf = (id: string): boolean => dict[id]?.modificationsIncluded === true

  const decodeUser = (uIdx: number): string => {
    const a = userOff[uIdx]!
    const b = userOff[uIdx + 1]!
    let s = ''
    for (let i = a; i < b; i += 1) s += String.fromCharCode(userBytes[i]!)
    return s
  }

  const unpackSquadron = (si: number): { isTop20: boolean; battles: ScoutBattle[] } => {
    const batStart = sqMeta[si * 3]!
    const batLen = sqMeta[si * 3 + 1]!
    const isTop20 = sqMeta[si * 3 + 2]! === 1
    const uCache = new Map<number, string>()
    const getUser = (uIdx: number): string => {
      let s = uCache.get(uIdx)
      if (s === undefined) { s = decodeUser(uIdx); uCache.set(uIdx, s) }
      return s
    }
    const battles: ScoutBattle[] = new Array(batLen)
    for (let bi = 0; bi < batLen; bi += 1) {
      const bIdx = batStart + bi
      const bo = bIdx * BATTLE_META_COLUMNS
      const startTime = batMeta[bo]!
      const endTime = batMeta[bo + 1]!
      const availableAt = batMeta[bo + 2]!
      const packed = batMeta[bo + 3]!
      const pStart = batMeta[bo + 4]!
      const pLen = batMeta[bo + 5]!
      const wonCode = packed & 3
      const hasCounts = (packed & 4) !== 0
      const players: ScoutBattle['players'][number][] = new Array(pLen)
      for (let pi = 0; pi < pLen; pi += 1) {
        const po = (pStart + pi) * 3
        const uIdx = playerMeta[po]!
        const m1 = playerMeta[po + 1]!
        const luStart = playerMeta[po + 2]!
        const vPlus1 = m1 & 0xffff
        const luLen = (m1 >>> 16) & 0xff
        const flags = (m1 >>> 24) & 0xff
        const lineup: string[] = new Array(luLen)
        for (let li = 0; li < luLen; li += 1) lineup[li] = vehList[lineupVid[luStart + li]!]!
        players[pi] = {
          userId: getUser(uIdx),
          nick: '',
          vehicle: vPlus1 > 0 ? vehList[vPlus1 - 1]! : null,
          lineup,
          diedNoKills: (flags & 1) !== 0,
          hotHand: (flags & 2) !== 0,
          airKill: (flags & 4) !== 0,
        }
      }
      battles[bi] = {
        sessionId: batSess[bIdx]!.toString(),
        startTime,
        gameVersion: pk.gameVersions[batMeta[bo + 6]!],
        endTime,
        availableAt,
        won: wonCode === 2 ? true : wonCode === 1 ? false : null,
        players,
        ...(hasCounts ? {
          teamCounts: {
            F: (packed >>> 4) & 15,
            H: (packed >>> 8) & 15,
            T: (packed >>> 12) & 15,
            L: (packed >>> 16) & 15,
            AA: (packed >>> 20) & 15,
          },
        } : {}),
      }
    }
    return { isTop20, battles }
  }

  const spawnsUpTo = (from: number, now: number): Map<string, number> => {
    const out = new Map<string, number>()
    const span = stageMeta.get(from)
    if (!span) return out
    const [start, len] = span
    let lo = 0, hi = len
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (stageAvail[start + mid]! <= now) lo = mid + 1; else hi = mid }
    for (let i = 0; i < lo; i += 1) { const v = vehList[stageVid[start + i]!]!; out.set(v, (out.get(v) ?? 0) + 1) }
    return out
  }

  parentPort!.on('message', (msg: any) => {
    if (msg.op === 'extractRoster') {
      const ctrl = new Int32Array(msg.ctrlSab)
      const X = new Float32Array(msg.xSab)
      const Y = new Uint8Array(msg.ySab)
      const REG = new Uint8Array(msg.regSab)
      const TEST = new Uint8Array(msg.testSab)
      const maxRows: number = msg.maxRows
      while (true) {
        const si = Atomics.add(ctrl, 0, 1)
        if (si >= numSquadrons) break
        const list = unpackSquadron(si).battles
        let lo = 0
        for (let bi = 0; bi < list.length; bi += 1) {
          const battle = list[bi]!
          const now = battle.startTime + QUERY_DELAY_SEC
          while (list[lo]!.endTime < now - HISTORY_SEC) lo += 1
          const known = knownBattles(list.slice(lo, bi), now)
          if (known.length === 0) continue
          const test = battle.startTime >= split ? 1 : 0
          const actual = new Set(battle.players.map((p) => p.userId))
          const { regime, candidates } = rosterCandidates(known, now)
          if (candidates.length === 0) continue
          const rowOff = Atomics.add(ctrl, 1, candidates.length)
          if (rowOff + candidates.length > maxRows) continue
          const regBit = regime === 'session' ? 1 : 0
          for (let ci = 0; ci < candidates.length; ci += 1) {
            const c = candidates[ci]!
            X.set(c.features, (rowOff + ci) * ROSTER_DIM)
            Y[rowOff + ci] = actual.has(c.userId) ? 1 : 0
            REG[rowOff + ci] = regBit
            TEST[rowOff + ci] = test
          }
        }
      }
      parentPort!.postMessage(1)
    } else if (msg.op === 'extractVehicles') {
      const ctrl = new Int32Array(msg.ctrlSab)
      const evStart = new Int32Array(msg.evStartSab)
      const evCount = new Uint16Array(msg.evCountSab)
      const evChosen = new Uint16Array(msg.evChosenSab)
      const evFlags = new Uint8Array(msg.evFlagsSab) // bit0: train, bit1: afterBreak
      const feats = new Float32Array(msg.featsSab)
      const maxEvents: number = msg.maxEvents
      const maxRows: number = msg.maxRows
      const useAll: boolean = msg.useAll
      const stride: number = msg.stride
      let seenB = 0
      const capCache = new Map<string, Map<string, number>>()
      const getCap = (from: number, now: number) => {
        const k = `${from}:${Math.floor(now / 600)}`
        let m = capCache.get(k)
        if (!m) {
          if (capCache.size > 64) capCache.clear()
          m = spawnsUpTo(from, now)
          capCache.set(k, m)
        }
        return m
      }
      while (true) {
        const si = Atomics.add(ctrl, 0, 1)
        if (si >= numSquadrons) break
        const list = unpackSquadron(si).battles
        let lo = 0
        for (let bi = 0; bi < list.length; bi += 1) {
          const battle = list[bi]!
          const train = useAll || battle.startTime < split
          if (!train) continue
          if (seenB++ % stride !== 0) continue
          const now = battle.startTime + QUERY_DELAY_SEC
          while (list[lo]!.endTime < now - HISTORY_SEC) lo += 1
          const known = knownBattles(list.slice(lo, bi), now)
          if (known.length === 0) continue
          const stage = recommendedStageAt(stages, now)
          if (!stage) continue
          const capFrom = periodBounds(stage).from
          const capSpawns = getCap(capFrom, now)
          const sqCapSpawns = new Map<string, number>()
          for (const b of known) {
            if (b.startTime < capFrom) continue
            for (const p of b.players) if (p.vehicle) sqCapSpawns.set(p.vehicle, (sqCapSpawns.get(p.vehicle) ?? 0) + 1)
          }
          const anchor = known[known.length - 1]!
          const anchorFresh = Math.max(0, now - anchor.endTime) <= SESSION_GAP_SEC
          const anchorMemberSet = new Set(anchor.players.map((p) => p.userId))
          const teamIds = new Set(battle.players.map((p) => p.userId))
          const groupSessionIds = new Set<string>()
          for (const b of known) {
            if (b.startTime >= capFrom && b.players.filter((p) => teamIds.has(p.userId)).length >= GROUP_MIN_SHARED) {
              groupSessionIds.add(b.sessionId)
            }
          }
          const histories = vehicleHistories(known, stage, now, battleBrOf)
          const brOf = forecastBrOf(battle)
          for (const player of battle.players) {
            if (!player.vehicle) continue
            const own = histories.get(player.userId) ?? []
            const vf = vehicleChoiceFeatures(own, now, {
              classOf, nationOf, capSpawns, sqCapSpawns, maxBr: stage.maxBr, brOf, isPremiumOf,
              groupSessionIds, playerInAnchor: anchorFresh && anchorMemberSet.has(player.userId),
            })
            if (!vf) continue
            const K = vf.rows.length + 1
            const evIdx = Atomics.add(ctrl, 1, 1)
            const rowOff = Atomics.add(ctrl, 2, K)
            if (evIdx >= maxEvents || rowOff + K > maxRows) continue
            evStart[evIdx] = rowOff
            evCount[evIdx] = K
            const chIdx = vf.vehicles.indexOf(player.vehicle)
            evChosen[evIdx] = chIdx >= 0 ? chIdx : vf.rows.length
            evFlags[evIdx] = 1 | (vf.afterBreak ? 2 : 0)
            for (let r = 0; r < vf.rows.length; r += 1) feats.set(vf.rows[r]!, (rowOff + r) * VEHICLE_DIM)
            feats.set(vf.unseenRow, (rowOff + vf.rows.length) * VEHICLE_DIM)
          }
        }
      }
      parentPort!.postMessage(1)
    } else if (msg.op === 'extractPot5') {
      const ctrl = new Int32Array(msg.ctrlSab)
      const rec = new Float32Array(msg.recSab)
      const maxSamples: number = msg.maxSamples
      const weights: SquadronFittedWeights = msg.weights
      const useAll: boolean = msg.useAll
      const stride: number = msg.stride
      let seenB = 0
      const capCache = new Map<string, Map<string, number>>()
      const getCap = (from: number, now: number) => {
        const k = `${from}:${Math.floor(now / 600)}`
        let m = capCache.get(k)
        if (!m) { if (capCache.size > 64) capCache.clear(); m = spawnsUpTo(from, now); capCache.set(k, m) }
        return m
      }
      while (true) {
        const si = Atomics.add(ctrl, 0, 1)
        if (si >= numSquadrons) break
        const sq = unpackSquadron(si)
        const list = sq.battles
        let lo = 0
        for (let bi = 0; bi < list.length; bi += 1) {
          const battle = list[bi]!
          if (battle.players.length !== TEAM_SIZE) continue
          if (!useAll && battle.startTime >= split) continue
          if (seenB++ % stride !== 0) continue
          const cCnt = [0, 0, 0, 0, 0]
          let ok = true
          for (const p of battle.players) {
            const ci = p.vehicle ? SCOUT_CLASSES.indexOf(classOf(p.vehicle) as ScoutClass) : -1
            if (ci < 0) { ok = false; break }
            cCnt[ci]! += 1
          }
          if (!ok) continue
          const truthState = teamComp5Index(cCnt[0]!, cCnt[1]!, cCnt[2]!, cCnt[3]!, cCnt[4]!)
          if (truthState < 0) continue
          const now = battle.startTime + QUERY_DELAY_SEC
          while (list[lo]!.endTime < now - HISTORY_SEC) lo += 1
          const prior = list.slice(lo, bi)
          const known = knownBattles(prior, now)
          if (known.length === 0) continue
          const stage = recommendedStageAt(stages, now)
          const capFrom = stage ? periodBounds(stage).from : now - 7 * 86_400
          const capSpawns = stage ? getCap(capFrom, now) : undefined
          const pred = predictScout({
            battles: prior, now, stages, classOf, nationOf, brOf: forecastBrOf(battle), battleBrOf, isPremiumOf, capSpawns, isTop20: sq.isTop20,
            weights: {
              roster: weights.roster, vehicle: weights.vehicle,
              teamPotential: null, teamPotential5: null,
              setup: { air: AIR_CALIBRATION, composition: COMPOSITION_CALIBRATION }, airKnots: [],
            },
          })
          const group = pred.primary
          if (!group || group.players.length < TEAM_SIZE) continue
          const top8 = group.players.slice(0, TEAM_SIZE)
          const dist = exactTeamDist5(top8)
          if (!(dist[truthState]! > 1e-15)) continue
          const anchor = known[known.length - 1]!
          const topIds = new Set(top8.map((p) => p.userId))
          const anchorShared = anchor.players.filter((p) => topIds.has(p.userId)).length
          const ctx5 = buildTeamPotential5Context(
            known, anchor, anchorShared, now, capFrom, capClassShares(capSpawns, classOf),
            classOf, null, null, undefined, undefined, sq.isTop20,
          )
          const slot = Atomics.add(ctrl, 1, 1)
          if (slot < maxSamples) {
            const off = slot * TEAM5_REC_STRIDE
            rec.set(dist, off)
            packCtx5(ctx5, rec, off + TEAM_COMP5_COUNT)
            rec[off + TEAM_COMP5_COUNT + TEAM5_CTX_LEN] = truthState
          }
        }
      }
      parentPort!.postMessage(1)
    } else if (msg.op === 'setupSamples') {
      const ctrl = new Int32Array(msg.ctrlSab)
      const weights: SquadronFittedWeights = msg.weights
      const useAll: boolean = msg.useAll
      const stride: number = msg.stride
      const kind: 'calib' | 'knots' = msg.kind
      const samples: number[] = []
      let seenB = 0
      const capCache = new Map<string, Map<string, number>>()
      const getCap = (from: number, now: number) => {
        const k = `${from}:${Math.floor(now / 600)}`
        let m = capCache.get(k)
        if (!m) { if (capCache.size > 64) capCache.clear(); m = spawnsUpTo(from, now); capCache.set(k, m) }
        return m
      }
      while (true) {
        const si = Atomics.add(ctrl, 0, 1)
        if (si >= numSquadrons) break
        const sq = unpackSquadron(si)
        const list = sq.battles
        let lo = 0
        for (let bi = 0; bi < list.length; bi += 1) {
          const battle = list[bi]!
          if (battle.players.length !== TEAM_SIZE) continue
          if (!useAll && battle.startTime >= split) continue
          if (seenB++ % stride !== 0) continue
          const counts: Record<ScoutClass, number> = { F: 0, H: 0, T: 0, L: 0, AA: 0 }
          let ok = true
          for (const p of battle.players) {
            const c = p.vehicle ? classOf(p.vehicle) : '?'
            if (c === '?') { ok = false; break }
            counts[c] += 1
          }
          if (!ok) continue
          const now = battle.startTime + QUERY_DELAY_SEC
          while (list[lo]!.endTime < now - HISTORY_SEC) lo += 1
          const prior = list.slice(lo, bi)
          const known = knownBattles(prior, now)
          if (known.length === 0) continue
          const stage = recommendedStageAt(stages, now)
          const capFrom = stage ? periodBounds(stage).from : now - 7 * 86_400
          const capSpawns = stage ? getCap(capFrom, now) : undefined
          const pred = predictScout({
            battles: prior, now, stages, classOf, nationOf, brOf: forecastBrOf(battle), battleBrOf, isPremiumOf, capSpawns, isTop20: sq.isTop20,
            weights: {
              roster: weights.roster, vehicle: weights.vehicle,
              teamPotential5: weights.teamPotential5,
              setup: weights.setup,
              airKnots: [],
            },
          })
          const group = pred.primary
          if (!group || group.regime !== 'session') continue
          const airHit = counts.F + counts.H > 0 ? 1 : 0
          if (kind === 'calib') {
            const top = group.setup.compositions[0]
            if (!top) continue
            const anchor = known[known.length - 1]!
            const lastHadAir = anchor.players.some((p) => { const c = p.vehicle ? classOf(p.vehicle) : '?'; return c === 'F' || c === 'H' })
            const compHit = SCOUT_CLASSES.every((cls) => top.counts[cls] === counts[cls]) ? 1 : 0
            samples.push(top.raw, compHit, group.setup.rawAirChance, lastHadAir ? 1 : 0, airHit)
          } else {
            samples.push(group.setup.airChance, airHit)
          }
        }
      }
      parentPort!.postMessage(samples)
    } else if (msg.op === 'evaluate') {
      const ctrl = new Int32Array(msg.ctrlSab)
      const weights: SquadronFittedWeights = msg.weights
      const rosterEval: Record<Regime, { loss: number; rows: number; precision: number; targets: number; bins: Bins }> = {
        session: { loss: 0, rows: 0, precision: 0, targets: 0, bins: emptyBins(PROB_EDGES) },
        break: { loss: 0, rows: 0, precision: 0, targets: 0, bins: emptyBins(PROB_EDGES) },
      }
      const vehEval = {
        all: { n: 0, loss: 0, top1: 0, top3: 0, bins: emptyBins(PROB_EDGES) },
        session: { n: 0, loss: 0, top1: 0, top3: 0, bins: emptyBins(PROB_EDGES) },
        break: { n: 0, loss: 0, top1: 0, top3: 0, bins: emptyBins(PROB_EDGES) },
      }
      const setup = {
        comp: emptyBins(COMPOSITION_EDGES), air: emptyBins(PROB_EDGES),
        compHit: 0, airError: 0, classError: 0, airLoss: 0, airBrier: 0, airHit: 0, counted: 0,
        hint: { teams: 0, plain: 0, hinted: 0, overlapTeams: 0, overlapPlain: 0, overlapHinted: 0 },
      }
      const capCache = new Map<string, Map<string, number>>()
      const getCap = (from: number, now: number) => {
        const k = `${from}:${Math.floor(now / 600)}`
        let m = capCache.get(k)
        if (!m) { if (capCache.size > 64) capCache.clear(); m = spawnsUpTo(from, now); capCache.set(k, m) }
        return m
      }
      while (true) {
        const si = Atomics.add(ctrl, 0, 1)
        if (si >= numSquadrons) break
        const sq = unpackSquadron(si)
        const list = sq.battles
        let lo = 0
        for (let bi = 0; bi < list.length; bi += 1) {
          const battle = list[bi]!
          if (battle.startTime < split) continue
          const now = battle.startTime + QUERY_DELAY_SEC
          while (list[lo]!.endTime < now - HISTORY_SEC) lo += 1
          const prior = list.slice(lo, bi)
          const known = knownBattles(prior, now)
          if (known.length === 0) continue
          const actual = new Set(battle.players.map((p) => p.userId))
          const stage = recommendedStageAt(stages, now)
          const capFrom = stage ? periodBounds(stage).from : now - 7 * 86_400
          const capSpawns = stage ? getCap(capFrom, now) : undefined
          const pred = predictScout({
            battles: prior, now, stages, classOf, nationOf, brOf: forecastBrOf(battle), battleBrOf, isPremiumOf, capSpawns, isTop20: sq.isTop20,
            weights: {
              roster: weights.roster, vehicle: weights.vehicle,
              teamPotential5: weights.teamPotential5, setup: weights.setup, airKnots: weights.airKnots,
            },
          })
          const group = pred.primary
          if (!group) continue

          // Roster evaluation
          const re = rosterEval[group.regime]
          for (const p of group.players) {
            const y = actual.has(p.userId) ? 1 : 0
            const c = Math.max(1e-6, Math.min(1 - 1e-6, p.playChance))
            re.loss -= y * Math.log(c) + (1 - y) * Math.log(1 - c)
            re.rows += 1
            addToBins(re.bins, PROB_EDGES, p.playChance, y)
          }
          re.precision += group.players.slice(0, TEAM_SIZE).reduce((s, p) => s + (actual.has(p.userId) ? 1 : 0), 0) / TEAM_SIZE
          re.targets += 1

          // Vehicle evaluation (warm players who actually played)
          if (stage) {
            const playerById = new Map(group.players.map((p) => [p.userId, p]))
            const histories = vehicleHistories(known, stage, now, battleBrOf)
            for (const bp of battle.players) {
              if (!bp.vehicle) continue
              const own = histories.get(bp.userId)
              if (!own || own.length === 0) continue
              const predP = playerById.get(bp.userId)
              if (!predP) continue
              const afterBreak = Math.max(0, now - own[own.length - 1]!.endTime) > SESSION_GAP_SEC
              const ranked = predP.vehicles
              const found = ranked.find((v) => v.vehicleId === bp.vehicle)
              const pTruth = found ? found.chance : Math.max(1e-12, predP.unseenChance)
              const h1 = ranked[0]?.vehicleId === bp.vehicle ? 1 : 0
              const h3 = ranked.slice(0, 3).some((v) => v.vehicleId === bp.vehicle) ? 1 : 0
              for (const key of ['all', afterBreak ? 'break' : 'session'] as const) {
                const ve = vehEval[key]
                ve.n += 1
                ve.loss -= Math.log(Math.max(1e-12, pTruth))
                ve.top1 += h1
                ve.top3 += h3
                if (ranked[0]) addToBins(ve.bins, PROB_EDGES, ranked[0].chance, h1)
              }
            }
          }

          // Setup & Hint evaluation (full 8-player teams in session)
          if (battle.players.length !== TEAM_SIZE || group.regime !== 'session') continue
          const counts: Record<ScoutClass, number> = { F: 0, H: 0, T: 0, L: 0, AA: 0 }
          let ok = true
          for (const p of battle.players) {
            const c = p.vehicle ? classOf(p.vehicle) : '?'
            if (c === '?') { ok = false; break }
            counts[c] += 1
          }
          if (!ok) continue
          const airCount = counts.F + counts.H
          const top = group.setup.compositions[0]
          if (top) {
            const hit = SCOUT_CLASSES.every((cls) => top.counts[cls] === counts[cls]) ? 1 : 0
            setup.compHit += hit
            addToBins(setup.comp, COMPOSITION_EDGES, top.chance, hit)
          }
          const airY = airCount > 0 ? 1 : 0
          const ac = group.setup.airChance
          addToBins(setup.air, PROB_EDGES, ac, airY)
          const acBound = Math.max(1e-6, Math.min(1 - 1e-6, ac))
          setup.airLoss -= airY * Math.log(acBound) + (1 - airY) * Math.log(1 - acBound)
          setup.airBrier += (ac - airY) ** 2
          if (Number(ac >= 0.5) === airY) setup.airHit += 1
          setup.airError += Math.abs(group.setup.expected.F + group.setup.expected.H - airCount)
          setup.classError += SCOUT_CLASSES.reduce((s, cls) => s + Math.abs(group.setup.expected[cls] - counts[cls]), 0) / 2
          setup.counted += 1

          const hinted = predictScout({
            battles: prior, now, stages, classOf, nationOf, brOf: forecastBrOf(battle), battleBrOf, isPremiumOf, capSpawns, isTop20: sq.isTop20,
            hintUserId: battle.players[0]!.userId,
            weights: {
              roster: weights.roster, vehicle: weights.vehicle,
              teamPotential5: weights.teamPotential5, setup: weights.setup, airKnots: weights.airKnots,
            },
          })
          const score = (p: typeof pred) => (p.primary?.players.slice(0, TEAM_SIZE).filter((x) => actual.has(x.userId)).length ?? 0) / TEAM_SIZE
          const otherGroup = prior.some((other) => {
            if (other.endTime < battle.startTime - SESSION_GAP_SEC) return false
            let shared = 0
            for (const p of other.players) if (actual.has(p.userId)) shared += 1
            return shared < GROUP_MIN_SHARED
          })
          setup.hint.teams += 1
          setup.hint.plain += score(pred)
          setup.hint.hinted += score(hinted)
          if (pred.otherGroups.length > 0 || otherGroup) {
            setup.hint.overlapTeams += 1
            setup.hint.overlapPlain += score(pred)
            setup.hint.overlapHinted += score(hinted)
          }
        }
      }
      parentPort!.postMessage({ rosterEval, vehEval, setup })
    } else if (msg.op === 'close') {
      parentPort!.close()
    }
  })
}

function runSquadronComputeWorker(boot: SharedSquadronBoot): void {
  const workerId = boot.workerId
  const ctrl = new Int32Array(boot.ctrlSab!)
  const paramBuf = new Float64Array(boot.paramSab!)
  const gradOutSab = boot.gradOutSab!
  const X = boot.xSab ? new Float32Array(boot.xSab) : null
  const Y = boot.ySab ? new Uint8Array(boot.ySab) : null
  const REG = boot.regSab ? new Uint8Array(boot.regSab) : null
  const TEST = boot.testSab ? new Uint8Array(boot.testSab) : null
  const evStart = boot.evStartSab ? new Int32Array(boot.evStartSab) : null
  const evCount = boot.evCountSab ? new Uint16Array(boot.evCountSab) : null
  const evChosen = boot.evChosenSab ? new Uint16Array(boot.evChosenSab) : null
  const evFlags = boot.evFlagsSab ? new Uint8Array(boot.evFlagsSab) : null
  const feats = boot.featsSab ? new Float32Array(boot.featsSab) : null
  const rec5 = boot.recSab ? new Float32Array(boot.recSab) : null
  const scores = new Float64Array(256)
  const probs = new Float64Array(256)

  parentPort!.on('message', (msg: any) => {
    if (msg.op === 'rosterMoments') {
      const wantReg = msg.regime === 'session' ? 1 : 0
      const useAll: boolean = msg.useAll
      const nRows = boot.nRows!
      const stride = ROSTER_DIM + ROSTER_DIM * ROSTER_DIM + 1
      const out = new Float64Array(gradOutSab, workerId * stride * 8, stride)
      out.fill(0)
      const totalChunks = ctrl[1]!
      while (true) {
        const ch = Atomics.add(ctrl, 0, 1)
        if (ch >= totalChunks) break
        const r0 = ch * CHUNK_ROSTER_ROWS
        const r1 = Math.min(nRows, r0 + CHUNK_ROSTER_ROWS)
        for (let r = r0; r < r1; r += 1) {
          if ((!useAll && TEST![r] === 1) || REG![r] !== wantReg) continue
          const off = r * ROSTER_DIM
          let s = 0
          for (let i = 0; i < ROSTER_DIM; i += 1) s += paramBuf[i]! * X![off + i]!
          const p = 1 / (1 + Math.exp(-s))
          const y = Y![r]!
          out[ROSTER_DIM + ROSTER_DIM * ROSTER_DIM]! += y === 1 ? Math.log(Math.max(1e-15, p)) : Math.log(Math.max(1e-15, 1 - p))
          const res = y - p, v = p * (1 - p)
          for (let i = 0; i < ROSTER_DIM; i += 1) {
            const xi = X![off + i]!
            if (xi === 0) continue
            out[i]! += res * xi
            const vxi = v * xi, hRow = ROSTER_DIM + i * ROSTER_DIM
            for (let j = i; j < ROSTER_DIM; j += 1) out[hRow + j]! += vxi * X![off + j]!
          }
        }
      }
      parentPort!.postMessage(1)
    } else if (msg.op === 'vehMoments') {
      const wantBreak: boolean = msg.regime === 'break'
      const numEvents = boot.numEvents!
      const stride = VEHICLE_DIM + VEHICLE_DIM * VEHICLE_DIM + 1
      const out = new Float64Array(gradOutSab, workerId * stride * 8, stride)
      out.fill(0)
      const mu = new Float64Array(VEHICLE_DIM)
      const totalChunks = ctrl[1]!
      while (true) {
        const ch = Atomics.add(ctrl, 0, 1)
        if (ch >= totalChunks) break
        const e0 = ch * CHUNK_VEH_EVENTS
        const e1 = Math.min(numEvents, e0 + CHUNK_VEH_EVENTS)
        for (let e = e0; e < e1; e += 1) {
          const isBreak = (evFlags![e]! & 2) !== 0
          if (isBreak !== wantBreak) continue
          const K = evCount![e]!, baseRow = evStart![e]!, chosen = evChosen![e]!
          if (K === 0) continue
          let maxS = -Infinity
          for (let k = 0; k < K; k += 1) {
            const off = (baseRow + k) * VEHICLE_DIM
            let s = 0
            for (let i = 0; i < VEHICLE_DIM; i += 1) s += paramBuf[i]! * feats![off + i]!
            scores[k] = s
            if (s > maxS) maxS = s
          }
          let sumE = 0
          for (let k = 0; k < K; k += 1) { const ex = Math.exp(scores[k]! - maxS); probs[k] = ex; sumE += ex }
          const invSum = 1 / sumE
          for (let k = 0; k < K; k += 1) probs[k]! *= invSum
          out[VEHICLE_DIM + VEHICLE_DIM * VEHICLE_DIM]! += Math.log(Math.max(1e-15, probs[chosen]!))
          mu.fill(0)
          for (let k = 0; k < K; k += 1) {
            const pk = probs[k]!, off = (baseRow + k) * VEHICLE_DIM
            for (let i = 0; i < VEHICLE_DIM; i += 1) mu[i]! += pk * feats![off + i]!
          }
          const cOff = (baseRow + chosen) * VEHICLE_DIM
          for (let i = 0; i < VEHICLE_DIM; i += 1) out[i]! += feats![cOff + i]! - mu[i]!
          for (let k = 0; k < K; k += 1) {
            const pk = probs[k]!, off = (baseRow + k) * VEHICLE_DIM
            for (let i = 0; i < VEHICLE_DIM; i += 1) {
              const di = feats![off + i]! - mu[i]!
              if (di === 0) continue
              const pdi = pk * di, rowOff = VEHICLE_DIM + i * VEHICLE_DIM
              for (let j = i; j < VEHICLE_DIM; j += 1) out[rowOff + j]! += pdi * (feats![off + j]! - mu[j]!)
            }
          }
        }
      }
      parentPort!.postMessage(1)
    } else if (msg.op === 'pot5Moments') {
      const numEvents = boot.numEvents!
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
        const e0 = ch * CHUNK_POT5_EVENTS
        const e1 = Math.min(numEvents, e0 + CHUNK_POT5_EVENTS)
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
            if (Number.isFinite(logP[s])) { const ex = Math.exp(logP[s]! - maxLog); probs5[s] = ex; z += ex } else probs5[s] = 0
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
              const pdi = ps * di, hOff = TEAM5_PARAM_DIM + i * TEAM5_PARAM_DIM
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

function solve(matrix: number[][], vector: number[]): number[] {
  const n = vector.length
  const a = matrix.map((row, i) => [...row, vector[i]!])
  for (let col = 0; col < n; col += 1) {
    let pivot = col
    for (let row = col + 1; row < n; row += 1) if (Math.abs(a[row]![col]!) > Math.abs(a[pivot]![col]!)) pivot = row
    ;[a[col], a[pivot]] = [a[pivot]!, a[col]!]
    const d = a[col]![col]!
    if (Math.abs(d) < 1e-12) continue
    for (let row = col + 1; row < n; row += 1) {
      const f = a[row]![col]! / d
      for (let k = col; k <= n; k += 1) a[row]![k]! -= f * a[col]![k]!
    }
  }
  const x = new Array<number>(n).fill(0)
  for (let i = n - 1; i >= 0; i -= 1) {
    let s = a[i]![n]!
    for (let c = i + 1; c < n; c += 1) s -= a[i]![c]! * x[c]!
    x[i] = Math.abs(a[i]![i]!) < 1e-12 ? 0 : s / a[i]![i]!
  }
  return x
}

async function newton(
  start: readonly number[],
  moments: (w: number[]) => Promise<{ grad: number[]; hess: number[]; ll: number }>,
  penalties: readonly number[] = start.map(() => L2),
): Promise<number[]> {
  const dim = start.length
  const obj = (w: readonly number[], ll: number) => ll - w.reduce((s, v, i) => s + 0.5 * penalties[i]! * v * v, 0)
  let w = [...start]
  let cur = await moments(w)
  for (let iter = 0; iter < 25; iter += 1) {
    const g = cur.grad.map((v, i) => v - penalties[i]! * w[i]!)
    const h = Array.from({ length: dim }, (_, i) => Array.from({ length: dim }, (_, j) => cur.hess[i * dim + j]! + (i === j ? penalties[i]! + 1e-4 : 0)))
    const step = solve(h, g)
    let scale = 1
    let next = w
    let nm = cur
    for (let ls = 0; ls < 12; ls += 1) {
      next = w.map((v, i) => v + scale * step[i]!)
      nm = await moments(next)
      if (obj(next, nm.ll) >= obj(w, cur.ll) - 1e-6) break
      scale *= 0.5
    }
    w = next
    cur = nm
    if (Math.max(...step.map((v) => Math.abs(v * scale))) < 1e-4) break
  }
  return w
}

function fitLogistic(xs: readonly number[][], ys: readonly number[]): Promise<number[]> {
  const dim = xs[0]!.length
  return newton(new Array<number>(dim).fill(0), async (w) => {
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

function printBins(bins: Bins, edges: readonly number[]): void {
  bins.forEach(([sumP, sumY, n], i) => {
    if (n === 0) return
    console.log(`    ${edges[i]!.toFixed(2)}–${Math.min(1, edges[i + 1]!).toFixed(2)}: n=${n} predicted ${pct(sumP / n)}, happened ${pct(sumY / n)}`)
  })
}

function loadSquadrons(dbPath: string, dict: VehicleDict): {
  packed: PackedSquadrons
  stages: ScoutStage[]
  totalTeams: number
  sharedBytes: number
} {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  db.exec('PRAGMA mmap_size = 1073741824;')
  try {
    const classOf = (id: string): VehicleClass => dict[id]?.cls ?? '?'
    const stages = (db.prepare('SELECT starts_at, ends_at, max_br FROM clan_season_stages ORDER BY starts_at').all() as {
      starts_at: number; ends_at: number; max_br: number
    }[]).map((row) => ({ startsAt: row.starts_at, endsAt: row.ends_at, maxBr: row.max_br }))
    const top20 = new Set<string>()
    for (const r of db.prepare('SELECT tag, position FROM clans WHERE position IS NOT NULL AND position <= 20').all() as { tag: string; position: number }[]) {
      const c = core(r.tag)
      if (c) top20.add(c)
    }
    const vehList: string[] = []
    const vehIdxMap = new Map<string, number>()
    const vehIdx = (v: string): number => {
      let i = vehIdxMap.get(v)
      if (i === undefined) { i = vehList.length; vehList.push(v); vehIdxMap.set(v, i) }
      return i
    }
    const userList: string[] = []
    const userIdxMap = new Map<string, number>()
    const userIdx = (u: string): number => {
      let i = userIdxMap.get(u)
      if (i === undefined) { i = userList.length; userList.push(u); userIdxMap.set(u, i) }
      return i
    }
    const stageBuf = new Map<number, { avail: number[]; vid: number[] }>()
    const lineupIdxCache = new Map<string, number[]>()
    const gameVersions: string[] = []
    const gameVersionIds = new Map<string, number>()
    interface RawPlayer {
      uIdx: number; vPlus1: number; flags: number; lineup: number[]
    }
    interface RawBat {
      core: string; sessionId: string; sessBig: bigint; startTime: number; endTime: number; availableAt: number
      wonCode: number; gameVersion: number; players: RawPlayer[]; counts: [number, number, number, number, number]; totalP: number
    }
    const byTeam = new Map<string, Map<string, RawBat>>()
    for (const row of db.prepare(`
      SELECT bp.session_id, bp.team, bp.user_id, bp.clan_tag, bp.vehicle, bp.vehicles,
             bp.kills, bp.ground_kills, bp.deaths, b.team_won,
             b.start_time, b.duration_sec, b.ingested_at, b.game_version
      FROM battle_players bp JOIN battles b ON b.session_id = bp.session_id
      WHERE bp.team > 0 AND bp.user_id NOT LIKE '-%' AND b.duration_sec > 0
    `).iterate() as Iterable<{
      session_id: string; team: number; user_id: string; clan_tag: string; vehicle: string | null
      vehicles: string; kills: number; ground_kills: number; deaths: number; team_won: number
      start_time: number; duration_sec: number; ingested_at: number; game_version: string | null
    }>) {
      const endTime = row.start_time + row.duration_sec
      const lag = row.ingested_at - endTime
      const availableAt = lag >= 0 && lag <= LIVE_INGEST_MAX_SEC ? row.ingested_at : endTime + SIMULATED_INGEST_SEC
      const vId = row.vehicle ? vehIdx(row.vehicle) : -1
      if (vId >= 0) {
        const st = stageAt(stages, row.start_time)
        if (st) {
          const from = periodBounds(st).from
          let b = stageBuf.get(from)
          if (!b) stageBuf.set(from, (b = { avail: [], vid: [] }))
          b.avail.push(Math.max(availableAt, endTime))
          b.vid.push(vId)
        }
      }
      if (!row.clan_tag) continue
      const squadron = core(row.clan_tag)
      if (!squadron) continue
      const key = `${row.session_id}:${row.team}`
      let cores = byTeam.get(key)
      if (!cores) byTeam.set(key, (cores = new Map()))
      let battle = cores.get(squadron)
      if (!battle) {
        let version = row.game_version ? gameVersionIds.get(row.game_version) : -1
        if (row.game_version && version === undefined) {
          version = gameVersions.length
          gameVersions.push(row.game_version)
          gameVersionIds.set(row.game_version, version)
        }
        const wonCode = row.team_won > 0 ? (row.team_won === row.team ? 2 : 1) : 0
        battle = {
          core: squadron, sessionId: row.session_id, sessBig: BigInt(row.session_id),
          startTime: row.start_time, endTime, availableAt, wonCode, gameVersion: version ?? -1,
          players: [], counts: [0, 0, 0, 0, 0], totalP: 0,
        }
        cores.set(squadron, battle)
      }
      let lu = lineupIdxCache.get(row.vehicles)
      if (!lu) {
        lu = (JSON.parse(row.vehicles) as string[]).map((v) => vehIdx(v))
        lineupIdxCache.set(row.vehicles, lu)
      }
      const flags = ((row.deaths > 0 && row.kills + row.ground_kills === 0) ? 1 : 0)
        | ((row.kills + row.ground_kills >= 2) ? 2 : 0)
        | ((row.kills > 0) ? 4 : 0)
      battle.players.push({ uIdx: userIdx(row.user_id), vPlus1: vId + 1, flags, lineup: lu })
      if (row.vehicle) {
        const cls = classOf(row.vehicle)
        const ci = SCOUT_CLASSES.indexOf(cls as ScoutClass)
        if (ci >= 0) { battle.counts[ci]! += 1; battle.totalP += 1 }
      }
    }

    const bySq = new Map<string, RawBat[]>()
    let totalTeams = 0
    let totalPlayers = 0
    let totalLineup = 0
    for (const cores of byTeam.values()) {
      for (const b of cores.values()) {
        if (b.players.length < MIN_SQUADRON_ROWS) continue
        let arr = bySq.get(b.core)
        if (!arr) bySq.set(b.core, (arr = []))
        arr.push(b)
        totalTeams += 1
        totalPlayers += b.players.length
        for (const p of b.players) totalLineup += p.lineup.length
      }
    }
    byTeam.clear()

    const squadrons = [...bySq.entries()]
      .map(([c, battles]) => {
        battles.sort((a, b) => a.startTime - b.startTime || a.sessionId.localeCompare(b.sessionId))
        return { core: c, isTop20: top20.has(c), battles }
      })
      .sort((a, b) => b.battles.length - a.battles.length) // Largest first for optimal work-stealing!

    // Pack userId string pool into SharedArrayBuffer
    let totalUserBytes = 0
    for (const u of userList) totalUserBytes += u.length
    const userBytesSab = new SharedArrayBuffer(totalUserBytes)
    const userOffSab = new SharedArrayBuffer((userList.length + 1) * 4)
    const uBytes = new Uint8Array(userBytesSab)
    const uOff = new Int32Array(userOffSab)
    let uPos = 0
    for (let i = 0; i < userList.length; i += 1) {
      uOff[i] = uPos
      const s = userList[i]!
      for (let k = 0; k < s.length; k += 1) uBytes[uPos++] = s.charCodeAt(k)
    }
    uOff[userList.length] = uPos

    // Pack squadrons, battles, players, and lineups into flat SABs
    const sqMetaSab = new SharedArrayBuffer(squadrons.length * 3 * 4)
    const batSessSab = new SharedArrayBuffer(totalTeams * 8)
    const batMetaSab = new SharedArrayBuffer(totalTeams * BATTLE_META_COLUMNS * 4)
    const playerMetaSab = new SharedArrayBuffer(totalPlayers * 3 * 4)
    const lineupVidSab = new SharedArrayBuffer(totalLineup * 2)
    const sqMeta = new Int32Array(sqMetaSab)
    const batSess = new BigUint64Array(batSessSab)
    const batMeta = new Int32Array(batMetaSab)
    const playerMeta = new Int32Array(playerMetaSab)
    const lineupVid = new Uint16Array(lineupVidSab)
    let bOff = 0, pOff = 0, lOff = 0
    for (let si = 0; si < squadrons.length; si += 1) {
      const sq = squadrons[si]!
      sqMeta[si * 3] = bOff
      sqMeta[si * 3 + 1] = sq.battles.length
      sqMeta[si * 3 + 2] = sq.isTop20 ? 1 : 0
      for (const b of sq.battles) {
        batSess[bOff] = b.sessBig
        const bo = bOff * BATTLE_META_COLUMNS
        batMeta[bo] = b.startTime
        batMeta[bo + 1] = b.endTime
        batMeta[bo + 2] = b.availableAt
        const hasCounts = b.totalP === TEAM_SIZE ? 1 : 0
        batMeta[bo + 3] = (b.wonCode & 3) | (hasCounts << 2)
          | ((b.counts[0]! & 15) << 4) | ((b.counts[1]! & 15) << 8)
          | ((b.counts[2]! & 15) << 12) | ((b.counts[3]! & 15) << 16)
          | ((b.counts[4]! & 15) << 20)
        batMeta[bo + 4] = pOff
        batMeta[bo + 5] = b.players.length
        batMeta[bo + 6] = b.gameVersion
        bOff += 1
        for (const p of b.players) {
          const po = pOff * 3
          playerMeta[po] = p.uIdx
          playerMeta[po + 1] = (p.vPlus1 & 0xffff) | ((p.lineup.length & 0xff) << 16) | ((p.flags & 0xff) << 24)
          playerMeta[po + 2] = lOff
          pOff += 1
          for (const vid of p.lineup) lineupVid[lOff++] = vid
        }
      }
    }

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

    const sharedBytes = userBytesSab.byteLength + userOffSab.byteLength + sqMetaSab.byteLength
      + batSessSab.byteLength + batMetaSab.byteLength + playerMetaSab.byteLength
      + lineupVidSab.byteLength + stageAvailSab.byteLength + stageVidSab.byteLength

    return {
      packed: {
        numSquadrons: squadrons.length, vehList, gameVersions, userBytesSab, userOffSab,
        sqMetaSab, batSessSab, batMetaSab, playerMetaSab, lineupVidSab,
        stageAvailSab, stageVidSab, stageMeta,
      },
      stages,
      totalTeams,
      sharedBytes,
    }
  } finally {
    db.close()
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined)
  const valueFlags = ['--split', '--until', '--threads', '--vehicles', '--variants', '--fit-from', '--save-weights', '--load-weights', '--write-bundle']
  const dbPath = args.find((arg, i) => !arg.startsWith('--') && !valueFlags.includes(args[i - 1] ?? ''))
  if (!dbPath || !existsSync(dbPath)) {
    console.error('Usage: npm run scout:backtest -- <copy.db> [--fit | --fit-all] [--known-team [--fit-air | --fit-warm | --fit-first-vehicle] [--statshark] [--unread-live] [--variants REGEX]] [--split YYYY-MM-DD] [--until UTC] [--fit-from YYYY-MM-DD] [--threads N] [--vehicles data/wt-vehicles.json] [--save-weights path.json] [--load-weights path.json] [--write-bundle path.json]')
    process.exit(1)
  }
  const fitMode = args.includes('--fit-all') ? 'all' : args.includes('--fit') ? 'train' : null
  const partialFits = (['air', 'warm', 'first-vehicle'] as const).filter(mode => args.includes(`--fit-${mode}`))
  const partialFit = partialFits[0]
  if (partialFit && (fitMode || partialFits.length > 1 || !args.includes('--known-team'))) {
    throw new Error('Partial fitting requires --known-team and exactly one fit mode')
  }
  const split = Date.parse(`${value('--split') ?? '2026-10-01'}T00:00:00Z`) / 1000
  if (!Number.isSafeInteger(split) || split <= 0) throw new Error('Invalid --split date')
  const threads = Number(value('--threads') ?? availableParallelism())
  if (!Number.isSafeInteger(threads) || threads < 1) throw new Error('--threads must be a positive integer')
  const started = performance.now()
  const elapsed = () => `${((performance.now() - started) / 1000).toFixed(1)} s`
  const dict = JSON.parse(await readFile(value('--vehicles') ?? 'data/wt-vehicles.json', 'utf8')) as VehicleDict

  if (args.includes('--known-team')) {
    const variants = value('--variants')
    const fitFrom = value('--fit-from')
    const fitFromSec = fitFrom === undefined ? 0 : Date.parse(`${fitFrom}T00:00:00Z`) / 1000
    const untilValue = value('--until')
    const until = untilValue === undefined ? Math.floor(Date.now() / 1000)
      : Date.parse(untilValue.length === 10 ? `${untilValue}T00:00:00Z` : untilValue) / 1000
    if (!Number.isSafeInteger(until) || (fitMode !== 'all' && until <= split) || until <= fitFromSec) {
      throw new Error('--until must be after the study boundaries')
    }
    if (!Number.isSafeInteger(fitFromSec) || fitFromSec < 0 || ((partialFit || fitMode === 'train') && fitFromSec >= split)) {
      throw new Error('Invalid --fit-from date')
    }
    await knownTeamBacktest(dbPath, dict, split, {
      fit: partialFit ?? fitMode,
      fitFrom: fitFromSec,
      until,
      statshark: args.includes('--statshark'),
      threads,
      variants: variants === undefined ? undefined : new RegExp(variants),
      unreadLive: args.includes('--unread-live'),
      fullMoments: args.includes('--full-moments'),
      saveWeights: value('--save-weights'),
      loadWeights: value('--load-weights'),
      writeBundle: value('--write-bundle'),
    })
    return
  }

  // --- /scout squadron 100% 28-thread work-stealing pipeline ---
  const { packed, stages, totalTeams, sharedBytes } = loadSquadrons(dbPath, dict)
  console.log(`/scout squadron v7: ${totalTeams} team-battles (${packed.numSquadrons} squadrons, ${(sharedBytes / 1048576).toFixed(1)} MiB zero-copy SAB), split ${new Date(split * 1000).toISOString().slice(0, 10)}, ${threads} work-stealing threads (${elapsed()})`)

  const streamWorkers = Array.from({ length: threads }, (_, workerId) => new Worker(new URL(import.meta.url), {
    workerData: {
      kind: 'scout-squadron-v7', role: 'stream', workerId, packed, stages, dict, split,
    } satisfies SharedSquadronBoot,
  }))
  const runStream = <T>(msg: Record<string, unknown>): Promise<T[]> => Promise.all(
    streamWorkers.map((w) => new Promise<T>((res, rej) => {
      const onM = (v: T) => { w.off('error', onE); res(v) }
      const onE = (e: Error) => { w.off('message', onM); rej(e) }
      w.once('message', onM); w.once('error', onE); w.postMessage(msg)
    })),
  )

  const weights: SquadronFittedWeights = {
    roster: { session: [...ROSTER_WEIGHTS.session], break: [...ROSTER_WEIGHTS.break] },
    vehicle: { session: [...VEHICLE_REGIME_WEIGHTS.session], break: [...VEHICLE_REGIME_WEIGHTS.break] },
    teamPotential5: { ...TEAM_POTENTIAL_5_MODEL.squadron, weights: [...TEAM_POTENTIAL_5_MODEL.squadron.weights] },
    setup: { air: [...AIR_CALIBRATION], composition: [...COMPOSITION_CALIBRATION] },
    airKnots: [...SQUADRON_AIR_KNOTS],
  }

  if (fitMode) {
    const useAll = fitMode === 'all'
    // 1. Fit 28-feature Roster (session & break) on ONE SharedArrayBuffer across all 28 threads
    {
      const maxRows = 14_000_000
      const extCtrlSab = new SharedArrayBuffer(8)
      const extCtrl = new Int32Array(extCtrlSab)
      const xSab = new SharedArrayBuffer(maxRows * ROSTER_DIM * 4)
      const ySab = new SharedArrayBuffer(maxRows)
      const regSab = new SharedArrayBuffer(maxRows)
      const testSab = new SharedArrayBuffer(maxRows)
      await runStream({ op: 'extractRoster', ctrlSab: extCtrlSab, xSab, ySab, regSab, testSab, maxRows })
      const nRows = Math.min(maxRows, extCtrl[1]!)
      console.log(`  Roster extracted ${nRows} rows (${(xSab.byteLength / 1e9).toFixed(2)} GB SAB) in ${elapsed()}`)

      const ctrlSab = new SharedArrayBuffer(8)
      const ctrl = new Int32Array(ctrlSab)
      const paramSab = new SharedArrayBuffer(ROSTER_DIM * 8)
      const paramBuf = new Float64Array(paramSab)
      const stride = ROSTER_DIM + ROSTER_DIM * ROSTER_DIM + 1
      const gradOutSab = new SharedArrayBuffer(threads * stride * 8)
      const cWorkers = Array.from({ length: threads }, (_, workerId) => new Worker(new URL(import.meta.url), {
        workerData: { kind: 'scout-squadron-v7', role: 'compute', workerId, nRows, xSab, ySab, regSab, testSab, ctrlSab, paramSab, gradOutSab } satisfies SharedSquadronBoot,
      }))
      const totalChunks = Math.ceil(nRows / CHUNK_ROSTER_ROWS)
      for (const regime of ['session', 'break'] as const) {
        const fitted = await newton(new Array<number>(ROSTER_DIM).fill(0), async (w) => {
          paramBuf.set(w, 0)
          ctrl[1] = totalChunks
          Atomics.store(ctrl, 0, 0)
          await Promise.all(cWorkers.map((wk) => new Promise<void>((res, rej) => {
            const onM = () => { wk.off('error', onE); res() }
            const onE = (e: Error) => { wk.off('message', onM); rej(e) }
            wk.once('message', onM); wk.once('error', onE); wk.postMessage({ op: 'rosterMoments', regime, useAll })
          })))
          const grad = new Array<number>(ROSTER_DIM).fill(0)
          const hess = new Array<number>(ROSTER_DIM * ROSTER_DIM).fill(0)
          let ll = 0
          for (let p = 0; p < threads; p += 1) {
            const out = new Float64Array(gradOutSab, p * stride * 8, stride)
            for (let i = 0; i < ROSTER_DIM; i += 1) grad[i]! += out[i]!
            for (let i = 0; i < ROSTER_DIM * ROSTER_DIM; i += 1) hess[i]! += out[ROSTER_DIM + i]!
            ll += out[ROSTER_DIM + ROSTER_DIM * ROSTER_DIM]!
          }
          for (let i = 0; i < ROSTER_DIM; i += 1) for (let j = 0; j < i; j += 1) hess[i * ROSTER_DIM + j] = hess[j * ROSTER_DIM + i]!
          return { grad, hess, ll }
        })
        weights.roster[regime] = roundArr(fitted, 3)
        console.log(`  ROSTER_WEIGHTS.${regime} ${format(weights.roster[regime])} (${elapsed()})`)
      }
      await Promise.all(cWorkers.map((w) => { w.postMessage({ op: 'close' }); return w.terminate() }))
    }

    // 2. Fit 91-feature Regime-Split Vehicle model for /scout squadron (session & break)
    {
      const maxEvents = 1_100_000
      const maxRows = 6_000_000
      const vehStride = Math.max(1, Math.ceil(totalTeams / 130_000))
      const extCtrlSab = new SharedArrayBuffer(12)
      const extCtrl = new Int32Array(extCtrlSab)
      const evStartSab = new SharedArrayBuffer(maxEvents * 4)
      const evCountSab = new SharedArrayBuffer(maxEvents * 2)
      const evChosenSab = new SharedArrayBuffer(maxEvents * 2)
      const evFlagsSab = new SharedArrayBuffer(maxEvents)
      const featsSab = new SharedArrayBuffer(maxRows * VEHICLE_DIM * 4)
      await runStream({ op: 'extractVehicles', ctrlSab: extCtrlSab, evStartSab, evCountSab, evChosenSab, evFlagsSab, featsSab, maxEvents, maxRows, useAll, stride: vehStride })
      const numEvents = Math.min(maxEvents, extCtrl[1]!)
      console.log(`  Vehicles extracted ${numEvents} choices (stride=${vehStride}) in ${elapsed()}`)

      const ctrlSab = new SharedArrayBuffer(8)
      const ctrl = new Int32Array(ctrlSab)
      const paramSab = new SharedArrayBuffer(VEHICLE_DIM * 8)
      const paramBuf = new Float64Array(paramSab)
      const strideOut = VEHICLE_DIM + VEHICLE_DIM * VEHICLE_DIM + 1
      const gradOutSab = new SharedArrayBuffer(threads * strideOut * 8)
      const cWorkers = Array.from({ length: threads }, (_, workerId) => new Worker(new URL(import.meta.url), {
        workerData: { kind: 'scout-squadron-v7', role: 'compute', workerId, numEvents, evStartSab, evCountSab, evChosenSab, evFlagsSab, featsSab, ctrlSab, paramSab, gradOutSab } satisfies SharedSquadronBoot,
      }))
      const totalChunks = Math.ceil(numEvents / CHUNK_VEH_EVENTS)
      for (const regime of ['session', 'break'] as const) {
        const fitted = await newton(new Array<number>(VEHICLE_DIM).fill(0), async (w) => {
          paramBuf.set(w, 0)
          ctrl[1] = totalChunks
          Atomics.store(ctrl, 0, 0)
          await Promise.all(cWorkers.map((wk) => new Promise<void>((res, rej) => {
            const onM = () => { wk.off('error', onE); res() }
            const onE = (e: Error) => { wk.off('message', onM); rej(e) }
            wk.once('message', onM); wk.once('error', onE); wk.postMessage({ op: 'vehMoments', regime })
          })))
          const grad = new Array<number>(VEHICLE_DIM).fill(0)
          const hess = new Array<number>(VEHICLE_DIM * VEHICLE_DIM).fill(0)
          let ll = 0
          for (let p = 0; p < threads; p += 1) {
            const out = new Float64Array(gradOutSab, p * strideOut * 8, strideOut)
            for (let i = 0; i < VEHICLE_DIM; i += 1) grad[i]! += out[i]!
            for (let i = 0; i < VEHICLE_DIM * VEHICLE_DIM; i += 1) hess[i]! += out[VEHICLE_DIM + i]!
            ll += out[VEHICLE_DIM + VEHICLE_DIM * VEHICLE_DIM]!
          }
          for (let i = 0; i < VEHICLE_DIM; i += 1) for (let j = 0; j < i; j += 1) hess[i * VEHICLE_DIM + j] = hess[j * VEHICLE_DIM + i]!
          return { grad, hess, ll }
        })
        weights.vehicle[regime] = roundArr(fitted, 3)
        console.log(`  VEHICLE_REGIME_WEIGHTS.${regime} fitted (${elapsed()})`)
      }
      await Promise.all(cWorkers.map((w) => { w.postMessage({ op: 'close' }); return w.terminate() }))
    }

    // 3. Fit exact 495-state TEAM_POTENTIAL_5_MODEL.squadron
    {
      const maxSamples = 85_000
      const potStride = Math.max(1, Math.floor(totalTeams / 75_000))
      const extCtrlSab = new SharedArrayBuffer(8)
      const extCtrl = new Int32Array(extCtrlSab)
      const recSab = new SharedArrayBuffer(maxSamples * TEAM5_REC_STRIDE * 4)
      await runStream({ op: 'extractPot5', ctrlSab: extCtrlSab, recSab, maxSamples, weights, useAll, stride: potStride })
      const numSamples = Math.min(maxSamples, extCtrl[1]!)
      console.log(`  Squadron 495-state factor graph extracted ${numSamples} teams in ${elapsed()}`)

      const ctrlSab = new SharedArrayBuffer(8)
      const ctrl = new Int32Array(ctrlSab)
      const paramSab = new SharedArrayBuffer(TEAM5_PARAM_DIM * 8)
      const paramBuf = new Float64Array(paramSab)
      const strideOut = TEAM5_PARAM_DIM + TEAM5_PARAM_DIM * TEAM5_PARAM_DIM + 1
      const gradOutSab = new SharedArrayBuffer(threads * strideOut * 8)
      const cWorkers = Array.from({ length: threads }, (_, workerId) => new Worker(new URL(import.meta.url), {
        workerData: { kind: 'scout-squadron-v7', role: 'compute', workerId, numEvents: numSamples, recSab, ctrlSab, paramSab, gradOutSab } satisfies SharedSquadronBoot,
      }))
      const totalChunks = Math.ceil(numSamples / CHUNK_POT5_EVENTS)
      const penalties = [0.05, 0.05, 0.05, 0.05, ...TEAM_POTENTIAL_5_FEATURES.map((f) => f === 'air5plus' ? 0.0 : 0.5)]
      const start = [0.85, 0, 0, 0, ...new Array<number>(PHI5_DIM).fill(0)]
      start[4 + 4] = -8
      const fitted = await newton(start, async (p) => {
        paramBuf.set(p, 0)
        ctrl[1] = totalChunks
        Atomics.store(ctrl, 0, 0)
        await Promise.all(cWorkers.map((wk) => new Promise<void>((res, rej) => {
          const onM = () => { wk.off('error', onE); res() }
          const onE = (e: Error) => { wk.off('message', onM); rej(e) }
          wk.once('message', onM); wk.once('error', onE); wk.postMessage({ op: 'pot5Moments' })
        })))
        const grad = new Array<number>(TEAM5_PARAM_DIM).fill(0)
        const hess = new Array<number>(TEAM5_PARAM_DIM * TEAM5_PARAM_DIM).fill(0)
        let ll = 0
        for (let wi = 0; wi < threads; wi += 1) {
          const out = new Float64Array(gradOutSab, wi * strideOut * 8, strideOut)
          for (let i = 0; i < TEAM5_PARAM_DIM; i += 1) grad[i]! += out[i]!
          for (let i = 0; i < TEAM5_PARAM_DIM * TEAM5_PARAM_DIM; i += 1) hess[i]! += out[TEAM5_PARAM_DIM + i]!
          ll += out[TEAM5_PARAM_DIM + TEAM5_PARAM_DIM * TEAM5_PARAM_DIM]!
        }
        for (let i = 0; i < TEAM5_PARAM_DIM; i += 1) for (let j = 0; j < i; j += 1) hess[i * TEAM5_PARAM_DIM + j] = hess[j * TEAM5_PARAM_DIM + i]!
        return { grad, hess, ll }
      }, penalties)
      await Promise.all(cWorkers.map((w) => { w.postMessage({ op: 'close' }); return w.terminate() }))
      weights.teamPotential5 = {
        tau0: Number(fitted[0]!.toFixed(4)),
        tauWon: Number(fitted[1]!.toFixed(4)),
        tauLost: Number(fitted[2]!.toFixed(4)),
        tauGap: Number(fitted[3]!.toFixed(4)),
        weights: roundArr(fitted.slice(4), 3),
      }
      console.log(`  TEAM_POTENTIAL_5_MODEL.squadron: tau=(${weights.teamPotential5.tau0}, won=${weights.teamPotential5.tauWon}, lost=${weights.teamPotential5.tauLost}, gap=${weights.teamPotential5.tauGap}), air5+=${weights.teamPotential5.weights[4]} (${elapsed()})`)
    }

    // 4. Fit AIR_CALIBRATION, COMPOSITION_CALIBRATION, and SQUADRON_AIR_KNOTS
    {
      const stride = Math.max(1, Math.floor(totalTeams / 60_000))
      const calCtrl = new SharedArrayBuffer(4)
      const calSamples = (await runStream<number[]>({ op: 'setupSamples', kind: 'calib', ctrlSab: calCtrl, weights, useAll, stride })).flat()
      const compX: number[][] = [], compY: number[] = [], airX: number[][] = [], airY: number[] = []
      for (let o = 0; o + 5 <= calSamples.length; o += 5) {
        compX.push(compositionCalibrationFeatures(calSamples[o]!))
        compY.push(calSamples[o + 1]!)
        airX.push(airCalibrationFeatures(calSamples[o + 2]!, calSamples[o + 3] === 1))
        airY.push(calSamples[o + 4]!)
      }
      weights.setup = {
        air: roundArr(await fitLogistic(airX, airY), 3),
        composition: roundArr(await fitLogistic(compX, compY), 3),
      }
      console.log(`  AIR_CALIBRATION ${format(weights.setup.air)}, COMPOSITION_CALIBRATION ${format(weights.setup.composition)} (${airY.length} samples)`)
      const knotCtrl = new SharedArrayBuffer(4)
      const knotSamples = (await runStream<number[]>({ op: 'setupSamples', kind: 'knots', ctrlSab: knotCtrl, weights, useAll, stride })).flat()
      const pts: { x: number; y: number }[] = []
      for (let o = 0; o + 2 <= knotSamples.length; o += 2) pts.push({ x: knotSamples[o]!, y: knotSamples[o + 1]! })
      weights.airKnots = isotonicKnots(pts)
      console.log(`  SQUADRON_AIR_KNOTS (${weights.airKnots.length} knots) fitted (${elapsed()})`)
    }

    const savePath = value('--save-weights')
    if (savePath) {
      writeFileSync(savePath, JSON.stringify(weights, null, 2))
      console.log(`Saved fitted /scout squadron weights to ${savePath}`)
    }
    const writeBundlePath = value('--write-bundle')
    if (writeBundlePath) {
      const trainedThrough = new Date((split - 86_400) * 1000).toISOString().slice(0, 10)
      const bundle = await saveScoutWeightsBundle(writeBundlePath, {
        trainedThrough,
        squadron: {
          roster: weights.roster,
          vehicle: weights.vehicle,
          teamPotential5: weights.teamPotential5,
          setup: weights.setup,
          airKnots: weights.airKnots,
        },
      })
      console.log(`Updated validated weights bundle at ${writeBundlePath} (trainedThrough ${bundle.trainedThrough}, hash ${scoutWeightsHash(bundle)})`)
    }
  }

  // 5. Evaluate /scout squadron strictly out-of-sample on all 28 work-stealing threads!
  const evalCtrl = new SharedArrayBuffer(4)
  const evalParts = await runStream<{
    rosterEval: Record<Regime, { loss: number; rows: number; precision: number; targets: number; bins: Bins }>
    vehEval: Record<'all' | 'session' | 'break', { n: number; loss: number; top1: number; top3: number; bins: Bins }>
    setup: {
      comp: Bins; air: Bins; compHit: number; airError: number; classError: number
      airLoss: number; airBrier: number; airHit: number; counted: number
      hint: { teams: number; plain: number; hinted: number; overlapTeams: number; overlapPlain: number; overlapHinted: number }
    }
  }>({ op: 'evaluate', ctrlSab: evalCtrl, weights })

  console.log(`\n/scout squadron test part (from ${new Date(split * 1000).toISOString().slice(0, 10)}), ${fitMode ? 'fitted' : 'shipped'} weights (${elapsed()}):`)
  for (const regime of ['session', 'break'] as const) {
    const t = { loss: 0, rows: 0, precision: 0, targets: 0, bins: emptyBins(PROB_EDGES) }
    for (const p of evalParts) {
      const s = p.rosterEval[regime]
      t.loss += s.loss; t.rows += s.rows; t.precision += s.precision; t.targets += s.targets; mergeBins(t.bins, s.bins)
    }
    console.log(`  roster, ${regime === 'session' ? 'in a session' : 'after a break'}: ${t.targets} teams, top-8 right ${pct(t.precision / Math.max(1, t.targets))}, log loss ${(t.loss / Math.max(1, t.rows)).toFixed(5)}`)
    printBins(t.bins, PROB_EDGES)
  }
  for (const key of ['all', 'session', 'break'] as const) {
    const t = { n: 0, loss: 0, top1: 0, top3: 0, bins: emptyBins(PROB_EDGES) }
    for (const p of evalParts) {
      const s = p.vehEval[key]
      t.n += s.n; t.loss += s.loss; t.top1 += s.top1; t.top3 += s.top3; mergeBins(t.bins, s.bins)
    }
    console.log(`  vehicle, ${key}: ${t.n} players, top-1 ${pct(t.top1 / Math.max(1, t.n))}, top-3 ${pct(t.top3 / Math.max(1, t.n))}, log loss ${(t.loss / Math.max(1, t.n)).toFixed(4)}`)
  }
  const st = {
    comp: emptyBins(COMPOSITION_EDGES), air: emptyBins(PROB_EDGES),
    compHit: 0, airError: 0, classError: 0, airLoss: 0, airBrier: 0, airHit: 0, counted: 0,
    hint: { teams: 0, plain: 0, hinted: 0, overlapTeams: 0, overlapPlain: 0, overlapHinted: 0 },
  }
  for (const p of evalParts) {
    const s = p.setup
    st.compHit += s.compHit; st.airError += s.airError; st.classError += s.classError
    st.airLoss += s.airLoss; st.airBrier += s.airBrier; st.airHit += s.airHit; st.counted += s.counted
    mergeBins(st.comp, s.comp); mergeBins(st.air, s.air)
    st.hint.teams += s.hint.teams; st.hint.plain += s.hint.plain; st.hint.hinted += s.hint.hinted
    st.hint.overlapTeams += s.hint.overlapTeams; st.hint.overlapPlain += s.hint.overlapPlain; st.hint.overlapHinted += s.hint.overlapHinted
  }
  console.log(`  setup (in a session, ${st.counted} teams): exact ${pct(st.compHit / Math.max(1, st.counted))}, air off by ${(st.airError / Math.max(1, st.counted)).toFixed(3)}, class off by ${(st.classError / Math.max(1, st.counted)).toFixed(3)}; any air ${pct(st.airHit / Math.max(1, st.counted))} right, LL ${(st.airLoss / Math.max(1, st.counted)).toFixed(4)}, Brier ${(st.airBrier / Math.max(1, st.counted)).toFixed(4)}`)
  console.log('  at least one aircraft or helicopter:')
  printBins(st.air, PROB_EDGES)
  console.log(`  roster with hint: ${pct(st.hint.hinted / Math.max(1, st.hint.teams))} vs ${pct(st.hint.plain / Math.max(1, st.hint.teams))} (${st.hint.teams} teams); overlap: ${pct(st.hint.overlapHinted / Math.max(1, st.hint.overlapTeams))} vs ${pct(st.hint.overlapPlain / Math.max(1, st.hint.overlapTeams))} (${st.hint.overlapTeams} teams)`)

  await Promise.all(streamWorkers.map((w) => { w.postMessage({ op: 'close' }); return w.terminate() }))
  console.log(`done in ${elapsed()}`)
}

if (isMainThread) {
  await main()
} else if ((workerData as SharedSquadronBoot | null)?.kind === 'scout-squadron-v7') {
  const boot = workerData as SharedSquadronBoot
  if (boot.role === 'stream') await runSquadronStreamWorker(boot)
  else runSquadronComputeWorker(boot)
}
