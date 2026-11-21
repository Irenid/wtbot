import assert from 'node:assert/strict'
import test from 'node:test'
import { ReplayModuleParser } from './replay-module-events.js'

const DESTROYED = 0xd9bb0dac
const RESTORED = 0xde21ef85
const REPAIR = 0xa4b66e01
const TARGET_ID = 17 + 3 * 2 ** 22
const resolveTarget = (entityId: number) => entityId === TARGET_ID
  ? { userId: '1', model: 'tankModels/test' }
  : undefined

function classCatalog(): Buffer {
  // A client hash precedes the three deliberately unsorted server hashes.
  const bytes = Buffer.alloc(20)
  bytes.writeUInt16LE(4, 0)
  for (const [index, hash] of [DESTROYED, RESTORED, REPAIR, DESTROYED].entries()) {
    bytes.writeUInt32LE(hash, 2 + 4 * index)
  }
  bytes.writeUInt16LE(1, 18)
  return bytes
}

function message(index: 0 | 1 | 2, body: Buffer, compressed = false): Buffer {
  const control = compressed ? 0x21 : 0x20
  const classHeader = (index << 6) | (index === 0 ? 0 : 0x20)
  const header = Buffer.from([control, (17 << 2) | 2, 0, 3, classHeader])
  return compressed ? Buffer.concat([header, Buffer.from([body.length << 4]), body]) : Buffer.concat([header, body])
}

function moduleBody(value: number, kind: 'destroyed' | 'restored'): Buffer {
  const bytes = Buffer.alloc(kind === 'destroyed' ? 6 : 8)
  bytes.writeUInt16LE(5, 0)
  bytes.writeUInt16LE(900, 2)
  if (kind === 'destroyed') bytes.writeUInt16LE(value, 4)
  else bytes.writeFloatLE(value, 4)
  return bytes
}

function repairBody(delaySec: number, remainingSec: number, flags: number): Buffer {
  const bytes = Buffer.alloc(13)
  bytes.writeInt32LE(2, 0)
  bytes.writeFloatLE(delaySec, 4)
  bytes.writeFloatLE(remainingSec, 8)
  bytes.writeUInt8(flags, 12)
  return bytes
}

test('module transitions keep the exact lifetime, partial restoration and subsequent damage', () => {
  const parser = new ReplayModuleParser()
  parser.readClassCatalog(classCatalog())
  const destroy = (time: number, tail: number): void =>
    parser.readEntityMessage(message(1, moduleBody(tail, 'destroyed')), time, resolveTarget)
  const restore = (time: number, hp: number): void =>
    parser.readEntityMessage(message(2, moduleBody(hp, 'restored')), time, resolveTarget)

  destroy(10, 0)
  destroy(10, 0xffff) // The initial notification and its companion.
  destroy(20, 0)
  restore(30, 0.25)
  restore(40, 0.25)
  restore(35, 0.5) // An older snapshot cannot rewind the module.
  restore(50, 0.5)
  destroy(60, 0xffff)
  destroy(60, 0)

  const target = { entityId: TARGET_ID, userId: '1', model: 'tankModels/test', localPartId: 5, globalPartId: 900 }
  assert.deepEqual(parser.moduleEvents, [
    { ...target, time: 10, kind: 'destroyed' },
    { ...target, time: 30, kind: 'restored', hpFraction: 0.25 },
    { ...target, time: 50, kind: 'restored', hpFraction: 0.5 },
    { ...target, time: 60, kind: 'destroyed' },
  ])

  const nextSpawn = message(1, moduleBody(0xffff, 'destroyed'))
  nextSpawn[3] = 4
  const nextId = 17 + 4 * 2 ** 22
  parser.readEntityMessage(nextSpawn, 100, entityId =>
    entityId === nextId ? { userId: '', model: target.model } : undefined)
  assert.deepEqual(parser.moduleEvents.at(-1), {
    ...target, time: 100, entityId: nextId, userId: '', kind: 'destroyed',
  })
})

test('repair timers retain exact changes and accept the packed boolean in compressed messages', () => {
  const parser = new ReplayModuleParser()
  parser.readClassCatalog(classCatalog())
  for (const [time, body] of [
    [10, repairBody(-1, -1, 0)],
    [20, repairBody(-1, -1, 0)],
    [30, repairBody(1.5, 25, 0x80)],
    [40, repairBody(-0.03125, 24.5, 0x80)],
    [50, repairBody(-0.03125, 24, 0x80)],
    [60, repairBody(-1, -1, 0)],
  ] as const) {
    parser.readEntityMessage(message(0, body, true), time, resolveTarget)
  }

  assert.deepEqual(parser.repairEvents.map(({ time, delaySec, remainingSec, withoutModsOnly }) =>
    [time, delaySec, remainingSec, withoutModsOnly]), [
    [10, -1, -1, false],
    [30, 1.5, 25, true],
    [40, -0.03125, 24.5, true],
    [50, -0.03125, 24, true],
    [60, -1, -1, false],
  ])
})

test('corrupt messages and obsolete generations do not create a damage event', () => {
  const parser = new ReplayModuleParser()
  parser.readClassCatalog(classCatalog())
  const valid = message(1, moduleBody(0, 'destroyed'))
  const badParity = Buffer.from(valid)
  badParity[4] = badParity[4]! ^ 0x20
  const staleEntity = Buffer.from(valid)
  staleEntity[3] = 2
  for (const bad of [badParity, staleEntity, valid.subarray(0, -1), message(2, moduleBody(Infinity, 'restored'))]) {
    parser.readEntityMessage(bad, 10, resolveTarget)
  }
  parser.readClassCatalog(classCatalog().subarray(0, -1))
  parser.readEntityMessage(valid, 10, resolveTarget)
  assert.deepEqual(parser.moduleEvents, [])
})
