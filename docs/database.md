# Database analysis and optimization

Two optimization passes — 2026-10-01 (table layout, indexes, settings;
migration v17) and 2026-10-02 (events blob format, maintenance) — an audit
of data errors (migration v18), results-BLK checked against the events (v19)
and a page-usage check. Measured on
page-level copies of the production database (`.backup`) on the home
server: NVMe behind LUKS, 31 GiB RAM, connection set up as the bot's.
"Cold" — after `posix_fadvise(DONTNEED)` on the database file (no pages in
the OS cache), "warm" — the median of five runs.

## Summary

- `events_blob` moved from `battles` to `battle_events`: `battles` is 9 MiB
  instead of 5.5 GiB, `WITHOUT ROWID` by `session_id`; a full pass over the
  battles on a cold cache takes 10 ms instead of 2.4 s.
- Trajectories (99% of the blob) are stored as delta columns: 137 → 20 KiB per
  battle (−85%), compression in a worker 230 → 47 ms, reading 2.7 → 1.1 ms. The
  production database file and every backup are 1,357 MiB instead of 6,146;
  growth is ~57 MiB a day instead of ~147 with zstd-JSON at ~1,800 battles a
  day.
- Unused and duplicate indexes are gone (−76 MiB, less work on every battle
  write); the latest clan PSR snapshots are one pass over a covering index:
  477 → 37 ms cold, 51 → 23 ms warm.
- The planner has statistics (`ANALYZE`), kept fresh by `PRAGMA optimize`.
- Connections: WAL with `synchronous = NORMAL`, `temp_store = MEMORY`,
  `journal_size_limit`, mmap 1 GiB. Space is returned by
  `auto_vacuum = INCREMENTAL` from worker tasks in short transactions: no
  main-thread pauses and no multi-minute VACUUM on restart.
- PostgreSQL is not needed: the bottlenecks were the data layout and format,
  not the engine ("Should we move to PostgreSQL").

## First pass (1 October): layout, indexes, settings

Copy: 6.2 GiB, 41,385 battles, `user_version` 15; connection as the bot had it
then (mmap 256 MiB, cache 64 MiB). One SQLite file in WAL, synchronous
`node:sqlite` on the main thread (Discord, Fastify, scheduler) and separate
connections in `worker_threads` (writing parsed battles, heavy dashboard
reads, warmup).

| Object | Size | Comment |
|---|---:|---|
| `battles` | 5,653 MiB | of which 1,419,322 overflow pages — events blobs |
| `battle_players` | 138 MiB | + 170 MiB of eight indexes (more than the table) |
| `items` | 86 MiB | Replay API item JSON, 41.5k rows of ~1.5 KiB |
| `battle_kills` | 63 MiB | + 19 MiB of index |
| `clan_rating_snapshots` | 9 MiB | + 33 MiB of six indexes |
| the rest | ~25 MiB | players, clans, seasons, chat, state |

### What the analysis found

1. **Events blob inside the battle row.** The average `events_blob` was
   142 KiB (max 1.5 MiB); only the start of the row fits on a leaf page, so
   41k rows took 27.8k leaf pages (~1.5 rows per page) mixed with 1.4M
   overflow pages. A query over many `battles` rows read gigabytes: a full
   pass took 2.4 s on a cold cache. The startup warmup and the
   `idx_battles_metrics` index were workarounds for this.
2. **Columns after the blob.** `ingested_at`, `mission_settings`,
   `air_unit_count`, `chat_count` were added by `ALTER TABLE` and lay *after*
   `events_blob`: reading any of them walked the overflow chain (chat and air
   flags of 200 battles — 93 ms cold). The bootstrap orders columns
   differently, so `:memory:` tests never saw it.
3. **Planner without statistics:** `ANALYZE` had never run (no
   `sqlite_stat1`), indexes were picked heuristically.
4. **Indexes.** By `EXPLAIN QUERY PLAN` of all 195 code queries,
   `idx_bp_nick` (15 MiB) and `idx_bp_nick_nocase` (22 MiB) served none (search
   uses `nick_search`), `idx_bp_clan` (14 MiB) was a prefix of
   `idx_bp_clan_session`, and `idx_snapshots_clan_nick` and
   `idx_snapshots_clan_cover` nearly matched (the second had the rating, but the
   planner took the first). Every extra `battle_players` index is ~16 B-tree
   entries per battle.
5. **"Latest snapshots" of clans.** `clanLatestMembers`, `clanBaselineSumsAll`,
   `clanRatingBaseline` looked up `MAX(id)` per (clan, nick) and joined back by
   `id` — 28.6k table lookups per rebuild of the clan snapshot (once a minute
   while the site is open, on the main thread).
6. **Connection settings.** `synchronous` was unset — FULL in WAL, an fsync on
   every commit; sort B-trees went to a file; mmap 256 MiB was below the
   working set.
7. **Blob compression.** gzip gives ×6; on 150 battles zstd-3 −13%, zstd-9
   −25%, zstd-19 −47% with 0.4 ms decompression versus 0.8 ms for gzip.
8. **Foreign keys do nothing:** `REFERENCES … ON DELETE CASCADE` is declared
   but `PRAGMA foreign_keys` is never enabled. No orphans: the code deletes
   child rows itself, before the parent. Enforced since v25 (2026-10-20).
9. **Objects the code does not know:** `clan_poll_log` (47 rows) and snapshots
   of the `thunderinsights` source (4 rows) — dropped in v18.

### What was done (v17)

