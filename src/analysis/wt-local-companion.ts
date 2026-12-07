import { setTimeout as sleep } from 'node:timers/promises'
import {
  assertLoopbackOrigin,
  LOCAL_WT_DEFAULT_ORIGIN,
  pollLocalClient8111,
  type LocalClientPollCursors,
} from '../platoons/local-client-8111.js'

/**
 * Captain-side War Thunder local web-map companion (`127.0.0.1:8111`).
 *
 * Polls `/map_info.json`, `/map_obj.json`, `/mission.json`, `/hudmsg`, and
 * `/dm_log` on the captain's PC and optionally pushes active match updates to
 * wtbot's private `/api/squadron-setup/telemetry` endpoint.
 *
 * Usage:
 *   npm run wt:companion -- --once
 *   npm run wt:companion -- --clan WLILY --push http://127.0.0.1:3000/api/squadron-setup/telemetry
 *
 * Env:
 *   WTBOT_API_TOKEN  Optional Bearer token when pushing to a non-loopback wtbot server.
 */

interface CompanionCliOptions {
  origin: string
  intervalMs: number
  once: boolean
  clan: string | null
  pushUrl: string | null
}

function parseCliArgs(args: readonly string[]): CompanionCliOptions {
  let origin = LOCAL_WT_DEFAULT_ORIGIN
  let intervalMs = 2_000
  let once = false
  let clan: string | null = null
  let pushUrl: string | null = null

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--help' || arg === '-h') {
      console.log([
        'npm run wt:companion -- [options]',
        '  --origin <url>      Local WT client origin (default: http://127.0.0.1:8111)',
        '  --interval <ms>     Poll interval in ms (500..30000, default: 2000)',
        '  --once              Poll once, print JSON snapshot, and exit',
        '  --clan <tag>        Squadron tag for telemetry push (required with --push)',
        '  --push <url>        wtbot /api/squadron-setup/telemetry URL (uses WTBOT_API_TOKEN)',
      ].join('\n'))
      process.exit(0)
    }
    if (arg === '--once') {
      once = true
      continue
    }
    if (arg === '--origin' && args[i + 1]) {
      origin = args[++i]!
      continue
    }
    if (arg === '--interval' && args[i + 1]) {
      const parsed = Number(args[++i])
      if (!Number.isFinite(parsed) || parsed < 500 || parsed > 30_000) {
        throw new Error('--interval must be between 500 and 30000 ms')
      }
      intervalMs = Math.floor(parsed)
      continue
    }
    if (arg === '--clan' && args[i + 1]) {
      clan = args[++i]!.trim()
      continue
    }
    if (arg === '--push' && args[i + 1]) {
      pushUrl = args[++i]!.trim()
      continue
    }
    throw new Error(`Unknown argument: ${arg}`)
  }

  origin = assertLoopbackOrigin(origin)
  if (pushUrl !== null) {
    const parsedPush = new URL(pushUrl)
    if (parsedPush.protocol !== 'http:' && parsedPush.protocol !== 'https:') {
      throw new Error('--push must be an http:// or https:// URL')
    }
    if (!clan) throw new Error('--clan <tag> is required when using --push')
  }

  return { origin, intervalMs, once, clan, pushUrl }
}

async function pushTelemetry(
  url: string,
  token: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<void> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token) headers['authorization'] = `Bearer ${token}`
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(`Push failed (HTTP ${response.status}): ${body.slice(0, 160)}`)
  }
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2))
  const token = process.env['WTBOT_API_TOKEN']?.trim() ?? ''
  const controller = new AbortController()
  process.on('SIGINT', () => controller.abort())
  process.on('SIGTERM', () => controller.abort())

  let cursors: LocalClientPollCursors = { lastEvt: 0, lastDmg: 0, lastDmId: 0 }
  let lastBattleState: boolean | null = null
  let lastGeneration: number | null = null

  while (!controller.signal.aborted) {
    try {
      const { snapshot, nextCursors } = await pollLocalClient8111({
        origin: opts.origin,
        cursors,
        signal: controller.signal,
      })
      cursors = nextCursors

      if (opts.once) {
        console.log(JSON.stringify(snapshot, null, 2))
        return
      }

      const stateChanged = snapshot.inBattle !== lastBattleState
        || snapshot.mapGeneration !== lastGeneration
        || snapshot.observedVehicles.length > 0
      if (stateChanged) {
        lastBattleState = snapshot.inBattle
        lastGeneration = snapshot.mapGeneration
        const summary = snapshot.inBattle
          ? `in battle (gen=${snapshot.mapGeneration}, zones=${snapshot.localMap?.zones.length ?? 0}, spawns=${snapshot.localMap?.spawns.length ?? 0}, vehicles=${snapshot.observedVehicles.length})`
          : 'idle (hangar)'
        console.log(`[wt-companion] ${summary}`)
        if (opts.pushUrl && opts.clan) {
          await pushTelemetry(opts.pushUrl, token, {
            clan: opts.clan,
            inBattle: snapshot.inBattle,
            mapGeneration: snapshot.mapGeneration,
            objectives: snapshot.mission?.objectives.map((o) => o.text) ?? [],
            observedAt: snapshot.capturedAt,
          }, controller.signal)
        }
      }
    } catch (error) {
      if (controller.signal.aborted) break
      if (opts.once) {
        console.error(`[wt-companion] Local client unreachable at ${opts.origin}: ${error instanceof Error ? error.message : String(error)}`)
        process.exit(1)
      }
      if (lastBattleState !== false) {
        lastBattleState = false
        console.warn(`[wt-companion] Waiting for War Thunder client at ${opts.origin}...`)
      }
    }
    await sleep(opts.intervalMs, undefined, { signal: controller.signal }).catch(() => undefined)
  }
}

await main()
