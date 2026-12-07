import { stat } from 'node:fs/promises'
import { config } from '../../config.js'
import {
  CharReadError,
  prepareCharRead,
  type CharReadAction,
  type CharReadResponse,
} from './wt-char-read.js'
import {
  readCharSession,
  readCharSessionUserId,
  refreshCharSessionFile,
  type CharSession,
} from './wt-char-session.js'

/**
 * Explicit allowlist of non-personal CHAR actions permitted for automated
 * background service use. Personal account endpoints (GetContacts,
 * GetInventory, GetBalance, cln_get_user_open_orders, cln_get_user_history,
 * cln_get_general_blk, cmn_check_user_auth, cln_get_showcases,
 * cln_get_short_user_info_jwt, GetStats, GetUnlocks, etc.) stay CLI-only.
 */
const SERVICE_CHAR_READ_ACTIONS = new Set<CharReadAction>([
  // Squadrons
  'cln_clan_get_leaderboard',
  'cln_clan_get',
  'cln_clans_list_get_short_info',
  'cln_clan_get_log',
  'cln_clan_find_by_prefix',
  // Players & identity
  'ano_get_public_userstat',
  'ano_get_bin',
  'ano_get_external_ids',
  'cln_find_users_by_external_id_list',
  'cln_get_users_terse_info',
  'resolve_nicks',
  'resolve_uids',
  'cln_find_users_by_nick_prefix_json',
  // Leaderboards
  'cln_get_leaderboard_json',
  'ano_get_leaderboard_json',
  'cmn_get_global_leaderboard_modes_json',
  'cln_get_events_leaderboard',
  // Configs & status
  'cmn_get_config_bin',
  'cln_ww_global_status_short',
  'cln_ww_global_status',
  'cln_ww_queue_status',
  // Market & store (read-only)
  'cln_market_search',
  'cln_books_brief',
  'cln_get_pair_stat',
  'cln_market_get_asset_class',
  'cln_get_app_tags',
  'GetAssetClassInfo',
  'GetItemPrices',
  'GetItemDefsClient',
])

const EXPLICIT_PLAYER_TARGET_ACTIONS = new Set<CharReadAction>([
  'ano_get_public_userstat',
  'ano_get_bin',
  'ano_get_external_ids',
  'cln_get_users_terse_info',
])

export type ServiceCharReadAction =
  | 'cln_clan_get_leaderboard'
  | 'cln_clan_get'
  | 'cln_clans_list_get_short_info'
  | 'cln_clan_get_log'
  | 'cln_clan_find_by_prefix'
  | 'ano_get_public_userstat'
  | 'ano_get_bin'
  | 'ano_get_external_ids'
  | 'cln_find_users_by_external_id_list'
  | 'cln_get_users_terse_info'
  | 'resolve_nicks'
  | 'resolve_uids'
  | 'cln_find_users_by_nick_prefix_json'
  | 'cln_get_leaderboard_json'
  | 'ano_get_leaderboard_json'
  | 'cmn_get_global_leaderboard_modes_json'
  | 'cln_get_events_leaderboard'
  | 'cmn_get_config_bin'
  | 'cln_ww_global_status_short'
  | 'cln_ww_global_status'
  | 'cln_ww_queue_status'
  | 'cln_market_search'
  | 'cln_books_brief'
  | 'cln_get_pair_stat'
  | 'cln_market_get_asset_class'
  | 'cln_get_app_tags'
  | 'GetAssetClassInfo'
  | 'GetItemPrices'
  | 'GetItemDefsClient'

export type CharServiceUnavailableCode =
  | 'CHAR_DISABLED'
  | 'CHAR_NOT_CONFIGURED'
  | 'CHAR_AUTH_EXPIRED'
  | 'CHAR_AUTH_BACKOFF'

export class CharServiceUnavailableError extends Error {
  constructor(readonly code: CharServiceUnavailableCode, message?: string) {
    super(message ?? `CHAR service unavailable (${code})`)
    this.name = 'CharServiceUnavailableError'
  }
}

export interface CharServiceStatus {
  enabled: boolean
  configured: boolean
  ready: boolean
  expiresAt: string | null
  lastRefreshAt: string | null
  lastRecoveryAt?: string | null
  lastError: string | null
  authBackoffUntil: string | null
  reLoginCooldownUntil?: string | null
}

export type CharSessionRecoveryResult =
  | { outcome: 'recovered'; session: CharSession }
  | { outcome: 'needs-verification' | 'account-mismatch' | 'rejected' | 'failed' | 'unavailable'; reason: string }

export type CharSessionRecoveryHandler = (options: {
  sessionFile: string
  expectedUserId?: string | null
}) => Promise<CharSessionRecoveryResult>

