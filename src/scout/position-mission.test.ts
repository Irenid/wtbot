import assert from 'node:assert/strict'
import test from 'node:test'
import type { ScoutLocalMapEvidence } from './feed.js'
import { resolveScoutPositionMission, scoutEnemySpawnSide, type ScoutPositionGeometry } from './position-mission.js'

const west = { mission: 'gamedata/missions/cta/tanks/finland/finland_dom.blk', title: '[Domination] Finland', level: 'levels/avg_finland.bin' }
const east = { mission: 'gamedata/missions/cta/tanks/finland/finland_conq.blk', title: '[Conquest #1] Finland', level: west.level }
const bounds = { x0: -1000, x1: 1000, z0: -1000, z1: 1000 }
const geometry: ScoutPositionGeometry = {
  bounds: [bounds], air: null,
  ground: {
    view: bounds, grid: { zeroX: -1000, zeroZ: 1000, sizeX: 2000, sizeZ: 2000, step: 250 },
    zones: [{ letter: 'A', x: -250, z: 100, radius: 50 }, { letter: 'B', x: 250, z: 100, radius: 50 }],
    spawns: [{ kind: 'tank', team: 'A', x: -700, z: 0 }, { kind: 'tank', team: 'B', x: 700, z: 0 }],
  },
}
const conquest: ScoutPositionGeometry = { ...geometry, ground: { ...geometry.ground, zones: [{ letter: 'A', x: 0, z: 0, radius: 50 }] } }
const evidence: ScoutLocalMapEvidence = {
  capturedAt: 1000, generation: 1,
  // The client can report the air viewport, even for a match with ground objectives.
  bounds: { x0: -32000, x1: 32000, z0: -32000, z1: 32000 },
  grid: { zeroX: -30000, zeroZ: 30000, sizeX: 60000, sizeZ: 60000, stepX: 6000, stepZ: 6000 },
  zones: [{ label: 'A', x: -249.99, z: 100.01 }, { label: 'B', x: 250.03, z: 100.03 }],
  spawns: [{ kind: 'tank', side: 'friendly', x: -701, z: 1 }, { kind: 'tank', side: 'enemy', x: 702, z: 3 }],
}
const mapFor = (entry: typeof west): ScoutPositionGeometry => entry.mission === west.mission ? geometry : conquest

test('the local capture layout disambiguates the mission and identifies the enemy physical side', () => {
  assert.deepEqual(resolveScoutPositionMission([], [east, west], evidence, mapFor), {
    mission: west, enemySide: 'B', source: 'local',
  })
  assert.deepEqual(resolveScoutPositionMission([], [east, west], { ...evidence, spawns: [] }, mapFor), {
    mission: west, enemySide: null, source: 'local',
  })
  assert.equal(resolveScoutPositionMission([], [east, west], evidence, () => geometry), null)
})

test('an exact scoreboard title keeps its mission when the local layout differs', () => {
  assert.deepEqual(resolveScoutPositionMission(['[Conquest #1] Finland'], [east, west], evidence, mapFor), {
    mission: east, enemySide: null, source: 'scoreboard',
  })
  assert.deepEqual(resolveScoutPositionMission(['[Domination] Finland'], [east, west], evidence, mapFor), {
    mission: west, enemySide: 'B', source: 'scoreboard',
  })
})

test('unstable or ambiguous side markers do not select a perspective', () => {
  const votes: ScoutLocalMapEvidence['spawns'] = [{ kind: 'tank', side: 'friendly', x: 0, z: 0 }]
  assert.equal(scoutEnemySpawnSide({ ...evidence, spawns: votes }, geometry), null)
  assert.equal(scoutEnemySpawnSide({ ...evidence, spawns: [...evidence.spawns, { kind: 'tank', side: 'friendly', x: 699, z: 0 }] }, geometry), null)
})
