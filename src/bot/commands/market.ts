import { EmbedBuilder, MessageFlags, SlashCommandBuilder } from 'discord.js'
import { botText, type BotText } from '../../i18n/index.js'
import {
  CharServiceUnavailableError,
  isCharServiceReady,
  readCharService,
} from '../../parsers/sources/wt-char-service.js'
import { channelLocale } from '../locale.js'
import type { Command } from '../types.js'

const GJN_SCALE = 10_000
const MAX_BOOK_LEVELS = 3
const MAX_OTHER_MATCHES = 5

export interface MarketAssetSummary {
  hashName: string
  displayName: string
  priceGjn: number | null
  depth: number | null
}

export interface MarketOrderLevel {
  priceGjn: number
  count: number
}

export interface MarketOrderBook {
  buy: MarketOrderLevel[]
  sell: MarketOrderLevel[]
}

export interface MarketPeriodStats {
  volume: number
  avgGjn: number
  minGjn: number
  maxGjn: number
  lastGjn: number
}

export interface MarketPairHistory {
  last24h: MarketPeriodStats | null
  last7d: MarketPeriodStats | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanText(value: unknown, maxLen = 160): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen)
}

function parseGjnPrice(raw: unknown): number | null {
  const num = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && raw.trim() !== ''
      ? Number(raw.trim())
      : NaN
  if (!Number.isFinite(num) || num <= 0) return null
  return num / GJN_SCALE
}

export function formatGjn(price: number): string {
  return `${price.toFixed(2)} GJN`
}

export function parseMarketSearchResults(data: unknown): MarketAssetSummary[] {
  if (!isRecord(data) || !isRecord(data['response'])) return []
  const assets = data['response']['assets']
  if (!Array.isArray(assets)) return []
  const out: MarketAssetSummary[] = []
  for (const item of assets) {
    if (!isRecord(item)) continue
    const hashName = cleanText(item['hash_name'] ?? item['market_hash_name'] ?? item['market_name'], 200)
    if (!hashName) continue
    const displayName = cleanText(item['name'] ?? item['localized_name'] ?? item['market_name'] ?? hashName, 200) || hashName
    const depth = typeof item['depth'] === 'number' && Number.isSafeInteger(item['depth']) && item['depth'] >= 0
      ? item['depth']
      : null
    out.push({
      hashName,
      displayName,
      priceGjn: parseGjnPrice(item['price']),
      depth,
    })
  }
  return out
}

function parseOrderSide(raw: unknown): MarketOrderLevel[] {
  if (!Array.isArray(raw)) return []
  const levels: MarketOrderLevel[] = []
  for (const entry of raw) {
    if (Array.isArray(entry) && entry.length >= 2) {
      const priceGjn = parseGjnPrice(entry[0])
      const count = typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] > 0
        ? Math.floor(entry[1])
        : null
      if (priceGjn !== null && count !== null) levels.push({ priceGjn, count })
    } else if (isRecord(entry)) {
      const priceGjn = parseGjnPrice(entry['price'])
      const count = typeof entry['count'] === 'number' && Number.isFinite(entry['count']) && entry['count'] > 0
        ? Math.floor(entry['count'])
        : typeof entry['amount'] === 'number' && Number.isFinite(entry['amount']) && entry['amount'] > 0
          ? Math.floor(entry['amount'])
          : null
      if (priceGjn !== null && count !== null) levels.push({ priceGjn, count })
    }
  }
  return levels
}

export function parseMarketOrderBook(data: unknown): MarketOrderBook {
  if (!isRecord(data) || !isRecord(data['response'])) return { buy: [], sell: [] }
  const response = data['response']
  const buy = parseOrderSide(response['BUY'] ?? response['buy']).sort((a, b) => b.priceGjn - a.priceGjn)
  const sell = parseOrderSide(response['SELL'] ?? response['sell']).sort((a, b) => a.priceGjn - b.priceGjn)
  return { buy, sell }
}

function summarizeSeries(series: unknown, maxPoints: number): MarketPeriodStats | null {
  if (!Array.isArray(series) || series.length === 0) return null
  const points: Array<{ priceGjn: number; volume: number }> = []
  for (const entry of series.slice(-maxPoints)) {
    if (!Array.isArray(entry) || entry.length < 3) continue
    const priceGjn = parseGjnPrice(entry[1])
    const volume = typeof entry[2] === 'number' && Number.isFinite(entry[2]) && entry[2] >= 0
      ? Math.floor(entry[2])
      : 0
    if (priceGjn !== null && volume > 0) points.push({ priceGjn, volume })
  }
  if (points.length === 0) return null
  let totalVolume = 0
  let weightedSum = 0
  let minGjn = Number.POSITIVE_INFINITY
  let maxGjn = 0
  for (const p of points) {
    totalVolume += p.volume
    weightedSum += p.priceGjn * p.volume
    if (p.priceGjn < minGjn) minGjn = p.priceGjn
    if (p.priceGjn > maxGjn) maxGjn = p.priceGjn
  }
  return {
    volume: totalVolume,
    avgGjn: weightedSum / totalVolume,
    minGjn,
    maxGjn,
    lastGjn: points[points.length - 1]!.priceGjn,
  }
}

export function parseMarketPairStats(data: unknown): MarketPairHistory {
  if (!isRecord(data) || !isRecord(data['response'])) return { last24h: null, last7d: null }
  const response = data['response']
  return {
    last24h: summarizeSeries(response['1h'], 24),
    last7d: summarizeSeries(response['1d'], 7),
  }
}

