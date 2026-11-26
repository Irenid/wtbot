import assert from 'node:assert/strict'
import test from 'node:test'
import type { VehicleClass } from '../wrpl/vehicles.js'
import { dictionaryFlags, IN_VEHICLE_WITHOUT_ICON } from './flag-evidence.js'
import {
  ASSIST_NO_KILL_LIKELIHOOD,
  KILL_MOMENTS,
  KNOWN_TEAM_MODEL_VERSION,
  NEW_VEHICLES_KEPT,
  NEW_VEHICLE_FEATURES,
  NEW_VEHICLE_WEIGHTS,
  OPPONENT_AIR_MEAN,
  PRIOR_CAP_BLEND_THRESHOLD,
  ROSTER_FEATURES,
  SESSION_GAP_SEC,
  STAGE_SWITCH_DELAY_SEC,
  TEAM_COMP5_COUNT,
  TEAM_COMP5_LIST,
  TEAM_POTENTIAL_5_FEATURES,
  TEAM_POTENTIAL_5_MODEL,
  TEAM_POTENTIAL_MODEL,
  TEAM_STATE_MAX,
  VEHICLE_FEATURES,
  applyTeamFactorGraph,
  applyTeamFactorGraph5,
  blendPriorCapSpawns,
  capClassShares,
  exactTeamDist5,
  killLikelihood,
  newVehicleChances,
  newVehicleFeatures,
  opponentAir,
  playerBackground,
  predictKnownTeam,
  predictScout,
  previousCapUsage,
  rosterCandidates,
  rosterChance,
  setupFromPlayers,
  setupFromPlayers5,
  stageAt,
  teamCountDist,
  teamTargetDist,
  teamTargetDist5,
  vehicleChances,
  vehicleChoiceFeatures,
  weighOpponentAir,
  type KillTable,
  type ScoutBattle,
  type ScoutPlayerPrediction,
  type ScoutStage,
  type TeamPotential5Context,
  type TeamPotential5Model,
  type TeamPotentialContext,
} from './model.js'
import { evalSetMlpScores, type SetMlpWeights } from './neural-weights.js'

const DAY = 86_400
const STAGE_START = 1_791_244_800 // 2026-10-06 00:00 UTC
const stages: ScoutStage[] = [
  { startsAt: STAGE_START - 7 * DAY, endsAt: STAGE_START, maxBr: 9 },
  { startsAt: STAGE_START, endsAt: STAGE_START + 7 * DAY, maxBr: 8 },
]
const classes: Record<string, VehicleClass> = { plane: 'F', heli: 'H', mbt: 'T', light: 'L', spaa: 'AA', mbt2: 'T' }
const classOf = (id: string): VehicleClass => classes[id] ?? '?'

/** A battle of eight players p1…p8 (or `ids`), each spawning `vehicles[i]` from a lineup of all six test vehicles. */
function battle(id: string, startTime: number, vehicles: readonly string[], ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8']): ScoutBattle {
  return {
    sessionId: id,
    startTime,
    endTime: startTime + 300,
    availableAt: startTime + 330,
    players: ids.map((userId, index) => ({
      userId,
      nick: `nick-${userId}`,
      vehicle: vehicles[index % vehicles.length]!,
      lineup: ['plane', 'mbt', 'spaa', 'light', 'heli', 'mbt2'],
    })),
  }
}

test('the cap switches at 14:00 UTC of the stage\'s first day: its night window plays the previous cap', () => {
  assert.equal(stageAt(stages, STAGE_START + 3 * 3600)?.maxBr, 9)
  assert.equal(stageAt(stages, STAGE_START + STAGE_SWITCH_DELAY_SEC)?.maxBr, 8)
  assert.equal(stageAt(stages, STAGE_START + 15 * 3600)?.maxBr, 8)
})

test('a player repeating one vehicle gets it as the most likely; probabilities sum to one', () => {
  const history = Array.from({ length: 5 }, (_, i) => ({ endTime: 1000 + i * 400, vehicle: 'mbt', lineup: ['mbt', 'spaa'] }))
  const features = vehicleChoiceFeatures(history, 3000)
  assert.ok(features)
  const { vehicles, unseen } = vehicleChances(features)
  assert.equal(vehicles[0]!.vehicleId, 'mbt')
  assert.ok(vehicles[0]!.chance > 0.8)
  assert.ok(Math.abs(vehicles.reduce((sum, v) => sum + v.chance, unseen) - 1) < 1e-9)
  assert.equal(vehicleChoiceFeatures([], 3000), null)
})

test('a break lowers the weight of the last spawn', () => {
  const history = [
    ...Array.from({ length: 4 }, (_, i) => ({ endTime: 1000 + i * 400, vehicle: 'spaa', lineup: ['mbt', 'spaa'] })),
    { endTime: 3000, vehicle: 'mbt', lineup: ['mbt', 'spaa'] },
  ]
  const soon = vehicleChances(vehicleChoiceFeatures(history, 3000 + 60)!)
  const later = vehicleChances(vehicleChoiceFeatures(history, 3000 + SESSION_GAP_SEC + 3600)!)
  const chance = (result: typeof soon, id: string) => result.vehicles.find((v) => v.vehicleId === id)!.chance
  assert.ok(chance(soon, 'mbt') > chance(later, 'mbt'))
})

test('mid-session the last battle\'s players and spawns lead; the setup counts their classes', () => {
  const t0 = STAGE_START + 15 * 3600
  const spawns = ['plane', 'plane', 'plane', 'mbt', 'mbt', 'mbt', 'mbt', 'spaa']
  const battles = [battle('a', t0, spawns), battle('b', t0 + 360, spawns), battle('c', t0 + 720, spawns)]
  const now = t0 + 720 + 300 + 60
  const prediction = predictScout({ battles, now, stages, classOf })
  assert.equal(prediction.maxBr, 8)
  assert.equal(prediction.battlesAtCap, 3)
  const group = prediction.primary!
  assert.equal(group.regime, 'session')
  assert.equal(group.anchor.sessionId, 'c')
  assert.equal(group.players.length, 8)
  for (const player of group.players) assert.ok(player.playChance > 0.9, `${player.userId} ${player.playChance}`)
  assert.equal(group.players.find((p) => p.userId === 'p1')!.vehicles[0]!.vehicleId, 'plane')
  assert.deepEqual(group.setup.compositions[0]!.counts, { F: 3, H: 0, T: 4, L: 0, AA: 1 })
  assert.ok(group.setup.airChance > 0.9)
  assert.ok(Math.abs(group.setup.expected.F - 3) < 0.6)
})

test('a battle not stored yet at query time is not used', () => {
  const t0 = STAGE_START + 15 * 3600
  const first = battle('a', t0, ['mbt'])
  const second = { ...battle('b', t0 + 400, ['plane']), availableAt: t0 + 400 + 300 + 500 }
  const prediction = predictScout({ battles: [first, second], now: t0 + 400 + 300 + 30, stages, classOf })
  assert.equal(prediction.primary!.anchor.sessionId, 'a')
})

