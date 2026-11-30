export type IngestOutcome =
  | 'ok'
  | 'no_parts'
  | 'expired'
  | 'error'
  | 'cancelled'
  | 'deferred'

interface IngestWindowOptions<T> {
  concurrency: () => number
  select: (limit: number, excluded: ReadonlySet<string>, retained: number) => readonly T[]
  isLive: (item: T) => boolean
  cdnNotBefore: () => number
  startSpacingMs: number
  pollMs: number
}

const MIN_WINDOW_BUFFER = 12
const MAX_LIVE_STARTS = 7

/** Schedules downloads continuously and keeps their IDs claimed until a result is recorded. */
export class IngestWindow<T extends { externalId: string }> {
  private readonly pending = new Map<string, T>()
  private readonly discoveries = new Map<string, T>()
  private readonly claims = new Set<string>()
  private readonly deferredUntil = new Map<string, number>()
  private changed = Promise.withResolvers<void>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private wakeAt = Infinity
  private nextRefillAt = 0
  private nextStartAt = 0
  private downloads = 0
  private consecutiveLiveStarts = 0

  constructor(private readonly options: IngestWindowOptions<T>) {}

  private get bufferLimit(): number {
    return Math.max(MIN_WINDOW_BUFFER, 2 * this.options.concurrency())
  }

  get hasDownloadDemand(): boolean {
    return this.downloads >= this.options.concurrency() && this.pending.size + this.discoveries.size > 0
  }

  snapshot(): { buffered: number; downloading: number; claimed: number } {
    return {
      buffered: this.pending.size + this.discoveries.size,
      downloading: this.downloads,
      claimed: this.claims.size,
    }
  }

  prioritize(items: readonly T[]): void {
    const now = performance.now()
    for (const item of items) {
      const id = item.externalId
      if (this.claims.has(id) || (this.deferredUntil.get(id) ?? 0) > now) continue
      if (this.discoveries.has(id) || this.discoveries.size < this.bufferLimit) {
        this.pending.delete(id)
        this.discoveries.set(id, item)
      }
    }
    this.refresh()
  }

  async take(signal: AbortSignal): Promise<T | null> {
    while (!signal.aborted) {
      if (this.downloads >= this.options.concurrency()) {
        await this.waitUntil()
        continue
      }
      const now = performance.now()
      const startAt = Math.max(this.nextStartAt, this.options.cdnNotBefore())
      if (now < startAt) {
        await this.waitUntil(startAt)
        continue
      }
      this.refill(now)
      const candidates = [...this.pending.values(), ...this.discoveries.values()]
      const archive = candidates.find((item) => !this.options.isLive(item))
      const live = [...this.discoveries.values(), ...this.pending.values()].find(this.options.isLive)
      const prioritizeLive = live && (!archive || this.consecutiveLiveStarts < MAX_LIVE_STARTS)
      const item = prioritizeLive ? live : archive
      if (!item) {
        await this.waitUntil(this.nextRefillAt)
        continue
      }
      this.consecutiveLiveStarts = prioritizeLive
        ? Math.min(MAX_LIVE_STARTS, this.consecutiveLiveStarts + 1)
        : 0
      this.pending.delete(item.externalId)
      this.discoveries.delete(item.externalId)
      this.claims.add(item.externalId)
      this.downloads++
      this.nextStartAt = performance.now() + this.options.startSpacingMs
      return item
    }
    return null
  }

  downloadFinished(externalId: string, outcome?: IngestOutcome): void {
    this.downloads--
    if (outcome) this.complete(externalId, outcome)
    else this.wake()
  }

  complete(externalId: string, outcome: IngestOutcome): void {
    if (outcome === 'deferred') {
      this.deferredUntil.set(externalId, performance.now() + this.options.pollMs)
    }
    this.claims.delete(externalId)
    this.wake()
  }

  refresh(): void {
    this.nextRefillAt = 0
    this.wake()
  }

  wake(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.wakeAt = Infinity
    this.changed.resolve()
    this.changed = Promise.withResolvers<void>()
  }

