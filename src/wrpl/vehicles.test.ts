import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { closeWorkerPool } from '../workers/pool.js'
import { buildVehicleDict, ensureUpdatedVehicleDict, ensureVehicleDict, loadCachedVehicleDict } from './vehicles.js'
import { vehicleBrOf, vehicleCatalogAt } from './vehicle-ratings.js'

test('a published patch updates ratings in the cache while the previous dictionary keeps serving', async (t) => {
  const previousCwd = process.cwd()
  const previousFetch = globalThis.fetch
  const root = mkdtempSync(path.join(tmpdir(), 'wtbot-vehicles-'))
  let clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  let revision = 'a'.repeat(40)
  let version = '2.61.0.44'
  let revisionUnavailable = false
  const sources: Record<string, string> = {
    'units.csv': '"old_tank_shop";"Old Tank";\n"new_tank_shop";"New Tank";\n',
    'wpcost.blkx': JSON.stringify({
      old_tank: { unitClass: 'exp_tank', country: 'country_germany', economicRankHistorical: 15 },
      new_tank: { unitClass: 'exp_SPAA', country: 'country_usa', economicRankHistorical: 21 },
    }),
    'unittags.blkx': '{}',
  }
  const urls: string[] = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input)
    urls.push(url)
    if (url.endsWith('/git/ref/heads/master')) return revisionUnavailable
      ? new Response('', { status: 503 }) : new Response(JSON.stringify({ object: { sha: revision } }))
    assert.ok(url.includes(`/${revision}/`), 'all source files use the published revision')
    if (url.endsWith('/version')) return new Response(version)
    const body = sources[url.slice(url.lastIndexOf('/') + 1)]
    return body === undefined ? new Response('', { status: 404 }) : new Response(body)
  }) as typeof fetch
  try {
    process.chdir(root)
    mkdirSync('data')
    const cacheFile = path.join('data', 'wt-vehicles.json')
    writeFileSync(cacheFile, JSON.stringify({ old_tank: { name: 'Old Tank', cls: 'T', country: 'germany' } }))
    const weekAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000)
    utimesSync(cacheFile, weekAgo, weekAgo)

    const first = await ensureVehicleDict()
    assert.deepEqual(Object.keys(first), ['old_tank'], 'the cached dictionary is served at once')
    // The first load starts refresh while serving the old dictionary.
    let current = first
    for (let i = 0; i < 300 && !current['new_tank']; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      current = await ensureVehicleDict()
    }
    assert.deepEqual(current['new_tank'], { name: 'New Tank', cls: 'AA', country: 'usa', groundRbBr: 8 })
    const firstObserved = Math.floor(clock / 1_000)
    assert.equal(urls.length, 5)
    assert.ok(JSON.parse(readFileSync(cacheFile, 'utf8')).new_tank, 'the rebuild replaces the cache file')

    await ensureUpdatedVehicleDict()
    assert.equal(urls.length, 5, 'a recent revision check is reused')

    revision = 'b'.repeat(40)
    version = '2.61.0.55'
    sources['wpcost.blkx'] = JSON.stringify({
      old_tank: { unitClass: 'exp_tank', country: 'country_germany', economicRankHistorical: 18 },
      new_tank: { unitClass: 'exp_SPAA', country: 'country_usa', economicRankHistorical: 21 },
    })
    clock += 16 * 60 * 1000
    const cached = await Promise.all([ensureUpdatedVehicleDict(), ensureUpdatedVehicleDict()])
    assert.ok(cached.every(dict => dict['old_tank']?.groundRbBr === 6))
    for (let i = 0; i < 300 && current['old_tank']?.groundRbBr !== 7; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      current = await ensureVehicleDict()
    }
    const freshReader = await loadCachedVehicleDict()
    assert.equal(freshReader['old_tank']?.groundRbBr, 7)
    assert.equal(vehicleCatalogAt(freshReader, firstObserved)['old_tank']?.groundRbBr, 6)
    assert.equal(vehicleBrOf(freshReader, firstObserved, '2.61.0.44')('old_tank'), 6)
    assert.equal(vehicleBrOf(freshReader, firstObserved, '2.61.0.43')('old_tank'), undefined)
    assert.equal(vehicleBrOf(freshReader, Math.floor(clock / 1_000), version)('old_tank'), 7)
    assert.equal(readFileSync(path.join('data', 'wt-vehicles.revision'), 'utf8').trim(), `2:${revision}`)
    assert.equal(urls.length, 10, 'simultaneous requests share a single revision check and rebuild')

    revisionUnavailable = true
    clock += 16 * 60 * 1000
    assert.equal((await ensureUpdatedVehicleDict())['old_tank']?.groundRbBr, 7)
    assert.equal((await loadCachedVehicleDict())['old_tank']?.groundRbBr, 7)
    assert.equal(urls.length, 11)
  } finally {
    process.chdir(previousCwd)
    globalThis.fetch = previousFetch
    rmSync(root, { recursive: true, force: true })
    await closeWorkerPool()
  }
})

