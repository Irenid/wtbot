import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { ChannelType, type Client } from 'discord.js'
import { closeDb, initDb, listBotStateKeys, setBotState } from '../db/index.js'
import { botText } from '../i18n/index.js'
import { planPlatoons, type Candidate } from '../platoons/plan.js'
import type { RatedMember } from '../platoons/rate.js'
import { advicePost, emptyVoicePost, sinksPost, startPlatoons, stopPlatoons, type Advice } from './platoons.js'

const member = (userId: string, nick: string, extra: Partial<RatedMember> = {}): RatedMember => ({
  userId,
  identity: { wtNick: nick, standing: 'member', rosterNick: nick, guessed: false, wtUserId: '1' },
  strength: 0.4,
  battles: 50,
  capBattles: 5,
  vehicle: 'ussr_t_54_1947',
  ...extra,
})
const candidate = (userId: string, room: string | null, extra: Partial<Candidate> = {}): Candidate =>
  ({ userId, room, deaf: false, standing: 'member', strength: 0.4, since: 0, ...extra })
const guest = { wtNick: 'x', standing: 'guest' as const, rosterNick: null, guessed: false, wtUserId: '2' }
const vehicles = {
  ussr_t_54_1947: { name: 'T-54 (1947)', cls: 'T' as const, country: 'ussr' },
  ussr_zsu_57_2: { name: 'ZSU-57-2', cls: 'AA' as const, country: 'ussr' },
}

function advice(list: Candidate[], ratings: Map<string, { member: RatedMember }>, rooms: [string, string][] = []): Advice {
  return {
    lobbyId: 'L',
    rooms: new Map(rooms),
    plan: planPlatoons(rooms.map(([id]) => id), list),
    list,
    ratings,
    nicks: new Map(list.map((item) => [item.userId, `server-${item.userId}`])),
  }
}

test('a short room lists its players by role, whom to call in and from where, its guests; the unplaced say why; no rating', () => {
  const ratings = new Map<string, { member: RatedMember }>([
    ['a', { member: member('a', 'Alpha', { vehicle: 'ussr_zsu_57_2' }) }],
    ['b', { member: member('b', 'Bravo') }],
    ['g', { member: member('g', 'Golf', { identity: { ...guest, wtNick: 'Golf' } }) }],
    ['w', { member: member('w', 'Whiskey', { capBattles: 0, vehicle: null }) }],
    ['d', { member: member('d', 'Delta') }],
    ['x', { member: member('x', 'Xray', { identity: { ...guest, wtNick: 'Xray' } }) }],
  ])
  const list = [candidate('a', 'r1'), candidate('b', 'r1'), candidate('g', 'r1', { standing: 'guest' }),
    candidate('w', null), candidate('d', null, { deaf: true }), candidate('x', null, { standing: 'guest' }), candidate('n', null, { strength: 0 })]
  const embed = advicePost(botText('ru'), 6, advice(list, ratings, [['r1', '1 взвод']]), vehicles)
  assert.equal(embed.title, 'Рекомендованные сетапы · БР 6.0')
  assert.equal(embed.description, undefined, 'no explanation line')
  const [room, notPlaced] = embed.fields!
  assert.equal(room!.name, '1 взвод · 2/8 · не хватает 6')
  assert.deepEqual(room!.value.split('\n'), [
    '**Bravo** — T-54 (1947) · танк',
    '**Alpha** — ZSU-57-2 · ЗСУ',
    '➕ **Whiskey** — нет боёв на этом БР, из <#L>',
    // Without strengths read the server name stands in.
    '➕ **server-n** — из <#L>',
    '**Golf** — T-54 (1947) · танк, не в полку',
  ])
  assert.deepEqual(notPlaced!.value.split('\n'), ['**Delta** — T-54 (1947) · танк, выключен звук', '**Xray** — T-54 (1947) · танк, не в полку'])
  assert.doesNotMatch(JSON.stringify(embed), /0\.4/, 'no strength is shown')
})

test('idle players beyond a full room form a new platoon; the one left over is offered as a swap', () => {
  const ratings = new Map<string, { member: RatedMember }>()
  const list: Candidate[] = []
  for (let index = 0; index < 8; index += 1) {
    list.push(candidate(`r${index}`, 'r1', { strength: index / 10 }))
    ratings.set(`r${index}`, { member: member(`r${index}`, `Room${index}`) })
  }
  for (let index = 0; index < 9; index += 1) {
    list.push(candidate(`p${index}`, null, { strength: 1 + index / 10 }))
    ratings.set(`p${index}`, { member: member(`p${index}`, `Lobby${index}`) })
  }
  const embed = advicePost(botText('en'), null, advice(list, ratings, [['r1', 'Platoon 1']]), vehicles)
  assert.equal(embed.title, 'Recommended setups')
  const [room, platoon, ...rest] = embed.fields!
  assert.equal(room!.name, 'Platoon 1 · 8/8')
  assert.equal(room!.value.split('\n').at(-1), '🔁 **Lobby0** instead of **Room0**')
  assert.equal(platoon!.name, 'New platoon · 8/8, needs a room')
  assert.equal(platoon!.value.split('\n').length, 8)
  assert.deepEqual(rest, [], 'nobody is left waiting')
})

