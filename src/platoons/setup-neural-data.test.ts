import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { STAGE_SWITCH_DELAY_SEC } from '../clan-season.js'
import { getPlatoonSetupTeamScores, recoverPlatoonNeuralAvailability } from '../db/index.js'
import { encodeEventsJson } from '../wrpl/events-codec.js'
import { attachVehicleRatingHistory, recordVehicleRatingSnapshot, type VehicleRating } from '../wrpl/vehicle-ratings.js'
import type { VehicleDict } from '../wrpl/vehicles.js'
import { readSetupOpponentHistory, SETUP_OPPONENT_REFRESH_SEC, setupOpponentSampleAt, setupPreviousOpponent } from './setup-meta.js'
import { collectSetupTrainingExamples, readSetupNeuralExamples, setupNeuralArchiveFrom } from './setup-neural-data.js'
import {
  SETUP_NEURAL_FEATURES, SETUP_NEURAL_PLAYER_INPUTS, SETUP_NEURAL_V6_FEATURE_COUNT, prepareSetupNeuralSeats, setupNeuralPlayerSupported,
} from './setup-neural-features.js'
import {
  compatibleSetupNeuralModel, SETUP_NEURAL_VERSION, setupNeuralAdjustment, usesSetupOpening, validSetupNeuralModel, type SetupNeuralModel,
} from './setup-neural-model.js'
import { buildSetupTrainingFeatures, loadSetupTrainingOpenings } from './setup-neural-seats.js'
import { setupFrozenPairControls } from './setup-neural-pairs.js'
import { setupHistoryScore, type ReplayAtCap } from './setup.js'

const START = Date.UTC(2026, 10, 23) / 1_000
const stage = { startsAt: START, endsAt: START + 7 * 86_400, maxBr: 9.7 }
const battleTime = START + STAGE_SWITCH_DELAY_SEC
const NOW = battleTime + 10_000
const vehicle = { name: 'Test vehicle', cls: 'T', country: 'test', groundRbBr: 9.7 } as const
const vehicles: VehicleDict = {
  tank: vehicle, scout: { ...vehicle, cls: 'L' }, plane: { ...vehicle, cls: 'F' },
  helo: { ...vehicle, cls: 'H' }, over: { ...vehicle, groundRbBr: 10 },
}

interface Battle {
  start: number
  gameVersion?: string | null
  tag?: string
  duration?: number
  ingested?: number
  winner?: number
  team1?: readonly string[]
  firstTeamAccountOffset?: number
  bot?: boolean
  sameClan?: boolean
  stats?: readonly [number, number, number, number, number, number]
  scores?: readonly number[]
}

