/**
 * /scout data: squadron lookup by tag or name and the prediction for a
 * squadron's next battle (model.ts) from its stored battles. The history is
 * read in a worker task on its own read-only connection.
 */

import { createHash } from 'node:crypto'
import { recommendedStageAt, type ClanSeasonStageWindow } from '../clan-season.js'
import {
  getDbWorkerPath, getScoutCapSpawns, getScoutSquadronTags, getScoutStages, getScoutTeamRows,
  normalizePlayerSearchKey, type ScoutSessionRosterRow, type ScoutTeamRow,
} from '../db/index.js'
import type { Locale } from '../i18n/index.js'
import { recoverUnreadScoutNicksViaChar } from '../player-stats/char-identity.js'
import { runWorkerTask, transferableCopy } from '../workers/pool.js'
import { ensureUpdatedVehicleDict, vehicleInfo, type VehicleDict } from '../wrpl/vehicles.js'
import { vehicleBrOf } from '../wrpl/vehicle-ratings.js'
import {
  capFlagPrior,
  DEFAULT_OPERATOR_FLAGS_PRIOR,
  dictionaryFlagIcons,
  dictionaryFlags,
  IN_VEHICLE_WITH_ICON,
  IN_VEHICLE_WITHOUT_ICON,
  inferOperatorPriorFromAllyFlags,
  NATION_FLAG_SHARE,
  type FlagEvidence,
  type FlagSeat,
  type VehicleFlags,
} from './flag-evidence.js'
import { ensureFlagTemplates } from './flag-pack.js'
import {
  ASSIST_NO_KILL_LIKELIHOOD,
  blendPriorCapSpawns,
  CAPTURE_LIKELIHOOD,
  DEFAULT_CLASS_SHARES,
  GROUP_MIN_SHARED,
  KILL_LIKELIHOODS,
  KILL_MOMENT_UNKNOWN,
  KILL_MOMENTS,
  KNOWN_TEAM_MODEL_VERSION,
  NEW_VEHICLE_CANDIDATES,
  NEW_VEHICLES_KEPT,
  OPPONENT_AIR_BATTLES,
  OPPONENT_AIR_MEAN,
  OPPONENT_AIR_WEIGHTS,
  PRIOR_CAP_BLEND_THRESHOLD,
  ROSTER_WINDOW_SEC,
  STATSHARK_FRESH_SEC,
  TEAM_POTENTIAL_MODEL,
  TEAM_SIZE,
  opponentAir,
  periodBounds,
  playerBackground,
  predictKnownTeam,
  predictScout,
  previousCapUsage,
  stageAt,
  type KillColumns,
  type KnownTeamPrediction,
  type PlayerBackgroundRow,
  type ScoutBattle,
  type ScoutClass,
  type ScoutPrediction,
  type ScoutSquadronTeamStats,
  type ScoutStage,
} from './model.js'
import { activeScoutWeights, scoutWeightsHash, type ScoutWeightsBundle } from './weights-store.js'
import { priorStagePeriods } from './history.js'
import { displayedNick, type NickMatch } from './nick-match.js'
import { feedSightings, readScoutFeedCatalog, type ScoutFeed } from './feed.js'
import type { ScoutPositionsDisplay } from './position-worker.js'
import { recentScoutReplay, waitForScoutReplay } from './replay-refresh.js'
import type { RowIcon } from './row-icons.js'
import type { RowColumns } from './scoreboard-columns.js'
import type { ScoreboardReadResult } from './scoreboard-read.js'

/** A team with fewer of the squadron's players is another squadron's team with guests. */
const MIN_SQUADRON_PLAYERS = 4
const INDEX_TTL_MS = 10 * 60_000
const HISTORY_TTL_MS = 30_000

export const squadronCore = (tag: string): string => tag.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase()

export interface ScoutSquadron {
  core: string
  /** Decorated tags seen in replays and on the leaderboard (SQL filters). */
  tags: string[]
  /** The tag to show: the leaderboard's, else the first seen in replays. */
  displayTag: string
  name: string | null
  /** Leaderboard place; null — not on it. */
  position: number | null
  inReplays: boolean
}

let index: { builtAt: number; squadrons: Map<string, ScoutSquadron> } | null = null

function squadronIndex(): Map<string, ScoutSquadron> {
  if (index && Date.now() - index.builtAt < INDEX_TTL_MS) return index.squadrons
  const { battleTags, clans } = getScoutSquadronTags()
  const squadrons = new Map<string, ScoutSquadron>()
  const entry = (tag: string): ScoutSquadron | null => {
    const core = squadronCore(tag)
    if (core === '') return null
    let squadron = squadrons.get(core)
    if (!squadron) {
      squadron = { core, tags: [], displayTag: tag, name: null, position: null, inReplays: false }
      squadrons.set(core, squadron)
    }
    if (!squadron.tags.includes(tag)) squadron.tags.push(tag)
    return squadron
  }
  for (const clan of clans) {
    const squadron = entry(clan.tag)
    if (!squadron) continue
    squadron.displayTag = clan.tag
    squadron.name = clan.name
    squadron.position = clan.position
  }
  for (const tag of battleTags) {
    const squadron = entry(tag)
    if (squadron) squadron.inReplays = true
  }
  index = { builtAt: Date.now(), squadrons }
  return squadrons
}

/**
 * Squadrons matching a tag or name: the exact tag first, then tag and name
 * prefixes, then the rest; within a rank, squadrons with replays and a better
 * leaderboard place first.
 */
export function findSquadrons(query: string, limit = 25): ScoutSquadron[] {
  const core = squadronCore(query)
  const text = normalizePlayerSearchKey(query.trim())
  const ranked: { squadron: ScoutSquadron; rank: number }[] = []
  for (const squadron of squadronIndex().values()) {
    const name = squadron.name === null ? '' : normalizePlayerSearchKey(squadron.name)
    let rank: number
    if (core !== '' && squadron.core === core) rank = 0
    else if ((core !== '' && squadron.core.startsWith(core)) || (text !== '' && name.startsWith(text))) rank = 1
    else if ((core !== '' && squadron.core.includes(core)) || (text !== '' && name.includes(text))) rank = 2
    else if (core === '' && text === '') rank = 3
    else continue
    ranked.push({ squadron, rank })
  }
  ranked.sort((a, b) =>
    a.rank - b.rank
    || Number(b.squadron.inReplays) - Number(a.squadron.inReplays)
    || (a.squadron.position ?? Number.MAX_SAFE_INTEGER) - (b.squadron.position ?? Number.MAX_SAFE_INTEGER)
    || a.squadron.core.localeCompare(b.squadron.core))
  return ranked.slice(0, limit).map((item) => item.squadron)
}

