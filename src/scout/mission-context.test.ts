import assert from 'node:assert/strict'
import { test } from 'node:test'
import { matchingScoutMissions, scoutMissionHeader, type ScoutMissionCandidate } from './mission-context.js'

function candidate(path: string, title: string, level = path.split('/')[0]!): ScoutMissionCandidate {
  return { mission: `gamedata/missions/cta/tanks/${path}.blk`, title, level: `levels/avg_${level}.bin` }
}

const poland = candidate('poland/poland_dom', '[Domination] Poland')
const poland2 = candidate('poland/poland_conq2', '[Conquest #2] Poland')
const poland3 = candidate('poland/poland_conq3', '[Conquest #3] Poland')
const fields = candidate('poland_fields/poland_02_dom', '[Domination] Fields of Poland', 'poland')
const east = candidate('eastern_europe/eastern_europe_dom', '[Domination #1] Eastern Europe')
const east2 = candidate('eastern_europe/eastern_europe_02_dom', '[Domination #2] Eastern Europe')
const port = candidate('port_novorossiysk/port_novorossiysk_conq3', '[Conquest #3] Port Novorossiysk')
const arctic1 = candidate('arctic/arctic_dom', '[Domination] Arctic. Pier')
const arctic2 = candidate('arctic/arctic_02_dom', '[Domination] Arctic. Polar Base')
const hurtgen = candidate('hurtgen/hurtgen_dom', '[Domination #1] Battle of Hürtgen Forest')

const candidates = [poland, poland2, poland3, fields, east, east2, port, arctic1, arctic2, hurtgen]

test('recognizes English and Russian mission modes and exact numbers', () => {
  assert.deepEqual(matchingScoutMissions(['Realistic Battles, [Conquest #2] Poland (No Respawn)'], candidates), [poland2])
  assert.deepEqual(matchingScoutMissions(['Реалистичные бои, [Превосходство №2] Восточная Европа (без возрождений)'], candidates), [east2])
  assert.deepEqual(matchingScoutMissions(['Реалистичные бои, [Захват #3] Порт Новороссийск (без возрождений} Extra'], candidates), [port])
  assert.deepEqual(matchingScoutMissions(['[Realistic] [Domination #1] Battle of Hurtgen Forest'], candidates), [hurtgen])
})

test('matches a location family without guessing a missing mode or variant', () => {
  assert.deepEqual(matchingScoutMissions(['Польша'], candidates), [poland, poland2, poland3])
  assert.deepEqual(matchingScoutMissions(['[Захват] Польша'], candidates), [poland2, poland3])
  assert.deepEqual(matchingScoutMissions(['[Превосходство] Восточная Европа'], candidates), [east, east2])
  assert.deepEqual(matchingScoutMissions(['[Превосходство] Арктика'], candidates), [arctic1, arctic2])
  assert.deepEqual(matchingScoutMissions(['Battle of Hürtgen Forest'], candidates), [hurtgen])
})

test('separates exact locations and ignores unrecognized or conflicting evidence', () => {
  assert.deepEqual(matchingScoutMissions(['[Превосходство] Поля Польши'], candidates), [fields])
  assert.deepEqual(matchingScoutMissions(['[Превосходство] Арктика. Причал'], candidates), [arctic1])
  assert.deepEqual(matchingScoutMissions(['Poland', '[Conquest #3] Poland'], candidates), [poland3])
  assert.deepEqual(matchingScoutMissions(['[Conquest #2] Poland', '[Conquest #3] Poland'], candidates), [])
  assert.deepEqual(matchingScoutMissions(['[Air Domination] Poland'], candidates), [])
  assert.deepEqual(matchingScoutMissions(['[Conquest #5] Poland'], candidates), [])
  assert.deepEqual(matchingScoutMissions(['The Eastern Europe River'], candidates), [])
})

test('retains mission headers and strips unrelated title suffixes', () => {
  assert.equal(scoutMissionHeader('Реалистичные бои, [Захват #3] Моздок (без возрождений} Extra'), '[Захват #3] Моздок')
  assert.equal(scoutMissionHeader('ВАеалистичные бои, [Превосходство] Солнечный город (без возрождений)'), '[Превосходство] Солнечный город')
  assert.equal(scoutMissionHeader('Условия: День, Ясно'), null)
  assert.equal(scoutMissionHeader('Времени осталось: 24:55'), null)
})