  private waitUntil(at = Infinity): Promise<void> {
    if (at < this.wakeAt) {
      clearTimeout(this.timer)
      this.wakeAt = at
      this.timer = setTimeout(() => this.wake(), Math.max(1, at - performance.now()))
    }
    return this.changed.promise
  }

  private refill(now: number): void {
    for (const [id, until] of this.deferredUntil) {
      if (until <= now) this.deferredUntil.delete(id)
    }
    const limit = this.bufferLimit
    if (this.pending.size >= Math.ceil(limit / 2) || now < this.nextRefillAt) return
    const retained = this.pending.size + this.discoveries.size + this.claims.size
    const excluded = new Set([
      ...this.pending.keys(), ...this.discoveries.keys(), ...this.claims, ...this.deferredUntil.keys(),
    ])
    const wanted = limit - this.pending.size
    let added = 0
    for (const item of this.options.select(wanted, excluded, retained)) {
      if (excluded.has(item.externalId) || this.pending.has(item.externalId)) continue
      this.pending.set(item.externalId, item)
      if (++added === wanted) break
    }
    if (added < wanted) this.nextRefillAt = performance.now() + this.options.pollMs
  }
}

/**
 * Свежий бой сайт показывает раньше, чем все его части выложены на CDN: они
 * появляются по одной, примерно раз в 1,3 минуты после конца боя (Last-Modified
 * частей, 2026-10-01). 404 в это время значит «часть ещё не выложена», а не
 * «ушла с CDN»: бой ждёт повтор без расхода попыток. Окно считается от конца
 * боя (от первого показа, если конец неизвестен или позже показа), поэтому
 * старый бой из бэклога с 404 сразу становится expired.
 */
export const PART_UPLOAD_GRACE_MS = 60 * 60_000
const PART_RETRY_INITIAL_MS = 10_000
const PART_RETRY_MAX_MS = 3 * 60_000

export class ReplayPartWaitList {
  private readonly entries = new Map<string, { retries: number; notBeforeMs: number; untilMs: number }>()

  /**
   * Returns the delay before probing the CDN again, or null after the upload window.
   */
  defer(sessionId: string, battleEndMs: number | null, firstSeenAtMs: number, nowMs: number): number | null {
    const untilMs = Math.min(battleEndMs ?? firstSeenAtMs, firstSeenAtMs) + PART_UPLOAD_GRACE_MS
    if (nowMs >= untilMs) {
      this.entries.delete(sessionId)
      return null
    }
    const retries = (this.entries.get(sessionId)?.retries ?? 0) + 1
    const delayMs = Math.min(PART_RETRY_INITIAL_MS * 2 ** (retries - 1), PART_RETRY_MAX_MS)
    this.entries.set(sessionId, { retries, notBeforeMs: nowMs + delayMs, untilMs })
    return delayMs
  }

  /** Повтор боя ещё не наступил — выборка очереди его пропускает. */
  isWaiting(sessionId: string, nowMs: number): boolean {
    return (this.entries.get(sessionId)?.notBeforeMs ?? 0) > nowMs
  }

  /**
   * Сколько боёв ждут повтора: выборка очереди берёт столько строк сверх
   * лимита, чтобы ждущие свежие бои не вытесняли остальные. Записи с
   * прошедшим окном удаляются.
   */
  waitingCount(nowMs: number): number {
    let count = 0
    for (const [sessionId, entry] of this.entries) {
      if (entry.untilMs <= nowMs) this.entries.delete(sessionId)
      else if (entry.notBeforeMs > nowMs) count += 1
    }
    return count
  }
}

/** Allow discrepancies between the statusless results and the API listing, in seconds. */
const FINAL_RESULTS_SLACK_SEC = 10

/** A results block is final only in a part ending with the battle-end packet. */
export function hasFinalReplayResults(
  results: { status: string; timePlayed: number },
  listedDurationSec: number | null,
  finalPacket: boolean | undefined,
): boolean {
  if (!finalPacket) return false
  if (results.status) return true
  return listedDurationSec !== null && results.timePlayed >= listedDurationSec - FINAL_RESULTS_SLACK_SEC
}
