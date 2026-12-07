import { PLATOON_SIZE } from './plan.js'

const SEATS = 2 * PLATOON_SIZE
const DAY = 86_400
const BINS = 64
export const SETUP_GBDT_MAX_TREES = 256
export const SETUP_GBDT_MAX_NODES = 63

/**
 * Compact flat decision tree storing direct feature thresholds so inference
 * needs no quantile-edge lookup or feature standardization.
 * Internal nodes have `feature[i] >= 0`; leaves have `feature[i] === -1`.
 */
export interface SetupGbdtTree {
  feature: readonly number[]
  threshold: readonly number[]
  left: readonly number[]
  right: readonly number[]
  value: readonly number[]
}

export interface SetupGbdtModel {
  trees: readonly SetupGbdtTree[]
  maxAdjustment: number
}

export interface SetupGbdtTrainOptions {
  maxDepth: number
  maxTrees: number
  learningRate: number
  lambda: number
  minChildHessian: number
  colSample: number
  rowSample: number
  halfLifeDays: number | null
  seed: number
  maxAdjustment: number
  patience?: number
  /** Grow the highest-gain leaf next (LightGBM-style) instead of level-by-level. */
  leafWise?: boolean
  /** Maximum leaf count per tree when `leafWise` is true (bounded by SETUP_GBDT_MAX_NODES). */
  maxLeaves?: number
  /** Skip scoring matches outside `tuneIndices` when only tune seat outputs are needed. */
  skipAllMatchPredictions?: boolean
}

export interface SetupGbdtTrainInput {
  features: Float32Array
  width: number
  columns: readonly number[]
  support: Uint8Array
  winner: Uint8Array
  startsAt: Uint32Array
  baseOffset: Float64Array
  trainIndices: ArrayLike<number>
  /** Optional weight for an original match index, multiplied by recency on the train split. */
  matchWeights?: Float32Array
  tuneIndices: ArrayLike<number>
  tuneStartsAt: number
  calibration: { intercept: number; slope: number }
}

