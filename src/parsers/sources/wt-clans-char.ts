import type {
  ClanLeaderboardEntry,
  ClanLogEventRecord,
  ClanSeasonRewards,
  OfficialClanSeason,
} from '../../db/index.js'
import type { ClanPageMember } from '../../wrpl/clan-info.js'
import { readCharService } from './wt-char-service.js'
import {
  leaderboardMultilineText,
  leaderboardText,
  parseClanRequirements,
} from './wt-clans.js'

/**
 * Verified CHAR `cln_clan_get` integer role enum (live-checked 2026-12-07
 * against the 128-member top-1 squadron roster vs web claninfo).
 */
export const CHAR_CLAN_ROLES: Readonly<Record<number, string>> = {
  1: 'Commander',
  5: 'Deputy',
  2: 'Officer',
  6: 'Sergeant',
  3: 'Private',
}

export const CHAR_LEADERBOARD_PAGE_SIZE = 200
const CHAR_SHORT_INFO_BATCH = 50
const MAX_REWARDS = 100

export interface CharClanMember extends ClanPageMember {
  uid: string
  platform: string | null
  maxUnitRank: number | null
}

export interface CharLeaderboardPage {
  size: number
  clans: ClanLeaderboardEntry[]
  hasActive: boolean
  season: OfficialClanSeason | null
}

export interface CharClanRosterResult {
  clan: ClanLeaderboardEntry | null
  members: CharClanMember[]
}

export interface CharClanLogResult {
  lastMark: string | null
  events: Omit<ClanLogEventRecord, 'clanId'>[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

function nonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value)
  }
  if (typeof value === 'string' && /^\d{1,16}$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }
  return null
}

function positiveId(value: unknown): number | null {
  const parsed = nonNegativeInt(value)
  return parsed !== null && parsed > 0 ? parsed : null
}

function unixSeconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // CHAR returns Unix seconds directly; guard against ms timestamps (> year 2286 in sec).
    return value > 10_000_000_000 ? Math.floor(value / 1_000) : Math.floor(value)
  }
  if (isRecord(value) && typeof value['$date'] === 'number' && Number.isFinite(value['$date']) && value['$date'] > 0) {
    return Math.floor(value['$date'] / 1_000)
  }
  return null
}

function seasonNumber(value: unknown): number | null {
  const match = typeof value === 'string' ? /^seasonId(\d{1,4})_/.exec(value) : null
  return match ? Number(match[1]) : null
}

function parseCharRewards(best: unknown, log: unknown): ClanSeasonRewards | null {
  const rewards: ClanSeasonRewards = { best: [], log: [] }
  for (const item of asArray(best).slice(0, MAX_REWARDS)) {
    if (!isRecord(item)) continue
    const season = seasonNumber(item['seasonName'])
    const title = leaderboardText(item['title'])
    if (season !== null && title !== null) rewards.best.push([season, title])
  }
  if (isRecord(log)) {
    for (const [key, item] of Object.entries(log).slice(0, MAX_REWARDS)) {
      if (!isRecord(item)) continue
      const season = seasonNumber(key)
      const titles = asArray(item['titles'])
        .map(leaderboardText)
        .filter((title): title is string => title !== null)
      if (season !== null && titles.length > 0) rewards.log.push([season, titles])
    }
    rewards.log.sort((left, right) => right[0] - left[0])
  }
  return rewards.best.length > 0 || rewards.log.length > 0 ? rewards : null
}

function parseCharSeason(value: unknown): OfficialClanSeason | null {
  if (!isRecord(value)) return null
  const seasonId = nonNegativeInt(value['seasonId'])
  const startsAt = unixSeconds(value['seasonStartTimestamp'])
  const lastSecond = unixSeconds(value['seasonEndTimestamp'])
  if (seasonId === null || startsAt === null || lastSecond === null) return null
  return lastSecond >= startsAt ? { seasonId, startsAt, endsAt: lastSecond + 1 } : null
}

