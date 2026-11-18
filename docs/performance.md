# wtbot performance

Measured on 2026-08-01 on a Windows desktop; a profile under Docker on Linux
(production) has not been taken yet. Open tasks — [ROADMAP.md](../ROADMAP.md),
the database (October 2026) — [database.md](database.md).

Summary: the ingest bottlenecks of that profile were measured and fixed — WRPL
parsing is ~70% faster, exact reservation of replay memory removes the
artificial budget wait, frequent SQLite writes and the known-replay lookup left
the main thread. The end-to-end limit is the CDN and the network. Exact
reservation stays opt-in: a 15-minute live run did not prove an RSS plateau.

## Goals

1. Work through the backlog at the highest sustainable rate without more
   HTTP 429.
2. Never block Discord, Fastify and the voice tracker with synchronous work.
3. Keep retry semantics, WRPL bounds checks, worker limits and SQLite
   durability.
4. An optimization becomes the default only with a live measurement and a
   switch for rollback.

## Production profile

| Parameter | Value | Why |
| --- | ---: | --- |
| `WT_WORKER_THREADS` | `5` | proven bot/site/worker balance |
| `WT_WORKER_BACKGROUND_RESERVE` | `1` | a slot for interactive work |
| `WT_INGEST_CONCURRENCY` | `8` | AIMD upper bound |
| `WT_REPLAY_PROCESS_BUDGET_MB` | `384` | hard limit for replay buffers |
| `WT_INGEST_ADAPTIVE_ENABLED` | `true` | on after a live A/B |
| `WT_REPLAY_EXACT_RESERVATION_ENABLED` | `false` | use worst-case admission for single-part reads without cache locks |
| Parallel replay parts (`DEFAULT_REPLAY_FETCH_CONCURRENCY`) | `2` | CDN and RSS balance |

Multipart downloads acquire one bounded process reservation before holding any parts. Within that reservation, cache sizes and validated `Content-Length` bound individual reads. Completed parts release unused capacity. Single parts also acquire memory before taking a cache lock. Unknown-size CDN bodies stream through a bounded temporary file to avoid keeping both chunks and a contiguous copy in memory.

## Done

### WRPL parsing

- `BitReader` reads values without a temporary `Buffer` per bit or byte.
- GMSync: a reusable RLE buffer, an exact-size XOR patch, packed RLE writes.
- The MPI dispatcher and trajectory thinning create no extra objects.
- The parse profile includes header/results, ECS, events, normalization and
  the transform. The `transform+gzip` field includes zstd compression of the
  events blob.
- Bounds checks, decompression limits and delta history are kept.

Fixture `large-mixed-air` (11.81 MiB), 1 worker, 10 warm runs:

| Metric | Before | After | Change |
| --- | ---: | ---: | ---: |
| Parse p50 | 1246.4 ms | 375.8 ms | −69.9% |
| Parse p95 | 1321.1 ms | 406.7 ms | −69.2% |

Packet decoding is still the largest phase, but live CPU workers are not
saturated: rewriting it now brings nothing end to end.

### Ingest pipeline

- The staged runner refills its candidate window from SQLite at low water.
  It keeps a session ID claimed through parsing and persistence, and an
  idle downloader takes its next candidate while those stages run.
  Recent discoveries get the next start slot. Waiting archive candidates
  get a turn after at most seven live starts.
- Producers start downloads ≥ `PAUSE_MS` (500 ms) apart into a ready queue
  bounded by count and bytes (`READY_QUEUE_*` hysteresis: 4/2 replays,
  256/128 MiB); up to 4 consumers hand them to worker `parse-battle`, then to
  the serialized `persist-ingested-battle`.
- Adaptive staged ingest starts with up to four active downloaders. It
  adds one slot after repeated samples with ready candidates, a saturated
  download window, and an idle CDN request slot. The configured concurrency,
  replay byte budget, ready queue and SQLite pressure bound growth.
- A staged download that receives 429 releases its slot and retries via
  SQLite backoff. The shared CDN queue and new download starts observe
  `Retry-After`. Ready replays can continue through parse and persistence.
  The legacy runner still uses finite sweeps.

