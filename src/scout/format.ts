/**
 * /scout reply text: plain words for players who do not know the model
 * (short, no abbreviations or emojis), read at a glance mid-battle — the air
 * chance first, then the players grouped by the class they will most likely
 * spawn, one line each. How the chances are made stays out of the reply
 * (docs/opponent-scouting.md); a line explains only what the reader can act
 * on (a later screenshot, a reply that updates). The words come from the
 * bot's catalog (English unless the caller passes another). Pure: Discord
 * limits are enforced here, the command only wraps the result in an embed.
 */

import { escapeMarkdown } from 'discord.js'
import { botText, type BotText } from '../i18n/index.js'
import { vehicleInfo, type VehicleDict } from '../wrpl/vehicles.js'
import { SCOUT_GROUND_RADIUS_M } from './ground-position-grid.js'
import { SESSION_GAP_SEC, TEAM_SIZE, type ScoutClass, type ScoutPlayerPrediction, type ScoutPlayerWithClassChances, type ScoutSetup, type VehicleChance } from './model.js'
import type { ScoutImageReport, ScoutReport } from './report.js'
import { SCOUT_NAMED_POSITION_SECONDS, scoutGroundMarkers, scoutPointLabel } from './position-map.js'

const CLASS_ORDER: readonly ScoutClass[] = ['F', 'H', 'T', 'L', 'AA']
/** Second and third vehicles below this chance are left out of a player's line. */
const MIN_ALTERNATIVE_CHANCE = 0.1
/** A known roster makes lower-probability alternatives useful in a screenshot reply. */
const IMAGE_MIN_ALTERNATIVE_CHANCE = 0.05
/** A play chance is shown below this; mid-session nearly everyone is above it. */
const SHOW_PLAY_CHANCE_BELOW = 0.9
const MAX_FIELD = 1024
const MAX_DESCRIPTION = 4096
const MAX_EMBED = 6000

/** A squadron tag without the game font's frame (`╍Nrst╎` → `Nrst`): outside the game the frame is boxes. */
export function plainTag(tag: string): string {
  return tag.replace(/[^\p{L}\p{N}]/gu, '')
}

/** A vehicle name without the game font's nation and premium marks (`▄M163`, `␗T-26`, private-use glyphs). */
export function plainVehicleName(name: string): string {
  const plain = name.replace(/[␀-⓿▀-➿-]/gu, '').trim()
  return plain === '' ? name : plain
}

/** "Nrst North_Steel"; the tag alone when the name repeats it, the name alone when it starts with the tag (-BLOB1- "BLOB1 CZ-SK comunity"). */
export function squadronLabel(displayTag: string, name: string | null): string {
  const tag = plainTag(displayTag) || displayTag
  if (!name) return tag
  const lower = name.toLowerCase()
  const key = tag.toLowerCase()
  if (lower === key) return tag
  return lower.startsWith(key) && !/^[\p{L}\p{N}]/u.test(name.slice(tag.length)) ? name : `${tag} ${name}`
}

/** A chance as a whole percent; never 0% or 100%: the model is never sure. */
export function percent(chance: number): string {
  if (chance < 0.01) return '<1%'
  if (chance > 0.99) return '>99%'
  return `${Math.round(chance * 100)}%`
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)

/** Red: mid-session, the prediction is firm; grey: after a break or no data, a guess. */
export const SCOUT_COLOR_SESSION = 0xc0392b
export const SCOUT_COLOR_GUESS = 0x7f8c8d

export interface ScoutEmbedText {
  color: number
  title: string
  description: string
  fields: { name: string; value: string }[]
}

const byChance = (a: VehicleChance, b: VehicleChance): number => b.chance - a.chance || a.vehicleId.localeCompare(b.vehicleId)

/**
 * "nick (plays 84%) — **T-54 (1949)** (93%) · ZSU-37-2 (16%)": the likeliest
 * vehicle bold, then up to two more. Seen before at this BR or guessed from
 * what squadrons take at it, a vehicle reads alike: its chance says how sure
 * the guess is. The chance stands in brackets, as names end in numbers
 * ("TPK 6.41", "AMX-13 DCA 40").
 */
