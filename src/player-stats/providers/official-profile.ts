import {
  fetchPlayerProfileHtml,
  parsePlayerProfilePageHtml,
  PlayerHttpError,
  PlayerNotFoundError,
  PlayerSchemaError,
  PlayerSessionError,
  type PlayerProfilePage,
} from '../../parsers/sources/wt-player.js'
import { WtRequestError } from '../../parsers/sources/wt-request.js'
import {
  parseProfileCountryScores,
  parseProfileStatSections,
  ProfileStatsLayoutError,
  type ProfileCountryScore,
  type ProfileStatSection,
} from '../../parsers/sources/wt-profile-stats.js'
import {
  normalizeOfficialProfile,
  OFFICIAL_PROFILE_SOURCE,
  PlayerStatsSchemaError,
} from '../normalizer.js'
import {
  type PlayerReference,
  type PlayerStatsFailureStatus,
  type PlayerStatsProvider,
  type RawPlayerStats,
} from '../types.js'

/**
 * Account statistics from the public warthunder.com profile.
 *
 * The page is keyed by nickname and does not publish the WT user id.
 * Store the extracted fields so HTML changes do not defeat snapshot deduplication.
 */

export interface OfficialProfileProviderOptions {
  /** Unix time in seconds. */
  now?: () => number
  fetchProfile?: (nickname: string) => Promise<PlayerProfilePage>
}

interface ProfileDocument {
  nick: string
  clan: string | null
  level: number | null
  registrationDate: string | null
  sections: ProfileStatSection[]
  countries: ProfileCountryScore[]
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function platformFromNick(nick: string): string | null {
  return nick.match(/@(psn|live|epic)$/i)?.[1]?.toLowerCase() ?? null
}

function failureStatus(error: unknown): PlayerStatsFailureStatus {
  if (error instanceof PlayerNotFoundError) return 'not_found'
  if (error instanceof PlayerSessionError) return 'private'
  if (error instanceof PlayerSchemaError) return 'schema_error'
  if (error instanceof ProfileStatsLayoutError) return 'schema_error'
  if (error instanceof PlayerStatsSchemaError) return 'schema_error'
  if (error instanceof PlayerHttpError || error instanceof WtRequestError) {
    if (error.status === 404) return 'not_found'
    if (error.status === 429) return 'rate_limited'
  }
  return 'error'
}

export class OfficialProfileProvider implements PlayerStatsProvider {
  readonly source = OFFICIAL_PROFILE_SOURCE
  readonly usesNickname = true

  private readonly now: () => number
  private readonly loadProfile: NonNullable<OfficialProfileProviderOptions['fetchProfile']>

  constructor(options: OfficialProfileProviderOptions = {}) {
    this.now = options.now ?? (() => Math.floor(Date.now() / 1_000))
    this.loadProfile = options.fetchProfile ?? fetchPlayerProfileHtml
  }

  /** The profile page supplies the exact spelling of the nickname. */
  resolvePlayer(nick: string): Promise<PlayerReference[]> {
    const normalized = nick.trim()
    if (normalized === '') {
      return Promise.reject(new Error('The warthunder.com profile requires a nickname'))
    }
    return Promise.resolve([{
      source: this.source,
      sourcePlayerId: normalized,
      wtUserId: null,
      nick: normalized,
      platform: platformFromNick(normalized),
    }])
  }

  async fetchPlayerStats(player: PlayerReference): Promise<RawPlayerStats> {
    if (player.source !== this.source) {
      throw new Error(`Cannot use a ${player.source} player reference with ${this.source}`)
    }
    const nickname = player.nick.trim()
    if (nickname === '') throw new Error('The warthunder.com profile requires a nickname')
    const fetchedAt = this.now()

    let document: ProfileDocument
    try {
      document = await this.readProfile(nickname)
    } catch (error) {
      return {
        player,
        fetchedAt,
        sourceUpdatedAt: null,
        status: failureStatus(error),
        rawJson: null,
        error: errorMessage(error),
        normalized: null,
      }
    }

    // The page can confirm spelling and case. A different nickname requires ID-based evidence.
    if (document.nick.trim().normalize('NFC').toLowerCase() !== nickname.normalize('NFC').toLowerCase()) {
      return {
        player,
        fetchedAt,
        sourceUpdatedAt: null,
        status: 'schema_error',
        rawJson: null,
        error: `The profile returned a different nickname: ${document.nick.trim().slice(0, 64)}`,
        normalized: null,
      }
    }

    const rawJson = JSON.stringify(document)
    try {
      const normalized = normalizeOfficialProfile(document)
      return {
        player: {
          source: this.source,
          sourcePlayerId: document.nick,
          // A page found by nickname cannot confirm the WT user id.
          wtUserId: null,
          nick: document.nick,
          platform: platformFromNick(document.nick) ?? player.platform,
        },
        fetchedAt,
        sourceUpdatedAt: null,
        status: 'ok',
        rawJson,
        error: null,
        normalized,
      }
    } catch (error) {
      return {
        player,
        fetchedAt,
        sourceUpdatedAt: null,
        status: failureStatus(error),
        rawJson,
        error: errorMessage(error),
        normalized: null,
      }
    }
  }

  private async readProfile(nickname: string): Promise<ProfileDocument> {
    const page = await this.loadProfile(nickname)
    const parsed = page.parsed ?? parsePlayerProfilePageHtml(page.html, nickname, page.url)
    return {
      nick: parsed.profile.nickname,
      clan: parsed.profile.clan,
      level: parsed.profile.level,
      registrationDate: parsed.profile.registrationDate,
      sections: parseProfileStatSections(page.html),
      countries: parseProfileCountryScores(page.html),
    }
  }
}
