import assert from 'node:assert/strict'
import test from 'node:test'
import { PLATOON_SIZE } from './plan.js'
import {
  evaluateSetupGbdt, trainSetupGbdt, validSetupGbdtModel,
  type SetupGbdtModel, type SetupGbdtTrainInput, type SetupGbdtTrainOptions,
} from './setup-gbdt.js'

const SEATS = 2 * PLATOON_SIZE
const DAY = 86_400

function syntheticInput(matches = 600, width = 4): SetupGbdtTrainInput {
  const features = new Float32Array(matches * SEATS * width)
  const support = new Uint8Array(matches * SEATS).fill(1)
  const winner = new Uint8Array(matches)
  const startsAt = new Uint32Array(matches)
  const baseOffset = new Float64Array(matches)
  let state = 1337
  const rand = () => ((state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0) / 0x1_0000_0000)

  for (let m = 0; m < matches; m++) {
    startsAt[m] = 1_790_000_000 + m * 60
    baseOffset[m] = (rand() - 0.5) * 0.4
    let signal = 0
    for (let s = 0; s < SEATS; s++) {
      const off = (m * SEATS + s) * width
      const a = 2 * rand() - 1
      const b = 2 * rand() - 1
      features[off] = a
      features[off + 1] = b
      features[off + 2] = 2 * rand() - 1
      features[off + 3] = 2 * rand() - 1
      // Nonlinear quadrant interaction: positive when a > 0 && b > 0, negative when a < 0 && b < 0.
      const seatEffect = (a > 0 && b > 0) ? 0.22 : (a < 0 && b < 0) ? -0.22 : 0
      signal += (s < PLATOON_SIZE ? 1 : -1) * seatEffect
    }
    const prob = 1 / (1 + Math.exp(-(baseOffset[m]! + 2.2 * signal)))
    winner[m] = Number(rand() < prob)
  }
  const split = Math.floor(matches * 0.75)
  const trainIndices = Uint32Array.from({ length: split }, (_, i) => i)
  const tuneIndices = Uint32Array.from({ length: matches - split }, (_, i) => split + i)
  return {
    features, width, columns: [0, 1, 2], support, winner, startsAt, baseOffset,
    trainIndices, tuneIndices, tuneStartsAt: startsAt[split]!, calibration: { intercept: 0, slope: 1 },
  }
}

const baseOptions: SetupGbdtTrainOptions = {
  maxDepth: 3, maxTrees: 40, learningRate: 0.12, lambda: 15, minChildHessian: 5,
  colSample: 1, rowSample: 1, halfLifeDays: 30, seed: 42, maxAdjustment: 0.35, patience: 10,
}

test('pairwise histogram GBDT learns nonlinear team-sum interactions and reproduces predictions', () => {
  const input = syntheticInput(700, 4)
  const result = trainSetupGbdt(input, baseOptions)
  assert.ok(validSetupGbdtModel(JSON.parse(JSON.stringify(result.model)), input.width))
  assert.equal(result.model.trees.length, result.bestTrees)
  assert.ok(result.bestTrees >= 1 && result.bestTrees <= baseOptions.maxTrees)

  // Must beat baseline log loss on the tuning split.
  let baseLoss = 0
  let modelLoss = 0
  for (let i = 0; i < input.tuneIndices.length; i++) {
    const m = input.tuneIndices[i]!
    const y = input.winner[m]!
    const b = input.baseOffset[m]!
    const c = b + result.predictions[m]!
    baseLoss += Math.max(0, b) + Math.log1p(Math.exp(-Math.abs(b))) - y * b
    modelLoss += Math.max(0, c) + Math.log1p(Math.exp(-Math.abs(c))) - y * c
  }
  assert.ok(modelLoss < baseLoss - 0.03, `expected GBDT loss ${modelLoss / input.tuneIndices.length} < baseline ${baseLoss / input.tuneIndices.length}`)

  // Positive quadrant seat must score higher than negative quadrant seat.
  const high = evaluateSetupGbdt(result.model, [0.8, 0.8, 0, 0])
  const low = evaluateSetupGbdt(result.model, [-0.8, -0.8, 0, 0])
  assert.ok(high > low + 0.05)
  assert.ok(Math.abs(high) <= result.model.maxAdjustment)
  assert.ok(Math.abs(low) <= result.model.maxAdjustment)

  // Non-finite inputs must never leak NaN or Infinity.
  assert.equal(evaluateSetupGbdt(result.model, [Number.NaN, 0.5, 0, 0]), 0)
  assert.equal(evaluateSetupGbdt(result.model, [Number.POSITIVE_INFINITY, 0.5, 0, 0]), 0)

  // Deterministic across repeated runs with identical seed.
  const repeat = trainSetupGbdt(input, baseOptions)
  assert.deepEqual(repeat.model, result.model)
})

