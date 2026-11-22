import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { closeDb, getBotState, getDbWorkerPath, initDb, setBotState } from './index.js'

test('the parser connection opens only a database already initialized by wtbot', (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'wtbot-parser-db-'))
  const file = path.join(directory, 'test.db')
  t.after(() => {
    closeDb()
    rmSync(directory, { recursive: true, force: true })
  })

  assert.throws(() => initDb(file, { existingSchema: true, allowCreate: true }), /initialized SQLite file/)
  const empty = new DatabaseSync(file)
  empty.close()
  assert.throws(() => initDb(file, { existingSchema: true }), /requires SQLite schema/)
  const uninitialized = new DatabaseSync(file, { readOnly: true })
  try {
    assert.equal(uninitialized.prepare('PRAGMA user_version').get()?.['user_version'], 0)
    assert.equal(uninitialized.prepare('SELECT count(*) AS n FROM sqlite_schema').get()?.['n'], 0)
  } finally {
    uninitialized.close()
  }

  initDb(file)
  setBotState('test-parser-state', 'ready')
  closeDb()
  initDb(file, { existingSchema: true })
  assert.equal(getDbWorkerPath(), file)
  assert.equal(getBotState('test-parser-state'), 'ready')
  setBotState('test-parser-state', 'updated')
  assert.equal(getBotState('test-parser-state'), 'updated')
})
