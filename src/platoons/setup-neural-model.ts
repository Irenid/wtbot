import { validBattleRating } from '../clan-season.js'
import { evaluateSetupGbdt, validSetupGbdtModel, type SetupGbdtModel } from './setup-gbdt.js'
import {
  SETUP_NEURAL_FEATURES, SETUP_NEURAL_PLAYER_INPUTS, SETUP_NEURAL_V5_FEATURE_COUNT, SETUP_NEURAL_V6_FEATURE_COUNT,
  SETUP_NEURAL_V7_FEATURE_COUNT, SETUP_NEURAL_V9_FEATURE_COUNT, setupNeuralPlayerSupported,
} from './setup-neural-features.js'
import { MAX_ROLE_MIX_ADJUSTMENT, SETUP_ROLE_MIX_SIZE } from './setup-role-mix.js'

export const SETUP_NEURAL_VERSION = 7
export const SETUP_NEURAL_OPENING_VERSION = 8
export const SETUP_NEURAL_HYBRID_VERSION = 9
const V1_FEATURES = 46
const V2_FEATURES = 58
const V3_FEATURES = 63
const V4_FEATURES = 63
export const SETUP_NEURAL_INPUT_CLIP = 4
export const SETUP_NEURAL_FEATURE_QUANTIZATION = 127 / SETUP_NEURAL_INPUT_CLIP
export const SETUP_NEURAL_MAX_ADJUSTMENT = 0.28
export const SETUP_NEURAL_MAX_HIDDEN = 32
export const SETUP_NEURAL_MAX_OPENING_ADJUSTMENT = 0.10

export interface SetupNeuralWeights {
  hiddenBias: readonly number[]
  inputWeights: readonly number[]
  outputWeights: readonly number[]
  /** Optional second hidden layer for deeper residual tabular networks. */
  hidden2Bias?: readonly number[]
  hidden2Weights?: readonly number[]
  /** Activation function for hidden layers (defaults to tanh for v1-v8 compatibility). */
  activation?: 'tanh' | 'silu'
  /** Optional per-member output clip bound (defaults to SETUP_NEURAL_MAX_ADJUSTMENT). */
  maxAdjustment?: number
  /** A regularized linear path beside the hidden units. */
  linearWeights?: readonly number[]
}

/** Hybrid ensemble combining pairwise histogram GBDTs and 1- or 2-layer MLPs over a feature subset. */
export interface SetupHybridComponent {
  columns: readonly number[]
  means: readonly number[]
  scales: readonly number[]
  mlps: readonly SetupNeuralWeights[]
  gbdts: readonly SetupGbdtModel[]
  /** Weight of the GBDT average relative to the MLP average in [0, 1] (default 0.5 when both exist). */
  gbdtWeight?: number
  blend: number
  maxAdjustment: number
}

export interface SetupHybridBundle {
  width: number
  player: SetupHybridComponent
  assignment?: SetupHybridComponent
}

export interface SetupNeuralOpeningCorrection {
  bias: number
  weights: readonly number[]
}

/** Plain numeric arrays allow atomic JSON persistence and worker transfer. */
export interface SetupNeuralModel extends SetupNeuralWeights {
  version: 1 | 2 | 3 | 4 | 5 | 6 | typeof SETUP_NEURAL_VERSION | typeof SETUP_NEURAL_OPENING_VERSION | typeof SETUP_NEURAL_HYBRID_VERSION
  /** An assignment score is the default for weights stored before player-only fits. */
  scope?: 'assignment' | 'player' | 'decomposed'
  means: readonly number[]
  scales: readonly number[]
  /** Additional fits averaged with the primary fit using the same feature normalization. */
  members?: readonly SetupNeuralWeights[]
  /** Version 9 decomposed hybrid ensemble (universal player component + optional assignment residual). */
  hybrid?: SetupHybridBundle
  /** Bounded residual scores for the full eight's validated mix of opening roles. */
  roleMix?: readonly number[]
  /** The fit used opening sorties decoded from replay tracks. */
  opening?: true
  /** Bounded auxiliary score learned from first-sortie outcomes on earlier battles. */
  openingCorrection?: SetupNeuralOpeningCorrection
  blend: number
  /** Validated ratings for a specialist, or training ratings for a transfer fit, in tenths. */
  caps: readonly number[]
  /** Uses cross-BR history at inference, even when the requested BR has prior replays. */
  transfer?: true
  /** Shared weights with both numeric BR and the available history at that BR. */
  brHistory?: true
  trainedThrough: number
  validatedThrough: number
}

