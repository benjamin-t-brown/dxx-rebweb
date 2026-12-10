"""Facilitator helper: append task P7-23 to a queue file (default orchestrator/queue.json).

Run only while no `run_queue.py run` is active (the runner rewrites queue.json from memory).
  python scratch/add_p723.py orchestrator/queue.json
"""
import json, sys
path = sys.argv[1] if len(sys.argv) > 1 else "orchestrator/queue.json"
with open(path, encoding="utf-8") as f:
    q = json.load(f)
if any(t["id"] == "P7-23" for t in q["tasks"]):
    sys.exit("P7-23 already exists")
ref = next(t for t in q["tasks"] if t["id"] == "P7-21")
deps = ["P7-22"] if any(t["id"] == "P7-22" for t in q["tasks"]) else ["P7-15"]

task = {
    "id": "P7-23",
    "phase": ref["phase"],
    "title": "Restore the Live Lobby <-> In-Game Chat Bridge, Add Per-Room Chat History on Lobby Load and Timestamp Every Chat Line",
    "description": (
        "SMOKE-TEST BUG + FEATURE (user, 2026-12-09):\n"
        "(a) While a gateway room's match is live, chat typed in the room's lobby window must appear in the game's HUD chat, and chat typed in the game must appear in the lobby window.\n"
        "(b) When a lobby window loads (first open, return from a match, page reload, Rejoin and back), it shows the room's whole chat history, scrolled to the latest line.\n"
        "(c) Every chat line in the lobby window shows a timestamp.\n\n"
        "ROOT CAUSE of (a) (facilitator investigation): REGRESSION from a4d98c9b1 (single-session lifecycle, P7-17/19/20). P7-05 (42bfe1479) built the bridge in "
        "gateway/internal/rooms/lobby.go: forwardLobbyChat called the engine RPC `lobby_say` {callsign, text} so a lobby line shows in the HUD as "
        "'[Lobby] <callsign>: ...', and relayIngameChat polled the engine RPC `chat_feed` {since} and broadcast new lines to lobby members with badge 'Game'. "
        "a4d98c9b1 deleted both (see `git show a4d98c9b1 -- gateway/internal/rooms/lobby.go`, and `git show 42bfe1479:gateway/internal/rooms/lobby.go` ~lines 540-620 for the old code). "
        "Today Manager.chat (lobby.go ~614) only sends to lobby members, although its comment still claims it forwards to the match. "
        "The ENGINE SIDE STILL WORKS and needs no change: common/main/admin_rpc.h `lobby_say` and `chat_feed` (chat_log ring of 64 lines, per-process `seq`, "
        "reply {seq, messages:[{seq, from, text}]}), similar/main/admin_rpc.cpp dedicated_chat_observe pushes pilot chat (flood-guarded) and lobby_say posts a HUD notice; "
        "both are covered by common/unittest/admin_rpc.cpp. The old design relayed only between rounds; in the single-session design the lobby window is open WHILE the "
        "match runs (read-only 'match in progress' mode), so the bridge must run for the whole time the room's engine is live.\n"
        "(b)/(c) never existed: the gateway keeps no chat log, chat frames carry no time, and shell.js clears #lb-chat-log when a lobby window opens (~line 2023) and appendChat (~2300) renders 'from: text' with an optional badge.\n\n"
        "REQUIRED:\n"
        "1. Gateway chat log per room: a bounded ring (e.g. 200 lines) owned by the room, NOT by one lobby or one engine process, so it survives pre-game -> live -> post-game -> next match "
        "(fresh process) for the room's lifetime and is dropped when the room is removed. Entry: {ts (gateway time, unix ms, from deps.Now so tests are deterministic), from, text, badge ('' for lobby chat, 'Game' for in-game chat, keep any existing badges)}. "
        "Text and callsigns stay sanitized with cleanChat; history is only sent over an accepted lobby socket (same auth, password, ban and login checks as today), never over HTTP listings.\n"
        "2. On lobby join, after seating, send the member the history in one frame (e.g. {type:'chat_history', messages:[...]}) before live chat frames, so there are no gaps or duplicates. Every live 'chat' frame gains `ts`.\n"
        "3. Lobby -> game: while the room's engine is live, Manager.chat also forwards the line to the engine with `lobby_say` (async, short timeout, never holding m.mu across the RPC, errors logged and dropped). A lobby line is shown exactly once in the HUD and once in the lobby.\n"
        "4. Game -> lobby: while the engine is live, poll `chat_feed` (about 1 s; one poller per engine process, started when the engine goes live and stopped on exit/endSession/room removal, no goroutine leak). "
        "Track `since` per process (seq restarts at 0 in each fresh process; on first poll of a new process take only lines after the current seq or document why backfill is safe). Append each new line to the room log with badge 'Game' and broadcast it. "
        "Lobby_say lines must NOT come back through chat_feed as duplicates (dedicated_chat_observe is pilot chat only; confirm and add a regression test with a fake RPC that would expose an echo).\n"
        "5. shell.js / shell.css: render 'chat_history' on load (replace, not append to, the log), then scroll #lb-chat-log to the bottom. Each line shows a local-time timestamp (e.g. HH:MM, full date/time in a title tooltip), then the badge, then 'from: text'. "
        "Use textContent only (no innerHTML with chat data). Auto-scroll on new lines only when the user is already at (or near) the bottom, so reading back is not interrupted; history load always lands on the latest line. Keep the existing VT323/Descent styling.\n"
        "6. Do not change the engine, the HUD format, or the rate limits (chatBurst/chatWindow, engine chat_budgets).\n"
        "7. Tests: Go tests with a fake RPC endpoint for: lobby line forwarded via lobby_say only while live; chat_feed lines broadcast with badge 'Game' and ts; per-process seq reset after a fresh process; no echo; history delivered on join in order with ts, bounded, kept across a match ending and a new process starting, gone when the room is removed; poller stops on exit (race detector clean). "
        "Mocked-DOM tests in play_join_test.js (or play_shell_test.js) for: history replaces the log and scrolls to the latest line; timestamps rendered; chat text rendered as text, not HTML. Each new test must fail with its fix reverted.\n\n"
        "RULES: follow AGENTS.md. Silent, headless verification only (Go tests, mocked-DOM Node tests; any engine run uses the d1x/d2x-dedicated headless binaries with SDL_VIDEODRIVER=dummy and SDL_AUDIODRIVER=dummy; any browser run is headless Chromium with --mute-audio and pointer-lock/fullscreen stubbed). "
        "No changes under common/, similar/, d1x-rebirth/, d2x-rebirth/. Do not commit. CONCURRENT WORK: the user may be smoke testing and editing files at the same time; never revert or reformat changes you did not make. Reviewer: judge only this task's changes."
    ),
    "depends_on": deps,
    "target_files": [
        "gateway/internal/rooms/lobby.go",
        "gateway/internal/rooms/rooms.go",
        "gateway/internal/rooms/postgame_test.go",
        "gateway/internal/rooms/regress_test.go",
        "gateway/web/play/shell.js",
        "gateway/web/play/shell.css",
        "gateway/web/play_join_test.js",
        "gateway/web/play_shell_test.js",
    ],
    "acceptance_criteria": [
        "While a room's match is live, a lobby chat line appears once in the game HUD as '[Lobby] <callsign>: ...' and once in the lobby; an in-game chat line appears once in the lobby with a 'Game' badge.",
        "The bridge runs for the whole live period of every engine process of the room (including a fresh process for the next match) and stops cleanly on exit; go test -race is clean.",
        "Opening or reopening a lobby window shows the room's full (bounded) chat history in order, scrolled to the latest line; the history persists across match end and the next match and is dropped with the room.",
        "Every chat line in the lobby window shows a timestamp; chat data is rendered with textContent only.",
        "History is only sent over an accepted lobby socket; no engine/C++ files changed; rate limits unchanged.",
        "New Go and mocked-DOM regressions fail with their fixes reverted; all listed verification commands pass; nothing committed.",
    ],
    "verification_commands": [
        "cd gateway && go test -race -count=1 ./internal/rooms/ ./internal/registry/ ./internal/webshell/ ./cmd/dxx-gateway/",
        "cd gateway && go build ./cmd/dxx-gateway",
        "node gateway/web/zip_test.js && node gateway/web/play_test.js && node gateway/web/play_shell_test.js && node gateway/web/play_join_test.js && node gateway/web/render_test.js",
        "git diff --name-only -- common similar d1x-rebirth d2x-rebirth contrib SConstruct",
    ],
    "model_recommendations": {
        "implementor": "competent",
        "reviewer": "competent",
        "rationale": "Restores known code paths plus a bounded log and UI rendering; run with --reviewer-model opus for an Opus medium review.",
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
print("added P7-23 depending on", deps)
