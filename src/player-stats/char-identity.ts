import {
  getPlayerIdentityByWtUserId,
  savePlayerIdentity,
} from '../db/index.js'
import { isCharServiceReady, readCharService } from '../parsers/sources/wt-char-service.js'
import { platformFromNick } from './comparison.js'

const ACCOUNT_ID_RE = /^[1-9]\d{0,19}$/
const BATCH_LIMIT = 100

export type ExternalPlatformType = 'p' | 'x' | 's'

export interface CharUserTerseInfo {
  wtUserId: string
  nick: string
  pilotIcon: string | null
  pilotId: string | null
  title: string | null
  clanTag: string | null
  clanName: string | null
  background: string | null
  frame: string | null
  shcType: string | null
}

export interface CharExternalIds {
  psn: string | null
  xbox: string | null
  steam: string | null
}

export interface BatchIdentitySyncResult {
  resolvedByNick: Map<string, string>
  terseByUid: Map<string, CharUserTerseInfo>
  externalIdsByUid: Map<string, CharExternalIds>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function stringId(value: unknown): string | null {
  if (typeof value === 'string' && ACCOUNT_ID_RE.test(value.trim())) return value.trim()
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  return null
}

export function parseResolveNicksResponse(data: unknown): Map<string, string> {
  const out = new Map<string, string>()
  if (!isRecord(data) || data['status'] !== 'OK' || !isRecord(data['result'])) return out
  for (const [nick, rawUid] of Object.entries(data['result'])) {
    const uid = stringId(rawUid)
    if (nick.trim() !== '' && uid !== null) out.set(nick, uid)
  }
  return out
}

export function parseResolveUidsResponse(data: unknown): Map<string, string> {
  const out = new Map<string, string>()
  if (!isRecord(data) || data['status'] !== 'OK' || !isRecord(data['result'])) return out
  for (const [rawUid, rawNick] of Object.entries(data['result'])) {
    const uid = stringId(rawUid)
    const nick = cleanString(rawNick)
    if (uid !== null && nick !== null) out.set(uid, nick)
  }
  return out
}

/**
 * Resolves up to 100 exact nicknames per request via Gaijin Nick Server
 * (`resolve_nicks`). Preserves caller-facing exact matches.
 */
export async function resolveNicksBatch(nicks: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(nicks.map((n) => n.trim()).filter((n) => n !== '' && n.length <= 64 && !/[\x00-\x1f\x7f,]/.test(n)))]
  const resolved = new Map<string, string>()
  for (let offset = 0; offset < unique.length; offset += BATCH_LIMIT) {
    const chunk = unique.slice(offset, offset + BATCH_LIMIT)
    const response = await readCharService('resolve_nicks', chunk.join(','))
    for (const [nick, uid] of parseResolveNicksResponse(response.data)) {
      resolved.set(nick, uid)
    }
  }
  return resolved
}

/** Resolves up to 100 numeric WT user IDs per request via Nick Server (`resolve_uids`). */
export async function resolveUidsBatch(uids: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(uids.map((u) => u.trim()).filter((u) => ACCOUNT_ID_RE.test(u)))]
  const resolved = new Map<string, string>()
  for (let offset = 0; offset < unique.length; offset += BATCH_LIMIT) {
    const chunk = unique.slice(offset, offset + BATCH_LIMIT)
    const response = await readCharService('resolve_uids', chunk.join(','))
    for (const [uid, nick] of parseResolveUidsResponse(response.data)) {
      resolved.set(uid, nick)
    }
  }
  return resolved
}

/**
 * Decodes FAT BLK output from `cln_get_users_terse_info`.
 * Note: CHAR can emit repeated UID blocks decoded as `[stub, full]`; fields
 * across array elements are merged in order so populated card data wins.
 */
export function parseUsersTerseInfoResponse(data: unknown): Map<string, CharUserTerseInfo> {
  const out = new Map<string, CharUserTerseInfo>()
  if (!isRecord(data)) return out
  for (const [key, rawValue] of Object.entries(data)) {
    const uid = stringId(key)
    if (uid === null) continue
    const blocks = Array.isArray(rawValue) ? rawValue : [rawValue]
    const merged: Record<string, unknown> = {}
    for (const block of blocks) {
      if (!isRecord(block)) continue
      for (const [field, value] of Object.entries(block)) {
        if (value !== undefined && value !== null && value !== '') {
          merged[field] = value
        }
      }
    }
    const nick = cleanString(merged['nick'])
    if (nick === null) continue
    const rawPilotId = merged['pilotId']
    const pilotId = typeof rawPilotId === 'number' && Number.isSafeInteger(rawPilotId)
      ? String(rawPilotId)
      : cleanString(rawPilotId)
    out.set(uid, {
      wtUserId: uid,
      nick,
      pilotIcon: cleanString(merged['pilotIcon']),
      pilotId,
      title: cleanString(merged['title']),
      clanTag: cleanString(merged['clanTag']),
      clanName: cleanString(merged['clanName']),
      background: cleanString(merged['background']),
      frame: cleanString(merged['frame']),
      shcType: cleanString(merged['shcType']),
    })
  }
  return out
}

