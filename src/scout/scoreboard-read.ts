/**
 * Reads a scoreboard screenshot end to end (worker side): table rows
 * (scoreboard-image.ts) → Tesseract passes (ocr.ts) → known players and
 * teams (nick-match.ts) → the flags above the table (flags.ts) and the
 * enemy rows' icons (row-icons.ts) and numbers (scoreboard-columns.ts). The
 * test set and its scores:
 * `npm run scout:images`.
 */

import { readScoreboardFlags, tableMiddle, type FlagTemplatePack, type ScoreboardFlags } from './flags.js'
import { readEnemyRowIcons, type RowIcon } from './row-icons.js'
import { readEnemyColumns, type RowColumns } from './scoreboard-columns.js'
import { decodeImage, encodePgm, findScoreboardRows, scoreboardSheet } from './scoreboard-image.js'
import { parseTesseractTsv, runTesseract, OCR_PASSES } from './ocr.js'
import { readScoreboardMission } from './mission-ocr.js'
import {
  indexPlayers, matchRows, recoverAlignedEnemies, splitTeams, unreadEnemyRows,
  type IndexedPlayer, type KnownPlayer, type NickMatch,
} from './nick-match.js'
import { enemyNickSheet, findEnemyTagAlignment, readEnemyNickRetries, readShortEnemyNickname } from './nick-retry.js'

export interface ScoreboardReadResult {
  /** no-table — no evenly spaced rows; one-side — one team read, its side unknown; no-players — nobody known. */
  status: 'ok' | 'no-table' | 'one-side' | 'no-players'
  rows: number
  /** OCR_PASSES order, then successful crop retries in that order, for the saved record. */
  ocrRows: string[][]
  enemies: NickMatch[]
  allies: NickMatch[]
  oneSide: NickMatch[]
  /** OCR text of enemy rows nobody was recognised in. */
  unread: string[]
  /** Their rows (`unread` order). */
  unreadRows: number[]
  /** The teams' flags above the table; null — not read (no templates, no line, or one team). */
  flags: ScoreboardFlags | null
  /** Per row, the icon of a player not in a vehicle on the enemy side; null — none; the whole null — the icon column not in the picture, or one team. */
  enemyIcons: (RowIcon | null)[] | null
  /** Per row, the enemy side's numbers (null — a cell not read); the whole null — the columns are not in the picture. */
  enemyColumns: (RowColumns | null)[] | null
  /** Header candidates from the top left of the full scoreboard. */
  missionLines?: readonly string[]
  ms: { layout: number; ocr: number; match: number; flags: number; columns: number }
}

