import {
  ChannelType,
  DiscordAPIError,
  EmbedBuilder,
  RESTJSONErrorCodes,
  escapeMarkdown,
  type APIEmbed,
  type Client,
  type ClientEvents,
  type Guild,
  type GuildMember,
  type NewsChannel,
  type TextChannel,
  type VoiceBasedChannel,
  type VoiceChannel,
  type VoiceState,
} from 'discord.js'
import { createHash } from 'node:crypto'
import { subscribeBattleLifecycle } from '../battle-lifecycle.js'
import { mapConcurrent } from '../concurrency.js'
import { config } from '../config.js'
import {
  deleteBotState,
  getBotState,
  getClanSeasonContext,
  getDbWorkerPath,
  getPlatoonNickPlayers,
  getPlatoonPlayerRows,
  getPlatoonRatings,
  getPlatoonRoster,
  getPlatoonSetupAccountIds,
  getScoutStages,
  listBotStateKeys,
  setBotState,
} from '../db/index.js'
import { botText, type BotText } from '../i18n/index.js'
import { compareVoiceCandidates, PLATOON_SIZE, planPlatoons, type Candidate, type PlanResult } from '../platoons/plan.js'
import { ratePlatoonPlayers, type RatedMember, type RateInput, type RateOutput } from '../platoons/rate.js'
import { requestSquadronSetup, requestVoiceSetup, type SetupAccountRefresh } from '../platoons/setup-data.js'
import { scheduleSetupNeuralTraining } from '../platoons/setup-neural-runtime.js'
import {
  completeVoiceTeams, MAX_VOICE_SETUP_CANDIDATES, voiceTeamKey, voiceTeamPlanFromRecommendation,
  type VoiceSetupRequest, type VoiceTeamPlan,
} from '../platoons/setup-voice.js'
import { SETUP_ROLES, type SetupAssignment } from '../platoons/setup.js'
import { findSquadrons } from '../scout/report.js'
import { SCOUT_CLASSES, type ScoutClass } from '../scout/model.js'
import { fetchRatingsForTags } from '../wrpl/clan-info.js'
import { ensureUpdatedVehicleDict, publishedVehicleDictRevision, type VehicleDict } from '../wrpl/vehicles.js'
import { runWorkerTask } from '../workers/pool.js'
import { getLinkedDiscordPlayer } from './discord-player-link.js'
import { guildLocale } from './locale.js'
import { parseWtNick } from './voice-tracker.js'

/**
 * Platoon suggestions (/settings platoons set lobby: squadron: [channel:]):
 * the squadron's players gather in one voice channel, the lobby, and play
 * from the rooms beside it (the voice channels of its category, made by the
 * server's join-to-create hub or by hand). A post, edited in place (sent anew
 * at the channel's bottom once buried, sinksPost; gone once nobody has been in
 * voice for EMPTY_KEEP_MS, emptyVoicePost), suggests
 * who should play where — the most useful for the BR that plays now (the
 * post itself never says so; src/platoons/: identify.ts who they are, strength.ts how
 * useful, plan.ts the advice for every case). The bot moves nobody and
 * creates no room: the field commander decides. Ratings are never shown.
 *
 * A pass runs PASS_DEBOUNCE_MS after a voice or channel change in the lobby or beside
 * it, every TICK_MS (nick changes, the BR stage) and after a stored battle
 * (new strengths); passes of one server never overlap. Strengths are read in
 * worker task `read-platoon-players` and kept RATE_TTL_MS per member. State
 * per server — bot_state `platoons:<guildId>`.
 */

const KEY = 'platoons:'
const TICK_MS = 60_000
const PASS_DEBOUNCE_MS = 3_000
/** A stored battle changes strengths: one pass per server this long after a burst of them. */
const BATTLE_DEBOUNCE_MS = 30_000
const RATE_TTL_MS = 10 * 60_000
const SETUP_TTL_SEC = 120
/** The squadron's claninfo page (its roster) is reread this often while players are in voice; clan-info.ts throttles it too. */
const ROSTER_REFRESH_MS = 10 * 60_000
/**
 * With nobody in voice the post stays this long (a player stepping out keeps it), then goes, and comes back
 * at the channel's bottom with the next player: a standing «nobody is in voice» was clutter in a shared
 * channel (the owner's «канал замусорен», 2026-10-22, Test pechenka's расписание-и-сборы).
 */
const EMPTY_KEEP_MS = 10 * 60_000
const MEMBER_FETCH_CONCURRENCY = 4
/** Discord's limit on all of an embed's text. */
const EMBED_MAX = 6000
const FIELD_MAX = 1024

interface Settings {
  lobbyId: string
  /** The squadron's tag core. */
  clan: string
  /** The post's channel; null — the lobby's chat. */
  channelId: string | null
}

interface Stored {
  settings: Settings
  messageId: string | null
}

interface Rated {
  wtNick: string
  member: RatedMember
  at: number
}

interface Present {
  member: GuildMember
  channelId: string
}

type PostChannel = TextChannel | NewsChannel | VoiceChannel

let client: Client | null = null
let refreshSetupAccounts: SetupAccountRefresh | undefined
let stopping = false
let tickTimer: NodeJS.Timeout | null = null
let battleTimer: NodeJS.Timeout | null = null
let stopSetupTraining: (() => void) | null = null
let unsubscribeBattles: (() => void) | null = null
const debounce = new Map<string, NodeJS.Timeout>()
const running = new Map<string, Promise<void>>()
const again = new Set<string>()
const rated = new Map<string, Map<string, Rated>>()
const pendingAccountUpdates = new Map<string, Set<string>>()
const setups = new Map<string, Map<string, { until: number; assignments: Map<string, SetupAssignment>; teamPlan?: VoiceTeamPlan }>>()
const voiceSetups = new Map<string, { key: string; until: number; advice: PlannedVoiceAdvice }>()
const caps = new Map<string, number | null>()
const firstSeen = new Map<string, number>()
const rosterReadAt = new Map<string, number>()
const lastPost = new Map<string, string>()
/** Since when nobody has been in voice, per server (Date.now ms). */
const emptySince = new Map<string, number>()

const nowSec = () => Math.floor(Date.now() / 1000)

