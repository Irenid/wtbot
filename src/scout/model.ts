/**
 * Predicts a squadron's team in its next squadron battle: who plays and which
 * vehicle each player spawns. A squadron battle gives one life (0 or 1 deaths
 * in 99.99% of 795,063 rows, 2026-10-08), so the eight spawned vehicles are
 * the whole setup. The models are logistic regressions whose weights
 * `npm run scout:backtest` fits on stored battles (`--known-team` the picture
 * path's); accuracy, calibration and the dead ends (map, cold start) are in
 * docs/opponent-scouting.md.
 *
 * Pure functions over plain rows: the database reader (`readScoutHistory`)
 * and the backtest feed the same code.
 */

import { STAGE_SWITCH_DELAY_SEC, recommendedStageAt, type StageTiming } from '../clan-season.js'
import type { VehicleClass } from '../wrpl/vehicles.js'
import { vehicleBrSimilarity, type VehicleBrOf } from '../wrpl/vehicle-ratings.js'
import { capFlagPrior, conditionOnFlags, IN_VEHICLE_WITHOUT_ICON, type FlagEvidence } from './flag-evidence.js'
import { evalSetMlpScores, NEW_VEHICLE_SET_MLP, WARM_SET_MLP, type SetMlpWeights } from './neural-weights.js'
import { SEED_SCOUT_WEIGHTS } from './weights-store.js'

/** The cap's switch time and stage lookup live in clan-season.ts; re-exported for the scout callers. */
export { STAGE_SWITCH_DELAY_SEC, stageAt } from '../clan-season.js'
export { NEW_VEHICLE_SET_MLP, WARM_SET_MLP, type SetMlpWeights } from './neural-weights.js'

export interface ScoutPlayerRow {
  userId: string
  nick: string
  /** The spawned vehicle; null — never spawned. */
  vehicle: string | null
  /** The lineup the player brought (results `crafts_info`). */
  lineup: readonly string[]
  /** Player died without any air or ground kill in this battle (optional). */
  diedNoKills?: boolean | undefined
  /** Player scored >= 2 total air + ground kills in this battle (optional). */
  hotHand?: boolean | undefined
  /** Player scored >= 1 air kill in this battle (optional). */
  airKill?: boolean | undefined
}

/** One battle of the squadron: its team's members only. */
export interface ScoutBattle {
  sessionId: string
  startTime: number
  gameVersion?: string | undefined
  endTime: number
  /** When the bot had it stored (ingested_at); the backtest simulates live ingest. */
  availableAt: number
  players: readonly ScoutPlayerRow[]
  /** Whether this team won the battle (null/undefined — unknown or draw). */
  won?: boolean | null | undefined
  /** Opposing team's aircraft + helicopter spawns in this battle (optional). */
  oppAir?: number | null | undefined
  /** Opposing squadron's core tag in this battle (optional). */
  oppCore?: string | null | undefined
  /** Exact full-team aircraft + helicopter count when known from session roster (optional). */
  teamAir?: number | null | undefined
  /** Exact full-team SPAA count when known from session roster (optional). */
  teamAA?: number | null | undefined
  /** Exact full-team 5-class spawn counts when known from session roster (optional). */
  teamCounts?: Readonly<Record<ScoutClass, number>> | undefined
}

export interface ScoutStage extends StageTiming {
  maxBr: number
}

/** Battles less than this apart are one session (93.4% of a squadron's next battles start within it). */
export const SESSION_GAP_SEC = 1800
/** Roster candidates: everyone who played for the squadron in this window. */
export const ROSTER_WINDOW_SEC = 14 * 86_400
export const MAX_ROSTER_BATTLES = 400
/** A player's battles at the current cap the vehicle model reads (older weigh < 1%). */
export const MAX_VEHICLE_HISTORY = 60
/** Two battles share this many players — the same group (a full team is 8). */
export const GROUP_MIN_SHARED = 4
export const TEAM_SIZE = 8

/** Feature order of ROSTER_WEIGHTS (indices 0..15 preserve v6 order). */
export const ROSTER_FEATURES = [
  'bias', 'inLast', 'inLastByGap', 'inLast2', 'sessionShare', 'prevSessionShare', 'logAgeHours',
  'share7d', 'logBattles14d', 'sameHoursShare', 'daysActive14d',
  'inGroupLast2', 'groupSessionShare', 'inOtherActiveGroup', 'share3d', 'inLastWithOverlap',
  // Extended zero-SQL activity, schedule, co-play & session-streak signals (16..27)
  'share24h', 'playedYesterdaySameWindow', 'sameDowShare', 'coplayAnchorMean',
  'inLastAnchorWon', 'inLastAnchorLost', 'inLastLogConsec', 'leftLastBattle',
  'logBattles3d', 'recencyDecay24h', 'logCandCount', 'rankIn7d',
] as const

/** Feature order of VEHICLE_WEIGHTS / KNOWN_TEAM_VEHICLE_REGIME_WEIGHTS (indices 0..47 preserve v6 order). */
export const VEHICLE_FEATURES = [
  // Core recency & smooth time decay (0..10)
  'last1', 'last1LogGap', 'last2', 'last3',
  'inLastLineup', 'inLastLineupInvSize', 'inLast2Lineup',
  'decayedFast', 'decayedMed', 'decayedSlow', 'decayedSlowAfterBreak',
  // Lineup structure, stickiness & switch patterns (11..21)
  'neverSpawned', 'neverSpawnedLogLineups', 'neverSpawnedInLastLineup',
  'lineupCondRate', 'recencyInv', 'sessionShare',
  'last1LogStreak', 'last1LineupChanged',
  'sameNationAsLast', 'sameNationLogGap', 'sameClassAsLast',
  // Class stickiness & offsets (22..25)
  'last1IsAir', 'last1IsAA', 'isAir', 'isAA',
  // Previous battle outcome (26..29)
  'last1LastLost', 'last1LastDiedNoKills', 'sameNationLastLost', 'inLastLineupLastLost',
  // Opponent air & rematch interactions (30..39)
  'aaCurrOppAir', 'aaLastAaCurrOppAir', 'aaInLineupCurrOppAir',
  'aaPrevOppAir', 'aaLastAaPrevOppAir', 'aaInLineupPrevOppAir',
  'aaRematchOppAir', 'groundCurrOppAir', 'last1SameOpp', 'last1RematchWon',
  // Unseen option (40..47)
  'unseen', 'unseenLogBattles', 'unseenAfterBreak',
  'unseenLogSeenCount', 'unseenSwitchRate', 'unseenLastLineupSize',
  'unseenLastLost', 'unseenLastDiedNoKills',
  // Group B: Lineup/candidate cap meta, BR, premium, cross-BR, StatShark, squadron meta & slot order (48..65)
  'capLogShare', 'capShareAmongCandidates', 'neverSpawnedCapShareAmongNever', 'neverSpawnedIsTopCapAmongNever',
  'brGap', 'isExactCapBr', 'neverSpawnedBrGap', 'isPremium',
  'prevCapSpawnShare', 'nearCapSpawnShare', 'bgSpawnShare',
  'neverSpawnedHasPrevOrNear', 'neverSpawnedLogBgSpawns',
  'sharkLogBattles', 'sharkNotPlayed',
  'sqCapVehicleShare', 'sqCapNationShare', 'neverSpawnedLineupOrder',
  // Group C: Wall-clock recency, preset/nation, Markov transition, switch-rate, co-play, hot-hand (66..80)
  'logVehicleAge', 'lastInSameNation', 'withinNationShare', 'transFromLast',
  'last1SwitchRate', 'last1LogBattles', 'last1FirstBattle',
  'inLastLineupAfterBreak', 'sameClassAfterBreak',
  'isGroupLast', 'groupSpawnShare', 'last1PlayerInAnchor',
  'last1HotHand', 'last1AirKill', 'unseenFirstBattle',
  // Group D: Teammate crowding & vacant anchor role context (81..90)
  'airTeammateAir', 'airTeammateCapCrowd', 'aaTeammateAA',
  'airSubVacantAir', 'airSubNoVacantAir', 'aaSubVacantAA', 'aaSubNoVacantAA',
  'airAnchorLostHighAir', 'airAnchorLostZeroAir', 'last1AnchorTurnover',
] as const

export type WarmVehicleWeights = readonly number[] | Readonly<Record<'session' | 'break', readonly number[]>>

/**
 * Fitted by `npm run scout:backtest -- <copy.db> --fit-all --write-bundle src/scout/scout-weights.json`
 * on squadron team-battles (loaded from `src/scout/scout-weights.json`).
 */
export const ROSTER_WEIGHTS: Readonly<Record<'session' | 'break', readonly number[]>> = SEED_SCOUT_WEIGHTS.squadron.roster

/** Regime-split (/scout squadron) warm vehicle choice weights (session vs after-break), loaded from `src/scout/scout-weights.json`. */
export const VEHICLE_REGIME_WEIGHTS: Readonly<Record<'session' | 'break', readonly number[]>> = SEED_SCOUT_WEIGHTS.squadron.vehicle
export const VEHICLE_WEIGHTS: readonly number[] = VEHICLE_REGIME_WEIGHTS.session

/** Picture path's regime-split first-spawn choice weights (session vs after-break), loaded from `src/scout/scout-weights.json`. */
export const KNOWN_TEAM_VEHICLE_REGIME_WEIGHTS: Readonly<Record<'session' | 'break', readonly number[]>> = SEED_SCOUT_WEIGHTS.knownTeam.vehicle

/**
 * Teammates choose together, so the independent product misjudges team-level
 * chances (backtest: "at least one aircraft" said 38%, happened 23%).
 * Platt scaling over logit(independent chance) and whether the anchor battle's
 * team spawned an aircraft or helicopter; compositions over logit(chance).
 */
export const AIR_CALIBRATION: readonly number[] = SEED_SCOUT_WEIGHTS.squadron.setup.air
export const COMPOSITION_CALIBRATION: readonly number[] = SEED_SCOUT_WEIGHTS.squadron.setup.composition

/** First spawns of all squadron teams at cap 8.0 (2026-10-06/08): a player without history at the cap. */
export const DEFAULT_CLASS_SHARES: Readonly<Record<ScoutClass, number>> = { T: 0.462, F: 0.242, AA: 0.167, L: 0.124, H: 0.005 }

export type ScoutClass = Exclude<VehicleClass, '?'>
export const SCOUT_CLASSES: readonly ScoutClass[] = ['F', 'H', 'T', 'L', 'AA']

/** The BR period's bounds as battle start times: [startsAt, endsAt) shifted by the switch delay. */
export function periodBounds(stage: ScoutStage): { from: number; to: number } {
  return { from: stage.startsAt + STAGE_SWITCH_DELAY_SEC, to: stage.endsAt + STAGE_SWITCH_DELAY_SEC }
}

const dot = (weights: readonly number[], x: readonly number[]): number => {
  let sum = 0
  for (let i = 0; i < x.length; i += 1) sum += (weights[i] ?? 0) * x[i]!
  return sum
}
const sigmoid = (value: number): number => 1 / (1 + Math.exp(-value))
const hourOfDay = (ts: number): number => (((ts % 86_400) + 86_400) % 86_400) / 3600
const hourDistance = (a: number, b: number): number => {
  const d = Math.abs(a - b) % 24
  return Math.min(d, 24 - d)
}

/** Battles known at `now`, oldest first by end. */
export function knownBattles(battles: readonly ScoutBattle[], now: number): ScoutBattle[] {
  return battles
    .filter((battle) => battle.availableAt <= now && battle.endTime <= now && battle.endTime >= now - ROSTER_WINDOW_SEC)
    .sort((a, b) => a.endTime - b.endTime || a.startTime - b.startTime)
    .slice(-MAX_ROSTER_BATTLES)
}

/** The chain of battles ending at `history[lastIndex]`, each under SESSION_GAP_SEC before the next. */
function sessionChain(history: readonly ScoutBattle[], lastIndex: number): ScoutBattle[] {
  const chain: ScoutBattle[] = []
  for (let i = lastIndex; i >= 0; i -= 1) {
    const battle = history[i]!
    if (chain.length > 0 && chain[chain.length - 1]!.startTime - battle.endTime > SESSION_GAP_SEC) break
    chain.push(battle)
  }
  return chain
}

export interface RosterCandidate {
  userId: string
  nick: string
  features: number[]
}

/**
 * Roster features of everyone in `history` (known battles, oldest first) for a
 * battle starting at `now`; the last battle of `history` is the anchor.
 */
export function rosterCandidates(history: readonly ScoutBattle[], now: number, groupPinned = false): {
  regime: 'session' | 'break'
  candidates: RosterCandidate[]
} {
  const last = history[history.length - 1]
  if (!last) return { regime: 'break', candidates: [] }
  const gap = Math.max(0, now - last.endTime)
  const inSession = gap <= SESSION_GAP_SEC
  const chain = sessionChain(history, history.length - 1)
  const current = inSession ? chain : []
  const previous = inSession
    ? (history.length - chain.length - 1 >= 0 ? sessionChain(history, history.length - chain.length - 1) : [])
    : chain
  const weekBattles = history.filter((battle) => battle.endTime >= now - 7 * 86_400).length
  const threeDayBattles = history.filter((battle) => battle.endTime >= now - 3 * 86_400).length
  const lastIds = new Set(last.players.map((player) => player.userId))
  const last2 = history[history.length - 2]
  const last2Ids = new Set(last2 ? last2.players.map((player) => player.userId) : [])
  const count = (battles: readonly ScoutBattle[]) => {
    const counts = new Map<string, number>()
    for (const battle of battles) for (const player of battle.players) counts.set(player.userId, (counts.get(player.userId) ?? 0) + 1)
    return counts
  }
  const currentCounts = count(current)
  const previousCounts = count(previous)
  // Parallel-group separation within the current session: anchor's group vs other active groups.
  // When a hint already pinned the enemy group, do not hedge probability mass toward other active groups.
  const activeGroups = inSession ? sessionGroups(history, now) : []
  const anchorGroup = activeGroups[0] ?? []
  const groupLast2Ids = anchorGroup[1]?.userIds ?? null
  const groupCounts = new Map<string, number>()
  for (const entry of anchorGroup) {
    for (const userId of entry.userIds) groupCounts.set(userId, (groupCounts.get(userId) ?? 0) + 1)
  }
  const otherActiveIds = new Set<string>()
  if (!groupPinned) {
    for (let g = 1; g < activeGroups.length; g += 1) {
      for (const userId of activeGroups[g]![0]!.userIds) otherActiveIds.add(userId)
    }
  }
  const hasOverlap = !groupPinned && activeGroups.length > 1 ? 1 : 0
  const stats = new Map<string, {
    nick: string; n: number; n24: number; n3: number; n7: number; lastEnd: number; near: number; days: Set<number>
    yest: boolean; sameDow: number; dec24: number; coplayHit: number
  }>()
  const nowHour = hourOfDay(now)
  const nowDow = Math.floor(now / 86_400) % 7
  const anchorWon = last.won === true ? 1 : 0
  const anchorLost = last.won === false ? 1 : 0
  let bat24h = 0
  let decTot24h = 0
  for (const battle of history) {
    const near = hourDistance(hourOfDay(battle.startTime), nowHour) <= 3 ? 1 : 0
    const ageSec = Math.max(0, now - battle.endTime)
    const w24 = 0.5 ** (ageSec / 86_400)
    decTot24h += w24
    const in24 = ageSec <= 86_400
    if (in24) bat24h += 1
    const inYest = ageSec >= 20 * 3600 && ageSec <= 28 * 3600
    const sameDow = (Math.floor(battle.startTime / 86_400) % 7) === nowDow ? 1 : 0
    let sharedWithAnchor = 0
    for (const player of battle.players) if (lastIds.has(player.userId)) sharedWithAnchor += 1
    const anchorFrac = sharedWithAnchor / Math.max(1, lastIds.size)
    for (const player of battle.players) {
      let entry = stats.get(player.userId)
      if (!entry) {
        entry = {
          nick: player.nick, n: 0, n24: 0, n3: 0, n7: 0, lastEnd: 0, near: 0, days: new Set(),
          yest: false, sameDow: 0, dec24: 0, coplayHit: 0,
        }
        stats.set(player.userId, entry)
      }
      entry.nick = player.nick
      entry.n += 1
      if (in24) entry.n24 += 1
      if (battle.endTime >= now - 3 * 86_400) entry.n3 += 1
      if (battle.endTime >= now - 7 * 86_400) entry.n7 += 1
      entry.lastEnd = Math.max(entry.lastEnd, battle.endTime)
      entry.near += near
      entry.days.add(Math.floor(battle.startTime / 86_400))
      if (inYest) entry.yest = true
      entry.sameDow += sameDow
      entry.dec24 += w24
      if (battle !== last) entry.coplayHit += anchorFrac
    }
  }
  const consec = new Map<string, number>()
  for (const uid of lastIds) {
    let streak = 1
    for (let k = history.length - 2; k >= 0; k -= 1) {
      if (history[k + 1]!.startTime - history[k]!.endTime > SESSION_GAP_SEC) break
      if (history[k]!.players.some((player) => player.userId === uid)) streak += 1
      else break
    }
    consec.set(uid, streak)
  }
  let maxShare7 = 1e-6
  const weekDenom = Math.max(1, weekBattles)
  for (const entry of stats.values()) {
    const sh7 = entry.n7 / weekDenom
    if (sh7 > maxShare7) maxShare7 = sh7
  }
  const logCandCount = Math.log1p(stats.size)
  const gapFeature = Math.log1p(gap / 60)
  const candidates: RosterCandidate[] = []
  for (const [userId, entry] of stats) {
    const inLast = lastIds.has(userId) ? 1 : 0
    const inLast2 = last2Ids.has(userId) ? 1 : 0
    const inGrp2 = groupLast2Ids?.has(userId) ? 1 : 0
    const share7 = entry.n7 / weekDenom
    candidates.push({
      userId,
      nick: entry.nick,
      features: [
        1,
        inLast,
        inLast * gapFeature,
        inLast2,
        current.length > 0 ? (currentCounts.get(userId) ?? 0) / current.length : 0,
        previous.length > 0 ? (previousCounts.get(userId) ?? 0) / previous.length : 0,
        Math.log1p(Math.max(0, now - entry.lastEnd) / 3600),
        share7,
        Math.log1p(entry.n),
        entry.near / entry.n,
        entry.days.size / 14,
        inGrp2,
        anchorGroup.length > 0 ? (groupCounts.get(userId) ?? 0) / anchorGroup.length : 0,
        otherActiveIds.has(userId) ? 1 : 0,
        entry.n3 / Math.max(1, threeDayBattles),
        inLast * hasOverlap,
        // Extended zero-SQL features (16..27)
        bat24h > 0 ? entry.n24 / bat24h : 0,
        entry.yest ? 1 : 0,
        entry.sameDow / entry.n,
        entry.coplayHit / Math.max(1, entry.n - inLast),
        inLast * anchorWon,
        inLast * anchorLost,
        inLast * Math.log1p(consec.get(userId) ?? 0),
        inLast === 0 && (inLast2 === 1 || inGrp2 === 1) ? 1 : 0,
        Math.log1p(entry.n3),
        decTot24h > 0 ? entry.dec24 / decTot24h : 0,
        logCandCount,
        share7 / maxShare7,
      ],
    })
  }
  return { regime: inSession ? 'session' : 'break', candidates }
}

export interface PlayerVehicleHistory {
  endTime: number
  vehicle: string
  lineup: readonly string[]
  /** Optional session identifier (for co-play group history matching). */
  sessionId?: string | undefined
  /** Optional battle start time (for session chaining; defaults to endTime - 300). */
  startTime?: number | undefined
  /** Ground RB BR of the spawn in this replay's client version. */
  groundRbBr?: number | undefined
  /** Whether the player's team won the battle (optional). */
  won?: boolean | null | undefined
  /** Whether the player died without any air or ground kill in the battle (optional). */
  diedNoKills?: boolean | undefined
  /** Whether the player scored >= 2 total air + ground kills in the battle (optional). */
  hotHand?: boolean | undefined
  /** Whether the player scored >= 1 air kill in the battle (optional). */
  airKill?: boolean | undefined
  /** Opposing team's aircraft + helicopter spawns in this battle (optional). */
  oppAir?: number | null | undefined
  /** Opposing squadron core tag in this battle (optional). */
  oppCore?: string | null | undefined
}

export interface VehicleChoiceContext {
  classOf?: ((vehicleId: string) => VehicleClass) | undefined
  nationOf?: ((vehicleId: string) => string) | undefined
  /** Current opponent squadron's average air spawns per battle (null/undefined — unknown). */
  opponentAir?: number | null | undefined
  /** Current opponent squadron core tag (for direct back-to-back rematch detection). */
  opponentCore?: string | null | undefined
  /** Recent meeting (within 3 h) between the two squadrons. */
  rematch?: { oppAir: number; won: boolean | null } | null | undefined
  /** Global spawns per vehicle at the current cap (for lineup/never-spawned ranking). */
  capSpawns?: CapSpawns | undefined
  /** Enemy squadron's own spawns per vehicle at the current cap. */
  sqCapSpawns?: CapSpawns | undefined
  /** Player's cross-cap replay + StatShark background. */
  background?: PlayerBackground | null | undefined
  /** Player's usage in earlier exact-BR stages. */
  previousCap?: PreviousCapUsage | undefined
  /** Current stage maximum BR. */
  maxBr?: number | null | undefined
  /** Ground RB battle rating lookup. */
  brOf?: ((vehicleId: string) => number | null) | undefined
  /** Premium/event/squadron vehicle flag (modificationsIncluded). */
  isPremiumOf?: ((vehicleId: string) => boolean) | undefined
  /** Session IDs where this player played alongside >= 4 of the current team. */
  groupSessionIds?: ReadonlySet<string> | undefined
  /** Whether this player appeared in the fresh anchor battle. */
  playerInAnchor?: boolean | undefined
  /** Whether this player is a substitute relative to a fresh 4..7-shared anchor battle. */
  isSub?: boolean | undefined
  /** Sum of teammates' Stage-1 expected aircraft + helicopter probability. */
  teammateAir?: number | undefined
  /** Sum of teammates' Stage-1 expected SPAA probability. */
  teammateAA?: number | undefined
  /** Vacant air slots left by missing anchor teammates (when anchor is fresh & partial). */
  vacantAir?: number | undefined
  /** Vacant SPAA slots left by missing anchor teammates (when anchor is fresh & partial). */
  vacantAA?: number | undefined
  /** Whether the fresh anchor battle was lost. */
  anchorLost?: boolean | undefined
  /** Total aircraft + helicopter spawns in the fresh anchor battle. */
  anchorTeamAir?: number | undefined
  /** Fraction of current team (0..1) present in the fresh anchor battle. */
  anchorSharedFrac?: number | undefined
}

