import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  BATTLE_INGEST_MAX_ATTEMPTS,
  closeDb,
  getBattleIngestState,
  getIngestStats,
  getPendingBattleItems,
  getPendingBattleDiscoveries,
  initDb,
  markBattleIngest,
  markBattleIngestForItem,
  planReplayRecovery,
  requeueFailedBattleIngest,
  retryReplayRecovery,
  saveBattle,
  saveIngestedBattle,
  saveItems,
} from './index.js'

test('ingest stats count only rows still eligible for selection', () => {
  initDb(':memory:', { allowCreate: true })
  try {
    const sessionIds = [
      'unseen-old',
      'unseen-new',
      'retryable',
      'exhausted',
      'expired',
      'no-parts',
    ] as const
    saveItems('wt-replays', sessionIds.map((sessionId) => ({
      externalId: sessionId,
      title: sessionId,
      data: {},
    })))
    saveItems('other-source', [
      { externalId: 'unseen-new', title: 'Same ID in another source', data: {} },
      { externalId: 'other-only', title: 'Another source only', data: {} },
    ])
    for (let attempt = 0; attempt < BATTLE_INGEST_MAX_ATTEMPTS - 1; attempt += 1) {
      markBattleIngest('retryable', 'error', 'retryable')
    }
    for (let attempt = 0; attempt < BATTLE_INGEST_MAX_ATTEMPTS; attempt += 1) {
      markBattleIngest('exhausted', 'error', 'exhausted')
    }
    markBattleIngest('expired', 'expired', 'expired')
    markBattleIngest('no-parts', 'no_parts', 'no parts')

    const stats = getIngestStats()
    const selected = getPendingBattleItems(BATTLE_INGEST_MAX_ATTEMPTS, 100)
    const oldestFirst = getPendingBattleItems(BATTLE_INGEST_MAX_ATTEMPTS, 100, 'oldest')
    assert.equal(stats.pending, 3)
    assert.equal(stats.failed, 4)
    assert.equal(selected.length, stats.pending)
    assert.deepEqual(
      selected.map((item) => item.externalId),
      ['retryable', 'unseen-new', 'unseen-old'],
    )
    assert.deepEqual(
      oldestFirst.map((item) => item.externalId),
      ['unseen-old', 'unseen-new', 'retryable'],
    )
    assert.deepEqual(
      getPendingBattleItems(BATTLE_INGEST_MAX_ATTEMPTS, 2).map((item) => item.externalId),
      ['retryable', 'unseen-new'],
    )
    assert.equal(getPendingBattleItems(BATTLE_INGEST_MAX_ATTEMPTS, 1, 'oldest')[0]?.externalId, 'unseen-old')
    assert.equal(getPendingBattleItems(BATTLE_INGEST_MAX_ATTEMPTS + 1, 1)[0]?.externalId, 'exhausted')
    assert.deepEqual(getPendingBattleItems(0, -1), selected.filter((item) => item.externalId !== 'retryable'))

    saveItems('other-source', Array.from({ length: 256 }, (_, id) => ({
      externalId: String(id), title: 'Another source only', data: {},
    })))
    saveItems('wt-replays', [{ externalId: 'latest', title: 'Latest replay', data: {} }])
    assert.deepEqual(
      getPendingBattleItems(BATTLE_INGEST_MAX_ATTEMPTS, 2).map((item) => item.externalId),
      ['latest', 'retryable'],
    )
  } finally {
    closeDb()
  }
})

test('discovery lookup returns only requested pending replay rows and honors download backoff', () => {
  initDb(':memory:', { allowCreate: true })
  try {
    const ids = ['new', 'finished', 'backoff', 'unrequested']
    saveItems('wt-replays', ids.map(externalId => ({ externalId, title: externalId, data: {} })))
    saveItems('other-source', [{ externalId: 'other', title: 'Other source', data: {} }])
    markBattleIngest('finished', 'ok')
    markBattleIngest('backoff', 'download_error')
    const requested = ['new', 'finished', 'new', 'backoff', 'other']
    const now = Math.floor(Date.now() / 1000)

    assert.deepEqual(getPendingBattleDiscoveries(requested, now - 60, now).map(item => item.externalId), ['new'])
    assert.deepEqual(getPendingBattleDiscoveries(requested, now - 60, now + 61).map(item => item.externalId), ['backoff', 'new'])
    assert.deepEqual(getPendingBattleDiscoveries(requested, now + 1, now + 61), [])
  } finally {
    closeDb()
  }
})

