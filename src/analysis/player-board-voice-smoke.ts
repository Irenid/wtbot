import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { OverwriteType, PermissionFlagsBits } from 'discord.js'

// Set fixture configuration before importing the board.
process.env['WT_COOKIE'] = ''
process.env['WT_BROWSER_ENABLED'] = 'false'
const linkedDiscordId = '100000000000000001'
process.env['WT_DISCORD_PLAYER_LINKS'] = `${linkedDiscordId}:4242:ExternalPilot:ReportAlias`

const db = await import('../db/index.js')
type ParsedItem = import('../db/index.js').ParsedItem
type VoicePresenceEntry = import('../db/index.js').VoicePresenceEntry

const {
  closeDb,
  initDb,
  getVoicePresence,
  saveItems,
  syncVoicePresence,
} = db
const { configurePlayerStatBoard, refreshPlayerStatBoard, renderPlayerBoard, requestPlayerBoardRefresh, startPlayerBoardPublisher,
  stopPlayerBoardPublisher } = await import('../bot/player-board.js')
const { getLinkedDiscordPlayer, getLinkedPlayerByReportAlias } = await import('../bot/discord-player-link.js')
const { startVoiceTracker } = await import('../bot/voice-tracker.js')
const { PlayerStatsCoordinator } = await import('../player-stats/comparison.js')
const { WtUserIdResolver } = await import('../player-stats/id-lookup.js')
const { PlayerStatsService } = await import('../player-stats/service.js')

class FakeClient extends EventEmitter {
  readonly guilds = {
    cache: new Map<string, {
      id: string
      name: string
      voiceStates: { cache: Map<string, unknown> }
    }>(),
  }

  isReady(): boolean { return true }
}

// The board's readers (src/bot/access.ts): @everyone sees the board's channel and Squad;
// Staff opens only to its role, so the board leaves it out.
const overwrite = (id: string, type: OverwriteType, allow: bigint, deny: bigint) =>
  [id, { id, type, allow: { bitfield: allow }, deny: { bitfield: deny } }] as const
const guild = {
  id: 'guild-voice-smoke',
  name: 'Smoke guild',
  voiceStates: { cache: new Map<string, unknown>() },
  roles: {
    cache: new Map([
      ['guild-voice-smoke', { id: 'guild-voice-smoke', permissions: { bitfield: PermissionFlagsBits.ViewChannel } }],
      ['staff', { id: 'staff', permissions: { bitfield: 0n } }],
    ]),
  },
  channels: {
    cache: new Map([
      ['text-1', { id: 'text-1', permissionOverwrites: { cache: new Map() } }],
      ['voice-1', { id: 'voice-1', permissionOverwrites: { cache: new Map() } }],
      ['voice-2', {
        id: 'voice-2',
        permissionOverwrites: {
          cache: new Map([
            overwrite('guild-voice-smoke', OverwriteType.Role, 0n, PermissionFlagsBits.ViewChannel),
            overwrite('staff', OverwriteType.Role, PermissionFlagsBits.ViewChannel, 0n),
          ]),
        },
      }],
    ]),
  },
}
const member = {
  id: 'user-1',
  displayName: 'SmokePlayer (Tester)',
  user: { username: 'SmokePlayer', bot: false },
}
const channel = { id: 'voice-1', name: 'Squad' }
const state = {
  id: member.id,
  guild,
  channelId: channel.id,
  channel,
  member,
}
guild.voiceStates.cache.set(member.id, state)

const voiceEntry: VoicePresenceEntry = {
  guildId: guild.id,
  guildName: guild.name,
  channelId: channel.id,
  channelName: channel.name,
  userId: member.id,
  displayName: member.displayName,
  wtNick: 'SmokePlayer',
}

const item: ParsedItem = {
  externalId: 'voice-smoke-user',
  title: 'SmokePlayer',
  data: {
    profile: { nickname: 'SmokePlayer', clan: 'TEST', level: 20, registrationDate: null, avatar: null },
    statistics: { arcade: { 'Completed missions': '10', Victories: '6' }, realistic: {}, simulation: {} },
    replayIdentity: null,
    replayCount: 1,
    replays: [],
  },
}

