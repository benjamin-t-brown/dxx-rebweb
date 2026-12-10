#!/usr/bin/env python3
"""Room load test: how much memory/CPU do N player-created rooms cost?

Creates N rooms through POST /api/rooms on a gateway with rooms enabled, waits
for them to settle, samples memory and CPU, optionally opens a scripted client
connection to a few rooms, samples again, then tears everything down.

Modes (--mode):
  native  Build and start a private dxx-gateway on a free localhost port that
          spawns the host's d2x-dedicated binary (default build-dedicated/...)
          from shareware-data/d2.  Per-room numbers are the gateway's child
          processes (psutil RSS / CPU).  Needs `go` and `psutil`.
  docker  Start a private container from --image (default dxx-gateway:local)
          with the compose hardening and limits (read-only rootfs, non-root,
          cap_drop ALL, mem 4g / cpus 4 / pids 2048) on a free port and a
          generated gateway.json.  Rooms run inside it; numbers come from
          `docker stats` (container total) minus the 0-room baseline.  The
          container is removed afterwards; containers you did not start are
          never touched.
  url     Run against an already running gateway (--url) whose trusted_proxies
          include this machine's address.  Optional --container NAME samples
          `docker stats`; with --pid, psutil samples that gateway's children.

Distinct client IPs: every create sends X-Forwarded-For: 10.<i>.<j>.<k>.  The
gateway only honours it from a peer listed in trusted_proxies, which the
managed modes set in their *generated* test config (127.0.0.1/32, or the Docker
bridge range).  The production config/gateway.json is untouched; per-IP cap and
the 6/min create limit stay in force there.

Stages per N: baseline (0 rooms), "idle" (N rooms, no players) and "active"
(--clients rooms each with a scripted WebSocket client attached through the
gateway's join gate, which keeps the room's network path busy).  Real browser
or native clients are heavier than the scripted ones; treat "active" as a
lower bound.

Headless and silent: no windows, no audio; the dedicated servers run with SDL
dummy drivers.

Examples:
  python scratch/room_load_test.py --mode native --steps 8,24,48
  python scratch/room_load_test.py --mode docker --steps 8,24,48
  python scratch/room_load_test.py --mode url --url http://127.0.0.1:8080 --steps 8
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
IS_WIN = os.name == "nt"
EXE = ".exe" if IS_WIN else ""


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def http(method: str, url: str, body: dict | None = None, xff: str | None = None, timeout: float = 60):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    if xff:
        req.add_header("X-Forwarded-For", xff)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"null")
        except Exception:
            return e.code, None


def fake_ip(i: int) -> str:
    return f"10.{(i >> 16) & 255}.{(i >> 8) & 255}.{i & 255 or 1}"


def create_room(base: str, i: int, game: str):
    body = {"game": game, "name": f"load-{i}", "mode": "anarchy", "max_players": 8, "kill_goal": 20, "time_limit": 0}
    for _ in range(3):  # a cold first start can miss the gateway's 8 s ready window
        st, out = http("POST", base + "/api/rooms", body, xff=fake_ip(i + 1))
        if st != 503:
            break
        time.sleep(2)
    return st, out


# ---------------------------------------------------------------- scripted client
def ws_open(host: str, port: int, path: str, origin: str, xff: str):
    """Minimal RFC 6455 client handshake; returns the connected socket or None."""
    s = socket.create_connection((host, port), timeout=10)
    key = base64.b64encode(os.urandom(16)).decode()
    s.sendall((f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
               f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nOrigin: {origin}\r\n"
               f"X-Forwarded-For: {xff}\r\n\r\n").encode())
    head = b""
    while b"\r\n\r\n" not in head:
        chunk = s.recv(1024)
        if not chunk:
            break
        head += chunk
    if b" 101 " not in head.split(b"\r\n", 1)[0]:
        s.close()
        return None
    return s


# ---------------------------------------------------------------- samplers
class ProcSampler:
    """RSS and CPU of every descendant of a gateway pid (psutil)."""

    def __init__(self, pid: int):
        import psutil
        self.ps = psutil
        self.root = psutil.Process(pid)

    def kids(self):
        return [p for p in self.root.children(recursive=True)]

    def sample(self, seconds: float):
        before = {}
        for p in self.kids():
            try:
                t = p.cpu_times()
                before[p.pid] = (p, t.user + t.system)
            except self.ps.Error:
                pass
        t0 = time.time()
        time.sleep(seconds)
        dt = time.time() - t0
        rss, cpu, threads, n = 0, 0.0, 0, 0
        for pid, (p, c0) in before.items():
            try:
                t = p.cpu_times()
                cpu += (t.user + t.system - c0) / dt * 100.0
                rss += p.memory_info().rss
                threads += p.num_threads()
                n += 1
            except self.ps.Error:
                pass
        g = self.root
        return {"procs": n, "child_rss_mb": rss / 1048576, "child_cpu_pct": cpu, "child_threads": threads,
                "gateway_rss_mb": g.memory_info().rss / 1048576}


def docker_stats(name: str):
    out = subprocess.run(["docker", "stats", "--no-stream", "--format", "{{.MemUsage}}|{{.CPUPerc}}|{{.PIDs}}", name],
                         capture_output=True, text=True, check=True).stdout.strip()
    mem, cpu, pids = out.split("|")
    used = mem.split("/")[0].strip()
    units = {"KiB": 1 / 1024, "MiB": 1, "GiB": 1024, "B": 1 / 1048576}
    for u in ("KiB", "MiB", "GiB", "B"):
        if used.endswith(u):
            mb = float(used[: -len(u)]) * units[u]
            break
    else:
        mb = 0.0
    return {"container_mem_mb": mb, "container_cpu_pct": float(cpu.rstrip("%")), "container_pids": int(pids)}


# ---------------------------------------------------------------- managed stacks
class Native:
    def __init__(self, a, max_rooms: int, work: Path):
        self.port = free_port()
        gw = work / ("dxx-gateway" + EXE)
        env = dict(os.environ)
        subprocess.run(["go", "build", "-o", str(gw), "./cmd/dxx-gateway"], cwd=ROOT / "gateway", check=True, env=env)
        d2 = Path(a.d2_bin)
        if not d2.exists():
            sys.exit(f"missing dedicated binary {d2} (use --d2-bin)")
        cfg = {
            "listen": f"127.0.0.1:{self.port}",
            "missions_dir": str(ROOT / "shareware-data" / "missions"),
            "public_ws_base": f"ws://127.0.0.1:{self.port}",
            "allowed_origins": [f"127.0.0.1:{self.port}"],
            "trusted_proxies": ["127.0.0.1/32"],
            "admin": {"enabled": False},
            "web": {"enabled": False},
            "rooms": {
                "enabled": True, "max_rooms": max_rooms, "max_rooms_per_ip": 2,
                "startup_grace_sec": 900, "idle_timeout_sec": 900,
                "d2x_bin": str(d2), "d2_data_dir": str(ROOT / "shareware-data" / "d2"), "d2_retail": False,
                "missions_dir": str(ROOT / "shareware-data" / "missions"), "work_dir": str(work / "rooms"),
            },
            "servers": [],
        }
        (work / "gateway.json").write_text(json.dumps(cfg, indent=2))
        e = dict(os.environ, SDL_VIDEODRIVER="dummy", SDL_AUDIODRIVER="dummy")
        if IS_WIN:
            for b in (r"C:\progs\msys2\ucrt64\bin", r"C:\msys64\ucrt64\bin"):
                if os.path.isdir(b):
                    e["PATH"] = b + os.pathsep + e["PATH"]
        self.log = open(work / "gateway.log", "wb")
        self.p = subprocess.Popen([str(gw), "-config", str(work / "gateway.json")], stdout=self.log, stderr=self.log, env=e)
        self.base = f"http://127.0.0.1:{self.port}"
        self.sampler = ProcSampler(self.p.pid)

    def sample(self, s):
        return self.sampler.sample(s)

    def close(self):
        # On Windows terminate() is a hard kill that skips the gateway's own
        # cleanup, so stop the rooms (our descendants only) explicitly.
        for k in self.sampler.kids():
            try:
                k.kill()
            except Exception:
                pass
        self.p.terminate()
        try:
            self.p.wait(15)
        except subprocess.TimeoutExpired:
            self.p.kill()
        self.log.close()


class Docker:
    def __init__(self, a, max_rooms: int, work: Path):
        self.port = free_port()
        self.name = f"dxx-loadtest-{os.getpid()}"
        data = Path(a.data_dir).resolve()
        cfg = {
            "listen": ":8080",
            "missions_dir": "/data/missions",
            "public_ws_base": f"ws://127.0.0.1:{self.port}",
            "allowed_origins": [f"127.0.0.1:{self.port}"],
            # Test-only: the Docker NAT peer is a private address; the fake client IPs (10/8) stay untrusted.
            "trusted_proxies": ["172.16.0.0/12", "192.168.0.0/16"],
            "admin": {"enabled": False},
            "web": {"enabled": False},
            "rooms": {
                "enabled": True, "max_rooms": max_rooms, "max_rooms_per_ip": 2,
                "startup_grace_sec": 900, "idle_timeout_sec": 900,
                "d1x_bin": "/usr/local/bin/d1x-dedicated", "d2x_bin": "/usr/local/bin/d2x-dedicated",
                "d1_data_dir": "/data/d1", "d2_data_dir": "/data/d2",
                "d1_retail": a.retail, "d2_retail": a.retail,
                "missions_dir": "/data/missions", "work_dir": "/var/lib/dxx/rooms",
            },
            "servers": [],
        }
        cfg_path = work / "gateway.json"
        cfg_path.write_text(json.dumps(cfg, indent=2))
        cmd = ["docker", "run", "-d", "--name", self.name, "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
               "--tmpfs", "/var/lib/dxx:rw,nosuid,size=128m,uid=10001,gid=10001",
               "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--user", "10001:10001",
               "--memory", a.mem, "--cpus", a.cpus, "--pids-limit", a.pids,
               "-p", f"127.0.0.1:{self.port}:8080",
               "-v", f"{data}:/data:ro", "-v", f"{cfg_path}:/etc/dxx/gateway.json:ro", a.image]
        subprocess.run(cmd, check=True, capture_output=True)
        self.base = f"http://127.0.0.1:{self.port}"

    def sample(self, s):
        time.sleep(s)
        return docker_stats(self.name)

    def close(self):
        subprocess.run(["docker", "rm", "-f", self.name], capture_output=True)


class External:
    def __init__(self, a):
        self.base = a.url.rstrip("/")
        self.port = int(self.base.rsplit(":", 1)[1].split("/")[0])
        self.container = a.container
        self.sampler = ProcSampler(a.pid) if a.pid else None

    def sample(self, s):
        if self.sampler:
            return self.sampler.sample(s)
        time.sleep(s)
        return docker_stats(self.container) if self.container else {}

    def close(self):
        pass


def wait_ready(base: str, timeout: float = 60):
    end = time.time() + timeout
    while time.time() < end:
        try:
            with urllib.request.urlopen(base + "/api/servers", timeout=3) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.5)
    sys.exit("gateway did not come up")


def run_step(a, n: int, work: Path):
    stack = Native(a, n + 2, work) if a.mode == "native" else Docker(a, n + 2, work) if a.mode == "docker" else External(a)
    socks = []
    try:
        wait_ready(stack.base)
        time.sleep(2)
        base = stack.sample(a.sample_sec)
        made, fails = [], []
        t0 = time.time()
        for i in range(n):
            st, body = create_room(stack.base, i, a.game)
            (made if st == 200 else fails).append(body if st == 200 else (st, body))
            if st == 429:
                time.sleep(0.5)
        spawn_sec = time.time() - t0
        time.sleep(a.settle_sec)
        idle = stack.sample(a.sample_sec)
        _, listing = http("GET", stack.base + "/api/servers")
        listed = sum(1 for s in (listing if isinstance(listing, list) else (listing or {}).get("servers", []))
                     if str(s.get("name", "")).startswith("load-"))
        for k, r in enumerate(made[: a.clients]):
            path = r["ws_url"].split(f":{stack.port}", 1)[-1] if f":{stack.port}" in r["ws_url"] else "/ws/" + r["id"]
            try:
                s = ws_open("127.0.0.1", stack.port, path, f"http://127.0.0.1:{stack.port}", fake_ip(k + 1))
            except OSError:
                s = None
            if s:
                socks.append(s)
        active = stack.sample(a.sample_sec) if socks else None
        return {"n": n, "created": len(made), "failed": fails[:3], "listed": listed, "spawn_sec": round(spawn_sec, 1),
                "baseline": base, "idle": idle, "clients": len(socks), "active": active}
    finally:
        for s in socks:
            s.close()
        stack.close()


def per_room(res, key_mem, key_cpu, stage):
    n = max(res["created"], 1)
    cur, base = res[stage], res["baseline"]
    if not cur:
        return None
    if key_mem == "container_mem_mb":
        mem = (cur[key_mem] - base[key_mem]) / n
        cpu = (cur[key_cpu] - base[key_cpu]) / n
    else:
        mem = cur[key_mem] / n
        cpu = cur[key_cpu] / n
    return round(mem, 1), round(cpu, 2)


def main():
    ap = argparse.ArgumentParser(description="Room load test (see the file's docstring).",
                                 formatter_class=argparse.RawDescriptionHelpFormatter, epilog=__doc__)
    ap.add_argument("--mode", choices=["native", "docker", "url"], default="native")
    ap.add_argument("--steps", default="8,24,48", help="comma separated room counts, one fresh stack each")
    ap.add_argument("--game", default="d2", choices=["d1", "d2"])
    ap.add_argument("--clients", type=int, default=4, help="rooms that get a scripted WebSocket client")
    ap.add_argument("--sample-sec", type=float, default=5.0)
    ap.add_argument("--settle-sec", type=float, default=10.0)
    ap.add_argument("--d2-bin", default=str(ROOT / "build-dedicated" / "d2x-rebirth" / ("d2x-dedicated" + EXE)))
    ap.add_argument("--image", default="dxx-gateway:local")
    ap.add_argument("--data-dir", default=str(ROOT / "shareware-data"), help="docker mode: mounted as /data (needs d1/, d2/, missions/)")
    ap.add_argument("--retail", action="store_true", help="docker mode: data dirs are retail data")
    ap.add_argument("--mem", default="4g")
    ap.add_argument("--cpus", default="4.0")
    ap.add_argument("--pids", default="2048")
    ap.add_argument("--url", help="url mode: gateway base URL")
    ap.add_argument("--container", help="url mode: container name for docker stats")
    ap.add_argument("--pid", type=int, help="url mode: gateway pid for psutil child sampling")
    a = ap.parse_args()
    if a.mode == "url" and not a.url:
        ap.error("--mode url needs --url")

    results = []
    for n in [int(x) for x in a.steps.split(",") if x]:
        work = Path(tempfile.mkdtemp(prefix="dxx-load-"))
        try:
            res = run_step(a, n, work)
        finally:
            shutil.rmtree(work, ignore_errors=True)
        results.append(res)
        print(json.dumps(res), flush=True)

    print("\nN   created listed spawn_s  idle MB/room  idle CPU%/room  active MB/room  active CPU%/room")
    for r in results:
        km, kc = ("container_mem_mb", "container_cpu_pct") if "container_mem_mb" in r["idle"] else ("child_rss_mb", "child_cpu_pct")
        i, ac = per_room(r, km, kc, "idle"), per_room(r, km, kc, "active")
        print(f"{r['n']:<3} {r['created']:<7} {r['listed']:<6} {r['spawn_sec']:<8} {i[0] if i else '-':<13} "
              f"{i[1] if i else '-':<15} {ac[0] if ac else '-':<15} {ac[1] if ac else '-'}")


if __name__ == "__main__":
    main()
