/**
 * Finds known players in OCR'd scoreboard rows and splits them into teams.
 * Each row comes as several readings, one per OCR pass (ocr.ts); a nick's
 * best find over them counts. OCR misreads letters and drops underscores, so
 * a nick is located by approximate substring search (Sellers) over
 * normalised text: letters and digits only, accents dropped, Greek, Cyrillic
 * and digit look-alikes folded to Latin. Short nicks hide anywhere, so a find
 * counts when its squadron tag precedes it, or it is long and exact, or its
 * squadron already holds that side. The layout decides the side: in a row
 * the right-hand nick is the enemy (the game always shows the own team on
 * the left).
 */

import { lookAlike } from '../nick-search.js'
import { OCR_PASSES, type OcrRow } from './ocr.js'

export interface KnownPlayer {
  userId: string
  nick: string
  clanTag: string
}

export interface NickMatch extends KnownPlayer {
  row: number
  /** Source-image x of the matched text's centre. */
  x: number
  /** Edits between the nick and the OCR text. */
  distance: number
  /** The player's stored squadron tag was read right before the nick. */
  tagSeen: boolean
  /** Squadron core (tag letters, lower case) as the screenshot shows it, else the stored one: players change squadrons. */
  squadron: string
}

/**
 * What OCR swaps beyond the Latin look-alikes (nick-search.ts lookAlike):
 * digits, strokes, the Cyrillic з, the Cyrillic pass's "$" for a Latin S
 * ("Шизойд $5$ ранга") and the Latin passes' "B" for ß ("YoBni").
 */
const FOLD: Record<string, string> = { з: '3', ъ: 'b', ь: 'b', '0': 'o', '1': 'i', l: 'i', '|': 'i', '!': 'i', $: 's', ß: 'b' }
/** These Greek capitals resemble different Latin letters from their lowercase forms. */
const GREEK_CAPITALS: Record<string, string> = { Η: 'h', Ν: 'n', Σ: 'e', Υ: 'y', Ω: 'o' }

/**
 * Letters and digits only, lower case, accents dropped, look-alikes folded:
 * the player search's Latin look-alikes first (Greek "MΛRS" reads "MARS"),
 * then OCR's own swaps.
 */
export function foldForMatch(text: string): string {
  let out = ''
  // NFKD splits accents off (no pass reads "Loupák" with its á); NFC joins Hangul jamo back into syllables.
  for (const char of text.normalize('NFKD').replace(/\p{M}/gu, '').normalize('NFC')) {
    const look = GREEK_CAPITALS[char] ?? lookAlike(char.toLowerCase())
    const folded = FOLD[look] ?? look
    if (/[\p{L}\p{N}]/u.test(folded)) out += folded
  }
  return out
}

const isWide = (char: string): boolean => /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(char)
const hasLetter = (text: string): boolean => /\p{L}/u.test(text)

/** A CJK character tells as much as two Latin ones. */
export function nickWeight(chars: readonly string[]): number {
  return chars.reduce((sum, char) => sum + (isWide(char) ? 2 : 1), 0)
}

/** Edits a nick may differ by: none up to weight 6, then 1, 2 from 11, 3 from 16. */
export function allowedDistance(weight: number): number {
  return weight <= 6 ? 0 : weight <= 10 ? 1 : weight <= 15 ? 2 : 3
}

/** A long exact find needs no other evidence. */
const SELF_EVIDENT_WEIGHT = 8
/** Nor does a very long one an edit off: the game drops the tag of a long nick ("DeutscherKartoffelweitwurf"), which then starts left of its column. */
const SELF_EVIDENT_WEIGHT_ONE_EDIT = 16
/** A find whose stored tag stands right before it, read exactly, may differ by one edit more ("Tilands" for "Tilarids"), from this weight. */
const TAG_EXTRA_EDIT_WEIGHT = 5

// Reusable synchronous DP scratch buffers for Sellers' and Levenshtein loops
// (avoids 2×pattern.length JS array allocations per candidate match).
let sellersCap = 128
let sellersPrevDist = new Int32Array(sellersCap)
let sellersCurrDist = new Int32Array(sellersCap)
let sellersPrevStart = new Int32Array(sellersCap)
let sellersCurrStart = new Int32Array(sellersCap)
let editPrev = new Int32Array(sellersCap)
let editCurr = new Int32Array(sellersCap)

function ensureSellersBuffers(size: number): void {
  if (size <= sellersCap) return
  while (sellersCap < size) sellersCap *= 2
  sellersPrevDist = new Int32Array(sellersCap)
  sellersCurrDist = new Int32Array(sellersCap)
  sellersPrevStart = new Int32Array(sellersCap)
  sellersCurrStart = new Int32Array(sellersCap)
}

