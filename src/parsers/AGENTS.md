# Parsers & warthunder.com Access Contracts (`src/parsers/`)

Full transport, SSO, cookie jar, Cloudflare and `claninfo` specs:
[docs/wt-access.md](../../docs/wt-access.md) and
[docs/squadrons.md](../../docs/squadrons.md).
For upstream source selection, access requirements, and `wt:char` request and
response contracts, start with [docs/war-thunder-api.md](../../docs/war-thunder-api.md).

- **Sources (`src/parsers/sources/`)**: `wt-replays` (10 s + CDN retention
  recovery), `wt-clans` (20 min top-100, 12 h full crawl + rosters, CHAR first
  via `wt-clans-char.ts` with warthunder.com fallback; `followed-rosters.ts`
  15 min), `wt-clan-season` (6 h, `forum.warthunder.ru/raw/2509/1`),
  `wt-game-version` (10 min prod/dev + CHAR `cmn_get_config_bin` BR sync),
  `wt-news` (15 min patchnotes + Discourse forum news), `wt-status` (10 min
  Steam online + CHAR World War alerts), `wt-store` (30 min store GUIDs +
  GE/SL price drops), and optional `wt-tournaments` (`WT_TSS_ENABLED`, 15 min
  TSS tracking + CDN `.wrpl` worker ingest). On-demand player profiles for the
  voice board go through `collectPlayerItem` (`wt-player.ts`).
- **CHAR service session (`wt-char-service.ts`)**: dedicated service-account
  JWT file (`WT_CHAR_SESSION_FILE`, 0600, refreshed daily via `refreshJwt` and
  automatically re-authenticated through `wt-browser.ts` Gaijin SSO using
  optional `wt-char-login.json` or the persistent `wt-browser-profile` session
  if revoked/expired; bridged over the `parsers` RPC socket in Docker). Enforces
  a strict non-personal action allowlist (`SERVICE_CHAR_READ_ACTIONS`); personal
  account endpoints stay CLI-only.
- **New source contract**: implement `ParserSource` (`name`, `intervalMs`,
  `run(signal)` checking `signal` between requests) and register in
  `src/parsers/sources/index.ts`; unchanged items yield `unchanged`. The
  scheduler never overlaps a source, writes history in a worker and discards
  runs finishing after stop.
- **Mandatory transport queue**: every warthunder.com HTML/API request goes
  through `fetchWtResponse()` or `waitForRequestSlot()`. In Docker, `parsers`
  owns the 1,500 ms queue and WT session (including on-demand bot requests).
  Direct `fetch()` to warthunder.com HTML/API is forbidden. Per-route transport
  tries direct first, switches to off-screen CDP Chromium on 403
  `cf-mitigated: challenge` and re-probes direct every 6 h.
- **Session & cookies**: `data/wt-cookies.json` (0600 atomic + lock, keyed by
  sha256 of `WT_COOKIE`) owns `identity_*` (14-day lifetime, renewed daily via
  Gaijin SSO; `isSiteLogout` blocked; never seed duplicate host-only cookies).
  Never mix `WT_COMPANION_COOKIE` with `WT_COOKIE`.
- **Fetches & backfill**: `.wrpl` CDN parts use plain bounded `fetch`; every
  external fetch enforces timeout + `src/http-response.ts` byte limit +
  schema/format validation. `npm run backfill -- <days>` fills gaps while parts
  remain on the CDN (~2 weeks).
