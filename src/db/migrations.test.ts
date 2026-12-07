import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { normalizePlayerSearchKey } from '../nick-search.js'
import {
  DB_SCHEMA_VERSION,
  closeDb,
  getBattleIngestState,
  getBotState,
  getIngestStats,
  getLatestPlayerExternalSnapshot,
  getPendingBattleItems,
  initDb,
  markBattleIngest,
  queueGroundTrackRepairs,
  runDbMigrations,
  saveAnalysis,
  saveItems,
  savePlayerExternalSnapshot,
  type DbMigration,
} from './index.js'

function userVersion(database: DatabaseSync): number {
  return (database.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
}

function tableExists(database: DatabaseSync, table: string): boolean {
  return database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) !== undefined
}

test('initDb ставит schema version и повторный запуск идемпотентен', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-clean-'))
  const dbPath = path.join(root, 'clean.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()

    const created = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(created), DB_SCHEMA_VERSION)
      assert.equal(
        created
          .prepare("SELECT 1 FROM pragma_table_info('battle_players') WHERE name = 'nick_search'")
          .get() !== undefined,
        true,
      )
      assert.equal(
        created
          .prepare("SELECT 1 FROM pragma_table_info('battles') WHERE name = 'air_unit_count'")
          .get() !== undefined,
        true,
      )
      assert.equal(
        created
          .prepare("SELECT 1 FROM pragma_table_info('battles') WHERE name = 'chat_count'")
          .get() !== undefined,
        true,
      )
      assert.equal(
        created
          .prepare("SELECT 1 FROM pragma_table_info('announce_state') WHERE name = 'message_id'")
          .get() !== undefined,
        true,
      )
    } finally {
      created.close()
    }

    initDb(dbPath)
    closeDb()

    const reopened = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(reopened), DB_SCHEMA_VERSION)
    } finally {
      reopened.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('migration runner фиксирует только полностью выполненные версии', () => {
  const database = new DatabaseSync(':memory:')
  const migrations: readonly DbMigration[] = [
    {
      version: 1,
      apply(db) {
        db.exec('CREATE TABLE stable_marker (value INTEGER NOT NULL)')
      },
    },
    {
      version: 2,
      apply(db) {
        db.exec('CREATE TABLE rolled_back_marker (value INTEGER NOT NULL)')
        throw new Error('ожидаемая ошибка migration fixture')
      },
    },
  ]
  try {
    assert.throws(() => runDbMigrations(database, migrations), /миграцию SQLite v2/)
    assert.equal(userVersion(database), 1)
    assert.equal(tableExists(database, 'stable_marker'), true)
    assert.equal(tableExists(database, 'rolled_back_marker'), false)
  } finally {
    database.close()
  }
})

test('migration runner отклоняет более новую неизвестную schema version', () => {
  const database = new DatabaseSync(':memory:')
  try {
    database.exec('PRAGMA user_version = 3')
    assert.throws(
      () => runDbMigrations(database, [{ version: 1, apply() {} }]),
      /новее поддерживаемой 1/,
    )
    assert.equal(userVersion(database), 3)
  } finally {
    database.close()
  }
})

test('migration runner не проглатывает блокировку конкурентного writer', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-lock-'))
  const dbPath = path.join(root, 'locked.db')
  const blocker = new DatabaseSync(dbPath)
  const contender = new DatabaseSync(dbPath)
  try {
    contender.exec('PRAGMA busy_timeout = 25')
    blocker.exec('BEGIN IMMEDIATE')
    assert.throws(
      () =>
        runDbMigrations(contender, [
          {
            version: 1,
            apply(db) {
              db.exec('CREATE TABLE must_not_exist (value INTEGER NOT NULL)')
            },
          },
        ]),
      /миграцию SQLite v1/,
    )
    assert.equal(userVersion(contender), 0)
    blocker.exec('ROLLBACK')
    assert.equal(tableExists(contender, 'must_not_exist'), false)
  } finally {
    try {
      blocker.exec('ROLLBACK')
    } catch {
      // Transaction уже завершена.
    }
    contender.close()
    blocker.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('migrations v1–v5 and v10 bring the oldest table shapes up to date and fill the new columns', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v1-'))
  const dbPath = path.join(root, 'v0.db')
  const columns = (database: DatabaseSync, table: string): string[] =>
    (database.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name)
  try {
    // user_version 0: the tables as July 2026 wrote them, before the columns v1–v4 and v10 add.
    const legacy = new DatabaseSync(dbPath)
    legacy.exec(`
      CREATE TABLE battles (
        session_id TEXT PRIMARY KEY, mission_name TEXT NOT NULL, level TEXT NOT NULL, game_mode TEXT,
        battle_type TEXT, environment TEXT, status TEXT, start_time INTEGER NOT NULL,
        end_time_ms INTEGER NOT NULL DEFAULT 0, team_won INTEGER NOT NULL DEFAULT 0, events_blob BLOB,
        ingested_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE TABLE battle_players (
        session_id TEXT NOT NULL, user_id TEXT NOT NULL, nick TEXT NOT NULL, clan_tag TEXT NOT NULL DEFAULT '',
        team INTEGER NOT NULL, kills INTEGER NOT NULL DEFAULT 0, ground_kills INTEGER NOT NULL DEFAULT 0,
        naval_kills INTEGER NOT NULL DEFAULT 0, ai_kills INTEGER NOT NULL DEFAULT 0,
        ai_ground_kills INTEGER NOT NULL DEFAULT 0, assists INTEGER NOT NULL DEFAULT 0,
        deaths INTEGER NOT NULL DEFAULT 0, capture_zone INTEGER NOT NULL DEFAULT 0,
        damage_zone INTEGER NOT NULL DEFAULT 0, score INTEGER NOT NULL DEFAULT 0,
        award_damage INTEGER NOT NULL DEFAULT 0, team_kills INTEGER NOT NULL DEFAULT 0,
        squad_id INTEGER NOT NULL DEFAULT -1, vehicle TEXT, vehicles TEXT NOT NULL DEFAULT '[]',
        disconnected INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (session_id, user_id)
      );
      CREATE TABLE battle_chat (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, time_ms INTEGER NOT NULL,
        sender TEXT NOT NULL, channel INTEGER NOT NULL, message TEXT NOT NULL
      );
      CREATE TABLE clan_rating_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT, clan_tag TEXT NOT NULL, nick TEXT NOT NULL,
        rating INTEGER NOT NULL, seen_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE TABLE voice_presence (
        guild_id TEXT NOT NULL, guild_name TEXT NOT NULL, channel_id TEXT NOT NULL, channel_name TEXT NOT NULL,
        user_id TEXT NOT NULL, display_name TEXT NOT NULL, wt_nick TEXT NOT NULL,
        joined_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY (guild_id, user_id)
      );
      CREATE TABLE player_identities (
        id INTEGER PRIMARY KEY AUTOINCREMENT, wt_user_id TEXT, canonical_nick TEXT NOT NULL, platform TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE TABLE player_identity_aliases (
        identity_id INTEGER NOT NULL, source TEXT NOT NULL, external_id TEXT, nick TEXT NOT NULL,
        nick_base TEXT NOT NULL, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
        match_method TEXT NOT NULL, match_confidence TEXT NOT NULL,
        PRIMARY KEY (identity_id, source, external_id, nick)
      );
      CREATE TABLE player_external_totals (
        snapshot_id INTEGER NOT NULL, game_type TEXT, mode TEXT, category TEXT, battles INTEGER,
        victories INTEGER, defeats INTEGER, time_played_sec INTEGER, respawns INTEGER,
        air_kills INTEGER, ground_kills INTEGER, naval_kills INTEGER
      );
      CREATE TABLE clan_roster (
        clan_tag TEXT NOT NULL, nick TEXT NOT NULL, PRIMARY KEY (clan_tag, nick)
      );
      CREATE TABLE announce_state (
        item_id INTEGER PRIMARY KEY, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        error TEXT, updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
      CREATE TABLE clans (tag TEXT PRIMARY KEY, name TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT (unixepoch()));
      CREATE TABLE clan_rating_history (
        clan_core TEXT NOT NULL, captured_at INTEGER NOT NULL, rating INTEGER NOT NULL,
        PRIMARY KEY (clan_core, captured_at)
      ) WITHOUT ROWID;

      INSERT INTO battles (session_id, mission_name, level, start_time, team_won, events_blob)
        VALUES ('497563820012345678', 'm', 'l', 1000, 1, x'1f8b');
      INSERT INTO battle_players (session_id, user_id, nick, clan_tag, team)
        VALUES ('497563820012345678', '11', 'Ægir_X@psn', 'TAG', 1), ('497563820012345678', '12', 'Plain', 'TAG', 2);
      INSERT INTO battle_chat (session_id, time_ms, sender, channel, message)
        VALUES ('497563820012345678', 1, 'Plain', 2, 'gl'), ('497563820012345678', 2, 'Plain', 9, 'odd');
      INSERT INTO clan_rating_snapshots (clan_tag, nick, rating) VALUES ('TAG', 'Ace@live', 1500);
      INSERT INTO voice_presence (guild_id, guild_name, channel_id, channel_name, user_id, display_name, wt_nick)
        VALUES ('g', 'G', 'c', 'C', 'u', 'Ace (Ace)', 'Ace@epic');
      INSERT INTO player_identities (canonical_nick) VALUES ('ÆGIR_X');
      INSERT INTO player_identity_aliases (identity_id, source, external_id, nick, nick_base, first_seen_at, last_seen_at, match_method, match_confidence)
        VALUES (1, 'replay', '11', 'ÆGIR_X', 'ÆGIR_X', 1, 2, 'user_id', 'high');
      INSERT INTO clan_roster (clan_tag, nick) VALUES ('TAG', 'Ace');
      INSERT INTO announce_state (item_id, status, attempts) VALUES (7, 'ok', 1);
      INSERT INTO clans (tag, name) VALUES ('TAG', 'Tag squadron');
      INSERT INTO clan_rating_history (clan_core, captured_at, rating) VALUES ('TAG', 100, 1200);
    `)
    legacy.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      // v1: search keys and base nicks without the platform suffix.
      assert.deepEqual(
        migrated.prepare('SELECT user_id, nick_base, nick_search, slot, title, auto_squad FROM battle_players ORDER BY user_id').all()
          .map((row) => ({ ...row })),
        [
          { user_id: '11', nick_base: 'Ægir_X', nick_search: normalizePlayerSearchKey('Ægir_X@psn'), slot: null, title: null, auto_squad: null },
          { user_id: '12', nick_base: 'Plain', nick_search: normalizePlayerSearchKey('Plain'), slot: null, title: null, auto_squad: null },
        ],
      )
      assert.deepEqual(
        migrated.prepare('SELECT channel, channel_valid FROM battle_chat ORDER BY time_ms').all().map((row) => ({ ...row })),
        [{ channel: 2, channel_valid: 1 }, { channel: 9, channel_valid: 0 }],
      )
      assert.equal((migrated.prepare('SELECT nick_base FROM clan_rating_snapshots').get() as { nick_base: string }).nick_base, 'Ace')
      assert.equal((migrated.prepare('SELECT wt_nick_base FROM voice_presence').get() as { wt_nick_base: string }).wt_nick_base, 'Ace')
      assert.equal(
        (migrated.prepare('SELECT canonical_nick_search FROM player_identities').get() as { canonical_nick_search: string }).canonical_nick_search,
        normalizePlayerSearchKey('ÆGIR_X'),
      )
      assert.equal(
        (migrated.prepare('SELECT nick_search FROM player_identity_aliases').get() as { nick_search: string }).nick_search,
        normalizePlayerSearchKey('ÆGIR_X'),
      )
      assert.ok(columns(migrated, 'player_external_totals').includes('deaths'))
      // The roster keyed by the tag's core replaces the old one, which v1 cannot convert.
      assert.ok(columns(migrated, 'clan_roster').includes('clan_core'))
      assert.equal((migrated.prepare('SELECT COUNT(*) AS n FROM clan_roster').get() as { n: number }).n, 0)
      // v1–v3 battle columns, then v17's compact table with the blob moved out.
      assert.deepEqual(
        { ...migrated.prepare(`
          SELECT session_hex, duration_sec, player_count, kill_count, game_version, mission_settings,
                 air_unit_count, chat_count, team_won
          FROM battles`).get() },
        {
          session_hex: BigInt('497563820012345678').toString(16).padStart(16, '0'),
          duration_sec: 0,
          player_count: 0,
          kill_count: 0,
          game_version: null,
          mission_settings: null,
          air_unit_count: null,
          chat_count: null,
          team_won: 1,
        },
      )
      assert.equal(columns(migrated, 'battles').includes('events_blob'), false)
      assert.equal((migrated.prepare('SELECT COUNT(*) AS n FROM battle_events').get() as { n: number }).n, 1)
      // v4: the announcement keeps its state and gets the message column.
      assert.deepEqual(
        { ...migrated.prepare('SELECT item_id, status, attempts, message_id FROM announce_state').get() },
        { item_id: 7, status: 'ok', attempts: 1, message_id: null },
      )
      // v8/v10: the squadron's official statistics, the old history row kept.
      for (const column of ['rating', 'position', 'air_kills', 'ground_kills', 'deaths', 'flight_time', 'activity', 'region', 'clan_type', 'founded_at', 'slogan', 'rewards']) {
        assert.ok(columns(migrated, 'clans').includes(column), `clans.${column}`)
      }
      assert.deepEqual(
        { ...migrated.prepare('SELECT clan_core, captured_at, rating, battles, wins, air_kills, ground_kills, deaths FROM clan_rating_history').get() },
        { clan_core: 'TAG', captured_at: 100, rating: 1200, battles: null, wins: null, air_kills: null, ground_kills: null, deaths: null },
      )
      const indexes = new Set((migrated.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((row) => row.name))
      for (const name of [
        'idx_player_identities_nick_search', 'idx_player_aliases_nick_search', 'idx_bp_nick_search', 'idx_snapshots_nick_base',
        'idx_voice_nick_base', 'idx_bp_nick_base', 'idx_battles_session_hex', 'idx_battles_metrics', 'idx_battles_start',
      ]) {
        assert.ok(indexes.has(name), name)
      }
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('миграции v6–v7 ставят в очередь бои 2.59, разобранные до исправления', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v6-'))
  const dbPath = path.join(root, 'v6.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    const database = new DatabaseSync(dbPath)
    const battle = database.prepare(`
      INSERT INTO battles (session_id, session_hex, mission_name, level, start_time, duration_sec, game_version, kill_count)
      VALUES (?, ?, 'm', 'l', 1, 1, ?, ?)
    `)
    const ingest = database.prepare(`INSERT INTO battle_ingest (session_id, status, attempts) VALUES (?, ?, 1)`)
    battle.run('1', '01', '2.59.0.28', 0); ingest.run('1', 'ok')
    battle.run('2', '02', '2.59.0.28', 7); ingest.run('2', 'ok')
    battle.run('3', '03', '2.57.1.60', 0); ingest.run('3', 'ok')
    battle.run('4', '04', '2.59.0.28', 0); ingest.run('4', 'expired')
    database.exec('PRAGMA user_version = 5')
    database.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      const left = (migrated.prepare('SELECT session_id FROM battle_ingest ORDER BY session_id').all() as { session_id: string }[])
        .map((row) => row.session_id)
      // 1 и 2 (2.59, ok) — в очередь; 3 (2.57) и 4 (expired) не трогаются.
      assert.deepEqual(left, ['3', '4'])
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('миграция v8 добавляет в словарь кланов официальную статистику лидерборда', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v8-'))
  const dbPath = path.join(root, 'v8.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    // Схема v7: словарь только «тег → имя», истории рейтинга нет.
    const database = new DatabaseSync(dbPath)
    database.exec(`
      DROP TABLE clan_rating_history;
      ALTER TABLE clans DROP COLUMN rating;
      ALTER TABLE clans DROP COLUMN position;
      ALTER TABLE clans DROP COLUMN members;
      ALTER TABLE clans DROP COLUMN battles;
      ALTER TABLE clans DROP COLUMN wins;
      ALTER TABLE clans DROP COLUMN rating_at;
      INSERT INTO clans (tag, name) VALUES ('[AVR]', 'AVANGARD');
      PRAGMA user_version = 7;
    `)
    database.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      const columns = (migrated.prepare("SELECT name FROM pragma_table_info('clans')").all() as { name: string }[])
        .map((row) => row.name)
      for (const column of ['rating', 'position', 'members', 'battles', 'wins', 'rating_at']) {
        assert.ok(columns.includes(column), `в clans нет колонки ${column}`)
      }
      assert.equal(tableExists(migrated, 'clan_rating_history'), true)
      assert.deepEqual(
        { ...(migrated.prepare('SELECT tag, name, rating, rating_at FROM clans').get() as object) },
        { tag: '[AVR]', name: 'AVANGARD', rating: null, rating_at: null },
      )
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('миграция v9 удаляет обрезанные бои и фантомных ботов вне состава Replay API', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v9-'))
  const dbPath = path.join(root, 'v9.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    const database = new DatabaseSync(dbPath)
    const item = database.prepare(`
      INSERT INTO items (source, external_id, title, data, content_hash) VALUES ('wt-replays', ?, 't', ?, ?)
    `)
    const battle = database.prepare(`
      INSERT INTO battles (session_id, session_hex, mission_name, level, start_time, duration_sec, team_won, player_count)
      VALUES (?, ?, 'm', 'l', 1000, ?, ?, ?)
    `)
    const player = database.prepare(`
      INSERT INTO battle_players (session_id, user_id, nick, nick_base, nick_search, team, vehicle, vehicles, disconnected)
      VALUES (?, ?, ?, ?3, lower(?3), 1, ?, ?, ?)
    `)
    const ingest = database.prepare(`INSERT INTO battle_ingest (session_id, status, attempts) VALUES (?, 'ok', 1)`)
    const roster = (ids: string[]) => JSON.stringify({ startTime: 1000, endTime: 1700, players: { team_1: ids.map((userId) => ({ userId, name: userId, fakeName: '' })), team_2: [] } })
    // 1 — разобран на 95 с из 700 без победителя: удаляется целиком.
    item.run('1', roster(['501']), 'h1'); battle.run('1', '01', 95, 0, 1); ingest.run('1')
    player.run('1', '501', 'Pilot', 'tank', '["tank"]', 0)
    // 2 — полный бой: фантом -10 вне состава удаляется, бот -11 из состава остаётся.
    item.run('2', roster(['501', '-11']), 'h2'); battle.run('2', '02', 695, 1, 3); ingest.run('2')
    player.run('2', '501', 'Pilot', 'tank', '["tank"]', 0)
    player.run('2', '-10', 'coop/Bot1', null, '[]', 1)
    player.run('2', '-11', 'coop/Bot2', null, '[]', 1)
    database.exec('PRAGMA user_version = 8')
    database.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      assert.equal(migrated.prepare("SELECT COUNT(*) AS n FROM battles WHERE session_id = '1'").get()?.['n'], 0)
      assert.equal(migrated.prepare("SELECT COUNT(*) AS n FROM battle_players WHERE session_id = '1'").get()?.['n'], 0)
      assert.equal(migrated.prepare("SELECT status FROM battle_ingest WHERE session_id = '1'").get()?.['status'], 'expired')
      const left = (migrated.prepare("SELECT user_id FROM battle_players WHERE session_id = '2' ORDER BY user_id").all() as { user_id: string }[])
        .map((row) => row.user_id)
      assert.deepEqual(left, ['-11', '501'])
      assert.equal(migrated.prepare("SELECT player_count FROM battles WHERE session_id = '2'").get()?.['player_count'], 2)
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('миграция v11 возвращает в очередь свежие бои, ставшие expired из-за 404 части', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v11-'))
  const dbPath = path.join(root, 'v11.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    const database = new DatabaseSync(dbPath)
    const ingest = database.prepare(`
      INSERT INTO battle_ingest (session_id, status, attempts, error, updated_at)
      VALUES (?, ?, 1, ?, unixepoch() - ?)
    `)
    const part404 = 'HTTP 404 при скачивании wt-game-replays.warthunder.com/0a/0001.wrpl'
    ingest.run('1', 'expired', part404, 3_600)
    ingest.run('2', 'expired', 'HTTP 410 при скачивании wt-game-replays.warthunder.com/0b/0002.wrpl', 86_400)
    // Старше двух недель: части уже ушли с CDN.
    ingest.run('3', 'expired', part404, 20 * 86_400)
    ingest.run('4', 'expired', 'реплей разобран не полностью, части ушли с CDN', 3_600)
    ingest.run('5', 'expired', part404, 3_600)
    ingest.run('6', 'ok', null, 3_600)
    database.prepare(`
      INSERT INTO battles (session_id, session_hex, mission_name, level, start_time, duration_sec)
      VALUES ('5', '05', 'm', 'l', 1, 1)
    `).run()
    database.exec('PRAGMA user_version = 10')
    database.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      const left = (migrated.prepare('SELECT session_id FROM battle_ingest ORDER BY session_id').all() as { session_id: string }[])
        .map((row) => row.session_id)
      // 1 и 2 — в очередь; 3 (старый), 4 (другая причина), 5 (бой есть) и 6 (ok) не трогаются.
      assert.deepEqual(left, ['3', '4', '5', '6'])
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('миграция v12 переразбирает свежие бои, записанные без финальных итогов', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v12-'))
  const dbPath = path.join(root, 'v12.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    const database = new DatabaseSync(dbPath)
    const battle = database.prepare(`
      INSERT INTO battles (session_id, session_hex, mission_name, level, status, start_time, duration_sec)
      VALUES (?, ?, 'm', 'l', ?, unixepoch() - ?, ?)
    `)
    const ingest = database.prepare(`INSERT INTO battle_ingest (session_id, status, attempts) VALUES (?, ?, 1)`)
    battle.run('1', '01', null, 86_400, 95); ingest.run('1', 'ok')
    battle.run('2', '02', '', 3_600, 96); ingest.run('2', 'ok')
    // Финальные итоги и победитель есть — бой верен.
    battle.run('3', '03', 'success', 3_600, 600); ingest.run('3', 'ok')
    database.prepare("UPDATE battles SET team_won = 1 WHERE session_id = '3'").run()
    // Старше двух недель: частей на CDN уже нет, переразбирать нечем.
    battle.run('4', '04', null, 20 * 86_400, 95); ingest.run('4', 'ok')
    database.exec('PRAGMA user_version = 11')
    database.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      const left = (migrated.prepare('SELECT session_id FROM battle_ingest ORDER BY session_id').all() as { session_id: string }[])
        .map((row) => row.session_id)
      // 1 и 2 — в очередь; 3 (итоги есть) и 4 (старый) не трогаются.
      assert.deepEqual(left, ['3', '4'])
      // Строки боя остаются до переразбора: persist заменит их целиком.
      assert.equal((migrated.prepare('SELECT COUNT(*) AS n FROM battles').get() as { n: number }).n, 4)
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('миграция v13 возвращает в очередь бои, ошибочно ставшие expired без финальных итогов', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v13-'))
  const dbPath = path.join(root, 'v13.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    const database = new DatabaseSync(dbPath)
    const battle = database.prepare(`
      INSERT INTO battles (session_id, session_hex, mission_name, level, status, start_time, duration_sec)
      VALUES (?, ?, 'm', 'l', ?, unixepoch() - ?, 95)
    `)
    const ingest = database.prepare(`
      INSERT INTO battle_ingest (session_id, status, attempts, error, updated_at)
      VALUES (?, ?, 1, ?, unixepoch() - ?)
    `)
    const incomplete = 'в частях реплея только промежуточные итоги боя (95 с)'
    battle.run('1', '01', null, 86_400); ingest.run('1', 'expired', incomplete, 3_600)
    // Другая причина expired, ok-бой и бой старше двух недель не трогаются.
    battle.run('2', '02', null, 86_400); ingest.run('2', 'expired', 'HTTP 404 при скачивании cdn/0a/0001.wrpl', 3_600)
    battle.run('3', '03', 'success', 86_400); ingest.run('3', 'ok', null, 3_600)
    database.prepare("UPDATE battles SET team_won = 1 WHERE session_id = '3'").run()
    battle.run('4', '04', null, 20 * 86_400); ingest.run('4', 'expired', incomplete, 19 * 86_400)
    database.exec('PRAGMA user_version = 12')
    database.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      const left = (migrated.prepare('SELECT session_id FROM battle_ingest ORDER BY session_id').all() as { session_id: string }[])
        .map((row) => row.session_id)
      assert.deepEqual(left, ['2', '3', '4'])
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('миграция v14 переразбирает бои без исхода, отброшенные как недописанные', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v14-'))
  const dbPath = path.join(root, 'v14.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    const database = new DatabaseSync(dbPath)
    const ingest = database.prepare(`
      INSERT INTO battle_ingest (session_id, status, attempts, error, updated_at)
      VALUES (?, ?, 1, ?, unixepoch() - ?)
    `)
    const incomplete = 'в частях реплея только промежуточные итоги боя (1513 с)'
    ingest.run('1', 'expired', incomplete, 3_600)
    // Давно отброшенный, другая причина и ok не трогаются.
    ingest.run('2', 'expired', incomplete, 20 * 86_400)
    ingest.run('3', 'expired', 'HTTP 404 при скачивании cdn/0a/0001.wrpl', 3_600)
    ingest.run('4', 'ok', null, 3_600)
    database.exec('PRAGMA user_version = 13')
    database.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      const left = (migrated.prepare('SELECT session_id FROM battle_ingest ORDER BY session_id').all() as { session_id: string }[])
        .map((row) => row.session_id)
      assert.deepEqual(left, ['2', '3', '4'])
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('миграция v15 добавляет поля сборщика: профиль клана, детали ростера и нации игрока', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v15-'))
  const dbPath = path.join(root, 'v15.db')
  const clanColumns = ['clan_id', 'description', 'announcement', 'requirements', 'status', 'auto_accept', 'plain_tag', 'regalia']
  const rosterColumns = ['role', 'joined_at', 'activity']
  const columns = (database: DatabaseSync, table: string) =>
    (database.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name)
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    // Схема v14: без новых колонок и без таблицы наций.
    const database = new DatabaseSync(dbPath)
    database.exec('DROP INDEX IF EXISTS idx_clans_clan_id')
    for (const column of clanColumns) database.exec(`ALTER TABLE clans DROP COLUMN ${column}`)
    for (const column of rosterColumns) database.exec(`ALTER TABLE clan_roster DROP COLUMN ${column}`)
    database.exec('DROP TABLE player_external_countries')
    database.exec("INSERT INTO clan_roster (clan_core, nick, last_present_at) VALUES ('avr', 'One', 1)")
    database.exec('PRAGMA user_version = 14')
    database.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      for (const column of clanColumns) assert.ok(columns(migrated, 'clans').includes(column), column)
      for (const column of rosterColumns) assert.ok(columns(migrated, 'clan_roster').includes(column), column)
      assert.deepEqual(columns(migrated, 'player_external_countries'), [
        'snapshot_id', 'country', 'vehicles', 'elite_vehicles', 'medals',
      ])
      assert.deepEqual(migrated.prepare('SELECT nick, role FROM clan_roster').all().map((row) => ({ ...row })), [
        { nick: 'One', role: null },
      ])
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('миграция v16 достаёт сведения об аккаунте из сохранённых снимков', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v16-'))
  const dbPath = path.join(root, 'v16.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    const database = new DatabaseSync(dbPath)
    database.exec('ALTER TABLE player_external_snapshots DROP COLUMN account_json')
    database.exec("INSERT INTO player_identities (id, wt_user_id, canonical_nick, canonical_nick_search) VALUES (1, '501', 'Pilot', 'pilot')")
    const snapshot = database.prepare(`
      INSERT INTO player_external_snapshots (
        identity_id, source, source_player_id, nick, fetched_at, last_checked_at, status, raw_json, parser_version
      ) VALUES (1, ?, '501', 'Pilot', ?, ?, 'ok', ?, 'old')
    `)
    const statShark = {
      profile: {
        Basics: { level: 100, title: 'The Old Guard' },
        Misc: {
          registerDay: 1_373_452_206,
          lastDayOnline: 1_790_650_800,
          SquadronHistory: [{ ClanID: 1_095_692, ClanTag: '═CH68║', Date: '2026-03-10 02:16:21' }],
          NameHistory: [{ IGN: 'Pilot', Date: '2026-03-10 02:16:21' }],
        },
        Profile: {
          Leaderboard: {
            historical: { value_total: { each_player_victories: { value_total: 22_259, idx: 3_777 } } },
            air_arcade: true,
          },
        },
      },
    }
    // Старый снимок и свежий: заполняется только последний успешный.
    snapshot.run('statshark', 100, 100, JSON.stringify({ profile: { Basics: { level: 1 } } }))
    snapshot.run('statshark', 200, 200, JSON.stringify(statShark))
    snapshot.run('official-profile', 200, 200, JSON.stringify({ nick: 'Pilot', level: 99, registrationDate: '10.07.2013', sections: [] }))
    database.exec('PRAGMA user_version = 15')
    database.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const rows = migrated
        .prepare('SELECT source, fetched_at, account_json FROM player_external_snapshots ORDER BY id')
        .all() as { source: string; fetched_at: number; account_json: string | null }[]
      assert.equal(rows[0]?.account_json, null, 'старый снимок не трогаем')
      const account = JSON.parse(rows[1]?.account_json ?? 'null') as Record<string, unknown>
      assert.equal(account['level'], 100)
      assert.equal(account['registeredAt'], 1_373_452_206)
      assert.deepEqual(account['squadrons'], [{ clanId: 1_095_692, tag: '═CH68║', seenAt: 1_773_108_981 }])
      assert.deepEqual(account['ranks'], [{ mode: 'historical', metric: 'victories', value: 22_259, place: 3_778 }])
      const official = JSON.parse(rows[2]?.account_json ?? 'null') as Record<string, unknown>
      assert.equal(official['level'], 99)
      assert.equal(official['registeredAt'], 1_373_414_400)
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('миграция v17 выносит блобы событий из battles и чистит индексы', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v17-'))
  const dbPath = path.join(root, 'v17.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    // Раскладка боевой базы до v17: блоб в середине строки (старые колонки
    // добавлялись через ALTER после него), rowid-таблица и прежние индексы.
    const database = new DatabaseSync(dbPath)
    database.exec(`
      DROP TABLE battles;
      DROP TABLE battle_events;
      CREATE TABLE battles (
        session_id TEXT PRIMARY KEY, session_hex TEXT NOT NULL, mission_name TEXT NOT NULL, level TEXT NOT NULL,
        game_mode TEXT, battle_type TEXT, environment TEXT, status TEXT, start_time INTEGER NOT NULL,
        duration_sec INTEGER NOT NULL, end_time_ms INTEGER NOT NULL DEFAULT 0, team_won INTEGER NOT NULL DEFAULT 0,
        game_version TEXT, player_count INTEGER NOT NULL DEFAULT 0, kill_count INTEGER NOT NULL DEFAULT 0,
        events_blob BLOB, ingested_at INTEGER NOT NULL DEFAULT (unixepoch()),
        mission_settings TEXT, air_unit_count INTEGER, chat_count INTEGER
      );
      CREATE INDEX idx_battles_start ON battles (start_time DESC);
      CREATE INDEX idx_bp_nick ON battle_players (nick);
      CREATE INDEX idx_bp_nick_nocase ON battle_players (nick COLLATE NOCASE, user_id);
      CREATE INDEX idx_bp_clan ON battle_players (clan_tag);
      DROP INDEX idx_snapshots_clan_latest;
      CREATE INDEX idx_snapshots_clan_nick ON clan_rating_snapshots (clan_tag, nick, id DESC);
      CREATE INDEX idx_snapshots_clan_cover ON clan_rating_snapshots (clan_tag, nick, id DESC, rating);
      INSERT INTO battles (
        session_id, session_hex, mission_name, level, start_time, duration_sec, team_won, kill_count,
        events_blob, ingested_at, mission_settings, air_unit_count, chat_count
      ) VALUES
        ('100', '', 'm1', 'l1', 1000, 600, 1, 7, x'1f8b0102', 5, 'levels/a.blk', 3, 2),
        ('200', 'c8', 'm2', 'l2', 2000, 700, 2, 0, NULL, 6, NULL, NULL, NULL);
    `)
    database.exec('PRAGMA user_version = 16')
    database.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      const columns = (migrated.prepare('PRAGMA table_info(battles)').all() as { name: string }[]).map((row) => row.name)
      assert.ok(!columns.includes('events_blob'), 'events_blob ушёл из battles')
      const ddl = (migrated.prepare("SELECT sql FROM sqlite_master WHERE name = 'battles'").get() as { sql: string }).sql
      assert.match(ddl, /WITHOUT ROWID/)
      assert.deepEqual(
        migrated.prepare('SELECT session_id, session_hex, kill_count, ingested_at, mission_settings, air_unit_count, chat_count FROM battles ORDER BY session_id').all().map((row) => ({ ...row })),
        [
          { session_id: '100', session_hex: '0000000000000064', kill_count: 7, ingested_at: 5, mission_settings: 'levels/a.blk', air_unit_count: 3, chat_count: 2 },
          { session_id: '200', session_hex: 'c8', kill_count: 0, ingested_at: 6, mission_settings: null, air_unit_count: null, chat_count: null },
        ],
      )
      const events = migrated.prepare('SELECT session_id, hex(events_blob) AS blob FROM battle_events').all().map((row) => ({ ...row }))
      assert.deepEqual(events, [{ session_id: '100', blob: '1F8B0102' }], 'бой без блоба в battle_events не попадает')
      const indexes = new Set((migrated.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((row) => row.name))
      for (const name of ['idx_battles_start', 'idx_battles_session_hex', 'idx_battles_metrics', 'idx_snapshots_clan_latest']) {
        assert.ok(indexes.has(name), `${name} создан`)
      }
      for (const name of ['idx_bp_clan', 'idx_bp_nick', 'idx_bp_nick_nocase', 'idx_snapshots_clan_nick', 'idx_snapshots_clan_cover']) {
        assert.ok(!indexes.has(name), `${name} удалён`)
      }
      assert.ok(tableExists(migrated, 'sqlite_stat1'), 'ANALYZE собрал статистику')
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('миграция v18 чинит данные SQL и возвращает в очередь свежие бои, которым поможет разбор заново', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v18-'))
  const dbPath = path.join(root, 'v18.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    const database = new DatabaseSync(dbPath)
    const now = Math.floor(Date.now() / 1_000)
    const day = 86_400
    database.exec(`
      CREATE TABLE clan_poll_log (id INTEGER PRIMARY KEY AUTOINCREMENT, clan_tag TEXT NOT NULL, polled_at INTEGER NOT NULL DEFAULT (unixepoch()));
      CREATE INDEX idx_poll_log_clan ON clan_poll_log (clan_tag, polled_at DESC);
      INSERT INTO clan_poll_log (clan_tag) VALUES ('=A=');
      CREATE INDEX idx_items_updated ON items (updated_at DESC, id DESC);
      INSERT INTO player_identities (id, wt_user_id, canonical_nick, canonical_nick_search) VALUES (1, '5', 'Nick', 'nick');
    `)
    const snapshot = database.prepare(`
      INSERT INTO player_external_snapshots (id, identity_id, source, nick, fetched_at, last_checked_at, status, parser_version)
      VALUES (?, 1, ?, 'Nick', 1, 1, ?, ?)
    `)
    snapshot.run(1, 'thunderinsights', 'error', 'thunderinsights-v1')
    snapshot.run(2, 'statshark', 'ok', 'statshark-v3')
    database.prepare('INSERT INTO player_external_totals (snapshot_id, battles) VALUES (?, 10)').run(2)
    database.prepare('INSERT INTO player_external_totals (snapshot_id, battles) VALUES (?, 1)').run(1)

    const battle = database.prepare(`
      INSERT INTO battles (session_id, session_hex, mission_name, level, start_time, duration_sec, team_won)
      VALUES (?, ?, 'm', 'l', ?, ?, ?)
    `)
    battle.run('1', '01', now - 70 * day, 177.0424041748047, 1) // дробная длительность, старый
    battle.run('20', '14', now - 3 * day, 600, 0) // свежий: итоги есть, победителя нет
    battle.run('24', '18', now - 3 * day, 1_513, 0) // свежая ничья по времени: статуса нет
    battle.run('21', '15', now - 3 * day, 600, 2) // свежий с обрезанным длинным сообщением
    battle.run('22', '16', now - 3 * day, 600, 1) // свежий без ошибок
    battle.run('23', '17', now - 30 * day, 600, 0) // без победителя, но части уже ушли с CDN
    database.exec("UPDATE battles SET status = 'success' WHERE session_id <> '24'")
    database.prepare(`INSERT INTO battle_chat (session_id, time_ms, sender, channel, channel_valid, message) VALUES ('21', 1, 's', 102, 0, char(1) || 'x')`).run()
    const item = database.prepare(`INSERT INTO items (source, external_id, title, data, content_hash) VALUES ('wt-replays', ?, 't', ?, 'h')`)
    item.run('10', JSON.stringify({ startTime: now - 2 * day }))
    item.run('11', JSON.stringify({ startTime: now - 30 * day }))
    const ingest = database.prepare('INSERT INTO battle_ingest (session_id, status, attempts, error) VALUES (?, ?, ?, ?)')
    ingest.run('1', 'error', 3, 'fetch failed') // бой записан, повторный разбор не скачал части
    ingest.run('10', 'error', 3, 'The operation was aborted due to timeout') // свежая упавшая загрузка
    ingest.run('11', 'error', 3, 'fetch failed') // старая — частей уже нет
    for (const id of ['20', '21', '22', '23', '24']) ingest.run(id, 'ok', 1, null)
    database.exec('PRAGMA user_version = 17')
    database.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      assert.deepEqual({ ...migrated.prepare("SELECT duration_sec, typeof(duration_sec) AS type FROM battles WHERE session_id = '1'").get() }, { duration_sec: 177, type: 'integer' })
      assert.ok(!tableExists(migrated, 'clan_poll_log'), 'журнал опроса удалён')
      const indexes = new Set((migrated.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((row) => row.name))
      assert.ok(!indexes.has('idx_items_updated') && !indexes.has('idx_poll_log_clan'))
      assert.deepEqual(migrated.prepare('SELECT id, source FROM player_external_snapshots').all().map((row) => ({ ...row })), [{ id: 2, source: 'statshark' }])
      assert.deepEqual(migrated.prepare('SELECT snapshot_id FROM player_external_totals').all().map((row) => ({ ...row })), [{ snapshot_id: 2 }])
      assert.deepEqual(
        migrated.prepare('SELECT session_id, status, error FROM battle_ingest ORDER BY session_id').all().map((row) => ({ ...row })),
        [
          { session_id: '1', status: 'ok', error: null },
          { session_id: '11', status: 'error', error: 'fetch failed' },
          { session_id: '22', status: 'ok', error: null },
          { session_id: '23', status: 'ok', error: null },
          { session_id: '24', status: 'ok', error: null },
        ],
        '10, 20 и 21 — в очередь на разбор заново',
      )
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('migration v19 adds the event fact columns of battle_players as unknown', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v19-'))
  const dbPath = path.join(root, 'v19.db')
  const columns = (database: DatabaseSync) =>
    (database.prepare('PRAGMA table_info(battle_players)').all() as { name: string }[]).map((row) => row.name)
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    // Schema v18: no fact columns; a stored row has only its lineup.
    const database = new DatabaseSync(dbPath)
    database.exec('ALTER TABLE battle_players DROP COLUMN played_vehicles')
    database.exec('ALTER TABLE battle_players DROP COLUMN bot_user_id')
    database.exec(`
      INSERT INTO battle_players (session_id, user_id, nick, nick_base, team, vehicle, vehicles)
      VALUES ('1', '501', 'One', 'one', 1, 'tank_a', '["tank_a","tank_b"]')
    `)
    database.exec('PRAGMA user_version = 18')
    database.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      assert.ok(columns(migrated).includes('played_vehicles'))
      assert.ok(columns(migrated).includes('bot_user_id'))
      // NULL until repair pass v2: readers fall back to the lineup
      assert.deepEqual({ ...migrated.prepare('SELECT vehicle, played_vehicles, bot_user_id FROM battle_players').get() }, {
        vehicle: 'tank_a',
        played_vehicles: null,
        bot_user_id: null,
      })
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('migration v22 adds slot_nick of battle_players as unknown', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v22-'))
  const dbPath = path.join(root, 'v22.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    // Schema v21: a player slot the AI drove carries only the bot's name.
    const database = new DatabaseSync(dbPath)
    database.exec('ALTER TABLE battle_players DROP COLUMN slot_nick')
    database.exec(`
      INSERT INTO battle_players (session_id, user_id, nick, nick_base, team)
      VALUES ('1', '159429413', 'coop/Bot284', 'coop/Bot284', 1)
    `)
    database.exec('PRAGMA user_version = 21')
    database.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      // NULL until repair pass v3 reads the ECS slots
      assert.deepEqual({ ...migrated.prepare('SELECT nick, slot_nick FROM battle_players').get() }, {
        nick: 'coop/Bot284',
        slot_nick: null,
      })
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('migration v21 gives stored squadron-battle players without a tag their team tag', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v21-'))
  const dbPath = path.join(root, 'v21.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    const database = new DatabaseSync(dbPath)
    const row = database.prepare(`
      INSERT INTO battle_players (session_id, user_id, nick, nick_base, clan_tag, team, squad_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    // A squadron battle: team 1 is one squadron, team 2 has two (left as is).
    row.run('1', '11', 'a', 'a', '╖TEHb╖', 1, 4096)
    row.run('1', '12', 'b', 'b', '', 1, 4096)
    row.run('1', '-13', 'coop/Bot', 'coop/Bot', '', 1, 4096)
    row.run('1', '21', 'c', 'c', '=AAA=', 2, 4097)
    row.run('1', '22', 'd', 'd', '=BBB=', 2, 4097)
    row.run('1', '23', 'e', 'e', '', 2, 4097)
    // Platoons and solo players: not a squadron battle's team.
    row.run('2', '31', 'f', 'f', '=CCC=', 1, 12)
    row.run('2', '32', 'g', 'g', '', 1, 12)
    database.exec('PRAGMA user_version = 20')
    database.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      assert.deepEqual(
        migrated.prepare('SELECT user_id, clan_tag FROM battle_players ORDER BY session_id, user_id').all().map((r) => ({ ...r })),
        [
          { user_id: '-13', clan_tag: '' },
          { user_id: '11', clan_tag: '╖TEHb╖' },
          { user_id: '12', clan_tag: '╖TEHb╖' },
          { user_id: '21', clan_tag: '=AAA=' },
          { user_id: '22', clan_tag: '=BBB=' },
          { user_id: '23', clan_tag: '' },
          { user_id: '31', clan_tag: '=CCC=' },
          { user_id: '32', clan_tag: '' },
        ],
      )
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('migration v23 takes stored players\' anonymiser names from their Replay API items', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v23-'))
  const dbPath = path.join(root, 'v23.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    const database = new DatabaseSync(dbPath)
    database.exec('DROP INDEX idx_bp_fake_name; ALTER TABLE battle_players DROP COLUMN fake_name')
    const row = database.prepare('INSERT INTO battle_players (session_id, user_id, nick, nick_base, team) VALUES (?, ?, ?, ?3, 1)')
    row.run('1', '11', 'Otamanchikk')
    row.run('1', '12', 'Plain')
    row.run('1', '13', 'Same')
    row.run('2', '11', 'Otamanchikk')
    const item = database.prepare("INSERT INTO items (source, external_id, title, data, content_hash) VALUES (?, ?, 't', ?, 'h')")
    item.run('wt-replays', '1', JSON.stringify({ players: {
      team_1: [
        { userId: '11', name: 'Otamanchikk', fakeName: 'Abraham5625' },
        { userId: '12', name: 'Plain', fakeName: '' },
        { userId: '13', name: 'Same', fakeName: 'Same' },
      ],
      team_2: 'not a list',
    } }))
    // Not JSON, another source, a players list of another shape: skipped.
    item.run('wt-replays', '2', '{"fakeName":"Broken')
    item.run('wt-players', '1', JSON.stringify({ players: { team_1: [{ userId: '12', name: 'Plain', fakeName: 'Kodey9559' }] } }))
    database.exec('PRAGMA user_version = 22')
    database.close()

    initDb(dbPath)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      assert.deepEqual(
        migrated.prepare('SELECT session_id, user_id, fake_name FROM battle_players ORDER BY session_id, user_id').all().map((r) => ({ ...r })),
        [
          { session_id: '1', user_id: '11', fake_name: 'Abraham5625' },
          { session_id: '1', user_id: '12', fake_name: null },
          { session_id: '1', user_id: '13', fake_name: null },
          { session_id: '2', user_id: '11', fake_name: null },
        ],
      )
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('migration v25 drops five unused indexes, keeps the season tables, and the main connection enforces foreign keys', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v25-'))
  const dbPath = path.join(root, 'v25.db')
  const dropped = [
    'idx_player_identities_nick',
    'idx_player_identities_nick_nocase',
    'idx_player_aliases_source_external',
    'idx_player_aliases_nick_nocase',
    'idx_player_snapshots_content_hash',
  ]
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    // Schema v24: the bootstrap still created the five indexes.
    const database = new DatabaseSync(dbPath)
    database.exec(`
      CREATE INDEX idx_player_identities_nick ON player_identities (canonical_nick);
      CREATE INDEX idx_player_identities_nick_nocase ON player_identities (canonical_nick COLLATE NOCASE);
      CREATE INDEX idx_player_aliases_source_external ON player_identity_aliases (source, external_id);
      CREATE INDEX idx_player_aliases_nick_nocase ON player_identity_aliases (nick COLLATE NOCASE, last_seen_at DESC);
      CREATE INDEX idx_player_snapshots_content_hash ON player_external_snapshots (content_hash) WHERE content_hash IS NOT NULL;
      PRAGMA user_version = 24;
    `)
    database.close()

    initDb(dbPath)
    // An analysis of an item that does not exist: the declared key now holds.
    assert.throws(() => saveAnalysis(404, 'text', 'model'), /FOREIGN KEY constraint failed/)
    closeDb()
    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(userVersion(migrated), DB_SCHEMA_VERSION)
      const present = migrated
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (${dropped.map(() => '?').join(', ')})`)
        .all(...dropped)
      assert.deepEqual(present, [])
      assert.equal(tableExists(migrated, 'clan_seasons'), true)
      assert.equal(tableExists(migrated, 'clan_season_stages'), true)
      assert.equal(
        migrated.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_clan_season_stages_time'").get() !== undefined,
        true,
      )
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('v27 preserves the exact JSON and deduplication of player snapshots', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-snapshots-zstd-'))
  const dbPath = path.join(root, 'snapshots.db')
  const rawJson = ` {\n  "profile": ${JSON.stringify('Test profile ║'.repeat(500))}\n}\n`
  const hash = createHash('sha256').update(rawJson).digest('hex')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    const legacy = new DatabaseSync(dbPath)
    try {
      legacy.exec(`
        ALTER TABLE player_external_snapshots DROP COLUMN raw_json_zstd;
        INSERT INTO player_identities (id, canonical_nick, canonical_nick_search) VALUES (1, 'Pilot', 'pilot');
        PRAGMA user_version = 26;
      `)
      legacy.prepare(`
        INSERT INTO player_external_snapshots (
          id, identity_id, source, nick, fetched_at, last_checked_at, status, raw_json, content_hash, parser_version
        ) VALUES (1, 1, 'statshark', 'Pilot', 100, 100, 'ok', ?, ?, 'test')
      `).run(rawJson, hash)
    } finally {
      legacy.close()
    }

    initDb(dbPath)
    assert.equal(getLatestPlayerExternalSnapshot(1, 'statshark')?.rawJson, rawJson)
    assert.equal(getLatestPlayerExternalSnapshot(1)?.contentHash, hash)

    const input = {
      identityId: 1, source: 'statshark', sourcePlayerId: null, nick: 'Pilot',
      fetchedAt: 200, sourceUpdatedAt: null, status: 'ok', rawJson,
      parserVersion: 'test', error: null,
    } as const
    const repeated = savePlayerExternalSnapshot(input)
    assert.equal(repeated.created, false)
    assert.equal(repeated.snapshot.id, 1)
    assert.equal(repeated.snapshot.fetchedAt, 100)
    assert.equal(repeated.snapshot.lastCheckedAt, 200)

    const changedJson = rawJson.replace('Test', 'Next')
    assert.equal(savePlayerExternalSnapshot({ ...input, rawJson: changedJson, fetchedAt: 300 }).created, true)
    assert.equal(getLatestPlayerExternalSnapshot(1)?.rawJson, changedJson)
    closeDb()

    const migrated = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(migrated.prepare(`
        SELECT COUNT(*) AS count FROM player_external_snapshots
        WHERE raw_json IS NULL AND typeof(raw_json_zstd) = 'blob' AND length(raw_json_zstd) < ?
      `).get(Buffer.byteLength(rawJson))?.['count'], 2)
    } finally {
      migrated.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('v28 resumes legacy download failures and keeps retries eligible across restarts', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-download-retry-'))
  const dbPath = path.join(root, 'retry.db')
  try {
    initDb(dbPath, { allowCreate: true })
    const ids = ['network', 'http', 'parse', 'expired', 'stored']
    const startTime = Math.floor(Date.now() / 1_000)
    saveItems('wt-replays', ids.map(externalId => ({ externalId, title: externalId, data: { startTime } })))
    closeDb()

    const legacy = new DatabaseSync(dbPath)
    try {
      legacy.exec(`
        ALTER TABLE battle_ingest DROP COLUMN download_failures;
        INSERT INTO battles (session_id, session_hex, mission_name, level, start_time, duration_sec)
        VALUES ('stored', '05', 'test', 'test', 1, 1);
        INSERT INTO battle_ingest (session_id, status, attempts, error, updated_at) VALUES
          ('network', 'error', 7, 'fetch failed', 1000),
          ('http', 'error', 1, 'HTTP 503 при проверке part.wrpl', 1200),
          ('parse', 'error', 3, 'invalid replay contents', 1000),
          ('expired', 'expired', 3, 'HTTP 404 при скачивании part.wrpl', 1000),
          ('stored', 'error', 3, 'fetch failed', 1000);
        PRAGMA user_version = 27;
      `)
    } finally {
      legacy.close()
    }

    initDb(dbPath)
    assert.deepEqual({ ...getBattleIngestState('network') }, { status: 'download_error', attempts: 0 })
    assert.deepEqual({ ...getBattleIngestState('stored') }, { status: 'error', attempts: 3 })
    assert.equal(getIngestStats(1259).pending, 0)
    assert.deepEqual(getPendingBattleItems(3, 100, 'newest', 1259), [])
    assert.equal(getIngestStats(1260).pending, 1)
    assert.deepEqual(getPendingBattleItems(3, 1, 'newest', 1260).map(item => item.externalId), ['http'])
    assert.equal(getIngestStats(2799).pending, 1)
    assert.equal(getIngestStats(2800).pending, 2)
    closeDb()

    initDb(dbPath)
    assert.deepEqual(getPendingBattleItems(3, 100, 'oldest', 2800).map(item => item.externalId), ['network', 'http'])
    markBattleIngest('network', 'error', 'invalid replay contents')
    markBattleIngest('network', 'download_error', 'fetch failed')
    assert.deepEqual({ ...getBattleIngestState('network') }, { status: 'download_error', attempts: 1 })
    markBattleIngest('network', 'error', 'invalid replay contents')
    assert.deepEqual({ ...getBattleIngestState('network') }, { status: 'error', attempts: 2 })
    markBattleIngest('http', 'expired', 'HTTP 410')
    assert.deepEqual(getPendingBattleItems(3, 100, 'newest', 2800).map(item => item.externalId), ['network'])
    assert.equal(getIngestStats(2800).pending, 1)
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('v29 stages ground track repairs in time order and resumes after restart', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-ground-track-repair-'))
  const dbPath = path.join(root, 'repair.db')
  const now = Math.floor(Date.now() / 1_000)
  try {
    initDb(dbPath, { allowCreate: true })
    const ids = ['101', '100', '200', 'old', 'different', 'already-fresh', 'downloading']
    saveItems('wt-replays', ids.map(externalId => ({ externalId, title: externalId, data: {} })))
    closeDb()

    const legacy = new DatabaseSync(dbPath)
    try {
      legacy.exec("DELETE FROM bot_state WHERE key='wt-replays:ground-track-repair-v1'; PRAGMA user_version=28")
      const insert = legacy.prepare(`
        INSERT INTO battles (session_id, session_hex, mission_name, level, start_time, duration_sec, game_version, ingested_at)
        VALUES (?, '00', 'test', 'test', ?, 1, ?, ?)
      `)
      const state = legacy.prepare('INSERT INTO battle_ingest (session_id,status,attempts) VALUES (?,?,?)')
      for (const id of ids) {
        const start = id === 'old' ? now - 15 * 86_400 : id === '200' ? now - 200 : now - 300
        insert.run(id, start, id === 'different' ? '2.59.0.42' : '2.61.0.42', id === 'already-fresh' ? now + 60 : start + 1)
        state.run(id, id === 'downloading' ? 'download_error' : 'ok', 1)
      }
    } finally {
      legacy.close()
    }

    initDb(dbPath)
    const cutoff = Number(getBotState('wt-replays:ground-track-repair-v1')?.split(':')[0])
    assert.ok(Number.isSafeInteger(cutoff))
    const lastLegacyWriter = new DatabaseSync(dbPath)
    try {
      lastLegacyWriter.prepare('UPDATE battles SET ingested_at = ? WHERE session_id = ?').run(cutoff, '200')
    } finally {
      lastLegacyWriter.close()
    }
    assert.equal(queueGroundTrackRepairs(0), 0)
    assert.equal(queueGroundTrackRepairs(1), 1)
    assert.equal(getBattleIngestState('100'), null)
    assert.equal(getBattleIngestState('101')?.status, 'ok')
    closeDb()

    initDb(dbPath)
    assert.equal(queueGroundTrackRepairs(1), 1)
    assert.equal(getBattleIngestState('101'), null)
    assert.equal(getBattleIngestState('200')?.status, 'ok')
    assert.equal(queueGroundTrackRepairs(2), 1)
    assert.equal(getBattleIngestState('200'), null)
    assert.equal(queueGroundTrackRepairs(2), 0)
    for (const id of ['old', 'different', 'already-fresh']) assert.equal(getBattleIngestState(id)?.status, 'ok')
    assert.equal(getBattleIngestState('downloading')?.status, 'download_error')
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('v32 restarts a running archive pass once to collect replay telemetry', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-replay-telemetry-'))
  const dbPath = path.join(root, 'repair.db')
  const key = 'wt-replays:ground-track-repair-v1'
  const now = Math.floor(Date.now() / 1_000)
  try {
    initDb(dbPath, { allowCreate: true })
    saveItems('wt-replays', [{ externalId: '100', title: 'Stored battle', data: {} }])
    closeDb()

    const legacy = new DatabaseSync(dbPath)
    try {
      legacy.exec('PRAGMA user_version=31')
      legacy.prepare('UPDATE bot_state SET value = ? WHERE key = ?')
        .run(`${now - 30}:${now - 100}:999:4500`, key)
      legacy.prepare(`
        INSERT INTO battles (session_id, session_hex, mission_name, level, start_time, duration_sec, game_version, ingested_at)
        VALUES ('100', '64', 'test', 'test', ?, 1, '2.61.0.42', ?)
      `).run(now - 300, now - 20)
      legacy.exec(`INSERT INTO battle_ingest (session_id, status, attempts) VALUES ('100', 'ok', 1)`)
    } finally {
      legacy.close()
    }

    initDb(dbPath)
    const [before, from, cursor, count] = getBotState(key)?.split(':') ?? []
    assert.ok(Number(before) >= now)
    assert.equal(Number(before) - Number(from), 14 * 86_400)
    assert.equal(cursor, '')
    assert.equal(count, '0')
    assert.equal(queueGroundTrackRepairs(2), 1)
    assert.equal(getBattleIngestState('100'), null)
    assert.equal(getBotState(key), 'done:1')
    closeDb()

    initDb(dbPath)
    assert.equal(getBotState(key), 'done:1')
    assert.equal(queueGroundTrackRepairs(2), 0)
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('повторный разбор записанного боя, ушедшего с CDN, оставляет статус ok и строки', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-ingest-status-'))
  const dbPath = path.join(root, 'status.db')
  try {
    initDb(dbPath, { allowCreate: true })
    const database = new DatabaseSync(dbPath)
    database.prepare(`INSERT INTO battles (session_id, session_hex, mission_name, level, start_time, duration_sec) VALUES ('5', '05', 'm', 'l', 1, 1)`).run()
    database.close()
    markBattleIngest('5', 'expired', 'HTTP 404 при скачивании части')
    markBattleIngest('6', 'expired', 'HTTP 404 при скачивании части')
    markBattleIngest('7', 'error', 'fetch failed')
    closeDb()
    const check = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.deepEqual(
        check.prepare('SELECT session_id, status, error FROM battle_ingest ORDER BY session_id').all().map((row) => ({ ...row })),
        [
          { session_id: '5', status: 'ok', error: 'повторный разбор не удался, оставлен прежний: HTTP 404 при скачивании части' },
          { session_id: '6', status: 'expired', error: 'HTTP 404 при скачивании части' },
          { session_id: '7', status: 'error', error: 'fetch failed' },
        ],
      )
    } finally {
      check.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('migration v36 allows news guild channels, keeps existing rows, and adds CHAR/TSS tables', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-migration-v36-'))
  const dbPath = path.join(root, 'v36.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    // Simulate a v35 database before migration v36.
    const database = new DatabaseSync(dbPath)
    database.exec(`
      DROP TABLE IF EXISTS tss_battles;
      DROP TABLE IF EXISTS tss_tournaments;
      DROP TABLE IF EXISTS game_version_history;
      DROP TABLE IF EXISTS player_hangar_snapshots;
      DROP TABLE IF EXISTS clan_log_events;
      DROP INDEX IF EXISTS idx_clans_clan_id;
      DROP TABLE guild_channels;
      CREATE TABLE guild_channels (
        kind       TEXT    NOT NULL,
        channel_id TEXT    NOT NULL,
        clan       TEXT    NOT NULL DEFAULT '',
        guild_id   TEXT    NOT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        PRIMARY KEY (kind, channel_id, clan),
        CHECK (kind IN ('battles', 'scout', 'voice')),
        CHECK (guild_id <> '' AND channel_id <> ''),
        CHECK (kind = 'battles' OR clan = '')
      ) WITHOUT ROWID;
      INSERT INTO guild_channels (kind, channel_id, clan, guild_id) VALUES ('battles', 'ch-1', 'avr', 'g-1');
      PRAGMA user_version = 35;
    `)
    database.close()

    initDb(dbPath)
    closeDb()

    const check = new DatabaseSync(dbPath)
    try {
      assert.equal(userVersion(check), DB_SCHEMA_VERSION)
      check.prepare("INSERT INTO guild_channels (kind, channel_id, clan, guild_id) VALUES ('news', 'ch-news', '', 'g-1')").run()
      const rows = check.prepare('SELECT kind, channel_id, clan FROM guild_channels ORDER BY kind').all() as {
        kind: string; channel_id: string; clan: string
      }[]
      assert.deepEqual(rows.map((r) => ({ ...r })), [
        { kind: 'battles', channel_id: 'ch-1', clan: 'avr' },
        { kind: 'news', channel_id: 'ch-news', clan: '' },
      ])
      const tables = new Set(
        (check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
          .map((row) => row.name),
      )
      for (const expected of ['clan_log_events', 'player_hangar_snapshots', 'game_version_history', 'tss_tournaments', 'tss_battles']) {
        assert.ok(tables.has(expected), `missing table ${expected}`)
      }
    } finally {
      check.close()
    }
  } finally {
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})