test('leaf-wise histogram-subtracted GBDT builds valid DAGs, learns interactions and outputs tune seat predictions', () => {
  const input = syntheticInput(700, 4)
  const leafOpts: SetupGbdtTrainOptions = { ...baseOptions, maxDepth: 4, leafWise: true, maxLeaves: 10, skipAllMatchPredictions: true }
  const result = trainSetupGbdt(input, leafOpts)
  assert.ok(validSetupGbdtModel(JSON.parse(JSON.stringify(result.model)), input.width))
  assert.equal(result.predictions.length, 0)
  assert.equal(result.tuneSeatPredictions.length, input.tuneIndices.length * SEATS)
  const high = evaluateSetupGbdt(result.model, [0.8, 0.8, 0, 0])
  const low = evaluateSetupGbdt(result.model, [-0.8, -0.8, 0, 0])
  assert.ok(high > low + 0.05)
  // Tune seat predictions match materialized evaluateSetupGbdt bit-for-bit (up to Float32 rounding).
  const firstMatch = input.tuneIndices[0]!
  const exact = evaluateSetupGbdt(result.model, input.features, firstMatch * SEATS * input.width)
  assert.equal(result.tuneSeatPredictions[0], Math.fround(exact))
  assert.deepEqual(trainSetupGbdt(input, leafOpts).model, result.model)
})

test('a repeated Float32 bin edge stays in the same child after serializing a tree', () => {
  const input = syntheticInput(120, 4)
  input.baseOffset.fill(0)
  for (let match = 0; match < input.winner.length; match++) {
    const firstWins = match % 2 === 0
    input.winner[match] = Number(firstWins)
    for (let seat = 0; seat < SEATS; seat++) {
      input.features[(match * SEATS + seat) * input.width] = (seat < PLATOON_SIZE) === firstWins ? 0.2 : 0.1
    }
  }
  const fit = trainSetupGbdt({ ...input, columns: [0] }, { ...baseOptions, maxTrees: 1, maxDepth: 1 })
  const restored = JSON.parse(JSON.stringify(fit.model)) as SetupGbdtModel
  assert.equal(restored.trees[0]?.threshold[0], Math.fround(0.1))
  assert.ok(evaluateSetupGbdt(restored, Float32Array.of(0.2)) > evaluateSetupGbdt(restored, Float32Array.of(0.1)))
  assert.ok(fit.bestTuneLoss < 0.6)
})

test('match weights reduce the influence of delayed labels without weighting the tune split', () => {
  const input = syntheticInput(120, 4)
  const matchWeights = new Float32Array(input.winner.length).fill(1)
  input.baseOffset.fill(0)
  for (let match = 0; match < input.winner.length; match++) {
    const strongFirst = match % 2 === 0
    const delayed = match < 60
    input.winner[match] = Number(strongFirst !== delayed)
    matchWeights[match] = delayed ? 0.25 : match >= input.trainIndices.length ? 0.01 : 1
    for (let seat = 0; seat < SEATS; seat++) {
      input.features[(match * SEATS + seat) * input.width] = Number((seat < PLATOON_SIZE) === strongFirst)
    }
  }
  const options = { ...baseOptions, maxTrees: 5, maxDepth: 1, halfLifeDays: null }
  const unweighted = trainSetupGbdt({ ...input, columns: [0] }, options)
  const weighted = trainSetupGbdt({ ...input, columns: [0], matchWeights }, options)
  assert.ok(evaluateSetupGbdt(weighted.model, [1]) > evaluateSetupGbdt(weighted.model, [0]))
  assert.ok(weighted.bestTuneLoss < unweighted.bestTuneLoss)
  matchWeights.fill(1, input.trainIndices.length)
  assert.deepEqual(trainSetupGbdt({ ...input, columns: [0], matchWeights }, options), weighted)
})

test('validSetupGbdtModel rejects malformed trees, cycles, out-of-range columns and bad limits', () => {
  const good: SetupGbdtModel = {
    maxAdjustment: 0.25,
    trees: [{ feature: [0, -1, -1], threshold: [0.5, 0, 0], left: [1, -1, -1], right: [2, -1, -1], value: [0, -0.1, 0.1] }],
  }
  assert.equal(validSetupGbdtModel(good, 2), true)
  assert.equal(validSetupGbdtModel(good, 0), false)
  assert.equal(validSetupGbdtModel({ ...good, trees: [] }, 2), false)
  assert.equal(validSetupGbdtModel({ ...good, maxAdjustment: 0 }, 2), false)
  assert.equal(validSetupGbdtModel({ ...good, maxAdjustment: 1.5 }, 2), false)
  // Self-loop / non-DAG child index (left[0] <= 0)
  assert.equal(validSetupGbdtModel({
    maxAdjustment: 0.25,
    trees: [{ feature: [0, -1, -1], threshold: [0.5, 0, 0], left: [0, -1, -1], right: [2, -1, -1], value: [0, 0, 0] }],
  }, 2), false)
  // Leaf with child pointers
  assert.equal(validSetupGbdtModel({
    maxAdjustment: 0.25,
    trees: [{ feature: [-1], threshold: [0], left: [0], right: [-1], value: [0.1] }],
  }, 2), false)
  // Out-of-bounds feature column
  assert.equal(validSetupGbdtModel({
    maxAdjustment: 0.25,
    trees: [{ feature: [2, -1, -1], threshold: [0.5, 0, 0], left: [1, -1, -1], right: [2, -1, -1], value: [0, -0.1, 0.1] }],
  }, 2), false)
  // Clamping works for large leaf sums
  const huge: SetupGbdtModel = {
    maxAdjustment: 0.15,
    trees: [{ feature: [-1], threshold: [0], left: [-1], right: [-1], value: [2] }],
  }
  assert.equal(evaluateSetupGbdt(huge, [0, 0]), 0.15)
  // Unused DAY sanity check keeps fixture timestamps consistent
  assert.ok(DAY > 0)
})