function scoutLineup(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown
    if (Array.isArray(parsed)) return parsed.filter((value): value is string => typeof value === 'string')
  } catch {
    // A broken lineup leaves the player's spawn usable.
  }
  return []
}

export interface SessionTeamSummary {
  air: number
  aa: number
  counts: Record<ScoutClass, number>
  core: string
  players: number
  teamWon: number
}

/** Summarises compact two-team session rosters into per-team 5-class counts, air, AA and majority squadron core. */
export function summarizeSessionRosters(
  rosters: readonly ScoutSessionRosterRow[],
  vehicles: VehicleDict,
): Map<string, SessionTeamSummary> {
  const byKey = new Map<string, { air: number; aa: number; counts: Record<ScoutClass, number>; players: number; teamWon: number; cores: Map<string, number> }>()
  for (const row of rosters) {
    const key = `${row.sessionId}:${row.team}`
    let entry = byKey.get(key)
    if (!entry) {
      entry = { air: 0, aa: 0, counts: { F: 0, H: 0, T: 0, L: 0, AA: 0 }, players: 0, teamWon: row.teamWon, cores: new Map() }
      byKey.set(key, entry)
    }
    entry.players += 1
    if (row.vehicle) {
      const cls = vehicleInfo(vehicles, row.vehicle).cls
      if (cls !== '?') entry.counts[cls] += 1
      if (cls === 'F' || cls === 'H') entry.air += 1
      else if (cls === 'AA') entry.aa += 1
    }
    const core = squadronCore(row.clanTag)
    if (core !== '') entry.cores.set(core, (entry.cores.get(core) ?? 0) + 1)
  }
  const out = new Map<string, SessionTeamSummary>()
  for (const [key, entry] of byKey) {
    let bestCore = ''
    let bestCount = 0
    for (const [core, count] of entry.cores) {
      if (count > bestCount) { bestCore = core; bestCount = count }
    }
    out.set(key, { air: entry.air, aa: entry.aa, counts: entry.counts, core: bestCore, players: entry.players, teamWon: entry.teamWon })
  }
  return out
}

/** Summarises an enemy squadron's current-cap rows into vehicle spawn counts and team-level style stats. */
export function summarizeEnemySquadronCap(
  rows: readonly ScoutTeamRow[],
  vehicles: VehicleDict,
  nowSec: number,
  capFrom: number,
  position: number | null,
): { sqCapSpawns: Map<string, number>; sqTeamStats: ScoutSquadronTeamStats } {
  const sqCapSpawns = new Map<string, number>()
  const teams = new Map<string, { endTime: number; players: number; air: number; won: boolean | null }>()
  for (const row of rows) {
    const endTime = row.startTime + row.durationSec
    if (row.startTime < capFrom || endTime > nowSec || row.ingestedAt > nowSec) continue
    if (row.vehicle) sqCapSpawns.set(row.vehicle, (sqCapSpawns.get(row.vehicle) ?? 0) + 1)
    const key = `${row.sessionId}:${row.team}`
    let entry = teams.get(key)
    if (!entry) {
      entry = { endTime, players: 0, air: 0, won: row.won ?? null }
      teams.set(key, entry)
    }
    entry.players += 1
    if (row.vehicle) {
      const cls = vehicleInfo(vehicles, row.vehicle).cls
      if (cls === 'F' || cls === 'H') entry.air += 1
    }
  }
  const completed = [...teams.values()]
    .filter((team) => team.players >= 6)
    .sort((a, b) => a.endTime - b.endTime)
  const recent = completed.slice(-20)
  let air0Rate = 0
  let air4Rate = 0
  let airMean: number | null = null
  if (recent.length >= 3) {
    let airSum = 0
    let air0 = 0
    let air4 = 0
    for (const team of recent) {
      const scaled = (team.air * TEAM_SIZE) / team.players
      airSum += scaled
      const rounded = Math.round(scaled)
      if (rounded === 0) air0 += 1
      else if (rounded >= 4) air4 += 1
    }
    air0Rate = air0 / recent.length
    air4Rate = air4 / recent.length
    airMean = airSum / recent.length
  }
  const lossStreak2 = completed.length >= 2
    && completed[completed.length - 1]!.won === false
    && completed[completed.length - 2]!.won === false
  return {
    sqCapSpawns,
    sqTeamStats: {
      air0Rate,
      air4Rate,
      airMean,
      lossStreak2,
      isTop20: position !== null && position <= 20,
    },
  }
}

/** Finds the latest meeting within 3 h between the own squadron (`allyRows`) and `enemyCore`. */
export function findRecentRematch(
  allyRows: readonly ScoutTeamRow[],
  sessionSummaries: ReadonlyMap<string, SessionTeamSummary>,
  enemyCore: string,
  nowSec: number,
): { oppAir: number; won: boolean | null } | null {
  if (enemyCore === '') return null
  const cutoff = nowSec - 3 * 3600
  const seen = new Set<string>()
  let latest: { endTime: number; oppAir: number; won: boolean | null } | null = null
  for (const row of allyRows) {
    const endTime = row.startTime + row.durationSec
    if (endTime > nowSec || row.ingestedAt > nowSec || endTime < cutoff) continue
    const allyKey = `${row.sessionId}:${row.team}`
    if (seen.has(allyKey)) continue
    seen.add(allyKey)
    const enemyTeam = row.team === 1 ? 2 : 1
    const enemySummary = sessionSummaries.get(`${row.sessionId}:${enemyTeam}`)
    const allySummary = sessionSummaries.get(allyKey)
    if (!enemySummary || !allySummary || enemySummary.core !== enemyCore) continue
    if (!latest || endTime > latest.endTime) {
      latest = {
        endTime,
        oppAir: allySummary.air,
        won: enemySummary.teamWon > 0 ? enemySummary.teamWon === enemyTeam : null,
      }
    }
  }
  return latest ? { oppAir: latest.oppAir, won: latest.won } : null
}

