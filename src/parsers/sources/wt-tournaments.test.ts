import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, test } from 'node:test'
import {
  closeDb,
  getTssBattleBySessionId,
  getTssTournament,
  initDb,
  listTssBattles,
  upsertTssBattle,
  upsertTssTournament,
} from '../../db/index.js'
import { PlayerStatsCoordinator } from '../../player-stats/comparison.js'
import { buildServer } from '../../web/index.js'
import { closeWorkerPool } from '../../workers/pool.js'
import { resetWtTransportState } from './wt-request.js'
import {
  extractMatchDescriptors,
  ingestPendingTssBattles,
  parseActiveTournaments,
  parseTssBattleList,
  runTournamentsPoll,
  tssReplayPartUrl,
  tssSessionIdToHex,
} from './wt-tournaments.js'

const FIXTURE_HEX = '2b315cb70032e95f'
const FIXTURE_DECIMAL = BigInt(`0x${FIXTURE_HEX}`).toString() // 3112370758525806943

beforeEach(() => {
  initDb(':memory:', { allowCreate: true })
  resetWtTransportState()
})

afterEach(() => {
  closeDb()
})

test('tssSessionIdToHex and tssReplayPartUrl format 16-char lowercase hex CDN URLs', () => {
  assert.equal(tssSessionIdToHex('255'), '00000000000000ff')
  assert.equal(
    tssReplayPartUrl(FIXTURE_DECIMAL, 0),
    `https://wt-game-replays.warthunder.com/${FIXTURE_HEX}/0000.wrpl`,
  )
  assert.equal(
    tssReplayPartUrl(FIXTURE_DECIMAL, 3),
    `https://wt-game-replays.warthunder.com/${FIXTURE_HEX}/0003.wrpl`,
  )
  assert.throws(() => tssSessionIdToHex('not-a-number'), /Invalid TSS battle session ID/)
})

test('parseActiveTournaments, extractMatchDescriptors, and parseTssBattleList handle Swiss and bracket shapes', () => {
  const active = parseActiveTournaments({
    status: 'OK',
    data: [
      {
        tournamentID: '25923',
        name: 'Tank RB 4x4 Swiss',
        typeTournament: 'swiss',
        game_mode: 'realistic',
        statistic_group: 'tank',
        count_players: 4,
        status: 'started',
        prize_pool: '10000 GE',
      },
    ],
  })
  assert.equal(active.length, 1)
  assert.equal(active[0]?.tournamentId, '25923')
  assert.equal(active[0]?.teamSize, 4)

  const matches = extractMatchDescriptors(
    { data: { all_matches: [{ idMatch: '940766', typeBracket: 'swiss' }] } },
    { status: 'OK', data: { GroupMatch: [{ id_match: '940767' }] } },
    true,
  )
  assert.deepEqual(matches, [
    { matchId: '940766', bracketType: 'Swiss' },
    { matchId: '940767', bracketType: 'Swiss' },
  ])

  const battles = parseTssBattleList([
    { name: 'Round 1', url: FIXTURE_DECIMAL, winner: 'TeamA', statusReplay: 'ready', teamA: 'TeamA', teamB: 'TeamB' },
  ])
  assert.equal(battles.length, 1)
  assert.equal(battles[0]?.cdnUrl, `https://wt-game-replays.warthunder.com/${FIXTURE_HEX}/0000.wrpl`)
})

