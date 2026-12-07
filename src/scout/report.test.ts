import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { emitBattleLifecycle } from '../battle-lifecycle.js'
import {
  closeDb,
  getScoutAnonymousPlayers,
  getScoutFakeNames,
  getScoutPlayerRows,
  getScoutRecentPlayers,
  getScoutSessionRosters,
  getScoutStatSharkBattles,
  getScoutTeamRows,
  initDb,
  saveBattle,
  saveItems,
  upsertClans,
  type BattleInput,
  type BattlePlayerInput,
  type ScoutTeamRow,
} from '../db/index.js'
import type { VehicleDict } from '../wrpl/vehicles.js'
import { attachVehicleRatingHistory, recordVehicleRatingSnapshot } from '../wrpl/vehicle-ratings.js'
import {
  SCOUT_COLOR_GUESS,
  SCOUT_COLOR_SESSION,
  formatScoutImageReport,
  formatScoutReport,
  percent,
  plainVehicleName,
  squadronLabel,
} from './format.js'
import { predictKnownTeam, predictScout, setupFromPlayers, type KnownTeamPrediction, type ScoutBattle } from './model.js'
import { IN_VEHICLE_WITH_ICON, IN_VEHICLE_WITHOUT_ICON } from './flag-evidence.js'
import { recentScoutReplay, waitForScoutReplay } from './replay-refresh.js'
import {
  allyAir,
  enemyPredictionUnreadRows,
  enemySeats,
  findRecentRematch,
  findSquadrons,
  nickKey,
  recentNicks,
  refreshScoutImage,
  scoutBattlesFromRows,
  scoutPredictionRecord,
  scoutVehicleRatings,
  summarizeEnemySquadronCap,
  summarizeSessionRosters,
  waitForStatShark,
  type ScoutImageReport,
  type ScoutReport,
} from './report.js'
import type { ScoutPositionsDisplay } from './position-worker.js'

function player(userId: string, nick: string, team: number, clanTag: string, vehicles: string[]): BattlePlayerInput {
  return {
    userId, nick, clanTag, team,
    kills: 0, groundKills: 0, navalKills: 0, aiKills: 0, aiGroundKills: 0, assists: 0, deaths: 0,
    captureZone: 0, damageZone: 0, score: 0, awardDamage: 0, teamKills: 0, squadId: 4095 + team,
    vehicle: vehicles[0] ?? null, vehicles, playedVehicles: vehicles.slice(0, 1), disconnected: false, slot: null, title: null, autoSquad: null,
  }
}

function battle(sessionId: string, startTime: number, players: BattlePlayerInput[]): BattleInput {
  return {
    sessionId, sessionHex: sessionId.padStart(16, '0'), missionName: 'm', level: 'l', gameMode: null, battleType: null,
    environment: null, status: null, startTime, durationSec: 300, endTimeMs: 0, teamWon: 1, gameVersion: null,
    missionSettings: null, players, kills: [], chat: [], eventsBlob: Buffer.from('x'),
  }
}

test('late replay refresh accepts only a previously listed, finished battle with the enemy team', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-scout-refresh-'))
  const file = path.join(root, 'scout.db')
  const postedAt = Math.floor(Date.now() / 1000) - 5
  const userIds = new Set(['10', '11', '12', '13'])
  const roster = [...userIds].map((id) => player(id, `Enemy${id}`, 2, 'ENEMY', ['tank_a']))
  const abort = new AbortController()
  try {
    initDb(file, { allowCreate: true })
    const database = new DatabaseSync(file)
    try {
      function commit(sessionId: string, offset: number, listedAt: number, players = roster): void {
        saveItems('wt-replays', [{ externalId: sessionId, title: 'Battle', data: {} }])
        database.prepare('UPDATE items SET first_seen_at = ? WHERE external_id = ?').run(listedAt, sessionId)
        saveBattle(battle(sessionId, postedAt + offset - 300, players))
        emitBattleLifecycle({ kind: 'committed', sessionId })
      }

      const first = waitForScoutReplay(userIds, postedAt, abort.signal)
      const simultaneous = waitForScoutReplay(userIds, postedAt, abort.signal)
      assert.ok(first && simultaneous)
      commit('100', 30, postedAt - 10)
      commit('101', -30, postedAt + 1)
      commit('102', -600, postedAt - 10)
      commit('103', -10, postedAt - 10, roster.map((p, index) => ({ ...p, team: index % 2 + 1 })))
      assert.equal(recentScoutReplay(userIds, postedAt), undefined)
      commit('104', -15, postedAt - 10)
      assert.deepEqual(await Promise.all([first, simultaneous]), ['104', '104'])
      commit('105', -45, postedAt - 10)
      assert.equal(recentScoutReplay(userIds, postedAt), '104')
      assert.equal(await waitForScoutReplay(userIds, postedAt, abort.signal), '104')
    } finally {
      database.close()
    }
  } finally {
    abort.abort()
    closeDb()
    rmSync(root, { recursive: true, force: true })
  }
})

test('late replay waits are bounded and cancel on shutdown', async () => {
  const abort = new AbortController()
  const now = Math.floor(Date.now() / 1000)
  const userIds = new Set(['901', '902', '903', '904'])
  const pending = Array.from({ length: 33 }, () => waitForScoutReplay(userIds, now, abort.signal))
  try {
    assert.ok(pending.slice(0, 32).every(Boolean))
    assert.equal(pending[32], null)
    assert.equal(waitForScoutReplay(new Set(['1']), now), null)
    assert.equal(waitForScoutReplay(userIds, now - 120), null)
  } finally {
    abort.abort()
  }
  assert.ok((await Promise.all(pending)).every((sessionId) => sessionId === null))
  assert.equal(waitForScoutReplay(userIds, now, abort.signal), null)
})

