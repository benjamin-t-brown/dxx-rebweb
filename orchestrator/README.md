# Facilitator Task-Queue Orchestrator

Runs the structured **Implementor → Reviewer** delivery loop for `dxx-rebirth-dedicated` over [`queue.json`](queue.json).

## Roles & Rules
- **Facilitator**: Maintains `queue.json` / `backlog.json` (feature/bugfix definitions, dependencies, acceptance criteria, verification commands, and `smart` / `competent` model recommendations), runs diagnostics/verification, and dispatches work via `run_queue.py`. **The Facilitator MUST NOT edit primary source code (`common/`, `similar/`, `d1x-rebirth/`, `d2x-rebirth/`, `contrib/`, `gateway/`, `SConstruct`, etc.) directly — all source changes must be queued into `queue.json` and executed through the Implementor → Reviewer loop** (see [`../AGENTS.md`](../AGENTS.md)).
- **Implementor Agent**: Implements the task, runs verification commands, and returns a structured JSON status (`DONE`, `FAILED`, or `BLOCKED`).
- **Reviewer Agent**: Independently inspects the diff, verifies acceptance criteria and tests without editing source files, and returns `APPROVE`, `REQUEST_CHANGES`, or `BLOCKED`.
- **Retries & Blocking**:
  - Up to **3 attempts** (`max_attempts: 3`) per task. Reviewer feedback and failure details are passed into the next attempt automatically.
  - Exhausting 3 attempts transitions the task to `blocked`, and `--loop` stops immediately by default (pass `--continue-on-blocked` to keep running unrelated ready tasks).
  - Returning `BLOCKED` from either agent immediately transitions the task to `blocked` (e.g., missing external tool/credential/environment blocker) without wasting retries.
  - Dependent tasks wait automatically while upstream dependencies are incomplete or `blocked`.
- **Silent Headless Verification / No Desktop Hijacking**: By default, orchestrator runs disable live desktop Computer Use tools (e.g., Codex's `unified-computer-use`, `browser`, and `node_repl` MCP server), set `SDL_AUDIODRIVER=dummy` in child environments, and instruct all runners that automated testing must be completely invisible and silent on the user's desktop (headless browser with `--mute-audio`, mocked-DOM Node harness, `SDL_VIDEODRIVER=dummy` / `SDL_AUDIODRIVER=dummy`, or CLI/unit tests only). Pass `--allow-computer-use` only when intentionally running unattended desktop automation.

## Speed: Checks, Review Lanes & Narrow Verification
Most of a task's time used to go to repeat rounds and to both agents re-running the full checks. The loop now works like this:
- **Orchestrator-run checks.** After the implementor reports `DONE`, `run_queue.py` runs the task's `verification_commands` itself, once, in order, through Git Bash with `pipefail`, using the same MSYS2/emsdk environment as the agents. The log is in `runs/<task>/attempt_<n>/verify.log`. A failing command sends the attempt straight back to the implementor with the output tail, and **no reviewer run is spent**. The reviewer is told the checks passed and not to re-run them. Use `--no-verify` to turn this off and `--verify-timeout` to change the per-command timeout.
- **Review lanes:** set the optional per-task `"review"` field.
  - `"full"` (default): normal review.
  - `"light"`: the reviewer reads the diff against the acceptance criteria and runs no builds or tests.
  - `"none"` (quick lane): approved when the orchestrator checks pass and every new change is inside `target_files`. Otherwise it falls back to a light review.
- **Minor findings never block.** A `REQUEST_CHANGES` whose acceptance checks all passed and whose issues are all `minor` is recorded as an approval with follow-ups (`downgraded_from`).
- **`fast` tier:** low-effort models for trivial edits. Pair it with `"review": "none"`.

Facilitator authoring rules for fast tasks:
- Keep `verification_commands` narrow: only the suites the change can break. For example, `node gateway/web/play_shell_test.js` for a markup tweak, not `go test -race ./...` plus scons builds.
- Don't use commands that always pass, such as `git diff --name-only`, as checks.
- Point at exact files and lines, and keep one concern per task.

## Model Tiers (`models.json`)
- **`smart`**: High-reasoning models (`Claude Opus 5.5`, `Google Gemini 4 Neon`) — used for netcode security, protocol v17, 6DOF predictive smoothing, WebGL shaders, WebRTC, and security reviews.
- **`competent`**: Fast, capable models (`Claude Sonnet 5.5`, `OpenAI Sol 6.2`, `Google Gemini 4 Hydrogen`) — used for surgical fixes, build wiring, UI shells, and standard APIs.

Edit [`models.json`](models.json) to adjust exact model slugs per CLI (`agy`, `claude`, `codex`, `opencode`) or customize `mixed_defaults`.

## Quick Usage

```powershell
# Inspect active queue (Phase 1) and future backlog (Phases 2-5)
python orchestrator/run_queue.py status
python orchestrator/run_queue.py backlog
python orchestrator/run_queue.py validate

# Promote the next phase from backlog.json into queue.json when ready
python orchestrator/run_queue.py promote --phase "Phase 2"

# Preview the next runnable task & exact CLI commands
python orchestrator/run_queue.py next --runner agy
python orchestrator/run_queue.py next --runner claude
python orchestrator/run_queue.py next --runner codex
python orchestrator/run_queue.py next --runner opencode

# Dry-run one task without invoking agents
python orchestrator/run_queue.py run --runner agy --dry-run

# Run a single task with agy (alias 'agv' also works)
python orchestrator/run_queue.py run --runner agy --task P1-01

# Loop continuously through all ready tasks (auto-committing each approved task)
python orchestrator/run_queue.py run --runner agy --loop --auto-commit

# Mix models/providers across tiers (uses models.json mixed_defaults)
python orchestrator/run_queue.py run --runner mixed --loop

# Cross-CLI review (e.g. Codex implements, Claude reviews)
python orchestrator/run_queue.py run --implementor-runner codex --reviewer-runner claude --loop

# Override exact models on the fly
python orchestrator/run_queue.py run --runner agy --smart-model claude-opus-5-5-high --competent-model claude-sonnet-5-5-medium
python orchestrator/run_queue.py run --runner opencode --smart-model openai/gpt-6.2-sol --competent-model opencode/big-pickle

# Unblock a task after fixing an external blocker (gives 3 fresh attempts)
python orchestrator/run_queue.py unblock P1-01 --reset-attempts --note "Fixed emsdk PATH"

# Manually mark a task blocked for product/external reasons
python orchestrator/run_queue.py block P5-02 --reason "Waiting on Linux Docker host"
```

## Logs & Artifacts
Every attempt saves prompts, raw stdout/stderr, and parsed JSON verdicts under `orchestrator/runs/<task_id>/attempt_<n>/` (git-ignored).
