import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, test, type TestContext } from 'node:test'
import { parseBbf3 } from '../../wrpl/blk-bbf3.js'
import { BLK_ORDER, parseBlk } from '../../wrpl/blk.js'
import { CharReadError, prepareCharRead, readChar } from './wt-char-read.js'
import { acquireCharSession, readCharSession, type CharSession } from './wt-char-session.js'
import { readPublicWt } from './wt-public-read.js'
import { resetWtTransportState } from './wt-request.js'

const userId = '12345'
const now = Math.floor(Date.now() / 1000)
const emptyFatBlk = Uint8Array.of(1, 0, 1, 0, 0, 0, 0, 0)

beforeEach(() => {
  resetWtTransportState()
})

function fixtureToken(expiresAt: number, uid = userId): string {
  const claims = Buffer.from(JSON.stringify({ uid, exp: expiresAt })).toString('base64url')
  return `fixture.${claims}.signature`
}

async function fixture(t: TestContext, expiresAt: number): Promise<{ file: string; jwt: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'wt-char-session-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'session.json')
  const jwt = fixtureToken(expiresAt)
  await writeFile(file, JSON.stringify({ version: 1, userId, jwt }), { mode: 0o600 })
  return { file, jwt }
}

function unexpectedLogin(): never {
  throw new Error('The saved session should avoid an interactive login')
}

test('CHAR session survives a new client without contacting SSO while fresh', async (t) => {
  const { file, jwt } = await fixture(t, now + 3600)
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('The fresh session should avoid a network request')
  })

  const result = await acquireCharSession({ file, openLogin: unexpectedLogin })
  assert.equal(result.source, 'cached')
  assert.equal(result.session.jwt, jwt)
  assert.equal(fetch.mock.callCount(), 0)
})

test('CHAR session refresh updates the owner-only file and is reused', async (t) => {
  const { file, jwt } = await fixture(t, now + 10)
  const renewed = fixtureToken(now + 3600)
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(url, 'https://login.gaijin.net/api/permissions/refreshJwt')
    assert.ok(init)
    assert.equal(init.method, 'POST')
    assert.equal(init.body, JSON.stringify({ jwt }))
    return Response.json({ status: 'OK', jwt: renewed })
  })

  const first = await acquireCharSession({ file, openLogin: unexpectedLogin })
  assert.equal(first.source, 'refreshed')
  assert.equal((await readCharSession(file))?.jwt, renewed)
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)
  const second = await acquireCharSession({ file, openLogin: unexpectedLogin })
  assert.equal(second.source, 'cached')
  assert.equal(fetch.mock.callCount(), 1)
})

test('CHAR refresh keeps a usable session when the returned account differs', async (t) => {
  const { file, jwt } = await fixture(t, now + 100)
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    status: 'OK', jwt: fixtureToken(now + 3600, '54321'),
  }))

  const result = await acquireCharSession({ file, openLogin: unexpectedLogin })
  assert.equal(result.source, 'cached')
  assert.equal((await readCharSession(file))?.jwt, jwt)
})

test('CHAR reads share the refresh of a locally fresh token rejected by the server', async (t) => {
  const { file, jwt } = await fixture(t, now + 3600)
  const renewed = fixtureToken(now + 7200)
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    assert.equal(init?.body, JSON.stringify({ jwt }))
    return Response.json({ status: 'OK', jwt: renewed })
  })

  const options = { file, openLogin: unexpectedLogin, rejectedJwt: jwt }
  const results = await Promise.all([acquireCharSession(options), acquireCharSession(options)])
  assert.deepEqual(results.map(({ session }) => session.jwt), [renewed, renewed])
  assert.equal(fetch.mock.callCount(), 1)
})

test('CHAR refresh reports reauthentication for a non-JSON authentication denial', async (t) => {
  const { file, jwt } = await fixture(t, now + 3600)
  t.mock.method(globalThis, 'fetch', async () => new Response('Unauthorized', { status: 401 }))

  await assert.rejects(acquireCharSession({ file, openLogin: unexpectedLogin, mode: 'refresh' }), /Run wt:char -- login/)
  assert.equal((await readCharSession(file))?.jwt, jwt)
})