/** Battles from rows, one per team with at least `minPlayers` of the rows' players (a squadron: MIN_SQUADRON_PLAYERS). */
export function scoutBattlesFromRows(
  rows: readonly ScoutTeamRow[],
  minPlayers = MIN_SQUADRON_PLAYERS,
  sessionSummaries?: ReadonlyMap<string, SessionTeamSummary>,
): ScoutBattle[] {
  const teams = new Map<string, ScoutBattle & { players: ScoutBattle['players'][number][] }>()
  for (const row of rows) {
    const key = `${row.sessionId}:${row.team}`
    let battle = teams.get(key)
    if (!battle) {
      const ownSummary = sessionSummaries?.get(key)
      const oppSummary = sessionSummaries?.get(`${row.sessionId}:${row.team === 1 ? 2 : 1}`)
      battle = {
        sessionId: row.sessionId,
        startTime: row.startTime,
        ...(row.gameVersion ? { gameVersion: row.gameVersion } : {}),
        endTime: row.startTime + row.durationSec,
        availableAt: row.ingestedAt,
        players: [],
        ...(row.won !== undefined ? { won: row.won } : {}),
        ...(oppSummary ? { oppAir: oppSummary.air, oppCore: oppSummary.core || null } : {}),
        ...(ownSummary && ownSummary.players >= 6 ? { teamAir: ownSummary.air, teamAA: ownSummary.aa } : {}),
        ...(ownSummary && ownSummary.players === TEAM_SIZE ? { teamCounts: ownSummary.counts } : {}),
      }
      teams.set(key, battle)
    }
    battle.players.push({
      userId: row.userId,
      nick: row.nick,
      vehicle: row.vehicle,
      lineup: scoutLineup(row.vehicles),
      ...(row.diedNoKills !== undefined ? { diedNoKills: row.diedNoKills } : {}),
      ...(row.hotHand !== undefined ? { hotHand: row.hotHand } : {}),
      ...(row.airKill !== undefined ? { airKill: row.airKill } : {}),
    })
  }
  return [...teams.values()]
    .filter((battle) => battle.players.length >= minPlayers)
    .sort((a, b) => a.endTime - b.endTime)
}

interface ScoutHistory {
  battles: ScoutBattle[]
  stages: ClanSeasonStageWindow[]
  capSpawns: [string, number][]
  priorCapSpawns: [string, number][]
}

const historyCache = new Map<string, { builtAt: number; value: Promise<ScoutHistory> }>()

/** The squadron's battles of the roster window; concurrent and repeated calls within HISTORY_TTL_MS share one read. */
export function loadScoutHistory(squadron: ScoutSquadron, nowSec: number): Promise<ScoutHistory> {
  const cached = historyCache.get(squadron.core)
  if (cached && Date.now() - cached.builtAt < HISTORY_TTL_MS) return cached.value
  const fromTs = nowSec - ROSTER_WINDOW_SEC - 86_400
  const toTs = nowSec + 1
  const dbPath = getDbWorkerPath()
  const value: Promise<ScoutHistory> = (dbPath === null
    ? Promise.resolve().then(() => {
        const rows = getScoutTeamRows(squadron.tags, fromTs, toTs, undefined, toTs)
        const stages = getScoutStages()
        const stage = recommendedStageAt(stages, nowSec)
        const capFrom = stage ? periodBounds(stage).from : nowSec - 7 * 86_400
        const capSpawns = capFrom < toTs ? getScoutCapSpawns(capFrom, toTs) : []
        let capTotal = 0
        for (const [, count] of capSpawns) capTotal += count
        const priorCapSpawns: [string, number][] = []
        if (stage && capTotal < PRIOR_CAP_BLEND_THRESHOLD) {
          const merged = new Map<string, number>()
          for (const period of priorStagePeriods(stages, stage, toTs)) {
            const w = period.exact ? 1 : 0.6
            for (const [vid, cnt] of getScoutCapSpawns(period.from, period.to, undefined, toTs)) {
              merged.set(vid, (merged.get(vid) ?? 0) + cnt * w)
            }
          }
          priorCapSpawns.push(...merged)
        }
        return { rows, stages, capSpawns, priorCapSpawns }
      })
    : runWorkerTask(
      { kind: 'read-scout-history', input: { dbPath, tags: squadron.tags.slice(0, 8), fromTs, toTs } },
      { priority: 'interactive', timeoutMs: 20_000 },
    )).then(({ rows, stages, capSpawns, priorCapSpawns }) => ({ battles: scoutBattlesFromRows(rows), stages, capSpawns, priorCapSpawns }))
  historyCache.set(squadron.core, { builtAt: Date.now(), value })
  value.catch(() => {
    if (historyCache.get(squadron.core)?.value === value) historyCache.delete(squadron.core)
  })
  for (const [key, item] of historyCache) if (Date.now() - item.builtAt >= HISTORY_TTL_MS) historyCache.delete(key)
  return value
}

/** A nickname as typed: case, spaces and the platform suffix ("@psn", "@live") ignored. */
export const nickKey = (nick: string): string => normalizePlayerSearchKey(nick.trim().replace(/@\w+$/u, ''))

/** Recent players of the squadron, most recent first (the `player` option's suggestions). */
export function recentNicks(battles: readonly ScoutBattle[]): string[] {
  const seen = new Set<string>()
  const nicks: string[] = []
  for (let i = battles.length - 1; i >= 0; i -= 1) {
    for (const player of battles[i]!.players) {
      if (seen.has(player.userId)) continue
      seen.add(player.userId)
      nicks.push(player.nick)
    }
  }
  return nicks
}

export interface ScoutReport {
  squadron: ScoutSquadron
  prediction: ScoutPrediction
  /** Battles of the squadron in the roster window. */
  battleCount: number
  /** The hint as typed; matched — it named one of the squadron's players. */
  hint: { nick: string; matched: boolean } | null
  vehicles: VehicleDict
  now: number
}

