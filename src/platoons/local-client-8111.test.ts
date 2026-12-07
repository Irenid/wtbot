import assert from 'node:assert/strict'
import test from 'node:test'
import { PlayerStatsCoordinator } from '../player-stats/comparison.js'
import { resolveScoutPositionMission, type ScoutPositionGeometry } from '../scout/position-mission.js'
import { buildServer } from '../web/index.js'
import {
  assertLoopbackOrigin,
  buildLocalMapEvidence,
  extractVehiclesFromHudMessages,
  LocalMatchTelemetryStore,
  parseLocalDamageLog,
  parseLocalHudMessages,
  parseLocalMapInfo,
  parseLocalMissionInfo,
  pollLocalClient8111,
} from './local-client-8111.js'
import type { SetupScoringContext } from './setup-data.js'

test('assertLoopbackOrigin rejects non-loopback hosts and non-http protocols', () => {
  assert.equal(assertLoopbackOrigin('http://127.0.0.1:8111'), 'http://127.0.0.1:8111')
  assert.equal(assertLoopbackOrigin('http://localhost:8111/'), 'http://localhost:8111')
  assert.throws(() => assertLoopbackOrigin('http://192.168.1.5:8111'), /must be loopback/)
  assert.throws(() => assertLoopbackOrigin('https://127.0.0.1:8111'), /must use http:\/\//)
})

test('local 8111 decoders build ScoutLocalMapEvidence that resolves exact mission and side', () => {
  const mapInfo = parseLocalMapInfo({
    valid: true,
    map_generation: 7,
    map_min: [-2000, -2000],
    map_max: [2000, 2000],
    grid_zero: [-2000, 2000],
    grid_size: [4000, 4000],
    grid_steps: [400, 400],
  })
  assert.ok(mapInfo)

  const localMap = buildLocalMapEvidence(mapInfo, [
    { type: 'capture_zone', icon: 'capture_zone_A', x: 0.5, y: 0.5, 'color[]': [255, 255, 255] },
    { type: 'respawn_base_tank', icon: 'respawn_base_tank', x: 0.25, y: 0.75, 'color[]': [23, 77, 255] },
    { type: 'respawn_base_tank', icon: 'respawn_base_tank', x: 0.75, y: 0.25, 'color[]': [250, 12, 0] },
    { type: 'airfield', sx: 0.1, sy: 0.9, ex: 0.2, ey: 0.9, 'color[]': [23, 77, 255] },
  ], 1_796_600_000_000)

  assert.equal(localMap.zones.length, 1)
  assert.equal(localMap.zones[0]?.label, 'A')
  assert.equal(localMap.zones[0]?.x, 0)
  assert.equal(localMap.zones[0]?.z, 0)
  assert.equal(localMap.spawns.length, 3)
  assert.equal(localMap.spawns[0]?.side, 'friendly')
  assert.equal(localMap.spawns[0]?.x, -1000)
  assert.equal(localMap.spawns[0]?.z, -1000)

  const geometry: ScoutPositionGeometry = {
    ground: {
      grid: { zeroX: -2000, zeroZ: 2000, step: 400, sizeX: 4000, sizeZ: 4000 },
      view: { x0: -2000, z0: -2000, x1: 2000, z1: 2000 },
      zones: [{ letter: 'A', x: 0, z: 0, radius: 40 }],
      spawns: [
        { kind: 'tank', team: 'A', x: -1000, z: -1000 },
        { kind: 'tank', team: 'B', x: 1000, z: 1000 },
      ],
    },
    air: null,
    bounds: [{ x0: -2000, z0: -2000, x1: 2000, z1: 2000 }],
  }

  const resolved = resolveScoutPositionMission(
    [],
    [{ mission: 'gamedata/missions/tank_battles/poland_conq1.blk', level: 'levels/avg_poland.bin', title: 'Poland' }],
    localMap,
    () => geometry,
  )
  assert.equal(resolved?.mission.mission, 'gamedata/missions/tank_battles/poland_conq1.blk')
  assert.equal(resolved?.enemySide, 'B')
  assert.equal(resolved?.source, 'local')

  const mission = parseLocalMissionInfo({
    status: 'running',
    objectives: [{ primary: true, status: 'in_progress', text: 'Capture zone A' }],
  })
  assert.equal(mission?.objectives[0]?.text, 'Capture zone A')

  const hud = parseLocalHudMessages(
    {
      events: [{ id: 10, msg: 'Match started', time: 1 }],
      damage: [{ id: 25, msg: 'EnemyOne (Leopard 2A7V) destroyed AllyTwo (T-80BVM)', enemy: true, time: 45 }],
    },
    { lastEvt: 0, lastDmg: 0 },
  )
  assert.equal(hud.nextEvtId, 10)
  assert.equal(hud.nextDmgId, 25)
  assert.deepEqual(extractVehiclesFromHudMessages(hud.damage.map((m) => m.msg)), ['Leopard 2A7V', 'T-80BVM'])

  const dm = parseLocalDamageLog([{ id: 3, msg: 'Hit on Pantsir-S1' }], 0)
  assert.equal(dm.nextId, 3)
  assert.equal(dm.entries[0]?.msg, 'Hit on Pantsir-S1')
})

test('pollLocalClient8111 polls all five endpoints and advances cursors', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    const href = String(url)
    if (href.endsWith('/map_info.json')) {
      return Response.json({
        valid: true,
        map_generation: 4,
        map_min: [-1024, -1024],
        map_max: [1024, 1024],
        grid_zero: [-1024, 1024],
        grid_size: [2048, 2048],
        grid_steps: [256, 256],
      })
    }
    if (href.endsWith('/map_obj.json')) {
      return Response.json([{ type: 'capture_zone', icon: 'capture_zone_A', x: 0.5, y: 0.5 }])
    }
    if (href.endsWith('/mission.json')) {
      return Response.json({ status: 'running', objectives: [{ primary: true, status: 'in_progress', text: 'Hold A' }] })
    }
    if (href.includes('/hudmsg?lastEvt=0&lastDmg=0')) {
      return Response.json({
        events: [{ id: 2, msg: 'Zone captured' }],
        damage: [{ id: 5, msg: 'Pilot (F-16C) shot down Enemy (Su-27SM)' }],
      })
    }
    if (href.includes('/dm_log?lastId=0')) {
      return new Response('Not Found', { status: 404 })
    }
    throw new Error(`Unexpected local fetch: ${href}`)
  })

  const { snapshot, nextCursors } = await pollLocalClient8111({ nowMs: 1_796_600_000_000 })
  assert.equal(snapshot.inBattle, true)
  assert.equal(snapshot.mapGeneration, 4)
  assert.deepEqual(snapshot.observedVehicles, ['F-16C', 'Su-27SM'])
  assert.deepEqual(nextCursors, { lastEvt: 2, lastDmg: 5, lastDmId: 0 })
})

