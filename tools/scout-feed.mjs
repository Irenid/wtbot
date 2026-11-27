#!/usr/bin/env node

import { createHash } from 'node:crypto'
import { lstat, open, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const GAME_URL = 'http://127.0.0.1:8111'
const CAPTURE_MS = 165_000
const IMAGE_MAX_AGE_MS = 60_000
const MAP_MAX_AGE_MS = 30_000
const MAP_CAPTURE_MS = 4_000
const REQUEST_TIMEOUT_MS = 2_000
const MAX_RESPONSE_BYTES = 256 * 1024
const MAX_IMAGE_BYTES = 25 * 1024 * 1024
const MAX_EXPORT_BYTES = 128 * 1024
const MAX_LINES = 256
const MAX_LINE_LENGTH = 512
const MAX_MAP_COORDINATE = 1_000_000
const MAX_MAP_ZONES = 32
const MAX_MAP_SPAWNS = 384
const USAGE = 'Usage: node tools/scout-feed.mjs <Tab.png|jpg> [ru|en] [--map-only] [--setup-decision uuid]'

async function readImage(file) {
  const ext = path.extname(file).toLowerCase()
  if (ext !== '.png' && ext !== '.jpg' && ext !== '.jpeg') {
    throw new Error('Choose a fresh PNG or JPEG scoreboard screenshot')
  }
  const image = await open(file, 'r')
  try {
    const before = await image.stat()
    if (!before.isFile() || before.size === 0 || before.size > MAX_IMAGE_BYTES) {
      throw new Error('The screenshot must be a file of at most 25 MiB')
    }
    const capturedAt = Math.trunc(before.mtimeMs)
    if (capturedAt > Date.now() || Date.now() - capturedAt > IMAGE_MAX_AGE_MS) {
      throw new Error('Start the collector within a minute of taking the screenshot')
    }
    const hash = createHash('sha256')
    let bytes = 0
    for await (const chunk of image.createReadStream({ end: before.size - 1, autoClose: false })) {
      hash.update(chunk)
      bytes += chunk.length
    }
    const after = await image.stat()
    if (bytes !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new Error('The screenshot changed while it was being read')
    }
    return { imageSha256: hash.digest('hex'), capturedAt }
  } finally {
    await image.close()
  }
}

async function readGame(route, deadline, stop) {
  const timeLeft = Math.ceil(deadline - performance.now())
  if (timeLeft <= 0) throw new Error('The collection window ended')
  const signal = AbortSignal.any([stop, AbortSignal.timeout(Math.min(timeLeft, REQUEST_TIMEOUT_MS))])
  const response = await fetch(GAME_URL + route, { method: 'GET', redirect: 'error', signal })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error('The local game interface did not answer')
  }
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    await response.body.cancel()
    throw new Error('The local game response exceeded the size limit')
  }
  const chunks = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.byteLength
    if (bytes > MAX_RESPONSE_BYTES) throw new Error('The local game response exceeded the size limit')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'))
  } catch {
    throw new Error('The local game sent an invalid JSON response')
  }
}

function pair(value, low, high) {
  return Array.isArray(value) && value.length === 2
    && value.every(part => typeof part === 'number' && part >= low && part <= high)
}

function mapGeometry(info) {
  if (info?.valid !== true || !Number.isSafeInteger(info.map_generation) || info.map_generation < 0
    || ![info.map_min, info.map_max, info.grid_zero].every(value => pair(value, -MAX_MAP_COORDINATE, MAX_MAP_COORDINATE))
    || ![info.grid_size, info.grid_steps].every(value => pair(value, Number.MIN_VALUE, 2 * MAX_MAP_COORDINATE))) return null
  const [x0, z0] = info.map_min
  const [x1, z1] = info.map_max
  if (x0 >= x1 || z0 >= z1) return null
  const [zeroX, zeroZ] = info.grid_zero
  const [sizeX, sizeZ] = info.grid_size
  const [stepX, stepZ] = info.grid_steps
  return { generation: info.map_generation, bounds: { x0, z0, x1, z1 }, grid: { zeroX, zeroZ, sizeX, sizeZ, stepX, stepZ } }
}