export interface VehicleChoiceFeatures {
  vehicles: string[]
  /** One row per vehicle, VEHICLE_FEATURES order with the unseen columns zero. */
  rows: number[][]
  /** The "not seen at this cap" option's row. */
  unseenRow: number[]
  /** True when the player's last battle at this cap ended more than SESSION_GAP_SEC ago. */
  afterBreak: boolean
}

/** Candidate vehicles of one player from their battles at the current cap, oldest first. */
export function vehicleChoiceFeatures(
  history: readonly PlayerVehicleHistory[],
  now: number,
  context?: VehicleChoiceContext,
): VehicleChoiceFeatures | null {
  const recent = history.slice(-MAX_VEHICLE_HISTORY)
  const n = recent.length
  const last = recent[n - 1]
  if (!last) return null
  const gap = Math.max(0, now - last.endTime)
  const afterBreak = gap > SESSION_GAP_SEC ? 1 : 0
  const logGap = Math.log1p(gap / 300)

  let streak = 1
  for (let i = n - 2; i >= 0; i -= 1) {
    if (recent[i]!.vehicle === last.vehicle) streak += 1
    else break
  }
  let repeats = 0
  for (let i = 1; i < n; i += 1) {
    if (recent[i]!.vehicle === recent[i - 1]!.vehicle) repeats += 1
  }
  const smoothedRepeatRate = (repeats + 2.4) / ((n - 1) + 3)
  const switchRate = 1 - smoothedRepeatRate

  const sessionSpawns = new Map<string, number>()
  let sessionTotal = 0
  if (!afterBreak) {
    for (let i = n - 1; i >= 0; i -= 1) {
      if (i < n - 1) {
        const nextStart = recent[i + 1]!.startTime ?? (recent[i + 1]!.endTime - 300)
        if (nextStart - recent[i]!.endTime > SESSION_GAP_SEC) break
      }
      const v = recent[i]!.vehicle
      sessionSpawns.set(v, (sessionSpawns.get(v) ?? 0) + 1)
      sessionTotal += 1
    }
  }

  const classOf = context?.classOf
  const nationOf = context?.nationOf
  const maxBr = context?.maxBr ?? null
  const brOf = context?.brOf
  const groupSessionIds = context?.groupSessionIds

  const spawned = new Map<string, number>()
  const lineupCounts = new Map<string, number>()
  const lastSpawnIdx = new Map<string, number>()
  const lastSpawnEnd = new Map<string, number>()
  const lastByNation = new Map<string, string>()
  const nationSpawns = new Map<string, number>()
  const transFromLast = new Map<string, number>()
  let transTot = 0
  const groupSpawns = new Map<string, number>()
  let groupTot = 0
  let groupLastVeh: string | null = null
  const decayedFast = new Map<string, number>()
  const decayedMed = new Map<string, number>()
  const decayedSlow = new Map<string, number>()
  let totFast = 0
  let totMed = 0
  let totSlow = 0
  const vehicles = new Set<string>()
  for (let i = 0; i < n; i += 1) {
    const entry = recent[i]!
    const age = n - 1 - i
    const wFast = 0.5 ** (age / 2)
    const wMed = 0.5 ** (age / 8)
    const wSlow = 0.5 ** (age / 24)
    totFast += wFast
    totMed += wMed
    totSlow += wSlow
    const similarity = vehicleBrSimilarity(entry.groundRbBr, brOf?.(entry.vehicle) ?? undefined)
    decayedFast.set(entry.vehicle, (decayedFast.get(entry.vehicle) ?? 0) + wFast * similarity)
    decayedMed.set(entry.vehicle, (decayedMed.get(entry.vehicle) ?? 0) + wMed * similarity)
    decayedSlow.set(entry.vehicle, (decayedSlow.get(entry.vehicle) ?? 0) + wSlow * similarity)
    spawned.set(entry.vehicle, (spawned.get(entry.vehicle) ?? 0) + 1)
    lastSpawnIdx.set(entry.vehicle, i)
    lastSpawnEnd.set(entry.vehicle, entry.endTime)
    if (nationOf) {
      const vn = nationOf(entry.vehicle)
      if (vn !== '?') {
        lastByNation.set(vn, entry.vehicle)
        nationSpawns.set(vn, (nationSpawns.get(vn) ?? 0) + 1)
      }
    }
    if (i > 0 && recent[i - 1]!.vehicle === last.vehicle) {
      transFromLast.set(entry.vehicle, (transFromLast.get(entry.vehicle) ?? 0) + 1)
      transTot += 1
    }
    if (groupSessionIds && entry.sessionId !== undefined && groupSessionIds.has(entry.sessionId)) {
      groupSpawns.set(entry.vehicle, (groupSpawns.get(entry.vehicle) ?? 0) + 1)
      groupTot += 1
      groupLastVeh = entry.vehicle
    }
    vehicles.add(entry.vehicle)
    for (const lv of new Set(entry.lineup)) {
      vehicles.add(lv)
      lineupCounts.set(lv, (lineupCounts.get(lv) ?? 0) + 1)
    }
  }

  const lastLineup = new Set(last.lineup)
  const lastLineupSize = Math.max(1, lastLineup.size)
  const invLineupSize = 1 / lastLineupSize
  const last2Lineup = n >= 2 ? new Set(recent[n - 2]!.lineup) : null
  let lastLineupChanged = 0
  if (last2Lineup && last2Lineup.size > 0 && lastLineup.size > 0) {
    if (last2Lineup.size !== lastLineup.size) lastLineupChanged = 1
    else {
      for (const lv of lastLineup) {
        if (!last2Lineup.has(lv)) { lastLineupChanged = 1; break }
      }
    }
  }

  const lastNation = nationOf ? nationOf(last.vehicle) : '?'
  const lastClass = classOf ? classOf(last.vehicle) : '?'
  const lastWasAir = lastClass === 'F' || lastClass === 'H' ? 1 : 0
  const lastWasAA = lastClass === 'AA' ? 1 : 0
  const lastLost = last.won === false ? 1 : 0
  const lastDiedNoKills = last.diedNoKills ? 1 : 0
  const lastHotHand = last.hotHand ? 1 : 0
  const lastAirKill = last.airKill ? 1 : 0
  const currAirEx = context?.opponentAir !== undefined && context.opponentAir !== null ? context.opponentAir - OPPONENT_AIR_MEAN : 0
  const prevAirEx = last.oppAir !== undefined && last.oppAir !== null ? last.oppAir - OPPONENT_AIR_MEAN : 0
  const sameOppAsLast = (last.oppCore && context?.opponentCore && last.oppCore === context.opponentCore) ? 1 : 0
  const isRematch = context?.rematch ? 1 : 0
  const rematchAirEx = context?.rematch ? context.rematch.oppAir - OPPONENT_AIR_MEAN : 0
  const rematchWon = context?.rematch?.won === true ? 1 : 0
  const logStreak = Math.log1p(streak - 1)

  const capSpawns = context?.capSpawns
  let capTotal = 0
  if (capSpawns) for (const cnt of capSpawns.values()) capTotal += cnt
  const sqCapSpawns = context?.sqCapSpawns
  let sqTotal = 0
  const sqNationSpawns = new Map<string, number>()
  if (sqCapSpawns) {
    for (const [vid, cnt] of sqCapSpawns) {
      sqTotal += cnt
      if (nationOf) {
        const nat = nationOf(vid)
        sqNationSpawns.set(nat, (sqNationSpawns.get(nat) ?? 0) + cnt)
      }
    }
  }
  const background = context?.background ?? null
  let bgOtherTot = 0
  let nearOtherTot = 0
  if (background) {
    for (const [vid, cnt] of background.vehicleSpawns) {
      const rem = cnt - (spawned.get(vid) ?? 0)
      if (rem > 0) bgOtherTot += rem
    }
    if (background.nearbySpawns) {
      for (const [vid, cnt] of background.nearbySpawns) {
        const rem = cnt - (spawned.get(vid) ?? 0)
        if (rem > 0) nearOtherTot += rem
      }
    }
  }
  const previousCap = context?.previousCap
  const prevCapTot = previousCap?.battles ?? 0
  const sharkBat = background?.battles ?? null
  const sharkFresh = background?.battlesFresh ?? false
  const isPremiumOf = context?.isPremiumOf
  const playerInAnchor = context?.playerInAnchor ? 1 : 0
  const isSub = context?.isSub ? 1 : 0
  const hasTmAir = context?.teammateAir !== undefined
  const tmAir = context?.teammateAir ?? 0
  const hasTmAA = context?.teammateAA !== undefined
  const tmAA = context?.teammateAA ?? 0
  const vacantAir = context?.vacantAir ?? 0
  const vacantAA = context?.vacantAA ?? 0
  const anchorLost = context?.anchorLost ? 1 : 0
  const anchorTeamAir = context?.anchorTeamAir ?? -1
  const hasAnchorShared = context?.anchorSharedFrac !== undefined
  const anchorSharedFrac = context?.anchorSharedFrac ?? 0
  const logBattles = Math.log1p(n)
  const isFirstBattle = n === 1 ? 1 : 0

  const sorted = [...vehicles].filter(id => eligibleVehicleBr(brOf?.(id), maxBr)).sort()
  let candCapSum = 0
  let neverCapSum = 0
  let maxNeverCap = -1
  let maxNeverVeh = ''
  if (capSpawns && capTotal > 0) {
    for (const v of sorted) {
      const c = capSpawns.get(v) ?? 0
      candCapSum += c
      if ((spawned.get(v) ?? 0) === 0 && lastLineup.has(v)) {
        neverCapSum += c
        if (c > maxNeverCap) { maxNeverCap = c; maxNeverVeh = v }
      }
    }
  }

  const rows = sorted.map((vehicle) => {
    const isLast = vehicle === last.vehicle ? 1 : 0
    const inLL = lastLineup.has(vehicle) ? 1 : 0
    const sp = spawned.get(vehicle) ?? 0
    const lc = lineupCounts.get(vehicle) ?? 0
    const neverSp = sp === 0 ? 1 : 0
    const dSlow = (decayedSlow.get(vehicle) ?? 0) / totSlow
    const vNat = nationOf ? nationOf(vehicle) : '?'
    const vCls = classOf ? classOf(vehicle) : '?'
    const sameNat = lastNation !== '?' && vNat === lastNation ? 1 : 0
    const sameCls = lastClass !== '?' && vCls === lastClass ? 1 : 0
    const isAir = vCls === 'F' || vCls === 'H' ? 1 : 0
    const isAA = vCls === 'AA' ? 1 : 0
    const isTL = vCls === 'T' || vCls === 'L' ? 1 : 0

    const capCnt = capSpawns?.get(vehicle) ?? 0
    const capShare = capTotal > 0 ? (capCnt + 0.5) / (capTotal + 50) : 0
    const br = maxBr !== null && brOf ? brOf(vehicle) : null
    const brGap = maxBr !== null && br !== null ? Math.min(4, Math.max(0, maxBr - br)) : 0
    const exactBr = maxBr !== null && br !== null && Math.abs(maxBr - br) <= 0.4 ? 1 : 0
    const prevSp = previousCap?.spawns.get(vehicle) ?? 0
    const nearOtherSp = background?.nearbySpawns ? Math.max(0, (background.nearbySpawns.get(vehicle) ?? 0) - sp) : 0
    const bgOtherSp = background ? Math.max(0, (background.vehicleSpawns.get(vehicle) ?? 0) - sp) : 0
    const shBat = sharkBat?.get(vehicle) ?? 0
    const sqCnt = sqCapSpawns?.get(vehicle) ?? 0
    const sqNatCnt = sqNationSpawns.get(vNat) ?? 0
    const llIdx = neverSp && inLL ? last.lineup.indexOf(vehicle) : -1
    const vEnd = lastSpawnEnd.get(vehicle)

    return [
      // Core recency & smooth time decay (0..10)
      isLast,
      isLast * logGap,
      n >= 2 && recent[n - 2]!.vehicle === vehicle ? 1 : 0,
      n >= 3 && recent[n - 3]!.vehicle === vehicle ? 1 : 0,
      inLL,
      inLL * invLineupSize,
      last2Lineup?.has(vehicle) ? 1 : 0,
      (decayedFast.get(vehicle) ?? 0) / totFast,
      (decayedMed.get(vehicle) ?? 0) / totMed,
      dSlow,
      dSlow * afterBreak,
      // Lineup structure, stickiness & switch patterns (11..21)
      neverSp,
      neverSp * Math.log1p(lc),
      neverSp * inLL,
      (sp + 0.25) / (Math.max(sp, lc) + 1),
      sp > 0 && isLast === 0 ? 1 / (1 + (n - 1 - lastSpawnIdx.get(vehicle)!)) : 0,
      sessionTotal > 0 ? (sessionSpawns.get(vehicle) ?? 0) / sessionTotal : 0,
      isLast * logStreak,
      isLast * lastLineupChanged,
      sameNat,
      sameNat * logGap,
      sameCls,
      // Class stickiness & offsets (22..25)
      isLast * lastWasAir,
      isLast * lastWasAA,
      isAir,
      isAA,
      // Previous battle outcome (26..29)
      isLast * lastLost,
      isLast * lastDiedNoKills,
      sameNat * lastLost,
      inLL * lastLost,
      // Opponent air & rematch interactions (30..39)
      isAA * currAirEx,
      isAA * lastWasAA * currAirEx,
      isAA * inLL * currAirEx,
      isAA * prevAirEx,
      isAA * lastWasAA * prevAirEx,
      isAA * inLL * prevAirEx,
      isAA * isRematch * rematchAirEx,
      isTL * currAirEx,
      isLast * sameOppAsLast,
      isLast * rematchWon,
      // Unseen option (40..47)
      0, 0, 0, 0, 0, 0, 0, 0,
      // Group B: Lineup/candidate cap meta, BR, premium, cross-BR, StatShark, squadron meta & slot order (48..65)
      capTotal > 0 ? Math.log(capShare) + 4.5 : 0,
      capTotal > 0 ? (capCnt + 0.5) / (candCapSum + 2) : 0,
      capTotal > 0 && neverSp && inLL ? (capCnt + 0.5) / (neverCapSum + 2) : 0,
      capTotal > 0 && neverSp && inLL && maxNeverCap > 0 && vehicle === maxNeverVeh ? 1 : 0,
      brGap,
      exactBr,
      neverSp * brGap,
      isPremiumOf?.(vehicle) ? 1 : 0,
      prevCapTot > 0 ? prevSp / (prevCapTot + 3) : 0,
      nearOtherTot > 0 ? nearOtherSp / (nearOtherTot + 3) : 0,
      bgOtherTot > 0 ? bgOtherSp / (bgOtherTot + 4) : 0,
      neverSp && (prevSp > 0 || nearOtherSp > 0) ? 1 : 0,
      neverSp * Math.log1p(bgOtherSp),
      sharkBat ? Math.log1p(shBat) : 0,
      sharkBat && sharkFresh && shBat === 0 ? 1 : 0,
      sqTotal >= 8 ? (sqCnt + 0.25) / (sqTotal + 4) : 0,
      sqTotal >= 8 ? (sqNatCnt + 0.5) / (sqTotal + 4) : 0,
      llIdx >= 0 ? 1 / (1 + llIdx) : 0,
      // Group C: Wall-clock recency, preset/nation, Markov transition, switch-rate, co-play, hot-hand (66..80)
      sp > 0 && isLast === 0 && vEnd !== undefined ? Math.log1p(Math.max(0, now - vEnd) / 3600) : 0,
      vNat !== '?' && lastNation !== '?' && vNat !== lastNation && lastByNation.get(vNat) === vehicle ? 1 : 0,
      vNat !== '?' ? sp / ((nationSpawns.get(vNat) ?? 0) + 1) : 0,
      transTot >= 2 ? ((transFromLast.get(vehicle) ?? 0) + 0.2) / (transTot + 1) : 0,
      isLast * switchRate,
      isLast * logBattles,
      isLast * isFirstBattle,
      inLL * afterBreak,
      sameCls * afterBreak,
      groupLastVeh !== null && groupLastVeh !== last.vehicle && vehicle === groupLastVeh ? 1 : 0,
      groupTot >= 2 ? (groupSpawns.get(vehicle) ?? 0) / groupTot : 0,
      isLast * playerInAnchor,
      isLast * lastHotHand,
      isLast * lastAirKill,
      0,
      // Group D: Teammate crowding & vacant anchor role context (81..90)
      hasTmAir ? isAir * (tmAir - 2.5) : 0,
      hasTmAir ? isAir * Math.max(0, tmAir - 3.0) : 0,
      hasTmAA ? isAA * (tmAA - 1.0) : 0,
      isAir * isSub * (vacantAir > 0 ? 1 : 0),
      isAir * isSub * (vacantAir === 0 ? 1 : 0),
      isAA * isSub * (vacantAA > 0 ? 1 : 0),
      isAA * isSub * (vacantAA === 0 ? 1 : 0),
      isAir * anchorLost * (anchorTeamAir >= 3 ? 1 : 0),
      isAir * anchorLost * (anchorTeamAir === 0 ? 1 : 0),
      hasAnchorShared ? isLast * (1 - anchorSharedFrac) : 0,
    ]
  })
  const unseenRow = new Array<number>(VEHICLE_FEATURES.length).fill(0)
  unseenRow[40] = 1
  unseenRow[41] = Math.log(n)
  unseenRow[42] = afterBreak
  unseenRow[43] = Math.log1p(sorted.length)
  unseenRow[44] = switchRate
  unseenRow[45] = Math.log1p(lastLineupSize)
  unseenRow[46] = lastLost
  unseenRow[47] = lastDiedNoKills
  unseenRow[80] = isFirstBattle
  return { vehicles: sorted, rows, unseenRow, afterBreak: afterBreak === 1 }
}

export interface VehicleChance {
  vehicleId: string
  chance: number
}

/** Softmax over the candidates and the unseen option; vehicles by chance, highest first. */
export function vehicleChances(
  features: VehicleChoiceFeatures,
  weights: WarmVehicleWeights = VEHICLE_REGIME_WEIGHTS,
  neural?: SetMlpWeights | null,
): { vehicles: VehicleChance[]; unseen: number } {
  const linear = Array.isArray(weights)
    ? weights
    : (features.afterBreak ? (weights as Readonly<Record<'session' | 'break', readonly number[]>>).break : (weights as Readonly<Record<'session' | 'break', readonly number[]>>).session)
  const allRows = [...features.rows, features.unseenRow]
  const scores = evalSetMlpScores(allRows, linear, neural, features.afterBreak ? 'secondary' : 'primary')
  let max = -Infinity
  for (let i = 0; i < scores.length; i += 1) if (scores[i]! > max) max = scores[i]!
  let total = 0
  const exps = new Float64Array(scores.length)
  for (let i = 0; i < scores.length; i += 1) {
    const e = Math.exp(scores[i]! - max)
    exps[i] = e
    total += e
  }
  const unseenIdx = features.rows.length
  return {
    vehicles: features.vehicles
      .map((vehicleId, index) => ({ vehicleId, chance: exps[index]! / total }))
      .sort((a, b) => b.chance - a.chance || a.vehicleId.localeCompare(b.vehicleId)),
    unseen: exps[unseenIdx]! / total,
  }
}

/**
 * A player beyond the current cap: their stored squadron spawns at any cap and
 * StatShark's per-vehicle battles (playerBackground). It names the vehicle a
 * player takes when their battles at this cap do not (newVehicleChances).
 */
export interface PlayerBackground {
  /** Spawns per nation (research tree) and per class, any cap. */
  nations: ReadonlyMap<string, number>
  classes: ReadonlyMap<string, number>
  spawns: number
  /** First spawns and lineup appearances by vehicle, across caps. */
  vehicleSpawns: ReadonlyMap<string, number>
  vehicleLineups: ReadonlyMap<string, number>
  /** Time-decayed (30-day half-life) spawns and lineup appearances per vehicle (optional). */
  recencySpawns?: ReadonlyMap<string, number> | undefined
  recencyLineups?: ReadonlyMap<string, number> | undefined
  /** Spawns per vehicle in nearby BR caps (within 1.5 BR of current cap, optional). */
  nearbySpawns?: ReadonlyMap<string, number> | undefined
  /** StatShark battles per vehicle (squadron battles are not in them); null — no snapshot. */
  battles: ReadonlyMap<string, number> | null
  /** StatShark Realistic-battle counts per vehicle (optional; subset of `battles`). */
  rbBattles?: ReadonlyMap<string, number> | null | undefined
  /** The snapshot is under STATSHARK_FRESH_SEC old: a vehicle missing from it counts as never played. */
  battlesFresh: boolean
}

export interface PlayerBackgroundRow {
  vehicle: string | null
  lineup: readonly string[]
  /** Optional battle start time (Unix seconds) for recency decay. */
  startTime?: number | undefined
  /** Optional BR cap of the battle (for nearby-cap similarity). */
  cap?: number | null | undefined
}

