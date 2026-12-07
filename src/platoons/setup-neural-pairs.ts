import type { SetupNeuralExamples, SetupNeuralFrozenPairs } from './setup-neural-data.js'

export const SETUP_PAIR_SESSION_SEC = 6 * 3_600
type PairMargins = Pick<SetupNeuralFrozenPairs, 'teams' | 'baseline'>
interface Calibration { intercept: number; slope: number }

/** Pick changed assignments before consulting either result. Team IDs address the two sides in input order. */
export class SetupAssignmentPairMatcher {
  private readonly latest = new Map<number, { team: number; assignment: number; startsAt: number; endsAt: number; gameVersion: string | null }>()

  previous(team: number, roster: number, assignment: number, cap: number, startsAt: number,
    gameVersion: string | null = null, endsAt = startsAt): number | null {
    const key = roster * 256 + cap
    const last = this.latest.get(key)
    if (last && last.gameVersion === gameVersion && last.assignment !== assignment
      && startsAt > last.startsAt && startsAt >= last.endsAt && startsAt - last.startsAt <= SETUP_PAIR_SESSION_SEC) {
      this.latest.delete(key)
      return last.team
    }
    this.latest.set(key, { team, assignment, startsAt, endsAt, gameVersion })
    return null
  }
}

export function teamWon(winner: Uint8Array, team: number): number {
  const firstWon = winner[Math.floor(team / 2)]!
  return team % 2 === 0 ? firstWon : 1 - firstWon
}

export function setupPairLogit(pairs: PairMargins, first: number, calibration: Calibration, orderIntercept = 0): number {
  const second = first + 1
  const sideDifference = 2 * (pairs.teams[second]! % 2 - pairs.teams[first]! % 2)
  return orderIntercept + sideDifference * calibration.intercept + calibration.slope * (pairs.baseline[first]! - pairs.baseline[second]!)
}

/** Adjust for win-stay/lose-shift on earlier pairs. All comparison arms share this intercept. */
export function fitSetupPairOrderIntercept(winner: Uint8Array, pairs: PairMargins, indices: Uint32Array, calibration: Calibration): number {
  if (indices.length < 20) return 0
  let intercept = 0
  for (let iteration = 0; iteration < 12; iteration++) {
    let gradient = -0.5 * intercept
    let curvature = 0.5
    for (const pair of indices) {
      const first = 2 * pair
      const target = teamWon(winner, pairs.teams[first]!)
      const probability = 1 / (1 + Math.exp(-setupPairLogit(pairs, first, calibration, intercept)))
      gradient += target - probability
      curvature += probability * (1 - probability)
    }
    const step = Math.max(-0.5, Math.min(0.5, gradient / curvature))
    intercept = Math.max(-1.5, Math.min(1.5, intercept + step))
    if (Math.abs(step) < 1e-6) break
  }
  return intercept
}

/** Return only precomputed common-cutoff comparisons whose two outcomes belong to this split. */
export function frozenPairIndices(data: SetupNeuralExamples, matches: readonly number[]): Uint32Array {
  const pairs = data.frozenPairs
  if (!pairs) return new Uint32Array()
  const selected = new Uint8Array(data.winner.length)
  for (const match of matches) selected[match] = 1
  const indices: number[] = []
  for (let pair = 0; pair < pairs.teams.length / 2; pair++) {
    const first = pairs.teams[2 * pair]!
    const second = pairs.teams[2 * pair + 1]!
    if (selected[Math.floor(first / 2)] && selected[Math.floor(second / 2)]
      && teamWon(data.winner, first) !== teamWon(data.winner, second)) indices.push(pair)
  }
  return Uint32Array.from(indices)
}

/** Count match pairs once across both perspectives and find those with an unchanged opposing assignment. */
export function setupFrozenPairControls(data: Pick<SetupNeuralExamples, 'assignments' | 'frozenPairs'>, indices: Uint32Array) {
  if (!data.frozenPairs) return { unchangedOpponents: new Uint32Array(), distinctMatchPairs: 0 }
  const { teams } = data.frozenPairs
  const unchangedOpponents: number[] = []
  const matches = new Set<string>()
  for (const pair of indices) {
    const first = teams[2 * pair]!
    const second = teams[2 * pair + 1]!
    matches.add(`${Math.floor(first / 2)}:${Math.floor(second / 2)}`)
    const opponent = data.assignments[first ^ 1]!
    if (opponent > 0 && opponent === data.assignments[second ^ 1]) unchangedOpponents.push(pair)
  }
  return { unchangedOpponents: Uint32Array.from(unchangedOpponents), distinctMatchPairs: matches.size }
}
