import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { botText } from '../i18n/index.js'
import { feedSightings, parseScoutFeed, scoutImageHash, type ScoutFeed, type ScoutFeedCatalog, type ScoutLocalMapEvidence } from './feed.js'
import { formatScoutImageReport } from './format.js'
import { predictKnownTeam } from './model.js'
import type { NickMatch } from './nick-match.js'

const at = 1_800_000_000_000
const image = new Uint8Array([9, 2, 3])
const feedFor = async (lines: string[]): Promise<ScoutFeed> => ({
  version: 1,
  locale: 'ru',
  imageSha256: await scoutImageHash(image),
  capturedAt: at - 1_000,
  startedAt: at,
  endedAt: at + 150_000,
  lines,
})

const member = (userId: string, nick: string, clanTag: string): NickMatch => ({
  userId, nick, clanTag, squadron: clanTag, row: 0, x: 0, distance: 0, tagSeen: true,
})
const left = member('1', 'Pilot', '[OWN]')
const right = member('2', 'Opponent@live', '=OPP=')
const allySameTeam = member('3', 'Friend', '[OWN]')
const secondEnemy = member('4', 'Guest', '=OPP=')
const catalog: ScoutFeedCatalog = {
  en: {},
  ru: { 'Самолёт (вариант А)': ['plane'], 'Машина': ['tank'], 'Неясный': ['plane', 'tank'] },
}

test('a recent capture is accepted and tied to the original image', async () => {
  const feed = await feedFor(['Sample'])
  const upload = at + 160_000
  const parse = (data: ScoutFeed, now = upload) => parseScoutFeed(JSON.stringify(data), now)
  assert.deepEqual(parse(feed), feed)
  assert.notEqual(await scoutImageHash(new Uint8Array([9, 2, 2])), feed.imageSha256)
  assert.equal(parse(feed, feed.endedAt + 91_000), null)
  assert.equal(parse({ ...feed, capturedAt: feed.startedAt - 61_000 }), null)
  assert.equal(parse({ ...feed, lines: ['One\nTwo'] }), null)
})

test('local map evidence must belong to the screenshot capture and stay within the recorded geometry', async () => {
  const feed = await feedFor(['Sample'])
  const map: ScoutLocalMapEvidence = {
    capturedAt: feed.startedAt + 1000, generation: 1,
    bounds: { x0: -1500, z0: -2500, x1: 2500, z1: 1500 },
    grid: { zeroX: -1000, zeroZ: 1000, sizeX: 2000, sizeZ: 2000, stepX: 200, stepZ: 200 },
    zones: [{ label: 'A', x: 500, z: 500 }],
    spawns: [{ kind: 'tank', side: 'friendly', x: -1000, z: -1500 }],
  }
  const withMap = (evidence: unknown) => parseScoutFeed(JSON.stringify({ ...feed, map: evidence }), feed.endedAt + 2000)
  assert.deepEqual(withMap(map), { ...feed, map })
  assert.deepEqual(withMap({ ...map, names: ['unused'], zones: [{ ...map.zones[0], owner: 'unused' }] }), { ...feed, map })
  assert.deepEqual(withMap({ ...map, capturedAt: feed.capturedAt + 30_001 }), feed)
  assert.deepEqual(withMap({ ...map, capturedAt: feed.endedAt + 1 }), feed)
  assert.deepEqual(withMap({ ...map, grid: { ...map.grid, stepX: 0 } }), feed)
  assert.deepEqual(withMap({ ...map, zones: [{ label: 'A', x: 500, z: 1600 }] }), feed)
  assert.deepEqual(withMap({ ...map, spawns: [{ kind: 'player', side: 'enemy', x: 0, z: 0 }] }), feed)
})

const exec = promisify(execFile)
const collector = fileURLToPath(new URL('../../tools/scout-feed.mjs', import.meta.url))

