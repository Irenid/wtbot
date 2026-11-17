# Game assets: 2.61.0.11

Checked on 2026-11-12 against the installed Steam client
(`content/pkg_main.ver`: `2.61.0.11`). The bot reads copied archives through
the read-only `data/wt-game` Docker mount; updating Steam alone does not
update those copies.

## Refreshed data

- All six `TACTICAL_MAP_SOURCES` and the optional HQ texture pack were
  replaced from the client, preserving relative paths and modification
  times. SHA-256 checks confirm each copy matches its source.
- `data/fonts/symbols_skyquake.ttf`: 188,776 bytes, updated glyphs. The map
  label font is unchanged. The manually captured `map-icons.ttf` is retained.
- `data/unit-icons`: 3,307 silhouettes decoded from the client's DDSx files;
  1,210 newly cached. Among the 2,097 existing icons, six silhouettes changed
  and 13 changed size; the others differ only in decoder interpolation
  rounding. The 164 dictionary IDs without a local silhouette are mostly
  event, test or killstreak variants; none had a cached icon to replace.
- `data/weapons.json`: 1,151 classifications from the client's rocketgun
  definitions and previously cached IDs; 523 added, existing classifications
  unchanged.
- `data/missions`: 4,878 mission and template documents decoded from
  `mis.vromfs.bin`, using the hashed names of `fetchMissionRaw`. All 3,501
  referenced import paths resolve. Existing documents include changed
  geometry in American Valley, Finland and Ireland, and updated airfield
  radar imports. These differences compare stale datamine caches with the
  current client; Finland and Ireland already match the backed-up 2.59 client.
  Unused legacy basename caches are retained.

The 3,471-entry vehicle dictionary matches the client's names, classes,
nations and operator flags exactly. All 97 atlas flags extract successfully,
including the ten research-tree nations. The ECS dictionary matches upstream
`wrpl-inspector` revision `e291e3c926fbf0f445d73b29d0f19af21842a27b` and the
existing CI pin: SHA-256
`2a9da38ae92731414fcde247b41a7f0199d7248d44f321e20e14fe99f2b32b75`.

The wt-tools manifest and all 160 available cached mode snapshots are
byte-identical to their sources. Three cached missing modes remain absent
from the manifest. Manually captured level images are retained.

## The two reworked maps

The [official changelog](https://warthunder.com/en/game/changelog/current/1915)
names Sun City and American Desert and explicitly includes updated tank
mini-maps for both. The
[development article](https://warthunder.com/en/news/10292-development-updated-sun-city-and-american-desert-and-improved-weather-settings-en)
describes the new buildings, rocks, vegetation and roads, while retaining
the familiar routes. Sun City's urban environment now extends along the
coastline into the aircraft area; its new destructible details do not open
routes through buildings.

Decoded texture comparison uses the previous copied client **2.59.0.59**
(VRFx version headers, archives dated 2026-10-08), not the immediately
preceding minor patch. Its results against 2.61.0.11:

| Map | Internal level | Tank texture, base / HQ | Air texture |
|---|---|---|---|
| Sun City | `avg_israel` | Both replaced, still 1024² / 2048² | Unchanged |
| American Desert | `avg_american_valley` | Both replaced, still 1024² / 2048² | Both base and HQ replaced |

The HQ tank textures differ at 99.989% and 99.901% of RGB pixels,
respectively. This measures texture colour changes. Their rendered game
models were compared at **every balance level 0–50**, for all four stored
Domination/Conquest missions per map, ground and air: 816 comparisons,
1,632 model builds, no errors.

- Both maps retain their capture zones, ground spawn positions, view, grid,
  and playable/kill bounds.
- Sun City's map geometry is unchanged.
- American Desert's tank texture world rectangle changes from
  `[0,4096]²` to `[1024,3072]²`. Keeping the old level configuration would
  misalign the new texture with trajectories and markers.
- American Desert's `t1_killarea` and hardcore variant move from
  `(2620.48, 120.45, 1446.48)` to `(2455.77, 52.37, 1439.84)`: about 165 m
  horizontally. In realistic maps this moves team B's detection outline;
  air map geometry is unchanged.

Across the texture packs, 14 base entries change (including thumbnails) and
five HQ entries change. Additional differences include Archipelago and
Falklands air textures, and Kamchatka and South Eastern City air textures
moving from base 1024² / HQ 2048² to base 4096² with empty HQ entries. The
existing texture selector correctly uses the larger base textures. These
are differences from the older copied client, not all attributed to the
latest minor patch.

The mission archive has 31 added, eight removed and 2,240 changed documents;
2,072 changes are only path/string casing. Grid-step tables are unchanged.
The broader rendering sweep found changes in American Desert's five modes
and its train template; standalone helicopter templates have the same
missing-level failures before and after.

Both maps were explicitly rendered for all four cache buckets (0, 20, 21,
26), both perspectives and ground/air views: **128 successful renders**.
Their runtime cache was then populated with **64 ground maps at 1400 px
and 32 air specs**, using the new source hashes. Older cached files were
retained. Existing rendered battle images still follow the media/scene
version rules below.

## Compatibility checks

`maps:build` built all 194 stored missions with the updated client, for both
ground and air maps: zero failures at balance level 32, team A, 1,400 px.
This checks decoding and rendering; it is not a new comparison against
in-game screenshots. Runtime map hashes already include the game files'
sizes and modification times. Media version 64, scene version 12 and map
version 9 renew artifacts for the refreshed assets and detailed air views.

Air composition now blends the registered higher-density ground texture
before drawing its own overlays. The distant air texture retains the
resolution supplied by the game. All 194 ground PNGs remain byte-identical
to the initial asset refresh; all 194 air maps also render successfully.
World registration, edge fading, fallback and the bounded texture cache have
16 regression tests. Source density and rendering details are in
`docs/tactical-maps.md`.

The fixed replay corpus now includes a 2.61.0.11 server replay (container
101421): 16 players, 11 kills, 43 trajectories including nine air units,
winner determined, no chat. Its Replay API roster and game version travel
with the corpus input. All seven corpus scenarios pass without parser
changes. Recoverable warnings for unsupported fortification entities also
occur in 2.59; decoder bounds remain unchanged.

Final offline validation: `npm run verify` (665 tests, zero failures, all
seven corpus scenarios and smoke checks), `npm run build`,
`npm run verify:workers:dist`, and `git diff --check` passed. Live transport,
player-stat checks and the ingest soak were not run.

Existing processes can retain extracted flags and other in-memory assets.
Applying the new media and scene versions requires deploying the changed
code under the normal deployment procedure; copying assets does not restart
the bot or modify its database.