### Replay memory and priority

- A body with a trusted `Content-Length` (identity) goes straight into the
  final buffer.
- The network reservation is 1× `Content-Length` instead of 2×.
- Compressed bodies and bodies without a length keep the conservative bounded
  fallback.
- An interactive request raises the priority of an already queued shared
  download on the fly.
- Downloads, probes and redirect hops share a paced CDN queue. Adaptive
  admission starts at 2 requests/s and sets the pace from request feedback.
  The 150 ms fixed interval applies when adaptive admission is disabled.
  Successful windows with requests waiting for a slot increase the rate
  by 0.5 requests/s at startup and up to 90% of the last throttled rate.
  Near that rate, the queue probes
  with 0.15 requests/s steps every 90 seconds of healthy traffic. HTTP 429
  cuts the sending rate by 25% once per group of in-flight requests. The
  queue honors `Retry-After` and backs off across parts on repeated 429s.
  `[ingest:metrics]` shows attempts, 429s, the request interval and cooldown.
- `WT_REPLAY_RATE_LIMIT_PER_IP` paces each configured egress and applies its
  429 cooldown locally. The shared queue paces the aggregate traffic and
  observes a CDN-wide 503 `Retry-After`.
- The replay byte budget is released after parsing, an error and a cancel.

### SQLite and the main thread

CPU profiles found three blocking operations:

| Operation | Main-thread CPU before | Fix |
| --- | ---: | --- |
| `recordParseResult()` | 9.402 s per 195 s | write in a worker |
| `updatePlayerStatBoardPublication()` | 3.823 s per 195 s | write in a worker |
| repeated `hasItem()` | 1.114 s per 130 s | a cache of known replay IDs at startup |

The cache loads once from a covering index before `wt-replays` starts: a hit
skips SQLite, a miss is confirmed by a point read (parallel backfill stays
correct). p95 of the event-loop window maximum: ~1.8–2.1 s before the fixes →
97 ms after moving the parse-result write (plus one pause at startup). The
final profile after moving the player board write and the ID cache — 2
minutes, 43 commits, one 3018 ms checkpoint in a worker, window maximum
133 ms: a long checkpoint no longer freezes Discord and Fastify through a
coinciding synchronous write or read.

## Live measurements

All runs: 5 workers, reserve 1, ingest up to 8, replay budget 384 MiB, web on
loopback, `WT_BATTLES_CHANNEL` forced empty (since 2026-10-19
`WT_ANNOUNCE_ENABLED=false`).

### Exact reservation: A/B

| Mode | Duration | Commits | Battles/min | HTTP 429 | Budget wait, mean | RSS p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| AIMD, exact off | 5 min | 64 | 12.8 | 1.34% | 12.8 s | 624.5 MiB |
| AIMD, exact on | 5 min | 72 | 14.4 | 1.78% | 0.1 ms | 631.0 MiB |

Exact on — +12.5% throughput and no artificial budget wait; the RSS p95 rise in
a short A/B is insignificant, but not enough to change the default.

### Exact on, 15 minutes

196 commits, 13.07 battles/min, backlog 1165 → 969; HTTP 429 — 23 of 1733
attempts (1.33%); budget wait ~0, budget peak ~107 MiB; parse mean 461 ms,
SQLite transaction 167 ms; API p95 ~39 ms; RSS p95 ~758 MiB, max ~767 MiB,
warm range ~271 MiB — no plateau; graceful shutdown 2.14 s, port 3000 freed.
Conclusion: exact on admits and runs better, but stays off until RSS is
explained and a long exact-off control run is done.

### Announcement latency (2026-10-20)

From stored timestamps over the 7 days to 2026-10-20 (7,881 battles the
announcer resolved: `items.first_seen_at`, `battle_ingest.updated_at`,
`announce_state.updated_at`, whole seconds) and the 16 posts of that day's
log:

