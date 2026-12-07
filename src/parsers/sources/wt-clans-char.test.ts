import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import {
  closeDb,
  getClanIdByTag,
  getClanLogEvents,
  getClanNameByTag,
  getClanRatingsWithDelta,
  initDb,
  saveClanLeaderboard,
  saveClanLogEvents,
} from '../../db/index.js'
import { fetchRatingsForTags, lookupUnknownClanTags, resetClanInfoState, setClanTagLookup } from '../../wrpl/clan-info.js'
import { configureCharServiceForTests, setCharReadService } from './wt-char-service.js'
import {
  CHAR_CLAN_ROLES,
  parseCharClanFindResponse,
  parseCharClanLogResponse,
  parseCharClanRosterResponse,
  parseCharClansShortInfoResponse,
  parseCharLeaderboardResponse,
} from './wt-clans-char.js'

beforeEach(() => {
  initDb(':memory:', { allowCreate: true })
  resetClanInfoState({ wait: async () => undefined, defer: () => undefined })
  configureCharServiceForTests({ enabled: true, sessionFile: '', resetState: true })
})

afterEach(() => {
  configureCharServiceForTests({ enabled: null, sessionFile: null, resetState: true })
  closeDb()
})

test('parseCharLeaderboardResponse decodes CHAR FAT BLK leaderboard rows, Unix seconds, and single-item rewards', () => {
  const payload = {
    clan: [
      {
        _id: '1142577',
        tag: '=AVR=',
        name: 'Avrora',
        pos: 0,
        members_cnt: 128,
        cdate: 1620000000,
        region: 'EU',
        type: 'normal',
        slogan: '<b>Hello</b>',
        status: 'open',
        autoaccept: false,
        lastPaidTag: 'AVR',
        currentTagRegalia: 'place1',
        astat: {
          dr_era5_hist: 32450,
          battles_hist: 910,
          wins_hist: 700,
          akills_hist: 1200,
          gkills_hist: 2400,
          deaths_hist: 800,
          ftime_hist: 50000,
          activity: 256000,
        },
        clanSeasonRatingRewards: {
          seasonId: 91,
          seasonStartTimestamp: 1790000000,
          seasonEndTimestamp: 1795000000,
        },
        clanBestRewards: { seasonName: 'seasonId90_hist', title: 'place1@historical' },
        clanRewardLog: {
          seasonId90_hist: { titles: 'place1@historical' },
          seasonId89_hist: { titles: ['place2@historical', 'top10@historical'] },
        },
      },
    ],
  }

  const page = parseCharLeaderboardResponse(payload, 0)
  assert.equal(page.size, 1)
  assert.equal(page.hasActive, true)
  assert.deepEqual(page.season, { seasonId: 91, startsAt: 1790000000, endsAt: 1795000001 })
  const clan = page.clans[0]!
  assert.equal(clan.clanId, 1142577)
  assert.equal(clan.position, 1)
  assert.equal(clan.rating, 32450)
  assert.equal(clan.foundedAt, 1620000000)
  assert.equal(clan.slogan, 'Hello')
  assert.deepEqual(clan.rewards, {
    best: [[90, 'place1@historical']],
    log: [
      [90, ['place1@historical']],
      [89, ['place2@historical', 'top10@historical']],
    ],
  })
})

test('parseCharClanRosterResponse maps verified role enum, float PSR, activity, and single-member objects', () => {
  assert.deepEqual(CHAR_CLAN_ROLES, {
    1: 'Commander',
    5: 'Deputy',
    2: 'Officer',
    6: 'Sergeant',
    3: 'Private',
  })

  const payload = {
    _id: '1142577',
    tag: '=AVR=',
    name: 'Avrora',
    members: [
      { uid: '101', nick: 'Cmdr', date: 1700000000, role: 1, platform: 'pc', max_unit_rank: 8 },
      { uid: '102', nick: 'Dep', date: 1700000100, role: 5, platform: 'psn', max_unit_rank: 7 },
      { uid: '103', nick: 'Sgt', date: 1700000200, role: 6, platform: 'pc', max_unit_rank: 6 },
    ],
    member_ratings: {
      '101': { dr_era5_hist: 2150.6 },
      '102': { dr_era5_hist: 1999.2 },
    },
    activity: {
      '101': { cur: 360, total: 5000 },
      '102': { activity: 280 },
    },
  }

  const parsed = parseCharClanRosterResponse(payload)
  assert.equal(parsed.clan?.clanId, 1142577)
  assert.equal(parsed.members.length, 3)
  assert.deepEqual(parsed.members[0], {
    uid: '101',
    nick: 'Cmdr',
    rating: 2151,
    activity: 360,
    role: 'Commander',
    joinedAt: 1700000000,
    platform: 'pc',
    maxUnitRank: 8,
  })
  assert.equal(parsed.members[1]?.role, 'Deputy')
  assert.equal(parsed.members[1]?.rating, 1999)
  assert.equal(parsed.members[2]?.role, 'Sergeant')
  assert.equal(parsed.members[2]?.rating, 0)
})

