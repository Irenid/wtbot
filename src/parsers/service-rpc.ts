import { once } from 'node:events'
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises'
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'
import path from 'node:path'
import { Readable } from 'node:stream'
import { readResponseJson } from '../http-response.js'

const MAX_REQUEST_BYTES = 64 * 1024
const MAX_ERROR_BYTES = 8 * 1024
const MAX_WORK_REQUESTS = 24
const MAX_STATUS_REQUESTS = 2
const MAX_CONNECTIONS = 40
const REQUEST_READ_TIMEOUT_MS = 5_000
const RPC_TIMEOUT_MS = 120_000
const CLAN_CRAWL_TIMEOUT_MS = 300_000

export type ParserRpcReply = { value: unknown } | { body: Buffer; release: () => void }

export class ParserRpcError extends Error {
  constructor(
    message: string,
    readonly remoteName: string,
    readonly status: number | null | undefined = undefined,
    readonly retryAfterMs: number | undefined = undefined,
    readonly code: string | undefined = undefined,
  ) {
    super(message)
    this.name = 'ParserRpcError'
  }
}

class InvalidRequest extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'InvalidRequest'
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value) ?? 'null')
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length })
  response.end(body)
}

function sendError(response: ServerResponse, error: unknown): void {
  const detail = error instanceof Error ? error : new Error('Parser request failed')
  const status = 'status' in detail ? detail.status : undefined
  const rawCode = 'code' in detail && typeof detail.code === 'string' ? detail.code.slice(0, 96) : undefined
  sendJson(response, detail instanceof InvalidRequest ? detail.status : 500, {
    error: {
      name: detail.name.slice(0, 128),
      message: detail.message.slice(0, 1_000),
      status: status === null ? null : finite(status),
      retryAfterMs: 'retryAfterMs' in detail ? finite(detail.retryAfterMs) : undefined,
      code: rawCode,
    },
  })
}

async function readCall(message: IncomingMessage): Promise<{ action: string; input: unknown }> {
  if (message.method !== 'POST' || message.url !== '/') throw new InvalidRequest(405, 'Expected POST /')
  if (Number(message.headers['content-length']) > MAX_REQUEST_BYTES) {
    throw new InvalidRequest(413, 'Parser request is too large')
  }
  const chunks: Buffer[] = []
  let length = 0
  // Keep the socket open long enough to answer an oversized request with 413.
  for await (const chunk of message.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    length += chunk.length
    if (length > MAX_REQUEST_BYTES) throw new InvalidRequest(413, 'Parser request is too large')
    chunks.push(chunk)
  }
  let value: unknown
  try {
    value = JSON.parse(Buffer.concat(chunks, length).toString('utf8'))
  } catch {
    throw new InvalidRequest(400, 'Expected a JSON parser request')
  }
  if (!record(value)) throw new InvalidRequest(400, 'Expected a parser action')
  const action = value['action']
  if (typeof action !== 'string' || action.length > 64 || action.trim() === '') {
    throw new InvalidRequest(400, 'Expected a parser action')
  }
  return { action, input: value['input'] }
}

