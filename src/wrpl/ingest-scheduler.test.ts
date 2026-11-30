import assert from 'node:assert/strict'
import { setImmediate as nextTurn } from 'node:timers/promises'
import test from 'node:test'
import {
  IngestWindow,
  PART_UPLOAD_GRACE_MS,
  ReplayPartWaitList,
  hasFinalReplayResults,
} from './ingest-scheduler.js'

const MINUTE = 60_000

test('the rolling window refills while earlier downloads and commits still hold their claims', async () => {
  const signal = AbortSignal.timeout(1_000)
  const pending = new Map(Array.from({ length: 30 }, (_, index) => {
    const item = { externalId: String(index) }
    return [item.externalId, item]
  }))
  let refills = 0
  const window = new IngestWindow({
    concurrency: () => 2,
    select: (limit, excluded) => {
      refills++
      return [...pending.values()].filter((item) => !excluded.has(item.externalId)).slice(0, limit)
    },
    isLive: () => false,
    cdnNotBefore: () => 0,
    startSpacingMs: 0,
    pollMs: 100,
  })
  signal.addEventListener('abort', () => window.wake(), { once: true })
  assert.equal((await window.take(signal))?.externalId, '0')
  assert.equal((await window.take(signal))?.externalId, '1')
  window.downloadFinished('1')

  for (let index = 2; index < 30; index++) {
    const id = String(index)
    assert.equal((await window.take(signal))?.externalId, id)
    pending.delete(id)
    window.downloadFinished(id, 'ok')
  }
  assert.ok(refills > 1)
  assert.deepEqual(window.snapshot(), { buffered: 0, downloading: 1, claimed: 2 })
  window.complete('1', 'ok')
  window.downloadFinished('0', 'ok')
})

test('changing the active window limit never preempts a running replay', async () => {
  const signal = AbortSignal.timeout(1_000)
  let concurrency = 1
  const window = new IngestWindow({
    concurrency: () => concurrency,
    select: () => [1, 2, 3].map((index) => ({ externalId: String(index) })),
    isLive: () => false,
    cdnNotBefore: () => 0,
    startSpacingMs: 0,
    pollMs: 100,
  })
  signal.addEventListener('abort', () => window.wake(), { once: true })
  assert.equal((await window.take(signal))?.externalId, '1')
  const second = window.take(signal)
  assert.equal(window.snapshot().downloading, 1)
  concurrency = 2
  window.wake()
  assert.equal((await second)?.externalId, '2')

  concurrency = 1
  window.downloadFinished('1', 'ok')
  const third = window.take(signal)
  await nextTurn()
  assert.deepEqual(window.snapshot(), { buffered: 1, downloading: 1, claimed: 1 })
  window.downloadFinished('2', 'ok')
  assert.equal((await third)?.externalId, '3')
  window.downloadFinished('3', 'ok')
})

test('the rolling window honors a CDN pause, prioritizes discoveries and leaves an archive turn', async () => {
  const signal = AbortSignal.timeout(1_000)
  let notBefore = performance.now() + 500
  const window = new IngestWindow({
    concurrency: () => 1,
    select: () => [{ externalId: 'archive' }],
    isLive: (item) => item.externalId.startsWith('live'),
    cdnNotBefore: () => notBefore,
    startSpacingMs: 0,
    pollMs: 100,
  })
  signal.addEventListener('abort', () => window.wake(), { once: true })
  const first = window.take(signal)
  window.prioritize(Array.from({ length: 9 }, (_, index) => ({ externalId: `live-${index}` })))
  await nextTurn()
  assert.equal(window.snapshot().downloading, 0)
  notBefore = 0
  window.wake()
  assert.equal((await first)?.externalId, 'live-0')
  window.downloadFinished('live-0', 'ok')
  for (let index = 1; index < 7; index++) {
    const id = `live-${index}`
    assert.equal((await window.take(signal))?.externalId, id)
    window.downloadFinished(id, 'ok')
  }
  assert.equal((await window.take(signal))?.externalId, 'archive')
  window.downloadFinished('archive', 'ok')
})

