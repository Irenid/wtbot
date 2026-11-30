import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BATTLE_INGEST_MAX_ATTEMPTS, closeDb, getBattleIngestState, getParseHistory,
  getPendingBattleItems, hasItem, initDb, markBattleIngest, saveItems,
} from '../../db/index.js'
import { runParserNow, startParsers, stopParsers } from '../index.js'
import {
  collectFreshReplays,
  commitReplayRecovery,
  runReplayPoll,
  type ReplayCollectionDeps,
  type WtListResponse,
  type WtReplay,
} from './wt-replays.js'

function replay(index: number, startTime = 1_000 - index): WtReplay {
  return {
    sessionId: String(index),
    missionName: ` Mission ${index} `,
    startTime,
    endTime: startTime + 600,
    url: `https://cdn.warthunder.com/${index}/`,
    gameVersion: '1.0',
    gameType: 'clanBattle',
    gameMode: 'realistic',
    statisticGroup: 'clan',
    partsCount: 1,
    players: {},
  }
}

function page(items: WtReplay[], total = items.length): WtListResponse {
  return { items, count: items.length, total_count: total }
}

function collectionDeps(
  pages: readonly WtListResponse[],
  known: ReadonlySet<string> = new Set(),
): { deps: ReplayCollectionDeps; requestedPages: number[] } {
  const requestedPages: number[] = []
  return {
    requestedPages,
    deps: {
      hasCookie: () => true,
      async fetchPage(pageNumber) {
        requestedPages.push(pageNumber)
        const response = pages[pageNumber - 1]
        if (response === undefined) throw new Error(`Нет fixture для страницы ${pageNumber}`)
        return response
      },
      async fetchParts() {
        throw new Error('fetchParts не должен вызываться в fixture')
      },
      isKnownReplay: (sessionId) => known.has(sessionId),
      retryFirstPage: (request) => request(),
    },
  }
}

test('wt-replays останавливается на последней неполной странице', async () => {
  const fixture = collectionDeps([page([replay(1), replay(2), replay(3)], 3)])
  const result = await collectFreshReplays(
    { maxPages: 50, stopAtKnown: true, fetchDetails: false },
    fixture.deps,
  )
  assert.deepEqual(fixture.requestedPages, [1])
  assert.equal(result.pagesRead, 1)
  assert.equal(result.hitCap, false)
  assert.deepEqual(result.items.map((item) => item.externalId), ['1', '2', '3'])
})

test('wt-replays сообщает достижение page cap', async () => {
  const fixture = collectionDeps([
    page(Array.from({ length: 20 }, (_, index) => replay(index + 1)), 100),
    page(Array.from({ length: 20 }, (_, index) => replay(index + 21)), 100),
  ])
  const result = await collectFreshReplays(
    { maxPages: 2, stopAtKnown: false, fetchDetails: false },
    fixture.deps,
  )
  assert.deepEqual(fixture.requestedPages, [1, 2])
  assert.equal(result.pagesRead, 2)
  assert.equal(result.items.length, 40)
  assert.equal(result.hitCap, true)
})

test('recovery resumes at its saved page and includes known replays', async () => {
  const fixture = collectionDeps([
    page([], 42),
    page(Array.from({ length: 20 }, (_, index) => replay(index + 21)), 42),
    page([replay(41), replay(42)], 42),
  ], new Set(['25', '42']))
  const result = await collectFreshReplays({
    startPage: 2, maxPages: 2, stopAtKnown: false, includeKnown: true, fetchDetails: false,
  }, fixture.deps)
  assert.deepEqual(fixture.requestedPages, [2, 3])
  assert.equal(result.pagesRead, 2)
  assert.equal(result.hitCap, false)
  assert.equal(result.items.length, 22)
  assert.equal(result.items.some(item => item.externalId === '42'), true)
})

test('losing the session midway through recovery does not report end of list', async () => {
  const fixture = collectionDeps([
    page([], 45),
    page(Array.from({ length: 20 }, (_, index) => replay(index + 21)), 45),
    page([], 0),
  ])
  await assert.rejects(collectFreshReplays({
    startPage: 2, maxPages: 2, stopAtKnown: false, includeKnown: true, fetchDetails: false,
  }, fixture.deps), /session expired/)
})