const session: CharSession = { userId, jwt: fixtureToken(now + 3600), expiresAt: now + 3600 }

test('short squadron cards use the working FAT body and CHAR errors are checked inside HTTP 200', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    assert.match(String(url), /\/char$/)
    assert.ok(init)
    assert.equal(init.method, 'POST')
    assert.ok(init.body instanceof Uint8Array)
    assert.equal(parseBlk(Buffer.from(init.body))['clanId'], '54321')
    return Response.json({ result: { success: false, error: 'NO_DATA_RECEIVED' } })
  })

  await assert.rejects(readChar('cln_clans_list_get_short_info', session, '54321'), (error: unknown) =>
    error instanceof CharReadError && error.status === 200 && error.code === 'NO_DATA_RECEIVED')
})

test('short squadron cards accept multiple comma-separated squadron IDs in one FAT BLK', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    assert.ok(init?.body instanceof Uint8Array)
    assert.deepEqual(parseBlk(Buffer.from(init.body))['clanId'], ['111', '222'])
    return new Response(emptyFatBlk)
  })

  assert.equal((await readChar('cln_clans_list_get_short_info', session, '111,222')).format, 'FAT BLK')
})

test('ano_get_bin, ano_get_external_ids, and cln_get_users_terse_info accept foreign player IDs', async (t) => {
  const seen: Array<{ action: string | null; userId: string | null; usersList: string | null }> = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    seen.push({
      action: headers.get('action'),
      userId: headers.get('userId'),
      usersList: headers.get('usersList'),
    })
    return new Response(emptyFatBlk)
  })

  await readChar('ano_get_bin', session, '20264233')
  resetWtTransportState()
  await readChar('ano_get_external_ids', session, '42950656')
  resetWtTransportState()
  await readChar('cln_get_users_terse_info', session, '20264233,32595977')
  resetWtTransportState()
  await readChar('cln_get_users_terse_info', session)

  assert.deepEqual(seen, [
    { action: 'ano_get_bin', userId: '20264233', usersList: null },
    { action: 'ano_get_external_ids', userId: '42950656', usersList: null },
    { action: 'cln_get_users_terse_info', userId: null, usersList: '20264233;32595977' },
    { action: 'cln_get_users_terse_info', userId: null, usersList: userId },
  ])
})

test('squadron log encodes _id, count, events, and optional last marker as a FAT BLK', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.match(url, /\/char$/)
    assert.equal(new Headers(init?.headers).get('action'), 'cln_clan_get_log')
    assert.ok(init?.body instanceof Uint8Array)
    const blk = parseBlk(Buffer.from(init.body))
    assert.equal(blk['_id'], 1142577)
    assert.equal(blk['count'], 15)
    assert.equal(blk['events'], 'create;info')
    assert.equal(blk['last'], 999)
    return new Response(emptyFatBlk)
  })

  assert.equal((await readChar('cln_clan_get_log', session, '1142577/15/999')).format, 'FAT BLK')
  assert.throws(() => prepareCharRead('cln_clan_get_log', '1142577/101'), /between 1 and 100/)
})

test('squadron leaderboard supports start,count up to 200 and validates bounds', async (t) => {
  assert.throws(() => prepareCharRead('cln_clan_get_leaderboard', '0,201'), /between 1 and 200/)
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('start'), '20')
    assert.equal(headers.get('count'), '200')
    return new Response(emptyFatBlk)
  })

  assert.equal((await readChar('cln_clan_get_leaderboard', session, '20,200')).status, 200)
})

test('cmn_get_config_bin allows verified live configs and rejects unknown names', async (t) => {
  assert.throws(() => prepareCharRead('cmn_get_config_bin', 'unknown_cfg'), /Unsupported config name/)
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get('configname'), 'wpcost')
    return new Response(emptyFatBlk)
  })

  assert.equal((await readChar('cmn_get_config_bin', session, 'wpcost')).format, 'FAT BLK')
})

