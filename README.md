# wtbot

A Discord bot, website and War Thunder squadron battle statistics collector
(one Node.js process locally, or split into `wtbot` and `parsers` services in
Docker). The bot collects replays from warthunder.com, parses
`.wrpl` files and stores battles, players, kills and chat in SQLite. Results
appear in Discord (`/battle`, auto-announcements, `/scout` — an enemy
squadron's likely players and vehicles, a player board built from voice
channels) and on the site (`/`; the bot dashboard is `/statistics`).

## Documentation

| File | Contents |
| --- | --- |
| [AGENTS.md](AGENTS.md) | universal agent rules and task-scoped subsystem router |
| [ROADMAP.md](ROADMAP.md) | the only list of open tasks |
| [docs/architecture-ops.md](docs/architecture-ops.md) | process architecture, startup/shutdown, concurrency, env & deploy contracts |
| [docs/database.md](docs/database.md) | database: measurements, blob format, data errors, migration rollback |
| [docs/performance.md](docs/performance.md) | performance measurements, gates, rollback |
| [docs/wt-access.md](docs/wt-access.md) | warthunder.com parsers, cookies, SSO, Cloudflare and ingest pipeline |
| [docs/war-thunder-api.md](docs/war-thunder-api.md) | War Thunder data sources by task, access requirements, `wt:char` commands and response fields |
| [docs/bot-and-site.md](docs/bot-and-site.md) | Discord bot, media/maps, web API security and player stats providers |
| [docs/squadron-reports.md](docs/squadron-reports.md) | format and methodology for squadron battle statistics reports |
| [docs/replay-data-quality.md](docs/replay-data-quality.md) | what replays can and cannot tell |
| [docs/replay-agent-learning.md](docs/replay-agent-learning.md) | training data, vehicle agents, team coordination and opening forecasts |
| [docs/opponent-scouting.md](docs/opponent-scouting.md) | naming the enemy squadron; the `/scout` model and its accuracy |
| [docs/nick-search.md](docs/nick-search.md) | typo-tolerant player search, ranking and benchmarks |
| [docs/tactical-maps.md](docs/tactical-maps.md) | tactical map rendering from game client files |
| [docs/game-assets.md](docs/game-assets.md) | game client assets (flags, clan-tag font, maps) |
| [docs/squadrons.md](docs/squadrons.md) | squadron ranking tiers, renames, 24 h figures and rosters |
| [docs/platoons.md](docs/platoons.md) | platoon suggestions and squadron setup advice |
| [LICENSES/](LICENSES/README.md) | licenses of ported code |

## Where things run

| Environment | Purpose | How |
| --- | --- | --- |
| Docker on Linux | production | `docker compose up -d --build` |
| Linux or Windows | development and tests | `npm run dev`, `npm test`, `npm run verify` |

warthunder.com is polled with direct requests. Addresses that Cloudflare
checks (player profile and player search) are opened by a real browser
(Edge/Chromium) in a normal window — headless mode fails the check; in Docker
the window lives on an Xvfb virtual display.

Requirements: Docker Engine with Compose (production), Node.js ≥ 22.15
(development; CI tests 24 on Windows and 26 on Linux, as in the image), a
Discord bot token and an authorized warthunder.com session (`WT_COOKIE`).

## Production in Docker

1. Copy `.env.example` to `.env` and fill in at least `TOKEN`, `WT_COOKIE`
   and **`WEB_TOKEN`**: inside the container the server listens on `0.0.0.0`
   and refuses to start without a token.
2. Put the data in `./data` next to `docker-compose.yml`; when moving hosts,
   copy `wtbot.db`, `wt-cookies.json`, `fonts/`, `wt-vehicles.json`,
   `ecshashes.json`, `maps/`, `missions/`. Do not move the browser profile
   (`wt-browser-profile/`): it is tied to the OS, the container creates a new
   one. Flags, the clan-tag font and the tactical maps come from the game
   client; compose mounts `data/wt-game/` read-only. Copy the files into it at
   the game's paths (again after a game patch; `ui/` alone gives flags, and
   maps fall back to wt-tools snapshots). The last one exists when the launcher
   installed the high-quality textures (251 MB): with it the maps are drawn from
   2048² textures instead of 1024², as the game draws them then.

   ```bash
   GAME=~/.local/share/Steam/steamapps/common/"War Thunder"
   for f in mis.vromfs.bin aces.vromfs.bin content/base/res/locations_maps.dxp.bin \
       ui/tex.vromfs.bin ui/atlases.vromfs.bin ui/fonts.vromfs.bin \
       content.hq/hq_tex/res/hq_tex_locations_maps.dxp.bin; do
     [ -f "$GAME/$f" ] && install -D -p -m 644 "$GAME/$f" "data/wt-game/$f"
   done
   ```

   Or set `WT_GAME_HOST_DIR` in `.env` to the game folder itself: compose
   mounts it instead, and maps follow game patches.
