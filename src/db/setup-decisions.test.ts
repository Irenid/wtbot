import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { VehicleDict } from '../wrpl/vehicles.js'
import { closeDb, DB_SCHEMA_VERSION, initDb } from './index.js'
import {
  confirmSetupDecisionSpawns, getSetupDecision, linkSetupDecisionOutcomes, readSetupDecisionReport, recordSetupDecision,
  SETUP_SPAWN_CAPTURE_GRACE_SEC, SetupDecisionError, type SetupDecisionRequest, type SetupDecisionSeat,
} from './setup-decisions.js'

const NOW = Date.UTC(2026, 6, 2, 14) / 1_000
const GRACE = 15 * 60
const MATCH_WINDOW = 30 * 60
const COPY = NOW + MATCH_WINDOW + GRACE
const ID = '728bc928-db96-4406-b6ba-d26aef09ae10'
const vehicle: VehicleDict[string] = { name: 'Tank', cls: 'T', country: 'test', groundRbBr: 10.7 }
const vehicles: VehicleDict = {
  tank: vehicle, other: { ...vehicle, name: 'Other tank' }, light: { ...vehicle, cls: 'L', scoutDrone: true },
  fighter: { ...vehicle, cls: 'F', groundRbBr: 14.7, groundRbMaxBr: 15 },
}
const accounts = ['90000010', '90000011', '90000012', '90000013', '90000014', '90000015', '90000016', '90000017']
const request = (id = ID): SetupDecisionRequest => ({
  id, clan: '=TEST=',
  ready: accounts.map(wtUserId => ({ wtUserId, vehicles: [{ id: 'tank' }, { id: 'other' }, { id: 'light' }, { id: 'fighter' }] })),
  alternatives: [accounts.map(wtUserId => ({ wtUserId, role: 'tank', vehicleId: 'tank' })),
    accounts.map((wtUserId, i) => ({ wtUserId, role: 'tank', vehicleId: i === 0 ? 'other' : 'tank' }))],
  reserves: [accounts[0]!, accounts[3]!], choice: 'random',
})

function withDatabase(run: (database: DatabaseSync, file: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), 'wtbot-setup-decisions-'))
  const file = join(directory, 'fixture.db')
  try {
    initDb(file, { allowCreate: true })
    closeDb()
    using database = new DatabaseSync(file)
    run(database, file)
  } finally {
    closeDb()
    rmSync(directory, { recursive: true, force: true })
  }
}

function addReplay(database: DatabaseSync, { id, startsAt, first = 'tank', won = true, ingestedAt = startsAt + 180,
  roster = accounts, team = 2, mission = 'levels/test/domination.blk' }: {
    id: string; startsAt: number; first?: string | null; won?: boolean; ingestedAt?: number; roster?: readonly string[]
    team?: 1 | 2; mission?: string
  }): void {
  database.prepare(`
    INSERT INTO battles (session_id, session_hex, mission_name, level, start_time, duration_sec, team_won, mission_settings, ingested_at)
    VALUES (?, ?, 'Test map', 'test', ?, 180, ?, ?, ?)
  `).run(id, id, startsAt, won ? team : 3 - team, mission, ingestedAt)
  const seat = database.prepare(`
    INSERT INTO battle_players (session_id, user_id, nick, nick_base, clan_tag, team, squad_id, played_vehicles, vehicle)
    VALUES (?, ?, 'Member', 'Member', ?, ?, ?, ?, 'tank')
  `)
  for (const [i, account] of roster.entries()) {
    const opening = i === 0 ? first : 'tank'
    seat.run(id, account, '=TEST=', team, 4095 + team, opening === null ? '[missing' : JSON.stringify([opening]))
  }
  for (let i = 0; i < 8; i++) seat.run(id, String(8000 + i), '=OTHER=', 3 - team, 4098 - team, '["tank"]')
}

