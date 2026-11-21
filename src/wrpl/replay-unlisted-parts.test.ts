import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { planReplayPartDownloads, replayPartUrlAt, withUnlistedReplayParts } from './replay.js'
import { fetchReplayPart, invalidateReplayPart, ReplayPartRequestError } from './replay-cache.js'
import { configureReplayUrlPolicy } from './replay-url-policy.js'

// Локальный HTTP-сервер теста: http и 127.0.0.1 разрешены только явной инъекцией.
configureReplayUrlPolicy({ allowInsecureForTests: true })

async function withCdn(
  handler: (url: string, headers: IncomingHttpHeaders) => number | null,
  run: (base: string, requests: { url: string; range: string | undefined }[]) => Promise<void>,
): Promise<void> {
  const requests: { url: string; range: string | undefined }[] = []
  const server = createServer((request, response) => {
    const url = request.url ?? ''
    requests.push({ url, range: request.headers.range })
    const status = handler(url, request.headers)
    if (status === null) {
      request.socket.destroy()
      return
    }
    response.writeHead(status, { 'content-type': 'application/octet-stream' })
    response.end(status < 300 ? Buffer.from([0xe5]) : undefined)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    await run(`http://127.0.0.1:${address.port}`, requests)
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
  }
}

test('replayPartUrlAt строит ссылку на часть по образцу и отклоняет чужой шаблон', () => {
  assert.equal(
    replayPartUrlAt('https://cdn.example.net/0a1b2c3d4e5f/0003.wrpl', 12),
    'https://cdn.example.net/0a1b2c3d4e5f/0012.wrpl',
  )
  assert.equal(
    replayPartUrlAt('https://cdn.example.net/0a1b2c3d4e5f/0000.wrpl?sig=1', 1),
    'https://cdn.example.net/0a1b2c3d4e5f/0001.wrpl?sig=1',
  )
  assert.equal(replayPartUrlAt('https://cdn.example.net/0a1b2c3d4e5f/replay.bin', 1), null)
  assert.equal(replayPartUrlAt('не URL', 1), null)
  assert.equal(replayPartUrlAt('https://cdn.example.net/0a/0000.wrpl', 256), null)
  assert.equal(replayPartUrlAt('https://cdn.example.net/0a/0000.wrpl', -1), null)
})

test('withUnlistedReplayParts дописывает части после устаревшего partsCount', async () => {
  // На CDN шесть частей, а запись сайта знает только три.
  await withCdn((url) => (/\/000[0-5]\.wrpl$/.test(url) ? 206 : 404), async (base, requests) => {
    const listed = [0, 1, 2].map((index) => `${base}/0a1b2c3d4e5f/000${index}.wrpl`)
    const urls = await withUnlistedReplayParts(listed)
    assert.deepEqual(urls, [0, 1, 2, 3, 4, 5].map((index) => `${base}/0a1b2c3d4e5f/000${index}.wrpl`))
    // Проверяются только части после известных, по одному байту, до первой отсутствующей.
    assert.deepEqual(requests.map((request) => request.url), [3, 4, 5, 6].map((index) => `/0a1b2c3d4e5f/000${index}.wrpl`))
    assert.ok(requests.every((request) => request.range === 'bytes=0-0'))
  })
})

test('withUnlistedReplayParts без новых частей оставляет список, а сбой проверки пробрасывает', async () => {
  await withCdn(() => 404, async (base, requests) => {
    const listed = [`${base}/0a1b2c3d4e5f/0000.wrpl`]
    assert.deepEqual(await withUnlistedReplayParts(listed), listed)
    assert.equal(requests.length, 1)
  })
  // Без ответа CDN неизвестно, полон ли список: старый бой иначе сразу стал бы expired.
  await withCdn(() => 503, async (base) => {
    const url = `${base}/0a1b2c3d4e5f/0000.wrpl`
    await assert.rejects(withUnlistedReplayParts([url]), (error: unknown) => (
      error instanceof ReplayPartRequestError && error.status === 503 && error.message.includes('HTTP 503 probing')
    ))
    await assert.rejects(fetchReplayPart(url, { cacheDirectory: null }), (error: unknown) => (
      error instanceof ReplayPartRequestError && error.status === 503
    ))
  })
  assert.deepEqual(await withUnlistedReplayParts([]), [])
})

test('CDN connection failures are distinguishable from permanent download errors', async () => {
  await withCdn(() => null, async (base) => {
    const url = `${base}/0a1b2c3d4e5f/0000.wrpl`
    const isTransportFailure = (error: unknown): boolean => (
      error instanceof ReplayPartRequestError && error.status === null
    )
    await assert.rejects(withUnlistedReplayParts([url]), isTransportFailure)
    await assert.rejects(fetchReplayPart(url, { cacheDirectory: null }), isTransportFailure)
  })
})

test('withUnlistedReplayParts повторяет проверку после 429', async () => {
  let limited = false
  await withCdn((url) => {
    if (url.endsWith('/0001.wrpl') && !limited) {
      limited = true
      return 429
    }
    return url.endsWith('/0001.wrpl') ? 206 : 404
  }, async (base, requests) => {
    const urls = await withUnlistedReplayParts([`${base}/0a1b2c3d4e5f/0000.wrpl`])
    assert.deepEqual(urls, [`${base}/0a1b2c3d4e5f/0000.wrpl`, `${base}/0a1b2c3d4e5f/0001.wrpl`])
    assert.deepEqual(requests.map((request) => request.url), [
      '/0a1b2c3d4e5f/0001.wrpl',
      '/0a1b2c3d4e5f/0001.wrpl',
      '/0a1b2c3d4e5f/0002.wrpl',
    ])
  })
})

test('withUnlistedReplayParts пробрасывает отмену', async () => {
  await withCdn(() => 206, async (base) => {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      withUnlistedReplayParts([`${base}/0a1b2c3d4e5f/0000.wrpl`], { signal: controller.signal }),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    )
  })
})

