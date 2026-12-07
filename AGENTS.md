# AGENTS.md

`wtbot` universal rules & task router — loaded on every call.
**Context discipline:** read ONLY the scoped `AGENTS.md` / `docs/*.md` matching
your task from the table below; do not read unrelated subsystem docs.

## 1. Hard rules & workflow

**Never without explicit owner permission:**

- publish tokens, cookies, API keys, Discord IDs, battle chat or DB dumps;
- delete, recreate or publish `data/wtbot.db` or `data/wt-cookies.json`;
- clean `data/replays`, `data/battles`, maps or assets (state path, size and
  reason first);
- run external-effect / live commands (section 4), deploy or restart the bot.

**Every task:**

- Never revert, reformat, delete or commit the owner's uncommitted changes or
  untracked files. Do not add plans or audits to the repo root (open tasks live
  only in `ROADMAP.md`; delete closed items).
- Do not read or print `.env` values without direct need (diagnostics: print
  key + `set/empty`).
- Use targeted search (`rg`, `git grep`, LSP `findReferences`/`incomingCalls`)
  instead of reading the whole repo. Check callers before editing and
  neighbouring subsystems after; no unrelated refactoring.
- **Parallel CPU execution (tests, training, benchmarks, calculations):**
  always saturate **all** logical CPU threads (`availableParallelism()`),
  never leave a small 2–4 core tail (partial-core load drops CPU boost clocks
  and stretches wall time). Partition work into evenly-sized chunks/waves whose
  count matches or evenly divides thread count, schedule longest jobs first
  (LPT), balance runtimes across job types in the same wave, reuse persistent
  worker pools across stages, and enable full test concurrency where supported.
- Save tokens wherever it costs no quality.

## 2. Subsystem router (load ONLY what your task touches)

| Task / files touched | Read FIRST | Deep reference (on demand) |
|---|---|---|
| Architecture, startup/shutdown, concurrency, env vars, Docker deploy | `docs/architecture-ops.md` | `.env.example`, `src/config.ts`, `src/runtime-options.ts` |
| `src/db/**`, SQLite schema, queries, migrations, backups | `src/db/AGENTS.md` | `docs/database.md` |
| `src/workers/**`, worker pool, CPU/blocking tasks | `src/workers/AGENTS.md` | `docs/performance.md` |
| War Thunder upstream API selection, `wt:char`, credentials and response formats | `docs/war-thunder-api.md` | `src/parsers/AGENTS.md`, `docs/wt-access.md` |
| `src/parsers/**`, warthunder.com transport, cookies, SSO, Cloudflare | `src/parsers/AGENTS.md` | `docs/wt-access.md`, `docs/squadrons.md` |
| `src/wrpl/**`, `src/tactical-map/**`, WRPL decoders, ingest, media, maps | `src/wrpl/AGENTS.md` | `docs/wt-access.md`, `docs/bot-and-site.md`, `docs/replay-data-quality.md`, `docs/tactical-maps.md`, `docs/game-assets.md` |
| `src/bot/**`, `src/i18n/**` (Discord commands, `/settings`, announcer) | `src/bot/AGENTS.md` | `docs/bot-and-site.md` |
| `src/scout/**` (`/scout` models, weights, OCR, positions) | `src/scout/AGENTS.md` | `docs/opponent-scouting.md`, `docs/bot-and-site.md` |
| `src/platoons/**` (platoons, squadron setups, neural/equipment models) | `src/platoons/AGENTS.md` | `docs/platoons.md`, `docs/bot-and-site.md` |
| `src/web/**`, `src/player-stats/**` (API, security, player search, providers) | `src/web/AGENTS.md` | `docs/bot-and-site.md`, `docs/nick-search.md`, `docs/squadrons.md` |
| `frontend/**` (React/Vite SPA, i18n, charts, guides) | `frontend/AGENTS.md` | `src/web/AGENTS.md`, `docs/bot-and-site.md` |
| Squadron battle statistics report (user request) | `docs/squadron-reports.md` | — |
| Live verification / Docker diagnostics (with permission) | `.claude/skills/verify/SKILL.md` | `README.md` |
| Bug diagnosis in monorepo | `.agents/skills/monorepo-debug/SKILL.md` | — |

Architecture in one line: modular TypeScript (`wtbot` Discord + Fastify and
`parsers` ingest/maintenance over Unix socket in Docker; single process
locally), bounded `worker_threads` pool for CPU work, synchronous `node:sqlite`
(`src/db/index.ts`), React/Vite SPA (`frontend/`).

## 3. Code and text

- ESM (`"type": "module"`): TS imports end in `.js`. Never weaken strict
  `tsconfig`; `any` only when provably necessary.
- **English everywhere** (code, comments, logs, errors, Discord, site, API,
  images, tests, docs, commits/PRs; no assistant attribution). Terms follow
  `frontend/src/i18n/en.ts` (squadron, PSR, AB/RB/SB). Cyrillic only as data
  (Russian forum parser, UTF-8 fixtures, `ru.ts` catalogs, legacy stored text).
  Translate Russian code on touch (no unrequested whole-repo sweep).
- Dense comments/docs (why, contract, limits, units, date; reference constants
  instead of copying); fix/delete stale text in the same change.
- Background tasks need an overlap guard and `.catch()` on `void` promises and
  timer callbacks.

## 4. Commands, checks & baseline

```bash
npm run build                 # dist/ from tsconfig.build.json, no tests
npm run verify                # typecheck, npm test, offline verify:*, corpus
npm run verify:workers:dist
npm run build:web             # SPA: tsc -b + Vite build (required after frontend edits)
npm run test:web              # SPA Vitest suite (required after frontend edits)
```

Baseline (**2026-12-02**): all offline gates pass — **988 pass, 0 fail**,
corpus **7 scenarios** (incl. 2.59 and 2.61; needs `data/ecshashes.json`), SPA
**49 tests**. State any count change; any new failure is a regression. Never
add `--test-force-exit` to `npm test` (crashes fetch tests on Windows Node 24).
Sync `Dockerfile` Node version with Linux CI (`.github/workflows/ci.yml`).

**Only with explicit permission (external/local effects):** `dev`, `start`,
`dev:bot`, `start:bot`, `site`, `dev:web` with `WTBOT_API_URL`, `backfill`,
`battle`, `verify:player-stats-live`, `verify:statshark-live`,
`verify:wt-transport`, `benchmark:performance-soak`.

## 5. Licenses, git & handoff

- **Licenses**: AGPL-3.0-or-later (`LICENSE`). Ported: `wrpl-inspector`
  (AGPL-3.0), `gm-sync.ts` (BSD-3-Clause), `oodle.wasm` (GPL-3.0-or-later,
  `tools/oodle-wasm/build.sh`). Keep `LICENSES/*.txt` in Docker, source links
  on `/` & SPA (AGPL §13), and `frontend/public/THIRD_PARTY_NOTICES.txt` in
  sync with frontend runtime deps.
- **Git**: stage specific files only (never `git add -A`/`.`). Never commit
  `data/`, `.env`, `dist/`, `node_modules/`, `.idea/`, `output/`, archives,
  backups or `*.tsbuildinfo`. Inspect `git status --porcelain -uall` and
  `git diff --cached` before commit; name all meaningful changes.
- **Handoff**: offline gates green, `git diff --check` clean, scoped diff, list
  skipped live checks.
