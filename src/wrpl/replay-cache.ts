import { open, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { writeFileAtomic } from '../atomic-file.js'
import { mapConcurrent } from '../concurrency.js'
import { readResponseBuffer } from '../http-response.js'
import {
  ReplayFetchAdmission,
  type ReplayFetchAdmissionSnapshot,
  type ReplayFetchSample,
} from './replay-fetch-admission.js'
import { readReplayPartIdentity } from './replay-part-integrity.js'
import {
  replayDownloadRouteCandidates,
  replayDownloadRouteStats,
  startReplayDownloadRoute,
  type ReplayDownloadRoute,
} from './replay-download-tunnels.js'
import { assertReplayPartUrl, fetchReplayUrl, MAX_REPLAY_PARTS } from './replay-url-policy.js'

/** Local WRPL storage and rate-limited CDN downloads. */

const CACHE_DIR = './data/replays'
const REPLAY_CACHE_DAYS = 7
const REPLAY_FS_CONCURRENCY = 4
const ARCHIVE_MARKER = 'archive.json'
/** Fixed request interval when adaptive pacing is disabled. */
export const REPLAY_FETCH_PAUSE_MS = 150
const REPLAY_REDIRECT_DISCOVERY_MS = 1_500
const FETCH_TIMEOUT_MS = 30_000
const PROBE_TIMEOUT_MS = 10_000
const FETCH_PRIORITY_AGING_MS = 30_000
const MAX_RETRY_AFTER_MS = 60 * 60_000
const MAX_INLINE_RETRY_MS = 30_000
export const REPLAY_PART_MAX_BYTES = 96 * 1024 * 1024
const WRPL_HEADER_BYTES = 1234

export interface ReplayFetchAttemptTiming {
  attempt: number
  slotWaitMs: number
  ttfbMs: number | null
  downloadMs: number | null
  retryDelayMs: number
  status: number | null
  bytes: number
}

export interface ReplayPartTiming {
  label: string
  startedAtMs: number
  completedAtMs: number
  totalMs: number
  lockWaitMs: number
  cacheHit: boolean
  cacheInvalid: boolean
  cacheReadMs: number
  cacheWriteMs: number
  bytes: number
  outcome: 'success' | 'error' | 'aborted'
  errorName: string | null
  attempts: ReplayFetchAttemptTiming[]
}

export interface ReplayCdnFetchOptions {
  /** Session from the listing, for ingest URLs without a session in their path. */
  fallbackSessionId?: string | undefined
  signal?: AbortSignal
  priority?: ReplayFetchPrioritySource
  /** Let the ingest scheduler retry a throttled replay after releasing its slot. */
  retryRateLimited?: boolean
}

interface ReplayPartService {
  fetchPart(url: string, options: ReplayCdnFetchOptions): Promise<Response>
  partExists(url: string, options: ReplayCdnFetchOptions): Promise<boolean>
}

let replayPartService: ReplayPartService | null = null

export function setReplayPartService(service: ReplayPartService): void {
  replayPartService = service
}

export interface ReplayPartFetchOptions extends ReplayCdnFetchOptions {
  /** Only for isolated benchmarks and smoke checks. Undefined uses the production cache. */
  cacheDirectory?: string | null
  memoryReservation?: ReplayPartMemoryReservation
  onTiming?: (timing: ReplayPartTiming) => void
  redirectHints?: ReplayPartRedirectHints
}

interface ReplayPartRedirect {
  origin?: string | null
  discovery?: Promise<void>
}

export type ReplayPartRedirectHints = Map<string, ReplayPartRedirect>

export type ReplayFetchPriority = 'live' | 'normal' | 'background'
export type ReplayFetchPrioritySource = ReplayFetchPriority | (() => ReplayFetchPriority)

export interface ReplayPartMemoryReservation {
  reserve(bytes: number, exact: boolean): Promise<number>
  commit(bytes: number): void
  release(): void
}

export class ReplayPartRequestError extends Error {
  constructor(readonly status: number | null, message: string, cause?: Error) {
    super(message, { cause })
    this.name = 'ReplayPartRequestError'
  }
}

function isReplayTransportError(error: unknown): boolean {
  return error instanceof Error && (
    error.name === 'TimeoutError' || error.name === 'AbortError'
    || (error instanceof TypeError && (error.message === 'fetch failed' || error.message === 'terminated'))
  )
}

function throwReplayTransportError(error: unknown, signal?: AbortSignal): never {
  if (signal?.aborted) throw abortError()
  if (error instanceof Error && isReplayTransportError(error)) throw new ReplayPartRequestError(null, error.message, error)
  throw error
}

export function replayFetchAdmissionSnapshot(): ReplayFetchAdmissionSnapshot & {
  requestsStarted: number
  routeFallbacks: number
  redirectHintsUsed: number
  redirectHintFallbacks: number
  tunnelRequestsStarted: number[]
  routeTransportFailures: number[]
  routeRateLimits: number[]
  perIpRateLimit: boolean
} {
  const shared = replayFetchAdmission.snapshot()
  const routes = replayDownloadRouteStats((route) => tunnelEgressAdmissions.get(route)?.limit.snapshot().rateLimitEvents ?? 0)
  return {
    ...shared,
    rateLimitEvents: shared.rateLimitEvents + scopedRateLimitEvents,
    requestsStarted: fetchRequestsStarted,
    routeFallbacks,
    redirectHintsUsed,
    redirectHintFallbacks,
    tunnelRequestsStarted: routes.tunnelRequestsStarted,
    routeTransportFailures: routes.routeTransportFailures,
    routeRateLimits: [directEgressAdmission.limit.snapshot().rateLimitEvents, ...routes.tunnelRateLimits],
    perIpRateLimit: replayRateLimitPerIp,
  }
}

export function replayCdnNotBefore(): number {
  return replayFetchAdmission.notBeforeMs
}

export function replayFetchSlotIdle(recentMs: number): boolean {
  const now = performance.now()
  return now - lastFetchAt <= recentMs && fetchSlotQueue.length === 0 && now >= Math.max(
    lastFetchAt + replayFetchAdmission.intervalMs(),
    replayFetchAdmission.notBeforeMs,
  )
}

export function configureReplayFetchAdmission(enabled: boolean, perIp = false): void {
  adaptiveFetchAdmission = enabled
  replayRateLimitPerIp = perIp
  directEgressAdmission.limit.setEnabled(enabled)
  replayFetchAdmission.setEnabled(enabled)
  fetchSlotSleepWake?.()
}

interface PartLockWaiter {
  resolve: (release: () => void) => void
  reject: (error: Error) => void
  signal?: AbortSignal
  onAbort?: () => void
}

interface PartLockState {
  locked: boolean
  queue: PartLockWaiter[]
}

type SessionAccess = 'read' | 'write'

interface SessionWaiter extends PartLockWaiter {
  access: SessionAccess
}

interface SessionGate {
  readers: number
  writer: boolean
  queue: SessionWaiter[]
}

interface EgressAdmission {
  limit: ReplayFetchAdmission
  lastStartedAt: number
}

interface FetchRouteChoice {
  route: ReplayDownloadRoute | undefined
  egress: EgressAdmission | undefined
  paceAt: number
  readyAt: number
}

interface FetchSlot {
  waitMs: number
  sample: ReplayFetchSample
  route: ReplayDownloadRoute | undefined
  egress: { admission: EgressAdmission; sample: ReplayFetchSample } | undefined
}

interface FetchSlotWaiter {
  resolve: (slot: FetchSlot | null) => void
  reject: (error: Error) => void
  requestedAt: number
  priority: ReplayFetchPrioritySource
  selectRoute: (now: number) => FetchRouteChoice | null
  signal?: AbortSignal
  onAbort?: () => void
}

let cleanupStarted = false
let lastFetchAt = -Infinity
let fetchRequestsStarted = 0
let routeFallbacks = 0
let adaptiveFetchAdmission = false
let replayRateLimitPerIp = false
let scopedRateLimitEvents = 0
let redirectHintsUsed = 0
let redirectHintFallbacks = 0
let fetchSlotRunning = false
let fetchSlotSleepWake: (() => void) | null = null
const fetchSlotQueue: FetchSlotWaiter[] = []
const replayFetchAdmission = new ReplayFetchAdmission(REPLAY_FETCH_PAUSE_MS)
const directEgressAdmission: EgressAdmission = { limit: new ReplayFetchAdmission(REPLAY_FETCH_PAUSE_MS), lastStartedAt: -Infinity }
const tunnelEgressAdmissions = new WeakMap<ReplayDownloadRoute, EgressAdmission>()
const partLocks = new Map<string, PartLockState>()
const sessionGates = new Map<string, SessionGate>()

interface ReplayPartAddress {
  session: string
  legacySession: string
  part: number
}

function canonicalReplaySessionHex(session: string): string {
  return BigInt(`0x${session}`).toString(16).padStart(16, '0')
}

function replaySessionHex(sessionId: string): string | null {
  if (!/^\d{1,20}$/.test(sessionId)) return null
  const hex = BigInt(sessionId).toString(16)
  return hex.length <= 16 ? hex.padStart(16, '0') : null
}

function replayPartAddress(url: string, fallbackSessionId?: string): ReplayPartAddress | null {
  try {
    const match = /(?:\/([0-9a-f]{12,20}))?\/(\d{4})\.wrpl$/i.exec(new URL(url).pathname)
    if (!match) return null
    const legacySession = match[1]?.toLowerCase() ?? (fallbackSessionId === undefined ? null : replaySessionHex(fallbackSessionId))
    if (!legacySession) return null
    return { session: canonicalReplaySessionHex(legacySession), legacySession, part: Number(match[2]) }
  } catch {
    return null
  }
}

function replayPartFilename(part: number): string {
  return `${String(part).padStart(4, '0')}.wrpl`
}

function replayPartFiles(cacheDirectory: string, address: ReplayPartAddress): string[] {
  const filename = replayPartFilename(address.part)
  const files = [path.join(cacheDirectory, address.session, filename)]
  if (address.legacySession !== address.session) files.push(path.join(cacheDirectory, address.legacySession, filename))
  return files
}

/** A tail probe can fall back to already-downloaded parts without starting new downloads. */
export async function cachedReplayPartsAvailable(urls: readonly string[], fallbackSessionId?: string): Promise<boolean> {
  if (urls.length === 0) return false
  const cached = await mapConcurrent(urls, REPLAY_FS_CONCURRENCY, async (url) => {
    const address = replayPartAddress(url, fallbackSessionId)
    if (!address) return false
    for (const file of replayPartFiles(CACHE_DIR, address)) {
      if (await isStoredReplayPart(file, address)) return true
    }
    return false
  })
  return cached.every(Boolean)
}

async function isStoredReplayPart(file: string, address: ReplayPartAddress): Promise<boolean> {
  try {
    const handle = await open(file, 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size < WRPL_HEADER_BYTES || info.size > REPLAY_PART_MAX_BYTES) return false
      const header = Buffer.allocUnsafe(WRPL_HEADER_BYTES)
      const { bytesRead } = await handle.read(header, 0, header.length, 0)
      if (bytesRead !== header.length) return false
      validateReplayPart(header, 'stored replay part', address)
      return true
    } finally {
      await handle.close()
    }
  } catch {
    return false
  }
}

