/*
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Портировано из wrpl-inspector (Copyright (C) 2025 flexcoral),
 * https://github.com/maxsupermanhd/wrpl-inspector, ветка v3.
 * Изменено участниками wtbot в 2026 году: порт на TypeScript и адаптация к
 * архитектуре wtbot. Распространяется на условиях GNU AGPL-3.0-or-later; полный
 * текст лицензии — в файле LICENSE в корне репозитория. Без каких-либо гарантий.
 */
import { inflateSync, zstdDecompressSync } from 'node:zlib'
import { workerResourcePlan } from '../runtime-options.js'
import { BitReader, EofError } from './bit-reader.js'
import {
  AsyncByteBudget,
  ByteBudgetOversizeError,
  ByteBudgetTimeoutError,
  type ByteBudgetReservation,
  type ByteBudgetSnapshot,
} from './byte-budget.js'
import {
  MAX_REPLAY_STREAM_BYTES,
  MAX_SLOT_PACKET_BYTES,
} from './decompression-limits.js'
import { EcsDictionaryError, EcsParser, type ComponentHashMaps, type EcsEntity } from './ecs.js'
import { GmSyncParser } from './gm-sync.js'
import {
  deserializeIdFields32,
  deserializeIdFields255,
  iteratePackets,
  SKIP_FIELD,
  type RawPacket,
} from './packet-stream.js'
import { ReplayAmmunitionParser, type ReplayAmmunitionChange } from './replay-ammunition.js'
import { ReplayCaptureParser, type ReplayCapture, type ReplayCaptureProgress } from './replay-captures.js'
import { ReplayModuleParser, type ReplayModuleEvent, type ReplayRepairEvent, type ReplayShotSignal } from './replay-module-events.js'
import { ReplayMotionParser, type ReplayAircraftSensor, type ReplayAircraftState, type ReplayFlightState, type ReplayGroundPose, type ReplayGroundWeapon } from './replay-motion.js'
import { ReplayProjectileParser, type ReplayHitReport, type ReplayProjectileImpact, type ReplayTrackedStore } from './replay-projectiles.js'
import { ReplayScoreboardParser, type ReplayPlayerScore, type ReplayTeamScore } from './replay-scoreboard.js'
import { ReplaySpawnParser, type ReplaySpawn } from './replay-spawns.js'
import { ReplayTacticsParser, type ReplayTacticalEvents } from './replay-tactics.js'
import type { ReplayMatchContext } from './replay-match-context.js'
import {
  fetchReplayPart,
  hasReplayPartCachePath,
  REPLAY_PART_MAX_BYTES,
  replayFetchPriorityRank,
  ReplayPartRequestError,
  type ReplayFetchPrioritySource,
  type ReplayPartRedirectHints,
  type ReplayPartTiming,
} from './replay-cache.js'
import { replayDownloadRouteCount } from './replay-download-tunnels.js'
import { parseWrplHeader } from './replay.js'
import { InvalidReplayPartError } from './replay-part-integrity.js'
import { thinPath, type SpaceTime } from './trajectory.js'

export type { SpaceTime } from './trajectory.js'

const MAX_SAVED_IMPACT_MOUNTS = 65_536

/**
 * События боя из пакетного потока .wrpl — порт wrpl-inspector/wrpl/carve
 * и parser/{slot,movement,fm,kill,chat,award,damage} (AGPL-3.0).
 *
 * Поток лежит в каждой части реплея по смещению 1234 + settingsBlkSize,
 * сжат zlib; куски конкатенируются по номерам частей. Времена пакетов —
 * миллисекунды от старта записи.
 *
 * Что достаём:
 *  - слоты игроков (номер слота → ник/клан/команда/аккаунт);
 *  - убийства с позициями убийцы и жертвы;
 *  - критические/тяжёлые повреждения;
 *  - чат;
 *  - траектории: наземка из MPI-пакетов позиций, авиация из пакетов
 *    лётной модели (тип 2);
 *  - зоны захвата (ECS-сущности с transform);
 *  - победившая команда (по награде hidden_win_streak).
 */

export interface SlotPlayer {
  slot: number
  userId: string
  name: string
  clanTag: string
  title: string
  team: number
}

export interface ReplayKill {
  time: number
  killerId: string
  killerModel: string
  killerPos: SpaceTime | null
  victimId: string
  victimModel: string
  victimPos: SpaceTime | null
  weapon: string
  projectileName?: string
}

export interface ReplayDamage {
  time: number
  variant: 'critical' | 'severe'
  offenderId: string
  offenderModel: string
  victimId: string
  victimModel: string
  fire: boolean
}

export interface ReplayChat {
  time: number
  sender: string
  message: string
  /** 0 — команда, 1 — все, 2 — отряд, 3 — личное */
  channel: number
  /** false для нестандартного значения, которое всё равно сохраняется как есть */
  channelValid?: boolean
}

export interface ReplayUnitPath {
  userId: string
  model: string
  source: 'ground' | 'air'
  entityId?: number
  path: SpaceTime[]
}

export interface ReplayZone {
  name: string
  x: number
  z: number
}

export interface ReplayAward {
  time: number
  slot: number
  code: string
  userId?: string
  team?: number
  /** Matched ownership change for this award when the team and time isolate a single zone. */
  zoneId?: number
}

export interface ReplayTelemetry {
  version: 1
  teamScore: ReplayTeamScore[]
  playerScore: ReplayPlayerScore[]
  awards: ReplayAward[]
  tactics: ReplayTacticalEvents
  groundWeapons: ReplayGroundWeapon[]
  groundPoses: ReplayGroundPose[]
  aircraft: ReplayAircraftState[]
  shotSignals: ReplayShotSignal[]
  trackedStores: ReplayTrackedStore[]
  unlinkedHitReports: ReplayHitReport[]
  coverage: { packetErrors: number; entityErrors: number; groundStateErrors: number; limits?: string[] }
  match?: ReplayMatchContext
}

export interface ReplayEvents {
  /** Номер победившей команды (как team в результатах) или 0 */
  teamWon: number
  players: SlotPlayer[]
  kills: ReplayKill[]
  damage: ReplayDamage[]
  chat: ReplayChat[]
  units: ReplayUnitPath[]
  zones: ReplayZone[]
  /** Ownership changes observed in the packet stream. Missing in legacy blobs. */
  captures?: ReplayCapture[]
  /** Confirmed impacts between different players. Missing in legacy blobs. */
  projectileImpacts?: ReplayProjectileImpact[]
  spawns?: ReplaySpawn[]
  moduleEvents?: ReplayModuleEvent[]
  repairEvents?: ReplayRepairEvent[]
  ammunition?: ReplayAmmunitionChange[]
  captureProgress?: ReplayCaptureProgress[]
  telemetry?: ReplayTelemetry
  /** Time of the final packet, in milliseconds. */
  endTime: number
  errors: string[]
}

export interface ReplayEventsProfile {
  headerOrderMs: number
  inflateMs: number
  packetDecodeMs: number
  finalizeMs: number
  totalMs: number
}

// ---------- разбор слотов игроков ----------

interface SlotRecord {
  playerId: bigint
  name: string
  clanTag: string
  title: string
  team: number
  realNick: string
}

const FIELD_UID = 2
const FIELD_CLAN_TAG = 5
const FIELD_TITLE = 6
const FIELD_TEAM = 9
const FIELD_REAL_NICK = 41

class ReflectionParser {
  players = new Map<number, SlotRecord>()
  readonly scoreboard = new ReplayScoreboardParser()

