import assert from 'node:assert/strict'
import { availableParallelism } from 'node:os'
import test from 'node:test'
import type { SetupNeuralExamples } from './setup-neural-data.js'
import { SETUP_NEURAL_FEATURES, SETUP_NEURAL_V9_FEATURE_COUNT } from './setup-neural-features.js'
import {
  compatibleSetupNeuralModel, SETUP_NEURAL_HYBRID_VERSION, SETUP_NEURAL_MAX_ADJUSTMENT,
  SETUP_NEURAL_MAX_OPENING_ADJUSTMENT, SETUP_NEURAL_OPENING_VERSION, SETUP_NEURAL_VERSION,
  setupNeuralAdjustment, setupNeuralAssignmentAdjustment, setupNeuralPlayerAdjustment,
  supportsSetupNeuralCap, usesSetupOpening, validSetupNeuralModel, type SetupNeuralModel,
} from './setup-neural-model.js'
import { trainSetupHybridParallel } from './setup-hybrid-train.js'
import { fitSetupOpeningTargets, fitSetupOpeningTargetsParallel } from './setup-neural-opening-fit.js'
import { setupSharedArray } from './setup-neural-workers.js'
import { trainSetupNeural, trainSetupNeuralParallel } from './setup-neural-train.js'
import { frozenPairIndices, SetupAssignmentPairMatcher, teamWon } from './setup-neural-pairs.js'

const DAY = 86_400
const NOW = 21_000 * DAY
const SEATS = 16
const WIDTH = 2
const PER_DAY = 800
const DAYS = 20

const saved: SetupNeuralModel = {
  version: SETUP_NEURAL_VERSION, means: [0, 0], scales: [1, 1],
  inputWeights: [1, 0], hiddenBias: [0], outputWeights: [0.5],
  blend: 1, caps: [97], trainedThrough: NOW - 12 * DAY, validatedThrough: NOW - 7 * DAY,
}

function pairedFixtureTeams(data: SetupNeuralExamples, matches: Iterable<number>): Uint32Array {
  const matcher = new SetupAssignmentPairMatcher()
  const teams: number[] = []
  for (const match of matches) {
    for (let side = 0; side < 2; side++) {
      const team = 2 * match + side
      const previous = matcher.previous(team, data.rosters[team]!, data.assignments[team]!, data.caps[match]!, data.startsAt[match]!)
      if (previous !== null && teamWon(data.winner, previous) !== teamWon(data.winner, team)) teams.push(previous, team)
    }
  }
  return Uint32Array.from(teams)
}

function examples(reverseHoldout = false): SetupNeuralExamples {
  const count = DAYS * PER_DAY
  const features = new Float32Array(count * SEATS * WIDTH)
  const baseline = new Float32Array(count)
  const winner = new Uint8Array(count)
  const startsAt = new Uint32Array(count)
  const availableAt = new Uint32Array(count)
  const targetSide = new Int8Array(count)
  const support = new Uint8Array(count * SEATS).fill(1)
  const caps = new Uint8Array(count).fill(97)
  const rosters = Uint32Array.from({ length: 2 * count }, (_, team) => 2 * Math.floor(team / 4) + team % 2 + 1)
  const assignments = Uint32Array.from({ length: 2 * count }, (_, team) => team + 1)
  let state = 431
  const random = () => ((state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0) / 0x1_0000_0000)
  for (let match = 0; match < count; match++) {
    const day = Math.floor(match / PER_DAY)
    startsAt[match] = NOW - (DAYS - day) * DAY + Math.floor((match % PER_DAY) * DAY / PER_DAY)
    availableAt[match] = startsAt[match]! + 90
    baseline[match] = 2 * random() - 1
    targetSide[match] = match % 15 === 0 ? 1 : 0
    let total = 0
    for (let seat = 0; seat < SEATS; seat++) {
      const offset = (match * SEATS + seat) * WIDTH
      const value = 2 * random() - 1
      features[offset] = value
      features[offset + 1] = 2 * random() - 1
      total += value * (seat < SEATS / 2 ? 1 : -1)
    }
    const effect = reverseHoldout && day >= DAYS - 6 ? -0.8 : 0.8
    winner[match] = Number(random() < 1 / (1 + Math.exp(-(baseline[match]! + effect * total))))
  }
  const data = { features, baseline, winner, startsAt, availableAt, targetSide, support, caps, rosters, assignments, productionCap: 97 }
  // Synthetic assignment covariates and opponent strength are drawn independently of every earlier result.
  const teams = pairedFixtureTeams(data, winner.keys())
  const seats = SEATS / 2
  const frozenFeatures = new Float32Array(teams.length * seats * WIDTH)
  for (const [index, team] of teams.entries()) {
    frozenFeatures.set(features.subarray(team * seats * WIDTH, (team + 1) * seats * WIDTH), index * seats * WIDTH)
  }
  const frozenPairs = { teams, features: frozenFeatures, support: new Uint8Array(teams.length * seats).fill(1),
    baseline: Float32Array.from(teams, team => (team % 2 === 0 ? 1 : -1) * baseline[Math.floor(team / 2)]!) }
  return { ...data, frozenPairs }
}

