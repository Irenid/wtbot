import { config } from '../config.js'
import { configureReplayFetchAdmission } from './replay-cache.js'
import { configureReplayDownloadTunnels, watchReplayDownloadTunnels } from './replay-download-tunnels.js'
import { configureReplayProcessBudget } from './replay-events.js'
import { configureReplayUrlPolicy } from './replay-url-policy.js'

export const BOT_REPLAY_BUDGET_CAP_MB = 2_048

export function configureReplayRuntime(downloadLocally: boolean): (() => void) | undefined {
  configureReplayProcessBudget({
    exactReservations: config.replayExactReservationEnabled,
    ...(downloadLocally ? {} : { maxBudgetMb: BOT_REPLAY_BUDGET_CAP_MB }),
  })
  configureReplayUrlPolicy({ allowedHosts: config.replayHosts })
  if (!downloadLocally) return undefined

  configureReplayDownloadTunnels(config.replayTunnels)
  configureReplayFetchAdmission(config.ingestAdaptiveAdmissionEnabled, config.replayRateLimitPerIp)
  return config.replayTunnelsFile ? watchReplayDownloadTunnels(config.replayTunnelsFile) : undefined
}
