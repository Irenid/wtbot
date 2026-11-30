import { config } from '../config.js'
import type { RuntimeStats } from '../web/types.js'
import { getIngestTelemetrySnapshot } from './ingest.js'

export function getIngestRuntime(): RuntimeStats['ingest'] {
  const ingest = getIngestTelemetrySnapshot()
  const {
    admission, backlog, replay, sqlite,
    replayProcessByteBudget: budget,
    replayFetchAdmission: fetchAdmission,
  } = ingest
  const stages = Object.fromEntries(
    Object.entries(ingest.stages).map(([name, stage]) => [name, {
      queued: stage.currentQueued,
      active: stage.currentActive,
      queuedBytes: stage.currentQueuedBytes,
      activeBytes: stage.currentActiveBytes,
      completed: stage.completed,
      cancelled: stage.cancelled,
      waitP95Ms: stage.waitMs.p95Ms,
      activeP95Ms: stage.activeMs.p95Ms,
    }]),
  )

  return {
    enabled: config.battleBackgroundEnabled,
    battlesPerMinute: ingest.battlesPerMinute,
    backlog: {
      pending: backlog.pendingCount,
      selected: backlog.selectedCount,
      limit: backlog.selectionLimit,
      saturated: backlog.saturated,
      oldestAgeMs: backlog.oldestAgeMs ?? backlog.oldestAgeLowerBoundMs,
    },
    outcomes: ingest.outcomes,
    stages,
    replay: {
      completed: replay.completed,
      succeeded: replay.succeeded,
      failed: replay.failed,
      aborted: replay.aborted,
      bytes: replay.bytes,
      cacheHits: replay.cacheHits,
      networkParts: replay.networkParts,
      retries: replay.retries,
      httpErrors: replay.httpErrors,
      rateLimited429: replay.status.rateLimited429,
      server5xx: replay.status.server5xx,
      downloadP95Ms: replay.downloadMs.p95Ms,
    },
    sqlite: {
      commits: sqlite.commits,
      checkpoints: sqlite.checkpoints,
      queueP95Ms: sqlite.queueMs.p95Ms,
      transactionP95Ms: sqlite.transactionMs.p95Ms,
      checkpointP95Ms: sqlite.checkpointMs.p95Ms,
    },
    admission: admission === null
      ? null
      : {
          enabled: admission.enabled,
          currentConcurrency: admission.currentConcurrency,
          maxConcurrency: admission.maxConcurrency,
          reason: admission.reason,
          increases: admission.increases,
          decreases: admission.decreases,
        },
    processBudget: {
      limitBytes: budget.limitBytes,
      usedBytes: budget.usedBytes,
      availableBytes: budget.availableBytes,
      queuedCount: budget.queuedCount,
      queuedBytes: budget.queuedBytes,
      highWaterUsedBytes: budget.highWaterUsedBytes,
      timedOut: budget.timedOut,
      waitMsMax: budget.waitMs.max,
    },
    fetchAdmission: {
      enabled: fetchAdmission.enabled,
      currentIntervalMs: fetchAdmission.currentIntervalMs,
      rateLimitEvents: fetchAdmission.rateLimitEvents,
      increases: fetchAdmission.increases,
      decreases: fetchAdmission.decreases,
    },
  }
}