test('operator retries reopen only exhausted known ingests without stored battle data', () => {
  initDb(':memory:', { allowCreate: true })
  try {
    const ids = ['failed', 'stored', 'retryable', 'expired', 'no-parts', 'ok', 'unseen']
    saveItems('wt-replays', ids.map((externalId) => ({ externalId, title: externalId, data: {} })))
    saveItems('wt-replays', [{ externalId: 'stored', title: 'stored', data: { url: 'https://cdn.warthunder.com/replays/', partsCount: 2 } }])
    for (const sessionId of ['failed', 'stored', 'orphan']) {
      for (let attempt = 0; attempt < BATTLE_INGEST_MAX_ATTEMPTS; attempt++) {
        markBattleIngest(sessionId, 'error', 'fetch failed')
      }
    }
    markBattleIngest('retryable', 'error', 'fetch failed')
    markBattleIngest('expired', 'expired', 'HTTP 404')
    markBattleIngest('no-parts', 'no_parts')
    markBattleIngest('ok', 'ok')
    saveBattle({
      sessionId: 'stored', sessionHex: '0000000000000001', missionName: 'test', level: 'test',
      gameMode: null, battleType: null, environment: null, status: null,
      startTime: 1, durationSec: 2, endTimeMs: 3, teamWon: 1, gameVersion: null,
      missionSettings: null, players: [], kills: [], chat: [], eventsBlob: Buffer.from('test'),
    })

    const before = getIngestStats()
    assert.equal(requeueFailedBattleIngest([...ids, 'failed', 'orphan', 'missing']), 1)
    assert.equal(getBattleIngestState('failed'), null)
    assert.deepEqual({ ...getBattleIngestState('stored') }, { status: 'error', attempts: BATTLE_INGEST_MAX_ATTEMPTS })
    assert.deepEqual({ ...getBattleIngestState('orphan') }, { status: 'error', attempts: BATTLE_INGEST_MAX_ATTEMPTS })
    assert.deepEqual({ ...getBattleIngestState('retryable') }, { status: 'error', attempts: 1 })
    assert.deepEqual({ ...getBattleIngestState('expired') }, { status: 'expired', attempts: 1 })
    assert.deepEqual({ ...getBattleIngestState('no-parts') }, { status: 'no_parts', attempts: 1 })
    assert.deepEqual({ ...getBattleIngestState('ok') }, { status: 'ok', attempts: 1 })
    assert.equal(getBattleIngestState('unseen'), null)
    assert.equal(getBattleIngestState('missing'), null)
    assert.equal(getIngestStats().pending, before.pending + 1)
    assert.equal(getIngestStats().failed, before.failed - 1)
    assert.equal(requeueFailedBattleIngest(['failed']), 0)
    assert.equal(requeueFailedBattleIngest([]), 0)
    assert.throws(() => requeueFailedBattleIngest(Array.from({ length: 501 }, () => 'failed')), /At most 500/)

    const seenIds = ['stored', 'retryable', 'expired', 'no-parts', 'ok', 'unseen', 'missing']
    const seen = seenIds.map(externalId => ({ externalId, title: externalId, data: { url: 'https://cdn.warthunder.com/replays/', partsCount: 2 } }))
    const startedAt = Math.floor(Date.now() / 1000) + 1
    const recovered = planReplayRecovery(seen, startedAt)
    assert.deepEqual(recovered.items.map(item => item.externalId), ['expired', 'no-parts', 'missing'])
    assert.deepEqual(recovered.retryIds, [])
    saveItems('wt-replays', recovered.items)
    assert.equal(retryReplayRecovery(recovered.retryIds, startedAt), 0)
    assert.equal(getIngestStats().pending, before.pending + 4)
    markBattleIngest('no-parts', 'no_parts')
    assert.deepEqual(planReplayRecovery(seen, startedAt - 1).retryIds, [])
  } finally {
    closeDb()
  }
})

