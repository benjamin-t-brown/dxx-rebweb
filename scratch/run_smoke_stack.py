#!/usr/bin/env python3
"""Launch a complete local Phase 4 smoke-test stack:
  - d1x-dedicated (shareware + holesky1)
  - d2x-dedicated (shareware + minerva/athena2/adak/stadium/shootout/minerva2)
  - dxx-gateway   (Web Shell on http://localhost:8080/, UT Admin on http://localhost:8080/admin/)

Usage:
  python scratch/run_smoke_stack.py
  python scratch/run_smoke_stack.py --port 8080 --admin-password admin
  python scratch/run_smoke_stack.py --d2-retail "C:\\Games\\d2x-rebirth" --d1-retail "D:\\Games\\descent"
  python scratch/run_smoke_stack.py --shareware-only   # ignore the auto-detected retail folder
  python scratch/run_smoke_stack.py --include-movies   # also pack *.mvl movies into the test zips
  python scratch/run_smoke_stack.py --check   # boot, verify APIs, shut down

Retail folders (--d1-retail, --d2-retail, or C:\\Games\\d2x-rebirth when it exists) are packed into
build/smoke-stack/retail/<game>-retail.zip (ZIP_STORED, git-ignored) and served read-only at
http://localhost:<port>/local-retail/<game>-retail.zip, pasteable into the browser's Game Data modal.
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
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "orchestrator"))
import run_queue as rq  # noqa: E402

# The D2 retail folder used when --d2-retail is not given (only if it exists and --shareware-only is off).
DEFAULT_D2_RETAIL = Path(r"C:\Games\d2x-rebirth")

# Windows D1X install kept (git-ignored) in the repo root; its retail descent.hog/descent.pig are unpacked and served
# for the browser Game Data modal when --d1-retail is not given.
DEFAULT_D1_RETAIL_ZIP = ROOT / "d1x-rebirth-win.zip"

# Retail files per game, as the browser shell requires them (gateway/web/play/shareware.js).
RETAIL_SPEC = {
    "d1": {"required": ["descent.hog", "descent.pig"], "anyof": [], "optional": []},
    "d2": {
        "required": ["descent2.hog", "descent2.ham", "groupa.pig", "water.pig", "fire.pig", "ice.pig", "alien1.pig", "alien2.pig"],
        "anyof": [["descent2.s22", "descent2.s11"]],
        "optional": ["d2x.hog"],
    },
}


def retail_missing(game: str, folder: Path) -> list[str]:
    """Names of the retail files the game needs that folder lacks (case-insensitive)."""
    names = {p.name.lower() for p in folder.iterdir() if p.is_file()} if folder.is_dir() else set()
    spec = RETAIL_SPEC[game]
    missing = [n for n in spec["required"] if n not in names]
    missing += [" or ".join(group) for group in spec["anyof"] if not any(n in names for n in group)]
    return missing


def extract_d1_retail(zip_path: Path, dest: Path) -> Path:
    """Unpack the retail descent.hog/descent.pig from the top folder of a D1X install zip into dest (lower-case names)."""
    dest.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path) as z:
        for info in z.infolist():
            parts = info.filename.split("/")
            if len(parts) == 2 and parts[1].lower() in RETAIL_SPEC["d1"]["required"]:
                with z.open(info) as src, open(dest / parts[1].lower(), "wb") as out:
                    shutil.copyfileobj(src, out)
    return dest


def package_retail(game: str, folder: Path, dest_dir: Path, include_movies: bool) -> Path:
    """Zip the game's retail files from folder into dest_dir/<game>-retail.zip (ZIP_STORED).

    Movies (*.mvl) are left out unless include_movies is set.  The archive is rebuilt on every run, so a
    changed source folder, movie option or file list is never served from a stale archive.  Names are
    stored lower-case, which is how the browser installs them.
    """
    spec = RETAIL_SPEC[game]
    lookup = {p.name.lower(): p for p in folder.iterdir() if p.is_file()}
    wanted = list(spec["required"]) + list(spec["optional"])
    for group in spec["anyof"]:
        wanted += [n for n in group if n in lookup]  # both sound files when both are present
    if include_movies:
        wanted += sorted(n for n in lookup if n.endswith(".mvl"))
    wanted = [n for n in wanted if n in lookup]
    dest = dest_dir / f"{game}-retail.zip"
    try:
        shown = dest.relative_to(ROOT)
    except ValueError:  # a destination outside the repository (verify_web_join.mjs packs into a temp dir)
        shown = dest
    print(f"Packaging {game.upper()} retail files ({len(wanted)} files) from {folder} into {shown} ...", flush=True)
    tmp = dest.parent / (dest.name + ".tmp")
    with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_STORED) as z:
        for name in wanted:
            z.write(lookup[name], arcname=name)
    os.replace(tmp, dest)
    return dest


def stage_flat_missions(dest: Path) -> int:
    dest.mkdir(parents=True, exist_ok=True)
    count = 0
    for sub in ("d1", "d2"):
        src = ROOT / "shareware-data" / "missions" / sub
        if not src.is_dir():
            continue
        for f in src.iterdir():
            if f.is_file() and f.suffix.lower() in (".msn", ".mn2", ".hog", ".rdl", ".rl2"):
                shutil.copy2(f, dest / f.name.lower())
                count += 1
    return count


def choose_missions_dir(run_dir: Path) -> tuple[Path, str]:
    """Use the synced ./data/missions catalog when present, else stage shareware maps.

    data/missions is built by scratch/sync_custom_missions.py and split into
    pack folders (default/, retail/, allmissions/, ranger/), which both the
    gateway catalog scan and dxx-dedicated's -add-missions-dir recurse into.
    """
    local = ROOT / "data" / "missions"
    if (local / "default").is_dir():
        packs = sorted(p.name for p in local.iterdir() if p.is_dir())
        return local, "local catalog (" + ", ".join(packs) + ")"
    staged = run_dir / "missions"
    count = stage_flat_missions(staged)
    return staged, f"staged shareware missions ({count} files)"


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
    ap.add_argument("--d1-retail", default="", help="Optional path to retail D1 data dir; packed for the browser Game Data modal only")
    ap.add_argument("--shareware-only", action="store_true", help="Ignore the auto-detected C:\\Games\\d2x-rebirth retail folder and d1x-rebirth-win.zip")
    ap.add_argument("--include-movies", action="store_true", help="Also pack the *.mvl movie files into the retail test zips (large)")
    ap.add_argument("--check", action="store_true", help="Boot, verify HTTP/API endpoints, then exit cleanly")
    args = ap.parse_args()

    if args.shareware_only and (args.d1_retail or args.d2_retail):
        sys.exit("--shareware-only conflicts with --d1-retail and --d2-retail")
    d2_retail = Path(args.d2_retail) if args.d2_retail else None
    if d2_retail is None and not args.shareware_only and DEFAULT_D2_RETAIL.is_dir():
        if retail_missing("d2", DEFAULT_D2_RETAIL):
            print(f"Note: {DEFAULT_D2_RETAIL} lacks D2 retail files; using shareware (pass --shareware-only to silence this).")
        else:
            d2_retail = DEFAULT_D2_RETAIL
            print(f"Auto-detected D2 retail data at {DEFAULT_D2_RETAIL} (pass --shareware-only to ignore it).")
    d1_retail = Path(args.d1_retail) if args.d1_retail else None
    if d1_retail is None and not args.shareware_only and DEFAULT_D1_RETAIL_ZIP.is_file():
        d1_retail = extract_d1_retail(DEFAULT_D1_RETAIL_ZIP, ROOT / "build" / "smoke-stack" / "d1-retail-src")
        print(f"Auto-detected D1 retail data in {DEFAULT_D1_RETAIL_ZIP.name} (pass --shareware-only to ignore it).")
    retail_sources: dict[str, Path] = {}
    if d1_retail:
        retail_sources["d1"] = d1_retail
    if d2_retail:
        retail_sources["d2"] = d2_retail
    for game, folder in retail_sources.items():
        missing = retail_missing(game, folder)
        if missing:
            sys.exit(f"{folder} is missing {game.upper()} retail files: {', '.join(missing)}")

    env = rq.prepare_child_env()
    # Keep smoke stack runtime artifacts under git-ignored build/smoke-stack/
    run_dir = ROOT / "build" / "smoke-stack"
    state_d1 = run_dir / "state-d1"
    state_d2 = run_dir / "state-d2"
    for d in (run_dir, state_d1, state_d2):
        d.mkdir(parents=True, exist_ok=True)

    missions_dir, missions_note = choose_missions_dir(run_dir)
    print(f"Mission catalog: {missions_dir} ({missions_note})")

    # Retail zips for the browser's Game Data modal; only the zips packed this run are served.
    retail_dir = run_dir / "retail"
    retail_dir.mkdir(parents=True, exist_ok=True)
    packed = {game: package_retail(game, folder, retail_dir, args.include_movies) for game, folder in retail_sources.items()}
    for stale in retail_dir.glob("*-retail.zip"):
        if stale not in packed.values():
            stale.unlink()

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
        "udp_bind_address": "127.0.0.1",
        "admin_rpc_port": 42501,
        "gateway_ipc_port": 42601,
        "admin_password": args.admin_password,
        "state_dir": str(state_d1),
        "replays_enabled": True,
        "replay_dir": str(run_dir / "replays"),
        "max_replays": 20,
        "max_replay_mb": 256,
    }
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
        "udp_bind_address": "127.0.0.1",
        "admin_rpc_port": 42502,
        "gateway_ipc_port": 42602,
        "admin_password": args.admin_password,
        "state_dir": str(state_d2),
        "replays_enabled": True,
        "replay_dir": str(run_dir / "replays"),
        "max_replays": 20,
        "max_replay_mb": 256,
    }
    if d2_retail:
        d2_cfg["mission_pool"] = ["athena2", "adak", "stadium", "shootout", "camenae", "joust"]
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
        "replays": {
            "dir": str(run_dir / "replays"),
            "max_file_bytes": 134217728,
            "retention_count": 20,
            "retention_mb": 256,
        },
        # Create Game: the gateway spawns d1x/d2x-dedicated rooms from these binaries.
        "rooms": {
            "enabled": True,
            "max_rooms": 8,
            "max_rooms_per_ip": 2,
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

    if retail_sources:
        gw_cfg["web"]["local_retail_dir"] = str(retail_dir)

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
                    "-add-missions-dir", str(missions_dir),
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
                    "-add-missions-dir", str(missions_dir),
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
        print(f"  Mission catalog:    {missions_dir} ({missions_note})", flush=True)
        print(f"  In-game /admin pwd: {args.admin_password}", flush=True)
        print(f"  HTTP checks:        /={shell_status}, /admin/={admin_status}", flush=True)
        web_cfg = json.loads(urllib.request.urlopen(f"{base}/api/web-config", timeout=3).read())
        room_games = ", ".join(sorted(web_cfg.get("rooms", {}))) or "none"
        print(f"  Create Game rooms:  {'enabled (' + room_games + ')' if web_cfg.get('rooms_enabled') else 'disabled'}", flush=True)
        for game in retail_sources:
            print(f"  Local retail zip:   {base}/local-retail/{game}-retail.zip   (paste into the Game Data modal)", flush=True)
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
