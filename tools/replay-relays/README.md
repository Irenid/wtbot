# Replay CDN relays over FRP

The bot connects to the CDN over TLS through TCP relays. The local FRP visitor
listens on the Docker host bridge. Each remote relay listens on loopback and
binds its outbound connection to the configured IPv4 address. FRP STCP carries
the traffic through an existing private FRP transport. Parts use healthy
routes in parallel. If a connection fails before or during the body, the same
part tries another healthy route. Later parts avoid the failed route until a
recovery probe succeeds. The direct route and the relays share the aggregate
request pace. Set `WT_REPLAY_RATE_LIMIT_PER_IP=true` when the CDN throttles
each configured IP independently. A 429 then pauses that egress and healthy
egresses keep loading. A 503 with `Retry-After` pauses the whole CDN queue.

## Initial setup

1. Copy `routes.example.json` to `~/.config/wtbot/replay-relays/routes.json`.
   Set `visitor.address` and `visitor.port` to the local transport endpoint
   for `frps` and `visitor.bindAddress` to the Docker host gateway. To read the
   default bridge address, run `docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}'`.
   Each provider connects to the same FRP hub, either directly on loopback or
   through its own private connection. Keep the FRP token in `frp-token` in
   the local configuration directory and on the providers. Use mode `0600`.
2. Render the configuration from the repository root.

   ```bash
   python3 tools/replay-relays/configure.py ~/.config/wtbot/replay-relays/routes.json
   ```

   The generator keeps one STCP key per route in the local configuration
   directory. Preserve that directory when moving the visitor to a new host.
3. On each provider, install its generated `providers/<name>/provider.toml`,
   its route `.env` files and the hub's `frp-token` in
   `/etc/wtbot-replay-relays/` with mode `0600`. Install the two `.service`
   files in `/etc/systemd/system/`. The units expect `/usr/local/bin/frpc`
   and `/usr/bin/socat`. Run `systemctl daemon-reload`, then
   `systemctl enable --now wtbot-replay-provider.service` and
   `systemctl enable --now wtbot-replay-egress@<route>.service` for each route.
4. Add `replay-relays` to `COMPOSE_PROFILES` in `.env` and set
   `WT_REPLAY_TUNNELS_FILE=/app/data/replay-tunnels.conf`. The visitor reads
   `~/.config/wtbot/replay-relays` by default. Set `WT_REPLAY_FRP_DIR`,
   `WT_REPLAY_FRP_UID` and `WT_REPLAY_FRP_GID` if needed so `frpc` can read the
   mode-0600 files. Run `docker compose up -d replay-relays wtbot` after building
   the current bot image. Docker and the private FRP transport must start at boot.

## Add an IP or a server

Add one entry to `routes` with a unique `name` and `localPort`. `sourceIp` is an
IPv4 address assigned to that provider. `remotePort` must be free on that
provider's loopback. For a new server, add a `providers` entry pointing at its
connection to the same FRP hub and install the two units there.

Rerun the generator and install the generated files for the affected provider.
Enable the new egress unit and restart `wtbot-replay-provider.service`. Restart
the local visitor with `docker compose restart replay-relays`. The bot reads the
route file automatically and can keep processing battles throughout the update.
For a removed route, disable and stop its egress unit on the provider as well.

`docker compose logs replay-relays` shows visitor registration. The bot's
`[ingest:metrics]` messages report tunnel requests in route-file order.
Transport failure and per-IP 429 counters list the direct CDN route first.
Test
TLS without downloading a replay from inside the bot.

```bash
docker compose exec wtbot node -e 'const s = require("node:tls").connect({host:"replay-relays.host",port:Number(process.argv[1]),servername:process.argv[2],timeout:5000},()=>{console.log("TLS verified");s.end()});s.on("timeout",()=>s.destroy(new Error("Timed out")))' 19443 wt-replays-cdnnow.cdn.gaijin.net
```