test('a short page before the advertised end is truncated', async () => {
  const fixture = collectionDeps([page([replay(1), replay(2)], 100)])
  const result = await collectFreshReplays({ stopAtKnown: false, fetchDetails: false }, fixture.deps)
  assert.equal(result.truncated, true)
  assert.equal(result.hitCap, true)
  assert.deepEqual(result.items.map(item => item.externalId), ['1', '2'])
})

test('a full page that reaches the advertised total is the last page', async () => {
  const replays = Array.from({ length: 20 }, (_, index) => replay(index + 1))
  const fixture = collectionDeps([page(replays)])
  const result = await collectFreshReplays({ stopAtKnown: false, fetchDetails: false }, fixture.deps)
  assert.deepEqual(fixture.requestedPages, [1])
  assert.equal(result.items.length, 20)
  assert.equal(result.hitCap, false)
  assert.equal(result.truncated, false)
})

test('duplicate entries cannot fill the advertised page count', async () => {
  const replays = Array.from({ length: 20 }, (_, index) => replay(index + 1))
  const finalPage = [replays[0]!, replay(21)]
  const fixture = collectionDeps([page(replays, 22), page(finalPage, 22)])
  const result = await collectFreshReplays({ stopAtKnown: false, fetchDetails: false }, fixture.deps)
  assert.deepEqual(fixture.requestedPages, [1, 2])
  assert.equal(result.items.length, 21)
  assert.equal(result.hitCap, true)
  assert.equal(result.truncated, true)
})

test('recovery checkpoints date slices after the provider page cap', async (t) => {
  const now = Math.floor(Date.now() / 1_000)
  const sinceTs = now - 14 * 86_400
  const known = replay(1, now - 1)
  const oldest = replay(99, sinceTs)
  t.mock.method(Date, 'now', () => now * 1_000)
  initDb(':memory:', { allowCreate: true })
  try {
    saveItems('wt-replays', [{ externalId: known.sessionId, title: 'Known', data: { ...known } }])
    const ranges: { sinceTs: number; untilTs: number }[] = []
    let reachedProviderCap = false
    const deps: ReplayCollectionDeps = {
      ...collectionDeps([], new Set([known.sessionId])).deps,
      async fetchPage(number, range) {
        if (range) {
          assert.equal(number, 1)
          ranges.push(range)
          const selected = [known, oldest].filter(item => item.startTime >= range.sinceTs && item.startTime < range.untilTs)
          return page(selected)
        }
        if (number === 1) return page([known], reachedProviderCap ? 1 : 29_667)
        if (number === 501) {
          reachedProviderCap = true
          return page([], 29_667)
        }
        assert.ok(number >= 495 && number <= 500)
        return page(Array.from({ length: 20 }, (_, index) => replay(number * 20 + index, now - 5 * 86_400)), 29_667)
      },
    }
    commitReplayRecovery({ startedAt: now, sinceTs, nextPage: 495, lastFullAt: now, retryIds: [] })
    const signal = new AbortController().signal
    const capped = await runReplayPoll(signal, deps)
    assert.match(capped.summary, /API truncated the list, switching to date ranges/)
    assert.doesNotMatch(capped.summary, /complete/)
    assert.equal(capped.items?.length, 120)
    assert.ok(capped.replayRecovery)
    commitReplayRecovery(capped.replayRecovery)

    for (let pass = 0; pass < 7; pass++) {
      const step = await runReplayPoll(signal, deps)
      assert.ok(step.replayRecovery)
      if (pass < 6) {
        assert.equal(step.replayRecovery.nextPage, 1)
        assert.doesNotMatch(step.summary, /complete/)
      } else {
        assert.equal(step.replayRecovery.nextPage, 0)
        assert.match(step.summary, /complete/)
        assert.deepEqual(step.items?.map(item => item.externalId), [oldest.sessionId])
      }
      commitReplayRecovery(step.replayRecovery)
    }
    assert.equal(ranges.length, 7)
    assert.equal(ranges[0]?.untilTs, now)
    assert.equal(ranges.at(-1)?.sinceTs, sinceTs)
    assert.ok(ranges.every((range, index) => index === 0 || ranges[index - 1]?.sinceTs === range.untilTs))
  } finally {
    closeDb()
  }
})