/** Eligibility is fixed at the forecast time. Each earlier spawn retains its own patch rating. */
export function scoutVehicleRatings(vehicles: VehicleDict, at?: number) {
  const forecast = vehicleBrOf(vehicles, at)
  return {
    brOf: (id: string) => forecast(id) ?? null,
    battleBrOf: (battle: Pick<ScoutBattle, 'startTime' | 'gameVersion'>) => vehicleBrOf(vehicles, battle.startTime, battle.gameVersion),
  }
}

export async function buildScoutReport(squadron: ScoutSquadron, hintNick: string | null, nowSec = Math.floor(Date.now() / 1000)): Promise<ScoutReport> {
  const [history, vehicles] = await Promise.all([loadScoutHistory(squadron, nowSec), ensureUpdatedVehicleDict('interactive')])
  let hintUserId: string | undefined
  if (hintNick !== null && hintNick.trim() !== '') {
    const key = nickKey(hintNick)
    for (let i = history.battles.length - 1; i >= 0 && hintUserId === undefined; i -= 1) {
      hintUserId = history.battles[i]!.players.find((player) => nickKey(player.nick) === key)?.userId
    }
  }
  const bundle = activeScoutWeights()
  const prediction = predictScout({
    battles: history.battles,
    now: nowSec,
    stages: history.stages,
    classOf: (id) => vehicleInfo(vehicles, id).cls,
    nationOf: (id) => vehicleInfo(vehicles, id).country,
    ...scoutVehicleRatings(vehicles),
    isPremiumOf: (id) => vehicleInfo(vehicles, id).modificationsIncluded === true,
    capSpawns: new Map(history.capSpawns),
    priorCapSpawns: history.priorCapSpawns.length > 0 ? new Map(history.priorCapSpawns) : undefined,
    isTop20: squadron.position !== null && squadron.position <= 20,
    hintUserId: hintNick !== null && hintNick.trim() !== '' ? (hintUserId ?? '') : undefined,
    weights: {
      roster: bundle.squadron.roster,
      vehicle: bundle.squadron.vehicle,
      newVehicle: bundle.knownTeam.newVehicle,
      newVehicleNeural: bundle.knownTeam.newVehicleNeural,
      teamPotential5: bundle.squadron.teamPotential5,
      setup: bundle.squadron.setup,
      airKnots: bundle.squadron.airKnots,
    },
  })
  return {
    squadron,
    prediction,
    battleCount: history.battles.length,
    hint: hintNick !== null && hintNick.trim() !== '' ? { nick: hintNick.trim(), matched: hintUserId !== undefined } : null,
    vehicles,
    now: nowSec,
  }
}

/** Players matched against a screenshot: everyone seen in the last 120 days (a squadron player can pause for months). */
const IMAGE_CANDIDATE_WINDOW_SEC = 120 * 86_400
/** Vehicle history of the recognised players: the current BR period at most (a week plus the switch delay). */
const IMAGE_HISTORY_WINDOW_SEC = 9 * 86_400
/** Their battles at any cap the new-vehicle guess reads (nations, classes, vehicles seen): the candidate window. */
const IMAGE_BACKGROUND_WINDOW_SEC = IMAGE_CANDIDATE_WINDOW_SEC
/** The own squadron's battles its air habit is read from (opponentAir takes the latest 20 teams). */
const ALLY_AIR_WINDOW_SEC = 14 * 86_400
/** An own-squadron team counts for the habit with this many of its players (a team of 8, guests aside). */
const ALLY_MIN_ROWS = 6
/** Stop waiting for StatShark when the screenshot is too old for another update. */
const STATSHARK_WAIT_MS = 3 * 60_000
/** Bump when screenshot evidence changes without changing the model bundle format. */
const IMAGE_PREDICTION_EVIDENCE_VERSION = 2

/** StatShark refreshes for /scout pictures (src/index.ts wraps the lazy StatShark service). */
export interface ScoutStatSharkSource {
  /** Null when nothing was queued. True after a usable snapshot has been saved. */
  refresh(userId: string): Promise<boolean> | null
}

export interface ScoutImageReport {
  /** The enemy squadron (most recognised players' tag); null — not in the index. */
  squadron: ScoutSquadron | null
  /** The own team's squadron as read (left side). */
  allySquadron: ScoutSquadron | null
  prediction: KnownTeamPrediction
  recognised: number
  /** The player guessed behind an anonymiser name (src/scout/anonymous.ts), as the text read there; in prediction.players. */
  anonymous: { userId: string; nick: string; fakeName: string } | null
  /** All players guessed behind anonymiser names when two or more are recovered. */
  anonymousGuesses?: { userId: string; nick: string; fakeName: string }[] | undefined
  unread: string[]
  /** Includes visually occupied rows without OCR text. */
  unreadCount?: number
  /**
   * Flags read above the enemy team (the chances use them when they fit:
   * prediction.flags), and the enemy rows with an icon, whose players show
   * none: not spawned yet or destroyed (row-icons.ts); null — the icon column
   * is not in the picture.
   */
  enemyFlags: { read: number; rowsWithout: number | null }
  /** Enemies with StatShark battles in their guesses and whether refreshes are still pending. */
  statShark: { players: number; pending: boolean }
  lateReplay?: string
  feedMatches?: number
  positions?: ScoutPositionsDisplay
  positionContextMissing?: boolean
  vehicles: VehicleDict
  now: number
}

export type ScoutImageOutcome =
  /** Rebuild for a newly committed prior replay or once the StatShark checks settle. */
  | { kind: 'report'; report: ScoutImageReport; read: ScoreboardReadResult; update: AsyncIterable<ScoutImageReport> | null }
  | { kind: 'no-table' | 'no-players'; read: ScoreboardReadResult }
  | { kind: 'one-side'; read: ScoreboardReadResult; squadron: ScoutSquadron | null }

/** The squadron most matches stand under on the screenshot. */
function majoritySquadron(matches: readonly NickMatch[]): ScoutSquadron | null {
  const counts = new Map<string, number>()
  for (const match of matches) {
    if (match.squadron !== '') counts.set(match.squadron, (counts.get(match.squadron) ?? 0) + 1)
  }
  const core = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0]
  return core === undefined ? null : squadronIndex().get(core) ?? null
}

const vehicleFlags = new WeakMap<VehicleDict, (vehicleId: string) => VehicleFlags | null>()