export interface NewVehicleContext {
  maxBr?: number | null | undefined
  brOf?: ((vehicleId: string) => number | null) | undefined
  /** The player's last spawned vehicle at the current cap (null/undefined for cold players). */
  lastVehicle?: string | null | undefined
  /** Enemy squadron's own spawns per vehicle at the current cap. */
  sqCapSpawns?: CapSpawns | undefined
  /** Sum of teammates' Stage-1 expected aircraft + helicopter probability. */
  teammateAir?: number | undefined
  /** Sum of teammates' Stage-1 expected SPAA probability. */
  teammateAA?: number | undefined
  /** Whether this player is a substitute relative to a fresh 4..7-shared anchor battle. */
  isSub?: boolean | undefined
  /** Vacant air slots left by missing anchor teammates. */
  vacantAir?: number | undefined
  /** Vacant SPAA slots left by missing anchor teammates. */
  vacantAA?: number | undefined
  /** Current opponent squadron's average air spawns per battle (null/undefined — unknown). */
  opponentAir?: number | null | undefined
}

/** Spawns per vehicle at the current cap so far, every squadron's: the BR's popularity. */
export type CapSpawns = ReadonlyMap<string, number>

/** Blend prior matching-BR stage spawns when a fresh stage has fewer than this many spawns. */
export const PRIOR_CAP_BLEND_THRESHOLD = 10_000
const PRIOR_CAP_BLEND_MASS = 1_200

/**
 * Blends prior matching-BR stage spawns into early-stage `capSpawns` (first hours
 * after a BR switch) so cold-start shortlists stay populated without perturbing
 * mature stages (>= PRIOR_CAP_BLEND_THRESHOLD spawns).
 */
export function blendPriorCapSpawns(
  currentCapSpawns: CapSpawns,
  priorCapSpawns: CapSpawns | undefined,
  maxBr: number | null,
  brOf?: (vehicleId: string) => number | null,
): CapSpawns {
  currentCapSpawns = eligibleCapSpawns(currentCapSpawns, maxBr, brOf)
  if (!priorCapSpawns || priorCapSpawns.size === 0) return currentCapSpawns
  let currentTotal = 0
  for (const count of currentCapSpawns.values()) currentTotal += count
  if (currentTotal >= PRIOR_CAP_BLEND_THRESHOLD) return currentCapSpawns
  let priorTotal = 0
  for (const [id, count] of priorCapSpawns) {
    if (!(count > 0)) continue
    if (!eligibleVehicleBr(brOf?.(id), maxBr)) continue
    priorTotal += count
  }
  if (!(priorTotal > 0)) return currentCapSpawns
  const virtualMass = PRIOR_CAP_BLEND_MASS * (1 - currentTotal / PRIOR_CAP_BLEND_THRESHOLD)
  const scale = virtualMass / priorTotal
  const merged = new Map<string, number>(currentCapSpawns)
  for (const [id, count] of priorCapSpawns) {
    if (!(count > 0)) continue
    if (!eligibleVehicleBr(brOf?.(id), maxBr)) continue
    merged.set(id, (merged.get(id) ?? 0) + count * scale)
  }
  return merged
}

function eligibleVehicleBr(br: number | null | undefined, cap: number | null): boolean {
  return br == null || cap === null || br <= cap + 0.05
}

function eligibleCapSpawns(spawns: CapSpawns, cap: number | null, brOf?: (id: string) => number | null): CapSpawns {
  if (cap === null || !brOf) return spawns
  let current: Map<string, number> | undefined
  for (const id of spawns.keys()) {
    if (!eligibleVehicleBr(brOf(id), cap)) (current ??= new Map(spawns)).delete(id)
  }
  return current ?? spawns
}

export interface PreviousCapUsage {
  battles: number
  spawns: ReadonlyMap<string, number>
  classes: ReadonlyMap<VehicleClass, number>
  lineups: ReadonlyMap<string, number>
}

/** The player's first spawns and lineup choices in earlier stages with the same BR cap. */
export function previousCapUsage(
  rows: Iterable<{ vehicle: string | null; lineup: readonly string[] }>,
  classOf: (vehicleId: string) => VehicleClass,
): PreviousCapUsage {
  let battles = 0
  const spawns = new Map<string, number>()
  const classes = new Map<VehicleClass, number>()
  const lineups = new Map<string, number>()
  for (const { vehicle, lineup } of rows) {
    if (vehicle === null) continue
    battles += 1
    spawns.set(vehicle, (spawns.get(vehicle) ?? 0) + 1)
    const cls = classOf(vehicle)
    classes.set(cls, (classes.get(cls) ?? 0) + 1)
    for (const id of new Set(lineup)) lineups.set(id, (lineups.get(id) ?? 0) + 1)
  }
  return { battles, spawns, classes, lineups }
}

/** Feature order of NEW_VEHICLE_WEIGHTS (indices 0..25 preserve v6 order). */
export const NEW_VEHICLE_FEATURES = [
  'logShare', 'nationShare', 'classShare', 'seenBefore', 'logBattles', 'notPlayed', 'other',
  'previousCapSpawnShare', 'previousCapClassShare', 'previousCapLineupShare',
  'logReplaySpawns', 'logReplayLineups', 'replaySpawnShareAmongCandidates',
  'replayLineupShareAmongCandidates', 'recencySpawnShare', 'recencyLineupShare', 'nearbyCapSpawnShare',
  'eligibleNationShare', 'eligibleClassShare', 'hasEligibleNation',
  'brGap', 'isExactCapBr', 'warmSameNation', 'warmSameClass', 'sharkRbLogBattles', 'otherColdPlayer',
  // Squadron cap meta (26..31)
  'sqVehShare', 'sqVehLogCount', 'sqNationShare', 'sqClassShare', 'sqVehSeen', 'sqVehExcessVsCap',
  // Teammate crowding, vacant anchor role & opponent air (32..41)
  'airTeammateAir', 'airTeammateCapCrowd', 'aaTeammateAA',
  'airSubVacantAir', 'airSubNoVacantAir', 'aaSubVacantAA', 'aaSubNoVacantAA',
  'aaOppAir', 'airOppAir', 'groundOppAir',
] as const

export type NewVehicleWeights = readonly number[] | Readonly<Record<'cold' | 'warm', readonly number[]>>

/** Split conditional logit weights for cold players vs warm players spawning an unseen vehicle (loaded from `src/scout/scout-weights.json`). */
export const NEW_VEHICLE_REGIME_WEIGHTS: Readonly<Record<'cold' | 'warm', readonly number[]>> = SEED_SCOUT_WEIGHTS.knownTeam.newVehicle
export const NEW_VEHICLE_WEIGHTS: readonly number[] = NEW_VEHICLE_REGIME_WEIGHTS.cold
/** Candidates: the cap's most spawned vehicles (the top 150 held 96–97% of the spawns at 10.0 and 9.0). */
export const NEW_VEHICLE_CANDIDATES = 150
/** A few favourites may enter outside the global shortlist once seen on the current cap. */
const PREVIOUS_CAP_CANDIDATES = 8
/** Shrink prior-stage shares when the player had only a few battles. */
const PREVIOUS_CAP_PRIOR_BATTLES = 4
const REPLAY_USAGE_PRIOR_SPAWNS = 4
const BACKGROUND_RECENCY_HALF_LIFE_SEC = 30 * 86_400
/**
 * A StatShark snapshot older than this still gives battle counts (they only
 * grow), but a vehicle missing from it may have been bought or played since:
 * `notPlayed` (×0.02) then does not apply. 19 of the 84 snapshots were over
 * 2 days old on 2026-10-09, the oldest 10 days.
 */
export const STATSHARK_FRESH_SEC = 2 * 86_400

export interface NewVehicleFeatures {
  vehicles: string[]
  /** One row per vehicle, NEW_VEHICLE_FEATURES order; the "other" option's row last. */
  rows: number[][]
  /** True when the player has no seen vehicles at this cap (`exclude.size === 0`). */
  isCold: boolean
}

/** A background from the player's stored rows (any cap; the caller keeps those known at query time) and StatShark's battles (`fresh`: STATSHARK_FRESH_SEC). */
export function playerBackground(
  rows: Iterable<PlayerBackgroundRow>,
  info: (vehicleId: string) => { nation: string; cls: VehicleClass },
  battles: ReadonlyMap<string, number> | null = null,
  fresh = battles !== null,
  options: { now?: number; targetCap?: number | null; rbBattles?: ReadonlyMap<string, number> | null } = {},
): PlayerBackground {
  const nations = new Map<string, number>()
  const classes = new Map<string, number>()
  const vehicleSpawns = new Map<string, number>()
  const vehicleLineups = new Map<string, number>()
  const recencySpawns = options.now !== undefined ? new Map<string, number>() : undefined
  const recencyLineups = options.now !== undefined ? new Map<string, number>() : undefined
  const nearbySpawns = options.targetCap !== undefined && options.targetCap !== null ? new Map<string, number>() : undefined
  let spawns = 0
  for (const row of rows) {
    const recWeight = options.now !== undefined && row.startTime !== undefined
      ? 0.5 ** (Math.max(0, options.now - row.startTime) / BACKGROUND_RECENCY_HALF_LIFE_SEC)
      : 0
    for (const vehicle of new Set(row.lineup)) {
      vehicleLineups.set(vehicle, (vehicleLineups.get(vehicle) ?? 0) + 1)
      if (recencyLineups && recWeight > 0) recencyLineups.set(vehicle, (recencyLineups.get(vehicle) ?? 0) + recWeight)
    }
    if (!row.vehicle) continue
    vehicleSpawns.set(row.vehicle, (vehicleSpawns.get(row.vehicle) ?? 0) + 1)
    if (recencySpawns && recWeight > 0) recencySpawns.set(row.vehicle, (recencySpawns.get(row.vehicle) ?? 0) + recWeight)
    if (nearbySpawns && row.cap !== undefined && row.cap !== null && Math.abs(row.cap - options.targetCap!) <= 1.5) {
      nearbySpawns.set(row.vehicle, (nearbySpawns.get(row.vehicle) ?? 0) + 1)
    }
    const { nation, cls } = info(row.vehicle)
    nations.set(nation, (nations.get(nation) ?? 0) + 1)
    classes.set(cls, (classes.get(cls) ?? 0) + 1)
    spawns += 1
  }
  return {
    nations,
    classes,
    spawns,
    vehicleSpawns,
    vehicleLineups,
    recencySpawns,
    recencyLineups,
    nearbySpawns,
    battles,
    rbBattles: options.rbBattles ?? null,
    battlesFresh: battles !== null && fresh,
  }
}

/** The cap's popular vehicles as a player's "new vehicle" options (`exclude`: theirs at this cap). */
export function newVehicleFeatures(
  capSpawns: CapSpawns,
  background: PlayerBackground | null,
  exclude: ReadonlySet<string>,
  info: (vehicleId: string) => { nation: string; cls: VehicleClass; br?: number | null | undefined },
  previousCap?: PreviousCapUsage,
  context?: NewVehicleContext,
): NewVehicleFeatures {
  const maxBr = context?.maxBr ?? null
  const brOf = (id: string): number | null => context?.brOf ? context.brOf(id) : info(id).br ?? null
  capSpawns = eligibleCapSpawns(capSpawns, maxBr, brOf)
  let total = 0
  for (const count of capSpawns.values()) total += count
  const ranked = [...capSpawns].filter(([id]) => !exclude.has(id)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, NEW_VEHICLE_CANDIDATES)
  if (previousCap) {
    const listed = new Set(ranked.map(([id]) => id))
    const favourites = [...previousCap.spawns]
      .filter(([id]) => capSpawns.has(id) && !exclude.has(id) && !listed.has(id))
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, PREVIOUS_CAP_CANDIDATES)
    for (const [id] of favourites) ranked.push([id, capSpawns.get(id)!])
  }
  const spawns = background?.spawns ?? 0
  const battles = background?.battles ?? null
  const rbBattles = background?.rbBattles ?? null
  const previousTotal = (previousCap?.battles ?? 0) + PREVIOUS_CAP_PRIOR_BATTLES
  let eligibleSpawns = 0
  let eligibleLineups = 0
  let eligibleRecSpawns = 0
  let eligibleRecLineups = 0
  let eligibleNearby = 0
  if (background) {
    for (const [id] of ranked) {
      eligibleSpawns += background.vehicleSpawns.get(id) ?? 0
      eligibleLineups += background.vehicleLineups.get(id) ?? 0
      eligibleRecSpawns += background.recencySpawns?.get(id) ?? 0
      eligibleRecLineups += background.recencyLineups?.get(id) ?? 0
      eligibleNearby += background.nearbySpawns?.get(id) ?? 0
    }
  }
  // BR-eligible player history: spawns in vehicles close to or above (maxBr - 2.0) tell which trees the player has unlocked at this tier.
  let eligTotal = 0
  const eligNations = new Map<string, number>()
  const eligClasses = new Map<string, number>()
  if (background && maxBr !== null) {
    const minBr = maxBr - 2.0
    for (const [vid, count] of background.vehicleSpawns) {
      const br = brOf(vid)
      if (br === null || br < minBr) continue
      const meta = info(vid)
      eligNations.set(meta.nation, (eligNations.get(meta.nation) ?? 0) + count)
      eligClasses.set(meta.cls, (eligClasses.get(meta.cls) ?? 0) + count)
      eligTotal += count
    }
  }
  const sqCapSpawns = context?.sqCapSpawns
  let sqTotal = 0
  const sqNations = new Map<string, number>()
  const sqClasses = new Map<string, number>()
  if (sqCapSpawns) {
    for (const [vid, cnt] of sqCapSpawns) {
      sqTotal += cnt
      const meta = info(vid)
      sqNations.set(meta.nation, (sqNations.get(meta.nation) ?? 0) + cnt)
      sqClasses.set(meta.cls, (sqClasses.get(meta.cls) ?? 0) + cnt)
    }
  }
  const hasTmAir = context?.teammateAir !== undefined
  const tmAir = context?.teammateAir ?? 0
  const hasTmAA = context?.teammateAA !== undefined
  const tmAA = context?.teammateAA ?? 0
  const isSub = context?.isSub ? 1 : 0
  const vacantAir = context?.vacantAir ?? 0
  const vacantAA = context?.vacantAA ?? 0
  const oppAirEx = context?.opponentAir !== undefined && context.opponentAir !== null ? context.opponentAir - OPPONENT_AIR_MEAN : 0

  const isWarm = exclude.size > 0
  const lastMeta = isWarm && context?.lastVehicle ? info(context.lastVehicle) : null
  const rows = ranked.map(([id, count]) => {
    const { nation, cls } = info(id)
    const played = battles?.get(id) ?? 0
    const rbPlayed = rbBattles?.get(id) ?? 0
    const replaySpawns = background?.vehicleSpawns.get(id) ?? 0
    const replayLineups = background?.vehicleLineups.get(id) ?? 0
    const recSp = background?.recencySpawns?.get(id) ?? 0
    const recLu = background?.recencyLineups?.get(id) ?? 0
    const nearSp = background?.nearbySpawns?.get(id) ?? 0
    const nationShare = spawns > 0 ? (background!.nations.get(nation) ?? 0) / spawns : 0
    const classShare = spawns > 0 ? (background!.classes.get(cls) ?? 0) / spawns : 0
    const eligNationCount = eligNations.get(nation) ?? 0
    const eligNationShare = eligTotal > 0 ? eligNationCount / (eligTotal + 4) : 0
    const eligClassShare = eligTotal > 0 ? (eligClasses.get(cls) ?? 0) / (eligTotal + 4) : 0
    const br = maxBr !== null ? brOf(id) : null
    const brGap = maxBr !== null && br !== null ? Math.max(0, maxBr - br) : 0
    const isExactCapBr = maxBr !== null && br !== null && Math.abs(maxBr - br) <= 0.4 ? 1 : 0
    const replaySpawnShare = replaySpawns / (eligibleSpawns + REPLAY_USAGE_PRIOR_SPAWNS)
    const replayLineupShare = replayLineups / (eligibleLineups + REPLAY_USAGE_PRIOR_SPAWNS)
    const recencySpawnDelta = background?.recencySpawns
      ? recSp / (eligibleRecSpawns + 2) - replaySpawnShare
      : 0
    const recencyLineupDelta = background?.recencyLineups
      ? recLu / (eligibleRecLineups + 2) - replayLineupShare
      : 0
    const isAir = cls === 'F' || cls === 'H' ? 1 : 0
    const isAA = cls === 'AA' ? 1 : 0
    const isGround = cls === 'T' || cls === 'L' ? 1 : 0
    const sqCnt = sqCapSpawns?.get(id) ?? 0
    const sqSh = sqTotal >= 8 ? sqCnt / (sqTotal + 6) : 0
    const globSh = total > 0 ? count / total : 0
    return [
      Math.log(count / total),
      nationShare,
      classShare,
      replaySpawns > 0 || replayLineups > 0 ? 1 : 0,
      battles ? Math.log1p(played) : 0,
      battles && background!.battlesFresh && played === 0 ? 1 : 0,
      0,
      (previousCap?.spawns.get(id) ?? 0) / previousTotal,
      (previousCap?.classes.get(cls) ?? 0) / previousTotal,
      (previousCap?.lineups.get(id) ?? 0) / previousTotal,
      Math.log1p(replaySpawns),
      Math.log1p(replayLineups),
      replaySpawnShare,
      replayLineupShare,
      recencySpawnDelta,
      recencyLineupDelta,
      nearSp / (eligibleNearby + 2),
      eligNationShare,
      eligClassShare,
      eligNationCount > 0 ? 1 : 0,
      brGap,
      isExactCapBr,
      lastMeta && lastMeta.nation !== '?' && nation === lastMeta.nation ? 1 : 0,
      lastMeta && lastMeta.cls !== '?' && cls === lastMeta.cls ? 1 : 0,
      rbBattles ? Math.log1p(rbPlayed) : 0,
      0,
      // Squadron cap meta (26..31)
      sqSh,
      sqTotal >= 8 ? Math.log1p(sqCnt) : 0,
      sqTotal >= 8 ? (sqNations.get(nation) ?? 0) / (sqTotal + 6) : 0,
      sqTotal >= 8 ? (sqClasses.get(cls) ?? 0) / (sqTotal + 6) : 0,
      sqTotal >= 8 && sqCnt > 0 ? 1 : 0,
      sqTotal >= 8 ? sqSh - globSh : 0,
      // Teammate crowding, vacant anchor role & opponent air (32..41)
      hasTmAir ? isAir * (tmAir - 2.5) : 0,
      hasTmAir ? isAir * Math.max(0, tmAir - 3.0) : 0,
      hasTmAA ? isAA * (tmAA - 1.0) : 0,
      isAir * isSub * (vacantAir > 0 ? 1 : 0),
      isAir * isSub * (vacantAir === 0 ? 1 : 0),
      isAA * isSub * (vacantAA > 0 ? 1 : 0),
      isAA * isSub * (vacantAA === 0 ? 1 : 0),
      isAA * oppAirEx,
      isAir * oppAirEx,
      isGround * oppAirEx,
    ]
  })
  const otherRow = new Array<number>(NEW_VEHICLE_FEATURES.length).fill(0)
  otherRow[6] = 1
  otherRow[25] = isWarm ? 0 : 1
  rows.push(otherRow)
  return { vehicles: ranked.map(([id]) => id), rows, isCold: !isWarm }
}

/** Softmax over the candidates and "other": chances of a new vehicle, given one is taken. */
export function newVehicleChances(
  features: NewVehicleFeatures,
  weights: NewVehicleWeights = NEW_VEHICLE_REGIME_WEIGHTS,
  neural?: SetMlpWeights | null,
): { vehicles: VehicleChance[]; other: number } {
  const linear = Array.isArray(weights)
    ? weights
    : (features.isCold ? (weights as Readonly<Record<'cold' | 'warm', readonly number[]>>).cold : (weights as Readonly<Record<'cold' | 'warm', readonly number[]>>).warm)
  const scores = evalSetMlpScores(
    features.rows,
    linear,
    features.rows.length >= 10 ? neural : null,
    features.isCold ? 'primary' : 'secondary',
  )
  let max = -Infinity
  for (let i = 0; i < scores.length; i += 1) if (scores[i]! > max) max = scores[i]!
  let total = 0
  const exps = new Float64Array(scores.length)
  for (let i = 0; i < scores.length; i += 1) {
    const e = Math.exp(scores[i]! - max)
    exps[i] = e
    total += e
  }
  return {
    vehicles: features.vehicles
      .map((vehicleId, index) => ({ vehicleId, chance: exps[index]! / total }))
      .sort((a, b) => b.chance - a.chance || a.vehicleId.localeCompare(b.vehicleId)),
    other: exps[exps.length - 1]! / total,
  }
}

export function rosterChance(candidate: RosterCandidate, regime: 'session' | 'break'): number {
  return sigmoid(dot(ROSTER_WEIGHTS[regime], candidate.features))
}

export interface ScoutGroupBattle {
  sessionId: string
  endTime: number
  userIds: Set<string>
}

/**
 * Groups of the squadron's latest session: a battle joins the group whose
 * newest battle shares GROUP_MIN_SHARED players with it. Newest group first;
 * a group is active while its newest battle ended under SESSION_GAP_SEC ago.
 */
export function sessionGroups(history: readonly ScoutBattle[], now: number): ScoutGroupBattle[][] {
  if (history.length === 0) return []
  const chain = sessionChain(history, history.length - 1)
  const groups: ScoutGroupBattle[][] = []
  for (const battle of chain) {
    const entry = { sessionId: battle.sessionId, endTime: battle.endTime, userIds: new Set(battle.players.map((p) => p.userId)) }
    const group = groups.find((members) => {
      let shared = 0
      for (const id of members[0]!.userIds) if (entry.userIds.has(id)) shared += 1
      return shared >= GROUP_MIN_SHARED
    })
    if (group) group.push(entry)
    else groups.push([entry])
  }
  return groups.filter((group) => now - group[0]!.endTime <= SESSION_GAP_SEC)
}