test('ignored server date filters recover missing replays and preserve the live results', async (t) => {
  const now = Math.floor(Date.now() / 1_000)
  const windowEnd = now - 2 * 86_400
  const rangeWidthSec = 2 * 86_400
  const recent = Array.from({ length: 20 }, (_, index) => replay(index + 1, now - 900 - index))
  const missing = replay(21, windowEnd - 1_800)
  t.mock.method(Date, 'now', () => now * 1_000)
  initDb(':memory:', { allowCreate: true })
  try {
    commitReplayRecovery({
      startedAt: now, sinceTs: now - 14 * 86_400, nextPage: 1, lastFullAt: now,
      rangeEndTs: windowEnd, rangeWidthSec, retryIds: [],
    })
    const known = recent.slice(1)
    saveItems('wt-replays', known.map(item => ({ externalId: item.sessionId, title: item.missionName, data: { ...item } })))
    const fixture = collectionDeps([page(recent, 21), page([missing], 21)], new Set(known.map(item => item.sessionId)))
    const result = await runReplayPoll(new AbortController().signal, fixture.deps)
    assert.deepEqual(fixture.requestedPages, [1, 1, 1, 2])
    assert.match(result.summary, /recovered missing replays from the unfiltered list/)
    assert.equal(result.replayRecovery?.rangeEndTs, windowEnd - rangeWidthSec)
    assert.equal(result.replayRecovery?.nextPage, 1)
    assert.deepEqual(result.items?.map(item => item.externalId), [recent[0]!.sessionId, missing.sessionId])
  } finally {
    closeDb()
  }
})

test('ignored filters keep accepted pages when the first unfiltered verification request fails', async (t) => {
  const now = Math.floor(Date.now() / 1_000)
  const untilTs = now - 2 * 86_400
  const known = replay(100, now - 60)
  const accepted = Array.from({ length: 20 }, (_, index) => replay(index + 1, untilTs - 900 - index))
  const requests: number[] = []
  t.mock.method(Date, 'now', () => now * 1_000)
  initDb(':memory:', { allowCreate: true })
  try {
    const deps: ReplayCollectionDeps = {
      ...collectionDeps([], new Set([known.sessionId])).deps,
      async fetchPage(number, range) {
        requests.push(range ? -number : number)
        if (range) return page(number === 1 ? accepted : [known], 21)
        if (requests.length === 1) return page([known])
        throw new Error('Unavailable verification page')
      },
    }
    commitReplayRecovery({ startedAt: now, sinceTs: untilTs - 2 * 86_400, nextPage: 1, lastFullAt: now,
      rangeEndTs: untilTs, rangeWidthSec: 2 * 86_400, retryIds: [] })
    const result = await runReplayPoll(new AbortController().signal, deps)
    assert.deepEqual(requests, [1, -1, -2, 1])
    assert.deepEqual(result.items?.map(item => item.externalId), accepted.map(item => item.sessionId))
    assert.match(result.summary, /unfiltered verification deferred at page 1/)
    assert.equal(result.replayRecovery?.rangeEndTs, untilTs)
    assert.equal(result.replayRecovery?.rangeVerificationPage, 1)
  } finally {
    closeDb()
  }
})

