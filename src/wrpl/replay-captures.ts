import type { BitReader } from './bit-reader.js'
import { deserializeIdFields255 } from './packet-stream.js'

type ZoneTeam = 0 | 1 | 2

export interface ReplayCapture {
  /** Milliseconds since replay start. */
  time: number
  /** The replicated capture-zone object's id. */
  zoneId: number
  /** The map icon index, with 0 for A. */
  iconIndex?: number
  previousTeam: ZoneTeam
  /** Owner after the update, with 0 for neutral. */
  team: ZoneTeam
}

export interface ReplayCaptureProgress {
  /** Milliseconds since replay start. */
  time: number
  zoneId: number
  iconIndex?: number
  /** Signed capture meter percentage, from -100 (team 1) to +100 (team 2). */
  progress: number | null
  /** Side reported by the capture meter, with 0 when unset. */
  capturingTeam: ZoneTeam | null
  /** A full state observation at this time, which may follow missing deltas. */
  snapshot?: true
}

interface ZoneState {
  time: number
  team: ZoneTeam | undefined
  iconIndex: number | undefined
  progress: number | null
  capturingTeam: ZoneTeam | null
}

const OWNER_FIELD = 2
const FLAGS_FIELD = 3
const PROGRESS_FIELD = 67
const CAPTURING_TEAM_FIELD = 68
const ICON_INDEX_FIELD = 69
const MAX_CAPTURE_CHANGES = 4_096
const MAX_CAPTURE_PROGRESS_SAMPLES = 16_384

function readZoneTeam(reader: BitReader): ZoneTeam | undefined {
  const value = reader.readByte()
  return value === 0 || value === 1 || value === 2 ? value : undefined
}

export class ReplayCaptureParser {
  readonly captures: ReplayCapture[] = []
  readonly captureProgress: ReplayCaptureProgress[] = []
  private readonly zones = new Map<number, ZoneState>()

  /** Reads the reflection fields of a kind-5 (CaptureZone) object. */
  observe(zoneId: number, reader: BitReader, time: number, fullSnapshot = false): void {
    if (this.captures.length >= MAX_CAPTURE_CHANGES && this.captureProgress.length >= MAX_CAPTURE_PROGRESS_SAMPLES) return
    const previous = this.zones.get(zoneId)
    if (previous && time < previous.time) return
    let team: ZoneTeam | undefined
    let iconIndex: number | undefined
    let progress: number | undefined
    let capturingTeam: ZoneTeam | undefined
    let hasFlags = false
    deserializeIdFields255(reader, (field, width) => {
      if (field === OWNER_FIELD && width === 8) {
        team = readZoneTeam(reader)
      } else if (field === FLAGS_FIELD && width === 16) {
        hasFlags = true
      } else if (field === PROGRESS_FIELD && width === 8) {
        const value = reader.readBytes(1).readInt8()
        if (value >= -100 && value <= 100) progress = value
      } else if (field === CAPTURING_TEAM_FIELD && width === 8) {
        capturingTeam = readZoneTeam(reader)
      } else if (field === ICON_INDEX_FIELD && width === 8) {
        iconIndex = reader.readByte()
      }
    })
    if (team === undefined && iconIndex === undefined && progress === undefined && capturingTeam === undefined) return

    // A complete object also goes to joining players in the ordinary update
    // stream. It and the periodic snapshot establish a baseline.
    const isSnapshot = fullSnapshot || (hasFlags && iconIndex !== undefined)
    const next = {
      time,
      team: team ?? previous?.team,
      iconIndex: iconIndex ?? previous?.iconIndex,
      progress: progress ?? previous?.progress ?? null,
      capturingTeam: capturingTeam ?? previous?.capturingTeam ?? null,
    }
    this.zones.set(zoneId, next)
    const zone = {
      time,
      zoneId,
      ...(next.iconIndex === undefined ? {} : { iconIndex: next.iconIndex }),
    }
    if (this.captureProgress.length < MAX_CAPTURE_PROGRESS_SAMPLES &&
      (progress !== undefined || capturingTeam !== undefined) &&
      (next.progress !== previous?.progress || next.capturingTeam !== previous?.capturingTeam)) {
      this.captureProgress.push({
        ...zone,
        progress: next.progress,
        capturingTeam: next.capturingTeam,
        ...(isSnapshot ? { snapshot: true as const } : {}),
      })
    }
    if (this.captures.length >= MAX_CAPTURE_CHANGES ||
      isSnapshot || team === undefined || previous?.team === undefined || team === previous.team) return
    this.captures.push({
      ...zone,
      previousTeam: previous.team,
      team,
    })
  }
}