**Migration** (one transaction, then VACUUM at startup): table
`battle_events (session_id PRIMARY KEY, events_blob)` with the blobs moved in;
`battles` rebuilt without the blob, `WITHOUT ROWID` by `session_id`, with the
previous indexes (`start_time`, `session_hex`, dashboard metrics; an empty
`session_hex` is restored as in the old migration); dropped `idx_bp_clan`,
`idx_bp_nick`, `idx_bp_nick_nocase`, `idx_snapshots_clan_nick`,
`idx_snapshots_clan_cover`, added the covering
`idx_snapshots_clan_latest (clan_tag, nick, id DESC, rating, seen_at)`;
`ANALYZE` with `analysis_limit = 1000`.

**Lookups:** `WHERE session_id = ? OR session_hex = ?` is a multi-index OR
(the primary key and `idx_battles_session_hex`), not a full scan.

**Code:** the `battles` row and the `battle_events` blob in one transaction;
the blob is zstd-19 instead of gzip (the replay corpus references are SHA-256
of the events JSON, independent of the codec); the "latest snapshot" is one
pass over the covering index (with a single `MAX()` SQLite takes the bare
columns from the row holding the maximum); `initDb` — `synchronous = NORMAL`,
mmap 1 GiB, `journal_size_limit` 64 MiB, `analysis_limit`, VACUUM after
migrations when much space is free, then `temp_store = MEMORY`.

### Before and after

| Query | Cold cache, ms | Warm, ms |
|---|---:|---:|
| Full pass over `battles` (GROUP BY mode) | 2,428 → **10.5** | 27.8 → 4.2 |
| Chat and air flags of the latest 200 battles | 93.0 → **1.4** | 0.73 → 0.10 |
| Clan PSR: latest snapshots (28.6k rows) | 476.5 → **37.4** | 50.8 → 22.6 |
| A clan's battles over 30 days | 90.9 → 37.5 | 3.2 → 1.5 |
| Battles per day over 90 days | 28.7 → 16.9 | 5.1 → 5.0 |
| Dashboard counters | 21.8 → 3.0 | 3.0 → 2.5 |
| Battle card (`mission_settings`) | 1.1 → 0.4 | 0.01 → 0.00 |
| Battle players | 1.4 → 0.9 | 0.04 → 0.03 |
| A player's battles, activity, insights (up to 500 battles) | ~120 → ~120 | 1.8–6.8 → 1.2–4.6 |

| Object | Before | After v17 |
|---|---:|---:|
| `battles` | 5,653 MiB | 9.3 MiB |
| `battle_players` indexes | 170 MiB | 103 MiB |
| PSR snapshot indexes | 33 MiB | ~24 MiB |

Player queries stayed ~120 ms on a cold cache: their cost is random reads of
`battle_players` rows (one per battle), not blobs; warm — 1–5 ms. `ANALYZE`
changed the plans of 35 of 192 queries, with no regressions on large tables.
Deploying v17 to production took 135 s of downtime (VACUUM 81 s, file
11,910 → 6,146 MiB).

## Second pass (2 October): after v17

Copy: 6,097 MiB, 41,540 battles, `user_version` 17, blobs still almost all
gzip. Besides sizes (`dbstat`) and the plans of all 198 queries: main-thread
time of every site route via `app.inject` (JS included), the clan snapshot
build, WAL checkpoints, `quick_check`, `foreign_key_check` and a comparison of
the production schema with a clean bootstrap.

### Load is three times the earlier estimate

Since 24 September the bot collects every clan's battles: 1,400–2,470 a day,
~1,840 on average over eight full days (the earlier ~490 was a 30-day average
including the August downtime). Growth at ~1,840 battles a day:

| | Per battle | Per day | Per year |
|---|---:|---:|---:|
| gzip blob (before 2 October) | 137 KiB | 246 MiB | ~88 GiB |
| zstd-JSON blob (v17) | 70 KiB | 126 MiB | ~45 GiB |
| columnar blob (now) | 20 KiB | 37 MiB | ~13 GiB |
| rows and indexes | ~11.6 KiB | ~21 MiB | ~7 GiB |

Among the rows, `battle_players` takes the most (~5.7 KiB per battle with
five indexes), then `items` (~2.1 KiB; 78% of a Replay API item is the player
list) and `battle_kills` (~1.9 KiB).

### Weak spots

1. **Events blobs — 92% of the file (5,599 MiB).** 99% of the events JSON is
   trajectories: `{"t":…,"x":…,"y":…,"z":…}` points as text, with structures
   repeating one point dozens of times; zstd over such text stops at ~70 KiB
   per battle.
2. **VACUUM at startup.** A restart with ≥ 20% of the file and ≥ 256 MiB free
   would keep the bot offline for minutes (the v17 deploy — 135 s), and a
   format conversion frees gigabytes — a restart in the middle would repeat
   that.
3. **Maintenance on the main thread:** returning 12.5k pages blocked the event
   loop for 157 ms, in portions every 10 minutes while a conversion runs.
4. **`PRAGMA optimize` does nothing on a fresh connection:** without flag
   `0x10000` it only looks at tables this connection has queried (checked on
   SQLite 3.53 with debug mode `0x10003`).
5. **A new database was created without `auto_vacuum`** — the same
   multi-minute VACUUM awaited it.
