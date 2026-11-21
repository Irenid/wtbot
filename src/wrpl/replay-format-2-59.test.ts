import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { EcsObject, EcsParser, ECS_CONSTRUCT_PREFIX_VERSION, EntityManager, UnsupportedEcsConstructFormatError, type ComponentHashMaps } from './ecs.js'
import { extractReplayEventsProfiled, packetStreamCodec } from './replay-events.js'
import { InvalidReplayPartError } from './replay-part-integrity.js'
import { parseWrplHeader } from './replay.js'

const emptyMaps: ComponentHashMaps = {
  componentNames: new Map(),
  dataComponents: new Map(),
  componentParsers: new Map(),
  dataComponentParsers: new Map(),
} as unknown as ComponentHashMaps

/** Блок construct одной сущности по новому шаблону без компонентов. */
function constructBlock(prefix: number | null, templateId = 0x01): Buffer {
  const name = templateId === 0x01 ? 'test' : 'next'
  return Buffer.from([
    templateId,
    name.length, ...Buffer.from(name), // имя шаблона
    0x00, 0x00, // число компонентов шаблона
    ...(prefix === null ? [] : [prefix]), // байт формата 2.59
    0x00, // сколько компонентов пришло
  ])
}

/** Пакет типа 6 (0x24) с одной сущностью (EID 1). */
function constructPacket(prefix: number | null): Buffer {
  const block = constructBlock(prefix)
  return Buffer.from([0x24, 0x00, 0x05, 0x00, block.length, ...block])
}

/** Пакет с двумя сущностями: EID 1 и EID 2. */
function twoEntityPacket(first: Buffer, second: Buffer): Buffer {
  return Buffer.from([0x24, 0x01, 0x05, 0x00, first.length, ...first, 0x09, 0x00, second.length, ...second])
}

test('поток пакетов 2.59 распознаётся как zstd, прежние реплеи — как zlib', () => {
  assert.equal(packetStreamCodec(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00])), 'zstd')
  assert.equal(packetStreamCodec(Buffer.from([0x78, 0x01, 0x00, 0x44])), 'zlib')
  assert.equal(packetStreamCodec(Buffer.from([0x28, 0xb5])), 'zlib')
})

test('the ECS construct prefix is present from 2.59 and must be zero', () => {
  const legacy = new EcsParser(emptyMaps)
  legacy.useReplayVersion(ECS_CONSTRUCT_PREFIX_VERSION - 1)
  legacy.parsePacket(constructPacket(null))
  assert.equal(legacy.mgr.entities.get(1)?.template, 'test')

  const current = new EcsParser(emptyMaps)
  current.useReplayVersion(ECS_CONSTRUCT_PREFIX_VERSION)
  current.parsePacket(constructPacket(0))
  const valid = current.mgr.entities.get(1)
  assert.equal(valid?.template, 'test')
  current.parsePacket(Buffer.from([0x24, 0, 0x05, 0, 3, 1, 1, 0])) // Same entity and cached template, unsupported prefix.
  assert.equal(current.mgr.entities.get(1), valid)
  assert.doesNotThrow(() => current.assertSupportedConstructFormat())
})

test('a malformed ECS template or component block leaves later entities readable', () => {
  for (const malformed of [constructBlock(0).subarray(0, 3), constructBlock(0).subarray(0, -1), constructBlock(1)]) {
    const parser = new EcsParser(emptyMaps)
    parser.useReplayVersion(ECS_CONSTRUCT_PREFIX_VERSION)
    parser.parsePacket(twoEntityPacket(malformed, constructBlock(0, 0x02)))
    assert.equal(parser.entityErrors.length, 1)
    assert.equal(parser.mgr.entities.get(2)?.template, 'next')
    assert.doesNotThrow(() => parser.assertSupportedConstructFormat())
  }
})

test('replacing an ECS generation retires its previous UID even when the new UID differs', () => {
  const retired: number[] = []
  const mgr = new EntityManager(uid => retired.push(uid))
  const entity = (uid: number) => {
    const data = new EcsObject()
    data.add('uid', uid)
    return { template: 'vehicle', data }
  }
  const firstGeneration = 42
  const nextGeneration = firstGeneration + 2 ** 22
  mgr.addEntity(firstGeneration, entity(10))
  const updated = entity(10)
  mgr.addEntity(firstGeneration, updated)
  assert.deepEqual(retired, [])
  assert.equal(mgr.getById(firstGeneration), updated)
  const replacement = entity(11)
  mgr.addEntity(nextGeneration, replacement)
  assert.deepEqual(retired, [10])
  assert.equal(mgr.getById(firstGeneration), undefined)
  assert.equal(mgr.uidLookup.has(10), false)
  assert.equal(mgr.getById(nextGeneration), replacement)
  assert.equal(mgr.uidLookup.get(11), replacement)
})

test('an unsupported ECS construct prefix rejects the replay at the event parsing boundary', () => {
  const part = readFileSync('benchmarks/fixtures/replays/2b315cb70032e95f/0000.wrpl')
  const header = part.subarray(0, 1234 + parseWrplHeader(part).settingsBlkSize)
  const entityPacket = constructPacket(1)
  const stream = Buffer.concat([
    Buffer.from([0x80 | (entityPacket.length + 6), 6, 0, 0, 0, 0, 0]), entityPacket,
    Buffer.from([0x86, 0, 0, 0, 0, 0, 0]),
  ])
  const replay = Buffer.concat([header, zstdCompressSync(stream)])
  assert.throws(() => extractReplayEventsProfiled([replay], emptyMaps), UnsupportedEcsConstructFormatError)
})

test('failure to decompress a replay part identifies the invalid part', () => {
  const part = Buffer.from(readFileSync('benchmarks/fixtures/replays/06feb0d100099a2e/0002.wrpl'))
  const headerSettings = part.readUInt16LE(748)
  part.fill(0x00, 1234 + headerSettings, 1234 + headerSettings + 8)
  assert.throws(() => extractReplayEventsProfiled([part], emptyMaps), { name: InvalidReplayPartError.name, partNumber: 2 })
})
