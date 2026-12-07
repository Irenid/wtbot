import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { STAGE_SWITCH_DELAY_SEC } from '../clan-season.js'
import type { VehicleDict } from '../wrpl/vehicles.js'
import { attachVehicleRatingHistory, importVehicleRatingArchive } from '../wrpl/vehicle-ratings.js'
import { prepareSquadronSetups, recommendSquadronSetups, setupLoadoutGap, validSetup,
  type SetupAssignment, type SetupContext, type SetupPlayer, type SetupReplay } from './setup.js'
import { prepareSetupNeuralSeats, SETUP_NEURAL_FEATURES } from './setup-neural-features.js'
import {
  setupNeuralAdjustment, SETUP_NEURAL_HYBRID_VERSION, SETUP_NEURAL_VERSION, type SetupNeuralModel,
} from './setup-neural-model.js'
import { SETUP_ROLE_MIX_SIZE, setupRoleMixKey } from './setup-role-mix.js'

const DAY = 86_400
const START = 1_790_000_000
const NOW = START + DAY + STAGE_SWITCH_DELAY_SEC + 3_600
const stages = [
  { startsAt: START, endsAt: START + DAY, maxBr: 7 },
  { startsAt: START + DAY, endsAt: START + 2 * DAY, maxBr: 10.7 },
]
const vehicles = {
  fighter: { name: 'Fighter', country: 'a', cls: 'F', groundRbBr: 10.3 },
  jet: { name: 'Over cap', country: 'a', cls: 'F', groundRbBr: 11.0 },
  helicopter: { name: 'Helicopter', country: 'a', cls: 'H', groundRbBr: 10.7 },
  spaa: { name: 'SPAA', country: 'b', cls: 'AA', groundRbBr: 10.0 },
  light: { name: 'Scout vehicle', country: 'b', cls: 'L', groundRbBr: 8.3, scoutDrone: true },
  tank: { name: 'Ground vehicle', country: 'b', cls: 'T', groundRbBr: 7.0 },
  improvedTank: { name: 'Near-cap ground vehicle', country: 'b', cls: 'T', groundRbBr: 10.3 },
  fallbackTank: { name: 'Fallback tank', country: 'b', cls: 'T', groundRbBr: 9.0 },
  legacy: { name: 'Legacy ground vehicle', country: 'b', cls: 'T' },
  ucav_recon_micro: { name: 'UAV', country: 'b', cls: 'F', groundRbBr: 8.3 },
} satisfies VehicleDict
const replay = (id: string, index = 0, extra: Partial<SetupReplay> = {}): SetupReplay => ({
  startTime: NOW - 600 - index, endTime: NOW - index, won: true,
  kills: 1, deaths: 1, assists: 0, vehicle: id, played: [id], lineup: [id], ...extra,
})
const player = (key: number, rows: SetupReplay[] = [], extra: Partial<SetupPlayer> = {}): SetupPlayer => ({
  key, rows, accountId: String(key + 1), psr: null, required: false, ...extra,
})
const context = { stages, now: NOW, cap: 10.7, vehicles }

test('personal alternatives compare legal vehicles in the same role without changing the team', () => {
  const players = [
    player(0, [replay('improvedTank'), replay('jet', 1), replay('spaa', 2)], {
      accountVehicles: [{ vehicleId: 'fallbackTank', battles: 30 }],
    }),
    ...Array.from({ length: 7 }, (_, key) => player(key + 1, [replay('improvedTank')])),
  ]
  const input: SetupContext = { ...context, players, setup: { air: 0, spaa: 0, drone: 0, tank: 8 } }
  const [base] = recommendSquadronSetups(input).recommendations
  const [reviewed] = recommendSquadronSetups({ ...input, vehicleAlternatives: true }).recommendations
  assert.deepEqual(reviewed!.assignments.map(({ alternatives: _, ...seat }) => seat), base!.assignments)
  const alternatives = reviewed!.assignments.find(({ key }) => key === 0)?.alternatives
  assert.deepEqual(alternatives?.map(({ vehicleId }) => vehicleId), ['fallbackTank'])
  assert.ok(alternatives![0]!.scoreDifference < 0)
})

test('the entire eight is selected under the requested counts, with a distinct ground drone operator', () => {
  const setup = { air: 4, spaa: 1, drone: 1, tank: 2 }
  const players = [
    player(0, [replay('tank'), replay('fighter', 1)]), player(1, [replay('fighter')]),
    player(2, [replay('helicopter')]), player(3, [replay('fighter')]), player(4, [replay('spaa')]),
    player(5, [replay('light')]), player(6, [replay('tank')]), player(7, [replay('tank')]), player(8),
  ]
  const result = recommendSquadronSetups({ ...context, players, setup })
  assert.equal(result.recommendations.length, 1)
  const recommendation = result.recommendations[0]!
  assert.deepEqual(recommendation.setup, setup)
  assert.deepEqual(recommendation.missing, { air: 0, spaa: 0, drone: 0, tank: 0 })
  assert.deepEqual(recommendation.assignments.map(({ key, role }) => [key, role]), [
    [0, 'air'], [1, 'air'], [2, 'air'], [3, 'air'], [4, 'spaa'], [5, 'drone'], [6, 'tank'], [7, 'tank'],
  ])
  assert.equal(recommendation.assignments.find(({ role }) => role === 'drone')?.vehicle, 'Scout vehicle')
  assert.ok(recommendation.assignments.every(({ capBattles, evidence }) => capBattles === 1 && evidence === 'played'))
})

