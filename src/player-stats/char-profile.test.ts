import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import {
  closeDb,
  getPlatoonSetupAccountEvidence,
  initDb,
  savePlayerExternalSnapshot,
  savePlayerIdentity,
} from '../db/index.js'
import { configureCharServiceForTests, setCharReadService } from '../parsers/sources/wt-char-service.js'
import {
  CHAR_USERSTAT_PARSER_VERSION,
  CHAR_USERSTAT_SOURCE,
  normalizeCharUserstat,
  playerLevelFromExp,
} from './char-userstat-normalizer.js'
import {
  CharProfileProvider,
  fetchExactPlayerLeaderboard,
  fetchGlobalLeaderboardPage,
  parseExactLeaderboardJson,
} from './providers/char-profile.js'

beforeEach(() => {
  initDb(':memory:', { allowCreate: true })
  configureCharServiceForTests({ enabled: true, sessionFile: '', resetState: true })
})

afterEach(() => {
  configureCharServiceForTests({ enabled: null, sessionFile: null, resetState: true })
  closeDb()
})

test('playerLevelFromExp matches exact cmn_get_config_bin rank thresholds from 1 to 100', () => {
  assert.equal(playerLevelFromExp(0), 1)
  assert.equal(playerLevelFromExp(499), 1)
  assert.equal(playerLevelFromExp(500), 1)
  assert.equal(playerLevelFromExp(1800), 2)
  assert.equal(playerLevelFromExp(245_600), 10)
  assert.equal(playerLevelFromExp(14_243_100), 99)
  assert.equal(playerLevelFromExp(14_482_500), 100)
  assert.equal(playerLevelFromExp(71_835_099), 100)
})

test('normalizeCharUserstat extracts totals, realistic class respawns, vehicles, countries, and exact ranks', () => {
  const payload = {
    userid: 2592398,
    nick: 'MaestroTrumpeter',
    exp: 71_835_099,
    title: 'title_the_old_guard',
    registerDay: 1_361_271_796,
    lastDay: 1_796_590_800,
    unitsPerCountry: {
      country_usa: { numUnits: 95, numEliteUnits: 42 },
      country_ussr: { numUnits: 120, numEliteUnits: 60 },
    },
    aircrafts: {
      country_usa: { us_m1a1_abrams: 1, f_16c_block_50: 1 },
    },
    summary: {
      pvp_played: {
        arcade: {
          missionsComplete: 100,
          victories: 60,
          fighter: { timePlayed: 5000, air_kills: 80, ground_kills: 10, naval_kills: 0, respawns: 110 },
        },
        realistic: {
          missionsComplete: 500,
          victories: 310,
          fighter: { timePlayed: 20000, air_kills: 200, ground_kills: 15, naval_kills: 0, respawns: 180 },
          tank: { timePlayed: 40000, air_kills: 5, ground_kills: 450, naval_kills: 0, respawns: 320 },
          SPAA: { timePlayed: 8000, air_kills: 40, ground_kills: 12, naval_kills: 0, respawns: 60 },
        },
        hardcore: {
          missionsComplete: 10,
          victories: 4,
          fighter: { timePlayed: 1500, air_kills: 9, ground_kills: 0, naval_kills: 0, respawns: 12 },
        },
      },
    },
    userstat: {
      arcade: { total: { bf_109: { flyouts: 5, victories: 3, defeats: 2, deaths: 4, air_kills: 7 } } },
      historical: { total: { us_m1a1_abrams: { flyouts: 120, victories: 75, defeats: 45, deaths: 80, ground_kills: 210 } } },
      simulation: { total: { f_16c_block_50: { flyouts: 3, victories: 2, defeats: 1, deaths: 1, air_kills: 4 } } },
    },
    leaderboard: {
      historical: {
        value_total: {
          deaths: { value_total: 16458, idx: 10000 },
          each_player_victories: { value_total: 5917, idx: 197851 },
          victories_battles: { value_total: 0.5769, idx: 50000 },
        },
      },
    },
  }

  const normalized = normalizeCharUserstat('2592398', payload)
  assert.equal(normalized.wtUserId, '2592398')
  assert.equal(normalized.nick, 'MaestroTrumpeter')
  assert.deepEqual(normalized.ownedVehicles, ['f_16c_block_50', 'us_m1a1_abrams'])
  assert.equal(normalized.stats.account?.level, 100)
  assert.equal(normalized.stats.account?.title, 'title_the_old_guard')
  assert.equal(normalized.stats.account?.registeredAt, 1_361_271_796)
  assert.equal(normalized.stats.account?.ranks.find((r) => r.mode === 'historical' && r.metric === 'victories')?.place, 197852)

  const aggregate = normalized.stats.totals[0]!
  assert.equal(aggregate.mode, null)
  assert.equal(aggregate.battles, 610)
  assert.equal(aggregate.victories, 374)
  assert.equal(aggregate.defeats, 236)
  assert.equal(aggregate.deaths, 16458)

  assert.equal(normalized.stats.vehicles.find((v) => v.mode === 'realistic' && v.vehicleId === 'us_m1a1_abrams')?.groundKills, 210)
  assert.equal(normalized.stats.vehicles.find((v) => v.mode === 'simulator' && v.vehicleId === 'f_16c_block_50')?.airKills, 4)
  assert.deepEqual(normalized.stats.countries, [
    { country: 'USA', vehicles: 95, eliteVehicles: 42, medals: null },
    { country: 'USSR', vehicles: 120, eliteVehicles: 60, medals: null },
  ])

  // Confirm DB platoon setup evidence reads char-userstat snapshots and respawns cleanly.
  const identity = savePlayerIdentity({ wtUserId: '2592398', canonicalNick: 'MaestroTrumpeter', platform: null })
  savePlayerExternalSnapshot({
    identityId: identity.id,
    source: CHAR_USERSTAT_SOURCE,
    sourcePlayerId: '2592398',
    nick: 'MaestroTrumpeter',
    status: 'ok',
    fetchedAt: 1_796_590_900,
    sourceUpdatedAt: normalized.sourceUpdatedAt,
    parserVersion: CHAR_USERSTAT_PARSER_VERSION,
    error: null,
    rawJson: '{}',
    normalized: normalized.stats,
  })
  const evidence = getPlatoonSetupAccountEvidence(['2592398'], 1_796_591_000).get('2592398')
  assert.ok(evidence)
  assert.deepEqual(evidence.respawns, { air: 180, spaa: 60, tank: 320 })
  assert.equal(evidence.realisticVehicles.includes('us_m1a1_abrams'), true)
})

