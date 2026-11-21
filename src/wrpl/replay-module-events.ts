import { BitReader, EofError } from './bit-reader.js'
import { lz4DecompressBlock } from './lz4.js'
import { readEID } from './packet-stream.js'

interface ModuleUnit {
  userId: string
  model: string
}

interface TimedModuleUnit extends ModuleUnit {
  time: number
  entityId: number
}

export type ReplayModuleEvent = TimedModuleUnit & {
  localPartId: number
  globalPartId: number
} & (
  | { kind: 'destroyed' }
  | { kind: 'restored'; hpFraction: number }
)

export interface ReplayRepairEvent extends TimedModuleUnit {
  toolkitCount: number
  /** Seconds before repair begins. -1 is the inactive value. */
  delaySec: number
  /** Remaining repair seconds. -1 is the inactive value. */
  remainingSec: number
  withoutModsOnly: boolean
}

interface NetworkEvent {
  kind: ReplayModuleEvent['kind'] | 'repair'
  bodyBytes: number
}

export interface ReplayShotSignal {
  time: number
  entityId: number
  kind: 'bullet-spawn' | 'shell-launch' | 'shell-explosion'
  /** Unit addressed by the message, when resolved. */
  unit?: ModuleUnit
}

const SHOT_SIGNALS = new Map<number, ReplayShotSignal['kind']>([
  [0x9503de54, 'bullet-spawn'], // EventSpawnBulletNetMsg
  // Additional hashes are derived from the class name by the same FNV-1 algorithm.
  [fnv1('EventOnUnitLaunchShellNetMsg'), 'shell-launch'],
  [fnv1('EventShellVisualExplosionNetMsg'), 'shell-explosion'],
])

function fnv1(name: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash, 0x01000193) ^ name.charCodeAt(i)
  return hash >>> 0
}

// FNV-1 hashes of the ECS network message names in the replay's class table.
const NETWORK_EVENTS = new Map<number, NetworkEvent>([
  [0xd9bb0dac, { kind: 'destroyed', bodyBytes: 6 }], // EventDamagePartKilledNetMsg
  [0xde21ef85, { kind: 'restored', bodyBytes: 8 }], // EventDamagePartRestoredNetMsg
  [0xa4b66e01, { kind: 'repair', bodyBytes: 13 }], // EventRepairSystemNetSyncNetMsg
])

const MAX_MODULE_EVENTS = 32_768
const MAX_REPAIR_EVENTS = 16_384
const ENTITY_MESSAGE = 0x20
const COMPRESSED_ENTITY_MESSAGE = 0x21

interface Observation<Event> {
  newestTime: number
  event: Event
}

function classParity(index: number): number {
  let parity = 0
  for (let bits = index; bits > 0; bits >>>= 1) parity ^= bits & 1
  return parity
}

function sameModuleState(left: ReplayModuleEvent, right: ReplayModuleEvent): boolean {
  return left.userId === right.userId && left.model === right.model
    && left.globalPartId === right.globalPartId
    && (left.kind === 'destroyed'
      ? right.kind === 'destroyed'
      : right.kind === 'restored' && left.hpFraction === right.hpFraction)
}

function sameRepairState(left: ReplayRepairEvent, right: ReplayRepairEvent): boolean {
  return left.userId === right.userId && left.model === right.model
    && left.toolkitCount === right.toolkitCount && left.delaySec === right.delaySec
    && left.remainingSec === right.remainingSec && left.withoutModsOnly === right.withoutModsOnly
}

/** Module and repair transitions from ECS net messages in server replay packets. */
export class ReplayModuleParser {
  readonly moduleEvents: ReplayModuleEvent[] = []
  readonly repairEvents: ReplayRepairEvent[] = []
  readonly shotSignals: ReplayShotSignal[] = []
  private readonly shotKeys = new Set<string>()
  shotsLimited = false
  private catalog: { width: number; hashes: number[] } | null = null
  private lastModules = new Map<number, Map<number, Observation<ReplayModuleEvent>>>()
  private lastRepairs = new Map<number, Observation<ReplayRepairEvent>>()

  /** The class header carries an index into sorted server hashes, then a parity bit. */
  readClassCatalog(payload: Buffer): void {
    this.catalog = null
    if (payload.length < 8) return
    const total = payload.readUInt16LE(0)
    if (payload.length !== 4 + 4 * total) return
    const clientCount = payload.readUInt16LE(payload.length - 2)
    if (clientCount >= total) return
    const width = 32 - Math.clz32(Math.max(clientCount, total - clientCount))
    if (width >= 8) return

    const hashes: number[] = []
    for (let i = clientCount; i < total; i++) hashes.push(payload.readUInt32LE(2 + 4 * i))
    hashes.sort((left, right) => left - right)
    this.catalog = { width, hashes }
  }