/** Cache locks must be entered only after shared memory admission. */
export function hasReplayPartCachePath(url: string, cacheDirectory?: string | null, fallbackSessionId?: string): boolean {
  return cacheDirectory !== null && cacheDirectory !== '' && replayPartAddress(url, fallbackSessionId) !== null
}

export function fetchReplayPart(url: string, options: ReplayPartFetchOptions = {}): Promise<Buffer> {
  const started = performance.now()
  const timing: ReplayPartTiming = {
    label: safeUrlLabel(url),
    startedAtMs: Date.now(),
    completedAtMs: 0,
    totalMs: 0,
    lockWaitMs: 0,
    cacheHit: false,
    cacheInvalid: false,
    cacheReadMs: 0,
    cacheWriteMs: 0,
    bytes: 0,
    outcome: 'error',
    errorName: null,
    attempts: [],
  }
  // The process serving the replay owns its cache and the session's cache locks.
  const cacheDirectory = options.cacheDirectory === undefined ? (replayPartService ? null : CACHE_DIR) : options.cacheDirectory
  if (cacheDirectory === CACHE_DIR) startCleanup()
  const address = replayPartAddress(url, options.fallbackSessionId)
  const session = address?.session
  const files = cacheDirectory && address ? replayPartFiles(cacheDirectory, address) : []
  const file = files[0]
  const lockStarted = performance.now()
  const run = async (): Promise<Buffer> => {
    timing.lockWaitMs = performance.now() - lockStarted
    return doFetchReplayPart(url, address, files, options, timing)
  }
  const operation = file && session && cacheDirectory
    ? withPartLock(
      path.resolve(file),
      options.signal,
      () => withSessionAccess(
        cacheSessionKey(cacheDirectory, session),
        'read',
        options.signal,
        run,
      ),
    )
    : run()

  return operation.then(
    (data) => {
      timing.bytes = data.byteLength
      timing.outcome = 'success'
      return data
    },
    (error: unknown) => {
      timing.outcome = options.signal?.aborted || isAbortError(error) ? 'aborted' : 'error'
      timing.errorName = error instanceof Error ? error.name : 'Error'
      throw error
    },
  ).finally(() => {
    timing.completedAtMs = Date.now()
    timing.totalMs = performance.now() - started
    emitPartTiming(options.onTiming, timing)
  })
}