test('a truncated unfiltered listing keeps the date range open and retries it after a delay', async (t) => {
  let now = Math.floor(Date.now() / 1_000)
  const untilTs = now - 2 * 86_400
  const sinceTs = untilTs - 2 * 86_400
  const recent = Array.from({ length: 20 }, (_, index) => replay(index + 1, now - 900 - index))
  const missing = replay(21, untilTs - 1_800)
  t.mock.method(Date, 'now', () => now * 1_000)
  initDb(':memory:', { allowCreate: true })
  try {
    let filterWorks = false
    let liveItem: WtReplay | undefined
    const requests: number[] = []
    const deps: ReplayCollectionDeps = {
      ...collectionDeps([], new Set(recent.map(item => item.sessionId))).deps,
      async fetchPage(number, range) {
        requests.push(range ? -number : number)
        if (range && filterWorks) return page([missing])
        if (!range && number === 1 && liveItem) return page([liveItem, ...recent.slice(0, 19)], 43)
        return number === 1 ? page(recent, 42) : page([missing], 42)
      },
    }
    commitReplayRecovery({
      startedAt: now, sinceTs, nextPage: 1, lastFullAt: now,
      rangeEndTs: untilTs, rangeWidthSec: 2 * 86_400, retryIds: [],
    })
    const signal = new AbortController().signal
    const blocked = await runReplayPoll(signal, deps)
    assert.deepEqual(requests.splice(0), [1, -1, 1, 2])
    assert.deepEqual(blocked.items?.map(item => item.externalId), [missing.sessionId])
    assert.match(blocked.summary, /unable to verify the date range from the unfiltered list/)
    assert.doesNotMatch(blocked.summary, /complete/)
    assert.equal(blocked.replayRecovery?.rangeEndTs, untilTs)
    assert.equal(blocked.replayRecovery?.nextPage, 1)
    assert.ok(blocked.replayRecovery?.rangeVerificationRetryAt)
    assert.ok(blocked.items)
    saveItems('wt-replays', blocked.items)
    commitReplayRecovery(blocked.replayRecovery)

    liveItem = replay(100, now - 60)
    const waiting = await runReplayPoll(signal, deps)
    assert.deepEqual(requests.splice(0), [1])
    assert.deepEqual(waiting.items?.map(item => item.externalId), [liveItem.sessionId])
    assert.match(waiting.summary, /recovery deferred/)
    assert.equal(waiting.replayRecovery, undefined)

    now = blocked.replayRecovery.rangeVerificationRetryAt
    liveItem = undefined
    filterWorks = true
    const resumed = await runReplayPoll(signal, deps)
    assert.deepEqual(requests, [1, -1])
    assert.match(resumed.summary, /complete/)
    assert.equal(resumed.replayRecovery?.nextPage, 0)
    assert.equal(resumed.replayRecovery?.rangeVerificationRetryAt, undefined)
  } finally {
    closeDb()
  }
})

test('unfiltered verification retries malformed pages even if a later page fails', async (t) => {
  const now = Math.floor(Date.now() / 1_000)
  const untilTs = now - 2 * 86_400
  const recent = Array.from({ length: 20 }, (_, index) => replay(index + 1, now - 900 - index))
  const requests: number[] = []
  t.mock.method(Date, 'now', () => now * 1_000)
  initDb(':memory:', { allowCreate: true })
  try {
    const deps: ReplayCollectionDeps = {
      ...collectionDeps([], new Set(recent.map(item => item.sessionId))).deps,
      async fetchPage(number, range) {
        requests.push(range ? -number : number)
        if (range) return page([])
        if (requests.length === 1) return page(recent, 41)
        if (number === 1) return page([...recent.slice(0, 19), { ...recent[19]!, sessionId: 'invalid' }], 41)
        throw new Error('Unavailable verification page')
      },
    }
    commitReplayRecovery({ startedAt: now, sinceTs: untilTs - 2 * 86_400, nextPage: 1, lastFullAt: now,
      rangeEndTs: untilTs, rangeWidthSec: 2 * 86_400, retryIds: [] })
    const result = await runReplayPoll(new AbortController().signal, deps)
    assert.deepEqual(requests, [1, -1, 1, 2])
    assert.equal(result.replayRecovery?.rangeVerificationPage, 1)
    assert.ok(result.replayRecovery?.rangeVerificationRetryAt)
    assert.doesNotMatch(result.summary, /complete/)
  } finally {
    closeDb()
  }
})