export interface SetupGbdtTrainResult {
  model: SetupGbdtModel
  predictions: Float64Array
  /** Per-seat materialized predictions on `tuneIndices` (length `tuneIndices.length * SEATS`). */
  tuneSeatPredictions: Float32Array
  bestTrees: number
  bestTuneLoss: number
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
const sigmoid = (logit: number) => 1 / (1 + Math.exp(-logit))
const logLoss = (target: number, logit: number) => Math.max(0, logit) + Math.log1p(Math.exp(-Math.abs(logit))) - target * logit
const round6 = (value: number) => Math.round(1e6 * value) / 1e6

function validTree(value: unknown, width: number): value is SetupGbdtTree {
  if (!value || typeof value !== 'object') return false
  const tree = value as Partial<SetupGbdtTree>
  const { feature, threshold, left, right, value: values } = tree
  if (!Array.isArray(feature) || !Array.isArray(threshold) || !Array.isArray(left)
    || !Array.isArray(right) || !Array.isArray(values)) return false
  const size = feature.length
  if (size < 1 || size > SETUP_GBDT_MAX_NODES
    || threshold.length !== size || left.length !== size || right.length !== size || values.length !== size) return false
  for (let i = 0; i < size; i++) {
    const col = feature[i]
    const cut = threshold[i]
    const l = left[i]
    const r = right[i]
    const v = values[i]
    if (typeof col !== 'number' || !Number.isInteger(col) || typeof cut !== 'number' || !Number.isFinite(cut)
      || typeof l !== 'number' || !Number.isInteger(l) || typeof r !== 'number' || !Number.isInteger(r)
      || typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 5) return false
    if (col === -1) {
      if (l !== -1 || r !== -1) return false
    } else if (col < 0 || col >= width || l <= i || l >= size || r <= i || r >= size || l === r) {
      return false
    }
  }
  return true
}

export function validSetupGbdtModel(value: unknown, width: number): value is SetupGbdtModel {
  if (!value || typeof value !== 'object') return false
  const model = value as Partial<SetupGbdtModel>
  return Array.isArray(model.trees) && model.trees.length > 0 && model.trees.length <= SETUP_GBDT_MAX_TREES
    && typeof model.maxAdjustment === 'number' && Number.isFinite(model.maxAdjustment)
    && model.maxAdjustment > 0 && model.maxAdjustment <= 1
    && model.trees.every(tree => validTree(tree, width))
}

function evaluateTree(tree: SetupGbdtTree, features: ArrayLike<number>, offset: number): number {
  let node = 0
  while (true) {
    const col = tree.feature[node]!
    if (col < 0) return tree.value[node]!
    const value = features[offset + col]!
    if (!Number.isFinite(value)) return 0
    node = value <= tree.threshold[node]! ? tree.left[node]! : tree.right[node]!
  }
}

export function evaluateSetupGbdt(model: SetupGbdtModel, features: ArrayLike<number>, offset = 0): number {
  let sum = 0
  for (const tree of model.trees) sum += evaluateTree(tree, features, offset)
  const bounded = clamp(sum, -model.maxAdjustment, model.maxAdjustment)
  return Number.isFinite(bounded) ? bounded : 0
}

function evalBinnedTree(tree: SetupGbdtTree, binned: Uint8Array, offset: number): number {
  let node = 0
  while (true) {
    const col = tree.feature[node]!
    if (col < 0) return tree.value[node]!
    node = binned[offset + col]! <= tree.threshold[node]! ? tree.left[node]! : tree.right[node]!
  }
}

function materializeTree(tree: SetupGbdtTree, columns: readonly number[], edges: readonly Float32Array[]): SetupGbdtTree {
  const size = tree.feature.length
  const feature = new Array<number>(size)
  const threshold = new Array<number>(size)
  const value = new Array<number>(size)
  for (let i = 0; i < size; i++) {
    const col = tree.feature[i]!
    if (col < 0) {
      feature[i] = -1
      threshold[i] = 0
      value[i] = round6(tree.value[i]!)
    } else {
      feature[i] = columns[col]!
      // The binner includes the cut itself in the left child. Keep the exact Float32 cut on disk.
      threshold[i] = edges[col]![tree.threshold[i]!]!
      value[i] = 0
    }
  }
  return { feature, threshold, left: [...tree.left], right: [...tree.right], value }
}

/**
 * Fit a pairwise histogram GBDT for team-sum logistic loss:
 *   P(team1 wins) = sigmoid(a + b * (base + sum_{s in team1} F(x_s) - sum_{s in team2} F(x_s)))
 * Uses LightGBM-style histogram subtraction (build only the smaller child, subtract from parent),
 * optional leaf-wise growth, and exact per-seat `maxAdjustment` clamping during boosting.
 */
export function trainSetupGbdt(input: SetupGbdtTrainInput, options: SetupGbdtTrainOptions): SetupGbdtTrainResult {
  const { features, width, columns, support, winner, startsAt, baseOffset, trainIndices, matchWeights, tuneIndices, tuneStartsAt, calibration } = input
  const d = columns.length
  const numMatches = winner.length
  const nTrain = trainIndices.length
  const nTune = tuneIndices.length
  const nTrainSeats = nTrain * SEATS
  const nTuneSeats = nTune * SEATS
  const maxAdj = options.maxAdjustment

  // Sample whole matches across the training span so every seat and both sides contribute to the bins.
  const sampledMatches = Math.min(nTrain, Math.floor(65_536 / SEATS))
  const edges: Float32Array[] = []
  const nBinsArr = new Int32Array(d)
  const featOff = new Int32Array(d)
  let totalBins = 0
  const sample = new Float32Array(sampledMatches * SEATS)
  for (let j = 0; j < d; j++) {
    const col = columns[j]!
    let count = 0
    for (let i = 0; i < sampledMatches; i++) {
      const start = trainIndices[Math.floor((i + 0.5) * nTrain / sampledMatches)]! * SEATS
      for (let seat = start; seat < start + SEATS; seat++) {
        if (!support[seat]) continue
        const val = features[seat * width + col]!
        if (Number.isFinite(val)) sample[count++] = val
      }
    }
    const sorted = sample.subarray(0, count).sort()
    const cuts: number[] = []
    for (let b = 1; b < BINS && count > 0; b++) {
      const cut = sorted[Math.floor(b * count / BINS)]!
      if (!cuts.length || cut > cuts[cuts.length - 1]!) cuts.push(cut)
    }
    edges.push(Float32Array.from(cuts))
    nBinsArr[j] = cuts.length + 1
    featOff[j] = totalBins
    totalBins += cuts.length + 1
  }
  const histSize = Math.max(1, totalBins)

  // Quantize train and tune seats into contiguous local arrays for cache-friendly histograms.
  const quantizeSubset = (indices: ArrayLike<number>, count: number) => {
    const binned = new Uint8Array(count * SEATS * d)
    const sup = new Uint8Array(count * SEATS)
    for (let i = 0; i < count; i++) {
      const mFirst = indices[i]! * SEATS
      const lFirst = i * SEATS
      for (let s = 0; s < SEATS; s++) {
        const gSeat = mFirst + s
        if (!support[gSeat]) continue
        const lSeat = lFirst + s
        sup[lSeat] = 1
        const srcOff = gSeat * width
        const dstOff = lSeat * d
        for (let j = 0; j < d; j++) {
          const val = features[srcOff + columns[j]!]!
          const cuts = edges[j]!
          let lo = 0
          let hi = cuts.length
          while (lo < hi) {
            const mid = (lo + hi) >>> 1
            if (val <= cuts[mid]!) hi = mid
            else lo = mid + 1
          }
          binned[dstOff + j] = lo
        }
      }
    }
    return { binned, sup }
  }
  const { binned: trainBinned, sup: trainSup } = quantizeSubset(trainIndices, nTrain)
  const { binned: tuneBinned, sup: tuneSup } = quantizeSubset(tuneIndices, nTune)

  let rng = options.seed | 0
  const rand = () => {
    rng ^= rng << 13
    rng ^= rng >>> 17
    rng ^= rng << 5
    return (rng >>> 0) / 0x1_0000_0000
  }

  const mWeights = new Float64Array(nTrain)
  for (let i = 0; i < nTrain; i++) {
    const m = trainIndices[i]!
    const recency = options.halfLifeDays === null ? 1 : 2 ** ((startsAt[m]! - tuneStartsAt) / (DAY * options.halfLifeDays))
    mWeights[i] = (matchWeights?.[m] ?? 1) * recency
  }
  const trainPred = new Float64Array(nTrain)
  const trainSeatRaw = new Float64Array(nTrainSeats)
  const tuneSeatRaw = new Float64Array(nTuneSeats)
  const grad = new Float64Array(nTrainSeats)
  const hess = new Float64Array(nTrainSeats)
  const activeSeats = new Int32Array(nTrainSeats)

  const leafWise = options.leafWise === true
  const maxLeavesCap = Math.floor((SETUP_GBDT_MAX_NODES + 1) / 2)
  const maxLeaves = Math.max(2, Math.min(maxLeavesCap, options.maxLeaves ?? (1 << Math.min(5, options.maxDepth))))
  const maxTreeNodes = Math.min(SETUP_GBDT_MAX_NODES, leafWise ? 2 * maxLeaves - 1 : (1 << (Math.min(5, options.maxDepth) + 1)) - 1)
  const nodeStarts = new Int32Array(maxTreeNodes)
  const nodeEnds = new Int32Array(maxTreeNodes)
  const nodeDepth = new Int32Array(maxTreeNodes)
  const allHistG = new Float64Array(maxTreeNodes * histSize)
  const allHistH = new Float64Array(maxTreeNodes * histSize)
  const sampledCols = new Int32Array(d)
  const patience = options.patience ?? 24

  const binnedTrees: SetupGbdtTree[] = []
  let bestTuneLoss = Infinity
  let bestTrees = 0
  let noImprove = 0

  for (let round = 0; round < options.maxTrees; round++) {
    let activeCount = 0
    for (let i = 0; i < nTrain; i++) {
      if (options.rowSample < 1 && rand() > options.rowSample) continue
      const m = trainIndices[i]!
      const logit = calibration.intercept + calibration.slope * (baseOffset[m]! + trainPred[i]!)
      const prob = sigmoid(logit)
      const weight = mWeights[i]!
      const gVal = weight * calibration.slope * (prob - winner[m]!)
      const hVal = weight * calibration.slope * calibration.slope * Math.max(1e-6, prob * (1 - prob))
      const baseSeat = i * SEATS
      for (let s = 0; s < SEATS; s++) {
        const local = baseSeat + s
        if (!trainSup[local]) continue
        const sp = trainSeatRaw[local]!
        const sg = s < PLATOON_SIZE ? gVal : -gVal
        // Exact subgradient of per-seat clamp: skip seats already saturated in the push direction.
        if ((sp >= maxAdj && sg < 0) || (sp <= -maxAdj && sg > 0)) continue
        grad[local] = sg
        hess[local] = hVal
        activeSeats[activeCount++] = local
      }
    }
    if (activeCount === 0) break

    let nSampled = 0
    for (let j = 0; j < d; j++) {
      if (options.colSample >= 1 || rand() <= options.colSample) sampledCols[nSampled++] = j
    }
    if (nSampled === 0) sampledCols[nSampled++] = Math.floor(rand() * d)

    const seatOrder = activeSeats.subarray(0, activeCount)
    const buildHist = (node: number, start: number, end: number): void => {
      const nOff = node * histSize
      for (let sc = 0; sc < nSampled; sc++) {
        const j = sampledCols[sc]!
        const off = nOff + featOff[j]!
        allHistG.fill(0, off, off + nBinsArr[j]!)
        allHistH.fill(0, off, off + nBinsArr[j]!)
      }
      for (let k = start; k < end; k++) {
        const idx = seatOrder[k]!
        const g = grad[idx]!
        const h = hess[idx]!
        const rowOff = idx * d
        for (let sc = 0; sc < nSampled; sc++) {
          const j = sampledCols[sc]!
          const slot = nOff + featOff[j]! + trainBinned[rowOff + j]!
          allHistG[slot] = allHistG[slot]! + g
          allHistH[slot] = allHistH[slot]! + h
        }
      }
    }
    const subHist = (dst: number, parent: number, sib: number): void => {
      const dOff = dst * histSize
      const pOff = parent * histSize
      const sOff = sib * histSize
      for (let sc = 0; sc < nSampled; sc++) {
        const j = sampledCols[sc]!
        const fOff = featOff[j]!
        const nb = nBinsArr[j]!
        const dp = dOff + fOff
        const pp = pOff + fOff
        const sp = sOff + fOff
        for (let b = 0; b < nb; b++) {
          allHistG[dp + b] = allHistG[pp + b]! - allHistG[sp + b]!
          allHistH[dp + b] = allHistH[pp + b]! - allHistH[sp + b]!
        }
      }
    }
    const findBestSplit = (node: number, totG: number, totH: number) => {
      const nOff = node * histSize
      const parentScore = (totG * totG) / (totH + options.lambda)
      let bestGain = 1e-4
      let bestCol = -1
      let bestBin = -1
      let bestGL = 0
      let bestHL = 0
      for (let sc = 0; sc < nSampled; sc++) {
        const j = sampledCols[sc]!
        const nb = nBinsArr[j]!
        if (nb <= 1) continue
        const off = nOff + featOff[j]!
        let gL = 0
        let hL = 0
        for (let b = 0; b < nb - 1; b++) {
          gL += allHistG[off + b]!
          hL += allHistH[off + b]!
          const hR = totH - hL
          if (hL < options.minChildHessian || hR < options.minChildHessian) continue
          const gR = totG - gL
          const gain = (gL * gL) / (hL + options.lambda) + (gR * gR) / (hR + options.lambda) - parentScore
          if (gain > bestGain) {
            bestGain = gain
            bestCol = j
            bestBin = b
            bestGL = gL
            bestHL = hL
          }
        }
      }
      return { bestGain, bestCol, bestBin, bestGL, bestHL }
    }

    const feature: number[] = [-1]
    const threshold: number[] = [0]
    const left: number[] = [-1]
    const right: number[] = [-1]
    const values: number[] = [0]
    nodeStarts[0] = 0
    nodeEnds[0] = activeCount
    nodeDepth[0] = 0

    let rootG = 0
    let rootH = 0
    for (let k = 0; k < activeCount; k++) {
      const idx = seatOrder[k]!
      rootG += grad[idx]!
      rootH += hess[idx]!
    }
    values[0] = clamp(-rootG / (rootH + options.lambda), -maxAdj, maxAdj)

    const splitNode = (node: number, bestCol: number, bestBin: number, totG: number, totH: number, bestGL: number, bestHL: number) => {
      const start = nodeStarts[node]!
      const end = nodeEnds[node]!
      const leftId = feature.length
      const rightId = leftId + 1
      feature[node] = bestCol
      threshold[node] = bestBin
      left[node] = leftId
      right[node] = rightId
      feature.push(-1, -1)
      threshold.push(0, 0)
      left.push(-1, -1)
      right.push(-1, -1)
      const gR = totG - bestGL
      const hR = totH - bestHL
      values.push(
        clamp(-bestGL / (bestHL + options.lambda), -maxAdj, maxAdj),
        clamp(-gR / (hR + options.lambda), -maxAdj, maxAdj),
      )
      let l = start
      let r = end - 1
      while (l <= r) {
        const idx = seatOrder[l]!
        if (trainBinned[idx * d + bestCol]! <= bestBin) l++
        else {
          seatOrder[l] = seatOrder[r]!
          seatOrder[r] = idx
          r--
        }
      }
      nodeStarts[leftId] = start
      nodeEnds[leftId] = l
      nodeStarts[rightId] = l
      nodeEnds[rightId] = end
      const nextDepth = nodeDepth[node]! + 1
      nodeDepth[leftId] = nextDepth
      nodeDepth[rightId] = nextDepth
      return { leftId, rightId, leftCount: l - start, rightCount: end - l, gL: bestGL, hL: bestHL, gR, hR, nextDepth }
    }

    if (options.maxDepth > 0 && rootH >= 2 * options.minChildHessian && feature.length + 2 <= maxTreeNodes) {
      buildHist(0, 0, activeCount)
      if (leafWise) {
        interface CandidateSplit {
          node: number; totG: number; totH: number
          bestGain: number; bestCol: number; bestBin: number; bestGL: number; bestHL: number
        }
        const queue: CandidateSplit[] = []
        const rootSplit = findBestSplit(0, rootG, rootH)
        if (rootSplit.bestCol >= 0) queue.push({ node: 0, totG: rootG, totH: rootH, ...rootSplit })
        let leafCount = 1
        while (queue.length > 0 && leafCount < maxLeaves && feature.length + 2 <= maxTreeNodes) {
          let bestIdx = 0
          for (let q = 1; q < queue.length; q++) {
            const cur = queue[q]!
            const prev = queue[bestIdx]!
            if (cur.bestGain > prev.bestGain || (cur.bestGain === prev.bestGain && cur.node < prev.node)) bestIdx = q
          }
          const top = queue.splice(bestIdx, 1)[0]!
          const child = splitNode(top.node, top.bestCol, top.bestBin, top.totG, top.totH, top.bestGL, top.bestHL)
          leafCount++
          if (leafCount < maxLeaves && child.nextDepth < options.maxDepth && feature.length + 2 <= maxTreeNodes) {
            if (child.leftCount <= child.rightCount) {
              buildHist(child.leftId, nodeStarts[child.leftId]!, nodeEnds[child.leftId]!)
              subHist(child.rightId, top.node, child.leftId)
            } else {
              buildHist(child.rightId, nodeStarts[child.rightId]!, nodeEnds[child.rightId]!)
              subHist(child.leftId, top.node, child.rightId)
            }
            if (child.hL >= 2 * options.minChildHessian) {
              const sL = findBestSplit(child.leftId, child.gL, child.hL)
              if (sL.bestCol >= 0) queue.push({ node: child.leftId, totG: child.gL, totH: child.hL, ...sL })
            }
            if (child.hR >= 2 * options.minChildHessian) {
              const sR = findBestSplit(child.rightId, child.gR, child.hR)
              if (sR.bestCol >= 0) queue.push({ node: child.rightId, totG: child.gR, totH: child.hR, ...sR })
            }
          }
        }
      } else {
        let levelNodes = [{ node: 0, totG: rootG, totH: rootH }]
        for (let depth = 0; depth < options.maxDepth; depth++) {
          const nextLevel: { node: number; totG: number; totH: number }[] = []
          for (const { node, totG, totH } of levelNodes) {
            if (totH < 2 * options.minChildHessian || feature.length + 2 > maxTreeNodes) continue
            const split = findBestSplit(node, totG, totH)
            if (split.bestCol < 0) continue
            const child = splitNode(node, split.bestCol, split.bestBin, totG, totH, split.bestGL, split.bestHL)
            if (depth + 1 < options.maxDepth) {
              if (child.leftCount <= child.rightCount) {
                buildHist(child.leftId, nodeStarts[child.leftId]!, nodeEnds[child.leftId]!)
                subHist(child.rightId, node, child.leftId)
              } else {
                buildHist(child.rightId, nodeStarts[child.rightId]!, nodeEnds[child.rightId]!)
                subHist(child.leftId, node, child.rightId)
              }
              nextLevel.push(
                { node: child.leftId, totG: child.gL, totH: child.hL },
                { node: child.rightId, totG: child.gR, totH: child.hR },
              )
            }
          }
          levelNodes = nextLevel
          if (!levelNodes.length) break
        }
      }
    }

    for (let i = 0; i < values.length; i++) values[i] = values[i]! * options.learningRate
    const tree: SetupGbdtTree = { feature, threshold, left, right, value: values }
    binnedTrees.push(tree)

    for (let i = 0; i < nTrain; i++) {
      const baseSeat = i * SEATS
      let diff = 0
      for (let s = 0; s < SEATS; s++) {
        const local = baseSeat + s
        if (!trainSup[local]) continue
        const updated = trainSeatRaw[local]! + evalBinnedTree(tree, trainBinned, local * d)
        trainSeatRaw[local] = updated
        diff += (s < PLATOON_SIZE ? 1 : -1) * clamp(updated, -maxAdj, maxAdj)
      }
      trainPred[i] = diff
    }
    if (nTune > 0) {
      let tuneLoss = 0
      for (let i = 0; i < nTune; i++) {
        const m = tuneIndices[i]!
        const baseSeat = i * SEATS
        let diff = 0
        for (let s = 0; s < SEATS; s++) {
          const local = baseSeat + s
          if (!tuneSup[local]) continue
          const updated = tuneSeatRaw[local]! + evalBinnedTree(tree, tuneBinned, local * d)
          tuneSeatRaw[local] = updated
          diff += (s < PLATOON_SIZE ? 1 : -1) * clamp(updated, -maxAdj, maxAdj)
        }
        tuneLoss += logLoss(winner[m]!, calibration.intercept + calibration.slope * (baseOffset[m]! + diff))
      }
      tuneLoss /= nTune
      if (tuneLoss < bestTuneLoss - 1e-6) {
        bestTuneLoss = tuneLoss
        bestTrees = binnedTrees.length
        noImprove = 0
      } else if (++noImprove >= patience) {
        break
      }
    } else {
      bestTrees = binnedTrees.length
    }
  }

  const kept = Math.max(1, bestTrees)
  const usedTrees = binnedTrees.slice(0, kept).map(tree => materializeTree(tree, columns, edges))
  const model: SetupGbdtModel = { trees: usedTrees, maxAdjustment: maxAdj }
  const tuneSeatPredictions = new Float32Array(nTuneSeats)
  let materializedTuneLoss = 0
  for (let i = 0; i < nTune; i++) {
    const match = tuneIndices[i]!
    const first = match * SEATS
    const outBase = i * SEATS
    let difference = 0
    for (let s = 0; s < SEATS; s++) {
      if (!support[first + s]) continue
      const value = evaluateSetupGbdt(model, features, (first + s) * width)
      tuneSeatPredictions[outBase + s] = value
      difference += (s < PLATOON_SIZE ? 1 : -1) * value
    }
    materializedTuneLoss += logLoss(winner[match]!, calibration.intercept + calibration.slope * (baseOffset[match]! + difference))
  }
  const predictions = new Float64Array(options.skipAllMatchPredictions ? 0 : numMatches)
  if (!options.skipAllMatchPredictions) {
    for (let m = 0; m < numMatches; m++) {
      const first = m * SEATS
      let diff = 0
      for (let s = 0; s < SEATS; s++) {
        if (!support[first + s]) continue
        diff += (s < PLATOON_SIZE ? 1 : -1) * evaluateSetupGbdt(model, features, (first + s) * width)
      }
      predictions[m] = diff
    }
  }
  return { model, predictions, tuneSeatPredictions, bestTrees: kept, bestTuneLoss: nTune ? materializedTuneLoss / nTune : bestTuneLoss }
}