function read(guildId: string): Stored | null {
  const raw = getBotState(KEY + guildId)
  if (raw === null) return null
  try {
    const value = JSON.parse(raw) as { settings?: Partial<Settings>; messageId?: unknown }
    const settings = value.settings
    if (typeof settings?.lobbyId !== 'string' || typeof settings.clan !== 'string') return null
    return {
      settings: { lobbyId: settings.lobbyId, clan: settings.clan, channelId: typeof settings.channelId === 'string' ? settings.channelId : null },
      messageId: typeof value.messageId === 'string' ? value.messageId : null,
    }
  } catch {
    return null
  }
}

function write(guildId: string, stored: Stored): void {
  setBotState(KEY + guildId, JSON.stringify(stored))
}

function forget(guildId: string): void {
  deleteBotState(KEY + guildId)
  rated.delete(guildId)
  pendingAccountUpdates.delete(guildId)
  setups.delete(guildId)
  voiceSetups.delete(guildId)
  caps.delete(guildId)
  lastPost.delete(guildId)
  emptySince.delete(guildId)
}

export function platoonSettings(guildId: string): Settings | null {
  return read(guildId)?.settings ?? null
}

/** Where the post goes: the chosen channel, else the lobby's chat. */
function postChannel(guild: Guild, settings: Settings): PostChannel | null {
  const channel = guild.channels.cache.get(settings.channelId ?? settings.lobbyId)
  return channel?.type === ChannelType.GuildText || channel?.type === ChannelType.GuildAnnouncement
    || channel?.type === ChannelType.GuildVoice ? channel : null
}

/** /settings platoons set: the lobby, the squadron and the post's channel; a post left in another channel goes. */
export async function setupPlatoons(guild: Guild, settings: Settings): Promise<void> {
  const stored = read(guild.id)
  const samePost = stored !== null && (stored.settings.channelId ?? stored.settings.lobbyId) === (settings.channelId ?? settings.lobbyId)
  if (stored !== null && !samePost) await deletePost(guild, stored)
  write(guild.id, { settings, messageId: samePost ? stored.messageId : null })
  rated.delete(guild.id)
  voiceSetups.delete(guild.id)
  lastPost.delete(guild.id)
  schedule(guild.id, 0)
}

/** /settings platoons remove: the suggestions stop, the post goes. */
export async function removePlatoons(guild: Guild): Promise<boolean> {
  const stored = read(guild.id)
  if (stored === null) return false
  forget(guild.id)
  await deletePost(guild, stored)
  return true
}

/** The lobby or the post's channel deleted: the suggestions stop. */
export function forgetPlatoonChannel(guild: Guild, channelId: string): void {
  const stored = read(guild.id)
  if (stored === null || (stored.settings.lobbyId !== channelId && stored.settings.channelId !== channelId)) return
  forget(guild.id)
  void deletePost(guild, stored).catch((error: unknown) => {
    console.warn(`[platoons] server ${guild.id}: failed deleting post after channel ${channelId} removal:`, error)
  })
  console.log(`[platoons] server ${guild.id}: channel ${channelId} was deleted, the suggestions are off`)
}

export function forgetPlatoonGuild(guildId: string): void {
  forget(guildId)
}

async function deletePost(guild: Guild, stored: Stored): Promise<void> {
  const channel = postChannel(guild, stored.settings)
  if (stored.messageId !== null && channel !== null) await channel.messages.delete(stored.messageId).catch(() => undefined)
}

export function startPlatoons(readyClient: Client, refreshAccounts?: SetupAccountRefresh): void {
  client = readyClient
  refreshSetupAccounts = refreshAccounts
  stopping = false
  readyClient.on('voiceStateUpdate', onVoice)
  readyClient.on('channelUpdate', onChannelUpdate)
  stopSetupTraining?.()
  stopSetupTraining = scheduleSetupNeuralTraining(() => trainingSquadrons(readyClient))
  tickTimer = setInterval(() => {
    for (const guildId of configuredGuilds()) schedule(guildId, 0)
  }, TICK_MS)
  tickTimer.unref()
  unsubscribeBattles = subscribeBattleLifecycle((event) => {
    if (event.kind !== 'committed' || battleTimer !== null) return
    battleTimer = setTimeout(() => {
      battleTimer = null
      // New battles change strengths: each member is read afresh at the next pass.
      rated.clear()
      for (const guildId of configuredGuilds()) schedule(guildId, 0)
    }, BATTLE_DEBOUNCE_MS)
    battleTimer.unref()
  })
  for (const guildId of configuredGuilds()) schedule(guildId, 0)
}

export async function stopPlatoons(): Promise<void> {
  refreshSetupAccounts = undefined
  stopping = true
  stopSetupTraining?.()
  stopSetupTraining = null
  client?.off('voiceStateUpdate', onVoice)
  client?.off('channelUpdate', onChannelUpdate)
  if (tickTimer) clearInterval(tickTimer)
  tickTimer = null
  if (battleTimer) clearTimeout(battleTimer)
  battleTimer = null
  unsubscribeBattles?.()
  unsubscribeBattles = null
  for (const timer of debounce.values()) clearTimeout(timer)
  debounce.clear()
  pendingAccountUpdates.clear()
  await Promise.allSettled([...running.values()])
}

function configuredGuilds(): string[] {
  return listBotStateKeys(KEY).map((key) => key.slice(KEY.length))
}

function trainingSquadrons(readyClient: Client): string[] {
  const squadrons: string[] = []
  for (const guildId of configuredGuilds()) {
    const guild = readyClient.guilds.cache.get(guildId)
    const settings = read(guildId)?.settings
    if (!guild || !settings) continue
    const lobby = guild.channels.cache.get(settings.lobbyId)
    if (lobby?.type === ChannelType.GuildVoice && postChannel(guild, settings)) squadrons.push(settings.clan)
  }
  return squadrons
}

function onVoice(before: VoiceState, after: VoiceState): void {
  if (stopping) return
  const settings = read(after.guild.id)?.settings
  if (!settings) return
  const parentId = after.guild.channels.cache.get(settings.lobbyId)?.parentId ?? null
  // A deafen counts too: a deafened player in the lobby is not placed.
  const watched = (channel: VoiceBasedChannel | null) =>
    channel !== null && (channel.id === settings.lobbyId || (parentId !== null && channel.parentId === parentId))
  if (watched(before.channel) || watched(after.channel)) schedule(after.guild.id, PASS_DEBOUNCE_MS)
}

