import { readFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { STAGE_SWITCH_DELAY_SEC, validBattleRating } from '../clan-season.js'
import { getScoutStages, recoverPlatoonNeuralAvailability } from '../db/index.js'
import { PLATOON_SIZE } from '../platoons/plan.js'
import {
  evaluateSetupEquipmentHabits, fitSetupEquipmentHabits, fitSetupEquipmentOrdinary,
  type SetupEquipmentOrdinaryExample, type SetupEquipmentPairExample,
} from '../platoons/setup-equipment-fit.js'
import {
  SetupEquipmentHistory, setupEquipmentHabitScore, setupEquipmentSynergyScore,
  type SetupEquipmentHabits, type SetupEquipmentSeat, type SetupEquipmentSynergy,
} from '../platoons/setup-equipment-history.js'
import { setupEquipmentWeights, validatedEquipmentFit, type SetupEquipmentFit } from '../platoons/setup-equipment-model.js'
import { validateSetupEquipmentByBr, type SetupEquipmentComparison } from '../platoons/setup-equipment-validation.js'
import { collectSetupTrainingExamples, readSetupVehicleRatings, type SetupNeuralExamples } from '../platoons/setup-neural-data.js'
import { SETUP_NEURAL_FEATURES, SETUP_NEURAL_V5_FEATURE_COUNT } from '../platoons/setup-neural-features.js'
import { compatibleSetupNeuralModel, setupNeuralAdjustment, setupNeuralFeatureWidth, supportsSetupNeuralCap, usesSetupOpening,
  type SetupNeuralModel } from '../platoons/setup-neural-model.js'
import { teamWon } from '../platoons/setup-neural-pairs.js'
import { buildSetupTrainingFeatures, loadSetupTrainingOpenings, type SetupTrainingFeatures } from '../platoons/setup-neural-seats.js'
import { loadCachedVehicleDict } from '../wrpl/vehicles.js'

const DAY = 86_400
const SEATS = 2 * PLATOON_SIZE
const BLEND = 0.5
const MAX_PAIR_LOGIT = 0.2
const USAGE = 'Usage: train-platoon-equipment <snapshot.db> --cap 9.7 --train-before <UTC timestamp> --holdout-before <UTC timestamp>'
  + ' [--train-from <UTC timestamp>] [--fresh-after <UTC timestamp>] [--incumbent <model.json>] [--archive <archive.db>] [--vehicle-ratings <ratings.json>]'
  + ' [--transfer [--withhold-br]] [--ordinary]'
  + '\n   or: train-platoon-equipment <snapshot.db> --all-br --holdout-before <UTC timestamp> [--archive <archive.db>] [--vehicle-ratings <ratings.json>]'

interface Calibration { intercept: number; slope: number }

function incumbentScore(model: SetupNeuralModel | undefined, source: Pick<SetupNeuralExamples, 'features' | 'support'>,
  team: number, width: number, cap: number): number {
  if (!model) return 0
  let score = 0
  const first = team * PLATOON_SIZE
  for (let seat = first; seat < first + PLATOON_SIZE; seat++) {
    score += setupNeuralAdjustment(model, source.features.subarray(seat * width, (seat + 1) * width), source.support[seat] === 1, cap / 10)
  }
  return score
}

function calibrateReference(data: SetupNeuralExamples, model: SetupNeuralModel | undefined, width: number,
  from: number, before: number, withheldCap?: number): { calibration: Calibration; matches: number } {
  const rows: { margin: number; won: number }[] = []
  for (let match = 0; match < data.startsAt.length; match++) {
    const starts = data.startsAt[match]!
    if (starts < from || starts >= before || data.availableAt[match]! >= before || data.caps[match] === withheldCap) continue
    const first = 2 * match
    if (data.withheldClans && data.matchRoles
      && (data.withheldClans.has(data.matchRoles.clans[first]!) || data.withheldClans.has(data.matchRoles.clans[first + 1]!))) continue
    const cap = data.caps[match]!
    const roleMix = model?.roleMix && supportsSetupNeuralCap(model, cap / 10) ? model.roleMix : undefined
    const role = (team: number) => roleMix?.[data.matchRoles!.mixes[team]!] ?? 0
    const margin = data.baseline[match]! + incumbentScore(model, data, first, width, cap) - incumbentScore(model, data, first + 1, width, cap)
      + role(first) - role(first + 1)
    rows.push({ margin, won: data.winner[match]! })
  }
  let intercept = 0
  let slope = 1
  for (let iteration = 0; iteration < 18; iteration++) {
    let interceptGradient = -0.01 * intercept
    let slopeGradient = -0.01 * (slope - 1)
    let interceptCurvature = 0.01
    let slopeCurvature = 0.01
    let jointCurvature = 0
    for (const { margin, won } of rows) {
      const probability = 1 / (1 + Math.exp(-(intercept + slope * margin)))
      const residual = won - probability
      const variance = probability * (1 - probability)
      interceptGradient += residual
      slopeGradient += residual * margin
      interceptCurvature += variance
      slopeCurvature += variance * margin ** 2
      jointCurvature += variance * margin
    }
    const determinant = interceptCurvature * slopeCurvature - jointCurvature ** 2
    intercept = Math.max(-2, Math.min(2, intercept + (slopeCurvature * interceptGradient - jointCurvature * slopeGradient) / determinant))
    slope = Math.max(0.05, Math.min(4, slope + (interceptCurvature * slopeGradient - jointCurvature * interceptGradient) / determinant))
  }
  return { calibration: { intercept, slope }, matches: rows.length }
}

function opaquePlayers(data: SetupNeuralExamples, work: SetupTrainingFeatures): Uint32Array {
  if (!data.support.length) return new Uint32Array(0)
  const chunkSize = work.histories[0]?.previous.length
  if (!chunkSize || !work.matchHistoryRows) throw new Error('Equipment fitting requires match history indices')
  const keys = new Uint32Array(chunkSize * work.histories.length)
  let accounts = 0
  for (const [index, chunk] of work.histories.entries()) {
    for (let row = 0; row < chunkSize && chunk.startsAt[row]; row++) {
      const prior = chunk.previous[row]!
      keys[index * chunkSize + row] = prior < 0 ? ++accounts : keys[prior]!
    }
  }
  const players = new Uint32Array(data.support.length)
  for (let match = 0; match < data.startsAt.length; match++) {
    const start = work.matchHistoryRows[match]!
    players.set(keys.subarray(start, start + SEATS), match * SEATS)
  }
  return players
}

interface EquipmentReplayPair extends SetupEquipmentComparison {
  synergyDifference?: SetupEquipmentSynergy
}

function comparisons(data: SetupNeuralExamples, work: SetupTrainingFeatures, model: SetupNeuralModel | undefined,
  reference: Calibration, from: number, before: number, trainBefore: number, cap?: number, withheldCap?: number,
  withSynergy = false,
): EquipmentReplayPair[] {
  const frozen = data.frozenPairs
  if (!frozen) return []
  const useCapHistory = !work.transfer || withSynergy
  const players = opaquePlayers(data, work)
  const selected = new Map<number, number[]>()
  const relevant = new Set<number>()
  for (let index = 0; index < frozen.teams.length; index += 2) {
    const firstTeam = frozen.teams[index]!
    const secondTeam = frozen.teams[index + 1]!
    const firstMatch = Math.floor(firstTeam / 2)
    const secondMatch = Math.floor(secondTeam / 2)
    const startsAt = data.startsAt[firstMatch]!
    const laterAt = data.startsAt[secondMatch]!
    const availableAt = Math.max(data.availableAt[firstMatch]!, data.availableAt[secondMatch]!)
    const tuning = laterAt < trainBefore && availableAt < trainBefore && data.caps[secondMatch] !== withheldCap
    const validated = cap === undefined || (startsAt >= trainBefore && data.caps[secondMatch] === cap)
    if (startsAt < from || laterAt >= before || availableAt >= before || (!tuning && !validated)) continue
    const indices = selected.get(firstMatch)
    if (indices) indices.push(index)
    else selected.set(firstMatch, [index])
    for (const account of players.subarray(firstTeam * PLATOON_SIZE, (firstTeam + 1) * PLATOON_SIZE)) relevant.add(account)
  }
  if (!selected.size) return []

  const seatsFor = (team: number): SetupEquipmentSeat[] => {
    const start = team * PLATOON_SIZE
    const seats: SetupEquipmentSeat[] = []
    for (let index = start; index < start + PLATOON_SIZE; index++) {
      const accountId = players[index]!
      if (!relevant.has(accountId)) continue
      const vehicleId = work.matches.vehicle[index]!
      const br = work.matches.br[index]!
      seats.push({ accountId, vehicleId, role: work.catalog[vehicleId]!.role, groundRbBr: br ? br / 10 : undefined })
    }
    return seats
  }
  const arrivals = Uint32Array.from(data.availableAt, (_, index) => index)
  arrivals.sort((a, b) => data.availableAt[a]! - data.availableAt[b]!)
  const history = new SetupEquipmentHistory()
  const rows: EquipmentReplayPair[] = []
  const clans = data.matchRoles!.clans
  let next = 0
  for (const match of [...selected.keys()].sort((a, b) => a - b)) {
    const earlierAt = data.startsAt[match]!
    // An earlier-listed battle only contributes once both its replay and result were available.
    while (next < arrivals.length && data.availableAt[arrivals[next]!]! < earlierAt) {
      const available = arrivals[next++]!
      const expected = data.matchRoles?.lineupExpected?.[available] ?? 0.5
      const residual = data.winner[available]! - expected
      for (const team of [2 * available, 2 * available + 1]) {
        history.add(data.availableAt[available]!, data.caps[available]! / 10, seatsFor(team),
          withSynergy ? (team % 2 === 0 ? residual : -residual) : undefined, data.startsAt[available]!)
      }
    }
    for (const index of selected.get(match)!) {
      const firstTeam = frozen.teams[index]!
      const secondTeam = frozen.teams[index + 1]!
      const later = Math.floor(secondTeam / 2)
      const matchCap = data.caps[later]!
      const firstSeats = seatsFor(firstTeam)
      const secondSeats = seatsFor(secondTeam)
      const first = history.features(earlierAt, matchCap / 10, firstSeats)
      const second = history.features(earlierAt, matchCap / 10, secondSeats)
      const synergy = withSynergy ? history.synergyFeatures(earlierAt, matchCap / 10, firstSeats) : undefined
      const otherSynergy = withSynergy ? history.synergyFeatures(earlierAt, matchCap / 10, secondSeats) : undefined
      let incumbentDifference = frozen.baseline[index]! - frozen.baseline[index + 1]!
      if (model?.scope !== 'player') {
        const roleMix = model?.roleMix && supportsSetupNeuralCap(model, matchCap / 10) ? model.roleMix : undefined
        incumbentDifference += incumbentScore(model, frozen, index, work.width, matchCap) - incumbentScore(model, frozen, index + 1, work.width, matchCap)
          + (roleMix?.[data.matchRoles!.mixes[firstTeam]!] ?? 0) - (roleMix?.[data.matchRoles!.mixes[secondTeam]!] ?? 0)
      }
      const sideDifference = 2 * (secondTeam % 2 - firstTeam % 2)
      rows.push({ cap: matchCap, earlierAt, laterAt: data.startsAt[later]!, sideDifference,
        resultsAvailableAt: Math.max(data.availableAt[match]!, data.availableAt[later]!),
        firstWon: teamWon(data.winner, firstTeam) === 1, incumbentDifference,
        incumbentLogOdds: sideDifference * reference.intercept + reference.slope * incumbentDifference,
        difference: [first[0] - second[0], first[1] - second[1], first[2] - second[2],
            useCapHistory ? first[3] - second[3] : 0, useCapHistory ? first[4] - second[4] : 0, useCapHistory ? first[5] - second[5] : 0],
        ...(synergy && otherSynergy ? { synergyDifference: [synergy[0] - otherSynergy[0], synergy[1] - otherSynergy[1],
          synergy[2] - otherSynergy[2], synergy[3] - otherSynergy[3]] } : {}),
        capMatches: cap === undefined || withSynergy ? history.capMatches(earlierAt, matchCap / 10, firstSeats.map(seat => seat.accountId)) : 0,
        sameOpponent: clans[firstTeam ^ 1] === clans[secondTeam ^ 1],
        sameOpponentRoster: data.rosters[firstTeam ^ 1] === data.rosters[secondTeam ^ 1],
        withheld: !!data.withheldClans && [firstTeam, firstTeam ^ 1, secondTeam ^ 1].some(team => data.withheldClans!.has(clans[team]!)),
      })
    }
  }
  return rows
}

function ordinaryExamples(data: SetupNeuralExamples, work: SetupTrainingFeatures, model: SetupNeuralModel | undefined,
  reference: Calibration, from: number, before: number): (SetupEquipmentOrdinaryExample & { cap: number; withheld: boolean })[] {
  const players = opaquePlayers(data, work)
  const arrivals = Uint32Array.from(data.availableAt, (_, index) => index)
  arrivals.sort((a, b) => data.availableAt[a]! - data.availableAt[b]!)
  const seatsFor = (team: number): SetupEquipmentSeat[] => {
    const start = team * PLATOON_SIZE
    const seats: SetupEquipmentSeat[] = []
    for (let index = start; index < start + PLATOON_SIZE; index++) {
      const vehicleId = work.matches.vehicle[index]!
      const br = work.matches.br[index]!
      seats.push({ accountId: players[index]!, vehicleId, role: work.catalog[vehicleId]!.role, groundRbBr: br ? br / 10 : undefined })
    }
    return seats
  }
  const history = new SetupEquipmentHistory()
  const rows: (SetupEquipmentOrdinaryExample & { cap: number; withheld: boolean })[] = []
  const clans = data.matchRoles!.clans
  const expected = data.matchRoles!.lineupExpected!
  let next = 0
  for (let match = 0; match < data.startsAt.length; match++) {
    const startsAt = data.startsAt[match]!
    const availableAt = data.availableAt[match]!
    if (startsAt >= before || availableAt >= before) continue
    while (next < arrivals.length && data.availableAt[arrivals[next]!]! < startsAt) {
      const a = arrivals[next++]!
      const won1 = Number(data.winner[a] === 1)
      const residual = won1 - expected[a]!
      history.add(data.availableAt[a]!, data.caps[a]! / 10, seatsFor(2 * a), residual, data.startsAt[a]!)
      history.add(data.availableAt[a]!, data.caps[a]! / 10, seatsFor(2 * a + 1), -residual, data.startsAt[a]!)
    }
    if (startsAt < from) continue
    const first = 2 * match
    const matchCap = data.caps[match]!
    const s1 = seatsFor(first)
    const s2 = seatsFor(first + 1)
    const h1 = history.features(startsAt, matchCap / 10, s1)
    const h2 = history.features(startsAt, matchCap / 10, s2)
    const syn1 = history.synergyFeatures(startsAt, matchCap / 10, s1)
    const syn2 = history.synergyFeatures(startsAt, matchCap / 10, s2)
    const roleMix = model?.roleMix && supportsSetupNeuralCap(model, matchCap / 10) ? model.roleMix : undefined
    const role = (team: number) => roleMix?.[data.matchRoles!.mixes[team]!] ?? 0
    const margin = data.baseline[match]! + incumbentScore(model, data, first, work.width, matchCap) - incumbentScore(model, data, first + 1, work.width, matchCap)
      + role(first) - role(first + 1)
    rows.push({
      cap: matchCap, startsAt, availableAt, firstWon: data.winner[match] === 1,
      incumbentLogOdds: reference.intercept + reference.slope * margin,
      habits: [h1[0] - h2[0], h1[1] - h2[1], h1[2] - h2[2], h1[3] - h2[3], h1[4] - h2[4], h1[5] - h2[5]],
      synergy: [syn1[0] - syn2[0], syn1[1] - syn2[1], syn1[2] - syn2[2], syn1[3] - syn2[3]],
      withheld: !!data.withheldClans && (data.withheldClans.has(clans[first]!) || data.withheldClans.has(clans[first + 1]!)),
    })
  }
  return rows
}

function compareForecasts(rows: readonly { at: number; won: boolean; reference: number; candidate: number }[]) {
  const loss = (logit: number, won: boolean) => Math.max(logit, 0) + Math.log1p(Math.exp(-Math.abs(logit))) - Number(won) * logit
  let ref = 0
  let cand = 0
  let refCorrect = 0
  let candCorrect = 0
  const blocks = new Map<number, { n: number; diff: number }>()
  for (const row of rows) {
    const r = loss(row.reference, row.won)
    const c = loss(row.candidate, row.won)
    ref += r
    cand += c
    refCorrect += row.reference === 0 ? 0.5 : Number((row.reference > 0) === row.won)
    candCorrect += row.candidate === 0 ? 0.5 : Number((row.candidate > 0) === row.won)
    const blk = Math.floor(row.at / (6 * 3_600))
    const cur = blocks.get(blk) ?? { n: 0, diff: 0 }
    cur.n++
    cur.diff += c - r
    blocks.set(blk, cur)
  }
  const n = rows.length
  const diff = n ? (cand - ref) / n : null
  let sq = 0
  if (diff !== null) for (const b of blocks.values()) sq += (b.diff - diff * b.n) ** 2
  const radius = blocks.size > 1 ? 1.645 * Math.sqrt(sq * blocks.size / (blocks.size - 1)) / n : null
  return { matches: n, referenceLoss: n ? ref / n : null, candidateLoss: n ? cand / n : null,
    referenceAccuracy: n ? refCorrect / n : null, candidateAccuracy: n ? candCorrect / n : null, difference: diff,
    lower95: diff !== null && radius !== null ? diff - radius : null,
    upper95: diff !== null && radius !== null ? diff + radius : null }
}

function evaluateOrdinary(
  rows: readonly SetupEquipmentOrdinaryExample[], habits: SetupEquipmentHabits, synergy: SetupEquipmentSynergy,
  blend: number, maxPairLogit: number,
) {
  return compareForecasts(rows.map(row => {
    const raw = blend * (setupEquipmentHabitScore(row.habits, habits) + setupEquipmentSynergyScore(row.synergy, synergy))
    return { at: row.startsAt, won: row.firstWon, reference: row.incumbentLogOdds,
      candidate: row.incumbentLogOdds + Math.max(-maxPairLogit, Math.min(maxPairLogit, raw)) }
  }))
}

/** Use the serving blend and bound on actual equipment alternatives for the same eight. */
function evaluateReplayPairs(rows: readonly EquipmentReplayPair[], slope: number, candidate: SetupEquipmentFit, packaged?: SetupEquipmentFit) {
  const logit = (row: EquipmentReplayPair, fit?: SetupEquipmentFit): number => {
    if (!fit) return row.incumbentLogOdds
    const { weights, synergyWeights, maxDelta } = setupEquipmentWeights(fit, row.cap / 10, row.capMatches)
    const change = setupEquipmentHabitScore(row.difference, weights) + (row.synergyDifference && synergyWeights
      ? setupEquipmentSynergyScore(row.synergyDifference, synergyWeights) : 0)
    return row.incumbentLogOdds + slope * Math.max(-maxDelta, Math.min(maxDelta, change))
  }
  const trials = rows.map(row => ({ at: row.laterAt, won: row.firstWon, baseline: logit(row),
    reference: logit(row, packaged), candidate: logit(row, candidate), close: Math.abs(row.incumbentLogOdds) <= Math.LN2,
    withheld: row.withheld, sameOpponentRoster: row.sameOpponentRoster }))
  const packagedTrials = packaged ? trials.map(row => ({ ...row, reference: row.baseline, candidate: row.reference })) : undefined
  const neutralTrials = trials.map(row => ({ ...row, reference: row.baseline }))
  return {
    packagedAgainstBaseline: packagedTrials ? compareForecasts(packagedTrials) : null,
    packagedClose: packagedTrials ? compareForecasts(packagedTrials.filter(row => row.close)) : null,
    packagedSameOpponentRoster: packagedTrials ? compareForecasts(packagedTrials.filter(row => row.sameOpponentRoster)) : null,
    refitAgainstBaseline: compareForecasts(neutralTrials),
    refitCloseAgainstBaseline: compareForecasts(neutralTrials.filter(row => row.close)),
    reference: packaged ? 'packaged' : 'baseline',
    refit: compareForecasts(trials),
    close: compareForecasts(trials.filter(row => row.close)),
    reserved: compareForecasts(trials.filter(row => row.withheld)),
    sameOpponentRoster: compareForecasts(trials.filter(row => row.sameOpponentRoster)),
  }
}

function timestamp(value: string | undefined): number {
  return value === undefined ? NaN : Math.floor(Date.parse(value) / 1_000)
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    cap: { type: 'string' }, 'train-from': { type: 'string' }, 'train-before': { type: 'string' }, 'holdout-before': { type: 'string' },
    'fresh-after': { type: 'string' }, incumbent: { type: 'string' }, archive: { type: 'string', multiple: true },
    'vehicle-ratings': { type: 'string' }, 'all-br': { type: 'boolean' }, transfer: { type: 'boolean' }, 'withhold-br': { type: 'boolean' },
    ordinary: { type: 'boolean' },
  } })
  const [snapshot] = positionals
  const rating = Number(values.cap)
  const cap = Math.round(rating * 10)
  const allBr = values['all-br'] === true
  const ordinary = values.ordinary === true
  const trainBefore = timestamp(values['train-before'])
  const trainFrom = values['train-from'] === undefined ? trainBefore - 7 * DAY : timestamp(values['train-from'])
  const holdoutBefore = timestamp(values['holdout-before'])
  const requestedFresh = values['fresh-after'] === undefined ? 0 : timestamp(values['fresh-after'])
  const transfer = values.transfer === true
  const withheldCap = values['withhold-br'] ? cap : undefined
  if (positionals.length !== 1 || !snapshot || holdoutBefore <= 0 || !Number.isSafeInteger(holdoutBefore)) throw new Error(USAGE)
  if (allBr ? (values.cap !== undefined || values['train-from'] !== undefined || values['train-before'] !== undefined
    || values.incumbent !== undefined || values['fresh-after'] !== undefined || transfer || values['withhold-br'] || ordinary)
    : (!validBattleRating(rating) || !Number.isSafeInteger(requestedFresh) || (withheldCap !== undefined && !transfer)
      || !(trainFrom > 0 && trainFrom < trainBefore && trainBefore < holdoutBefore))) throw new Error(USAGE)

  const [vehicles, ratings, incumbentFile] = await Promise.all([
    loadCachedVehicleDict(),
    values['vehicle-ratings'] === undefined ? undefined : readSetupVehicleRatings(values['vehicle-ratings']),
    values.incumbent === undefined ? undefined : readFile(values.incumbent, 'utf8'),
  ])
  let model: SetupNeuralModel | undefined
  if (incumbentFile !== undefined) {
    const parsed = JSON.parse(incumbentFile) as { model?: unknown }
    const stored = parsed && typeof parsed === 'object' && 'model' in parsed ? parsed.model : parsed
    if (!compatibleSetupNeuralModel(stored, SETUP_NEURAL_FEATURES.length)) throw new Error('Incompatible incumbent setup model')
    if (!ordinary && (stored.transfer === true) !== transfer) throw new Error('Incumbent and equipment fit must use the same history mode')
    model = stored
  }
  const freshFrom = Math.max(trainBefore, requestedFresh + 1, (model?.validatedThrough ?? 0) + 1)
  const dbPath = resolve(snapshot)
  const archives = values.archive?.map(file => resolve(file)) ?? []
  const threads = availableParallelism()
  const observeOpening = model !== undefined && usesSetupOpening(model)
  const referenceTransfer = model ? model.transfer === true : transfer
  const { data, work, openingBatches, recoveredBattles, stages } = (() => {
    using database = new DatabaseSync(dbPath, { readOnly: true })
    database.exec('PRAGMA busy_timeout = 5000; BEGIN;')
    const recoveredBattles = archives.length ? recoverPlatoonNeuralAvailability(archives, 0, holdoutBefore, database) : 0
    const examples = collectSetupTrainingExamples('', holdoutBefore, vehicles, database, recoveredBattles > 0, true, ratings,
      observeOpening ? threads : 0, model ? setupNeuralFeatureWidth(model) : SETUP_NEURAL_V5_FEATURE_COUNT,
      { transfer: referenceTransfer, brHistory: model?.brHistory === true, population: allBr || ordinary, recordHistoryRows: true })
    const stages = allBr ? getScoutStages(database).map(({ startsAt, endsAt, maxBr }) => ({
      from: startsAt + STAGE_SWITCH_DELAY_SEC, until: endsAt + STAGE_SWITCH_DELAY_SEC, cap: Math.round(maxBr * 10),
    })) : []
    return { ...examples, recoveredBattles, stages }
  })()
  console.error('[platoons] Reconstructing %d eligible matches with %d logical CPUs', data.winner.length, threads)
  if (observeOpening) await loadSetupTrainingOpenings(dbPath, work.histories, openingBatches, vehicles)
  work.includeOpeningInputs = observeOpening
  await buildSetupTrainingFeatures(work, threads)
  if (allBr) {
    const examples = comparisons(data, work, undefined, { intercept: 0, slope: 1 }, 0, holdoutBefore, 0)
    const report = await validateSetupEquipmentByBr(data, examples, stages, holdoutBefore, threads)
    console.log(JSON.stringify({ eligibleMatches: data.winner.length, pairs: examples.length, recoveredBattles, coverage: data.coverage,
      ...report }, null, 2))
    return
  }
  const { calibration, matches: calibrationMatches } = calibrateReference(data, model, work.width, trainFrom, trainBefore, withheldCap)
  if (ordinary) {
    const allRows = ordinaryExamples(data, work, model, calibration, trainFrom, holdoutBefore)
    const trainRows = allRows.filter(row => row.startsAt < trainBefore && row.availableAt < trainBefore && !row.withheld
      && row.cap !== withheldCap)
    const holdoutRows = allRows.filter(row => row.startsAt >= trainBefore && (row.cap === cap || cap === 0))
    const freshRows = holdoutRows.filter(row => row.startsAt >= freshFrom)
    const fit = fitSetupEquipmentOrdinary(trainRows, trainFrom, trainBefore)
    if (!fit) throw new Error('Insufficient earlier ordinary matches for an equipment fit')
    const round6 = (v: number) => Math.round(1e6 * v) / 1e6
    const weights = fit.habits.map(round6) as unknown as SetupEquipmentHabits
    const synergyWeights = fit.synergy.map(round6) as unknown as SetupEquipmentSynergy
    const blend = 0.75
    const maxPairLogit = 0.25
    const candidate: SetupEquipmentFit = { trainedThrough: trainBefore, validatedThrough: holdoutBefore,
      weights, synergyWeights, baselineSlope: round6(calibration.slope), blend, maxPairLogit }
    const packaged = validatedEquipmentFit(cap / 10, freshFrom)
    const pairs = comparisons(data, work, model, calibration, freshFrom, holdoutBefore, freshFrom, cap, withheldCap, true)
    console.log(JSON.stringify({
      mode: 'ordinary', cap: cap / 10, trainFrom, trainedThrough: trainBefore, validatedThrough: holdoutBefore, freshFrom,
      eligibleMatches: data.winner.length, trainingMatches: trainRows.length, calibrationMatches, threads,
      weights, synergyWeights, baselineSlope: round6(calibration.slope), blend, maxPairLogit,
      holdout: evaluateOrdinary(holdoutRows, weights, synergyWeights, blend, maxPairLogit),
      holdoutReserved: evaluateOrdinary(holdoutRows.filter(r => r.withheld), weights, synergyWeights, blend, maxPairLogit),
      fresh: evaluateOrdinary(freshRows, weights, synergyWeights, blend, maxPairLogit),
      freshReserved: evaluateOrdinary(freshRows.filter(r => r.withheld), weights, synergyWeights, blend, maxPairLogit),
      freshSetupComparisons: evaluateReplayPairs(pairs, calibration.slope, candidate, packaged),
    }, null, 2))
    return
  }
  const examples = comparisons(data, work, model, calibration, trainFrom, holdoutBefore, trainBefore, cap, withheldCap)
  const training = examples.filter(row => row.laterAt < trainBefore && row.resultsAvailableAt < trainBefore)
  const weights = fitSetupEquipmentHabits(training, trainFrom, trainBefore)
  if (!weights) throw new Error('Insufficient earlier same-roster comparisons for an equipment fit')
  const holdout = examples.filter(row => row.cap === cap && row.earlierAt >= trainBefore)
  const close = holdout.filter(row => Math.abs(row.incumbentLogOdds) <= Math.LN2)
  const summarize = (scope: readonly SetupEquipmentPairExample[], from: number) =>
    evaluateSetupEquipmentHabits(scope, from, holdoutBefore, weights, BLEND, MAX_PAIR_LOGIT)
  console.log(JSON.stringify({
    cap: cap / 10, trainFrom, trainedThrough: trainBefore, validatedThrough: holdoutBefore, freshFrom,
    ...(transfer ? { transfer, withheldBr: withheldCap !== undefined } : {}),
    eligibleMatches: data.winner.length, recoveredBattles, calibrationMatches, threads, trainingPairs: training.length,
    weights, baselineSlope: calibration.slope, blend: BLEND, maxPairLogit: MAX_PAIR_LOGIT,
    holdout: summarize(holdout, trainBefore), fresh: summarize(holdout, freshFrom), freshClose: summarize(close, freshFrom),
    sameOpponent: summarize(holdout.filter(row => row.sameOpponent), freshFrom),
    sameOpponentRoster: summarize(holdout.filter(row => row.sameOpponentRoster), freshFrom),
  }, null, 2))
}

await main()