function schema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE battles (
      session_id TEXT PRIMARY KEY, start_time INTEGER, duration_sec INTEGER, ingested_at INTEGER, team_won INTEGER, game_version TEXT
    ) WITHOUT ROWID;
    CREATE INDEX idx_battles_start ON battles (start_time DESC);
    CREATE TABLE battle_players (
      session_id TEXT, user_id TEXT, team INTEGER, squad_id INTEGER, clan_tag TEXT, played_vehicles TEXT,
      nick TEXT, nick_base TEXT, bot_user_id TEXT, slot_nick TEXT, kills INTEGER, ground_kills INTEGER, naval_kills INTEGER,
      deaths INTEGER, assists INTEGER, capture_zone INTEGER, team_kills INTEGER, disconnected INTEGER, score INTEGER,
      PRIMARY KEY (session_id, user_id)
    );
    CREATE TABLE clan_seasons (season_id TEXT PRIMARY KEY, name TEXT, starts_at INTEGER, ends_at INTEGER);
    CREATE TABLE clan_season_stages (season_id TEXT, week INTEGER, starts_at INTEGER, ends_at INTEGER, max_br REAL);
    CREATE TABLE clan_rating_snapshots (id INTEGER PRIMARY KEY, clan_tag TEXT, nick_base TEXT, seen_at INTEGER, rating INTEGER);
    CREATE INDEX idx_snapshots_clan_seen ON clan_rating_snapshots (clan_tag, seen_at, id);
  `)
  db.prepare("INSERT INTO clan_seasons VALUES ('test', 'Test season', ?, ?)").run(stage.startsAt, stage.endsAt)
  db.prepare("INSERT INTO clan_season_stages VALUES ('test', 1, ?, ?, ?)").run(stage.startsAt, stage.endsAt, stage.maxBr)
  const addBattle = db.prepare('INSERT INTO battles VALUES (?, ?, ?, ?, ?, ?)')
  const addPlayer = db.prepare('INSERT INTO battle_players VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  let next = 1
  return ({ start, gameVersion = null, tag = '=TEST=', duration = 50, ingested = start + duration, winner = 1, team1 = [], bot, sameClan, scores = [],
    firstTeamAccountOffset = 0, stats = [2, 1, 1, 1, 0, 0] }: Battle) => {
    const session = String(next++)
    addBattle.run(session, start, duration, ingested, winner, gameVersion)
    for (let player = 10; player < 26; player++) {
      const team = player < 18 ? 1 : 2
      const account = player + (team === 1 ? firstTeamAccountOffset : 0)
      const nick = `test${account}`
      const model = team === 1 ? team1[player - 10] ?? 'tank' : 'tank'
      addPlayer.run(session, String(account), team, 4095 + team, team === 1 || sameClan ? tag : '-enemy-',
        JSON.stringify([model]), nick, nick, player === 10 && bot ? '-1' : null, null,
        stats[0], 0, 0, stats[1], stats[2], stats[3], stats[4], stats[5], scores[player - 10] ?? 300)
    }
  }
}

test('training and serving use identical pre-battle inputs and replay-backed incumbent score', () => {
  using db = new DatabaseSync(':memory:')
  const add = schema(db)
  const old = battleTime + 100
  const target = battleTime + SETUP_OPPONENT_REFRESH_SEC + 500
  add({ start: old, winner: 2, stats: [2, 1, 1, 2, 1, 1], scores: [900] })
  // The start is earlier, but a late ingest keeps these kills and captures out of the target's history.
  add({ start: old + 100, ingested: target, stats: [100, 0, 100, 100, 10, 1] })
  add({ start: target, winner: 1 })
  db.prepare("INSERT INTO clan_rating_snapshots VALUES (1, 'TEST', 'test10', ?, 1670)").run(target - 1)
  db.prepare("INSERT INTO clan_rating_snapshots VALUES (2, '=TEST=', 'test10', ?, 5000)").run(target)
  db.prepare("INSERT INTO clan_rating_snapshots VALUES (3, '-enemy-', 'test10', ?, 8000)").run(target - 1)

  const teams = [...getPlatoonSetupTeamScores(['1'], db)]
  assert.deepEqual(teams, [{ sessionId: '1', team: 1, score: 3000 }, { sessionId: '1', team: 2, score: 2400 }])
  const rows: ReplayAtCap[] = [{ stage, row: {
    startTime: old, endTime: old + 50, won: false, kills: 2, deaths: 1, assists: 1,
    airKills: 2, score: 900, teamScore: teams[0]!.score,
    captures: 2, teamKills: 1, disconnected: true, vehicle: 'tank', lineup: ['tank'], played: ['tank'],
  } }]
  const opponents = readSetupOpponentHistory(setupOpponentSampleAt(target) - 1, db, vehicles)
  const live = prepareSetupNeuralSeats(rows, [stage], vehicles, stage.maxBr, 1670, target, false,
    opponents.crossVehiclePriors, vehicles, opponents.crossVehicleMeta)('tank', 'tank')
  const historical = readSetupNeuralExamples('TEST', NOW, vehicles, db)
  assert.deepEqual([...historical.startsAt], [old, old + 100, target])
  assert.deepEqual([...historical.availableAt], [old + 50, target, target + 50])
  assert.deepEqual([...historical.targetSide], [1, 1, 1])
  assert.equal(historical.support[2 * 16], 1)
  const offset = 2 * 16 * SETUP_NEURAL_FEATURES.length
  assert.deepEqual(historical.features.subarray(offset, offset + SETUP_NEURAL_FEATURES.length), live.features)
  assert.ok(live.features[SETUP_NEURAL_FEATURES.indexOf('captures')]! > 0)
  for (const metric of ['airKills', 'scorePerMinute', 'relativeScore', 'vehicleUse', 'sessionStarts'] as const)
    assert.ok(live.features[SETUP_NEURAL_FEATURES.indexOf(metric)]! > 0, metric)
  assert.ok(Math.abs(live.baseline - setupHistoryScore(rows, [stage], vehicles, stage.maxBr, 1670, 'tank')) < 1e-12)

  const equipment = collectSetupTrainingExamples('TEST', NOW, vehicles, db, false, false, undefined, 0,
    undefined, { recordHistoryRows: true })
  assert.deepEqual([...equipment.work.matchHistoryRows!], [0, 16, 32])
  assert.equal(equipment.data.openingTargets, undefined)
  assert.deepEqual(equipment.openingBatches, [])
})

test('opening targets and features respect their separate availability cutoffs', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'setup-neural-opening-'))
  const current = join(directory, 'current.db')
  const backup = join(directory, 'backup.db')
  const first = battleTime + 100
  const beforeReparse = first + 200
  const reparsedAt = first + 350
  const afterReparse = first + 500
  try {
    {
      using db = new DatabaseSync(backup)
      schema(db)({ start: first, duration: 150 })
    }
    using db = new DatabaseSync(current)
    const add = schema(db)
    add({ start: first, duration: 150, ingested: reparsedAt })
    add({ start: beforeReparse })
    add({ start: afterReparse, duration: 150 })
    db.exec('CREATE TABLE battle_events (session_id TEXT PRIMARY KEY, events_blob BLOB)')
    const insert = db.prepare('INSERT INTO battle_events VALUES (?, ?)')
    const opening = encodeEventsJson(JSON.stringify({ units: [{ userId: '10', model: 'tank', source: 'ground',
      path: [1_000, 130_000].map(t => ({ t, x: 0, y: 0, z: 0 })) }], kills: [] }))
    insert.run('1', opening)
    insert.run('2', Buffer.from('broken events'))
    insert.run('3', opening)

    assert.equal(recoverPlatoonNeuralAvailability(backup, first, NOW, db), 1)
    const { data, work, openingBatches } = collectSetupTrainingExamples('TEST', NOW, vehicles, db, true, false, undefined,
      Math.min(2, availableParallelism()))
    assert.equal(await loadSetupTrainingOpenings(current, work.histories, openingBatches, vehicles, true), 1)
    assert.equal(await loadSetupTrainingOpenings(current, work.histories, openingBatches, vehicles), 2)
    await buildSetupTrainingFeatures(work, Math.min(2, availableParallelism()))
    const feature = SETUP_NEURAL_FEATURES.indexOf('openingVehicleStarts')
    const width = SETUP_NEURAL_FEATURES.length
    assert.equal(data.availableAt[0], first + 150)
    assert.equal(data.support[16], 1)
    assert.equal(data.features[16 * width + feature], 0)
    assert.ok(data.features[32 * width + feature]! > 0)
    assert.equal(data.openingTargets?.[0], 0)
    assert.equal(data.openingTargets?.[16], 0)
    assert.equal(data.openingTargets?.[32], 1)
    work.includeOpeningInputs = false
    await buildSetupTrainingFeatures(work, Math.min(2, availableParallelism()))
    assert.equal(data.features[32 * width + feature], 0)
    assert.equal(data.openingTargets?.[32], 1)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('training labels require a human eight per side with legal first vehicles and known results', () => {
  using db = new DatabaseSync(':memory:')
  const add = schema(db)
  add({ start: battleTime + 100, team1: ['plane', 'plane', 'plane', 'helo'] })
  add({ start: battleTime + 200, team1: ['plane', 'plane', 'plane', 'plane', 'helo'] })
  add({ start: battleTime + 300, team1: ['over'] })
  add({ start: battleTime + 400, team1: ['unknown'] })
  add({ start: battleTime + 500, bot: true })
  add({ start: battleTime + 600, sameClan: true })
  add({ start: battleTime + 700, winner: 0 })
  add({ start: NOW - 10, duration: 10 })
  add({ start: NOW - 100, ingested: NOW })
  const data = readSetupNeuralExamples('enemy', NOW, vehicles, db)
  assert.deepEqual([...data.startsAt], [battleTime + 100])
  assert.deepEqual([...data.caps], [97])
  assert.deepEqual([...data.targetSide], [-1])
  assert.deepEqual([...data.winner], [1])
  assert.ok(data.support.every(value => value === 0))
  assert.deepEqual(data.coverage?.excluded, { outsideStage: 0, invalidRoster: 2, invalidAssignment: 3 })
})

test('reports lost supervision when the replay patch lacks a BR catalog, and accepts an exact override', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'setup-training-ratings-'))
  const knownVersion = '2.61.0.59'
  const missingVersion = '2.61.0.60'
  try {
    await recordVehicleRatingSnapshot({ revision: 'a'.repeat(40), gameVersion: knownVersion,
      observedAt: battleTime, ratings: { tank: 9.7 } }, directory)
    const catalog = await attachVehicleRatingHistory({ ...vehicles }, directory)
    using db = new DatabaseSync(':memory:')
    const add = schema(db)
    add({ start: battleTime + 100, gameVersion: knownVersion })
    add({ start: battleTime + 200, gameVersion: missingVersion })
    const without = readSetupNeuralExamples('TEST', NOW, catalog, db)
    assert.deepEqual([...without.startsAt], [battleTime + 100])
    assert.deepEqual(without.coverage?.missingRatingVersions, { [missingVersion]: 1 })
    assert.deepEqual(without.coverage?.excluded, { outsideStage: 0, invalidRoster: 0, invalidAssignment: 1 })
    const exactRatings = new Map([[missingVersion, new Map<string, VehicleRating>([['tank', 9.7]])]])
    const withRatings = readSetupNeuralExamples('TEST', NOW, catalog, db, false, false, exactRatings)
    assert.deepEqual([...withRatings.startsAt], [battleTime + 100, battleTime + 200])
    assert.deepEqual(withRatings.coverage?.missingRatingVersions, {})
    assert.equal(withRatings.coverage?.versionedMatches, 2)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('frozen assignment pairs require the earlier battle to end before the next start', () => {
  using db = new DatabaseSync(':memory:')
  const add = schema(db)
  add({ start: battleTime + 100, duration: 150 })
  add({ start: battleTime + 200, duration: 80, winner: 2, team1: ['scout'] })
  add({ start: battleTime + 280 })
  const data = readSetupNeuralExamples('TEST', NOW, vehicles, db)
  assert.equal(data.startsAt.length, 3)
  assert.deepEqual([...data.frozenPairs!.teams], [2, 4])
})

test('pair controls count both perspectives once and accept unchanged opponents across a side swap', () => {
  const data = {
    assignments: Uint32Array.of(10, 20, 11, 21, 30, 40, 40, 31),
    frozenPairs: { teams: Uint32Array.of(0, 2, 1, 3, 4, 7), features: new Float32Array(),
      support: new Uint8Array(), baseline: new Float32Array() },
  }
  const { unchangedOpponents, distinctMatchPairs } = setupFrozenPairControls(data, Uint32Array.of(0, 1, 2))
  assert.deepEqual([...unchangedOpponents], [2])
  assert.equal(distinctMatchPairs, 2)
})

test('prior opponent features match serving and ignore results still pending at the historical start', () => {
  using db = new DatabaseSync(':memory:')
  const add = schema(db)
  const warmup = Array.from({ length: 5 }, (_, i) => battleTime + (i + 1) * 100)
  for (const start of warmup) add({ start })
  const target = battleTime + 700
  const sameHour = target + 100
  const following = battleTime + SETUP_OPPONENT_REFRESH_SEC + 800
  add({ start: battleTime + 600, winner: 2, ingested: NOW - 1 })
  add({ start: target })
  add({ start: sameHour, ingested: following + 1 })
  add({ start: following })
  add({ start: following + 1, firstTeamAccountOffset: 100 })
  const odds = readSetupOpponentHistory(NOW, db)
  assert.equal(setupPreviousOpponent(odds, '5', 1), undefined)
  const opponent = setupPreviousOpponent(odds, '7', 1)!
  const pending = setupPreviousOpponent(odds, '6', 1)!
  assert.equal(opponent.expected, pending.expected)
  assert.equal(opponent.strength, pending.strength)
  // Only 100 seconds of rating decay separate these starts. The loss in replay 6 arrived much later.
  assert.ok(Math.abs(opponent.lineupExpected! - pending.lineupExpected!) < 0.0001)
  assert.ok(opponent.expected > 0.5)
  assert.ok(opponent.lineupExpected! > 0.5)
  const otherSide = setupPreviousOpponent(odds, '7', 2)!
  assert.ok(otherSide.expected < 0.5)
  assert.equal(otherSide.lineupExpected, Math.fround(1 - opponent.lineupExpected!))
  const next = setupPreviousOpponent(odds, '9', 1)!
  assert.ok(next.expected > opponent.expected)
  assert.ok(next.lineupExpected! > opponent.lineupExpected!)
  const changed = setupPreviousOpponent(odds, '10', 1)!
  assert.equal(changed.expected, next.expected)
  assert.ok(changed.lineupExpected! < next.lineupExpected!)

  const output = readSetupNeuralExamples('TEST', NOW, vehicles, db)
  assert.equal(output.matchRoles?.lineupExpected?.[0], 0.5)
  assert.equal(output.matchRoles?.lineupExpected?.[output.startsAt.indexOf(target)], opponent.lineupExpected)
  const width = SETUP_NEURAL_FEATURES.length
  const rated = SETUP_NEURAL_FEATURES.indexOf('ratedStarts')
  assert.equal(output.features[6 * 16 * width + rated], 0)
  assert.equal(output.features[7 * 16 * width + rated], 0)
  assert.ok(output.features[8 * 16 * width + rated]! > 0)
  const rows: ReplayAtCap[] = [target, ...warmup.reverse()].map(start => ({
    stage, row: { startTime: start, endTime: start + 50, won: true, kills: 2, deaths: 1, assists: 1,
      captures: 1, airKills: 2, score: 300, teamScore: 2400, vehicle: 'tank', played: ['tank'], lineup: ['tank'],
      ...(start === target ? { opponent } : {}) },
  }))
  const metaAtFollowing = readSetupOpponentHistory(setupOpponentSampleAt(following) - 1, db, vehicles)
  const seat = prepareSetupNeuralSeats(rows, [stage], vehicles, stage.maxBr, null, following, false,
    metaAtFollowing.crossVehiclePriors, vehicles, metaAtFollowing.crossVehicleMeta)('tank', 'tank')
  assert.deepEqual(output.features.slice(8 * 16 * width, (8 * 16 + 1) * width), seat.features)
  assert.ok(seat.features[SETUP_NEURAL_FEATURES.indexOf('lineupExpectationDelta')]! > 0)
})

test('replay client versions govern historical eligibility and seat features', () => {
  using db = new DatabaseSync(':memory:')
  const add = schema(db)
  const oldVersion = '2.59.0.37'
  const newVersion = '2.61.0.44'
  add({ start: battleTime + 100, gameVersion: oldVersion, team1: ['over', 'plane'] })
  add({ start: battleTime + 200, gameVersion: newVersion, team1: ['over'] })
  add({ start: battleTime + 300, gameVersion: oldVersion, team1: ['scout'] })
  add({ start: battleTime + 400 })

  const ratings = new Map([
    [oldVersion, new Map<string, VehicleRating>([['tank', 9.7], ['over', 9.3], ['plane', [9.3, 9.7]]])],
    [newVersion, new Map<string, VehicleRating>([['tank', 9.7], ['over', 10]])],
  ])
  const catalog = { ...vehicles, plane: { ...vehicles['plane']!, groundRbMaxBr: 11.0 } }
  const data = readSetupNeuralExamples('TEST', NOW, catalog, db, false, false, ratings)
  assert.deepEqual([...data.startsAt], [battleTime + 100, battleTime + 400])
  assert.equal(data.coverage?.versionedMatches, 1)
  const historical = { ...vehicles, over: { ...vehicles['over']!, groundRbBr: 9.3 } }
  const opening = prepareSetupNeuralSeats([], [stage], historical, stage.maxBr, null, battleTime + 100)('tank', 'over')
  const gap = SETUP_NEURAL_FEATURES.indexOf('brGap')
  assert.equal(data.features[gap], opening.features[gap])
  const historicPlane = { ...catalog, plane: { ...catalog.plane, groundRbBr: 9.3, groundRbMaxBr: 9.7 } }
  const earlier = prepareSetupNeuralSeats([], [stage], historicPlane, stage.maxBr, null, battleTime + 100)('air', 'plane')
  const headroom = SETUP_NEURAL_FEATURES.indexOf('brHeadroom')
  assert.equal(data.features[SETUP_NEURAL_FEATURES.length + headroom], earlier.features[headroom])
})

test('class effects compare a player across prior openings within a role and transfer identically to live seats', () => {
  using db = new DatabaseSync(':memory:')
  const add = schema(db)
  const rows: ReplayAtCap[] = []
  for (const [i, id] of ['tank', 'plane', 'helo', 'tank', 'plane', 'helo'].entries()) {
    const start = battleTime + i * 100
    const won = id === 'plane'
    const kills = won ? 5 : 0
    const score = won ? 900 : 50
    add({ start, winner: won ? 1 : 2, team1: [id], stats: [kills, 1, 0, 0, 0, 0], scores: [score] })
    rows.unshift({ stage, row: { startTime: start, endTime: start + 50, won, vehicle: id, played: [id], lineup: [id],
      kills, airKills: kills, deaths: 1, assists: 0, score, teamScore: 7 * 300 + score } })
  }
  const target = battleTime + SETUP_OPPONENT_REFRESH_SEC + 1000
  // Both targets begin before either match ends.
  add({ start: target, team1: ['plane'] })
  add({ start: target + 1, team1: ['helo'] })
  const opponents = readSetupOpponentHistory(setupOpponentSampleAt(target) - 1, db, vehicles)
  rows[0]!.row.opponent = setupPreviousOpponent(opponents, '6', 1)!
  const historical = readSetupNeuralExamples('TEST', NOW, vehicles, db)
  const metric = (name: typeof SETUP_NEURAL_FEATURES[number]) => SETUP_NEURAL_FEATURES.indexOf(name)
  for (const [index, id] of ['plane', 'helo'].entries()) {
    const live = prepareSetupNeuralSeats(rows, [stage], vehicles, stage.maxBr, null, target + index, false,
      opponents.crossVehiclePriors, vehicles, opponents.crossVehicleMeta)('air', id)
    const offset = (rows.length + index) * 16 * SETUP_NEURAL_FEATURES.length
    assert.deepEqual(historical.features.subarray(offset, offset + SETUP_NEURAL_FEATURES.length), live.features)
    assert.ok(live.features[metric('roleWinDelta')]! > 0)
    assert.ok(live.features[metric('classUse')]! > 0 && live.features[metric('classUse')]! < 1)
    for (const name of ['classWinDelta', 'classCombatDelta', 'classRelativeScoreDelta'] as const) {
      assert.ok((id === 'plane' ? 1 : -1) * live.features[metric(name)]! > 0, name)
    }
  }
  const tank = prepareSetupNeuralSeats(rows, [stage], vehicles, stage.maxBr, null, target)('tank', 'tank')
  assert.equal(tank.features[metric('classWinDelta')], 0)
  assert.equal(tank.features[metric('classCombatDelta')], 0)
  assert.ok(tank.features[metric('roleWinDelta')]! < 0)
})

test('v10 vehicle meta and catalog features match bit-for-bit between training and live serving', () => {
  const richCatalog: VehicleDict = {
    ...vehicles,
    premLight: { name: 'Prem Scout', cls: 'L', country: 'test', groundRbBr: 9.0, modificationsIncluded: true, scoutDrone: true },
    casJet: { name: 'CAS Jet', cls: 'F', country: 'test', groundRbBr: 9.0, groundRbMaxBr: 10.0 },
  }
  using db = new DatabaseSync(':memory:')
  const add = schema(db)
  const rows: ReplayAtCap[] = []
  for (let i = 0; i < 6; i++) {
    const start = battleTime + i * 100
    const id = i % 2 === 0 ? 'premLight' : 'casJet'
    add({ start, winner: 1, team1: [id], stats: [4, 0, 1, 1, 0, 0], scores: [900] })
    rows.unshift({ stage, row: { startTime: start, endTime: start + 50, won: true, vehicle: id, played: [id], lineup: [id],
      kills: 4, airKills: 4, deaths: 0, assists: 1, captures: 1, score: 900, teamScore: 3000 } })
  }
  const target = battleTime + SETUP_OPPONENT_REFRESH_SEC + 1000
  add({ start: target, team1: ['premLight'] })
  add({ start: target + 1, team1: ['casJet'] })
  add({ start: target + 100, team1: ['premLight'] })
  const opponents = readSetupOpponentHistory(setupOpponentSampleAt(target) - 1, db, richCatalog)
  rows[0]!.row.opponent = setupPreviousOpponent(opponents, '6', 1)!
  const historical = readSetupNeuralExamples('TEST', NOW, richCatalog, db)
  const idx = (name: typeof SETUP_NEURAL_FEATURES[number]) => SETUP_NEURAL_FEATURES.indexOf(name)
  const liveLight = prepareSetupNeuralSeats(rows, [stage], richCatalog, stage.maxBr, null, target, false,
    opponents.crossVehiclePriors, richCatalog, opponents.crossVehicleMeta)('tank', 'premLight')
  const liveJet = prepareSetupNeuralSeats(rows, [stage], richCatalog, stage.maxBr, null, target + 1, false,
    opponents.crossVehiclePriors, richCatalog, opponents.crossVehicleMeta)('air', 'casJet')
  const w = SETUP_NEURAL_FEATURES.length
  assert.deepEqual(historical.features.subarray(6 * 16 * w, (6 * 16 + 1) * w), liveLight.features)
  assert.deepEqual(historical.features.subarray(7 * 16 * w, (7 * 16 + 1) * w), liveJet.features)
  const crossColumns = ['crossVehiclePrior', 'crossVehicleWinBridged', 'crossVehicleMetaElo', 'crossVehiclePickShare',
    'crossVehicleRelScore', 'crossVehicleCombat', 'crossVehicleAirKills', 'crossVehicleSurvival'] as const
  for (const column of crossColumns) {
    assert.equal(historical.features[8 * 16 * w + idx(column)], liveLight.features[idx(column)], column)
  }
  assert.equal(liveLight.features[idx('isPremium')], 1)
  assert.equal(liveLight.features[idx('hasScoutDrone')], 1)
  assert.ok(Math.abs(liveLight.features[idx('brGapLight')]! - 0.7) < 1e-5)
  assert.equal(liveLight.features[idx('brGapFighter')], 0)
  assert.ok(Math.abs(liveJet.features[idx('brGapFighter')]! - 0.7) < 1e-5)
  assert.ok(Math.abs(liveJet.features[idx('brHeadroom')]! - 1.0) < 1e-5)
  assert.ok(liveLight.features[idx('crossVehicleCombat')]! > 0)
  assert.ok(liveLight.features[idx('crossVehicleRelScore')]! > 0)
})

test('stored models use their original feature prefix and preserve opening evidence requirements', () => {
  for (const [version, width] of [[2, 58], [6, SETUP_NEURAL_V6_FEATURE_COUNT]] as const) {
    const zeros = Array<number>(width).fill(0)
    const linearWeights = [...zeros]
    linearWeights[width - 1] = 0.05
    const model: SetupNeuralModel = { version, means: zeros, scales: zeros.map(() => 1), caps: [97], blend: 0.5,
      trainedThrough: 1, validatedThrough: 2, hiddenBias: [0], outputWeights: [0], inputWeights: zeros, linearWeights }
    const original = [...zeros]
    original[width - 1] = 1
    const extended = [...original, ...Array<number>(SETUP_NEURAL_FEATURES.length - width).fill(0.5)]
    assert.ok(compatibleSetupNeuralModel(model, extended.length))
    assert.ok(!compatibleSetupNeuralModel(model, width - 1))
    assert.equal(usesSetupOpening(model), version === 6)
    assert.ok(setupNeuralAdjustment(model, original) > 0)
    assert.equal(setupNeuralAdjustment(model, extended), setupNeuralAdjustment(model, original))
  }
})

function playerModel(): SetupNeuralModel {
  const width = SETUP_NEURAL_FEATURES.length
  const weights = Array<number>(width).fill(0.2)
  weights[SETUP_NEURAL_FEATURES.indexOf('roleKills')] = 20
  return { version: SETUP_NEURAL_VERSION, scope: 'player', means: Array<number>(width).fill(0.1), scales: Array<number>(width).fill(1),
    caps: [97], blend: 0.5, trainedThrough: 1, validatedThrough: 2, hiddenBias: [0], outputWeights: [0.3], inputWeights: weights }
}

test('player scope uses prior personal evidence across equipment fallbacks and ignores every assignment-only input', () => {
  const model = playerModel()
  assert.ok(validSetupNeuralModel(model))
  assert.ok(!validSetupNeuralModel({ ...model, version: 3 }))
  assert.ok(!validSetupNeuralModel({ ...model, scope: 'unknown' }))
  const noEquipment = prepareSetupNeuralSeats([], [stage], vehicles, stage.maxBr, 1750, NOW)()
  const unknown = prepareSetupNeuralSeats([], [stage], vehicles, stage.maxBr, null, NOW)()
  assert.equal(noEquipment.supported, false)
  assert.ok(setupNeuralPlayerSupported(noEquipment.features))
  assert.equal(setupNeuralPlayerSupported(unknown.features), false)
  const score = setupNeuralAdjustment(model, noEquipment.features, false)
  assert.notEqual(score, 0)
  assert.equal(setupNeuralAdjustment(model, unknown.features, true), 0)
  const differentAssignment = noEquipment.features.map((value, index) => SETUP_NEURAL_PLAYER_INPUTS.includes(index) ? value : NaN)
  assert.equal(setupNeuralAdjustment(model, differentAssignment, true), score)
  const invalid = noEquipment.features.slice()
  invalid[SETUP_NEURAL_FEATURES.indexOf('psr')] = NaN
  assert.equal(setupNeuralAdjustment(model, invalid), 0)
})

test('undecided rows consume the live history limit without contributing performance or vehicle support', () => {
  using db = new DatabaseSync(':memory:')
  const add = schema(db)
  const old = battleTime + 100
  const target = old + 2_000
  add({ start: old })
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 800)
    INSERT INTO battles (session_id, start_time, duration_sec, ingested_at, team_won)
    SELECT 'undecided-' || i, ? + i, 1, ? + i + 1, 0 FROM n`).run(old + 100, old + 100)
  db.exec(`INSERT INTO battle_players (session_id, user_id, team, squad_id, clan_tag, played_vehicles, nick, nick_base, kills, score)
    SELECT session_id, '10', 1, 4096, '=TEST=', '["tank"]', 'test10', 'test10', 5, 900
    FROM battles WHERE team_won = 0`)
  add({ start: target })

  const data = readSetupNeuralExamples('TEST', NOW, vehicles, db)
  assert.deepEqual([...data.startsAt], [old, target])
  assert.equal(data.support[16], 0)
  assert.equal(data.support[17], 1)
  assert.equal(data.features[16 * SETUP_NEURAL_FEATURES.length + SETUP_NEURAL_FEATURES.indexOf('scorePerMinute')], 0)
})

