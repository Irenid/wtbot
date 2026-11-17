import type { FastifyPluginAsync } from 'fastify'
import { getDbWorkerPath } from '../../db/index.js'
import { runWorkerTask } from '../../workers/pool.js'
import { plainClanTag } from '../../wrpl/render-battle.js'
import { readSquadronDay, squadronDayStart, type SquadronDay } from '../squadron-day.js'

const CACHE_TTL_MS = 60_000
const MAX_KEYS = 32
const MAX_REQUESTS_PER_MINUTE = 30
const MAX_DAYS_AGO = 31

/** Private bot-to-bot API: buildServer registers this outside publicSite. */
export const squadronDayRoutes: FastifyPluginAsync = async app => {
  const cache = new Map<string, { at: number; value: Promise<SquadronDay | null> }>()
  let windowStart = 0
  let requests = 0
  app.get<{ Querystring: { clan: string; day: string } }>('/api/squadron-day', {
    schema: {
      querystring: {
        type: 'object', additionalProperties: false, required: ['clan', 'day'],
        properties: {
          clan: { type: 'string', minLength: 1, maxLength: 32 },
          day: { type: 'string', pattern: '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$' },
        },
      },
    },
  }, async (request, reply) => {
    const nowMs = Date.now()
    const now = Math.floor(nowMs / 1_000)
    if (nowMs - windowStart >= 60_000) { windowStart = nowMs; requests = 0 }
    if (++requests > MAX_REQUESTS_PER_MINUTE) {
      return reply.code(429).header('Retry-After', '60').send({ ok: false, code: 'RATE_LIMIT', retryAfterSec: 60 })
    }
    const core = plainClanTag(request.query.clan)
    const fromTs = squadronDayStart(request.query.day)
    if (!core || fromTs === null || fromTs > now || fromTs < now - MAX_DAYS_AGO * 86_400) {
      return reply.code(400).send({ ok: false, code: 'INVALID_PERIOD', error: 'Choose a real UTC day within the last 31 days' })
    }
    const key = `${core}:${request.query.day}`
    let cached = cache.get(key)
    if (!cached || nowMs - cached.at >= CACHE_TTL_MS) {
      const dbPath = getDbWorkerPath()
      const value = dbPath === null
        ? Promise.resolve().then(() => readSquadronDay(core, request.query.day, now))
        : runWorkerTask({ kind: 'read-squadron-day', input: { dbPath, clan: core, day: request.query.day, now } },
          { priority: 'normal', timeoutMs: 30_000 })
      cached = { at: nowMs, value }
      cache.delete(key)
      cache.set(key, cached)
      value.catch(() => { if (cache.get(key)?.value === value) cache.delete(key) })
      while (cache.size > MAX_KEYS) cache.delete(cache.keys().next().value!)
    }
    const value = await cached.value
    if (value === null) return reply.code(404).send({ ok: false, code: 'CLAN_NOT_FOUND', error: 'Squadron not found' })
    return reply.header('Cache-Control', 'private, max-age=30').send({ ok: true, ...value })
  })
}