test('validated model applies a bounded correction only to compatible, supported assignments', () => {
  assert.ok(validSetupNeuralModel(JSON.parse(JSON.stringify(saved)), WIDTH))
  assert.equal(validSetupNeuralModel(saved, WIDTH + 1), false)
  assert.ok(!validSetupNeuralModel({ ...saved, scales: [0, 1] }))
  assert.ok(!validSetupNeuralModel({ ...saved, caps: [97, 97] }))
  assert.ok(!validSetupNeuralModel({ ...saved, validatedThrough: saved.trainedThrough - 1 }))
  const adjustment = setupNeuralAdjustment(saved, [1, 0], true, 9.7)
  assert.ok(adjustment > 0 && adjustment < SETUP_NEURAL_MAX_ADJUSTMENT)
  assert.equal(setupNeuralAdjustment(saved, [-1, 0], true, 9.7), -adjustment)
  assert.equal(setupNeuralAdjustment(saved, [1, 0], false, 9.7), 0)
  assert.equal(setupNeuralAdjustment(saved, [1, 0], true, 10.7), 0)
  assert.equal(setupNeuralAdjustment(saved, [1], true, 9.7), 0)
  assert.equal(setupNeuralAdjustment(saved, [NaN, 0], true, 9.7), 0)
  assert.equal(supportsSetupNeuralCap(saved, 9.7), true)
  const second = { hiddenBias: [0], inputWeights: [0, 0], outputWeights: [0], linearWeights: [-0.5, 0] }
  const ensemble = { ...saved, members: [second] }
  assert.ok(validSetupNeuralModel(ensemble, WIDTH))
  assert.equal(validSetupNeuralModel({ ...ensemble, members: [second, second, second] }, WIDTH), false)
  assert.equal(validSetupNeuralModel({ ...ensemble, members: [{ ...second, linearWeights: [Infinity, 1] }] }, WIDTH), false)
  assert.equal(setupNeuralAdjustment(ensemble, [1, 0]), (adjustment + setupNeuralAdjustment({ ...saved, ...second }, [1, 0])) / 2)
  const legacy = { ...saved, version: 1 as const, means: Array<number>(46).fill(0), scales: Array<number>(46).fill(1),
    inputWeights: [1, ...Array<number>(45).fill(0)] }
  assert.ok(compatibleSetupNeuralModel(legacy, 58))
  assert.equal(compatibleSetupNeuralModel(legacy, 45), false)
  assert.equal(compatibleSetupNeuralModel(saved, WIDTH + 1), false)
  const oldInput = [1, ...Array<number>(45).fill(0)]
  assert.equal(setupNeuralAdjustment(legacy, oldInput), setupNeuralAdjustment(legacy, [...oldInput, 9, 3]))
})

test('pairs keep the same eight, changed assignments and a common BR within one session across side switches', () => {
  const data = examples()
  data.rosters.set([1, 2, 3, 1, 1, 4, 1, 5, 6, 1])
  data.assignments.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 7])
  data.winner.set([1, 1, 0, 1, 1])
  data.caps[2] = 87
  assert.equal(teamWon(data.winner, 3), 0)
  assert.deepEqual([...pairedFixtureTeams(data, [0, 1, 2, 3, 4])], [0, 3])
  data.startsAt[1] = data.startsAt[0]! + 6 * 3_600 + 1
  assert.deepEqual([...pairedFixtureTeams(data, [0, 1])], [])
})