function finiteArray(value: unknown, size: number, minimum: number, maximum: number): value is number[] {
  return Array.isArray(value) && value.length === size
    && value.every((entry: unknown) => typeof entry === 'number' && Number.isFinite(entry) && entry >= minimum && entry <= maximum)
}

function validWeights(value: unknown, width: number): boolean {
  if (!value || typeof value !== 'object') return false
  const weights = value as Partial<SetupNeuralWeights>
  const hidden = weights.hiddenBias?.length ?? 0
  if (hidden <= 0 || hidden > SETUP_NEURAL_MAX_HIDDEN) return false
  const hasSecondLayer = weights.hidden2Bias !== undefined || weights.hidden2Weights !== undefined
  const hidden2 = hasSecondLayer ? (weights.hidden2Bias?.length ?? 0) : hidden
  if (hasSecondLayer && (hidden2 <= 0 || hidden2 > SETUP_NEURAL_MAX_HIDDEN
    || !finiteArray(weights.hidden2Bias, hidden2, -100, 100)
    || !finiteArray(weights.hidden2Weights, hidden * hidden2, -100, 100))) return false
  return finiteArray(weights.hiddenBias, hidden, -100, 100)
    && finiteArray(weights.inputWeights, width * hidden, -100, 100)
    && finiteArray(weights.outputWeights, hidden2, -100, 100)
    && (weights.activation === undefined || weights.activation === 'tanh' || weights.activation === 'silu')
    && (weights.maxAdjustment === undefined || (typeof weights.maxAdjustment === 'number'
      && Number.isFinite(weights.maxAdjustment) && weights.maxAdjustment > 0 && weights.maxAdjustment <= 1))
    && (weights.linearWeights === undefined || finiteArray(weights.linearWeights, width, -100, 100))
}

function validHybridComponent(value: unknown, fullWidth: number): value is SetupHybridComponent {
  if (!value || typeof value !== 'object') return false
  const component = value as Partial<SetupHybridComponent>
  const cols = component.columns
  if (!Array.isArray(cols) || cols.length === 0 || cols.length > fullWidth
    || !cols.every(c => typeof c === 'number' && Number.isInteger(c) && c >= 0 && c < fullWidth)
    || new Set(cols).size !== cols.length) return false
  const d = cols.length
  const mlps = component.mlps
  const gbdts = component.gbdts
  if (!Array.isArray(mlps) || !Array.isArray(gbdts) || (mlps.length === 0 && gbdts.length === 0)
    || mlps.length > 8 || gbdts.length > 8) return false
  return finiteArray(component.means, d, -1e6, 1e6) && finiteArray(component.scales, d, 0.01, 1e6)
    && mlps.every(mlp => validWeights(mlp, d))
    && gbdts.every(gbdt => validSetupGbdtModel(gbdt, fullWidth))
    && (component.gbdtWeight === undefined || (typeof component.gbdtWeight === 'number'
      && Number.isFinite(component.gbdtWeight) && component.gbdtWeight >= 0 && component.gbdtWeight <= 1))
    && typeof component.blend === 'number' && Number.isFinite(component.blend) && component.blend > 0 && component.blend <= 1
    && typeof component.maxAdjustment === 'number' && Number.isFinite(component.maxAdjustment)
    && component.maxAdjustment > 0 && component.maxAdjustment <= 1
}

function validHybridBundle(value: unknown): value is SetupHybridBundle {
  if (!value || typeof value !== 'object') return false
  const bundle = value as Partial<SetupHybridBundle>
  const width = bundle.width
  return typeof width === 'number' && Number.isInteger(width) && width > 0 && width <= 128
    && validHybridComponent(bundle.player, width)
    && (bundle.assignment === undefined || validHybridComponent(bundle.assignment, width))
}

function validOpeningCorrection(value: unknown, width: number): boolean {
  if (!value || typeof value !== 'object') return false
  const { bias, weights } = value as Partial<SetupNeuralOpeningCorrection>
  return typeof bias === 'number' && Number.isFinite(bias) && Math.abs(bias) <= 10
    && finiteArray(weights, width, -10, 10)
}

export function setupNeuralFeatureWidth(model: SetupNeuralModel): number {
  return model.version === SETUP_NEURAL_HYBRID_VERSION && model.hybrid ? model.hybrid.width : model.means.length
}

