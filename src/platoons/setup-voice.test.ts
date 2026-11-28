import assert from 'node:assert/strict'
import test from 'node:test'
import { STAGE_SWITCH_DELAY_SEC } from '../clan-season.js'
import { planPlatoons } from './plan.js'
import { buildVoiceSetupPlan, type VoiceSetupRequest } from './setup-voice.js'
import type { SetupContext, SetupReplay } from './setup.js'

const startsAt = 1_790_000_000
const now = startsAt + STAGE_SWITCH_DELAY_SEC + 3_600
const request: VoiceSetupRequest = {
  clan: 'fixture', roomIds: ['room'],
  candidates: Array.from({ length: 9 }, (_, index) => ({
    userId: `p${index}`, nick: `p${index}`, room: index > 0 && index < 8 ? 'room' : null,
    deaf: false, standing: 'member', strength: -index, since: 0,
  })),
}
const context: SetupContext = {
  cap: 9.7, now, stages: [{ startsAt, endsAt: now + 86_400, maxBr: 9.7 }],
  vehicles: { tank: { name: 'Tank', cls: 'T', country: 'x', groundRbBr: 9.7 } },
  players: request.candidates.map((_, key) => ({
    key, accountId: String(key + 1), required: false, psr: null,
    rows: Array.from({ length: 20 }, (_, index): SetupReplay => ({
      startTime: now - 600 - index, endTime: now - index,
      won: key > 0, kills: key > 0 ? 2 : 0, deaths: 1, assists: 0,
      vehicle: 'tank', played: ['tank'], lineup: ['tank'],
    })),
  })),
}

test('voice setups use jointly scored players and vehicles to fill a short room', () => {
  assert.equal(planPlatoons(request.roomIds, request.candidates).rooms[0]?.calls[0]?.userId, 'p0')
  const result = buildVoiceSetupPlan(request, context)
  assert.equal(result.plan.rooms[0]?.calls[0]?.userId, 'p8')
  assert.deepEqual(result.assignments.map(([id]) => id), ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'])
  assert.ok(result.assignments.every(([, assignment]) => assignment.vehicle === 'Tank'))
})

test('the completed voice team includes vehicle replacements even without a teammate fit', () => {
  const backup = { ...context.vehicles['tank']!, name: 'Backup tank' }
  const players = context.players.map(player => player.key === 8
    ? { ...player, accountVehicles: [{ vehicleId: 'backup', battles: 30 }] } : player)
  const result = buildVoiceSetupPlan({ ...request, vehicleAlternatives: true }, {
    ...context, players, vehicleAlternatives: true, vehicles: { ...context.vehicles, backup },
  })
  const seat = result.assignments.find(([id]) => id === 'p8')?.[1]
  assert.equal(seat?.vehicleId, 'tank')
  assert.deepEqual(seat.alternatives?.map(alternative => alternative.vehicleId), ['backup'])
  assert.ok(seat.alternatives[0]!.scoreDifference < 0)
})

test('voice setups preserve solo membership when a linked account cannot fill a separate seat', () => {
  const players = context.players.map(player => player.key === 0 || player.key === 8 ? { ...player, accountId: '2' } : player)
  const result = buildVoiceSetupPlan(request, { ...context, players })
  assert.deepEqual(result.plan, planPlatoons(request.roomIds, request.candidates))
  assert.equal(result.assignments.length, 7)
})

test('a solo swap must improve the whole role assignment and have a known vehicle for the incoming player', () => {
  const fullRoom: VoiceSetupRequest = {
    ...request, candidates: request.candidates.map((candidate, index) => ({ ...candidate, room: index ? 'room' : null })),
  }
  const swap = planPlatoons(fullRoom.roomIds, fullRoom.candidates).rooms[0]?.swap
  assert.deepEqual(swap, { userId: 'p0', from: null, out: 'p8' })
  const weaker = buildVoiceSetupPlan(fullRoom, context)
  assert.equal(weaker.plan.rooms[0]?.swap, null)
  assert.deepEqual(weaker.plan.waiting.map(({ userId }) => userId), ['p0'])

  const improved = (vehicle: string | null) => context.players.map(player => player.key === 0
    ? { ...player, rows: player.rows.map(row => ({
      ...row, won: true, kills: 10, deaths: 0, assists: 2, vehicle, played: vehicle ? [vehicle] : [], lineup: vehicle ? [vehicle] : [],
    })) } : player)
  assert.deepEqual(buildVoiceSetupPlan(fullRoom, { ...context, players: improved('tank') }).plan.rooms[0]?.swap, swap)
  assert.equal(buildVoiceSetupPlan(fullRoom, { ...context, players: improved(null) }).plan.rooms[0]?.swap, null)
})

test('a voice swap keeps vehicle coverage and tries the next suitable waiting member', () => {
  const fullRoom: VoiceSetupRequest = {
    ...request, candidates: request.candidates.map((candidate, index) => ({ ...candidate, room: index ? 'room' : null })),
  }
  const vehicles = { ...context.vehicles, fighter: { name: 'Fighter', cls: 'F', country: 'x', groundRbBr: 9.7 } } as const
  const players = context.players.map(player => player.key >= 5 ? player : {
    ...player, rows: player.rows.map(row => ({
      ...row, won: true, kills: player.key === 0 ? 10 : row.kills, vehicle: 'fighter', played: ['fighter'], lineup: ['fighter'],
    })),
  })
  const fit = { ...context, vehicles, players }
  const baseline = buildVoiceSetupPlan(fullRoom, fit)
  assert.equal(baseline.assignments.filter(([, assignment]) => assignment.vehicle !== null).length, 8)
  assert.equal(baseline.plan.rooms[0]?.swap, null)

  const waiting = { ...fullRoom.candidates[0]!, userId: 'p9', nick: 'p9', strength: -0.5 }
  const reserve = { ...players[8]!, key: 9, accountId: '10', rows: players[8]!.rows.map(row => ({ ...row, kills: 8, deaths: 0 })) }
  const result = buildVoiceSetupPlan({ ...fullRoom, candidates: [...fullRoom.candidates, waiting] },
    { ...fit, players: [...players, reserve] })
  assert.deepEqual(result.plan.rooms[0]?.swap, { userId: 'p9', from: null, out: 'p8' })
  assert.deepEqual(result.plan.waiting.map(({ userId }) => userId), ['p0'])
})
