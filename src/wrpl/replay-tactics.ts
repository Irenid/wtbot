import { BitReader } from './bit-reader.js'
import { parseBlk, type BlkMap } from './blk.js'
import type { EcsEntity, EcsLifecycleObserver, EntityManager } from './ecs.js'
import { deserializeIdFields32, entityIdFromExtendedMpiId } from './packet-stream.js'

type Vec3 = [number, number, number]
type Quat = [number, number, number, number]
interface Player { userId: string; team: number }

export interface ReplayUnitRef {
  objectId: number
  entityId?: number
  model?: string
  userId?: string
  team?: number
  owner?: 'slot' | 'support'
}

export interface ReplayTacticalEvents {
  detections: { time: number; observer: ReplayUnitRef; target: ReplayUnitRef }[]
  unitLifecycle: { time: number; kind: 'created' | 'destroyed'; unit: ReplayUnitRef; missionSlot?: string }[]
  targetMarks: { time: number; position: Vec3; code?: number }[]
  artilleryImpacts: { time: number; position: Vec3; phase: 'ranging' | 'barrage' }[]
  weather: { time: number; current?: BlkMap; target?: BlkMap; transitionSec?: number }[]
  aircraftSpawnStates: { time: number; tick: number; unit: ReplayUnitRef; position: Vec3; orientation: Quat; velocity: Vec3 }[]
  storeCreations: { time: number; entityId: number; kind: 'rocket' | 'bomb' | 'torpedo' }[]
  camera: { time: number; unit: ReplayUnitRef; mode?: number; zoom?: number; orientation: Quat; gunDirection?: Vec3 }[]
  reloads: { time: number; unit: ReplayUnitRef; weaponGroup: number; weaponIndex: number }[]
  engineRpm: { time: number; unit: ReplayUnitRef; rpm: number[] }[]
  mapMarkers: { time: number; position: Vec3; uid: number; team?: number; classBits?: number }[]
  partHealth: { time: number; unit: ReplayUnitRef; localPartId: number; healthRaw: number }[]
  limited?: true
}

interface LiveUnit {
  unit: ReplayUnitRef & { entityId: number; model: string }
  playerSlot: number | undefined
  supportSlot: number | undefined
  missionSlot: string | undefined
  time: number
  player?: Player
}

const MAX_EVENTS_PER_STREAM = 8_192
const MAX_WEATHER_EVENTS = 256
const MAX_WEATHER_BLK_BYTES = 4_096
const UID_MASK = 0x7ff
const ENTITY_INDEX_MASK = 0x3fffff
const GLOBAL_KIND = 11
const CAMERA_INTERVAL_MS = 2_000
const RPM_INTERVAL_MS = 1_000

function roundDirection(value: number): number {
  return Math.round(value * 1000) / 1000
}

function readVector(reader: BitReader): Vec3 {
  return [reader.readF32(), reader.readF32(), reader.readF32()]
}

function readWeatherBlk(reader: BitReader, width: number): BlkMap | undefined {
  const end = reader.bitOffset + width
  const bytes = reader.readCompressed()
  if (bytes < 1 || bytes > MAX_WEATHER_BLK_BYTES || bytes * 8 !== end - reader.bitOffset) return
  const data = reader.readBytes(bytes)
  return data[0] === 1 ? parseBlk(data) : undefined
}

function slotNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 2_048 ? value : undefined
}