/** The flags the reader may see: the dictionary's nations and operators; null — every template (a dictionary built before operators were kept). */
function flagIconsOf(vehicles: VehicleDict): string[] | null {
  return Object.values(vehicles).some((info) => info.operator !== undefined) ? dictionaryFlagIcons(vehicles) : null
}

/**
 * The enemy rows as flag seats (flag-evidence.ts): the recognised players
 * (`enemies` order), then the rows nobody was recognised in. The game lists
 * flags in the order of user ids compared as text, which the rows follow while
 * scores tie: when the recognised rows stand in that order every row keeps its
 * place on screen, otherwise the unrecognised rows may stand anywhere.
 */
export function enemySeats(
  enemies: readonly { userId: string; row: number }[],
  unreadRows: readonly number[],
  icons: readonly (RowIcon | null)[] | null,
  columns?: readonly (RowColumns | null)[] | null,
): FlagSeat[] {
  const byId = [...enemies].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0))
  const tied = byId.every((enemy, i) => i === 0 || byId[i - 1]!.row < enemy.row)
  const rank = new Map(byId.map((enemy, i) => [enemy, i]))
  // In one-life squadron battles, a row with >= 1 death is already destroyed and shows no flag even if the icon column was cropped out.
  const inVehicle = (row: number): number | null => {
    if (icons !== null) return icons[row] ? IN_VEHICLE_WITH_ICON : IN_VEHICLE_WITHOUT_ICON
    return (columns?.[row]?.deaths ?? 0) > 0 ? IN_VEHICLE_WITH_ICON : null
  }
  return [
    ...enemies.map((enemy) => ({ place: tied ? enemy.row : rank.get(enemy)!, inVehicle: inVehicle(enemy.row) })),
    ...unreadRows.map((row) => ({ place: tied ? row : null, inVehicle: inVehicle(row) })),
  ]
}

/** OCR can miss a whole name even when the eight-row board shows that player's status or stats. */
export function enemyPredictionUnreadRows(
  enemies: readonly { row: number }[],
  unreadRows: readonly number[],
  read: Pick<ScoreboardReadResult, 'rows' | 'enemyIcons' | 'enemyColumns'>,
): readonly number[] {
  if (read.rows !== TEAM_SIZE) return unreadRows
  const represented = new Set([...enemies.map(({ row }) => row), ...unreadRows])
  const extra: number[] = []
  for (let row = 0; row < TEAM_SIZE; row++) {
    if (represented.has(row)) continue
    const columns = read.enemyColumns?.[row]
    // A row icon or several readable stat cells establish a seat without an OCR name.
    if (read.enemyIcons?.[row] || (columns && Object.values(columns).filter(value => value !== null).length >= 3)) {
      extra.push(row)
    }
  }
  return extra.length ? [...unreadRows, ...extra] : unreadRows
}

/** The own squadron's aircraft and helicopters per battle over its latest teams (its rows: getScoutTeamRows). */
export function allyAir(rows: readonly ScoutTeamRow[], vehicles: VehicleDict): number | null {
  const teams = new Map<string, { endTime: number; players: number; air: number }>()
  for (const row of rows) {
    const key = `${row.sessionId}:${row.team}`
    let team = teams.get(key)
    if (!team) teams.set(key, (team = { endTime: row.startTime + row.durationSec, players: 0, air: 0 }))
    team.players += 1
    const cls = row.vehicle ? vehicleInfo(vehicles, row.vehicle).cls : '?'
    if (cls === 'F' || cls === 'H') team.air += 1
  }
  return opponentAir([...teams.values()].filter((team) => team.players >= ALLY_MIN_ROWS))
}

function scoutVehicleRows(
  rows: readonly ScoutTeamRow[],
  stages?: readonly ScoutStage[],
): Map<string, PlayerBackgroundRow[]> {
  const players = new Map<string, PlayerBackgroundRow[]>()
  for (const row of rows) {
    const history = players.get(row.userId) ?? []
    history.push({
      vehicle: row.vehicle,
      lineup: scoutLineup(row.vehicles),
      startTime: row.startTime,
      cap: stages ? (stageAt(stages, row.startTime)?.maxBr ?? null) : null,
    })
    players.set(row.userId, history)
  }
  return players
}

