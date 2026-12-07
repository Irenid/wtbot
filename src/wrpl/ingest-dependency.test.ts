import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { closeDb, getBattleIngestState, hasBattle, initDb, saveItems } from '../db/index.js'
import { closeWorkerPool } from '../workers/pool.js'
import { getIngestTelemetrySnapshot, startIngestWorker, stopIngestWorker, wakeIngestWorker } from './ingest.js'
import { findArchivedReplayParts, invalidateReplayPart } from './replay-cache.js'
import { parseWrplHeader } from './replay.js'

test('an ECS outage keeps the replay queued and a failed tail probe does not block its cached final result', async (t) => {
  const fixture = 'benchmarks/fixtures/replays/2b315cb70032e95f'
  const names = (await readdir(fixture)).filter(name => name.endsWith('.wrpl')).sort()
  const parts = new Map(await Promise.all(names.map(async name => [name, await readFile(path.join(fixture, name))] as const)))
  const { sessionId, sessionIdHex } = parseWrplHeader(parts.get('0000.wrpl')!)
  const hashes = await readFile('data/ecshashes.json')
  const root = await mkdtemp(path.join(tmpdir(), 'wtbot-ecs-dependency-'))
  const previous = process.cwd()
  const dbPath = path.join(root, 'test.db')
  const url = 'https://cdn.auditbot.com/server-replay/'
  const realNow = Date.now.bind(Date)
  let offset = 0
  let available = false
  let missingTailStatus = 503
  let dictionaryRequests = 0
  let fullDownloads = 0
  let rateLimitFirstPart = false
  let rateLimitRequests = 0
  const probes: string[] = []
  try {
    process.chdir(root)
    const archivedDirectory = 'data/replays/0000000000000001'
    const expiredDirectory = 'data/replays/0000000000000002'
    const old = new Date(realNow() - 8 * 24 * 60 * 60_000)
    await mkdir(archivedDirectory, { recursive: true })
    await writeFile(path.join(archivedDirectory, 'archive.json'), '{"partCount":1}\n')
    await utimes(archivedDirectory, old, old)
    await mkdir(expiredDirectory)
    await utimes(expiredDirectory, old, old)
    t.mock.method(Date, 'now', () => realNow() + offset)
    t.mock.method(globalThis, 'fetch', async (input: string, options?: RequestInit) => {
      if (input.endsWith('ecshashes.json')) {
        dictionaryRequests++
        return available ? new Response(hashes) : new Response('', { status: 503 })
      }
      assert.ok(input.startsWith(url))
      const name = input.slice(url.length)
      const probe = new Headers(options?.headers).has('range')
      if (probe) probes.push(name)
      const bytes = parts.get(name)
      if (!bytes) return new Response('', { status: available ? missingTailStatus : 404 })
      if (rateLimitFirstPart && !probe && name === '0000.wrpl') {
        rateLimitRequests++
        return new Response(null, { status: 429, headers: { 'retry-after': '0.25' } })
      }
      if (!probe) fullDownloads++
      return new Response(bytes, { headers: { 'Content-Length': String(bytes.byteLength) } })
    })
    initDb(dbPath, { allowCreate: true })
    const now = Math.floor(realNow() / 1_000)
    const publishListing = (partsCount: number) => saveItems('wt-replays', [{
      externalId: sessionId, title: 'Test replay',
      data: { url, partsCount, startTime: now - 400, endTime: now - 200 },
    }])
    publishListing(parts.size - 1)
    startIngestWorker(1, dbPath)
    let completedRuns = 0
    const state = async (status: 'ok' | 'download_error') => {
      // The download and the parse run asynchronously, including a worker startup on recovery.
      for (let i = 0; i < 150; i++) {
        const current = getBattleIngestState(sessionId)
        if (current?.status === status) {
          if (status === 'download_error') return current
          // Wait for ingest to finish after the row becomes visible.
          const completed = getIngestTelemetrySnapshot().outcomes.ok
          if (completed > completedRuns) {
            completedRuns = completed
            return current
          }
        }
        await wait(50)
      }
      assert.fail(`Timed out waiting for ${status}`)
    }
    assert.equal((await state('download_error')).attempts, 0)
    assert.equal(fullDownloads, parts.size)
    assert.equal(await findArchivedReplayParts(sessionId), null)
    assert.ok((await stat(archivedDirectory)).isDirectory())
    await assert.rejects(stat(expiredDirectory), { code: 'ENOENT' })
    available = true
    offset = 120_000
    wakeIngestWorker()
    assert.equal((await state('ok')).attempts, 1)
    assert.ok(hasBattle(sessionId))
    assert.equal(fullDownloads, parts.size)
    assert.equal(dictionaryRequests, 2)
    const archivedParts = await findArchivedReplayParts(sessionId)
    assert.deepEqual(archivedParts, names.map(name => path.join(root, 'data', 'replays', sessionIdHex, name)))
    for (const [index, file] of archivedParts!.entries()) {
      assert.deepEqual(await readFile(file), parts.get(names[index]!))
    }

    offset = 3_600_000
    missingTailStatus = 404
    const retryArchive = (partsCount: number, status: 'ok' | 'download_error' = 'ok') => {
      publishListing(partsCount)
      const database = new DatabaseSync(dbPath)
      try {
        database.exec('PRAGMA busy_timeout = 5000')
        database.prepare('DELETE FROM battle_ingest WHERE session_id = ?').run(sessionId)
      } finally {
        database.close()
      }
      probes.length = 0
      fullDownloads = 0
      wakeIngestWorker()
      return state(status)
    }

    await t.test('an archived replay with a verified final part skips the tail probe', async () => {
      await retryArchive(parts.size - 1)
      assert.deepEqual(probes, [])
      assert.equal(fullDownloads, 0)
    })

    await t.test('an incomplete archive listing finds the tail and reuses downloaded parts', async () => {
      await retryArchive(0)
      assert.deepEqual(probes, [...names.slice(1), `${String(parts.size).padStart(4, '0')}.wrpl`])
      assert.equal(fullDownloads, 0)
    })

    await t.test('a throttled replay waits outside the download window until its durable retry is due', async () => {
      offset = 0
      await invalidateReplayPart(sessionIdHex, 0)
      assert.equal(await findArchivedReplayParts(sessionId), null)
      rateLimitFirstPart = true
      assert.equal((await retryArchive(parts.size - 1, 'download_error')).attempts, 0)
      assert.ok(hasBattle(sessionId))
      await wait(350)
      assert.equal(rateLimitRequests, 1)
      rateLimitFirstPart = false
      offset = 120_000
      wakeIngestWorker()
      assert.equal((await state('ok')).attempts, 1)
      assert.deepEqual(await findArchivedReplayParts(sessionId), archivedParts)
    })
  } finally {
    await stopIngestWorker()
    await closeWorkerPool()
    closeDb()
    process.chdir(previous)
    await rm(root, { recursive: true, force: true })
  }
})
