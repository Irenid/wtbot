/*
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Содержит код, портированный из WrplReplayParser
 * (Copyright (c) 2025 LivingTheDagor, BSD-3-Clause) и Dagor Engine
 * (Copyright (c) 2023 Gaijin Entertainment, BSD-3-Clause). Изменено участниками
 * wtbot в 2026 году. Полные тексты лицензий и обязательные уведомления
 * BSD-3-Clause — в LICENSES/BSD-3-Clause-WrplReplayParser.txt и
 * LICENSES/BSD-3-Clause-DagorEngine.txt. Файл распространяется как часть wtbot
 * на условиях GNU AGPL-3.0-or-later; полный текст — в LICENSE. Без гарантий.
 */
import { BitReader, EofError } from './bit-reader.js'
import type { SpaceTime } from './replay-events.js'
import { readGroundAngle, readGroundTurrets, type GroundTurretAngles } from './replay-turrets.js'

/**
 * GMSync — позиции наземной техники из MPI-сообщения
 * GroundModelPositionsServerReplay (сигнатура 02 58 74 f0).
 *
 * Порт с C++: WrplReplayParser (LivingTheDagor, BSD-3-Clause) —
 * replay/mpi/PositionSync.cpp, плюс движковый daNet из Dagor Engine
 * (Gaijin, BSD-3-Clause): delta/deltaCompression.cpp, delta/rle.cpp,
 * delta/diff_impl.h. Устройство:
 *
 *  - пакет несёт обновления для диапазона юнитов [uidLower, uidUpper);
 *  - состояние каждого юнита сжато дельтой против одного из 32 предыдущих
 *    состояний ЭТОГО юнита (кольцо истории): XOR-diff, свёрнутый битовым
 *    RLE-кодеком rle0ki; первый пакет юнита приходит целиком (fullDiff);
 *  - внутри восстановленного состояния — ориентация, позиция (3×float32
 *    или упакованная в 2×uint32: x/z — 22 бита на ±36000 м, y — 20 бит
 *    на −100..7900 м), скорости, башни, сенсоры и прочее.
 *
 * Ошибка разбора одного юнита не мешает остальным: границы состояний
 * известны из дельта-слоя, разбор каждого состояния изолирован.
 */

const HISTORY_BITS = 5
const INDEX_BITS = 13
const INDEX_MASK = (1 << INDEX_BITS) - 1
const HISTORY_SIZE = 1 << HISTORY_BITS
const MAX_TURRET_SAMPLE_AGE_MS = 250

// ---------- битовый RLE-кодек rle0ki (delta/rle.cpp) ----------

const RLE0_PARITY_NO = 111
const RLE0_PARITY_YES = 222

/** Распаковка rle0ki; вход и выход — последовательности 2-битных юнитов */
export function rle0kiDecompress(src: Buffer, maxOut: number): Buffer {
  if (!Number.isSafeInteger(maxOut) || maxOut < 0) throw new RangeError('rle0ki: некорректный maxOut')
  if (src.length === 0) return Buffer.alloc(0)
  const parity = src[src.length - 1]!
  if (parity !== RLE0_PARITY_NO && parity !== RLE0_PARITY_YES) return Buffer.alloc(0)
  return rle0kiDecompressInto(src, Buffer.allocUnsafe(maxOut))
}

