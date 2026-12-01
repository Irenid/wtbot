import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { CLAN_SEASON_SCHEDULES, STAGE_SWITCH_DELAY_SEC, stageAt } from '../clan-season.js'
import {
  closeDb, getClanSeasonContext, getPlatoonPlayerRows, getPlatoonRatings, getPlatoonSetupAccountEvidence,
  getPlatoonSetupAccountIds, getPlatoonSetupCombat, getPlatoonSetupPlayedVehicles, getScoutStages,
  initDb, savePlayerExternalSnapshot, savePlayerIdentity,
} from '../db/index.js'
import { HISTORY_SEC, ratePlatoonPlayers } from '../platoons/rate.js'
import { readSquadronSetup, readVoiceSetup, requestSquadronSetup } from '../platoons/setup-data.js'
import { SETUP_NEURAL_FEATURES } from '../platoons/setup-neural-features.js'
import { SETUP_NEURAL_VERSION, type SetupNeuralModel } from '../platoons/setup-neural-model.js'
import type { VoiceSetupRequest } from '../platoons/setup-voice.js'
import type { SetupRequest, SetupResponse } from '../platoons/setup.js'
import { predictKnownTeam, predictScout } from '../scout/model.js'
import { closeWorkerPool, runWorkerTask, WorkerPoolError } from '../workers/pool.js'
import { encodeEventsJson } from '../wrpl/events-codec.js'
import { loadCachedVehicleDict } from '../wrpl/vehicles.js'
import { buildServer } from './index.js'
import type { WebDeps } from './types.js'

const stage = CLAN_SEASON_SCHEDULES[0]!.stages[0]!
const NOW = stage.startsAt + STAGE_SWITCH_DELAY_SEC + 3600
const EMPTY: SetupResponse = { ok: true, cap: null, recommendations: [] }
const SETUP = { air: 1, spaa: 0, drone: 0, tank: 7 }

function appWith(requestSquadronSetup: NonNullable<WebDeps['requestSquadronSetup']>) {
  return buildServer({
    getBotStatus: () => ({ online: false, tag: null, guilds: 0, uptimeSec: 0 }),
    refreshVoice: async () => ({ players: 0, clans: 0 }),
    playerStats: { lookup: () => ({ status: 'not_found' as const }) },
    requestSquadronSetup,
  }, undefined, { host: '0.0.0.0', token: 'test-secret' })
}

const POST = { url: '/api/squadron-setup', method: 'POST' as const }
const AUTH = { authorization: 'Bearer test-secret' }
const BODY: SetupRequest = { clan: 'wlily', candidates: [{ key: 7, nick: 'Pilot' }] }

test('the next playable BR switches together for setup advice, voice ratings, scout and season context', () => {
  initDb(':memory:')
  try {
    const rotation = CLAN_SEASON_SCHEDULES[0]!.stages[3]!.startsAt
    const stages = getScoutStages()
    const candidates = { clan: 'wlily', candidates: [] }
    for (const [now, cap] of [[rotation + 7 * 3600 - 1, 10.7], [rotation + 7 * 3600, 9.7], [rotation + 14 * 3600, 9.7]] as const) {
      assert.equal(getClanSeasonContext(now).currentStage?.maxBr, cap)
      assert.equal(readSquadronSetup(candidates, now, {}).response.cap, cap)
      assert.equal(ratePlatoonPlayers({ clanCore: 'wlily', members: [], now, seasonFrom: 0 }, {
        roster: () => [], accounts: () => [], accountIds: () => new Map(), rows: () => [], stages: () => stages, ratings: () => [],
      }).cap, cap)
      const scout = { battles: [], now, stages, classOf: () => '?' as const }
      assert.equal(predictScout(scout).maxBr, cap)
      assert.equal(predictKnownTeam({ ...scout, players: [], unknownPlayers: 0 }).maxBr, cap)
    }
    assert.equal(stageAt(stages, rotation + 7 * 3600 - 1)?.maxBr, 10.7)
    assert.equal(stageAt(stages, rotation + 14 * 3600 - 1)?.maxBr, 10.7)
    assert.equal(stageAt(stages, rotation + 14 * 3600)?.maxBr, 9.7)
    assert.equal(readSquadronSetup({ ...candidates, at: rotation + 14 * 3600 }, NOW, {}).response.cap, 9.7)
    assert.equal(readSquadronSetup({ ...candidates, br: 7.3, at: rotation + 14 * 3600 }, NOW, {}).response.cap, 7.3)
  } finally {
    closeDb()
  }
})

