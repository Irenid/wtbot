# Discord bot, website, media and player statistics contracts

Detailed subsystem specs referenced from [src/bot/AGENTS.md](../src/bot/AGENTS.md),
[src/scout/AGENTS.md](../src/scout/AGENTS.md), [src/wrpl/AGENTS.md](../src/wrpl/AGENTS.md)
and [src/web/AGENTS.md](../src/web/AGENTS.md). Read the relevant section before changing that subsystem.

## Media, tactical maps and `data/` layout

- Media builds from SQLite (CDN only if unstored); concurrent builds of one
  session coalesce and interactive requests raise priority.
- `buildBattleMediaKind()` + `render-media-kind` build one requested artifact
  (log, chat, heatmap); `buildBattleMedia()` + `render-media` build the full
  set for the `battle` CLI; 2× heatmaps are separate. Ground/air/team heatmaps
  reuse `PreparedHeatmapScene`; SVG builders are pure functions.
- **Cache version bumps** (bump whenever rendered output changes):
  `BATTLE_MEDIA_VERSION` (`battle-media.ts`, checked in `*-meta.json`),
  `BATTLE_SCENE_VERSION` (`battle-scene-core.ts`, `-scene-v<N>` filenames),
  `TACTICAL_MAP_VERSION` (`tactical-map/spec.ts`, cache hash; `pruneStaleMaps`
  cleans old hashes).
- **Tactical maps** ([tactical-maps.md](tactical-maps.md)): rendered from the
  game client (`src/tactical-map/`), with dashed spawn-detection zones. Air
  views blend the higher-density ground texture feathered at its edges. Both
  perspectives are built; the renderer selects by first ground positions
  (`map.team` → `map.png?team=`). Squadron battles force the airfield spawn
  (`SQUADRON_BATTLE_DESCRIPTOR`). Maps cache per `BALANCE_LEVEL_THRESHOLDS`
  bucket (a `[maps]` warning on rank mismatch indicates a new threshold); air
  specs cache only with texture installed. Mission paths must match
  `MISSION_PATTERN` before touching the filesystem; failed builds back off for
  `FAILURE_TTL_MS`. Without the client, fall back to the exact-mode wt-tools
  snapshot (`battleArea`), else local level map — never another mode's map.
  `/api/battles/:key/map.png` builds a game-client ground map on a miss, and
  serves snapshots only from disk.
- **Winner & anonymised names**: winner always comes from events/DB, never
  results-BLK; anonymised names resolve by `userId`, not only nickname.
- **Resvg font order (`src/workers/render-fonts.ts`)**: UI font without
  box-drawing glyphs (Linux: Noto Sans from `fonts-noto-core`; Windows: Segoe
  UI) → game font → scripts → symbols. Pass only `symbols_skyquake.ttf`
  (`clanFontFiles`); never include `map-icons.ttf` (family `indicators`), which
  maps digits and letters to icons.
- **`data/` layout**: `wtbot.db` (source of truth), `replays/<session-hex>/`
  (downloaded WRPL parts and completed replays), `battles/` (LRU up to
  `WT_BATTLE_CACHE_MB`, per revision & locale
  `<hex>-media-r<revision>-<kind>.<locale>.png`, `*-meta.json` published last
  as commit marker; eviction removes the whole session set;
  `WT_BATTLE_CACHE_ENABLED=false` skips reuse but still saves),
  `missions/`, `maps/`, `unit-icons/`, `fonts/`, `weapons.json`,
  `ecshashes.json`, `wt-vehicles.json` (rebuildable assets/indexes),
  `maps/game/` (rebuilt after game patches), `wt-game/` (Docker read-only game
  file copies; flags load once per process in `game-flags.ts`, falling back to
  built-in flags / no-flag `/scout` OCR if absent). `benchmarks/fixtures/replays/`
  holds the permanent WRPL corpus (recover missing parts from the Git commit
  recording their manifest hashes).
- **Original replay parts** live in `data/replays/<16-digit-session-hex>/` as
  numbered `0000.wrpl`, `0001.wrpl`, etc. Ingest writes `archive.json` with
  the verified part count before committing final battle results. The
  seven-day cache cleanup skips archived sessions. Bot code can call
  `findArchivedReplayParts(sessionId)` in `src/wrpl/replay-cache.ts` with a
  decimal battle session ID to get ordered absolute paths, or `null` if a
  complete replay is unavailable. The Docker bot and parser share this
  directory through the data mount. The offsite backup excludes `data/replays/`.

## Discord bot

