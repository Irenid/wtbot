import type { DatabaseSync } from 'node:sqlite'
import { stageAt, STAGE_SWITCH_DELAY_SEC, validBattleRating, type ClanSeasonStage } from '../clan-season.js'
import type { SetupDecisionRequest } from '../db/setup-decisions.js'
import {
  getClanSeasonContext, getDbWorkerPath, getPlatoonPlayerRows, getPlatoonRatings, getPlatoonRoster,
  getPlatoonSetupAccountEvidence, getPlatoonSetupAccountIds, getPlatoonSetupCombat, getPlatoonSetupPlayedVehicles,
  getPlatoonSetupTeamScores, getScoutStages,
  platoonOpeningReplayReader,
} from '../db/index.js'
import { normalizePlayerSearchKey } from '../nick-search.js'
import { isWorkerPoolSchedulingError, runWorkerTask, type WorkerPriority } from '../workers/pool.js'
import { plainClanTag } from '../wrpl/render-battle.js'
import { vehicleIdOfModel } from '../wrpl/player-events.js'
import { loadCachedVehicleDict, type VehicleDict } from '../wrpl/vehicles.js'
import { vehicleCatalogAt } from '../wrpl/vehicle-ratings.js'
import { HISTORY_SEC, parseLineup } from './rate.js'
import { setupContextRoleMix, setupCounterScenarios, type SetupMatchContextModel, type SetupMatchObservation } from './setup-match-context.js'
import { setupEquipmentProvider } from './setup-equipment-runtime.js'
import { SETUP_NEURAL_TEAM_ROWS } from './setup-neural-features.js'
import { supportsSetupNeuralCap, usesSetupNeuralBrHistory, usesSetupOpening, type SetupNeuralModel } from './setup-neural-model.js'
import { activeSetupNeuralModel, transferSetupNeuralModel } from './setup-neural-runtime.js'
import { decodeSetupOpening, encodeSetupOpening, type SetupOpeningPlayer } from './setup-opening.js'
import { SETUP_OPPONENT_REFRESH_SEC, SETUP_PRIOR_REFRESH_SEC, setupOpponentSampleAt, setupPreviousOpponent, setupPriorSampleAt,
  type SetupOpponentHistory } from './setup-meta.js'
import { prepareSquadronSetups, recommendSquadronSetups, setupLoadoutGap, SETUP_NEAR_TIE_SCORE_GAP,
  type SetupContext, type SetupReplay, type SetupRequest, type SetupResponse, type VehicleCombat } from './setup.js'
import { buildVoiceSetupPlan, type VoiceSetupPlan, type VoiceSetupRequest } from './setup-voice.js'

// Bound kill-feed I/O independently of the longer player-strength history.
const COMBAT_REPLAYS_PER_PLAYER = 64
const OPENING_CACHE_REPLAYS = 1_024
const OPENING_REQUEST_REPLAYS = 384
const OPENING_REQUEST_BYTES = 24 * 1024 * 1024
const OPENING_DEADLINE_MS = 2_000

interface SetupPeerBattle {
  ingestedAt: number
  revision: string | undefined
  peers: { userId: string; team: number; replay: SetupReplay }[]
}

let openingCachePath: string | undefined
const openingCache = new Map<string, { revision: string; results: Map<string, number> }>()

function addSetupOpeningHistory(battles: ReadonlyMap<string, SetupPeerBattle>, vehicles: VehicleDict, now: number, deadline: number,
  database?: DatabaseSync, dbPath?: string): boolean {
  if (battles.size === 0) return true
  if (battles.size > OPENING_CACHE_REPLAYS) return false
  if (dbPath !== openingCachePath) {
    openingCachePath = dbPath
    openingCache.clear()
  }
  const read = platoonOpeningReplayReader(database, true)
  let reads = 0
  let bytes = 0
  for (const [sessionId, { ingestedAt, revision, peers }] of battles) {
    if (ingestedAt >= now) continue
    const cached = openingCache.get(sessionId)
    let results = cached && cached.revision === revision ? cached.results : undefined
    if (!results) {
      if (performance.now() >= deadline || reads >= OPENING_REQUEST_REPLAYS) return false
      reads++
      results = new Map()
      const original = read(sessionId, ingestedAt)
      if (original?.roster) {
        bytes += original.blob.byteLength
        if (bytes > OPENING_REQUEST_BYTES) return false
        const roster = (JSON.parse(original.roster) as [string, number, string, string, string | null][])
          .map(([id, team, , , first]): SetupOpeningPlayer => [id, team, first])
        for (const [id, result] of decodeSetupOpening(original.blob, roster, vehicles)) results.set(id, encodeSetupOpening(result))
      }
    }
    if (dbPath && revision !== undefined) {
      openingCache.delete(sessionId)
      if (openingCache.size >= OPENING_CACHE_REPLAYS) openingCache.delete(openingCache.keys().next().value!)
      openingCache.set(sessionId, { revision, results })
    }
    for (const { userId, replay } of peers) {
      const outcome = results.get(userId)
      if (outcome !== undefined) replay.openingOutcome = outcome
    }
  }
  return true
}

