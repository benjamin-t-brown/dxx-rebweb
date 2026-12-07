# Docker deployment

The Compose stack runs one headless server per game, a gateway that serves both
WASM clients, and Caddy for HTTPS and WebSockets. The dedicated servers use
private Unix sockets for game traffic and administration. Use Linux Docker
Engine with the Compose v2 plugin and BuildKit.

## Provision game data

From the repository root, create the host directories and give Caddy's
unprivileged account ownership of its certificate store.

```sh
mkdir -p data/d1 data/d2 data/missions
sudo install -d -o 10001 -g 10001 -m 0700 caddy-data
```

Copy legally obtained data into the following directories. Keep the source
files readable by container UID 10001. The builds omit all of these directories
from their Docker context.

| Dedicated server | Retail files | Shareware files for native testing |
| --- | --- | --- |
| D1X under `data/d1` | `descent.hog`, `descent.pig` | Shareware editions of `descent.hog`, `descent.pig` |
| D2X under `data/d2` | `descent2.hog`, `descent2.ham`, the `*.pig` palette files including `groupa.pig`, and `descent2.s11` and `descent2.s22` from the retail install | `d2demo.hog`, `d2demo.ham`, `d2demo.pig` |

The sample configurations use retail data for both servers. To smoke-test a
dedicated server with a shareware pack, set its `data_mode` to `"shareware"`
and set the corresponding gateway server's `shareware` field to `true`.
Browser players need their own retail data and can drag in their files or paste
a CORS-enabled retail ZIP URL into the Game Data dialog. The browser stores the
import in IndexedDB. The production gateway configuration leaves retail ZIP
serving disabled.

## Configure and start

1. Point the public hostname at the Docker host and set `DXX_DOMAIN` in an
   untracked `.env` file, for example `DXX_DOMAIN=play.example.com`.
2. Set `public_ws_base` in `config/gateway.json` to
   `wss://play.example.com` and replace the `allowed_origins` entry with
   `play.example.com`. Set `webrtc_public_ip` to the reachable address that
   forwards UDP 8443 to this host so the browser receives a reachable ICE
   candidate. Preserve port 8443 through NAT. WebSockets provide fallback
   when that UDP path cannot be reached.
3. Allow the public inbound ports below. Caddy obtains and renews the TLS
   certificate and forwards HTTPS and WSS to the gateway.
4. Build, start, and inspect the stack.

```sh
docker compose config
docker compose build
docker compose up -d --wait
docker compose ps
docker compose logs --tail=100
```

| Host port | Purpose |
| --- | --- |
| TCP 443 | HTTPS, WASM assets, and secure WebSockets |
| TCP 80 | HTTP-to-HTTPS redirects and ACME HTTP validation |
| UDP 8443 | WebRTC game traffic through one shared gateway port |

TCP 9443 is optional and binds to host loopback for Web Admin. The gateway's
HTTP port and the dedicated servers' native UDP ports have no host bindings.
The private Docker network assigns Caddy `172.30.73.2`. If that network
overlaps an existing network, change the subnet, dynamic address range, Caddy address, and gateway
`trusted_proxies` entry together.

Named volumes retain separate dedicated state and bans, and gateway audit
logs, under `/var/lib/dxx`. Back up those volumes and `caddy-data` as needed.
Use `docker compose stop` to send SIGTERM and retain persistent state. Use the
same Compose file arguments for start and stop if the admin override is active.

## Enable Web Admin

Build the gateway image first, then generate an Argon2id password hash from
a Bash terminal. The plaintext is read without echo and passed on standard
input.

```bash
read -r -s -p 'Admin password: ' dxx_password
printf '\n'
printf '%s\n' "$dxx_password" |
  docker compose run --rm --no-deps -T gateway -hash-password
unset dxx_password
```

Store the output as `DXX_ADMIN_PASSWORD_HASH='<hash>'` in `.env`, keeping
the single quotes so Compose preserves the dollar signs. Give the file mode
0600. For API automation, optionally define a separate secret in
`DXX_ADMIN_API_TOKEN`. Use `docker compose config --quiet` once secrets are
configured to validate without printing them.

Set `admin.enabled` to `true` in `config/gateway.json`. Keep its separate
listener at `:8081` and leave secure cookies enabled. Recreate the services
with the management override.

```sh
docker compose -f docker-compose.yml -f docker/compose.admin.yml up -d --wait
```

From a remote workstation, open an SSH local forward.

```sh
ssh -N -L 127.0.0.1:9443:127.0.0.1:9443 operator@play.example.com
```

Use a local hostname mapping for `play.example.com` to `127.0.0.1` on the
management workstation while using the tunnel. Open
`https://play.example.com:9443/admin/` so TLS uses the deployment hostname
and certificate. The public HTTPS listener serves the player site.

## Add custom missions

Place each D1 `.msn` or D2 `.mn2` next to its matching `.hog` in the flat
`data/missions` directory. Give each mission a unique basename across both
games. Both dedicated servers mount this directory for mission discovery and
the gateway scans it for browser downloads. To include custom maps in a server's rotation,
set `mission_pool` in its JSON config to an array of mission basenames without
extensions. Restart the dedicated servers and gateway to rescan after adding
maps. Recreate services after editing a bind-mounted config file with an
editor that replaces the file atomically.

For Caddy certificate and DNS setup, see the
[Caddy HTTPS quick-start](https://caddyserver.com/docs/quick-starts/https).
