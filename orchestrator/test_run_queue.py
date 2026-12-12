#!/usr/bin/env python3
"""Unit tests for orchestrator/run_queue.py."""

from __future__ import annotations

import copy
import json
import tempfile
import unittest
from pathlib import Path
from typing import Any

import run_queue as rq


def make_sample_queue() -> dict[str, Any]:
    return {
        "version": 1,
        "project": "test-project",
        "locked_decisions": {"games": "D1X and D2X"},
        "defaults": {"max_attempts": 3},
        "tasks": [
            {
                "id": "T1",
                "phase": "Phase 1",
                "title": "First task",
                "description": "Implement T1",
                "depends_on": [],
                "target_files": ["foo.cpp"],
                "acceptance_criteria": ["T1 works"],
                "verification_commands": ["echo ok"],
                "model_recommendations": {"implementor": "smart", "reviewer": "smart"},
                "max_attempts": 3,
                "status": "pending",
                "attempts": 0,
                "blocked_reason": None,
                "history": [],
            },
            {
                "id": "T2",
                "phase": "Phase 1",
                "title": "Dependent task",
                "description": "Implement T2",
                "depends_on": ["T1"],
                "target_files": ["bar.cpp"],
                "acceptance_criteria": ["T2 works"],
                "verification_commands": ["echo ok"],
                "model_recommendations": {"implementor": "competent", "reviewer": "competent"},
                "max_attempts": 3,
                "status": "pending",
                "attempts": 0,
                "blocked_reason": None,
                "history": [],
            },
        ],
    }


