import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import { closeDb, getSiteBattleSceneRevision, initDb, saveBattle } from '../db/index.js'
import { PlayerStatsCoordinator } from '../player-stats/comparison.js'
import { buildServer } from '../web/index.js'
import { closeWorkerPool } from '../workers/pool.js'
import { BATTLE_SCENE_VERSION } from './battle-scene-core.js'
import { encodeEventsJson } from './events-codec.js'

test('an old scene published after reingest cannot replace the current scene or its HTTP validator', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'wtbot-scene-revision-'))
  const previousCwd = process.cwd()
  const app = buildServer({
    getBotStatus: () => ({ online: false, tag: null, guilds: 0, uptimeSec: 0 }),
    refreshVoice: async () => ({ players: 0, clans: 0 }),
    playerStats: new PlayerStatsCoordinator({ externalService: null }),
  })
  try {
    process.chdir(root)
    initDb(':memory:')
    const sessionId = '1'
    const sessionHex = '0000000000000001'
    const url = `/api/battles/${sessionId}/scene`
    const save = (endTime: number): void => saveBattle({
      sessionId, sessionHex, missionName: 'Test', level: '', gameMode: null, battleType: null,
      environment: null, status: null, startTime: 1, durationSec: 2, endTimeMs: endTime,
      teamWon: 0, gameVersion: null, missionSettings: null, players: [], kills: [], chat: [],
      eventsBlob: encodeEventsJson(JSON.stringify({ endTime, kills: [], units: [], zones: [] })),
    })

    save(1_000)
    const oldRevision = getSiteBattleSceneRevision(sessionId)!.scene_revision
    const previous = await app.inject({ method: 'GET', url })
    assert.equal(previous.statusCode, 200)
    assert.equal(previous.headers['cache-control'], 'public, no-cache')
    const oldFile = `data/battles/${sessionHex}-scene-v${BATTLE_SCENE_VERSION}-r${oldRevision}.json.gz`
    const oldBytes = await readFile(oldFile)
    await rm(oldFile)

    save(2_000)
    const currentRevision = getSiteBattleSceneRevision(sessionId)!.scene_revision
    assert.notEqual(currentRevision, oldRevision)
    await writeFile(oldFile, oldBytes)

    const current = await app.inject({ method: 'GET', url, headers: { 'if-none-match': previous.headers.etag } })
    assert.equal(current.statusCode, 200)
    const body = JSON.parse(gunzipSync(current.rawPayload).toString()) as { endTimeMs: number; revision: string }
    assert.equal(body.endTimeMs, 2_000)
    assert.equal(body.revision, currentRevision)
    assert.notEqual(current.headers.etag, previous.headers.etag)
    const unchanged = await app.inject({ method: 'GET', url, headers: { 'if-none-match': current.headers.etag } })
    assert.equal(unchanged.statusCode, 304)
  } finally {
    await app.close()
    await closeWorkerPool()
    closeDb()
    process.chdir(previousCwd)
    await rm(root, { recursive: true, force: true })
  }
})