function onChannelUpdate(...[before, after]: ClientEvents['channelUpdate']): void {
  if (stopping || before.isDMBased() || after.isDMBased()) return
  const settings = read(after.guild.id)?.settings
  if (!settings) return
  const parentId = after.guild.channels.cache.get(settings.lobbyId)?.parentId ?? null
  // Channel IDs survive renames; moves and visibility edits can change the room list too.
  const watched = (channel: typeof before) => channel.id === parentId || (channel.type === ChannelType.GuildVoice
    && (channel.id === settings.lobbyId || (parentId !== null && channel.parentId === parentId)))
  if (watched(before) || watched(after)) schedule(after.guild.id, PASS_DEBOUNCE_MS)
}

function schedule(guildId: string, delayMs: number): void {
  if (stopping) return
  const pending = debounce.get(guildId)
  if (pending) clearTimeout(pending)
  const timer = setTimeout(() => {
    debounce.delete(guildId)
    run(guildId)
  }, delayMs)
  timer.unref()
  debounce.set(guildId, timer)
}

/** One pass per server at a time; a request meanwhile runs one more after it. */
function run(guildId: string): void {
  if (running.has(guildId)) {
    again.add(guildId)
    return
  }
  const guild = client?.guilds.cache.get(guildId)
  if (!guild) return
  const task = pass(guild)
    .catch((error: unknown) => console.warn(`[platoons] server ${guildId}: the pass failed:`, error))
    .finally(() => {
      running.delete(guildId)
      if (again.delete(guildId)) run(guildId)
    })
  running.set(guildId, task)
}

async function pass(guild: Guild): Promise<void> {
  const stored = read(guild.id)
  if (stored === null) return
  const { settings } = stored
  const lobby = guild.channels.cache.get(settings.lobbyId)
  if (lobby?.type !== ChannelType.GuildVoice) return
  const rooms = roomsBeside(lobby)
  const present = await presentIn(guild, new Set([lobby.id, ...rooms.map((room) => room.id)]))
  const now = nowSec()
  const resolvedNicks = pendingAccountUpdates.get(guild.id)
  if (resolvedNicks !== undefined) {
    // Invalidate at the next pass, after any in-flight worker result was cached.
    pendingAccountUpdates.delete(guild.id)
    setups.delete(guild.id)
    voiceSetups.delete(guild.id)
    const cache = rated.get(guild.id)
    for (const [id, { member: { identity } }] of cache ?? []) {
      if (identity.wtUserId === null && identity.rosterNick !== null && resolvedNicks.has(identity.rosterNick)) cache?.delete(id)
    }
  }
  trackFirstSeen(guild.id, present, now)
  // The roster tells members from guests: read while someone is there to place.
  if (present.length > 0) refreshRoster(guild.id, settings.clan)
  const ratings = await rate(guild.id, settings.clan, present, now)
  const list = present.map(({ member, channelId }): Candidate => {
    const rating = ratings.get(member.id)?.member
    return {
      userId: member.id,
      room: channelId === lobby.id ? null : channelId,
      deaf: member.voice.deaf === true,
      standing: rating?.identity.standing ?? 'unknown',
      strength: rating?.strength ?? 0,
      since: firstSeen.get(`${guild.id}:${member.id}`) ?? now,
    }
  })
  const nicks = new Map(present.map(({ member }) => [member.id, parseWtNick(member.displayName || member.user.username)]))
  const planned = await plannedVoiceAdvice(guild.id, settings.clan, caps.get(guild.id) ?? null,
    rooms.map((room) => room.id), list, ratings, nicks, now, undefined,
    (settings.channelId ?? settings.lobbyId) === config.platoonSetupChannelId)
  const current = read(guild.id)
  if (stopping || !current || current.settings.lobbyId !== settings.lobbyId
    || current.settings.clan !== settings.clan || current.settings.channelId !== settings.channelId) return
  await publish(guild, current, { lobbyId: lobby.id, rooms: new Map(rooms.map((room) => [room.id, room.name])), list, ratings, nicks, ...planned })
}

interface PlannedVoiceAdvice {
  plan: PlanResult
  assignments: ReadonlyMap<string, SetupAssignment>
  teamPlans?: ReadonlyMap<string, VoiceTeamPlan>
}

function setupIdentity(id: string, ratings: Advice['ratings'], nicks: ReadonlyMap<string, string>) {
  const identity = ratings.get(id)?.member.identity
  const wtUserId = identity?.wtUserId
  return { nick: identity?.rosterNick || identity?.wtNick || nicks.get(id) || '?', ...(wtUserId ? { wtUserId } : {}) }
}

/** Plan from one replay snapshot and keep the voice-strength plan when the worker is unavailable. */
export async function plannedVoiceAdvice(guildId: string, clan: string, cap: number | null, roomIds: readonly string[],
  list: readonly Candidate[], ratings: Advice['ratings'], nicks: ReadonlyMap<string, string>, now: number, recommend = requestVoiceSetup,
  vehicleAlternatives = false,
): Promise<PlannedVoiceAdvice> {
  const plan = planPlatoons(roomIds, list)
  const fallback: PlannedVoiceAdvice = { plan, assignments: new Map() }
  if (cap === null || completeVoiceTeams(plan).length === 0) {
    voiceSetups.delete(guildId)
    setups.delete(guildId)
    return fallback
  }
  const candidates = list.filter((candidate) => candidate.standing !== 'guest' && (candidate.room !== null || !candidate.deaf))
    .sort(compareVoiceCandidates)
    .map((candidate) => ({ ...candidate, ...setupIdentity(candidate.userId, ratings, nicks) }))
  if (candidates.length > MAX_VOICE_SETUP_CANDIDATES) {
    voiceSetups.delete(guildId)
    const fallbackTeams = await plannedTeamAssignments(guildId, clan, cap, plan, ratings, nicks, now, undefined, vehicleAlternatives)
    return { plan, ...fallbackTeams }
  }
  setups.delete(guildId)
  const request: VoiceSetupRequest = { clan, roomIds, candidates, ...(vehicleAlternatives ? { vehicleAlternatives: true } : {}) }
  const key = JSON.stringify([cap, publishedVehicleDictRevision(), request])
  const cached = voiceSetups.get(guildId)
  if (cached?.key === key && now < cached.until) return cached.advice
  try {
    const result = await recommend(request, now)
    if (result.cap !== cap) return fallback
    const teamPlans = result.teamPlans?.length ? new Map(result.teamPlans.map(teamPlan => [teamPlan.teamKey, teamPlan])) : undefined
    const advice: PlannedVoiceAdvice = {
      plan: result.plan,
      assignments: new Map(result.assignments),
      ...(teamPlans ? { teamPlans } : {}),
    }
    voiceSetups.set(guildId, { key, until: now + SETUP_TTL_SEC, advice })
    return advice
  } catch (error) {
    console.warn('[platoons] voice setup unavailable:', error)
    return fallback
  }
}