export interface CharReadServiceDelegate {
  charRead(action: ServiceCharReadAction, target?: string): Promise<CharReadResponse>
  charStatus?(): CharServiceStatus | null
}

const REFRESH_WINDOW_SECONDS = 120
const PROACTIVE_REFRESH_WINDOW_SECONDS = 7 * 86_400
const PROACTIVE_REFRESH_MAX_AGE_SECONDS = 24 * 3_600
const PROACTIVE_REFRESH_INTERVAL_MS = 6 * 3_600 * 1_000
const AUTH_BACKOFF_MS = 5 * 60 * 1_000
const RELOGIN_TRANSIENT_COOLDOWN_MS = 30 * 60 * 1_000
const RELOGIN_VERIFICATION_COOLDOWN_MS = 6 * 3_600 * 1_000

let remoteDelegate: CharReadServiceDelegate | null = null
let sessionRecovery: CharSessionRecoveryHandler | null = null
let cachedSession: CharSession | null = null
let cachedFilePath = ''
let refreshInFlight: Promise<CharSession | null> | null = null
let authBackoffUntilMs = 0
let authBackoffSetAtMs = 0
let reLoginCooldownUntilMs = 0
let lastRefreshAtMs: number | null = null
let lastRecoveryAtMs: number | null = null
let lastError: string | null = null
let refreshTimer: ReturnType<typeof setInterval> | null = null
let proactiveRefreshRunning = false
let proactiveRefreshPromise: Promise<void> | null = null
let sessionFileOverride: string | null = null
let enabledOverride: boolean | null = null

export function isServiceCharReadAction(action: string): action is ServiceCharReadAction {
  return SERVICE_CHAR_READ_ACTIONS.has(action as CharReadAction)
}

export function setCharReadService(delegate: CharReadServiceDelegate | null): void {
  remoteDelegate = delegate
}

export function setCharSessionRecovery(handler: CharSessionRecoveryHandler | null): void {
  sessionRecovery = handler
}

function activeEnabled(): boolean {
  return enabledOverride ?? config.charEnabled
}

function activeSessionFile(): string {
  return (sessionFileOverride ?? config.charSessionFile).trim()
}

function unixNow(): number {
  return Math.floor(Date.now() / 1000)
}

function isAuthError(error: unknown): boolean {
  if (!(error instanceof CharReadError)) return false
  return error.status === 401
    || error.code === 'TOKEN_EXPIRED'
    || error.code === 'INVALID_TOKEN'
    || error.code === 'TOKEN_REQUIRED'
}

function assertServiceActionAllowed(action: ServiceCharReadAction, target?: string): void {
  if (!isServiceCharReadAction(action)) {
    throw new Error(`CHAR action "${String(action)}" is not permitted in the background service`)
  }
  if (EXPLICIT_PLAYER_TARGET_ACTIONS.has(action) && (!target || !target.trim())) {
    throw new Error(`CHAR service action "${action}" requires an explicit player target`)
  }
  if (action === 'ano_get_leaderboard_json') {
    const first = (target ?? '').split('/')[0]?.trim() ?? ''
    if (first === '' || first === '-') {
      throw new Error('CHAR service action "ano_get_leaderboard_json" requires an explicit player ID')
    }
  }
}

export function isCharServiceConfigured(): boolean {
  if (!activeEnabled()) return false
  if (remoteDelegate !== null) {
    if (!remoteDelegate.charStatus) return true
    const status = remoteDelegate.charStatus()
    return status ? status.configured : activeSessionFile() !== ''
  }
  return activeSessionFile() !== ''
}

export function isCharServiceReady(): boolean {
  if (!activeEnabled()) return false
  if (remoteDelegate !== null) {
    if (!remoteDelegate.charStatus) return true
    return remoteDelegate.charStatus()?.ready ?? false
  }
  const file = activeSessionFile()
  if (file === '') return false
  if (authBackoffUntilMs > Date.now()) return false
  return true
}

export function charServiceStatus(): CharServiceStatus {
  if (remoteDelegate !== null) {
    const remote = remoteDelegate.charStatus?.()
    if (remote) return remote
  }
  const enabled = activeEnabled()
  const file = activeSessionFile()
  const configured = enabled && file !== ''
  const nowMs = Date.now()
  const sessionValid = cachedSession !== null && cachedSession.expiresAt * 1000 > nowMs
  const backedOff = authBackoffUntilMs > nowMs
  const inReLoginCooldown = reLoginCooldownUntilMs > nowMs
  return {
    enabled,
    configured,
    ready: configured && !backedOff && (sessionValid || lastError === null),
    expiresAt: cachedSession ? new Date(cachedSession.expiresAt * 1000).toISOString() : null,
    lastRefreshAt: lastRefreshAtMs !== null ? new Date(lastRefreshAtMs).toISOString() : null,
    lastRecoveryAt: lastRecoveryAtMs !== null ? new Date(lastRecoveryAtMs).toISOString() : null,
    lastError,
    authBackoffUntil: backedOff ? new Date(authBackoffUntilMs).toISOString() : null,
    reLoginCooldownUntil: inReLoginCooldown ? new Date(reLoginCooldownUntilMs).toISOString() : null,
  }
}

