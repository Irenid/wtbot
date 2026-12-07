import {
  getLatestGameVersion,
  recordGameVersion,
  setBotState,
  type GameVersionChannel,
} from '../../db/index.js'
import {
  buildVehicleDictFromCharConfig,
  crossCheckClanDuelConfig,
  diffVehicleConfigs,
  summarizeShopAndMissions,
  unwrapCharConfigBin,
} from '../../wrpl/char-config-sync.js'
import { applyCharConfigVehicleUpdate, loadCachedVehicleDict } from '../../wrpl/vehicles.js'
import type { ParserSource } from '../types.js'
import { isCharServiceReady, readCharService } from './wt-char-service.js'
import { readPublicWt } from './wt-public-read.js'

const INTERVAL_MS = 10 * 60_000
export const CONFIG_LATEST_DIFF_KEY = 'wt-config:latest-diff'

function parseVersionData(data: unknown): string {
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const version = (data as { version?: unknown }).version
    if (typeof version === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(version.trim())) {
      return version.trim()
    }
  }
  throw new Error('Unexpected get_game_version response payload')
}

async function syncCharConfigsForVersion(version: string, observedAt: number): Promise<{
  configVersion: number | null
  diffSummary: string
  diffJson: string
}> {
  const [wpcostRes, unittagsRes, gameSettingsRes, shopRes, mislistRes] = await Promise.all([
    readCharService('cmn_get_config_bin', 'wpcost'),
    readCharService('cmn_get_config_bin', 'unittags'),
    readCharService('cmn_get_config_bin', 'game_settings'),
    readCharService('cmn_get_config_bin', 'shop'),
    readCharService('cmn_get_config_bin', 'mislist'),
  ])

  const wpcost = unwrapCharConfigBin(wpcostRes.data)
  const unittags = unwrapCharConfigBin(unittagsRes.data)
  const gameSettings = unwrapCharConfigBin(gameSettingsRes.data)
  const shop = unwrapCharConfigBin(shopRes.data)
  const mislist = unwrapCharConfigBin(mislistRes.data)

  const previous = await loadCachedVehicleDict()
  const next = buildVehicleDictFromCharConfig(wpcost.body, unittags.body, previous)
  const diff = diffVehicleConfigs(previous, next)
  const clanDuel = crossCheckClanDuelConfig(gameSettings.body)
  const extra = summarizeShopAndMissions(shop.body, mislist.body)

  await applyCharConfigVehicleUpdate(next, version, {
    configVersion: wpcost.configVersion,
    observedAt,
  })

  const payload = {
    version,
    observedAt,
    configVersion: wpcost.configVersion,
    addedCount: diff.added.length,
    removedCount: diff.removed.length,
    brChangeCount: diff.brChanges.length,
    added: diff.added.slice(0, 50),
    brChanges: diff.brChanges.slice(0, 100),
    clanDuel,
    ...extra,
  }
  const diffJson = JSON.stringify(payload)
  setBotState(CONFIG_LATEST_DIFF_KEY, diffJson)

  const parts: string[] = []
  if (diff.added.length > 0) parts.push(`+${diff.added.length} vehicles`)
  if (diff.brChanges.length > 0) parts.push(`${diff.brChanges.length} BR changes`)
  if (!clanDuel.matchesExpected) parts.push(`clanDuel mismatch: ${clanDuel.discrepancies.join(', ')}`)
  return {
    configVersion: wpcost.configVersion,
    diffSummary: parts.length > 0 ? parts.join(', ') : 'configs synced (no BR diff)',
    diffJson,
  }
}

export async function runGameVersionCheck(signal: AbortSignal): Promise<{ summary: string }> {
  const nowSec = Math.floor(Date.now() / 1_000)
  const results = new Map<GameVersionChannel, { version: string; isNew: boolean; previous: string | null }>()

  for (const channel of ['production', 'dev'] as const) {
    signal.throwIfAborted()
    const response = await readPublicWt('get_game_version', channel)
    const version = parseVersionData(response.data)
    const recorded = recordGameVersion({ channel, version, observedAt: nowSec })
    results.set(channel, { version, isNew: recorded.isNew, previous: recorded.previousVersion })
  }

  const prod = results.get('production')!
  const dev = results.get('dev')!
  let configNote = ''

  const latestProd = getLatestGameVersion('production')
  const needsConfigSync = isCharServiceReady()
    && (prod.isNew || latestProd?.configVersion === null)

  if (needsConfigSync) {
    signal.throwIfAborted()
    try {
      const synced = await syncCharConfigsForVersion(prod.version, nowSec)
      recordGameVersion({
        channel: 'production',
        version: prod.version,
        observedAt: nowSec,
        configVersion: synced.configVersion,
        diffJson: synced.diffJson,
      })
      configNote = ` · ${synced.diffSummary}`
    } catch (error) {
      if (signal.aborted) throw error
      console.warn(
        `[parser:wt-game-version] CHAR config sync failed for ${prod.version}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      configNote = ' · CHAR config sync failed'
    }
  }

  const prodTag = prod.isNew && prod.previous ? `${prod.previous} → ${prod.version}` : prod.version
  const devTag = dev.isNew && dev.previous ? `${dev.previous} → ${dev.version}` : dev.version
  return {
    summary: `prod ${prodTag} · dev ${devTag}${configNote}`,
  }
}

export const wtGameVersion: ParserSource = {
  name: 'wt-game-version',
  intervalMs: INTERVAL_MS,
  run: runGameVersionCheck,
}