test('initial metadata sends the PC platform and an empty FAT block', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.match(url, /\/char$/)
    assert.equal(init?.method, 'POST')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('action'), 'cln_get_initial_meta')
    assert.equal(headers.get('platform'), 'PC')
    assert.equal(headers.get('platform_id'), '2')
    assert.equal(headers.get('content-type'), 'application/octet-stream')
    assert.deepEqual(init?.body, emptyFatBlk)
    return new Response(emptyFatBlk)
  })

  assert.equal((await readChar('cln_get_initial_meta', session)).format, 'FAT BLK')
})

test('general storage sends account storage types and machineHash for machine settings', async (t) => {
  assert.throws(() => prepareCharRead('cln_get_general_blk', 'GBT_GENERAL_MACHINE_SETTINGS'), /40-hex-hash/)
  assert.throws(() => prepareCharRead('cln_get_general_blk', 'GBT_GENERAL_MACHINE_SETTINGS/not-hex'), /40-character hexadecimal/)
  const seen: Array<{ blkType: string | null; machineHash: string | null }> = []
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.match(url, /\/char$/)
    assert.equal(init?.method, 'POST')
    const headers = new Headers(init?.headers)
    seen.push({ blkType: headers.get('blkType'), machineHash: headers.get('machineHash') })
    assert.deepEqual(init?.body, emptyFatBlk)
    return new Response(emptyFatBlk)
  })

  const machineHash = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
  assert.equal((await readChar('cln_get_general_blk', session, 'GBT_GENERAL_STORAGE')).format, 'FAT BLK')
  resetWtTransportState()
  assert.equal((await readChar('cln_get_general_blk', session, `GBT_GENERAL_MACHINE_SETTINGS/${machineHash}`)).format, 'FAT BLK')
  assert.deepEqual(seen, [
    { blkType: 'GBT_GENERAL_STORAGE', machineHash: null },
    { blkType: 'GBT_GENERAL_MACHINE_SETTINGS', machineHash },
  ])
})

test('cln_find_users_by_external_id_list sends externalIdType and semicolon externalIdList headers', async (t) => {
  assert.throws(() => prepareCharRead('cln_find_users_by_external_id_list', 'psn/foo'), /type p \(PSN\)/)
  assert.throws(() => prepareCharRead('cln_find_users_by_external_id_list', 'p/'), /between 1 and 100/)
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.match(url, /\/char$/)
    assert.equal(init?.method, 'POST')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('action'), 'cln_find_users_by_external_id_list')
    assert.equal(headers.get('externalIdType'), 'p')
    assert.equal(headers.get('externalIdList'), 'ALPHA;BETA')
    assert.deepEqual(init?.body, emptyFatBlk)
    return new Response(emptyFatBlk)
  })

  assert.equal((await readChar('cln_find_users_by_external_id_list', session, 'p/ALPHA,BETA')).format, 'FAT BLK')
})

test('cln_get_events_leaderboard sends flat GET headers with TM_NONE defaults and validates options', async (t) => {
  assert.throws(() => prepareCharRead('cln_get_events_leaderboard', 'clan_duel/invalidField'), /Unsupported event leaderboard sortField/)
  assert.throws(() => prepareCharRead('cln_get_events_leaderboard', 'clan_duel/wins/0/10/maybe'), /true or false/)
  assert.throws(() => prepareCharRead('cln_get_events_leaderboard', 'clan_duel/wins/0/10/false/BAD_MODE'), /Unsupported event tournamentMode/)
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.match(url, /\/json$/)
    assert.equal(init?.method, 'GET')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('action'), 'cln_get_events_leaderboard')
    assert.equal(headers.get('event'), 'clan_duel')
    assert.equal(headers.get('sortField'), 'rating')
    assert.equal(headers.get('start'), '10')
    assert.equal(headers.get('count'), '25')
    assert.equal(headers.get('clan'), 'true')
    assert.equal(headers.get('tournamentMode'), 'TM_ELO_GROUP')
    assert.equal(headers.get('version'), '1')
    return new Response(emptyFatBlk)
  })

  assert.equal((await readChar('cln_get_events_leaderboard', session, 'clan_duel/rating/10/25/true/TM_ELO_GROUP')).format, 'FAT BLK')
})

