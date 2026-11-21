import assert from 'node:assert/strict'
import test from 'node:test'
import { BitReader } from './bit-reader.js'
import { readGroundTurrets } from './replay-turrets.js'

function stateAfterPosition(extended: boolean): Buffer {
  const bytes: number[] = []
  let position = 0
  const bit = (value: number): void => {
    const index = position >>> 3
    bytes[index] = (bytes[index] ?? 0) | (value << (7 - (position & 7)))
    position++
  }
  const zeroes = (count: number): void => {
    for (let i = 0; i < count; i++) bit(0)
  }
  const u16 = (value: number): void => {
    for (const offset of [0, 8]) {
      for (let shift = 7; shift >= 0; shift--) bit((value >> (offset + shift)) & 1)
    }
  }
  zeroes(72) // Velocities.
  bit(1) // Drive state.
  zeroes(40) // Drive state and engine speed.
  zeroes(extended ? 17 : 5)
  bit(1) // Weapon angles are present.
  bit(0)
  zeroes(extended ? 10 : 13) // The first weapon has no angles.
  zeroes(extended ? 9 : 12)
  bit(1)
  u16(16384)
  u16(-32767)
  zeroes(extended ? 20 : 17)
  return Buffer.from(bytes)
}

test('ground turret angles keep the weapon index and signed hull-relative degrees', () => {
  const angle = { yawDeg: 16384 * (180 / 32767), elevationDeg: -180 }
  for (const version of [0x18c0b, 0x18c1c, 0x18c2d]) {
    const state = stateAfterPosition(version === 0x18c2d)
    assert.deepEqual(readGroundTurrets(new BitReader(state), false, 2, version), [null, angle])
    assert.equal(readGroundTurrets(new BitReader(state.subarray(0, -1)), false, 2, version), null)
  }
})

test('ground turret decoding requires a verified state layout', () => {
  const state = stateAfterPosition(true)
  assert.equal(readGroundTurrets(new BitReader(state), false, 2, 0x18c2e), null)
  assert.equal(readGroundTurrets(new BitReader(state), true, 2, 0x18c2d), null)
})