test('LocalMatchTelemetryStore expires on battle end and forwards active match context to /api/squadron-setup', async (t) => {
  const store = new LocalMatchTelemetryStore()
  store.update({ clan: '=WLILY=', inBattle: true, mapGeneration: 1, mission: 'gamedata/missions/tank_battles/poland_conq1.blk', side: 'A', enemyVehicles: ['us_m1a2_sep_v2'] }, 1000)
  store.update({ clan: 'WLILY', inBattle: true, mapGeneration: 1, enemyVehicles: ['germ_leopard_2a7v'] }, 1010)
  assert.deepEqual(store.toObservation('WLILY', 1020)?.observation.enemyVehicles, ['us_m1a2_sep_v2', 'germ_leopard_2a7v'])
  // Expired after 20 minutes.
  assert.equal(store.toObservation('WLILY', 1010 + 1_300), null)

  let capturedScoring: SetupScoringContext | undefined
  const app = buildServer({
    getBotStatus: () => ({ online: true, tag: 'bot#1', guilds: 1, uptimeSec: 1 }),
    refreshVoice: async () => ({ players: 0, clans: 0 }),
    playerStats: new PlayerStatsCoordinator({ externalServices: [], externalSource: 'official-profile' }),
    requestSquadronSetup: async (_req, _now, observation) => {
      capturedScoring = observation
      return { ok: true, cap: 12.7, recommendations: [] }
    },
  })
  t.after(() => app.close())

  const pushRes = await app.inject({
    method: 'POST',
    url: '/api/squadron-setup/telemetry',
    headers: { host: '127.0.0.1:3000' },
    payload: {
      clan: 'WLILY',
      inBattle: true,
      mapGeneration: 9,
      mission: 'gamedata/missions/tank_battles/poland_conq1.blk',
      side: 'A',
      opponent: 'ENEMY',
      enemyVehicles: ['germ_leopard_2a7v'],
    },
  })
  assert.equal(pushRes.statusCode, 200)
  assert.equal((pushRes.json() as { active: boolean }).active, true)

  const setupRes = await app.inject({
    method: 'POST',
    url: '/api/squadron-setup',
    headers: { host: '127.0.0.1:3000' },
    payload: {
      clan: 'WLILY',
      candidates: [{ key: 1, nick: 'Captain' }],
    },
  })
  assert.equal(setupRes.statusCode, 200)
  assert.equal(capturedScoring?.observation?.mission, 'gamedata/missions/tank_battles/poland_conq1.blk')
  assert.equal(capturedScoring?.observation?.side, 'A')
  assert.equal(capturedScoring?.observation?.opponent, 'enemy')
  assert.deepEqual(capturedScoring?.observation?.enemyVehicles, ['germ_leopard_2a7v'])

  // End battle clears telemetry immediately.
  const endRes = await app.inject({
    method: 'POST',
    url: '/api/squadron-setup/telemetry',
    headers: { host: '127.0.0.1:3000' },
    payload: { clan: 'WLILY', inBattle: false },
  })
  assert.equal(endRes.statusCode, 200)
  assert.equal((endRes.json() as { active: boolean }).active, false)

  const getRes = await app.inject({
    method: 'GET',
    url: '/api/squadron-setup/telemetry?clan=WLILY',
    headers: { host: '127.0.0.1:3000' },
  })
  assert.equal(getRes.statusCode, 200)
  assert.equal((getRes.json() as { active: boolean }).active, false)
})
