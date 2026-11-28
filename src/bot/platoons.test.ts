import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { ChannelType, type Client } from 'discord.js'
import { CLAN_SEASON_SCHEDULES, STAGE_SWITCH_DELAY_SEC } from '../clan-season.js'
import { closeDb, initDb, listBotStateKeys, saveClanRatingSnapshots, savePlayerIdentity, setBotState } from '../db/index.js'
import { botText } from '../i18n/index.js'
import { planPlatoons, type Candidate } from '../platoons/plan.js'
import type { RatedMember } from '../platoons/rate.js'
import type { SetupAssignment } from '../platoons/setup.js'
import { voiceTeamKey, type VoiceSetupRequest, type VoiceTeamPlan } from '../platoons/setup-voice.js'
import { advicePost, emptyVoicePost, plannedAssignments, plannedVoiceAdvice, sinksPost, startPlatoons, stopPlatoons, type Advice } from './platoons.js'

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

test('assigned scout and support vehicles replace each player’s unrelated likely vehicle', () => {
  const list = [candidate('a', 'r1'), candidate('b', 'r1')]
  const ratings = new Map([['a', { member: member('a', 'Alpha') }], ['b', { member: member('b', 'Bravo') }]])
  const next: Advice = {
    ...advice(list, ratings, [['r1', 'Platoon 1']]),
    assignments: new Map([
      ['a', { key: 0, role: 'drone', vehicle: 'Scout vehicle', battles: 20, capBattles: 5, evidence: 'played' }],
      ['b', { key: 1, role: 'spaa', vehicle: 'SPAA vehicle', battles: 0, capBattles: 0, evidence: 'account' }],
    ]),
  }
  const field = advicePost(botText('en'), 10.7, next, vehicles).fields?.[0]
  assert.deepEqual(field?.value.split('\n'), [
    '**Bravo** — SPAA vehicle · SPAA',
    '',
    '**Alpha** — Scout vehicle · scout UAV, check availability',
  ])
})