function mockGame(variant: 'stable' | 'changed' | 'without-map'): string {
  const source = `
    const variant = ${JSON.stringify(variant)}
    let infoReads = 0
    let missionReads = 0
    globalThis.fetch = async (input, options) => {
      const url = new URL(input)
      if (url.origin !== 'http://127.0.0.1:8111' || options.method !== 'GET' || options.redirect !== 'error') {
        throw new Error('Unexpected game request')
      }
      if (url.pathname === '/mission.json') {
        missionReads++
        return Response.json({ status: variant === 'without-map' && missionReads > 3 ? 'success' : 'running' })
      }
      if (url.pathname === '/map_info.json') {
        if (variant === 'without-map') return new Response(null, { status: 404 })
        infoReads++
        return Response.json({valid: true, map_generation: variant === 'changed' ? infoReads : 7,
          map_min: [-1500, -2500], map_max: [2500, 1500], grid_zero: [-1000, 1000],
          grid_size: [2000, 2000], grid_steps: [200, 200]})
      }
      if (url.pathname === '/map_obj.json') return Response.json([
        {type: 'capture_zone', x: 0.5, y: 0.25, zone_label: 'A'},
        {type: 'respawn_base_tank', x: 0.125, y: 0.75, color: '#174DFF'},
        {type: 'respawn_base_tank', x: 0.875, y: 0.25, color: '#fa0C00'},
        {type: 'respawn_base_tank', x: 0, y: 0, color: '#ffff00'},
        {type: 'airfield', sx: 0.25, sy: 0.75, ex: 0.5, ey: 0.5, color: '#17FFFF'},
        {type: 'capture_zone', x: 2, y: 0.25, zone_label: 'B'},
        {type: 'player', x: 0.5, y: 0.5, color: '#fa0C00', name: 'ignored'}
      ])
      if (url.pathname === '/hudmsg' && variant === 'without-map') return Response.json({ damage: [] })
      throw new Error('Unexpected game route: ' + url.pathname)
    }
  `
  return `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
}

test('the collector writes a map-only attachment and checks that the game stayed on the same map', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wt-scout-feed-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const shot = join(dir, 'map.png')
  const changed = join(dir, 'changed.png')
  const decision = '728bc928-db96-4406-b6ba-d26aef09ae10'
  await Promise.all([writeFile(shot, image), writeFile(changed, image)])
  await Promise.all([
    exec(process.execPath, ['--import', mockGame('stable'), collector, shot, '--map-only', '--setup-decision', decision, 'en'], { timeout: 8000 }),
    assert.rejects(exec(process.execPath, ['--import', mockGame('changed'), collector, changed, '--map-only'], { timeout: 8000 }),
      /local map changed during the capture/u),
  ])
  await assert.rejects(readFile(join(dir, 'changed.scout-feed.json')), { code: 'ENOENT' })
  const data = await readFile(join(dir, 'map.scout-feed.json'), 'utf8')
  const feed = parseScoutFeed(data, Date.now())
  assert.ok(feed?.map)
  assert.equal(feed.locale, 'en')
  assert.equal(feed.setupDecisionId, decision)
  assert.equal(parseScoutFeed(JSON.stringify({ ...feed, setupDecisionId: '../other' }), Date.now())?.setupDecisionId, undefined)
  assert.deepEqual(feed.lines, [])
  assert.equal(feed.imageSha256, await scoutImageHash(image))
  assert.equal(feed.map.generation, 7)
  assert.deepEqual(feed.map.zones, [{ label: 'A', x: 500, z: 500 }])
  assert.deepEqual(feed.map.spawns, [
    { kind: 'tank', side: 'friendly', x: -1000, z: -1500 },
    { kind: 'tank', side: 'enemy', x: 2000, z: 500 },
    { kind: 'tank', side: 'unknown', x: -1500, z: 1500 },
    { kind: 'airfield', side: 'friendly', x: 0, z: -1000 },
  ])
})

test('the legacy collector still writes the feed when map data is unavailable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wt-scout-feed-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const shot = join(dir, 'feed.png')
  await writeFile(shot, image)
  await exec(process.execPath, ['--import', mockGame('without-map'), collector, shot], { timeout: 8000 })
  const feed = parseScoutFeed(await readFile(join(dir, 'feed.scout-feed.json'), 'utf8'), Date.now())
  assert.ok(feed)
  assert.equal(feed.map, undefined)
  assert.equal(feed.imageSha256, await scoutImageHash(image))
})

test('a killfeed line needs opposite roster sides and one exact enemy vehicle', async () => {
  const roster = { allies: [left, allySameTeam], enemies: [right, secondEnemy] }
  const feed = await feedFor([
    '[[OWN]] Pilot (Машина) уничтожил [[[OWN]] Friend (Машина)]',
    '[[OWN]] Pilot (Машина) уничтожил [[=OPP=] Guest (Неясный)]',
    '[[OWN]] Pilot (Машина) уничтожил [[OTHER] Guest (Машина)]',
    '[[OWN]] Pilot (Машина) сбил [[=OPP=] Opponent (Самолёт (вариант А))]',
    '[[OWN]] Pilot (Машина) уничтожил [[=OPP=] Opponent (Машина)]',
  ])
  const observed = feedSightings(feed, roster, catalog)
  assert.deepEqual([...observed], [['2', 'plane']])
  const vehicles = { plane: { name: 'Plane', cls: 'F' as const, country: 'usa' } }
  const prediction = predictKnownTeam({
    players: roster.enemies,
    unknownPlayers: 0,
    battles: [],
    now: at / 1000,
    stages: [],
    classOf: id => id === 'plane' ? 'F' : '?',
    observedVehicles: observed,
  })
  assert.equal(prediction.setup.airChance, 1)
  const response = formatScoutImageReport({
    squadron: null, allySquadron: null, prediction, recognised: 2, anonymous: null, unread: [],
    enemyFlags: { read: 1, rowsWithout: 0 }, statShark: { players: 0, pending: false },
    feedMatches: 1, vehicles, now: at / 1000,
  }, botText('ru'))
  assert.match(response.description, /по приложенному киллфиду · 1/u)
  assert.match(response.fields.map(field => field.value).join('\n'), /\*\*Plane\*\* \(из киллфида\)/u)
})
