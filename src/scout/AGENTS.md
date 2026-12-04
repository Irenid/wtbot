# Opponent Scouting Contracts (`src/scout/`)

Model details, features and backtests:
[docs/opponent-scouting.md](../../docs/opponent-scouting.md) and
[docs/bot-and-site.md](../../docs/bot-and-site.md).

- **History & weights**: `/scout squadron [player]` reads history in worker
  `read-scout-history`. All v7 model weights (linear, Set-MLP neural, 495-state
  5-class team factor graph, calibrations, knots) live in
  `src/scout/scout-weights.json` (`weights-store.ts`), with 30 s hot-reload
  from `data/scout-weights.json` (bounded at 4 MiB). Fit via
  `npm run scout:backtest -- <copy.db> --fit-all --write-bundle` (and
  `--known-team --fit-first-vehicle` for screenshot first-vehicle weights).
  Update accuracy numbers in `docs/opponent-scouting.md` after refitting.
- **Screenshot path**: OCR (`read-scoreboard-image`), nick matching
  (`read-scout-players`), flag rendering (`render-flag-templates`) and opening
  positions (`read-scout-positions`) run in workers only. Never assume team
  colours; use `OCR_PASSES` models installed in `Dockerfile`.
- **Intake & privacy**: cap at 2 concurrent messages, ≤ 20 in flight/queued,
  ≤ 4 images/message, ≤ `MAX_IMAGE_BYTES` (25 MiB) each; ignore bots.
  `data/scout-images/<day>/` holds Discord IDs — never publish. Evaluate with
  `npm run scout:images` and `npm run scout:outcomes -- <copy.db>`.
- **Anonymised / unreadable rows**: recover single/multiple anonymised players
  and single OCR misses via co-play anchors and lexicographic `userId` bounds
  (`src/scout/anonymous.ts`, `battle_players.fake_name`), labelled "probably".
- **Opening positions**: read finished replays available at capture time only
  (by `session_id` key), match spawn geometry and show both sides when
  uncertain.
