/** A second OCR sheet for unread enemy nicks, separated from rank icons and scores. */
import { approximateFind, foldForMatch, type TeamSplit } from './nick-match.js'
import { OCR_PASSES, parseTesseractTsv, runTesseract, type OcrRow } from './ocr.js'
import { encodePgm, type ScoreboardRows, type ScoreboardSheet } from './scoreboard-image.js'

export interface NickRetrySheet extends ScoreboardSheet {
  /** Source x of sheet x=0, per row; null for rows not retried. */
  origins: (number | null)[]
  /** Source x before which the original reading is retained. */
  cuts: (number | null)[]
}

const median = (xs: readonly number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!

/**
 * Visible enemy tags end at the same x. Require agreement from distinct rows,
 * then crop just after the tag. A row without a tag keeps the wider area:
 * anonymiser names and long nicks start where the tag would have been.
 */
export function enemyNickSheet(
  sheet: ScoreboardSheet,
  layout: ScoreboardRows,
  readings: readonly (readonly OcrRow[])[],
  split: TeamSplit,
  middle: number | null,
): NickRetrySheet | null {
  if (split.splitX === null || !split.enemyTag || split.enemyRows.every(Boolean)) return null
  const cut = split.splitX
  const tag = split.enemyTag
  if (tag.length < 2) return null
  const th = layout.textHeight
  const hits = layout.rows.map((_, row) => readings.flatMap((reading) => (reading[row]?.words ?? []).flatMap((word) => {
    const chars = [...foldForMatch(word.text)]
    if (chars.length < tag.length || chars.length > tag.length + 4) return []
    const hit = approximateFind(tag, chars)
    if (hit.distance > (tag.length >= 4 ? 1 : 0)) return []
    const end = word.x0 + (word.x1 - word.x0) * hit.end / chars.length
    const start = word.x0 + (word.x1 - word.x0) * hit.start / chars.length
    if (end < cut - 4 * th || end > cut + 10 * th || (middle !== null && start < middle)) return []
    return [{ start, end }]
  })))
  // One vote per row: five models reading one tag are not five independent rows.
  const ends = hits.flatMap((row, index) => row.map((hit) => ({ ...hit, row: index })))
  let agreed: typeof ends = []
  for (const hit of ends) {
    const near = ends.filter((other) => Math.abs(other.end - hit.end) <= th * 0.6)
    if (new Set(near.map((other) => other.row)).size > new Set(agreed.map((other) => other.row)).size) agreed = near
  }
  const votes = [...new Set(agreed.map((hit) => hit.row))].map((row) => median(agreed.filter((hit) => hit.row === row).map((hit) => hit.end)))
  if (votes.length < 3) return null
  const edge = median(votes)
  const start = median(agreed.map((hit) => hit.start))
  const pitch = (layout.rows.at(-1)!.y0 - layout.rows[0]!.y0) / (layout.rows.length - 1)
  const right = Math.min(sheet.width, Math.round((middle === null ? edge + 24 * th : middle + 12 * pitch) * sheet.scale))
  const cuts = hits.map((row, index) => split.enemyRows[index] ? null
    : Math.max(0, Math.floor(row.some((hit) => Math.abs(hit.end - edge) <= th) ? edge : Math.min(start - 3 * th, middle ?? start - 3 * th))))
  const lefts = cuts.map((cut) => cut === null ? null : Math.round(cut * sheet.scale))
  const widths = lefts.map((left) => left === null ? 0 : Math.max(0, right - left))
  const margin = 42
  const width = Math.max(...widths) + 2 * margin
  if (width <= 2 * margin || width * sheet.height > 40_000_000) return null
  const pixels = new Uint8Array(width * sheet.height).fill(255)
  const origins = lefts.map((left, row) => left === null || widths[row] === 0 ? null : (left - margin) / sheet.scale)
  sheet.rowSpans.forEach((span, row) => {
    const left = lefts[row]
    if (left === null || left === undefined || widths[row] === 0) return
    for (let y = span.top; y < span.bottom; y += 1) {
      pixels.set(sheet.pixels.subarray(y * sheet.width + left, y * sheet.width + right), y * width + margin)
    }
  })
  return { width, height: sheet.height, pixels, scale: sheet.scale, rowSpans: sheet.rowSpans, origins, cuts }
}

/** Restore source coordinates and the original tag evidence before matching. */
export function restoreNickReading(rows: readonly OcrRow[], original: readonly OcrRow[], sheet: NickRetrySheet): OcrRow[] {
  return rows.map((row, index) => {
    const origin = sheet.origins[index]
    const cut = sheet.cuts[index]
    if (origin === null || origin === undefined || cut === null || cut === undefined) return { words: [] }
    return { words: [
      ...(original[index]?.words ?? []).filter((word) => word.x1 <= cut),
      ...row.words.map((word) => ({ ...word, x0: word.x0 + origin, x1: word.x1 + origin })),
    ] }
  })
}

/** One bounded wave of the existing models; a failed retry leaves the first reading usable. */
export async function readEnemyNickRetries(sheet: NickRetrySheet, readings: readonly (readonly OcrRow[])[], command: readonly string[]): Promise<OcrRow[][]> {
  const pgm = encodePgm(sheet)
  const attempts = await Promise.allSettled(OCR_PASSES.map(async (language, pass) => restoreNickReading(
    parseTesseractTsv(await runTesseract(pgm, language, command), sheet), readings[pass]!, sheet,
  )))
  const failed = attempts.find((attempt) => attempt.status === 'rejected')
  if (failed?.status === 'rejected') console.warn('[scout] retrying the enemy nicknames failed:', failed.reason)
  return attempts.flatMap((attempt) => attempt.status === 'fulfilled' ? [attempt.value] : [])
}
