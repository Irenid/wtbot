import {
  getDbWorkerPath,
  getLatestPlayerExternalCheck,
  getLatestPlayerExternalStats,
  getPlayerIdentityById,
  getPlayerIdentityByWtUserId,
  savePlayerExternalSnapshot,
  savePlayerIdentity,
} from '../db/index.js'
import { runWorkerTask, transferableBuffer } from '../workers/pool.js'
import { PLAYER_EXTERNAL_SNAPSHOT_STATUSES, PLAYER_STATS_TTL_SECONDS } from './types.js'
import {
  PlayerStatsProviderFailure,
  type PlayerExternalSnapshotInput,
  type PlayerExternalStats,
  type PlayerIdentity,
  type PlayerReference,
  type PlayerStatsCacheResult,
  type PlayerStatsProvider,
  type PlayerStatsServiceMetrics,
  type RawPlayerStats,
} from './types.js'

const DEFAULT_TTL_SECONDS = PLAYER_STATS_TTL_SECONDS
const DEFAULT_RETRY_BASE_SECONDS = 5 * 60
const DEFAULT_RETRY_MAX_SECONDS = 6 * 60 * 60
const SETUP_REFRESH_QUEUE_LIMIT = 128

export interface PlayerStatsServiceOptions {
  provider: PlayerStatsProvider
  parserVersion: string
  ttlSeconds?: number
  retryBaseSeconds?: number
  retryMaxSeconds?: number
  onNicknameChanged?: (identityId: number) => void
  /** Возвращает Unix-время в секундах. */
  now?: () => number
}

interface PendingJob {
  promise: Promise<boolean>
  resolve: (updated: boolean) => void
  reject: (error: unknown) => void
}

