"""Facilitator helper: append task P7-24 to a queue file (default orchestrator/queue.json).

Run only while no `run_queue.py run` is active (the runner rewrites queue.json from memory).
  python scratch/add_p724.py orchestrator/queue.json
"""
import json, sys
path = sys.argv[1] if len(sys.argv) > 1 else "orchestrator/queue.json"
with open(path, encoding="utf-8") as f:
    q = json.load(f)
if any(t["id"] == "P7-24" for t in q["tasks"]):
    sys.exit("P7-24 already exists")
ref = next(t for t in q["tasks"] if t["id"] == "P7-21")
ids = {t["id"] for t in q["tasks"]}
deps = [next(d for d in ("P7-23", "P7-22", "P7-15") if d in ids)]

task = {
    "id": "P7-24",
    "phase": ref["phase"],
    "title": "Synchronized Match Start: Hold a Gateway Room's Match Until Every Rostered Lobby Player Has Connected (or a Timeout), Then Admit Everyone Together (D1X & D2X)",
    "description": (
        "SMOKE-TEST FAIRNESS BUG (user, 2026-12-09): when the host starts a gateway room's match, the host gets an advantage because they get into "
        "the game faster than everybody else (they can roam, take powerups and get kills before others arrive). The match must not start until "
        "everyone from the lobby is connected.\n\n"
        "HOW IT WORKS TODAY (facilitator investigation):\n"
        "- gateway/internal/rooms/lobby.go handleLobbyStart spawns the dedicated engine, then sends every lobby member the same 'starting' frame "
        "(ws_url + own join token) at once, and passes the lobby members' gateway identities to the engine as config `join_roster` "
        "(similar/main/dedicated.cpp ~238, dedicated_udp_configure_join_roster). In the browser, shell.js startedLobby -> bootAfterGesture boots each "
        "client independently, so arrival time depends on each player's WASM/data load and network; the host (often cached, or local to the gateway) is usually first.\n"
        "- similar/main/dedicated.cpp run loop: after loading the level the engine is in dedicated_match_state::waiting_for_players and switches to "
        "`playing` as soon as dedicated_udp_match_player_count() > 0 (~line 1539), i.e. on the FIRST pilot. Descent clients simulate their own ship "
        "(and pick up powerups) locally, so a server-side 'freeze' while pilots are already in the level would not be fair or consistent.\n\n"
        "REQUIRED DESIGN (keep players on the join screen, then admit together):\n"
        "1. Engine (D1X and D2X, shared code in similar/ + common/): for a single_session server started with a non-empty join_roster, add a START HOLD. "
        "Roster members whose joins are accepted are held at the final step of the join handshake (before the sync/'welcome' that puts them into the level; "
        "find the right point in net_udp.cpp's join state machine) until EVERY roster identity has reached that held step, or a hold timeout expires "
        "(new config `start_hold_seconds`, default 20, 0 disables; the timer starts when the first roster member reaches the hold). Then release all held "
        "joins in the same server tick, so everyone spawns together, and only then switch to `playing` (match clock, time limit, kill tracking, replay start "
        "all begin at release). A roster member who arrives after the release joins normally (roster members may always reclaim/join, as today). "
        "Non-roster joins during the hold wait too (or follow join-in-progress rules) - document the choice. Servers without join_roster (static servers, "
        "non-single-session) behave exactly as today.\n"
        "2. Keep the join handshake alive while held: make sure a held client does not hit its own join/sync timeout (check the client's waiting logic in "
        "net_udp.cpp; extend or keep-alive as needed in both D1X and D2X) and that the gateway WebSocket/WebRTC bridge does not drop an idle held connection. "
        "A held client that disconnects is simply removed from the wait (it no longer blocks release unless it reconnects).\n"
        "3. Player feedback: while held, the client's join screen shows a status such as 'Waiting for players (2/4)...' and then starts. If the existing "
        "join-status packet cannot carry this cheaply, a fixed 'Waiting for other players...' message is acceptable; do not bump MULTI_PROTO_VERSION unless "
        "unavoidable (explain if you do).\n"
        "4. Gateway: pass `start_hold_seconds` in the generated room config (new rooms config option with the default 20, validated 0-60), and make sure "
        "the startup grace / reaper logic (rooms.go reapTarget, the engine's startup_grace_seconds 'nobody joined' exit and the gateway's lobby 'starting' "
        "handling) treats a held join as occupancy: a room whose players are all held must not be reaped or reported as empty. The post-game 'Start next "
        "match' path (fresh process) uses the same hold with the new roster.\n"
        "5. Admin/status: the engine's status RPC and the gateway room state report the hold (e.g. state 'starting' or a `held_players` / `expected_players` "
        "count) so the lobby window and Web Admin do not show a live match with 0 players during the hold.\n"
        "6. Tests: Boost unit tests (common/unittest) for the hold decision logic (all roster arrived -> release; timeout -> release; disconnect while held; "
        "no roster -> no hold; disabled with 0). Extend tests/e2e_server_test.py with a headless fixture for BOTH d1x-dedicated and d2x-dedicated: a roster "
        "of two, first client held until the second arrives (neither in the level and state not 'playing' before release), and a timeout case where one never "
        "arrives. Go tests for the config plumbing and reaper/occupancy during the hold. Each new test must fail with its fix reverted.\n\n"
        "RULES: follow AGENTS.md. D1X & D2X lockstep. Keep CRLF line endings in files that have them (dedicated.cpp/dedicated.h; edit in place, never rewrite "
        "wholesale). Silent, headless verification only: dedicated binaries and any SDL binary with SDL_VIDEODRIVER=dummy and SDL_AUDIODRIVER=dummy; any "
        "browser run is headless Chromium with --mute-audio and pointer-lock/fullscreen stubbed. Do not commit. CONCURRENT WORK: the user may be smoke testing "
        "and editing files at the same time; never revert or reformat changes you did not make. Reviewer: judge only this task's changes; check security of "
        "any new packet/handshake handling (bounds, rate limits, a malicious client must not be able to hold a match forever)."
    ),
    "depends_on": deps,
    "target_files": [
        "similar/main/dedicated.cpp",
        "common/main/dedicated.h",
        "similar/main/net_udp.cpp",
        "common/main/net_udp.h",
        "common/unittest/",
        "tests/e2e_server_test.py",
        "gateway/internal/rooms/rooms.go",
        "gateway/internal/rooms/lobby.go",
        "gateway/internal/rooms/rooms_test.go",
        "config/gateway.json",
    ],
    "acceptance_criteria": [
        "In a gateway room with a lobby roster, no rostered player enters the level before every rostered player has reached the held join step or start_hold_seconds (default 20) has expired; all held players are then admitted in the same server tick (D1X and D2X).",
        "The match clock, time limit, kill tracking and replay start at release, not at the first join; the engine reports the hold (not 'playing' with 0 players) via status RPC and the gateway room state.",
        "Held clients do not time out on the join screen and see a waiting message; a held client that disconnects no longer blocks release; a malicious client cannot extend the hold beyond the timeout.",
        "Static servers and servers without join_roster behave exactly as before; start_hold_seconds=0 disables the hold; the post-game 'Start next match' path uses the hold.",
        "A room whose players are all held is not reaped or treated as empty by the engine's startup grace or the gateway reaper.",
        "New Boost, Go and e2e (both d1x-dedicated and d2x-dedicated) regressions fail with their fixes reverted; all verification commands pass; nothing committed.",
    ],
    "verification_commands": [
        "scons -j8 CHOST=x86_64-w64-mingw32 RC=windres dedicated=1 lto=0 builddir=build-dedicated",
        "scons -j8 CHOST=x86_64-w64-mingw32 RC=windres sdl2=1 lto=0 register_runtime_test_link_targets=1 builddir=build-tests check",
        "scons -j8 host_platform=emscripten sdl2=1 opengles=1 use_udp=1 lto=0 builddir=build-wasm",
        "python -I tests/e2e_server_test.py",
        "cd gateway && go test -race -count=1 ./internal/rooms/ ./internal/registry/ ./internal/webshell/ ./cmd/dxx-gateway/",
        "cd gateway && go build ./cmd/dxx-gateway",
        "node gateway/web/zip_test.js && node gateway/web/play_test.js && node gateway/web/play_shell_test.js && node gateway/web/play_join_test.js && node gateway/web/render_test.js",
    ],
    "model_recommendations": {
        "implementor": "competent",
        "reviewer": "competent",
        "rationale": "Netcode join-handshake change in both engines plus gateway plumbing. Queued at competent to match the user's chosen run (Sol medium implements, --reviewer-model opus reviews); consider smart if it fails review.",
    },
    "max_attempts": 3,
    "status": "pending",
    "attempts": 0,
    "history": [],
}
for k, v in ref.items():
    if k not in task:
        task[k] = 0 if isinstance(v, (int, float)) and not isinstance(v, bool) else (None if not isinstance(v, (list, dict)) else type(v)())
q["tasks"].append(task)
with open(path, "w", encoding="utf-8", newline="\n") as f:
    json.dump(q, f, indent=2, ensure_ascii=False)
    f.write("\n")
print("added P7-24 depending on", deps)
