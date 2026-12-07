import assert from 'node:assert/strict'
import test from 'node:test'
import { botText } from '../i18n/index.js'
import type { ReplayKill, ReplayUnitPath, SpaceTime } from '../wrpl/replay-events.js'
import type { VehicleClass } from '../wrpl/vehicles.js'
import { SCOUT_GROUND_RADIUS_M } from './ground-position-grid.js'
import { scoutPositionMapSvg } from './position-map.js'
import {
  extractScoutPositionHistory,
  inferScoutReplaySide,
  predictScoutPositions,
  type ScoutPositionHistory,
  type ScoutPositionHistoryPlayer,
  type ScoutPositionHistoryTeam,
  type ScoutPositionMap,
  type ScoutPositionSample,
} from './positions.js'

const groundMap: ScoutPositionMap = {
  view: { x0: -1000, z0: -1000, x1: 1000, z1: 1000 },
  grid: { zeroX: -1000, zeroZ: 1000, step: 200, sizeX: 2000, sizeZ: 2000 },
  zones: [{ letter: 'A', x: 0, z: 0, radius: 70 }],
  spawns: [{ team: 'A', kind: 'tank', x: -800, z: 0 }, { team: 'B', kind: 'tank', x: 800, z: 0 }],
}
const airMap: ScoutPositionMap = {
  ...groundMap,
  spawns: [{ team: 'A', kind: 'airfield', x: -9000, z: 0 }, { team: 'B', kind: 'airfield', x: 9000, z: 0 }],
}
const classOf = (id: string): VehicleClass => id.startsWith('plane') ? 'F' : id === 'heli' ? 'H' : id.startsWith('tank') ? 'T' : '?'
const point = (t: number, x: number, z = 0): SpaceTime => ({ t, x, z, y: 0 })
const tank = (userId: string, ...path: SpaceTime[]): ReplayUnitPath => ({ userId, model: 'tankModels/tank', source: 'ground', path })
const plane = (userId: string, ...path: SpaceTime[]): ReplayUnitPath => ({ userId, model: 'plane', source: 'air', path })

test('samples first human units from the first spawn, resolving physical rather than replay sides', () => {
  const kill: ReplayKill = { time: 100_000, killerId: '4', killerModel: 'tank', killerPos: null, victimId: '1', victimModel: 'tankModels/tank', victimPos: null, weapon: '' }
  const history = extractScoutPositionHistory({
    units: [
      tank('1', point(1000, 800), point(60_000, 500), point(62_000, 480), point(91_000, 300), point(121_000, 80)),
      tank('1', point(112_000, 800), point(121_000, 600)),
      tank('2', point(71_000, 790), point(91_000, 500)),
      tank('4', point(2000, -800), point(58_000, -500), point(78_000, -100), point(91_000, -80), point(121_000, -80)),
      tank('5', point(0, 800), point(60_000, 500)),
      tank('-9', point(0, 800), point(60_000, 500)),
      { ...plane('4', point(0, -500), point(1000, -200)), model: 'plane_uav_recon' },
    ],
    kills: [kill],
  }, [
    { userId: '1', team: 1 }, { userId: '2', team: 1 }, { userId: '3', team: 1, vehicle: 'plane' },
    { userId: '4', team: 2 }, { userId: '5', team: 1, nick: 'coop/Bot' }, { userId: '-9', team: 1 },
  ], groundMap, airMap, 9.7, classOf)
  assert.equal(history.br, 9.7)
  assert.deepEqual(history.teams.map(team => team.side), ['B', 'A'])
  assert.deepEqual(history.teams[0]!.players, [
    { userId: '1', vehicleId: 'tank', cls: 'T', positions: [[490, 0], [300, 0], 'destroyed'] },
    { userId: '2', vehicleId: 'tank', cls: 'T', positions: ['unspawned', [500, 0], null] },
    { userId: '3', vehicleId: 'plane', cls: '?', positions: [null, null, null] },
  ])
  assert.deepEqual(history.teams[1]!.players[0]!.positions, [null, [-80, 0], [-80, 0]])
})

