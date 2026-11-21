import type { BitReader } from './bit-reader.js'
import { deserializeIdFields255 } from './packet-stream.js'

export interface ReplayTeamScore {
  time: number
  team: number
  tickets?: number
  score?: number
  snapshot?: true
}

export interface ReplayPlayerCounters {
  kills: number
  groundKills: number
  deaths: number
  assists: number
  captures: number
  missileEvades: number
  shellInterceptions: number
}

export interface ReplayPlayerScore {
  time: number
  slot: number
  userId?: string
  score?: number
  counters?: ReplayPlayerCounters
  snapshot?: true
}

const MAX_TEAM_UPDATES = 8_192
const MAX_PLAYER_UPDATES = 16_384

export class ReplayScoreboardParser {
  readonly teamScore: ReplayTeamScore[] = []
  readonly playerScore: ReplayPlayerScore[] = []
  private readonly teams = new Map<number, ReplayTeamScore>()
  private readonly players = new Map<number, ReplayPlayerScore>()
  private readonly occupants = new Map<number, string>()
  private readonly teamObservedAt = new Map<number, number>()
  private readonly playerObservedAt = new Map<number, number>()
  limited = false

  observeTeam(team: number, reader: BitReader, time: number, fullSnapshot: boolean): void {
    if (team !== 1 && team !== 2) return
    let tickets: number | undefined
    let score: number | undefined
    deserializeIdFields255(reader, (field, width) => {
      if (field === 3 && width === 16) tickets = reader.readU16()
      else if (field === 7 && width === 32) {
        const value = reader.readF32()
        if (Number.isFinite(value) && value >= 0) score = value
      }
    })
    if (tickets === undefined && score === undefined) return
    if (time < (this.teamObservedAt.get(team) ?? -Infinity)) return
    this.teamObservedAt.set(team, time)
    const previous = this.teams.get(team)
    tickets ??= previous?.tickets
    score ??= previous?.score
    if (previous && previous.tickets === tickets && previous.score === score) return
    if (this.teamScore.length >= MAX_TEAM_UPDATES) {
      this.limited = true
      return
    }
    const sample: ReplayTeamScore = {
      time, team, ...(tickets === undefined ? {} : { tickets }), ...(score === undefined ? {} : { score }),
      ...(fullSnapshot ? { snapshot: true } : {}),
    }
    this.teams.set(team, sample)
    this.teamScore.push(sample)
  }

  observePlayer(slot: number, reader: BitReader, time: number, fullSnapshot: boolean): void {
    let userId: string | undefined
    let score: number | undefined
    let counters: ReplayPlayerCounters | undefined
    deserializeIdFields255(reader, (field, width) => {
      if (field === 2 && width >= 64) {
        const id = BigInt.asIntN(64, reader.readU64())
        if (id !== 0n) userId = id.toString()
      } else if (field === 38 && width >= 32) {
        score = reader.readU32()
      } else if (field === 39 && width === 432) {
        const data = reader.readBytes(54)
        counters = {
          kills: data.readUInt16LE(0), deaths: data.readUInt16LE(4),
          groundKills: data.readUInt16LE(6), assists: data.readUInt16LE(20),
          captures: data.readUInt16LE(22), missileEvades: data.readUInt16LE(50),
          shellInterceptions: data.readUInt16LE(52),
        }
      }
    })
    if (userId === undefined && score === undefined && counters === undefined) return
    if (time < (this.playerObservedAt.get(slot) ?? -Infinity)) return
    this.playerObservedAt.set(slot, time)
    let previous = this.players.get(slot)
    if (userId !== undefined && userId !== this.occupants.get(slot)) {
      this.occupants.set(slot, userId)
      this.players.delete(slot)
      previous = undefined
    }
    if (score === undefined && counters === undefined) return
    userId ??= this.occupants.get(slot)
    score ??= previous?.score
    counters ??= previous?.counters
    if (previous && previous.score === score && sameCounters(previous.counters, counters)) return
    if (this.playerScore.length >= MAX_PLAYER_UPDATES) {
      this.limited = true
      return
    }
    const sample: ReplayPlayerScore = {
      time, slot, ...(userId === undefined ? {} : { userId }), ...(score === undefined ? {} : { score }),
      ...(counters === undefined ? {} : { counters }), ...(fullSnapshot ? { snapshot: true } : {}),
    }
    this.players.set(slot, sample)
    this.playerScore.push(sample)
  }
}

function sameCounters(a: ReplayPlayerCounters | undefined, b: ReplayPlayerCounters | undefined): boolean {
  return a === b || a !== undefined && b !== undefined && a.kills === b.kills && a.groundKills === b.groundKills
    && a.deaths === b.deaths && a.assists === b.assists && a.captures === b.captures
    && a.missileEvades === b.missileEvades && a.shellInterceptions === b.shellInterceptions
}