test('cln_get_binary validates pack name and summarizes VROMFS responses without dumping raw binary', async (t) => {
  assert.throws(() => prepareCharRead('cln_get_binary', 'aces'), /regional or regional-lang/)
  const vromfs = Buffer.concat([Buffer.from('VRFs', 'latin1'), Buffer.alloc(24, 0x2a)])
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.match(url, /\/json$/)
    assert.equal(new Headers(init?.headers).get('name'), 'regional')
    return new Response(new Uint8Array(vromfs))
  })

  const result = await readChar('cln_get_binary', session, 'regional')
  assert.equal(result.format, 'VROMFS')
  assert.equal(result.bytes, vromfs.length)
  assert.equal((result.data as { magic: string; sha256: string }).magic, 'VRFs')
  assert.match((result.data as { magic: string; sha256: string }).sha256, /^[0-9a-f]{64}$/)
})

test('squadron searches with tag targets send tagPrefix and reject an empty tag locally', async (t) => {
  assert.throws(() => prepareCharRead('cln_clan_find_by_prefix', 'tag:'), /squadron prefix/)
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('tagPrefix'), 'Phly')
    assert.equal(headers.get('namePrefix'), null)
    return new Response(emptyFatBlk)
  })

  assert.equal((await readChar('cln_clan_find_by_prefix', session, 'tag:Phly')).status, 200)
})

test('global and World War leaderboard actions send JSON bodies with mode-derived appId', async (t) => {
  const requests: Array<{ action: string | null; appId: string | null; userId: string | null; body: unknown }> = []
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.match(url, /\/char$/)
    const headers = new Headers(init?.headers)
    requests.push({
      action: headers.get('action'),
      appId: headers.get('appId') ?? headers.get('appid'),
      userId: headers.get('userId'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    })
    return Response.json({ ok: true })
  })

  await readChar('cmn_get_global_leaderboard_modes_json', session, '1135')
  resetWtTransportState()
  await readChar('cln_get_leaderboard_json', session, 'ww_clans/rating/0/5/value_total')
  resetWtTransportState()
  await readChar('ano_get_leaderboard_json', session, '25457904/historical/each_player_victories/value_inhistory')

  assert.deepEqual(requests, [
    { action: 'cmn_get_global_leaderboard_modes_json', appId: '1135', userId: null, body: null },
    {
      action: 'cln_get_leaderboard_json',
      appId: '1135',
      userId: null,
      body: {
        valueType: 'value_total',
        resolveNick: true,
        gameMode: 'ww_clans',
        count: 5,
        category: 'rating',
        platformFilter: '',
        start: 0,
        table: 'season',
      },
    },
    {
      action: 'ano_get_leaderboard_json',
      appId: '0',
      userId: '25457904',
      body: {
        valueType: 'value_inhistory',
        resolveNick: true,
        gameMode: 'historical',
        count: 0,
        category: 'each_player_victories',
        platformFilter: '',
      },
    },
  ])
})

test('contacts, userstat, and inventory actions target their respective Gaijin proxy hosts', async (t) => {
  const calls: Array<{ url: string; action: string | null; appid: string | null; currency: string | null; body: unknown }> = []
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    calls.push({
      url,
      action: headers.get('action'),
      appid: headers.get('appid'),
      currency: headers.get('currency'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    })
    return Response.json({ response: { success: true, item_json: [] } })
  })

  await readChar('GetContacts', session)
  resetWtTransportState()
  await readChar('cln_find_users_by_nick_prefix_json', session, 'Phly')
  resetWtTransportState()
  await readChar('cln_get_allowed_to_be_added_to_contacts', session, '20264233')
  resetWtTransportState()
  await readChar('GetStats', session, '1231')
  resetWtTransportState()
  await readChar('GetInventory', session)
  resetWtTransportState()
  await readChar('GetItemPrices', session, 'WTS')

  assert.equal(calls[0]?.url, 'https://contact-proxy-01.gaijin.net/json')
  assert.deepEqual(calls[0]?.body, { jsonrpc: '2.0', id: 1, method: 'GetContacts', groups: ['warthunder'] })
  assert.deepEqual(calls[1]?.body, { nick: 'Phly', max_count: 50, ignore_case: true })
  assert.deepEqual(calls[2]?.body, { uids: ['20264233'] })
  assert.equal(calls[3]?.url, 'https://userstat-proxy-01.gaijin.net/char')
  assert.equal(calls[3]?.appid, '1231')
  assert.equal(calls[4]?.url, 'https://inventory-proxy-01.gaijin.net/char')
  assert.equal(calls[4]?.action, 'GetInventory')
  assert.equal(calls[5]?.currency, 'WTS')
})

