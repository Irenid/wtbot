import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { GameFiles, TACTICAL_MAP_OPTIONAL_SOURCES, TACTICAL_MAP_SOURCES } from './game-files.js'

interface Texture {
  name: string
  colour: number
  size?: number
  truncated?: boolean
}

/** Tiny, uncompressed DXT1 textures in the game's DxP2 v2 layout. */
function texturePack(textures: Texture[]): Buffer {
  const count = textures.length
  const namesAt = 48
  const names = textures.map(({ name }) => Buffer.from(`${name}\0`))
  const stringsAt = namesAt + count * 8
  const headersAt = stringsAt + names.reduce((sum, name) => sum + name.length, 0) + 4
  const recordsAt = headersAt + count * 32
  const dumpSize = recordsAt + count * 24
  const head = Buffer.alloc(16 + dumpSize)
  head.write('DxP2', 0, 'latin1')
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(count, 8)
  head.writeUInt32LE(dumpSize, 12)
  for (const [at, offset] of [[0, namesAt], [16, headersAt], [32, recordsAt]]) {
    head.writeUInt32LE(offset!, 16 + at!)
    head.writeUInt32LE(count, 16 + at! + 4)
  }
  const blobs: Buffer[] = []
  let stringAt = stringsAt
  let dataAt = head.length
  textures.forEach((texture, index) => {
    head.writeBigUInt64LE(BigInt(stringAt), 16 + namesAt + index * 8)
    names[index]!.copy(head, 16 + stringAt)
    stringAt += names[index]!.length
    const size = texture.size ?? 4
    const block = Buffer.alloc(8)
    block.writeUInt16LE(texture.colour)
    const pixels = texture.truncated ? block : Buffer.concat(Array.from({ length: (size / 4) ** 2 }, () => block))
    const header = 16 + headersAt + index * 32
    head.write('DDSx', header, 'latin1')
    head.write('DXT1', header + 4, 'latin1')
    head.writeUInt16LE(size, header + 12)
    head.writeUInt16LE(size, header + 14)
    head[header + 16] = 1
    head.writeUInt32LE((size / 4) ** 2 * 8, header + 24)
    head.writeUInt32LE(pixels.length, header + 28)
    const record = 16 + recordsAt + index * 24
    head.writeInt32LE(-1, record + 8)
    head.writeUInt32LE(dataAt, record + 12)
    head.writeUInt32LE(pixels.length, record + 16)
    blobs.push(pixels)
    dataAt += pixels.length
  })
  return Buffer.concat([head, ...blobs])
}

function gameFiles(t: TestContext, textures: Texture[]) {
  const dir = mkdtempSync(path.join(tmpdir(), 'wtbot-map-cache-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const write = (relative: string, entries: Texture[]): void => {
    const file = path.join(dir, relative)
    mkdirSync(path.dirname(file), { recursive: true })
    const previousMtime = (() => {
      try { return statSync(file).mtimeMs } catch { return Date.now() }
    })()
    writeFileSync(file, texturePack(entries))
    // Force a different stamp even when a fast rewrite keeps the same size.
    const changedAt = new Date(previousMtime + 2_000)
    utimesSync(file, changedAt, changedAt)
  }
  write(TACTICAL_MAP_SOURCES.maps, textures)
  return { files: new GameFiles(dir), write }
}

const air = { name: 'level_map', colour: 0xf800 }
const ground = { name: 'level_tankmap', colour: 0x001f }
const third = { name: 'other_map', colour: 0x07e0 }

test('map texture cache reuses air and ground across alternating perspectives', (t) => {
  const { files } = gameFiles(t, [air, ground])
  const firstAir = files.mapTexture(air.name)!
  const firstGround = files.mapTexture(ground.name)!
  assert.deepEqual([...firstAir.data.subarray(0, 4)], [255, 0, 0, 255])
  assert.deepEqual([...firstGround.data.subarray(0, 4)], [0, 0, 255, 255])
  assert.strictEqual(files.mapTexture(air.name), firstAir)
  assert.strictEqual(files.mapTexture(ground.name), firstGround)
})

test('map texture cache evicts the least recently used of three textures', (t) => {
  const { files } = gameFiles(t, [air, ground, third])
  const firstAir = files.mapTexture(air.name)
  const firstGround = files.mapTexture(ground.name)
  assert.strictEqual(files.mapTexture(air.name), firstAir)
  files.mapTexture(third.name)
  assert.strictEqual(files.mapTexture(air.name), firstAir)
  assert.notStrictEqual(files.mapTexture(ground.name), firstGround)
})

test('map texture cache reloads a changed source pack with the same file size', (t) => {
  const { files, write } = gameFiles(t, [air])
  const before = files.mapTexture(air.name)!
  write(TACTICAL_MAP_SOURCES.maps, [{ ...air, colour: ground.colour }])
  const after = files.mapTexture(air.name)!
  assert.notStrictEqual(after, before)
  assert.deepEqual([...after.data.subarray(0, 4)], [0, 0, 255, 255])
  assert.strictEqual(files.mapTexture(air.name), after)
})

test('map texture cache invalidates an unreadable HQ fallback when the base pack changes', (t) => {
  const { files, write } = gameFiles(t, [air])
  write(TACTICAL_MAP_OPTIONAL_SOURCES.mapsHq, [{ ...air, size: 8, truncated: true }])
  const before = files.mapTexture(air.name)!
  assert.equal(before.width, 4)
  assert.strictEqual(files.mapTexture(air.name), before)
  write(TACTICAL_MAP_SOURCES.maps, [{ ...air, colour: ground.colour }])
  const after = files.mapTexture(air.name)!
  assert.notStrictEqual(after, before)
  assert.equal(after.width, 4)
  assert.deepEqual([...after.data.subarray(0, 4)], [0, 0, 255, 255])
})
