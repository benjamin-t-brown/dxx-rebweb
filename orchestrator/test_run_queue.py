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
        self.assertEqual(oc_smart.model, "opencode/big-pickle")
        self.assertEqual(opencode_comp.runner, "opencode")
        self.assertEqual(opencode_comp.model, "opencode/big-pickle")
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
                self.assertIn("opencode/big-pickle", cmd_impl)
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


if __name__ == "__main__":
    unittest.main()