/** Sellers' DP: per end position j of `text`, the fewest edits of `pattern` against a substring ending at j, and its start. */
function sellers(pattern: readonly string[], text: readonly string[]): { distances: Int32Array; starts: Int32Array } {
  const cols = text.length + 1
  ensureSellersBuffers(cols)
  let previous = sellersPrevDist
  let current = sellersCurrDist
  let previousStart = sellersPrevStart
  let currentStart = sellersCurrStart
  for (let j = 0; j < cols; j += 1) {
    previous[j] = 0
    previousStart[j] = j
  }
  for (let i = 1; i <= pattern.length; i += 1) {
    const pChar = pattern[i - 1]
    current[0] = i
    currentStart[0] = 0
    for (let j = 1; j <= text.length; j += 1) {
      const substitute = previous[j - 1]! + (pChar === text[j - 1] ? 0 : 1)
      const remove = previous[j]! + 1
      const insert = current[j - 1]! + 1
      if (substitute <= remove && substitute <= insert) {
        current[j] = substitute
        currentStart[j] = previousStart[j - 1]!
      } else if (remove <= insert) {
        current[j] = remove
        currentStart[j] = previousStart[j]!
      } else {
        current[j] = insert
        currentStart[j] = currentStart[j - 1]!
      }
    }
    const tmpDist = previous
    previous = current
    current = tmpDist
    const tmpStart = previousStart
    previousStart = currentStart
    currentStart = tmpStart
  }
  return { distances: previous, starts: previousStart }
}

/** Best approximate occurrence, favouring whole OCR words at the same distance. */
export function approximateFind(
  pattern: readonly string[],
  text: readonly string[],
  words?: readonly number[],
): { distance: number; start: number; end: number } {
  const { distances, starts } = sellers(pattern, text)
  let best = { distance: Number.POSITIVE_INFINITY, start: 0, end: 0 }
  let bestWhole = false
  for (let j = 0; j <= text.length; j += 1) {
    const distance = distances[j]!
    if (distance > best.distance) continue
    const start = starts[j]!
    const whole = words !== undefined && start < j && words[start - 1] !== words[start] && words[j - 1] !== words[j]
    if (distance < best.distance || (whole && !bestWhole)) {
      best = { distance, start, end: j }
      bestWhole = whole
    }
  }
  return best
}

/** Tag edits forgiven: one from 4 characters, none below. */
const tagDistance = (tag: readonly string[]): number => (tag.length >= 4 ? 1 : 0)
/** Characters OCR may leave between a tag and the nick: the frame's tail read as letters ("WLILYeE", "WLILY#"). */
const TAG_GAP_CHARS = 3

/**
 * The tag ends right before the nick: `text` ends with the nick's first
 * character (a fuzzy find may start one early). Anywhere in a window it gave
 * false tags: the plane icon read "ANA" before "SIZGOY" held "nasi", one
 * edit from NASHI.
 */
export function tagJustBefore(tag: readonly string[], text: readonly string[], edits = tagDistance(tag)): boolean {
  if (tag.length < 2) return false
  const window = text.slice(-(tag.length + TAG_GAP_CHARS + 2))
  const { distances } = sellers(tag, window)
  for (let j = Math.max(0, window.length - TAG_GAP_CHARS - 1); j <= window.length; j += 1) {
    if (distances[j]! <= edits) return true
  }
  return false
}

/** Plain edit distance of two strings' code points. */
function editDistance(a: string, b: string): number {
  const x = [...a]
  const y = [...b]
  const cols = y.length + 1
  if (cols > editPrev.length) {
    const nextCap = Math.max(cols, editPrev.length * 2)
    editPrev = new Int32Array(nextCap)
    editCurr = new Int32Array(nextCap)
  }
  let previous = editPrev
  let current = editCurr
  for (let j = 0; j < cols; j += 1) previous[j] = j
  for (let i = 1; i <= x.length; i += 1) {
    const xi = x[i - 1]
    current[0] = i
    for (let j = 1; j <= y.length; j += 1) {
      const sub = previous[j - 1]! + (xi === y[j - 1] ? 0 : 1)
      const del = previous[j]! + 1
      const ins = current[j - 1]! + 1
      current[j] = sub <= del ? (sub <= ins ? sub : ins) : (del <= ins ? del : ins)
    }
    const tmp = previous
    previous = current
    current = tmp
  }
  return previous[y.length]!
}

