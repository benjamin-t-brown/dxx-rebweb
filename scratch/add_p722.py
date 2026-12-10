import json, sys
path = sys.argv[1]
with open(path, encoding="utf-8") as f:
    q = json.load(f)
if any(t["id"] == "P7-22" for t in q["tasks"]):
    sys.exit("P7-22 already exists")
p721 = next(t for t in q["tasks"] if t["id"] == "P7-21")

task = {
    "id": "P7-22",
    "phase": p721["phase"],
    "title": "Return Non-Host Players to the Room Lobby When They Leave a Gateway Room Match (Abort or Match End), Like the Host",
    "description": (
        "SMOKE-TEST BUG (user, 2026-12-09): in a player-created gateway room, a player who is NOT the host and aborts the game "
        "(in-game Escape menu -> Abort Game) is sent to the server browser. They should land in the room's lobby window, exactly "
        "as the host does: the read-only 'match in progress' lobby while the match is still live (with Rejoin), turning into the "
        "post-game lobby when the match ends.\n\n"
        "ROOT CAUSE (facilitator investigation):\n"
        "- gateway/web/play/shell.js onEngineExit (~line 840) sends only a confirmed host (bootRoom.host === true AND a stored "
        "host token in sessionStorage) to matchLobbyUrl(room.id) ('/?lobby=<id>&view=lobby'); every other player goes through "
        "reloadToBrowser(). The same path runs when a single-session engine exits at match end, so a non-host who has not been "
        "redirected yet by pollBootRoom (4 s poll) also lands in the server browser after a normal match end.\n"
        "- The gateway already allows this: rooms/lobby.go joinLobby seats any member in a live (read-only) lobby and only checks "
        "a host token if one is offered. handleLobbyWS resolves an exited engine first, so a returning pilot meets the room as it is now.\n"
        "- GAP 1: the client cannot tell a gateway room from a statically configured server. bootRoom.id is set for every join "
        "(joinServer passes {id: s.id}), and registry.Server has no room marker (Source is 'poll' for both; State comes from the "
        "engine). Joining a live room straight from the server browser row therefore gives no room signal.\n"
        "- GAP 2: a non-host in a password-protected room has no host token, so returning to the lobby would show the password "
        "prompt again (openLobby -> openPassword(s, true)).\n\n"
        "REQUIRED:\n"
        "1. Gateway: mark gateway-spawned rooms in the public listing. Add a field such as `room: true` (json \"room,omitempty\") "
        "to registry.Server, set for servers registered by the rooms manager (AddServer / ServerConfig flag), staging lobbies "
        "(SetLobby) and post-game listings (SetPostGame), and never for static servers from config. It must appear in GET "
        "/api/servers and GET /api/servers/{id} (including unlisted rooms reached by invite). Go tests for both a room and a static server.\n"
        "2. shell.js: record whether the booted server is a gateway room (from the listing's room flag, or because the join came "
        "from a lobby window's 'starting' event or a Rejoin). In onEngineExit, send EVERY player of a gateway room (host or not) "
        "to matchLobbyUrl(room.id) after leaveEngine; static servers keep going to the server browser via reloadToBrowser(). "
        "Keep the existing host behavior (host-token re-auth, leavingRoom / roomStateTimer handling) unchanged. A non-host lobby "
        "window must not show host controls (isHost stays false without a valid host token).\n"
        "3. Password-protected rooms: a non-host returning in the same tab must not retype the password. Preferred: remember the "
        "join password the player successfully entered for that room in sessionStorage (tab-scoped, keyed by room id, never in "
        "localStorage or the URL, never logged), use it to fetch a fresh single-use lobby token via DxxBrowser.authenticate on "
        "return, and drop it on a 403/bad password or when the room closes (then fall back to the normal prompt). A gateway-side "
        "alternative (a member rejoin token) is acceptable if simpler and equally safe. Explain the choice in the summary.\n"
        "4. If the room is gone (404) or the gateway refuses the lobby socket (ban, full lobby, etc.), the player ends up in the "
        "server browser with the existing toast. Never loop between lobby and browser.\n"
        "5. Tests: extend gateway/web/play_join_test.js (mocked DOM) with: non-host abort from a live gateway room -> "
        "matchLobbyUrl; non-host on a static server -> server browser; host behavior unchanged; non-host of a passworded room "
        "re-enters the lobby with no password prompt, and the prompt returns after a 403. Each new test must fail with the fix reverted.\n\n"
        "RULES: follow AGENTS.md. Silent, headless verification only (mocked-DOM Node tests, Go tests; any browser run is headless "
        "Chromium with --mute-audio and pointer-lock/fullscreen stubbed). No C++/WASM/engine changes are needed: do not touch "
        "common/, similar/, d1x-rebirth/, d2x-rebirth/. Do not commit. CONCURRENT WORK: the user may be smoke testing and editing "
        "files at the same time; never revert or reformat changes you did not make. Reviewer: judge only this task's changes."
    ),
    "depends_on": ["P7-15"],
    "target_files": [
        "gateway/web/play/shell.js",
        "gateway/web/play/browser.js",
        "gateway/web/play_join_test.js",
        "gateway/internal/registry/registry.go",
        "gateway/internal/registry/registry_test.go",
        "gateway/internal/rooms/rooms.go",
        "gateway/internal/rooms/lobby.go",
    ],
    "acceptance_criteria": [
        "A non-host player who aborts a live gateway-room match lands in that room's lobby window (read-only match-in-progress mode with Rejoin), which turns into the post-game lobby when the match ends.",
        "A non-host player whose single-session match ends normally also lands in the room's lobby (post-game), not the server browser.",
        "Players of statically configured servers still return to the server browser; host behavior is unchanged.",
        "GET /api/servers and /api/servers/{id} mark gateway rooms (staging, live, post-game, including unlisted) and never static servers, covered by Go tests.",
        "A non-host of a password-protected room re-enters its lobby in the same tab without retyping the password; the password is kept only in tab-scoped sessionStorage (or replaced by a gateway rejoin token), and a refusal falls back to the prompt.",
        "A closed room or refused lobby socket ends in the server browser with a toast, with no redirect loop.",
        "New mocked-DOM regressions in play_join_test.js fail with the fix reverted; all listed verification commands pass; no engine/C++ files changed; nothing committed.",
    ],
    "verification_commands": [
        "cd gateway && go test -race -count=1 ./internal/registry/ ./internal/rooms/ ./internal/webshell/ ./cmd/dxx-gateway/",
        "cd gateway && go build ./cmd/dxx-gateway",
        "node gateway/web/zip_test.js && node gateway/web/play_test.js && node gateway/web/play_shell_test.js && node gateway/web/play_join_test.js && node gateway/web/render_test.js",
        "git diff --name-only -- common similar d1x-rebirth d2x-rebirth contrib SConstruct",
    ],
    "model_recommendations": {
        "implementor": "competent",
        "reviewer": "competent",
        "rationale": "Well-scoped client exit-path change plus a small listing flag; run with --reviewer-model opus for an Opus medium review.",
    },
    "max_attempts": 3,
    "status": "pending",
    "attempts": 0,
    "history": [],
}
# Keep any extra keys P7-21 carries with neutral defaults.
for k, v in p721.items():
    if k not in task:
        task[k] = 0 if isinstance(v, (int, float)) and not isinstance(v, bool) else (None if not isinstance(v, (list, dict)) else type(v)())
q["tasks"].append(task)
with open(path, "w", encoding="utf-8", newline="\n") as f:
    json.dump(q, f, indent=2, ensure_ascii=False)
    f.write("\n")
print("added P7-22; extra keys:", [k for k in p721 if k not in task or k in ("total_duration_sec", "blocked_reason")])
