import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readScoreboardMission } from './mission-ocr.js'
import type { RgbaImage, ScoreboardRows } from './scoreboard-image.js'

const image: RgbaImage = { width: 640, height: 400, data: new Uint8Array(640 * 400 * 4) }
const full: ScoreboardRows = { textHeight: 10, rows: [{ y0: 120, y1: 130 }] }

const fakeRows = [
  ['Realistic', 'Battles,', '[Conquest', '#2]', 'Poland', '(No', 'Respawn)', 'Overlay'],
  ['Time', 'left:', '24:55'],
]
const header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext'
const tsv = [header, ...fakeRows.flatMap((words, y) => words.map((word, x) =>
  [5, 1, 1, 1, y + 1, x + 1, x * 20, y * 15, 15, 10, 90, word].join('\t')))].join('\n')
const fakeTesseract = [process.execPath, '-e', `process.stdin.resume();process.stdin.once('end',()=>process.stdout.write(${JSON.stringify(tsv)}))`, '--']

test('retains the mission line from the scoreboard header crop', async () => {
  assert.deepEqual(await readScoreboardMission(image, full, fakeTesseract), ['[Conquest #2] Poland'])
})

test('the mission header is optional for a table crop or an unavailable OCR binary', async () => {
  const cropped = { ...full, rows: [{ y0: 25, y1: 35 }] }
  assert.deepEqual(await readScoreboardMission(image, cropped, fakeTesseract), [])
  assert.deepEqual(await readScoreboardMission(image, full, ['wtbot-test-nonexistent-tesseract']), [])
})
