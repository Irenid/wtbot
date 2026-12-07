import { BLK_ORDER, type BlkMap, type BlkValue } from './blk.js'

const MAGIC = 0x46424200 // \0BBF
const HEADER_BYTES = 12
const MAX_DEPTH = 256

export function isBbf3(bytes: Buffer): boolean {
  return bytes.length >= 8 && bytes.readUInt32LE(0) === MAGIC && bytes.readUInt16LE(4) === 3
}

class BbfReader {
  private offset = 0

  constructor(private readonly bytes: Buffer) {}

  get remaining(): number {
    return this.bytes.length - this.offset
  }

  take(size: number): Buffer {
    if (size > this.remaining) throw new Error('Truncated BBF3')
    const start = this.offset
    this.offset += size
    return this.bytes.subarray(start, this.offset)
  }

  uint(width: number): number {
    return this.take(width).readUIntLE(0, width)
  }

  count(sizeCode: number): number {
    return sizeCode === 0 ? 0 : this.uint(1 << (sizeCode - 1))
  }

  align(): void {
    this.take((4 - this.offset % 4) % 4)
  }

  string(): Buffer {
    const first = this.uint(1)
    if (first < 0x80) return this.take(first)
    const tailBytes = first < 0xc0 ? 1 : 2
    const length = ((first & 0x3f) << (8 * tailBytes)) + this.take(tailBytes).readUIntBE(0, tailBytes)
    return this.take(length)
  }
}

function nameMap(reader: BbfReader): Map<number, string> {
  const header = reader.uint(2)
  const buckets = header & 0x3fff
  const sizeCode = header >>> 14
  const count = reader.count(sizeCode)
  if (count > reader.remaining || (sizeCode !== 0 && (buckets === 0 || (buckets & (buckets - 1)) !== 0))) {
    throw new Error('Invalid BBF3 name table')
  }

  const names = new Map<number, string>()
  const bucketSizes = new Uint32Array(buckets)
  for (let i = 0; i < count; i++) {
    const bytes = reader.string()
    let hash = 5381
    for (const byte of bytes) hash = (hash * 33 + byte) >>> 0
    const bucket = hash % buckets
    const size = bucketSizes[bucket]!
    const id = size * buckets + bucket
    if (id > 0xffffff) throw new Error('BBF3 name ID is out of range')
    names.set(id, bytes.toString('utf8'))
    bucketSizes[bucket] = size + 1
  }
  reader.align()
  return names
}

function stringTable(reader: BbfReader): string[] {
  const header = reader.uint(4)
  const size = header & 0x3fffffff
  const count = reader.count(header >>> 30)
  if (count > size) throw new Error('Invalid BBF3 string count')
  const page = new BbfReader(reader.take(size))
  reader.align()
  const strings = Array.from({ length: count }, () => page.string().toString('utf8'))
  if (page.remaining !== 0) throw new Error('Invalid BBF3 string table length')
  return strings
}

function paramValue(reader: BbfReader, header: number, strings: readonly string[]): BlkValue {
  const float = (): number => reader.take(4).readFloatLE()
  const int = (): number => reader.take(4).readInt32LE()
  const type = (header >>> 24) & 0x7f
  switch (type) {
    case 1: {
      const value = strings[reader.uint(4)]
      if (value === undefined) throw new Error('BBF3 string index is out of range')
      return value
    }
    case 2: return int()
    case 3: return float()
    case 4: return [float(), float()]
    case 5: return [float(), float(), float()]
    case 6: return [float(), float(), float(), float()]
    case 7: return [int(), int()]
    case 8: return [int(), int(), int()]
    case 9: return (header >>> 31) === 1
    case 10: return Array.from(reader.take(4)).reverse() // Red occupies the highest byte.
    case 11: return Array.from({ length: 4 }, () => [float(), float(), float()])
    case 12: {
      const value = reader.take(8).readBigInt64LE()
      const numeric = Number(value)
      return Number.isSafeInteger(numeric) ? numeric : value.toString()
    }
    case 13: return [int(), int(), int(), int()]
    default: throw new Error(`Unknown BBF3 parameter type ${type}`)
  }
}

/** BBF3 uses a hash-bucketed name table followed by inline typed values and child blocks. */
export function parseBbf3(bytes: Buffer): BlkMap {
  if (!isBbf3(bytes) || bytes.length < HEADER_BYTES || bytes.readUInt32LE(8) !== bytes.length - HEADER_BYTES) {
    throw new Error('Invalid BBF3 header')
  }
  const reader = new BbfReader(bytes.subarray(HEADER_BYTES))
  const names = nameMap(reader)
  const strings = stringTable(reader)

  function block(depth: number): BlkMap {
    if (depth > MAX_DEPTH) throw new Error('BBF3 blocks are nested too deeply')
    const count = reader.uint(2)
    const children = reader.uint(2)
    const params = reader.take(4 * count)
    const data: BlkMap = {}
    const repeated = new Set<string>()
    const order: string[] = []

    function add(name: string, value: BlkValue): void {
      if (!Object.hasOwn(data, name)) {
        Object.defineProperty(data, name, { value, enumerable: true, writable: true })
      } else if (repeated.has(name)) {
        (data[name] as BlkValue[]).push(value)
      } else {
        data[name] = [data[name]!, value]
        repeated.add(name)
      }
      order.push(name)
    }

    for (let index = 0; index < count; index++) {
      const header = params.readUInt32LE(4 * index)
      const name = names.get(header & 0xffffff)
      if (!name) throw new Error('Invalid BBF3 parameter name')
      add(name, paramValue(reader, header, strings))
    }
    if (children > reader.remaining / 8) throw new Error('Truncated BBF3 child blocks')
    for (let index = 0; index < children; index++) {
      const name = names.get(reader.uint(4))
      if (name === undefined) throw new Error('Invalid BBF3 child block name')
      add(name, block(depth + 1))
    }
    Object.defineProperty(data, BLK_ORDER, { value: order })
    return data
  }

  const result = block(0)
  if (reader.remaining !== 0) throw new Error('Unexpected bytes after the BBF3 root block')
  return result
}
