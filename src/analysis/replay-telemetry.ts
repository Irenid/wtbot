import { DatabaseSync } from 'node:sqlite'
import { getSiteBattleEventsBlob, resolveSiteSessionId } from '../db/index.js'
import { decodeEventsBlob } from '../wrpl/battle-transform.js'
import { summarizeReplayTelemetry } from '../wrpl/replay-telemetry-report.js'

const [databasePath, session, flag, ...rest] = process.argv.slice(2)
if (!databasePath || !session || (flag !== undefined && flag !== '--events') || rest.length) {
  throw new Error('Usage: npm run replay:telemetry -- <database> <session-id> [--events]')
}
const sessionId = resolveSiteSessionId(session)
if (sessionId === null) throw new Error('Invalid replay session ID')
using database = new DatabaseSync(databasePath, { readOnly: true })
const blob = getSiteBattleEventsBlob(sessionId, database)
if (blob === null) throw new Error('No stored event data for this battle')
const events = decodeEventsBlob(blob)
const report = summarizeReplayTelemetry(events)
const output = flag === '--events'
  ? {
      sessionId, report, telemetry: events.telemetry ?? null, spawns: events.spawns ?? [],
      projectileImpacts: events.projectileImpacts ?? [], captures: events.captures ?? [],
      kills: events.kills, captureProgress: events.captureProgress ?? [], ammunition: events.ammunition ?? [],
      moduleEvents: events.moduleEvents ?? [], repairEvents: events.repairEvents ?? [],
    }
  : { sessionId, report }
console.log(JSON.stringify(output, null, 2))
