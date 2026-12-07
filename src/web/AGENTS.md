# Web API, Site Security & Player Stats Contracts (`src/web/`, `src/player-stats/`)

Detailed subsystem specs: [docs/bot-and-site.md](../../docs/bot-and-site.md),
[docs/squadrons.md](../../docs/squadrons.md),
[docs/nick-search.md](../../docs/nick-search.md).

- **Routes & security**:
  - Put new routes in `src/web/routes/` with explicit `WebDeps` (no hidden
    singletons), JSON schema validation, bounded limits and rate limiting
    (`passRateLimit`: 60 weight/IP, 240 total/min).
  - Non-loopback (`0.0.0.0` in Docker) requires `WEB_TOKEN`, guarding everything
    outside `publicSite` in `buildServer`: `/statistics`, `/api/stats`,
    `/api/voice*`, `/api/squadron-day`, `/api/squadron-setup*`,
    `/api/player-id/external` and any new non-public route (`isProtectedRequest`).
  - Cross-origin POSTs (`Origin`/`Sec-Fetch-Site`) get 403 in all modes. With
    `WEB_TOKEN`, `onSend` rewrites `public` → `private` `Cache-Control` on
    protected responses.
  - `/statistics` (`routes/pages.ts`) uses `textContent`, never `innerHTML`.
    SPA wildcard (`routes/spa.ts`) returns JSON 404 for `/api/*` and `/assets/*`.
  - Compression > 1 KiB (brotli 4 / gzip 6) + weak ETag; never inflate request
    bodies.
- **Squadron snapshot & seasons**:
  - `buildClanSnapshot` runs in worker `build-clan-snapshot` (≤ 1/min); GETs
    never write player identities.
  - Keep `MIN_RATE_BATTLES`, `REWARD_TIERS` (`CLAN_REWARD_TIER_PLACES`) and
    `MAX_FAVORITE_CLANS` (50) synced with `frontend/`.
  - `CLAN_SEASON_SCHEDULES` uses UTC `[startsAt, endsAt)`: `stageWindow`
    recommends new cap at 07:00 UTC; `stageAt` assigns replay caps at 14:00 UTC.
  - `clan.about` builds http/https URLs itself and emits UTF-16 `spans`; add
    new requirement wordings to `clan-about.test.ts`.
- **Player search (`docs/nick-search.md`)**: `GET /api/players` merges live SQL
  prefix/exact-id hits with worker `search-player-nicks`. Re-run
  `npm run bench:nick-search -- <copy.db>` after rule changes.
- **External player stats & ID lookup (`src/player-stats/`)**:
  - `POST /api/player-stats`: known nick/id only, 24 h TTL, stale fallback,
    5 min → 6 h backoff on errors/429. Never sum replay and account coverage.
  - **Source precedence**: **CHAR `ano_get_public_userstat` → Gaijin companion
    API → warthunder.com profile → StatShark** (fresh `ok` within TTL first,
    else first snapshot).
  - Public read routes added in `site.ts` / `player-stats.ts`:
    `GET /api/players/autocomplete` (local DB + cached anonymous Assistant
    prefix search), `GET /api/tournaments`, `GET /api/tournaments/:id`, and
    `GET /api/game-status` (version, Steam online, World War, store discounts).
  - Private telemetry bridge on `squadron-setup.ts` (requires `WEB_TOKEN`
    outside loopback): `POST/GET /api/squadron-setup/telemetry` for optional
    captain-side `127.0.0.1:8111` match context (`wt:companion`).
  - `POST /api/player-id` (known nicks) and `/api/player-id/external`
    (`WEB_TOKEN`, rulebot) use `WtUserIdResolver` (1 at a time, ≤ 32 queued,
    stores identity only on exact unique case-folded match).
  - Provider parsing quirks live in [docs/bot-and-site.md](../../docs/bot-and-site.md).
