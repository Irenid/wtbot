import { config } from '../../config.js'
import { getBotState, hasItem, saveItems, setBotState } from '../../db/index.js'
import type { ParserSource } from '../types.js'
import { isCharServiceReady, readCharService } from './wt-char-service.js'
import { NEWS_SOURCE, type StoredNewsData } from './wt-news.js'
import { readPublicWt } from './wt-public-read.js'
import { STORE_STATE_KEY } from './wt-status.js'

export const STORE_SOURCE = 'wt-store'
const ITEM_PRICES_KEY = 'wt-store:item-prices'
const INTERVAL_MS = 30 * 60_000
const MAX_GUIDS_PER_BATCH = 70
const UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/

export interface StoreBundleSnapshot {
  guid: string
  itemId: string | null
  title: string
  price: number | null
  basePrice: number | null
  discountPercent: number
  currency: string
  url: string | null
  available: boolean
}

export interface InGamePriceDrop {
  itemDefId: string
  currency: 'WTE' | 'WTS'
  previousPrice: number
  currentPrice: number
  discountPercent: number
}

export interface StoredStoreSnapshot {
  updatedAt: number
  bundles: StoreBundleSnapshot[]
  activeBundleDiscounts: StoreBundleSnapshot[]
  inGameDiscounts: InGamePriceDrop[]
  wteCount: number
  wtsCount: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanText(value: unknown, maxLen = 200): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen)
}

function finitePositive(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return null
}

export function parseStoreItemsInfo(data: unknown): StoreBundleSnapshot[] {
  if (!isRecord(data) || !isRecord(data['items'])) return []
  const items: StoreBundleSnapshot[] = []
  for (const [guid, raw] of Object.entries(data['items'])) {
    if (!isRecord(raw)) continue
    const price = finitePositive(raw['shop_price'] ?? raw['price'] ?? raw['final_price'])
    const basePrice = finitePositive(raw['base_price'] ?? raw['old_price'] ?? raw['original_price'] ?? raw['regular_price'])
    const rawDiscount = finitePositive(raw['discount'] ?? raw['discount_percent'])
    const computedDiscount = rawDiscount !== null && rawDiscount > 0
      ? Math.round(rawDiscount)
      : price !== null && basePrice !== null && basePrice > price && basePrice > 0
        ? Math.round(((basePrice - price) / basePrice) * 100)
        : 0
    const title = cleanText(raw['title'] ?? raw['name'] ?? raw['item_name'] ?? raw['item_id'] ?? guid, 180)
    const rawUrl = typeof raw['url'] === 'string' && /^https?:\/\//i.test(raw['url'])
      ? raw['url']
      : typeof raw['shop_url'] === 'string' && /^https?:\/\//i.test(raw['shop_url'])
        ? raw['shop_url']
        : null
    const currency = cleanText(raw['currency'] ?? raw['currency_code'], 12).toUpperCase() || 'USD'
    items.push({
      guid,
      itemId: cleanText(raw['item_id'], 40) || null,
      title,
      price,
      basePrice: basePrice !== null && price !== null && basePrice > price ? basePrice : null,
      discountPercent: Math.min(99, Math.max(0, computedDiscount)),
      currency,
      url: rawUrl,
      available: raw['available'] !== false && raw['in_stock'] !== false,
    })
  }
  return items
}

export function parseInGameItemPrices(data: unknown): Map<string, number> {
  const prices = new Map<string, number>()
  if (!isRecord(data)) return prices
  const root = isRecord(data['response']) ? data['response'] : data
  const rawPrices = root['itemPrices']
  if (isRecord(rawPrices)) {
    for (const [id, entry] of Object.entries(rawPrices)) {
      if (typeof entry === 'number' && Number.isFinite(entry) && entry > 0) {
        prices.set(id, entry)
      } else if (isRecord(entry)) {
        const val = finitePositive(entry['price'] ?? entry['cost'] ?? entry['amount'])
        if (val !== null && val > 0) prices.set(id, val)
      }
    }
  } else if (Array.isArray(rawPrices)) {
    for (const entry of rawPrices) {
      if (!isRecord(entry)) continue
      const id = cleanText(entry['itemdefid'] ?? entry['id'] ?? entry['itemDefId'], 40)
        || (typeof entry['itemdefid'] === 'number' ? String(entry['itemdefid']) : '')
      const val = finitePositive(entry['price'] ?? entry['cost'] ?? entry['amount'])
      if (id && val !== null && val > 0) prices.set(id, val)
    }
  }
  return prices
}

function readStoredPriceBaselines(): { WTE: Record<string, number>; WTS: Record<string, number> } {
  const raw = getBotState(ITEM_PRICES_KEY)
  if (!raw) return { WTE: {}, WTS: {} }
  try {
    const parsed = JSON.parse(raw) as { WTE?: Record<string, number>; WTS?: Record<string, number> }
    return {
      WTE: isRecord(parsed.WTE) ? parsed.WTE : {},
      WTS: isRecord(parsed.WTS) ? parsed.WTS : {},
    }
  } catch {
    return { WTE: {}, WTS: {} }
  }
}

