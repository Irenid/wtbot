import { readResponseBuffer } from '../../http-response.js'
import type { CharReadResponse } from './wt-char-read.js'
import { deferRequestSlot, retryAfterMs, waitForRequestSlot } from './wt-request.js'

const TSS_URL = 'https://tss.warthunder.com/functions.php'
const STEAM_ONLINE_URL = 'https://api.steampowered.com/ISteamUserStats/GetNumberOfCurrentPlayers/v1/?appid=236390'
const STEAM_NEWS_URL = 'https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid=236390'
const STEAM_ACHIEVEMENTS_URL = 'https://api.steampowered.com/ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2/?gameid=236390'
const STEAM_APP_DETAILS_URL = 'https://store.steampowered.com/api/appdetails?appids=236390&filters=basic,dlc,release_date'
const YUP_VERSION_URL = 'https://yupmaster.gaijinent.com/yuitem/get_version.php?proj=warthunder'
const DLDATA_INFO_URL = 'https://public-configs.warthunder.com/production/dldata.info'
const WALLET_LIMITS_URL = 'https://trade.gaijin.net/config/wallet_limits.json'
const PATCHNOTES_BASE_URL = 'https://newsfeed.gap.gaijin.net/api/patchnotes/warthunder'
const STORE_ITEM_INFO_URL = 'https://api.gaijinent.com/item_info.php'
const LIVE_API_BASE_URL = 'https://live.warthunder.com/api'
const FORUM_BASE_URL = 'https://forum.warthunder.com'
const REPLAY_CLAIM_CATEGORIES_URL = 'https://warthunder.com/en/api/replay/claim_categories'
const TSS_RESPONSE_LIMIT = 4 * 1024 * 1024
const ID = /^[1-9]\d{0,19}$/
const BRACKET_TYPE = /^[A-Za-z0-9_-]{1,32}$/
const GAME_VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,4}$/
const LANG_CODE = /^[a-z]{2}(?:-[a-zA-Z]{2})?$/
const UUID_PATTERN = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/
const RATING_TYPES = new Set(['tank', 'aircraft', 'ship', 'mixed'])
const VERSION_TAGS = new Set(['production', 'dev'])
const PATCHNOTE_PLATFORMS = new Set(['pc', 'ps4', 'ps5', 'xboxOne', 'xboxScarlett'])
const LIVE_CONTENT_TYPES = new Set([
  'all', 'image', 'video', 'quote', 'camouflage', 'sight', 'mission', 'location', 'model', 'sound', 'controls',
])
const LIVE_SORT_ORDERS = new Set(['created', 'rating', 'comments', 'downloads'])

type JsonRecord = Record<string, unknown>

function record(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : undefined
}

type TournamentTarget = 'none' | 'id' | 'group' | 'team' | 'match' | 'rating'

interface TournamentRead {
  target: TournamentTarget
  idParam?: 'id' | 'tournamentId' | 'tournamentID'
  matchTypeParam?: 'typeBracket' | 'typeMatch'
  method?: 'GET'
  validate: (body: unknown, id: string | undefined) => boolean
}

