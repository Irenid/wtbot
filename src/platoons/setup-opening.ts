import { decodeEventsPayload } from '../wrpl/events-codec.js'
import { vehicleIdOfModel } from '../wrpl/player-events.js'
import type { ReplayEvents } from '../wrpl/replay-events.js'
import type { VehicleDict } from '../wrpl/vehicles.js'

const OPENING_MS = 120_000

export type SetupOpeningPlayer = readonly [accountId: string, team: number, firstVehicle: string | null]

export interface SetupOpeningResult {
  kills: number
  airKills: number
  lost: boolean
}

// Zero denotes missing evidence. Bound the counts before sharing them across feature workers.
export function encodeSetupOpening(result: SetupOpeningResult): number {
  return 1 + Math.min(15, result.kills) + 16 * Math.min(15, result.airKills) + 256 * Number(result.lost)
}

export function decodeSetupOpening(blob: Uint8Array, players: readonly SetupOpeningPlayer[], vehicles: VehicleDict): Map<string, SetupOpeningResult> {
  try {
    return setupOpeningResults(decodeEventsPayload(blob) as Pick<ReplayEvents, 'units' | 'kills'>, players, vehicles)
  } catch {
    // A corrupt or unsupported blob supplies no opening evidence. Its scoreboard can still be used.
    return new Map()
  }
}

interface OpeningTrack {
  vehicle: string
  start: number
  end: number
}

/** Attribute the first two minutes after each player's first tracked spawn. */
export function setupOpeningResults(
  events: Pick<ReplayEvents, 'units' | 'kills'>, players: readonly SetupOpeningPlayer[], vehicles: VehicleDict,
): Map<string, SetupOpeningResult> {
  const roster = new Map(players.map(([id, team, first]) => [id, { team, first }]))
  const starts = new Map<string, { first: OpeningTrack; next: number }>()
  for (const unit of events.units) {
    if (!roster.get(unit.userId)?.first || !unit.path.length) continue
    const vehicle = vehicleIdOfModel(unit.model)
    if (!vehicles[vehicle] || /^(?:uav|ucav)_/.test(vehicle)) continue
    const start = unit.path[0]!.t
    const end = unit.path.at(-1)!.t
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) continue
    const recorded = starts.get(unit.userId)
    if (!recorded || start < recorded.first.start) {
      starts.set(unit.userId, { first: { vehicle, start, end }, next: recorded?.first.start ?? Infinity })
    } else {
      recorded.next = Math.min(recorded.next, start)
    }
  }

  const openings = new Map<string, { first: OpeningTrack; next: number; loss: number }>()
  for (const [id, { first, next }] of starts) {
    if (first.vehicle === roster.get(id)!.first && next > first.start) openings.set(id, { first, next, loss: Infinity })
  }
  for (const kill of events.kills) {
    const opening = openings.get(kill.victimId)
    if (!opening || !Number.isFinite(kill.time) || kill.time < opening.first.start || kill.time >= opening.next) continue
    if (vehicleIdOfModel(kill.victimModel) === opening.first.vehicle) opening.loss = Math.min(opening.loss, kill.time)
  }

  const results = new Map<string, SetupOpeningResult>()
  for (const [id, { first, next, loss }] of openings) {
    const end = first.start + OPENING_MS
    const lost = loss <= end
    // Treat incomplete tracks as missing evidence. A matching loss can end the window early.
    if (lost || (next >= end && first.end >= end)) results.set(id, { kills: 0, airKills: 0, lost })
  }
  for (const kill of events.kills) {
    const result = results.get(kill.killerId)
    if (!result || !Number.isFinite(kill.time)) continue
    const { first, next, loss } = openings.get(kill.killerId)!
    if (kill.time < first.start || kill.time > Math.min(first.start + OPENING_MS, loss) || kill.time >= next
      || vehicleIdOfModel(kill.killerModel) !== first.vehicle) continue
    const victim = roster.get(kill.victimId)
    if (!victim || victim.team === roster.get(kill.killerId)!.team) continue
    const vehicle = vehicleIdOfModel(kill.victimModel)
    if (/^(?:uav|ucav)_/.test(vehicle)) continue
    result.kills++
    const cls = vehicles[vehicle]?.cls
    if (cls === 'F' || cls === 'H') result.airKills++
  }
  return results
}
