import assert from 'node:assert/strict'
import test from 'node:test'
import { CLAN_SEASON_SCHEDULES } from '../../clan-season.js'
import { closeDb, getClanSeasonContext, initDb } from '../../db/index.js'
import { botText } from '../../i18n/index.js'
import { seasonText } from './stats.js'

test('/stats switches its recommended cap when the last morning window closes', () => {
  initDb(':memory:')
  try {
    const { stages, endsAt } = CLAN_SEASON_SCHEDULES[0]!
    const text = (sec: number) => seasonText(getClanSeasonContext(sec), sec, botText('en'))
    const week4 = stages[3]!.startsAt
    assert.equal(text(week4 + 7 * 3600 - 1), `week 3 · max BR 10.7 · max BR 9.7 <t:${week4 + 7 * 3600}:R>`)
    assert.equal(text(week4 + 7 * 3600), `week 4 · max BR 9.7 · max BR 8.7 <t:${stages[4]!.startsAt + 7 * 3600}:R>`)
    assert.match(text(stages[0]!.startsAt + 3 * 3600), /^week 1 · max BR 14.7 · /u)
    assert.equal(text(endsAt - 2 * 3600 - 1), `until the end of the season · max BR 4.7 · season ends <t:${endsAt}:R>`)
    assert.equal(text(endsAt - 2 * 3600), `between stages · season ends <t:${endsAt}:R>`)
    assert.equal(text(endsAt + 3 * 3600), `season ended <t:${endsAt}:R>`)
    const ru = seasonText(getClanSeasonContext(week4 + 15 * 3600), week4 + 15 * 3600, botText('ru'))
    assert.match(ru, /^неделя 4 · /u)
  } finally {
    closeDb()
  }
})