export interface ScoutPlayerPrediction {
  userId: string
  nick: string
  playChance: number
  /** Battles at the current cap the vehicle chances come from. */
  battlesAtCap: number
  vehicles: VehicleChance[]
  /** The exact vehicle confirmed by a live observation. */
  observedVehicle?: string
  /** A vehicle never seen from this player at the current cap (1 without history). */
  unseenChance: number
  /** The likeliest of those, the cap's popular vehicles (a part of unseenChance, highest first); empty — not guessed. */
  newVehicles: VehicleChance[]
  /** The last lineup at the current cap. */
  lineup: readonly string[]
}

export interface ScoutPlayerWithClassChances extends ScoutPlayerPrediction {
  /** Spawn chances by class, including guesses beyond the report's vehicle shortlist. */
  classChances: Record<ScoutClass, number>
}

export interface ScoutSetup {
  /** Expected number of players spawning each class. */
  expected: Record<ScoutClass, number>
  /** Most likely class counts of the eight spawns, most likely first; raw — the independent product. */
  compositions: { counts: Record<ScoutClass, number>; chance: number; raw: number }[]
  /** At least one aircraft or helicopter. */
  airChance: number
  rawAirChance: number
}

export interface ScoutGroupPrediction {
  regime: 'session' | 'break'
  /** The battle the prediction is anchored on: the squadron's (or the hinted player's group's) latest. */
  anchor: { sessionId: string; endTime: number }
  players: ScoutPlayerWithClassChances[]
  setup: ScoutSetup
}

export interface ScoutSquadronTeamStats {
  /** Fraction of recent full battles at this cap where this squadron spawned 0 air. */
  air0Rate: number
  /** Fraction of recent full battles at this cap where this squadron spawned 4 air. */
  air4Rate: number
  /** Mean air spawns per full battle at this cap (null — fewer than 3 full battles). */
  airMean: number | null
  /** True when the squadron lost its last two consecutive battles ending at the anchor. */
  lossStreak2: boolean
  /** True when the squadron is top-20 on the leaderboard. */
  isTop20: boolean
}

export interface ScoutPredictionInput {
  battles: readonly ScoutBattle[]
  now: number
  stages: readonly ScoutStage[]
  classOf: (vehicleId: string) => VehicleClass
  /** Optional research-tree nation lookup for warm vehicle choice features. */
  nationOf?: ((vehicleId: string) => string) | undefined
  /** Optional Ground RB battle rating lookup. */
  brOf?: ((vehicleId: string) => number | null) | undefined
  battleBrOf?: ((battle: ScoutBattle) => VehicleBrOf) | undefined
  /** Optional premium/event vehicle lookup (modificationsIncluded). */
  isPremiumOf?: ((vehicleId: string) => boolean) | undefined
  /** Optional BR-cap spawn counts for cap-specific class shares, cold guesses and air baseline. */
  capSpawns?: CapSpawns | undefined
  /** Optional prior matching-BR stage spawn counts for Day-1 stage switches. */
  priorCapSpawns?: CapSpawns | undefined
  /** True when the squadron is top-20 on the leaderboard. */
  isTop20?: boolean | undefined
  /** A player seen on the enemy team: the prediction follows their group. */
  hintUserId?: string | undefined
  /** Optional overrides (backtest fitting). */
  weights?: {
    roster?: Record<'session' | 'break', readonly number[]>
    vehicle?: WarmVehicleWeights
    vehicleNeural?: SetMlpWeights | null
    newVehicle?: NewVehicleWeights
    newVehicleNeural?: SetMlpWeights | null
    teamPotential?: TeamPotentialModel | null
    teamPotential5?: TeamPotential5Model | null
    setup?: SetupCalibration
    airKnots?: ChanceKnots
  } | undefined
}

export interface ScoutPrediction {
  /** Cap of the current BR period; null — outside the season schedule (vehicle history: last 7 days). */
  maxBr: number | null
  /** The squadron's known battles at the current cap (or in the last 7 days outside the schedule). */
  battlesAtCap: number
  lastBattleEnd: number | null
  primary: ScoutGroupPrediction | null
  /** Another group playing at the same time (newest battle under SESSION_GAP_SEC ago). */
  otherGroups: { anchor: { sessionId: string; endTime: number }; nicks: string[] }[]
  /** The hint matched no player of the squadron's known battles. */
  hintUnknown: boolean
}

/** Per-player vehicle history at the current cap, from battles ordered by end time. */
export function vehicleHistories(known: readonly ScoutBattle[], stage: ScoutStage | null, now: number,
  battleBrOf?: (battle: ScoutBattle) => VehicleBrOf): Map<string, PlayerVehicleHistory[]> {
  const from = stage ? periodBounds(stage).from : now - 7 * 86_400
  const byPlayer = new Map<string, PlayerVehicleHistory[]>()
  for (const battle of known) {
    if (battle.startTime < from) continue
    const brOf = battleBrOf?.(battle)
    for (const player of battle.players) {
      if (!player.vehicle) continue
      const list = byPlayer.get(player.userId)
      const entry: PlayerVehicleHistory = {
        sessionId: battle.sessionId,
        endTime: battle.endTime,
        startTime: battle.startTime,
        vehicle: player.vehicle,
        groundRbBr: brOf?.(player.vehicle),
        lineup: player.lineup,
        won: battle.won,
        diedNoKills: player.diedNoKills,
        hotHand: player.hotHand,
        airKill: player.airKill,
        oppAir: battle.oppAir,
        oppCore: battle.oppCore,
      }
      if (list) list.push(entry)
      else byPlayer.set(player.userId, [entry])
    }
  }
  return byPlayer
}

/** Class shares of the current BR cap from capSpawns, shrunk to DEFAULT_CLASS_SHARES when sparse. */
export function capClassShares(
  capSpawns: CapSpawns | undefined,
  classOf: (id: string) => VehicleClass,
): Record<ScoutClass, number> {
  if (!capSpawns || capSpawns.size === 0) return { ...DEFAULT_CLASS_SHARES }
  const counts: Record<ScoutClass, number> = { F: 0, H: 0, T: 0, L: 0, AA: 0 }
  let total = 0
  for (const [vehicleId, count] of capSpawns) {
    if (!(count > 0)) continue
    const cls = classOf(vehicleId)
    if (cls === '?') continue
    counts[cls] += count
    total += count
  }
  if (total === 0) return { ...DEFAULT_CLASS_SHARES }
  const prior = 48
  const shares: Record<ScoutClass, number> = { F: 0, H: 0, T: 0, L: 0, AA: 0 }
  for (const cls of SCOUT_CLASSES) shares[cls] = (counts[cls] + prior * DEFAULT_CLASS_SHARES[cls]) / (total + prior)
  return shares
}

function classShares(
  known: readonly ScoutBattle[],
  stageFrom: number,
  classOf: (id: string) => VehicleClass,
  baseShares: Readonly<Record<ScoutClass, number>> = DEFAULT_CLASS_SHARES,
): Record<ScoutClass, number> {
  const counts: Record<ScoutClass, number> = { F: 0, H: 0, T: 0, L: 0, AA: 0 }
  let total = 0
  for (const battle of known) {
    if (battle.startTime < stageFrom) continue
    for (const player of battle.players) {
      if (!player.vehicle) continue
      const cls = classOf(player.vehicle)
      if (cls === '?') continue
      counts[cls] += 1
      total += 1
    }
  }
  // Fewer than three teams' spawns: the cap's shares, blended in proportionally.
  const prior = 24
  const shares = { ...counts }
  for (const cls of SCOUT_CLASSES) shares[cls] = (counts[cls] + prior * baseShares[cls]) / (total + prior)
  return shares
}

/**
 * Joint team (N_air, N_AA) factor graph: War Thunder squadron battles cap air at 4
 * and strongly coordinate (0 vs 4 air, SPAA vs air). State space is (a, d) where
 * a = min(5, F+H) and d = min(5, AA): 6 × 6 = 36 states, fast exact forward-backward
 * I-projection over players of a full team.
 */
export const TEAM_STATE_MAX = 5
export const TEAM_STATE_COUNT = (TEAM_STATE_MAX + 1) * (TEAM_STATE_MAX + 1)

export const TEAM_POTENTIAL_FEATURES = [
  'air1', 'air2', 'air3', 'air4', 'air5plus',
  'aa1', 'aa2', 'aa3', 'aa4', 'aa5plus',
  'airXaa',
  'airCapAir', 'hasAirCapAir', 'air4CapAir',
  'airLastAir', 'hasAirLastHadAir', 'air4LastAir4', 'air0LastAir0',
  'sameAirAsLast', 'nearAirAsLast',
  'aaLastAA', 'sameAaAsLast',
  'aaOppAir', 'airOppAir', 'hasAirOppAir',
  'hasAirLastGap', 'airSqAir', 'hasAirSqAir',
] as const

export interface TeamPotentialModel {
  /** Tempering exponent on the independent product P_0(a, d)^tau (captures correlated team switches). */
  tau: number
  /** Linear potential weights in TEAM_POTENTIAL_FEATURES order. */
  weights: readonly number[]
}

export interface TeamPotentialContext {
  /** Expected aircraft per 8-player team at this BR cap so far (defaults to 2.0). */
  capAirMean: number
  /** Whether a recent group battle is available as an anchor. */
  hasLastTeam: boolean
  /** Aircraft + helicopters spawned by the anchor team. */
  lastTeamAir: number
  /** SPAA spawned by the anchor team. */
  lastTeamAA: number
  /** Seconds since the anchor team's battle ended. */
  lastGapSec: number
  /** Opponent squadron's average air per battle (null — unknown). */
  opponentAir: number | null
  /** Team's own recent average air per battle at this cap (null — fewer than 3 full battles). */
  sqAir: number | null
}

/** Fitted by `npm run scout:backtest -- <copy.db> --known-team --fit-all` through 2026-11-29 (70,979 teams noFlags, 141,951 samples flags). */
export const TEAM_POTENTIAL_MODEL: Readonly<Record<'noFlags' | 'flags', TeamPotentialModel>> = {
  noFlags: {
    tau: 0.7533,
    weights: [
      -0.634, -0.333, 0.509, 1.605, -1.918,
      1.081, 1.297, 1.251, 0.158, -0.206,
      -4.722,
      0.04, -0.233, 0.095,
      -0.301, -0.622, 0.625, 0.225,
      1.482, 0.568,
      -0.111, 0.408,
      0.198, 0.104, -0.113,
      0.081, -0.103, -0.21,
    ],
  },
  flags: {
    tau: 0.8514,
    weights: [
      -0.644, -0.348, 0.549, 1.72, -1.702,
      0.897, 1.089, 1.136, 0.256, 0.043,
      -4.266,
      -0.014, -0.229, 0.119,
      -0.308, -0.766, 0.602, 0.242,
      1.299, 0.51,
      -0.164, 0.314,
      0.197, 0.117, -0.12,
      0.098, -0.146, -0.202,
    ],
  },
}

/** Exact independent distribution over (min(5, N_air), min(5, N_AA)) for a team. */
export function teamCountDist(team: readonly { classChances: Record<ScoutClass, number> }[]): Float64Array {
  let cur = new Float64Array(TEAM_STATE_COUNT)
  let next = new Float64Array(TEAM_STATE_COUNT)
  cur[0] = 1
  const stride = TEAM_STATE_MAX + 1
  for (const member of team) {
    next.fill(0)
    const pAir = Math.max(0, member.classChances.F + member.classChances.H)
    const pAA = Math.max(0, member.classChances.AA)
    const pOther = Math.max(0, 1 - pAir - pAA)
    for (let a = 0; a <= TEAM_STATE_MAX; a += 1) {
      const a1 = a < TEAM_STATE_MAX ? a + 1 : TEAM_STATE_MAX
      for (let d = 0; d <= TEAM_STATE_MAX; d += 1) {
        const v = cur[a * stride + d]!
        if (v === 0) continue
        const d1 = d < TEAM_STATE_MAX ? d + 1 : TEAM_STATE_MAX
        next[a * stride + d]! += v * pOther
        next[a1 * stride + d]! += v * pAir
        next[a * stride + d1]! += v * pAA
      }
    }
    ;[cur, next] = [next, cur]
  }
  return cur
}

/** Feature vector for team count state (a, d) in TEAM_POTENTIAL_FEATURES order. */
export function teamPotentialFeatures(a: number, d: number, ctx: TeamPotentialContext, out = new Float64Array(TEAM_POTENTIAL_FEATURES.length)): Float64Array {
  const hasAir = a > 0 ? 1 : 0
  const capAirEx = ctx.capAirMean - 2
  const hasLast = ctx.hasLastTeam ? 1 : 0
  const oppAirEx = ctx.opponentAir !== null ? ctx.opponentAir - OPPONENT_AIR_MEAN : 0
  const sqAirEx = ctx.sqAir !== null ? ctx.sqAir - 2 : 0
  const logGap = hasLast ? Math.log1p(Math.max(0, ctx.lastGapSec) / 300) : 0
  out[0] = a === 1 ? 1 : 0
  out[1] = a === 2 ? 1 : 0
  out[2] = a === 3 ? 1 : 0
  out[3] = a === 4 ? 1 : 0
  out[4] = a >= 5 ? 1 : 0
  out[5] = d === 1 ? 1 : 0
  out[6] = d === 2 ? 1 : 0
  out[7] = d === 3 ? 1 : 0
  out[8] = d === 4 ? 1 : 0
  out[9] = d >= 5 ? 1 : 0
  out[10] = (a / 4) * (d / 4)
  out[11] = a * capAirEx
  out[12] = hasAir * capAirEx
  out[13] = (a === 4 ? 1 : 0) * capAirEx
  out[14] = hasLast * a * (ctx.lastTeamAir - 2)
  out[15] = hasLast * hasAir * (ctx.lastTeamAir > 0 ? 1 : 0)
  out[16] = hasLast * (a === 4 && ctx.lastTeamAir === 4 ? 1 : 0)
  out[17] = hasLast * (a === 0 && ctx.lastTeamAir === 0 ? 1 : 0)
  out[18] = hasLast * (a === Math.min(TEAM_STATE_MAX, ctx.lastTeamAir) ? 1 : 0)
  out[19] = hasLast * (Math.abs(a - Math.min(TEAM_STATE_MAX, ctx.lastTeamAir)) === 1 ? 1 : 0)
  out[20] = hasLast * d * (ctx.lastTeamAA - 1.5)
  out[21] = hasLast * (d === Math.min(TEAM_STATE_MAX, ctx.lastTeamAA) ? 1 : 0)
  out[22] = d * oppAirEx
  out[23] = a * oppAirEx
  out[24] = hasAir * oppAirEx
  out[25] = hasLast * hasAir * (ctx.lastTeamAir > 0 ? 1 : -1) * logGap
  out[26] = a * sqAirEx
  out[27] = hasAir * sqAirEx
  return out
}

/** Tempered joint target distribution P_target(a, d) ∝ P_0(a, d)^tau * exp(Φ(a, d; ctx)). */
export function teamTargetDist(baseDist: Float64Array, ctx: TeamPotentialContext, model: TeamPotentialModel): Float64Array {
  const stride = TEAM_STATE_MAX + 1
  const logP = new Float64Array(TEAM_STATE_COUNT)
  const feat = new Float64Array(TEAM_POTENTIAL_FEATURES.length)
  let maxLog = -Infinity
  for (let a = 0; a <= TEAM_STATE_MAX; a += 1) {
    for (let d = 0; d <= TEAM_STATE_MAX; d += 1) {
      const s = a * stride + d
      const p0 = baseDist[s]!
      if (!(p0 > 1e-15)) {
        logP[s] = -Infinity
        continue
      }
      teamPotentialFeatures(a, d, ctx, feat)
      let phi = 0
      for (let i = 0; i < feat.length; i += 1) phi += (model.weights[i] ?? 0) * feat[i]!
      const lp = model.tau * Math.log(p0) + phi
      logP[s] = lp
      if (lp > maxLog) maxLog = lp
    }
  }
  const target = new Float64Array(TEAM_STATE_COUNT)
  if (!Number.isFinite(maxLog)) return new Float64Array(baseDist)
  let sum = 0
  for (let s = 0; s < TEAM_STATE_COUNT; s += 1) {
    if (Number.isFinite(logP[s])) {
      const v = Math.exp(logP[s]! - maxLog)
      target[s] = v
      sum += v
    }
  }
  if (!(sum > 0)) return new Float64Array(baseDist)
  for (let s = 0; s < TEAM_STATE_COUNT; s += 1) target[s]! /= sum
  return target
}

/**
 * Exact I-projection forward-backward marginal update: updates each player's
 * vehicles, newVehicles, unseenChance and classChances so that the joint
 * distribution over (N_air, N_AA) matches `targetDist` identically.
 * Returns the 36-element state multiplier ratio R(a, d) = P_target / P_0.
 */
export function applyTeamFactorGraph(
  players: ScoutPlayerPrediction[],
  team: { classChances: Record<ScoutClass, number> }[],
  baseDist: Float64Array,
  targetDist: Float64Array,
  classOf: (vehicleId: string) => VehicleClass,
  sharesOf: (playerIndex: number) => Readonly<Record<ScoutClass, number>>,
): Float64Array {
  const n = team.length
  const stride = TEAM_STATE_MAX + 1
  const ratios = new Float64Array(TEAM_STATE_COUNT)
  for (let s = 0; s < TEAM_STATE_COUNT; s += 1) {
    ratios[s] = baseDist[s]! > 1e-15 ? targetDist[s]! / baseDist[s]! : 0
  }
  const pAir = new Float64Array(n)
  const pAA = new Float64Array(n)
  const pOth = new Float64Array(n)
  for (let i = 0; i < n; i += 1) {
    const cc = team[i]!.classChances
    pAir[i] = Math.max(0, cc.F + cc.H)
    pAA[i] = Math.max(0, cc.AA)
    pOth[i] = Math.max(0, 1 - pAir[i]! - pAA[i]!)
  }
  // Forward DP: fwd[i] is distribution over (a, d) from players 0..i-1.
  const fwd: Float64Array[] = new Array(n + 1)
  fwd[0] = new Float64Array(TEAM_STATE_COUNT)
  fwd[0][0] = 1
  for (let i = 0; i < n; i += 1) {
    const prev = fwd[i]!
    const next = new Float64Array(TEAM_STATE_COUNT)
    const pa = pAir[i]!, pd = pAA[i]!, po = pOth[i]!
    for (let a = 0; a <= TEAM_STATE_MAX; a += 1) {
      const a1 = a < TEAM_STATE_MAX ? a + 1 : TEAM_STATE_MAX
      for (let d = 0; d <= TEAM_STATE_MAX; d += 1) {
        const v = prev[a * stride + d]!
        if (v === 0) continue
        const d1 = d < TEAM_STATE_MAX ? d + 1 : TEAM_STATE_MAX
        next[a * stride + d]! += v * po
        next[a1 * stride + d]! += v * pa
        next[a * stride + d1]! += v * pd
      }
    }
    fwd[i + 1] = next
  }
  // Backward DP: bwd[i][s] = E[R(a_total, d_total) | state after player i-1 is s].
  const bwd: Float64Array[] = new Array(n + 1)
  bwd[n] = ratios
  for (let i = n - 1; i >= 0; i -= 1) {
    const nxt = bwd[i + 1]!
    const cur = new Float64Array(TEAM_STATE_COUNT)
    const pa = pAir[i]!, pd = pAA[i]!, po = pOth[i]!
    for (let a = 0; a <= TEAM_STATE_MAX; a += 1) {
      const a1 = a < TEAM_STATE_MAX ? a + 1 : TEAM_STATE_MAX
      for (let d = 0; d <= TEAM_STATE_MAX; d += 1) {
        const d1 = d < TEAM_STATE_MAX ? d + 1 : TEAM_STATE_MAX
        cur[a * stride + d] = po * nxt[a * stride + d]! + pa * nxt[a1 * stride + d]! + pd * nxt[a * stride + d1]!
      }
    }
    bwd[i] = cur
  }
  for (let i = 0; i < n; i += 1) {
    const fi = fwd[i]!
    const bi = bwd[i + 1]!
    let mAir = 0
    let mAA = 0
    let mOth = 0
    for (let a = 0; a <= TEAM_STATE_MAX; a += 1) {
      const a1 = a < TEAM_STATE_MAX ? a + 1 : TEAM_STATE_MAX
      for (let d = 0; d <= TEAM_STATE_MAX; d += 1) {
        const fv = fi[a * stride + d]!
        if (fv === 0) continue
        const d1 = d < TEAM_STATE_MAX ? d + 1 : TEAM_STATE_MAX
        mOth += fv * bi[a * stride + d]!
        mAir += fv * bi[a1 * stride + d]!
        mAA += fv * bi[a * stride + d1]!
      }
    }
    const groupScale = (cls: VehicleClass, mixed: number): number => {
      if (cls === 'F' || cls === 'H') return mAir
      if (cls === 'AA') return mAA
      if (cls === 'T' || cls === 'L') return mOth
      return mixed
    }
    const cc = team[i]!.classChances
    const nextCC: Record<ScoutClass, number> = {
      F: cc.F * mAir,
      H: cc.H * mAir,
      T: cc.T * mOth,
      L: cc.L * mOth,
      AA: cc.AA * mAA,
    }
    const ccSum = nextCC.F + nextCC.H + nextCC.T + nextCC.L + nextCC.AA
    if (ccSum > 0) {
      for (const cls of SCOUT_CLASSES) nextCC[cls] /= ccSum
      team[i] = { classChances: nextCC }
    }
    if (i < players.length) {
      const player = players[i]!
      const sh = sharesOf(i)
      const mixed = (sh.F + sh.H) * mAir + sh.AA * mAA + (sh.T + sh.L) * mOth
      const scaleList = (list: readonly VehicleChance[]) => list.map((v) => ({
        vehicleId: v.vehicleId,
        chance: v.chance * groupScale(classOf(v.vehicleId), mixed),
      }))
      const unnamed = Math.max(0, player.unseenChance - chanceSum(player.newVehicles)) * mixed
      const vehicles = scaleList(player.vehicles)
      const newVehicles = scaleList(player.newVehicles)
      const total = chanceSum(vehicles) + chanceSum(newVehicles) + unnamed
      if (total > 0) {
        const norm = (list: VehicleChance[]) => list.map((v) => ({ vehicleId: v.vehicleId, chance: v.chance / total })).sort(byChance)
        player.vehicles = norm(vehicles)
        player.newVehicles = norm(newVehicles)
        player.unseenChance = unnamed / total + chanceSum(player.newVehicles)
      }
    }
  }
  return ratios
}

