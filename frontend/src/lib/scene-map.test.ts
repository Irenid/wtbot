import { describe, expect, it } from 'vitest'
import type { BattleScene, SceneUnit } from '../api'
import { FIT_CAMERA, mapForPoint, mapProjection, sampleTrack } from './scene-map'

describe('battle map coordinates', () => {
  it('fits the terrain without stretching it and projects north towards the top', () => {
    const map = mapProjection([100, 200, 1_100, 1_200], 800, 600, FIT_CAMERA)
    expect(map.project([100, 1_200])).toEqual([100, 0])
    expect(map.project([1_100, 200])).toEqual([700, 600])
    expect(map.worldAt([400, 300])).toEqual([600, 700])
  })

  it('clamps a zoomed camera to the map edges when locating an event or panning', () => {
    const map = mapProjection([0, 0, 1_000, 1_000], 400, 400, { zoom: 2, center: [100, 900] })
    expect(map.project([0, 1_000])).toEqual([0, 0])
    expect(map.worldAt([400, 400])).toEqual([500, 500])
  })

  it('uses the other map only when it contains the recorded event', () => {
    const scene = { worldBounds: [0, 0, 100, 100], map: { air: { view: [-1_000, -1_000, 1_000, 1_000] } } } as BattleScene
    expect(mapForPoint(scene, 'ground', [50, 50])).toBe('ground')
    expect(mapForPoint(scene, 'ground', [500, 500])).toBe('air')
    expect(mapForPoint(scene, 'air', [50, 50])).toBe('air')
    expect(mapForPoint(scene, 'ground', [3_000, 3_000])).toBeNull()
  })
})

describe('battle replay trails', () => {
  const straight: SceneUnit['path'] = [[0, 0, 0], [100_000, 1_000, 600]]

  it('interpolates both endpoints of a trail in a long segment without intermediate points', () => {
    expect(sampleTrack(straight, 75_000, 45_000)).toEqual({
      start: [300, 180], from: 1, to: 1, position: [750, 450],
    })
  })

  it('hides units before the first recorded position and after their short linger', () => {
    expect(sampleTrack(straight, -1, 45_000)).toBeNull()
    expect(sampleTrack(straight, 104_000, 45_000)?.position).toEqual([1_000, 600])
    expect(sampleTrack(straight, 106_000, 45_000)).toBeNull()
  })

  it('clips the fading trail at destruction even while the wreck sends positions', () => {
    expect(sampleTrack(straight, 75_000, 45_000, 60_000)).toEqual({
      start: [300, 180], from: 1, to: 1, position: [600, 360],
    })
    expect(sampleTrack(straight, 106_000, 45_000, 60_000)).toBeNull()
  })
})
