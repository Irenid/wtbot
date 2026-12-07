// Evaluate archived /scout forecasts against a read-only replay snapshot.
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { decodeEventsPayload } from '../wrpl/events-codec.js'
import { vehicleIdOfModel } from '../wrpl/player-events.js'
import type { ReplayEvents } from '../wrpl/replay-events.js'
import { plainClanTag } from '../wrpl/render-battle.js'
import type { VehicleDict } from '../wrpl/vehicles.js'

const MAX_PRELOAD_SEC = 5 * 60
const MAX_ACTIVE_SEC = 45 * 60
const CLASSES = ['F', 'H', 'T', 'L', 'AA'] as const
const HUMAN_ROSTER = `((p.team = 1 AND p.squad_id = 4096) OR (p.team = 2 AND p.squad_id = 4097))
  AND p.user_id GLOB '[1-9]*' AND p.user_id NOT GLOB '*[^0-9]*' AND length(p.user_id) <= 20
  AND p.bot_user_id IS NULL AND p.slot_nick IS NULL AND p.nick NOT GLOB 'coop/*'`

interface RecordedOption { vehicleId: string; chance: number }
interface RecordedPrediction {
  players: { userId: string; battlesAtCap?: number; options: RecordedOption[] }[]
  flags?: unknown
  setup: { compositions: { counts: Record<string, number>; chance: number }[]; airChance: number }
}
export interface ScoutRecord {
  postedAt?: string
  receivedAt?: string
  allySquadron?: string | null
  enemySquadron?: string | null
  read?: { status: string; enemies?: { userId: string }[] }
  prediction?: RecordedPrediction
  predictionUpdated?: RecordedPrediction
}
interface Battle { session: string; team: number; overlap: number; startsAt: number }
interface Seat { userId: string; team: number; clan: string; first: unknown }
interface MatchedRecord {
  battle: Battle; postedAt: number; record: ScoutRecord; ids: readonly string[]; roster: readonly Seat[]
}

function* recordFiles(root: string): Generator<string> {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) yield* recordFiles(full)
    else if (entry.name.endsWith('.json') && entry.name !== 'truth.json') yield full
  }
}

function* readRecords(root: string): Generator<ScoutRecord> {
  for (const file of recordFiles(root)) {
    try { yield JSON.parse(readFileSync(file, 'utf8')) as ScoutRecord } catch { /* Skip unreadable archives. */ }
  }
}

function squadron(roster: readonly Seat[], team: number): string | undefined {
  const tags = roster.filter(seat => seat.team === team).map(seat => plainClanTag(seat.clan))
  return tags.find(tag => tag && tags.filter(candidate => candidate === tag).length > 4)
}

function firstSpawn(blob: Uint8Array | undefined, roster: readonly Seat[]): number | undefined {
  if (!blob) return undefined
  try {
    const events = decodeEventsPayload(blob) as ReplayEvents
    const humans = new Set(roster.map(seat => seat.userId))
    let at = Infinity
    for (const unit of events.units) {
      const time = unit.path[0]?.t
      if (time !== undefined && Number.isFinite(time) && time >= 0 && humans.has(unit.userId)) at = Math.min(at, time)
    }
    return Number.isFinite(at) ? at : undefined
  } catch {
    return undefined
  }
}

function tally() {
  return { reports: 0, seats: 0, scored: 0, top1: 0, top3: 0, role: 0, roleScored: 0, teams: 0, exact: 0, exactSaid: 0,
    air: 0, airSaid: 0, airBrier: 0, top1Said: 0, top1Brier: 0, retainedLogLoss: 0,
    confidence: Array.from({ length: 10 }, () => ({ n: 0, said: 0, hits: 0 })),
    stages: { noPrior: { n: 0, top1: 0, top3: 0 }, lowPrior: { n: 0, top1: 0, top3: 0 },
      prior: { n: 0, top1: 0, top3: 0 }, unknown: { n: 0, top1: 0, top3: 0 } } }
}

function add(t: ReturnType<typeof tally>, prediction: RecordedPrediction, enemies: readonly Seat[], classOf: (id: string) => string) {
  t.reports++
  const actual = new Map(enemies.flatMap(seat => typeof seat.first === 'string'
    ? [[seat.userId, vehicleIdOfModel(seat.first)] as const] : []))
  t.seats += actual.size
  const unique = new Set<string>()
  for (const player of prediction.players) {
    const vehicle = actual.get(player.userId)
    if (!vehicle || unique.has(player.userId)) continue
    unique.add(player.userId)
    const first = player.options[0]
    const hit = Number(first?.vehicleId === vehicle)
    const option = player.options.find(option => option.vehicleId === vehicle)
    const top3 = Number(!!option)
    const probability = first?.chance ?? 0
    const bin = t.confidence[Math.min(9, Math.floor(10 * probability))]!
    const retained = option?.chance ?? 1 - player.options.reduce((total, option) => total + option.chance, 0)
    t.scored++
    t.top1 += hit
    t.top3 += top3
    t.top1Said += probability
    t.top1Brier += (probability - hit) ** 2
    t.retainedLogLoss -= Math.log(Math.max(1e-6, retained))
    bin.n++
    bin.said += probability
    bin.hits += hit
    const cls = classOf(vehicle)
    if (CLASSES.some(known => known === cls)) {
      t.roleScored++
      t.role += Number(!!first && classOf(first.vehicleId) === cls)
    }
    const n = player.battlesAtCap
    const slice = t.stages[n === undefined ? 'unknown' : n === 0 ? 'noPrior' : n < 5 ? 'lowPrior' : 'prior']
    slice.n++
    slice.top1 += hit
    slice.top3 += top3
  }
  const classes = [...actual.values()].map(classOf)
  if (classes.length !== 8 || classes.some(cls => !CLASSES.some(known => known === cls))) return
  t.teams++
  const top = prediction.setup.compositions[0]
  if (top) {
    t.exact += Number(CLASSES.every(cls => (top.counts[cls] ?? 0) === classes.filter(value => value === cls).length))
    t.exactSaid += top.chance
  }
  const air = Number(classes.some(cls => cls === 'F' || cls === 'H'))
  t.air += air
  t.airSaid += prediction.setup.airChance
  t.airBrier += (prediction.setup.airChance - air) ** 2
}

