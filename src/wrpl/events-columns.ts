import { MAX_EVENTS_BLOB_BYTES } from './decompression-limits.js'
import { TRAJECTORY_COORDINATE_SCALE, type SpaceTime } from './trajectory.js'

const COLUMNAR_VALUE_LIMIT = 2 ** 40
// Bound restored point arrays by the previous minimum JSON bytes per point.
const MAX_COLUMNAR_POINTS = Math.floor(MAX_EVENTS_BLOB_BYTES / 26)
const JSON_LENGTH_BYTES = 4
// Predictions and residuals are below 2^45 in magnitude with the interval
// ratio guard, so their ZigZag values fit in seven 7-bit groups.
const MAX_VARINT_BYTES = 7
const MAX_PREDICTION_INTERVAL_MS = 2_000

type Columns<T> = [time: T, x: T, y: T, z: T]

function corrupted(reason: string): Error {
  return new Error(`Invalid columnar events_blob: ${reason}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function unitsOf(document: unknown): unknown[] {
  if (!isRecord(document) || !Array.isArray(document['units'])) throw corrupted('missing units array')
  return document['units']
}

function inColumnarRange(value: number): boolean {
  return value > -COLUMNAR_VALUE_LIMIT && value < COLUMNAR_VALUE_LIMIT
}

function isColumnarValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && inColumnarRange(value)
}

function scaleCoordinate(metres: number): number {
  return Math.round(metres * TRAJECTORY_COORDINATE_SCALE)
}

function isColumnarCoordinate(value: unknown): boolean {
  if (typeof value !== 'number') return false
  const scaled = scaleCoordinate(value)
  return inColumnarRange(scaled) && scaled / TRAJECTORY_COORDINATE_SCALE === value
}

function isTrajectory(path: unknown): path is SpaceTime[] {
  if (!Array.isArray(path) || path.length === 0) return false
  for (const point of path) {
    if (!isRecord(point)) return false
    const keys = Object.keys(point)
    if (keys.length !== 4 || keys[0] !== 't' || keys[1] !== 'x' || keys[2] !== 'y' || keys[3] !== 'z') return false
    if (!isColumnarValue(point['t']) || !isColumnarCoordinate(point['x'])) return false
    if (!isColumnarCoordinate(point['y']) || !isColumnarCoordinate(point['z'])) return false
  }
  return true
}

class ColumnWriter {
  private buffer: Buffer
  private readonly capacity: number
  length = 0

  constructor(points: number) {
    this.capacity = points * MAX_VARINT_BYTES
    this.buffer = Buffer.allocUnsafe(Math.min(this.capacity, points * 2 + MAX_VARINT_BYTES - 1))
  }

  write(value: number): void {
    if (this.length + MAX_VARINT_BYTES > this.buffer.length) this.grow()
    let unsigned = value < 0 ? -2 * value - 1 : 2 * value
    while (unsigned >= 128) {
      this.buffer[this.length++] = 128 + unsigned % 128
      unsigned = Math.floor(unsigned / 128)
    }
    this.buffer[this.length++] = unsigned
  }

  private grow(): void {
    const buffer = Buffer.allocUnsafe(Math.min(this.capacity, this.buffer.length * 2))
    this.buffer.copy(buffer, 0, 0, this.length)
    this.buffer = buffer
  }

  bytes(): Buffer {
    return this.buffer.subarray(0, this.length)
  }
}

class ColumnReader {
  constructor(private readonly buffer: Buffer) {}
  private offset = 0

  read(): number {
    const first = this.buffer[this.offset++]
    if (first !== undefined && first < 128) return (first >> 1) ^ -(first & 1)
    return this.readMultibyte(first)
  }

  private readMultibyte(first: number | undefined): number {
    const second = this.buffer[this.offset++]
    if (first === undefined || second === undefined) throw corrupted('truncated trajectory residual')
    let value = (first & 127) | ((second & 127) << 7)
    if (second < 128) return (value >> 1) ^ -(value & 1)
    for (let index = 2, factor = 128 ** 2; index < MAX_VARINT_BYTES; index++, factor *= 128) {
      const byte = this.buffer[this.offset++]
      if (byte === undefined) throw corrupted('truncated trajectory residual')
      value += (byte & 127) * factor
      if (byte < 128) return value % 2 === 0 ? value / 2 : -(value + 1) / 2
    }
    throw corrupted('trajectory residual is too long')
  }

  assertConsumed(): void {
    if (this.offset !== this.buffer.length) throw corrupted('unused trajectory column bytes')
  }
}

function comparableIntervals(interval: number, previous: number): boolean {
  return interval > 0 && previous > 0 && interval <= MAX_PREDICTION_INTERVAL_MS
    && previous <= MAX_PREDICTION_INTERVAL_MS && interval <= 2 * previous && previous <= 2 * interval
}

/** Predict the next integer position using the last two displacements and their durations. */
class PositionPredictor {
  time = 0
  interval = 0
  predictedX = 0
  predictedY = 0
  predictedZ = 0
  private earlierInterval = 0
  private x = 0
  private y = 0
  private z = 0
  private dx = 0
  private dy = 0
  private dz = 0
  private earlierDx = 0
  private earlierDy = 0
  private earlierDz = 0

  predict(index: number, interval: number): void {
    let recent = 0
    let earlier = 0
    if (index >= 2 && comparableIntervals(interval, this.interval)) {
      recent = interval / this.interval
      if (index >= 3 && comparableIntervals(this.interval, this.earlierInterval)) {
        const ratio = (interval + this.interval) / (this.interval + this.earlierInterval)
        recent = (1 + ratio) * interval / this.interval
        earlier = ratio * interval / this.earlierInterval
      }
    }
    this.predictedX = this.x + Math.round(this.dx * recent - this.earlierDx * earlier)
    this.predictedY = this.y + Math.round(this.dy * recent - this.earlierDy * earlier)
    this.predictedZ = this.z + Math.round(this.dz * recent - this.earlierDz * earlier)
  }

  advance(interval: number, x: number, y: number, z: number): void {
    this.time += interval
    this.earlierInterval = this.interval
    this.interval = interval
    this.earlierDx = this.dx
    this.earlierDy = this.dy
    this.earlierDz = this.dz
    this.dx = x - this.x
    this.dy = y - this.y
    this.dz = z - this.z
    this.x = x
    this.y = y
    this.z = z
  }
}

function writeTrack(path: SpaceTime[], [time, x, y, z]: Columns<ColumnWriter>): void {
  const state = new PositionPredictor()
  for (let index = 0; index < path.length; index++) {
    const point = path[index]!
    const interval = point.t - state.time
    const scaledX = scaleCoordinate(point.x)
    const scaledY = scaleCoordinate(point.y)
    const scaledZ = scaleCoordinate(point.z)
    time.write(index < 2 ? interval : interval - state.interval)
    state.predict(index, interval)
    x.write(scaledX - state.predictedX)
    y.write(scaledY - state.predictedY)
    z.write(scaledZ - state.predictedZ)
    state.advance(interval, scaledX, scaledY, scaledZ)
  }
}

/** The v3 body is a u32le JSON length, UTF-8 JSON, then the time, X, Y and Z columns. */
export function encodeBinaryColumns(document: unknown): Buffer | null {
  if (!isRecord(document) || !Array.isArray(document['units'])) return null
  const tracks: { unit: Record<string, unknown>; path: SpaceTime[] }[] = []
  let points = 0
  for (const unit of document['units'] as unknown[]) {
    if (!isRecord(unit)) continue
    const path = unit['path']
    // In v3 an object in this slot describes a packed track.
    if (isRecord(path)) return null
    if (!isTrajectory(path)) continue
    points += path.length
    if (points > MAX_COLUMNAR_POINTS) return null
    tracks.push({ unit, path })
  }
  if (tracks.length === 0) return null

  const columns: Columns<ColumnWriter> = [
    new ColumnWriter(points), new ColumnWriter(points), new ColumnWriter(points), new ColumnWriter(points),
  ]
  for (const { unit, path } of tracks) {
    const offsets = columns.map((column) => column.length)
    writeTrack(path, columns)
    unit['path'] = { n: path.length, b: columns.map((column, index) => column.length - offsets[index]!) }
  }
  const metadata = Buffer.from(JSON.stringify(document), 'utf8')
  const bytes = columns.reduce((sum, column) => sum + column.length, JSON_LENGTH_BYTES + metadata.length)
  if (bytes > MAX_EVENTS_BLOB_BYTES) return null
  const length = Buffer.allocUnsafe(JSON_LENGTH_BYTES)
  length.writeUInt32LE(metadata.length)
  return Buffer.concat([length, metadata, ...columns.map((column) => column.bytes())], bytes)
}

export function splitBinaryColumns(body: Buffer): { metadata: Buffer; columns: Buffer } {
  if (body.length < JSON_LENGTH_BYTES) throw corrupted('missing metadata length')
  const metadataEnd = JSON_LENGTH_BYTES + body.readUInt32LE()
  if (metadataEnd > body.length) throw corrupted('truncated metadata')
  return { metadata: body.subarray(JSON_LENGTH_BYTES, metadataEnd), columns: body.subarray(metadataEnd) }
}

function readTrack(points: number, time: ColumnReader, x: ColumnReader, y: ColumnReader, z: ColumnReader): SpaceTime[] {
  const path = new Array<SpaceTime>(points)
  const state = new PositionPredictor()
  const scale = TRAJECTORY_COORDINATE_SCALE
  for (let index = 0; index < points; index++) {
    const interval = time.read() + (index < 2 ? 0 : state.interval)
    const t = state.time + interval
    state.predict(index, interval)
    const scaledX = state.predictedX + x.read()
    const scaledY = state.predictedY + y.read()
    const scaledZ = state.predictedZ + z.read()
    if (!inColumnarRange(t) || !inColumnarRange(scaledX) || !inColumnarRange(scaledY) || !inColumnarRange(scaledZ)) {
      throw corrupted('point value is out of range')
    }
    path[index] = { t, x: scaledX / scale, y: scaledY / scale, z: scaledZ / scale }
    state.advance(interval, scaledX, scaledY, scaledZ)
  }
  return path
}

export function restoreBinaryColumns(document: unknown, columns: Buffer): unknown {
  const tracks: { unit: Record<string, unknown>; points: number; lengths: number[] }[] = []
  const totals = [0, 0, 0, 0]
  let points = 0
  let bytes = 0
  for (const unit of unitsOf(document)) {
    if (!isRecord(unit) || !isRecord(unit['path'])) continue
    const { n, b } = unit['path']
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > MAX_COLUMNAR_POINTS - points) {
      throw corrupted('invalid trajectory point count')
    }
    points += n
    if (!Array.isArray(b) || b.length !== totals.length) throw corrupted('missing trajectory column lengths')
    const lengths = (b as unknown[]).map((length, index) => {
      if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < n || length > n * MAX_VARINT_BYTES) {
        throw corrupted('invalid trajectory column length')
      }
      totals[index] = totals[index]! + length
      bytes += length
      return length
    })
    if (bytes > columns.length) throw corrupted('truncated trajectory columns')
    tracks.push({ unit, points: n, lengths })
  }
  if (bytes !== columns.length) throw corrupted('unused trajectory bytes')

  // Validate all lengths before allocating point arrays or taking column slices.
  let offset = 0
  const offsets = totals.map((length) => {
    const start = offset
    offset += length
    return start
  })
  for (const track of tracks) {
    const readers = track.lengths.map((length, index) => {
      const from = offsets[index]!
      const to = from + length
      offsets[index] = to
      return new ColumnReader(columns.subarray(from, to))
    })
    const path = readTrack(track.points, readers[0]!, readers[1]!, readers[2]!, readers[3]!)
    for (const reader of readers) reader.assertConsumed()
    track.unit['path'] = path
  }
  return document
}

function columnDelta(column: readonly unknown[], index: number): number {
  const value = column[index]
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw corrupted('column delta is not an integer')
  return value
}

/** Restore the arrays of JSON deltas written by v1 and v2. */
export function restoreJsonColumns(document: unknown, coordinateScale: number): unknown {
  let points = 0
  for (const unit of unitsOf(document)) {
    if (!isRecord(unit) || !isRecord(unit['path'])) continue
    const { t, x, y, z } = unit['path']
    if (!Array.isArray(t) || !Array.isArray(x) || !Array.isArray(y) || !Array.isArray(z)) {
      throw corrupted('trajectory columns must be arrays')
    }
    const length = t.length
    if (length === 0 || x.length !== length || y.length !== length || z.length !== length) {
      throw corrupted('trajectory columns have invalid lengths')
    }
    points += length
    if (points > MAX_COLUMNAR_POINTS) throw corrupted(`more than ${MAX_COLUMNAR_POINTS} points`)
    const path = new Array<SpaceTime>(length)
    let tv = 0
    let xv = 0
    let yv = 0
    let zv = 0
    for (let index = 0; index < length; index++) {
      tv += columnDelta(t, index)
      xv += columnDelta(x, index)
      yv += columnDelta(y, index)
      zv += columnDelta(z, index)
      if (!isColumnarValue(tv) || !isColumnarValue(xv) || !isColumnarValue(yv) || !isColumnarValue(zv)) {
        throw corrupted('point value is out of range')
      }
      path[index] = { t: tv, x: xv / coordinateScale, y: yv / coordinateScale, z: zv / coordinateScale }
    }
    unit['path'] = path
  }
  return document
}