  constructor(private readonly captureZones: ReplayCaptureParser) {}

  parse({ payload, time }: RawPacket, fullSnapshot: boolean, onMessageError: (error: unknown) => void, uncompressed = false): void {
    const r = new BitReader(payload.subarray(4))
    const compressed = uncompressed ? 0 : r.readByte()
    let data = r
    if (compressed > 0) {
      const compSize = r.readCompressed()
      const decompressedSize = r.readCompressed()
      if (decompressedSize > MAX_SLOT_PACKET_BYTES) {
        throw new Error(`Reflection packet exceeds the decompression limit (${decompressedSize} bytes)`)
      }
      const at = Math.floor(r.bitOffset / 8)
      if (compSize > payload.length - 4 - at) {
        throw new Error('Compressed reflection packet extends past its payload')
      }
      const src = payload.subarray(4 + at, 4 + at + compSize)
      data = new BitReader(zstdDecompressSync(src, {
        maxOutputLength: Math.max(decompressedSize, 1),
      }))
    }
    const messageCount = data.readU16()
    for (let m = 0; m < messageCount; m++) {
      const messageLen = data.readU16()
      const message = new BitReader(data.readBytes(messageLen))
      try {
        const oid = message.readU16()
        const kind = oid >>> 11
        const index = oid & 0x7ff
          if (uncompressed && kind !== 0xe && kind !== 0xf) continue
          if (kind === 5 && index !== 0x7ff) {
          this.captureZones.observe(index, message, time, fullSnapshot)
          } else if (kind === 0xf) {
            this.scoreboard.observeTeam(index, message, time, fullSnapshot)
          } else if (kind === 0xe) {
            const offset = message.bitOffset
            if (index === 0x7ff) message.readCompressed() // Extended UID.
            else this.scoreboard.observePlayer(index, message, time, fullSnapshot)
            if (!fullSnapshot && !uncompressed) {
              if (index !== 0x7ff) message.setBitOffset(offset)
              this.parseSlotMessage(index, message)
            }
        }
      } catch (error) {
        // Each object has its own frame, so later objects remain usable.
        onMessageError(error)
      }
    }
  }

  private parseSlotMessage(slot: number, r: BitReader): void {
    const patch: Partial<SlotRecord> = {}
    deserializeIdFields255(r, (idx) => {
      switch (idx) {
        case FIELD_UID: {
          patch.playerId = BigInt.asIntN(64, r.readU64()) // Bot IDs are signed.
          const raw = r.readBytes(65)
          const end = raw.indexOf(0)
          patch.name = raw.subarray(0, end < 0 ? 65 : end).toString('utf8')
          break
        }
        case FIELD_CLAN_TAG:
          patch.clanTag = r.readLenStr()
          break
        case FIELD_TITLE:
          patch.title = r.readLenStr()
          break
        case FIELD_TEAM:
          patch.team = r.readByte()
          break
        case FIELD_REAL_NICK:
          patch.realNick = r.readLenStr()
          break
        default:
          return SKIP_FIELD
      }
      return undefined
    })
    const previous = this.players.get(slot)
    // Different occupants of a slot do not share names, tags or team state.
    const keepPrevious = previous && (previous.playerId === 0n || patch.playerId === undefined || patch.playerId === previous.playerId)
    const base = keepPrevious ? previous : { playerId: 0n, name: '', clanTag: '', title: '', team: 0, realNick: '' }
    this.players.set(slot, { ...base, ...patch })
  }
}

// ---------- позиции наземной техники (MPI) ----------

class MovementParser {
  /** Legacy position packets carry the entity index and its generation. */
  paths = new Map<number, SpaceTime[]>()
  private entities = new Map<number, EcsEntity>()

  constructor(private readonly ecs: EcsParser) {}

  parse(pk: RawPacket): void {
    if (pk.payload.length < 40) return
    const r = new BitReader(pk.payload.subarray(2))
    const wireId = r.readCompressed()
    const eid = Math.floor(wireId / 256) + (wireId & 0xff) * 2 ** 22
    const byteOffset = r.bitOffset >> 3
    const st: SpaceTime = {
      t: pk.time,
      x: pk.payload.readDoubleLE(11 + byteOffset),
      y: pk.payload.readDoubleLE(19 + byteOffset),
      z: pk.payload.readDoubleLE(27 + byteOffset),
    }
    let path = this.paths.get(eid)
    if (!path) {
      path = []
      this.paths.set(eid, path)
    }
    if (!this.entities.has(eid)) {
      const entity = this.ecs.mgr.getById(eid)
      if (entity) this.entities.set(eid, entity)
    }
    path.push(st)
  }

  entityForPath(eid: number): EcsEntity | undefined {
    return this.entities.get(eid) ?? this.ecs.mgr.getById(eid)
  }

  lastPositionOf(entity: EcsEntity): SpaceTime | null {
    const eid = this.ecs.mgr.getId(entity)
    return eid === undefined ? null : this.paths.get(eid)?.at(-1) ?? null
  }
}

// ---------- лётные модели (тип 2): позиции авиации ----------

interface FmEntry {
  uid: number
  entity: EcsEntity | null
  pos: { x: number; y: number; z: number } | null
}

interface FmUpdate {
  time: number
  entries: FmEntry[]
}

class FmParser {
  updates: FmUpdate[] = []
  private readonly positions = new Map<number, { entity: EcsEntity | null; position: SpaceTime }>()
  private ecs: EcsParser

  constructor(ecs: EcsParser, private readonly motion: ReplayMotionParser) {
    this.ecs = ecs
  }

  parse(pk: RawPacket): void {
    const update: FmUpdate = { time: pk.time, entries: [] }
    this.updates.push(update)
    const r = new BitReader(pk.payload)
    let uid = 0
    for (;;) {
      const hasUid = r.readBit()
      if (hasUid) uid = r.readCompressed() & 0x7ff
      else uid++
      if (uid === 0x7ff) break

      const entry: FmEntry = { uid, entity: this.ecs.mgr.uidLookup.get(uid) ?? null, pos: null }
      update.entries.push(entry)

      const noData = r.readBit()
      if (noData) continue

      const unk0 = r.readBit()
      const unk1 = r.readBit()
      if (unk0 && unk1) continue

      r.readBit() // unk2
      r.readU32() // unk3
      r.readBit() // unk4
      if (r.readBit()) {
        // unk5: три флага + битсет
        r.ignoreBits(3)
        const len = r.readUnsignedBits(4)
        r.ignoreBits(len)
      }

      const listLen = this.zigzag(r)
      if (listLen < 0) throw new Error(`fm: отрицательная длина списка ${listLen}`)
      for (let i = 0; i < listLen; i++) {
        this.zigzag(r)
        const inner = this.zigzag(r)
        for (let j = 0; j < inner; j++) this.zigzag(r)
      }

      entry.pos = { x: r.readF32(), y: r.readF32(), z: r.readF32() }
      this.positions.set(uid, { entity: entry.entity, position: { t: pk.time, ...entry.pos } })
      const attitudePacked = r.readU32()
      r.readU32() // unk12
      r.alignToByteBoundary()
      r.ignoreBytes(7)

      const state: ReplayFlightState | undefined = entry.entity && this.motion.flightDue(entry.entity, pk.time)
        ? { attitudePacked, engines: [], sensors: [], designatedTargets: [] } : undefined
      this.readEngines(r, state?.engines)
      const sensors = this.readSensors(r, state?.sensors)
      if (sensors > 0) r.readByte()
      const cm = r.readByte()
      for (let i = 0; i < cm; i++) r.ignoreBytes(2)
      if (cm > 0) r.readByte()
      this.readTargets(r, state?.designatedTargets)

      if (r.readBit()) {
        r.readU16()
        r.readU16()
      }
      if (r.readBit()) {
        const n = r.readU32()
        r.ignoreBits(n)
      }
      if (entry.entity && state) this.motion.observeFlight(entry.entity, pk.time, state)
    }
  }