test('repeated human rosters retain the same ID after changing side, while swaps of starting vehicles have separate IDs', () => {
  using db = new DatabaseSync(':memory:')
  const add = schema(db)
  add({ start: battleTime + 100, team1: ['plane', 'tank'] })
  add({ start: battleTime + 200, team1: ['tank', 'plane'] })
  add({ start: battleTime + 300, team1: ['plane', 'tank'] })
  db.exec("UPDATE battle_players SET team = 3 - team, squad_id = 8193 - squad_id WHERE session_id = '3'")
  db.prepare('UPDATE clan_seasons SET ends_at = ?').run(stage.endsAt + 7 * 86_400)
  db.prepare("INSERT INTO clan_season_stages VALUES ('test', 2, ?, ?, 8.7)").run(stage.endsAt, stage.endsAt + 7 * 86_400)

  const data = readSetupNeuralExamples('TEST', stage.endsAt + 8 * 3600, vehicles, db)
  assert.equal(data.productionCap, 87)
  assert.deepEqual([...data.caps], [97, 97, 97])
  assert.deepEqual([...data.rosters], [1, 2, 1, 2, 2, 1])
  assert.deepEqual([...data.assignments], [1, 2, 3, 2, 2, 1])
})

test('manual full-history labels cover older stages while daily fitting keeps the same player warmup', () => {
  using db = new DatabaseSync(':memory:')
  const add = schema(db)
  const earlier = START - 60 * 86_400
  const end = earlier + 7 * 86_400
  db.prepare("INSERT INTO clan_seasons VALUES ('earlier', 'Earlier', ?, ?)").run(earlier, end)
  db.prepare("INSERT INTO clan_season_stages VALUES ('earlier', 1, ?, ?, 9.7)").run(earlier, end)
  const old = earlier + STAGE_SWITCH_DELAY_SEC + 100
  const latest = battleTime + 300
  add({ start: old })
  add({ start: latest })
  const daily = readSetupNeuralExamples('TEST', NOW, vehicles, db)
  const full = readSetupNeuralExamples('TEST', NOW, vehicles, db, false, true)
  assert.deepEqual([...daily.startsAt], [latest])
  assert.deepEqual([...full.startsAt], [old, latest])
  assert.deepEqual(full.features.subarray(16 * SETUP_NEURAL_FEATURES.length), daily.features)
  assert.equal(daily.support[0], 1)
  assert.equal(full.coverage?.consideredHeaders, 2)
  assert.equal(full.coverage?.earliestCandidateAt, old)
  assert.equal(full.coverage?.truncated, false)
  assert.equal(full.coverage?.fullHistory, true)
  assert.ok(full.coverage!.headerLimit > 140_000)
  assert.equal(setupNeuralArchiveFrom(NOW, true), 0)
  assert.equal(setupNeuralArchiveFrom(NOW), NOW - 155 * 86_400)
})

