import { createHash, randomInt } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { stageAt, STAGE_SWITCH_DELAY_SEC } from '../clan-season.js'
import { PLATOON_SIZE } from '../platoons/plan.js'
import {
  confirmedSetupVehicleRoles, MAX_SETUP_LOADOUTS, SETUP_ROLES, validSetup,
  type SetupConfirmedVehicle, type SetupCounts, type SetupRole,
} from '../platoons/setup.js'
import { vehicleIdOfModel } from '../wrpl/player-events.js'
import { plainClanTag } from '../wrpl/render-battle.js'
import type { VehicleDict } from '../wrpl/vehicles.js'
import { vehicleCatalogAt } from '../wrpl/vehicle-ratings.js'
import { getClanSeasonContext, getScoutStages } from './index.js'

const MAX_READY = 128
const MATCH_WINDOW_SEC = 30 * 60
const INGEST_GRACE_SEC = 15 * 60
const OUTCOME_WAIT_SEC = 24 * 3_600
export const SETUP_SPAWN_CAPTURE_GRACE_SEC = 300
const LINK_BATCH = 24
const MAX_CANDIDATE_BATTLES = 16
const REPORT_LIMIT = 2_000
const ACCOUNT_ID = /^[1-9]\d{0,19}$/u
const VEHICLE_ID = /^[a-zA-Z0-9_-]{1,160}$/u
const DECISION_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u

export class SetupDecisionError extends Error {
  constructor(readonly statusCode: 400 | 409, readonly code: 'INVALID_SETUP_DECISION' | 'SETUP_DECISION_CONFLICT', message: string) {
    super(message)
    this.name = 'SetupDecisionError'
  }
}

function invalid(message: string): never {
  throw new SetupDecisionError(400, 'INVALID_SETUP_DECISION', message)
}

export interface SetupDecisionSeat {
  wtUserId: string
  role: SetupRole
  vehicleId: string
}

export interface SetupDecisionRequest {
  id: string
  clan: string
  ready: { wtUserId: string; vehicles: SetupConfirmedVehicle[] }[]
  alternatives: SetupDecisionSeat[][]
  choice: number | 'random'
  reserves?: string[]
}

type DecisionState = 'pending' | 'matched' | 'expired' | 'ambiguous'

export interface SetupDecisionReceipt {
  id: string
  cap: number
  decidedAt: number
  matchStartsAfter: number
  matchStartsBefore: number
  choice: number
  probability: number
  status: DecisionState
  outcome?: { sessionId: string; startsAt: number; won: boolean; openerMatches: number }
}

type DecisionPayload = Omit<SetupDecisionRequest, 'id' | 'reserves'> & { reserves: string[] }

export interface SavedSetupDecision {
  receipt: SetupDecisionReceipt
  clan: string
  ready: DecisionPayload['ready']
  alternatives: DecisionPayload['alternatives']
  reserves: string[]
  spawned: SetupDecisionSeat[]
}

interface ReplayOutcome {
  startsAt: number
  won: boolean
  openerMatches: number
  mission: string | null
  opponent: string | null
  actualVehicles: string[]
}

interface DecisionRow {
  id: string
  clan: string
  cap: number
  decided_at: number
  match_starts_after: number
  match_starts_before: number
  choice: number
  probability: number
  state: DecisionState
  session_id: string | null
  result_json: string | null
  request_hash: string
  request_json: string
  spawned_json: string
}

const digest = (value: string): string => createHash('sha256').update(value).digest('hex')
const compare = (a: string, b: string): number => a < b ? -1 : Number(a > b)

