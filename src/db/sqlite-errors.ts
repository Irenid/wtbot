export function isSqliteWriteContention(error: unknown): boolean {
  if (!(error instanceof Error) || !('errcode' in error) || typeof error.errcode !== 'number') return false
  const primaryCode = error.errcode & 0xff
  return primaryCode === 5 || primaryCode === 6 // SQLITE_BUSY or SQLITE_LOCKED, including extended codes
}