interface StagePriorCache {
  dbPath: string
  startsAt: number
  cap: number
  sampledAt: number
  refreshAt: number
  pending: boolean
  values?: SetupContext['vehiclePrior']
}

let stagePriorCache: StagePriorCache | undefined
let opponentCache: { dbPath: string; sampledAt: number; refreshAt: number; pending: boolean; values?: SetupOpponentHistory } | undefined

const CONTEXT_REFRESH_SEC = 6 * 3_600
const CONTEXT_MAX_AGE_SEC = 24 * 3_600
const CONTEXT_MAX_CAPS = 4
const contextCache = new Map<string, { refreshAt: number; model?: SetupMatchContextModel }>()
let contextRunning = false

export interface SetupScoringContext {
  model?: SetupMatchContextModel
  observation?: SetupMatchObservation
  observedAt?: number
}

export interface SquadronSetupAnalysis {
  response: SetupResponse
  accountIds: string[]
  missingRosterNicks: string[]
}

export type SetupAccountRefresh = (userIds: readonly string[], missingRosterNicks: readonly string[],
  onUpdated?: (resolvedNick?: string) => void) => void

/** Reads evidence before now. The forecast can use a scheduled or explicitly requested BR. */
function readSetupContext(
  request: SetupRequest, now: number, vehicles: VehicleDict, database?: DatabaseSync, vehiclePrior?: SetupContext['vehiclePrior'],
  neuralModel?: SetupNeuralModel, opponents?: SetupOpponentHistory, dbPath?: string, scoring?: SetupScoringContext,
): { context: SetupContext } & Omit<SquadronSetupAnalysis, 'response'> {
  const openingDeadline = performance.now() + OPENING_DEADLINE_MS
  const clan = plainClanTag(request.clan)
  const at = scoring?.observedAt ?? request.at ?? now
  const { currentStage: recommended, season } = getClanSeasonContext(at, database)
  const stages = getScoutStages(database)
  const currentStage = scoring?.observedAt === undefined ? recommended : stageAt(stages, at)
  const cap = setupForecastBr(request, currentStage, scoring?.observedAt)
  if (cap === null) return { context: { cap, stages: [], players: [], vehicles, now }, accountIds: [], missingRosterNicks: [] }
  const keyed = request.candidates.map(candidate => ({ candidate, nickKey: normalizePlayerSearchKey(candidate.nick) }))
  const byNick = getPlatoonSetupAccountIds(keyed.map(({ nickKey }) => nickKey), now, database)
  const candidates = keyed.map(({ candidate, nickKey }) => {
    const matchedId = byNick.get(nickKey)
    return { candidate, nickKey, matchedId, accountId: candidate.wtUserId ?? matchedId ?? null }
  })
  const userIds = [...new Set(candidates.flatMap(({ accountId }) => accountId === null ? [] : [accountId]))]
  const rowsByAccount = new Map<string, SetupReplay[]>()
  const recentSquadronNick = new Map<string, string>()
  const combatByBattle = new Map<string, Map<string, Map<string, VehicleCombat>>>()
  const readPeers = neuralModel && supportsSetupNeuralCap(neuralModel, cap)
  const decidedByAccount = new Map<string, number>()
  const peersByBattle = new Map<string, SetupPeerBattle>()
  const oppositionByBattle = new Map<string, SetupReplay['opponent']>()
  const rows = getPlatoonPlayerRows(userIds, Math.max(0, now - HISTORY_SEC), now, database, { finishedSquadronOnly: true })
  for (const row of rows) {
    if (!recentSquadronNick.has(row.userId) && plainClanTag(row.clanTag) === clan) recentSquadronNick.set(row.userId, row.nick)
    const history = rowsByAccount.get(row.userId) ?? []
    const played = parseLineup(row.playedVehicles)
    let combat: Map<string, VehicleCombat> | undefined
    const eventsAt = row.eventsUpdatedAt ?? row.ingestedAt
    if (history.length < COMBAT_REPLAYS_PER_PLAYER && eventsAt < now && row.killCount > 0 && played.length > 0) {
      combat = new Map(played.map(id => [id, { kills: 0, airKills: 0, deaths: 0 }]))
      const battle = combatByBattle.get(row.sessionId) ?? new Map()
      battle.set(row.userId, combat)
      combatByBattle.set(row.sessionId, battle)
    }
    const replay: SetupReplay = {
      startTime: row.startTime, endTime: row.endTime,
      ...(row.gameVersion ? { gameVersion: row.gameVersion } : {}),
      won: row.won, kills: row.kills, deaths: row.deaths, assists: row.assists, vehicle: row.vehicle,
      airKills: row.airKills, score: row.score,
      captures: row.captures, teamKills: row.teamKills, disconnected: row.disconnected,
      lineup: parseLineup(row.lineup), played, ...(combat ? { combat } : {}),
    }
    if (opponents && row.won !== null) {
      const key = `${row.sessionId}:${row.team}`
      if (!oppositionByBattle.has(key)) oppositionByBattle.set(key, setupPreviousOpponent(opponents, row.sessionId, row.team))
      const opponent = oppositionByBattle.get(key)
      if (opponent) replay.opponent = opponent
    }
    history.push(replay)
    rowsByAccount.set(row.userId, history)
    if (readPeers && row.won !== null) {
      const count = decidedByAccount.get(row.userId) ?? 0
      if (count < SETUP_NEURAL_TEAM_ROWS) {
        decidedByAccount.set(row.userId, count + 1)
        const battle = peersByBattle.get(row.sessionId) ?? { ingestedAt: eventsAt, revision: row.sceneRevision, peers: [] }
        battle.peers.push({ userId: row.userId, team: row.team, replay })
        peersByBattle.set(row.sessionId, battle)
      }
    }
  }
  if (peersByBattle.size) {
    for (const { sessionId, team, score } of getPlatoonSetupTeamScores(peersByBattle.keys(), database)) {
        for (const item of peersByBattle.get(sessionId)!.peers) if (item.team === team) item.replay.teamScore = score
    }
  }
  // When the cold read reaches its budget, rank every candidate using the established scorer.
  const openingReady = !readPeers || !usesSetupOpening(neuralModel)
    || addSetupOpeningHistory(peersByBattle, vehicles, now, openingDeadline, database, dbPath)
  for (const { sessionId, kill, enemyKill } of getPlatoonSetupCombat(combatByBattle.keys(), database)) {
    const battle = combatByBattle.get(sessionId)!
    const victimId = vehicleIdOfModel(kill.victim_model)
    const victim = battle.get(kill.victim_id)?.get(victimId)
    if (victim) victim.deaths++
    if (enemyKill) {
      const killer = battle.get(kill.killer_id)?.get(vehicleIdOfModel(kill.killer_model))
      if (!killer) continue
      killer.kills++
      const victimClass = vehicles[victimId]?.cls
      if ((victimClass === 'F' || victimClass === 'H') && !/^(?:uav|ucav)_/.test(victimId)) killer.airKills++
    }
  }
  const accounts = getPlatoonSetupAccountEvidence(userIds, now, database)
  const playedVehicles = getPlatoonSetupPlayedVehicles(userIds, now, database)
  const roster = new Map(getPlatoonRoster(clan, database).map(({ nick }) => [normalizePlayerSearchKey(nick), nick]))
  const ratingNicks = candidates.map(({ candidate, nickKey, matchedId, accountId }) => matchedId === accountId
    ? roster.get(nickKey) ?? candidate.nick
    : accountId === null ? null : recentSquadronNick.get(accountId) ?? (matchedId === undefined ? roster.get(nickKey) ?? null : null))
  const recent = season?.active && season.startsAt < now
    ? getPlatoonRatings(ratingNicks.flatMap(nick => nick === null ? [] : [nick]), season.startsAt, database, now, clan) : []
  const ratings = new Map(recent.map(({ nick, rating }) => [nick, rating]))
  const selectionCatalog = at < now ? vehicleCatalogAt(vehicles, at) : vehicles
  const matchModel = scoring?.model?.cap === cap && scoring.model.sampledAt <= now ? scoring.model : undefined
  const contextRoleMix = setupContextRoleMix(matchModel, selectionCatalog, scoring?.observation)
  const neuralRoleMix = openingReady ? neuralModel?.roleMix : undefined
  const counterScenarios = scoring?.observedAt === undefined
    ? setupCounterScenarios(matchModel, neuralRoleMix, scoring?.observation) : undefined
  const equipmentFor = setupEquipmentProvider(cap, now, stages, rows, vehicles, database, opponents)
  const context: SetupContext = {
    now, cap, stages, vehicles,
    ...(selectionCatalog === vehicles ? {} : { selectionCatalog }),
    ...(currentStage?.maxBr === cap ? { stageStartsAt: currentStage.startsAt } : {}),
    players: candidates.map(({ candidate, accountId }, index) => {
      const ratingNick = ratingNicks[index]
      const account = accountId === null ? undefined : accounts.get(accountId)
      const played = accountId === null ? undefined : playedVehicles.get(accountId)
      return {
        key: candidate.key, accountId, required: candidate.required === true,
        psr: ratingNick == null ? null : ratings.get(ratingNick) ?? null,
        rows: accountId === null ? [] : rowsByAccount.get(accountId) ?? [],
          ...(played ? { replayVehicleIds: played } : {}),
        ...(account ? {
            accountVehicles: account.vehicles, accountRealisticVehicles: account.realisticVehicles,
            accountOtherModeVehicles: account.otherModeVehicles, accountRespawns: account.respawns,
        } : {}),
        ...(candidate.confirmedVehicles === undefined ? {} : { confirmedVehicles: candidate.confirmedVehicles }),
        ...(candidate.locked ? { locked: candidate.locked } : {}),
      }
    }),
    ...(request.setup === undefined ? {} : { setup: request.setup }),
    ...(request.vehicleAlternatives ? { vehicleAlternatives: true as const } : {}),
    ...(vehiclePrior === undefined ? {} : { vehiclePrior }),
    ...(opponents?.crossVehiclePriors ? { crossVehiclePriors: opponents.crossVehiclePriors } : {}),
    ...(opponents?.crossVehicleMeta ? { crossVehicleMeta: opponents.crossVehicleMeta } : {}),
    ...(neuralModel === undefined || !openingReady ? {} : { neuralModel }),
    ...(contextRoleMix ? { contextRoleMix } : {}),
    ...(counterScenarios ? { counterScenarios } : {}),
    ...(equipmentFor ? { equipmentFor } : {}),
  }
  // Refresh the accounts with least replay evidence first. A later request can use the new snapshot.
  userIds.sort((a, b) => (rowsByAccount.get(a)?.length ?? 0) - (rowsByAccount.get(b)?.length ?? 0))
  const missingRosterNicks = [...new Set(candidates.flatMap(({ nickKey, matchedId, accountId }) =>
    matchedId === undefined && (accountId === null || !accounts.has(accountId)) ? roster.get(nickKey) ?? [] : []))]
  return { context, accountIds: userIds, missingRosterNicks }
}