async function fileUpdatedSinceBackoff(file: string): Promise<boolean> {
  if (authBackoffSetAtMs === 0) return false
  try {
    const info = await stat(file)
    return info.mtimeMs > authBackoffSetAtMs
  } catch {
    return false
  }
}

function enterAuthBackoff(reason: string): void {
  const nowMs = Date.now()
  authBackoffSetAtMs = nowMs
  authBackoffUntilMs = nowMs + AUTH_BACKOFF_MS
  lastError = reason
  cachedSession = null
}

function clearAuthBackoff(): void {
  authBackoffUntilMs = 0
  authBackoffSetAtMs = 0
  reLoginCooldownUntilMs = 0
  lastError = null
}

async function singleFlightRefresh(
  file: string,
  options: { rejectedJwt?: string; proactiveWindowSec?: number; maxAgeSec?: number; allowBrowserRecovery?: boolean } = {},
): Promise<CharSession | null> {
  if (refreshInFlight !== null) return refreshInFlight
  const task = (async (): Promise<CharSession | null> => {
    const refreshed = await refreshCharSessionFile(file, {
      ...(options.rejectedJwt !== undefined ? { rejectedJwt: options.rejectedJwt } : {}),
      ...(options.proactiveWindowSec !== undefined ? { proactiveWindowSec: options.proactiveWindowSec } : {}),
      ...(options.maxAgeSec !== undefined ? { maxAgeSec: options.maxAgeSec } : {}),
    })
    if (refreshed) {
      cachedSession = refreshed
      cachedFilePath = file
      lastRefreshAtMs = Date.now()
      clearAuthBackoff()
      return refreshed
    }
    if (options.allowBrowserRecovery === false || sessionRecovery === null) return null
    if (reLoginCooldownUntilMs > Date.now() && !(await fileUpdatedSinceBackoff(file))) return null

    const expectedUserId = cachedSession?.userId ?? await readCharSessionUserId(file)
    const recovered = await sessionRecovery({ sessionFile: file, expectedUserId })
    if (recovered.outcome === 'recovered') {
      cachedSession = recovered.session
      cachedFilePath = file
      const now = Date.now()
      lastRefreshAtMs = now
      lastRecoveryAtMs = now
      clearAuthBackoff()
      return recovered.session
    }
    if (recovered.outcome === 'needs-verification' || recovered.outcome === 'account-mismatch' || recovered.outcome === 'rejected') {
      reLoginCooldownUntilMs = Date.now() + RELOGIN_VERIFICATION_COOLDOWN_MS
      lastError = recovered.reason
    } else if (recovered.outcome === 'failed') {
      reLoginCooldownUntilMs = Date.now() + RELOGIN_TRANSIENT_COOLDOWN_MS
      lastError = recovered.reason
    }
    return null
  })().finally(() => {
    if (refreshInFlight === task) refreshInFlight = null
  })
  refreshInFlight = task
  return task
}

async function loadServiceSession(file: string): Promise<CharSession> {
  if (cachedFilePath !== file) {
    cachedSession = null
    cachedFilePath = file
  }
  if (authBackoffUntilMs > Date.now()) {
    if (await fileUpdatedSinceBackoff(file)) {
      clearAuthBackoff()
    } else {
      throw new CharServiceUnavailableError('CHAR_AUTH_BACKOFF', 'CHAR session is in auth-failure backoff')
    }
  }
  const nowSec = unixNow()
  if (cachedSession && cachedSession.expiresAt > nowSec + REFRESH_WINDOW_SECONDS) {
    return cachedSession
  }
  let session: CharSession | null
  try {
    session = await readCharSession(file)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to read CHAR session file'
    enterAuthBackoff(message)
    throw new CharServiceUnavailableError('CHAR_AUTH_EXPIRED', message)
  }
  if (!session) {
    const recovered = await singleFlightRefresh(file)
    if (recovered) return recovered
    enterAuthBackoff(lastError ?? 'CHAR session file is missing or invalid')
    throw new CharServiceUnavailableError('CHAR_AUTH_EXPIRED', lastError ?? 'CHAR session file is missing or invalid')
  }
  if (session.expiresAt > nowSec + REFRESH_WINDOW_SECONDS) {
    cachedSession = session
    cachedFilePath = file
    clearAuthBackoff()
    return session
  }
  const renewed = await singleFlightRefresh(file)
  if (!renewed) {
    const reason = lastError ?? 'CHAR JWT refresh rejected; re-run wt:char -- --service login'
    enterAuthBackoff(reason)
    throw new CharServiceUnavailableError('CHAR_AUTH_EXPIRED', reason)
  }
  return renewed
}

