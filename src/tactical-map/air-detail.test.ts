import assert from 'node:assert/strict'
import test from 'node:test'
import type { BlkMap } from '../wrpl/blk.js'
import { buildTacticalMapModel, type BlkSource } from './model.js'
import { tacticalMapSpec } from './spec.js'

function source(level: BlkMap, alternative = false): BlkSource {
  return (archive, name) => archive === 'mis.vromfs.bin'
    ? { mission_settings: { mission: { level: 'levels/avg_test.bin', useAlternativeMapCoord: alternative } } }
    : name === 'levels/avg_test.blk' ? level : null
}

const settings: BlkMap = {
  mapCoord0: [-32768, -32768],
  mapCoord1: [32768, 32768],
  tankMapCoord0: [1024, 1024],
  tankMapCoord1: [3072, 3072],
  customLevelMap: 'wide_map*?suffix',
  customLevelTankMap: 'detailed_map*?suffix',
  mapColorMult: [220, 230, 240, 255],
  tankMapColorMult: [80, 120, 160, 200],
}

test('air detail uses the ground texture name, world registration and colour multiplier', () => {
  const read = source(settings)
  const air = buildTacticalMapModel('m.blk', read, { kind: 'air' })
  const ground = buildTacticalMapModel('m.blk', read, { kind: 'tank' })
  assert.deepEqual(air.detailTexture, ground.texture)
  assert.deepEqual(air.detailTexture, {
    name: 'detailed_map',
    rect: { x0: 1024, z0: 1024, x1: 3072, z1: 3072 },
    colorMult: [160, 120, 80, 200],
  })
  assert.equal(air.texture.name, 'wide_map')
  assert.equal(ground.detailTexture, undefined)
  const spec = tacticalMapSpec(air, 26, () => undefined)
  assert.deepEqual(JSON.parse(JSON.stringify(spec)).detailTexture, ground.texture)
  assert.deepEqual(spec.view, air.view)
  assert.deepEqual(spec.grid, { zeroX: -32768, zeroZ: 32768, step: 6500 })
})

test('air detail follows alternative ground coordinates without changing the air frame', () => {
  const read = source({
    ...settings,
    alternativeMapCoord: { tankMapCoord0: [1100, 1200], tankMapCoord1: [3100, 3200] },
  }, true)
  const air = buildTacticalMapModel('m.blk', read, { kind: 'air' })
  assert.deepEqual(air.detailTexture?.rect, { x0: 1100, z0: 1200, x1: 3100, z1: 3200 })
  assert.deepEqual(air.texture.rect, { x0: -32768, z0: -32768, x1: 32768, z1: 32768 })
})

test('an invalid optional ground frame leaves the air map drawable', () => {
  for (const max of [[1024, 900], [Infinity, 3072], [3072, NaN]]) {
    const read = source({ ...settings, tankMapCoord1: max })
    const air = buildTacticalMapModel('m.blk', read, { kind: 'air' })
    assert.equal(air.detailTexture, undefined)
    assert.equal(tacticalMapSpec(air, 26, () => undefined).detailTexture, undefined)
    assert.throws(() => buildTacticalMapModel('m.blk', read, { kind: 'tank' }), /empty tank map rect/)
  }
})