test('two groups at once: the latest leads, the other is listed, and a hint picks it', () => {
  const t0 = STAGE_START + 15 * 3600
  const groupA = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8']
  const groupB = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8']
  const battles = [
    battle('a-1', t0, ['mbt'], groupA),
    battle('b-1', t0 + 60, ['plane'], groupB),
    battle('a-2', t0 + 400, ['mbt'], groupA),
    battle('b-2', t0 + 460, ['plane'], groupB),
  ]
  const now = t0 + 460 + 300 + 60
  const plain = predictScout({ battles, now, stages, classOf })
  assert.equal(plain.primary!.anchor.sessionId, 'b-2')
  assert.equal(plain.otherGroups.length, 1)
  assert.deepEqual(plain.otherGroups[0]!.nicks, groupA.map((id) => `nick-${id}`))
  const hinted = predictScout({ battles, now, stages, classOf, hintUserId: 'a3' })
  assert.equal(hinted.primary!.anchor.sessionId, 'a-2')
  assert.deepEqual(new Set(hinted.primary!.players.slice(0, 8).map((p) => p.userId)), new Set(groupA))
  assert.equal(hinted.otherGroups[0]!.nicks[0], 'nick-b1')
  assert.equal(predictScout({ battles, now, stages, classOf, hintUserId: 'nobody' }).hintUnknown, true)
})

test('after a break the regime says so; no battles gives no prediction', () => {
  const t0 = STAGE_START + 15 * 3600
  const prediction = predictScout({ battles: [battle('a', t0, ['mbt'])], now: t0 + 6 * 3600, stages, classOf })
  assert.equal(prediction.primary!.regime, 'break')
  const none = predictScout({ battles: [], now: t0, stages, classOf })
  assert.equal(none.primary, null)
  assert.equal(none.lastBattleEnd, null)
})

test('the setup convolution is exact for independent players', () => {
  const half = { F: 0.5, H: 0, T: 0.5, L: 0, AA: 0 }
  const setup = setupFromPlayers([{ classChances: half }, { classChances: half }], 3)
  assert.equal(setup.compositions.length, 3)
  assert.deepEqual(setup.compositions[0]!.counts, { F: 1, H: 0, T: 1, L: 0, AA: 0 })
  assert.ok(Math.abs(setup.compositions[0]!.chance - 0.5) < 1e-12)
  assert.ok(Math.abs(setup.airChance - 0.75) < 1e-12)
  assert.ok(Math.abs(setup.expected.F - 1) < 1e-12)
})

const nations: Record<string, string> = { plane: 'ussr', heli: 'ussr', mbt: 'ussr', light: 'germany', spaa: 'china', mbt2: 'germany' }
const info = (id: string) => ({ nation: nations[id] ?? '?', cls: classOf(id) })
const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0)

test('a new vehicle is guessed from the cap\'s spawns, the player\'s nations and classes, what they were seen with and StatShark', () => {
  const capSpawns = new Map([['mbt', 50], ['mbt2', 40], ['spaa', 30], ['plane', 5]])
  // Nobody known: the most spawned leads; every chance and the "other" option sum to one.
  const plain = newVehicleChances(newVehicleFeatures(capSpawns, null, new Set(), info))
  assert.equal(plain.vehicles[0]!.vehicleId, 'mbt')
  assert.ok(Math.abs(sum(plain.vehicles.map((v) => v.chance)) + plain.other - 1) < 1e-9)
  // A German tanker (two battles in mbt2 at another cap) leans to mbt2; a vehicle of theirs at this cap is left out.
  const german = playerBackground([{ vehicle: 'mbt2', lineup: ['mbt2'] }, { vehicle: 'light', lineup: ['light', 'mbt2'] }], info)
  const guess = newVehicleChances(newVehicleFeatures(capSpawns, german, new Set(['light']), info))
  assert.equal(guess.vehicles[0]!.vehicleId, 'mbt2')
  assert.ok(!guess.vehicles.some((v) => v.vehicleId === 'light'))
  // StatShark: hundreds of battles in the SPAA, none in the tanks, outweigh the cap's popularity.
  const shark = playerBackground([], info, new Map([['spaa', 400]]))
  assert.equal(newVehicleChances(newVehicleFeatures(capSpawns, shark, new Set(), info)).vehicles[0]!.vehicleId, 'spaa')
  // A stale snapshot keeps its battle counts, but a vehicle missing from it no longer counts as never played.
  const column = (name: string) => NEW_VEHICLE_FEATURES.indexOf(name as (typeof NEW_VEHICLE_FEATURES)[number])
  const fresh = newVehicleFeatures(capSpawns, shark, new Set(), info)
  const stale = newVehicleFeatures(capSpawns, playerBackground([], info, new Map([['spaa', 400]]), false), new Set(), info)
  const mbt = fresh.vehicles.indexOf('mbt')
  const spaa = fresh.vehicles.indexOf('spaa')
  assert.equal(fresh.rows[mbt]![column('notPlayed')], 1)
  assert.equal(stale.rows[mbt]![column('notPlayed')], 0)
  assert.equal(stale.rows[spaa]![column('logBattles')], Math.log1p(400))
})

test('a player without battles at this BR gets the cap\'s vehicles; the flags pick the one their flag shows', () => {
  const now = STAGE_START + 2 * DAY
  // p1 played mbt at this cap; p2 never did. The cap's spawns lean to mbt, then spaa (China).
  const battles = [battle('b1', now - 3600, ['mbt'], ['p1'])]
  const capSpawns = new Map([['mbt', 60], ['spaa', 40], ['mbt2', 10]])
  const players = [{ userId: 'p1', nick: 'one' }, { userId: 'p2', nick: 'two' }]
  const base = { players, unknownPlayers: 0, battles, now, stages, classOf, capSpawns, nationOf: (id: string) => nations[id] ?? '?' }
  const blind = predictKnownTeam(base)
  const cold = blind.players.find((p) => p.userId === 'p2')!
  assert.equal(cold.battlesAtCap, 0)
  assert.equal(cold.newVehicles[0]!.vehicleId, 'mbt')
  assert.ok(Math.abs(cold.unseenChance - 1) < 1e-9)
  // The line shows the USSR (p1's mbt) and China: China's flag can only be p2's SPAA.
  const dict = Object.fromEntries(Object.keys(nations).map((id) => [id, { name: id, cls: classOf(id), country: nations[id]! }]))
  const flagged = predictKnownTeam({
    ...base,
    flags: {
      flags: [[{ icon: 'ussr', likelihood: 1 }], [{ icon: 'china', likelihood: 1 }]],
      seats: [{ place: 0, inVehicle: IN_VEHICLE_WITHOUT_ICON }, { place: 1, inVehicle: IN_VEHICLE_WITHOUT_ICON }],
      flagsOf: dictionaryFlags(dict),
    },
  })
  const named = flagged.players.find((p) => p.userId === 'p2')!
  assert.equal(named.newVehicles[0]!.vehicleId, 'spaa')
  assert.ok(named.newVehicles[0]!.chance > 0.8, `spaa ${named.newVehicles[0]!.chance}`)
})

