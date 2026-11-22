import { mapConcurrent } from '../concurrency.js'
import { GAME_VERSION, importVehicleRatingArchive, readVehicleRatingArchive } from '../wrpl/vehicle-ratings.js'
import { readDatamineVehicleRatings } from '../wrpl/vehicles.js'

const args = process.argv.slice(2)
const importing = args[0] === '--archive'
const file = importing ? args[1] : undefined
const versions = importing ? args.slice(2) : args
if ((importing && !file) || (!file && !versions.length) || versions.some(version => !GAME_VERSION.test(version))) {
  throw new Error('Usage: npm run vehicles:backfill -- [--archive FILE] [CLIENT_VERSION ...]')
}
const archive = file ? await readVehicleRatingArchive(file) : {}
const missing = [...new Set(versions)].filter(version => !Object.hasOwn(archive, version))
// Each wpcost is tens of MiB. Keep downloads and parsing bounded independently of CPU count.
const downloaded = await mapConcurrent(missing, 2, readDatamineVehicleRatings)
const count = await importVehicleRatingArchive(Object.assign({}, archive, ...downloaded))
console.log(`[vehicles] Saved Ground RB ratings for ${count} client versions`)
