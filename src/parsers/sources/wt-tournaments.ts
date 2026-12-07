import { readFile } from 'node:fs/promises'
import {
  getPendingTssBattles,
  markTssBattleIngest,
  upsertTssBattle,
  upsertTssTournament,
} from '../../db/index.js'
import { runWorkerTask, transferableBuffer } from '../../workers/pool.js'
import {
  fetchReplayPart,
  replayPartExists,
  ReplayPartRequestError,
} from '../../wrpl/replay-cache.js'
import type { ParserSource } from '../types.js'
import { readPublicWt } from './wt-public-read.js'

export const TSS_SOURCE = 'wt-tournaments'
const INTERVAL_MS = 15 * 60_000
const MAX_TOURNAMENTS_PER_RUN = 8
const MAX_TEAMS_TO_FETCH_ROSTER = 5
const MAX_MATCHES_PER_TOURNAMENT = 8
const MAX_REPLAY_PARTS = 32
const MAX_INGEST_PER_RUN = 2
const DECIMAL_SESSION_RE = /^[1-9]\d{0,19}$/
const ECS_HASHES_PATH = './data/ecshashes.json'

export interface TssTournamentSummary {
  tournamentId: string
  name: string
  type: string
  gameMode: string
  statisticGroup: string
  teamSize: number
  status: string
  startsAt: number | null
  endsAt: number | null
  prizePool: string | null
}

export interface TssMatchDescriptor {
  matchId: string
  bracketType: string
}

export interface TssBattleItem {
  sessionId: string
  battleName: string
  teamA: string
  teamB: string
  winner: string | null
  statusReplay: string | null
  cdnUrl: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanText(value: unknown, maxLen = 200): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen)
}

function parseOptionalInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  if (typeof value === 'string' && /^\d{1,16}$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }
  return null
}

function parseTimestamp(value: unknown): number | null {
  const num = parseOptionalInt(value)
  if (num !== null && num > 1_000_000_000) {
    return num > 10_000_000_000 ? Math.floor(num / 1_000) : num
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value.trim())
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1_000)
  }
  return null
}

/** Converts a decimal TSS battle `url` (`sessionId`) into a 16-char lowercase hex string. */
export function tssSessionIdToHex(sessionId: string): string {
  const trimmed = sessionId.trim()
  if (!DECIMAL_SESSION_RE.test(trimmed)) {
    throw new Error(`Invalid TSS battle session ID: ${sessionId}`)
  }
  return BigInt(trimmed).toString(16).padStart(16, '0')
}

/** Builds the War Thunder replay CDN URL for a tournament battle part. */
export function tssReplayPartUrl(sessionId: string, partIndex = 0): string {
  const hex = tssSessionIdToHex(sessionId)
  const part = String(Math.max(0, Math.floor(partIndex))).padStart(4, '0')
  return `https://wt-game-replays.warthunder.com/${hex}/${part}.wrpl`
}

export function parseActiveTournaments(data: unknown): TssTournamentSummary[] {
  if (!isRecord(data) || !Array.isArray(data['data'])) return []
  const out: TssTournamentSummary[] = []
  for (const raw of data['data']) {
    if (!isRecord(raw)) continue
    const rawId = raw['tournamentID'] ?? raw['id']
    const tournamentId = typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0
      ? String(rawId)
      : typeof rawId === 'string' && DECIMAL_SESSION_RE.test(rawId.trim())
        ? rawId.trim()
        : null
    const name = cleanText(raw['name'] ?? raw['title'], 200)
    if (!tournamentId || !name) continue
    out.push({
      tournamentId,
      name,
      type: cleanText(raw['typeTournament'] ?? raw['type'], 64) || 'unknown',
      gameMode: cleanText(raw['game_mode'] ?? raw['mode'], 64) || 'unknown',
      statisticGroup: cleanText(raw['statistic_group'], 64) || 'unknown',
      teamSize: parseOptionalInt(raw['count_players'] ?? raw['team_size']) ?? 0,
      status: cleanText(raw['status'], 64) || 'active',
      startsAt: parseTimestamp(raw['date_start'] ?? raw['start_date'] ?? raw['startTime']),
      endsAt: parseTimestamp(raw['date_end'] ?? raw['end_date'] ?? raw['endTime']),
      prizePool: cleanText(raw['prize_pool'] ?? raw['prize'], 200) || null,
    })
  }
  return out
}

