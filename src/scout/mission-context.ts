/** The replay's exact mission path, display title, and level. */
export interface ScoutMissionCandidate {
  mission: string
  title: string
  level: string
}

type MissionMode = 'air domination' | 'domination' | 'conquest' | 'battle'

const MODES: Readonly<Record<string, MissionMode>> = {
  'air domination': 'air domination',
  'воздушное превосходство': 'air domination',
  domination: 'domination',
  превосходство: 'domination',
  conquest: 'conquest',
  захват: 'conquest',
  battle: 'battle',
  сражение: 'battle',
}

// Ground-locations EN and RU labels from lang/missions_versus.csv and
// lang/missions_locations.csv. Keep official variant labels separate.
const RUSSIAN_LOCATIONS: Readonly<Record<string, string>> = {
  'Abandoned Factory': 'Заброшенный завод',
  'Abandoned Town': 'Заброшенный город',
  'Advance to the Rhine': 'Переправа через Рейн',
  Alaska: 'Аляска',
  'American Desert': 'Американская пустыня',
  'Aral Sea': 'Аральское море',
  Arctic: 'Арктика',
  'Arctic. Pier': 'Арктика. Причал',
  'Arctic. Polar Base': 'Арктика. Полярная база',
  Ardennes: 'Арденны',
  'Ardennes (winter)': 'Арденны (зима)',
  'Ash River': 'Пепельная река',
  Attica: 'Аттика',
  'Battle of Hürtgen Forest': 'Хюртгенский лес',
  Berlin: 'Берлин',
  Breslau: 'Бреслау',
  Campania: 'Кампания',
  'Cargo port': 'Морской терминал',
  Carpathians: 'Карпаты',
  'Darwin Hill': 'Дарвинский холм',
  'Eastern Europe': 'Восточная Европа',
  'European Province': 'Европейская провинция',
  'Fields of Poland': 'Поля Польши',
  Finland: 'Финляндия',
  'Fire Arc': 'Огненная дуга',
  Flanders: 'Фландрия',
  'Frozen Pass': 'Ледяной перевал',
  Fulda: 'Фульда',
  'Iberian Castle': 'Иберийская крепость',
  Japan: 'Япония',
  Jungle: 'Джунгли',
  Karelia: 'Карелия',
  Kuban: 'Кубань',
  'Maginot Line': 'Линия Мажино',
  'Middle East': 'Ближний Восток',
  Mozdok: 'Моздок',
  Normandy: 'Нормандия',
  'North Holland': 'Северная Голландия',
  Poland: 'Польша',
  'Port Novorossiysk': 'Порт Новороссийск',
  Pradesh: 'Прадеш',
  'Red Desert': 'Красные пески',
  'Sands of Sinai': 'Пески Синая',
  'Second battle of El Alamein': 'Второе сражение за Эль-Аламейн',
  'Seversk-13': 'Северск-13',
  'Seversk-13 (winter)': 'Северск-13 (зима)',
  Sinai: 'Синай',
  Spaceport: 'Космодром',
  Stalingrad: 'Сталинград',
  'Sun City': 'Солнечный город',
  Sweden: 'Швеция',
  'Test Site-2271': 'Испытательный полигон-2271',
  Tunisia: 'Тунис',
  Vietnam: 'Вьетнам',
  'White Rock Fortress': 'Крепость «Белая скала»',
}

