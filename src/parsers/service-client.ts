import { setTimeout as delay } from 'node:timers/promises'
import { emitBattleLifecycle } from '../battle-lifecycle.js'
import type { ParsedItem } from '../db/index.js'
import { readResponseJson } from '../http-response.js'
import type { ClanRating, ClanRatingsOptions } from '../wrpl/clan-info.js'
import { ReplayPartRequestError, type ReplayCdnFetchOptions } from '../wrpl/replay-cache.js'
import { callParserRpc, ParserRpcError } from './service-rpc.js'
import type { ParserServiceStatus } from './service-status.js'
import {
  PlayerHttpError,
  PlayerNotFoundError,
  PlayerSchemaError,
  PlayerSessionError,
  type PlayerProfilePage,
} from './sources/wt-player.js'
import { WtRequestError } from './sources/wt-request.js'
import { CharReadError, type CharReadResponse } from './sources/wt-char-read.js'
import {
  CharServiceUnavailableError,
  type CharServiceStatus,
  type CharServiceUnavailableCode,
  type ServiceCharReadAction,
} from './sources/wt-char-service.js'

const STATUS_POLL_MS = 1_000
const STATUS_TIMEOUT_MS = 2_000
const MAX_JSON_BYTES = 24 * 1024 * 1024
const PROFILE_SOCKET_GRACE_MS = 30_000
const PROFILE_SOCKET_RETRY_MS = 500

export class ParserServiceClient {
  private readonly controller = new AbortController()
  private timer: NodeJS.Timeout | undefined
  private polling = false
  private current: ParserServiceStatus | null = null
  private instance: string | null = null
  private sequence = 0

  constructor(private readonly socket: string) {}

  status(): ParserServiceStatus | null {
    return this.current
  }

  start(): void {
    if (this.timer || this.controller.signal.aborted) return
    this.timer = setInterval(() => void this.poll(), STATUS_POLL_MS).unref()
    void this.poll()
  }

  stop(): void {
    this.controller.abort()
    clearInterval(this.timer)
    this.current = null
  }

  private async poll(): Promise<void> {
    if (this.polling) return
    this.polling = true
    try {
      const status = await this.json<ParserServiceStatus>('status', null, STATUS_TIMEOUT_MS)
      if (this.controller.signal.aborted) return
      if (this.instance !== status.instance) this.sequence = 0
      this.instance = status.instance
      this.current = status
      for (const { sequence, sessionId } of status.commits) {
        if (sequence <= this.sequence) continue
        this.sequence = sequence
        emitBattleLifecycle({ kind: 'committed', sessionId })
      }
    } catch {
      this.current = null
    } finally {
      this.polling = false
    }
  }

  private async json<T>(action: string, input: unknown, timeoutMs = 60_000): Promise<T> {
    try {
      const response = await callParserRpc(this.socket, action, input, { signal: this.controller.signal, timeoutMs })
      return await readResponseJson<T>(response, MAX_JSON_BYTES, 'Parser service response')
    } catch (error) {
      if (!(error instanceof ParserRpcError)) throw error
      const { remoteName, message, status, code } = error
      if (remoteName === 'PlayerNotFoundError') throw new PlayerNotFoundError(message)
      if (remoteName === 'PlayerSchemaError') throw new PlayerSchemaError(message)
      if (remoteName === 'PlayerSessionError') throw new PlayerSessionError(message)
      if (remoteName === 'PlayerHttpError' && typeof status === 'number') throw new PlayerHttpError(status, message)
      if (remoteName === 'WtRequestError' && typeof status === 'number') throw new WtRequestError(status, false, message)
      if (remoteName === 'CharReadError' && typeof status === 'number') {
        throw new CharReadError(status, code ?? 'REMOTE_ERROR')
      }
      if (remoteName === 'CharServiceUnavailableError') {
        throw new CharServiceUnavailableError(
          (code as CharServiceUnavailableCode | undefined) ?? 'CHAR_NOT_CONFIGURED',
          message,
        )
      }
      throw error
    }
  }

  refreshLeaderboard(core: string): void {
    void this.json('leaderboard', core, 5_000).catch((error: unknown) =>
      console.warn('[parsers] Leaderboard refresh unavailable:', error),
    )
  }

  lookupClanTags(tags: readonly string[]): Promise<boolean> {
    return this.json('clan-crawl', tags, 280_000)
  }

  async fetchPlayerProfileHtml(nickname: string): Promise<PlayerProfilePage> {
    const deadline = performance.now() + PROFILE_SOCKET_GRACE_MS
    // Docker starts the parser after bot health is ready. These connect errors
    // occur before a profile request can reach the parser.
    for (;;) {
      try {
        return await this.json('player-profile', nickname)
      } catch (error) {
        if (!(error instanceof Error)) throw error
        const { code } = error as NodeJS.ErrnoException
        const remainingMs = deadline - performance.now()
        if (remainingMs <= 0 || (code !== 'ENOENT' && code !== 'ECONNREFUSED')) throw error
        await delay(Math.min(remainingMs, PROFILE_SOCKET_RETRY_MS), undefined, { signal: this.controller.signal })
      }
    }
  }

  findReplayAccounts(nickname: string): Promise<{ userId: string; name: string }[]> {
    return this.json('player-accounts', nickname)
  }

  collectPlayerItem(nickname: string): Promise<ParsedItem> {
    return this.json('player-item', nickname, 110_000)
  }

  charRead(action: ServiceCharReadAction, target?: string): Promise<CharReadResponse> {
    return this.json('char-read', { action, target }, 90_000)
  }

  charStatus(): CharServiceStatus | null {
    return this.current?.wtTransport.charService ?? null
  }

  async fetchRatings(tags: string[], options: ClanRatingsOptions): Promise<Map<string, ClanRating>> {
    const entries = await this.json<[string, ClanRating][]>('clan-ratings', {
      tags: [...new Set(tags.filter((tag) => tag !== ''))],
      options,
    })
    return new Map(entries)
  }

  async fetchPart(url: string, options: ReplayCdnFetchOptions): Promise<Response> {
    return this.replayRequest('replay-part', url, options)
  }

  async partExists(url: string, options: ReplayCdnFetchOptions): Promise<boolean> {
    const response = await this.replayRequest('replay-exists', url, options)
    return await readResponseJson<boolean>(response, 32, 'Parser service replay probe')
  }

  private async replayRequest(
    action: 'replay-part' | 'replay-exists',
    url: string,
    options: ReplayCdnFetchOptions,
  ): Promise<Response> {
    try {
      const { priority, retryRateLimited } = options
      const signal = options.signal
        ? AbortSignal.any([this.controller.signal, options.signal])
        : this.controller.signal
      return await callParserRpc(this.socket, action, {
        url,
        priority: typeof priority === 'function' ? priority() : priority,
        retryRateLimited,
      }, { signal, timeoutMs: 110_000 })
    } catch (error) {
      options.signal?.throwIfAborted()
      this.controller.signal.throwIfAborted()
      const status = error instanceof ParserRpcError ? error.status ?? null : null
      const cause = error instanceof Error ? error : undefined
      throw new ReplayPartRequestError(status, cause?.message ?? 'Parser service unavailable', cause)
    }
  }
}
