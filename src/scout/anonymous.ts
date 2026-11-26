/**
 * Who hides behind the game's anonymiser name on a screenshot. An anonymous
 * player shows as a first name and 1–4 digits ("Abraham5625"), new every
 * battle, the names from a list (544 seen by 2026-10-15; 98% of later fakes
 * reuse an earlier name); the Replay API item gives the real nick only after
 * the battle (battle_players.fake_name, DB v23). Squadrons tend to have one
 * anonymous regular, so a lone fake-name row of the enemy is the squadron's
 * only player who hid their nick in the last 6 h, else in the last 3 days.
 *
 * Backtest (2026-10-15, 1,737 teams with one anonymous player, battles
 * started in the 15 min before unknown, as at a screenshot): the guess fires
 * for 81% and is right in 97%; the 6 h window alone fires for 70%, right in
 * 99%. Only 15 of 968 stored real nicks shaped "Name1234" start with a name
 * from the list, so a new real player is rarely taken for an anonymous one.
 */

/** Windows tried in order: the first one holding any anonymous player decides. */
export const ANONYMOUS_WINDOWS_SEC = [6 * 3_600, 3 * 86_400] as const

const FAKE_NAME = /^(\p{Lu}\p{Ll}+)\d{1,4}$/u

/** The first name of an anonymiser name ("Abraham5625" → "Abraham"); null — not shaped like one. */
export function fakeFirstName(text: string): string | null {
  return FAKE_NAME.exec(text)?.[1] ?? null
}

/** The first names the game picks from, as stored fakes show them. */
export function fakeFirstNames(fakes: Iterable<string>): Set<string> {
  const names = new Set<string>()
  for (const fake of fakes) {
    const name = fakeFirstName(fake)
    if (name !== null) names.add(name)
  }
  return names
}

/** An unread row's text (its last word: a squadron tag may precede it) is an anonymiser name. */
export function looksAnonymous(text: string, names: ReadonlySet<string>): boolean {
  const word = text.trim().split(/\s+/u).at(-1) ?? ''
  const name = fakeFirstName(word)
  return name !== null && names.has(name)
}

export interface AnonymousCandidate {
  userId: string
  nick: string
  /** Start of their latest battle under a fake name (unix seconds). */
  lastSeen: number
}

export interface AnonymousGuess {
  /** Index into the unread rows. */
  index: number
  userId: string
  nick: string
}

export interface TeamRecoveryMember {
  userId: string
  nick: string
  isAnonymous: boolean
}

export interface TeamRecoveryAnchor {
  endTime: number
  members: readonly TeamRecoveryMember[]
}

export interface TeamRecoveryRow {
  /** Index into unread / unreadRows. */
  index: number
  /** Zero-based row position on the enemy scoreboard. */
  row: number
  /** Raw OCR text read for this row. */
  text: string
}

export interface RecoveredPlayerGuess extends AnonymousGuess {
  /** 'anonymous' for an anonymiser fake-name row, 'ocr' for a 1-unread OCR miss recovered via co-play + userId interval. */
  kind: 'anonymous' | 'ocr'
}

const COPLAY_ANCHOR_WINDOW_SEC = 6 * 3_600
const COPLAY_SESSION_WINDOW_SEC = 1_800
const COPLAY_MIN_SHARED_ANON = 3
const COPLAY_MIN_SHARED_OCR = 5
const OCR_RECOVERY_MIN_RECOGNISED = 6

/**
 * The player behind the one unread row shaped like an anonymiser name: the
 * only candidate of the first window holding any, players recognised on the
 * screenshot aside. null — no such row, two of them, or no single candidate.
 */
export function guessAnonymous(
  unread: readonly string[],
  names: ReadonlySet<string>,
  candidates: readonly AnonymousCandidate[],
  recognised: ReadonlySet<string>,
  nowSec: number,
): AnonymousGuess | null {
  const rows = unread.flatMap((text, index) => (looksAnonymous(text, names) ? [index] : []))
  if (rows.length !== 1) return null
  const pool = candidates.filter((candidate) => !recognised.has(candidate.userId))
  for (const window of ANONYMOUS_WINDOWS_SEC) {
    const inWindow = pool.filter((candidate) => candidate.lastSeen >= nowSec - window)
    if (inWindow.length === 0) continue
    if (inWindow.length > 1) return null
    return { index: rows[0]!, userId: inWindow[0]!.userId, nick: inWindow[0]!.nick }
  }
  return null
}

/** Whether recognised scoreboard rows stand in strict lexicographic userId order (tied scores). */
function isLexicographicOrder(recognised: readonly { userId: string; row: number }[]): boolean {
  if (recognised.length < 2) return false
  const byId = [...recognised].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0))
  for (let i = 1; i < byId.length; i += 1) {
    if (byId[i - 1]!.row >= byId[i]!.row) return false
  }
  return true
}

/** Lexicographic userId bounds (lo, hi) implied by neighbouring recognised rows when scores are tied. */
function lexBoundsForRow(
  row: number,
  recognisedByRow: readonly { userId: string; row: number }[],
): { lo: string; hi: string } {
  let lo = ''
  let hi = '\uffff'
  for (const entry of recognisedByRow) {
    if (entry.row < row) lo = entry.userId
    else if (entry.row > row) {
      hi = entry.userId
      break
    }
  }
  return { lo, hi }
}

