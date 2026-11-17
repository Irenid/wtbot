import type { Frame, Page } from 'playwright-core'

interface ChallengeNode {
  nodeName: string
  backendNodeId: number
  attributes?: string[]
  children?: ChallengeNode[]
  shadowRoots?: ChallengeNode[]
}

function checkboxNode(root: ChallengeNode): ChallengeNode | undefined {
  const nodes = [root]
  while (nodes.length > 0) {
    const node = nodes.pop()!
    const attributes = node.attributes ?? []
    if (node.nodeName === 'INPUT') {
      for (let index = 0; index < attributes.length; index += 2) {
        if (attributes[index] === 'type' && attributes[index + 1] === 'checkbox') return node
      }
    }
    nodes.push(...(node.children ?? []), ...(node.shadowRoots ?? []))
  }
  return undefined
}

/** Click the actual checkbox, including widgets using a closed shadow root. */
export async function clickStatSharkChallenge(
  page: Page,
  attempted: Set<Frame>,
): Promise<boolean> {
  for (const frame of page.frames()) {
    if (attempted.has(frame) || frame.parentFrame() !== page.mainFrame()) continue
    if (!frame.url().startsWith('https://challenges.cloudflare.com/')) continue
    const address = new URL(frame.url())
    if (address.origin !== 'https://challenges.cloudflare.com'
      || !address.pathname.startsWith('/cdn-cgi/challenge-platform/')) continue
    const session = await page.context().newCDPSession(frame)
    try {
      const { root } = await session.send('DOM.getDocument', { depth: -1, pierce: true })
      const checkbox = checkboxNode(root)
      if (checkbox === undefined) continue
      const { object } = await session.send('DOM.resolveNode', { backendNodeId: checkbox.backendNodeId })
      if (object.objectId === undefined) continue
      const { result } = await session.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: `function () {
          const box = this.getBoundingClientRect();
          return { x: box.x, y: box.y, width: box.width, height: box.height,
            checked: this.checked, disabled: this.disabled };
        }`,
        returnByValue: true,
      })
      const box = result.value as {
        x: number; y: number; width: number; height: number; checked: boolean; disabled: boolean
      } | undefined
      if (box === undefined || box.checked || box.disabled || box.width <= 0 || box.height <= 0) continue
      const element = await frame.frameElement()
      const frameBox = await element.boundingBox()
      await element.dispose()
      if (frameBox === null || frameBox.width <= 0 || frameBox.height <= 0) continue
      const x = frameBox.x + box.x + box.width / 2
      const y = frameBox.y + box.y + box.height / 2
      if (!Number.isFinite(x) || !Number.isFinite(y)
        || x < frameBox.x || x > frameBox.x + frameBox.width
        || y < frameBox.y || y > frameBox.y + frameBox.height) continue
      attempted.add(frame)
      await page.mouse.click(x, y)
      return true
    } finally {
      await session.detach().catch(() => undefined)
    }
  }
  return false
}
