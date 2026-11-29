import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  closeDb, getClanCrawls, getSquadronDayBattleIds, initDb, saveBattle, saveClanLeaderboard, SITE_SQL,
  type BattleInput, type BattlePlayerInput,
} from '../db/index.js'
import { closeWorkerPool, runWorkerTask } from '../workers/pool.js'
import { buildServer } from './index.js'
import { squadronBenchmark, squadronPlaces, squadronRatingOpportunity } from './squadron-assessment.js'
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
    let periodExpected
    const period = { fromTs: DAY + 90 * 60, toTs: DAY + 3 * HOUR }
    try {
      expected = readSquadronDay('WLILY', day, DAY + 12 * HOUR, reader)
      assert.ok(expected)
      assert.deepEqual(expected.totals, { battles: 3, wins: 1, losses: 1, pending: 1 })
      assert.deepEqual(expected.battles.map(item => item.sessionId), ['1', '2', '3'])
      assert.deepEqual(expected.battles.map(item => item.psrChange), [32, -32, null])
      assert.deepEqual(expected.battles[0]?.players.map(item => item.userId), ['11', '12'])
      assert.deepEqual(expected.rating, { before: { value: 10_000, at: DAY - 1 }, after: { value: 10_050, at: DAY + 4 * HOUR }, change: 50 })
      assert.equal(expected.truncated, false)
      periodExpected = readSquadronDay('WLILY', day, DAY + 12 * HOUR, reader, period)
      assert.ok(periodExpected)
      assert.equal(periodExpected.fromTs, period.fromTs)
      assert.equal(periodExpected.toTs, period.toTs)
      assert.deepEqual(periodExpected.battles.map(item => item.sessionId), ['2'])
      assert.equal(periodExpected.rating.before?.value, 10_000)
      assert.equal(periodExpected.rating.after?.value, 10_000)
      assert.equal(periodExpected.rating.change, 0, 'later day gains do not belong to an earlier gathering')
      assert.throws(() => readSquadronDay('WLILY', day, DAY + 12 * HOUR, reader,
        { fromTs: DAY - 1, toTs: DAY + HOUR }), /Invalid squadron day period/)
      const plan = reader.prepare(`EXPLAIN QUERY PLAN ${SITE_SQL.squadronDayBattles}`).all(
        DAY, DAY + 86_400, ...Array.from({ length: 8 }, () => OURS), 501,
      ) as { detail: string }[]
      assert.match(plan[0]?.detail ?? '', /SEARCH b USING .*idx_battles_start/)
      assert.ok(plan.some(row => /SEARCH bp(?: EXISTS)? USING .*session_id=/.test(row.detail)))
      assert.equal(getSquadronDayBattleIds([OURS], DAY, DAY + 86_400, 1, reader).length, 1)
    } finally { reader.close() }

    const actual = await runWorkerTask({ kind: 'read-squadron-day', input: { dbPath, clan: 'wlily', day, now: DAY + 12 * HOUR } })
    assert.deepEqual(actual, expected, 'worker connection never relies on an initialized main-thread database')
    const periodActual = await runWorkerTask({ kind: 'read-squadron-day', input: {
      dbPath, clan: 'wlily', day, now: DAY + 12 * HOUR, period,
    } })
    assert.deepEqual(periodActual, periodExpected)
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

test('private day API keeps period caches separate and validates elapsed bounds', async () => {
  initDb(':memory:')
  const start = DAY - 86_400
  const yesterday = new Date(start * 1000).toISOString().slice(0, 10)
  saveClanLeaderboard([{ tag: OURS, name: 'WLILY', rating: 1000, position: 50, members: 20, battles: 10, wins: 5 }], start)
  saveClanLeaderboard([{ tag: OURS, name: 'WLILY', rating: 1100, position: 50, members: 20, battles: 12, wins: 6 }], start + 2 * HOUR)
  saveClanLeaderboard([{ tag: OURS, name: 'WLILY', rating: 1120, position: 50, members: 20, battles: 14, wins: 7 }], start + 8 * HOUR)
  const app = buildServer({
    getBotStatus: () => ({ online: false, tag: null, guilds: 0, uptimeSec: 0 }),
    refreshVoice: async () => ({ players: 0, clans: 0 }),
    playerStats: { lookup: () => ({ status: 'not_found' as const }) },
  }, undefined, { host: '0.0.0.0', token: 'test-secret' })
  const headers = { authorization: 'Bearer test-secret' }
  const base = `/api/squadron-day?clan=WLILY&day=${yesterday}`
  try {
    assert.equal((await app.inject(base)).statusCode, 401)
    const whole = await app.inject({ url: base, headers })
    assert.equal(whole.statusCode, 200)
    assert.equal(whole.json().rating.change, 120)
    const from = start + 3 * HOUR
    const period = await app.inject({ url: `${base}&fromTs=${from}&toTs=${start + 9 * HOUR}`, headers })
    assert.equal(period.statusCode, 200)
    assert.equal(period.json().fromTs, from)
    assert.equal(period.json().rating.before.value, 1100)
    assert.equal(period.json().rating.after.value, 1120)
    assert.equal(period.json().rating.change, 20)
    const unchanged = await app.inject({ url: `${base}&fromTs=${from}&toTs=${start + 6 * HOUR}`, headers })
    assert.equal(unchanged.json().rating.change, 0)
    const settled = await app.inject({ url: `${base}&fromTs=${from}&toTs=${start + 6 * HOUR}&settleRating=true`, headers })
    assert.deepEqual(settled.json().official, {
      baseline: { value: 1100, at: start + 2 * HOUR, battles: 12, wins: 6, place: 1 },
      snapshots: [{ value: 1120, at: start + 8 * HOUR, battles: 14, wins: 7, place: 1 }],
    })
    assert.equal(settled.json().toTs, start + 6 * HOUR, 'late ratings do not extend the battle period')
    assert.equal(settled.json().rating.change, 0)
    assert.equal((await app.inject({ url: base, headers })).json().rating.change, 120)
    for (const query of [
      `fromTs=${from}`, `toTs=${from}`, 'settleRating=true', `fromTs=${from}&toTs=${from}`,
      `fromTs=${from}&toTs=${from - 1}`, `fromTs=${start - 1}&toTs=${from}`,
      `fromTs=${from}&toTs=${start + 86_401}`, `fromTs=${from + 0.5}&toTs=${from + 1}`,
    ]) assert.equal((await app.inject({ url: `${base}&${query}`, headers })).statusCode, 400)
  } finally { await app.close(); closeDb() }
})