/**
 * Recovers anonymous players (single or multiple) and single OCR-missed rows
 * by combining co-play anchor sessions with the game's lexicographic `userId`
 * tie-break order on the scoreboard (99.8% of early screenshots).
 *
 * Falls back to lexicographically filtered clan candidates (or plain
 * `guessAnonymous` when scores are no longer tied).
 */
export function guessTeamPlayers(
  recognised: readonly { userId: string; row: number }[],
  unread: readonly TeamRecoveryRow[],
  names: ReadonlySet<string>,
  clanCandidates: readonly AnonymousCandidate[],
  anchors: readonly TeamRecoveryAnchor[],
  nowSec: number,
): RecoveredPlayerGuess[] {
  if (unread.length === 0) return []
  const recIds = new Set(recognised.map((entry) => entry.userId))
  const tied = isLexicographicOrder(recognised)
  const recByRow = tied ? [...recognised].sort((a, b) => a.row - b.row) : []
  const anonRows = unread
    .filter((entry) => looksAnonymous(entry.text, names))
    .sort((a, b) => a.row - b.row)

  // Latest co-play anchor within 6 h sharing at least COPLAY_MIN_SHARED_ANON recognised players.
  const validAnchors = anchors
    .filter((anchor) => anchor.endTime <= nowSec && anchor.endTime >= nowSec - COPLAY_ANCHOR_WINDOW_SEC)
    .map((anchor) => {
      let shared = 0
      const missing: TeamRecoveryMember[] = []
      for (const member of anchor.members) {
        if (recIds.has(member.userId)) shared += 1
        else missing.push(member)
      }
      return { endTime: anchor.endTime, shared, missing }
    })
    .filter((anchor) => anchor.shared >= COPLAY_MIN_SHARED_ANON)
    .sort((a, b) => b.endTime - a.endTime || b.shared - a.shared)
  const latestAnchor = validAnchors[0] ?? null

  // Case 1: exactly one anonymous row.
  if (anonRows.length === 1) {
    const target = anonRows[0]!
    const { lo, hi } = tied ? lexBoundsForRow(target.row, recByRow) : { lo: '', hi: '\uffff' }
    const inLex = (id: string): boolean => !tied || (id > lo && id < hi)

    if (latestAnchor) {
      const missingAnons = latestAnchor.missing.filter((member) => member.isAnonymous)
      const missingAnonsLex = missingAnons.filter((member) => inLex(member.userId))
      if (missingAnonsLex.length === 1) {
        const picked = missingAnonsLex[0]!
        return [{ index: target.index, userId: picked.userId, nick: picked.nick, kind: 'anonymous' }]
      }
      if (!tied && missingAnons.length === 1) {
        const picked = missingAnons[0]!
        return [{ index: target.index, userId: picked.userId, nick: picked.nick, kind: 'anonymous' }]
      }
      if (tied && nowSec - latestAnchor.endTime <= COPLAY_SESSION_WINDOW_SEC && latestAnchor.missing.length <= 2) {
        const missingAllLex = latestAnchor.missing.filter((member) => inLex(member.userId))
        if (missingAllLex.length === 1) {
          const picked = missingAllLex[0]!
          return [{ index: target.index, userId: picked.userId, nick: picked.nick, kind: 'anonymous' }]
        }
      }
    }

    // Fallback: squadron anonymous candidates filtered by the lexicographic userId interval when tied.
    const filteredClan = tied
      ? clanCandidates.filter((candidate) => candidate.userId > lo && candidate.userId < hi)
      : clanCandidates
    const single = guessAnonymous([target.text], names, filteredClan, recIds, nowSec)
    if (single) {
      return [{ index: target.index, userId: single.userId, nick: single.nick, kind: 'anonymous' }]
    }
    return []
  }

  // Case 2: 2+ anonymous rows — requires tied scoreboard + exact anchor anonymous count matching strict lex intervals.
  if (anonRows.length >= 2) {
    if (!tied || !latestAnchor) return []
    const missingAnons = latestAnchor.missing
      .filter((member) => member.isAnonymous)
      .sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0))
    if (missingAnons.length !== anonRows.length) return []
    for (let j = 0; j < anonRows.length; j += 1) {
      const { lo, hi } = lexBoundsForRow(anonRows[j]!.row, recByRow)
      const id = missingAnons[j]!.userId
      if (!(id > lo && id < hi)) return []
      if (j > 0 && !(missingAnons[j - 1]!.userId < id)) return []
    }
    return anonRows.map((target, j) => ({
      index: target.index,
      userId: missingAnons[j]!.userId,
      nick: missingAnons[j]!.nick,
      kind: 'anonymous' as const,
    }))
  }

  // Case 3: single unread non-anonymous OCR miss on a tied scoreboard with >= 6 recognised teammates
  // and a fresh (<= 30 min) anchor sharing >= 5 teammates with a unique missing player inside the exact lex interval.
  if (unread.length === 1 && recognised.length >= OCR_RECOVERY_MIN_RECOGNISED && tied) {
    const target = unread[0]!
    const { lo, hi } = lexBoundsForRow(target.row, recByRow)
    const sessionAnchor = validAnchors.find(
      (anchor) => anchor.shared >= COPLAY_MIN_SHARED_OCR && nowSec - anchor.endTime <= COPLAY_SESSION_WINDOW_SEC,
    )
    if (sessionAnchor && sessionAnchor.missing.length === 1) {
      const candidate = sessionAnchor.missing[0]!
      if (candidate.userId > lo && candidate.userId < hi) {
        return [{ index: target.index, userId: candidate.userId, nick: candidate.nick, kind: 'ocr' }]
      }
    }
  }

  return []
}
