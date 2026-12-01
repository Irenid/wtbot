import assert from 'node:assert/strict'
import { once } from 'node:events'
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { callParserRpc, ParserRpcError, startParserRpcServer } from './service-rpc.js'

const unixOnly = { skip: process.platform === 'win32' && 'Requires a filesystem Unix socket' }

async function testSocket(context: TestContext): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'wtbot-rpc-'))
  context.after(() => rm(directory, { recursive: true, force: true }))
  return path.join(directory, 'parser.sock')
}

test('parser RPC uses a private socket and preserves JSON and domain errors', unixOnly, async (context) => {
  const socketPath = await testSocket(context)
  const stop = await startParserRpcServer(socketPath, async (action, input) => {
    if (action === 'fail') {
      throw Object.assign(new Error('Retry later'), {
        name: 'ReplayRequestError', status: 429, retryAfterMs: 1_500,
      })
    }
    if (action === 'network') throw Object.assign(new Error('Network is down'), { status: null })
    return { value: input }
  })
  context.after(stop)

  assert.equal((await lstat(socketPath)).mode & 0o777, 0o600)
  const result = await callParserRpc(socketPath, 'echo', { text: 'hello' })
  assert.deepEqual(await result.json(), { text: 'hello' })
  await assert.rejects(callParserRpc(socketPath, 'fail', null), (error: unknown) => {
    assert.ok(error instanceof ParserRpcError)
    assert.equal(error.remoteName, 'ReplayRequestError')
    assert.equal(error.message, 'Retry later')
    assert.equal(error.status, 429)
    assert.equal(error.retryAfterMs, 1_500)
    return true
  })
  await assert.rejects(callParserRpc(socketPath, 'network', null), { status: null })
  await stop()
  await assert.rejects(lstat(socketPath), { code: 'ENOENT' })
})

test('parser RPC rejects oversized input and protects regular files at the socket path', unixOnly, async (context) => {
  const socketPath = await testSocket(context)
  await writeFile(socketPath, 'keep')
  const handle = async () => ({ value: true })
  await assert.rejects(startParserRpcServer(socketPath, handle), /another file/)
  assert.equal(await readFile(socketPath, 'utf8'), 'keep')
  await rm(socketPath)

  const previousPath = path.join(path.dirname(socketPath), 'old.sock')
  const previous = createServer()
  previous.listen(previousPath)
  await once(previous, 'listening')
  await rename(previousPath, socketPath)
  await new Promise<void>((resolve) => previous.close(() => resolve()))
  assert.ok((await lstat(socketPath)).isSocket())

  const stop = await startParserRpcServer(socketPath, handle)
  context.after(stop)
  await assert.rejects(callParserRpc(socketPath, 'echo', 'x'.repeat(65_536)), RangeError)
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const outgoing = request({ socketPath, method: 'POST', path: '/', agent: false }, (response) => {
      response.resume()
      resolve(response.statusCode)
    })
    outgoing.once('error', reject)
    outgoing.write('x'.repeat(65_536))
    outgoing.end('x')
  })
  assert.equal(status, 413)
})

test('parser RPC reserves a status slot and aborts active work at shutdown', unixOnly, async (context) => {
  const socketPath = await testSocket(context)
  const filled = Promise.withResolvers<void>()
  let entered = 0
  let aborted = 0
  const stop = await startParserRpcServer(socketPath, async (action, _input, signal) => {
    if (action === 'status') return { value: entered }
    entered += 1
    if (entered === 24) filled.resolve()
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        aborted += 1
        reject(signal.reason)
      }, { once: true })
    })
  })
  context.after(stop)

  const clients = Array.from({ length: 24 }, () => callParserRpc(socketPath, 'work', null).catch((error: unknown) => error))
  await filled.promise
  await assert.rejects(callParserRpc(socketPath, 'work', null), { status: 503 })
  const status = await callParserRpc(socketPath, 'status', null)
  assert.equal(await status.json(), 24)
  await stop()
  assert.equal(aborted, 24)
  assert.ok((await Promise.all(clients)).every((client) => client instanceof Error))
})

test('parser RPC streams binary replies and releases them on success, cancellation, and timeout', unixOnly, async (context) => {
  const socketPath = await testSocket(context)
  const payload = Buffer.alloc(4 * 1024 * 1024, 42)
  const finished = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const stop = await startParserRpcServer(socketPath, async (action) => ({
    body: payload,
    release: () => finished.get(action)?.resolve(),
  }))
  context.after(stop)

  const success = Promise.withResolvers<void>()
  finished.set('read', success)
  const response = await callParserRpc(socketPath, 'read', null)
  assert.equal(response.headers.get('content-length'), String(payload.length))
  assert.equal(response.headers.get('content-type'), 'application/octet-stream')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload)
  await success.promise

  const cancelled = Promise.withResolvers<void>()
  finished.set('cancel', cancelled)
  const pending = await callParserRpc(socketPath, 'cancel', null)
  await pending.body?.cancel()
  await cancelled.promise

  const expired = Promise.withResolvers<void>()
  finished.set('expire', expired)
  const timed = await callParserRpc(socketPath, 'expire', null, { timeoutMs: 250 })
  await sleep(350)
  await assert.rejects(timed.arrayBuffer())
  await expired.promise
})

test('parser RPC releases a binary reply that arrives after the client aborts', unixOnly, async (context) => {
  const socketPath = await testSocket(context)
  const started = Promise.withResolvers<AbortSignal>()
  const finish = Promise.withResolvers<void>()
  const disconnected = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const stop = await startParserRpcServer(socketPath, async (_action, _input, signal) => {
    signal.addEventListener('abort', () => disconnected.resolve(), { once: true })
    started.resolve(signal)
    await finish.promise
    return { body: Buffer.from('late reply'), release: released.resolve }
  })
  context.after(stop)

  const controller = new AbortController()
  const response = callParserRpc(socketPath, 'wait', null, { signal: controller.signal })
  const serverSignal = await started.promise
  controller.abort()
  await assert.rejects(response, { name: 'AbortError' })
  await disconnected.promise
  assert.equal(serverSignal.aborted, true)
  finish.resolve()
  await released.promise
})
