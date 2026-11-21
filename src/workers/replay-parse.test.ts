import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parseWrplHeader } from '../wrpl/replay.js'
import { closeWorkerPool, runWorkerTask, transferableBuffer } from './pool.js'

test('the worker reports which cached replay part failed decoding', async () => {
  const directory = 'benchmarks/fixtures/replays/2b315cb70032e95f'
  const first = readFileSync(`${directory}/0000.wrpl`)
  const last = readFileSync(`${directory}/0005.wrpl`)
  const offset = 1234 + parseWrplHeader(first).settingsBlkSize
  first.fill(0, offset, offset + 8)
  const parts = [first, last].map(transferableBuffer)
  const ecsHashesJson = JSON.stringify({
    components: { '1': 'int' },
    dataComponents: {
      '1': { name: 'uid', comp: '1' },
      '2': { name: 'unit__className', comp: '1' },
      '3': { name: 'unit__playerId', comp: '1' },
    },
  })
  try {
    await assert.rejects(runWorkerTask({
      kind: 'parse-battle',
      input: { parts, realNames: [], meta: {}, ecsHashesJson },
    }, { transferList: parts }), { name: 'InvalidReplayPartError', partNumber: 0 })
  } finally {
    await closeWorkerPool()
  }
})
