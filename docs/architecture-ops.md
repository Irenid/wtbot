# Architecture, Concurrency, Environment & Operations

Reference for root [AGENTS.md](../AGENTS.md) when modifying startup/shutdown,
env config, concurrency patterns or Docker deployment. Full env defaults:
[.env.example](../.env.example), `src/config.ts`, `src/runtime-options.ts`.

## Process Architecture

Modular TypeScript. Docker splits Discord + Fastify (`wtbot`, `src/index.ts`)
from parsers + ingest + maintenance (`parsers`, `src/parsers/service.ts`) over
a private Unix socket (`WTBOT_PARSER_SOCKET`); local runs default to one
process. Each process owns a bounded `worker_threads` pool
(`src/workers/protocol.ts`) for CPU/blocking work and accesses SQLite
synchronously via `node:sqlite` (`src/db/index.ts`; no ORM — async storage
would touch every caller).

```text
warthunder.com / CDN -> parser sources -> items -> staged WRPL ingest
  -> battles / players / kills / chat -> Discord + web API + media
```

- **Shared top-level `src/` helpers** (reuse instead of duplicating):
  `atomic-file.ts` (`writeFileAtomic`), `recoverable-file-lock.ts`,
  `http-response.ts` (bounded body reads), `concurrency.ts` (`mapConcurrent`),
  `battle-lifecycle.ts`, `html-text.ts`, `psr.ts`, `nick-search.ts`,
  `clan-season*.ts`.
- **Startup order**: `TOKEN` check → process lock → signal/fatal handlers →
  SQLite (no page warmup) → player stats → Discord → player board → voice
  tracker → Fastify → worker SQLite warmup (`parsers` waits for bot health,
  opens initialized schema, then starts WT cookie refresh, parsers, ingest,
  maintenance; local runs start them after Fastify). Any network wait aborts on
  shutdown.
- **Shutdown order**: refuse new work → drain producers (`PRODUCER_DRAIN_MS` =
  10 s) → browser → Discord → `closeWorkerPool(10_000)` → SQLite last. Keep
  compose `stop_grace_period` (45 s) above these waits; never close the worker
  pool before producers stop.

## Concurrency Rules

- Independent bounded I/O runs in parallel: `Promise.all` for small/configured
  sets, or a capped worker loop (`mapConcurrent` + timeout + cancellation).
- Sequential `await` in a loop only for dependent results, required order, rate
  limits, locks, retry/backoff, short-circuit search or a shared budget — state
  the reason next to the loop.
- CPU work runs only through the worker pool (`Promise.all` does not
  parallelize JS CPU).
- Deliberately serialized: SQLite transactions/writes, the warthunder.com
  request queue, paginated fetches with stop rules, retries, commit markers,
  ordered Discord post updates.
- New parallel paths require a test covering simultaneous start, concurrency
  cap, partial failure and fallback.

## Environment & Deployment Contracts

- **Runtime**: Node.js ≥ 22.15.0 (`zstdDecompressSync`); install via `npm ci`;
  change `package-lock.json` only with dependency changes.
- **Adding env vars**: add bot vars immediately to `src/config.ts` or
  `src/runtime-options.ts` and `.env.example` (exceptions: `WT_GAME_DIR`,
  `WTBOT_BACKUP_*`); document single-CLI knobs in that CLI's header. Never put
  real values in tracked files.
- **Critical env contracts**:
  - `TOKEN` is read lazily (`config.token`, bot only).
  - `WTBOT_ALLOW_NEW_DB=false` prevents accidental empty DB creation.
  - `WEB_HOST=127.0.0.1` rejects foreign `Host` (DNS rebinding); non-loopback
    (`0.0.0.0` in Docker) requires `WEB_TOKEN` (Bearer or HTTP Basic).
  - `WEB_TRUST_PROXY` accepts `false`/`true` or IP/CIDR/`loopback`/`linklocal`/
    `uniquelocal` (Fastify 5.12 has no hop count).
  - `WT_VOICE_CHANNELS`, `WT_BATTLES_CHANNEL` + `WT_CLAN_TAG`, `WT_SCOUT_CHANNEL`
    import once per value into `/settings` (`guild_channels`).
  - `WT_ANNOUNCE_ENABLED=false` disables battle/platoon posts and squadron
    channel renames.
  - Never mix `WT_COMPANION_COOKIE` and `WT_COOKIE`. `WT_BROWSER_NO_SANDBOX=true`
    is Docker-only. `WT_GAME_DIR` / `WT_GAME_HOST_DIR` mounts WT client files
    read-only (`data/wt-game/`).
- **Docker production & deploy** (only with explicit owner permission):
  - `./data` is the live bot volume when running from the compose checkout
    (`initDb()` migrates any DB it opens).
  - Deploy order: tag running image (`docker tag wtbot:latest wtbot:pre-<what>`),
    take and verify a separate DB backup, stop `parsers`, then
    `docker compose up -d --build`. Migrations are one-way; rollback uses the
    backup ([database.md](database.md)).
  - Stale lock files (process, cookie jar, backup) survive container restarts
    and can match our recycled PID with a foreign `ownerToken`.
