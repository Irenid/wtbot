import {
  DiscordAPIError,
  EmbedBuilder,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  type Client,
} from 'discord.js'
import {
  getBotState,
  getLatestItems,
  getMaxItemId,
  setBotState,
  type StoredItem,
} from '../db/index.js'
import { botText, type Locale } from '../i18n/index.js'
import { NEWS_SOURCE, type StoredNewsData } from '../parsers/sources/wt-news.js'
import { guildChannels, removeSetting } from './guild-settings.js'
import { guildLocale } from './locale.js'

const POLL_INTERVAL_MS = 60_000
const BASELINE_KEY = 'news:lastAnnouncedId'
const MAX_BATCH = 5

const KIND_COLOR: Readonly<Record<StoredNewsData['kind'], number>> = {
  patchnote: 0x2ecc71,
  news: 0x5865f2,
  forum: 0x3498db,
  worldwar: 0xe67e22,
}

let timer: ReturnType<typeof setInterval> | null = null
let activeTick: Promise<void> | null = null
let stopping = false

function parseStoredNews(value: unknown): StoredNewsData | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Partial<StoredNewsData>
  if (!record.kind || !record.en || !record.ru) return null
  if (typeof record.en.title !== 'string' || typeof record.ru.title !== 'string') return null
  return record as StoredNewsData
}

export function buildNewsEmbed(news: StoredNewsData, locale: Locale): EmbedBuilder {
  const t = botText(locale).news
  const copy = locale === 'ru' ? news.ru : news.en
  const badge = news.kind === 'patchnote'
    ? t.patchnoteBadge
    : news.kind === 'worldwar'
      ? t.worldwarBadge
      : news.kind === 'forum'
        ? t.forumBadge
        : t.newsBadge
  const authorLine = news.version ? `${badge} · ${t.version(news.version)}` : badge

  const embed = new EmbedBuilder()
    .setColor(KIND_COLOR[news.kind] ?? 0x5865f2)
    .setAuthor({ name: authorLine.slice(0, 256) })
    .setTitle(copy.title.slice(0, 256))
    .setFooter({ text: t.footer })

  if (copy.url && /^https?:\/\//i.test(copy.url)) embed.setURL(copy.url)
  if (copy.excerpt.trim() !== '') embed.setDescription(copy.excerpt.slice(0, 2_000))
  if (news.thumb && /^https?:\/\//i.test(news.thumb)) embed.setThumbnail(news.thumb)
  if (news.publishedAt && news.publishedAt > 0) embed.setTimestamp(news.publishedAt * 1_000)
  return embed
}

function isChannelGone(error: unknown): boolean {
  return error instanceof DiscordAPIError && (
    error.code === RESTJSONErrorCodes.UnknownChannel
    || error.code === RESTJSONErrorCodes.MissingAccess
  )
}

export async function processNewsAnnouncements(client: Client): Promise<number> {
  const storedBaseline = getBotState(BASELINE_KEY)
  if (storedBaseline === null) {
    // Initialize baseline to the newest existing news item so historical posts never flood channels.
    setBotState(BASELINE_KEY, String(getMaxItemId(NEWS_SOURCE)))
    return 0
  }
  const baselineId = Number(storedBaseline)
  if (!Number.isSafeInteger(baselineId) || baselineId < 0) {
    setBotState(BASELINE_KEY, String(getMaxItemId(NEWS_SOURCE)))
    return 0
  }

  const pending: StoredItem[] = getLatestItems(50, NEWS_SOURCE)
    .filter((item) => item.id > baselineId)
    .sort((left, right) => left.id - right.id)
    .slice(0, MAX_BATCH)
  if (pending.length === 0) return 0

  const channels = guildChannels('news')
  let posted = 0
  let lastProcessedId = baselineId

  for (const item of pending) {
    if (stopping) break
    const news = parseStoredNews(item.data)
    if (news !== null && channels.length > 0) {
      for (const target of channels) {
        if (stopping) break
        try {
          const channel = await client.channels.fetch(target.channelId)
          if (channel === null || channel.isDMBased() || !channel.isTextBased() || !channel.isSendable()) {
            removeSetting('news', target.channelId)
            continue
          }
          const perms = 'permissionsFor' in channel && client.user ? channel.permissionsFor(client.user) : null
          if (perms && (!perms.has(PermissionFlagsBits.SendMessages) || !perms.has(PermissionFlagsBits.EmbedLinks))) {
            continue
          }
          const guild = 'guild' in channel ? channel.guild : null
          const locale = guild ? guildLocale(guild.id, guild.preferredLocale) : 'en'
          await channel.send({ embeds: [buildNewsEmbed(news, locale)] })
          posted += 1
        } catch (error) {
          if (isChannelGone(error)) {
            removeSetting('news', target.channelId)
          } else {
            console.warn(`[news] Failed posting news ${item.externalId} to ${target.channelId}:`, error)
          }
        }
      }
    }
    lastProcessedId = item.id
  }

  if (lastProcessedId > baselineId) {
    setBotState(BASELINE_KEY, String(lastProcessedId))
  }
  return posted
}

export function startNewsAnnouncer(client: Client): void {
  if (timer !== null) return
  stopping = false
  const runTick = (): void => {
    if (stopping || activeTick !== null) return
    activeTick = processNewsAnnouncements(client)
      .then(() => undefined)
      .catch((error: unknown) => {
        console.warn('[news] Announcer tick failed:', error)
      })
      .finally(() => {
        activeTick = null
      })
  }
  runTick()
  timer = setInterval(runTick, POLL_INTERVAL_MS)
  timer.unref()
}

export async function stopNewsAnnouncer(): Promise<void> {
  stopping = true
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
  await activeTick
}
