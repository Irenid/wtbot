import assert from 'node:assert/strict'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { configureReplayFetchAdmission, replayFetchAdmissionSnapshot, replayPartExists } from './replay-cache.js'
import {
  configureReplayDownloadTunnels,
  replayDownloadRouteCandidates,
  startReplayDownloadRoute,
  watchReplayDownloadTunnels,
} from './replay-download-tunnels.js'
import { fetchReplayParts } from './replay-events.js'

test('replay probes use healthy routes and pace every redirect and fallback', async (t) => {
  const host = 'cdn.warthunder.com'
  configureReplayDownloadTunnels([`${host}=127.0.0.1:18443`, `${host}=127.0.0.1:18444`])
  t.after(() => configureReplayDownloadTunnels([]))
  const requests: { url: string; dispatcher: RequestInit['dispatcher'] }[] = []
  let failingDispatcher: RequestInit['dispatcher']
  let redirectUrl = ''
  let redirectTarget = ''
  const redirected = 'https://mirror.warthunder.com/0000.wrpl'
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, dispatcher: init.dispatcher })
    if (failingDispatcher && init.dispatcher === failingDispatcher) throw new TypeError('fetch failed')
    if (url === redirectUrl) return new Response(null, { status: 302, headers: { location: redirectTarget } })
    return new Response(Buffer.from([0xe5, 0xac, 0x00, 0x10]))
  })

  const paths = Array.from({ length: 12 }, (_, i) => `https://${host}/${i.toString(16).padStart(16, '0')}`)
  const before = replayFetchAdmissionSnapshot().requestsStarted
  assert.ok((await Promise.all(paths.map((path) => replayPartExists(`${path}/0000.wrpl`)))).every(Boolean))
  const routes = new Set(requests.map((request) => request.dispatcher))
  assert.equal(routes.size, 3)
  assert.ok(routes.has(undefined))
  const firstTunnel = requests.find((request) => request.dispatcher)!
  const base = firstTunnel.url.slice(0, -'0000.wrpl'.length)

  redirectUrl = `${base}0000.wrpl`
  redirectTarget = redirected
  assert.equal(await replayPartExists(redirectUrl), true)
  assert.equal(requests.at(-2)?.dispatcher, firstTunnel.dispatcher)
  assert.deepEqual(requests.at(-1), { url: redirected, dispatcher: undefined })

  redirectUrl = `${base.replace(host, 'listing.warthunder.com')}0000.wrpl`
  redirectTarget = `${base}0000.wrpl`
  assert.equal(await replayPartExists(redirectUrl), true)
  assert.deepEqual(requests.at(-2), { url: redirectUrl, dispatcher: undefined })
  assert.deepEqual(requests.at(-1), { url: redirectTarget, dispatcher: firstTunnel.dispatcher })

  redirectUrl = ''
  const failUrl = `${base}0000.wrpl`
  failingDispatcher = firstTunnel.dispatcher
  const failRequestStart = requests.length
  assert.equal(await replayPartExists(failUrl), true)
  const [failed, fallback] = requests.slice(failRequestStart)
  assert.deepEqual(failed, { url: failUrl, dispatcher: failingDispatcher })
  assert.equal(fallback?.url, failUrl)
  assert.notEqual(fallback?.dispatcher, failingDispatcher)
  assert.equal(await replayPartExists(failUrl), true)
  assert.notEqual(requests.at(-1)?.dispatcher, failingDispatcher)

  const snapshot = replayFetchAdmissionSnapshot()
  assert.equal(snapshot.requestsStarted - before, requests.length)
  assert.equal(snapshot.tunnelRequestsStarted.length, 2)
  assert.ok(snapshot.tunnelRequestsStarted.every((count) => count > 0))
  assert.equal(snapshot.routeTransportFailures.reduce((sum, count) => sum + count, 0), 1)
})

