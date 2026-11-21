import { BitReader } from './bit-reader.js'
import type { EcsEntity, EntityManager } from './ecs.js'
import type { GroundTurretSample } from './gm-sync.js'
import { deserializeIdFields32, entityIdFromExtendedMpiId, SKIP_FIELD } from './packet-stream.js'
import { roundTrajectoryCoordinate, thinPath, type SpaceTime } from './trajectory.js'

const UID_MASK = 0x7ff
const GLOBAL_REPLAY_OBJECT = 0x5802
const STORE_SYNC = 0xf11a
const UNIT_HIT_EFFECTS = 0xf0e9
const UNIT_DAMAGE = 0xf117
const UNIT_HIT = 0xf133

// Store sync gives position updates for missiles, rockets and bombs. Expire
// tracks that stop sending updates, including misses retained only in memory.
const MAX_TRACK_GAP_MS = 1_000
const MAX_ACTIVE_TRACKS = 256
const MAX_SAMPLES_PER_TRACK = 2_048
const MAX_IMPACTS = 32_768
const MAX_SAVED_PATH_POINTS = 65_536
const MAX_IMPACT_SAMPLE_AGE_MS = 500
const MAX_IMPACT_SAMPLE_DISTANCE_M = 100
const WEAPON_TICKS_PER_SECOND = 48

export interface ProjectileRef {
  offenderObjectId: number
  generation: number
  /** Index in the ECS projectile entity ID. */
  index: number
}

export interface ReplayProjectileImpact {
  /** Time of the first hit or damage report for this projectile and victim. */
  time: number
  offenderId: string
  offenderModel: string
  victimId: string
  victimModel: string
  projectile: ProjectileRef
  offenderEntityId?: number
  victimEntityId?: number
  /** First positive report for this projectile and target, in game units. */
  damage?: { time: number; amount: number; classId?: number }
  hitReport?: true
  visualReport?: true
  /** Observed positions leading up to the hit. Gun rounds may have no track. */
  path?: { source: 'recorded'; points: SpaceTime[] }
  turretAtImpact?: GroundTurretSample
}

export interface ReplayTrackedStore {
  entityId: number
  kind: 'rocket' | 'bomb' | 'torpedo'
  first: SpaceTime
  last: SpaceTime
}

export interface ReplayHitReport {
  time: number
  projectile: ProjectileRef
  offenderEntityId: number
  victimEntityId: number
}

interface ProjectileParserOptions {
  positionOf?: (uid: number) => SpaceTime | null
  onImpact?: (impact: ReplayProjectileImpact, offenderUid: number) => void
}

function readProjectileRef(reader: BitReader): ProjectileRef | undefined {
  const offenderObjectId = reader.readU16()
  const projectileId = reader.readU32()
  // An unlinked damage event carries 0xffffffff in place of the extended ID.
  if ((projectileId & 0x300) !== 0 || (offenderObjectId >>> 11) > 1 || (offenderObjectId & UID_MASK) === UID_MASK) {
    return undefined
  }
  return { offenderObjectId, generation: projectileId & 0xff, index: projectileId >>> 10 }
}

function readImpactRef(reader: BitReader, message: number): {
  projectile: ProjectileRef
  damage?: { amount: number; classId?: number }
} | undefined {
  let reference: ProjectileRef | undefined
  let amount: number | undefined
  let classId: number | undefined
  deserializeIdFields32(reader, (field, width) => {
    if (field === 1) {
      const size = message === UNIT_HIT_EFFECTS ? reader.readCompressed() : 48
      if (size < 48) throw new Error('Truncated projectile hit block')
      reference = readProjectileRef(reader)
      reader.ignoreBits(size - 48)
    } else if (field === 2 && width === 8 && message === UNIT_DAMAGE) {
      classId = reader.readByte()
    } else if (field === 3 && width === 32 && message === UNIT_DAMAGE) {
      amount = reader.readF32()
    } else {
      return SKIP_FIELD
    }
    return undefined
  })
  if (!reference) return
  if (message !== UNIT_DAMAGE) return { projectile: reference }
  if (amount === undefined || !Number.isFinite(amount) || amount <= 0) return
  return { projectile: reference, damage: { amount, ...(classId === undefined ? {} : { classId }) } }
}

function readStorePosition(reader: BitReader): { x: number; y: number; z: number } {
  if (reader.readBit()) {
    const bytes = reader.readBytes(12)
    const x = bytes.readFloatLE(0)
    const y = bytes.readFloatLE(4)
    const z = bytes.readFloatLE(8)
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new Error('Invalid projectile position')
    }
    return { x, y, z }
  }
  const a = reader.readU32()
  const b = reader.readU32()
  const unpack = (value: number, scale: number): number => Math.min(1, value * scale - 1) * 15_000
  return {
    x: unpack(a >>> 10, 2 / 0x3f_ffff),
    y: unpack(((a & 0x3ff) << 10) | (b >>> 22), 2 / 0xf_ffff),
    z: unpack(b & 0x3f_ffff, 2 / 0x3f_ffff),
  }
}