async function plannedTeamAssignments(guildId: string, clan: string, cap: number | null, plan: PlanResult, ratings: Advice['ratings'],
  nicks: ReadonlyMap<string, string>, now: number, recommend = requestSquadronSetup, vehicleAlternatives = false,
): Promise<{ assignments: ReadonlyMap<string, SetupAssignment>; teamPlans?: ReadonlyMap<string, VoiceTeamPlan> }> {
  const groups = completeVoiceTeams(plan)
  if (cap == null || groups.length === 0) {
    setups.delete(guildId)
    return { assignments: new Map() }
  }
  const previous = setups.get(guildId)
  const next = new Map<string, { until: number; assignments: Map<string, SetupAssignment>; teamPlan?: VoiceTeamPlan }>()
  const assigned = await mapConcurrent(groups, 2, async (group): Promise<{ assignments: Map<string, SetupAssignment>; teamPlan?: VoiceTeamPlan }> => {
    const ids = [...group].sort()
    const candidates = ids.map((id, key) => ({ key, ...setupIdentity(id, ratings, nicks), required: true }))
    const key = JSON.stringify([clan, cap, publishedVehicleDictRevision(), ids, candidates, vehicleAlternatives])
    const cached = previous?.get(key)
    if (cached && now < cached.until) {
      next.set(key, cached)
      return cached
    }
    try {
      const result = await recommend({ clan, candidates, ...(vehicleAlternatives ? { vehicleAlternatives: true } : {}) }, now, 'normal')
      if (result.cap !== cap) return { assignments: new Map<string, SetupAssignment>() }
      const primary = result.recommendations[0]
      const assignments = new Map<string, SetupAssignment>()
      for (const assignment of primary?.assignments ?? []) {
        const id = ids[assignment.key]
        if (id !== undefined) assignments.set(id, assignment)
      }
      const teamPlan = voiceTeamPlanFromRecommendation(ids, primary, seatKey => ids[seatKey])
      const entry = { until: now + SETUP_TTL_SEC, assignments, ...(teamPlan ? { teamPlan } : {}) }
      next.set(key, entry)
      return entry
    } catch (error) {
      console.warn('[platoons] setup advice unavailable:', error)
      if (cached) next.set(key, cached)
      return cached ?? { assignments: new Map<string, SetupAssignment>() }
    }
  })
  setups.set(guildId, next)
  const assignments = new Map(assigned.flatMap(entry => [...entry.assignments]))
  const teamPlans = new Map(assigned.flatMap(entry => entry.teamPlan ? [[entry.teamPlan.teamKey, entry.teamPlan] as const] : []))
  return { assignments, ...(teamPlans.size ? { teamPlans } : {}) }
}

/** Score complete teams independently when the voice pool exceeds the shared read budget. */
export async function plannedAssignments(guildId: string, clan: string, cap: number | null, plan: PlanResult, ratings: Advice['ratings'],
  nicks: ReadonlyMap<string, string>, now: number, recommend = requestSquadronSetup, vehicleAlternatives = false,
): Promise<ReadonlyMap<string, SetupAssignment>> {
  return (await plannedTeamAssignments(guildId, clan, cap, plan, ratings, nicks, now, recommend, vehicleAlternatives)).assignments
}