export function validSetupNeuralModel(value: unknown, featureCount?: number): value is SetupNeuralModel {
  if (!value || typeof value !== 'object') return false
  const model = value as Partial<SetupNeuralModel>
  const { trainedThrough, validatedThrough, blend } = model
  const commonTail = !!model.caps?.length && model.caps.length <= 32 && finiteArray(model.caps, model.caps.length, 1, 255)
    && model.caps.every(cap => Number.isInteger(cap)) && new Set(model.caps).size === model.caps.length
    && typeof blend === 'number' && Number.isFinite(blend) && blend > 0 && blend <= 1
    && typeof trainedThrough === 'number' && Number.isSafeInteger(trainedThrough) && trainedThrough > 0
    && typeof validatedThrough === 'number' && Number.isSafeInteger(validatedThrough) && validatedThrough >= trainedThrough
  if (model.version === SETUP_NEURAL_HYBRID_VERSION) {
    if (!validHybridBundle(model.hybrid)) return false
    const width = model.hybrid.width
    const allowedScope = model.scope === 'decomposed' || model.scope === 'player'
    return allowedScope && (featureCount === undefined || width === featureCount)
      && (model.scope === 'player' ? model.hybrid.assignment === undefined : true)
      && (model.roleMix === undefined || (model.scope === 'decomposed'
        && finiteArray(model.roleMix, SETUP_ROLE_MIX_SIZE, -MAX_ROLE_MIX_ADJUSTMENT, MAX_ROLE_MIX_ADJUSTMENT)))
      && model.opening === undefined && model.openingCorrection === undefined
      && (model.transfer === undefined || model.transfer === true)
      && (model.brHistory === undefined || (model.brHistory === true && model.transfer === true))
      && commonTail
  }
  const width = model.means?.length ?? 0
  const knownVersion = (model.version === 1 && width === V1_FEATURES && !model.members && !model.linearWeights)
    || (model.version === 2 && width === V2_FEATURES) || (model.version === 3 && width === V3_FEATURES)
    || (model.version === 4 && width === V4_FEATURES) || (model.version === 5 && width === SETUP_NEURAL_V5_FEATURE_COUNT)
    || (model.version === 6 && width === SETUP_NEURAL_V6_FEATURE_COUNT)
    || model.version === SETUP_NEURAL_VERSION
    || (model.version === SETUP_NEURAL_OPENING_VERSION
      && (width === SETUP_NEURAL_V7_FEATURE_COUNT || width === SETUP_NEURAL_FEATURES.length) && model.scope === 'assignment')
  const playerWidth = model.version === 4 ? V4_FEATURES : model.version === 5 ? SETUP_NEURAL_V5_FEATURE_COUNT
    : model.version === 6 ? SETUP_NEURAL_V6_FEATURE_COUNT : width
  const knownScope = model.scope === undefined || ((model.version ?? 0) >= 4
    && (model.scope === 'assignment' || (model.scope === 'player' && width === playerWidth)))
  return knownVersion && knownScope && model.hybrid === undefined && width > 0 && width <= 128
    && (featureCount === undefined || width === featureCount)
    && finiteArray(model.means, width, -1e6, 1e6) && finiteArray(model.scales, width, 0.01, 1e6)
    && validWeights(model, width) && (model.members === undefined ||
      (Array.isArray(model.members) && model.members.length > 0 && model.members.length <= 2
        && model.members.every(member => validWeights(member, width))))
    && (model.roleMix === undefined || ((model.version ?? 0) >= 5 && model.scope === 'assignment'
      && finiteArray(model.roleMix, SETUP_ROLE_MIX_SIZE, -MAX_ROLE_MIX_ADJUSTMENT, MAX_ROLE_MIX_ADJUSTMENT)))
    && (model.opening === undefined || ((model.version === SETUP_NEURAL_VERSION || model.version === SETUP_NEURAL_OPENING_VERSION) && model.opening === true
      && (width === SETUP_NEURAL_V7_FEATURE_COUNT || width === SETUP_NEURAL_FEATURES.length) && model.scope === 'assignment'))
    && (model.version === SETUP_NEURAL_OPENING_VERSION ? validOpeningCorrection(model.openingCorrection, width) : model.openingCorrection === undefined)
    && (model.transfer === undefined || (model.transfer === true && (model.version ?? 0) >= 5 && !!model.scope
      && model.opening === undefined && model.openingCorrection === undefined))
    && (model.brHistory === undefined || (model.brHistory === true && model.transfer === true && model.scope === 'player'))
    && commonTail
}

