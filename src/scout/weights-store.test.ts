import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  KNOWN_TEAM_MODEL_VERSION,
  NEW_VEHICLE_FEATURES,
  ROSTER_FEATURES,
  TEAM_POTENTIAL_5_FEATURES,
  VEHICLE_FEATURES,
} from './model.js'
import { scoutModelHash } from './report.js'
import {
  SCOUT_WEIGHTS_SCHEMA,
  SCOUT_WEIGHTS_VERSION,
  SEED_SCOUT_WEIGHTS,
  activeScoutWeights,
  mergeScoutWeightsBundle,
  resetScoutWeightsCache,
  saveScoutWeightsBundle,
  scoutWeightsHash,
  validateScoutWeightsBundle,
} from './weights-store.js'

test('packaged scout-weights.json matches the exact v7 feature schema and validates cleanly', () => {
  assert.equal(SCOUT_WEIGHTS_VERSION, KNOWN_TEAM_MODEL_VERSION)
  assert.equal(SCOUT_WEIGHTS_SCHEMA.roster, ROSTER_FEATURES.length)
  assert.equal(SCOUT_WEIGHTS_SCHEMA.vehicle, VEHICLE_FEATURES.length)
  assert.equal(SCOUT_WEIGHTS_SCHEMA.newVehicle, NEW_VEHICLE_FEATURES.length)
  assert.equal(SCOUT_WEIGHTS_SCHEMA.teamPotential5, TEAM_POTENTIAL_5_FEATURES.length)
  assert.ok(validateScoutWeightsBundle(SEED_SCOUT_WEIGHTS) !== null)
  assert.equal(SEED_SCOUT_WEIGHTS.knownTeam.vehicleNeural?.hidden, 32)
  assert.equal(SEED_SCOUT_WEIGHTS.knownTeam.newVehicleNeural?.hidden, 24)
  assert.match(scoutWeightsHash(SEED_SCOUT_WEIGHTS), /^[0-9a-f]{12}$/)
})

test('validateScoutWeightsBundle rejects version mismatch, schema drift, NaN/bounds and bad knots', () => {
  type MutableBundle = {
    version: number
    trainedThrough: string
    schema: { roster: number; vehicle: number; newVehicle: number; teamPotential5: number }
    squadron: {
      roster: { session: number[]; break: number[] }
      vehicle: { session: number[]; break: number[] }
      teamPotential5: { tau0: number; tauWon: number; tauLost: number; tauGap: number; weights: number[] }
      setup: { air: number[]; composition: number[] }
      airKnots: [number, number][]
    }
    knownTeam: {
      vehicle: { session: number[]; break: number[] }
      vehicleNeural: { dim: number; hidden: number; w1: number[]; wMean: number[]; wMax: number[]; b1: number[]; vPrimary: number[]; vSecondary: number[] } | null
      newVehicle: { cold: number[]; warm: number[] }
      newVehicleNeural: { dim: number; hidden: number; w1: number[]; wMean: number[]; wMax: number[]; b1: number[]; vPrimary: number[]; vSecondary: number[] } | null
      teamPotential5: {
        noFlags: { tau0: number; tauWon: number; tauLost: number; tauGap: number; weights: number[] }
        flags: { tau0: number; tauWon: number; tauLost: number; tauGap: number; weights: number[] }
      }
      setup: { noFlags: { air: number[]; composition: number[] }; flags: { air: number[]; composition: number[] } }
      airKnots: { noFlags: [number, number][]; flags: [number, number][]; flagsAllIn: [number, number][] }
    }
  }
  const clone = (): MutableBundle => structuredClone(SEED_SCOUT_WEIGHTS) as unknown as MutableBundle

  const wrongVersion = clone()
  wrongVersion.version = 6
  assert.equal(validateScoutWeightsBundle(wrongVersion), null)

  const wrongSchema = clone()
  wrongSchema.schema.vehicle = 48
  assert.equal(validateScoutWeightsBundle(wrongSchema), null)

  const truncatedMlp = clone()
  truncatedMlp.knownTeam.vehicleNeural!.w1 = truncatedMlp.knownTeam.vehicleNeural!.w1.slice(0, 10)
  assert.equal(validateScoutWeightsBundle(truncatedMlp), null)

  const nanWeight = clone()
  nanWeight.squadron.roster.session[0] = Number.NaN
  assert.equal(validateScoutWeightsBundle(nanWeight), null)

  const nonMonotoneKnots = clone()
  nonMonotoneKnots.squadron.airKnots = [[0.2, 0.5], [0.5, 0.3]]
  assert.equal(validateScoutWeightsBundle(nonMonotoneKnots), null)

  const outOfRangeTau = clone()
  outOfRangeTau.knownTeam.teamPotential5.noFlags.tau0 = 0
  assert.equal(validateScoutWeightsBundle(outOfRangeTau), null)
})