  private zigzag(r: BitReader): number {
    const v = r.readCompressed() >>> 0
    return (v >>> 1) ^ -(v & 1)
  }

  private readEngines(r: BitReader, samples?: ReplayFlightState['engines']): void {
    const n = r.readByte()
    if (n > 0xf) throw new Error(`fm: двигателей ${n} > 15`)
    for (let i = 0; i < n; i++) {
      const hasPower = r.readBit()
      const state = r.readByte()
      const powerRaw = hasPower ? r.readU16() : undefined
      const healthRaw = r.readBit() ? r.readUnsignedBits(8) << 24 >> 24 : undefined
      r.readByte()
      r.readByte()
      samples?.push({
        state, ...(powerRaw === undefined ? {} : { powerRaw: powerRaw << 16 >> 16 }),
        ...(healthRaw === undefined ? {} : { healthRaw }),
      })
    }
  }

  private readSensors(r: BitReader, samples?: ReplayAircraftSensor[]): number {
    const n = r.readByte()
    if (n > 4) throw new Error(`fm: сенсоров ${n} > 4`)
    for (let i = 0; i < n; i++) this.readSensor(r, samples)
    return n
  }

  private readSensor(r: BitReader, samples?: ReplayAircraftSensor[]): void {
    const firstBool = r.readBit()
    const sensorType = r.readByte()
    const sample = samples ? { code: sensorType, on: firstBool } as ReplayAircraftSensor : undefined
    if (sample) samples?.push(sample)
    switch (sensorType >> 4) {
      case 1: {
        if (!r.readBit()) return
        const unk1 = r.readU16()
        if (sample) sample.modeBits = unk1
        r.readU32()
        r.readU16()
        r.readU16()
        r.readU16()
        if (unk1 & 0x8000) r.readByte()
        if (r.readBit()) r.readByte()
        break
      }
      case 2: {
        if (!firstBool) return
        r.readBit()
        r.readU16()
        r.ignoreBytes(24)
        r.readU32()
        break
      }
      case 3:
        throw new Error('fm: сенсор типа 3')
      case 4:
        if (r.readBit()) r.ignoreBytes(12)
        break
    }
    if (r.readBit()) {
      const count = r.readUnsignedBits(6)
      for (let i = 0; i < count; i++) {
        const target = r.readU32()
        if (sample && target >>> 16 === 0xffff) (sample.contacts ??= []).push(target & 0xffff)
      }
      r.ignoreBits(6)
    }
  }

  private readTargets(r: BitReader, targets?: number[]): void {
    const n = r.readUnsignedBits(4)
    if (n > 8) throw new Error(`fm: целей ${n} > 8`)
    for (let i = 0; i < n; i++) {
      const kind = r.readByte()
      r.readByte()
      if (r.readBit()) r.ignoreBytes(12)
      if (r.readBit()) r.ignoreBytes(18)
      else r.ignoreBytes(24)
      r.readU32()
      r.readBit()
      r.readBit()
      if (r.readBit()) r.readByte()
      r.readBit()
      const unk15 = r.readBit()
      r.readBit()
      if (unk15) r.readByte()
      if (r.readBit()) {
        const target = r.readU32()
        if (kind === 6 && target >>> 16 === 0xffff) targets?.push(target & 0xffff)
      }
    }
  }

  /** Flight updates are sparse. A reused UID must not inherit the previous aircraft's position. */
  lastPositionOf(uid: number): SpaceTime | null {
    const last = this.positions.get(uid)
    return last && last.entity === (this.ecs.mgr.uidLookup.get(uid) ?? null) ? last.position : null
  }
}

// ---------- убийства, повреждения, награды, чат ----------

class KillParser {
  kills: ReplayKill[] = []

  constructor(
    private ecs: EcsParser,
    private ground: MovementParser,
    private air: FmParser,
    private gm: GmSyncParser,
    private slots: Map<number, SlotRecord>,
  ) {}

  parse(pk: RawPacket): void {
    const kill: ReplayKill = {
      time: pk.time, killerId: '', killerModel: '', killerPos: null, victimId: '', victimModel: '', victimPos: null, weapon: '',
    }
    let killerSlot = -1
    let reportedModel = ''
    const r = new BitReader(pk.payload.subarray(4))
    deserializeIdFields32(r, (field) => {
      switch (field) {
        case 1:
          killerSlot = r.readU32()
          break
        case 2:
          reportedModel = r.readLenStr()
          break
        case 3: {
          const uid = r.readU16() & 0x7ff
          if (uid !== 0x7ff) {
            const entity = this.ecs.mgr.uidLookup.get(uid) ?? null
            kill.victimId = userIdOf(entity, this.slots)
            kill.victimModel = modelOf(entity)
            kill.victimPos = this.resolvePosition(entity, uid)
          }
          break
        }
        case 4: {
          const uid = r.readU16() & 0x7ff
          if (uid !== 0x7ff) {
            const entity = this.ecs.mgr.uidLookup.get(uid) ?? null
            kill.killerId = userIdOf(entity, this.slots)
            kill.killerModel = modelOf(entity)
            kill.killerPos = this.resolvePosition(entity, uid)
          }
          break
        }
        case 0xa:
          kill.weapon = r.readLenStr()
          break
        case 0xb:
          r.readU32() // pid жертвы
          break
        case 0xc: {
          const projectileName = r.readLenStr()
          if (projectileName) kill.projectileName = projectileName
          break
        }
        default:
          return SKIP_FIELD
      }
      return undefined
    })
    const attacker = this.slots.get(killerSlot)
    if (kill.killerId === '' && attacker && attacker.playerId !== 0n) kill.killerId = attacker.playerId.toString(10)
    if (kill.killerModel === '') kill.killerModel = reportedModel
    this.kills.push(kill)
  }

  resolvePosition(entity: EcsEntity | null, uid: number): SpaceTime | null {
    const gmPath = this.gm.paths.get(uid)
    const candidates = [
      entity ? this.ground.lastPositionOf(entity) : null,
      this.air.lastPositionOf(uid),
      gmPath && gmPath.length > 0 ? gmPath[gmPath.length - 1]! : null,
    ].filter((p): p is SpaceTime => p !== null)
    if (candidates.length === 0) return null
    return candidates.reduce((a, b) => (b.t > a.t ? b : a))
  }
}

function parseAward(pk: RawPacket, slots: Map<number, SlotRecord>): ReplayAward {
  const r = new BitReader(pk.payload.subarray(4))
  r.ignoreBytes(3)
  const slot = r.readByte()
  r.ignoreBytes(3)
  const code = r.readVarLenStr()
  const player = slots.get(slot)
  return {
    time: pk.time, slot, code,
    ...(player?.playerId ? { userId: player.playerId.toString() } : {}),
    ...(player?.team ? { team: player.team } : {}),
  }
}

interface RawDamage {
  time: number
  variant: 'critical' | 'severe'
  offended: EcsEntity | null
  player: EcsEntity | null
  fire: boolean
}

