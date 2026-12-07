import {
  getBotState,
  getLatestGameVersion,
  hasItem,
  saveItems,
  setBotState,
} from '../../db/index.js'
import type { ParserSource } from '../types.js'
import { isCharServiceReady, readCharService } from './wt-char-service.js'
import { CONFIG_LATEST_DIFF_KEY } from './wt-game-version.js'
import { NEWS_SOURCE, type StoredNewsData } from './wt-news.js'
import { readPublicWt } from './wt-public-read.js'

export const STATUS_SOURCE = 'wt-status'
export const STATUS_STATE_KEY = 'wt-status:latest'
const WW_ANNOUNCED_KEY = 'wt-status:ww-announced'
export const STORE_STATE_KEY = 'wt-store:latest'
const INTERVAL_MS = 10 * 60_000
const SAMPLE_WINDOW_SEC = 24 * 3_600
const MAX_SAMPLES = 180

export interface OnlineSample {
  at: number
  players: number
}

export interface WorldWarStatusSnapshot {
  active: boolean
  seasonName: string | null
  operationCount: number
  activeOperations: string[]
  checkedAt: number
}

export interface StoredGameStatus {
  updatedAt: number
  steamOnline: number | null
  steamPeak24h: number | null
  samples: OnlineSample[]
  worldWar: WorldWarStatusSnapshot | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanText(value: unknown, maxLen = 120): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen)
}

export function parseSteamOnlineCount(data: unknown): number | null {
  if (!isRecord(data) || !isRecord(data['response'])) return null
  const count = data['response']['player_count']
  if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) return count
  return null
}

export function parseWorldWarStatus(data: unknown, nowSec: number): WorldWarStatusSnapshot {
  const operations: string[] = []
  let seasonName: string | null = null
  let activeFlag = false

  const collectOperations = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        if (typeof item === 'string' && item.trim() !== '') {
          operations.push(cleanText(item, 96))
        } else if (isRecord(item)) {
          const isOpActive = item['isActive'] === true
            || item['active'] === true
            || item['state'] === 'running'
            || item['status'] === 'active'
            || (item['isActive'] === undefined && item['active'] === undefined && (item['name'] !== undefined || item['id'] !== undefined))
          if (!isOpActive) continue
          const label = cleanText(item['name'] ?? item['map'] ?? item['title'] ?? item['id'], 96)
          if (label) operations.push(label)
        }
      }
      return
    }
    if (isRecord(node)) {
      for (const [key, val] of Object.entries(node)) {
        if (isRecord(val)) {
          const isOpActive = val['isActive'] === true
            || val['active'] === true
            || val['hasActiveOperations'] === true
            || (typeof val['operationsCount'] === 'number' && val['operationsCount'] > 0)
            || (typeof val['count'] === 'number' && val['count'] > 0)
          if (isOpActive) operations.push(cleanText(val['name'] ?? key, 96))
        } else if (typeof val === 'number' && val > 0 && /count|active|oper/i.test(key)) {
          activeFlag = true
        }
      }
    }
  }

  if (isRecord(data)) {
    const root = isRecord(data['response']) ? data['response'] : data
    if (root['active'] === true || root['isActive'] === true || root['seasonActive'] === true) {
      activeFlag = true
    }
    seasonName = cleanText(root['seasonName'] ?? root['season'] ?? root['name'], 120) || null
    if (root['operations'] !== undefined) collectOperations(root['operations'])
    if (root['maps'] !== undefined) collectOperations(root['maps'])
    if (root['activeMaps'] !== undefined) collectOperations(root['activeMaps'])
  }

  const uniqueOps = [...new Set(operations.filter(Boolean))].slice(0, 20)
  return {
    active: activeFlag || uniqueOps.length > 0,
    seasonName,
    operationCount: uniqueOps.length,
    activeOperations: uniqueOps,
    checkedAt: nowSec,
  }
}

export function readStoredGameStatus(): StoredGameStatus | null {
  const raw = getBotState(STATUS_STATE_KEY)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<StoredGameStatus>
    if (typeof parsed.updatedAt !== 'number') return null
    return {
      updatedAt: parsed.updatedAt,
      steamOnline: typeof parsed.steamOnline === 'number' ? parsed.steamOnline : null,
      steamPeak24h: typeof parsed.steamPeak24h === 'number' ? parsed.steamPeak24h : null,
      samples: Array.isArray(parsed.samples) ? parsed.samples : [],
      worldWar: parsed.worldWar ?? null,
    }
  } catch {
    return null
  }
}

