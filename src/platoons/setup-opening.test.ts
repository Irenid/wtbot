import assert from 'node:assert/strict'
import test from 'node:test'
import type { ReplayEvents, ReplayUnitPath } from '../wrpl/replay-events.js'
import type { VehicleDict } from '../wrpl/vehicles.js'
import { setupOpeningResults, type SetupOpeningPlayer } from './setup-opening.js'

const vehicle = { name: 'Test vehicle', country: 'test', cls: 'T' } as const
const vehicles: VehicleDict = { tank: vehicle, plane: { ...vehicle, cls: 'F' }, uav_drone: { ...vehicle, cls: 'F' } }
const players: readonly SetupOpeningPlayer[] = [['1', 1, 'tank'], ['2', 2, 'plane'], ['3', 1, 'tank'], ['4', 1, 'tank']]

function track(userId: string, model: string, first: number, last: number): ReplayUnitPath {
  return { userId, model, source: 'ground', path: [first, last].map(t => ({ t, x: 0, y: 0, z: 0 })) }
}

function kill(time: number, killerId: string, victimId: string, killerModel = 'tankModels/tank', victimModel = 'plane') {
  return { time, killerId, victimId, killerModel, victimModel, killerPos: null, victimPos: null, weapon: '' }
}

test('opening evidence counts enemy kills only through the first vehicle loss', () => {
  const events: Pick<ReplayEvents, 'units' | 'kills'> = {
    units: [track('1', 'tank', 80_000, 190_000), track('1', 'tank', 30_000, 62_000),
      track('2', 'plane', 35_000, 170_000), track('3', 'tank', 31_000, 160_000)],
    kills: [kill(15_000, '1', '2'), kill(50_000, '1', '3'), kill(53_000, '1', '2', 'tank', 'uav_drone'),
      kill(61_000, '1', '2'), kill(61_000, '2', '1', 'plane', 'tank'), kill(90_000, '1', '2')],
  }
  const results = setupOpeningResults(events, players, vehicles)
  assert.deepEqual(results.get('1'), { kills: 1, airKills: 1, lost: true })
  assert.deepEqual(results.get('2'), { kills: 1, airKills: 0, lost: true })
})

test('opening evidence measures two minutes from the spawn and censors interrupted tracks', () => {
  const events: Pick<ReplayEvents, 'units' | 'kills'> = {
    units: [track('1', 'tank', 90_000, 220_000), track('1', 'uav_drone', 110_000, 160_000),
      track('3', 'tank', 25_000, 80_000), track('4', 'tank', 30_000, 160_000), track('4', 'plane', 85_000, 200_000)],
    kills: [kill(209_999, '1', '2'), kill(210_001, '1', '2'), kill(160_000, '2', '4', 'plane', 'tank')],
  }
  const results = setupOpeningResults(events, players, vehicles)
  assert.deepEqual([...results], [['1', { kills: 1, airKills: 1, lost: false }]])
})