test('a failed direct route sends traffic through a healthy tunnel until one recovery probe succeeds', (t) => {
  const host = 'cdn.warthunder.com'
  const url = `https://${host}/0000.wrpl`
  configureReplayDownloadTunnels([`${host}=127.0.0.1:18443`])
  t.after(() => configureReplayDownloadTunnels([]))

  const pick = (key: string, now: number) => replayDownloadRouteCandidates(url, key, 0, new Set(), now)[0]
  const key = Array.from({ length: 20 }, (_, i) => `session-${i}`).find((key) => !pick(key, 0)?.dispatcher)!
  const direct = pick(key, 0)!
  const first = startReplayDownloadRoute(direct, 0)
  const overlapping = startReplayDownloadRoute(direct, 0)
  first('failed', 1)
  overlapping('connected', 2)
  const tunnel = pick(key, 2)
  assert.ok(tunnel?.dispatcher)
  assert.equal(replayDownloadRouteCandidates(url, key, 0, new Set([direct]), 2)[0], tunnel)
  assert.equal(pick(key, 30_001), direct)
  const probe = startReplayDownloadRoute(direct, 30_001)
  assert.equal(pick(key, 30_001), tunnel)
  probe('failed', 30_002)
  assert.equal(pick(key, 90_001), tunnel)
  assert.equal(pick(key, 90_002), direct)
  startReplayDownloadRoute(direct, 90_002)('connected', 90_003)
  assert.equal(pick(key, 90_003), direct)
  assert.deepEqual(replayFetchAdmissionSnapshot().routeTransportFailures, [2, 0])
})

test('a per-IP 429 moves the part to another route and leaves the shared queue open', async (t) => {
  const host = 'cdn.warthunder.com'
  const session = '0123456789abcdef'
  const urls = Array.from({ length: 3 }, (_, part) => `https://${host}/${session}/000${part}.wrpl`)
  configureReplayDownloadTunnels([`${host}=127.0.0.1:18443`, `${host}=127.0.0.1:18444`])
  configureReplayFetchAdmission(true, true)
  t.after(() => {
    configureReplayFetchAdmission(false)
    configureReplayDownloadTunnels([])
  })
  const snapshot = replayFetchAdmissionSnapshot()
  assert.equal(snapshot.currentIntervalMs, 500)
  assert.equal(snapshot.minIntervalMs, 0)
  const directPart = urls.findIndex((url, part) => !replayDownloadRouteCandidates(url, session, part, new Set())[0]?.dispatcher)
  assert.ok(directPart >= 0)
  const [first] = urls.splice(directPart, 1)
  const dispatchers: RequestInit['dispatcher'][] = []
  const requestedUrls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    dispatchers.push(init.dispatcher)
    requestedUrls.push(url)
    if (dispatchers.length === 1) return new Response(null, { status: 429, headers: { 'retry-after': '10' } })
    return new Response(Buffer.from([0xe5, 0xac, 0x00, 0x10]))
  })

  assert.equal(await replayPartExists(first!, { retryRateLimited: false }), true)
  const controller = new AbortController()
  const directOnly = first!.replace(host, 'listing.warthunder.com')
  const held = assert.rejects(
    replayPartExists(directOnly, { priority: 'live', signal: controller.signal }),
    { name: 'AbortError' },
  )
  try {
    assert.deepEqual(await Promise.all(urls.map((url) => replayPartExists(url))), [true, true])
    assert.ok(!requestedUrls.includes(directOnly))
  } finally {
    controller.abort()
    await held
  }
  assert.equal(requestedUrls.filter((url) => url === first).length, 2)
  assert.equal(dispatchers[0], undefined)
  assert.ok(dispatchers.slice(1).every(Boolean))
  const after = replayFetchAdmissionSnapshot()
  assert.equal(after.cooldownRemainingMs, 0)
  assert.equal(after.currentIntervalMs, snapshot.currentIntervalMs)
  assert.equal(after.rateLimitEvents - snapshot.rateLimitEvents, 1)
  assert.equal(after.routeRateLimits.reduce((a, b) => a + b, 0) - snapshot.routeRateLimits.reduce((a, b) => a + b, 0), 1)
})

