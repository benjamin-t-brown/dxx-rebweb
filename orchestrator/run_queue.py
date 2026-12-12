#!/usr/bin/env python3
"""Facilitator task-queue runner for dxx-rebirth-dedicated.

Runs a structured Implementor -> Reviewer loop over orchestrator/queue.json using
agy (alias: agv), claude, codex, or mixed runners, mapping each task's
'smart' / 'competent' model tier recommendations via orchestrator/models.json.

Retry & blocking rules:
- Each task runs up to `max_attempts` (default: 3) attempts.
- On Implementor failure or Reviewer REQUEST_CHANGES, feedback is fed into the
  next attempt until approved or `max_attempts` is exhausted (-> `blocked`).
- Either agent may return `BLOCKED` immediately (external/env/spec blocker),
  transitioning the task directly to `blocked` without wasting retries.
- Tasks with unsatisfied or blocked dependencies are not scheduled.
"""

from __future__ import annotations

import argparse
import ctypes
import dataclasses
import datetime as dt
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Callable

ORCH_DIR = Path(__file__).resolve().parent
REPO_ROOT = ORCH_DIR.parent
DEFAULT_QUEUE_PATH = ORCH_DIR / "queue.json"
DEFAULT_BACKLOG_PATH = ORCH_DIR / "backlog.json"
EFFORT_LEVELS = ("low", "medium", "high", "xhigh", "max")
DEFAULT_MODELS_PATH = ORCH_DIR / "models.json"
SCHEMAS_DIR = ORCH_DIR / "schemas"
RUNS_DIR = ORCH_DIR / "runs"

IMPLEMENTOR_SCHEMA_PATH = SCHEMAS_DIR / "implementor_result.schema.json"
REVIEWER_SCHEMA_PATH = SCHEMAS_DIR / "reviewer_result.schema.json"

RUNNER_ALIASES = {
    "agy": "agy",
    "agv": "agy",
    "claude": "claude",
    "codex": "codex",
    "opencode": "opencode",
    "oc": "opencode",
    "mixed": "mixed",
}

# ANSI color support (auto-enabled on TTYs; overridable with --color / NO_COLOR / FORCE_COLOR)
ANSI_RESET = "\x1b[0m"
ANSI_BOLD = "\x1b[1m"
ANSI_DIM = "\x1b[90m"
ANSI_RED = "\x1b[1;31m"
ANSI_GREEN = "\x1b[1;32m"
ANSI_YELLOW = "\x1b[1;33m"
ANSI_BLUE = "\x1b[1;34m"
ANSI_MAGENTA = "\x1b[1;35m"
ANSI_CYAN = "\x1b[1;36m"

_COLOR_ENABLED: bool = False


def _enable_windows_ansi() -> None:
    if os.name != "nt":
        return
    try:
        kernel32 = ctypes.windll.kernel32
        for handle_id in (-11, -12):  # STD_OUTPUT_HANDLE, STD_ERROR_HANDLE
            handle = kernel32.GetStdHandle(handle_id)
            mode = ctypes.c_uint32()
            if kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
                kernel32.SetConsoleMode(handle, mode.value | 0x0004)  # ENABLE_VIRTUAL_TERMINAL_PROCESSING
    except Exception:
        pass


def configure_color(mode: str = "auto") -> bool:
    global _COLOR_ENABLED
    if mode == "always":
        _enable_windows_ansi()
        _COLOR_ENABLED = True
    elif mode == "never" or os.environ.get("NO_COLOR") is not None:
        _COLOR_ENABLED = False
    else:
        if os.environ.get("FORCE_COLOR"):
            _enable_windows_ansi()
            _COLOR_ENABLED = True
        else:
            _enable_windows_ansi()
            _COLOR_ENABLED = bool(sys.stdout.isatty())
    return _COLOR_ENABLED


def paint(text: str, color: str) -> str:
    if not _COLOR_ENABLED or not color:
        return text
    return f"{color}{text}{ANSI_RESET}"


def color_for_status(status: str) -> str:
    key = status.strip().lower()
    if key in ("done", "approve", "approved", "ok", "pass", "passed"):
        return ANSI_GREEN
    if key in ("in_progress", "in_review", "attempting", "reviewing", "running", "ready"):
        return ANSI_CYAN
    if key in ("failed", "request_changes", "retry", "retrying", "warning"):
        return ANSI_YELLOW
    if key in ("blocked", "dep-blocked", "error", "timeout"):
        return ANSI_RED
    if key in ("pending",):
        return ANSI_DIM
    return ""


def format_status_badge(label: str, width: int = 0) -> str:
    padded = f"{label:<{width}}" if width > 0 else label
    return paint(padded, color_for_status(label))


def print_queue_snapshot(queue_data: dict[str, Any], header: str | None = None) -> None:
    tasks = queue_data["tasks"]
    by_id = {t["id"]: t for t in tasks}
    counts = {"done": 0, "ready": 0, "pending": 0, "active": 0, "blocked": 0}
    parts: list[str] = []
    for t in tasks:
        st = t["status"]
        ready, _, blocked_deps = task_dependency_state(t, by_id)
        if st == "done":
            counts["done"] += 1
            lbl = "done"
        elif st == "blocked":
            counts["blocked"] += 1
            lbl = "blocked"
        elif st in ("in_progress", "in_review"):
            counts["active"] += 1
            lbl = st
        elif st == "pending" and blocked_deps:
            counts["pending"] += 1
            lbl = "dep-blocked"
        elif st == "pending" and ready:
            counts["ready"] += 1
            counts["pending"] += 1
            lbl = "ready"
        else:
            counts["pending"] += 1
            lbl = "pending"
        parts.append(f"{t['id']}={format_status_badge(lbl)}")

    prefix = f"{paint(header, ANSI_BOLD)} " if header else ""
    done_txt = f"done={counts['done']}/{len(tasks)}"
    active_txt = f"active={counts['active']}"
    ready_txt = f"ready={counts['ready']}"
    blocked_txt = f"blocked={counts['blocked']}"
    summary = (
        f"{paint(done_txt, ANSI_GREEN)} "
        f"{paint(active_txt, ANSI_CYAN)} "
        f"{paint(ready_txt, ANSI_CYAN)} "
        f"{paint(blocked_txt, ANSI_RED if counts['blocked'] else ANSI_DIM)}"
    )
    print(f"{prefix}[QUEUE {summary}] " + "  ".join(parts))


def utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def format_duration(seconds: float) -> str:
    secs = max(0.0, float(seconds))
    if secs < 60.0:
        return f"{secs:.1f}s"
    total_int = int(round(secs))
    hours, rem = divmod(total_int, 3600)
    minutes, sec = divmod(rem, 60)
    if hours > 0:
        return f"{hours}h {minutes:02d}m {sec:02d}s"
    return f"{minutes}m {sec:02d}s"


def task_elapsed_seconds(task: dict[str, Any]) -> float:
    stored = task.get("total_duration_sec")
    if isinstance(stored, (int, float)) and stored > 0:
        return float(stored)
    total = 0.0
    for entry in task.get("history") or []:
        for role in ("implementor", "reviewer"):
            r = entry.get(role) or {}
            d = r.get("duration_sec")
            if isinstance(d, (int, float)):
                total += float(d)
    return total