3. `docker compose up -d --build`; logs — `docker compose logs -f wtbot parsers`. At
   start the bot registers its slash commands on every server it is in (invite
   it with the `bot` and `applications.commands` scopes and the permissions
   View Channels, Send Messages, Embed Links, Attach Files, Read Message
   History: `permissions=117760` in the invite link; optional features below
   need additional permissions, never Administrator). On each server, members with
   Manage Server set it up themselves: `/settings battles add` (battle posts,
   one squadron's or every squadron's), `/settings scout add` (scoreboard
   screenshots),
   `/settings voice add` (the player board's voice channels, or a category
   for every voice channel in it, join-to-create rooms included; none — all
   its readers can see), `/settings platoons set` (a post suggests who of the
   players in a voice channel and the voice channels of its category should
   play where; the bot moves nobody:
   `docs/platoons.md`), `/playerboard setup`, `/language`; `/settings show`
   lists them and who can use each command. Server Settings → Integrations →
   the bot opens a command to other roles (a staff role without Manage
   Server) or closes it to some roles and channels. Anyone can add the bot
   once the Developer Portal marks it Public Bot (Bot tab).

   Server nickname formatting and its `/nicknames` controls belong to rulebot.
4. Site — `http://127.0.0.1:3000/` on the server itself, the bot dashboard —
   `/statistics`: any user name, password — `WEB_TOKEN`; the site itself needs no password. Old `/app/…` links
   redirect to the same page at the root. For network access put a reverse proxy with TLS
   (nginx, caddy) in front of the bot and set `WEB_TRUST_PROXY`.
5. Once, sign the parser browser in to Gaijin: a warthunder.com sign-in
   (`WT_COOKIE`) lives 14 days, and the bot renews it every day through that
   Gaijin sign-in. Set `WT_VNC_PASSWORD` and `WT_BROWSER_HEADLESS=false`,
   run `docker compose up -d`,
   connect a VNC client to `127.0.0.1:5900`, open a new tab in the browser
   window and sign in at https://login.gaijin.net. Close the tab after signing
   in so the next check can use the session. The log warns when the
   renewal cannot work (`[wt-cookies] The WT session cannot renew itself`);
   `/api/stats` → `wtTransport.session` shows when the current sign-in ends.
   The same VNC session passes a Cloudflare check by hand.

When Gaijin's own session ends, the parser tries the sign-in form directly
on `login.gaijin.net`. Chromium's autofilled credentials work when available.
For unattended recovery, you can configure a private credentials file once
from an interactive terminal on the Docker host. The profile folder is
excluded from Git, Docker builds and the offsite backup.

```bash
python3 - <<'PY'
import getpass
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile

profile = Path("data/wt-browser-profile")
login = getpass.getpass("Gaijin email: ").strip()
password = getpass.getpass("Gaijin password: ")
if not login or not password:
    raise SystemExit("Both Gaijin credentials are required.")
with NamedTemporaryFile(mode="w", dir=profile, delete=False) as secret:
    json.dump({"login": login, "password": password}, secret)
os.replace(secret.name, profile / "gaijin-login.json")
PY
```

The parser reads the file on the next recovery attempt. Complete any
verification Gaijin requests in the parser's VNC window.

StatShark automatically clicks the standard checkbox on a confirmed Cloudflare
challenge page, at most twice per navigation and within the browser timeout.
If verification still fails, the browser window is shown for a manual check.
Use the bot browser's VNC port `127.0.0.1:5901` for this check. The application
token remains in the browser.

`wtbot` serves Discord and the website. The `parsers` service runs the War
Thunder sources and replay ingest. It owns the War Thunder browser session and
the request queues for the site and replay CDN. The services share SQLite and
communicate over a private Unix socket.

```bash
docker compose stop parsers
docker compose start parsers
```

Discord, the website, and stored data remain available while parsers are
stopped. On-demand War Thunder and replay fetches resume when the service
returns. The private `/api/stats` endpoint shows `parserService.online`.

`wtbot` restarts after a crash (`restart: unless-stopped`);
`docker compose stop` is a clean shutdown (SIGTERM). The `backup` service puts
a checked copy of the database into `./backups` every day at
`WTBOT_BACKUP_TIME` (default 01:30 in `TZ`, default UTC) and keeps the last 3.
The squadron setup model's daily training batch also starts at 01:30 in `TZ`.

Updating: tag the running image for rollback
(`docker tag wtbot:latest wtbot:pre-<version>`), take a one-off backup (below)
and make sure the file is there. Stop `parsers` before updating the image,
then run `docker compose up -d --build`. A schema
migration cannot be undone: the previous image will not open the new
database, rollback means the backup ([docs/database.md](docs/database.md)).

The image does not update itself, and its Chromium visits warthunder.com and
StatShark: browser and Debian security fixes arrive only with a rebuild
without the layer cache (otherwise the `apt-get` layer stays old) — every one
or two weeks `docker compose build --pull --no-cache` and
`docker compose up -d`, preferably outside the evening squadron battles.

