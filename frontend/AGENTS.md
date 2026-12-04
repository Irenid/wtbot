# Frontend SPA Contracts (`frontend/`)

React/Vite SPA served at `/` when `frontend/dist/` exists. Backend API
contracts: [src/web/AGENTS.md](../src/web/AGENTS.md) and
[docs/bot-and-site.md](../docs/bot-and-site.md).

- **Required checks**: root `npm run verify` does NOT type-check or test
  `frontend/`. After any frontend edit run:
  ```bash
  npm run build:web   # tsc -b + Vite production build
  npm run test:web    # Vitest suite (frontend/src/**/*.test.ts[x])
  ```
- **Server-synced constants**: keep `MIN_RATE_BATTLES`, `REWARD_TIERS` and
  `MAX_FAVORITE_CLANS` (50) in sync with `src/web/`.
- **PSR & Guides**: `frontend/src/lib/psr.ts` must stay equal to `src/psr.ts`
  (`src/psr.test.ts`). Guide texts (`frontend/src/i18n/guide/<locale>.ts`)
  implement `GuideText` across all 5 locales; `Rich` renders `**bold**` and
  `[label](/path#id)` as React nodes, never raw HTML; `clan.about` links keep
  `rel="noopener noreferrer nofollow ugc"`.
- **Terminology & i18n**: follow official War Thunder English terms in
  `frontend/src/i18n/en.ts` (squadron, PSR, AB/RB/SB). Cache `Intl.*`
  formatters per locale tag rather than allocating on every render/row.
- **Licenses & AGPL §13**: keep the footer source link (`App.tsx`) and update
  `frontend/public/THIRD_PARTY_NOTICES.txt` whenever changing runtime packages
  in `frontend/package.json` / `frontend/package-lock.json`.
- **Dev proxy**: `WTBOT_API_URL`/`WTBOT_API_TOKEN` in `frontend/vite.config.ts`
  are dev-proxy only; never leak tokens into the bundle. Do not run
  `npm run dev:web` against production without explicit permission.