function canonicalRequest(input: SetupDecisionRequest): DecisionPayload {
  const clan = plainClanTag(input.clan)
  if (!DECISION_ID.test(input.id) || !clan || clan.length > 32
    || input.ready.length < PLATOON_SIZE || input.ready.length > MAX_READY
    || input.alternatives.length < 1 || input.alternatives.length > 2
    || (input.choice === 'random' ? input.alternatives.length !== 2
      : !Number.isInteger(input.choice) || input.choice < 0 || input.choice >= input.alternatives.length)) {
    invalid('Invalid setup decision identifier, roster or choice')
  }
  const available = new Map<string, Set<string>>()
  const ready = input.ready.map(({ wtUserId, vehicles }) => {
    const ids = new Set<string>()
    if (!ACCOUNT_ID.test(wtUserId) || available.has(wtUserId) || vehicles.length > MAX_SETUP_LOADOUTS) {
      invalid('Ready players must have distinct War Thunder accounts and bounded vehicle lists')
    }
    available.set(wtUserId, ids)
    const loadouts = vehicles.map(({ id, groundRbBr, scoutUav }) => {
      if (!VEHICLE_ID.test(id) || ids.has(id) || (groundRbBr !== undefined && !Number.isFinite(groundRbBr))) {
        invalid('Each confirmed vehicle must be listed once per player')
      }
      ids.add(id)
      return { id, ...(groundRbBr === undefined ? {} : { groundRbBr }), ...(scoutUav ? { scoutUav: true } : {}) }
    }).sort((a, b) => compare(a.id, b.id))
    return { wtUserId, vehicles: loadouts }
  }).sort((a, b) => compare(a.wtUserId, b.wtUserId))
  const alternatives = input.alternatives.map(seats => {
    const ids = new Set<string>()
    const counts: SetupCounts = { air: 0, spaa: 0, drone: 0, tank: 0 }
    const sorted = seats.map(({ wtUserId, role, vehicleId }) => {
      if (ids.has(wtUserId) || !SETUP_ROLES.includes(role) || !available.get(wtUserId)?.has(vehicleId)) {
        invalid('Every seat requires a distinct ready player and a confirmed vehicle')
      }
      counts[role]++
      ids.add(wtUserId)
      return { wtUserId, role, vehicleId }
    }).sort((a, b) => compare(a.wtUserId, b.wtUserId))
    if (!validSetup(counts)) invalid('Each alternative must be a legal eight-player setup')
    return sorted
  })
  const [first, second] = alternatives
  if (second && (first!.some((seat, i) => seat.wtUserId !== second[i]!.wtUserId)
    || first!.every((seat, i) => seat.vehicleId === second[i]!.vehicleId))) {
    invalid('Alternatives must change an opening vehicle and keep the same eight accounts')
  }
  const reserves = [...input.reserves ?? []].sort(compare)
  if (reserves.length !== new Set(reserves).size || reserves.some(id => !first!.some(seat => seat.wtUserId === id))) {
    invalid('Reserves must be distinct accounts in the selected roster')
  }
  return { clan, ready, alternatives, choice: input.choice, reserves }
}

function receipt(row: DecisionRow): SetupDecisionReceipt {
  const outcome = row.result_json === null ? undefined : JSON.parse(row.result_json) as ReplayOutcome
  return {
    id: row.id, cap: row.cap / 10, decidedAt: row.decided_at,
    matchStartsAfter: row.match_starts_after, matchStartsBefore: row.match_starts_before,
    choice: row.choice, probability: row.probability, status: row.state,
    ...(outcome === undefined || row.session_id === null ? {} : { outcome: {
      sessionId: row.session_id, startsAt: outcome.startsAt, won: outcome.won, openerMatches: outcome.openerMatches,
    } }),
  }
}

function savedDecision(row: DecisionRow): SavedSetupDecision {
  const { clan, ready, alternatives, reserves } = JSON.parse(row.request_json) as DecisionPayload
  const spawned = JSON.parse(row.spawned_json) as SetupDecisionSeat[]
  return { receipt: receipt(row), clan, ready, alternatives, reserves: reserves ?? [], spawned }
}

export function getSetupDecision(id: string, database: DatabaseSync): SavedSetupDecision | null {
  const row = database.prepare('SELECT * FROM setup_decisions WHERE id = ?').get(id) as unknown as DecisionRow | undefined
  return row ? savedDecision(row) : null
}

