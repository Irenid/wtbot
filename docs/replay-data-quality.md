# Replay data quality

What replays can and cannot tell, and how complete the data is. Started as
notes in July 2026 (originally src/bot/my.md, since removed), checked against the code and the
production database on 2026-10-02: 41,550 battles since 2026-07-15. Data errors
found and how they were fixed — [database.md](database.md), "Data errors".

## Limits of the replays themselves

- **Trajectories use millisecond timestamps and centimetre resolution.**
  `thinPath` keeps a sample once 500 ms have passed or displacement reaches
  4 m in any direction. It keeps extra samples wherever time-based linear
  interpolation would miss a replay point by more than 10 cm in 3D.
  Coordinate rounding adds up to 0.87 cm of 3D error. These bounds apply at
  decoded replay timestamps.
  Stored metre-resolution trajectories need a fresh parse of the original
  replay to recover finer positions.
- **Capture ownership** is read from capture-zone reflection updates.
  `captures` records the replay timestamp, zone ID, map icon index when
  known, and the previous and new owner. Team `0` is neutral. Full-state
  packets establish the owner for subsequent updates. Heatmaps use the
  mission's zone geometry, with `events.zones` as a fallback.
- **Projectile impacts** are recorded when a hit or positive-damage packet
  identifies two different player accounts. Reports for the same projectile
  and target vehicle life count once. `projectileImpacts` includes a recent
  ground sync sample for supported tank layouts when available. Hull angles
  are in world coordinates and turret angles are relative to the hull.
  Recorded weapon-sync paths cover missiles, rockets, bombs and torpedoes
  where the projectile matches the target in time and space. Ordinary gun
  shells can have a hit record without a sampled flight path.
- **Damage notifications** still record critical and severe damage and fire
  in `damage`. The impact list describes the hit reports and does not sum
  damage over the battle.
- **Chat** suits linking tactics to time; publishing it follows a separate
  privacy policy.
- **The winner** comes only from the battle events: the Replay API item has no
  outcome field. `team_won = 0` means "winner unknown", not a loss.
- **`battle_players.squad_id`** is a team marker (4096/4097), not a squad:
  squad analytics are impossible.

## Spawn, damage and capture telemetry

