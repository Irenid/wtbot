import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { subscribeBattleLifecycle } from '../battle-lifecycle.js'
import { getIngestRuntime } from '../wrpl/ingest-runtime.js'
import { ReplayPartRequestError } from '../wrpl/replay-cache.js'
import { ParserServiceClient } from './service-client.js'
import { startParserRpcServer } from './service-rpc.js'
import { getWtTransportStatus, type ParserServiceStatus } from './service-status.js'
import { PlayerHttpError } from './sources/wt-player.js'

test('a profile request waits for the parser socket during startup', {
  skip: process.platform === 'win32',
}, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'wtbot-profile-parser-'))
  const socket = path.join(directory, 'parser.sock')
  const client = new ParserServiceClient(socket)
  let close: (() => Promise<void>) | undefined
  t.after(async () => {
    client.stop()
    await close?.()
    await rm(directory, { recursive: true, force: true })
  })

  const page = { html: '<div class="user-profile">Хвойник</div>', url: 'https://warthunder.com/ru/community/userinfo/' }
  const answer = client.fetchPlayerProfileHtml('Хвойник')
  const settled = answer.then(() => true, () => true)
  assert.equal(await Promise.race([settled, delay(50, false)]), false)

  const requested: unknown[] = []
  close = await startParserRpcServer(socket, async (action, nick) => {
    assert.equal(action, 'player-profile')
    requested.push(nick)
    if (nick === 'Blocked') throw new PlayerHttpError(403, 'The site returned a protection page')
    return { value: page }
  })
  assert.deepEqual(await answer, page)
  await assert.rejects(client.fetchPlayerProfileHtml('Blocked'), { name: 'PlayerHttpError', status: 403 })
  assert.deepEqual(requested, ['Хвойник', 'Blocked'])
})

test('the bot receives commit notices once and reconnects when the parser service returns', {
  skip: process.platform === 'win32',
}, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'wtbot-parser-'))
  const socket = path.join(directory, 'parser.sock')
  const client = new ParserServiceClient(socket)
  const received: string[] = []
  const unsubscribe = subscribeBattleLifecycle((event) => {
    if (event.kind === 'committed') received.push(event.sessionId)
  })
  let status: ParserServiceStatus = {
    instance: 'first',
    commits: [{ sequence: 1, sessionId: 'first-commit' }],
    ingest: getIngestRuntime(),
    wtTransport: getWtTransportStatus(),
  }
  const listen = () => startParserRpcServer(socket, async (action) => {
    if (action === 'status') return { value: status }
    if (action === 'replay-exists') throw new ReplayPartRequestError(410, 'Replay expired')
    throw new Error('Unexpected parser action')
  })
  let close = await listen()
  t.after(async () => {
    client.stop()
    unsubscribe()
    await close()
    await rm(directory, { recursive: true, force: true })
  })

  client.start()
  await until(() => received.length === 1)
  assert.equal(client.status()?.instance, 'first')
  await assert.rejects(client.partExists('https://replays.example.com/0000.wrpl', {}), { status: 410 })
  status.commits.push({ sequence: 2, sessionId: 'second-commit' })
  await until(() => received.length === 2)
  assert.deepEqual(received, ['first-commit', 'second-commit'])

  await close()
  await until(() => client.status() === null)
  await assert.rejects(client.partExists('https://replays.example.com/0000.wrpl', {}), { status: null })

  status = { ...status, instance: 'second', commits: [{ sequence: 1, sessionId: 'third-commit' }] }
  close = await listen()
  await until(() => received.length === 3)
  assert.equal(client.status()?.instance, 'second')
  assert.deepEqual(received, ['first-commit', 'second-commit', 'third-commit'])
})

async function until(ready: () => boolean): Promise<void> {
  const deadline = performance.now() + 5_000
  while (!ready() && performance.now() < deadline) await delay(20)
  assert.ok(ready(), 'Parser status did not arrive')
}