/** The first confirmed spawn is immutable while the current battle's flexible seats can be revised. */
export function confirmSetupDecisionSpawns(id: string, observations: readonly SetupDecisionSeat[], now: number,
  vehicles: VehicleDict, database: DatabaseSync, observedAt = now): SavedSetupDecision | null {
  if (observations.length > PLATOON_SIZE || !Number.isSafeInteger(now)) invalid('Invalid spawn observations')
  const read = database.prepare('SELECT * FROM setup_decisions WHERE id = ?')
  const save = database.prepare(`
    UPDATE setup_decisions SET spawned_json = ? WHERE id = ? AND state = 'pending' AND spawned_json = ?
  `)
  const observedCatalog = observedAt < now ? vehicleCatalogAt(vehicles, observedAt) : vehicles
  // A concurrent update can win only by adding another of the eight immutable accounts.
  for (let attempt = 0; attempt <= PLATOON_SIZE; attempt++) {
    const row = read.get(id) as unknown as DecisionRow | undefined
    if (!row) return null
    if (row.state !== 'pending' || now < row.match_starts_after || now > row.match_starts_before + SETUP_SPAWN_CAPTURE_GRACE_SEC) {
      throw new SetupDecisionError(409, 'SETUP_DECISION_CONFLICT', 'The setup decision has no active battle window')
    }
    const decision = savedDecision(row)
    const confirmed = new Map(decision.spawned.map(seat => [seat.wtUserId, seat]))
    for (const { wtUserId, role, vehicleId } of observations) {
      const previous = confirmed.get(wtUserId)
      if (previous) {
        if (previous.role !== role || previous.vehicleId !== vehicleId) {
          throw new SetupDecisionError(409, 'SETUP_DECISION_CONFLICT', 'A different first spawn is already confirmed for this seat')
        }
        continue
      }
      const loadout = decision.ready.find(player => player.wtUserId === wtUserId)?.vehicles.find(vehicle => vehicle.id === vehicleId)
      if (!decision.alternatives[0]!.some(seat => seat.wtUserId === wtUserId) || !loadout
        || !confirmedSetupVehicleRoles(loadout, observedCatalog[vehicleId], decision.receipt.cap).includes(role)) {
        invalid('A first spawn must use a confirmed legal loadout for a selected account')
      }
      confirmed.set(wtUserId, { wtUserId, role, vehicleId })
    }
    if (confirmed.size === decision.spawned.length) return decision
    const spawned = [...confirmed.values()].sort((a, b) => compare(a.wtUserId, b.wtUserId))
    if (save.run(JSON.stringify(spawned), id, row.spawned_json).changes) return { ...decision, spawned }
  }
  throw new SetupDecisionError(409, 'SETUP_DECISION_CONFLICT', 'Another confirmation changed the setup decision')
}

export function recordSetupDecision(input: SetupDecisionRequest, now: number, vehicles: VehicleDict,
  database: DatabaseSync): SetupDecisionReceipt {
  const request = canonicalRequest(input)
  const json = JSON.stringify(request)
  const hash = digest(json)
  const read = database.prepare('SELECT * FROM setup_decisions WHERE id = ?')
  const requireSame = (row: DecisionRow | undefined): SetupDecisionReceipt => {
    if (!row || row.request_hash !== hash) {
      throw new SetupDecisionError(409, 'SETUP_DECISION_CONFLICT', 'A different choice already uses this identifier or roster and time')
    }
    return receipt(row)
  }
  const existing = read.get(input.id) as unknown as DecisionRow | undefined
  if (existing) return requireSame(existing)

  const stage = getClanSeasonContext(now, database).currentStage
  if (!stage) invalid('There is no scheduled squadron battle stage')
  const startsAfter = Math.max(now, stage.startsAt + STAGE_SWITCH_DELAY_SEC)
  const startsBefore = Math.min(startsAfter + MATCH_WINDOW_SEC, stage.endsAt + STAGE_SWITCH_DELAY_SEC)
  if (startsAfter >= startsBefore) invalid('The selected squadron battle stage has ended')
  const eligibility = new Map(request.ready.map(({ wtUserId, vehicles: confirmed }) => [wtUserId,
    new Map(confirmed.map(loadout => [loadout.id, confirmedSetupVehicleRoles(loadout, vehicles[loadout.id], stage.maxBr)]))]))
  if (request.alternatives.some(seats => seats.some(seat => !eligibility.get(seat.wtUserId)?.get(seat.vehicleId)?.includes(seat.role)))) {
    invalid('An opening assignment is ineligible at the scheduled BR')
  }
  const selection = request.choice === 'random' ? randomInt(2) : request.choice
  const accounts = request.alternatives[0]!.map(seat => seat.wtUserId)
  // One insert makes the random assignment and its propensity immutable across workers and retries.
  database.prepare(`
    INSERT INTO setup_decisions (id, clan, decided_at, stage_starts_at, cap, match_starts_after, match_starts_before,
      roster_key, anchor_user_id, request_hash, request_json, choice, probability, next_check_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
  `).run(input.id, request.clan, now, stage.startsAt, Math.round(10 * stage.maxBr), startsAfter, startsBefore,
    digest(accounts.join(',')), accounts[0]!, hash, json, selection, request.choice === 'random' ? 0.5 : 1,
    startsBefore + INGEST_GRACE_SEC)
  return requireSame(read.get(input.id) as unknown as DecisionRow | undefined)
}