test('supervised regressions use available earlier targets and their shards agree with the serial fit', async () => {
  const width = 2
  const seats = 4 * SEATS
  const normalized = setupSharedArray(Int8Array, width * seats)
  const support = setupSharedArray(Uint8Array, seats).fill(1)
  const targets = setupSharedArray(Uint16Array, seats)
  for (let i = 0; i < seats; i++) {
    normalized[width * i] = i % 2 ? 60 : -60
    targets[i] = i % 2 ? (i < SEATS * 2 ? 2 : 257) : 1
  }
  support[0] = 0
  targets[1] = 0
  const input = { normalized, support, targets, training: [0, 1], matchWeights: new Float64Array([1, 0.8, 1, 1]), width, columns: [0, 1] }
  const serial = fitSetupOpeningTargets(input)
  assert.equal(serial.count, 2 * SEATS - 2)
  assert.ok(serial.predictors[0]!.weights[0]! > 0)
  assert.ok(serial.predictors[1]!.weights[0]! > 0)
  const parallel = await fitSetupOpeningTargetsParallel(input, Math.min(2, availableParallelism()))
  assert.equal(parallel.count, serial.count)
  for (const [i, predictor] of parallel.predictors.entries()) {
    assert.ok(Math.abs(predictor.bias - serial.predictors[i]!.bias) < 1e-10)
    assert.ok(predictor.weights.every((value, column) => Math.abs(value - serial.predictors[i]!.weights[column]!) < 1e-10))
  }
  targets.fill(257, 2 * SEATS)
  assert.deepEqual(fitSetupOpeningTargets(input), serial)
  // A clone failure on startup can be recovered from the same training arrays.
  const uncloneable = { ...input, workerOnly: () => false }
  assert.deepEqual(await fitSetupOpeningTargetsParallel(uncloneable, Math.min(2, availableParallelism())), serial)
})

test('version 8 scores supported equipment from stored supervision without requiring replay features', () => {
  const width = SETUP_NEURAL_FEATURES.length
  const zeros = Array<number>(width).fill(0)
  const features = [...zeros]
  features[0] = 1
  const model: SetupNeuralModel = {
    ...saved, version: SETUP_NEURAL_OPENING_VERSION, scope: 'assignment', means: zeros,
    scales: zeros.map(() => 1), inputWeights: zeros, outputWeights: [0],
    openingCorrection: { bias: 0, weights: [0.3, ...zeros.slice(1)] },
  }
  const roundTrip: unknown = JSON.parse(JSON.stringify(model))
  assert.ok(compatibleSetupNeuralModel(roundTrip, width))
  assert.equal(usesSetupOpening(roundTrip), false)
  const score = setupNeuralAdjustment(roundTrip, features, true, 9.7)
  assert.ok(score > 0 && score < SETUP_NEURAL_MAX_OPENING_ADJUSTMENT)
  assert.equal(setupNeuralAdjustment(roundTrip, features, false, 9.7), 0)
  assert.equal(setupNeuralAdjustment(roundTrip, features, true, 10.7), 0)
  assert.equal(setupNeuralAdjustment({ ...roundTrip, opening: true }, features), score)
  assert.equal(validSetupNeuralModel({ ...roundTrip, version: SETUP_NEURAL_VERSION }), false)
  assert.equal(validSetupNeuralModel({ ...roundTrip, openingCorrection: { bias: 0, weights: [1] } }), false)
})

test('earlier available results train a useful network and the latest holdout is consumed only once', async () => {
  const data = examples()
  // The first battle cannot contribute to an earlier fit if its result arrived after tuning started.
  data.availableAt[0] = NOW - 10 * DAY
  // This future result cannot determine either the holdout size or the active cap.
  data.availableAt[data.winner.length - 1] = NOW + 1
  data.caps[data.winner.length - 1] = 107
  const reviewedDuringHoldout = { ...saved, validatedThrough: NOW - 2 * DAY }
  const fit = await trainSetupNeuralParallel(data, NOW, undefined, availableParallelism(), reviewedDuringHoldout)
  assert.equal(fit.reason, 'adopted')
  assert.equal(fit.trainingCount, 9 * PER_DAY - 1)
  assert.equal(fit.tuningCount, 5 * PER_DAY)
  assert.equal(fit.holdoutCount, 6 * PER_DAY - 1)
  assert.ok(fit.model)
  assert.deepEqual(fit.model.caps, [97])
  assert.ok(fit.model.trainedThrough < NOW - 6 * DAY)
  assert.equal(fit.model.validatedThrough, NOW)
  assert.ok(fit.evaluation?.all.upper95 !== null && fit.evaluation!.all.upper95! < 0)
  assert.ok(fit.evaluation!.capSameRoster.count >= 80 && fit.evaluation!.capSameRoster.difference! < 0)
  assert.equal(fit.evaluation!.benchmark?.count, fit.holdoutCount)
  assert.equal(fit.evaluation!.benchmarkSameRoster?.count, fit.evaluation!.capSameRoster.count)
  const close = fit.evaluation!.capCloseSameRoster
  assert.ok(close.count > 0 && close.count < fit.evaluation!.capSameRoster.count)
  assert.equal(fit.evaluation!.benchmarkCloseSameRoster?.count, close.count)
  assert.equal(fit.evaluation!.benchmarkFresh?.count, 2 * PER_DAY - 2)
  const fresh = Array.from(data.startsAt.keys()).filter(i => data.availableAt[i]! < NOW && data.startsAt[i]! > reviewedDuringHoldout.validatedThrough)
  assert.equal(fit.evaluation!.benchmarkFreshSameRoster?.count, frozenPairIndices(data, fresh).length)
  assert.ok(fit.selectedFits.length >= 1 && fit.selectedFits.length <= 3)
  assert.equal(fit.workers, availableParallelism())
  assert.equal(fit.fitCount, Math.max(28, availableParallelism()))
  const repeated = trainSetupNeural(data, NOW, fit.model)
  assert.equal(repeated.reason, 'insufficient-new-results')
  assert.equal(repeated.model, fit.model)
})

