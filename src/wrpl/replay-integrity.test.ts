import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { decodeEventsBlob, parseBattleParts } from './battle-transform.js'
import { BitReader } from './bit-reader.js'
import { EcsDictionaryError, ensureEcsHashesJson, parseComponentHashMaps, refreshEcsHashesJson } from './ecs.js'
import { hasFinalReplayResults } from './ingest-scheduler.js'
import { deserializeIdFields32, iteratePackets, type RawPacket } from './packet-stream.js'
import { InvalidReplayPartError } from './replay-part-integrity.js'
import { parseWrplHeader } from './replay.js'

const fixture = 'benchmarks/fixtures/replays/2b315cb70032e95f'
const hashesPath = 'data/ecshashes.json'
const needsHashes = { skip: !existsSync(hashesPath) && `needs ${hashesPath} (CI downloads it)` }

function fixtureParts(): Buffer[] {
  return Array.from({ length: 6 }, (_, index) => readFileSync(`${fixture}/000${index}.wrpl`))
}

function streamStart(part: Buffer): number {
  return 1234 + parseWrplHeader(part).settingsBlkSize
}

function replaceStream(part: Buffer, stream: Buffer): Buffer {
  const start = streamStart(part)
  const packed = zstdCompressSync(stream)
  const { resultsBlkOffset } = parseWrplHeader(part)
  if (resultsBlkOffset === 0) return Buffer.concat([part.subarray(0, start), packed])
  const header = Buffer.from(part.subarray(0, start))
  header.writeInt32LE(start + packed.length, 684)
  return Buffer.concat([header, packed, part.subarray(resultsBlkOffset)])
}

function framePacket({ type, time, payload }: Omit<RawPacket, 'seq'>): Buffer[] {
  const header = Buffer.alloc(11)
  header.writeUInt32LE(6 + payload.length, 1)
  header[5] = type
  header.writeUInt32LE(time, 7)
  return [header, payload]
}

function partPackets(part: Buffer): RawPacket[] {
  const end = parseWrplHeader(part).resultsBlkOffset || part.length
  return [...iteratePackets(zstdDecompressSync(part.subarray(streamStart(part), end)))]
}

function addBeforeBattleEnd(part: Buffer, type: number, payload: Buffer): Buffer {
  const frames: Buffer[] = []
  for (const packet of partPackets(part)) {
    if (packet.type === 0) frames.push(...framePacket({ type, time: packet.time, payload }))
    frames.push(...framePacket(packet))
  }
  return replaceStream(part, Buffer.concat(frames))
}

test('a single bad part rejects a replay with complete results', needsHashes, async () => {
  const parts = fixtureParts()
  const hashes = readFileSync(hashesPath, 'utf8')
  const corrupt = Buffer.from(parts[0]!)
  corrupt.fill(0, streamStart(corrupt), streamStart(corrupt) + 8)
  await assert.rejects(() => parseBattleParts([corrupt, ...parts.slice(1)], new Map(), {}, hashes), {
    name: InvalidReplayPartError.name,
    partNumber: 0,
  })

  const corruptResults = Buffer.from(parts[5]!)
  corruptResults[parseWrplHeader(corruptResults).resultsBlkOffset] = 0xff
  await assert.rejects(() => parseBattleParts([...parts.slice(0, 5), corruptResults], new Map(), {}, hashes), {
    name: InvalidReplayPartError.name,
    partNumber: 5,
  })

  const interior = parts[3]!
  const stream = zstdDecompressSync(interior.subarray(streamStart(interior)))
  const packets = [...iteratePackets(stream)]
  const missingTerminator = Buffer.concat(packets.slice(0, -1).flatMap(framePacket))
  for (const partial of [stream.subarray(0, 2), missingTerminator]) {
    const damaged = [...parts]
    damaged[3] = replaceStream(interior, partial)
    await assert.rejects(() => parseBattleParts(damaged, new Map(), {}, hashes), {
      name: InvalidReplayPartError.name,
      partNumber: 3,
    })
  }
})

test('a short API duration cannot turn intermediate results into a complete battle', needsHashes, async () => {
  const hashes = readFileSync(hashesPath, 'utf8')
  const parts = fixtureParts()
  const early = await parseBattleParts(parts.slice(0, 2), new Map(), {}, hashes)
  assert.equal(early.summary.finalPacket, false)
  assert.equal(hasFinalReplayResults(early.results, 95, early.summary.finalPacket), false)
  const complete = await parseBattleParts(parts, new Map(), {}, hashes)
  assert.equal(complete.summary.finalPacket, true)
  assert.equal(complete.summary.kills, 11)
  assert.equal(hasFinalReplayResults(complete.results, 95, complete.summary.finalPacket), true)
})