test('uses the replay airfield axis when no ground track votes and drops contradictory sides', () => {
  const roster = [{ userId: '1', team: 1 }, { userId: '2', team: 2 }]
  const units = [plane('1', point(0, -9000), point(60_000, -4000), point(90_000, 0, 3000), point(120_000, 4000)), plane('2', point(0, 9000))]
  const history = extractScoutPositionHistory({ units, kills: [] }, roster, groundMap, airMap, 9.7, classOf)
  assert.deepEqual(history.teams.map(team => team.side), ['A', 'B'])
  assert.deepEqual(history.teams[0]!.players[0]!.airSectors, ['approach', 'left', 'beyond'])
  const conflict = [tank('1', point(0, -800)), tank('2', point(0, -792))]
  assert.deepEqual(extractScoutPositionHistory({ units: conflict, kills: [] }, roster, groundMap, airMap, 9.7, classOf).teams, [])
})

test('context sides require independent early ground observations on both ends of the map', () => {
  const roster = ['1', '2', '3', '4'].map((userId, index) => ({ userId, team: index < 2 ? 1 : 2 }))
  const units = [tank('1', point(0, 792)), tank('2', point(11_000, 809)), tank('3', point(7_000, -794)), tank('4', point(32_000, -800))]
  assert.equal(inferScoutReplaySide(units, roster, groundMap, classOf), 'B')
  assert.equal(inferScoutReplaySide(units.slice(0, 3), roster, groundMap, classOf), null)
  assert.equal(inferScoutReplaySide([...units.slice(0, 3), tank('4', point(60_000, -800))], roster, groundMap, classOf), null)
  assert.equal(inferScoutReplaySide([...units.slice(0, 3), tank('4', point(32_000, 800))], roster, groundMap, classOf), null)
})

function historyPlayer(userId: string, vehicleId: string, sample: ScoutPositionSample): ScoutPositionHistoryPlayer {
  return { userId, vehicleId, cls: classOf(vehicleId), positions: [sample, sample, sample] }
}

function historical(team: ScoutPositionHistoryTeam): ScoutPositionHistory {
  return { br: 9.7, teams: [team] }
}

test('estimates joint team occupancy from complete cohorts, with two explicit side scenarios', () => {
  const aircraft = Array.from({ length: 6 }, (_, i) => historyPlayer(`${i + 10}`, 'plane', null))
  const history = Array.from({ length: 40 }, (_, i) => historical({
    side: 'A',
    clanTag: i < 8 ? 'own' : null,
    players: [
      historyPlayer('1', 'tank', i < 30 ? [-500, 100] : 'unspawned'),
      historyPlayer('2', 'tank', i < 20 ? [-450, 100] : 'destroyed'),
      ...aircraft,
    ],
  }))
  const gap = [historyPlayer('1', 'tank', [-500, 100]), historyPlayer('2', 'tank', null), ...aircraft]
  history.push(historical({ side: 'A', clanTag: 'own', players: gap }))
  history.push(historical({ side: 'B', clanTag: 'own', players: [...gap.slice(0, 1), historyPlayer('2', 'tank', 'destroyed'), ...aircraft] }))
  const input = { history, groundMap, br: 9.7, enemySide: null, players: [], classOf }
  const { alternatives } = predictScoutPositions(input)
  assert.deepEqual(alternatives.map(side => side.side), ['A', 'B'])
  const [primary, sparse] = alternatives.map(side => side.horizons[0]!)
  assert.equal(primary!.referenceTeams, 40)
  const leading = primary!.sectors[0]!
  assert.equal(leading.atLeastOne, .75)
  assert.equal(leading.atLeastTwo, .5)
  assert.ok(Math.hypot(leading.point[0] + 500, leading.point[1] - 100) <= SCOUT_GROUND_RADIUS_M)
  assert.ok(Math.hypot(leading.point[0] + 450, leading.point[1] - 100) <= SCOUT_GROUND_RADIUS_M)
  assert.equal(sparse!.referenceTeams, 1)
  assert.deepEqual(sparse!.sectors, [])

  const selected = predictScoutPositions({ ...input, enemySide: 'A', squadronTags: ['[Own]'] })
  assert.equal(selected.alternatives.length, 1)
  const result = selected.alternatives[0]!.horizons[0]!
  assert.equal(result.referenceSquadronTeams, 8)
  assert.equal(result.sectors[0]!.atLeastOne, .85)
  assert.equal(result.sectors[0]!.atLeastTwo, .7)
})

