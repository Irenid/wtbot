import { webcrypto } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { displayedNick } from './nick-match.js'
import type { ScoreboardReadResult } from './scoreboard-read.js'

export const MAX_SCOUT_FEED_BYTES = 128 * 1024
export const SCOUT_FEED_CATALOG_PATH = './data/scout-feed-catalog.json'

const MAX_CAPTURE_MS = 180_000
const MAX_START_DELAY_MS = 60_000
const MAX_UPLOAD_DELAY_MS = 90_000
const MAX_MAP_DELAY_MS = 30_000
const CLOCK_SKEW_MS = 10_000
const MAX_LINES = 256
const MAX_LINE_LENGTH = 512
const MAX_MAP_COORDINATE = 1_000_000
const MAX_MAP_ZONES = 32
const MAX_MAP_SPAWNS = 384

export interface ScoutLocalMapEvidence {
  capturedAt: number
  generation: number
  /** World coordinates in meters. Local map objects' image Y is inverted into Z. */
  bounds: { x0: number; z0: number; x1: number; z1: number }
  grid: { zeroX: number; zeroZ: number; sizeX: number; sizeZ: number; stepX: number; stepZ: number }
  zones: { label: string | null; x: number; z: number }[]
  spawns: { kind: 'tank' | 'fighter' | 'helicopter' | 'airfield'; side: 'friendly' | 'enemy' | 'unknown'; x: number; z: number }[]
}

export interface ScoutFeed {
  version: 1
  locale: 'en' | 'ru'
  imageSha256: string
  capturedAt: number
  startedAt: number
  endedAt: number
  lines: string[]
  map?: ScoutLocalMapEvidence
  setupDecisionId?: string
}

export type ScoutFeedCatalog = Record<ScoutFeed['locale'], Record<string, readonly string[]>>

function coordinate(value: unknown): value is number {
  return typeof value === 'number' && Math.abs(value) <= MAX_MAP_COORDINATE
}

function distance(value: unknown): value is number {
  return typeof value === 'number' && value > 0 && value <= 2 * MAX_MAP_COORDINATE
}

function pointOnMap(point: { x: number; z: number }, bounds: ScoutLocalMapEvidence['bounds']): boolean {
  return coordinate(point.x) && coordinate(point.z)
    && point.x >= bounds.x0 && point.x <= bounds.x1 && point.z >= bounds.z0 && point.z <= bounds.z1
}

function parseLocalMap(value: unknown, imageAt: number, startedAt: number, endedAt: number): ScoutLocalMapEvidence | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { capturedAt, generation, bounds, grid, zones, spawns } = value as Partial<ScoutLocalMapEvidence>
  if (typeof capturedAt !== 'number' || !Number.isSafeInteger(capturedAt)
    || capturedAt < startedAt || capturedAt > endedAt || capturedAt - imageAt > MAX_MAP_DELAY_MS
    || typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0
    || !bounds || !coordinate(bounds.x0) || !coordinate(bounds.z0) || !coordinate(bounds.x1) || !coordinate(bounds.z1)
    || bounds.x0 >= bounds.x1 || bounds.z0 >= bounds.z1
    || !grid || !coordinate(grid.zeroX) || !coordinate(grid.zeroZ)
    || !distance(grid.sizeX) || !distance(grid.sizeZ) || !distance(grid.stepX) || !distance(grid.stepZ)
    || !Array.isArray(zones) || zones.length > MAX_MAP_ZONES
    || !zones.every(zone => zone && pointOnMap(zone, bounds) && (zone.label === null
      || (typeof zone.label === 'string' && /^[A-Z0-9]$/u.test(zone.label))))
    || !Array.isArray(spawns) || spawns.length > MAX_MAP_SPAWNS
    || !spawns.every(spawn => spawn && pointOnMap(spawn, bounds)
      && (spawn.kind === 'tank' || spawn.kind === 'fighter' || spawn.kind === 'helicopter' || spawn.kind === 'airfield')
      && (spawn.side === 'friendly' || spawn.side === 'enemy' || spawn.side === 'unknown'))) return undefined
  return {
    capturedAt,
    generation,
    bounds: { x0: bounds.x0, z0: bounds.z0, x1: bounds.x1, z1: bounds.z1 },
    grid: { zeroX: grid.zeroX, zeroZ: grid.zeroZ, sizeX: grid.sizeX, sizeZ: grid.sizeZ, stepX: grid.stepX, stepZ: grid.stepZ },
    zones: zones.map(({ label, x, z }) => ({ label, x, z })),
    spawns: spawns.map(({ kind, side, x, z }) => ({ kind, side, x, z })),
  }
}

/** Bind a bounded capture to the screenshot and its Discord post. */
export function parseScoutFeed(text: string, postedAt: number): ScoutFeed | null {
  if (!Number.isSafeInteger(postedAt) || Buffer.byteLength(text) > MAX_SCOUT_FEED_BYTES) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const feed = parsed as Partial<ScoutFeed>
  const { capturedAt, startedAt, endedAt } = feed
  if (feed.version !== 1 || (feed.locale !== 'en' && feed.locale !== 'ru')
    || typeof feed.imageSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(feed.imageSha256)
    || typeof capturedAt !== 'number' || typeof startedAt !== 'number' || typeof endedAt !== 'number'
    || ![capturedAt, startedAt, endedAt].every(Number.isSafeInteger)
    || capturedAt > startedAt || startedAt - capturedAt > MAX_START_DELAY_MS
    || endedAt < startedAt || endedAt - startedAt > MAX_CAPTURE_MS
    || postedAt < endedAt - CLOCK_SKEW_MS || postedAt - endedAt > MAX_UPLOAD_DELAY_MS
    || !Array.isArray(feed.lines) || feed.lines.length > MAX_LINES
    || !feed.lines.every(line => typeof line === 'string' && line.length > 0
      && line.length <= MAX_LINE_LENGTH && !/[\r\n]/u.test(line))) return null
  const map = parseLocalMap(feed.map, capturedAt, startedAt, endedAt)
  const decisionId = feed.setupDecisionId
  return {
    version: 1, locale: feed.locale, imageSha256: feed.imageSha256,
    capturedAt, startedAt, endedAt, lines: feed.lines, ...(map ? { map } : {}),
    ...(typeof decisionId === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(decisionId) ? { setupDecisionId: decisionId } : {}),
  }
}