/** Keep case and nickname separators to distinguish nicks that fold alike. */
const rawForm = (text: string): string => text.normalize('NFKC').replace(/[^\p{L}\p{N}._#-]/gu, '')

interface NickPattern {
  chars: string[]
  weight: number
  bigrams: string[]
}

export interface IndexedPlayer extends KnownPlayer, NickPattern {
  tagChars: string[]
  /** Too short or repetitive to search inside other words. */
  exactOnly: boolean
  /** Exact screen spelling for names that could otherwise look like score cells. */
  literal: string | null
  /** The Latin and Cyrillic letters of a nick decorated with kana or CJK ("GRIMッ", "Felonメ"): the passes read either part, rarely both. */
  plain: NickPattern | null
}

const bigramsOf = (chars: readonly string[]): string[] => {
  const out: string[] = []
  for (let i = 0; i + 1 < chars.length; i += 1) out.push(chars[i]! + chars[i + 1]!)
  return out
}

/** The game shows a nick without the platform suffix ("@psn", "@live") the replays carry. */
export const displayedNick = (nick: string): string => nick.replace(/@\w+$/u, '')

/** Two-character CJK nicks ("F ツ") need whole words below; other short or repetitive patterns match score noise. */
const matchable = (chars: readonly string[]): boolean =>
  chars.some(hasLetter) && (chars.length >= 3 && new Set(chars).size >= 3
    || chars.length === 2 && new Set(chars).size === 2 && chars.some(isWide))

/** Exact words also admit repeated letters and short nicks with a digit, decoration or non-ASCII character. */
function matchableExact(nick: string, chars: readonly string[]): boolean {
  if (chars.length < 2 || !chars.some((char) => hasLetter(char) && char !== 'i' && char !== 'o')) return false
  // Bare Latin bigrams like FY can be an OCR artefact of a two-character CJK nickname.
  return chars.every((char) => char === chars[0])
    || (chars.length === 2 && !/^[A-Za-z]{2}$/u.test(nick))
    || (new Set(chars).size === 2 && /[\p{L}\p{N}][._#-]+[\p{L}\p{N}]/u.test(nick))
}

const literalWord = (text: string): string => text.normalize('NFKC').replace(/\s/gu, '')

/** A single CJK character or a number with visible separators needs repeated literal evidence. */
function literalNickname(nick: string): string | null {
  const text = literalWord(nick)
  if ([...text].length === 1 && isWide(text)) return text
  return /^[0-9._#-]+$/u.test(text) && /[0-9]/u.test(text)
    && text.replace(/[0-9]/gu, '').length >= 2 ? text : null
}

const pattern = (chars: string[]): NickPattern => ({ chars, weight: nickWeight(chars), bigrams: bigramsOf(chars) })

export function indexPlayers(players: readonly KnownPlayer[]): IndexedPlayer[] {
  const out: IndexedPlayer[] = []
  for (const player of players) {
    const nick = displayedNick(player.nick)
    const chars = [...foldForMatch(nick)]
    const exactOnly = !matchable(chars)
    const literal = exactOnly ? literalNickname(nick) : null
    if (exactOnly && literal === null && !matchableExact(nick, chars)) continue
    // Decorations only: "青春爆二不会遇到T90学姐" is no "T90".
    const narrow = chars.filter((char) => !isWide(char))
    const wide = chars.length - narrow.length
    const plain = !exactOnly && wide > 0 && narrow.length >= 1.5 * wide && matchable(narrow) ? pattern(narrow) : null
    out.push({ ...player, ...pattern(chars), tagChars: [...foldForMatch(player.clanTag)], exactOnly, literal, plain })
  }
  return out
}

interface Candidate extends NickMatch {
  /** Source x of the first and last matched character. */
  left: number
  right: number
  weight: number
  tagChars: string[]
  exactOnly: boolean
  /** The complete nickname was matched, including any CJK decoration. */
  complete: boolean
  /** Per reading the nick was found in: the folded text before it, where a squadron tag stands. */
  before: string[][]
  /** The find ends a word in some reading: not the head of a longer nick. */
  endsWord: boolean
  /** Edits between the displayed nick and the words read there, case and separators kept. */
  rawDistance: number
  rawCaseInsensitiveDistance: number
}

/** Score columns: digit-only words, and words folding to o and i alone (a Cyrillic pass reads zeros as "о"). */
const isScoreWord = (text: string): boolean => !/\p{L}/u.test(text) || [...foldForMatch(text)].every((char) => char === 'o' || char === 'i')

/**
 * A word without letters this close after a word with them, in that word's
 * character widths, is the rest of a nick ("_denis_89_" reads "denis 89_",
 * "Шизойд SSS ранга" "Шизойд $5$ ранга"); score columns stand far apart.
 */
const NICK_GAP_CHARS = 1.5

const wordsTouch = (a: OcrRow['words'][number], b: OcrRow['words'][number]): boolean =>
  b.x0 - a.x1 <= NICK_GAP_CHARS * (a.x1 - a.x0) / Math.max(1, [...a.text].length)

/** A reading as folded characters with their word's x and index, score columns left out. */
function readingText(row: OcrRow): { chars: string[]; xs: number[]; words: number[] } {
  const chars: string[] = []
  const xs: number[] = []
  const words: number[] = []
  let previous: OcrRow['words'][number] | null = null
  row.words.forEach((word, index) => {
    const nickTail = previous !== null && hasLetter(previous.text) && !hasLetter(word.text)
      && wordsTouch(previous, word)
    if (isScoreWord(word.text) && !nickTail) return
    previous = word
    const folded = [...foldForMatch(word.text)]
    folded.forEach((char, k) => {
      chars.push(char)
      xs.push(word.x0 + ((word.x1 - word.x0) * (k + 0.5)) / folded.length)
      words.push(index)
    })
  })
  return { chars, xs, words }
}

/** A low-information nickname must account for complete, adjacent OCR words. */
function exactWordFind(nick: readonly string[], row: OcrRow, chars: readonly string[], words: readonly number[]): ReturnType<typeof approximateFind> | null {
  for (let start = 0; start + nick.length <= chars.length; start += 1) {
    const end = start + nick.length
    if (words[start - 1] === words[start] || words[end - 1] === words[end]) continue
    if (!nick.every((char, offset) => char === chars[start + offset])) continue
    const first = words[start]!
    const last = words[end - 1]!
    const parts = row.words.slice(first, last + 1)
    if (parts.some((part, index) => index > 0 && !wordsTouch(parts[index - 1]!, part))) continue
    const next = row.words[words[end]!]
    if (next && hasLetter(next.text) && wordsTouch(parts[parts.length - 1]!, next)) continue
    return { start, end, distance: 0 }
  }
  return null
}

export const squadronCore = (tag: string): string => tag.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase()

/** Chars of text kept before a find: a 5-character tag, decorations and a space. */
const BEFORE_CHARS = 12

/** Text a find explains: a long nick with an edit beats an exact short one inside it ("ace" took "ЯсельныйГенералヅ"). */
const explained = (match: Candidate): number => match.weight - 2 * match.distance

// Best first: confirmed by the tag, the most text explained, fewer edits, then the spelling.
const compareCandidates = (a: Candidate, b: Candidate): number =>
  Number(b.tagSeen) - Number(a.tagSeen)
  || explained(b) - explained(a)
  || a.distance - b.distance
  || a.rawDistance - b.rawDistance
  || a.rawCaseInsensitiveDistance - b.rawCaseInsensitiveDistance

const overlap = (a: Candidate, b: Candidate): boolean =>
  Math.min(a.right, b.right) >= Math.max(a.left, b.left)

interface MatchPattern {
  player: IndexedPlayer
  nick: NickPattern
  wholeWords: boolean
  allowed: number
  withTag: number
  minShared: number
}

const matchIndexes = new WeakMap<readonly IndexedPlayer[], {
  patterns: MatchPattern[]
  postings: Map<string, number[]>
}>()

function matchIndex(players: readonly IndexedPlayer[]) {
  const cached = matchIndexes.get(players)
  if (cached) return cached

  const patterns: MatchPattern[] = []
  const postings = new Map<string, number[]>()
  for (const player of players) {
    if (player.literal !== null) continue
    for (const nick of player.plain ? [player, player.plain] : [player]) {
      const wholeWords = player.exactOnly || nick.chars.length === 2
      const allowed = wholeWords ? 0 : allowedDistance(nick.weight)
      const withTag = !wholeWords && nick.weight >= TAG_EXTRA_EDIT_WEIGHT ? allowed + 1 : allowed
      const index = patterns.length
      // k edits break at most 2k bigrams. Repeated nickname bigrams each count.
      patterns.push({ player, nick, wholeWords, allowed, withTag, minShared: Math.max(1, nick.bigrams.length - 2 * withTag) })
      for (const bigram of nick.bigrams) {
        const matches = postings.get(bigram)
        if (matches) matches.push(index)
        else postings.set(bigram, [index])
      }
    }
  }
  const index = { patterns, postings }
  matchIndexes.set(players, index)
  return index
}

/**
 * Every known player found in each row: `readings[pass][row]`, a nick's best
 * find over the passes (the most text explained; its tag read in any). A player in one
 * row at most; finds over the same text (another reading of it, or a nick
 * inside a longer one) resolved best-first.
 */
export function matchRows(readings: readonly (readonly OcrRow[])[], players: readonly IndexedPlayer[]): Candidate[][] {
  const rowCount = Math.max(0, ...readings.map((reading) => reading.length))
  const { patterns, postings } = matchIndex(players)
  const shared = new Uint32Array(patterns.length)
  const best = new Map<string, Candidate>()
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    for (const reading of readings) {
      const row = reading[rowIndex]
      if (!row) continue
      const { chars, xs, words } = readingText(row)
      if (chars.length < 2) continue
      shared.fill(0)
      for (const bigram of new Set(bigramsOf(chars))) {
        const matches = postings.get(bigram)
        if (matches) for (const index of matches) shared[index] = shared[index]! + 1
      }
      // Preserve player order for ties. A plain spelling is tried only if the full nickname failed.
      for (let index = 0; index < patterns.length; index += 1) {
        const { player, nick, wholeWords, allowed, withTag, minShared } = patterns[index]!
        if (shared[index]! < minShared) continue
        const hit = wholeWords ? exactWordFind(nick.chars, row, chars, words) : approximateFind(nick.chars, chars, words)
        if (!hit || hit.distance > withTag) continue
        // A short fragment inside other text may be part of a tag or a different nickname.
        if (nick.weight < SELF_EVIDENT_WEIGHT && words[hit.end - 1] === words[hit.end]
          && (hit.distance > 0 || words[hit.start - 1] === words[hit.start])) continue
        const before = chars.slice(Math.max(0, hit.start - BEFORE_CHARS), hit.start + 1)
        const tagSeen = player.exactOnly
          ? tagJustBefore(player.tagChars, before.slice(0, -1), 0)
          : tagJustBefore(player.tagChars, before)
        // The extra edit requires an exact tag and a match within one character of the nickname's length.
        if (hit.distance > allowed && (!tagJustBefore(player.tagChars, before, 0) || hit.end - hit.start < nick.chars.length - 1)) continue
        if (nick === player && player.plain) {
          index += 1
        }
        const last = Math.max(hit.start, hit.end - 1)
        const rawNick = rawForm(displayedNick(player.nick))
        const rawText = rawForm(row.words.slice(words[hit.start], words[last]! + 1).map((word) => word.text).join(''))
        const rawDistance = editDistance(rawNick, rawText)
        const candidate: Candidate = {
          userId: player.userId,
          nick: player.nick,
          clanTag: player.clanTag,
          row: rowIndex,
          x: (xs[hit.start]! + xs[last]!) / 2,
          distance: hit.distance,
          tagSeen,
          squadron: squadronCore(player.clanTag),
          left: xs[hit.start]!,
          right: xs[last]!,
          weight: nick.weight,
          tagChars: player.tagChars,
          exactOnly: player.exactOnly,
          complete: nick === player,
          before: [before],
          endsWord: hit.end >= chars.length || words[hit.end] !== words[last],
          rawDistance,
          rawCaseInsensitiveDistance: rawDistance === 0 ? 0 : editDistance(rawNick.toLowerCase(), rawText.toLowerCase()),
        }
        const key = `${rowIndex}:${player.userId}`
        const previous = best.get(key)
        if (!previous) {
          best.set(key, candidate)
        } else if (!overlap(candidate, previous)) {
          // The same text can occur on both sides. Keep the tag with the location that supplied it.
          if (compareCandidates(candidate, previous) < 0) best.set(key, candidate)
        } else {
          const kept = explained(candidate) > explained(previous) ? candidate : previous
          best.set(key, {
            ...kept,
            tagSeen: previous.tagSeen || candidate.tagSeen,
            before: [...previous.before, ...candidate.before],
            endsWord: previous.endsWord || candidate.endsWord,
            rawDistance: Math.min(previous.rawDistance, candidate.rawDistance),
            rawCaseInsensitiveDistance: Math.min(previous.rawCaseInsensitiveDistance, candidate.rawCaseInsensitiveDistance),
          })
        }
      }
    }
  }
  const found = [...best.values()].sort(compareCandidates)
  const taken = new Set<string>()
  const result = Array.from({ length: rowCount }, () => [] as Candidate[])
  for (const match of found) {
    if (taken.has(match.userId)) continue
    if (result[match.row]!.some((other) => overlap(match, other))) continue
    taken.add(match.userId)
    result[match.row]!.push(match)
  }
  for (const row of result) row.sort((a, b) => a.x - b.x)
  return result
}

export interface TeamSplit {
  allies: NickMatch[]
  enemies: NickMatch[]
  /** The x between the teams; null — one team only, its side unknown. */
  splitX: number | null
  /** The own nicks' right edge (they are right-aligned); null — under two strong own finds. */
  allyEdge: number | null
  /** Per row: whether an enemy was found. */
  enemyRows: boolean[]
  /** Without a split: the strong finds (one team, side unknown). */
  oneSide: NickMatch[]
  /** The enemy squadron's tag as read before a nick, folded; null — none read. */
  enemyTag: string[] | null
  enemySquadron: string | null
}

export interface EnemyTagAlignment {
  tagStart: number
  tagEnd: number
  textHeight: number
  taggedRows: readonly boolean[]
  /** The shared tag was read without edits in this row. */
  exactTaggedRows: readonly boolean[]
}

const inTaggedNickColumn = (x: number, { tagEnd, textHeight }: EnemyTagAlignment): boolean =>
  x >= tagEnd && x <= tagEnd + 2 * textHeight

const strip = ({ left: _l, right: _r, weight: _w, tagChars: _t, exactOnly: _x, complete: _c, before: _b, endsWord: _e, rawDistance: _d, rawCaseInsensitiveDistance: _i, ...match }: Candidate, squadron = match.squadron): NickMatch =>
  ({ ...match, squadron })

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

/**
 * Strong finds (their stored tag before the nick, long and exact, or very
 * long and an edit off) set the split: rows with two of them directly (left
 * ally, right enemy), else two squadrons side by side (the right one is the
 * enemy). A find's squadron is
 * the tag read before it: its stored one, or one read before another nick of
 * this screenshot (players change squadrons: dennis7781's last stored battle
 * was for CH68, the screenshot shows =FTNDS=), else the stored one. Weaker
 * finds join a side when their squadron holds it and they stand in its
 * column: the own team's nicks end at one x, the enemy's start at one (a
 * Discord voice overlay over the table lists squadron mates too).
 */
export function splitTeams(rows: readonly Candidate[][]): TeamSplit {
  const all = rows.flat()
  const shownTags = new Map<string, string[]>()
  for (const match of all) if (match.tagSeen) shownTags.set(squadronCore(match.clanTag), match.tagChars)
  const shown = new Map<Candidate, string>()
  for (const match of all) {
    if (match.tagSeen) {
      shown.set(match, squadronCore(match.clanTag))
      continue
    }
    // A shown tag alone also stands before the head of a longer unknown nick ("kexik" in "kexik1234").
    if (!match.endsWord || match.exactOnly) continue
    for (const [tagCore, tag] of shownTags) {
      if (match.before.some((text) => tagJustBefore(tag, text))) {
        shown.set(match, tagCore)
        break
      }
    }
  }
  const squadronOf = (match: Candidate): string => shown.get(match) ?? match.squadron
  const strong = rows.map((row) => row.filter((m) => m.tagSeen || (!m.exactOnly && (
    (m.distance === 0 && m.weight >= SELF_EVIDENT_WEIGHT) || (m.distance <= 1 && m.weight >= SELF_EVIDENT_WEIGHT_ONE_EDIT)))))
  const midpoints = strong.filter((row) => row.length >= 2).map((row) => (row[0]!.x + row[row.length - 1]!.x) / 2)
  let splitX: number | null = midpoints.length > 0 ? median(midpoints) : null
  const byCore = new Map<string, number[]>()
  for (const match of strong.flat()) {
    const list = byCore.get(squadronOf(match))
    if (list) list.push(match.x)
    else byCore.set(squadronOf(match), [match.x])
  }
  if (splitX === null) {
    const groups = [...byCore.values()].filter((xs) => xs.length >= 2).sort((a, b) => b.length - a.length).slice(0, 2)
    if (groups.length === 2) {
      const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length
      splitX = (mean(groups[0]!) + mean(groups[1]!)) / 2
    }
  }
  if (splitX === null) {
    return { allies: [], enemies: [], splitX: null, allyEdge: null, enemyRows: rows.map(() => false), oneSide: strong.flat().map((m) => strip(m, squadronOf(m))), enemyTag: null, enemySquadron: null }
  }
  const cut = splitX
  const strongSide = (right: boolean) => strong.flat().filter((m) => (m.x >= cut) === right)
  // Each side's squadron: the most frequent among its strong finds.
  const sideCore = (right: boolean): string | null => {
    const counts = new Map<string, number>()
    for (const m of strongSide(right)) counts.set(squadronOf(m), (counts.get(squadronOf(m)) ?? 0) + 1)
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
  }
  const enemyCore = sideCore(true)
  const allyCore = sideCore(false)
  // The column edge: own nicks are right-aligned before the rank badge, enemy nicks start after one tag.
  const edge = (m: Candidate, right: boolean) => (right ? m.left : m.right)
  const column = (right: boolean): { at: number; slack: number } | null => {
    const side = strongSide(right)
    if (side.length < 2) return null
    const charWidth = median(side.map((m) => (m.right - m.left) / Math.max(1, m.weight - 1)))
    return { at: median(side.map((m) => edge(m, right))), slack: Math.max(4, 3 * charWidth) }
  }
  const enemyColumn = column(true)
  const allyColumn = column(false)
  const allies: NickMatch[] = []
  const enemies: NickMatch[] = []
  const enemyRows = rows.map(() => false)
  rows.forEach((row, index) => {
    const strongIds = new Set(strong[index]!.map((m) => m.userId))
    for (const match of row) {
      const right = match.x >= cut
      if (!strongIds.has(match.userId)) {
        if (squadronOf(match) !== (right ? enemyCore : allyCore)) continue
        const side = right ? enemyColumn : allyColumn
          if (match.exactOnly && !side) continue
        if (side && Math.abs(edge(match, right) - side.at) > side.slack) continue
      }
      if (right) {
        // One enemy per row: the first kept (best) one.
        if (enemyRows[index]) continue
        enemyRows[index] = true
        enemies.push(strip(match, squadronOf(match)))
      } else {
        allies.push(strip(match, squadronOf(match)))
      }
    }
  })
  return { allies, enemies, splitX, allyEdge: allyColumn?.at ?? null, enemyRows, oneSide: [], enemyTag: enemyCore === null ? null : shownTags.get(enemyCore) ?? null, enemySquadron: enemyCore }
}

/** Read the complete literal nickname from adjacent words in the confirmed nickname column. */
function literalNicknameX(words: OcrRow['words'], nick: string, alignment: EnemyTagAlignment): number | null {
  for (let start = 0; start < words.length; start += 1) {
    const first = words[start]!
    if (!inTaggedNickColumn(first.x0, alignment)) continue
    const previous = words[start - 1]
    if (previous && previous.x0 >= alignment.tagEnd && wordsTouch(previous, first)) continue
    let text = ''
    for (let end = start; end < words.length; end += 1) {
      const word = words[end]!
      if (word.confidence < 40 || (end > start && word.x0 - words[end - 1]!.x1 > alignment.textHeight)) break
      text += literalWord(word.text)
      if (!nick.startsWith(text)) break
      if (text !== nick) continue
      const next = words[end + 1]
      if (next && wordsTouch(word, next) && /[\p{L}\p{N}._#-]/u.test(next.text)) break
      return (first.x0 + word.x1) / 2
    }
  }
  return null
}

function recoverLiteralEnemy(
  readings: readonly (readonly OcrRow[])[],
  row: number,
  players: readonly IndexedPlayer[],
  alignment: EnemyTagAlignment,
): NickMatch | null {
  let found: NickMatch | null = null
  for (const player of players) {
    if (player.literal === null) continue
    const nick = player.literal
    const xs = readings.flatMap((reading) => {
      const x = literalNicknameX(reading[row]?.words ?? [], nick, alignment)
      return x === null ? [] : [x]
    })
    if (xs.length < 2) continue
    if (found !== null) return null
    found = {
      userId: player.userId, nick: player.nick, clanTag: player.clanTag, row,
      x: median(xs), distance: 0, tagSeen: false, squadron: squadronCore(player.clanTag),
    }
  }
  return found
}

const closingStrokes = /^([a-z0-9_]{5,}?)([j)\]}]{3,})$/iu
const damagedStroke = /[)\]}]/u

