import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { STAGE_SWITCH_DELAY_SEC } from '../clan-season.js'
import type { VehicleDict } from '../wrpl/vehicles.js'
import { CrossStageVehicleHistory, lookupCrossVehicleMeta, lookupCrossVehiclePrior, readSetupVehiclePrior, setupMatchHistory,
  type SetupMetaSlot } from './setup-meta.js'

const DAY = 86_400
const START = Date.UTC(2026, 10, 23, 14) / 1000
const NOW = START + 2 * DAY

const legal = { name: 'Test vehicle', cls: 'T', country: 'test', groundRbBr: 9.7 } as const
const vehicles: VehicleDict = {
  favored: legal, rival: legal, filler: legal, mirror: legal, few: legal, once: legal, one_clan: legal,
  over_cap: { ...legal, groundRbBr: 10 },
  plane: { ...legal, cls: 'F' },
  helicopter: { ...legal, cls: 'H' },
}

interface BattleFixture {
  time: number
  clan: string
  first: readonly string[]
  second: readonly string[]
  ingested?: number
  duration?: number
  winner?: number
  invalidSlot?: 'bot' | 'non-squadron' | 'no-spawn' | 'bad-json'
}

function fixture(db: DatabaseSync): (battle: BattleFixture) => void {
  db.exec(`
    CREATE TABLE battles (
      session_id TEXT PRIMARY KEY, start_time INTEGER, duration_sec INTEGER, ingested_at INTEGER, team_won INTEGER, game_version TEXT
    ) WITHOUT ROWID;
    CREATE INDEX idx_battles_start ON battles (start_time DESC);
    CREATE TABLE battle_players (
      session_id TEXT, user_id TEXT, team INTEGER, squad_id INTEGER, clan_tag TEXT, played_vehicles TEXT,
      nick TEXT, bot_user_id TEXT, slot_nick TEXT, PRIMARY KEY (session_id, user_id)
    );
  `)
  const addBattle = db.prepare('INSERT INTO battles VALUES (?, ?, ?, ?, ?, NULL)')
  const addPlayer = db.prepare('INSERT INTO battle_players VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  let nextId = 1
  return ({ time, clan, first, second, duration = 30, ingested = time + duration, winner = 1, invalidSlot }) => {
    const session = String(nextId++)
    addBattle.run(session, time, duration, ingested, winner)
    for (const [side, spawns] of [first, second].entries()) {
      for (let index = 0; index < 8; index++) {
        const playerId = String(1 + index + side * 8)
        const invalid = side === 0 && index === 0 ? invalidSlot : undefined
        const marker = invalid === 'non-squadron' ? 1 : 4096 + side
        const played = invalid === 'no-spawn' ? '[]' : invalid === 'bad-json' ? 'invalid'
          : JSON.stringify([spawns[index] ?? 'filler'])
        addPlayer.run(session, playerId, side + 1, marker, side === 0 ? `=${clan}=` : `-opp${clan}-`,
          played, 'Test nick', invalid === 'bot' ? '-1' : null, null)
      }
    }
  }
}

test('prior excludes late and unfinished games, cancels mirrored starts and uses only known pre-battle results', () => {
  using db = new DatabaseSync(':memory:')
  const add = fixture(db)
  for (let index = 0; index < 50; index++) {
    const time = START + (index < 25 ? 0 : DAY) + 1
    const clan = `c${index % 10}`
    // The stored results were replayed later. Their outcomes are known now and were unknown
    // at the start of every training game.
    add({ time, clan, first: ['tankModels/favored', 'mirror'], second: ['rival', 'mirror'], ingested: NOW - 1 })
    add({ time, clan, first: ['favored'], second: ['rival'], ingested: NOW + 1, winner: 2 })
    add({ time, clan, first: ['favored'], second: ['rival'], duration: NOW + 1 - time, ingested: time, winner: 2 })
  }
  for (let index = 0; index < 10; index++) {
    add({ time: START - DAY, clan: `c${index}`, first: [], second: [], ingested: START + DAY + 1 })
  }
  const coefficient = 25 / (32 + 50 * 0.25)
  assert.deepEqual(readSetupVehiclePrior(START, 9.7, NOW, vehicles, db), { 'favored@9.7': coefficient, 'rival@9.7': -coefficient })
  assert.deepEqual(readSetupVehiclePrior(NOW + 1, 9.7, NOW, vehicles, db), {})
})

test('prior requires breadth across matches, squadrons and dates and complete legal human starts', () => {
  using db = new DatabaseSync(':memory:')
  const add = fixture(db)
  for (let index = 0; index < 100; index++) {
    const time = START + (index < 50 ? 0 : DAY) + index + 1
    const clan = `c${index % 10}`
    const first = ['favored']
    if (index < 50) first.push('once')
    if (index % 20 < 10 && index !== 89) first.push('few')
    add({ time, clan, first, second: ['rival'] })
    add({ time, clan: 'one', first: ['one_clan'], second: ['rival'] })
    add({ time, clan, first: ['few', 'over_cap'], second: ['rival'] })
    add({ time, clan, first: ['few', 'plane', 'plane', 'plane', 'plane', 'helicopter'], second: ['rival'] })
    for (const invalidSlot of ['bot', 'non-squadron', 'no-spawn', 'bad-json'] as const) {
      add({ time, clan, first: ['favored', 'few'], second: ['rival'], invalidSlot })
    }
  }
  const result = readSetupVehiclePrior(START, 9.7, NOW, vehicles, db)
  assert.ok(result['favored@9.7']! > 0)
  assert.ok(result['rival@9.7']! < 0)
  for (const vehicle of ['once@9.7', 'few@9.7', 'one_clan@9.7', 'over_cap@10']) assert.equal(Object.hasOwn(result, vehicle), false)
})

test('decided prior battles adjust squadron strength once ended and ingested, including out of start order', () => {
  using db = new DatabaseSync(':memory:')
  const add = fixture(db)
  for (let index = 0; index < 50; index++) {
    const time = START + (index < 25 ? 0 : DAY) + index + 1
    const clan = `c${index % 10}`
    add({ time, clan, first: ['favored'], second: ['rival'], ingested: NOW - 1 })
    add({ time: START - DAY - 180, clan, first: [], second: [], ingested: NOW - 1 })
  }
  const cold = readSetupVehiclePrior(START, 9.7, NOW, vehicles, db)
  for (let index = 0; index < 10; index++) {
    add({ time: START - 600, clan: `c${index}`, first: [], second: [] })
  }
  const warm = readSetupVehiclePrior(START, 9.7, NOW, vehicles, db)
  assert.ok(warm['favored@9.7']! > 0 && warm['favored@9.7']! < cold['favored@9.7']!)
  assert.equal(warm['rival@9.7'], -warm['favored@9.7']!)
})

test('cross-stage vehicle prior matches snapshot lookup bit-for-bit and smooths across adjacent BR caps', () => {
  const history = new CrossStageVehicleHistory()
  const deltas = new Map<string, number>([['favored', 1], ['rival', -1], ['mirror', 0]])
  for (let i = 0; i < 16; i++) {
    const start = START + i * 600
    history.observe(start, start + 120, 9.7, i % 4 === 0 ? 2 : 1, 0.5, deltas)
  }
  // Future result not yet available at NOW must not leak into NOW.
  history.observe(NOW - 30, NOW + 60, 9.7, 2, 0.5, new Map([['favored', 4]]))
  const snapshot = history.snapshot(NOW)

  for (const cap of [5.0, 8.7, 9.7, 10.0, 10.7, 12.0]) {
    for (const id of ['favored', 'rival', 'mirror', 'unknown']) {
      assert.equal(history.estimate(id, cap, NOW), lookupCrossVehiclePrior(snapshot, id, cap))
    }
  }
  const exact = lookupCrossVehiclePrior(snapshot, 'favored', 9.7)
  const adjacent = lookupCrossVehiclePrior(snapshot, 'favored', 10.0)
  const distant = lookupCrossVehiclePrior(snapshot, 'favored', 5.0)
  assert.ok(exact > adjacent && adjacent > distant && distant > 0)
  assert.equal(lookupCrossVehiclePrior(snapshot, 'rival', 9.7), -exact)
  assert.equal(lookupCrossVehiclePrior(snapshot, 'mirror', 9.7), 0)
  assert.equal(lookupCrossVehiclePrior(snapshot, 'unknown', 9.7), 0)
})

test('late vehicle observations keep their original age after their result becomes available', () => {
  const timely = new CrossStageVehicleHistory()
  const delayed = new CrossStageVehicleHistory()
  const arrived = START + 45 * DAY
  const deltas = new Map([['favored@9.7', 1]])
  const bases = new Map([['favored', 1]])
  const seats = [{ vehKey: 'favored@9.7', vehId: 'favored', roleIdx: 0 as const, teamElo: 1,
    relScore: 0.2, combat: 1, airKills: 0, surv: 1 }]
  for (let i = 0; i < 16; i++) {
    const start = START + i * 120
    timely.observe(start, start + 60, 9.7, 1, 0.5, deltas, bases, seats)
    delayed.observe(start, arrived, 9.7, 1, 0.5, deltas, bases, seats)
  }
  assert.deepEqual(Object.keys(delayed.snapshot(arrived)), [])
  assert.equal(delayed.snapshotMeta(arrived), undefined)
  assert.deepEqual(delayed.snapshot(arrived + 1), timely.snapshot(arrived + 1))
  assert.deepEqual(delayed.snapshotMeta(arrived + 1), timely.snapshotMeta(arrived + 1))
})

test('a late replay does not reset the age of an individual lineup rating update', () => {
  const stages = [{ startsAt: START - STAGE_SWITCH_DELAY_SEC, endsAt: START + 30 * DAY, maxBr: 9.7 }]
  const seats = Array.from({ length: 16 }, (_, i): SetupMetaSlot =>
    [i < 8 ? 1 : 2, i < 8 ? 'first' : 'second', null, String(i + 1)])
  const played = START + DAY
  const arrived = played + 21 * DAY
  const prepare = (available: number) => {
    const history = setupMatchHistory(stages, START, arrived + DAY)
    for (let i = 0; i < 6; i++) history(START + i * 120, START + i * 120 + 60, i % 2 === 0 ? 1 : 2, seats)
    history(played, available, 1, seats)
    return history
  }
  const timely = prepare(played + 60)
  const delayed = prepare(arrived)
  const probe = (history: ReturnType<typeof prepare>, at: number) => history(at, arrived + DAY, 2, seats)?.opponents?.[0]?.lineupExpected
  assert.notEqual(probe(timely, arrived), probe(delayed, arrived))
  assert.equal(probe(timely, arrived + 1), probe(delayed, arrived + 1))
})

test('cross-stage vehicle meta preserves mirror-match signals, bridges BR patches and matches snapshots bit-for-bit', () => {
  const history = new CrossStageVehicleHistory()
  for (let i = 0; i < 20; i++) {
    const start = START + i * 600
    const deltas = new Map<string, number>([['favored@12.7', 1], ['rival@12.7', -1], ['mirror@12.7', 0]])
    const baseDeltas = new Map<string, number>([['favored', 1], ['rival', -1], ['mirror', 0]])
    const seats = [
      { vehKey: 'favored@12.7', vehId: 'favored', roleIdx: 0 as const, teamElo: 1.5, relScore: 0.4, combat: 3.0, airKills: 0, surv: 1 },
      { vehKey: 'mirror@12.7', vehId: 'mirror', roleIdx: 0 as const, teamElo: 1.2, relScore: 0.3, combat: 2.5, airKills: 0, surv: 1 },
      { vehKey: 'rival@12.7', vehId: 'rival', roleIdx: 0 as const, teamElo: -1.0, relScore: -0.3, combat: 0.2, airKills: 0, surv: 0 },
      { vehKey: 'mirror@12.7', vehId: 'mirror', roleIdx: 0 as const, teamElo: 1.2, relScore: 0.3, combat: 2.5, airKills: 0, surv: 1 },
    ]
    history.observe(start, start + 120, 14.7, 1, 0.5, deltas, baseDeltas, seats)
  }
  // Future result available after NOW must not leak into NOW.
  history.observe(NOW - 30, NOW + 60, 14.7, 2, 0.5, new Map([['favored@12.7', 4]]), new Map([['favored', 4]]), [
    { vehKey: 'favored@12.7', vehId: 'favored', roleIdx: 0 as const, teamElo: -5, relScore: -2, combat: -5, airKills: 0, surv: 0 },
  ])
  const snapshot = history.snapshotMeta(NOW)
  assert.ok(snapshot)
  for (const cap of [12.0, 14.7]) {
    for (const [id, br] of [['favored', 12.7], ['favored', 13.3], ['mirror', 12.7], ['rival', 12.7], ['unknown', 12.7]] as const) {
      assert.deepEqual(
        history.estimateMeta(id, 'tank', cap, NOW, br),
        lookupCrossVehicleMeta(snapshot, id, 'tank', cap, br),
      )
    }
  }
  // Mirror vehicle has zero win residual yet retains strong positive Elo, score, combat and survival meta signals.
  const mirror = lookupCrossVehicleMeta(snapshot, 'mirror', 'tank', 14.7, 12.7)
  assert.equal(mirror[0], 0)
  assert.ok(mirror[1] > 0 && mirror[3] > 0 && mirror[4] > 0 && mirror[6] > 0)
  // After a BR patch from 12.7 -> 13.3, baseId bridging preserves positive win prior and combat signals.
  const patched = lookupCrossVehicleMeta(snapshot, 'favored', 'tank', 14.7, 13.3)
  assert.ok(patched[0] > 0)
  assert.ok(patched[1] > 0 && patched[4] > 0)
  assert.deepEqual(lookupCrossVehicleMeta(snapshot, 'unknown', 'tank', 14.7, 12.7), [0, 0, 0, 0, 0, 0, 0])
})
