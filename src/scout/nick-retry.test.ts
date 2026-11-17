import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { enemyNickSheet, readEnemyNickRetries, restoreNickReading } from './nick-retry.js'
import { indexPlayers, matchRows, splitTeams, type TeamSplit } from './nick-match.js'
import { OCR_PASSES, type OcrRow } from './ocr.js'
import { scoreboardSheet, type ScoreboardRows, type ScoreboardSheet } from './scoreboard-image.js'

const word = (text: string, x0: number, x1: number) => ({ text, x0, x1, confidence: 90 })
const layout: ScoreboardRows = { textHeight: 10, rows: Array.from({ length: 8 }, (_, row) => ({ y0: row * 32, y1: row * 32 + 10 })) }
const sheet: ScoreboardSheet = {
  width: 1600, height: 320, scale: 2, pixels: new Uint8Array(1600 * 320).fill(200),
  rowSpans: layout.rows.map((_, row) => ({ top: row * 40, bottom: row * 40 + 30 })),
}
const readings: OcrRow[] = layout.rows.map(() => ({ words: [word('=WOLF=', 300, 340), word('Sunset_R', 344, 400)] }))
const split: TeamSplit = {
  allies: [], enemies: [], splitX: 300, allyEdge: 240, enemyRows: [true, true, true, false, false, false, false, false],
  oneSide: [], enemyTag: ['w', 'o', 'i', 'f'],
}

test('unread nick crops use the shared tag edge and preserve the full width of tagless nicks', () => {
  const rows = readings.map((row) => ({ words: [...row.words] }))
  rows[4] = { words: [word('Abraham5625', 302, 410)] }
  rows[5] = { words: [word('DeutscherKartoffelweitwurf', 285, 455)] }
  const retry = enemyNickSheet(sheet, layout, [rows], split, 280)
  assert.ok(retry)
  assert.deepEqual(retry.cuts.slice(0, 6), [null, null, null, 340, 270, 270])
  assert.equal(retry.origins[3], 340 - 42 / sheet.scale)
  assert.ok(retry.width < sheet.width)
  assert.ok(retry.pixels.slice(0, retry.width * 30).every((pixel) => pixel === 255), 'recognised rows stay blank')
  const left = retry.cuts[3]! * sheet.scale
  assert.equal(retry.pixels[retry.rowSpans[3]!.top * retry.width + 42], sheet.pixels[retry.rowSpans[3]!.top * sheet.width + left])
})

test('five models reading only one tag do not establish a shared tag edge', () => {
  const rows = layout.rows.map((_, row) => ({ words: row === 0 ? readings[0]!.words : [] }))
  assert.equal(enemyNickSheet(sheet, layout, Array.from({ length: 5 }, () => rows), split, 280), null)
  assert.equal(enemyNickSheet(sheet, layout, [readings], { ...split, splitX: null }, 280), null)
  assert.equal(enemyNickSheet(sheet, layout, [readings], { ...split, enemyRows: layout.rows.map(() => true) }, 280), null)
})

test('restored crop coordinates keep tag evidence so a short nick can be matched', () => {
  const retry = enemyNickSheet(sheet, layout, [readings], split, 280)!
  const cropped = layout.rows.map((_, row) => ({ words: row === 3 ? [word('KATY', 344 - retry.origins[3]!, 370 - retry.origins[3]!)] : [] }))
  const restored = restoreNickReading(cropped, readings, retry)
  assert.deepEqual(restored[0], { words: [] })
  assert.deepEqual(restored[3]!.words, [readings[3]!.words[0], word('KATY', 344, 370)])
  const matches = matchRows([restored], indexPlayers([{ userId: '1', nick: 'KATY', clanTag: '=WOLF=' }]))
  assert.deepEqual(matches[3]!.map((match) => [match.nick, match.tagSeen]), [['KATY', true]])
  assert.equal(splitTeams(matches).oneSide[0]?.nick, 'KATY')
})

