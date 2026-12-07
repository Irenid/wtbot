import type { DatabaseSync } from 'node:sqlite'
import { stageAt } from '../clan-season.js'
import { platoonEquipmentRosterReader, type PlatoonPlayerRow } from '../db/index.js'
import { vehicleIdOfModel } from '../wrpl/player-events.js'
import { plainClanTag } from '../wrpl/render-battle.js'
import type { VehicleDict } from '../wrpl/vehicles.js'
import { vehicleBrOf, type VehicleBrOf } from '../wrpl/vehicle-ratings.js'
import { PLATOON_SIZE } from './plan.js'
import { SetupEquipmentHistory, type SetupEquipmentSeat } from './setup-equipment-history.js'
import { setupEquipmentCorrectionRejected, setupEquipmentWeights, validatedEquipmentFit } from './setup-equipment-model.js'
import { setupPreviousOpponent, type SetupOpponentHistory } from './setup-meta.js'
import { setupNeuralRole } from './setup-neural-features.js'
import type { SetupTrainingSlot } from './setup-neural-seats.js'
import { MAX_SETUP_AIR, type SetupContext, type SetupEquipmentScoring } from './setup.js'
import type { Stage } from './strength.js'

interface ReplayTime { sessionId: string; startTime: number; availableAt: number; winner: 1 | 2; gameVersion?: string }
type EquipmentSide = { clan: string; seats: (SetupEquipmentSeat & { accountId: string })[]; air: number }
interface EquipmentReplay extends ReplayTime { cap: number; sides: readonly EquipmentSide[] }
const NEUTRAL_EQUIPMENT_SCORE: SetupEquipmentScoring = { pairScore: () => 0, maxDelta: 0 }

function completeEquipmentSides(raw: string, vehicles: VehicleDict, brOf: VehicleBrOf): readonly EquipmentSide[] | undefined {
  const rows = JSON.parse(raw) as SetupTrainingSlot[]
  if (rows.length !== 2 * PLATOON_SIZE || new Set(rows.map(row => row[0])).size !== rows.length) return undefined
  const sides = [{ clan: '', seats: [], air: 0 }, { clan: '', seats: [], air: 0 }] as EquipmentSide[]
  const tags = [new Map<string, number>(), new Map<string, number>()]
  for (const [accountId, team, tag, , first] of rows) {
    if (typeof first !== 'string') return undefined
    const vehicleId = vehicleIdOfModel(first)
    const info = Object.hasOwn(vehicles, vehicleId) ? vehicles[vehicleId] : undefined
    const role = setupNeuralRole(vehicleId, info?.cls)
    // A recorded start belongs to its replay's patch. The current catalog governs future eligibility.
    if (!role) return undefined
    const side = sides[team - 1]!
    side.seats.push({ accountId, vehicleId, role, groundRbBr: brOf(vehicleId) })
    if (role === 'air') side.air++
    const clan = plainClanTag(tag)
    if (clan) {
      const count = (tags[team - 1]!.get(clan) ?? 0) + 1
      tags[team - 1]!.set(clan, count)
      if (count > PLATOON_SIZE / 2) side.clan = clan
    }
  }
  return sides.every(side => side.clan && side.seats.length === PLATOON_SIZE && side.air <= MAX_SETUP_AIR)
    && sides[0]!.clan !== sides[1]!.clan ? sides : undefined
}

/** Lazily read only the original replays of the selected eight, using the player's existing bounded history. */
export function setupEquipmentProvider(cap: number, now: number, stages: readonly Stage[], rows: readonly PlatoonPlayerRow[],
  vehicles: VehicleDict, database?: DatabaseSync, opponents?: SetupOpponentHistory): SetupContext['equipmentFor'] {
  const fit = validatedEquipmentFit(cap, now)
  if (!fit || !rows.length) return undefined
  const correctionRejected = setupEquipmentCorrectionRejected(cap, now)
  const histories = new Map<string, ReplayTime[]>()
  for (const { userId, sessionId, startTime, endTime, ingestedAt, won, team, gameVersion } of rows) {
    const availableAt = Math.max(endTime, ingestedAt)
    if (won === null || availableAt >= now || (team !== 1 && team !== 2)) continue
    const winner: 1 | 2 = won ? team : (team === 1 ? 2 : 1)
    const player = histories.get(userId) ?? []
    player.push({ sessionId, startTime, availableAt, winner, ...(gameVersion ? { gameVersion } : {}) })
    histories.set(userId, player)
  }
  const replays = new Map<string, EquipmentReplay | undefined>()
  const scorers = new Map<string, SetupEquipmentScoring | undefined>()
  let readRoster: ReturnType<typeof platoonEquipmentRosterReader> | undefined
  const replay = (time: ReplayTime): EquipmentReplay | undefined => {
    const { sessionId, startTime } = time
    if (replays.has(sessionId)) return replays.get(sessionId)
    const battleCap = stageAt(stages, startTime)?.maxBr
    const read = readRoster ??= platoonEquipmentRosterReader(database)
    const raw = battleCap === undefined ? undefined : read(sessionId)
    const sides = raw === undefined ? undefined : completeEquipmentSides(raw, vehicles, vehicleBrOf(vehicles, startTime, time.gameVersion))
    const result = sides && battleCap !== undefined ? { ...time, cap: battleCap, sides } : undefined
    replays.set(sessionId, result)
    return result
  }
  return (accounts) => {
    const key = JSON.stringify([...accounts].sort())
    if (scorers.has(key)) return scorers.get(key)
    const wanted = new Set(accounts)
    const previous = new Map<string, ReplayTime>()
    for (const account of accounts) {
      for (const time of histories.get(account) ?? []) previous.set(time.sessionId, time)
    }
    const history = new SetupEquipmentHistory()
    let shared = false
    const ordered = [...previous.values()].sort((a, b) => a.availableAt - b.availableAt)
    for (const time of ordered) {
      const battle = replay(time)
      if (!battle) continue
      for (const [sideIndex, { seats }] of battle.sides.entries()) {
        const relevant = seats.filter(seat => wanted.has(seat.accountId))
        if (relevant.length > 1) shared = true
        if (relevant.length) {
          const sideWon = Number(battle.winner === sideIndex + 1)
          const expected = opponents ? setupPreviousOpponent(opponents, battle.sessionId, sideIndex + 1)?.lineupExpected : undefined
          const outcomeResidual = expected !== undefined ? sideWon - expected : sideWon - 0.5
          history.add(battle.availableAt, battle.cap, relevant, outcomeResidual, battle.startTime)
        }
      }
    }
    let scoring: SetupEquipmentScoring | undefined
    if (shared) {
      // Keep same-roster search and alternatives when the learned correction fails at this BR.
      if (correctionRejected) scoring = NEUTRAL_EQUIPMENT_SCORE
      else {
        const capMatches = fit.cold ? history.capMatches(now, cap, accounts) : 0
        const { weights, synergyWeights, maxDelta } = setupEquipmentWeights(fit, cap, capMatches)
        scoring = { pairScore: history.pairScorer(now, cap, weights, synergyWeights), maxDelta }
      }
    }
    scorers.set(key, scoring)
    return scoring
  }
}
