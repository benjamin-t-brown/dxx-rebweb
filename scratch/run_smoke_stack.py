#!/usr/bin/env python3
"""Launch a complete local Phase 4 smoke-test stack:
  - d1x-dedicated (shareware + holesky1)
  - d2x-dedicated (shareware + minerva/athena2/adak/stadium/shootout/minerva2)
  - dxx-gateway   (Web Shell on http://localhost:8080/, UT Admin on http://localhost:8080/admin/)

Usage:
  python scratch/run_smoke_stack.py
  python scratch/run_smoke_stack.py --port 8080 --admin-password admin
  python scratch/run_smoke_stack.py --check   # boot, verify APIs, shut down
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "orchestrator"))
import run_queue as rq  # noqa: E402


def stage_flat_missions(dest: Path) -> int:
    dest.mkdir(parents=True, exist_ok=True)
    count = 0
    for sub in ("d1", "d2"):
        src = ROOT / "shareware-data" / "missions" / sub
        if not src.is_dir():
            continue
        for f in src.iterdir():
            if f.is_file() and f.suffix.lower() in (".msn", ".mn2", ".hog"):
                shutil.copy2(f, dest / f.name.lower())
                count += 1
    return count


def build_gateway(exe: Path, env: dict[str, str]) -> None:
    print(f"Building {exe.relative_to(ROOT)} ...", flush=True)
    subprocess.run(
        ["go", "build", "-o", str(exe), "./cmd/dxx-gateway"],
        cwd=str(ROOT / "gateway"),
        env=env,
        check=True,
    )


def hash_password(gateway_exe: Path, password: str, env: dict[str, str]) -> str:
    res = subprocess.run(
        [str(gateway_exe), "-hash-password"],
        input=password + "\n",
        text=True,
        capture_output=True,
        env=env,
        check=True,
    )
    return res.stdout.strip()


def main() -> int:
    ap = argparse.ArgumentParser(description="Run local D1X + D2X dedicated + dxx-gateway smoke stack")
    ap.add_argument("--port", type=int, default=8080, help="HTTP/WS listen port for dxx-gateway (default 8080)")
    ap.add_argument("--admin-password", default="descentadmin", help="Web Admin & /admin password (default: descentadmin)")
    ap.add_argument("--d2-retail", default="", help="Optional path to retail D2 data dir (e.g. C:\\Games\\d2x-rebirth) to host custom D2 maps")
    ap.add_argument("--check", action="store_true", help="Boot, verify HTTP/API endpoints, then exit cleanly")
    args = ap.parse_args()

    env = rq.prepare_child_env()
    # Keep smoke stack runtime artifacts under git-ignored build/smoke-stack/
    run_dir = ROOT / "build" / "smoke-stack"
    missions_dir = run_dir / "missions"
    state_d1 = run_dir / "state-d1"
    state_d2 = run_dir / "state-d2"
    for d in (run_dir, missions_dir, state_d1, state_d2):
        d.mkdir(parents=True, exist_ok=True)

    stage_flat_missions(missions_dir)

    d1_exe = ROOT / "build-dedicated" / "d1x-rebirth" / "d1x-dedicated.exe"
    d2_exe = ROOT / "build-dedicated" / "d2x-rebirth" / "d2x-dedicated.exe"
    for exe in (d1_exe, d2_exe):
        if not exe.is_file():
            sys.exit(f"Missing dedicated binary: {exe}")

    gw_exe = run_dir / "dxx-gateway.exe"
    build_gateway(gw_exe, env)
    pw_hash = hash_password(gw_exe, args.admin_password, env)

    d1_cfg = {
        "game_name": "D1X Local Anarchy",
        "mode": "anarchy",
        "data_mode": "shareware",
        "max_players": 8,
        "pps": 20,
        "playtime_seconds": 600,
        "kill_goal": 20,
        "intermission_seconds": 20,
        "intermission_vote_sec": 15,
        "udp_port": 42424,
        "admin_rpc_port": 42501,
        "gateway_ipc_port": 42601,
        "admin_password": args.admin_password,
        "state_dir": str(state_d1),
    }
    d2_retail = Path(args.d2_retail) if args.d2_retail else None
    d2_cfg = {
        "game_name": "D2X Local Anarchy",
        "mode": "anarchy",
        "data_mode": "retail" if d2_retail else "shareware",
        "max_players": 8,
        "pps": 20,
        "playtime_seconds": 600,
        "kill_goal": 20,
        "intermission_seconds": 20,
        "intermission_vote_sec": 15,
        "udp_port": 42425,
        "admin_rpc_port": 42502,
        "gateway_ipc_port": 42602,
        "admin_password": args.admin_password,
        "state_dir": str(state_d2),
    }
    if d2_retail:
        d2_cfg["mission_pool"] = ["minerva", "athena2", "adak", "stadium", "shootout", "minerva2"]
    gw_cfg = {
        "listen": f"127.0.0.1:{args.port}",
        "missions_dir": str(missions_dir),
        "public_ws_base": f"ws://localhost:{args.port}",
        "allowed_origins": [f"localhost:{args.port}", f"127.0.0.1:{args.port}"],
        "admin": {
            "enabled": True,
            "password_hash_env": "DXX_ADMIN_PASSWORD_HASH",
            "audit_log": str(run_dir / "admin-audit.jsonl"),
            "secure_cookies": False,
        },
        "web": {
            "enabled": True,
            "wasm_dir": str(ROOT / "build-wasm"),
            "shareware_dir": str(ROOT / "shareware-data"),
        },
        # Create Game: the gateway spawns d1x/d2x-dedicated rooms from these binaries.
        "rooms": {
            "enabled": True,
            "max_rooms": 8,
            "max_rooms_per_ip": 2,
            "idle_timeout_sec": 120,
            "startup_grace_sec": 60,
            "d1x_bin": str(d1_exe),
            "d2x_bin": str(d2_exe),
            "d1_data_dir": str(ROOT / "shareware-data" / "d1"),
            "d2_data_dir": str(d2_retail if d2_retail else ROOT / "shareware-data" / "d2"),
            "d2_retail": bool(d2_retail),
            "missions_dir": str(missions_dir),
            "work_dir": str(run_dir / "rooms"),
        },
        "servers": [
            {
                "id": "d1-local",
                "game": "d1x",
                "name": "D1X Local Anarchy",
                "shareware": True,
                "rpc": "tcp:127.0.0.1:42501",
                "ipc": "tcp:127.0.0.1:42601",
            },
            {
                "id": "d2-local",
                "game": "d2x",
                "name": "D2X Local Anarchy",
                "shareware": not bool(d2_retail),
                "rpc": "tcp:127.0.0.1:42502",
                "ipc": "tcp:127.0.0.1:42602",
            },
        ],
    }

    d1_cfg_path = run_dir / "d1x-server.json"
    d2_cfg_path = run_dir / "d2x-server.json"
    gw_cfg_path = run_dir / "gateway.json"
    d1_cfg_path.write_text(json.dumps(d1_cfg, indent=2) + "\n", encoding="utf-8")
    d2_cfg_path.write_text(json.dumps(d2_cfg, indent=2) + "\n", encoding="utf-8")
    gw_cfg_path.write_text(json.dumps(gw_cfg, indent=2) + "\n", encoding="utf-8")

    gw_env = dict(env)
    gw_env["DXX_ADMIN_PASSWORD_HASH"] = pw_hash

    procs: list[tuple[str, subprocess.Popen]] = []
    try:
        procs.append((
            "d1x-dedicated",
            subprocess.Popen(
                [
                    str(d1_exe),
                    "-hogdir", str(ROOT / "shareware-data" / "d1"),
                    "-add-missions-dir", str(ROOT / "shareware-data" / "missions" / "d1"),
                    "-server-config", str(d1_cfg_path),
                ],
                env=env,
            ),
        ))
        procs.append((
            "d2x-dedicated",
            subprocess.Popen(
                [
                    str(d2_exe),
                    "-hogdir", str(d2_retail if d2_retail else (ROOT / "shareware-data" / "d2")),
                    "-add-missions-dir", str(ROOT / "shareware-data" / "missions" / "d2"),
                    "-server-config", str(d2_cfg_path),
                ],
                env=env,
            ),
        ))
        time.sleep(1.5)
        procs.append((
            "dxx-gateway",
            subprocess.Popen(
                [str(gw_exe), "-config", str(gw_cfg_path)],
                env=gw_env,
            ),
        ))

        base = f"http://localhost:{args.port}"
        deadline = time.time() + 10.0
        ready = False
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"{base}/api/servers", timeout=1) as r:
                    if r.status == 200:
                        ready = True
                        break
            except Exception:
                time.sleep(0.25)

        if not ready:
            print("ERROR: dxx-gateway did not become ready in time", file=sys.stderr)
            return 1

        # Wait briefly for registry poll to populate live server status
        time.sleep(1.5)
        servers = json.loads(urllib.request.urlopen(f"{base}/api/servers", timeout=3).read())
        missions = json.loads(urllib.request.urlopen(f"{base}/api/missions", timeout=3).read())
        shell_status = urllib.request.urlopen(f"{base}/", timeout=3).status
        admin_status = urllib.request.urlopen(f"{base}/admin/", timeout=3).status

        print("\n=== DXX Phase 4 Smoke Stack Ready ===", flush=True)
        print(f"  Browser Web Shell:  {base}/", flush=True)
        print(f"  Web Admin UI:       {base}/admin/   (password: {args.admin_password})", flush=True)
        print(f"  Servers API:        {base}/api/servers   ({len(servers.get('servers', servers))} servers)", flush=True)
        print(f"  Missions API:       {base}/api/missions  ({len(missions.get('missions', missions))} missions)", flush=True)
        print(f"  In-game /admin pwd: {args.admin_password}", flush=True)
        print(f"  HTTP checks:        /={shell_status}, /admin/={admin_status}", flush=True)
        web_cfg = json.loads(urllib.request.urlopen(f"{base}/api/web-config", timeout=3).read())
        room_games = ", ".join(sorted(web_cfg.get("rooms", {}))) or "none"
        print(f"  Create Game rooms:  {'enabled (' + room_games + ')' if web_cfg.get('rooms_enabled') else 'disabled'}", flush=True)
        print("  Live servers:", json.dumps(servers, indent=2), flush=True)

        if args.check:
            return 0

        print("\nPress Ctrl+C to stop all servers and gateway.", flush=True)
        while True:
            for name, p in procs:
                rc = p.poll()
                if rc is not None:
                    print(f"WARNING: {name} exited with code {rc}", file=sys.stderr)
                    return rc or 1
            time.sleep(0.5)
    except KeyboardInterrupt:
        print("\nStopping smoke stack...", flush=True)
        return 0
    finally:
        for name, p in reversed(procs):
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    p.kill()


if __name__ == "__main__":
    raise SystemExit(main())
