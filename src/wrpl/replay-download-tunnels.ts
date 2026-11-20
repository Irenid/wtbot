import { createHash } from 'node:crypto'
import { readFileSync, unwatchFile, watchFile } from 'node:fs'
import { Agent, buildConnector } from 'undici'

const TUNNEL_CONNECT_TIMEOUT_MS = 3_000
const ROUTE_RETRY_MS = 30_000
const MAX_ROUTE_RETRY_MS = 300_000

export interface ReplayDownloadRoute {
  dispatcher?: NonNullable<RequestInit['dispatcher']>
  retryAt: number
  retryMs: number
  generation: number
  probing: boolean
  requestsStarted: number
  transportFailures: number
}

interface ReplayDownloadTunnel extends ReplayDownloadRoute {
  key: string
  origin: string
  dispatcher: NonNullable<RequestInit['dispatcher']>
}

let directRoutes = new Map<string, ReplayDownloadRoute>()
let tunnels: ReplayDownloadTunnel[] = []

function newRoute(): ReplayDownloadRoute {
  return { retryAt: 0, retryMs: 0, generation: 0, probing: false, requestsStarted: 0, transportFailures: 0 }
}

export function configureReplayDownloadTunnels(entries: readonly string[]): void {
  const configured = entries.map((entry, index) => {
    const [host, listener, extra] = entry.split('=')
    const origin = host ? URL.parse(`https://${host}`) : null
    const endpoint = listener ? URL.parse(`tcp://${listener}`) : null
    if (extra !== undefined || !origin || origin.hostname !== host?.toLowerCase() || !endpoint?.hostname
      || !endpoint.port || endpoint.port === '0' || endpoint.username || endpoint.password
      || endpoint.pathname || endpoint.search || endpoint.hash) {
      throw new Error(`WT_REPLAY_TUNNELS entry ${index + 1} must have the form CDN-host=listener-host:port`)
    }
    return { origin, endpoint }
  })
  const previous = new Map(tunnels.map((tunnel) => [tunnel.key, tunnel]))
  const next = new Map<string, ReplayDownloadTunnel>()
  for (const { origin, endpoint } of configured) {
    const key = `${origin.origin}=${endpoint.host.toLowerCase()}`
    if (next.has(key)) continue
    const existing = previous.get(key)
    if (existing) {
      next.set(key, existing)
      previous.delete(key)
      continue
    }
    const connect = buildConnector({ timeout: TUNNEL_CONNECT_TIMEOUT_MS, rejectUnauthorized: true })
    const agent = new Agent({
      connect: (options, callback) => connect({
        ...options,
        hostname: endpoint.hostname.replace(/^\[|\]$/g, ''),
        port: endpoint.port,
        servername: origin.hostname,
      }, callback),
    })
    // Node's bundled Undici can use the external agent, but its handler types track a different release.
    const dispatcher = agent as unknown as ReplayDownloadTunnel['dispatcher']
    next.set(key, { ...newRoute(), key, origin: origin.origin, dispatcher })
  }
  tunnels = [...next.values()]
  directRoutes = new Map(tunnels.map(({ origin }) => [origin, directRoutes.get(origin) ?? newRoute()]))
  for (const tunnel of previous.values()) void tunnel.dispatcher.close().catch(() => undefined)
}

export function watchReplayDownloadTunnels(path: string): () => void {
  const reload = () => {
    try {
      const entries = readFileSync(path, 'utf8').split(/\r?\n/).map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'))
      configureReplayDownloadTunnels(entries)
    } catch (error) {
      const detail = error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? error.message) : 'unknown error'
      console.warn(`[replay-tunnels] Keeping previous routes (${detail})`)
    }
  }
  watchFile(path, { interval: 1_000, persistent: false }, reload)
  reload()
  return () => unwatchFile(path, reload)
}

export function replayDownloadRouteStats(rateLimitCount: (route: ReplayDownloadRoute) => number): {
  tunnelRequestsStarted: number[]
  routeTransportFailures: number[]
  tunnelRateLimits: number[]
} {
  const directFailures = [...directRoutes.values()].reduce((sum, route) => sum + route.transportFailures, 0)
  return {
    tunnelRequestsStarted: tunnels.map((tunnel) => tunnel.requestsStarted),
    routeTransportFailures: [directFailures, ...tunnels.map((tunnel) => tunnel.transportFailures)],
    tunnelRateLimits: tunnels.map(rateLimitCount),
  }
}

export function replayDownloadRouteCount(): number {
  return 1 + tunnels.length
}

export function replayDownloadRouteCandidates(
  url: string,
  replayKey: string,
  partNumber: number,
  tried: ReadonlySet<ReplayDownloadRoute>,
  nowMs = performance.now(),
): (ReplayDownloadRoute | undefined)[] {
  if (tunnels.length === 0) return tried.size === 0 ? [undefined] : []
  const origin = new URL(url).origin
  const direct = directRoutes.get(origin)
  if (!direct) return tried.size === 0 ? [undefined] : []
  const routes = [direct, ...tunnels.filter((tunnel) => tunnel.origin === origin)]
  const probe = tried.size === 0
    ? routes.find((route) => route.retryAt > 0 && route.retryAt <= nowMs && !route.probing)
    : undefined
  const healthy = routes.filter((route) => route.retryAt === 0 && !tried.has(route))
  const hash = healthy.length > 0 ? createHash('sha256').update(replayKey).digest().readUInt32BE() : 0
  const first = healthy.length > 0 ? (hash + partNumber) % healthy.length : 0
  const candidates = [...healthy.slice(first), ...healthy.slice(0, first)]
  if (probe) candidates.unshift(probe)
  if (candidates.length > 0) return candidates
  // Keep the direct path available if every configured route is cooling down.
  return tried.size === 0 ? [direct] : []
}

export function startReplayDownloadRoute(route: ReplayDownloadRoute, nowMs = performance.now()) {
  route.requestsStarted += 1
  const probe = route.retryAt > 0 && route.retryAt <= nowMs && !route.probing
  if (probe) route.probing = true
  const generation = route.generation
  return (outcome: 'connected' | 'failed' | 'cancelled', settledAtMs = performance.now()): void => {
    if (outcome === 'failed') route.transportFailures += 1
    if (generation !== route.generation) return
    if (probe) route.probing = false
    if (outcome === 'cancelled' || (route.retryAt > 0 && !probe)) return
    if (outcome === 'connected') {
      route.retryAt = 0
      route.retryMs = 0
    } else {
      route.retryMs = Math.min(MAX_ROUTE_RETRY_MS, Math.max(ROUTE_RETRY_MS, 2 * route.retryMs))
      route.retryAt = settledAtMs + route.retryMs
    }
    // Results from traffic sent before a failed request cannot end its cooldown.
    if (outcome === 'failed' || probe) route.generation += 1
  }
}
