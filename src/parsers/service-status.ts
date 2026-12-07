import type { RuntimeStats } from '../web/types.js'
import { wtBrowserMetrics } from './sources/wt-browser.js'
import { charServiceStatus } from './sources/wt-char-service.js'
import { wtSessionStatus, wtTransportMode, wtTransportRoutes } from './sources/wt-request.js'

export function getWtTransportStatus() {
  return {
    mode: wtTransportMode(),
    routes: wtTransportRoutes(),
    session: wtSessionStatus(),
    charService: charServiceStatus(),
    ...wtBrowserMetrics(),
  }
}

export interface ParserServiceStatus {
  instance: string
  commits: { sequence: number; sessionId: string }[]
  ingest: RuntimeStats['ingest']
  wtTransport: ReturnType<typeof getWtTransportStatus>
}
