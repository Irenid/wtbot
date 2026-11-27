import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

export function setupTrainingWorkerUrl(moduleUrl: string): URL {
  const url = new URL(moduleUrl)
  // Match the pool's explicit source registration on Node releases with incomplete TS worker hooks.
  if (!/\.[cm]?ts$/i.test(fileURLToPath(url))) return url
  return new URL(`data:text/javascript,${encodeURIComponent(
    `import { register } from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))};`
    + `register();await import(${JSON.stringify(url.href)})`,
  )}`)
}

export async function runSetupTrainingWorker<Result>(url: URL, work: object, maxOldGenerationSizeMb = 192): Promise<Result> {
  const worker = new Worker(url, { workerData: work, execArgv: [], resourceLimits: { maxOldGenerationSizeMb } })
  try {
    return await new Promise<Result>((resolve, reject) => {
      worker.once('message', resolve)
      worker.once('messageerror', reject)
      worker.once('error', reject)
      worker.once('exit', code => reject(new Error(`Setup training worker exited before returning a result (${code})`)))
    })
  } finally {
    await worker.terminate()
  }
}

export function setupSharedArray<T>(
  type: { new (buffer: SharedArrayBuffer): T; readonly BYTES_PER_ELEMENT: number }, size: number,
): T {
  return new type(new SharedArrayBuffer(size * type.BYTES_PER_ELEMENT))
}
