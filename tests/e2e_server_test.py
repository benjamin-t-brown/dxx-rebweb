"""Run the protocol-17 integration suite against fresh, loopback-only fixtures.

Build both dedicated binaries with SCons dedicated=1 before running this file.
DXX_DEDICATED_DIR overrides build-dedicated. DXX_D2_RETAIL_DIR optionally adds
retail D2 mission rotation coverage. Python uses only its standard library.
"""

import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from hashlib import sha1, sha256
from http.cookiejar import CookieJar
import http.client
import json
import os
from pathlib import Path
import secrets
import sys
import select
import socket
import struct
import subprocess
import tempfile
from threading import Event
import time
import urllib.error
import urllib.request


ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "shareware-data"
LOOPBACK = "127.0.0.1"
WINDOWS = os.name == "nt"
EXE = ".exe" if WINDOWS else ""
PASSWORD = "loopback-fixture-password"
GAMES = {"d1x": "descent", "d2x": "d2demo"}
VERSION = (0, 61, 0, 17)


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def wait_for(label, probe, timeout=10):
    deadline = time.monotonic() + timeout
    last_error = None
    while time.monotonic() < deadline:
        try:
            result = probe()
            if result:
                return result
        except (OSError, urllib.error.URLError) as error:
            last_error = error
        time.sleep(0.08)
    raise AssertionError(f"Timed out waiting for {label}. Last connection error: {last_error}")


class HTTP:
    def __init__(self, port):
        self.origin = f"http://{LOOPBACK}:{port}"
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(CookieJar())
        )
        self.csrf = None

    def request(self, path, body=None, expected=200, authenticated=True):
        headers = {"Origin": self.origin}
        if authenticated and self.csrf:
            headers["X-CSRF-Token"] = self.csrf
        payload = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            payload = json.dumps(body).encode()
        request = urllib.request.Request(self.origin + path, data=payload, headers=headers)
        try:
            response = self.opener.open(request, timeout=3)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            data = response.read()
            require(response.code == expected,
                    f"{path} returned {response.code}, expected {expected}: {data[:400]!r}")
            return data

    def read(self, path, **kwargs):
        return json.loads(self.request(path, **kwargs))

    def login(self):
        self.request("/admin/api/servers", expected=401)
        self.request("/admin/api/login", {"password": "incorrect"}, expected=401)
        result = json.loads(self.request("/admin/api/login", {"password": PASSWORD}))
        self.csrf = result["csrf"]
        require(bool(self.csrf), "Admin login failed to issue a CSRF token")
        self.request("/admin/api/servers/d1x/end_level", {}, expected=403, authenticated=False)


class WebSocket:
    """Minimal masked binary-frame client for the local protocol fixture."""

    def __init__(self, port, game):
        self.connection = http.client.HTTPConnection(LOOPBACK, port, timeout=3)
        self.path = f"/ws/game/{game}"
        self.response = None

    def __enter__(self):
        connection = self.connection
        try:
            connection.connect()
            self.sock = connection.sock
            key = base64.b64encode(secrets.token_bytes(16)).decode()
            connection.request("GET", self.path, headers={
                "Connection": "Upgrade",
                "Upgrade": "websocket",
                "Sec-WebSocket-Version": "13",
                "Sec-WebSocket-Key": key,
                "Origin": f"http://{connection.host}:{connection.port}",
            })
            # Keep the response's buffered reader for any immediately queued frames.
            self.response = http.client.HTTPResponse(self.sock)
            self.response.begin()
            require(self.response.status == 101, f"WebSocket upgrade returned {self.response.status}")
            guid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
            accept = base64.b64encode(sha1((key + guid).encode()).digest()).decode()
            require(self.response.getheader("Sec-WebSocket-Accept") == accept, "Invalid WebSocket accept")
            self.stream = self.response.fp
            return self
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def __exit__(self, *_):
        if self.response:
            self.response.close()
        self.connection.close()

    def send(self, payload, opcode=2):
        require(len(payload) < 126, "Fixture frame exceeds short-frame size")
        mask = secrets.token_bytes(4)
        masked = bytes(byte ^ mask[i % 4] for i, byte in enumerate(payload))
        self.sock.sendall(bytes((0x80 | opcode, 0x80 | len(payload))) + mask + masked)

    def receive(self):
        while True:
            first, second = self.stream.read(2)
            size = second & 127
            if size >= 126:
                size = int.from_bytes(self.stream.read(2 if size == 126 else 8), "big")
            require(first & 0x80 and not second & 0x80 and size <= 1024,
                    "Unexpected game WebSocket frame")
            payload = self.stream.read(size)
            require(len(payload) == size, "Incomplete WebSocket frame")
            opcode = first & 15
            if opcode == 9:
                self.send(payload, opcode=10)
            else:
                require(opcode == 2, f"Unexpected WebSocket opcode {opcode}: {payload!r}")
                return payload


def game_info_query(game, lite=False):
    return bytes((4 if lite else 2,)) + game[:2].upper().encode() + b"XR" + struct.pack("<4H", *VERSION)