async function doFetchReplayPart(
  url: string,
  address: ReplayPartAddress | null,
  files: readonly string[],
  options: ReplayPartFetchOptions,
  timing: ReplayPartTiming,
): Promise<Buffer> {
  const { signal, memoryReservation } = options
  throwIfAborted(signal)
  assertReplayPartUrl(url)
  for (const file of files) {
    let cached: Buffer | null = null
    let cacheReserved = false
    const readStarted = performance.now()
    try {
      const cachedSize = (await stat(file)).size
      if (cachedSize < WRPL_HEADER_BYTES || cachedSize > REPLAY_PART_MAX_BYTES) {
        timing.cacheInvalid = true
        await rm(file, { force: true }).catch(() => undefined)
      } else {
        await memoryReservation?.reserve(cachedSize, true)
        cacheReserved = true
        cached = await readFile(file)
      }
    } catch (error) {
      if (cacheReserved) memoryReservation?.release()
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    } finally {
      timing.cacheReadMs += performance.now() - readStarted
    }
    throwIfAborted(signal)
    if (cached) {
      try {
        validateReplayPart(cached, `cache ${path.basename(file)}`, address)
        memoryReservation?.commit(cached.byteLength)
      } catch {
        if (cacheReserved) memoryReservation?.release()
        timing.cacheInvalid = true
        // Recover an invalid cache entry by fetching it again.
        await rm(file, { force: true }).catch(() => undefined)
        continue
      }
      const canonical = files[0]
      if (options.fallbackSessionId !== undefined && canonical && file !== canonical) {
        // Ingest publishes the archive from the canonical session directory.
        await writeFileAtomic(canonical, cached)
      }
      timing.cacheHit = true
      timing.bytes = cached.byteLength
      return cached
    }
  }

  return fetchReplayPartFromCdn(url, address, files[0], options, timing)
}

