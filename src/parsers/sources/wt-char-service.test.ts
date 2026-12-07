import assert from 'node:assert/strict'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test, type TestContext } from 'node:test'
import {
  CharServiceUnavailableError,
  charServiceStatus,
  configureCharServiceForTests,
  isCharServiceConfigured,
  isCharServiceReady,
  isServiceCharReadAction,
  readCharService,
  setCharReadService,
  setCharSessionRecovery,
  type ServiceCharReadAction,
} from './wt-char-service.js'
import { refreshCharSessionFile } from './wt-char-session.js'
import { resetWtTransportState } from './wt-request.js'

const SERVICE_UID = '987654321'
const EMPTY_FAT_BLK = Uint8Array.of(1, 0, 1, 0, 0, 0, 0, 0)

function makeJwt(exp: number, uid = SERVICE_UID): string {
  const payload = Buffer.from(JSON.stringify({ uid, exp })).toString('base64url')
  return `hdr.${payload}.sig`
}

async function createSessionFile(t: TestContext, exp: number, uid = SERVICE_UID): Promise<{ file: string; jwt: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'wt-char-service-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'service-session.json')
  const jwt = makeJwt(exp, uid)
  await writeFile(file, JSON.stringify({ version: 1, userId: uid, jwt }), { mode: 0o600 })
  return { file, jwt }
}

beforeEach(() => {
  resetWtTransportState()
  configureCharServiceForTests({ enabled: true, sessionFile: '', resetState: true })
})

afterEach(() => {
  configureCharServiceForTests({ enabled: null, sessionFile: null, resetState: true })
})

test('service allowlist blocks personal account endpoints and enforces explicit player targets', async () => {
  const blocked = [
    'GetContacts',
    'GetInventory',
    'GetBalance',
    'cln_get_user_open_orders',
    'cln_get_user_history',
    'cln_get_general_blk',
    'cmn_check_user_auth',
    'cln_get_showcases',
    'cln_get_short_user_info_jwt',
    'GetStats',
    'GetUnlocks',
  ]
  for (const action of blocked) {
    assert.equal(isServiceCharReadAction(action), false, `${action} must stay CLI-only`)
    await assert.rejects(
      readCharService(action as ServiceCharReadAction),
      /not permitted in the background service/,
    )
  }

  for (const action of ['ano_get_public_userstat', 'ano_get_bin', 'ano_get_external_ids', 'cln_get_users_terse_info'] as const) {
    await assert.rejects(readCharService(action), /explicit player target/)
  }
  await assert.rejects(
    readCharService('ano_get_leaderboard_json', '-/historical/each_player_victories'),
    /explicit player ID/,
  )
})

test('unconfigured service rejects with CHAR_NOT_CONFIGURED without touching personal session', async () => {
  assert.equal(isCharServiceConfigured(), false)
  await assert.rejects(
    readCharService('cln_clan_get_leaderboard', '0,10'),
    (error: unknown) => error instanceof CharServiceUnavailableError && error.code === 'CHAR_NOT_CONFIGURED',
  )
  configureCharServiceForTests({ enabled: false, sessionFile: '/nonexistent/session.json', resetState: true })
  await assert.rejects(
    readCharService('cln_clan_get_leaderboard', '0,10'),
    (error: unknown) => error instanceof CharServiceUnavailableError && error.code === 'CHAR_DISABLED',
  )
})