const TOURNAMENT_READS = {
  GetActiveTournaments: {
    target: 'none',
    validate: body => {
      const obj = record(body)
      return obj?.['status'] === 'OK' && Array.isArray(obj['data'])
    },
  },
  DetailTournament: {
    target: 'id',
    idParam: 'id',
    method: 'GET',
    validate: (body, id) => {
      const obj = record(body)
      return String(obj?.['tournamentID']) === id && typeof obj?.['typeTournament'] === 'string'
    },
  },
  get_about_info: {
    target: 'id',
    idParam: 'tournamentId',
    validate: body => {
      const obj = record(body)
      return obj?.['status'] === 'OK' && record(record(obj['data'])?.['tournaments']) !== undefined
    },
  },
  GetListAllTeam: {
    target: 'id',
    idParam: 'tournamentID',
    validate: body => {
      const obj = record(body)
      return obj?.['status'] === 'OK' && Object.hasOwn(obj, 'listTeamsReady')
    },
  },
  searchAllTeam: {
    target: 'id',
    idParam: 'tournamentID',
    validate: body => {
      const obj = record(body)
      return obj !== undefined && Array.isArray(obj['listTeams'])
    },
  },
  infoTeam: {
    target: 'team',
    idParam: 'tournamentID',
    validate: body => {
      const obj = record(body)
      return obj !== undefined && Array.isArray(obj['users_team'])
    },
  },
  get_shedule_matches: {
    target: 'id',
    idParam: 'tournamentId',
    validate: body => Array.isArray(record(record(body)?.['data'])?.['all_matches']),
  },
  GetArraySwissData: {
    target: 'group',
    idParam: 'tournamentID',
    validate: body => {
      const obj = record(body)
      return obj?.['status'] === 'OK' && record(obj['data'])?.['GroupMatch'] !== undefined
    },
  },
  GetArrayGroupData: {
    target: 'group',
    idParam: 'tournamentID',
    validate: body => {
      const obj = record(body)
      return obj?.['status'] === 'OK' && record(obj['data'])?.['GroupMatch'] !== undefined
    },
  },
  GetArrayGroupDataShort: {
    target: 'group',
    idParam: 'tournamentID',
    validate: body => {
      const obj = record(body)
      return obj?.['status'] === 'OK' && record(obj['data'])?.['GroupMatch'] !== undefined
    },
  },
  GetArrayBracketData: {
    target: 'id',
    idParam: 'tournamentID',
    validate: body => {
      const obj = record(body)
      return obj?.['status'] === 'OK' && record(obj['data']) !== undefined
    },
  },
  GetArrayBracketDataShort: {
    target: 'id',
    idParam: 'tournamentID',
    validate: body => {
      const obj = record(body)
      return obj?.['status'] === 'OK' && record(obj['data']) !== undefined
    },
  },
  get_bracket_youtube: {
    target: 'id',
    idParam: 'tournamentId',
    validate: body => {
      const obj = record(body)
      return obj !== undefined && Object.hasOwn(obj, 'bracket')
    },
  },
  getListAllBattles: {
    target: 'match',
    idParam: 'tournamentID',
    matchTypeParam: 'typeBracket',
    method: 'GET',
    validate: body => Array.isArray(body),
  },
  getInfoMatch: {
    target: 'match',
    idParam: 'tournamentID',
    matchTypeParam: 'typeMatch',
    method: 'GET',
    validate: body => {
      const obj = record(body)
      return obj?.['status'] === 'OK' && record(obj['data']) !== undefined
    },
  },
  tournamentInfoAll: {
    target: 'match',
    idParam: 'tournamentID',
    matchTypeParam: 'typeMatch',
    validate: body => {
      const obj = record(body)
      return obj?.['status'] === 'OK' && record(obj['data']) !== undefined
    },
  },
  GetStatsTournamentShort: {
    target: 'id',
    idParam: 'tournamentID',
    validate: body => {
      const obj = record(body)
      return obj?.['status'] === 'OK' && Object.hasOwn(obj, 'readyTopTeamsTournament')
    },
  },
  rating_user: {
    target: 'rating',
    validate: body => {
      const obj = record(body)
      return obj?.['status'] === 'OK' && record(record(obj['data'])?.['rating']) !== undefined
    },
  },
} as const satisfies Record<string, TournamentRead>

