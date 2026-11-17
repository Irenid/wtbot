import assert from 'node:assert/strict'
import test from 'node:test'
import type { RgbaImage } from './dxp.js'
import type { WorldRect } from './model.js'
import { applyTextureDetail } from './raster.js'

type Pixel = [number, number, number, number]

function image(width: number, height: number, pixel: (x: number, y: number) => Pixel): RgbaImage {
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4)
  }
  return { width, height, data }
}

function pixel(image: RgbaImage, x: number, y: number): number[] {
  const at = (y * image.width + x) * 4
  return [...image.data.subarray(at, at + 4)]
}

test('detail keeps world registration and north-up orientation at the American Desert coordinates', () => {
  const background: Pixel = [7, 11, 13, 255]
  const base = image(8, 8, () => background)
  const detail = image(4, 4, (x, y) => [40 + 40 * x, 50 + 30 * y, 90, 255])
  applyTextureDetail(base, detail, { x0: 1024, z0: 1024, x1: 3072, z1: 3072 }, { x0: 0, z0: 0, x1: 4096, z1: 4096 })

  for (let y = 0; y < base.height; y++) {
    for (let x = 0; x < base.width; x++) {
      const inside = x >= 2 && x < 6 && y >= 2 && y < 6
      assert.deepEqual(pixel(base, x, y), inside ? pixel(detail, x - 2, y - 2) : background, `pixel ${x},${y}`)
    }
  }
})

test('detail sampling supports rectangular frames and output without stretching either axis', () => {
  const base = image(8, 4, () => [0, 0, 0, 255])
  const detail = image(8, 4, (x, y) => [20 + 20 * x, 30 + 40 * y, 90, 255])
  const frame = { x0: 1024, z0: 2048, x1: 3072, z1: 3072 }
  applyTextureDetail(base, detail, frame, frame)
  assert.deepEqual(base.data, detail.data)
})

test('partially visible detail stays aligned when its texture extends beyond the frame', () => {
  const base = image(4, 4, () => [0, 0, 0, 255])
  const detail = image(8, 8, (x, y) => [20 * x, 20 * y, 90, 255])
  applyTextureDetail(base, detail, { x0: 0, z0: 0, x1: 8, z1: 8 }, { x0: 2, z0: 1, x1: 6, z1: 5 })
  for (let y = 0; y < base.height; y++) {
    for (let x = 0; x < base.width; x++) assert.deepEqual(pixel(base, x, y), pixel(detail, x + 2, y + 3))
  }
})

test('detail fades smoothly inside every edge and keeps the interior at full strength', () => {
  const base = image(100, 100, () => [0, 0, 0, 255])
  const detail = image(1, 1, () => [200, 100, 50, 255])
  const frame = { x0: 0, z0: 0, x1: 100, z1: 100 }
  applyTextureDetail(base, detail, frame, frame)
  assert.deepEqual(pixel(base, 50, 50), [200, 100, 50, 255])
  assert.deepEqual(pixel(base, 5, 50), [200, 100, 50, 255])
  const edge = pixel(base, 0, 50)
  assert.deepEqual(edge, [6, 3, 1, 255])
  assert.deepEqual(pixel(base, 99, 50), edge)
  assert.deepEqual(pixel(base, 50, 0), edge)
  assert.deepEqual(pixel(base, 50, 99), edge)
  const reds = [0, 1, 2, 3, 4, 5].map((x) => pixel(base, x, 50)[0]!)
  assert.ok(reds.every((value, i) => i === 0 || value > reds[i - 1]!))
})

test('detail respects source alpha and RGBA multipliers with straight-alpha output', () => {
  const frame = { x0: 0, z0: 0, x1: 1, z1: 1 }
  const detail = image(1, 1, () => [200, 100, 50, 128])
  const opaque = image(1, 1, () => [100, 150, 200, 255])
  applyTextureDetail(opaque, detail, frame, frame, [128, 255, 255, 128])
  assert.deepEqual(pixel(opaque, 0, 0), [100, 137, 162, 255])

  const transparent = image(1, 1, () => [50, 100, 200, 0])
  applyTextureDetail(transparent, detail, frame, frame)
  assert.deepEqual(pixel(transparent, 0, 0), [200, 100, 50, 128])

  const hidden = image(1, 1, () => [50, 100, 200, 0])
  applyTextureDetail(hidden, image(1, 1, () => [255, 255, 255, 0]), frame, frame)
  assert.deepEqual(pixel(hidden, 0, 0), [50, 100, 200, 0])
})

test('minified detail is filtered rather than aliasing a high-frequency texture', () => {
  const base = image(4, 2, () => [0, 0, 0, 255])
  const detail = image(32, 16, (x, y) => {
    const value = (x + y) % 2 === 0 ? 0 : 255
    return [value, value, value, 255]
  })
  const frame = { x0: 0, z0: 0, x1: 64, z1: 32 }
  applyTextureDetail(base, detail, frame, frame)
  assert.deepEqual(base.data, image(4, 2, () => [128, 128, 128, 255]).data)
})

test('detail minification accounts for vertical density in a rectangular output', () => {
  const base = image(8, 4, () => [0, 0, 0, 255])
  const detail = image(8, 32, (_x, y) => {
    const value = y % 4 === 3 ? 255 : 0
    return [value, value, value, 255]
  })
  const frame = { x0: 0, z0: 0, x1: 16, z1: 64 }
  applyTextureDetail(base, detail, frame, frame)
  assert.deepEqual(base.data, image(8, 4, () => [64, 64, 64, 255]).data)
})

test('detail outside any edge leaves the base untouched', () => {
  const frame = { x0: 10, z0: 20, x1: 14, z1: 24 }
  const outside: WorldRect[] = [
    { x0: 14, z0: 20, x1: 18, z1: 24 },
    { x0: 6, z0: 20, x1: 10, z1: 24 },
    { x0: 10, z0: 24, x1: 14, z1: 28 },
    { x0: 10, z0: 16, x1: 14, z1: 20 },
  ]
  for (const rect of outside) {
    const base = image(4, 4, (x, y) => [x, y, 77, 123])
    const before = Buffer.from(base.data)
    applyTextureDetail(base, image(1, 1, () => [255, 0, 0, 255]), rect, frame)
    assert.deepEqual(base.data, before)
  }
})

test('a one-texel detail remains valid when sampled into a larger world pixel', () => {
  const base = image(1, 1, () => [0, 0, 0, 255])
  const detail = image(1, 1, () => [60, 120, 180, 255])
  applyTextureDetail(base, detail, { x0: 0, z0: 0, x1: 1, z1: 1 }, { x0: -1, z0: -1, x1: 2, z1: 2 })
  assert.deepEqual(pixel(base, 0, 0), [60, 120, 180, 255])
})