6. **Site clan snapshot** (`buildClanSnapshot`) — 89–103 ms of main thread per
   rebuild once a minute while the site is open: latest PSR snapshots (28.9k
   rows) 29 ms, roster (46.8k) 24 ms, the rest is JS. On 2026-10-20 it took
   138–192 ms on main (766 squadrons); since then worker task
   `build-clan-snapshot` builds it on its own connection in 160–170 ms while
   the main thread stalls 1–2 ms receiving it (`src/web/clan-snapshot.ts`).
7. **WAL checkpoint on the main thread.** The main connection has the default
   `wal_autocheckpoint`: a commit crossing 1,000 frames synchronously moves the
   whole WAL — 1,200 frames 9 ms, 3,000 — 23 ms, 8,000 — 56 ms. The pauses are
   rare so far, ~10 ms: ingest checkpoints by itself (every 32 commits or with
   the first commit after 60 s).
8. **The production schema differs from the bootstrap:** columns from
   `ALTER TABLE` sit at the end of six tables' rows (harmless: no large values
   there); the `idx_items_updated` index (no query needs it: `COUNT(*)` takes
   any narrow index) and the `clan_poll_log` table existed only in production
   (dropped in v18).
9. **Fine:** `quick_check` ok; no foreign-key violations or rows without a
   battle in any child table; every `battle_players` index is used by plans,
   unused indexes only on tables with dozens of rows; 4.8 of 6 GiB of the
   database was in the OS cache; the other site routes take a few
   milliseconds of main thread on the first request (`/api/stats` the
   longest — 25 ms) and under 1 ms from the response cache.

### Decisions

| Candidate | Gain (measured) | Cost and risk | Decision |
|---|---|---|---|
| Columnar trajectories + zstd-19 | blob −85% across the database, compression ×5, reading ×2.5 | new format (~200 lines with checks); older images cannot read the blob | **done** |
| Binary format (varint) instead of JSON columns | another −4% | an own binary parser with bounds checks | no |
| Columns per battle instead of per unit | another −1.5% | harder restore | no |
| zstd-22, long window | ~0 | slower | no |
| Thinning trajectories | more | data loss, different images | no |
| Blobs as files or in a separate database | smaller main file | no shared transaction with the battle rows, two things to back up | no |
| Startup VACUUM only for a database without `auto_vacuum` | no multi-minute downtime on restart | — | **done** |
| Maintenance and conversion in workers, 256-page steps | no main-thread pauses (write wait ≤ 7 ms versus 129 ms — 1.3 s) | slower space return (~10 MiB/s) | **done** |
| Clan snapshot in a worker | 95 → ~13 ms of main thread per rebuild | rewrite the site snapshot build, two paths (`:memory:` in tests) | ROADMAP |
| Main without `wal_autocheckpoint` | no checkpoint pauses on main | the WAL grows while workers do not write | no, unless writes grow |
| Covering index per player | cold ~120 ms → a few ms | +35 MiB and a write per battle | no: since the conversion the database fits in the OS cache |
| INTEGER instead of TEXT ids | −50–70 MiB | ids above 2^53, rewrite queries and the API | no |
| Model and weapon dictionary in `battle_kills` | ~−30% of the table | dozens of queries | no |
| 16 KiB pages | −5–10% pages | a full VACUUM (minutes of downtime) | no |
| Foreign keys | integrity only | — | ROADMAP |

### Columnar events format

The `events-codec.ts` header is `WTEV`, a version byte and a zstd frame.
Versions 1 and 2 used zstd-19 over JSON columns of integer deltas. Version 1
stored whole metres. Versions 2 and 3 store integer centimetres. All three
decode to milliseconds and metres.

Version 3 uses zstd-13 over a four-byte little-endian metadata length, UTF-8
events JSON and binary columns. Packed `path` metadata gives the point count
(`n`) and the four byte lengths (`b`). The time, X, Y and Z columns are in
axis order, each in the order of units in the JSON. Their ZigZag varints store
the initial values followed by time interval differences and coordinate
residuals. The time column starts with the first absolute time and the first
interval. The coordinate predictor uses recent displacements and their time
intervals. Each residual reconstructs the exact position even when the
prediction misses. A point must have exactly the keys `t, x, y, z` in
order, with each value representable as an integer `|v| < 2^40` in its
column's unit. Other paths stay as point arrays.

The write checks itself: the restored JSON must match the original byte for
byte, otherwise zstd-JSON of the same text is stored — the format loses no
data on any input. The replay corpus checks the events JSON hash and columnar
storage. Ingest writes v3. Canonical v1/v2 blobs stay readable and maintenance
skips recompressing them. To roll back to a v2 build, convert v3 blobs to
zstd-JSON with a v3-capable build using the reverse conversion in "Rollback"
and filtering by the five-byte header `x'5754455603'`.

On six replay fixtures with 77,726 stored points (Node 26, zstd 1.5.7), v3
reduced the total from 202.8 to 136.8 KiB (−32.6%). Median CPU time per battle
fell from 74.5 to 13.1 ms for encoding with round-trip verification and from
1.67 to 1.12 ms for decoding. The corpus JSON hashes matched.

Version 1 measurements (October 2026):

| Sample | Blob, KiB per battle | Compression, ms | Reading, ms |
|---|---:|---:|---:|
| 500 random battles: zstd-JSON → columnar | 70.0 → **20.1** | 230 → 35 | 2.7 → 1.1 |
| whole database, 41,540 battles (gzip and zstd-JSON → columnar) | 137.1 → **20.3** | 47 (max 490) | — |

