import { config } from '../config.js'
import { getPlayerIdentityByWtUserId, getSiteReplayNick, savePlayerIdentity } from '../db/index.js'
import { normalizePlayerSearchKey } from '../nick-search.js'
import { platformFromNick } from '../player-stats/comparison.js'

/** A configured link can introduce a WT account before its first stored battle. */
export function getLinkedDiscordPlayer(discordId: string): { wtUserId: string; wtNick: string } | undefined {
  const link = config.discordPlayerLinks.get(discordId)
  if (link === undefined) return undefined

  const { wtUserId } = link
  const existing = getPlayerIdentityByWtUserId(wtUserId)
  if (existing !== null) return { wtUserId, wtNick: existing.canonicalNick }

  const nick = getSiteReplayNick(wtUserId) || link.wtNick
  const identity = savePlayerIdentity({ wtUserId, canonicalNick: nick, platform: platformFromNick(nick) })
  return { wtUserId, wtNick: identity.canonicalNick }
}

/** Operator-confirmed aliases are available to reports through the private lookup route. */
export function getLinkedPlayerByReportAlias(nick: string): ReturnType<typeof getLinkedDiscordPlayer> {
  const query = normalizePlayerSearchKey(nick)
  for (const [discordId, { reportAlias }] of config.discordPlayerLinks) {
    if (reportAlias !== undefined && normalizePlayerSearchKey(reportAlias) === query) return getLinkedDiscordPlayer(discordId)
  }
  return undefined
}
