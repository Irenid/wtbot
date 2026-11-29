import { stageAt } from '../clan-season.js'
import { getClanSeasonContext, getDbWorkerPath, getScoutStages } from '../db/index.js'
import {
  SETUP_SPAWN_CAPTURE_GRACE_SEC, type SavedSetupDecision, type SetupDecisionReceipt, type SetupDecisionReport,
  type SetupDecisionRequest, type SetupDecisionSeat,
} from '../db/setup-decisions.js'
import { feedVehicleSightings, readScoutFeedCatalog, type ScoutFeed } from '../scout/feed.js'
import type { ScoreboardReadResult } from '../scout/scoreboard-read.js'
import { isWorkerPoolSchedulingError, runWorkerTask } from '../workers/pool.js'
import { plainClanTag } from '../wrpl/render-battle.js'
import { PLATOON_SIZE } from './plan.js'
import { currentSetupEvidence, requestSquadronSetup } from './setup-data.js'
import type { SetupMatchObservation } from './setup-match-context.js'
import type { SetupRequest, SetupResponse } from './setup.js'

export interface SetupDecisionFailure { ok: false; statusCode: 400 | 404 | 409 | 503; code: string; error: string }
export type SetupDecisionWriteResult = { ok: true; receipt: SetupDecisionReceipt } | SetupDecisionFailure
export type SetupSpawnWriteResult = { ok: true; decision: SavedSetupDecision | null } | SetupDecisionFailure

export interface SetupRevisionRequest {
  unspawned: string[]
  spawned?: SetupDecisionSeat[]
  enemyOpeners?: { wtUserId: string; vehicleId: string }[]
}

export type SetupRevisionResult = (SetupResponse & {
  context: Omit<SetupMatchObservation, 'enemyVehicles'> & { observedAt: number; confirmedEnemyOpeners: number }
  roster: { key: number; wtUserId: string }[]
}) | SetupDecisionFailure

const MAX_CAPTURES = 64
const RECONCILE_MS = 2 * 60_000
const DECISION_TIMEOUT_MS = 12_000

interface Capture {
  dbPath: string
  observedAt: number
  image: string
  context: SetupMatchObservation
  friendly: Map<string, string>
  enemies: Map<string, string>
}

const captures = new Map<string, Capture>()
let reconcileTimer: NodeJS.Timeout | undefined
let reconciling: Promise<void> | undefined

const failure = (statusCode: SetupDecisionFailure['statusCode'], code: string, error: string): SetupDecisionFailure =>
  ({ ok: false, statusCode, code, error })

export async function writeSetupDecision(request: SetupDecisionRequest, now: number): Promise<SetupDecisionWriteResult> {
  const dbPath = getDbWorkerPath()
  if (dbPath === null) return failure(503, 'SETUP_STORAGE_UNAVAILABLE', 'Setup decisions require a persistent database')
  const evidence = request.choice === 'random' ? currentSetupEvidence(dbPath, request.clan, getClanSeasonContext(now).currentStage, now) : {}
  return runWorkerTask({ kind: 'record-setup-decision', input: { dbPath, request, now, ...evidence } },
    { priority: 'interactive', timeoutMs: DECISION_TIMEOUT_MS })
}

async function savedSetupDecision(id: string, dbPath: string): Promise<SavedSetupDecision | null> {
  return runWorkerTask({ kind: 'get-setup-decision', input: { dbPath, id } }, { priority: 'interactive', timeoutMs: DECISION_TIMEOUT_MS })
}

export async function setupDecisionReceipt(id: string): Promise<SetupDecisionReceipt | null | SetupDecisionFailure> {
  const dbPath = getDbWorkerPath()
  if (dbPath === null) return failure(503, 'SETUP_STORAGE_UNAVAILABLE', 'Setup decisions require a persistent database')
  return (await savedSetupDecision(id, dbPath))?.receipt ?? null
}

export async function setupDecisionReport(clan: string): Promise<SetupDecisionReport | SetupDecisionFailure> {
  const dbPath = getDbWorkerPath()
  if (dbPath === null) return failure(503, 'SETUP_STORAGE_UNAVAILABLE', 'Setup decisions require a persistent database')
  return runWorkerTask({ kind: 'read-setup-decision-report', input: { dbPath, clan } }, { priority: 'normal', timeoutMs: DECISION_TIMEOUT_MS })
}

function reconcileSetupDecisions(): void {
  const dbPath = getDbWorkerPath()
  if (dbPath === null || reconciling) return
  const now = Math.floor(Date.now() / 1_000)
  reconciling = runWorkerTask({ kind: 'link-setup-decision-outcomes', input: { dbPath, now } },
    { priority: 'background', timeoutMs: 30_000 }).then(({ linked, expired, ambiguous }) => {
    if (linked || expired || ambiguous) console.info(`[platoons] setup decisions linked ${linked}, expired ${expired}, ambiguous ${ambiguous}`)
  }).catch((error: unknown) => {
    if (!isWorkerPoolSchedulingError(error)) console.warn('[platoons] setup outcomes postponed', error)
  }).finally(() => { reconciling = undefined })
}

