/**
 * Generate the killfeed name index from a local War Thunder installation.
 * node --import tsx src/analysis/scout-feed-catalog.ts <game-directory>
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { writeFileAtomic } from '../atomic-file.js'
import { normalizedFeedLabel, SCOUT_FEED_CATALOG_PATH, type ScoutFeedCatalog } from '../scout/feed.js'
import { parseBlk, type BlkMap, type BlkValue } from '../wrpl/blk.js'
import { unpackVromfs, vromfsBlkNames } from '../wrpl/vromfs.js'
import { GAME_VERSION, vehicleBrOf } from '../wrpl/vehicle-ratings.js'
import { loadCachedVehicleDict } from '../wrpl/vehicles.js'

const locales = [['en', '<English>'], ['ru', '<Russian>']] as const
const cells = (row: string): string[] => [...row.trim().matchAll(/(?:^|;)"((?:[^"]|"")*)"(?=;|$)/gu)]
  .map(match => match[1]!.replace(/""/gu, '"'))
const block = (value: BlkValue | undefined): BlkMap | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value : null

async function main(gameDir: string): Promise<void> {
  const [languageArchive, gameArchive, vehicles, localVersion] = await Promise.all([
    readFile(path.join(gameDir, 'lang.vromfs.bin')),
    readFile(path.join(gameDir, 'aces.vromfs.bin')),
    loadCachedVehicleDict(),
    readFile(path.join(gameDir, 'version'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''
      throw error
    }),
  ])
  const version = localVersion.trim()
  const brOf = GAME_VERSION.test(version) ? vehicleBrOf(vehicles, Math.floor(Date.now() / 1_000), version) : vehicleBrOf(vehicles)
  const unitsCsv = unpackVromfs(languageArchive).find(file => file.name === 'lang/units.csv')
  if (!unitsCsv) throw new Error('The game language archive has no units.csv')
  const gameFiles = unpackVromfs(gameArchive)
  const names = vromfsBlkNames(gameFiles)
  const systems = new Map<string, string>()
  for (const file of gameFiles) {
    const parent = /^gamedata\/units\/tankmodels\/([^/]+_fcs)\.blk$/u.exec(file.name)?.[1]
    if (!parent || vehicles[parent]?.cls !== 'AA') continue
    const files = block(parseBlk(file.data, names)['supportPlanes'])?.['plane']
    const parts = Array.isArray(files) ? files : [files]
    for (const part of parts) {
      const model = block(part)?.['class']
      if (typeof model !== 'string' || !model.startsWith('tankModels/')) continue
      const child = model.slice('tankModels/'.length)
      const info = vehicles[child]
      const system = vehicles[parent]
      const rating = brOf(child)
      if (info?.cls !== 'AA' || info.country !== system.country || rating === undefined || rating !== brOf(parent)) continue
      const already = systems.get(child)
      if (already && already !== parent) throw new Error('A launcher is linked to two systems')
      systems.set(child, parent)
    }
  }

  const [header, ...rows] = unitsCsv.data.toString('utf8').replace(/^\uFEFF/u, '').split('\n')
  const columns = cells(header ?? '')
  const catalog: ScoutFeedCatalog = { en: {}, ru: {} }
  for (const [locale, header] of locales) {
    const index = columns.indexOf(header)
    if (index < 0) throw new Error('The game language archive has no ' + header + ' column')
    const entries = new Map<string, Set<string>>()
    for (const line of rows) {
      const model = /^"(.+)_(?:0|1|shop)";/u.exec(line)?.[1]
      if (!model || !vehicles[model] || vehicles[model].cls === '?') continue
      const label = normalizedFeedLabel(cells(line)[index] ?? '')
      if (!label) continue
      const options = entries.get(label) ?? new Set<string>()
      options.add(systems.get(model) ?? model)
      entries.set(label, options)
    }
    if (entries.size === 0) throw new Error('No killfeed labels could be generated for ' + locale)
    catalog[locale] = Object.fromEntries([...entries].map(([label, options]) => [label, [...options]]))
  }
  await writeFileAtomic(SCOUT_FEED_CATALOG_PATH, JSON.stringify(catalog))
  console.log('Wrote the killfeed name index for English and Russian')
}

if (!process.argv[2]) throw new Error('Supply a local War Thunder installation directory')
await main(process.argv[2])