export function parseCharClanEntry(
  rawClan: unknown,
  fallbackPosition: number | null = null,
): { entry: ClanLeaderboardEntry | null; season: OfficialClanSeason | null; hasActive: boolean } {
  if (!isRecord(rawClan)) return { entry: null, season: null, hasActive: false }
  const tag = typeof rawClan['tag'] === 'string' ? rawClan['tag'] : ''
  const name = typeof rawClan['name'] === 'string' ? rawClan['name'] : ''
  const astat = isRecord(rawClan['astat']) ? rawClan['astat'] : undefined
  const rating = nonNegativeInt(astat?.['dr_era5_hist'])
  const hasActive = rating !== null && rating > 0
  const season = parseCharSeason(rawClan['clanSeasonRatingRewards'])
  if (!tag || !name) return { entry: null, season, hasActive }
  const pos = nonNegativeInt(rawClan['pos'])
  const entry: ClanLeaderboardEntry = {
    tag,
    name,
    rating,
    position: pos !== null ? pos + 1 : fallbackPosition,
    members: nonNegativeInt(rawClan['members_cnt']),
    battles: nonNegativeInt(astat?.['battles_hist']),
    wins: nonNegativeInt(astat?.['wins_hist']),
    airKills: nonNegativeInt(astat?.['akills_hist']),
    groundKills: nonNegativeInt(astat?.['gkills_hist']),
    deaths: nonNegativeInt(astat?.['deaths_hist']),
    flightTime: nonNegativeInt(astat?.['ftime_hist']),
    activity: nonNegativeInt(astat?.['activity']),
    region: leaderboardText(rawClan['region']),
    clanType: leaderboardText(rawClan['type']),
    foundedAt: unixSeconds(rawClan['cdate']),
    slogan: leaderboardText(rawClan['slogan']),
    rewards: parseCharRewards(rawClan['clanBestRewards'], rawClan['clanRewardLog']),
    clanId: positiveId(rawClan['_id']),
    description: leaderboardMultilineText(rawClan['desc']),
    announcement: leaderboardMultilineText(rawClan['announcement']),
    requirements: parseClanRequirements(rawClan['membership_req']),
    status: leaderboardText(rawClan['status']),
    autoAccept: typeof rawClan['autoaccept'] === 'boolean' ? rawClan['autoaccept'] : null,
    plainTag: leaderboardText(rawClan['lastPaidTag']),
    regalia: leaderboardText(rawClan['currentTagRegalia']),
  }
  return { entry, season, hasActive }
}

export function parseCharLeaderboardResponse(data: unknown, start: number): CharLeaderboardPage {
  if (!isRecord(data)) throw new Error('CHAR clan leaderboard returned a non-object payload')
  const rawClans = asArray(data['clan'])
  const clans: ClanLeaderboardEntry[] = []
  let hasActive = false
  let season: OfficialClanSeason | null = null
  for (const [index, raw] of rawClans.entries()) {
    const parsed = parseCharClanEntry(raw, start + index + 1)
    if (parsed.hasActive) hasActive = true
    season ??= parsed.season
    if (parsed.entry) clans.push(parsed.entry)
  }
  return { size: rawClans.length, clans, hasActive, season }
}

export async function fetchCharClanLeaderboardPage(
  start: number,
  count = CHAR_LEADERBOARD_PAGE_SIZE,
): Promise<CharLeaderboardPage> {
  const safeStart = Math.max(0, Math.floor(start))
  const safeCount = Math.max(1, Math.min(CHAR_LEADERBOARD_PAGE_SIZE, Math.floor(count)))
  const response = await readCharService('cln_clan_get_leaderboard', `${safeStart},${safeCount}`)
  return parseCharLeaderboardResponse(response.data, safeStart)
}

export function parseCharClanRosterResponse(data: unknown): CharClanRosterResult {
  if (!isRecord(data)) throw new Error('CHAR clan roster returned a non-object payload')
  const { entry: clan } = parseCharClanEntry(data, null)
  const rawRatings = isRecord(data['member_ratings']) ? data['member_ratings'] : {}
  const rawActivity = isRecord(data['activity']) ? data['activity'] : {}
  const rawMembers = asArray(data['members'])
  const byNick = new Map<string, CharClanMember>()
  for (const raw of rawMembers) {
    if (!isRecord(raw)) continue
    const uidRaw = raw['uid']
    const uid = typeof uidRaw === 'string'
      ? uidRaw.trim()
      : typeof uidRaw === 'number' && Number.isSafeInteger(uidRaw) && uidRaw > 0
        ? String(uidRaw)
        : ''
    const nick = typeof raw['nick'] === 'string' ? raw['nick'].trim() : ''
    if (!uid || !nick) continue
    const ratingBlock = isRecord(rawRatings[uid]) ? rawRatings[uid] : undefined
    const rating = nonNegativeInt(ratingBlock?.['dr_era5_hist']) ?? 0
    const activityBlock = isRecord(rawActivity[uid]) ? rawActivity[uid] : undefined
    const activity = nonNegativeInt(activityBlock?.['cur'])
      ?? nonNegativeInt(activityBlock?.['activity'])
      ?? nonNegativeInt(activityBlock?.['total'])
    const roleNum = typeof raw['role'] === 'number' ? raw['role'] : null
    const role = roleNum !== null ? (CHAR_CLAN_ROLES[roleNum] ?? null) : null
    const joinedAt = unixSeconds(raw['date'])
    const platform = typeof raw['platform'] === 'string' && raw['platform'].trim() !== ''
      ? raw['platform'].trim()
      : null
    const maxUnitRank = nonNegativeInt(raw['max_unit_rank'])
    const candidate: CharClanMember = {
      uid,
      nick,
      rating,
      activity,
      role,
      joinedAt,
      platform,
      maxUnitRank,
    }
    const existing = byNick.get(nick)
    if (existing === undefined || candidate.rating > existing.rating) {
      byNick.set(nick, candidate)
    }
  }
  return { clan, members: [...byNick.values()] }
}