/** The voice channels of the lobby's category the bot can see, in Discord's order (position, then age). */
function roomsBeside(lobby: VoiceChannel): VoiceChannel[] {
  return [...(lobby.parent?.children.cache.values() ?? [])]
    .filter((channel): channel is VoiceChannel => channel.type === ChannelType.GuildVoice && channel.id !== lobby.id && channel.viewable)
    .sort((a, b) => a.rawPosition - b.rawPosition || (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
}

/**
 * Members in the lobby and the rooms, bots aside. GUILD_CREATE brings voice states without members, so
 * after a restart the missing ones are fetched (one REST call each): a member left out gets no advice.
 */
async function presentIn(guild: Guild, channelIds: ReadonlySet<string>): Promise<Present[]> {
  const states = [...guild.voiceStates.cache.values()].filter((state) => state.channelId !== null && channelIds.has(state.channelId))
  const members = await mapConcurrent(states, MEMBER_FETCH_CONCURRENCY, (state) =>
    state.member ? Promise.resolve(state.member) : guild.members.fetch(state.id).catch(() => null))
  return states.flatMap((state, index) => {
    const member = members[index]
    return member && !member.user.bot ? [{ member, channelId: state.channelId! }] : []
  })
}

function trackFirstSeen(guildId: string, present: readonly Present[], now: number): void {
  const here = new Set(present.map((item) => `${guildId}:${item.member.id}`))
  for (const key of firstSeen.keys()) if (key.startsWith(`${guildId}:`) && !here.has(key)) firstSeen.delete(key)
  for (const key of here) if (!firstSeen.has(key)) firstSeen.set(key, now)
}

function refreshRoster(guildId: string, clan: string): void {
  const last = rosterReadAt.get(guildId) ?? 0
  if (Date.now() - last < ROSTER_REFRESH_MS) return
  rosterReadAt.set(guildId, Date.now())
  const tags = findSquadrons(clan, 1)[0]?.tags ?? []
  if (tags.length > 0) {
    void fetchRatingsForTags(tags.slice(0, 8)).catch((error: unknown) =>
      console.warn(`[platoons] the roster of ${clan} was not refreshed:`, error))
  }
}

/** The members' identities and strengths: cached ones younger than RATE_TTL_MS, the rest read in a worker. */
async function rate(guildId: string, clan: string, present: readonly Present[], nowAt: number): Promise<Map<string, Rated>> {
  const cache = rated.get(guildId) ?? new Map<string, Rated>()
  rated.set(guildId, cache)
  const now = nowAt * 1000
  const season = getClanSeasonContext(nowAt)
  const activeCap = season.currentStage?.maxBr ?? null
  const wanted = present.map(({ member }) => ({
    userId: member.id,
    ...(getLinkedDiscordPlayer(member.id) ?? { wtNick: parseWtNick(member.displayName || member.user.username) }),
  }))
  if (wanted.length === 0) {
    caps.set(guildId, activeCap)
    cache.clear()
    return cache
  }
  const capChanged = caps.get(guildId) !== activeCap
  const stale = wanted.filter((item) => {
    const entry = cache.get(item.userId)
    return capChanged || entry === undefined || entry.wtNick !== item.wtNick || now - entry.at > RATE_TTL_MS
  })
  if (stale.length > 0) {
    const input: RateInput = {
      clanCore: clan,
      members: stale,
      now: nowAt,
      seasonFrom: season.season?.startsAt ?? 0,
    }
    try {
      const output = await readRatings(input)
      caps.set(guildId, output.cap)
      for (const member of output.members) {
        const wtNick = stale.find((item) => item.userId === member.userId)?.wtNick ?? ''
        cache.set(member.userId, { wtNick, member, at: now })
      }
      if (!stopping && refreshSetupAccounts && output.cap !== null) {
          const eligible = output.members.filter(member => member.identity.standing !== 'guest')
          .sort((a, b) => a.battles - b.battles)
          const missingRosterNicks = eligible.flatMap(({ identity }) =>
            identity.wtUserId === null && !identity.guessed ? identity.rosterNick ?? [] : [])
          refreshSetupAccounts([...new Set(eligible.flatMap(member => member.identity.wtUserId ?? []))],
            [...new Set(missingRosterNicks)], (resolvedNick) => {
              if (stopping || read(guildId)?.settings.clan !== clan) return
              const changed = pendingAccountUpdates.get(guildId) ?? new Set<string>()
              if (resolvedNick !== undefined) changed.add(resolvedNick)
              pendingAccountUpdates.set(guildId, changed)
              schedule(guildId, PASS_DEBOUNCE_MS)
            })
      }
    } catch (error) {
      if (capChanged) {
        caps.set(guildId, activeCap)
        for (const entry of cache.values()) {
          entry.at = 0
          entry.member = { ...entry.member, vehicle: null, capBattles: 0 }
        }
      }
      console.warn(`[platoons] server ${guildId}: strengths not read, the last known are used:`, error)
    }
  }
  const here = new Set(wanted.map((item) => item.userId))
  for (const userId of cache.keys()) if (!here.has(userId)) cache.delete(userId)
  return cache
}

async function readRatings(input: RateInput): Promise<RateOutput> {
  const dbPath = getDbWorkerPath()
  if (dbPath === null) {
    return ratePlatoonPlayers(input, {
      roster: (clanCore) => getPlatoonRoster(clanCore),
      accounts: (keys) => getPlatoonNickPlayers(keys),
      accountIds: (keys, beforeTs) => getPlatoonSetupAccountIds(keys, beforeTs),
      rows: (userIds, fromTs, toTs) => getPlatoonPlayerRows(userIds, fromTs, toTs),
      stages: () => getScoutStages(),
      ratings: (nicks, sinceTs) => getPlatoonRatings(nicks, sinceTs),
    })
  }
  return runWorkerTask({ kind: 'read-platoon-players', input: { dbPath, ...input } }, { priority: 'normal', timeoutMs: 60_000 })
}

export interface Advice {
  lobbyId: string
  /** Room ID → its name, in Discord's order. */
  rooms: ReadonlyMap<string, string>
  plan: PlanResult
  list: readonly Candidate[]
  ratings: ReadonlyMap<string, Pick<Rated, 'member'>>
  /** User ID → the WT nick of their server name: the line's name when the strengths were not read. */
  nicks: ReadonlyMap<string, string>
  assignments?: ReadonlyMap<string, SetupAssignment>
  teamPlans?: ReadonlyMap<string, VoiceTeamPlan>
}

/**
 * Whether a changed post goes anew to the channel's bottom instead of an edit: other messages came after it
 * (a busy channel: a gathering's replies, screenshots) while someone is in voice, so the current suggestions
 * stand where readers look; with nobody in voice, or no last message known, it is edited where it is.
 */
export function sinksPost(lastMessageId: string | null, messageId: string | null, someone: boolean): boolean {
  return someone && messageId !== null && lastMessageId !== null && lastMessageId !== messageId
}

/**
 * The post when nobody has been in voice for `emptyForMs`: drawn empty for EMPTY_KEEP_MS (a player stepping
 * out keeps it), then dropped; with no post, none is sent (a restart or a deploy posts nothing).
 */
export function emptyVoicePost(messageId: string | null, emptyForMs: number): 'draw' | 'drop' | 'skip' {
  return messageId === null ? 'skip' : emptyForMs >= EMPTY_KEEP_MS ? 'drop' : 'draw'
}

/** The empty post goes (emptyVoicePost); a refusal other than a message already gone is tried again after another EMPTY_KEEP_MS. */
async function dropPost(guild: Guild, channel: PostChannel, messageId: string): Promise<void> {
  try {
    await channel.messages.delete(messageId)
  } catch (error) {
    if (!(error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMessage)) {
      emptySince.set(guild.id, Date.now())
      console.warn(`[platoons] server ${guild.id}: the empty post was not deleted:`, error)
      return
    }
  }
  lastPost.delete(guild.id)
  // /settings may have moved the post meanwhile: only this post's ID is cleared.
  const current = read(guild.id)
  if (current !== null && current.messageId === messageId) write(guild.id, { ...current, messageId: null })
}

/**
 * The post: edited in place, sent anew at the bottom when buried (sinksPost) or gone, left alone when
 * unchanged, dropped once nobody has been in voice for EMPTY_KEEP_MS (emptyVoicePost).
 */
async function publish(guild: Guild, stored: Stored, advice: Advice): Promise<void> {
  const channel = postChannel(guild, stored.settings)
  if (channel === null) return
  if (advice.list.length > 0) emptySince.delete(guild.id)
  else {
    const since = emptySince.get(guild.id) ?? Date.now()
    emptySince.set(guild.id, since)
    const action = emptyVoicePost(stored.messageId, Date.now() - since)
    if (action === 'skip') return
    if (action === 'drop' && stored.messageId !== null) return dropPost(guild, channel, stored.messageId)
  }
  const t = botText(guildLocale(guild.id, guild.preferredLocale))
  const vehicles = await ensureUpdatedVehicleDict().catch(() => ({} as VehicleDict))
  const setupChannel = channel.id === config.platoonSetupChannelId
  const embed = advicePost(t, caps.get(guild.id) ?? null, advice, vehicles, setupChannel)
  const payload = { content: '', embeds: [embed], components: [], allowedMentions: { parse: [] } }
  const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  if (lastPost.get(guild.id) === hash) return
  try {
    const buried = sinksPost(channel.lastMessageId, stored.messageId, advice.list.length > 0)
    if (stored.messageId !== null && !buried) {
      try {
        await channel.messages.edit(stored.messageId, payload)
        lastPost.set(guild.id, hash)
        return
      } catch (error) {
        if (!(error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMessage)) throw error
      }
    }
    const message = await channel.send(payload)
    lastPost.set(guild.id, hash)
    // /settings may have moved the post meanwhile: the ID is kept for the same channel only.
    const current = read(guild.id)
    if (current !== null && (current.settings.channelId ?? current.settings.lobbyId) === channel.id) write(guild.id, { ...current, messageId: message.id })
    // The buried one goes once the new one stands, so the channel is never without the post.
    if (buried && stored.messageId !== null) {
      await channel.messages.delete(stored.messageId).catch((error: unknown) => {
        if (!(error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMessage)) {
          console.warn(`[platoons] server ${guild.id}: the buried post was not deleted:`, error)
        }
      })
    }
  } catch (error) {
    // Without the permissions the same post is not tried again until it changes.
    const denied = error instanceof DiscordAPIError
      && (error.code === RESTJSONErrorCodes.MissingPermissions || error.code === RESTJSONErrorCodes.MissingAccess)
    if (denied) lastPost.set(guild.id, hash)
    console.warn(`[platoons] server ${guild.id}: the post failed:`, error)
  }
}

const CLASS_ORDER: readonly ScoutClass[] = ['T', 'L', 'AA', 'F', 'H']

/** Render the platoon suggestions and first-spawn vehicle board. */
export function advicePost(t: BotText, cap: number | null, advice: Advice, vehicles: VehicleDict, setupChannel = false): APIEmbed {
  type TeamPlayer = { userId: string; render(): string }
  const p = t.platoons
  const { plan, list, ratings } = advice
  const nick = (userId: string) => {
    const identity = ratings.get(userId)?.member.identity
    return escapeMarkdown(identity?.rosterNick ?? identity?.wtNick ?? advice.nicks.get(userId) ?? '?')
  }
  const exceedsCap = (br: number | undefined) => br !== undefined && cap !== null && br > cap
  const needsLoadoutCheck = (maxBr: number | undefined) => cap !== null && (maxBr === undefined || maxBr > cap)
  let checkLoadouts = false
  const ratedVehicle = (userId: string) => {
    const id = ratings.get(userId)?.member.vehicle
    const info = id ? vehicles[id] : undefined
    return exceedsCap(info?.groundRbBr) ? undefined : info
  }
  const setupSeat = (userId: string) => {
    const assignment = advice.assignments?.get(userId)
    if (!assignment) return null
    const info = assignment.vehicleId ? vehicles[assignment.vehicleId] : undefined
    return { assignment, info, available: exceedsCap(info?.groundRbBr) ? null : assignment.vehicle }
  }
  const appendSection = (blocks: string[], rows: readonly string[]) => {
    const [first, ...rest] = rows
    if (first === undefined) return
    blocks.push(blocks.length ? `\n${first}` : first, ...rest)
  }
  const counterSection = (players: readonly TeamPlayer[]) => {
    if (players.length !== PLATOON_SIZE) return null
    const teamPlan = advice.teamPlans?.get(voiceTeamKey(players.map(({ userId }) => userId)))
    if (!teamPlan?.counterPlans.length) return null
    const reserveIds = new Set(teamPlan.reserveUserIds)
    const conditions: string[] = []
    const activeIds = new Set<string>()
    for (const plan of teamPlan.counterPlans) {
      const swaps = plan.swaps.flatMap((swap) => {
        if (reserveIds.size > 0 && !reserveIds.has(swap.userId)) return []
        const info = vehicles[swap.vehicleId]
        if (exceedsCap(info?.groundRbBr)) return []
        const checkLoadout = swap.toRole === 'air' && needsLoadoutCheck(info?.groundRbMaxBr)
        if (checkLoadout && !setupChannel) checkLoadouts = true
        activeIds.add(swap.userId)
        const note = checkLoadout && setupChannel ? ` (${p.tags.checkLoadoutBr})` : ''
        return [`• **${nick(swap.userId)}** — ${escapeMarkdown(swap.vehicle)}${note}`]
      })
      if (swaps.length) conditions.push([`**${p.counterTriggers[plan.trigger]}**`, ...swaps].join('\n'))
    }
    const [first, ...rest] = conditions
    if (first === undefined) return null
    const reserves = teamPlan.reserveUserIds.filter(id => activeIds.has(id))
    if (setupChannel) {
      const waiting = players.filter(({ userId }) => reserves.includes(userId))
      const [firstReserve, ...otherReserves] = waiting.map(({ render }) => render())
      const blocks = firstReserve === undefined ? [] : [`**${p.reserveSetup}**\n${firstReserve}`, ...otherReserves]
      const header = [`**${p.counterSwapsHeading}**`, ...(rest.length ? [p.chooseCounterPlan] : [])].join('\n')
      appendSection(blocks, [`${header}\n\n${first}`, ...rest.map(condition => `\n${condition}`)])
      return { reserves, blocks }
    }
    if (!reserves.length) return { reserves, blocks: [`**${p.counterSwapsHeading}**\n${first}`, ...rest] }
    const names = reserves.map(id => `**${nick(id)}**`).join(', ')
    return { reserves, blocks: [`**${p.holdInReserve}**\n${names}`, first, ...rest] }
  }
  const teamRows = (players: readonly TeamPlayer[], reserves: readonly string[]): string[] => {
    if (!setupChannel) {
      let previousRole: SetupAssignment['role'] | undefined
      return players.filter(({ userId }) => !reserves.includes(userId)).map(({ userId, render }, index) => {
        const role = advice.assignments?.get(userId)?.role
        const newGroup = index > 0 && role !== previousRole
        previousRole = role
        const row = render()
        return newGroup ? `\n${row}` : row
      })
    }
    const groups = new Map<ScoutClass | 'unknown', [string, ...string[]]>()
    const other: string[] = []
    let assigned = 0
    let equipped = 0
    for (const { userId, render } of players) {
      const seat = setupSeat(userId)
      if (seat) assigned++
      if (seat?.available) equipped++
      if (reserves.includes(userId)) continue
      const row = render()
      if (!seat?.available) {
        other.push(row)
        continue
      }
      const cls = seat.info?.cls
      const category = cls === undefined || cls === '?' ? 'unknown' : cls
      const group = groups.get(category)
      if (group) group.push(row)
      else groups.set(category, [row])
    }
    const blocks: string[] = []
    if (cap !== null && players.length === PLATOON_SIZE) {
      if (assigned === 0) blocks.push(p.setupUnavailable)
      else if (equipped < PLATOON_SIZE) blocks.push(p.equippedSeats(equipped, PLATOON_SIZE))
    }
    for (const category of [...SCOUT_CLASSES, 'unknown'] as const) {
      const group = groups.get(category)
      if (!group) continue
      const [first, ...rest] = group
      appendSection(blocks, [`**${t.scout.groups[category]} · ${group.length}**\n${first}`, ...rest])
    }
    appendSection(blocks, other)
    return blocks
  }
  const classOf = (userId: string): ScoutClass | null => {
    const cls = ratedVehicle(userId)?.cls
    return cls === undefined || cls === '?' ? null : cls
  }
  const setupHistory = (assignment: SetupAssignment) => {
    if (assignment.confirmed || assignment.evidence === 'confirmed') return undefined
    if (assignment.vehicleCapStarts) return assignment.formerRatingCapStarts === assignment.vehicleCapStarts
      ? p.tags.formerVehicleRatingHistory : undefined
      if (assignment.evidence === 'played') return undefined
    if (assignment.otherModeUse) return p.tags.otherModeVehicleHistory
      if (assignment.evidence === 'account') return undefined
    return p.tags.confirmSetup
  }
  const setupVehicleLabel = (name: string, assignment: SetupAssignment, info: VehicleDict[string] | undefined, primary: boolean) => {
    const notes: string[] = []
    if (assignment.role === 'air' && needsLoadoutCheck(info?.groundRbMaxBr)) notes.push(p.tags.checkLoadoutBr)
    if (assignment.role === 'drone') notes.push(p.tags.checkScoutUav)
    const history = primary ? setupHistory(assignment) : undefined
    if (history) notes.push(history)
    if (info?.modificationsIncluded) notes.push(p.modificationsIncluded)
    const label = escapeMarkdown(name)
    return `${primary ? `**${label}**` : label}${notes.length ? ` (${notes.join(', ')})` : ''}`
  }
  const line = (userId: string, extra: readonly string[] = [], suggested = true) => {
    const member = ratings.get(userId)?.member
    const parts: string[] = []
    const showVehicle = !setupChannel || suggested
    const seat = showVehicle ? setupSeat(userId) : null
    const vehicle = showVehicle ? ratedVehicle(userId) : undefined
    const cls = classOf(userId)
    if (seat) {
      const { assignment, info, available } = seat
      if (setupChannel && available) {
        parts.push(setupVehicleLabel(available, assignment, info, true))
        const backups: string[] = []
        for (const alternative of assignment.alternatives ?? []) {
          const alternateInfo = vehicles[alternative.vehicleId]
          if (exceedsCap(alternateInfo?.groundRbBr)) continue
          backups.push(setupVehicleLabel(alternative.vehicle, assignment, alternateInfo, false))
        }
        if (backups.length) parts.push(backups.join(' / '))
      } else if (setupChannel) {
        parts.push(p.tags.noSetupVehicle, p.setupRoles[assignment.role])
      } else {
        const assignedClass = available ? info?.cls : undefined
        const role = assignment.role !== 'drone' && assignedClass !== undefined && assignedClass !== '?'
          ? p.classes[assignedClass] : p.setupRoles[assignment.role]
        parts.push(available ? `${escapeMarkdown(available)} · ${role}` : role)
        if (suggested && available && assignment.role === 'air' && needsLoadoutCheck(info?.groundRbMaxBr)) checkLoadouts = true
        const history = !available || assignment.role === 'drone' ? p.tags.confirmSetup : setupHistory(assignment)
        if (history) parts.push(history)
      }
    } else if (vehicle) {
      if (setupChannel) parts.push(p.tags.historicalVehicle)
      const name = setupChannel ? escapeMarkdown(vehicle.name) : vehicle.name
      parts.push(`${name}${cls ? ` · ${p.classes[cls]}` : ''}`)
      if (suggested && (cls === 'F' || cls === 'H') && needsLoadoutCheck(vehicle.groundRbMaxBr)) {
        if (setupChannel) parts.push(p.tags.checkLoadoutBr)
        else checkLoadouts = true
      }
    } else if (showVehicle && member?.identity.standing === 'member' && member.capBattles === 0) parts.push(p.tags.noBattles)
    if (member?.identity.guessed && member.identity.rosterNick) parts.push(p.tags.guessed(escapeMarkdown(member.identity.rosterNick)))
    if (member?.identity.standing === 'unknown') parts.push(p.tags.unknown)
    parts.push(...extra)
    const player = `**${nick(userId)}**`
    return parts.length ? `${player} — ${parts.join(setupChannel ? ' · ' : ', ')}` : player
  }
  // By role, then nick: the order of a lineup never ranks its players.
  const byRole = (a: string, b: string) => {
    const ra = advice.assignments?.get(a)?.role
    const rb = advice.assignments?.get(b)?.role
    if (ra || rb) return (ra === undefined ? SETUP_ROLES.length : SETUP_ROLES.indexOf(ra))
      - (rb === undefined ? SETUP_ROLES.length : SETUP_ROLES.indexOf(rb)) || nick(a).localeCompare(nick(b), t.intl)
    const ca = classOf(a)
    const cb = classOf(b)
    return (ca === null ? 9 : CLASS_ORDER.indexOf(ca)) - (cb === null ? 9 : CLASS_ORDER.indexOf(cb)) || nick(a).localeCompare(nick(b), t.intl)
  }
  const channel = (id: string | null) => `<#${id ?? advice.lobbyId}>`
  const from = (id: string | null) => (id === null ? [] : [p.tags.from(channel(id))])
  // Where a room's player is suggested to go: another room or a new platoon.
  const goes = new Map<string, string>()
  for (const room of plan.rooms) {
    for (const call of room.calls) goes.set(call.userId, channel(room.roomId))
    if (room.swap) goes.set(room.swap.userId, channel(room.roomId))
  }
  for (const platoon of plan.platoons) for (const call of platoon) goes.set(call.userId, p.tags.newPlatoon)

  type TeamField = { name: string; blocks: string[]; preserveRows?: boolean }
  const fields: TeamField[] = []
  const teamsWithCounters: TeamField[] = []
  const addTeamField = (name: string, team: readonly TeamPlayer[], extra: readonly string[] = []) => {
    const counters = counterSection(team)
    const rows = teamRows(team, counters?.reserves ?? [])
    if (setupChannel && counters?.reserves.length && rows[0] !== undefined) rows[0] = `**${p.spawnNow}**\n${rows[0]}`
    const counterBlocks = counters?.blocks ?? []
    const blocks = setupChannel ? rows : counterBlocks
    appendSection(blocks, setupChannel ? counterBlocks : rows)
    blocks.push(...extra)
    const destination = counters ? teamsWithCounters : fields
    destination.push({ name, blocks, preserveRows: team.length === PLATOON_SIZE })
  }
  for (const room of plan.rooms) {
    const here = list.filter((item) => item.room === room.roomId)
    if (here.length === 0) continue
    const players = here.filter((item) => item.standing !== 'guest')
    const leaving = players.filter((item) => !room.lineup.includes(item.userId)).map((item) => item.userId).sort(byRole)
    const team = [
      ...[...room.lineup].sort(byRole).map(userId => ({ userId, render: () => line(userId) })),
      ...room.calls.map(({ userId, from }) => ({ userId, render: () => `➕ ${line(userId, [p.tags.from(channel(from))])}` })),
    ]
    const extra = [
      ...(room.swap ? [`🔁 ${p.swap(`**${nick(room.swap.userId)}**`, `**${nick(room.swap.out)}**`)}${from(room.swap.from).map((tag) => `, ${tag}`).join('')}`] : []),
      ...leaving.map((userId) => line(userId, [goes.has(userId) ? p.tags.to(goes.get(userId)!) : p.tags.reserve], false)),
      ...here.filter((item) => item.standing === 'guest').map((item) => line(item.userId, [p.tags.guest], false)),
    ]
    const short = PLATOON_SIZE - players.length
    const name = p.room(escapeMarkdown(advice.rooms.get(room.roomId) ?? '?'), players.length) + (short > 0 ? p.short(short) : '')
    addTeamField(name, team, extra)
  }
  plan.platoons.forEach((platoon, index) => {
    const origin = new Map(platoon.map((call) => [call.userId, call.from]))
    const team = platoon.map(({ userId }) => userId).sort(byRole).map(userId => ({
      userId, render: () => line(userId, from(origin.get(userId) ?? null)),
    }))
    addTeamField(p.newPlatoon(plan.platoons.length > 1 ? index + 1 : null), team)
  })
  if (plan.waiting.length > 0) {
    fields.push({ name: p.forming(plan.waiting.length), blocks: plan.waiting.map((call) => line(call.userId, from(call.from))) })
  }
  const notPlaced = list.filter((item) => item.room === null && (item.deaf || item.standing === 'guest'))
  if (notPlaced.length > 0) {
    fields.push({
      name: p.notPlaced,
      blocks: notPlaced.map((item) => line(item.userId, [item.standing === 'guest' ? p.tags.guest : p.tags.deaf], false)),
    })
  }

  const visibleFields = [...teamsWithCounters, ...fields].flatMap(({ name, blocks, preserveRows }) => {
    const values = setupChannel || preserveRows ? splitField(blocks) : [fitField(blocks.join('\n'))]
    // Discord requires a non-empty name even on continuation fields.
    return values.map((value, index) => ({ name: index === 0 ? name.slice(0, 256) : '\u200b', value }))
  })
  const boardTitle = setupChannel ? p.currentSetupTitle(cap) : p.title(cap)
  const lead = !setupChannel && teamsWithCounters.length > 0 ? visibleFields.shift() : undefined
  const title = lead?.name ?? boardTitle
  const description = lead?.value ?? (list.length === 0 ? p.empty : '')
  const footer = [lead ? boardTitle : '', checkLoadouts ? p.aircraftLoadout : ''].filter(Boolean).join('\n')
  const embed = new EmbedBuilder().setTitle(title).setColor(0x2e86c1)
  if (description) embed.setDescription(description)
  if (footer) embed.setFooter({ text: footer })
  let budget = EMBED_MAX - title.length - description.length - footer.length
  for (const { name, value } of visibleFields.slice(0, 25)) {
    if (name.length + value.length > budget) break
    budget -= name.length + value.length
    embed.addFields({ name, value })
  }
  return embed.toJSON()
}

/** Keep category headings attached to their first player when a room spans fields. */
function splitField(blocks: readonly string[]): string[] {
  const parts: string[] = []
  let current = ''
  for (const block of blocks) {
    const value = fitField(block)
    if (current && current.length + value.length + 1 > FIELD_MAX) {
      parts.push(current)
      current = ''
    }
    current = current ? `${current}\n${value}` : value.replace(/^\n/, '')
  }
  if (current) parts.push(current)
  return parts
}

/** Keep whole lines within a Discord field. */
function fitField(value: string): string {
  if (value.length <= FIELD_MAX) return value
  const kept: string[] = []
  for (const line of value.split('\n')) {
    if ([...kept, line, '…'].join('\n').length > FIELD_MAX) break
    kept.push(line)
  }
  return [...kept, '…'].join('\n')
}