try {
  initDb(':memory:')
  saveItems('wt-players', [item])

  const rendered = renderPlayerBoard([{
    item: {
      id: 1,
      source: 'wt-players',
      externalId: item.externalId,
      title: item.title,
      data: item.data,
      updatedAt: Math.floor(Date.now() / 1000),
      analysis: null,
    },
    baselineData: null,
    baselineAt: null,
    voice: { ...voiceEntry, wtNickBase: 'SmokePlayer', joinedAt: Math.floor(Date.now() / 1000) },
    fetchState: 'ready',
    fetchError: null,
  }], null, Math.floor(Date.now() / 1000), 1, [], { mode: 'voice' })
  const renderedJson = JSON.stringify(rendered.payload)
  assert.match(renderedJson, /Squad/)
  assert.match(renderedJson, /watched voice channels/)

  const messages = new Map<string, {
    id: string
    url: string
    author: { id: string }
    payload: unknown
    edit: (payload: unknown) => Promise<unknown>
  }>()
  const published = new EventEmitter()
  let nextMessageId = 1
  const textChannel = {
    isDMBased: () => false,
    isTextBased: () => true,
    isSendable: () => true,
    messages: {
      fetch: async (id: string) => {
        const message = messages.get(id)
        if (message === undefined) throw new Error('unknown message')
        return message
      },
    },
    send: async (payload: unknown) => {
      const id = String(nextMessageId++)
      const message = {
        id,
        url: `https://discord.test/guild/${id}`,
        author: { id: 'bot' },
        payload,
        edit: async (next: unknown) => {
          message.payload = next
          published.emit('edit', next)
          return message
        },
      }
      messages.set(id, message)
      return message
    },
  }
  const discordLikeClient = {
    user: { id: 'bot' },
    channels: { fetch: async () => textChannel },
    // The board's language comes from its server (src/bot/locale.ts).
    guilds: { cache: new Map([[guild.id, guild]]) },
  }
  const staffEntry: VoicePresenceEntry = { ...voiceEntry, channelId: 'voice-2', channelName: 'Staff', userId: 'user-2', displayName: 'Officer', wtNick: 'Officer' }
  syncVoicePresence([voiceEntry, staffEntry])
  const configured = await configurePlayerStatBoard(discordLikeClient as never, guild.id, 'text-1')
  assert.equal(configured.playerCount, 1, 'the board leaves out a room some of its readers cannot see')
  assert.doesNotMatch(JSON.stringify([...messages.values()].map((message) => message.payload)), /Staff|Officer/)

  const requested: Array<string | null> = []
  const service = new PlayerStatsService({
    parserVersion: 'test',
    provider: {
      source: 'statshark',
      requiresWtUserId: true,
      resolvePlayer: async () => [],
      fetchPlayerStats: async (player) => {
        requested.push(player.wtUserId)
        const battles = player.wtUserId === '4242' ? 42 : 84
        return {
          player, fetchedAt: Math.floor(Date.now() / 1000), sourceUpdatedAt: null, status: 'ok',
          rawJson: '{}', error: null, normalized: { totals: [{
            gameType: null, mode: null, category: null, battles, victories: 27, defeats: battles - 27,
            deaths: null, timePlayedSec: null, respawns: null, airKills: null, groundKills: null, navalKills: null,
          }], vehicles: [] },
        }
      },
    },
  })
  const coordinator = new PlayerStatsCoordinator({ externalServices: [service] })
  const lookups: string[] = []
  const idLookup = new WtUserIdResolver({
    steps: [{
      source: 'companion-profile', minIntervalMs: 0,
      async find(nick) {
        lookups.push(nick)
        return nick === 'AutomaticPilot' ? [{ wtUserId: '4243', nick }] : []
      },
    }],
    log: () => undefined,
  })
  try {
    saveItems('wt-players', [{ ...item, externalId: '9999', title: 'ExternalPilot',
      data: { ...item.data, profile: { nickname: 'ExternalPilot', clan: 'WRONG' } } }])
    syncVoicePresence([])
    startPlayerBoardPublisher(discordLikeClient as never, {
      playerStats: coordinator,
      playerIdLookup: idLookup,
      refreshLinkedAccounts: () => {
        assert.equal(getVoicePresence().length, 0)
        const link = getLinkedDiscordPlayer(linkedDiscordId)
        assert.ok(link)
        const identity = db.getPlayerIdentityByWtUserId(link.wtUserId)
        assert.ok(identity)
        service.queueSetupRefresh(identity)
      },
    })
    await coordinator.waitForIdle()
    assert.deepEqual(requested, ['4242'], 'a configured account refreshes while nobody is in voice')
    assert.equal(getLinkedPlayerByReportAlias('reportalias')?.wtUserId, '4242')
    assert.deepEqual(db.findKnownPlayerMatches('ReportAlias'), [], 'the private alias is absent from public matching data')

    const automaticUpdate = (async () => {
      for await (const [payload] of on(published, 'edit', { signal: AbortSignal.timeout(5_000) })) {
        if (JSON.stringify(payload).includes('84 account battles')) return
      }
    })()
    syncVoicePresence([
      { ...voiceEntry, userId: linkedDiscordId, displayName: 'Discord Alias', wtNick: 'Discord Alias' },
      { ...voiceEntry, userId: 'automatic-user', displayName: 'AutomaticPilot (Tester)', wtNick: 'AutomaticPilot' },
      staffEntry,
    ])
    requestPlayerBoardRefresh()
    await automaticUpdate
    const payload = JSON.stringify([...messages.values()].map((message) => message.payload))
    assert.deepEqual(requested, ['4242', '4243'])
    assert.deepEqual(lookups, ['AutomaticPilot'])
    assert.equal(db.getPlayerIdentityByWtUserId('4243')?.canonicalNick, 'AutomaticPilot')
    assert.match(payload, /ExternalPilot/)
    assert.match(payload, /42 account battles/)
    assert.match(payload, /84 account battles/)
    assert.doesNotMatch(payload, /WRONG|Discord Alias|Staff|Officer|no WT session is set/)
    assert.ok(!payload.includes(linkedDiscordId))
  } finally {
    await stopPlayerBoardPublisher()
    await idLookup.stop()
    await coordinator.stop()
  }
  syncVoicePresence([])

  const client = new FakeClient()
  client.guilds.cache.set(guild.id, guild)
  let changes = 0
  // The server watches this one channel (/settings voice).
  db.addGuildChannel({ kind: 'voice', guildId: guild.id, channelId: channel.id, clan: '' })
  const tracker = startVoiceTracker(client as never, {
    onPresenceChange: () => { changes += 1 },
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(getVoicePresence().length, 1)
  assert.equal(getVoicePresence()[0]?.wtNick, 'SmokePlayer', 'the snapshot extracts the nick before spaced parentheses')
  assert.ok(changes >= 1)

  const compactState = { ...state, member: { ...member, displayName: 'SmokePlayer(Tester)' } }
  client.emit('voiceStateUpdate', state, compactState)
  const compactPresence = getVoicePresence()[0]
  assert.equal(compactPresence?.displayName, 'SmokePlayer(Tester)')
  assert.equal(compactPresence?.wtNick, 'SmokePlayer', 'voice updates extract the same nick without a separating space')

  const leftState = { ...state, channelId: null, channel: null, member }
  guild.voiceStates.cache.delete(member.id)
  client.emit('voiceStateUpdate', state, leftState)
  assert.equal(getVoicePresence().length, 0)
  assert.ok(changes >= 2)

  // A watched channel the bot cannot view stays off the board.
  const hiddenState = { ...state, channel: { ...channel, viewable: false } }
  client.emit('voiceStateUpdate', leftState, hiddenState)
  assert.equal(getVoicePresence().length, 0, 'a channel hidden from the bot is not tracked')
  guild.voiceStates.cache.set(member.id, hiddenState)
  client.emit('channelUpdate', channel, hiddenState.channel)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(getVoicePresence().length, 0, 'the snapshot skips it too')
  guild.voiceStates.cache.delete(member.id)
  const refreshed = await refreshPlayerStatBoard(discordLikeClient as never, guild.id, true)
  assert.equal(refreshed.playerCount, 0)

  // A watched category takes every voice channel in it: a room a join-to-create bot opens there later
  // counts, a room of another category does not.
  db.addGuildChannel({ kind: 'voice', guildId: guild.id, channelId: 'category-1', clan: '' })
  const roomState = { ...state, channelId: 'room-1', channel: { id: 'room-1', name: 'Platoon 1', parentId: 'category-1' } }
  client.emit('voiceStateUpdate', leftState, roomState)
  assert.equal(getVoicePresence()[0]?.channelId, 'room-1', 'a room of a watched category is tracked')
  const otherRoomState = { ...state, channelId: 'room-2', channel: { id: 'room-2', name: 'Squad 1', parentId: 'category-2' } }
  client.emit('voiceStateUpdate', roomState, otherRoomState)
  assert.equal(getVoicePresence().length, 0, 'a room of another category is not')
  await tracker.stop()

  console.log('player-board voice smoke: OK')
} catch (error) {
  console.error('player-board voice smoke: FAIL', error)
  process.exitCode = 1
} finally {
  closeDb()
}
