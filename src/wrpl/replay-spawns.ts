import { BitReader } from './bit-reader.js'
import type { EcsEntity, EntityManager } from './ecs.js'
import { deserializeIdFields32, entityIdFromExtendedMpiId, SKIP_FIELD } from './packet-stream.js'
import type { ReplayVehicleLoadout } from './replay-vehicle-loadout.js'

type Vector3 = [x: number, y: number, z: number]
type Quaternion = [x: number, y: number, z: number, w: number]

export interface ReplaySpawn {
  /** Milliseconds from the spawn message's simulation time. */
  time: number
  /** Full ECS entity ID, including generation. */
  entityId: number
  userId: string
  model: string
  position: Vector3
  orientation: Quaternion
  velocity: Vector3
  spawnPoint?: number
  spawnSlot?: number
  airborne?: boolean
  spawnCounter?: number
  /** Configuration sent for this entity. Absent if the replay did not yield a complete record. */
  loadout?: ReplayVehicleLoadout
}

const UNIT_SPAWN = 0xf030
const AIR_UNIT_EXTENDED_ID = 0x07ff
const GROUND_UNIT_EXTENDED_ID = 0x0fff
const MAX_SPAWN_CLOCK_SKEW_MS = 1_000
const MAX_SPAWNS = 4_096

function readVector(reader: BitReader): Vector3 {
  const bytes = reader.readBytes(12)
  return [bytes.readFloatLE(0), bytes.readFloatLE(4), bytes.readFloatLE(8)]
}

function readQuaternion(reader: BitReader): Quaternion {
  const bytes = reader.readBytes(16)
  return [bytes.readFloatLE(0), bytes.readFloatLE(4), bytes.readFloatLE(8), bytes.readFloatLE(12)]
}

export class ReplaySpawnParser {
  private readonly spawns = new Map<string, ReplaySpawn>()

  constructor(
    private readonly entities: EntityManager,
    private readonly describe: (entity: EcsEntity) => { userId: string; model: string },
  ) {}

  parse(payload: Buffer, packetTime: number): void {
    if (payload.length < 5 || this.spawns.size >= MAX_SPAWNS) return
    const object = payload.readUInt16LE(0)
    if (object !== AIR_UNIT_EXTENDED_ID && object !== GROUND_UNIT_EXTENDED_ID) return
    const reader = new BitReader(payload)
    reader.ignoreBytes(2)
    const entityId = entityIdFromExtendedMpiId(reader.readCompressed())
    if (reader.remainingBits < 16 || reader.readU16() !== UNIT_SPAWN || entityId === undefined) return
    const entity = this.entities.getById(entityId)
    if (!entity) return
    const { userId, model } = this.describe(entity)
    if (userId === '' || model === '' || model === 'dummy_plane') return

    let time: number | undefined
    let position: Vector3 | undefined
    let orientation: Quaternion | undefined
    let velocity: Vector3 | undefined
    let spawnPoint: number | undefined
    let spawnSlot: number | undefined
    let airborne: boolean | undefined
    let spawnCounter: number | undefined
    deserializeIdFields32(reader, (field, width) => {
      if (field === 1 && width === 32) {
        time = Math.round(reader.readBytes(4).readFloatLE() * 1_000)
      } else if (field === 2 && width === 96) {
        position = readVector(reader)
      } else if (field === 3 && width === 128) {
        orientation = readQuaternion(reader)
      } else if (field === 4 && width === 96) {
        velocity = readVector(reader)
      } else if (field === 5 && width === 8) {
        spawnCounter = reader.readByte()
      } else if (field === 6 && width === 1) {
        airborne = reader.readBit()
      } else if (field === 8 && width === 32) {
        spawnPoint = reader.readI32()
      } else if (field === 9 && width === 32) {
        spawnSlot = reader.readI32()
      } else {
        return SKIP_FIELD
      }
      return undefined
    })
    // A negative spawn point also occurs on placeholders and airfield resets.
    if (spawnPoint === undefined || spawnPoint < 0 || time === undefined
      || position === undefined || orientation === undefined || velocity === undefined) return
    if (!Number.isFinite(time) || time < 0 || Math.abs(time - packetTime) > MAX_SPAWN_CLOCK_SKEW_MS) return
    if (!position.every(Number.isFinite) || !velocity.every(Number.isFinite)) return
    const norm = Math.hypot(...orientation)
    if (!Number.isFinite(norm) || Math.abs(norm - 1) > 0.01) return

    const key = `${entityId}/${time}`
    if (!this.spawns.has(key)) {
      const loadout = entity.vehicleLoadout
      this.spawns.set(key, {
        time,
        entityId,
        userId,
        model,
        position,
        orientation,
        velocity,
        spawnPoint,
        ...(spawnSlot === undefined || spawnSlot < 0 ? {} : { spawnSlot }),
        ...(airborne === undefined ? {} : { airborne }),
        ...(spawnCounter === undefined ? {} : { spawnCounter }),
        ...(loadout ? { loadout } : {}),
      })
    }
  }

  finish(): ReplaySpawn[] {
    return [...this.spawns.values()].sort((a, b) => a.time - b.time)
  }
}