test('confirmed seats are kept and a WT account shared by two candidates receives only one seat', () => {
  const players = [player(0, [replay('tank')]), player(1, [], { accountId: '1', required: true })]
  for (let key = 2; key <= 9; key++) players.push(player(key, [replay('tank')]))
  const setup = { air: 0, spaa: 0, drone: 0, tank: 8 }
  const [recommendation] = recommendSquadronSetups({ ...context, setup, players }).recommendations
  assert.deepEqual(recommendation?.assignments.map(({ key }) => key), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.deepEqual(recommendation?.missing, { air: 0, spaa: 0, drone: 0, tank: 0 })
})

test('the top setup fills the last seat by modeled strength even if the better player registered later', () => {
  const weaker = player(0, Array.from({ length: 25 }, (_, index) => replay('tank', index, { won: false, kills: 0 })))
  const better = player(8, Array.from({ length: 25 }, (_, index) => replay('tank', index, { kills: 3, deaths: 0, assists: 1 })))
  const locked = Array.from({ length: 7 }, (_, index) => player(index + 1, [replay('tank')], { required: true }))
  const [recommendation] = recommendSquadronSetups({ ...context, players: [weaker, ...locked, better] }).recommendations
  assert.deepEqual(recommendation?.assignments.map(({ key }) => key), [1, 2, 3, 4, 5, 6, 7, 8])
})

test('an eight with legal equipment wins over an unsupported fit, while confirmed players retain their seats', () => {
  const locked = Array.from({ length: 7 }, (_, key) => player(key, [replay('tank')], { required: true }))
  const veteran = player(7, Array.from({ length: 60 }, (_, index) => replay('jet', index, {
    kills: 5, deaths: 0, assists: 2,
  })), { psr: 1800 })
  const equipped = player(8, [replay('tank', 1, { won: false, kills: 0 })])
  const setup = { air: 0, spaa: 0, drone: 0, tank: 8 }
  for (const selected of [setup, undefined]) {
    const options = { ...context, ...(selected ? { setup: selected } : {}) }
    const assignments = recommendSquadronSetups({ ...options, players: [...locked, veteran, equipped] })
      .recommendations[0]!.assignments
    assert.equal(assignments.length, 8)
    assert.ok(assignments.every(entry => entry.vehicleId === 'tank'))
    const confirmed = recommendSquadronSetups({ ...options, players: [...locked, { ...veteran, required: true }, equipped] })
      .recommendations[0]!.assignments
    assert.ok(confirmed.some(entry => entry.key === veteran.key && entry.evidence === 'none'))
  }
})

test('required seats stay visible with incompatible confirmed loadouts and aliases respect equipment restrictions', () => {
  const setup = { air: 0, spaa: 0, drone: 0, tank: 8 }
  const equipped = Array.from({ length: 8 }, (_, key) => player(key + 2, [replay('improvedTank')]))
  const experienced = player(0, [replay('improvedTank')])
  const restricted = player(1, [], { accountId: experienced.accountId, confirmedVehicles: [{ id: 'jet' }] })
  const [optional] = recommendSquadronSetups({ ...context, setup, players: [experienced, restricted, ...equipped] }).recommendations
  assert.deepEqual(optional?.assignments.map(seat => seat.key), [2, 3, 4, 5, 6, 7, 8, 9])
  const [required] = recommendSquadronSetups({
    ...context, setup, players: [experienced, { ...restricted, required: true }, ...equipped],
  }).recommendations
  const seat = required?.assignments.find(assignment => assignment.key === restricted.key)
  assert.equal(required?.assignments.length, 8)
  assert.equal(seat?.vehicle, null)
  assert.equal(seat?.confirmed, undefined)
})

test('a popular composition cannot move a lower-scoring role assignment ahead of the best setup', () => {
  const locked = Array.from({ length: 7 }, (_, key) => player(key, [replay('tank')], { required: true }))
  const flexible = ['tank', 'fighter', 'tank', 'fighter', 'tank', 'fighter'].map((id, index) => replay(id, index))
  const [best, next] = recommendSquadronSetups({ ...context, players: [...locked, player(7, flexible)] }).recommendations
  assert.deepEqual(best?.setup, { air: 0, spaa: 0, drone: 0, tank: 8 })
  assert.deepEqual(next?.setup, { air: 1, spaa: 0, drone: 0, tank: 7 })
})

test('a validated role interaction ranks the full equipped eight at its BR', () => {
  const locked = Array.from({ length: 7 }, (_, key) => player(key, [replay('tank', 1)], { required: true }))
  const flexible = player(7, ['tank', 'fighter', 'tank', 'fighter'].map((id, index) => replay(id, index + 1)))
  const input = { ...context, players: [...locked, flexible] }
  const zeros = SETUP_NEURAL_FEATURES.map(() => 0)
  const mix = Array<number>(SETUP_ROLE_MIX_SIZE).fill(0)
  mix[setupRoleMixKey(1, 0)] = 0.2
  const model: SetupNeuralModel = {
    version: SETUP_NEURAL_VERSION, scope: 'assignment', means: zeros, scales: zeros.map(() => 1),
    hiddenBias: [0], inputWeights: zeros, outputWeights: [0], blend: 1, roleMix: mix,
    caps: [107], trainedThrough: NOW - DAY, validatedThrough: NOW - 1,
  }
  assert.equal(recommendSquadronSetups(input).recommendations[0]?.setup.air, 0)
  assert.equal(recommendSquadronSetups({ ...input, neuralModel: model }).recommendations[0]?.setup.air, 1)
  assert.deepEqual(recommendSquadronSetups({ ...input, neuralModel: { ...model, caps: [97] } }), recommendSquadronSetups(input))
  const incomplete = { ...input, players: locked }
  assert.deepEqual(prepareSquadronSetups({ ...incomplete, neuralModel: model })(), prepareSquadronSetups(incomplete)())
})

test('validated neural form changes a feasible seat only at a supported BR', () => {
  const weights = SETUP_NEURAL_FEATURES.map(feature => feature === 'captures' ? 4 : 0)
  const model: SetupNeuralModel = {
    version: SETUP_NEURAL_VERSION, means: weights.map(() => 0), scales: weights.map(() => 1),
    hiddenBias: [0], inputWeights: weights, outputWeights: [1], blend: 1,
    caps: [107], trainedThrough: NOW - DAY, validatedThrough: NOW - 1,
  }
  const teammates = Array.from({ length: 7 }, (_, key) => player(key + 1, [replay('tank', 1)], { required: true }))
  const history = (captures: number) => Array.from({ length: 20 }, (_, index) => replay('tank', index + 1, { captures }))
  const options = { ...context, players: [player(0, history(0)), ...teammates, player(8, history(2))] }
  const hasPlayer = (response: ReturnType<typeof recommendSquadronSetups>, key: number) =>
    response.recommendations[0]?.assignments.some(assignment => assignment.key === key)
  assert.equal(hasPlayer(recommendSquadronSetups(options), 0), true)
  assert.equal(hasPlayer(recommendSquadronSetups({ ...options, neuralModel: model }), 8), true)
  assert.equal(hasPlayer(recommendSquadronSetups({ ...options, neuralModel: { ...model, caps: [97] } }), 0), true)
})

test('the learned assignment score chooses among tracked starters with different frequencies', () => {
  const weights = SETUP_NEURAL_FEATURES.map(feature => feature === 'light' ? 4 : 0)
  const model: SetupNeuralModel = {
    version: SETUP_NEURAL_VERSION, scope: 'assignment', means: weights.map(() => 0), scales: weights.map(() => 1),
    hiddenBias: [0], inputWeights: weights, outputWeights: [0.25], blend: 1,
    caps: [107], trainedThrough: NOW - DAY, validatedThrough: NOW - 1,
  }
  const team = Array.from({ length: 7 }, (_, key) => player(key, [replay('tank')]))
  team.push(player(7, [replay('light', 1), ...Array.from({ length: 20 }, (_, i) => replay('tank', i + 2))]))
  const input = { ...context, players: team, setup: { air: 0, spaa: 0, drone: 0, tank: 8 } }
  const selected = (neuralModel?: SetupNeuralModel) => recommendSquadronSetups({ ...input, ...(neuralModel ? { neuralModel } : {}) })
    .recommendations[0]?.assignments.find(entry => entry.key === 7)?.vehicleId
  assert.equal(selected(), 'tank')
  assert.equal(selected(model), 'light')
})

test('assigning the scout UAV preserves the learned contribution of the same light vehicle and driver', () => {
  const players = Array.from({ length: 8 }, (_, key) => player(key, [
    replay('light', 1), replay('light', 2), replay('improvedTank', 3, { kills: 9 }),
  ]))
  const zeros = SETUP_NEURAL_FEATURES.map(() => 0)
  const allTanks = { air: 0, spaa: 0, drone: 0, tank: 8 }
  const withScout = { ...allTanks, drone: 1, tank: 7 }
  for (const output of [-1, 1]) {
    const neuralModel: SetupNeuralModel = {
      version: SETUP_NEURAL_VERSION, means: zeros, scales: zeros.map(() => 1),
      hiddenBias: [1], inputWeights: zeros, outputWeights: [output], blend: 1,
      caps: [107], trainedThrough: NOW - DAY, validatedThrough: NOW - 1,
    }
    const ground = prepareSquadronSetups({ ...context, players, neuralModel, setup: allTanks })()
    const scout = prepareSquadronSetups({ ...context, players, neuralModel, setup: withScout })()
    assert.ok(ground.score !== null)
    assert.ok(ground.response.recommendations[0]?.assignments.every(entry => entry.vehicleId === 'light'))
    assert.equal(scout.score, ground.score)
    assert.equal(scout.response.recommendations[0]?.assignments.find(entry => entry.role === 'drone')?.vehicleId, 'light')
    assert.deepEqual(recommendSquadronSetups({ ...context, players, neuralModel }).recommendations[0]?.setup, allTanks)
  }
})

test('a player-only fit contributes once across roles and every equipment evidence tier', () => {
  const zeros = SETUP_NEURAL_FEATURES.map(() => 0)
  const model: SetupNeuralModel = {
    version: SETUP_NEURAL_VERSION, scope: 'player', means: zeros, scales: zeros.map(() => 1),
    hiddenBias: [0], inputWeights: SETUP_NEURAL_FEATURES.map(feature => feature === 'psr' ? 1 : feature === 'air' ? -8 : 0),
    outputWeights: [0.15], blend: 1, caps: [107], trainedThrough: NOW - DAY, validatedThrough: NOW - 1,
  }
  const psr = 1_200
  const expected = setupNeuralAdjustment(model, prepareSetupNeuralSeats([], stages, vehicles, 10.7, psr, NOW)().features)
  assert.ok(expected > 0)
  const other = Array.from({ length: 7 }, (_, key) => player(key, [replay('tank', 1)], { required: true }))
  const cases: [SetupAssignment['role'], SetupAssignment['evidence'], SetupPlayer][] = [
    ['air', 'played', player(7, [replay('fighter', 1)], { psr })],
    ['drone', 'played', player(7, [replay('light', 1)], { psr })],
    ['air', 'account', player(7, [], { psr, accountVehicles: [{ vehicleId: 'fighter', battles: 10 }] })],
    ['spaa', 'lineup', player(7, [replay('spaa', 1, { played: [] })], { psr })],
    ['tank', 'none', player(7, [], { psr })],
  ]
  for (const [role, evidence, member] of cases) {
    const setup = { air: 0, spaa: 0, drone: 0, tank: 7 }
    setup[role]++
    const input = { ...context, setup, players: [...other, member] }
    const baseline = prepareSquadronSetups(input)()
    const adjusted = prepareSquadronSetups({ ...input, neuralModel: model })()
    assert.deepEqual(adjusted.response, baseline.response)
    const pick = adjusted.response.recommendations[0]!.assignments.find(entry => entry.key === member.key)
    assert.equal(pick?.role, role)
    assert.equal(pick.evidence, evidence)
    assert.ok(adjusted.score !== null && baseline.score !== null)
    assert.ok(Math.abs(adjusted.score - baseline.score - expected) < 1e-9)
  }
})

test('supporting sources only propose eligible vehicles and never turn UAV entities into aircraft slots', () => {
  const players = [
    player(0, [], {
      accountVehicles: [{ vehicleId: 'fighter', battles: 20 }, { vehicleId: 'jet', battles: 200 }],
      accountOtherModeVehicles: ['helicopter'],
    }),
    player(1, [replay('spaa', 0, { played: ['ucav_recon_micro'], lineup: ['spaa'] }),
      replay('spaa', 1, { played: [], lineup: [] })]),
    player(2, [replay('tank', 0, { endTime: NOW + 1 })], { accountOtherModeVehicles: ['jet', 'legacy', 'ucav_recon_micro'] }),
    player(3, [], { accountOtherModeVehicles: ['improvedTank'] }),
  ]
  const setup = { air: 1, spaa: 1, drone: 0, tank: 6 }
  const [recommendation] = recommendSquadronSetups({ ...context, setup, players, vehicleAlternatives: true }).recommendations
  assert.deepEqual(recommendation?.assignments.map(({ key, evidence, vehicle, otherModeUse }) => [key, evidence, vehicle, otherModeUse]), [
    [0, 'account', 'Fighter', undefined], [1, 'lineup', 'SPAA', undefined], [2, 'none', null, undefined],
    [3, 'account', 'Near-cap ground vehicle', true],
  ])
  assert.equal(recommendation?.assignments.find(({ key }) => key === 0)?.alternatives, undefined)
  assert.deepEqual(recommendation?.missing, { air: 0, spaa: 0, drone: 0, tank: 4 })
})

test('vehicle selection uses attributable squadron combat on top of observed spawns', () => {
  const rows = Array.from({ length: 20 }, (_, index) => {
    const id = index % 2 === 0 ? 'improvedTank' : 'light'
    return replay(id, index, {
      combat: new Map([[id, id === 'improvedTank' ? { kills: 0, airKills: 0, deaths: 1 } : { kills: 3, airKills: 0, deaths: 0 }]]),
    })
  })
  const [recommendation] = recommendSquadronSetups({
    ...context, setup: { air: 0, spaa: 0, drone: 0, tank: 8 },
    players: [player(0, rows, { accountVehicles: [{ vehicleId: 'tank', battles: 10_000 }] })],
  }).recommendations
  assert.equal(recommendation?.assignments[0]?.vehicle, 'Scout vehicle')
  assert.equal(recommendation?.assignments[0]?.evidence, 'played')
})

test('a BR patch changes legal starters and separates the same vehicle’s older performance', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'wtbot-setup-br-'))
  try {
    const oldVersion = '2.59.0.86'
    const catalog: VehicleDict = {
      movedUp: { ...vehicles.improvedTank, groundRbBr: 11 },
      movedDown: { ...vehicles.improvedTank, groundRbBr: 10.3 },
      stillLegal: { ...vehicles.tank, groundRbBr: 9.3 },
    }
    await importVehicleRatingArchive({ [oldVersion]: { movedUp: 10.7, movedDown: 11, stillLegal: 9.0 } }, directory)
    await attachVehicleRatingHistory(catalog, directory)
    const rows = [
      replay('movedUp', 700, { gameVersion: oldVersion }),
      replay('stillLegal', 800, { gameVersion: oldVersion }),
    ]
    const setup = { air: 0, spaa: 0, drone: 0, tank: 8 }
    const [seats] = recommendSquadronSetups({ ...context, vehicles: catalog, setup, players: [
      player(0, rows, { required: true }),
      player(1, [], { required: true, confirmedVehicles: [{ id: 'movedDown' }] }),
    ] }).recommendations
    const [historical, confirmed] = seats!.assignments
    assert.equal(historical?.vehicleId, 'stillLegal')
    assert.equal(historical?.evidence, 'played')
    assert.equal(historical?.vehicleCapStarts, 1)
    assert.equal(historical?.formerRatingCapStarts, 1)
    assert.equal(confirmed?.vehicleId, 'movedDown')
    const opening = prepareSetupNeuralSeats(rows.map(row => ({ row, stage: stages[1]! })), stages, catalog, 10.7, null, NOW)
    assert.equal(opening('tank', 'stillLegal').features[SETUP_NEURAL_FEATURES.indexOf('vehicleExperience')], 0)
    assert.ok(opening('tank', 'stillLegal').features[SETUP_NEURAL_FEATURES.indexOf('roleExperience')]! > 0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('SPAA vehicle fit uses enemy aircraft and helicopter kills rather than ground kills', () => {
  const catalog = { ...vehicles, otherSpaa: { ...vehicles.spaa, name: 'Other SPAA' } }
  const rows = Array.from({ length: 20 }, (_, index) => {
    const id = index % 2 === 0 ? 'spaa' : 'otherSpaa'
    return replay(id, index, { combat: new Map([[id, { kills: 4, airKills: id === 'spaa' ? 0 : 4, deaths: 0 }]]) })
  })
  const [recommendation] = recommendSquadronSetups({
    ...context, vehicles: catalog, setup: { air: 0, spaa: 1, drone: 0, tank: 7 }, players: [player(0, rows)],
  }).recommendations
  assert.equal(recommendation?.assignments[0]?.vehicleId, 'otherSpaa')
  assert.equal(recommendation?.assignments[0]?.vehicleCapStarts, 10)
})

test('the population prior resolves close vehicle choices without replacing personal replay evidence', () => {
  const catalog = { ...vehicles, otherFighter: { ...vehicles.fighter, name: 'Other fighter' } }
  const setup = { air: 1, spaa: 0, drone: 0, tank: 7 }
  const vehiclePrior = { fighter: -0.4, otherFighter: 0.4 }
  const withPrior = { ...context, vehicles: catalog, setup, vehiclePrior }
  const [nearTie] = recommendSquadronSetups({ ...withPrior,
    players: [player(0, [replay('fighter', 0, { played: ['fighter', 'otherFighter'] })])],
  }).recommendations
  assert.deepEqual(nearTie?.assignments[0], {
    key: 0, role: 'air', vehicle: 'Other fighter', battles: 1, capBattles: 1,
    evidence: 'played', vehicleId: 'otherFighter', vehicleCapStarts: 0,
  })
  const [known] = recommendSquadronSetups({ ...withPrior,
    players: [player(0, [replay('fighter')], { accountVehicles: [{ vehicleId: 'otherFighter', battles: 500 }] })],
  }).recommendations
  assert.equal(known?.assignments[0]?.vehicleId, 'fighter')
})

test('RB fallback uses near-cap vehicles and coherent combat stats', () => {
  const accountVehicles = [
    { vehicleId: 'tank', battles: 600 },
    { vehicleId: 'fallbackTank', battles: 100, flyouts: 100, groundKills: 20, deaths: 80 },
    { vehicleId: 'light', battles: 100, flyouts: 100, groundKills: 170, deaths: 35 },
    { vehicleId: 'light', battles: 130, flyouts: 130, groundKills: 180 },
  ]
  const [recommendation] = recommendSquadronSetups({
    ...context, cap: 9.7, setup: { air: 0, spaa: 0, drone: 0, tank: 8 },
    players: [player(0, [], { accountVehicles })],
  }).recommendations
  assert.equal(recommendation?.assignments[0]?.vehicle, 'Scout vehicle')
  assert.equal(recommendation?.assignments[0]?.evidence, 'account')
})

test('near-cap vehicle evidence fills gaps in previous-cap starts for the same role', () => {
  const previous = START + STAGE_SWITCH_DELAY_SEC + 3_600
  const lowCap = replay('tank', 0, { startTime: previous, endTime: previous + 600 })
  const nearCapInLineup = { ...lowCap, lineup: ['tank', 'improvedTank', 'jet'] }
  const account = (battles: number) => [{ vehicleId: 'improvedTank', battles }]
  const players = [
    player(0, [nearCapInLineup], { accountVehicles: [{ vehicleId: 'nearby', battles: 1 }] }),
    player(1, [lowCap], { accountVehicles: account(30) }),
    player(2, [lowCap], { accountVehicles: account(29) }),
    player(3, [replay('tank', 1), nearCapInLineup], { accountVehicles: account(100) }),
    player(4, [{ ...lowCap, lineup: ['tank', 'fighter'] }]),
  ]
  const [recommendation] = recommendSquadronSetups({
    ...context, vehicles: { ...vehicles, nearby: { ...vehicles.improvedTank, groundRbBr: 10.7 } },
    players, setup: { air: 0, spaa: 0, drone: 0, tank: 8 },
  }).recommendations
  assert.deepEqual(recommendation?.assignments.map(({ vehicleId, evidence }) => [vehicleId, evidence]), [
    ['improvedTank', 'lineup'], ['improvedTank', 'account'], ['tank', 'played'], ['tank', 'played'], ['tank', 'played'],
  ])
})

test('official Ground RB role experience helps place cold-start players without claiming equipment', () => {
  const players = [
    player(0, [], { accountRespawns: { air: 20_000, spaa: 0, tank: 0 }, required: true }),
    player(1, [], { accountRespawns: { air: 0, spaa: 0, tank: 15_000 }, required: true }),
  ]
  const [recommendation] = recommendSquadronSetups({
    ...context, setup: { air: 1, spaa: 0, drone: 1, tank: 6 }, players,
  }).recommendations
  assert.deepEqual(recommendation?.assignments.map(({ key, role, evidence }) => [key, role, evidence]), [
    [0, 'air', 'none'], [1, 'tank', 'none'],
  ])
  assert.equal(recommendation?.missing.drone, 1)
})

test('installed older dictionaries can use a witnessed same-cap spawn and leave impossible drone slots open', () => {
  const players = [player(0, [replay('legacy')]), player(1, [replay('tank')])]
  const initial = recommendSquadronSetups({ ...context, players }).recommendations
  assert.ok(initial[0]?.assignments.some(({ vehicle }) => vehicle === 'Legacy ground vehicle'))
  const setup = { air: 0, spaa: 0, drone: 8, tank: 0 }
  assert.deepEqual(recommendSquadronSetups({ ...context, cap: 7, setup, players }).recommendations, [{
    setup, assignments: [], missing: setup,
  }])
  assert.deepEqual(recommendSquadronSetups({ ...context, cap: null, players }).recommendations, [])
  assert.equal(validSetup(setup), true)
  assert.equal(validSetup({ air: 5, spaa: 0, drone: 0, tank: 3 }), false)
})

test('a previous stage at the same cap does not certify an unknown current BR', () => {
  const playedInEarlierStage = START - DAY + STAGE_SWITCH_DELAY_SEC + 3_600
  const priorStage = { startsAt: START - DAY, endsAt: START, maxBr: 10.7 }
  const [recommendation] = recommendSquadronSetups({
    ...context, stages: [priorStage, ...stages], players: [player(0, [replay('legacy', 0, { startTime: playedInEarlierStage })])],
  }).recommendations
  assert.equal(recommendation?.assignments[0]?.vehicle, null)
})

test('a forecast uses the patched vehicle BR even when confirmations contain earlier ratings', () => {
  const players = [player(0, [replay('improvedTank', 1), replay('fallbackTank', 2)], { confirmedVehicles: [
    { id: 'improvedTank', groundRbBr: 10.0 }, { id: 'fallbackTank', groundRbBr: 10.7 },
  ] })]
  const catalog = { ...vehicles, improvedTank: { ...vehicles.improvedTank, groundRbBr: 11 },
    fallbackTank: { ...vehicles.fallbackTank, groundRbBr: 10.3 } }
  const { recommendations } = recommendSquadronSetups({ ...context, cap: 10.3, players, vehicles: catalog })
  assert.ok(recommendations.length)
  assert.deepEqual(recommendations[0]?.assignments.map(seat => seat.vehicleId), ['fallbackTank'])
})

test('automatic alternatives describe feasible role tradeoffs and never suggest a fifth aircraft', () => {
  const players = Array.from({ length: 9 }, (_, key) => player(key, [replay('fighter'), replay('light', 1), replay('spaa', 2)]))
  const { recommendations } = recommendSquadronSetups({ ...context, players })
  assert.equal(recommendations.length, 3)
  assert.equal(new Set(recommendations.map(entry => JSON.stringify(entry.setup))).size, 3)
  for (const recommendation of recommendations) {
    assert.equal(validSetup(recommendation.setup), true)
    assert.equal(recommendation.assignments.length, 8)
    assert.equal(new Set(recommendation.assignments.map(({ key }) => key)).size, 8)
  }
})

test('automatic alternatives preserve filled seats and vehicle coverage', () => {
  const players = Array.from({ length: 8 }, (_, key) => player(key, [replay('tank')]))
  const { recommendations } = recommendSquadronSetups({ ...context, players })
  assert.equal(recommendations.length, 1)
  assert.deepEqual(recommendations[0]?.missing, { air: 0, spaa: 0, drone: 0, tank: 0 })
  assert.ok(recommendations[0]?.assignments.every(assignment => assignment.vehicleId === 'tank'))
})

test('opening synergy finds a joint change without replacing the selected eight or any locked loadout', () => {
  const setup = { air: 0, spaa: 0, drone: 0, tank: 8 }
  const starters = [{ id: 'a_tank' }, { id: 'z_tank' }]
  const players = Array.from({ length: 9 }, (_, key) => player(key, [], { required: key < 8, confirmedVehicles: starters,
    ...(key === 7 ? { locked: { role: 'tank' as const, vehicleId: 'a_tank' } } : {}) }))
  const input: SetupContext = { ...context, setup, players, vehicles: { a_tank: vehicles.improvedTank, z_tank: vehicles.improvedTank } }
  const established = prepareSquadronSetups(input)()
  assert.ok(established.response.recommendations[0]?.assignments.every(seat => seat.vehicleId === 'a_tank'))
  const neutral = prepareSquadronSetups({ ...input, equipmentFor: () => ({ maxDelta: 0, pairScore: () => 0 }) })()
  assert.deepEqual(neutral.response.recommendations[0]?.assignments, established.response.recommendations[0]?.assignments)
  assert.equal(neutral.response.recommendations[1]?.nearTie, true)
  assert.deepEqual(neutral.equipment, { affinity: 0, maxDelta: 0 })
  const equipmentFor: NonNullable<SetupContext['equipmentFor']> = (accounts) => {
    assert.deepEqual(accounts, ['1', '2', '3', '4', '5', '6', '7', '8'])
    return { maxDelta: 0.2, pairScore: (a, b) => {
      if (![a.accountId, b.accountId].includes('1') || ![a.accountId, b.accountId].includes('2')) return 0
      const changed = Number(a.vehicleId === 'z_tank') + Number(b.vehicleId === 'z_tank')
      return changed === 2 ? 0.3 : changed === 1 ? -0.1 : 0
    } }
  }
  const prepared = prepareSquadronSetups({ ...input, equipmentFor })
  const fit = prepared()
  const primary = fit.response.recommendations[0]!
  assert.equal(fit.score, established.score)
  assert.deepEqual(primary.assignments.map(seat => seat.key), [0, 1, 2, 3, 4, 5, 6, 7])
  assert.deepEqual(primary.assignments.filter(seat => seat.vehicleId === 'z_tank').map(seat => seat.key), [0, 1])
  assert.equal(primary.assignments.find(seat => seat.locked)?.vehicleId, 'a_tank')
  assert.equal(fit.response.recommendations[1]?.nearTie, true)
  assert.ok(Math.abs(setupLoadoutGap(fit, { ...established, equipment: { affinity: 0, maxDelta: 0.2 } })! - 0.2) < 1e-9)
  const keys = new Set(players.map(seat => seat.key))
  assert.deepEqual(prepared({ keys, required: new Set([...keys].slice(0, 8)), equipment: false }), established)
})

test('equipment search can find a three-player change even when every single and double change loses', () => {
  const players = Array.from({ length: 8 }, (_, key) => player(key, [], { confirmedVehicles: key < 3
    ? [{ id: 'a_tank' }, { id: 'z_tank' }] : [{ id: 'a_tank' }] }))
  const { recommendations } = recommendSquadronSetups({ ...context, players,
    vehicles: { a_tank: vehicles.improvedTank, z_tank: vehicles.improvedTank },
    equipmentFor: () => ({ maxDelta: 0.2, pairScore: (a, b) => {
      if (Number(a.accountId) > 3 || Number(b.accountId) > 3) return 0
      const changes = Number(a.vehicleId === 'z_tank') + Number(b.vehicleId === 'z_tank')
      return changes === 2 ? 0.12 : changes === 1 ? -0.15 : 0
    } }),
  })
  assert.deepEqual(recommendations[0]?.assignments.filter(seat => seat.vehicleId === 'z_tank').map(seat => seat.key), [0, 1, 2])
})

test('equipment search prioritizes a coordinated eight-player loadout over broad decoy branches', () => {
  const ids = ['a_tank', ...Array.from({ length: 30 }, (_, index) => `decoy_${index}`), 'z_tank']
  const players = Array.from({ length: 8 }, (_, key) => player(key, [], {
    confirmedVehicles: ids.map(id => ({ id })),
  }))
  const { response, equipment } = prepareSquadronSetups({
    ...context, players, setup: { air: 0, spaa: 0, drone: 0, tank: 8 },
    vehicles: Object.fromEntries(ids.map(id => [id, vehicles.improvedTank])),
    equipmentFor: () => ({ maxDelta: 0.18, pairScore: ({ vehicleId: a }, { vehicleId: b }) => {
      if (a === 'z_tank' && b === 'z_tank') return 0.006
      if (a === 'z_tank' || b === 'z_tank') return -0.006
      if (a === 'a_tank' && b === 'a_tank') return 0.0007
      if (a === 'a_tank' || b === 'a_tank') return -0.002
      return 0.003
    } }),
  })()
  assert.deepEqual(response.recommendations[0]?.assignments.map(seat => seat.vehicleId), Array(8).fill('z_tank'))
  assert.ok(Math.abs(equipment!.affinity - 28 * 0.006) < 1e-9)
})

test('equipment search considers jointly stronger replay-backed starters beyond the first three per role', () => {
  const starters = ['main', 'second', 'third', 'fourth', 'joint']
  const players = Array.from({ length: 8 }, (_, key) => player(key, starters.map((id, index) => replay(id, index))))
  const input: SetupContext = {
    ...context, players, setup: { air: 0, spaa: 0, drone: 0, tank: 8 },
    vehicles: Object.fromEntries(starters.map(id => [id, vehicles.improvedTank])),
  }
  const established = prepareSquadronSetups(input)()
  assert.ok(established.response.recommendations[0]?.assignments.every(seat => seat.vehicleId === 'main'))
  const fit = prepareSquadronSetups({
    ...input,
    equipmentFor: () => ({ maxDelta: 0.2, pairScore: ({ vehicleId: a }, { vehicleId: b }) => {
      if (a === 'joint' && b === 'joint') return 0.006
      return a === 'joint' || b === 'joint' ? -0.003 : 0
    } }),
  })()
  assert.ok(fit.response.recommendations[0]?.assignments.every(seat => seat.vehicleId === 'joint'))
  assert.ok(Math.abs(fit.equipment!.affinity - 0.168) < 1e-9)
})

test('a near tie can require changing three vehicles together and keeps all locked seats', () => {
  const starters = [{ id: 'a_tank' }, { id: 'z_tank' }]
  const players = Array.from({ length: 8 }, (_, key) => player(key, [], {
    confirmedVehicles: starters,
    ...(key >= 3 ? { locked: { role: 'tank' as const, vehicleId: 'a_tank' } } : {}),
  }))
  const input: SetupContext = {
    ...context, players, setup: { air: 0, spaa: 0, drone: 0, tank: 8 },
    vehicles: { a_tank: vehicles.improvedTank, z_tank: vehicles.improvedTank },
    equipmentFor: () => ({ maxDelta: 0.18, pairScore: (a, b) => {
      if (Number(a.accountId) > 3 || Number(b.accountId) > 3) return 0
      if (a.vehicleId !== b.vehicleId) return -0.07
      return a.vehicleId === 'z_tank' ? -0.02 : 0
    } }),
  }
  const chosen = prepareSquadronSetups(input)()
  const alternate = chosen.response.recommendations[1]
  assert.equal(alternate?.nearTie, true)
  assert.deepEqual(alternate.assignments.map(seat => seat.vehicleId),
    ['z_tank', 'z_tank', 'z_tank', 'a_tank', 'a_tank', 'a_tank', 'a_tank', 'a_tank'])
  const locked = prepareSquadronSetups({ ...input, players: players.map((candidate, key) => ({
    ...candidate, locked: { role: 'tank', vehicleId: alternate.assignments[key]!.vehicleId! },
  })) })()
  assert.ok(Math.abs(setupLoadoutGap(chosen, locked)! - 0.06) < 1e-9)
})

test('a dense equipment search can improve beyond the first promising branch', () => {
  const width = 24
  const ids = Array.from({ length: width }, (_, index) => `t${String(index).padStart(2, '0')}`)
  let seed = 8
  const affinities = Array.from({ length: 64 * width * width }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed / 2 ** 32 - 0.5) * 0.006
  })
  const input: SetupContext = {
    ...context, setup: { air: 0, spaa: 0, drone: 0, tank: 8 },
    players: Array.from({ length: 8 }, (_, key) => player(key, [], {
      accountId: String(key), confirmedVehicles: ids.map(id => ({ id })),
    })),
    vehicles: Object.fromEntries(ids.map(id => [id, vehicles.improvedTank])),
    equipmentFor: () => ({ maxDelta: 0.18, pairScore: (a, b) => {
      const seatPair = Number(a.accountId) * 8 + Number(b.accountId)
      const first = Number(String(a.vehicleId).slice(1))
      const second = Number(String(b.vehicleId).slice(1))
      return affinities[(seatPair * width + first) * width + second]!
    } }),
  }
  const result = prepareSquadronSetups(input)()
  // The earlier one-branch search found 0.05112. The original selector found 0.05408.
  assert.ok(result.equipment!.affinity >= 0.05407)
  assert.deepEqual(result, prepareSquadronSetups(input)())
})

