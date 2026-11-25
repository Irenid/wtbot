import type { ParserSource } from '../types.js'
import { wtClanSeason } from './wt-clan-season.js'
import { wtClans } from './wt-clans.js'
import { wtReplays } from './wt-replays.js'

// Все активные источники: добавил файл с парсером — впиши его сюда.
// New parser source contract: src/parsers/AGENTS.md.
export const sources: ParserSource[] = [wtReplays, wtClans, wtClanSeason]