test('a population fit leaves both sides of withheld squads out of training and tuning', async () => {
  const data = examples()
  const clans = new Uint32Array(data.winner.length * 2)
  const withheldClans = new Set([3, 4])
  let training = 0
  let tuning = 0
  let withheldMatches = 0
  for (const [match, start] of data.startsAt.entries()) {
    const pair = Math.floor(match / 2)
    const withheld = pair % 7 === 0
    const side = Math.floor(pair / 7) % 2
    clans[2 * match] = withheld && side === 0 ? 3 : 1
    clans[2 * match + 1] = withheld && side === 1 ? 4 : 2
    if (start >= NOW - 6 * DAY) withheldMatches += Number(withheld)
    else if (!withheld && start >= NOW - 11 * DAY) tuning++
    else if (!withheld) training++
  }
  data.matchRoles = { clans, mixes: new Uint8Array(clans.length), opposition: new Float32Array(data.winner.length) }
  data.withheldClans = withheldClans
  const fit = await trainSetupNeuralParallel(data, NOW)
  assert.equal(fit.trainingCount, training)
  assert.equal(fit.tuningCount, tuning)
  assert.equal(fit.evaluation?.population?.squadrons, withheldClans.size)
  assert.equal(fit.evaluation?.population?.matches.count, withheldMatches)
  assert.ok(fit.evaluation!.population!.sameRoster.count > 0)
  assert.equal(fit.adopted, true)
})

test('a transfer fit predicts a BR withheld from both training and tuning', async () => {
  const data = examples()
  data.caps.fill(87)
  data.caps.fill(97, 0, PER_DAY / 2)
  data.caps.fill(97, 9 * PER_DAY, 9 * PER_DAY + PER_DAY / 2)
  data.caps.fill(97, 14 * PER_DAY)
  data.transfer = { withheldCaps: new Set([97]) }
  const fit = await trainSetupNeuralParallel(data, NOW)
  assert.equal(fit.trainingCount, 9 * PER_DAY - PER_DAY / 2)
  assert.equal(fit.tuningCount, 5 * PER_DAY - PER_DAY / 2)
  assert.equal(fit.evaluation?.cap.count, 6 * PER_DAY)
  assert.ok(fit.model?.transfer)
  assert.deepEqual(fit.model.caps, [87])
  assert.equal(supportsSetupNeuralCap(fit.model, 4.7), true)
  assert.equal(supportsSetupNeuralCap(fit.model, 25.6), false)
})

test('pair evaluation uses only the common-cutoff assignments and splits on both observed matches', async () => {
  const data = examples()
  const pairs = data.frozenPairs!
  const firstMatch = Math.floor(pairs.teams[0]! / 2)
  const secondMatch = Math.floor(pairs.teams[1]! / 2)
  assert.ok(frozenPairIndices(data, [firstMatch, secondMatch]).length > 0)
  assert.equal(frozenPairIndices(data, [firstMatch]).length, 0)
  assert.equal(frozenPairIndices(data, [secondMatch]).length, 0)
  // Holdout assignments have identical pre-first measurements. Ordinary per-match histories still predict
  // their winners strongly and must never enter this conditional comparison, including the saved benchmark.
  const teamWidth = SEATS / 2 * WIDTH
  for (let first = 0; first < pairs.teams.length; first += 2) {
    if (data.startsAt[Math.floor(pairs.teams[first]! / 2)]! < NOW - 6 * DAY) continue
    pairs.features.copyWithin((first + 1) * teamWidth, first * teamWidth, (first + 1) * teamWidth)
  }
  const result = await trainSetupNeuralParallel(data, NOW, undefined, availableParallelism(), saved)
  assert.ok(result.evaluation!.all.difference! < 0)
  assert.ok(result.evaluation!.capSameRoster.count >= 80)
  assert.equal(result.evaluation!.capSameRoster.difference, 0)
  assert.equal(result.evaluation!.benchmarkSameRoster!.difference, 0)
  delete data.frozenPairs
  assert.equal(frozenPairIndices(data, [firstMatch, secondMatch]).length, 0)
})

