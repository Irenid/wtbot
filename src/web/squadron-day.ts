import type { DatabaseSync } from 'node:sqlite'
import { getClanSeasonContext, getSiteBattleSummary, getSiteClanOfficialRatingEvents, getSquadronDayBattleIds, normalizeWtNick } from '../db/index.js'
import { battlePsr, type BattlePsrDetails } from '../wrpl/battle-psr.js'
import { teamOfSquadMarker } from '../wrpl/player-events.js'
import { plainClanTag } from '../wrpl/render-battle.js'
import { buildClanSnapshot, clanOfficialStatsAt, findClanGroup } from './clan-snapshot.js'
import {
  squadronBenchmark, squadronPlaces, squadronRatingOpportunity, squadronRosterAt, type SquadronRatingOpportunity,
} from './squadron-assessment.js'

export const SQUADRON_DAY_BATTLE_LIMIT = 500
const DAY_SEC = 86_400
const RATING_SETTLE_SEC = 14 * DAY_SEC
const RATING_POINT_LIMIT = 256

type RatingPoint = { value: number; at: number; battles: number | null; wins: number | null; place?: number }
export type SquadronDayPeriod = Pick<SquadronDay, 'fromTs' | 'toTs'> & { settleRating?: boolean }

type OfficialStats = NonNullable<ReturnType<typeof clanOfficialStatsAt>>

function ratingPoint(row: OfficialStats, place: number | null): RatingPoint {
  return { value: row.rating, at: row.capturedAt, battles: row.battles, wins: row.wins, ...(place !== null ? { place } : {}) }
}

export interface SquadronDay {
  day: string
  coreTag: string
  generatedAt: number
  fromTs: number
  toTs: number
  /** Official leaderboard readings; their timestamps expose crawl delay. */
  rating: { before: { value: number; at: number } | null; after: { value: number; at: number } | null; change: number | null }
  /** Change points for reconciling replay totals against the delayed leaderboard. */
  official?: { baseline: RatingPoint | null; snapshots: RatingPoint[]; benchmark?: { battles: number; wins: number } }
  totals: { battles: number; wins: number; losses: number; pending: number }
  battles: {
    sessionId: string
    startTime: number
    endTime: number
    won: boolean | null
    /** Sum of personal PSR changes, estimated as in battle images; never the official squadron rating. */
    psrChange: number | null
    ratingOpportunity?: SquadronRatingOpportunity
    players: { userId: string; nick: string; psrChange: number | null }[]
  }[]
  truncated: boolean
}

/** A canonical UTC calendar date, including a real calendar-day check. */
export function squadronDayStart(day: string): number | null {
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(day)) return null
  const time = Date.parse(`${day}T00:00:00Z`)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day ? time / 1_000 : null
}