test('cln_market_info strips marketUserToken and assetAPI, wallet, and nick-server verify responses', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    if (url === 'https://market-proxy.gaijin.net/web') {
      const form = new URLSearchParams(String(init?.body))
      assert.equal(form.get('token'), session.jwt)
      return Response.json({
        response: { success: true, marketFee: 0.05, marketUserToken: 'secret-token-should-not-leak' },
      })
    }
    if (url === 'https://market-proxy.gaijin.net/assetAPI') {
      const form = new URLSearchParams(String(init?.body))
      assert.equal(form.get('action'), 'GetAssetClassInfo')
      assert.equal(form.get('class_count'), '1')
      assert.equal(form.get('class_value0'), '1000859')
      return Response.json({ result: { success: true, asset: { name: 'IS-7' } } })
    }
    if (url === 'https://wallet.gaijin.net/GetBalance') {
      assert.equal(headers.get('authorization'), `BEARER ${session.jwt}`)
      return Response.json({ status: 'OK', user_id: 12345, balance: 0 })
    }
    if (url === 'https://nick-server.gaijin.net/public/resolve/nicks') {
      assert.equal(headers.get('authorization'), `Bearer ${session.jwt}`)
      assert.deepEqual(JSON.parse(String(init?.body)), { nicks: ['Phly', 'PhlyDaily'] })
      return Response.json({ status: 'OK', result: { Phly: 20264233, PhlyDaily: 159972557 } })
    }
    assert.equal(url, 'https://nick-server.gaijin.net/public/resolve/uids')
    assert.deepEqual(JSON.parse(String(init?.body)), { ids: [20264233, 159972557] })
    return Response.json({ status: 'OK', result: { '20264233': 'Phly', '159972557': 'PhlyDaily' } })
  })

  const info = await readChar('cln_market_info', session)
  assert.deepEqual(info.data, { response: { success: true, marketFee: 0.05 } })
  resetWtTransportState()
  const asset = await readChar('GetAssetClassInfo', session, '1000859')
  assert.equal(asset.status, 200)
  resetWtTransportState()
  const balance = await readChar('GetBalance', session)
  assert.deepEqual(balance.data, { status: 'OK', user_id: 12345, balance: 0 })
  resetWtTransportState()
  const byNick = await readChar('resolve_nicks', session, 'Phly,PhlyDaily')
  assert.deepEqual(byNick.data, { status: 'OK', result: { Phly: 20264233, PhlyDaily: 159972557 } })
  resetWtTransportState()
  const byUid = await readChar('resolve_uids', session, '20264233,159972557')
  assert.deepEqual(byUid.data, { status: 'OK', result: { '20264233': 'Phly', '159972557': 'PhlyDaily' } })
})

test('cmn_check_user_auth targets market-proxy /market and strips private mail field', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.equal(url, 'https://market-proxy.gaijin.net/market')
    const form = new URLSearchParams(String(init?.body))
    assert.equal(form.get('action'), 'cmn_check_user_auth')
    assert.equal(form.get('token'), session.jwt)
    return Response.json({
      userId: 12345,
      nick: 'Pilot',
      mail: 'private@example.test',
      country: 'DE',
      '2step': true,
      email_verified: true,
    })
  })

  const auth = await readChar('cmn_check_user_auth', session)
  assert.deepEqual(auth.data, {
    userId: 12345,
    nick: 'Pilot',
    country: 'DE',
    '2step': true,
    email_verified: true,
  })
})

function padWord(bytes: Buffer): Buffer {
  return Buffer.concat([bytes, Buffer.alloc((4 - bytes.length % 4) % 4)])
}