export function extractMatchDescriptors(
  scheduleData: unknown,
  standingsData: unknown,
  isSwiss: boolean,
): TssMatchDescriptor[] {
  const seen = new Set<string>()
  const out: TssMatchDescriptor[] = []
  const push = (rawId: unknown, rawType: unknown): void => {
    const matchId = typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0
      ? String(rawId)
      : typeof rawId === 'string' && DECIMAL_SESSION_RE.test(rawId.trim())
        ? rawId.trim()
        : null
    if (!matchId) return
    let bracketType = cleanText(rawType, 32)
    if (!bracketType) bracketType = isSwiss ? 'Swiss' : 'Winner'
    if (bracketType.toLowerCase() === 'swiss') bracketType = 'Swiss'
    const key = `${matchId}:${bracketType}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ matchId, bracketType })
  }

  const allMatches = isRecord(scheduleData) && isRecord(scheduleData['data']) && Array.isArray(scheduleData['data']['all_matches'])
    ? scheduleData['data']['all_matches']
    : []
  for (const item of allMatches) {
    if (!isRecord(item)) continue
    push(item['idMatch'] ?? item['id_match'] ?? item['id'], item['typeBracket'] ?? item['type_bracket'] ?? item['bracket'])
  }

  if (isRecord(standingsData) && isRecord(standingsData['data'])) {
    const groupMatch = standingsData['data']['GroupMatch']
    const visit = (node: unknown, fallbackType: string): void => {
      if (Array.isArray(node)) {
        for (const el of node) visit(el, fallbackType)
        return
      }
      if (!isRecord(node)) return
      if (node['idMatch'] !== undefined || node['id_match'] !== undefined) {
        push(node['idMatch'] ?? node['id_match'], node['typeBracket'] ?? fallbackType)
      }
      for (const [k, v] of Object.entries(node)) {
        const nextType = /loser/i.test(k) ? 'Loser' : /winner/i.test(k) ? 'Winner' : fallbackType
        if (typeof v === 'object' && v !== null) visit(v, nextType)
      }
    }
    visit(groupMatch ?? standingsData['data'], isSwiss ? 'Swiss' : 'Winner')
  }

  return out
}

export function parseTssBattleList(data: unknown): TssBattleItem[] {
  if (!Array.isArray(data)) return []
  const out: TssBattleItem[] = []
  for (const raw of data) {
    if (!isRecord(raw)) continue
    const rawUrl = raw['url']
    const sessionId = typeof rawUrl === 'number' && Number.isSafeInteger(rawUrl) && rawUrl > 0
      ? String(rawUrl)
      : typeof rawUrl === 'string' && DECIMAL_SESSION_RE.test(rawUrl.trim())
        ? rawUrl.trim()
        : null
    if (!sessionId) continue
    out.push({
      sessionId,
      battleName: cleanText(raw['name'], 128),
      teamA: cleanText(raw['teamA'], 128),
      teamB: cleanText(raw['teamB'], 128),
      winner: cleanText(raw['winner'], 128) || null,
      statusReplay: cleanText(raw['statusReplay'], 64) || null,
      cdnUrl: tssReplayPartUrl(sessionId, 0),
    })
  }
  return out
}

function extractTeamIds(teamsData: unknown): string[] {
  if (!isRecord(teamsData)) return []
  const ready = teamsData['listTeamsReady']
  const list = Array.isArray(ready)
    ? ready
    : isRecord(ready)
      ? Object.values(ready)
      : []
  const ids: string[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const rawId = item['teamID'] ?? item['id_team'] ?? item['id']
    const id = typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0
      ? String(rawId)
      : typeof rawId === 'string' && DECIMAL_SESSION_RE.test(rawId.trim())
        ? rawId.trim()
        : null
    if (id) ids.push(id)
  }
  return [...new Set(ids)]
}

async function loadOptionalEcsHashes(): Promise<string> {
  try {
    return await readFile(ECS_HASHES_PATH, 'utf8')
  } catch {
    return '{}'
  }
}

export interface TssIngestOptions {
  /** Override disk cache directory (null skips disk caching in tests). */
  cacheDirectory?: string | null
  /** Optional preloaded ECS hashes JSON string. */
  ecsHashesJson?: string
}

/**
 * Downloads a tournament battle's `.wrpl` parts from the official War Thunder
 * CDN and decodes them in the bounded `worker_threads` pool using `parse-battle`.
 */
export async function ingestPendingTssBattles(
  signal: AbortSignal,
  limit = MAX_INGEST_PER_RUN,
  options: TssIngestOptions = {},
): Promise<{
  parsed: number
  expired: number
  failed: number
}> {
  const pending = getPendingTssBattles(limit)
  if (pending.length === 0) return { parsed: 0, expired: 0, failed: 0 }
  const ecsHashesJson = options.ecsHashesJson ?? await loadOptionalEcsHashes()

  let parsed = 0
  let expired = 0
  let failed = 0

  for (const battle of pending) {
    if (signal.aborted) break
    try {
      const partBuffers: Buffer[] = []
      for (let partIndex = 0; partIndex < MAX_REPLAY_PARTS; partIndex += 1) {
        signal.throwIfAborted()
        const url = tssReplayPartUrl(battle.sessionId, partIndex)
        if (partIndex > 0) {
          const exists = await replayPartExists(url, { signal, priority: 'background' })
          if (!exists) break
        }
        const buf = await fetchReplayPart(url, {
          signal,
          priority: 'background',
          ...(options.cacheDirectory !== undefined ? { cacheDirectory: options.cacheDirectory } : {}),
        })
        partBuffers.push(buf)
      }
      if (partBuffers.length === 0) {
        markTssBattleIngest(battle.sessionId, 'expired', { error: 'No replay parts on CDN' })
        expired += 1
        continue
      }
      const transfers = partBuffers.map(transferableBuffer)
      const decoded = await runWorkerTask(
        {
          kind: 'parse-battle',
          input: {
            parts: transfers,
            realNames: [],
            meta: {},
            ecsHashesJson,
          },
        },
        { priority: 'background', transferList: transfers, timeoutMs: 60_000 },
      )
      const summary = {
        sessionHex: tssSessionIdToHex(battle.sessionId),
        partsCount: partBuffers.length,
        level: decoded.battle.level,
        missionName: decoded.battle.missionName,
        gameVersion: decoded.battle.gameVersion,
        durationSec: decoded.battle.durationSec,
        teamWon: decoded.battle.teamWon,
        players: decoded.battle.players.map((p) => ({
          userId: p.userId,
          nick: p.nick,
          clanTag: p.clanTag,
          team: p.team,
          kills: p.kills,
          groundKills: p.groundKills,
          deaths: p.deaths,
          score: p.score,
          vehicle: p.vehicle,
        })),
        killCount: decoded.battle.kills.length,
      }
      markTssBattleIngest(battle.sessionId, 'done', { parsedJson: JSON.stringify(summary), error: null })
      parsed += 1
    } catch (error) {
      if (signal.aborted) throw error
      const isGone = error instanceof ReplayPartRequestError && (error.status === 404 || error.status === 410)
      const message = error instanceof Error ? error.message : String(error)
      markTssBattleIngest(battle.sessionId, isGone ? 'expired' : 'error', { error: message.slice(0, 500) })
      if (isGone) expired += 1
      else failed += 1
    }
  }

  return { parsed, expired, failed }
}

export async function runTournamentsPoll(
  signal: AbortSignal,
  options: TssIngestOptions = {},
): Promise<{ summary: string }> {
  const nowSec = Math.floor(Date.now() / 1_000)
  const activeRes = await readPublicWt('GetActiveTournaments')
  const tournaments = parseActiveTournaments(activeRes.data).slice(0, MAX_TOURNAMENTS_PER_RUN)

  let newBattles = 0
  for (const tournament of tournaments) {
    signal.throwIfAborted()
    const id = tournament.tournamentId
    const details = await readPublicWt('DetailTournament', id).then((r) => r.data).catch(() => null)
    signal.throwIfAborted()
    const teamsRaw = await readPublicWt('GetListAllTeam', id).then((r) => r.data).catch(() => null)
    signal.throwIfAborted()
    const scheduleRaw = await readPublicWt('get_shedule_matches', id).then((r) => r.data).catch(() => null)
    signal.throwIfAborted()

    const isSwiss = tournament.type.toLowerCase().includes('swiss')
    const standingsRaw = isSwiss
      ? await readPublicWt('GetArraySwissData', `${id}/1`).then((r) => r.data).catch(() => null)
      : await readPublicWt('GetArrayBracketData', id).then((r) => r.data).catch(() => null)

    const teamRosters: Record<string, unknown> = {}
    for (const teamId of extractTeamIds(teamsRaw).slice(0, MAX_TEAMS_TO_FETCH_ROSTER)) {
      signal.throwIfAborted()
      const roster = await readPublicWt('infoTeam', `${id}/${teamId}`).then((r) => r.data).catch(() => null)
      if (roster !== null) teamRosters[teamId] = roster
    }

    upsertTssTournament({
      tournamentId: id,
      name: tournament.name,
      type: tournament.type,
      gameMode: tournament.gameMode,
      statisticGroup: tournament.statisticGroup,
      teamSize: tournament.teamSize,
      status: tournament.status,
      startsAt: tournament.startsAt,
      endsAt: tournament.endsAt,
      prizePool: tournament.prizePool,
      detailsJson: details !== null ? JSON.stringify(details) : null,
      teamsJson: teamsRaw !== null ? JSON.stringify({ list: teamsRaw, rosters: teamRosters }) : null,
      standingsJson: standingsRaw !== null ? JSON.stringify(standingsRaw) : null,
      scheduleJson: scheduleRaw !== null ? JSON.stringify(scheduleRaw) : null,
      updatedAt: nowSec,
    })

    const matches = extractMatchDescriptors(scheduleRaw, standingsRaw, isSwiss).slice(0, MAX_MATCHES_PER_TOURNAMENT)
    for (const match of matches) {
      signal.throwIfAborted()
      const battlesRes = await readPublicWt('getListAllBattles', `${id}/${match.matchId}/${match.bracketType}`)
        .then((r) => r.data)
        .catch(() => null)
      for (const battle of parseTssBattleList(battlesRes)) {
        const inserted = upsertTssBattle({
          sessionId: battle.sessionId,
          tournamentId: id,
          matchId: match.matchId,
          bracketType: match.bracketType,
          battleName: battle.battleName,
          teamA: battle.teamA,
          teamB: battle.teamB,
          winner: battle.winner,
          statusReplay: battle.statusReplay,
          cdnUrl: battle.cdnUrl,
          nowSec,
        })
        if (inserted) newBattles += 1
      }
    }
  }

  const ingest = await ingestPendingTssBattles(signal, MAX_INGEST_PER_RUN, options)
  const ingestText = ingest.parsed > 0 || ingest.expired > 0
    ? ` · replays parsed: ${ingest.parsed}, expired: ${ingest.expired}`
    : ''
  return {
    summary: `TSS tournaments: ${tournaments.length} · new battles: ${newBattles}${ingestText}`,
  }
}

export const wtTournaments: ParserSource = {
  name: TSS_SOURCE,
  intervalMs: INTERVAL_MS,
  run: (signal) => runTournamentsPoll(signal),
}