test('shared player training keeps same-BR evidence on the same feature projection used for recommendations', () => {
  using db = new DatabaseSync(':memory:')
  const add = schema(db)
  add({ start: battleTime })
  add({ start: battleTime + 600 })
  const exact = readSetupNeuralExamples('TEST', NOW, vehicles, db)
  const readTransfer = (brHistory: boolean) => readSetupNeuralExamples('TEST', NOW, vehicles, db,
    false, false, undefined, 0, undefined, { transfer: true, brHistory })
  const shared = readTransfer(true)
  const cold = readTransfer(false)
  const seat = (name: 'br' | 'capExperience') => 16 * SETUP_NEURAL_FEATURES.length + SETUP_NEURAL_FEATURES.indexOf(name)
  assert.deepEqual(shared.transfer, { brHistory: true })
  assert.deepEqual(shared.features, exact.features)
  assert.ok(shared.features[seat('capExperience')]! > cold.features[seat('capExperience')]!)
  assert.deepEqual(cold.baseline, exact.baseline)
  assert.equal(shared.features[seat('br')], exact.features[seat('br')])
})

test('parallel examples freeze both assignments and both opponents before the first decision', async () => {
  const build = (twoEncounters: boolean) => {
    using db = new DatabaseSync(':memory:')
    const add = schema(db)
    const first = battleTime + 1200
    const second = first + 600
    // Warmup games with one tag on both sides contribute history without entering the evaluation pairs.
    add({ start: first - 1000, sameClan: true, team1: ['plane'] })
    add({ start: first - 700, sameClan: true, stats: [8, 0, 2, 2, 0, 0] })
    const changeOpponent = (session: number) => db.prepare(`UPDATE battle_players
      SET user_id = CAST(user_id + 100 AS TEXT), nick = 'other' || nick, nick_base = 'other' || nick_base
      WHERE session_id = ? AND team = 2`).run(String(session))
    changeOpponent(2)
    const rating = db.prepare('INSERT INTO clan_rating_snapshots VALUES (?, ?, ?, ?, ?)')
    rating.run(1, 'TEST', 'test10', first - 10, 1400)
    rating.run(2, 'enemy', 'othertest18', first - 10, 1500)
    if (twoEncounters) {
      add({ start: first, winner: 1, stats: [12, 0, 10, 10, 0, 0] })
      add({ start: first + 200, sameClan: true, stats: [11, 0, 11, 11, 0, 0] })
      rating.run(3, 'TEST', 'test10', first, 3000)
      rating.run(4, 'enemy', 'othertest18', first + 100, 5000)
      rating.run(5, 'TEST', 'newnick', first - 100, 900)
    }
    add({ start: twoEncounters ? second : first, team1: ['plane'], winner: 1 })
    const session = twoEncounters ? 5 : 3
    changeOpponent(session)
    db.prepare('UPDATE battle_players SET team = 3 - team, squad_id = 8193 - squad_id WHERE session_id = ?').run(String(session))
    if (twoEncounters) db.prepare("UPDATE battle_players SET nick = 'newnick', nick_base = 'newnick' WHERE session_id = ? AND user_id = '10'").run(String(session))
    return collectSetupTrainingExamples('TEST', NOW, vehicles, db)
  }
  const { data: recorded, work } = build(true)
  assert.equal(await buildSetupTrainingFeatures(work), Math.min(availableParallelism(), 2))
  // This independent replay assigns the alternative and its changed opponent at the earlier start.
  const { data: alternativeAtFirst, work: alternative } = build(false)
  await buildSetupTrainingFeatures(alternative)
  const pairs = recorded.frozenPairs!
  const seatWidth = 8 * SETUP_NEURAL_FEATURES.length
  assert.deepEqual([...pairs.teams], [0, 3])
  assert.deepEqual(pairs.features.subarray(0, seatWidth), recorded.features.subarray(0, seatWidth))
  assert.deepEqual(pairs.features.subarray(seatWidth), alternativeAtFirst.features.subarray(seatWidth))
  assert.deepEqual(pairs.support.subarray(8), alternativeAtFirst.support.subarray(8))
  assert.deepEqual([...pairs.baseline], [recorded.baseline[0], -alternativeAtFirst.baseline[0]!])
  assert.notDeepEqual(pairs.features.subarray(seatWidth), recorded.features.subarray(3 * seatWidth))
  assert.notEqual(pairs.baseline[1], -recorded.baseline[1]!)
  const model = playerModel()
  for (let member = 0; member < 8; member++) {
    const start = member * SETUP_NEURAL_FEATURES.length
    const earlier = pairs.features.subarray(start, start + SETUP_NEURAL_FEATURES.length)
    const later = pairs.features.subarray(seatWidth + start, seatWidth + start + SETUP_NEURAL_FEATURES.length)
    assert.deepEqual(SETUP_NEURAL_PLAYER_INPUTS.map(column => earlier[column]), SETUP_NEURAL_PLAYER_INPUTS.map(column => later[column]))
    assert.equal(setupNeuralAdjustment(model, earlier, !!pairs.support[member]), setupNeuralAdjustment(model, later, !!pairs.support[8 + member]))
  }
})

