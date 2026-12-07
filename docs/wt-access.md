# warthunder.com access, parsers and replay ingest

Detailed transport, session, parser-source and CDN ingest specs referenced
from [src/parsers/AGENTS.md](../src/parsers/AGENTS.md) and
[src/wrpl/AGENTS.md](../src/wrpl/AGENTS.md). Constants live in their source
files under `src/parsers/sources/` and `src/wrpl/`.

For the local `wt:char` CLI, its separate Gaijin session, and the CHAR,
Assistant, tournament and Steam request contracts, see
[War Thunder upstream APIs](war-thunder-api.md).

## Parser sources and scheduler

- **`wt-replays`** — every 10 s, up to `PLANNED_REPLAYS_MAX_PAGES` (50),
  `stopAtKnown`, no `fetchDetails`; stops at the first page holding a known
  battle, a page under 20 items or the cap (backfill: at its date cutoff).
  On startup it scans the CDN retention window in bounded batches, publishing
  live items to ingest before scanning and checkpointing each recovery batch
  after its items and retries are saved. Recovery repeats the full scan daily
  and revisits recent battles every 30 min, or past the last success after an
  outage. It verifies empty or ignored date slices against the unfiltered
  listing before advancing; a truncated or malformed verification keeps the
  slice open and delays its retry while the live poll continues. Corrected part
  lists reopen failed downloads and archive reparses while preserving stored
  battle rows. A recovery fetch error preserves the live poll's results and
  retries the same batch next run.
- **On-demand player profiles (`wt-player.ts`)** — `collectPlayerItem` (used
  by the voice player board, first Replay API page only) runs through one
  queue, one collection per nick.
- **`wt-clans`** — every 20 min the first 5 pages of the squadron leaderboard
  (top 100); a full crawl every `FULL_CRAWL_INTERVAL_SEC` (12 h, due from 0.9
  of it) while the season rating (`dr_era5_hist`) is above zero, up to 100
  pages (hitting the cap shows in the source status). A tag missing from the
  dictionary has no claninfo name, so no PSR: the battle post's last update
  asks for the full crawl at once (`lookupUnknownClanTags` → `runParserNow`;
  one lookup at a time; a tag not found is retried after 15 min, doubling up
  to 12 h), then fetches claninfo and redraws the post. A crawl writes `clans`
  with one shared `rating_at`; `clan_crawls` (core tags read, in place order,
  and full flag) is kept `CLAN_CRAWL_KEEP_SEC`: change points cannot tell an
  unchanged squadron from one the crawl missed. Text fields are stored as plain
  text (no HTML escapes or game markup); tag and name stay as they are (keys of
  battles and claninfo); `_id` survives tag changes; founding date is the
  leaderboard's `cdate` (claninfo shows 1970). Then claninfo rosters of 5
  leaders whose roster is older than a day; squadrons followed by server
  `/settings` are read every 15 min (`followed-rosters.ts`: rulebot reads
  departures from `/api/clans/:coreTag` → `clan.rosterReadAt`). Stored fields,
  history and season checks: [squadrons.md](squadrons.md).
- **`wt-clan-season`** — every 6 h, first post of
  `forum.warthunder.ru/raw/2509/1` (not warthunder.com: no Cloudflare, plain
  bounded fetch) → seasons `forum-YYYY-MM-DD` in `clan_seasons`.
- **Scheduler** — starts sources at once, never overlaps runs of one source,
  backs off exponentially up to 30 min; a worker task writes parse history for
  a file database. A run ending after stop/restart saves nothing and counts no
  failure; `runParserNow()` waits for the active run and never starts a second.
  A new source implements `ParserSource` (`name`, `intervalMs`, `run(signal)`
  checking `signal` between requests), registered in
  `src/parsers/sources/index.ts`; rerunning unchanged items yields `unchanged`.

## Session renewal and cookie jar

- `wt-replays` and on-demand player profile collection (`collectPlayerItem`)
  need a signed-in session; HTTP 200 with an empty list does not prove it works
  (source status `API returned an empty list`).
