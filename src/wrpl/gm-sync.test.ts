import assert from 'node:assert/strict'
import test from 'node:test'
import { EofError } from './bit-reader.js'
import { GmSyncParser, parseVehiclePosition, rle0kiDecompress } from './gm-sync.js'

function referenceRle0ki(src: Buffer, maxOut: number): Buffer {
  if (src.length === 0) return Buffer.alloc(0)
  const limit = src.length - 1
  const parity = src[limit]!
  if (parity !== 111 && parity !== 222) return Buffer.alloc(0)
  const out = Buffer.alloc(maxOut)
  const values = [0, 0]
  let code = -1
  let offset = 0
  let outputOffset = 0
  let superValue = -1
  for (let index = 0; index < limit; index += 1) {
    const nibbleCount = index !== limit - 1 || parity === 222 ? 2 : 1
    for (let nibble = 0; nibble < nibbleCount; nibble += 1) {
      values[0] = (src[index]! >> (nibble * 4)) & 3
      values[1] = (src[index]! >> (2 + nibble * 4)) & 3
      let count = 0
      if (code !== 4) code = values[0]!
      switch (code) {
        case 0:
          count = values[1]! + 3
          values[0] = values[1] = 0
          break
        case 3:
          count = values[1]! + 7
          values[0] = values[1] = 0
          break
        case 1:
          code = 4
          superValue = values[1]!
          count = 1
          values[0] = values[1]!
          break
        case 2:
          count = 1
          values[0] = values[1]!
          break
        case 4:
          code = -1
          count = superValue === 0 && values[0] === 0 && values[1] === 0 ? 39 : 2
          break
      }
      for (let unit = 0; unit < count; unit += 1) {
        if (outputOffset >= maxOut) throw new Error('rle0ki: выход за буфер')
        out[outputOffset] = out[outputOffset]! | (values[unit & 1]! << (offset * 2))
        offset++
        if (offset === 4) {
          offset = 0
          outputOffset++
        }
      }
    }
  }
  return out.subarray(0, offset ? outputOffset + 1 : outputOffset)
}

test('rle0ki optimized decoder совпадает с эталонным алгоритмом', () => {
  for (const parity of [111, 222]) {
    for (let first = 0; first <= 0xff; first += 1) {
      const sources = [
        Buffer.from([first, parity]),
        Buffer.from([first, first ^ 0xa5, parity]),
        Buffer.from([first, (first * 29) & 0xff, first ^ 0x5a, parity]),
      ]
      for (const source of sources) {
        assert.deepEqual(rle0kiDecompress(source, 4096), referenceRle0ki(source, 4096))
      }
    }
  }
})

test('rle0ki optimized decoder сохраняет проверку размера выхода', () => {
  const source = Buffer.from([0x00, 222])
  assert.throws(() => rle0kiDecompress(source, 0), /выход за буфер/)
  assert.throws(() => rle0kiDecompress(source, -1), /maxOut/)
})

function groundPositionState(position: { x: number; y: number; z: number }): Buffer {
  const encoded = Buffer.alloc(12)
  encoded.writeFloatLE(position.x, 0)
  encoded.writeFloatLE(position.y, 4)
  encoded.writeFloatLE(position.z, 8)
  const state = Buffer.alloc(20)
  state[1] = 0x80 // has a position
  state[7] = 0x20 // three raw floats starting at bit 59
  for (const [index, byte] of encoded.entries()) {
    state[index + 7] = state[index + 7]! | (byte >>> 3)
    state[index + 8] = (byte << 5) & 0xff
  }
  return state
}

test('a ground position survives unused vehicle fields and requires a complete prefix', () => {
  const position = { x: 123.5, y: -20.25, z: 573.75 }
  const state = groundPositionState(position)
  assert.deepEqual(parseVehiclePosition(state, false), position)
  assert.deepEqual(parseVehiclePosition(Buffer.concat([state, Buffer.alloc(16, 0xff)]), false), position)
  assert.throws(() => parseVehiclePosition(state.subarray(0, -1), false), EofError)
  assert.equal(parseVehiclePosition(Buffer.alloc(2), false), null)
})

function groundSyncPacket(...updates: [
  sequence: number,
  baseDistance: number,
  state: Buffer,
  turrets?: number,
  ammunition?: readonly (readonly number[] | null)[],
][]): Buffer {
  const body = [0, 0, updates.length, 0, 0, 0, 0, 0, 0, 0]
  let cursor = body.length * 8
  const bits = (value: number, count: number): void => {
    for (let bit = count - 1; bit >= 0; bit--) {
      const byte = cursor >>> 3
      body[byte] = (body[byte] ?? 0) | (((value >>> bit) & 1) << (7 - (cursor & 7)))
      cursor++
    }
  }
  for (const [sequence, baseDistance, state, turrets = 0, ammunition] of updates) {
    bits(0x8001 | (turrets << 1), 16) // Unit present, default flags, weapon count, compressed.
    bits(baseDistance === 0 ? 1 : 0, 1)
    bits(baseDistance, 5)
    bits(sequence & 0xff, 8)
    bits(sequence >>> 8, 5)
    if (state.length < 128) {
      bits(state.length, 8)
    } else {
      bits((state.length & 0x7f) | 0x80, 8)
      bits(state.length >>> 7, 8)
    }
    cursor = (cursor + 7) & ~7
    for (const byte of state) bits(byte, 8)
    bits(0, 1) // Optional vehicle data.
    bits(ammunition ? 1 : 0, 1)
    for (const counts of ammunition ?? []) {
      bits(counts ? 1 : 0, 1)
      if (!counts) continue
      for (let byte = 0; byte < 9; byte++) bits(0, 8)
      bits(counts.length, 8)
      for (const rounds of counts) {
        bits(rounds & 0xff, 8)
        bits(rounds >>> 8, 8)
      }
    }
    bits(0, 1) // Seeker state.
    cursor = (cursor + 7) & ~7
  }
  return Buffer.from([0x02, 0x58, 0x74, 0xf0, (cursor & 0x7f) | 0x80, cursor >>> 7, ...body])
}

