import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { closeDb, initDb } from '../db/index.js'
import { closeWorkerPool, runWorkerTask } from './pool.js'

test('SQLite table warmup runs in a worker and rejects mutating SQL', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'wtbot-sqlite-warmup-'))
  const dbPath = path.join(directory, 'wtbot.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    const database = new DatabaseSync(dbPath)
    database.exec(`
      INSERT INTO battles (
        session_id, session_hex, mission_name, level, start_time, duration_sec, end_time_ms
      ) VALUES
        ('1', '0000000000000001', 'test', 'test', 1000, 60, 1060000),
        ('2', '0000000000000002', 'test', 'test', 900, 60, 960000),
        ('3', '0000000000000003', 'test', 'test', 899, 60, 959000),
        ('4', '0000000000000004', 'test', 'test', -1, 60, 59000),
        ('5', '0000000000000005', 'test', 'test', 86500, 60, 86560000);
      INSERT INTO battle_players (
        session_id, user_id, nick, nick_base, clan_tag, team
      ) VALUES
        ('1', '101', 'PilotOne', 'PilotOne', '=ONE=', 1),
        ('1', '102', 'PilotTwo', 'PilotTwo', '=TWO=', 2);
      INSERT INTO clan_rating_snapshots (clan_tag, nick, nick_base, rating, seen_at)
      VALUES
        ('=ONE=', 'PilotOne', 'PilotOne', 1000, 900),
        ('-ONE-', 'PilotOne', 'PilotOne', 1010, 950),
        ('=TWO=', 'PilotTwo', 'PilotTwo', 900, 950);
    `)
    database.close()

    const result = await runWorkerTask({
      kind: 'warm-sqlite',
      input: {
        dbPath,
        statements: [
          'SELECT MAX(score) FROM battle_players',
          'SELECT MAX(duration_sec) FROM battles',
        ],
      },
    })
    assert.equal(result.statements, 2)
    assert.ok(result.elapsedMs >= 0)

    const stats = await runWorkerTask({
      kind: 'read-site-dashboard-stats',
      input: { dbPath, sinceTs: 900 },
    })
    assert.equal(stats.players, 2)
    assert.equal(stats.battlesTotal, 4)
    assert.equal(stats.battlesRecent, 3)
    assert.equal(stats.lastBattleAt, 86500)
    assert.deepEqual(stats.byDay, [
      { day: '1970-01-01', battles: 2 },
      { day: '1970-01-02', battles: 1 },
    ])
    assert.ok(stats.elapsedMs >= 0)

    await assert.rejects(
      runWorkerTask({
        kind: 'warm-sqlite',
        input: { dbPath, statements: ['DELETE FROM battles'] },
      }),
      /разрешает только SELECT/,
    )
  } finally {
    closeDb()
    await closeWorkerPool()
    rmSync(directory, { recursive: true, force: true })
  }
})
