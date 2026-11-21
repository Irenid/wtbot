/*
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Портировано из wrpl-inspector (Copyright (C) 2025 flexcoral),
 * https://github.com/maxsupermanhd/wrpl-inspector, ветка v3.
 * Изменено участниками wtbot в 2026 году: порт на TypeScript и адаптация к
 * архитектуре wtbot. Распространяется на условиях GNU AGPL-3.0-or-later; полный
 * текст лицензии — в файле LICENSE в корне репозитория. Без каких-либо гарантий.
 */
import { BitReader } from './bit-reader.js'

/**
 * Пакетный поток реплея .wrpl — порт wrpl-inspector/wrpl/packet и
 * wrpl/idfieldserializer (AGPL-3.0).
 *
 * Поток (после распаковки zlib, см. replay-events.ts) — цепочка пакетов:
 * varint-размер, байт типа (бит 0x10 — «время не менялось»), u32 время в мс
 * (если бит не выставлен), полезная нагрузка. Типы: 2 — обновления
 * лётных моделей, 3 — чат, 4 — MPI-сообщения (слоты игроков, убийства,
 * повреждения, позиции наземки), 5 — конец сегмента, 6 — ECS.
 */

export interface RawPacket {
  seq: number
  time: number
  type: number
  payload: Buffer
}

/** Префикс переменной длины (1–5 байт) перед каждым пакетом */
function readVariableLengthSize(buf: Buffer, pos: number): { size: number; next: number } | null {
  if (pos >= buf.length) return null
  const first = buf[pos]!
  if (first & 0x80) {
    if ((first & 0x40) === 0) return { size: first & 0x7f, next: pos + 1 }
    throw new Error(`неверный первый байт префикса размера: 0x${first.toString(16)}`)
  }
  if (first & 0x40) {
    if (pos + 2 > buf.length) throw new Error('Truncated replay packet size')
    return { size: ((first << 8) | buf[pos + 1]!) ^ 0x4000, next: pos + 2 }
  }
  if (first & 0x20) {
    if (pos + 3 > buf.length) throw new Error('Truncated replay packet size')
    return { size: ((first << 16) | (buf[pos + 1]! << 8) | buf[pos + 2]!) ^ 0x200000, next: pos + 3 }
  }
  if (first & 0x10) {
    if (pos + 4 > buf.length) throw new Error('Truncated replay packet size')
    return {
      size: ((first << 24) | (buf[pos + 1]! << 16) | (buf[pos + 2]! << 8) | buf[pos + 3]!) ^ 0x10000000,
      next: pos + 4,
    }
  }
  if (pos + 5 > buf.length) throw new Error('Truncated replay packet size')
  return { size: buf.readUInt32LE(pos + 1), next: pos + 5 }
}

/** Итератор пакетов распакованного потока; seq продолжается с startSeq */
export function* iteratePackets(stream: Buffer, startSeq = 0): Generator<RawPacket> {
  let pos = 0
  let time = 0
  let seq = startSeq
  for (;;) {
    const vls = readVariableLengthSize(stream, pos)
    if (vls === null) return
    pos = vls.next
    if (vls.size === 0) continue

    if (vls.size < 2 || vls.size > stream.length - pos) throw new Error('Invalid replay packet size')
    const h0 = stream[pos]!
    let type: number
    let payloadSize: number
    if (h0 & 0b0001_0000) {
      type = h0 ^ 0b0001_0000
      payloadSize = vls.size - 2
      pos += 2
    } else {
      type = h0
      if (vls.size < 6) throw new Error('Truncated replay packet timestamp')
      time = stream.readUInt32LE(pos + 2)
      payloadSize = vls.size - 6
      pos += 6
    }
    const payload = stream.subarray(pos, pos + payloadSize)
    pos += payloadSize
    yield { seq: seq++, time, type, payload }
  }
}

/** Сущность ECS: упакованный id → индекс (см. packet.ReadEID в Go) */
export function readEID(r: BitReader): number {
  const first16 = r.readU16()
  if (first16 & 1) {
    return (first16 >>> 2) | (((first16 & 2) >>> 1) << 22)
  }
  if (first16 & 2) {
    const gen = r.readByte()
    return (first16 >>> 2) | (gen << 22)
  }
  const second16 = r.readU16()
  const ret = second16 * 0x10000 + first16
  return ((ret & 0x00ffffff) >>> 2) | ((ret >>> 24) & 0xff) * 2 ** 22
}

/** Maps a generation-bearing MPI object address to the ECS entity ID. */
export function entityIdFromExtendedMpiId(id: number): number | undefined {
  // The low eight bits carry the ECS generation. Bits 8 and 9 are reserved.
  if (!Number.isInteger(id) || id < 0 || id > 0xffff_ffff || (id & 0x300) !== 0) return undefined
  return (id >>> 10) | ((id & 0xff) << 22)
}