  readEntityMessage(
    payload: Buffer,
    time: number,
    resolveUnit: (entityId: number) => ModuleUnit | undefined,
  ): void {
    const control = payload[0]
    const catalog = this.catalog
    if (!catalog || (control !== ENTITY_MESSAGE && control !== COMPRESSED_ENTITY_MESSAGE)) return
    if (payload.length < 4 || !Number.isSafeInteger(time) || time < 0) return

    const reader = new BitReader(payload)
    reader.ignoreBytes(1)
    let entityId: number
    let classHeader: number
    try {
      entityId = readEID(reader)
      classHeader = reader.readByte()
    } catch (error) {
      if (error instanceof EofError) return
      throw error
    }
    const shift = 8 - catalog.width
    const index = classHeader >>> shift
    const hash = catalog.hashes[index]
    if (hash === undefined || ((classHeader >>> (shift - 1)) & 1) !== classParity(index)) return
    const shot = SHOT_SIGNALS.get(hash)
    if (shot && reader.remainingBits > 0) {
      if (this.shotSignals.length >= 16_384) this.shotsLimited = true
      else if (payload.length <= 512) {
        const key = `${time}/${entityId}/${shot}/${payload.subarray(reader.bitOffset >>> 3).toString('base64')}`
        if (!this.shotKeys.has(key)) {
          const unit = resolveUnit(entityId)
          this.shotKeys.add(key)
          this.shotSignals.push({ time, entityId, kind: shot, ...(unit ? { unit } : {}) })
        }
      }
      return
    }
    const networkEvent = NETWORK_EVENTS.get(hash)
    if (!networkEvent) return
    const capReached = networkEvent.kind === 'repair'
      ? this.repairEvents.length >= MAX_REPAIR_EVENTS
      : this.moduleEvents.length >= MAX_MODULE_EVENTS
    if (capReached) return

    const unit = resolveUnit(entityId)
    if (!unit?.model) return
    let body = payload.subarray(reader.bitOffset >>> 3)
    if (control === COMPRESSED_ENTITY_MESSAGE) {
      try {
        body = lz4DecompressBlock(body, networkEvent.bodyBytes)
      } catch {
        return
      }
    }
    if (body.length !== networkEvent.bodyBytes) return

    const target = { userId: unit.userId, model: unit.model, time, entityId }
    if (networkEvent.kind === 'repair') this.readRepair(body, target)
    else this.readModule(body, target, networkEvent.kind)
  }

  private readModule(body: Buffer, target: TimedModuleUnit, kind: ReplayModuleEvent['kind']): void {
    const common = { ...target, localPartId: body.readUInt16LE(0), globalPartId: body.readUInt16LE(2) }
    let event: ReplayModuleEvent
    if (kind === 'restored') {
      const hpFraction = body.readFloatLE(4)
      if (!Number.isFinite(hpFraction) || hpFraction < 0 || hpFraction > 1) return
      event = { ...common, kind, hpFraction }
    } else {
      event = { ...common, kind }
    }

    let parts = this.lastModules.get(event.entityId)
    const previous = parts?.get(event.localPartId)
    if (previous && event.time < previous.newestTime) return
    if (previous && sameModuleState(event, previous.event)) {
      previous.newestTime = event.time
      return
    }
    if (!parts) {
      parts = new Map()
      this.lastModules.set(event.entityId, parts)
    }
    parts.set(event.localPartId, { newestTime: event.time, event })
    this.moduleEvents.push(event)
  }

  private readRepair(body: Buffer, target: TimedModuleUnit): void {
    const delaySec = body.readFloatLE(4)
    const remainingSec = body.readFloatLE(8)
    if (!Number.isFinite(delaySec) || !Number.isFinite(remainingSec)) return
    const event: ReplayRepairEvent = {
      ...target,
      toolkitCount: body.readInt32LE(0),
      delaySec,
      remainingSec,
      withoutModsOnly: (body[12]! & 0x80) !== 0,
    }
    const previous = this.lastRepairs.get(event.entityId)
    if (previous && event.time < previous.newestTime) return
    if (previous && sameRepairState(event, previous.event)) {
      previous.newestTime = event.time
      return
    }
    this.lastRepairs.set(event.entityId, { newestTime: event.time, event })
    this.repairEvents.push(event)
  }
}