test('nobody in voice: the post says so', () => {
  const embed = advicePost(botText('en'), null, advice([], new Map()), {})
  assert.match(embed.description!, /Nobody is in voice yet/)
  assert.equal(embed.fields, undefined)
})

test('renaming a room preserves its voice lineup and shows its current name without a readiness response', () => {
  const list = [candidate('a', 'r1'), candidate('b', null)]
  const ratings = new Map([['a', { member: member('a', 'Alpha') }], ['b', { member: member('b', 'Bravo') }]])
  const original = advice(list, ratings, [['r1', 'Platoon 1']])
  const renamed = advice(list, ratings, [['r1', 'Evening team']])
  assert.deepEqual(renamed.plan, original.plan)
  const room = advicePost(botText('en'), null, renamed, vehicles).fields![0]!
  assert.equal(room.name, 'Evening team · 1/8 · 7 missing')
  assert.match(room.value, /\*\*Alpha\*\*/)
  assert.match(room.value, /➕ \*\*Bravo\*\*/)
})

test('renamed rooms and lobby wake suggestions by ID; unrelated channels do not and shutdown removes the listener', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  initDb(':memory:', { allowCreate: true })
  const events = new EventEmitter()
  const client = events as Client
  const lookedUp: string[] = []
  // No guild is returned: running the scheduled pass performs no Discord or asset I/O.
  Object.assign(client, { guilds: { cache: { get: (id: string) => { lookedUp.push(id); return undefined } } } })
  const guild = { id: '1', channels: { cache: new Map([['L', { parentId: 'category' }]]) } }
  const channel = (id: string, name: string, parentId = 'category') =>
    ({ id, name, parentId, guild, type: ChannelType.GuildVoice, isDMBased: () => false })
  const rename = (id: string, parentId?: string) => events.emit('channelUpdate',
    channel(id, 'Platoon 1', parentId), channel(id, 'Custom name', parentId))
  try {
    setBotState('platoons:1', JSON.stringify({ settings: { lobbyId: 'L', clan: 'CLAN', channelId: null }, messageId: null }))
    startPlatoons(client)
    t.mock.timers.tick(0)
    lookedUp.length = 0
    rename('r1')
    t.mock.timers.tick(2_999)
    assert.deepEqual(lookedUp, [])
    t.mock.timers.tick(1)
    assert.deepEqual(lookedUp, ['1'], 'a renamed room updates after the debounce')
    lookedUp.length = 0
    rename('L', 'new-category')
    t.mock.timers.tick(3_000)
    assert.deepEqual(lookedUp, ['1'], 'the lobby is watched by ID even after a move and rename')
    lookedUp.length = 0
    rename('unrelated', 'elsewhere')
    t.mock.timers.tick(3_000)
    assert.deepEqual(lookedUp, [])
      const category = { ...channel('category', 'Platoons'), type: ChannelType.GuildCategory }
      events.emit('channelUpdate', category, category)
      t.mock.timers.tick(3_000)
      assert.deepEqual(lookedUp, ['1'], 'category permissions can change which rooms are visible')
    assert.equal(client.listenerCount('channelUpdate'), 1)
    await stopPlatoons()
    assert.equal(client.listenerCount('channelUpdate'), 0)
  } finally {
    await stopPlatoons()
    closeDb()
    t.mock.timers.reset()
  }
})

test('a buried post goes anew to the bottom while someone is in voice; otherwise it is edited where it is', () => {
  assert.equal(sinksPost('m2', 'm1', true), true, 'another message came after the post')
  assert.equal(sinksPost('m1', 'm1', true), false, 'the post is the last message')
  assert.equal(sinksPost('m2', 'm1', false), false, 'nobody in voice')
  assert.equal(sinksPost(null, 'm1', true), false, 'no last message known')
  assert.equal(sinksPost('m2', null, true), false, 'no post yet: it is sent anyway')
})

test('with nobody in voice the post stays ten minutes drawn empty, then goes; none is sent while nobody is there', () => {
  assert.equal(emptyVoicePost('m1', 0), 'draw', 'the last player just left')
  assert.equal(emptyVoicePost('m1', 10 * 60_000 - 1), 'draw', 'a player stepping out keeps it')
  assert.equal(emptyVoicePost('m1', 10 * 60_000), 'drop')
  assert.equal(emptyVoicePost(null, 0), 'skip', 'a restart or a deploy with nobody in voice posts nothing')
  assert.equal(emptyVoicePost(null, 60 * 60_000), 'skip')
})

test('the configured servers are the bot_state keys under platoons:, no key beside them', () => {
  initDb(':memory:', { allowCreate: true })
  try {
    for (const key of ['platoons:1', 'platoons:22', 'platoonsx', 'platoon:3', 'squadron-stats:1']) setBotState(key, '{}')
    assert.deepEqual(listBotStateKeys('platoons:'), ['platoons:1', 'platoons:22'])
  } finally {
    closeDb()
  }
})
