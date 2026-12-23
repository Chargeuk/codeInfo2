import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../',
);

const read = (relativePath: string) =>
  fs.readFile(path.join(repoRoot, relativePath), 'utf8');

test('shared lifecycle covers required checkout stacks while protecting the live harness', async () => {
  const contract = await read(
    'codeinfo_markdown/shared/test-stack-lifecycle.md',
  );

  assert.match(contract, /not to the individual agent or flow step/u);
  assert.match(contract, /implementation[^\n]*test(?:ing)?|test(?:ing)?[^\n]*implementation/iu);
  assert.doesNotMatch(contract, /repository that the calling prompt currently permits the agent to test/u);
  assert.doesNotMatch(contract, /stack is a documented test or proof stack/u);
  assert.match(contract, /selected target repository/u);
  assert.match(contract, /occupied port by itself is never authority/u);
  assert.match(contract, /exact verified project and configuration/u);
  assert.match(contract, /verified volume-preserving Compose stop path/u);
  assert.match(contract, /which agent started it/u);
  assert.match(contract, /ownership remains uncertain/u);
  assert.match(contract, /parent-designated late flow step after native review/u);
  assert.match(contract, /human-selected offset/u);
  assert.match(contract, /No disposable classification or active-use check is required/u);
  assert.doesNotMatch(contract, /Do not stop a stack while an active owner still needs it/u);
  assert.match(contract, /live CodeInfo2 service hosting the current session/u);
  assert.match(contract, /another repository or worktree/u);
  assert.match(contract, /recoverable workflow state, not an external dependency/u);
  assert.match(
    contract,
    /Do not require per-agent ownership files, launch tokens, leases, or handoff records/u,
  );
});

test('manual and automated proof prompts consume the shared lifecycle at every recovery boundary', async () => {
  const consumers = [
    'codeinfo_markdown/manual_test_latest_completed_task.md',
    'codeinfo_markdown/preflight_visual_diagnosis_current_task.md',
    'codeinfo_markdown/run_automated_proof_and_fix_issues.md',
    'codeinfo_markdown/audit_after_automated_proof.md',
    'codeinfo_markdown/deep_test_failure_repair.md',
    'codeinfo_markdown/research_blocker_solution_and_prove_it.md',
    'codeinfo_markdown/research_blocker_impact_on_plan.md',
    'codeinfo_markdown/deep_implementation_blocker_repair.md',
    'codeinfo_markdown/research_implementation_blocker_repair.md',
  ];

  for (const relativePath of consumers) {
    const content = await read(relativePath);
    assert.match(content, /shared\/test-stack-lifecycle\.md/u, relativePath);
  }

  const manual = await read(
    'codeinfo_markdown/manual_test_latest_completed_task.md',
  );
  assert.match(manual, /another agent or flow step started it/u);
  assert.match(manual, /stop it with the documented repository workflow/u);
  assert.match(
    manual,
    /Never leave a newly started or reclaimed stack running/u,
  );

  const automated = await read(
    'codeinfo_markdown/run_automated_proof_and_fix_issues.md',
  );
  assert.match(automated, /occupied port or pre-existing stack/u);
  assert.match(automated, /repository-supported shutdown wrapper/u);
  assert.match(automated, /does not need to have started the earlier stack/u);
  assert.match(automated, /recoverable workflow state, not an external dependency or human-owned blocker/u);

  for (const relativePath of [
    'codeinfo_markdown/run_automated_proof_and_fix_issues.md',
    'codeinfo_markdown/deep_implementation_blocker_repair.md',
    'codeinfo_markdown/research_implementation_blocker_repair.md',
  ]) {
    const content = await read(relativePath);
    assert.match(
      content,
      /wrapper only (?:when|if) it preserves[^\n]*persistent data; otherwise use a verified exact[- ]project(?:\s*\/\s*|\s+and\s+)configuration volume-preserving stop path/iu,
      relativePath,
    );
  }

  const visualPreflight = await read(
    'codeinfo_markdown/preflight_visual_diagnosis_current_task.md',
  );
  assert.doesNotMatch(
    visualPreflight,
    /If you started the stack in this step, leave it running/u,
  );
  assert.match(
    visualPreflight,
    /stop it with the documented repository workflow/u,
  );

  for (const relativePath of [
    'codeinfo_markdown/codeinfo2_implement_story/implement.md',
    'codeinfo_markdown/review_parallel_automated.md',
    'codeinfo_markdown/review_parallel_repair.md',
    'codeinfo_markdown/local_review_whole_story_proof.md',
  ]) {
    const content = await read(relativePath);
    assert.match(content, /shared\/test-stack-lifecycle\.md/u, relativePath);
  }
});

test('repository guidance permits required stack management', async () => {
  const guidance = await read('AGENTS.md');

  assert.match(guidance, /shared\/test-stack-lifecycle\.md/u);
  assert.match(guidance, /current checkout's configured implementation or testing workflow/u);
  assert.match(guidance, /without knowing which agent started (?:it|them)/u);
  assert.match(guidance, /parent-designated late step after native review/u);
  assert.match(guidance, /volume-preserving stop path/u);
  assert.match(guidance, /live CodeInfo2 service hosting (?:this|the current agent) session/u);
});

test('all main implementation flows retain the shared tester and recovery prompt path', async () => {
  for (const relativePath of [
    'flows/implement_current_plan.json',
    'flows/implement_next_plan.json',
    'flows/improve_task_implement_plan.json',
    'flows/task_and_implement_plan.json',
  ]) {
    const flow = await read(relativePath);
    for (const prompt of [
      'preflight_visual_diagnosis_current_task.md',
      'run_automated_proof_and_fix_issues.md',
      'audit_after_automated_proof.md',
      'deep_test_failure_repair.md',
      'manual_test_latest_completed_task.md',
    ]) {
      assert.match(
        flow,
        new RegExp(prompt.replaceAll('.', '\\.')),
        relativePath,
      );
    }
  }
});