test('adjusts occupancy mildly when the first-spawn forecast covers the whole team', () => {
  const history = Array.from({ length: 40 }, (_, i) => historical({
    side: 'A', clanTag: null,
    players: Array.from({ length: 8 }, (_, j) => {
      const id = `${j + 1}`
      if (i < 20) return j < 2 ? historyPlayer(id, 'tank', 'destroyed') : historyPlayer(id, 'plane', null)
      return historyPlayer(id, 'tank', j < 2 ? [-500, 100] : 'destroyed')
    }),
  }))
  const input = { history, groundMap, br: 9.7, enemySide: 'A' as const, players: [], classOf }
  const s1 = predictScoutPositions(input).alternatives[0]!.horizons[0]!.sectors[0]!
  const s2 = predictScoutPositions({ ...input, expectedClasses: { T: 3, F: 4 } }).alternatives[0]!.horizons[0]!.sectors[0]!
  assert.deepEqual(s1, s2)
  assert.equal(s1.atLeastOne, .5)
  assert.equal(s1.atLeastTwo, .5)
  const fewer = predictScoutPositions({ ...input, expectedClasses: { T: 2, F: 6 } }).alternatives[0]!.horizons[0]!.sectors[0]!
  const more = predictScoutPositions({ ...input, expectedClasses: { T: 8 } }).alternatives[0]!.horizons[0]!.sectors[0]!
  assert.ok(fewer.atLeastOne < .5 && fewer.atLeastOne > .45)
  assert.ok(more.atLeastOne > .5 && more.atLeastOne < .55)
  assert.equal(fewer.atLeastOne, fewer.atLeastTwo)
  assert.equal(more.atLeastOne, more.atLeastTwo)
})

test('predicts a location conditional on each vehicle model and leaves air directions independent', () => {
  const history = Array.from({ length: 60 }, () => historical({
    side: 'A', clanTag: null,
    players: [
      historyPlayer('1', 'tank_left', [-500, 100]),
      historyPlayer('2', 'tank_right', [500, 100]),
      { ...historyPlayer('8', 'plane', [-4000, 0]), airSectors: ['approach', 'objectives', 'beyond'] },
    ],
  }))
  const input = { history, groundMap, airMap, br: 9.7, enemySide: 'A' as const, classOf }
  const roles = { T: .8, F: .2, L: 0, AA: 0, H: 0 }
  const scout = (left: number, right: number) => predictScoutPositions({ ...input, players: [{ userId: '7', nick: 'Driver', classChances: roles, vehicles: [{ vehicleId: 'tank_left', chance: left }], newVehicles: [{ vehicleId: 'tank_right', chance: right }] }] })
  const horizon = scout(.7, .1).alternatives[0]!.horizons[0]!
  const player = horizon.players[0]!
  assert.equal(player.groundChance, .8)
  assert.equal(player.referenceTracks, 120)
  assert.equal(player.referencePlayerTracks, 0)
  assert.deepEqual(player.points.map(option => option.vehicleId), ['tank_left', 'tank_right'])
  const [left, right] = player.points
  assert.ok(Math.hypot(left!.point[0] + 500, left!.point[1] - 100) < 25)
  assert.ok(Math.hypot(right!.point[0] - 500, right!.point[1] - 100) < 25)
  assert.ok(Math.abs(left!.chance - 77.5 / 95) < 1e-12)
  assert.deepEqual(scout(.1, .7).alternatives[0]!.horizons[0]!.players[0]!.points, [right, left])
  assert.deepEqual(horizon.air, [{ cls: 'F', referenceTracks: 60, expectedPlayers: .2, sectors: [{ sector: 'approach', chance: 1 }] }])
})