/** Pure database reads; callers with a file database run this in a worker. */
export function readSquadronDay(clan: string, day: string, now: number, database?: DatabaseSync,
  period?: SquadronDayPeriod): SquadronDay | null {
  const dayStart = squadronDayStart(day)
  if (dayStart === null) throw new RangeError('Invalid UTC squadron day')
  const fromTs = period?.fromTs ?? dayStart
  const toTs = period?.toTs ?? dayStart + DAY_SEC
  if (!Number.isSafeInteger(fromTs) || !Number.isSafeInteger(toTs) || fromTs < dayStart
    || toTs > dayStart + DAY_SEC || fromTs >= toTs) throw new RangeError('Invalid squadron day period')
  const snapshot = buildClanSnapshot(database)
  const group = findClanGroup(snapshot, plainClanTag(clan))
  if (!group) return null
  const season = getClanSeasonContext(fromTs, database).season
  const seasonStart = season?.startsAt ?? Math.max(0, fromTs - 62 * DAY_SEC)
  const before = clanOfficialStatsAt(group, seasonStart, fromTs, database)
  const after = clanOfficialStatsAt(group, seasonStart, Math.min(now, period ? toTs : toTs - 1), database)
  const ownCores = new Set([group.coreTag, ...group.formerCoreTags])
  const placeAt = period?.settleRating ? squadronPlaces(ownCores, fromTs, database) : null
  const benchmark = placeAt && before && season?.active
    ? squadronBenchmark(group.coreTag, seasonStart, fromTs, before.rating, placeAt, database) : null
  const official = placeAt ? {
    baseline: before ? ratingPoint(before, placeAt(fromTs)) : null,
    snapshots: [...ownCores].flatMap(core => getSiteClanOfficialRatingEvents(
      core, fromTs, Math.min(now, toTs + RATING_SETTLE_SEC, season?.active ? season.endsAt - 1 : Infinity), RATING_POINT_LIMIT, database,
    ).events).sort((a, b) => a.capturedAt - b.capturedAt).slice(0, RATING_POINT_LIMIT)
      .map(row => ratingPoint(row, row.place ?? placeAt(row.capturedAt))),
    ...(benchmark ? { benchmark } : {}),
  } : undefined
  const roster = placeAt && before && season?.active ? squadronRosterAt(group, seasonStart, fromTs, before.rating, database) : null
  const nickByBase = new Map<string, string | null>()
  for (const nick of roster?.keys() ?? []) {
    const base = normalizeWtNick(nick)
    nickByBase.set(base, nickByBase.has(base) ? null : nick)
  }
  const ids = getSquadronDayBattleIds(group.rawTags, fromTs, Math.min(toTs, now + 1), SQUADRON_DAY_BATTLE_LIMIT + 1, database)
  const battles: SquadronDay['battles'] = []
  const ratingLineups = new Map<string, Map<string, BattlePsrDetails>>()
  for (const sessionId of ids.slice(0, SQUADRON_DAY_BATTLE_LIMIT)) {
    const summary = getSiteBattleSummary(sessionId, database)
    if (!summary) continue
    const paired = new Set(summary.players.flatMap(player => player.bot_user_id ? [player.bot_user_id] : []))
    const real = summary.players.filter(player => player.team > 0 && !player.user_id.startsWith('-')
      && !player.nick.startsWith('coop/') && !paired.has(player.user_id))
    const ownTeams = new Set(real.filter(player => ownCores.has(plainClanTag(player.clan_tag))).map(player => player.team))
    if (ownTeams.size !== 1) continue
    const ownTeam = [...ownTeams][0]!
    const ownPlayers = real.filter(player => player.team === ownTeam)
    // A random battle contains platoons and solo players, never the team's common squadron marker.
    if (!ownPlayers.every(player => teamOfSquadMarker(player.squad_id) === ownTeam)) continue
    if (ownPlayers.some(player => player.clan_tag !== '' && !ownCores.has(plainClanTag(player.clan_tag)))) continue
    const won = summary.battle.team_won > 0 ? summary.battle.team_won === ownTeam : null
    const psr = battlePsr({
      sessionId,
      startTime: summary.battle.start_time,
      duration: summary.battle.duration_sec,
      winnerTeam: summary.battle.team_won,
      players: real.map(player => ({ userId: player.user_id, name: player.slot_nick ?? player.nick, clanTag: player.clan_tag, team: player.team })),
    }, database)
    const players = ownPlayers.map(player => ({
      userId: player.user_id, nick: player.slot_nick ?? player.nick, psrChange: psr.get(player.user_id)?.change ?? null,
    }))
    if (roster && won !== null) {
      const lineup = new Map<string, BattlePsrDetails>()
      for (const player of players) {
        const nick = roster.has(player.nick) ? player.nick : nickByBase.get(normalizeWtNick(player.nick))
        const details = psr.get(player.userId)
        if (nick && details) lineup.set(nick, details)
      }
      if (lineup.size === players.length) ratingLineups.set(sessionId, lineup)
    }
    battles.push({
      sessionId,
      startTime: summary.battle.start_time,
      endTime: summary.battle.start_time + summary.battle.duration_sec,
      won,
      psrChange: players.every(player => player.psrChange !== null) ? players.reduce((sum, player) => sum + player.psrChange!, 0) : null,
      players,
    })
  }
  if (roster) {
    for (const battle of [...battles].sort((a, b) => a.endTime - b.endTime)) {
      const lineup = ratingLineups.get(battle.sessionId)
      if (!lineup) break
      battle.ratingOpportunity = squadronRatingOpportunity(roster, lineup)
    }
  }
  return {
    day, coreTag: group.coreTag, generatedAt: now, fromTs, toTs,
    ...(official ? { official } : {}),
    rating: {
      before: before ? { value: before.rating, at: before.capturedAt } : null,
      after: after ? { value: after.rating, at: after.capturedAt } : null,
      change: before && after ? after.rating - before.rating : null,
    },
    totals: {
      battles: battles.length,
      wins: battles.filter(battle => battle.won === true).length,
      losses: battles.filter(battle => battle.won === false).length,
      pending: battles.filter(battle => battle.won === null).length,
    },
    battles,
    truncated: ids.length > SQUADRON_DAY_BATTLE_LIMIT,
  }
}