async function fetchReplayPartFromCdn(
  url: string,
  address: ReplayPartAddress | null,
  file: string | undefined,
  options: ReplayPartFetchOptions,
  timing: ReplayPartTiming,
): Promise<Buffer> {
  const { signal, memoryReservation, priority, redirectHints, retryRateLimited = true } = options
  const spoolDirectory = file ? path.dirname(file) : tmpdir()
  if (replayPartService) {
    const attempt: ReplayFetchAttemptTiming = {
      attempt: 1, slotWaitMs: 0, ttfbMs: null, downloadMs: null, retryDelayMs: 0, status: null, bytes: 0,
    }
    const started = performance.now()
    try {
      const response = await replayPartService.fetchPart(url, options)
      attempt.ttfbMs = performance.now() - started
      attempt.status = response.status
      const data = await readReplayPartBody(response, url, address, memoryReservation, spoolDirectory, attempt)
      attempt.bytes = data.byteLength
      throwIfAborted(signal)
      if (file) await writeFileAtomic(file, data)
      return data
    } catch (error) {
      if (error instanceof ReplayPartRequestError) attempt.status = error.status
      throw error
    } finally {
      timing.attempts.push(attempt)
    }
  }
  const source = redirectHints && address ? new URL(url) : undefined
  const sourceFolder = source && source.protocol === 'https:' && source.href === source.origin + source.pathname
    ? source.href.slice(0, -9) // Strip the four-digit part number and .wrpl.
    : undefined
  let redirect: ReplayPartRedirect | undefined
  let finishDiscovery: (() => void) | undefined
  if (redirectHints && sourceFolder) {
    redirect = redirectHints.get(sourceFolder)
    if (redirect) {
      if (redirect.discovery) await redirect.discovery
    } else {
      redirect = {}
      redirectHints.set(sourceFolder, redirect)
      finishDiscovery = startReplayRedirectDiscovery(redirect)
    }
  }

  try {
    for (let attempt = 1; ; attempt += 1) {
      const hintedUrl = source && redirect?.origin ? `${redirect.origin}${source.pathname}` : undefined
      let discoveredOrigin: string | undefined
      const attemptTiming: ReplayFetchAttemptTiming = {
        attempt,
        slotWaitMs: 0,
        ttfbMs: null,
        downloadMs: null,
        retryDelayMs: 0,
        status: null,
        bytes: 0,
      }
      let responseReceived = false
      try {
        if (hintedUrl) {
          assertReplayPartUrl(hintedUrl)
          redirectHintsUsed += 1
        }
        const { response, slot, finalUrl, data, retryDelayMs } = await fetchCdnResponse(hintedUrl ?? url, FETCH_TIMEOUT_MS, {
          signal,
          priority,
          attempt,
          timing: attemptTiming,
          consume: (response, target) => {
            if (target === url) finishDiscovery?.()
            return readReplayPartBody(response, url, address, memoryReservation, spoolDirectory, attemptTiming)
          },
          ...(redirect && source && !hintedUrl ? {
            onRedirect: (from, to) => {
              if (from !== url || redirect.origin !== undefined) return
              const origin = replayRedirectOrigin(source, to)
              if (!origin) return
              // The checked Location lets siblings start while this part's body is still in flight.
              discoveredOrigin = origin
              redirect.origin = origin
              finishDiscovery?.()
            },
          } : {}),
        })
        responseReceived = true
        attemptTiming.status = response.status
        if (data !== undefined) {
          attemptTiming.bytes = data.byteLength
          timing.bytes = data.byteLength
          throwIfAborted(signal)
          if (redirect && source && redirect.origin === discoveredOrigin) {
            const verifiedOrigin = replayRedirectOrigin(source, finalUrl)
            if (verifiedOrigin) redirect.origin = verifiedOrigin
            else if (discoveredOrigin) redirect.origin = null
          }
          discoveredOrigin = undefined
          finishDiscovery?.()
          if (file) {
            const writeStarted = performance.now()
            try {
              await writeFileAtomic(file, data)
            } finally {
              timing.cacheWriteMs += performance.now() - writeStarted
            }
          }
          recordCdnSuccess(slot)
          return data
        }
        await response.body?.cancel().catch(() => undefined)
        if (response.status === 429 && retryRateLimited && attempt <= 5 && retryDelayMs <= MAX_INLINE_RETRY_MS) {
          const retryStarted = performance.now()
          try {
            await sleep(retryDelayMs, signal)
          } finally {
            attemptTiming.retryDelayMs = performance.now() - retryStarted
          }
          continue
        }
        throw new ReplayPartRequestError(response.status, `HTTP ${response.status} downloading ${safeUrlLabel(url)}`)
      } catch (error) {
        // The original URL remains authoritative, including for missing parts and invalid bodies.
        if (!hintedUrl || !redirect || signal?.aborted) throw error
        if (responseReceived && (!(error instanceof ReplayPartRequestError)
          || (error.status !== null && error.status !== 404 && error.status !== 410))) throw error
        redirect.origin = null
        redirectHintFallbacks += 1
        attempt -= 1
      } finally {
        if (discoveredOrigin && redirect?.origin === discoveredOrigin) redirect.origin = null
        timing.attempts.push(attemptTiming)
      }
    }
  } finally {
    finishDiscovery?.()
  }
}

function replayRedirectOrigin(source: URL, target: string): string | undefined {
  const destination = new URL(target)
  if (destination.protocol === 'https:' && destination.origin !== source.origin
    && destination.pathname === source.pathname && destination.href === destination.origin + destination.pathname) {
    return destination.origin
  }
  return undefined
}

function startReplayRedirectDiscovery(redirect: ReplayPartRedirect): () => void {
  const { promise, resolve } = Promise.withResolvers<void>()
  const finish = (): void => {
    clearTimeout(timer)
    delete redirect.discovery
    resolve()
  }
  // A slow first part should not hold up the rest of the replay.
  const timer = setTimeout(finish, REPLAY_REDIRECT_DISCOVERY_MS)
  redirect.discovery = promise
  return finish
}

async function readReplayPartBody(
  response: Response,
  url: string,
  address: ReplayPartAddress | null,
  memoryReservation: ReplayPartMemoryReservation | undefined,
  spoolDirectory: string,
  timing: ReplayFetchAttemptTiming,
): Promise<Buffer> {
  if (response.status === 206 || response.headers.has('content-range')) {
    await response.body?.cancel().catch(() => undefined)
    throw new ReplayPartRequestError(null, `${safeUrlLabel(url)}: CDN returned a partial body for a full WRPL request`)
  }
  const sizeHint = replayPartSizeHint(response)
  let bodyLimit = sizeHint.bodyLimitBytes
  try {
    const reserved = await memoryReservation?.reserve(bodyLimit, sizeHint.exact)
    if (reserved !== undefined) bodyLimit = Math.min(bodyLimit, reserved)
  } catch (error) {
    await response.body?.cancel().catch(() => undefined)
    throw error
  }
  const downloadStarted = performance.now()
  let committed = false
  try {
    let data: Buffer
    try {
      data = await readResponseBuffer(response, bodyLimit, 'WRPL part', { spoolUnknownLengthIn: spoolDirectory })
      validateReplayPart(data, safeUrlLabel(url), address)
    } catch (error) {
      // A transport error or an invalid part can be retried elsewhere. Local disk errors cannot.
      if (!(error instanceof Error) || isReplayTransportError(error) || 'code' in error) throw error
      throw new ReplayPartRequestError(null, error.message, error)
    }
    memoryReservation?.commit(data.byteLength)
    committed = true
    return data
  } finally {
    if (!committed) memoryReservation?.release()
    timing.downloadMs = (timing.downloadMs ?? 0) + performance.now() - downloadStarted
  }
}