| Step | p50 | p90 | p99 | max |
| --- | ---: | ---: | ---: | ---: |
| battle end → discovery | 20 s | 31 s | 38 s | 544 s |
| discovery → commit | 6 s | 15 s | 228 s | 1,005 s |
| commit → announcer | 1 s | 2 s | 5 s | 12 s |
| battle end → resolved | 29 s | 44 s | 249 s | 1,010 s |

Posted battles: commit → post 1.2–4.8 s (render and Discord included),
battle end → post 11–34 s, one 232 s (its parts were not on the CDN yet). The
tail is the replay upload (`PART_UPLOAD_GRACE_MS`), not the bot.

## Bottlenecks

1. **CDN and network.** The shared request queue reduces the request rate
   after a 429. Ingest reduces replay concurrency when repeated 429s
   escalate the fallback cooldown (`SUSTAINED_BACKOFF_MS`), preserving enough
   downloads in flight to cover ordinary CDN latency. Archived reparses skip
   the tail probe when the listed parts already prove that the results are final.
   Concurrent parts from the same replay directory briefly share the first
   CDN redirect lookup, then download in parallel. A slow lookup releases
   waiting parts to use their listing URLs.
2. **RSS breakdown.** Process RSS mixes worker isolates, replay buffers, SQLite
   mmap and page cache, native allocations: a slope is not a leak until it is
   broken down by component.
3. **WRPL packet decoding** — the largest offline CPU phase, but not the live
   limit.

No longer bottlenecks: the worst-case replay budget wait, `recordParseResult`,
the player board publication write, repeated known-replay lookups, the ready
and worker queues.

## How to close the ROADMAP items

**P0 — RSS plateau.** Break memory down: retained replay bytes, worker RSS and
native memory, SQLite and page cache. A comparable 15-minute exact-off run on a
non-empty backlog. Compare not only the slope but also the warm range,
external/ArrayBuffer, worker peaks and RSS after graceful shutdown. Exact on by
default only with ≥ 10% more throughput, 429 < 2% and a proven plateau or an
explained bounded RSS.

**P2 — parsing, only under CPU pressure.** GMSync and packet decoding — if the
live parse queue p95 exceeds 100 ms or CPU workers stay saturated;
Rust/napi-rs — only with ≥ 15% end-to-end gain or ≥ 2× speedup of the
remaining hot phase.

## Not without new measurements

- more than 5 workers, 3 parallel replay parts;
- exact reservation by default, removing the interactive reserve;
- weaker retries, bounds checks, output limits or timeouts;
- a move to Postgres, a Rust or GPU rewrite without a proven gate.

## Gates

Offline — `npm run verify`, `npm run build`, `npm run verify:workers:dist`
(baseline — AGENTS.md, section 4). A live run only with
`WT_ANNOUNCE_ENABLED=false` and web on loopback.

| Metric | Gate |
| --- | ---: |
| Throughput with a backlog | ≥ 10 battles/min |
| HTTP 429 share | < 2% of attempts |
| Ready and worker queue p95 | < 100 ms |
| API p95 after warmup | < 75 ms |
| Event-loop window maximum p95 | < 250 ms |
| Watchdog pauses after warmup | 0 events > 500 ms |
| Graceful shutdown | < 10 s, zero retained budget |
| Exact on by default | only after the RSS gate |

## Rollback

| Problem | Action |
| --- | --- |
| AIMD regression | `WT_INGEST_ADAPTIVE_ENABLED=false` |
| RSS growth | `WT_REPLAY_EXACT_RESERVATION_ENABLED=false` |
| Worker pressure | lower `WT_INGEST_CONCURRENCY` |
| CDN pressure | keep the shared limiter, AIMD and `Retry-After` |
| Risk of flooding Discord | `WT_ANNOUNCE_ENABLED=false` |

## Artifacts of 2026-08-01

Local, outside Git, in `data/benchmarks/`:
`performance-p2-parser-optimized-20260801.json`,
`performance-p2-replay-preallocated-20260801.json`,
`performance-live-audit-{exact-off,exact-on,exact-on-15m,parser-db-worker,final-cpuprof}-20260801.*`,
`performance-live-cpu-profile-final-20260801/*.cpuprofile`.