for (const daysAgo of [0, 2]) {
  test(`an empty date range ending ${daysAgo} days ago recovers missing replays from unfiltered pages`, async (t) => {
    const now = Math.floor(Date.now() / 1_000)
    const untilTs = now - daysAgo * 86_400
    const sinceTs = untilTs - 2 * 86_400
    const recent = Array.from({ length: 20 }, (_, index) => replay(index + 1, now - 900 - index))
    const missing = replay(21, untilTs - 1_800)
    t.mock.method(Date, 'now', () => now * 1_000)
    initDb(':memory:', { allowCreate: true })
    try {
      saveItems('wt-replays', recent.map(item => ({ externalId: item.sessionId, title: item.missionName, data: { ...item } })))
      const unfilteredPages: number[] = []
      const deps: ReplayCollectionDeps = {
        ...collectionDeps([], new Set(recent.map(item => item.sessionId))).deps,
        async fetchPage(number, range) {
          if (range) return page([])
          unfilteredPages.push(number)
          return page(number === 1 ? recent : [missing], 21)
        },
      }
      commitReplayRecovery({
        startedAt: now, sinceTs, nextPage: 1, lastFullAt: now,
        rangeEndTs: untilTs, rangeWidthSec: 2 * 86_400, retryIds: [],
      })
      const result = await runReplayPoll(new AbortController().signal, deps)
      assert.deepEqual(unfilteredPages, [1, 1, 2])
      assert.equal(result.replayRecovery?.nextPage, 0)
      assert.deepEqual(result.items?.map(item => item.externalId), [missing.sessionId])
      assert.match(result.summary, /recovered missing replays from the unfiltered list/)
    } finally {
      closeDb()
    }
  })
}

test('empty older ranges are checkpointed only when unfiltered pages reach the cutoff', async (t) => {
  const now = Math.floor(Date.now() / 1_000)
  const untilTs = now - 2 * 86_400
  const sinceTs = untilTs - 2 * 86_400
  const recent = Array.from({ length: 20 }, (_, index) => replay(index + 1, now - 900 - index))
  t.mock.method(Date, 'now', () => now * 1_000)
  initDb(':memory:', { allowCreate: true })
  try {
    const unfilteredPages: number[] = []
    const deps: ReplayCollectionDeps = {
      ...collectionDeps([], new Set(recent.map(item => item.sessionId))).deps,
      async fetchPage(number, range) {
        if (range) return page([])
        unfilteredPages.push(number)
        if (number === 1) return page(recent, 301)
        if (number === 16) return page([replay(301, sinceTs - 900)], 301)
        return page(Array.from({ length: 20 }, (_, index) => replay((number - 1) * 20 + index + 1, untilTs + 900)), 301)
      },
    }
    commitReplayRecovery({
      startedAt: now, sinceTs, nextPage: 1, lastFullAt: now,
      rangeEndTs: untilTs, rangeWidthSec: 2 * 86_400, retryIds: [],
    })
    const signal = new AbortController().signal
    const first = await runReplayPoll(signal, deps)
    assert.equal(first.replayRecovery?.nextPage, 1)
    assert.equal(first.replayRecovery?.rangeEndTs, untilTs)
    assert.equal(first.replayRecovery?.rangeVerificationPage, 14)
    assert.doesNotMatch(first.summary, /complete/)
    assert.ok(first.replayRecovery)
    commitReplayRecovery(first.replayRecovery)
    unfilteredPages.length = 0

    const second = await runReplayPoll(signal, deps)
    assert.deepEqual(unfilteredPages, [1, 14, 15, 16])
    assert.equal(second.replayRecovery?.nextPage, 0)
    assert.equal(second.replayRecovery?.rangeVerificationPage, undefined)
    assert.deepEqual(second.items, [])
    assert.match(second.summary, /complete/)
  } finally {
    closeDb()
  }
})