/** Each older published feature vector is an unchanged prefix of the current schema. */
function matchesFeatureWidth(model: SetupNeuralModel, width: number): boolean {
  const modelWidth = setupNeuralFeatureWidth(model)
  return modelWidth === width || (width > modelWidth && (
    (model.version === 1 && modelWidth === V1_FEATURES) || (model.version === 2 && modelWidth === V2_FEATURES)
    || (model.version === 3 && modelWidth === V3_FEATURES) || (model.version === 4 && modelWidth === V4_FEATURES)
    || (model.version === 5 && modelWidth === SETUP_NEURAL_V5_FEATURE_COUNT)
    || (model.version === 6 && modelWidth === SETUP_NEURAL_V6_FEATURE_COUNT)
    || ((model.version === SETUP_NEURAL_VERSION || model.version === SETUP_NEURAL_OPENING_VERSION)
      && (modelWidth === SETUP_NEURAL_V7_FEATURE_COUNT || modelWidth === SETUP_NEURAL_V9_FEATURE_COUNT))
    || (model.version === SETUP_NEURAL_HYBRID_VERSION && modelWidth === SETUP_NEURAL_V9_FEATURE_COUNT)))
}

export function compatibleSetupNeuralModel(value: unknown, width: number): value is SetupNeuralModel {
  return validSetupNeuralModel(value) && matchesFeatureWidth(value, width)
}

export function supportsSetupNeuralCap(model: SetupNeuralModel, cap: number): boolean {
  return validBattleRating(cap) && (model.transfer === true || model.caps.includes(Math.round(cap * 10)))
}

export function usesSetupNeuralBrHistory(model: SetupNeuralModel): boolean {
  return model.transfer !== true || model.brHistory === true
}

export function usesSetupOpening(model: SetupNeuralModel): boolean {
  return (model.version === 6 && model.scope !== 'player') || model.opening === true
}

export function quantizeSetupNeuralFeature(value: number, mean: number, scale: number): number {
  const standardized = Math.max(-SETUP_NEURAL_INPUT_CLIP, Math.min(SETUP_NEURAL_INPUT_CLIP, (value - mean) / scale))
  return Math.round(standardized * SETUP_NEURAL_FEATURE_QUANTIZATION)
}

export function boundSetupNeuralAdjustment(value: number, limit = SETUP_NEURAL_MAX_ADJUSTMENT): number {
  return limit * Math.tanh(value / limit)
}

export function setupNeuralOpeningAdjustment(correction: SetupNeuralOpeningCorrection, normalized: Int8Array, offset = 0): number {
  let sum = 0
  for (let i = 0; i < correction.weights.length; i++) sum += correction.weights[i]! * normalized[offset + i]!
  const value = correction.bias + sum / SETUP_NEURAL_FEATURE_QUANTIZATION
  return SETUP_NEURAL_MAX_OPENING_ADJUSTMENT * Math.tanh(value / SETUP_NEURAL_MAX_OPENING_ADJUSTMENT)
}

const activate = (value: number, activation: 'tanh' | 'silu' | undefined): number =>
  activation === 'silu' ? value / (1 + Math.exp(-value)) : Math.tanh(value)

function adjustment(weights: SetupNeuralWeights, normalized: Int8Array): number {
  const width = normalized.length
  let total = 0
  if (weights.linearWeights) {
    for (let i = 0; i < width; i++) total += weights.linearWeights[i]! * normalized[i]!
    total /= SETUP_NEURAL_FEATURE_QUANTIZATION
  }
  const h1 = weights.hiddenBias.length
  if (weights.hidden2Bias && weights.hidden2Weights) {
    const first = new Float64Array(h1)
    for (let u = 0; u < h1; u++) {
      let value = 0
      const start = u * width
      for (let i = 0; i < width; i++) value += weights.inputWeights[start + i]! * normalized[i]!
      first[u] = activate(weights.hiddenBias[u]! + value / SETUP_NEURAL_FEATURE_QUANTIZATION, weights.activation)
    }
    const h2 = weights.hidden2Bias.length
    for (let v = 0; v < h2; v++) {
      let value = weights.hidden2Bias[v]!
      const start = v * h1
      for (let u = 0; u < h1; u++) value += weights.hidden2Weights[start + u]! * first[u]!
      total += weights.outputWeights[v]! * activate(value, weights.activation)
    }
  } else {
    for (let neuron = 0; neuron < h1; neuron++) {
      let value = 0
      const start = neuron * width
      for (let i = 0; i < width; i++) value += weights.inputWeights[start + i]! * normalized[i]!
      total += weights.outputWeights[neuron]! * activate(weights.hiddenBias[neuron]! + value / SETUP_NEURAL_FEATURE_QUANTIZATION, weights.activation)
    }
  }
  return boundSetupNeuralAdjustment(total, weights.maxAdjustment ?? SETUP_NEURAL_MAX_ADJUSTMENT)
}