test('the current-BR board groups the planned eight by vehicle class and keeps backups beside the main pick', () => {
  const list = Array.from({ length: 8 }, (_, index) => candidate(String(index), index === 7 ? null : 'r1'))
  const ratings = new Map(list.map(({ userId }) => [userId, { member: member(userId, `Player${userId}`) }]))
  const board = advice(list, ratings, [['r1', 'Room']])
  const tank: SetupAssignment = {
    key: 0, role: 'tank', vehicle: 'T-54 (1947)', vehicleId: 'ussr_t_54_1947',
    evidence: 'played', battles: 14, capBattles: 9, vehicleCapStarts: 3,
  }
  const assignments = new Map<string, SetupAssignment>(list.map(({ userId }, key) => [userId, { ...tank, key }]))
  assignments.set('0', { ...tank, role: 'air', vehicle: 'Helicopter', vehicleId: 'heli', vehicleCapStarts: 0, alternatives: [
    { vehicle: 'Second helicopter', vehicleId: 'backup', scoreDifference: -0.126 },
    { vehicle: 'Over-cap jet', vehicleId: 'jet', scoreDifference: 0.5 },
    { vehicle: 'Third helicopter', vehicleId: 'third', scoreDifference: -0.2 },
  ] })
  assignments.set('1', { ...tank, key: 1, evidence: 'account', vehicleCapStarts: 0 })
  assignments.set('2', { ...tank, key: 2, evidence: 'account', vehicleCapStarts: 0, otherModeUse: true })
  assignments.set('3', { ...tank, key: 3, evidence: 'lineup', vehicleCapStarts: 0 })
  assignments.set('4', { ...tank, key: 4, evidence: 'confirmed', vehicleCapStarts: 0, confirmed: true })
  assignments.set('5', { ...tank, key: 5, role: 'air', vehicle: 'Fighter', vehicleId: 'fighter', formerRatingCapStarts: 3 })
  assignments.set('6', { ...tank, key: 6, role: 'drone', vehicle: 'Light tank', vehicleId: 'light' })
  assignments.set('7', { ...tank, key: 7, role: 'spaa', vehicle: 'Over-cap SPAA', vehicleId: 'spaa' })
  const catalog = {
    ...vehicles,
    heli: { name: 'Helicopter', cls: 'H' as const, country: 'x', groundRbBr: 9.7, groundRbMaxBr: 10.0 },
    backup: { name: 'Second helicopter', cls: 'H' as const, country: 'x', groundRbBr: 9.3, modificationsIncluded: true as const },
    third: { name: 'Third helicopter', cls: 'H' as const, country: 'x', groundRbBr: 9.3, groundRbMaxBr: 9.3 },
    fighter: { name: 'Fighter', cls: 'F' as const, country: 'x', groundRbBr: 9.7, groundRbMaxBr: 9.7, modificationsIncluded: true as const },
    jet: { name: 'Over-cap jet', cls: 'F' as const, country: 'x', groundRbBr: 10.3 },
    light: { name: 'Light tank', cls: 'L' as const, country: 'x', groundRbBr: 9.3 },
    spaa: { name: 'Over-cap SPAA', cls: 'AA' as const, country: 'x', groundRbBr: 10.0 },
  }
  const t = botText('en')
  const embed = advicePost(t, 9.7, { ...board, assignments }, catalog, true)
  assert.equal(embed.title, 'First-spawn vehicles · BR 9.7')
  const lines = embed.fields!.flatMap(({ value }) => value.split('\n'))
  assert.deepEqual(lines, [
    'Vehicles suggested for 7/8 seats',
    '',
    '**Aircraft · 1**',
    '**Player5** — **Fighter** (first spawns at this cap were at an earlier vehicle BR, premium)',
    '',
    '**Helicopters · 1**',
    '**Player0** — **Helicopter** (check BR with your loadout) · Second helicopter (check BR with your loadout, premium) / Third helicopter',
    '',
    '**Tanks · 4**',
    '**Player1** — **T-54 (1947)**',
    '**Player2** — **T-54 (1947)** (used in AB/SB)',
    '**Player3** — **T-54 (1947)** (check availability)',
    '**Player4** — **T-54 (1947)**',
    '',
    '**Light tanks · 1**',
    '**Player6** — **Light tank** (check Scout UAV modification)',
    '',
    '➕ **Player7** — vehicle needed · SPAA · from <#L>',
  ])
  assert.equal(embed.footer, undefined)

  const russian = advicePost(botText('ru'), 9.7, { ...board, assignments }, catalog, true)
  assert.equal(russian.description, undefined)
  const russianLines = russian.fields!.flatMap(({ value }) => value.split('\n'))
  assert.doesNotMatch(russianLines.join('\n'), /выезды в (ПБ|РБ)/)
  assert.ok(russianLines.includes('**Player5** — **Fighter** (первые выезды при этом лимите были с прежним БР техники, прем)'))
  assert.ok(russianLines.includes('**Player1** — **T-54 (1947)**'))
  assert.ok(russianLines.includes('**Player2** — **T-54 (1947)** (выезды в АБ/СБ)'))
  assert.ok(russianLines.some(line => line.endsWith(' · Second helicopter (проверьте БР с выбранным вооружением, прем) / Third helicopter')))

  const fallback = advicePost(t, 9.7, board, catalog, true).fields![0]!.value
  assert.match(fallback, /^Starting setup unavailable\n/)
  assert.match(fallback, /\*\*Player0\*\* — usual pick · T-54 \(1947\) · tank/)
  assert.doesNotMatch(fallback, /Tanks ·|Vehicles suggested|\*\*T-54/)
})