function playerLine(
  player: ScoutPlayerPrediction,
  vehicles: VehicleDict,
  t: BotText,
  fakeName: string | null,
  minAlternativeChance: number,
): string {
  const name = (id: string) => escapeMarkdown(plainVehicleName(vehicleInfo(vehicles, id).name))
  const plays = player.playChance < SHOW_PLAY_CHANCE_BELOW ? ` (${t.scout.plays(percent(player.playChance))})` : ''
  const nick = escapeMarkdown(player.nick)
  const who = `${fakeName === null ? nick : t.scout.anonymousGuess(nick, escapeMarkdown(fakeName))}${plays}`
  if (player.observedVehicle) return `${who} — **${name(player.observedVehicle)}** (${t.scout.observedVehicle})`
  const [best, ...rest] = [...player.vehicles, ...player.newVehicles].sort(byChance)
  // Without battles at this BR, a guess this weak names nothing.
  if (!best || (player.battlesAtCap === 0 && best.chance < MIN_ALTERNATIVE_CHANCE)) return `${who} — ${t.scout.noBattlesAtBr}`
  const others = rest.slice(0, 2).filter((vehicle) => vehicle.chance >= minAlternativeChance)
  const chance = (vehicle: VehicleChance) => `(${percent(vehicle.chance)})`
  const parts = [`**${name(best.vehicleId)}** ${chance(best)}`, ...others.map((vehicle) => `${name(vehicle.vehicleId)} ${chance(vehicle)}`)]
  return `${who} — ${parts.join(' · ')}`
}

/** For a player without BR history, require agreement among named candidates. */
export function likelyScoutClass(player: ScoutPlayerWithClassChances, vehicles: VehicleDict): ScoutClass | 'unknown' {
  if (player.observedVehicle) {
    const observed = vehicleInfo(vehicles, player.observedVehicle).cls
    return observed === '?' ? 'unknown' : observed
  }
  const options = [...player.vehicles, ...player.newVehicles].sort(byChance)
  if (player.battlesAtCap === 0) {
    const byClass = new Map<ScoutClass, number>()
    for (const vehicle of options) {
      const cls = vehicleInfo(vehicles, vehicle.vehicleId).cls
      if (cls !== '?') byClass.set(cls, (byClass.get(cls) ?? 0) + vehicle.chance)
    }
    const top = [...byClass].sort((a, b) => b[1] - a[1])[0]
    return top && top[1] >= 0.5 ? top[0] : 'unknown'
  }
  const best = options[0]
  if (!best) return 'unknown'
  const firstClass = vehicleInfo(vehicles, best.vehicleId).cls
  const predicted = CLASS_ORDER.reduce((lead, cls) => player.classChances[cls] > player.classChances[lead] ? cls : lead,
    firstClass === '?' ? CLASS_ORDER[0]! : firstClass)
  return player.classChances[predicted] > 0 ? predicted : 'unknown'
}

export function formatScoutReport(report: ScoutReport, t: BotText = botText()): ScoutEmbedText {
  const { squadron, prediction } = report
  const title = clip(squadronLabel(squadron.displayTag, squadron.name), 256)
  const group = prediction.primary
  if (!group || prediction.lastBattleEnd === null) {
    return { color: SCOUT_COLOR_GUESS, title, description: t.scout.nothingStored, fields: [] }
  }
  const lines: string[] = []
  const last = `<t:${group.anchor.endTime}:R>`
  lines.push(group.regime === 'session' ? t.scout.lastBattleSession(last) : t.scout.lastBattleGuess(last, SESSION_GAP_SEC / 60))
  if (report.hint) {
    const nick = escapeMarkdown(report.hint.nick)
    lines.push(report.hint.matched ? t.scout.hintMatched(nick) : t.scout.hintMissed(nick))
  }
  lines.push(t.scout.basedOn(prediction.battlesAtCap, brText(prediction.maxBr)), '', airLine(group.setup, t))
  const description = clip(lines.join('\n'), MAX_DESCRIPTION)
  const fields = classFields(group.players.slice(0, TEAM_SIZE), report.vehicles, t)
  for (const other of prediction.otherGroups.slice(0, 2)) {
    fields.push({
      name: t.scout.otherGroupTitle,
      value: clip(
        t.scout.otherGroup(`<t:${other.anchor.endTime}:R>`, other.nicks.map((nick) => escapeMarkdown(nick)).join(', ')),
        MAX_FIELD,
      ),
    })
  }
  return fitEmbed({ color: group.regime === 'session' ? SCOUT_COLOR_SESSION : SCOUT_COLOR_GUESS, title, description, fields })
}

