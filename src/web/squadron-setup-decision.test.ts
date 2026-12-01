import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { CLAN_SEASON_SCHEDULES, STAGE_SWITCH_DELAY_SEC } from '../clan-season.js'
import { closeDb, initDb } from '../db/index.js'
import type { SetupDecisionReceipt, SetupDecisionReport, SetupDecisionRequest } from '../db/setup-decisions.js'
import {
  captureSetupDecision, reviseSetupDecision, setupDecisionReceipt, setupDecisionReport, startSetupDecisionLinker,
  stopSetupDecisionLinker, writeSetupDecision,
} from '../platoons/setup-decision-service.js'
import type { SetupResponse } from '../platoons/setup.js'
import type { ScoutFeed } from '../scout/feed.js'
import type { NickMatch } from '../scout/nick-match.js'
import type { ScoreboardReadResult } from '../scout/scoreboard-read.js'
import { closeWorkerPool } from '../workers/pool.js'
import { buildServer } from './index.js'

const PATH = '/api/squadron-setup'
const ID = '728bc928-db96-4406-b6ba-d26aef09ae10'
const AUTH = { authorization: 'Bearer test-secret' }
const STAGE = CLAN_SEASON_SCHEDULES[0]!.stages[0]!
const START = STAGE.startsAt + STAGE_SWITCH_DELAY_SEC + 3_600
const MISSION = 'gamedata/missions/setup_test_dom.blk'
const TITLE = '[Domination] Setup Test'

function players(prefix: string, clan: string): NickMatch[] {
  return Array.from({ length: 8 }, (_, row) => ({ userId: `${prefix}${row}`, nick: `Crew${prefix}${row}`, clanTag: `=${clan}=`,
    squadron: clan, row, x: 0, distance: 0, tagSeen: true }))
}

