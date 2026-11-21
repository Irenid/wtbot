import { BitReader } from './bit-reader.js'
import { parseBlk, type BlkMap } from './blk.js'
import { deserializeIdFields255 } from './packet-stream.js'

interface ReplaySpawnWeapon {
  launcher: string
  bullet: string
  /** Raw weapon count from the spawn; units depend on the weapon. */
  count: number
}

export interface ReplayVehicleLoadout {
  preset?: string
  pylons?: { slot: number; preset: string }[]
  skin?: string
  camouflage?: BlkMap
  weapons: ReplaySpawnWeapon[]
  weaponModifications: string[]
  flightModelModifications: string[]
}

const LOADOUT_NAME = 8
const SKIN_NAME = 9
const WEAPONS_AND_MODIFICATIONS = 0x33
const CAMOUFLAGE = 0x34
const CUSTOM_WEAPONS = 0x40
const WIDE_WEAPON_COUNT_VERSION = 101404 // Game 2.59 added a third byte to the raw count.
const MAX_STORAGE_BITS = 64 * 1_024 * 8
const MAX_ARMAMENT_BITS = 4 * 1_024 * 8
const MAX_WEAPONS = 64
const MAX_MODIFICATIONS = 256
const MAX_NAME_BYTES = 160
const MAX_APPEARANCE_OR_PRESET_BYTES = 4_096
const INVALID_IDENTIFIER_CHARACTER = /[^\w.+:/-]/

function readIdentifier(reader: BitReader): string {
  const size = reader.readCompressed()
  if (size > MAX_NAME_BYTES) throw new Error('Vehicle loadout identifier is too long')
  const id = reader.readBytes(size).toString('utf8')
  if (INVALID_IDENTIFIER_CHARACTER.test(id)) throw new Error('Invalid vehicle loadout identifier')
  return id
}

function readNameField(reader: BitReader, width: number): string | undefined {
  if (width < 8 || width % 8 !== 0 || width > (MAX_NAME_BYTES + 2) * 8) return undefined
  const field = new BitReader(reader.readBytes(width / 8))
  try {
    const preset = readIdentifier(field)
    return preset && field.remainingBits === 0 ? preset : undefined
  } catch {
    return undefined
  }
}

function readStorageBlock(reader: BitReader, width: number): BlkMap | undefined {
  if (width < 8) return
  const end = reader.bitOffset + width
  try {
    const bytes = reader.readCompressed()
    if (reader.bitOffset > end) {
      reader.setBitOffset(end)
      return
    }
    if (bytes === 0 || bytes > MAX_APPEARANCE_OR_PRESET_BYTES) return
    const aligned = Math.ceil(reader.bitOffset / 8) * 8
    if (bytes * 8 !== end - aligned) return
    reader.setBitOffset(aligned)
    const data = reader.readBytes(bytes)
    // Storage uses uncompressed FAT BLK. Bound the embedded input as well as the outer table.
    if (data[0] === 1) return parseBlk(data)
  } catch {
    // An optional appearance or custom preset must not erase decoded modifications.
    reader.setBitOffset(end)
  }
  return undefined
}

function readPylons(reader: BitReader, width: number): ReplayVehicleLoadout['pylons'] {
  const value = readStorageBlock(reader, width)?.['Weapon']
  if (value === undefined) return
  const entries = Array.isArray(value) ? value : [value]
  if (entries.length > MAX_WEAPONS) return
  const pylons: NonNullable<ReplayVehicleLoadout['pylons']> = []
  const slots = new Set<number>()
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return
    const { slot, preset } = entry
    if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < 1 || slot > MAX_WEAPONS
      || slots.has(slot) || typeof preset !== 'string' || !preset || preset.length > MAX_NAME_BYTES
      || INVALID_IDENTIFIER_CHARACTER.test(preset)) return
    slots.add(slot)
    pylons.push({ slot, preset })
  }
  return pylons.sort((a, b) => a.slot - b.slot)
}

function readCount(reader: BitReader, limit: number, minimumEntryBits: number): number {
  const count = reader.readCompressed()
  if (count > limit || count > Math.floor(reader.remainingBits / minimumEntryBits)) {
    throw new Error('Invalid vehicle loadout list length')
  }
  return count
}

function readModifications(reader: BitReader): string[] {
  const count = readCount(reader, MAX_MODIFICATIONS, 16)
  const modifications: string[] = []
  for (let i = 0; i < count; i++) {
    const id = readIdentifier(reader)
    if (id === '') throw new Error('Empty vehicle modification identifier')
    modifications.push(id)
  }
  return modifications
}

type Armament = Pick<ReplayVehicleLoadout, 'weapons' | 'weaponModifications' | 'flightModelModifications'>

function readArmament(reader: BitReader, width: number, version: number): Armament {
  const end = reader.bitOffset + width
  const bits = reader.readCompressed()
  // The nested stream is aligned within the storage table, which itself can start mid-byte in ECS.
  reader.alignToByteBoundary()
  if (bits !== end - reader.bitOffset || bits % 8 !== 0 || bits > MAX_ARMAMENT_BITS) {
    throw new Error('Invalid vehicle armament field width')
  }

  const payload = new BitReader(reader.readBytes(bits / 8))
  const countBits = version >= WIDE_WEAPON_COUNT_VERSION ? 24 : 16
  const slots = readCount(payload, MAX_WEAPONS, 16 + countBits)
  const weapons: ReplaySpawnWeapon[] = []
  for (let i = 0; i < slots; i++) {
    weapons.push({
      launcher: readIdentifier(payload),
      bullet: readIdentifier(payload),
      count: payload.readUnsignedBits(countBits),
    })
  }
  const weaponModifications = readModifications(payload)
  const flightModelModifications = readModifications(payload)
  if (payload.remainingBits !== 0) throw new Error('Unexpected data after vehicle modifications')
  return { weapons, weaponModifications, flightModelModifications }
}

/** Consume the bounded ECS storage component, retaining a complete field 0x33 when present. */
export function readVehicleLoadout(reader: BitReader, bits: number, version: number): ReplayVehicleLoadout | undefined {
  if (bits === 0 || bits % 8 !== 0 || bits > MAX_STORAGE_BITS) {
    reader.ignoreBits(bits)
    return undefined
  }
  const table = new BitReader(reader.readBytes(bits / 8))
  let preset: string | undefined
  let skin: string | undefined
  let camouflage: BlkMap | undefined
  let pylons: ReplayVehicleLoadout['pylons']
  let armament: Armament | undefined
  try {
    deserializeIdFields255(table, (field, width) => {
      if (field === LOADOUT_NAME) {
        preset = readNameField(table, width)
      } else if (field === SKIN_NAME) {
        skin = readNameField(table, width)
      } else if (field === CAMOUFLAGE) {
        camouflage = readStorageBlock(table, width)
      } else if (field === CUSTOM_WEAPONS) {
        pylons = readPylons(table, width)
      } else if (field === WEAPONS_AND_MODIFICATIONS) {
        if (armament) throw new Error('Repeated vehicle armament field')
        armament = readArmament(table, width, version)
      }
    })
  } catch {
    // Unknown or corrupt optional storage must not prevent decoding the rest of the entity.
    return undefined
  }
  return armament && {
    ...(preset ? { preset } : {}),
    ...armament,
    ...(pylons ? { pylons } : {}),
    ...(skin ? { skin } : {}),
    ...(camouflage ? { camouflage } : {}),
  }
}