test('two-character CJK nicks are indexed and matched as whole names in their team column', () => {
  const known = indexPlayers([
    { userId: '1', nick: 'F ツ', clanTag: '=WOLF=' },
    { userId: '2', nick: 'AllyNumberOne', clanTag: '=ALLY=' },
    { userId: '3', nick: 'AllyNumberTwo', clanTag: '=ALLY=' },
    { userId: '4', nick: 'EnemyNumberOne', clanTag: '=WOLF=' },
    { userId: '5', nick: 'EnemyNumberTwo', clanTag: '=WOLF=' },
    { userId: '6', nick: 'FY', clanTag: '=WOLF=' },
  ])
  assert.ok(known.some((player) => player.nick === 'F ツ'))
  assert.ok(!known.some((player) => player.nick === 'FY'), 'Latin score-like patterns stay excluded')
  const rows = [
    { words: [word('=ALLY=', 40, 80), word('AllyNumberOne', 85, 200), word('=WOLF=', 300, 340), word('EnemyNumberOne', 344, 459)] },
    { words: [word('=ALLY=', 40, 80), word('AllyNumberTwo', 85, 200), word('=WOLF=', 300, 340), word('EnemyNumberTwo', 344, 459)] },
    { words: [word('F', 344, 350), word('ツ', 354, 364)] },
    { words: [word('FツLongUnknown', 344, 450)] },
    { words: [word('F', 344, 350), word('ツ', 354, 364), word('LongUnknown', 368, 450)] },
    { words: [word('Fツ', 600, 620)] },
  ]
  const found = splitTeams(matchRows([rows], known))
  assert.deepEqual(found.enemies.map((match) => [match.nick, match.row]), [['EnemyNumberOne', 0], ['EnemyNumberTwo', 1], ['F ツ', 2]])
})

test('tiny source text reaches the OCR target within the sixfold scale limit', () => {
  const image = { width: 40, height: 20, data: new Uint8Array(40 * 20 * 4).fill(30) }
  const rows = { textHeight: 7, rows: [{ y0: 5, y1: 12 }] }
  assert.equal(scoreboardSheet(image, rows).scale, 4)
  const scaled = scoreboardSheet(image, rows, 6)
  assert.equal(scaled.scale, 6)
  assert.equal(scaled.width, 240)
})

test('retry models start together, remain bounded and preserve successful passes on partial failure', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wtbot-nick-retry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const warnings: unknown[][] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args))
  const fake = path.join(dir, 'ocr.mjs')
  writeFileSync(fake, `
    import { appendFileSync, readFileSync } from 'node:fs';
    const [events, fail] = process.argv.slice(2);
    const language = process.argv[process.argv.indexOf('-l') + 1];
    for await (const chunk of process.stdin) {}
    appendFileSync(events, 'start\\n');
    const until = Date.now() + 5000;
    // A barrier verifies that every model starts before any result is required.
    while (readFileSync(events, 'utf8').split('start').length - 1 < ${OCR_PASSES.length}) {
      if (Date.now() > until) process.exit(2);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    appendFileSync(events, 'finish\\n');
    if (fail === 'all' || language === fail) process.exit(1);
    process.stdout.write('level\\tpage_num\\tblock_num\\tpar_num\\tline_num\\tword_num\\tleft\\ttop\\twidth\\theight\\tconf\\ttext\\n'
      + '5\\t1\\t1\\t1\\t1\\t1\\t50\\t122\\t52\\t20\\t90\\tKATY\\n');
  `)
  const retry = enemyNickSheet(sheet, layout, [readings], split, 280)!
  const initial = OCR_PASSES.map(() => readings)
  const partialEvents = path.join(dir, 'partial.log')
  const partial = await readEnemyNickRetries(retry, initial, [process.execPath, fake, partialEvents, 'rus'])
  assert.equal(partial.length, OCR_PASSES.length - 1)
  assert.ok(partial.every((rows) => rows[3]!.words.at(-1)?.text === 'KATY'))
  const events = readFileSync(partialEvents, 'utf8').trim().split('\n')
  assert.deepEqual(events.slice(0, OCR_PASSES.length), OCR_PASSES.map(() => 'start'))
  assert.equal(events.filter((event) => event === 'start').length, OCR_PASSES.length)
  assert.equal(events.filter((event) => event === 'finish').length, OCR_PASSES.length)
  const failed = await readEnemyNickRetries(retry, initial, [process.execPath, fake, path.join(dir, 'failed.log'), 'all'])
  assert.deepEqual(failed, [])
  assert.equal(warnings.length, 2)
})
