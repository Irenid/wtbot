import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { test } from 'node:test'
import { decodeEventsBlob, parseBattleParts } from './battle-transform.js'
import { BitReader } from './bit-reader.js'
import { EcsObject, EntityManager } from './ecs.js'
import { ReplayScoreboardParser } from './replay-scoreboard.js'
import { ReplayTacticsParser } from './replay-tactics.js'
import { summarizeReplayTelemetry } from './replay-telemetry-report.js'

function ticketField(tickets: number): BitReader {
  // IdFieldSerializer255: one 16-bit value, field ID 3.
  return new BitReader(Buffer.from([7, 0, 1, 0x20, tickets & 255, tickets >>> 8, 0xc0, 0x60]))
}

test('scoreboard coalesces unchanged samples and rejects an older update after a repeated snapshot', () => {
  const parser = new ReplayScoreboardParser()
  parser.observeTeam(1, ticketField(100), 10, false)
  parser.observeTeam(1, ticketField(100), 20, true)
  parser.observeTeam(1, ticketField(80), 15, false)
  parser.observeTeam(1, ticketField(70), 30, false)
  assert.deepEqual(parser.teamScore, [{ time: 10, team: 1, tickets: 100 }, { time: 30, team: 1, tickets: 70 }])
})

test('typed detections keep an unknown target after its entity generation is removed', () => {
  const entities = new EntityManager()
  const tactics = new ReplayTacticsParser(entities, slot => ({ userId: String(100 + slot), team: slot + 1 }))
  const aircraft = new EcsObject()
  aircraft.add('unit__className', 'aircraft_test')
  aircraft.add('unit__playerId', 0)
  aircraft.add('uid', 14)
  const ground = new EcsObject()
  ground.add('unit__className', 'tankModels/test')
  ground.add('unit__playerId', 1)
  ground.add('uid', 14)
  tactics.created(1, 10, { template: 'aircraft+player_unit', data: aircraft })
  tactics.created(1, 11, { template: 'tank+player_unit', data: ground })
  const packet = Buffer.from('025837f00700060e000e086c', 'hex')
  tactics.parse(packet, 2)
  tactics.parse(packet, 2)
  tactics.destroyed(3, 11)
  tactics.parse(packet, 4)
  const records = tactics.finish().detections
  assert.equal(records.length, 2)
  assert.equal(records[0]?.observer.userId, '100')
  assert.equal(records[0]?.target.userId, '101')
  assert.deepEqual(records[1]?.target, { objectId: 0x80e })
})

const HASHES = 'data/ecshashes.json'
const FIXTURE = 'benchmarks/fixtures/replays/2b315cb70032e95f'

test('server replay telemetry survives the production events-blob encoder', { skip: !existsSync(HASHES) }, async () => {
  const files = (await readdir(FIXTURE)).filter(name => name.endsWith('.wrpl')).sort()
  const [parts, hashes] = await Promise.all([
    Promise.all(files.map(name => readFile(`${FIXTURE}/${name}`))),
    readFile(HASHES, 'utf8'),
  ])
  const result = await parseBattleParts(parts, new Map(), {}, hashes)
  const events = decodeEventsBlob(result.battle.eventsBlob)
  const telemetry = events.telemetry
  assert.ok(telemetry)
  assert.equal(telemetry.match?.recordedGameVersion, '2.61.0.11')
  assert.equal(telemetry.match?.settingsState, 'decoded')
  assert.equal(telemetry.match?.playerResults.length, 16)
  assert.equal(events.spawns?.length, 16)
  assert.ok(events.spawns?.every(spawn => spawn.spawnPoint !== undefined && spawn.loadout))
  assert.equal(events.spawns?.filter(spawn => spawn.loadout?.pylons).length, 8)
  assert.equal(telemetry.tactics.detections.length, 65)
  assert.ok(telemetry.tactics.camera.length)
  assert.ok(telemetry.groundWeapons.length)
  assert.ok(telemetry.aircraft.length)
  assert.ok(telemetry.shotSignals.length)
  const report = summarizeReplayTelemetry(events)
  assert.ok(report)
  assert.equal(report.teams[0]?.initialTickets, 18_000)
  assert.equal(report.teams[0]?.exhaustedAt, 180_731)
  assert.equal(report.teams[1]?.latestTickets, 17_700)
  assert.equal(report.scoutDrones.length, 1)
  assert.ok(report.captureAwards.some(award => award.zoneId !== undefined && award.userId !== undefined))
  const { telemetry: _removed, ...legacyEvents } = events
  assert.equal(summarizeReplayTelemetry(legacyEvents), null)
})