/** An embed holds 6,000 characters and 25 fields in all: the last fields go first. */
function fitEmbed(text: ScoutEmbedText): ScoutEmbedText {
  const fields = text.fields.slice(0, 25)
  const size = () => text.title.length + text.description.length + fields.reduce((sum, field) => sum + field.name.length + field.value.length, 0)
  while (fields.length > 0 && size() > MAX_EMBED) fields.pop()
  return { ...text, fields }
}

/** The cap as the catalog's functions take it: "10.7", or null outside the known stages. */
const brText = (maxBr: number | null): string | null => (maxBr === null ? null : maxBr.toFixed(1))

/**
 * The setup as one figure, the calibrated chance of air: whether to take
 * anti-air. The class counts show in the groups' titles. The likeliest
 * composition stays out: right for 45% of teams at best (backtest), it said
 * 8% in a reply with four players new at the BR (2026-10-23).
 */
const airLine = (setup: ScoutSetup, t: BotText): string => t.scout.air(percent(setup.airChance))

/** Group by predicted class and show higher class chances first. */
function classFields(
  players: readonly ScoutPlayerWithClassChances[],
  vehicles: VehicleDict,
  t: BotText,
  anonymous: readonly { userId: string; fakeName: string }[] = [],
  minAlternativeChance = MIN_ALTERNATIVE_CHANCE,
): { name: string; value: string }[] {
  const fakeById = new Map(anonymous.map((entry) => [entry.userId, entry.fakeName]))
  const fields: { name: string; value: string }[] = []
  for (const cls of [...CLASS_ORDER, 'unknown'] as const) {
    const members = players.filter((player) => likelyScoutClass(player, vehicles) === cls)
    if (members.length === 0) continue
    if (cls !== 'unknown') members.sort((a, b) => b.classChances[cls] - a.classChances[cls])
    const lines = members.map((player) => {
      const fakeName = fakeById.get(player.userId) ?? null
      return playerLine(player, vehicles, t, fakeName, minAlternativeChance)
    })
    fields.push({
      name: `${t.scout.groups[cls]} · ${members.length}`,
      value: clip(lines.join('\n'), MAX_FIELD),
    })
  }
  return fields
}

