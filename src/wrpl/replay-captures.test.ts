import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BitReader } from './bit-reader.js'
import { ReplayCaptureParser } from './replay-captures.js'

// Capture-zone reflection bodies without the MPI object header.
const ZONE_C_INITIAL = '160008700028040000020000020000040e1c48b1a3c84d249018'
const ZONE_C_CONTROLLED_BY_TEAM_ONE = '160008700128049c01020000020000040e1c48b1a3c84d249018'
const TEAM_ONE_CAPTURES = '08000270019c050c48'
const TEAM_TWO_CAPTURES = '080002700264050c48'
const TEAM_TWO_NEUTRALIZES = '0a00037000a102050e204900'
const TEAM_TWO_STARTS = '080002700402871048'
const TEAM_TWO_CONTINUES = '06000170088640'

const fields = (hex: string): BitReader => new BitReader(Buffer.from(hex, 'hex'))

test('records capture, neutralization and recapture of the same zone', () => {
  const parser = new ReplayCaptureParser()
  parser.observe(2, fields(ZONE_C_INITIAL), 4_885)
  parser.observe(2, fields(TEAM_ONE_CAPTURES), 93_031)
  parser.observe(2, fields(TEAM_ONE_CAPTURES), 93_031)
  parser.observe(2, fields(TEAM_TWO_NEUTRALIZES), 128_515)
  parser.observe(2, fields(TEAM_TWO_CAPTURES), 203_061)

  assert.deepEqual(parser.captures, [
    { time: 93_031, zoneId: 2, iconIndex: 2, previousTeam: 0, team: 1 },
    { time: 128_515, zoneId: 2, iconIndex: 2, previousTeam: 1, team: 0 },
    { time: 203_061, zoneId: 2, iconIndex: 2, previousTeam: 0, team: 2 },
  ])
})

test('uses snapshots as the baseline even if a packet file was missed', () => {
  const parser = new ReplayCaptureParser()
  parser.observe(2, fields(ZONE_C_INITIAL), 4_885)
  parser.observe(2, fields(TEAM_ONE_CAPTURES), 95_000, true)
  parser.observe(2, fields(ZONE_C_INITIAL), 4_885) // An earlier snapshot is stale.
  parser.observe(2, fields(TEAM_TWO_NEUTRALIZES), 128_515)
  parser.observe(2, fields(ZONE_C_INITIAL), 130_000)

  assert.deepEqual(parser.captures, [
    { time: 128_515, zoneId: 2, iconIndex: 2, previousTeam: 1, team: 0 },
  ])
})

test('records changes to signed progress and the capturing team separately from ownership', () => {
  const parser = new ReplayCaptureParser()
  parser.observe(2, fields(ZONE_C_INITIAL), 4_885)
  parser.observe(2, fields(ZONE_C_INITIAL), 5_000, true)
  parser.observe(2, fields(TEAM_TWO_STARTS), 70_951)
  parser.observe(2, fields(TEAM_TWO_CONTINUES), 71_935)
  parser.observe(2, fields(TEAM_TWO_CAPTURES), 93_031)
  parser.observe(2, fields(ZONE_C_CONTROLLED_BY_TEAM_ONE), 185_000, true)

  assert.deepEqual(parser.captureProgress, [
    { time: 4_885, zoneId: 2, iconIndex: 2, progress: 0, capturingTeam: 0, snapshot: true },
    { time: 70_951, zoneId: 2, iconIndex: 2, progress: 4, capturingTeam: 2 },
    { time: 71_935, zoneId: 2, iconIndex: 2, progress: 8, capturingTeam: 2 },
    { time: 93_031, zoneId: 2, iconIndex: 2, progress: 100, capturingTeam: 2 },
    { time: 185_000, zoneId: 2, iconIndex: 2, progress: -100, capturingTeam: 1, snapshot: true },
  ])
  assert.deepEqual(parser.captures, [
    { time: 93_031, zoneId: 2, iconIndex: 2, previousTeam: 0, team: 2 },
  ])
})