- A sign-in lives 14 days (`WT_SESSION_LIFETIME_MS`, see `wt-sign-in.ts`).
  The bot renews through Gaijin SSO a day after `signedInAt` in the jar,
  when the sign-in age is unknown, or when the Replay API rejects the session
  (`renewWtSessionThroughGaijin`) as the site's `gsea.js` does: JSON POST to
  `api/gsea/v2/fetch` with the page's `queryContext` (`GAIJIN_RELOGIN_URL` if
  absent) returns a refresh token, then `/extLogin?refresh_token=` signs in,
  both in an isolated browser context holding copies of `login.gaijin.net`
  cookies. When the secure domain cookies hold a complete login, the lookup
  omits a duplicate insecure host-only `identity_sid`. A successful War
  Thunder sign-in goes to the jar after the site confirms the same account
  as the GSEA response. An authenticated GSEA response
  updates the shared Gaijin cookies. A `no_session` response is rechecked
  after 30 min, or sooner if the cookies change. The parser can restore a
  missing Gaijin session with Gaijin's first-party sign-in form in the
  persistent browser profile. It uses Chromium's autofilled fields or the
  optional `gaijin-login.json` in that profile (0600, see README). It verifies
  the resulting session through GSEA before replacing the War Thunder session.
  An unfinished password submission or browser verification prompt waits
  6 h before another password attempt. The operator can complete the prompt
  over VNC. Failed renewals retry after 30 min and warnings repeat every 6 h.
  A manually opened `login.gaijin.net` tab delays renewal by up to
  `SIGN_IN_PAGE_WAIT_MS` to give the operator time to finish signing in.
  State is available at `/api/stats` in `wtTransport.session`.
- Chromium blocks third-party cookies, so `gsea.js` never sees the SSO session
  and on a signed-in page posts `/<lang>/logout`: the browser blocks that
  request (`isSiteLogout`) and renewal loads no Gaijin script on
  warthunder.com pages.
- **Cookie jar (`data/wt-cookies.json`)**: live cookies in plain text, written
  atomically (0600 in a 0700 directory) under an inter-process lock and keyed
  by the sha256 of `WT_COOKIE` (a new `WT_COOKIE` restarts the session); also
  stores the issuing browser's User-Agent for direct requests.
- The jar owns `identity_*`; only the Replay API needs it. Public direct
  requests send no cookies and leave the jar alone; direct requests never send
  Cloudflare cookies. The browser receives the jar session only while the
  Replay API routes through it (and writes it back then); otherwise it browses
  anonymously because the server rotates `identity_sid` and two live copies
  would diverge. The jar accepts `identity_*` only from responses carrying its
  own `identity_token` and browser copies of that sign-in, preventing late
  responses from undoing a renewal. Never seed host-only cookie copies next to
  domain ones (`removeDuplicateCookies`).
- An empty unfiltered first page, a redirect to the sign-in page, or a Replay
  API `401` or `403` without a Cloudflare challenge triggers
  `refreshWtSession`. Requests share one
  recovery attempt, up to once every 5 min. It tries Gaijin renewal, the
  browser's own sign-in, or a refresh through the browser carrying the
  session. If the route still uses the direct transport, it switches to the
  browser until the 6 h re-probe.

## warthunder.com transport, Cloudflare and claninfo

- Every request to warthunder.com HTML/API goes through `fetchWtResponse()` or
  `waitForRequestSlot()`. In Docker the `parsers` service owns the queue and
  WT session, including on-demand requests from `wtbot`. The queue enforces
  1,500 ms spacing and `Retry-After`. Direct `fetch()` to warthunder.com HTML
  or API is forbidden. Outside the queue: `companion-app.warthunder.com` (a
  separate service) and clearance probes (`MAX_FAILED_CLEARANCE_PROBES`).
- Cloudflare challenges specific routes (first three path segments; e.g. player
  profile and search): direct first, browser after 403 `cf-mitigated:
  challenge`, direct path re-probed every 6 h (`/api/stats` →
  `wtTransport.routes`). A network failure on a direct request retries once via
  the browser without flipping the route's mode.
