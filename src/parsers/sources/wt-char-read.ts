import { createHash } from 'node:crypto'
import { readResponseBuffer } from '../../http-response.js'
import { isBbf3, parseBbf3 } from '../../wrpl/blk-bbf3.js'
import { parseBlk } from '../../wrpl/blk.js'
import { deferRequestSlot, retryAfterMs, waitForRequestSlot } from './wt-request.js'
import type { CharSession } from './wt-char-session.js'

const CHAR_ORIGIN = 'https://char-lw-nl-005-2.warthunder.com'
const CONTACTS_URL = 'https://contact-proxy-01.gaijin.net/json'
const USERSTAT_URL = 'https://userstat-proxy-01.gaijin.net/char'
const INVENTORY_URL = 'https://inventory-proxy-01.gaijin.net/char'
const MARKET_WEB_URL = 'https://market-proxy.gaijin.net/web'
const MARKET_ASSET_URL = 'https://market-proxy.gaijin.net/assetAPI'
const MARKET_AUTH_URL = 'https://market-proxy.gaijin.net/market'
const WALLET_BALANCE_URL = 'https://wallet.gaijin.net/GetBalance'
const NICK_SERVER_ORIGIN = 'https://nick-server.gaijin.net'
const WT_APP_ID = '1067'
const PC_HEADERS = { platform: 'PC', platform_id: '2' }
const USER_ID_PATTERN = /^\d{1,20}$/
const MACHINE_HASH_PATTERN = /^[0-9a-fA-F]{40}$/
const EVENT_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,96}$/
const INT32_MAX = 2_147_483_647
const RESPONSE_LIMIT = 8 * 1024 * 1024
// FAT label, empty names, one root block, no parameters or children.
const EMPTY_FAT_BLK = Uint8Array.of(1, 0, 1, 0, 0, 0, 0, 0)
const ACCOUNT_STORAGE_TYPES = new Set(['GBT_GENERAL_SETTINGS', 'GBT_GENERAL_STORAGE'])
const EXTERNAL_ID_TYPES = new Set(['p', 'x', 's'])
const DOWNLOADABLE_BINARY_PACKS = new Set(['regional', 'regional-lang'])
const EVENT_LEADERBOARD_SORT_FIELDS = new Set([
  'wins', 'rating', 'battles', 'akills', 'gkills', 'wpEarned', 'totalKills', 'fastlap', 'superiority',
])
const EVENT_TOURNAMENT_MODES = new Set([
  'TM_NONE', 'TM_NONE_RACE', 'TM_ELO_PERSONAL', 'TM_ELO_GROUP', 'TM_DOUBLE_ELIMINATION',
])
const VERIFIED_CONFIG_NAMES = new Set([
  'ww_rewards', 'clan_rewards', 'game_settings', 'items', 'wpcost', 'rank', 'shop', 'unlocks',
  'decals', 'attachable', 'skins', 'warpoints', 'pve_awards', 'crew_skills', 'modifications',
  'mislist', 'bots', 'dynamic', 'unittags', 'default_user',
])
const LEADERBOARD_MODE_APP_IDS: Readonly<Record<string, string>> = {
  arcade: '0',
  historical: '0',
  simulation: '0',
  air_arcade: '0',
  air_realistic: '0',
  air_simulation: '0',
  tank_arcade: '0',
  tank_realistic: '0',
  tank_simulation: '0',
  test_ship_arcade: '0',
  test_ship_realistic: '0',
  helicopter_arcade: '0',
  ww_users: '1134',
  ww_users_manager: '1134',
  ww_users_clan: '1134',
  ww_clans: '1135',
  ww_countries: '1136',
}
const LEADERBOARD_VALUE_TYPES = new Set(['value_total', 'value_inhistory'])
const GLOBAL_LEADERBOARD_APP_IDS = new Set(['1134', '1135', '1136', '1231'])
const USERSTAT_APP_IDS = new Set([WT_APP_ID, '1231'])
const INVENTORY_CURRENCIES = new Set(['WTE', 'WTS'])

type Target =
  | 'player'
  | 'userIds'
  | 'externalIdLookup'
  | 'clan'
  | 'prefix'
  | 'clanLeaderboard'
  | 'clanIds'
  | 'clanLog'
  | 'storageType'
  | 'configName'
  | 'binaryPack'
  | 'eventsLeaderboard'
  | 'lbAppId'
  | 'leaderboardPage'
  | 'leaderboardPlayer'
  | 'nickPrefix'
  | 'contactUids'
  | 'userstatAppId'
  | 'itemIds'
  | 'itemId'
  | 'currency'
  | 'marketText'
  | 'marketName'
  | 'offset'
  | 'contextId'
  | 'nicks'
  | 'uids'