/** Check a CDN part with a one-byte GET. HEAD can return 404 for uploaded parts. */
export async function replayPartExists(
  url: string,
  options: ReplayCdnFetchOptions = {},
): Promise<boolean> {
  assertReplayPartUrl(url)
  if (replayPartService) return replayPartService.partExists(url, options)
  for (let attempt = 1; ; attempt += 1) {
    const { response, slot, retryDelayMs } = await fetchCdnResponse(url, PROBE_TIMEOUT_MS, {
      signal: options.signal,
      priority: options.priority,
      attempt,
      headers: { range: 'bytes=0-0' },
      consume: async (response) => {
        if (!(await startsWithWrplMagic(response))) {
          throw new ReplayPartRequestError(null, `${safeUrlLabel(url)}: CDN probe did not return a WRPL part`)
        }
      },
    })
    if (response.ok) {
      recordCdnSuccess(slot)
      return true
    }
    await response.body?.cancel().catch(() => undefined)
    if (response.status === 404 || response.status === 410) {
      recordCdnSuccess(slot)
      return false
    }
    if (response.status === 429 && options.retryRateLimited !== false && attempt <= 5 && retryDelayMs <= MAX_INLINE_RETRY_MS) {
      await sleep(retryDelayMs, options.signal)
      continue
    }
    throw new ReplayPartRequestError(response.status, `HTTP ${response.status} probing ${safeUrlLabel(url)}`)
  }
}