function positiveSeconds(value: number | undefined, fallback: number, field: string): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${field} должен быть положительным целым числом`)
  }
  return value
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return (message.trim() || 'Неизвестная ошибка provider-а').slice(0, 2_000)
}

function emptyMetrics(): PlayerStatsServiceMetrics {
  return {
    requests: 0,
    queued: 0,
    skippedFresh: 0,
    skippedBackoff: 0,
    started: 0,
    succeeded: 0,
    failed: 0,
    byStatus: Object.fromEntries(
      PLAYER_EXTERNAL_SNAPSHOT_STATUSES.map((status) => [status, 0]),
    ) as PlayerStatsServiceMetrics['byStatus'],
  }
}

async function persistPlayerSnapshot(snapshot: PlayerExternalSnapshotInput): Promise<void> {
  const dbPath = getDbWorkerPath()
  if (dbPath === null) {
    savePlayerExternalSnapshot(snapshot)
    return
  }
  const rawJson = snapshot.rawJson === null ? null : transferableBuffer(Buffer.from(snapshot.rawJson))
  await runWorkerTask(
    { kind: 'persist-player-snapshot', input: { dbPath, snapshot: { ...snapshot, rawJson } } },
    { priority: 'normal', timeoutMs: 30_000, transferList: rawJson === null ? [] : [rawJson] },
  )
}

/**
 * Ленивая однослотовая очередь provider-а. request() всегда читает SQLite
 * синхронно и только планирует refresh, поэтому внешний сервис не блокирует web/ingest.
 */
export class PlayerStatsService {
  private readonly provider: PlayerStatsProvider
  private readonly parserVersion: string
  private readonly ttlSeconds: number
  private readonly retryBaseSeconds: number
  private readonly retryMaxSeconds: number
  private readonly onNicknameChanged: PlayerStatsServiceOptions['onNicknameChanged']
  private readonly now: () => number
  private readonly queue: number[] = []
  private readonly setupQueue: number[] = []
  private readonly jobs = new Map<number, PendingJob>()
  private readonly failureCounts = new Map<number, number>()
  private readonly nextRetryByIdentity = new Map<number, number>()
  private readonly idleWaiters = new Set<() => void>()
  private readonly metrics = emptyMetrics()
  /** A source answered 429: no refresh starts before this (Unix seconds), whoever asks. */
  private pausedUntil = 0
  private rateLimitedInARow = 0
  private draining = false
  private drainScheduled = false
  private activeIdentityId: number | null = null
  private accepting = true
  private stopPromise: Promise<void> | null = null

  constructor(options: PlayerStatsServiceOptions) {
    this.provider = options.provider
    this.onNicknameChanged = options.onNicknameChanged
    this.parserVersion = options.parserVersion.trim()
    if (this.parserVersion === '') throw new Error('parserVersion не может быть пустым')
    this.ttlSeconds = positiveSeconds(options.ttlSeconds, DEFAULT_TTL_SECONDS, 'ttlSeconds')
    this.retryBaseSeconds = positiveSeconds(
      options.retryBaseSeconds,
      DEFAULT_RETRY_BASE_SECONDS,
      'retryBaseSeconds',
    )
    this.retryMaxSeconds = positiveSeconds(
      options.retryMaxSeconds,
      DEFAULT_RETRY_MAX_SECONDS,
      'retryMaxSeconds',
    )
    if (this.retryMaxSeconds < this.retryBaseSeconds) {
      throw new RangeError('retryMaxSeconds не может быть меньше retryBaseSeconds')
    }
    this.now = options.now ?? (() => Math.floor(Date.now() / 1_000))
  }

  get source(): string {
    return this.provider.source
  }

  request(identityId: number): PlayerStatsCacheResult {
    this.metrics.requests += 1
    const identity = getPlayerIdentityById(identityId)
    if (identity === null) throw new Error(`Player identity ${identityId} was not found`)
    const now = this.currentTime()
    const stats = getLatestPlayerExternalStats(identity.id, this.provider.source)
    const lastCheck = getLatestPlayerExternalCheck(identity.id, this.provider.source)
    const refreshQueued = this.queueIfDue(identity, now, lastCheck) !== null
    const currentCheck = this.checkForNickname(identity, lastCheck)
    const latestSuccessfulCheck = stats?.snapshot.lastCheckedAt ?? null
    const stale = stats !== null && (
      currentCheck?.status !== 'ok'
      || currentCheck.id !== stats.snapshot.id
      || latestSuccessfulCheck === null
      || now - latestSuccessfulCheck >= this.ttlSeconds
    )
    return {
      stats,
      stale,
      refreshQueued,
      lastCheck: currentCheck,
      nextRetryAt: this.nextRetryAt(identity.id, currentCheck),
    }
  }

  /** Queue a setup profile behind regular requests without loading cached vehicle rows. */
  queueSetupRefresh(identity: PlayerIdentity): Promise<boolean> | null {
    if (!this.accepting) return null
    const pending = this.pending(identity.id)
    if (pending !== null) return pending
    if (this.setupQueue.length >= SETUP_REFRESH_QUEUE_LIMIT) return null
    this.metrics.requests += 1
    const now = this.currentTime()
    return this.queueIfDue(identity, now, getLatestPlayerExternalCheck(identity.id, this.provider.source), 'setup')?.promise ?? null
  }

  /** Scout reads the snapshots in a worker. Queue a check without decoding the cached stats here. */
  queueScoutRefresh(identity: PlayerIdentity): Promise<boolean> | null {
    this.metrics.requests += 1
    return this.queueIfDue(identity, this.currentTime(), getLatestPlayerExternalCheck(identity.id, this.provider.source))?.promise ?? null
  }

  /** The identity's queued or running refresh. Resolves true when a usable snapshot was stored. */
  pending(identityId: number): Promise<boolean> | null {
    return this.jobs.get(identityId)?.promise ?? null
  }

  /** Явный refresh для CLI/tests; всё равно дедуплицируется общей очередью. */
  async refreshNow(identityId: number): Promise<PlayerExternalStats | null> {
    if (!this.accepting) throw new Error('Сервис статистики игроков уже останавливается')
    const identity = getPlayerIdentityById(identityId)
    if (identity === null) throw new Error(`Identity ${identityId} не найдена`)
    await this.enqueue(identity.id).promise
    return getLatestPlayerExternalStats(identity.id, this.provider.source)
  }

  async waitForIdle(): Promise<void> {
    if (!this.draining && !this.drainScheduled && this.queue.length === 0 && this.jobs.size === 0) return
    await new Promise<void>((resolve) => this.idleWaiters.add(resolve))
  }

  stop(): Promise<void> {
    if (this.stopPromise !== null) return this.stopPromise
    this.accepting = false

    const cancelled = [...this.queue.splice(0), ...this.setupQueue.splice(0)]
    for (const identityId of cancelled) {
      if (identityId === this.activeIdentityId) continue
      const job = this.jobs.get(identityId)
      job?.resolve(false)
      this.jobs.delete(identityId)
    }

    this.stopPromise = (async () => {
      let closeError: unknown
      try {
        await this.provider.close?.()
      } catch (error) {
        closeError = error
      }
      await this.waitForIdle()
      if (closeError !== undefined) throw closeError
    })()
    return this.stopPromise
  }

  getMetrics(): PlayerStatsServiceMetrics {
    return {
      ...this.metrics,
      byStatus: { ...this.metrics.byStatus },
    }
  }

  private currentTime(): number {
    const value = this.now()
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError('PlayerStatsService now() должен возвращать Unix-время в секундах')
    }
    return value
  }

  private checkForNickname(
    identity: PlayerIdentity,
    lastCheck: ReturnType<typeof getLatestPlayerExternalCheck>,
  ): typeof lastCheck {
    if (!this.provider.usesNickname || lastCheck === null) return lastCheck
    if (lastCheck.nick !== identity.canonicalNick) return null
    // Retry failures from an older profile parser when the account is requested again.
    return lastCheck.status !== 'ok' && lastCheck.parserVersion !== this.parserVersion ? null : lastCheck
  }

  private nextRetryAt(
    identityId: number,
    lastCheck: ReturnType<typeof getLatestPlayerExternalCheck>,
  ): number | null {
    if (lastCheck === null || lastCheck.status === 'ok') return null
    const inMemory = this.nextRetryByIdentity.get(identityId)
    if (inMemory !== undefined) return inMemory
    const delay = lastCheck.status === 'private' || lastCheck.status === 'not_found'
      ? this.ttlSeconds
      : this.retryBaseSeconds
    return lastCheck.lastCheckedAt + delay
  }

  private queueIfDue(
    identity: PlayerIdentity, now: number, lastCheck: ReturnType<typeof getLatestPlayerExternalCheck>,
    priority: 'normal' | 'setup' = 'normal',
  ): PendingJob | null {
    if (this.jobs.has(identity.id)) return this.enqueue(identity.id, priority)
    if (!this.accepting || (identity.wtUserId === null && this.provider.requiresWtUserId === true)) return null
    const currentCheck = this.checkForNickname(identity, lastCheck)
    if (currentCheck !== lastCheck) {
      this.failureCounts.delete(identity.id)
      this.nextRetryByIdentity.delete(identity.id)
    }
    if (currentCheck?.status === 'ok' && now - currentCheck.lastCheckedAt < this.ttlSeconds) {
      this.metrics.skippedFresh += 1
      return null
    }
    if (now < this.pausedUntil || now < (this.nextRetryAt(identity.id, currentCheck) ?? 0)) {
      this.metrics.skippedBackoff += 1
      return null
    }
    const job = this.enqueue(identity.id, priority)
    void job.promise.catch(() => undefined)
    return job
  }

  private enqueue(identityId: number, priority: 'normal' | 'setup' = 'normal'): PendingJob {
    const existing = this.jobs.get(identityId)
    if (existing !== undefined) {
      if (priority === 'normal') {
        const index = this.setupQueue.indexOf(identityId)
        if (index !== -1) {
          this.setupQueue.splice(index, 1)
          this.queue.push(identityId)
        }
      }
      return existing
    }
    if (!this.accepting) throw new Error('Player stats service is stopping')

    let resolve!: (updated: boolean) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<boolean>((resolveJob, rejectJob) => {
      resolve = resolveJob
      reject = rejectJob
    })
    const job = { promise, resolve, reject }
    this.jobs.set(identityId, job)
    const queue = priority === 'setup' ? this.setupQueue : this.queue
    queue.push(identityId)
    this.metrics.queued += 1
    this.scheduleDrain()
    return job
  }

  private scheduleDrain(): void {
    if (this.draining || this.drainScheduled) return
    this.drainScheduled = true
    setImmediate(() => {
      this.drainScheduled = false
      void this.drain().catch((error: unknown) => console.warn('[player-stats] refresh queue failed:', errorMessage(error)))
    })
  }

  private async drain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      for (;;) {
        const identityId = this.queue.shift() ?? this.setupQueue.shift()
        if (identityId === undefined) break
        const job = this.jobs.get(identityId)
        if (job === undefined) continue
        if (this.currentTime() < this.pausedUntil) {
          // Queued before the source answered 429: dropped, a later request queues it again.
          this.metrics.skippedBackoff += 1
          this.jobs.delete(identityId)
          job.resolve(false)
          continue
        }
        this.activeIdentityId = identityId
        this.metrics.started += 1
        try {
          const status = await this.runRefresh(identityId)
          this.metrics.byStatus[status] += 1
          if (status === 'ok') this.metrics.succeeded += 1
          else this.metrics.failed += 1
          job.resolve(status === 'ok')
        } catch (error) {
          this.metrics.failed += 1
          this.metrics.byStatus.error += 1
          job.reject(error)
        } finally {
          this.activeIdentityId = null
          this.jobs.delete(identityId)
        }
      }
    } finally {
      this.draining = false
      if (this.queue.length > 0 || this.setupQueue.length > 0) this.scheduleDrain()
      else if (this.jobs.size === 0) {
        for (const resolve of this.idleWaiters) resolve()
        this.idleWaiters.clear()
      }
    }
  }

  private async runRefresh(identityId: number): Promise<RawPlayerStats['status']> {
    let identity = getPlayerIdentityById(identityId)
    if (identity === null) throw new Error(`Player identity ${identityId} disappeared before refresh`)
    let result = await this.fetchStats(identity)
    if (
      this.accepting && this.provider.usesNickname
      && (result.status === 'ok' || result.status === 'not_found' || result.status === 'schema_error')
    ) {
      // An ID-based source may have confirmed a rename while this request was in flight.
      const current = getPlayerIdentityById(identityId)
      if (current !== null && current.canonicalNick !== identity.canonicalNick) {
        identity = current
        this.failureCounts.delete(identityId)
        this.nextRetryByIdentity.delete(identityId)
        result = await this.fetchStats(identity)
      }
    }

    if (result.player.source !== this.provider.source) {
      result = {
        ...result,
        status: 'schema_error',
        error: 'Provider returned a player reference from a different source',
        normalized: null,
      }
    }
    if (result.status === 'ok' && (result.rawJson === null || result.normalized === null)) {
      result = {
        ...result,
        status: 'schema_error',
        error: 'Successful provider response is missing raw JSON or normalized metrics',
        normalized: null,
      }
    }
    if (result.status !== 'ok' && result.normalized !== null) {
      result = {
        ...result,
        status: 'schema_error',
        error: 'Failed provider response contains normalized metrics',
        normalized: null,
      }
    }
    if (result.status !== 'ok' && (result.error === null || result.error.trim() === '')) {
      result = { ...result, error: `Provider returned status ${result.status} without an error description` }
    }

    let nicknameChanged = false
    if (result.status === 'ok') {
      try {
        nicknameChanged = this.updateIdentity(identity, result)
      } catch (error) {
        result = {
          ...result,
          status: 'schema_error',
          error: `Could not link the player identity to the provider response: ${errorMessage(error)}`,
          normalized: null,
        }
      }
    }
    await persistPlayerSnapshot({
      identityId,
      source: this.provider.source,
      sourcePlayerId: result.player.sourcePlayerId,
      nick: result.player.nick || null,
      fetchedAt: result.fetchedAt,
      sourceUpdatedAt: result.sourceUpdatedAt,
      status: result.status,
      rawJson: result.rawJson,
      parserVersion: this.parserVersion,
      error: result.error,
      normalized: result.normalized,
    })
    if (nicknameChanged) this.onNicknameChanged?.(identityId)

    // A 429 pauses every refresh, doubling while they repeat: the per-player back-off alone let the next players hit it again.
    if (result.status === 'rate_limited') {
      this.rateLimitedInARow += 1
      this.pausedUntil = this.currentTime() + Math.min(
        this.retryMaxSeconds,
        this.retryBaseSeconds * (2 ** Math.min(this.rateLimitedInARow - 1, 30)),
      )
    } else {
      this.rateLimitedInARow = 0
    }
    if (result.status === 'ok') {
      this.failureCounts.delete(identityId)
      this.nextRetryByIdentity.delete(identityId)
    } else {
      const failures = (this.failureCounts.get(identityId) ?? 0) + 1
      this.failureCounts.set(identityId, failures)
      const delay = result.status === 'private' || result.status === 'not_found'
        ? this.ttlSeconds
        : Math.min(
            this.retryMaxSeconds,
            this.retryBaseSeconds * (2 ** Math.min(failures - 1, 30)),
          )
      this.nextRetryByIdentity.set(identityId, this.currentTime() + delay)
    }
    return result.status
  }

  private async fetchStats(identity: PlayerIdentity): Promise<RawPlayerStats> {
    try {
      return await this.provider.fetchPlayerStats(await this.resolveReference(identity))
    } catch (error) {
      return this.failureResult(identity, error)
    }
  }

  private async resolveReference(identity: PlayerIdentity): Promise<PlayerReference> {
    if (identity.wtUserId !== null) {
      return {
        source: this.provider.source,
        sourcePlayerId: identity.wtUserId,
        wtUserId: identity.wtUserId,
        nick: identity.canonicalNick,
        platform: identity.platform,
      }
    }

    const candidates = await this.provider.resolvePlayer(identity.canonicalNick)
    const expectedNick = identity.canonicalNick.toLowerCase()
    const exact = candidates.filter((candidate) => candidate.nick.toLowerCase() === expectedNick)
    if (exact.length === 0) {
      throw new PlayerStatsProviderFailure('not_found', 'Точное совпадение ника не найдено')
    }
    if (exact.length > 1) {
      throw new PlayerStatsProviderFailure('error', 'Ник неоднозначен; автоматическое связывание отменено')
    }
    const reference = exact[0]!
    if (reference.source !== this.provider.source) {
      throw new PlayerStatsProviderFailure('schema_error', 'Provider вернул PlayerReference другого source')
    }
    if (reference.wtUserId !== null) {
      const existing = getPlayerIdentityByWtUserId(reference.wtUserId)
      if (existing !== null && existing.id !== identity.id) {
        throw new PlayerStatsProviderFailure(
          'error',
          `wt_user_id ${reference.wtUserId} уже принадлежит другой identity`,
        )
      }
    }
    return reference
  }

  private updateIdentity(identity: PlayerIdentity, result: RawPlayerStats): boolean {
    const current = getPlayerIdentityById(identity.id)
    if (current === null) throw new Error(`Player identity ${identity.id} disappeared during refresh`)
    const wtUserId = result.player.wtUserId
    if (current.wtUserId !== null && wtUserId !== null && current.wtUserId !== wtUserId) {
      throw new Error('Provider returned a WT user id that does not match the identity')
    }
    if (wtUserId !== null) {
      const existing = getPlayerIdentityByWtUserId(wtUserId)
      if (existing !== null && existing.id !== identity.id) {
        throw new Error(`WT user id ${wtUserId} already belongs to another identity`)
      }
    }
    const nicknameChangedDuringRefresh = current.canonicalNick !== identity.canonicalNick
    if (this.provider.usesNickname && nicknameChangedDuringRefresh) {
      throw new Error('The nickname changed while the provider was reading its profile')
    }
    // An overlapping ID-based check can still save its stats for the same account.
    const canonicalNick = nicknameChangedDuringRefresh ? current.canonicalNick : result.player.nick
    savePlayerIdentity({
      identityId: identity.id,
      wtUserId: current.wtUserId ?? wtUserId,
      canonicalNick,
      platform: nicknameChangedDuringRefresh ? current.platform : result.player.platform ?? current.platform,
      aliases: [{
        source: this.provider.source,
        externalId: result.player.sourcePlayerId,
        nick: result.player.nick,
        seenAt: result.fetchedAt,
        matchMethod: wtUserId === null ? 'exact_nick' : 'user_id',
        matchConfidence: wtUserId === null ? 'medium' : 'high',
      }],
    })
    return canonicalNick !== current.canonicalNick
  }

  private failureResult(identity: PlayerIdentity, error: unknown): RawPlayerStats {
    const failure = error instanceof PlayerStatsProviderFailure
      ? error
      : new PlayerStatsProviderFailure('error', errorMessage(error), null, { cause: error })
    return {
      player: {
        source: this.provider.source,
        sourcePlayerId: identity.wtUserId,
        wtUserId: identity.wtUserId,
        nick: identity.canonicalNick,
        platform: identity.platform,
      },
      fetchedAt: this.currentTime(),
      sourceUpdatedAt: null,
      status: failure.status,
      rawJson: failure.rawJson,
      error: failure.message,
      normalized: null,
    }
  }
}
