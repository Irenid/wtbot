import assert from 'node:assert/strict'
import test from 'node:test'
import {
  fetchPlayerProfileHtml,
  parsePlayerProfilePageHtml,
  PlayerHttpError,
  PlayerNotFoundError,
  PlayerSchemaError,
} from './wt-player.js'
import { resetWtTransportState } from './wt-request.js'

const page = (body: string): string => `<!doctype html><html><body>${body}</body></html>`

test('a profile page yields the nickname shown by the site', () => {
  const parsed = parsePlayerProfilePageHtml(
    page('<div class="user-profile"><div class="user-profile__data-nick">ТУМ4Н</div></div>'),
    'ТУМ4Н',
  )
  assert.equal(parsed.profile.nickname, 'ТУМ4Н')
})

test('only the site saying "not found" makes a profile not found', () => {
  assert.throws(
    () => parsePlayerProfilePageHtml(page('<div class="user-profile"><h1>Player not found</h1></div>'), 'Ghost'),
    PlayerNotFoundError,
  )
  assert.throws(
    () => parsePlayerProfilePageHtml(page('<div class="user-profile"></div><p>Игрок не найден</p>'), 'Ghost'),
    PlayerNotFoundError,
  )
  assert.throws(() => parsePlayerProfilePageHtml(page('<p>User not found</p>'), 'Ghost'), PlayerNotFoundError)
})

test('a profile block without a nickname is a schema error, not a missing player', () => {
  assert.throws(
    () => parsePlayerProfilePageHtml(page('<div class="user-profile"><ul><li>Level 100</li></ul></div>'), 'Venukbr'),
    PlayerSchemaError,
  )
})

test('ordinary sign-in navigation does not mask a missing profile or unknown markup', () => {
  const nav = '<nav><a href="/ru/login">Войти</a></nav>'
  assert.throws(
    () => parsePlayerProfilePageHtml(page(`${nav}<p>Игрок не найден</p>`), 'Ghost'),
    PlayerNotFoundError,
  )
  assert.throws(
    () => parsePlayerProfilePageHtml(page(`${nav}<script>const text = "Player not found"</script>`), 'Ghost'),
    PlayerSchemaError,
  )
})

test('the nickname link supplies the exact spelling even if the row has another label', () => {
  const parsed = parsePlayerProfilePageHtml(page(`
    <div class="user-profile"><ul>
      <li class="user-profile__data-nick"><span>Игрок</span><a>Хвойник</a></li>
      <li>Уровень 100</li><li>Дата регистрации 03.03.2019</li>
    </ul></div>`), 'хвойник')
  assert.equal(parsed.profile.nickname, 'Хвойник')
  assert.equal(parsed.profile.level, 100)
  assert.equal(parsed.profile.registrationDate, '03.03.2019')
})

test('the official profile retries a miss in Russian with the same exact Cyrillic nickname', async (t) => {
  resetWtTransportState({ waitSlot: async () => undefined, browserEnabled: () => false })
  t.after(() => resetWtTransportState())
  const requested: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: URL) => {
    requested.push(input.pathname)
    assert.equal(input.searchParams.get('nick'), 'Хвойник')
    return input.pathname.startsWith('/en/')
      ? new Response(null, { status: 404 })
      : new Response(page('<div class="user-profile"><h1>Хвойник</h1></div>'), {
        headers: { 'Content-Type': 'text/html' },
      })
  })

  const result = await fetchPlayerProfileHtml('Хвойник')
  assert.equal(result.parsed?.profile.nickname, 'Хвойник')
  assert.equal(new URL(result.url).pathname, '/ru/community/userinfo/')
  assert.deepEqual(requested, ['/en/community/userinfo/', '/ru/community/userinfo/'])
})

test('unreadable markup is still a schema error when the other locale reports a miss', async (t) => {
  resetWtTransportState({ waitSlot: async () => undefined, browserEnabled: () => false })
  t.after(() => resetWtTransportState())
  const fetched = t.mock.method(globalThis, 'fetch', async (input: URL) => new Response(
    input.pathname.startsWith('/en/') ? page('<div class="user-profile"></div>') : page('<p>Игрок не найден</p>'),
    { headers: { 'Content-Type': 'text/html' } },
  ))
  await assert.rejects(fetchPlayerProfileHtml('Pilot'), PlayerSchemaError)
  assert.equal(fetched.mock.callCount(), 2)
})

test('a protection response is a transport error and does not trigger a locale retry', async (t) => {
  resetWtTransportState({ waitSlot: async () => undefined, browserEnabled: () => false })
  t.after(() => resetWtTransportState())
  const fetched = t.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: 403,
    headers: { 'cf-mitigated': 'challenge' },
  }))
  await assert.rejects(fetchPlayerProfileHtml('Pilot'), { name: PlayerHttpError.name, status: 403 })
  assert.equal(fetched.mock.callCount(), 1)
})