test('setup choice migration creates indexes and preserves the older database', () => withDatabase((database, file) => {
  database.exec('DROP TABLE setup_decisions; PRAGMA user_version = 32;')
  addReplay(database, { id: '88', startsAt: NOW })
  initDb(file)
  closeDb()
  assert.equal((database.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, DB_SCHEMA_VERSION)
  assert.equal(database.prepare('SELECT count(*) AS count FROM battles').get()?.['count'], 1)
  assert.ok(database.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_setup_decisions_pending'").get())
}))

test('a retry restores the immutable randomized arm across reordered seat and option input', () => withDatabase(database => {
  const input = request()
  const receipt = recordSetupDecision(input, NOW, vehicles, database)
  assert.equal(receipt.cap, 14.7)
  assert.equal(receipt.probability, 0.5)
  assert.equal(receipt.status, 'pending')
  assert.ok(receipt.choice === 0 || receipt.choice === 1)
  assert.deepEqual(recordSetupDecision({ ...input, clan: 'test', reserves: [...input.reserves!].reverse(),
    ready: input.ready.toReversed().map(player => ({ ...player, vehicles: player.vehicles.toReversed() })),
    alternatives: input.alternatives.map(seats => seats.toReversed()),
  }, NOW + 10 * 24 * 3600, {}, database), receipt)
  assert.deepEqual(getSetupDecision(ID, database)?.reserves, input.reserves)
  assert.equal(getSetupDecision('absent', database), null)
  const conflict = (error: unknown) => error instanceof SetupDecisionError && error.statusCode === 409
  assert.throws(() => recordSetupDecision({ ...input, choice: 0 }, NOW, vehicles, database), conflict)
  assert.throws(() => recordSetupDecision(request('1' + ID.slice(1)), NOW, vehicles, database), conflict)
}))

test('approved seats must have distinct accounts and a confirmed legal loadout at the server stage cap', () => withDatabase(database => {
  const invalid = (error: unknown) => error instanceof SetupDecisionError && error.statusCode === 400
  const fighter = request()
  fighter.alternatives[0]![0] = { wtUserId: accounts[0]!, role: 'air', vehicleId: 'fighter' }
  assert.throws(() => recordSetupDecision(fighter, NOW, vehicles, database), invalid)
  const drone = request()
  drone.alternatives[0]![0] = { wtUserId: accounts[0]!, role: 'drone', vehicleId: 'light' }
  assert.throws(() => recordSetupDecision(drone, NOW, vehicles, database), invalid)
  const duplicate = request()
  duplicate.alternatives[0]![0] = duplicate.alternatives[0]![1]!
  assert.throws(() => recordSetupDecision(duplicate, NOW, vehicles, database), invalid)
  assert.throws(() => recordSetupDecision({ ...request(), reserves: ['123'] }, NOW, vehicles, database), invalid)
  assert.throws(() => recordSetupDecision(request(), Date.UTC(2026, 9, 1) / 1_000, vehicles, database), invalid)
  fighter.ready[0]!.vehicles.find(item => item.id === 'fighter')!.groundRbBr = 14.7
  assert.equal(recordSetupDecision(fighter, NOW, vehicles, database).cap, 14.7)
}))

test('the next scheduled cap may be recorded before it opens but only its playable starts can link', () => withDatabase(database => {
  const between = Date.UTC(2026, 6, 8, 8) / 1_000
  const startsAt = Date.UTC(2026, 6, 8, 14) / 1_000
  const receipt = recordSetupDecision(request(), between, vehicles, database)
  assert.equal(receipt.cap, 12)
  assert.equal(receipt.matchStartsAfter, startsAt)
  addReplay(database, { id: '10', startsAt: startsAt - 60 })
  addReplay(database, { id: '11', startsAt })
  assert.equal(linkSetupDecisionOutcomes(startsAt + MATCH_WINDOW + GRACE, database).linked, 1)
  assert.equal(getSetupDecision(ID, database)?.receipt.outcome?.sessionId, '11')
}))

test('replay links use complete tracked openings and count deviations against the originally randomized arm', () => withDatabase(database => {
  const second = '2' + ID.slice(1)
  const openLater = NOW + 90
  const pick = recordSetupDecision(request(), NOW, vehicles, database)
  const reversed = request(second)
  reversed.alternatives.reverse()
  recordSetupDecision(reversed, NOW + 240, vehicles, database)
  // Reversing the approved options means identical indexes represent opposite canonical alternatives.
  database.prepare('UPDATE setup_decisions SET choice = ? WHERE id = ?').run(pick.choice, second)
  addReplay(database, { id: '1', startsAt: openLater, first: null })
  addReplay(database, { id: '2', startsAt: NOW + 360, first: 'tank', won: false })
  assert.deepEqual(linkSetupDecisionOutcomes(COPY + 240, database), { linked: 1, expired: 0, ambiguous: 0 })
  assert.equal(getSetupDecision(ID, database)?.receipt.status, 'pending')
  database.prepare('UPDATE battle_players SET played_vehicles = ? WHERE session_id = ? AND user_id = ?')
    .run('["light"]', '1', accounts[0]!)
  assert.deepEqual(linkSetupDecisionOutcomes(COPY + 240 + GRACE, database), { linked: 1, expired: 0, ambiguous: 0 })
  assert.deepEqual(linkSetupDecisionOutcomes(COPY + 240 + GRACE, database), { linked: 0, expired: 0, ambiguous: 0 })
  const matched = getSetupDecision(ID, database)?.receipt
  assert.equal(matched?.choice, pick.choice)
  assert.deepEqual(matched?.outcome, { sessionId: '1', startsAt: openLater, won: true, openerMatches: 7 })
  const report = readSetupDecisionReport('TEST', database)
  assert.equal(report.randomized.matched, 2)
  assert.equal(report.randomized.wins, 1)
  assert.equal(report.comparisons.length, 1)
  assert.deepEqual(report.comparisons[0]?.arms.map(arm => arm.matched), [1, 1])
  assert.equal(Math.abs(report.comparisons[0]?.contexts[0]?.winRateDifference ?? 0), 1)
  assert.doesNotMatch(JSON.stringify(report), new RegExp(`${ID}|${accounts[0]}|sessionId|wtUserId`, 'u'))
  assert.throws(() => database.prepare('UPDATE setup_decisions SET session_id = ? WHERE id = ?').run('1', second), /UNIQUE/u)
}))

test('ambiguous and missing matches close without attribution', () => withDatabase(database => {
  const second = '2' + ID.slice(1)
  recordSetupDecision(request(), NOW, vehicles, database)
  recordSetupDecision(request(second), NOW + 10 * 3600, vehicles, database)
  addReplay(database, { id: '1', startsAt: NOW + 60 })
  addReplay(database, { id: '2', startsAt: NOW + 360, first: 'other' })
  addReplay(database, { id: '3', startsAt: NOW + 10 * 3600 + 120, roster: accounts.slice(0, 7) })
  assert.deepEqual(linkSetupDecisionOutcomes(COPY + 36 * 3600, database), { linked: 0, expired: 1, ambiguous: 1 })
  assert.equal(getSetupDecision(ID, database)?.receipt.status, 'ambiguous')
  assert.equal(getSetupDecision(second, database)?.receipt.status, 'expired')
  const report = readSetupDecisionReport('TEST', database)
  assert.equal(report.randomized.matched, 0)
  assert.equal(report.randomized.ambiguous, 1)
  assert.equal(report.randomized.expired, 1)
}))

test('first-spawn locks persist, merge safely and preserve the originally chosen alternative', () => withDatabase((database, file) => {
  const decision = recordSetupDecision({ ...request(), choice: 0 }, NOW, vehicles, database)
  const first: SetupDecisionSeat = { wtUserId: accounts[0]!, role: 'tank', vehicleId: 'other' }
  const second: SetupDecisionSeat = { wtUserId: accounts[1]!, role: 'tank', vehicleId: 'tank' }
  const updated = confirmSetupDecisionSpawns(ID, [first], NOW + 120, vehicles, database)
  assert.deepEqual(updated?.receipt, decision)
  assert.deepEqual(updated?.spawned, [first])
  using anotherConnection = new DatabaseSync(file)
  const merged = confirmSetupDecisionSpawns(ID, [second, first], NOW + 120, vehicles, anotherConnection)
  assert.deepEqual(merged?.spawned, [first, second])
  assert.deepEqual(getSetupDecision(ID, database), merged)
  assert.deepEqual(confirmSetupDecisionSpawns(ID, [first], NOW + 120, {}, database), merged)
  assert.throws(() => confirmSetupDecisionSpawns(ID, [{ ...first, vehicleId: 'tank' }], NOW + 120, vehicles, database),
    (error: unknown) => error instanceof SetupDecisionError && error.statusCode === 409)
  assert.deepEqual(getSetupDecision(ID, database), merged)
  assert.equal(merged?.alternatives[0]?.[0]?.vehicleId, 'tank')

  addReplay(database, { id: '1', startsAt: NOW + 60, first: 'other' })
  assert.equal(linkSetupDecisionOutcomes(COPY, database).linked, 1)
  assert.equal(getSetupDecision(ID, database)?.receipt.outcome?.openerMatches, 7)
  assert.throws(() => confirmSetupDecisionSpawns(ID, [first], NOW + 120, vehicles, database),
    (error: unknown) => error instanceof SetupDecisionError && error.statusCode === 409)
}))

test('spawn confirmations reject stale, unknown and ineligible seats without a partial merge', () => withDatabase(database => {
  const input = request()
  input.ready.push({ wtUserId: '999', vehicles: [{ id: 'tank' }] })
  const decision = recordSetupDecision(input, NOW, vehicles, database)
  const start: SetupDecisionSeat = { wtUserId: accounts[0]!, role: 'tank', vehicleId: 'tank' }
  const invalid = (error: unknown) => error instanceof SetupDecisionError && error.statusCode === 400
  const stale = (error: unknown) => error instanceof SetupDecisionError && error.statusCode === 409
  assert.throws(() => confirmSetupDecisionSpawns(ID, [start, { ...start, wtUserId: '999' }], NOW, vehicles, database), invalid)
  assert.throws(() => confirmSetupDecisionSpawns(ID, [{ ...start, vehicleId: 'fighter', role: 'air' }], NOW, vehicles, database), invalid)
  assert.throws(() => confirmSetupDecisionSpawns(ID, [start], NOW - 1, vehicles, database), stale)
  const last = decision.matchStartsBefore + SETUP_SPAWN_CAPTURE_GRACE_SEC
  assert.throws(() => confirmSetupDecisionSpawns(ID, [start], last + 1, vehicles, database), stale)
  assert.deepEqual(getSetupDecision(ID, database)?.spawned, [])
  assert.deepEqual(confirmSetupDecisionSpawns(ID, [start], last, vehicles, database)?.spawned, [start])
  assert.equal(confirmSetupDecisionSpawns('unknown', [start], NOW, vehicles, database), null)
}))
