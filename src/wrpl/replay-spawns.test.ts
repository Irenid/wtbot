import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EcsObject, EntityManager, type EcsEntity } from './ecs.js'
import { ReplaySpawnParser } from './replay-spawns.js'

// F030 ground spawn from the large-ground-only corpus case.
const GROUND_SPAWN = Buffer.from(
  'ff0f81881130f04200fe1f0000f14185c36644b2e624403d5a85c41a7c0b3aa8397ebf06d7473ac0baf0bd0000000000000000000000001101000000000000000000000000000000009be44c9200',
  'hex',
)
const SPAWN_ENTITY_INDEX = 273
const SPAWN_ENTITY_ID = (1 << 22) | SPAWN_ENTITY_INDEX

function trackedTank(model: string, userId: string): EcsEntity {
  const data = new EcsObject()
  data.add('uid', 45)
  data.add('unit__className', model)
  data.add('userId', userId)
  return { template: 'tank+player_unit', data }
}

const describe = ({ data }: EcsEntity) => ({
  userId: String(data.get('userId')),
  model: String(data.get('unit__className')),
})

test('records the spawn time, pose and loadout of the exact entity', () => {
  const entities = new EntityManager()
  const tank = trackedTank('tankModels/jp_type_74_c', '123')
  tank.vehicleLoadout = {
    preset: 'tank_weapon_preset_default',
    weapons: [{ launcher: '', bullet: '105mm_jp_type_75_HE', count: 12 }],
    weaponModifications: ['tank_tool_kit'],
    flightModelModifications: ['new_tank_engine'],
  }
  entities.addEntity(SPAWN_ENTITY_ID, tank)
  const parser = new ReplaySpawnParser(entities, describe)
  const movingSpawn = Buffer.from(GROUND_SPAWN)
  const velocity = [12.5, -2.25, 0.125]
  // The fixture's velocity field begins at byte 43.
  for (const [index, value] of velocity.entries()) movingSpawn.writeFloatLE(value, 43 + 4 * index)
  parser.parse(movingSpawn, 30_163)
  parser.parse(movingSpawn, 30_164)

  assert.deepEqual(parser.finish(), [{
    time: 30_125,
    entityId: SPAWN_ENTITY_ID,
    userId: '123',
    model: 'tankModels/jp_type_74_c',
    position: [923.0549926757812, 2.57658052444458, -1066.8199462890625],
    orientation: [0.0005320921773090959, -0.9930672645568848, 0.0007623288547620177, -0.11754369735717773],
    velocity,
    spawnPoint: 4,
    spawnSlot: 0,
    airborne: false,
    spawnCounter: 17,
    loadout: tank.vehicleLoadout,
  }])
})

test('does not assign an old generation spawn to the replacement unit', () => {
  const entities = new EntityManager()
  const replacementId = (2 << 22) | SPAWN_ENTITY_INDEX
  entities.addEntity(SPAWN_ENTITY_ID, trackedTank('tankModels/jp_type_74_c', '123'))
  entities.addEntity(replacementId, trackedTank('tankModels/us_m18', '456'))
  const parser = new ReplaySpawnParser(entities, describe)
  parser.parse(GROUND_SPAWN, 30_163)
  assert.deepEqual(parser.finish(), [])

  const replacement = Buffer.from(GROUND_SPAWN)
  replacement[2] = 0x82 // Generation 2 in the extended ID.
  parser.parse(replacement, 30_163)
  assert.equal(parser.finish()[0]?.entityId, replacementId)
  assert.equal(parser.finish()[0]?.userId, '456')
})
