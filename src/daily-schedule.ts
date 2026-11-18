export const NIGHTLY_WORK_TIME = { hour: 1, minute: 30 } as const

/** Next occurrence of a wall-clock time in the process timezone. */
export function nextDailyRun(now: Date, time: Readonly<{ hour: number; minute: number }>): Date {
  const next = new Date(now)
  next.setHours(time.hour, time.minute, 0, 0)
  if (next.getTime() <= now.getTime()) {
    next.setDate(next.getDate() + 1)
    next.setHours(time.hour, time.minute, 0, 0)
  }
  return next
}