def load_json(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(path.suffix + ".tmp")
    with tmp_path.open("w", encoding="utf-8", newline="\n") as fh:
        json.dump(data, fh, indent=2, ensure_ascii=False)
        fh.write("\n")
    os.replace(tmp_path, path)


def normalize_runner_name(name: str) -> str:
    key = name.strip().lower()
    if key not in RUNNER_ALIASES:
        valid = ", ".join(sorted(RUNNER_ALIASES))
        raise ValueError(f"Unknown runner '{name}'. Valid choices: {valid}")
    return RUNNER_ALIASES[key]


@dataclasses.dataclass
class ResolvedModel:
    runner: str
    executable: str
    tier: str
    model: str
    effort: str | None = None
    config_overrides: list[str] = dataclasses.field(default_factory=list)


def resolve_model(
    models_cfg: dict[str, Any],
    runner_choice: str,
    tier: str,
    smart_override: str | None = None,
    competent_override: str | None = None,
    role_override: str | None = None,
    effort_override: str | None = None,
) -> ResolvedModel:
    """role_override (--implementor-model / --reviewer-model) wins for every tier; the
    tier overrides only touch their own tier.  effort_override (--implementor-effort /
    --reviewer-effort) replaces the tier's effort, including codex's model_reasoning_effort."""
    runner_norm = normalize_runner_name(runner_choice)
    known = set(models_cfg.get("tiers", {})) or {"smart", "competent"}
    if tier not in known:
        raise ValueError(f"Unknown model tier '{tier}'; expected one of {sorted(known)}.")

    if runner_norm == "mixed":
        mixed = models_cfg.get("mixed_defaults", {}).get(tier)
        if not mixed:
            raise ValueError(f"models.json missing mixed_defaults.{tier}")
        actual_runner = normalize_runner_name(mixed["runner"])
        runner_cfg = models_cfg["runners"][actual_runner]
        tier_cfg = runner_cfg["tiers"][tier]
        model = mixed.get("model") or tier_cfg["model"]
    else:
        actual_runner = runner_norm
        runner_cfg = models_cfg["runners"][actual_runner]
        tier_cfg = runner_cfg["tiers"][tier]
        model = tier_cfg["model"]

    if role_override:
        model = role_override
    elif tier == "smart" and smart_override:
        model = smart_override
    elif tier == "competent" and competent_override:
        model = competent_override

    effort = tier_cfg.get("effort")
    config_overrides = list(tier_cfg.get("config_overrides", []))
    if effort_override:
        effort = effort_override
        config_overrides = [o for o in config_overrides if not o.startswith("model_reasoning_effort=")]
        if actual_runner == "codex":
            config_overrides.append(f'model_reasoning_effort="{effort_override}"')

    return ResolvedModel(
        runner=actual_runner,
        executable=runner_cfg.get("executable", actual_runner),
        tier=tier,
        model=model,
        effort=effort,
        config_overrides=config_overrides,
    )


def build_cli_command(
    resolved: ResolvedModel,
    models_cfg: dict[str, Any],
    role: str,
    schema_path: Path,
    repo_root: Path,
    yolo: bool = False,
    codex_last_msg_path: Path | None = None,
    prompt_text: str | None = None,
    prompt_path: Path | None = None,
    allow_computer_use: bool = False,
) -> list[str]:
    """Build exact non-interactive CLI invocation for agy, claude, or codex."""
    if role not in ("implementor", "reviewer"):
        raise ValueError(f"Invalid role: {role}")

    runner_cfg = models_cfg["runners"][resolved.runner]
    extra_args = list(runner_cfg.get("extra_args", [])) + list(runner_cfg.get(f"{role}_extra_args", []))

    if resolved.runner == "agy":
        mode_key = f"{role}_mode"
        mode = runner_cfg.get(mode_key, "auto")
        cmd = [
            resolved.executable,
            "--model",
            resolved.model,
            "--mode",
            mode,
            "--output-format",
            "json",
            "--json-schema",
            str(schema_path),
        ]
        if resolved.effort:
            cmd.extend(["--effort", resolved.effort])
        if yolo:
            cmd.append("--dangerously-skip-permissions")
        cmd.extend(extra_args)
        # agy's --print takes the prompt string as its flag value (--print=<prompt>).
        # Keep well under Windows CreateProcessW's 32 KiB command-line limit.
        if prompt_text is None:
            agy_prompt = "<prompt>"
        elif len(prompt_text) > 16000 and prompt_path is not None:
            agy_prompt = (
                f"Read and strictly follow all instructions in {prompt_path}. "
                "Return only the required final JSON object matching the schema."
            )
        else:
            agy_prompt = prompt_text
        cmd.append(f"--print={agy_prompt}")
        return cmd

    if resolved.runner == "claude":
        perm_key = f"{role}_permission_mode"
        perm_mode = runner_cfg.get(perm_key, "auto")
        schema_obj = load_json(schema_path)
        schema_obj.pop("$schema", None)  # Claude's Ajv validator rejects draft 2020-12 $schema URI
        schema_inline = json.dumps(schema_obj, separators=(",", ":"))
        cmd = [
            resolved.executable,
            "-p",
            "--model",
            resolved.model,
            "--output-format",
            "json",
            "--json-schema",
            schema_inline,
            "--permission-mode",
            perm_mode,
        ]
        if resolved.effort:
            cmd.extend(["--effort", resolved.effort])
        if yolo:
            cmd.append("--dangerously-skip-permissions")
        cmd.extend(extra_args)
        return cmd

    if resolved.runner == "codex":
        sandbox_key = f"{role}_sandbox"
        sandbox = runner_cfg.get(sandbox_key, "workspace-write")
        cmd = [
            resolved.executable,
            "exec",
            "-C",
            str(repo_root),
            "-m",
            resolved.model,
            "--output-schema",
            str(schema_path),
            "--color",
            "never",
        ]
        if codex_last_msg_path is not None:
            cmd.extend(["-o", str(codex_last_msg_path)])
        if yolo:
            cmd.append("--dangerously-bypass-approvals-and-sandbox")
        elif sandbox == "workspace-write":
            # --approve-for-me implies workspace-write and conflicts with --sandbox
            cmd.append("--approve-for-me")
        else:
            cmd.extend(["--sandbox", sandbox])
        for override in resolved.config_overrides:
            cmd.extend(["-c", override])
        if not allow_computer_use:
            for override in runner_cfg.get("no_computer_use_config_overrides") or []:
                cmd.extend(["-c", str(override)])
        cmd.extend(extra_args)
        cmd.append("-")  # read prompt from stdin
        return cmd

    if resolved.runner == "opencode":
        cmd = [
            resolved.executable,
            "run",
            "--model",
            resolved.model,
            "--format",
            "json",
        ]
        agent_name = runner_cfg.get(f"{role}_agent")
        if agent_name:
            cmd.extend(["--agent", str(agent_name)])
        if runner_cfg.get("archived", True):
            cmd.append("--archived")
        if yolo or runner_cfg.get(f"{role}_auto", True):
            cmd.append("--auto")
        cmd.extend(extra_args)
        return cmd

    raise ValueError(f"Unsupported runner '{resolved.runner}'")


def _unwrap_candidate(obj: Any, required_keys: set[str], depth: int = 0) -> dict[str, Any] | None:
    if depth > 6:
        return None
    if isinstance(obj, dict):
        if required_keys.issubset(obj.keys()):
            return obj
        for wrapper_key in (
            "structured_output",
            "result",
            "response",
            "output",
            "final_response",
            "text",
            "part",
            "content",
            "message",
            "data",
        ):
            if wrapper_key in obj:
                found = _unwrap_candidate(obj[wrapper_key], required_keys, depth + 1)
                if found is not None:
                    return found
        return None
    if isinstance(obj, str):
        text = obj.strip()
        if not text:
            return None
        try:
            parsed = json.loads(text)
            found = _unwrap_candidate(parsed, required_keys, depth + 1)
            if found is not None:
                return found
        except json.JSONDecodeError:
            pass
        return _scan_text_for_json(text, required_keys)
    if isinstance(obj, list):
        for item in reversed(obj):
            found = _unwrap_candidate(item, required_keys, depth + 1)
            if found is not None:
                return found
    return None


def _scan_text_for_json(text: str, required_keys: set[str]) -> dict[str, Any] | None:
    # 1. Check fenced ```json blocks first (preferring the last match).
    fenced = re.findall(r"```(?:json)?\s*(\{.*?\})\s*```", text, flags=re.DOTALL | re.IGNORECASE)
    for block in reversed(fenced):
        try:
            parsed = json.loads(block)
            found = _unwrap_candidate(parsed, required_keys)
            if found is not None:
                return found
        except json.JSONDecodeError:
            continue

    # 2. Try NDJSON lines (e.g. stream-json or jsonl).
    for line in reversed(text.splitlines()):
        stripped = line.strip()
        if not stripped.startswith("{"):
            continue
        try:
            parsed = json.loads(stripped)
            found = _unwrap_candidate(parsed, required_keys)
            if found is not None:
                return found
        except json.JSONDecodeError:
            continue

    # 3. Balanced-brace scan from the end of output.
    decoder = json.JSONDecoder()
    candidates: list[dict[str, Any]] = []
    idx = 0
    while idx < len(text):
        brace = text.find("{", idx)
        if brace == -1:
            break
        try:
            parsed, end = decoder.raw_decode(text, brace)
            found = _unwrap_candidate(parsed, required_keys)
            if found is not None:
                candidates.append(found)
            idx = end
        except json.JSONDecodeError:
            idx = brace + 1
    return candidates[-1] if candidates else None


def extract_structured_json(raw_text: str, required_keys: set[str]) -> dict[str, Any] | None:
    if not raw_text or not raw_text.strip():
        return None
    return _unwrap_candidate(raw_text, required_keys)


def validate_implementor_payload(payload: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    status = payload.get("status")
    if status not in ("DONE", "FAILED", "BLOCKED"):
        errors.append(f"Invalid implementor status: {status!r}")
    if not isinstance(payload.get("summary"), str):
        errors.append("Missing or non-string 'summary'")
    if status == "BLOCKED" and not payload.get("blocked_reason"):
        errors.append("status=='BLOCKED' requires non-empty 'blocked_reason'")
    return errors


def validate_reviewer_payload(payload: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    verdict = payload.get("verdict")
    if verdict not in ("APPROVE", "REQUEST_CHANGES", "BLOCKED"):
        errors.append(f"Invalid reviewer verdict: {verdict!r}")
    if not isinstance(payload.get("summary"), str):
        errors.append("Missing or non-string 'summary'")
    if verdict == "BLOCKED" and not payload.get("blocked_reason"):
        errors.append("verdict=='BLOCKED' requires non-empty 'blocked_reason'")
    return errors


def git_capture(repo_root: Path, args: list[str], timeout: int = 30) -> str:
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo_root), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
        )
        return proc.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def format_previous_attempts(task: dict[str, Any]) -> str:
    history = task.get("history") or []
    if not history:
        return "None (this is attempt 1)."
    lines: list[str] = []
    for entry in history:
        event = entry.get("event")
        if event == "facilitator_unblock":
            lines.append(f"### Facilitator Note ({entry.get('timestamp', '')})")
            if entry.get("note"):
                lines.append(f"- Unblocked: {entry['note']}")
            continue
        if event == "facilitator_block":
            lines.append(f"### Facilitator Block ({entry.get('timestamp', '')})")
            if entry.get("reason"):
                lines.append(f"- Blocked: {entry['reason']}")
            continue
        att = entry.get("attempt")
        lines.append(f"### Attempt {att} ({entry.get('started_at', '')})")
        impl = entry.get("implementor") or {}
        if impl:
            lines.append(f"- Implementor ({impl.get('runner')}/{impl.get('model')}): status={impl.get('status')}")
            if impl.get("summary"):
                lines.append(f"  Summary: {impl['summary']}")
            if impl.get("error"):
                lines.append(f"  Error: {impl['error']}")
        ver = entry.get("verification") or {}
        if ver and not ver.get("ok"):
            for res in ver.get("results") or []:
                if not res.get("passed"):
                    lines.append(f"- Orchestrator check FAILED: `{res.get('command')}` (exit {res.get('exit_code')}); the reviewer was skipped. Output tail:")
                    lines.append("```")
                    lines.append(res.get("tail") or "(no output)")
                    lines.append("```")
        rev = entry.get("reviewer") or {}
        if rev:
            lines.append(f"- Reviewer ({rev.get('runner')}/{rev.get('model')}): verdict={rev.get('verdict')}")
            if rev.get("summary"):
                lines.append(f"  Summary: {rev['summary']}")
            for issue in rev.get("issues") or []:
                lines.append(
                    f"  - [{issue.get('severity', 'major')}] {issue.get('file', '?')}: "
                    f"{issue.get('description', '')} -> Fix: {issue.get('required_fix', '')}"
                )
            for chk in rev.get("acceptance_checks") or []:
                if not chk.get("passed"):
                    lines.append(f"  - FAILED criterion: {chk.get('criterion')} ({chk.get('evidence', '')})")
            if rev.get("error"):
                lines.append(f"  Error: {rev['error']}")
    return "\n".join(lines)


# An agent's stray `find /` once ran for hours after its session ended, pinning a core.
BOUNDED_COMMANDS_RULE = (
    "**Keep every command bounded and clean up after yourself.** Search only inside the repository or a specific known "
    "directory: never `find /`, `find /c`, `find C:/`, `dir /s` on a drive root, or any other recursive search of the whole "
    "filesystem (to find a log or build output, look in the paths the code or task names). Give anything that could run "
    "long a timeout, and before you return, stop every process you started (servers, browsers, harnesses, background "
    "jobs) so nothing outlives your session."
)


def build_implementor_prompt(
    queue_data: dict[str, Any],
    task: dict[str, Any],
    attempt: int,
    max_attempts: int,
    *,
    allow_computer_use: bool = False,
) -> str:
    criteria_md = "\n".join(f"- {c}" for c in task["acceptance_criteria"])
    cmds_md = "\n".join(f"- `{c}`" for c in task["verification_commands"])
    files_md = "\n".join(f"- `{f}`" for f in task["target_files"])
    decisions_md = "\n".join(f"- **{k}**: {v}" for k, v in queue_data.get("locked_decisions", {}).items())
    prev_md = format_previous_attempts(task)

    return f"""You are the **Implementor Agent** for repository `{queue_data.get('project', 'dxx-rebirth-dedicated')}`.

## Locked Product Decisions
{decisions_md}

## Task Assignment: {task['id']} — {task['title']}
- **Phase**: {task['phase']}
- **Attempt**: {attempt} of {max_attempts}
- **Dependencies already completed**: {', '.join(task.get('depends_on') or []) or 'None'}

### Specification
{task['description']}

### Expected Target Files / Areas
{files_md}

### Acceptance Criteria (ALL must be satisfied)
{criteria_md}

### Required Verification Commands
{cmds_md}

### Previous Attempts & Reviewer Feedback
{prev_md}

## Implementor Rules
1. Implement the feature cleanly in the repository, staying focused on this task's scope and preserving both D1X and D2X builds unless explicitly scoped otherwise.
2. Run the verification commands (MSYS2 UCRT64 and Emscripten `emsdk` — `EMSDK`, `EM_CONFIG`, `EMSDK_PYTHON`, `EMSDK_NODE`, `PATH` — are pre-activated in your environment; if running emsdk in a separate shell, source `emsdk_env.sh` or `emsdk_env.ps1` with `MSYSTEM` unset on Windows) and fix any compiler warnings, test failures, or regressions before finishing. The orchestrator re-runs every verification command after you report DONE and sends any failure straight back to you, so make sure they pass first. Keep the change as small as the task allows.
3. Do NOT modify `orchestrator/queue.json` or commit to git (the orchestrator handles queue state and optional commits).
4. {("Computer use is explicitly permitted for this run." if allow_computer_use else "SILENT HEADLESS ONLY — NEVER TOUCH THE USER'S DESKTOP OR SPEAKERS: Do NOT use Computer Use, mouse/keyboard injection, visible browser/game windows, or play audio on the host. The user must never see or hear automated tests. Verify strictly via silent headless tools (headless browser with `--mute-audio`, mocked-DOM Node harness, unit tests, `d{1,2}x-dedicated`, or SDL with `SDL_VIDEODRIVER=dummy` and `SDL_AUDIODRIVER=dummy`). CRITICAL on Windows: Chromium `--headless=new` still calls Win32 `SetCursorPos`/`ClipCursor` on the user's real mouse if a page executes real `requestPointerLock()` or `requestFullscreen()` — ALWAYS pass `-no-grab` and/or stub `requestPointerLock`, `exitPointerLock`, and `requestFullscreen` via `Page.addScriptToEvaluateOnNewDocument` (or test pointer-lock/fullscreen in a mocked-DOM Node harness) so OS-level pointer lock/fullscreen is NEVER invoked.")}
5. If you encounter an unresolvable external blocker (missing required binary/credential/network asset or contradictory spec) that cannot be fixed by retrying, return `"status": "BLOCKED"` with a clear `"blocked_reason"`.
6. {BOUNDED_COMMANDS_RULE}
7. Your FINAL response MUST be a single valid JSON **instance** object (NOT a JSON Schema — do NOT include `$schema`, `title`, `type`, or `properties`). Output ONLY the JSON object with actual values, matching this exact structure:

```json
{{
  "status": "DONE",
  "summary": "Concise technical summary of changes made and verification results.",
  "files_changed": ["relative/path/to/file1.cpp"],
  "checks_run": [
    {{
      "command": "exact verification command run",
      "passed": true,
      "notes": "brief result summary"
    }}
  ],
  "blocked_reason": null
}}
```
- `status`: one of `"DONE"`, `"FAILED"`, or `"BLOCKED"`.
- `blocked_reason`: `null` unless `status == "BLOCKED"`, in which case a non-empty string explaining the external blocker.
- No extra fields and no prose outside the JSON object.
"""


def build_reviewer_prompt(
    queue_data: dict[str, Any],
    task: dict[str, Any],
    attempt: int,
    max_attempts: int,
    impl_result: dict[str, Any],
    git_status_text: str,
    git_diff_stat: str,
    *,
    allow_computer_use: bool = False,
    verify: VerifyResult | None = None,
    review_mode: str = "full",
) -> str:
    criteria_md = "\n".join(f"- {c}" for c in task["acceptance_criteria"])
    cmds_md = "\n".join(f"- `{c}`" for c in task["verification_commands"])
    decisions_md = "\n".join(f"- **{k}**: {v}" for k, v in queue_data.get("locked_decisions", {}).items())
    if verify is not None and verify.ok:
        verify_md = "\n".join(f"- PASS `{r['command']}` ({format_duration(r['duration_sec'])})" for r in verify.results)
        verify_md += f"\n\nThe orchestrator ran every verification command after the implementor finished and all passed (full log: `{verify.log_path}`)."
        run_rule = ("Do NOT re-run the verification commands: they already passed (see Orchestrator Verification). Spend your time on the diff and the "
                    "acceptance criteria. Run an extra targeted command only when you need evidence for a specific suspected defect.")
    else:
        verify_md = "(the orchestrator did not run the verification commands for this attempt)"
        run_rule = ("Run the verification commands (or confirm test/build output directly; MSYS2 UCRT64 and Emscripten `emsdk` are pre-activated "
                    "in your environment) so you have objective pass/fail evidence.")
    if review_mode == "light":
        run_rule = ("LIGHT REVIEW: read `git diff` and check each acceptance criterion against it. Do not run builds, tests or probes; "
                    "the orchestrator's checks cover that.")

    return f"""You are the **Independent Reviewer Agent** for repository `{queue_data.get('project', 'dxx-rebirth-dedicated')}`.

## Locked Product Decisions
{decisions_md}

## Task Under Review: {task['id']} — {task['title']}
- **Phase**: {task['phase']}
- **Attempt**: {attempt} of {max_attempts}

### Specification
{task['description']}

### Acceptance Criteria (verify EVERY item with concrete evidence)
{criteria_md}

### Verification Commands
{cmds_md}

### Implementor Report
```json
{json.dumps(impl_result, indent=2)}
```

### Current Working Tree Snapshot
`git status --short`:
```
{git_status_text or '(clean / git unavailable)'}
```

`git diff --stat`:
```
{git_diff_stat or '(no diff stat)'}
```

### Orchestrator Verification
{verify_md}

## Reviewer Rules
1. **DO NOT edit, fix, or modify any tracked source files.** Your role is strictly independent review and verification.
2. Inspect the actual changed files and `git diff` directly; verify security, bounds checks, memory safety, D1X & D2X parity, and adherence to every acceptance criterion.
3. {run_rule}
4. {("Computer use is explicitly permitted for this run." if allow_computer_use else "SILENT HEADLESS ONLY — NEVER TOUCH THE USER'S DESKTOP OR SPEAKERS: Do NOT use Computer Use, mouse/keyboard injection, visible browser/game windows, or play audio on the host. The user must never see or hear automated tests. Verify strictly via silent headless tools (headless browser with `--mute-audio`, mocked-DOM Node harness, unit tests, `d{1,2}x-dedicated`, or SDL with `SDL_VIDEODRIVER=dummy` and `SDL_AUDIODRIVER=dummy`). CRITICAL on Windows: Chromium `--headless=new` still calls Win32 `SetCursorPos`/`ClipCursor` on the user's real mouse if a page executes real `requestPointerLock()` or `requestFullscreen()` — ALWAYS pass `-no-grab` and/or stub `requestPointerLock`, `exitPointerLock`, and `requestFullscreen` via `Page.addScriptToEvaluateOnNewDocument` (or test pointer-lock/fullscreen in a mocked-DOM Node harness) so OS-level pointer lock/fullscreen is NEVER invoked.")}
5. Return `"verdict": "APPROVE"` when every acceptance criterion is met and you found no critical or major defect introduced by this change. Minor findings (style, naming, wording, optional hardening, extra tests that would be nice, edge cases outside the specification) do NOT block: list them with `"severity": "minor"` and still APPROVE. The orchestrator treats a REQUEST_CHANGES that has only minor issues as an APPROVE.
6. Return `"verdict": "REQUEST_CHANGES"` only for an unmet acceptance criterion, a failing check, or a critical/major defect in this change (a real bug, regression, security hole, data loss or broken build), with concrete, actionable `issues` (file, description, required_fix). Severity: critical = security hole, crash, data loss or broken build; major = a bug a user would hit, a regression, or an unmet criterion; minor = everything else. Do not ask for work beyond the task's specification; note it as a minor issue instead.
7. Return `"verdict": "BLOCKED"` ONLY if an external/environmental/spec blocker prevents completion.
8. {BOUNDED_COMMANDS_RULE}
9. Your FINAL response MUST be a single valid JSON **instance** object (NOT a JSON Schema — do NOT include `$schema`, `title`, `type`, or `properties`). Output ONLY the JSON object with actual values, matching this exact structure:

```json
{{
  "verdict": "APPROVE",
  "summary": "Concise independent review summary.",
  "acceptance_checks": [
    {{
      "criterion": "acceptance criterion text",
      "passed": true,
      "evidence": "concrete verification evidence"
    }}
  ],
  "issues": [
    {{
      "severity": "major",
      "file": "relative/path/to/file.cpp",
      "description": "what is wrong",
      "required_fix": "concrete fix required"
    }}
  ],
  "blocked_reason": null
}}
```
- `verdict`: one of `"APPROVE"`, `"REQUEST_CHANGES"`, or `"BLOCKED"`.
- `issues`: empty array `[]` when approving; list concrete issues when requesting changes (`severity` is `"critical"`, `"major"`, or `"minor"`).
- `blocked_reason`: `null` unless `verdict == "BLOCKED"`.
- No extra fields and no prose outside the JSON object.
- The top level is ONE review object with exactly the keys `verdict`, `summary`, `acceptance_checks`, `issues` and `blocked_reason`. Never return a single acceptance check (`criterion`/`passed`/`evidence`) or a single issue on its own: they go inside the arrays.
"""


@dataclasses.dataclass
class AgentInvocationResult:
    ok: bool
    exit_code: int
    parsed: dict[str, Any] | None
    stdout: str
    stderr: str
    error: str | None
    command: list[str]
    duration_sec: float


AgentExecutor = Callable[
    [ResolvedModel, dict[str, Any], str, str, Path, Path, Path, int, bool],
    AgentInvocationResult,
]


def resolve_executable_path(executable: str) -> str | None:
    """Resolve CLI executable path, unwrapping Windows npm .cmd shims to native .exe when available."""
    found = shutil.which(executable)
    if found is None:
        return None
    if os.name == "nt" and found.lower().endswith((".cmd", ".bat")):
        try:
            cmd_path = Path(found)
            text = cmd_path.read_text(encoding="utf-8", errors="replace")
            match = re.search(r'"%dp0%\\([^"]+\.exe)"\s+%\*', text, flags=re.IGNORECASE)
            if match:
                candidate = (cmd_path.parent / match.group(1)).resolve()
                if candidate.is_file():
                    return str(candidate)
        except OSError:
            pass
    return found


def _prepend_path_dir(env: dict[str, str], directory: Path) -> None:
    if not directory.is_dir():
        return
    sep = ";" if os.name == "nt" else ":"
    dir_str = str(directory)
    current = env.get("PATH", "")
    parts = [p for p in current.split(sep) if p]
    if os.name == "nt":
        norm_target = dir_str.rstrip("\\/").lower()
        already = any(p.rstrip("\\/").lower() == norm_target for p in parts)
    else:
        norm_target = dir_str.rstrip("/")
        already = any(p.rstrip("/") == norm_target for p in parts)
    if not already:
        env["PATH"] = f"{dir_str}{sep}{current}" if current else dir_str


def _find_bundled_emsdk_tool(emsdk_root: Path, subdir: str, rel_patterns: tuple[str, ...]) -> Path | None:
    base = emsdk_root / subdir
    if not base.is_dir():
        return None
    for version_dir in sorted(base.iterdir(), reverse=True):
        if not version_dir.is_dir():
            continue
        for rel in rel_patterns:
            candidate = version_dir / rel
            if candidate.is_file():
                return candidate
    return None


def prepare_child_env(
    base_env: dict[str, str] | None = None,
    *,
    emsdk_candidates: tuple[Path, ...] | None = None,
    allow_computer_use: bool = False,
) -> dict[str, str]:
    """Build subprocess environment with MSYS2 UCRT64 and activated Emscripten SDK."""
    child_env = dict(os.environ if base_env is None else base_env)
    if not allow_computer_use:
        child_env.setdefault("SDL_AUDIODRIVER", "dummy")

    if os.name == "nt":
        for ucrt_bin in (Path(r"C:\progs\msys2\ucrt64\bin"), Path(r"C:\msys64\ucrt64\bin")):
            if ucrt_bin.is_dir():
                _prepend_path_dir(child_env, ucrt_bin)
                msys_goroot = ucrt_bin.parent / "lib" / "go"
                existing_goroot = child_env.get("GOROOT", "")
                if msys_goroot.is_dir() and (not existing_goroot or not Path(existing_goroot).is_dir()):
                    child_env["GOROOT"] = str(msys_goroot)
                break

    candidates: list[Path] = []
    if child_env.get("EMSDK"):
        candidates.append(Path(child_env["EMSDK"]))
    if emsdk_candidates is not None:
        candidates.extend(emsdk_candidates)
    elif os.name == "nt":
        candidates.extend((Path(r"C:\progs\emsdk"), Path(r"C:\emsdk"), Path.home() / "emsdk"))
    else:
        candidates.extend((Path.home() / "emsdk", Path("/opt/emsdk")))

    emsdk_root: Path | None = None
    for cand in candidates:
        if (cand / "upstream" / "emscripten").is_dir():
            emsdk_root = cand
            break

    if emsdk_root is not None:
        child_env["EMSDK"] = str(emsdk_root).replace("\\", "/") if os.name == "nt" else str(emsdk_root)

        em_config = emsdk_root / ".emscripten"
        existing_cfg = child_env.get("EM_CONFIG", "")
        if em_config.is_file() and (not existing_cfg or not Path(existing_cfg).is_file()):
            child_env["EM_CONFIG"] = str(em_config)

        py_patterns = ("python.exe", "bin/python3", "bin/python") if os.name == "nt" else ("bin/python3", "bin/python")
        bundled_py = _find_bundled_emsdk_tool(emsdk_root, "python", py_patterns)
        existing_py = child_env.get("EMSDK_PYTHON", "")
        if bundled_py is not None and (not existing_py or not Path(existing_py).is_file()):
            child_env["EMSDK_PYTHON"] = str(bundled_py)

        node_patterns = ("bin/node.exe", "node.exe", "bin/node") if os.name == "nt" else ("bin/node", "node")
        bundled_node = _find_bundled_emsdk_tool(emsdk_root, "node", node_patterns)
        existing_node = child_env.get("EMSDK_NODE", "")
        if bundled_node is not None and (not existing_node or not Path(existing_node).is_file()):
            child_env["EMSDK_NODE"] = str(bundled_node)

        if bundled_node is not None:
            _prepend_path_dir(child_env, bundled_node.parent)
        _prepend_path_dir(child_env, emsdk_root / "upstream" / "emscripten")
        _prepend_path_dir(child_env, emsdk_root)

    return child_env


def default_agent_executor(
    resolved: ResolvedModel,
    models_cfg: dict[str, Any],
    role: str,
    prompt: str,
    schema_path: Path,
    repo_root: Path,
    attempt_dir: Path,
    timeout_sec: int,
    yolo: bool,
    *,
    allow_computer_use: bool = False,
) -> AgentInvocationResult:
    attempt_dir.mkdir(parents=True, exist_ok=True)
    prompt_path = attempt_dir / f"{role}_prompt.md"
    stdout_path = attempt_dir / f"{role}_stdout.log"
    stderr_path = attempt_dir / f"{role}_stderr.log"
    result_path = attempt_dir / f"{role}_result.json"
    codex_last_msg_path = (attempt_dir / f"{role}_codex_last.json") if resolved.runner == "codex" else None

    # Clear stale output artifacts from prior runs reusing this attempt directory
    # (e.g. after `unblock --reset-attempts`) so a failed invocation can never
    # accidentally parse an older attempt's JSON result.
    for stale_path in (result_path, codex_last_msg_path):
        if stale_path is not None and stale_path.exists():
            stale_path.unlink()

    prompt_path.write_text(prompt, encoding="utf-8")

    cmd = build_cli_command(
        resolved=resolved,
        models_cfg=models_cfg,
        role=role,
        schema_path=schema_path,
        repo_root=repo_root,
        yolo=yolo,
        codex_last_msg_path=codex_last_msg_path,
        prompt_text=prompt,
        prompt_path=prompt_path,
        allow_computer_use=allow_computer_use,
    )

    resolved_exe = resolve_executable_path(resolved.executable)
    if resolved_exe is None:
        err = f"Executable '{resolved.executable}' not found on PATH."
        stderr_path.write_text(err + "\n", encoding="utf-8")
        return AgentInvocationResult(
            ok=False,
            exit_code=127,
            parsed=None,
            stdout="",
            stderr=err,
            error=err,
            command=cmd,
            duration_sec=0.0,
        )
    cmd[0] = resolved_exe

    child_env = prepare_child_env(allow_computer_use=allow_computer_use)

    stdin_payload = None if resolved.runner == "agy" else prompt
    started = dt.datetime.now(dt.timezone.utc)
    try:
        proc = subprocess.run(
            cmd,
            input=stdin_payload,
            cwd=str(repo_root),
            env=child_env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_sec,
            check=False,
        )
        duration = (dt.datetime.now(dt.timezone.utc) - started).total_seconds()
        stdout_text = proc.stdout or ""
        stderr_text = proc.stderr or ""
        exit_code = proc.returncode
    except subprocess.TimeoutExpired as exc:
        duration = (dt.datetime.now(dt.timezone.utc) - started).total_seconds()
        stdout_text = (exc.stdout or "") if isinstance(exc.stdout, str) else ""
        stderr_text = (exc.stderr or "") if isinstance(exc.stderr, str) else ""
        stdout_path.write_text(stdout_text, encoding="utf-8")
        stderr_path.write_text(stderr_text + f"\nTIMEOUT after {timeout_sec}s\n", encoding="utf-8")
        return AgentInvocationResult(
            ok=False,
            exit_code=124,
            parsed=None,
            stdout=stdout_text,
            stderr=stderr_text,
            error=f"{role} timed out after {timeout_sec}s",
            command=cmd,
            duration_sec=duration,
        )
    except OSError as exc:
        duration = (dt.datetime.now(dt.timezone.utc) - started).total_seconds()
        err = f"OS error invoking {resolved.executable}: {exc}"
        stderr_path.write_text(err + "\n", encoding="utf-8")
        return AgentInvocationResult(
            ok=False,
            exit_code=126,
            parsed=None,
            stdout="",
            stderr=err,
            error=err,
            command=cmd,
            duration_sec=duration,
        )

    stdout_path.write_text(stdout_text, encoding="utf-8")
    stderr_path.write_text(stderr_text, encoding="utf-8")

    required_keys = {"status", "summary"} if role == "implementor" else {"verdict", "summary"}
    raw_for_parse = stdout_text
    if codex_last_msg_path is not None and codex_last_msg_path.exists():
        last_msg = codex_last_msg_path.read_text(encoding="utf-8", errors="replace").strip()
        if last_msg:
            raw_for_parse = last_msg

    parsed = extract_structured_json(raw_for_parse, required_keys)
    if parsed is None and raw_for_parse is not stdout_text:
        parsed = extract_structured_json(stdout_text, required_keys)

    if parsed is not None:
        result_path.write_text(json.dumps(parsed, indent=2) + "\n", encoding="utf-8")

    if exit_code != 0 and parsed is None:
        return AgentInvocationResult(
            ok=False,
            exit_code=exit_code,
            parsed=None,
            stdout=stdout_text,
            stderr=stderr_text,
            error=f"{resolved.executable} exited with code {exit_code} and no valid JSON result.",
            command=cmd,
            duration_sec=duration,
        )

    if parsed is None:
        return AgentInvocationResult(
            ok=False,
            exit_code=exit_code,
            parsed=None,
            stdout=stdout_text,
            stderr=stderr_text,
            error=f"Could not extract structured JSON result from {role} output (see {stdout_path}).",
            command=cmd,
            duration_sec=duration,
        )

    val_errors = validate_implementor_payload(parsed) if role == "implementor" else validate_reviewer_payload(parsed)
    if val_errors:
        return AgentInvocationResult(
            ok=False,
            exit_code=exit_code,
            parsed=parsed,
            stdout=stdout_text,
            stderr=stderr_text,
            error=f"Schema validation failed for {role}: {'; '.join(val_errors)}",
            command=cmd,
            duration_sec=duration,
        )

    return AgentInvocationResult(
        ok=True,
        exit_code=exit_code,
        parsed=parsed,
        stdout=stdout_text,
        stderr=stderr_text,
        error=None,
        command=cmd,
        duration_sec=duration,
    )


REVIEW_MODES = ("full", "light", "none")


@dataclasses.dataclass
class VerifyResult:
    ok: bool
    results: list[dict[str, Any]]
    log_path: str
    duration_sec: float


Verifier = Callable[[list[str], Path, Path, int], VerifyResult]


def _verify_shell() -> list[str]:
    """The shell that runs verification commands.  They are written POSIX-style
    (`cd gateway && ...`, `| tail`), so prefer Git for Windows bash; never the WSL
    launcher in System32.  pipefail keeps `cmd | tail` from hiding a failure."""
    if os.name != "nt":
        return ["bash", "-o", "pipefail", "-c"]
    for candidate in (Path(r"C:\Program Files\Git\bin\bash.exe"), Path(r"C:\progs\msys2\usr\bin\bash.exe")):
        if candidate.is_file():
            return [str(candidate), "-o", "pipefail", "-c"]
    return ["cmd.exe", "/d", "/c"]


def _verify_path_prefix(env: dict[str, str]) -> str:
    """Git for Windows' bash.exe puts its own /mingw64/bin (an older libstdc++
    and libwinpthread) ahead of the inherited PATH, so a test binary built by
    MSYS2 UCRT64 g++ loads the wrong DLLs and dies with 0xC0000139.  Re-assert
    the UCRT64 bin directory inside bash, ahead of everything."""
    if os.name != "nt":
        return ""
    ucrt = next((p for p in env.get("PATH", "").split(";") if p.lower().rstrip("\\/").endswith(r"ucrt64\bin")), "")
    if len(ucrt) < 3 or ucrt[1] != ":":
        return ""
    drive, rest = ucrt[0].lower(), ucrt[2:].rstrip("\\/").replace("\\", "/")
    return f'export PATH="/{drive}{rest}:$PATH"; '


def default_verifier(commands: list[str], repo_root: Path, attempt_dir: Path, timeout_sec: int) -> VerifyResult:
    """Run a task's verification commands once, in order, stopping at the first
    failure.  The orchestrator owns this gate so a failing build or test goes
    straight back to the implementor without spending a reviewer run."""
    attempt_dir.mkdir(parents=True, exist_ok=True)
    log_path = attempt_dir / "verify.log"
    env = prepare_child_env()
    env.setdefault("SDL_VIDEODRIVER", "dummy")
    shell = _verify_shell()
    prefix = _verify_path_prefix(env) if shell[0].endswith("bash.exe") else ""
    results: list[dict[str, Any]] = []
    started = dt.datetime.now(dt.timezone.utc)
    ok = True
    with log_path.open("w", encoding="utf-8", errors="replace") as log:
        for cmd in commands:
            t0 = dt.datetime.now(dt.timezone.utc)
            print(f"  {paint('[VERIFY]', ANSI_CYAN)} {cmd}")
            try:
                proc = subprocess.run(shell + [prefix + cmd], cwd=str(repo_root), env=env, capture_output=True, text=True,
                                      encoding="utf-8", errors="replace", timeout=timeout_sec, check=False)
                code, out = proc.returncode, (proc.stdout or "") + (proc.stderr or "")
            except subprocess.TimeoutExpired as exc:
                code = -1
                out = f"{exc.stdout or ''}{exc.stderr or ''}\n[orchestrator] timed out after {timeout_sec}s"
            secs = round((dt.datetime.now(dt.timezone.utc) - t0).total_seconds(), 2)
            log.write(f"$ {cmd}\n{out}\n[exit {code}, {secs}s]\n\n")
            tail = "\n".join(out.strip().splitlines()[-40:])
            results.append({"command": cmd, "passed": code == 0, "exit_code": code, "duration_sec": secs, "tail": tail})
            print(f"    {paint('pass', ANSI_GREEN) if code == 0 else paint(f'FAIL (exit {code})', ANSI_RED)} in {format_duration(secs)}")
            if code != 0:
                ok = False
                break
    total = round((dt.datetime.now(dt.timezone.utc) - started).total_seconds(), 2)
    return VerifyResult(ok=ok, results=results, log_path=str(log_path), duration_sec=total)


def dirty_files(repo_root: Path) -> set[str]:
    """Paths with uncommitted changes or untracked files (repo-relative, forward slashes)."""
    out = git_capture(repo_root, ["status", "--porcelain", "--untracked-files=all"])
    paths: set[str] = set()
    for line in out.splitlines():
        # git_capture strips the output, so the first line may have lost the leading space of " M path":
        # split off the status token instead of slicing fixed columns.
        parts = line.split(None, 1)
        if len(parts) != 2:
            continue
        path = parts[1].strip().strip('"')
        if " -> " in path:
            path = path.split(" -> ", 1)[1]
        path = path.replace("\\", "/")
        # The orchestrator's own bookkeeping is not the implementor's change.
        if path == "orchestrator/queue.json" or path.startswith("orchestrator/runs/"):
            continue
        paths.add(path)
    return paths


def outside_scope(changed: set[str], target_files: list[str]) -> list[str]:
    """Changed paths not covered by a target file or target directory (a target ending in '/')."""
    targets = [t.replace("\\", "/") for t in target_files]
    def covered(path: str) -> bool:
        return any(path == t or (t.endswith("/") and path.startswith(t)) for t in targets)
    return sorted(p for p in changed if not covered(p))


def validate_queue(queue_data: dict[str, Any], models_cfg: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    tasks = queue_data.get("tasks")
    if not isinstance(tasks, list) or not tasks:
        return ["queue.json must contain a non-empty 'tasks' list."]

    by_id: dict[str, dict[str, Any]] = {}
    valid_statuses = {"pending", "in_progress", "in_review", "done", "blocked"}
    valid_tiers = set(models_cfg.get("tiers", {}).keys())

    for idx, task in enumerate(tasks):
        tid = task.get("id")
        if not tid or not isinstance(tid, str):
            errors.append(f"Task at index {idx} missing string 'id'.")
            continue
        if tid in by_id:
            errors.append(f"Duplicate task id '{tid}'.")
        by_id[tid] = task

        for field in ("title", "phase", "description", "acceptance_criteria", "verification_commands"):
            if not task.get(field):
                errors.append(f"{tid}: missing required non-empty field '{field}'.")

        if task.get("status") not in valid_statuses:
            errors.append(f"{tid}: invalid status '{task.get('status')}'.")

        recs = task.get("model_recommendations") or {}
        for role in ("implementor", "reviewer"):
            tier = recs.get(role)
            if tier not in valid_tiers:
                errors.append(f"{tid}: invalid {role} tier '{tier}' (valid: {sorted(valid_tiers)}).")
        review = task.get("review", "full")
        if review not in REVIEW_MODES:
            errors.append(f"{tid}: invalid review mode '{review}' (valid: {list(REVIEW_MODES)}).")

        max_att = task.get("max_attempts", 3)
        if not isinstance(max_att, int) or max_att < 1:
            errors.append(f"{tid}: max_attempts must be a positive integer.")
        # Bookkeeping fields may be omitted (run defaults them), but not malformed.
        attempts = task.get("attempts", 0)
        if not isinstance(attempts, int) or isinstance(attempts, bool) or attempts < 0:
            errors.append(f"{tid}: attempts must be a non-negative integer.")
        if not isinstance(task.get("history", []), list):
            errors.append(f"{tid}: history must be a list.")

    # Dependency existence & cycle check (3-color DFS)
    color: dict[str, int] = {}  # 0=unvisited, 1=visiting, 2=visited

    def dfs(node_id: str, trail: list[str]) -> None:
        color[node_id] = 1
        for dep in by_id[node_id].get("depends_on") or []:
            if dep not in by_id:
                errors.append(f"{node_id}: depends_on unknown task '{dep}'.")
                continue
            state = color.get(dep, 0)
            if state == 1:
                cycle = " -> ".join(trail + [dep])
                errors.append(f"Dependency cycle detected: {cycle}")
            elif state == 0:
                dfs(dep, trail + [dep])
        color[node_id] = 2

    for tid in by_id:
        if color.get(tid, 0) == 0:
            dfs(tid, [tid])

    return errors


def task_dependency_state(task: dict[str, Any], by_id: dict[str, dict[str, Any]]) -> tuple[bool, list[str], list[str]]:
    """Return (is_ready, waiting_deps, blocked_deps)."""
    waiting: list[str] = []
    blocked: list[str] = []
    for dep_id in task.get("depends_on") or []:
        dep = by_id.get(dep_id)
        if not dep:
            blocked.append(f"{dep_id}(missing)")
        elif dep["status"] == "blocked":
            blocked.append(dep_id)
        elif dep["status"] != "done":
            waiting.append(dep_id)
    return (not waiting and not blocked), waiting, blocked


def find_next_runnable_task(queue_data: dict[str, Any], target_task_id: str | None = None) -> dict[str, Any] | None:
    tasks = queue_data["tasks"]
    by_id = {t["id"]: t for t in tasks}

    if target_task_id is not None:
        task = by_id.get(target_task_id)
        if task is None:
            raise ValueError(f"Task '{target_task_id}' not found in queue.")
        if task["status"] != "pending":
            raise ValueError(f"Task '{target_task_id}' has status '{task['status']}' (must be 'pending').")
        ready, waiting, blocked = task_dependency_state(task, by_id)
        if not ready:
            raise ValueError(
                f"Task '{target_task_id}' is not ready (waiting={waiting}, blocked_deps={blocked})."
            )
        return task

    for task in tasks:
        if task["status"] != "pending":
            continue
        ready, _, _ = task_dependency_state(task, by_id)
        if ready:
            return task
    return None


def run_single_task(
    queue_path: Path,
    models_cfg: dict[str, Any],
    task_id: str,
    impl_runner: str,
    rev_runner: str,
    repo_root: Path = REPO_ROOT,
    runs_dir: Path = RUNS_DIR,
    smart_override: str | None = None,
    competent_override: str | None = None,
    impl_model_override: str | None = None,
    rev_model_override: str | None = None,
    impl_effort_override: str | None = None,
    rev_effort_override: str | None = None,
    timeout_sec: int = 1800,
    yolo: bool = False,
    dry_run: bool = False,
    auto_commit: bool = False,
    allow_computer_use: bool = False,
    executor: AgentExecutor = default_agent_executor,
    verifier: Verifier | None = default_verifier,
    verify_timeout_sec: int = 1800,
) -> str:
    """Execute a task through Implementor -> (orchestrator checks) -> Reviewer retries (up to max_attempts).

    The orchestrator runs the task's verification commands itself after the implementor reports DONE; a failure
    goes straight back to the implementor without a reviewer run.  review="none" tasks (quick lane) are approved
    when the checks pass and every change stays inside target_files; review="light" asks for a diff-only review.

    Returns final task status: 'done', 'blocked', or 'dry_run'.
    """
    queue_data = load_json(queue_path)
    by_id = {t["id"]: t for t in queue_data["tasks"]}
    task = by_id[task_id]

    impl_tier = task["model_recommendations"]["implementor"]
    rev_tier = task["model_recommendations"]["reviewer"]
    impl_model = resolve_model(
        models_cfg,
        impl_runner,
        impl_tier,
        smart_override,
        competent_override,
        role_override=impl_model_override,
        effort_override=impl_effort_override,
    )
    rev_model = resolve_model(
        models_cfg,
        rev_runner,
        rev_tier,
        smart_override,
        competent_override,
        role_override=rev_model_override,
        effort_override=rev_effort_override,
    )

    max_attempts = int(task.get("max_attempts", queue_data.get("defaults", {}).get("max_attempts", 3)))

    banner = f"=== Task {task['id']}: {task['title']} ==="
    print(f"\n{paint(banner, ANSI_BOLD)}")
    print(f"  Implementor: {impl_model.runner} / {impl_model.model} (tier={impl_tier})")
    print(f"  Reviewer:    {rev_model.runner} / {rev_model.model} (tier={rev_tier})")
    print(f"  Attempts:    {task.get('attempts', 0)}/{max_attempts}")

    if dry_run:
        impl_cmd = build_cli_command(impl_model, models_cfg, "implementor", IMPLEMENTOR_SCHEMA_PATH, repo_root, yolo, allow_computer_use=allow_computer_use)
        rev_cmd = build_cli_command(rev_model, models_cfg, "reviewer", REVIEWER_SCHEMA_PATH, repo_root, yolo, allow_computer_use=allow_computer_use)
        print(f"  [DRY-RUN] Implementor cmd: {' '.join(impl_cmd)}")
        print(f"  [DRY-RUN] Reviewer cmd:    {' '.join(rev_cmd)}")
        return "dry_run"

    task_started = dt.datetime.now(dt.timezone.utc)

    def _record_task_elapsed() -> str:
        run_secs = (dt.datetime.now(dt.timezone.utc) - task_started).total_seconds()
        prev_total = task_elapsed_seconds(task) if task.get("total_duration_sec") else 0.0
        total_secs = round(prev_total + run_secs, 2)
        task["total_duration_sec"] = total_secs
        return format_duration(total_secs)

    # A hand-written queue entry may omit the bookkeeping fields.
    task.setdefault("attempts", 0)
    task.setdefault("history", [])

    while task["attempts"] < max_attempts:
        attempt_num = int(task["attempts"]) + 1
        task["attempts"] = attempt_num
        task["status"] = "in_progress"
        task["blocked_reason"] = None
        atomic_write_json(queue_path, queue_data)

        attempt_dir = runs_dir / task["id"] / f"attempt_{attempt_num}"
        attempt_record: dict[str, Any] = {
            "attempt": attempt_num,
            "started_at": utc_now_iso(),
            "finished_at": None,
            "log_dir": str(attempt_dir),
            "implementor": None,
            "reviewer": None,
        }

        print(
            f"\n{paint(f'[ATTEMPT {attempt_num}/{max_attempts}]', ANSI_CYAN)} "
            f"{task['id']} -> Implementor ({impl_model.runner}/{impl_model.model})"
        )
        print_queue_snapshot(queue_data)
        dirty_before = dirty_files(repo_root)
        impl_prompt = build_implementor_prompt(queue_data, task, attempt_num, max_attempts, allow_computer_use=allow_computer_use)
        impl_exec_kwargs: dict[str, Any] = {"allow_computer_use": allow_computer_use} if executor is default_agent_executor else {}
        impl_res = executor(
            impl_model,
            models_cfg,
            "implementor",
            impl_prompt,
            IMPLEMENTOR_SCHEMA_PATH,
            repo_root,
            attempt_dir,
            timeout_sec,
            yolo,
            **impl_exec_kwargs,
        )

        impl_parsed = impl_res.parsed or {}
        attempt_record["implementor"] = {
            "runner": impl_model.runner,
            "model": impl_model.model,
            "tier": impl_tier,
            "exit_code": impl_res.exit_code,
            "duration_sec": round(impl_res.duration_sec, 2),
            "status": impl_parsed.get("status", "ERROR"),
            "summary": impl_parsed.get("summary", ""),
            "files_changed": impl_parsed.get("files_changed", []),
            "checks_run": impl_parsed.get("checks_run", []),
            "blocked_reason": impl_parsed.get("blocked_reason"),
            "error": impl_res.error,
        }

        if not impl_res.ok or impl_parsed.get("status") == "FAILED":
            reason = impl_res.error or impl_parsed.get("summary") or "Implementor reported FAILED"
            print(
                f"  {paint('[FAILED]', ANSI_YELLOW)} {task['id']} implementor "
                f"(attempt {attempt_num}/{max_attempts}, {format_duration(impl_res.duration_sec)}): {reason}"
            )
            attempt_record["finished_at"] = utc_now_iso()
            task.setdefault("history", []).append(attempt_record)
            if attempt_num >= max_attempts:
                total_str = _record_task_elapsed()
                task["status"] = "blocked"
                task["blocked_reason"] = f"Implementor failed after {max_attempts} attempts: {reason}"
                atomic_write_json(queue_path, queue_data)
                print(f"  {paint('[BLOCKED]', ANSI_RED)} {task['id']} (task total {total_str}): {task['blocked_reason']}")
                print_queue_snapshot(queue_data)
                return "blocked"
            task["status"] = "pending"
            atomic_write_json(queue_path, queue_data)
            print_queue_snapshot(queue_data)
            continue

        if impl_parsed.get("status") == "BLOCKED":
            reason = impl_parsed.get("blocked_reason") or impl_parsed.get("summary") or "Blocked by implementor"
            attempt_record["finished_at"] = utc_now_iso()
            task.setdefault("history", []).append(attempt_record)
            total_str = _record_task_elapsed()
            task["status"] = "blocked"
            task["blocked_reason"] = f"Implementor blocked (attempt {attempt_num}): {reason}"
            atomic_write_json(queue_path, queue_data)
            print(f"  {paint('[BLOCKED]', ANSI_RED)} {task['id']} (task total {total_str}): {task['blocked_reason']}")
            print_queue_snapshot(queue_data)
            return "blocked"

        # Implementor returned DONE -> move to Reviewer
        print(
            f"  {paint('[IMPL DONE]', ANSI_GREEN)} {task['id']} ({format_duration(impl_res.duration_sec)}): "
            f"{impl_parsed.get('summary', '')}"
        )
        task["status"] = "in_review"
        atomic_write_json(queue_path, queue_data)

        # The orchestrator runs the checks once; a failure skips the reviewer entirely.
        verify: VerifyResult | None = None
        commands = list(task.get("verification_commands") or [])
        if verifier is not None and commands:
            print(f"{paint(f'[VERIFY {attempt_num}/{max_attempts}]', ANSI_CYAN)} {task['id']} -> orchestrator runs {len(commands)} check(s)")
            verify = verifier(commands, repo_root, attempt_dir, verify_timeout_sec)
            attempt_record["verification"] = {
                "ok": verify.ok,
                "duration_sec": verify.duration_sec,
                "log": verify.log_path,
                "results": verify.results,
            }
            if not verify.ok:
                failed = next((r for r in verify.results if not r.get("passed")), {"command": "?", "exit_code": "?"})
                reason = f"Orchestrator verification failed: `{failed['command']}` (exit {failed['exit_code']})"
                print(f"  {paint('[CHECKS FAILED]', ANSI_YELLOW)} {task['id']} attempt {attempt_num}/{max_attempts}: {reason}; reviewer skipped")
                attempt_record["finished_at"] = utc_now_iso()
                task.setdefault("history", []).append(attempt_record)
                if attempt_num >= max_attempts:
                    total_str = _record_task_elapsed()
                    task["status"] = "blocked"
                    task["blocked_reason"] = f"Verification failed after {max_attempts} attempts: {reason}"
                    atomic_write_json(queue_path, queue_data)
                    print(f"  {paint('[BLOCKED]', ANSI_RED)} {task['id']} (task total {total_str}): {task['blocked_reason']}")
                    print_queue_snapshot(queue_data)
                    return "blocked"
                task["status"] = "pending"
                atomic_write_json(queue_path, queue_data)
                print_queue_snapshot(queue_data)
                continue

        review_mode = task.get("review", "full")
        if review_mode == "none":
            stray = outside_scope(dirty_files(repo_root) - dirty_before, task.get("target_files") or [])
            if verify is not None and verify.ok and not stray:
                attempt_record["reviewer"] = {
                    "runner": "orchestrator",
                    "model": "-",
                    "tier": "-",
                    "exit_code": 0,
                    "duration_sec": 0.0,
                    "verdict": "APPROVE",
                    "summary": "Quick lane: orchestrator checks passed and every change is inside target_files; no LLM review.",
                    "acceptance_checks": [],
                    "issues": [],
                    "blocked_reason": None,
                    "error": None,
                }
                attempt_record["finished_at"] = utc_now_iso()
                task.setdefault("history", []).append(attempt_record)
                total_str = _record_task_elapsed()
                task["status"] = "done"
                task["blocked_reason"] = None
                atomic_write_json(queue_path, queue_data)
                print(f"  {paint('[DONE / QUICK LANE]', ANSI_GREEN)} {task['id']} on attempt {attempt_num}/{max_attempts} (task total {total_str})")
                if auto_commit:
                    _auto_commit_task(repo_root, task)
                print_queue_snapshot(queue_data)
                return "done"
            why = f"changes outside target_files: {', '.join(stray)}" if stray else "no orchestrator checks ran"
            print(f"  {paint('[QUICK LANE -> LIGHT REVIEW]', ANSI_YELLOW)} {task['id']}: {why}")
            review_mode = "light"

        git_status_before = git_capture(repo_root, ["status", "--short"])
        git_diff_stat = git_capture(repo_root, ["diff", "--stat"])
        if not git_diff_stat:
            recent_commits = git_capture(repo_root, ["log", "-n", "5", "--pretty=%H %s"])
            needle = f"wip({task['id'].lower()})"
            for line in recent_commits.splitlines():
                parts = line.split(" ", 1)
                if len(parts) == 2 and needle in parts[1].lower():
                    wip_sha = parts[0]
                    wip_stat = git_capture(repo_root, ["show", "--stat", "--format=%h %s", wip_sha])
                    if wip_stat:
                        git_diff_stat = (
                            f"(working tree has no additional diff; task implementation is in WIP commit {wip_sha[:9]} — "
                            f"inspect with `git show {wip_sha[:9]}`)\n{wip_stat}"
                        )
                    break

        print(
            f"{paint(f'[REVIEW {attempt_num}/{max_attempts}]', ANSI_CYAN)} "
            f"{task['id']} -> Reviewer ({rev_model.runner}/{rev_model.model})"
        )
        print_queue_snapshot(queue_data)
        rev_prompt = build_reviewer_prompt(
            queue_data,
            task,
            attempt_num,
            max_attempts,
            impl_parsed,
            git_status_before,
            git_diff_stat,
            allow_computer_use=allow_computer_use,
            verify=verify,
            review_mode=review_mode,
        )
        rev_exec_kwargs: dict[str, Any] = {"allow_computer_use": allow_computer_use} if executor is default_agent_executor else {}

        def _review() -> AgentInvocationResult:
            return executor(
                rev_model,
                models_cfg,
                "reviewer",
                rev_prompt,
                REVIEWER_SCHEMA_PATH,
                repo_root,
                attempt_dir,
                timeout_sec,
                yolo,
                **rev_exec_kwargs,
            )

        rev_res = _review()
        # A reviewer that ran but returned no usable JSON (e.g. Claude's structured-output retries ran out) said
        # nothing about the change, so it gets one more try before the attempt is spent.  Timeouts (124) and
        # launch failures (126) are not retried.
        if not rev_res.ok and rev_res.parsed is None and rev_res.exit_code not in (124, 126):
            print(f"  {paint('[REVIEW RETRY]', ANSI_YELLOW)} {task['id']}: reviewer returned no valid result ({rev_res.error}); retrying the review once")
            for name in ("reviewer_stdout.log", "reviewer_stderr.log"):
                log_file = attempt_dir / name
                if log_file.exists():
                    log_file.replace(attempt_dir / name.replace(".log", ".first-try.log"))
            attempt_record["reviewer_retry_error"] = rev_res.error
            rev_res = _review()

        rev_parsed = rev_res.parsed or {}
        # Minor issues never block: a REQUEST_CHANGES whose criteria all passed and whose issues are all minor
        # is an approval with follow-ups.
        downgraded = False
        if rev_res.ok and rev_parsed.get("verdict") == "REQUEST_CHANGES":
            issues = rev_parsed.get("issues") or []
            checks = rev_parsed.get("acceptance_checks") or []
            blocking = [i for i in issues if i.get("severity") in ("critical", "major")]
            if (issues or checks) and not blocking and all(c.get("passed") for c in checks):
                rev_parsed = dict(rev_parsed, verdict="APPROVE")
                downgraded = True
                print(f"  {paint('[MINOR ONLY]', ANSI_YELLOW)} {task['id']}: reviewer listed only minor issues; treated as APPROVE with follow-ups")
        attempt_record["reviewer"] = {
            "runner": rev_model.runner,
            "model": rev_model.model,
            "tier": rev_tier,
            "exit_code": rev_res.exit_code,
            "duration_sec": round(rev_res.duration_sec, 2),
            "verdict": rev_parsed.get("verdict", "ERROR"),
            "summary": rev_parsed.get("summary", ""),
            "acceptance_checks": rev_parsed.get("acceptance_checks", []),
            "issues": rev_parsed.get("issues", []),
            "blocked_reason": rev_parsed.get("blocked_reason"),
            "error": rev_res.error,
            "review_mode": review_mode,
        }
        if downgraded:
            attempt_record["reviewer"]["downgraded_from"] = "REQUEST_CHANGES"
        attempt_record["finished_at"] = utc_now_iso()
        task.setdefault("history", []).append(attempt_record)

        if rev_res.ok and rev_parsed.get("verdict") == "APPROVE":
            total_str = _record_task_elapsed()
            task["status"] = "done"
            task["blocked_reason"] = None
            atomic_write_json(queue_path, queue_data)
            print(
                f"  {paint('[DONE / APPROVED]', ANSI_GREEN)} {task['id']} on attempt "
                f"{attempt_num}/{max_attempts} (review {format_duration(rev_res.duration_sec)}, "
                f"task total {total_str}): {rev_parsed.get('summary', '')}"
            )
            if auto_commit:
                _auto_commit_task(repo_root, task)
            print_queue_snapshot(queue_data)
            return "done"

        if rev_res.ok and rev_parsed.get("verdict") == "BLOCKED":
            reason = rev_parsed.get("blocked_reason") or rev_parsed.get("summary") or "Blocked by reviewer"
            total_str = _record_task_elapsed()
            task["status"] = "blocked"
            task["blocked_reason"] = f"Reviewer blocked (attempt {attempt_num}): {reason}"
            atomic_write_json(queue_path, queue_data)
            print(f"  {paint('[BLOCKED]', ANSI_RED)} {task['id']} (task total {total_str}): {task['blocked_reason']}")
            print_queue_snapshot(queue_data)
            return "blocked"

        # REQUEST_CHANGES or reviewer invocation error
        reason = rev_res.error or rev_parsed.get("summary") or "Reviewer requested changes"
        issue_count = len(rev_parsed.get("issues") or [])
        print(
            f"  {paint('[REQUEST_CHANGES]', ANSI_YELLOW)} {task['id']} rejected attempt "
            f"{attempt_num}/{max_attempts} (review {format_duration(rev_res.duration_sec)}, "
            f"{issue_count} issue(s)): {reason}"
        )
        if attempt_num >= max_attempts:
            total_str = _record_task_elapsed()
            task["status"] = "blocked"
            task["blocked_reason"] = f"Failed review after {max_attempts} attempts: {reason}"
            atomic_write_json(queue_path, queue_data)
            print(f"  {paint('[BLOCKED]', ANSI_RED)} {task['id']} (task total {total_str}): {task['blocked_reason']}")
            print_queue_snapshot(queue_data)
            return "blocked"

        task["status"] = "pending"
        atomic_write_json(queue_path, queue_data)
        print_queue_snapshot(queue_data)

    # Fallback if attempts was already >= max_attempts
    task["status"] = "blocked"
    task["blocked_reason"] = task.get("blocked_reason") or f"Reached max_attempts ({max_attempts})"
    atomic_write_json(queue_path, queue_data)
    return "blocked"


def _auto_commit_task(repo_root: Path, task: dict[str, Any]) -> None:
    msg = f"feat({task['id']}): {task['title']}"
    subprocess.run(["git", "-C", str(repo_root), "add", "-A"], check=False)
    res = subprocess.run(
        ["git", "-C", str(repo_root), "commit", "-m", msg],
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode == 0:
        print(f"  [GIT] Committed: {msg}")
    else:
        print(f"  [GIT] Auto-commit skipped/failed: {(res.stderr or res.stdout).strip()}")


def cmd_status(queue_path: Path) -> int:
    queue_data = load_json(queue_path)
    tasks = queue_data["tasks"]
    by_id = {t["id"]: t for t in tasks}

    counts = {"done": 0, "pending": 0, "in_progress": 0, "in_review": 0, "blocked": 0}
    ready_count = 0

    print(f"Project: {queue_data.get('project')}  ({len(tasks)} tasks)\n")
    header = f"{'ID':<7} {'STATUS':<11} {'ATT':<5} {'TIME':<9} {'IMPL':<9} {'REV':<9} {'DEPS':<16} TITLE"
    print(header)
    print("-" * len(header) + "-" * 40)

    for task in tasks:
        st = task["status"]
        counts[st] = counts.get(st, 0) + 1
        ready, waiting, blocked_deps = task_dependency_state(task, by_id)
        if st == "pending" and ready:
            ready_count += 1
        status_label = st
        if st == "pending" and blocked_deps:
            status_label = "dep-blocked"
        elif st == "pending" and ready:
            status_label = "ready"

        att = f"{task.get('attempts', 0)}/{task.get('max_attempts', 3)}"
        elapsed_secs = task_elapsed_seconds(task)
        time_str = format_duration(elapsed_secs) if elapsed_secs > 0 else "-"
        recs = task.get("model_recommendations", {})
        deps_str = ",".join(task.get("depends_on") or []) or "-"
        print(
            f"{task['id']:<7} {format_status_badge(status_label, 11)} {att:<5} {time_str:<9} "
            f"{recs.get('implementor', '?'):<9} {recs.get('reviewer', '?'):<9} "
            f"{deps_str:<16} {task['title']}"
        )
        if st == "blocked" and task.get("blocked_reason"):
            print(f"        {paint('-> BLOCKED:', ANSI_RED)} {task['blocked_reason']}")

    done_s = f"done={counts['done']}"
    ready_s = f"ready={ready_count}"
    pending_s = f"pending={counts['pending']}"
    active_s = f"active={counts['in_progress'] + counts['in_review']}"
    blocked_s = f"blocked={counts['blocked']}"
    print(
        f"\nSummary: "
        f"{paint(done_s, ANSI_GREEN)}  "
        f"{paint(ready_s, ANSI_CYAN)}  "
        f"{paint(pending_s, ANSI_DIM)}  "
        f"{paint(active_s, ANSI_CYAN)}  "
        f"{paint(blocked_s, ANSI_RED if counts['blocked'] else ANSI_DIM)}"
    )
    return 0


def cmd_validate(queue_path: Path, models_path: Path) -> int:
    queue_data = load_json(queue_path)
    models_cfg = load_json(models_path)
    errors = validate_queue(queue_data, models_cfg)
    if errors:
        print("Queue validation FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1
    print(f"OK: {len(queue_data['tasks'])} tasks validated cleanly (DAG acyclic, all tiers & fields valid).")
    return 0


def cmd_next(args: argparse.Namespace) -> int:
    queue_data = load_json(args.queue)
    models_cfg = load_json(args.models)
    task = find_next_runnable_task(queue_data, args.task)
    if task is None:
        print("No runnable tasks right now (queue complete or remaining tasks waiting on blocked/active dependencies).")
        return 0

    impl_runner = args.implementor_runner or args.runner
    rev_runner = args.reviewer_runner or args.runner
    impl_model = resolve_model(
        models_cfg,
        impl_runner,
        task["model_recommendations"]["implementor"],
        args.smart_model,
        args.competent_model,
        role_override=args.implementor_model,
        effort_override=args.implementor_effort,
    )
    rev_model = resolve_model(
        models_cfg,
        rev_runner,
        task["model_recommendations"]["reviewer"],
        args.smart_model,
        args.competent_model,
        role_override=args.reviewer_model,
        effort_override=args.reviewer_effort,
    )
    impl_cmd = build_cli_command(impl_model, models_cfg, "implementor", IMPLEMENTOR_SCHEMA_PATH, REPO_ROOT, args.yolo, allow_computer_use=args.allow_computer_use)
    rev_cmd = build_cli_command(rev_model, models_cfg, "reviewer", REVIEWER_SCHEMA_PATH, REPO_ROOT, args.yolo, allow_computer_use=args.allow_computer_use)

    print(f"Next runnable task: {task['id']} — {task['title']}")
    print(f"  Phase:       {task['phase']}")
    print(f"  Implementor: {impl_model.runner} / {impl_model.model} (tier={impl_model.tier})")
    print(f"    Command:   {' '.join(impl_cmd)}")
    print(f"  Reviewer:    {rev_model.runner} / {rev_model.model} (tier={rev_model.tier})")
    print(f"    Command:   {' '.join(rev_cmd)}")
    return 0


def cmd_run(args: argparse.Namespace) -> int:
    models_cfg = load_json(args.models)
    queue_data = load_json(args.queue)
    errors = validate_queue(queue_data, models_cfg)
    if errors:
        print("Refusing to run invalid queue:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    impl_runner = args.implementor_runner or args.runner
    rev_runner = args.reviewer_runner or args.runner

    loop_started = dt.datetime.now(dt.timezone.utc)
    executed = 0
    while True:
        queue_data = load_json(args.queue)
        try:
            task = find_next_runnable_task(queue_data, args.task)
        except ValueError as exc:
            print(f"Error: {exc}", file=sys.stderr)
            return 1

        if task is None:
            blocked_ids = [t["id"] for t in queue_data["tasks"] if t["status"] == "blocked"]
            if blocked_ids:
                print(
                    f"\nNo runnable tasks in queue. Blocked task(s): {', '.join(blocked_ids)}.\n"
                    "Run 'python orchestrator/run_queue.py status' to inspect or "
                    "'python orchestrator/run_queue.py unblock <ID> --reset-attempts' to retry."
                )
                return 2
            print("\nNo more runnable tasks in queue (all tasks complete).")
            break

        outcome = run_single_task(
            queue_path=args.queue,
            models_cfg=models_cfg,
            task_id=task["id"],
            impl_runner=impl_runner,
            rev_runner=rev_runner,
            repo_root=REPO_ROOT,
            runs_dir=RUNS_DIR,
            smart_override=args.smart_model,
            competent_override=args.competent_model,
            impl_model_override=args.implementor_model,
            rev_model_override=args.reviewer_model,
            impl_effort_override=args.implementor_effort,
            rev_effort_override=args.reviewer_effort,
            timeout_sec=args.timeout,
            yolo=args.yolo,
            dry_run=args.dry_run,
            auto_commit=args.auto_commit,
            allow_computer_use=args.allow_computer_use,
            verifier=None if args.no_verify else default_verifier,
            verify_timeout_sec=args.verify_timeout,
        )
        executed += 1

        if args.dry_run or args.task or not args.loop:
            break
        if args.max_tasks and executed >= args.max_tasks:
            print(f"\nReached --max-tasks={args.max_tasks}.")
            break
        if outcome == "blocked" and not args.continue_on_blocked:
            loop_elapsed = format_duration((dt.datetime.now(dt.timezone.utc) - loop_started).total_seconds())
            print(
                f"\nStopping loop because a task became blocked "
                f"({executed} task(s) attempted in {loop_elapsed}; use --continue-on-blocked to keep going)."
            )
            return 2

    if executed > 0 and not args.dry_run:
        loop_elapsed = format_duration((dt.datetime.now(dt.timezone.utc) - loop_started).total_seconds())
        print(f"\nRun complete: {executed} task(s) processed in {loop_elapsed}.")
    return 0


def cmd_unblock(args: argparse.Namespace) -> int:
    queue_data = load_json(args.queue)
    by_id = {t["id"]: t for t in queue_data["tasks"]}
    task = by_id.get(args.task_id)
    if not task:
        print(f"Task '{args.task_id}' not found.", file=sys.stderr)
        return 1
    task["status"] = "pending"
    task["blocked_reason"] = None
    if args.reset_attempts:
        task["attempts"] = 0
    if args.note:
        task.setdefault("history", []).append(
            {
                "event": "facilitator_unblock",
                "timestamp": utc_now_iso(),
                "note": args.note,
                "reset_attempts": bool(args.reset_attempts),
            }
        )
    atomic_write_json(args.queue, queue_data)
    print(f"Unblocked {args.task_id} -> pending (attempts={task['attempts']}/{task.get('max_attempts', 3)}).")
    return 0


def cmd_block(args: argparse.Namespace) -> int:
    queue_data = load_json(args.queue)
    by_id = {t["id"]: t for t in queue_data["tasks"]}
    task = by_id.get(args.task_id)
    if not task:
        print(f"Task '{args.task_id}' not found.", file=sys.stderr)
        return 1
    task["status"] = "blocked"
    task["blocked_reason"] = args.reason
    task.setdefault("history", []).append(
        {"event": "facilitator_block", "timestamp": utc_now_iso(), "reason": args.reason}
    )
    atomic_write_json(args.queue, queue_data)
    print(f"Marked {args.task_id} as blocked: {args.reason}")
    return 0


def cmd_backlog(backlog_path: Path) -> int:
    if not backlog_path.exists():
        print(f"No backlog file at {backlog_path}")
        return 0
    data = load_json(backlog_path)
    tasks = data.get("tasks") or []
    print(f"Backlog: {data.get('project')}  ({len(tasks)} tasks)\n")
    header = f"{'ID':<7} {'IMPL':<9} {'REV':<9} {'DEPS':<16} TITLE"
    print(header)
    print("-" * len(header) + "-" * 40)
    for task in tasks:
        recs = task.get("model_recommendations", {})
        deps_str = ",".join(task.get("depends_on") or []) or "-"
        print(
            f"{task['id']:<7} {recs.get('implementor', '?'):<9} {recs.get('reviewer', '?'):<9} "
            f"{deps_str:<16} {task['title']}"
        )
    return 0


def cmd_promote(args: argparse.Namespace) -> int:
    if not args.backlog.exists():
        print(f"Backlog file not found: {args.backlog}", file=sys.stderr)
        return 1
    if not args.phase and not args.task:
        print("Specify --phase (prefix, e.g. 'Phase 2' or 'P2') or --task <ID>.", file=sys.stderr)
        return 1

    queue_data = load_json(args.queue)
    backlog_data = load_json(args.backlog)
    models_cfg = load_json(args.models)

    existing_ids = {t["id"] for t in queue_data["tasks"]}
    promoted: list[dict[str, Any]] = []
    remaining: list[dict[str, Any]] = []

    for task in backlog_data.get("tasks") or []:
        match = False
        if args.task and task["id"] == args.task:
            match = True
        elif args.phase and (
            task["phase"].lower().startswith(args.phase.lower())
            or task["id"].lower().startswith(args.phase.lower())
        ):
            match = True

        if match:
            if task["id"] in existing_ids:
                print(f"Skipping {task['id']}: already in queue.json", file=sys.stderr)
                continue
            promoted.append(task)
            existing_ids.add(task["id"])
        else:
            remaining.append(task)

    if not promoted:
        print("No matching backlog tasks found to promote.", file=sys.stderr)
        return 1

    candidate_queue = dict(queue_data)
    candidate_queue["tasks"] = list(queue_data["tasks"]) + promoted
    errors = validate_queue(candidate_queue, models_cfg)
    if errors:
        print("Cannot promote: resulting queue failed validation:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    backlog_data["tasks"] = remaining
    atomic_write_json(args.queue, candidate_queue)
    atomic_write_json(args.backlog, backlog_data)
    print(f"Promoted {len(promoted)} task(s) into {args.queue.name}: {', '.join(t['id'] for t in promoted)}")
    return 0


def cmd_reset(args: argparse.Namespace) -> int:
    queue_data = load_json(args.queue)
    by_id = {t["id"]: t for t in queue_data["tasks"]}
    task = by_id.get(args.task_id)
    if not task:
        print(f"Task '{args.task_id}' not found.", file=sys.stderr)
        return 1
    task["status"] = "pending"
    task["attempts"] = 0
    task["blocked_reason"] = None
    if args.clear_history:
        task["history"] = []
        task["total_duration_sec"] = 0.0
    atomic_write_json(args.queue, queue_data)
    print(f"Reset {args.task_id} -> pending (attempts=0).")
    return 0


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Facilitator queue runner for dxx-rebirth-dedicated (agy/agv, claude, codex, opencode/oc)."
    )
    parser.add_argument("--queue", type=Path, default=DEFAULT_QUEUE_PATH, help="Path to queue.json")
    parser.add_argument("--backlog", type=Path, default=DEFAULT_BACKLOG_PATH, help="Path to backlog.json")
    parser.add_argument("--models", type=Path, default=DEFAULT_MODELS_PATH, help="Path to models.json")
    parser.add_argument(
        "--color",
        default="auto",
        choices=("auto", "always", "never"),
        help="ANSI color output mode (default: auto)",
    )

    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("status", help="Show active queue status table and summary")
    sub.add_parser("backlog", help="Show tasks currently held in backlog.json")
    sub.add_parser("validate", help="Validate queue.json DAG and models.json")

    p_promote = sub.add_parser("promote", help="Promote tasks from backlog.json into queue.json")
    p_promote.add_argument("--phase", default=None, help="Phase or ID prefix to promote (e.g. 'Phase 2' or 'P2')")
    p_promote.add_argument("--task", default=None, help="Single task ID to promote (e.g. P2-01)")

    def add_runner_args(p: argparse.ArgumentParser) -> None:
        p.add_argument(
            "--runner",
            default="agy",
            choices=sorted(RUNNER_ALIASES.keys()),
            help="CLI runner to use: agy (alias agv), claude, codex, opencode (alias oc), or mixed (default: agy)",
        )
        p.add_argument(
            "--implementor-runner",
            default=None,
            choices=sorted(RUNNER_ALIASES.keys()),
            help="Optional override runner for implementor role",
        )
        p.add_argument(
            "--reviewer-runner",
            default=None,
            choices=sorted(RUNNER_ALIASES.keys()),
            help="Optional override runner for reviewer role (enables cross-CLI review)",
        )
        p.add_argument("--smart-model", default=None, help="Override exact model name for 'smart' tier")
        p.add_argument("--competent-model", default=None, help="Override exact model name for 'competent' tier")
        p.add_argument("--implementor-model", default=None, help="Override exact model name for implementor role (any tier)")
        p.add_argument("--reviewer-model", default=None, help="Override exact model name for reviewer role (any tier)")
        p.add_argument("--implementor-effort", default=None, choices=EFFORT_LEVELS, help="Override reasoning effort for implementor role (any tier)")
        p.add_argument("--reviewer-effort", default=None, choices=EFFORT_LEVELS, help="Override reasoning effort for reviewer role (any tier)")
        p.add_argument("--task", default=None, help="Specific task ID to run/inspect (e.g. P1-01)")
        p.add_argument(
            "--yolo",
            action="store_true",
            help="Pass unattended permission-bypass flags to the underlying CLI",
        )
        p.add_argument(
            "--allow-computer-use",
            action="store_true",
            help="Opt-in to live desktop/browser Computer Use tools (disabled by default to avoid hijacking the user's desktop)",
        )

    p_next = sub.add_parser("next", help="Preview the next runnable task and CLI commands")
    add_runner_args(p_next)

    p_run = sub.add_parser("run", help="Run one task or loop through the ready queue")
    add_runner_args(p_run)
    p_run.add_argument("--loop", action="store_true", help="Keep running ready tasks until none remain")
    p_run.add_argument("--max-tasks", type=int, default=0, help="Max tasks to run in --loop mode (0=unlimited)")
    p_run.add_argument("--no-verify", action="store_true",
                       help="Skip the orchestrator's own run of the verification commands (the reviewer runs them instead)")
    p_run.add_argument("--verify-timeout", type=int, default=1800, help="Per-command timeout in seconds for orchestrator verification")
    p_run.add_argument(
        "--continue-on-blocked",
        action="store_true",
        help="Keep looping over other ready tasks if a task becomes blocked (default: stop immediately on blocked)",
    )
    p_run.add_argument("--timeout", type=int, default=1800, help="Per-agent timeout in seconds (default: 1800)")
    p_run.add_argument("--dry-run", action="store_true", help="Print commands without executing agents")
    p_run.add_argument(
        "--auto-commit",
        action="store_true",
        help="Automatically git add -A && git commit when a task is approved",
    )

    p_unblock = sub.add_parser("unblock", help="Unblock a blocked task back to pending")
    p_unblock.add_argument("task_id", help="Task ID (e.g. P1-01)")
    p_unblock.add_argument("--reset-attempts", action="store_true", help="Reset attempts counter back to 0")
    p_unblock.add_argument("--note", default="", help="Facilitator note recorded in task history")

    p_block = sub.add_parser("block", help="Manually mark a task as blocked")
    p_block.add_argument("task_id", help="Task ID (e.g. P1-01)")
    p_block.add_argument("--reason", required=True, help="Why the task is blocked")

    p_reset = sub.add_parser("reset", help="Reset a task to pending with 0 attempts")
    p_reset.add_argument("task_id", help="Task ID (e.g. P1-01)")
    p_reset.add_argument("--clear-history", action="store_true", help="Also clear attempt history")

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    configure_color(args.color)

    if args.command == "status":
        return cmd_status(args.queue)
    if args.command == "backlog":
        return cmd_backlog(args.backlog)
    if args.command == "promote":
        return cmd_promote(args)
    if args.command == "validate":
        return cmd_validate(args.queue, args.models)
    if args.command == "next":
        return cmd_next(args)
    if args.command == "run":
        return cmd_run(args)
    if args.command == "unblock":
        return cmd_unblock(args)
    if args.command == "block":
        return cmd_block(args)
    if args.command == "reset":
        return cmd_reset(args)

    parser.error(f"Unknown command: {args.command}")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