All 41,540 battles of the database matched byte for byte; 8 stayed zstd-JSON:
seven July 2.57.1 battles with the fractional coordinates of the old parser
and a battle without trajectories (after the v18 repair only that one).
Variants on 120 and 500 battles, KiB per battle: columns without deltas —
42.8, deltas in JSON — 20.0, binary varint deltas — 19.2, columns per battle —
19.8, second-order time deltas — 20.5; zstd levels for columns: 9 — 22.8
(2 ms), 15 — 20.9 (14 ms), 19 — 20.1 (33 ms).

### Converting the production database (2 October)

The schema did not change (`user_version` 17), and new battles were written
columnar at once. A background task converted the old ones (since v18 the
`repair-battle-events` pass does its job): batches of 20 battles every 2 s
(~1 s of worker time per batch, ~2 hours for 41.5k battles); a blob was
replaced only if it had not changed since it was read, and the freed pages
went back to the OS after every batch, so the file shrank during the
conversion. Maintenance now: every 6 hours `PRAGMA optimize(0x10002)` and
`incremental_vacuum` of up to 32 MiB per task (the next portion in 2 minutes
while free space remains), all in worker tasks, in 256-page steps with a
100 ms pause.

In production: the restart took 6 s instead of v17's 135, startup VACUUM did
not run. The bot's task converted ~2,860 battles in 7.5 minutes, the other
38,603 a one-off run on 26 threads (workers encode, one writer commits
transactions of 48 battles with the same "blob unchanged" check, the process
under `nice`): 184 s, blobs 5,138 → 765 MiB, no errors and no changed blobs;
then the space return — file 5,722 → 1,357 MiB, `quick_check` ok. Speed:
~6 battles/s inside the bot, ~210 on all cores.

During the run the bot's watchdog saw event-loop pauses of 0.9–1.5 s three
times: an 8,192-page maintenance portion held the write lock for 1.27 s (it
matched to the millisecond), and a main-thread write waits for a foreign
transaction synchronously; moving one blob page costs 50–150 µs, more under
load. Fixed with 256-page steps and a 100 ms pause (longer than SQLite's busy
wait interval): on a copy with scattered free pages a "main-thread" write
every 5 ms waited at most 6.5 ms (p99 5.4) versus 129 ms with a single
8,192-page transaction.

## Data errors (2 October, migration v18)

An audit of every table on a copy of the production database: each value's
type against the declared one, empty values and ranges, links between tables,
duplicates, normalized columns against the code's functions, and all 41.5k
events blobs against the database rows and the Replay API items (26 threads —
7 s).

| Error | Volume | Cause | Fix |
|---|---:|---|---|
| Chat sender is the replay's anonymous name (`Hachiro3906`), not the nickname from the battle roster | 690 messages | the parser got only `userId → name` pairs, but the chat is signed with `fakeName` | parser: `fakeName → name` pairs from the Replay API item (`fakeNamesFromItem`); stored battles — repair |
| Bot userIds unsigned (`18446744073709551603` instead of `−13`): their kills, trajectories and damage are not linked to the player | 1,689 values in 319 battles | the slot id was read with `readU64` | parser: `BigInt.asIntN(64, …)`; stored ones — repair |
| Long chat messages (> 127 bytes) truncated, a length byte at the start, the "channel" is a letter from the middle of the text | 486 messages in 304 battles | the string length is a varint but was read as one byte | parser: `readVarLenStr`; 116 fresh battles — parsed again from the CDN, 178 messages complete; 308 have the length byte removed and the tail lost (`channel_valid` = 0) |
| Exact duplicate kills (one AA gun twice in one millisecond) | 8 | a repeated event in the replay | parser and repair: an exact duplicate is dropped |
| `air_unit_count` and `chat_count` empty | 20,334 battles (July) | early parser versions | from the events blob |
| Players' `slot` and `title` empty | ~110k rows | early parser versions | from the events blob (where the event knows the value) |
| Fractional trajectory coordinates and times | 7 battles, 381,733 values | the first parser version (15–17 July) | rounded to whole metres and milliseconds in the October repair; the blobs became columnar |
| Fractional `duration_sec` in an INTEGER column | 1 battle | the first parser version | migration: rounding |
| A battle with rows but ingest status `error` | 1 | an old migration's re-parse could not download the parts | migration: `ok`; code: a final failure to re-parse a stored battle keeps `ok` with the reason |
| Downloads of fresh battles failed on timeout/504 | 4 | network, 3 attempts | migration: requeued while the parts are on the CDN; all 4 are now in the database |
| Fresh battles with results but no winner | 7 (+1 that ran out of time) | 5 have no winner in the replay itself | migration: parsed again from the CDN; 2 got a winner, 5 did not (the Replay API item has no outcome field either) |
| Table `clan_poll_log` (47 rows, July) and index `idx_items_updated` | — | leftovers of earlier versions, unknown to the code | migration: dropped |
| ThunderInsights source snapshots | 4 | the source was removed; the snapshots hold only request errors | migration: deleted |

Migration v18 does only what SQL can fix (0.1–0.2 s on the production
database). Fields and events inside the blobs are fixed by the background
`repair-battle-events` pass (`db/maintenance.ts`, `REPAIR_VERSION` 1) with the
ingest rules (`events-repair.ts`): the blob and the kill and chat rows are
replaced together and only if the blob did not change since it was read. A
new rule is the next `REPAIR_VERSION`: the pass repeats over all battles, and
correct data is not rewritten.