function pickBestAsset(assets: readonly MarketAssetSummary[], query: string): MarketAssetSummary {
  const needle = query.trim().toLowerCase()
  const exact = assets.find((a) =>
    a.hashName.toLowerCase() === needle || a.displayName.toLowerCase() === needle,
  )
  return exact ?? assets[0]!
}

export function buildMarketEmbed(
  asset: MarketAssetSummary,
  book: MarketOrderBook | null,
  history: MarketPairHistory | null,
  others: readonly MarketAssetSummary[],
  t: BotText,
): EmbedBuilder {
  const m = t.market
  const bestSell = book?.sell[0]?.priceGjn ?? asset.priceGjn
  const bestBuy = book?.buy[0]?.priceGjn ?? null
  const spreadText = bestSell !== null && bestBuy !== null && bestSell >= bestBuy
    ? `${formatGjn(bestSell - bestBuy)} (${bestSell > 0 ? (((bestSell - bestBuy) / bestSell) * 100).toFixed(1) : '0.0'}%)`
    : '—'

  const embed = new EmbedBuilder()
    .setColor(0xf1c40f)
    .setTitle(asset.displayName.slice(0, 256))
    .setURL(`https://trade.gaijin.net/?n=${encodeURIComponent(asset.hashName)}&viewitem=&a=1067`)
    .addFields(
      { name: m.bestSell, value: bestSell !== null ? formatGjn(bestSell) : m.noOrders, inline: true },
      { name: m.bestBuy, value: bestBuy !== null ? formatGjn(bestBuy) : m.noOrders, inline: true },
      { name: m.spread, value: spreadText, inline: true },
    )
    .setFooter({ text: `${m.footer} · ${asset.hashName}`.slice(0, 2048) })
    .setTimestamp()

  if (book && (book.sell.length > 0 || book.buy.length > 0)) {
    const asks = book.sell.slice(0, MAX_BOOK_LEVELS).map((l) => `🔴 ${formatGjn(l.priceGjn)} × ${t.number(l.count)}`)
    const bids = book.buy.slice(0, MAX_BOOK_LEVELS).map((l) => `🟢 ${formatGjn(l.priceGjn)} × ${t.number(l.count)}`)
    embed.addFields({
      name: m.orderBook,
      value: [...asks, ...bids].join('\n').slice(0, 1024),
      inline: false,
    })
  }

  const fmtPeriod = (stats: MarketPeriodStats | null): string => {
    if (!stats) return m.noTrades
    return `${formatGjn(stats.avgGjn)} avg · ${formatGjn(stats.minGjn)}–${formatGjn(stats.maxGjn)} · ${t.number(stats.volume)} vol`
  }

  if (history) {
    embed.addFields(
      { name: m.history24h, value: fmtPeriod(history.last24h), inline: true },
      { name: m.history7d, value: fmtPeriod(history.last7d), inline: true },
    )
  }

  if (others.length > 0) {
    const lines = others.slice(0, MAX_OTHER_MATCHES).map((item) => {
      const price = item.priceGjn !== null ? ` — ${formatGjn(item.priceGjn)}` : ''
      return `• ${item.displayName}${price}`
    })
    embed.addFields({
      name: m.otherMatches,
      value: lines.join('\n').slice(0, 1024),
      inline: false,
    })
  }

  return embed
}

export async function lookupMarketItem(query: string): Promise<{
  asset: MarketAssetSummary
  book: MarketOrderBook | null
  history: MarketPairHistory | null
  others: MarketAssetSummary[]
} | null> {
  const searchRes = await readCharService('cln_market_search', query)
  const assets = parseMarketSearchResults(searchRes.data)
  if (assets.length === 0) return null

  const primary = pickBestAsset(assets, query)
  const others = assets.filter((a) => a.hashName !== primary.hashName)

  const [bookRes, statRes] = await Promise.all([
    readCharService('cln_books_brief', primary.hashName).catch(() => null),
    readCharService('cln_get_pair_stat', primary.hashName).catch(() => null),
  ])

  return {
    asset: primary,
    book: bookRes ? parseMarketOrderBook(bookRes.data) : null,
    history: statRes ? parseMarketPairStats(statRes.data) : null,
    others,
  }
}

export const market: Command = {
  definition: (t) =>
    new SlashCommandBuilder()
      .setName('market')
      .setDescription(t.commands.market.description)
      .addStringOption((opt) =>
        opt
          .setName('item')
          .setDescription(t.commands.market.item)
          .setMinLength(2)
          .setMaxLength(80)
          .setRequired(true),
      ),
  async execute(interaction) {
    const t = botText(channelLocale(interaction))
    const query = interaction.options.getString('item', true).trim()
    if (!isCharServiceReady()) {
      await interaction.reply({ content: t.market.unavailable, flags: MessageFlags.Ephemeral })
      return
    }
    await interaction.deferReply()
    try {
      const found = await lookupMarketItem(query)
      if (!found) {
        await interaction.editReply(t.market.notFound(query.slice(0, 64)))
        return
      }
      const embed = buildMarketEmbed(found.asset, found.book, found.history, found.others, t)
      await interaction.editReply({ embeds: [embed] })
    } catch (error) {
      if (error instanceof CharServiceUnavailableError) {
        await interaction.editReply(t.market.unavailable)
        return
      }
      console.warn('[market] Lookup failed:', error instanceof Error ? error.message : String(error))
      await interaction.editReply(t.market.error)
    }
  },
}
