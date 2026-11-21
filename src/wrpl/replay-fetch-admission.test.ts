import assert from 'node:assert/strict'
import test from 'node:test'
import { ReplayFetchAdmission } from './replay-fetch-admission.js'

test('429 cuts the request rate once for requests already in flight', () => {
  const admission = new ReplayFetchAdmission(150, 4_000, true, 0)
  const sample = admission.requestSample(true, 0)
  assert.equal(admission.intervalMs(), 500)
  assert.equal(admission.recordRateLimit(sample, null, 1, 100), 2_000)
  assert.equal(admission.intervalMs(), 1_000 / 1.5)

  assert.equal(admission.recordRateLimit(sample, null, 1, 200), 1_900)
  assert.equal(admission.recordRateLimit(sample, 8_000, 1, 300), 8_000)
  assert.equal(admission.recordRateLimit(sample, 1_000, 1, 400), 7_900)
  assert.equal(admission.notBeforeMs, 8_300)
  assert.equal(admission.snapshot(400).rateLimitEvents, 4)
  assert.equal(admission.snapshot(400).increases, 1)
  assert.equal(admission.snapshot(400).sustainedRateLimit, false)
})

function recordHealthyWindow(admission: ReplayFetchAdmission, startedAtMs: number, nowMs: number, paced = true): void {
  for (let index = 0; index < 12; index += 1) {
    admission.recordSuccess(admission.requestSample(paced, startedAtMs), nowMs)
  }
}

test('startup ramps past the fixed-mode rate under sustained successful traffic', () => {
  const admission = new ReplayFetchAdmission(150, 4_000, true, 0)
  recordHealthyWindow(admission, 0, 8_000, false)
  assert.equal(admission.intervalMs(), 500)
  recordHealthyWindow(admission, 8_000, 16_000)
  assert.equal(admission.intervalMs(), 400)
  recordHealthyWindow(admission, 16_000, 23_999)
  assert.equal(admission.intervalMs(), 400)
  admission.recordSuccess(admission.requestSample(true, 23_999), 24_000)
  assert.equal(admission.intervalMs(), 1_000 / 3)

  let nowMs = 24_000
  for (let window = 0; window < 8; window += 1) {
    recordHealthyWindow(admission, nowMs, nowMs + 8_000)
    nowMs += 8_000
  }
  assert.equal(admission.intervalMs(), 1_000 / 7)
})

test('admission recovers below the last limit, then probes it with smaller steps', () => {
  const admission = new ReplayFetchAdmission(150, 4_000, true, 0)
  const oldSample = admission.requestSample(true, 0)
  admission.recordRateLimit(oldSample, 10_000, 1, 1_000)
  const limitedInterval = admission.intervalMs()
  for (let index = 0; index < 12; index += 1) admission.recordSuccess(oldSample, 15_000)
  assert.equal(admission.snapshot(15_000).consecutiveSuccesses, 0)

  recordHealthyWindow(admission, 11_000, 18_999)
  assert.equal(admission.intervalMs(), limitedInterval)
  admission.recordSuccess(admission.requestSample(true, 18_999), 19_000)
  assert.equal(admission.intervalMs(), 1_000 / 1.8)

  recordHealthyWindow(admission, 19_000, 108_999)
  assert.equal(admission.intervalMs(), 1_000 / 1.8)
  admission.recordSuccess(admission.requestSample(true, 108_999), 109_000)
  assert.equal(admission.intervalMs(), 1_000 / 1.95)
  recordHealthyWindow(admission, 109_000, 199_000)
  recordHealthyWindow(admission, 199_000, 289_000)
  recordHealthyWindow(admission, 289_000, 297_000)
  assert.ok(Math.abs(admission.intervalMs() - 1_000 / 2.75) < 0.001)
  assert.equal(admission.recordRateLimit(admission.requestSample(true, 297_000), null, 1, 297_001), 2_000)
})

test('late feedback uses the sending rate and successes from the old pace cannot accelerate the new pace', () => {
  const admission = new ReplayFetchAdmission(150, 4_000, true, 0)
  const oldSample = admission.requestSample(true, 0)
  recordHealthyWindow(admission, 0, 8_000)
  assert.equal(admission.intervalMs(), 400)
  for (let index = 0; index < 12; index += 1) admission.recordSuccess(oldSample, 16_000)
  assert.equal(admission.intervalMs(), 400)

  admission.recordRateLimit(oldSample, null, 1, 16_000)
  assert.equal(admission.intervalMs(), 1_000 / 1.5)
})

test('repeated throttling backs off across parts and the rate recovers', () => {
  const admission = new ReplayFetchAdmission(150, 2_000, true, 0)
  let nowMs = 0
  for (const delay of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
    assert.equal(admission.recordRateLimit(admission.requestSample(true, nowMs), null, 1, nowMs), delay)
    assert.equal(admission.snapshot(nowMs).sustainedRateLimit, delay >= 8_000)
    nowMs += delay
  }
  assert.equal(admission.intervalMs(), 2_000)

  for (let window = 0; window < 20; window += 1) {
    recordHealthyWindow(admission, nowMs, nowMs + 90_000)
    nowMs += 90_000
  }
  assert.equal(admission.snapshot(nowMs).sustainedRateLimit, false)
  assert.ok(admission.intervalMs() < 150)
})

test('disabled replay fetch admission preserves baseline interval and Retry-After', () => {
  const admission = new ReplayFetchAdmission(150, 4_000, false, 0)
  assert.equal(admission.recordRateLimit(admission.requestSample(false, 0), null, 2, 100), 1_400)
  assert.equal(admission.intervalMs(), 150)

  admission.setEnabled(true, 1_500)
  assert.equal(admission.intervalMs(), 500)
  assert.equal(admission.recordRateLimit(admission.requestSample(false, 1_500), 10_000, 1, 1_500), 10_000)

  admission.setEnabled(false, 1_500)
  assert.equal(admission.intervalMs(), 150)
  assert.equal(admission.snapshot(1_500).enabled, false)
  assert.equal(admission.snapshot(1_500).minIntervalMs, 150)
  assert.equal(admission.notBeforeMs, 11_500)
})
