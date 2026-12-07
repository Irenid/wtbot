# Platoons

`/settings platoons set lobby: squadron: [channel:]` (`src/bot/platoons.ts`,
`src/platoons/`): a squadron's players gather in one voice channel, the lobby,
and play from the rooms beside it (the voice channels of its category, made by
the server's join-to-create hub or by hand). A post, edited in place in the
chosen channel (the lobby's chat by default; Test pechenka: `расписание-и-сборы`,
beside rulebot's gathering), suggests who should play where,
the most useful for the BR that plays now (the post does not say so). The bot
moves nobody and creates no room (the owner's decision 2026-10-21: suggestions,
not seating; the field commander decides). Measured 2026-10-21 on the backup of
10:09 UTC: 64,290 squadron battles of 2026-07-15 – 10-21, all 8 v 8 (no
battles stored 2026-08-02 – 09-23).

## Strength

`strength.ts`: a player's logit contribution; a team's chance is the logistic
of its eight values' sum minus the enemy's. Rates from the player's stored
battles (any squadron), each weighted 2^(−j/100) for the j-th latest: wins,
kills (air + ground + naval), deaths, assists; the overall rate shrinks to the
population's by 15 battles, the rate at the current cap to the overall by 200;
plus the season PSR (`psr/1000`, `max(0, psr − 1400)/100`; 0 without a
snapshot, as fitted). Walk-forward over the 4 weeks after the gap (37,681
battles; weights refitted before each week):

| Signal | AUC | Log loss |
|---|---|---|
| rulebot's report rating, constants as published | 0.789 | 0.559 (slope 0.80: overconfident) |
| overall rates, refitted | 0.790 | 0.553 |
| + rate at the cap, recency (H 100, M 200) | 0.791 | 0.551 |
| + season PSR (**used**) | **0.797** | **0.544** |
| + captures and score | 0.798 | 0.543 |
| TrueSkill / Elo from outcomes | 0.791 / 0.790 | 0.550 / 0.551 |
| adjusted plus-minus (ridge, weekly) | 0.739 | 0.599 |
| per-class rates | 0.790 | 0.553 |
| recency by days (14 d) instead of battles | 0.782 | 0.561 |

Calibrated within 1.5 points in every decile (ECE 0.008). TrueSkill, Elo and
plus-minus need every player's history, not one player's rows; adding the
TrueSkill logit to the used formula reaches only 0.813 / 0.526 (weeks 1–3,
where it scores 0.811 / 0.527). PSR snapshots exist from 2026-09-28: its gain
is measured on weeks 1–3 and may be inflated by the storage gap (in the 215
battles where all 16 players had 50+ stored battles it added nothing).

**Cold start** (penalties against the rating, 95% CI): no battle at the cap yet
(players with 10+ stored battles, 3.2% of rows) −0.043 [−0.059, −0.025]; 1–2
battles there −0.021; 3–9 −0.008 (not significant); under 10 stored battles at
all (12.9% of rows) −0.075 [−0.088, −0.062]. As large in a stage's first two
days as later; players with 30+ battles win 2.9 ± 0.4 points less in their
first battle at a new cap.

**Not used:** losing streaks (2+ losses −0.002, z −0.7), a session's first
battle (−0.012), 7+ days away (−0.028, CI touching 0), the session's 7th+
battle (+0.014: squadrons keep playing while they win), disconnects; familiarity
(+0.006 per unit of mean ln(1 + battles shared with today's teammates): a
regular instead of a stranger ≈ +1.4 points) is left for later.

## Does choosing matter

- Within one squadron at one cap (squadron × cap fixed effects, 932 groups,
  32,068 battles) the rating sum's slope is **0.74** [0.66, 0.78] of the pooled
  1.05: a squadron's stronger lineups beat its weaker ones. The median spread
  of a squadron's lineup sums is 0.37 logit: its 75th-percentile lineup beats
  its 25th by 9.7 points against an even opponent.
- **Best 8 against a random 8** of the players a squadron fielded in a week at
  a cap (720 pools of 12–20 players): +0.56 logit, +8.3 points against its real
  opponents (×0.74). One session's players (4,081 sessions of 9+): +5.0 points;
  9–12 players: +3.5. WLILY (12 sessions): +6.1 points. The lineups squadrons
  field now are as good as random (−0.01 logit).
- WLILY's roster on the backup (72 members, 52 with stored battles, none at
  cap 6.0 yet): rated in 52 ms; of 12 waiting in roster order the suggested
  eight beat the first eight by 0.52 logit (+9.5 points even).

## Composition

Strength-controlled logistic regression, every full battle (63,171): the
class composition adds nothing out of sample (test from 2026-10-06: AUC 0.809
with strength alone, 0.808 with composition). In sample: a team without SPAA
gains +0.30 logit against an enemy without air and loses 0.156 per enemy
aircraft or helicopter (cap 6.0: +0.89 and −0.30, break-even at 3 aircraft,
which 89% of 6.0 teams spawn); 0–1 own aircraft do better than 2 (+0.37 / +0.23),
3+ no better than 2. Teams choose their setup themselves, so these are
associations. Players' lineups hold SPAA in 39–61% and aircraft in 50–68% of
battles (by cap); 13.4% switch class between consecutive battles; a player's
kills per spawn correlate 0.35 between tank and SPAA, 0.38 between ground and
air. The original suggestions ranked players by strength and showed their
likely `/scout` vehicle at the cap.

### Setup recommendations

Rulebot requests private `POST /api/squadron-setup` with the ready players of
its gathering or recruitment. The worker reads completed squadron battles
already ingested at the request time, the latest personal PSR for that
squadron and season, and the latest successful snapshots from Gaijin's
official profile, Companion and StatShark. A setup request offers its known
accounts for refresh, starting with the least replay history. Each source
can hold 128 waiting setup refreshes and runs one refresh at a time.
Regular profile and scout requests go before the waiting setup refreshes.
The provider's cache lifetime and backoff apply to both queues.
Voice players can use a private `WT_DISCORD_PLAYER_LINKS` entry when their
server name differs from their in-game nick. Voice and rulebot setup requests
queue exact roster nicks without a known ID for the shared Companion and
Replay API lookup. A resolved nick or new account snapshot schedules a
recalculation of voice advice. Rulebot requests use the latest saved evidence
available when they run. An `at` timestamp selects any future stage in the saved season
schedule. An explicit `br` overrides the scheduled cap and accepts 1.0
through 25.5 in tenths. Both forecasts read evidence available at request time.
Seats confirmed for the recruitment take priority. A War Thunder account can
occupy one seat in a recommendation. The automatic wtbot post prepares the
same player and equipment scores once per voice pass. It can use those scores
to choose calls from idle members for a short room and to choose each new
eight-player team. Room occupants, squadron membership priority and the order
of rooms still govern the selection. The voice-priority plan is available as
a fallback when the worker or equipment evidence cannot support a full pick.
With a modeled lineup, a suggested swap must also improve the score of the
complete team, give the incoming player an eligible vehicle, and keep at
least as many players equipped. The planner checks the next waiting member
when a higher-ranked candidate fails these checks.

Set `WT_PLATOON_SETUP_CHANNEL` to the channel already chosen in
`/settings platoons` for the first-spawn vehicle board. It groups each planned
team, including calls from the lobby, by the class of the assigned vehicle.
The BR is in the title. Each player row shows the main pick in bold and up to
two backups beside it in recommendation order, with vehicle checks
where needed. The board lists immediate spawns first, then the reserves with
their default picks and the conditional swaps. It labels seats that still
need a vehicle and marks historical picks as usual picks. The channel is
excluded from Tab screenshot replies. The standard voice board separates
consecutive role groups.

For every complete eight-player team, both the setup board and the standard
voice platoon post also show a reserve and counter-swap block
(`withCounterPlans` in `setup.ts`, `teamPlans` in `setup-voice.ts`, rendered by
`advicePost` in `src/bot/platoons.ts`) when viable low-cost role switches exist:

- **Hold in reserve (`reserveKeys`)** compares every one- and two-player
  reserve for a fully equipped eight against the distribution of enemy
  openings from the validated matchup model. A plan must have positive
  expected value for its trigger after role and equipment changes. When
  multiple triggers match an enemy opening, the estimate credits only the
  strongest response. With no validated matchup model or an unequipped
  seat, the selector uses trigger priorities and per-swap score budgets.
  The rest of the team spawns for map control while the reserves wait
  15–25 s. Apply a single option supported by the sightings.
- **BR-gated counter triggers (`counterPlans`)**:
  - `noEnemyAir` (all BRs, when our main setup has `spaa >= 1`): swaps SPAA
      to tank.
  - `noEnemySpaa` (all BRs, when `air < MAX_SETUP_AIR`): swaps 1–2 ground (or
      spare SPAA) seats to air. Keep at least one SPAA if the main setup has one.
  - `heavyEnemySpaa` (SAM BRs `cap >= 10.7` only, when `air >= 1`): swaps 1–2
    air seats to tanks (gun-SPAA BRs `< 10.7` fight tanks and show no ground
    advantage vs 2+ SPAA).
  - `heavyEnemyAir` (radar/SAM BRs `cap >= 7.0`, when `spaa === 0`): swaps 1
    seat to SPAA.
- **Safety guards** exclude over-cap and AB/SB-only (`otherModeUse`) vehicles.
  A non-confirmed vehicle at least 1.7 BR below cap needs a first spawn at
  this cap with the same vehicle rating. A non-confirmed vehicle at least
  2.7 BR below cap is ineligible. Each swap stays within the trigger's logit
  budget. Two reserves can use a coordinated equipment pair when the two
  preferred individual vehicles fit poorly together. The second score
  change includes teammate equipment effects and the bound applies to the
  combined effect.
  The private `POST /api/squadron-setup` response and the boards give only
  swaps the listed reserves can execute.

Backups use the player's history or account statistics and keep the assigned
role, roster and BR cap. They are ordered by the estimated change in team
setup score from replacing just that vehicle. This includes the bounded
change in teammate equipment fit when the selected eight have enough history.
Backups and counter-swaps use the same equipment bound and reference lineup
as the main search. Once a setup reaches the bound, additional affinity
contributes only when a change brings it back within the bound.

The post labels Gold-priced vehicles with research-free combat modifications
as premium. Installation and research progress on other vehicles are unknown.
Public profiles report elite-vehicle totals, and replay starts and account
flyouts cannot tell whether a particular vehicle still has stock equipment.

The assignment maximizes the summed player and role scores under exact slot
counts. Aircraft and helicopters share four air slots. SPAA has a separate
role. Every other ground vehicle counts as a tank. A drone operator uses a
ground slot and gets a scout-capable light vehicle from the game dictionary.
The commander confirms the researched Scout UAV modification. A historical
vehicle can enter the suggestions if its current base Ground RB rating fits
the cap. If a rating is missing, only a spawn during the recommended stage
can establish eligibility. The post shows the reported vehicle class and
asks players to check their aircraft loadout if its modifications can raise
the BR past the cap or the catalog lacks that data. The game determines the
actual rating of the selected armament.

The bot checks the datamine revision in the background every 15 minutes. A
rebuild reads the client version, names, economy and tags from the same commit.
It saves an immutable BR snapshot in `data/wt-vehicle-ratings/` before
publishing the new catalog. Each snapshot keeps the base Ground RB rating
and the aircraft loadout ceiling where available. Forecasts use the last
published catalog. Ground vehicles use its current BR even when a saved
confirmation carries an earlier value. A confirmed aircraft loadout must
fit both the applicable catalog bounds and the squadron stage cap.

Replay analysis resolves equipment BRs by exact client version. Without a
version, it uses the snapshot observed by the battle time. A replay whose
version has no snapshot can still establish vehicle use and role experience.
Old BRs contribute less to individual equipment fit. Vehicle-specific
neural history, population priors and teammate equipment effects use the BR
of each observation. The stage cap still comes from the season schedule.

The role score uses a player's recent kills, deaths and assists against the
same role's averages, with shrinkage toward overall performance. That fit
uses battles the player actually played. For up to 64 recent replays per
player the kill feed also helps rank observed vehicles within a role, using
enemy player kills and deaths attributed to each vehicle model. For SPAA it
counts aircraft and helicopter kills. Exact-cap spawns carry more weight and
the recommendation distinguishes first starts on the suggested model from
general experience in its role. Where there is no squadron spawn for a role,
the selector uses lineup sightings, near-cap RB vehicles and account kills
and deaths per flyout. Overlapping Companion and StatShark RB counts use the
higher count. The per-flyout rate uses a single provider row with the metric
present. The worker checks actual spawns across the stored replay archive and
vehicle use across successful account snapshots. These records can confirm a
vehicle in a lineup or supply a fallback for a role. Recent squadron replays
and the latest RB account metrics supply the combat rates. Official RB category
respawns support role fit when replay evidence is sparse.

The post flags AB/SB-only vehicles and first spawns under the same stage cap
that all took place at an earlier BR of the vehicle. A vehicle known only
from a replay lineup needs an availability check. Service records cover
previously used vehicles. Current hangar readiness comes from a confirmed
loadout. Vehicle BR and Scout UAV eligibility use the game dictionary.
When the top vehicle for a role is at least 1.7 BR below the limit and the
player has no recorded first spawn in it at that cap, the selector looks for
a vehicle within 0.7 BR for the same role. A replay spawn, lineup sighting or
at least 30 RB battles supports that replacement. The response reports the
evidence for the chosen vehicle. In the 23–27 November 2026 BR 9.7 sample,
99,499 of 103,652 first spawns were within 0.7 BR. At the stage's start,
774 of 2,372 player-role histories with only much lower-BR starts already
had evidence for a near-cap alternative.

The stage-opening replay check used 42 distinct squadrons at each of BR
14.7, 12.0, 10.7 and 9.7 in November 2026. It used each observed eight and
its role counts with evidence available before the stage opened. The change
replaced 126 vehicles at least 1.7 BR below cap with ones within 0.7 BR.
Exact matches to the later first spawn increased from 100 to 127 of 1,344
seats. These are measures of equipment choice with the observed lineups.

The most frequent starting mix of the ten highest-ranked squadrons in the
23 November snapshot breaks exact score ties. The ready pool and confirmed
seats constrain the search. The first result has the highest player and
role score among feasible teams within those constraints. Missing evidence
and missing seats are visible in rulebot's response. Automatic alternatives
preserve the best result's number of confirmed, filled and equipped seats.

#### Confirmed setups and replay outcomes

The bot's private setup API accepts `confirmedVehicles` on each candidate.
Each entry has a game vehicle `id` and may include the selected loadout's
`groundRbBr` and `scoutUav: true` for a researched Scout UAV. Supplying the
list restricts that player to its legal choices at the requested BR. An
empty list leaves the player's equipment unavailable. Vehicles with no replay
history can still be used when confirmed. The response flags confirmed seats
and marks the best comparable same-roster equipment change with `nearTie`.
An assignment with `evidence: "account"` and `otherModeUse: true` has
account evidence for Arcade or Simulator use.

- `POST /api/squadron-setup/decisions` records a captain's selection before
  queueing. Send a UUID `id`, the `clan`, the `ready` accounts and their
  vehicle lists, and one or two approved eight-seat `alternatives`. A seat
  contains `wtUserId`, `role` and `vehicleId`. Set `choice` to the chosen
  zero-based index, or to `random` when both checked alternatives are
  acceptable. `reserves` names the selected accounts allowed to change before
  they spawn. Keep the UUID for a retry. The receipt gives the assigned index,
  its selection probability and the scheduled replay start window.
- `POST /api/squadron-setup/decisions/<id>/revise` uses a fresh scout capture
  that matches the selected eight and the decision's BR. Send `unspawned`
  with just the reserves that can still change. `spawned` optionally confirms
  actual first spawns using the same seat fields. Those records are immutable.
  `enemyOpeners` optionally lists `{ wtUserId, vehicleId }` entries corroborated
  by the bound killfeed. The response includes the context and the roster
  mapping for its assignment keys. Seats outside the unspawned list retain
  their chosen roles and vehicles, with confirmed first spawns taking priority.
  A capture expires five minutes after the screenshot was taken.
- `GET /api/squadron-setup/decisions/<id>` returns the receipt. The worker
  links a decision to one finished replay at the same stage with the exact
  eight on the squadron's side and all eight first starts recorded. Two
  possible matches become ambiguous. A decision waits up to 24 hours after
  its start window for the replay. The receipt keeps the original choice
  alongside the outcome and the number of matching first starts.
- `GET /api/squadron-setup/decisions/report?clan=<tag>` gives aggregate
  outcomes and adherence for manual and randomized choices. It compares
  randomized arms with the same approved assignments at the same BR and
  shows matched counts and win-rate differences by mission and opponent.

Before queueing, validated map-pool adjustments use the relative frequency
of maps played at the BR. For a bound capture, the scorer can use the exact
mission, physical side and opponent's opening composition. Each adjustment
has its own chronological validation and reverts to the broader estimate
when evidence is missing or the adjustment fails validation.

**Cross-cap 5-term counter-pick & reparse resilience, 2026-12-03.** Previously,
`readSetupMatchContext` filtered exclusively to `stageAt === cap`, used only 2
counter terms (`spaa*air`, `hasSpaa*heavyAir`) clipped at `±0.15`, and dropped
all training rows whenever a bulk replay reparse bumped `ingested_at` past the
default 78% split (leaving BR 8.7, 9.7 and 10.7 at `trainingMatches = 0`).
`setup-match-context.ts` now:

1. Fits and validates a 5-term anti-symmetric counter-pick basis (`spaa*air`,
   `hasSpaa*heavyAir`, `air*noSpaa`, `tank*spaa`, `noSpaa*noAir`) across all
   caps in the 120-day window weighted by recency and BR proximity
   (`2^(-|rowCap - cap| / 2.0)`, normalized to recency mass), with square-root
   partial-sighting reliability (`sqrt(seen / 8)`) and a `±0.30` bound for
   verified enemy openers (map/side/opponent-only remain at `±0.15`). The
   cross-cap holdout weights losses and effective match counts by the same BR
   proximity used for fitting.
2. Falls back to the BR-weighted cross-cap role-mix `appearances` when the
   target stage has `< 200` weighted training sides (e.g., Day 0–3 of a fresh
   BR stage or after a single-stage reparse), and advances `validationStart`
   across post-reparse days when strictly causal training (`startsAt < split`
   and `availableAt < split`) exists while preserving `>= 3` held-out UTC days.

On the 2026-12-03 snapshot (65,587 causal training matches through Nov 17,
21,559 held-out partial-sighting matches across 15 UTC days Nov 18–Dec 2),
verified enemy-opening counter-picks pass strict validation across all tested
BRs including upcoming BR 7.3 (`0.63183 → 0.63146`, upper95 `−0.00027`), fresh
BR 8.7 (`0.62758 → 0.62711`, `−0.00036`), reparsed BR 9.7 (`0.62697 → 0.62642`,
`−0.00041`), BR 10.7 (`0.62748 → 0.62687`, `−0.00045`), and BR 12.0
(`0.62829 → 0.62762`, `−0.00048`). Full 8-vehicle enemy sightings reduce
held-out log loss by `−0.00302` (`−0.00409` at BR 9.7, `−0.00275` at BR 10.7).
Opponent-tag-only pre-match adjustments still fail validation (`+0.00002`,
upper95 `+0.00014`) and remain disabled until live enemy vehicles are observed.

**Empirical counter-pick & WLILY reserve evaluation, 2026-12-03.** Controlling
for pre-battle `lineupExpected` across 189,740 recorded team-sides:

| Enemy opening | Share of matches | Best response | Elo-adjusted swing | BR scope |
| --- | ---: | --- | ---: | --- |
| `0 air` | 22.6% | Drop SPAA (`0 SPAA` vs `1+`) | **+6.6 pp** (`+1.9…+14.2 pp`) | All BRs |
| `0 SPAA` | 25.3% | Push air (`4 air` vs `0–2`) | **+5.0 pp** (`+2.3…+11.7 pp`) | All BRs |
| `2+ SAM/SPAA` | 28.0% | Cut air / full ground (`0–1 air` vs `3–4`) | **+4.9…+11.3 pp** | SAM BRs `>= 10.7` (negative/flat on gun SPAA `<= 9.7`) |
| `3–4 air` | ~55% | Hold 1 SPAA (`1 SPAA` vs `0`) | **+1.3…+4.7 pp** | Radar/SAM BRs `>= 7.0` |

The 351-battle WLILY counterfactual estimated `+3.8…+6.7 pp` for the main setup
over recorded picks and `~+0.1–0.2 pp` more for pre-match `/scout` swaps. The
pre-match enemy composition RMSE was ~1.08 air and 0.79 SPAA. The subsequent
offline reserve experiment covered 893 complete WLILY 8v8 battles (recorded win
rate 41.77%). It generated plans for 859/893 battles and found a swap matching
the observed opening for a reserve player in 497/893. Its estimated gain after
swap cost was `+0.0381` logit (`+0.91 pp`) in those battles and `+0.51 pp` averaged
over all 893. The estimates use the recorded enemy openers and the scoring
model's assumptions about the unplayed picks.

On 224 later BR 8.7 replay rosters, the revised reserve search kept all
primary assignments and covered an observed enemy trigger in 94 cases,
matching the earlier search. It removed 98 published swaps assigned to
players outside the waiting reserve.

On a systematic sample of 560 BR 8.7 replays starting after December 2 at
22:00 UTC, 523 rosters had eight equipped seats and an opponent opening
represented by the model. The matchup was fitted before that cutoff. Over
those rosters, the distribution-based policy reduced waiting seats from
865 to 393. Given the recorded enemy opening, the best applicable plan's
estimated logit gain, averaged over all 523 rosters, moved from −0.00610
to +0.00624. Positive estimates rose from 74 to 81 and negative estimates
fell from 136 to 7. The actual enemy lineup was used in evaluation after
the reserve advice was computed.

A background worker also estimates small equipment adjustments for the
current stage. It adjusts for squadron Elo known before each battle. It
uses finished and ingested 8v8 replays with 16 legal human first spawns,
cancels equal vehicle counts on both sides and shrinks the remaining
associations toward zero. A vehicle needs at least 50 differing matches,
10 squadrons on the higher-count side and two UTC dates. The optimizer uses
one quarter of that estimate to resolve close choices within the same
equipment evidence tier. It never adds a bonus for a class composition.
The worker refreshes the estimate at most once per 15 minutes. Player and
role scores are available while it runs or when support is insufficient.

**BR 9.7 validation, 2026-11-27.** The quarter-weight equipment prior
lowered log loss from 0.54268 to 0.54033 on 2,760 later battles. The paired
two-hour-block 95% interval for the change was −0.00390 to −0.00079. Full
weight increased loss to 0.54497. The test estimated each fold from earlier
completed and ingested results. Actual assignments rather than alternate
lineups from the same voice pool provide the observed outcomes.

#### Learned player and equipment scores

The configured voice post checks once a day for a new neural fit. One
background job reads an ordered SQLite snapshot and releases it before
calculating features. Feature workers share replay histories in memory.
Feature calculation and candidate fitting both use the logical CPUs available
to the process. Training uses locally stored replay and PSR data.

A shared tanh network learns a bounded correction for a player's eligible
vehicle and role from recorded wins, losses and first spawns. Inputs include
PSR, combat performance, recent form, same-cap and exact-vehicle experience,
captures, team kills, disconnects and contribution to team score. The same
feature builder scores live setups. An assignment fit requires a prior
tracked start in the vehicle. It ranks those vehicles by their contribution
to the lineup score. A player-only fit contributes one score across eligible
roles. Cached account stats and lineup evidence support equipment fallbacks.
Assigning the scout UAV preserves the learned score of its ground vehicle.

The model also reads the opposition faced in each prior replay. A replay Elo
starts with the same 22-day warmup for each BR stage. A result changes the
rating after the battle finishes and the replay is ingested. Once both
squadrons have five such results, the player's history records the opponent's
rating and wins relative to the pre-battle expectation, overall and by BR,
recent form, opening role and vehicle. This works before the upcoming
opponent is known. One hourly background read shares the ratings across
recommendation workers. The established scorer can serve advice while the
first rating snapshot is prepared.

The lineup-aware fit also estimates the strength of the actual eight players
on each side. It starts each BR stage with the same warmup as squadron Elo.
Per-account ratings have a 21-day half-life and update from finished and ingested
results. The assignment fit uses six further inputs to compare the lineup
and squadron expectations and measure wins above the lineup expectation
across recent form, BR, opening role and exact vehicle. The same history
feeds training and recommendations.

The first-sortie fit measures enemy kills, aircraft kills and early losses
for the opening role and vehicle in up to 64 recent decided battles. It uses
the two minutes after the first tracked spawn and ends the window at the
first loss or next tracked spawn. An interrupted trajectory without a
recorded loss supplies no observation. The historical fit uses the replay's
own ingest time for these inputs, even when an archive establishes an
earlier time for the scoreboard. Both setup entry points cache the opening
observations by replay revision. They use the established scorer if the
read exhausts its budget.

The trainer also tests a bounded interaction for the full team's air, SPAA
and ground counts. It fits residuals after the incumbent seat scores and
pre-battle Elo, using ordinary battles and comparisons of the same eight
changing their opening roles. Similar caps and recent results have more
weight. An interaction needs observations across squadrons and dates, then
must improve the current-cap holdout and preserve performance on changed-role
pairs. An accepted interaction ranks fully equipped teams in the optimizer.

A fit uses up to 120 days of prior player history for each decision. The
worker uses full outcome history within its tensor budget when memory permits
and the last 35 days otherwise. A result becomes available once its battle
has finished and been ingested. Reparsing preserves the earlier availability
when the outcome, client version and model inputs match. Changed player
records become available when the repair is stored. Opening features also
require the trajectory revision to have been available. Earlier matches
train the model. A later tuning period starts five days before the
six-day holdout and may extend backward when reparses delay results.
Tuning selects the recency half-life,
architecture and correction weight.

Setup recommendations, equipment history and opponent ratings use the
attested scoreboard time. Later spawns and full lineups enter once the
current player details are available. Map and physical-side fitting apply
separate availability cutoffs for the mission metadata and replay tracks.
A replay listing establishes when the match was discovered. An older
database snapshot can restore the model inputs' availability when those
inputs match the current scoreboard.

Lineup ratings and decayed vehicle and teammate evidence admit a match
after the result is available and measure its age from the battle start.
A late result enters with the decay already applied. Cold-start training
projects away BR history in the neural features and uses the cap-aware base
score already used by the recommender.

Promotion requires lower held-out log loss across time blocks and on the
current BR, subject to squadron and changed-assignment checks. The latter
compares the same eight players switching starting vehicles within six
hours, at the same cap and client version. Both assignments and their
opponents use the history available before the first game. Replacing an
active fit requires better results in matches played after its validation.
The voice post and private setup API use one player network at all BRs. Its
inputs include numeric BR, overall player form and any history at the chosen
BR. A cross-BR fit serves while the opponent-history cache warms. A validated
squadron fit can take priority at its BR. Accepted squadron updates are stored
in `bot_state` and expire 21 days after validation. Players with too little
evidence use the statistical estimate.

The read-only trainer accepts a database snapshot, target tag, optional
cutoff and report path.

```sh
npm run platoons:train -- <snapshot.db> <squadron> [cutoff-ISO] [report.json] \
  --full-history --archive <older.db> --vehicle-ratings <ratings.json> --benchmark <earlier-fit.json>
```

For a shared fit, pass the BR and `--population`. This mode uses full history
and reserves roughly one quarter of squadrons by a deterministic split. Tags
with the same official squadron ID share a group. Any earlier battle involving
a reserved squadron is excluded from fitting and tuning. Its earlier results
can supply inputs available before the decision. A shared fit must also
improve later results involving reserved squadrons at the target BR. An
assignment fit must preserve the quality of the same-roster equipment
comparisons for those squadrons.

```sh
npm run platoons:train -- <snapshot.db> 9.7 2026-11-29T10:44:43Z <report.json> \
  --population --archive <older.db> --vehicle-ratings <ratings.json>
```

Use `--shared-br` to fit one player network with the same squadron split. The
BR argument selects the validation cohort. The network fits all eligible BRs
with overall and exact-BR history. Add `--withhold-br` to exclude the named
BR from fitting and tuning. `--transfer` fits the cross-BR projection used
while the opponent cache warms, with overall player history.

Each optional `--archive` can establish an earlier availability time when
the battle metadata, outcome, client version and every modeled player field
match. The current database snapshot supplies the replay observations, and
the vehicle archive supplies their Ground RB ratings. The optional
`--vehicle-ratings` input overrides the base ratings for the exact versions
in a JSON object keyed by version and vehicle ID. Both sources supply
historical eligibility and BR features, including the aircraft loadout
ceiling recorded for that version.

`npm run vehicles:backfill -- --archive FILE [CLIENT_VERSION ...]` imports an
existing exact-version archive and can recover missed versions from datamine
tags. The archive maps versions to vehicle IDs and values of either base BR
or `[base BR, loadout ceiling]`. Versions without a verified catalog stay
unrated in replay analysis. This import writes the BR archive.

Training reports count headers excluded for missing stages, invalid rosters,
and invalid assignments. They also list missing replay patch catalogs among
rejected assignments. A December 6 snapshot ended at 21:39 UTC and held 823
replays from version 2.61.0.60, which the local archive lacked. Parsing the
exact tagged datamine catalog for a read-only training override recovered 780
legal BR 8.7 lineups. The rest failed the usual roster or assignment checks.
The same archive check found no verified catalogs for five 2.59 patches
associated with 28,867 rejected assignments in the training report.
[Tagged 2.61.0.60 catalog](https://github.com/gszabi99/War-Thunder-Datamine/tree/2.61.0.60)

Add `--first-sortie` to fit with opening evidence. Use the same snapshot and
cutoff for the run with and without the flag to compare the inputs across
the same battle and pair limits. `--first-sortie-targets` fits opening
performance as training targets from existing seat features. It can score a
loadout without decoding its nearest replays at recommendation time. Daily
legacy fitting tries these targets when it has enough memory and reads earlier
opening features when the active model uses them. Use `--previous <active-fit.json>`
to run the promotion checks on battles played after the incumbent's validation.
`--benchmark` includes an additional comparison in the report.

**Cross-squadron validation, 2026-11-29.** The snapshot held 143,094 replays.
Of these, 137,087 decided 8v8 battles met the roster and opening-vehicle
requirements. The other replays had incomplete human rosters (4,202),
unidentified openings (1,640), excess aircraft (122), undecided results
(37) or ambiguous squadron tags (6). The eligible battles cover 850
squadrons and 11 BRs. The extract kept all
37,746 same-roster comparisons, restored earlier availability for 26,206
battles from an archive and used exact client-version ratings for 108,490
eligible battles. The vehicle cache supplied ratings for the other versions.

The table covers later battles involving at least one of the 202 reserved
squadrons. Player fits score the selected players. The assignment fit at
BR 14.7 also scores roles and vehicles. Across the ten adopted BRs, log loss
went from 0.56133 to 0.54947 on 35,842 battles. Winner accuracy went from
70.44% to 71.36%. BR 5.0 had four fewer correct winner picks in its
reserved-squadron sample.

| BR | Fit | Reserved squadrons | Held-out battles | Log loss |
| --- | --- | ---: | ---: | ---: |
| 5.0 | Player | 48 | 1,009 | 0.49096 → 0.48375 |
| 6.0 | Player | 76 | 2,711 | 0.49118 → 0.47902 |
| 7.0 | Player | 76 | 2,850 | 0.50843 → 0.49984 |
| 8.0 | Player | 79 | 2,460 | 0.52406 → 0.50826 |
| 8.7 | Player | 69 | 1,461 | 0.56935 → 0.55310 |
| 9.7 | Player | 95 | 4,470 | 0.53839 → 0.52634 |
| 10.0 | Player | 92 | 4,220 | 0.62083 → 0.61304 |
| 10.7 | Player | 93 | 3,775 | 0.58183 → 0.57332 |
| 12.0 | Player | 105 | 5,176 | 0.56145 → 0.54567 |
| 14.7 | Assignment | 104 | 7,710 | 0.59577 → 0.58313 |

That release used the pooled fallback at BR 9.0. Its specialist assignment candidate went from
0.53989 to 0.53617 on 3,586 later battles involving reserved squadrons, with
a positive upper confidence bound on the loss change.

At BR 14.7 the packaged teammate equipment correction was also evaluated
on top of the shared assignment model. Across 5,123 same-roster pairs,
log loss went from 0.56381 to 0.56034, with a six-hour-block 95% upper
bound of −0.00202 on the change.

**BR transfer validation, 2026-11-29.** The pooled player fit reduced log loss
from 0.54142 to 0.53668 on 4,470 later BR 9.7 battles involving reserved
squadrons. We also fit eleven chronological folds, each excluding the target
BR from fitting and tuning. Across 39,428 later battles at the excluded BRs
involving reserved squadrons, the player fits reduced pooled loss from
0.56218 to 0.56018. Eight BRs had lower loss and four passed the full promotion
checks. BRs beyond the replay range have no direct validation.

**BR 9.7 validation, 2026-11-27.** The read-only fit restored availability
for 20,349 reparsed battles, used 45 historical vehicle catalogs and drew
132,409 eligible matches from the snapshot. It fitted 56 candidates. On
5,971 held-out BR 9.7 matches, log loss fell from 0.532541 with the earlier
network to 0.529471 with the selected fit. Across 1,599 changed-assignment
pairs at that BR it fell from 0.482167 to 0.481480. The 44 WLILY matches at
BR 9.7 still give an uncertain squadron-specific estimate. The results
measure forecasts of recorded games. That fit covered WLILY at BR 9.7.

On the same snapshot, parallel feature calculation and fit scheduling took
86 seconds on 28 logical CPUs, down from 190 seconds with serial feature
calculation. The model and evaluation were identical. The ordered database
scan took 16 seconds and the parallel feature calculation took five seconds.

**Opponent strength and role interactions, 2026-11-27.** The selected
71-input fit lowered BR 9.7 log loss from 0.529471 to 0.520113 on the same
5,971 held-out battles. Accuracy went from 73.74% to 74.16%. The change
from 0.481480 to 0.480880 on 1,599 same-roster pairs remains uncertain.
The tuned role interaction raised loss from 0.464180 to 0.465230 on the
894 pairs where it changed the predicted role mix score. The bundled WLILY
fit uses the opponent features and the individually scored assignments.

**Role mix residual check, 2026-11-27.** Two fits on an offline snapshot
each used 28 logical CPUs and tested 56 model configurations. Fitting the
interaction after the selected network's seat scores still raised BR 9.7
log loss from 0.51584 to 0.51626 on the 5,094 holdout matches it changed.
Log loss rose from 0.46457 to 0.46548 on the 894 changed-role pairs.
The interaction failed the existing promotion checks.

**First-sortie check, 2026-11-27.** The replay extract held 131,477 eligible
matches. Each fit used 28 threads. On 5,971 held-out BR 9.7 battles,
log loss went from 0.51981 to 0.51940. On 1,599 same-roster vehicle-change
pairs it went from 0.48054 to 0.48043. On 44 WLILY battles it went from
0.49967 to 0.50575. The small cohort leaves the squadron-specific effect
uncertain. The bundled fit was validated through the same cutoff, so
promotion requires later matches.

**Lineup-aware validation, 2026-11-28.** The full-history run used 56 fits
on 28 threads and drew 134,641 eligible matches. In 1,728 BR 9.7 battles
played after the packaged fit's validation, log loss fell from 0.52958 to
0.52781. On 508 later pairs where the same eight changed equipment, it fell
from 0.47987 to 0.47956. A control refitted without the six new inputs on the
same data scored 0.52882 and 0.47980 respectively. On the full BR 9.7 holdout,
the lineup-aware fit scored 0.52172 versus 0.52155 for the refitted control.
It scored 0.48062 versus 0.48082 on the 2,232 assignment-change pairs.
The fresh sample covers two UTC dates. Replacing the packaged fit requires
at least three qualifying dates at the same cap.

An earlier BR 10.7 check covered 9,988 battles and 2,988 same-roster pairs.
The new assignment fit lowered pair loss from 0.51903 to 0.51830 against
the refitted control. Its log loss on 100 WLILY battles exceeded the promotion
baseline, so the assignment fit failed validation at that cap. The original
player-only inputs also scored lower log loss than the expanded player
inputs, 0.56502 versus 0.56605. Daily fitting uses the expanded inputs for
assignment scoring and the original inputs for the player-only fallback.

**First-sortie training targets, 2026-11-28.** A read-only study used
134,641 eligible matches and 1.69 million observed first sorties. Four
regression outputs learned the first vehicle's enemy kills, chance of an
enemy kill, aircraft kills and loss in its first two minutes. The inputs
were histories available before the battle. A reparse's opening label was
eligible only if its blob was available at the attested result time.

The comparison added those forecasts to the existing score with the same
earlier calibration matches and assignment pairs in both arms. Per-player
predictions were summed for each team. The same fits also tested role
coverage using the first and second strongest air and SPAA forecasts,
ground performance and opening role counts.

| Held-out cohort | Reference pair loss | First-sortie pair loss | First sortie and familiarity |
| --- | ---: | ---: | ---: |
| BR 9.7, 2,232 same-roster pairs | 0.47959 | 0.47684 | 0.47512 |
| BR 9.7, 508 pairs after the bundled fit's validation | 0.47783 | 0.47442 | 0.47200 |
| BR 10.7, 2,684 same-roster pairs | 0.51534 | 0.51446 | 0.51479 |

The BR 9.7 pair loss fell by 0.00275 with the first-sortie outputs, with a
paired six-hour-block 95% interval of −0.00344 to −0.00206. Counting just
the players with a previous start in the chosen vehicle lowered loss by
0.00099. The first-sortie outputs raised BR 9.7 battle loss from 0.52119 to
0.52211. Adding role coverage brought it to 0.52116 and pair loss to
0.47559. At BR 10.7 the first-sortie outputs lowered battle loss from
0.56528 to 0.56485. The larger BR 9.7 familiarity gain weakened at BR 10.7.
The study leaves these scoring changes as candidates for future validation.

`capCloseSameRoster` and `benchmarkCloseSameRoster` in training reports
show the subset where the statistical baseline put the two recorded setups
within 2:1 odds. The filter uses the same pre-battle history for both
assignments. It provides a separate view of matchups where a setup change
could plausibly affect the prediction.

**First-sortie promotion check, 2026-11-29.** The read-only snapshot held
136,860 eligible battles. The 56-fit run used 28 logical CPUs and decoded
1,748,093 usable first-sortie observations. Against the same refitted network
without the supervised outputs, fresh BR 9.7 same-roster pair loss fell from
0.47123 to 0.46958 across 1,094 pairs. Winner loss rose from 0.51726 to
0.51797 across 3,947 fresh battles. The first-sortie correction failed its
validation gate. The assignment fit without it lowered fresh winner loss from
0.51892 with the packaged model to 0.51726, with a positive upper confidence
bound and higher pair loss. The promotion check retained the packaged fit.

#### Forecasts with unknown starting vehicles

The v9 replay backtest compared three pre-start inputs on 28,661 battles in
three non-overlapping chronological holdouts. Each fit used earlier data.
All three variants used the recorded player identities. Vehicle guesses used
only earlier starts available at forecast time. The weighted variant averaged
the contributions of up to three eligible vehicles and used the player score
for the remaining weight.

| Holdout (2026, UTC) | Battles | One vehicle guess | Player score only | Weighted vehicle guesses |
|---|---:|---:|---:|---:|
| October 23–29 | 5,113 | 76.16% | 75.45% (−36) | 75.75% (−21) |
| November 7–13 | 14,155 | 70.58% | 70.80% (+31) | 70.94% (+50) |
| November 26–December 2 | 9,393 | 72.65% | 73.03% (+36) | 73.07% (+39) |
| All holdouts | 28,661 | 72.25% | 72.36% (+31) | 72.49% (+68) |

Parentheses give the net change in correct winner picks relative to one
vehicle guess. Weighted guesses corrected 479 picks and introduced 411 errors
(+0.24 percentage points, paired six-hour block 95% interval +0.04 to +0.44).
The player-only change was within uncertainty (−0.20 to +0.42 percentage
points). Weighted guesses are a fallback candidate for unknown vehicles.

Using the actual starting vehicles from the replay gave 72.86% accuracy and
174 more correct picks than one guess. This replay comparison measures the
value of knowing the starters. There were no logged pre-start setup
confirmations in the snapshot. A prospective check requires freezing the
available roster and vehicle confirmations before the battle starts and
comparing both forecasts against the eventual winner.

#### Equipment for the selected eight

The selector scores equipment using starts recorded when teammates played
together. It compares each pair's opening roles, joint role choices and
exact vehicles with the two players' individual histories. Each estimate
shrinks toward those individual rates. The scorer uses complete, finished
squadron replays with a 28-day half-life. One model takes the numeric BR and
the six overall and same-BR features. Regularized BR interactions let each
feature's effect vary smoothly with the cap. When the current cap has no
history, its three local features are zero. A replay enters the history once
its result is stored.

The adaptive fit gives BRs with fewer training pairs more weight. It blends
that estimate with the earlier pooled fit using the selected roster's
decayed mean same-BR starts per teammate pair. With no such starts it uses
the pooled fit. The bound on the correction changes more gradually near the
center of the learned BR range.

The established score chooses the roster. A required player whose confirmed
list supplies no eligible vehicle remains visible with an equipment check.
An equipment restriction takes priority over an unrestricted alias when the
same account appears twice at the same required priority.

The equipment model then compares legal loadouts for those eight. The fit
bounds the correction relative to the established setup. Starting proposals
consider every eligible replay-backed option. The search retains proposal
vehicles and considers up to twelve historical choices per seat and role
alongside them. It can change several assignments together and respects
fixed role counts, confirmed vehicles and locked seats. It explores
the most promising branches first, bounding the remaining seat scores by
role counts and the teammate scores by the vehicles already selected. It
keeps the best setup found within 24,000 branch evaluations and checks
one- and two-seat changes if the budget is exhausted. With at least 96
options in total and at least four players with eight or more options, the
selector tries several starting loadouts and reserves part of its 12,000
branch evaluations for competing choices at the first open decision.
For confirmed teams, a second search reuses earlier feasible loadouts and
checks up to 8,000 more branches, or 3,000 in a wide search. It compares
near-tie equipment against the selected setup using the same score gap as
the randomized choice check.

**Decomposed v9 hybrid & debiased teammate synergy, 2026-12-02.** The shared
and transfer models were upgraded to version 9 (`SetupHybridBundle`,
`setup-gbdt.ts`, `setup-hybrid-train.ts`): a pairwise team-sum histogram GBDT
combined with 2-layer residual MLPs (SiLU/tanh, AdamW, cosine LR annealing)
trained across all logical CPU threads. The 100-feature schema appends 15 v9
features (smooth Cauchy BR-proximity player/role statistics, cross-stage
lineup-Elo vehicle meta prior from `CrossStageVehicleHistory`, and per-domain
`brGapAir`/`brGapGround`). The model decomposes additively into a role- and
vehicle-invariant player head (`setupNeuralPlayerAdjustment`, evaluated once
per player) and a non-linear assignment residual head
(`setupNeuralAssignmentAdjustment`, without linear BR extrapolation), so
unseen or confirmed vehicles inherit the player's full strength and role skill
(including prior squadron battles played on higher-BR vehicles) instead of
dropping them. `setup.ts` also preserves `roleScores` on upgraded
`'account'`/`'confirmed'`/`'lineup'` vehicles, penalizes severely undertiered
unstarted fallbacks when no decomposed model runs, fixes `rankFixedEquipment`
to report the updated base score, and uses a dense `Float64Array` edge matrix
plus 1-opt/2-opt polishing before branch-and-bound (`6.6 ms` median for 8
candidates and `17.4 ms` for 64 candidates with v9 hybrid + confirmed vehicles
+ equipment synergy + alternatives).

In 5-fold chronological and withheld-BR validation across 32,723 held-out
battles (13,689 reserved-squadron battles across BR 14.7, fresh BR 8.7 and
withheld BR 7.0 / 6.0 / 5.0), the decomposed v9 hybrid reduced pooled
reserved-squadron winner log loss from `0.53454` (baseline) and `0.52819`
(1-layer player MLP) to `0.52284` (`-0.01170` vs baseline). On fresh BR 8.7
replays (2026-11-30 – 12-02, after the November 29 bundled model cutoff):

| Fresh BR 8.7 cohort | Matches | Baseline | Prior v5 shared | v9 decomposed hybrid | 6h upper 95% vs base |
| --- | ---: | ---: | ---: | ---: | ---: |
| All battles | 2,184 | 0.50092 | 0.48299 | **0.48056** (75.9% acc) | −0.01259 |
| 51 reserved squadrons | 874 | 0.50389 | 0.48804 | **0.48499** (74.5% acc) | −0.00650 |
| Cold-boot transfer (all / reserved) | 2,184 / 874 | 0.50620 / 0.51209 | — | **0.49945 / 0.50352** | −0.00512 / −0.00533 |

Same-roster change pairs exhibit strong win-stay/lose-shift selection bias
(`45.3%` first-game win rate on 25,270 pairs), which inverted the previous
pair-fitted `setup-equipment-seed.json` weights and worsened fresh ordinary
battles by `+0.02006` log loss. `fitSetupEquipmentOrdinary` (CLI `--ordinary`
in `train-platoon-equipment.ts`) fits non-negative teammate habit and
lineup-Elo-adjusted teammate role/vehicle synergy weights (`synergyWeights`)
directly on ordinary battles, turning the equipment correction on top of v9
into a net improvement on fresh BR 8.7 (`0.48128 → 0.48100`, `n = 2,181`).

**Multi-signal vehicle meta, BR-invariant assignment & selection fixes,
2026-12-03.** Two selection bugs and two structural modeling bottlenecks were
fixed:

- **Selection & BR-patch parity (`setup.ts`):** with decomposed models every
  eligible vehicle is modeled, so comparing raw neural+prior `contribution` in
  `keepBetterVehicle` ignored `option()`'s evidence-tier familiarity discount
  (`-0.055` account / `-0.075` lineup / `-0.19` unplayed role), allowing
  unplayed lineup vehicles to beat higher-total-score played vehicles and
  producing positive backup `scoreDifference` entries on `8.3%` of BR 7.3 seats
  and `9.2%` of BR 6.3 seats. `keepBetterVehicle` now ranks modeled tiers by
  full seat `option.score`, keeps the `brGapPenalty` safety floor past
  `LARGE_CAP_GAP` (1.7 BR) when `comparableCapStarts === 0`, applies
  `vehiclePrior` only to same-rating starts (`comparableStarted`, matching
  training parity across BR patches), and runs multi-pass 2-opt polishing in
  `searchEquipmentPlans`. Across 360 live seats on BR 8.7, 7.3 and 6.3,
  contradictory positive backup alternatives dropped from `8.3–9.2%` to
  **`0.0%`**.
- **115-feature schema & mirror-match-immune vehicle meta (`setup-meta.ts`,
  `setup-neural-features.ts`, `setup-neural-data.ts`):** appends 15 features
  (`100..114`, preserving width-100 v9 prefix compatibility): 7 strictly causal
  decayed vehicle meta signals from `CrossStageVehicleHistory`
  (`crossVehicleWinBridged`, `crossVehicleMetaElo`, `crossVehiclePickShare`,
  `crossVehicleRelScore`, `crossVehicleCombat`, `crossVehicleAirKills`,
  `crossVehicleSurvival`, bridged across BR-change patches via `baseIds` so
  BR decompression does not erase top-tier history and mirror-match meta
  vehicles retain Elo/combat/score signals even when win residuals cancel) plus
  8 catalog features (`brGapFighter`, `brGapHeli`, `brGapSpaa`, `brGapLight`,
  `brGapTank`, `brHeadroom`, `isPremium`, `hasScoutDrone`). Stage-2 assignment
  (`SETUP_NEURAL_V10_ASSIGN_INPUTS`, 61 features) drops raw `br` so vehicle and
  role valuation generalizes cleanly to unseen BR stages. Cold-boot transfer
  (`setup-neural-transfer.json`) also trains a BR-invariant non-opponent
  decomposed assignment head (`SETUP_NEURAL_TRANSFER_ASSIGN_INPUTS`, 44
  features).
- **Histogram-subtracted GBDT & full-thread hybrid trainer (`setup-gbdt.ts`,
  `setup-hybrid-train.ts`):** `trainSetupGbdt` uses LightGBM-style histogram
  subtraction (building only the smaller child and subtracting from parent),
  optional leaf-wise growth, exact per-seat clamp subgradients, and contiguous
  local binning. The quantile sample includes both full teams and JSON
  preserves the exact Float32 splits. `trainSetupHybridParallel` reuses a
  persistent worker pool
  across Stage 1 (20 GBDTs + 8 compact 2-layer MLPs), parallel exact Stage-1
  scoring, Stage 2 (20 GBDTs + 8 compact non-linear MLPs), and holdout scoring;
  selects ensembles using exact seat-level `evaluateHybridComponent` `tanh`
  bounding (eliminating Stage-1→Stage-2 train/serve skew); trains on 100% of
  squadrons under `--publish`; and supports `--previous` promotion checks.

Evaluated end-to-end on the `2026-12-02T22:00Z` snapshot (111,044 eligible
battles) with strict chronological/withheld-BR splits:

| Holdout cohort | Matches (res.) | Baseline | Player head | Full decomposed | Assignment lift | 6h upper 95% |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Fresh BR 8.7 post-v9 (`12-02 05:40–22:20Z`, shared vs v9 `0.49181`) | 771 | 0.51094 (74.3%) | 0.49815 | **0.48875** (76.1%) | −0.00939 | −0.01638 |
| Fresh BR 8.7 post-v9 (cold-boot transfer vs v9 transfer `0.49837`) | 771 | 0.51114 (75.0%) | — | **0.49335** (76.1%) | −0.00502 vs v9 | −0.01537 |
| Chronological latest 6d (BR 8.7/9.7, all / 93 reserved) | 8,966 / 3,790 | 0.53230 / 0.53327 | 0.51868 / 0.51912 | **0.51470 / 0.51790** | −0.00398 / −0.00123 | −0.01351 / −0.00884 |
| Withheld unseen BR 8.0 (shared, all / 85 reserved) | 6,902 / 2,797 | 0.50846 / 0.52759 | 0.49476 / 0.51095 | **0.49017 / 0.50693** | −0.00459 / −0.00402 | −0.01271 / −0.01409 |
| Withheld unseen BR 6.0 (shared, all / 80 reserved) | 6,781 / 3,141 | 0.50167 / 0.48577 | 0.48635 / 0.46980 | **0.47850 / 0.46096** | −0.00785 / −0.00884 | −0.01947 / −0.02052 |
| Withheld unseen BR 8.0 (cold-boot transfer, all / 85 reserved) | 6,902 / 2,797 | 0.51618 / 0.53299 | 0.51130 / 0.52844 | **0.50744 / 0.52534** | −0.00386 / −0.00310 | −0.00466 / −0.00179 |

In a 7-fold ablation across 38,250 held-out battles (16,181 reserved-squadron
battles) and 13,061 within-player multi-vehicle choice groups, the 15 new
features plus BR-invariant Stage-2 head increased single-GBDT assignment lift
by `+70%` (`−0.00301 → −0.00511`), raised future chosen-vehicle win rate from
`42.80%` to `43.35%` (`+0.55 pp`), combat from `0.2132` to `0.2448` (`+14.8%`),
and relative score from `−0.0450` to `−0.0228`. Published
`setup-neural-shared.json`, `setup-neural-transfer.json`, and
`setup-equipment-seed.json` (`validatedThrough = 2026-12-02T22:00:00Z`).

**Fresh validation, 2026-12-06.** The BR 8.7 replay comparison used 3,036
completed battles that started after the bundled v9 cutoff. The report
included 1,445 battles involving squadrons reserved from the refit and 865
same-roster equipment changes. Both assignments in each comparison used
history available before the earlier battle.

| Forecast | Bundled log loss | Refitted log loss | Bundled winner accuracy |
| --- | ---: | ---: | ---: |
| Shared v9 | 0.49020 | 0.49112 | 75.86% |
| Cold-start v9 | 0.49781 | 0.49949 | 74.57% |

Both comparisons retained the bundled weights. The shared fit's same-roster
pair loss went from 0.44343 to 0.44328, with a six-hour-block 95% upper bound
of +0.00066. The holdout measures forecasts for recorded players and first
spawns. The snapshot contained zero recorded setup decisions.

The ordinary equipment refit used the same causal lineup Elo expectation
as the interactive scorer. Reserved squadrons were excluded from fitting
and calibration. On the same 3,036 matches, the refitted equipment layer
changed the reference forecast's log loss from 0.48928 to 0.48919, with a
six-hour-block 95% upper bound of +0.00112. The packaged equipment weights
were retained.

With the revised tuning and replay-patch loadout ceilings, the BR 8.7 check
through December 6 at 19:30 UTC covered 3,176 fresh matches. Winner log
loss moved from 0.48842 with the bundled model to 0.49045 with the refit.
Across 288 close same-roster equipment changes, it moved from 0.67664 to
0.67616, with a six-hour-block 95% upper bound of +0.00071. The bundled
weights kept their place.

**Chronological data quality audit, 2026-12-06.** The 19:30 UTC snapshot
yielded 110,220 eligible battles. The updated hybrid report accounts for
12,880 earlier non-reserved battles whose surviving result timestamps fall
after the tuning boundary. Within the controlled experiment, 14,697 of
16,049 added training battles have a surviving result timestamp more than a
day after they started. Prior starts on the same
vehicle and rating supported 11.6% of the added seats, 57.3% of the old seats,
and 86.8% of the test seats. Team 1 won 49.89% of the old training matches and
50.47% of the new ones. The availability gap therefore changes the evidence
behind the features at nearly constant class balance. At BR 8.7 alone,
player experience had PSI 3.91 and a KS distance of 0.84 between training
periods. In the November 16–29 reparse interval, 24,864 of 24,924 battles
were listed at least a day before their surviving ingest timestamp. The
available backups already contain the reparsed versions. The retrospective
test uses the timestamps that attest to the current scoreboard.

For the data-volume experiment, the old training pool ends at the November 16
14:00 UTC stage change. All training results were available by December 1 at
15:00 UTC. Tuning used 1,046 subsequent matches with results available before
the bundled model's December 2 22:00 UTC cutoff. The six arms excluded the
same reserved squadrons from training and tuning. Within each of three seeds,
the 25%, 50%, and 75% arms used nested samples of the new pool. Two-head GBDT
fits used the same causal features, scoring formula, and tuning budget. The
proportions govern supervised labels. Each arm uses the replay history
available at the decision. The same 3,176 later BR 8.7 games were split at
December 5 17:21:04 UTC into two tests of 1,588. Lower log loss is better.

| Fit | Old | New | Train matches | Earlier test | Later test | All 903 setup pairs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 100% | 0% | 45,471 | 0.51686 | 0.47293 | 0.44083 |
| B | 100% | 25% | 49,483 | 0.51596 | 0.47127 | 0.44063 |
| C | 100% | 50% | 53,496 | 0.51531 | 0.47259 | 0.44020 |
| D | 100% | 75% | 57,508 | 0.51614 | 0.47289 | 0.44071 |
| E | 100% | 100% | 61,520 | 0.51474 | 0.47187 | 0.44000 |
| F | 0% | 100% | 16,049 | 0.52369 | 0.48187 | 0.44158 |

These are averages over seeds 17, 47, and 83. E's combined winner loss
ranged from 0.49234 to 0.49462 and A's from 0.49322 to 0.49591. F was
worse than A under each seed. At seed 17 its paired difference was +0.00895,
with an approximate six-hour-block 95% interval of +0.00547 to +0.01244.
Reducing the weight of delayed labels had mixed effects on earlier
walk-forward folds. On this test the weighted E GBDT averaged 0.49447,
and 14-day recency weighting averaged 0.49549, against 0.49331 with uniform
weights. An additive ridge control reproduced the weak new-only result.
Its learning curves, correlation and interventional SHAP diagnostics were
computed separately from the native GBDT fits. Opponent strength led player
importance in both models. BR gap and cross-stage vehicle combat and score
were among the most used assignment features by the mixed GBDT.

Ordinary and frozen-pair seats now use the same hourly cross-stage vehicle
view as the serving cache. Training also respects that cutoff for cached
opponent features. A repair that changes only later spawns preserves the
scoreboard timestamp. The full hybrid tests reduced the winner-loss gap
against the bundle from +0.00203 to +0.00042 on the same games. With the
revised features, bundled and refit winner accuracy were 75.98% and 76.07%.
On 288 close setup pairs, refit loss fell from 0.67652 to 0.67464 against the
bundle, with a six-hour-block 95% upper bound of −0.00008. The refit failed
the winner promotion check. The snapshot had zero setup decisions, so the
replay tests measure recorded lineups and setup changes.

The shorter tuning experiment with all squadrons used 78,298 training
matches. Winner loss moved from 0.48863 to 0.48810, with a six-hour-block 95%
upper bound of +0.00067. The standard reserved-squadron fit with the shorter
window had a winner-loss change of +0.00049. Cold-start transfer moved from
0.49618 to 0.49700. The ordinary equipment refit moved from 0.48834 to
0.48820 against its neural reference, with an upper bound of +0.00042.
Equipment fitting keeps team history indices independently of opening
trajectory decoding and uses the reference model's BR and history scope.

**Model recheck, December 6 at 20:50 UTC.** The snapshot held 110,225 eligible
matches. The bundled fits and candidates were tested on the same 3,337
subsequent BR 8.7 matches. The unmodified shared trainer's winner-loss
difference was +0.00130 against its bundle. With the corrected decay and
features the shared difference was +0.00060 (0.48686 versus 0.48746), and
the cold-start difference was −0.00026 (0.49702 versus 0.49676). Their
six-hour-block 95% upper bounds were +0.00206 and +0.00155, respectively.
The paired assignment checks used 939 frozen comparisons. Both refits
failed the promotion checks.

A sensitivity run estimated availability for the affected training replays
from 37,452 earlier listing-to-ingest delays. The median delay was 14 seconds
and the 90th percentile was 3 hours 24 minutes. It advanced 24,800 timestamps
in the scratch training history, increasing training matches from 45,398 to
58,124. The tuning and test histories, labels, and reference calibration used
the actual timestamps. Against the same reference, the simulated candidate
gave 0.48796 winner loss (difference +0.00109, 95% upper bound +0.00236) and
0.43375 setup-pair loss (difference −0.00045, upper bound +0.00045). Estimated
delays are used only for sensitivity analysis.

The A–F experiment was repeated with three seeds and the updated feature
pipeline. On the combined holdout, GBDT winner losses were 0.49201, 0.49051,
0.49181, 0.49100, 0.49118 and 0.49972. The new-only fit again lost to all
five mixes. The 25% mix had the lowest mean winner loss. The 100% mix had
the lowest mean setup-pair loss (0.43483).

The ordinary equipment check also compares refitted and bundled weights
with the serving blend and bound on actual alternatives for the same eight.
On 939 frozen comparisons the winner model's equipment-free log loss was
0.43652, the bundled correction gave 0.43683 and the ordinary refit gave
0.43712. The bundled correction increased loss in both time slices. On all
3,337 ordinary matches the change was −0.00005. Among 1,012 matches with
reference odds within 2:1 it was +0.00062, with a six-hour-block 95% lower
bound of +0.00020. At BR 8.7 the selector uses a zero teammate correction
since this review. The same-roster search still evaluates alternative
loadouts and reserves with the base and neural assignment scores. The
cap-specific review lives in `setup-equipment-seed.json`.

Map pool, exact mission and named-opponent effects failed their BR 8.7 gates.
The physical-side holdout had no qualifying rows. The BR-weighted
partial-opener check on the snapshot through December 6 at 21:47 UTC passed
at BR 8.7 (22,673 matches, 0.609398 to 0.609064 log loss, upper bound
−0.000211) and BR 7.3 (22,675 matches, 0.615340 to 0.615061, upper bound
−0.000178). BR 7.3 had no same-cap context rows.

Hybrid tuning uses earlier winner forecasts and same-roster equipment changes
to shortlist assignment heads and choose their ensemble weights and blend.
When at least 80 tuning pairs are available, the selected blend must improve
winner loss and preserve BR-weighted pair loss. Pair features share the first
decision's history, and closer prior odds are preferred when enough qualify.
Hybrid promotion requires at least 500 fresh battles at the target BR across three
UTC dates. A nightly specialist also requires at least 30 fresh matches from
its squadron at that BR across three UTC dates. It must preserve winner log
loss on those matches. Nightly fits serve at their validated cap. The shared
model serves elsewhere, including for previously saved nightly fits with a
cross-BR scope.

The report includes `capCloseSameRoster` for equipment changes whose prior
odds are within 2:1, and `capSameOpponentRoster` for games where the opposing
eight also stayed the same. `capSameOpponentAssignment` requires those eight
to keep their player-to-vehicle assignments, and can also compare directly
with the incumbent. `capDistinctMatchPairs` counts the underlying battles
once when both sides changed assignments in the same pair of games. The
earlier game must finish by the next start. A candidate must preserve close
comparisons when at least 80 qualify. The shared and transfer fits serve
across BRs.

**Replay holdout through December 6 at 21:40 UTC.** With the exact 2.61.0.60
catalog supplied, 4,195 fresh BR 8.7 battles and 1,167 frozen same-roster
comparisons qualified. The bundled shared model had 76.42% winner accuracy.
Winner log loss was 0.48475 for the bundle and 0.48573 for the joint refit.
Across the 360 close setup pairs, losses were 0.67514 and 0.67429 respectively,
with a six-hour-block 95% upper bound of +0.00149 for the change. The refit
failed the promotion checks. The cold-start transfer refit reduced winner
loss from 0.49777 to 0.49709, with a six-hour-block 95% upper bound of
+0.00068, and also failed promotion. The snapshot contained zero recorded
setup decisions.

**Assignment supervision experiment.** An isolated hybrid fit added frozen
same-roster pairs to assignment training at 15% of ordinary-match weight
before recency weighting. Both outcomes had to be available in the training
split. The control and experimental fits used the same tuning objective.
On the December BR 8.7 holdout the additional pairs changed close-pair loss
from 0.67429 to 0.67342 and winner loss from 0.48573 to 0.48593.
An independent October 20 cutoff at BR 7.0 gave close-pair loss
0.66366 to 0.66309 (384 pairs) and winner loss 0.49491 to 0.49538
(4,286 battles). The pair-supervised fits failed promotion.

Using the bundled player head as a fixed offset for the pair-supervised
assignment fit gave BR 8.7 winner log loss 0.48457 against 0.48475 for the
bundle. The six-hour-block 95% upper bound for the change was +0.00050.
Close-pair loss was 0.67375 against 0.67514, with an upper bound of
−0.00014. This fit failed the winner promotion check.

With fold-local equipment weights, the all-BR pair validation reduced log
loss from 0.49656 to 0.49293 on 12,552 recorded-BR pairs and from 0.50355
to 0.50020 on 17,920 withheld-BR pairs. A candidate fit available at the
December 2 cutoff also reduced loss on the 1,163 fresh BR 8.7 equipment
pairs from 0.43186 to 0.42895. On the same cohort's 4,195 individual
battles, the correction raised winner loss from 0.48481 to 0.49063
(six-hour-block 95% interval for the change +0.00209 to +0.00954). The
BR 8.7 review still calls for a zero teammate correction.

To compare a fresh shared fit with the bundled model, run the read-only CLI.

```sh
npm run platoons:train -- <snapshot.db> 8.7 <cutoff-ISO> <report.json> \
  --shared-br --hybrid --holdout-days 4 --previous src/platoons/setup-neural-shared.json
```

**One model across BRs, 2026-11-29.** The shared player network lowered
winner log loss from 0.55938 to 0.54827 across 39,428 later battles at 11
BRs involving reserved squadrons. On the 35,842 battles covered by the
earlier BR-specific fits, their loss was 0.54947 and the shared network's
was 0.54923. Its BR 9.0 result was uncertain. Separate folds withheld all
training and tuning labels at BR 7.0, 8.7 or 9.7. The shared network passed
the existing player check in each fold.

The equipment comparison used the same 137,087-match extract and 37,746
same-roster pairs. Each chronological fold fixed its candidate weights and
tuning decisions before its test period. Both recorded setups used only
history available before the earlier battle. The comparison reserved
squadrons from fitting and calibration.
The transfer test additionally excluded each target BR from fitting and
tuning and suppressed its exact-BR features. The two test cohorts overlap.

| Later comparisons | Pairs | Earlier selector | Common weights without BR | Common weights with BR | BR-specific fits |
| --- | ---: | ---: | ---: | ---: | ---: |
| Recorded BRs | 21,466 | 0.50721 | 0.50513 | 0.50533 | 0.50511 |
| Withheld BRs | 30,141 | 0.50843 | 0.50632 | 0.50625 | |

The shared BR fit picked 57 more winners in the first cohort and 63 in the
second than the earlier selector. On 9,742 close choices at recorded BRs,
loss dropped by 0.00241. The shared fit lowered loss at nine recorded BRs.
At BR 8.7 it rose by 0.00019 and at BR 10.0 the change was under 0.00001.
The few replays already available when the BR 10.0 stage was played provided
little equipment evidence. These are replay comparisons. The effect on
future games at BRs outside the replay range is unmeasured.

An independent BR 9.7 check used the games that started after the packaged
weights' cutoff on November 29. On 514 eligible games, winner log loss moved
from 0.50847 to 0.50770 with 379 correct picks in both arms. On 147 same-roster
equipment changes, loss moved from 0.46516 to 0.46235 with three fewer correct
picks. The fresh sample covers one UTC date.

**Adaptive equipment fit, 2026-11-29.** The adaptive fit and the preceding
shared fit were refitted before each stage's test period. This comparison
used the same replay extract and squadron split. The close subset uses
odds within 2:1 under the preceding shared fit.

| Later comparisons | Pairs | Shared fit | Adaptive fit |
| --- | ---: | ---: | ---: |
| Recorded BRs | 21,466 | 0.50533 | 0.50498 |
| Close choices at recorded BRs | 9,649 | 0.66597 | 0.66529 |
| Withheld BRs without same-BR history | 30,141 | 0.50625 | 0.50625 |

The adaptive fit picked 14 more winners at recorded BRs. The earlier
BR-specific fits scored 0.50511 on that cohort. On 162 later BR 9.7
comparisons, a wider bound raised log loss from 0.46832 to 0.47009. The
published bound yielded 0.46702 with two fewer correct picks than the
preceding shared fit. Those comparisons cover one UTC date and informed
the choice of bound.

```sh
npm run platoons:train-equipment -- <snapshot.db> --all-br \
  --holdout-before 2026-11-29T10:44:43Z --archive <earlier.db> \
  --vehicle-ratings <ratings.json>
```

The current all-BR trainer fits a fresh set of coefficients before each test
window. On recorded BRs it compares against the equipment fit that was
validated and eligible to serve at the window boundary. Withheld-BR folds
use the equipment-free reference because the bundled fits may already have
seen their target BR.

**BR 9.7 replay check, 2026-11-29.** The trainer used 3,206 earlier
same-eight equipment changes. Each held-out comparison uses the history
available before the first start for both setups. Fresh covers matches
played after the incumbent's validation, across three UTC dates.

| Held-out comparison | Pairs | Established log loss | With teammate history |
| --- | ---: | ---: | ---: |
| All fresh changes | 1,154 | 0.47415 | 0.46818 |
| Close fresh changes | 447 | 0.66022 | 0.65000 |
| Fresh rematches against the same squadron | 105 | 0.68077 | 0.66681 |

The fresh six-hour block 95% interval for the log loss change was
−0.00859 to −0.00335. WLILY had 20 held-out pairs and a wide interval.
Some equipment changes follow a previous result, so the measured lift
describes choices in recorded replays. The saved randomized choices
can measure the effect of using those assignments in play.

**Higher BR replay checks, 2026-11-29.** Each cap was compared with the
statistical baseline. Fitting ended at 07:00 UTC on November 17 for BR 10.7,
November 10 for BR 12.0, and November 3 for BR 14.7. Each later subset begins at
07:00 UTC on its first date and uses results available through its last date.
Close comparisons start within 2:1 odds under the baseline.

| BR | Later UTC dates | Pairs | Log loss | Close pairs | Close log loss |
| --- | --- | ---: | ---: | ---: | ---: |
| 10.7 | November 20–23 | 1,570 | 0.51131 → 0.50859 | 627 | 0.66899 → 0.66559 |
| 12.0 | November 13–16 | 1,870 | 0.51201 → 0.50776 | 770 | 0.67752 → 0.67288 |
| 14.7 | November 6–9 | 3,022 | 0.54303 → 0.53845 | 1,542 | 0.66988 → 0.66279 |

The six-hour block 95% upper bounds for the change in log loss were
−0.00120, −0.00287 and −0.00262, respectively. At BR 10.7 the model picked
three fewer winners across the 1,570 pairs.

The read-only trainer takes a snapshot and separate fitting and evaluation
cutoffs. It reports its measured pair comparisons and coefficients. Use
`--fresh-after` to report a later subset and omit `--incumbent` to compare
with the statistical baseline. `--transfer --withhold-br` also excludes the
target BR from fitting and calibration. When withheld in this way, BR 5.0
improved from 0.43914 to 0.43428 on 615 later same-roster pairs, BR 6.0 from
0.43989 to 0.43550 on 1,683, and BR 7.0 from 0.46853 to 0.46442 on 1,976.

```sh
npm run platoons:train-equipment -- <snapshot.db> --cap 9.7 \
  --train-before 2026-11-23T01:30:00Z --holdout-before 2026-11-29T05:25:00Z \
  --incumbent src/platoons/setup-neural-seed.json --archive <earlier.db> \
  --vehicle-ratings <ratings.json>
```

**Full-data fit, 2026-11-23.** The candidate was fitted on all 132,104 complete,
decided 8v8 squadron battles in the extract. Evaluation used 58,865 later
matches across three November stages, with weights fitted before each stage.
History availability used the later of match end and the stored ingest time.
A reparse can overwrite that timestamp, making older evidence conservatively
unavailable in the replayed forecast. Candidate weights and learned starting
mixes failed to improve reliably. Keeping the incumbent player weights and
dropping the separate vehicle-frequency and composition bonuses took pooled
log loss from 0.58575 to 0.58455 (paired change −0.00120, day-block 95% CI
−0.00204 to −0.00047). The change in the 562 WLILY matches remains uncertain.
These checks score recorded assignments. Earlier matches give no counterfactual
results for alternate teams from the same gathering.

A 16-unit neural network with one score per player and role was fitted on
the same 132,104 matches. With the same test periods and fold calibration,
its log loss was 0.58587 overall and 0.59995 for WLILY. The corresponding
production scores were 0.58455 and 0.59523. The lineup selector uses the
statistical score with lower held-out loss.

**Vehicle combat check, 2026-11-23.** For players who spawned at least two
different vehicles in the same role and BR cap, the frequency-only score
was compared with a score that also uses the earlier enemy kills and deaths
attributed to each vehicle. Each compared vehicle had at least three earlier
and three later observed battles at the cap. The later outcomes use enemy
kills minus 0.6 times deaths, with the same per-battle caps as the selector.
On 1,146 player-role groups at BR 14.7 and 12.0, adding this measure and
current BR proximity increased the later mean by 0.045 per group. The
held-out BR 10.7 stage had 240 groups, seven changed choices and a
difference of 0.001 per group. These are later observed vehicle outcomes.
The lineup weights fitted on match wins still govern replay-backed roles.

## Cases

`plan.ts` (tests: `plan.test.ts`), over the voice state at each pass. Idle
players: the lobby's, not deafened, and a room's players beyond eight.

| Case | What the post suggests |
|---|---|
| fewer than 8 idle | the next platoon so far, the next to play first |
| 8 or more idle | choose the best supported assignments for each new eight-player team and show where a room is needed |
| a room short of players | choose calls from the idle pool for the existing occupants, then use a later short room if idle players are exhausted |
| a full room, a stronger player idle | a swap for the room's weakest when the gain is ≥ `SWAP_MIN_GAIN` (0.15, ~2.8 points) and the player would not play otherwise: idle players who make a platoon of their own play anyway |
| two full rooms, one stronger | nothing: a swap between them moves strength from one team to the other, and the squadron wins no more |
| more than 8 in a room | its 8 strongest play, the rest are the reserve, idle for other rooms |
| self-deafened | in the lobby: not placed, listed; in a room: plays |
| a squadron outsider (last battle for another squadron within 30 days) | never placed, listed |
| an unknown nick | after every member; never offered as a swap |
| a nick with a typo | taken for the one roster nick it matches whole (`src/nick-search.ts`), shown |
| a room the bot cannot see | left out |
| a renamed lobby or room | still identified by channel ID and category, with its current name; a channel update redraws after the voice debounce, without a ready-button response |
| a stored battle | strengths are read again (30 s debounce) |
| the last morning window of a BR closes (07:00 UTC on rotation day) | the next minute tick redraws the setup for the new cap and invalidates ratings and vehicle suggestions from the previous cap |
| other messages came after the post (a gathering's replies, screenshots) | its next change, while someone is in voice, is sent anew at the channel's bottom and the old post deleted (`sinksPost`); with nobody in voice it is edited where it is |
| nobody in voice | the post is drawn empty for `EMPTY_KEEP_MS` (10 min: a player stepping out keeps it), then deleted; the next player brings it back at the channel's bottom (`emptyVoicePost`). With no post and nobody in voice none is sent: a restart or a deploy posts nothing (the owner's «канал замусорен», 2026-10-22: a standing «nobody is in voice yet» in a shared channel) |
| the bot restarts | the post is edited again (its ID in bot_state); missing members are fetched before the first pass |
| the lobby or the post's channel deleted | the suggestions switch off |
| `/settings platoons remove` | the suggestions stop, the post goes |