export function readSquadronSetup(
  request: SetupRequest, now: number, vehicles: VehicleDict, database?: DatabaseSync, vehiclePrior?: SetupContext['vehiclePrior'],
  neuralModel?: SetupNeuralModel, opponents?: SetupOpponentHistory, dbPath?: string, scoring?: SetupScoringContext,
): SquadronSetupAnalysis {
  const { context, accountIds, missingRosterNicks } =
    readSetupContext(request, now, vehicles, database, vehiclePrior, neuralModel, opponents, dbPath, scoring)
  return { response: recommendSquadronSetups(context), accountIds, missingRosterNicks }
}

export function readVoiceSetup(
  request: VoiceSetupRequest, now: number, vehicles: VehicleDict, database?: DatabaseSync, vehiclePrior?: SetupContext['vehiclePrior'],
  neuralModel?: SetupNeuralModel, opponents?: SetupOpponentHistory, dbPath?: string, scoring?: SetupScoringContext,
): VoiceSetupPlan {
  const candidates = request.candidates.flatMap(({ nick, wtUserId, standing, room, deaf }, key) =>
    standing === 'guest' || (room === null && deaf) ? [] : [{ key, nick, ...(wtUserId ? { wtUserId } : {}) }])
  const setupRequest: SetupRequest = { clan: request.clan, candidates,
    ...(request.vehicleAlternatives ? { vehicleAlternatives: true as const } : {}) }
  const { context } = readSetupContext(setupRequest, now, vehicles, database, vehiclePrior, neuralModel, opponents, dbPath, scoring)
  return buildVoiceSetupPlan(request, context)
}