function parseDamage(pk: RawPacket, variant: 'critical' | 'severe', ecs: EcsParser): RawDamage {
  const ret: RawDamage = { time: pk.time, variant, offended: null, player: null, fire: false }
  const r = new BitReader(pk.payload.subarray(4))
  deserializeIdFields32(r, (field) => {
    switch (field) {
      case 1:
        ret.offended = ecs.mgr.uidLookup.get(r.readU16() & 0x7ff) ?? null
        break
      case 2:
        r.readU32()
        break
      case 3:
        r.readLenStr()
        break
      case 4:
        ret.player = ecs.mgr.uidLookup.get(r.readU16() & 0x7ff) ?? null
        break
      case 5:
        if (variant === 'critical') ret.fire = r.readBit()
        else r.readByte()
        break
      case 6:
        r.readByte()
        break
      default:
        return SKIP_FIELD
    }
    return undefined
  })
  return ret
}

export function isValidReplayChatChannel(channel: number): boolean {
  return Number.isInteger(channel) && channel >= 0 && channel <= 3
}

function parseChat(pk: RawPacket): ReplayChat {
  const r = new BitReader(pk.payload)
  // Длины — varint: сообщение длиннее 127 байт (кириллица, китайский) иначе
  // обрезалось, а байт канала брался из середины текста.
  const sender = r.readVarLenStr()
  const message = r.readVarLenStr()
  const channel = r.readByte()
  return {
    time: pk.time,
    sender,
    message,
    channel,
    channelValid: isValidReplayChatChannel(channel),
  }
}

// ---------- оркестрация ----------

function isMovementPacket(payload: Buffer): boolean {
  return (
    payload.length >= 14
    && payload[0] === 0xff
    && payload[1] === 0x0f
    && payload[5] === 0xa3
    && payload[6] === 0xf0
    && payload[10] === 0x00
    && payload[11] === 0x00
    && payload[13] === 0x13
  ) || (
    payload.length >= 13
    && payload[0] === 0xff
    && payload[1] === 0x0f
    && payload[4] === 0xa3
    && payload[5] === 0xf0
    && payload[9] === 0x00
    && payload[10] === 0x00
    && payload[12] === 0x13
  )
}

function userIdOf(entity: EcsEntity | null, slots: Map<number, SlotRecord>): string {
  if (!entity) return ''
  const slot = entity.data.get('unit__playerId')
  if (typeof slot !== 'number') return ''
  const rec = slots.get(slot)
  return rec && rec.playerId !== 0n ? rec.playerId.toString(10) : ''
}

function modelOf(entity: EcsEntity | null): string {
  const model = entity?.data.get('unit__className')
  return typeof model === 'string' ? model : ''
}

const ZONE_TEMPLATE_HINT = /(?:cap(?:ture)?[_-]?zone|base[_-]?zone|capture[_-]?point|objective[_-]?zone)/i
const ZONE_COMPONENT_HINT = /^(?:capture_zone__|capzone__)/i

function finiteNumberArray(value: unknown): number[] | null {
  if (Array.isArray(value) && value.every((item) => typeof item === 'number' && Number.isFinite(item))) {
    return value
  }
  return null
}

function zonePosition(entity: EcsEntity): { x: number; z: number } | null {
  const transform = entity.data.get('transform')
  if (transform === null || typeof transform !== 'object') return null
  const value = transform as { pos?: unknown; tm?: unknown }
  const pos = finiteNumberArray(value.pos)
  if (pos && pos.length >= 3) return { x: pos[0]!, z: pos[2]! }
  const matrix = Array.isArray(value.tm) ? value.tm : null
  const translation = matrix && finiteNumberArray(matrix[3])
  if (translation && translation.length >= 3) return { x: translation[0]!, z: translation[2]! }
  return null
}

function zoneName(entity: EcsEntity): string {
  const name = entity.data.get('capture_zone__name')
  if (typeof name === 'string' && name.trim() !== '') return name.trim()
  const id = entity.data.get('capture_zone__zoneId')
  return typeof id === 'number' && Number.isInteger(id) ? `zone_${id}` : entity.template
}

/**
 * Сжатие пакетного потока части. До версии игры 2.59 — zlib (`78 xx`),
 * с 2.59 (заголовок 101404) — zstd-кадр (`28 b5 2f fd`). Определяем по магии,
 * а не по версии: старые и новые реплеи разбираются одним кодом.
 */
export function packetStreamCodec(packed: Uint8Array): 'zstd' | 'zlib' {
  return packed.length >= 4
    && packed[0] === 0x28 && packed[1] === 0xb5 && packed[2] === 0x2f && packed[3] === 0xfd
    ? 'zstd'
    : 'zlib'
}

function isBattleEndPacket(packet: RawPacket): boolean {
  return packet.type === 0 && packet.payload.length === 0
}

function* iteratePartPackets(stream: Buffer, seq: number, partNumber: number): Generator<RawPacket> {
  let last: RawPacket | undefined
  try {
    for (const packet of iteratePackets(stream, seq)) {
      last = packet
      yield packet
    }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new InvalidReplayPartError(partNumber, message, { cause })
  }
  // A complete part ends in a segment break (type 5) or the battle end (type 0).
  // This also detects truncation on an exact packet boundary.
  if (last === undefined || (last.type !== 5 && !isBattleEndPacket(last))) {
    throw new InvalidReplayPartError(partNumber, 'Missing replay segment terminator')
  }
}

