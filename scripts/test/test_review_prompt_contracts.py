#!/usr/bin/env python3
"""Regression tests for review prompt guardrails."""

from __future__ import annotations

import json
import tomllib
import unittest
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[2]
FIXTURES_DIR = REPO_ROOT / "scripts" / "test" / "fixtures" / "review_prompt_contracts"


def read_text(relative_path: str) -> str:
    return (REPO_ROOT / relative_path).read_text()


class ReviewPromptContractTests(unittest.TestCase):
    def test_repeated_repair_requires_accepted_attempted_history_and_preserves_accounting(self):
        matching = read_text("codeinfo_markdown/identify_repeated_review_findings.md")
        research = read_text("codeinfo_markdown/research_and_fix_repeated_review_findings.md")
        shared = read_text("codeinfo_markdown/shared/repeated-review-repair.md")
        self.assertIn("--exclude-batch", matching)
        self.assertIn("expand --reference", matching)
        self.assertIn("positive accepted provenance", matching)
        self.assertIn("attempted repair", matching)
        self.assertIn("do not invoke Astra for uncertainty alone", matching)
        self.assertIn("return without querying history", matching)
        self.assertIn("false match returns to ordinary repair", research)
        self.assertIn("why the prior repair was reverted or incomplete", research)
        self.assertIn("both the reported defect", research)
        self.assertIn("run_agent_instruction", research)
        self.assertIn("coding_agent", research)
        self.assertIn("automated_testing_agent", research)
        self.assertIn("conversationId", research)
        self.assertIn("modelId", research)
        self.assertIn("never launch a duplicate worker", research)
        self.assertIn("One research invocation is allowed per batch", research)
        self.assertIn("never wait for human input", research)
        self.assertIn("Normal and stronger fixers must not redo", shared)
        self.assertIn("uncertainty alone does not invoke Astra", shared)
        self.assertIn("unresolved/uncertain research outcomes never justify", shared)
        self.assertIn("research-only repair commit makes the batch fix-bearing", shared)
        self.assertIn("stronger repair opportunity for its assigned findings", shared)
        self.assertIn("do not by themselves keep the repeated group running", shared)
        for name in (
            "implement_review_batch_direct_fixes.md",
            "implement_review_batch_remaining_fixes.md",
            "record_review_batch_outcome.md",
            "settle_agent_native_review_pass.md",
            "apply_agent_native_review_settlement.md",
            "audit_agent_native_review_settlement.md",
            "shared/completed-review-fix-task.md",
        ):
            with self.subTest(name=name):
                self.assertIn("shared/repeated-review-repair.md", read_text("codeinfo_markdown/" + name))

        for root in ("codeinfo_agents", "manual_testing/codeinfo_agents"):
            with self.subTest(root=root):
                config = read_text(f"{root}/research_agent_max/config.toml")
                prompt = read_text(f"{root}/research_agent_max/system_prompt.txt")
                research_config = tomllib.loads(config)
                coding_config = tomllib.loads(
                    read_text(f"{root}/coding_agent/config.toml")
                )
                testing_config = tomllib.loads(
                    read_text(f"{root}/automated_testing_agent/config.toml")
                )
                self.assertEqual(research_config["model"], "gpt-6.3-astra")
                self.assertNotEqual(coding_config["model"], "gpt-6.3-astra")
                self.assertNotEqual(testing_config["model"], "gpt-6.3-astra")
                self.assertIn('[mcp_servers.codeinfo_agents]', config)
                self.assertIn('${CODEINFO_AGENTS_MCP_PORT}', config)
                self.assertIn('tool_timeout_sec = 86400', config)
                self.assertIn('run_agent_instruction', prompt)
                self.assertIn('coding_agent', prompt)
                self.assertIn('automated_testing_agent', prompt)
                self.assertIn(
                    'Delegate ALL implementation, configuration, test authoring, '
                    'logging, and repairs to coding_agent, including one-line changes',
                    prompt,
                )
                self.assertIn('Do not implement changes yourself', prompt)
                self.assertIn(
                    'Delegate ALL builds, typechecks, test execution, lint, '
                    'formatting, and substantive documentation including Markdown '
                    'to automated_testing_agent',
                    prompt,
                )
                self.assertIn(
                    'It must not repair production code, configuration, wrappers, or tests',
                    prompt,
                )
                self.assertIn(
                    'coding_agent authors and repairs those files and delegates '
                    'all execution to the tester',
                    prompt,
                )
                self.assertIn(
                    'Default to focused checks for task-added or edited tests '
                    'and directly affected existing tests',
                    prompt,
                )
                self.assertIn(
                    'An explicit full-suite requirement in the assignment, task, '
                    'or repository overrides that default and must be fulfilled '
                    'through the tester',
                    prompt,
                )
                self.assertIn(
                    'Respect the current phase; do not proactively complete the '
                    'full Testing section or duplicate successful checks reserved '
                    'for later formal proof',
                    prompt,
                )

    def test_github_review_prompts_keep_imperfect_evidence_non_failing(
        self,
    ) -> None:
        classifier = read_text(
            "codeinfo_markdown/classify_pr_review_disposition.md"
        )
        external_gate = read_text(
            "codeinfo_markdown/external_review_evidence_gate.md"
        )

        for prompt in (classifier, external_gate):
            self.assertIn("shared/review-artifact-handoff.md", prompt)
            self.assertIn("non-empty regular file", prompt)
            self.assertRegex(prompt, r"(?i)complete.*normally")

        self.assertIn("incomplete_review_blockers", classifier)
        self.assertIn("deliberately failing the agent turn", classifier)
        self.assertIn("degrade the result to partial or unavailable", external_gate)
        self.assertIn("Do not discover another input", external_gate)

    def test_post_review_closeout_requires_completed_cycle_state(self) -> None:
        generator = read_text(
            "codeinfo_markdown/generate_or_update_minor_fix_revalidation_task.md"
        )
        closeout = read_text(
            "codeinfo_markdown/write_review_no_findings_closeout.md"
        )
        for text in (generator, closeout):
            self.assertIn("active-review-cycle.json", text)
            self.assertIn("review-initialization-failure.json", text)
            self.assertIn('status: "completed"', text)
            self.assertNotIn("parent_execution_id", text)
        self.assertIn("Recover Incomplete Story", generator)
        self.assertIn("one normal final whole-story revalidation task", generator)
        self.assertIn("not a no-findings review", closeout)

    def test_internal_review_prompts_bind_to_server_owned_identity(self) -> None:
        prompt_paths = (
            "codeinfo_markdown/review_evidence_gate/01-core.md",
            "codeinfo_markdown/code_review_findings/01-core.md",
            "codeinfo_markdown/review_findings_saturation.md",
            "codeinfo_markdown/review_blind_spot_challenge/01-core.md",
        )
        for prompt_path in prompt_paths:
            with self.subTest(prompt_path=prompt_path):
                text = read_text(prompt_path)
                self.assertIn("review_session_id", text)
                self.assertNotIn("parent_execution_id", text)
                self.assertIn("seven-digit", text)
                self.assertRegex(text, r"(?i)(never|may not|do not).*infer")

        classify_text = read_text(
            "codeinfo_markdown/classify_review_disposition.md"
        )
        self.assertIn("current-review-validation.json", classify_text)
        self.assertIn("review_session_id", classify_text)

    def test_review_prompts_never_infer_machine_identity(self) -> None:
        findings_text = read_text(
            "codeinfo_markdown/code_review_findings/01-core.md"
        )
        for forbidden_inference in (
            "Never derive a missing comparison-base identity",
            "`review_pass_id` is explicitly present",
            "explicitly identifies the head and comparison-base commits",
        ):
            self.assertIn(forbidden_inference, findings_text)

        for prompt_path in (
            "codeinfo_markdown/review_findings_saturation.md",
            "codeinfo_markdown/review_blind_spot_challenge/01-core.md",
        ):
            with self.subTest(prompt_path=prompt_path):
                text = read_text(prompt_path)
                self.assertIn(
                    "Never infer, normalize, or repair an identity field or prepared base",
                    text,
                )
                self.assertIn("descriptive remote/fallback context", text)

    def test_repair_and_visual_prompts_require_complete_review_scope(self) -> None:
        repair_text = read_text(
            "codeinfo_markdown/repair_review_workflow_state.md"
        )
        self.assertIn(
            "Before rebuilding review-disposition state from review artifacts",
            repair_text,
        )
        self.assertIn("preserve the blocker", repair_text)

        visual_text = read_text(
            "codeinfo_markdown/review_visual_design_conformance.md"
        )
        for scope_field in (
            "`repo_root`",
            "`branch`",
            "`branched_from`",
            "`comparison_base_ref`",
            "`review_context_sha256`",
            "`review_excluded_paths`",
        ):
            self.assertIn(scope_field, visual_text)

    def test_open_code_review_uses_agent_owned_generic_workspace_output(self) -> None:
        review_text = read_text(
            "codeinfo_markdown/run_open_code_review_workspace.md"
        )
        contract_text = read_text(
            "codeinfo_markdown/review_job_workspace_contract.md"
        )
        for required in (
            "ocr agent prepare",
            "ocr agent validate-comments",
            "ocr agent report",
            "planning/**",
            "output/",
            "self-describing review",
        ):
            self.assertIn(required, review_text)
        self.assertIn("There is no required review-result schema", contract_text)
        self.assertIn("Do not run a publisher", contract_text)
        self.assertIn("Do not invoke `publish_open_code_review.py`", review_text)
        self.assertIn("do not write `current-open-code-review.json`", review_text)

    def test_native_review_commands_wait_for_their_terminal_tool_result(self) -> None:
        contract = read_text(
            "codeinfo_markdown/review_job_workspace_contract.md"
        )
        codex = read_text("codeinfo_markdown/run_codex_review_workspace.md")
        open_code = read_text(
            "codeinfo_markdown/run_open_code_review_workspace.md"
        )

        for prompt in (contract, codex, open_code):
            self.assertIn("direct `exec_command`", prompt)
            self.assertIn("`session_id`", prompt)
            self.assertIn("`write_stdin`", prompt)
            self.assertRegex(prompt, r"(?i)do not relaunch")

        self.assertIn("terminal process result from either interface", codex)
        self.assertIn(
            "native-response file only after the process exits", codex
        )
        self.assertIn("before reading that command's output as complete", open_code)
        self.assertIn("starting the dependent command", open_code)

    def test_native_review_commands_keep_sessions_through_either_interface(self) -> None:
        contract = read_text(
            "codeinfo_markdown/review_job_workspace_contract.md"
        )
        codex = read_text("codeinfo_markdown/run_codex_review_workspace.md")
        open_code = read_text(
            "codeinfo_markdown/run_open_code_review_workspace.md"
        )

        for prompt in (contract, codex, open_code):
            self.assertIn("direct `exec_command`", prompt)
            self.assertIn("`session_id`", prompt)
            self.assertIn("`write_stdin`", prompt)
            self.assertIn("numeric `exit_code`", prompt)
            self.assertIn("`functions.exec`", prompt)
            self.assertIn("nested `tools.exec_command`", prompt)
            self.assertIn("nested `tools.write_stdin`", prompt)
            self.assertIn("Every nested call must be awaited", prompt)
            self.assertIn("its complete result emitted", prompt)
            self.assertIn("exact numeric `session_id`", prompt)
            self.assertIn("`cell_id`", prompt)
            self.assertIn("`functions.wait`", prompt)
            self.assertNotIn("Never wrap it in `functions.exec`", prompt)
            self.assertNotIn("never with `functions.exec`", prompt)
            self.assertRegex(prompt, r"(?i)never call.*for a completed cell")


        self.assertIn(
            "Completion of a JavaScript orchestration cell is not evidence",
            codex,
        )
        self.assertIn("numeric process exit status", codex)
        self.assertIn("write `Not reported`", codex)
        self.assertIn(
            "before reading that command's output as complete", open_code
        )

        verifier = read_text("codeinfo_markdown/verify_review_batch_jobs.md")
        self.assertIn("provider failure from lost process continuation", verifier)
        self.assertIn("numeric process exit status", verifier)
        self.assertIn("does not prove that the provider failed", verifier)

    def test_native_review_continuation_recovery_and_dependency_guards(self) -> None:
        contract = read_text("codeinfo_markdown/review_job_workspace_contract.md")
        for required in (
            "functions.wait` only for that running cell",
            "recover the awaited nested tool result",
            "Never call `functions.wait` for a completed cell",
            "does not replace native process polling",
            "Do not emit only stdout or a summary",
            "leave an unawaited promise",
            "Do not start a dependent command",
            "Lost continuation alone proves neither provider failure nor successful completion",
        ):
            self.assertIn(required, contract)
        codex = read_text("codeinfo_markdown/run_codex_review_workspace.md")
        self.assertIn("Retain the complete launcher and polling tool results under `work/`", codex)
        verifier = read_text("codeinfo_markdown/verify_review_batch_jobs.md")
        self.assertIn("Accept trustworthy terminal process evidence from direct", verifier)
        self.assertIn("awaited nested `tools.exec_command`", verifier)
        self.assertIn("cannot invent a missing numeric process exit status", verifier)
        self.assertIn("retained separate command outcomes", verifier)
        open_code = read_text("codeinfo_markdown/run_open_code_review_workspace.md")
        self.assertIn("`prepare` must exit before consuming its manifest", open_code)
        self.assertIn("attempt every reviewable bundle before `validate-comments`", open_code)
        self.assertIn("wait for validation to exit before `report`", open_code)

    def test_applicable_review_artifact_producers_verify_the_assigned_handoff(
        self,
    ) -> None:
        handoff = read_text(
            "codeinfo_markdown/shared/review-artifact-handoff.md"
        )
        for required in (
            "deliberately inapplicable requires no placeholder",
            "never reconstruct, repeatedly retype, or replace",
            "Do not search a sibling or lookalike batch",
            "at least one non-empty regular file",
            "do not require exact headings, fields, filenames, or schemas",
            "salvage every understandable fact",
            "degrade normally to an honest partial or unavailable result",
            "Never invent successful coverage",
        ):
            self.assertIn(required, handoff)

        output_owners = (
            "codeinfo_markdown/run_codex_review_workspace.md",
            "codeinfo_markdown/run_open_code_review_workspace.md",
            "codeinfo_markdown/run_cross_repository_review_workspace.md",
            "codeinfo_markdown/consolidate_deep_review_workspace.md",
        )
        for prompt_path in output_owners:
            with self.subTest(prompt_path=prompt_path):
                prompt = read_text(prompt_path)
                self.assertIn("assigned `output/`", prompt)
                self.assertIn("shared factual handoff contract", prompt)
                self.assertIn("destination is empty", prompt)

        always_applicable_batch_producers = (
            "codeinfo_markdown/reconcile_review_batch.md",
            "codeinfo_markdown/audit_review_batch_reconciliation.md",
            "codeinfo_markdown/audit_review_batch_scope_filter.md",
            "codeinfo_markdown/disposition_review_batch.md",
            "codeinfo_markdown/record_review_batch_outcome.md",
        )
        conditional_batch_producers = (
            "codeinfo_markdown/filter_review_batch_findings_to_story_scope.md",
            "codeinfo_markdown/authorize_review_batch_findings_for_story.md",
            "codeinfo_markdown/filter_review_batch_findings_by_materiality.md",
            "codeinfo_markdown/implement_review_batch_direct_fixes.md",
            "codeinfo_markdown/implement_review_batch_remaining_fixes.md",
        )
        for prompt_path in (
            *always_applicable_batch_producers,
            *conditional_batch_producers,
        ):
            with self.subTest(prompt_path=prompt_path):
                self.assertIn(
                    "shared/review-artifact-handoff.md",
                    read_text(prompt_path),
                )

        for prompt_path in conditional_batch_producers:
            with self.subTest(prompt_path=prompt_path):
                self.assertIn("applicable only", read_text(prompt_path))

        verifier = read_text("codeinfo_markdown/verify_review_batch_jobs.md")
        self.assertIn("assigned `output/` and `verification/`", verifier)
        self.assertIn("non-empty self-describing file", verifier)
        self.assertIn("link printed in an earlier chat response", verifier)

        job_contract = read_text(
            "codeinfo_markdown/review_job_workspace_contract.md"
        )
        self.assertIn("when the current step owns", job_contract)
        self.assertIn("Work-only stages", job_contract)

    def test_review_batch_file_readers_degrade_imperfect_evidence_without_failure(
        self,
    ) -> None:
        handoff = read_text(
            "codeinfo_markdown/shared/review-artifact-handoff.md"
        )
        for required in (
            "never by itself a reason to deliberately fail the agent turn",
            "salvage every understandable fact",
            "Triangulate those fragments",
            "non-failing best-effort outcome",
            "Return normally with a concise unavailable-handoff summary",
            "not fatal semantic gates",
        ):
            self.assertIn(required, handoff)

        job_contract = read_text(
            "codeinfo_markdown/review_job_workspace_contract.md"
        )
        verifier = read_text("codeinfo_markdown/verify_review_batch_jobs.md")
        for prompt in (job_contract, verifier):
            self.assertIn("If resolution fails", prompt)
            self.assertIn("salvage", prompt)
            self.assertIn("unavailable-handoff", prompt)
            self.assertIn("parent flow", prompt)
            self.assertIn("do not deliberately fail the turn", prompt)

        materiality = read_text(
            "codeinfo_markdown/filter_review_batch_findings_by_materiality.md"
        )
        outcome = read_text("codeinfo_markdown/record_review_batch_outcome.md")
        self.assertIn("first salvage every understandable fragment", materiality)
        self.assertIn("do not fail the turn", materiality)
        self.assertIn("is recovery work, not a dead end", outcome)
        self.assertIn("continue normally rather than failing the turn", outcome)

        batch_flow = json.loads(read_text("flows/review_batch.json"))
        file_reading_breaks = [
            nested
            for step in batch_flow["steps"]
            if step.get("type") == "startLoop"
            for nested in step["steps"]
            if nested.get("type") == "break"
            and str(nested.get("question", "")).startswith("Read ")
        ]
        self.assertEqual(len(file_reading_breaks), 6)
        for step in file_reading_breaks:
            with self.subTest(label=step["label"]):
                question = step["question"]
                if step["label"] == "Skip Review Repair When Disposition Accepts No Findings":
                    self.assertIn("empty accepted actionable set", question)
                    self.assertIn("unrelated history or review coverage", question)
                    self.assertIn("salvage every understandable fact", question.lower())
                    self.assertTrue(step.get("continueOnFailure"))
                    self.assertTrue(step.get("continueOnInvalidResponse"))
                    continue
                self.assertTrue(
                    "Missing, malformed, incomplete, contradictory, or unexpectedly formatted files"
                    in question
                    or "imperfect evidence" in question,
                    question,
                )
                normalized_question = question.lower()
                self.assertIn("salvage every understandable fact", normalized_question)
                self.assertTrue(
                    "never fail or stop because of them" in normalized_question
                    or "never fail or stop because of imperfect evidence"
                    in normalized_question,
                    question,
                )
                self.assertTrue(
                    "answer no when positive confirmation remains impossible"
                    in normalized_question
                    or "cannot establish the accepted set" in normalized_question,
                    question,
                )
                self.assertTrue(step.get("continueOnFailure"))
                self.assertTrue(step.get("continueOnInvalidResponse"))

    def test_multi_agent_review_stages_share_only_their_scheduler_job(self) -> None:
        contract_text = read_text(
            "codeinfo_markdown/review_job_workspace_contract.md"
        )

        self.assertIn("Do not use a provider-specific per-job locator", contract_text)
        self.assertIn("Internal agent identifiers are stages", contract_text)
        for sibling in ("Codex", "OpenCode", "cross-repository"):
            self.assertIn(sibling, contract_text)

    def test_review_workspace_prompts_use_only_the_canonical_batch_handoff(self) -> None:
        prompt_paths = (
            "codeinfo_markdown/verify_review_batch_jobs.md",
            "codeinfo_markdown/reconcile_review_batch.md",
            "codeinfo_markdown/filter_review_batch_findings_to_story_scope.md",
            "codeinfo_markdown/authorize_review_batch_findings_for_story.md",
            "codeinfo_markdown/filter_review_batch_findings_by_materiality.md",
            "codeinfo_markdown/audit_review_batch_scope_filter.md",
        )
        for prompt_path in prompt_paths:
            with self.subTest(prompt_path=prompt_path):
                text = read_text(prompt_path)
                self.assertIn(
                    'resolve --batch-handoff "$batch_handoff"',
                    text,
                )
                self.assertIn(
                    'check --batch-handoff "$batch_handoff"',
                    text,
                )
                self.assertNotIn("--batch-root", text)

        verifier = read_text("codeinfo_markdown/verify_review_batch_jobs.md")
        for runtime_owned in (
            "`batch-launch.md`",
            "shared `inputs/`",
            "every job directory",
            "every `job.md`",
        ):
            self.assertIn(runtime_owned, verifier)
        self.assertIn("Do not create, replace, or rewrite them", verifier)

        job_contract = read_text(
            "codeinfo_markdown/review_job_workspace_contract.md"
        )
        self.assertIn("assign them once to local path variables", job_contract)
        self.assertIn("confirm it remains inside the assigned job directory", job_contract)
        self.assertNotIn("--batch-root", job_contract)

    def test_batch_findings_list_every_review_and_optional_token_categories(self) -> None:
        contract = read_text(
            "codeinfo_markdown/shared/review-findings-plan-record.md"
        )
        for required in (
            "Reviews attempted",
            "Input tokens",
            "Cached input tokens",
            "Output tokens",
            "At least <known sum> reported; incomplete",
            "including jobs that found nothing",
            "Keep one batch block even when both finding categories are empty",
        ):
            self.assertIn(required, contract)
        self.assertIn(
            "Cached input is part of the input category and must never be added",
            contract,
        )

        for prompt_path in (
            "codeinfo_markdown/verify_review_batch_jobs.md",
            "codeinfo_markdown/reconcile_review_batch.md",
            "codeinfo_markdown/audit_review_batch_reconciliation.md",
            "codeinfo_markdown/record_review_batch_outcome.md",
            "codeinfo_markdown/settle_agent_native_review_pass.md",
            "codeinfo_markdown/apply_agent_native_review_settlement.md",
            "codeinfo_markdown/audit_agent_native_review_settlement.md",
        ):
            with self.subTest(prompt_path=prompt_path):
                text = read_text(prompt_path)
                self.assertIn("cached input", text.lower())
                self.assertIn("usage", text.lower())

        codex_prompt = read_text(
            "codeinfo_markdown/run_codex_review_workspace.md"
        )
        self.assertIn("JSONL stdout", codex_prompt)
        self.assertIn("work/review-usage/native-codex.md", codex_prompt)
        self.assertIn("Do not include this wrapper agent's own usage", codex_prompt)

        copilot_flow = json.loads(read_text("flows/copilot_review.json"))
        self.assertEqual(
            copilot_flow["steps"],
            [
                {
                    "type": "runCopilotReview",
                    "label": "Run Copilot Workspace Review",
                    "markdownFile": "copilot_review_instructions.md",
                }
            ],
        )
        copilot_policy = read_text(
            "codeinfo_markdown/copilot_review_instructions.md"
        )
        copilot_step = read_text("server/src/flows/copilotReviewStep.ts")
        copilot_launcher = read_text("server/src/copilot/reviewLauncher.ts")
        self.assertIn("immutable scheduler-owned review input", copilot_step)
        self.assertIn("Harness-owned review policy", copilot_step)
        self.assertIn("Do not modify source files", copilot_policy)
        self.assertIn("planning/**", copilot_policy)
        self.assertIn("harness codeinfo_markdown directory", copilot_step)
        self.assertIn("copilot-review-instructions.md", copilot_launcher)
        self.assertIn("runCopilotReview(", copilot_step)
        self.assertIn("signal", copilot_step)
        self.assertIn("--no-remote-export", copilot_launcher)
        self.assertIn("'--allow-all'", copilot_launcher)
        self.assertIn("planning/**", copilot_launcher)
        self.assertIn("Do not modify source files", copilot_launcher)

    def test_partial_reviewer_coverage_fails_forward_without_tasking(self) -> None:
        classify_text = read_text(
            "codeinfo_markdown/classify_review_disposition.md"
        )
        disposition_text = read_text("codeinfo_markdown/review_disposition.md")

        self.assertIn("non-blocking entry in `classification_notes`", classify_text)
        self.assertIn(
            "do not create an `incomplete_review_blockers` entry solely for that lost coverage",
            classify_text,
        )
        self.assertIn("only when no reviewer is usable", classify_text)
        self.assertIn("rather than creating plan work", disposition_text)

    def test_core_findings_prompt_defines_scope_impact_taxonomy(self) -> None:
        text = read_text("codeinfo_markdown/code_review_findings/01-core.md")
        self.assertIn("Scope Impact", text)
        self.assertIn("behavioral_regression", text)
        self.assertIn("correctness_bug", text)
        self.assertIn("proof_gap", text)
        self.assertIn("cleanup_preference", text)
        self.assertIn("unknown_scope_impact", text)
        self.assertIn("must not stop", text)

    def test_config_contract_prompt_discourages_behavior_changing_cleanup(self) -> None:
        text = read_text(
            "codeinfo_markdown/code_review_findings/generic_adversarial/03-config-compatibility-and-contracts.md"
        )
        self.assertIn("known to work", text)
        self.assertIn("cleanup_preference", text)
        self.assertIn("working-folder selection", text)

    def test_evidence_gate_requires_runtime_contract_preservation_matrix(self) -> None:
        text = read_text("codeinfo_markdown/review_evidence_gate/01-core.md")
        self.assertIn("Runtime Contract Preservation Matrix", text)
        self.assertIn("folder browsing", text)
        self.assertIn("healthchecks, env dumps, or container-inspect output", text)

        checklist_text = read_text(
            "codeinfo_markdown/review_evidence_gate/proof_and_risk/05-test-proof-and-adversarial-checklist.md"
        )
        self.assertIn("non-default representative value", checklist_text)
        self.assertIn("validator, discovery route, provider flag sanitizer, execution route, or provider interface", checklist_text)
        self.assertIn("runtime-config overlay or an explicit contract narrowing", checklist_text)

    def test_blind_spot_command_includes_changed_hunk_runtime_scan(self) -> None:
        command = json.loads(
            read_text("codeinfo_agents/review_agent/commands/review_blind_spot_challenge.json")
        )
        markdown_files = [item["markdownFile"] for item in command["items"]]
        self.assertIn(
            "review_blind_spot_challenge/focused_challenge/05-changed-hunk-runtime-regressions.md",
            markdown_files,
        )

    def test_changed_hunk_runtime_scan_covers_expected_regression_types(self) -> None:
        text = read_text(
            "codeinfo_markdown/review_blind_spot_challenge/focused_challenge/05-changed-hunk-runtime-regressions.md"
        )
        self.assertIn("drop preserved identifiers", text)
        self.assertIn("malformed input", text)
        self.assertIn("shell, launcher, or runtime feature", text)
        self.assertIn("label honestly describes", text)
        self.assertIn("lazy resolution", text)
        self.assertIn("lost preserved identifiers", text)
        self.assertIn("malformed TOML", text)
        self.assertIn("non-POSIX features such as `local`", text)
        self.assertIn("silently dropped, narrowed, or translated differently", text)
        self.assertIn("validator, discovery route, provider flag sanitizer, execution route, or provider interface", text)
        self.assertIn("non-default enum-like provider flag value, such as `cached`", text)
        self.assertIn("Do not use this check as permission to reopen unrelated env, compose, or startup cleanup", text)

    def test_disposition_and_tasking_prompts_gate_cleanup_only_runtime_rewrites(self) -> None:
        classify_text = read_text("codeinfo_markdown/classify_review_disposition.md")
        disposition_text = read_text("codeinfo_markdown/review_disposition.md")
        task_up_text = read_text("codeinfo_markdown/task_up/02-preflight.md")
        task_audit_text = read_text(
            "codeinfo_markdown/task_up/11-review-preemption-audit.md"
        )

        self.assertIn("cleanup_preference", classify_text)
        self.assertIn("known-working runtime contract", classify_text)
        self.assertIn("unknown_scope_impact", classify_text)
        self.assertIn("normalize it to `unknown_scope_impact`", classify_text)
        self.assertIn("cleanup_preference", disposition_text)
        self.assertIn("known-working behavior", disposition_text)
        self.assertIn("must not be absorbed", disposition_text)
        self.assertIn("do not suppress the finding", disposition_text)
        self.assertIn("known-working runtime contract", task_up_text)
        self.assertIn("explicit reproduced defect", task_up_text)
        self.assertIn("continue task-up normally", task_up_text)
        self.assertIn("Missing or malformed `Scope Impact` metadata", task_audit_text)

    def test_external_review_findings_keep_existing_top_level_outcomes(self) -> None:
        external_text = read_text("codeinfo_markdown/external_review_findings.md")
        saturation_text = read_text("codeinfo_markdown/external_review_findings_saturation.md")

        self.assertIn("an endorsed finding", external_text)
        self.assertIn("a partially valid but non-reopening concern", external_text)
        self.assertIn("a rejected comment", external_text)
        self.assertIn("Do not replace them with a new top-level taxonomy", external_text)
        self.assertIn("endorsed, partially valid, and rejected external-comment reasoning", saturation_text)

    def test_external_review_findings_split_issue_validity_from_remedy_compatibility(self) -> None:
        external_text = read_text("codeinfo_markdown/external_review_findings.md")
        preserve_text = read_text(
            "codeinfo_markdown/preserve_external_review_adjudication_trail.md"
        )

        self.assertIn('follow `"$CODEINFO_ROOT/codeinfo_markdown/shared/story_behavior_lock.md"`', external_text)
        self.assertIn("External Issue Validity", external_text)
        self.assertIn("External Remedy Compatibility", external_text)
        self.assertIn("Story Scope Handling", external_text)
        self.assertIn("endorse_but_constrain_fix", external_text)
        self.assertIn("Fix Constraint:", external_text)
        self.assertIn(
            'Do not describe an endorsed finding with a rejected remedy as "not accepted as a finding."',
            external_text,
        )
        self.assertIn(
            "comments kept as endorsed findings whose suggested remedy was rejected as out-of-scope",
            external_text,
        )
        self.assertNotIn("why they were not accepted as findings", external_text)
        self.assertIn("underlying issue was adopted as an endorsed finding but whose suggested remedy was rejected as out-of-scope", preserve_text)

    def test_classifier_and_follow_up_prompts_preserve_constrained_external_findings(self) -> None:
        classify_text = read_text("codeinfo_markdown/classify_review_disposition.md")
        minor_fix_text = read_text("codeinfo_markdown/fix_next_minor_review_finding.md")
        task_up_text = read_text("codeinfo_markdown/ensure_review_findings_became_tasks.md")
        document_minor_text = read_text("codeinfo_markdown/document_minor_review_fix.md")

        self.assertIn("suggested fix is outside approved story scope", classify_text)
        self.assertIn("preserving the fix constraint in the finding's routing reason", classify_text)
        self.assertIn("routed `reason` as the binding downstream contract", minor_fix_text)
        self.assertIn("Do not go back to the findings artifact or external-review adjudication trail", minor_fix_text)
        self.assertIn("attempt that alternative fix first", minor_fix_text)
        self.assertIn("Do not use this out-of-scope path merely because the reviewer's preferred remedy is out-of-scope", minor_fix_text)
        self.assertIn("preserve that constraint when writing the escalated task-required entry", document_minor_text)
        self.assertIn("treat that routed `reason` as the authoritative downstream wording", task_up_text)
        self.assertIn("external reviewer's proposed remedy is out-of-scope but the underlying issue remains current-story actionable", task_up_text)
        self.assertIn("must not restate the out-of-scope remedy as the implementation contract", task_up_text)

    def test_external_review_saturation_preserves_constraint_metadata(self) -> None:
        saturation_text = read_text(
            "codeinfo_markdown/external_review_findings_saturation.md"
        )

        self.assertIn("Preserve any external-review constraint metadata", saturation_text)
        self.assertIn("`External Issue Validity`", saturation_text)
        self.assertIn("`External Remedy Compatibility`", saturation_text)
        self.assertIn("`Story Scope Handling`", saturation_text)
        self.assertIn("`Fix Constraint`", saturation_text)
        self.assertIn("carry forward an equivalent `Fix Constraint`", saturation_text)

    def test_only_exact_cleanup_preference_gets_the_narrowing_behavior(self) -> None:
        classify_text = read_text("codeinfo_markdown/classify_review_disposition.md")
        disposition_text = read_text("codeinfo_markdown/review_disposition.md")

        self.assertIn("Only when a finding explicitly says `Scope Impact: cleanup_preference`", classify_text)
        self.assertIn("exact `Scope Impact` is `cleanup_preference`", disposition_text)
        self.assertIn("If `Scope Impact` is missing, malformed, or unrecognized", disposition_text)

    def test_complete_cycle_uses_repeated_and_one_shot_generic_review_batches(self) -> None:
        cycle = json.loads(read_text("flows/two_phase_review_cycle.json"))
        repeated_loop = next(
            step
            for step in cycle["steps"]
            if step.get("label") == "Repeated Review Group"
        )
        initializer = cycle["steps"][0]
        repeated_wave = next(
            step
            for step in repeated_loop["steps"]
            if step["type"] == "subflowWave"
        )
        one_shot_waves = [
            step
            for step in cycle["steps"]
            if step.get("label") == "Run One-Shot Generic Review Batch"
        ]
        cycle_text = json.dumps(cycle)

        self.assertEqual(initializer["type"], "initializeReviewCycle")
        self.assertEqual(initializer["mode"], "final")
        self.assertEqual(repeated_loop["maxIterations"], 5)
        self.assertEqual(repeated_wave["groups"][0]["flowName"], "review_batch")
        repeated_groups = repeated_wave["groups"][0]["bindings"]["inputValues"][
            "review_groups"
        ]
        self.assertEqual(
            repeated_groups[0]["flowNames"], ["codex_review", "open_code_review"]
        )
        self.assertEqual(repeated_groups[1]["flowName"], "cross_repository_review")
        self.assertEqual(len(one_shot_waves), 1)
        one_shot_groups = one_shot_waves[0]["groups"][0]["bindings"][
            "inputValues"
        ]["review_groups"]
        self.assertEqual(one_shot_groups[0]["flowNames"], ["review_artifacts_main"])
        settlement_steps = [
            step
            for step in cycle["steps"]
            if step.get("identifier") == "review_settler"
        ]
        self.assertTrue(settlement_steps)
        self.assertTrue(
            all(step["agentType"] == "tasking_agent" for step in settlement_steps)
        )
        self.assertNotIn('"reviewPhase"', cycle_text)
        self.assertNotIn('"prepareReviewSet"', cycle_text)

    def test_settlement_auditor_records_only_explicit_cycle_control_state(self) -> None:
        audit_text = read_text(
            "codeinfo_markdown/audit_agent_native_review_settlement.md"
        )
        recorder_text = read_text("scripts/record_review_cycle_outcome.py")

        self.assertIn("record_review_cycle_outcome.py", audit_text)
        self.assertIn("--status completed", audit_text)
        self.assertIn("--status incomplete --reason", audit_text)
        self.assertIn("every supported finding", audit_text)
        self.assertNotIn("review-result schema", audit_text)
        self.assertNotIn("reviewer count", recorder_text)
        self.assertNotIn("output_dir", recorder_text)
        self.assertNotIn("reconciliation", recorder_text)

    def test_testing_prompts_reject_contract_shape_only_proof(self) -> None:
        ensure_text = read_text(
            "codeinfo_markdown/ensure_task_testing_matches_current_contract.md"
        )
        compact_text = read_text(
            "codeinfo_markdown/review_task_enhancement/09-compact-proof-and-testing.md"
        )
        self.assertIn("contract-shape assertions alone", ensure_text)
        self.assertIn("preserved behavior proof", ensure_text)
        self.assertIn("contract-shape assertions", compact_text)

    def test_internal_review_stacks_use_bounded_plan_profiles(self) -> None:
        evidence = read_text("codeinfo_markdown/review_evidence_gate/01-core.md")
        findings = read_text("codeinfo_markdown/code_review_findings/01-core.md")
        saturation = read_text("codeinfo_markdown/review_findings_saturation.md")
        blind_spot = read_text(
            "codeinfo_markdown/review_blind_spot_challenge/01-core.md"
        )

        self.assertIn("shared/bounded-plan-read.md", evidence)
        self.assertIn('plan_sections.py" --profile review-evidence', evidence)
        self.assertIn("Runtime Contract Preservation Matrix", evidence)
        self.assertIn("final-task proof details", evidence)

        self.assertIn("shared/bounded-plan-read.md", findings)
        self.assertIn('plan_sections.py" --profile review-findings', findings)
        self.assertIn("--task-number <number>", findings)
        self.assertIn("perform the actual review", findings)

        self.assertIn("shared/bounded-plan-read.md", saturation)
        self.assertIn('plan_sections.py" --profile review-findings', saturation)
        self.assertIn("same-class sibling", saturation)

        self.assertIn("shared/bounded-plan-read.md", blind_spot)
        self.assertIn('plan_sections.py" --profile review-findings', blind_spot)
        self.assertIn("blind-spot challenge", blind_spot)

        for text in (evidence, findings, saturation, blind_spot):
            self.assertNotIn("re-open that exact plan", text.lower())
            self.assertNotIn("re-open the exact relative `plan_path`", text.lower())

    def test_review_created_task_scope_prompt_requires_disk_rereads_and_section_gates(
        self,
    ) -> None:
        text = read_text("codeinfo_markdown/repair_review_created_task_scope.md")

        self.assertIn("Read `codeInfoStatus/flow-state/current-plan.json` from disk first", text)
        self.assertIn("Read `codeInfoStatus/flow-state/review-disposition-state.json` from disk after `current-plan.json`", text)
        self.assertIn("shared/bounded-plan-read.md", text)
        self.assertIn("plan_sections.py\" --profile review-tasking", text)
        self.assertIn("Do not answer from conversational memory", text)
        self.assertIn("After making any repair edit, rerun the same bounded review-tasking query", text)
        self.assertIn("This step runs only after a separate loop preflight", text)
        self.assertIn("If the context became unusable after the loop preflight", text)
        self.assertIn("Task Exit Criteria", text)
        self.assertIn("Addresses Findings", text)
        self.assertIn("Risk Ownership", text)
        self.assertIn("Owner Map", text)
        self.assertIn("Requirement-To-Proof Mapping", text)
        self.assertIn("Testing", text)
        self.assertIn("Manual Testing Guidance", text)
        self.assertIn("Implementation Notes", text)
        self.assertIn("restores previously approved or preserved behavior", text)

    def test_review_findings_scope_filter_prompt_repairs_stale_blocker_state(self) -> None:
        text = read_text("codeinfo_markdown/filter_review_findings_to_story_scope.md")

        self.assertIn("Read `codeInfoStatus/flow-state/current-plan.json` from disk first", text)
        self.assertIn("Read `codeInfoStatus/flow-state/review-disposition-state.json` from disk after `current-plan.json`", text)
        self.assertIn("shared/bounded-plan-read.md", text)
        self.assertIn("plan_sections.py\" --profile review-scope", text)
        self.assertIn("Read `\"$CODEINFO_ROOT/codeinfo_markdown/shared/story_behavior_lock.md\"`", text)
        self.assertIn("make no edits and treat this step as a clean skip", text)
        self.assertIn("optional evidence inputs", text)
        self.assertIn("Do not preserve an `incomplete_review_blocker`", text)
        self.assertIn("Remove or reclassify any blocker entry", text)
        self.assertIn("needs_task_up_path` remains true only because an `incomplete_review_blocker` tied solely to a rejected finding was preserved", text)
        self.assertIn("safe_to_exit_review_loop_without_tasking` remains false only because a blocker tied solely to a rejected finding was preserved", text)
        self.assertIn("no `incomplete_review_blocker` or `operationally_blocked_minor_finding` remains solely because a rejected finding used to justify it", text)

    def test_agent_native_batch_scope_filter_reuses_policy_and_preserves_removals(
        self,
    ) -> None:
        batch_filter = read_text(
            "codeinfo_markdown/filter_review_batch_findings_to_story_scope.md"
        )
        disposition = read_text("codeinfo_markdown/disposition_review_batch.md")
        materiality = read_text(
            "codeinfo_markdown/filter_review_batch_findings_by_materiality.md"
        )
        authorization = read_text(
            "codeinfo_markdown/authorize_review_batch_findings_for_story.md"
        )

        self.assertIn(
            "codeinfo_markdown/filter_review_findings_to_story_scope.md",
            batch_filter,
        )
        for policy_section in (
            "<filter_purpose>",
            "<rejection_gates>",
            "<required_non_rejection_rule>",
            "<authoritative_findings_rule>",
            "<ambiguity_rules>",
            "<follow_up_capture_rule>",
        ):
            self.assertIn(policy_section, batch_filter)
        self.assertIn("shared/bounded-plan-read.md", batch_filter)
        self.assertIn("shared/story_behavior_lock.md", batch_filter)
        self.assertIn('plan_sections.py\" --profile review-scope', batch_filter)
        self.assertIn("scope-filtered-findings.md", batch_filter)
        self.assertIn("leave the reconciliation unchanged", batch_filter)
        self.assertIn("Do not modify anything under a job's", batch_filter)
        self.assertIn("Remove a fully out-of-scope finding only", batch_filter)
        self.assertIn("narrow the actionable reconciliation entry", batch_filter)
        self.assertIn("Always write", batch_filter)
        self.assertIn("every original actionable finding", batch_filter)
        self.assertIn("Do not assume a provider list, expected reviewer count", batch_filter)

        self.assertIn("separate positive authorization gate", authorization)
        self.assertIn(
            "current top-level story Description, Acceptance Criteria, or Out Of Scope",
            authorization,
        )
        self.assertIn("counterfactual test", authorization)
        self.assertIn("Technical validity and positive story authorization", authorization)
        self.assertIn("cap, quota, threshold, timeout, retry count", authorization)
        self.assertIn("scope-authorized-findings.md", authorization)
        self.assertIn("Missing authorization must never be described as approval", authorization)
        self.assertIn("Keep it self-describing", authorization)

        self.assertIn("scope-filtered-findings.md", disposition)
        self.assertIn("scope-authorized-findings.md", disposition)
        self.assertIn("materiality-filtered-findings.md", disposition)
        self.assertIn("Never restore, direct-fix, or task it", disposition)
        self.assertIn("Ignored for This Story", disposition)
        self.assertIn("survivors from the last applicable audited gate", disposition)
        self.assertIn("Deduplicate by stable identity and meaning", disposition)

        self.assertIn("surviving positively authorized finding", materiality)
        self.assertIn("concrete supported scenario", materiality)
        self.assertIn("Meaningful impact", materiality)
        self.assertIn("Value proportionate to change risk", materiality)
        self.assertIn("Borderline", materiality)
        self.assertIn("Do not invent numeric", materiality)
        self.assertIn("materiality-filtered-findings.md", materiality)
        self.assertIn("Do not modify implementation code", materiality)
        self.assertIn("completed, partial, or unavailable", materiality)

    def test_materiality_requires_production_reachability_or_concrete_security(
        self,
    ) -> None:
        materiality = read_text(
            "codeinfo_markdown/filter_review_batch_findings_by_materiality.md"
        )
        behavior_lock = read_text(
            "codeinfo_markdown/shared/story_behavior_lock.md"
        )
        reachability = materiality.split("2. **Realistic reachability**", 1)[1]
        reachability = reachability.split("3. **Meaningful impact**", 1)[0]
        for requirement in (
            "Supported-workflow route",
            "actual user operation",
            "actual application-produced inputs and invariants",
            "upstream checks",
            "earlier validation or rejection",
            "Documented supported assumptions bind reviewers",
            "A synthetic test proves behavior, not realistic reachability",
            "ordinary supported inputs",
            "synthetic normal valid input failure remains eligible",
            "No observed production incident is required",
            "Credible-security route",
            "reviewed story-owned server surface",
            "attacker access and permissions",
            "vulnerable operation",
            "auth bypass, unauthorized changes, code execution, or resource exhaustion",
            "Crafted malicious requests need not originate from the UI",
            "upstream authorization, validation, or resource controls",
            "smallest authorized repair effectively prevents",
            "Merely accepting malformed data is not security evidence",
            "permissions the attacker cannot obtain",
            "unrelated or pre-existing security repairs",
            "explicit scope exclusions",
        ):
            with self.subTest(requirement=requirement):
                self.assertIn(requirement, reachability)
        for requirement in (
            "Supported Assumptions And Security Repairs",
            'A broad requirement to "validate" does not authorize invented caps',
            "exact current approved story authority",
            "story must own the affected behavior seam",
            "not blanket authority",
            "pre-existing server security repairs",
            "Current approved scope is authoritative",
            "non-actionable evidence without a task, blocker, or repair continuation",
        ):
            with self.subTest(requirement=requirement):
                self.assertIn(requirement, behavior_lock)

    def test_materiality_distinguishes_lasting_complexity_from_repair_difficulty(
        self,
    ) -> None:
        materiality = read_text(
            "codeinfo_markdown/filter_review_batch_findings_by_materiality.md"
        )
        proportionality = materiality.split(
            "4. **Value proportionate to change risk**", 1
        )[1].split("## Findings normally below", 1)[0]
        for requirement in (
            "Qualitatively weigh practical impact and likelihood",
            "permanent branches, scans, allocations, duplicated validation",
            "configuration, new reject behavior, and maintenance",
            "Do not invent numeric probability thresholds",
            "extremely rare low-impact issue",
            "substantial permanent machinery",
            "rare credible severe security or data-loss",
            "Distinguish repair difficulty from lasting complexity",
            "Do not evade a material necessary fix",
            "new evidence disproves reachability",
            "disproportionately complex lasting machinery for negligible impact",
            "Research effort alone",
        ):
            with self.subTest(requirement=requirement):
                self.assertIn(requirement, proportionality)
        self.assertIn("## Unused-code exception", materiality)
        self.assertIn("Removal must preserve required side effects", materiality)
        self.assertIn("survivor-only", materiality.lower())
        self.assertIn("Earlier removals are an append-only", materiality)
        self.assertIn("immutable job evidence was unchanged", materiality)
        self.assertIn("Uncertain reachability remains non-actionable", materiality)
        self.assertIn("do not create a task, continue repair", materiality)

    def test_policy_consumers_apply_central_routes_without_changing_gate_roles(
        self,
    ) -> None:
        for filename in (
            "authorize_review_batch_findings_for_story.md",
            "audit_review_batch_scope_filter.md",
            "disposition_review_batch.md",
            "implement_review_batch_direct_fixes.md",
            "implement_review_batch_remaining_fixes.md",
            "research_and_fix_repeated_review_findings.md",
        ):
            with self.subTest(filename=filename):
                prompt = read_text("codeinfo_markdown/" + filename)
                self.assertIn("shared/story_behavior_lock.md", prompt)
                self.assertIn("filter_review_batch_findings_by_materiality.md", prompt)
        legacy = read_text("codeinfo_markdown/filter_review_findings_to_story_scope.md")
        gates = legacy.split("<rejection_gates>", 1)[1].split(
            "</rejection_gates>", 1
        )[0]
        self.assertIn("Supported Assumptions And Security Repairs", gates)
        self.assertIn("crafted malicious request", gates)
        self.assertIn("explicit Out Of Scope restrictions", gates)
        self.assertIn("does not replace positive authorization or materiality", gates)
        batch = read_text("codeinfo_markdown/filter_review_batch_findings_to_story_scope.md")
        self.assertIn("legacy `<rejection_gates>`", batch)
        self.assertIn("Do not silently remove", batch)
        self.assertIn("lacking UI origin", batch)
        self.assertIn("survivor-only rules", batch)
        audit = read_text("codeinfo_markdown/audit_review_batch_scope_filter.md")
        for requirement in (
            "Independently challenge the supported production path",
            "upstream rejection",
            "attacker access and permissions",
            'Do not trust a "security" label',
            "effective proportional minimal repair",
            "preserve uncertainty as non-actionable",
        ):
            with self.subTest(requirement=requirement):
                self.assertIn(requirement, audit)

    def test_all_repair_paths_reassess_materiality_without_evading_necessary_fixes(
        self,
    ) -> None:
        for filename in (
            "implement_review_batch_direct_fixes.md",
            "implement_review_batch_remaining_fixes.md",
            "research_and_fix_repeated_review_findings.md",
        ):
            with self.subTest(filename=filename):
                prompt = read_text("codeinfo_markdown/" + filename)
                self.assertIn("Repair difficulty alone does not excuse", prompt)
                self.assertIn("Fresh evidence disproving reachability", prompt)
                self.assertIn("disproportionate lasting machinery for negligible impact", prompt)
                self.assertIn("gate conflict", prompt)
                self.assertIn("non-actionable preservation", prompt)
                self.assertIn("task or repair continuation", prompt)
        stronger = read_text("codeinfo_markdown/implement_review_batch_remaining_fixes.md")
        self.assertNotIn("Complexity, an apparent implementation decision", stronger)
        self.assertIn("while authorization and materiality remain evidenced", stronger)
        self.assertIn("fresh evidence removes authorization or materiality", stronger)
        self.assertIn("Continue while any untried evidence source", stronger)
        repeated = read_text("codeinfo_markdown/research_and_fix_repeated_review_findings.md")
        self.assertIn("Pass these central rules in every worker request", repeated)
        self.assertIn("Historical acceptance, tasks, commits, and tests are evidence only", repeated)

    def test_materiality_security_fixture_covers_bounded_semantic_decisions(
        self,
    ) -> None:
        fixture = (FIXTURES_DIR / "materiality-and-security.md").read_text()
        normalized = " ".join(fixture.split())
        self.assertIn("not retrospective production findings", normalized)
        self.assertIn("Bounded read-only exercise", fixture)
        self.assertIn("not proof that a model or production flow", normalized)
        self.assertIn("Do not inspect a production story, run commands", normalized)
        self.assertIn("story_behavior_lock.md", fixture)
        self.assertIn("filter_review_batch_findings_by_materiality.md", fixture)
        outcomes = {
            "Overlapping head/body painted UVs": "rejected",
            "UV2": "rejected",
            "Nondefault UV transforms": "rejected",
            "0.015 guide-root scalp distance": "rejected",
            "Full server PNG decode solely for validity after browser decode": "rejected",
            "Unusable unused external scalp after usable embedded scalp selection": "rejected",
            "Genuine combined-hair-budget failure": "accepted",
            "Extremely rare low-impact issue with permanent machinery": "rejected",
            "Synthetic normal valid input failure": "accepted",
            "Credible malicious request auth bypass": "accepted",
            "Credible malicious request resource attack": "accepted",
            "Malformed unused data alone": "rejected",
            "Rare credible data loss": "accepted",
            "Uncertain reachability": "non-actionable",
            "Attacker permissions and scope challenge": "rejected",
            "Reachable pre-existing auth bypass outside story scope": "rejected for this story",
            "Upstream rejection prevents supported failure": "rejected",
        }
        for title, outcome in outcomes.items():
            with self.subTest(title=title):
                marker = "## " + title + "\n"
                self.assertEqual(fixture.count(marker), 1)
                case = fixture.split(marker, 1)[1].split("\n## ", 1)[0]
                self.assertIn("- Expected outcome: " + outcome + ".", case)
                self.assertIn("- Scope/evidence:", case)
                self.assertIn("- Proposed remedy:", case)
                if title in list(outcomes)[:6]:
                    self.assertIn("explicitly OUT OF SCOPE", case)

    def test_review_acceptance_requires_a_proven_in_scope_repair_seam(
        self,
    ) -> None:
        detailed_negative = read_text(
            "codeinfo_markdown/filter_review_findings_to_story_scope.md"
        )
        batch_negative = read_text(
            "codeinfo_markdown/filter_review_batch_findings_to_story_scope.md"
        )
        authorization = read_text(
            "codeinfo_markdown/authorize_review_batch_findings_for_story.md"
        )
        materiality = read_text(
            "codeinfo_markdown/filter_review_batch_findings_by_materiality.md"
        )
        audit = read_text(
            "codeinfo_markdown/audit_review_batch_scope_filter.md"
        )
        disposition = read_text("codeinfo_markdown/disposition_review_batch.md")
        inline_fixer = read_text(
            "codeinfo_markdown/fix_next_minor_review_finding.md"
        )

        for prompt in (detailed_negative, batch_negative, authorization, audit):
            self.assertIn(
                "technical observation", prompt
            )
            self.assertIn("demonstrated consequence", prompt)
            self.assertIn("proposed remedy", prompt)

        self.assertIn(
            "Authorization of an outcome does not authorize every implementation mechanism",
            detailed_negative,
        )
        self.assertIn("current-HEAD repository evidence", detailed_negative)
        self.assertIn(
            "every demonstrated repair requires a mechanism excluded by Out Of Scope",
            detailed_negative,
        )

        for prompt in (authorization, audit, disposition):
            self.assertIn("exact existing file, configuration field, API, or runtime seam", prompt)
            self.assertIn("current-HEAD", prompt)
            self.assertIn("Out Of Scope", prompt)

        self.assertIn(
            "the current flow schema, configuration, API, or runtime cannot express",
            authorization,
        )
        self.assertIn(
            "the narrower Out Of Scope restriction controls", authorization
        )
        self.assertIn(
            "Do not keep it actionable in the hope that a later repair agent",
            authorization,
        )

        self.assertIn("Audit adversarially", audit)
        self.assertIn("A statement such as", audit)
        self.assertIn("is not evidence", audit)
        self.assertIn("fail closed", disposition)
        self.assertIn("Ignored for This Story", disposition)
        self.assertIn(
            "Materiality can never restore, legitimize, or broaden", materiality
        )
        self.assertIn(
            "A realistic or severe consequence does not cure missing authorization",
            materiality,
        )
        self.assertIn("proven repair seam", inline_fixer)
        self.assertIn("reverify from current `HEAD`", inline_fixer)
        self.assertIn("configuration field, API, or runtime seam", inline_fixer)
        self.assertIn("do not invent a schema field", inline_fixer)
        self.assertIn("return `out_of_scope_current_story`", inline_fixer)
        self.assertIn("return `reclassify_task_required`", inline_fixer)

    def test_historical_review_decisions_never_authorize_current_work(self) -> None:
        behavior_lock = read_text(
            "codeinfo_markdown/shared/story_behavior_lock.md"
        )
        authorization = read_text(
            "codeinfo_markdown/authorize_review_batch_findings_for_story.md"
        )
        scope_audit = read_text(
            "codeinfo_markdown/audit_review_batch_scope_filter.md"
        )
        disposition = read_text("codeinfo_markdown/disposition_review_batch.md")
        normal_fix = read_text(
            "codeinfo_markdown/implement_review_batch_direct_fixes.md"
        )
        stronger_fix = read_text(
            "codeinfo_markdown/implement_review_batch_remaining_fixes.md"
        )
        outcome = read_text("codeinfo_markdown/record_review_batch_outcome.md")

        for prompt in (
            behavior_lock,
            authorization,
            scope_audit,
            disposition,
            normal_fix,
            stronger_fix,
            outcome,
        ):
            self.assertIn("Historical `Code Review Findings`", prompt)
            self.assertIn("never authorization", prompt)

        self.assertIn(
            "current top-level story Description, Acceptance Criteria, or Out Of Scope",
            authorization,
        )
        self.assertIn(
            "later user-approved expansion only after it has been incorporated",
            authorization,
        )
        self.assertIn("comparison-base repository evidence", authorization)
        self.assertIn(
            "Never interpret a historical `Accepted` section as an explicit story decision",
            authorization,
        )
        self.assertIn(
            "A prior review decision or an implementation commit cannot establish preserved behavior by itself",
            authorization,
        )
        self.assertIn("historically authorized", scope_audit)
        self.assertIn("authorization conflict", outcome)

    def test_agent_native_derived_artifacts_are_autonomous_and_self_auditing(
        self,
    ) -> None:
        reconcile = read_text("codeinfo_markdown/reconcile_review_batch.md")
        reconciliation_audit = read_text(
            "codeinfo_markdown/audit_review_batch_reconciliation.md"
        )
        scope_filter = read_text(
            "codeinfo_markdown/filter_review_batch_findings_to_story_scope.md"
        )
        scope_audit = read_text(
            "codeinfo_markdown/audit_review_batch_scope_filter.md"
        )
        authorization = read_text(
            "codeinfo_markdown/authorize_review_batch_findings_for_story.md"
        )
        materiality = read_text(
            "codeinfo_markdown/filter_review_batch_findings_by_materiality.md"
        )
        disposition = read_text("codeinfo_markdown/disposition_review_batch.md")

        for prompt in (
            reconcile,
            reconciliation_audit,
            scope_filter,
            authorization,
            materiality,
            scope_audit,
            disposition,
        ):
            self.assertIn("Do not ask the user questions", prompt)

        self.assertIn("completed, partial, or unavailable", reconcile)
        self.assertIn("never substitute clarification questions", reconcile)
        self.assertIn("reopen the written reconciliation", reconcile)
        self.assertIn("question-only", reconciliation_audit)
        self.assertIn("provider success", reconciliation_audit)
        self.assertIn("Copy batch identities and paths", reconciliation_audit)

        self.assertIn("Copy the exact batch ID", scope_filter)
        self.assertIn("Do not type them from memory", scope_filter)
        self.assertIn("character-for-character", scope_filter)
        self.assertIn("scope-authorized-findings.md", authorization)
        self.assertIn("partial or unavailable authorization artifact", authorization)
        self.assertIn("Do not select arbitrary values", authorization)
        self.assertIn("materiality-filtered-findings.md", materiality)
        self.assertIn("Do not reconsider", materiality)
        self.assertIn("independent audit and recovery", scope_audit)
        self.assertIn("question-only", scope_audit)
        self.assertIn("scope-filter-audit.md", scope_audit)
        self.assertIn("scope-authorized-findings.md", scope_audit)
        self.assertIn("materiality-filtered-findings.md", scope_audit)
        self.assertIn(
            "positive authorization tied to an exact statement in the current top-level",
            scope_audit,
        )
        self.assertIn("Never treat an absent or unusable authorization record as approval", disposition)
        self.assertIn('plan_sections.py" --profile review-scope', scope_audit)
        self.assertIn("filter_review_findings_to_story_scope.md", scope_audit)
        self.assertIn("every job's immutable evidence remains unchanged", scope_audit)
        self.assertIn("Do not require a rigid schema", scope_audit)
        self.assertIn("character-for-character", scope_audit)

        self.assertIn("completed, partial, or unavailable", disposition)
        self.assertIn("scope-filter-audit.md", disposition)
        self.assertIn("repairs recorded by the independent combined filtering audit", disposition)
        self.assertIn("reopen the disposition", disposition)
        self.assertIn("without asking follow-up questions", disposition)

    def test_review_batch_short_circuit_preserves_adaptive_finalization(
        self,
    ) -> None:
        scope_audit = read_text(
            "codeinfo_markdown/audit_review_batch_scope_filter.md"
        )
        disposition = read_text("codeinfo_markdown/disposition_review_batch.md")
        outcome = read_text("codeinfo_markdown/record_review_batch_outcome.md")

        self.assertIn("Determine gate applicability before auditing decisions", scope_audit)
        self.assertIn("deliberately not applicable", scope_audit)
        self.assertIn(
            "Do not require, reconstruct, or open a placeholder artifact",
            scope_audit,
        )
        self.assertIn(
            "Missing, partial, unavailable, conflicting, or uncertain",
            scope_audit,
        )
        self.assertIn("every applicable survivor decision", scope_audit)

        self.assertIn("Use the combined filtering audit", disposition)
        self.assertIn("deliberately not applicable", disposition)
        self.assertIn("completed empty disposition", disposition)
        self.assertIn("never promotes a finding", disposition)
        self.assertIn("every applicable gate artifact", disposition)

        self.assertIn(
            "A later gate or repair audit may be absent without failure",
            outcome,
        )
        self.assertIn("deliberately skipped", outcome)
        self.assertIn("Do not require placeholder artifacts", outcome)
        self.assertIn(
            "never treat missing, partial, unavailable, conflicting, or uncertain evidence as a clean skip",
            outcome,
        )

    def test_legacy_scope_filter_flows_keep_the_state_specific_prompt(self) -> None:
        for relative_path in (
            "flows/review_plan.json",
            "flows/review_disposition_current_artifacts.json",
            "flows/ingest_external_review_plan.json",
        ):
            flow_text = read_text(relative_path)
            self.assertIn("filter_review_findings_to_story_scope.md", flow_text)
            self.assertNotIn(
                "filter_review_batch_findings_to_story_scope.md", flow_text
            )

    def test_agent_native_batch_repairs_escalate_before_task_creation(self) -> None:
        disposition = read_text("codeinfo_markdown/disposition_review_batch.md")
        normal_fix = read_text(
            "codeinfo_markdown/implement_review_batch_direct_fixes.md"
        )
        stronger_fix = read_text(
            "codeinfo_markdown/implement_review_batch_remaining_fixes.md"
        )
        outcome = read_text("codeinfo_markdown/record_review_batch_outcome.md")
        settle = read_text("codeinfo_markdown/settle_agent_native_review_pass.md")
        apply = read_text("codeinfo_markdown/apply_agent_native_review_settlement.md")
        audit = read_text("codeinfo_markdown/audit_agent_native_review_settlement.md")
        batch = json.loads(read_text("flows/review_batch.json"))

        self.assertIn("Repair difficulty is advisory", disposition)
        self.assertIn("do not make a final implementation-task decision here", disposition)
        self.assertIn(
            "Consider only supported, positively authorized findings that survived materiality",
            normal_fix,
        )
        self.assertIn("Group findings by owning target repository", normal_fix)
        self.assertIn("process repositories sequentially", normal_fix)
        self.assertIn("Create separate commits in every changed repository", normal_fix)
        self.assertIn("Do not require a rigid schema or exact audit filename", normal_fix)
        for repair_prompt in (normal_fix, stronger_fix):
            self.assertIn("strict repair-only mode", repair_prompt)
            self.assertIn("smallest focused evidence-backed", repair_prompt)
            self.assertIn("directly causes the accepted finding", repair_prompt)
            self.assertIn("necessarily coupled", repair_prompt)
            self.assertIn(
                "same file, class, module, repository, or subsystem",
                repair_prompt,
            )
            self.assertIn(
                "Once the direct issue is fixed and all permitted focused proof passes",
                repair_prompt,
            )
            self.assertIn(
                "If an applicable exclusion covers proof, record that limitation without a pass claim",
                repair_prompt,
            )
            self.assertIn(
                "do not block an otherwise complete repair on the excluded proof",
                repair_prompt,
            )
            self.assertIn(
                "unavailable or failed permitted required proof remains incomplete",
                repair_prompt,
            )
            self.assertIn("why every changed file was necessary", repair_prompt)
            self.assertIn("scope", repair_prompt.lower())
            self.assertIn(
                "complete and before creating its repair commit",
                repair_prompt,
            )
            self.assertIn(
                "supported formatting and lint workflow",
                repair_prompt,
            )
            self.assertIn(
                "Run the repository-supported formatter or safe auto-fix command once",
                repair_prompt,
            )
            self.assertIn(
                "non-mutating formatting and lint checks",
                repair_prompt,
            )
            self.assertIn("Prefer a changed-file target", repair_prompt)
            self.assertIn(
                "re-run the directly affected focused proof",
                repair_prompt,
            )
            self.assertIn(
                "Do not invent a command, add a tool or dependency",
                repair_prompt,
            )
            self.assertIn("unrelated baseline failures", repair_prompt)
            self.assertIn(
                "formatting and lint commands/results",
                repair_prompt,
            )
        self.assertIn("Do not introduce an unapproved policy", normal_fix)
        self.assertIn("Research authority does not authorize new story scope", stronger_fix)
        self.assertIn("genuinely unapproved product or runtime policy", stronger_fix)
        self.assertIn(
            "Reconstruct only supported, positively authorized materiality survivors",
            stronger_fix,
        )
        self.assertIn("If the normal audit is missing or incomplete", stronger_fix)
        self.assertIn(
            "Your objective is to fix every remaining positively authorized materiality survivor",
            stronger_fix,
        )
        self.assertIn("Create and execute an internal dependency-aware plan", stronger_fix)
        self.assertIn("related past stories and implementation notes", stronger_fix)
        self.assertIn("other ingested repositories", stronger_fix)
        self.assertIn("official documentation, and internet research", stronger_fix)
        self.assertIn("materially different focused implementation remains", stronger_fix)
        self.assertIn("return to it with the additional evidence", stronger_fix)
        self.assertIn("process repositories sequentially", stronger_fix)
        self.assertIn("coordinated producer-consumer changes", stronger_fix)
        self.assertIn("are not valid stopping reasons", stronger_fix)
        self.assertIn("exact genuine blocker for anything unresolved", stronger_fix)
        self.assertIn("Do not create implementation tasks", stronger_fix)
        self.assertIn(
            "Research may be broad, but implementation must remain narrow",
            stronger_fix,
        )
        self.assertIn(
            "every narrower safe correction has been disproved",
            stronger_fix,
        )
        self.assertIn("not speculative redesign or improvement", stronger_fix)
        self.assertNotIn("multi-step refactors", stronger_fix)
        self.assertNotIn("Do not invent a product decision", stronger_fix)
        self.assertNotIn(
            "that can be resolved autonomously during this one invocation",
            stronger_fix,
        )
        self.assertIn("every target repository", outcome)
        self.assertIn("after both opportunities", outcome)
        self.assertIn("Do not create a task merely because disposition predicted", settle)
        self.assertIn("after the stronger repair opportunity", apply)
        self.assertIn("a disposition prediction was tasked before repair", audit)

        optional_loop = next(
            step
            for step in batch["steps"]
            if step.get("label") == "Optional Review Repair"
        )
        self.assertEqual(optional_loop["type"], "startLoop")
        self.assertEqual(optional_loop["maxIterations"], 1)
        no_work_gate = optional_loop["steps"][0]
        self.assertEqual(no_work_gate["agentType"], "loop_control_agent")
        self.assertEqual(no_work_gate["identifier"], "review_batch_repair_controller")
        self.assertEqual(no_work_gate["breakOn"], "yes")
        self.assertTrue(no_work_gate["continueOnFailure"])
        self.assertTrue(no_work_gate["continueOnInvalidResponse"])
        direct_step = next(
            step
            for step in optional_loop["steps"]
            if step.get("label") == "Implement Direct Review Fixes"
        )
        self.assertEqual(direct_step["agentType"], "coding_agent")
        self.assertEqual(direct_step["identifier"], "batch_fixer")
        completion_gate = next(step for step in optional_loop["steps"] if step.get("label") == "Skip Stronger Repair When Normal Fixer Completed All Findings")
        self.assertEqual(completion_gate["agentType"], "coding_agent")
        self.assertEqual(completion_gate["identifier"], "batch_fixer")
        self.assertEqual(completion_gate["breakOn"], "yes")
        self.assertNotIn("breakOnFailure", completion_gate)
        stronger_step = next(
            step
            for step in optional_loop["steps"]
            if step.get("label") == "Implement Remaining Review Fixes"
        )
        self.assertEqual(stronger_step["agentType"], "research_agent")
        self.assertTrue(stronger_step["continueOnFailure"])
        self.assertEqual(
            stronger_step["markdownFile"],
            "implement_review_batch_remaining_fixes.md",
        )
        final_gate = optional_loop["steps"][-1]
        self.assertEqual(final_gate["agentType"], "loop_control_agent")
        self.assertEqual(final_gate["breakOn"], "yes")

        for text in (normal_fix, stronger_fix, outcome, settle):
            self.assertNotIn("reviewer count is", text)
            self.assertNotIn("provider pointer", text.lower())

    def test_actionable_review_findings_are_promoted_for_one_inline_attempt(self) -> None:
        promote_text = read_text(
            "codeinfo_markdown/promote_actionable_review_findings_to_minor_path.md"
        )
        filter_text = read_text(
            "codeinfo_markdown/filter_review_findings_to_story_scope.md"
        )
        fix_text = read_text("codeinfo_markdown/fix_next_minor_review_finding.md")
        document_text = read_text("codeinfo_markdown/document_minor_review_fix.md")

        self.assertIn(
            "after story-scope filtering and immediately before the review issue decisions are recorded in the plan",
            promote_text,
        )
        self.assertIn(
            "Move each current-story actionable entry that has not already received an inline attempt",
            promote_text,
        )
        self.assertIn(
            "initial classifier disposition was task-required", promote_text
        )
        self.assertIn(
            "Do not promote any entry from `rejected_or_non_actionable_findings`",
            promote_text,
        )
        self.assertIn(
            "an inline attempt already occurred and ended in `reclassify_task_required`",
            promote_text,
        )
        self.assertIn("internally create a one-shot resolution plan", fix_text)
        self.assertIn(
            "diagnose the failure, revise the plan or implementation, and retry",
            fix_text,
        )
        self.assertIn(
            "Do not stop merely because the first approach failed", fix_text
        )
        self.assertIn(
            "Do not repeat the same failed code change and proof command without new evidence",
            fix_text,
        )
        self.assertIn("makes a materially different safe change", fix_text)
        self.assertIn("If no new safe action remains", fix_text)
        self.assertIn(
            "Confirm no failed approach was repeated without new evidence", fix_text
        )
        self.assertIn(
            "attempted every safe bounded action it identified", document_text
        )
        self.assertIn(
            "cannot promote the same durable follow-up into a repeat attempt",
            document_text,
        )
        self.assertIn("`review_decision_recording` object unchanged", filter_text)
        self.assertIn("`review_decision_recording` object unchanged", promote_text)
        self.assertIn("When a skipped finding is escalated", document_text)
        self.assertIn("cannot promote it into a repeat attempt", document_text)

    def test_review_issue_decisions_are_recorded_before_implementation(self) -> None:
        record_text = read_text(
            "codeinfo_markdown/record_review_issue_decisions_in_plan.md"
        )
        ensure_text = read_text(
            "codeinfo_markdown/ensure_review_findings_became_tasks.md"
        )
        verify_text = read_text(
            "codeinfo_markdown/verify_review_issue_decisions_recorded.md"
        )
        closeout_text = read_text(
            "codeinfo_markdown/write_review_no_findings_closeout.md"
        )
        disposition_text = read_text("codeinfo_markdown/review_disposition.md")
        external_text = read_text(
            "codeinfo_markdown/external_review_disposition.md"
        )
        external_trail_text = read_text(
            "codeinfo_markdown/preserve_external_review_adjudication_trail.md"
        )

        for identity_field in (
            "story_id",
            "plan_path",
            "review_session_id",
            "review_pass_id",
            "review_cycle_id",
            "head_commit",
            "comparison_base_commit",
        ):
            with self.subTest(identity_field=identity_field):
                self.assertIn(identity_field, record_text)

        self.assertIn(
            "after story-scope filtering and actionable-finding promotion",
            record_text,
        )
        self.assertIn(
            "Use `review-disposition-state.json` as the sole source of actionable accepted-versus-rejected routing",
            record_text,
        )
        self.assertIn(
            "Treat `current-plan.json` only as the owner of `plan_path`, optional `branched_from`, and `additional_repositories`",
            record_text,
        )
        self.assertIn(
            "Do not require `story_id`, `review_session_id`, `review_pass_id`, `head_commit`, or `comparison_base_commit` to exist in `current-plan.json`",
            record_text,
        )
        self.assertIn(
            "Treat missing optional comparison-description metadata as recoverable",
            record_text,
        )
        self.assertIn("`resolved_minor_findings` as Accepted", record_text)
        self.assertIn("exact validated current-pass findings artifact", record_text)
        self.assertIn("`Rejected Risk Notes`", record_text)
        self.assertIn("`External Review Adjudication Trail`", record_text)
        self.assertIn("Deduplicate ignored entries", record_text)
        self.assertIn("Never manufacture a workflow finding ID", record_text)
        self.assertIn("### Accepted", record_text)
        self.assertIn("### Ignored for This Story", record_text)
        self.assertIn("- Review pass: `<review_pass_id>`", record_text)
        self.assertIn("- Review cycle: `<review_cycle_id>`", record_text)
        self.assertIn("- Comparison context:", record_text)
        self.assertIn("- Findings recorded:", record_text)
        self.assertIn("- Simple description:", record_text)
        self.assertIn("- Example:", record_text)
        self.assertIn("- Review harnesses:", record_text)
        self.assertIn("- Why accepted:", record_text)
        self.assertIn("- Why ignored:", record_text)
        self.assertNotIn(
            "No concrete example was recorded in the validated review evidence",
            record_text,
        )
        self.assertIn(
            "Never append a second `## Code Review Findings` block for the same `review_pass_id`",
            record_text,
        )
        self.assertIn(
            "Never delete, rename, merge, or rewrite a block belonging to an earlier review pass",
            record_text,
        )
        self.assertIn(
            "exact `Review pass` metadata value matching the active `review_pass_id` inside a `## Code Review Findings` section",
            record_text,
        )
        self.assertNotIn(
            "`Review pass: \\`<review_pass_id>\\``metadata inside a`## Code Review Findings` section",
            record_text,
        )
        self.assertIn(
            "Do not describe an `incomplete_review_blockers` entry as accepted or ignored",
            record_text,
        )
        self.assertIn(
            "this task-up step must reuse it rather than create a second findings summary",
            ensure_text,
        )
        self.assertIn(
            "Do not append another findings section", ensure_text
        )
        self.assertIn("retired terse summary format", ensure_text)
        self.assertIn("`resolved_minor_findings` entry as Accepted", ensure_text)
        self.assertIn(
            "immediately after `Record Review Issue Decisions In Plan` and immediately before the Minor Review Fix Path",
            verify_text,
        )
        self.assertIn(
            "apply `record_review_issue_decisions_in_plan.md` once",
            verify_text,
        )
        self.assertIn("Never append a duplicate current-pass block", verify_text)
        self.assertIn("deterministic pre-fix gate", verify_text)
        self.assertIn("`needs_review_rerun_before_close` to true", record_text)
        self.assertIn("preserve every finding queue and `needs_task_up_path`", record_text)
        self.assertIn("Do not add an `incomplete_review_blockers` entry", record_text)
        self.assertIn("do not deliberately return a failed turn", record_text)
        self.assertNotIn("If committing fails, stop", record_text)
        self.assertIn("attempt to commit only the canonical plan once", record_text)
        self.assertIn("A failed commit, dirty plan, or unavailable Git metadata is never a reason to retry", record_text)
        self.assertIn("Do not request a retry, stop or restart the flow, block implementation", record_text)
        self.assertIn("`plan_commit_sha` is optional informational metadata only", record_text)
        self.assertIn("Do not retry an earlier failed commit", verify_text)
        self.assertIn("one complete saved block regardless of commit success", verify_text)
        self.assertNotIn("one complete committed block", verify_text)
        self.assertNotIn("incomplete or uncommitted block, failed commit", record_text)
        self.assertIn('"review_decision_recording"', record_text)
        self.assertIn('"outcome": "<recorded|no_decisions|retry_required>"', record_text)
        self.assertIn("Never preserve `pending`", record_text)
        self.assertIn("capture its exact full SHA if available", record_text)
        self.assertIn("Never leave `pending`", verify_text)
        self.assertIn("deterministic readiness control", verify_text)
        self.assertIn(
            "If that block exists, it is the durable outcome for this pass, including ignored-only decisions: do not append or repair a `Post-Implementation Code Review` section for the same pass",
            closeout_text,
        )
        self.assertIn("ignored-only decisions", closeout_text)
        self.assertIn("remove only that duplicate legacy section", closeout_text)
        self.assertIn("Confirm exactly one conditional outcome", closeout_text)
        self.assertNotIn(
            "When the review has ended cleanly, append or repair", closeout_text
        )
        self.assertNotIn(
            "Confirm the plan now has exactly one `Post-Implementation Code Review` section",
            closeout_text,
        )
        self.assertIn(
            "before generic classification, plan recording, or implementation begins",
            external_trail_text,
        )
        self.assertIn("report normally", external_trail_text)
        self.assertIn("Do not deliberately fail the turn", external_trail_text)
        self.assertIn("record_review_issue_decisions_in_plan.md", disposition_text)
        self.assertIn("retired terse findings summary", disposition_text)
        self.assertIn("ignored findings only", disposition_text)
        self.assertIn("no accepted or ignored current-pass findings", disposition_text)
        self.assertIn(
            "routed `must_fix` or `should_fix` findings exist", disposition_text
        )
        self.assertIn(
            "In orchestrated review loops, leave task creation to task-up",
            disposition_text,
        )
        self.assertIn(
            "For an ignored-only pass, preserve the structured findings block without creating tasks",
            disposition_text,
        )
        self.assertIn(
            "immediately after those review-fix tasks, so the story must be revalidated",
            disposition_text,
        )
        self.assertIn("accepted and ignored external-review decisions", external_text)

    def test_active_task_normalization_does_not_require_a_selected_task(self) -> None:
        text = read_text("codeinfo_markdown/normalize_inconsistent_active_task.md")

        self.assertIn('plan_status.py" --include-tasks', text)
        self.assertIn("without depending on `current-task.json` having a selection", text)
        self.assertIn("--task-number <inconsistent-task-number>", text)
        self.assertIn('plan_sections.py" --profile current-task --task current', text)

    def test_select_current_task_example_matches_required_bounded_profile(self) -> None:
        text = read_text("codeinfo_markdown/select_current_task.md")
        command = 'plan_sections.py" --profile current-task --task current'

        self.assertGreaterEqual(text.count(command), 2)
        self.assertNotIn("--task-number 12 --section", text)

    def test_minor_fix_audit_task_contract_is_durable_and_non_owning(self) -> None:
        generate_text = read_text(
            "codeinfo_markdown/generate_or_update_minor_fix_audit_task.md"
        )
        refresh_text = read_text(
            "codeinfo_markdown/refresh_minor_fix_audit_task_coverage.md"
        )
        task_up_text = read_text(
            "codeinfo_markdown/ensure_review_findings_became_tasks.md"
        )

        self.assertIn("minor_fix_loop_audit", generate_text)
        self.assertIn("Task Status: __done__", generate_text)
        self.assertIn("deduplicated by repository plus command", generate_text)
        self.assertIn("--all-passes", refresh_text)
        self.assertIn("grouped task-up work", refresh_text)
        self.assertIn("minor_fix_loop_audit", task_up_text)
        self.assertIn("immutable historical evidence", task_up_text)
        self.assertIn("Addresses Findings", task_up_text)

    def test_review_findings_and_completed_batch_records_share_human_contracts(
        self,
    ) -> None:
        findings_contract = read_text(
            "codeinfo_markdown/shared/review-findings-plan-record.md"
        )
        completed_contract = read_text(
            "codeinfo_markdown/shared/completed-review-fix-task.md"
        )

        for required in (
            "Findings recorded",
            "CODEINFO_DISPLAY_LOCALE",
            "CODEINFO_DISPLAY_TIME_ZONE",
            "Review harnesses",
            "Simple description",
            "Example",
            "generating or corroborating",
            "Unknown review harness",
            "never rewrite a historical block",
        ):
            self.assertIn(required, findings_contract)
        self.assertIn("format-display-timestamp.mjs", findings_contract)
        self.assertIn("UTC machine timestamps", findings_contract)
        self.assertNotIn(
            "No concrete example was recorded in the validated review evidence",
            findings_contract,
        )

        for required in (
            "Task Status: __done__",
            "Review Task Role: completed_review_fixes",
            "one matching task",
            "Create no completed-review-fix task for a batch with no repair commit",
            "Affected Repositories",
            "Review Harnesses",
            "Addresses Findings",
            "exact full commits",
            "final whole-story revalidation task",
        ):
            self.assertIn(required, completed_contract)

        for relative_path in (
            "codeinfo_markdown/disposition_review_batch.md",
            "codeinfo_markdown/record_review_issue_decisions_in_plan.md",
            "codeinfo_markdown/review_disposition.md",
            "codeinfo_markdown/external_review_disposition.md",
            "codeinfo_markdown/write_review_no_findings_closeout.md",
            "codeinfo_markdown/audit_agent_native_review_settlement.md",
        ):
            self.assertIn(
                "shared/review-findings-plan-record.md",
                read_text(relative_path),
                relative_path,
            )

        for relative_path in (
            "codeinfo_markdown/record_review_batch_outcome.md",
            "codeinfo_markdown/settle_agent_native_review_pass.md",
            "codeinfo_markdown/apply_agent_native_review_settlement.md",
            "codeinfo_markdown/audit_agent_native_review_settlement.md",
        ):
            self.assertIn(
                "shared/completed-review-fix-task.md",
                read_text(relative_path),
                relative_path,
            )

        disposition = read_text("codeinfo_markdown/disposition_review_batch.md")
        self.assertIn("every generating or corroborating review harness", disposition)
        self.assertIn("short simple description", disposition)
        self.assertIn("concrete evidence-grounded example", disposition)

        settlement = read_text(
            "codeinfo_markdown/apply_agent_native_review_settlement.md"
        )
        self.assertIn("exactly one `__done__` completed-review-fixes task", settlement)
        self.assertIn("never create a task for a no-fix batch", settlement)
        self.assertIn("Match by exact batch ID", settlement)

    def test_batch_outcome_records_fixes_before_complete_pass_settlement(
        self,
    ) -> None:
        batch_flow = json.loads(read_text("flows/review_batch.json"))
        outcome = read_text("codeinfo_markdown/record_review_batch_outcome.md")
        completed_contract = read_text(
            "codeinfo_markdown/shared/completed-review-fix-task.md"
        )
        recommendation = read_text(
            "codeinfo_markdown/settle_agent_native_review_pass.md"
        )
        application = read_text(
            "codeinfo_markdown/apply_agent_native_review_settlement.md"
        )
        audit = read_text(
            "codeinfo_markdown/audit_agent_native_review_settlement.md"
        )

        self.assertEqual(
            batch_flow["steps"][-1]["label"],
            "Record Review Batch Outcome",
        )
        self.assertEqual(
            batch_flow["steps"][-1]["markdownFile"],
            "record_review_batch_outcome.md",
        )
        self.assertIn("create or update exactly one matching `__done__`", outcome)
        self.assertIn("If the batch has no repair commit", outcome)
        self.assertIn("Do not create unresolved-finding implementation tasks", outcome)
        self.assertIn("remain exclusively owned by complete-pass settlement", outcome)
        self.assertIn("before that batch returns", completed_contract)
        self.assertIn("should already have written", recommendation)
        self.assertIn("best-effort fallback", application)
        self.assertIn("before the batch returned", audit)

    def test_agent_native_settlement_preserves_all_three_outer_loop_routes(
        self,
    ) -> None:
        recommendation = read_text(
            "codeinfo_markdown/settle_agent_native_review_pass.md"
        )
        application = read_text(
            "codeinfo_markdown/apply_agent_native_review_settlement.md"
        )
        audit = read_text(
            "codeinfo_markdown/audit_agent_native_review_settlement.md"
        )

        self.assertIn(
            "produced no fixes and no unresolved actionable review issue",
            recommendation,
        )
        self.assertIn(
            "Either repair agent committed fixes but no finding remains",
            recommendation,
        )
        self.assertIn(
            "Findings remain after the normal and stronger repair opportunities",
            recommendation,
        )
        self.assertIn(
            "genuinely clean, record the no-work closeout without adding an open task",
            application,
        )
        self.assertIn(
            "committed fixes and nothing remains after both repair opportunities",
            application,
        )
        self.assertIn(
            "materiality survivors remain after the stronger repair opportunity",
            application,
        )
        self.assertIn(
            "remaining work is followed by a final testing task",
            audit,
        )

    def test_review_created_tasks_use_one_local_creation_timestamp_contract(
        self,
    ) -> None:
        contract = read_text(
            "codeinfo_markdown/shared/review-created-task-timestamp.md"
        )
        self.assertIn(
            'node "$CODEINFO_ROOT/scripts/format-display-timestamp.mjs"',
            contract,
        )
        self.assertIn("- Created: `<exact formatter stdout>`", contract)
        self.assertIn("positioned immediately above", contract)
        self.assertIn("Preserve its exact value", contract)
        self.assertIn("Do not backfill or rewrite unrelated historical tasks", contract)

        creator_and_audit_prompts = (
            "codeinfo_markdown/settle_agent_native_review_pass.md",
            "codeinfo_markdown/apply_agent_native_review_settlement.md",
            "codeinfo_markdown/audit_agent_native_review_settlement.md",
            "codeinfo_markdown/ensure_review_findings_became_tasks.md",
            "codeinfo_markdown/generate_or_update_minor_fix_audit_task.md",
            "codeinfo_markdown/generate_or_update_minor_fix_revalidation_task.md",
            "codeinfo_markdown/generate_or_update_pr_fix_revalidation_task.md",
            "codeinfo_markdown/refresh_minor_fix_audit_task_coverage.md",
            "codeinfo_markdown/repair_review_created_task_scope.md",
            "codeinfo_markdown/review_disposition.md",
            "codeinfo_markdown/review_task_enhancement/01-shared-contract.md",
            "codeinfo_markdown/review_task_enhancement/04-check-quality.md",
            "codeinfo_markdown/shared/completed-review-fix-task.md",
            "codeinfo_markdown/shared/final-task-creation.md",
        )
        for relative_path in creator_and_audit_prompts:
            with self.subTest(relative_path=relative_path):
                self.assertIn(
                    "review-created-task-timestamp.md",
                    read_text(relative_path),
                )

    def test_regression_fixtures_cover_real_runtime_miss_patterns(self) -> None:
        self.assertTrue(FIXTURES_DIR.is_dir())
        expected = {
            "lost-thread-id.md": "thread id",
            "malformed-toml-discovery.md": "malformed TOML",
            "posix-sh-local.md": "non-POSIX shell features such as `local`",
        }
        for filename, needle in expected.items():
            path = FIXTURES_DIR / filename
            self.assertTrue(path.is_file(), f"missing fixture {filename}")
            self.assertIn(needle, path.read_text())


if __name__ == "__main__":
    unittest.main()
