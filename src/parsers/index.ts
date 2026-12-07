import {
  getDbWorkerPath,
  primeKnownItemExternalIds,
  recordParseResult,
  saveItems,
  type ParsedItem,
} from '../db/index.js'
import { emitBattleLifecycle } from '../battle-lifecycle.js'
import { runWorkerTask } from '../workers/pool.js'
import { configuredSources } from './sources/index.js'
import { commitReplayRecovery } from './sources/wt-replays.js'
import type { ParserSource } from './types.js'

// Планировщик: каждый источник запускается сразу при старте,
// затем повторяется со своим интервалом. Собранные записи сохраняются
// в БД пачкой, результат запуска (успех/ошибка) — тоже в БД:
// его видно на дашборде и в /stats.

const MAX_SOURCE_BACKOFF_MS = 30 * 60_000
const runtimes = new Map<string, { source: ParserSource; failures: number; timer: NodeJS.Timeout | null }>()
let parsersRunning = false
/** Поколение планировщика: stop/restart делает результаты старых запусков неактуальными. */
let generation = 0
let stopController = new AbortController()
/** Незавершённые запуски по источникам — чтобы догон парсера (может листать
 *  десятки страниц) не наложился на следующий тик, а shutdown дождался их. */
const activeRuns = new Map<string, Promise<boolean>>()

function isCurrent(runGeneration: number): boolean {
  return parsersRunning && runGeneration === generation
}

async function persistParseResult(
  source: string,
  ok: boolean,
  summary: string | null,
  error: string | null,
): Promise<void> {
  const dbPath = getDbWorkerPath()
  if (dbPath === null) {
    recordParseResult(source, ok, summary, error)
    return
  }
  await runWorkerTask(
    {
      kind: 'record-parse-result',
      input: { dbPath, source, ok, summary, error },
    },
    { priority: 'normal', timeoutMs: 30_000 },
  )
}

async function runOnce(source: ParserSource, runGeneration: number, signal: AbortSignal): Promise<boolean> {
  try {
    let changed = 0
    let unchanged = 0
    const storeItems = (items: ParsedItem[]): number => {
      if (items.length === 0) return 0
      const saved = saveItems(source.name, items)
      changed += saved.changed
      unchanged += saved.unchanged
      return saved.changed
    }
    const notifyReplayIngest = (items: ParsedItem[]) => emitBattleLifecycle({
      kind: 'discovered',
      sessionIds: items.map((item) => item.externalId),
      bulk: items.length > 20,
    })
    const output = await source.run(signal, (items) => {
      signal.throwIfAborted()
      if (isCurrent(runGeneration) && storeItems(items) > 0 && source.name === 'wt-replays') notifyReplayIngest(items)
    })
    // After stop or restart nothing is saved: the database and the worker pool
    // may be closing, and the source collects the unsaved items again.
    if (!isCurrent(runGeneration)) return true
    let summary = output.summary
    const items = output.items ?? []
    const changedAtEnd = storeItems(items)
    if (changed + unchanged > 0) summary += ` · saved: ${changed}, unchanged: ${unchanged}`
    else if (source.name === 'wt-replays') summary += ' · saved: 0'
    if (source.name === 'wt-replays') {
      const requeued = output.replayRecovery ? commitReplayRecovery(output.replayRecovery) : 0
      if (requeued > 0) summary += ` · requeued: ${requeued}`
      if (changedAtEnd > 0 || requeued > 0) notifyReplayIngest(items)
    }
    await persistParseResult(source.name, true, summary, null)
    // wt-replays logs empty runs too: they show the frequent poll is alive.
    if (items.length > 0 || source.name === 'wt-replays') console.log(`[parser:${source.name}] OK — ${summary}`)
    return true
  } catch (err) {
    // A cancel on stop is neither a source error nor a reason to back off.
    if (!isCurrent(runGeneration)) return true
    const message = err instanceof Error ? err.message : String(err)
    await persistParseResult(source.name, false, null, message)
    console.error(`[parser:${source.name}] Error — ${message}`)
    return false
  }
}

function launch(source: ParserSource, runGeneration: number, signal: AbortSignal): Promise<boolean> {
  // Прошлый запуск (в том числе прошлого поколения) ещё идёт — тик пропускаем.
  if (activeRuns.has(source.name)) return Promise.resolve(true)
  const run: Promise<boolean> = runOnce(source, runGeneration, signal).finally(() => {
    if (activeRuns.get(source.name) === run) activeRuns.delete(source.name)
  })
  activeRuns.set(source.name, run)
  return run
}

