import { constants, gunzipSync, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { MAX_EVENTS_BLOB_BYTES } from './decompression-limits.js'
import { encodeBinaryColumns, restoreBinaryColumns, restoreJsonColumns, splitBinaryColumns } from './events-columns.js'
import { TRAJECTORY_COORDINATE_SCALE } from './trajectory.js'

/**
 * battle_events.events_blob: 'WTEV', a version byte and a zstd frame.
 * V3 uses binary trajectory columns and JSON metadata. V1 and v2 use JSON
 * columns. All readers return milliseconds and metres. Writes check the
 * exact JSON round trip, with zstd-JSON as fallback. Gzip-JSON is read-only.
 */
export const EVENTS_ZSTD_LEVEL = 13
const JSON_ZSTD_LEVEL = 19

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const
const COLUMNAR_MAGIC = Buffer.from('WTEV')
const BINARY_VERSION = 3
const COLUMNAR_HEADER = Buffer.from([...COLUMNAR_MAGIC, BINARY_VERSION])

export function isZstdEventsBlob(blob: Uint8Array): boolean {
  return blob.byteLength >= 4 && ZSTD_MAGIC.every((byte, index) => blob[index] === byte)
}

export function isGzipEventsBlob(blob: Uint8Array): boolean {
  return blob.byteLength >= 2 && blob[0] === 0x1f && blob[1] === 0x8b
}

export function isColumnarEventsBlob(blob: Uint8Array): boolean {
  return columnarVersion(blob) !== null
}

function columnarVersion(blob: Uint8Array): 1 | 2 | 3 | null {
  if (blob.byteLength <= COLUMNAR_HEADER.byteLength) return null
  if (!COLUMNAR_MAGIC.every((byte, index) => byte === blob[index])) return null
  const version = blob[COLUMNAR_MAGIC.length]
  return version === 1 || version === 2 || version === BINARY_VERSION ? version : null
}

function zstd(data: Buffer, level: number): Buffer {
  return zstdCompressSync(data, { params: { [constants.ZSTD_c_compressionLevel]: level } })
}

/** Compress plain events JSON on a worker thread. */
export function compressEventsJson(json: Buffer): Buffer {
  return zstd(json, JSON_ZSTD_LEVEL)
}

/** Encode on a worker thread, retaining the original JSON as a fallback. */
export function encodeEventsJson(json: string): Buffer {
  try {
    const body = encodeBinaryColumns(JSON.parse(json) as unknown)
    if (body !== null) {
      const packed = zstd(body, EVENTS_ZSTD_LEVEL)
      const blob = Buffer.concat([COLUMNAR_HEADER, packed])
      if (JSON.stringify(decodeEventsPayload(blob)) === json) return blob
    }
  } catch {
    // Preserve unusual inputs as plain JSON when columnar encoding fails.
  }
  return compressEventsJson(Buffer.from(json, 'utf8'))
}

export interface EventsDecodeProfile {
  inflateMs: number
  utf8Ms: number
  jsonParseMs: number
  /** Time to restore trajectories from columns. */
  restoreMs: number
}

export function decodeEventsPayload(blob: Uint8Array): unknown {
  return decodeEventsPayloadProfiled(blob).payload
}

export function decodeEventsPayloadProfiled(blob: Uint8Array): { payload: unknown; profile: EventsDecodeProfile } {
  const view = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
  let started = performance.now()
  const version = columnarVersion(view)
  const raw = inflateRaw(view, version !== null)
  const inflateMs = performance.now() - started

  started = performance.now()
  const binary = version === BINARY_VERSION ? splitBinaryColumns(raw) : null
  const text = (binary?.metadata ?? raw).toString('utf8')
  const utf8Ms = performance.now() - started

  started = performance.now()
  const parsed = JSON.parse(text) as unknown
  const jsonParseMs = performance.now() - started

  started = performance.now()
  let payload = parsed
  if (binary) payload = restoreBinaryColumns(parsed, binary.columns)
  else if (version !== null) payload = restoreJsonColumns(parsed, version === 1 ? 1 : TRAJECTORY_COORDINATE_SCALE)
  return { payload, profile: { inflateMs, utf8Ms, jsonParseMs, restoreMs: performance.now() - started } }
}

/** Restore the exact events JSON for corpus hashes and format conversion. */
export function inflateEventsBlob(blob: Uint8Array): Buffer {
  const view = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
  if (!isColumnarEventsBlob(view)) return inflateRaw(view, false)
  return Buffer.from(JSON.stringify(decodeEventsPayload(view)), 'utf8')
}

function inflateRaw(view: Buffer, columnar: boolean): Buffer {
  const limit = { maxOutputLength: MAX_EVENTS_BLOB_BYTES }
  if (columnar) return zstdDecompressSync(view.subarray(COLUMNAR_HEADER.byteLength), limit)
  if (isZstdEventsBlob(view)) return zstdDecompressSync(view, limit)
  if (isGzipEventsBlob(view)) return gunzipSync(view, limit)
  throw new Error('Unknown events_blob format: expected WTEV, zstd or gzip')
}