test('a sparse listing builds a complete numbered plan without duplicate requests', async () => {
  await withCdn(() => 404, async (base, requests) => {
    const url = (part: number) => `${base}/0a1b2c3d4e5f/000${part}.wrpl`
    const planned = await withUnlistedReplayParts([url(2), url(0), url(2)])
    assert.deepEqual(planned, [url(0), url(1), url(2)])
    assert.deepEqual(requests.map((request) => request.url), ['/0a1b2c3d4e5f/0003.wrpl'])
  })
})

test('partial, HTML and wrong-identity responses retry as download failures before cache publication', async (t) => {
  const session = '0123456789abcdef'
  const part = Buffer.alloc(2_048)
  part.set([0xe5, 0xac, 0x00, 0x10])
  part.writeBigUInt64LE(BigInt(`0x${session}`), 732)
  part[740] = 1
  const wrongPart = Buffer.from(part)
  wrongPart[740] = 2
  const wrongSession = Buffer.from(part)
  wrongSession.writeBigUInt64LE(1n, 732)
  const responses = [
    new Response(part, { status: 206, headers: { 'content-range': 'bytes 0-2047/4096' } }),
    new Response('<html>Upstream unavailable</html>'),
    new Response(wrongPart),
    new Response(wrongSession),
    new Response(part),
  ]
  const fetch = t.mock.method(globalThis, 'fetch', async () => responses.shift()!)
  const cacheDirectory = await mkdtemp(path.join(tmpdir(), 'wtbot-replay-cache-'))
  try {
    const file = path.join(cacheDirectory, session, '0001.wrpl')
    await mkdir(path.dirname(file))
    await writeFile(file, wrongPart)
    const url = `https://cdn.example.net/${session}/0001.wrpl`
    for (let attempt = 0; attempt < 4; attempt++) {
      await assert.rejects(fetchReplayPart(url, { cacheDirectory }), (error: unknown) => (
        error instanceof ReplayPartRequestError && error.status === null
      ))
      await assert.rejects(readFile(file), { code: 'ENOENT' })
    }
    assert.deepEqual(await fetchReplayPart(url, { cacheDirectory }), part)
    assert.deepEqual(await fetchReplayPart(url, { cacheDirectory }), part)
    assert.equal(fetch.mock.callCount(), 5)
  } finally {
    await rm(cacheDirectory, { recursive: true, force: true })
  }
})