export function parserBackoffMs(intervalMs: number, failures: number): number {
  if (!Number.isFinite(intervalMs) || intervalMs < 1) throw new RangeError('intervalMs должен быть положительным')
  if (!Number.isInteger(failures) || failures < 0) throw new RangeError('число ошибок должно быть неотрицательным целым')
  if (failures === 0) return intervalMs
  return Math.min(intervalMs * 2 ** Math.min(failures - 1, 10), MAX_SOURCE_BACKOFF_MS)
}

/** The next run: the interval after a success, exponential backoff after a failure. */
function scheduleAfterRun(source: ParserSource, ok: boolean, runGeneration: number, signal: AbortSignal): void {
  const runtime = runtimes.get(source.name)
  if (!runtime || !isCurrent(runGeneration)) return
  if (ok) {
    runtime.failures = 0
    schedule(source, source.intervalMs, runGeneration, signal)
    return
  }
  runtime.failures += 1
  const nextDelay = parserBackoffMs(source.intervalMs, runtime.failures)
  console.warn(
    `[parser:${source.name}] backoff after ${runtime.failures} failures: next attempt in ${Math.ceil(nextDelay / 1_000)} s`,
  )
  schedule(source, nextDelay, runGeneration, signal)
}

function schedule(source: ParserSource, delayMs: number, runGeneration: number, signal: AbortSignal): void {
  if (!isCurrent(runGeneration)) return
  const runtime = runtimes.get(source.name)
  if (!runtime) return
  runtime.timer = setTimeout(() => {
    runtime.timer = null
    void launch(source, runGeneration, signal)
      .then((ok) => scheduleAfterRun(source, ok, runGeneration, signal))
      .catch((error: unknown) => {
        if (!isCurrent(runGeneration)) return
        runtime.failures += 1
        console.error(`[parser:${source.name}] the scheduler failed:`, error)
        schedule(source, parserBackoffMs(source.intervalMs, runtime.failures), runGeneration, signal)
      })
  }, Math.max(0, delayMs))
}

/**
 * Runs a registered source now, outside its interval (wt-clans looks up an
 * unknown squadron tag). An active run is awaited, never overlapped; the
 * regular cadence restarts from this run. false — the scheduler is stopped or
 * restarted, the source is not registered, or the run failed.
 */
export async function runParserNow(name: string): Promise<boolean> {
  const runtime = runtimes.get(name)
  if (!runtime || !parsersRunning) return false
  const runGeneration = generation
  const signal = stopController.signal
  // Sequential on purpose: one source never runs twice at once.
  await activeRuns.get(name)?.catch(() => undefined)
  if (!isCurrent(runGeneration) || runtimes.get(name) !== runtime) return false
  // A run started by another caller after this request was made covers it.
  const active = activeRuns.get(name)
  if (active) return active.catch(() => false)
  if (runtime.timer !== null) {
    clearTimeout(runtime.timer)
    runtime.timer = null
  }
  const ok = await launch(runtime.source, runGeneration, signal).catch((error: unknown) => {
    if (isCurrent(runGeneration)) console.error(`[parser:${name}] the scheduler failed:`, error)
    return false
  })
  scheduleAfterRun(runtime.source, ok, runGeneration, signal)
  return ok
}

export function startParsers(sourceList: readonly ParserSource[] = configuredSources()): void {
  const names = new Set<string>()
  for (const source of sourceList) {
    if (names.has(source.name)) throw new Error(`Повторяющееся имя parser source: ${source.name}`)
    if (!Number.isFinite(source.intervalMs) || source.intervalMs < 1) {
      throw new Error(`Некорректный interval parser source ${source.name}: ${source.intervalMs}`)
    }
    names.add(source.name)
  }
  // Previous runs finish in the background, but their results are no longer saved.
  if (parsersRunning) {
    void stopParsers().catch((error: unknown) => {
      console.warn('[parsers] Failed stopping previous parser runs:', error)
    })
  }
  parsersRunning = true
  stopController = new AbortController()
  const runGeneration = generation
  const signal = stopController.signal
  if (sourceList.some((source) => source.name === 'wt-replays')) {
    primeKnownItemExternalIds('wt-replays')
  }
  for (const source of sourceList) {
    runtimes.set(source.name, { source, failures: 0, timer: null })
    schedule(source, 0, runGeneration, signal)
  }
  console.log(`[parsers] Запущено источников: ${sourceList.length}`)
}

/**
 * Запрещает новые запуски, отменяет активные через AbortSignal и возвращает
 * promise их завершения — shutdown включает его в общий drain producers.
 * Результаты запусков, закончившихся после stop, в БД не пишутся.
 */
export function stopParsers(): Promise<void> {
  parsersRunning = false
  generation += 1
  stopController.abort(new Error('parser scheduler остановлен'))
  for (const runtime of runtimes.values()) {
    if (runtime.timer !== null) clearTimeout(runtime.timer)
  }
  runtimes.clear()
  return Promise.allSettled([...activeRuns.values()]).then(() => undefined)
}
