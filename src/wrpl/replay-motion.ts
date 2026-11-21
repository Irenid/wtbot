import type { EcsEntity, EntityManager } from './ecs.js'
import type { GroundTurretSample, GroundWeaponState } from './gm-sync.js'

interface UnitSample { time: number; entityId: number; userId: string; model: string }
export interface ReplayGroundWeapon extends UnitSample, GroundWeaponState { weaponIndex: number }
export interface ReplayGroundPose extends UnitSample, GroundTurretSample {}
export interface ReplayAircraftSensor {
  code: number
  on: boolean
  modeBits?: number
  contacts?: number[]
}
export interface ReplayFlightState {
  attitudePacked: number
  engines: { state: number; powerRaw?: number; healthRaw?: number }[]
  sensors: ReplayAircraftSensor[]
  designatedTargets: number[]
}
export interface ReplayAircraftState extends UnitSample, ReplayFlightState {}

const MAX_STATES = 16_384
const GROUND_POSE_INTERVAL_MS = 2_000
const FLIGHT_STATE_INTERVAL_MS = 1_000

function round(value: number): number {
  return Math.round(value * 100) / 100
}

export class ReplayMotionParser {
  readonly groundWeapons: ReplayGroundWeapon[] = []
  readonly groundPoses: ReplayGroundPose[] = []
  readonly aircraft: ReplayAircraftState[] = []
  private readonly lastWeapon = new Map<string, ReplayGroundWeapon>()
  private readonly lastGround = new WeakMap<EcsEntity, number>()
  private readonly lastFlight = new WeakMap<EcsEntity, number>()
  limited = false

  constructor(
    private readonly entities: EntityManager,
    private readonly describe: (entity: EcsEntity) => { userId: string; model: string },
  ) {}

  observeWeapon(uid: number, time: number, weaponIndex: number, state: GroundWeaponState): void {
    const entity = this.entities.uidLookup.get(uid)
    if (!entity) return
    const entityId = this.entities.getId(entity)
    if (entityId === undefined) return
    const key = `${entityId}/${weaponIndex}`
    const previous = this.lastWeapon.get(key)
    if (previous && (time < previous.time || previous.lastShotSec === state.lastShotSec
      && previous.readyRawSec === state.readyRawSec && previous.loadedAmmoIndex === state.loadedAmmoIndex
      && previous.selectedAmmoIndex === state.selectedAmmoIndex)) return
    const identity = this.describe(entity)
    if (!identity.userId || !identity.model) return
    const sample = { time, entityId, weaponIndex, ...identity, ...state }
    if (this.append(this.groundWeapons, sample)) this.lastWeapon.set(key, sample)
  }

  groundDue(uid: number, time: number): EcsEntity | undefined {
    const entity = this.entities.uidLookup.get(uid)
    return entity && this.due(this.lastGround, entity, time, GROUND_POSE_INTERVAL_MS) ? entity : undefined
  }

  flightDue(entity: EcsEntity, time: number): boolean {
    return this.due(this.lastFlight, entity, time, FLIGHT_STATE_INTERVAL_MS)
  }

  observeGround(entity: EcsEntity, pose: GroundTurretSample): void {
    const unit = this.unit(entity, pose.time)
    if (!unit) return
    const { yawDeg, pitchDeg, rollDeg } = pose.hull
    const velocity: GroundTurretSample['velocity'] = pose.velocity && [
      round(pose.velocity[0]), round(pose.velocity[1]), round(pose.velocity[2]),
    ]
    this.append(this.groundPoses, {
      ...unit,
      hull: { yawDeg: round(yawDeg), pitchDeg: round(pitchDeg), rollDeg: round(rollDeg) },
      mounts: pose.mounts.map(mount => ({
        weaponIndex: mount.weaponIndex, yawDeg: round(mount.yawDeg), elevationDeg: round(mount.elevationDeg),
      })),
      ...(velocity ? { velocity } : {}),
    })
  }

  observeFlight(entity: EcsEntity, time: number, state: ReplayFlightState): void {
    const unit = this.unit(entity, time)
    if (unit) this.append(this.aircraft, { ...unit, ...state })
  }

  private due(previous: WeakMap<EcsEntity, number>, entity: EcsEntity, time: number, intervalMs: number): boolean {
    if (time - (previous.get(entity) ?? -Infinity) < intervalMs) return false
    previous.set(entity, time)
    return true
  }

  private unit(entity: EcsEntity, time: number): UnitSample | undefined {
    const entityId = this.entities.getId(entity)
    const identity = this.describe(entity)
    if (entityId === undefined || !identity.userId || !identity.model) return
    return { ...identity, time, entityId }
  }

  private append<T>(list: T[], value: T): boolean {
    if (list.length >= MAX_STATES) {
      this.limited = true
      return false
    }
    list.push(value)
    return true
  }
}