/** Decode the replay parts and record recoverable packet failures in events.errors. */
export function extractReplayEventsProfiled(
  parts: Buffer[],
  hashes: ComponentHashMaps,
): { events: ReplayEvents; profile: ReplayEventsProfile; finalPacketPartNumber: number | null } {
  const totalStarted = performance.now()
  const captureZones = new ReplayCaptureParser()
  const slot = new ReflectionParser(captureZones)
  const describeUnit = (entity: EcsEntity) => ({ userId: userIdOf(entity, slot.players), model: modelOf(entity) })
  const units: ReplayUnitPath[] = []
  const initialGroundOwners = new Map<number, { userId: string; model: string }>()
  const keepGroundPath = (uid: number, entity: EcsEntity, path: SpaceTime[]): void => {
    if (path.length < 2) return
    const initial = initialGroundOwners.get(uid)
    units.push({
      userId: initial?.userId || userIdOf(entity, slot.players),
      model: initial?.model || modelOf(entity),
      source: 'ground',
      path: thinPath(path),
    })
  }
  const gm = new GmSyncParser(
    (uid) => {
      const entity = ecs.mgr.uidLookup.get(uid)
      if (entity) initialGroundOwners.set(uid, { userId: userIdOf(entity, slot.players), model: modelOf(entity) })
    },
    (uid, time, weaponIndex, ammoIndex, rounds) => ammunition.observeGround(uid, time, weaponIndex, ammoIndex, rounds),
    (uid, time, weaponIndex, state) => motion.observeWeapon(uid, time, weaponIndex, state),
    (uid, time): void => {
      const entity = motion.groundDue(uid, time)
      if (!entity) return
      const pose = gm.turretsAt(uid, time, replayVersion, true)
      if (pose) motion.observeGround(entity, pose)
    },
  )
  const ecs = new EcsParser(hashes, (uid, entity) => {
    const path = gm.retireUid(uid)
    if (path) keepGroundPath(uid, entity, path)
    initialGroundOwners.delete(uid)
  })
  const movement = new MovementParser(ecs)
  const motion = new ReplayMotionParser(ecs.mgr, describeUnit)
  const tactics = new ReplayTacticsParser(ecs.mgr, playerSlot => {
    const player = slot.players.get(playerSlot)
    return player?.playerId ? { userId: player.playerId.toString(), team: player.team } : undefined
  })
  const fm = new FmParser(ecs, motion)
  const kills = new KillParser(ecs, movement, fm, gm, slot.players)
  const resolveUnit = (entityId: number) => {
    const entity = ecs.mgr.getById(entityId)
    if (!entity) return undefined
    const unit = describeUnit(entity)
    return unit.model ? unit : undefined
  }
  const spawns = new ReplaySpawnParser(ecs.mgr, describeUnit)
  const modules = new ReplayModuleParser()
  const ammunition = new ReplayAmmunitionParser(ecs.mgr, describeUnit)
  const damage: RawDamage[] = []
  const chat: ReplayChat[] = []
  const awards = new Map<string, ReplayAward>()
  let limitedAwards = false
  const errors: string[] = []
  let packetErrors = 0
  const recordPacketError = (pk: RawPacket, error: unknown): void => {
    packetErrors++
    if (errors.length >= 200) return
    const message = error instanceof EofError ? 'Unexpected end of packet' : error instanceof Error ? error.message : String(error)
    errors.push(`Packet ${pk.seq} (type ${pk.type}): ${message}`)
  }
  let teamWon: 0 | 1 | 2 = 0
  let endTime = 0

  // Each part has its own header and packet stream. The decoder state spans parts.
  let phaseStarted = performance.now()
  const ordered = parts
    .map((buf) => ({ buf, header: parseWrplHeader(buf) }))
    .filter((p) => p.header.isServer)
    .sort((a, b) => a.header.partNumber - b.header.partNumber)
  const headerOrderMs = performance.now() - phaseStarted
  const replayVersion = ordered[0]?.header.version ?? 0
  ecs.useReplayVersion(replayVersion)
  let savedImpactMounts = 0
  const projectiles = new ReplayProjectileParser(ecs.mgr, describeUnit, {
    positionOf: (uid) => kills.resolvePosition(ecs.mgr.uidLookup.get(uid) ?? null, uid),
    onImpact: (impact, offenderUid) => {
      if (savedImpactMounts >= MAX_SAVED_IMPACT_MOUNTS || !impact.offenderModel.startsWith('tankModels/')) return
      const sample = gm.turretsAt(offenderUid, impact.time, replayVersion)
      if (sample && sample.mounts.length <= MAX_SAVED_IMPACT_MOUNTS - savedImpactMounts) {
        impact.turretAtImpact = sample
        savedImpactMounts += sample.mounts.length
      }
    },
  })
  let inflateMs = 0
  let packetDecodeMs = 0

  let seq = 0
  let finalPacketPartNumber: number | null = null
  for (const { buf, header } of ordered) {
    let stream: Buffer
    phaseStarted = performance.now()
    const start = 1234 + header.settingsBlkSize
    const end = header.resultsBlkOffset || buf.length
    if (end <= start || end > buf.length) {
      throw new InvalidReplayPartError(header.partNumber, 'Invalid replay packet stream bounds')
    }
    const packed = buf.subarray(start, end)
    const codec = packetStreamCodec(packed)
    try {
      stream = codec === 'zstd'
        ? zstdDecompressSync(packed, { maxOutputLength: MAX_REPLAY_STREAM_BYTES })
        : inflateSync(packed, { maxOutputLength: MAX_REPLAY_STREAM_BYTES })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      throw new InvalidReplayPartError(header.partNumber, `Cannot decompress ${codec} packet stream: ${message}`, { cause: err })
    }
    inflateMs += performance.now() - phaseStarted
    phaseStarted = performance.now()
    for (const pk of iteratePartPackets(stream, seq, header.partNumber)) {
      seq = pk.seq + 1
      if (pk.time > endTime) endTime = pk.time
      finalPacketPartNumber = isBattleEndPacket(pk) ? header.partNumber : null
      try {
        switch (pk.type) {
          case 2:
            fm.parse(pk)
            break
          case 3: {
            const message = parseChat(pk)
            chat.push(message)
            if (message.channelValid === false && errors.length < 200) {
              errors.push(`Packet ${pk.seq}: unknown chat channel ${message.channel}`)
            }
            break
          }
          case 4:
            if (
              pk.payload.length >= 4
              && pk.payload[0] === 0x02
              && pk.payload[1] === 0x58
            ) {
              const kind = pk.payload[2]
              const tail = pk.payload[3]
              if (kind === 0x2d && tail === 0xf0) {
                slot.parse(pk, false, error => recordPacketError(pk, error))
              } else if (kind === 0x36 && tail === 0xd1) {
                slot.parse(pk, true, error => recordPacketError(pk, error))
                } else if (kind === 0xaa && tail === 0xf0) {
                  slot.parse(pk, false, error => recordPacketError(pk, error), true)
              } else if ((kind === 0x74 || kind === 0x73) && tail === 0xf0) {
                gm.parse(pk.payload, pk.time)
              } else if (kind === 0x58 && tail === 0xf0) {
                kills.parse(pk)
              } else if (kind === 0x78 && tail === 0xf0) {
                  const award = parseAward(pk, slot.players)
                  if (award.code === 'hidden_win_streak' && (award.team === 1 || award.team === 2)) teamWon = award.team
                  if (/^[a-zA-Z0-9_./-]{1,128}$/.test(award.code)) {
                    const key = `${award.time}/${award.slot}/${award.code}`
                    if (awards.size >= 16_384) limitedAwards = true
                    else if (!awards.has(key) || award.userId && !awards.get(key)?.userId) awards.set(key, award)
                  }
              } else if (kind === 0x56 && tail === 0xf0) {
                damage.push(parseDamage(pk, 'critical', ecs))
              } else if (kind === 0x57 && tail === 0xf1) {
                damage.push(parseDamage(pk, 'severe', ecs))
              }
            } else if (isMovementPacket(pk.payload)) {
              movement.parse(pk)
            }
            projectiles.parse(pk.payload, pk.time)
            spawns.parse(pk.payload, pk.time)
            ammunition.parse(pk.payload, pk.time)
              tactics.parse(pk.payload, pk.time)
            break
          case 6:
              ecs.parsePacket(pk.payload, pk.time, tactics)
            modules.readEntityMessage(pk.payload, pk.time, resolveUnit)
            break
          case 8:
            modules.readClassCatalog(pk.payload)
            break
        }
      } catch (err) {
        recordPacketError(pk, err)
      }
    }
    packetDecodeMs += performance.now() - phaseStarted
  }
  ecs.assertSupportedConstructFormat()

  for (const entityError of ecs.entityErrors) {
    if (errors.length >= 200) break
    errors.push(`ECS entity ${entityError}`)
  }

  const finalizeStarted = performance.now()
  const players: SlotPlayer[] = []
  for (const [n, p] of [...slot.players.entries()].sort((a, b) => a[0] - b[0])) {
    if (p.playerId === 0n || (p.name === '' && p.realNick === '')) continue
    players.push({
      slot: n,
      userId: p.playerId.toString(10),
      name: p.realNick || p.name,
      clanTag: p.clanTag,
      title: p.title,
      team: p.team,
    })
  }

  // Include ongoing vehicles; retired UIDs were saved with their previous owners.
  for (const [uid, path] of gm.paths) {
    const entity = ecs.mgr.uidLookup.get(uid)
    if (entity) keepGroundPath(uid, entity, path)
  }
  // Older replays use generation-tagged entities for ground positions.
  for (const [eid, path] of movement.paths) {
    const entity = movement.entityForPath(eid)
    if (!entity || path.length < 2) continue
    units.push({
      userId: userIdOf(entity, slot.players),
      model: modelOf(entity),
      source: 'ground',
      path: thinPath(path),
    })
  }

  // Group flight-model updates by entity generation.
  const airPaths = new Map<EcsEntity, SpaceTime[]>()
  for (const upd of fm.updates) {
    for (const e of upd.entries) {
      if (!e.entity || !e.pos) continue
      let path = airPaths.get(e.entity)
      if (!path) {
        path = []
        airPaths.set(e.entity, path)
      }
      path.push({ t: upd.time, ...e.pos })
    }
  }
  for (const [entity, path] of airPaths) {
    if (path.length < 2) continue
    const entityId = ecs.mgr.getId(entity)
    units.push({
      userId: userIdOf(entity, slot.players),
      model: modelOf(entity),
      source: 'air',
      path: thinPath(path),
      ...(entityId === undefined ? {} : { entityId }),
    })
  }

  // Template names and transforms vary across game versions. Check component
  // names too, and retain the valid point (0, 0).
  const zones: ReplayZone[] = []
  const seenZones = new Set<string>()
  for (const entity of ecs.mgr.entities.values()) {
    const isZone = ZONE_TEMPLATE_HINT.test(entity.template) ||
      entity.data.components.some((component) => ZONE_COMPONENT_HINT.test(component.name))
    if (!isZone) continue
    const point = zonePosition(entity)
    if (!point) continue
    const key = `${Math.round(point.x * 10)}:${Math.round(point.z * 10)}`
    if (seenZones.has(key)) continue
    seenZones.add(key)
    zones.push({ name: zoneName(entity), x: point.x, z: point.z })
  }

  const resolvedKills = kills.kills.filter((kill) => kill.victimId !== '' || kill.victimModel !== '')
  if (ecs.hasUnknownComponents && (
    (kills.kills.length > 0 && resolvedKills.length === 0)
    || (players.length > 0 && gm.paths.size + movement.paths.size + airPaths.size > 0
      && units.every((unit) => unit.userId === '' || unit.model === ''))
  )) {
    throw new EcsDictionaryError('Unknown ECS components prevented attribution of replay events')
  }

  const captures = captureZones.captures.sort((a, b) => a.time - b.time)
  const captureAwards = [...awards.values()].sort((a, b) => a.time - b.time)
  let captureStart = 0
  for (const award of captureAwards) {
    if (award.code !== 'hidden_base_capturer' || award.team === undefined) continue
    while ((captures[captureStart]?.time ?? Infinity) < award.time - 250) captureStart++
    let zoneId: number | undefined
    for (let i = captureStart; i < captures.length; i++) {
      const capture = captures[i]!
      if (capture.time > award.time + 250) break
      if (capture.team !== award.team) continue
      if (zoneId !== undefined && zoneId !== capture.zoneId) {
        zoneId = undefined
        break
      }
      zoneId = capture.zoneId
    }
    if (zoneId !== undefined) award.zoneId = zoneId
  }
  const tacticalEvents = tactics.finish()
  const limits = [
    ...(limitedAwards ? ['awards'] : []),
    ...(slot.scoreboard.limited ? ['scoreboard'] : []),
    ...(tacticalEvents.limited ? ['tactics'] : []),
    ...(motion.limited ? ['motion'] : []),
    ...(modules.shotsLimited ? ['shotSignals'] : []),
    ...(projectiles.limited ? ['projectiles'] : []),
  ]
  const events: ReplayEvents = {
    teamWon,
    players,
    kills: resolvedKills,
    damage: damage.map((d) => ({
      time: d.time,
      variant: d.variant,
      offenderId: userIdOf(d.player, slot.players),
      offenderModel: modelOf(d.player),
      victimId: userIdOf(d.offended, slot.players),
      victimModel: modelOf(d.offended),
      fire: d.fire,
    })),
    chat,
    units,
    zones,
    captures,
    projectileImpacts: projectiles.finish(),
    spawns: spawns.finish(),
    moduleEvents: modules.moduleEvents.sort((a, b) => a.time - b.time),
    repairEvents: modules.repairEvents.sort((a, b) => a.time - b.time),
    ammunition: ammunition.finish(),
    captureProgress: captureZones.captureProgress.sort((a, b) => a.time - b.time),
    telemetry: {
      version: 1,
      teamScore: slot.scoreboard.teamScore.sort((a, b) => a.time - b.time),
      playerScore: slot.scoreboard.playerScore.sort((a, b) => a.time - b.time),
      awards: captureAwards,
      tactics: tacticalEvents,
      groundWeapons: motion.groundWeapons.sort((a, b) => a.time - b.time),
      groundPoses: motion.groundPoses.sort((a, b) => a.time - b.time),
      aircraft: motion.aircraft.sort((a, b) => a.time - b.time),
      shotSignals: modules.shotSignals.sort((a, b) => a.time - b.time),
      trackedStores: projectiles.finishTrackedStores(),
      unlinkedHitReports: projectiles.finishUnlinkedHits(),
      coverage: {
        packetErrors,
        entityErrors: ecs.entityErrors.length,
        groundStateErrors: gm.errors,
        ...(limits.length ? { limits } : {}),
      },
    },
    endTime,
    errors,
  }
  const finalizeMs = performance.now() - finalizeStarted
  return {
    events,
    finalPacketPartNumber,
    profile: {
      headerOrderMs,
      inflateMs,
      packetDecodeMs,
      finalizeMs,
      totalMs: performance.now() - totalStarted,
    },
  }
}

