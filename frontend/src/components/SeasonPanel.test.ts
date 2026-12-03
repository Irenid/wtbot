import { expect, it } from 'vitest'
import type { ClanSeasonContext } from '../api'
import { seasonParts } from './SeasonPanel'

it('uses the published rotation boundary even when the page was opened under the previous BR', () => {
  const start = Date.parse('2026-11-16T00:00:00Z') / 1000
  const week = 7 * 86_400
  const switchAt = start + week + 7 * 3600
  const old = { week: 3, startsAt: start, endsAt: start + week, maxBr: 10.7,
    recommendedFrom: start, recommendedUntil: switchAt }
  const next = { week: 4, startsAt: start + week, endsAt: start + 2 * week, maxBr: 9.7,
    recommendedFrom: switchAt, recommendedUntil: start + 2 * week - 2 * 3600 }
  const context: ClanSeasonContext = {
    season: { id: 'test', name: 'Test', startsAt: start, endsAt: next.endsAt, active: true },
    stages: [old, next], currentStage: old, stageSwitchDelaySec: 14 * 3600,
  }

  expect(seasonParts(context, switchAt - 1)?.stage).toContain('10.7')
  expect(seasonParts(context, switchAt)?.stage).toContain('9.7')
  expect(seasonParts(context, next.recommendedUntil)?.stage).not.toContain('9.7')
})