/** Build the population prior outside the interactive path, at most once per refresh interval. */
function currentVehiclePrior(dbPath: string, stage: ClanSeasonStage, now: number): SetupContext['vehiclePrior'] {
  const startsAt = stage.startsAt + STAGE_SWITCH_DELAY_SEC
  const sample = setupPriorSampleAt(startsAt, now)
  if (sample === null) return undefined
  const cap = stage.maxBr
  let cache = stagePriorCache
  if (!cache || cache.dbPath !== dbPath || cache.startsAt !== startsAt || cache.cap !== cap) {
    if (cache?.pending) return undefined
    cache = { dbPath, startsAt, cap, sampledAt: 0, refreshAt: 0, pending: false }
    stagePriorCache = cache
  }
  if (now < cache.sampledAt) return undefined
  if (now >= cache.refreshAt && !cache.pending) {
    const entry = cache
    entry.pending = true
    void runWorkerTask({ kind: 'read-setup-vehicle-prior', input: { dbPath, startsAt, cap, now: sample - 1 } },
      { priority: 'background', timeoutMs: 20_000 })
      .then((values) => {
        entry.values = values
        entry.sampledAt = sample
        entry.refreshAt = sample + SETUP_PRIOR_REFRESH_SEC
      }).catch((error: unknown) => {
        entry.refreshAt = now + 60
        if (!isWorkerPoolSchedulingError(error)) console.warn('[platoons] stage vehicle prior unavailable:', error)
      }).finally(() => { entry.pending = false })
  }
  return cache.values
}

