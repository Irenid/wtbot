# Platoons & Squadron Setup Contracts (`src/platoons/`)

Method, measurements and setup cases: [docs/platoons.md](../../docs/platoons.md)
and [docs/bot-and-site.md](../../docs/bot-and-site.md).

- **Suggestions only**: `/settings platoons` never moves Discord members,
  creates rooms or splits a full room. Posts only when `WT_ANNOUNCE_ENABLED`
  is true; deletes standing post after `EMPTY_KEEP_MS` (10 min) with empty
  voice.
- **Platoon rating**: worker task `read-platoon-players` (`rate.ts`, weights in
  `strength.ts`) caches 10 min per member and invalidates after a stored battle.
- **Squadron setup advice**: when a server's post channel matches
  `WT_PLATOON_SETUP_CHANNEL`, the post recommends current-BR starting setups
  (`read-voice-setup`, `setup-gbdt.ts`, `setup-hybrid-train.ts`,
  `setup-neural-*.ts`, `setup-equipment-*.ts`), sharing models with the private
  bot-to-bot API (`POST /api/squadron-setup`, `/api/squadron-setup/decisions*`,
  `setup_decisions` table, workers `read-squadron-setup`,
  `read-setup-match-context`, `train-setup-neural`, `record-setup-decision`,
  `confirm-setup-decision-spawns`, `link-setup-decision-outcomes`).
- **v9 decomposed hybrid contract**: bundled `setup-neural-shared.json` and
  `setup-neural-transfer.json` use `version: 9` (`SetupHybridBundle`: LightGBM
  histogram-subtracted depth-wise/leaf-wise GBDTs + 2-layer MLPs over the
  115-feature schema, backward-compatible with width-100 v9 prefix). Both
  shared and cold-boot transfer models decompose additively into a role- and
  vehicle-invariant player head (`setupNeuralPlayerAdjustment`) and a
  BR-invariant non-linear assignment residual head
  (`setupNeuralAssignmentAdjustment`, omitting raw `br` and using 7
  mirror-match-immune BR-patch-bridged vehicle meta signals from
  `CrossStageVehicleHistory` plus 8 per-class BR-gap/catalog features).
  Non-confirmed vehicle choice in `setup.ts` ranks modeled tiers by full
  seat score (preserving evidence-tier familiarity discounts and keeping
  severe-gap safety floors past `LARGE_CAP_GAP`), and matches training parity
  for same-rating `vehiclePrior` starts. Equipment synergy
  (`setup-equipment-seed.json`) is fitted directly on ordinary battles
  (`fitSetupEquipmentOrdinary`, `--ordinary` CLI) with non-negative weights
  and multi-pass 2-opt polishing in `searchEquipmentPlans`.
- **Match context & reserve counter-swaps**: `setup-match-context.ts` learns
  5-term anti-symmetric counter-picks (`spaa*air`, `hasSpaa*heavyAir`,
  `air*noSpaa`, `tank*spaa`, `noSpaa*noAir`) across all caps in the 120-day
  window with BR-proximity weighting (`half-life 2.0 BR`), `sqrt(seen/8)`
  partial-sighting reliability, `±0.30` enemy-opener clip (map/side remain
  `±0.15`), cross-cap `appearances` fallback on fresh stages, and
  reparse-resilient causal `validationStart`. Complete 8-player setups in
  `setup.ts` (`withCounterPlans`) emit optional `reserveKeys` (1–2 flex
  players) and BR-gated `counterPlans` (`noEnemyAir`, `noEnemySpaa`,
  `heavyEnemySpaa` at `cap >= 10.7`, `heavyEnemyAir` at `cap >= 7.0`), wired
  through `setup-voice.ts` (`teamPlans`), both Discord boards and
  `POST /api/squadron-setup`. Without enemy air, switch SPAA to tanks. When
  adding air against zero enemy SPAA, keep one existing SPAA. The boards show
  swaps for the named reserves and present each trigger as a separate option.
  The API returns the same actionable swaps. Two-seat plans score the joint
  teammate equipment change before applying the counter budget. Before
  scouting, a validated matchup distribution ranks complete equipped reserves
  by expected benefit, choosing only one response per possible enemy opener.
- **Season cap alignment**: recommendations follow `stageWindow` (07:00 UTC
  switch), while replay history assigns caps via `stageAt` (14:00 UTC).
- **Training**: use all logical CPU threads for `platoons:train` (`--hybrid`
  for v9) and `platoons:train-equipment`; verify holdout/split discipline in
  `setup-gbdt.test.ts`, `setup-neural-train.test.ts`, `setup.test.ts` and
  `setup-equipment-runtime.test.ts`. Hybrid promotion evaluates the target BR
  and frozen same-roster comparisons after the incumbent's validation. A
  promoted nightly squadron model serves only its validated BR.