test('activeScoutWeights hot-reloads valid external overrides, updates model hash and falls back safely on bad files', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wtbot-scout-weights-'))
  const filePath = path.join(dir, 'scout-weights.json')
  resetScoutWeightsCache()
  try {
    // Missing override returns packaged seed.
    assert.equal(activeScoutWeights(filePath, { forceCheck: true, silent: true }), SEED_SCOUT_WEIGHTS)
    const seedHash = scoutModelHash(SEED_SCOUT_WEIGHTS)

    // Write a valid override via saveScoutWeightsBundle (atomic write + merge).
    const updatedSetup = { air: [-0.2, 0.8, 0.5], composition: [0.05, 0.99] }
    const saved = await saveScoutWeightsBundle(filePath, {
      trainedThrough: '2026-12-01',
      squadron: { ...SEED_SCOUT_WEIGHTS.squadron, setup: updatedSetup },
    })
    assert.equal(saved.trainedThrough, '2026-12-01')
    assert.deepEqual(saved.knownTeam, SEED_SCOUT_WEIGHTS.knownTeam)

    const loaded = activeScoutWeights(filePath, { forceCheck: true, silent: true })
    assert.equal(loaded.trainedThrough, '2026-12-01')
    assert.deepEqual(loaded.squadron.setup, updatedSetup)
    assert.notEqual(scoutModelHash(loaded), seedHash)

    // Corrupting the file keeps the last valid loaded bundle rather than crashing.
    writeFileSync(filePath, '{not valid json')
    const bump = new Date(Date.now() + 5_000)
    utimesSync(filePath, bump, bump)
    const afterCorrupt = activeScoutWeights(filePath, { forceCheck: true, silent: true })
    assert.equal(afterCorrupt.trainedThrough, '2026-12-01')

    // Replacing with an incompatible version also keeps the last valid bundle.
    const incompatible = mergeScoutWeightsBundle(SEED_SCOUT_WEIGHTS, { trainedThrough: '2026-12-02' })
    writeFileSync(filePath, JSON.stringify({ ...incompatible, version: 99 }))
    const bump2 = new Date(Date.now() + 10_000)
    utimesSync(filePath, bump2, bump2)
    assert.equal(activeScoutWeights(filePath, { forceCheck: true, silent: true }).trainedThrough, '2026-12-01')

    // Oversized files (> 4 MiB) are rejected before reading and keep the last valid bundle.
    truncateSync(filePath, 5 * 1024 * 1024)
    const bump3 = new Date(Date.now() + 15_000)
    utimesSync(filePath, bump3, bump3)
    assert.equal(activeScoutWeights(filePath, { forceCheck: true, silent: true }).trainedThrough, '2026-12-01')

    // Removing the override cleanly restores the packaged seed.
    rmSync(filePath)
    assert.equal(activeScoutWeights(filePath, { forceCheck: true, silent: true }), SEED_SCOUT_WEIGHTS)
  } finally {
    resetScoutWeightsCache()
    rmSync(dir, { recursive: true, force: true })
  }
})