test('a validated player-only fit improves roster scoring while keeping the ordering of every fixed eight', async () => {
  const data = examples()
  const width = SETUP_NEURAL_FEATURES.length
  const experience = SETUP_NEURAL_FEATURES.indexOf('experience')
  const air = SETUP_NEURAL_FEATURES.indexOf('air')
  const original = data.features
  data.features = new Float32Array(data.support.length * width)
  for (let i = 0; i < data.support.length; i++) {
    data.features[i * width] = 0.5 + original[i * WIDTH]! / 4
    data.features[i * width + experience] = 2
    data.features[i * width + air] = Number(original[i * WIDTH + 1]! > 0)
  }
  // General player histories remain available when nobody has a tracked prior start in the selected vehicle.
  data.support.fill(0)
  data.support[0] = 1
  const pairs = data.frozenPairs!
  pairs.features = new Float32Array(pairs.support.length * width)
  pairs.support.fill(0)
  for (let i = 0; i < pairs.support.length; i++) {
    pairs.features[i * width + experience] = 2
    pairs.features[i * width + air] = Number(i % SEATS < SEATS / 2)
  }
  const fit = await trainSetupNeuralParallel(data, NOW, undefined, availableParallelism())
  assert.equal(fit.selectedScope, 'player')
  assert.deepEqual(fit.scopes.map(({ scope, passed }) => [scope, passed]), [['assignment', false], ['player', true]])
  assert.equal(fit.workers, availableParallelism())
  assert.equal(fit.fitCount, Math.max(56, availableParallelism()))
  assert.ok(fit.evaluation!.cap.upper975! < 0)
  assert.ok(fit.evaluation!.cap.upper975! >= fit.evaluation!.cap.upper95!)
  assert.equal(fit.evaluation!.capSameRoster.difference, 0)
  const personal = data.features.slice(0, width)
  const assigned = setupNeuralAdjustment(fit.model!, personal, true, 9.7)
  assert.notEqual(assigned, 0)
  personal[air] = 1 - personal[air]!
  assert.equal(setupNeuralAdjustment(fit.model!, personal, false, 9.7), assigned)
})

test('new weights lose on a changed chronological holdout and the earlier model is retained', async () => {
  const fit = await trainSetupNeuralParallel(examples(true), NOW, saved)
  assert.equal(fit.reason, 'no-improvement')
  assert.equal(fit.adopted, false)
  assert.equal(fit.model, saved)
  assert.ok((fit.evaluation?.all.difference ?? 0) > 0)
  assert.ok(fit.evaluation!.capCloseSameRoster.count > 0)
  assert.equal(fit.evaluation!.previousCloseSameRoster!.count, fit.evaluation!.capCloseSameRoster.count)
  assert.equal(fit.evaluation!.previousCloseSameRoster!.candidateLoss, fit.evaluation!.capCloseSameRoster.candidateLoss)
})

test('a reparse gap moves tuning earlier without accepting any later result or training on its selected dates', () => {
  const data = examples()
  data.availableAt.fill(NOW - DAY, 9 * PER_DAY, 14 * PER_DAY)
  data.productionCap = 107
  const fit = trainSetupNeural(data, NOW, saved)
  assert.equal(fit.tuningStartsAt, NOW - 14 * DAY)
  assert.equal(fit.tuningCount, 3 * PER_DAY)
  assert.equal(fit.trainingCount, 6 * PER_DAY)
  assert.equal(fit.adopted, false)
  assert.equal(fit.model, saved)
  assert.equal(fit.fitCount, 0)
  assert.throws(() => trainSetupNeural(data, NOW, undefined, { ...saved, caps: [107], trainedThrough: NOW - DAY }), /predate the holdout/)
})