function rle0kiDecompressInto(src: Buffer, out: Buffer): Buffer {
  if (src.length === 0) return Buffer.alloc(0)
  const limit = src.length - 1
  const parity = src[limit]!
  if (parity !== RLE0_PARITY_NO && parity !== RLE0_PARITY_YES) return Buffer.alloc(0)

  let code = -1
  let offset = 0
  let outputByte = 0
  let d = 0
  let super_ = -1

  for (let i = 0; i < limit; i++) {
    const klim = i !== limit - 1 || parity === RLE0_PARITY_YES ? 2 : 1
    for (let k = 0; k < klim; k++) {
      let first = (src[i]! >> (k * 4)) & 3
      let second = (src[i]! >> (2 + k * 4)) & 3
      let num = 0

      if (code !== 4) code = first

      switch (code) {
        case 0: // zr0: 3–6 нулей
          num = second + 3
          first = second = 0
          break
        case 3: // zr1: 7–10 нулей
          num = second + 7
          first = second = 0
          break
        case 1: // ki6: три юнита как есть (первый — сейчас, ещё два следом)
          code = 4
          super_ = second
          num = 1
          first = second
          break
        case 2: // ki2: один юнит как есть
          num = 1
          first = second
          break
        case 4: // хвост ki6
          code = -1
          num = 2
          if (super_ === 0 && first === 0 && second === 0) num = 39
          break
      }

      if (d + Math.ceil((offset + num) / 4) > out.length) {
        throw new Error('rle0ki: выход за буфер')
      }
      let n = 0
      while (n < num && offset > 0) {
        outputByte |= (n & 1 ? second : first) << (offset * 2)
        offset++
        n++
        if (offset === 4) {
          out[d] = outputByte
          offset = 0
          outputByte = 0
          d++
        }
      }
      if (n + 4 <= num) {
        const pair = n & 1
          ? second | (first << 2) | (second << 4) | (first << 6)
          : first | (second << 2) | (first << 4) | (second << 6)
        while (n + 4 <= num) {
          out[d] = pair
          d++
          n += 4
        }
      }
      while (n < num) {
        outputByte |= (n & 1 ? second : first) << (offset * 2)
        offset++
        n++
      }
    }
  }
  if (offset > 0) out[d] = outputByte
  return out.subarray(0, offset > 0 ? d + 1 : d)
}

// ---------- XOR-патч (delta/diff_impl.h + history.cpp) ----------

/** result[i] = base[i]^delta[i], хвост — из более длинного; длина = длине дельты */
function applyPatch(base: Buffer, delta: Buffer): Buffer {
  const lower = Math.min(base.length, delta.length)
  const out = Buffer.allocUnsafe(delta.length)
  for (let i = 0; i < lower; i++) out[i] = base[i]! ^ delta[i]!
  if (delta.length > lower) delta.copy(out, lower, lower)
  return out
}

// ---------- дельта-декомпрессия (delta/deltaCompression.cpp) ----------

interface TurretState {
  time: number
  state: Buffer
  positionEnd: number
  fullPrecision: boolean
  count: number
}

export interface GroundTurretSample {
  /** Time of the ground sync sample in milliseconds. */
  time: number
  hull: { yawDeg: number; pitchDeg: number; rollDeg: number }
  mounts: (GroundTurretAngles & { weaponIndex: number })[]
  velocity?: [number, number, number]
}

export interface GroundWeaponState {
  loadedAmmoIndex: number
  selectedAmmoIndex: number
  lastShotSec: number
  /** Zero has no established meaning as a readiness timestamp. */
  readyRawSec: number
}

class DeltaHistory {
  baseHist: (Buffer | null)[] = new Array(HISTORY_SIZE).fill(null)
  curPacketNo = 0
  turretState: TurretState | undefined
  ammunition: { time: number; weapons: number[][] } | undefined

  isValidBase(packetNo: number): boolean {
    if (((this.curPacketNo - packetNo) & INDEX_MASK) >= HISTORY_SIZE) return false
    const b = this.baseHist[packetNo & (HISTORY_SIZE - 1)]
    return b !== null && b !== undefined && b.length > 0
  }
}

/** Sequence order within half a cycle, including equal packet numbers. */
function packetAtOrBefore(first: number, second: number): boolean {
  return ((second - first) & INDEX_MASK) < (1 << (INDEX_BITS - 1))
}

/** Reads one bounded delta block and returns its reconstructed state. */
function readDelta(r: BitReader, history: DeltaHistory, rleScratch: Buffer): Buffer | { error: unknown } | null {
  const fullDiff = r.readBit()
  const packetNoDelta = r.readUnsignedBits(HISTORY_BITS)
  const nextPacketNo = r.readUnsignedBits(INDEX_BITS)
  const compressedSize = r.readCompressed()
  r.alignToByteBoundary()
  const encoded = r.readBytes(compressedSize)

  const basePacketNo = (nextPacketNo - packetNoDelta) & INDEX_MASK
  if (!fullDiff && !history.isValidBase(basePacketNo)) return null

  let result: Buffer
  if (fullDiff) {
    result = Buffer.from(encoded)
  } else {
    let delta: Buffer
    try {
      delta = rle0kiDecompressInto(encoded, rleScratch)
    } catch (error) {
      // The outer reader is already past the encoded block. Keep reading its packet.
      return { error }
    }
    result = applyPatch(history.baseHist[basePacketNo & (HISTORY_SIZE - 1)]!, delta)
  }

  let inOrder = packetAtOrBefore(history.curPacketNo, nextPacketNo)
  if (!inOrder && packetAtOrBefore(nextPacketNo + HISTORY_SIZE - 1, history.curPacketNo)) {
    if (fullDiff) inOrder = true // a complete state can restart an out-of-window history
    else return null
  }
  if (inOrder) {
    // Clear only the slots skipped on the way to the new head.
    let cur = history.curPacketNo
    let iter = 0
    while (cur !== nextPacketNo && iter++ < HISTORY_SIZE) {
      cur = (cur + 1) & INDEX_MASK
      history.baseHist[cur & (HISTORY_SIZE - 1)] = null
    }
    history.curPacketNo = nextPacketNo
  }
  history.baseHist[nextPacketNo & (HISTORY_SIZE - 1)] = result
  return result
}