test('individual vehicle replacements use their bounded contribution to the selected team', () => {
  const ids = ['a_tank', 'b_tank', 'c_tank', 'z_tank']
  const players = Array.from({ length: 8 }, (_, key) => player(key, [], {
    confirmedVehicles: (key === 0 ? ids : [ids[0]!]).map(id => ({ id })),
  }))
  const affinity: Record<string, number> = { b_tank: -0.04, c_tank: -0.03, z_tank: -0.003 }
  const { recommendations } = recommendSquadronSetups({
    ...context, players, vehicleAlternatives: true, setup: { air: 0, spaa: 0, drone: 0, tank: 8 },
    vehicles: Object.fromEntries(ids.map(id => [id, vehicles.improvedTank])),
    equipmentFor: () => ({ maxDelta: 0.18, pairScore: ({ vehicleId: a }, { vehicleId: b }) =>
      (affinity[a] ?? 0) + (affinity[b] ?? 0) }),
  })
  const seat = recommendations[0]?.assignments[0]
  assert.equal(seat?.vehicleId, 'a_tank')
  assert.deepEqual(seat.alternatives?.map(alternative => alternative.vehicleId), ['z_tank', 'b_tank'])
  assert.ok(Math.abs(seat.alternatives[0]!.scoreDifference + 0.021) < 1e-9)
  assert.equal(seat.alternatives[1]!.scoreDifference, -0.18)
})