/** The English pass can read a run of J glyphs as closing brackets. Require a corroborated prefix. */
function recoverStrokeEnemy(
  readings: readonly (readonly OcrRow[])[],
  row: number,
  players: readonly IndexedPlayer[],
  alignment: EnemyTagAlignment,
): NickMatch | null {
  const words = readings.flatMap((reading, pass) => (reading[row]?.words ?? [])
    .filter((word) => inTaggedNickColumn(word.x0, alignment))
    .map((word) => ({ word, pass })))
  let found: NickMatch | null = null
  for (const { word, pass } of words) {
    const tail = closingStrokes.exec(word.text.toLowerCase())
    if (!tail || !damagedStroke.test(tail[2]!)) continue
    const prefix = tail[1]!
    const supported = words.some((other) => other.pass !== pass
      && other.pass < OCR_PASSES.length && other.word.confidence >= 45
      && Math.abs(other.word.x0 - word.x0) < alignment.textHeight
      && other.word.text.toLowerCase().startsWith(prefix))
    if (!supported) continue
    const nick = prefix + 'j'.repeat(tail[2]!.length)
    const candidates = players.filter((player) => displayedNick(player.nick).toLowerCase() === nick)
    if (candidates.length !== 1) continue
    const player = candidates[0]!
    if (found && found.userId !== player.userId) return null
    found = {
      userId: player.userId, nick: player.nick, clanTag: player.clanTag, row,
      x: (word.x0 + word.x1) / 2, distance: 0, tagSeen: false, squadron: squadronCore(player.clanTag),
    }
  }
  return found
}

