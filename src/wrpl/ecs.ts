/*
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Портировано из wrpl-inspector (Copyright (C) 2025 flexcoral),
 * https://github.com/maxsupermanhd/wrpl-inspector, ветка v3.
 * Изменено участниками wtbot в 2026 году: порт на TypeScript и адаптация к
 * архитектуре wtbot. Распространяется на условиях GNU AGPL-3.0-or-later; полный
 * текст лицензии — в файле LICENSE в корне репозитория. Без каких-либо гарантий.
 */
import { readFile, stat } from 'node:fs/promises'
import { writeFileAtomic } from '../atomic-file.js'
import { readResponseText } from '../http-response.js'
import { BitReader } from './bit-reader.js'
import { lz4DecompressBlock } from './lz4.js'
import { readEID } from './packet-stream.js'
import { readVehicleLoadout, type ReplayVehicleLoadout } from './replay-vehicle-loadout.js'

/**
 * ECS-пакеты реплея (тип 6): создание игровых сущностей — порт
 * wrpl-inspector/wrpl/packet/parser/ecs2 (AGPL-3.0).
 *
 * Каждая сущность создаётся из шаблона (имя + список компонентов).
 * В потоке компоненты идентифицируются хэшами имён/типов; соответствие
 * хэш → имя лежит в ecshashes.json из репозитория wrpl-inspector
 * (кэшируется в data/, скачивается при первом использовании).
 *
 * Нам из всего ECS нужны: uid → сущность (по нему события ссылаются на
 * технику), unit__playerId (номер слота игрока), unit__className (модель
 * техники) и позиции из transform (зоны захвата для хитмапы).
 */

const HASHES_FILE = './data/ecshashes.json'
const HASHES_URL = 'https://raw.githubusercontent.com/maxsupermanhd/wrpl-inspector/v3/data/ecshashes.json'

export interface EcsComponentValue {
  name: string
  value: unknown
}

export class EcsObject {
  components: EcsComponentValue[] = []

  add(name: string, value: unknown): void {
    this.components.push({ name, value })
  }

  get(name: string): unknown {
    return this.components.find((c) => c.name === name)?.value
  }
}

export interface EcsEntity {
  template: string
  data: EcsObject
  vehicleLoadout?: ReplayVehicleLoadout
}

export interface EcsLifecycleObserver {
  created(time: number, id: number, entity: EcsEntity): void
  destroyed(time: number, id: number): void
}

export class EntityManager {
  entities = new Map<number, EcsEntity>()
  uidLookup = new Map<number, EcsEntity>()
  private readonly identities = new WeakMap<EcsEntity, { eid: number; uid: number | undefined }>()

  constructor(private readonly onUidRetired?: (uid: number, entity: EcsEntity) => void) {}

  getId(entity: EcsEntity): number | undefined {
    return this.identities.get(entity)?.eid
  }

  getById(eid: number): EcsEntity | undefined {
    const current = this.entities.get(eid & 0x3fffff)
    return current && this.getId(current) === eid ? current : undefined
  }

  addEntity(eid: number, entity: EcsEntity): void {
    const index = eid & 0x3fffff
    const previous = this.entities.get(index)
    const old = previous ? this.identities.get(previous) : undefined
    const decodedUid = entity.data.get('uid')
    const uid = typeof decodedUid === 'number' ? decodedUid : (old?.eid === eid ? old.uid : undefined)
    // The same entity index may be recycled with a new generation and a different UID.
    if (old?.uid !== undefined && (old.eid !== eid || old.uid !== uid)) {
      const active = this.uidLookup.get(old.uid)
      if (active && this.getId(active) === old.eid) {
        this.onUidRetired?.(old.uid, active)
        this.uidLookup.delete(old.uid)
      }
    }
    this.entities.set(index, entity)
    this.identities.set(entity, { eid, uid })
    if (typeof decodedUid !== 'number') return
    const active = this.uidLookup.get(decodedUid)
    if (active && this.getId(active) !== eid) this.onUidRetired?.(decodedUid, active)
    this.uidLookup.set(decodedUid, entity)
  }
}

type ComponentParser = (r: BitReader, ctx: EcsParser) => unknown

interface HashedComponent {
  nameHash: number
  typeHash: number
}