class TestQueueOrchestrator(unittest.TestCase):
    def setUp(self) -> None:
        self.models_cfg = rq.load_json(rq.DEFAULT_MODELS_PATH)

    def test_real_queue_is_valid_dag(self) -> None:
        queue_data = rq.load_json(rq.DEFAULT_QUEUE_PATH)
        errors = rq.validate_queue(queue_data, self.models_cfg)
        self.assertEqual(errors, [])

        backlog_data = rq.load_json(rq.DEFAULT_BACKLOG_PATH)
        combined = copy.deepcopy(queue_data)
        combined["tasks"].extend(backlog_data["tasks"])
        self.assertEqual(rq.validate_queue(combined, self.models_cfg), [])

    def test_promote_from_backlog(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            q_path = tmp_path / "queue.json"
            b_path = tmp_path / "backlog.json"
            sample = make_sample_queue()
            q_only = copy.deepcopy(sample)
            q_only["tasks"] = [sample["tasks"][0]]
            b_only = {"version": 1, "project": "test-project", "tasks": [sample["tasks"][1]]}
            rq.atomic_write_json(q_path, q_only)
            rq.atomic_write_json(b_path, b_only)

            rc = rq.main(
                ["--queue", str(q_path), "--backlog", str(b_path), "promote", "--task", "T2"]
            )
            self.assertEqual(rc, 0)
            self.assertEqual([t["id"] for t in rq.load_json(q_path)["tasks"]], ["T1", "T2"])
            self.assertEqual(rq.load_json(b_path)["tasks"], [])

    def test_cycle_detection(self) -> None:
        q = make_sample_queue()
        q["tasks"][0]["depends_on"] = ["T2"]
        errors = rq.validate_queue(q, self.models_cfg)
        self.assertTrue(any("cycle" in e.lower() for e in errors))

    def test_role_effort_override(self) -> None:
        codex = rq.resolve_model(self.models_cfg, "codex", "smart", effort_override="medium")
        self.assertEqual(codex.effort, "medium")
        self.assertEqual([o for o in codex.config_overrides if o.startswith("model_reasoning_effort=")], ['model_reasoning_effort="medium"'])
        cmd = rq.build_cli_command(codex, self.models_cfg, "implementor", rq.IMPLEMENTOR_SCHEMA_PATH, rq.REPO_ROOT)
        self.assertIn('model_reasoning_effort="medium"', cmd)
        self.assertNotIn('model_reasoning_effort="high"', cmd)

        agy = rq.resolve_model(self.models_cfg, "agy", "smart", role_override="gemini-4-neon-medium", effort_override="medium")
        cmd = rq.build_cli_command(agy, self.models_cfg, "reviewer", rq.REVIEWER_SCHEMA_PATH, rq.REPO_ROOT)
        self.assertEqual(cmd[cmd.index("--model") + 1], "gemini-4-neon-medium")
        self.assertEqual(cmd[cmd.index("--effort") + 1], "medium")

        plain = rq.resolve_model(self.models_cfg, "codex", "smart")
        self.assertIn('model_reasoning_effort="high"', plain.config_overrides)

    def test_runner_model_resolution_and_agv_alias(self) -> None:
        agv_smart = rq.resolve_model(self.models_cfg, "agv", "smart")
        agy_smart = rq.resolve_model(self.models_cfg, "agy", "smart")
        self.assertEqual(agv_smart.runner, "agy")
        self.assertEqual(agv_smart.model, agy_smart.model)

        claude_comp = rq.resolve_model(self.models_cfg, "claude", "competent")
        self.assertEqual(claude_comp.runner, "claude")
        self.assertEqual(claude_comp.model, "sonnet")

        codex_comp = rq.resolve_model(self.models_cfg, "codex", "competent")
        self.assertEqual(codex_comp.runner, "codex")
        self.assertEqual(codex_comp.model, "gpt-6.2-sol")

        oc_smart = rq.resolve_model(self.models_cfg, "oc", "smart")
        opencode_comp = rq.resolve_model(self.models_cfg, "opencode", "competent")
        self.assertEqual(oc_smart.runner, "opencode")
        oc_tiers = self.models_cfg["runners"]["opencode"]["tiers"]
        self.assertEqual(oc_smart.model, oc_tiers["smart"]["model"])
        self.assertEqual(opencode_comp.runner, "opencode")
        self.assertEqual(opencode_comp.model, oc_tiers["competent"]["model"])
        oc_override = rq.resolve_model(
            self.models_cfg, "opencode", "smart", smart_override="openai/gpt-6.2-sol"
        )
        self.assertEqual(oc_override.model, "openai/gpt-6.2-sol")

        mixed_smart = rq.resolve_model(self.models_cfg, "mixed", "smart")
        mixed_comp = rq.resolve_model(self.models_cfg, "mixed", "competent")
        self.assertEqual(mixed_smart.runner, "agy")
        self.assertEqual(mixed_comp.runner, "claude")

    def test_cli_command_builders(self) -> None:
        for runner in ("agy", "claude", "codex", "opencode"):
            resolved = rq.resolve_model(self.models_cfg, runner, "smart")
            cmd_impl = rq.build_cli_command(
                resolved, self.models_cfg, "implementor", rq.IMPLEMENTOR_SCHEMA_PATH, rq.REPO_ROOT
            )
            cmd_rev = rq.build_cli_command(
                resolved, self.models_cfg, "reviewer", rq.REVIEWER_SCHEMA_PATH, rq.REPO_ROOT
            )
            self.assertEqual(cmd_impl[0], resolved.executable)
            self.assertEqual(cmd_rev[0], resolved.executable)
            if runner == "agy":
                self.assertTrue(any(a.startswith("--print=") for a in cmd_impl))
                self.assertNotIn("--print", cmd_impl)
            if runner == "codex":
                self.assertEqual(cmd_impl[1], "exec")
                self.assertEqual(cmd_impl[-1], "-")
                # --sandbox and --approve-for-me are mutually exclusive in codex exec
                self.assertFalse("--sandbox" in cmd_impl and "--approve-for-me" in cmd_impl)
            if runner == "opencode":
                self.assertEqual(cmd_impl[1], "run")
                self.assertIn("--model", cmd_impl)
                self.assertIn(resolved.model, cmd_impl)
                self.assertIn("--format", cmd_impl)
                self.assertIn("json", cmd_impl)
                self.assertIn("--archived", cmd_impl)
                self.assertIn("--auto", cmd_impl)

    def test_extract_structured_json_wrappers(self) -> None:
        inner = {"verdict": "APPROVE", "summary": "Looks good", "acceptance_checks": [], "issues": [], "blocked_reason": None}
        # Claude-style envelope
        env1 = json.dumps({"type": "result", "structured_output": inner})
        self.assertEqual(rq.extract_structured_json(env1, {"verdict", "summary"}), inner)
        # Stringified result inside envelope
        env2 = json.dumps({"result": "```json\n" + json.dumps(inner) + "\n```"})
        self.assertEqual(rq.extract_structured_json(env2, {"verdict", "summary"}), inner)
        # OpenCode NDJSON event stream (part.text)
        env3 = "\n".join(
            [
                json.dumps({"type": "step_start", "part": {"type": "step-start"}}),
                json.dumps({"type": "text", "part": {"type": "text", "text": json.dumps(inner)}}),
                json.dumps({"type": "step_finish", "part": {"type": "step-finish", "reason": "stop"}}),
            ]
        )
        self.assertEqual(rq.extract_structured_json(env3, {"verdict", "summary"}), inner)

    def test_retry_then_approve_on_third_attempt(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            q_path = tmp_path / "queue.json"
            rq.atomic_write_json(q_path, make_sample_queue())

            calls: list[tuple[str, int, str]] = []
            impl_count = 0
            rev_count = 0

            def fake_exec(resolved, models_cfg, role, prompt, schema_path, repo_root, attempt_dir, timeout, yolo):
                nonlocal impl_count, rev_count
                if role == "implementor":
                    impl_count += 1
                    calls.append((role, impl_count, prompt))
                    return rq.AgentInvocationResult(
                        ok=True,
                        exit_code=0,
                        parsed={
                            "status": "DONE",
                            "summary": f"Attempt {impl_count} done",
                            "files_changed": ["foo.cpp"],
                            "checks_run": [],
                            "blocked_reason": None,
                        },
                        stdout="",
                        stderr="",
                        error=None,
                        command=["mock"],
                        duration_sec=0.1,
                    )
                rev_count += 1
                calls.append((role, rev_count, prompt))
                if rev_count < 3:
                    return rq.AgentInvocationResult(
                        ok=True,
                        exit_code=0,
                        parsed={
                            "verdict": "REQUEST_CHANGES",
                            "summary": f"Fix issue #{rev_count}",
                            "acceptance_checks": [],
                            "issues": [
                                {
                                    "severity": "major",
                                    "file": "foo.cpp",
                                    "description": f"Bug #{rev_count}",
                                    "required_fix": f"Fix bug #{rev_count}",
                                }
                            ],
                            "blocked_reason": None,
                        },
                        stdout="",
                        stderr="",
                        error=None,
                        command=["mock"],
                        duration_sec=0.1,
                    )
                return rq.AgentInvocationResult(
                    ok=True,
                    exit_code=0,
                    parsed={
                        "verdict": "APPROVE",
                        "summary": "All fixed",
                        "acceptance_checks": [{"criterion": "T1 works", "passed": True, "evidence": "verified"}],
                        "issues": [],
                        "blocked_reason": None,
                    },
                    stdout="",
                    stderr="",
                    error=None,
                    command=["mock"],
                    duration_sec=0.1,
                )

            outcome = rq.run_single_task(
                queue_path=q_path,
                models_cfg=self.models_cfg,
                task_id="T1",
                impl_runner="agy",
                rev_runner="claude",
                runs_dir=tmp_path / "runs",
                executor=fake_exec,
            )
            self.assertEqual(outcome, "done")
            saved = rq.load_json(q_path)
            t1 = saved["tasks"][0]
            self.assertEqual(t1["status"], "done")
            self.assertEqual(t1["attempts"], 3)
            # Attempt 2 prompt should include reviewer feedback from Attempt 1
            attempt2_impl_prompt = [p for r, c, p in calls if r == "implementor" and c == 2][0]
            self.assertIn("Bug #1", attempt2_impl_prompt)
            # Now T2 should be runnable
            next_task = rq.find_next_runnable_task(saved)
            self.assertIsNotNone(next_task)
            self.assertEqual(next_task["id"], "T2")

    def test_blocks_after_three_failed_attempts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            q_path = tmp_path / "queue.json"
            rq.atomic_write_json(q_path, make_sample_queue())

            def always_reject(resolved, models_cfg, role, prompt, schema_path, repo_root, attempt_dir, timeout, yolo):
                if role == "implementor":
                    return rq.AgentInvocationResult(
                        ok=True,
                        exit_code=0,
                        parsed={"status": "DONE", "summary": "tried", "files_changed": [], "checks_run": [], "blocked_reason": None},
                        stdout="",
                        stderr="",
                        error=None,
                        command=["mock"],
                        duration_sec=0.1,
                    )
                return rq.AgentInvocationResult(
                    ok=True,
                    exit_code=0,
                    parsed={
                        "verdict": "REQUEST_CHANGES",
                        "summary": "Still broken",
                        "acceptance_checks": [],
                        "issues": [],
                        "blocked_reason": None,
                    },
                    stdout="",
                    stderr="",
                    error=None,
                    command=["mock"],
                    duration_sec=0.1,
                )

            outcome = rq.run_single_task(
                queue_path=q_path,
                models_cfg=self.models_cfg,
                task_id="T1",
                impl_runner="codex",
                rev_runner="codex",
                runs_dir=tmp_path / "runs",
                executor=always_reject,
            )
            self.assertEqual(outcome, "blocked")
            saved = rq.load_json(q_path)
            self.assertEqual(saved["tasks"][0]["status"], "blocked")
            self.assertEqual(saved["tasks"][0]["attempts"], 3)
            # T2 must not be scheduled because T1 is blocked
            self.assertIsNone(rq.find_next_runnable_task(saved))

    def test_early_blocked_stops_without_retrying(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            q_path = tmp_path / "queue.json"
            rq.atomic_write_json(q_path, make_sample_queue())
            call_count = 0

            def immediate_block(resolved, models_cfg, role, prompt, schema_path, repo_root, attempt_dir, timeout, yolo):
                nonlocal call_count
                call_count += 1
                return rq.AgentInvocationResult(
                    ok=True,
                    exit_code=0,
                    parsed={
                        "status": "BLOCKED",
                        "summary": "Missing emsdk",
                        "files_changed": [],
                        "checks_run": [],
                        "blocked_reason": "emsdk not installed",
                    },
                    stdout="",
                    stderr="",
                    error=None,
                    command=["mock"],
                    duration_sec=0.1,
                )

            outcome = rq.run_single_task(
                queue_path=q_path,
                models_cfg=self.models_cfg,
                task_id="T1",
                impl_runner="agy",
                rev_runner="agy",
                runs_dir=tmp_path / "runs",
                executor=immediate_block,
            )
            self.assertEqual(outcome, "blocked")
            self.assertEqual(call_count, 1)
            saved = rq.load_json(q_path)
            self.assertEqual(saved["tasks"][0]["attempts"], 1)
            self.assertIn("emsdk not installed", saved["tasks"][0]["blocked_reason"])


    def test_loop_stops_on_blocked_by_default(self) -> None:
        parser = rq.build_arg_parser()
        args = parser.parse_args(["run", "--runner", "agy", "--loop"])
        self.assertFalse(args.continue_on_blocked)
        args_cont = parser.parse_args(["run", "--runner", "agy", "--loop", "--continue-on-blocked"])
        self.assertTrue(args_cont.continue_on_blocked)


    def test_color_formatting(self) -> None:
        rq.configure_color("always")
        self.assertIn("\x1b[1;32m", rq.format_status_badge("done"))
        self.assertIn("\x1b[1;36m", rq.format_status_badge("in_progress"))
        self.assertIn("\x1b[1;33m", rq.format_status_badge("REQUEST_CHANGES"))
        self.assertIn("\x1b[1;31m", rq.format_status_badge("blocked"))
        rq.configure_color("never")
        self.assertEqual(rq.format_status_badge("done"), "done")


    def test_duration_formatting(self) -> None:
        self.assertEqual(rq.format_duration(12.34), "12.3s")
        self.assertEqual(rq.format_duration(125), "2m 05s")
        self.assertEqual(rq.format_duration(3725), "1h 02m 05s")

    def test_prepare_child_env_activates_emsdk_and_fixes_stale_python(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            emsdk = Path(tmp) / "emsdk"
            (emsdk / "upstream" / "emscripten").mkdir(parents=True)
            cfg = emsdk / ".emscripten"
            cfg.write_text("# test config\n", encoding="utf-8")
            py_exe = emsdk / "python" / "3.13.3_64bit" / ("python.exe" if rq.os.name == "nt" else "bin/python3")
            py_exe.parent.mkdir(parents=True)
            py_exe.write_text("", encoding="utf-8")
            node_exe = emsdk / "node" / "22.16.0_64bit" / "bin" / ("node.exe" if rq.os.name == "nt" else "node")
            node_exe.parent.mkdir(parents=True)
            node_exe.write_text("", encoding="utf-8")

            # Simulate broken EMSDK_PYTHON (e.g. pointing to a non-existent path or dir)
            fake_base = {"PATH": "", "EMSDK_PYTHON": str(Path(tmp) / "missing_node")}
            out = rq.prepare_child_env(fake_base, emsdk_candidates=(emsdk,))

            self.assertEqual(Path(out["EMSDK"]).resolve(), emsdk.resolve())
            self.assertEqual(Path(out["EM_CONFIG"]).resolve(), cfg.resolve())
            self.assertEqual(Path(out["EMSDK_PYTHON"]).resolve(), py_exe.resolve())
            self.assertEqual(Path(out["EMSDK_NODE"]).resolve(), node_exe.resolve())
            self.assertIn(str(emsdk / "upstream" / "emscripten"), out["PATH"])
            self.assertIn(str(node_exe.parent), out["PATH"])

    def test_codex_disables_computer_use_by_default_and_allows_opt_in(self) -> None:
        codex_smart = rq.resolve_model(self.models_cfg, "codex", "smart")
        cmd_default = rq.build_cli_command(
            codex_smart,
            self.models_cfg,
            "reviewer",
            rq.REVIEWER_SCHEMA_PATH,
            rq.REPO_ROOT,
        )
        self.assertIn('plugins."unified-computer-use@openai-bundled".enabled=false', cmd_default)
        self.assertIn("mcp_servers.node_repl.enabled=false", cmd_default)

        cmd_opt_in = rq.build_cli_command(
            codex_smart,
            self.models_cfg,
            "reviewer",
            rq.REVIEWER_SCHEMA_PATH,
            rq.REPO_ROOT,
            allow_computer_use=True,
        )
        self.assertNotIn('plugins."unified-computer-use@openai-bundled".enabled=false', cmd_opt_in)
        self.assertNotIn("mcp_servers.node_repl.enabled=false", cmd_opt_in)

        env_default = rq.prepare_child_env({"PATH": ""})
        self.assertEqual(env_default.get("SDL_AUDIODRIVER"), "dummy")
        env_opt_in = rq.prepare_child_env({"PATH": ""}, allow_computer_use=True)
        self.assertNotIn("SDL_AUDIODRIVER", env_opt_in)

        parser = rq.build_arg_parser()
        args = parser.parse_args(
            [
                "run",
                "--implementor-runner",
                "opencode",
                "--implementor-model",
                "openai/gpt-6-luna#high",
                "--reviewer-runner",
                "codex",
                "--reviewer-model",
                "gpt-6.2-sol",
            ]
        )
        self.assertEqual(args.implementor_model, "openai/gpt-6-luna#high")
        self.assertEqual(args.reviewer_model, "gpt-6.2-sol")

    def test_format_previous_attempts_renders_facilitator_notes(self) -> None:
        rendered = rq.format_previous_attempts(
            {
                "history": [
                    {
                        "event": "facilitator_unblock",
                        "timestamp": "2026-12-06T00:00:00Z",
                        "note": "Use ephemeral port 0",
                    }
                ]
            }
        )
        self.assertIn("Facilitator Note", rendered)
        self.assertIn("Use ephemeral port 0", rendered)
        self.assertNotIn("Attempt None", rendered)


def _impl_done() -> rq.AgentInvocationResult:
    return rq.AgentInvocationResult(
        ok=True, exit_code=0,
        parsed={"status": "DONE", "summary": "done", "files_changed": ["foo.cpp"], "checks_run": [], "blocked_reason": None},
        stdout="", stderr="", error=None, command=["mock"], duration_sec=0.1,
    )


def _review(verdict: str, issues: list[dict[str, Any]], passed: bool = True) -> rq.AgentInvocationResult:
    return rq.AgentInvocationResult(
        ok=True, exit_code=0,
        parsed={"verdict": verdict, "summary": verdict, "issues": issues, "blocked_reason": None,
                "acceptance_checks": [{"criterion": "T1 works", "passed": passed, "evidence": "e"}]},
        stdout="", stderr="", error=None, command=["mock"], duration_sec=0.1,
    )


def _verifier(outcomes: list[bool]):
    """A fake verifier that passes or fails per call, recording how often it ran."""
    calls: list[list[str]] = []

    def run(commands: list[str], repo_root: Path, attempt_dir: Path, timeout_sec: int) -> rq.VerifyResult:
        ok = outcomes[len(calls)]
        calls.append(commands)
        return rq.VerifyResult(ok=ok, log_path="verify.log", duration_sec=0.1, results=[
            {"command": commands[0], "passed": ok, "exit_code": 0 if ok else 1, "duration_sec": 0.1, "tail": "" if ok else "boom: test failed"}])
    return run, calls


class TestFastPath(unittest.TestCase):
    def setUp(self) -> None:
        self.models_cfg = rq.load_json(rq.DEFAULT_MODELS_PATH)

    def _run(self, queue: dict[str, Any], executor, verifier) -> tuple[str, dict[str, Any], Path]:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        tmp_path = Path(tmp.name)
        q_path = tmp_path / "queue.json"
        rq.atomic_write_json(q_path, queue)
        outcome = rq.run_single_task(queue_path=q_path, models_cfg=self.models_cfg, task_id="T1", impl_runner="claude",
                                     rev_runner="claude", repo_root=tmp_path, runs_dir=tmp_path / "runs",
                                     executor=executor, verifier=verifier)
        return outcome, rq.load_json(q_path)["tasks"][0], tmp_path

    def test_failed_checks_skip_the_reviewer_and_feed_back_output(self) -> None:
        roles: list[str] = []
        prompts: list[str] = []

        def executor(model, cfg, role, prompt, *args, **kwargs):
            roles.append(role)
            prompts.append(prompt)
            return _impl_done() if role == "implementor" else _review("APPROVE", [])

        verifier, calls = _verifier([False, True])
        outcome, task, _ = self._run(make_sample_queue(), executor, verifier)
        self.assertEqual(outcome, "done")
        self.assertEqual(roles, ["implementor", "implementor", "reviewer"])
        self.assertEqual(len(calls), 2)
        self.assertFalse(task["history"][0]["verification"]["ok"])
        self.assertIsNone(task["history"][0]["reviewer"])
        self.assertIn("boom: test failed", prompts[1])
        self.assertIn("Do NOT re-run the verification commands", prompts[2])

    def test_minor_only_request_changes_counts_as_approval(self) -> None:
        def executor(model, cfg, role, prompt, *args, **kwargs):
            if role == "implementor":
                return _impl_done()
            return _review("REQUEST_CHANGES", [{"severity": "minor", "file": "foo.cpp", "description": "nit", "required_fix": "rename"}])

        verifier, _ = _verifier([True])
        outcome, task, _ = self._run(make_sample_queue(), executor, verifier)
        self.assertEqual(outcome, "done")
        self.assertEqual(task["attempts"], 1)
        self.assertEqual(task["history"][0]["reviewer"]["downgraded_from"], "REQUEST_CHANGES")

    def test_major_issue_or_failed_criterion_still_blocks_approval(self) -> None:
        for issues, passed in (([{"severity": "major", "file": "foo.cpp", "description": "bug", "required_fix": "fix"}], True),
                               ([{"severity": "minor", "file": "foo.cpp", "description": "nit", "required_fix": "x"}], False)):
            def executor(model, cfg, role, prompt, *args, **kwargs):
                return _impl_done() if role == "implementor" else _review("REQUEST_CHANGES", issues, passed)

            verifier, _ = _verifier([True, True, True])
            outcome, task, _ = self._run(make_sample_queue(), executor, verifier)
            self.assertEqual(outcome, "blocked")
            self.assertEqual(task["attempts"], 3)

    def test_quick_lane_approves_without_a_reviewer(self) -> None:
        roles: list[str] = []

        def executor(model, cfg, role, prompt, *args, **kwargs):
            roles.append(role)
            return _impl_done()

        queue = make_sample_queue()
        queue["tasks"][0]["review"] = "none"
        verifier, _ = _verifier([True])
        outcome, task, _ = self._run(queue, executor, verifier)
        self.assertEqual(outcome, "done")
        self.assertEqual(roles, ["implementor"])
        self.assertEqual(task["history"][0]["reviewer"]["runner"], "orchestrator")

    def test_quick_lane_falls_back_to_light_review_without_checks(self) -> None:
        roles: list[str] = []
        prompts: list[str] = []

        def executor(model, cfg, role, prompt, *args, **kwargs):
            roles.append(role)
            prompts.append(prompt)
            return _impl_done() if role == "implementor" else _review("APPROVE", [])

        queue = make_sample_queue()
        queue["tasks"][0]["review"] = "none"
        outcome, task, _ = self._run(queue, executor, None)
        self.assertEqual(outcome, "done")
        self.assertEqual(roles, ["implementor", "reviewer"])
        self.assertIn("LIGHT REVIEW", prompts[1])
        self.assertEqual(task["history"][0]["reviewer"]["review_mode"], "light")

    def test_fast_tier_resolves_and_role_override_wins(self) -> None:
        fast = rq.resolve_model(self.models_cfg, "claude", "fast")
        self.assertEqual(fast.effort, self.models_cfg["runners"]["claude"]["tiers"]["fast"]["effort"])
        self.assertEqual(rq.resolve_model(self.models_cfg, "claude", "fast", competent_override="x").model, fast.model)
        self.assertEqual(rq.resolve_model(self.models_cfg, "claude", "fast", role_override="opus").model, "opus")
        self.assertEqual(rq.resolve_model(self.models_cfg, "claude", "smart", "s", "c", role_override="opus").model, "opus")
        with self.assertRaises(ValueError):
            rq.resolve_model(self.models_cfg, "claude", "turbo")

    def test_dirty_files_parses_stripped_porcelain_and_skips_queue(self) -> None:
        porcelain = "M gateway/web/play/index.html\n M orchestrator/queue.json\n?? new dir/file.js\nR  old.js -> renamed.js"
        original = rq.git_capture
        rq.git_capture = lambda repo_root, args, timeout=30: porcelain
        try:
            self.assertEqual(rq.dirty_files(Path(".")), {"gateway/web/play/index.html", "new dir/file.js", "renamed.js"})
        finally:
            rq.git_capture = original

    def test_scope_and_review_mode_validation(self) -> None:
        self.assertEqual(rq.outside_scope({"a/b.js", "docs/x.md", "c.go"}, ["a/", "c.go"]), ["docs/x.md"])
        queue = make_sample_queue()
        queue["tasks"][0]["review"] = "sometimes"
        self.assertTrue(any("invalid review mode" in e for e in rq.validate_queue(queue, self.models_cfg)))

    def test_bookkeeping_fields_may_be_omitted_but_not_malformed(self) -> None:
        queue = make_sample_queue()
        for field in ("attempts", "history"):
            del queue["tasks"][0][field]
        self.assertEqual(rq.validate_queue(queue, self.models_cfg), [])
        queue["tasks"][0]["attempts"] = -1
        queue["tasks"][1]["history"] = "none"
        errors = rq.validate_queue(queue, self.models_cfg)
        self.assertTrue(any("T1: attempts" in e for e in errors), errors)
        self.assertTrue(any("T2: history" in e for e in errors), errors)

    def _review_retry_run(self, first_review: rq.AgentInvocationResult) -> tuple[str, list[str], dict[str, Any]]:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            q_path = tmp_path / "queue.json"
            rq.atomic_write_json(q_path, make_sample_queue())
            calls: list[str] = []

            def executor(resolved, models_cfg, role, *rest):
                calls.append(role)
                if role == "implementor":
                    return rq.AgentInvocationResult(ok=True, exit_code=0, parsed={"status": "DONE", "summary": "done", "files_changed": [],
                                                    "checks_run": [], "blocked_reason": None},
                                                    stdout="", stderr="", error=None, command=["mock"], duration_sec=0.1)
                if calls.count("reviewer") == 1:
                    return first_review
                return rq.AgentInvocationResult(ok=True, exit_code=0, parsed={"verdict": "APPROVE", "summary": "ok", "acceptance_checks": [],
                                                "issues": [], "blocked_reason": None},
                                                stdout="", stderr="", error=None, command=["mock"], duration_sec=0.1)

            outcome = rq.run_single_task(queue_path=q_path, models_cfg=self.models_cfg, task_id="T1", impl_runner="claude",
                                         rev_runner="claude", runs_dir=tmp_path / "runs", executor=executor)
            return outcome, calls, rq.load_json(q_path)["tasks"][0]

    def test_reviewer_without_valid_json_is_retried_once_in_the_same_attempt(self) -> None:
        crashed = rq.AgentInvocationResult(ok=False, exit_code=1, parsed=None, stdout="", stderr="",
                                           error="claude exited with code 1 and no valid JSON result.", command=["mock"], duration_sec=0.1)
        outcome, calls, task = self._review_retry_run(crashed)
        self.assertEqual(outcome, "done")
        self.assertEqual(calls, ["implementor", "reviewer", "reviewer"])
        self.assertEqual(task["attempts"], 1)
        self.assertIn("no valid JSON", task["history"][0]["reviewer_retry_error"])

    def test_reviewer_timeout_is_not_retried(self) -> None:
        timed_out = rq.AgentInvocationResult(ok=False, exit_code=124, parsed=None, stdout="", stderr="",
                                             error="reviewer timed out after 1s", command=["mock"], duration_sec=1.0)
        outcome, calls, task = self._review_retry_run(timed_out)
        self.assertEqual(calls[:3], ["implementor", "reviewer", "implementor"])
        self.assertNotIn("reviewer_retry_error", task["history"][0])

    def test_prompts_forbid_unbounded_filesystem_searches(self) -> None:
        queue = make_sample_queue()
        task = queue["tasks"][0]
        impl = rq.build_implementor_prompt(queue, task, 1, 3)
        rev = rq.build_reviewer_prompt(queue, task, 1, 3, {"status": "DONE"}, "", "")
        for prompt in (impl, rev):
            self.assertIn(rq.BOUNDED_COMMANDS_RULE, prompt)
            self.assertIn("never `find /`", prompt)

    def test_run_defaults_missing_attempts_and_history(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            q_path = tmp_path / "queue.json"
            sample = make_sample_queue()
            for field in ("attempts", "history"):
                del sample["tasks"][0][field]
            rq.atomic_write_json(q_path, sample)
            outcome = rq.run_single_task(queue_path=q_path, models_cfg=self.models_cfg, task_id="T1", impl_runner="claude",
                                         rev_runner="claude", runs_dir=tmp_path / "runs", dry_run=True)
            self.assertEqual(outcome, "dry_run")
            outcome = rq.run_single_task(queue_path=q_path, models_cfg=self.models_cfg, task_id="T1", impl_runner="codex",
                                         rev_runner="codex", runs_dir=tmp_path / "runs",
                                         executor=lambda resolved, models_cfg, role, *rest: rq.AgentInvocationResult(
                                             ok=True, exit_code=0, parsed=(
                                                 {"status": "BLOCKED", "summary": "x", "files_changed": [], "checks_run": [], "blocked_reason": "stop"}),
                                             stdout="", stderr="", error=None, command=["mock"], duration_sec=0.1))
            self.assertEqual(outcome, "blocked")
            saved = rq.load_json(q_path)["tasks"][0]
            self.assertEqual(saved["attempts"], 1)
            self.assertEqual(len(saved["history"]), 1)

    @unittest.skipUnless(rq.os.name == "nt", "Windows PATH handling")
    def test_verify_prefix_puts_ucrt64_ahead_of_git_mingw64(self) -> None:
        env = {"PATH": r"C:\progs\emsdk;C:\progs\msys2\ucrt64\bin;C:\Windows\system32"}
        self.assertEqual(rq._verify_path_prefix(env), 'export PATH="/c/progs/msys2/ucrt64/bin:$PATH"; ')
        self.assertEqual(rq._verify_path_prefix({"PATH": r"C:\Windows\system32"}), "")


if __name__ == "__main__":
    unittest.main()
