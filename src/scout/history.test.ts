import assert from 'node:assert/strict'
import test from 'node:test'
import { previousCapPeriods } from './history.js'
import { periodBounds, type ScoutStage } from './model.js'

test('previous BR history reads the two latest earlier periods of the same BR', () => {
  const day = 86_400
  const at = 200 * day
  const stage = (daysAgo: number, maxBr = 9.7): ScoutStage => ({
    startsAt: at - daysAgo * day,
    endsAt: at - (daysAgo - 7) * day,
    maxBr,
  })
  const current = stage(3)
  const future = stage(-7)
  const newest = stage(54)
  const next = stage(92)
  const otherCap = stage(20, 10.7)
  const older = stage(135)
  const beyondHorizon = stage(190)
  assert.deepEqual(
    previousCapPeriods([newest, future, otherCap, beyondHorizon, current, older, next], current, at + 1),
    [periodBounds(newest), periodBounds(next)],
  )
  assert.deepEqual(
    previousCapPeriods([current, beyondHorizon, otherCap], current, at + 1),
    [],
  )
})