/** One background replay pass supplies both interactive entry points for an hour. */
function currentOpponentHistory(dbPath: string, now: number): SetupOpponentHistory | undefined {
  let cache = opponentCache
  if (!cache || cache.dbPath !== dbPath) {
    if (cache?.pending) return undefined
    cache = { dbPath, sampledAt: 0, refreshAt: 0, pending: false }
    opponentCache = cache
  }
  if (now < cache.sampledAt) return undefined
  if (!cache.pending && now >= cache.refreshAt) {
    const entry = cache
    const sampleAt = setupOpponentSampleAt(now)
    entry.pending = true
    void runWorkerTask({ kind: 'read-setup-opponent-history', input: { dbPath, now: sampleAt - 1 } }, { priority: 'background', timeoutMs: 30_000 })
      .then(values => {
        entry.values = values
        entry.sampledAt = sampleAt
        entry.refreshAt = sampleAt + SETUP_OPPONENT_REFRESH_SEC
      }).catch((error: unknown) => {
        entry.refreshAt = now + 60
        if (!isWorkerPoolSchedulingError(error)) console.warn('[platoons] opponent strength unavailable:', error)
      }).finally(() => { entry.pending = false })
  }
  return cache.values
}

function currentContextModel(dbPath: string, cap: number, now: number): SetupMatchContextModel | undefined {
  const key = JSON.stringify([dbPath, cap])
  const entry = contextCache.get(key) ?? { refreshAt: 0 }
  if (!contextRunning && now >= entry.refreshAt) {
    if (!contextCache.has(key) && contextCache.size >= CONTEXT_MAX_CAPS) contextCache.delete(contextCache.keys().next().value!)
    contextCache.set(key, entry)
    contextRunning = true
    void runWorkerTask({ kind: 'read-setup-match-context', input: { dbPath, now, cap } }, { priority: 'background', timeoutMs: 90_000 })
      .then(model => {
        entry.model = model
        entry.refreshAt = now + CONTEXT_REFRESH_SEC
      }).catch((error: unknown) => {
        entry.refreshAt = now + 60
        if (!isWorkerPoolSchedulingError(error)) console.warn('[platoons] matchup model unavailable', error)
      }).finally(() => { contextRunning = false })
  }
  return entry.model && entry.model.sampledAt <= now && now - entry.model.sampledAt <= CONTEXT_MAX_AGE_SEC ? entry.model : undefined
}