test('upgrading to a confirmed new-BR vehicle preserves the player role skill from earlier stages', () => {
  const earlier = START + STAGE_SWITCH_DELAY_SEC + 3_600
  // Even an over-cap higher-BR aircraft (jet, BR 11.0) establishes air role skill at cap 10.7.
  const aceAirRows = [
    ...Array.from({ length: 40 }, (_, i) => replay('jet', i, {
      startTime: earlier + i * 30, endTime: earlier + i * 30 + 20, won: i % 4 !== 0, kills: 4, deaths: 1, assists: 1,
    })),
    ...Array.from({ length: 5 }, (_, i) => replay('improvedTank', i, { won: false, kills: 0, deaths: 2, assists: 0 })),
  ]
  const aceTankRows = [
    ...Array.from({ length: 40 }, (_, i) => replay('tank', i, {
      startTime: earlier + i * 30, endTime: earlier + i * 30 + 20, won: i % 4 !== 0, kills: 4, deaths: 1, assists: 1,
    })),
    ...Array.from({ length: 5 }, (_, i) => replay('fighter', i, { won: false, kills: 0, deaths: 2, assists: 0 })),
  ]
  const players = [
    player(0, aceAirRows, { confirmedVehicles: [{ id: 'fighter', groundRbBr: 10.3 }, { id: 'improvedTank' }] }),
    player(1, aceTankRows, { confirmedVehicles: [{ id: 'fighter', groundRbBr: 10.3 }, { id: 'improvedTank' }] }),
    ...Array.from({ length: 6 }, (_, i) => player(i + 2, [replay('improvedTank', i)], { confirmedVehicles: [{ id: 'improvedTank' }] })),
  ]
  const [recommendation] = recommendSquadronSetups({
    ...context, setup: { air: 1, spaa: 0, drone: 0, tank: 7 }, players,
  }).recommendations
  const byKey = new Map(recommendation?.assignments.map(seat => [seat.key, [seat.role, seat.vehicleId]]))
  assert.deepEqual(byKey.get(0), ['air', 'fighter'])
  assert.deepEqual(byKey.get(1), ['tank', 'improvedTank'])
})

