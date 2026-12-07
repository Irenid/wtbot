import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  getScoutAnonymousPlayers, getScoutCapSpawns, getScoutMissionCatalog, getScoutPlayerRows, getScoutPositionBattles,
  getScoutSessionRosters, getScoutTeamRows, scoutPositionReplayReader,
} from './index.js'

test('Scout uses finished battles available at the screenshot and one verified late replay', () => {
  using db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE battles (session_id TEXT PRIMARY KEY, start_time INTEGER, duration_sec INTEGER,
      ingested_at INTEGER, team_won INTEGER DEFAULT 0, game_version TEXT);
    CREATE TABLE battle_players (session_id TEXT, team INTEGER, user_id TEXT, nick TEXT, vehicle TEXT, vehicles TEXT,
      squad_id INTEGER, played_vehicles TEXT, clan_tag TEXT DEFAULT '=TEST=', bot_user_id TEXT, slot_nick TEXT,
      kills INTEGER DEFAULT 0, ground_kills INTEGER DEFAULT 0, deaths INTEGER DEFAULT 0, fake_name TEXT);
    CREATE INDEX idx_bp_fake_name ON battle_players (clan_tag, session_id, fake_name) WHERE fake_name IS NOT NULL;
  `)
  const battle = db.prepare('INSERT INTO battles (session_id, start_time, duration_sec, ingested_at) VALUES (?, ?, ?, ?)')
  const player = db.prepare(`INSERT INTO battle_players (session_id, team, user_id, nick, vehicle, vehicles, squad_id, played_vehicles)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  const team = (sessionId: string, side: number, vehicle: string | null, members = 8) => {
    for (let i = 0; i < members; i += 1) {
      const observed = i === 0 ? vehicle : 'tank'
      player.run(sessionId, side, String(side * 10 + i), 'Player', observed, '["tank"]', 4095 + side, JSON.stringify(observed ? [observed] : []))
    }
  }
  battle.run('complete', 100, 20, 125)
  team('complete', 1, 'helicopter')
  team('complete', 2, 'tank')
  player.run('complete', 2, '-1', 'Bot', 'plane', '[]', 4097, '["plane"]')
  player.run('complete', 2, '28', 'AI Slot', 'plane', '[]', 4097, '["plane"]')
  player.run('complete', 2, '29', 'Other Squad', 'plane', '[]', 2, '["plane"]')
  db.exec("UPDATE battle_players SET bot_user_id = '-2' WHERE session_id = 'complete' AND user_id = '28'")
  battle.run('unfit', 100, 20, 125)
  team('unfit', 1, 'plane', 7)
  team('unfit', 2, 'unrecognised')
  battle.run('without-spawn', 100, 20, 130)
  team('without-spawn', 1, null)
  battle.run('late', 150, 10, 200)
  db.prepare("UPDATE battles SET game_version = '2.61.0.58' WHERE session_id = 'late'").run()
  team('late', 1, 'plane')
  battle.run('unfinished', 150, 50, 199)
  team('unfinished', 1, 'plane')
  battle.run('older', 99, 20, 125)
  team('older', 1, 'plane')

  assert.deepEqual(
    Object.fromEntries(getScoutCapSpawns(100, 200, db)),
    { helicopter: 1, plane: 1, tank: 35, unrecognised: 1 },
  )
  assert.deepEqual(
    getScoutPlayerRows(['20'], 100, 160, db, 200).map((row) => row.sessionId).sort(),
    ['complete', 'unfit'],
  )
  assert.deepEqual(
    getScoutPlayerRows(['10'], 150, 160, db, 200),
    [],
  )
  assert.deepEqual(
    getScoutPlayerRows(['10'], 150, 160, db, 200, 'late').map(({ sessionId, gameVersion }) => [sessionId, gameVersion]),
    [['late', '2.61.0.58']],
  )
  assert.deepEqual(getScoutPlayerRows(['10'], 150, 160, db, 200, 'unfinished'), [])
  assert.deepEqual(getScoutPlayerRows(['28', '29'], 100, 160, db, 200), [])
  assert.equal(getScoutSessionRosters(['complete'], db).length, 16)
  assert.equal(getScoutTeamRows(['=TEST='], 150, 160, db, 200).length, 0)

  battle.run('recovered', 120, 20, 300)
  player.run('recovered', 1, '10', 'Player', 'old_plane', '["old_plane"]', 4096, '["old_plane"]')
  player.run('recovered', 1, '11', 'Legacy', 'lineup_only', '["lineup_only"]', 4096, null)
  db.exec("UPDATE battle_players SET fake_name = 'Alias1' WHERE session_id = 'recovered' AND user_id = '10'")
  assert.deepEqual(getScoutCapSpawns(120, 145, db), [])
  assert.deepEqual(getScoutCapSpawns(120, 145, db, 300), [])
  assert.deepEqual(getScoutCapSpawns(120, 145, db, 301), [['old_plane', 1]])
  assert.deepEqual(getScoutTeamRows(['=TEST='], 120, 145, db, 300), [])
  assert.equal(getScoutPlayerRows(['11'], 120, 145, db, 301)[0]?.vehicle, null)
  assert.deepEqual(getScoutAnonymousPlayers(['=TEST='], 120, db, 300), [])
  assert.deepEqual(getScoutAnonymousPlayers(['=TEST='], 120, db, 301), [{ userId: '10', nick: 'Player', lastSeen: 120 }])
})

test('position history selects the exact mission and only finished, committed replays', () => {
  using db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE battles (session_id TEXT PRIMARY KEY, mission_settings TEXT, mission_name TEXT, level TEXT,
      game_mode TEXT, start_time INTEGER, duration_sec INTEGER, ingested_at INTEGER);
    CREATE TABLE battle_players (session_id TEXT, user_id TEXT, team INTEGER, squad_id INTEGER, clan_tag TEXT,
      vehicle TEXT, nick TEXT, bot_user_id TEXT, slot_nick TEXT);
    CREATE TABLE battle_events (session_id TEXT PRIMARY KEY, events_blob BLOB);
  `)
  const insert = db.prepare('INSERT INTO battles VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const mission = 'gamedata/missions/finland_dom.blk'
  const add = (id: string, start: number, duration: number, commit: number, path = mission, mode = 'realistic') =>
    insert.run(id, path, '[Domination] Finland', 'levels/avg_finland.bin', mode, start, duration, commit)
  add('good', 100, 25, 130)
  add('old', 90, 20, 115)
  add('unfinished', 125, 110, 129)
  add('unavailable', 110, 20, 230)
  add('other-variant', 100, 25, 130, 'gamedata/missions/finland_conq.blk')
  add('other-mode', 105, 25, 135, mission, 'arcade')
  assert.equal(getScoutMissionCatalog(db).length, 2)
  assert.deepEqual(getScoutPositionBattles(mission, 200, 1, db), [{ sessionId: 'good', startTime: 100, availableAt: 130 }])
  assert.deepEqual(getScoutPositionBattles(mission, 200, 10, db).map(battle => battle.sessionId), ['good', 'old'])
  db.exec(`
    INSERT INTO battle_events VALUES ('good', x'00ff');
    INSERT INTO battle_players VALUES ('good', '12', 1, 4096, 'TEST', 'tank', 'Player', NULL, NULL);
    INSERT INTO battle_players VALUES ('good', '13', 2, 1, '', 'tank', 'Other', NULL, NULL);
  `)
  const read = scoutPositionReplayReader(db)
  assert.equal(read('old'), null)
  assert.deepEqual(Array.from(read('good')!.blob), [0, 255])
  assert.deepEqual(read('good')!.roster.map(player => player.userId), ['12'])
})