function evaluateHybridComponent(component: SetupHybridComponent, features: ArrayLike<number>): number {
  const d = component.columns.length
  let mlpScore = 0
  if (component.mlps.length > 0) {
    const normalized = new Int8Array(d)
    for (let i = 0; i < d; i++) {
      const value = features[component.columns[i]!]!
      if (!Number.isFinite(value)) return 0
      normalized[i] = quantizeSetupNeuralFeature(value, component.means[i]!, component.scales[i]!)
    }
    for (const mlp of component.mlps) mlpScore += adjustment(mlp, normalized)
    mlpScore /= component.mlps.length
  }
  let gbdtScore = 0
  if (component.gbdts.length > 0) {
    for (const gbdt of component.gbdts) gbdtScore += evaluateSetupGbdt(gbdt, features)
    gbdtScore /= component.gbdts.length
  }
  let combined: number
  if (component.mlps.length > 0 && component.gbdts.length > 0) {
    const w = component.gbdtWeight ?? 0.5
    combined = w * gbdtScore + (1 - w) * mlpScore
  } else {
    combined = component.gbdts.length > 0 ? gbdtScore : mlpScore
  }
  const score = component.blend * boundSetupNeuralAdjustment(combined, component.maxAdjustment)
  return Number.isFinite(score) ? score : 0
}

/** Role- and vehicle-invariant player correction (applied once per player across all eligible roles). */
export function setupNeuralPlayerAdjustment(model: SetupNeuralModel, features: ArrayLike<number>, cap?: number): number {
  if (!setupNeuralPlayerSupported(features) || !matchesFeatureWidth(model, features.length)
    || (cap !== undefined && !supportsSetupNeuralCap(model, cap))) return 0
  if (model.version === SETUP_NEURAL_HYBRID_VERSION && model.hybrid) {
    return model.blend * evaluateHybridComponent(model.hybrid.player, features)
  }
  if (model.scope === 'player') return setupNeuralAdjustment(model, features, true, cap)
  return 0
}

/** Role- and vehicle-specific assignment correction (for v9 decomposed, runs on top of the invariant player score). */
export function setupNeuralAssignmentAdjustment(
  model: SetupNeuralModel, features: ArrayLike<number>, supported = true, cap?: number,
): number {
  if (!matchesFeatureWidth(model, features.length) || (cap !== undefined && !supportsSetupNeuralCap(model, cap))) return 0
  if (model.version === SETUP_NEURAL_HYBRID_VERSION && model.hybrid) {
    if (!model.hybrid.assignment || !setupNeuralPlayerSupported(features)) return 0
    return model.blend * evaluateHybridComponent(model.hybrid.assignment, features)
  }
  if (model.scope === 'player') return 0
  return setupNeuralAdjustment(model, features, supported, cap)
}

/** Total seat correction to the established score (player + assignment when decomposed). */
export function setupNeuralAdjustment(model: SetupNeuralModel, features: ArrayLike<number>, supported = true, cap?: number): number {
  if (!matchesFeatureWidth(model, features.length) || (cap !== undefined && !supportsSetupNeuralCap(model, cap))) return 0
  if (model.version === SETUP_NEURAL_HYBRID_VERSION && model.hybrid) {
    if (!setupNeuralPlayerSupported(features)) return 0
    const player = evaluateHybridComponent(model.hybrid.player, features)
    const assign = model.hybrid.assignment ? evaluateHybridComponent(model.hybrid.assignment, features) : 0
    const score = model.blend * (player + assign)
    return Number.isFinite(score) ? score : 0
  }
  const width = model.means.length
  const player = model.scope === 'player'
  if (player ? !setupNeuralPlayerSupported(features) : !supported) return 0
  const normalized = new Int8Array(width)
  const columns = player ? SETUP_NEURAL_PLAYER_INPUTS : undefined
  for (let position = 0; position < (columns?.length ?? width); position++) {
    const i = columns?.[position] ?? position
    if (i >= width) break
    if (!Number.isFinite(features[i])) return 0
    normalized[i] = quantizeSetupNeuralFeature(features[i]!, model.means[i]!, model.scales[i]!)
  }
  let value = adjustment(model, normalized)
  if (model.members) {
    for (const member of model.members) value += adjustment(member, normalized)
    value /= 1 + model.members.length
  }
  const correction = model.openingCorrection ? setupNeuralOpeningAdjustment(model.openingCorrection, normalized) : 0
  const score = model.blend * value + correction
  return Number.isFinite(score) ? score : 0
}
