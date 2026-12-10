# Docker deployment: player-created rooms

`docker compose up -d` runs the two static servers (`d1x`, `d2x`), the gateway
and Caddy. The gateway image also contains `d1x-dedicated` / `d2x-dedicated`
and their libraries (`libphysfs`, `libjsoncpp`) on `distroless/cc`, so
**Create Game** spawns each room as a child process inside the gateway
container. The image is non-root (10001) and builds natively for linux/amd64
and linux/arm64 (no arch-specific bases or flags).

Data and rooms:

- `./data:/data:ro` supplies `/data/d1`, `/data/d2` (retail game data) and
  `/data/missions` to the gateway; the static servers use the same tree.
- `config/gateway.json` -> `rooms` block: `max_rooms` 48, `max_rooms_per_ip` 2,
  `d1_retail`/`d2_retail` true (matches the static servers' `data_mode`).
- Room configs, logs and state go to `work_dir` `/var/lib/dxx/rooms` on the
  `gateway-state` volume. The root filesystem stays read-only.

## Tuning

| Knob | Where | Value |
| --- | --- | --- |
| `rooms.max_rooms` | `config/gateway.json` | 48 (code default 32) |
| `rooms.max_rooms_per_ip` | `config/gateway.json` | 2 |
| `mem_limit` / `cpus` / `pids_limit` | `docker-compose.yml`, `gateway` service | 4g / 4.0 / 2048 |

The create rate limit (6/min per address) is not configurable. Change
`max_rooms` and the limits together; restart the gateway (`docker compose up -d gateway`).

**Docker Desktop on macOS:** the containers share the Docker VM's memory.
Give it about 5-6 GB (Settings -> Resources -> Memory) on an 8 GB Mac mini
so macOS keeps ~2 GB. A `mem_limit` larger than the VM does not help.

### Server browser request budget

A visible multiplayer tab opens one server-list SSE connection and sends one
RTT ping on load, then at most one per minute. Changes are coalesced to about
one update per second. List updates and 25-second heartbeats travel over the
same connection. If streaming fails, the tab reads the list at most twice per
minute. Hiding the tab or starting the engine stops list requests and RTT
probes. An in-game gateway-room player opens one room-specific SSE connection,
with at most four room reads per minute if streaming fails while the tab is
visible. Other players need no live-update requests in game. The gateway caps
both kinds of streams together at 512 connections globally and eight per
source IP, using its trusted proxy settings.

## Load test and measurements

`scratch/room_load_test.py` creates N rooms through `POST /api/rooms` (distinct
client IPs through `X-Forwarded-For`, trusted only in its generated test
config), attaches scripted WebSocket clients to some rooms, samples
memory/CPU and tears down. Modes: `native` (host processes), `docker` (private
hardened container from `dxx-gateway:local`, same limits as compose), `url`.

    python scratch/room_load_test.py --mode docker --steps 8,24,48

Measured on the Windows 11 dev host (Docker Desktop, linux/amd64, D2 shareware
data, rooms idle waiting for players; 8 rooms with a scripted client attached
show the same numbers):

| Rooms | Docker: container RAM | per room | CPU (whole container) | pids | Native: RSS per room |
| --- | --- | --- | --- | --- | --- |
| 0 | 5 MB | - | 0.0% | 9 | - |
| 8 | 80 MB | ~9.3 MB | 1.4% | 25 | 18.8 MB |
| 24 | 222 MB | ~9.0 MB | 2.6% | 58 | 18.8 MB |
| 48 | 433 MB | ~8.9 MB | 4.2-6.0% | 105 | 18.8 MB |

- Per room: ~9 MB (cgroup accounting, shared library pages counted once) to
  ~19 MB (private RSS, Windows); about 2-4 threads/pids; ~0.1% of one core
  idle. Spawning is serial, about 1.9 s per room in Docker Desktop.
- **Active rooms, measured** with `node scratch/verify_room_docker_join.mjs`:
  it runs the image with the compose hardening/limits and the production
  `config/gateway.json` rooms block, creates two D2 retail rooms with
  `POST /api/rooms`, joins each with a real headless Chrome (WASM client,
  `--mute-audio`, pointer lock/fullscreen stubbed), confirms `/api/servers`
  shows `players == 1` and live gameplay, fires weapons for ~12 s and samples.
  Per-room `d2x-dedicated` RSS was 15.4-15.6 MB idle and 15.6 MB with a
  player in the match (no growth); container memory went 24.8 MiB (2 idle
  rooms) to 30.5 MiB (2 active rooms), about +3 MB per active room; container
  CPU went 0.35% to ~4.4% of the 4-core allotment, about +2% of one core per
  room with one player firing. An 8-player match will cost more; budget
  ~25 MB and ~5-10% of a core per busy room as a conservative planning figure
  (an extrapolation, only the 1-player room was measured).
- arm64: `docker buildx build --platform linux/arm64 --target dedicated -f docker/Dockerfile.gateway .`
  builds cleanly under QEMU (~15 min). arm64 runtime numbers were not measured
  (no arm64 host), and matches with more
  than one player per room.

**Recommended `max_rooms` on the shared 6.8 GiB Ubuntu mini is 24.** At the
planning estimate of 25 MB and 5–10% of a core per busy room, 24 rooms use
about 600 MB and 1.2–2.4 cores before gateway overhead. The production gateway
is capped at 1.5 GiB, 3 CPUs and 1024 pids, with both static servers capped
separately. Re-run the load test on the mini before raising the room cap.

## Production: dxx.revirtualis.com on the mini

The mini runs Ubuntu x86_64, Docker Engine and Compose v2. The production
override starts the gateway and both static servers. Host Caddy owns TCP
80/443. The gateway publishes HTTP on loopback TCP 8090 and WebRTC on UDP
8443. The deploy script uses SSH as `bbrown@192.168.0.159` and stores the app
in `~/docker/dxx`. Set `DXX_DEPLOY_HOST` and `DXX_DEPLOY_DIR` to override them.
Relative deployment directories are resolved from the remote user's home.

### One-time setup

1. In Cloudflare's `revirtualis.com` zone, add a **proxied** A record named
   `dxx` pointing to the home public IPv4 address. Use SSL/TLS **Full**.
   On the router, forward UDP 8443 to `192.168.0.159:8443`. Browsers connect
   directly to the home address for WebRTC and use Cloudflare for HTTPS/WSS.
2. On the mini, check that TCP 8090 and UDP 8443 are free with
   `ss -ltn 'sport = :8090'` and `ss -lun 'sport = :8443'`. If you change
   `DXX_HTTP_PORT` in `.env`, use the same port in the host Caddy upstream.
   Check Docker network allocations and host routes before creating the
   production bridge:

   ```bash
   docker network ls
   docker network inspect $(docker network ls -q) --format '{{.Name}} {{range .IPAM.Config}}{{.Subnet}} {{end}}'
   ip route
   ```

   The production bridge reserves `172.31.73.0/24` with gateway
   `172.31.73.1`. If a network or route overlaps, pick a free subnet and
   change both the Compose gateway address and its /32 in
   `config/gateway.prod.json`.
3. On the mini, create the private `.env` for the first install. Enter the
   same public IPv4 address used in DNS. Keep this file and its values out
   of Git. Keep the session secret stable across deploys.

   ```bash
   mkdir -p ~/docker/dxx
   cd ~/docker/dxx
   read -r -p 'Home public IPv4 address: ' public_ip
   (umask 077; set -o noclobber
     printf 'DXX_WEBRTC_PUBLIC_IP=%s\nDXX_SESSION_SECRET=%s\n' \
       "$public_ip" "$(openssl rand -hex 32)" > .env)
   ```

4. From the Windows dev PC, run the deploy commands in Git Bash/MSYS2 or
   from PowerShell via `bash scripts/deploy_mini.sh ...`. Bash must inherit
   a PATH containing `docker.exe` and Python 3. The script can extract
   `descent.hog` and `descent.pig` from the D1 zip or take an extracted D1
   folder. It copies the required D2 assets from the retail install and
   keeps the mission tree intact. Stage the mission catalog with
   `python scratch/sync_custom_missions.py` if it is missing.

   ```powershell
   bash scripts/deploy_mini.sh data d1x-rebirth-win.zip 'C:/Games/d2x-rebirth' data/missions
   bash scripts/deploy_mini.sh sync
   ```

5. On the mini, append the site block once. Use the existing global
   `servers` configuration with Cloudflare proxy ranges and
   `client_ip_headers CF-Connecting-IP`. The site sets upstream
   `X-Forwarded-For` to Caddy's resolved `{client_ip}`. The gateway
   accepts this header from the Docker bridge gateway only. Caddy handles
   WebSocket upgrades and flushes SSE as events arrive. [Caddy reverse proxy documentation](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

   ```bash
   sudo install -d -o caddy -g caddy /var/log/caddy
   sudoedit /etc/caddy/Caddyfile
   # Paste ~/docker/dxx/docker/caddy/dxx.revirtualis.com.Caddyfile at the end.
   sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
   sudo systemctl reload caddy
   ```

### Deploy and roll back

From the dev PC, run these commands in order and record the SHA printed
by `build`. Use a different Git revision for each release so its SHA tag
can be used for rollback. Builds include the current working tree.

```bash
bash scripts/deploy_mini.sh build
bash scripts/deploy_mini.sh ship
bash scripts/deploy_mini.sh sync
bash scripts/deploy_mini.sh up
bash scripts/deploy_mini.sh status
bash scripts/deploy_mini.sh logs
```

`ship` streams the Linux amd64 images with their SHA and `:local` tags
to Docker on the mini. `sync` transfers the Compose and config files.
The mini's `.env`, retail data and mission tree are outside the sync.
The Caddy site file is staged by `sync`. Apply site edits in the host
Caddyfile and validate and reload it on the mini.
If a release changes only a mounted JSON file, apply it on the mini with
`docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --force-recreate <service>`.

To restore a previously shipped pair of images, run
`bash scripts/deploy_mini.sh rollback <previous-sha>`. If the release also
changed Compose or application config, sync the matching configuration
before rolling back. Keep the SHA tags available on the mini. Recreating
the gateway ends running player-created matches.

### Back up gateway state

The default deployment uses the `dxx_gateway-state` volume for
`bans.json`, room files and any later admin audit logs or replays.
Schedule downtime so the gateway is stopped while copying state.
Use the volume name shown by `docker volume ls` if the Compose project
name differs.

```bash
# On the mini
cd ~/docker/dxx
compose=(docker compose -f docker-compose.yml -f docker-compose.prod.yml)
"${compose[@]}" stop gateway
umask 077
docker run --rm -v dxx_gateway-state:/state:ro alpine tar -C /state -czf - . > gateway-state.tgz
"${compose[@]}" up -d --no-build gateway

# From the dev PC
scp bbrown@192.168.0.159:~/docker/dxx/gateway-state.tgz .
tar -tzf gateway-state.tgz
```

To restore, copy the archive back with `scp`. Make a separate backup of
the current state, stop the gateway, and use the following command on the
mini to replace the volume contents with the verified archive. Start
the gateway again after extraction succeeds. Room files do not resume
matches that ended when the gateway stopped.

```bash
docker run --rm -i -v dxx_gateway-state:/state alpine sh -ec \
  'find /state -mindepth 1 -maxdepth 1 -exec rm -rf {} +; tar -C /state -xzpf -' \
  < gateway-state.tgz
```

### Enable optional features

Keep feature config changes in the files used for `sync`. Put credentials
in the mini's private `.env`. After changing a mounted JSON file, force
recreate the affected service so it reads the updated file.

- **Web Admin**. Set `admin.enabled` to true. Generate a password hash by
  piping a password through stdin to
  `docker run --rm -i dxx-gateway:local -hash-password` and set
  `DXX_ADMIN_PASSWORD_HASH` to the single-quoted hash in `.env`.
  `DXX_ADMIN_API_TOKEN` is available for API-only access. To reach the
  UI through an SSH tunnel, change the container admin listener to
  `:8081` and add `127.0.0.1:8081:8081/tcp` to the production gateway's
  ports list. Apply the config, then use
  `ssh -N -L 8081:127.0.0.1:8081 bbrown@192.168.0.159` and open
  `http://localhost:8081/admin/`. Leave the host's public Caddy upstream
  on the game listener at 8090.
- **Replays**. Add
  `"replays": {"dir": "/var/lib/dxx/replays", "max_file_bytes": 134217728, "retention_count": 64, "retention_mb": 512}`
  to the gateway config to record rooms and enable the replay browser.
- **Discord**. Register
  `https://dxx.revirtualis.com/auth/discord/callback` on the Discord
  OAuth application. Add a `discord` object with `enabled` and
  `secure_cookies` set to true, `redirect_url` set to that callback, and
  `client_id_env` / `client_secret_env` set to
  `DXX_DISCORD_CLIENT_ID` / `DXX_DISCORD_CLIENT_SECRET`. Set both
  variables in `.env`. Set `require_login` on servers that should
  require Discord sign-in.

To apply feature config on the mini after syncing, run
`docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --force-recreate gateway`.

### When the home IPv4 address changes

Update the proxied Cloudflare A record and `DXX_WEBRTC_PUBLIC_IP` in the
mini's `.env`, then run `bash scripts/deploy_mini.sh up` to recreate the
gateway with the new environment. Repeat the connectivity checks from
outside the home network.

### Post-deploy smoke checklist

- Load `https://dxx.revirtualis.com` through Cloudflare and check the
  certificate. Check `/api/web-config` for enabled rooms and
  `/api/servers` for both static servers.
- Load each game's retail data into the browser and verify **Create Game**
  and join from a second client. Leave the lobby idle for over two
  minutes and confirm its original WebSocket stays connected.
- In Chrome's `chrome://webrtc-internals`, check for a selected UDP pair
  to the home public IP on port 8443. Repeat with UDP 8443 blocked on the
  test client and verify gameplay over the fallback WSS connection.
- Check `request.client_ip` in the Caddy site access log against the
  test client's public IP. To confirm the gateway applies the limit per
  client, keep two test rooms open from one public IP. A third creation
  from that IP should hit the per-IP room limit, while a client on a
  different public IP should still be able to create a room.
