import type { SetupNeuralExamples } from './setup-neural-data.js'

export const SETUP_PAIR_SESSION_SEC = 6 * 3_600

/** Pick changed assignments before consulting either result. Team IDs address the two sides in input order. */
export class SetupAssignmentPairMatcher {
  private readonly latest = new Map<number, { team: number; assignment: number; startsAt: number; gameVersion: string | null }>()

  previous(team: number, roster: number, assignment: number, cap: number, startsAt: number, gameVersion: string | null = null): number | null {
    const key = roster * 256 + cap
    const last = this.latest.get(key)
    if (last && last.gameVersion === gameVersion && last.assignment !== assignment
      && startsAt > last.startsAt && startsAt - last.startsAt <= SETUP_PAIR_SESSION_SEC) {
      this.latest.delete(key)
      return last.team
    }
    this.latest.set(key, { team, assignment, startsAt, gameVersion })
    return null
  }
}

export function teamWon(winner: Uint8Array, team: number): number {
  const firstWon = winner[Math.floor(team / 2)]!
  return team % 2 === 0 ? firstWon : 1 - firstWon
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