export function currentSetupEvidence(dbPath: string, clan: string, stage: ClanSeasonStage | null, now: number,
  observation?: SetupScoringContext, cap = stage?.maxBr ?? null) {
  if (cap === null) return {}
  const scheduled = stage?.maxBr === cap ? stage : null
  const vehiclePrior = scheduled ? currentVehiclePrior(dbPath, scheduled, now) : undefined
  const preferred = activeSetupNeuralModel(clan, now, cap)
  const needsOpponents = preferred !== undefined && preferred.version >= 5 && usesSetupNeuralBrHistory(preferred)
  const opponents = needsOpponents ? currentOpponentHistory(dbPath, now) : undefined
  const neuralModel = needsOpponents && !opponents?.sessions.length ? transferSetupNeuralModel(now, cap) : preferred
  const model = scheduled ? currentContextModel(dbPath, cap, now) : undefined
  const scoring = model || observation ? { ...observation, ...(model ? { model } : {}) } : undefined
  return { ...(vehiclePrior ? { vehiclePrior } : {}), ...(neuralModel ? { neuralModel } : {}), ...(opponents ? { opponents } : {}),
    ...(scoring ? { scoring } : {}) }
}

export function checkSetupDecisionNearTie(request: SetupDecisionRequest, now: number, vehicles: VehicleDict, database: DatabaseSync,
  vehiclePrior?: SetupContext['vehiclePrior'], neuralModel?: SetupNeuralModel, opponents?: SetupOpponentHistory,
  scoring?: SetupScoringContext): boolean {
  const accounts = request.alternatives[0]?.map(seat => seat.wtUserId)
  if (!accounts || request.alternatives.length !== 2) return false
  const ready = new Map(request.ready.map(({ wtUserId, vehicles: confirmed }) => [wtUserId, confirmed]))
  const candidates = accounts.map((wtUserId, key) => ({ key, wtUserId, nick: wtUserId, required: true, confirmedVehicles: ready.get(wtUserId) ?? [] }))
  const { context } = readSetupContext({ clan: request.clan, candidates }, now, vehicles, database, vehiclePrior, neuralModel, opponents, undefined, scoring)
  const scores = request.alternatives.map(seats => {
    const locked = new Map(seats.map(seat => [seat.wtUserId, { vehicleId: seat.vehicleId, role: seat.role }]))
    if (context.players.some(player => !player.accountId || !locked.has(player.accountId))) return null
    return prepareSquadronSetups({ ...context, players: context.players.map(player => ({ ...player, locked: locked.get(player.accountId!)! })) })()
  })
  const gap = scores[0] && scores[1] ? setupLoadoutGap(scores[0], scores[1]) : null
  return gap !== null && gap <= SETUP_NEAR_TIE_SCORE_GAP
}

function setupForecastBr(request: SetupRequest, stage: Pick<ClanSeasonStage, 'maxBr'> | null, observedAt?: number): number | null {
  if (observedAt === undefined && request.br !== undefined && validBattleRating(request.br)) return request.br
  return stage?.maxBr ?? null
}

export async function requestSquadronSetup(
  request: SetupRequest, now: number, priority: WorkerPriority = 'interactive',
  refreshAccounts?: SetupAccountRefresh,
  observation?: SetupScoringContext,
): Promise<SetupResponse> {
  const dbPath = getDbWorkerPath()
  const stage = dbPath === null ? null : observation?.observedAt === undefined ? getClanSeasonContext(request.at ?? now).currentStage
    : stageAt(getScoutStages(), observation.observedAt)
  const cap = setupForecastBr(request, stage, observation?.observedAt)
  const result = dbPath === null ? readSquadronSetup(request, now, await loadCachedVehicleDict(), undefined, undefined,
    transferSetupNeuralModel(now), undefined, undefined, observation)
    : await runWorkerTask({ kind: 'read-squadron-setup', input: {
        dbPath, request, now, ...currentSetupEvidence(dbPath, request.clan, stage, now, observation, cap),
    } }, { priority, timeoutMs: 6_000 })
  refreshAccounts?.(result.accountIds, result.missingRosterNicks)
  return result.response
}

export async function requestVoiceSetup(request: VoiceSetupRequest, now: number): Promise<VoiceSetupPlan> {
  const dbPath = getDbWorkerPath()
  if (dbPath === null) return readVoiceSetup(request, now, await loadCachedVehicleDict(), undefined, undefined, transferSetupNeuralModel(now))
  const stage = getClanSeasonContext(now).currentStage
  return runWorkerTask({ kind: 'read-voice-setup', input: {
    dbPath, request, now, ...currentSetupEvidence(dbPath, request.clan, stage, now),
  } },
    { priority: 'normal', timeoutMs: 6_000 })
}