/** Class distribution of the spawns: fast integer-packed exact convolution (optionally reweighted by joint (N_air, N_AA) multipliers). */
export function setupFromPlayers(
  players: readonly { classChances: Record<ScoutClass, number> }[],
  limit = 3,
  countMultipliers?: Float64Array,
): ScoutSetup {
  let states = new Map<number, number>([[0, 1]])
  const shifts = [0, 4, 8, 12, 16] as const
  for (const player of players) {
    const next = new Map<number, number>()
    const pF = player.classChances.F
    const pH = player.classChances.H
    const pT = player.classChances.T
    const pL = player.classChances.L
    const pAA = player.classChances.AA
    const probs = [pF, pH, pT, pL, pAA]
    for (const [key, chance] of states) {
      for (let index = 0; index < 5; index += 1) {
        const p = probs[index]!
        if (p <= 0) continue
        const nextKey = key + (1 << shifts[index]!)
        next.set(nextKey, (next.get(nextKey) ?? 0) + chance * p)
      }
    }
    states = next
  }
  const expected: Record<ScoutClass, number> = { F: 0, H: 0, T: 0, L: 0, AA: 0 }
  let noAir = 0
  if (countMultipliers) {
    const stride = TEAM_STATE_MAX + 1
    let total = 0
    for (const [key, chance] of states) {
      const f = key & 15
      const h = (key >> 4) & 15
      const aa = (key >> 16) & 15
      const w = chance * countMultipliers[Math.min(TEAM_STATE_MAX, f + h) * stride + Math.min(TEAM_STATE_MAX, aa)]!
      states.set(key, w)
      total += w
    }
    if (total > 0) {
      for (const [key, w] of states) {
        const p = w / total
        states.set(key, p)
        const f = key & 15
        const h = (key >> 4) & 15
        const t = (key >> 8) & 15
        const l = (key >> 12) & 15
        const aa = (key >> 16) & 15
        expected.F += p * f
        expected.H += p * h
        expected.T += p * t
        expected.L += p * l
        expected.AA += p * aa
        if (f + h === 0) noAir += p
      }
    }
  } else {
    noAir = 1
    for (const player of players) {
      for (const cls of SCOUT_CLASSES) expected[cls] += player.classChances[cls]
      noAir *= 1 - player.classChances.F - player.classChances.H
    }
  }
  const compositions = [...states]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([key, chance]) => {
      const counts: Record<ScoutClass, number> = {
        F: key & 15,
        H: (key >> 4) & 15,
        T: (key >> 8) & 15,
        L: (key >> 12) & 15,
        AA: (key >> 16) & 15,
      }
      return { counts, chance, raw: chance }
    })
  const rawAirChance = Math.max(0, Math.min(1, 1 - noAir))
  return { expected, compositions, airChance: rawAirChance, rawAirChance }
}

/**
 * Exact 495-state 5-class (N_F, N_H, N_T, N_L, N_AA) Joint Team Factor Graph
 * for full 8-player squadron teams. Precomputed static transition tables over
 * all C(8+4, 4) = 495 compositions eliminate runtime Map allocations and
 * model full-setup coordination (0 vs 4 air, win/loss/streak persistence,
 * helicopter/light-tank interactions, squadron style, and the hard 4-air cap).
 */
export interface TeamComp5 {
  readonly f: number
  readonly h: number
  readonly t: number
  readonly l: number
  readonly aa: number
  readonly key: number
}

const COMP5_LIST_INTERNAL: TeamComp5[] = []
const COMP5_KEY_TO_INDEX = new Map<number, number>()
for (let f = 0; f <= TEAM_SIZE; f += 1) {
  for (let h = 0; h <= TEAM_SIZE - f; h += 1) {
    for (let t = 0; t <= TEAM_SIZE - f - h; t += 1) {
      for (let l = 0; l <= TEAM_SIZE - f - h - t; l += 1) {
        const aa = TEAM_SIZE - f - h - t - l
        const key = f | (h << 4) | (t << 8) | (l << 12) | (aa << 16)
        COMP5_KEY_TO_INDEX.set(key, COMP5_LIST_INTERNAL.length)
        COMP5_LIST_INTERNAL.push({ f, h, t, l, aa, key })
      }
    }
  }
}

export const TEAM_COMP5_LIST: readonly TeamComp5[] = COMP5_LIST_INTERNAL
export const TEAM_COMP5_COUNT = COMP5_LIST_INTERNAL.length

export function teamComp5Index(f: number, h: number, t: number, l: number, aa: number): number {
  return COMP5_KEY_TO_INDEX.get(f | (h << 4) | (t << 8) | (l << 12) | (aa << 16)) ?? -1
}

interface LayerTable5 {
  readonly offsets: readonly number[]
  readonly sizes: readonly number[]
  readonly next: Int32Array
}

function buildLayerTable5(): LayerTable5 {
  const offsets: number[] = []
  const sizes: number[] = []
  const keyToLocal: Map<number, number>[] = []
  const statesByK: number[][] = []
  let total = 0
  for (let k = 0; k <= TEAM_SIZE; k += 1) {
    offsets.push(total)
    const map = new Map<number, number>()
    const list: number[] = []
    for (let f = 0; f <= k; f += 1) {
      for (let h = 0; h <= k - f; h += 1) {
        for (let t = 0; t <= k - f - h; t += 1) {
          for (let l = 0; l <= k - f - h - t; l += 1) {
            const aa = k - f - h - t - l
            const key = f | (h << 4) | (t << 8) | (l << 12) | (aa << 16)
            map.set(key, list.length)
            list.push(key)
          }
        }
      }
    }
    sizes.push(list.length)
    keyToLocal.push(map)
    statesByK.push(list)
    total += list.length
  }
  const next = new Int32Array(total * 5)
  const shifts = [0, 4, 8, 12, 16] as const
  for (let k = 0; k < TEAM_SIZE; k += 1) {
    const list = statesByK[k]!
    const nextMap = keyToLocal[k + 1]!
    const baseOff = offsets[k]!
    for (let s = 0; s < list.length; s += 1) {
      const stateKey = list[s]!
      for (let c = 0; c < 5; c += 1) {
        next[(baseOff + s) * 5 + c] = nextMap.get(stateKey + (1 << shifts[c]!))!
      }
    }
  }
  return { offsets, sizes, next }
}

const LAYERS5 = buildLayerTable5()

export const TEAM_POTENTIAL_5_FEATURES = [
  // Air & SPAA count potentials (0..9)
  'air1', 'air2', 'air3', 'air4', 'air5plus',
  'aa1', 'aa2', 'aa3', 'aa4', 'aa5plus',
  // Heli & Light tank potentials (10..15)
  'heli1', 'heli2plus', 'light0', 'light1', 'light2', 'light3plus',
  // Cross-class trade-offs (16..18)
  'airXaa', 'fXh', 'tXl',
  // BR cap baseline (19..21)
  'airCapAir', 'hasAirCapAir', 'air4CapAir',
  // Anchor persistence, win/loss/streak & 0<->3+ flip (22..33)
  'airLastAir', 'hasAirLastHadAir', 'air4LastAir4', 'air0LastAir0',
  'sameAir', 'nearAir', 'sameAirWon', 'sameAirLost', 'sameAirLossStreak2', 'sameAirTurnover',
  'airFlipLost', 'hasAirLastGap',
  // Per-class & exact 5-class setup persistence (34..42)
  'sameAA', 'sameAAWon', 'aaLastAA',
  'sameH', 'sameT', 'sameL',
  'exact5', 'exact5Won', 'exact5Lost',
  // Squadron style, opponent air, rematch & leaderboard tier (43..51)
  'air0SqAir0Rate', 'air4SqAir4Rate', 'airSqAir', 'hasAirSqAir',
  'aaOppAir', 'airOppAir', 'hasAirOppAir', 'aaRematchOppAir', 'air4Top20',
] as const

export interface TeamPotential5Model {
  /** Base tempering exponent on P_0(c)^tau. */
  tau0: number
  /** Tempering delta after an anchor win. */
  tauWon: number
  /** Tempering delta after an anchor loss. */
  tauLost: number
  /** Tempering delta per log1p(gapSec / 300). */
  tauGap: number
  /** Linear potential weights in TEAM_POTENTIAL_5_FEATURES order (52 weights). */
  weights: readonly number[]
}

export interface TeamPotential5Context {
  capAirMean: number
  hasLastTeam: boolean
  lastCounts: Readonly<Record<ScoutClass, number>>
  anchorWon: boolean | null
  lossStreak2: boolean
  sharedFrac: number
  lastGapSec: number
  sqAir0Rate: number
  sqAir4Rate: number
  sqAir: number | null
  opponentAir: number | null
  rematchOppAir: number | null
  isTop20: boolean
}

/** Exact 495-state 5-class factor graph models for picture (noFlags/flags) and /scout squadron paths, fitted through 2026-11-29. */
/** Exact 495-state 5-class factor graph models for picture (noFlags/flags) and /scout squadron paths (loaded from `src/scout/scout-weights.json`). */
export const TEAM_POTENTIAL_5_MODEL: Readonly<Record<'noFlags' | 'flags' | 'squadron', TeamPotential5Model>> = {
  noFlags: SEED_SCOUT_WEIGHTS.knownTeam.teamPotential5.noFlags,
  flags: SEED_SCOUT_WEIGHTS.knownTeam.teamPotential5.flags,
  squadron: SEED_SCOUT_WEIGHTS.squadron.teamPotential5,
}

/** Monotone air-chance knots for /scout squadron after AIR_CALIBRATION (loaded from `src/scout/scout-weights.json`). */
export const SQUADRON_AIR_KNOTS: ChanceKnots = SEED_SCOUT_WEIGHTS.squadron.airKnots

/** Exact independent distribution over all 495 5-class compositions for an 8-player team. */
export function exactTeamDist5(team: readonly { classChances: Record<ScoutClass, number> }[]): Float64Array {
  let cur = new Float64Array(1)
  cur[0] = 1
  for (let k = 0; k < TEAM_SIZE; k += 1) {
    const cc = team[k]!.classChances
    const p0 = Math.max(0, cc.F)
    const p1 = Math.max(0, cc.H)
    const p2 = Math.max(0, cc.T)
    const p3 = Math.max(0, cc.L)
    const p4 = Math.max(0, cc.AA)
    const next = new Float64Array(LAYERS5.sizes[k + 1]!)
    const baseOff = LAYERS5.offsets[k]!
    const sz = LAYERS5.sizes[k]!
    for (let s = 0; s < sz; s += 1) {
      const v = cur[s]!
      if (v === 0) continue
      const nOff = (baseOff + s) * 5
      if (p0 > 0) next[LAYERS5.next[nOff]!]! += v * p0
      if (p1 > 0) next[LAYERS5.next[nOff + 1]!]! += v * p1
      if (p2 > 0) next[LAYERS5.next[nOff + 2]!]! += v * p2
      if (p3 > 0) next[LAYERS5.next[nOff + 3]!]! += v * p3
      if (p4 > 0) next[LAYERS5.next[nOff + 4]!]! += v * p4
    }
    cur = next
  }
  return cur
}

/** Context-dependent tempering exponent tau(ctx) clamped to [0.25, 1.5]. */
export function teamPotential5Tau(ctx: TeamPotential5Context, model: TeamPotential5Model): number {
  const hL = ctx.hasLastTeam ? 1 : 0
  const won = hL && ctx.anchorWon === true ? 1 : 0
  const lost = hL && ctx.anchorWon === false ? 1 : 0
  const logGap = hL ? Math.log1p(Math.max(0, ctx.lastGapSec) / 300) : 0
  const raw = model.tau0 + model.tauWon * won + model.tauLost * lost + model.tauGap * logGap
  return Math.max(0.25, Math.min(1.5, raw))
}

/** Evaluates the 52-element potential feature vector for a 5-class composition `comp`. */
export function teamPotential5Features(
  comp: TeamComp5,
  ctx: TeamPotential5Context,
  out = new Float64Array(TEAM_POTENTIAL_5_FEATURES.length),
): Float64Array {
  const a = comp.f + comp.h
  const hasAir = a > 0 ? 1 : 0
  const capAirEx = ctx.capAirMean - 2
  const hL = ctx.hasLastTeam ? 1 : 0
  const lastF = ctx.lastCounts.F
  const lastH = ctx.lastCounts.H
  const lastT = ctx.lastCounts.T
  const lastL = ctx.lastCounts.L
  const lastAA = ctx.lastCounts.AA
  const lastAir = lastF + lastH
  const anchorWon = hL && ctx.anchorWon === true ? 1 : 0
  const anchorLost = hL && ctx.anchorWon === false ? 1 : 0
  const lossStreak2 = hL && ctx.lossStreak2 ? 1 : 0
  const sharedFrac = hL ? ctx.sharedFrac : 0
  const logGap = hL ? Math.log1p(Math.max(0, ctx.lastGapSec) / 300) : 0
  const sqAirEx = ctx.sqAir !== null ? ctx.sqAir - 2 : 0
  const oppAirEx = ctx.opponentAir !== null ? ctx.opponentAir - OPPONENT_AIR_MEAN : 0
  const rematchOppAirEx = ctx.rematchOppAir !== null ? ctx.rematchOppAir - OPPONENT_AIR_MEAN : 0
  const isTop20 = ctx.isTop20 ? 1 : 0
  const sameAir = hL && a === lastAir ? 1 : 0
  const exact5 = hL && comp.f === lastF && comp.h === lastH && comp.t === lastT && comp.l === lastL && comp.aa === lastAA ? 1 : 0

  out[0] = a === 1 ? 1 : 0
  out[1] = a === 2 ? 1 : 0
  out[2] = a === 3 ? 1 : 0
  out[3] = a === 4 ? 1 : 0
  out[4] = a >= 5 ? 1 : 0
  out[5] = comp.aa === 1 ? 1 : 0
  out[6] = comp.aa === 2 ? 1 : 0
  out[7] = comp.aa === 3 ? 1 : 0
  out[8] = comp.aa === 4 ? 1 : 0
  out[9] = comp.aa >= 5 ? 1 : 0
  out[10] = comp.h === 1 ? 1 : 0
  out[11] = comp.h >= 2 ? 1 : 0
  out[12] = comp.l === 0 ? 1 : 0
  out[13] = comp.l === 1 ? 1 : 0
  out[14] = comp.l === 2 ? 1 : 0
  out[15] = comp.l >= 3 ? 1 : 0
  out[16] = (a / 4) * (comp.aa / 4)
  out[17] = (comp.f / 4) * (comp.h / 2)
  out[18] = (comp.t / 6) * (comp.l / 4)
  out[19] = a * capAirEx
  out[20] = hasAir * capAirEx
  out[21] = (a === 4 ? 1 : 0) * capAirEx
  out[22] = hL * a * (lastAir - 2)
  out[23] = hL * hasAir * (lastAir > 0 ? 1 : 0)
  out[24] = hL * (a === 4 && lastAir === 4 ? 1 : 0)
  out[25] = hL * (a === 0 && lastAir === 0 ? 1 : 0)
  out[26] = sameAir
  out[27] = hL * (Math.abs(a - lastAir) === 1 ? 1 : 0)
  out[28] = sameAir * anchorWon
  out[29] = sameAir * anchorLost
  out[30] = sameAir * lossStreak2
  out[31] = sameAir * (1 - sharedFrac)
  out[32] = hL * (((a === 0 && lastAir >= 3) || (a >= 3 && lastAir === 0)) ? 1 : 0) * anchorLost
  out[33] = hL * hasAir * (lastAir > 0 ? 1 : -1) * logGap
  out[34] = hL * (comp.aa === lastAA ? 1 : 0)
  out[35] = hL * (comp.aa === lastAA ? 1 : 0) * anchorWon
  out[36] = hL * comp.aa * (lastAA - 1.5)
  out[37] = hL * (comp.h === lastH && lastH > 0 ? 1 : 0)
  out[38] = hL * (comp.t === lastT ? 1 : 0)
  out[39] = hL * (comp.l === lastL ? 1 : 0)
  out[40] = exact5
  out[41] = exact5 * anchorWon
  out[42] = exact5 * anchorLost
  out[43] = (a === 0 ? 1 : 0) * ctx.sqAir0Rate
  out[44] = (a === 4 ? 1 : 0) * ctx.sqAir4Rate
  out[45] = a * sqAirEx
  out[46] = hasAir * sqAirEx
  out[47] = comp.aa * oppAirEx
  out[48] = a * oppAirEx
  out[49] = hasAir * oppAirEx
  out[50] = comp.aa * rematchOppAirEx
  out[51] = (a === 4 ? 1 : 0) * isTop20
  return out
}

/** Tempered 495-state joint distribution P_target(c) ∝ P_0(c)^tau(ctx) * exp(Φ(c; ctx)). */
export function teamTargetDist5(
  baseDist: Float64Array,
  ctx: TeamPotential5Context,
  model: TeamPotential5Model,
): Float64Array {
  const tau = teamPotential5Tau(ctx, model)
  const logP = new Float64Array(TEAM_COMP5_COUNT)
  const feat = new Float64Array(TEAM_POTENTIAL_5_FEATURES.length)
  let maxLog = -Infinity
  for (let s = 0; s < TEAM_COMP5_COUNT; s += 1) {
    const p0 = baseDist[s]!
    if (!(p0 > 1e-15)) {
      logP[s] = -Infinity
      continue
    }
    teamPotential5Features(COMP5_LIST_INTERNAL[s]!, ctx, feat)
    let phi = 0
    for (let i = 0; i < feat.length; i += 1) phi += (model.weights[i] ?? 0) * feat[i]!
    const lp = tau * Math.log(p0) + phi
    logP[s] = lp
    if (lp > maxLog) maxLog = lp
  }
  const target = new Float64Array(TEAM_COMP5_COUNT)
  if (!Number.isFinite(maxLog)) return new Float64Array(baseDist)
  let sum = 0
  for (let s = 0; s < TEAM_COMP5_COUNT; s += 1) {
    if (Number.isFinite(logP[s])) {
      const v = Math.exp(logP[s]! - maxLog)
      target[s] = v
      sum += v
    }
  }
  if (!(sum > 0)) return new Float64Array(baseDist)
  for (let s = 0; s < TEAM_COMP5_COUNT; s += 1) target[s]! /= sum
  return target
}

/**
 * Exact 5-class I-projection forward-backward marginal update over all 495 team
 * compositions: updates each player's `vehicles`, `newVehicles`, `unseenChance`,
 * and `team[i].classChances` so per-player marginals align identically with `targetDist`.
 */
