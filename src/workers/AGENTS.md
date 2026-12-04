# Worker Pool Contracts (`src/workers/`)

Task list and payload types: [protocol.ts](protocol.ts). Performance gates:
[docs/performance.md](../../docs/performance.md).

- **Boundaries**: pass only structured-clone values and exact transferable
  `ArrayBuffer`s — never Discord, Fastify or SQLite handles.
- **Off main thread**: WRPL/BLK/VROMFS/ECS parsing, large JSON transforms,
  compression, base64 images, Resvg (`@resvg/resvg-js` is instantiated only in
  workers), heavy DB reads and long SQLite writes. Battle summaries never read
  `events_blob`.
- **Scheduling & memory**: `timeoutMs` covers queue + execution. The pool caps
  queue depth and transferable bytes, reserves interactive slots, promotes
  duplicate background tasks on interactive demand, replaces hung workers and
  recycles render workers after `MAX_RENDER_JOBS_PER_WORKER` jobs (Resvg native
  memory). Never close the pool before worker-task producers have stopped.
- **Ingest attempt budget (`BATTLE_INGEST_MAX_ATTEMPTS`)**: `EXEC_TIMEOUT`,
  queue timeout, startup/scheduling failure and queue overflow spend no attempt
  except 3 consecutive parse/render timeouts (`ExecTimeoutBudget`). SQLite
  write timeouts never spend one; replay-budget timeouts defer; transient CDN
  failures use `download_error` with persistent backoff; HTTP 404/410 follows
  `PART_UPLOAD_GRACE_MS`.
- **Discord responsiveness**: handlers `deferReply`/`deferUpdate` immediately
  before awaiting worker tasks.