test('a confirmed lineup sighting ranks at least as well as an unseen confirmed vehicle', () => {
  for (const opening of ['fighter', 'improvedTank']) {
    const [rec] = recommendSquadronSetups({
      ...context, vehicleAlternatives: true,
      vehicles: { ...vehicles, a_unseen: vehicles.improvedTank, z_seen: vehicles.improvedTank },
      players: [player(0, [replay(opening, 1, { lineup: [opening, 'z_seen'] })], {
        confirmedVehicles: [{ id: 'a_unseen' }, { id: 'z_seen' }],
      })],
      setup: { air: 0, spaa: 0, drone: 0, tank: 8 },
    }).recommendations
    const seat = rec!.assignments[0]!
    assert.equal(seat.vehicleId, 'z_seen')
    assert.equal(seat.evidence, 'lineup')
    assert.equal(seat.confirmed, true)
    assert.deepEqual(seat.alternatives?.map(({ vehicleId, scoreDifference }) => [vehicleId, scoreDifference]), [['a_unseen', 0]])
  }
})

test('confirmed near-cap vehicles outrank severely undertiered vehicles played in earlier stages', () => {
  const earlier = START + STAGE_SWITCH_DELAY_SEC + 3_600
  const oldStart = replay('tank', 0, { startTime: earlier, endTime: earlier + 300 })
  const players = [
    player(0, [oldStart], {
      confirmedVehicles: [{ id: 'tank' }, { id: 'improvedTank' }],
      accountVehicles: [{ vehicleId: 'improvedTank', battles: 200, flyouts: 200, groundKills: 300, deaths: 100 }],
    }),
  ]
  const [recommendation] = recommendSquadronSetups({
    ...context, setup: { air: 0, spaa: 0, drone: 0, tank: 8 }, players, vehicleAlternatives: true,
  }).recommendations
  const seat = recommendation?.assignments[0]
  assert.equal(seat?.vehicleId, 'improvedTank')
  assert.equal(seat?.confirmed, true)
  assert.equal(seat?.evidence, 'account')
  assert.equal(seat?.alternatives?.[0]?.vehicleId, 'tank')
  assert.ok((seat?.alternatives?.[0]?.scoreDifference ?? 0) < 0)
})

