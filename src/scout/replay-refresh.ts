import { subscribeBattleLifecycle } from '../battle-lifecycle.js'
import { getScoutCommittedReplay, type ScoutCommittedReplay } from '../db/index.js'

const REPLAY_WAIT_MS = 60_000
const RECENT_BATTLE_SEC = 3 * 60
const MIN_TEAM_MATCHES = 4
const MAX_WAITERS = 32
const MAX_RECENT_COMMITS = 256

interface Commit {
  sessionId: string
  emittedAt: number
  replay?: ScoutCommittedReplay | null
}

interface Waiter {
  userIds: ReadonlySet<string>
  postedAt: number
  finish: (sessionId: string | null) => void
}

const recent: Commit[] = []
const waiters = new Set<Waiter>()

function matchingEnd(commit: Commit, userIds: ReadonlySet<string>, postedAt: number): number | null {
  if (commit.emittedAt < postedAt * 1000) return null
  if (commit.replay === undefined) {
    try {
      commit.replay = getScoutCommittedReplay(commit.sessionId)
    } catch (error) {
      console.warn('[scout] Could not read the committed replay:', error)
      commit.replay = null
    }
  }
  const replay = commit.replay
  if (!replay || replay.firstSeenAt > postedAt || replay.ingestedAt < postedAt
    || replay.endTime > postedAt || replay.endTime < postedAt - RECENT_BATTLE_SEC) return null
  const matches = new Map<number, number>()
  for (const player of replay.players) {
    if (!userIds.has(player.userId)) continue
    const count = (matches.get(player.team) ?? 0) + 1
    if (count >= MIN_TEAM_MATCHES) return replay.endTime
    matches.set(player.team, count)
  }
  return null
}

subscribeBattleLifecycle((event) => {
  if (event.kind !== 'committed' || !/^\d{1,20}$/.test(event.sessionId)) return
  const commit: Commit = { sessionId: event.sessionId, emittedAt: Date.now() }
  while (recent[0] && (recent[0].emittedAt < commit.emittedAt - REPLAY_WAIT_MS || recent.length >= MAX_RECENT_COMMITS)) recent.shift()
  recent.push(commit)
  for (const waiter of waiters) {
    if (matchingEnd(commit, waiter.userIds, waiter.postedAt) !== null) waiter.finish(commit.sessionId)
  }
})

/** The most recent qualifying prior battle committed during screenshot intake. */
export function recentScoutReplay(userIds: ReadonlySet<string>, postedAt: number): string | undefined {
  if (userIds.size < MIN_TEAM_MATCHES || Date.now() >= postedAt * 1000 + REPLAY_WAIT_MS) return undefined
  let best: { endTime: number; sessionId: string } | undefined
  for (const commit of recent) {
    const endTime = matchingEnd(commit, userIds, postedAt)
    if (endTime !== null && (!best || best.endTime <= endTime)) best = { endTime, sessionId: commit.sessionId }
  }
  return best?.sessionId
}

/** The catch-up read and waiter registration run in the same event-loop turn. */
export function waitForScoutReplay(userIds: ReadonlySet<string>, postedAt: number, signal?: AbortSignal): Promise<string | null> | null {
  const timeLeft = postedAt * 1000 + REPLAY_WAIT_MS - Date.now()
  if (userIds.size < MIN_TEAM_MATCHES || timeLeft <= 0 || signal?.aborted) return null
  const committed = recentScoutReplay(userIds, postedAt)
  if (committed) return Promise.resolve(committed)
  if (waiters.size >= MAX_WAITERS) return null
  return new Promise((resolve) => {
    const finish = (sessionId: string | null) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      waiters.delete(waiter)
      resolve(sessionId)
    }
    const cancel = () => finish(null)
    const waiter = { userIds, postedAt, finish }
    const timer = setTimeout(cancel, timeLeft)
    timer.unref()
    waiters.add(waiter)
    signal?.addEventListener('abort', cancel, { once: true })
  })
}