test('the current-BR board shows the room title once when its grouped lineup spans multiple Discord fields', () => {
  const list = Array.from({ length: 8 }, (_, key) => candidate(String(key), 'r1'))
  const board = advice(list, new Map(), [['r1', 'Room']])
  const vehicle = 'A long localized vehicle name '.repeat(3).trim()
  const assignments = new Map<string, SetupAssignment>(list.map(({ userId }, key) => [
    userId, {
      key, role: 'tank', vehicle, vehicleId: 'tank', evidence: 'played', battles: 10, capBattles: 9, vehicleCapStarts: 9,
      alternatives: [{ vehicleId: 'backup', vehicle: `Option for player ${userId} ${vehicle}`, scoreDifference: -0.5 }],
    },
  ]))
  const catalog = { tank: { name: vehicle, cls: 'T' as const, country: 'x' } }
  const { fields } = advicePost(botText('en'), 9.7, { ...board, assignments }, catalog, true)
  assert.ok(fields && fields.length > 1)
  assert.equal(fields[0]!.name, 'Room · 8/8')
  assert.ok(fields.slice(1).every(({ name }) => name === '\u200b'))
  assert.match(fields[0]!.value, /^\*\*Tanks · 8\*\*\n\*\*server-0\*\*/)
  assert.ok(fields.every(({ value }) => value.length <= 1024))
  for (const { userId } of list) {
    const expected = `**server-${userId}** — **${vehicle}** · Option for player ${userId} ${vehicle}`
    assert.ok(fields.some(({ value }) => value.includes(expected)), `Split or missing recommendation for player ${userId}`)
  }
})

test('voice advice labels the assigned vehicle class and checks equipment against the current cap', () => {
  const list = ['a', 'b', 'c', 'd'].map(id => candidate(id, 'r1'))
  const ratings = new Map([['c', { member: member('c', 'Charlie', { vehicle: 'jet' }) }]])
  const catalog = {
    light: { name: 'Light vehicle', cls: 'L' as const, country: 'x', groundRbBr: 9.3 },
    heli: { name: 'Helicopter', cls: 'H' as const, country: 'x', groundRbBr: 9.7, groundRbMaxBr: 10.7 },
    jet: { name: 'Ineligible jet', cls: 'F' as const, country: 'x', groundRbBr: 10.3, groundRbMaxBr: 10.3 },
  }
  const next: Advice = {
    ...advice(list, ratings, [['r1', 'Platoon 1']]),
    assignments: new Map([
      ['a', { key: 0, role: 'tank', vehicle: 'Light vehicle', vehicleId: 'light', vehicleCapStarts: 0, battles: 10, capBattles: 5, evidence: 'account' }],
      ['b', { key: 1, role: 'air', vehicle: 'Helicopter', vehicleId: 'heli', vehicleCapStarts: 0, battles: 10, capBattles: 5, evidence: 'played' }],
      ['d', { key: 3, role: 'air', vehicle: 'Ineligible jet', vehicleId: 'jet', vehicleCapStarts: 1, battles: 10, capBattles: 5, evidence: 'played' }],
    ]),
  }
  const embed = advicePost(botText('en'), 9.7, next, catalog)
  const lines = embed.fields![0]!.value
  assert.match(lines, /\*\*server-a\*\* — Light vehicle · light tank\n/)
  assert.match(lines, /Helicopter · helicopter\n/)
  assert.match(lines, /\*\*server-d\*\* — aircraft, check availability\n\n\*\*server-a\*\*/)
  assert.doesNotMatch(lines, /Ineligible jet|used in (squadron battles|RB)/)
  assert.equal(embed.footer?.text, 'Check aircraft and helicopter BR with the equipped loadout.')
  assert.equal(advicePost(botText('en'), 9.3, next, catalog).footer, undefined)
  assert.equal(advicePost(botText('en'), 10.7, next, catalog).footer, undefined)
  const legacyCatalog = { ...catalog, heli: { name: 'Helicopter', cls: 'H' as const, country: 'x', groundRbBr: 9.7 } }
  assert.equal(advicePost(botText('en'), 9.7, next, legacyCatalog).footer?.text, embed.footer?.text)
})