export async function fetchUsersTerseInfoBatch(uids: readonly string[]): Promise<Map<string, CharUserTerseInfo>> {
  const unique = [...new Set(uids.map((u) => u.trim()).filter((u) => ACCOUNT_ID_RE.test(u)))]
  const out = new Map<string, CharUserTerseInfo>()
  for (let offset = 0; offset < unique.length; offset += BATCH_LIMIT) {
    const chunk = unique.slice(offset, offset + BATCH_LIMIT)
    const response = await readCharService('cln_get_users_terse_info', chunk.join(';'))
    for (const [uid, info] of parseUsersTerseInfoResponse(response.data)) {
      out.set(uid, info)
    }
  }
  return out
}

export function parseExternalIdsResponse(data: unknown): CharExternalIds {
  const result: CharExternalIds = { psn: null, xbox: null, steam: null }
  if (!isRecord(data)) return result
  const direct = (keys: readonly string[]): string | null => {
    for (const key of keys) {
      const value = data[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
      if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
    }
    return null
  }
  result.psn = direct(['p', 'psn', 'psnId', 'psn_id'])
  result.xbox = direct(['x', 'xbox', 'xboxId', 'xbox_id', 'xuid'])
  result.steam = direct(['s', 'steam', 'steamId', 'steam_id'])
  return result
}

export async function fetchExternalIds(wtUserId: string): Promise<CharExternalIds> {
  const response = await readCharService('ano_get_external_ids', wtUserId)
  return parseExternalIdsResponse(response.data)
}

export function parseExternalIdLookupResponse(data: unknown): Map<string, string> {
  const out = new Map<string, string>()
  if (!isRecord(data)) return out
  const visit = (node: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(node)) {
      const uid = stringId(value)
      if (uid !== null && key.trim() !== '' && key !== 'success' && key !== 'status') {
        out.set(key.trim(), uid)
        continue
      }
      if (isRecord(value)) {
        const nestedUid = stringId(value['uid'] ?? value['userId'] ?? value['id'])
        const nestedExt = cleanString(value['externalId'] ?? value['extId'] ?? value['id'])
        if (nestedUid !== null && nestedExt !== null && nestedExt !== nestedUid) {
          out.set(nestedExt, nestedUid)
        } else {
          visit(value)
        }
      }
    }
  }
  visit(data)
  return out
}

export async function findUsersByExternalIds(
  type: ExternalPlatformType,
  externalIds: readonly string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(externalIds.map((id) => id.trim()).filter((id) => id !== '' && id.length <= 64 && !/[;,]/.test(id)))]
  const out = new Map<string, string>()
  for (let offset = 0; offset < unique.length; offset += BATCH_LIMIT) {
    const chunk = unique.slice(offset, offset + BATCH_LIMIT)
    const response = await readCharService('cln_find_users_by_external_id_list', `${type}/${chunk.join(';')}`)
    for (const [extId, uid] of parseExternalIdLookupResponse(response.data)) {
      out.set(extId, uid)
    }
  }
  return out
}

function persistCharIdentity(
  wtUserId: string,
  nick: string,
  source: string,
  matchMethod: 'user_id' | 'exact_nick',
  nowSec: number,
  extraAliases: Array<{ source: string; externalId: string; nick: string }> = [],
): void {
  const existing = getPlayerIdentityByWtUserId(wtUserId)
  savePlayerIdentity({
    ...(existing === null ? {} : { identityId: existing.id }),
    wtUserId,
    canonicalNick: nick,
    platform: existing?.platform ?? platformFromNick(nick),
    aliases: [
      {
        source,
        externalId: wtUserId,
        nick,
        seenAt: nowSec,
        matchMethod,
        matchConfidence: 'high',
      },
      ...extraAliases.map((alias) => ({
        source: alias.source,
        externalId: alias.externalId,
        nick: alias.nick,
        seenAt: nowSec,
        matchMethod: 'user_id' as const,
        matchConfidence: 'high' as const,
      })),
    ],
  })
}

/**
 * Batch-resolves nicks and refreshes current player cards/aliases via Nick
 * Server (`resolve_nicks`) and CHAR (`cln_get_users_terse_info`), optionally
 * linking PSN/Xbox/Steam external IDs. Persists verified aliases in SQLite.
 */
