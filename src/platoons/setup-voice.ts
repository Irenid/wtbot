import { PLATOON_SIZE, planPlatoons, type Candidate, type PlanResult } from './plan.js'
import {
  prepareSquadronSetups, type SetupAssignment, type SetupContext, type SetupCounts, type SetupCounterTrigger,
  type SetupRecommendation, type SetupRole,
} from './setup.js'

/** A larger voice pool can still use the per-team fallback. */
export const MAX_VOICE_SETUP_CANDIDATES = 128

export interface VoiceSetupRequest {
  clan: string
  roomIds: readonly string[]
  vehicleAlternatives?: true
  candidates: readonly (Candidate & { nick: string; wtUserId?: string })[]
}

export interface VoiceCounterSwap {
  userId: string
  fromRole: SetupRole
  toRole: SetupRole
  vehicleId: string
  vehicle: string
  scoreDifference: number
}

export interface VoiceCounterPlan {
  trigger: SetupCounterTrigger
  swaps: VoiceCounterSwap[]
}

export interface VoiceTeamPlan {
  /** Sorted member userIds identifying the complete eight-player team. */
  teamKey: string
  setup: SetupCounts
  reserveUserIds: string[]
  counterPlans: VoiceCounterPlan[]
}

export interface VoiceSetupPlan {
  cap: number | null
  plan: PlanResult
  assignments: [string, SetupAssignment][]
  teamPlans?: VoiceTeamPlan[]
}

export const voiceTeamKey = (ids: readonly string[]): string => JSON.stringify([...ids].sort())

export function voiceTeamPlanFromRecommendation(
  ids: readonly string[], recommendation: SetupRecommendation | undefined, userIdOfKey: (key: number) => string | undefined,
): VoiceTeamPlan | undefined {
  if (!recommendation?.counterPlans?.length) return undefined
  const counterPlans = recommendation.counterPlans.flatMap((plan): VoiceCounterPlan[] => {
    const swaps = plan.swaps.flatMap((swap): VoiceCounterSwap[] => {
      const userId = userIdOfKey(swap.key)
      return userId ? [{ userId, fromRole: swap.fromRole, toRole: swap.toRole, vehicleId: swap.vehicleId,
        vehicle: swap.vehicle, scoreDifference: swap.scoreDifference }] : []
    })
    return swaps.length ? [{ trigger: plan.trigger, swaps }] : []
  })
  if (!counterPlans.length) return undefined
  const reserveUserIds = (recommendation.reserveKeys ?? [])
    .flatMap(key => { const id = userIdOfKey(key); return id ? [id] : [] })
  return { teamKey: voiceTeamKey(ids), setup: recommendation.setup, reserveUserIds, counterPlans }
}

export function completeVoiceTeams(plan: PlanResult): string[][] {
  return [
    ...plan.rooms.map((room) => [...room.lineup, ...room.calls.map(({ userId }) => userId)]),
    ...plan.platoons.map((players) => players.map(({ userId }) => userId)),
  ].filter((group) => group.length === PLATOON_SIZE)
}

/** Prepare each player's options once even when several rooms and idle teams need advice. */
export function buildVoiceSetupPlan(request: VoiceSetupRequest, context: SetupContext): VoiceSetupPlan {
  const { candidates, roomIds } = request
  if (context.cap === null) return { cap: context.cap, plan: planPlatoons(roomIds, candidates), assignments: [] }

  const keys = new Map(candidates.map(({ userId }, key) => [userId, key]))
  const recommend = prepareSquadronSetups(context)
  const assign = (eligible: readonly string[], required: readonly string[], equipment = false) => {
    const allowed = new Set(eligible.map(id => keys.get(id)!))
    const { response, score } = recommend({ keys: allowed, required: new Set(required.map(id => keys.get(id)!)), equipment })
    const primary = response.recommendations[0]
    const assignments = (primary?.assignments ?? []).flatMap((assignment): VoiceSetupPlan['assignments'] => {
      const participant = candidates[assignment.key]
      return participant && allowed.has(assignment.key) ? [[participant.userId, assignment]] : []
    })
    const equipped = assignments.filter(([, assignment]) => assignment.vehicle !== null).length
    const teamPlan = assignments.length === PLATOON_SIZE
      ? voiceTeamPlanFromRecommendation(assignments.map(([id]) => id), primary, key => candidates[key]?.userId) : undefined
    return { assignments, score, equipped, teamPlan }
  }
  const cached = new Map<string, ReturnType<typeof assign>>()
  const fixedTeam = (team: readonly string[]) => {
    const key = voiceTeamKey(team)
    const fit = cached.get(key) ?? assign(team, team)
    cached.set(key, fit)
    return fit
  }
  const chooseTeam = (required: readonly string[], eligible: readonly string[]) => {
    const fit = assign(eligible, required)
    if (fit.score === null || fit.assignments.length !== PLATOON_SIZE) return undefined
    const locked = new Set(required)
    if (fit.assignments.some(([id, assignment]) => !locked.has(id) && assignment.vehicle === null)) return undefined
    const ids = fit.assignments.map(([id]) => id)
    cached.set(voiceTeamKey(ids), fit)
    return ids
  }
  const approveSwap = (team: readonly string[], incoming: string, outgoing: string) => {
    const baseline = fixedTeam(team)
    if (baseline.score === null) return false
    const replacement = team.map(id => id === outgoing ? incoming : id)
    const proposed = fixedTeam(replacement)
    return proposed.score !== null && proposed.score > baseline.score + 1e-9
      && proposed.equipped >= baseline.equipped
      && proposed.assignments.some(([id, assignment]) => id === incoming && assignment.vehicle !== null)
  }

  const plan = planPlatoons(roomIds, candidates, chooseTeam, approveSwap)
  const solved = completeVoiceTeams(plan).map(team =>
    context.equipmentFor || context.vehicleAlternatives ? assign(team, team, true) : fixedTeam(team))
  const assignments = solved.flatMap(fit => fit.assignments)
  const teamPlans = solved.flatMap(fit => fit.teamPlan ? [fit.teamPlan] : [])
  return { cap: context.cap, plan, assignments, ...(teamPlans.length ? { teamPlans } : {}) }
}
