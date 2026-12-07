# Ingest, WRPL Decoders & Media Contracts (`src/wrpl/`, `src/tactical-map/`)

Deep references: [docs/wt-access.md](../../docs/wt-access.md) (tail probing &
bot slots), [docs/bot-and-site.md](../../docs/bot-and-site.md) (media & `data/`
layout), [docs/replay-data-quality.md](../../docs/replay-data-quality.md),
[docs/tactical-maps.md](../../docs/tactical-maps.md),
[docs/performance.md](../../docs/performance.md),
[docs/database.md](../../docs/database.md).

- **Ingest pipeline**: CDN downloads (`PAUSE_MS`) → worker `parse-battle` →
  archive final WRPL parts by session in `data/replays/` →
  serialized `persist-ingested-battle` (single tx; PASSIVE checkpoint every 32
  commits / 60 s + shutdown) → drop old `data/battles/` → emit sync `committed`.
  Only ingest writes battles; every parse passes
  `listedUserIdsFromItem`. `player-events.ts` + `fillSquadronTags` derive
  ground truth; winner always comes from events/DB, never results-BLK.
- **Events blob**: binary columnar v3 + zstd-13 (`events-codec.ts`, verified
  round-trip with zstd-JSON fallback); always read via `decodeEventsPayload` /
  `decodeEventsBlob`.
- **Untrusted binary input** (`.wrpl`, BLK, VROMFS, DxP2, ECS, Oodle): validate
  lengths, counts, offsets and ranges before arithmetic/allocation (TypeScript
  `!` is not a runtime guard); never remove bounds checks; enforce
  `decompression-limits.ts` and worker timeouts; run
  `npm run verify:benchmark-corpus` after parser changes.
- **Game patch breaks**: corrupt part framing/decompression is rejected,
  evicted and retried; unknown ECS construct prefix with no valid construct
  fails the replay; an isolated corrupt entity logs to `events.errors` while
  remaining entities still parse. Silent break symptom: `kill_count = 0` +
  empty trajectories while `battle_players` has kills. Add new game versions to
  `benchmarks/replay-corpus.json`.
- **Media, scenes & tactical maps**:
  - Bump `BATTLE_MEDIA_VERSION` (`battle-media.ts`), `BATTLE_SCENE_VERSION`
    (`battle-scene-core.ts`) or `TACTICAL_MAP_VERSION` (`tactical-map/spec.ts`)
    on visual changes.
  - Validate mission paths against `MISSION_PATTERN` before filesystem access.
  - Resvg receives `symbols_skyquake.ttf` only (`clanFontFiles`) — never
    `map-icons.ttf` (remaps digits/letters to icons).
  - `*-meta.json` is the commit marker in `data/battles/`. Rerun
    `npm run maps:build` after game patches or map-drawing changes.
