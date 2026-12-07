import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { writeFileAtomic } from '../../atomic-file.js'
import { readResponseJson } from '../../http-response.js'
import { withRecoverableFileLock } from '../../recoverable-file-lock.js'

const SSO_ORIGIN = 'https://login.gaijin.net'
const SESSION_VERSION = 1
const SESSION_FILE_LIMIT = 32 * 1024
const AUTH_RESPONSE_LIMIT = 256 * 1024
const SIGN_IN_TIMEOUT_MS = 10 * 60_000
const REFRESH_WINDOW_SECONDS = 120

export interface CharSession {
  userId: string
  jwt: string
  expiresAt: number
}

interface CharSessionOptions {
  openLogin: (url: string) => void
  file?: string
  mode?: 'reuse' | 'login' | 'refresh'
  rejectedJwt?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function charSessionPath(): string {
  const configured = process.platform === 'win32' ? process.env['LOCALAPPDATA'] : process.env['XDG_STATE_HOME']
  const stateDirectory = configured && isAbsolute(configured)
    ? configured
    : process.platform === 'win32'
      ? join(homedir(), 'AppData', 'Local')
      : join(homedir(), '.local', 'state')
  return join(stateDirectory, 'wtbot-char', 'session.json')
}

function unixNow(): number {
  return Math.floor(Date.now() / 1000)
}

/** The claims are used for cache expiry and identity checks. Gaijin verifies the signature. */
function sessionFromToken(value: unknown, accountId: unknown): CharSession | null {
  if (typeof value !== 'string' || value.length > SESSION_FILE_LIMIT) return null
  const parts = value.split('.')
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return null

  let claims: unknown
  try {
    claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as unknown
  } catch {
    return null
  }
  if (!isRecord(claims)) return null
  const rawUid = claims['uid']
  const uid = typeof rawUid === 'string'
    ? rawUid
    : typeof rawUid === 'number' && Number.isSafeInteger(rawUid)
      ? String(rawUid)
      : ''
  const exp = claims['exp']
  if (
    !/^\d{1,20}$/.test(uid) || /^0+$/.test(uid)
    || (accountId !== undefined && String(accountId) !== uid)
    || typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp <= 0 || exp > 8_640_000_000_000
  ) return null
  return { userId: uid, jwt: value, expiresAt: exp }
}

export async function readCharSession(file = charSessionPath()): Promise<CharSession | null> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > SESSION_FILE_LIMIT) throw new Error('Invalid CHAR session file')
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      throw new Error('The CHAR session file must be accessible only to its owner')
    }

    let data: unknown
    try {
      data = JSON.parse(await handle.readFile('utf8')) as unknown
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      return null
    }
    if (!isRecord(data) || data['version'] !== SESSION_VERSION || typeof data['userId'] !== 'string') return null
    return sessionFromToken(data['jwt'], data['userId'])
  } finally {
    await handle.close()
  }
}

export async function readCharSessionUserId(file = charSessionPath()): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    return null
  }
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > SESSION_FILE_LIMIT) return null
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) return null
    const data: unknown = JSON.parse(await handle.readFile('utf8'))
    if (!isRecord(data) || data['version'] !== SESSION_VERSION || typeof data['userId'] !== 'string') return null
    const uid = data['userId'].trim()
    return /^\d{1,20}$/.test(uid) && !/^0+$/.test(uid) ? uid : null
  } catch {
    return null
  } finally {
    await handle.close()
  }
}

export async function saveCharSession(file: string, session: CharSession): Promise<void> {
  await withRecoverableFileLock({
    lockFile: file + '.lock',
    timeoutMs: 25_000,
    staleMs: 5_000,
  }, async () => {
    await saveSession(file, session)
  })
}

async function saveSession(file: string, session: CharSession): Promise<void> {
  await writeFileAtomic(file, JSON.stringify({
    version: SESSION_VERSION,
    userId: session.userId,
    jwt: session.jwt,
  }), { fileMode: 0o600, directoryMode: 0o700, sync: true })
}