export async function batchSyncPlayerIdentities(options: {
  nicks?: readonly string[]
  wtUserIds?: readonly string[]
  fetchExternal?: boolean
  nowSec?: number
}): Promise<BatchIdentitySyncResult> {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1_000)
  const resolvedByNick = new Map<string, string>()
  const uidSet = new Set<string>(
    (options.wtUserIds ?? []).map((u) => u.trim()).filter((u) => ACCOUNT_ID_RE.test(u)),
  )

  if (options.nicks && options.nicks.length > 0) {
    const byNick = await resolveNicksBatch(options.nicks)
    for (const [nick, uid] of byNick) {
      resolvedByNick.set(nick, uid)
      uidSet.add(uid)
      persistCharIdentity(uid, nick, 'nick-server', 'exact_nick', nowSec)
    }
  }

  const allUids = [...uidSet]
  const terseByUid = allUids.length > 0 ? await fetchUsersTerseInfoBatch(allUids) : new Map<string, CharUserTerseInfo>()
  const externalIdsByUid = new Map<string, CharExternalIds>()

  for (const [uid, info] of terseByUid) {
    const extraAliases: Array<{ source: string; externalId: string; nick: string }> = []
    if (options.fetchExternal) {
      try {
        const ext = await fetchExternalIds(uid)
        externalIdsByUid.set(uid, ext)
        if (ext.psn) extraAliases.push({ source: 'external-psn', externalId: ext.psn, nick: info.nick })
        if (ext.xbox) extraAliases.push({ source: 'external-xbox', externalId: ext.xbox, nick: info.nick })
        if (ext.steam) extraAliases.push({ source: 'external-steam', externalId: ext.steam, nick: info.nick })
      } catch {
        // External IDs are optional enrichment; ignore per-player misses.
      }
    }
    persistCharIdentity(uid, info.nick, 'char-terse', 'user_id', nowSec, extraAliases)
  }

  return { resolvedByNick, terseByUid, externalIdsByUid }
}

/**
 * Bounded, best-effort recovery of unread / renamed / console scoreboard rows
 * in `/scout` using Nick Server `resolve_nicks` and console external ID lookup
 * (`p`/`x`). Returns matching `{ index, userId, nick }` entries; never throws.
 */
export async function recoverUnreadScoutNicksViaChar(
  unread: readonly string[],
  timeoutMs = 2_000,
): Promise<Array<{ index: number; userId: string; nick: string }>> {
  if (unread.length === 0 || !isCharServiceReady()) return []
  const candidatesByIndex = new Map<number, string[]>()
  const allNicks = new Set<string>()
  const psnNames: Array<{ index: number; ext: string }> = []
  const xboxNames: Array<{ index: number; ext: string }> = []

  for (const [index, raw] of unread.entries()) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const parts = trimmed.split(/\s+/)
    const forms = [trimmed]
    if (parts.length > 1) {
      const last = parts[parts.length - 1]!
      if (last.length >= 2) forms.push(last)
    }
    candidatesByIndex.set(index, forms)
    for (const form of forms) {
      if (form.length <= 64 && !/[\x00-\x1f\x7f,]/.test(form)) allNicks.add(form)
      if (form.toLowerCase().endsWith('@psn') && form.length > 4) {
        psnNames.push({ index, ext: form.slice(0, -4) })
      } else if (form.toLowerCase().endsWith('@live') && form.length > 5) {
        xboxNames.push({ index, ext: form.slice(0, -5) })
      }
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const work = (async () => {
      const recovered = new Map<number, { index: number; userId: string; nick: string }>()
      const nowSec = Math.floor(Date.now() / 1_000)
      if (allNicks.size > 0) {
        const resolved = await resolveNicksBatch([...allNicks])
        for (const [index, forms] of candidatesByIndex) {
          for (const form of forms) {
            const uid = resolved.get(form)
            if (uid) {
              recovered.set(index, { index, userId: uid, nick: form })
              persistCharIdentity(uid, form, 'nick-server', 'exact_nick', nowSec)
              break
            }
          }
        }
      }
      const missingPsn = psnNames.filter((item) => !recovered.has(item.index))
      if (missingPsn.length > 0) {
        const found = await findUsersByExternalIds('p', missingPsn.map((item) => item.ext))
        for (const item of missingPsn) {
          const uid = found.get(item.ext)
          if (uid && !recovered.has(item.index)) {
            const nick = `${item.ext}@psn`
            recovered.set(item.index, { index: item.index, userId: uid, nick })
            persistCharIdentity(uid, nick, 'external-psn', 'user_id', nowSec)
          }
        }
      }
      const missingXbox = xboxNames.filter((item) => !recovered.has(item.index))
      if (missingXbox.length > 0) {
        const found = await findUsersByExternalIds('x', missingXbox.map((item) => item.ext))
        for (const item of missingXbox) {
          const uid = found.get(item.ext)
          if (uid && !recovered.has(item.index)) {
            const nick = `${item.ext}@live`
            recovered.set(item.index, { index: item.index, userId: uid, nick })
            persistCharIdentity(uid, nick, 'external-xbox', 'user_id', nowSec)
          }
        }
      }
      return [...recovered.values()]
    })()
    const raced = await Promise.race([
      work,
      new Promise<Array<{ index: number; userId: string; nick: string }>>((resolve) => {
        timer = setTimeout(resolve, timeoutMs, [])
      }),
    ])
    return raced
  } catch {
    return []
  } finally {
    if (timer) clearTimeout(timer)
  }
}