export function startSetupDecisionLinker(): void {
  if (reconcileTimer || getDbWorkerPath() === null) return
  reconcileTimer = setInterval(reconcileSetupDecisions, RECONCILE_MS)
  reconcileTimer.unref()
  reconcileSetupDecisions()
}

export async function stopSetupDecisionLinker(): Promise<void> {
  if (reconcileTimer) clearInterval(reconcileTimer)
  reconcileTimer = undefined
  await reconciling
}

function inCaptureWindow(decision: SavedSetupDecision, observedAt: number, now: number): boolean {
  const { receipt } = decision
  return receipt.status === 'pending' && observedAt >= receipt.matchStartsAfter && observedAt < receipt.matchStartsBefore
    && observedAt <= now && now - observedAt <= SETUP_SPAWN_CAPTURE_GRACE_SEC
}

function identifiedOpponent(read: ScoreboardReadResult): string | undefined {
  const tags = new Map<string, number>()
  for (const row of read.enemies) {
    if (row.distance !== 0 || !row.tagSeen) continue
    const tag = plainClanTag(row.squadron)
    if (tag) tags.set(tag, (tags.get(tag) ?? 0) + 1)
  }
  return [...tags].find(([, count]) => count > PLATOON_SIZE / 2)?.[0]
}

/** The caller supplies only the feed whose hash was matched to this exact scoreboard image. */
export async function captureSetupDecision(feed: ScoutFeed, read: ScoreboardReadResult): Promise<boolean> {
  const id = feed.setupDecisionId
  const dbPath = getDbWorkerPath()
  if (!id || dbPath === null || read.status !== 'ok' || read.allies.length !== PLATOON_SIZE || read.allies.some(row => row.distance !== 0)) return false
  const observedAt = Math.floor(feed.capturedAt / 1000)
  const decision = await savedSetupDecision(id, dbPath)
  const now = Math.floor(Date.now() / 1000)
  if (!decision || !inCaptureWindow(decision, observedAt, now) || stageAt(getScoutStages(), observedAt)?.maxBr !== decision.receipt.cap) return false
  const allies = new Set(read.allies.map(row => row.userId))
  const chosen = decision.alternatives[decision.receipt.choice]!
  if (allies.size !== PLATOON_SIZE || chosen.some(seat => !allies.has(seat.wtUserId))) return false
  const earlier = captures.get(id)
  if (earlier?.dbPath === dbPath) return earlier.image === feed.imageSha256 && inCaptureWindow(decision, earlier.observedAt, now)
  const tag = identifiedOpponent(read)
  const opponent = tag && tag !== decision.clan ? tag : undefined
  const missionLines = read.missionLines ?? []
  const mission = missionLines.length > 0 || feed.map ? runWorkerTask({ kind: 'read-scout-mission-context', input: {
    dbPath, br: decision.receipt.cap, missionLines, localMap: feed.map ?? null,
  } }, { priority: 'interactive', timeoutMs: DECISION_TIMEOUT_MS }).catch((error: unknown) => {
    if (opponent && isWorkerPoolSchedulingError(error)) return null
    throw error
  }) : null
  const [resolved, catalog] = await Promise.all([mission, feed.lines.length > 0 ? readScoutFeedCatalog() : null])
  if (!resolved && !opponent) return false
  const sightings = catalog ? feedVehicleSightings(feed, read, catalog) : { allies: new Map<string, string>(), enemies: new Map<string, string>() }
  const enemySide = resolved?.enemySide
  const finishedAt = Math.floor(Date.now() / 1000)
  if (getDbWorkerPath() !== dbPath || !inCaptureWindow(decision, observedAt, finishedAt)) return false
  // Capture expiry is measured from the original screenshot. Re-uploading the same image cannot extend it.
  const stored = captures.get(id)
  if (stored?.dbPath === dbPath) return stored.image === feed.imageSha256 && inCaptureWindow(decision, stored.observedAt, finishedAt)
  if (!captures.has(id) && captures.size >= MAX_CAPTURES) captures.delete(captures.keys().next().value!)
  captures.set(id, { dbPath, observedAt, image: feed.imageSha256, friendly: sightings.allies, enemies: sightings.enemies,
    context: { ...(resolved ? { mission: resolved.mission } : {}), ...(enemySide ? { side: enemySide === 'A' ? 'B' : 'A' } : {}),
      ...(opponent ? { opponent } : {}) } })
  return true
}