export function applyTeamFactorGraph5(
  players: ScoutPlayerPrediction[],
  team: { classChances: Record<ScoutClass, number> }[],
  baseDist: Float64Array,
  targetDist: Float64Array,
  classOf: (vehicleId: string) => VehicleClass,
  sharesOf: (playerIndex: number) => Readonly<Record<ScoutClass, number>>,
): void {
  const ratios = new Float64Array(TEAM_COMP5_COUNT)
  for (let s = 0; s < TEAM_COMP5_COUNT; s += 1) {
    ratios[s] = baseDist[s]! > 1e-15 ? targetDist[s]! / baseDist[s]! : 0
  }
  const probs = new Float64Array(TEAM_SIZE * 5)
  for (let k = 0; k < TEAM_SIZE; k += 1) {
    const cc = team[k]!.classChances
    probs[k * 5] = Math.max(0, cc.F)
    probs[k * 5 + 1] = Math.max(0, cc.H)
    probs[k * 5 + 2] = Math.max(0, cc.T)
    probs[k * 5 + 3] = Math.max(0, cc.L)
    probs[k * 5 + 4] = Math.max(0, cc.AA)
  }
  const fwd: Float64Array[] = new Array(TEAM_SIZE + 1)
  fwd[0] = new Float64Array(1)
  fwd[0][0] = 1
  for (let k = 0; k < TEAM_SIZE; k += 1) {
    const prev = fwd[k]!
    const next = new Float64Array(LAYERS5.sizes[k + 1]!)
    const baseOff = LAYERS5.offsets[k]!
    const sz = LAYERS5.sizes[k]!
    const p0 = probs[k * 5]!, p1 = probs[k * 5 + 1]!, p2 = probs[k * 5 + 2]!, p3 = probs[k * 5 + 3]!, p4 = probs[k * 5 + 4]!
    for (let s = 0; s < sz; s += 1) {
      const v = prev[s]!
      if (v === 0) continue
      const nOff = (baseOff + s) * 5
      if (p0 > 0) next[LAYERS5.next[nOff]!]! += v * p0
      if (p1 > 0) next[LAYERS5.next[nOff + 1]!]! += v * p1
      if (p2 > 0) next[LAYERS5.next[nOff + 2]!]! += v * p2
      if (p3 > 0) next[LAYERS5.next[nOff + 3]!]! += v * p3
      if (p4 > 0) next[LAYERS5.next[nOff + 4]!]! += v * p4
    }
    fwd[k + 1] = next
  }
  const bwd: Float64Array[] = new Array(TEAM_SIZE + 1)
  bwd[TEAM_SIZE] = ratios
  for (let k = TEAM_SIZE - 1; k >= 0; k -= 1) {
    const nxt = bwd[k + 1]!
    const cur = new Float64Array(LAYERS5.sizes[k]!)
    const baseOff = LAYERS5.offsets[k]!
    const sz = LAYERS5.sizes[k]!
    const p0 = probs[k * 5]!, p1 = probs[k * 5 + 1]!, p2 = probs[k * 5 + 2]!, p3 = probs[k * 5 + 3]!, p4 = probs[k * 5 + 4]!
    for (let s = 0; s < sz; s += 1) {
      const nOff = (baseOff + s) * 5
      cur[s] = p0 * nxt[LAYERS5.next[nOff]!]!
        + p1 * nxt[LAYERS5.next[nOff + 1]!]!
        + p2 * nxt[LAYERS5.next[nOff + 2]!]!
        + p3 * nxt[LAYERS5.next[nOff + 3]!]!
        + p4 * nxt[LAYERS5.next[nOff + 4]!]!
    }
    bwd[k] = cur
  }
  for (let k = 0; k < TEAM_SIZE; k += 1) {
    const fi = fwd[k]!
    const bi = bwd[k + 1]!
    const baseOff = LAYERS5.offsets[k]!
    const sz = LAYERS5.sizes[k]!
    let mF = 0, mH = 0, mT = 0, mL = 0, mAA = 0
    for (let s = 0; s < sz; s += 1) {
      const fv = fi[s]!
      if (fv === 0) continue
      const nOff = (baseOff + s) * 5
      mF += fv * bi[LAYERS5.next[nOff]!]!
      mH += fv * bi[LAYERS5.next[nOff + 1]!]!
      mT += fv * bi[LAYERS5.next[nOff + 2]!]!
      mL += fv * bi[LAYERS5.next[nOff + 3]!]!
      mAA += fv * bi[LAYERS5.next[nOff + 4]!]!
    }
    const multByCls: Record<ScoutClass, number> = { F: mF, H: mH, T: mT, L: mL, AA: mAA }
    const cc = team[k]!.classChances
    const nextCC: Record<ScoutClass, number> = {
      F: cc.F * mF, H: cc.H * mH, T: cc.T * mT, L: cc.L * mL, AA: cc.AA * mAA,
    }
    const ccSum = nextCC.F + nextCC.H + nextCC.T + nextCC.L + nextCC.AA
    if (ccSum > 0) {
      for (const cls of SCOUT_CLASSES) nextCC[cls] /= ccSum
      team[k] = { classChances: nextCC }
    }
    if (k < players.length) {
      const player = players[k]!
      const sh = sharesOf(k)
      const mixed = sh.F * mF + sh.H * mH + sh.T * mT + sh.L * mL + sh.AA * mAA
      const scaleList = (list: readonly VehicleChance[]) => list.map((v) => {
        const cls = classOf(v.vehicleId)
        return { vehicleId: v.vehicleId, chance: v.chance * (cls === '?' ? mixed : multByCls[cls]) }
      })
      const unnamed = Math.max(0, player.unseenChance - chanceSum(player.newVehicles)) * mixed
      const vehicles = scaleList(player.vehicles)
      const newVehicles = scaleList(player.newVehicles)
      const total = chanceSum(vehicles) + chanceSum(newVehicles) + unnamed
      if (total > 0) {
        const norm = (list: VehicleChance[]) => list.map((v) => ({ vehicleId: v.vehicleId, chance: v.chance / total })).sort(byChance)
        player.vehicles = norm(vehicles)
        player.newVehicles = norm(newVehicles)
        player.unseenChance = unnamed / total + chanceSum(player.newVehicles)
      }
    }
  }
}

/** Builds a ScoutSetup directly from a 495-state joint distribution (zero Map allocations). */
export function setupFromPlayers5(targetDist: Float64Array, limit = 3): ScoutSetup {
  const expected: Record<ScoutClass, number> = { F: 0, H: 0, T: 0, L: 0, AA: 0 }
  let noAir = 0
  const topIdx: number[] = []
  const topVal: number[] = []
  for (let s = 0; s < TEAM_COMP5_COUNT; s += 1) {
    const p = targetDist[s]!
    if (!(p > 0)) continue
    const c = COMP5_LIST_INTERNAL[s]!
    expected.F += p * c.f
    expected.H += p * c.h
    expected.T += p * c.t
    expected.L += p * c.l
    expected.AA += p * c.aa
    if (c.f + c.h === 0) noAir += p
    if (topIdx.length < limit || p > topVal[topVal.length - 1]!) {
      let pos = topVal.length
      while (pos > 0 && p > topVal[pos - 1]!) pos -= 1
      topIdx.splice(pos, 0, s)
      topVal.splice(pos, 0, p)
      if (topIdx.length > limit) {
        topIdx.pop()
        topVal.pop()
      }
    }
  }
  const compositions = topIdx.map((s, i) => {
    const c = COMP5_LIST_INTERNAL[s]!
    const chance = topVal[i]!
    return { counts: { F: c.f, H: c.h, T: c.t, L: c.l, AA: c.aa }, chance, raw: chance }
  })
  const rawAirChance = Math.max(0, Math.min(1, 1 - noAir))
  return { expected, compositions, airChance: rawAirChance, rawAirChance }
}

const logit = (p: number, floor = 1e-6): number => {
  const c = Math.min(1 - floor, Math.max(floor, p))
  return Math.log(c / (1 - c))
}

/** Features of AIR_CALIBRATION: [1, logit(independent chance), anchor team spawned air]. */
export function airCalibrationFeatures(independentChance: number, lastHadAir: boolean): number[] {
  return [1, logit(independentChance), lastHadAir ? 1 : 0]
}

/** Features of COMPOSITION_CALIBRATION: [1, logit(independent chance)]. */
export function compositionCalibrationFeatures(independentChance: number): number[] {
  return [1, logit(independentChance)]
}

export interface SetupCalibration {
  air: readonly number[]
  composition: readonly number[]
}

export function calibrateSetup(
  setup: ScoutSetup,
  lastHadAir: boolean,
  calibration: SetupCalibration = { air: AIR_CALIBRATION, composition: COMPOSITION_CALIBRATION },
): ScoutSetup {
  return {
    expected: setup.expected,
    compositions: setup.compositions.map((composition) => ({
      counts: composition.counts,
      chance: sigmoid(dot(calibration.composition, compositionCalibrationFeatures(composition.raw))),
      raw: composition.raw,
    })),
    airChance: sigmoid(dot(calibration.air, airCalibrationFeatures(setup.rawAirChance, lastHadAir))),
    rawAirChance: setup.rawAirChance,
  }
}

/** A player's chance of each class: their vehicles' and the guessed new ones', the unguessed and unknown-class rest spread by the shares. */
function classChancesOf(
  player: ScoutPlayerPrediction,
  classOf: (id: string) => VehicleClass,
  shares: Record<ScoutClass, number>,
): Record<ScoutClass, number> {
  const classChances: Record<ScoutClass, number> = { F: 0, H: 0, T: 0, L: 0, AA: 0 }
  let unknown = Math.max(0, player.unseenChance - player.newVehicles.reduce((sum, vehicle) => sum + vehicle.chance, 0))
  for (const vehicle of [...player.vehicles, ...player.newVehicles]) {
    const cls = classOf(vehicle.vehicleId)
    if (cls === '?') unknown += vehicle.chance
    else classChances[cls] += vehicle.chance
  }
  for (const cls of SCOUT_CLASSES) classChances[cls] += unknown * shares[cls]
  return classChances
}

/** Extracts anchor and squadron air/AA context for the team potential model. */
function buildTeamPotentialContext(
  known: readonly ScoutBattle[],
  anchor: ScoutBattle | null,
  now: number,
  capFrom: number,
  capShares: Readonly<Record<ScoutClass, number>>,
  classOf: (id: string) => VehicleClass,
  opponentAirVal: number | null,
  filterIds?: ReadonlySet<string>,
): TeamPotentialContext {
  const capAirMean = TEAM_SIZE * (capShares.F + capShares.H)
  let hasLastTeam = false
  let lastTeamAir = 0
  let lastTeamAA = 0
  let lastGapSec = 0
  if (anchor) {
    if (anchor.teamAir !== undefined && anchor.teamAir !== null && anchor.teamAA !== undefined && anchor.teamAA !== null) {
      hasLastTeam = true
      lastTeamAir = anchor.teamAir
      lastTeamAA = anchor.teamAA
      lastGapSec = Math.max(0, now - anchor.endTime)
    } else {
      let counted = 0
      for (const p of anchor.players) {
        if (filterIds && !filterIds.has(p.userId)) continue
        if (!p.vehicle) continue
        counted += 1
        const cls = classOf(p.vehicle)
        if (cls === 'F' || cls === 'H') lastTeamAir += 1
        else if (cls === 'AA') lastTeamAA += 1
      }
      if (counted >= GROUP_MIN_SHARED) {
        hasLastTeam = true
        if (counted < TEAM_SIZE) {
          lastTeamAir = Math.round((lastTeamAir * TEAM_SIZE) / counted)
          lastTeamAA = Math.round((lastTeamAA * TEAM_SIZE) / counted)
        }
        lastGapSec = Math.max(0, now - anchor.endTime)
      }
    }
  }
  // Squadron's own recent average air across recent group battles at this cap (zero extra SQL).
  let sqAirSum = 0
  let sqAirCount = 0
  for (let i = known.length - 1; i >= 0 && sqAirCount < 15; i -= 1) {
    const b = known[i]!
    if (b.startTime < capFrom) break
    let counted = 0
    let air = 0
    for (const p of b.players) {
      if (filterIds && !filterIds.has(p.userId)) continue
      if (!p.vehicle) continue
      counted += 1
      const cls = classOf(p.vehicle)
      if (cls === 'F' || cls === 'H') air += 1
    }
    if (counted >= 6) {
      sqAirSum += (air * TEAM_SIZE) / counted
      sqAirCount += 1
    }
  }
  return {
    capAirMean,
    hasLastTeam,
    lastTeamAir,
    lastTeamAA,
    lastGapSec,
    opponentAir: opponentAirVal,
    sqAir: sqAirCount >= 3 ? sqAirSum / sqAirCount : null,
  }
}

/** Extracts 5-class anchor and squadron context for the 495-state factor graph. */
export function buildTeamPotential5Context(
  known: readonly ScoutBattle[],
  anchor: ScoutBattle | null,
  anchorShared: number,
  now: number,
  capFrom: number,
  capShares: Readonly<Record<ScoutClass, number>>,
  classOf: (id: string) => VehicleClass,
  opponentAirVal: number | null,
  rematchOppAir: number | null,
  sqTeamStats?: ScoutSquadronTeamStats,
  filterIds?: ReadonlySet<string>,
  isTop20Fallback = false,
): TeamPotential5Context {
  const capAirMean = TEAM_SIZE * (capShares.F + capShares.H)
  let hasLastTeam = false
  const lastCounts: Record<ScoutClass, number> = { F: 0, H: 0, T: 0, L: 0, AA: 0 }
  let lastGapSec = 0
  if (anchor) {
    if (anchor.teamCounts) {
      const sumCounts = anchor.teamCounts.F + anchor.teamCounts.H + anchor.teamCounts.T + anchor.teamCounts.L + anchor.teamCounts.AA
      if (sumCounts === TEAM_SIZE) {
        hasLastTeam = true
        for (const cls of SCOUT_CLASSES) lastCounts[cls] = anchor.teamCounts[cls]
        lastGapSec = Math.max(0, now - anchor.endTime)
      }
    }
    if (!hasLastTeam) {
      let counted = 0
      for (const p of anchor.players) {
        if (filterIds && !filterIds.has(p.userId)) continue
        if (!p.vehicle) continue
        const cls = classOf(p.vehicle)
        if (cls === '?') continue
        lastCounts[cls] += 1
        counted += 1
      }
      if (counted >= GROUP_MIN_SHARED) {
        hasLastTeam = true
        if (counted !== TEAM_SIZE) {
          // Scale partial observation proportionally to TEAM_SIZE via largest-remainder rounding.
          const raw = SCOUT_CLASSES.map((cls) => ({ cls, val: (lastCounts[cls] * TEAM_SIZE) / counted }))
          let sumFloor = 0
          for (const entry of raw) {
            const fl = Math.floor(entry.val)
            lastCounts[entry.cls] = fl
            sumFloor += fl
          }
          raw.sort((a, b) => (b.val - Math.floor(b.val)) - (a.val - Math.floor(a.val)))
          for (let i = 0; i < TEAM_SIZE - sumFloor; i += 1) {
            lastCounts[raw[i]!.cls] += 1
          }
        }
        lastGapSec = Math.max(0, now - anchor.endTime)
      }
    }
  }

  let sqAir0Rate = 0
  let sqAir4Rate = 0
  let sqAir: number | null = null
  let lossStreak2 = false
  let isTop20 = isTop20Fallback
  if (sqTeamStats) {
    sqAir0Rate = sqTeamStats.air0Rate
    sqAir4Rate = sqTeamStats.air4Rate
    sqAir = sqTeamStats.airMean
    lossStreak2 = sqTeamStats.lossStreak2
    isTop20 = sqTeamStats.isTop20
  } else {
    let sqAirSum = 0
    let sqAir0 = 0
    let sqAir4 = 0
    let sqAirCount = 0
    for (let i = known.length - 1; i >= 0 && sqAirCount < 20; i -= 1) {
      const b = known[i]!
      if (b.startTime < capFrom) break
      let counted = 0
      let air = 0
      if (b.teamCounts) {
        counted = b.teamCounts.F + b.teamCounts.H + b.teamCounts.T + b.teamCounts.L + b.teamCounts.AA
        air = b.teamCounts.F + b.teamCounts.H
      } else {
        for (const p of b.players) {
          if (filterIds && !filterIds.has(p.userId)) continue
          if (!p.vehicle) continue
          counted += 1
          const cls = classOf(p.vehicle)
          if (cls === 'F' || cls === 'H') air += 1
        }
      }
      if (counted >= 6) {
        const scaledAir = Math.round((air * TEAM_SIZE) / counted)
        sqAirSum += (air * TEAM_SIZE) / counted
        if (scaledAir === 0) sqAir0 += 1
        else if (scaledAir >= 4) sqAir4 += 1
        sqAirCount += 1
      }
    }
    if (sqAirCount >= 3) {
      sqAir0Rate = sqAir0 / sqAirCount
      sqAir4Rate = sqAir4 / sqAirCount
      sqAir = sqAirSum / sqAirCount
    }
    if (hasLastTeam && anchor && anchor.won === false) {
      for (let i = known.length - 1; i >= 0; i -= 1) {
        const b = known[i]!
        if (b.endTime >= anchor.endTime) continue
        if (b.startTime < capFrom) break
        const sh = filterIds ? b.players.filter((p) => filterIds.has(p.userId)).length : b.players.length
        if (sh >= GROUP_MIN_SHARED) {
          lossStreak2 = b.won === false
          break
        }
      }
    }
  }

  return {
    capAirMean,
    hasLastTeam,
    lastCounts,
    anchorWon: hasLastTeam ? (anchor?.won ?? null) : null,
    lossStreak2,
    sharedFrac: hasLastTeam ? Math.min(1, anchorShared / TEAM_SIZE) : 0,
    lastGapSec,
    sqAir0Rate,
    sqAir4Rate,
    sqAir,
    opponentAir: opponentAirVal,
    rematchOppAir,
    isTop20,
  }
}

/** Lightweight Stage-1 per-player air/AA estimates and fresh-anchor vacant slots for teammate context. */
function buildTeammateContext(
  memberIds: readonly string[],
  unknownPlayers: number,
  vehicleHistory: ReadonlyMap<string, PlayerVehicleHistory[]>,
  anchor: ScoutBattle | null,
  anchorShared: number,
  now: number,
  capShares: Readonly<Record<ScoutClass, number>>,
  classOf: (id: string) => VehicleClass,
): {
  active: boolean
  pAirEst: Float64Array
  pAAEst: Float64Array
  totAirEst: number
  totAAEst: number
  anchorFresh: boolean
  anchorMemberSet: Set<string>
  anchorLost: boolean
  anchorTeamAir: number
  anchorSharedFrac: number
  vacantAir: number
  vacantAA: number
} {
  const n = memberIds.length
  const totalSize = n + unknownPlayers
  const active = totalSize >= 6
  const pAirEst = new Float64Array(n)
  const pAAEst = new Float64Array(n)
  const baseAir = capShares.F + capShares.H
  const baseAA = capShares.AA
  let totAirEst = unknownPlayers * baseAir
  let totAAEst = unknownPlayers * baseAA
  for (let i = 0; i < n; i += 1) {
    const own = vehicleHistory.get(memberIds[i]!)
    if (own && own.length > 0) {
      const last = own[own.length - 1]!
      const cls = classOf(last.vehicle)
      const stick = Math.max(0, now - last.endTime) <= SESSION_GAP_SEC ? 0.8 : 0.5
      pAirEst[i] = (cls === 'F' || cls === 'H' ? stick : 0) + (1 - stick) * baseAir
      pAAEst[i] = (cls === 'AA' ? stick : 0) + (1 - stick) * baseAA
    } else {
      pAirEst[i] = baseAir
      pAAEst[i] = baseAA
    }
    totAirEst += pAirEst[i]!
    totAAEst += pAAEst[i]!
  }
  const anchorFresh = anchor !== null && Math.max(0, now - anchor.endTime) <= SESSION_GAP_SEC
  const anchorMemberSet = new Set<string>(anchor ? anchor.players.map((p) => p.userId) : [])
  const anchorLost = anchorFresh && anchor!.won === false
  let anchorTeamAir = -1
  let anchorTeamAA = -1
  if (anchor) {
    if (anchor.teamCounts) {
      anchorTeamAir = anchor.teamCounts.F + anchor.teamCounts.H
      anchorTeamAA = anchor.teamCounts.AA
    } else if (anchor.teamAir !== undefined && anchor.teamAir !== null && anchor.teamAA !== undefined && anchor.teamAA !== null) {
      anchorTeamAir = anchor.teamAir
      anchorTeamAA = anchor.teamAA
    } else if (anchor.players.length >= 6) {
      let a = 0
      let d = 0
      for (const p of anchor.players) {
        if (!p.vehicle) continue
        const cls = classOf(p.vehicle)
        if (cls === 'F' || cls === 'H') a += 1
        else if (cls === 'AA') d += 1
      }
      anchorTeamAir = a
      anchorTeamAA = d
    }
  }
  let vacantAir = 0
  let vacantAA = 0
  if (anchorFresh && anchor && anchorTeamAir >= 0 && anchorTeamAA >= 0 && anchorShared >= GROUP_MIN_SHARED && anchorShared <= TEAM_SIZE - 1) {
    const teamIdSet = new Set(memberIds)
    let presAir = 0
    let presAA = 0
    for (const p of anchor.players) {
      if (!teamIdSet.has(p.userId) || !p.vehicle) continue
      const cls = classOf(p.vehicle)
      if (cls === 'F' || cls === 'H') presAir += 1
      else if (cls === 'AA') presAA += 1
    }
    vacantAir = Math.max(0, anchorTeamAir - presAir)
    vacantAA = Math.max(0, anchorTeamAA - presAA)
  }
  return {
    active,
    pAirEst,
    pAAEst,
    totAirEst,
    totAAEst,
    anchorFresh,
    anchorMemberSet,
    anchorLost,
    anchorTeamAir,
    anchorSharedFrac: anchorFresh ? Math.min(1, anchorShared / TEAM_SIZE) : 0,
    vacantAir,
    vacantAA,
  }
}

