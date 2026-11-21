import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BitReader } from './bit-reader.js'
import { readVehicleLoadout } from './replay-vehicle-loadout.js'

// One field (0x33) with a 24-bit payload and three zero list counts.
const EMPTY_LOADOUT = Buffer.from('0900016018000000cc80', 'hex')

test('distinguishes an explicitly empty loadout from missing storage', () => {
  const reader = new BitReader(EMPTY_LOADOUT)
  assert.deepEqual(readVehicleLoadout(reader, EMPTY_LOADOUT.length * 8, 101421), {
    weapons: [],
    weaponModifications: [],
    flightModelModifications: [],
  })
  assert.equal(reader.remainingBits, 0)
  assert.equal(readVehicleLoadout(reader, 0, 101421), undefined)
})

test('discards malformed optional loadout data and consumes only its own component', () => {
  const damagedWidth = Buffer.from(EMPTY_LOADOUT)
  damagedWidth[4] = 32
  const damagedCount = Buffer.from(EMPTY_LOADOUT)
  damagedCount[5] = 127
  for (const damaged of [damagedWidth, damagedCount]) {
    const reader = new BitReader(Buffer.concat([damaged, Buffer.from([0x42])]))
    assert.equal(readVehicleLoadout(reader, damaged.length * 8, 101421), undefined)
    assert.equal(reader.readByte(), 0x42)
  }
})