class UDPPlayer:
    def __init__(self, sock, callsign):
        self.sock = sock
        self.callsign = callsign
        self.slot = None
        self.last_keepalive = 0.0

    def request_join(self, level):
        self.sock.send(bytes((8,)) + self.callsign.encode().ljust(21, b"\0") + bytes((level, 0)))

    def reply_to_ping(self, packet):
        if packet and packet[0] == 12 and self.slot is not None:
            self.sock.send(bytes((13, self.slot)) + packet[1:9])

    def ack_mdata(self, packet):
        # The host retransmits reliable multiplayer buffers and disconnects a
        # peer that never acknowledges them, so answer like a real client.
        if packet and packet[0] == 18 and self.slot is not None and len(packet) >= 6:
            self.sock.send(bytes((19, self.slot, packet[1])) + packet[2:6])

    def keepalive(self):
        # The dedicated server resets every idle timer when an intermission
        # opens, so a synthetic pong keeps the fixture connected through a
        # ballot window that is close to the five second packet timeout.
        if self.slot is not None and time.monotonic() - self.last_keepalive >= 1.0:
            self.last_keepalive = time.monotonic()
            self.sock.send(bytes((13, self.slot)) + bytes(8))

    def service(self):
        # Reply to queued pings while the control-plane test is polling match state.
        for _ in range(64):
            if not select.select([self.sock], [], [], 0)[0]:
                break
            packet = self.sock.recv(1024)
            self.reply_to_ping(packet)
            self.ack_mdata(packet)
        self.keepalive()

    def receive(self, opcodes, timeout=5, ack=True):
        deadline = time.monotonic() + timeout
        while (remaining := deadline - time.monotonic()) > 0:
            self.sock.settimeout(remaining)
            try:
                packet = self.sock.recv(1024)
            except TimeoutError:
                break
            self.reply_to_ping(packet)
            if ack:
                self.ack_mdata(packet)
            if packet and packet[0] in opcodes:
                return packet
        raise TimeoutError(f"{self.callsign} timed out waiting for UDP opcode(s) {opcodes}")

    def join(self, level):
        # Fresh loopback sockets share the server's per-IP join budget.
        def synced():
            self.request_join(level)
            return self.receive({6, 10}, timeout=1.1)

        packet = wait_for(f"{self.callsign} sync", synced)
        require(packet[0] == 10, f"{self.callsign} join was refused: {packet!r}")
        self.slot = packet[7]
        require(0 < self.slot <= 8, f"Invalid player slot {self.slot}")
        # Confirm sync with a valid identity quaternion in segment zero.
        self.sock.send(struct.pack("<BBB4h3ih6iHI", 16, self.slot, 1, 32767, 0, 0, 0,
                                   0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1))
        return packet

    def chat(self, message):
        command = bytes((6, self.slot)) + message.encode().ljust(35, b"\0")
        self.sock.send(bytes((17, self.slot)) + command)


def verify_catalog(http, sources, outside):
    catalog = {item["slug"]: item for item in http.read("/api/missions")["missions"]}
    require(catalog.keys() == sources.keys(), f"Mission catalog differs from fixture: {catalog.keys()}")
    for slug, expected_dir in sources.items():
        entry = catalog[slug]
        manifest = http.read(entry["manifest_url"])
        require(manifest["slug"] == slug and manifest["game"] == entry["game"],
                f"Incorrect manifest metadata for {slug}")
        require(len(manifest["files"]) == 2, f"Incomplete file pair for {slug}")
        for file in manifest["files"]:
            blob = http.request(file["url"])
            disk = (expected_dir / file["name"]).read_bytes()
            digest = sha256(disk).hexdigest()
            require(len(blob) == file["size"] and sha256(blob).hexdigest() == file["sha256"] == digest,
                    f"Size or digest mismatch for {file['name']}")
            if file["name"].endswith(".hog"):
                require(manifest["sha256"] == entry["sha256"] == digest,
                        f"Incorrect mission hash for {slug}")

    slug = next(iter(sources))
    # The sentinel lives beside, not inside, the catalog.  A handler that
    # resolves paths without restricting them to the catalog would return its
    # contents, so a bare 404 for a missing target is not sufficient.
    sentinel = "outside-sentinel-" + secrets.token_hex(8)
    outside.write_text(sentinel, encoding="utf-8")
    for probe in (
        f"/api/missions/{slug}/files/..%2f..%2f{outside.name}",
        f"/api/missions/{slug}/files/%2e%2e%2f%2e%2e%2f{outside.name}",
        f"/api/missions/{slug}/files/../{outside.name}",
    ):
        body = http.request(probe, expected=404)
        require(sentinel.encode() not in body, f"Path traversal leaked the outside sentinel: {probe}")
    http.request(f"/api/missions/..%2f/files/{slug}.hog", expected=404)
    print("Both catalogs and staged mission SHA-256 downloads passed", flush=True)


def state(http, game):
    result = http.read(f"/admin/api/servers/{game}/state")
    require(result["online"] and not result["errors"], f"{game} RPC failures: {result['errors']}")
    return result


def action(http, game, name, **body):
    return http.request(f"/admin/api/servers/{game}/{name}", body)


def match_at(snapshot, slug, level):
    match = snapshot["status"]
    return (match["mission"], match["level"]) == (slug, level) and match["state"] in {
        "playing", "waiting_for_players",
    }