function publishBundleDiscountAlerts(bundles: readonly StoreBundleSnapshot[], nowSec: number): number {
  let announced = 0
  for (const item of bundles) {
    if (!item.available || item.discountPercent <= 0 || item.price === null) continue
    const priceTag = item.price.toFixed(2)
    const externalId = `store:${item.guid.toLowerCase()}:${priceTag}`
    if (hasItem(NEWS_SOURCE, externalId)) continue

    const oldPart = item.basePrice !== null ? ` (was ${item.basePrice.toFixed(2)} ${item.currency})` : ''
    const oldPartRu = item.basePrice !== null ? ` (было ${item.basePrice.toFixed(2)} ${item.currency})` : ''
    const url = item.url ?? 'https://store.gaijin.net/'
    const data: StoredNewsData = {
      kind: 'news',
      version: null,
      publishedAt: nowSec,
      thumb: null,
      en: {
        title: `Gaijin Store -${item.discountPercent}%: ${item.title}`,
        excerpt: `Now ${priceTag} ${item.currency}${oldPart}.`,
        url,
      },
      ru: {
        title: `Скидка Gaijin Store -${item.discountPercent}%: ${item.title}`,
        excerpt: `Цена сейчас: ${priceTag} ${item.currency}${oldPartRu}.`,
        url,
      },
    }
    saveItems(NEWS_SOURCE, [{ externalId, title: data.en.title, data: { ...data } }])
    announced += 1
  }
  return announced
}

export async function runStorePoll(
  signal: AbortSignal,
  watchGuids: readonly string[] = config.storeWatchGuids,
): Promise<{ summary: string }> {
  const nowSec = Math.floor(Date.now() / 1_000)
  const validGuids = watchGuids.filter((g) => UUID_RE.test(g))

  const bundles: StoreBundleSnapshot[] = []
  for (let i = 0; i < validGuids.length; i += MAX_GUIDS_PER_BATCH) {
    signal.throwIfAborted()
    const chunk = validGuids.slice(i, i + MAX_GUIDS_PER_BATCH)
    const res = await readPublicWt('store_item_info', chunk.join(','))
    bundles.push(...parseStoreItemsInfo(res.data))
  }

  const activeBundleDiscounts = bundles.filter((b) => b.available && b.discountPercent > 0)
  const alerts = publishBundleDiscountAlerts(activeBundleDiscounts, nowSec)

  const inGameDiscounts: InGamePriceDrop[] = []
  let wteCount = 0
  let wtsCount = 0

  if (isCharServiceReady()) {
    const baseline = readStoredPriceBaselines()
    const nextBaseline: { WTE: Record<string, number>; WTS: Record<string, number> } = {
      WTE: { ...baseline.WTE },
      WTS: { ...baseline.WTS },
    }
    for (const currency of ['WTE', 'WTS'] as const) {
      signal.throwIfAborted()
      try {
        const res = await readCharService('GetItemPrices', currency)
        const current = parseInGameItemPrices(res.data)
        if (currency === 'WTE') wteCount = current.size
        else wtsCount = current.size
        for (const [itemDefId, price] of current) {
          const prev = baseline[currency][itemDefId]
          if (typeof prev === 'number' && prev > price) {
            const discountPercent = Math.round(((prev - price) / prev) * 100)
            if (discountPercent >= 5) {
              inGameDiscounts.push({
                itemDefId,
                currency,
                previousPrice: prev,
                currentPrice: price,
                discountPercent,
              })
            }
          }
          // Track highest seen price as regular baseline so temporary discounts stay detectable.
          nextBaseline[currency][itemDefId] = Math.max(prev ?? 0, price)
        }
      } catch (error) {
        if (signal.aborted) throw error
        console.warn(`[parser:wt-store] GetItemPrices (${currency}) unavailable: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    inGameDiscounts.sort((a, b) => b.discountPercent - a.discountPercent)
    setBotState(ITEM_PRICES_KEY, JSON.stringify(nextBaseline))
  }

  const snapshot: StoredStoreSnapshot = {
    updatedAt: nowSec,
    bundles,
    activeBundleDiscounts,
    inGameDiscounts: inGameDiscounts.slice(0, 50),
    wteCount,
    wtsCount,
  }
  setBotState(STORE_STATE_KEY, JSON.stringify(snapshot))

  return {
    summary: `store bundles: ${bundles.length} (${activeBundleDiscounts.length} discounted, ${alerts} alerts) · GE/SL items: ${wteCount}/${wtsCount} (${inGameDiscounts.length} drops)`,
  }
}

export const wtStore: ParserSource = {
  name: STORE_SOURCE,
  intervalMs: INTERVAL_MS,
  run: (signal) => runStorePoll(signal),
}
