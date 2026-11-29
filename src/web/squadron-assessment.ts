import type { DatabaseSync } from 'node:sqlite'
import { getClanCrawls, getSiteClanMembersAt, getSiteClanOfficialRatingEvents } from '../db/index.js'
import { PSR_K, psrAfterBattle } from '../psr.js'
import type { BattlePsrDetails } from '../wrpl/battle-psr.js'
import { CLAN_REWARD_TIER_PLACES, MIN_RATE_BATTLES } from './clan-ranking.js'
import { totalSquadronRating, type SiteClanGroup } from './clan-snapshot.js'

const HISTORY_SEC = 7 * 86_400
const CRAWL_GAP_SEC = 12 * 3600

export interface SquadronRatingOpportunity {
  win: number
  loss: number
}

/** Places from the latest crawl containing this squadron, until a full crawl misses it. */
export function squadronPlaces(cores: ReadonlySet<string>, fromTs: number, database?: DatabaseSync) {
  const places = getClanCrawls(Math.max(0, fromTs - HISTORY_SEC - CRAWL_GAP_SEC), database).flatMap(crawl => {
    const index = crawl.cores.findIndex(core => cores.has(core))
    if (index < 0 && !crawl.full) return []
    return [{ at: crawl.capturedAt, place: index < 0 ? null : index + 1 }]
  })
  return (at: number): number | null => {
    const last = places.findLast(point => point.at <= at)
    return last && at - last.at <= CRAWL_GAP_SEC ? last.place : null
  }
}

/** A reference from the squadron's own earlier battles near its current rating and reward tier. */
export function squadronBenchmark(core: string, seasonStart: number, fromTs: number, rating: number,
  placeAt: (at: number) => number | null, database?: DatabaseSync): { battles: number; wins: number } | null {
  const from = Math.max(seasonStart - 1, fromTs - HISTORY_SEC, 0)
  if (from >= fromTs) return null
  const { events } = getSiteClanOfficialRatingEvents(core, from, fromTs, 512, database)
  const tier = (place: number | null) => place === null ? null
    : CLAN_REWARD_TIER_PLACES.find(cutoff => place <= cutoff) ?? Infinity
  const currentTier = tier(placeAt(fromTs))
  const nearby = { battles: 0, wins: 0 }
  const sameTier = { battles: 0, wins: 0 }
  for (let i = 1; i < events.length; i++) {
    const previous = events[i - 1]!
    const next = events[i]!
    if (Math.abs(previous.rating - rating) > Math.max(1000, rating * 0.1)) continue
    if (previous.battles === null || previous.wins === null || next.battles === null || next.wins === null) continue
    const battles = next.battles - previous.battles
    const wins = next.wins - previous.wins
    if (battles <= 0 || wins < 0 || wins > battles) continue
    nearby.battles += battles
    nearby.wins += wins
    if (currentTier !== null && tier(placeAt(previous.capturedAt)) === currentTier) {
      sameTier.battles += battles
      sameTier.wins += wins
    }
  }
  if (sameTier.battles >= MIN_RATE_BATTLES) return sameTier
  return nearby.battles >= MIN_RATE_BATTLES ? nearby : null
}

/** Check the reconstructed roster against the leaderboard before using it to model point changes. */
export function squadronRosterAt(group: SiteClanGroup, since: number, at: number, officialRating: number,
  database?: DatabaseSync): Map<string, number> | null {
  if (!group.rosterKnown) return null
  const currentNicks = new Set(group.members.map(member => member.nick))
  const ratings = new Map<string, { value: number; at: number }>()
  for (const tag of group.rawTags) {
    for (const row of getSiteClanMembersAt(tag, since, at, database)) {
      if (currentNicks.has(row.nick) && row.seenAt > (ratings.get(row.nick)?.at ?? -1)) {
        ratings.set(row.nick, { value: row.rating, at: row.seenAt })
      }
    }
  }
  const roster = new Map([...ratings].map(([nick, rating]) => [nick, rating.value]))
  // Page rounding and refresh delays can move the total by a few points.
  return roster.size > 0 && Math.abs(totalSquadronRating([...roster.values()]) - officialRating) <= PSR_K
    ? roster : null
}

/** Counterfactual wins and losses include crossing the top-20 cutoff. Apply replays in finish order. */
export function squadronRatingOpportunity(roster: Map<string, number>,
  lineup: ReadonlyMap<string, BattlePsrDetails>): SquadronRatingOpportunity {
  for (const [nick, psr] of lineup) roster.set(nick, psr.before)
  const baseline = totalSquadronRating([...roster.values()])
  const after = (won: boolean) => totalSquadronRating([...roster].map(([nick, rating]) => {
    const player = lineup.get(nick)
    return player ? psrAfterBattle(rating, won, player.enemyPsr ?? undefined) : rating
  }))
  const opportunity = { win: after(true) - baseline, loss: after(false) - baseline }
  for (const [nick, psr] of lineup) roster.set(nick, psr.psr)
  return opportunity
}