function predictGroup(
  history: readonly ScoutBattle[],
  input: ScoutPredictionInput,
  vehicleHistory: Map<string, PlayerVehicleHistory[]>,
  shares: Record<ScoutClass, number>,
  capShares: Readonly<Record<ScoutClass, number>>,
  effectiveCapSpawns: CapSpawns | undefined,
  sqCapSpawns: CapSpawns,
  stage: ScoutStage | null,
  capFrom: number,
  groupPinned: boolean,
): ScoutGroupPrediction {
  const { regime, candidates } = rosterCandidates(history, input.now, groupPinned)
  const anchor = history[history.length - 1]!
  const rosterW = input.weights?.roster?.[regime] ?? ROSTER_WEIGHTS[regime]
  const vehicleW = input.weights?.vehicle ?? VEHICLE_REGIME_WEIGHTS
  const vehicleNeural = input.weights?.vehicleNeural !== undefined ? input.weights.vehicleNeural : null
  const newVehicleW = input.weights?.newVehicle ?? NEW_VEHICLE_REGIME_WEIGHTS
  const newVehicleNeural = input.weights?.newVehicleNeural !== undefined
    ? input.weights.newVehicleNeural
    : (input.weights?.newVehicle ? null : NEW_VEHICLE_SET_MLP)
  const scored = candidates
    .map((candidate) => ({ candidate, playChance: sigmoid(dot(rosterW, candidate.features)) }))
    .sort((a, b) => b.playChance - a.playChance || a.candidate.nick.localeCompare(b.candidate.nick))
  const topIds = scored.slice(0, TEAM_SIZE).map((entry) => entry.candidate.userId)
  const topIdSet = new Set(topIds)
  const anchorShared = anchor.players.filter((p) => topIdSet.has(p.userId)).length
  const tmCtx = buildTeammateContext(topIds, 0, vehicleHistory, anchor, anchorShared, input.now, capShares, input.classOf)
  const topIndexById = new Map(topIds.map((id, idx) => [id, idx]))
  const groupSessionIds = new Set<string>()
  for (const b of history) {
    if (b.startTime < capFrom) continue
    if (b.players.filter((p) => topIdSet.has(p.userId)).length >= GROUP_MIN_SHARED) groupSessionIds.add(b.sessionId)
  }
  const guessing = effectiveCapSpawns !== undefined && effectiveCapSpawns.size > 0 && input.nationOf !== undefined
  const info = (id: string) => ({ nation: input.nationOf?.(id) ?? '?', cls: input.classOf(id), br: input.brOf?.(id) ?? null })
  const players = scored.map(({ candidate, playChance }) => {
    const own = vehicleHistory.get(candidate.userId) ?? []
    const topIdx = topIndexById.get(candidate.userId)
    const inTop = topIdx !== undefined && tmCtx.active
    const isSub = inTop && tmCtx.anchorFresh && anchorShared >= GROUP_MIN_SHARED && anchorShared <= TEAM_SIZE - 1 && !tmCtx.anchorMemberSet.has(candidate.userId)
    const choiceCtx: VehicleChoiceContext = {
      classOf: input.classOf,
      nationOf: input.nationOf,
      capSpawns: effectiveCapSpawns,
      sqCapSpawns,
      maxBr: stage?.maxBr ?? null,
      brOf: input.brOf,
      isPremiumOf: input.isPremiumOf,
      groupSessionIds,
      playerInAnchor: tmCtx.anchorFresh && tmCtx.anchorMemberSet.has(candidate.userId),
      isSub,
      ...(inTop ? {
        teammateAir: tmCtx.totAirEst - tmCtx.pAirEst[topIdx]!,
        teammateAA: tmCtx.totAAEst - tmCtx.pAAEst[topIdx]!,
        vacantAir: tmCtx.vacantAir,
        vacantAA: tmCtx.vacantAA,
        anchorLost: tmCtx.anchorLost,
        anchorTeamAir: tmCtx.anchorTeamAir,
        anchorSharedFrac: tmCtx.anchorSharedFrac,
      } : {}),
    }
    const features = vehicleChoiceFeatures(own, input.now, choiceCtx)
    const chances = features ? vehicleChances(features, vehicleW, vehicleNeural) : { vehicles: [], unseen: 1 }
    const newVehicles = guessing && !features?.vehicles.length && chances.unseen > 0
      ? newVehicleChances(newVehicleFeatures(
          effectiveCapSpawns!,
          null,
          new Set(),
          info,
          undefined,
          {
            maxBr: stage?.maxBr ?? null,
            brOf: input.brOf,
            sqCapSpawns,
            ...(inTop ? {
              teammateAir: tmCtx.totAirEst - tmCtx.pAirEst[topIdx]!,
              teammateAA: tmCtx.totAAEst - tmCtx.pAAEst[topIdx]!,
              isSub,
              vacantAir: tmCtx.vacantAir,
              vacantAA: tmCtx.vacantAA,
            } : {}),
          },
        ), newVehicleW, newVehicleNeural).vehicles
        .map((vehicle) => ({ vehicleId: vehicle.vehicleId, chance: vehicle.chance * chances.unseen }))
      : []
    const player: ScoutPlayerPrediction = {
      userId: candidate.userId,
      nick: candidate.nick,
      playChance,
      battlesAtCap: own.length,
      vehicles: chances.vehicles,
      unseenChance: chances.unseen,
      newVehicles,
      lineup: own[own.length - 1]?.lineup ?? [],
    }
    return { ...player, classChances: classChancesOf(player, input.classOf, shares) }
  })
  const lastHadAir = anchor.players.some((player) => {
    const cls = player.vehicle ? input.classOf(player.vehicle) : '?'
    return cls === 'F' || cls === 'H'
  })
  const topPlayers = players.slice(0, TEAM_SIZE)
  const disableGraph = input.weights?.teamPotential5 === null
    || (input.weights?.teamPotential === null && input.weights?.teamPotential5 === undefined)
  const useLegacy36 = !disableGraph && input.weights?.teamPotential !== undefined && input.weights?.teamPotential5 === undefined
  const teamModel5 = disableGraph || useLegacy36
    ? null
    : (input.weights?.teamPotential5 ?? TEAM_POTENTIAL_5_MODEL.squadron)
  let rawSetup: ScoutSetup
  if (topPlayers.length === TEAM_SIZE && teamModel5 !== null) {
    const preTeam = topPlayers.map((p) => ({ classChances: { ...p.classChances } }))
    const postTeam = topPlayers.map((p) => ({ classChances: { ...p.classChances } }))
    const teamCtx5 = buildTeamPotential5Context(
      history, anchor, anchorShared, input.now, capFrom, capShares, input.classOf, null, null,
      undefined, undefined, input.isTop20 ?? false,
    )
    const baseDist = exactTeamDist5(preTeam)
    const targetDist = teamTargetDist5(baseDist, teamCtx5, teamModel5)
    applyTeamFactorGraph5(topPlayers, postTeam, baseDist, targetDist, input.classOf, () => shares)
    for (let i = 0; i < topPlayers.length; i += 1) topPlayers[i]!.classChances = postTeam[i]!.classChances
    rawSetup = setupFromPlayers5(targetDist, 3)
  } else if (topPlayers.length === TEAM_SIZE && useLegacy36 && input.weights?.teamPotential) {
    const preTeam = topPlayers.map((p) => ({ classChances: { ...p.classChances } }))
    const postTeam = topPlayers.map((p) => ({ classChances: { ...p.classChances } }))
    const teamCtx = buildTeamPotentialContext(history, anchor, input.now, capFrom, capShares, input.classOf, null)
    const baseDist = teamCountDist(preTeam)
    const targetDist = teamTargetDist(baseDist, teamCtx, input.weights.teamPotential)
    const ratios = applyTeamFactorGraph(topPlayers, postTeam, baseDist, targetDist, input.classOf, () => shares)
    for (let i = 0; i < topPlayers.length; i += 1) topPlayers[i]!.classChances = postTeam[i]!.classChances
    rawSetup = setupFromPlayers(preTeam, 3, ratios)
  } else {
    rawSetup = setupFromPlayers(topPlayers)
  }
  for (const player of players) {
    if (player.newVehicles.length > NEW_VEHICLES_KEPT) player.newVehicles = player.newVehicles.slice(0, NEW_VEHICLES_KEPT)
  }
  const setup = calibrateSetup(rawSetup, lastHadAir, input.weights?.setup)
  const knots = input.weights?.airKnots ?? SQUADRON_AIR_KNOTS
  if (knots.length > 0) setup.airChance = mapChance(setup.airChance, knots)
  return {
    regime,
    anchor: { sessionId: anchor.sessionId, endTime: anchor.endTime },
    players,
    setup,
  }
}

export function predictScout(input: ScoutPredictionInput): ScoutPrediction {
  const known = knownBattles(input.battles, input.now)
  const stage = recommendedStageAt(input.stages, input.now)
  const vehicleHistory = vehicleHistories(known, stage, input.now, input.battleBrOf)
  const capFrom = stage ? periodBounds(stage).from : input.now - 7 * 86_400
  const effectiveCapSpawns = input.capSpawns
    ? blendPriorCapSpawns(input.capSpawns, input.priorCapSpawns, stage?.maxBr ?? null, input.brOf)
    : undefined
  const capShares = capClassShares(effectiveCapSpawns, input.classOf)
  const shares = classShares(known, capFrom, input.classOf, capShares)
  const sqCapSpawns = new Map<string, number>()
  for (const battle of known) {
    if (battle.startTime < capFrom) continue
    for (const player of battle.players) {
      if (player.vehicle) sqCapSpawns.set(player.vehicle, (sqCapSpawns.get(player.vehicle) ?? 0) + 1)
    }
  }
  const result: ScoutPrediction = {
    maxBr: stage?.maxBr ?? null,
    battlesAtCap: known.filter((battle) => battle.startTime >= capFrom).length,
    lastBattleEnd: known[known.length - 1]?.endTime ?? null,
    primary: null,
    otherGroups: [],
    hintUnknown: false,
  }
  if (known.length === 0) return result
  let anchorIndex = known.length - 1
  if (input.hintUserId !== undefined) {
    const index = known.findLastIndex((battle) => battle.players.some((player) => player.userId === input.hintUserId))
    if (index >= 0) anchorIndex = index
    else result.hintUnknown = true
  }
  const history = known.slice(0, anchorIndex + 1)
  const groupPinned = input.hintUserId !== undefined && !result.hintUnknown
  result.primary = predictGroup(history, input, vehicleHistory, shares, capShares, effectiveCapSpawns, sqCapSpawns, stage, capFrom, groupPinned)
  const nickById = new Map<string, string>()
  for (const battle of known) for (const player of battle.players) nickById.set(player.userId, player.nick)
  const primaryIds = new Set(known[anchorIndex]!.players.map((player) => player.userId))
  for (const group of sessionGroups(known, input.now)) {
    const newest = group[0]!
    let shared = 0
    for (const id of newest.userIds) if (primaryIds.has(id)) shared += 1
    if (shared >= GROUP_MIN_SHARED) continue
    result.otherGroups.push({
      anchor: { sessionId: newest.sessionId, endTime: newest.endTime },
      nicks: [...newest.userIds].map((id) => nickById.get(id) ?? id).sort((a, b) => a.localeCompare(b)),
    })
  }
  return result
}

export interface KnownTeamInput {
  /** The players read from a scoreboard. */
  players: readonly { userId: string; nick: string }[]
  /** Enemy rows nobody was recognised in: they count with the class shares. */
  unknownPlayers: number
  /** The players' battles (any squadron, any teammates). */
  battles: readonly ScoutBattle[]
  now: number
  stages: readonly ScoutStage[]
  classOf: (vehicleId: string) => VehicleClass
  /** The flags above the enemy team (flag-evidence.ts); omitted — none read. */
  flags?: FlagEvidence | undefined
  /** Spawns per vehicle at the current cap so far, every squadron's: names the vehicles a player has not taken at this cap; omitted — unnamed. */
  capSpawns?: CapSpawns | undefined
  /** Spawns per vehicle from the previous matching-BR stage (blended only when current capSpawns < PRIOR_CAP_BLEND_THRESHOLD). */
  priorCapSpawns?: CapSpawns | undefined
  /** Enemy squadron's own spawns per vehicle at the current cap. */
  sqCapSpawns?: CapSpawns | undefined
  /** Enemy squadron's recent team-level style stats (air0Rate, air4Rate, airMean, lossStreak2, isTop20). */
  sqTeamStats?: ScoutSquadronTeamStats | undefined
  /** The players' backgrounds (playerBackground) by user id. */
  backgrounds?: ReadonlyMap<string, PlayerBackground> | undefined
  /** Each player's spawns and lineups from earlier stages with the current BR cap. */
  previousCap?: ReadonlyMap<string, PreviousCapUsage> | undefined
  /** Recent completed teams at this cap, for the backtest's air calibration experiment. */
  capAir?: ScoutCapAir | undefined
  /** A vehicle's research-tree nation; the guesses need it with capSpawns. */
  nationOf?: ((vehicleId: string) => string) | undefined
  /** A vehicle's Ground RB battle rating (for BR-aware cold-start features). */
  brOf?: ((vehicleId: string) => number | null) | undefined
  battleBrOf?: ((battle: ScoutBattle) => VehicleBrOf) | undefined
  /** Premium/event/squadron vehicle flag (modificationsIncluded). */
  isPremiumOf?: ((vehicleId: string) => boolean) | undefined
  /** Aircraft and helicopters the screenshot's own squadron spawns per battle (opponentAir); null — unknown. */
  opponentAir?: number | null | undefined
  /** Own squadron's core tag (for detecting back-to-back same opponent). */
  opponentCore?: string | null | undefined
  /** Recent meeting (within 3 h) between the enemy squadron and own squadron. */
  rematch?: { oppAir: number; won: boolean | null } | null | undefined
  /** The players' kill columns (`players` order; null — not read) and the screenshot's moment, seconds after the first spawn (null — unknown). */
  kills?: readonly (KillColumns | null)[] | undefined
  killMoment?: number | null | undefined
  /** Unrecognised rows' columns (`unknownPlayers` order): their roles still inform the setup. */
  unknownKills?: readonly (KillColumns | null)[] | undefined
  /** Vehicles confirmed by live evidence, keyed by the scoreboard player's user id. */
  observedVehicles?: ReadonlyMap<string, string> | undefined
  /** The backtest's fits; omitted — the shipped constants. */
  weights?: {
    vehicle?: WarmVehicleWeights
    vehicleNeural?: SetMlpWeights | null
    newVehicle?: NewVehicleWeights
    newVehicleNeural?: SetMlpWeights | null
    opponentAir?: Readonly<Partial<Record<ScoutClass, number>>>
    teamPotential?: Readonly<Record<'flags' | 'noFlags', TeamPotentialModel>> | null
    teamPotential5?: Readonly<Record<'flags' | 'noFlags', TeamPotential5Model>> | null
    setup?: Readonly<Record<'flags' | 'noFlags', SetupCalibration>>
    kills?: KillTable
    airKnots?: Readonly<Record<AirKnotMode, ChanceKnots>>
    capAir?: CapAirWeights
  } | undefined
}

/** A row's numbers on the scoreboard: air and ground targets destroyed, zones captured, assists; null — the cell was not read. */
export interface KillColumns {
  air: number | null
  ground: number | null
  captures: number | null
  assists?: number | null | undefined
}

/** Bump when picture inference changes without changing fitted constants. */
export const KNOWN_TEAM_MODEL_VERSION = 7

/** Seconds after the battle's first spawn of KILL_LIKELIHOODS' rows. */
export const KILL_MOMENTS = [60, 120, 180, 300] as const
/** The row used without the moment (the timer is not read): kills shown count, none shown says nothing. */
export const KILL_MOMENT_UNKNOWN = 180

/** Per class, per KILL_MOMENTS row: P(no kill, air kills only, ground kills only, both). */
export type KillTable = Readonly<Record<ScoutClass, readonly (readonly number[])[]>>

/**
 * How often each class shows each kill pattern by each moment: the stored
 * squadron battles' kill feed by the time since the first spawn (scout drones
 * count as air kills, as on the board; team kills do not count). Fitted by
 * `npm run scout:backtest -- <copy.db> --known-team --fit-all` on 183,851
 * teams through 2026-11-07.
 */
export const KILL_LIKELIHOODS: KillTable = {
  F: [[0.9604, 0.0141, 0.025, 0.0006], [0.7647, 0.124, 0.1006, 0.0108], [0.571, 0.1962, 0.1954, 0.0374], [0.4797, 0.2099, 0.2374, 0.073]],
  H: [[0.8745, 0.007, 0.118, 0.0005], [0.6936, 0.0507, 0.2431, 0.0127], [0.5692, 0.0937, 0.3024, 0.0346], [0.4879, 0.1049, 0.3435, 0.0637]],
  T: [[0.9803, 0.0033, 0.0164, 0.0001], [0.8525, 0.0095, 0.1366, 0.0014], [0.722, 0.0152, 0.2582, 0.0047], [0.6113, 0.0209, 0.3552, 0.0127]],
  L: [[0.9731, 0.0168, 0.01, 0.0001], [0.8611, 0.0405, 0.0954, 0.0031], [0.738, 0.0567, 0.1939, 0.0114], [0.6288, 0.0692, 0.2761, 0.0259]],
  AA: [[0.8913, 0.1068, 0.0018, 0.0001], [0.7132, 0.2695, 0.014, 0.0033], [0.5701, 0.3847, 0.0308, 0.0144], [0.4783, 0.4272, 0.0522, 0.0423]],
}
/** Zones captured need a ground vehicle (end-of-battle shares: aircraft 0.0%, helicopters 1.0%, tanks 27.8%). */
export const CAPTURE_LIKELIHOOD: Readonly<Record<ScoutClass, number>> = { F: 0.01, H: 0.1, T: 1, L: 1, AA: 1 }
/** Assist with zero kills favours ground vehicles (696,828 spawns: T 10.7%, L 7.8% vs AA 3.7%, F 3.3%, H 3.2%). */
export const ASSIST_NO_KILL_LIKELIHOOD: Readonly<Record<ScoutClass, number>> = { F: 0.31, H: 0.3, T: 1, L: 0.73, AA: 0.35 }

/** How likely a row's columns are for each class `moment` seconds after the first spawn (null — the timer was not read). */
export function killLikelihood(columns: KillColumns, moment: number | null, table: KillTable = KILL_LIKELIHOODS): Record<ScoutClass, number> {
  const out: Record<ScoutClass, number> = { F: 1, H: 1, T: 1, L: 1, AA: 1 }
  const known = columns.air !== null || columns.ground !== null
  const shown = (columns.air ?? 0) > 0 || (columns.ground ?? 0) > 0
  // Without the moment, "no kill yet" is no evidence: early on every class shows none.
  if (known && (moment !== null || shown)) {
    const at = moment ?? KILL_MOMENT_UNKNOWN
    const row = KILL_MOMENTS.reduce((best, m, i) => (Math.abs(m - at) < Math.abs(KILL_MOMENTS[best]! - at) ? i : best), 0)
    for (const cls of SCOUT_CLASSES) {
      out[cls] = 0
      // An unread cell may contain either zero or a kill.
      for (let pattern = 0; pattern < 4; pattern += 1) {
        if (columns.air !== null && ((pattern & 1) > 0) !== (columns.air > 0)) continue
        if (columns.ground !== null && ((pattern & 2) > 0) !== (columns.ground > 0)) continue
        out[cls] += table[cls][row]![pattern]!
      }
    }
  }
  if ((columns.captures ?? 0) > 0) for (const cls of SCOUT_CLASSES) out[cls] *= CAPTURE_LIKELIHOOD[cls]
  if ((columns.assists ?? 0) > 0 && !shown) {
    for (const cls of SCOUT_CLASSES) out[cls] *= ASSIST_NO_KILL_LIKELIHOOD[cls]
  }
  return out
}

/** Class shares weighed by a kill likelihood: the class mix of a player's unnamed share once their row's columns are known. */
function weighShares(shares: Readonly<Record<ScoutClass, number>>, likelihood: Readonly<Record<ScoutClass, number>>): Record<ScoutClass, number> {
  const out: Record<ScoutClass, number> = { F: 0, H: 0, T: 0, L: 0, AA: 0 }
  let total = 0
  for (const cls of SCOUT_CLASSES) total += (out[cls] = shares[cls] * likelihood[cls])
  if (!(total > 0)) return { ...shares }
  for (const cls of SCOUT_CLASSES) out[cls] /= total
  return out
}

/** Scales a player's options by their class's likelihood of the row's columns; vehicles of no known class and the unnamed share by the class shares' mix. */
export function weighKills(
  player: ScoutPlayerPrediction,
  likelihood: Readonly<Record<ScoutClass, number>>,
  classOf: (vehicleId: string) => VehicleClass,
  shares: Readonly<Record<ScoutClass, number>>,
): void {
  const mixed = SCOUT_CLASSES.reduce((sum, cls) => sum + shares[cls] * likelihood[cls], 0)
  const scaled = (vehicles: readonly VehicleChance[]) => vehicles.map((vehicle) => {
    const cls = classOf(vehicle.vehicleId)
    return { vehicleId: vehicle.vehicleId, chance: vehicle.chance * (cls === '?' ? mixed : likelihood[cls]) }
  })
  const unnamed = Math.max(0, player.unseenChance - chanceSum(player.newVehicles)) * mixed
  const vehicles = scaled(player.vehicles)
  const newVehicles = scaled(player.newVehicles)
  const total = chanceSum(vehicles) + chanceSum(newVehicles) + unnamed
  if (!(total > 0)) return
  const normal = (list: VehicleChance[]) => list.map((vehicle) => ({ vehicleId: vehicle.vehicleId, chance: vehicle.chance / total })).sort(byChance)
  player.vehicles = normal(vehicles)
  player.newVehicles = normal(newVehicles)
  player.unseenChance = unnamed / total + chanceSum(player.newVehicles)
}

/** New vehicles kept in the report after kills, flags and setup inference. */
export const NEW_VEHICLES_KEPT = 30

/**
 * Squadrons bring anti-aircraft against an opponent that flies: a player who
 * took SPAA last time keeps it 62% against squadrons spawning under 0.5
 * aircraft a battle, 88% against 3 or more (2026-10-01 – 10-08). Per aircraft
 * a battle above OPPONENT_AIR_MEAN, a class's chances scale by exp(weight).
 * Used for cold/unseen candidates (warm players model opponent air directly
 * inside vehicleChoiceFeatures).
 */
export const OPPONENT_AIR_WEIGHTS: Readonly<Partial<Record<ScoutClass, number>>> = { F: 0.056, H: 0.171, T: 0.098, L: 0.049, AA: 0.126 }
export const OPPONENT_AIR_MEAN = 2
/** The own squadron's battles the habit is read from (the latest). */
export const OPPONENT_AIR_BATTLES = 20

/**
 * Setup calibrations of the picture path, without flags and with them
 * (early-battle screenshots; loaded from `src/scout/scout-weights.json`).
 */
export const KNOWN_TEAM_SETUP_CALIBRATION: Readonly<Record<'flags' | 'noFlags', SetupCalibration>> = SEED_SCOUT_WEIGHTS.knownTeam.setup

/** A monotone map of a chance: (said, happened) knots, linear between them; empty — unchanged. */
export type ChanceKnots = readonly (readonly [number, number])[]

/** The air knots' cases: no flags read; flags with every enemy row showing no icon (all in a vehicle); flags otherwise. */
export type AirKnotMode = 'noFlags' | 'flags' | 'flagsAllIn'

export interface ScoutCapAir {
  teams: number
  withAir: number
}

/** Shrink the rolling BR baseline toward the reference until several battles have been stored. */
const CAP_AIR_PRIOR_TEAMS = 64
const CAP_AIR_REFERENCE = 0.8

/** Recent-cap evidence for the air calibration: sample strength and change in baseline log odds. */
export function capAirFeatures({ teams, withAir }: ScoutCapAir): readonly [number, number] {
  const chance = (withAir + CAP_AIR_PRIOR_TEAMS * CAP_AIR_REFERENCE) / (teams + CAP_AIR_PRIOR_TEAMS)
  return [teams / (teams + CAP_AIR_PRIOR_TEAMS), logit(chance) - logit(CAP_AIR_REFERENCE)]
}

export type CapAirWeights = Readonly<Record<AirKnotMode, readonly [number, number]>>

/**
 * "At least one aircraft" after KNOWN_TEAM_SETUP_CALIBRATION, mapped to what
 * happened (loaded from `src/scout/scout-weights.json`).
 */