test('duplicate parts and parts from another match cannot supply the results', async () => {
  const parts = fixtureParts()
  const foreign = readFileSync('benchmarks/fixtures/replays/0749dba8001f4b62/0003.wrpl')
  await assert.rejects(() => parseBattleParts([parts[0]!, parts[0]!], new Map(), {}, ''), /Duplicate WRPL part 0/)
  await assert.rejects(() => parseBattleParts([parts[0]!, foreign], new Map(), {}, ''), /does not match the server replay header/)
})

test('recognized replay fields advance by their declared width', () => {
  // Two fields: #1 has 64 bits (its reader uses only 32), #3 has 16 bits.
  const reader = new BitReader(Buffer.from([13, 0, 0x0a, 55, 0, 0, 0, 0x66, 0x55, 0x44, 0x33, 42, 0, 0b10101100]))
  const values: number[] = []
  deserializeIdFields32(reader, (field) => {
    values.push(field === 1 ? reader.readU32() : reader.readU16())
  })
  assert.deepEqual(values, [55, 42])
})

test('a dictionary without the UID mapping cannot be used to parse a battle', needsHashes, () => {
  const hashes = JSON.parse(readFileSync(hashesPath, 'utf8')) as { dataComponents: Record<string, { name: string }> }
  for (const [key, component] of Object.entries(hashes.dataComponents)) {
    if (component.name === 'uid') delete hashes.dataComponents[key]
  }
  assert.throws(() => parseComponentHashMaps(JSON.stringify(hashes)), EcsDictionaryError)
})

test('ECS dictionary changes reload from disk and concurrent refreshes share one request', async (t) => {
  const cwd = process.cwd()
  const directory = mkdtempSync(path.join(tmpdir(), 'wtbot-ecs-cache-'))
  const initial = '{"components": {}, "dataComponents": {}}'
  const replaced = '{"components": {}, "dataComponents": {}, "local": true}'
  const downloaded = '{"components": {}, "dataComponents": {}, "upstream": true}'
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(downloaded))
  try {
    process.chdir(directory)
    mkdirSync('data')
    writeFileSync(hashesPath, initial)
    assert.equal(await ensureEcsHashesJson(), initial)
    writeFileSync(hashesPath, replaced)
    assert.equal(await ensureEcsHashesJson(), replaced)
    assert.deepEqual(await Promise.all([refreshEcsHashesJson(), refreshEcsHashesJson()]), [downloaded, downloaded])
    assert.equal(await refreshEcsHashesJson(), downloaded)
    assert.equal(fetch.mock.callCount(), 1)
  } finally {
    process.chdir(cwd)
    rmSync(directory, { recursive: true, force: true })
  }
})

test('sparse flight updates preserve recent kill coordinates from earlier packets', needsHashes, async () => {
  const hashes = readFileSync(hashesPath, 'utf8')
  const parts = fixtureParts()
  const part = parts[3]!
  const stream = zstdDecompressSync(part.subarray(streamStart(part)))
  const packets: Buffer[] = []
  for (const packet of iteratePackets(stream)) {
    const { payload } = packet
    if (packet.type === 4 && payload.length >= 4 && payload.readUInt32BE(0) === 0x025858f0) {
      // An empty flight update contains only the terminating UID 0x7ff.
      packets.push(...framePacket({ type: 2, time: packet.time, payload: Buffer.from([0xff, 0x87, 0x80]) }))
    }
    packets.push(...framePacket(packet))
  }
  const baseline = decodeEventsBlob((await parseBattleParts(parts, new Map(), {}, hashes)).battle.eventsBlob)
  parts[3] = replaceStream(part, Buffer.concat(packets))
  const withSparseUpdates = decodeEventsBlob((await parseBattleParts(parts, new Map(), {}, hashes)).battle.eventsBlob)
  assert.equal(baseline.kills.filter((kill) => kill.victimPos !== null).length, 11)
  assert.deepEqual(withSparseUpdates.kills, baseline.kills)
})

test('malformed slots are ignored atomically and late roster changes leave the winner intact', needsHashes, async () => {
  const parts = fixtureParts()
  const hashes = readFileSync(hashesPath, 'utf8')
  const original = await parseBattleParts(parts, new Map(), {}, hashes)
  const originalEvents = decodeEventsBlob(original.battle.eventsBlob)
  const lastWin = parts.flatMap(partPackets).findLast(({ type, payload }) => type === 4 && payload.length >= 12
    && payload.readUInt32BE() === 0x025878f0 && payload.subarray(12, 12 + payload[11]!).toString() === 'hidden_win_streak')
  assert.ok(lastWin)
  const slot = lastWin.payload[7]!
  const message = (fields: number[]): Buffer => Buffer.from([fields.length + 2, 0, slot, 0x70, ...fields])
  const payload = Buffer.concat([
    Buffer.from([0x02, 0x58, 0x2d, 0xf0, 0, 2, 0]),
    // Title is valid; the following team field declares only one bit.
    message([8, 0, 2, 0x40, 1, 65, 0x80, 0x69, 0x64]),
    // A later well-formed update in the same packet sets team 1.
    message([6, 0, 1, 0x40, 1, 0x90, 0x40]),
  ])
  parts[5] = addBeforeBattleEnd(parts[5]!, 4, payload)
  const parsed = await parseBattleParts(parts, new Map(), {}, hashes)
  const updated = decodeEventsBlob(parsed.battle.eventsBlob).players.find(player => player.slot === slot)
  assert.equal(original.battle.teamWon, 2)
  assert.equal(parsed.battle.teamWon, 2)
  assert.equal(updated?.team, 1)
  assert.equal(updated?.title, originalEvents.players.find(player => player.slot === slot)?.title)
  assert.ok(parsed.summary.errors.some(error => error.includes('Replay field 9 exceeds its declared width')))
})