test('503 Retry-After still holds every route in per-IP mode', async (t) => {
  const host = 'cdn.warthunder.com'
  const url = `https://${host}/0123456789abcdef/0000.wrpl`
  configureReplayDownloadTunnels([`${host}=127.0.0.1:18443`])
  configureReplayFetchAdmission(true, true)
  t.after(() => {
    configureReplayFetchAdmission(false)
    configureReplayDownloadTunnels([])
  })
  const requestTimes: number[] = []
  t.mock.method(globalThis, 'fetch', async () => {
    requestTimes.push(performance.now())
    if (requestTimes.length === 1) return new Response(null, { status: 503, headers: { 'retry-after': '0.7' } })
    return new Response(Buffer.from([0xe5, 0xac, 0x00, 0x10]))
  })
  await assert.rejects(replayPartExists(url), { status: 503 })
  assert.ok(replayFetchAdmissionSnapshot().cooldownRemainingMs > 0)
  assert.equal(await replayPartExists(url.replace('0000', '0001')), true)
  assert.ok(requestTimes[1]! - requestTimes[0]! >= 700)
})

test('three routes download parts in parallel and only the interrupted part moves to another route', async (t) => {
  const host = 'cdn.warthunder.com'
  const session = '0123456789abcdef'
  const urls = Array.from({ length: 3 }, (_, part) => `https://${host}/${session}/000${part}.wrpl`)
  const fixtures = urls.map((_, part) => {
    const bytes = Buffer.alloc(1234)
    bytes.set([0xe5, 0xac, 0x00, 0x10])
    bytes.writeBigUInt64LE(BigInt(`0x${session}`), 732)
    bytes.writeUInt8(part, 740)
    return bytes
  })
  configureReplayDownloadTunnels([`${host}=127.0.0.1:18443`, `${host}=127.0.0.1:18444`])
  t.after(() => configureReplayDownloadTunnels([]))

  const requests: { part: number; dispatcher: RequestInit['dispatcher'] }[] = []
  const wave = Promise.withResolvers<void>()
  const firstWave = Promise.race([
    wave.promise,
    delay(5_000, undefined, { ref: false }).then(() => assert.fail('routes did not start in parallel')),
  ])
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const part = urls.indexOf(url)
    assert.ok(part >= 0)
    requests.push({ part, dispatcher: init.dispatcher })
    const firstAttempt = requests.length <= 3
    if (requests.length === 3) wave.resolve()
    if (firstAttempt) await firstWave
    if (part === 1 && firstAttempt) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(fixtures[part]!.subarray(0, 100)) },
        pull(controller) { controller.error(new TypeError('terminated')) },
      })
      return new Response(body, { headers: { 'content-length': '1234' } })
    }
    return new Response(fixtures[part])
  })
  const before = replayFetchAdmissionSnapshot().routeFallbacks
  const downloaded = await fetchReplayParts(urls, undefined, { cacheDirectory: null, processByteBudget: null })
  assert.deepEqual(downloaded, fixtures)
  assert.equal(new Set(requests.slice(0, 3).map((request) => request.dispatcher)).size, 3)
  assert.deepEqual(requests.map((request) => request.part), [0, 1, 2, 1])
  assert.notEqual(requests[3]?.dispatcher, requests[1]?.dispatcher)
  assert.equal(replayFetchAdmissionSnapshot().routeTransportFailures.reduce((a, b) => a + b, 0), 1)
  assert.equal(replayFetchAdmissionSnapshot().routeFallbacks - before, 1)
})

test('parallel archive downloads share one verified redirect and still overlap part transfers', async (t) => {
  const source = 'https://listing.warthunder.com'
  const mirror = 'https://cdn.warthunder.com'
  const session = '0123456789abcdef'
  const parts = Array.from({ length: 4 }, (_, index) => `/${session}/000${index}.wrpl`)
  const fixtures = parts.map((_, index) => archivePart(session, index))
  const listingRequests: string[] = []
  const mirrorsStarted = Promise.withResolvers<void>()
  let active = 0
  let peakActive = 0
  t.mock.method(globalThis, 'fetch', async (raw: string, init: RequestInit) => {
    const url = new URL(raw)
    const index = parts.indexOf(url.pathname)
    assert.ok(index >= 0)
    if (url.origin === source) {
      listingRequests.push(url.pathname)
      return new Response(null, { status: 302, headers: { location: mirror + url.pathname } })
    }
    active += 1
    peakActive = Math.max(peakActive, active)
    if (active === 3) mirrorsStarted.resolve()
    try {
      await Promise.race([
        mirrorsStarted.promise,
        delay(5_000, undefined, { signal: init.signal ?? undefined, ref: false })
          .then(() => assert.fail('part transfers did not overlap')),
      ])
    } finally {
      active -= 1
    }
    return new Response(fixtures[index])
  })

  const result = await fetchReplayParts(parts.map((pathname) => source + pathname), undefined, {
    cacheDirectory: null, processByteBudget: null, concurrency: 3, reusePartRedirect: true,
  })
  assert.deepEqual(result, fixtures)
  assert.deepEqual(listingRequests, [parts[0]])
  assert.equal(peakActive, 3)
})

