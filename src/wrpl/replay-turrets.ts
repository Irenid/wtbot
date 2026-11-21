/*
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The legacy weapon layout follows WrplReplayParser's PositionSync.cpp
 * (Copyright (c) 2025 LivingTheDagor, BSD-3-Clause). See
 * LICENSES/BSD-3-Clause-WrplReplayParser.txt.
 */
import { BitReader, EofError } from './bit-reader.js'

export interface GroundTurretAngles {
  /** Degrees relative to the vehicle hull. */
  yawDeg: number
  elevationDeg: number
}

const LEGACY_LAYOUTS = new Set([0x18c0b, 0x18c1c])
const EXTENDED_LAYOUT = 0x18c2d

export function readGroundAngle(reader: BitReader): number {
  const signed = (reader.readU16() << 16) >> 16
  return Math.max(-32767, signed) * (180 / 32767)
}

function skipLegacyGroundState(reader: BitReader): boolean {
  if (reader.readBit()) {
    reader.ignoreBytes(6)
    if (reader.readBit()) reader.ignoreBytes(2)
    reader.readBit()
    reader.ignoreBytes(3)
    reader.ignoreBytes(reader.readByte())
  }
  reader.ignoreBits(2)
  if (reader.readBit()) reader.ignoreBits(53)
  if (reader.readBit()) {
    const subVehicles = reader.readByte()
    if (subVehicles > 4) return false
    reader.ignoreBytes(subVehicles * 21)
  }
  return true
}

/**
 * Reads weapon angles from a length-delimited ground state, starting just
 * after position. The 2.61 layout was checked against recorded world aim on
 * the 0x18c2d fixture. Keep unknown layouts separate from position decoding.
 */
export function readGroundTurrets(
  reader: BitReader,
  fullPrecision: boolean,
  turretCount: number,
  replayVersion: number,
): (GroundTurretAngles | null)[] | null {
  const extended = replayVersion === EXTENDED_LAYOUT
  if (fullPrecision || (!extended && !LEGACY_LAYOUTS.has(replayVersion))
    || !Number.isInteger(turretCount) || turretCount < 1 || turretCount > 255) {
    return null
  }

  try {
    reader.ignoreBytes(9) // Linear and angular velocity.
    if (reader.readBit()) reader.ignoreBytes(4) // Drive state.
    reader.ignoreBytes(1) // Engine speed.
    if (extended) reader.ignoreBits(17)
    else if (!skipLegacyGroundState(reader)) return null

    if (!reader.readBit()) return null
    reader.ignoreBits(1)
    const turrets: (GroundTurretAngles | null)[] = Array.from({ length: turretCount }, () => null)
    for (let i = 0; i < turretCount; i++) {
      reader.ignoreBits(9) // Weapon disabled and barrel heat.
      if (!extended) {
        if (reader.readBit()) reader.ignoreBytes(1)
        reader.ignoreBits(2)
      }
      if (!reader.readBit()) continue

      const yawDeg = readGroundAngle(reader)
      const elevationDeg = readGroundAngle(reader)
      reader.ignoreBytes(2)
      if (reader.readBit()) reader.ignoreBytes(2)
      if (extended) reader.ignoreBits(3)
      turrets[i] = { yawDeg, elevationDeg }
    }
    return turrets
  } catch (error) {
    if (error instanceof EofError) return null
    throw error
  }
}