- `spawns` records the simulation time in milliseconds, world position,
  orientation quaternion and initial velocity of a player's vehicle. Spawn
  messages with a valid spawn point distinguish new spawns from resets.
  Each spawn may also have a `loadout` from the same ECS entity generation.
  It records the preset, the weapon slots with their named ammunition and
  raw counts, and the game IDs in the weapon and flight-model modification
  lists. Custom presets can also name the preset on each pylon. Skin and
  camouflage are available when the replay supplies a readable storage
  field. The spawn point, its slot, airborne flag and raw spawn counter
  describe the MPI spawn record.
  An empty modification list means the replay reported no entries in that list.
  An absent loadout means there is no decoded configuration for that spawn.
  Use the configuration as evidence for that specific spawn.
  [WRPL ECS storage fields](https://furro404.github.io/WT_KNOWLEDGE_DOCS/03-replays/#24b-spawns-ecs-messages-and-damage-state)
- `moduleEvents` records module destruction and restoration, including the
  restored HP fraction. Part IDs are specific to the game data.
  `repairEvents` records the available toolkits, delay and remaining repair
  time in seconds. Repeated states are coalesced per ECS entity generation.
- `ammunition` records the first observed and changed counts by weapon and
  ammunition index. Ground sync counts take precedence for a vehicle. When
  those are absent, weapon rearm messages supply the counts they report.
- `captureProgress` records the signed capture meter (−100 for team 1 and
  +100 for team 2 at completion), the capturing team and the zone's ID.
  Samples include the map icon index when available and mark full snapshots.

## Extended server replay telemetry

`battle_events.events_blob.telemetry` is a versioned section in new parses.
Every time in an event row is in milliseconds from replay start, unless the
field explicitly uses seconds or the simulation tick.

- Team tickets and team score come from team reflection objects. Personal
  score and counters come from player reflection objects. Duplicate states
  are coalesced. Ticket behaviour was checked in Domination. The result and
  winner still use the established results and awards sources.
- Awards carry the recorded player slot and the account known for that slot
  at the event. A credited capture is linked to a replicated
  zone only when one zone matches the team and time window.
- Unit detections carry both typed MPI object IDs. Account and vehicle are
  attached only when a matching ECS entity is available. Lifecycle messages
  keep complete entity IDs, including the generation. Support UAV owners
  come from replicated player ownership. The ground heatmap uses this link
  when the drone's stored track has the matching entity ID.
- Target marks, map markers, artillery impact effects, weather states,
  aircraft spawn-state messages, reload signals and sampled camera and RPM
  values retain their separate wire meanings. Position-only markers and
  artillery effects can have unknown authors.
- Impacts retain the first positive damage report in game units when
  available. A visual report can arrive first and later acquire its damage.
  Shot-related ECS signals and tracked store endpoints are separate
  observations. Coverage varies by weapon and gaps do not establish misses.
- Ground weapon-state changes record selected and loaded ammo indices and
  the raw last-shot and ready values. Ground orientation and velocity are
  sampled at most once per two seconds per entity. Aircraft and RPM are
  sampled at most once per second, camera at most once per two seconds.
  Aircraft orientation and sensor values retain the observed packed IDs.
- Match context keeps the recorded game build, wire-format version, selected
  mission settings, and additional results and lineup ranks. Lineup ranks
  describe the submitted roster. The recorded spawn identifies what played.
- Coverage records decoder error counts and the streams that hit collection
  limits. In historical blobs the entire telemetry section can be absent.
  Detailed damage-model deltas and unclassified packets require independent
  validation. [WRPL packets](https://furro404.github.io/WT_KNOWLEDGE_DOCS/03-replays/#24b-spawns-ecs-messages-and-damage-state)

Read a battle by session key from an existing database. The command opens it
read-only. Add `--events` for full telemetry and weapon and capture records.

```bash
npm run replay:telemetry -- <database> <session-id> [--events]
```

## What is stored where

- Capture transitions, projectile impacts and the telemetry above are
  optional fields in `battle_events.events_blob`. Existing battles gain
  these fields when the original `.wrpl` parts are parsed again.
- `slot`, `title` and `auto_squad` are `battle_players` columns since
  2026-07-22. For older battles the repair pass of 2026-10-02 filled `slot`
  and `title` from the events blob (where the event knows them); `auto_squad`
  is not in the blob, so ~110k July rows keep `NULL` for good.
- `game_version` is written to `battles` and read when a battle is rebuilt
  from the database (`src/wrpl/battle-data.ts`).
- A chat message's channel is checked on write (`battle_chat.channel_valid`).
  Channels outside 0–3 in older data turned out to be a parser error: the
  message string length is a varint but was read as one byte, so in messages
  longer than 127 bytes the channel came from the middle of the text (fixed on
  2026-10-02). 308 such messages keep a lost tail and `channel_valid = 0`: the
  replays are gone from the CDN.

## Results-BLK against the events

An audit of 2026-10-02 compared every `battle_players` row with its slot's
tracks, kills and damage in the decoded events blob (42,332 battles, 677,634
rows, on a copy). wtbot errors, fixed by `src/wrpl/player-events.ts` (ingest
and repair pass v2, migration v19 — `database.md`):

- **Vehicles.** Results list the lineup (matchingInfo `crafts_info`, ~3.8
  vehicles), not what was driven: 46.2% of spawned players never drove the
  lineup's first vehicle (38.5% a different class), so the Discord
  composition and flags were wrong in 94% of team rows and player vehicle
  statistics counted whole lineups. Now `played_vehicles` holds the unit tracks
  in spawn order and `vehicle` is its first. One battle without tracks
  (16 rows) keeps the lineup; 1,156 rows drove nothing (684 players, 472 bots).
- **Bot slots.** The game hands the slot of a squadron-battle player who did
  not load in to a `coop/Bot…` slot (negative userId) and credits its kills
  and score to the player's row (kills agree in 507 of 510 pairs; the bot
  keeps its deaths). wtbot showed the player as disconnected and credited the
  log, heatmaps and scene to the bot. 511 pairs (`bot_user_id`); a team with
  two slotless players or two bot slots stays unpaired — 4 such players have
  kills and keep the disconnect mark.
- **The AI in the player's own slot** (2026-10-12). The game may also hand
  the AI the slot of a player who failed to load and name the results row
  after the bot (`coop/Bot…`) on the player's own userId; the Replay API item
  shows a random bot name, the ECS slot the player's nick. The battle image
  hid every `coop/` row, so the team lost a row: 853 of 109,552 teams, and
  from 18:24 UTC on 2026-10-12 (players failing to load Test Site-2271 and
  Fire arc) up to 7 of a team's 8. Of the 856 such rows by 18:25 UTC 64%
  never spawned, the rest drove a rank I tank. `slot_nick` (v22,
  `database.md`) keeps the nick.
- **Team kills.** Results `teamKills` is non-zero in 57 rows (mostly drone
  kills); the kill feed has 8,225 teammate kills, now counted from it (a bot
  slot's go to its player).
- **Team 0.** 58 players who never loaded in got team 0 (the site drew a
  phantom "Team 0" card) while `squad_id` keeps the marker 4096/4097: all got
  their team back, 56 of them played by a bot.

Game-side, not errors:

- **Squadron tag missing** (check of 2026-10-08: 49,666 battles, 795,063
  rows). 6,207 rows of real players (0.8%, in 11% of battles, a steady
  0.4–1.5% a day since July) have no tag in the replay itself: results-BLK
  `clanTag` and the ECS slot's are both empty, while for 80,458 tagged
  teammates the two always agree. 216 players: 72 never have a tag, the rest
  lose it by session (between a player's battles more than 2 h apart it comes
  or goes in 16.5% of cases, within 30 min in 0.55%: likely set at login). They
  are members: 98.7% have PSR readings under the team's tag; the stored
  rosters list them a median 80 days after joining. In 18 teams one player
  carried the squadron's old decoration (`=5XC=` beside `┺5XC┻`). The site
  showed them without a tag, the image's PSR column a dash (readings are
  looked up by tag), and the enemy average, chat and squadron statistics
  left them out. Every such team has all real players on the marker
  4096/4097 (99,310 of 99,332 teams; the other 22 have no untagged player),
  with one core among its tags: `src/wrpl/squadron-tags.ts` gives them the
  team's most frequent tag at ingest, and migration v21 filled 6,159 rows in
  5,416 battles. Rows with a tag: 99.2% → 99.9%; empty remain the bots and
  48 rows of 6 teams without any tag.
- score 0 — 2.6% of rows, all explained: idle, a team-kill penalty, never
  spawned, bot;
- results freeze once the battle is decided: kills in the last ~5 s of the
  replay are missing from the results 92% of the time;
- scout-drone kills count as air kills (50,322);
- the game credits more kills than enemy deaths in 1,625 team-battles.

## Completeness

| Metric | July 2026, sample | 2026-10-02, whole database |
|---|---:|---:|
| Battles without a winner (`team_won = 0`) | 56 | 11 |
| Battles without `status` | 53 | 4 |
| Battles without `mission_settings` | 7 | 7 |
| Players marked disconnected | 172 | 888 of 665,115 |
| Players with a clan tag | 99.2% | 99.2% |
| Kills with both positions | 97.3% | 97.5% |
| Kills without `victim_id` | 10.5% | 9.4% |
| Kills without `weapon` | 5.2% | 5.5% |

Of the 11 battles without a winner, the 5 July ones have no parts on the CDN
any more, the 5 fresh ones got no winner from a second parse — the replay
itself has none; one more battle ran out of time without an outcome. Without
`status`: three battles played to the time limit (~25 minutes) and one
seven-minute July battle. Without `mission_settings`: battles of the first
parser version (15–17 July). Disconnected players have no vehicle list in the
battle results: they left or never appeared (547 have no slot either); those
who scored points were played by a bot slot (176 of 181 on 2026-10-02,
previous section). A kill without `victim_id` has a non-player victim (scout
drones, AA guns).

## What is reliable

Team and clan win rates; players' kills/assists/deaths/score (a bot-played
slot's are the bot's); driven vehicles (`played_vehicles`) and vehicle
efficiency; team kills from the kill feed; player participation and
disconnect rate; the kill graph by userId and time; kill positions and distances between
participants; ground and air heatmaps filtered by `userId != ''`; matching
battle statistics with clan rating snapshots; parser and ingest quality
control by how complete IDs, positions and errors are. With caveats — damage,
trajectories and chat (limits above).