test('a private setup decision links to its replay and scout updates keep deployed and committed seats fixed', async t => {
  const cwd = process.cwd()
  const directory = mkdtempSync(join(tmpdir(), 'wtbot-setup-workflow-'))
  const dbPath = join(directory, 'fixture.db')
  process.chdir(directory)
  mkdirSync('data')
  const tank = { name: 'Test tank', cls: 'T', country: 'us', groundRbBr: 8.7 }
  writeFileSync('data/wt-vehicles.json', JSON.stringify({ tank, other: { ...tank, name: 'Other tank' } }))
  writeFileSync('data/scout-feed-catalog.json', JSON.stringify({ en: { Tank: ['tank'] }, ru: {} }))
  let now = START
  t.mock.method(Date, 'now', () => now * 1_000)
  const app = buildServer({
    getBotStatus: () => ({ online: false, tag: null, guilds: 0, uptimeSec: 0 }),
    refreshVoice: async () => ({ players: 0, clans: 0 }),
    playerStats: { lookup: () => ({ status: 'not_found' }) },
    setupDecisions: { record: writeSetupDecision, receipt: setupDecisionReceipt, revise: reviseSetupDecision, report: setupDecisionReport },
  }, undefined, { host: '0.0.0.0', token: 'test-secret' })
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers: AUTH, payload })
  const decisions = `${PATH}/decisions`
  const decision = `${decisions}/${ID}`
  const revise = `${decision}/revise`
  const report = `${decisions}/report?clan=TEST`
  try {
    initDb(dbPath, { allowCreate: true })
    using fixture = new DatabaseSync(dbPath)
    const addBattle = fixture.prepare(`INSERT INTO battles
      (session_id, session_hex, mission_name, mission_settings, level, game_mode, start_time, duration_sec, team_won, ingested_at)
      VALUES (?, ?, ?, ?, 'setup_test', 'realistic', ?, 120, 1, ?)`)
    addBattle.run('1', '0000000000000001', TITLE, MISSION, START - 480, START - 360)
    const allies = players('100', 'test')
    const enemies = players('200', 'other')
    const candidates = allies.map(({ nick, userId }, key) => ({ key, nick, wtUserId: userId, required: true,
      confirmedVehicles: key < 2 ? [{ id: 'tank' }, { id: 'other' }] : [{ id: 'tank' }] }))
    const answer = await post(PATH, { clan: 'TEST', candidates })
    assert.equal(answer.statusCode, 200, answer.body)
    const { recommendations } = answer.json<SetupResponse>()
    assert.equal(recommendations[1]?.nearTie, true)
    assert.ok(recommendations[0]?.assignments.every(seat => seat.confirmed && seat.evidence === 'confirmed'))
    const payload: SetupDecisionRequest = { id: ID, clan: 'TEST', choice: 'random', reserves: [allies[0]!.userId],
      ready: candidates.map(({ wtUserId, confirmedVehicles }) => ({ wtUserId, vehicles: confirmedVehicles })),
      alternatives: recommendations.slice(0, 2).map(({ assignments }) => assignments.map(({ key, role, vehicleId }) =>
        ({ wtUserId: allies[key]!.userId, role, vehicleId: vehicleId! }))) }

    assert.equal((await app.inject({ method: 'POST', url: decisions, payload })).statusCode, 401)
    const created = await post(decisions, payload)
    assert.equal(created.statusCode, 200, created.body)
    const { receipt } = created.json<{ receipt: SetupDecisionReceipt }>()
    assert.equal(receipt.probability, 0.5)
    assert.deepEqual((await post(decisions, payload)).json(), created.json())
    assert.equal((await post(decisions, { ...payload, choice: 0 })).statusCode, 409)
    assert.equal((await app.inject({ url: decision })).statusCode, 401)
    assert.equal((await app.inject({ url: report })).statusCode, 401)

    now = START + 90
    const unspawned = [allies[0]!.userId]
    assert.equal((await post(revise, { unspawned })).json().code, 'SETUP_CAPTURE_REQUIRED')
    const feed: ScoutFeed = { version: 1, locale: 'en', setupDecisionId: ID, imageSha256: '1'.repeat(64),
      capturedAt: (START + 45) * 1_000, startedAt: (START + 46) * 1_000, endedAt: (START + 80) * 1_000,
      lines: [`[=TEST=] ${allies[2]!.nick} (Tank) destroyed [[=OTHER=] ${enemies[0]!.nick} (Tank)]`] }
    const read: ScoreboardReadResult = { status: 'ok', rows: 8, ocrRows: [], enemies, allies, oneSide: [], unread: [], unreadRows: [],
      flags: null, enemyIcons: null, enemyColumns: null, missionLines: [TITLE], ms: { layout: 0, ocr: 0, match: 0, flags: 0, columns: 0 } }
    assert.equal(await captureSetupDecision(feed, { ...read, allies: [...allies.slice(0, 7), enemies[0]!] }), false)
    assert.equal(await captureSetupDecision(feed, read), true)
    assert.equal(await captureSetupDecision({ ...feed, imageSha256: '2'.repeat(64) }, read), false)

    const chosen = payload.alternatives[receipt.choice]!
    const fixed = chosen.find(seat => seat.wtUserId === allies[1]!.userId)!
    const deployed = { ...fixed, vehicleId: fixed.vehicleId === 'tank' ? 'other' : 'tank' }
    const badUpdate = await post(revise, { unspawned, spawned: [deployed], enemyOpeners: [{ wtUserId: enemies[0]!.userId, vehicleId: 'other' }] })
    assert.equal(badUpdate.json().code, 'SETUP_ENEMY_OPENING_MISMATCH')
    const revision = await post(revise, { unspawned, spawned: [deployed], enemyOpeners: [{ wtUserId: enemies[0]!.userId, vehicleId: 'tank' }] })
    assert.equal(revision.statusCode, 200, revision.body)
    const result = revision.json<SetupResponse & { context: object }>()
    assert.deepEqual(result.context, { mission: MISSION, opponent: 'other', observedAt: START + 45, confirmedEnemyOpeners: 1 })
    const assignments = result.recommendations[0]!.assignments
    assert.equal(assignments.length, 8)
    assert.ok(assignments.every(seat => seat.confirmed && !!seat.locked === (seat.key !== 0)))
    assert.equal(assignments.find(seat => seat.key === 1)?.vehicleId, deployed.vehicleId)
    assert.equal((await post(revise, { unspawned, spawned: [fixed] })).json().code, 'SETUP_SEAT_LOCKED')
    assert.equal((await post(revise, { unspawned: [allies[2]!.userId] })).json().code, 'SETUP_SEAT_LOCKED')

    const addPlayer = fixture.prepare(`INSERT INTO battle_players
      (session_id, user_id, nick, nick_base, clan_tag, team, squad_id, played_vehicles, vehicle)
      VALUES ('2', ?, ?, ?, ?, ?, ?, ?, ?)`)
    addBattle.run('2', '0000000000000002', TITLE, MISSION, START + 30, START + 150)
    for (const [team, roster] of [[1, allies], [2, enemies]] as const) {
      for (const { userId, nick, clanTag } of roster) {
        const vehicle = userId === deployed.wtUserId ? deployed.vehicleId : chosen.find(seat => seat.wtUserId === userId)?.vehicleId ?? 'tank'
        addPlayer.run(userId, nick, nick, clanTag, team, 4095 + team, JSON.stringify([vehicle]), vehicle)
      }
    }
    now = receipt.matchStartsBefore + 15 * 60
    assert.equal((await post(revise, { unspawned })).json().code, 'SETUP_CAPTURE_REQUIRED')
    startSetupDecisionLinker()
    await stopSetupDecisionLinker()
    const final = await app.inject({ url: decision, headers: AUTH })
    assert.equal(final.statusCode, 200, final.body)
    assert.equal(final.headers['cache-control'], 'private, no-store')
    assert.deepEqual(final.json<{ receipt: SetupDecisionReceipt }>().receipt.outcome,
      { sessionId: '2', startsAt: START + 30, won: true, openerMatches: 7 })
    const aggregate = await app.inject({ url: report, headers: AUTH })
    assert.equal(aggregate.statusCode, 200, aggregate.body)
    assert.equal(aggregate.json<{ report: SetupDecisionReport }>().report.randomized.wins, 1)
    assert.ok(!aggregate.body.includes('wtUserId'))
  } finally {
    await app.close()
    await stopSetupDecisionLinker()
    await closeWorkerPool()
    closeDb()
    process.chdir(cwd)
    rmSync(directory, { recursive: true, force: true })
  }
})
