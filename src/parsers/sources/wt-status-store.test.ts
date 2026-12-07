import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import {
  closeDb,
  getLatestItems,
  initDb,
  recordGameVersion,
} from '../../db/index.js'
import { PlayerStatsCoordinator } from '../../player-stats/comparison.js'
import { buildServer } from '../../web/index.js'
import { configureCharServiceForTests, setCharReadService } from './wt-char-service.js'
import { NEWS_SOURCE } from './wt-news.js'
import { resetWtTransportState } from './wt-request.js'
import {
  getLatestGameStatusSnapshot,
  parseSteamOnlineCount,
  parseWorldWarStatus,
  runStatusPoll,
} from './wt-status.js'
import {
  parseInGameItemPrices,
  parseStoreItemsInfo,
  runStorePoll,
} from './wt-store.js'

beforeEach(() => {
  initDb(':memory:', { allowCreate: true })
  resetWtTransportState()
  configureCharServiceForTests({ enabled: true, sessionFile: '', resetState: true })
})

afterEach(() => {
  configureCharServiceForTests({ enabled: null, sessionFile: null, resetState: true })
  closeDb()
})

test('runStatusPoll tracks Steam online peak, detects World War season start once, and serves /api/game-status', async (t) => {
  assert.equal(parseSteamOnlineCount({ response: { result: 1, player_count: 84210 } }), 84210)
  const parsedWw = parseWorldWarStatus({
    seasonName: 'Road to the West',
    operations: [{ name: 'Battle of the Fulda Gap', isActive: true }],
  }, 1_796_600_000)
  assert.equal(parsedWw.active, true)
  assert.equal(parsedWw.operationCount, 1)

  let steamPlayers = 82_500
  let wwActive = false

  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    assert.match(String(url), /GetNumberOfCurrentPlayers/)
    return Response.json({ response: { result: 1, player_count: steamPlayers } })
  })

  setCharReadService({
    async charRead(action) {
      assert.equal(action, 'cln_ww_global_status_short')
      return {
        status: 200,
        bytes: 64,
        format: 'JSON',
        data: wwActive
          ? { seasonName: 'Nordwind', operations: [{ name: 'Nordwind', isActive: true }] }
          : { operations: [] },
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

  recordGameVersion({ channel: 'production', version: '2.61.0.63', observedAt: 1_796_600_000 })
  recordGameVersion({ channel: 'dev', version: '2.62.0.21', observedAt: 1_796_600_000 })

  const r1 = await runStatusPoll(new AbortController().signal)
  assert.match(r1.summary, /82,500/)
  assert.match(r1.summary, /WW: inactive/)
  assert.equal(getLatestItems(10, NEWS_SOURCE).length, 0)

  // Second tick: World War starts and Steam online drops slightly -> 24h peak preserved, alert published once.
  steamPlayers = 79_000
  wwActive = true
  const r2 = await runStatusPoll(new AbortController().signal)
  assert.match(r2.summary, /WW: active \(1 ops\) \[alert\]/)
  const newsAfterStart = getLatestItems(10, NEWS_SOURCE)
  assert.equal(newsAfterStart.length, 1)
  assert.equal((newsAfterStart[0]?.data as { kind?: string }).kind, 'worldwar')

  // Third tick with same active season: no duplicate alert.
  const r3 = await runStatusPoll(new AbortController().signal)
  assert.doesNotMatch(r3.summary, /\[alert\]/)
  assert.equal(getLatestItems(10, NEWS_SOURCE).length, 1)

  const snap = getLatestGameStatusSnapshot()
  assert.equal(snap.online.steam, 79_000)
  assert.equal(snap.online.steamPeak24h, 82_500)
  assert.equal(snap.versions.production?.version, '2.61.0.63')
  assert.equal(snap.versions.dev?.version, '2.62.0.21')
  assert.equal(snap.worldWar?.active, true)

  const app = buildServer({
    getBotStatus: () => ({ online: true, tag: 'bot#1', guilds: 1, uptimeSec: 1 }),
    refreshVoice: async () => ({ players: 0, clans: 0 }),
    playerStats: new PlayerStatsCoordinator({ externalServices: [], externalSource: 'official-profile' }),
  })
  t.after(() => app.close())

  const res = await app.inject({
    method: 'GET',
    url: '/api/game-status',
    headers: { host: '127.0.0.1:3000' },
  })
  assert.equal(res.statusCode, 200)
  const body = res.json() as {
    ok: boolean
    online: { steam: number; steamPeak24h: number }
    versions: { production: { version: string } }
    worldWar: { active: boolean }
  }
  assert.equal(body.ok, true)
  assert.equal(body.online.steam, 79_000)
  assert.equal(body.online.steamPeak24h, 82_500)
  assert.equal(body.versions.production.version, '2.61.0.63')
  assert.equal(body.worldWar.active, true)
})

test('runStorePoll detects Gaijin Store bundle discounts and GE/SL GetItemPrices drops', async (t) => {
  const guid = '2A1BAB71-0847-4BF2-97FD-FB6339F29028'
  const bundles = parseStoreItemsInfo({
    status: 'OK',
    items: {
      [guid]: {
        item_id: '16113',
        title: 'Click-Bait Pack',
        shop_price: 34.99,
        base_price: 69.99,
        currency: 'USD',
        url: 'https://store.gaijin.net/story.php?id=16113',
      },
    },
  })
  assert.equal(bundles.length, 1)
  assert.equal(bundles[0]?.discountPercent, 50)

  const parsedPrices = parseInGameItemPrices({ response: { itemPrices: { '300016': 1000, '300017': { price: 500 } } } })
  assert.equal(parsedPrices.get('300016'), 1000)
  assert.equal(parsedPrices.get('300017'), 500)

  let gePrice = 2000
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    assert.equal(String(url), 'https://api.gaijinent.com/item_info.php')
    return Response.json({
      status: 'OK',
      items: {
        [guid]: {
          item_id: '16113',
          title: 'Click-Bait Pack',
          shop_price: 34.99,
          base_price: 69.99,
          currency: 'USD',
          url: 'https://store.gaijin.net/story.php?id=16113',
        },
      },
    })
  })

  setCharReadService({
    async charRead(action, target) {
      assert.equal(action, 'GetItemPrices')
      if (target === 'WTE') return { status: 200, bytes: 64, format: 'JSON', data: { response: { itemPrices: { '300016': gePrice } } } }
      return { status: 200, bytes: 64, format: 'JSON', data: { response: { itemPrices: { '400001': 50000 } } } }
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

  // First run: establishes GE baseline (2000) and publishes 1 store bundle discount alert.
  const run1 = await runStorePoll(new AbortController().signal, [guid])
  assert.match(run1.summary, /1 discounted, 1 alerts/)
  assert.equal(getLatestItems(10, NEWS_SOURCE).length, 1)

  // Second run: GE item drops to 1000 (-50%), bundle alert is deduplicated.
  gePrice = 1000
  const run2 = await runStorePoll(new AbortController().signal, [guid])
  assert.match(run2.summary, /1 discounted, 0 alerts/)
  assert.match(run2.summary, /1 drops/)
  assert.equal(getLatestItems(10, NEWS_SOURCE).length, 1)

  const snap = getLatestGameStatusSnapshot()
  const store = snap.storeDiscounts as { inGameDiscounts: Array<{ itemDefId: string; discountPercent: number }> }
  assert.equal(store.inGameDiscounts[0]?.itemDefId, '300016')
  assert.equal(store.inGameDiscounts[0]?.discountPercent, 50)
})