// ---------- разбор состояния машины (ParseVehicleInfo) ----------

function unpackPackedPos(tv1: number, tv2: number): { x: number; y: number; z: number } {
  const clamp1 = (v: number): number => Math.max(-1, Math.min(1, v))
  const x = clamp1((tv1 >>> 10) * 4.7683727e-7 - 1) * 36000
  const y = ((((tv1 & 0x3ff) << 10) | (tv2 >>> 22)) >>> 0) * 0.007629402 - 100
  const z = clamp1((tv2 & 0x3fffff) * 4.7683727e-7 - 1) * 36000
  return { x, y, z }
}

/** Read the stable position prefix of a length-delimited ground state. */
export function parseVehiclePosition(
  state: Buffer,
  val1: boolean,
): { x: number; y: number; z: number } | null {
  return readVehiclePosition(new BitReader(state), val1)
}

function readVehiclePosition(r: BitReader, val1: boolean): { x: number; y: number; z: number } | null {
  r.readByte() // state flags
  if (!r.readBit()) return null

  if (val1) {
    r.ignoreBytes(16) // quaternion
    if (r.readBit()) r.ignoreBytes(84) // optional orientation data
  } else {
    r.ignoreBytes(6) // three i16 Euler angles
  }
  r.readBit()
  if (!r.readBit()) return unpackPackedPos(r.readU32(), r.readU32())

  const bytes = r.readBytes(12)
  const x = bytes.readFloatLE(0)
  const y = bytes.readFloatLE(4)
  const z = bytes.readFloatLE(8)
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new Error('Invalid ground vehicle position')
  }
  return { x, y, z }
}

// ---------- сам GMSync ----------

export class GmSyncParser {
  /** uid юнита → траектория */
  paths = new Map<number, SpaceTime[]>()
  private histories = new Map<number, DeltaHistory>()
  private readonly rleScratch = Buffer.allocUnsafe(4096)
  errors = 0

  constructor(
    private readonly onTrackStarted?: (uid: number) => void,
    private readonly onAmmunitionChanged?: (uid: number, time: number, weaponIndex: number, ammoIndex: number, rounds: number) => boolean,
    private readonly onWeaponState?: (uid: number, time: number, weaponIndex: number, state: GroundWeaponState) => void,
    private readonly onPose?: (uid: number, time: number) => void,
  ) {}

  /** A new entity must start with its own delta history and positions. */
  retireUid(uid: number): SpaceTime[] | undefined {
    this.histories.delete(uid)
    const path = this.paths.get(uid)
    this.paths.delete(uid)
    return path
  }

  /** Decode a nearby ground state on demand, only for a confirmed impact. */
  turretsAt(uid: number, time: number, replayVersion: number, includeVelocity = false): GroundTurretSample | undefined {
    const sample = this.histories.get(uid)?.turretState
    // Drop stale orientations when the vehicle is no longer sending ground sync.
    if (!sample || time < sample.time || time - sample.time > MAX_TURRET_SAMPLE_AGE_MS) return undefined
    const reader = new BitReader(sample.state)
    reader.setBitOffset(sample.positionEnd)
    const angles = readGroundTurrets(reader, sample.fullPrecision, sample.count, replayVersion)
    const mounts: GroundTurretSample['mounts'] = []
    angles?.forEach((angle, weaponIndex) => {
      if (angle) mounts.push({ weaponIndex, ...angle })
    })
    if (mounts.length === 0) return undefined
    reader.setBitOffset(9) // Spawn byte and position-present bit precede the hull angles.
    const hull = {
      yawDeg: readGroundAngle(reader),
      pitchDeg: readGroundAngle(reader),
      rollDeg: readGroundAngle(reader),
    }
    if (!includeVelocity) return { time: sample.time, hull, mounts }
    reader.setBitOffset(sample.positionEnd)
    const velocity = (): number => ((reader.readU16() << 16) >> 16) * (100 / 32767)
    return { time: sample.time, hull, mounts, velocity: [velocity(), velocity(), velocity()] }
  }

