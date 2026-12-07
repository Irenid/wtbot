import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { closeDb, initDb, setBotState } from '../db/index.js'
import { SETUP_NEURAL_FEATURES } from './setup-neural-features.js'
import { SETUP_NEURAL_VERSION, type SetupNeuralModel } from './setup-neural-model.js'
import { activeSetupNeuralModel, refreshSetupNeuralModel, scheduleSetupNeuralTraining, transferSetupNeuralModel } from './setup-neural-runtime.js'
import populationSeed from './setup-neural-population.json' with { type: 'json' }
import seed from './setup-neural-seed.json' with { type: 'json' }
import sharedSeed from './setup-neural-shared.json' with { type: 'json' }
import transferSeed from './setup-neural-transfer.json' with { type: 'json' }

test('the voice model restores by squadron and database and expires with old validation', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'wtbot-neural-state-'))
  const now = 1_800_000_000
  const cap = 25.5
  const zeros = SETUP_NEURAL_FEATURES.map(() => 0)
  const setup: SetupNeuralModel = {
    version: SETUP_NEURAL_VERSION, means: zeros, scales: zeros.map(() => 1), hiddenBias: [0],
    inputWeights: zeros, outputWeights: [1], blend: 0.5, caps: [cap * 10], trainedThrough: now - 86_400, validatedThrough: now,
  }
  try {
    initDb(path.join(directory, 'trained.db'), { allowCreate: true })
    setBotState('platoon-neural:fixture', JSON.stringify({ checkedAt: now, model: setup }))
    assert.deepEqual(activeSetupNeuralModel('=FIXTURE=', now, cap), setup)
    await refreshSetupNeuralModel('=FIXTURE=', now, now - 30)
    assert.deepEqual(activeSetupNeuralModel('fixture', now, cap), setup)
    assert.deepEqual(activeSetupNeuralModel('other', now, cap), sharedSeed)
    assert.deepEqual(activeSetupNeuralModel('fixture', now - 1, cap), sharedSeed)
    assert.deepEqual(activeSetupNeuralModel('fixture', now + 22 * 86_400, cap), sharedSeed)
    closeDb()
    initDb(path.join(directory, 'other.db'), { allowCreate: true })
    assert.deepEqual(activeSetupNeuralModel('fixture', now, cap), sharedSeed)
  } finally {
    closeDb()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the nightly training batch starts at 01:30 local time after a daytime startup', (t) => {
  const started = new Date(2026, 11, 4, 8, 40, 31).getTime()
  const due = new Date(2026, 11, 5, 1, 30).getTime()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: started })
  const runs: number[] = []
  const stop = scheduleSetupNeuralTraining(() => {
    runs.push(Date.now())
    return []
  })
  try {
    t.mock.timers.tick(due - started - 1)
    assert.deepEqual(runs, [])
    t.mock.timers.tick(1)
    assert.deepEqual(runs, [due])
  } finally {
    stop()
  }
})

test('a fresh database serves the same player fit at every legal BR after validation', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'wtbot-setup-cold-'))
  const cap = seed.model.caps[0]! / 10
  const now = sharedSeed.validatedThrough
  const populationCap = populationSeed.models.find(model => model.caps.includes(seed.model.caps[0]!))!
  try {
    initDb(path.join(directory, 'fresh.db'), { allowCreate: true })
    assert.deepEqual(activeSetupNeuralModel(seed.clan, now, cap), seed.model)
    for (const model of populationSeed.models) {
      assert.deepEqual(activeSetupNeuralModel('another', now, model.caps[0]! / 10), sharedSeed)
    }
    assert.deepEqual(activeSetupNeuralModel('another', now - 1, cap), populationCap)
    assert.equal(activeSetupNeuralModel('another', populationCap.validatedThrough - 1, cap), undefined)
    for (const br of [1, 4.7, 5.7, 6.3, 7.3, 9, 16.3, 25.5]) {
      assert.deepEqual(activeSetupNeuralModel('another', now, br), sharedSeed)
    }
    assert.equal(activeSetupNeuralModel('another', now, 25.6), undefined)
    assert.deepEqual(activeSetupNeuralModel(seed.clan, now + 22 * 86_400, cap), sharedSeed)
    assert.deepEqual(transferSetupNeuralModel(now, 7.3), transferSeed)
  } finally {
    closeDb()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a newer packaged fit supersedes older saved weights only within its validated cap', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'wtbot-setup-upgrade-'))
  const now = seed.model.validatedThrough
  const cap = seed.model.caps[0]! / 10
  const older = { ...seed.model, validatedThrough: now - 1, caps: [cap * 10, cap * 10 + 10] }
  try {
    initDb(path.join(directory, 'saved.db'), { allowCreate: true })
    setBotState(`platoon-neural:${seed.clan}`, JSON.stringify({ checkedAt: now - 1, model: older }))
    assert.deepEqual(activeSetupNeuralModel(seed.clan, now, cap), seed.model)
    assert.deepEqual(activeSetupNeuralModel(seed.clan, now, cap + 1), older)
  } finally {
    closeDb()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a saved cross-BR nightly hybrid cannot override the validated shared model', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'wtbot-setup-hybrid-cap-'))
  const validatedThrough = sharedSeed.validatedThrough + 86_400
  const saved = { ...sharedSeed, validatedThrough }
  try {
    initDb(path.join(directory, 'saved.db'), { allowCreate: true })
    setBotState('platoon-neural:fixture', JSON.stringify({ checkedAt: validatedThrough, model: saved }))
    for (const cap of [7.3, 8.7, 9.7]) {
      assert.deepEqual(activeSetupNeuralModel('fixture', validatedThrough, cap), sharedSeed)
    }
  } finally {
    closeDb()
    rmSync(directory, { recursive: true, force: true })
  }
})