function bbf3Fixture(): Buffer {
  const names = ['label', 'vector', 'child', 'wide', 'active', '__proto__']
  const nameTable = padWord(Buffer.concat([
    Buffer.from([1, 0x40, names.length]), // One bucket gives successive IDs for colliding names.
    ...names.map(name => Buffer.from(`${String.fromCharCode(name.length)}${name}`)),
  ]))
  const stringPage = Buffer.concat([Buffer.of(0x80, 130), Buffer.from('x'.repeat(130))])
  const stringHeader = Buffer.alloc(5)
  stringHeader.writeUInt32LE(0x40000000 + stringPage.length)
  stringHeader[4] = 1
  const descriptors = [0x01000000, 0x07000001, 0x07000001, 0x0c000003, 0x89000004, 0x02000005]
  const tree = Buffer.alloc(4 + 4 * descriptors.length + 36 + 4)
  tree.writeUInt16LE(descriptors.length)
  tree.writeUInt16LE(1, 2)
  descriptors.forEach((value, index) => tree.writeUInt32LE(value, 4 + 4 * index))
  const fields = 4 + 4 * descriptors.length
  for (let index = 1; index <= 4; index++) tree.writeInt32LE(index, fields + 4 * index)
  tree.writeBigInt64LE(9223372036854775807n, fields + 20)
  tree.writeInt32LE(42, fields + 28)
  tree.writeUInt32LE(2, fields + 32)
  const contents = Buffer.concat([nameTable, padWord(Buffer.concat([stringHeader, stringPage])), tree])
  const header = Buffer.from([0, 0x42, 0x42, 0x46, 3, 0, 0x10, 0, 0, 0, 0, 0])
  header.writeUInt32LE(contents.length, 8)
  return Buffer.concat([header, contents])
}

test('CHAR metadata decodes BBF3 while preserving its raw bytes', async (t) => {
  const bytes = bbf3Fixture()
  t.mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array(bytes)))
  const result = await readChar('cln_get_meta_blk', session)
  const data = parseBbf3(bytes)

  assert.deepEqual(result, { status: 200, bytes: bytes.length, format: 'BBF3', data: { base64: bytes.toString('base64'), decoded: data } })
  assert.equal(data['label'], 'x'.repeat(130))
  assert.deepEqual(data['vector'], [[1, 2], [3, 4]])
  assert.equal(data['wide'], '9223372036854775807')
  assert.equal(data['active'], true)
  assert.equal(data['__proto__'], 42)
  assert.equal(Object.getPrototypeOf(data), Object.prototype)
  assert.deepEqual(data['child'], {})
  assert.deepEqual(data[BLK_ORDER], ['label', 'vector', 'vector', 'wide', 'active', '__proto__', 'child'])
  const truncated = Buffer.from(bytes.subarray(0, -1))
  truncated.writeUInt32LE(truncated.length - 12, 8)
  assert.throws(() => parseBbf3(truncated), /Truncated BBF3/)
})

test('a signed queue response returns metadata without exposing its credential', async (t) => {
  const jwt = fixtureToken(now + 45)
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('infoTypes'), 'playerInfo')
    assert.equal(headers.get('country'), null)
    return new Response(jwt)
  })

  const result = await readChar('cln_get_short_user_info_jwt', session)
  assert.deepEqual(result, { status: 200, bytes: Buffer.byteLength(jwt), format: 'JWT' })
})

test('CHAR news accepts the version-prefixed text returned by the client endpoint', async (t) => {
  const news = '0000000000000001"<PC|news|fixture>";"<en>";\r\n'
  t.mock.method(globalThis, 'fetch', async () => new Response(news))

  const result = await readChar('cln_get_news_ex', session)
  assert.deepEqual(result, { status: 200, bytes: Buffer.byteLength(news), format: 'text', data: news })
})