test('personal first-spawn history can lift a less popular candidate at a new BR', () => {
  const sameNation = (id: string) => ({ nation: 'ussr', cls: classOf(id) })
  const background = playerBackground([
    { vehicle: 'mbt', lineup: ['mbt'] },
    ...Array.from({ length: 10 }, () => ({ vehicle: 'mbt2', lineup: ['mbt', 'mbt2', 'mbt2'] })),
    { vehicle: 'plane', lineup: ['plane'] },
  ], sameNation)
  assert.equal(background.vehicleLineups.get('mbt2'), 10)
  const features = newVehicleFeatures(new Map([['mbt', 60], ['mbt2', 50]]), background, new Set(), sameNation)
  const previousWeights = NEW_VEHICLE_WEIGHTS.slice(0, NEW_VEHICLE_FEATURES.indexOf('logReplaySpawns'))
  assert.equal(newVehicleChances(features, previousWeights).vehicles[0]!.vehicleId, 'mbt')
  const prediction = newVehicleChances(features)
  assert.deepEqual(prediction.vehicles.map(({ vehicleId }) => vehicleId), ['mbt2', 'mbt'])
  assert.ok(Math.abs(sum(prediction.vehicles.map(({ chance }) => chance)) + prediction.other - 1) < 1e-9)
})

test('a first-spawn guess uses the player\'s older same-BR lineup among vehicles seen at the current cap', () => {
  const capSpawns = new Map([['mbt', 70], ['spaa', 40]])
  const previous = previousCapUsage(
    Array.from({ length: 8 }, () => ({ vehicle: 'spaa', lineup: ['spaa', 'spaa', 'heli'] })),
    classOf,
  )
  assert.equal(previous.lineups.get('spaa'), 8)
  const base = {
    players: [{ userId: 'p1', nick: 'one' }], unknownPlayers: 0, battles: [],
    now: STAGE_START + 2 * DAY, stages, classOf, capSpawns, nationOf: (id: string) => nations[id] ?? '?',
  }
  assert.equal(predictKnownTeam(base).players[0]!.newVehicles[0]!.vehicleId, 'mbt')
  const prediction = predictKnownTeam({ ...base, previousCap: new Map([['p1', previous]]) })
  assert.equal(prediction.players[0]!.newVehicles[0]!.vehicleId, 'spaa')
  assert.ok(!prediction.players[0]!.newVehicles.some(({ vehicleId }) => vehicleId === 'heli'))
})

test('the rolling aviation correction calibrates the team forecast and leaves individual chances intact', () => {
  const base = {
    players: [], unknownPlayers: 8, battles: [],
    now: STAGE_START + 2 * DAY, stages, classOf,
    weights: { capAir: { noFlags: [0, 1], flags: [0, 0], flagsAllIn: [0, 0] } as const },
  }
  const initial = predictKnownTeam(base)
  assert.deepEqual(predictKnownTeam({ ...base, capAir: { teams: 0, withAir: 0 } }), initial)
  const low = predictKnownTeam({ ...base, capAir: { teams: 128, withAir: 64 } })
  const high = predictKnownTeam({ ...base, capAir: { teams: 128, withAir: 117 } })
  assert.ok(low.setup.airChance < initial.setup.airChance && high.setup.airChance > initial.setup.airChance)
  assert.deepEqual(high.players, initial.players)
  assert.deepEqual(high.setup.compositions, initial.setup.compositions)
})

test('an opponent that flies moves chances to anti-aircraft; its habit is the mean of its latest battles', () => {
  const player: ScoutPlayerPrediction = {
    userId: 'p1', nick: 'one', playChance: 1, battlesAtCap: 5,
    vehicles: [{ vehicleId: 'mbt', chance: 0.6 }, { vehicleId: 'spaa', chance: 0.3 }],
    unseenChance: 0.1, newVehicles: [], lineup: [],
  }
  weighOpponentAir(player, 4 - OPPONENT_AIR_MEAN, { AA: 0.4, T: -0.1 }, classOf)
  const chance = (id: string) => player.vehicles.find((v) => v.vehicleId === id)!.chance
  assert.ok(chance('spaa') > 0.3 && chance('mbt') < 0.6)
  assert.ok(Math.abs(sum(player.vehicles.map((v) => v.chance)) + player.unseenChance - 1) < 1e-9)
  assert.equal(opponentAir([{ endTime: 1, air: 2 }, { endTime: 2, air: 4 }]), null)
  const teams = Array.from({ length: 25 }, (_, i) => ({ endTime: i, air: i < 5 ? 9 : 2 }))
  assert.equal(opponentAir(teams), 2) // the latest 20 only
})

test('a flag can recover a new vehicle outside the prior shortlist', () => {
  const tanks = Array.from({ length: NEW_VEHICLES_KEPT }, (_, i) => `tank-${i}`)
  const base = {
    players: [{ userId: 'p1', nick: 'one' }], unknownPlayers: 0, battles: [],
    now: STAGE_START + 2 * DAY, stages,
    classOf: (id: string): VehicleClass => id === 'spaa' ? 'AA' : 'T',
    capSpawns: new Map([...tanks.map((id): [string, number] => [id, 50]), ['spaa', 1]]),
    nationOf: (id: string) => id === 'spaa' ? 'china' : 'ussr',
    weights: { newVehicle: [1, 0, 0, 0, 0, 0, -12] },
  }
  assert.ok(!predictKnownTeam(base).players[0]!.newVehicles.some((v) => v.vehicleId === 'spaa'))
  const prediction = predictKnownTeam({
    ...base,
    flags: {
      flags: [[{ icon: 'china', likelihood: 1 }]],
      seats: [{ place: 0, inVehicle: IN_VEHICLE_WITHOUT_ICON }],
      flagsOf: (id) => {
        const icon = base.nationOf(id)
        return { operator: icon, tree: [{ icon, share: 1 }] }
      },
    },
  })
  const player = prediction.players[0]!
  assert.equal(player.newVehicles[0]!.vehicleId, 'spaa')
  assert.ok(player.newVehicles[0]!.chance > 0.9)
  assert.ok(player.newVehicles.length <= NEW_VEHICLES_KEPT)
  assert.ok(Math.abs(sum(player.vehicles.map((v) => v.chance)) + player.unseenChance - 1) < 1e-9)
  assert.ok(prediction.setup.expected.AA > 0.9)
})

test('setup keeps the classes of candidates beyond the report shortlist', () => {
  const planes = Array.from({ length: NEW_VEHICLES_KEPT + 20 }, (_, i) => `plane-${i}`)
  const prediction = predictKnownTeam({
    players: [{ userId: 'p1', nick: 'one' }], unknownPlayers: 0, battles: [],
    now: STAGE_START + 2 * DAY, stages,
    classOf: () => 'F', nationOf: () => 'ussr',
    capSpawns: new Map(planes.map((id) => [id, 1])),
    weights: { newVehicle: [1, 0, 0, 0, 0, 0, -12] },
  })
  assert.equal(prediction.players[0]!.newVehicles.length, NEW_VEHICLES_KEPT)
  assert.ok(prediction.setup.expected.F > 0.99)
  assert.equal(prediction.players[0]!.classChances.F, prediction.setup.expected.F)
  assert.ok(Math.abs(sum(Object.values(prediction.setup.expected)) - 1) < 1e-9)
})

