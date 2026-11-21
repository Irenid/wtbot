import { BitReader } from './bit-reader.js'
import type { EcsEntity, EntityManager } from './ecs.js'
import { deserializeIdFields32, entityIdFromExtendedMpiId, SKIP_FIELD } from './packet-stream.js'

const EXTENDED_UNIT_UID = 0x7ff
const UNIT_BULLET_REARM = 0xf0bd
const MAX_AMMUNITION_CHANGES = 65_536

export interface ReplayAmmunitionChange {
  /** Replay time in milliseconds. */
  time: number
  /** Full ECS identity, including generation. */
  entityId: number
  userId: string
  model: string
  weaponIndex: number
  ammoIndex: number
  rounds: number
  source: 'ground-sync' | 'weapon-update'
}

interface AmmunitionSlot {
  lastObserved: number
  changes: ReplayAmmunitionChange[]
}

interface AmmunitionStream {
  source: ReplayAmmunitionChange['source']
  vehicles: Map<number, Map<number, AmmunitionSlot>>
  count: number
}

export class ReplayAmmunitionParser {
  private readonly ground: AmmunitionStream = { source: 'ground-sync', vehicles: new Map(), count: 0 }
  private readonly updates: AmmunitionStream = { source: 'weapon-update', vehicles: new Map(), count: 0 }

  constructor(
    private readonly entities: EntityManager,
    private readonly describe: (entity: EcsEntity) => { userId: string; model: string },
  ) {}

  /** False if the unit has yet to be identified and an unchanged count should be retried. */
  observeGround(uid: number, time: number, weaponIndex: number, ammoIndex: number, rounds: number): boolean {
    const entity = this.entities.uidLookup.get(uid)
    const entityId = entity && this.entities.getId(entity)
    if (!entity || entityId === undefined) return false
    const identity = this.describe(entity)
    if (!identity.model) return false
    if (identity.model.startsWith('tankModels/') || identity.model.startsWith('ships/')) {
      this.observe(this.ground, time, entityId, identity, weaponIndex, ammoIndex, rounds)
    }
    return true
  }

  parse(payload: Buffer, time: number): void {
    if (payload.length < 5) return
    const object = payload.readUInt16LE(0)
    if ((object >>> 11) > 1 || (object & EXTENDED_UNIT_UID) !== EXTENDED_UNIT_UID) return

    const reader = new BitReader(payload)
    reader.ignoreBytes(2)
    const entityId = entityIdFromExtendedMpiId(reader.readCompressed())
    if (entityId === undefined || reader.readU16() !== UNIT_BULLET_REARM) return
    const entity = this.entities.getById(entityId)
    if (!entity) return
    const identity = this.describe(entity)
    if (!identity.model || identity.model === 'dummy_plane' || identity.model.startsWith('air_defence/')) return

    let weaponIndex: number | undefined
    let ammoIndex: number | undefined
    let rounds: number | undefined
    deserializeIdFields32(reader, (field, bits) => {
      if (field === 1 && bits === 8) {
        weaponIndex = reader.readByte()
      } else if (field === 2 && bits === 8) {
        ammoIndex = reader.readByte()
      } else if (field === 3 && bits === 32) {
        rounds = reader.readU32()
      } else {
        return SKIP_FIELD
      }
      return undefined
    })
    if (weaponIndex === undefined || ammoIndex === undefined || rounds === undefined) return
    this.observe(this.updates, time, entityId, identity, weaponIndex, ammoIndex, rounds)
  }

  finish(): ReplayAmmunitionChange[] {
    const result: ReplayAmmunitionChange[] = []
    for (const weapons of this.ground.vehicles.values()) {
      for (const slot of weapons.values()) {
        for (const change of slot.changes) result.push(change)
      }
    }
    // The two messages can number a vehicle's weapons differently. Fall back
    // for a whole vehicle when it has no ground-sync ammunition observations.
    for (const [entityId, weapons] of this.updates.vehicles) {
      if (this.ground.vehicles.has(entityId)) continue
      for (const slot of weapons.values()) {
        for (const change of slot.changes) result.push(change)
      }
    }
    result.sort((a, b) => a.time - b.time || a.entityId - b.entityId || a.weaponIndex - b.weaponIndex || a.ammoIndex - b.ammoIndex)
    if (result.length > MAX_AMMUNITION_CHANGES) result.length = MAX_AMMUNITION_CHANGES
    return result
  }

  private observe(
    stream: AmmunitionStream,
    time: number,
    entityId: number,
    identity: { userId: string; model: string },
    weaponIndex: number,
    ammoIndex: number,
    rounds: number,
  ): void {
    const key = weaponIndex * 256 + ammoIndex
    let weapons = stream.vehicles.get(entityId)
    let slot = weapons?.get(key)
    if (slot && time < slot.lastObserved) return
    if (slot) slot.lastObserved = time

    const previous = slot?.changes.at(-1)
    if (previous?.rounds === rounds) return
    if (slot && previous?.time === time) {
      if (slot.changes.at(-2)?.rounds === rounds) {
        slot.changes.pop()
        stream.count--
      } else {
        previous.rounds = rounds
      }
      return
    }
    if (stream.count >= MAX_AMMUNITION_CHANGES) return
    if (!weapons) {
      weapons = new Map()
      stream.vehicles.set(entityId, weapons)
    }
    if (!slot) {
      slot = { lastObserved: time, changes: [] }
      weapons.set(key, slot)
    }
    slot.changes.push({ time, entityId, ...identity, weaponIndex, ammoIndex, rounds, source: stream.source })
    stream.count++
  }
}
