import assert from 'node:assert/strict'
import test from 'node:test'
import type { Page, Response } from 'playwright-core'
import { fetchStatSharkBundle, StatSharkClientError } from './statshark-client.js'

function browserFixture(
  hang: 'navigation' | 'body' | null,
  challenge?: { origin?: string; stuck?: boolean; checked?: boolean; hidden?: boolean },
) {
  let closed = false
  let challenged = challenge !== undefined
  let clicks = 0
  let detached = 0
  let listener: ((response: Response) => void) | undefined
  const respond = () => {
    for (const path of [
      'stat/MakeStatRequestById/123', 'stat/GetVehicleHistoryById/123',
      'stat/GetLeaderboardHistoryById/123', 'misc/getVehicleinfo',
    ]) {
      listener?.({
        url: () => `https://statshark.net/api/${path}`,
        status: () => 200,
        body: async () => hang === 'body'
          ? new Promise<Buffer>(() => undefined)
          : Buffer.from('{}'),
      } as unknown as Response)
    }
  }
  const mainFrame = {}
  const frame = {
    url: () => `${challenge?.origin ?? 'https://challenges.cloudflare.com'}/cdn-cgi/challenge-platform/widget`,
    parentFrame: () => mainFrame,
    frameElement: async () => ({
      boundingBox: async () => ({ x: 44, y: 304, width: 300, height: 65 }),
      dispose: async () => undefined,
    }),
  }
  const page = {
    route: async () => undefined,
    unroute: async () => undefined,
    on: (_: string, handler: typeof listener) => { listener = handler },
    off: () => { listener = undefined },
    close: async () => { closed = true },
    evaluate: async () => true,
    title: async () => challenged ? 'Just a moment...' : 'Player statistics',
    frames: () => [frame],
    mainFrame: () => mainFrame,
    context: () => ({
      newCDPSession: async () => ({
        send: async (method: string) => {
          if (method === 'DOM.getDocument') return {
            root: { nodeName: '#document', backendNodeId: 1, children: [{
              nodeName: 'DIV', backendNodeId: 2, shadowRoots: [{
                nodeName: '#document-fragment', backendNodeId: 3, children: [{
                  nodeName: 'INPUT', backendNodeId: 4, attributes: ['type', 'checkbox'],
                }],
              }],
            }] },
          }
          if (method === 'DOM.resolveNode') return { object: { objectId: 'checkbox' } }
          if (method === 'Runtime.callFunctionOn') return { result: { value: {
            x: 9, y: 21, width: challenge?.hidden ? 0 : 24, height: 24,
            checked: challenge?.checked ?? false, disabled: false,
          } } }
          return {}
        },
        detach: async () => { detached += 1 },
      }),
    }),
    mouse: { click: async (x: number, y: number) => {
      assert.deepEqual({ x, y }, { x: 65, y: 337 })
      clicks += 1
      if (!challenge?.stuck) {
        challenged = false
        respond()
      }
    } },
    waitForTimeout: async () => { await new Promise((resolve) => setTimeout(resolve, 1)) },
    goto: async () => {
      if (hang === 'navigation') return new Promise<never>(() => undefined)
      if (!challenged) respond()
      return { headers: () => challenged ? { 'cf-mitigated': 'challenge' } : {} }
    },
  } as unknown as Page
  return { page, closed: () => closed, clicks: () => clicks, detached: () => detached }
}

for (const hang of ['navigation', 'body'] as const) {
  test(`StatShark bounds stalled ${hang} and closes the tab`, async () => {
    const fixture = browserFixture(hang)
    await assert.rejects(fetchStatSharkBundle('123', {
      timeoutMs: hang === 'body' ? 1_700 : 30,
      withPage: async (work) => work(fixture.page),
    }), (error: unknown) => error instanceof StatSharkClientError && /timed out/.test(error.message))
    assert.equal(fixture.closed(), true)
  })
}

test('StatShark keeps a successful tab reusable and clears its deadline', async () => {
  const fixture = browserFixture(null)
  const bundle = await fetchStatSharkBundle('123', {
    timeoutMs: 100,
    withPage: async (work) => work(fixture.page),
  })
  assert.deepEqual(bundle.profile, {})
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(fixture.closed(), false)
  assert.equal(fixture.clicks(), 0)
})

test('StatShark clicks the Cloudflare checkbox and loads all endpoints after clearance', async () => {
  const fixture = browserFixture(null, {})
  const bundle = await fetchStatSharkBundle('123', {
    timeoutMs: 500,
    withPage: async (work) => work(fixture.page),
  })
  assert.deepEqual(bundle.profile, {})
  assert.deepEqual(bundle.vehicleHistory, {})
  assert.deepEqual(bundle.leaderboardHistory, {})
  assert.deepEqual(bundle.vehicleInfo, {})
  assert.equal(fixture.clicks(), 1)
  assert.equal(fixture.detached(), 1)
  assert.equal(fixture.closed(), false)
})

for (const [name, challenge, clicks] of [
  ['stalled verification', { stuck: true }, 1],
  ['foreign iframe', { origin: 'https://untrusted.example' }, 0],
  ['checked checkbox', { checked: true }, 0],
  ['hidden checkbox', { hidden: true }, 0],
] as const) {
  test(`StatShark bounds ${name} despite a stored application token`, async () => {
    const fixture = browserFixture(null, challenge)
    await assert.rejects(fetchStatSharkBundle('123', {
      timeoutMs: 100,
      withPage: async (work) => work(fixture.page),
    }), StatSharkClientError)
    assert.equal(fixture.clicks(), clicks)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(fixture.clicks(), clicks)
  })
}
