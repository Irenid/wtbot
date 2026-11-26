import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { enemyNickSheet, findEnemyTagAlignment, readEnemyNickRetries, readShortEnemyNickname, restoreNickReading } from './nick-retry.js'
import { indexPlayers, matchRows, recoverAlignedEnemies, splitTeams, type NickMatch, type TeamSplit } from './nick-match.js'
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
  oneSide: [], enemyTag: ['w', 'o', 'i', 'f'], enemySquadron: 'wolf',
}

function retrySheet(models: readonly (readonly OcrRow[])[], teams = split) {
  const alignment = findEnemyTagAlignment(layout, models, teams, 280)
  return alignment ? enemyNickSheet(sheet, layout, teams.enemyRows, 280, alignment) : null
}

test('unread nick crops use the shared tag edge and preserve the full width of tagless nicks', () => {
  const rows = readings.map((row) => ({ words: [...row.words] }))
  rows[4] = { words: [word('Abraham5625', 302, 410)] }
  rows[5] = { words: [word('DeutscherKartoffelweitwurf', 285, 455)] }
  const retry = retrySheet([rows])
  assert.ok(retry)
  assert.deepEqual(retry.cuts.slice(0, 6), [null, null, null, 340, 270, 270])
  assert.deepEqual(retry.alignment, {
    tagStart: 300, tagEnd: 340, textHeight: 10, taggedRows: [true, true, true, true, false, false, true, true],
    exactTaggedRows: [true, true, true, true, false, false, true, true],
  })
  assert.equal(retry.origins[3], 340 - 42 / sheet.scale)
  assert.ok(retry.width < sheet.width)
  assert.ok(retry.pixels.slice(0, retry.width * 30).every((pixel) => pixel === 255), 'recognised rows stay blank')
  const left = retry.cuts[3]! * sheet.scale
  assert.equal(retry.pixels[retry.rowSpans[3]!.top * retry.width + 42], sheet.pixels[retry.rowSpans[3]!.top * sheet.width + left])
})

test('five models reading only one tag do not establish a shared tag edge', () => {
  const rows = layout.rows.map((_, row) => ({ words: row === 0 ? readings[0]!.words : [] }))
  assert.equal(retrySheet(Array.from({ length: 5 }, () => rows)), null)
  assert.equal(retrySheet([readings], { ...split, splitX: null }), null)
  assert.equal(retrySheet([readings], { ...split, enemyRows: layout.rows.map(() => true) }), null)
})