interface PendingDecision {
  id: string
  clan: string
  decided_at: number
  stage_starts_at: number
  cap: number
  match_starts_after: number
  match_starts_before: number
  roster_key: string
  anchor_user_id: string
  choice: number
}

interface CandidateBattle {
  session_id: string
  team: number
  start_time: number
  duration_sec: number
  team_won: number
  ingested_at: number
  scene_revision: string
  mission_settings: string | null
  roster: string
}

interface ReplaySeat {
  user_id: string
  clan_tag: string
  team: number
  vehicle: string | null
}

function majorityClan(rows: readonly ReplaySeat[]): string | null {
  const counts = new Map<string, number>()
  for (const { clan_tag } of rows) {
    const clan = plainClanTag(clan_tag)
    if (!clan) continue
    const count = (counts.get(clan) ?? 0) + 1
    if (count > PLATOON_SIZE / 2) return clan
    counts.set(clan, count)
  }
  return null
}

/** Resolve only one attributable finished battle per saved choice and one choice per replay side. */
export function linkSetupDecisionOutcomes(now: number, database: DatabaseSync): { linked: number; expired: number; ambiguous: number } {
  const pending = database.prepare(`
    SELECT id, clan, decided_at, stage_starts_at, cap, match_starts_after, match_starts_before, roster_key, anchor_user_id, choice
    FROM setup_decisions WHERE state = 'pending' AND next_check_at <= ? ORDER BY next_check_at, id LIMIT ?
  `).all(now, LINK_BATCH) as unknown as PendingDecision[]
  const totals = { linked: 0, expired: 0, ambiguous: 0 }
  if (!pending.length) return totals
  const stages = getScoutStages(database)
  const nextChoice = database.prepare(`
    SELECT decided_at FROM setup_decisions WHERE clan = ? AND stage_starts_at = ? AND roster_key = ?
      AND decided_at > ? ORDER BY decided_at LIMIT 1
  `)
  const candidates = database.prepare(`
    SELECT b.session_id, b.start_time, b.duration_sec, b.team_won, b.ingested_at, b.scene_revision, b.mission_settings, p.team,
      (SELECT json_group_array(json_object(
        'user_id', member.user_id, 'clan_tag', member.clan_tag, 'team', member.team,
        'vehicle', CASE WHEN json_valid(member.played_vehicles) THEN
          CASE WHEN json_type(member.played_vehicles, '$[0]') = 'text' THEN json_extract(member.played_vehicles, '$[0]') END
        END
      ) ORDER BY member.user_id) FROM battle_players member WHERE member.session_id = b.session_id
        AND member.team IN (1, 2) AND member.squad_id = 4095 + member.team
        AND member.bot_user_id IS NULL AND member.slot_nick IS NULL AND member.nick NOT GLOB 'coop/*'
        AND member.user_id GLOB '[1-9]*' AND member.user_id NOT GLOB '*[^0-9]*' AND length(member.user_id) <= 20) AS roster
    FROM battles b INDEXED BY idx_battles_start
    CROSS JOIN battle_players p ON p.session_id = b.session_id AND p.user_id = ?
    WHERE b.start_time >= ? AND b.start_time < ? AND p.team IN (1, 2)
      AND p.squad_id = 4095 + p.team AND p.bot_user_id IS NULL AND p.slot_nick IS NULL
    ORDER BY b.start_time, b.session_id LIMIT ?
  `)
  const age = database.prepare(`UPDATE setup_decisions SET state = ?, next_check_at = ? WHERE id = ? AND state = 'pending'`)
  const save = database.prepare(`
    UPDATE setup_decisions SET state = 'matched', session_id = ?, team = ?, result_json = ?
    WHERE id = ? AND state = 'pending'
      AND NOT EXISTS (SELECT 1 FROM setup_decisions WHERE session_id = ? AND team = ?)
      AND EXISTS (SELECT 1 FROM battles WHERE session_id = ? AND scene_revision = ?)
  `)
  const claimed = database.prepare('SELECT 1 FROM setup_decisions WHERE session_id = ? AND team = ? AND id <> ?')
  const read = database.prepare('SELECT request_json FROM setup_decisions WHERE id = ?')
  for (const decision of pending) {
    const next = nextChoice.get(decision.clan, decision.stage_starts_at, decision.roster_key, decision.decided_at) as { decided_at: number } | undefined
    const before = Math.min(decision.match_starts_before, next?.decided_at ?? Infinity)
    const battles = candidates.all(decision.anchor_user_id, decision.match_starts_after, before, MAX_CANDIDATE_BATTLES + 1) as unknown as CandidateBattle[]
    const matches = [] as { battle: CandidateBattle; own: ReplaySeat[]; opponent: string | null }[]
    for (const battle of battles) {
      const stage = stageAt(stages, battle.start_time)
      if (stage?.startsAt !== decision.stage_starts_at || Math.round(10 * stage.maxBr) !== decision.cap) continue
      const seats = JSON.parse(battle.roster) as ReplaySeat[]
      const own = seats.filter(seat => seat.team === battle.team)
      if (own.length !== PLATOON_SIZE || majorityClan(own) !== decision.clan
        || digest(own.map(seat => seat.user_id).join(',')) !== decision.roster_key) continue
      const opposing = seats.filter(seat => seat.team !== battle.team)
      matches.push({ battle, own, opponent: opposing.length === PLATOON_SIZE ? majorityClan(opposing) : null })
    }
    if (battles.length > MAX_CANDIDATE_BATTLES || matches.length > 1) {
      totals.ambiguous += Number(age.run('ambiguous', now, decision.id).changes)
      continue
    }
    const match = matches[0]
    if (match) {
      const { battle, own, opponent } = match
      const actualVehicles = own.map(seat => seat.vehicle ? vehicleIdOfModel(seat.vehicle) : '')
      if (battle.duration_sec > 0 && battle.start_time + battle.duration_sec <= now && battle.ingested_at <= now
        && (battle.team_won === 1 || battle.team_won === 2) && actualVehicles.every(vehicle => VEHICLE_ID.test(vehicle))) {
        const { request_json } = read.get(decision.id) as { request_json: string }
        const { alternatives } = JSON.parse(request_json) as DecisionPayload
        const selected = alternatives[decision.choice]!
        const openerMatches = selected.filter((seat, i) => seat.vehicleId === actualVehicles[i]).length
        const outcome: ReplayOutcome = {
          startsAt: battle.start_time, won: battle.team_won === battle.team, openerMatches, actualVehicles,
          mission: battle.mission_settings?.trim().toLowerCase() || null, opponent: opponent !== decision.clan ? opponent : null,
        }
        const linked = save.run(battle.session_id, battle.team, JSON.stringify(outcome), decision.id, battle.session_id, battle.team,
          battle.session_id, battle.scene_revision)
        if (linked.changes) { totals.linked++; continue }
        if (claimed.get(battle.session_id, battle.team, decision.id)) {
          totals.ambiguous += Number(age.run('ambiguous', now, decision.id).changes)
          continue
        }
        // A concurrent reparse can change the evidence between the read and the link.
      }
    }
    const until = decision.match_starts_before + OUTCOME_WAIT_SEC
    if (now >= until) totals.expired += Number(age.run('expired', now, decision.id).changes)
    else age.run('pending', Math.min(until, now + INGEST_GRACE_SEC), decision.id)
  }
  return totals
}

