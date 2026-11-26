import { periodBounds, type ScoutStage } from './model.js'

const PREVIOUS_CAP_HISTORY_SEC = 180 * 86_400
const PREVIOUS_CAP_STAGE_LIMIT = 2
const PRIOR_STAGE_BR_TOLERANCE = 0.35

/** The latest earlier occurrences of the same BR, within the history horizon. */
export function previousCapPeriods(
  stages: readonly ScoutStage[],
  stage: ScoutStage,
  toTs: number,
): { from: number; to: number }[] {
  const horizon = Math.max(0, toTs - PREVIOUS_CAP_HISTORY_SEC)
  const currentStart = periodBounds(stage).from
  return stages
    .filter((candidate) => candidate.maxBr === stage.maxBr)
    .map(periodBounds)
    .filter(({ from, to }) => to <= currentStart && to > horizon && from < toTs)
    .sort((a, b) => b.from - a.from)
    .slice(0, PREVIOUS_CAP_STAGE_LIMIT)
    .map(({ from, to }) => ({ from: Math.max(from, horizon), to: Math.min(to, toTs) }))
}

/**
 * Latest completed stages within +/- 0.35 BR of `stage`, used to seed global
 * `capSpawns` during the first hours of a fresh BR cap (`stage_0_3h`).
 */
export function priorStagePeriods(
  stages: readonly ScoutStage[],
  stage: ScoutStage,
  toTs: number,
): { from: number; to: number; exact: boolean }[] {
  const horizon = Math.max(0, toTs - PREVIOUS_CAP_HISTORY_SEC)
  const currentStart = periodBounds(stage).from
  return stages
    .filter((candidate) => Math.abs(candidate.maxBr - stage.maxBr) <= PRIOR_STAGE_BR_TOLERANCE)
    .map((candidate) => ({ ...periodBounds(candidate), exact: Math.abs(candidate.maxBr - stage.maxBr) < 0.01 }))
    .filter(({ from, to }) => to <= currentStart && to > horizon && from < toTs)
    .sort((a, b) => b.from - a.from)
    .slice(0, PREVIOUS_CAP_STAGE_LIMIT)
    .map(({ from, to, exact }) => ({ from: Math.max(from, horizon), to: Math.min(to, toTs), exact }))
}
