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

**Recommended `max_rooms` for an 8 GB Mac mini: 48.** At 48 rooms even a
conservative 25 MB each is ~1.2 GB (all 48 busy: ~2.4 cores), inside the 4g container limit and the
~5-6 GB Docker VM. Measured pids (105 for 48 rooms) are far below
`pids_limit: 2048`, which is deliberately loose; lower it to ~512 if you
prefer a tighter fork-bomb guard. Raise `max_rooms` beyond ~100 only after
re-running the load test on the target host (arm64 numbers were not measured
here).
