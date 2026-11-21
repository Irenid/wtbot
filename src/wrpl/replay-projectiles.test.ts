import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EcsObject, EntityManager, type EcsEntity } from './ecs.js'
import { ReplayProjectileParser } from './replay-projectiles.js'

function entity(uid: number, userId = '', template = 'tank+player_unit'): EcsEntity {
  const data = new EcsObject()
  data.add('uid', uid)
  data.add('userId', userId)
  return { data, template }
}

function describe(unit: EcsEntity): { userId: string; model: string } {
  return { userId: String(unit.data.get('userId')), model: unit.template }
}

function varint(n: number): number[] {
  const bytes: number[] = []
  while (n > 127) {
    bytes.push((n & 127) | 128)
    n >>>= 7
  }
  return [...bytes, n]
}

function hit(target: number, generation: number, attacker: number, projectileIndex: number, damage = false): Buffer {
  const key = Buffer.alloc(6)
  key.writeUInt16LE(0x800 | attacker)
  key.writeUInt32LE(projectileIndex * 1024 + 1, 2)
  const header = Buffer.from([0xff, 0x0f, ...varint(target * 1024 + generation), damage ? 0x17 : 0xe9, damage ? 0xf1 : 0xf0])
  const fieldTable = damage
    ? Buffer.concat([Buffer.from([13, 0, 0x0a]), key, Buffer.from([0, 0, 0x80, 0x3f, 0x06, 0x10])])
    : Buffer.concat([Buffer.from([10, 0, 0x02, 48]), key, Buffer.from([0x07, 0])])
  return Buffer.concat([header, fieldTable])
}

function storePoint(extendedId: number, x: number): Buffer {
  const bytes = Buffer.alloc(16)
  bytes.writeUInt32LE(extendedId)
  bytes.writeFloatLE(x, 4)
  const asBits = (byte: number): string => byte.toString(2).padStart(8, '0')
  const id = Array.from(bytes.subarray(0, 4), asBits).join('')
  const point = Array.from(bytes.subarray(4), asBits).join('')
  // One rocket. It has position-only sync with three full floats. No bombs or torpedoes.
  const bits = `0000000111${id}1${point}${'0'.repeat(16)}`
  const body = Buffer.from(bits.padEnd(Math.ceil(bits.length / 8) * 8, '0').match(/.{8}/g)!.map((s) => parseInt(s, 2)))
  return Buffer.concat([Buffer.from([2, 0x58, 0x1a, 0xf1, ...varint(bits.length)]), body])
}

test('records a projectile once per victim and excludes bots, self-hits and stale ECS IDs', () => {
  const entities = new EntityManager()
  entities.addEntity(0x40_0004, entity(35, '101'))
  entities.addEntity(0x40_0007, entity(36, '102'))
  entities.addEntity(0x40_0008, entity(37, '103'))
  entities.addEntity(0x40_0009, entity(38, '-1'))
  entities.addEntity(0x40_000a, entity(39, '101'))
  const parser = new ReplayProjectileParser(entities, describe)
  parser.parse(hit(7, 0, 35, 7), 10)
  parser.parse(hit(9, 1, 35, 7), 11)
  parser.parse(hit(10, 1, 35, 7), 12)
  parser.parse(hit(7, 1, 38, 7), 13)
  parser.parse(hit(7, 1, 35, 7), 14)
  parser.parse(hit(7, 1, 35, 7, true), 15)
  parser.parse(hit(8, 1, 35, 7, true), 16)
  assert.deepEqual(parser.finish().map(({ time, victimId, path }) => [time, victimId, path]), [
    [14, '102', undefined],
    [16, '103', undefined],
  ])
  assert.deepEqual(parser.finish()[0]?.damage, { time: 15, amount: 1 })
  assert.equal(parser.finish()[0]?.visualReport, true)
})

test('keeps matching observed points only up to a confirmed hit', () => {
  const entities = new EntityManager()
  entities.addEntity(0x40_0004, entity(35, '101'))
  entities.addEntity(0x40_0007, entity(36, '102'))
  entities.addEntity(0x40_0008, entity(37, '103'))
  entities.addEntity(0x40_001c, entity(50, '', 'rocket'))
  const parser = new ReplayProjectileParser(entities, describe, {
    positionOf: (uid) => ({ t: 100, x: uid === 36 ? 15 : 2_015, y: 0, z: 0 }),
  })

  const extendedId = 28 * 1024 + 1
  parser.parse(storePoint(extendedId, 5), 30)
  parser.parse(storePoint(extendedId, 10), 80)
  parser.parse(storePoint(extendedId, 20), 130)
  parser.parse(hit(7, 1, 35, extendedId >>> 10), 100)
  parser.parse(hit(8, 1, 35, extendedId >>> 10), 100)

  const [first, second] = parser.finish()
  assert.deepEqual(first?.path, {
    source: 'recorded',
    points: [{ t: 30, x: 5, y: 0, z: 0 }, { t: 80, x: 10, y: 0, z: 0 }],
  })
  assert.equal(second?.path, undefined)
  assert.deepEqual(parser.finishTrackedStores(), [{
    entityId: 0x40_001c, kind: 'rocket', first: { t: 30, x: 5, y: 0, z: 0 }, last: { t: 130, x: 20, y: 0, z: 0 },
  }])
})
