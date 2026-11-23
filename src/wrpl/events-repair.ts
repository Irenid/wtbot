import { isValidReplayChatChannel, type ReplayEvents } from './replay-events.js'
import { roundTrajectoryCoordinate } from './trajectory.js'

/**
 * Ingest and stored battle repair share chat alias resolution and kill
 * deduplication. Repair also handles unsigned bot IDs, malformed legacy
 * chat lengths and coordinates from before storage quantization.
 * See docs/database.md, "Data errors", for the 2026-10-02 audit.
 */

type StoredEvents = Omit<ReplayEvents, 'errors'>

export interface EventsRepairCounts {
  /** Отправители чата: анонимное имя → настоящее. */
  chatNames: number
  /** Удалённые точные дубли убийств. */
  duplicateKills: number
  /** userId → знаковый (боты). */
  signedIds: number
  /** Сообщения чата без старшего байта длины в начале. */
  brokenChat: number
  /** Округлённые значения траекторий и позиций убийств. */
  roundedValues: number
}

const UINT64_SIGNED_FROM = 2n ** 63n

/** Беззнаковое представление отрицательного int64 → знаковое; остальное как есть. */
export function signedUserId(id: string): string {
  if (!/^\d{19,20}$/.test(id)) return id
  const value = BigInt(id)
  return value >= UINT64_SIGNED_FROM && value < 2n ** 64n ? BigInt.asIntN(64, value).toString(10) : id
}

/** Правила ingest: анонимные имена в чате и точные дубли убийств. */
export function canonicalizeReplayEvents(
  events: StoredEvents,
  fakeNames: ReadonlyMap<string, string>,
): Pick<EventsRepairCounts, 'chatNames' | 'duplicateKills'> {
  let chatNames = 0
  if (fakeNames.size > 0) {
    for (const message of events.chat) {
      const real = fakeNames.get(message.sender)
      if (real === undefined) continue
      message.sender = real
      chatNames += 1
    }
  }
  const seen = new Set<string>()
  const kills = events.kills.filter((kill) => {
    // Одна и та же жертва в одну миллисекунду в одной точке — повтор события.
    const key = JSON.stringify(kill)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const duplicateKills = events.kills.length - kills.length
  if (duplicateKills > 0) events.kills = kills
  return { chatNames, duplicateKills }
}

/** Apply ingest normalization and repair known defects in older parses. */
export function repairStoredEvents(
  events: StoredEvents,
  fakeNames: ReadonlyMap<string, string>,
): EventsRepairCounts & { changed: boolean } {
  let signedIds = 0
  const signed = (id: string): string => {
    const next = signedUserId(id)
    if (next !== id) signedIds += 1
    return next
  }
  for (const player of events.players) player.userId = signed(player.userId)
  for (const unit of events.units) unit.userId = signed(unit.userId)
  for (const kill of events.kills) {
    kill.killerId = signed(kill.killerId)
    kill.victimId = signed(kill.victimId)
  }
  for (const damage of events.damage) {
    damage.offenderId = signed(damage.offenderId)
    damage.victimId = signed(damage.victimId)
  }

  let brokenChat = 0
  for (const message of events.chat) {
    // Legacy parses read the high length-varint byte as text. The tail is
    // lost, and early blobs have only the channel number to detect the error.
    const valid = message.channelValid ?? isValidReplayChatChannel(message.channel)
    if (valid || message.message === '') continue
    const first = message.message.charCodeAt(0)
    if (first < 1 || first > 31) continue
    message.message = message.message.slice(1)
    brokenChat += 1
  }

  let roundedValues = 0
  const round = (value: number, normalize = Math.round): number => {
    const next = normalize(value)
    if (next !== value) roundedValues += 1
    return next
  }
  for (const unit of events.units) {
    for (const point of unit.path) {
      point.t = round(point.t)
      point.x = round(point.x, roundTrajectoryCoordinate)
      point.y = round(point.y, roundTrajectoryCoordinate)
      point.z = round(point.z, roundTrajectoryCoordinate)
    }
  }
  for (const kill of events.kills) {
    for (const point of [kill.killerPos, kill.victimPos]) {
      if (!point) continue
      point.x = round(point.x)
      point.y = round(point.y)
      point.z = round(point.z)
    }
  }

  const canonical = canonicalizeReplayEvents(events, fakeNames)
  const counts = { ...canonical, signedIds, brokenChat, roundedValues }
  return { ...counts, changed: Object.values(counts).some((value) => value > 0) }
}