test('a late prior replay retains its old rating without restoring an over-cap vehicle to the forecast', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'wtbot-scout-ratings-'))
  const now = 1_800_000_000
  const catalog: VehicleDict = {
    aircraft: { name: 'Aircraft', cls: 'F', country: 'ussr', groundRbBr: 8.3 },
    tank: { name: 'Tank', cls: 'T', country: 'ussr', groundRbBr: 8 },
  }
  try {
    await recordVehicleRatingSnapshot({
      revision: 'a'.repeat(40), gameVersion: '2.61.0.60', observedAt: now - 1_200, ratings: { aircraft: 8, tank: 8 },
    }, directory)
    await recordVehicleRatingSnapshot({
      revision: 'b'.repeat(40), gameVersion: '2.61.0.61', observedAt: now - 60, ratings: { aircraft: 8.3, tank: 8 },
    }, directory)
    await attachVehicleRatingHistory(catalog, directory)
    const earlier: ScoutBattle = {
      sessionId: 'earlier', gameVersion: '2.61.0.60', startTime: now - 360, endTime: now - 70, availableAt: now,
      players: [{ userId: 'p1', nick: 'one', vehicle: 'aircraft', lineup: ['aircraft', 'tank'] }],
    }
    const ratings = scoutVehicleRatings(catalog, now)
    assert.equal(ratings.battleBrOf(earlier)('aircraft'), 8)
    const prediction = predictKnownTeam({
      players: [{ userId: 'p1', nick: 'one' }], unknownPlayers: 0, battles: [earlier], now,
      stages: [{ startsAt: now - 86_400, endsAt: now + 86_400, maxBr: 8 }],
      classOf: id => catalog[id]?.cls ?? '?', nationOf: id => catalog[id]?.country ?? '?',
      capSpawns: new Map([['aircraft', 200], ['tank', 100]]), ...ratings,
    })
    const seat = prediction.players[0]!
    assert.equal(seat.battlesAtCap, 1)
    assert.deepEqual(seat.vehicles.map(({ vehicleId }) => vehicleId), ['tank'])
    assert.ok(!seat.newVehicles.some(({ vehicleId }) => vehicleId === 'aircraft'))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('squadron lookup by tag or name, decorations ignored; the history reader returns its rows', () => {
  initDb(':memory:')
  try {
    upsertClans([{ tag: '=WLILY=', name: 'White Lily' }, { tag: '[WLX]', name: 'Other' }])
    const squad = (team: number, tag: string) =>
      Array.from({ length: 5 }, (_, i) => player(String(team * 10 + i), `nick${team}-${i}`, team, tag, ['tank_a', 'plane_b']))
    saveBattle(battle('100', 1_000_000, [...squad(1, '╀WLILY╀'), ...squad(2, '[ENEMY]')]))
    assert.deepEqual(findSquadrons('wlily').map((s) => s.core), ['wlily'])
    const [wlily] = findSquadrons('WLILY')
    assert.ok(wlily)
    assert.equal(wlily.displayTag, '=WLILY=')
    assert.equal(wlily.inReplays, true)
    assert.deepEqual([...wlily.tags].sort(), ['=WLILY=', '╀WLILY╀'])
    assert.equal(findSquadrons('white li')[0]?.core, 'wlily')
    assert.deepEqual(findSquadrons('wl').map((s) => s.core), ['wlily', 'wlx'])
    assert.equal(findSquadrons('enemy')[0]?.inReplays, true)
    assert.deepEqual(findSquadrons('zzz'), [])
    const rows = getScoutTeamRows(wlily.tags, 999_000, 1_001_000)
    assert.equal(rows.length, 5)
    assert.equal(rows[0]!.vehicle, 'tank_a')
    assert.throws(() => getScoutTeamRows(wlily.tags, 5, 5), RangeError)
  } finally {
    closeDb()
  }
})

test('screenshot candidates keep the latest usable nick and tag within the replay window', () => {
  initDb(':memory:')
  try {
    saveBattle(battle('1', 1_000_000, [player('7', 'OldNick', 2, '-OLD-', ['tank_a'])]))
    saveBattle(battle('2', 1_000_600, [
      { ...player('7', 'coop/Bot191', 2, '-BLOB1-', ['tank_a']), slotNick: 'Jerrykuk' },
      player('8', 'Other', 2, '-BLOB1-', ['tank_a']),
    ]))
    saveBattle(battle('3', 1_001_200, [
      player('8', 'coop/Bot5', 2, '-CHANGED-', ['tank_a']),
      player('9', 'coop/Bot6', 2, '-CHANGED-', ['tank_a']),
      player('-10', 'AI', 2, '', ['tank_a']),
    ]))
    assert.deepEqual(getScoutRecentPlayers(999_000), [
      { userId: '7', nick: 'Jerrykuk', clanTag: '-BLOB1-' },
      { userId: '8', nick: 'Other', clanTag: '-BLOB1-' },
    ])
    assert.deepEqual(getScoutRecentPlayers(1_001_200), [])
  } finally {
    closeDb()
  }
})

test('anonymous players: a squadron\'s players stored with a fake name, their latest real nick and start', () => {
  initDb(':memory:')
  try {
    saveBattle(battle('1', 1_000_000, [
      { ...player('7', 'Otamanchikk', 2, '-BLOB1-', ['tank_a']), fakeName: 'Abraham5625' },
      player('8', 'Plain', 2, '-BLOB1-', ['tank_a']),
      { ...player('9', 'Elsewhere', 1, '=OTHER=', ['tank_a']), fakeName: 'Cassidy35' },
    ]))
    saveBattle(battle('2', 1_000_600, [{ ...player('7', 'Otamanchikk', 2, '-BLOB1-', ['tank_a']), fakeName: 'Kodey9559' }]))
    assert.deepEqual(getScoutAnonymousPlayers(['-BLOB1-'], 999_000), [{ userId: '7', nick: 'Otamanchikk', lastSeen: 1_000_600 }])
    assert.deepEqual(getScoutAnonymousPlayers(['-BLOB1-'], 1_000_601), [])
    assert.deepEqual(getScoutAnonymousPlayers([], 0), [])
    assert.deepEqual(getScoutFakeNames().sort(), ['Abraham5625', 'Cassidy35', 'Kodey9559'])
  } finally {
    closeDb()
  }
})

const row = (sessionId: string, team: number, userId: string, startTime: number, vehicle: string | null): ScoutTeamRow => ({
  sessionId, team, userId, nick: `n${userId}`, vehicle, vehicles: JSON.stringify(['a', 'b']), startTime, durationSec: 300, ingestedAt: startTime + 330,
})

test('rows become one battle per team with at least four of the squadron; guests on other teams are dropped', () => {
  const rows = [
    ...['1', '2', '3', '4'].map((id) => row('s1', 1, id, 100, 'a')),
    ...['5', '6', '7'].map((id) => row('s1', 2, id, 100, 'b')),
    { ...row('s2', 1, '1', 900, 'a'), vehicles: 'not json' },
    ...['2', '3', '4'].map((id) => row('s2', 1, id, 900, 'b')),
  ]
  const battles = scoutBattlesFromRows(rows)
  assert.deepEqual(battles.map((b) => b.sessionId), ['s1', 's2'])
  assert.equal(battles[0]!.endTime, 400)
  assert.deepEqual(battles[1]!.players[0]!.lineup, [])
  assert.deepEqual(recentNicks(battles), ['n1', 'n2', 'n3', 'n4'])
})

test('nick keys ignore case, spaces and the platform suffix', () => {
  assert.equal(nickKey(' Ro2069@live '), nickKey('ro2069'))
  assert.notEqual(nickKey('ro2069'), nickKey('ro2068'))
})

test('the reply names the air chance and every likely player; percents never claim certainty', () => {
  assert.equal(percent(0.004), '<1%')
  assert.equal(percent(0.996), '>99%')
  assert.equal(percent(0.5), '50%')
  assert.equal(squadronLabel('╍Nrst╎', 'North_Steel'), 'Nrst North_Steel')
  assert.equal(squadronLabel('[QUEUE]', 'Queue'), 'QUEUE')
  assert.equal(squadronLabel('=ABC=', null), 'ABC')
  // A name that starts with the tag stands alone; a longer word that only begins with it does not.
  assert.equal(squadronLabel('-BLOB1-', 'BLOB1 CZ-SK comunity'), 'BLOB1 CZ-SK comunity')
  assert.equal(squadronLabel('=ABC=', 'abc-Team'), 'abc-Team')
  assert.equal(squadronLabel('=ABC=', 'ABCdef'), 'ABC ABCdef')
  assert.equal(plainVehicleName('▄M163'), 'M163')
  assert.equal(plainVehicleName('␗T-26'), 'T-26')
  assert.equal(plainVehicleName('AMX-30 (1972)'), 'AMX-30 (1972)')
  const vehicles: VehicleDict = {
    plane: { name: '▄Vautour IIN', cls: 'F', country: 'france' },
    tank: { name: 'Leopard 1', cls: 'T', country: 'germany' },
  }
  const start = 1_791_300_000
  const team = (id: string, t: number): ScoutBattle => ({
    sessionId: id, startTime: t, endTime: t + 300, availableAt: t + 330,
    players: Array.from({ length: 8 }, (_, i) => ({ userId: `${i}`, nick: i === 0 ? '_under_score_' : `p${i}`, vehicle: i < 3 ? 'plane' : 'tank', lineup: ['plane', 'tank'] })),
  })
  const now = start + 1000
  const prediction = predictScout({
    battles: [team('a', start), team('b', start + 400)],
    now,
    stages: [{ startsAt: start - 86_400, endsAt: start + 86_400, maxBr: 8 }],
    classOf: (id) => vehicles[id]?.cls ?? '?',
  })
  const report: ScoutReport = {
    squadron: { core: 'abc', tags: ['=ABC='], displayTag: '=ABC=', name: 'Alpha', position: 3, inReplays: true },
    prediction,
    battleCount: 2,
    hint: { nick: 'ghost', matched: false },
    vehicles,
    now,
  }
  const text = formatScoutReport(report)
  assert.equal(text.title, 'ABC Alpha')
  assert.equal(text.color, SCOUT_COLOR_SESSION)
  assert.match(text.description, /mid-session/)
  assert.match(text.description, /\n\n\*\*Air:\*\* at least one aircraft or helicopter — \S+%$/)
  assert.doesNotMatch(text.description, /setup|expected/)
  assert.match(text.description, /\*\*ghost\*\* is not in their recent battles/)
  assert.deepEqual(text.fields.map((field) => field.name), ['Aircraft · 3', 'Tanks · 5'])
  assert.match(text.fields[0]!.value, /^\\_under\\_score\\_ — \*\*Vautour IIN\*\* \(\d+%\)/m)
  assert.match(text.fields[1]!.value, /^p3 — \*\*Leopard 1\*\* \(\d+%\)/m)
  assert.equal(text.fields[1]!.value.split('\n').length, 5)
  const empty = formatScoutReport({ ...report, prediction: predictScout({ battles: [], now, stages: [], classOf: () => '?' }) })
  assert.match(empty.description, /No battles stored/)
  assert.equal(empty.color, SCOUT_COLOR_GUESS)
})

test('a screenshot reply keeps the method out: a tip for a later screenshot only when no flags were read', () => {
  const vehicles: VehicleDict = { de_tank: { name: 'Leopard 2K', cls: 'T', country: 'germany', operator: 'germany_modern' } }
  const prediction: KnownTeamPrediction = {
    maxBr: 8,
    lastTogether: null,
    lastHadAir: false,
    players: [{
      userId: 'a', nick: 'A', playChance: 1, battlesAtCap: 3, unseenChance: 0.1, newVehicles: [], lineup: ['de_tank'],
      vehicles: [{ vehicleId: 'de_tank', chance: 0.9 }],
      classChances: { F: 0, H: 0, T: 1, L: 0, AA: 0 },
    }],
    setup: setupFromPlayers([{ classChances: { F: 0, H: 0, T: 1, L: 0, AA: 0 } }]),
    flags: { icons: ['germany_modern', 'usa', 'usa_modern', 'south_africa'], operatorChance: 1 },
  }
  const report: ScoutImageReport = {
    squadron: null, allySquadron: null, prediction, recognised: 1, anonymous: null, unread: ['Unknown'], enemyFlags: { read: 4, rowsWithout: 0 }, statShark: { players: 0, pending: false }, vehicles, now: 0,
  }
  const air = '**Air:** at least one aircraft or helicopter — <1%'
  const used = formatScoutImageReport(report)
  assert.equal(used.title, 'Enemy team')
  assert.equal(used.description, air)
  assert.deepEqual(used.fields, [{ name: 'Tanks · 1', value: 'A — **Leopard 2K** (90%)' }, { name: 'Not recognised · 1', value: '"Unknown"' }])
  const withPositions: ScoutImageReport = {
    ...report,
    positions: {
      mission: 'mission', title: 'Test map', source: 'scoreboard',
      grid: { zeroX: -1000, zeroZ: 1000, sizeX: 2000, sizeZ: 2000, step: 250 },
      forecast: {
        enemySide: null,
        alternatives: [{
          side: 'A',
          horizons: [{
            seconds: 90, referenceTeams: 25, referenceSquadronTeams: 0, confidence: 'medium',
              sectors: [{ point: [125, 125], atLeastOne: 0.5, atLeastTwo: 0.1 }],
              players: [{ nick: 'A', groundChance: .9, referenceTracks: 150, referencePlayerTracks: 5,
                points: [{ vehicleId: 'de_tank', point: [125, 125], chance: 0.4 }] }],
              air: [], airPlayers: [],
          }],
        }],
      },
      image: new ArrayBuffer(1),
    },
  }
  assert.deepEqual(formatScoutImageReport(withPositions, undefined, false, false), used)
  const positionText = formatScoutImageReport(withPositions).fields.map(field => field.value).join('\n')
  assert.match(positionText, /Test map/)
  assert.match(positionText, /chance within 100 m/)
  assert.match(positionText, /`1` A — Leopard 2K · D5 \(125, 125\) 40%/)
  assert.deepEqual(formatScoutImageReport({ ...report, positionContextMissing: true }, undefined, false, false), used)
  assert.equal(formatScoutImageReport({ ...report, enemyFlags: { read: 4, rowsWithout: 1 } }).description, air)
  const none = { ...report, prediction: { ...prediction, flags: null } }
  assert.equal(formatScoutImageReport({ ...none, enemyFlags: { read: 3, rowsWithout: 0 } }).description, air)
  const nobodyIn = formatScoutImageReport({ ...none, enemyFlags: { read: 0, rowsWithout: 2 } }).description
    assert.equal(nobodyIn, `${air}\nAll enemies are out of vehicles. Once most enemies are in vehicles, send a full Tab screenshot with both teams and the flags above them.`)
  const lineMissed = formatScoutImageReport({ ...none, enemyFlags: { read: 0, rowsWithout: 1 } }).description
    assert.equal(lineMissed, `${air}\nSend a full Tab screenshot with both teams and the flags above them for a sharper forecast.`)
  const before = formatScoutImageReport({ ...none, enemyFlags: { read: 0, rowsWithout: null } }).description
    assert.equal(before, `${air}\nOnce most enemies are in vehicles, send a full Tab screenshot with both teams and the flags above them.`)
  // A player guessed behind a fake name: counted as read, marked in their line.
  const hidden = formatScoutImageReport({ ...none, recognised: 0, enemyFlags: { read: 0, rowsWithout: 2 }, anonymous: { userId: 'a', nick: 'A', fakeName: 'Abraham5625' } })
    assert.match(hidden.description, /All enemies are out of vehicles/)
  assert.match(hidden.fields.map((field) => field.value).join('\n'), /^A \(probably: hidden as Abraham5625\) — \*\*Leopard 2K\*\* \(90%\)$/m)
})

test('enemy rows as flag seats: the game\'s order is the user ids as text, the screen\'s while scores tie', () => {
  // On screen in id order (scores tie): every row keeps its place, the unrecognised one too.
  const tied = enemySeats([{ userId: '120', row: 0 }, { userId: '87', row: 2 }], [1], ['parachute', null, null])
  assert.deepEqual(tied, [
    { place: 0, inVehicle: IN_VEHICLE_WITH_ICON },
    { place: 2, inVehicle: IN_VEHICLE_WITHOUT_ICON },
    { place: 1, inVehicle: IN_VEHICLE_WITHOUT_ICON },
  ])
  // A score moved '87' up: the ids give the order, the unrecognised row stands anywhere; no icon column, nothing known.
  const scored = enemySeats([{ userId: '87', row: 0 }, { userId: '120', row: 1 }], [2], null)
  assert.deepEqual(scored, [{ place: 1, inVehicle: null }, { place: 0, inVehicle: null }, { place: null, inVehicle: null }])
})

test('a visually occupied enemy row counts in the setup even without an OCR name', () => {
  const enemies = Array.from({ length: 5 }, (_, row) => ({ row, userId: String(100 + row), nick: `n${row}` }))
  const columns = { score: 0, air: 0, ground: 0, assists: null, captures: null, deaths: null }
  const icons: ('parachute' | null)[] = [null, null, null, null, null, null, 'parachute', null]
  const read = { rows: 8, enemyIcons: icons, enemyColumns: [null, null, null, null, null, null, null, columns] }
  const unreadRows = enemyPredictionUnreadRows(enemies, [5], read)
  assert.deepEqual(unreadRows, [5, 6, 7])
  assert.deepEqual(enemyPredictionUnreadRows(enemies, [5], { ...read, rows: 7 }), [5])
  const singleCell = { ...columns, air: null, ground: null }
  assert.deepEqual(enemyPredictionUnreadRows(enemies, [5], {
    ...read, enemyColumns: [null, null, null, null, null, null, null, singleCell],
  }), [5, 6])
  const prediction = predictKnownTeam({
    players: enemies, unknownPlayers: unreadRows.length, stages: [], battles: [], now: 0, classOf: () => '?',
  })
  assert.ok(Math.abs(Object.values(prediction.setup.expected).reduce((sum, value) => sum + value, 0) - 8) < 1e-9)
  assert.equal(prediction.players.length, enemies.length)
})

function refreshReport(maxBr: number, players = 0, pending = false): ScoutImageReport {
  return {
    squadron: null, allySquadron: null,
    prediction: { maxBr, lastTogether: null, lastHadAir: false, players: [], flags: null, setup: setupFromPlayers([]) },
    recognised: 0, anonymous: null, unread: [], enemyFlags: { read: 0, rowsWithout: null },
    statShark: { players, pending }, vehicles: {}, now: 100,
  }
}

test('the first usable StatShark snapshot updates the reply without waiting for later players', async () => {
  const failure = Promise.withResolvers<boolean>()
  const success = Promise.withResolvers<boolean>()
  const last = Promise.withResolvers<boolean>()
  const { firstUpdate, done } = waitForStatShark([failure.promise, success.promise, last.promise])
  const pending: Parameters<typeof refreshScoutImage>[1] = new Map()
  pending.set('statShark', done.then(() => ({ kind: 'statShark' })))
  pending.set('statSharkProgress', firstUpdate.then(updated => ({ kind: 'statSharkProgress', updated })))

  let players = 0
  const updates = refreshScoutImage(refreshReport(9.7, 0, true), pending, async () => refreshReport(9.7, players), undefined, null)
  const iterator = updates[Symbol.asyncIterator]()
  const early = iterator.next()
  failure.reject(new Error('profile failed'))
  players = 1
  success.resolve(true)
  assert.deepEqual((await early).value?.statShark, { players: 1, pending: true })

  players = 2
  last.resolve(true)
  assert.deepEqual((await iterator.next()).value?.statShark, { players: 2, pending: false })
  assert.equal((await iterator.next()).done, true)

  const aborted = new AbortController()
  const abandoned = waitForStatShark([new Promise<boolean>(() => {})], aborted.signal)
  aborted.abort()
  assert.deepEqual(await Promise.all([abandoned.firstUpdate, abandoned.done]), [false, undefined])
})

test('a position forecast prepared before a vehicle refresh is recomputed without overlapping work', async () => {
  const update = Promise.withResolvers<{ kind: 'statShark' }>()
  const oldMap = Promise.withResolvers<ScoutPositionsDisplay | null>()
  const newMap = Promise.withResolvers<ScoutPositionsDisplay | null>()
  const started = Promise.withResolvers<void>()
  const calls: number[] = []
  const map: ScoutPositionsDisplay = {
    mission: 'gamedata/missions/finland.blk', title: '[Domination] Finland', source: 'scoreboard',
    grid: { zeroX: 0, zeroZ: 1000, step: 250, sizeX: 1000, sizeZ: 1000 },
    forecast: { enemySide: null, alternatives: [] }, image: null,
  }
  const updates = refreshScoutImage(refreshReport(9.7), new Map([['statShark', update.promise]]), async () => refreshReport(10.7), undefined, current => {
    calls.push(current.prediction.maxBr!)
    if (calls.length === 1) return oldMap.promise
    started.resolve()
    return newMap.promise
  })[Symbol.asyncIterator]()

  const first = updates.next()
  update.resolve({ kind: 'statShark' })
  assert.equal((await first).value?.prediction.maxBr, 10.7)
  assert.deepEqual(calls, [9.7])
  const second = updates.next()
  oldMap.resolve({ ...map, title: 'Old result' })
  await started.promise
  assert.deepEqual(calls, [9.7, 10.7])
  newMap.resolve(map)
  assert.deepEqual((await second).value?.positions, map)
  assert.equal((await updates.next()).done, true)

  const unavailable = refreshScoutImage(refreshReport(9.7), new Map(), async () => refreshReport(9.7), undefined, async () => null)[Symbol.asyncIterator]()
  assert.equal((await unavailable.next()).done, true)
})

test('a screenshot reply orders players within a class by their class chances', () => {
  const vehicles: VehicleDict = {
    jet_a: { name: 'Jet A', cls: 'F', country: 'usa' },
    jet_b: { name: 'Jet B', cls: 'F', country: 'usa' },
    tank: { name: 'Tank', cls: 'T', country: 'usa' },
  }
  const players = [
    {
      userId: 'a', nick: 'Solo', playChance: 1, battlesAtCap: 9, unseenChance: 0, newVehicles: [], lineup: [],
      vehicles: [{ vehicleId: 'jet_a', chance: 0.6 }, { vehicleId: 'tank', chance: 0.4 }],
      classChances: { F: 0.6, H: 0, T: 0.4, L: 0, AA: 0 },
    },
    {
      userId: 'b', nick: 'Options', playChance: 1, battlesAtCap: 3, unseenChance: 0.3, lineup: [],
      vehicles: [{ vehicleId: 'jet_a', chance: 0.5 }, { vehicleId: 'tank', chance: 0.2 }],
      newVehicles: [{ vehicleId: 'jet_b', chance: 0.3 }],
      classChances: { F: 0.8, H: 0, T: 0.2, L: 0, AA: 0 },
    },
  ]
  const text = formatScoutImageReport({
    squadron: null, allySquadron: null,
    prediction: { maxBr: 8, lastTogether: null, lastHadAir: false, players, setup: setupFromPlayers(players), flags: null },
    recognised: 2, anonymous: null, unread: [], enemyFlags: { read: 0, rowsWithout: null },
    statShark: { players: 0, pending: false }, vehicles, now: 0,
  })
  assert.deepEqual(text.fields, [{
    name: 'Aircraft · 2',
    value: 'Options — **Jet A** (50%) · Jet B (30%) · Tank (20%)\nSolo — **Jet A** (60%) · Tank (40%)',
  }])
})

test('a screenshot reply names guessed vehicles like seen ones and says when StatShark updates it', () => {
  const vehicles: VehicleDict = {
    de_tank: { name: 'Leopard I', cls: 'T', country: 'germany' },
    cn_spaa: { name: 'WZ305', cls: 'AA', country: 'china' },
    fr_jet: { name: 'Vautour IIN(C)', cls: 'F', country: 'france' },
  }
  const prediction: KnownTeamPrediction = {
    maxBr: 8,
    lastTogether: null,
    lastHadAir: false,
    players: [
      // No battles at this BR: the guesses agree on anti-air 70% of the time.
      {
        userId: 'a', nick: 'Fresh', playChance: 1, battlesAtCap: 0, vehicles: [], unseenChance: 1, lineup: [],
        newVehicles: [{ vehicleId: 'cn_spaa', chance: 0.7 }, { vehicleId: 'de_tank', chance: 0.2 }, { vehicleId: 'fr_jet', chance: 0.049 }],
        classChances: { F: 0.049, H: 0, T: 0.251, L: 0, AA: 0.7 },
      },
      // A regular whose new jet is likelier than their tank.
      {
        userId: 'b', nick: 'Regular', playChance: 1, battlesAtCap: 9, unseenChance: 0.65, lineup: [],
        vehicles: [{ vehicleId: 'de_tank', chance: 0.35 }],
        newVehicles: [{ vehicleId: 'fr_jet', chance: 0.5 }, { vehicleId: 'cn_spaa', chance: 0.05 }],
        classChances: { F: 0.5, H: 0, T: 0.45, L: 0, AA: 0.05 },
      },
      // No battles at this BR and only a weak guess: no class, no vehicle named.
      {
        userId: 'c', nick: 'Cold', playChance: 1, battlesAtCap: 0, vehicles: [], unseenChance: 1, lineup: [],
        newVehicles: [{ vehicleId: 'de_tank', chance: 0.05 }],
        classChances: { F: 0.2, H: 0, T: 0.8, L: 0, AA: 0 },
      },
    ],
    setup: setupFromPlayers([{ classChances: { F: 0, H: 0, T: 1, L: 0, AA: 0 } }]),
    flags: null,
  }
  const report: ScoutImageReport = {
    squadron: null, allySquadron: null, prediction, recognised: 2, anonymous: null, unread: [], enemyFlags: { read: 0, rowsWithout: null },
    statShark: { players: 0, pending: true }, vehicles, now: 0,
  }
  const text = formatScoutImageReport(report)
  assert.match(text.description, /\nChecking the players' battles on StatShark: this reply updates in a minute or two\.$/)
  assert.deepEqual(text.fields, [
    { name: 'Aircraft · 1', value: 'Regular — **Vautour IIN(C)** (50%) · Leopard I (35%) · WZ305 (5%)' },
    { name: 'Anti-air · 1', value: 'Fresh — **WZ305** (70%) · Leopard I (20%)' },
    { name: 'Unclear · 1', value: 'Cold — no battles at this BR yet' },
  ])
  const groupedByClass = formatScoutImageReport({
    ...report,
    prediction: { ...prediction, players: prediction.players.map(player => player.userId === 'b' ? {
      ...player, newVehicles: [{ vehicleId: 'fr_jet', chance: 0.44 }, { vehicleId: 'cn_spaa', chance: 0.05 }],
      classChances: { F: 0.44, H: 0, T: 0.51, L: 0, AA: 0.05 },
    } : player) },
  })
  assert.deepEqual(groupedByClass.fields[0], {
    name: 'Tanks · 1', value: 'Regular — **Vautour IIN(C)** (44%) · Leopard I (35%) · WZ305 (5%)',
  })
  const updated = formatScoutImageReport({ ...report, statShark: { players: 2, pending: false } }).description
  assert.doesNotMatch(updated, /StatShark/)
  // The record keeps each player's three likeliest, new ones marked, for scoring against the battle later.
  const record = scoutPredictionRecord(report) as { model: string; players: { userId: string; options: { vehicleId: string; chance: number; new: boolean }[] }[] }
  assert.match(record.model, /^[0-9a-f]{12}$/)
  assert.deepEqual(record.players.find((player) => player.userId === 'b')!.options, [
    { vehicleId: 'fr_jet', chance: 0.5, new: true },
    { vehicleId: 'de_tank', chance: 0.35, new: false },
    { vehicleId: 'cn_spaa', chance: 0.05, new: true },
  ])
})

test('the own squadron\'s air habit: aircraft and helicopters a battle over its teams of six or more', () => {
  const vehicles: VehicleDict = { jet: { name: 'Jet', cls: 'F', country: 'usa' }, tank: { name: 'Tank', cls: 'T', country: 'usa' } }
  const row = (sessionId: string, index: number, vehicle: string): ScoutTeamRow => ({
    sessionId, team: 1, userId: `${sessionId}-${index}`, nick: `n${index}`, vehicle, vehicles: '[]', startTime: Number(sessionId.slice(1)) * 1000, durationSec: 300, ingestedAt: 0,
  })
  const rows: ScoutTeamRow[] = []
  for (let battle = 1; battle <= 6; battle += 1) {
    for (let index = 0; index < 8; index += 1) rows.push(row(`s${battle}`, index, index < (battle % 2 === 0 ? 3 : 1) ? 'jet' : 'tank'))
  }
  rows.push(row('s99', 0, 'jet'), row('s99', 1, 'jet')) // two guests' rows: not a team of the squadron
  assert.equal(allyAir(rows, vehicles), 2)
  assert.equal(allyAir(rows.slice(0, 16), vehicles), null)
})

test('summarizeSessionRosters and findRecentRematch derive opponent air and win sign from the enemy perspective', () => {
  const vehicles: VehicleDict = {
    jet: { name: 'Jet', cls: 'F', country: 'usa' },
    spaa: { name: 'SPAA', cls: 'AA', country: 'china' },
    tank: { name: 'Tank', cls: 'T', country: 'ussr' },
  }
  const rosters = [
    // Session s1 (recent): ally team 1 spawned 3 jets, enemy team 2 spawned 2 SPAA and won (teamWon = 2).
    { sessionId: 's1', team: 1, clanTag: '=ALLY=', vehicle: 'jet', teamWon: 2 },
    { sessionId: 's1', team: 1, clanTag: '=ALLY=', vehicle: 'jet', teamWon: 2 },
    { sessionId: 's1', team: 1, clanTag: '=ALLY=', vehicle: 'jet', teamWon: 2 },
    { sessionId: 's1', team: 1, clanTag: '=ALLY=', vehicle: 'tank', teamWon: 2 },
    { sessionId: 's1', team: 2, clanTag: '[ENEM]', vehicle: 'spaa', teamWon: 2 },
    { sessionId: 's1', team: 2, clanTag: '[ENEM]', vehicle: 'spaa', teamWon: 2 },
    { sessionId: 's1', team: 2, clanTag: '[ENEM]', vehicle: 'tank', teamWon: 2 },
    { sessionId: 's1', team: 2, clanTag: '[ENEM]', vehicle: 'tank', teamWon: 2 },
    // Session s0 (older than 3h): ally team 1 spawned 0 jets.
    { sessionId: 's0', team: 1, clanTag: '=ALLY=', vehicle: 'tank', teamWon: 1 },
    { sessionId: 's0', team: 2, clanTag: '[ENEM]', vehicle: 'tank', teamWon: 1 },
  ]
  const summaries = summarizeSessionRosters(rosters, vehicles)
  assert.deepEqual(summaries.get('s1:1'), { air: 3, aa: 0, counts: { F: 3, H: 0, T: 1, L: 0, AA: 0 }, core: 'ally', players: 4, teamWon: 2 })
  assert.deepEqual(summaries.get('s1:2'), { air: 0, aa: 2, counts: { F: 0, H: 0, T: 2, L: 0, AA: 2 }, core: 'enem', players: 4, teamWon: 2 })

  const nowSec = 20_000
  const allyRows: ScoutTeamRow[] = [
    { sessionId: 's0', team: 1, userId: '1', nick: 'a', vehicle: 'tank', vehicles: '[]', startTime: nowSec - 4 * 3600, durationSec: 300, ingestedAt: nowSec - 4 * 3600 + 320 },
    { sessionId: 's1', team: 1, userId: '1', nick: 'a', vehicle: 'jet', vehicles: '[]', startTime: nowSec - 1200, durationSec: 300, ingestedAt: nowSec - 850 },
  ]
  assert.deepEqual(findRecentRematch(allyRows, summaries, 'enem', nowSec), { oppAir: 3, won: true })
  assert.equal(findRecentRematch(allyRows.slice(0, 1), summaries, 'enem', nowSec), null)
  assert.equal(findRecentRematch(allyRows, summaries, 'other', nowSec), null)
})

test('enemySeats marks destroyed rows via deaths column when the icon column is absent', () => {
  const columns = [
    { score: 500, air: 0, ground: 0, assists: 0, captures: 0, deaths: 1 },
    { score: 0, air: 0, ground: 0, assists: 0, captures: 0, deaths: 0 },
  ]
  const withoutIcons = enemySeats([{ userId: '10', row: 0 }, { userId: '20', row: 1 }], [], null, columns)
  assert.deepEqual(withoutIcons, [
    { place: 0, inVehicle: IN_VEHICLE_WITH_ICON },
    { place: 1, inVehicle: null },
  ])
  // Icon column still takes precedence when present.
  const withIcons = enemySeats([{ userId: '10', row: 0 }, { userId: '20', row: 1 }], [], [null, 'parachute'], columns)
  assert.deepEqual(withIcons, [
    { place: 0, inVehicle: IN_VEHICLE_WITHOUT_ICON },
    { place: 1, inVehicle: IN_VEHICLE_WITH_ICON },
  ])
})

test('db scout readers return battle outcome flags, session rosters and StatShark RB counts', () => {
  initDb(':memory:')
  try {
    const p1 = { ...player('101', 'Winner', 1, '=A=', ['tank_a']), kills: 1, deaths: 1 }
    const p2 = { ...player('102', 'LoserDead', 2, '=B=', ['tank_b']), kills: 0, groundKills: 0, deaths: 1 }
    const p3 = { ...player('103', 'LoserAlive', 2, '=B=', ['tank_b']), kills: 0, groundKills: 0, deaths: 0 }
    saveBattle(battle('s-outcome', 1_000_000, [p1, p2, p3]))

    const playerRows = getScoutPlayerRows(['101', '102', '103'], 999_000, 1_001_000)
    const byId = new Map(playerRows.map((r) => [r.userId, r]))
    assert.equal(byId.get('101')?.won, true)
    assert.equal(byId.get('101')?.diedNoKills, false)
    assert.equal(byId.get('101')?.airKill, true)
    assert.equal(byId.get('101')?.hotHand, false)
    assert.equal(byId.get('102')?.won, false)
    assert.equal(byId.get('102')?.diedNoKills, true)
    assert.equal(byId.get('102')?.airKill, false)
    assert.equal(byId.get('103')?.won, false)
    assert.equal(byId.get('103')?.diedNoKills, false)

    const rosters = getScoutSessionRosters(['s-outcome'])
    assert.equal(rosters.length, 3)
    assert.deepEqual(rosters.map((r) => [r.team, r.userId, r.nick, r.isAnonymous, r.clanTag, r.vehicle, r.teamWon]).sort(), [
      [1, '101', 'Winner', false, '=A=', 'tank_a', 1],
      [2, '102', 'LoserDead', false, '=B=', 'tank_b', 1],
      [2, '103', 'LoserAlive', false, '=B=', 'tank_b', 1],
    ])

    // StatShark reader returns total battles across modes and Realistic-only counts separately.
    using sharkDb = new DatabaseSync(':memory:')
    sharkDb.exec(`
      CREATE TABLE player_identities (id INTEGER PRIMARY KEY, wt_user_id TEXT);
      CREATE TABLE player_external_snapshots (id INTEGER PRIMARY KEY, identity_id INTEGER, source TEXT, status TEXT, fetched_at INTEGER);
      CREATE TABLE player_external_vehicles (snapshot_id INTEGER, mode TEXT, vehicle_id TEXT, victories INTEGER, defeats INTEGER);
      INSERT INTO player_identities VALUES (1, '101');
      INSERT INTO player_external_snapshots VALUES (10, 1, 'statshark', 'ok', 1000000);
      INSERT INTO player_external_vehicles VALUES
        (10, 'arcade', 'tank_a', 30, 20),
        (10, 'realistic', 'tank_a', 15, 10),
        (10, 'arcade', 'tank_b', 40, 10);
    `)
    const shark = getScoutStatSharkBattles(['101'], sharkDb)
    assert.equal(shark.length, 1)
    assert.deepEqual([...shark[0]!.vehicles].sort(), [['tank_a', 75], ['tank_b', 50]])
    assert.deepEqual(shark[0]!.rbVehicles, [['tank_a', 25]])
  } finally {
    closeDb()
  }
})

test('summarizeEnemySquadronCap aggregates cap vehicle spawns, air extremes, lossStreak2 and top-20 flag', () => {
  const vehicles: VehicleDict = {
    jet: { name: 'Jet', cls: 'F', country: 'usa' },
    tank: { name: 'Tank', cls: 'T', country: 'ussr' },
  }
  const capFrom = 10_000
  const nowSec = 20_000
  const mkTeam = (sid: string, startTime: number, airCount: number, won: boolean): ScoutTeamRow[] =>
    Array.from({ length: 8 }, (_, i) => ({
      sessionId: sid,
      team: 1,
      userId: `${sid}-${i}`,
      nick: `p${i}`,
      vehicle: i < airCount ? 'jet' : 'tank',
      vehicles: '[]',
      startTime,
      durationSec: 300,
      ingestedAt: startTime + 320,
      won,
    }))
  const rows = [
    ...mkTeam('b0', capFrom - 1_000, 4, true), // before capFrom -> ignored
    ...mkTeam('b1', capFrom + 1_000, 4, true), // 4 air, win
    ...mkTeam('b2', capFrom + 2_000, 0, false), // 0 air, loss
    ...mkTeam('b3', capFrom + 3_000, 4, false), // 4 air, loss (2 in a row)
    ...mkTeam('b4', nowSec - 100, 0, true), // still running (endTime > nowSec) -> ignored
  ]
  const { sqCapSpawns, sqTeamStats } = summarizeEnemySquadronCap(rows, vehicles, nowSec, capFrom, 12)
  assert.equal(sqCapSpawns.get('jet'), 8)
  assert.equal(sqCapSpawns.get('tank'), 16)
  assert.ok(Math.abs(sqTeamStats.air0Rate - 1 / 3) < 1e-9)
  assert.ok(Math.abs(sqTeamStats.air4Rate - 2 / 3) < 1e-9)
  assert.ok(Math.abs((sqTeamStats.airMean ?? 0) - 8 / 3) < 1e-9)
  assert.equal(sqTeamStats.lossStreak2, true)
  assert.equal(sqTeamStats.isTop20, true)
})

test('formatScoutImageReport lists multiple recovered anonymous players cleanly', () => {
  const vehicles: VehicleDict = { tank: { name: 'Leopard I', cls: 'T', country: 'germany' } }
  const prediction: KnownTeamPrediction = {
    maxBr: 8,
    lastTogether: null,
    lastHadAir: false,
    players: [
      { userId: '1', nick: 'Alpha', playChance: 1, battlesAtCap: 3, vehicles: [{ vehicleId: 'tank', chance: 0.9 }], unseenChance: 0.1, newVehicles: [], lineup: ['tank'], classChances: { F: 0, H: 0, T: 1, L: 0, AA: 0 } },
      { userId: '2', nick: 'Bravo', playChance: 1, battlesAtCap: 3, vehicles: [{ vehicleId: 'tank', chance: 0.9 }], unseenChance: 0.1, newVehicles: [], lineup: ['tank'], classChances: { F: 0, H: 0, T: 1, L: 0, AA: 0 } },
    ],
    setup: setupFromPlayers([{ classChances: { F: 0, H: 0, T: 1, L: 0, AA: 0 } }]),
    flags: null,
  }
  const report: ScoutImageReport = {
    squadron: null,
    allySquadron: null,
    prediction,
    recognised: 2,
    anonymous: { userId: '1', nick: 'Alpha', fakeName: 'Abraham5625' },
    anonymousGuesses: [
      { userId: '1', nick: 'Alpha', fakeName: 'Abraham5625' },
      { userId: '2', nick: 'Bravo', fakeName: 'Kazuhiko4134' },
    ],
    unread: [],
    enemyFlags: { read: 0, rowsWithout: null },
    statShark: { players: 0, pending: false },
    vehicles,
    now: 0,
  }
  const formatted = formatScoutImageReport(report)
  const fieldsText = formatted.fields.map((f) => f.value).join('\n')
  assert.match(fieldsText, /Abraham5625/)
  assert.match(fieldsText, /Kazuhiko4134/)
  assert.match(fieldsText, /Alpha/)
  assert.match(fieldsText, /Bravo/)
})