test('a slow listing reply stops holding up other parts before it returns a redirect', async (t) => {
  const source = 'https://listing.warthunder.com'
  const mirror = 'https://cdn.warthunder.com'
  const session = '0123456789abcdef'
  const parts = [`/${session}/0000.wrpl`, `/${session}/0001.wrpl`]
  const fixtures = parts.map((_, index) => archivePart(session, index))
  const secondListingRequest = Promise.withResolvers<void>()
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (raw: string, init: RequestInit) => {
    requests.push(raw)
    const url = new URL(raw)
    const index = parts.indexOf(url.pathname)
    assert.ok(index >= 0)
    if (url.origin === source) {
      if (index === 1) secondListingRequest.resolve()
      else {
        await Promise.race([
          secondListingRequest.promise,
          delay(5_000, undefined, { signal: init.signal ?? undefined, ref: false })
            .then(() => assert.fail('redirect lookup held a sibling')),
        ])
      }
      return new Response(null, { status: 302, headers: { location: mirror + url.pathname } })
    }
    return new Response(fixtures[index])
  })

  const result = await fetchReplayParts(parts.map((pathname) => source + pathname), undefined, {
    cacheDirectory: null, processByteBudget: null, concurrency: 2, reusePartRedirect: true,
  })
  assert.deepEqual(result, fixtures)
  assert.deepEqual(requests.slice(0, 2), [source + parts[0], source + parts[1]])
})

test('a part can fall back from a provisional redirect while the first part is downloading', async (t) => {
  const source = 'https://listing.warthunder.com'
  const mirror = 'https://cdn.warthunder.com'
  const replacement = 'https://mirror.warthunder.com'
  const session = '0123456789abcdef'
  const parts = [`/${session}/0000.wrpl`, `/${session}/0001.wrpl`]
  const fixtures = parts.map((_, index) => archivePart(session, index))
  const fallbackStarted = Promise.withResolvers<void>()
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (raw: string, init: RequestInit) => {
    requests.push(raw)
    const url = new URL(raw)
    const index = parts.indexOf(url.pathname)
    assert.ok(index >= 0)
    if (url.origin === source) {
      const target = index === 0 ? mirror : replacement
      return new Response(null, { status: 302, headers: { location: target + url.pathname } })
    }
    if (url.origin === replacement) fallbackStarted.resolve()
    else if (index === 1) return new Response(null, { status: 404 })
    else {
      await Promise.race([
        fallbackStarted.promise,
        delay(5_000, undefined, { signal: init.signal ?? undefined, ref: false })
          .then(() => assert.fail('the failed part did not retry its listing')),
      ])
    }
    return new Response(fixtures[index])
  })

  const result = await fetchReplayParts(parts.map((pathname) => source + pathname), undefined, {
    cacheDirectory: null, processByteBudget: null, concurrency: 2, reusePartRedirect: true,
  })
  assert.deepEqual(result, fixtures)
  assert.deepEqual(requests.filter((url) => url.endsWith(parts[1]!)), [
    mirror + parts[1], source + parts[1], replacement + parts[1],
  ])
})