- **Browser (`wt-browser*.ts`)**: a normal process driven over CDP, hidden
  off-screen (persistent Playwright contexts and true headless fail
  Cloudflare). StatShark may click the standard Cloudflare checkbox on a
  confirmed challenge page (owner decision, 2026-11-11), at most twice per
  navigation within the request timeout; other challenges require manual
  interaction. CDP binds `127.0.0.1` with `--remote-allow-origins` pinned to
  it. Stale-browser cleanup refuses short and personal browser profiles
  (`profileTooBroadToKill`). Platform specifics live in
  `wt-browser-platform.ts`; Linux needs `DISPLAY` or `WAYLAND_DISPLAY`.
  Clearance probes pause 0.5→4 s, capped at `MAX_FAILED_CLEARANCE_PROBES`.
- **`claninfo` (`src/wrpl/clan-info.ts`)**: direct `fetch` without cookies
  after `waitForRequestSlot()`; a 429 delays the whole queue. If it begins
  answering 403 `cf-mitigated: challenge`, switch it to `fetchWtResponse()`. A
  clan is read at most every 2 min (10 min after failure; only `force` and
  `freshAfter` bypass); 404s from 3 distinct clans pause claninfo for 10 min
  and renders use stored snapshots. `fetchClanMembers()` returns the whole
  roster or throws (replacing `clan_roster`), so parser changes must preserve
  the member-anchor count check.
- `.wrpl` parts come from the CDN via plain bounded `fetch` (the browser
  transport decodes bodies as text). `npm run backfill -- <days>` (default 3
  days) fills gaps while parts remain on the CDN (~2 weeks).

## Replay ingest pipeline details

- Downloads start ≥ 500 ms apart (`PAUSE_MS`) into a bounded ready queue →
  worker `parse-battle` → archive final WRPL parts in `data/replays/` →
  `persist-ingested-battle` serialized on the ingest
  connection (one transaction writes `battles`, `battle_events`,
  `battle_players`, `battle_kills`, `battle_chat`, `battle_ingest`). That
  connection sets `wal_autocheckpoint = 0` and runs a PASSIVE checkpoint every
  32 commits or 60 s, plus `checkpoint-ingest-database` on shutdown.
- Post-commit order: drop old session artifacts in `data/battles/` → emit
  synchronous `committed` (`battle-lifecycle.ts`, waking the announcer and
  `psr-page-reader.ts`). `psr-page-reader.ts` reads
  team squadron pages for battles ended within 30 min (≤ 64 queued, 2 min
  cooldown) regardless of channel squadron filters so PSR columns stay warm.
- **Unlisted tail parts & upload grace**: the Replay API may list a battle
  before it ends with early `partsCount` and `endTime`. Ingest probes past
  listed parts until 404/410; only a matching WRPL signature counts. Archive
  reparses start with listed parts and probe only if final results are
  unconfirmed. Verified same-path HTTPS redirects may serve later archive
  parts; stale redirects fall back to the listing URL. If a transient tail
  probe fails and all listed parts are cached with the battle-end packet,
  ingest can commit; otherwise it retries. A 404/410 within
  `PART_UPLOAD_GRACE_MS` (1 h) of `min(endTime, firstSeen)` means "not uploaded
  yet". Ingest requires the battle-end packet in the results part; statusless
  final results also check listed duration (`hasFinalReplayResults`).
  Incomplete battles wait in `ReplayPartWaitList` (10 s–3 min) without spending
  an attempt; `expired` only after the grace window.
- **Unstored battle media**: `/battle` buttons and `npm run battle -- --media`
  parse replay + tail parts + item roster (`loadBattleRenderSource`) and store
  nothing; ingest's commit later drops those temporary artifacts.
- **Bot slots & missing squadron tags**: `player-events.ts` derives
  `played_vehicles` (`vehicle` = first; `NULL` falls back to lineup),
  `bot_user_id` (only a team's sole slotless player + sole negative-id slot),
  `team_kills`, team from squad marker, and `slot_nick` (keeping bot's name in
  `nick` so player stats exclude it). Readers hide paired bot rows and credit
  their tracks/kills/damage (`creditBotSlots`, scene `botSlots`). The site
  skips team ≤ 0; `buildRosters` places such a player in the smaller team,
  draws AI rows under `slot_nick`, and draws standalone bot rows only for empty
  squadron slots. `fillSquadronTags` (`squadron-tags.ts`) backfills missing
  session tags when all real players carry squadron markers (`squad_id`
  4096/4097) and share one tag core; chat prefers results tags over slot tags.