interface WrappedNickname {
  player: IndexedPlayer
  inner: string
  kana: string
}

/** A matching wide glyph on both ends, with a narrow core followed by kana. */
function wrappedNickname(player: IndexedPlayer): WrappedNickname | null {
  const { chars } = player
  const outer = chars[0]
  const kana = chars.at(-2)
  if (!outer || outer !== chars.at(-1) || !isWide(outer) || !kana
    || !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(kana)) return null
  const inner = chars.slice(1, -2)
  return matchable(inner) && !inner.some(isWide) ? { player, inner: inner.join(''), kana } : null
}

const wideGlyph = (text: string): boolean => {
  const glyphs = [...foldForMatch(text)]
  return glyphs.length === 1 && isWide(glyphs[0]!)
}

/** Associate the exact core and kana from separate reads of the same nickname. */
function recoverWrappedEnemy(
  readings: readonly (readonly OcrRow[])[],
  row: number,
  candidates: readonly WrappedNickname[],
  alignment: EnemyTagAlignment,
): NickMatch | null {
  const { textHeight, tagStart, tagEnd, taggedRows } = alignment
  const start = taggedRows[row] ? tagEnd : tagStart - textHeight
  const end = taggedRows[row] ? tagEnd + 3 * textHeight : tagStart + 2 * textHeight
  const rows = readings.map((reading) => reading[row]?.words ?? [])
  let found: NickMatch | null = null
  for (const { player, inner, kana } of candidates) {
    for (const words of rows) {
      const word = words.find((word) => {
        if (word.x0 < start || word.x0 > end) return false
        const text = foldForMatch(word.text)
        return text === inner || (text.startsWith(inner) && [...text.slice(inner.length)].length === 1)
      })
      if (!word) continue
      const kanaX = word.x0 + (word.x1 - word.x0) * [...inner].length / [...foldForMatch(word.text)].length
      const corroborated = rows.some((other) => other !== words && other.some((glyph, pos) => {
        if (glyph.confidence < 75 || foldForMatch(glyph.text) !== kana || Math.abs(glyph.x0 - kanaX) > 0.65 * textHeight) return false
        const next = other[pos + 1]
        // The outer glyphs can be misread, but their boxes must still flank the text.
        return next && next.x0 - glyph.x1 <= 1.5 * textHeight && wideGlyph(next.text)
          && other.slice(0, pos).some((before) => before.x0 < word.x0 && before.x1 >= word.x0 - 0.75 * textHeight
            && before.x1 <= word.x0 + 0.5 * textHeight && wideGlyph(before.text))
      }))
      if (!corroborated) continue
      if (found !== null) return null
      found = {
        userId: player.userId, nick: player.nick, clanTag: player.clanTag, row,
        x: (word.x0 + word.x1) / 2, distance: 0, tagSeen: false, squadron: squadronCore(player.clanTag),
      }
      break
    }
  }
  return found
}