test('ground deltas retain recent bases when the 13-bit sequence number wraps', () => {
  const pos = { x: 200, y: 5, z: 500 }
  const parser = new GmSyncParser()
  const state = groundPositionState(pos)
  const unchanged = Buffer.from([0xff, 0xff, 0xff, 0xff, 222]) // 20 zero bytes
  parser.parse(groundSyncPacket([7000, 0, state]), 0)
  parser.parse(groundSyncPacket([8191, 0, state]), 100)
  parser.parse(groundSyncPacket([0, 1, unchanged]), 200)
  parser.parse(groundSyncPacket([1, 2, unchanged]), 300)
  assert.deepEqual(parser.paths.get(0), [0, 100, 200, 300].map(t => ({ t, ...pos })))
})

test('a rejected ground delta preserves the following unit in the same packet', () => {
  const parser = new GmSyncParser()
  const pos = { x: 200, y: 5, z: 500 }
  const state = groundPositionState(pos)
  const unchanged = Buffer.from([0xff, 0xff, 0xff, 0xff, 222])
  const invalid = Buffer.concat([Buffer.alloc(900, 0xff), Buffer.from([222])])
  parser.parse(groundSyncPacket([1, 0, state], [1, 0, state]), 100)
  parser.parse(groundSyncPacket([2, 1, invalid], [2, 1, unchanged]), 200)
  assert.equal(parser.errors, 1)
  assert.deepEqual(parser.paths.get(0), [{ t: 100, ...pos }])
  assert.deepEqual(parser.paths.get(1), [100, 200].map(t => ({ t, ...pos })))
})

test('a recycled UID never applies delta bases from the previous vehicle', () => {
  const parser = new GmSyncParser()
  const old = { x: 200, y: 5, z: 500 }
  const replacement = { x: 600, y: 5, z: 100 }
  const unchanged = Buffer.from([0xff, 0xff, 0xff, 0xff, 222])
  parser.parse(groundSyncPacket([1, 0, groundPositionState(old)]), 100)
  assert.deepEqual(parser.retireUid(0), [{ t: 100, ...old }])
  parser.parse(groundSyncPacket([2, 1, unchanged]), 200)
  assert.equal(parser.paths.has(0), false)
  parser.parse(groundSyncPacket([3, 0, groundPositionState(replacement)]), 300)
  assert.deepEqual(parser.paths.get(0), [{ t: 300, ...replacement }])
})

test('an impact can use a recent turret sample from the current vehicle life', () => {
  const parser = new GmSyncParser()
  const state = Buffer.alloc(64)
  groundPositionState({ x: 200, y: 5, z: 500 }).copy(state)
  const setBit = (index: number): void => {
    const byte = index >>> 3
    state[byte] = state[byte]! | (0x80 >>> (index & 7))
  }
  const flags = 155 + 72 + 1 + 8 + 17 // Position, velocity, drive flag, engine and extended state.
  setBit(flags) // Angles available.
  setBit(flags + 11) // Weapon has angles.
  for (let bit = flags + 12; bit < flags + 28; bit++) {
    if (bit !== flags + 20) setBit(bit) // Little-endian yaw 32767.
  }

  parser.parse(groundSyncPacket([1, 0, state, 1]), 1000)
  assert.deepEqual(parser.turretsAt(0, 1050, 0x18c2d), {
    time: 1000,
    hull: { yawDeg: 0, pitchDeg: 0, rollDeg: 0 },
    mounts: [{ weaponIndex: 0, yawDeg: 180, elevationDeg: 0 }],
  })
  assert.equal(parser.turretsAt(0, 999, 0x18c2d), undefined)
  assert.equal(parser.turretsAt(0, 1251, 0x18c2d), undefined)
  parser.retireUid(0)
  assert.equal(parser.turretsAt(0, 1050, 0x18c2d), undefined)
})

test('ground ammo retries unresolved units and starts fresh for each UID lifetime', () => {
  const changes: number[][] = []
  let resolved = false
  let sequence = 0
  const parser = new GmSyncParser(undefined, (uid, time, weaponIndex, ammoIndex, rounds) => {
    if (!resolved) return false
    changes.push([uid, time, weaponIndex, ammoIndex, rounds])
    return true
  })
  const state = groundPositionState({ x: 200, y: 5, z: 500 })
  const sample = (time: number, rounds: number): void => {
    parser.parse(groundSyncPacket([++sequence, 0, state, 2, [[rounds, 300], [0]]]), time)
  }

  sample(100, 42)
  resolved = true
  sample(200, 42)
  sample(300, 42)
  sample(400, 41)
  sample(350, 42)
  parser.retireUid(0)
  sample(500, 41)

  assert.deepEqual(changes, [
    [0, 200, 0, 0, 42],
    [0, 200, 0, 1, 300],
    [0, 200, 1, 0, 0],
    [0, 400, 0, 0, 41],
    [0, 500, 0, 0, 41],
    [0, 500, 0, 1, 300],
    [0, 500, 1, 0, 0],
  ])
})
