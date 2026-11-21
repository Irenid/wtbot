/** A specific downloaded replay part failed validation. */
export class InvalidReplayPartError extends Error {
  constructor(readonly partNumber: number, message: string, options?: ErrorOptions) {
    super(`WRPL part ${partNumber}: ${message}`, options)
    this.name = 'InvalidReplayPartError'
  }
}

/** The part identity is shared by the full header parser and the download cache. */
export function readReplayPartIdentity(data: Buffer): { sessionId: bigint; partNumber: number } {
  if (data.length < 741) throw new Error('Truncated WRPL part identity')
  return { sessionId: data.readBigUInt64LE(732), partNumber: data.readUInt8(740) }
}