test('readCharService reuses fresh service session, retries once on 401 via refreshJwt, and sanitizes status', async (t) => {
  const nowSec = Math.floor(Date.now() / 1000)
  const { file, jwt: initialJwt } = await createSessionFile(t, nowSec + 3600)
  const renewedJwt = makeJwt(nowSec + 7200)
  configureCharServiceForTests({ enabled: true, sessionFile: file, resetState: true })

  let charCalls = 0
  let refreshCalls = 0
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url)
    if (href === 'https://login.gaijin.net/api/permissions/refreshJwt') {
      refreshCalls += 1
      assert.equal(init?.body, JSON.stringify({ jwt: initialJwt }))
      return Response.json({ status: 'OK', jwt: renewedJwt })
    }
    charCalls += 1
    resetWtTransportState()
    const token = new Headers(init?.headers).get('token')
    if (token === initialJwt) {
      return new Response('!ERROR: TOKEN_EXPIRED', { status: 401 })
    }
    assert.equal(token, renewedJwt)
    return new Response(EMPTY_FAT_BLK)
  })

  const response = await readCharService('cln_clan_get_leaderboard', '0,20')
  assert.equal(response.format, 'FAT BLK')
  assert.equal(charCalls, 2)
  assert.equal(refreshCalls, 1)

  const status = charServiceStatus()
  assert.equal(status.enabled, true)
  assert.equal(status.configured, true)
  assert.equal(status.ready, true)
  assert.ok(status.expiresAt !== null)
  assert.ok(status.lastRefreshAt !== null)
  const serialized = JSON.stringify(status)
  assert.equal(serialized.includes(initialJwt), false)
  assert.equal(serialized.includes(renewedJwt), false)
  assert.equal(serialized.includes(SERVICE_UID), false)
})

test('auth failure enters backoff and recovers immediately when operator updates the session file', async (t) => {
  const nowSec = Math.floor(Date.now() / 1000)
  const { file } = await createSessionFile(t, nowSec - 60)
  configureCharServiceForTests({ enabled: true, sessionFile: file, resetState: true })

  let ssoAttempts = 0
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    const href = String(url)
    if (href.includes('refreshJwt')) {
      ssoAttempts += 1
      return new Response('Unauthorized', { status: 401 })
    }
    return new Response(EMPTY_FAT_BLK)
  })

  await assert.rejects(
    readCharService('cln_ww_global_status_short'),
    (error: unknown) => error instanceof CharServiceUnavailableError && error.code === 'CHAR_AUTH_EXPIRED',
  )
  assert.equal(ssoAttempts, 1)

  // Second call stays in backoff without hitting SSO again.
  await assert.rejects(
    readCharService('cln_ww_global_status_short'),
    (error: unknown) => error instanceof CharServiceUnavailableError && error.code === 'CHAR_AUTH_BACKOFF',
  )
  assert.equal(ssoAttempts, 1)

  // Simulate operator writing a fresh login session file.
  const freshJwt = makeJwt(nowSec + 7200)
  await writeFile(file, JSON.stringify({ version: 1, userId: SERVICE_UID, jwt: freshJwt }), { mode: 0o600 })
  const future = new Date(Date.now() + 5_000)
  await utimes(file, future, future)

  const recovered = await readCharService('cln_ww_global_status_short')
  assert.equal(recovered.format, 'FAT BLK')
  assert.equal(charServiceStatus().authBackoffUntil, null)
})

test('remote RPC delegate routes service reads and status', async () => {
  const calls: Array<{ action: string; target: string | undefined }> = []
  setCharReadService({
    async charRead(action, target) {
      calls.push({ action, target })
      return { status: 200, bytes: 2, format: 'JSON', data: { ok: true } }
    },
    charStatus() {
      return {
        enabled: true,
        configured: true,
        ready: true,
        expiresAt: '2030-01-01T00:00:00.000Z',
        lastRefreshAt: null,
        lastError: null,
        authBackoffUntil: null,
      }
    },
  })

  assert.equal(isCharServiceConfigured(), true)
  const response = await readCharService('resolve_nicks', 'Phly')
  assert.deepEqual(response.data, { ok: true })
  assert.deepEqual(calls, [{ action: 'resolve_nicks', target: 'Phly' }])
  assert.equal(charServiceStatus().expiresAt, '2030-01-01T00:00:00.000Z')

  // When parser RPC delegate is still starting up (charStatus returns null), ready stays false.
  setCharReadService({
    async charRead() {
      throw new Error('should not be called while parser is starting')
    },
    charStatus: () => null,
  })
  assert.equal(isCharServiceReady(), false)
  assert.equal(isCharServiceConfigured(), false)
})

