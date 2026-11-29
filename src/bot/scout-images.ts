/**
 * /scout by picture: a scoreboard (Tab) screenshot posted in a channel set with
 * /settings scout is read (src/scout/scoreboard-read.ts) and answered with the enemy's
 * likely setup. Every image, its reading and the prediction (also after the
 * replay or StatShark updates) are kept in data/scout-images/ (day folders) to improve the
 * reading and score the replies later (`npm run scout:outcomes`); nothing there
 * is published.
 * Two messages can be in flight so a slow attachment download leaves a slot free.
 */

import path from 'node:path'
import { EmbedBuilder, type Attachment, type Message } from 'discord.js'
import { writeFileAtomic } from '../atomic-file.js'
import { config } from '../config.js'
import { readResponseBuffer } from '../http-response.js'
import { botText, type BotText } from '../i18n/index.js'
import { captureSetupDecision } from '../platoons/setup-decision-service.js'
import { MAX_SCOUT_FEED_BYTES, parseScoutFeed, scoutImageHash, type ScoutFeed } from '../scout/feed.js'
import { formatScoutImageReport, squadronLabel } from '../scout/format.js'
import { OcrUnavailableError } from '../scout/ocr.js'
import { scoutFromImage, scoutPredictionRecord, type ScoutImageOutcome, type ScoutImageReport, type ScoutStatSharkSource } from '../scout/report.js'
import { MAX_IMAGE_BYTES } from '../scout/scoreboard-image.js'
import { isScoutChannel } from './guild-settings.js'
import { guildLocale } from './locale.js'

export const SCOUT_IMAGE_DIR = './data/scout-images'
const MAX_IMAGES_PER_MESSAGE = 4
const MAX_QUEUED = 20
const MAX_ACTIVE = 2
const DOWNLOAD_TIMEOUT_MS = 20_000
const FEED_DOWNLOAD_TIMEOUT_MS = 5_000
const POSITIONS_IMAGE = 'scout-positions.png'

export class ScoutImageQueue {
  private readonly waiting: (() => Promise<void>)[] = []
  private readonly active = new Set<Promise<void>>()

  submit(read: () => Promise<void>): boolean {
    if (this.waiting.length + this.active.size >= MAX_QUEUED) return false
    this.waiting.push(read)
    this.start()
    return true
  }

  async idle(): Promise<void> {
    // Finishing a job starts the next one before the job settles.
    while (this.active.size > 0) await Promise.all(this.active)
  }

  private start(): void {
    while (this.active.size < MAX_ACTIVE && this.waiting.length > 0) {
      const read = this.waiting.shift()!
      const job = Promise.resolve()
        .then(read)
        .catch((error: unknown) => console.error('[scout-images] message failed:', error))
        .finally(() => {
          this.active.delete(job)
          this.start()
        })
      this.active.add(job)
    }
  }
}

const queue = new ScoutImageQueue()
/** Edits waiting for a prior replay or a StatShark refresh stop on shutdown. */
const stopUpdates = new AbortController()

