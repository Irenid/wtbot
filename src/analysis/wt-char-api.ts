import { config } from '../config.js'
import { charReadActions, CharReadError, isCharReadAction, prepareCharRead } from '../parsers/sources/wt-char-read.js'
import { acquireCharSession, charSessionPath, readCharSession } from '../parsers/sources/wt-char-session.js'
import { isPublicWtReadAction, publicWtReadActions, readPublicWt } from '../parsers/sources/wt-public-read.js'
import {
  COMPANION_PROFILE_SOURCE,
  CompanionProfileProvider,
  searchCompanionNicks,
} from '../player-stats/providers/companion-profile.js'

function openLogin(url: string): void {
  process.stderr.write(`Open this link to sign in on the official Gaijin page.\n${url}\n`)
}

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2))
}

function parseArgs(rawArgs: readonly string[]): {
  sessionFile: string
  command: string
  action: string | undefined
  target: string | undefined
} {
  let sessionFile = charSessionPath()
  const positional: string[] = []
  for (let i = 0; i < rawArgs.length; i += 1) {
    const token = rawArgs[i]!
    if (token === '--service') {
      if (!config.charSessionFile) {
        throw new Error('WT_CHAR_SESSION_FILE must be set when using --service')
      }
      sessionFile = config.charSessionFile
      continue
    }
    if (token === '--file') {
      const next = rawArgs[i + 1]
      if (!next || next.startsWith('--')) throw new Error('Provide a file path after --file')
      sessionFile = next
      i += 1
      continue
    }
    if (token.startsWith('--file=')) {
      const value = token.slice('--file='.length)
      if (!value) throw new Error('Provide a file path after --file=')
      sessionFile = value
      continue
    }
    positional.push(token)
  }
  const [command = 'help', action, target, ...extra] = positional
  if (extra.length > 0 || (command !== 'read' && action !== undefined)) {
    throw new Error('See npm run wt:char -- help for supported arguments')
  }
  return { sessionFile, command, action, target }
}

async function main(): Promise<void> {
  const { sessionFile, command, action, target } = parseArgs(process.argv.slice(2))
  switch (command) {
    case 'help':
    case '--help':
      console.log([
        'npm run wt:char -- [--file <path> | --service] login',
        'npm run wt:char -- [--file <path> | --service] status',
        'npm run wt:char -- [--file <path> | --service] refresh',
        'npm run wt:char -- list',
        'npm run wt:char -- [--file <path> | --service] read <action> [target]',
        '',
        'CHAR, contacts, userstat, inventory, market, wallet, and nick-server reads refresh the local Gaijin session when needed.',
        'Pass --file <path> or --service (uses WT_CHAR_SESSION_FILE) to manage a dedicated service-account session separately from the personal CLI session.',
        'Assistant search, TSS tournaments, patchnotes, Gaijin Store prices, Live.WT, forum JSON, game version, CDN hashes, wallet limits, and Steam reads are public.',
        'Use list for the available operations and docs/war-thunder-api.md for arguments.',
      ].join('\n'))
      return
    case 'list':
      print({
        ...charReadActions(),
        jzx_findUsersByNickPrefix: 'nickname prefix',
        jzx_getPublicProfileBin: 'player ID (Assistant session required)',
        ...publicWtReadActions(),
      })
      return
    case 'status': {
      const session = await readCharSession(sessionFile)
      print({
        path: sessionFile,
        saved: session !== null,
        valid: session !== null && session.expiresAt * 1000 > Date.now(),
        expiresAt: session ? new Date(session.expiresAt * 1000).toISOString() : null,
        assistantSessionConfigured: config.companionCookie.trim() !== '',
      })
      return
    }
    case 'login':
    case 'refresh': {
      const { session, source } = await acquireCharSession({ openLogin, mode: command, file: sessionFile })
      print({ source, path: sessionFile, expiresAt: new Date(session.expiresAt * 1000).toISOString() })
      return
    }
    case 'read': {
      if (action && isPublicWtReadAction(action)) {
        print(await readPublicWt(action, target))
        return
      }
      if (action === 'jzx_findUsersByNickPrefix') {
        const prefix = target?.trim()
        if (!prefix || prefix.length > 64 || /\p{Cc}/u.test(prefix)) throw new Error('Provide a valid nickname prefix')
        print(await searchCompanionNicks(prefix))
        return
      }
      if (action === 'jzx_getPublicProfileBin') {
        if (!target || !/^\d{1,20}$/.test(target) || /^0+$/.test(target)) throw new Error('Provide a positive player ID')
        if (!config.companionCookie.trim()) throw new Error('The Assistant profile requires its own WT_COMPANION_COOKIE session')
        const result = await new CompanionProfileProvider().fetchPlayerStats({
          source: COMPANION_PROFILE_SOURCE,
          sourcePlayerId: target,
          wtUserId: target,
          nick: '',
          platform: null,
        })
        if (result.status !== 'ok') throw new Error(`The Assistant profile request failed (${result.status})`)
        print({ player: result.player, data: result.normalized })
        return
      }
      if (!action || !isCharReadAction(action)) throw new Error('Unknown CHAR read action. Run npm run wt:char -- list.')
      const read = prepareCharRead(action, target)
      const { session } = await acquireCharSession({ openLogin, file: sessionFile })
      try {
        print(await read(session))
      } catch (error) {
        if (
          !(error instanceof CharReadError)
          || (
            error.status !== 401
            && error.code !== 'TOKEN_EXPIRED'
            && error.code !== 'INVALID_TOKEN'
            && error.code !== 'TOKEN_REQUIRED'
          )
        ) {
          throw error
        }
        const renewed = await acquireCharSession({ openLogin, rejectedJwt: session.jwt, file: sessionFile })
        print(await read(renewed.session))
      }
      return
    }
    default:
      throw new Error('Unknown command. Run npm run wt:char -- help.')
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'CHAR command failed')
  process.exitCode = 1
})
