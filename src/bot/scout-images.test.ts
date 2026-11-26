import assert from 'node:assert/strict'
import test from 'node:test'
import { ScoutImageQueue } from './scout-images.js'

test('a slow screenshot leaves one intake slot free and a failed job releases its slot', async (t) => {
  const queue = new ScoutImageQueue()
  const log = t.mock.method(console, 'error', () => {})
  const slow = Promise.withResolvers<void>()
  const failed = Promise.withResolvers<void>()
  const nextStarted = Promise.withResolvers<void>()
  const started: number[] = []

  for (let i = 0; i < 20; i += 1) {
    assert.equal(queue.submit(async () => {
      started.push(i)
      if (i === 0) await slow.promise
      if (i === 1) await failed.promise
      if (i === 2) nextStarted.resolve()
    }), true)
  }
  assert.equal(queue.submit(async () => assert.fail('overflow job started')), false)
  const drained = queue.idle()
  await Promise.resolve()
  assert.deepEqual(started, [0, 1])

  failed.reject(new Error('attachment failed'))
  await nextStarted.promise
  assert.deepEqual(started, [0, 1, 2])
  assert.equal(log.mock.callCount(), 1)
  slow.resolve()
  await drained
  assert.deepEqual(started, Array.from({ length: 20 }, (_, i) => i))
})
