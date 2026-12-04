# SQLite Contracts (`src/db/`)

Deep measurements, settings and migration rollback: [docs/database.md](../../docs/database.md).

- **Synchronous `node:sqlite`**: main-thread queries must stay short, indexed
  and parameterized (slow queries stall Discord heartbeat, voice tracker and
  Fastify). Check new/changed heavy SELECTs with `EXPLAIN QUERY PLAN` on a
  production DB copy (v17+ has `ANALYZE` stats; `:memory:` plans differ).
- **SQL organization**: keep SQL in typed functions of `src/db/index.ts` (or
  dedicated modules like `src/db/setup-decisions.ts`); workers pass their own
  `DatabaseSync` connection. Wrap batch writes in a transaction. Move remaining
  inline SELECTs of `repair-battle-events` in `src/workers/entry.ts` here when
  touched.
- **Hot tables & blobs**: `SCAN battle_events` is forbidden (read by
  `session_id` only). `battles` is `WITHOUT ROWID`; keep >1 KiB blobs/JSON out
  of hot rows. Add `battle_players` indexes (~16 rows/battle) only when a plan
  uses them.
- **Ingest count invariant**: `getIngestStats().pending` must stay identical to
  `getPendingBattleItems()` (`ingest-stats.test.ts`).
- **Migrations**: `initDb()` bootstraps a clean DB and runs `runDbMigrations()`
  via `PRAGMA user_version`. Any table/index/constraint change updates BOTH
  bootstrap and a new migration version; never swallow migration errors;
  refuses `user_version > DB_SCHEMA_VERSION` (migrations are one-way; rollback
  uses backup).
- **Connection pragmas**: every connection sets `busy_timeout = 5000`; every
  writer sets `foreign_keys = ON` (main after migrations; migrations rebuild
  parent tables without FKs and keep children consistent manually) and
  `synchronous = NORMAL`.
- **Maintenance & repair**: `db-maintenance` and `repair-battle-events` run
  only in workers (`incremental_vacuum` in steps, stop before worker pool).
  Background write txns stay within tens of ms. Fix stored battles via a new
  `REPAIR_VERSION` (or migration for SQL/CDN reparse), never manual DB edits;
  terminal reparse failures (`expired`/`no_parts`) keep `ok` with reason in
  `error`.
- **Worker writes & cache invalidation**: frequent DB file writes run in
  workers (`persist-ingested-battle`, `record-parse-result`,
  `update-player-stat-board-publication`, `persist-player-snapshot`,
  `record-setup-decision`, `confirm-setup-decision-spawns`,
  `link-setup-decision-outcomes`). Invalidate main-thread read caches via
  `PRAGMA data_version`. `primeKnownItemExternalIds` still falls back to SQLite
  on miss (backfill writes from another process).
- **Nick search & items**: nick matching uses `normalizePlayerSearchKey`
  (`*_search` columns), never `COLLATE NOCASE`. `items` writes are
  transactional with `UNIQUE(source, external_id)` and `content_hash`.
- **Backups**: `db:backup` (`VACUUM INTO` + lock + `quick_check`) runs daily in
  `backup`; restore only with services stopped (`.pre-restore`). `offsite`
  snapshots `/project` nightly via restic (`offsite/exclude` skips live DB,
  caches, browser profiles and socket).
