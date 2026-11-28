import assert from 'node:assert/strict'
import test from 'node:test'
import { fitSetupRoleMix, MAX_ROLE_MIX_ADJUSTMENT, setupRoleMixKey } from './setup-role-mix.js'

test('role interactions use different mixes over multiple squadrons and days', () => {
  const favored = setupRoleMixKey(3, 1)
  const alternative = setupRoleMixKey(3, 0)
  const rows = Array.from({ length: 240 }, (_, i) => {
    const reverse = i % 2 === 1
    const favoredWon = i % 8 < 6
    return {
      first: reverse ? alternative : favored, second: reverse ? favored : alternative,
      firstClan: Math.floor(i / 2) % 23, secondClan: (Math.floor(i / 2) + 8) % 23,
      start: 86_400 * Math.floor(i / 40), won: Number(reverse ? !favoredWon : favoredWon),
      baselineLogit: 0, opposition: 0, weight: 1,
    }
  })
  const fit = fitSetupRoleMix(rows, 1)
  assert.ok(fit[favored]! > 0 && fit[favored]! <= MAX_ROLE_MIX_ADJUSTMENT)
  assert.equal(fit[favored], -fit[alternative]!)
  assert.equal(fit[setupRoleMixKey(1, 0)], 0)
  assert.ok(fitSetupRoleMix(rows.map(row => ({ ...row, firstClan: 1, secondClan: 2 })), 1).every(value => value === 0))
  assert.ok(fitSetupRoleMix(rows.map(row => ({ ...row, second: row.first })), 1).every(value => value === 0))
})