test('a deferred replay releases its slot and stays out of the window until a later refill', async () => {
  const signal = AbortSignal.timeout(1_000)
  const rows = [{ externalId: 'retry' }, { externalId: 'next' }]
  const window = new IngestWindow({
    concurrency: () => 1,
    select: (_limit, excluded) => rows.filter((item) => !excluded.has(item.externalId)),
    isLive: () => false,
    cdnNotBefore: () => 0,
    startSpacingMs: 0,
    pollMs: 40,
  })
  signal.addEventListener('abort', () => window.wake(), { once: true })
  assert.equal((await window.take(signal))?.externalId, 'retry')
  window.downloadFinished('retry', 'deferred')
  window.refresh()
  assert.equal((await window.take(signal))?.externalId, 'next')
  rows.pop()
  window.downloadFinished('next', 'ok')
  assert.equal((await window.take(signal))?.externalId, 'retry')
  window.downloadFinished('retry', 'ok')
})

test('404 части свежего боя откладывает повтор с растущей паузой, не дольше окна выкладки', () => {
  const waitList = new ReplayPartWaitList()
  const endMs = 1_000 * MINUTE
  const seenMs = endMs + 20_000
  let now = seenMs + 5_000

  assert.equal(waitList.defer('fresh', endMs, seenMs, now), 10_000)
  assert.equal(waitList.isWaiting('fresh', now), true)
  assert.equal(waitList.waitingCount(now), 1)
  now += 10_000
  assert.equal(waitList.isWaiting('fresh', now), false, 'после паузы бой снова берётся в работу')
  assert.equal(waitList.waitingCount(now), 0)
  for (const delay of [20_000, 40_000, 80_000, 160_000, 3 * MINUTE, 3 * MINUTE]) {
    assert.equal(waitList.defer('fresh', endMs, seenMs, now), delay)
    now += delay
  }

  assert.equal(waitList.defer('fresh', endMs, seenMs, endMs + PART_UPLOAD_GRACE_MS), null)
  assert.equal(waitList.isWaiting('fresh', endMs + PART_UPLOAD_GRACE_MS), false)
})

test('404 части старого боя — части ушли с CDN, ожидания нет', () => {
  const waitList = new ReplayPartWaitList()
  const now = 10_000 * MINUTE
  // Бой из бэклога: закончился три часа назад, бот увидел его только сейчас.
  assert.equal(waitList.defer('backlog', now - 180 * MINUTE, now - 1_000, now), null)
  // Конец боя неизвестен или позже показа — окно считается от первого показа.
  assert.equal(waitList.defer('no-end', null, now - 2 * PART_UPLOAD_GRACE_MS, now), null)
  assert.equal(waitList.defer('future-end', now + 600 * MINUTE, now - 2 * PART_UPLOAD_GRACE_MS, now), null)
  assert.equal(waitList.defer('future-end-fresh', now + 600 * MINUTE, now - MINUTE, now), 10_000)
})

test('ожидающие бои с прошедшим окном выкладки удаляются из списка', () => {
  const waitList = new ReplayPartWaitList()
  const now = 10_000 * MINUTE
  waitList.defer('a', now - 59 * MINUTE, now - 59 * MINUTE, now)
  waitList.defer('b', now, now, now)
  assert.equal(waitList.waitingCount(now), 2)
  assert.equal(waitList.waitingCount(now + 5_000), 2)
  // Окно «a» закончилось: запись удаляется, повтор после неё — уже expired.
  assert.equal(waitList.waitingCount(now + 61_000), 0)
  assert.equal(waitList.defer('a', now - 59 * MINUTE, now - 59 * MINUTE, now + 61_000), null)
  assert.equal(waitList.defer('b', now, now, now + 61_000), 20_000, 'b keeps its retry count')
})

test('final results require a battle-end packet, including results without a status', () => {
  assert.equal(hasFinalReplayResults({ status: 'success', timePlayed: 95 }, 600, true), true)
  assert.equal(hasFinalReplayResults({ status: '', timePlayed: 95 }, 95, false), false)
  assert.equal(hasFinalReplayResults({ status: 'success', timePlayed: 95 }, 95, false), false)
  assert.equal(hasFinalReplayResults({ status: '', timePlayed: 95 }, 617, true), false)
  assert.equal(hasFinalReplayResults({ status: '', timePlayed: 1_513 }, 1_509, true), true)
  assert.equal(hasFinalReplayResults({ status: '', timePlayed: 1_500 }, 1_509, true), true)
  assert.equal(hasFinalReplayResults({ status: '', timePlayed: 1_513 }, null, true), false)
})