const TARGET_DESCRIPTIONS: Readonly<Record<Target, string>> = {
  player: '[player ID]',
  userIds: '[player ID;player ID;...]',
  externalIdLookup: 'p|x|s/external ID[;external ID...]',
  clan: 'squadron name or ID',
  prefix: 'name prefix or tag:<prefix>',
  clanLeaderboard: '[start[,count]]',
  clanIds: 'squadron ID[,squadron ID,...]',
  clanLog: 'squadron ID[/count[/lastMark]]',
  storageType: '[GBT_GENERAL_SETTINGS|GBT_GENERAL_STORAGE|GBT_GENERAL_MACHINE_SETTINGS/<40-hex-hash>]',
  configName: '[config name, default ww_rewards]',
  binaryPack: '[regional|regional-lang]',
  eventsLeaderboard: 'event[/sortField[/start[/count[/clan[/tournamentMode]]]]]',
  lbAppId: '[1134|1135|1136|1231]',
  leaderboardPage: '[mode[/category[/start[/count[/valueType]]]]]',
  leaderboardPlayer: '[player ID[/mode[/category[/valueType]]]]',
  nickPrefix: 'nickname prefix',
  contactUids: 'player ID[,player ID,...]',
  userstatAppId: '[1067|1231]',
  itemIds: '[item definition ID[,...]]',
  itemId: 'item definition ID',
  currency: '[WTE|WTS]',
  marketText: '[search text]',
  marketName: 'market hash_name',
  offset: '[offset]',
  contextId: '[context ID]',
  nicks: 'exact nick[,nick,...]',
  uids: 'player ID[,player ID,...]',
}

type Service = 'char' | 'contacts' | 'userstat' | 'inventory' | 'market' | 'marketAsset' | 'marketAuth' | 'wallet' | 'nickServer'
type AuthMode = 'tokenHeader' | 'tokenForm' | 'bearer' | 'bearerUpper'

interface ReadDefinition {
  target?: Target
  method?: 'POST'
  headers?: Record<string, string>
  service?: Service
  limit?: number
  emptyBlkBody?: true
}

// Each action has a confirmed read contract. The caller cannot supply an endpoint or extra headers.
const CHAR_READS = {
  // CHAR server (char-lw-nl-005-2.warthunder.com)
  ano_get_public_userstat: { target: 'player' },
  ano_get_bin: { target: 'player' },
  ano_get_wishlist_json: { target: 'player' },
  ano_get_external_ids: { target: 'player' },
  cln_find_users_by_external_id_list: { target: 'externalIdLookup', method: 'POST', headers: PC_HEADERS, emptyBlkBody: true },
  cln_clan_get: { target: 'clan', headers: PC_HEADERS },
  cln_clan_find_by_prefix: {
    target: 'prefix',
    headers: { ...PC_HEADERS, start: '0', count: '20', shortMode: 'on' },
  },
  cln_clan_get_leaderboard: {
    target: 'clanLeaderboard',
    headers: { ...PC_HEADERS, sortField: 'dr_era5_hist', seasonOrdinalNumber: '-1', shortMode: 'on' },
  },
  cln_clans_list_get_short_info: { target: 'clanIds', method: 'POST', headers: PC_HEADERS },
  cln_clan_get_log: { target: 'clanLog', method: 'POST', headers: PC_HEADERS },
  cln_get_showcases: {},
  cln_get_users_terse_info: { target: 'userIds' },
  cln_get_partner_executed_unlocks: {},
  cln_get_short_user_info_jwt: { headers: { infoTypes: 'playerInfo' } },
  cln_get_meta_blk: {},
  cln_get_initial_meta: { method: 'POST', headers: PC_HEADERS, emptyBlkBody: true },
  cln_get_general_blk: { target: 'storageType', method: 'POST', headers: PC_HEADERS, emptyBlkBody: true },
  cln_get_items_count_for_limit: { method: 'POST', headers: PC_HEADERS, emptyBlkBody: true },
  cmn_get_config_bin: { target: 'configName', limit: 16 * 1024 * 1024 },
  cln_get_binary: { target: 'binaryPack', headers: PC_HEADERS, limit: 12 * 1024 * 1024 },
  cln_ww_global_status: {},
  cln_ww_global_status_short: { method: 'POST' },
  cln_ww_queue_status: {},
  cln_get_price_ex: { headers: PC_HEADERS, limit: 28 * 1024 * 1024 },
  cln_get_news_ex: { headers: PC_HEADERS },
  cln_get_events_leaderboard: { target: 'eventsLeaderboard', headers: PC_HEADERS },
  cmn_get_global_leaderboard_modes_json: { target: 'lbAppId', method: 'POST' },
  cln_get_leaderboard_json: { target: 'leaderboardPage', method: 'POST' },
  ano_get_leaderboard_json: { target: 'leaderboardPlayer', method: 'POST' },

  // Contacts service (contact-proxy-01.gaijin.net)
  GetContacts: { service: 'contacts' },
  cln_find_users_by_nick_prefix_json: { service: 'contacts', target: 'nickPrefix' },
  cln_get_allowed_to_be_added_to_contacts: { service: 'contacts', target: 'contactUids' },

  // Userstat service (userstat-proxy-01.gaijin.net)
  GetUserStatDescList: { service: 'userstat', headers: { language: 'english' } },
  GetStats: { service: 'userstat', target: 'userstatAppId' },
  GetUnlocks: { service: 'userstat' },

  // Inventory service (inventory-proxy-01.gaijin.net)
  GetInventory: { service: 'inventory' },
  GetItemDefsClient: { service: 'inventory', target: 'itemIds' },
  GetItemPrices: { service: 'inventory', target: 'currency' },

  // Gaijin Market & Asset API (market-proxy.gaijin.net) and Wallet (wallet.gaijin.net)
  cln_market_search: { service: 'market', target: 'marketText' },
  cln_market_info: { service: 'market' },
  cln_get_app_tags: { service: 'market' },
  cln_books_brief: { service: 'market', target: 'marketName' },
  cln_get_pair_stat: { service: 'market', target: 'marketName' },
  cln_market_get_asset_class: { service: 'market', target: 'marketName' },
  cln_get_user_open_orders: { service: 'market' },
  cln_get_user_history: { service: 'market', target: 'offset' },
  GetContexts: { service: 'marketAsset' },
  GetContextContents: { service: 'marketAsset', target: 'contextId' },
  GetAssetClassInfo: { service: 'marketAsset', target: 'itemId' },
  cmn_check_user_auth: { service: 'marketAuth' },
  GetBalance: { service: 'wallet' },

  // Nick Server (nick-server.gaijin.net)
  resolve_nicks: { service: 'nickServer', target: 'nicks' },
  resolve_uids: { service: 'nickServer', target: 'uids' },
} as const satisfies Record<string, ReadDefinition>