test('the last battle together is the latest a group of them played, not an older one with more of them', () => {
  const now = STAGE_START + 2 * DAY
  const players = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map((userId) => ({ userId, nick: userId }))
  const base = { players, unknownPlayers: 0, now, stages, classOf }
  // Six of them two days ago, four of them an hour ago: the hour-old group.
  const older = battle('six', now - 2 * DAY, ['mbt'], ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'])
  const group = battle('four', now - 3600, ['plane'], ['p1', 'p2', 'p3', 'p4'])
  const known = predictKnownTeam({ ...base, battles: [older, group] })
  assert.deepEqual(known.lastTogether, { endTime: group.endTime, players: 4 })
  assert.equal(known.lastHadAir, true)
  // No battle of four: the one with the most of them, as before.
  const pairs = predictKnownTeam({ ...base, battles: [battle('three', now - DAY, ['mbt'], ['p1', 'p2', 'p3']), battle('two', now - 3600, ['mbt'], ['p1', 'p2'])] })
  assert.equal(pairs.lastTogether?.players, 3)
})

// Kill patterns (none, air, ground, both) at every moment: anti-air shows air kills, tanks ground kills.
const killTable: KillTable = {
  F: KILL_MOMENTS.map(() => [0.6, 0.13, 0.25, 0.02]),
  H: KILL_MOMENTS.map(() => [0.62, 0.11, 0.25, 0.02]),
  T: KILL_MOMENTS.map(() => [0.69, 0.01, 0.29, 0.01]),
  L: KILL_MOMENTS.map(() => [0.72, 0.07, 0.19, 0.02]),
  AA: KILL_MOMENTS.map(() => [0.5, 0.45, 0.03, 0.02]),
}

test('kill columns: an air kill points to anti-air, a capture rules out aircraft, no kill without the timer says nothing', () => {
  const air = killLikelihood({ air: 1, ground: 0, captures: null }, 180, killTable)
  assert.equal(air.AA, 0.45)
  assert.equal(air.T, 0.01)
  assert.deepEqual(killLikelihood({ air: 0, ground: 0, captures: null }, null, killTable), { F: 1, H: 1, T: 1, L: 1, AA: 1 })
  assert.equal(killLikelihood({ air: 0, ground: 0, captures: null }, 180, killTable).AA, 0.5)
  // A shown kill counts without the timer too.
  assert.equal(killLikelihood({ air: 1, ground: 0, captures: null }, null, killTable).AA, 0.45)
  const captured = killLikelihood({ air: null, ground: null, captures: 1 }, null, killTable)
  assert.ok(captured.F < 0.05 && captured.T === 1)
})

test('partly read kill columns marginalise the missing cell instead of losing the evidence', () => {
  for (const moment of [180, null]) {
    const air = killLikelihood({ air: 1, ground: null, captures: null }, moment, killTable)
    assert.equal(air.AA, 0.45 + 0.02)
    assert.equal(air.T, 0.01 + 0.01)
    const ground = killLikelihood({ air: null, ground: 1, captures: null }, moment, killTable)
    assert.equal(ground.T, 0.29 + 0.01)
    assert.equal(ground.AA, 0.03 + 0.02)
  }
  // A read zero only excludes that column's kills when the moment is known.
  assert.equal(killLikelihood({ air: 0, ground: null, captures: null }, 180, killTable).AA, 0.5 + 0.03)
  assert.equal(killLikelihood({ air: null, ground: 0, captures: null }, 180, killTable).T, 0.69 + 0.01)
  for (const columns of [{ air: 0, ground: null }, { air: null, ground: 0 }, { air: null, ground: null }]) {
    assert.deepEqual(killLikelihood({ ...columns, captures: null }, null, killTable), { F: 1, H: 1, T: 1, L: 1, AA: 1 })
  }
  const captured = killLikelihood({ air: 1, ground: null, captures: 1 }, null, killTable)
  assert.ok(captured.F < 0.01)
  assert.equal(captured.T, 0.01 + 0.01)
})

test('an air kill moves a tanker who also plays anti-air to the anti-air; no columns change nothing', () => {
  const now = STAGE_START + 2 * DAY
  // p1 played the tank three times, the SPAA once.
  const battles = [
    battle('k1', now - 4000, ['spaa'], ['p1']),
    battle('k2', now - 3000, ['mbt'], ['p1']),
    battle('k3', now - 2000, ['mbt'], ['p1']),
    battle('k4', now - 1000, ['mbt'], ['p1']),
  ]
  const base = { players: [{ userId: 'p1', nick: 'one' }], unknownPlayers: 0, battles, now, stages, classOf }
  const plain = predictKnownTeam(base)
  assert.equal(plain.players[0]!.vehicles[0]!.vehicleId, 'mbt')
  assert.deepEqual(predictKnownTeam({ ...base, kills: [null], killMoment: 180, weights: { kills: killTable } }).players, plain.players)
  const shot = predictKnownTeam({ ...base, kills: [{ air: 1, ground: 0, captures: null }], killMoment: 180, weights: { kills: killTable } })
  assert.equal(shot.players[0]!.vehicles[0]!.vehicleId, 'spaa')
  const total = shot.players[0]!.vehicles.reduce((sum, v) => sum + v.chance, 0) + shot.players[0]!.unseenChance
  assert.ok(Math.abs(total - 1) < 1e-9)
})

test('a capture on a player with no battles at this BR takes aircraft out of their share of the setup', () => {
  const now = STAGE_START + 2 * DAY
  // p1 flies at this cap; p2 has no battles at it, so their whole chance is the unnamed share.
  const battles = [battle('c1', now - 2000, ['plane'], ['p1'])]
  const base = { players: [{ userId: 'p1', nick: 'one' }, { userId: 'p2', nick: 'two' }], unknownPlayers: 0, battles, now, stages, classOf }
  const plain = predictKnownTeam(base)
  const captured = predictKnownTeam({ ...base, kills: [null, { air: null, ground: null, captures: 1 }] })
  // p2's aircraft share (the team's class shares, ~0.27) goes; p1's plane stays.
  assert.ok(plain.setup.expected.F - captured.setup.expected.F > 0.2, `F ${plain.setup.expected.F} → ${captured.setup.expected.F}`)
  assert.ok(captured.setup.expected.F > 0.7, `F ${captured.setup.expected.F}`)
})

test('unrecognised rows still inform the setup through air kills and captures', () => {
  const base = {
    players: [], unknownPlayers: 1, battles: [], now: STAGE_START + 2 * DAY, stages, classOf,
    weights: { kills: killTable },
  }
  const plain = predictKnownTeam(base)
  assert.deepEqual(predictKnownTeam({ ...base, unknownKills: [null] }), plain)
  assert.deepEqual(predictKnownTeam({ ...base, unknownKills: [{ air: 0, ground: null, captures: null }] }), plain)
  const air = predictKnownTeam({ ...base, unknownKills: [{ air: 1, ground: null, captures: null }] })
  assert.ok(air.setup.expected.AA > plain.setup.expected.AA + 0.3)
  const capture = predictKnownTeam({ ...base, unknownKills: [{ air: null, ground: null, captures: 1 }] })
  assert.ok(capture.setup.expected.F < plain.setup.expected.F / 10)
  assert.equal(capture.players.length, 0)
  for (const prediction of [air, capture]) {
    assert.ok(Math.abs(sum(Object.values(prediction.setup.expected)) - 1) < 1e-9)
  }
  // Extra evidence must not add a player to the team.
  assert.deepEqual(predictKnownTeam({ ...base, unknownKills: [null, { air: 1, ground: null, captures: 1 }] }), plain)
})

test('a confirmed vehicle replaces only its player\'s prediction after reading flags', () => {
  const now = STAGE_START + 2 * DAY
  const base = {
    players: [{ userId: 'p2', nick: 'two' }, { userId: 'p1', nick: 'one' }],
    unknownPlayers: 0, now, stages, classOf,
    battles: [
      battle('before', now - 7200, ['plane', 'mbt'], ['p1', 'p2']),
      battle('last', now - 3600, ['mbt', 'plane'], ['p1', 'p2']),
    ],
    flags: {
      flags: [[{ icon: 'ussr', likelihood: 1 }]],
      seats: [{ place: 0, inVehicle: IN_VEHICLE_WITHOUT_ICON }, { place: 1, inVehicle: IN_VEHICLE_WITHOUT_ICON }],
      flagsOf: dictionaryFlags(Object.fromEntries(Object.keys(nations).map((id) => [id, { name: id, cls: classOf(id), country: nations[id]! }]))),
    },
  }
  const plain = predictKnownTeam(base)
  assert.ok(plain.flags)
  assert.deepEqual(predictKnownTeam({ ...base, observedVehicles: new Map([['p1', 'unknown'], ['absent', 'plane']]) }), plain)

  const ground = predictKnownTeam({ ...base, observedVehicles: new Map([['p1', 'spaa']]) })
  const [confirmed, other] = ground.players
  assert.equal(confirmed?.userId, 'p1')
  assert.equal(confirmed.observedVehicle, 'spaa')
  assert.deepEqual(confirmed.vehicles, [{ vehicleId: 'spaa', chance: 1 }])
  assert.deepEqual(confirmed.newVehicles, [])
  assert.equal(confirmed.unseenChance, 0)
  assert.deepEqual(other, plain.players[1])
  assert.ok(ground.setup.compositions.every(({ counts }) => counts.AA >= 1))
  assert.ok(ground.setup.rawAirChance < plain.setup.rawAirChance)
  const odds = (chance: number) => chance / (1 - chance)
  const expectedOdds = odds(plain.setup.airChance) * odds(ground.setup.rawAirChance) / odds(plain.setup.rawAirChance)
  assert.ok(Math.abs(odds(ground.setup.airChance) - expectedOdds) < 1e-9)

  const air = predictKnownTeam({ ...base, observedVehicles: new Map([['p1', 'heli']]) })
  assert.equal(air.players[0]?.observedVehicle, 'heli')
  assert.equal(air.setup.airChance, 1)
  assert.equal(air.setup.rawAirChance, 1)
  assert.ok(air.setup.compositions.every(({ counts }) => counts.H >= 1))
})

test('smooth time decay, streak stickiness and previous battle outcome shape warm vehicle chances', () => {
  const ctx = { classOf, nationOf: (id: string) => nations[id] ?? '?' }
  const chance = (res: ReturnType<typeof vehicleChances>, id: string) => res.vehicles.find((v) => v.vehicleId === id)!.chance

  // Longer consecutive streak in the last vehicle raises its repeat probability.
  const shortStreak = [
    { endTime: 1000, vehicle: 'spaa', lineup: ['mbt', 'spaa'] },
    { endTime: 1400, vehicle: 'spaa', lineup: ['mbt', 'spaa'] },
    { endTime: 1800, vehicle: 'mbt', lineup: ['mbt', 'spaa'] },
  ]
  const longStreak = [
    { endTime: 1000, vehicle: 'mbt', lineup: ['mbt', 'spaa'] },
    { endTime: 1400, vehicle: 'mbt', lineup: ['mbt', 'spaa'] },
    { endTime: 1800, vehicle: 'mbt', lineup: ['mbt', 'spaa'] },
  ]
  const shortRes = vehicleChances(vehicleChoiceFeatures(shortStreak, 1900, ctx)!)
  const longRes = vehicleChances(vehicleChoiceFeatures(longStreak, 1900, ctx)!)
  assert.ok(chance(longRes, 'mbt') > chance(shortRes, 'mbt'))

  // Smooth gap decay lowers repeat probability as time since the last battle grows, even within one session.
  const after1Min = vehicleChances(vehicleChoiceFeatures(longStreak, 1800 + 60, ctx)!)
  const after25Min = vehicleChances(vehicleChoiceFeatures(longStreak, 1800 + 1500, ctx)!)
  assert.ok(chance(after1Min, 'mbt') > chance(after25Min, 'mbt'))

  // Losing and dying with no kills lowers repeat chance and lifts switching / unseen probability.
  const wonHistory = [
    { endTime: 1000, vehicle: 'spaa', lineup: ['mbt', 'spaa'], won: true, diedNoKills: false },
    { endTime: 1400, vehicle: 'mbt', lineup: ['mbt', 'spaa'], won: true, diedNoKills: false },
  ]
  const lostHistory = [
    { endTime: 1000, vehicle: 'spaa', lineup: ['mbt', 'spaa'], won: true, diedNoKills: false },
    { endTime: 1400, vehicle: 'mbt', lineup: ['mbt', 'spaa'], won: false, diedNoKills: true },
  ]
  const wonRes = vehicleChances(vehicleChoiceFeatures(wonHistory, 1500, ctx)!)
  const lostRes = vehicleChances(vehicleChoiceFeatures(lostHistory, 1500, ctx)!)
  assert.ok(chance(wonRes, 'mbt') > chance(lostRes, 'mbt'))
  assert.ok(lostRes.unseen > wonRes.unseen)

  // Minimal history (as passed by src/platoons/strength.ts) remains valid without optional fields or context.
  const minimal = vehicleChances(vehicleChoiceFeatures([{ endTime: 1000, vehicle: 'mbt', lineup: ['mbt'] }], 1200)!)
  assert.equal(minimal.vehicles[0]!.vehicleId, 'mbt')
  assert.ok(Math.abs(sum(minimal.vehicles.map((v) => v.chance)) + minimal.unseen - 1) < 1e-9)
})

test('opponent air and recent rematch interactions lift SPAA in the player\'s lineup', () => {
  const now = STAGE_START + 2 * DAY
  const history = [
    battle('b1', now - 1200, ['spaa'], ['p1']),
    battle('b2', now - 600, ['mbt'], ['p1']),
  ]
  const base = {
    players: [{ userId: 'p1', nick: 'one' }], unknownPlayers: 0, battles: history,
    now, stages, classOf, nationOf: (id: string) => nations[id] ?? '?',
  }
  const spaaChance = (res: ReturnType<typeof predictKnownTeam>) =>
    res.players[0]!.vehicles.find((v) => v.vehicleId === 'spaa')!.chance
  const lowAir = predictKnownTeam({ ...base, opponentAir: 0 })
  const highAir = predictKnownTeam({ ...base, opponentAir: 4 })
  assert.ok(spaaChance(highAir) > spaaChance(lowAir), `spaa ${spaaChance(lowAir)} → ${spaaChance(highAir)}`)

  const lowRematch = predictKnownTeam({ ...base, rematch: { oppAir: 0, won: true } })
  const highRematch = predictKnownTeam({ ...base, rematch: { oppAir: 4, won: false } })
  assert.ok(spaaChance(highRematch) > spaaChance(lowRematch), `rematch spaa ${spaaChance(lowRematch)} → ${spaaChance(highRematch)}`)
})

test('BR-aware cold-start features, recency delta, StatShark RB counts and capClassShares sharpen new-vehicle guesses', () => {
  const now = STAGE_START + 2 * DAY
  const capSpawns = new Map([['mbt', 50], ['mbt2', 50]])
  const brs: Record<string, number> = { mbt: 8.0, mbt2: 8.0, plane: 8.0, light: 3.0 }
  const brOf = (id: string) => brs[id] ?? null

  // Eligible-BR nation: USSR played at 8.0 (plane), Germany only at 3.0 (light) -> USSR mbt beats Germany mbt2.
  const brBg = playerBackground([
    { vehicle: 'plane', lineup: ['plane'], startTime: now - 2 * DAY },
    { vehicle: 'light', lineup: ['light'], startTime: now - 2 * DAY },
  ], info, null, false, { now, targetCap: 8 })
  const brGuess = newVehicleChances(newVehicleFeatures(capSpawns, brBg, new Set(), info, undefined, { maxBr: 8, brOf }))
  assert.equal(brGuess.vehicles[0]!.vehicleId, 'mbt')

  // Recency delta: equal total spawns, but mbt2 was played yesterday while mbt was played 90 days ago.
  const sameNationInfo = (id: string) => ({ nation: 'ussr', cls: classOf(id) })
  const recBg = playerBackground([
    { vehicle: 'mbt', lineup: ['mbt'], startTime: now - 90 * DAY },
    { vehicle: 'mbt', lineup: ['mbt'], startTime: now - 89 * DAY },
    { vehicle: 'mbt2', lineup: ['mbt2'], startTime: now - 2 * DAY },
    { vehicle: 'mbt2', lineup: ['mbt2'], startTime: now - DAY },
  ], sameNationInfo, null, false, { now })
  const recGuess = newVehicleChances(newVehicleFeatures(capSpawns, recBg, new Set(), sameNationInfo))
  assert.equal(recGuess.vehicles[0]!.vehicleId, 'mbt2')

  // StatShark RB counts break a tie in total battles.
  const rbBg = playerBackground(
    [],
    sameNationInfo,
    new Map([['mbt', 100], ['mbt2', 100]]),
    true,
    { rbBattles: new Map([['mbt', 0], ['mbt2', 100]]) },
  )
  const rbGuess = newVehicleChances(newVehicleFeatures(capSpawns, rbBg, new Set(), sameNationInfo))
  assert.equal(rbGuess.vehicles[0]!.vehicleId, 'mbt2')

  // capClassShares reflects the current cap's spawn mix instead of fixed BR 8.0 defaults.
  const heliCap = capClassShares(new Map([['heli', 400], ['mbt', 100]]), classOf)
  assert.ok(heliCap.H > 0.7)
  assert.ok(Math.abs(sum(Object.values(heliCap)) - 1) < 1e-9)
})

test('tempered joint team factor graph suppresses 5+ air and keeps setup aligned with player marginals', () => {
  const players: ScoutPlayerPrediction[] = Array.from({ length: 8 }, (_, i) => ({
    userId: `p${i}`, nick: `n${i}`, playChance: 1, battlesAtCap: 5,
    vehicles: [{ vehicleId: 'plane', chance: 0.6 }, { vehicleId: 'mbt', chance: 0.35 }],
    unseenChance: 0.05, newVehicles: [], lineup: ['plane', 'mbt'],
  }))
  const team = players.map(() => ({ classChances: { F: 0.62, H: 0, T: 0.38, L: 0, AA: 0 } }))
  const baseDist = teamCountDist(team)
  const ctx: TeamPotentialContext = {
    capAirMean: 2.0, hasLastTeam: true, lastTeamAir: 4, lastTeamAA: 1,
    lastGapSec: 600, opponentAir: 2.0, sqAir: 3.5,
  }
  const targetDist = teamTargetDist(baseDist, ctx, TEAM_POTENTIAL_MODEL.noFlags)
  const stride = TEAM_STATE_MAX + 1
  let base5Plus = 0
  let target5Plus = 0
  let targetNoAir = 0
  for (let d = 0; d <= TEAM_STATE_MAX; d += 1) {
    base5Plus += baseDist[TEAM_STATE_MAX * stride + d]!
    target5Plus += targetDist[TEAM_STATE_MAX * stride + d]!
    targetNoAir += targetDist[d]!
  }
  // Independent product puts >60% on illegal 5+ air; factor graph strongly suppresses it.
  assert.ok(base5Plus > 0.6, `base5Plus ${base5Plus}`)
  assert.ok(target5Plus < base5Plus * 0.25, `target5Plus ${target5Plus} vs base ${base5Plus}`)

  const baseTeam = team.map((member) => ({ classChances: { ...member.classChances } }))
  const ratios = applyTeamFactorGraph(players, team, baseDist, targetDist, classOf, () => ({ F: 0.2, H: 0, T: 0.8, L: 0, AA: 0 }))
  const setup = setupFromPlayers(baseTeam, 3, ratios)
  assert.ok(Math.abs(setup.rawAirChance - (1 - targetNoAir)) < 1e-9)
  for (const cls of ['F', 'H', 'T', 'L', 'AA'] as const) {
    const marginalSum = team.reduce((acc, m) => acc + m.classChances[cls], 0)
    assert.ok(Math.abs(setup.expected[cls] - marginalSum) < 1e-9, `${cls}: ${setup.expected[cls]} vs ${marginalSum}`)
  }
  for (let i = 0; i < players.length; i += 1) {
    const p = players[i]!
    assert.ok(Math.abs(sum(p.vehicles.map((v) => v.chance)) + p.unseenChance - 1) < 1e-9)
    assert.ok(Math.abs(sum(Object.values(team[i]!.classChances)) - 1) < 1e-9)
  }
  // Every player's plane chance moved down under the 4-air cap.
  assert.ok(players.every((p) => p.vehicles.find((v) => v.vehicleId === 'plane')!.chance < 0.6))
})

test('assists without kills favour ground vehicles and do not double-count once a kill is shown', () => {
  const assistOnly = killLikelihood({ air: 0, ground: 0, captures: null, assists: 1 }, null, killTable)
  assert.deepEqual(assistOnly, ASSIST_NO_KILL_LIKELIHOOD)
  assert.ok(assistOnly.T > assistOnly.AA && assistOnly.L > assistOnly.F)

  const airKillNoAssist = killLikelihood({ air: 1, ground: 0, captures: null, assists: 0 }, 180, killTable)
  const airKillWithAssist = killLikelihood({ air: 1, ground: 0, captures: null, assists: 2 }, 180, killTable)
  assert.deepEqual(airKillWithAssist, airKillNoAssist)
})

test('parallel-group roster separation hedges without a hint and locks onto the hinted group with one', () => {
  const t0 = STAGE_START + 15 * 3600
  const groupA = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8']
  const groupB = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8']
  const battles = [
    battle('a-1', t0, ['mbt'], groupA),
    battle('b-1', t0 + 60, ['plane'], groupB),
    battle('a-2', t0 + 400, ['mbt'], groupA),
    battle('b-2', t0 + 460, ['plane'], groupB),
  ]
  const now = t0 + 460 + 300 + 60

  const unpinned = rosterCandidates(battles, now, false)
  const pinned = rosterCandidates(battles, now, true)
  const prob = (res: typeof unpinned, id: string) => rosterChance(res.candidates.find((c) => c.userId === id)!, res.regime)
  // Without a hint, the other active group (groupA) receives hedged probability mass and groupB softens.
  assert.ok(prob(unpinned, 'a1') > prob(pinned, 'a1') + 0.05)
  assert.ok(prob(pinned, 'b1') > prob(unpinned, 'b1'))

  // With hintUserId pinning groupA, groupA stays locked near 1 rather than hedging toward groupB.
  const hinted = predictScout({ battles, now, stages, classOf, hintUserId: 'a3' })
  assert.equal(hinted.primary!.anchor.sessionId, 'a-2')
  for (const id of groupA) {
    const p = hinted.primary!.players.find((pl) => pl.userId === id)!
    assert.ok(p.playChance > 0.9, `${id} ${p.playChance}`)
  }
})

test('evalSetMlpScores is permutation-equivariant and falls back cleanly to linear scores on mismatch', () => {
  const rows = [
    [1.0, 0.0, 2.0],
    [0.0, 3.0, -1.0],
    [0.5, 1.5, 0.5],
  ]
  const lin = [0.4, -0.2, 0.7]
  const mlp: SetMlpWeights = {
    dim: 3,
    hidden: 2,
    w1: [0.3, -0.5, 0.2, -0.1, 0.4, 0.6],
    wMean: [0.2, 0.1, -0.3, 0.5, -0.2, 0.1],
    wMax: [-0.1, 0.3, 0.4, 0.2, 0.2, -0.4],
    b1: [0.1, -0.2],
    vPrimary: [0.8, -0.6],
    vSecondary: [-0.3, 0.9],
  }
  const scoresP = evalSetMlpScores(rows, lin, mlp, 'primary')
  const scoresS = evalSetMlpScores(rows, lin, mlp, 'secondary')
  assert.notEqual(scoresP[0], scoresS[0])

  // Permuting input options must permute output scores identically (permutation equivariance).
  const perm = [rows[2]!, rows[0]!, rows[1]!]
  const permScores = evalSetMlpScores(perm, lin, mlp, 'primary')
  assert.ok(Math.abs(permScores[0]! - scoresP[2]!) < 1e-12)
  assert.ok(Math.abs(permScores[1]! - scoresP[0]!) < 1e-12)
  assert.ok(Math.abs(permScores[2]! - scoresP[1]!) < 1e-12)

  // Truncated legacy linear weights or null MLP fall back cleanly to pure linear dot product.
  const linearOnly = evalSetMlpScores(rows, [0.4, -0.2], mlp, 'primary')
  assert.ok(Math.abs(linearOnly[0]! - 0.4) < 1e-12)
  assert.ok(Math.abs(linearOnly[1]! - (-0.6)) < 1e-12)
  const nullMlp = evalSetMlpScores(rows, lin, null, 'primary')
  assert.ok(Math.abs(nullMlp[0]! - 1.8) < 1e-12)
})

test('blendPriorCapSpawns fills sparse Day-1 capSpawns within BR cap and leaves mature caps untouched', () => {
  const brs: Record<string, number> = { mbt: 8.0, plane: 8.0, highJet: 11.7 }
  const brOf = (id: string) => brs[id] ?? null
  const prior = new Map([['mbt', 500], ['plane', 300], ['highJet', 400]])
  const sparse = new Map([['mbt', 10]])
  const blended = blendPriorCapSpawns(sparse, prior, 8.0, brOf)
  assert.ok((blended.get('plane') ?? 0) > 100)
  assert.equal(blended.has('highJet'), false) // BR 11.7 > 8.0 + 0.05 filtered out

  const mature = new Map([['mbt', PRIOR_CAP_BLEND_THRESHOLD]])
  const untouched = blendPriorCapSpawns(mature, prior, 8.0, brOf)
  assert.equal(untouched, mature)

  const afterPatch = new Map([...mature, ['highJet', 400] as const])
  assert.deepEqual(blendPriorCapSpawns(afterPatch, undefined, 8.0, brOf), mature)
  const last = [{ endTime: 1200, vehicle: 'highJet', lineup: ['highJet', 'mbt'], groundRbBr: 8.0 }]
  const features = vehicleChoiceFeatures(last, 1300, { maxBr: 8.0, brOf })
  assert.deepEqual(features?.vehicles, ['mbt'], 'a recorded spawn above the new cap is excluded from the forecast')
  const guesses = newVehicleFeatures(afterPatch, null, new Set(), id => ({ nation: 'test', cls: classOf(id) }), undefined,
    { maxBr: 8.0, brOf })
  assert.deepEqual(guesses.vehicles, ['mbt'])
})

test('v7 91-feature warm, 42-feature new-vehicle and 28-feature roster vectors expose expected signals', () => {
  assert.equal(KNOWN_TEAM_MODEL_VERSION, 7)
  assert.equal(VEHICLE_FEATURES.length, 91)
  assert.equal(NEW_VEHICLE_FEATURES.length, 42)
  assert.equal(ROSTER_FEATURES.length, 28)
  assert.equal(TEAM_COMP5_COUNT, 495)
  assert.equal(TEAM_POTENTIAL_5_FEATURES.length, 52)

  const now = STAGE_START + 2 * DAY
  const history = [
    { sessionId: 's1', endTime: now - 3_600, startTime: now - 4_000, vehicle: 'mbt', lineup: ['mbt', 'plane', 'spaa'], won: true, hotHand: true, airKill: false },
    { sessionId: 's2', endTime: now - 600, startTime: now - 1_000, vehicle: 'plane', lineup: ['mbt', 'plane', 'spaa'], won: false, hotHand: false, airKill: true },
  ]
  const vf = vehicleChoiceFeatures(history, now, {
    classOf,
    nationOf: () => 'ussr',
    maxBr: 8.0,
    brOf: (id) => (id === 'plane' ? 8.0 : 7.7),
    isPremiumOf: (id) => id === 'spaa',
    capSpawns: new Map([['mbt', 400], ['plane', 200], ['spaa', 100]]),
    sqCapSpawns: new Map([['mbt', 15], ['plane', 10], ['spaa', 5]]),
    groupSessionIds: new Set(['s2']),
    playerInAnchor: false,
    isSub: true,
    teammateAir: 3.6,
    teammateAA: 0.4,
    vacantAir: 1,
    vacantAA: 0,
    anchorLost: true,
    anchorTeamAir: 4,
    anchorSharedFrac: 7 / 8,
  })
  assert.ok(vf !== null)
  assert.equal(vf.afterBreak, false)
  assert.equal(vf.rows[0]!.length, 91)
  assert.equal(vf.unseenRow.length, 91)
  const spaaIdx = vf.vehicles.indexOf('spaa')
  const planeIdx = vf.vehicles.indexOf('plane')
  assert.equal(vf.rows[spaaIdx]![VEHICLE_FEATURES.indexOf('isPremium')], 1)
  assert.equal(vf.rows[planeIdx]![VEHICLE_FEATURES.indexOf('last1AirKill')], 1)
  assert.equal(vf.rows[planeIdx]![VEHICLE_FEATURES.indexOf('airSubVacantAir')], 1)
  assert.ok(vf.rows[planeIdx]![VEHICLE_FEATURES.indexOf('airTeammateCapCrowd')]! > 0.5)
  assert.equal(vf.rows[planeIdx]![VEHICLE_FEATURES.indexOf('airAnchorLostHighAir')], 1)

  const nf = newVehicleFeatures(
    new Map([['mbt', 400], ['plane', 200], ['spaa', 100]]),
    null,
    new Set(),
    (id) => ({ nation: 'ussr', cls: classOf(id) }),
    undefined,
    { maxBr: 8.0, sqCapSpawns: new Map([['plane', 12], ['mbt', 8]]), teammateAir: 3.5, teammateAA: 0.2, isSub: true, vacantAir: 1, vacantAA: 0, opponentAir: 3.0 },
  )
  assert.equal(nf.isCold, true)
  assert.equal(nf.rows[0]!.length, 42)
  assert.ok(nf.rows[nf.vehicles.indexOf('plane')]![NEW_VEHICLE_FEATURES.indexOf('airSubVacantAir')] === 1)

  const t0 = STAGE_START + 3 * DAY
  const rBattles = [
    { ...battle('y1', t0 - DAY, ['mbt']), won: true },
    { ...battle('cur1', t0 - 900, ['plane']), won: false },
  ]
  const rc = rosterCandidates(rBattles, t0)
  assert.equal(rc.regime, 'session')
  assert.equal(rc.candidates[0]!.features.length, 28)
  assert.equal(rc.candidates[0]!.features[ROSTER_FEATURES.indexOf('playedYesterdaySameWindow')], 1)
  assert.equal(rc.candidates[0]!.features[ROSTER_FEATURES.indexOf('inLastAnchorLost')], 1)
})

test('495-state 5-class factor graph enforces the 4-air cap, preserves marginals and propagates observedVehicles', () => {
  const players: ScoutPlayerPrediction[] = Array.from({ length: 8 }, (_, i) => ({
    userId: `p${i}`, nick: `n${i}`, playChance: 1, battlesAtCap: 5,
    vehicles: [{ vehicleId: 'plane', chance: 0.65 }, { vehicleId: 'mbt', chance: 0.30 }],
    unseenChance: 0.05, newVehicles: [], lineup: ['plane', 'mbt'],
  }))
  const team = players.map(() => ({ classChances: { F: 0.67, H: 0, T: 0.33, L: 0, AA: 0 } }))
  const baseDist = exactTeamDist5(team)
  assert.equal(baseDist.length, 495)
  assert.ok(Math.abs(sum([...baseDist]) - 1) < 1e-12)

  // Custom strong air5plus penalty tests exact 495-state forward-backward projection regardless of shipped weight values.
  const model: TeamPotential5Model = {
    tau0: 0.9,
    tauWon: 0,
    tauLost: -0.05,
    tauGap: 0,
    weights: TEAM_POTENTIAL_5_FEATURES.map((f) => (f === 'air5plus' ? -6 : f === 'air4' ? 1.5 : 0)),
  }
  const ctx: TeamPotential5Context = {
    capAirMean: 2.0,
    hasLastTeam: true,
    lastCounts: { F: 4, H: 0, T: 3, L: 0, AA: 1 },
    anchorWon: true,
    lossStreak2: false,
    sharedFrac: 1,
    lastGapSec: 600,
    sqAir0Rate: 0,
    sqAir4Rate: 0.8,
    sqAir: 3.6,
    opponentAir: 2.0,
    rematchOppAir: null,
    isTop20: true,
  }
  const targetDist = teamTargetDist5(baseDist, ctx, model)
  let base5Plus = 0
  let target5Plus = 0
  for (let s = 0; s < TEAM_COMP5_COUNT; s += 1) {
    const comp = TEAM_COMP5_LIST[s]!
    if (comp.f + comp.h >= 5) {
      base5Plus += baseDist[s]!
      target5Plus += targetDist[s]!
    }
  }
  assert.ok(base5Plus > 0.7)
  assert.ok(target5Plus < 0.02, `target5Plus ${target5Plus}`)

  const applied = applyTeamFactorGraph5(players, team, baseDist, targetDist, classOf, () => ({ F: 0.2, H: 0, T: 0.8, L: 0, AA: 0 }))
  const setup = setupFromPlayers5(targetDist, 3)
  assert.ok(applied !== null)
  for (const cls of ['F', 'H', 'T', 'L', 'AA'] as const) {
    const marginalSum = team.reduce((acc, m) => acc + m.classChances[cls], 0)
    assert.ok(Math.abs(setup.expected[cls] - marginalSum) < 1e-8, `${cls}: ${setup.expected[cls]} vs ${marginalSum}`)
  }
  assert.ok(players.every((p) => p.vehicles.find((v) => v.vehicleId === 'plane')!.chance < 0.55))

  // Confirming 4 aircraft via observedVehicles must re-run the 495-state factor graph and drop unconfirmed teammates' air probabilities.
  const now = STAGE_START + 2 * DAY
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8']
  const history = [
    battle('b1', now - 1_200, ['plane', 'plane', 'plane', 'plane', 'plane', 'plane', 'mbt', 'mbt'], ids),
    battle('b2', now - 600, ['plane', 'plane', 'plane', 'plane', 'mbt', 'mbt', 'plane', 'plane'], ids),
  ]
  const basePred = predictKnownTeam({
    players: ids.map((userId) => ({ userId, nick: userId })),
    unknownPlayers: 0,
    battles: history,
    now,
    stages,
    classOf,
    weights: { teamPotential5: { noFlags: model, flags: model }, teamPotential: null },
  })
  const observed = new Map([['p1', 'plane'], ['p2', 'plane'], ['p3', 'plane'], ['p4', 'plane']])
  const obsPred = predictKnownTeam({
    players: ids.map((userId) => ({ userId, nick: userId })),
    unknownPlayers: 0,
    battles: history,
    now,
    stages,
    classOf,
    observedVehicles: observed,
    weights: { teamPotential5: { noFlags: model, flags: model }, teamPotential: null },
  })
  assert.equal(obsPred.players.find((p) => p.userId === 'p1')!.vehicles[0]!.chance, 1)
  const unconfirmedBefore = basePred.players.find((p) => p.userId === 'p7')!.classChances.F
  const unconfirmedAfter = obsPred.players.find((p) => p.userId === 'p7')!.classChances.F
  assert.ok(unconfirmedBefore > 0.25, `expected p7 to have substantial prior air chance: ${unconfirmedBefore}`)
  assert.ok(unconfirmedAfter < 0.02 && unconfirmedAfter < unconfirmedBefore * 0.1, `expected unconfirmed p7 air chance to drop sharply when 4 planes are confirmed: ${unconfirmedBefore} -> ${unconfirmedAfter}`)
  assert.ok(TEAM_POTENTIAL_5_MODEL.noFlags.weights.length === 52)
})