export function setupRevisionRequest(decision: SavedSetupDecision, capture: Pick<Capture, 'friendly' | 'enemies' | 'context'>,
  input: SetupRevisionRequest): { request: SetupRequest; observation: SetupMatchObservation; roster: { key: number; wtUserId: string }[] } | SetupDecisionFailure {
  const selected = decision.alternatives[decision.receipt.choice]!
  const ready = new Map(decision.ready.map(player => [player.wtUserId, player.vehicles]))
  const flexible = new Set(input.unspawned)
  const reservations = new Set(decision.reserves)
  const spawned = new Map(decision.spawned.map(seat => [seat.wtUserId, seat]))
  const observed = input.spawned ?? []
  if (new Set(observed.map(seat => seat.wtUserId)).size !== observed.length || observed.some(seat => flexible.has(seat.wtUserId))) {
    return failure(400, 'INVALID_SETUP_REVISION', 'Record each deployed seat once and keep it out of the unspawned list')
  }
  for (const seat of observed) {
    const previous = spawned.get(seat.wtUserId)
    if (previous && (previous.role !== seat.role || previous.vehicleId !== seat.vehicleId)) {
      return failure(409, 'SETUP_SEAT_LOCKED', 'A different first spawn is already confirmed for this seat')
    }
    spawned.set(seat.wtUserId, seat)
  }
  if ([...flexible].some(id => !reservations.has(id) || spawned.has(id) || capture.friendly.has(id))) {
    return failure(409, 'SETUP_SEAT_LOCKED', 'Only confirmed unspawned reserves can change their setup')
  }
  const current = selected.map(seat => spawned.get(seat.wtUserId) ?? seat)
  if (current.some(seat => !spawned.has(seat.wtUserId) && capture.friendly.has(seat.wtUserId)
    && capture.friendly.get(seat.wtUserId) !== seat.vehicleId)) {
    return failure(409, 'SETUP_SPAWN_CONFIRMATION_REQUIRED', 'Confirm the deployed player’s vehicle and role to revise this setup')
  }
  const enemies = input.enemyOpeners ?? []
  if (new Set(enemies.map(seat => seat.wtUserId)).size !== enemies.length
    || enemies.some(seat => capture.enemies.get(seat.wtUserId) !== seat.vehicleId)) {
    return failure(409, 'SETUP_ENEMY_OPENING_MISMATCH', 'Confirmed enemy vehicles must match the bound scout report')
  }
  const roster = current.map(({ wtUserId }, key) => ({ key, wtUserId }))
  const candidates = current.map((seat, key) => ({ key, wtUserId: seat.wtUserId, nick: seat.wtUserId, required: true,
    confirmedVehicles: ready.get(seat.wtUserId) ?? [],
    ...(flexible.has(seat.wtUserId) ? {} : { locked: { role: seat.role, vehicleId: seat.vehicleId } }) }))
  return { request: { clan: decision.clan, candidates }, roster,
    observation: { ...capture.context, ...(enemies.length > 0 ? { enemyVehicles: enemies.map(seat => seat.vehicleId) } : {}) } }
}

export async function reviseSetupDecision(id: string, input: SetupRevisionRequest, now: number): Promise<SetupRevisionResult> {
  const dbPath = getDbWorkerPath()
  if (dbPath === null) return failure(503, 'SETUP_STORAGE_UNAVAILABLE', 'Setup decisions require a persistent database')
  let decision = await savedSetupDecision(id, dbPath)
  if (!decision) return failure(404, 'SETUP_DECISION_MISSING', 'Setup decision was not found')
  const capture = captures.get(id)
  if (!capture || capture.dbPath !== dbPath || !inCaptureWindow(decision, capture.observedAt, now)) {
    return failure(409, 'SETUP_CAPTURE_REQUIRED', 'A fresh scout capture of the selected eight is required')
  }
  let revised = setupRevisionRequest(decision, capture, input)
  if ('ok' in revised) return revised
  if (input.spawned?.length) {
    const result = await runWorkerTask({ kind: 'confirm-setup-decision-spawns',
      input: { dbPath, id, now, observedAt: capture.observedAt, spawned: input.spawned } },
      { priority: 'interactive', timeoutMs: DECISION_TIMEOUT_MS })
    if (!result.ok) return result
    decision = result.decision
    if (!decision) return failure(404, 'SETUP_DECISION_MISSING', 'Setup decision was not found')
    revised = setupRevisionRequest(decision, capture, input)
    if ('ok' in revised) return revised
  }
  const { observation, roster, request } = revised
  const response = await requestSquadronSetup(request, now, 'interactive', undefined, { observedAt: capture.observedAt, observation })
  const full = response.recommendations[0]
  if (response.cap !== decision.receipt.cap || full?.assignments.length !== PLATOON_SIZE || full.assignments.some(seat => !seat.confirmed)) {
    return failure(409, 'SETUP_REVISION_INFEASIBLE', 'The frozen seats leave no complete setup at this BR')
  }
  // A concurrent deployment confirmation must invalidate advice computed while its seat was flexible.
  const latest = await savedSetupDecision(id, dbPath)
  if (!latest || !inCaptureWindow(latest, capture.observedAt, Math.floor(Date.now() / 1000))
    || JSON.stringify(latest.spawned) !== JSON.stringify(decision.spawned)) {
    return failure(409, 'SETUP_REVISION_CHANGED', 'A deployment changed while this setup was being computed')
  }
  const { enemyVehicles, ...known } = observation
  return { ...response, roster, context: { ...known, observedAt: capture.observedAt, confirmedEnemyOpeners: enemyVehicles?.length ?? 0 } }
}