The optional replay relays use an existing private FRP transport to download
from additional source IPs. The direct connection remains available and
all routes share the same CDN limiter. See [replay relay setup](tools/replay-relays/README.md).

## Development

```bash
npm ci
npm --prefix frontend ci
cp .env.example .env     # Windows: copy; fill in TOKEN and WT_COOKIE
npm run dev              # bot + site http://127.0.0.1:3000 + parsers
```

There is one production database — the bot's in Docker; do not run a local
bot with the same `TOKEN`, or Discord announcements will be doubled. If your
checkout is the directory the compose project runs from, its `data/` is the
running bot's data: `npm run dev`, `npm run battle` and backfill write to the
production database.

- SPA on the server's data without a local database: `WTBOT_API_URL` (the
  site's address behind the reverse proxy) and `WTBOT_API_TOKEN` (its
  `WEB_TOKEN`) in `.env`, then `npm run dev:web` →
  `http://127.0.0.1:5173/`.
- Site on the `DB_PATH` database without the bot: `npm run site` →
  `http://127.0.0.1:3210/`. Stop with `Ctrl+C`.

## Checks

```bash
npm run build            # backend into dist/ (no tests)
npm run verify           # typecheck, npm test and all offline smoke checks
npm run verify:workers:dist
npm run build:web        # SPA into frontend/dist/
npm run test:web         # SPA Vitest suite
```

No network and no writes to the working database: tests and smoke checks use
SQLite `:memory:` and temporary files. CI runs the same on Linux and Windows
(`.github/workflows/ci.yml`) and also builds the Docker image.

## Backup and restore

- One-off backup: `npm run db:backup` or
  `docker compose run --rm --no-deps backup node dist/analysis/db-backup.js /backups 3`
  (without `--no-deps` Compose recreates the running `wtbot` if its
  configuration changed). The copy is made with `VACUUM INTO`, checked with
  `PRAGMA quick_check` and published atomically.
- Restore: stop the bot, check the copy with `quick_check`, rename the current
  `wtbot.db` to `wtbot.db.pre-restore`, put the copy at `DB_PATH`, start the
  bot without `WTBOT_ALLOW_NEW_DB` and check `/health`.
- Offsite (`offsite/`; on with `COMPOSE_PROFILES=offsite` in `.env`, settings
  in `.env.offsite` after `offsite/env.example`): nightly at `OFFSITE_TIME`
  (default 01:30 in the offsite `TZ`), once today's checked SQLite copy is
  published, the `offsite` container
  makes an encrypted restic snapshot of the project directory on Google Drive
  through rclone: the code with its git history, the `.env` files, `data/` and
  `./backups`, without caches, the live database and the browser profile
  (`offsite/exclude`). It keeps 7 daily, 4 weekly and 6 monthly snapshots and
  reads a 31st of the stored data back each night. Snapshots are labelled
  `wtbot` and `/project` on any host, so they go on after a move.
  `docker compose ps` shows it unhealthy after 36 hours without a success.
  By hand:
  `docker compose run --rm offsite now` (or `snapshots`, `init`). Keep the
  password of `.env.offsite` off this host too: without it the backup cannot
  be read.
- Moving to another host: first `docker compose down` here (one `TOKEN`, one
  running bot). Then copy the directory with the bot stopped (`rsync -a`), or
  restore it into an empty directory: in a `git clone` holding `.env.offsite`,
  `docker compose run --rm -v /srv/wtbot:/restore offsite restore /restore`
  (the newest snapshot; its newest `./backups` copy becomes `data/wtbot.db`).
  Then `docker compose up -d --build` there, sign the browser in to Gaijin
  again (step 5 above) and point the reverse proxy or tunnel at the new host.

Replay parts live on the CDN for about two weeks: battles from a longer
downtime cannot be collected any more.

## Security

- By default the site listens only on `127.0.0.1` and rejects a foreign
  `Host` (DNS rebinding) and cross-origin POSTs (CSRF); network mode needs
  `WEB_TOKEN` (Bearer or HTTP Basic password).
- Never publish `.env`, `data/wt-cookies.json` or `data/wtbot.db`: they hold
  tokens, cookies, Discord IDs and battle chat.

## License

GNU AGPL-3.0-or-later, see [LICENSE](LICENSE). Part of `src/wrpl/*` is a port
of [wrpl-inspector](https://github.com/maxsupermanhd/wrpl-inspector)
(AGPL-3.0), `src/wrpl/gm-sync.ts` is based on
[WrplReplayParser](https://github.com/LivingTheDagor/WrplReplayParser) and
Dagor Engine (BSD-3-Clause); origins are in the file headers, license texts in
[LICENSES/](LICENSES/README.md). The site and the dashboard link to the source
code, as the AGPL requires for network services.