test('archived parts reuse a validated redirect and check the original URL for missing or invalid bodies', async (t) => {
  const source = 'https://listing.warthunder.com'
  const mirror = 'https://cdn.warthunder.com'
  const replacement = 'https://mirror.warthunder.com'
  const session = '0123456789abcdef'
  const parts = Array.from({ length: 4 }, (_, index) => `/${session}/000${index}.wrpl`)
  const requests: string[] = []
  const fixtures = parts.map((_, index) => archivePart(session, index))
  let staleResponse: Response
  t.mock.method(globalThis, 'fetch', async (raw: string) => {
    requests.push(raw)
    const url = new URL(raw)
    const index = parts.indexOf(url.pathname)
    assert.ok(index >= 0)
    if (url.origin === source) {
      return new Response(null, { status: 302, headers: { location: `${index >= 2 ? replacement : mirror}${url.pathname}` } })
    }
    if (index === 2 && url.origin === mirror) return staleResponse
    return new Response(fixtures[index])
  })
  const snapshot = replayFetchAdmissionSnapshot()
  for (const stale of [
    new Response(null, { status: 404 }),
    new Response(new Uint8Array(128), { headers: { 'content-length': '1234' } }),
  ]) {
    staleResponse = stale
    requests.length = 0
    const result = await fetchReplayParts(parts.map((pathname) => source + pathname), undefined, {
      cacheDirectory: null, processByteBudget: null, concurrency: 1, reusePartRedirect: true,
    })
    assert.deepEqual(result, fixtures)
    assert.deepEqual(requests, [
      source + parts[0], mirror + parts[0],
      mirror + parts[1],
      mirror + parts[2], source + parts[2], replacement + parts[2],
      source + parts[3], replacement + parts[3],
    ])
  }
  assert.equal(replayFetchAdmissionSnapshot().redirectHintsUsed - snapshot.redirectHintsUsed, 4)
  assert.equal(replayFetchAdmissionSnapshot().redirectHintFallbacks - snapshot.redirectHintFallbacks, 2)
})

function archivePart(session: string, index: number): Buffer {
  const buffer = Buffer.alloc(1234)
  buffer.set([0xe5, 0xac, 0x00, 0x10])
  buffer.writeBigUInt64LE(BigInt(`0x${session}`), 732)
  buffer.writeUInt8(index, 740)
  return buffer
}

test('route file reload keeps live connections and falls back to the last valid list', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'wtbot-replay-routes-'))
  const file = join(dir, 'routes.conf')
  const host = 'cdn.warthunder.com'
  const url = `https://${host}/0000.wrpl`
  const first = `${host}=127.0.0.1:18443`
  const second = `${host}=127.0.0.1:18444`
  await writeFile(file, `# CDN routes\n${first}\n`)
  const warning = t.mock.method(console, 'warn', () => undefined)
  const stop = watchReplayDownloadTunnels(file)
  t.after(async () => {
    stop()
    configureReplayDownloadTunnels([])
    await rm(dir, { recursive: true, force: true })
  })

  const keys = Array.from({ length: 20 }, (_, i) => `session-${i}`)
  const pick = (key: string) => replayDownloadRouteCandidates(url, key, 0, new Set())[0]
  const live = keys.map(pick).find((route) => route?.dispatcher)!
  assert.ok(live)
  live.requestsStarted = 4

  await writeFile(`${file}.new`, `${first}\n${second}\n`)
  await rename(`${file}.new`, file)
  await waitFor(() => replayFetchAdmissionSnapshot().tunnelRequestsStarted.length === 2)
  assert.deepEqual(replayFetchAdmissionSnapshot().tunnelRequestsStarted, [4, 0])
  assert.ok(keys.some((key) => pick(key) === live))

  await writeFile(file, `${first}\ninvalid\n`)
  await waitFor(() => warning.mock.callCount() > 0)
  assert.deepEqual(replayFetchAdmissionSnapshot().tunnelRequestsStarted, [4, 0])

  await writeFile(file, '# Direct only\n')
  await waitFor(() => replayFetchAdmissionSnapshot().tunnelRequestsStarted.length === 0)
  assert.ok(keys.every((key) => pick(key) === undefined))

  async function waitFor(check: () => boolean) {
    const deadline = performance.now() + 5_000
    while (!check()) {
      assert.ok(performance.now() < deadline, 'route file reload timed out')
      await delay(25)
    }
  }
})
