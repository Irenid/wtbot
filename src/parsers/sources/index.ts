import { config } from '../../config.js'
import type { ParserSource } from '../types.js'
import { isCharServiceConfigured } from './wt-char-service.js'
import { wtClanSeason } from './wt-clan-season.js'
import { wtClans } from './wt-clans.js'
import { wtGameVersion } from './wt-game-version.js'
import { wtNews } from './wt-news.js'
import { wtReplays } from './wt-replays.js'
import { wtStatus } from './wt-status.js'
import { wtStore } from './wt-store.js'
import { wtTournaments } from './wt-tournaments.js'

// Active parser sources; new source contract: src/parsers/AGENTS.md.
export function configuredSources(): ParserSource[] {
  const list: ParserSource[] = [wtReplays, wtClans, wtClanSeason]
  if (config.patchMonitorEnabled) list.push(wtGameVersion)
  if (config.newsMonitorEnabled) list.push(wtNews)
  if (config.tssEnabled) list.push(wtTournaments)
  if (config.statusMonitorEnabled) list.push(wtStatus)
  if (config.storeWatchGuids.length > 0 || isCharServiceConfigured()) list.push(wtStore)
  return list
}

export const sources: ParserSource[] = configuredSources()
