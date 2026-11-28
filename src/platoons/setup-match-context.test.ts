import assert from 'node:assert/strict'
import test from 'node:test'
import type { VehicleDict } from '../wrpl/vehicles.js'
import { fitSetupMatchContext, setupContextRoleMix, type SetupMatchContextModel } from './setup-match-context.js'
import { setupRoleMixKey, SETUP_ROLE_MIX_SIZE } from './setup-role-mix.js'

const DAY = 86_400
const START = 20_000 * DAY
const END = START + 10 * DAY
const MISSION_A = 'gamedata/missions/fire_arc_dom.blk'
const MISSION_B = 'gamedata/missions/middle_east_conq.blk'
const vehicles: VehicleDict = {
  air: { name: 'Aircraft', country: 'us', cls: 'F', groundRbBr: 9.3 },
  high: { name: 'Aircraft above cap', country: 'us', cls: 'F', groundRbBr: 10.3 },
  aa: { name: 'SPAA', country: 'us', cls: 'AA', groundRbBr: 9.3 },
  tank: { name: 'Tank', country: 'us', cls: 'T', groundRbBr: 9.3 },
}
const mixes = (low: number, high: number) => {
  const appearances = Array<number>(SETUP_ROLE_MIX_SIZE).fill(0)
  appearances[setupRoleMixKey(1, 1)] = low
  appearances[setupRoleMixKey(4, 1)] = high
  return appearances
}

function model(enabled: Partial<Record<keyof SetupMatchContextModel['validation'], boolean>>): SetupMatchContextModel {
  const comparison = (key: keyof SetupMatchContextModel['validation']) => ({ matches: 500, days: 4, referenceLoss: .51,
    contextLoss: .50, upper95: -.005, accepted: enabled[key] === true })
  return { cap: 9.7, matches: 2_000, trainingMatches: 1_500, sideMatches: 500, sampledAt: END, pool: mixes(.02, .04),
    appearances: mixes(80, 80), counters: [.4, 0], opponentMixes: { sample: mixes(0, 70) },
    missions: { [MISSION_A]: { weight: 100, appearances: mixes(50, 50), roles: [.08, 0, 0, 0],
      side: [.09, .17, 0, 0, 0], centre: [.625, .25, 1, .5] } },
    validation: { pool: comparison('pool'), mission: comparison('mission'), side: comparison('side'),
      opponent: comparison('opponent'), enemy: comparison('enemy') } }
}

test('preserves the population prior until applicable map and side evidence improves the fit', () => {
  const known = model({ pool: true, mission: true, side: true })
  const high = setupRoleMixKey(4, 1)
  const pool = setupContextRoleMix(known, vehicles)
  assert.equal(pool?.[high], .04)
  assert.deepEqual(setupContextRoleMix(known, vehicles, { mission: MISSION_B, side: 'A' }), pool)
  const onMap = setupContextRoleMix(known, vehicles, { mission: MISSION_A })![high]!
  assert.equal(onMap, .03)
  assert.ok(setupContextRoleMix(known, vehicles, { mission: MISSION_A, side: 'A' })![high]! > onMap)
  assert.ok(setupContextRoleMix(known, vehicles, { mission: MISSION_A, side: 'B' })![high]! < onMap)
  assert.ok(setupContextRoleMix(known, vehicles, { mission: MISSION_A, side: 'A' })!.every(value => Math.abs(value) <= .15))
  assert.equal(setupContextRoleMix(model({}), vehicles, { mission: MISSION_A, side: 'A', opponent: 'sample' }), undefined)
})