test('CharProfileProvider fetches and normalizes userstat, and exact leaderboard wrappers parse unrounded JSON', async () => {
  const provider = new CharProfileProvider({
    now: () => 1_796_600_000,
    resolveNick: async (nick) => (nick === 'BrowserFree' ? '42' : null),
    fetchUserstat: async () => ({
      userid: 42,
      nick: 'BrowserFree',
      exp: 245_600,
      summary: { pvp_played: { realistic: { missionsComplete: 50, victories: 30 } } },
      userstat: { historical: { total: { us_m4a1: { flyouts: 20, victories: 12, defeats: 8 } } } },
    }),
  })
  const refs = await provider.resolvePlayer('BrowserFree')
  assert.equal(refs.length, 1)
  assert.equal(refs[0]?.wtUserId, '42')

  const res = await provider.fetchPlayerStats(refs[0]!)
  assert.equal(res.status, 'ok')
  assert.ok(res.normalized)
  assert.ok(res.rawJson)
  assert.equal(res.normalized.account?.level, 10)
  assert.equal(res.normalized.vehicles[0]?.vehicleId, 'us_m4a1')

  setCharReadService({
    async charRead(action) {
      if (action === 'ano_get_leaderboard_json' || action === 'cln_get_leaderboard_json') {
        return {
          status: 200,
          bytes: 200,
          format: 'JSON',
          data: {
            MaestroTrumpeter: {
              self: true,
              idx: 197851,
              _id: 2592398,
              name: 'MaestroTrumpeter',
              $: { total: 4084874 },
              each_player_victories: { value_total: 5917 },
              each_player_session: { value_total: 10255 },
              victories_battles: { value_total: 0.5769868493 },
              score: { value_total: 13724070 },
              deaths: { value_total: 16458 },
              air_kills: { value_total: 9066 },
              ground_kills: { value_total: 18722 },
            },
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

  const exact = await fetchExactPlayerLeaderboard('2592398', 'historical', 'each_player_victories')
  assert.equal(exact?.place, 197852)
  assert.equal(exact?.victories, 5917)
  assert.equal(exact?.tableTotal, 4084874)

  const page = await fetchGlobalLeaderboardPage('historical', 'each_player_victories', 0, 10)
  assert.equal(page.endOfList, false)
  assert.equal(page.rows[0]?.wtUserId, '2592398')

  assert.deepEqual(parseExactLeaderboardJson({ endOfList: true }), { rows: [], endOfList: true })
})