test('readCharService automatically re-authenticates via browser recovery when refreshJwt rejects', async (t) => {
  const nowSec = Math.floor(Date.now() / 1000)
  const { file, jwt: revokedJwt } = await createSessionFile(t, nowSec + 3600)
  const freshJwt = makeJwt(nowSec + 30 * 86_400)
  configureCharServiceForTests({ enabled: true, sessionFile: file, resetState: true })

  let recoveryCalls = 0
  let capturedExpectedUid: string | null | undefined
  setCharSessionRecovery(async ({ expectedUserId }) => {
    recoveryCalls += 1
    capturedExpectedUid = expectedUserId
    return {
      outcome: 'recovered',
      session: { userId: SERVICE_UID, jwt: freshJwt, expiresAt: nowSec + 30 * 86_400 },
    }
  })

  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url)
    if (href.includes('refreshJwt')) {
      return new Response('Unauthorized', { status: 401 })
    }
    resetWtTransportState()
    const token = new Headers(init?.headers).get('token')
    if (token === revokedJwt) return new Response('!ERROR: TOKEN_EXPIRED', { status: 401 })
    assert.equal(token, freshJwt)
    return new Response(EMPTY_FAT_BLK)
  })

  const response = await readCharService('cln_ww_global_status_short')
  assert.equal(response.format, 'FAT BLK')
  assert.equal(recoveryCalls, 1)
  assert.equal(capturedExpectedUid, SERVICE_UID)
  const status = charServiceStatus()
  assert.equal(status.ready, true)
  assert.ok(status.lastRecoveryAt !== null)
  assert.equal(status.reLoginCooldownUntil, null)
})

test('browser recovery verification prompt triggers long cooldown without spamming', async (t) => {
  const nowSec = Math.floor(Date.now() / 1000)
  const { file } = await createSessionFile(t, nowSec - 60)
  configureCharServiceForTests({ enabled: true, sessionFile: file, resetState: true })

  let recoveryCalls = 0
  setCharSessionRecovery(async () => {
    recoveryCalls += 1
    return { outcome: 'needs-verification', reason: 'Gaijin sign-in requested verification or CAPTCHA (VNC)' }
  })

  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    if (String(url).includes('refreshJwt')) return new Response('Unauthorized', { status: 401 })
    return new Response(EMPTY_FAT_BLK)
  })

  await assert.rejects(
    readCharService('cln_ww_global_status_short'),
    (error: unknown) => error instanceof CharServiceUnavailableError
      && error.code === 'CHAR_AUTH_EXPIRED'
      && error.message.includes('VNC'),
  )
  assert.equal(recoveryCalls, 1)
  const status = charServiceStatus()
  assert.ok(status.reLoginCooldownUntil !== null)
  assert.match(status.lastError ?? '', /VNC/)
})

test('refreshCharSessionFile proactively slides 30-day JWT forward once file age exceeds maxAgeSec', async (t) => {
  const nowSec = Math.floor(Date.now() / 1000)
  const { file, jwt: oldJwt } = await createSessionFile(t, nowSec + 29 * 86_400)
  const renewedJwt = makeJwt(nowSec + 30 * 86_400)

  // Age the file mtime by 25 hours.
  const past = new Date(Date.now() - 25 * 3_600 * 1_000)
  await utimes(file, past, past)

  let refreshHits = 0
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(url), 'https://login.gaijin.net/api/permissions/refreshJwt')
    assert.equal(init?.body, JSON.stringify({ jwt: oldJwt }))
    refreshHits += 1
    return Response.json({ status: 'OK', jwt: renewedJwt })
  })

  const first = await refreshCharSessionFile(file, { proactiveWindowSec: 7 * 86_400, maxAgeSec: 24 * 3_600 })
  assert.equal(first?.jwt, renewedJwt)
  assert.equal(refreshHits, 1)

  // Immediately calling again does not hit refreshJwt because file mtime is fresh now.
  const second = await refreshCharSessionFile(file, { proactiveWindowSec: 7 * 86_400, maxAgeSec: 24 * 3_600 })
  assert.equal(second?.jwt, renewedJwt)
  assert.equal(refreshHits, 1)
})