interface Template {
  id: number
  name: string
  components: number[]
}

export interface ComponentHashMaps {
  /** хэш типа → имя типа ("int", "ecs::Object", ...) */
  componentNames: Map<number, string>
  /** хэш имени → { имя компонента, хэш типа, свой загрузчик } */
  dataComponents: Map<number, { name: string; comp: number; hasLoader: boolean }>
  componentParsers: Map<number, ComponentParser>
  dataComponentParsers: Map<number, ComponentParser>
}

/** Сырой JSON готовится в main thread; тяжёлый JSON.parse остаётся в CPU worker. */
const HASH_REFRESH_COOLDOWN_MS = 60_000
let cachedHashes: { stamp: string; json: string } | null = null
let hashesJsonPromise: Promise<string> | null = null
let refreshHashesAfter = 0
let hashDownloadFailure: { error: EcsDictionaryError; retryAt: number } | null = null

export function ensureEcsHashesJson(): Promise<string> {
  return hashesJsonPromise ?? trackHashesLoad(loadEcsHashesJson().catch((cause: unknown) => {
    if (cause instanceof EcsDictionaryError) throw cause
    throw new EcsDictionaryError('Cannot load the ECS hash dictionary', { cause })
  }))
}

/** Refresh once for concurrent parser reports and bound requests while a game update rolls out. */
export async function refreshEcsHashesJson(): Promise<string> {
  if (hashesJsonPromise) await hashesJsonPromise.catch(() => undefined)
  const now = Date.now()
  if (now < refreshHashesAfter) return ensureEcsHashesJson()
  refreshHashesAfter = now + HASH_REFRESH_COOLDOWN_MS
  return trackHashesLoad(downloadEcsHashesJson())
}

function trackHashesLoad(load: Promise<string>): Promise<string> {
  hashesJsonPromise = load.finally(() => {
    hashesJsonPromise = null
  })
  return hashesJsonPromise
}

/** Offline-проверка/benchmark: не обращается к сети при пустом cache. */
export async function readCachedEcsHashesJson(): Promise<string> {
  const json = await readFile(HASHES_FILE, 'utf8').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Для offline-проверки нужен ${HASHES_FILE}; один раз запусти обычный разбор с сетью`)
    }
    throw error
  })
  validateHashesEnvelope(json)
  return json
}

async function loadEcsHashesJson(): Promise<string> {
  const stamp = await hashesFileStamp()
  if (cachedHashes && cachedHashes.stamp === stamp) return cachedHashes.json
  if (stamp !== null) {
    const json = await readFile(HASHES_FILE, 'utf8')
    try {
      validateHashesEnvelope(json)
      cachedHashes = { stamp, json }
      return json
    } catch (error) {
      if (!(error instanceof EcsDictionaryError)) throw error
    }
  }
  return downloadEcsHashesJson()
}

async function hashesFileStamp(): Promise<string | null> {
  try {
    const { dev, ino, size, mtimeMs, ctimeMs } = await stat(HASHES_FILE)
    return `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return null
  }
}

async function downloadEcsHashesJson(): Promise<string> {
  if (hashDownloadFailure && Date.now() < hashDownloadFailure.retryAt) throw hashDownloadFailure.error
  try {
    const response = await fetch(HASHES_URL, { signal: AbortSignal.timeout(20_000) })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new Error(`HTTP ${response.status}`)
    }
    const json = await readResponseText(response, 8 * 1024 * 1024, 'ecshashes.json')
    validateHashesEnvelope(json)
    await writeFileAtomic(HASHES_FILE, json)
    hashDownloadFailure = null
    console.log('[wrpl] ECS hash dictionary saved to', HASHES_FILE)
    return json
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    const error = new EcsDictionaryError(`Cannot download the ECS hash dictionary: ${reason}`, { cause })
    hashDownloadFailure = { error, retryAt: Date.now() + HASH_REFRESH_COOLDOWN_MS }
    throw error
  }
}

function validateHashesEnvelope(json: string): void {
  if (!/^\s*\{/.test(json) || !/"components"\s*:/.test(json) || !/"dataComponents"\s*:/.test(json)) {
    throw new EcsDictionaryError('Invalid ecshashes.json envelope')
  }
}

export class EcsDictionaryError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'EcsDictionaryError'
  }
}

