# Discord Bot Contracts (`src/bot/`, `src/i18n/`)

Detailed subsystem specs: [docs/bot-and-site.md](../../docs/bot-and-site.md).

- **Per-server settings & permissions**: `/settings` (`MAX_GUILD_CHANNELS`,
  `NEEDS`) owns battle-post, scout, voice, and news channels; `ChannelDelete`
  and `GuildDelete` clean up rows. Access is gated solely by Discord
  per-command permissions (`src/bot/access.ts` — no hardcoded role checks;
  renaming a command wipes per-server overrides). Ask for `MessageContent`
  only when enabled on the app (4014 otherwise); do not cache messages.
- **Server features**:
  - `/settings stats` (`squadron-stats.ts`): 3 voice channels, 60 s tick (only
    with `WT_ANNOUNCE_ENABLED`), `RENAME_GAP_SEC` (5 min), keep View Channel +
    Connect on bot overwrite.
  - `/settings news` (`news-announcer.ts`): 60 s poll over `wt-news` items
    (patchnotes, forum news, World War alerts, store discounts), localized per
    guild locale (`WT_ANNOUNCE_ENABLED` + `WT_NEWS_MONITOR_ENABLED`).
  - `/settings platoons` (`platoons.ts`): see [src/platoons/AGENTS.md](../platoons/AGENTS.md).
  - `/market` (`commands/market.ts`): Gaijin Marketplace lookup (`cln_market_search`,
    `cln_books_brief`, `cln_get_pair_stat`) via `wt-char-service.ts`.
  - `/playerboard`: one editable message; publication hash written via worker.
  - Server nickname formatting belongs to rulebot (never request `GuildMembers`
    or edit nicknames).
- **Commands & i18n**: register commands in `src/bot/commands/index.ts`
  (`command-sync.ts` syncs guild commands on body hash change). All Discord and
  image copy lives in `src/i18n/` (`en` canonical `BotText`; length limits in
  `i18n.test.ts`). Never expose internal error messages to Discord.
- **`/battle`, PSR & announcer**: check channel permissions before sending
  (avoid Discord's invalid-request IP ban); post once per channel in start-time
  order after winner commit; serialize post updates (ratings → winner →
  unknown-tag lookup → PSR recheck) in bounded queues (`INTERACTION_EDIT_MS` =
  14 min). Keep `battlePsr()` indexed/fast (~3.7 ms avg) or move to a worker.
- **Responsiveness**: always `deferReply`/`deferUpdate` before worker/network
  work.