/** `flags.icons` — the flags vehicles show (the vehicle dictionary's trees and operators); null — every template. */
export async function readScoreboard(
  bytes: Uint8Array,
  candidates: readonly IndexedPlayer[] | (() => readonly IndexedPlayer[]),
  tesseract: readonly string[] = ['tesseract'],
  flags: { pack: FlagTemplatePack; icons: ReadonlySet<string> | null } | null = null,
): Promise<ScoreboardReadResult> {
  const started = performance.now()
  const image = decodeImage(bytes)
  const layout = findScoreboardRows(image)
  const ms = { layout: performance.now() - started, ocr: 0, match: 0, flags: 0, columns: 0 }
  const empty = { ocrRows: [], enemies: [], allies: [], oneSide: [], unread: [], unreadRows: [], flags: null, enemyIcons: null, enemyColumns: null }
  if (!layout) return { status: 'no-table', rows: 0, ...empty, ms }
  const sheet = scoreboardSheet(image, layout)
  const ocrStarted = performance.now()
  const pgm = encodePgm(sheet)
  const handoffs = typeof candidates === 'function' ? OCR_PASSES.map(() => Promise.withResolvers<void>()) : []
  const ocr = Promise.all(OCR_PASSES.map(async (languages, pass) => parseTesseractTsv(
    await runTesseract(pgm, languages, tesseract, undefined, undefined, handoffs[pass]?.resolve), sheet,
  ))).finally(() => { ms.ocr = performance.now() - ocrStarted })
  // Give the child processes the whole image before the synchronous SQLite read.
  const index = typeof candidates === 'function' ? Promise.all(handoffs.map(handoff => handoff.promise)).then(candidates) : candidates
  const [readings, players] = await Promise.all([ocr, index])
  const matchStarted = performance.now()
  const split = splitTeams(matchRows(readings, players))
  const middle = tableMiddle(split.allyEdge, layout)
  const alignment = findEnemyTagAlignment(layout, readings, split, middle)
  ms.match = performance.now() - matchStarted
  // Keep the measured full-row scale. The nickname retry can use a larger scale.
  const needsRetry = alignment !== null && split.enemyRows.some((found) => !found)
  const retrySource = needsRetry && layout.textHeight < 42 / 4 ? scoreboardSheet(image, layout, 6) : sheet
  const retrySheet = needsRetry ? enemyNickSheet(retrySource, layout, split.enemyRows, middle, alignment) : null
  if (retrySheet) {
    const retryStarted = performance.now()
    const retries = await readEnemyNickRetries(retrySheet, readings, tesseract)
    ms.ocr += performance.now() - retryStarted
    if (retries.length > 0) {
      const retryMatchStarted = performance.now()
      readings.push(...retries)
      const retried = splitTeams(matchRows(readings, players))
      const taken = new Set([...split.enemies, ...split.allies].map((match) => match.userId))
      for (const match of retried.enemies) {
        if (split.enemyRows[match.row] || taken.has(match.userId)) continue
        split.enemies.push(match)
        split.enemyRows[match.row] = true
        taken.add(match.userId)
      }
      ms.match += performance.now() - retryMatchStarted
    }
  }
  if (alignment) {
    const reviewStarted = performance.now()
    recoverAlignedEnemies(readings, players, split, alignment)
    ms.match += performance.now() - reviewStarted
    if (retrySheet) {
      const retryStarted = performance.now()
      const result = await readShortEnemyNickname(retrySource, readings, players, split, alignment, tesseract)
      ms.ocr += performance.now() - retryStarted
      if (result) {
        split.enemies.push(result.match)
        split.enemyRows[result.match.row] = true
        readings.push(layout.rows.map((_, row) => ({ words: row === result.match.row ? result.words : [] })))
      }
    }
    split.enemies.sort((a, b) => a.row - b.row)
  }
  const ocrRows = layout.rows.map((_, index) => readings.map((reading) => reading[index]!.words.map((word) => word.text).join(' ')))
  const base = { rows: layout.rows.length, ocrRows, enemies: split.enemies, allies: split.allies, oneSide: split.oneSide, ms }
  if (split.splitX === null) {
    return { status: split.oneSide.length > 0 ? 'one-side' : 'no-players', unread: [], unreadRows: [], flags: null, enemyIcons: null, enemyColumns: null, ...base }
  }
  const flagsStarted = performance.now()
  const read = flags ? readScoreboardFlags(image, layout, flags.pack, middle, flags.icons) : null
  const enemyIcons = readEnemyRowIcons(image, layout, middle)
  ms.flags = performance.now() - flagsStarted
  const columnsStarted = performance.now()
  const [enemyColumns, missionLines] = await Promise.all([
    readEnemyColumns(image, layout, middle, tesseract).catch((error: unknown) => {
      // The reply still comes without the kill columns.
      console.warn('[scout] reading the enemy columns failed:', error)
      return null
    }).finally(() => { ms.columns = performance.now() - columnsStarted }),
    readScoreboardMission(image, layout, tesseract).catch(() => []),
  ])
  const unread = unreadEnemyRows(readings, split)
  return { status: 'ok', unread: unread.map((row) => row.text), unreadRows: unread.map((row) => row.row), flags: read, enemyIcons, enemyColumns, missionLines, ...base }
}

const CANDIDATE_TTL_MS = 10 * 60_000
let candidates: { key: string; builtAt: number; index: IndexedPlayer[] } | null = null

/** The matcher's index of known players, rebuilt at most every 10 minutes per worker. */
export function candidateIndex(key: string, load: () => KnownPlayer[]): IndexedPlayer[] {
  if (candidates && candidates.key === key && Date.now() - candidates.builtAt < CANDIDATE_TTL_MS) return candidates.index
  candidates = { key, builtAt: Date.now(), index: indexPlayers(load()) }
  return candidates.index
}