export async function scoutImageHash(image: Uint8Array): Promise<string> {
  const hash = await webcrypto.subtle.digest('SHA-256', Uint8Array.from(image))
  return Buffer.from(hash).toString('hex')
}

export const normalizedFeedLabel = (value: string): string => value.normalize('NFKC').trim()
const nickKey = (value: string): string => normalizedFeedLabel(displayedNick(value))
const tagKey = (value: string): string => normalizedFeedLabel(value).replace(/[^\p{L}\p{N}]/gu, '').toLowerCase()

const ACTIONS = {
  en: /\s(?:destroyed|shot down|set afire|severely damaged|critically damaged)\s/u,
  ru: /\s(?:уничтожил|сбил|подж[её]г|нан[её]с критическое повреждение|нан[её]с фатальное повреждение)\s/u,
}

interface Endpoint { nick: string; tag: string; vehicle: string }

/** Split the last balanced vehicle label and the first balanced squadron tag. */
function endpoint(input: string): Endpoint | null {
  const value = input.trim()
  if (!value.endsWith(')')) return null
  let depth = 1
  let start = value.length - 2
  for (; start >= 0; start--) {
    if (value[start] === ')') depth++
    if (value[start] === '(' && --depth === 0) break
  }
  if (start < 1 || value[start - 1] !== ' ') return null
  const vehicle = normalizedFeedLabel(value.slice(start + 1, -1))
  let nick = value.slice(0, start).trim()
  let tag = ''
  if (nick.startsWith('[')) {
    let end = 1
    depth = 1
    for (; end < nick.length; end++) {
      if (nick[end] === '[') depth++
      if (nick[end] === ']' && --depth === 0) break
    }
    if (depth !== 0) return null
    tag = tagKey(nick.slice(1, end))
    nick = nick.slice(end + 1).trim()
  }
  return nick && vehicle ? { nick: nickKey(nick), tag, vehicle } : null
}

export async function readScoutFeedCatalog(): Promise<ScoutFeedCatalog | null> {
  try {
    const data: unknown = JSON.parse(await readFile(SCOUT_FEED_CATALOG_PATH, 'utf8'))
    if (!data || typeof data !== 'object') return null
    const catalog = data as Partial<ScoutFeedCatalog>
    return catalog.en && catalog.ru ? catalog as ScoutFeedCatalog : null
  } catch {
    return null
  }
}

/** Both visible actors must join to opposite sides of the photographed roster. */
export function feedVehicleSightings(
  feed: ScoutFeed,
  roster: Pick<ScoreboardReadResult, 'allies' | 'enemies'>,
  catalog: ScoutFeedCatalog,
): Record<'allies' | 'enemies', Map<string, string>> {
  const labels = catalog[feed.locale]
  type Seat = { userId: string; side: 'allies' | 'enemies'; tag: string }
  const byNick = new Map<string, Seat[]>()
  for (const side of ['allies', 'enemies'] as const) {
    for (const member of roster[side]) {
      const nick = nickKey(member.nick)
      const seats = byNick.get(nick) ?? []
      seats.push({ userId: member.userId, side, tag: member.tagSeen ? tagKey(member.clanTag) : '' })
      byNick.set(nick, seats)
    }
  }
  const seatFor = (end: Endpoint): Seat | undefined => {
    const matches = byNick.get(end.nick)?.filter(seat => !seat.tag || !end.tag || seat.tag === end.tag)
    return matches?.length === 1 ? matches[0] : undefined
  }
  const sightings = { allies: new Map<string, string>(), enemies: new Map<string, string>() }
  for (const line of feed.lines) {
    const parts = line.split(ACTIONS[feed.locale])
    if (parts.length !== 2) continue
    const actor = endpoint(parts[0]!)
    const receiver = parts[1]!.trim()
    if (!actor || !receiver.startsWith('[') || !receiver.endsWith(']')) continue
    const target = endpoint(receiver.slice(1, -1))
    if (!target) continue
    const from = seatFor(actor)
    const to = seatFor(target)
    if (!from || !to || from.side === to.side || from.userId === to.userId) continue
    for (const [seat, seen] of [[from, actor], [to, target]] as const) {
      const options = Object.hasOwn(labels, seen.vehicle) ? labels[seen.vehicle] : undefined
      if (Array.isArray(options) && options.length === 1 && typeof options[0] === 'string' && !sightings[seat.side].has(seat.userId)) {
        sightings[seat.side].set(seat.userId, options[0])
      }
    }
  }
  return sightings
}

export function feedSightings(feed: ScoutFeed, roster: Pick<ScoreboardReadResult, 'allies' | 'enemies'>, catalog: ScoutFeedCatalog): Map<string, string> {
  return feedVehicleSightings(feed, roster, catalog).enemies
}