test('a live gathering reads new replays and the targeted leaderboard place without waiting for cache expiry', async t => {
  const fromTs = DAY + HOUR
  const toTs = fromTs + 600
  const now = toTs + 30
  t.mock.method(Date, 'now', () => now * 1_000)
  initDb(':memory:')
  const squadron = { tag: OURS, name: 'WLILY', rating: 28_201, position: 70, members: 20, battles: 10, wins: 5 }
  saveClanLeaderboard([squadron], fromTs - 60)
  const requested: string[] = []
  const app = buildServer({
    getBotStatus: () => ({ online: false, tag: null, guilds: 0, uptimeSec: 0 }),
    refreshVoice: async () => ({ players: 0, clans: 0 }),
    playerStats: { lookup: () => ({ status: 'not_found' as const }) },
    requestSquadronLeaderboardRefresh: core => { requested.push(core) },
  })
  const url = `/api/squadron-day?clan=WLILY&day=${day}&fromTs=${fromTs}&toTs=${toTs}&settleRating=true`
  try {
    const initial = await app.inject(url)
    assert.equal(initial.statusCode, 200)
    assert.equal(initial.headers['cache-control'], 'private, no-store')
    assert.deepEqual(initial.json().battles, [])
    saveBattle(battle('1', fromTs + 1, 1))
    saveClanLeaderboard([{ ...squadron, position: 69, rating: 28_240, battles: 11, wins: 6 }], now, { targeted: true })
    const updated = await app.inject(url)
    assert.equal(updated.json().totals.wins, 1)
    assert.deepEqual(updated.json().official.snapshots, [
      { value: 28_240, at: now, battles: 11, wins: 6, place: 69 },
    ])
    assert.deepEqual(getClanCrawls(0).map(crawl => crawl.capturedAt), [fromTs - 60])
    assert.deepEqual(requested, ['wlily', 'wlily'])
  } finally { await app.close(); closeDb() }
})

test('the comparison uses prior battles near the same place and rating and counts top-20 changes', () => {
  initDb(':memory:')
  try {
    const blockers = Array.from({ length: 5 }, (_, i) => ({
      tag: `=OTHER${i}=`, name: `Other${i}`, position: i + 1, rating: 25_000, members: 20, battles: 200, wins: 100,
    }))
    for (const [hour, rating, battles, wins, ahead] of [
      [1, 20_000, 0, 0, true], [2, 20_010, 60, 12, true],
      [3, 20_020, 120, 48, false], [4, 20_030, 180, 78, false], [6, 20_040, 240, 78, false],
    ] as const) {
      saveClanLeaderboard([
        ...(ahead ? blockers : []),
        { tag: OURS, name: 'WLILY', position: ahead ? 6 : 1, rating, members: 21, battles, wins },
      ], DAY + hour * HOUR)
    }
    const start = DAY + 5 * HOUR
    const placeAt = squadronPlaces(new Set(['wlily']), start)
    assert.equal(placeAt(DAY + 2 * HOUR), 6)
    assert.equal(placeAt(start), 1)
    assert.deepEqual(squadronBenchmark('wlily', DAY, start, 20_030, placeAt), { battles: 60, wins: 30 })
    assert.deepEqual(squadronBenchmark('wlily', DAY, start, 20_030, () => null), { battles: 180, wins: 78 })
    assert.equal(squadronBenchmark('wlily', DAY, start, 35_000, placeAt), null)

    const roster = new Map<string, number>(Array.from({ length: 19 }, (_, i) => [`Veteran${i}`, 1600]))
    roster.set('Cutoff', 1490)
    roster.set('Pilot', 1485)
    assert.deepEqual(squadronRatingOpportunity(roster, new Map([
      ['Pilot', { before: 1485, enemyPsr: 1500, psr: 1502, change: 17, formulaMiss: null }],
    ])), { win: 12, loss: -1 })
    assert.equal(roster.get('Pilot'), 1502)
  } finally { closeDb() }
})