test('recovery saves accepted pages and resumes at the first failed page', async (t) => {
  const now = Math.floor(Date.now() / 1_000)
  const recent = replay(999, now - 60)
  const earlier = Array.from({ length: 20 }, (_, index) => replay(index + 1, now - 12_000 - index))
  const last = replay(21, now - 13_000)
  const recoveryPages: number[] = []
  let canReadLastPage = false
  t.mock.method(Date, 'now', () => now * 1_000)
  initDb(':memory:', { allowCreate: true })
  try {
    const deps: ReplayCollectionDeps = {
      ...collectionDeps([], new Set([recent.sessionId])).deps,
      async fetchPage(number, range) {
        if (!range) return page([recent])
        recoveryPages.push(number)
        if (number === 1) return page(earlier, 21)
        if (canReadLastPage) return page([last], 21)
        throw new Error('Unavailable recovery page')
      },
    }
    commitReplayRecovery({
      startedAt: now, sinceTs: now - 86_400, nextPage: 1, lastFullAt: now,
      rangeEndTs: now - 3_600, rangeWidthSec: 86_400, retryIds: [],
    })
    const signal = new AbortController().signal
    const first = await runReplayPoll(signal, deps)
    assert.deepEqual(recoveryPages, [1, 2])
    assert.match(first.summary, /recovery deferred at page 2/)
    assert.equal(first.items?.length, 20)
    assert.equal(first.replayRecovery?.nextPage, 2)
    assert.ok(first.items && first.replayRecovery)
    saveItems('wt-replays', first.items)
    commitReplayRecovery(first.replayRecovery)

    canReadLastPage = true
    const second = await runReplayPoll(signal, deps)
    assert.deepEqual(recoveryPages, [1, 2, 2])
    assert.deepEqual(second.items?.map(item => item.externalId), [last.sessionId])
    assert.equal(second.replayRecovery?.nextPage, 0)
  } finally {
    closeDb()
  }
})

test('scheduled recovery saves the live poll on failure and revisits missed and failed battles', async (t) => {
  const now = Math.floor(Date.now() / 1000) + 60
  t.mock.method(Date, 'now', () => now * 1_000)
  initDb(':memory:', { allowCreate: true })
  const source = 'wt-replays'
  const requestedPages: number[] = []
  const firstPage = Array.from({ length: 20 }, (_, index) => replay(index + 1, now - index))
  const recent = replay(21, now - 1_000)
  const older = replay(22, now - 86_400)
  let laterPage: WtReplay[] | undefined
  let publishedBeforeRecovery = false
  const deps: ReplayCollectionDeps = {
    ...collectionDeps([]).deps,
    isKnownReplay: (sessionId) => hasItem(source, sessionId),
    async fetchPage(number) {
      requestedPages.push(number)
      const total = firstPage.length + (laterPage?.length ?? 2)
      if (number === 1) return page(firstPage, total)
      if (number === 2) {
        publishedBeforeRecovery = hasItem(source, '1')
        if (laterPage) return page(laterPage, total)
      }
      throw new Error(`Unavailable page ${number}`)
    },
  }
  try {
    saveItems(source, ['2', recent.sessionId, older.sessionId].map(externalId => ({
      externalId, title: 'Old metadata', data: { partsCount: 0 },
    })))
    for (let attempt = 0; attempt < BATTLE_INGEST_MAX_ATTEMPTS; attempt++) {
      markBattleIngest(recent.sessionId, 'error', 'download failed')
    }
    markBattleIngest(older.sessionId, 'no_parts')

    startParsers([{ name: source, intervalMs: 60_000, run: (signal, publish) => runReplayPoll(signal, deps, publish) }])
    assert.equal(await runParserNow(source), true)
    assert.deepEqual(requestedPages.splice(0), [1, 1, 2])
    assert.equal(publishedBeforeRecovery, true, 'the live poll is published before recovery finishes')
    assert.equal(hasItem(source, '1'), true)
    assert.equal(getBattleIngestState(recent.sessionId)?.status, 'error')
    assert.match(getParseHistory(source, 1)[0]?.summary ?? '', /recovery deferred/)

    laterPage = [recent, older]
    assert.equal(await runParserNow(source), true)
    assert.deepEqual(requestedPages.splice(0), [1, 2])
    const pending = getPendingBattleItems(BATTLE_INGEST_MAX_ATTEMPTS, 30)
    for (const recovered of [recent, older]) {
      assert.equal(getBattleIngestState(recovered.sessionId), null)
      assert.deepEqual(pending.find(item => item.externalId === recovered.sessionId)?.data, {
        ...recovered, replayParts: null,
      })
    }

    const missed = replay(23, now - 900)
    const lastFullAt = now - 1_800
    commitReplayRecovery({
      startedAt: lastFullAt, sinceTs: now - 14 * 86_400, nextPage: 0, lastFullAt, retryIds: [],
    })
    laterPage = [missed, recent, older]
    markBattleIngest(recent.sessionId, 'expired', 'HTTP 404')
    markBattleIngest(older.sessionId, 'expired', 'HTTP 404')
    assert.equal(await runParserNow(source), true)
    assert.deepEqual(requestedPages.splice(0), [1, 1, 2])
    assert.equal(hasItem(source, missed.sessionId), true)
    assert.equal(getBattleIngestState(recent.sessionId)?.status, 'expired')
    assert.equal(getBattleIngestState(older.sessionId)?.status, 'expired')

    assert.equal(await runParserNow(source), true)
    assert.deepEqual(requestedPages.splice(0), [1])

    commitReplayRecovery({
      startedAt: now, sinceTs: now - 5_400, nextPage: 0, lastFullAt: now - 86_400, retryIds: [],
    })
    laterPage = [missed, recent, { ...older, partsCount: 2 }]
    assert.equal(await runParserNow(source), true)
    assert.deepEqual(requestedPages, [1, 1, 2])
    assert.equal(getBattleIngestState(older.sessionId), null)
  } finally {
    await stopParsers()
    closeDb()
  }
})

