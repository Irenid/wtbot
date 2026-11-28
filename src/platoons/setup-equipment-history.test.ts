import assert from 'node:assert/strict'
import test from 'node:test'
import {
  evaluateSetupEquipmentHabits, fitSetupEquipmentHabits, fitSetupEquipmentOrdinary,
  type SetupEquipmentOrdinaryExample, type SetupEquipmentPairExample,
} from './setup-equipment-fit.js'
import {
  SetupEquipmentHistory, setupEquipmentHabitScore, setupEquipmentSynergyScore,
  type SetupEquipmentHabits, type SetupEquipmentSeat, type SetupEquipmentSynergy,
} from './setup-equipment-history.js'
import { setupEquipmentWeights, type SharedSetupEquipmentFit } from './setup-equipment-model.js'

const DAY = 86_400
const first: SetupEquipmentSeat = { accountId: '100', vehicleId: 'apache', role: 'air' }
const second: SetupEquipmentSeat = { accountId: '200', vehicleId: 'tank', role: 'tank' }
const alternative: SetupEquipmentSeat = { ...first, vehicleId: 'light', role: 'tank' }
const weights: SetupEquipmentHabits = [1, -0.5, 0.75, -0.1, 0.2, 0.6]

test('the prepared teammate edges reproduce the chronological team features', () => {
  const history = new SetupEquipmentHistory()
  const unknownSeats = Array.from({ length: 6 }, (_, index) => ({ accountId: String(index + 301), vehicleId: 'tank', role: 'tank' as const }))
  const seats = [first, second, ...unknownSeats]
  for (let i = 0; i < 15; i++) history.add(DAY + i, 12, [alternative, second])
  history.add(2 * DAY, 9.7, [first, second])
  assert.throws(() => history.features(2 * DAY, 9.7, seats), /before the decision/)
  assert.throws(() => history.add(DAY, 9.7, seats), /ordered availability/)

  const at = 2 * DAY + 1
  const features = history.features(at, 9.7, seats)
  assert.notEqual(features[0], features[3])
  assert.notEqual(setupEquipmentHabitScore(features, weights), setupEquipmentHabitScore(history.features(at, 9.7, [alternative, ...seats.slice(1)]), weights))
  const edge = history.pairScorer(at, 9.7, weights)
  assert.ok(Math.abs(setupEquipmentHabitScore(features, weights) - edge(first, second)) < 1e-12)
  assert.equal(edge(first, second), edge(second, first))
  assert.equal(edge(first, unknownSeats[0]!), 0)
  const accounts = seats.map(seat => seat.accountId)
  assert.equal(history.capMatches(at, 8.7, accounts), 0)
  assert.equal(history.capMatches(at, 9.7, accounts), 1 / 28)
  assert.equal(history.capMatches(at + 28 * DAY, 9.7, accounts), 0.5 / 28)
  assert.ok(history.capMatches(at, 12, accounts) > history.capMatches(at, 9.7, accounts))
  assert.throws(() => history.capMatches(at - 1, 9.7, accounts), /before the decision/)
})

test('the same equipment fit backs off smoothly as the eight gain same-BR history', () => {
  const fit: SharedSetupEquipmentFit = { trainedThrough: DAY, validatedThrough: 2 * DAY, weights: [0, 0, 0, 2, 0, 0],
    brWeights: [0, 0, 0, 0, 0, 0], baselineSlope: 2, blend: 1, maxPairLogit: 0.6,
    cold: { weights: [2, 0, 0, 0, 0, 0], brWeights: [0, 0, 0, 0, 0, 0], maxPairLogit: 0.2 } }
  assert.deepEqual(setupEquipmentWeights(fit, 9.7, 0).weights, [1, 0, 0, 0, 0, 0])
  const half = setupEquipmentWeights(fit, 9.7, 0.25)
  assert.deepEqual(half.weights, [0.5, 0, 0, 0.5, 0, 0])
  assert.equal(half.maxDelta, 0.1)
  assert.ok(Math.abs(setupEquipmentWeights(fit, 5, 0.25).maxDelta - 0.2) < 1e-12)
  assert.ok(setupEquipmentWeights(fit, 9.7, 8).weights[3] > half.weights[3])
})