export async function readCharService(
  action: ServiceCharReadAction,
  target?: string,
): Promise<CharReadResponse> {
  assertServiceActionAllowed(action, target)
  if (!activeEnabled()) {
    throw new CharServiceUnavailableError('CHAR_DISABLED', 'CHAR service reads are disabled')
  }
  if (remoteDelegate !== null) {
    return remoteDelegate.charRead(action, target)
  }
  const file = activeSessionFile()
  if (file === '') {
    throw new CharServiceUnavailableError('CHAR_NOT_CONFIGURED', 'WT_CHAR_SESSION_FILE is not configured')
  }
  const read = prepareCharRead(action, target)
  const session = await loadServiceSession(file)
  try {
    return await read(session)
  } catch (error) {
    if (!isAuthError(error)) throw error
    const renewed = await singleFlightRefresh(file, { rejectedJwt: session.jwt })
    if (!renewed) {
      const reason = lastError ?? 'CHAR JWT rejected by server; re-run wt:char -- --service login'
      enterAuthBackoff(reason)
      throw new CharServiceUnavailableError('CHAR_AUTH_EXPIRED', reason)
    }
    try {
      return await read(renewed)
    } catch (retryError) {
      if (isAuthError(retryError)) {
        const reason = 'CHAR JWT rejected after refresh; re-run wt:char -- --service login'
        enterAuthBackoff(reason)
        throw new CharServiceUnavailableError('CHAR_AUTH_EXPIRED', reason)
      }
      throw retryError
    }
  }
}

async function runProactiveRefresh(): Promise<void> {
  if (proactiveRefreshRunning) return
  if (!activeEnabled() || remoteDelegate !== null) return
  const file = activeSessionFile()
  if (file === '') return
  proactiveRefreshRunning = true
  try {
    const fileUpdated = await fileUpdatedSinceBackoff(file)
    if (fileUpdated) clearAuthBackoff()
    const inBackoff = authBackoffUntilMs > Date.now()
    const canRecover = sessionRecovery !== null && reLoginCooldownUntilMs <= Date.now()
    if (inBackoff && !canRecover) return
    const renewed = await singleFlightRefresh(file, {
      proactiveWindowSec: PROACTIVE_REFRESH_WINDOW_SECONDS,
      maxAgeSec: PROACTIVE_REFRESH_MAX_AGE_SECONDS,
    })
    if (!renewed) {
      enterAuthBackoff(lastError ?? 'CHAR session missing or expired; run wt:char -- --service login')
      console.warn(`[char] Service session missing or rejected during proactive refresh (${lastError ?? 'no session'})`)
    }
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error)
    console.warn('[char] Proactive JWT refresh failed:', lastError)
  } finally {
    proactiveRefreshRunning = false
  }
}

export function startCharSessionRefresh(): void {
  if (refreshTimer !== null) return
  if (!activeEnabled() || activeSessionFile() === '' || remoteDelegate !== null) return
  const tick = (): void => {
    proactiveRefreshPromise = runProactiveRefresh().catch((error: unknown) => {
      console.warn('[char] Unexpected refresh timer error:', error)
    })
  }
  tick()
  refreshTimer = setInterval(tick, PROACTIVE_REFRESH_INTERVAL_MS)
  refreshTimer.unref()
}

export async function stopCharSessionRefresh(): Promise<void> {
  if (refreshTimer !== null) {
    clearInterval(refreshTimer)
    refreshTimer = null
  }
  await Promise.allSettled([
    proactiveRefreshPromise ?? Promise.resolve(),
    refreshInFlight ?? Promise.resolve(),
  ])
  proactiveRefreshPromise = null
}

/** Test-only helper to isolate session file, flags, and in-memory backoff state. */
export function configureCharServiceForTests(options: {
  enabled?: boolean | null
  sessionFile?: string | null
  resetState?: boolean
}): void {
  if (options.enabled !== undefined) enabledOverride = options.enabled
  if (options.sessionFile !== undefined) sessionFileOverride = options.sessionFile
  if (options.resetState) {
    cachedSession = null
    cachedFilePath = ''
    refreshInFlight = null
    authBackoffUntilMs = 0
    authBackoffSetAtMs = 0
    reLoginCooldownUntilMs = 0
    lastRefreshAtMs = null
    lastRecoveryAtMs = null
    lastError = null
    remoteDelegate = null
    sessionRecovery = null
  }
}
