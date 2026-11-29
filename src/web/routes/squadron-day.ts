import type { FastifyPluginAsync } from 'fastify'
import { getDbWorkerPath } from '../../db/index.js'
import { runWorkerTask } from '../../workers/pool.js'
import { plainClanTag } from '../../wrpl/render-battle.js'
import { readSquadronDay, squadronDayStart, type SquadronDay } from '../squadron-day.js'

const CACHE_TTL_MS = 60_000
const LIVE_REPORT_SEC = 15 * 60
const MAX_KEYS = 32
const MAX_REQUESTS_PER_MINUTE = 30
const MAX_DAYS_AGO = 31

/** Private bot-to-bot API: buildServer registers this outside publicSite. */
export const squadronDayRoutes: FastifyPluginAsync<{ refreshLeaderboard?: ((core: string) => void) | undefined }> = async (app, options) => {
  const cache = new Map<string, { expiresAt: number; value: Promise<SquadronDay | null> }>()
  let windowStart = 0
  let requests = 0
  app.get<{ Querystring: { clan: string; day: string; fromTs?: number; toTs?: number; settleRating?: boolean } }>('/api/squadron-day', {
    schema: {
      querystring: {
        type: 'object', additionalProperties: false, required: ['clan', 'day'],
        properties: {
          clan: { type: 'string', minLength: 1, maxLength: 32 },
          day: { type: 'string', pattern: '^20[0-9]{2}-[0-9]{2}-[0-9]{2}$' },
          fromTs: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
          toTs: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
          settleRating: { type: 'boolean' },
        },
      },
    },
  }, async (request, reply) => {
    const nowMs = Date.now()
    const now = Math.floor(nowMs / 1_000)
    if (nowMs - windowStart >= 60_000) { windowStart = nowMs; requests = 0 }
    if (++requests > MAX_REQUESTS_PER_MINUTE) {
      const retryAfterSec = Math.max(1, Math.ceil((windowStart + 60_000 - nowMs) / 1_000))
      return reply.code(429).header('Retry-After', String(retryAfterSec)).send({ ok: false, code: 'RATE_LIMIT', retryAfterSec })
    }
    const core = plainClanTag(request.query.clan)
    const fromTs = squadronDayStart(request.query.day)
    if (!core || fromTs === null || fromTs > now || fromTs < now - MAX_DAYS_AGO * 86_400) {
      return reply.code(400).send({ ok: false, code: 'INVALID_PERIOD', error: 'Choose a real UTC day within the last 31 days' })
    }
    const { fromTs: requestedFrom, toTs: requestedTo, settleRating } = request.query
    const period = requestedFrom !== undefined && requestedTo !== undefined
      ? { fromTs: requestedFrom, toTs: requestedTo, ...(settleRating ? { settleRating } : {}) } : undefined
    if ((requestedFrom === undefined) !== (requestedTo === undefined)
      || (settleRating && !period)
      || (period && (period.fromTs < fromTs || period.toTs > fromTs + 86_400
        || period.fromTs >= period.toTs || period.toTs > now + 1))) {
      return reply.code(400).send({ ok: false, code: 'INVALID_PERIOD', error: 'Choose an elapsed period within the requested UTC day' })
    }
    const live = period?.settleRating === true && now - period.toTs < LIVE_REPORT_SEC
    if (live && request.method === 'GET') options.refreshLeaderboard?.(core)
    const key = `${core}:${request.query.day}:${period?.fromTs ?? ''}:${period?.toTs ?? ''}:${settleRating === true}`
    let cached = cache.get(key)
    if (!cached || nowMs >= cached.expiresAt) {
      const dbPath = getDbWorkerPath()
      const value = dbPath === null
        ? Promise.resolve().then(() => readSquadronDay(core, request.query.day, now, undefined, period))
        : runWorkerTask({ kind: 'read-squadron-day', input: { dbPath, clan: core, day: request.query.day, now, ...(period ? { period } : {}) } },
          { priority: live ? 'interactive' : 'normal', timeoutMs: 30_000 })
      const entry = { expiresAt: Infinity, value }
      cached = entry
      cache.delete(key)
      cache.set(key, cached)
      void value.then(() => {
        entry.expiresAt = live ? 0 : Date.now() + CACHE_TTL_MS
      }, () => { if (cache.get(key) === entry) cache.delete(key) })
      while (cache.size > MAX_KEYS) cache.delete(cache.keys().next().value!)
    }
    const value = await cached.value
    if (value === null) return reply.code(404).send({ ok: false, code: 'CLAN_NOT_FOUND', error: 'Squadron not found' })
    return reply.header('Cache-Control', live ? 'private, no-store' : 'private, max-age=30').send({ ok: true, ...value })
  })
}