test('the paired fit excludes unavailable results and measures changes on a distinct window', () => {
  const difference: SetupEquipmentHabits = [1, 0, 0, 0, 0, 0]
  const training = Array.from({ length: 20 }, (_, index): SetupEquipmentPairExample => ({
    earlierAt: DAY + index, laterAt: DAY + index + 30, resultsAvailableAt: DAY + index + 60,
    incumbentDifference: 0, incumbentLogOdds: 0, firstWon: true, difference,
  }))
  const poison = training.map(row => ({ ...row, firstWon: false, resultsAvailableAt: 4 * DAY }))
  const fitted = fitSetupEquipmentHabits([...training, ...poison], DAY, 2 * DAY)!
  assert.deepEqual(fitted, fitSetupEquipmentHabits(training, DAY, 2 * DAY))
  assert.ok(fitted[0] > 0)
  const later = training.map((row, index) => ({ ...row, earlierAt: 3 * DAY, laterAt: (3 + index % 2) * DAY + 30,
    resultsAvailableAt: (3 + index % 2) * DAY + 60 }))
  const result = evaluateSetupEquipmentHabits([...training, ...later], 3 * DAY, 5 * DAY, fitted, 0.5, 0.2)
  assert.equal(result.pairs, later.length)
  assert.equal(result.days, 2)
  assert.ok(result.candidateLoss! < result.referenceLoss!)
})

test('outcome-adjusted teammate synergy reproduces team scores and fits non-negative weights on ordinary battles', () => {
  const history = new SetupEquipmentHistory()
  const unknownSeats = Array.from({ length: 6 }, (_, index) => ({ accountId: String(index + 301), vehicleId: 'tank', role: 'tank' as const }))
  const seats = [first, second, ...unknownSeats]
  // Pair wins with first+second (+0.5 residual) and loses with alternative+second (-0.5 residual).
  for (let i = 0; i < 8; i++) history.add(DAY + i * 10, 9.7, [first, second], 0.5)
  for (let i = 0; i < 8; i++) history.add(DAY + 100 + i * 10, 9.7, [alternative, second], -0.5)

  const at = 2 * DAY
  const synWin = history.synergyFeatures(at, 9.7, seats)
  const synLose = history.synergyFeatures(at, 9.7, [alternative, ...seats.slice(1)])
  assert.ok(synWin[0] > 0 && synWin[1] > 0 && synWin[2] > 0 && synWin[3] > 0)
  assert.ok(synLose[0] < 0 && synLose[1] < 0 && synLose[2] < 0 && synLose[3] < 0)

  const synergyWeights: SetupEquipmentSynergy = [0.4, 0.3, 0.5, 0.2]
  const combinedEdge = history.pairScorer(at, 9.7, weights, synergyWeights)
  const expectedTotal = setupEquipmentHabitScore(history.features(at, 9.7, seats), weights)
    + setupEquipmentSynergyScore(synWin, synergyWeights)
  assert.ok(Math.abs(expectedTotal - combinedEdge(first, second)) < 1e-12)
  assert.equal(combinedEdge(first, second), combinedEdge(second, first))

  // Ordinary-battle fitting enforces non-negative weights even when one feature has negative noise.
  const rows: SetupEquipmentOrdinaryExample[] = Array.from({ length: 120 }, (_, idx) => {
    const win = idx % 2 === 0
    return {
      startsAt: DAY + idx * 60,
      availableAt: DAY + idx * 60 + 30,
      firstWon: win,
      incumbentLogOdds: 0,
      habits: [win ? 0.5 : -0.5, win ? -0.4 : 0.4, 0, 0, 0, 0],
      synergy: [win ? 0.6 : -0.6, 0, win ? 0.4 : -0.4, 0],
    }
  })
  // Poisoned future-availability rows must be excluded.
  const poison = rows.map(row => ({ ...row, firstWon: !row.firstWon, availableAt: 3 * DAY }))
  const fitted = fitSetupEquipmentOrdinary([...rows, ...poison], DAY, 2 * DAY, 20)!
  assert.deepEqual(fitted, fitSetupEquipmentOrdinary(rows, DAY, 2 * DAY, 20))
  assert.ok(fitted.habits.every(w => w >= 0))
  assert.ok(fitted.synergy.every(w => w >= 0))
  assert.ok(fitted.habits[0] > 0)
  assert.equal(fitted.habits[1], 0)
  assert.ok(fitted.synergy[0] > 0 && fitted.synergy[2] > 0)
})