const STEAM_ONLINE = 'GetNumberOfCurrentPlayers'
const STEAM_NEWS = 'GetNewsForApp'
const STEAM_ACHIEVEMENTS = 'GetGlobalAchievementPercentagesForApp'
const STEAM_APP_DETAILS = 'steam_app_details'
const GAME_VERSION_ACTION = 'get_game_version'
const DLDATA_INFO = 'dldata_info'
const WALLET_LIMITS = 'wallet_limits'
const PATCHNOTES_LIST = 'get_patchnotes'
const PATCHNOTE_DETAIL = 'get_patchnote'
const STORE_ITEM_INFO = 'store_item_info'
const LIVE_FEED_REGULAR = 'live_feed_regular'
const LIVE_FEED_FEATURED = 'live_feed_featured'
const LIVE_FEED_USER = 'live_feed_user'
const LIVE_COMMENTS = 'live_comments'
const FORUM_CATEGORIES = 'forum_categories'
const FORUM_NEWS = 'forum_news'
const FORUM_TOPIC = 'forum_topic'
const REPLAY_CLAIM_CATEGORIES = 'replay_claim_categories'

const EXTRA_PUBLIC_ACTIONS = {
  [STEAM_ONLINE]: null,
  [STEAM_NEWS]: '[count 1..20]',
  [STEAM_ACHIEVEMENTS]: null,
  [STEAM_APP_DETAILS]: null,
  [GAME_VERSION_ACTION]: '[production|dev]',
  [DLDATA_INFO]: null,
  [WALLET_LIMITS]: null,
  [PATCHNOTES_LIST]: '[lang[/platform]]',
  [PATCHNOTE_DETAIL]: 'patchnote ID[/lang[/platform]]',
  [STORE_ITEM_INFO]: 'store GUID[,GUID,...]',
  [LIVE_FEED_REGULAR]: '[content[/sort[/page[/limit[/search]]]]]',
  [LIVE_FEED_FEATURED]: '[content[/page[/limit]]]',
  [LIVE_FEED_USER]: 'user ID[/content[/sort[/page]]]',
  [LIVE_COMMENTS]: 'post ID/langGroup',
  [FORUM_CATEGORIES]: null,
  [FORUM_NEWS]: '[page]',
  [FORUM_TOPIC]: 'topic ID',
  [REPLAY_CLAIM_CATEGORIES]: null,
} as const

type ExtraPublicAction = keyof typeof EXTRA_PUBLIC_ACTIONS
type PublicWtReadAction = keyof typeof TOURNAMENT_READS | ExtraPublicAction

export function isPublicWtReadAction(action: string): action is PublicWtReadAction {
  return Object.hasOwn(EXTRA_PUBLIC_ACTIONS, action) || Object.hasOwn(TOURNAMENT_READS, action)
}

function targetLabel(target: TournamentTarget): string | null {
  switch (target) {
    case 'none': return null
    case 'id': return 'tournament ID'
    case 'group': return 'tournament ID[/group ID]'
    case 'team': return 'tournament ID/team ID'
    case 'match': return 'tournament ID/match ID/bracket type'
    case 'rating': return '[tank|aircraft|ship|mixed[/page]]'
  }
}

export function publicWtReadActions(): Record<string, string | null> {
  return {
    ...Object.fromEntries(Object.entries(TOURNAMENT_READS).map(([action, read]: [string, TournamentRead]) => [
      action, targetLabel(read.target),
    ])),
    ...EXTRA_PUBLIC_ACTIONS,
  }
}

async function fetchPublicBuffer(
  action: PublicWtReadAction,
  url: string,
  init: RequestInit,
  limit: number,
  queued: boolean,
): Promise<{ status: number; bytes: Buffer }> {
  const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(20_000) })
  if (!response.ok) {
    if (response.status === 429 && queued) deferRequestSlot(retryAfterMs(response))
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`${action} failed (HTTP ${response.status})`)
  }
  return { status: response.status, bytes: await readResponseBuffer(response, limit, `${action} response`) }
}

