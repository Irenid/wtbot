# War Thunder upstream APIs

`wt:char` is the local CLI for reading Gaijin account and game data (CHAR,
contacts, userstat, inventory, market, wallet, and nick server), War Thunder
Assistant, TSS tournament data, in-game patchnotes, Gaijin Store item prices,
War Thunder Live feeds, official forum JSON, Steam stats/news, game version,
and CDN hashes. The bot's scheduled parsers use the website and replay
transports in [warthunder.com access](wt-access.md).

## Choose a source by task

| Need | Use | Requires and returns |
| --- | --- | --- |
| Resolve exact nicknames ↔ account IDs in batch | [`resolve_nicks`, `resolve_uids`](#contacts-userstat-and-nick-server) | Gaijin CLI session. Batch exact lookup (1–100) via `nick-server.gaijin.net`. |
| Search players by nickname prefix | [`jzx_findUsersByNickPrefix`](#inventory-market-wallet-and-assistant) or [`cln_find_users_by_nick_prefix_json`](#contacts-userstat-and-nick-server) | Assistant search is anonymous (returns up to ~3× requested count across platform shards); Contacts prefix search uses the Gaijin CLI session. Bot code checks local DB first via `WtUserIdResolver`. |
| Read compact player cards (nick, squadron, title, showcase) in batch | [`cln_get_users_terse_info`](#char-reads) | Gaijin CLI session. Accepts 1–100 player IDs separated by `;` or `,` (defaults to own account). |
| Read a player's service record, unlocks, or vehicle statistics | [`ano_get_public_userstat`](#char-reads) or [`jzx_getPublicProfileBin`](#inventory-market-wallet-and-assistant) | Both take a player ID. CHAR uses the Gaijin CLI session and returns decoded `userstat`, `aircrafts`, and `unlocks`. Assistant uses `WT_COMPANION_COOKIE` and returns normalized per-mode and per-vehicle stats. |
| Read any player's hangar state, cosmetics, skins, decals, or wishlist | [`ano_get_bin`, `ano_get_wishlist_json`](#char-reads) | Gaijin CLI session. Optional player ID (defaults to own account). |
| Look up a player's linked PSN / Xbox / Steam external ID, or resolve external IDs back to WT accounts | [`ano_get_external_ids`, `cln_find_users_by_external_id_list`](#char-reads) | Gaijin CLI session. `ano_get_external_ids` maps WT ID → platform IDs; `cln_find_users_by_external_id_list` maps PSN (`p`), Xbox (`x`), or Steam (`s`) IDs → WT `userId` and `nick`. |
| Read global, per-mode, event, or World War player/squadron leaderboards | [`cln_get_leaderboard_json`, `ano_get_leaderboard_json`, `cmn_get_global_leaderboard_modes_json`, `cln_get_events_leaderboard`](#char-reads) | Gaijin CLI session. Global modes (`arcade`, `historical`, `simulation`, `air_*`, `tank_*`, `test_ship_*`, `helicopter_arcade`), World War modes (`ww_users`, `ww_clans`, `ww_countries`), or active event leaderboards. |
| Find a squadron, read its roster, history log, or Squadron Realistic Battles standings | [`cln_clan_find_by_prefix`, `cln_clan_get`, `cln_clans_list_get_short_info`, `cln_clan_get_log`, `cln_clan_get_leaderboard`](#char-reads) | Gaijin CLI session. Leaderboard supports up to 200 rows per page (`start,count`). The [website sources](#official-website-forum-and-replay-cdn) also expose rosters and `_hist`/`_arc` standings. |
| Read live server game configs (`wpcost`, `game_settings`, `shop`, `unlocks`, `items`, etc.) or regional VROMFS packs | [`cmn_get_config_bin`, `cln_get_binary`](#char-reads) | Gaijin CLI session. Supports 20 verified live BLK configs and full `regional` / `regional-lang` VROMFS packs from CHAR. |
| Read Battle Pass, event counters, and userstat unlock definitions/progress | [`GetUserStatDescList`, `GetStats`, `GetUnlocks`](#contacts-userstat-and-nick-server) | Gaijin CLI session (`userstat-proxy-01.gaijin.net`). |
| Read contacts or check friend-request eligibility | [`GetContacts`, `cln_get_allowed_to_be_added_to_contacts`](#contacts-userstat-and-nick-server) | Gaijin CLI session (`contact-proxy-01.gaijin.net`). |
| Read your Gaijin inventory, catalog definitions, GE/SL item prices, or account/machine settings | [`GetInventory`, `GetItemDefsClient`, `GetItemPrices`](#inventory-market-wallet-and-assistant) · [`cln_get_general_blk`, `cln_get_showcases`](#char-reads) | Gaijin CLI session. |
| Search Gaijin Market offers, order book, historical price chart, tags, asset info, market auth policy, or GJN wallet balance | [`cln_market_search`, `cln_market_info`, `cln_get_app_tags`, `cln_books_brief`, `cln_get_pair_stat`, `cln_market_get_asset_class`, `cln_get_user_open_orders`, `cln_get_user_history`, `GetContexts`, `GetContextContents`, `GetAssetClassInfo`, `cmn_check_user_auth`, `GetBalance`](#inventory-market-wallet-and-assistant) · [`wallet_limits`, `store_item_info`](#public-patchnotes-store-live-forum-steam-and-cdn) | Gaijin CLI session (`wallet_limits` and `store_item_info` are public). |
| Find a tournament, its teams, rosters, bracket, group/Swiss stage, match battles, replays, or TSS PvP ratings | [Tournaments API](#tournaments-steam-version-and-cdn) | Anonymous. 18 public TSS endpoints on `tss.warthunder.com/functions.php`. |
| Read in-game patchnotes, Gaijin Store bundle prices, Live.WT camouflages/sights/missions, official forum JSON, Steam stats/news/achievements, game version, or CDN hashes | [`get_patchnotes`, `get_patchnote`, `store_item_info`, `live_feed_regular`, `live_feed_featured`, `live_feed_user`, `live_comments`, `forum_categories`, `forum_news`, `forum_topic`, `replay_claim_categories`, `get_game_version`, `dldata_info`, `GetNumberOfCurrentPlayers`, `GetNewsForApp`, `GetGlobalAchievementPercentagesForApp`, `steam_app_details`](#public-patchnotes-store-live-forum-steam-and-cdn) | Anonymous. |
| Read the website profile by nickname or download server replays | [Official website, forum, and replay CDN](#official-website-forum-and-replay-cdn) | Public HTML profile via WT transport; Replay API needs `WT_COOKIE`. |
| Read telemetry, map markers, mission status, or battle events from the running game | [Local game client on port 8111](#local-game-client) | Running game on the same host. Available fields depend on the active vehicle and mission. |
| Read a vehicle's static characteristics | [War Thunder Vehicles API](#vehicle-catalog-and-reference-sources) or [`cmn_get_config_bin wpcost`](#char-reads) | Public JSON by game `unitId` or list endpoint; live server `wpcost` via CHAR. |
| Read a player's historical vehicle or leaderboard statistics | [StatShark](#statshark) | Existing wtbot browser provider and a War Thunder user ID. |
| Read World War status or rewards configuration | [`cln_ww_global_status`, `cln_ww_global_status_short`, `cln_ww_queue_status`, `cmn_get_config_bin`](#char-reads) | Gaijin CLI session. |

## CLI

Run from the repository root with the npm dependencies installed and a Node.js
version allowed by `engines.node`. Use `list` to see all operation names and
target formats. [Project manifest](../package.json)

```bash
npm run --silent wt:char -- help
npm run --silent wt:char -- list
npm run --silent wt:char -- status
```

`npm run --silent wt:char -- read <operation> [target]` takes one operation and
at most one target. Quote names containing spaces. Keep account, squadron,
replay, and tournament IDs as strings when passing them between calls.
`--silent` suppresses npm's banner for commands that emit JSON. Errors go to
stderr with exit status 1. `help`, `list`, and `status` run locally. In `status`,
`valid` compares the saved token's expiry with the local clock and
`assistantSessionConfigured` reports whether the separate cookie is set. Use
the existing owner permission rules for live checks and bot commands.
[Repository workflow](../AGENTS.md#1-hard-rules--workflow)

### Authentication and storage

| Source | Access |
| --- | --- |
| CHAR, contacts, userstat, inventory, market, asset API, wallet, nick server | Gaijin account JWT from the CLI's GSID sign-in. |
| Assistant nickname search | Anonymous. |
| Assistant profile | Separate authenticated Assistant cookie in `WT_COMPANION_COOKIE`. |
| Tournaments (TSS), patchnotes, Gaijin Store prices, Live.WT, forum JSON, Steam, game version, `dldata.info`, wallet limits, replay claim categories | Anonymous. |
| warthunder.com Replay API | Website session seeded with `WT_COOKIE`. |
| Public website profiles, squadron pages, leaderboards, and season forum post | Public reads through the existing website transports. |
| StatShark player data | Existing browser session in the StatShark provider. |
| Local game telemetry | A running War Thunder client reachable at `127.0.0.1:8111` on the same host. |

The Gaijin CLI session uses these three requests on `https://login.gaijin.net`.
The CLI manages them and prints only the session source and expiry after a
successful `login` or `refresh`. [Gaijin GSID protocol](https://gaijinentertainment.github.io/gaijin-application-platform/basic-concepts/authentication/web_auth_server_browser.html) · [Gaijin JWT refresh](https://gaijinentertainment.github.io/gaijin-application-platform/api-references/permissions-api/token.html#refresh-jwt)

| Request | Input and response | Use |
| --- | --- | --- |
| `POST /proxy/api/gameSession/getGsid` | Form field `factor`. JSON with a temporary `gsid` on success. | Start browser sign-in. |
| `POST /proxy/api/gameSession/getGsidResult` | Form field `gsid`. JSON reports a pending state or includes the account JWT after sign-in. | Poll for completion and create the local CLI session. |
| `POST /api/permissions/refreshJwt` | JSON with the current `jwt`. JSON with the renewed JWT on success. | Renew the saved session. |

Run `npm run --silent wt:char -- login` when a new Gaijin CLI session is needed.
Open the loopback link in a browser on the same machine and complete sign-in
on Gaijin's site within ten minutes. The CLI carries the GSID in the browser
redirect.

| OS | Session path |
| --- | --- |
| Linux and other Unix-like systems | `$XDG_STATE_HOME/wtbot-char/session.json` when set to an absolute path, otherwise `~/.local/state/wtbot-char/session.json`. |
| Windows | `%LOCALAPPDATA%\wtbot-char\session.json` when set to an absolute path, otherwise `%USERPROFILE%\AppData\Local\wtbot-char\session.json`. |

The session is stored atomically under a file lock with mode `0600` on Unix.
Normal reads reuse it until two minutes before the JWT's expiry. During renewal,
the client checks that the renewed JWT belongs to the same account. A fresh
token rejected by an upstream service (`401`, `TOKEN_EXPIRED`, `INVALID_TOKEN`,
or `TOKEN_REQUIRED`) triggers one refresh and one replay of the failed read.
If Gaijin rejects the refresh, normal reads can prompt for a new sign-in.
`npm run --silent wt:char -- refresh` attempts renewal without an interactive login.

For `jzx_getPublicProfileBin`, configure the authenticated Assistant session
in the local environment or private `.env` under `WT_COMPANION_COOKIE`.
The profile provider uses this credential only for Assistant. Keep the
session file, cookies, and own-account payloads local. [War Thunder Assistant](https://warthunder.com/en/community/assistant)

Gaijin publishes developer onboarding and the authentication protocols. The
CHAR and Gaijin service contracts below were verified against the live services
with an authorized account. Eligibility for application credentials and access
to specific game operations should be confirmed with Gaijin. [Gaijin developer onboarding](https://gaijinentertainment.github.io/gaijin-application-platform/quick-start/getting_started.html)

## Common workflows

**Player lookup and stats.** Resolve exact nicknames in batch with Nick Server
(or search prefixes anonymously with Assistant), then query service record,
hangar/cosmetics, compact cards, or global leaderboard rank.

```bash
npm run --silent wt:char -- read resolve_nicks 'Phly,PhlyDaily'
npm run --silent wt:char -- read jzx_findUsersByNickPrefix 'PlayerName'
npm run --silent wt:char -- read cln_get_users_terse_info '20264233;32595977'
npm run --silent wt:char -- read ano_get_public_userstat "$wt_player_id"
npm run --silent wt:char -- read ano_get_bin "$wt_player_id"
npm run --silent wt:char -- read ano_get_leaderboard_json "$wt_player_id/historical/each_player_victories/value_total"
```

**Squadron roster, log, or standings.** Resolve a tag or name, fetch up to 200
standings rows per page, inspect full rosters, or read the squadron log.

```bash
npm run --silent wt:char -- read cln_clan_find_by_prefix 'tag:Phly'
npm run --silent wt:char -- read cln_clan_get 'Phlying Circus'
npm run --silent wt:char -- read cln_clan_get_leaderboard '0,200'
npm run --silent wt:char -- read cln_clan_get_log "$clan_id/20"
```

**Market price history and order book.** Find an item's `hash_name` via
`cln_market_search`, then inspect live bid/ask depth and hourly/daily GJN trade
history.

```bash
npm run --silent wt:char -- read cln_market_search 'IS-7'
npm run --silent wt:char -- read cln_books_brief 'ugcitem_1000859'
npm run --silent wt:char -- read cln_get_pair_stat 'ugcitem_1000859'
npm run --silent wt:char -- read GetAssetClassInfo 1000859
```

**Tournament schedule, teams, and replay session IDs.** Discover `tournamentID`
from `GetActiveTournaments`, inspect teams (`GetListAllTeam`, `infoTeam`),
bracket/Swiss tables, and pull per-match battle replay session IDs with
`getListAllBattles`. For Swiss matches, pass `Swiss` with a capital `S`.

```bash
npm run --silent wt:char -- read GetActiveTournaments
npm run --silent wt:char -- read DetailTournament "$wt_tournament_id"
npm run --silent wt:char -- read get_shedule_matches "$wt_tournament_id"
npm run --silent wt:char -- read getListAllBattles "$wt_tournament_id/$match_id/Winner"
npm run --silent wt:char -- read rating_user 'tank/0'
```

**Game version and Steam online count.**

```bash
npm run --silent wt:char -- read get_game_version production
npm run --silent wt:char -- read GetNumberOfCurrentPlayers |
  node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).data.response.player_count'
```

**Server replay.** For an already imported match, use the stored replay data
and reports. For a live lookup, use the website session and existing replay
transport to find `sessionId`, resolve `replay_parts`, and download each part
from the CDN. [Replay sources and ingest](wt-access.md#parser-sources-and-scheduler)

## CHAR reads

Production CHAR hosts (`char.vromfs.bin_u/config/network.blkx`) are
`https://char-lw-nl-005-{2..5}.warthunder.com`. The CLI uses
`https://char-lw-nl-005-2.warthunder.com`, with the operation in the `action`
header, the account JWT in `token`, and `lang: en`. `PC` in the table means
both `platform: PC` and `platform_id: 2`. [CHAR protocol research](https://github.com/FURRO404/WT_KNOWLEDGE_DOCS/blob/master/docs/05-char-server-api.md)

| Operation | Target | Request | Response | Use |
| --- | --- | --- | --- | --- |
| `ano_get_public_userstat` | Optional player ID, defaults to own account | `GET /json`, `userId` | FAT BLK with `nick`, `userstat`, vehicles in `aircrafts`, and `unlocks`. | Build a player card or read their service record. |
| `ano_get_bin` | Optional player ID, defaults to own account | `GET /json`, `userId` | FAT BLK with `registerTime`, `hangar`, `weapons`, `modifications`, `crews`, `decals`, `attachables`, `resourcesInfo`, and `weaponPresets`. | Inspect any account's hangar state, skins, decals, and decorations. |
| `ano_get_wishlist_json` | Optional player ID, defaults to own account | `GET /json`, `userId` | JSON with `userId` and `units`. An empty wishlist is valid. | Show a player's vehicle wishlist. |
| `ano_get_external_ids` | Optional player ID, defaults to own account | `GET /json`, `userId` | FAT BLK with `externalIds` (`p` PSN, `x` Xbox, `s` Steam); empty block when none linked. | Resolve a player's console or Steam platform ID. |
| `cln_find_users_by_external_id_list` | `p\|x\|s/<id1[;id2...]>` (1–100 IDs) | `POST /char`, PC, `externalIdType` (`p`/`x`/`s`), `externalIdList` (`;` or `,`), empty FAT BLK | FAT BLK keyed by WT `userId` with `{ id, nick }`. | Batch-resolve PSN, Xbox, or Steam external IDs to War Thunder accounts. |
| `cln_clan_get` | Squadron name or numeric squadron ID | `GET /json`, PC, `clanName` or `clanId` | FAT BLK with squadron card, `members`, `member_ratings`, and `astat`. | Display one squadron, its membership, and SRE ratings. |
| `cln_clan_find_by_prefix` | Name prefix or `tag:<prefix>` | `GET /json`, PC, `namePrefix` or `tagPrefix`, `start: 0`, `count: 20`, `shortMode: on` | FAT BLK with the first page of matches. | Find a squadron and its ID from a partial name or tag. |
| `cln_clan_get_leaderboard` | Optional `start[,count]` (default `0`, `count` 1–200 default `20`) | `GET /json`, PC, `start`, `count`, `sortField: dr_era5_hist`, `seasonOrdinalNumber: -1`, `shortMode: on` | FAT BLK with Squadron Realistic Battles standings page. | Compare squadrons and track current-season standings. |
| `cln_clans_list_get_short_info` | 1–50 squadron IDs separated by `,` or `;` | `POST /char`, PC, `application/octet-stream`, FAT BLK with repeated string `clanId` | FAT BLK with compact squadron cards. | Populate a list or tooltip with compact squadron data. |
| `cln_clan_get_log` | `squadronId[/count[/lastMark]]` (`count` 1–100 default `20`) | `POST /char`, PC, `application/octet-stream`, FAT BLK `{ _id, count, events: "create;info", last? }` | FAT BLK with `lastMark` and `log` entries. | Read public squadron history and creation/info changes. |
| `cln_get_showcases` | Own account | `GET /json` | FAT BLK with showcase data. | Read the displays configured on your profile. |
| `cln_get_users_terse_info` | Optional 1–100 player IDs separated by `;` or `,` (defaults to own account) | `GET /json`, `usersList` (`id1;id2;...`) | FAT BLK keyed by user ID with `nick`, `pilotIcon`, `title`, `clanTag`, `clanName`, `background`, `frame`, and `showcase`. | Batch-resolve compact player cards and squadron tags. |
| `cln_get_partner_executed_unlocks` | Own account | `GET /json` | FAT BLK with partner unlock data. May be empty. | Check unlocks tied to partner integrations. |
| `cln_get_short_user_info_jwt` | Own account | `GET /json`, `infoTypes: playerInfo` | Signed RS256 JWT. The CLI reports status, byte count, and format only (never prints the token). | Supply signed account information to a game service. |
| `cln_get_meta_blk` | None | `GET /json` | BBF3. The CLI exposes decoded metadata in `data.decoded` and raw bytes in `data.base64`. | Inspect metadata and diagnose binary format changes. |
| `cln_get_initial_meta` | None | `POST /char`, PC, `application/octet-stream`, empty FAT BLK | FAT BLK with compression capabilities, binary pack metadata, and storage metadata. | Discover supported compression and storage types. |
| `cln_get_general_blk` | `GBT_GENERAL_SETTINGS` (default), `GBT_GENERAL_STORAGE`, or `GBT_GENERAL_MACHINE_SETTINGS/<40-hex-hash>` | `POST /char`, PC, `application/octet-stream`, `blkType` (and `machineHash` for machine settings), empty FAT BLK | FAT BLK with synchronized account settings, general storage, or per-machine config (discover saved hashes in `cln_get_initial_meta` → `generalBlkMeta.GBT_GENERAL_MACHINE_SETTINGS`). | Read synchronized account or per-machine settings. |
| `cln_get_items_count_for_limit` | Own account | `POST /char`, PC, `application/octet-stream`, empty FAT BLK | FAT BLK with limited-item purchase counters (empty when none). | Check account item limit counters. |
| `cmn_get_config_bin` | Optional config name (default `ww_rewards`) | `GET /json`, `configname` header (16 MiB body cap) | FAT BLK `{ configVersion, body }`. Verified names: `ww_rewards`, `clan_rewards`, `game_settings`, `items`, `wpcost`, `rank`, `shop`, `unlocks`, `decals`, `attachable`, `skins`, `warpoints`, `pve_awards`, `crew_skills`, `modifications`, `mislist`, `bots`, `dynamic`, `unittags`, `default_user`. | Read live server configs, BR/economy tables (`wpcost`), tech tree (`shop`), and `clanDuel` rules (`game_settings`). |
| `cln_get_binary` | Optional pack name `regional` (default) or `regional-lang` | `GET /json`, PC, `name` header (12 MiB body cap) | Raw VROMFS archive (`VRFs`, ~1.1 MB `regional` / ~4.2 MB `regional-lang`). The CLI emits `{ magic, sha256 }` metadata; other packs (`aces`, `char`, `game`, `gui`, `lang`, `lang_extra`, `mis`, `webUi`, `wwdata`) return `FULL_DOWNLOAD_DENIED`. | Inspect or hash live regional VROMFS packs. |
| `cln_ww_global_status` | None | `GET /json` | JSON with full World War status. | Display the current state of World War mode. |
| `cln_ww_global_status_short` | None | `POST /char`, empty HTTP body | JSON with summarized World War status. | Refresh a compact World War indicator. |
| `cln_ww_queue_status` | None | `GET /json` | JSON with World War queue status. | Display or diagnose the matchmaking queue. |
| `cln_get_price_ex` | None | `GET /json`, PC (28 MiB body cap) | FAT BLK with game price and localization tables. | Read game catalog prices and localized labels. |
| `cln_get_news_ex` | None | `GET /json`, PC | Text with a 16-digit hexadecimal version prefix and quoted fields. | Read in-game news and identify updates by version. |
| `cln_get_events_leaderboard` | `event[/sortField[/start[/count[/clan[/tournamentMode]]]]]` (defaults: `wins/0/20/false/TM_NONE`) | `GET /json`, PC, flat headers (`event`, `sortField`, `start`, `count`, `inverse: false`, `clan`, `tournamentMode`, `version: 1`, `targetPlatformFilter: ""`) | FAT BLK with `version`, `lastUpdateTime`, `superiorityBattlesThreshold`, `endOfList`, and leaderboard rows when active. `sortField`: `wins`, `rating`, `battles`, `akills`, `gkills`, `wpEarned`, `totalKills`, `fastlap`, `superiority`; `tournamentMode`: `TM_NONE`, `TM_NONE_RACE`, `TM_ELO_PERSONAL`, `TM_ELO_GROUP`, `TM_DOUBLE_ELIMINATION`. | Read active event or tournament leaderboards directly from CHAR. |
| `cmn_get_global_leaderboard_modes_json` | Optional `appId`: `1134` (default WW users), `1135` (WW clans), `1136` (WW countries), `1231` (custom events) | `POST /char`, `appid` header | JSON with `startTime`, `modes`, `tables`, `tablesIndexes`, `groups`, and `details`. | Discover available World War and custom leaderboard tables. |
| `cln_get_leaderboard_json` | Optional `mode[/category[/start[/count[/valueType]]]]` (default `historical/each_player_victories/0/20/value_total`) | `POST /char`, `appId` header (`0` standard, `1134`–`1136` WW), JSON body `{ valueType, resolveNick: true, gameMode, start, count, category, platformFilter: "" }` (plus `table: "season"` for WW) | JSON keyed by player or squadron name with `idx`, `_id`, and stat blocks. | Read global per-mode or World War leaderboards. |
| `ano_get_leaderboard_json` | Optional `[playerId[/mode[/category[/valueType]]]]` (omit or `-` for own account) | `POST /char`, `appId` and `userId` headers, JSON body with `count: 0` | JSON with the requested player's leaderboard row (`self: true`, `idx`, stats) or `{ endOfList }`. | Look up one player's global or World War leaderboard standing. |

An empty FAT BLK is the eight bytes `01 00 01 00 00 00 00 00`. Supported global
leaderboard modes are `arcade`, `historical`, `simulation`, `air_arcade`,
`air_realistic`, `air_simulation`, `tank_arcade`, `tank_realistic`,
`tank_simulation`, `test_ship_arcade`, `test_ship_realistic`,
`helicopter_arcade`, plus World War modes `ww_users`, `ww_users_manager`,
`ww_users_clan`, `ww_clans`, and `ww_countries`. `valueType` is `value_total`
(all-time) or `value_inhistory` (monthly). [Squadron client request](https://github.com/gszabi99/War-Thunder-Datamine/blob/master/gui.vromfs.bin_u/scripts/clans/claninfo.nut) · [Leaderboard client](https://github.com/gszabi99/War-Thunder-Datamine/blob/master/gui.vromfs.bin_u/scripts/leaderboard/requestleaderboarddata.nut) · [World War client request](https://github.com/gszabi99/War-Thunder-Datamine/blob/master/gui.vromfs.bin_u/scripts/worldwar/operations/model/wwglobalstatus.nut)

## Contacts, userstat, and nick server

These separate Gaijin backend services accept the same CLI account JWT. Their
production hosts come from `char.vromfs.bin_u/config/network.blkx` (secondary
replicas `-02` also exist for contacts and userstat).

| Operation | Target | Request | Response | Use |
| --- | --- | --- | --- | --- |
| `GetContacts` | Own account | `POST https://contact-proxy-01.gaijin.net/json`, headers `action`, `appid: 1067`, `token`, JSON-RPC 2.0 body `{ jsonrpc: "2.0", id: 1, method: "GetContacts", groups: ["warthunder"] }` | JSON object of contact groups (`{}` when empty). | Read the signed-in account's War Thunder contact groups. |
| `cln_find_users_by_nick_prefix_json` | Nickname prefix | `POST https://contact-proxy-01.gaijin.net/json`, headers `action`, `appid: 1067`, `token`, JSON `{ nick, max_count: 50, ignore_case: true }` | JSON `{"<uid>": "<nick>", ...}` map. | Authenticated case-insensitive player prefix search. |
| `cln_get_allowed_to_be_added_to_contacts` | 1–50 player IDs separated by `,` or `;` | `POST https://contact-proxy-01.gaijin.net/json`, headers `action`, `appid: 1067`, `token`, JSON `{ uids: [...] }` | JSON `{ ata: ... }`. | Check whether players allow contact requests. |
| `GetUserStatDescList` | None | `POST https://userstat-proxy-01.gaijin.net/char`, headers `action`, `appid: 1067`, `language: english`, `token` | JSON `{ response: { stats, unlocks } }` (~205 KB). | Read Battle Pass, event, and trophy userstat schemas. |
| `GetStats` | Optional `appId`: `1067` (default) or `1231` (custom leaderboards) | `POST https://userstat-proxy-01.gaijin.net/char`, headers `action`, `appid`, `token` | JSON `{ response: { timestamp, userid, stats } }`. | Read own Battle Pass, seasonal, and event stat counters. |
| `GetUnlocks` | Own account | `POST https://userstat-proxy-01.gaijin.net/char`, headers `action`, `appid: 1067`, `token` | JSON `{ response: { timestamp, personalUnlocks, unlocks } }`. | Read own userstat unlock stages and claimable rewards. |
| `resolve_nicks` | 1–100 exact nicknames separated by `,` | `POST https://nick-server.gaijin.net/public/resolve/nicks`, header `Authorization: Bearer <JWT>`, JSON `{ nicks: [...] }` | JSON `{ status: "OK", result: { "<nick>": <uid>, ... } }`. | Batch exact nickname-to-ID resolution. |
| `resolve_uids` | 1–100 positive player IDs separated by `,` or `;` | `POST https://nick-server.gaijin.net/public/resolve/uids`, header `Authorization: Bearer <JWT>`, JSON `{ ids: [<uint64>, ...] }` | JSON `{ status: "OK", result: { "<uid>": "<nick>", ... } }`. | Batch player-ID-to-nickname resolution. |

## Inventory, market, wallet, and Assistant

Inventory (`inventory-proxy-01..02.gaijin.net/char`), Market
(`market-proxy.gaijin.net/web` and `/assetAPI`), and Wallet
(`wallet.gaijin.net`) all authenticate with the CLI's Gaijin JWT.

| Operation | Target | Request | Response | Use |
| --- | --- | --- | --- | --- |
| `GetInventory` | Own account | `POST https://inventory-proxy-01.gaijin.net/char`, headers `action`, `appid: 1067`, `token` | JSON `{ response: { success, item_json } }`. | List items in the signed-in account's Gaijin inventory. |
| `GetItemDefsClient` | Optional comma-separated item definition IDs (default `300016`) | `POST https://inventory-proxy-01.gaijin.net/char`, headers `action`, `appid: 1067`, `token`, JSON `{ itemdefids, language: "english" }` | JSON with the catalog in `response.itemdef_json` (~2.7 MB, ~2,470 definitions). | Resolve item definition IDs, icons, and workshop skin UUIDs (`meta`). |
| `GetItemPrices` | Optional currency `WTE` (Golden Eagles, default) or `WTS` (Silver Lions) | `POST https://inventory-proxy-01.gaijin.net/char`, headers `action`, `appid: 1067`, `currency`, `token` | JSON `{ response: { itemPrices } }`. | Read in-game GE or SL item store prices. |
| `cln_market_search` | Optional search text (default `decal`) | `POST https://market-proxy.gaijin.net/web`, form `action`, `token`, `text`, `skip=0`, `count=20`, `language=en_US`, `options=any_sell_orders`, `appid_filter=1067` | JSON with matching listings in `response.assets` (including `hash_name`, `price`, `depth`, `tags`). | Search current marketplace listings by text. |
| `cln_market_info` | None | `POST https://market-proxy.gaijin.net/web`, form `action`, `token`, `language=en_US` | JSON `{ response: { auction, games, marketFee, maxPrice, minPrice, success } }`. The CLI strips `marketUserToken` before printing. | Read global marketplace fees, limits, and supported games. |
| `cln_get_app_tags` | None | `POST https://market-proxy.gaijin.net/web`, form `action`, `token`, `appid=1067`, `language=en_US`, `version=2` | JSON `{ response: { success, tags } }`. | Read all War Thunder marketplace filter categories and tags. |
| `cln_books_brief` | Market `hash_name` (e.g. `ugcitem_1000859`) | `POST https://market-proxy.gaijin.net/web`, form `action`, `token`, `appid=1067`, `market_name` | JSON `{ response: { BUY, SELL, depth, type, success } }`. | Read best bid/ask prices and order book depth for an item. |
| `cln_get_pair_stat` | Market `hash_name` | `POST https://market-proxy.gaijin.net/web`, form `action`, `token`, `appid=1067`, `market_name`, `currencyid=gjn` | JSON `{ response: { "1h", "1d", success } }`. | Read hourly and daily GJN price and volume history. |
| `cln_market_get_asset_class` | Market `hash_name` | `POST https://market-proxy.gaijin.net/web`, form `action`, `token`, `appid=1067`, `name` | JSON `{ response: { asset_class, success } }`. | Resolve a marketplace `hash_name` to its asset class descriptors. |
| `cln_get_user_open_orders` | Own account | `POST https://market-proxy.gaijin.net/web`, form `action`, `token` | JSON with the signed-in account's active market orders. | Inspect your open buy/sell orders. |
| `cln_get_user_history` | Optional offset `skip` (default `0`, `count=20`) | `POST https://market-proxy.gaijin.net/web`, form `action`, `token`, `count=20`, `skip` | JSON `{ response: { events, success } }`. | Read your marketplace trade history. |
| `GetContexts` | None | `POST https://market-proxy.gaijin.net/assetAPI`, form `action`, `token`, `appid=1067` | JSON `{ result: { contexts, success } }`. | List War Thunder marketplace inventory contexts. |
| `GetContextContents` | Optional `contextId` (default `1`) | `POST https://market-proxy.gaijin.net/assetAPI`, form `action`, `token`, `appid=1067`, `contextid` | JSON `{ result: { assets, success } }`. | Read your tradable items in a marketplace context. |
| `GetAssetClassInfo` | Positive `itemdefid` | `POST https://market-proxy.gaijin.net/assetAPI`, form `action`, `token`, `appid=1067`, `language=en_US`, `class_name0=__itemdefid`, `class_value0=<id>`, `class_count=1` | JSON `{ result: { asset, success } }`. | Read full marketplace asset metadata, icon URL, descriptions, and tags. |
| `cmn_check_user_auth` | Own account | `POST https://market-proxy.gaijin.net/market`, form `action`, `token` | JSON with `userId`, `roles`, `nick`, `country`, `2step`, `wealthy_gjn`, `email_verified`, `ext_user_tags`, `deniedTags`, and `policy`. The CLI strips `mail` before printing. | Check account market roles, country, 2FA, and policy restrictions. |
| `GetBalance` | Own account | `GET https://wallet.gaijin.net/GetBalance`, header `Authorization: BEARER <JWT>` | JSON `{ status: "OK", user_id, balance }`. | Read your Gaijin Coin (GJN) wallet balance. |
| `jzx_findUsersByNickPrefix` | Nickname prefix | Anonymous `GET https://companion-app.warthunder.com/call/`, `classname=eaw_Contacts`, `method=jzx_findUsersByNickPrefix`, `nick`, `count=100`, `v=9` | JSON ID-to-nickname map (upstream merges platform shards and returns up to ~3× `count`, e.g. 300 rows). The CLI emits normalized player references. | Anonymously resolve a nickname prefix to `wtUserId`. |
| `jzx_getPublicProfileBin` | Positive player ID | `GET` on the same Assistant route, `classname=eaw_ProfileBin`, `method=jzx_getPublicProfileBin`, `userid`, `bin=true`, `lang=en`, `v=7`, `WT_COMPANION_COOKIE` | Protobuf with the public service record. The CLI emits `{ player, data }`. | Read per-mode and per-vehicle stats, level, and title. |

An anonymous Assistant profile request (or one carrying only the Gaijin JWT)
returns HTTP 400 with `AUTH_RESPONSE_STATUS_IS_LOGINERROR`. CHAR
`ano_get_public_userstat` provides a separate service record for the same
player ID without `WT_COMPANION_COOKIE`. [Assistant provider](../src/player-stats/providers/companion-profile.ts)

## Tournaments, Steam, version, and CDN

### TSS Tournaments API

The anonymous tournament service is `https://tss.warthunder.com/functions.php`.
POST parameters are form-encoded. The service labels JSON as `text/html`.
Tournament, team, match, and group IDs are positive integers and timestamps use
Unix seconds. `GetActiveTournaments` supplies the `tournamentID` values used by
the other operations. For Swiss matches, `typeBracket` / `typeMatch` must use
capitalized `Swiss` (lowercase `swiss` returns empty). [War Thunder Tournaments](https://tss.warthunder.com/) · [TSS wire contract](https://github.com/FURRO404/WT_KNOWLEDGE_DOCS/blob/master/docs/10-sre-tss-info.md)

| Operation | Target | Method and fields in addition to `action` | Response | Use |
| --- | --- | --- | --- | --- |
| `GetActiveTournaments` | None | `POST` | Tournament entries in `data` (upcoming + ~29 days finished). | Discover tournaments and get a `tournamentID`. |
| `DetailTournament` | `tournamentId` | `GET`, `id` | Flat JSON with mode, rules, maps, allowed vehicles (`allTechnics`), and teams. | Display the full tournament card. |
| `get_about_info` | `tournamentId` | `POST`, `tournamentId` | `data.tournaments`, rating gates (`rating_a`/`rating_b`), schedules, rewards, missions. | Check registration conditions and prizes. |
| `GetListAllTeam` | `tournamentId` | `POST`, `tournamentID` | `listTeamsReady`, `listTeamsNotReady`, `listTeamsId`. | List confirmed and unconfirmed teams. |
| `searchAllTeam` | `tournamentId` | `POST`, `tournamentID` | `listTeams` with real `usersCount`, `confirmed`, and password requirement. | Inspect unconfirmed teams and member counts. |
| `infoTeam` | `tournamentId/teamId` | `POST`, `tournamentID`, `teamID` | `users_team[]` (`userID`, `nick`, `role`, `pvp_ratio`) and `param_team`. | Read a tournament team's roster and player TSS ratings. |
| `get_shedule_matches` | `tournamentId` | `POST`, `tournamentId` | `data.all_teams` and `data.all_matches` (elimination events). | Build the elimination bracket and match schedule. |
| `GetArraySwissData` | `tournamentId[/groupId]` (default group `1`) | `POST`, `tournamentID`, `id_group` | `data.GroupStage` and `data.GroupMatch`. | Show Swiss standings and match pairings. |
| `GetArrayGroupData` | `tournamentId[/groupId]` (default group `1`) | `POST`, `tournamentID`, `id_group` | Full group stage tables and matches. | Show group stage standings and pairings. |
| `GetArrayGroupDataShort` | `tournamentId[/groupId]` (default group `1`) | `POST`, `tournamentID`, `id_group` | Compact group stage tables and matches. | Refresh compact group stage data. |
| `GetArrayBracketData` | `tournamentId` | `POST`, `tournamentID` | Nested elimination bracket tree (`countRoundWinner`, `bracket`, `countRoundLooser`). | Render a tournament bracket tree. |
| `GetArrayBracketDataShort` | `tournamentId` | `POST`, `tournamentID` | Compact elimination bracket tree. | Refresh a compact bracket tree. |
| `get_bracket_youtube` | `tournamentId` | `POST`, `tournamentId` | Combined `group` and `bracket` objects. | Fetch broadcast bracket and group data in one call. |
| `getListAllBattles` | `tournamentId/matchId/typeBracket` | `GET`, `tournamentID`, `idMatch`, `typeBracket` | JSON array of battles `{ name, url, winner, statusReplay, host, teamA, teamB }`, where `url` is the decimal replay session ID. | Resolve replay session IDs for a tournament match. |
| `getInfoMatch` | `tournamentId/matchId/typeMatch` | `GET`, `tournamentID`, `idMatch`, `typeMatch` | `data` with team rosters (`listDictTeamA`/`B`), `matchParametrs` (mission/map), `lisUnits`, scores, and times. | Inspect one tournament match in detail. |
| `tournamentInfoAll` | `tournamentId/matchId/typeMatch` | `POST`, `tournamentID`, `idMatch`, `typeMatch` | `data.matchResults` per-player statistics for the match. | Read per-player match stats. |
| `GetStatsTournamentShort` | `tournamentId` | `POST`, `tournamentID` | Final placings in `readyTopTeamsTournament` and match statistics. | Show results of a completed tournament. |
| `rating_user` | Optional `[type[/page]]` (`tank`\|`aircraft`\|`ship`\|`mixed`, default `tank/0`) | `POST`, `type`, `page` | `data.rating` with `ab`, `rb`, and `hb` lists (50 players per page). | Read the public TSS PvP rating leaderboard. |

### Public patchnotes, store, Live, forum, Steam, and CDN

| Operation | Target | Request | Response and use |
| --- | --- | --- | --- |
| `get_patchnotes` | Optional `lang[/platform]` (default `en/pc`; platforms: `pc`, `ps4`, `ps5`, `xboxOne`, `xboxScarlett`) | Anonymous `GET https://newsfeed.gap.gaijin.net/api/patchnotes/warthunder/{lang}/?platform={platform}` | Official in-game patchnotes and news index (`status: 200`, `result[]` with `id`, `version`, `title`, `kind`, `date`, `thumb`). |
| `get_patchnote` | `patchnoteId[/lang[/platform]]` (default `en/pc`) | Anonymous `GET https://newsfeed.gap.gaijin.net/api/patchnotes/warthunder/{lang}/{id}/?platform={platform}` | Full structured patchnote body (`status: 200`, `result`). |
| `store_item_info` | 1–70 Gaijin Store bundle GUIDs separated by `,` or `;` | Anonymous `POST https://api.gaijinent.com/item_info.php`, form `guids[]=<guid>&special=1` | Live Gaijin Store bundle prices, currencies, titles, URLs, and availability in `items[guid]` (same endpoint used by in-game `shopItemInfo.nut`). |
| `live_feed_regular` | Optional `content[/sort[/page[/limit[/search]]]]` (`content`: `all`, `image`, `video`, `quote`, `camouflage`, `sight`, `mission`, `location`, `model`, `sound`, `controls`; `sort`: `created`, `rating`, `comments`, `downloads`; default `all/created/0/20`) | Anonymous `GET https://live.warthunder.com/api/feed/get_regular/` | War Thunder Live posts (`status: "OK"`, `data.list[]`) including skins, sights, missions, and author metadata. |
| `live_feed_featured` | Optional `content[/page[/limit]]` (default `all/0/20`) | Anonymous `GET https://live.warthunder.com/api/feed/get_featured/` | Featured War Thunder Live posts (`data.list[]`). |
| `live_feed_user` | `userId[/content[/sort[/page]]]` (default `all/created/0`) | Anonymous `POST https://live.warthunder.com/api/feed/get_user/` | War Thunder Live posts published by a specific user ID (`data.list[]`). |
| `live_comments` | `postId/langGroup` | Anonymous `POST https://live.warthunder.com/api/comment/get_list/` | Comments (`data.list[]`, `count`) on a War Thunder Live post. |
| `forum_categories` | None | Anonymous `GET https://forum.warthunder.com/categories.json` | Official War Thunder Discourse forum category tree (`category_list.categories`). |
| `forum_news` | Optional `page` (`0..100`, default `0`) | Anonymous `GET https://forum.warthunder.com/c/official-news-and-information/7.json` | Official News, Development Blogs, and Updates topic list (`topic_list.topics`). |
| `forum_topic` | Positive `topicId` | Anonymous `GET https://forum.warthunder.com/t/{topicId}.json` | Full Discourse forum topic with posts (`post_stream.posts`). |
| `replay_claim_categories` | None | Anonymous `GET https://warthunder.com/en/api/replay/claim_categories` | Official replay report categories map (`{"1": ..., "2": ..., "3": ...}`). |
| `GetNumberOfCurrentPlayers` | None | Anonymous `GET https://api.steampowered.com/ISteamUserStats/GetNumberOfCurrentPlayers/v1/?appid=236390` | War Thunder Steam concurrent players in `data.response.player_count` (`result=1`). [Steamworks API](https://partner.steamgames.com/doc/webapi/ISteamUserStats#GetNumberOfCurrentPlayers) |
| `GetNewsForApp` | Optional count `1..20` (default `5`) | Anonymous `GET https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid=236390&count=<n>` | War Thunder Steam news feed in `data.appnews.newsitems`. |
| `GetGlobalAchievementPercentagesForApp` | None | Anonymous `GET https://api.steampowered.com/ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2/?gameid=236390` | Global Steam unlock percentages for War Thunder achievements (`achievementpercentages.achievements`). |
| `steam_app_details` | None | Anonymous `GET https://store.steampowered.com/api/appdetails?appids=236390&filters=basic,dlc,release_date` | Steam Store metadata and DLC app ID list for War Thunder (`236390.data`). |
| `get_game_version` | Optional tag `production` (default) or `dev` | Anonymous `GET https://yupmaster.gaijinent.com/yuitem/get_version.php?proj=warthunder&tag=<tag>` | Current live or dev client version string wrapped as `{ tag, version }`. |
| `dldata_info` | None | Anonymous `GET https://public-configs.warthunder.com/production/dldata.info` | Production skins and decals CDN hash manifest parsed to `{ decal, skin }`. |
| `wallet_limits` | None | Anonymous `GET https://trade.gaijin.net/config/wallet_limits.json` | Public Gaijin Wallet limits (`soft_limit`, `hard_limit`, `op_limit`). |

## Read responses and errors

| CLI reads | JSON on stdout |
| --- | --- |
| CHAR, contacts, userstat, inventory, market, wallet, nick server, tournaments, patchnotes, store, Live, forum, Steam, version, CDN | An envelope `{ status, bytes, format, data }` for data-bearing results. `status` is the HTTP status and `bytes` is the received body size. `cln_get_short_user_info_jwt` emits metadata only; `cln_get_binary` emits VROMFS `{ magic, sha256 }` metadata. |
| Assistant nickname search | Array of player references (`nick`, `wtUserId`, `source`, `sourcePlayerId`, nullable `platform`). |
| Assistant profile | `{ player, data }` with resolved player reference and normalized service record. |

- FAT BLK responses convert to JSON-compatible trees (repeated fields become
  arrays). BBF3 preserves unsafe 64-bit integers as decimal strings and fails
  on invalid lengths, IDs, or block layout. [Dagor BBF3 reader](https://github.com/GaijinEntertainment/DagorEngine/blob/main/prog/engine/ioSys/dataBlock/blk_readBBF3.cpp)
- Reads enforce a 20-second deadline (including body). Default body cap is
  8 MiB, raised to 12 MiB for `cln_get_binary`, 16 MiB for `cmn_get_config_bin`
  (e.g. ~8.3 MB `wpcost`), and 28 MiB for `cln_get_price_ex`. Authenticated
  Gaijin reads and `*.warthunder.com` public reads (TSS, Live.WT, forum,
  warthunder.com) share the process-local 1,500 ms War Thunder request queue.

| Signal | Interpretation |
| --- | --- |
| HTTP 200 with `!ERROR:`, `!RETRY`, `status: "ERROR"`, or JSON `error` / `success: false` | The endpoint rejected the read or requested a retry. The CLI exits 1 with status and error code. |
| `INVALID_BLK`, `INVALID_BBF3`, `UNKNOWN_RESPONSE_FORMAT` | Malformed body or changed response format. Check the decoder and expected format. |
| `TOKEN_EXPIRED`, `INVALID_TOKEN`, `TOKEN_REQUIRED`, or HTTP 401 | The CLI refreshes the session once and replays the read. Renew or sign in again if it still fails. |
| Assistant HTTP 400 with `AUTH_RESPONSE_STATUS_IS_LOGINERROR` | Check `WT_COMPANION_COOKIE`. |
| HTTP 429 from a queued source | The read fails and delays future queue slots using `Retry-After` or fallback cooldown. |
| Empty unfiltered first replay page | Check the website session (`WT_COOKIE`). Anonymous requests can return an empty list with HTTP 200. [Replay authentication handling](wt-access.md#session-renewal-and-cookie-jar) |

## Other sources

### Official website, forum, and replay CDN

Website reads use `fetchWtResponse()` or an existing reader that reserves a
War Thunder request slot. The Replay API uses the website session from
`WT_COOKIE`. Feed returned part URLs to the bounded CDN reader.
[wtbot transport and session](wt-access.md) · [Server replay guide](https://wiki.warthunder.com/314-technical-client-and-server-replays)

| Request | Access and response | Use |
| --- | --- | --- |
| `POST https://warthunder.com/en/api/replay` | Website session. JSON filters (`gameType`, `gameMode`, `page`, `limit`, nickname/mission). Returns `items`, `count`, `total_count`. | Find battles by type, player, mission, or time range. |
| `GET https://warthunder.com/en/api/replay/{sessionId}` | Website session. JSON with `replay_parts` URLs when available. | Resolve a server replay's part URLs. |
| `GET https://wt-game-replays.warthunder.com/{hex16}/{NNNN}.wrpl` → `302` to `https://wt-replays-cdnnow.cdn.gaijin.net/{hex16}/{NNNN}.wrpl` | Public CDN binary `.wrpl` part (~2-week retention; pad session ID to 16 lowercase hex digits; use `GET`, not `HEAD`). | Download server replay parts for playback or offline analysis. |
| `GET https://warthunder.com/en/community/userinfo/?nick={nickname}` | Public HTML profile with player statistics (may face Cloudflare challenge; handled by WT transport). | Read a website player card by nickname. |
| `GET https://warthunder.com/en/community/searchplayers?name={prefix}` | Public HTML player search (may face Cloudflare challenge). | Search players on warthunder.com. |
| `GET https://warthunder.com/en/community/getclansleaderboard/dif/{_hist\|_arc}/page/{page}/sort/dr_era5` | Public JSON page with squadron standings, rating fields, and season timestamps. The `/sort/dr_era5` suffix is required (without it the site returns 404). | Collect the website squadron leaderboard (RB `_hist` or AB `_arc`). |
| `GET https://warthunder.com/en/community/claninfo/{name}` | Public HTML squadron page with member details and personal ratings. | Obtain a squadron roster through the website source. |
| `GET https://forum.warthunder.ru/raw/2509/1` | Public raw post text with dated squadron battle season rules and BR stages. | Refresh the squadron battle season calendar. |
| `GET https://forum.warthunder.com/c/official-news-and-information/7.json` and `/t/{topicId}.json` | Public Discourse JSON topic index and post bodies (`cooked`) for official news and patch notes. | Read official War Thunder announcements and changelogs as JSON. |

### Production service hosts (`network.blkx` & `trade.gaijin.net`)

Reference host map from `char.vromfs.bin_u/config/network.blkx` and
`https://trade.gaijin.net/config/circuits.json`:

| Role | Production hosts |
| --- | --- |
| CHAR & WW/global leaderboards | `https://char-lw-nl-005-{2..5}.warthunder.com` (`/json`, `/char`) |
| Contacts | `https://contact-proxy-{01..02}.gaijin.net/json` |
| Userstat | `https://userstat-proxy-{01..02}.gaijin.net/char` |
| Inventory | `https://inventory-proxy-{01..02}.gaijin.net/char` |
| UGC metadata | `https://ugcinfo-proxy-{01..02}.gaijin.net/char` |
| Market web, asset API, ticker | `https://market-proxy.gaijin.net/{web,assetAPI,market,json,char}`, `wss://market-ticker.gaijin.net:4080/ws` |
| Wallet | `https://wallet.gaijin.net/` |
| Nick server | `https://nick-server.gaijin.net/public/resolve/{nicks,uids}` |
| Patchnotes & Store prices | `https://newsfeed.gap.gaijin.net/api/patchnotes/warthunder/`, `https://api.gaijinent.com/item_info.php` |
| Live.WT & Official Forum | `https://live.warthunder.com/api/`, `https://forum.warthunder.com/` |
| Skins/decals & web VROMFS CDNs | `https://dldata-aws.warthunder.com/production/`, `https://dldata-warthunder.cdn.gaijin.net/production/`, `https://webfs{1,2}.cdn.gaijin.net/content/warthunder/webfs/`, `https://wt-ugc.cdn.gaijin.net/` |
| Matchmaking & menu chat (non-HTTP) | `mgate-live-0{1..4}.warthunder.com:7853` / `wss://...:8443` (custom rooms/matching); `chat-lw-nl-0{2..5}.warthunder.com:443` (IRC) |

### Local game client

The running War Thunder client exposes these GET requests at
`http://127.0.0.1:8111`. They need a game session on the same host. Field
availability depends on the active mission and vehicle. Outside an active
match, `/state` returns JSON with `valid: false`. [Local API reference](https://github.com/FURRO404/WT_KNOWLEDGE_DOCS/blob/master/docs/04-localhost-8111-api.md)

| Request | Response | Use |
| --- | --- | --- |
| `GET /state` | Aircraft state JSON when `valid` is true (altitude, speed, engine readings). | Read flight telemetry. |
| `GET /indicators` | Active vehicle instrument readings as JSON. | Display speed, RPM, gear, or cockpit instruments. |
| `GET /map_info.json` | Map bounds, grid parameters, and `map_generation`. | Relate positions to the map image and detect map changes. |
| `GET /map_obj.json` | Array of minimap objects with normalized positions and icons. | Draw vehicle markers, objectives, and map objects. |
| `GET /map.img` | Current minimap image (observed as JPEG). | Load the map background. |
| `GET /mission.json` | Mission `status` and `objectives` (objectives can be null). | Display mission progress and objectives. |
| `GET /gamechat?lastId=N` | Messages with an ID after `N`. | Poll in-game chat incrementally. |
| `GET /hudmsg?lastEvt=N&lastDmg=M` | JSON with `events` and `damage` after the cursors. | Read HUD events and build a local battle timeline. |
| `GET /dm_log?lastId=N` (and `/dm_log/clear`) | Incremental damage-model log entries (from `webUi.vromfs`). | Inspect detailed hit/component damage events in test flight or custom sessions. |
| `/editor/fm_commands`, `/editor/unit/list`, `/editor/unit/cmd`, `/editor/view` | Local mission/flight-model debug endpoints bundled in `webUi.vromfs`. | Local flight-model and unit inspection during offline/test sessions. |

### StatShark

The existing browser provider uses routes on `https://statshark.net`.
`STATSHARK_PLAYER_STATS_ENABLED` controls its use by wtbot. Player requests
take a numeric War Thunder account ID. [Provider code](../src/player-stats/statshark-client.ts) · [Provider behavior](bot-and-site.md)

| Request | Response used by wtbot | Use |
| --- | --- | --- |
| `GET /api/stat/GetIdByName?Name=...&MaxCount=...` | Nickname suggestions and matching IDs. | Resolve a player ID from a name. |
| `POST /api/stat/MakeStatRequestById/{playerId}` | Player profile statistics. | Build a player snapshot. |
| `GET /api/stat/GetVehicleHistoryById/{playerId}` | Historical vehicle statistics for the player. | Compare results on specific vehicles over time. |
| `GET /api/stat/GetLeaderboardHistoryById/{playerId}` | Historical leaderboard statistics for the player. | Show trends in rankings and rating metrics. |
| `POST /api/misc/getVehicleinfo` | Vehicle reference data. | Join player statistics with vehicle metadata. |

### Vehicle catalog and reference sources

| Source or request | Response and use |
| --- | --- |
| `GET https://wtvehiclesapi.duckdns.org/api/vehicles` (`/vehicles/{identifier}`, `/vehicles/search/{name}`, `/vehicles/stats`) | Community JSON vehicle catalog, single vehicle cards (BRs, economy, weapons, sensors), common-name ID search, and aggregate vehicle stats. Rate-limited (10k/72h per IP). [Swagger and endpoints](https://wtvehiclesapi.duckdns.org/docs/) · [Source](https://github.com/Sgambe33/WarThunder-Vehicles-API) |
| War Thunder Wiki | Public HTML pages (`https://wiki.warthunder.com/unit/{unitId}`). [War Thunder Wiki](https://wiki.warthunder.com/) |
| War Thunder Datamine | Versioned unpacked client files (`gui.vromfs`, `char.vromfs`, `aces.vromfs`, etc.). [Datamine repository](https://github.com/gszabi99/War-Thunder-Datamine) |
| `GET https://thunderskill.com/en/stat` | Public AB/RB/SB statistics pages (direct probe returned 403 on 2026-12-07). [Player statistics](https://thunderskill.com/en/stat) |

## Unconfirmed request contracts

These client operations remain unconfirmed as CLI actions pending a matching
live target, non-empty payload schema, or account state:

| Operations | Intended use | Evidence or remaining dependency |
| --- | --- | --- |
| `cln_get_entitlements_price_ex` | Read referral-specific entitlement prices. | `GET /json` returned `!RETRY`; `POST /char` reached the handler and returned `!ERROR:NO_REFERRAL_PROVIDED` across probed header/BLK keys. Needs an account/referral contract accepted by the server. |
| `cln_leaderboard_team_get` | Read a contact-league event leaderboard (e.g. Tank Football). | Reaches `https://contact-proxy-01.gaijin.net/json` with `{ table, index }`; returned `WRONG_TABLE` when no league event table is active. |
| `cln_get_ugc_items_info` | Read UGC skin/item metadata. | Reaches `https://ugcinfo-proxy-01.gaijin.net/char` with `appid: 1067` and JSON object body (returns `!ERROR:JSON_OBJECT_EXPECTED` on arrays, `{}` on probed key names). Exact JSON request key is still unresolved. |
| `cln_books` | Read non-commodity marketplace order book pages. | Reaches `https://market-proxy.gaijin.net/web` with `appid`, `market_name`, `count`, `skip`; returned `REQUIRE_NONCOMMODITY_PAIR` on tested War Thunder items (all sampled WT listings have `commodity: true`; use `cln_books_brief` instead). |
| `cln_get_general_blk` on `market-proxy.gaijin.net/char` | Read marketplace UI preferences (`GBT_GENERAL_SETTINGS`, `FAVORITES`). | Reaches `https://market-proxy.gaijin.net/char` with `action`, `token`, `blkType`, returning `!ERROR:CANT_GET_USER_PROFILE` for accounts without saved marketplace web preferences. |
| `cln_get_binary_diff`, `cln_get_binary_explicit`, `cln_get_binary_diff_explicit` | Read binary VROMFS diffs or explicit hash downloads. | Reach CHAR `/json` with `name` from `binaryDataMetainfo` (`cln_get_binary` full download works for `regional` and `regional-lang`, while other packs return `FULL_DOWNLOAD_DENIED`). Exact hash header name for `cln_get_binary_diff` (`HASH_EXPECTED`) and selector for `*_explicit` remain unresolved. |

## Code entry points

| Working area | Start here |
| --- | --- |
| CLI dispatch and target discovery | [wt-char-api.ts](../src/analysis/wt-char-api.ts) |
| Automated CHAR service session, allowlist, and RPC bridge | [wt-char-service.ts](../src/parsers/sources/wt-char-service.ts), [service.ts](../src/parsers/service.ts), and [service-client.ts](../src/parsers/service-client.ts) |
| Authenticated Gaijin read builders (CHAR, contacts, userstat, inventory, market, wallet, nick server) | [wt-char-read.ts](../src/parsers/sources/wt-char-read.ts) |
| Account sign-in, storage, and renewal | [wt-char-session.ts](../src/parsers/sources/wt-char-session.ts) |
| Public read builders (TSS tournaments, patchnotes, store prices, Live.WT, forum JSON, Steam, game version, CDN hashes, wallet limits) | [wt-public-read.ts](../src/parsers/sources/wt-public-read.ts) |
| CHAR squadron standings, rosters, and rename log | [wt-clans-char.ts](../src/parsers/sources/wt-clans-char.ts), [wt-clans.ts](../src/parsers/sources/wt-clans.ts), and [clan-info.ts](../src/wrpl/clan-info.ts) |
| Batch player identity, external IDs, userstat, hangar, and exact leaderboards | [char-identity.ts](../src/player-stats/char-identity.ts), [char-profile.ts](../src/player-stats/providers/char-profile.ts), [char-userstat-normalizer.ts](../src/player-stats/char-userstat-normalizer.ts), and [char-hangar.ts](../src/player-stats/char-hangar.ts) |
| Patch/version monitor, CHAR config BR sync, news, TSS, status, and store monitors | [wt-game-version.ts](../src/parsers/sources/wt-game-version.ts), [char-config-sync.ts](../src/wrpl/char-config-sync.ts), [wt-news.ts](../src/parsers/sources/wt-news.ts), [wt-tournaments.ts](../src/parsers/sources/wt-tournaments.ts), [wt-status.ts](../src/parsers/sources/wt-status.ts), and [wt-store.ts](../src/parsers/sources/wt-store.ts) |
| Discord `/market`, `/settings news`, and captain-side `127.0.0.1:8111` companion | [market.ts](../src/bot/commands/market.ts), [news-announcer.ts](../src/bot/news-announcer.ts), [local-client-8111.ts](../src/platoons/local-client-8111.ts), and [wt-local-companion.ts](../src/analysis/wt-local-companion.ts) |
| Assistant search and profile decoding | [companion-profile.ts](../src/player-stats/providers/companion-profile.ts) and [companion-protobuf.ts](../src/player-stats/companion-protobuf.ts) |
| Existing cross-source nickname resolution | [`WtUserIdResolver`](../src/player-stats/id-lookup.ts) |
| Website transport, replay listing, and player profile | [wt-request.ts](../src/parsers/sources/wt-request.ts), [wt-replays.ts](../src/parsers/sources/wt-replays.ts), and [wt-player.ts](../src/parsers/sources/wt-player.ts) |
| Squadron seasons and StatShark browser integration | [wt-clan-season.ts](../src/parsers/sources/wt-clan-season.ts) and [statshark-client.ts](../src/player-stats/statshark-client.ts) |
| Game BLK decoders and bounded HTTP reads | [blk.ts](../src/wrpl/blk.ts), [blk-bbf3.ts](../src/wrpl/blk-bbf3.ts), and [http-response.ts](../src/http-response.ts) |

## Verification

On 2026-12-07, live reads were verified across the 90 non-Assistant-cookie CLI
operations (29 CHAR including `cln_get_general_blk` per-machine settings,
`cln_find_users_by_external_id_list`, `cln_get_events_leaderboard`, and
`cln_get_binary`; 3 Contacts; 3 Userstat; 3 Inventory; 13 Market/Asset/Auth/Wallet;
2 Nick Server; 1 Assistant prefix search; 18 TSS tournament endpoints; 2 official
patchnotes endpoints; Gaijin Store `store_item_info`; 4 War Thunder Live
endpoints; 3 official forum Discourse endpoints; `replay_claim_categories`;
4 Steam endpoints; game version; `dldata.info`; and wallet limits). Only
`jzx_getPublicProfileBin` remains gated on a separate `WT_COMPANION_COOKIE`.
Run the focused suite for request and decoder regressions using offline fixtures:

```bash
npx --no-install tsx --test src/parsers/sources/wt-char-api.test.ts src/player-stats/companion-profile.test.ts
npm run verify
```