test('restored crop coordinates keep tag evidence so a short nick can be matched', () => {
  const retry = retrySheet([readings])!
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

test('aligned retry rows recover exact enemy nicks with and without a visible tag', () => {
  const allies = ['AllyNumberOne', 'AllyNumberTwo', 'AllyNumberThree']
  const enemies = ['EnemyNumberOne', 'EnemyNumberTwo', 'EnemyNumberThree']
  const known = indexPlayers([
    ...allies.map((nick) => ({ userId: nick, nick, clanTag: '=ALLY=' })),
    ...[...enemies, 'F ツ', 'Lumaメ', 'Outlier', 'Ocelotメ'].map((nick) => ({ userId: nick, nick, clanTag: '=WOLF=' })),
    { userId: 'foreign', nick: 'AeroG', clanTag: '=W0LF=' },
  ])
  const tag = word('=WOLF=', 300, 340)
  const original = [
    ...allies.map((nick, i) => ({
      words: [word('=ALLY=', 40, 80), word(nick, 85, 200), tag, word(enemies[i]!, 344, 459)],
    })),
    { words: [tag, word('YY', 344, 364)] },
    { words: [word('Lumaメ', 300, 340)] },
    { words: [word('AeroG', 300, 340)] },
    { words: [word('Outlier', 560, 620)] },
    { words: [word('Ocelot', 300, 340)] },
  ]
  const first = splitTeams(matchRows([original], known))
  assert.deepEqual(first.enemies.map((match) => match.nick), enemies)
  const retry = retrySheet([original], first)
  assert.ok(retry)
  const restored = original.map((row, index) => index === 3
    ? { words: [tag, word('F', 344, 350), word('ツ', 354, 364)] }
    : row)
  recoverAlignedEnemies([original, restored], known, first, retry.alignment)
  assert.deepEqual(first.enemies.map((match) => match.nick), [...enemies, 'F ツ', 'Lumaメ'])
  assert.deepEqual(first.enemyRows, [true, true, true, true, true, false, false, false])
})

test('exact on-screen tags settle conflicting nicks without excluding transferred players', () => {
  const indexed = indexPlayers([
    { userId: 'same1', nick: 'MOCKBA', clanTag: '=WOLF=' },
    { userId: 'same2', nick: 'PECTOPAH', clanTag: '=WOLF=' },
    { userId: 'full', nick: 'FullNickname', clanTag: '=WOLF=' },
  ])
  const tag = word('=WOLF=', 300, 340)
  const rows = readings.map((row, i) => {
    if (i === 3) return { words: [tag, word('МОСКВА', 344, 382)] }
    if (i === 4) return { words: [tag, word('NewTransfer', 344, 416)] }
    if (i === 5) return { words: [tag, word('FullNickname', 344, 417)] }
    if (i === 6) return { words: [word('=WQLF=', 300, 340), word('РЕСТОРАН', 344, 400)] }
    return row
  })
  const occupied = (row: number, nick: string, x: number): NickMatch => ({
    row, nick, x, userId: nick, clanTag: '=OLD=', squadron: 'old', distance: 0, tagSeen: false,
  })
  const teams: TeamSplit = {
    ...split,
    enemyRows: rows.map(() => true),
    enemies: [occupied(3, 'МОСКВА', 363), occupied(4, 'NewTransfer', 380),
      occupied(5, 'TagFragment', 322), occupied(6, 'РЕСТОРАН', 372)],
  }
  const alignment = findEnemyTagAlignment(layout, [rows], teams, 280)
  assert.ok(alignment)
  assert.equal(alignment.taggedRows[6], true)
  assert.equal(alignment.exactTaggedRows[6], false)
  recoverAlignedEnemies([rows], indexed, teams, alignment)
  assert.deepEqual(teams.enemies.map(({ nick }) => nick), ['MOCKBA', 'NewTransfer', 'FullNickname', 'РЕСТОРАН'])
})

test('literal nicknames require repeat readings after the tag and distinguishable separators', () => {
  const names = ['__04', '---- 28 ----', 'な', '9_____9', '9______9']
  const known = indexPlayers(names.map((nick) => ({ userId: nick, nick, clanTag: '=WOLF=' })))
  const tag = word('=WOLF=', 300, 340)
  const rows = [
    ...readings.slice(0, 3),
    { words: [tag, word('__04', 348, 380), word('0', 600, 610)] },
    { words: [tag, word('----', 350, 374), word('28', 379, 393), word('----', 397, 420)] },
    { words: [tag, word('な', 348, 360)] },
    { words: [tag, word('9_____9', 349, 414)] },
    { words: [tag, word('__04', 580, 612)] },
  ]
  const second = rows.map((row, index) => index === 5 ? { words: [tag, word('ぬ', 348, 360)] } : row)
  const first: TeamSplit = { ...split, enemies: [], enemyRows: [...split.enemyRows] }
  const retry = retrySheet([rows, second], first)
  assert.ok(retry)
  recoverAlignedEnemies([rows, second], known, first, retry.alignment)
  assert.deepEqual(first.enemies.map(({ nick, row }) => [nick, row]), [['__04', 3], ['---- 28 ----', 4]])
  recoverAlignedEnemies([rows, second, rows], known, first, retry.alignment)
  assert.deepEqual(first.enemies.at(-1)?.nick, 'な')
  assert.deepEqual(first.enemyRows, [true, true, true, true, true, true, false, false])
})

test('a run of misread J glyphs needs the same nickname prefix in another reading', () => {
  const known = indexPlayers([{ userId: '1', nick: 'RidgeRunnerJJJJ', clanTag: '=WOLF=' }])
  const tag = word('=WOLF=', 300, 340)
  const corrupt = readings.map((row, index) => index === 3 ? { words: [tag, word('RidgeRunner))))', 349, 421)] } : row)
  const corroborated = readings.map((row, index) => index === 3 ? { words: [tag, word('RidgeRunnerJ', 350, 416)] } : row)
  const first: TeamSplit = { ...split, enemies: [], enemyRows: [...split.enemyRows] }
  const retry = retrySheet([corrupt, corroborated], first)
  assert.ok(retry)
  recoverAlignedEnemies([corrupt], known, first, retry.alignment)
  assert.deepEqual(first.enemies, [])
  recoverAlignedEnemies([corrupt, corroborated], known, first, retry.alignment)
  assert.deepEqual(first.enemies.map(({ nick, row }) => [nick, row]), [['RidgeRunnerJJJJ', 3]])
})

test('mixed-script nicknames require flank glyphs and agreement between readings', () => {
  const nick = { userId: '1', nick: '亗 Мявツ 亗', clanTag: '=WOLF=' }
  const russian = readings.map((row, i) => i === 3 ? { words: [word('МявУ', 310, 338)] } : row)
  const japanese = readings.map((row, i) => i === 3 ? {
    words: [word('名', 300, 308), word('木', 310, 328), word('ツ', 331, 341), word('文', 343, 351)],
  } : row)
  const makeSplit = (): TeamSplit => ({ ...split, enemies: [], enemyRows: [...split.enemyRows] })
  const initial = makeSplit()
  const alignment = findEnemyTagAlignment(layout, [russian, japanese], initial, 280)
  assert.ok(alignment)
  assert.equal(alignment.taggedRows[3], false)
  recoverAlignedEnemies([russian], indexPlayers([nick]), initial, alignment)
  assert.deepEqual(initial.enemies, [])
  recoverAlignedEnemies([russian, japanese], indexPlayers([nick]), initial, alignment)
  assert.deepEqual(initial.enemies.map(({ userId }) => userId), ['1'])

  const competing = makeSplit()
  recoverAlignedEnemies([russian, japanese], indexPlayers([nick, { ...nick, userId: '2', nick: '文 Мявツ 文' }]), competing, alignment)
  assert.deepEqual(competing.enemies, [])
})

test('the single-line retry requires an exact scoped spelling on an unresolved tagged row', async () => {
  const nick = { userId: '1', nick: 'F ツ', clanTag: '=WOLF=' }
  const original = OCR_PASSES.map((language) => readings.map((row, index) => index === 3 && language === 'jpn'
    ? { words: [row.words[0]!, word('ツ', 355, 363)] } : row))
  const alignment = findEnemyTagAlignment(layout, original, split, 280)
  assert.ok(alignment)
  const script = `
    if (!process.argv.includes('jpn') || !process.argv.includes('7')) process.exit(1)
    for await (const chunk of process.stdin) {}
    process.stdout.write('level\\tpage_num\\tblock_num\\tpar_num\\tline_num\\tword_num\\tleft\\ttop\\twidth\\theight\\tconf\\ttext\\n'
      + '5\\t1\\t1\\t1\\t1\\t1\\t22\\t24\\t8\\t16\\t90\\tF\\n'
      + '5\\t1\\t1\\t1\\t1\\t2\\t33\\t24\\t12\\t16\\t90\\tツ\\n')
  `
  const command = [process.execPath, '--input-type=module', '-e', script, '--']
  const known = indexPlayers([nick])
  const result = await readShortEnemyNickname(sheet, original, known, split, alignment, command)
  assert.equal(result?.match.userId, '1')
  assert.equal(result?.match.row, 3)
  assert.deepEqual(result?.words.map(({ text }) => text), ['F', 'ツ'])

  const ambiguous = indexPlayers([nick, { ...nick, userId: '2', nick: 'Fツ' }])
  assert.equal(await readShortEnemyNickname(sheet, original, ambiguous, split, alignment, command), null)
  assert.equal(await readShortEnemyNickname(sheet, original, known, split, { ...alignment, exactTaggedRows: [] }, command), null)
  const fuzzy = original.map((reading) => reading.map((row, index) => index === 3
    ? { words: [word('=WQLF=', 300, 340), ...row.words.slice(1)] } : row))
  const fuzzyAlignment = findEnemyTagAlignment(layout, fuzzy, split, 280)
  assert.ok(fuzzyAlignment)
  assert.equal(fuzzyAlignment.exactTaggedRows[3], false)
  assert.equal((await readShortEnemyNickname(sheet, fuzzy, known, split, fuzzyAlignment, command))?.match.userId, '1')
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
  const retry = retrySheet([readings])!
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