- On the copy: 106 s without pauses, 1,216 battles rewritten, 129,736 rows
  filled, the batch write transaction — median 4 ms, max 27 ms. The repeated
  audit: no unsigned ids, foreign chat senders, duplicate kills or empty
  counters; kill and message counts match the rows for every battle.
- In the bot on 2 October (08:24–08:33 UTC, with pauses): 41,550 battles,
  1,100 rewritten — 116 fewer than on the copy, because ingest had already
  parsed those fresh battles again with the new code; 129,735 rows filled, no
  event-loop pauses. All 127 battles requeued by the migration were parsed
  again; the repeated audit of the production database matched the copy.

### Checked and left as is

- Normalized columns (`nick_search`, `nick_base`, `canonical_nick_search`),
  clan tag cores, battle row links, foreign keys — no mismatches.
- 5,617 players without a clan tag — the battle events have none either.
- 49,961 kills without a player victim (scout drones, AA guns) and 13,027
  without a killer — real feed events; 151 kills by AI aircraft outside the
  roster (removed by the rule for phantom bots outside the Replay API roster).
- 888 players without a vehicle list in the battle results (`disconnected`) —
  they left the battle or never appeared: 177 scored points, 547 have no slot,
  55 no team. Those who scored were mostly played by a bot slot, and the team
  marker gives the team — v19, next section.
