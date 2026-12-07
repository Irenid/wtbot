import { startFollowedRosters, stopFollowedRosters } from '../bot/followed-rosters.js'
import { config } from '../config.js'
import { startDbMaintenance, stopDbMaintenance } from '../db/maintenance.js'
import { startIngestWorker, stopIngestWorker } from '../wrpl/ingest.js'
import { startPsrPageReader, stopPsrPageReader } from '../wrpl/psr-page-reader.js'
import { startParsers, stopParsers } from './index.js'
import { stopSquadronLeaderboardRefresh } from './sources/wt-clans.js'
import { recoverCharSessionThroughBrowser } from './sources/wt-browser.js'
import {
  setCharSessionRecovery,
  startCharSessionRefresh,
  stopCharSessionRefresh,
} from './sources/wt-char-service.js'
import { startWtCookieRefresh, stopWtCookieRefresh } from './sources/wt-request.js'

export function startParserBackground(): void {
  startWtCookieRefresh()
  setCharSessionRecovery(recoverCharSessionThroughBrowser)
  startCharSessionRefresh()
  startParsers()
  startFollowedRosters()
  if (config.battleBackgroundEnabled) {
    startIngestWorker(
      config.workerResources.ingestConcurrency,
      config.dbPath,
      config.ingestAdaptiveAdmissionEnabled,
    )
    startPsrPageReader()
  } else {
    console.log('[ingest] Background replay download and parsing are disabled')
  }
  startDbMaintenance()
}

export async function stopParserBackground(): Promise<void> {
  stopWtCookieRefresh()
  setCharSessionRecovery(null)
  const results = await Promise.allSettled([
    stopCharSessionRefresh(),
    stopParsers(),
    stopIngestWorker(),
    stopDbMaintenance(),
    stopSquadronLeaderboardRefresh(),
    stopPsrPageReader(),
    stopFollowedRosters(),
  ])
  for (const result of results) {
    if (result.status === 'rejected') console.warn('[parsers] Background shutdown failed:', result.reason)
  }
}
