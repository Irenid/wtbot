import assert from 'node:assert/strict'
import test from 'node:test'
import { buildBattleScene, type ScenePrepareInput } from './battle-scene-core.js'
import type { ReplayEvents, SpaceTime } from './replay-events.js'

const input: ScenePrepareInput = {
  sessionId: '1', missionName: 'Test mission', gameMode: 'realistic', startTime: 0, durationSec: 120, teamWon: 0,
  missionArea: null, mapAvailable: false, level: '', players: [], botSlots: [],
}

const empty: ReplayEvents = {
  teamWon: 0, players: [], kills: [], damage: [], chat: [], units: [], zones: [], endTime: 1, errors: [],
}

const point = (t: number, x: number, z = 0): SpaceTime => ({ t, x, y: 0, z })

test('straight tracks keep stops and changes of speed at their replay timestamps', () => {
  const path = [point(0, 0), point(20_000, 0), point(90_000, 0), point(90_500, 40), point(100_000, 200)]
  const scene = buildBattleScene({ ...empty, units: [{ userId: '1', model: 'tank', source: 'ground', path }] }, input)
  assert.deepEqual(scene.units[0]?.path, [[0, 0, 0], [90_000, 0, 0], [90_500, 40, 0], [100_000, 200, 0]])
})

test('long tracks keep both endpoints within the scene point budget', () => {
  const path = Array.from({ length: 3_600 }, (_, i) => point(i * 500, i, i % 2 * 80))
  const scene = buildBattleScene({ ...empty, units: [{ userId: '1', model: 'tank', source: 'ground', path }] }, input)
  const track = scene.units[0]!.path
  assert.ok(track.length <= 1_200)
  assert.deepEqual(track[0], [0, 0, 0])
  assert.deepEqual(track.at(-1), [1_799_500, 3_599, 80])
  assert.equal(scene.endTimeMs, 1_799_500)
})

test('the fallback map uses mission capture points and frames a single recorded location', () => {
  const missionZones = [{ name: 'B', x: 8_000, z: 3_000 }]
  const scene = buildBattleScene({ ...empty, zones: [{ name: 'A', x: 0, z: 0 }] }, { ...input, missionZones })
  assert.deepEqual(scene.zones, missionZones)
  assert.deepEqual(scene.worldBounds, [7_800, 2_800, 8_200, 3_200])
})

test('the replay timeline includes a kill recorded after the last track point', () => {
  const kills = [{
    time: 300, killerId: '1', killerModel: 'tank', killerPos: null,
    victimId: '2', victimModel: 'tank', victimPos: point(290, 10_000, 50), weapon: 'shell',
  }]
  const scene = buildBattleScene({ ...empty, kills }, input)
  assert.equal(scene.endTimeMs, 300)
  assert.deepEqual(scene.worldBounds, [9_800, -150, 10_200, 250])
})

test('a kill with no victim position stays on the timeline without a map marker', () => {
  const kills = [{
    time: 300, killerId: '1', killerModel: 'tank', killerPos: point(300, 1_000, 500),
    victimId: '2', victimModel: 'tank', victimPos: null, weapon: 'shell',
  }]
  assert.deepEqual(buildBattleScene({ ...empty, kills }, input).kills, [
    { t: 300, killerId: '1', victimId: '2', x: null, z: null, weapon: 'shell' },
  ])
})

test('a kill ends only its recorded vehicle life and leaves the tracks intact', () => {
  const wreckAndRespawn = [
    { userId: '2', model: 'tankModels/tank', source: 'ground' as const, path: [point(8_000, 0), point(20_000, 50)] },
    { userId: '2', model: 'tankModels/tank', source: 'ground' as const, path: [point(0, 0), point(21_000, 100)] },
    { userId: '2', model: 'plane', source: 'air' as const, path: [point(0, 0), point(30_000, 25)] },
    { userId: '-2', model: 'tankModels/tank', source: 'ground' as const, path: [point(8_100, 0), point(30_000, 25)] },
  ]
  const kill = {
    time: 5_000, killerId: '1', killerModel: 'tank', killerPos: null,
    victimId: '2', victimModel: 'tankModels/tank', victimPos: null, weapon: 'shell',
  }
  const scene = buildBattleScene(
    { ...empty, units: wreckAndRespawn, kills: [{ ...kill, time: 10_000 }, kill, { ...kill, time: 6_000 }] },
    { ...input, botSlots: [['-2', '2']] },
  )
  assert.deepEqual(scene.units.map((unit) => unit.destroyedAt), [10_000, 5_000, undefined, undefined])
  assert.deepEqual(scene.units[1]!.path.at(-1), [21_000, 100, 0])
})