export function parseComponentHashMaps(json: string): ComponentHashMaps {
  let raw: {
    components: Record<string, string>
    dataComponents: Record<string, { name: string; comp: string; has_loader: boolean }>
  }
  try {
    raw = JSON.parse(json)
    if (!raw.components || !raw.dataComponents || typeof raw.components !== 'object' || typeof raw.dataComponents !== 'object') {
      throw new Error('Missing component tables')
    }
  } catch (cause) {
    throw new EcsDictionaryError('Invalid ECS hash dictionary', { cause })
  }
  const maps: ComponentHashMaps = {
    componentNames: new Map(),
    dataComponents: new Map(),
    componentParsers: new Map(),
    dataComponentParsers: new Map(),
  }
  for (const [k, v] of Object.entries(raw.components)) {
    maps.componentNames.set(Number.parseInt(k, 16), v)
  }
  for (const [k, v] of Object.entries(raw.dataComponents)) {
    if (!v || typeof v.name !== 'string' || typeof v.comp !== 'string') {
      throw new EcsDictionaryError(`Invalid ECS component definition ${k}`)
    }
    maps.dataComponents.set(Number.parseInt(k, 16), {
      name: v.name,
      comp: Number.parseInt(v.comp, 16),
      hasLoader: v.has_loader,
    })
  }
  for (const [hash, typeName] of maps.componentNames) {
    const p = COMPONENT_PARSERS[typeName]
    if (p) maps.componentParsers.set(hash, p)
  }
  for (const [hash, def] of maps.dataComponents) {
    if (def.hasLoader) {
      const p = DATA_COMPONENT_PARSERS[def.name]
      if (p) maps.dataComponentParsers.set(hash, p)
    } else {
      const p = maps.componentParsers.get(def.comp)
      if (p) maps.dataComponentParsers.set(hash, p)
    }
  }
  const mappedNames = new Set([...maps.dataComponentParsers.keys()].map((hash) => maps.dataComponents.get(hash)?.name))
  for (const required of ['uid', 'unit__className', 'unit__playerId']) {
    if (!mappedNames.has(required)) throw new EcsDictionaryError(`ECS hash dictionary has no reader for ${required}`)
  }
  return maps
}

/** Game version 2.59 added a zero format byte between the template and component count. */
export const ECS_CONSTRUCT_PREFIX_VERSION = 101404
const MAX_ENTITY_ERRORS = 100
const VEHICLE_STORAGE_COMPONENTS = new Set(['unit_storage__aircraft', 'unit_storage__tank', 'unit_storage__ship'])

export class UnsupportedEcsConstructFormatError extends Error {
  constructor(prefix: number, template: string) {
    super(`Unsupported ECS construct format 0x${prefix.toString(16)} (${template})`)
    this.name = 'UnsupportedEcsConstructFormatError'
  }
}

export class EcsParser {
  mgr: EntityManager
  templates = new Map<number, Template>()
  componentDefs = new Map<number, HashedComponent>()
  internedStrings = new Map<number, string>()
  maps: ComponentHashMaps
  /** Читать ли байт перед счётчиком компонентов (см. ECS_CONSTRUCT_PREFIX_VERSION). */
  constructPrefix = false
  /** Сбои разбора отдельных сущностей; пакет при этом продолжает разбираться. */
  entityErrors: string[] = []
  hasUnknownComponents = false
  private replayVersion = 0
  private sawSupportedConstruct = false
  private unsupportedConstruct: UnsupportedEcsConstructFormatError | null = null

  constructor(maps: ComponentHashMaps, onUidRetired?: (uid: number, entity: EcsEntity) => void) {
    this.maps = maps
    this.mgr = new EntityManager(onUidRetired)
  }

  /** The replay header determines the ECS packet and storage layouts. */
  useReplayVersion(version: number): void {
    this.replayVersion = version
    this.constructPrefix = version >= ECS_CONSTRUCT_PREFIX_VERSION
  }

  /** Corruption can affect one block. A replay with only unsupported constructs cannot be decoded. */
  assertSupportedConstructFormat(): void {
    if (!this.sawSupportedConstruct && this.unsupportedConstruct) throw this.unsupportedConstruct
  }

