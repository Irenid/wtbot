import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { config } from '../config.js'
import { closeDb, getSiteBattleSceneRevision, initDb, saveBattle } from '../db/index.js'
import { closeWorkerPool } from '../workers/pool.js'
import { buildBattleMediaKind, cachedBattleMedia, dropBattleArtifacts } from './battle-media.js'
import { encodeEventsJson } from './events-codec.js'

test('повторный ingest удаляет артефакты только своей сессии', async () => {
  const previous = process.cwd()
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-artifacts-'))
  try {
    process.chdir(root)
    const dir = path.join('data', 'battles')
    mkdirSync(dir, { recursive: true })
    for (const name of [
      '0749dba8001f4b62.png',
      '0749dba8001f4b62-meta.json',
      '0749dba8001f4b62-heatmap-air.png',
      '0749dba8001f4b62-scene-v1.json.gz',
      '0749dba8001f4b63-meta.json',
      'unrelated.txt',
    ]) writeFileSync(path.join(dir, name), 'x')

    await dropBattleArtifacts('0749DBA8001F4B62')
    assert.deepEqual(readdirSync(dir).sort(), ['0749dba8001f4b63-meta.json', 'unrelated.txt'])
    // Некорректный ключ ничего не трогает, отсутствующий каталог — не ошибка.
    await dropBattleArtifacts('../evil')
    assert.equal(readdirSync(dir).length, 2)
    rmSync(dir, { recursive: true })
    await dropBattleArtifacts('0749dba8001f4b63')
  } finally {
    process.chdir(previous)
    rmSync(root, { recursive: true, force: true })
  }
})

test('a chat render that overlaps a reparse returns the current revision', async (t) => {
  const previous = process.cwd()
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-artifact-revision-'))
  try {
    process.chdir(root)
    t.mock.method(globalThis, 'fetch', () => Promise.reject(new Error('Unexpected network request')))
    mkdirSync('data')
    writeFileSync('data/wt-vehicles.json', JSON.stringify({ fixture: { groundRbBr: 1 } }))
    initDb(':memory:')
    const sessionId = '1'
    const sessionHex = '0000000000000001'
    const persist = (message: string): void => saveBattle({
      sessionId, sessionHex, missionName: 'Test', level: '', gameMode: null, battleType: null,
      environment: null, status: null, startTime: 1, durationSec: 2, endTimeMs: 2000,
      teamWon: 1, gameVersion: null, missionSettings: null, players: [], kills: [], chat: [],
      eventsBlob: encodeEventsJson(JSON.stringify({
        teamWon: 1, endTime: 2000, players: [], kills: [], damage: [], units: [], zones: [],
        chat: [{ time: 1000, channel: 1, sender: 'Fixture', message }],
      })),
    })

    persist('Original message')
    const before = getSiteBattleSceneRevision(sessionId)!.scene_revision
    const overlapping = buildBattleMediaKind(sessionId, [], {}, 'chat', 'en')
    persist('Corrected message')
    const after = getSiteBattleSceneRevision(sessionId)!.scene_revision
    assert.notEqual(before, after)
    const current = buildBattleMediaKind(sessionId, [], {}, 'chat', 'en')
    await dropBattleArtifacts(sessionHex, true)

    const [first, second] = await Promise.all([overlapping, current])
    assert.match(first.toString(), /Corrected message/)
    assert.deepEqual(first, second)
    const files = readdirSync(path.join('data', 'battles'))
    assert.ok(files.some((name) => name === `${sessionHex}-media-r${after}-chat.en.txt`))
    assert.ok(files.every((name) => !name.includes(`-media-r${before}-`)))
    if (config.battleCacheEnabled) assert.deepEqual(await cachedBattleMedia(sessionHex, 'chat', 'en'), second)
  } finally {
    await closeWorkerPool()
    closeDb()
    process.chdir(previous)
    rmSync(root, { recursive: true, force: true })
  }
})
