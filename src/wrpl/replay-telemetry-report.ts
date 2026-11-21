import type { ReplayEvents } from './replay-events.js'
import type { ReplayPlayerScore } from './replay-scoreboard.js'

/** A compact report based on observed telemetry. Legacy blobs have no such report. */
export function summarizeReplayTelemetry(events: ReplayEvents) {
  const telemetry = events.telemetry
  if (!telemetry) return null
  const { tactics } = telemetry
  const teams = [1, 2].map(team => {
    const samples = telemetry.teamScore.filter(sample => sample.team === team)
    const initialTickets = samples.find(sample => (sample.tickets ?? 0) > 0)?.tickets
    const latest = samples.at(-1)
    const exhaustedAt = initialTickets === undefined ? undefined : samples.find((sample, index) =>
      sample.tickets === 0 && (samples[index - 1]?.tickets ?? 0) > 0,
    )?.time
    return {
      team, samples: samples.length, initialTickets: initialTickets ?? null,
      latestTickets: latest?.tickets ?? null, latestScore: latest?.score ?? null,
      exhaustedAt: exhaustedAt ?? null,
    }
  })
  const scores = new Map<string, ReplayPlayerScore>()
  for (const observation of telemetry.playerScore) {
    if (observation.userId) scores.set(observation.userId, observation)
  }
  const captureAwards = telemetry.awards.filter(award => award.code === 'hidden_base_capturer')
  const scoutDrones = tactics.unitLifecycle.filter(event => event.kind === 'created'
    && event.unit.owner === 'support' && event.unit.model?.startsWith('ucav_recon_'))
  const detectionCounts = new Map<number, number>()
  for (const detection of tactics.detections) {
    const id = detection.observer.entityId
    if (id !== undefined) detectionCounts.set(id, (detectionCounts.get(id) ?? 0) + 1)
  }
  return {
    formatVersion: telemetry.match?.formatVersion ?? null,
    gameBuild: telemetry.match?.recordedGameVersion ?? null,
    settingsState: telemetry.match?.settingsState ?? null,
    coverage: telemetry.coverage,
    teams,
    latestPlayerScores: [...scores.values()],
    captureAwards,
    firstOpposingDetection: tactics.detections.find(event =>
      event.observer.team !== undefined && event.target.team !== undefined && event.observer.team !== event.target.team,
    ) ?? null,
    scoutDrones: scoutDrones.map(event => ({
      ...event, detections: detectionCounts.get(event.unit.entityId ?? -1) ?? 0,
    })),
    observed: {
      spawns: events.spawns?.length ?? 0,
      loadouts: events.spawns?.filter(spawn => spawn.loadout).length ?? 0,
      customPylonLoadouts: events.spawns?.filter(spawn => spawn.loadout?.pylons).length ?? 0,
      detections: tactics.detections.length,
      targetMarks: tactics.targetMarks.length,
      confirmedProjectileImpacts: events.projectileImpacts?.length ?? 0,
      projectileDamageReports: events.projectileImpacts?.filter(impact => impact.damage).length ?? 0,
      unlinkedHitReports: telemetry.unlinkedHitReports.length,
      shotSignals: telemetry.shotSignals.length,
      trackedStores: telemetry.trackedStores.length,
      groundWeaponChanges: telemetry.groundWeapons.length,
      groundPoses: telemetry.groundPoses.length,
      aircraftStates: telemetry.aircraft.length,
      camera: tactics.camera.length,
      weather: tactics.weather.length,
    },
  }
}