  private historyOf(uid: number): DeltaHistory {
    let h = this.histories.get(uid)
    if (!h) {
      h = new DeltaHistory()
      this.histories.set(uid, h)
    }
    return h
  }

  private recordStateError(error: unknown): void {
    this.errors++
    if (!(error instanceof EofError) && this.errors < 3) {
      console.warn('[wrpl] gm-sync:', error instanceof Error ? error.message : String(error))
    }
  }

  /** GMSync packet 02 58 74 f0 or 02 58 73 f0. Time is in milliseconds. */
  parse(payload: Buffer, time: number): void {
    // The packet body has a varint length in bits.
    const outer = new BitReader(payload.subarray(4))
    const bodyBits = outer.readCompressed()
    outer.alignToByteBoundary()
    const start = outer.bitOffset >> 3
    const r = new BitReader(payload.subarray(4 + start, 4 + start + ((bodyBits + 7) >> 3)))

    const uidLower = r.readU16()
    const uidUpper = r.readU16()
    r.readU32() // server time, f32
    r.readU16() // sequence number
    if (uidUpper - uidLower > 4096) throw new Error(`Ground sync unit range exceeds limit: ${uidLower}..${uidUpper}`)

    for (let uid = uidLower; uid < uidUpper; uid++) {
      if (!r.readBit()) continue
      r.readBit() // bool2
      if (r.readBit()) r.ignoreBits(4)
      const val2 = r.readBit()
      const val3 = r.readBit()
      if (val2 && val3) continue

      r.readBit() // bool5
      const val1 = r.readBit()
      const turretCount = r.readByte()
      const isCompressed = r.readBit()
      if (!isCompressed) throw new Error('Uncompressed ground sync state in a server replay')

      const history = this.historyOf(uid)
      const state = readDelta(r, history, this.rleScratch)
      if (Buffer.isBuffer(state)) {
        try {
          const stateReader = new BitReader(state)
          const pos = readVehiclePosition(stateReader, val1)
          if (!history.turretState || time >= history.turretState.time) {
            history.turretState = pos && turretCount > 0
              ? { time, state, positionEnd: stateReader.bitOffset, fullPrecision: val1, count: turretCount }
              : undefined
          }
          if (pos) {
            let path = this.paths.get(uid)
            if (!path) {
              path = []
              this.paths.set(uid, path)
              this.onTrackStarted?.(uid)
            }
            path.push({ t: time, ...pos })
              this.onPose?.(uid, time)
          }
        } catch (err) {
          this.recordStateError(err)
        }
      } else if (state) {
        this.recordStateError(state.error)
      }

      if (r.readBit()) r.ignoreBytes(16) // 4×f32
      if (r.readBit() && turretCount > 0) {
        const observe = this.onAmmunitionChanged
        for (let i = 0; i < turretCount; i++) {
          if (!r.readBit()) continue
            const selection = r.readByte()
            const lastShotSec = r.readF32()
            const readyRawSec = r.readF32()
            if (Number.isFinite(lastShotSec) && Number.isFinite(readyRawSec)) {
              this.onWeaponState?.(uid, time, i, {
                loadedAmmoIndex: selection & 15, selectedAmmoIndex: selection >>> 4, lastShotSec, readyRawSec,
              })
            }
          const n = r.readByte()
          if (!observe || time < (history.ammunition?.time ?? 0)) {
            r.ignoreBytes(n * 2)
            continue
          }
          if (r.remainingBits < n * 16) throw new EofError()
          let counts = history.ammunition?.weapons[i]
          for (let j = 0; j < n; j++) {
            const rounds = r.readU16()
            if (counts?.[j] === rounds || !observe(uid, time, i, j, rounds)) continue
            if (!counts) {
              const ammunition = history.ammunition ??= { time, weapons: [] }
              counts = ammunition.weapons[i] = []
            }
            counts[j] = rounds
          }
          if (history.ammunition) history.ammunition.time = time
        }
      }
      if (r.readBit() && r.readBit()) {
        const skip = r.readU32() // seeker state length in bits
        r.ignoreBits(skip)
      }
      r.alignToByteBoundary()
    }
  }
}