test('equipment synergy updates the reported base score when it chooses a lower-base loadout', () => {
  const setup = { air: 0, spaa: 0, drone: 0, tank: 8 }
  const players = Array.from({ length: 8 }, (_, key) => player(key, key < 2 ? [replay('a_tank', 0)] : [], {
    required: true,
    confirmedVehicles: key < 2 ? [{ id: 'a_tank' }, { id: 'z_tank' }] : [{ id: 'a_tank' }],
  }))
  const input: SetupContext = {
    ...context, setup, players,
    vehicles: { a_tank: vehicles.improvedTank, z_tank: vehicles.improvedTank },
    vehiclePrior: { a_tank: 0.16, z_tank: 0 },
  }
  const established = prepareSquadronSetups(input)()
  assert.ok(established.response.recommendations[0]?.assignments.every(seat => seat.vehicleId === 'a_tank'))
  const fit = prepareSquadronSetups({
    ...input,
    equipmentFor: () => ({
      maxDelta: 0.25,
      pairScore: (a, b) => {
        if (!['1', '2'].includes(String(a.accountId)) || !['1', '2'].includes(String(b.accountId))) return 0
        return a.vehicleId === 'z_tank' && b.vehicleId === 'z_tank' ? 0.22 : 0
      },
    }),
  })()
  assert.deepEqual(fit.response.recommendations[0]?.assignments.filter(seat => seat.vehicleId === 'z_tank').map(seat => seat.key), [0, 1])
  assert.ok(fit.score !== null && established.score !== null)
  assert.ok(fit.score < established.score - 0.05)
  assert.ok(fit.score + fit.equipment!.affinity > established.score + 0.05)
})

test('backup vehicles share the same bounded teammate adjustment as the main setup', () => {
  const starters = ['a_tank', 'b_tank', 'c_tank']
  const players = Array.from({ length: 8 }, (_, key) => {
    const available = key === 0 ? starters : starters.slice(0, 1)
    return player(key, available.map((id, index) => replay(id, index)), {
      confirmedVehicles: available.map(id => ({ id })),
    })
  })
  const { recommendations } = recommendSquadronSetups({
    ...context, players, vehicleAlternatives: true,
    setup: { air: 0, spaa: 0, drone: 0, tank: 8 },
    vehicles: Object.fromEntries(starters.map(id => [id, vehicles.improvedTank])),
    vehiclePrior: { a_tank: 0.24, b_tank: 0.2 },
    equipmentFor: () => ({ maxDelta: 0.2, pairScore: (a, b) => {
      if (a.accountId !== '1' || b.accountId !== '2') return 0
      return a.vehicleId === 'b_tank' ? 0.3 : a.vehicleId === 'c_tank' ? 0.6 : 0
    } }),
  })
  const seat = recommendations[0]?.assignments[0]
  assert.equal(seat?.vehicleId, 'b_tank')
  assert.deepEqual(seat.alternatives?.map(alternative => alternative.vehicleId), ['c_tank', 'a_tank'])
  assert.ok(Math.abs(seat.alternatives![0]!.scoreDifference + 0.05) < 1e-9)
  assert.ok(Math.abs(seat.alternatives![1]!.scoreDifference + 0.19) < 1e-9)
})

test('decomposed v9 hybrid model applies player score uniformly and ranks vehicles via cross-stage prior', () => {
  const width = SETUP_NEURAL_FEATURES.length
  const crossIdx = SETUP_NEURAL_FEATURES.indexOf('crossVehiclePrior')
  const hybridModel: SetupNeuralModel = {
    version: SETUP_NEURAL_HYBRID_VERSION, scope: 'decomposed',
    means: [], scales: [], hiddenBias: [], inputWeights: [], outputWeights: [],
    blend: 1, caps: [107], transfer: true, brHistory: true, trainedThrough: START, validatedThrough: NOW,
    hybrid: {
      width,
      player: {
        columns: [0], means: [0], scales: [1], mlps: [], blend: 1, maxAdjustment: 0.3,
        // Penalizes low win-rate player regardless of whether the vehicle was previously spawned.
        gbdts: [{ maxAdjustment: 0.3, trees: [{ feature: [0, -1, -1], threshold: [0.3, 0, 0], left: [1, -1, -1], right: [2, -1, -1], value: [0, -0.2, 0.2] }] }],
      },
      assignment: {
        columns: [crossIdx], means: [0], scales: [1], mlps: [], blend: 1, maxAdjustment: 0.25,
        gbdts: [{ maxAdjustment: 0.25, trees: [{ feature: [crossIdx, -1, -1], threshold: [0.05, 0, 0], left: [1, -1, -1], right: [2, -1, -1], value: [0, -0.05, 0.15] }] }],
      },
    },
  }
  const weakRows = Array.from({ length: 12 }, (_, i) => replay('a_tank', i, { won: false, kills: 0, deaths: 2 }))
  const strongRows = Array.from({ length: 12 }, (_, i) => replay('a_tank', i, { won: true, kills: 3, deaths: 0 }))
  const players = [
    player(0, weakRows, { confirmedVehicles: [{ id: 'a_tank' }, { id: 'z_tank' }] }),
    player(1, strongRows, { confirmedVehicles: [{ id: 'a_tank' }, { id: 'z_tank' }] }),
    ...Array.from({ length: 7 }, (_, i) => player(i + 2, [replay('a_tank', i)], { required: true, confirmedVehicles: [{ id: 'a_tank' }] })),
  ]
  const [recommendation] = recommendSquadronSetups({
    ...context,
    vehicles: { a_tank: vehicles.improvedTank, z_tank: vehicles.improvedTank },
    setup: { air: 0, spaa: 0, drone: 0, tank: 8 },
    players,
    neuralModel: hybridModel,
    crossVehiclePriors: {
      z_tank: { global: [25, 40], byCap: { 107: [25, 40] } },
      a_tank: { global: [-10, 40], byCap: { 107: [-10, 40] } },
    },
  }).recommendations
  // Strong player 1 takes the 8th seat over weak player 0 even if weak player picks an unseen confirmed vehicle,
  // and crossVehiclePrior drives player 1's vehicle choice toward z_tank.
  const picked = recommendation?.assignments.find(seat => seat.key === 0 || seat.key === 1)
  assert.equal(picked?.key, 1)
  assert.equal(picked?.vehicleId, 'z_tank')
})