- `coop/Bot…`: 339 rows with a negative id are bots; 607 with a real userId
  are player slots driven by the AI (0 points, the account has a normal
  nickname in other battles, the site's item shows a random name); player
  statistics exclude them. Since v22 battle pictures show them under the ECS
  slot's nick (next sections).
- Chat messages starting with a tab (PSN players) or with ANSI color codes —
  message content.
- 5 July battles without a winner — no parts on the CDN, no other source of
  the outcome; the battle that ran out of time (September) is recorded
  correctly.
- 148 `expired` and 16 `error` downloads older than two weeks — bookkeeping so
  the battle is not downloaded again; they have no data and never will.

## Player facts from the events (2 October, migration v19)

What results-BLK gets wrong and why — `replay-data-quality.md`,
"Results-BLK against the events". Migration v19 adds two nullable
`battle_players` columns, `played_vehicles` (JSON, spawn order) and
`bot_user_id` (2 ms); NULL means "not filled", and readers use the lineup.
Repair pass v2 (`REPAIR_VERSION` 2) derives the facts with the ingest rules
(`player-events.ts`) and updates `team` (≤ 0 only), `vehicle`,
`played_vehicles`, `bot_user_id` and `team_kills` of the rows that differ,
only if the blob did not change since it was read. Ingest writes the same
facts, so the pass finds nothing to change in battles parsed by the new code.

- On the copy (42,332 battles): 677,618 rows updated in 55 s without pauses
  (848 batches of 50; the bot adds 500 ms pauses — ~8 min), the write
  transaction median 2.8 ms, max 4.7 ms; a second pass writes nothing.
  Result: 511 bot links, no team ≤ 0 left, 8,225 team kills, 16 rows (the one
  battle without tracks) keep NULL.
- Media and scenes have new cache versions (`BATTLE_MEDIA_VERSION` 43,
  `BATTLE_SCENE_VERSION` 3). A log, heatmap or scene built during the first
  pass for a battle its batch has not reached yet keeps the bot slot's
  crediting until the LRU evicts it.

## Player slots the AI drove (12 October, migration v22)

The game may hand the AI a player's own slot and name the results row after
the bot (`coop/Bot…` on the player's userId); the ECS slot keeps the nick
(`replay-data-quality.md`). The battle image dropped every `coop/` row, so a
team showed 7 players or fewer: 853 of 109,552 teams by 2026-10-12, and from
18:24 UTC that day, when players failed to load Test Site-2271 and Fire arc,
up to 7 of a team's 8. Migration v22 adds the nullable
`battle_players.slot_nick`: that nick, NULL for every other row. `nick` keeps
the bot's name, so player statistics, search and nick lookups still leave the
row out. Ingest writes it; repair pass v3 (`REPAIR_VERSION` 3) fills stored
battles from the ECS slots with the ingest rule (`player-events.ts`).

- Every stored row (875,941 of 54,716 battles, backup of 2026-10-12 18:25
  UTC) was checked against its ECS slot: the names differ only in the 856
  `coop/` rows with a real userId, and each of those slots holds a nick.
- On a copy of 18:50 UTC (54,776 battles) pass v3 filled 898 rows in 99 s
  without pauses (batches of 500; the bot's 50 with 500 ms pauses take
  ~11 min). Teams shown with fewer than 8 rows: 853 → 1 (a July battle whose
  second bot the v9 rule dropped as a phantom).
- The image draws such a slot under `slot_nick` with "· bot" after the AI's
  vehicle, or as Disconnected when the AI never spawned (64%); a bot's own
  row only when it filled a place the squadron left empty (no teammate
  without an ECS slot: 28 teams). The site's battle page shows `slot_nick` as
  played by a bot. New cache versions: `BATTLE_MEDIA_VERSION` 47,
  `BATTLE_SCENE_VERSION` 7.

## Anonymiser names (15 October, migration v23)

The game's anonymiser shows a player under a made-up "Name1234", new every
battle; the Replay API item lists it as `fakeName` next to the real nick, and
ingest already stored the real one. Migration v23 adds the nullable
`battle_players.fake_name` (NULL — the nick was shown) and fills stored
battles from their items: 4,227 rows of 211 players in 0.9 s on a copy of
2026-10-15 (a GLOB on the item text skips the JSON parse of the 93% of items
without a fake). The partial covering index `idx_bp_fake_name`
`(clan_tag, session_id, fake_name) WHERE fake_name IS NOT NULL` holds only
those rows; `/scout` pictures read it (`opponent-scouting.md`, "By picture").

## Page usage (2 October, evening)

Copy: a one-step `backup` of production at 16:55 UTC — 1,387 MiB, 354,997
pages of 4 KiB, 41,928 battles, `user_version` 18. Index use: `EXPLAIN QUERY
PLAN` of 212 SQL literals extracted from `src/` and 297 statements recorded
from `npm test` and the offline `verify:*` runs, against the copy and against
its schema without statistics.

| Pages | MiB | Of the file |
|---|---:|---:|
| Free (freelist) | 0 | 0 |
| Pointer map of `auto_vacuum = INCREMENTAL` (434 pages) | 1.7 | 0.1% |
| Unused bytes inside pages | 92.7 | 6.7% |
| — of them returned by a full VACUUM | 41.6 | 3.0% |

| Table with its indexes | MiB | Share | KiB per battle |
|---|---:|---:|---:|
| `battle_events` | 889 | 64% | 21.7 |
| `battle_players` | 251 | 18% | 6.1 |
| `items` | 89 | 6.4% | 2.2 |
| `battle_kills` | 81 | 5.9% | 2.0 |
| `clan_rating_snapshots` | 37 | 2.7% | — |
| `battles`, `battle_chat`, the rest | 37 | 2.7% | 0.9 |

~33 KiB per battle — ~59 MiB a day at 1,840 battles, as estimated.

- No free pages: maintenance and the repair pass return them at once.
- The slack VACUUM keeps (51 MiB) is structural. SQLite leaves a 0.5–4 KiB
  head of each blob on the leaf page so that its overflow pages are full, and
  two heads often do not fit one page (`battle_events`, 29 MiB); `items` rows
  (~1.7 KiB) fit two per page (16 MiB).
- VACUUM would return 25 MiB of half-empty `battle_events` leaves left by
  rewriting blobs (conversion, repair; appends pack as densely as VACUUM) and
  ~15 MiB of indexes keyed by nick or user id, which new rows split again
  within hours: the v17 VACUUM packed them that morning, by evening they had
  9–16% free space again.
- Page size, `VACUUM INTO` the copy: 4 KiB — 1,345 MiB, 8 KiB — 1,367,
  16 KiB — 1,399: larger pages waste more on blob heads.
- Every index of the large tables serves a code query. In the bot
  `idx_bp_nick_base` (15 MiB) serves only `/api/voice` (`SITE_SQL`
  `voiceDashboard`, plan checked by `verify:site-db`, behavior by
  `src/db/voice-dashboard.test.ts`).
- Seven plain indexes serve no query even without statistics:
  `idx_player_identities_nick`, `idx_player_identities_nick_nocase`,
  `idx_player_aliases_source_external`, `idx_player_aliases_nick_nocase`,
  `idx_player_snapshots_identity_source_fetched`,
  `idx_player_snapshots_content_hash`, `idx_clan_season_stages_time` — on
  tables of 7–20 rows, a page each.
- `items.data` (63 MiB of Replay API JSON): zstd-3 per row 1,594 → 751 B, but
  SQL reads it with `json_extract`/`json_each`, and it is the source of
  `fakeName` → nick and of re-parses (v18).
- StatShark `raw_json` in `player_external_snapshots` is 0.1–1 MiB per
  snapshot, superseded ones kept (3.7 MiB for 7) — retention, ROADMAP.
- Healthy: `quick_check` ok, no foreign-key violations, statistics within
  1–3% of row counts, the file and WAL fully in the OS cache (`fincore`), no
  watchdog or lock-wait lines in the logs since the 08:24 UTC restart.
- mmap: the main connection maps 1 GiB of the 1.39 GiB file, and Node's
  SQLite caps `mmap_size` at 2 GiB (`SQLITE_MAX_MMAP_SIZE`), which the file
  passes in ~11 days. Pages beyond the window — 1–10% of the hot tables', 39%
  of `battle_events`' (read a battle at a time) — come by `pread` from the OS
  cache.

| Candidate | Gain (measured) | Cost and risk | Decision |
|---|---|---|---|
| Full VACUUM | −41.6 MiB (3%), the index part returns within hours | bot stopped; no speed gain (the file is in RAM); backups are already compact (`VACUUM INTO`) | no |
| Drop the seven unused indexes | 7 pages, one B-tree write less per row of small tables | a migration: the previous image refuses the database | five in v25; `idx_player_snapshots_identity_source_fetched` (/scout's StatShark query, since 2026-10-09) and `idx_clan_season_stages_time` serve queries by then |
| zstd `items.data` | `data` −53% (~−40 MiB, −1 KiB per battle) | `json_extract` in SQL, every reader, a migration, rollback | no |
| 8 or 16 KiB pages | none: +22 / +54 MiB | a full VACUUM | no |
| `mmap_size` 2 GiB | microseconds per page beyond 1 GiB | outgrown in ~11 days | no |

## External player snapshots (24 November, v27)

Original player-provider JSON is stored with Zstandard level 1 when it is
between 4 KiB and 64 MiB and compresses smaller. Reads return the original
JSON text. Snapshot IDs, hashes, metadata and normalized statistics are
preserved. Player-stat refreshes compress and save each response on a worker
connection.

On the 2026-11-24 daily backup, 902 responses took 496 MiB before compression
and 91 MiB after. The full SQLite file went from 4,936 to 4,531 MiB after
incremental vacuum (−405 MiB, 8.2%). The migration took 2.1 s on the copy.
The scheduled maintenance reclaims the free pages in batches.

The production rollout on 24 November verified all 2,312 snapshot rows and
compressed 930 payloads. Incremental vacuum reclaimed 419 MiB (8.2%) before
the bot restarted. SQLite's quick check and foreign key check passed.

## Replay ingest queue (24 November)

Queue selection runs on the main thread each ingest tick. It checks a bounded
window of item IDs first. When that window cannot fill the batch, ordered
`EXCEPT` merges the session ID indexes and `CROSS JOIN` makes SQLite look up
items by candidate session. The query reads item JSON after selecting the
batch. [SQLite query plans](https://sqlite.org/eqp.html#compound_queries),
[join order](https://sqlite.org/optoverview.html#manual_control_of_query_plans_using_cross_join).

Medians for 32 items on a production copy with 136,082 replay records. Both
orderings and several retry and batch limits returned identical results.

| Queue | Newest first, ms | Oldest first, ms |
|---|---:|---:|
| Ordinary activity | 54.96 → 10.25 | 55.15 → 10.23 |
| 5,000 pending near the newest end | 55.34 → 0.34 | 61.21 → 12.23 |

## Dashboard and player search queries (25 November)

The Discord announcement summary scans the item ID range after its saved
watermark. The site counts battles with separate indexed ranges and looks up
the latest start time via `MAX`. Its worker and the in-memory route share the
same queries. Nickname search applies the bot-name filter once per grouped
key. [SQLite MIN/MAX optimization](https://sqlite.org/optoverview.html#the_min_max_optimization).

Medians on the production copy, with identical results before and after.

| Query | Before, ms | After, ms |
|---|---:|---:|
| Announcement statistics, 3 items past the watermark | 22.76 | 0.04 |
| Announcement statistics, from the first item | 32.75 | 20.95 |
| Battle counts, seven days | 4.99 | 1.78 |
| Battle counts, 30 days | 5.04 | 2.39 |
| Nickname search index keys and counts | 108.61 | 87.65 |

## Rollback

The code refuses a database whose `user_version` is above its own schema. The
safe path for any version is the backup taken before the deploy and the
previous image; battles after the backup are collected again from the site and
the CDN while their parts are there (~2 weeks).

- **v17** changes the schema irreversibly — backup only.
- **Columnar format** (same schema): an image without it reads the database,
  but scenes, heatmaps and logs of converted battles fail with
  «Неизвестный формат events_blob» ("unknown events_blob format").
  Compatibility comes back with a reverse conversion by the new image with the
  bot stopped (the database grows by ~2 GiB), then start the previous image:

  ```bash
  docker compose stop wtbot
  docker compose run --rm --no-deps wtbot node --input-type=module -e "
  import { DatabaseSync } from 'node:sqlite'
  import { compressEventsJson, inflateEventsBlob } from './dist/wrpl/events-codec.js'
  const db = new DatabaseSync('data/wtbot.db')
  const ids = db.prepare(\"SELECT session_id FROM battle_events WHERE substr(events_blob, 1, 4) = x'57544556'\").all()
  const read = db.prepare('SELECT events_blob FROM battle_events WHERE session_id = ?')
  const write = db.prepare('UPDATE battle_events SET events_blob = ? WHERE session_id = ?')
  for (const { session_id } of ids) write.run(compressEventsJson(inflateEventsBlob(read.get(session_id).events_blob)), session_id)
  db.close()"
  ```

- **v18** does not change the schema: it fixes data and drops objects the code
  did not know. So image 848e01b (v17) opens a v18 database after
  `PRAGMA user_version = 17` with the bot stopped (untested in production); an
  image without the columnar format also needs the reverse conversion above.
- **v19** only adds two nullable columns, and the v18 image names its columns
  in SQL: it runs on a v19 database after `PRAGMA user_version = 18` with the
  bot stopped (its repair pass v1 repeats once and changes nothing). Battles
  it ingests get no facts; back on v19, delete the `bot_state` keys
  `db-maintenance:battle-repair-v2-after` and `-v2-done`, and pass v2 fills
  them.
- **v20** only adds the `clan_crawls` log (which squadrons each leaderboard
  crawl read): the v19 image runs on a v20 database after
  `PRAGMA user_version = 19` with the bot stopped and ignores the table. Back
  on v20 the migration finds the table in place; the crawls in between are
  missing, so the 24 h change and places moved fall back as after the first
  deploy (`src/web/routes/site.ts`) until the log covers a day again.
- **v21** does not change the schema: it fills `battle_players.clan_tag`
  where the game left a squadron-battle player without one (6,159 rows,
  `replay-data-quality.md`; reads ~0.1 s over `idx_bp_clan_session` and the
  primary key). The v20 image runs on a v21 database after
  `PRAGMA user_version = 20` with the bot stopped; back on v21 the migration
  runs again and fills the battles ingested in between.
- **v22** only adds the nullable `battle_players.slot_nick`, and the v21
  image names its columns in SQL: it runs on a v22 database after
  `PRAGMA user_version = 21` with the bot stopped and ignores the column (its
  repair pass v2 repeats once and changes nothing). Battles it ingests get no
  `slot_nick`; back on v22, delete the `bot_state` keys
  `db-maintenance:battle-repair-v3-after` and `-v3-done`, and pass v3 fills
  them.
- **v23** only adds the nullable `battle_players.fake_name` and its partial
  index: the v22 image runs on a v23 database after `PRAGMA user_version = 22`
  with the bot stopped and ignores both; battles it ingests get no
  `fake_name`; back on v23 the migration runs again and fills them from
  their items.
- **v24** only adds `guild_channels`: the v23 image runs on a v24 database
  after `PRAGMA user_version = 23` with the bot stopped, ignores the table and
  reads the channels from `.env` again.
- **v25** registers the season tables (no change on a database that has
  them), drops five unused indexes and comes with foreign keys enforced on
  every writer: the v24 image runs on a v25 database after
  `PRAGMA user_version = 24` with the bot stopped, recreates the indexes and
  writes without foreign keys; back on v25 the migration drops them again.
- **v27** stores compressed JSON in `raw_json_zstd`. Restore the backup taken
  before deploying v27 when rolling back to the previous image.
- **v28** records replay download failures separately from parse attempts.
  Restore the pre-v28 backup before starting the previous image.
- **v29** starts a ground-track reparse for War Thunder 2.61 battles within
  the CDN retention window at deployment. Ingest stages the oldest first
  when it has spare capacity and checkpoints each batch in `bot_state`.
- **v30** adds `battles.scene_revision`. Ingest and stored-event repairs
  change it in the same transaction as the scene inputs. Restore the backup
  taken before deploying v30 when rolling back to the previous image.
- **v31** restarts the v29 archive pass within the current CDN retention
  window. The new parse reads the original coordinates before writing the
  centimetre-resolution v3 blob. The checkpoint resumes on later starts.
  Restore the pre-v31 backup when rolling back to an older image.
- **v32** rewinds the same 14-day archive pass to collect
  [replay telemetry](replay-data-quality.md#spawn-damage-and-capture-telemetry)
  even for battles already visited by v31. Later starts resume the new
  checkpoint. Restore the pre-v32 backup when rolling back to an older image.
- **v33** adds `setup_decisions` for confirmed setups, immutable
  opening-spawn confirmations and replay outcomes. The pending
  index orders due checks and a replay side can be linked to one decision.
  Restore the pre-v33 backup when rolling back to an older image. [Setup workflow](platoons.md#confirmed-setups-and-replay-outcomes)
- **v34** adds `battles.setup_ingested_at` and `battles.events_updated_at` to
  retain setup training availability independently of replay revisions. Old
  rows use their existing ingest time. Restore the pre-v34 backup when
  rolling back to an older image.
- **v35** records `battles.player_facts_updated_at` when a stored player repair
  changes the full spawn list or another derived field. The setup scorer can
  use the attested scoreboard and first spawn at their earlier time while
  keeping revised player details behind their own cutoff. Restore the
  pre-v35 backup when rolling back to an older image.

## Should we move to PostgreSQL

**What it would give:** an async driver — queries do not block the event loop
(the main weakness of synchronous `node:sqlite` next to Discord); concurrent
writes (MVCC) from several processes and machines — say, the site on a VPS and
the bot at home sharing one database; TOAST — large values stored separately
and compressed (the blob-in-row problem would not have happened, but the
trajectory JSON would get only generic compression, no columns); automatic
statistics and VACUUM, parallel queries, BRIN/GIN; `pg_dump`, WAL archiving,
point-in-time recovery and replication (copies off this disk already come
from the nightly offsite restic snapshots, README).

**What it would cost:** rewriting the data layer — `src/db/index.ts` (~6,700
lines of synchronous SQL) and every caller (bot, site, parsers, ingest, worker
tasks) to async, the dialect (`WITHOUT ROWID`, `json_each`, `GLOB`,
`unixepoch()`, `COLLATE NOCASE`, bare columns with `MAX()`) and 19
migrations; ~300 tests on `:memory:` SQLite → a test PostgreSQL (a container in
CI, slower); a data migration with downtime; one more service to run
(container, `shared_buffers` and `work_mem`, backups and their checks, major
upgrades via `pg_upgrade`, monitoring, +200–500 MiB RAM); a socket round trip
(~0.05–0.2 ms) per query instead of an in-process call (microseconds) — the
many small queries get slower.

**The project's load:** one writer process with worker threads, ~1,800 battles
a day, a ~1.3 GiB database growing ~20 GiB a year, one server; a typical site
or bot query takes a few milliseconds.

**Recommendation:** stay on SQLite. The measured bottlenecks were in the
layout, format, indexes and queries — PostgreSQL alone would not have removed
them; the data layer is collected in typed functions of `src/db/index.ts`, so
a move stays possible. Revisit if one of these appears:

- a public site with real concurrent load and heavy queries that cannot be
  precomputed or moved to a worker;
- several processes or machines writing to one database;
- a requirement for replication and point-in-time recovery (SQLite handles
  tens of GiB, but a full daily backup gets heavy as the data grows);
- event-loop stalls that worker tasks cannot remove.

For heavy analytics (vehicle metastatistics, "who kills whom"), DuckDB fits
better than switching the main database: the columnar engine reads the SQLite
file directly and aggregates millions of rows many times faster — as a
separate offline computation. PostgreSQL in Docker is good operations practice
(backups, replication to a VPS, upgrades) as a learning lab, not as a rewrite
of the production bot.

## What else can be done

Open database items — WAL checkpoints off the main thread, a covering index
per player, snapshot retention — are in [ROADMAP.md](../ROADMAP.md), section "Code", with the conditions for
taking them on.
