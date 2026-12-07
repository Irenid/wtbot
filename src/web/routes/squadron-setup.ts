import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import { MAX_BATTLE_RATING, validBattleRating } from '../../clan-season.js'
import type { SetupDecisionRequest } from '../../db/setup-decisions.js'
import {
  LocalMatchTelemetryStore,
  type LocalTelemetryUpdateInput,
} from '../../platoons/local-client-8111.js'
import { PLATOON_SIZE } from '../../platoons/plan.js'
import type { SetupScoringContext } from '../../platoons/setup-data.js'
import type { SetupRevisionRequest } from '../../platoons/setup-decision-service.js'
import type { SetupMatchObservation } from '../../platoons/setup-match-context.js'
import {
  MAX_SETUP_AIR, MAX_SETUP_LOADOUTS, SETUP_COUNTER_TRIGGERS, SETUP_ROLES, validSetup, type SetupRequest,
} from '../../platoons/setup.js'
import { isWorkerPoolSchedulingError } from '../../workers/pool.js'
import { plainClanTag } from '../../wrpl/render-battle.js'
import type { WebDeps } from '../types.js'

const REQUESTS_PER_MINUTE = 24
const MAX_ACTIVE = 2
const MAX_CANDIDATES = 128
const BODY_LIMIT = 1_024 * 1_024
const CLOCK_TOLERANCE_SEC = 120
const path = '/api/squadron-setup'
const decisionsPath = `${path}/decisions`
const telemetryPath = `${path}/telemetry`
const clanTag = { type: 'string', minLength: 1, maxLength: 32 } as const
const missionPath = { type: 'string', pattern: '^gamedata/missions/(?:[a-z0-9_-]+/)*[a-z0-9_-]+\\.blk$', maxLength: 200 } as const
const spawnSide = { enum: ['A', 'B'] } as const
const wtUserId = { type: 'string', pattern: '^[1-9][0-9]{0,19}$' } as const
const vehicleId = { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,160}$' } as const
const decisionId = { type: 'string', pattern: '^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$' } as const
const decisionParams = { type: 'object', required: ['id'], properties: { id: decisionId } } as const
const count = { type: 'integer', minimum: 0 } as const
const key = { ...count, maximum: Number.MAX_SAFE_INTEGER } as const
const seats = { ...count, maximum: PLATOON_SIZE } as const
const battleRating = { type: 'number', minimum: 1, maximum: MAX_BATTLE_RATING } as const
const roles = {
  type: 'object', additionalProperties: false, required: SETUP_ROLES,
  properties: { air: { ...seats, maximum: MAX_SETUP_AIR }, spaa: seats, drone: seats, tank: seats },
} as const
const confirmedVehicles = {
  type: 'array', maxItems: MAX_SETUP_LOADOUTS, items: {
    type: 'object', additionalProperties: false, required: ['id'],
    properties: { id: vehicleId, groundRbBr: battleRating, scoutUav: { type: 'boolean' } },
  },
} as const
const seat = {
  type: 'object', additionalProperties: false, required: ['wtUserId', 'role', 'vehicleId'],
  properties: { wtUserId, vehicleId, role: { enum: SETUP_ROLES } },
} as const
const setupResponse = {
  type: 'object', required: ['ok', 'cap', 'recommendations'],
  properties: {
    ok: { const: true }, cap: { type: ['number', 'null'] },
    recommendations: {
      type: 'array', maxItems: 3,
      items: {
        type: 'object', required: ['setup', 'assignments', 'missing'],
        properties: {
          setup: roles, missing: roles, nearTie: { const: true },
          reserveKeys: { type: 'array', maxItems: 2, items: key },
          counterPlans: {
            type: 'array', maxItems: SETUP_COUNTER_TRIGGERS.length,
            items: {
              type: 'object', required: ['trigger', 'swaps'],
              properties: {
                trigger: { enum: SETUP_COUNTER_TRIGGERS },
                swaps: {
                  type: 'array', maxItems: 2,
                  items: {
                    type: 'object', required: ['key', 'fromRole', 'toRole', 'vehicleId', 'vehicle', 'scoreDifference'],
                    properties: {
                      key, fromRole: { enum: SETUP_ROLES }, toRole: { enum: SETUP_ROLES },
                      vehicleId, vehicle: { type: 'string' }, scoreDifference: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
          assignments: {
            type: 'array', maxItems: PLATOON_SIZE,
            items: {
              type: 'object', required: ['key', 'role', 'vehicle', 'battles', 'capBattles', 'evidence'],
              properties: {
                key, role: { enum: SETUP_ROLES }, vehicle: { type: ['string', 'null'] },
                battles: count, capBattles: count, evidence: { enum: ['played', 'lineup', 'account', 'confirmed', 'none'] },
                vehicleId, vehicleCapStarts: count, formerRatingCapStarts: count,
                otherModeUse: { const: true }, confirmed: { const: true }, locked: { const: true },
              },
            },
          },
        },
      },
    },
  },
} as const

/** Private bot-to-bot API, registered outside the public site. */
export const squadronSetupRoutes: FastifyPluginAsync<{
  recommend: NonNullable<WebDeps['requestSquadronSetup']>
  decisions: WebDeps['setupDecisions']
}> = async (app, { recommend, decisions }) => {
  const telemetry = new LocalMatchTelemetryStore()
  let active = 0
  let requests = 0
  let windowStart = 0

  app.addHook('onRequest', async (_request, reply) => { reply.header('Cache-Control', 'private, no-store') })

  async function run<T>(now: number, reply: FastifyReply, operation: () => Promise<T>) {
    if (now >= windowStart + 60) { windowStart = now; requests = 0 }
    if (++requests > REQUESTS_PER_MINUTE) {
      const retryAfterSec = Math.max(1, windowStart + 60 - now)
      return reply.code(429).header('Retry-After', retryAfterSec).send({ ok: false, code: 'RATE_LIMIT', retryAfterSec })
    }
    if (active >= MAX_ACTIVE) return reply.code(503).send({ ok: false, code: 'SETUP_BUSY' })
    active++
    try {
      return await operation()
    } catch (error) {
      if (isWorkerPoolSchedulingError(error)) return reply.code(503).send({ ok: false, code: 'SETUP_BUSY' })
      throw error
    } finally {
      active--
    }
  }

  app.post<{ Body: SetupRequest & { observation?: SetupMatchObservation } }>(path, {
    bodyLimit: BODY_LIMIT,
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['clan', 'candidates'],
        properties: {
          clan: clanTag,
          at: key,
          br: battleRating,
          candidates: {
            type: 'array', maxItems: MAX_CANDIDATES,
            items: {
              type: 'object', additionalProperties: false, required: ['key', 'nick'],
              properties: {
                key,
                nick: { type: 'string', minLength: 1, maxLength: 64 },
                wtUserId, required: { type: 'boolean' }, confirmedVehicles,
              },
            },
          },
          setup: roles,
          observation: {
            type: 'object',
            additionalProperties: false,
            properties: {
              mission: missionPath,
              side: spawnSide,
              opponent: clanTag,
              enemyVehicles: { type: 'array', maxItems: PLATOON_SIZE, items: vehicleId },
            },
          },
        },
      },
      response: { 200: setupResponse },
    },
  }, async (request, reply) => {
    const now = Math.floor(Date.now() / 1_000)
    const { candidates, setup, at, br, observation } = request.body
    const clan = plainClanTag(request.body.clan)
    const keys = new Set(candidates.map(({ key }) => key))
    if (!clan || keys.size !== candidates.length || candidates.some(({ nick, confirmedVehicles }) => !nick.trim()
      || (confirmedVehicles && new Set(confirmedVehicles.map(vehicle => vehicle.id)).size !== confirmedVehicles.length))
      || candidates.filter(candidate => candidate.required).length > PLATOON_SIZE
      || (setup && !validSetup(setup))
      || (at !== undefined && at < now - CLOCK_TOLERANCE_SEC) || (br !== undefined && !validBattleRating(br))) {
      return reply.code(400).send({ ok: false, code: 'INVALID_SETUP', error: 'Invalid gathering, candidates or setup' })
    }
    const { observation: _ignored, ...rest } = request.body
    const body: SetupRequest = { ...rest, clan, candidates: candidates.map(candidate => ({ ...candidate, nick: candidate.nick.trim() })) }
    const storedTelemetry = telemetry.toObservation(clan, now)
    const mergedObservation: SetupMatchObservation | undefined = storedTelemetry || observation
      ? {
          ...(storedTelemetry?.observation ?? {}),
          ...(observation ?? {}),
        }
      : undefined
    const scoring: SetupScoringContext | undefined = mergedObservation && Object.keys(mergedObservation).length > 0
      ? { observation: mergedObservation, observedAt: storedTelemetry?.observedAt ?? now }
      : undefined
    return run(now, reply, () => recommend(body, now, scoring))
  })

  app.post<{ Body: LocalTelemetryUpdateInput }>(telemetryPath, {
    bodyLimit: 16 * 1_024,
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['clan', 'inBattle'],
        properties: {
          clan: clanTag,
          inBattle: { type: 'boolean' },
          mapGeneration: { type: ['integer', 'null'], minimum: 0, maximum: 1_000_000_000 },
          mission: { anyOf: [missionPath, { type: 'null' }] },
          side: { anyOf: [spawnSide, { type: 'null' }] },
          opponent: { anyOf: [clanTag, { type: 'null' }] },
          enemyVehicles: { type: 'array', maxItems: PLATOON_SIZE, items: vehicleId },
          objectives: { type: 'array', maxItems: 16, items: { type: 'string', maxLength: 200 } },
          observedAt: key,
        },
      },
    },
  }, async (request, reply) => {
    const now = Math.floor(Date.now() / 1_000)
    const clan = plainClanTag(request.body.clan)
    if (!clan) {
      return reply.code(400).send({ ok: false, code: 'INVALID_TELEMETRY', error: 'A valid squadron tag is required' })
    }
    const stored = telemetry.update(request.body, now)
    return { ok: true, active: stored !== null, telemetry: stored }
  })

  app.get<{ Querystring: { clan: string } }>(telemetryPath, {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        required: ['clan'],
        properties: { clan: clanTag },
      },
    },
  }, async (request, reply) => {
    const clan = plainClanTag(request.query.clan)
    if (!clan) {
      return reply.code(400).send({ ok: false, code: 'INVALID_TELEMETRY', error: 'A valid squadron tag is required' })
    }
    const now = Math.floor(Date.now() / 1_000)
    const stored = telemetry.get(clan, now)
    return { ok: true, active: stored !== null, telemetry: stored }
  })

  if (!decisions) return

  app.post<{ Body: SetupDecisionRequest }>(decisionsPath, {
    bodyLimit: BODY_LIMIT,
    schema: { body: {
      type: 'object', additionalProperties: false, required: ['id', 'clan', 'ready', 'alternatives', 'choice'],
      properties: {
        id: decisionId, clan: clanTag,
        ready: { type: 'array', minItems: PLATOON_SIZE, maxItems: MAX_CANDIDATES, items: {
          type: 'object', additionalProperties: false, required: ['wtUserId', 'vehicles'],
          properties: { wtUserId, vehicles: confirmedVehicles },
        } },
        alternatives: { type: 'array', minItems: 1, maxItems: 2,
          items: { type: 'array', minItems: PLATOON_SIZE, maxItems: PLATOON_SIZE, items: seat } },
        choice: { anyOf: [{ const: 0 }, { const: 1 }, { const: 'random' }] },
        reserves: { type: 'array', maxItems: PLATOON_SIZE, uniqueItems: true, items: wtUserId },
      },
    } },
  }, (request, reply) => {
    const now = Math.floor(Date.now() / 1_000)
    return run(now, reply, async () => {
      const result = await decisions.record(request.body, now)
      return result.ok ? result : reply.code(result.statusCode).send(result)
    })
  })

  app.get<{ Params: { id: string } }>(`${decisionsPath}/:id`, { schema: { params: decisionParams } }, (request, reply) => {
    const now = Math.floor(Date.now() / 1_000)
    return run(now, reply, async () => {
      const receipt = await decisions.receipt(request.params.id)
      if (!receipt) return reply.code(404).send({ ok: false, code: 'SETUP_DECISION_MISSING', error: 'Setup decision was not found' })
      return 'ok' in receipt ? reply.code(receipt.statusCode).send(receipt) : { ok: true, receipt }
    })
  })

  app.get<{ Querystring: { clan: string } }>(`${decisionsPath}/report`, {
    schema: { querystring: { type: 'object', required: ['clan'], properties: { clan: clanTag } } },
  }, (request, reply) => {
    const clan = plainClanTag(request.query.clan)
    if (!clan) return reply.code(400).send({ ok: false, code: 'INVALID_SETUP_DECISION', error: 'A squadron tag is required' })
    const now = Math.floor(Date.now() / 1_000)
    return run(now, reply, async () => {
      const report = await decisions.report(clan)
      return 'ok' in report ? reply.code(report.statusCode).send(report) : { ok: true, report }
    })
  })

  app.post<{ Params: { id: string }; Body: SetupRevisionRequest }>(`${decisionsPath}/:id/revise`, {
    bodyLimit: 16 * 1_024,
    schema: { params: decisionParams, body: {
      type: 'object', additionalProperties: false, required: ['unspawned'],
      properties: {
        unspawned: { type: 'array', maxItems: PLATOON_SIZE, uniqueItems: true, items: wtUserId },
        spawned: { type: 'array', maxItems: PLATOON_SIZE, items: seat },
        enemyOpeners: { type: 'array', maxItems: PLATOON_SIZE, items: {
          type: 'object', additionalProperties: false, required: ['wtUserId', 'vehicleId'], properties: { wtUserId, vehicleId },
        } },
      },
    } },
  }, (request, reply) => {
    const now = Math.floor(Date.now() / 1_000)
    return run(now, reply, async () => {
      const result = await decisions.revise(request.params.id, request.body, now)
      return result.ok ? result : reply.code(result.statusCode).send(result)
    })
  })
}
