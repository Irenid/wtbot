import type { DatabaseSync } from 'node:sqlite'
import { getClanSeasonContext, getSiteBattleSummary, getSquadronDayBattleIds } from '../db/index.js'
import { battlePsr } from '../wrpl/battle-psr.js'
import { teamOfSquadMarker } from '../wrpl/player-events.js'
import { plainClanTag } from '../wrpl/render-battle.js'
import { buildClanSnapshot, clanOfficialStatsAt, findClanGroup } from './clan-snapshot.js'

export const SQUADRON_DAY_BATTLE_LIMIT = 500
const DAY_SEC = 86_400

export interface SquadronDay {
  day: string
  coreTag: string
  generatedAt: number
  fromTs: number
  toTs: number
  /** Official leaderboard readings; their timestamps expose crawl delay. */
  rating: { before: { value: number; at: number } | null; after: { value: number; at: number } | null; change: number | null }
  totals: { battles: number; wins: number; losses: number; pending: number }
  battles: {
    sessionId: string
    startTime: number
    endTime: number
    won: boolean | null
    /** Sum of personal PSR changes, estimated as in battle images; never the official squadron rating. */
    psrChange: number | null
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
export function readSquadronDay(clan: string, day: string, now: number, database?: DatabaseSync): SquadronDay | null {
  const fromTs = squadronDayStart(day)
  if (fromTs === null) throw new RangeError('Invalid UTC squadron day')
  const toTs = fromTs + DAY_SEC
  const snapshot = buildClanSnapshot(database)
  const group = findClanGroup(snapshot, plainClanTag(clan))
  if (!group) return null
  const season = getClanSeasonContext(fromTs, database).season
  const seasonStart = season?.startsAt ?? Math.max(0, fromTs - 62 * DAY_SEC)
  const before = clanOfficialStatsAt(group, seasonStart, fromTs, database)
  const after = clanOfficialStatsAt(group, seasonStart, Math.min(now, toTs - 1), database)
  const ownCores = new Set([group.coreTag, ...group.formerCoreTags])
  const ids = getSquadronDayBattleIds(group.rawTags, fromTs, Math.min(toTs, now + 1), SQUADRON_DAY_BATTLE_LIMIT + 1, database)
  const battles: SquadronDay['battles'] = []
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
    battles.push({
      sessionId,
      startTime: summary.battle.start_time,
      endTime: summary.battle.start_time + summary.battle.duration_sec,
      won,
      psrChange: players.every(player => player.psrChange !== null) ? players.reduce((sum, player) => sum + player.psrChange!, 0) : null,
      players,
    })
  }
  return {
    day, coreTag: group.coreTag, generatedAt: now, fromTs, toTs,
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
