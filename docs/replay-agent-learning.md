# Learning squadron battle agents from replays

Replay data can teach a model which vehicle to start, which sector to occupy,
how to move between positions and how a team typically distributes its vehicles.
Train these decisions from the same match timeline. Let each vehicle act on its
own observations and use a team message channel when allies are available. An
optional coordinator can propose assignments through the same interface. Use an
interactive simulator to test how those decisions change the outcome of a battle.

## Replay data and measured coverage

The December 4, 2026 SQLite inventory contained 148,963 realistic squadron
battles from July 15 through December 4, across 50 locations and 194 mission
variants. There were 147,485 battles with 16 recorded participants and 148,926
with a known winner. The database held 2,385,066 participation rows, 1,884,199
destruction events and an event blob for each battle. Player and squadron rating
histories are available for historical skill features. The archive has a gap
from August 2 through September 23. [Replay data quality](replay-data-quality.md)

### Raw archive and decoded events

The following read-only snapshots cover the same completed matches on both sides
of each storage comparison. Raw sizes sum the archived parts and event sizes sum
the corresponding SQLite blobs. The two formats retain different information.

| December 4 snapshot | Battles | WRPL parts | Raw WRPL | SQLite events |
| --- | ---: | ---: | ---: | ---: |
| 08:12:53 UTC | 200 | 1,760 | 943 MiB | 38.2 MiB |
| 08:55:58 UTC | 1,275 | 11,168 | 5.66 GiB | 239.5 MiB |