test('wt-replays останавливается на странице с известным боем', async () => {
  const fixture = collectionDeps(
    [page(Array.from({ length: 20 }, (_, index) => replay(index + 1)), 100)],
    new Set(['5']),
  )
  const result = await collectFreshReplays(
    { maxPages: 50, stopAtKnown: true, fetchDetails: false },
    fixture.deps,
  )
  assert.deepEqual(fixture.requestedPages, [1])
  assert.equal(result.items.length, 19)
  assert.equal(result.items.some((item) => item.externalId === '5'), false)
  assert.equal(result.hitCap, false)
})

test('wt-replays применяет date cutoff до сохранения items', async () => {
  const fixture = collectionDeps([
    page(Array.from({ length: 20 }, (_, index) => replay(index + 1, 200 - index)), 100),
  ])
  const result = await collectFreshReplays(
    { maxPages: 50, stopAtKnown: false, sinceTs: 190, fetchDetails: false },
    fixture.deps,
  )
  assert.deepEqual(fixture.requestedPages, [1])
  assert.deepEqual(result.items.map((item) => item.data['startTime']), [
    200, 199, 198, 197, 196, 195, 194, 193, 192, 191, 190,
  ])
  assert.equal(result.hitCap, false)
})

test('wt-replays отбрасывает записи API, не прошедшие runtime-схему', async () => {
  const broken = [
    { ...replay(2), sessionId: '../../etc' },
    { ...replay(3), partsCount: '7' },
    { ...replay(4), missionName: null },
    null,
  ] as unknown as WtReplay[]
  const fixture = collectionDeps([page([replay(1), ...broken], 5)])
  const result = await collectFreshReplays(
    { maxPages: 50, stopAtKnown: true, fetchDetails: false },
    fixture.deps,
  )
  assert.deepEqual(result.items.map((item) => item.externalId), ['1'])
  assert.equal(result.rejected, 4)
})

test('wt-replays rejects an API response of an unexpected format', async () => {
  for (const response of [null, { total_count: 0 }, { items: '', total_count: 0 }]) {
    const fixture = collectionDeps([response as unknown as WtListResponse])
    fixture.deps.retryFirstPage = async (request, isExpired) => {
      const body = await request()
      assert.equal(isExpired(body), false)
      return body
    }
    await assert.rejects(
      collectFreshReplays({ maxPages: 50, stopAtKnown: true, fetchDetails: false }, fixture.deps),
      /unexpected Replay API response format/,
    )
  }
})