/** A unique, complete replay match binds archived reports without printing any row, account or archive filename. */
export function evaluateScoutArchive(database: DatabaseSync, records: Iterable<ScoutRecord>, classOf: (id: string) => string) {
  const candidates = database.prepare(`SELECT b.session_id AS session, p.team, count(*) AS overlap, b.start_time AS startsAt
    FROM battles b INDEXED BY idx_battles_start CROSS JOIN battle_players p ON p.session_id = b.session_id
    WHERE b.start_time BETWEEN :from AND :until AND b.start_time + b.duration_sec > :posted AND b.team_won IN (1, 2)
      AND ${HUMAN_ROSTER} AND p.user_id IN (SELECT value FROM json_each(:ids))
    GROUP BY b.session_id, p.team HAVING count(*) >= 4 ORDER BY overlap DESC`)
  const seats = database.prepare(`SELECT p.user_id AS userId, p.team, p.clan_tag AS clan,
    CASE WHEN json_valid(p.played_vehicles) THEN json_extract(p.played_vehicles, '$[0]') END AS first
    FROM battle_players p WHERE p.session_id = ? AND ${HUMAN_ROSTER}`)
  const replay = database.prepare('SELECT events_blob AS blob FROM battle_events WHERE session_id = ?')
  const matched = new Map<string, MatchedRecord>()
  const results = { records: 0, readable: 0, matched: 0, ambiguous: 0, duplicates: 0, foundEnemies: 0, falseFinds: 0,
    initialPreSpawnNoFlags: tally(), initialPreSpawnFlags: tally(), initialAfterSpawn: tally(), initialUnknownTime: tally(), refinement: tally() }
  for (const record of records) {
    results.records++
    if (record.read?.status !== 'ok') continue
    const postedAt = Date.parse(record.postedAt ?? record.receivedAt ?? '')
    const ids = [...new Set(record.read.enemies?.map(enemy => enemy.userId) ?? [])]
    if (ids.length < 4 || !Number.isFinite(postedAt)) continue
    results.readable++
    const posted = Math.floor(postedAt / 1_000)
    let match: MatchedRecord | undefined
    for (const battle of candidates.all({ from: posted - MAX_ACTIVE_SEC, until: posted + MAX_PRELOAD_SEC,
      posted, ids: JSON.stringify(ids) }) as unknown as Battle[]) {
      if (match && battle.overlap < match.battle.overlap) break
      const roster = seats.all(battle.session) as unknown as Seat[]
      if (roster.length !== 16 || roster.filter(seat => seat.team === battle.team).length !== 8) continue
      if (record.enemySquadron && squadron(roster, battle.team) !== plainClanTag(record.enemySquadron)) continue
      if (record.allySquadron && squadron(roster, 3 - battle.team) !== plainClanTag(record.allySquadron)) continue
      if (match) { results.ambiguous++; match = undefined; break }
      match = { battle, roster, record, postedAt, ids }
    }
    if (!match) continue
    results.matched++
    const key = `${match.battle.session}:${match.battle.team}`
    const previous = matched.get(key)
    if (previous) results.duplicates++
    if (!previous || match.postedAt < previous.postedAt) matched.set(key, match)
  }
  for (const { battle, roster, record, postedAt, ids } of matched.values()) {
    const enemies = roster.filter(seat => seat.team === battle.team)
    const found = ids.filter(id => enemies.some(enemy => enemy.userId === id)).length
    results.foundEnemies += found
    results.falseFinds += ids.length - found
    if (record.prediction) {
      const spawn = firstSpawn((replay.get(battle.session) as { blob?: Uint8Array } | undefined)?.blob, roster)
      const initial = spawn === undefined ? results.initialUnknownTime : postedAt < battle.startsAt * 1_000 + spawn
        ? record.prediction.flags ? results.initialPreSpawnFlags : results.initialPreSpawnNoFlags : results.initialAfterSpawn
      add(initial, record.prediction, enemies, classOf)
    }
    // Refinements are archived without their own publication timestamp.
    if (record.predictionUpdated) add(results.refinement, record.predictionUpdated, enemies, classOf)
  }
  return results
}

function main(): void {
  const [dbPath, root = 'data/scout-images'] = process.argv.slice(2)
  if (!dbPath) {
    console.error('Usage: npm run scout:outcomes -- <copy.db> [data/scout-images]')
    process.exitCode = 1
    return
  }
  const dict = JSON.parse(readFileSync('data/wt-vehicles.json', 'utf8')) as VehicleDict
  using database = new DatabaseSync(dbPath, { readOnly: true })
  database.exec('PRAGMA busy_timeout = 5000; BEGIN;')
  const report = evaluateScoutArchive(database, readRecords(root), id => dict[id]?.cls ?? '?')
  console.log(JSON.stringify(report, null, 2))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main()
