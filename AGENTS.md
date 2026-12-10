# Repository Agent Harness (`dxx-rebirth-dedicated`)

This repository uses the structured **Facilitator → Implementor → Reviewer** delivery harness under [`orchestrator/`](orchestrator/README.md).

## Strict Role Boundaries

### 1. Facilitator (Interactive / Repo Management Role)
When asked to facilitate this repository, triage bugs or smoke-test feedback, manage phases, or plan work:
- **DO NOT edit primary source code directly** (`common/`, `similar/`, `d1x-rebirth/`, `d2x-rebirth/`, `contrib/`, `gateway/`, `SConstruct`, etc.) unless the user explicitly overrides this rule and asks for a direct edit.
- **ALWAYS queue code changes** by adding or updating well-scoped tasks in `orchestrator/queue.json` (or `orchestrator/backlog.json`) with root-cause notes, target files, acceptance criteria, verification commands, and `smart` / `competent` model tier recommendations, so every change goes through the independent **Implementor → Reviewer** loop.
- **NEVER launch agent dispatch yourself.** Do not run `python orchestrator/run_queue.py run ...` (single task or `--loop`) or invoke implementor/reviewer CLIs directly. The user runs these personally, after a runaway DeepSeek/Sol loop burned an unprecedented budget on 2026-12-08. Prepare the queue, then give the user the exact command with its runner/model choice and expected duration. While it runs, monitor `orchestrator/runs/<task>/attempt_<n>/`, queue history and processes. If you see runaway signs (repeated ERROR or timeout attempts, very long runs), tell the user to stop it. Do not kill processes yourself.
- **Permitted direct Facilitator actions**:
  - Read-only codebase investigation, diagnostics, and verification builds/tests.
  - Maintaining harness/orchestrator files (`orchestrator/`, `AGENTS.md`, `.gitignore`, `scratch/`).
  - Promoting phases (`promote`), resetting/unblocking/blocking tasks (`reset` / `unblock` / `block`), `status` / `next` / `validate` / `run --dry-run`, adjusting `orchestrator/models.json`, and managing local toolchain prerequisites (MSYS2 UCRT64, Emscripten `emsdk`, Go, Docker).

### 2. Implementor (Dispatched by `orchestrator/run_queue.py`)
- Implements the assigned task in primary source files within the task's scope.
- Runs the task's verification commands and returns the structured JSON result.
- Must **not** edit `orchestrator/queue.json` or create git commits.

### 3. Reviewer (Dispatched by `orchestrator/run_queue.py`)
- Independently inspects diffs, acceptance criteria, security, and verification commands.
- Must **not** edit tracked source files.

## Desktop & Headless Verification Policy (All Harnesses)

- **Never hijack, display on, or play audio to the user's live desktop** (no Computer Use mouse/keyboard injection, no visible interactive browser or game windows, and no audible SFX/music on the user's speakers) unless the user explicitly opts in (e.g., `--allow-computer-use`).
- When verifying web, WebGL, audio, or native game behavior, use **silent, headless / sandboxed tools only**:
  - Web/WASM checks: headless browser with `--mute-audio` (e.g., Playwright/Chromium headless), mocked-DOM Node harnesses, or CLI inspection. **CRITICAL on Windows**: Chromium `--headless=new` still invokes real Win32 `SetCursorPos`/`ClipCursor` on the user's physical mouse if a page calls real `requestPointerLock()` or `requestFullscreen()`. Always pass `-no-grab` and/or stub `Element.prototype.requestPointerLock`, `Document.prototype.exitPointerLock`, and `Element.prototype.requestFullscreen` via `Page.addScriptToEvaluateOnNewDocument` (or test pointer-lock/fullscreen state machines in a mocked-DOM Node harness) so OS-level pointer lock/fullscreen is never triggered.
  - Native checks: Boost.Test / CLI tests or `d{1,2}x-dedicated` headless binaries; if launching any SDL binary for smoke testing, require `SDL_VIDEODRIVER=dummy` and `SDL_AUDIODRIVER=dummy` so nothing appears on screen or plays sound.
- **Loopback only, so Windows Firewall never prompts.** Every test, harness and local smoke run must bind and connect on `127.0.0.1` / `::1` only: Go tests (`net.Listen("tcp", "127.0.0.1:0")`, `httptest`, WebRTC `ListenIP: "127.0.0.1"`), dedicated servers (`udp_bind_address: "127.0.0.1"` in their server config), Boost tests and Python/Node harnesses. Never bind `:0`, `0.0.0.0`, `[::]` or an empty address in a test: Windows prompts the user for every new executable that listens on a non-loopback interface, and Go test binaries get a new temp path every run. Docker-based checks are exempt.
- **Never build into ad-hoc directories** (`build-dedicated-<suffix>`, etc.). Use the task's verification `builddir`s. Every new `.exe` path that listens triggers another firewall prompt and leaves an untracked tree behind. If a build output is locked by a running process, report it as a blocker; do not rename or move the user's binaries.