- **Public-ready `/settings` (`src/bot/commands/settings.ts`)**: per-server
  battle-post channels (all squadrons or one; multiple rows for one channel
  still post a battle once), screenshot scout channels, and voice channels /
  categories (at most `MAX_GUILD_CHANNELS` each). Channels require the bot's
  `NEEDS` permissions; `ChannelDelete` and `GuildDelete` clean up rows. Always
  request `GuildMessages`, and `MessageContent` only when enabled on the app
  (requesting it without the intent fails login with 4014); messages are not
  cached.
- **`/settings stats set squadron: [category:]` (`src/bot/squadron-stats.ts`,
  `bot_state` `squadron-stats:<guildId>`)**: three voice channels display
  leaderboard place, member count and next playable max BR («🏆・…»). A 60 s
  tick (only with `WT_ANNOUNCE_ENABLED`) renames only when text changed, never
  to «–» on a lost reading, and waits `RENAME_GAP_SEC` (5 min) per channel
  (Discord rate limit: 2 renames / 10 min); deleting one channel removes all.
  Without a category they go to the top with `CLOSED` overwrites (everyone
  views, other bot-held permissions denied) while keeping View Channel +
  Connect for the bot itself (without Connect, Discord rejects renames with
  Missing Access). Inside a category they copy its overwrites.
- **`/settings platoons` & setup advice (`src/bot/platoons.ts`, `src/platoons/`,
  [platoons.md](platoons.md))**: edits one post in place (`channel` or lobby
  chat; re-sends at bottom if new messages arrived while voice is occupied;
  deletes after `EMPTY_KEEP_MS` = 10 min when empty). Never moves players,
  creates rooms or splits a full room. Worker `read-platoon-players` caches
  10 min per member and invalidates after a stored battle. When `channel`
  matches `WT_PLATOON_SETUP_CHANNEL`, the post recommends current-BR starting
  setups (`read-voice-setup`, `setup-neural-*.ts`, `setup-equipment-*.ts`),
  sharing models with the private bot-to-bot API (`POST /api/squadron-setup`,
  `/api/squadron-setup/decisions*`, `setup_decisions`, workers
  `read-squadron-setup`, `read-setup-match-context`, `train-setup-neural`).
  Posts only with `WT_ANNOUNCE_ENABLED`.
- **Access (`src/bot/access.ts`)**: Discord per-command permissions are the
  sole gate (defaults: Manage Server for `/settings`, `/language`,
  `/playerboard`; everyone for the rest, overridden via Server Settings →
  Integrations). No hardcoded role checks; managers act only on channels they
  can view. The bot reads but never writes command permissions; renaming a
  command wipes per-server overrides. Buttons follow channel visibility; the
  player board shows a voice channel only if every role seeing the board sees
  it too; `/stats` shows parser status to the application owner only.
- **Nickname formatting**: server nicknames and `/nicknames` belong to rulebot;
  wtbot neither requests `GuildMembers` nor edits nicknames.
- **Commands & i18n**: each slash command lives in `src/bot/commands/` and is
  registered in `index.ts`. `command-sync.ts` syncs guild commands per server
  with localizations whenever joined or the body hash (`bot_state`
  `commands:<guildId>`) changes, and removes global commands at start. All
  bot-facing copy lives in `src/i18n/` (`en` canonical, `BotText` type-checked
  across catalogs; length limits in `i18n.test.ts`). Public output uses guild
  locale (`/language` → `WT_BOT_LOCALE` → Discord guild locale → `en`);
  ephemeral replies & autocomplete use user locale if available, else guild.
  Redraws keep the original post's language; `/language` redraws only the
  player board. Internal errors never reach Discord; `/stats` parser summaries
  stay English operator text.
- **`/battle`, PSR column & announcer**:
  - `/battle` and the announcer share `renderBattlePost()`; `battle:*` buttons
    route in `src/bot/index.ts` (ephemeral replies). Post updates run in order
    (ratings → winner → unknown-tag lookup via `queueBattlePostUpdates` → PSR
    recheck) in bounded queues (`MAX_WINNER_UPDATES`, `MAX_WINNER_UPDATE_BYTES`,
    `MAX_POST_RECHECKS`, `MAX_POST_RECHECK_BYTES`); `/battle` edits stop at
    `INTERACTION_EDIT_MS` (14 min).
  - PSR column (`src/wrpl/battle-psr.ts`, formula `src/psr.ts`): battle delta
    above, post-battle PSR below. `PSR_RECHECK_AFTER_SEC` (16 min) later it
    re-fetches clan pages (`freshAfter`) and redraws after
    `PSR_RECHECK_STORE_WAIT_SEC` (3 min) if changed (in-memory queue).
    `battlePsr()` reads SQLite on main (~3.7 ms avg, 14 ms max): keep indexed
    or move to a worker. `psrFormulaCheck()` warns below 90% (once ≥ 300 of
    last 1,000 checks exist).
  - Announcer tracks attempts in `announce_state` and baseline in `bot_state`
    (never back-posts history; baseline tracks newest battle when no channels
    are configured; skips battles older than `WT_ANNOUNCE_MAX_AGE_HOURS` via
    `skipStaleAnnounce()`). Posts once per channel in start-time order after
    winner commit, rendered once per server language; terminal ingest without
    winner resolves unposted (`battleAnnouncementDecision`). Checks channel
    permissions first (avoids Discord's 10,000 invalid requests / 10 min IP
    ban); retries only unreached channels.