function imageExtension(attachment: Attachment): 'png' | 'jpg' | null {
  const type = attachment.contentType ?? ''
  const name = attachment.name.toLowerCase()
  if (type === 'image/png' || name.endsWith('.png')) return 'png'
  if (type === 'image/jpeg' || name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'jpg'
  return null
}

function isFeedAttachment(attachment: Attachment): boolean {
  const name = attachment.name.toLowerCase()
  return name === 'scout-feed.json' || name.endsWith('.scout-feed.json')
}

async function readFeedAttachment(attachment: Attachment, postedAt: number): Promise<ScoutFeed | null> {
  if (attachment.size > MAX_SCOUT_FEED_BYTES) return null
  try {
    const response = await fetch(attachment.url, { signal: AbortSignal.timeout(FEED_DOWNLOAD_TIMEOUT_MS) })
    if (!response.ok) return null
    const bytes = await readResponseBuffer(response, MAX_SCOUT_FEED_BYTES, 'scout killfeed')
    return parseScoutFeed(bytes.toString('utf8'), postedAt)
  } catch {
    return null
  }
}

export function isScoutImageMessage(message: Message): boolean {
  return !message.author.bot
    && message.attachments.some((attachment) => imageExtension(attachment) !== null)
    && isScoutChannel(message.channelId)
}

/** The replies are public: in the server's language (locale.ts). */
function messageText(message: Message): BotText {
  return botText(guildLocale(message.guildId, message.guild?.preferredLocale))
}

/** Resolves once the queued screenshots are answered; cancels pending reply edits. */
export function scoutImagesIdle(): Promise<void> {
  stopUpdates.abort()
  return queue.idle()
}

/** Queue the message's images and update the replies when more evidence is ready. */
export function handleScoutImageMessage(message: Message, statShark: ScoutStatSharkSource | null = null): void {
  if (!isScoutImageMessage(message)) return
  if (!queue.submit(() => processMessage(message, statShark))) {
    void message.reply({ content: messageText(message).scout.images.tooMany, allowedMentions: { repliedUser: false } }).catch(() => {})
  }
}

async function processMessage(message: Message, statShark: ScoutStatSharkSource | null): Promise<void> {
  const attachments = [...message.attachments.values()]
  const images = attachments.filter((attachment) => imageExtension(attachment) !== null).slice(0, MAX_IMAGES_PER_MESSAGE)
  const feedFiles = attachments.filter(isFeedAttachment).slice(0, MAX_IMAGES_PER_MESSAGE)
  const locale = guildLocale(message.guildId, message.guild?.preferredLocale)
  const text = botText(locale)
  const t = text.scout.images
  const positionsChannelId = config.scoutPositionsChannelId
  const showPositions = message.channelId === positionsChannelId
  const mirror = !showPositions && message.channelId === config.scoutPositionsSourceId
    && positionsChannelId !== '' && isScoutChannel(positionsChannelId)
  if ('sendTyping' in message.channel) void message.channel.sendTyping().catch(() => {})
  const feeds = Promise.all(feedFiles.map(file => readFeedAttachment(file, message.createdTimestamp))).then(readings => {
    const byHash = new Map<string, ScoutFeed>()
    for (const feed of readings) {
      if (feed && (byHash.get(feed.imageSha256)?.endedAt ?? 0) < feed.endedAt) byHash.set(feed.imageSha256, feed)
    }
    return byHash
  })
  const day = new Date(message.createdTimestamp).toISOString().slice(0, 10)
  const dir = path.join(SCOUT_IMAGE_DIR, day)
  // Preserve attachment order within a message and keep one image buffer per intake slot.
  for (const [index, attachment] of images.entries()) {
    const base = path.join(dir, `${message.id}-${index}`)
    const record: Record<string, unknown> = {
      messageId: message.id,
      channelId: message.channelId,
      postedAt: new Date(message.createdTimestamp).toISOString(),
      receivedAt: new Date().toISOString(),
      name: attachment.name,
    }
    let reply: string | EmbedBuilder
    let mirroredReply: EmbedBuilder | undefined
    let update: AsyncIterable<ScoutImageReport> | null = null
    let unmatchedFeed = false
    let archived = Promise.resolve()
    let setupCapture = Promise.resolve()
    try {
      if (attachment.size > MAX_IMAGE_BYTES) throw new UserFacingError(t.tooLarge)
      const response = await fetch(attachment.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
      if (!response.ok) throw new Error(`HTTP ${response.status} downloading the attachment`)
      const bytes = await readResponseBuffer(response, MAX_IMAGE_BYTES, 'scoreboard screenshot')
      const file = `${base}.${imageExtension(attachment)}`
      archived = writeFileAtomic(file, bytes).then(() => {
        record['file'] = path.basename(file)
      }).catch((error: unknown) => {
        console.warn('[scout-images] could not save the screenshot:', error)
      })
      const byHash = await feeds
      const feed = byHash.size ? byHash.get(await scoutImageHash(bytes)) ?? null : null
      unmatchedFeed = feedFiles.length > 0 && !feed
      const postedAt = Math.floor(message.createdTimestamp / 1000)
      const outcome = await scoutFromImage(bytes, postedAt, statShark, feed, stopUpdates.signal, locale, showPositions || mirror)
      record['read'] = outcome.read
      if (feed?.setupDecisionId && !stopUpdates.signal.aborted) {
        setupCapture = captureSetupDecision(feed, outcome.read).then(bound => {
          record['setupContextBound'] = bound
        }).catch((error: unknown) => {
          console.warn('[scout-images] Could not bind the setup context:', error)
        })
      }
      reply = replyFor(outcome, text, unmatchedFeed, showPositions)
      if (outcome.kind === 'report') {
        if (mirror) mirroredReply = reportEmbed(outcome.report, text, unmatchedFeed, true)
        record['enemySquadron'] = outcome.report.squadron?.core ?? null
        record['allySquadron'] = outcome.report.allySquadron?.core ?? null
        record['prediction'] = scoutPredictionRecord(outcome.report)
        update = outcome.update
      }
    } catch (error) {
      record['error'] = error instanceof Error ? error.message : String(error)
      reply = error instanceof UserFacingError
        ? error.message
        : error instanceof OcrUnavailableError
          ? t.noOcr
          : t.unreadable
      if (!(error instanceof UserFacingError)) console.error('[scout-images] reading failed:', error)
    }
    const saved = Promise.all([archived, setupCapture]).then(() => writeFileAtomic(`${base}.json`, JSON.stringify(record, null, 2))).catch((error: unknown) => {
      console.warn('[scout-images] could not save the reading:', error)
    })
    const [sent] = await Promise.allSettled([message.reply(replyOptions(reply)), saved])
    if (sent.status === 'rejected') throw sent.reason
    const edits = [trackReply(sent.value, reply, text, unmatchedFeed, showPositions)]
    if (mirror) {
      try {
        const destination = await message.guild?.channels.fetch(positionsChannelId)
        if (!destination?.isSendable()) throw new Error('Scout positions channel is unavailable')
        const initial = mirroredReply ?? reply
        const mirrored = await destination.send(replyOptions(initial))
        edits.push(trackReply(mirrored, initial, text, unmatchedFeed, true))
      } catch (error) {
        console.warn('[scout-images] Could not mirror the reply:', error)
      }
    }
    const pendingUpdates = update
    if (pendingUpdates) {
      void (async () => {
        for await (const next of pendingUpdates) {
          if (stopUpdates.signal.aborted) return
          record['predictionUpdated'] = scoutPredictionRecord(next)
          await writeFileAtomic(`${base}.json`, JSON.stringify(record, null, 2)).catch((error: unknown) => {
            console.warn('[scout-images] could not save the updated prediction:', error)
          })
          if (stopUpdates.signal.aborted) return
          await Promise.all(edits.map(edit => edit(next).catch((error: unknown) => {
            console.warn('[scout-images] Could not edit a reply:', error)
          })))
        }
      })().catch((error: unknown) => console.warn('[scout-images] Reply update failed:', error))
    }
  }
}

class UserFacingError extends Error {}

function replyOptions(reply: string | EmbedBuilder) {
  return {
    ...(typeof reply === 'string' ? { content: reply } : { embeds: [reply] }),
    allowedMentions: { parse: [], repliedUser: false } as const,
  }
}

function trackReply(sent: Message, reply: string | EmbedBuilder, text: BotText, unmatchedFeed: boolean, showPositions: boolean) {
  let previous = reply instanceof EmbedBuilder ? JSON.stringify(reply.toJSON()) : undefined
  let previousImage: ArrayBuffer | null = null
  return async (report: ScoutImageReport): Promise<void> => {
    const embed = reportEmbed(report, text, unmatchedFeed, showPositions)
    const serialized = JSON.stringify(embed.toJSON())
    const image = showPositions ? report.positions?.image ?? null : null
    if (previous === serialized && previousImage === image) return
    if (previousImage !== image) {
      await sent.edit({ embeds: [embed], attachments: [], files: image ? [{ attachment: Buffer.from(image), name: POSITIONS_IMAGE }] : [] })
    } else {
      await sent.edit({ embeds: [embed] })
    }
    previous = serialized
    previousImage = image
  }
}

function replyFor(outcome: ScoutImageOutcome, text: BotText, unmatchedFeed: boolean, showPositions: boolean): string | EmbedBuilder {
  const t = text.scout.images
  switch (outcome.kind) {
    case 'no-table':
      return t.noTable
    case 'no-players':
      return t.noPlayers
    case 'one-side':
      return t.oneSide(outcome.squadron ? squadronLabel(outcome.squadron.displayTag, outcome.squadron.name) : null)
    case 'report':
      return reportEmbed(outcome.report, text, unmatchedFeed, showPositions)
  }
}

function reportEmbed(report: ScoutImageReport, text: BotText, unmatchedFeed: boolean, showPositions: boolean): EmbedBuilder {
  const formatted = formatScoutImageReport(report, text, unmatchedFeed, showPositions)
  const embed = new EmbedBuilder().setTitle(formatted.title).setDescription(formatted.description).setColor(formatted.color)
  if (showPositions && report.positions?.image) embed.setImage(`attachment://${POSITIONS_IMAGE}`)
  if (formatted.fields.length > 0) embed.addFields(formatted.fields)
  return embed
}