test('parseCharClansShortInfoResponse, parseCharClanLogResponse, and parseCharClanFindResponse handle FAT BLK shapes', () => {
  const shortCards = parseCharClansShortInfoResponse({
    '0': { _id: '10', tag: '[ONE]', name: 'One', astat: { dr_era5_hist: 1500 } },
    '1': { _id: '20', tag: '[TWO]', name: 'Two', astat: { dr_era5_hist: 900 } },
  })
  assert.deepEqual(shortCards.map((c) => [c.clanId, c.tag, c.rating]), [
    [10, '[ONE]', 1500],
    [20, '[TWO]', 900],
  ])

  const log = parseCharClanLogResponse({
    lastMark: '42',
    log: { time: 1750000000, ev: 'info', tag: '[NEW]', name: 'Renamed', uId: 555, uN: 'Boss' },
  })
  assert.equal(log.lastMark, '42')
  assert.deepEqual(log.events, [
    { eventTime: 1750000000, eventType: 'info', tag: '[NEW]', name: 'Renamed', actorUid: '555', actorNick: 'Boss' },
  ])

  saveClanLogEvents(10, log.events)
  assert.equal(getClanLogEvents(10).length, 1)

  const found = parseCharClanFindResponse({
    clan: { _id: '77', tag: '=FOO=', name: 'Foo Squad', astat: { dr_era5_hist: 1200 } },
  })
  assert.equal(found[0]?.clanId, 77)
})

test('clan-info uses CHAR cln_clan_get and cln_clan_find_by_prefix before web fallbacks', async () => {
  const calls: Array<{ action: string; target: string | undefined }> = []
  setCharReadService({
    async charRead(action, target) {
      calls.push({ action, target })
      if (action === 'cln_clan_find_by_prefix') {
        return {
          status: 200,
          bytes: 100,
          format: 'FAT BLK',
          data: {
            clan: { _id: '888', tag: '=NEW=', name: 'NewSquad', astat: { dr_era5_hist: 1800 } },
          },
        }
      }
      if (action === 'cln_clan_get') {
        return {
          status: 200,
          bytes: 100,
          format: 'FAT BLK',
          data: {
            _id: '888',
            tag: '=NEW=',
            name: 'NewSquad',
            members: { uid: '9001', nick: 'Ace', date: 1700000000, role: 1 },
            member_ratings: { '9001': { dr_era5_hist: 2222 } },
          },
        }
      }
      throw new Error(`Unexpected action ${action}`)
    },
    charStatus: () => ({
      enabled: true,
      configured: true,
      ready: true,
      expiresAt: '2030-01-01T00:00:00.000Z',
      lastRefreshAt: null,
      lastError: null,
      authBackoffUntil: null,
    }),
  })

  let fullCrawls = 0
  setClanTagLookup(async () => { fullCrawls += 1 })
  await lookupUnknownClanTags(['=NEW='])
  assert.equal(fullCrawls, 0)
  assert.equal(getClanNameByTag('=NEW='), 'NewSquad')
  assert.equal(getClanIdByTag('=NEW='), 888)

  const ratings = await fetchRatingsForTags(['=NEW='], { force: true })
  assert.equal(ratings.get('Ace')?.rating, 2222)
  assert.equal(getClanRatingsWithDelta('=NEW=').get('Ace')?.rating, 2222)
  assert.deepEqual(calls, [
    { action: 'cln_clan_find_by_prefix', target: 'tag:new' },
    { action: 'cln_clan_get', target: '888' },
  ])

  // Confirm zero-rated lookup also saves clan_id cleanly via saveClanLeaderboard
  saveClanLeaderboard([{ tag: '=ZERO=', name: 'Zero', rating: null, position: null, members: null, battles: null, wins: null, clanId: 999 }], 1750000000)
  assert.equal(getClanIdByTag('=ZERO='), 999)
})