async function ssoPost(path: string, body: URLSearchParams | string, timeoutMs: number): Promise<{
  status: number
  data: Record<string, unknown>
}> {
  const contentType = typeof body === 'string' ? 'application/json' : 'application/x-www-form-urlencoded'
  const result = await fetch(SSO_ORIGIN + path, {
    method: 'POST',
    headers: { 'content-type': contentType, accept: 'application/json' },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!result.ok) {
    await result.body?.cancel().catch(() => undefined)
    return { status: result.status, data: {} }
  }
  const data = await readResponseJson<unknown>(result, AUTH_RESPONSE_LIMIT, 'Gaijin authentication response')
  if (!isRecord(data)) throw new Error('Invalid Gaijin authentication response')
  return { status: result.status, data }
}

async function refreshSession(session: CharSession): Promise<CharSession | null> {
  const result = await ssoPost('/api/permissions/refreshJwt', JSON.stringify({ jwt: session.jwt }), 15_000)
  if (result.status === 400 || result.status === 401 || result.status === 403) return null
  if (result.status !== 200 || result.data['status'] !== 'OK') {
    throw new Error(`Gaijin session refresh failed (HTTP ${result.status})`)
  }
  const refreshed = sessionFromToken(result.data['jwt'], session.userId)
  if (!refreshed || refreshed.expiresAt <= unixNow()) {
    throw new Error('Gaijin returned an invalid refreshed session')
  }
  return refreshed
}

export async function startCharGsidSignIn(): Promise<{ gsid: string; loginUrl: string }> {
  const start = await ssoPost('/proxy/api/gameSession/getGsid', new URLSearchParams({
    factor: randomBytes(32).toString('hex'),
  }), 15_000)
  const gsid = start.data['gsid']
  if (start.status !== 200 || start.data['status'] !== 'OK' || typeof gsid !== 'string' || !/^[A-Za-z0-9_-]{12,100}$/.test(gsid)) {
    throw new Error(`Gaijin rejected session creation (HTTP ${start.status})`)
  }
  const login = new URL(SSO_ORIGIN)
  login.searchParams.set('gsid', gsid)
  return { gsid, loginUrl: login.href }
}

export async function pollCharGsidResult(
  gsid: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<CharSession> {
  const deadline = Date.now() + (options.timeoutMs ?? SIGN_IN_TIMEOUT_MS)
  let timeouts = 0
  while (Date.now() < deadline) {
    options.signal?.throwIfAborted()
    let result: Awaited<ReturnType<typeof ssoPost>>
    try {
      const remainingMs = Math.max(1, deadline - Date.now())
      result = await ssoPost('/proxy/api/gameSession/getGsidResult', new URLSearchParams({ gsid }), Math.min(37_000, remainingMs))
      timeouts = 0
    } catch (error) {
      if (options.signal?.aborted) throw error
      if (!(error instanceof Error) || error.name !== 'TimeoutError' || ++timeouts > 2) throw error
      await sleep(Math.min(2000, Math.max(0, deadline - Date.now())), undefined, { signal: options.signal })
      continue
    }
    const { status, data } = result
    if (data['status'] === 'RETRY') {
      const delay = typeof data['delay'] === 'number' ? data['delay'] : 2
      await sleep(Math.min(1000 * Math.max(2, delay), Math.max(0, deadline - Date.now())), undefined, { signal: options.signal })
      continue
    }
    if (status !== 200 || data['status'] !== 'OK') throw new Error(`Gaijin sign-in failed (HTTP ${status})`)
    const accountId = data['user_id']
    for (const token of [data['jwt'], data['token'], data['user_jwt'], data['jwt_token'], data['auth_token']]) {
      const session = sessionFromToken(token, accountId)
      if (session && session.expiresAt > unixNow()) return session
    }
    throw new Error('Gaijin sign-in did not return a usable JWT')
  }
  throw new Error('Gaijin sign-in timed out')
}

async function signIn(openLogin: (url: string) => void): Promise<CharSession> {
  const { gsid, loginUrl } = await startCharGsidSignIn()
  const route = '/login/' + randomBytes(16).toString('hex')
  // Keep the GSID in the browser redirect rather than in terminal logs.
  const redirect = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== route) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(302, { location: loginUrl, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end()
  })
  try {
    await new Promise<void>((resolve, reject) => {
      redirect.once('error', reject)
      redirect.listen(0, '127.0.0.1', resolve)
    })
    const address = redirect.address()
    if (address === null || typeof address === 'string') throw new Error('Gaijin login redirect is unavailable')
    openLogin(`http://127.0.0.1:${address.port}${route}`)
    return await pollCharGsidResult(gsid, { timeoutMs: SIGN_IN_TIMEOUT_MS })
  } finally {
    redirect.close()
  }
}

export async function acquireCharSession(options: CharSessionOptions): Promise<{
  session: CharSession
  source: 'cached' | 'refreshed' | 'login'
}> {
  const { openLogin, mode = 'reuse', file = charSessionPath(), rejectedJwt } = options
  const isFresh = (session: CharSession): boolean =>
    session.jwt !== rejectedJwt && session.expiresAt > unixNow() + REFRESH_WINDOW_SECONDS
  const cached = mode === 'reuse' ? await readCharSession(file) : null
  if (cached && isFresh(cached)) return { session: cached, source: 'cached' }

  return withRecoverableFileLock({
    lockFile: file + '.lock',
    timeoutMs: SIGN_IN_TIMEOUT_MS + 45_000,
    staleMs: 5_000,
  }, async () => {
    const saved = mode === 'login' ? null : await readCharSession(file)
    if (mode === 'reuse' && saved && isFresh(saved)) {
      return { session: saved, source: 'cached' }
    }
    if (saved) {
      let refreshed: CharSession | null = null
      try {
        refreshed = await refreshSession(saved)
      } catch (error) {
        if (mode === 'refresh' || saved.jwt === rejectedJwt || saved.expiresAt <= unixNow()) throw error
      }
      if (refreshed && refreshed.jwt !== rejectedJwt) {
        await saveSession(file, refreshed)
        return { session: refreshed, source: 'refreshed' }
      }
      if (mode === 'reuse' && saved.jwt !== rejectedJwt && saved.expiresAt > unixNow()) return { session: saved, source: 'cached' }
    }
    if (mode === 'refresh') throw new Error('Gaijin could not refresh the saved session. Run wt:char -- login to sign in again.')
    const session = await signIn(openLogin)
    await saveSession(file, session)
    return { session, source: 'login' }
  })
}

/**
 * Non-interactive session renewal for background service processes. Never
 * triggers browser SSO directly; returns null if the saved file is missing or
 * Gaijin rejects the JWT (400/401/403) so the service can trigger recovery.
 */
export async function refreshCharSessionFile(
  file: string,
  options: { rejectedJwt?: string; proactiveWindowSec?: number; maxAgeSec?: number } = {},
): Promise<CharSession | null> {
  const { rejectedJwt, proactiveWindowSec = REFRESH_WINDOW_SECONDS, maxAgeSec } = options
  return withRecoverableFileLock({
    lockFile: file + '.lock',
    timeoutMs: 25_000,
    staleMs: 5_000,
  }, async () => {
    const saved = await readCharSession(file)
    if (!saved) return null
    let agedOut = false
    if (maxAgeSec !== undefined && maxAgeSec > 0) {
      const info = await stat(file).catch(() => null)
      if (info && Date.now() - info.mtimeMs >= maxAgeSec * 1_000) agedOut = true
    }
    if (saved.jwt !== rejectedJwt && !agedOut && saved.expiresAt > unixNow() + proactiveWindowSec) {
      return saved
    }
    let refreshed: CharSession | null = null
    try {
      refreshed = await refreshSession(saved)
    } catch (error) {
      if (saved.jwt !== rejectedJwt && saved.expiresAt > unixNow()) return saved
      throw error
    }
    if (refreshed && refreshed.jwt !== rejectedJwt) {
      await saveSession(file, refreshed)
      return refreshed
    }
    return null
  })
}
