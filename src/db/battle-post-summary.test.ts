import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  closeDb,
  getBattlePostSummary,
  getPlatoonPlayerRows,
  getPlatoonSetupAccountIds,
  getPlatoonSetupPlayedVehicles,
  initDb,
  iteratePlatoonNeuralBattles,
  iteratePlatoonSetupMetaBattles,
  platoonOpeningReplayReader,
  replaceRepairedBattleEvents,
  saveBattle,
  updateBattlePlayerFacts,
  type BattleInput,
} from './index.js'

function battle(
  sessionId: string,
  summary: Pick<BattleInput, 'airUnitCount' | 'chatCount'>,
): BattleInput {
  return {
    sessionId,
    sessionHex: sessionId.padStart(16, '0'),
    missionName: 'test',
    level: 'test',
    gameMode: null,
    battleType: null,
    environment: null,
    status: null,
    startTime: 1,
    durationSec: 2,
    endTimeMs: 3,
    teamWon: 2,
    gameVersion: null,
    missionSettings: null,
    players: [],
    kills: [],
    chat: [],
    eventsBlob: Buffer.from('test'),
    ...summary,
  }
}

test('battle post summary persists winner, air and chat flags without reading events', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-battle-post-summary-'))
  const dbPath = path.join(root, 'summary.db')
  try {
    initDb(dbPath, { allowCreate: true })
    saveBattle(battle('1', { airUnitCount: 3, chatCount: 4 }))
    assert.deepEqual(getBattlePostSummary('1'), {
      teamWon: 2,
      airUnitCount: 3,
      chatCount: 4,
    })

    saveBattle(battle('2', {}))
    assert.deepEqual(getBattlePostSummary('2'), {
      teamWon: 2,
      airUnitCount: null,
      chatCount: 0,
    })
    assert.equal(getBattlePostSummary('missing'), null)

    closeDb()
    const reader = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const plan = reader
        .prepare(`
          EXPLAIN QUERY PLAN
          SELECT team_won, air_unit_count, chat_count
          FROM battles
          WHERE session_id = ?
        `)
        .all('1') as { detail: string }[]
    // The WITHOUT ROWID table uses its primary key for a session lookup.
      assert.ok(plan.some((row) => /\bSEARCH battles\b.*\b(?:INDEX|PRIMARY KEY)\b/i.test(row.detail)))
      assert.ok(plan.every((row) => !/\bSCAN battles\b/i.test(row.detail)))
    } finally {
      reader.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('reparses preserve only the earlier availability of identical setup inputs', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-setup-ingest-'))
  const dbPath = path.join(root, 'setup.db')
  try {
    initDb(dbPath, { allowCreate: true })
    using db = new DatabaseSync(dbPath)
    const firstSpawn: BattleInput['players'][number] = {
      userId: '10', nick: 'test', clanTag: 'TEST', team: 1, squadId: 4096,
      kills: 0, groundKills: 1, navalKills: 0, aiKills: 0, aiGroundKills: 0, assists: 0,
      deaths: 1, captureZone: 0, damageZone: 0, score: 100, awardDamage: 0, teamKills: 0,
      vehicle: 'tank', vehicles: ['tank'], playedVehicles: ['tank'], disconnected: false,
      slot: null, title: null, autoSquad: null,
    }
    const result = { ...battle('1', {}), missionSettings: 'test_mission', players: [firstSpawn] }
    saveBattle(result)
    db.prepare('UPDATE battles SET ingested_at = 10 WHERE session_id = ?').run(result.sessionId)
    const playerRows = (before: number) => getPlatoonPlayerRows(['10'], 0, before, db, { finishedSquadronOnly: true })
    const played = (before: number) => getPlatoonSetupPlayedVehicles(['10'], before, db).get('10')
    db.exec('BEGIN IMMEDIATE')
    assert.equal(replaceRepairedBattleEvents(db, {
      sessionId: result.sessionId, previousBlob: result.eventsBlob, eventsBlob: Buffer.from('repaired tracks'),
      kills: [], chat: [], airUnitCount: 0,
    }), true)
    db.exec('COMMIT')
    const [repaired] = [...iteratePlatoonNeuralBattles(0, 20, db)]
    assert.equal(repaired?.availableAt, 10)
    assert.ok(repaired.ingestedAt > 20)
    assert.equal(platoonOpeningReplayReader(db)(result.sessionId, 10), undefined)
    const [contextWithRepairedTracks] = [...iteratePlatoonSetupMetaBattles(0, 0, 20, db, true)]
    assert.equal(contextWithRepairedTracks?.availableAt, 10)
    assert.equal(contextWithRepairedTracks?.missionAvailableAt, 10)
    assert.equal(contextWithRepairedTracks?.mission, 'test_mission')
    assert.ok(contextWithRepairedTracks.ingestedAt! > 20)

    saveBattle({ ...result, eventsBlob: Buffer.from('second revision') })

    const [replay] = [...iteratePlatoonNeuralBattles(0, 20, db)]
    assert.equal(replay?.availableAt, 10)
    assert.ok(replay.ingestedAt > 20)
    assert.equal([...iteratePlatoonSetupMetaBattles(0, 0, 20, db)][0]?.availableAt, 10)
    const [contextAfterReparse] = [...iteratePlatoonSetupMetaBattles(0, 0, 20, db, true)]
    assert.equal(contextAfterReparse?.availableAt, 10)
    assert.equal(contextAfterReparse?.mission, null)
    assert.ok(contextAfterReparse.missionAvailableAt! > 20)
    assert.equal(playerRows(20)[0]?.ingestedAt, 10)
    assert.equal(playerRows(20)[0]?.won, false)
    assert.equal(playerRows(20)[0]?.lineup, '[]')
    assert.deepEqual(played(20), ['tank'])
    assert.deepEqual([...getPlatoonSetupAccountIds(['test'], 20, db)], [['test', '10']])
    assert.equal(getPlatoonSetupAccountIds(['test'], 10, db).size, 0)
    const opening = platoonOpeningReplayReader(db)
    assert.equal(opening(result.sessionId, 10), undefined)
    assert.equal(Buffer.from(opening(result.sessionId, replay.ingestedAt)!.blob).toString(), 'second revision')
    saveBattle({ ...result, eventsBlob: Buffer.from('third revision') })
    assert.equal([...iteratePlatoonNeuralBattles(0, 20, db)][0]?.availableAt, 10)

    db.prepare('UPDATE battles SET ingested_at = 10, setup_ingested_at = NULL WHERE session_id = ?').run(result.sessionId)
    db.exec('BEGIN IMMEDIATE')
    assert.equal(updateBattlePlayerFacts(db, { sessionId: result.sessionId, eventsBlob: Buffer.from('third revision'), players: [{
      ...firstSpawn, vehicle: 'reserve', playedVehicles: ['tank', 'reserve'], botUserId: null, slotNick: null,
    }] }), 1)
    db.exec('COMMIT')
    assert.equal([...iteratePlatoonNeuralBattles(0, 20, db)][0]?.availableAt, 10)
    assert.equal(playerRows(20)[0]?.playedVehicles, '["tank"]')
    assert.deepEqual(played(20), ['tank'])
    const afterRepair = Math.floor(Date.now() / 1000) + 60
    assert.equal(playerRows(afterRepair)[0]?.ingestedAt, 10)
    assert.deepEqual(played(afterRepair), ['reserve', 'tank'])

    saveBattle({ ...result, players: [{ ...firstSpawn, score: 250 }] })
    assert.deepEqual([...iteratePlatoonNeuralBattles(0, 20, db)], [])
    assert.deepEqual([...iteratePlatoonSetupMetaBattles(0, 0, 20, db)], [])
    assert.deepEqual(playerRows(20), [])
    assert.equal(played(20), undefined)

    db.prepare('UPDATE battles SET ingested_at = 10 WHERE session_id = ?').run(result.sessionId)
    db.exec('BEGIN IMMEDIATE')
    assert.equal(updateBattlePlayerFacts(db, { sessionId: result.sessionId, eventsBlob: result.eventsBlob, players: [{
      ...firstSpawn, playedVehicles: ['other'], botUserId: null, slotNick: null,
    }] }), 1)
    db.exec('COMMIT')
    assert.deepEqual([...iteratePlatoonNeuralBattles(0, 20, db)], [])
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})