interface StorePoint extends SpaceTime {
  id: number
}

/** WeaponSync layout from WrplReplayParser (BSD-3-Clause, see LICENSES).
 * Three groups hold rockets, bombs and torpedoes. Only complete payloads are used. */
function readStoreSync(payload: Buffer, packetTime: number): StorePoint[] {
  const reader = new BitReader(payload)
  const size = reader.readCompressed()
  const start = reader.bitOffset
  if (size < 24 || size > reader.remainingBits || reader.remainingBits - size > 7) {
    throw new Error('Invalid projectile sync length')
  }
  const points: StorePoint[] = []
  for (let group = 0; group < 3; group++) {
    const count = reader.readByte()
    for (let index = 0; index < count; index++) {
      const noSeeker = reader.readBit()
      const positionOnly = reader.readBit()
      const id = reader.readU32()
      const position = readStorePosition(reader)
      let time = packetTime
      if (!positionOnly) {
        const unsignedTick = reader.readCompressed()
        if (unsignedTick > 0xffff_ffff || (unsignedTick & 1) !== 0) throw new Error('Invalid projectile sync tick')
        time = Math.round(unsignedTick * 500 / WEAPON_TICKS_PER_SECOND)
        reader.ignoreBytes(24) // Euler angles and linear/angular velocity.
        if (reader.readBit()) reader.ignoreBytes(2)
        const flags = reader.readByte()
        if ((flags & 0xf0) !== 0) throw new Error('Unsupported projectile sync flags')
        for (let bit = 1; bit < 16; bit <<= 1) {
          if ((flags & bit) !== 0) reader.readCompressed()
        }
        if (!noSeeker) {
          reader.ignoreBits(33) // Lock timer and a flag.
          reader.ignoreBits(reader.readU16())
        }
      }
      points.push({ id, t: time, ...position })
    }
  }
  if (reader.bitOffset !== start + size) throw new Error('Projectile sync did not match its declared length')
  return points
}

interface StoreTrack {
  points: SpaceTime[]
  lastTime: number
}

export class ReplayProjectileParser {
  private readonly impacts = new Map<string, ReplayProjectileImpact>()
  private readonly tracks = new Map<number, StoreTrack>()
  private readonly trackedStores = new Map<number, ReplayTrackedStore>()
  private readonly pendingHitReports = new Map<string, ReplayHitReport>()
  limited = false
  private nextTrackSweep = 0
  private savedPathPoints = 0

  constructor(
    private readonly entities: EntityManager,
    private readonly describe: (entity: EcsEntity) => { userId: string; model: string },
    private readonly options: ProjectileParserOptions = {},
  ) {}

  parse(payload: Buffer, time: number): void {
    if (payload.length < 4) return
    const object = payload.readUInt16LE(0)
    if (object === GLOBAL_REPLAY_OBJECT && payload.readUInt16LE(2) === STORE_SYNC) {
      this.observeStoreSync(payload.subarray(4), time)
      return
    }
    if ((object >>> 11) > 1 || (object & UID_MASK) !== UID_MASK) return

    const reader = new BitReader(payload)
    reader.ignoreBytes(2)
    const targetEid = entityIdFromExtendedMpiId(reader.readCompressed())
    const message = reader.readU16()
    if (targetEid === undefined || (message !== UNIT_HIT_EFFECTS && message !== UNIT_DAMAGE && message !== UNIT_HIT)) return

    const parsed = readImpactRef(reader, message)
    if (!parsed) return
    const { projectile, damage } = parsed
    const offenderUid = projectile.offenderObjectId & UID_MASK
    const offender = this.entities.uidLookup.get(offenderUid)
    const victim = this.entities.getById(targetEid)
    if (!offender || !victim || offender === victim) return
    const offenderEid = this.entities.getId(offender)
    if (offenderEid === undefined) return

    const shooter = this.describe(offender)
    const target = this.describe(victim)
    if (!/^[1-9]\d*$/.test(shooter.userId) || !/^[1-9]\d*$/.test(target.userId) || shooter.userId === target.userId) return
    const key = `${offenderEid}/${targetEid}/${projectile.offenderObjectId}/${projectile.generation}/${projectile.index}`
    const previous = this.impacts.get(key)
    if (message === UNIT_HIT) {
      if (previous) previous.hitReport = true
      else if (!this.pendingHitReports.has(key)) {
        if (this.pendingHitReports.size < MAX_IMPACTS) {
          this.pendingHitReports.set(key, { time, projectile, offenderEntityId: offenderEid, victimEntityId: targetEid })
        } else this.limited = true
      }
      return
    }
    if (previous) {
      if (damage && !previous.damage) previous.damage = { time, ...damage }
      if (message === UNIT_HIT_EFFECTS) previous.visualReport = true
      return
    }
    if (this.impacts.size >= MAX_IMPACTS) {
      this.limited = true
      return
    }

    const impact: ReplayProjectileImpact = {
      time,
      offenderId: shooter.userId,
      offenderModel: shooter.model,
      victimId: target.userId,
      victimModel: target.model,
      projectile,
      offenderEntityId: offenderEid,
      victimEntityId: targetEid,
      ...(damage ? { damage: { time, ...damage } } : {}),
      ...(this.pendingHitReports.delete(key) ? { hitReport: true } : {}),
      ...(message === UNIT_HIT_EFFECTS ? { visualReport: true } : {}),
    }
    const victimUid = victim.data.get('uid')
    const position = typeof victimUid === 'number' ? this.options.positionOf?.(victimUid) : undefined
    const points = position && this.recordedPath(projectile, time, position)
    if (points && points.length <= MAX_SAVED_PATH_POINTS - this.savedPathPoints) {
      impact.path = { source: 'recorded', points }
      this.savedPathPoints += points.length
    }
    this.impacts.set(key, impact)
    this.options.onImpact?.(impact, offenderUid)
  }