test('only Gold-priced vehicles with research-free combat tiers include their modifications', () => {
  const unit = { unitClass: 'exp_tank', economicRankHistorical: 24 }
  const modifications = {
    parts: { tier: 1, value: 0, costGold: 0 },
    ammo: { tier: 4, value: 350, costGold: 0 },
    allowPremDecals: { tier: 0, reqExp: 160_000, costGold: 0 },
  }
  const dict = buildVehicleDict('', JSON.stringify({
    premium: { ...unit, costGold: 9000, modifications },
    squadron: { ...unit, openCostGold: 7900, modifications },
    research: { ...unit, costGold: 9000, modifications: { ...modifications, parts: { tier: 1, costGold: 0, reqExp: 3900 } } },
    unknown: { ...unit, costGold: 9000 },
  }), '{}')
  assert.equal(dict['premium']?.modificationsIncluded, true)
  for (const id of ['squadron', 'research', 'unknown']) assert.equal(dict[id]?.modificationsIncluded, undefined)
})

test('the operator flag is kept where it is not the tree nation', () => {
  const dict = buildVehicleDict(
    '"sw_k9_vidar_shop";"VIDAR";\n"sw_strv_103a_shop";"Strv 103A";\n"us_m247_shop";"M247";\n',
    JSON.stringify({
      sw_k9_vidar: { unitClass: 'exp_tank', country: 'country_sweden' },
      sw_strv_103a: { unitClass: 'exp_tank', country: 'country_sweden' },
      us_m247: { unitClass: 'exp_SPAA', country: 'country_usa' },
    }),
    JSON.stringify({
      sw_k9_vidar: { operatorCountry: 'country_norway' },
      sw_strv_103a: { operatorCountry: 'country_sweden' },
      us_m247: { operatorCountry: 'country_usa_modern' },
    }),
  )
  assert.deepEqual(dict['sw_k9_vidar'], { name: 'VIDAR', cls: 'T', country: 'sweden', operator: 'norway' })
  assert.deepEqual(dict['sw_strv_103a'], { name: 'Strv 103A', cls: 'T', country: 'sweden' })
  assert.equal(dict['us_m247']?.operator, 'usa_modern')
})

test('the dictionary reads ground RB ratings and verified scout UAV equipment', () => {
  const dict = buildVehicleDict('', JSON.stringify({
    air: { unitClass: 'exp_fighter', economicRankHistorical: 39, economicRankTankHistorical: 38 },
    light: { unitClass: 'exp_tank', economicRankHistorical: 22, modifications: { tank_support_ucav: {} } },
    old: { unitClass: 'exp_tank', economicRankHistorical: 21, modifications: { airstrike: {} } },
    unknown: { unitClass: 'exp_tank', economicRankHistorical: '22' },
  }), JSON.stringify({ light: { tags: { type_light_tank: true } }, old: { tags: { type_light_tank: true } } }))
  assert.equal(dict['air']?.groundRbBr, 13.7)
  assert.equal(dict['air']?.groundRbMaxBr, 13.7)
  assert.equal(dict['light']?.groundRbBr, 8.3)
  assert.equal(dict['light']?.scoutDrone, true)
  assert.equal(dict['old']?.scoutDrone, undefined)
  assert.equal(dict['unknown']?.groundRbBr, undefined)
})

test('aircraft loadout Battle Rating uses the largest valid modification offset in Ground RB', () => {
  const dict = buildVehicleDict('', JSON.stringify({
    z_9w: { unitClass: 'exp_helicopter', economicRankHistorical: 26, modifications: { ty_90: { addMrank: 3 } } },
    j_22m1a: { unitClass: 'exp_assault', economicRankHistorical: 24, economicRankTankHistorical: 25,
      modifications: { first: { addMrank: 4 }, second: { addMrank: 6 }, invalid: { addMrank: '14' } } },
  }), '{}')
  assert.equal(dict['z_9w']?.groundRbBr, 9.7)
  assert.equal(dict['z_9w']?.groundRbMaxBr, 10.7)
  assert.equal(dict['j_22m1a']?.groundRbBr, 9.3)
  assert.equal(dict['j_22m1a']?.groundRbMaxBr, 11.3)
})