test('the posted voice plan uses joint assignments and caches only matching rooms, players and cap', async (t) => {
  t.mock.method(console, 'warn', () => undefined)
  const list = Array.from({ length: 9 }, (_, index) => candidate(`p${index}`, null, { strength: index }))
  const offDuty = [candidate('guest', null, { standing: 'guest' }), candidate('deaf', null, { deaf: true })]
  const ratings = new Map([['p0', { member: member('p0', 'Specialist') }]])
  const board = advice([...list, ...offDuty], ratings)
  const joint = planPlatoons([], list, (_, eligible) => eligible.filter(id => id !== 'p1'))
  const read = async (request: VoiceSetupRequest) => {
    assert.deepEqual(request.roomIds, [])
    assert.equal(request.candidates.length, 9)
    assert.deepEqual(request.candidates.at(-1), { ...list[0], nick: 'Specialist', wtUserId: '1' })
    return { cap: 9.7, plan: joint, assignments: [] }
  }
  const unavailable = async () => { throw new Error('worker unavailable') }
  const initial = await plannedVoiceAdvice('voice-fixture', 'fixture', 9.7, [], board.list, ratings, board.nicks, 1, read)
  assert.deepEqual(initial.plan, joint)
  assert.deepEqual((await plannedVoiceAdvice('voice-fixture', 'fixture', 9.7, [], [...board.list].reverse(), ratings, board.nicks, 2, unavailable)).plan, joint)
  assert.deepEqual((await plannedVoiceAdvice('voice-fixture', 'fixture', 10.7, [], board.list, ratings, board.nicks, 3, read)).plan, board.plan)
  assert.deepEqual((await plannedVoiceAdvice('voice-fixture', 'fixture', 9.7, [], board.list.slice(1), ratings, board.nicks, 4, unavailable)).plan,
    planPlatoons([], board.list.slice(1)))
  assert.deepEqual((await plannedVoiceAdvice('voice-fixture', 'fixture', 9.7, ['r1'], board.list, ratings, board.nicks, 5, unavailable)).plan,
    planPlatoons(['r1'], board.list))
  assert.deepEqual((await plannedVoiceAdvice('voice-fixture', 'fixture', 9.7, [], board.list, ratings, board.nicks, 200, unavailable)).plan, board.plan)
  await plannedVoiceAdvice('voice-fixture', 'fixture', null, [], [], ratings, board.nicks, 201, unavailable)
})