/** The caller holds the parser process lock for this socket. */
export async function startParserRpcServer(
  socketPath: string,
  handle: (action: string, input: unknown, signal: AbortSignal) => Promise<ParserRpcReply>,
): Promise<() => Promise<void>> {
  await mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 })
  const existing = await lstat(socketPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
  if (existing && !existing.isSocket()) throw new Error('Parser socket path already contains another file')
  if (existing) await unlink(socketPath)

  const active = new Set<AbortController>()
  const running = { work: 0, status: 0 }
  let accepting = false
  let closing: Promise<void> | undefined
  const server = createServer({
    headersTimeout: REQUEST_READ_TIMEOUT_MS,
    connectionsCheckingInterval: 1_000,
    keepAliveTimeout: 1_000,
  }, (message, response) => {
    void serve(message, response).catch(() => { response.destroy() })
  })
  server.maxConnections = MAX_CONNECTIONS
  server.on('connection', (socket) => {
    if (!accepting) socket.destroy()
  })

  function close(): Promise<void> {
    if (closing) return closing
    accepting = false
    closing = new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
    for (const controller of active) controller.abort(new Error('Parser service is stopping'))
    server.closeAllConnections()
    return closing
  }

  async function serve(message: IncomingMessage, response: ServerResponse): Promise<void> {
    const controller = new AbortController()
    active.add(controller)
    response.setHeader('Connection', 'close')
    const done = Promise.withResolvers<void>()
    const abort = (reason: Error): void => {
      controller.abort(reason)
      response.destroy()
    }
    const readTimer = setTimeout(() => abort(new Error('Parser request body timed out')), REQUEST_READ_TIMEOUT_MS)
    let callTimer: ReturnType<typeof setTimeout> | undefined
    const settled = (): void => {
      clearTimeout(readTimer)
      clearTimeout(callTimer)
      active.delete(controller)
      if (!response.writableFinished) controller.abort(new Error('Parser RPC client disconnected'))
      done.resolve()
    }
    response.once('finish', settled)
    response.once('close', settled)
    response.once('error', () => { response.destroy() })

    let slot: keyof typeof running | undefined
    let release: (() => void) | undefined
    try {
      const { action, input } = await readCall(message)
      clearTimeout(readTimer)
      controller.signal.throwIfAborted()
      const lane = action === 'status' ? 'status' : 'work'
      if (running[lane] >= (lane === 'status' ? MAX_STATUS_REQUESTS : MAX_WORK_REQUESTS)) {
        throw new InvalidRequest(503, 'Parser service is busy')
      }
      running[lane] += 1
      slot = lane
      callTimer = setTimeout(
        () => abort(new Error('Parser request timed out')),
        action === 'clan-crawl' ? CLAN_CRAWL_TIMEOUT_MS : RPC_TIMEOUT_MS,
      )
      const reply = await handle(action, input, controller.signal)
      if ('body' in reply) release = reply.release
      if (controller.signal.aborted || response.destroyed) return
      if ('body' in reply) {
        response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': reply.body.length })
        response.end(reply.body)
      } else {
        sendJson(response, 200, reply.value)
      }
    } catch (error) {
      if (!response.destroyed && !response.headersSent && !controller.signal.aborted) {
        message.resume()
        sendError(response, error)
      } else {
        response.destroy()
      }
    } finally {
      await done.promise
      if (slot) running[slot] -= 1
      release?.()
    }
  }

  const listening = once(server, 'listening')
  server.listen(socketPath)
  await listening
  try {
    await chmod(socketPath, 0o600)
    accepting = true
  } catch (error) {
    await close().catch(() => undefined)
    throw error
  }
  return close
}

export async function callParserRpc(
  socketPath: string,
  action: string,
  input: unknown,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Response> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? RPC_TIMEOUT_MS)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  signal.throwIfAborted()
  const payload = Buffer.from(JSON.stringify({ action, input: input ?? null }))
  if (payload.length > MAX_REQUEST_BYTES) throw new RangeError('Parser request is too large')

  const incoming = await new Promise<IncomingMessage>((resolve, reject) => {
    // Keep the signal on the request after headers arrive to cancel an unfinished body.
    const outgoing = request({
      socketPath,
      method: 'POST',
      path: '/',
      agent: false,
      signal,
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
    }, resolve)
    outgoing.once('error', reject)
    outgoing.end(payload)
  })

  const status = incoming.statusCode ?? 500
  const headers = new Headers()
  for (const key of ['content-type', 'content-length']) {
    const value = incoming.headers[key]
    if (typeof value === 'string') headers.set(key, value)
  }
  const body = Readable.toWeb(incoming, {
    strategy: { highWaterMark: incoming.readableHighWaterMark, size: (chunk: Buffer) => chunk.length },
  }) as ReadableStream<Uint8Array>
  const response = new Response(body, { status, headers })
  if (response.ok) return response

  const payloadError: unknown = await readResponseJson<unknown>(response, MAX_ERROR_BYTES, 'Parser RPC error')
    .catch(() => {
      signal.throwIfAborted()
      return null
    })
  const failure = record(payloadError) ? payloadError['error'] : undefined
  if (!record(failure) || typeof failure['name'] !== 'string' || typeof failure['message'] !== 'string') {
    throw new ParserRpcError(`Parser service returned HTTP ${status}`, 'ParserRpcProtocolError', status)
  }
  const remoteStatus = failure['status']
  const remoteCode = typeof failure['code'] === 'string' ? failure['code'] : undefined
  throw new ParserRpcError(
    failure['message'],
    failure['name'],
    remoteStatus === null ? null : finite(remoteStatus),
    finite(failure['retryAfterMs']),
    remoteCode,
  )
}