test('shrinks a verified opponent toward the pool and uses only legal observations for partial openers', () => {
  const known = model({ opponent: true, enemy: true })
  const mix = setupRoleMixKey(1, 1)
  const withOpponent = setupContextRoleMix(known, vehicles, { opponent: '-Sample-' })![mix]!
  const withSight = setupContextRoleMix(known, vehicles, { enemyVehicles: ['air'] })![mix]!
  const full = setupContextRoleMix(known, vehicles, { enemyVehicles: ['air', 'air', 'air', 'air', 'aa', 'tank', 'tank', 'tank'] })![mix]!
  assert.ok(withSight > 0 && withSight < withOpponent && withOpponent < full)
  assert.equal(setupContextRoleMix(known, vehicles, { enemyVehicles: ['high'] }), undefined)
  assert.equal(setupContextRoleMix(known, vehicles, { enemyVehicles: Array<string>(5).fill('air') }), undefined)
  assert.equal(setupContextRoleMix(known, vehicles, { opponent: 'constructor' }), undefined)
  assert.equal(setupContextRoleMix(model({ enemy: true }), vehicles, { opponent: 'sample' }), undefined)
})

const names = Array.from({ length: 32 }, (_, index) => `squad${index}`)
const roles = (air: number) => [...Array<number>(air).fill(0), 1, ...Array<number>(7 - air).fill(2)]

function outcomes(reverseHoldout: boolean, late: boolean) {
  return Array.from({ length: 10 * 220 }, (_, index) => {
    const day = Math.floor(index / 220)
    const startsAt = START + day * DAY + (index % 220) * 240
    const a = index % 4 < 2
    const firstAir = index % 2 === 0 ? 4 : 1
    const secondAir = 5 - firstAir
    const switchResult = reverseHoldout && day >= 7
    return { mission: a ? MISSION_A : MISSION_B, level: a ? 'fire_arc' : 'middle_east', side: null,
      firstRoles: roles(firstAir), secondRoles: roles(secondAir), firstMix: setupRoleMixKey(firstAir, 1),
      secondMix: setupRoleMixKey(secondAir, 1), firstClan: index % 32, secondClan: (index + 9) % 32,
      startsAt, availableAt: late ? END - 1 : startsAt + 80, won: Number((a === (firstAir > secondAir)) !== switchResult), opposition: [0, 0] }
  })
}

test('mission fitting uses chronological labels and requires held-out improvement before serving', () => {
  const fit = fitSetupMatchContext(outcomes(false, false), END, 9.7, names)
  const high = setupRoleMixKey(4, 1)
  assert.ok(fit.validation.mission.accepted)
  assert.equal(fit.validation.mission.days, 3)
  assert.ok(setupContextRoleMix(fit, vehicles, { mission: MISSION_A })![high]! > 0)
  assert.ok(setupContextRoleMix(fit, vehicles, { mission: MISSION_B })![high]! < 0)
  assert.equal(fitSetupMatchContext(outcomes(true, false), END, 9.7, names).validation.mission.accepted, false)
  const delayed = fitSetupMatchContext(outcomes(false, true), END, 9.7, names)
  assert.equal(delayed.trainingMatches, 0)
  assert.equal(setupContextRoleMix(delayed, vehicles, { mission: MISSION_A }), undefined)
})

