import 'dotenv/config'
import { isIP } from 'node:net'
import { isLocale, LOCALES, type Locale } from './i18n/index.js'
import { normalizePlayerSearchKey } from './nick-search.js'
import { workerResourcePlan } from './runtime-options.js'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Переменная ${name} не задана в .env`)
  return value
}

function envBoolean(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase()
  if (!value) return fallback
  if (['1', 'true', 'yes', 'on'].includes(value)) return true
  if (['0', 'false', 'no', 'off'].includes(value)) return false
  throw new Error(`Переменная ${name} должна быть true/false, 1/0, yes/no или on/off`)
}

function envNumber(name: string, fallback: number, min: number, max: number): number {
  const value = process.env[name]
  if (value === undefined || value.trim() === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`Переменная ${name} должна быть числом от ${min} до ${max}`)
  }
  return parsed
}

/**
 * WEB_TRUST_PROXY для Fastify trustProxy: пусто/false — не доверять
 * X-Forwarded-*; true — доверять всем (только если порт недоступен никому,
 * кроме прокси); иначе список IP/CIDR через запятую либо ключевые слова
 * proxy-addr (loopback, linklocal, uniquelocal). Счёт хопов числом Fastify
 * 5.12 убрал из-за подделки X-Forwarded-* (GHSA-3m5p-2c4r-xxw2).
 */
function envTrustProxy(name: string): boolean | string[] {
  const raw = process.env[name]?.trim() ?? ''
  if (raw === '' || /^(?:false|0|no|off)$/i.test(raw)) return false
  if (/^(?:true|yes|on)$/i.test(raw)) return true
  const entries = raw.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '')
  for (const entry of entries) {
    const [address = '', prefix, extra] = entry.split('/')
    const keyword = ['loopback', 'linklocal', 'uniquelocal'].includes(entry.toLowerCase())
    const version = isIP(address)
    const prefixValid = prefix === undefined
      || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= (version === 6 ? 128 : 32))
    if (!keyword && (version === 0 || !prefixValid || extra !== undefined)) {
      throw new Error(`Переменная ${name}: «${entry}» не IP, CIDR или loopback/linklocal/uniquelocal`)
    }
  }
  return entries
}

function envLocale(name: string): Locale | null {
  const value = process.env[name]?.trim().toLowerCase() ?? ''
  if (value === '') return null
  if (!isLocale(value)) throw new Error(`${name} must be one of: ${LOCALES.join(', ')}`)
  return value
}

function envCsvUnique(name: string): string[] {
  const values: string[] = []
  const seen = new Set<string>()
  for (const raw of (process.env[name] ?? '').split(',')) {
    const value = raw.trim()
    if (value === '') continue
    const key = value.normalize('NFKC').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    values.push(value)
  }
  return values
}

interface DiscordPlayerLink { wtUserId: string; wtNick: string; reportAlias?: string }

function envDiscordPlayerLinks(): ReadonlyMap<string, DiscordPlayerLink> {
  const name = 'WT_DISCORD_PLAYER_LINKS'
  const links = new Map<string, DiscordPlayerLink>()
  const aliases = new Set<string>()
  for (const entry of envCsvUnique(name)) {
    const [discordId = '', wtUserId = '', wtNick = '', reportAlias, extra] = entry.split(':').map((part) => part.trim())
    if (!/^[1-9]\d{16,19}$/.test(discordId) || !/^[1-9]\d{0,19}$/.test(wtUserId)
      || wtNick === '' || wtNick.length > 64 || /\p{Cc}/u.test(wtNick) || extra !== undefined
      || (reportAlias !== undefined && (reportAlias === '' || reportAlias.length > 64 || /\p{Cc}/u.test(reportAlias)))) {
      throw new Error(`${name} requires comma-separated discord-id:wt-user-id:wt-nick[:report-alias] entries`)
    }
    if (links.has(discordId)) throw new Error(`${name} has more than one link for a Discord account`)
    if (reportAlias !== undefined) {
      const alias = normalizePlayerSearchKey(reportAlias)
      if (aliases.has(alias)) throw new Error(`${name} has more than one link for a report alias`)
      aliases.add(alias)
    }
    links.set(discordId, reportAlias === undefined ? { wtUserId, wtNick } : { wtUserId, wtNick, reportAlias })
  }
  return links
}

const workers = workerResourcePlan()

/**
 * The Discord bot token. Only the bot process needs it and checks it first at
 * startup; offline tests, verify:* and CLIs such as db:backup import config
 * without the secret.
 */
export function requireDiscordToken(): string {
  return required('TOKEN')
}

export const config = {
  /** The Discord bot token (Developer Portal → Bot → Reset Token); read on first use. */
  get token(): string {
    return requireDiscordToken()
  },
  /** Порт веб-дашборда */
  port: Math.floor(envNumber('PORT', 3000, 1, 65_535)),
  /** Интерфейс веб-сервера; loopback по умолчанию не выставляет API в сеть. */
  webHost: process.env['WEB_HOST']?.trim() || '127.0.0.1',
  /**
   * Общий токен обязателен, если WEB_HOST не loopback: API-клиенты передают его
   * как Bearer, браузер — паролем HTTP Basic (имя пользователя любое).
   */
  webToken: process.env['WEB_TOKEN']?.trim() ?? '',
  /** Доверенные reverse proxy для X-Forwarded-For (см. envTrustProxy); по умолчанию не доверять. */
  webTrustProxy: envTrustProxy('WEB_TRUST_PROXY'),
  /** Разрешить создание новой SQLite только явным флагом. */
  allowNewDb: envBoolean('WTBOT_ALLOW_NEW_DB', false),
  /** Путь к файлу SQLite */
  dbPath: process.env['DB_PATH'] ?? './data/wtbot.db',
  /** Private socket for the separately managed parser service. */
  parserSocket: process.env['WTBOT_PARSER_SOCKET']?.trim() || null,
  /** Ленивое получение account-статистики известных игроков с профиля warthunder.com. */
  playerStatsEnabled: envBoolean('WT_PLAYER_STATS_ENABLED', true),
  /** Primary account source: Gaijin's companion API (no Cloudflare); runs only with WT_COMPANION_COOKIE. */
  companionProfilePlayerStatsEnabled: envBoolean('WT_COMPANION_PROFILE_ENABLED', true),
  /** A separate logged-in companion-app session (Cookie header); never the WT_COOKIE session. */
  companionCookie: process.env['WT_COMPANION_COOKIE'] ?? '',
  /** Fallback StatShark snapshot by a stable WT user id: what Gaijin's sources lack or when they fail. */
  statSharkPlayerStatsEnabled: envBoolean('STATSHARK_PLAYER_STATS_ENABLED', false),
  /** Master toggle for automated CHAR service reads (requires WT_CHAR_SESSION_FILE). */
  charEnabled: envBoolean('WT_CHAR_ENABLED', true),
  /** Dedicated service-account CHAR session JSON (0600); empty disables automated CHAR reads. */
  charSessionFile: process.env['WT_CHAR_SESSION_FILE']?.trim() ?? '',
  /** Browser-free CHAR userstat provider (ano_get_public_userstat); runs only when CHAR service is configured. */
  charPlayerStatsEnabled: envBoolean('WT_CHAR_PLAYER_STATS_ENABLED', true),
  /** Anonymous site nickname autocomplete via Assistant search merged with local DB hits. */
  playerAutocompleteEnabled: envBoolean('WT_PLAYER_AUTOCOMPLETE_ENABLED', true),
  /** Anonymous game version monitor and CHAR config/BR sync (production + dev). */
  patchMonitorEnabled: envBoolean('WT_PATCH_MONITOR_ENABLED', true),
  /** Anonymous patchnotes and forum news monitor for /settings news channels. */
  newsMonitorEnabled: envBoolean('WT_NEWS_MONITOR_ENABLED', true),
  /** Optional anonymous TSS tournament tracker and tournament replay ingest. */
  tssEnabled: envBoolean('WT_TSS_ENABLED', false),
  /** Anonymous Steam online player count and optional CHAR World War status monitor. */
  statusMonitorEnabled: envBoolean('WT_STATUS_MONITOR_ENABLED', true),
  /** Optional Gaijin Store item GUIDs watched for discounts and price drops. */
  storeWatchGuids: envCsvUnique('WT_STORE_WATCH_GUIDS'),
  /** A nick-only profile looks up its WT user id: public companion search, then the Replay API (WT_COOKIE). */
  playerIdLookupEnabled: envBoolean('WT_PLAYER_ID_LOOKUP_ENABLED', true),
  /** Operator-supplied account links for Discord voice features. */
  discordPlayerLinks: envDiscordPlayerLinks(),
  /** Куки залогиненной сессии warthunder.com (identity_*) для WT-парсеров. */
  wtCookie: process.env['WT_COOKIE'] ?? '',
  /**
   * Разрешённые хосты CDN частей реплеев (точное имя или домен-суффикс, через
   * запятую). Пусто — только структурные проверки URL из Replay API.
   */
  replayHosts: envCsvUnique('WT_REPLAY_HOSTS'),
  replayTunnels: envCsvUnique('WT_REPLAY_TUNNELS'),
  replayTunnelsFile: process.env['WT_REPLAY_TUNNELS_FILE']?.trim() ?? '',
  replayRateLimitPerIp: envBoolean('WT_REPLAY_RATE_LIMIT_PER_IP', false),
  /** Direct requests by default; Edge/Chromium starts on demand for Cloudflare-challenged routes and WT session renewal. */
  wtBrowserEnabled: envBoolean('WT_BROWSER_ENABLED', true),
  /**
   * Прятать окно Edge. Настоящий headless Cloudflare не пропускает, поэтому
   * окно остаётся обычным и уезжает за пределы экрана; при неудачной проверке
   * оно автоматически возвращается на экран для ручного прохождения.
   */
  wtBrowserHeadless: envBoolean('WT_BROWSER_HEADLESS', true),
  /** Максимальное время ожидания автоматической/ручной проверки Cloudflare. */
  wtBrowserTimeoutMs: envNumber('WT_BROWSER_TIMEOUT_MS', 60_000, 15_000, 180_000),
  /** Профиль Edge для сохранения пройденной проверки между перезапусками. */
  wtBrowserProfileDir: process.env['WT_BROWSER_PROFILE_DIR']?.trim() ?? './data/wt-browser-profile',
  /** Сколько вкладок Edge обслуживают запросы параллельно. */
  wtBrowserPoolSize: Math.floor(envNumber('WT_BROWSER_POOL_SIZE', 3, 1, 8)),
  /** Фиксированный DevTools-порт Edge; 0 — свободный порт, запомненный в профиле. */
  wtBrowserCdpPort: Math.floor(envNumber('WT_BROWSER_CDP_PORT', 0, 0, 65_535)),
  /**
   * Необязательный путь к Edge/Chrome/Chromium. Без него ищется Edge (Windows),
   * а на Linux — Edge, Chrome или Chromium в стандартных путях.
   */
  wtBrowserExecutable: process.env['WT_BROWSER_EXECUTABLE']?.trim() ?? '',
  /**
   * Запуск браузера с --no-sandbox. Нужен в Docker: seccomp по умолчанию
   * запрещает namespace-песочницу Chromium. Вне контейнера оставляйте false.
   */
  wtBrowserNoSandbox: envBoolean('WT_BROWSER_NO_SANDBOX', false),
  /**
   * The language of a server that has not chosen one with /language
   * (src/bot/locale.ts); null — the server's Discord language, else English.
   * CLIs draw battle images in it (English when null).
   */
  defaultLocale: envLocale('WT_BOT_LOCALE'),
  /** Voice channels for the player board, comma-separated; imported once into /settings voice. */
  voiceChannelIds: (process.env['WT_VOICE_CHANNELS'] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== ''),
  /**
   * Imported once into /settings (src/bot/guild-settings.ts), with
   * WT_CLAN_TAG as its squadron; after that /settings battles owns it.
   */
  battlesChannelId: (process.env['WT_BATTLES_CHANNEL'] ?? '').trim(),
  /**
   * false — no battle or platoon posts or squadron channel renames
   * (the performance soak or a dev run whose /settings name real channels).
   */
  announceEnabled: envBoolean('WT_ANNOUNCE_ENABLED', true),
  /**
   * Text channels where a scoreboard (Tab) screenshot gets the enemy's likely
   * setup (src/bot/scout-images.ts), comma-separated; imported once into
   * /settings scout. Reading attachments needs the Message Content intent
   * (Developer Portal → Bot); without it only messages that mention the bot are read.
   */
  scoutChannelIds: envCsvUnique('WT_SCOUT_CHANNEL'),
  /** The configured scout channel that also receives the opening-position forecast. */
  scoutPositionsChannelId: (process.env['WT_SCOUT_POSITIONS_CHANNEL'] ?? '').trim(),
  /** The scout channel whose replies are also posted in the positions channel. */
  scoutPositionsSourceId: (process.env['WT_SCOUT_POSITIONS_SOURCE_CHANNEL'] ?? '').trim(),
  /** A /settings platoons destination reserved for current-BR setup advice. */
  platoonSetupChannelId: (process.env['WT_PLATOON_SETUP_CHANNEL'] ?? '').trim(),
  /** The squadron of the imported WT_BATTLES_CHANNEL (its tag core: no decorations or case); empty — every squadron. */
  clanTag: (process.env['WT_CLAN_TAG'] ?? '').trim(),
  /**
   * Бои старше стольких часов (по времени начала) не анонсируются, а
   * помечаются пропущенными: после простоя бота иначе в канал ушла бы вся
   * накопившаяся история. 0 — без ограничения.
   */
  announceMaxAgeHours: envNumber('WT_ANNOUNCE_MAX_AGE_HOURS', 2, 0, 24 * 365),
  /** Лимит кэша картинок боёв data/battles в МБ (перерисовываются из БД) */
  battleCacheMb: envNumber('WT_BATTLE_CACHE_MB', 400, 50, 1_048_576),
  /** Повторно использовать готовые PNG/TXT; новые результаты сохраняются всегда. */
  battleCacheEnabled: envBoolean('WT_BATTLE_CACHE_ENABLED', true),
  /** Настройки отображения авиационной heatmap, передаваемые в CPU worker. */
  heatmapOptions: {
    airAutoZoom: envBoolean('WT_HEATMAP_AIR_AUTO_ZOOM', true),
    airShowGroundMap: envBoolean('WT_HEATMAP_AIR_SHOW_GROUND_MAP', true),
    airShowAirfields: envBoolean('WT_HEATMAP_AIR_SHOW_AIRFIELDS', true),
    airShowSpawns: envBoolean('WT_HEATMAP_AIR_SHOW_SPAWNS', true),
    airPaddingPercent: envNumber('WT_HEATMAP_AIR_PADDING_PERCENT', 6, 0, 50),
  },
  /** Автоматический CPU/RAM-бюджет для тяжёлых worker_threads. */
  workerResources: workers,
  /** Фактическая верхняя граница CPU workers. */
  workerThreads: workers.workerThreads,
  /** AIMD admission ingest; live A/B подтвердил защиту throughput от CDN 429. */
  ingestAdaptiveAdmissionEnabled: envBoolean('WT_INGEST_ADAPTIVE_ENABLED', true),
  /** Reservation replay по фактическому размеру; эксперимент, default сохраняет worst-case. */
  replayExactReservationEnabled: envBoolean('WT_REPLAY_EXACT_RESERVATION_ENABLED', false),
  /** Фоновый ingest .wrpl и автоанонс; флаг CLI удобен для облегчённого запуска бота. */
  battleBackgroundEnabled: !process.argv.includes('--no-battle-background'),
}