test('runTournamentsPoll stores TSS tournaments and battles and serves /api/tournaments endpoints', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url)
    resetWtTransportState()
    if (href.startsWith('https://wt-game-replays.warthunder.com/')) {
      return new Response('Not Found', { status: 404 })
    }
    const body = init?.body !== undefined && init?.body !== null ? String(init.body) : ''
    if (body.includes('action=GetActiveTournaments')) {
      return Response.json({
        status: 'OK',
        data: [
          {
            tournamentID: '26534',
            name: 'Air RB 2x2',
            typeTournament: 'double_elimination',
            game_mode: 'realistic',
            statistic_group: 'aircraft',
            count_players: 2,
            status: 'running',
          },
        ],
      })
    }
    if (href.includes('action=DetailTournament')) {
      return Response.json({ tournamentID: '26534', typeTournament: 'double_elimination', name: 'Air RB 2x2' })
    }
    if (body.includes('action=GetListAllTeam')) {
      return Response.json({ status: 'OK', listTeamsReady: [{ teamID: '1284163', name: 'Alpha' }] })
    }
    if (body.includes('action=infoTeam')) {
      return Response.json({ users_team: [{ userID: '1001', nick: 'PilotA' }] })
    }
    if (body.includes('action=get_shedule_matches')) {
      return Response.json({ status: 'OK', data: { all_matches: [{ idMatch: '940766', typeBracket: 'Winner' }] } })
    }
    if (body.includes('action=GetArrayBracketData')) {
      return Response.json({ status: 'OK', data: { Winner: [] } })
    }
    if (href.includes('action=getListAllBattles')) {
      return Response.json([
        { name: 'Final G1', url: FIXTURE_DECIMAL, winner: 'Alpha', statusReplay: 'ok', teamA: 'Alpha', teamB: 'Bravo' },
      ])
    }
    throw new Error(`Unexpected fetch ${href} ${body}`)
  })

  const res = await runTournamentsPoll(new AbortController().signal, { cacheDirectory: null })
  assert.match(res.summary, /TSS tournaments: 1 · new battles: 1/)

  const stored = getTssTournament('26534')
  assert.equal(stored?.name, 'Air RB 2x2')
  const battles = listTssBattles('26534')
  assert.equal(battles.length, 1)
  assert.equal(battles[0]?.sessionId, FIXTURE_DECIMAL)
  assert.equal(battles[0]?.ingestStatus, 'expired')

  const app = buildServer({
    getBotStatus: () => ({ online: true, tag: 'bot#1', guilds: 1, uptimeSec: 1 }),
    refreshVoice: async () => ({ players: 0, clans: 0 }),
    playerStats: new PlayerStatsCoordinator({ externalServices: [], externalSource: 'official-profile' }),
  })
  t.after(() => app.close())

  const listRes = await app.inject({
    method: 'GET',
    url: '/api/tournaments',
    headers: { host: '127.0.0.1:3000' },
  })
  assert.equal(listRes.statusCode, 200)
  assert.equal((listRes.json() as { tournaments: unknown[] }).tournaments.length, 1)

  const detailRes = await app.inject({
    method: 'GET',
    url: '/api/tournaments/26534',
    headers: { host: '127.0.0.1:3000' },
  })
  assert.equal(detailRes.statusCode, 200)
  const detail = detailRes.json() as { tournament: { name: string }; battles: Array<{ sessionId: string }> }
  assert.equal(detail.tournament.name, 'Air RB 2x2')
  assert.equal(detail.battles[0]?.sessionId, FIXTURE_DECIMAL)
})

test('ingestPendingTssBattles decodes real WRPL replay parts in the worker pool without touching data/replays', async (t) => {
  const dir = `benchmarks/fixtures/replays/${FIXTURE_HEX}`
  const fixtureParts = [0, 1, 2, 3, 4, 5].map((i) => readFileSync(`${dir}/${String(i).padStart(4, '0')}.wrpl`))

  upsertTssTournament({
    tournamentId: '26535',
    name: 'Ground RB 8x8',
    type: 'swiss',
    gameMode: 'realistic',
    statisticGroup: 'tank',
    teamSize: 8,
    status: 'running',
    startsAt: null,
    endsAt: null,
    prizePool: null,
    detailsJson: null,
    teamsJson: null,
    standingsJson: null,
    scheduleJson: null,
    updatedAt: 1_796_600_000,
  })
  upsertTssBattle({
    sessionId: FIXTURE_DECIMAL,
    tournamentId: '26535',
    matchId: '100',
    bracketType: 'Swiss',
    battleName: 'Match 1',
    teamA: 'Alpha',
    teamB: 'Bravo',
    winner: 'Alpha',
    statusReplay: 'ready',
    cdnUrl: tssReplayPartUrl(FIXTURE_DECIMAL, 0),
    nowSec: 1_796_600_000,
  })

  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const match = /\/(\d{4})\.wrpl$/.exec(String(url))
    if (!match) return new Response('Not Found', { status: 404 })
    const idx = Number(match[1])
    const buf = fixtureParts[idx]
    if (!buf) return new Response('Not Found', { status: 404 })
    const headers = new Headers(init?.headers)
    if (headers.get('range') === 'bytes=0-0') {
      return new Response(buf.subarray(0, 1), { status: 206, headers: { 'content-length': '1' } })
    }
    return new Response(buf, { status: 200, headers: { 'content-length': String(buf.length) } })
  })

  t.after(() => closeWorkerPool())
  const result = await ingestPendingTssBattles(new AbortController().signal, 1, {
    cacheDirectory: null,
  })
  const updated = getTssBattleBySessionId(FIXTURE_DECIMAL)
  assert.deepEqual(result, { parsed: 1, expired: 0, failed: 0 }, updated?.ingestError ?? 'unexpected ingest failure')
  assert.equal(updated?.ingestStatus, 'done')
  assert.ok(updated?.parsedJson)
  const parsed = JSON.parse(updated.parsedJson) as {
    sessionHex: string
    partsCount: number
    players: unknown[]
    durationSec: number
  }
  assert.equal(parsed.sessionHex, FIXTURE_HEX)
  assert.equal(parsed.partsCount, 6)
  assert.ok(parsed.players.length > 0)
  assert.ok(parsed.durationSec > 0)
})