export const DEFAULT_REPLAY_FETCH_CONCURRENCY = 2
export const REPLAY_TOTAL_MAX_BYTES = 512 * 1024 * 1024
const PROCESS_BUDGET_WAIT_TIMEOUT_MS = 30_000
let replayProcessByteBudget = new AsyncByteBudget(
  workerResourcePlan().replayProcessByteBudgetMb * 1024 * 1024,
)
let exactReplayReservationsEnabled = false

export function configureReplayProcessBudget(options: { exactReservations: boolean; maxBudgetMb?: number }): void {
  exactReplayReservationsEnabled = options.exactReservations
  if (options.maxBudgetMb !== undefined && replayProcessByteBudget.limitBytes > options.maxBudgetMb * 1024 * 1024) {
    replayProcessByteBudget = new AsyncByteBudget(options.maxBudgetMb * 1024 * 1024)
  }
}

export function replayProcessByteBudgetSnapshot(): ByteBudgetSnapshot {
  return replayProcessByteBudget.snapshot()
}

export interface IndexedReplayPartTiming extends ReplayPartTiming {
  index: number
}

export interface ReplayPartsTiming {
  startedAtMs: number
  completedAtMs: number
  totalMs: number
  outcome: 'success' | 'error' | 'aborted'
  requestedParts: number
  completedParts: number
  concurrency: number
  peakActive: number
  maxTotalBytes: number
  peakBudgetBytes: number
  bytes: number
  cacheHits: number
  networkParts: number
  networkAttempts: number
  retries: number
  httpErrors: number
  slotWaitMs: number
  ttfbMs: number
  downloadMs: number
  retryDelayMs: number
  processBudgetWaitMs: number
  processBudgetLimitBytes: number
  processBudgetPeakBytes: number
  parts: IndexedReplayPartTiming[]
}