def verify_admin_and_vote(http, game, udp_port, maps):
    def connect(stack, name):
        sock = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_DGRAM))
        sock.connect((LOOPBACK, udp_port))
        return UDPPlayer(sock, name)

    before = state(http, game)["status"]
    other_map = next(((m["slug"], m["levels"][0]) for m in maps if m["slug"] != before["mission"]), None)
    if other_map is None:
        levels = next(m["levels"] for m in maps if m["slug"] == before["mission"])
        other_map = (before["mission"], next(level for level in levels if level != before["level"]))
    slug, level = other_map
    action(http, game, "switch_map", slug=slug, level=level)
    wait_for(f"{game} admin switch to {slug}/{level}", lambda: match_at(state(http, game), slug, level))

    with ExitStack() as stack:
        first = connect(stack, "kicktest")
        first.join(level)
        wait_for(f"{game} accepted player", lambda: state(http, game)["status"]["players"] == 1)
        action(http, game, "kick", slot_or_name=first.callsign, reason="fixture kick")
        require(first.receive({6}) == b"\x06\x07", "Kick did not send the kicked reason")
        wait_for(f"{game} empty after kick", lambda: state(http, game)["status"]["players"] == 0)

        second = connect(stack, "bantest")
        second.join(level)
        action(http, game, "ban", slot_or_ip=str(second.slot), duration_sec=60, reason="fixture ban")
        require(second.receive({6}) == b"\x06\x07", "Ban did not evict the player")
        retry = connect(stack, "retrytest")
        retry.request_join(level)
        require(retry.receive({6, 10}) == b"\x06\x07", "Banned loopback IP was able to reconnect")
        require(state(http, game)["status"]["players"] == 0, "Banned player remains in the game")
        action(http, game, "unban", ip=LOOPBACK)

        voter = connect(stack, "voter")
        voter.join(level)
        observer = connect(stack, "observer")
        observer.join(level)
        wait_for(f"{game} two active voters", lambda: state(http, game)["status"]["players"] == 2)
        voter.chat("/rtv")

        def voting_state():
            voter.service()
            observer.service()
            return state(http, game)

        def ballot():
            snapshot = voting_state()
            if snapshot["status"]["state"] == "intermission" and snapshot["vote"]["phase"] == "voting":
                return snapshot["vote"]["ballot"]

        options = wait_for(f"{game} RTV intermission and ballot", ballot)
        choice = options[-1]
        voter.chat(f"/vote {choice['option']}")

        def voted():
            snapshot = voting_state()
            return any(option["option"] == choice["option"] and option["votes"] == 1
                       for option in snapshot["vote"]["ballot"])

        wait_for(f"{game} chat vote tallied", voted)
        wait_for(f"{game} finished intermission on the voted map",
                 lambda: match_at(voting_state(), choice["slug"], choice["level"]), timeout=15)
    print(f"{game} admin switch, kick, ban/reconnect and RTV/vote passed", flush=True)


def verify_bursts(http, port, udp_ports):
    # Fixed fixture sizes and private loopback endpoints keep the load bounded.
    for game in GAMES:
        stop = Event()
        started = Event()
        level = state(http, game)["status"]["level"]

        with ExitStack() as stack:
            sock = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_DGRAM))
            sock.connect((LOOPBACK, udp_ports[game]))
            player = UDPPlayer(sock, "bursttest")
            player.join(level)
            wait_for(f"{game} burst player joined",
                     lambda: state(http, game)["status"]["players"] == 1)

            def burst():
                packet = game_info_query(game)
                with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
                    while not stop.is_set():
                        try:
                            with WebSocket(port, game) as ws:
                                while not stop.is_set():
                                    for _ in range(24):
                                        udp.sendto(packet, (LOOPBACK, udp_ports[game]))
                                        ws.send(b"\xff")
                                    started.set()
                                    stop.wait(0.02)
                        except (OSError, AssertionError, http.client.HTTPException):
                            if stop.is_set():
                                break
                            time.sleep(0.05)

            with ThreadPoolExecutor(max_workers=1) as executor:
                traffic = executor.submit(burst)
                require(started.wait(timeout=5), f"{game} burst did not start")
                try:
                    # The gateway must keep serving the browser while the
                    # loopback flood is demonstrably still in flight.
                    require(not traffic.done(), f"{game} burst ended before checks began")
                    live = {entry["id"] for entry in http.read("/api/servers")["servers"] if entry["online"]}
                    require(live == GAMES.keys(), "Server list unavailable during burst")
                    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
                        udp.connect((LOOPBACK, udp_ports[game]))
                        udp.send(game_info_query(game, lite=True))
                        UDPPlayer(udp, "query").receive({5}, timeout=2)
                    require(not traffic.done(), f"{game} burst ended during UDP query")
                    # A legitimate browser query must complete while the burst
                    # is active, not merely after it stops.
                    with WebSocket(port, game) as ws:
                        for _ in range(3):
                            ws.send(game_info_query(game, lite=True))
                            require(ws.receive()[0] == 5,
                                    f"{game} legitimate WebSocket query failed during burst")
                            require(not traffic.done(), f"{game} burst ended during WebSocket query")
                    # An established gameplay client must keep receiving
                    # server pings under the same load.
                    ping = player.receive({12}, timeout=3)
                    player.reply_to_ping(ping)
                    require(not traffic.done(), f"{game} burst ended before gameplay check")
                finally:
                    stop.set()
                traffic.result(timeout=10)

            action(http, game, "kick", slot_or_name=player.callsign, reason="burst fixture cleanup")
            wait_for(f"{game} empty after burst cleanup",
                     lambda: state(http, game)["status"]["players"] == 0)
    print("UDP/WebSocket burst resilience and live gameplay passed", flush=True)