async function publicJson(
  action: PublicWtReadAction,
  url: string,
  init: RequestInit,
  limit: number,
  validate: (body: unknown) => boolean,
  queued = true,
): Promise<CharReadResponse> {
  const { status, bytes } = await fetchPublicBuffer(action, url, init, limit, queued)
  // TSS serves its JSON with a text/html content type.
  let data: unknown
  try {
    data = JSON.parse(bytes.toString('utf8')) as unknown
  } catch {
    throw new Error(`${action} returned invalid JSON`)
  }
  if (!validate(data)) throw new Error(`${action} returned an unexpected response`)
  return { status, bytes: bytes.length, format: 'JSON', data }
}

function parseDldataInfo(text: string): Record<string, string> {
  const result: Record<string, string> = {}
  const pattern = /([A-Za-z0-9_]+):t="([0-9A-Fa-f]{8,128})"/g
  for (const match of text.matchAll(pattern)) {
    result[match[1]!] = match[2]!
  }
  if (Object.keys(result).length === 0) throw new Error('dldata_info returned an unexpected response')
  return result
}

function boundedInt(raw: string, min: number, max: number, label: string): string {
  if (!/^\d{1,6}$/.test(raw)) throw new Error(`${label} must be an integer between ${min} and ${max}`)
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}`)
  }
  return String(parsed)
}

function parsePatchnoteLangPlatform(rawLang: string | undefined, rawPlatform: string | undefined): { lang: string; platform: string } {
  const lang = rawLang || 'en'
  const platform = rawPlatform || 'pc'
  if (!LANG_CODE.test(lang)) throw new Error('Provide a valid two-letter language code (e.g. en, ru, de)')
  if (!PATCHNOTE_PLATFORMS.has(platform)) {
    throw new Error('Provide platform pc, ps4, ps5, xboxOne, or xboxScarlett')
  }
  return { lang, platform }
}

function isLiveOk(body: unknown): boolean {
  const obj = record(body)
  return obj?.['status'] === 'OK' && record(obj['data']) !== undefined
}

export async function readPublicWt(action: PublicWtReadAction, target?: string): Promise<CharReadResponse> {
  if (action === STEAM_ONLINE) {
    if (target !== undefined) throw new Error(`${action} does not take a target`)
    return publicJson(action, STEAM_ONLINE_URL, {}, 16 * 1024, body => {
      const response = record(record(body)?.['response'])
      const players = response?.['player_count']
      return response?.['result'] === 1 && typeof players === 'number' && Number.isSafeInteger(players) && players >= 0
    }, false)
  }

  if (action === STEAM_NEWS) {
    const rawCount = target ?? '5'
    if (!/^[1-9]\d?$/.test(rawCount) || Number(rawCount) > 20) {
      throw new Error('Provide a news item count between 1 and 20')
    }
    return publicJson(action, `${STEAM_NEWS_URL}&count=${rawCount}`, {}, 1024 * 1024, body => {
      const appnews = record(record(body)?.['appnews'])
      return appnews?.['appid'] === 236390 && Array.isArray(appnews['newsitems'])
    }, false)
  }

  if (action === STEAM_ACHIEVEMENTS) {
    if (target !== undefined) throw new Error(`${action} does not take a target`)
    return publicJson(action, STEAM_ACHIEVEMENTS_URL, {}, 256 * 1024, body =>
      Array.isArray(record(record(body)?.['achievementpercentages'])?.['achievements']), false)
  }

  if (action === STEAM_APP_DETAILS) {
    if (target !== undefined) throw new Error(`${action} does not take a target`)
    return publicJson(action, STEAM_APP_DETAILS_URL, {}, 512 * 1024, body => {
      const entry = record(record(body)?.['236390'])
      return entry?.['success'] === true && record(entry['data']) !== undefined
    }, false)
  }

  if (action === GAME_VERSION_ACTION) {
    const tag = target ?? 'production'
    if (!VERSION_TAGS.has(tag)) throw new Error('Provide version tag production or dev')
    const { status, bytes } = await fetchPublicBuffer(action, `${YUP_VERSION_URL}&tag=${tag}`, {}, 4 * 1024, false)
    const version = bytes.toString('utf8').trim()
    if (!GAME_VERSION.test(version)) throw new Error(`${action} returned an unexpected version`)
    return { status, bytes: bytes.length, format: 'JSON', data: { tag, version } }
  }

  if (action === DLDATA_INFO) {
    if (target !== undefined) throw new Error(`${action} does not take a target`)
    const { status, bytes } = await fetchPublicBuffer(action, DLDATA_INFO_URL, {}, 16 * 1024, false)
    const data = parseDldataInfo(bytes.toString('utf8'))
    return { status, bytes: bytes.length, format: 'JSON', data }
  }

  if (action === WALLET_LIMITS) {
    if (target !== undefined) throw new Error(`${action} does not take a target`)
    return publicJson(action, WALLET_LIMITS_URL, {}, 16 * 1024, body => {
      const obj = record(body)
      return typeof obj?.['soft_limit'] === 'number' && typeof obj['hard_limit'] === 'number'
    }, false)
  }

  if (action === PATCHNOTES_LIST) {
    const parts = target === undefined ? [] : target.split('/')
    if (parts.length > 2) throw new Error('Provide [lang[/platform]] for get_patchnotes')
    const { lang, platform } = parsePatchnoteLangPlatform(parts[0], parts[1])
    return publicJson(
      action,
      `${PATCHNOTES_BASE_URL}/${lang}/?platform=${platform}`,
      {},
      2 * 1024 * 1024,
      body => record(body)?.['status'] === 200 && Array.isArray(record(body)?.['result']),
      false,
    )
  }

  if (action === PATCHNOTE_DETAIL) {
    const parts = (target ?? '').split('/')
    if (parts.length > 3 || !parts[0] || !ID.test(parts[0])) {
      throw new Error('Provide patchnote ID[/lang[/platform]] for get_patchnote')
    }
    const { lang, platform } = parsePatchnoteLangPlatform(parts[1], parts[2])
    return publicJson(
      action,
      `${PATCHNOTES_BASE_URL}/${lang}/${parts[0]}/?platform=${platform}`,
      {},
      2 * 1024 * 1024,
      body => record(body)?.['status'] === 200 && record(record(body)?.['result']) !== undefined,
      false,
    )
  }

  if (action === STORE_ITEM_INFO) {
    const guids = (target ?? '').split(/[,;]/).map(part => part.trim()).filter(Boolean)
    if (guids.length === 0 || guids.length > 70) {
      throw new Error('Provide between 1 and 70 Gaijin Store item GUIDs')
    }
    for (const guid of guids) {
      if (!UUID_PATTERN.test(guid)) throw new Error(`Invalid Gaijin Store GUID: ${guid}`)
    }
    const body = new URLSearchParams()
    for (const guid of guids) body.append('guids[]', guid)
    body.set('special', '1')
    return publicJson(
      action,
      STORE_ITEM_INFO_URL,
      { method: 'POST', body },
      2 * 1024 * 1024,
      res => record(res)?.['status'] === 'OK' && record(record(res)?.['items']) !== undefined,
      false,
    )
  }

  if (action === LIVE_FEED_REGULAR) {
    const parts = target === undefined ? [] : target.split('/')
    if (parts.length > 5) throw new Error('Provide [content[/sort[/page[/limit[/search]]]]] for live_feed_regular')
    const [rawContent = 'all', rawSort = 'created', rawPage = '0', rawLimit = '20', rawSearch] = parts
    const content = rawContent || 'all'
    const sort = rawSort || 'created'
    if (!LIVE_CONTENT_TYPES.has(content)) throw new Error(`Unsupported Live.WT content type: ${content}`)
    if (!LIVE_SORT_ORDERS.has(sort)) throw new Error(`Unsupported Live.WT sort order: ${sort}`)
    const page = boundedInt(rawPage || '0', 0, 1000, 'Live.WT page')
    const limit = boundedInt(rawLimit || '20', 1, 50, 'Live.WT limit')
    const query = new URLSearchParams({ limit, content, page, sort })
    if (rawSearch !== undefined && rawSearch !== '') {
      if (Buffer.byteLength(rawSearch) > 120 || /[\x00-\x1f\x7f]/.test(rawSearch)) {
        throw new Error('Provide a valid Live.WT search string')
      }
      query.set('searchString', rawSearch)
    }
    await waitForRequestSlot()
    return publicJson(action, `${LIVE_API_BASE_URL}/feed/get_regular/?${query}`, {}, TSS_RESPONSE_LIMIT, isLiveOk)
  }

  if (action === LIVE_FEED_FEATURED) {
    const parts = target === undefined ? [] : target.split('/')
    if (parts.length > 3) throw new Error('Provide [content[/page[/limit]]] for live_feed_featured')
    const [rawContent = 'all', rawPage = '0', rawLimit = '20'] = parts
    const content = rawContent || 'all'
    if (!LIVE_CONTENT_TYPES.has(content)) throw new Error(`Unsupported Live.WT content type: ${content}`)
    const page = boundedInt(rawPage || '0', 0, 1000, 'Live.WT page')
    const limit = boundedInt(rawLimit || '20', 1, 50, 'Live.WT limit')
    const query = new URLSearchParams({ limit, content, page })
    await waitForRequestSlot()
    return publicJson(action, `${LIVE_API_BASE_URL}/feed/get_featured/?${query}`, {}, TSS_RESPONSE_LIMIT, isLiveOk)
  }

  if (action === LIVE_FEED_USER) {
    const parts = (target ?? '').split('/')
    if (parts.length > 4 || !parts[0] || !ID.test(parts[0])) {
      throw new Error('Provide user ID[/content[/sort[/page]]] for live_feed_user')
    }
    const [userId, rawContent = 'all', rawSort = 'created', rawPage = '0'] = parts
    const content = rawContent || 'all'
    const sort = rawSort || 'created'
    if (!LIVE_CONTENT_TYPES.has(content)) throw new Error(`Unsupported Live.WT content type: ${content}`)
    if (!LIVE_SORT_ORDERS.has(sort)) throw new Error(`Unsupported Live.WT sort order: ${sort}`)
    const page = boundedInt(rawPage || '0', 0, 1000, 'Live.WT page')
    await waitForRequestSlot()
    return publicJson(
      action,
      `${LIVE_API_BASE_URL}/feed/get_user/`,
      { method: 'POST', body: new URLSearchParams({ user: userId, content, sort, page }) },
      TSS_RESPONSE_LIMIT,
      isLiveOk,
    )
  }

  if (action === LIVE_COMMENTS) {
    const [postId, langGroup, ...extra] = (target ?? '').split('/')
    if (extra.length > 0 || !postId || !ID.test(postId) || !langGroup || !ID.test(langGroup)) {
      throw new Error('Provide post ID/langGroup for live_comments')
    }
    await waitForRequestSlot()
    return publicJson(
      action,
      `${LIVE_API_BASE_URL}/comment/get_list/`,
      { method: 'POST', body: new URLSearchParams({ postId, langGroup }) },
      TSS_RESPONSE_LIMIT,
      isLiveOk,
    )
  }

  if (action === FORUM_CATEGORIES) {
    if (target !== undefined) throw new Error(`${action} does not take a target`)
    await waitForRequestSlot()
    return publicJson(
      action,
      `${FORUM_BASE_URL}/categories.json`,
      {},
      1024 * 1024,
      body => Array.isArray(record(record(body)?.['category_list'])?.['categories']),
    )
  }

  if (action === FORUM_NEWS) {
    const page = target === undefined ? '0' : boundedInt(target, 0, 100, 'Forum news page')
    const suffix = page === '0' ? '' : `?page=${page}`
    await waitForRequestSlot()
    return publicJson(
      action,
      `${FORUM_BASE_URL}/c/official-news-and-information/7.json${suffix}`,
      {},
      2 * 1024 * 1024,
      body => Array.isArray(record(record(body)?.['topic_list'])?.['topics']),
    )
  }

  if (action === FORUM_TOPIC) {
    if (!target || !ID.test(target)) throw new Error('Provide a positive forum topic ID')
    await waitForRequestSlot()
    return publicJson(
      action,
      `${FORUM_BASE_URL}/t/${target}.json`,
      {},
      TSS_RESPONSE_LIMIT,
      body => Array.isArray(record(record(body)?.['post_stream'])?.['posts']),
    )
  }

  if (action === REPLAY_CLAIM_CATEGORIES) {
    if (target !== undefined) throw new Error(`${action} does not take a target`)
    await waitForRequestSlot()
    return publicJson(action, REPLAY_CLAIM_CATEGORIES_URL, {}, 32 * 1024, body => {
      const obj = record(body)
      if (!obj) return false
      const entries = Object.entries(obj)
      return entries.length > 0 && entries.every(([, value]) => typeof value === 'string')
    })
  }

  const read: TournamentRead = TOURNAMENT_READS[action]
  const fields = new URLSearchParams({ action })
  let id: string | undefined
  switch (read.target) {
    case 'none':
      if (target !== undefined) throw new Error(`${action} does not take a target`)
      break
    case 'id':
    case 'group': {
      const [tournamentId, groupId, ...extra] = (target ?? '').split('/')
      if (!tournamentId || !ID.test(tournamentId)) throw new Error('Provide a positive tournament ID')
      if (extra.length > 0 || (groupId !== undefined && (read.target !== 'group' || !ID.test(groupId)))) {
        throw new Error(`Invalid target for ${action}`)
      }
      id = tournamentId
      fields.set(read.idParam!, id)
      if (read.target === 'group') fields.set('id_group', groupId ?? '1')
      break
    }
    case 'team': {
      const [tournamentId, teamId, ...extra] = (target ?? '').split('/')
      if (extra.length > 0 || !tournamentId || !ID.test(tournamentId) || !teamId || !ID.test(teamId)) {
        throw new Error(`Provide tournament ID/team ID for ${action}`)
      }
      id = tournamentId
      fields.set(read.idParam!, id)
      fields.set('teamID', teamId)
      break
    }
    case 'match': {
      const [tournamentId, matchId, bracketType, ...extra] = (target ?? '').split('/')
      if (
        extra.length > 0
        || !tournamentId || !ID.test(tournamentId)
        || !matchId || !ID.test(matchId)
        || !bracketType || !BRACKET_TYPE.test(bracketType)
      ) {
        throw new Error(`Provide tournament ID/match ID/bracket type for ${action}`)
      }
      id = tournamentId
      fields.set(read.idParam!, id)
      fields.set('idMatch', matchId)
      fields.set(read.matchTypeParam!, bracketType)
      break
    }
    case 'rating': {
      const parts = target === undefined ? [] : target.split('/')
      if (parts.length > 2) throw new Error(`Invalid target for ${action}`)
      const [ratingType = 'tank', page = '0'] = parts
      if (!RATING_TYPES.has(ratingType)) throw new Error('Provide rating type tank, aircraft, ship, or mixed')
      if (!/^\d{1,5}$/.test(page)) throw new Error('Provide a nonnegative rating page number')
      fields.set('type', ratingType)
      fields.set('page', page)
      break
    }
  }

  await waitForRequestSlot()
  const validate = (body: unknown) => read.validate(body, id)
  return read.method === 'GET'
    ? publicJson(action, `${TSS_URL}?${fields}`, {}, TSS_RESPONSE_LIMIT, validate)
    : publicJson(action, TSS_URL, { method: 'POST', body: fields }, TSS_RESPONSE_LIMIT, validate)
}