const GAME_MODE = /^(?:[\[(]\s*)?(?:(?:realistic|arcade|simulator|simulation)(?: battles?)?|hardcore|реалистичные бои|аркадные бои|симуляторные бои)(?=$|[\s\],:–—-])\s*[\])]?[\s,.:–—-]*/iu
const OCR_GAME_MODE = /^[\p{L}]{5,20}\s+(?:бои|battles?)\s*[,. :]\s*(?=[\[(])/iu
const NO_RESPAWN = /\s*[\[({|]?\s*(?:no respawns?|without respawns?|без возрождений)(?=$|[\s\p{P}|]).*$/iu
const MODE_PREFIX = /^(?:[\[({|]\s*)?(air domination|domination|conquest|battle|воздушное превосходство|превосходство|захват|сражение)(?=$|[\s\])}|#№])(?:\s*(?:[#№]|no\.?|n[°º])\s*(\d{1,2})|\s+(\d{1,2})(?=\s*[\])}|]))?\s*[\])}|]?\s*[:–—-]?\s*/iu

interface MissionTitle {
  location: string
  mode: MissionMode | null
  variant: number | null
}

function normalizedLocation(value: string): string {
  return value.normalize('NFKD').replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC')
    .toLowerCase().replace(/ё/gu, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}

const RUSSIAN_TO_ENGLISH = new Map(Object.entries(RUSSIAN_LOCATIONS)
  .map(([en, ru]) => [normalizedLocation(ru), normalizedLocation(en)]))
const TRANSLATED_LOCATIONS = new Set(RUSSIAN_TO_ENGLISH.values())

function locationKey(value: string): string {
  const key = normalizedLocation(value)
  return RUSSIAN_TO_ENGLISH.get(key) ?? key
}

function missionText(value: string): string {
  return value.normalize('NFKC').trim().replace(GAME_MODE, '').replace(OCR_GAME_MODE, '').replace(NO_RESPAWN, '').trim()
}

function parseMissionTitle(value: string): MissionTitle {
  const title = missionText(value)
  const location = locationKey(title)
  // A bare map name can start with a mode word, as in Battle of Hürtgen Forest.
  if (TRANSLATED_LOCATIONS.has(location)) return { location, mode: null, variant: null }
  const prefix = MODE_PREFIX.exec(title)
  const variant = prefix?.[2] ?? prefix?.[3]
  return {
    location: locationKey(title.slice(prefix?.[0].length ?? 0)),
    mode: prefix ? MODES[prefix[1]!.toLowerCase()] ?? null : null,
    variant: variant === undefined ? null : Number(variant),
  }
}

/** Keep only a mission-shaped OCR header, without the game type or UI suffix. */
export function scoutMissionHeader(line: string): string | null {
  if (line.length > 220) return null
  const title = missionText(line)
  const { location, mode } = parseMissionTitle(title)
  return mode && location ? title : null
}

function candidateTitle(candidate: ScoutMissionCandidate): MissionTitle {
  const title = parseMissionTitle(candidate.title)
  const path = /_(?:(\d+)_(?=dom))?(dom|conq|bttl)(\d*)\.blk$/iu.exec(candidate.mission)
  const marker = path?.[2]?.toLowerCase()
  const pathMode = marker === 'dom' ? 'domination' : marker === 'conq' ? 'conquest' : marker === 'bttl' ? 'battle' : null
  const pathVariant = path?.[1] || path?.[3]
  const basename = /(?:^|[/\\])(?:avg_)?([^/\\]+?)(?:\.bin|\.blk)?$/iu.exec(candidate.level)?.[1] ?? candidate.level
  return {
    location: title.location || locationKey(basename),
    mode: title.mode ?? pathMode,
    variant: title.variant ?? ((!title.mode || title.mode === pathMode) && pathVariant ? Number(pathVariant) : null),
  }
}

/** Match only known location labels. Keep every compatible variant when the header omits its number. */
export function matchingScoutMissions<T extends ScoutMissionCandidate>(lines: readonly string[], missions: readonly T[]): T[] {
  const candidates = missions.map(entry => ({ entry, ...candidateTitle(entry) }))
  let result: T[] | null = null
  for (const line of lines) {
    if (line.length > 220) continue
    const title = parseMissionTitle(line)
    if (!title.location) continue
    const family = candidates.filter(candidate => candidate.location === title.location ||
      (title.location === 'arctic' && candidate.location.startsWith('arctic ')))
    if (family.length === 0) continue
    const compatible = new Set(family.filter(candidate => (!title.mode || candidate.mode === title.mode) &&
      (title.variant === null || candidate.variant === title.variant)).map(candidate => candidate.entry.mission))
    result = (result ?? missions).filter(entry => compatible.delete(entry.mission))
    if (result.length === 0) break
  }
  return result ?? []
}