export type CharReadAction = keyof typeof CHAR_READS

export interface CharReadResponse {
  status: number
  bytes: number
  format: 'JSON' | 'FAT BLK' | 'BBF3' | 'JWT' | 'VROMFS' | 'text'
  data?: unknown
}

export class CharReadError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`CHAR read failed (HTTP ${status}, ${code})`)
    this.name = 'CharReadError'
  }
}

export function isCharReadAction(name: string): name is CharReadAction {
  return Object.hasOwn(CHAR_READS, name)
}

export function charReadActions(): Record<string, string | null> {
  return Object.fromEntries(Object.entries(CHAR_READS).map(([action, definition]: [string, ReadDefinition]) => [
    action, definition.target ? TARGET_DESCRIPTIONS[definition.target] : null,
  ]))
}

function id(value: string, label: string): string {
  if (!USER_ID_PATTERN.test(value) || /^0+$/.test(value)) throw new Error(`${label} must be a positive numeric ID`)
  return value
}

function int32Positive(value: string, label: string): number {
  const normalized = id(value, label)
  const parsed = Number(normalized)
  if (!Number.isSafeInteger(parsed) || parsed > INT32_MAX) {
    throw new Error(`${label} must fit a signed 32-bit positive integer`)
  }
  return parsed
}

function boundedInt(value: string, min: number, max: number, label: string): number {
  if (!/^\d{1,9}$/.test(value)) throw new Error(`${label} must be an integer between ${min} and ${max}`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}`)
  }
  return parsed
}

function inputText(value: string | undefined, label: string, maxBytes = 160): string {
  if (!value || !value.trim() || Buffer.byteLength(value) > maxBytes || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`Provide a valid ${label}`)
  }
  return value
}

function headerText(value: string): string {
  // Fetch accepts a ByteString. Pass the original UTF-8 bytes for squadron names.
  return Buffer.from(value, 'utf8').toString('latin1')
}

function idList(value: string, label: string, separator: RegExp, maxItems: number): string[] {
  const items = value.split(separator).map(part => part.trim()).filter(Boolean)
  if (items.length === 0 || items.length > maxItems) {
    throw new Error(`Provide between 1 and ${maxItems} ${label} values`)
  }
  return items.map(item => id(item, label))
}

function uleb128(value: number): Buffer {
  const out: number[] = []
  let remaining = value
  do {
    let byte = remaining & 0x7f
    remaining >>>= 7
    if (remaining !== 0) byte |= 0x80
    out.push(byte)
  } while (remaining !== 0)
  return Buffer.from(out)
}

type FatBlkField = readonly [name: string, value: string | number | boolean]

/** Encodes a single-root FAT BLK (label 0x01) with string, int32, or bool fields. */
function encodeFatBlk(fields: readonly FatBlkField[]): Uint8Array {
  if (fields.length === 0) return EMPTY_FAT_BLK
  const nameIds = new Map<string, number>()
  const uniqueNames: Buffer[] = []
  const dataChunks: Buffer[] = []
  let dataOffset = 0
  const paramInfos: Buffer[] = []

  for (const [name, value] of fields) {
    let nameId = nameIds.get(name)
    if (nameId === undefined) {
      nameId = uniqueNames.length
      nameIds.set(name, nameId)
      uniqueNames.push(Buffer.from(name + '\0', 'utf8'))
    }
    const info = Buffer.alloc(8)
    info[0] = nameId & 0xff
    info[1] = (nameId >> 8) & 0xff
    info[2] = (nameId >> 16) & 0xff
    if (typeof value === 'string') {
      info[3] = 1
      info.writeUInt32LE(dataOffset, 4)
      const encoded = Buffer.from(value + '\0', 'utf8')
      dataChunks.push(encoded)
      dataOffset += encoded.length
    } else if (typeof value === 'number') {
      info[3] = 2
      info.writeInt32LE(value, 4)
    } else {
      info[3] = 9
      info.writeUInt32LE(value ? 1 : 0, 4)
    }
    paramInfos.push(info)
  }

  const namesRaw = Buffer.concat(uniqueNames)
  const dataRaw = Buffer.concat(dataChunks)
  return new Uint8Array(Buffer.concat([
    Buffer.from([1]),
    uleb128(uniqueNames.length),
    uleb128(namesRaw.length),
    namesRaw,
    uleb128(1),
    uleb128(fields.length),
    uleb128(dataRaw.length),
    dataRaw,
    ...paramInfos,
    uleb128(0),
    uleb128(fields.length),
    uleb128(0),
  ]))
}

interface CharRequest {
  url: string
  init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string> }
  limit: number
  auth: AuthMode
  sessionHeader?: 'userId' | 'usersList' | undefined
}

function buildLeaderboardPayload(
  mode: string,
  category: string,
  valueType: string,
  extra: { start?: number; count: number },
): { appId: string; body: string } {
  const appId = LEADERBOARD_MODE_APP_IDS[mode]
  if (!appId) throw new Error(`Unsupported leaderboard mode: ${mode}`)
  if (!/^[A-Za-z0-9_]{1,64}$/.test(category)) throw new Error('Provide a valid leaderboard category')
  if (!LEADERBOARD_VALUE_TYPES.has(valueType)) {
    throw new Error('Provide value_total or value_inhistory for leaderboard valueType')
  }
  const payload: Record<string, unknown> = {
    valueType,
    resolveNick: true,
    gameMode: mode,
    count: extra.count,
    category,
    platformFilter: '',
  }
  if (extra.start !== undefined) payload['start'] = extra.start
  if (appId !== '0') payload['table'] = 'season'
  return { appId, body: JSON.stringify(payload) }
}

function buildRequest(action: CharReadAction, argument: string | undefined): CharRequest {
  const definition: ReadDefinition = CHAR_READS[action]
  const limit = definition.limit ?? RESPONSE_LIMIT
  const { target, service = 'char' } = definition
  if (argument !== undefined && target === undefined) {
    throw new Error(`${action} does not take a target`)
  }

  if (service === 'contacts') {
    let body: Record<string, unknown>
    if (action === 'GetContacts') {
      body = { jsonrpc: '2.0', id: 1, method: 'GetContacts', groups: ['warthunder'] }
    } else if (action === 'cln_find_users_by_nick_prefix_json') {
      body = { nick: inputText(argument, 'nickname prefix', 64), max_count: 50, ignore_case: true }
    } else {
      const uids = idList(argument ?? '', 'Player ID', /[,;]/, 50)
      body = { uids }
    }
    return {
      url: CONTACTS_URL,
      init: {
        method: 'POST',
        headers: { action, appid: WT_APP_ID, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      limit,
      auth: 'tokenHeader',
    }
  }

  if (service === 'userstat') {
    const appid = action === 'GetStats' ? (argument ?? WT_APP_ID) : WT_APP_ID
    if (!USERSTAT_APP_IDS.has(appid)) throw new Error('Provide userstat appId 1067 or 1231')
    return {
      url: USERSTAT_URL,
      init: {
        method: 'POST',
        headers: { action, appid, ...definition.headers },
      },
      limit,
      auth: 'tokenHeader',
    }
  }

  if (service === 'inventory') {
    if (action === 'GetInventory') {
      return {
        url: INVENTORY_URL,
        init: { method: 'POST', headers: { action, appid: WT_APP_ID } },
        limit,
        auth: 'tokenHeader',
      }
    }
    if (action === 'GetItemPrices') {
      const currency = argument ?? 'WTE'
      if (!INVENTORY_CURRENCIES.has(currency)) throw new Error('Provide currency WTE or WTS')
      return {
        url: INVENTORY_URL,
        init: { method: 'POST', headers: { action, appid: WT_APP_ID, currency } },
        limit,
        auth: 'tokenHeader',
      }
    }
    const itemdefids = idList(argument ?? '300016', 'Item definition ID', /,/, 100).join(',')
    return {
      url: INVENTORY_URL,
      init: {
        method: 'POST',
        headers: { action, appid: WT_APP_ID, 'content-type': 'application/json' },
        body: JSON.stringify({ itemdefids, language: 'english' }),
      },
      limit,
      auth: 'tokenHeader',
    }
  }

  if (service === 'market') {
    const form = new URLSearchParams({ action })
    switch (action) {
      case 'cln_market_search':
        form.set('skip', '0')
        form.set('count', '20')
        form.set('text', inputText(argument ?? 'decal', 'search text'))
        form.set('language', 'en_US')
        form.set('options', 'any_sell_orders')
        form.set('appid_filter', WT_APP_ID)
        break
      case 'cln_market_info':
        form.set('language', 'en_US')
        break
      case 'cln_get_app_tags':
        form.set('appid', WT_APP_ID)
        form.set('language', 'en_US')
        form.set('version', '2')
        break
      case 'cln_books_brief':
        form.set('appid', WT_APP_ID)
        form.set('market_name', inputText(argument, 'market hash_name', 256))
        break
      case 'cln_get_pair_stat':
        form.set('appid', WT_APP_ID)
        form.set('market_name', inputText(argument, 'market hash_name', 256))
        form.set('currencyid', 'gjn')
        break
      case 'cln_market_get_asset_class':
        form.set('appid', WT_APP_ID)
        form.set('name', inputText(argument, 'market hash_name', 256))
        break
      case 'cln_get_user_open_orders':
        break
      case 'cln_get_user_history': {
        const skip = boundedInt(argument ?? '0', 0, 1_000_000, 'History offset')
        form.set('count', '20')
        form.set('skip', String(skip))
        break
      }
    }
    return { url: MARKET_WEB_URL, init: { method: 'POST', body: form }, limit, auth: 'tokenForm' }
  }

  if (service === 'marketAsset') {
    const form = new URLSearchParams({ action, appid: WT_APP_ID })
    if (action === 'GetContextContents') {
      form.set('contextid', id(argument ?? '1', 'Context ID'))
    } else if (action === 'GetAssetClassInfo') {
      form.set('language', 'en_US')
      form.set('class_name0', '__itemdefid')
      form.set('class_value0', id(argument ?? '', 'Item definition ID'))
      form.set('class_count', '1')
    }
    return { url: MARKET_ASSET_URL, init: { method: 'POST', body: form }, limit, auth: 'tokenForm' }
  }

  if (service === 'marketAuth') {
    return {
      url: MARKET_AUTH_URL,
      init: { method: 'POST', body: new URLSearchParams({ action }) },
      limit: 64 * 1024,
      auth: 'tokenForm',
    }
  }

  if (service === 'wallet') {
    return { url: WALLET_BALANCE_URL, init: { method: 'GET' }, limit: 64 * 1024, auth: 'bearerUpper' }
  }

  if (service === 'nickServer') {
    if (action === 'resolve_nicks') {
      const nicks = (argument ?? '').split(',').map(part => part.trim()).filter(Boolean)
      if (nicks.length === 0 || nicks.length > 100) throw new Error('Provide between 1 and 100 nicknames')
      for (const nick of nicks) inputText(nick, 'nickname', 64)
      return {
        url: `${NICK_SERVER_ORIGIN}/public/resolve/nicks`,
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ nicks }),
        },
        limit: 512 * 1024,
        auth: 'bearer',
      }
    }
    const uids = idList(argument ?? '', 'Player ID', /[,;]/, 100).map(raw => {
      const numeric = Number(raw)
      if (!Number.isSafeInteger(numeric)) throw new Error(`Player ID ${raw} exceeds JavaScript safe integer range`)
      return numeric
    })
    return {
      url: `${NICK_SERVER_ORIGIN}/public/resolve/uids`,
      init: {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: uids }),
      },
      limit: 512 * 1024,
      auth: 'bearer',
    }
  }

  const headers: Record<string, string> = { action, lang: 'en', ...definition.headers }
  const method = definition.method ?? 'GET'
  const init: CharRequest['init'] = { method, headers }
  let sessionHeader: CharRequest['sessionHeader']
  switch (target) {
    case 'player':
      if (argument === undefined) sessionHeader = 'userId'
      else headers['userId'] = id(argument, 'Player ID')
      break
    case 'userIds':
      if (argument === undefined) sessionHeader = 'usersList'
      else headers['usersList'] = idList(argument, 'Player ID', /[;,]/, 100).join(';')
      break
    case 'externalIdLookup': {
      const slashIndex = argument?.indexOf('/') ?? -1
      if (slashIndex <= 0) throw new Error('Provide p|x|s/external ID[;external ID...] for cln_find_users_by_external_id_list')
      const extType = argument!.slice(0, slashIndex)
      if (!EXTERNAL_ID_TYPES.has(extType)) throw new Error('Provide external ID type p (PSN), x (Xbox), or s (Steam)')
      const items = argument!.slice(slashIndex + 1).split(/[;,]/).map(part => part.trim()).filter(Boolean)
      if (items.length === 0 || items.length > 100) throw new Error('Provide between 1 and 100 external IDs')
      const validated = items.map(item => inputText(item, 'external ID', 64))
      headers['externalIdType'] = extType
      headers['externalIdList'] = headerText(validated.join(';'))
      break
    }
    case 'clan': {
      const clan = inputText(argument, 'squadron name or ID')
      if (USER_ID_PATTERN.test(clan)) headers['clanId'] = id(clan, 'Squadron ID')
      else headers['clanName'] = headerText(clan)
      break
    }
    case 'prefix': {
      const byTag = argument?.startsWith('tag:') ?? false
      const prefix = byTag ? argument?.slice(4) : argument
      headers[byTag ? 'tagPrefix' : 'namePrefix'] = headerText(inputText(prefix, 'squadron prefix'))
      break
    }
    case 'clanLeaderboard': {
      const [rawStart = '0', rawCount = '20', ...extra] = (argument ?? '0').split(',')
      if (extra.length > 0) throw new Error('Provide start or start,count for the squadron leaderboard')
      headers['start'] = String(boundedInt(rawStart, 0, 1_000_000, 'Leaderboard offset'))
      headers['count'] = String(boundedInt(rawCount, 1, 200, 'Leaderboard count'))
      break
    }
    case 'clanIds': {
      const clanIds = idList(argument ?? '', 'Squadron ID', /[,;]/, 50)
      headers['content-type'] = 'application/octet-stream'
      init.body = encodeFatBlk(clanIds.map(clanId => ['clanId', clanId] as const))
      break
    }
    case 'clanLog': {
      const [rawClanId = '', rawCount = '20', rawLast, ...extra] = (argument ?? '').split('/')
      if (extra.length > 0) throw new Error('Provide squadron ID[/count[/lastMark]] for cln_clan_get_log')
      const fields: FatBlkField[] = [
        ['_id', int32Positive(rawClanId, 'Squadron ID')],
        ['count', boundedInt(rawCount, 1, 100, 'Log entry count')],
        ['events', 'create;info'],
      ]
      if (rawLast !== undefined && rawLast !== '') {
        fields.push(['last', int32Positive(rawLast, 'Log marker')])
      }
      headers['content-type'] = 'application/octet-stream'
      init.body = encodeFatBlk(fields)
      break
    }
    case 'storageType': {
      const storageType = argument ?? 'GBT_GENERAL_SETTINGS'
      if (ACCOUNT_STORAGE_TYPES.has(storageType)) {
        headers['blkType'] = storageType
        break
      }
      if (storageType.startsWith('GBT_GENERAL_MACHINE_SETTINGS/')) {
        const machineHash = storageType.slice('GBT_GENERAL_MACHINE_SETTINGS/'.length)
        if (!MACHINE_HASH_PATTERN.test(machineHash)) {
          throw new Error('Provide a 40-character hexadecimal machineHash after GBT_GENERAL_MACHINE_SETTINGS/')
        }
        headers['blkType'] = 'GBT_GENERAL_MACHINE_SETTINGS'
        headers['machineHash'] = machineHash
        break
      }
      throw new Error('Provide GBT_GENERAL_SETTINGS, GBT_GENERAL_STORAGE, or GBT_GENERAL_MACHINE_SETTINGS/<40-hex-hash>')
    }
    case 'configName': {
      const configName = argument ?? 'ww_rewards'
      if (!VERIFIED_CONFIG_NAMES.has(configName)) {
        throw new Error(`Unsupported config name: ${configName}`)
      }
      headers['configname'] = configName
      break
    }
    case 'binaryPack': {
      const packName = argument ?? 'regional'
      if (!DOWNLOADABLE_BINARY_PACKS.has(packName)) {
        throw new Error('Provide downloadable binary pack regional or regional-lang')
      }
      headers['name'] = packName
      break
    }
    case 'eventsLeaderboard': {
      const parts = (argument ?? '').split('/')
      if (parts.length > 6 || !parts[0]) {
        throw new Error('Provide event[/sortField[/start[/count[/clan[/tournamentMode]]]]] for cln_get_events_leaderboard')
      }
      const [
        event,
        sortField = 'wins',
        rawStart = '0',
        rawCount = '20',
        rawClan = 'false',
        tournamentMode = 'TM_NONE',
      ] = parts
      if (!EVENT_NAME_PATTERN.test(event)) throw new Error('Provide a valid event name')
      if (!EVENT_LEADERBOARD_SORT_FIELDS.has(sortField)) {
        throw new Error(`Unsupported event leaderboard sortField: ${sortField}`)
      }
      const start = boundedInt(rawStart, 0, 1_000_000, 'Event leaderboard start')
      const count = boundedInt(rawCount, 1, 100, 'Event leaderboard count')
      if (rawClan !== 'true' && rawClan !== 'false') {
        throw new Error('Provide true or false for event leaderboard clan flag')
      }
      if (!EVENT_TOURNAMENT_MODES.has(tournamentMode)) {
        throw new Error(`Unsupported event tournamentMode: ${tournamentMode}`)
      }
      headers['event'] = event
      headers['sortField'] = sortField
      headers['start'] = String(start)
      headers['count'] = String(count)
      headers['inverse'] = 'false'
      headers['clan'] = rawClan
      headers['tournamentMode'] = tournamentMode
      headers['version'] = '1'
      headers['targetPlatformFilter'] = ''
      break
    }
    case 'lbAppId': {
      const appid = argument ?? '1134'
      if (!GLOBAL_LEADERBOARD_APP_IDS.has(appid)) {
        throw new Error('Provide leaderboard appId 1134, 1135, 1136, or 1231')
      }
      headers['appid'] = appid
      break
    }
    case 'leaderboardPage': {
      const parts = argument === undefined ? [] : argument.split('/')
      if (parts.length > 5) {
        throw new Error('Provide mode[/category[/start[/count[/valueType]]]] for cln_get_leaderboard_json')
      }
      const [rawMode, rawCategory, rawStart, rawCount, rawValueType] = parts
      const mode = rawMode ?? 'historical'
      const category = rawCategory ?? (mode.startsWith('ww_') ? 'rating' : 'each_player_victories')
      const start = boundedInt(rawStart ?? '0', 0, 1_000_000, 'Leaderboard start')
      const count = boundedInt(rawCount ?? '20', 1, 100, 'Leaderboard count')
      const valueType = rawValueType ?? 'value_total'
      const { appId, body } = buildLeaderboardPayload(mode, category, valueType, { start, count })
      headers['appId'] = appId
      headers['content-type'] = 'application/json'
      init.body = body
      break
    }
    case 'leaderboardPlayer': {
      const parts = argument === undefined ? [] : argument.split('/')
      if (parts.length > 4) {
        throw new Error('Provide [player ID[/mode[/category[/valueType]]]] for ano_get_leaderboard_json')
      }
      const [rawUserId, rawMode, rawCategory, rawValueType] = parts
      if (rawUserId === undefined || rawUserId === '' || rawUserId === '-') {
        sessionHeader = 'userId'
      } else {
        headers['userId'] = id(rawUserId, 'Player ID')
      }
      const mode = rawMode || 'historical'
      const category = rawCategory || (mode.startsWith('ww_') ? 'rating' : 'each_player_victories')
      const valueType = rawValueType || 'value_total'
      const { appId, body } = buildLeaderboardPayload(mode, category, valueType, { count: 0 })
      headers['appId'] = appId
      headers['content-type'] = 'application/json'
      init.body = body
      break
    }
  }
  if (definition.emptyBlkBody) {
    headers['content-type'] = 'application/octet-stream'
    init.body = EMPTY_FAT_BLK
  }
  return {
    url: CHAR_ORIGIN + (method === 'POST' ? '/char' : '/json'),
    init,
    limit,
    auth: 'tokenHeader',
    sessionHeader,
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function responseError(data: unknown): string | null {
  const envelope = record(data)
  const result = record(envelope?.['result'])
  const response = record(envelope?.['response'])
  const error = result?.['error'] ?? response?.['error'] ?? envelope?.['error']
  if (typeof error === 'string' && error) return /^[A-Z0-9_]{2,90}$/.test(error) ? error : 'APPLICATION_ERROR'
  if (result?.['success'] === false || response?.['success'] === false || envelope?.['success'] === false) return 'APPLICATION_ERROR'
  if (envelope?.['status'] === 'ERROR') {
    const err = envelope['err']
    return typeof err === 'string' && /^[A-Z0-9_]{2,90}$/.test(err) ? err : 'APPLICATION_ERROR'
  }
  return null
}

function sanitizeJsonResponse(action: CharReadAction, data: unknown): unknown {
  if (action === 'cln_market_info') {
    const envelope = record(data)
    const response = record(envelope?.['response'])
    if (!envelope || !response || !Object.hasOwn(response, 'marketUserToken')) return data
    // cln_market_info returns a per-user marketUserToken credential; omit it from output.
    const sanitizedResponse = Object.fromEntries(
      Object.entries(response).filter(([key]) => key !== 'marketUserToken'),
    )
    return { ...envelope, response: sanitizedResponse }
  }
  if (action === 'cmn_check_user_auth') {
    const envelope = record(data)
    if (!envelope || !Object.hasOwn(envelope, 'mail')) return data
    // Omit account email address from terminal output while keeping role and policy metadata.
    return Object.fromEntries(Object.entries(envelope).filter(([key]) => key !== 'mail'))
  }
  return data
}

function decodeResponse(status: number, bytes: Buffer, action: CharReadAction): CharReadResponse {
  const prefix = bytes.toString('utf8', 0, Math.min(256, bytes.length)).trimStart()
  const error = /^(?:!ERROR:|ERROR:)\s*([A-Z0-9_]{2,90})/.exec(prefix)?.[1]
  if (error || prefix.startsWith('!RETRY')) throw new CharReadError(status, error ?? 'RETRY')
  if (prefix.startsWith('{') || prefix.startsWith('[')) {
    let data: unknown
    try {
      data = JSON.parse(bytes.toString('utf8')) as unknown
    } catch {
      throw new CharReadError(status, 'INVALID_JSON')
    }
    const applicationError = responseError(data)
    if (applicationError || status >= 400) throw new CharReadError(status, applicationError ?? 'HTTP_ERROR')
    if (action === 'cln_get_short_user_info_jwt') throw new CharReadError(status, 'EXPECTED_JWT')
    if (action === 'GetItemDefsClient' && !Array.isArray(record(record(data)?.['response'])?.['itemdef_json'])) {
      throw new CharReadError(status, 'INVALID_ITEM_DEFINITIONS')
    }
    if ((action === 'GetBalance' || action === 'resolve_nicks' || action === 'resolve_uids') && record(data)?.['status'] !== 'OK') {
      throw new CharReadError(status, 'UNEXPECTED_RESPONSE')
    }
    if (action === 'cmn_check_user_auth' && typeof record(data)?.['userId'] !== 'number') {
      throw new CharReadError(status, 'UNEXPECTED_RESPONSE')
    }
    return { status, bytes: bytes.length, format: 'JSON', data: sanitizeJsonResponse(action, data) }
  }
  if (status >= 400) throw new CharReadError(status, 'HTTP_ERROR')
  if (action === 'cln_get_binary') {
    const isVromfs = bytes.length >= 16
      && bytes[0] === 0x56 && bytes[1] === 0x52 && bytes[2] === 0x46
      && (bytes[3] === 0x73 || bytes[3] === 0x78 || bytes[3] === 0x00)
    if (!isVromfs) throw new CharReadError(status, 'INVALID_VROMFS')
    return {
      status,
      bytes: bytes.length,
      format: 'VROMFS',
      data: {
        magic: bytes.subarray(0, 4).toString('latin1'),
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    }
  }
  if (action === 'cln_get_news_ex' && /^[0-9A-Fa-f]{16}"/.test(prefix)) {
    return { status, bytes: bytes.length, format: 'text', data: bytes.toString('utf8') }
  }
  if (action === 'cln_get_short_user_info_jwt') {
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(bytes.toString('utf8').trim())) throw new CharReadError(status, 'EXPECTED_JWT')
    // The signed response is a credential used by the game. Expose its format only.
    return { status, bytes: bytes.length, format: 'JWT' }
  }
  if (isBbf3(bytes)) {
    try {
      const decoded = parseBbf3(bytes)
      return { status, bytes: bytes.length, format: 'BBF3', data: { base64: bytes.toString('base64'), decoded } }
    } catch {
      throw new CharReadError(status, 'INVALID_BBF3')
    }
  }
  if (bytes[0] === 1 || bytes[0] === 2) {
    try {
      return { status, bytes: bytes.length, format: 'FAT BLK', data: parseBlk(bytes) }
    } catch {
      throw new CharReadError(status, 'INVALID_BLK')
    }
  }
  throw new CharReadError(status, 'UNKNOWN_RESPONSE_FORMAT')
}

export function prepareCharRead(action: CharReadAction, argument?: string): (session: CharSession) => Promise<CharReadResponse> {
  if (!isCharReadAction(action)) throw new Error('Unknown CHAR read action')
  const { url, init, limit, auth, sessionHeader } = buildRequest(action, argument)
  return async session => {
    const headers: Record<string, string> = { ...init.headers }
    const request: RequestInit = { ...init, headers, redirect: 'error' }
    if (auth === 'tokenForm' && init.body instanceof URLSearchParams) {
      const form = new URLSearchParams(init.body)
      form.set('token', session.jwt)
      request.body = form
    } else if (auth === 'bearer') {
      headers['authorization'] = `Bearer ${session.jwt}`
    } else if (auth === 'bearerUpper') {
      headers['authorization'] = `BEARER ${session.jwt}`
    } else {
      headers['token'] = session.jwt
    }
    if (sessionHeader) headers[sessionHeader] = session.userId

    await waitForRequestSlot()
    request.signal = AbortSignal.timeout(20_000)
    const response = await fetch(url, request)
    if (response.status === 429) {
      deferRequestSlot(retryAfterMs(response))
      await response.body?.cancel().catch(() => undefined)
      throw new CharReadError(response.status, 'RATE_LIMITED')
    }
    return decodeResponse(response.status, await readResponseBuffer(response, limit, 'CHAR read response'), action)
  }
}

export async function readChar(action: CharReadAction, session: CharSession, argument?: string): Promise<CharReadResponse> {
  return prepareCharRead(action, argument)(session)
}
