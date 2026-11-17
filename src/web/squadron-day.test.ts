import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  closeDb, getSquadronDayBattleIds, initDb, saveBattle, saveClanLeaderboard, SITE_SQL,
  type BattleInput, type BattlePlayerInput,
} from '../db/index.js'
import { closeWorkerPool, runWorkerTask } from '../workers/pool.js'
import { buildServer } from './index.js'
import { readSquadronDay, squadronDayStart } from './squadron-day.js'

const day = new Date().toISOString().slice(0, 10)
const DAY = Date.parse(`${day}T00:00:00Z`) / 1_000
const HOUR = 3_600
const OURS = '=WLILY='
const ENEMY = '=OTHER='

function player(userId: string, clanTag: string, team: number): BattlePlayerInput {
  return {
    userId, nick: `Pilot${userId}`, clanTag, team, squadId: team === 1 ? 4096 : 4097,
    kills: 0, groundKills: 0, navalKills: 0, aiKills: 0, aiGroundKills: 0, assists: 0, deaths: 0,
    captureZone: 0, damageZone: 0, score: 0, awardDamage: 0, teamKills: 0,
    vehicle: null, vehicles: [], disconnected: false, slot: null, title: null, autoSquad: null,
  }
}

function battle(sessionId: string, startTime: number, teamWon: number): BattleInput {
  return {
    sessionId, sessionHex: sessionId.padStart(16, '0'), missionName: 'test', level: 'test',
    gameMode: 'realistic', battleType: 'test_Dom', environment: null, status: null,
    startTime, durationSec: 300, endTimeMs: 0, teamWon, gameVersion: null, missionSettings: null,
    players: [player(sessionId + '1', OURS, 1), player(sessionId + '2', OURS, 1),
      player(sessionId + '3', ENEMY, 2), player(sessionId + '4', ENEMY, 2)],
    kills: [], chat: [], eventsBlob: Buffer.from('unread events'),
  }
}

test('squadron day counts real squadron battles and keeps personal PSR separate from official points', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'wtbot-squadron-day-'))
  const dbPath = path.join(directory, 'stats.db')
  try {
    initDb(dbPath, { allowCreate: true })
    saveClanLeaderboard([{ tag: OURS, name: 'WLILY', rating: 10_000, position: 50, members: 20, battles: 10, wins: 5 }], DAY - 1)
    saveClanLeaderboard([{ tag: OURS, name: 'WLILY', rating: 10_050, position: 50, members: 20, battles: 12, wins: 6 }], DAY + 4 * HOUR)
    saveBattle(battle('1', DAY + HOUR, 1))
    saveBattle(battle('2', DAY + 2 * HOUR, 2))
    saveBattle(battle('3', DAY + 3 * HOUR, 0))
    saveBattle(battle('4', DAY - 1, 1))
    saveBattle(battle('5', DAY + 86_400, 1))
    const random = battle('6', DAY + 4 * HOUR, 1)
    random.players.forEach(member => { member.squadId = 17 })
    saveBattle(random)
    const mixed = battle('7', DAY + 5 * HOUR, 1)
    mixed.players[1]!.squadId = 0
    saveBattle(mixed)
    closeDb()

    const writer = new DatabaseSync(dbPath)
    const insert = writer.prepare('INSERT INTO clan_rating_snapshots (clan_tag, nick, nick_base, rating, seen_at) VALUES (?, ?, ?, ?, ?)')
    for (const id of ['1', '2', '3']) {
      for (const member of battle(id, 0, 0).players) insert.run(member.clanTag, member.nick, member.nick, 1_500, DAY + 10)
    }
    writer.close()
    const reader = new DatabaseSync(dbPath, { readOnly: true })
    let expected
    try {
      expected = readSquadronDay('WLILY', day, DAY + 12 * HOUR, reader)
      assert.ok(expected)
      assert.deepEqual(expected.totals, { battles: 3, wins: 1, losses: 1, pending: 1 })
      assert.deepEqual(expected.battles.map(item => item.sessionId), ['1', '2', '3'])
      assert.deepEqual(expected.battles.map(item => item.psrChange), [32, -32, null])
      assert.deepEqual(expected.battles[0]?.players.map(item => item.userId), ['11', '12'])
      assert.deepEqual(expected.rating, { before: { value: 10_000, at: DAY - 1 }, after: { value: 10_050, at: DAY + 4 * HOUR }, change: 50 })
      assert.equal(expected.truncated, false)
      const plan = reader.prepare(`EXPLAIN QUERY PLAN ${SITE_SQL.squadronDayBattles}`).all(
        DAY, DAY + 86_400, ...Array.from({ length: 8 }, () => OURS), 501,
      ) as { detail: string }[]
      assert.match(plan[0]?.detail ?? '', /SEARCH b USING .*idx_battles_start/)
      assert.ok(plan.some(row => /SEARCH bp(?: EXISTS)? USING .*session_id=/.test(row.detail)))
      assert.equal(getSquadronDayBattleIds([OURS], DAY, DAY + 86_400, 1, reader).length, 1)
    } finally { reader.close() }

    const actual = await runWorkerTask({ kind: 'read-squadron-day', input: { dbPath, clan: 'wlily', day, now: DAY + 12 * HOUR } })
    assert.deepEqual(actual, expected, 'worker connection never relies on an initialized main-thread database')
    const unchanged = new DatabaseSync(dbPath, { readOnly: true })
    try { assert.equal(unchanged.prepare('SELECT count(*) n FROM battles').get()?.['n'], 7) } finally { unchanged.close() }
  } finally {
    closeDb()
    await closeWorkerPool()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('daily API stays private and validates dates, missing baselines and rate limits', async () => {
  initDb(':memory:')
  saveClanLeaderboard([{ tag: OURS, name: 'WLILY', rating: 9_000, position: 50, members: 20, battles: 10, wins: 5 }], DAY + 1)
  const app = buildServer({
    getBotStatus: () => ({ online: false, tag: null, guilds: 0, uptimeSec: 0 }),
    refreshVoice: async () => ({ players: 0, clans: 0 }),
    playerStats: { lookup: () => ({ status: 'not_found' as const }) },
  }, undefined, { host: '0.0.0.0', token: 'test-secret' })
  const headers = { authorization: 'Bearer test-secret' }
  try {
    assert.equal((await app.inject(`/api/squadron-day?clan=WLILY&day=${day}`)).statusCode, 401)
    const empty = await app.inject({ url: `/api/squadron-day?clan=WLILY&day=${day}`, headers })
    assert.equal(empty.statusCode, 200)
    assert.deepEqual(empty.json().rating.before, null)
    assert.equal(empty.json().rating.change, null)
    assert.deepEqual(empty.json().totals, { battles: 0, wins: 0, losses: 0, pending: 0 })
    assert.match(empty.headers['cache-control'] ?? '', /^private/)
    assert.equal(squadronDayStart('2026-02-30'), null)
    assert.equal((await app.inject({ url: '/api/squadron-day?clan=WLILY&day=2026-02-30', headers })).statusCode, 400)
    assert.equal((await app.inject({ url: `/api/squadron-day?day=${day}`, headers })).statusCode, 400)
    assert.equal((await app.inject({ url: `/api/squadron-day?clan=UNKNOWN&day=${day}`, headers })).statusCode, 404)
    for (let index = 0; index < 30; index++) await app.inject({ url: `/api/squadron-day?clan=WLILY&day=${day}`, headers })
    assert.equal((await app.inject({ url: `/api/squadron-day?clan=WLILY&day=${day}`, headers })).statusCode, 429)
  } finally { await app.close(); closeDb() }
})