test('a ground point combines tracks across a map grid line while keeping off-map probability', () => {
  const history = Array.from({ length: 60 }, (_, i) => historical({
    side: 'A', clanTag: null,
    players: [historyPlayer('1', 'tank', [i % 2 === 0 ? -605 : -595, 100]), historyPlayer('2', 'tank', [2000, 0])],
  }))
  const forecast = predictScoutPositions({
    history, groundMap, br: 9.7, enemySide: 'A', classOf,
    players: [{ userId: '7', nick: 'Driver', classChances: { T: 1, L: 0, AA: 0, F: 0, H: 0 }, vehicles: [] }],
  })
  const middle = forecast.alternatives[0]!.horizons[1]!
  const point = middle.players[0]!.points[0]!
  assert.deepEqual(middle.sectors, [])
  assert.equal(point.vehicleId, null)
  assert.equal(point.chance, .5)
  assert.ok(Math.hypot(point.point[0] + 600, point.point[1] - 100) < 25)
  const image = scoutPositionMapSvg(forecast, groundMap, {}, botText('en').scout.positions)
  assert.match(image ?? '', /fill="#a4edff"[^>]*>1<\/text>/u)
})

test('names likely aircraft with weighted directions and only supported same-side personal history', () => {
  const approach = { ...historyPlayer('1', 'plane_runway', [-4000, 0]), airSectors: ['approach', 'approach', 'approach'] as const }
  const flank = { ...historyPlayer('2', 'plane_flank', [0, 5000]), airSectors: ['left', 'left', 'left'] as const }
  const personal = { ...historyPlayer('7', 'plane', [0, -5000]), airSectors: ['right', 'right', 'right'] as const }
  const history: ScoutPositionHistory[] = Array.from({ length: 60 }, (_, i) => ({
    br: 9.7,
    teams: [
      { side: 'A', clanTag: null, players: i < 6 ? [approach, flank, personal] : [approach, flank] },
      { side: 'B', clanTag: null, players: i < 4 ? [approach, flank, personal] : [approach, flank] },
    ],
  }))
  const scout = (airfield: number, wide: number) => predictScoutPositions({
    history, groundMap, airMap, br: 9.7, enemySide: null, classOf,
    players: [
      { userId: '7', nick: 'Pilot', classChances: { T: .2, F: .7, L: 0, AA: 0, H: .1 }, vehicles: [{ vehicleId: 'plane_runway', chance: airfield }], newVehicles: [{ vehicleId: 'plane_flank', chance: wide }] },
      { userId: '9', nick: 'Driver', classChances: { T: .7, F: .2, L: 0, AA: 0, H: .1 }, vehicles: [] },
    ],
  })
  const forecast = scout(.55, .1)
  for (const side of forecast.alternatives) {
    for (const horizon of side.horizons) {
      assert.equal(horizon.airPlayers.length, 1)
      const pilot = horizon.airPlayers[0]!
      assert.equal(pilot.nick, 'Pilot')
      assert.equal(pilot.spawnChance, .7)
      assert.equal(pilot.referencePlayerTracks, side.side === 'A' ? 6 : 0)
      assert.equal(pilot.sectors[0]!.sector, 'approach')
      assert.equal(pilot.sectors.length, 2)
    }
  }
  assert.equal(scout(.1, .55).alternatives[0]!.horizons[0]!.airPlayers[0]!.sectors[0]!.sector, 'left')
})