- **`/playerboard setup`**: one editable message in SQLite; writes publication
  state via worker only when content hash changes. WT nick is display name up
  to the first `(`.
- **`/scout` ([opponent-scouting.md](opponent-scouting.md))**:
  - `/scout squadron [player]` reads history in worker `read-scout-history`.
    All weights (linear, Set-MLP neural, 495-state 5-class factor graph,
    calibrations, knots) live in `src/scout/scout-weights.json`
    (`weights-store.ts`) with 30 s hot-reload from `data/scout-weights.json`
    (capped at 4 MiB). Fit via
    `npm run scout:backtest -- <copy.db> --fit-all --write-bundle` (and
    `--known-team --fit-first-vehicle` for screenshot first-vehicle weights).
  - Screenshot path (`/settings scout` channel): OCR, nick matching and flag
    rendering run only in workers (`read-scoreboard-image`,
    `read-scout-players`, `render-flag-templates`), using `OCR_PASSES` models
    installed by `Dockerfile`; never assume team colours. Intake caps: 2
    messages concurrently, ≤ 20 in flight/queued, ≤ 4 images/message,
    ≤ `MAX_IMAGE_BYTES` (25 MiB) each, bots ignored. Archives under
    `data/scout-images/<day>/` hold Discord IDs (never publish); evaluate with
    `npm run scout:images` (`truth.json`) and `npm run scout:outcomes -- <copy.db>`.
  - Unread/anonymised rows (1 or multiple anonymised players, plus a lone OCR
    miss) are guessed via co-play anchors and lexicographic `userId` bounds
    (`src/scout/anonymous.ts`, `battle_players.fake_name`), labelled "probably".
  - `read-scout-positions` builds the opening-position forecast and map in a
    worker from Tab title or screenshot-bound local map capture, matching spawn
    geometry (showing both sides if uncertain) using only finished replays
    available at capture time (read by session key).

## Website and HTTP API

- **Squadron snapshot & pages ([squadrons.md](squadrons.md))**:
  `buildClanSnapshot` (`src/web/clan-snapshot.ts`) rebuilds at most once per
  minute in worker `build-clan-snapshot` (main-thread fallback for `:memory:`
  or failure past `CLAN_STALE_MAIN_BUILD_MS`). GETs never write player
  identities (`resolveKnownPlayer` read-only). Keep `MIN_RATE_BATTLES`,
  `REWARD_TIERS` (`CLAN_REWARD_TIER_PLACES`) and `MAX_FAVORITE_CLANS` (50) in
  sync between server and SPA.
- **`clan.about` (`src/web/clan-about.ts`)**: parses untrusted squadron slogan,
  description and announcement on demand. Builds http/https URLs itself (bare
  hosts need `www.` or path in a known TLD) and emits UTF-16 `spans`; SPA opens
  links with `rel="noopener noreferrer nofollow ugc"`. Join requirements favour
  precision (keyword + `+`/`from`/`min` or requirements sentence; Discord only
  as condition); add new wordings to `clan-about.test.ts`.
- **Season schedule**: `CLAN_SEASON_SCHEDULES` uses UTC `[startsAt, endsAt)`.
  `stageWindow` switches recommendation at 07:00 UTC (end of previous cap's
  morning window — shared by setup advice, BR channel, `/stats`, `/scout`, site
  and rulebot); `stageAt` assigns caps to replays/posts/maps from 14:00 UTC.
  New seasons come from `wt-clan-season` (`clan-season-forum.ts`, strict parse:
  shifted start replaces old forum season; overlapping built-in season errors).
  Never manually edit DB rows for built-in schedule changes.
