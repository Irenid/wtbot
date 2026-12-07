import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { closeDb, getLatestGameVersion, initDb, listGameVersionHistory } from '../db/index.js'
import { configureCharServiceForTests } from '../parsers/sources/wt-char-service.js'
import { runGameVersionCheck } from '../parsers/sources/wt-game-version.js'
import {
  buildVehicleDictFromCharConfig,
  crossCheckClanDuelConfig,
  diffVehicleConfigs,
  unwrapCharConfigBin,
} from './char-config-sync.js'

beforeEach(() => {
  initDb(':memory:', { allowCreate: true })
  configureCharServiceForTests({ enabled: false, sessionFile: '', resetState: true })
})

afterEach(() => {
  configureCharServiceForTests({ enabled: null, sessionFile: null, resetState: true })
  closeDb()
})

test('buildVehicleDictFromCharConfig preserves display names and tracks split airRbBr vs groundRbBr', () => {
  const wpcost = {
    f_16c_block_50: {
      unitClass: 'exp_fighter',
      country: 'country_usa',
      economicRankHistorical: 38, // 13.7 Air RB
      economicRankTankHistorical: 35, // 12.7 Ground RB
    },
    us_hstvl: {
      unitClass: 'exp_tank',
      country: 'country_usa',
      economicRankHistorical: 32,
      economicRankTankHistorical: 32,
      modifications: { tank_support_ucav: { tier: 4 } },
    },
  }
  const unittags = {
    us_hstvl: { tags: { type_light_tank: true } },
  }

  const dict = buildVehicleDictFromCharConfig(wpcost, unittags, {
    f_16c_block_50: { name: 'F-16C', cls: 'F', country: 'usa', groundRbBr: 12.3 },
    us_hstvl: { name: 'HSTV-L', cls: 'L', country: 'usa', groundRbBr: 11.7 },
  })
  assert.equal(dict['f_16c_block_50']?.name, 'F-16C')
  assert.equal(dict['f_16c_block_50']?.groundRbBr, 12.7)
  assert.equal(dict['f_16c_block_50']?.airRbBr, 13.7)
  assert.equal(dict['us_hstvl']?.cls, 'L')
  assert.equal(dict['us_hstvl']?.airRbBr, undefined)
  assert.equal(dict['us_hstvl']?.scoutDrone, true)

  const diff = diffVehicleConfigs(
    {
      f_16c_block_50: { name: 'F-16C', cls: 'F', country: 'usa', groundRbBr: 12.3, groundRbMaxBr: 12.7, airRbBr: 13.7 },
    },
    dict,
  )
  assert.deepEqual(diff.added, ['us_hstvl'])
  assert.deepEqual(diff.brChanges, [
    { vehicleId: 'f_16c_block_50', name: 'F-16C', field: 'groundRbBr', before: 12.3, after: 12.7 },
  ])
})

test('crossCheckClanDuelConfig validates clanDuel SRE rating and reward rules', () => {
  const { configVersion, body } = unwrapCharConfigBin({
    configVersion: 1234,
    body: {
      clanDuel: {
        topPlayersCountForClanRating: 20,
        otherPlayersDivisorForClanRating: 20,
        tier1Limit: 2100,
        tier2Limit: 2400,
        reward: { rewardPeriodDays: 14 },
      },
    },
  })
  assert.equal(configVersion, 1234)
  const ok = crossCheckClanDuelConfig(body)
  assert.equal(ok.matchesExpected, true)
  assert.equal(ok.tier1Limit, 2100)
  assert.equal(ok.tier2Limit, 2400)

  const changed = crossCheckClanDuelConfig({
    clanDuel: {
      topPlayersCountForClanRating: 25,
      otherPlayersDivisorForClanRating: 20,
      reward: { rewardPeriodDays: 21 },
    },
  })
  assert.equal(changed.matchesExpected, false)
  assert.equal(changed.discrepancies.length, 2)
})

test('runGameVersionCheck records production and dev version boundaries anonymously', async (t) => {
  let prodVersion = '2.61.0.63'
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    const href = String(url)
    if (href.includes('tag=dev')) return new Response('2.62.0.10\n')
    return new Response(`${prodVersion}\n`)
  })

  const first = await runGameVersionCheck(new AbortController().signal)
  assert.match(first.summary, /prod 2\.61\.0\.63 · dev 2\.62\.0\.10/)
  assert.equal(getLatestGameVersion('production')?.version, '2.61.0.63')
  assert.equal(getLatestGameVersion('dev')?.version, '2.62.0.10')

  prodVersion = '2.61.0.65'
  const second = await runGameVersionCheck(new AbortController().signal)
  assert.match(second.summary, /prod 2\.61\.0\.63 → 2\.61\.0\.65/)
  assert.equal(listGameVersionHistory('production').length, 2)
})