test('version 9 decomposed hybrid combines 2-layer SiLU MLP and GBDT additively across player and assignment heads', () => {
  const width = SETUP_NEURAL_FEATURES.length
  const expIdx = SETUP_NEURAL_FEATURES.indexOf('experience')
  const crossIdx = SETUP_NEURAL_FEATURES.indexOf('crossVehiclePrior')
  const model: SetupNeuralModel = {
    version: SETUP_NEURAL_HYBRID_VERSION, scope: 'decomposed',
    means: [], scales: [], hiddenBias: [], inputWeights: [], outputWeights: [],
    blend: 0.8, caps: [97], transfer: true, brHistory: true, trainedThrough: NOW - 2 * DAY, validatedThrough: NOW,
    hybrid: {
      width,
      player: {
        columns: [0, expIdx], means: [0, 0], scales: [1, 1],
        mlps: [{
          activation: 'silu', hiddenBias: [0, 0], inputWeights: [1, 0, 0, 1],
          hidden2Bias: [0], hidden2Weights: [0.5, 0.5], outputWeights: [0.4], linearWeights: [0.1, 0],
        }],
        gbdts: [{ maxAdjustment: 0.3, trees: [{ feature: [0, -1, -1], threshold: [0.2, 0, 0], left: [1, -1, -1], right: [2, -1, -1], value: [0, -0.1, 0.1] }] }],
        gbdtWeight: 0.6, blend: 0.9, maxAdjustment: 0.35,
      },
      assignment: {
        columns: [crossIdx], means: [0], scales: [1], mlps: [],
        gbdts: [{ maxAdjustment: 0.25, trees: [{ feature: [crossIdx, -1, -1], threshold: [0, 0, 0], left: [1, -1, -1], right: [2, -1, -1], value: [0, -0.05, 0.08] }] }],
        gbdtWeight: 1, blend: 0.75, maxAdjustment: 0.25,
      },
    },
  }
  const roundTrip: unknown = JSON.parse(JSON.stringify(model))
  assert.ok(compatibleSetupNeuralModel(roundTrip, width))
  assert.equal(validSetupNeuralModel({ ...model, scope: 'player' }, width), false)
  const features = new Array<number>(width).fill(0)
  features[0] = 0.8
  features[expIdx] = 2
  features[crossIdx] = 0.2
  const pScore = setupNeuralPlayerAdjustment(roundTrip, features, 9.7)
  const aScore = setupNeuralAssignmentAdjustment(roundTrip, features, true, 9.7)
  const total = setupNeuralAdjustment(roundTrip, features, true, 9.7)
  assert.ok(pScore > 0)
  assert.ok(aScore > 0)
  assert.ok(Math.abs(total - (pScore + aScore)) < 1e-12)
  // Changing assignment-only feature leaves player adjustment invariant.
  features[crossIdx] = -0.2
  assert.equal(setupNeuralPlayerAdjustment(roundTrip, features, 9.7), pScore)
  assert.ok(setupNeuralAssignmentAdjustment(roundTrip, features, true, 9.7) < aScore)
  // Unsupported player (experience === 0) returns 0 for both heads.
  features[expIdx] = 0
  assert.equal(setupNeuralPlayerAdjustment(roundTrip, features, 9.7), 0)
  assert.equal(setupNeuralAssignmentAdjustment(roundTrip, features, true, 9.7), 0)
})

/** Adjacent games share the same simulated players and frozen histories, with independent vehicle choices. */
function addHybridFixturePairs(data: SetupNeuralExamples, width: number): void {
  const matches: number[] = []
  for (let first = 0; first + 1 < data.startsAt.length; first += 2) {
    const second = first + 1
    for (const side of [0, 1]) data.rosters[2 * second + side] = data.rosters[2 * first + side]!
    if (data.winner[first] !== data.winner[second]) matches.push(first, second)
  }
  const features = new Float32Array(matches.length * (SEATS / 2) * width)
  for (const [index, match] of matches.entries()) {
    const firstSeat = SEATS * match
    features.set(data.features.subarray(firstSeat * width, (firstSeat + SEATS / 2) * width), index * (SEATS / 2) * width)
  }
  data.frozenPairs = { features, teams: Uint32Array.from(matches, match => 2 * match),
    support: new Uint8Array(matches.length * (SEATS / 2)).fill(1), baseline: Float32Array.from(matches, match => data.baseline[match]!) }
}