function positionFields(positions: NonNullable<ScoutImageReport['positions']>, vehicles: VehicleDict, t: BotText): ScoutEmbedText['fields'] {
  const labels = t.scout.positions
  const fields: ScoutEmbedText['fields'] = []
  for (const alternative of positions.forecast.alternatives) {
    const moment = alternative.horizons.find(horizon => horizon.seconds === SCOUT_NAMED_POSITION_SECONDS)
    if (!moment) continue
    const lines = [escapeMarkdown(positions.title), labels.teams(moment.referenceTeams)]
    const ground = scoutGroundMarkers(moment).map(({ player, number }) => {
      const points = player.points.map(({ vehicleId, point, chance }) => {
        const name = vehicleId ? `${escapeMarkdown(clip(plainVehicleName(vehicleInfo(vehicles, vehicleId).name), 40))} · ` : ''
        return `${name}${scoutPointLabel(point, positions.grid)} ${percent(chance)}`
      })
      const marker = positions.image ? `\`${number}\` ` : ''
      return `${marker}${escapeMarkdown(clip(player.nick, 52))} — ${points.join(' / ')}`
    })
    if (ground.length) lines.push(labels.namedGround(SCOUT_GROUND_RADIUS_M), ...ground)
    const air = moment.airPlayers.flatMap(player => {
      const sectors = player.sectors.slice(0, 2).map(sector => `${labels.airSector[sector.sector]} ${percent(sector.chance)}`)
      return sectors.length ? [`${escapeMarkdown(clip(player.nick, 52))} · ${t.scout.groups[player.cls]} — ${sectors.join(' · ')}`] : []
    })
    if (!air.length) {
      for (const aircraft of moment.air.filter(option => option.expectedPlayers >= 0.4)) {
        const sectors = aircraft.sectors.slice(0, 2).map(sector => `${labels.airSector[sector.sector]} ${percent(sector.chance)}`)
        if (sectors.length) air.push(`${t.scout.groups[aircraft.cls]} — ${sectors.join(' · ')}`)
      }
    }
    if (air.length) lines.push(labels.namedAir, ...air)
    if (moment.sectors.length && !positions.image) {
      const sectors = moment.sectors.slice(0, 4).map(sector => `${scoutPointLabel(sector.point, positions.grid)} ${percent(sector.atLeastOne)}`)
      lines.push(labels.chanceLegend(SCOUT_GROUND_RADIUS_M), sectors.join(' · '))
    }
    if (lines.length > 2 || moment.sectors.length) {
      const name = clip(`${labels.side(alternative.side)} · ${labels.time(moment.seconds)}`, 256)
      let value = ''
      for (const line of lines) {
        if (value && value.length + line.length + 1 > MAX_FIELD) {
          fields.push({ name, value })
          value = ''
        }
        value = value ? `${value}\n${line}` : clip(line, MAX_FIELD)
      }
      fields.push({ name, value })
    }
  }
  return fields
}

/**
 * The reply to a scoreboard screenshot: the air chance, then the enemies by
 * class, unread rows in a field of their own. Flags and kill columns change
 * the chances, not the text; without flags a line asks for a later screenshot.
 */
export function formatScoutImageReport(report: ScoutImageReport, t: BotText = botText(), unmatchedFeed = false, showPositions = true): ScoutEmbedText {
  const title = clip(report.squadron ? squadronLabel(report.squadron.displayTag, report.squadron.name) : t.scout.enemyTeam, 256)
  const { prediction } = report
  const lines = [airLine(prediction.setup, t)]
  const anonList = report.anonymousGuesses ?? (report.anonymous ? [report.anonymous] : [])
  const { read, rowsWithout } = report.enemyFlags
  if (!prediction.flags && read === 0) {
    const total = report.recognised + anonList.length + (report.unreadCount ?? report.unread.length)
    lines.push(rowsWithout === null ? t.scout.spawnFirst : rowsWithout >= total ? t.scout.noneSpawned : t.scout.flagsUnread)
  }
  if (report.statShark.pending) lines.push(t.scout.statSharkPending)
  if (report.feedMatches !== undefined) lines.push(t.scout.feedMatches(report.feedMatches))
  if (unmatchedFeed) lines.push(t.scout.feedAttachHint)
  if (showPositions && report.positionContextMissing) lines.push(t.scout.positions.contextHint)
  if (showPositions && report.positions && report.positions.forecast.enemySide === null) lines.push(t.scout.positions.unknownSide)
  const fields = classFields(prediction.players, report.vehicles, t, anonList, IMAGE_MIN_ALTERNATIVE_CHANCE)
  if (showPositions && report.positions) fields.push(...positionFields(report.positions, report.vehicles, t))
  if (report.unread.length > 0) {
    fields.push({
      name: t.scout.notRecognised(report.unread.length),
      value: clip(report.unread.map((text) => `"${escapeMarkdown(text)}"`).join('\n'), MAX_FIELD),
    })
  }
  return fitEmbed({ color: SCOUT_COLOR_SESSION, title, description: clip(lines.join('\n'), MAX_DESCRIPTION), fields })
}
