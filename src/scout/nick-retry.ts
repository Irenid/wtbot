/** A second OCR sheet for unread enemy nicks, separated from rank icons and scores. */
import {
  approximateFind, displayedNick, foldForMatch, squadronCore,
  type EnemyTagAlignment, type IndexedPlayer, type NickMatch, type TeamSplit,
} from './nick-match.js'
import { OCR_PASSES, parseTesseractTsv, runTesseract, type OcrRow } from './ocr.js'
import { encodePgm, type ScoreboardRows, type ScoreboardSheet } from './scoreboard-image.js'

export interface NickRetrySheet extends ScoreboardSheet {
  /** Source x of sheet x=0, per row; null for rows not retried. */
  origins: (number | null)[]
  /** Source x before which the original reading is retained. */
  cuts: (number | null)[]
  alignment: EnemyTagAlignment
}

const median = (xs: readonly number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!
const MIN_TAG_ROWS = 3

/** Visible enemy tags end at the same x. Require agreement from distinct rows. */
export function findEnemyTagAlignment(
  layout: ScoreboardRows,
  readings: readonly (readonly OcrRow[])[],
  split: TeamSplit,
  middle: number | null,
): EnemyTagAlignment | null {
  if (split.splitX === null || !split.enemyTag) return null
  const cut = split.splitX
  const tag = split.enemyTag
  if (tag.length < 2) return null
  const th = layout.textHeight
  const hits = layout.rows.map((_, row) => readings.flatMap((reading) => (reading[row]?.words ?? []).flatMap((word) => {
    if (word.x1 < cut - 4 * th || word.x0 > cut + 10 * th || (middle !== null && word.x1 < middle)) return []
    const chars = [...foldForMatch(word.text)]
    if (chars.length < tag.length || chars.length > tag.length + 4) return []
    const hit = approximateFind(tag, chars)
    if (hit.distance > (tag.length >= 4 ? 1 : 0)) return []
    const end = word.x0 + (word.x1 - word.x0) * hit.end / chars.length
    const start = word.x0 + (word.x1 - word.x0) * hit.start / chars.length
    if (end < cut - 4 * th || end > cut + 10 * th || (middle !== null && start < middle)) return []
    return [{ start, end, distance: hit.distance }]
  })))
  // One vote per row: five models reading one tag are not five independent rows.
  const ends = hits.flatMap((row, index) => row.map((hit) => ({ ...hit, row: index })))
  let agreed: typeof ends = []
  for (const hit of ends) {
    const near = ends.filter((other) => Math.abs(other.end - hit.end) <= th * 0.6)
    if (new Set(near.map((other) => other.row)).size > new Set(agreed.map((other) => other.row)).size) agreed = near
  }
  const votes = [...new Set(agreed.map((hit) => hit.row))].map((row) => median(agreed.filter((hit) => hit.row === row).map((hit) => hit.end)))
  if (votes.length < MIN_TAG_ROWS) return null
  const edge = median(votes)
  const start = median(agreed.map((hit) => hit.start))
  const aligned = hits.map((row) => row.filter((hit) => Math.abs(hit.end - edge) <= th))
  return {
    tagStart: start,
    tagEnd: edge,
    textHeight: th,
    taggedRows: aligned.map((row) => row.length > 0),
    exactTaggedRows: aligned.map((row) => row.some((hit) => hit.distance === 0)),
  }
}

/** Crop after the voted tag edge. Rows without a visible tag keep the wider area. */
export function enemyNickSheet(
  sheet: ScoreboardSheet,
  layout: ScoreboardRows,
  enemyRows: readonly boolean[],
  middle: number | null,
  alignment: EnemyTagAlignment,
): NickRetrySheet | null {
  if (enemyRows.every(Boolean)) return null
  const { tagStart: start, tagEnd: edge, textHeight: th, taggedRows } = alignment
  const pitch = (layout.rows.at(-1)!.y0 - layout.rows[0]!.y0) / (layout.rows.length - 1)
  const right = Math.min(sheet.width, Math.round((middle === null ? edge + 24 * th : middle + 12 * pitch) * sheet.scale))
  const taglessCut = Math.min(start - 3 * th, middle ?? start - 3 * th)
  const cuts = taggedRows.map((tagged, index) => enemyRows[index] ? null
    : Math.max(0, Math.floor(tagged ? edge : taglessCut)))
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
  return {
    width, height: sheet.height, pixels, scale: sheet.scale, rowSpans: sheet.rowSpans, origins, cuts,
    alignment,
  }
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

const SHORT_LINE_TIMEOUT_MS = 2_000
const SHORT_LINE_MODELS = [
  { language: 'jpn', script: /[\p{Script=Katakana}\p{Script=Hiragana}]/u, inset: 1.1, minConfidence: 40 },
  { language: 'rus', script: /\p{Script=Cyrillic}/u, inset: 0.6, minConfidence: 20 },
] as const

const shortLiteral = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/\s/gu, '').replaceAll('ё', 'е')
const shortCore = (text: string): string => text.replace(/[^\p{L}\p{N}]/gu, '')

/** A compact nickname can be read as a single line once partial glyphs identify its script and column. */
export async function readShortEnemyNickname(
  source: ScoreboardSheet,
  readings: readonly (readonly OcrRow[])[],
  players: readonly IndexedPlayer[],
  split: TeamSplit,
  alignment: EnemyTagAlignment,
  command: readonly string[],
): Promise<{ match: NickMatch; words: OcrRow['words'] } | null> {
  const { enemySquadron } = split
  if (enemySquadron === null || split.enemyRows.every(Boolean)) return null
  const { taggedRows, exactTaggedRows, tagEnd, textHeight } = alignment
  if (exactTaggedRows.filter(Boolean).length < MIN_TAG_ROWS) return null
  const squadron = players.filter((player) => player.chars.length >= 2 && player.chars.length <= 3
    && squadronCore(player.clanTag) === enemySquadron)
  for (const model of SHORT_LINE_MODELS) {
    const names = squadron.flatMap((player) => {
      const literal = shortLiteral(displayedNick(player.nick))
      return model.script.test(literal) ? [{ player, literal, core: shortCore(literal) }] : []
    })
    if (names.length === 0) continue
    const original = readings[OCR_PASSES.indexOf(model.language)]
    let supported: typeof names = []
    const row = split.enemyRows.findIndex((found, index) => {
      if (found || !taggedRows[index]) return false
      const glyphs = (original?.[index]?.words ?? []).flatMap((word) => {
        if (word.confidence < model.minConfidence || word.x0 < tagEnd || word.x1 > tagEnd + 6 * textHeight) return []
        const text = shortCore(shortLiteral(word.text))
        return text.length <= 3 && model.script.test(text) ? [text] : []
      })
      supported = names.filter(({ core }) => glyphs.some((text) => core.includes(text)))
      return supported.length > 0
    })
    if (row < 0) continue

    const left = Math.max(0, Math.round((tagEnd + model.inset * textHeight) * source.scale))
    const right = Math.min(source.width, left + Math.round(15 * textHeight * source.scale))
    if (right <= left) return null
    const span = source.rowSpans[row]!
    const margin = 18
    const width = right - left + 2 * margin
    const height = span.bottom - span.top + 2 * margin
    const pixels = new Uint8Array(width * height).fill(255)
    for (let y = span.top; y < span.bottom; y += 1) {
      pixels.set(source.pixels.subarray(y * source.width + left, y * source.width + right), (y - span.top + margin) * width + margin)
    }
    const pgm = encodePgm({ width, height, pixels })
    const tsv = await runTesseract(pgm, model.language, command, ['--psm', '7'], SHORT_LINE_TIMEOUT_MS).catch(() => '')
    const words = parseTesseractTsv(tsv, { scale: source.scale, rowSpans: [{ top: margin, bottom: height - margin }] })[0]!.words
    if (words.length === 0 || words.some((word) => word.confidence < 40)) return null
    const literal = shortLiteral(words.map((word) => word.text).join(''))
    const exact = names.filter((name) => name.literal === literal)
    if (exact.length !== 1 || !supported.includes(exact[0]!)) return null
    const { player } = exact[0]!
    if ([...split.enemies, ...split.allies].some(({ userId }) => userId === player.userId)) return null
    const offset = (left - margin) / source.scale
    if (words[0]!.x0 + offset > tagEnd + 2.5 * textHeight) return null
    return {
      match: {
        userId: player.userId, nick: player.nick, clanTag: player.clanTag, row,
        x: (words[0]!.x0 + words.at(-1)!.x1) / 2 + offset, distance: 0, tagSeen: false, squadron: enemySquadron,
      },
      words: words.map((word) => ({ ...word, x0: word.x0 + offset, x1: word.x1 + offset })),
    }
  }
  return null
}