test('updated replay links reopen download failures and preserve the previous stored battle', () => {
  initDb(':memory:', { allowCreate: true })
  try {
    const externalId = '42'
    const url = 'https://cdn.warthunder.com/replays/'
    const input = { externalId, title: 'Battle', data: { url, partsCount: 0, endTime: 1 } }
    const battle = {
      sessionId: externalId, sessionHex: '000000000000002a', missionName: 'test', level: 'test',
      gameMode: null, battleType: null, environment: null, status: null,
      startTime: 1, durationSec: 2, endTimeMs: 3, teamWon: 1, gameVersion: null,
      missionSettings: null, players: [], kills: [], chat: [], eventsBlob: Buffer.from('test'),
    }
    saveItems('wt-replays', [input])
    saveBattle(battle)
    assert.equal(markBattleIngestForItem(input, 'download_error', 'timeout'), true)

    const newerEnd = { ...input, title: 'Updated', data: { ...input.data, endTime: 2 } }
    assert.deepEqual(planReplayRecovery([newerEnd], 10_000).items, [])
    saveItems('wt-replays', [newerEnd])
    assert.equal(getBattleIngestState(externalId)?.status, 'download_error')

    const extraPart = { ...newerEnd, data: { ...newerEnd.data, partsCount: 1 } }
    assert.deepEqual(planReplayRecovery([extraPart], 10_000).items, [extraPart])
    saveItems('wt-replays', [extraPart])
    assert.equal(getBattleIngestState(externalId), null)
    assert.equal(markBattleIngestForItem(input, 'expired', '404'), false)
    assert.equal(getBattleIngestState(externalId), null)

    assert.equal(markBattleIngestForItem(extraPart, 'expired', '404'), true)
    assert.equal(getBattleIngestState(externalId)?.status, 'ok')
    assert.deepEqual(planReplayRecovery([extraPart], 10_000).items, [])
    const newLinks = { ...extraPart, data: { ...extraPart.data, replayParts: [`${url}0000.wrpl?a=1&b=2`] } }
    assert.deepEqual(planReplayRecovery([newLinks], 10_000).items, [newLinks])
    saveItems('wt-replays', [newLinks])
    assert.equal(getBattleIngestState(externalId), null)
    assert.equal(markBattleIngestForItem(newLinks, 'expired', '404'), true)
    assert.equal(getBattleIngestState(externalId)?.status, 'ok', 'the old battle is still stored')

    const reorderedQuery = { ...newLinks, data: { ...newLinks.data, replayParts: [`${url}0000.wrpl?b=2&a=1`] } }
    assert.deepEqual(planReplayRecovery([reorderedQuery], 10_000).items, [])
    saveItems('wt-replays', [reorderedQuery])
    assert.equal(getBattleIngestState(externalId)?.status, 'ok')

    const overestimated = { ...extraPart, data: { ...extraPart.data, partsCount: 4 } }
    saveItems('wt-replays', [overestimated])
    assert.equal(markBattleIngestForItem(overestimated, 'expired', '404'), true)
    assert.equal(getBattleIngestState(externalId)?.status, 'ok')
    const invalid = { ...overestimated, data: { ...overestimated.data, url: '' } }
    assert.deepEqual(planReplayRecovery([invalid], 10_000).items, [])
    assert.deepEqual(planReplayRecovery([extraPart], 10_000).items, [extraPart])
    saveItems('wt-replays', [extraPart])
    assert.equal(getBattleIngestState(externalId), null)
    assert.equal(markBattleIngestForItem(overestimated, 'expired', '404'), false)
  } finally {
    closeDb()
  }
})

test('ingest refuses to commit a replay under a different listing session', () => {
  const database = new DatabaseSync(':memory:')
  try {
    assert.throws(() => saveIngestedBattle(database, {
      sessionId: '42', sessionHex: '000000000000002a', missionName: 'test', level: 'test',
      gameMode: null, battleType: null, environment: null, status: null,
      startTime: 1, durationSec: 2, endTimeMs: 3, teamWon: 1, gameVersion: null,
      missionSettings: null, players: [], kills: [], chat: [], eventsBlob: Buffer.from('test'),
    }, '43'), /Replay session does not match/)
  } finally {
    database.close()
  }
})