test('an HTML response stops tail discovery and a cached prefix can still be parsed', async (t) => {
  const cwd = process.cwd()
  const root = await mkdtemp(path.join(tmpdir(), 'wtbot-tail-cache-'))
  const urls = ['https://cdn.example.net/0123456789abcdef/0000.wrpl']
  let outage = false
  const fetch = t.mock.method(globalThis, 'fetch', async () => outage
    ? new Response(null, { status: 503 })
    : new Response('<html>Missing</html>', { headers: { 'content-type': 'text/html' } }),
  )
  try {
    process.chdir(root)
    const invalidProbe = (error: unknown) => error instanceof ReplayPartRequestError && error.status === null
    await assert.rejects(planReplayPartDownloads(urls), invalidProbe)
    assert.equal(fetch.mock.callCount(), 1)
    await mkdir('data/replays/0123456789abcdef', { recursive: true })
    const part = Buffer.alloc(1_234)
    part.set([0xe5, 0xac, 0x00, 0x10])
    part.writeBigUInt64LE(0x0123456789abcdefn, 732)
    await writeFile('data/replays/0123456789abcdef/0000.wrpl', part)
    const plan = await planReplayPartDownloads(urls)
    assert.deepEqual(plan.urls, urls)
    assert.ok(invalidProbe(plan.tailProbeError))
    assert.equal(fetch.mock.callCount(), 2)
    outage = true
    const duringOutage = await planReplayPartDownloads(urls)
    assert.deepEqual(duringOutage.urls, urls)
    assert.equal(duringOutage.tailProbeError?.status, 503)
  } finally {
    process.chdir(cwd)
    await rm(root, { recursive: true, force: true })
  }
})

test('a rejected part is removed from both canonical and legacy session paths', async (t) => {
  const cwd = process.cwd()
  const root = await mkdtemp(path.join(tmpdir(), 'wtbot-hex-alias-'))
  const canonical = '0123456789abcdef'
  const alias = '123456789abcdef'
  const part = Buffer.alloc(1_234)
  part.set([0xe5, 0xac, 0x00, 0x10])
  part.writeBigUInt64LE(BigInt(`0x${canonical}`), 732)
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(part, {
    headers: { 'content-length': String(part.byteLength) },
  }))
  try {
    process.chdir(root)
    await mkdir(`data/replays/${alias}`, { recursive: true })
    const legacyFile = `data/replays/${alias}/0000.wrpl`
    const canonicalFile = `data/replays/${canonical}/0000.wrpl`
    await writeFile(legacyFile, part)
    const aliasUrl = `https://cdn.example.net/${alias}/0000.wrpl`
    assert.deepEqual(await fetchReplayPart(aliasUrl), part)
    assert.equal(fetch.mock.callCount(), 0)
    await invalidateReplayPart(canonical, 0)
    await assert.rejects(readFile(legacyFile), { code: 'ENOENT' })
    assert.deepEqual(await fetchReplayPart(aliasUrl), part)
    assert.deepEqual(await readFile(canonicalFile), part)
    assert.deepEqual(await fetchReplayPart(`https://cdn.example.net/${canonical}/0000.wrpl`), part)
    assert.equal(fetch.mock.callCount(), 1)
  } finally {
    process.chdir(cwd)
    await rm(root, { recursive: true, force: true })
  }
})

test('CDN Retry-After accepts an HTTP-date', async (t) => {
  let retryAt = 0
  const requests: number[] = []
  t.mock.method(globalThis, 'fetch', async () => {
    requests.push(Date.now())
    if (requests.length === 1) {
      retryAt = Math.ceil((Date.now() + 1_100) / 1000) * 1000
      return new Response(null, { status: 429, headers: { 'retry-after': new Date(retryAt).toUTCString() } })
    }
    return new Response(null, { status: 404 })
  })
  assert.deepEqual(await withUnlistedReplayParts(['https://cdn.example.net/0123456789abcdef/0000.wrpl']), [
    'https://cdn.example.net/0123456789abcdef/0000.wrpl',
  ])
  assert.equal(requests.length, 2)
  assert.ok(requests[1]! >= retryAt, 'retry began before the upstream deadline')
})