def free_udp_port():
    """Pick a UDP port free on loopback; engines bind it via udp_bind_address."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.bind((LOOPBACK, 0))
        return sock.getsockname()[1]


UPID_ENDLEVEL_HOST = 14
UPID_MATCH_OVER = 35
MATCH_OVER_HOLD = 5.0


def collect(players, opcode, timeout, want=None):
    """Service every pilot until each has seen `opcode`; returns {callsign: [(time, packet), ...]}."""
    seen = {p.callsign: [] for p in players}
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline and not all(seen[p.callsign] for p in players if want is None or p.callsign in want):
        for p in players:
            p.sock.settimeout(0.02)
            try:
                packet = p.sock.recv(1024)
            except (TimeoutError, BlockingIOError):
                continue
            p.reply_to_ping(packet)
            p.ack_mdata(packet)
            if packet and packet[0] == opcode:
                seen[p.callsign].append((time.monotonic(), packet))
            p.keepalive()
    return seen


def pdata(player, x, segment=0, seq=2):
    return struct.pack("<BBB4h3ih6iHI", 16, player.slot, 1, 32767, 0, 0, 0, x, 0, 0, segment, 0, 0, 0, 0, 0, 0, seq, seq)


def verify_match_over(start, pilots, level_of, call, finish, result_of, processes):
    """A match that ends on its own is frozen, announced, and finished after the hold."""
    # --- Playtime ends the match: freeze, announce, ignore gameplay, finish after 5 s with the frozen result.
    directory, udp_port, rpc, process, _ = start("match-over", extra={"playtime_seconds": 2})
    processes.append(process)
    with ExitStack() as stack:
        players = pilots(udp_port, level_of(rpc), ["alpha", "bravo"], stack)
        announced = collect(players, UPID_MATCH_OVER, 15)
        require(all(announced[p.callsign] for p in players), f"not every pilot was told the match is over: {announced}")
        first = min(t for hits in announced.values() for t, _ in hits)
        for p in players:
            packet = announced[p.callsign][0][1]
            # Nobody can score in this fixture: reason playtime (1), no winner (0), no kills, no names.
            require(packet == bytes((UPID_MATCH_OVER, 1, 0, 0, 0, 0)), f"unexpected match_over {packet!r}")
        require(call(rpc, "status")["result"]["state"] == "playing", "the room must stay 'playing' during the hold")
        before = {row["slot"]: row["pos"] for row in call(rpc, "players")["result"]}
        # Movement, chat and a kill claim during the hold change nothing.
        for p in players:
            p.sock.send(pdata(p, 5 * 65536, seq=10))
            p.chat("hello during the hold")
        later = collect(players, UPID_MATCH_OVER, 1.2)
        require(all(len(later[p.callsign]) >= 1 for p in players), "match_over was not repeated during the hold")
        after = {row["slot"]: row["pos"] for row in call(rpc, "players")["result"]}
        require(before == after, f"ship positions moved during the hold: {before} -> {after}")
        require(process.poll() is None, "the engine finished before the hold ended")
        # The endlevel (finish) arrives 5 to 7 s after the announcement.
        ended = collect(players, UPID_ENDLEVEL_HOST, 8)
        require(all(ended[p.callsign] for p in players), f"no endlevel after the hold: {ended}")
        gap = min(t for hits in ended.values() for t, _ in hits) - first
        require(MATCH_OVER_HOLD <= gap < 7.0, f"{gap:.2f}s from match_over to endlevel, expected 5 to 7")
        code = finish(process, players)
    require(code == 0, f"match-over engine exited with {code}")
    result = result_of(directory)
    require(result["reason"] == "playtime" and sorted(r["name"] for r in result["players"]) == ["alpha", "bravo"],
            f"unexpected frozen result {result}")
    print(f"match over: frozen and announced, gameplay ignored, finished {gap:.2f}s later with the frozen scoreboard", flush=True)

    # --- An admin closing the room ends the hold at once, still with the frozen result.
    directory, udp_port, rpc, process, _ = start("match-over-admin", extra={"playtime_seconds": 2, "match_over_hold_ms": 30000})
    processes.append(process)
    with ExitStack() as stack:
        players = pilots(udp_port, level_of(rpc), ["alpha", "bravo"], stack)
        announced = collect(players, UPID_MATCH_OVER, 15)
        require(all(announced[p.callsign] for p in players), "no match_over before the admin close")
        closed = time.monotonic()
        require("error" not in call(rpc, "end_level"), "end_level was rejected during the hold")
        code = finish(process, players, timeout=10)
        require(time.monotonic() - closed < 6, "an admin close did not end the hold at once")
    require(code == 0, f"admin-closed match-over engine exited with {code}")
    result = result_of(directory)
    require(result["reason"] == "admin" and len(result["players"]) == 2, f"unexpected admin-closed result {result}")

    # --- Every pilot leaving ends the hold at once.
    directory, udp_port, rpc, process, _ = start("match-over-left", extra={"playtime_seconds": 2, "match_over_hold_ms": 30000})
    processes.append(process)
    with ExitStack() as stack:
        players = pilots(udp_port, level_of(rpc), ["alpha"], stack)
        announced = collect(players, UPID_MATCH_OVER, 15)
        require(announced["alpha"], "no match_over before the pilot left")
        left = time.monotonic()
        # Go silent: the host drops a pilot after its packet timeout.
        code = finish(process, [], timeout=20)
        require(time.monotonic() - left < 15, "the last pilot leaving did not end the hold")
    require(code == 0, f"abandoned match-over engine exited with {code}")
    require(result_of(directory)["reason"] == "players left", "an abandoned frozen match must report 'players left'")
    print("match over: admin close and the last pilot leaving both end the hold immediately", flush=True)


def verify_team_match(start, level_of, call, finish, result_of, processes):
    directory, udp_port, rpc, process, _ = start("team-match", extra={
        "mode": "team_anarchy", "playtime_seconds": 6, "match_over_hold_ms": 500,
    })
    processes.append(process)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.connect((LOOPBACK, udp_port))
        pilot = UDPPlayer(sock, "alpha")
        sync = pilot.join(level_of(rpc))
        names = b"Blue Team".ljust(21, b"\0") + b"Red Team".ljust(21, b"\0")
        require(names in sync, "Team names missing from sync")
        # Header (9), nine roster slots (23 each), then level/mode/status fields (14).
        team_vector_offset = 9 + 9 * 23 + 14
        team_bit = 1 << (pilot.slot - 1)
        current_vector = sync[team_vector_offset]
        red = not (current_vector & team_bit)
        new_vector = current_vector ^ team_bit
        reply = call(rpc, "move_team", {"slot_or_name": pilot.slot, "team": "red" if red else "blue"})
        require("error" not in reply, f"move_team was rejected: {reply}")
        saw_info = saw_retry = False
        first_update = None
        deadline = time.monotonic() + 1.5
        while not (saw_info and saw_retry):
            packet = pilot.receive({3, 18}, timeout=max(0, deadline - time.monotonic()), ack=False)
            if packet[0] == 3:
                saw_info |= packet[team_vector_offset] == new_vector and names in packet
            elif len(packet) >= 9 and packet[1] == 0 and packet[-3:-1] == bytes((39, new_vector)):
                # Simulate packet loss by withholding the first update's ACK.
                if first_update is None:
                    first_update = packet
                elif packet == first_update:
                    saw_retry = True
                    pilot.ack_mdata(packet)
            else:
                pilot.ack_mdata(packet)
        match_over = pilot.receive({UPID_MATCH_OVER}, timeout=10)
        require(match_over == bytes((UPID_MATCH_OVER, 1, 2, 0, 0, 2, 9)) + b"Blue Team\x08Red Team",
                f"Expected a scoreless tie with both team names, got {match_over!r}")
        require(finish(process, [pilot]) == 0, "Team match did not exit cleanly")
    result = result_of(directory)
    require(result["team_scores"] == {"blue": 0, "red": 0}, f"Unexpected team scores: {result}")
    print("team match: sync labels, team update and final result passed", flush=True)


def verify_single_session(game, work, binary, data, data_mode, pool, catalog, env, flags):
    """A single_session engine serves one match, writes final.json and exits."""
    def start(name, poison=False, hold=None, extra=None):
        directory = work / f"ss-{game}-{name}"
        directory.mkdir()
        if poison:
            # A directory where the result belongs makes the publish step fail.
            (directory / "final.json").mkdir()
        udp_port = free_udp_port()
        settings = {
            "game_name": f"{game} {name}", "data_mode": data_mode, "mission_pool": pool,
            "udp_port": udp_port, "udp_bind_address": LOOPBACK, "max_players": 2,
            "state_dir": str(directory),
            "playtime_seconds": 0, "kill_goal": 0, "single_session": True,
        } | (extra or {})
        rpc = None
        if WINDOWS:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as reservation:
                reservation.bind((LOOPBACK, 0))
                rpc = (socket.AF_INET, (LOOPBACK, reservation.getsockname()[1]))
            settings["admin_rpc_port"] = rpc[1][1]
        else:
            rpc = (socket.AF_UNIX, str(directory / "rpc.sock"))
            settings["admin_rpc_socket"] = rpc[1]
        ipc = None
        if hold is not None:
            settings.update(join_roster=["a1", "b2"], start_hold_seconds=hold, startup_grace_sec=1)
            if WINDOWS:
                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as reservation:
                    reservation.bind((LOOPBACK, 0))
                    ipc = (socket.AF_INET, (LOOPBACK, reservation.getsockname()[1]))
                settings["gateway_ipc_port"] = ipc[1][1]
            else:
                ipc = (socket.AF_UNIX, str(directory / "game.sock"))
                settings["gateway_ipc_socket"] = ipc[1]
        path = directory / "server.json"
        path.write_text(json.dumps(settings), encoding="utf-8")
        log = (directory / "engine.log").open("wb")
        process = subprocess.Popen(
            [str(binary), "-hogdir", str(data), "-add-missions-dir", str(catalog), "-server-config", str(path)],
            cwd=directory, env=env | {f"{game.upper()}_REBIRTH_HOME": str(directory)}, creationflags=flags,
            stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        return directory, udp_port, rpc, process, ipc

    def call(rpc, method, params=None):
        with socket.socket(rpc[0], socket.SOCK_STREAM) as sock:
            sock.settimeout(5)
            sock.connect(rpc[1])
            request = {"jsonrpc": "2.0", "id": 1, "method": method}
            if params is not None:
                request["params"] = params
            sock.sendall(json.dumps(request).encode() + b"\n")
            reply = b""
            while not reply.endswith(b"\n"):
                chunk = sock.recv(65536)
                require(chunk, f"RPC {method} closed without a reply")
                reply += chunk
        return json.loads(reply)

    def pilots(udp_port, level, names, stack):
        result = []
        for name in names:
            sock = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_DGRAM))
            sock.connect((LOOPBACK, udp_port))
            player = UDPPlayer(sock, name)
            player.join(level)
            result.append(player)
        return result

    def level_of(rpc):
        return wait_for(f"{game} RPC status", lambda: call(rpc, "status").get("result", {}).get("level"))

    def finish(process, keep_alive, timeout=30):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if process.poll() is not None:
                return process.returncode
            for player in keep_alive:
                player.service()
            time.sleep(0.05)
        raise AssertionError(f"{game} single_session engine did not exit")

    def result_of(directory):
        return json.loads((directory / "final.json").read_text(encoding="utf-8"))

    def verify_hold(rpc, ipc, all_arrive):
        level = level_of(rpc)
        with socket.socket(ipc[0], socket.SOCK_STREAM) as relay:
            relay.settimeout(3)
            relay.connect(ipc[1])

            def send(kind, session, payload=b""):
                ip = socket.inet_aton(LOOPBACK).ljust(16, b"\0")
                identity = {1: 0xa1, 2: 0xb2}[session]
                relay.sendall(struct.pack("<HBBI16sHQQ", 40 + len(payload), kind, 1,
                                          session, ip, 9000 + session, identity, 0) + payload)

            def request(session):
                callsign = (b"first" if session == 1 else b"second").ljust(21, b"\0")
                send(1, session, b"\x08" + callsign + bytes((level, 0)))

            def packet(stream):
                length = int.from_bytes(stream.read(2), "little")
                require(40 <= length <= 1540, f"Invalid IPC frame length {length}")
                frame = stream.read(length)
                require(len(frame) == length, "Incomplete IPC frame")
                return int.from_bytes(frame[2:6], "little"), frame[40:]

            def status():
                return call(rpc, "status")["result"]

            def expect_waiting(stream):
                while True:
                    session, payload = packet(stream)
                    require(payload[0] not in (10, 11), "First pilot entered before the hold")
                    if session == 1 and payload == b"\x22":
                        return

            with relay.makefile("rb") as stream:
                send(2, 1)
                first_requested = time.monotonic()
                request(1)
                expect_waiting(stream)
                # Exceed startup grace while keeping the held transport active.
                for _ in range(2):
                    time.sleep(0.6)
                    request(1)
                    expect_waiting(stream)
                    state = status()
                    require((state["state"], state["players"], state["occupancy_players"],
                             state["held_players"], state["expected_players"]) == ("starting", 0, 1, 1, 2),
                            f"{game}: invalid held occupancy {state}")
                    require(not state["replay_recording"], f"{game}: replay began during the hold")
                if all_arrive:
                    send(2, 2)
                    request(2)
                expected = {1, 2} if all_arrive else {1}
                syncs = {}
                next_retry = time.monotonic() + 1
                if not all_arrive:
                    time.sleep(1)
                while syncs.keys() != expected:
                    if time.monotonic() >= next_retry:
                        request(1)
                        next_retry += 1
                    session, payload = packet(stream)
                    if payload[0] == 10:
                        syncs[session] = payload
                    elif payload[0] == 34 and not all_arrive:
                        # Allow the next retry to send another waiting response,
                        # without requiring the peer to receive gameplay pings.
                        time.sleep(max(0, next_retry - time.monotonic()))
                elapsed = time.monotonic() - first_requested
                if all_arrive:
                    require(elapsed < 7, f"{game}: complete roster did not release early")
                    require(syncs[1][8:] == syncs[2][8:] and syncs[1][7] != syncs[2][7],
                            f"{game}: the two final syncs describe different match snapshots")
                else:
                    require(6.8 <= elapsed < 10, f"{game}: timeout released after {elapsed:.2f}s")
                live = status()
                require(live["state"] == "playing" and live["players"] == len(expected)
                        and live["held_players"] == 0 and live["replay_recording"],
                        f"{game}: invalid release {live}")
                require("error" not in call(rpc, "end_level"), f"{game}: end held fixture failed")

    processes = []
    try:
        for name, hold in (("hold-roster", 10), ("hold-timeout", 7)):
            _, _, rpc, process, ipc = start(name, hold=hold)
            processes.append(process)
            verify_hold(rpc, ipc, all_arrive=name == "hold-roster")
            require(finish(process, []) == 0, f"{game}: held fixture did not end cleanly")

        # One pilot drops before the match ends and the other is the last to
        # leave.  Both must be in the result.
        directory, udp_port, rpc, process, _ = start("result")
        processes.append(process)
        with ExitStack() as stack:
            first, second = pilots(udp_port, level_of(rpc), ["early", "late"], stack)
            end = time.monotonic() + 9
            while time.monotonic() < end:
                second.service()  # the first pilot goes silent and times out
                time.sleep(0.05)
            code = finish(process, [])
        require(code == 0, f"{game} single_session engine exited with {code}")
        result = result_of(directory)
        rows = result["players"]
        require(len(rows) == 2 and {r["name"] for r in rows} == {"early", "late"}
                and {r["slot"] for r in rows} == {first.slot, second.slot},
                f"{game}: expected one row per pilot, including the early leaver: {rows}")
        require(all(r["state"] == "disconnected" for r in rows), f"{game}: pilots must end disconnected: {rows}")
        require(result["reason"] == "players left", f"{game}: unexpected end reason {result['reason']}")

        # Match-restarting admin actions are refused; ending the level ends the session.
        directory, udp_port, rpc, process, _ = start("admin")
        processes.append(process)
        with ExitStack() as stack:
            (pilot,) = pilots(udp_port, level_of(rpc), ["admin"], stack)
            live = wait_for(f"{game} pilot listed", lambda: (pilot.service(), call(rpc, "players")["result"])[1])
            require(live, f"{game}: players RPC lists nobody")
            # The spawn-spread harness (scratch/verify_spawn_spread.mjs) measures real positions through these fields.
            row = live[0]
            require(isinstance(row.get("segnum"), int) and isinstance(row.get("spawned"), bool)
                    and set(row.get("pos", {})) == {"x", "y", "z"} and row.get("radius", 0) > 0,
                    f"{game}: players RPC must report segnum, spawned, pos and radius: {row}")
            for method in ("restart_level",):
                reply = call(rpc, method)
                require("error" in reply, f"{game}: {method} must be rejected in a single session: {reply}")
            require("error" not in call(rpc, "end_level"), f"{game}: end_level was rejected")
            code = finish(process, [pilot])
        require(code == 0, f"{game} end_level exit code {code}")
        result = result_of(directory)
        require([r["name"] for r in result["players"]] == ["admin"] and result["reason"] == "admin",
                f"{game}: unexpected admin-ended result {result}")

        verify_match_over(start, pilots, level_of, call, finish, result_of, processes)
        verify_team_match(start, level_of, call, finish, result_of, processes)

        # A result that cannot be published must not look like a clean exit.
        directory, udp_port, rpc, process, _ = start("poison", poison=True)
        processes.append(process)
        with ExitStack() as stack:
            pilots(udp_port, level_of(rpc), ["solo"], stack)
            code = finish(process, [])
        require(code != 0, f"{game}: a failed final.json write exited cleanly")
    except BaseException:
        for log in work.glob(f"ss-{game}-*/engine.log"):
            print(f"{log.parent.name} log tail:\n{log.read_text(errors='replace')[-3000:]}", flush=True)
        raise
    finally:
        for process in processes:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=5)
    print(f"{game} single_session start hold, result, admin actions and failed-write exit passed", flush=True)


def run(work):
    env = dict(os.environ, SDL_VIDEODRIVER="dummy", SDL_AUDIODRIVER="dummy")
    flags = subprocess.CREATE_NO_WINDOW if WINDOWS else 0
    binaries = ROOT / os.environ.get("DXX_DEDICATED_DIR", "build-dedicated")
    retail = os.environ.get("DXX_D2_RETAIL_DIR")
    d2_data = Path(retail).resolve() if retail else DATA / "d2"
    gateway = work / f"dxx-gateway{EXE}"
    subprocess.run(["go", "build", "-o", str(gateway), "./cmd/dxx-gateway"], cwd=ROOT / "gateway",
                   env=env, creationflags=flags, check=True, timeout=180)
    password_hash = subprocess.run([str(gateway), "-hash-password"], input=PASSWORD + "\n",
                                   text=True, capture_output=True, env=env, creationflags=flags,
                                   check=True, timeout=30).stdout.strip()
    catalog = work / "missions"
    catalog.mkdir()
    outside = work / "outside.txt"
    sources = {}
    for game, suffix in (("d1", ".msn"), ("d2", ".mn2")):
        folder = DATA / "missions" / game
        for descriptor in folder.glob(f"*{suffix}"):
            hog = descriptor.with_suffix(".hog")
            require(hog.is_file(), f"Missing staged map archive {hog}")
            sources[descriptor.stem] = folder
            for source in (descriptor, hog):
                (catalog / source.name).write_bytes(source.read_bytes())
    require("holesky1" in sources and "minerva" in sources, "Staged D1 and D2 missions are required")

    def config(path, content):
        path.write_text(json.dumps(content), encoding="utf-8")
        return str(path)

    processes = []
    try:
        with ExitStack() as reservations:
            def reserve(kind=socket.SOCK_STREAM):
                sock = reservations.enter_context(socket.socket(socket.AF_INET, kind))
                sock.bind((LOOPBACK, 0))
                return sock.getsockname()[1], sock

            port, http_reservation = reserve()
            servers, udp_ports, startup = [], {}, {}
            for game, builtin in GAMES.items():
                server_dir = work / game
                server_dir.mkdir()
                path = binaries / f"{game}-rebirth" / f"{game}-dedicated{EXE}"
                require(path.is_file(), f"Missing dedicated executable {path}")
                data = DATA / "d1" if game == "d1x" else d2_data
                is_retail = game == "d2x" and bool(retail)
                require(data.is_dir(), f"Missing game data directory {data}")
                pool = ["descent", "holesky1"] if game == "d1x" else (
                    ["minerva", "athena2"] if is_retail else [builtin]
                )
                udp_port, udp_reservation = reserve(socket.SOCK_DGRAM)
                udp_ports[game] = udp_port
                settings = {
                    "game_name": f"{game} E2E", "data_mode": "retail" if is_retail else "shareware",
                    "mission_pool": pool, "udp_port": udp_port, "udp_bind_address": LOOPBACK,
                    "max_players": 2, "state_dir": str(server_dir), "playtime_seconds": 0, "kill_goal": 0,
                    "intermission_seconds": 2, "intermission_vote_sec": 4,
                    "rtv_threshold": 0.5, "early_lock_threshold": 1.0,
                    # Shareware rotations can have only one compatible mission slug.
                    "allow_extend_current": not is_retail,
                }
                registered = {"game": game, "id": game, "name": f"{game} E2E", "shareware": not is_retail}
                held = [udp_reservation]
                for field, name in (("rpc", "admin_rpc"), ("ipc", "gateway_ipc")):
                    if WINDOWS:
                        endpoint_port, sock = reserve()
                        held.append(sock)
                        settings[name + "_port"] = endpoint_port
                        registered[field] = f"tcp:{LOOPBACK}:{endpoint_port}"
                    else:
                        endpoint = str(work / f"{game}-{field}.sock")
                        settings[name + "_socket"] = endpoint
                        registered[field] = f"unix:{endpoint}"
                servers.append(registered)
                startup[game] = ([str(path), "-hogdir", str(data), "-add-missions-dir", str(catalog),
                                  "-server-config", config(server_dir / "server.json", settings)], held)

            def start(name, argv, extra_env, cwd):
                log = work / f"{name}.log"
                with log.open("wb") as output:
                    process = subprocess.Popen(argv, cwd=cwd, env=env | extra_env, creationflags=flags,
                                               stdin=subprocess.DEVNULL, stdout=output, stderr=output)
                processes.append((name, process, log))

            for game, (argv, held) in startup.items():
                for sock in held:
                    sock.close()
                start(game, argv, {f"{game.upper()}_REBIRTH_HOME": str(work / game)}, work / game)

            gateway_config = config(work / "gateway.json", {
                "listen": f"{LOOPBACK}:{port}", "public_ws_base": f"ws://{LOOPBACK}:{port}",
                "allowed_origins": [f"{LOOPBACK}:{port}"], "missions_dir": str(catalog),
                # The suite floods a single loopback address; raise the gateway's
                # per-IP budget so the test exercises the dedicated servers rather
                # than the gateway's own rate limiter.  Limiter behavior has its own
                # Go tests.
                "packets_per_second": 100000, "packet_burst": 50000,
                "servers": servers, "admin": {"enabled": True, "password_hash_env": "DXX_E2E_PASSWORD_HASH"},
            })
            http_reservation.close()
            start("gateway", [str(gateway), "-config", gateway_config],
                  {"DXX_E2E_PASSWORD_HASH": password_hash}, work)

        http = HTTP(port)

        def online_servers():
            for name, process, _ in processes:
                require(process.poll() is None, f"{name} exited with code {process.returncode}")
            result = http.read("/api/servers")["servers"]
            if {entry["id"] for entry in result if entry["online"]} == GAMES.keys():
                return result

        live = wait_for("both dedicated games to appear online", online_servers, timeout=30)
        for entry in live:
            require(entry["game"] == entry["id"] and entry["ws_url"].endswith(f"/ws/game/{entry['id']}"),
                    f"Incorrect server metadata: {entry}")
        verify_catalog(http, sources, outside)
        http.login()
        verify_bursts(http, port, udp_ports)
        for game in GAMES:
            maps = http.read(f"/admin/api/servers/{game}/maps")["maps"]
            verify_admin_and_vote(http, game, udp_ports[game], maps)
        for game, builtin in GAMES.items():
            is_retail = game == "d2x" and bool(retail)
            verify_single_session(
                game, work, binaries / f"{game}-rebirth" / f"{game}-dedicated{EXE}",
                DATA / "d1" if game == "d1x" else d2_data, "retail" if is_retail else "shareware",
                ["minerva", "athena2"] if is_retail else [builtin], catalog, env, flags)
    except BaseException:
        for name, _, log in processes:
            print(f"{name} log tail:\n{log.read_text(errors='replace')[-5000:]}", flush=True)
        raise
    finally:
        for _, process, _ in reversed(processes):
            if process.poll() is None:
                process.terminate()
        for _, process, _ in reversed(processes):
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="dxx-e2e-") as directory:
        run(Path(directory))
