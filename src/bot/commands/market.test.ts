import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { botText } from '../../i18n/index.js'
import { configureCharServiceForTests, setCharReadService } from '../../parsers/sources/wt-char-service.js'
import {
  buildMarketEmbed,
  formatGjn,
  lookupMarketItem,
  parseMarketOrderBook,
  parseMarketPairStats,
  parseMarketSearchResults,
} from './market.js'

beforeEach(() => {
  configureCharServiceForTests({ enabled: true, sessionFile: '', resetState: true })
})

afterEach(() => {
  configureCharServiceForTests({ enabled: null, sessionFile: null, resetState: true })
})

test('market parsers decode search assets, order book levels, and 24h/7d GJN stats', () => {
  assert.equal(formatGjn(15.5), '15.50 GJN')
  const assets = parseMarketSearchResults({
    response: {
      success: true,
      assets: [
        { hash_name: 'ugcitem_1000859', name: 'IS-7', price: 15_500_000, depth: 12 },
        { hash_name: 'ugcitem_1000860', name: 'IS-7 Camo', price: 25_000, depth: 8 },
      ],
    },
  })
  assert.equal(assets.length, 2)
  assert.equal(assets[0]?.priceGjn, 1550)

  const book = parseMarketOrderBook({
    response: {
      success: true,
      BUY: [[15_000_000, 2], [14_800_000, 1]],
      SELL: [[15_500_000, 1], [16_000_000, 3]],
    },
  })
  assert.equal(book.buy[0]?.priceGjn, 1500)
  assert.equal(book.sell[0]?.priceGjn, 1550)

  const stats = parseMarketPairStats({
    response: {
      success: true,
      '1h': [[1796600000, 15_200_000, 2], [1796603600, 15_600_000, 2]],
      '1d': [[1796500000, 15_000_000, 5], [1796600000, 15_500_000, 5]],
    },
  })
  assert.equal(stats.last24h?.volume, 4)
  assert.equal(stats.last24h?.avgGjn, 1540)
  assert.equal(stats.last7d?.volume, 10)
  assert.equal(stats.last7d?.avgGjn, 1525)
})

test('lookupMarketItem queries search, order book, and pair stats via CHAR service and renders localized embeds', async () => {
  const calls: string[] = []
  setCharReadService({
    async charRead(action, target) {
      calls.push(`${action}:${target ?? ''}`)
      if (action === 'cln_market_search') {
        return {
          status: 200,
          bytes: 200,
          format: 'JSON',
          data: {
            response: {
              success: true,
              assets: [
                { hash_name: 'ugcitem_1000859', name: 'IS-7', price: 15_500_000, depth: 5 },
                { hash_name: 'ugcitem_1000999', name: 'IS-7 Decal', price: 12_000, depth: 3 },
              ],
            },
          },
        }
      }
      if (action === 'cln_books_brief') {
        return {
          status: 200,
          bytes: 100,
          format: 'JSON',
          data: {
            response: {
              success: true,
              BUY: [[15_000_000, 2]],
              SELL: [[15_500_000, 1]],
            },
          },
        }
      }
      if (action === 'cln_get_pair_stat') {
        return {
          status: 200,
          bytes: 100,
          format: 'JSON',
          data: {
            response: {
              success: true,
              '1h': [[1796600000, 15_250_000, 3]],
              '1d': [[1796600000, 15_250_000, 12]],
            },
          },
        }
      }
      throw new Error(`Unexpected action ${action}`)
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

  const found = await lookupMarketItem('IS-7')
  assert.ok(found)
  assert.equal(found.asset.hashName, 'ugcitem_1000859')
  assert.equal(found.others.length, 1)
  assert.deepEqual(calls, [
    'cln_market_search:IS-7',
    'cln_books_brief:ugcitem_1000859',
    'cln_get_pair_stat:ugcitem_1000859',
  ])

  const enEmbed = buildMarketEmbed(found.asset, found.book, found.history, found.others, botText('en')).toJSON()
  assert.equal(enEmbed.title, 'IS-7')
  assert.match(enEmbed.url ?? '', /trade\.gaijin\.net/)
  assert.equal(enEmbed.fields?.some((f) => f.value.includes('1550.00 GJN')), true)

  const ruEmbed = buildMarketEmbed(found.asset, found.book, found.history, found.others, botText('ru')).toJSON()
  assert.equal(ruEmbed.fields?.some((f) => f.name === 'Лучшая продажа'), true)
})
