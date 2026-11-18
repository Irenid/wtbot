import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { NIGHTLY_WORK_TIME, nextDailyRun } from '../daily-schedule.js'
import { backupDirFor, createSqliteBackup, latestBackupAt } from './db-backup.js'

/**
 * The Docker backup service uses the bot image and data volume. Its separate
 * process keeps a synchronous VACUUM INTO from blocking the bot's event loop.
 *
 * WTBOT_BACKUP_TIME is HH:MM in TZ and defaults to NIGHTLY_WORK_TIME.
 * WTBOT_BACKUP_DIR defaults to backups beside the database. WTBOT_BACKUP_KEEP
 * defaults to three copies. A missing or day-old backup is taken at startup.
 */

const DAY_MS = 24 * 60 * 60_000
const RETRY_AFTER_FAILURE_MS = 60 * 60_000

export interface BackupTime {
  hour: number
  minute: number
}

export function parseBackupTime(value: string | undefined): BackupTime {
  const text = (value ?? '').trim()
  if (text === '') return { ...NIGHTLY_WORK_TIME }
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/u.exec(text)
  if (match === null) throw new Error('WTBOT_BACKUP_TIME must be in HH:MM format')
  return { hour: Number(match[1]), minute: Number(match[2]) }
}

export function parseBackupKeep(value: string | undefined): number {
  const text = (value ?? '').trim()
  if (text === '') return 3
  const keep = Number(text)
  if (!Number.isInteger(keep) || keep < 1 || keep > 100) {
    throw new Error('WTBOT_BACKUP_KEEP must be an integer from 1 to 100')
  }
  return keep
}

export function msUntilNextRun(now: Date, time: BackupTime): number {
  return nextDailyRun(now, time).getTime() - now.getTime()
}

export function backupOverdue(latest: Date | null, now: Date): boolean {
  return latest === null || now.getTime() - latest.getTime() >= DAY_MS
}

function log(message: string): void {
  console.log(`${new Date().toISOString()} [db-backup-schedule] ${message}`)
}

async function main(): Promise<void> {
  const { config } = await import('../config.js')
  const time = parseBackupTime(process.env['WTBOT_BACKUP_TIME'])
  const keep = parseBackupKeep(process.env['WTBOT_BACKUP_KEEP'])
  const configuredDir = process.env['WTBOT_BACKUP_DIR']?.trim()
  const outputDir = backupDirFor(config.dbPath, configuredDir === '' ? undefined : configuredDir)
  let timer: NodeJS.Timeout | null = null
  let stopping = false

  const stop = (signal: string) => {
    stopping = true
    if (timer !== null) clearTimeout(timer)
    log(`Received ${signal}, stopping`)
  }
  process.once('SIGTERM', () => stop('SIGTERM'))
  process.once('SIGINT', () => stop('SIGINT'))

  const schedule = (delayMs: number) => {
    if (stopping) return
    const at = new Date(Date.now() + delayMs)
    log(`Next backup at ${at.toISOString()}`)
    timer = setTimeout(run, delayMs)
  }

  const run = () => {
    timer = null
    if (stopping) return
    const started = Date.now()
    try {
      const backupPath = createSqliteBackup({ sourcePath: config.dbPath, outputDir, keep })
      log(`Backup created and checked in ${Math.round((Date.now() - started) / 1_000)} s: ${backupPath}`)
      schedule(msUntilNextRun(new Date(), time))
    } catch (error) {
      log(`Backup failed: ${error instanceof Error ? error.message : String(error)}`)
      schedule(RETRY_AFTER_FAILURE_MS)
    }
  }

  log(
    `Database ${path.resolve(config.dbPath)}, copies in ${outputDir}, keeping ${keep}, ` +
      `daily at ${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')} local time`,
  )
  if (backupOverdue(latestBackupAt(outputDir), new Date())) {
    log('No backup from the last 24 hours, backing up now')
    run()
  } else {
    schedule(msUntilNextRun(new Date(), time))
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
