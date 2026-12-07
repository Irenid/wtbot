import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { encodeEventsJson } from '../wrpl/events-codec.js'
import { evaluateScoutArchive, type ScoutRecord } from './scout-outcomes.js'

function fixture(database: DatabaseSync) {
  database.exec(`CREATE TABLE battles (session_id TEXT PRIMARY KEY, start_time INTEGER, duration_sec INTEGER, team_won INTEGER);
    CREATE INDEX idx_battles_start ON battles (start_time);
    CREATE TABLE battle_players (session_id TEXT, user_id TEXT, team INTEGER, squad_id INTEGER, nick TEXT, clan_tag TEXT,
      bot_user_id TEXT, slot_nick TEXT, played_vehicles TEXT, vehicle TEXT);
    CREATE TABLE battle_events (session_id TEXT PRIMARY KEY, events_blob BLOB);`)
  const battle = database.prepare('INSERT INTO battles VALUES (?, ?, ?, 1)')
  const player = database.prepare('INSERT INTO battle_players VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)')
  const event = database.prepare('INSERT INTO battle_events VALUES (?, ?)')
  return (session: string, start: number, duration: number, track = true) => {
    battle.run(session, start, duration)
    for (let index = 0; index < 16; index++) {
      const team = index < 8 ? 1 : 2
      player.run(session, String(100 + index), team, team + 4095, `member${index}`, team === 1 ? 'Alpha' : 'Beta',
        index === 1 ? null : '["actual"]', 'submitted')
    }
    if (track) event.run(session, encodeEventsJson(JSON.stringify({ units: [
      { userId: '100', model: 'actual', source: 'ground', path: [{ t: 40_000, x: 0, y: 0, z: 0 }] },
    ] })))
  }
}

function submitted(posted: number): ScoutRecord {
  return {
    postedAt: new Date(posted * 1_000).toISOString(), allySquadron: 'Beta', enemySquadron: 'Alpha',
    read: { status: 'ok', enemies: Array.from({ length: 8 }, (_, i) => ({ userId: String(100 + i) })) },
    prediction: {
      players: [
        { userId: '100', battlesAtCap: 0, options: [{ vehicleId: 'submitted', chance: .6 }, { vehicleId: 'actual', chance: .3 }] },
        { userId: '101', battlesAtCap: 1, options: [{ vehicleId: 'submitted', chance: .5 }] },
      ],
      setup: { compositions: [], airChance: .2 },
    },
    predictionUpdated: {
      players: [{ userId: '100', options: [{ vehicleId: 'actual', chance: .85 }] }],
      setup: { compositions: [], airChance: .1 },
    },
  }
}

const classOf = () => 'T'

test('archived initial scouting uses a tracked first spawn and keeps unknown-time refinements separate', () => {
  using database = new DatabaseSync(':memory:')
  const add = fixture(database)
  add('test', 1_000, 300)
  const earlier = submitted(1_035)
  const duplicate = submitted(1_050)
  const report = evaluateScoutArchive(database, [duplicate, earlier], classOf)
  assert.equal(report.matched, 2)
  assert.equal(report.duplicates, 1)
  assert.equal(report.initialPreSpawnNoFlags.reports, 1)
  assert.equal(report.initialPreSpawnNoFlags.seats, 7)
  assert.equal(report.initialPreSpawnNoFlags.scored, 1)
  assert.equal(report.initialPreSpawnNoFlags.top1, 0)
  assert.equal(report.initialPreSpawnNoFlags.top3, 1)
  assert.equal(report.initialAfterSpawn.reports, 0)
  assert.equal(report.refinement.top1, 1)
})

test('archived scouting skips ended, ambiguous and unknown-phase games in the pre-spawn bucket', () => {
  using database = new DatabaseSync(':memory:')
  const add = fixture(database)
  add('ended', 1_000, 60)
  add('ambiguous-one', 2_000, 300)
  add('ambiguous-two', 2_005, 300)
  add('unknown-phase', 3_000, 300, false)
  const report = evaluateScoutArchive(database, [submitted(1_070), submitted(2_020), submitted(3_020)], classOf)
  assert.equal(report.matched, 1)
  assert.equal(report.ambiguous, 1)
  assert.equal(report.initialUnknownTime.reports, 1)
  assert.equal(report.initialPreSpawnNoFlags.reports, 0)
})