/**
 * Use the confirmed squadron to fill empty rows and settle conflicting matches
 * without discarding sound identifications made with an older stored tag.
 */
export function recoverAlignedEnemies(
  readings: readonly (readonly OcrRow[])[],
  players: readonly IndexedPlayer[],
  split: TeamSplit,
  alignment: EnemyTagAlignment,
): void {
  if (!split.enemyTag || split.enemySquadron === null) return
  const conflicting = new Map<number, number>()
  split.enemies.forEach((match, index) => {
    if (alignment.exactTaggedRows[match.row] && squadronCore(match.clanTag) !== split.enemySquadron) {
      conflicting.set(match.row, index)
    }
  })
  if (conflicting.size === 0 && split.enemyRows.every(Boolean)) return
  const taken = new Set([...split.enemies, ...split.allies].map((match) => match.userId))
  const squadron = players.filter((player) => squadronCore(player.clanTag) === split.enemySquadron)
  if (squadron.length === 0) return
  // OCR may drop the count in a joined run of separators. Leave those competing spellings unresolved.
  const literals = squadron.flatMap((player) => player.literal === null ? [] : [
    { player, shape: player.literal.replace(/([._#-])\1+/gu, '$1') },
  ])
  const unambiguousLiterals = literals.filter(({ player, shape }) =>
    !literals.some((other) => other.player.userId !== player.userId && other.shape === shape))
    .map(({ player }) => player)
  const strokeNicks = squadron.filter((player) => /^[a-z0-9_]{5,}j{3,}$/iu.test(displayedNick(player.nick)))
  const wrappedNicks = squadron.map(wrappedNickname).filter((nick) => nick !== null)
  const unambiguousWrapped = wrappedNicks.filter(({ player, inner, kana }) =>
    !wrappedNicks.some((other) => other.player.userId !== player.userId && other.inner === inner && other.kana === kana)
    && !squadron.some((other) => other.userId !== player.userId && other.chars.join('') === inner + kana))
  const { tagStart, tagEnd, textHeight, taggedRows } = alignment
  const revisited = readings.map((reading) => reading.map((row, index) =>
    split.enemyRows[index] && !conflicting.has(index) ? { words: [] } : row))
  matchRows(revisited, squadron.filter((player) => !taken.has(player.userId))).forEach((row, index) => {
    const conflictIndex = conflicting.get(index)
    if (conflictIndex !== undefined) {
      const current = split.enemies[conflictIndex]!
      const currentNick = foldForMatch(displayedNick(current.nick))
      const better = row.filter((match) => !taken.has(match.userId) && match.complete && match.endsWord && match.distance === 0
        && inTaggedNickColumn(match.left, alignment)
        && ((foldForMatch(displayedNick(match.nick)) === currentNick && Math.abs(match.x - current.x) <= textHeight)
          || (current.x < tagEnd - 0.5 * textHeight && match.rawCaseInsensitiveDistance === 0)))
      if (better.length === 1) {
        const match = better[0]!
        split.enemies[conflictIndex] = strip(match)
        taken.add(match.userId)
      }
      return
    }
    if (split.enemyRows[index]) return
    const candidates = row.filter((match) => {
      if (!match.complete || !match.endsWord || match.distance !== 0) return false
      if (taggedRows[index]) {
        return match.rawCaseInsensitiveDistance === 0 && inTaggedNickColumn(match.left, alignment)
      }
      // With the tag absent, require more nickname text and allow frame strokes near its start.
      return !match.exactOnly && match.weight >= 5 && match.rawDistance <= 2
        && match.left >= tagStart - 2 * textHeight && match.left <= tagStart + textHeight
    })
    let match = candidates.length === 1 ? strip(candidates[0]!) : null
    if (candidates.length === 0 && taggedRows[index]) {
      match = recoverLiteralEnemy(revisited, index, unambiguousLiterals.filter((player) => !taken.has(player.userId)), alignment)
      if (!match && strokeNicks.length > 0) {
        match = recoverStrokeEnemy(revisited, index, strokeNicks, alignment)
        if (match && taken.has(match.userId)) match = null
      }
    }
    if (candidates.length === 0 && !match && unambiguousWrapped.length > 0) {
      match = recoverWrappedEnemy(revisited, index, unambiguousWrapped.filter(({ player }) => !taken.has(player.userId)), alignment)
    }
    if (!match || taken.has(match.userId)) return
    split.enemies.push(match)
    split.enemyRows[index] = true
    taken.add(match.userId)
  })
}

const WIDE_GAP = /(?<=[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]) (?=[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}])/gu

/**
 * Text right of the split in rows where no enemy was found, from the reading
 * with the most confident words there: shown as "not recognised". A word
 * counts by its middle: the split lies between the finds' middles, inside the
 * enemy tags, and a nick shown without one (the anonymiser's "Makar8940")
 * starts left of it. The enemy tag goes (the split may fall before or after
 * it), and so do the spaces the Chinese passes put between characters.
 */
export function unreadEnemyRows(readings: readonly (readonly OcrRow[])[], split: TeamSplit): { row: number; text: string }[] {
  const out: { row: number; text: string }[] = []
  if (split.splitX === null) return out
  const cut = split.splitX
  const tag = split.enemyTag
  const isTag = (text: string): boolean => {
    const chars = [...foldForMatch(text)]
    return tag !== null && chars.length > 0 && chars.length <= tag.length + TAG_GAP_CHARS && tagJustBefore(tag, [...chars, ' '])
  }
  split.enemyRows.forEach((found, index) => {
    if (found) return
    let best: { text: string; confidence: number } | null = null
    for (const reading of readings) {
      const words = (reading[index]?.words ?? []).filter((word) => (word.x0 + word.x1) / 2 >= cut && !isScoreWord(word.text))
      while (words.length > 0 && isTag(words[0]!.text)) words.shift()
      if (words.length === 0) continue
      const confidence = words.reduce((sum, word) => sum + word.confidence, 0) / words.length
      if (!best || confidence > best.confidence) best = { text: words.map((word) => word.text).join(' ').replace(WIDE_GAP, '').slice(0, 60), confidence }
    }
    if (best) out.push({ row: index, text: best.text })
  })
  return out
}