  /** Пакет типа 6: 0x24 — создание сущностей, 0x25 — то же в LZ4 */
  parsePacket(payload: Buffer, time = 0, observer?: EcsLifecycleObserver): void {
    let r = new BitReader(payload)
    let control = r.readByte()
    if (control === 0x25) {
      const decomp = lz4DecompressBlock(payload.subarray(1), (payload.length - 1) * 8)
      r = new BitReader(decomp)
      control = 0x24
    }
    if (control === 0x26 && observer) {
      const count = r.readByte() + 1
      const ids: number[] = []
      for (let i = 0; i < count; i++) ids.push(readEID(r))
      if (r.remainingBits !== 0) return
      for (const id of ids) observer.destroyed(time, id)
      return
    }
    if (control !== 0x24) return
    const messageCount = r.readByte()
    for (let i = 0; i <= messageCount; i++) this.parseConstructMessage(r, time, observer)
  }

  private parseConstructMessage(r: BitReader, time: number, observer: EcsLifecycleObserver | undefined): void {
    const eid = readEID(r)
    const blockSize = r.readCompressed()
    const block = Buffer.from(r.readBytes(blockSize))
    // Once the block is read, a malformed entity cannot affect the next one.
    const br = new BitReader(block)
    let entity: EcsEntity | undefined
    try {
      const templ = this.parseTemplate(br)
      entity = { template: templ.name, data: new EcsObject() }
      this.deserializeConstruction(br, templ, entity)
      this.sawSupportedConstruct = true
    } catch (error) {
      if (this.entityErrors.length < MAX_ENTITY_ERRORS) {
        this.entityErrors.push(`${entity?.template ?? `Entity ${eid}`}: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (error instanceof UnsupportedEcsConstructFormatError) {
        this.unsupportedConstruct ??= error
        return
      }
    }
    // A partial entity can already contain its UID and model.
    if (entity) {
      this.mgr.addEntity(eid, entity)
      observer?.created(time, eid, entity)
    }
  }

  private parseTemplate(r: BitReader): Template {
    const id = r.readCompressed()
    const known = this.templates.get(id)
    if (known) return known
    const name = r.readLenStr()
    const numComponents = r.readU16()
    const components: number[] = []
    for (let i = 0; i < numComponents; i++) {
      const compId = r.readCompressed()
      if (!this.componentDefs.has(compId)) {
        const nameHash = r.readU32()
        const typeHash = r.readU32()
        this.componentDefs.set(compId, { nameHash, typeHash })
      }
      components.push(compId)
    }
    const templ: Template = { id, name, components }
    this.templates.set(id, templ)
    return templ
  }

  private deserializeConstruction(r: BitReader, templ: Template, entity: EcsEntity): void {
    const total = templ.components.length
    if (this.constructPrefix) {
      const prefix = r.readByte()
      if (prefix !== 0) throw new UnsupportedEcsConstructFormatError(prefix, templ.name)
    }
    const compCount = total < 256 ? r.readByte() : r.readCompressed()
    let comp = 0
    for (let i = 0; i < compCount; i++) {
      const ofs = total < 256 ? r.readByte() : r.readCompressed()
      comp = i === 0 ? ofs : comp + ofs + 1
      if (comp >= total) throw new Error(`Component index ${comp} is outside template ${templ.name} (${total})`)
      const def = this.componentDefs.get(templ.components[comp]!)
      if (!def) throw new Error(`Missing definition for component ${templ.components[comp]}`)
      const named = this.maps.dataComponents.get(def.nameHash)
      if (!named) {
        this.hasUnknownComponents = true
        throw new Error(`Unknown ECS component hash 0x${def.nameHash.toString(16)}`)
      }
      if (def.typeHash !== 0 && VEHICLE_STORAGE_COMPONENTS.has(named.name)
        && this.maps.dataComponentParsers.get(def.nameHash) === storageParser) {
        const loadout = readVehicleLoadout(r, readStorageSize(r), this.replayVersion)
        if (loadout) entity.vehicleLoadout = loadout
        entity.data.add(named.name, null)
      } else {
        entity.data.add(named.name, this.deserializeComponent(r, def.typeHash, def.nameHash))
      }
    }
  }

  deserializeComponent(r: BitReader, typeHash: number, nameHash: number): unknown {
    if (typeHash === 0) return null
    const parser =
      (nameHash !== 0 ? this.maps.dataComponentParsers.get(nameHash) : undefined) ??
      (nameHash === 0 ? this.maps.componentParsers.get(typeHash) : undefined)
    if (!parser) {
      const typeName = this.maps.componentNames.get(typeHash) ?? `0x${typeHash.toString(16)}`
      throw new Error(`нет сериализатора для компонента типа ${typeName}`)
    }
    return parser(r, this)
  }
}

// ---------- сериализаторы значений компонентов ----------

const skipBytes = (n: number) => (r: BitReader): null => {
  r.ignoreBytes(n)
  return null
}

function readString(r: BitReader): string {
  return r.readCstr()
}

/** Интернированная строка: сырое значение или 10-битный индекс словаря */
function readIString(r: BitReader, ctx: EcsParser): string {
  if (r.readBit()) return readString(r)
  const idx = r.readUnsignedBits(10)
  const known = ctx.internedStrings.get(idx)
  if (known !== undefined) return known
  const str = readString(r)
  ctx.internedStrings.set(idx, str)
  return str
}

function listOf(item: (r: BitReader, ctx: EcsParser) => unknown): ComponentParser {
  return (r, ctx) => {
    const count = r.readCompressed()
    if (count > Math.floor(r.remainingBits)) {
      throw new Error(`ECS list: count ${count} превышает остаток буфера`)
    }
    const out: unknown[] = []
    for (let i = 0; i < count; i++) out.push(item(r, ctx))
    return out
  }
}

/** The storage size is encoded in bits. */
function readStorageSize(r: BitReader): number {
  const bits = r.readCompressed()
  if (bits > r.remainingBits) throw new Error(`ECS storage: ${bits} bits exceed the remaining length`)
  return bits
}

const storageParser: ComponentParser = (r) => {
  r.ignoreBits(readStorageSize(r))
  return null
}

/**
 * transform: кватернион/матрица не нужны, но позиция (последние 12 байт)
 * нужна — по ней ставятся маркеры зон захвата.
 */
const transformParser: ComponentParser = (r) => {
  if (r.readBit()) {
    r.ignoreBits(62)
    if (r.readBit()) r.ignoreBytes(4)
  } else {
    r.ignoreBytes(36)
  }
  const pos = r.readBytes(12)
  return { pos: [pos.readFloatLE(0), pos.readFloatLE(4), pos.readFloatLE(8)] }
}

const rendInstDescParser: ComponentParser = (r) => {
  r.readCompressed()
  const v2 = r.readCompressed()
  if (v2 !== 0) r.readCompressed()
  return null
}

const rendInstHandleParser: ComponentParser = (r) => {
  const word24 = r.readU32()
  if (word24 & (1 << 23)) r.readU32()
  return null
}

/** Payload/Bomb/Rocket/...: подвесное вооружение (структуру не разбираем) */
const rocketParser: ComponentParser = (r) => {
  r.readCompressed()
  readEID(r)
  readEID(r)
  r.readByte()
  r.ignoreBits(792)
  for (let i = 0; i < 3; i++) {
    const n = r.readBytes(2)
    const bits = ((n[0]! | (n[1]! << 8)) + 7) & 0xfffffff8
    r.ignoreBits(bits)
  }
  r.ignoreBits(112)
  return null
}

const partIdParser: ComponentParser = (r) => r.readUnsignedBits(6)

const COMPONENT_PARSERS: Record<string, ComponentParser> = {
  FlightModelWrapStorageComponent: storageParser,
  HeavyVehicleModelStorageComponent: storageParser,
  WarShipModelStorageComponent: storageParser,
  InfantryTroopStorageComponent: storageParser,
  HumanStorageComponent: storageParser,
  WalkerVehicleStorageComponent: storageParser,
  FortificationModelStorageComponent: storageParser,
  LightVehicleModelStorageComponent: storageParser,
  BarrageBalloonStorageComponent: storageParser,
  bool: (r) => r.readBit(),
  float: (r) => r.readF32(),
  'ecs::EntityId': (r) => readEID(r),
  TMatrix: (r) => {
    r.ignoreBytes(36)
    const pos = r.readBytes(12)
    return { pos: [pos.readFloatLE(0), pos.readFloatLE(4), pos.readFloatLE(8)] }
  },
  E3DCOLOR: skipBytes(4),
  int: (r) => r.readI32(),
  uint32_t: (r) => r.readU32(),
  Point2: skipBytes(8),
  Point3: (r) => {
    const b = r.readBytes(12)
    return { pos: [b.readFloatLE(0), b.readFloatLE(4), b.readFloatLE(8)] }
  },
  Point4: skipBytes(16),
  IPoint2: skipBytes(8),
  IPoint3: skipBytes(12),
  IPoint4: skipBytes(16),
  'ecs::string': (r) => readString(r),
  'ecs::Object': (r, ctx) => {
    const obj = new EcsObject()
    const count = r.readCompressed()
    if (count > Math.floor(r.remainingBits / 33)) {
      throw new Error(`ECS object: count ${count} превышает остаток буфера`)
    }
    for (let i = 0; i < count; i++) {
      const name = readIString(r, ctx)
      const typeHash = r.readU32()
      obj.add(name, ctx.deserializeComponent(r, typeHash, 0))
    }
    return obj
  },
  'ecs::Array': (r, ctx) => {
    const count = r.readCompressed()
    if (count > Math.floor(r.remainingBits / 32)) {
      throw new Error(`ECS array: count ${count} превышает остаток буфера`)
    }
    const out: unknown[] = []
    for (let i = 0; i < count; i++) {
      const typeHash = r.readU32()
      out.push(ctx.deserializeComponent(r, typeHash, 0))
    }
    return out
  },
  'ecs::UInt8List': listOf((r) => r.readByte()),
  'ecs::UInt16List': listOf((r) => r.readU16()),
  'ecs::UInt32List': listOf((r) => r.readU32()),
  'ecs::UInt64List': listOf((r) => r.readU64()),
  'ecs::StringList': listOf((r) => readString(r)),
  'ecs::EidList': listOf((r) => readEID(r)),
  'ecs::FloatList': listOf((r) => r.readF32()),
  'ecs::Point2List': listOf((r) => void r.ignoreBytes(8)),
  'ecs::Point3List': listOf((r) => void r.ignoreBytes(12)),
  'ecs::Point4List': listOf((r) => void r.ignoreBytes(16)),
  'ecs::IPoint2List': listOf((r) => void r.ignoreBytes(8)),
  'ecs::IPoint3List': listOf((r) => void r.ignoreBytes(12)),
  'ecs::IPoint4List': listOf((r) => void r.ignoreBytes(16)),
  'ecs::BoolList': listOf((r) => r.readBit()),
  'ecs::TMatrixList': listOf((r) => void r.ignoreBytes(48)),
  'ecs::ColorList': listOf((r) => void r.ignoreBytes(4)),
  'ecs::Int8List': listOf((r) => r.readByte()),
  'ecs::Int16List': listOf((r) => r.readU16()),
  'ecs::IntList': listOf((r) => r.readI32()),
  'ecs::Int64List': listOf((r) => r.readU64()),
  // Да, в Go-исходнике dm::PartIdList читает count<<3 значений, а
  // uint16_t разбирается как список — переносим поведение как есть.
  'dm::PartIdList': (r) => {
    const rawCount = r.readCompressed()
    if (rawCount > Math.floor(r.remainingBits / 6 / 8)) {
      throw new Error(`ECS PartIdList: count ${rawCount} превышает остаток буфера`)
    }
    const count = rawCount * 8
    const out: number[] = []
    for (let i = 0; i < count; i++) out.push(r.readUnsignedBits(6))
    return out
  },
  uint8_t: (r) => r.readByte(),
  uint16_t: listOf((r) => r.readU16()),
  'dm::PartId': partIdParser,
  Payload: rocketParser,
  Bomb: rocketParser,
  Rocket: rocketParser,
  Jettisoned: rocketParser,
  Torpedo: rocketParser,
  BufferedHudData: listOf((r) => r.readByte()),
}

const DATA_COMPONENT_PARSERS: Record<string, ComponentParser> = {
  ri_extra__riSyncDesc: rendInstDescParser,
  transform: transformParser,
  ri_extra__handle: rendInstHandleParser,
}