function maybePublishWorldWarAlert(worldWar: WorldWarStatusSnapshot, previousActive: boolean | null, nowSec: number): boolean {
  if (!worldWar.active) return false
  const seasonKey = worldWar.seasonName ?? (worldWar.activeOperations.join(',') || 'active')
  const announcedKey = getBotState(WW_ANNOUNCED_KEY)
  if (announcedKey === seasonKey) return false
  // Only alert on transition into active or a brand-new season/operation identifier.
  if (previousActive === true && announcedKey !== null) return false

  const externalId = `worldwar:${seasonKey.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 64)}:${Math.floor(nowSec / 86_400)}`
  if (!hasItem(NEWS_SOURCE, externalId)) {
    const opsLine = worldWar.activeOperations.length > 0
      ? worldWar.activeOperations.join(', ')
      : ''
    const titleEn = worldWar.seasonName
      ? `World War Mode is live: ${worldWar.seasonName}`
      : 'World War Mode is live'
    const titleRu = worldWar.seasonName
      ? `Запущен режим «Мировая война»: ${worldWar.seasonName}`
      : 'Запущен режим «Мировая война»'
    const data: StoredNewsData = {
      kind: 'worldwar',
      version: null,
      publishedAt: nowSec,
      thumb: null,
      en: {
        title: titleEn,
        excerpt: opsLine ? `Active operations: ${opsLine}` : 'World War operations are currently open in War Thunder.',
        url: 'https://warthunder.com/en/news/',
      },
      ru: {
        title: titleRu,
        excerpt: opsLine ? `Активные операции: ${opsLine}` : 'Операции режима «Мировая война» открыты в War Thunder.',
        url: 'https://warthunder.com/ru/news/',
      },
    }
    saveItems(NEWS_SOURCE, [{ externalId, title: titleEn, data: { ...data } }])
  }
  setBotState(WW_ANNOUNCED_KEY, seasonKey)
  return true
}

export async function runStatusPoll(signal: AbortSignal): Promise<{ summary: string }> {
  const nowSec = Math.floor(Date.now() / 1_000)
  const previous = readStoredGameStatus()

  let steamOnline: number | null = previous?.steamOnline ?? null
  let samples: OnlineSample[] = (previous?.samples ?? [])
    .filter((sample) => nowSec - sample.at <= SAMPLE_WINDOW_SEC)

  const steamRes = await readPublicWt('GetNumberOfCurrentPlayers')
  const count = parseSteamOnlineCount(steamRes.data)
  if (count !== null) {
    steamOnline = count
    samples = [...samples, { at: nowSec, players: count }].slice(-MAX_SAMPLES)
  }

  let worldWar: WorldWarStatusSnapshot | null = previous?.worldWar ?? null
  let wwAlerted = false
  if (isCharServiceReady()) {
    signal.throwIfAborted()
    try {
      const wwRes = await readCharService('cln_ww_global_status_short')
      worldWar = parseWorldWarStatus(wwRes.data, nowSec)
      wwAlerted = maybePublishWorldWarAlert(worldWar, previous?.worldWar?.active ?? null, nowSec)
    } catch (error) {
      if (signal.aborted) throw error
      console.warn(`[parser:wt-status] World War check unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const steamPeak24h = samples.length > 0
    ? Math.max(...samples.map((sample) => sample.players))
    : steamOnline

  const snapshot: StoredGameStatus = {
    updatedAt: nowSec,
    steamOnline,
    steamPeak24h,
    samples,
    worldWar,
  }
  setBotState(STATUS_STATE_KEY, JSON.stringify(snapshot))

  const onlineText = steamOnline !== null ? `Steam online: ${steamOnline.toLocaleString('en-US')}` : 'Steam online: n/a'
  const wwText = worldWar
    ? ` · WW: ${worldWar.active ? `active (${worldWar.operationCount} ops)` : 'inactive'}${wwAlerted ? ' [alert]' : ''}`
    : ''
  return { summary: `${onlineText}${wwText}` }
}

/** Public game status view combining version history, Steam online, World War, and store discounts. */
export function getLatestGameStatusSnapshot(): {
  versions: {
    production: { version: string; observedAt: number; configVersion: number | null } | null
    dev: { version: string; observedAt: number } | null
  }
  online: {
    steam: number | null
    steamPeak24h: number | null
    updatedAt: number | null
  }
  worldWar: WorldWarStatusSnapshot | null
  storeDiscounts: unknown
  configDiff: unknown
} {
  const prod = getLatestGameVersion('production')
  const dev = getLatestGameVersion('dev')
  const status = readStoredGameStatus()
  const parseJson = (key: string): unknown => {
    const raw = getBotState(key)
    if (!raw) return null
    try {
      return JSON.parse(raw) as unknown
    } catch {
      return null
    }
  }
  return {
    versions: {
      production: prod
        ? { version: prod.version, observedAt: prod.lastSeenAt, configVersion: prod.configVersion }
        : null,
      dev: dev
        ? { version: dev.version, observedAt: dev.lastSeenAt }
        : null,
    },
    online: {
      steam: status?.steamOnline ?? null,
      steamPeak24h: status?.steamPeak24h ?? null,
      updatedAt: status?.updatedAt ?? null,
    },
    worldWar: status?.worldWar ?? null,
    storeDiscounts: parseJson(STORE_STATE_KEY),
    configDiff: parseJson(CONFIG_LATEST_DIFF_KEY),
  }
}

export const wtStatus: ParserSource = {
  name: STATUS_SOURCE,
  intervalMs: INTERVAL_MS,
  run: (signal) => runStatusPoll(signal),
}