## Collection check of 2026-10-01

- **Incomplete replays.** The Replay API lists ~2% of battles before they end:
  such an item's `partsCount` and `endTime` are early. Parsing without the last
  parts takes the intermediate results from part 0001: ~95 s,
  `battles.status` NULL, no winner. Example: the item lists 12 parts, the CDN
  has 16; 12 parts give 95 s without a winner, 16 — 711 s and a winner. Since
  2026-10-01 ingest probes the CDN for missing parts; migrations v12–v14
  requeued truncated battles. Ingest requires a battle-end packet in the
  same part as the final results. A battle that runs out of time may have
  no status (example: 25 minutes, timePlayed 1513 s versus 1509 s in the
  item). The duration still provides a consistency check in that case. The
  July "53 battles without status" in the table above probably have the same origin; it cannot be
  checked, the parts are gone from the CDN.
- **Gap 2026-08-02 … 2026-09-23.** No battles for these days: the bot was not
  running, and parts live on the CDN for ~2 weeks. The first three weeks of
  season 62 (from 2026-09-01) are missing from the dataset. So a clan that
  played only then (season leader AVR, 2,545 battles, official statistics
  unchanged since 2026-09-29) has no battles on the site.
- **The official clan rating history** starts on 2026-09-29, so the clan
  page's "30 days" delta appears no earlier than 2026-10-29; the `/clans` list
  shows the 24 h change instead.
- **Leaderboard text** (region, slogan, rewards) came HTML-escaped with game
  markup (`&lt;color=#…&gt;`). Since 2026-10-01 it is cleaned on collection;
  rows of clans that dropped out of the crawls keep the old text, but the site
  does not show them.