test('cross-cap counter-picks train and validate even on a fresh BR stage and capture all five interactions', () => {
  const mkRoles = (air: number, spaa: number) => [
    ...Array<number>(air).fill(0),
    ...Array<number>(spaa).fill(1),
    ...Array<number>(8 - air - spaa).fill(2),
  ]
  const crossRows = Array.from({ length: 12 * 160 }, (_, index) => {
    const day = Math.floor(index / 160)
    const startsAt = START + day * DAY + (index % 160) * 300
    const mode = index % 4
    // Four contrasting matchups exercising 0-air->0-SPAA, 0-SPAA->4-air, and 3-SPAA->full ground.
    const [fa, fs, sa, ss] = mode === 0 ? [0, 0, 0, 2]
      : mode === 1 ? [4, 1, 1, 0]
      : mode === 2 ? [0, 0, 3, 3]
      : [1, 1, 4, 0]
    const flip = index % 8 >= 4
    const [a1, s1, a2, s2] = flip ? [sa, ss, fa, fs] : [fa, fs, sa, ss]
    // Ground beats 3 SPAA, 4 air beats 0 SPAA, 0 SPAA beats 0 air, 1 SPAA beats 4 air.
    const firstPreferred = !flip
    const won = Number((index % 5 !== 0) ? firstPreferred : !firstPreferred)
    return {
      cap: index % 2 === 0 ? 10.7 : 9.7,
      mission: null, level: null, side: null,
      firstRoles: mkRoles(a1, s1), secondRoles: mkRoles(a2, s2),
      firstMix: setupRoleMixKey(a1, s1), secondMix: setupRoleMixKey(a2, s2),
      firstClan: index % 32, secondClan: (index + 7) % 32,
      startsAt, availableAt: startsAt + 120, won, opposition: [0, 0],
    }
  })
  // Target BR 9.7 has zero same-cap matches (fresh stage), while cross-cap rows at 9.0 and 10.7 still train and validate counters.
  const fit = fitSetupMatchContext([], START + 12 * DAY, 9.7, names, crossRows)
  assert.equal(fit.matches, 0)
  assert.equal(fit.counters.length, 5)
  assert.ok(fit.validation.enemy.accepted)
  assert.ok(fit.appearances.some(count => count > 0), 'falls back to cross-cap appearances on fresh stage')
  // Full ground beats 4 air against enemy 3 SPAA; 0 SPAA beats 1 SPAA against enemy 0 air; 4 air beats 0 air against enemy 0 SPAA.
  const vsHeavySpaa = setupContextRoleMix(fit, vehicles, { enemyVehicles: ['aa', 'aa', 'aa', 'tank', 'tank', 'tank', 'tank', 'tank'] })!
  assert.ok(vsHeavySpaa[setupRoleMixKey(0, 0)]! > vsHeavySpaa[setupRoleMixKey(4, 1)]!)
  const vsNoSpaa = setupContextRoleMix(fit, vehicles, { enemyVehicles: ['air', 'tank', 'tank', 'tank', 'tank', 'tank', 'tank', 'tank'] })!
  assert.ok(vsNoSpaa[setupRoleMixKey(4, 1)]! > vsNoSpaa[setupRoleMixKey(0, 0)]!)
  const vsNoAir = setupContextRoleMix(fit, vehicles, { enemyVehicles: ['tank', 'tank', 'tank', 'tank', 'tank', 'tank', 'tank', 'tank'] })!
  assert.ok(vsNoAir[setupRoleMixKey(0, 0)]! > vsNoAir[setupRoleMixKey(0, 2)]!)
})

test('reparse-resilient validation advances split while remaining strictly causal', () => {
  // Simulate a bulk reparse on day 7 (so default 78% split at day 7 has zero causal rows), followed by 3 fresh days (days 8-10).
  const totalDays = 11
  const reparseAt = START + 7 * DAY + 3_600
  const rows = Array.from({ length: totalDays * 180 }, (_, index) => {
    const day = Math.floor(index / 180)
    const startsAt = START + day * DAY + (index % 180) * 300
    const a = index % 4 < 2
    const firstAir = index % 2 === 0 ? 4 : 1
    const secondAir = 5 - firstAir
    return {
      mission: a ? MISSION_A : MISSION_B, level: a ? 'fire_arc' : 'middle_east', side: null,
      firstRoles: roles(firstAir), secondRoles: roles(secondAir),
      firstMix: setupRoleMixKey(firstAir, 1), secondMix: setupRoleMixKey(secondAir, 1),
      firstClan: index % 32, secondClan: (index + 9) % 32,
      startsAt, availableAt: day < 7 ? reparseAt : startsAt + 80,
      won: Number(a === (firstAir > secondAir)), opposition: [0, 0],
    }
  })
  const fit = fitSetupMatchContext(rows, START + totalDays * DAY, 9.7, names)
  assert.ok(fit.trainingMatches > 0, 'recovers strictly causal training once >= 3 post-reparse days exist')
  assert.ok(fit.validation.mission.accepted)
  assert.equal(fit.validation.mission.days, 3)
})