async function startsWithWrplMagic(response: Response): Promise<boolean> {
  const contentRange = response.headers.get('content-range')
  // Some CDNs ignore Range and return 200. Only an initial byte is needed in either case.
  if (contentRange !== null && !/^bytes 0-0\/(?:[1-9]\d*|\*)$/i.test(contentRange)) {
    await response.body?.cancel().catch(() => undefined)
    return false
  }
  if (!response.body) return false
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return false
      if (value.byteLength > 0) return value[0] === 0xe5
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function replayPartSizeHint(response: Response): {
  bodyLimitBytes: number
  exact: boolean
} {
  const contentEncoding = response.headers.get('content-encoding')?.trim().toLowerCase()
  if (contentEncoding && contentEncoding !== 'identity') {
    return {
      bodyLimitBytes: REPLAY_PART_MAX_BYTES,
      exact: false,
    }
  }
  const declared = Number(response.headers.get('content-length'))
  if (Number.isSafeInteger(declared)
    && declared >= WRPL_HEADER_BYTES
    && declared <= REPLAY_PART_MAX_BYTES) {
    return {
      bodyLimitBytes: declared,
      exact: true,
    }
  }
  return {
    bodyLimitBytes: REPLAY_PART_MAX_BYTES,
    exact: false,
  }
}

function validateReplayPart(data: Buffer, source: string, address: ReplayPartAddress | null): void {
  if (data.length < WRPL_HEADER_BYTES) throw new Error(`${source}: body is shorter than the WRPL header (${data.length} bytes)`)
  if (data.length > REPLAY_PART_MAX_BYTES) throw new Error(`${source}: replay part exceeds the WRPL size limit (${data.length} bytes)`)
  if (!(data[0] === 0xe5 && data[1] === 0xac && data[2] === 0x00 && data[3] === 0x10)) {
    throw new Error(`${source}: response is not a WRPL part`)
  }
  if (address) {
    const { sessionId, partNumber } = readReplayPartIdentity(data)
    if (sessionId !== BigInt(`0x${address.session}`) || partNumber !== address.part) {
      throw new Error(`${source}: WRPL identity differs from the requested session or part`)
    }
  }
}

async function fetchCdnResponse<T>(
  url: string,
  timeoutMs: number,
  options: {
    signal: AbortSignal | undefined
    priority: ReplayFetchPrioritySource | undefined
    attempt: number
    headers?: Record<string, string>
    timing?: ReplayFetchAttemptTiming
    consume: (response: Response, target: string) => Promise<T>
    onRedirect?: (from: string, to: string) => void
  },
): Promise<{ response: Response; slot: FetchSlot; finalUrl: string; data: T | undefined; retryDelayMs: number }> {
  // fetchReplayUrl invokes this callback for every request, including the final response.
  const { signal, priority, attempt, headers, timing, consume } = options
  let responseSlot!: FetchSlot
  let retryDelayMs = 0
  let elapsedNetworkMs = 0
  let ttfbMs = 0
  let finalUrl = url
  let data: T | undefined
  const address = replayPartAddress(url)
  const replayKey = address?.session ?? url
  const partNumber = address?.part ?? 0
  try {
      const response = await fetchReplayUrl(url, signal, headers, request, options.onRedirect)
    return { response, slot: responseSlot, finalUrl, data, retryDelayMs }
  } catch (error) {
    return throwReplayTransportError(error, signal)
  } finally {
    if (timing) timing.ttfbMs = ttfbMs
  }

  async function request(target: string, init: RequestInit): Promise<Response> {
    // Each redirect and fallback needs a slot. Admission waits are outside the network budget.
    finalUrl = target
    const tried = new Set<ReplayDownloadRoute>()
    let transportError: Error | undefined
    let limited: { response: Response; slot: FetchSlot; delay: number } | undefined
    const select = (now: number) => chooseFetchRoute(
      replayDownloadRouteCandidates(target, replayKey, partNumber, tried, now), now, limited !== undefined,
    )
    for (;;) {
      const remainingMs = Math.ceil(timeoutMs - elapsedNetworkMs)
      const slot = remainingMs > 0 ? await reserveFetchSlot(select, signal, priority) : null
      throwIfAborted(signal)
      if (!slot) {
        if (limited) {
          responseSlot = limited.slot
          if (timing) timing.status = limited.response.status
          retryDelayMs = limited.delay
          return limited.response
        }
        throw transportError ?? new DOMException('Replay CDN request timed out', 'TimeoutError')
      }
      if (timing) timing.slotWaitMs += slot.waitMs
      // A response dispatched just before this slot can still extend its cooldown.
      if (Math.max(replayFetchAdmission.notBeforeMs, slot.egress?.admission.limit.notBeforeMs ?? 0) > performance.now()) continue
      const timeoutSignal = AbortSignal.timeout(remainingMs)
      const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
      const { route } = slot
      const requestInit = { ...init, signal: requestSignal, ...(route?.dispatcher ? { dispatcher: route.dispatcher } : {}) }
      const started = performance.now()
      fetchRequestsStarted++
      if (tried.size > 0) routeFallbacks += 1
      const settle = route && startReplayDownloadRoute(route, started)
      try {
        const response = await fetch(target, requestInit).finally(() => { ttfbMs += performance.now() - started })
        if (timing) timing.status = response.status
          if (response.ok) data = await consume(response, target)
        settle?.('connected')
        const delay = scheduleCdnRetry(response, slot, attempt)
        if (response.status === 429 && route && slot.egress) {
          tried.add(route)
          limited = { response, slot, delay }
          if (select(performance.now())) {
            await response.body?.cancel().catch(() => undefined)
            continue
          }
        }
        if (limited && (response.status === 404 || response.status === 410)) {
          await response.body?.cancel().catch(() => undefined)
          responseSlot = limited.slot
          if (timing) timing.status = limited.response.status
          retryDelayMs = limited.delay
          return limited.response
        }
        if (response.status >= 300 && response.status < 400 && slot.egress) {
          slot.egress.admission.limit.recordSuccess(slot.egress.sample)
        }
        responseSlot = slot
        retryDelayMs = delay
        return response
      } catch (error) {
        const connectionFailed = error instanceof Error && isReplayTransportError(error)
        const invalidPart = error instanceof ReplayPartRequestError && error.status === null
        if (!route || signal?.aborted || (!connectionFailed && !invalidPart)) {
          settle?.('cancelled')
          throw error
        }
        settle?.(connectionFailed ? 'failed' : 'connected')
        tried.add(route)
        transportError = error
      } finally {
        elapsedNetworkMs += performance.now() - started
      }
    }
  }
}

function chooseFetchRoute(
  routes: readonly (ReplayDownloadRoute | undefined)[],
  now: number,
  skipCooling: boolean,
): FetchRouteChoice | null {
  let earliest: FetchRouteChoice | null = null
  for (const route of routes) {
    const egress = replayRateLimitPerIp ? replayEgressAdmission(route) : undefined
    const cooldown = egress?.limit.notBeforeMs ?? 0
    if (skipCooling && cooldown > now) continue
    const paceAt = egress ? egress.lastStartedAt + egress.limit.intervalMs() : 0
    const readyAt = Math.max(paceAt, cooldown)
    const choice = { route, egress, paceAt, readyAt }
    if (readyAt <= now) return choice
    if (!earliest || readyAt < earliest.readyAt) earliest = choice
  }
  return earliest
}

function replayEgressAdmission(route: ReplayDownloadRoute | undefined): EgressAdmission {
  if (!route?.dispatcher) return directEgressAdmission
  let admission = tunnelEgressAdmissions.get(route)
  if (!admission) {
    admission = {
      limit: new ReplayFetchAdmission(REPLAY_FETCH_PAUSE_MS, undefined, adaptiveFetchAdmission),
      lastStartedAt: -Infinity,
    }
    tunnelEgressAdmissions.set(route, admission)
  }
  return admission
}

function reserveFetchSlot(
  selectRoute: FetchSlotWaiter['selectRoute'],
  signal?: AbortSignal,
  priority: ReplayFetchPrioritySource = 'normal',
): Promise<FetchSlot | null> {
  throwIfAborted(signal)
  return new Promise((resolve, reject) => {
    const waiter: FetchSlotWaiter = {
      resolve,
      reject,
      requestedAt: performance.now(),
      priority,
      selectRoute,
      ...(signal ? { signal } : {}),
    }
    if (signal) {
      waiter.onAbort = () => {
        const index = fetchSlotQueue.indexOf(waiter)
        if (index >= 0) fetchSlotQueue.splice(index, 1)
        reject(abortError())
        fetchSlotSleepWake?.()
      }
      signal.addEventListener('abort', waiter.onAbort, { once: true })
    }
    fetchSlotQueue.push(waiter)
    fetchSlotSleepWake?.()
    void pumpFetchSlots()
  })
}

async function pumpFetchSlots(): Promise<void> {
  if (fetchSlotRunning) return
  fetchSlotRunning = true
  try {
    while (fetchSlotQueue.length > 0) {
      const pacingDeadline = lastFetchAt + replayFetchAdmission.intervalMs()
      const deadline = Math.max(pacingDeadline, replayFetchAdmission.notBeforeMs)
      const waitMs = deadline - performance.now()
      if (waitMs > 0) {
        await waitForFetchSlotDeadline(waitMs)
        continue
      }
      const now = performance.now()
      const { index, choice, nextAt } = nextFetchSlotWaiter(now)
      if (index < 0) {
        await waitForFetchSlotDeadline(nextAt - now)
        continue
      }
      const waiter = fetchSlotQueue.splice(index, 1)[0]!
      if (waiter.signal?.aborted) {
        waiter.reject(abortError())
        continue
      }
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort)
      }
      if (!choice) {
        waiter.resolve(null)
        continue
      }
      lastFetchAt = performance.now()
      const paced = waiter.requestedAt < pacingDeadline && pacingDeadline >= replayFetchAdmission.notBeforeMs
      const egress = choice.egress
      const egressSample = egress?.limit.requestSample(
        waiter.requestedAt < choice.paceAt && choice.paceAt >= (egress?.limit.notBeforeMs ?? 0), lastFetchAt,
      )
      if (egress) egress.lastStartedAt = lastFetchAt
      waiter.resolve({
        waitMs: lastFetchAt - waiter.requestedAt,
        sample: replayFetchAdmission.requestSample(paced, lastFetchAt),
        route: choice.route,
        egress: egress && egressSample ? { admission: egress, sample: egressSample } : undefined,
      })
    }
  } finally {
    fetchSlotRunning = false
    if (fetchSlotQueue.length > 0) void pumpFetchSlots()
  }
}

