import { scoutMissionHeader } from './mission-context.js'
import { runTesseract } from './ocr.js'
import { encodePgm, scoreboardSheet, type RgbaImage, type ScoreboardRows } from './scoreboard-image.js'

const MISSION_OCR_TIMEOUT_MS = 3_500

/** The full Tab puts the mission below the profile bar, far above the player rows. */
function missionCrop(image: RgbaImage, layout: ScoreboardRows): RgbaImage | null {
  const first = layout.rows[0]
  if (!first || first.y0 < 8 * layout.textHeight) return null
  const left = Math.round(image.width * 0.023)
  const right = Math.round(image.width * 0.54)
  const top = Math.round(image.height * 0.042)
  const bottom = Math.min(Math.round(image.height * 0.17), first.y0 - 2 * layout.textHeight)
  if (right <= left || bottom <= top) return null

  const width = right - left
  const height = bottom - top
  const data = new Uint8Array(width * height * 4)
  for (let y = top; y < bottom; y += 1) {
    data.set(image.data.subarray((y * image.width + left) * 4, (y * image.width + right) * 4), (y - top) * width * 4)
  }
  return { width, height, data }
}

/** TSV groups words by line. The crop includes the mission, weather, and clock. */
function missionLines(tsv: string): string[] {
  const lines = new Map<string, string[]>()
  for (const row of tsv.split('\n')) {
    const cells = row.split('\t')
    if (cells[0] !== '5' || cells.length < 12) continue
    const word = cells.slice(11).join('\t').trim()
    if (!word) continue
    const key = cells.slice(1, 5).join('/')
    const words = lines.get(key) ?? []
    words.push(word)
    lines.set(key, words)
  }
  return [...new Set([...lines.values()].flatMap(words => scoutMissionHeader(words.join(' ')) ?? []))]
}

/** Mission evidence is optional, including for a screenshot cropped to the table. */
export async function readScoreboardMission(
  image: RgbaImage,
  layout: ScoreboardRows,
  tesseract: readonly string[] = ['tesseract'],
): Promise<readonly string[]> {
  const crop = missionCrop(image, layout)
  if (!crop) return []

  const sheet = scoreboardSheet(crop, { rows: [{ y0: 0, y1: crop.height }], textHeight: layout.textHeight })
  try {
    const tsv = await runTesseract(encodePgm(sheet), 'rus+eng', tesseract, ['--psm', '6'], MISSION_OCR_TIMEOUT_MS)
    return missionLines(tsv)
  } catch {
    return []
  }
}
