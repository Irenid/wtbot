import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import {
  closeDb,
  findKnownPlayerMatches,
  getPlayerIdentityByWtUserId,
  initDb,
  saveClanRatingSnapshots,
} from '../db/index.js'
import { configureCharServiceForTests, setCharReadService } from '../parsers/sources/wt-char-service.js'
import { buildServer } from '../web/index.js'
import { PlayerStatsCoordinator } from './comparison.js'
import {
  batchSyncPlayerIdentities,
  parseExternalIdsResponse,
  parseUsersTerseInfoResponse,
  recoverUnreadScoutNicksViaChar,
} from './char-identity.js'
import { defaultWtUserIdLookupSteps, WtUserIdResolver } from './id-lookup.js'

beforeEach(() => {
  initDb(':memory:', { allowCreate: true })
  configureCharServiceForTests({ enabled: true, sessionFile: '', resetState: true })
})

afterEach(() => {
  configureCharServiceForTests({ enabled: null, sessionFile: null, resetState: true })
  closeDb()
})

test('parseUsersTerseInfoResponse merges repeated FAT BLK [stub, full] arrays cleanly', () => {
  const map = parseUsersTerseInfoResponse({
    '20264233': [
      { nick: '' },
      {
        nick: 'Phly',
        pilotIcon: 'cardicon_default',
        pilotId: 12,
        title: 'title_ace',
        clanTag: '=PHLY=',
        clanName: 'PhlySquad',
        background: 'bg_1',
        frame: 'frame_1',
        shcType: 'default',
      },
    ],
    '42950656': {
      nick: 'ConsolePilot@psn',
      title: 'title_test',
    },
  })

  assert.equal(map.size, 2)
  assert.deepEqual(map.get('20264233'), {
    wtUserId: '20264233',
    nick: 'Phly',
    pilotIcon: 'cardicon_default',
    pilotId: '12',
    title: 'title_ace',
    clanTag: '=PHLY=',
    clanName: 'PhlySquad',
    background: 'bg_1',
    frame: 'frame_1',
    shcType: 'default',
  })
  assert.equal(map.get('42950656')?.nick, 'ConsolePilot@psn')
})

test('parseExternalIdsResponse extracts PSN, Xbox, and Steam IDs', () => {
  assert.deepEqual(parseExternalIdsResponse({ p: 'PsnUser', x: 123456, s: '76561198000000001' }), {
    psn: 'PsnUser',
    xbox: '123456',
    steam: '76561198000000001',
  })
})

test('batchSyncPlayerIdentities, WtUserIdResolver.resolveBatch, and scout unread recovery use Nick Server + CHAR', async () => {
  setCharReadService({
    async charRead(action, target) {
      if (action === 'resolve_nicks') {
        const nicks = (target ?? '').split(',')
        const result: Record<string, number> = {}
        for (const nick of nicks) {
          if (nick === 'AlphaPilot') result[nick] = 1001
          if (nick === 'RenamedAce') result[nick] = 2002
        }
        return { status: 200, bytes: 32, format: 'JSON', data: { status: 'OK', result } }
      }
      if (action === 'cln_get_users_terse_info') {
        return {
          status: 200,
          bytes: 64,
          format: 'FAT BLK',
          data: {
            '1001': [{}, { nick: 'AlphaPilot', clanTag: '=ALP=' }],
            '2002': { nick: 'RenamedAce', title: 'hero' },
          },
        }
      }
      if (action === 'ano_get_external_ids') {
        return { status: 200, bytes: 32, format: 'FAT BLK', data: { s: '76561198111111111' } }
      }
      if (action === 'cln_find_users_by_external_id_list') {
        assert.equal(target, 'p/SonyAce')
        return { status: 200, bytes: 32, format: 'FAT BLK', data: { SonyAce: '3003' } }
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

  const synced = await batchSyncPlayerIdentities({ nicks: ['AlphaPilot'], fetchExternal: true, nowSec: 1_750_000_000 })
  assert.equal(synced.resolvedByNick.get('AlphaPilot'), '1001')
  assert.equal(synced.terseByUid.get('1001')?.clanTag, '=ALP=')
  assert.equal(synced.externalIdsByUid.get('1001')?.steam, '76561198111111111')
  assert.equal(getPlayerIdentityByWtUserId('1001')?.canonicalNick, 'AlphaPilot')

  saveClanRatingSnapshots('=TST=', [{ nick: 'RenamedAce', rating: 1500 }])
  const resolver = new WtUserIdResolver({ steps: defaultWtUserIdLookupSteps(false, false, true), log: () => undefined })
  const batch = await resolver.resolveBatch(['RenamedAce'])
  assert.deepEqual(batch.get('RenamedAce'), { status: 'found', wtUserId: '2002' })
  assert.ok(findKnownPlayerMatches('RenamedAce').some((m) => m.wtUserId === '2002'))

  const recovered = await recoverUnreadScoutNicksViaChar(['=TAG= RenamedAce', 'SonyAce@psn'])
  assert.deepEqual(recovered, [
    { index: 0, userId: '2002', nick: 'RenamedAce' },
    { index: 1, userId: '3003', nick: 'SonyAce@psn' },
  ])
})

test('GET /api/players/autocomplete merges local DB and cached anonymous companion search', async (t) => {
  saveClanRatingSnapshots('=AC=', [{ nick: 'PhlyLocal', rating: 1400 }])
  let fetchCount = 0
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    fetchCount += 1
    assert.match(String(url), /jzx_findUsersByNickPrefix/)
    return Response.json({
      '20264233': 'Phly',
      '159972557': 'PhlyDaily',
    })
  })

  const app = buildServer({
    getBotStatus: () => ({ online: true, tag: 'bot#1', guilds: 1, uptimeSec: 1 }),
    refreshVoice: async () => ({ players: 0, clans: 0 }),
    playerStats: new PlayerStatsCoordinator({ externalServices: [], externalSource: 'official-profile' }),
  })
  t.after(() => app.close())

  const res1 = await app.inject({
    method: 'GET',
    url: '/api/players/autocomplete?q=Phly&limit=5',
    headers: { host: '127.0.0.1:3000' },
  })
  assert.equal(res1.statusCode, 200)
  const body1 = res1.json() as { ok: boolean; results: Array<{ nick: string; source: string; wtUserId: string | null }> }
  assert.equal(body1.ok, true)
  assert.equal(body1.results.some((r) => r.nick === 'Phly' && r.source === 'companion' && r.wtUserId === '20264233'), true)
  assert.equal(body1.results.some((r) => r.nick === 'PhlyDaily' && r.source === 'companion'), true)

  // Second request hits 60 s prefix cache without another upstream fetch.
  const res2 = await app.inject({
    method: 'GET',
    url: '/api/players/autocomplete?q=phly&limit=5',
    headers: { host: '127.0.0.1:3000' },
  })
  assert.equal(res2.statusCode, 200)
  assert.equal(fetchCount, 1)
})