function waitForFetchSlotDeadline(ms: number): Promise<void> {
  return new Promise((resolve) => {
    let finished = false
    const done = (): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      if (fetchSlotSleepWake === done) fetchSlotSleepWake = null
      resolve()
    }
    const timer = setTimeout(done, ms)
    fetchSlotSleepWake = done
  })
}

function nextFetchSlotWaiter(now: number): { index: number; choice: FetchRouteChoice | null; nextAt: number } {
  let selectedIndex = -1
  let selectedRank = -1
  let selectedChoice: FetchRouteChoice | null = null
  let nextAt = Infinity
  for (let index = 0; index < fetchSlotQueue.length; index += 1) {
    const candidate = fetchSlotQueue[index]!
    const choice = candidate.selectRoute(now)
    if (choice && choice.readyAt > now) {
      nextAt = Math.min(nextAt, choice.readyAt)
      continue
    }
    const rank = effectiveFetchPriority(candidate, now)
    if (rank > selectedRank) {
      selectedIndex = index
      selectedRank = rank
      selectedChoice = choice
    }
  }
  return { index: selectedIndex, choice: selectedChoice, nextAt }
}

function effectiveFetchPriority(waiter: FetchSlotWaiter, now: number): number {
  const base = replayFetchPriorityRank(waiter.priority)
  const aging = Math.floor(Math.max(0, now - waiter.requestedAt) / FETCH_PRIORITY_AGING_MS)
  return Math.min(2, base + aging)
}

export function replayFetchPriorityRank(priority: ReplayFetchPrioritySource = 'normal'): number {
  const current = typeof priority === 'function' ? priority() : priority
  if (current === 'live') return 2
  if (current === 'background') return 0
  return 1
}

function recordCdnSuccess(slot: FetchSlot): void {
  replayFetchAdmission.recordSuccess(slot.sample)
  slot.egress?.admission.limit.recordSuccess(slot.egress.sample)
  fetchSlotSleepWake?.()
}