export interface ReplayPartsFetchOptions {
  concurrency?: number
  maxTotalBytes?: number
  /** A confirmed missing suffix can be checked by the full battle parser for final results. */
  allowMissingTail?: boolean
  priority?: ReplayFetchPrioritySource
  retryRateLimited?: boolean
  /** Reuse a verified same-path redirect within one stored archive replay. */
  reusePartRedirect?: boolean
  fallbackSessionId?: string | undefined
  /** Only for isolated benchmarks and smoke checks. Undefined uses the production cache. */
  cacheDirectory?: string | null
  /** Null disables the process budget for isolated benchmarks and tests. */
  processByteBudget?: AsyncByteBudget | null
  processBudgetTimeoutMs?: number
  exactProcessReservation?: boolean
  onTiming?: (timing: ReplayPartsTiming) => void
}

export interface RetainedReplayParts {
  parts: Buffer[]
  release(): void
}

export class ReplayPartsFetchError extends Error {
  readonly timing: ReplayPartsTiming
  readonly originalError: unknown

  constructor(error: unknown, timing: ReplayPartsTiming) {
    super(error instanceof Error ? error.message : String(error))
    this.name = error instanceof Error ? error.name : 'ReplayPartsFetchError'
    this.timing = timing
    this.originalError = error
  }
}

export function isReplayByteBudgetSchedulingError(error: unknown): boolean {
  const cause = error instanceof ReplayPartsFetchError ? error.originalError : error
  return cause instanceof ByteBudgetTimeoutError || cause instanceof ByteBudgetOversizeError
}

/**
 * Все части реплея (для событий нужен весь поток пакетов) — через дисковый
 * cache. Pipeline ограничен числом ответов и worst-case суммой уже загруженных
 * плюс in-flight частей; паузы и ретраи к CDN остаются в fetchReplayPart.
 */
export async function fetchReplayParts(
  partUrls: string[],
  signal?: AbortSignal,
  options: ReplayPartsFetchOptions = {},
): Promise<Buffer[]> {
  const retained = await fetchReplayPartsRetained(partUrls, signal, options)
  try {
    return retained.parts
  } finally {
    retained.release()
  }
}

export async function fetchReplayPartsRetained(
  partUrls: string[],
  signal?: AbortSignal,
  options: ReplayPartsFetchOptions = {},
): Promise<RetainedReplayParts> {
  const started = performance.now()
  const startedAtMs = Date.now()
  const processBudget = options.processByteBudget === undefined
    ? replayProcessByteBudget
    : options.processByteBudget
  const exactProcessReservation =
    options.exactProcessReservation ?? exactReplayReservationsEnabled
  const requestedProcessBudgetTimeoutMs =
    options.processBudgetTimeoutMs ?? PROCESS_BUDGET_WAIT_TIMEOUT_MS
  const processBudgetTimeoutMs =
    Number.isFinite(requestedProcessBudgetTimeoutMs) && requestedProcessBudgetTimeoutMs >= 0
      ? requestedProcessBudgetTimeoutMs
      : PROCESS_BUDGET_WAIT_TIMEOUT_MS
  const requestedConcurrency = options.concurrency
    ?? Math.max(DEFAULT_REPLAY_FETCH_CONCURRENCY, replayDownloadRouteCount())
  const concurrency = Number.isFinite(requestedConcurrency)
    ? Math.max(1, Math.min(3, Math.floor(requestedConcurrency)))
    : DEFAULT_REPLAY_FETCH_CONCURRENCY
  const requestedMaxTotalBytes = options.maxTotalBytes ?? REPLAY_TOTAL_MAX_BYTES
  const maxTotalBytes = Number.isFinite(requestedMaxTotalBytes) && requestedMaxTotalBytes > 0
    ? Math.floor(requestedMaxTotalBytes)
    : REPLAY_TOTAL_MAX_BYTES
  const parts = new Array<Buffer>(partUrls.length)
  const redirectHints: ReplayPartRedirectHints | undefined =
    options.reusePartRedirect && partUrls.length > 1 ? new Map() : undefined
  let missingTail: { index: number; error: ReplayPartRequestError } | undefined
  const partTimings = new Array<IndexedReplayPartTiming | undefined>(partUrls.length)
  const controller = new AbortController()
  const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  let nextIndex = 0
  let active = 0
  let peakActive = 0
  let loadedBytes = 0
  let reservedBytes = 0
  let peakBudgetBytes = 0
  let failed = false
  let firstError: unknown = null
  let processBudgetWaitMs = 0
  let processBudgetPeakBytes = processBudget?.snapshot().usedBytes ?? 0
  const replayLimitBytes = Math.min(maxTotalBytes, processBudget?.limitBytes ?? maxTotalBytes)
  const claimBytes = Math.min(replayLimitBytes, partUrls.length * REPLAY_PART_MAX_BYTES)
  const claimWholeReplay = processBudget !== null && partUrls.length > 1
  let processReservation: ByteBudgetReservation | undefined
  let finishedParts = 0
  let finishedBytes = 0
  const releaseProcessReservation = (): void => {
    processReservation?.release()
    processReservation = undefined
  }
  let capacityChanged = Promise.withResolvers<void>()
  const wakeCapacity = (): void => {
    capacityChanged.resolve()
    capacityChanged = Promise.withResolvers<void>()
  }

  const reservePartBytes = async (index: number, requested: number, exact: boolean): Promise<number> => {
    for (;;) {
      if (combinedSignal.aborted) throw abortError()
      const remaining = replayLimitBytes - loadedBytes
      const bytes = exact ? requested : Math.min(requested, remaining)
      if (bytes <= 0 || bytes > remaining) {
        throw new Error(`Replay part ${index + 1}/${partUrls.length}: replay exceeds its ${replayLimitBytes}-byte budget`)
      }
      if (reservedBytes + bytes <= remaining) {
        reservedBytes += bytes
        peakBudgetBytes = Math.max(peakBudgetBytes, loadedBytes + reservedBytes)
        return bytes
      }
      // An in-flight reservation can shrink once its part is read. Retained bytes cannot.
      await capacityChanged.promise
    }
  }
  const releaseReservation = (bytes: number): void => {
    reservedBytes -= bytes
    wakeCapacity()
  }
  const commitReservation = (reserved: number, bytes: number): void => {
    releaseReservation(reserved)
    loadedBytes += bytes
    peakBudgetBytes = Math.max(peakBudgetBytes, loadedBytes + reservedBytes)
  }
  const acquireProcessReservation = async (bytes: number): Promise<void> => {
    if (!processBudget) return
    const budgetWaitStarted = performance.now()
    processReservation = await processBudget.acquire(bytes, {
      signal: combinedSignal,
      timeoutMs: processBudgetTimeoutMs,
      priority: () => replayFetchPriorityRank(options.priority),
    })
    processBudgetWaitMs += performance.now() - budgetWaitStarted
    processBudgetPeakBytes = Math.max(processBudgetPeakBytes, processBudget.snapshot().usedBytes)
  }
  const finishPart = (bytes: number): void => {
    if (!claimWholeReplay) return
    finishedParts++
    finishedBytes += bytes
    processReservation?.shrinkTo(Math.min(claimBytes, finishedBytes + (partUrls.length - finishedParts) * REPLAY_PART_MAX_BYTES))
  }
  const fail = (error: unknown): void => {
    if (failed) return
    failed = true
    firstError = error
    controller.abort(error)
  }

  const runner = async (): Promise<void> => {
    for (;;) {
      if (combinedSignal.aborted) {
        if (failed) return
        const error = abortError()
        fail(error)
        throw error
      }
      const index = nextIndex
      nextIndex += 1
      if (index >= partUrls.length) return
      const partUrl = partUrls[index]!

      let reserved = 0
      let activeStarted = false
      let retainProcessReservation = false
      const claimBeforeFetch = !claimWholeReplay && partUrls.length === 1
        && (!exactProcessReservation || hasReplayPartCachePath(partUrl, options.cacheDirectory, options.fallbackSessionId))
      const releasePartReservation = (): void => {
        if (!claimWholeReplay) releaseProcessReservation()
        if (reserved > 0) {
          releaseReservation(reserved)
          reserved = 0
        }
      }
      const reservePartMemory = async (requestedBytes: number, exact: boolean): Promise<number> => {
        if (!Number.isSafeInteger(requestedBytes) || requestedBytes <= 0) {
          throw new Error(
            `Replay part ${index + 1}/${partUrls.length}: invalid reservation of ${requestedBytes} bytes`,
          )
        }
        if (reserved > 0) {
          if (exact && requestedBytes > reserved) {
            throw new Error(
              `Replay part ${index + 1}/${partUrls.length}: ${requestedBytes} bytes exceed the ${reserved}-byte reservation`,
            )
          }
          return reserved
        }
        reserved = await reservePartBytes(index, requestedBytes, exact)
        if (claimWholeReplay) return reserved
        try {
          await acquireProcessReservation(reserved)
        } catch (error) {
          releaseReservation(reserved)
          reserved = 0
          throw error
        }
        return reserved
      }
      const commitPartMemory = (bytes: number): void => {
        if (bytes > reserved) {
          throw new Error(`Replay part ${index + 1}/${partUrls.length}: ${bytes} bytes exceed the ${reserved}-byte reservation`)
        }
        if (!claimWholeReplay) processReservation?.shrinkTo(bytes)
        commitReservation(reserved, bytes)
        reserved = 0
        retainProcessReservation = true
      }
      try {
        if (claimBeforeFetch) {
          // A part lock cannot wait for memory held by another replay that needs that lock.
          await reservePartMemory(REPLAY_PART_MAX_BYTES, false)
        }
        active += 1
        activeStarted = true
        peakActive = Math.max(peakActive, active)
        const part = await fetchReplayPart(partUrl, {
          signal: combinedSignal,
          fallbackSessionId: options.fallbackSessionId,
          ...(options.priority === undefined ? {} : { priority: options.priority }),
          ...(options.retryRateLimited === undefined ? {} : { retryRateLimited: options.retryRateLimited }),
          ...(redirectHints ? { redirectHints } : {}),
          ...(options.cacheDirectory === undefined
            ? {}
            : { cacheDirectory: options.cacheDirectory }),
          memoryReservation: {
            reserve: reservePartMemory,
            commit: commitPartMemory,
            release: claimBeforeFetch ? () => undefined : releasePartReservation,
          },
          onTiming: (timing) => {
            partTimings[index] = { ...timing, index }
          },
        })
        parts[index] = part
        finishPart(part.byteLength)
      } catch (error) {
        if (options.allowMissingTail && index > 0 && error instanceof ReplayPartRequestError
          && (error.status === 404 || error.status === 410)) {
          if (!missingTail || index < missingTail.index) missingTail = { index, error }
          finishPart(0)
          continue
        }
        fail(error)
        throw error
      } finally {
        if (!retainProcessReservation) releasePartReservation()
        if (activeStarted) active -= 1
      }
    }
  }

  combinedSignal.addEventListener('abort', wakeCapacity, { once: true })
  try {
    // Reserve a replay's worst-case footprint up front so two partial replays cannot block each other.
    if (claimWholeReplay) await acquireProcessReservation(claimBytes)
    const runners = Array.from(
      { length: Math.min(concurrency, Math.max(1, partUrls.length)) },
      () => runner(),
    )
    await Promise.allSettled(runners)
    if (missingTail && parts.slice(missingTail.index + 1).some((part) => part !== undefined)) fail(missingTail.error)
  } catch (error) {
    fail(error)
  } finally {
    combinedSignal.removeEventListener('abort', wakeCapacity)
  }

  const timing = summarizeReplayPartsTiming({
    startedAtMs,
    totalMs: performance.now() - started,
    outcome: !failed
      ? 'success'
      : signal?.aborted || (firstError instanceof Error && firstError.name === 'AbortError')
        ? 'aborted'
        : 'error',
    requestedParts: partUrls.length,
    concurrency,
    peakActive,
    maxTotalBytes,
    peakBudgetBytes,
    bytes: loadedBytes,
    processBudgetWaitMs,
    processBudgetLimitBytes: processBudget?.limitBytes ?? 0,
    processBudgetPeakBytes,
    parts: partTimings.filter((value): value is IndexedReplayPartTiming => value !== undefined),
  })
  emitReplayPartsTiming(options.onTiming, timing)
  if (failed) {
    releaseProcessReservation()
    throw new ReplayPartsFetchError(firstError, timing)
  }
  return { parts: missingTail ? parts.slice(0, missingTail.index) : parts, release: releaseProcessReservation }
}