/** A scoreboard screenshot to the enemy's likely vehicles; OCR and reads run in workers. */
export async function scoutFromImage(
  image: Uint8Array,
  nowSec = Math.floor(Date.now() / 1000),
  statShark: ScoutStatSharkSource | null = null,
  feed: ScoutFeed | null = null,
  updateSignal?: AbortSignal,
  locale: Locale = 'en',
  forecastPositions = true,
): Promise<ScoutImageOutcome> {
  const dbPath = getDbWorkerPath()
  if (dbPath === null) throw new Error('/scout pictures need a file database')
  const buffer = transferableCopy(image)
  const [templates, vehicles] = await Promise.all([ensureFlagTemplates('interactive'), ensureUpdatedVehicleDict('interactive')])
  const read = await runWorkerTask(
    {
      kind: 'read-scoreboard-image',
      input: {
        dbPath,
        image: buffer,
        fromTs: nowSec - IMAGE_CANDIDATE_WINDOW_SEC,
        flags: templates,
        flagIcons: templates ? flagIconsOf(vehicles) : null,
      },
    },
    { priority: 'interactive', timeoutMs: 60_000, transferList: [buffer] },
  )
  if (read.status === 'no-table' || read.status === 'no-players') return { kind: read.status, read }
  if (read.status === 'one-side') return { kind: 'one-side', read, squadron: majoritySquadron(read.oneSide) }
  if (read.enemies.length === 0) return { kind: 'no-players', read }
  const catalog = feed?.lines.length ? await readScoutFeedCatalog() : null
  const observedVehicles = feed && catalog ? feedSightings(feed, read, catalog) : undefined
  let flagsOf = vehicleFlags.get(vehicles)
  if (!flagsOf) vehicleFlags.set(vehicles, (flagsOf = dictionaryFlags(vehicles)))
  const enemyFlags = read.flags?.enemies ?? []
  const enemySquadron = majoritySquadron(read.enemies)
  const allySquadron = majoritySquadron(read.allies)
  const missionLines = read.missionLines ?? []
  const localMap = feed?.map ?? null
  const info = (id: string) => {
    const vehicle = vehicleInfo(vehicles, id)
    return { nation: vehicle.country, cls: vehicle.cls }
  }
  // The players' rows (any cap) and StatShark battles are read again for the update.
  const build = async (lateSessionId?: string): Promise<ScoutImageReport> => {
    // Fast bounded Nick Server / console external-ID recovery for unread enemy rows
    // (e.g. recently renamed or console accounts absent from local replay history).
    const charRecovered = read.unread.length > 0
      ? await recoverUnreadScoutNicksViaChar(read.unread, 2_000)
      : []
    const charRecoveredIndices = new Set(charRecovered.map((entry) => entry.index))
    const baseEnemies: { userId: string; nick: string; row: number }[] = [
      ...read.enemies,
      ...charRecovered
        .filter((entry) => !read.enemies.some((existing) => existing.userId === entry.userId))
        .map((entry) => ({ userId: entry.userId, nick: entry.nick, row: read.unreadRows[entry.index]! })),
    ]
    const remainingUnread = read.unread.filter((_, index) => !charRecoveredIndices.has(index))
    const remainingUnreadRows = read.unreadRows.filter((_, index) => !charRecoveredIndices.has(index))

    const enemyTags = enemySquadron?.tags.slice(0, 8) ?? []
    const {
      anonymous, recovered, rows, stages, capSpawns, priorCapSpawns, previousCapRows,
      statShark: shark, allyRows, enemySqRows, sessionRosters,
    } = await runWorkerTask(
      {
        kind: 'read-scout-players',
        input: {
          dbPath,
          userIds: baseEnemies.map((m) => m.userId),
          fromTs: nowSec - IMAGE_BACKGROUND_WINDOW_SEC,
          toTs: nowSec + 1,
          lateSessionId,
          allyTags: allySquadron?.tags.slice(0, 8) ?? [],
          allyFromTs: nowSec - ALLY_AIR_WINDOW_SEC,
          enemyTags,
          recognisedRows: baseEnemies.map((m) => ({ userId: m.userId, row: m.row })),
          unreadRows: remainingUnreadRows,
          anonymous: { tags: enemyTags, unread: remainingUnread },
        },
      },
      { priority: 'interactive', timeoutMs: 20_000 },
    )
    // Recovered players (anonymous fake names and 1-unread OCR misses) take their unread rows' places.
    const allRecovered = recovered.length > 0
      ? recovered
      : (anonymous ? [{ ...anonymous, kind: 'anonymous' as const }] : [])
    const recoveredIndices = new Set(allRecovered.map((entry) => entry.index))
    const enemies: { userId: string; nick: string; row: number }[] = [...baseEnemies]
    for (const entry of allRecovered) {
      enemies.push({ userId: entry.userId, nick: entry.nick, row: remainingUnreadRows[entry.index]! })
    }
    const anonymousGuesses = allRecovered
      .filter((entry) => entry.kind === 'anonymous')
      .map((entry) => ({ userId: entry.userId, nick: entry.nick, fakeName: remainingUnread[entry.index]! }))
    const ocrRecoveredCount = allRecovered.filter((entry) => entry.kind === 'ocr').length
    const unread = remainingUnread.filter((_, index) => !recoveredIndices.has(index))
    const unreadRows = enemyPredictionUnreadRows(enemies,
      remainingUnreadRows.filter((_, index) => !recoveredIndices.has(index)), read)
    const enemyRows = [...enemies.map(({ row }) => row), ...unreadRows]
    const capSpawnsMap = new Map(capSpawns)
    const priorCapSpawnsMap = priorCapSpawns.length > 0 ? new Map(priorCapSpawns) : undefined
    const lateReplay = rows.find((row) => row.ingestedAt > nowSec)
    const stage = recommendedStageAt(stages, nowSec)
    const { brOf, battleBrOf } = scoutVehicleRatings(vehicles, nowSec)
    const flagPrior = enemyFlags.length > 0
      ? capFlagPrior(blendPriorCapSpawns(capSpawnsMap, undefined, stage?.maxBr ?? null, brOf), flagsOf) : null
    const allyFlagReadings = (read.flags?.allies ?? []).map((flag) => flag.candidates.map(({ icon, likelihood }) => ({ icon, likelihood })))
    const operatorPrior = allyFlagReadings.length > 0
      ? inferOperatorPriorFromAllyFlags(allyFlagReadings, flagPrior)
      : undefined
    const flags: FlagEvidence | undefined = enemyFlags.length > 0
      ? {
          flags: enemyFlags.map((flag) => flag.candidates.map(({ icon, likelihood }) => ({ icon, likelihood }))),
          seats: enemySeats(enemies, unreadRows, read.enemyIcons, read.enemyColumns),
          flagsOf,
          operatorPrior,
          capFlagPrior: flagPrior,
        }
      : undefined
    const history = lateReplay
      ? rows.map((row) => row.ingestedAt > nowSec ? { ...row, ingestedAt: nowSec } : row)
      : rows
    const capFrom = stage ? periodBounds(stage).from : nowSec - 7 * 86_400
    const rowsOf = scoutVehicleRows(history, stages)
    const classOf = (id: string) => vehicleInfo(vehicles, id).cls
    const isPremiumOf = (id: string) => vehicleInfo(vehicles, id).modificationsIncluded === true
    const priorCap = new Map([...scoutVehicleRows(previousCapRows)].map(([userId, past]) => [userId, previousCapUsage(past, classOf)]))
    const sharkOf = new Map(shark.map((entry) => [entry.userId, {
      battles: new Map(entry.vehicles),
      rbBattles: entry.rbVehicles && entry.rbVehicles.length > 0 ? new Map(entry.rbVehicles) : null,
      fresh: nowSec - entry.fetchedAt <= STATSHARK_FRESH_SEC,
    }]))
    const columnsAt = (row: number): KillColumns | null => {
      const columns = read.enemyColumns?.[row]
      return columns ? { air: columns.air, ground: columns.ground, captures: columns.captures, assists: columns.assists } : null
    }
    const sessionSummaries = summarizeSessionRosters(sessionRosters, vehicles)
    const validAllyRows = allyRows.filter((row) => row.ingestedAt <= nowSec && row.startTime + row.durationSec <= nowSec)
    const rematch = enemySquadron ? findRecentRematch(validAllyRows, sessionSummaries, enemySquadron.core, nowSec) : null
    const { sqCapSpawns, sqTeamStats } = enemySqRows.length > 0
      ? summarizeEnemySquadronCap(enemySqRows, vehicles, nowSec, capFrom, enemySquadron?.position ?? null)
      : { sqCapSpawns: undefined, sqTeamStats: undefined }
    const bundle = activeScoutWeights()
    const prediction = predictKnownTeam({
      players: enemies.map((m) => ({ userId: m.userId, nick: displayedNick(m.nick) })),
      unknownPlayers: unreadRows.length,
      battles: scoutBattlesFromRows(history.filter((row) => row.startTime >= nowSec - IMAGE_HISTORY_WINDOW_SEC), 1, sessionSummaries),
      now: nowSec,
      stages,
      classOf,
      flags,
      capSpawns: capSpawnsMap,
      priorCapSpawns: priorCapSpawnsMap,
      sqCapSpawns,
      sqTeamStats,
      previousCap: priorCap,
      backgrounds: new Map(enemies.map((m) => {
        const snapshot = sharkOf.get(m.userId)
        return [m.userId, playerBackground(
          rowsOf.get(m.userId) ?? [],
          info,
          snapshot?.battles ?? null,
          snapshot?.fresh ?? false,
          { now: nowSec, targetCap: stage?.maxBr ?? null, rbBattles: snapshot?.rbBattles ?? null },
        )]
      })),
      nationOf: (id) => vehicleInfo(vehicles, id).country,
      brOf,
      battleBrOf,
      isPremiumOf,
      opponentAir: allyAir(validAllyRows, vehicles),
      opponentCore: allySquadron?.core ?? null,
      rematch,
      kills: enemies.map((m) => columnsAt(m.row)),
      unknownKills: unreadRows.map(columnsAt),
      observedVehicles,
      weights: {
        vehicle: bundle.knownTeam.vehicle,
        vehicleNeural: bundle.knownTeam.vehicleNeural,
        newVehicle: bundle.knownTeam.newVehicle,
        newVehicleNeural: bundle.knownTeam.newVehicleNeural,
        teamPotential5: bundle.knownTeam.teamPotential5,
        setup: bundle.knownTeam.setup,
        airKnots: bundle.knownTeam.airKnots,
      },
    })
    return {
      squadron: enemySquadron,
      allySquadron,
      prediction,
      recognised: read.enemies.length + ocrRecoveredCount,
      anonymous: anonymousGuesses[0] ?? null,
      ...(anonymousGuesses.length > 1 ? { anonymousGuesses } : {}),
      unread,
      ...(unread.length !== unreadRows.length ? { unreadCount: unreadRows.length } : {}),
      enemyFlags: {
        read: enemyFlags.length,
        rowsWithout: read.enemyIcons && enemyRows.filter((row) => read.enemyIcons![row]).length,
      },
      statShark: { players: shark.length, pending: false },
      ...(lateReplay ? { lateReplay: lateReplay.sessionId } : {}),
      ...(feed?.lines.length ? { feedMatches: prediction.players.filter(player => player.observedVehicle).length } : {}),
      ...(forecastPositions && missionLines.length === 0 && localMap === null ? { positionContextMissing: true } : {}),
      vehicles,
      now: nowSec,
    }
  }
  const userIds = new Set(read.enemies.map((enemy) => enemy.userId).filter((id) => /^\d{1,20}$/.test(id)))
  const priorReplay = updateSignal?.aborted ? undefined : recentScoutReplay(userIds, nowSec)
  const first = await build(priorReplay)
  const updates = new Map<ScoutImageRefresh['kind'], Promise<ScoutImageRefresh>>()
  const replay = priorReplay ? null : waitForScoutReplay(userIds, nowSec, updateSignal)
  if (replay) updates.set('replay', replay.then((sessionId) => ({ kind: 'replay', sessionId })))
  if (statShark && !updateSignal?.aborted) {
    // Players without battles at this BR first: their guess leans on StatShark most.
    const queued = [...first.prediction.players]
      .sort((a, b) => a.battlesAtCap - b.battlesAtCap)
      .map((player) => {
        try {
          return statShark.refresh(player.userId)
        } catch (error) {
          console.warn('[scout] StatShark refresh not queued:', error)
          return null
        }
      })
      .filter((refresh): refresh is Promise<boolean> => refresh !== null)
    if (queued.length > 0) {
      first.statShark.pending = true
      const { firstUpdate, done } = waitForStatShark(queued, updateSignal)
      updates.set('statShark', done.then(() => ({ kind: 'statShark' })))
      if (queued.length > 1) {
        updates.set('statSharkProgress', firstUpdate.then(updated => ({ kind: 'statSharkProgress', updated })))
      }
    }
  }
  const positions = forecastPositions && (missionLines.length > 0 || localMap !== null) ? (report: ScoutImageReport) => runWorkerTask({
    kind: 'read-scout-positions',
    input: {
      dbPath, now: nowSec, br: report.prediction.maxBr, missionLines, localMap,
      squadronTags: report.squadron?.tags ?? [], players: report.prediction.players,
      expectedClasses: report.prediction.setup.expected, locale,
    },
  }, { priority: 'normal', timeoutMs: 30_000, signal: updateSignal }) : null
  const update = updates.size > 0 || positions ? refreshScoutImage(first, updates, build, priorReplay, positions, updateSignal) : null
  return { kind: 'report', read, report: first, update }
}