test('TSS reads use route-specific methods and selectors for anonymous JSON including array battle lists', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.equal(init?.headers, undefined)
    if (init?.method === 'POST') {
      assert.equal(url, 'https://tss.warthunder.com/functions.php')
      const body = String(init.body)
      if (body.includes('GetArraySwissData')) {
        assert.equal(body, 'action=GetArraySwissData&tournamentID=25923&id_group=2')
        return new Response(JSON.stringify({ status: 'OK', data: { GroupMatch: [] } }), {
          headers: { 'content-type': 'text/html' },
        })
      }
      if (body.includes('infoTeam')) {
        assert.equal(body, 'action=infoTeam&tournamentID=26534&teamID=1284163')
        return Response.json({ users_team: [{ userID: '1', nick: 'Alpha' }] })
      }
      assert.equal(body, 'action=rating_user&type=aircraft&page=2')
      return Response.json({ status: 'OK', data: { rating: { ab: [], rb: [], hb: [] } } })
    }
    if (url.includes('getListAllBattles')) {
      assert.equal(url, 'https://tss.warthunder.com/functions.php?action=getListAllBattles&tournamentID=26534&idMatch=940766&typeBracket=Winner')
      return Response.json([])
    }
    assert.equal(url, 'https://tss.warthunder.com/functions.php?action=DetailTournament&id=25923')
    return Response.json({ tournamentID: '25923', typeTournament: 'swiss' })
  })

  await assert.rejects(readPublicWt('DetailTournament', '25923/2'), /Invalid target/)
  assert.equal((await readPublicWt('DetailTournament', '25923')).status, 200)
  resetWtTransportState()
  assert.equal((await readPublicWt('GetArraySwissData', '25923/2')).format, 'JSON')
  resetWtTransportState()
  assert.equal((await readPublicWt('infoTeam', '26534/1284163')).status, 200)
  resetWtTransportState()
  assert.deepEqual((await readPublicWt('getListAllBattles', '26534/940766/Winner')).data, [])
  resetWtTransportState()
  assert.equal((await readPublicWt('rating_user', 'aircraft/2')).status, 200)
  assert.equal(fetch.mock.callCount(), 5)
})

test('public Steam, game version, dldata_info, and wallet_limits endpoints validate their responses', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.equal(init?.headers, undefined)
    if (url.includes('GetNumberOfCurrentPlayers')) return Response.json({ response: { result: 1, player_count: 0 } })
    if (url.includes('GetNewsForApp')) {
      assert.match(url, /count=3$/)
      return Response.json({ appnews: { appid: 236390, newsitems: [] } })
    }
    if (url.includes('get_version.php')) {
      assert.match(url, /tag=dev$/)
      return new Response('2.62.0.21\n')
    }
    if (url.includes('dldata.info')) {
      return new Response('decal:t="8d04832b"\nskin:t="4de3ec96"\n')
    }
    assert.equal(url, 'https://trade.gaijin.net/config/wallet_limits.json')
    return Response.json({ soft_limit: 2000, hard_limit: 2000, op_limit: 1800 })
  })

  assert.deepEqual((await readPublicWt('GetNumberOfCurrentPlayers')).data, { response: { result: 1, player_count: 0 } })
  assert.deepEqual((await readPublicWt('GetNewsForApp', '3')).data, { appnews: { appid: 236390, newsitems: [] } })
  assert.deepEqual((await readPublicWt('get_game_version', 'dev')).data, { tag: 'dev', version: '2.62.0.21' })
  assert.deepEqual((await readPublicWt('dldata_info')).data, { decal: '8d04832b', skin: '4de3ec96' })
  assert.deepEqual((await readPublicWt('wallet_limits')).data, { soft_limit: 2000, hard_limit: 2000, op_limit: 1800 })

  fetch.mock.mockImplementation(async () => Response.json({ response: { result: 2, player_count: 0 } }))
  await assert.rejects(readPublicWt('GetNumberOfCurrentPlayers'), /unexpected response/)
})

