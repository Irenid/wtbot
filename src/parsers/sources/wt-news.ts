import { hasItem, saveItems, type ParsedItem } from '../../db/index.js'
import type { ParserSource } from '../types.js'
import { readPublicWt } from './wt-public-read.js'

export const NEWS_SOURCE = 'wt-news'
const INTERVAL_MS = 15 * 60_000
const MAX_DETAIL_FETCHES_PER_RUN = 3
const MAX_EXCERPT_CHARS = 700
const MAX_ITEMS_PER_FEED = 10

export interface LocalizedNewsCopy {
  title: string
  excerpt: string
  url: string
}

export interface StoredNewsData {
  kind: 'patchnote' | 'news' | 'forum' | 'worldwar'
  version: string | null
  publishedAt: number | null
  thumb: string | null
  en: LocalizedNewsCopy
  ru: LocalizedNewsCopy
}

interface PatchnoteListItem {
  id: number
  title: string
  titleshort: string | null
  kind: 'patchnote' | 'news'
  version: string | null
  date: number | null
  thumb: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 10_000_000_000 ? Math.floor(value / 1_000) : Math.floor(value)
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value.trim())
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1_000)
  }
  return null
}

export function parsePatchnotesList(data: unknown): PatchnoteListItem[] {
  if (!isRecord(data) || !Array.isArray(data['result'])) return []
  const items: PatchnoteListItem[] = []
  for (const raw of data['result'].slice(0, MAX_ITEMS_PER_FEED)) {
    if (!isRecord(raw)) continue
    const id = typeof raw['id'] === 'number' && Number.isSafeInteger(raw['id']) && raw['id'] > 0
      ? raw['id']
      : typeof raw['id'] === 'string' && /^\d+$/.test(raw['id'])
        ? Number(raw['id'])
        : null
    const title = cleanText(raw['title'], 200)
    if (id === null || !title) continue
    items.push({
      id,
      title,
      titleshort: cleanText(raw['titleshort'], 120) || null,
      kind: raw['kind'] === 'patchnote' ? 'patchnote' : 'news',
      version: cleanText(raw['version'], 40) || null,
      date: parseTimestamp(raw['date']),
      thumb: typeof raw['thumb'] === 'string' && /^https?:\/\//i.test(raw['thumb']) ? raw['thumb'] : null,
    })
  }
  return items
}

export function extractPatchnoteExcerpt(data: unknown): string {
  if (!isRecord(data) || !isRecord(data['result'])) return ''
  const content = data['result']['content']
  if (!Array.isArray(content)) return ''
  const lines: string[] = []
  let totalLen = 0
  for (const block of content) {
    if (!isRecord(block)) continue
    const type = block['t']
    const value = block['v']
    if ((type === 'h1' || type === 'h2' || type === 'text') && typeof value === 'string') {
      const text = cleanText(value, 220)
      if (!text) continue
      const formatted = type === 'h1' || type === 'h2' ? `**${text}**` : text
      if (totalLen + formatted.length > MAX_EXCERPT_CHARS) break
      lines.push(formatted)
      totalLen += formatted.length + 1
    } else if (type === 'list' && Array.isArray(value)) {
      for (const item of value) {
        if (typeof item !== 'string') continue
        const bullet = `• ${cleanText(item, 180)}`
        if (bullet.length <= 2) continue
        if (totalLen + bullet.length > MAX_EXCERPT_CHARS) break
        lines.push(bullet)
        totalLen += bullet.length + 1
      }
    }
    if (totalLen >= MAX_EXCERPT_CHARS) break
  }
  return lines.join('\n').slice(0, MAX_EXCERPT_CHARS)
}

interface ForumTopicItem {
  id: number
  title: string
  slug: string
  createdAt: number | null
  excerpt: string
  thumb: string | null
}