  finish(): ReplayProjectileImpact[] {
    return [...this.impacts.values()].sort((a, b) => a.time - b.time)
  }

  finishTrackedStores(): ReplayTrackedStore[] {
    return [...this.trackedStores.values()].sort((a, b) => a.first.t - b.first.t)
  }

  finishUnlinkedHits(): ReplayHitReport[] {
    return [...this.pendingHitReports.values()].sort((a, b) => a.time - b.time)
  }

  private observeStoreSync(payload: Buffer, time: number): void {
    const samples = readStoreSync(payload, time)
    if (time >= this.nextTrackSweep) {
      this.nextTrackSweep = time + MAX_TRACK_GAP_MS
      for (const [id, track] of this.tracks) {
        if (time - track.lastTime > MAX_TRACK_GAP_MS) this.tracks.delete(id)
      }
    }

    for (const { id, t, x, y, z } of samples) {
      const eid = entityIdFromExtendedMpiId(id)
      const entity = eid === undefined ? undefined : this.entities.getById(eid)
      if (eid === undefined || !entity || (entity.template !== 'rocket' && entity.template !== 'bomb' && entity.template !== 'torpedo')) continue
      const previous = this.tracks.get(id)
      if (previous && t <= previous.lastTime) continue
      const points = previous && t - previous.lastTime <= MAX_TRACK_GAP_MS ? previous.points : []
      if (points.length === MAX_SAMPLES_PER_TRACK) points.splice(0, MAX_SAMPLES_PER_TRACK / 2)
      points.push({ t, x, y, z })
      const saved = this.trackedStores.get(eid)
      if (saved && t > saved.last.t) saved.last = { t, x, y, z }
      else if (!saved) {
        if (this.trackedStores.size < MAX_ACTIVE_TRACKS * 16) {
          this.trackedStores.set(eid, { entityId: eid, kind: entity.template, first: { t, x, y, z }, last: { t, x, y, z } })
        } else this.limited = true
      }
      this.tracks.delete(id)
      this.tracks.set(id, { lastTime: t, points })
      if (this.tracks.size > MAX_ACTIVE_TRACKS) {
        const oldest = this.tracks.keys().next()
        if (!oldest.done) this.tracks.delete(oldest.value)
      }
    }
  }

  private recordedPath(projectile: ProjectileRef, time: number, victim: SpaceTime): SpaceTime[] | undefined {
    if (this.savedPathPoints >= MAX_SAVED_PATH_POINTS) return undefined
    const id = projectile.index * 1024 + projectile.generation
    const track = this.tracks.get(id)
    if (!track || Math.abs(time - victim.t) > MAX_IMPACT_SAMPLE_AGE_MS) return undefined
    const endIndex = track.points.findLastIndex((p) => p.t <= time)
    const end = track.points[endIndex]
    if (endIndex < 1 || !end || time - end.t > MAX_IMPACT_SAMPLE_AGE_MS) return undefined
    // A partial stream can leave a stale track. The last usable sample must
    // also approach the vehicle at the reported impact.
    if (Math.hypot(end.x - victim.x, end.y - victim.y, end.z - victim.z) > MAX_IMPACT_SAMPLE_DISTANCE_M) return undefined
    return thinPath(track.points.slice(0, endIndex + 1)).map(({ t, x, y, z }) => ({
      t, x: roundTrajectoryCoordinate(x), y: roundTrajectoryCoordinate(y), z: roundTrajectoryCoordinate(z),
    }))
  }
}
