import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import {
  CpuWorkerPool,
  transferableCopy,
} from '../workers/pool.js'
import type { ParsedBattleResult } from '../workers/protocol.js'
import type { BattleItemMeta } from '../wrpl/battle-transform.js'
import { readCachedEcsHashesJson } from '../wrpl/ecs.js'
import { inflateEventsBlob, isColumnarEventsBlob } from '../wrpl/events-codec.js'

interface CorpusFile {
  name: string
  bytes: number
  sha256: string
}

interface SuccessExpectation {
  outcome: 'success'
  sessionIdHex: string
  inputBytes: number
  /** Размер и хэш JSON событий, а не сжатого блоба: эталон не зависит от кодека. */
  eventsJsonBytes: number
  eventsJsonSha256: string
  players: number
  kills: number
  chatCount: number
  trajectories: number
  airTrajectories: number
}

interface ErrorExpectation {
  outcome: 'error'
  errorIncludes: string
}

interface CorpusCase {
  id: string
  category: string
  directory: string
  files: CorpusFile[]
  meta?: Pick<BattleItemMeta, 'gameVersion' | 'listedUserIds'>
  expected: SuccessExpectation | ErrorExpectation
}

interface CorpusManifest {
  schemaVersion: number
  hashAlgorithm: string
  cases: CorpusCase[]
}

const manifestPath = path.resolve(process.argv[2] ?? 'benchmarks/replay-corpus.json')
const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as CorpusManifest
const runtimeReplayCacheRoot = path.resolve('data/replays')
assert.equal(manifest.schemaVersion, 1, 'Неподдерживаемая версия corpus manifest')
assert.equal(manifest.hashAlgorithm, 'sha256', 'Corpus должен использовать SHA-256')
assert.ok(manifest.cases.length > 0, 'Corpus manifest пуст')

const ecsHashesJson = await readCachedEcsHashesJson()
const pool = new CpuWorkerPool({ size: 1 })
const started = performance.now()
try {
  for (const corpusCase of manifest.cases) {
    await verifyCase(pool, corpusCase, ecsHashesJson)
  }
} finally {
  await pool.close()
}
console.log(
  `[corpus] проверено ${manifest.cases.length} сценария за ` +
    `${(performance.now() - started).toFixed(1)} мс`,
)

async function verifyCase(
  pool: CpuWorkerPool,
  corpusCase: CorpusCase,
  ecsHashesJson: string,
): Promise<void> {
  assert.ok(corpusCase.id.length > 0, 'A corpus case has no id')
  assert.ok(corpusCase.files.length > 0, `${corpusCase.id}: no replay files`)
  const directory = path.resolve(corpusCase.directory)
  assert.equal(
    isPathInside(runtimeReplayCacheRoot, directory),
    false,
    `${corpusCase.id}: the fixed corpus must not live in the cleaned data/replays`,
  )
  const actualNames = (await readdir(directory))
    .filter((name) => /\.wrpl$/i.test(name))
    .sort()
  const expectedNames = corpusCase.files.map((file) => file.name)
  assert.deepEqual(actualNames, expectedNames, `${corpusCase.id}: the set of replay files changed`)

  const sourceBuffers: Buffer[] = []
  let inputBytes = 0
  for (const expectedFile of corpusCase.files) {
    const file = await readFile(path.join(directory, expectedFile.name))
    assert.equal(file.byteLength, expectedFile.bytes, `${corpusCase.id}/${expectedFile.name}: size`)
    assert.equal(sha256(file), expectedFile.sha256, `${corpusCase.id}/${expectedFile.name}: SHA-256`)
    inputBytes += file.byteLength
    sourceBuffers.push(file)
  }

  const parts = sourceBuffers.map(transferableCopy)
  try {
    const parsed = await pool.run(
      {
        kind: 'parse-battle',
        input: {
          parts,
          realNames: [],
          meta: corpusCase.meta ?? {},
          ecsHashesJson,
        },
      },
      {
        priority: 'background',
        transferList: parts,
        timeoutMs: 180_000,
      },
    )
    assert.equal(
      corpusCase.expected.outcome,
      'success',
      `${corpusCase.id}: an error was expected, but the replay parsed`,
    )
    assert.equal(
      parsed.battle.airUnitCount,
      corpusCase.expected.airTrajectories,
      `${corpusCase.id}: persisted air_unit_count`,
    )
    assert.equal(
      parsed.battle.chatCount,
      corpusCase.expected.chatCount,
      `${corpusCase.id}: persisted chat_count`,
    )
    assert.deepEqual(
      successDescriptor(parsed, inputBytes),
      corpusCase.expected,
      `${corpusCase.id}: the normalized result changed`,
    )
    // Parsed tracks must fit the columnar format: otherwise the blob silently
    // becomes zstd-JSON 3.5× larger (events-codec.ts).
    assert.ok(
      parsed.summary.units === 0 || isColumnarEventsBlob(new Uint8Array(parsed.battle.eventsBlob)),
      `${corpusCase.id}: the events blob is not columnar`,
    )
    // Facts from the events (player-events.ts): with tracks every row knows what
    // it drove, and a player who killed or died did spawn.
    for (const player of parsed.summary.units > 0 ? parsed.battle.players : []) {
      const played = player.playedVehicles
      assert.ok(played, `${corpusCase.id}: ${player.userId} has no played vehicles`)
      assert.equal(player.vehicle, played[0] ?? null, `${corpusCase.id}: ${player.userId} vehicle is not the first played`)
      if (player.kills + player.groundKills + player.deaths > 0) {
        assert.ok(played.length > 0, `${corpusCase.id}: ${player.userId} killed or died without a tracked spawn`)
      }
    }
    console.log(
      `[corpus] ${corpusCase.id} (${corpusCase.category}): ok · ` +
        `${formatMiB(inputBytes)} · ${parsed.summary.units} trajectories`,
    )
  } catch (error) {
    if (corpusCase.expected.outcome !== 'error') throw error
    const message = error instanceof Error ? error.message : String(error)
    assert.ok(
      message.includes(corpusCase.expected.errorIncludes),
      `${corpusCase.id}: unexpected error: ${message}`,
    )
    console.log(`[corpus] ${corpusCase.id} (${corpusCase.category}): expected error · ${message}`)
  }
}

function successDescriptor(parsed: ParsedBattleResult, inputBytes: number): SuccessExpectation {
  const json = inflateEventsBlob(new Uint8Array(parsed.battle.eventsBlob))
  return {
    outcome: 'success',
    sessionIdHex: parsed.header.sessionIdHex,
    inputBytes,
    eventsJsonBytes: json.byteLength,
    eventsJsonSha256: sha256(json),
    players: parsed.results.players.length,
    kills: parsed.summary.kills,
    chatCount: parsed.summary.chat,
    trajectories: parsed.summary.units,
    airTrajectories: parsed.summary.airUnits,
  }
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function formatMiB(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(2)} МиБ`
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}