test('setup API is private and checks roster, exact roles and gathering time before scheduling', async (t) => {
  t.mock.method(Date, 'now', () => NOW * 1000)
  const calls: SetupRequest[] = []
  const app = appWith(async request => { calls.push(request); return EMPTY })
  try {
    assert.equal((await app.inject({ ...POST, payload: BODY })).statusCode, 401)
    assert.equal((await app.inject({ ...POST, headers: { ...AUTH, origin: 'https://other.invalid' }, payload: BODY })).statusCode, 403)
    const payload = { clan: '=WLILY=', at: NOW + 7 * 86_400, br: 7.3, candidates: [{ key: 7, nick: ' Pilot ', required: true }], setup: SETUP }
    const reply = await app.inject({ ...POST, headers: AUTH, payload })
    assert.equal(reply.statusCode, 200, reply.body)
    assert.equal(reply.headers['cache-control'], 'private, no-store')
    assert.deepEqual(reply.json(), EMPTY)
    assert.deepEqual(calls, [{ ...payload, clan: 'wlily', candidates: [{ key: 7, nick: 'Pilot', required: true }] }])
    for (const invalid of [
      { ...BODY, candidates: [{ key: 0, nick: 'Pilot' }, { key: 0, nick: 'Crewmate' }] },
      { ...BODY, candidates: [{ key: 0, nick: ' ' }] },
      { ...BODY, candidates: [{ key: 0, nick: 'Pilot', wtUserId: 'bad' }] },
      { ...BODY, candidates: Array.from({ length: 9 }, (_, key) => ({ key, nick: `Pilot${key}`, required: true })) },
      { ...BODY, candidates: Array.from({ length: 129 }, (_, key) => ({ key, nick: `Pilot${key}` })) },
      { ...BODY, setup: { ...SETUP, tank: 6 } },
      { ...BODY, setup: { ...SETUP, air: 5, tank: 3 } },
      { ...BODY, at: NOW - 121 },
      { ...BODY, br: 7.35 }, { ...BODY, br: 0.9 }, { ...BODY, br: 25.6 },
    ]) assert.equal((await app.inject({ ...POST, headers: AUTH, payload: invalid })).statusCode, 400)
    assert.equal(calls.length, 1)
    for (let index = 0; index < 23; index++) {
      assert.equal((await app.inject({ ...POST, headers: AUTH, payload: BODY })).statusCode, 200)
    }
    const limited = await app.inject({ ...POST, headers: AUTH, payload: BODY })
    assert.equal(limited.statusCode, 429)
    assert.equal(limited.headers['retry-after'], '60')
  } finally {
    await app.close()
  }
})

test('setup API bounds concurrent work and admits another request after scheduling failure', async () => {
  const pending = [Promise.withResolvers<SetupResponse>(), Promise.withResolvers<SetupResponse>()]
  const started = Promise.withResolvers<void>()
  let calls = 0
  const app = appWith(async () => {
    const next = pending[calls++]
    if (calls === 2) started.resolve()
    return next?.promise ?? EMPTY
  })
  const inject = () => Promise.resolve(app.inject({ ...POST, headers: AUTH, payload: BODY }))
  const first = inject()
  const second = inject()
  try {
    await started.promise
    assert.equal((await inject()).statusCode, 503)
    pending[0]!.reject(new WorkerPoolError('Queue timed out', 'QUEUE_TIMEOUT'))
    pending[1]!.resolve(EMPTY)
    assert.deepEqual((await Promise.all([first, second])).map(response => response.statusCode).sort(), [200, 503])
    assert.equal((await inject()).statusCode, 200)
  } finally {
    for (const request of pending) request.resolve(EMPTY)
    await Promise.allSettled([first, second])
    await app.close()
  }
})

