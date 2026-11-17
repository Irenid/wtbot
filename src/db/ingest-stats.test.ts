import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BATTLE_INGEST_MAX_ATTEMPTS,
  closeDb,
  getBattleIngestState,
  getIngestStats,
  getPendingBattleItems,
  initDb,
  markBattleIngest,
  requeueFailedBattleIngest,
  saveBattle,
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
      new Set(selected.map((item) => item.externalId)),
      new Set(['unseen-old', 'unseen-new', 'retryable']),
    )
    assert.deepEqual(
      oldestFirst.map((item) => item.externalId),
      ['unseen-old', 'unseen-new', 'retryable'],
    )
  } finally {
    closeDb()
  }
})

test('operator retries reopen only exhausted known ingests without stored battle data', () => {
  initDb(':memory:', { allowCreate: true })
  try {
    const ids = ['failed', 'stored', 'retryable', 'expired', 'no-parts', 'ok', 'unseen']
    saveItems('wt-replays', ids.map((externalId) => ({ externalId, title: externalId, data: {} })))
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
  } finally {
    closeDb()
  }
})