test('trainSetupHybridParallel validates wins and setup changes, and waits for fresh results before replacing a model', async () => {
  const width = SETUP_NEURAL_FEATURES.length
  const expIdx = SETUP_NEURAL_FEATURES.indexOf('experience')
  const crossIdx = SETUP_NEURAL_FEATURES.indexOf('crossVehiclePrior')
  const days = 16
  const perDay = 640
  const count = days * perDay
  const features = new Float32Array(count * SEATS * width)
  const baseline = new Float32Array(count)
  const winner = new Uint8Array(count)
  const startsAt = new Uint32Array(count)
  const availableAt = new Uint32Array(count)
  const targetSide = new Int8Array(count)
  const support = new Uint8Array(count * SEATS).fill(1)
  const caps = new Uint8Array(count).fill(87)
  const rosters = Uint32Array.from({ length: 2 * count }, (_, team) => team + 1)
  const assignments = Uint32Array.from({ length: 2 * count }, (_, team) => team + 1)
  const clans = new Uint32Array(2 * count)
  const withheldClans = new Set([99])
  const playerSkill = new Float32Array(SEATS)
  let state = 777
  const rand = () => ((state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0) / 0x1_0000_0000)
  for (let m = 0; m < count; m++) {
    const day = Math.floor(m / perDay)
    startsAt[m] = NOW - (days - day) * DAY + Math.floor((m % perDay) * DAY / perDay)
    availableAt[m] = startsAt[m]! + 90
    baseline[m] = 0.6 * (2 * rand() - 1)
    clans[2 * m] = Math.floor(m / 2) % 3 === 0 ? 99 : 1
    clans[2 * m + 1] = 2
    let pSignal = 0
    let aSignal = 0
    for (let s = 0; s < SEATS; s++) {
      const off = (m * SEATS + s) * width
      if (m % 2 === 0) playerSkill[s] = 2 * rand() - 1
      const skill = playerSkill[s]!
      const meta = 2 * rand() - 1
      features[off] = skill
      features[off + expIdx] = 2.5
      features[off + crossIdx] = meta
      const sign = s < SEATS / 2 ? 1 : -1
      pSignal += sign * (skill > 0 ? 0.35 : -0.35)
      aSignal += sign * (meta > 0 ? 0.25 : -0.25)
    }
    winner[m] = Number(rand() < 1 / (1 + Math.exp(-(baseline[m]! + pSignal + aSignal))))
  }
  const data: SetupNeuralExamples = {
    features, baseline, winner, startsAt, availableAt, targetSide, support, caps, rosters, assignments,
    productionCap: 87,
    matchRoles: { clans, mixes: new Uint8Array(2 * count), opposition: new Float32Array(count) },
    withheldClans,
  }
  addHybridFixturePairs(data, width)
  const specialist = await trainSetupHybridParallel(data, NOW, { requireSquadronHoldout: true, holdoutDays: 3, tuningDays: 3 })
  assert.equal(specialist.reason, 'insufficient-new-results')
  assert.equal(specialist.fitCount, 0)
  const result = await trainSetupHybridParallel(data, NOW, { threads: availableParallelism(), holdoutDays: 3, tuningDays: 3 })
  assert.equal(result.adopted, true)
  assert.equal(result.reason, 'adopted')
  assert.ok(result.model && compatibleSetupNeuralModel(result.model, width))
  assert.equal(result.model.version, SETUP_NEURAL_HYBRID_VERSION)
  assert.equal(result.model.scope, 'decomposed')
  assert.ok(result.model.hybrid?.assignment)
  assert.ok((result.evaluation?.all.difference ?? 0) < -0.02)
  assert.ok((result.evaluation?.reserved?.all.difference ?? 0) < -0.02)
  assert.ok((result.evaluation?.all.candidateLoss ?? 1) < (result.evaluation?.playerOnly.candidateLoss ?? 0))
  assert.ok((result.evaluation?.capSameRoster.count ?? 0) >= 80)
  assert.ok((result.evaluation?.assignmentSameRoster.difference ?? 0) < 0)
  const retry = await trainSetupHybridParallel(data, NOW, { previous: result.model, holdoutDays: 3, tuningDays: 3 })
  assert.equal(retry.reason, 'insufficient-new-results')
  assert.equal(retry.holdoutCount, 0)
  assert.equal(retry.fitCount, 0)
  assert.equal(retry.adopted, false)
  const incumbentCutoff = NOW - 2 * DAY
  const recentIncumbent = { ...result.model, validatedThrough: incumbentCutoff }
  const fresh = await trainSetupHybridParallel(data, NOW, { previous: recentIncumbent, holdoutDays: 3, tuningDays: 3 })
  assert.equal(fresh.split.holdoutStartsAt, incumbentCutoff + 1)
  assert.equal(fresh.holdoutCount, 2 * perDay - 1)
  assert.equal(fresh.reason, 'insufficient-new-results')
})