/** The fixture already has this UID's ground track; declare a different entity using it at the end. */
function reboundGroundEntity(uid: number, slot: number): Buffer {
  const variable = (value: number): Buffer => Buffer.from([(value & 0x7f) | 0x80, (value >>> 7) & 0x7f])
  const u32 = (value: number): Buffer => {
    const bytes = Buffer.alloc(4)
    bytes.writeUInt32LE(value)
    return bytes
  }
  const name = Buffer.from('replacement')
  const block = Buffer.concat([
    variable(16_000), Buffer.from([name.length]), name, Buffer.from([3, 0]),
    variable(16_000), u32(0x5cc7e6cd), u32(0x95e97e5e), // uid: int
    variable(16_001), u32(0xf3d0556d), u32(0x95e97e5e), // unit__playerId: int
    variable(16_002), u32(0x1e9a352c), u32(0x33e97a7b), // unit__className: string
    Buffer.from([0, 3, 0]), u32(uid), Buffer.from([0]), u32(slot), Buffer.from([0]),
    Buffer.from('tankModels/replacement\0'),
  ])
  assert.ok(block.length < 128)
  return Buffer.concat([Buffer.from([0x24, 0, 0x02, 0x80, 0x80, block.length]), block])
}

test('reusing a vehicle UID leaves its earlier track attached to its original owner', needsHashes, async () => {
  const parts = fixtureParts()
  const hashes = readFileSync(hashesPath, 'utf8')
  const original = decodeEventsBlob((await parseBattleParts(parts, new Map(), {}, hashes)).battle.eventsBlob)
  const owner = original.players.find(player => player.slot === 8)
  const path = original.units.find(unit => unit.source === 'ground' && unit.userId === owner?.userId && unit.path[0]?.t === 29_808)
  assert.ok(path)
  parts[5] = addBeforeBattleEnd(parts[5]!, 6, reboundGroundEntity(50, 11))
  const parsed = await parseBattleParts(parts, new Map(), {}, hashes)
  const updated = decodeEventsBlob(parsed.battle.eventsBlob)
  assert.deepEqual(updated.units.find(unit => unit.source === path.source && unit.path[0]?.t === 29_808), path)
  assert.equal(updated.units.some(unit => unit.model === 'tankModels/replacement'), false)
})

test('the kill packet supplies the attacker when its ECS UID is missing', needsHashes, async () => {
  const parts = fixtureParts()
  const hashes = readFileSync(hashesPath, 'utf8')
  const original = decodeEventsBlob((await parseBattleParts(parts, new Map(), {}, hashes)).battle.eventsBlob)
  const frames: Buffer[] = []
  const time = 116_720
  for (const packet of partPackets(parts[3]!)) {
    if (packet.time === time && packet.type === 4 && packet.payload.length >= 4 && packet.payload.readUInt32BE() === 0x025858f0) {
      const payload = Buffer.from(packet.payload)
      const reader = new BitReader(payload.subarray(4))
      deserializeIdFields32(reader, (field) => {
        if (field !== 4) return
        assert.equal(reader.bitOffset % 8, 0)
        const offset = 4 + reader.bitOffset / 8
        const originalUid = payload.readUInt16LE(offset)
        assert.notEqual(originalUid & 0x7ff, 0x7ff)
        payload.writeUInt16LE((originalUid & ~0x7ff) | 0x7ff, offset)
      })
      frames.push(...framePacket({ ...packet, payload }))
    } else {
      frames.push(...framePacket(packet))
    }
  }
  parts[3] = replaceStream(parts[3]!, Buffer.concat(frames))
  const updated = decodeEventsBlob((await parseBattleParts(parts, new Map(), {}, hashes)).battle.eventsBlob)
  const previous = original.kills.find(kill => kill.time === time)
  const restored = updated.kills.find(kill => kill.time === time)
  assert.ok(previous?.killerId && previous.killerModel && previous.killerPos && restored)
  assert.equal(restored.killerId, previous.killerId)
  assert.equal(restored.killerModel, previous.killerModel.replace(/^.*\//, ''))
  assert.equal(restored.killerPos, null)
})