test('setup worker keeps vehicle evidence from the replay archive and all successful account snapshots', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'wtbot-squadron-setup-'))
  const dbPath = path.join(directory, 'setup.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    const db = new DatabaseSync(dbPath)
    try {
      const writeBattle = db.prepare(`INSERT INTO battles (session_id, session_hex, mission_name, level, start_time, duration_sec, team_won, ingested_at)
        VALUES (?, ?, 'test', 'test', ?, 120, 1, ?)`)
      const writePlayer = db.prepare(`INSERT INTO battle_players (session_id, user_id, nick, nick_base, nick_search, team, squad_id,
        vehicle, vehicles, played_vehicles) VALUES (?, ?, ?, ?, ?, 1, ?, 'setup_test_plane', '["setup_test_plane"]', '["setup_test_plane"]')`)
      for (const [id, start, account, key, squad] of [
        ['1', NOW - 200, '1001', 'pilot', 4096], ['2', NOW - 10, '1001', 'pilot', 4096],
        ['3', NOW - 200, '1001', 'pilot', 10], ['4', NOW - 300, '1002', 'reused', 4096],
        ['5', NOW - 280, '1003', 'reused', 4096], ['6', NOW - 250, '1001', 'alias', 4096],
      ] as const) {
        writeBattle.run(id, id.padStart(16, '0'), start, start + 120)
        writePlayer.run(id, account, key, key, key, squad)
      }
      writeBattle.run('7', '7'.padStart(16, '0'), NOW - 400, NOW + 1)
      writePlayer.run('7', '1001', 'Late', 'Late', 'late', 4096)
      writeBattle.run('8', '8'.padStart(16, '0'), NOW - 500, NOW - 380)
      writePlayer.run('8', '1001', 'Pilot', 'Pilot', 'pilot', 4096)
        writeBattle.run('9', '9'.padStart(16, '0'), NOW - HISTORY_SEC - 300, NOW - HISTORY_SEC - 180)
        writePlayer.run('9', '1001', 'Pilot', 'Pilot', 'pilot', 4096)
      writePlayer.run('1', '1004', 'BotOpponent', 'BotOpponent', 'botopponent', 4097)
      writePlayer.run('1', '-5', 'coop/Bot', 'coop/Bot', 'coop/bot', 4097)
      db.exec(`
          UPDATE battle_players SET bot_user_id = '-5', played_vehicles = '["bot_only"]' WHERE session_id = '8';
          UPDATE battle_players SET played_vehicles = '["ordinary_only"]', vehicles = '["lineup_only"]' WHERE session_id = '3';
          UPDATE battle_players SET played_vehicles = '["late_replay"]' WHERE session_id = '7';
          UPDATE battle_players SET played_vehicles = '["archived_replay"]' WHERE session_id = '9';
        UPDATE battle_players SET team = 2 WHERE session_id = '1' AND user_id IN ('1004', '-5');
        UPDATE battle_players SET played_vehicles = '["setup_test_slow_plane","setup_test_plane"]'
          WHERE session_id IN ('1', '6') AND user_id = '1001';
          UPDATE battle_players SET vehicles = '["setup_test_plane","ordinary_only","archived_rb"]'
            WHERE session_id = '1' AND user_id = '1001';
        UPDATE battles SET kill_count = 3 WHERE session_id = '1';
        INSERT INTO battle_kills (session_id, time_ms, killer_id, killer_model, victim_id, victim_model) VALUES
          ('1', 20, '1001', 'airModels/setup_test_plane', '1004', 'enemy'),
          ('1', 30, '1001', 'setup_test_slow_plane', '1001', 'setup_test_slow_plane'),
          ('1', 40, '1001', 'setup_test_plane', '-5', 'enemy');
      `)
      const writePsr = db.prepare(`INSERT INTO clan_rating_snapshots (clan_tag, nick, nick_base, rating, seen_at) VALUES (?, 'Pilot', 'Pilot', ?, ?)`)
      writePsr.run('=WLILY=', 900, NOW - 260)
      writePsr.run('=OTHER=', 1700, NOW - 200)
      writePsr.run('=WLILY=', 800, NOW - 290)
      writePsr.run('=WLILY=', 1500, NOW + 300)
      db.prepare('INSERT INTO clan_roster (clan_core, nick, last_present_at) VALUES (?, ?, ?)').run('wlily', 'Rookie', NOW - 100)
      db.prepare(`INSERT INTO player_identities (id, wt_user_id, canonical_nick, canonical_nick_search, updated_at)
        VALUES (10, '1001', 'Modern', 'modern', ?)`).run(NOW - 10)
      db.prepare(`INSERT INTO player_identity_aliases (identity_id, source, nick, nick_base, nick_search,
        first_seen_at, last_seen_at, match_method, match_confidence)
        VALUES (10, 'statshark', 'Cached', 'Cached', 'cached', ?, ?, 'user_id', 'high')`).run(NOW - 200, NOW - 10)
      const snapshot = db.prepare(`INSERT INTO player_external_snapshots
        (id, identity_id, source, fetched_at, last_checked_at, status, parser_version) VALUES (?, 10, ?, ?, ?, ?, 'test')`)
      for (const [id, source, at, status] of [
        [1, 'companion-profile', NOW - 100, 'ok'], [2, 'statshark', NOW - 90, 'ok'],
          [3, 'statshark', NOW - 80, 'error'], [4, 'statshark', NOW + 10, 'ok'],
            [5, 'official-profile', NOW - 80, 'ok'], [6, 'statshark', NOW - 110, 'ok'],
      ] as const) snapshot.run(id, source, at, at, status)
        db.exec(`
          INSERT INTO player_external_vehicles
            (snapshot_id, game_type, mode, vehicle_id, flyouts, victories, defeats, deaths, ground_kills) VALUES
          (1, 'ground', 'realistic', 'setup_test_tank', 50, 10, 20, 30, 55),
          (1, 'ground', 'simulator', 'simulator_only', 20, NULL, NULL, NULL, NULL),
          (2, 'exp_tank', 'realistic', 'setup_test_tank', NULL, 20, 40, NULL, NULL),
          (2, 'exp_tank', 'arcade', 'arcade_only', 1000, NULL, NULL, NULL, NULL),
            (2, 'exp_tank', 'arcade', 'archived_rb', 5, NULL, NULL, NULL, NULL),
          (2, 'exp_tank', 'arcade', 'simulator_only', NULL, NULL, NULL, 1, NULL),
          (2, 'exp_tank', 'simulator', 'empty_record', 0, NULL, NULL, NULL, NULL),
          (3, 'exp_tank', 'realistic', 'setup_test_tank', 500, NULL, NULL, NULL, NULL),
          (3, 'exp_tank', 'arcade', 'failed_snapshot', 500, NULL, NULL, NULL, NULL),
          (4, 'exp_tank', 'realistic', 'setup_test_tank', 1000, NULL, NULL, NULL, NULL),
            (4, 'exp_tank', 'simulator', 'future_snapshot', 1000, NULL, NULL, NULL, NULL),
            (6, 'exp_tank', 'realistic', 'archived_rb', 10, NULL, NULL, NULL, NULL),
            (6, 'exp_tank', 'simulator', 'archived_sb', 4, NULL, NULL, NULL, NULL);
          INSERT INTO player_external_totals (snapshot_id, game_type, mode, category, respawns) VALUES
          (5, 'air', 'realistic', 'all', 200), (5, 'ground', 'realistic', 'all', 320),
          (5, 'ground', 'realistic', 'spaa', 20), (5, 'air', 'arcade', 'all', 1000);
        `)
    } finally {
      db.close()
    }

    const request: SetupRequest = { ...BODY, setup: SETUP, candidates: [
      { key: 0, nick: 'Pilot' }, { key: 1, nick: 'Reused' }, { key: 2, nick: 'rookie' }, { key: 3, nick: 'Unlisted' },
    ] }
    const reader = new DatabaseSync(dbPath, { readOnly: true })
    let expected: ReturnType<typeof readSquadronSetup>
    const voiceRequest: VoiceSetupRequest = { clan: BODY.clan, roomIds: [], candidates: Array.from({ length: 8 }, (_, key) => ({
      userId: String(key), nick: key === 0 ? 'Pilot' : `Guest ${key}`, room: null, deaf: false, standing: 'member', since: 0, strength: 0,
    })) }
    let expectedVoice: ReturnType<typeof readVoiceSetup>
    try {
      assert.deepEqual(getPlatoonPlayerRows(['1001'], NOW - 1000, NOW, reader, { finishedSquadronOnly: true })
        .map(row => row.endTime), [NOW - 80, NOW - 130])
        assert.deepEqual(getPlatoonSetupPlayedVehicles(['1001'], NOW, reader).get('1001'), [
          'archived_replay', 'ordinary_only', 'setup_test_plane', 'setup_test_slow_plane',
        ])
      assert.deepEqual([...getPlatoonSetupAccountIds(['pilot', 'alias', 'reused', 'modern', 'cached', 'late'], NOW, reader)],
        [['pilot', '1001'], ['alias', '1001'], ['modern', '1001'], ['cached', '1001']])
      assert.deepEqual(getPlatoonRatings(['Pilot'], NOW - 1000, reader, NOW, 'wlily'),
        [{ nick: 'Pilot', clanTag: '=WLILY=', rating: 900 }])
      assert.deepEqual(getPlatoonSetupAccountEvidence(['1001', '1002'], NOW, reader).get('1001'), {
        vehicles: [
          { vehicleId: 'setup_test_tank', battles: 50, flyouts: 50, deaths: 30, groundKills: 55 },
          { vehicleId: 'setup_test_tank', battles: 60 },
        ],
          realisticVehicles: ['archived_rb', 'setup_test_tank'],
          otherModeVehicles: ['arcade_only', 'archived_sb', 'simulator_only'],
        respawns: { air: 200, spaa: 20, tank: 300 },
      })
      assert.deepEqual([...getPlatoonSetupCombat(['1'], reader)].map(({ enemyKill }) => enemyKill), [true, false, false])
      const modeled = readSquadronSetup(request, NOW, {
        setup_test_plane: { name: 'Test aircraft', cls: 'F', country: 'us', groundRbBr: stage.maxBr },
          setup_test_slow_plane: { name: 'Other aircraft', cls: 'F', country: 'us', groundRbBr: stage.maxBr },
      }, reader)
      const air = modeled.response.recommendations[0]?.assignments.find(row => row.role === 'air')
      assert.deepEqual(air, { key: 0, role: 'air', vehicle: 'Test aircraft', battles: 2, capBattles: 2, evidence: 'played',
        vehicleId: 'setup_test_plane', vehicleCapStarts: 0 })
      const fromModes = readSquadronSetup({ ...request, setup: { air: 0, spaa: 1, drone: 0, tank: 7 } }, NOW, {
        arcade_only: { name: 'Arcade SPAA', cls: 'AA', country: 'us', groundRbBr: stage.maxBr },
      }, reader)
      const spaa = fromModes.response.recommendations[0]?.assignments.find(row => row.role === 'spaa')
      assert.deepEqual(spaa, { key: 0, role: 'spaa', vehicle: 'Arcade SPAA', battles: 0, capBattles: 0, evidence: 'account',
        vehicleId: 'arcade_only', vehicleCapStarts: 0, otherModeUse: true })
        for (const [vehicleId, evidence] of [
          ['ordinary_only', 'played'], ['archived_replay', 'played'], ['archived_rb', 'account'],
        ] as const) {
          const voice = readVoiceSetup(voiceRequest, NOW, {
            [vehicleId]: { name: 'Test tank', cls: 'T', country: 'us', groundRbBr: stage.maxBr },
          }, reader)
          const selected = voice.assignments.find(([userId]) => userId === '0')?.[1]
          assert.deepEqual(selected, { key: 0, role: 'tank', vehicle: 'Test tank', battles: 0, capBattles: 0,
            evidence, vehicleId, vehicleCapStarts: 0 })
        }
      const vehicles = await loadCachedVehicleDict()
      expected = readSquadronSetup(request, NOW, vehicles, reader)
      expectedVoice = readVoiceSetup(voiceRequest, NOW, vehicles, reader)
    } finally {
      reader.close()
    }
    const answer = await runWorkerTask({ kind: 'read-squadron-setup', input: { dbPath, request, now: NOW } })
    assert.deepEqual(answer, expected)
    assert.equal(answer.response.cap, stage.maxBr)
    const voiceResult = await runWorkerTask({ kind: 'read-voice-setup', input: { dbPath, request: voiceRequest, now: NOW } })
    assert.deepEqual(voiceResult, expectedVoice)
    assert.equal(voiceResult.plan.platoons[0]?.length, 8)
    const training = await runWorkerTask({ kind: 'train-setup-neural', input: { dbPath, clan: BODY.clan, now: NOW } })
    assert.equal(training.adopted, false)
    assert.equal(training.model, null)
    initDb(dbPath)
    const refreshed: string[] = []
    const queriedNicks: string[] = []
    assert.deepEqual(await requestSquadronSetup(request, NOW, 'interactive', (ids, nicks) => {
      refreshed.push(...ids)
      queriedNicks.push(...nicks)
    }), expected.response)
    assert.deepEqual(refreshed, ['1001'])
    assert.deepEqual(queriedNicks, ['Rookie'])
  } finally {
    closeDb()
    await closeWorkerPool()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('voice setups can use a linked account with only StatShark vehicle evidence', () => {
  initDb(':memory:')
  try {
    const wtUserId = '1010'
    const identity = savePlayerIdentity({ wtUserId, canonicalNick: 'AccountPilot' })
    savePlayerExternalSnapshot({
      identityId: identity.id, source: 'statshark', sourcePlayerId: wtUserId, nick: identity.canonicalNick,
      fetchedAt: NOW - 60, sourceUpdatedAt: null, status: 'ok', rawJson: '{}', parserVersion: 'test', error: null,
      normalized: { totals: [], vehicles: [{
        gameType: 'ground', mode: 'realistic', vehicleId: 'fixture_tank', flyouts: 30, victories: 20, defeats: 10,
        deaths: 12, airKills: 0, groundKills: 40, navalKills: 0, timePlayedSec: null,
      }] },
    })
    const request: VoiceSetupRequest = {
      clan: 'wlily', roomIds: ['room'],
      candidates: Array.from({ length: 8 }, (_, key) => ({
        userId: String(key), nick: `Voice nickname ${key}`, room: 'room',
        standing: 'member', since: 0, strength: 0, deaf: false, ...(key === 0 ? { wtUserId } : {}),
      })),
    }
    const result = readVoiceSetup(request, NOW, {
      fixture_tank: { name: 'Test tank', cls: 'T', country: 'us', groundRbBr: stage.maxBr },
    })
    const player = result.assignments.find(([userId]) => userId === '0')?.[1]
    assert.equal(player?.vehicleId, 'fixture_tank')
    assert.equal(player.evidence, 'account')
    assert.equal(player.battles, 0)
  } finally {
    closeDb()
  }
})

test('setup requests score opening evidence and refresh the cache after a replay repair', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'wtbot-setup-opening-'))
  const dbPath = path.join(directory, 'setup.db')
  try {
    initDb(dbPath, { allowCreate: true })
    closeDb()
    using db = new DatabaseSync(dbPath)
    const addBattle = db.prepare(`INSERT INTO battles (session_id, session_hex, mission_name, level, start_time, duration_sec, team_won, ingested_at)
      VALUES (?, ?, 'test', 'test', ?, 150, 1, ?)`)
    const addPlayer = db.prepare(`INSERT INTO battle_players (session_id, user_id, nick, nick_base, nick_search, team, squad_id, vehicle, vehicles, played_vehicles)
      VALUES (?, '1001', 'Pilot', 'Pilot', 'pilot', 1, 4096, ?, ?, ?)`)
    for (const [index, model] of ['air_a', 'air_b'].entries()) {
      const id = String(index + 1)
      const startsAt = NOW - 400 - 200 * index
      const played = JSON.stringify([model])
      addBattle.run(id, id.padStart(16, '0'), startsAt, startsAt + 150)
      addPlayer.run(id, model, played, played)
    }
    const evidence = (model: string) => encodeEventsJson(JSON.stringify({ units: [{ userId: '1001', model, source: 'air',
      path: [10_000, 140_000].map(t => ({ t, x: 0, y: 0, z: 0 })) }], kills: [] }))
    db.prepare("INSERT INTO battle_events VALUES ('1', ?)").run(evidence('air_a'))
    const vehicle = { name: 'Test aircraft', cls: 'F', country: 'us', groundRbBr: stage.maxBr } as const
    const vehicles = { air_a: vehicle, air_b: vehicle }
    const model: SetupNeuralModel = {
      version: SETUP_NEURAL_VERSION, scope: 'assignment', opening: true,
      means: SETUP_NEURAL_FEATURES.map(() => 0), scales: SETUP_NEURAL_FEATURES.map(() => 1),
      inputWeights: SETUP_NEURAL_FEATURES.map(feature => feature === 'openingVehicleStarts' ? 6 : 0),
      hiddenBias: [0], outputWeights: [1], blend: 1, caps: [Math.round(stage.maxBr * 10)],
      trainedThrough: NOW - 2_000, validatedThrough: NOW - 1_000,
    }
    const choose = () => readSquadronSetup({ ...BODY, setup: SETUP }, NOW, vehicles, db, undefined, model, undefined, dbPath)
      .response.recommendations[0]?.assignments.find(seat => seat.role === 'air')?.vehicleId
    assert.equal(choose(), 'air_a')
    db.exec("DELETE FROM battle_events WHERE session_id = '1'; UPDATE battles SET scene_revision = 'repaired' WHERE session_id IN ('1', '2')")
    db.prepare("INSERT INTO battle_events VALUES ('2', ?)").run(evidence('air_b'))
    assert.equal(choose(), 'air_b')
  } finally {
    closeDb()
    rmSync(directory, { recursive: true, force: true })
  }
})