test('width-100 v9 hybrid models remain compatible with width-115 feature vectors and transfer mode fits decomposed heads', async () => {
  const width = SETUP_NEURAL_FEATURES.length
  const legacyV9: SetupNeuralModel = {
    version: SETUP_NEURAL_HYBRID_VERSION, scope: 'decomposed',
    means: [], scales: [], hiddenBias: [], inputWeights: [], outputWeights: [],
    blend: 1, caps: [87], transfer: true, brHistory: true, trainedThrough: NOW - 2 * DAY, validatedThrough: NOW,
    hybrid: {
      width: SETUP_NEURAL_V9_FEATURE_COUNT,
      player: {
        columns: [0], means: [0], scales: [1], mlps: [], blend: 1, maxAdjustment: 0.3,
        gbdts: [{ maxAdjustment: 0.3, trees: [{ feature: [0, -1, -1], threshold: [0.5, 0, 0], left: [1, -1, -1], right: [2, -1, -1], value: [0, -0.1, 0.1] }] }],
      },
      assignment: {
        columns: [32], means: [0], scales: [1], mlps: [], blend: 1, maxAdjustment: 0.2,
        gbdts: [{ maxAdjustment: 0.2, trees: [{ feature: [32, -1, -1], threshold: [0.5, 0, 0], left: [1, -1, -1], right: [2, -1, -1], value: [0, 0.05, -0.05] }] }],
      },
    },
  }
  assert.equal(compatibleSetupNeuralModel(legacyV9, width), true)
  const expIdx = SETUP_NEURAL_FEATURES.indexOf('experience')
  const f100 = new Array<number>(SETUP_NEURAL_V9_FEATURE_COUNT).fill(0)
  f100[0] = 0.8
  f100[expIdx] = 2
  const f115 = [...f100, ...new Array<number>(width - SETUP_NEURAL_V9_FEATURE_COUNT).fill(99)]
  assert.equal(setupNeuralAdjustment(legacyV9, f115, true, 8.7), setupNeuralAdjustment(legacyV9, f100, true, 8.7))

  // Cold-boot transfer mode trains a BR-invariant decomposed hybrid without brHistory.
  const brGapIdx = SETUP_NEURAL_FEATURES.indexOf('brGap')
  const tDays = 16
  const tPerDay = 550
  const count = tDays * tPerDay
  const features = new Float32Array(count * SEATS * width)
  const baseline = new Float32Array(count)
  const winner = new Uint8Array(count)
  const startsAt = new Uint32Array(count)
  const availableAt = new Uint32Array(count)
  const support = new Uint8Array(count * SEATS).fill(1)
  const caps = new Uint8Array(count).fill(87)
  const playerSkill = new Float32Array(SEATS)
  let state = 909
  const rand = () => ((state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0) / 0x1_0000_0000)
  for (let m = 0; m < count; m++) {
    const day = Math.floor(m / tPerDay)
    startsAt[m] = NOW - (tDays - day) * DAY + (m % tPerDay) * 60
    availableAt[m] = startsAt[m]! + 90
    let sig = 0
    for (let s = 0; s < SEATS; s++) {
      const off = (m * SEATS + s) * width
      if (m % 2 === 0) playerSkill[s] = 2 * rand() - 1
      const skill = playerSkill[s]!
      const gap = rand() * 2
      features[off] = skill
      features[off + expIdx] = 2.5
      features[off + brGapIdx] = gap
      sig += (s < SEATS / 2 ? 1 : -1) * ((skill > 0 ? 0.3 : -0.3) + (gap < 0.7 ? 0.25 : -0.25))
    }
    winner[m] = Number(rand() < 1 / (1 + Math.exp(-sig)))
  }
  const transferData: SetupNeuralExamples = {
    features, baseline, winner, startsAt, availableAt, targetSide: new Int8Array(count), support, caps,
    rosters: Uint32Array.from({ length: 2 * count }, (_, i) => i + 1),
    assignments: Uint32Array.from({ length: 2 * count }, (_, i) => i + 1),
    productionCap: 87, transfer: {},
  }
  addHybridFixturePairs(transferData, width)
  const fit = await trainSetupHybridParallel(transferData, NOW, {
    threads: availableParallelism(), holdoutDays: 3, tuningDays: 3, transferWithoutBrHistory: true,
  })
  assert.equal(fit.adopted, true)
  assert.equal(fit.model?.scope, 'decomposed')
  assert.equal(fit.model?.transfer, true)
  assert.equal(fit.model?.brHistory, undefined)
  assert.ok(fit.model?.hybrid?.assignment)
  assert.ok((fit.evaluation?.all.candidateLoss ?? 1) < (fit.evaluation?.playerOnly.candidateLoss ?? 0))
})