/** Размер поля в битах: 3-битный код или varint (idfieldserializer.ReadSize) */
function readFieldSize(r: BitReader): number {
  const hdr = r.readUnsignedBits(3)
  switch (hdr) {
    case 1: return 1
    case 2: return 8
    case 3: return 16
    case 4: return 32
    case 5: return 64
    case 6: return 96
    case 7: return 128
  }
  return r.readCompressed()
}

/** Возврат из колбэка: поле незнакомо, пропустить по известному размеру */
export const SKIP_FIELD = Symbol('skip')

/**
 * IdFieldSerializer32: до 32 полей, битовая маска присутствия.
 * Колбэк читает поле из r; вернул SKIP_FIELD — поле пропускается.
 */
export function deserializeIdFields32(
  r: BitReader,
  fieldReader: (fieldNum: number, fieldSizeBits: number) => typeof SKIP_FIELD | void,
): void {
  const start = r.bitOffset
  if (start & 7) throw new Error('IdFieldSerializer32 не выровнен по байту')
  const offset = r.readU16()
  let fields = r.readCompressed()
  if (!Number.isSafeInteger(fields) || fields > 0xffff_ffff) {
    throw new Error(`IdFieldSerializer32: маска вне uint32 (${fields})`)
  }
  const startBody = r.bitOffset

  // Кол-во установленных бит = число полей; их размеры лежат по offset
  let count = 0
  for (let f = fields; f > 0; f >>>= 1) count += f & 1
  r.setBitOffset(offset * 8 + start)
  const sizes: number[] = []
  for (let i = 0; i < count; i++) sizes.push(readFieldSize(r))
  r.setBitOffset(startBody)

  let ordinal = 0
  while (fields > 0) {
    let fieldNum = 0
    while (fieldNum < 32 && ((fields >>> fieldNum) & 1) === 0) fieldNum++
    if (fieldNum >= 32) throw new Error('IdFieldSerializer32: бит поля вне диапазона')
    fields = (fields & ~(1 << fieldNum)) >>> 0
    const fieldSize = sizes[ordinal]
    if (fieldSize === undefined) throw new Error('IdFieldSerializer32: отсутствует размер поля')
    const fieldEnd = r.bitOffset + fieldSize
    if (fieldEnd > start + offset * 8) throw new Error('Replay field extends past the field table')
    fieldReader(fieldNum, fieldSize)
    if (r.bitOffset > fieldEnd) throw new Error(`Replay field ${fieldNum} exceeds its declared width`)
    r.setBitOffset(fieldEnd)
    ordinal++
  }
}

/** IdFieldSerializer255 keeps indices and widths in separate trailing tables. */
export function deserializeIdFields255(
  r: BitReader,
  fieldReader: (fieldIndex: number, fieldSizeBits: number) => typeof SKIP_FIELD | void,
): void {
  const start = r.bitOffset
  if (start & 7) throw new Error('IdFieldSerializer255 is not byte-aligned')
  const offset = r.readU16()
  const count = r.readU16()

  const fieldsCount = count & 0x0fff
  if (fieldsCount >= 255) throw new Error(`IdFieldSerializer255: fieldsCount ${fieldsCount}`)
  if (fieldsCount === 0) return
  const bitsPerId = count >>> 12
  const startBody = r.bitOffset

  r.setBitOffset(offset * 8 + start)
  const sizes: number[] = []
  for (let i = 0; i < fieldsCount; i++) sizes.push(readFieldSize(r))

  const alignedToByte = (n: number): number => n + 8 - (((n - 1) & 7) + 1)
  const bitsForIndices = alignedToByte(bitsPerId * fieldsCount)
  const indicesAt = startBody - 32 + offset * 8 - bitsForIndices
  if (indicesAt < startBody) throw new Error('IdFieldSerializer255 index table overlaps field data')
  r.setBitOffset(indicesAt)
  const indexes: number[] = []
  for (let i = 0; i < fieldsCount; i++) {
    indexes.push(r.readUnsignedBits(bitsPerId))
  }

  r.setBitOffset(startBody)
  for (let i = 0; i < fieldsCount; i++) {
    const field = indexes[i]!
    const width = sizes[i]!
    const fieldEnd = r.bitOffset + width
    if (fieldEnd > indicesAt) throw new Error(`Replay field ${field} overlaps the index table`)
    fieldReader(field, width)
    if (r.bitOffset > fieldEnd) throw new Error(`Replay field ${field} exceeds its declared width`)
    r.setBitOffset(fieldEnd)
  }
}
