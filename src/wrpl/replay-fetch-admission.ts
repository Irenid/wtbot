import { performance } from 'node:perf_hooks'

export interface ReplayFetchAdmissionSnapshot {
  enabled: boolean
  /** Adaptive pacing has no fixed minimum interval. */
  minIntervalMs: number
  maxIntervalMs: number
  currentIntervalMs: number
  cooldownRemainingMs: number
  sustainedRateLimit: boolean
  consecutiveSuccesses: number
  rateLimitEvents: number
  increases: number
  decreases: number
}

export interface ReplayFetchSample {
  generation: number
  startedAtMs: number
  ratePerSecond: number
  paced: boolean
}

const MIN_HEALTHY_RESPONSES = 12
const MIN_PACED_RESPONSES = 6
const START_RATE = 2
const RAMP_INTERVAL_MS = 8_000
const RAMP_RATE_STEP = 0.5
const CONGESTED_RAMP_INTERVAL_MS = 20_000
const PROBE_INTERVAL_MS = 90_000
const PROBE_RATE_STEP = 0.15
const RATE_BEFORE_PROBING = 0.9
const RATE_AFTER_LIMIT = 0.75
const BASE_COOLDOWN_MS = 2_000
const SUSTAINED_BACKOFF_MS = 4 * BASE_COOLDOWN_MS
const BACKOFF_RESET_MS = 30_000
const MAX_FALLBACK_COOLDOWN_MS = 30_000
const FIXED_RATE_RETRY_BASE_MS = 700

export class ReplayFetchAdmission {
  private enabled: boolean
  private readonly minRate: number
  private currentRate: number
  private limitedRate: number | null = null
  private windowStartedAtMs: number
  private cooldownUntilMs = 0
  private fallbackCooldownMs = 0
  private currentGeneration = 0
  private consecutiveSuccesses = 0
  private pacedSuccesses = 0
  private rateLimitEvents = 0
  private increases = 0
  private decreases = 0

  constructor(
    private readonly fixedIntervalMs: number,
    private readonly maxIntervalMs = 4_000,
    enabled = false,
    nowMs = performance.now(),
  ) {
    this.enabled = enabled
    this.minRate = 1_000 / maxIntervalMs
    this.currentRate = this.startRate()
    this.windowStartedAtMs = nowMs
  }

  setEnabled(enabled: boolean, nowMs = performance.now()): void {
    this.enabled = enabled
    this.currentRate = this.startRate()
    this.limitedRate = null
    this.fallbackCooldownMs = 0
    this.currentGeneration += 1
    this.startWindow(Math.max(nowMs, this.cooldownUntilMs))
  }

  intervalMs(): number {
    return 1_000 / this.currentRate
  }

  get notBeforeMs(): number {
    return this.cooldownUntilMs
  }

  requestSample(paced: boolean, nowMs = performance.now()): ReplayFetchSample {
    return {
      generation: this.currentGeneration,
      startedAtMs: nowMs,
      ratePerSecond: this.currentRate,
      paced,
    }
  }

  deferFor(delayMs: number, nowMs = performance.now()): number {
    const until = nowMs + delayMs
    if (until > this.cooldownUntilMs) {
      this.cooldownUntilMs = until
      this.startWindow(until)
    }
    return this.cooldownRemainingMs(nowMs)
  }

  recordRateLimit(
    sample: ReplayFetchSample,
    retryAfterMs: number | null,
    attempt: number,
    nowMs = performance.now(),
  ): number {
    this.rateLimitEvents += 1
    if (!this.enabled) return this.deferFor(retryAfterMs ?? FIXED_RATE_RETRY_BASE_MS * attempt, nowMs)
    if (sample.generation !== this.currentGeneration) {
      // Requests sent before the cut share it, but a later Retry-After can extend the pause.
      return retryAfterMs === null ? this.cooldownRemainingMs(nowMs) : this.deferFor(retryAfterMs, nowMs)
    }

    this.currentGeneration += 1
    this.fallbackCooldownMs = Math.min(
      MAX_FALLBACK_COOLDOWN_MS,
      Math.max(BASE_COOLDOWN_MS, this.fallbackCooldownMs * 2),
    )
    // The rate may have risen while this request was in flight. Back off from the rate it observed.
    this.limitedRate = Math.min(this.currentRate, sample.ratePerSecond)
    const next = Math.max(this.minRate, this.limitedRate * RATE_AFTER_LIMIT)
    if (next < this.currentRate) {
      this.currentRate = next
      this.increases += 1
    }
    return this.deferFor(Math.max(this.fallbackCooldownMs, retryAfterMs ?? 0), nowMs)
  }

  recordSuccess(sample: ReplayFetchSample, nowMs = performance.now()): void {
    if (!this.enabled || sample.generation !== this.currentGeneration || sample.startedAtMs < this.windowStartedAtMs) return
    this.consecutiveSuccesses = Math.min(MIN_HEALTHY_RESPONSES, this.consecutiveSuccesses + 1)
    if (sample.paced) this.pacedSuccesses = Math.min(MIN_PACED_RESPONSES, this.pacedSuccesses + 1)
    if (this.consecutiveSuccesses < MIN_HEALTHY_RESPONSES) return
    if (nowMs >= this.cooldownUntilMs + BACKOFF_RESET_MS) this.fallbackCooldownMs = 0
    if (this.pacedSuccesses < MIN_PACED_RESPONSES) return

    // Seek capacity quickly at startup and below the last limit. Probe near it less often.
    const rampTarget = this.limitedRate === null ? Infinity : this.limitedRate * RATE_BEFORE_PROBING
    const ramping = this.currentRate < rampTarget
    const rampInterval = this.fallbackCooldownMs > BASE_COOLDOWN_MS ? CONGESTED_RAMP_INTERVAL_MS : RAMP_INTERVAL_MS
    const interval = ramping ? rampInterval : PROBE_INTERVAL_MS
    if (nowMs - this.windowStartedAtMs < interval) return

    if (this.limitedRate !== null && this.currentRate >= this.limitedRate) this.limitedRate = null
    this.currentRate = ramping
      ? Math.min(rampTarget, this.currentRate + RAMP_RATE_STEP)
      : this.currentRate + PROBE_RATE_STEP
    this.decreases += 1
    this.startWindow(nowMs)
  }

  snapshot(nowMs = performance.now()): ReplayFetchAdmissionSnapshot {
    return {
      enabled: this.enabled,
      minIntervalMs: this.enabled ? 0 : this.fixedIntervalMs,
      maxIntervalMs: this.maxIntervalMs,
      currentIntervalMs: Math.round(this.intervalMs()),
      cooldownRemainingMs: this.cooldownRemainingMs(nowMs),
      sustainedRateLimit: this.fallbackCooldownMs >= SUSTAINED_BACKOFF_MS,
      consecutiveSuccesses: this.consecutiveSuccesses,
      rateLimitEvents: this.rateLimitEvents,
      increases: this.increases,
      decreases: this.decreases,
    }
  }

  private startRate(): number {
    return this.enabled ? Math.max(this.minRate, START_RATE) : 1_000 / this.fixedIntervalMs
  }

  private startWindow(nowMs: number): void {
    this.windowStartedAtMs = nowMs
    this.consecutiveSuccesses = 0
    this.pacedSuccesses = 0
  }

  private cooldownRemainingMs(nowMs: number): number {
    return Math.max(0, this.cooldownUntilMs - nowMs)
  }
}