type ScoutImageRefresh = { kind: 'replay'; sessionId: string | null } | { kind: 'statShark' }
  | { kind: 'statSharkProgress'; updated: boolean }
  | { kind: 'positions'; key: string; value: ScoutPositionsDisplay | null }
type ScoutPositionRequest = (report: ScoutImageReport) => Promise<ScoutPositionsDisplay | null>

export function waitForStatShark(queued: Promise<boolean>[], signal?: AbortSignal) {
  const first = Promise.withResolvers<boolean>()
  const done = new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
      first.resolve(false)
    }
    const timer = setTimeout(finish, STATSHARK_WAIT_MS)
    timer.unref()
    signal?.addEventListener('abort', finish, { once: true })
    if (signal?.aborted) finish()
    void Promise.allSettled(queued.map(refresh => refresh.then(updated => {
      if (updated) first.resolve(true)
    }))).then(finish)
  })
  return { firstUpdate: first.promise, done }
}

function positionInputKey(report: ScoutImageReport): string {
  const { maxBr, players, setup } = report.prediction
  return JSON.stringify([maxBr, setup.expected, players.map(player => [player.userId, player.classChances, player.vehicles, player.newVehicles])])
}

export async function* refreshScoutImage(
  first: ScoutImageReport,
  pending: Map<ScoutImageRefresh['kind'], Promise<ScoutImageRefresh>>,
  build: (lateSessionId?: string) => Promise<ScoutImageReport>,
  replay: string | undefined,
  positions: ScoutPositionRequest | null,
  signal?: AbortSignal,
): AsyncIterable<ScoutImageReport> {
  let latest = first
  let requestedKey = ''
  const requestPositions = (): void => {
    if (!positions || signal?.aborted || pending.has('positions')) return
    const key = positionInputKey(latest)
    if (key === requestedKey) return
    requestedKey = key
    pending.set('positions', positions(latest).catch((error: unknown) => {
      if (!signal?.aborted) console.warn('[scout] could not forecast positions:', error)
      return null
    }).then(value => ({ kind: 'positions', key, value })))
  }
  requestPositions()
  // Use the newest vehicle distribution if it changed while the map was being built.
  while (pending.size > 0 && !signal?.aborted) {
    const refresh = await Promise.race(pending.values())
    pending.delete(refresh.kind)
    if (signal?.aborted) return
    if (refresh.kind === 'statShark') pending.delete('statSharkProgress')
    if (refresh.kind === 'statSharkProgress' && !refresh.updated) continue
    if (refresh.kind === 'positions') {
      if (refresh.key !== positionInputKey(latest)) {
        requestPositions()
      } else if (refresh.value) {
        latest = { ...latest, positions: refresh.value }
        yield latest
      }
      continue
    }
    if (refresh.kind === 'replay') {
      if (refresh.sessionId === null) continue
      replay = refresh.sessionId
    }
    try {
      const next = await build(replay)
      next.statShark.pending = pending.has('statShark')
      latest = latest.positions && positionInputKey(next) === positionInputKey(latest) ? { ...next, positions: latest.positions } : next
      requestPositions()
      if (!signal?.aborted) yield latest
    } catch (error) {
      console.warn('[scout] Could not rebuild the screenshot report:', error)
    }
  }
}