export async function fetchCharClanRoster(clanIdOrName: number | string): Promise<CharClanRosterResult> {
  const target = String(clanIdOrName).trim()
  if (!target) throw new Error('Squadron ID or name is required')
  const response = await readCharService('cln_clan_get', target)
  const parsed = parseCharClanRosterResponse(response.data)
  if (parsed.members.length === 0) {
    throw new Error(`CHAR cln_clan_get returned no members for ${target}`)
  }
  return parsed
}

export function parseCharClansShortInfoResponse(data: unknown): ClanLeaderboardEntry[] {
  if (!isRecord(data)) throw new Error('CHAR short squadron cards returned a non-object payload')
  const entries: ClanLeaderboardEntry[] = []
  const candidates = data['clan'] !== undefined
    ? asArray(data['clan'])
    : Object.entries(data)
        .filter(([key]) => /^\d+$/.test(key))
        .map(([, value]) => value)
  for (const raw of candidates) {
    const parsed = parseCharClanEntry(raw, null)
    if (parsed.entry) entries.push(parsed.entry)
  }
  return entries
}

export async function fetchCharClansShortInfo(clanIds: readonly number[]): Promise<ClanLeaderboardEntry[]> {
  const unique = [...new Set(clanIds.filter((id) => Number.isSafeInteger(id) && id > 0))]
  const results: ClanLeaderboardEntry[] = []
  for (let offset = 0; offset < unique.length; offset += CHAR_SHORT_INFO_BATCH) {
    const chunk = unique.slice(offset, offset + CHAR_SHORT_INFO_BATCH)
    const response = await readCharService('cln_clans_list_get_short_info', chunk.join(','))
    results.push(...parseCharClansShortInfoResponse(response.data))
  }
  return results
}

export function parseCharClanLogResponse(data: unknown): CharClanLogResult {
  if (!isRecord(data)) throw new Error('CHAR clan log returned a non-object payload')
  const lastMark = typeof data['lastMark'] === 'string' && data['lastMark'].trim() !== ''
    ? data['lastMark'].trim()
    : null
  const events: Omit<ClanLogEventRecord, 'clanId'>[] = []
  for (const raw of asArray(data['log'])) {
    if (!isRecord(raw)) continue
    const eventTime = unixSeconds(raw['time'])
    const eventType = typeof raw['ev'] === 'string' ? raw['ev'].trim() : ''
    if (eventTime === null || !eventType) continue
    const rawUid = raw['uId']
    const actorUid = typeof rawUid === 'string' && rawUid.trim() !== ''
      ? rawUid.trim()
      : typeof rawUid === 'number' && Number.isSafeInteger(rawUid) && rawUid > 0
        ? String(rawUid)
        : null
    const actorNick = typeof raw['uN'] === 'string' && raw['uN'].trim() !== '' ? raw['uN'].trim() : null
    events.push({
      eventTime,
      eventType,
      tag: typeof raw['tag'] === 'string' ? raw['tag'] : '',
      name: typeof raw['name'] === 'string' ? raw['name'] : '',
      actorUid,
      actorNick,
    })
  }
  return { lastMark, events }
}

export async function fetchCharClanLog(
  clanId: number,
  count = 50,
  lastMark?: string,
): Promise<CharClanLogResult> {
  if (!Number.isSafeInteger(clanId) || clanId <= 0) throw new Error('Provide a positive numeric clanId')
  const safeCount = Math.max(1, Math.min(100, Math.floor(count)))
  const target = lastMark ? `${clanId}/${safeCount}/${lastMark}` : `${clanId}/${safeCount}`
  const response = await readCharService('cln_clan_get_log', target)
  return parseCharClanLogResponse(response.data)
}

export function parseCharClanFindResponse(data: unknown): ClanLeaderboardEntry[] {
  if (!isRecord(data)) throw new Error('CHAR clan search returned a non-object payload')
  const entries: ClanLeaderboardEntry[] = []
  for (const raw of asArray(data['clan'])) {
    const parsed = parseCharClanEntry(raw, null)
    if (parsed.entry) entries.push(parsed.entry)
  }
  return entries
}

export async function findCharClansByTagPrefix(prefix: string): Promise<ClanLeaderboardEntry[]> {
  const clean = prefix.trim()
  if (!clean) return []
  const response = await readCharService('cln_clan_find_by_prefix', `tag:${clean}`)
  return parseCharClanFindResponse(response.data)
}