Adding Zstandard level 9 on top of the original parts saved **0.6%** across 28
battles sampled by raw size. The WRPL packet streams already use Zstandard or
zlib. The SQLite events are about **25 times smaller** and carry the extracted
telemetry in a compressed columnar format. Use the event blobs to build the
dataset and retain the original parts for future decoder improvements. All 28
sampled event blobs contained player tracks, spawns, capture events or progress,
and the team score timeline. [WRPL packet decoding](../src/wrpl/replay-events.ts#L889)
· [SQLite event codec](../src/wrpl/events-codec.ts#L6)

The raw-archive snapshots consisted of BR 10.7 on build 2.61.0.33. The 1,275-battle
snapshot covered 51 exact mission settings on November 20, from 14:01:30 to
20:04:38 UTC. Use the wider SQLite history for coverage across stages and builds.

### Vehicle and telemetry coverage

An intermediate census of 301 completed archived battles, covering 22 exact
mission variants, found 4,803 confirmed human first spawns. Classes use the
local vehicle dictionary.

| Vehicle class | First spawns | Distinct models |
| --- | ---: | ---: |
| Tanks | 1,806 | 46 |
| Light vehicles | 1,286 | 56 |
| Fixed-wing aircraft | 940 | 43 |
| SPAA | 694 | 34 |
| Helicopters | 77 | 10 |

Tracks are suitable for labeling positions and routes. Coverage of detailed
telemetry depends on when each replay was decoded. An 80-battle sample found
ground tracks in every battle. Extended telemetry was absent in 40 sampled
battles from July through October and present in all 30 battles from three
late-November and early-December windows. Ground orientation and velocity are
sampled at most once per two seconds, aircraft motion at most once per second,
and camera state at most once per two seconds. Exact driving, flight and aiming
require synchronized observations and player inputs or a validated interactive
vehicle model. [Telemetry limits](replay-data-quality.md#extended-server-replay-telemetry)

## Training dataset

Build an offline exporter that reads completed battles and looks up
`battle_events` by session key with `decodeEventsPayload`. Older committed
SQLite battles are eligible even when their raw parts are unavailable. For
raw-assisted reads, verify ordered parts with `archive.json` and confirm the
matching committed event record. Ingest writes the marker before the database
commit. Read the submitted `vehicles` and the confirmed `played_vehicles`
separately. The convenient `vehicle` field can fall back to a submitted slot
when played-vehicle evidence is missing. [Archive reader](../src/wrpl/replay-cache.ts#L1071)
· [Ingest ordering](../src/wrpl/ingest.ts#L319)
· [Indexed replay read](../src/db/index.ts#L7908)
· [Vehicle fields](../src/wrpl/battle-transform.ts#L265)

Write Parquet with Zstandard compression and group several complete matches in
each file. Keep the three logical groups below keyed by an internal episode
identifier. Choose file and row-group sizes by measuring bytes per battle and
training examples per second. [Parquet writer settings](https://arrow.apache.org/docs/python/generated/pyarrow.parquet.write_table.html)

| Data group | Fields |
| --- | --- |
| Battles | Exact mission, map geometry version, BR cap, build, start and availability times, duration, result, and telemetry coverage. |
| Lineups | Side, internal player slot, submitted vehicles, confirmed first spawn, vehicle classes, and capability features. |
| Match timeline | Match-relative time in milliseconds, slot and vehicle life, position and sector, state masks, and sparse events such as spawns, captures, destruction and ticket changes. |

Keep exact times for sparse events. Use the existing 60, 90 and 120 second
sampler for opening labels. Compare fixed one- to five-second steps for
mid-battle movement and retain masks for missing tracks, late spawns and
destroyed vehicles. A future endpoint can interpolate a target position. An
observation at time `t` uses only states known by `t`, including the age of the
last observation. Compute any player history features locally as of the cutoff
and export aggregates and episode-local slots. [Position sampling](../src/scout/positions.ts#L285)

Track each exported episode by source `scene_revision` and the versions of the
feature schema and map geometry. A replay repair updates the scene revision.
Write shards to new paths and atomically publish a manifest pointing to complete
shards. Rebuild affected episodes when a dependency changes. Publish trained
weights only after checking coverage, held-out predictions and simulator
performance. [Replay repair revision](../src/db/index.ts#L5459)

## Learning tasks

### Vehicle selection and play

Learn the first spawn as a choice among the submitted vehicles. Filter candidate
actions by the applicable patch, stage cap, confirmed equipment and availability.
Supply a current list of usable vehicles when choosing from an entire hangar.
The existing squadron setup model provides a baseline for team-wide role and
vehicle assignments using recorded starts, experience and player ratings.
[Submitted and played vehicles](../src/wrpl/replay.ts#L124)
· [Squadron setup model](platoons.md#learned-player-and-equipment-scores)

For movement, take a segment of one vehicle life. Inputs include the vehicle's
capabilities, position, recent observations and optional task. Targets include
the next sector, arrival time and when to hold or change position. Begin with a
shared ground policy conditioned on vehicle capabilities. Use family-specific
controllers and action sets for ground vehicles, aircraft and helicopters.
Report coverage by family and exact model. Test transfer to vehicles held out
from training before relying on sparse per-model estimates.

### Team coordination

Build examples from time-aligned snapshots of all eight slots on one side. Use
sector occupancy, objectives, losses and tickets to label how the team
distributes or reassigns vehicles. Treat these labels as observed movements.
Explicit orders, requests and the reason a player changed course require
instrumented demonstrations or simulator experience. Use server-wide positions
to label what happened. During play each policy sees its own observations and
the messages it received.

Give each agent an independent policy and memory. It selects a task itself when
working alone or when a team assignment expires. A team channel carries claims,
releases, requests for help and sightings. Each message includes the sender,
task or sector, time and expiry. Claims can include an ETA. Resolve competing
claims using capability, ETA and a stable tie-break. Expired claims free a task
when a machine is lost or communication drops.

The optional coordinator proposes a plan or assigns tasks that depend on each
other. For example, it can send a reserve to an unoccupied sector while keeping
the remaining assignments. A rule-based assignment by capability and arrival
time gives a baseline. Each vehicle plans the route and can decline an
unreachable task. Learn coordinator decisions only after measuring the value of
explicit assignments over peer communication.

### Opponent opening forecasts

Use the enemy side over the whole opening as one example. Condition on exact
mission, physical spawn side, BR, probable vehicle classes and previous player
or squadron history available at the time of the forecast. At 60, 90 and 120
seconds, predict sector occupancy for at least one and at least two ground
vehicles, and broad approach directions for aircraft. Keep the team together in
the labels to preserve correlated movements. Treat missing tracks separately
from observed absence due to late spawn or destruction.

The existing `/scout` forecast is the baseline. Its team occupancy estimates
use complete histories and come with a sample coverage indicator. Compare a new
model on later matches using Brier score and calibration for sector occupancy,
top-three accuracy for individual sectors, and coverage by map, role and side.
When a squadron or vehicle has little history, fall back to the wider mission,
side and BR distribution. The resulting probabilities can be inputs to an
agent's opening choice in the simulator. [Opening forecast](opponent-scouting.md#opening-position-forecast)
· [Current estimator](../src/scout/positions.ts#L748)

## Pilot and simulation

American Desert Domination at BR 9.7 provides an initial test with 568 full
battles and known winners. Train and tune on 312 July battles from the 2.57
branch. Hold out 256 November battles from 2.61 to test transfer across time and
patch. Across these battles, 7,972 confirmed first spawns had at least two
distinct submitted choices and the first vehicle was in the list. Of those,
4,345 used a vehicle from a later lineup slot. In a separate 40-battle sample,
the existing `/scout` extractor identified both spawn sides in every match and
located 423 of 461 tracked first ground vehicles at 60 seconds.
These are coverage measurements. Use the split to evaluate the learned models.
[Position extractor](../src/scout/positions.ts#L350)

Use an original sector graph with spawn areas, three capture points, limited
visibility, simplified combat and tickets. Start with a tank and a light
vehicle in 1v1 and 2v2 scenarios. Then add SPAA and an abstract air role before
scaling to 8v8. A reproducible seed and simultaneous actions let each policy run
in solo, mixed and fully learned teams. An offline TypeScript runner can share
the repo's replay decoder and export a training format independently of the
simulator. The initial local machine check showed 28 logical CPU threads and
about 31 GiB of RAM. Measure episode throughput before sizing larger runs.

```text
reset(scenario, seed) -> observations
agent.decide(observation, inbox, memory) -> action, messages, memory
step(decisions) -> observations, rewards, finished
```

1. Implement scripted policies and a match log with decisions, messages and
   results. Verify that each vehicle completes solo scenarios, accepts and
   releases tasks, and can operate with scripted allies.
2. Train opening choices and sector transitions by imitation across wins and
   losses. Measure held-out accuracy and calibrated probabilities against
   class and side frequencies and the existing setup and scout estimators.
   Keep whole matches in one split and use chronological patch holdouts. For
   historical forecasts, use only battles already finished and ingested at
   the forecast cutoff.
3. Use simulator play to learn new decisions and reactions. Compare independent
   decisions, peer messages, and peer messages with a coordinator. Use the same
   frozen agents on paired scenarios with swapped sides.
   Measure win rate, ticket differential, redundant assignments and recovery
   after a lost vehicle or message. Include unfamiliar partners and vehicle
   mixes. Consider MAPPO for joint fine-tuning once the scripted environment
   and baselines pass these checks. [MAPPO](https://proceedings.neurips.cc/paper_files/paper/2022/hash/9c1535a02f0ce079433344e14d910597-Abstract.html)

Replay results describe played choices and can also reflect squadron strength,
matchups and spawn side. Interactive episodes let agents try alternatives and
measure their effects under the simulator's rules. Applying an agent to the War
Thunder client requires an authorized observation and control interface. The
official CDK supports scripted missions with built-in AI. Gaijin's rules
prohibit unauthorized gameplay automation. [War Thunder CDK](https://wiki.warthunder.com/war_thunder_cdk)
· [Gaijin Code of Conduct](https://legal.gaijin.net/codeofconduct)