export function parseForumNewsList(data: unknown): ForumTopicItem[] {
  if (!isRecord(data) || !isRecord(data['topic_list']) || !Array.isArray(data['topic_list']['topics'])) {
    return []
  }
  const items: ForumTopicItem[] = []
  for (const raw of data['topic_list']['topics'].slice(0, MAX_ITEMS_PER_FEED)) {
    if (!isRecord(raw)) continue
    if (raw['pinned'] === true) continue
    const id = typeof raw['id'] === 'number' && Number.isSafeInteger(raw['id']) && raw['id'] > 0 ? raw['id'] : null
    const title = cleanText(raw['title'], 200)
    const slug = typeof raw['slug'] === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(raw['slug']) ? raw['slug'] : ''
    if (id === null || !title) continue
    const thumb = typeof raw['image_url'] === 'string' && /^https?:\/\//i.test(raw['image_url'])
      ? raw['image_url']
      : null
    items.push({
      id,
      title,
      slug,
      createdAt: parseTimestamp(raw['created_at']),
      excerpt: cleanText(raw['excerpt'], MAX_EXCERPT_CHARS),
      thumb,
    })
  }
  return items
}

export async function runNewsPoll(signal: AbortSignal): Promise<{ summary: string }> {
  const records: ParsedItem[] = []

  const [enRes, ruRes] = await Promise.all([
    readPublicWt('get_patchnotes', 'en/pc'),
    readPublicWt('get_patchnotes', 'ru/pc'),
  ])
  signal.throwIfAborted()

  const enList = parsePatchnotesList(enRes.data)
  const ruById = new Map(parsePatchnotesList(ruRes.data).map((item) => [item.id, item]))

  let detailFetches = 0
  for (const item of enList) {
    signal.throwIfAborted()
    const externalId = `patchnote:${item.id}`
    const ruItem = ruById.get(item.id)
    let enExcerpt = item.titleshort ?? ''
    let ruExcerpt = ruItem?.titleshort ?? ''

    if (!hasItem(NEWS_SOURCE, externalId) && detailFetches < MAX_DETAIL_FETCHES_PER_RUN) {
      detailFetches += 1
      try {
        const [enDetail, ruDetail] = await Promise.all([
          readPublicWt('get_patchnote', `${item.id}/en/pc`),
          readPublicWt('get_patchnote', `${item.id}/ru/pc`).catch(() => null),
        ])
        enExcerpt = extractPatchnoteExcerpt(enDetail.data) || enExcerpt
        if (ruDetail) ruExcerpt = extractPatchnoteExcerpt(ruDetail.data) || ruExcerpt
      } catch {
        // Keep short summary if detail fetch fails transiently.
      }
    }

    const data: StoredNewsData = {
      kind: item.kind,
      version: item.version,
      publishedAt: item.date,
      thumb: item.thumb,
      en: {
        title: item.title,
        excerpt: enExcerpt,
        url: `https://warthunder.com/en/game/changelog/current/${item.id}`,
      },
      ru: {
        title: ruItem?.title ?? item.title,
        excerpt: ruExcerpt || enExcerpt,
        url: `https://warthunder.com/ru/game/changelog/current/${item.id}`,
      },
    }
    records.push({ externalId, title: item.title, data: { ...data } })
  }

  try {
    signal.throwIfAborted()
    const forumRes = await readPublicWt('forum_news', '0')
    for (const topic of parseForumNewsList(forumRes.data)) {
      const url = topic.slug
        ? `https://forum.warthunder.com/t/${topic.slug}/${topic.id}`
        : `https://forum.warthunder.com/t/${topic.id}`
      const data: StoredNewsData = {
        kind: 'forum',
        version: null,
        publishedAt: topic.createdAt,
        thumb: topic.thumb,
        en: { title: topic.title, excerpt: topic.excerpt, url },
        ru: { title: topic.title, excerpt: topic.excerpt, url },
      }
      records.push({ externalId: `forum:${topic.id}`, title: topic.title, data: { ...data } })
    }
  } catch (error) {
    if (signal.aborted) throw error
    console.warn(`[parser:wt-news] Forum news unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }

  const saved = records.length > 0 ? saveItems(NEWS_SOURCE, records) : { changed: 0, unchanged: 0 }
  return {
    summary: `news checked: ${records.length} (${saved.changed} changed, ${saved.unchanged} unchanged)`,
  }
}

export const wtNews: ParserSource = {
  name: NEWS_SOURCE,
  intervalMs: INTERVAL_MS,
  run: runNewsPoll,
}