test('decomposed model ranks non-confirmed vehicles by full seat score and never emits positive backup alternatives', () => {
  const width = SETUP_NEURAL_FEATURES.length
  const crossIdx = SETUP_NEURAL_FEATURES.indexOf('crossVehiclePrior')
  const makeModel = (bonus: number): SetupNeuralModel => ({
    version: SETUP_NEURAL_HYBRID_VERSION, scope: 'decomposed',
    means: [], scales: [], hiddenBias: [], inputWeights: [], outputWeights: [],
    blend: 1, caps: [107], transfer: true, brHistory: true, trainedThrough: START, validatedThrough: NOW,
    hybrid: {
      width,
      player: {
        columns: [0], means: [0], scales: [1], mlps: [], blend: 1, maxAdjustment: 0.3,
        gbdts: [{ maxAdjustment: 0.3, trees: [{ feature: [-1], threshold: [0], left: [-1], right: [-1], value: [0] }] }],
      },
      assignment: {
        columns: [crossIdx], means: [0], scales: [1], mlps: [], blend: 1, maxAdjustment: 0.25,
        gbdts: [{ maxAdjustment: 0.25, trees: [{ feature: [crossIdx, -1, -1], threshold: [0.05, 0, 0], left: [1, -1, -1], right: [2, -1, -1], value: [0, 0, bonus] }] }],
      },
    },
  })
  // Player played a_tank, and only had z_tank in lineup (unplayed -> -0.075 * 0.74 = -0.0555 evidence discount).
  const candidate = player(0, [replay('a_tank', 1, { played: ['a_tank'], lineup: ['a_tank', 'z_tank'] })])
  const teammates = Array.from({ length: 7 }, (_, i) => player(i + 1, [replay('a_tank', i + 1)], { required: true }))
  const baseInput: SetupContext = {
    ...context,
    vehicles: { a_tank: vehicles.improvedTank, z_tank: vehicles.improvedTank },
    setup: { air: 0, spaa: 0, drone: 0, tank: 8 },
    players: [candidate, ...teammates],
    vehicleAlternatives: true,
    crossVehiclePriors: {
      z_tank: { global: [25, 40], byCap: { 107: [25, 40] } },
      a_tank: { global: [0, 40], byCap: { 107: [0, 40] } },
    },
  }
  // Small neural edge (+0.02) does not overcome the unplayed lineup discount (-0.0555): played vehicle must win.
  const [smallEdge] = recommendSquadronSetups({ ...baseInput, neuralModel: makeModel(0.02) }).recommendations
  const seatSmall = smallEdge!.assignments.find(s => s.key === 0)!
  assert.equal(seatSmall.vehicleId, 'a_tank')
  assert.equal(seatSmall.evidence, 'played')
  assert.ok(seatSmall.alternatives!.every(alt => alt.scoreDifference <= 0))
  // Large neural edge (+0.15) genuinely overcomes the lineup discount: z_tank wins and backup a_tank is negative.
  const [largeEdge] = recommendSquadronSetups({ ...baseInput, neuralModel: makeModel(0.15) }).recommendations
  const seatLarge = largeEdge!.assignments.find(s => s.key === 0)!
  assert.equal(seatLarge.vehicleId, 'z_tank')
  assert.equal(seatLarge.evidence, 'lineup')
  assert.ok(seatLarge.alternatives!.every(alt => alt.scoreDifference <= 0))
})

test('decomposed model keeps severe-gap safety penalty past LARGE_CAP_GAP so undertiered backups stay negative', () => {
  const width = SETUP_NEURAL_FEATURES.length
  const zeroModel: SetupNeuralModel = {
    version: SETUP_NEURAL_HYBRID_VERSION, scope: 'decomposed',
    means: [], scales: [], hiddenBias: [], inputWeights: [], outputWeights: [],
    blend: 1, caps: [107], transfer: true, brHistory: true, trainedThrough: START, validatedThrough: NOW,
    hybrid: {
      width,
      player: {
        columns: [0], means: [0], scales: [1], mlps: [], blend: 1, maxAdjustment: 0.3,
        gbdts: [{ maxAdjustment: 0.3, trees: [{ feature: [-1], threshold: [0], left: [-1], right: [-1], value: [0] }] }],
      },
      assignment: {
        columns: [0], means: [0], scales: [1], mlps: [], blend: 1, maxAdjustment: 0.25,
        gbdts: [{ maxAdjustment: 0.25, trees: [{ feature: [-1], threshold: [0], left: [-1], right: [-1], value: [0] }] }],
      },
    },
  }
  const earlier = START + STAGE_SWITCH_DELAY_SEC + 3_600
  const lowCap = replay('tank', 0, { startTime: earlier, endTime: earlier + 600, lineup: ['tank', 'improvedTank'] })
  const [rec] = recommendSquadronSetups({
    ...context, setup: { air: 0, spaa: 0, drone: 0, tank: 8 },
    players: [player(0, [lowCap])], neuralModel: zeroModel, vehicleAlternatives: true,
  }).recommendations
  const seat = rec!.assignments[0]!
  assert.equal(seat.vehicleId, 'improvedTank')
  assert.ok(seat.alternatives!.every(alt => alt.scoreDifference < 0))
})

test('a hybrid assignment with no player history retains the ordinary BR-gap penalty', () => {
  const component = {
    columns: [0], means: [0], scales: [1], mlps: [], blend: 1, maxAdjustment: 0.3,
    gbdts: [{ maxAdjustment: 0.3, trees: [{ feature: [-1], threshold: [0], left: [-1], right: [-1], value: [0] }] }],
  }
  const neuralModel: SetupNeuralModel = {
    version: SETUP_NEURAL_HYBRID_VERSION, scope: 'decomposed',
    means: [], scales: [], hiddenBias: [], inputWeights: [], outputWeights: [],
    blend: 1, caps: [107], trainedThrough: START, validatedThrough: NOW,
    hybrid: { width: SETUP_NEURAL_FEATURES.length, player: component, assignment: component },
  }
  const [rec] = recommendSquadronSetups({
    ...context, neuralModel, vehicleAlternatives: true,
    vehicles: {
      near: vehicles.improvedTank,
      lower: { ...vehicles.improvedTank, groundRbBr: 9.3 },
    },
    players: [player(0, [], { confirmedVehicles: [{ id: 'near' }, { id: 'lower' }] })],
    setup: { air: 0, spaa: 0, drone: 0, tank: 8 },
  }).recommendations
  const seat = rec!.assignments[0]!
  assert.equal(seat.vehicleId, 'near')
  assert.ok(Math.abs(seat.alternatives![0]!.scoreDifference + 0.021) < 1e-9)
})

test('confirmed aircraft BR narrows the cap gap while preserving catalog headroom', () => {
  const catalog = { aircraft: { ...vehicles.fighter, groundRbBr: 9.3, groundRbMaxBr: 11.0 } }
  const seat = prepareSetupNeuralSeats([], stages, catalog, 10.7, null, NOW)
  const base = seat('air', 'aircraft')
  const loadout = seat('air', 'aircraft', 10.3)
  const gap = SETUP_NEURAL_FEATURES.indexOf('brGap')
  const headroom = SETUP_NEURAL_FEATURES.indexOf('brHeadroom')
  assert.ok(Math.abs(loadout.features[gap]! - 0.4) < 1e-6)
  assert.ok(Math.abs(base.features[headroom]! - 1.7) < 1e-6)
  assert.equal(loadout.features[headroom], base.features[headroom])
})

test('complete eight-player setups emit lowest-cost reserve flex players and BR-gated counter-swaps', () => {
  const flexVehicles: VehicleDict = {
    ...vehicles,
    lowSpaa: { name: 'Low-tier SPAA', country: 'b', cls: 'AA', groundRbBr: 1.3 },
    arcadeAir: { name: 'Arcade jet', country: 'a', cls: 'F', groundRbBr: 10.3 },
  }
  // The three triggers need different players. A two-person reserve covers the two higher-priority conditions.
  const players = [
    player(0, [replay('fighter', 0), replay('fighter', 1), replay('improvedTank', 2)]),
    player(1, [replay('fighter', 0), replay('fighter', 1)]),
    player(2, [replay('spaa', 0), replay('spaa', 1), replay('improvedTank', 2)]),
    player(3, [replay('improvedTank', 0), replay('improvedTank', 1), replay('fighter', 2)]),
    player(4, [replay('improvedTank', 0)], { accountVehicles: [{ vehicleId: 'lowSpaa', battles: 80 }], accountOtherModeVehicles: ['arcadeAir'] }),
    player(5, [replay('improvedTank', 0)]),
    player(6, [replay('improvedTank', 0)]),
    player(7, [replay('improvedTank', 0)]),
  ]
  const [samBr] = recommendSquadronSetups({
    ...context, cap: 10.7, vehicles: flexVehicles, players, setup: { air: 2, spaa: 1, drone: 0, tank: 5 },
  }).recommendations
  const byTrigger = new Map(samBr!.counterPlans?.map(plan => [plan.trigger, plan.swaps]))
  assert.equal(byTrigger.get('noEnemyAir')?.[0]?.key, 2)
  assert.equal(byTrigger.get('noEnemyAir')?.[0]?.vehicleId, 'improvedTank')
  assert.equal(byTrigger.get('noEnemySpaa')?.[0]?.key, 3)
  assert.equal(byTrigger.get('noEnemySpaa')?.[0]?.vehicleId, 'fighter')
  assert.equal(byTrigger.has('heavyEnemySpaa'), false)
  assert.equal(byTrigger.has('heavyEnemyAir'), false, 'already has 1 SPAA')
  assert.deepEqual(samBr!.reserveKeys, [2, 3])
  const [withBackups] = recommendSquadronSetups({
    ...context, vehicles: flexVehicles, players, vehicleAlternatives: true, setup: { air: 2, spaa: 1, drone: 0, tank: 5 },
  }).recommendations
  assert.deepEqual(withBackups?.counterPlans, samBr!.counterPlans)
  // AB/SB-only aircraft and severely undertiered SPAA cannot support a counter.
  const allSwapIds = samBr!.counterPlans!.flatMap(plan => plan.swaps.map(swap => swap.vehicleId))
  assert.ok(!allSwapIds.includes('arcadeAir'))
  assert.ok(!allSwapIds.includes('lowSpaa'))

  // At gun-SPAA BR 8.7 (< 10.7), heavyEnemySpaa must NOT fire; and when spaa === 0 at BR 10.7, heavyEnemyAir fires while rejecting lowSpaa.
  const gunBrVehicles: VehicleDict = {
    fighter: { name: 'Jet 8.7', country: 'a', cls: 'F', groundRbBr: 8.7 },
    spaa: { name: 'Gun SPAA 8.3', country: 'b', cls: 'AA', groundRbBr: 8.3 },
    improvedTank: { name: 'Tank 8.7', country: 'b', cls: 'T', groundRbBr: 8.7 },
  }
  const [gunBr] = recommendSquadronSetups({
    ...context, cap: 8.7, vehicles: gunBrVehicles,
    players: players.map((candidate, key) => key === 3 ? player(3, [replay('improvedTank')]) : candidate),
    setup: { air: 2, spaa: 1, drone: 0, tank: 5 },
  }).recommendations
  assert.equal(gunBr!.counterPlans?.some(plan => plan.trigger === 'heavyEnemySpaa'), false)
  assert.equal(gunBr!.counterPlans?.some(plan => plan.trigger === 'noEnemyAir'), true)
  const [airCounter] = recommendSquadronSetups({
    ...context, vehicles: flexVehicles, players: players.map((candidate, key) => key === 3 ? player(3, [replay('improvedTank')]) : candidate),
    setup: { air: 2, spaa: 1, drone: 0, tank: 5 },
  }).recommendations
  assert.equal(airCounter!.counterPlans?.find(plan => plan.trigger === 'heavyEnemySpaa')?.swaps[0]?.key, 0)

  const noSpaaPlayers = players.map((candidate, key) => {
    if (key === 2) return player(2, [replay('improvedTank'), replay('spaa', 1)])
    if (key === 3) return player(3, [replay('improvedTank')])
    return candidate
  })
  const [zeroSpaa] = recommendSquadronSetups({
    ...context, cap: 10.7, vehicles: flexVehicles, players: noSpaaPlayers, setup: { air: 2, spaa: 0, drone: 0, tank: 6 },
  }).recommendations
  const heavyAirSwaps = zeroSpaa!.counterPlans?.find(plan => plan.trigger === 'heavyEnemyAir')?.swaps
  assert.equal(heavyAirSwaps?.length, 1)
  assert.equal(heavyAirSwaps?.[0]?.key, 2)
  assert.equal(heavyAirSwaps?.[0]?.vehicleId, 'spaa')
})