function scheduleCdnRetry(response: Response, slot: FetchSlot, attempt: number): number {
  if (response.status !== 429 && response.status !== 503) return 0
  const header = response.headers.get('retry-after')?.trim()
  const requested = !header ? Number.NaN
    : /^\d+(?:\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()
  const retryAfter = Number.isNaN(requested)
    ? null
    : Math.min(MAX_RETRY_AFTER_MS, Math.max(0, requested))
  if (response.status === 429) {
    const egress = slot.egress
    if (egress) scopedRateLimitEvents += 1
    const delay = egress
      ? egress.admission.limit.recordRateLimit(egress.sample, retryAfter, attempt)
      : replayFetchAdmission.recordRateLimit(slot.sample, retryAfter, attempt)
    fetchSlotSleepWake?.()
    return delay
  }
  if (retryAfter !== null) {
    replayFetchAdmission.deferFor(retryAfter)
    fetchSlotSleepWake?.()
  }
  return 0
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Publish only the contiguous parts used by a successful final parse. */
export async function archiveParsedReplay(sessionIdHex: string, partCount: number, signal?: AbortSignal): Promise<void> {
  if (!/^[0-9a-f]{16}$/i.test(sessionIdHex) || !isArchivePartCount(partCount)) {
    throw new Error('Invalid parsed replay identity or part count')
  }
  const session = canonicalReplaySessionHex(sessionIdHex)
  await withSessionAccess(cacheSessionKey(CACHE_DIR, session), 'write', signal, async () => {
    if (!await storedReplayPartPaths(session, partCount)) throw new Error('Cannot archive a replay with missing or invalid parts')
    throwIfAborted(signal)
    await writeFileAtomic(path.join(CACHE_DIR, session, ARCHIVE_MARKER), JSON.stringify({ partCount }) + '\n')
  })
}

/** Return ordered local paths for a completed replay by its decimal battle session ID. */
export async function findArchivedReplayParts(sessionId: string): Promise<string[] | null> {
  const session = replaySessionHex(sessionId)
  if (session === null) return null
  let marker: { partCount?: unknown } | null
  try {
    marker = JSON.parse(await readFile(path.join(CACHE_DIR, session, ARCHIVE_MARKER), 'utf8'))
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const partCount = marker?.partCount
  return isArchivePartCount(partCount) ? storedReplayPartPaths(session, partCount) : null
}

function isArchivePartCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_REPLAY_PARTS
}

async function storedReplayPartPaths(session: string, partCount: number): Promise<string[] | null> {
  const directory = path.resolve(CACHE_DIR, session)
  const files = Array.from({ length: partCount }, (_, part) => path.join(directory, replayPartFilename(part)))
  const available = await mapConcurrent(files, REPLAY_FS_CONCURRENCY, (file, part) =>
    isStoredReplayPart(file, { session, legacySession: session, part }),
  )
  return available.every(Boolean) ? files : null
}

function replaySessionAliases(session: string): string[] {
  // Historic cache directories used the hex width in the CDN URL.
  const significant = BigInt(`0x${session}`).toString(16)
  return Array.from({ length: 21 - Math.max(12, significant.length) }, (_, index) =>
    significant.padStart(Math.max(12, significant.length) + index, '0'),
  )
}

/** Drops a rejected part without discarding the other downloads of its replay. */
export async function invalidateReplayPart(sessionIdHex: string, partNumber: number): Promise<void> {
  if (!/^[0-9a-f]{12,20}$/i.test(sessionIdHex) || !Number.isInteger(partNumber) || partNumber < 0 || partNumber >= MAX_REPLAY_PARTS) return
  const session = canonicalReplaySessionHex(sessionIdHex)
  const filename = replayPartFilename(partNumber)
  const file = path.resolve(CACHE_DIR, session, filename)
  await withPartLock(file, undefined, () => withSessionAccess(cacheSessionKey(CACHE_DIR, session), 'read', undefined, () =>
    Promise.all(replaySessionAliases(session).map(alias => rm(path.join(CACHE_DIR, alias, filename), { force: true }))),
  ))
}

function startCleanup(): void {
  if (cleanupStarted) return
  cleanupStarted = true
  void cleanupExpired().catch((error: unknown) => {
    console.warn(`[replays] Could not clean the replay cache: ${error instanceof Error ? error.message : String(error)}`)
  })
}

async function cleanupExpired(): Promise<void> {
  let directories
  try {
    directories = await readdir(CACHE_DIR, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const deadline = Date.now() - REPLAY_CACHE_DAYS * 24 * 3600 * 1000
  const sessions = directories.filter(
    (entry) => entry.isDirectory() && /^[0-9a-f]{12,20}$/i.test(entry.name),
  )
  await mapConcurrent(sessions, REPLAY_FS_CONCURRENCY, async (entry) => {
    const directory = path.join(CACHE_DIR, entry.name)
    await withSessionAccess(
      cacheSessionKey(CACHE_DIR, entry.name.toLowerCase()),
      'write',
      undefined,
      async () => {
        try {
          if ((await stat(directory)).mtimeMs < deadline) {
            const archived = await stat(path.join(directory, ARCHIVE_MARKER)).then(() => true, (error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return false
              throw error
            })
            if (archived) return
            await rm(directory, { recursive: true, force: true })
            console.log(`[replays] Removed unarchived replay cache ${entry.name} older than ${REPLAY_CACHE_DAYS} days`)
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      },
    )
  })
}

async function withPartLock<T>(
  key: string,
  signal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  const release = await acquirePartLock(key, signal)
  try {
    throwIfAborted(signal)
    return await task()
  } finally {
    release()
  }
}

function acquirePartLock(key: string, signal?: AbortSignal): Promise<() => void> {
  throwIfAborted(signal)
  let state = partLocks.get(key)
  if (!state) {
    state = { locked: false, queue: [] }
    partLocks.set(key, state)
  }
  if (!state.locked && state.queue.length === 0) {
    state.locked = true
    return Promise.resolve(partRelease(key, state))
  }
  return new Promise((resolve, reject) => {
    const waiter: PartLockWaiter = { resolve, reject, ...(signal ? { signal } : {}) }
    if (signal) {
      waiter.onAbort = () => {
        const index = state!.queue.indexOf(waiter)
        if (index >= 0) state!.queue.splice(index, 1)
        reject(abortError())
      }
      signal.addEventListener('abort', waiter.onAbort, { once: true })
    }
    state!.queue.push(waiter)
  })
}

function partRelease(key: string, state: PartLockState): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    const next = state.queue.shift()
    if (next) {
      if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort)
      next.resolve(partRelease(key, state))
      return
    }
    state.locked = false
    if (partLocks.get(key) === state) partLocks.delete(key)
  }
}

async function withSessionAccess<T>(
  key: string,
  access: SessionAccess,
  signal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  const release = await acquireSessionAccess(key, access, signal)
  try {
    throwIfAborted(signal)
    return await task()
  } finally {
    release()
  }
}

function acquireSessionAccess(
  key: string,
  access: SessionAccess,
  signal?: AbortSignal,
): Promise<() => void> {
  throwIfAborted(signal)
  let gate = sessionGates.get(key)
  if (!gate) {
    gate = { readers: 0, writer: false, queue: [] }
    sessionGates.set(key, gate)
  }
  if (gate.queue.length === 0 && !gate.writer && (access === 'read' || gate.readers === 0)) {
    if (access === 'read') gate.readers += 1
    else gate.writer = true
    return Promise.resolve(sessionRelease(key, gate, access))
  }
  return new Promise((resolve, reject) => {
    const waiter: SessionWaiter = { access, resolve, reject, ...(signal ? { signal } : {}) }
    if (signal) {
      waiter.onAbort = () => {
        const index = gate!.queue.indexOf(waiter)
        if (index >= 0) gate!.queue.splice(index, 1)
        reject(abortError())
        drainSessionGate(key, gate!)
      }
      signal.addEventListener('abort', waiter.onAbort, { once: true })
    }
    gate!.queue.push(waiter)
  })
}

function sessionRelease(key: string, gate: SessionGate, access: SessionAccess): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    if (access === 'read') gate.readers -= 1
    else gate.writer = false
    drainSessionGate(key, gate)
  }
}

function drainSessionGate(key: string, gate: SessionGate): void {
  if (gate.writer) return
  const first = gate.queue[0]
  if (first?.access === 'write') {
    if (gate.readers > 0) return
    gate.queue.shift()
    grantSessionWaiter(key, gate, first)
    return
  }
  while (gate.queue[0]?.access === 'read' && !gate.writer) {
    const reader = gate.queue.shift()!
    grantSessionWaiter(key, gate, reader)
  }
  if (gate.readers === 0 && !gate.writer && gate.queue.length === 0 && sessionGates.get(key) === gate) {
    sessionGates.delete(key)
  }
}

function grantSessionWaiter(key: string, gate: SessionGate, waiter: SessionWaiter): void {
  if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort)
  if (waiter.access === 'read') gate.readers += 1
  else gate.writer = true
  waiter.resolve(sessionRelease(key, gate, waiter.access))
}

function cacheSessionKey(cacheDirectory: string, session: string): string {
  return `${path.resolve(cacheDirectory)}\u0000${canonicalReplaySessionHex(session)}`
}

function emitPartTiming(callback: ReplayPartFetchOptions['onTiming'], timing: ReplayPartTiming): void {
  if (!callback) return
  try {
    callback({ ...timing, attempts: timing.attempts.map((attempt) => ({ ...attempt })) })
  } catch {
    // Метрики не должны менять результат загрузки.
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function abortError(): Error {
  const error = new Error('Загрузка replay отменена')
  error.name = 'AbortError'
  return error
}

function safeUrlLabel(raw: string): string {
  try {
    const url = new URL(raw)
    return `${url.host}${url.pathname}`
  } catch {
    return 'WRPL CDN'
  }
}
