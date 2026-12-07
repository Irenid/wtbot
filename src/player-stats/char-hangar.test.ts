import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import {
  closeDb,
  getPlatoonSetupAccountEvidence,
  initDb,
} from '../db/index.js'
import { configureCharServiceForTests, setCharReadService } from '../parsers/sources/wt-char-service.js'
import {
  eligibleVehiclesForBrCap,
  fetchAndStoreCharHangar,
  filetimeToUnixSeconds,
  hasScoutDroneMod,
  parseCharHangarBin,
} from './char-hangar.js'

beforeEach(() => {
  initDb(':memory:', { allowCreate: true })
  configureCharServiceForTests({ enabled: true, sessionFile: '', resetState: true })
})

afterEach(() => {
  configureCharServiceForTests({ enabled: null, sessionFile: null, resetState: true })
  closeDb()
})

test('filetimeToUnixSeconds converts Windows FILETIME ticks accurately', () => {
  // 2025-04-20T12:17:20Z -> Unix 1745151440 -> FILETIME 133896250400000000
  const unix = filetimeToUnixSeconds(133_896_250_400_000_000)
  assert.equal(unix, 1_745_151_440)
  assert.equal(filetimeToUnixSeconds('133896250400000000'), 1_745_151_440)
  assert.equal(filetimeToUnixSeconds(1_700_000_000), 1_700_000_000)
  assert.equal(filetimeToUnixSeconds(0), null)
})

test('parseCharHangarBin extracts crews, qualifications, modifications (Scout UAV), and presets', () => {
  const raw = {
    registerTime: 133_896_250_400_000_000,
    clanId: 1142577,
    clanTag: '=REIZ=',
    clanName: 'REIZ',
    crews: {
      c0: {
        country: 'country_usa',
        crewLevelTank: 150,
        crewLevelAircraft: 75,
        aircrafts: {
          trained: ['us_m1a1_abrams', 'us_hstvl', 'f_16c_block_50'],
          spec: [2, 1, 0],
        },
      },
    },
    hangar: {
      us_m1a1_abrams: { eliteStatus: 2, modificationComplete: 100, battlesCount: 80, lastWeapon: 'default' },
      us_hstvl: { eliteStatus: 1, modificationComplete: 70, battlesCount: 25, lastWeapon: 'default' },
    },
    modifications: {
      us_hstvl_tank_support_ucav: { count: 1 },
      us_m1a1_abrams_parts: { count: 1 },
    },
    weaponPresets: {
      f_16c_block_50: { custom0: { name: 'CAP' }, custom1: { name: 'CAS' } },
    },
  }

  const snapshot = parseCharHangarBin('2592398', raw, 1_796_600_000)
  assert.equal(snapshot.clanId, 1142577)
  assert.equal(snapshot.registeredAt, 1_745_151_440)
  assert.equal(hasScoutDroneMod(snapshot, 'us_hstvl'), true)
  assert.equal(hasScoutDroneMod(snapshot, 'us_m1a1_abrams'), false)

  const brs: Record<string, number> = {
    us_m1a1_abrams: 11.7,
    us_hstvl: 11.7,
    f_16c_block_50: 13.7,
  }
  const cap117 = eligibleVehiclesForBrCap(snapshot, 11.7, (id) => brs[id] ?? null)
  assert.deepEqual(cap117.map((v) => [v.vehicleId, v.qualification, v.hasScoutUav]), [
    ['us_m1a1_abrams', 'ace', false],
    ['us_hstvl', 'expert', true],
  ])
})

test('fetchAndStoreCharHangar caches snapshots in SQLite and feeds getPlatoonSetupAccountEvidence', async () => {
  let calls = 0
  setCharReadService({
    async charRead(action, target) {
      assert.equal(action, 'ano_get_bin')
      assert.equal(target, '55555')
      calls += 1
      return {
        status: 200,
        bytes: 128,
        format: 'FAT BLK',
        data: {
          clanId: 10,
          clanTag: '=HNG=',
          crews: { c0: { crewLevelTank: 90, aircrafts: { trained: ['ussr_t_80bvm'], spec: [1] } } },
        },
      }
    },
    charStatus: () => ({
      enabled: true,
      configured: true,
      ready: true,
      expiresAt: '2030-01-01T00:00:00.000Z',
      lastRefreshAt: null,
      lastError: null,
      authBackoffUntil: null,
    }),
  })

  const first = await fetchAndStoreCharHangar('55555', { nowSec: 1_796_600_000 })
  assert.equal(first?.vehicles[0]?.vehicleId, 'ussr_t_80bvm')
  assert.equal(calls, 1)

  // Cached hit inside TTL avoids another CHAR read.
  const second = await fetchAndStoreCharHangar('55555', { nowSec: 1_796_601_000 })
  assert.equal(second?.vehicles[0]?.vehicleId, 'ussr_t_80bvm')
  assert.equal(calls, 1)

  // Hangar snapshot feeds platoon setup evidence even without replay/userstat rows.
  const evidence = getPlatoonSetupAccountEvidence(['55555'], 1_796_605_000).get('55555')
  assert.ok(evidence)
  assert.deepEqual(evidence.otherModeVehicles, ['ussr_t_80bvm'])
})