function summarizeReplayPartsTiming(input: {
  startedAtMs: number
  totalMs: number
  outcome: ReplayPartsTiming['outcome']
  requestedParts: number
  concurrency: number
  peakActive: number
  maxTotalBytes: number
  peakBudgetBytes: number
  bytes: number
  processBudgetWaitMs: number
  processBudgetLimitBytes: number
  processBudgetPeakBytes: number
  parts: IndexedReplayPartTiming[]
}): ReplayPartsTiming {
  const attempts = input.parts.flatMap((part) => part.attempts)
  const networkParts = input.parts.filter((part) => part.attempts.length > 0).length
  return {
    startedAtMs: input.startedAtMs,
    completedAtMs: Date.now(),
    totalMs: input.totalMs,
    outcome: input.outcome,
    requestedParts: input.requestedParts,
    completedParts: input.parts.filter((part) => part.outcome === 'success').length,
    concurrency: input.concurrency,
    peakActive: input.peakActive,
    maxTotalBytes: input.maxTotalBytes,
    peakBudgetBytes: input.peakBudgetBytes,
    bytes: input.bytes,
    cacheHits: input.parts.filter((part) => part.cacheHit).length,
    networkParts,
    networkAttempts: attempts.length,
    retries: attempts.filter((attempt) => attempt.retryDelayMs > 0).length,
    httpErrors: attempts.filter((attempt) => (attempt.status ?? 0) >= 400).length,
    slotWaitMs: attempts.reduce((sum, attempt) => sum + attempt.slotWaitMs, 0),
    ttfbMs: attempts.reduce((sum, attempt) => sum + (attempt.ttfbMs ?? 0), 0),
    downloadMs: attempts.reduce((sum, attempt) => sum + (attempt.downloadMs ?? 0), 0),
    retryDelayMs: attempts.reduce((sum, attempt) => sum + attempt.retryDelayMs, 0),
    processBudgetWaitMs: input.processBudgetWaitMs,
    processBudgetLimitBytes: input.processBudgetLimitBytes,
    processBudgetPeakBytes: input.processBudgetPeakBytes,
    parts: input.parts.sort((a, b) => a.index - b.index),
  }
}

function emitReplayPartsTiming(
  callback: ReplayPartsFetchOptions['onTiming'],
  timing: ReplayPartsTiming,
): void {
  if (!callback) return
  try {
    callback({
      ...timing,
      parts: timing.parts.map((part) => ({
        ...part,
        attempts: part.attempts.map((attempt) => ({ ...attempt })),
      })),
    })
  } catch {
    // Метрики не должны менять результат загрузки.
  }
}

function abortError(): Error {
  const error = new Error('Разбор replay отменён при остановке')
  error.name = 'AbortError'
  return error
}