test('multiple teams load in bounded parallel and keep successful advice when one team fails', async (t) => {
  t.mock.method(console, 'warn', () => undefined)
  const list = Array.from({ length: 24 }, (_, index) => candidate(String(index).padStart(2, '0'), null))
  const board = advice(list, new Map())
  const controls: (() => void)[] = []
  let attempts = 0
  const request = plannedAssignments('setup-fixture', 'fixture', 10.7, board.plan, board.ratings, board.nicks, 1,
    async ({ candidates }, _now, priority) => {
      assert.equal(priority, 'normal')
      assert.equal(candidates.length, 8)
      assert.ok(candidates.every(({ required }) => required))
      const index = attempts++
      await new Promise<void>((resolve) => controls.push(resolve))
      if (index === 0) throw new Error('worker unavailable')
      const setup = { air: 0, spaa: 0, drone: 0, tank: 8 }
      return { ok: true, cap: 10.7, recommendations: [{ setup, missing: { ...setup, tank: 0 }, assignments: [
        { key: 0, role: 'tank', vehicle: 'Tank', evidence: 'played', battles: 5, capBattles: 5 },
      ] }] }
    })
  assert.equal(attempts, 2)
  controls[0]!()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(attempts, 3)
  controls[1]!()
  controls[2]!()
  assert.deepEqual([...(await request).keys()], ['08', '16'])

  const fallback = await plannedAssignments('setup-fixture', 'fixture', 10.7, board.plan, board.ratings, board.nicks, 200,
    async () => { throw new Error('worker unavailable') })
  assert.deepEqual([...fallback.keys()], ['08', '16'])
  await plannedAssignments('setup-fixture', 'fixture', null, board.plan, board.ratings, board.nicks, 201)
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

test('a completed roster lookup refreshes the voice plan before the rating cache expires', async (t) => {
  const now = CLAN_SEASON_SCHEDULES[0]!.stages[0]!.startsAt + STAGE_SWITCH_DELAY_SEC + 3600
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: now * 1000 })
  initDb(':memory:')
  const client = new EventEmitter() as Client
  const guildId = 'lookup-guild'
  const lobby = { id: 'lobby', type: ChannelType.GuildVoice }
  const pilot = { id: 'roster-user', displayName: 'Rookie (Tester)', user: { bot: false }, voice: { deaf: false } }
  const guild = {
    id: guildId,
    channels: { cache: new Map([[lobby.id, lobby]]) },
    voiceStates: { cache: new Map([[pilot.id, { channelId: lobby.id, member: pilot }]]) },
  }
  Object.assign(client, { guilds: { cache: new Map([[guildId, guild]]) } })
  const requests: { ids: readonly string[]; nicks: readonly string[] }[] = []
  let complete: ((nick?: string) => void) | undefined
  try {
    saveClanRatingSnapshots('=FIXTURE=', [{ nick: 'Rookie', rating: 1200 }])
    setBotState(`platoons:${guildId}`, JSON.stringify({
      settings: { lobbyId: lobby.id, clan: 'fixture', channelId: 'missing-post' }, messageId: null,
    }))
    startPlatoons(client, (ids, nicks, onUpdated) => {
      requests.push({ ids, nicks })
      complete ??= onUpdated
    })
    t.mock.timers.tick(0)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(requests, [{ ids: [], nicks: ['Rookie'] }])
    assert.ok(complete)

    savePlayerIdentity({ wtUserId: '4243', canonicalNick: 'Rookie', aliases: [{
      source: 'companion-profile', externalId: '4243', nick: 'Rookie', seenAt: now,
      matchMethod: 'exact_nick', matchConfidence: 'medium',
    }] })
    complete('Rookie')
    t.mock.timers.tick(3_000)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(requests, [{ ids: [], nicks: ['Rookie'] }, { ids: ['4243'], nicks: [] }])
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

test('the setup board leads with BR and immediate spawns, then lists reserve vehicles and counter options', () => {
  const team = Array.from({ length: 8 }, (_, index) => candidate(String(index), 'r1'))
  const list = [candidate('extra', 'r0'), ...team]
  const ratings = new Map(list.map(({ userId }) => [userId, { member: member(userId, `Player${userId}`) }]))
  const board = advice(list, ratings, [['r0', 'Short room'], ['r1', 'Room']])
  const tankSeat: SetupAssignment = {
    key: 0, role: 'tank', vehicle: 'T-54 (1947)', vehicleId: 'ussr_t_54_1947',
    evidence: 'played', battles: 14, capBattles: 9, vehicleCapStarts: 3,
  }
  const assignments = new Map<string, SetupAssignment>(team.map(({ userId }, key) => [userId, { ...tankSeat, key }]))
  assignments.set('1', { ...tankSeat, key: 1, alternatives: [{ vehicleId: 'backup', vehicle: 'Backup tank', scoreDifference: 0 }] })
  const teamKey = voiceTeamKey(team.map(({ userId }) => userId))
  const teamPlan: VoiceTeamPlan = {
    teamKey,
    setup: { air: 0, spaa: 0, drone: 0, tank: 8 },
    reserveUserIds: ['0', '1'],
    counterPlans: [
      { trigger: 'noEnemySpaa', swaps: [
        { userId: '0', fromRole: 'tank', toRole: 'air', vehicleId: 'fighter', vehicle: 'Fighter', scoreDifference: -0.02 },
        { userId: '1', fromRole: 'tank', toRole: 'air', vehicleId: 'attacker', vehicle: 'Attacker', scoreDifference: -0.03 },
        { userId: '2', fromRole: 'tank', toRole: 'air', vehicleId: 'otherFighter', vehicle: 'Unreserved jet', scoreDifference: -0.03 },
      ] },
      { trigger: 'heavyEnemyAir', swaps: [
        { userId: '1', fromRole: 'tank', toRole: 'spaa', vehicleId: 'ussr_zsu_57_2', vehicle: 'ZSU-57-2', scoreDifference: -0.05 },
      ] },
    ],
  }
  const catalog = {
    ...vehicles,
    fighter: { name: 'Fighter', cls: 'F' as const, country: 'x', groundRbBr: 9.7, groundRbMaxBr: 10.3 },
    attacker: { name: 'Attacker', cls: 'F' as const, country: 'x', groundRbBr: 9.7, groundRbMaxBr: 9.7 },
    otherFighter: { name: 'Unreserved jet', cls: 'F' as const, country: 'x', groundRbBr: 9.7 },
  }
  const withPlans: Advice = { ...board, assignments, teamPlans: new Map([[teamKey, teamPlan]]) }
  const enSetup = advicePost(botText('en'), 9.7, withPlans, catalog, true)
  assert.equal(enSetup.title, 'First-spawn vehicles · BR 9.7')
  assert.deepEqual(enSetup.fields!.map(({ name }) => name), ['Room · 8/8', 'Short room · 1/8 · 7 missing'])
  assert.deepEqual(enSetup.fields![0]!.value.split('\n'), [
    '**Spawn immediately**', '**Tanks · 6**',
    ...team.slice(2).map(({ userId }) => `**Player${userId}** — **T-54 (1947)**`),
    '', '**Wait at the start · default vehicles**',
    '**Player0** — **T-54 (1947)**', '**Player1** — **T-54 (1947)** · Backup tank',
    '', '**Swaps before spawning**', 'Choose one option if several apply.', '',
    '**If the enemy has no SPAA**',
    '• **Player0** — Fighter (check BR with your loadout)', '• **Player1** — Attacker',
    '',
    '**If the enemy has 3–4 aircraft**', '• **Player1** — ZSU-57-2',
  ])
  assert.equal(enSetup.footer, undefined)

  const ru = botText('ru')
  const ruSetup = advicePost(ru, 9.7, withPlans, catalog, true)
  assert.equal(ruSetup.title, 'Стартовая техника · БР 9.7')
  assert.match(ruSetup.fields![0]!.value, /^\*\*Стартуют сразу\*\*\n\*\*Танки · 6\*\*/)
  assert.ok(ruSetup.fields![0]!.value.includes('**Player1** — **T-54 (1947)** · Backup tank'))
  const ruNormal = advicePost(ru, 9.7, withPlans, catalog, false)
  assert.equal(ruNormal.title, 'Room · 8/8')
  const waiting = [
    '**Ожидают**', '**Player0**, **Player1**',
    '**Если у врага нет ЗСУ**', '• **Player0** — Fighter', '• **Player1** — Attacker',
    '**Если у врага 3–4 единицы авиации**', '• **Player1** — ZSU-57-2',
  ]
  assert.deepEqual(ruNormal.description?.split('\n'), [
    ...waiting, '', ...team.slice(2).map(({ userId }) => `**Player${userId}** — T-54 (1947) · танк`),
  ])
  assert.equal(ruNormal.footer?.text, `${ru.platoons.title(9.7)}\n${ru.platoons.aircraftLoadout}`)

  const lowerCap = advicePost(botText('en'), 9.3, withPlans, catalog, true)
  assert.deepEqual(lowerCap.fields![0]!.value.split('\n'), [
    '**Spawn immediately**', '**Tanks · 7**',
    ...team.filter(({ userId }) => userId !== '1').map(({ userId }) => `**Player${userId}** — **T-54 (1947)**`),
    '', '**Wait at the start · default vehicles**', '**Player1** — **T-54 (1947)** · Backup tank',
    '', '**Swaps before spawning**', '',
    '**If the enemy has 3–4 aircraft**', '• **Player1** — ZSU-57-2',
  ])

  const longAssignments = new Map([...assignments].map(([id, seat]) => [id, {
    ...seat, vehicle: 'Ground vehicle with a long variant name and a detailed equipment designation '.repeat(2).trim(), vehicleCapStarts: 0,
  }]))
  const longBoard = advicePost(botText('ru'), 9.7, { ...withPlans, assignments: longAssignments }, catalog)
  assert.ok(longBoard.fields!.some(field => field.name === '\u200b'))
  assert.ok(longBoard.fields!.every(field => !field.value.startsWith('\n') && field.value.length <= 1024))
  assert.deepEqual(longBoard.description?.split('\n').slice(0, waiting.length), waiting)
  const layout = [longBoard.description, ...longBoard.fields!.map(field => field.value)].join('\n')
  for (const { userId } of team.slice(2)) assert.ok(layout.includes(`**Player${userId}** — `))
})