interface DecisionSummary {
  decisions: number
  pending: number
  matched: number
  expired: number
  ambiguous: number
  wins: number
  playedAsChosen: number
}

interface MatchComparison {
  mission: string
  opponent: string
  arms: [DecisionSummary, DecisionSummary]
}

interface DecisionComparison {
  cap: number
  alternatives: [string[], string[]]
  arms: [DecisionSummary, DecisionSummary]
  contexts: (MatchComparison & { winRateDifference: number | null })[]
}

export interface SetupDecisionReport {
  decisions: number
  truncated: boolean
  manual: DecisionSummary
  randomized: DecisionSummary
  comparisons: DecisionComparison[]
}

const summary = (): DecisionSummary => ({ decisions: 0, pending: 0, matched: 0, expired: 0, ambiguous: 0, wins: 0, playedAsChosen: 0 })

function summarize(totals: DecisionSummary, state: DecisionState, outcome: ReplayOutcome | null): void {
  totals.decisions++
  totals[state]++
  if (outcome?.won) totals.wins++
  if (outcome?.openerMatches === PLATOON_SIZE) totals.playedAsChosen++
}

/** Report by advertised randomized arm, including deviations and missing outcomes. */
export function readSetupDecisionReport(clan: string, database: DatabaseSync): SetupDecisionReport {
  const core = plainClanTag(clan)
  if (!core) invalid('A squadron tag is required')
  const rows = database.prepare(`
    SELECT cap, choice, probability, state, result_json, json_extract(request_json, '$.alternatives') AS alternatives
    FROM setup_decisions INDEXED BY idx_setup_decisions_clan_time
    WHERE clan = ? ORDER BY decided_at DESC, id LIMIT ?
  `).iterate(core, REPORT_LIMIT + 1) as unknown as Iterable<Pick<DecisionRow, 'cap' | 'choice' | 'probability' | 'state' | 'result_json'> & { alternatives: string }>
  const result: SetupDecisionReport = { decisions: 0, truncated: false, manual: summary(), randomized: summary(), comparisons: [] }
  const comparisons = new Map<string, Omit<DecisionComparison, 'contexts'> & { contexts: Map<string, MatchComparison> }>()
  for (const row of rows) {
    if (result.decisions === REPORT_LIMIT) { result.truncated = true; break }
    result.decisions++
    const outcome = row.result_json === null ? null : JSON.parse(row.result_json) as ReplayOutcome
    const randomized = row.probability === 0.5
    summarize(randomized ? result.randomized : result.manual, row.state, outcome)
    if (!randomized) continue
    const [first, second] = JSON.parse(row.alternatives) as [SetupDecisionSeat[], SetupDecisionSeat[]]
    const order = compare(JSON.stringify(first), JSON.stringify(second)) <= 0
    const options = order ? [first, second] as const : [second, first] as const
    const key = digest(JSON.stringify([row.cap, options]))
    let compared = comparisons.get(key)
    if (!compared) {
      compared = { cap: row.cap / 10, alternatives: [options[0].map(seat => seat.vehicleId), options[1].map(seat => seat.vehicleId)],
        arms: [summary(), summary()], contexts: new Map() }
      comparisons.set(key, compared)
    }
    const arm = order ? row.choice : 1 - row.choice
    summarize(compared.arms[arm]!, row.state, outcome)
    if (!outcome?.mission || !outcome.opponent) continue
    const contextKey = JSON.stringify([outcome.mission, outcome.opponent])
    let context = compared.contexts.get(contextKey)
    if (!context) {
      context = { mission: outcome.mission, opponent: outcome.opponent, arms: [summary(), summary()] }
      compared.contexts.set(contextKey, context)
    }
    summarize(context.arms[arm]!, row.state, outcome)
  }
  result.comparisons = [...comparisons.values()].map(({ contexts, ...comparison }) => ({ ...comparison,
    contexts: [...contexts.values()].map(context => {
      const [a, b] = context.arms
      return { ...context, winRateDifference: a.matched && b.matched ? b.wins / b.matched - a.wins / a.matched : null }
    }),
  }))
  return result
}
