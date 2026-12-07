import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { STAGE_SWITCH_DELAY_SEC } from '../clan-season.js'
import { closeDb, getPlatoonPlayerRows, initDb } from '../db/index.js'
import type { VehicleDict } from '../wrpl/vehicles.js'
import { SetupEquipmentHistory } from './setup-equipment-history.js'
import { setupEquipmentWeights } from './setup-equipment-model.js'
import { setupEquipmentProvider } from './setup-equipment-runtime.js'
import seed from './setup-equipment-seed.json' with { type: 'json' }

test('one BR-conditioned equipment fit uses complete earlier replays at every legal cap', () => {
  const directory = mkdtempSync(join(tmpdir(), 'wtbot-equipment-history-'))
  const file = join(directory, 'fixture.db')
  try {
    initDb(file, { allowCreate: true })
    closeDb()
    using database = new DatabaseSync(file)
    const startsAt = Date.parse('2026-11-27T16:00:00Z') / 1000
    const now = seed.adaptive.validatedThrough + 120
    const own = Array.from({ length: 8 }, (_, index) => String(1000 + index))
    const others = Array.from({ length: 8 }, (_, index) => String(2000 + index))
    const vehicles: VehicleDict = { tank: { name: 'Tank', cls: 'T', country: 'us', groundRbBr: 15 },
      extra: { name: 'Other tank', cls: 'T', country: 'us', groundRbBr: 9.3 } }
    const addBattle = database.prepare(`INSERT INTO battles
      (session_id, session_hex, mission_name, level, start_time, duration_sec, team_won, ingested_at)
      VALUES (?, ?, 'Test battle', 'test', ?, 120, 1, ?)`)
    const addPlayer = database.prepare(`INSERT INTO battle_players
      (session_id, user_id, nick, nick_base, team, squad_id, clan_tag, played_vehicles)
      VALUES (?, ?, 'Member', 'Member', ?, ?, ?, ?)`)
    for (const [key, at, readyAt, opponent, vehicle] of [
      ['1', startsAt, startsAt + 120, others, 'tank'],
      ['2', startsAt + 180, startsAt + 300, others.slice(0, -1), 'extra'],
      ['3', startsAt + 360, now + 60, others, 'extra'],
    ] as const) {
      addBattle.run(key, key.padStart(16, '0'), at, readyAt)
      for (const id of own) addPlayer.run(key, id, 1, 4096, '=TST=', JSON.stringify([vehicle]))
      for (const id of opponent) addPlayer.run(key, id, 2, 4097, '=RIV=', '["tank"]')
    }
    const rows = getPlatoonPlayerRows(own, startsAt, now + 120, database, { finishedSquadronOnly: true })
    const seats = own.map(accountId => ({ accountId, vehicleId: 'tank', role: 'tank' as const }))
    const reviewedAt = seed.rejectedCaps.find(review => review.cap === 8.7)!.checkedThrough
    const scores = []
    for (const cap of [4.7, 5.7, 6.3, 7.3, 8.7, 9.7, 10.7, 12, 14.7, 25.5]) {
      const stages = [{ startsAt: startsAt - STAGE_SWITCH_DELAY_SEC - 3_600, endsAt: now + 86_400, maxBr: cap }]
      const manual = new SetupEquipmentHistory()
      manual.add(startsAt + 120, cap, seats, 0.5)
      const { weights, synergyWeights, maxDelta } = setupEquipmentWeights(seed.adaptive, cap, manual.capMatches(now, cap, own))
      const expected = manual.pairScorer(now, cap, weights, synergyWeights)(seats[0]!, seats[1]!)
      assert.ok(expected > 0)
      const scoring = setupEquipmentProvider(cap, now, stages, rows, vehicles, database)?.(own)
      assert.equal(scoring?.pairScore(seats[0]!, seats[1]!), expected)
      assert.equal(scoring?.maxDelta, maxDelta)
      const reviewed = setupEquipmentProvider(cap, reviewedAt, stages, rows, vehicles, database)?.(own)
      assert.ok(reviewed)
      if (cap === 8.7) {
        assert.equal(reviewed.pairScore(seats[0]!, seats[1]!), 0)
        assert.equal(reviewed.maxDelta, 0)
      } else {
        assert.ok(reviewed.pairScore(seats[0]!, seats[1]!) > 0)
        assert.ok(reviewed.maxDelta > 0)
      }
      scores.push(expected)
    }
    assert.equal(scores.length, 10)
    const previousStage = { startsAt: startsAt - STAGE_SWITCH_DELAY_SEC - 3_600, endsAt: now + 86_400, maxBr: 9.7 }
    const crossBr = setupEquipmentProvider(7.3, now, [previousStage], rows, vehicles, database)?.(own)
    assert.ok(crossBr)
    assert.ok(crossBr.pairScore(seats[0]!, seats[1]!) > 0)
    assert.equal(crossBr.maxDelta, seed.shared.maxPairLogit / seed.shared.baselineSlope)
    const beforeUpdate = setupEquipmentProvider(7.3, seed.adaptive.validatedThrough - 1, [previousStage], rows, vehicles, database)?.(own)
    assert.equal(beforeUpdate?.maxDelta, crossBr.maxDelta)
    assert.ok(Math.abs(crossBr.pairScore(seats[0]!, seats[1]!) - beforeUpdate!.pairScore(seats[0]!, seats[1]!)) < 1e-12)
    assert.equal(setupEquipmentProvider(7.3, seed.shared.validatedThrough - 1, [previousStage], rows, vehicles, database), undefined)
    const oldFit = seed.fits.find(fit => fit.cap === 9.7)!
    assert.equal(setupEquipmentProvider(9.7, seed.shared.validatedThrough - 1, [previousStage], rows, vehicles, database)?.(own)?.maxDelta,
      oldFit.maxPairLogit / oldFit.baselineSlope)
    assert.equal(setupEquipmentProvider(25.6, now, [], rows, vehicles, database), undefined)
  } finally {
    closeDb()
    rmSync(directory, { recursive: true, force: true })
  }
})
