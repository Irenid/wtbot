import { PLATOON_SIZE } from './plan.js'

const SIDE = PLATOON_SIZE + 1
export const SETUP_ROLE_MIX_SIZE = SIDE * SIDE
export const MAX_ROLE_MIX_ADJUSTMENT = 0.25

/** Aircraft and helicopters share one role. The scout UAV operator starts in a ground vehicle. */
export function setupRoleMixKey(air: number, spaa: number): number {
  return air * SIDE + spaa
}

/** Both complete observed teams enter the same logistic comparison. */
export interface RoleMixObservation {
  first: number
  second: number
  firstClan: number
  secondClan: number
  start: number
  won: number
  baselineLogit: number
  /** Log odds from the replay Elo before the observed battle. */
  opposition: number
  weight: number
}

const MIN_MATCHES = 50
const MIN_CLANS = 10
const MIN_DAYS = 3
const PRIOR_INFORMATION = 24
const DAY = 86_400
const sigmoid = (logit: number) => 1 / (1 + Math.exp(-logit))

/** Estimate the incremental value of each mix after accounting for the seat scores and pre-battle Elo. */
export function fitSetupRoleMix(rows: readonly RoleMixObservation[], slope: number): number[] {
  const values = Array<number>(SETUP_ROLE_MIX_SIZE).fill(0)
  const coverage = Array.from({ length: values.length }, () => ({ matches: 0, clans: new Set<number>(), days: new Set<number>() }))
  for (const row of rows) {
    if (row.first === row.second) continue
    for (const [mix, clan] of [[row.first, row.firstClan], [row.second, row.secondClan]] as const) {
      const sample = coverage[mix]!
      sample.matches++
      sample.clans.add(clan)
      sample.days.add(Math.floor(row.start / DAY))
    }
  }
  const supported = coverage.map(({ matches, clans, days }) => matches >= MIN_MATCHES && clans.size >= MIN_CLANS && days.size >= MIN_DAYS)
  if (!supported.some(Boolean)) return values

  // Damped Newton steps with a ridge prior shrink sparse effects toward zero. The extra Elo coefficient is a
  // nuisance control during the fit. Serving a suggested mix never needs to guess an upcoming opponent.
  let elo = 0
  for (let iteration = 0; iteration < 18; iteration++) {
    const gradient = new Float64Array(values.length)
    const information = new Float64Array(values.length)
    let eloGradient = -PRIOR_INFORMATION * elo
    let eloInformation = PRIOR_INFORMATION
    for (const row of rows) {
      const probability = sigmoid(row.baselineLogit + slope * (values[row.first]! - values[row.second]!) + elo * row.opposition)
      const residual = row.weight * (row.won - probability)
      const variance = row.weight * probability * (1 - probability)
      eloGradient += residual * row.opposition
      eloInformation += variance * row.opposition ** 2
      if (row.first === row.second) continue
      gradient[row.first] = gradient[row.first]! + slope * residual
      gradient[row.second] = gradient[row.second]! - slope * residual
      information[row.first] = information[row.first]! + slope ** 2 * variance
      information[row.second] = information[row.second]! + slope ** 2 * variance
    }
    elo += 0.4 * eloGradient / eloInformation
    for (const [mix, known] of supported.entries()) {
      if (!known) continue
      const value = values[mix]!
      const step = 0.4 * (gradient[mix]! - value * PRIOR_INFORMATION) / (information[mix]! + PRIOR_INFORMATION)
      values[mix] = Math.max(-MAX_ROLE_MIX_ADJUSTMENT, Math.min(MAX_ROLE_MIX_ADJUSTMENT, value + step))
    }
  }
  return values
}