test('public patchnotes, store_item_info, Live.WT, forum, replay claim, and extra Steam endpoints validate contracts', async (t) => {
  const guid = '2A1BAB71-0847-4BF2-97FD-FB6339F29028'
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.includes('GetGlobalAchievementPercentagesForApp')) {
      return Response.json({ achievementpercentages: { achievements: [{ name: 'test', percent: '12.5' }] } })
    }
    if (url.includes('store.steampowered.com/api/appdetails')) {
      return Response.json({ '236390': { success: true, data: { name: 'War Thunder', dlc: [1478150] } } })
    }
    if (url === 'https://newsfeed.gap.gaijin.net/api/patchnotes/warthunder/ru/?platform=ps5') {
      return Response.json({ status: 200, result: [{ id: 470, version: '2.61.0.63' }] })
    }
    if (url === 'https://newsfeed.gap.gaijin.net/api/patchnotes/warthunder/en/470/?platform=pc') {
      return Response.json({ status: 200, result: { id: 470, title: 'Update 2.61.0.63' } })
    }
    if (url === 'https://api.gaijinent.com/item_info.php') {
      assert.equal(init?.method, 'POST')
      const form = new URLSearchParams(String(init?.body))
      assert.deepEqual(form.getAll('guids[]'), [guid])
      assert.equal(form.get('special'), '1')
      return Response.json({ status: 'OK', items: { [guid]: { item_id: '16113', shop_price: 79.99 } } })
    }
    if (url.startsWith('https://live.warthunder.com/api/feed/get_regular/')) {
      assert.match(url, /content=camouflage/)
      assert.match(url, /sort=downloads/)
      assert.match(url, /searchString=F-16/)
      return Response.json({ status: 'OK', data: { list: [{ id: 1 }] } })
    }
    if (url.startsWith('https://live.warthunder.com/api/feed/get_featured/')) {
      return Response.json({ status: 'OK', data: { list: [{ id: 2 }] } })
    }
    if (url === 'https://live.warthunder.com/api/feed/get_user/') {
      assert.equal(String(init?.body), 'user=141728341&content=camouflage&sort=rating&page=1')
      return Response.json({ status: 'OK', data: { list: [{ id: 3 }] } })
    }
    if (url === 'https://live.warthunder.com/api/comment/get_list/') {
      assert.equal(String(init?.body), 'postId=1251454&langGroup=1198447')
      return Response.json({ status: 'OK', data: { list: [], count: 0 } })
    }
    if (url === 'https://forum.warthunder.com/categories.json') {
      return Response.json({ category_list: { categories: [{ id: 7 }] } })
    }
    if (url === 'https://forum.warthunder.com/c/official-news-and-information/7.json?page=2') {
      return Response.json({ topic_list: { topics: [{ id: 364110 }] } })
    }
    if (url === 'https://forum.warthunder.com/t/364110.json') {
      return Response.json({ post_stream: { posts: [{ id: 1 }] } })
    }
    assert.equal(url, 'https://warthunder.com/en/api/replay/claim_categories')
    return Response.json({ '1': 'Unsportsmanlike conduct', '2': 'Restricted modifications' })
  })

  await assert.rejects(readPublicWt('store_item_info', 'not-a-uuid'), /Invalid Gaijin Store GUID/)
  await assert.rejects(readPublicWt('live_feed_regular', 'invalidType'), /Unsupported Live\.WT content type/)
  await assert.rejects(readPublicWt('get_patchnote', 'abc'), /patchnote ID/)

  assert.equal((await readPublicWt('GetGlobalAchievementPercentagesForApp')).status, 200)
  assert.equal((await readPublicWt('steam_app_details')).status, 200)
  assert.equal((await readPublicWt('get_patchnotes', 'ru/ps5')).status, 200)
  assert.equal((await readPublicWt('get_patchnote', '470')).status, 200)
  assert.equal((await readPublicWt('store_item_info', guid)).status, 200)
  resetWtTransportState()
  assert.equal((await readPublicWt('live_feed_regular', 'camouflage/downloads/0/5/F-16')).status, 200)
  resetWtTransportState()
  assert.equal((await readPublicWt('live_feed_featured', 'all/0/5')).status, 200)
  resetWtTransportState()
  assert.equal((await readPublicWt('live_feed_user', '141728341/camouflage/rating/1')).status, 200)
  resetWtTransportState()
  assert.equal((await readPublicWt('live_comments', '1251454/1198447')).status, 200)
  resetWtTransportState()
  assert.equal((await readPublicWt('forum_categories')).status, 200)
  resetWtTransportState()
  assert.equal((await readPublicWt('forum_news', '2')).status, 200)
  resetWtTransportState()
  assert.equal((await readPublicWt('forum_topic', '364110')).status, 200)
  resetWtTransportState()
  assert.equal((await readPublicWt('replay_claim_categories')).status, 200)
  assert.equal(fetch.mock.callCount(), 13)
})