export const KNOWN_TEAM_AIR_KNOTS: Readonly<Record<AirKnotMode, ChanceKnots>> = SEED_SCOUT_WEIGHTS.knownTeam.airKnots

/** A chance through monotone knots (linear between them, flat past the ends). */
export function mapChance(chance: number, knots: ChanceKnots): number {
  if (knots.length === 0) return chance
  if (chance <= knots[0]![0]) return knots[0]![1]
  for (let i = 1; i < knots.length; i += 1) {
    const [x1, y1] = knots[i]!
    if (chance <= x1) {
      const [x0, y0] = knots[i - 1]!
      return x1 === x0 ? y1 : y0 + ((chance - x0) / (x1 - x0)) * (y1 - y0)
    }
  }
  return knots[knots.length - 1]![1]
}

/** Scales a player's options by class for the opponent's air habit (`excess`: its aircraft a battle over the mean); the unnamed share stays. */
export function weighOpponentAir(
  player: ScoutPlayerPrediction,
  excess: number,
  weights: Readonly<Partial<Record<ScoutClass, number>>>,
  classOf: (vehicleId: string) => VehicleClass,
): void {
  const scaled = (vehicles: readonly VehicleChance[]) => vehicles.map((vehicle) => {
    const cls = classOf(vehicle.vehicleId)
    return { vehicleId: vehicle.vehicleId, chance: vehicle.chance * (cls === '?' ? 1 : Math.exp((weights[cls] ?? 0) * excess)) }
  })
  const unnamed = Math.max(0, player.unseenChance - chanceSum(player.newVehicles))
  const vehicles = scaled(player.vehicles)
  const newVehicles = scaled(player.newVehicles)
  const total = chanceSum(vehicles) + chanceSum(newVehicles) + unnamed
  if (!(total > 0)) return
  const normal = (list: VehicleChance[]) => list.map((vehicle) => ({ vehicleId: vehicle.vehicleId, chance: vehicle.chance / total })).sort(byChance)
  player.vehicles = normal(vehicles)
  player.newVehicles = normal(newVehicles)
  player.unseenChance = unnamed / total + chanceSum(player.newVehicles)
}

/** Aircraft and helicopters per battle over a squadron's latest teams (any player's spawn of F or H); null — under 5 teams. */
export function opponentAir(teams: readonly { endTime: number; air: number }[]): number | null {
  const latest = [...teams].sort((a, b) => b.endTime - a.endTime).slice(0, OPPONENT_AIR_BATTLES)
  return latest.length >= 5 ? latest.reduce((sum, team) => sum + team.air, 0) / latest.length : null
}

const chanceSum = (vehicles: readonly VehicleChance[]): number => vehicles.reduce((sum, vehicle) => sum + vehicle.chance, 0)
const byChance = (a: VehicleChance, b: VehicleChance): number => b.chance - a.chance || a.vehicleId.localeCompare(b.vehicleId)

export interface KnownTeamPrediction {
  maxBr: number | null
  /** The latest battle GROUP_MIN_SHARED of these players played together, else the latest with the most of them; null — none. */
  lastTogether: { endTime: number; players: number } | null
  /** Recognised players (play chance 1), most battles at the cap first. */
  players: ScoutPlayerWithClassChances[]
  setup: ScoutSetup
  /** The enemy flags the chances are conditioned on, as their likeliest reading; null — none read, or they fit nobody. */
  flags: { icons: string[]; operatorChance: number } | null
  /** The air calibration's input: lastTogether's team spawned an aircraft or helicopter. */
  lastHadAir: boolean
}

/**
 * The enemy team is known (a scoreboard screenshot): each player's warm vehicle
 * distribution comes from regime-split linear + Cross-Option Set-MLP scoring over
 * their current-cap history, lineup cap meta, cross-BR/StatShark history,
 * squadron meta, Markov/co-play patterns, and teammate crowding/vacant-role
 * context; unseen share goes to split cold/warm-unseen Set-MLP guesses; kill
 * columns and scoreboard flags condition individual options; finally, for full
 * 8-player teams, the exact 495-state 5-class factor graph enforces the 4-air cap
 * and team-level setup coordination coherently across players, setup, and live
 * observed-vehicle updates.
 */
export function predictKnownTeam(input: KnownTeamInput): KnownTeamPrediction {
  const known = input.battles
    .filter((battle) => battle.availableAt <= input.now && battle.endTime <= input.now)
    .sort((a, b) => a.endTime - b.endTime || a.startTime - b.startTime)
  const stage = recommendedStageAt(input.stages, input.now)
  const capFrom = stage ? periodBounds(stage).from : input.now - 7 * 86_400
  const vehicleHistory = vehicleHistories(known, stage, input.now, input.battleBrOf)
  const effectiveCapSpawns = input.capSpawns
    ? blendPriorCapSpawns(input.capSpawns, input.priorCapSpawns, stage?.maxBr ?? null, input.brOf)
    : undefined
  const capShares = capClassShares(effectiveCapSpawns, input.classOf)
  const shares = classShares(known, capFrom, input.classOf, capShares)
  const ids = new Set(input.players.map((player) => player.userId))
  // The latest battle a group of them played (GROUP_MIN_SHARED), else the one with the most of them: the
  // most-players rule alone picked a battle 69 h old (median) in 2.9% of teams where a group's was 22 h old.
  let anchor: ScoutBattle | null = null
  let anchorCount = 0
  let group: ScoutBattle | null = null
  let groupCount = 0
  const groupSessionIds = new Set<string>()
  for (const battle of known) {
    const count = battle.players.filter((player) => ids.has(player.userId)).length
    if (count >= 2 && count >= anchorCount) {
      anchor = battle
      anchorCount = count
    }
    if (count >= GROUP_MIN_SHARED) {
      group = battle
      groupCount = count
      groupSessionIds.add(battle.sessionId)
    }
  }
  if (group) {
    anchor = group
    anchorCount = groupCount
  }
  const nationOf = input.nationOf
  const guessing = effectiveCapSpawns !== undefined && effectiveCapSpawns.size > 0 && nationOf !== undefined
  const info = (id: string) => ({ nation: nationOf?.(id) ?? '?', cls: input.classOf(id), br: input.brOf?.(id) ?? null })
  const warmWeights = input.weights?.vehicle ?? KNOWN_TEAM_VEHICLE_REGIME_WEIGHTS
  const warmNeural = input.weights?.vehicleNeural !== undefined
    ? input.weights.vehicleNeural
    : (input.weights?.vehicle ? null : WARM_SET_MLP)
  const newWeights = input.weights?.newVehicle ?? NEW_VEHICLE_REGIME_WEIGHTS
  const newNeural = input.weights?.newVehicleNeural !== undefined
    ? input.weights.newVehicleNeural
    : (input.weights?.newVehicle ? null : NEW_VEHICLE_SET_MLP)
  const warmLen = Array.isArray(warmWeights) ? warmWeights.length : (warmWeights as Readonly<Record<'session' | 'break', readonly number[]>>).session.length
  const newLen = Array.isArray(newWeights) ? newWeights.length : (newWeights as Readonly<Record<'cold' | 'warm', readonly number[]>>).cold.length
  const warmUsesOppAir = warmLen > 30
  const newUsesOppAir = newLen >= 42
  const tmCtx = buildTeammateContext(
    input.players.map((player) => player.userId),
    input.unknownPlayers,
    vehicleHistory,
    anchor,
    anchorCount,
    input.now,
    capShares,
    input.classOf,
  )
  const killShares = new Map<string, Record<ScoutClass, number>>()
  const players: ScoutPlayerPrediction[] = input.players.map((player, index) => {
    const own = vehicleHistory.get(player.userId) ?? []
    const background = input.backgrounds?.get(player.userId) ?? null
    const prevCap = input.previousCap?.get(player.userId)
    const isSub = tmCtx.active && tmCtx.anchorFresh && anchorCount >= GROUP_MIN_SHARED && anchorCount <= TEAM_SIZE - 1 && !tmCtx.anchorMemberSet.has(player.userId)
    const tmAir = tmCtx.active ? tmCtx.totAirEst - tmCtx.pAirEst[index]! : undefined
    const tmAA = tmCtx.active ? tmCtx.totAAEst - tmCtx.pAAEst[index]! : undefined
    const choiceCtx: VehicleChoiceContext = {
      classOf: input.classOf,
      nationOf,
      opponentAir: input.opponentAir,
      opponentCore: input.opponentCore,
      rematch: input.rematch,
      capSpawns: effectiveCapSpawns,
      sqCapSpawns: input.sqCapSpawns,
      background,
      previousCap: prevCap,
      maxBr: stage?.maxBr ?? null,
      brOf: input.brOf,
      isPremiumOf: input.isPremiumOf,
      groupSessionIds,
      playerInAnchor: tmCtx.anchorFresh && tmCtx.anchorMemberSet.has(player.userId),
      isSub,
      ...(tmCtx.active ? {
        teammateAir: tmAir,
        teammateAA: tmAA,
        vacantAir: tmCtx.vacantAir,
        vacantAA: tmCtx.vacantAA,
        anchorLost: tmCtx.anchorLost,
        anchorTeamAir: tmCtx.anchorTeamAir,
        anchorSharedFrac: tmCtx.anchorSharedFrac,
      } : {}),
    }
    const features = vehicleChoiceFeatures(own, input.now, choiceCtx)
    const chances = features ? vehicleChances(features, warmWeights, warmNeural) : { vehicles: [], unseen: 1 }
    const newVehicles = guessing && chances.unseen > 0
      ? newVehicleChances(newVehicleFeatures(
          effectiveCapSpawns!,
          background,
          new Set(features?.vehicles ?? []),
          info,
          prevCap,
          {
            maxBr: stage?.maxBr ?? null,
            brOf: input.brOf,
            lastVehicle: own[own.length - 1]?.vehicle ?? null,
            sqCapSpawns: input.sqCapSpawns,
            opponentAir: input.opponentAir,
            ...(tmCtx.active ? {
              teammateAir: tmAir,
              teammateAA: tmAA,
              isSub,
              vacantAir: tmCtx.vacantAir,
              vacantAA: tmCtx.vacantAA,
            } : {}),
          },
        ), newWeights, newNeural).vehicles
        .map((vehicle) => ({ vehicleId: vehicle.vehicleId, chance: vehicle.chance * chances.unseen }))
      : []
    const prediction: ScoutPlayerPrediction = {
      userId: player.userId,
      nick: player.nick,
      playChance: 1,
      battlesAtCap: own.length,
      vehicles: chances.vehicles,
      unseenChance: chances.unseen,
      newVehicles,
      lineup: own[own.length - 1]?.lineup ?? [],
    }
    if (input.opponentAir !== undefined && input.opponentAir !== null) {
      const explicitOpp = input.weights?.opponentAir !== undefined
      if (explicitOpp || !warmUsesOppAir || !newUsesOppAir) {
        const excess = input.opponentAir - OPPONENT_AIR_MEAN
        const oppWeights = input.weights?.opponentAir ?? OPPONENT_AIR_WEIGHTS
        if (!warmUsesOppAir || (own.length === 0 && (explicitOpp || !newUsesOppAir))) {
          weighOpponentAir(prediction, excess, oppWeights, input.classOf)
        } else if ((explicitOpp || !newUsesOppAir) && prediction.newVehicles.length > 0 && prediction.unseenChance > 0) {
          const unnamed = Math.max(0, prediction.unseenChance - chanceSum(prediction.newVehicles))
          const scaled = prediction.newVehicles.map((vehicle) => {
            const cls = input.classOf(vehicle.vehicleId)
            return { vehicleId: vehicle.vehicleId, chance: vehicle.chance * (cls === '?' ? 1 : Math.exp((oppWeights[cls] ?? 0) * excess)) }
          })
          const subTotal = chanceSum(scaled) + unnamed
          if (subTotal > 0) {
            const factor = prediction.unseenChance / subTotal
            prediction.newVehicles = scaled.map((v) => ({ vehicleId: v.vehicleId, chance: v.chance * factor })).sort(byChance)
          }
        }
      }
    }
    const columns = input.kills?.[index]
    if (columns) {
      const likelihood = killLikelihood(columns, input.killMoment ?? null, input.weights?.kills)
      weighKills(prediction, likelihood, input.classOf, shares)
      killShares.set(player.userId, weighShares(shares, likelihood))
    }
    return prediction
  })
  // The guessed new vehicles are options with their own flags; the unguessed rest stays unseen.
  const flagCapPrior = input.flags && input.flags.capFlagPrior === undefined && effectiveCapSpawns && effectiveCapSpawns.size > 0
    ? capFlagPrior(effectiveCapSpawns, input.flags.flagsOf)
    : undefined
  const posterior = input.flags
    ? conditionOnFlags(
        players.map((player) => ({
          vehicles: [...player.vehicles, ...player.newVehicles],
          unseen: Math.max(0, player.unseenChance - chanceSum(player.newVehicles)),
        })),
        input.flags,
        flagCapPrior !== undefined ? { capFlagPrior: flagCapPrior } : {},
      )
    : null
  if (posterior) {
    posterior.players.forEach((conditioned, index) => {
      const player = players[index]!
      const seen = player.vehicles.length
      player.vehicles = conditioned.vehicles.slice(0, seen).sort(byChance)
      player.newVehicles = conditioned.vehicles.slice(seen).sort(byChance)
      player.unseenChance = conditioned.unseen + chanceSum(player.newVehicles)
    })
  }
  players.sort((a, b) => b.battlesAtCap - a.battlesAtCap || a.nick.localeCompare(b.nick))
  const team = players.map((player) => ({ classChances: classChancesOf(player, input.classOf, killShares.get(player.userId) ?? shares) }))
  for (let i = 0; i < input.unknownPlayers; i += 1) {
    const columns = input.unknownKills?.[i]
    team.push({ classChances: columns
      ? weighShares(shares, killLikelihood(columns, input.killMoment ?? null, input.weights?.kills))
      : { ...shares } })
  }
  const lastHadAir = anchor?.teamCounts
    ? anchor.teamCounts.F + anchor.teamCounts.H > 0
    : (anchor?.teamAir !== undefined && anchor.teamAir !== null)
      ? anchor.teamAir > 0
      : (anchor?.players.some((player) => {
          if (!ids.has(player.userId) || !player.vehicle) return false
          const cls = input.classOf(player.vehicle)
          return cls === 'F' || cls === 'H'
        }) ?? false)
  const mode = posterior ? 'flags' : 'noFlags'
  const calibration = (input.weights?.setup ?? KNOWN_TEAM_SETUP_CALIBRATION)[mode]
  const disableGraph = input.weights?.teamPotential5 === null
    || (input.weights?.teamPotential === null && input.weights?.teamPotential5 === undefined)
  const useLegacy36Explicit = !disableGraph && input.weights?.teamPotential !== undefined && input.weights?.teamPotential5 === undefined
  const useGraph5 = !disableGraph && !useLegacy36Explicit && team.length === TEAM_SIZE
  const teamModel5 = useGraph5 ? (input.weights?.teamPotential5 ?? TEAM_POTENTIAL_5_MODEL)[mode] : null
  const teamModel36 = !disableGraph && !useGraph5 && team.length >= 6 && team.length <= 12
    ? (input.weights?.teamPotential ?? TEAM_POTENTIAL_MODEL)[mode]
    : null
  const useTeamGraph = teamModel5 !== null || teamModel36 !== null
  const sharesAt = (index: number) => killShares.get(players[index]!.userId) ?? shares
  let preJointTeam = team
  let preJointPlayers: { vehicles: VehicleChance[]; newVehicles: VehicleChance[]; unseenChance: number }[] | null = null
  let teamCtx5: TeamPotential5Context | null = null
  let teamCtx36: TeamPotentialContext | null = null
  let rawSetup: ScoutSetup
  if (teamModel5 !== null) {
    preJointTeam = team.map((entry) => ({ classChances: { ...entry.classChances } }))
    preJointPlayers = players.map((p) => ({
      vehicles: p.vehicles.map((v) => ({ ...v })),
      newVehicles: p.newVehicles.map((v) => ({ ...v })),
      unseenChance: p.unseenChance,
    }))
    teamCtx5 = buildTeamPotential5Context(
      known, anchor, anchorCount, input.now, capFrom, capShares, input.classOf,
      input.opponentAir ?? null, input.rematch?.oppAir ?? null, input.sqTeamStats, ids,
    )
    const baseDist = exactTeamDist5(preJointTeam)
    const targetDist = teamTargetDist5(baseDist, teamCtx5, teamModel5)
    applyTeamFactorGraph5(players, team, baseDist, targetDist, input.classOf, sharesAt)
    rawSetup = setupFromPlayers5(targetDist, 3)
  } else if (teamModel36 !== null) {
    preJointTeam = team.map((entry) => ({ classChances: { ...entry.classChances } }))
    preJointPlayers = players.map((p) => ({
      vehicles: p.vehicles.map((v) => ({ ...v })),
      newVehicles: p.newVehicles.map((v) => ({ ...v })),
      unseenChance: p.unseenChance,
    }))
    teamCtx36 = buildTeamPotentialContext(
      known, anchor, input.now, capFrom, capShares, input.classOf, input.opponentAir ?? null, ids,
    )
    const baseDist = teamCountDist(preJointTeam)
    const targetDist = teamTargetDist(baseDist, teamCtx36, teamModel36)
    const ratios = applyTeamFactorGraph(players, team, baseDist, targetDist, input.classOf, sharesAt)
    rawSetup = setupFromPlayers(preJointTeam, 3, ratios)
  } else {
    rawSetup = setupFromPlayers(team)
  }
  let setup = calibrateSetup(rawSetup, lastHadAir, calibration)
  const allIn = input.flags !== undefined && input.flags.seats.length > 0 && input.flags.seats.every((seat) => seat.inVehicle === IN_VEHICLE_WITHOUT_ICON)
  const airMode = posterior ? (allIn ? 'flagsAllIn' : 'flags') : 'noFlags'
  setup.airChance = mapChance(setup.airChance, (input.weights?.airKnots ?? KNOWN_TEAM_AIR_KNOTS)[airMode])
  const capWeights = input.weights?.capAir?.[airMode]
  if (capWeights && input.capAir && input.capAir.teams > 0) {
    const adjustment = dot(capWeights, capAirFeatures(input.capAir))
    if (adjustment !== 0) setup.airChance = sigmoid(logit(setup.airChance) + adjustment)
  }
  if (input.observedVehicles?.size) {
    let observed = false
    let observedAir = false
    const confirmedIndices = new Set<number>()
    const updatedBase = preJointTeam.map((entry) => ({ classChances: { ...entry.classChances } }))
    for (const [index, player] of players.entries()) {
      const vehicleId = input.observedVehicles.get(player.userId)
      if (vehicleId === undefined) continue
      const cls = input.classOf(vehicleId)
      if (cls === '?') continue
      observed = true
      observedAir ||= cls === 'F' || cls === 'H'
      confirmedIndices.add(index)
      player.observedVehicle = vehicleId
      player.vehicles = [{ vehicleId, chance: 1 }]
      player.unseenChance = 0
      player.newVehicles = []
      const classChances = { F: 0, H: 0, T: 0, L: 0, AA: 0 }
      classChances[cls] = 1
      team[index] = { classChances }
      updatedBase[index] = { classChances }
    }
    if (observed) {
      // Restore unconfirmed teammates to pre-joint marginals before re-running the factor graph
      // so confirmed units (e.g. 4 confirmed planes) propagate coherently to every remaining enemy.
      if (useTeamGraph && preJointPlayers) {
        for (let i = 0; i < players.length; i += 1) {
          if (confirmedIndices.has(i)) continue
          const prev = preJointPlayers[i]!
          players[i]!.vehicles = prev.vehicles.map((v) => ({ ...v }))
          players[i]!.newVehicles = prev.newVehicles.map((v) => ({ ...v }))
          players[i]!.unseenChance = prev.unseenChance
          team[i] = { classChances: { ...updatedBase[i]!.classChances } }
        }
        for (let i = players.length; i < team.length; i += 1) {
          team[i] = { classChances: { ...updatedBase[i]!.classChances } }
        }
      }
      let updatedRaw: ScoutSetup
      if (teamModel5 !== null && teamCtx5 !== null) {
        const baseDist = exactTeamDist5(updatedBase)
        const targetDist = teamTargetDist5(baseDist, teamCtx5, teamModel5)
        applyTeamFactorGraph5(players, team, baseDist, targetDist, input.classOf, sharesAt)
        updatedRaw = setupFromPlayers5(targetDist, 3)
      } else if (teamModel36 !== null && teamCtx36 !== null) {
        const baseDist = teamCountDist(updatedBase)
        const targetDist = teamTargetDist(baseDist, teamCtx36, teamModel36)
        const ratios = applyTeamFactorGraph(players, team, baseDist, targetDist, input.classOf, sharesAt)
        updatedRaw = setupFromPlayers(updatedBase, 3, ratios)
      } else {
        updatedRaw = setupFromPlayers(team)
      }
      const updated = calibrateSetup(updatedRaw, lastHadAir, calibration)
      // Apply the evidence's odds shift to the calibrated pre-observation chance.
      const probabilityFloor = 0.0005
      const oddsShift = logit(updated.rawAirChance, probabilityFloor) - logit(setup.rawAirChance, probabilityFloor)
      updated.airChance = observedAir ? 1 : sigmoid(logit(setup.airChance, probabilityFloor) + oddsShift)
      setup = updated
    }
  }
  // Low-prior options can become likely once their flag or class is known.
  for (const player of players) player.newVehicles = player.newVehicles.slice(0, NEW_VEHICLES_KEPT)
  return {
    maxBr: stage?.maxBr ?? null,
    lastTogether: anchor ? { endTime: anchor.endTime, players: anchorCount } : null,
    players: players.map((player, index) => ({ ...player, classChances: team[index]!.classChances })),
    setup,
    flags: posterior ? { icons: posterior.line, operatorChance: posterior.operatorChance } : null,
    lastHadAir,
  }
}