- **Dashboard, SPA & HTTP middleware**:
  - `/statistics` (`src/web/routes/pages.ts`): always use `textContent`, never
    `innerHTML`.
  - SPA (`src/web/routes/spa.ts`, mounted when `frontend/dist` exists): named
    routes win over static wildcard; unknown GET/HEAD gets `index.html`, except
    `/api/*` and `/assets/*` which return JSON 404.
  - Responses > 1 KiB are compressed (brotli 4 / gzip 6) with weak ETag
    (`src/web/index.ts`); pre-compressed routes (battle scene) set
    `Content-Encoding`. Request bodies are never inflated.
  - Security: loopback by default; outside loopback requires `WEB_TOKEN`, which
    guards every route outside `publicSite` in `buildServer` (`/statistics`,
    `/api/stats`, `/api/voice*`, `/api/squadron-day`, `/api/squadron-setup*`,
    `/api/player-id/external`, and any new non-public route; judged by
    `isProtectedRequest`). Cross-origin POSTs (`Origin`/`Sec-Fetch-Site`) get
    403 in all modes. With `WEB_TOKEN`, `onSend` rewrites `public` → `private`
    `Cache-Control` on protected responses.
  - New routes go in `src/web/routes/` with explicit `WebDeps`, JSON schema,
    bounded limits and rate limiting (`passRateLimit`: 60 weight/IP, 240
    total/min).
- **Player search ([nick-search.md](nick-search.md)) & player page**:
  - `GET /api/players` merges SQL prefix/exact-id hits with typo-tolerant
    worker `search-player-nicks` (`NICK_INDEX_TTL_MS` cache; graceful fallback
    on worker failure). Ranked by exact id → `compareNickScores` → identity →
    alias → replay → battles. Reused by `/scout` autocomplete (`rankNicks`) and
    screenshot matcher (`lookAlike`). Re-run `npm run bench:nick-search -- <copy.db>`
    after rule changes.
  - `/api/players/:key/insights?days=` reads last 500 battles in worker
    `read-player-insights` (1 min cache, rate-limit weight 2).
- **Guides (`/guides`, `frontend/src/pages/GuidesPage.tsx`, `pages/guides/`)**:
  PSR tables/calculator use `frontend/src/lib/psr.ts` (`src/psr.test.ts` checks
  parity with `src/psr.ts`); prose quotes default ≤ 1500 enemy team results so
  constant changes require updating all 5 locales. Dated figures live in
  `measurements.ts` (`MEASURED_AT`); live numbers degrade gracefully on fetch
  failure; `updates.site` mirrors `wt-clans` cadence. `Rich` renders `**bold**`
  and `[label](/path#id)` as React nodes, never HTML.

## External player statistics & ID lookup

- **`POST /api/player-stats`**: accepts exact known nick or WT user id
  (`STATS_PER_IP_LIMIT`, `STATS_GLOBAL_LIMIT`). Each enabled source has a
  single-slot lazy queue, 24 h TTL, stale fallback, schema validation and rate
  limiter. Failed checks back off 5 min → 6 h (`DEFAULT_RETRY_*_SECONDS`); a
  429 pauses the whole source on the same backoff. Replay and account stats are
  never summed. Precedence: **Gaijin companion API → warthunder.com profile →
  StatShark** (first fresh `ok` within TTL, else first snapshot; fields fall
  through in source order — last login, clan/name history and WT leaderboard
  ranks come from StatShark only).
- **`POST /api/player-id` & `POST /api/player-id/external`**: `WtUserIdResolver`
  (`src/player-stats/id-lookup.ts`) checks local DB → public companion prefix
  search (no cookie, top 100) → Replay API by name → enabled StatShark
  autocomplete. Stores identity + aliases (`exact_nick`, `medium`) only on an
  exact unique case-folded match; ambiguous/missing results cache 12 h
  (incomplete searches 5 min). Public route accepts known nicks only; rulebot's
  `/api/player-id/external` requires `WEB_TOKEN` and resolves new nicks and
  report aliases. Serialized 1 at a time, 1 per nick, ≤ 32 queued (`busy`),
  returns `pending` after 15 s.
- **Provider invariants**:
  - *Official profile*: overall/air/ground/naval blocks across 3 modes;
    Air/Ground/Naval branches are respawns, not battles (`battles` is overall
    only; account win rate sums 3 modes). `N/A` → `NULL`; losses =
    `battles − victories`; Latin `M` = month (30 d), `m` = minute, year = 365 d.
    `raw_json` keeps extracted strings (not HTML) and writes no
    `player_external_vehicles`; "Vehicles and rewards" writes
    `player_external_countries` (missing block = empty list, not error).
  - *Companion API*: uses its own `WT_COMPANION_COOKIE` (never `WT_COOKIE`,
    which returns HTTP 400); missing/logged-out session
    (`!ERROR:AUTH_RESPONSE_STATUS_IS_LOGINERROR`) is `error` (retried), never
    `private`. Provides per-mode totals (no respawns), per-vehicle stats, level
    and title (no SL/RP).
  - *StatShark*: numeric WT user IDs via shared browser; name search uses
    autocomplete response; Turnstile token stays in browser; analytics blocked.