test('archived replays attest to the earliest unchanged inputs across snapshots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wtbot-neural-archive-'))
  const first = join(dir, 'first.db')
  const second = join(dir, 'second.db')
  const snapshot = (path: string, delay: number, changed: boolean) => {
    using db = new DatabaseSync(path)
    const add = schema(db)
    add({ start: battleTime, ingested: battleTime + delay })
    add({ start: battleTime + 1, ingested: battleTime + delay, scores: [changed ? 1 : 300] })
    add({ start: battleTime + 2, ingested: battleTime + delay, gameVersion: '2.59.0.37' })
  }
  try {
    snapshot(first, 100, true)
    snapshot(second, 200, false)
    for (const paths of [[first, second], [second, first, second]]) {
      using current = new DatabaseSync(':memory:')
      const add = schema(current)
      add({ start: battleTime, ingested: battleTime + 500 })
      add({ start: battleTime + 1, ingested: battleTime + 500 })
      add({ start: battleTime + 2, ingested: battleTime + 500, gameVersion: '2.61.0.44' })
      assert.equal(recoverPlatoonNeuralAvailability(paths, battleTime, NOW, current), 2)
      const times = current.prepare('SELECT ingested_at FROM temp.setup_available ORDER BY session_id').all()
      assert.deepEqual(times.map(row => row['ingested_at']), [battleTime + 100, battleTime + 200])
      assert.equal(current.prepare('SELECT min(ingested_at) AS earliest FROM battles').get()?.['earliest'], battleTime + 500)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