test('counter plans keep air defense against enemy air and replace SPAA with tanks against ground', () => {
  const players = [
    ...[0, 1].map(key => player(key, [replay('spaa'), replay('fighter', 1, { kills: 4, deaths: 0 }), replay('improvedTank', 2)])),
    ...Array.from({ length: 6 }, (_, index) => player(index + 2, [replay('improvedTank')])),
  ]
  const [rec] = recommendSquadronSetups({
    ...context, players, setup: { air: 0, spaa: 2, drone: 0, tank: 6 },
  }).recommendations

  const noEnemyAir = rec!.counterPlans?.find(plan => plan.trigger === 'noEnemyAir')
  assert.deepEqual(noEnemyAir?.swaps.map(swap => swap.toRole), ['tank', 'tank'])
  const noEnemySpaa = rec!.counterPlans?.find(plan => plan.trigger === 'noEnemySpaa')
  assert.deepEqual(noEnemySpaa?.swaps.map(swap => [swap.fromRole, swap.toRole]), [['spaa', 'air']])
  assert.ok(noEnemySpaa!.swaps[0]!.scoreDifference > noEnemyAir!.swaps[0]!.scoreDifference)

  const [unfilled] = recommendSquadronSetups({
    ...context, players: [players[0]!, player(1), ...players.slice(2)], setup: { air: 0, spaa: 2, drone: 0, tank: 6 },
  }).recommendations
  assert.equal(unfilled!.assignments.filter(seat => seat.role === 'spaa' && seat.vehicleId).length, 1)
  assert.equal(unfilled!.counterPlans?.some(plan => plan.trigger === 'noEnemySpaa'), false)
})

test('a second reserve waits only if its joint equipment change fits the counter budget', () => {
  const players = [
    ...[0, 1].map(key => player(key, [replay('spaa'), replay('improvedTank', 1)])),
    ...Array.from({ length: 6 }, (_, index) => player(index + 2, [replay('improvedTank')])),
  ]
  const [rec] = recommendSquadronSetups({
    ...context, players, setup: { air: 0, spaa: 2, drone: 0, tank: 6 },
    equipmentFor: () => ({ maxDelta: 0.3, pairScore: (a, b) =>
      a.accountId === '1' && b.accountId === '2' && a.role === 'tank' && b.role === 'tank' ? -0.3 : 0 }),
  }).recommendations
  const noEnemyAir = rec!.counterPlans?.find(plan => plan.trigger === 'noEnemyAir')
  assert.equal(noEnemyAir?.swaps.length, 1)
  assert.deepEqual(rec!.reserveKeys, noEnemyAir?.swaps.map(swap => swap.key))
  assert.ok(noEnemyAir!.swaps[0]!.scoreDifference >= -0.22)
})

test('a marginal second reserve becomes feasible after the lead reserve changes equipment', () => {
  const players = [
    ...[0, 1].map(key => player(key, [replay('spaa'), replay('improvedTank', 1)])),
    ...Array.from({ length: 6 }, (_, index) => player(index + 2, [replay('improvedTank')])),
  ]
  const [rec] = recommendSquadronSetups({
    ...context, players, setup: { air: 0, spaa: 2, drone: 0, tank: 6 },
    equipmentFor: () => ({ maxDelta: 0.3, pairScore: (a, b) => {
      if (a.accountId !== '1' || b.accountId !== '2' || b.role !== 'tank') return 0
      return a.role === 'spaa' ? -0.28 : 0.07
    } }),
  }).recommendations
  const swaps = rec!.counterPlans?.find(plan => plan.trigger === 'noEnemyAir')?.swaps
  assert.deepEqual(swaps?.map(({ key }) => key), [0, 1])
  assert.ok(swaps!.every(swap => swap.scoreDifference >= -0.22))
})

test('two reserves can choose different vehicles when their individually preferred pair fits poorly', () => {
  const players = [
    ...[0, 1].map(key => player(key, [replay('spaa'), replay('improvedTank', 1), replay('secondTank', 2)])),
    ...Array.from({ length: 6 }, (_, index) => player(index + 2, [replay('improvedTank')])),
  ]
  const [rec] = recommendSquadronSetups({
    ...context, vehicles: { ...vehicles, secondTank: vehicles.improvedTank },
    players, setup: { air: 0, spaa: 2, drone: 0, tank: 6 },
    equipmentFor: () => ({ maxDelta: 0.3, pairScore: (a, b) => {
      if (a.accountId !== '1' || b.accountId !== '2') return 0
      if (a.vehicleId === 'improvedTank' && b.vehicleId === 'improvedTank') return -0.3
      return a.vehicleId === 'improvedTank' && b.vehicleId === 'secondTank' ? 0.07 : 0
    } }),
  }).recommendations
  const swaps = rec!.counterPlans?.find(plan => plan.trigger === 'noEnemyAir')?.swaps
  assert.deepEqual(swaps?.map(({ key, vehicleId }) => [key, vehicleId]), [[0, 'improvedTank'], [1, 'secondTank']])
  assert.deepEqual(rec!.reserveKeys, [0, 1])
})

test('validated matchup effects choose the reserve with the greater expected gain and avoid idle reserves', () => {
  const players = [
    player(0, [replay('spaa'), replay('improvedTank', 1)]),
    player(1, [replay('improvedTank'), replay('fighter', 1)]),
    ...Array.from({ length: 6 }, (_, index) => player(index + 2, [replay('improvedTank')])),
  ]
  const input: SetupContext = { ...context, players, setup: { air: 0, spaa: 1, drone: 0, tank: 7 } }
  const [unmodeled] = recommendSquadronSetups(input).recommendations
  assert.deepEqual(unmodeled?.reserveKeys, [0, 1])
  const adjustments = Array<number>(SETUP_ROLE_MIX_SIZE).fill(0)
  adjustments[setupRoleMixKey(1, 1)] = 0.25
  const [modeled] = recommendSquadronSetups({ ...input,
    counterScenarios: [{ air: 0, spaa: 0, weight: 1, adjustments }],
  }).recommendations
  assert.deepEqual(modeled?.reserveKeys, [1])
  assert.deepEqual(modeled?.counterPlans?.map(plan => plan.trigger), ['noEnemySpaa'])
  const [noGain] = recommendSquadronSetups({ ...input,
    counterScenarios: [{ air: 2, spaa: 1, weight: 1, adjustments }],
  }).recommendations
  assert.equal(noGain?.reserveKeys, undefined)
})