function objectOf(entity: EcsEntity, model: string): number | undefined {
  const uid = slotNumber(entity.data.get('uid'))
  const type = entity.data.get('unitType')
  if (uid === undefined || uid >= UID_MASK) return
  if (type === 0 || entity.template.startsWith('aircraft') || model.startsWith('ucav_')) return uid
  if (type === 3 || type === 5 || type === 8 || /^(tankModels|ships|structures)\//.test(model)) return uid | 0x800
  return undefined
}

export class ReplayTacticsParser implements EcsLifecycleObserver {
  private readonly live = new Map<number, LiveUnit>()
  private readonly objects = new Map<number, LiveUnit>()
  private readonly storeIds = new Set<number>()
  private readonly seen = new Set<string>()
  private readonly lastCamera = new WeakMap<LiveUnit, number>()
  private readonly lastRpm = new WeakMap<LiveUnit, number>()
  private readonly events: ReplayTacticalEvents = {
    detections: [], unitLifecycle: [], targetMarks: [], artilleryImpacts: [], weather: [],
    aircraftSpawnStates: [], storeCreations: [], camera: [], reloads: [], engineRpm: [], mapMarkers: [], partHealth: [],
  }

  constructor(
    private readonly entities: EntityManager,
    private readonly playerAtSlot: (slot: number) => Player | undefined,
  ) {}

  created(time: number, entityId: number, entity: EcsEntity): void {
    const index = entityId & ENTITY_INDEX_MASK
    const previous = this.live.get(index)
    if (previous) this.remove(previous)
    const { template } = entity
    if ((template === 'rocket' || template === 'bomb' || template === 'torpedo') && !this.storeIds.has(entityId)) {
      if (this.push(this.events.storeCreations, { time, entityId, kind: template })) this.storeIds.add(entityId)
    }
    const model = entity.data.get('unit__className')
    if (typeof model !== 'string' || !model || model.length > 160) return
    const objectId = objectOf(entity, model)
    if (objectId === undefined) return
    const playerSlot = slotNumber(entity.data.get('unit__playerId'))
    const owner = entity.data.get('supportForPlr') ?? entity.data.get('ownedByPlr')
    const ownerEntity = typeof owner === 'number' ? this.entities.getById(owner) : undefined
    const supportSlot = playerSlot === undefined ? slotNumber(ownerEntity?.data.get('base_player_id')) : undefined
    const mission = entity.data.get('unit__missionName')
    const missionSlot = typeof mission === 'string' && mission.length <= 160 ? mission : undefined
    const team = entity.data.get('team')
    const unit = { objectId, entityId, model, ...(team === 1 || team === 2 ? { team } : {}) }
    const slot = playerSlot ?? supportSlot
    const player = previous?.unit.entityId === entityId && previous.unit.model === model
      ? previous.player : slot === undefined ? undefined : this.playerAtSlot(slot)
    const current: LiveUnit = { unit, playerSlot, supportSlot, missionSlot, time, ...(player ? { player } : {}) }
    this.live.set(index, current)
    this.objects.set(objectId, current)
    if (model !== 'dummy_plane' && (playerSlot !== undefined || supportSlot !== undefined)
      && previous?.unit.entityId !== entityId) {
      this.push(this.events.unitLifecycle, {
        time, kind: 'created', unit: this.describe(current), ...(missionSlot ? { missionSlot } : {}),
      })
    }
  }

  destroyed(time: number, entityId: number): void {
    const previous = this.live.get(entityId & ENTITY_INDEX_MASK)
    if (!previous || previous.unit.entityId !== entityId || time < previous.time) return
    this.remove(previous)
    if (previous.unit.model !== 'dummy_plane' && (previous.playerSlot !== undefined || previous.supportSlot !== undefined)) {
      this.push(this.events.unitLifecycle, { time, kind: 'destroyed', unit: this.describe(previous) })
    }
  }

  private remove(unit: LiveUnit): void {
    this.live.delete(unit.unit.entityId & ENTITY_INDEX_MASK)
    if (this.objects.get(unit.unit.objectId) === unit) this.objects.delete(unit.unit.objectId)
  }

  private describe(entry: LiveUnit): ReplayUnitRef {
    const { unit, playerSlot, supportSlot } = entry
    const slot = playerSlot ?? supportSlot
    const player = entry.player ?? (slot === undefined ? undefined : this.playerAtSlot(slot))
    if (!player || player.team !== 0 && unit.team !== undefined && player.team !== unit.team) return unit
    entry.player = player
    return { ...unit, userId: player.userId, ...(player.team ? { team: player.team } : {}), owner: playerSlot === undefined ? 'support' : 'slot' }
  }

  private resolve(objectId: number, time: number): ReplayUnitRef {
    const entry = this.objects.get(objectId)
    return entry && entry.time <= time && entry.unit.model !== 'dummy_plane' ? this.describe(entry) : { objectId }
  }

  parse(payload: Buffer, time: number): void {
    if (payload.length < 4) return
    const object = payload.readUInt16LE(0)
    if (object >>> 11 <= 1) {
      this.parseUnitMessage(payload, time, object)
      return
    }
    if (object >>> 11 !== GLOBAL_KIND) return
    const kind = payload.readUInt16LE(2)
    if (kind === 0xf037) {
      if (payload.length !== 12 || payload.readUInt16LE(4) !== 7 || payload[6] !== 6 || payload[11] !== 0x6c) return
      const observer = payload.readUInt16LE(7)
      const target = payload.readUInt16LE(9)
      if (observer !== target && observer >>> 11 <= 1 && target >>> 11 <= 1) {
        this.push(this.events.detections, { time, observer: this.resolve(observer, time), target: this.resolve(target, time) }, `d/${time}/${observer}/${target}`)
      }
      return
    }
    if (kind !== 0xf142 && kind !== 0xd08e && kind !== 0xf0df && kind !== 0xf093 && kind !== 0xf0d7) return
    const reader = new BitReader(payload.subarray(4))
    if (kind === 0xf0df) this.readWeather(reader, time)
    else if (kind === 0xf093) this.readAircraftSpawn(reader, time)
    else if (kind === 0xf0d7) this.readMapMarker(reader, time)
    else this.readMark(reader, time, kind === 0xd08e)
  }

  private parseUnitMessage(payload: Buffer, time: number, object: number): void {
    let offset = 2
    let entry: LiveUnit | undefined
    if ((object & UID_MASK) === UID_MASK) {
      // Only extended messages have a varint between object and message IDs.
      while (offset < payload.length && offset < 7 && (payload[offset]! & 0x80) !== 0) offset++
      if (offset >= 7 || offset + 3 > payload.length) return
      offset++
    }
    const kind = payload.readUInt16LE(offset)
    if (kind !== 0xf0cc && kind !== 0xd046 && kind !== 0xd047 && kind !== 0xf13a) return
    if (offset === 2) entry = this.objects.get(object)
    else {
      const address = new BitReader(payload.subarray(2, offset))
      const id = entityIdFromExtendedMpiId(address.readCompressed())
      const candidate = id === undefined ? undefined : this.live.get(id & ENTITY_INDEX_MASK)
      if (candidate?.unit.entityId === id) entry = candidate
    }
    if (entry && entry.time > time) entry = undefined
    const unit = entry ? this.describe(entry) : { objectId: object }
    const reader = new BitReader(payload.subarray(offset + 2))
    if (kind === 0xf0cc && unit.userId && entry) {
      if (time - (this.lastCamera.get(entry) ?? -Infinity) < CAMERA_INTERVAL_MS) return
      this.readCamera(reader, time, unit)
      this.lastCamera.set(entry, time)
    } else if (kind === 0xd047 && unit.userId && entry) {
      if (time - (this.lastRpm.get(entry) ?? -Infinity) < RPM_INTERVAL_MS) return
      const bits = reader.readCompressed()
      if (bits < 16 || bits > 256 || bits % 16 !== 0 || reader.remainingBits !== bits) return
      const rpm = Array.from({ length: bits / 16 }, () => reader.readU16())
      this.push(this.events.engineRpm, { time, unit, rpm })
      this.lastRpm.set(entry, time)
    } else if (kind === 0xd046 || kind === 0xf13a) {
      let first: number | undefined
      let second: number | undefined
      deserializeIdFields32(reader, (field, width) => {
        if (kind === 0xd046) {
          if (field === 1 && width === 16) first = reader.readU16()
          if (field === 2 && width === 16) second = reader.readU16()
        } else {
          if (field === 2 && width === 16) first = reader.readU16()
          if (field === 3 && width === 8) second = reader.readByte()
        }
      })
      if (first === undefined || second === undefined) return
      const key = `${kind}/${time}/${unit.entityId ?? object}/${first}/${second}`
      if (kind === 0xd046) this.push(this.events.reloads, { time, unit, weaponGroup: first, weaponIndex: second }, key)
      else this.push(this.events.partHealth, { time, unit, localPartId: first, healthRaw: second }, key)
    }
  }

  private readCamera(reader: BitReader, time: number, unit: ReplayUnitRef): void {
    let orientation: Quat | undefined
    let gunDirection: Vec3 | undefined
    let mode: number | undefined
    let zoom: number | undefined
    deserializeIdFields32(reader, (field, width) => {
      if (field === 1 && width === 128) orientation = [reader.readF32(), reader.readF32(), reader.readF32(), reader.readF32()]
      if (field === 3 && width === 96) gunDirection = readVector(reader)
      if (field === 4 && width === 8) mode = reader.readByte()
      if (field === 5 && width === 32) {
        const value = reader.readF32()
        if (Number.isFinite(value)) zoom = value
      }
    })
    if (!orientation?.every(Number.isFinite) || Math.abs(Math.hypot(...orientation) - 1) > 0.01) return
    const [x, y, z, w] = orientation
    const gun = gunDirection?.every(Number.isFinite) ? gunDirection : undefined
    const sampled: Vec3 | undefined = gun && [roundDirection(gun[0]), roundDirection(gun[1]), roundDirection(gun[2])]
    this.push(this.events.camera, {
      time, unit, orientation: [roundDirection(x), roundDirection(y), roundDirection(z), roundDirection(w)],
      ...(sampled ? { gunDirection: sampled } : {}),
      ...(mode === undefined ? {} : { mode }), ...(zoom === undefined ? {} : { zoom }),
    })
  }

  private readMapMarker(reader: BitReader, time: number): void {
    let uid: number | undefined
    let team: number | undefined
    let classBits: number | undefined
    let position: Vec3 | undefined
    deserializeIdFields32(reader, (field, width) => {
      if (field === 1 && width === 96) position = readVector(reader)
      if (field === 2 && width === 32) classBits = reader.readU32()
      if (field === 6 && width === 8) team = reader.readByte()
      if (field === 9 && width === 32) uid = reader.readU32()
    })
    if (uid === undefined || !position?.every(Number.isFinite)) return
    this.push(this.events.mapMarkers, {
      time, uid, position, ...(team === 1 || team === 2 ? { team } : {}),
      ...(classBits === undefined ? {} : { classBits }),
    }, `map/${time}/${uid}/${team}/${position}`)
  }

  private readMark(reader: BitReader, time: number, artillery: boolean): void {
    let code: number | undefined
    let position: Vec3 | undefined
    deserializeIdFields32(reader, (field, width) => {
      if (field === (artillery ? 1 : 2) && width === 32) code = reader.readU32()
      if (field === (artillery ? 2 : 1) && width === 96) position = readVector(reader)
    })
    if (!position?.every(Number.isFinite)) return
    if (!artillery) {
      this.push(this.events.targetMarks, { time, position, ...(code === undefined ? {} : { code }) }, `m/${time}/${code}/${position}`)
    } else if (code === 8 || code === 395) {
      this.push(this.events.artilleryImpacts, { time, position, phase: code === 8 ? 'ranging' : 'barrage' }, `a/${time}/${code}/${position}`)
    }
  }

  private readWeather(reader: BitReader, time: number): void {
    if (this.events.weather.length >= MAX_WEATHER_EVENTS) {
      this.events.limited = true
      return
    }
    let current: BlkMap | undefined
    let target: BlkMap | undefined
    let transitionSec: number | undefined
    deserializeIdFields32(reader, (field, width) => {
      if (field === 1) current = readWeatherBlk(reader, width)
      else if (field === 2) target = readWeatherBlk(reader, width)
      else if (field === 3 && width === 32) {
        const value = reader.readF32()
        if (Number.isFinite(value) && value >= 0) transitionSec = value
      }
    })
    if (current || target) {
      const value = {
        time, ...(current ? { current } : {}), ...(target ? { target } : {}),
        ...(transitionSec === undefined ? {} : { transitionSec }),
      }
      this.push(this.events.weather, value, `w/${JSON.stringify(value)}`)
    }
  }

  private readAircraftSpawn(reader: BitReader, time: number): void {
    let uid: number | undefined
    let tick: number | undefined
    let position: Vec3 | undefined
    let velocity: Vec3 | undefined
    let orientation: Quat | undefined
    deserializeIdFields32(reader, (field, width) => {
      if (field === 1 && width === 16) uid = reader.readU16()
      if (field === 2 && width === 32) tick = reader.readU32()
      if (field === 3 && width === 96) position = readVector(reader)
      if (field === 4 && width === 128) orientation = [reader.readF32(), reader.readF32(), reader.readF32(), reader.readF32()]
      if (field === 5 && width === 96) velocity = readVector(reader)
    })
    if (uid === undefined || uid >= UID_MASK || tick === undefined || !position?.every(Number.isFinite)
      || !velocity?.every(Number.isFinite) || !orientation?.every(Number.isFinite)
      || Math.abs(Math.hypot(...orientation) - 1) > 0.01) return
    this.push(this.events.aircraftSpawnStates, { time, tick, unit: this.resolve(uid, time), position, orientation, velocity }, `s/${time}/${uid}/${tick}`)
  }

  private push<T>(list: T[], value: T, key?: string): boolean {
    if (key !== undefined && this.seen.has(key)) return false
    if (list.length >= MAX_EVENTS_PER_STREAM) {
      this.events.limited = true
      return false
    }
    if (key !== undefined) this.seen.add(key)
    list.push(value)
    return true
  }

  finish(): ReplayTacticalEvents {
    return this.events
  }
}
