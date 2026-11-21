import assert from 'node:assert/strict'
import test from 'node:test'
import { thinPath } from './trajectory.js'

test('trajectory sampling retains vertical movement and a brief change in altitude', () => {
  const climb = [0, 1, 5, 6].map((y, index) => ({ t: index * 100, x: 12, y, z: 24 }))
  assert.deepEqual(thinPath(climb), climb)

  const steadyClimb = [0, 2, 4, 6].map((y, index) => ({ t: index * 100, x: 12, y, z: 24 }))
  assert.deepEqual(thinPath(steadyClimb), [steadyClimb[0], steadyClimb[2], steadyClimb[3]])

  const hop = [0, 0.15, 0].map((y, index) => ({ t: index * 50, x: 12, y, z: 24 }))
  assert.deepEqual(thinPath(hop), hop)
})

test('trajectory sampling drops points that a time-matched 3D segment can reconstruct', () => {
  const path = [
    { t: 0, x: 0, y: 0, z: 1 },
    { t: 75, x: 0.75, y: 0.39, z: 1 },
    { t: 200, x: 2, y: 1, z: 1 },
  ]
  assert.deepEqual(thinPath(path), [path[0], path[2]])

  const acceleration = path.map((point, index) => ({ ...point, t: [0, 150, 200][index]! }))
  assert.deepEqual(thinPath(acceleration), acceleration)

  const sameTime = path.map((point, index) => ({ ...point, t: [0, 0, 200][index]! }))
  assert.deepEqual(thinPath(sameTime), sameTime)
})
