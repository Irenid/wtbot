/** Train and validate with every available logical CPU against a read-only snapshot. */
import { availableParallelism } from 'node:os'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { writeFileAtomic } from '../atomic-file.js'
import { validBattleRating } from '../clan-season.js'
import { SETUP_NEURAL_FEATURES } from '../platoons/setup-neural-features.js'
import { compatibleSetupNeuralModel, setupNeuralFeatureWidth, usesSetupOpening } from '../platoons/setup-neural-model.js'
import { closeWorkerPool, runWorkerTask } from '../workers/pool.js'
import { plainClanTag } from '../wrpl/render-battle.js'

const { positionals: [database, subject, cutoff, output, ...extra], values } = parseArgs({
  allowPositionals: true, options: {
    archive: { type: 'string', multiple: true }, benchmark: { type: 'string' }, previous: { type: 'string' },
    'full-history': { type: 'boolean' }, 'vehicle-ratings': { type: 'string' }, 'first-sortie': { type: 'boolean' },
    'first-sortie-targets': { type: 'boolean' }, population: { type: 'boolean' },
    transfer: { type: 'boolean' }, 'shared-br': { type: 'boolean' }, 'withhold-br': { type: 'boolean' },
    hybrid: { type: 'boolean' }, publish: { type: 'boolean' }, 'holdout-days': { type: 'string' },
  },
})
const sharedBr = values['shared-br'] === true
const transfer = sharedBr || values.transfer === true
const population = values.population || transfer
const populationCap = population ? Math.round(Number(subject) * 10) : undefined
const clan = population ? '' : plainClanTag(subject ?? '')
const now = Math.floor((cutoff ? Date.parse(cutoff) : Date.now()) / 1_000)
const holdoutDays = values['holdout-days'] === undefined ? undefined : Number(values['holdout-days'])
const validSubject = population ? validBattleRating(Number(subject)) : !!clan
if (!database || !validSubject || !Number.isSafeInteger(now) || now <= 0 || extra.length > 0
  || (sharedBr && values.transfer) || (values['withhold-br'] && !transfer)
  || (transfer && (values['first-sortie'] || values['first-sortie-targets']))) {
  throw new Error('Usage: npm run platoons:train -- <snapshot.db> <squadron> [cutoff UTC] [report.json] [--full-history] [--archive older.db] '
    + '[--vehicle-ratings ratings.json] [--benchmark earlier-fit.json] [--previous incumbent-fit.json] [--first-sortie] [--first-sortie-targets]\n'
    + 'For a cross-squadron fit, use <snapshot.db> <BR> [cutoff UTC] [report.json] --population, --transfer, or --shared-br [--withhold-br]')
}
if (holdoutDays !== undefined && (!values.hybrid || !Number.isSafeInteger(holdoutDays) || holdoutDays < 1)) {
  throw new Error('--holdout-days requires --hybrid and a positive whole number of days')
}
if (values.publish && (!values.hybrid || values.previous || values.benchmark || holdoutDays !== undefined)) {
  throw new Error('--publish requires --hybrid and cannot be combined with holdout or comparison options')
}
const dbPath = resolve(database)
const archives = [...new Set(values.archive?.map(file => resolve(file)) ?? [])]
const benchmarkPath = values.benchmark && resolve(values.benchmark)
const previousPath = values.previous && resolve(values.previous)
const vehicleRatingsPath = values['vehicle-ratings'] && resolve(values['vehicle-ratings'])
if (output && (!output.endsWith('.json') || [dbPath, ...archives, benchmarkPath, previousPath, vehicleRatingsPath].includes(resolve(output)))) {
  throw new Error('Use a separate .json report path')
}
async function readModel(file: string | undefined, label: string) {
  if (!file) return undefined
  const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
  const model = parsed && typeof parsed === 'object' && 'model' in parsed ? parsed.model : parsed
  if (!compatibleSetupNeuralModel(model, SETUP_NEURAL_FEATURES.length)) throw new Error(`${label} report has no compatible fitted model`)
  return model
}
const [benchmark, previous] = await Promise.all([readModel(benchmarkPath, 'Benchmark'), readModel(previousPath, 'Previous')])
if (previous && previous.validatedThrough > now) throw new Error('Previous model was validated after the requested cutoff')
const firstSortie = values['first-sortie'] === true || [benchmark, previous].some(model => model && usesSetupOpening(model))

const threads = availableParallelism()
const startedAt = performance.now()
try {
  const result = await runWorkerTask({ kind: 'train-setup-neural', input: {
    dbPath, clan, now, threads, fullHistory: values['full-history'] === true, firstSortie,
    firstSortieTargets: values['first-sortie-targets'] ?? false,
    ...(values.hybrid ? { hybrid: true } : {}),
    ...(values.publish ? { publish: true } : {}),
    ...(holdoutDays !== undefined ? { holdoutDays } : {}),
    ...(populationCap === undefined ? {} : { populationCap }),
    ...(transfer ? { transfer: sharedBr ? (values['withhold-br'] ? 'shared-withhold-cap' : 'shared')
      : (values['withhold-br'] ? 'withhold-cap' : 'pooled') } as const : {}),
    ...(archives.length ? { archivePath: archives } : {}),
    ...(vehicleRatingsPath ? { vehicleRatingsPath } : {}),
    ...(benchmark ? { benchmark } : {}),
    ...(previous ? { previous } : {}),
  } }, { priority: 'background', timeoutMs: 10 * 60_000 })
  const { model, ...metrics } = result
  const subjectReport = populationCap === undefined ? { clan } : { populationCap: populationCap / 10,
    ...(transfer ? { transfer: true, sharedBr, withheldBr: values['withhold-br'] === true } : {}) }
  const report = { ...subjectReport, cutoff: new Date(now * 1_000).toISOString(), logicalThreads: threads,
    elapsedSec: (performance.now() - startedAt) / 1_000, ...metrics }
  if (output) await writeFileAtomic(output, JSON.stringify({ ...report, model }, null, 2) + '\n', { fileMode: 0o600 })
  console.log(JSON.stringify({ ...report, model: model && {
    version: model.version, scope: model.scope ?? 'assignment',
    hidden: model.hybrid ? model.hybrid.player.mlps.map(m => m.hiddenBias.length) : model.hiddenBias.length,
    gbdts: model.hybrid ? { player: model.hybrid.player.gbdts.map(g => g.trees.length),
      assignment: model.hybrid.assignment?.gbdts.map(g => g.trees.length) ?? [] } : undefined,
    features: setupNeuralFeatureWidth(model), blend: model.blend, caps: model.caps,
  } }, null, 2))
} finally {
  await closeWorkerPool()
}