function worldPoint(x, y, bounds) {
  if (!pair([x, y], 0, 1)) return null
  return { x: x === 1 ? bounds.x1 : bounds.x0 + (bounds.x1 - bounds.x0) * x,
    z: y === 1 ? bounds.z0 : bounds.z1 - (bounds.z1 - bounds.z0) * y }
}

const SPAWN_KINDS = new Map([
  ['respawn_base_tank', 'tank'],
  ['respawn_base_fighter', 'fighter'],
  ['respawn_base_helicopter', 'helicopter'],
  ['airfield', 'airfield'],
])

function spawnSide(value) {
  const color = typeof value === 'string' ? value.toLowerCase() : ''
  // The game has used both palettes in captures from this interface.
  if (color === '#174dff' || color === '#17ffff') return 'friendly'
  if (color === '#fa0c00' || color === '#fa0000') return 'enemy'
  return 'unknown'
}

function mapMarkers(objects, bounds) {
  if (!Array.isArray(objects)) throw new Error('The local game sent invalid map markers')
  const zones = []
  const spawns = []
  for (const object of objects) {
    if (object?.type === 'capture_zone') {
      const point = worldPoint(object.x, object.y, bounds)
      const candidate = typeof object.zone_label === 'string' ? object.zone_label.toUpperCase() : ''
      if (point) zones.push({ label: /^[A-Z0-9]$/u.test(candidate) ? candidate : null, ...point })
      continue
    }
    const kind = SPAWN_KINDS.get(object?.type)
    if (!kind) continue
    let point
    if (kind === 'airfield') {
      const start = worldPoint(object.sx, object.sy, bounds)
      const end = worldPoint(object.ex, object.ey, bounds)
      if (start && end) point = { x: (start.x + end.x) / 2, z: (start.z + end.z) / 2 }
    } else {
      point = worldPoint(object.x, object.y, bounds)
    }
    if (point) spawns.push({ kind, side: spawnSide(object.color), ...point })
  }
  if (zones.length > MAX_MAP_ZONES || spawns.length > MAX_MAP_SPAWNS) throw new Error('The local map has too many markers')
  return { zones, spawns }
}

async function readRunningMap(deadline, stop) {
  const [mission, map] = await Promise.all([
    readGame('/mission.json', deadline, stop),
    readGame('/map_info.json', deadline, stop),
  ])
  return mission?.status === 'running' ? mapGeometry(map) : null
}

async function collectMap(imageAt, startedAt, stop) {
  if (startedAt - imageAt > MAP_MAX_AGE_MS) throw new Error('Start the map capture within 30 seconds of taking the screenshot')
  const deadline = performance.now() + MAP_CAPTURE_MS
  const before = await readRunningMap(deadline, stop)
  if (!before) throw new Error('The local map is not ready. Capture Tab while the battle map is loaded.')
  const objects = await readGame('/map_obj.json', deadline, stop)
  const capturedAt = Date.now()
  const after = await readRunningMap(deadline, stop)
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('The local map changed during the capture')
  if (capturedAt < startedAt || capturedAt - imageAt > MAP_MAX_AGE_MS) {
    throw new Error('Take a fresh screenshot before capturing the map')
  }
  return { capturedAt, ...before, ...mapMarkers(objects, before.bounds) }
}

function damageEntries(feed) {
  if (!Array.isArray(feed?.damage)) throw new Error('The local game sent an invalid damage feed')
  const rows = new Map()
  for (const row of feed.damage) {
    if (!Number.isSafeInteger(row?.id) || row.id < 0 || !Number.isFinite(row.time) || typeof row.msg !== 'string') {
      throw new Error('The local game sent an invalid damage entry')
    }
    const previous = rows.get(row.id)
    if (previous && (previous.time !== row.time || previous.msg !== row.msg)) {
      throw new Error('The damage feed sequence changed')
    }
    rows.set(row.id, row)
  }
  return [...rows.values()].sort((a, b) => a.id - b.id)
}

async function sample(deadline, stop) {
  const mission = '/mission.json'
  if ((await readGame(mission, deadline, stop))?.status !== 'running') return null
  // Read from zero so a reset is visible even when it falls below the last ID.
  const rows = damageEntries(await readGame('/hudmsg?lastEvt=0&lastDmg=0', deadline, stop))
  if ((await readGame(mission, deadline, stop))?.status !== 'running') return null
  return rows
}