const modelHashes = new WeakMap<ScoutWeightsBundle, string>()

/** A short hash of the active model's weights and constants: a saved record tells which fit answered it. */
export function scoutModelHash(bundle: ScoutWeightsBundle = activeScoutWeights()): string {
  let cached = modelHashes.get(bundle)
  if (!cached) {
    cached = createHash('sha256').update(JSON.stringify([
      scoutWeightsHash(bundle), NEW_VEHICLE_CANDIDATES, NEW_VEHICLES_KEPT, OPPONENT_AIR_WEIGHTS, OPPONENT_AIR_MEAN,
      OPPONENT_AIR_BATTLES, TEAM_POTENTIAL_MODEL, DEFAULT_CLASS_SHARES,
      STATSHARK_FRESH_SEC, IN_VEHICLE_WITH_ICON, IN_VEHICLE_WITHOUT_ICON, DEFAULT_OPERATOR_FLAGS_PRIOR, NATION_FLAG_SHARE,
      KILL_LIKELIHOODS, KILL_MOMENTS, KILL_MOMENT_UNKNOWN, CAPTURE_LIKELIHOOD, ASSIST_NO_KILL_LIKELIHOOD,
      GROUP_MIN_SHARED, KNOWN_TEAM_MODEL_VERSION, IMAGE_PREDICTION_EVIDENCE_VERSION,
    ])).digest('hex').slice(0, 12)
    modelHashes.set(bundle, cached)
  }
  return cached
}

const round4 = (value: number): number => Math.round(value * 10_000) / 10_000

/**
 * What a screenshot's reply predicted, kept in its record so `npm run
 * scout:outcomes` can score it against the battle once stored: per enemy the
 * three likeliest vehicles (new — not seen from them at this cap), the setup
 * and the flags reading the chances used.
 */
export function scoutPredictionRecord(report: ScoutImageReport): Record<string, unknown> {
  const { prediction } = report
  return {
    model: scoutModelHash(),
    maxBr: prediction.maxBr,
    lastTogether: prediction.lastTogether,
    flags: prediction.flags && { icons: prediction.flags.icons, operatorChance: round4(prediction.flags.operatorChance) },
    players: prediction.players.map((player) => ({
      userId: player.userId,
      battlesAtCap: player.battlesAtCap,
      options: [...player.vehicles, ...player.newVehicles]
        .sort((a, b) => b.chance - a.chance || a.vehicleId.localeCompare(b.vehicleId))
        .slice(0, 3)
        .map((vehicle) => ({ vehicleId: vehicle.vehicleId, chance: round4(vehicle.chance), new: player.newVehicles.includes(vehicle) })),
      unseenChance: round4(player.unseenChance),
      ...(player.observedVehicle ? { observedVehicle: player.observedVehicle } : {}),
    })),
    unread: report.unreadCount ?? report.unread.length,
    anonymous: report.anonymous && { userId: report.anonymous.userId, fakeName: report.anonymous.fakeName },
    setup: {
      expected: Object.fromEntries(Object.entries(prediction.setup.expected).map(([cls, value]) => [cls, round4(value)])),
      compositions: prediction.setup.compositions.map((composition) => ({ counts: composition.counts, chance: round4(composition.chance) })),
      airChance: round4(prediction.setup.airChance),
    },
    statShark: report.statShark,
    ...(report.positions ? { positions: { mission: report.positions.mission, source: report.positions.source, ...report.positions.forecast } } : {}),
    ...(report.lateReplay ? { lateReplay: report.lateReplay } : {}),
    ...(report.feedMatches !== undefined ? { feedMatches: report.feedMatches } : {}),
  }
}