function since(rows, cursor) {
  if (cursor === undefined) return rows
  const anchor = rows.findIndex((row) => row.id === cursor.id)
  const row = rows[anchor]
  if (!row || row.time !== cursor.time || row.msg !== cursor.msg) {
    throw new Error('The damage feed lost its previous position')
  }
  return rows.slice(anchor + 1)
}

async function collect(image, locale, mapOnly, stop) {
  const startedAt = Date.now()
  if (startedAt < image.capturedAt || startedAt - image.capturedAt > IMAGE_MAX_AGE_MS) {
    throw new Error('Start the collector within a minute of taking the screenshot')
  }
  const deadline = performance.now() + CAPTURE_MS
  const feed = { version: 1, locale, ...image, startedAt, endedAt: startedAt, lines: [] }
  const localMap = collectMap(image.capturedAt, startedAt, stop)
  if (mapOnly) {
    feed.map = await localMap
    feed.endedAt = Math.max(feed.map.capturedAt, Date.now())
    return feed
  }
  const [baseline, map] = await Promise.all([sample(deadline, stop), localMap.catch(() => undefined)])
  if (baseline === null) throw new Error('Start the collector during a battle')
  if (map) feed.map = map
  // Using a full-size timestamp keeps the byte count an upper bound.
  let bytes = Buffer.byteLength(JSON.stringify({ ...feed, endedAt: Number.MAX_SAFE_INTEGER }))
  let cursor = baseline.at(-1)
  console.log('Collecting the local damage feed. Press Ctrl+C to save early.')
  try {
    let full = false
    while (!full && !stop.aborted && performance.now() < deadline) {
      await wait(Math.min(1000, Math.max(0, deadline - performance.now())), undefined, { signal: stop })
      if (performance.now() >= deadline) break
      const rows = await sample(deadline, stop)
      if (rows === null) break
      const next = since(rows, cursor)
      // Check the complete batch before committing any of its lines.
      if (next.some((row, i) => row.time < (next[i - 1] ?? cursor ?? row).time)) {
        throw new Error('The damage feed clock reset')
      }
      for (const row of next) {
        const line = row.msg.trim()
        if (!line.length || line.length > MAX_LINE_LENGTH || /[\r\n\x00]/u.test(line)) continue
        const size = Buffer.byteLength(JSON.stringify(line)) + Number(feed.lines.length > 0)
        if (feed.lines.length >= MAX_LINES || bytes + size > MAX_EXPORT_BYTES) {
          full = true
          break
        }
        feed.lines.push(line)
        bytes += size
      }
      cursor = rows.at(-1) ?? cursor
    }
  } catch {
    if (!stop.aborted && performance.now() < deadline) {
      console.warn('The local feed stopped. Saving the lines already collected.')
    }
  }
  feed.endedAt = Math.max(startedAt, map?.capturedAt ?? 0, Math.min(Date.now(), startedAt + CAPTURE_MS))
  return feed
}

async function run() {
  const { values, positionals } = parseArgs({ allowPositionals: true,
    options: { 'map-only': { type: 'boolean' }, 'setup-decision': { type: 'string' }, help: { type: 'boolean', short: 'h' } } })
  const [file, locale = 'ru', unexpected] = positionals
  if (values.help) {
    console.log(USAGE)
    return
  }
  const setupDecisionId = values['setup-decision']
  if (!file || unexpected !== undefined || (locale !== 'ru' && locale !== 'en')
    || (setupDecisionId !== undefined && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(setupDecisionId))) throw new Error(USAGE)
  const ext = path.extname(file)
  const target = path.join(path.dirname(file), path.basename(file, ext) + '.scout-feed.json')
  try {
    await lstat(target)
    throw new Error('An export already exists next to this screenshot')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const image = await readImage(file)
  const controller = new AbortController()
  process.once('SIGINT', () => controller.abort())
  const feed = await collect({ ...image, ...(setupDecisionId ? { setupDecisionId } : {}) }, locale, values['map-only'] === true, controller.signal)
  await writeFile(target, JSON.stringify(feed), { flag: 'wx', mode: 0o600 })
  console.log(`Saved ${feed.lines.length} lines${feed.map ? ' and map context' : ''} to ${target}`)
}

try {
  await run()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
