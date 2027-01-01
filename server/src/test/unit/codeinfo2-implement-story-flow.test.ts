import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { parseFlowFile } from '../../flows/flowSchema.js';

const repoRoot = path.resolve(process.cwd(), '..');
const raw = fs.readFileSync(
  path.join(repoRoot, 'flows/codeinfo2_implement_story.json'),
  'utf8',
);
type Step = {
  type: string;
  label: string;
  agentType?: string;
  identifier?: string;
  markdownFile?: string;
  continueOnFailure?: boolean;
  continueOnInvalidResponse?: boolean;
  breakOnFailure?: boolean;
  breakOn?: string;
  haltFlow?: boolean;
  target?: string;
  question?: string;
  condition?: string;
  messages?: Array<{ content: string[] }>;
  failureMode?: string;
  groups?: Array<{ id: string; flowName: string }>;
  steps?: Step[];
  then?: Step[];
  else?: Step[];
};
const flow = JSON.parse(raw) as { description: string; steps: Step[] };
const flatten = (steps: Step[]): Step[] =>
  steps.flatMap((step) => [
    step,
    ...flatten(step.steps ?? []),
    ...flatten(step.then ?? []),
    ...flatten(step.else ?? []),
  ]);
const all = flatten(flow.steps);
const textOf = (step: Step) =>
  [
    step.question,
    step.condition,
    ...(step.messages ?? []).flatMap((m) => m.content),
  ]
    .filter(Boolean)
    .join('\n');

test('generic story flow parses and retains its recovery and native review graph', () => {
  const parsed = parseFlowFile(raw, { flowName: 'codeinfo2_implement_story' });
  assert.equal(parsed.ok, true);
  assert.deepEqual(
    flow.steps.map((step) => step.type),
    [
      ...Array(6).fill('llm'),
      'if',
      ...Array(5).fill('llm'),
      'llm',
      'reingest',
      'if',
      ...Array(6).fill('llm'),
      'subflowWave',
      'llm',
      'subflowWave',
      'llm',
      'reingest',
      'llm',
      'llm',
    ],
  );
  const labeling = flow.steps[4];
  assert.equal(
    flow.steps[3].markdownFile,
    'codeinfo2_implement_story/overview.md',
  );
  assert.equal(
    labeling.label,
    'Best-effort label the selected Jira ticket with the AI name',
  );
  assert.equal(
    flow.steps[5].label,
    'Reconcile canonical story requirements and scope exclusions',
  );
  assert.equal(labeling.type, 'llm');
  assert.equal(labeling.agentType, 'research_agent');
  assert.equal(labeling.identifier, 'codeinfo2_research_agent');
  assert.equal(labeling.continueOnFailure, true);
  assert.match(textOf(labeling), /CODEINFO2_AI_NAME.*dotenv data/u);
  assert.match(
    textOf(labeling),
    /preserving every existing label and all other ticket fields/u,
  );
  assert.match(textOf(labeling), /Confirm the result through read-back/u);
  const gate = flow.steps[6];
  assert.equal(gate.agentType, 'research_agent');
  assert.equal(gate.identifier, 'codeinfo2_research_agent');
  assert.equal(typeof gate.condition, 'string');
  assert.equal(gate.else, undefined);
  assert.deepEqual(
    gate.then?.map((step) => step.type),
    [...Array(7).fill('llm'), 'startLoop'],
  );
  const loop = gate.then?.[7] as Step;
  const loopExitPrompt = 'codeinfo2_implement_story/loop_exit.md';
  assert.ok(!textOf(loop.steps?.[4] as Step).includes(loopExitPrompt));
  assert.ok(textOf(flow.steps[10]).includes(loopExitPrompt));
  assert.deepEqual(
    loop.steps?.map((step) => step.type),
    [
      'llm',
      'llm',
      'reingest',
      'break',
      'llm',
      'llm',
      'break',
      'llm',
      'llm',
      'llm',
      'llm',
      'llm',
      'llm',
    ],
  );
  assert.equal(all.length, 51);
  const decision = flow.steps[14];
  assert.equal(
    decision.then?.[0]?.groups?.[0]?.flowName,
    'document_completed_branch_story',
  );
  assert.equal(decision.else?.[0]?.type, 'llm');
  assert.deepEqual(
    all
      .filter((step) => step.type === 'subflowWave')
      .map((step) => [step.failureMode, step.groups?.[0]?.flowName]),
    [
      ['best_effort', 'document_completed_branch_story'],
      ['best_effort', 'local_review_current_plan'],
      ['best_effort', 'pr_review_current_plan'],
    ],
  );
});

const assertPublication = (steps: Step[], index: number, target: string) => {
  assert.equal(steps[index]?.type, 'llm');
  assert.equal(steps[index]?.agentType, 'planning_agent_lite');
  assert.equal(steps[index]?.identifier, 'commit_attempt_push');
  assert.equal(steps[index]?.markdownFile, 'commit_attempt_push.md');
  assert.equal(steps[index]?.continueOnFailure, true);
  assert.equal(steps[index + 1]?.type, 'reingest');
  assert.equal(steps[index + 1]?.target, target);
};

test('publication precedes the format decision, recovery break, and final report', () => {
  assert.equal(flow.steps.length, 28);
  assertPublication(flow.steps, 12, 'working');
  assert.equal(
    flow.steps[11].label,
    'Merge the discovered base immediately before the task-format decision',
  );
  assert.equal(
    flow.steps[14].label,
    'Check selected plan task format before the native retrospective',
  );
  assertPublication(flow.steps, 24, 'working');
  assert.equal(flow.steps[23].groups?.[0]?.flowName, 'pr_review_current_plan');
  assert.equal(
    flow.steps[27].label,
    'Report actual final local, remote, Jira and native proof outcomes',
  );

  const recovery = flow.steps[6].then?.[7].steps ?? [];
  assert.match(recovery[0].label, /Orchestrate the full story/u);
  assertPublication(recovery, 1, 'working');
  assert.equal(recovery[3].type, 'break');

  const cleanup = flow.steps[26];
  const report = flow.steps[27];
  assert.equal(flow.steps[25].type, 'reingest');
  assert.equal(cleanup.type, 'llm');
  assert.equal(cleanup.label, 'Clean up verified target test and proof stacks');
  assert.equal(cleanup.agentType, 'research_agent');
  assert.equal(cleanup.identifier, report.identifier);
  assert.equal(cleanup.continueOnFailure, true);
  const prompt = textOf(cleanup);
  assert.equal(all.filter((step) => step.label === cleanup.label).length, 1);
  for (const requirement of [
    /shared\/test-stack-lifecycle\.md/u,
    /automated_testing_agent via codeinfo_agents\.run_agent_instruction/u,
    /all verified target test\/proof stacks/iu,
    /without eligibility gates based on active use, idle status, previous agent, staleness, or disposable classification/u,
    /configured offsets/u,
    /live CodeInfo2 harness/u,
    /persistent data deletion/u,
    /unrelated stacks/u,
    /No blanket stop/u,
    /update or remove only the verified target's stack manifest or receipt/u,
    /Do not spawn or delegate to further sub-agents for this assignment\./u,
  ]) {
    assert.match(prompt, requirement);
  }
  assert.doesNotMatch(
    prompt,
    /wait for active work using its stacks to finish/u,
  );
  assert.match(textOf(report), /cleanup outcome/u);
  assert.match(textOf(report), /missing or unavailable, say so/u);
});

test('retrospective publishes before each existing reingest boundary', () => {
  const retrospectiveRaw = fs.readFileSync(
    path.join(repoRoot, 'flows/document_completed_branch_story.json'),
    'utf8',
  );
  assert.equal(
    parseFlowFile(retrospectiveRaw, {
      flowName: 'document_completed_branch_story',
    }).ok,
    true,
  );
  const retrospective = JSON.parse(retrospectiveRaw) as { steps: Step[] };
  const steps = retrospective.steps;
  const indexOfPrompt = (markdownFile: string) => {
    const index = steps.findIndex((step) => step.markdownFile === markdownFile);
    assert.notEqual(index, -1, markdownFile);
    return index;
  };
  const archive = indexOfPrompt(
    'retrospective_story/00-archive-existing-story.md',
  );
  const layout = indexOfPrompt('retrospective_story/01-create-layout.md');
  const identity = indexOfPrompt('retrospective_story/01-publish-branch.md');
  const guidance = indexOfPrompt('retrospective_story/06-manual-guidance.md');
  const inventory = indexOfPrompt(
    'retrospective_story/tasking/01-inventory.md',
  );
  const audit = indexOfPrompt('retrospective_story/10-audit.md');
  assert.equal(archive, 0);
  assertPublication(steps, archive + 1, 'working');
  assert.equal(layout, archive + 3);
  assert.equal(identity, layout + 1);
  const earlyPublication = steps[identity + 1];
  assert.equal(earlyPublication?.type, 'llm');
  assert.equal(earlyPublication?.agentType, 'planning_agent_lite');
  assert.equal(earlyPublication?.identifier, 'commit_attempt_push');
  assert.equal(earlyPublication?.markdownFile, 'commit_attempt_push.md');
  assert.equal(earlyPublication?.continueOnFailure, true);
  assert.ok(guidance > identity + 1);
  assertPublication(steps, guidance + 1, 'plan_scope');
  assert.equal(inventory, guidance + 3);
  assert.ok(audit > inventory);
  assertPublication(steps, audit + 1, 'plan_scope');
  assert.equal(steps.length, audit + 3);
});

test('prompt references resolve inside the harness and avoid project-specific assumptions', () => {
  const prefix = '$CODEINFO_ROOT/codeinfo_markdown/';
  const promptRoot = path.resolve(
    repoRoot,
    'codeinfo_markdown/codeinfo2_implement_story',
  );
  const promptPaths = new Set<string>();
  const pending: string[] = [];
  const add = (relativePath: string) => {
    const resolved = path.resolve(repoRoot, 'codeinfo_markdown', relativePath);
    assert.ok(resolved.startsWith(`${promptRoot}${path.sep}`), relativePath);
    if (!promptPaths.has(relativePath)) {
      promptPaths.add(relativePath);
      pending.push(relativePath);
    }
  };
  const collectReferences = (body: string) => {
    const references = body.matchAll(
      /(?:\$CODEINFO_ROOT\/)?(?:codeinfo_markdown\/)?codeinfo2_implement_story\/[\w./-]+\.md/gu,
    );
    for (const match of references) {
      assert.ok(
        match[0].startsWith(prefix),
        `target-relative prompt reference: ${match[0]}`,
      );
      add(match[0].slice(prefix.length));
    }
  };
  for (const step of all) {
    if (step.markdownFile === 'commit_attempt_push.md') {
      assert.ok(
        fs.existsSync(
          path.join(repoRoot, 'codeinfo_markdown', step.markdownFile),
        ),
      );
    } else if (step.markdownFile) add(step.markdownFile);
    collectReferences(textOf(step));
    if (step.identifier && step.markdownFile !== 'commit_attempt_push.md') {
      assert.match(step.identifier, /^codeinfo2_/u);
    }
  }
  while (pending.length > 0) {
    const prompt = pending.pop() as string;
    const file = path.join(repoRoot, 'codeinfo_markdown', prompt);
    assert.ok(fs.existsSync(file), prompt);
    collectReferences(fs.readFileSync(file, 'utf8'));
  }
  assert.ok(promptPaths.has('codeinfo2_implement_story/merge_base.md'));
  assert.ok(promptPaths.has('codeinfo2_implement_story/tracking.md'));
  assert.doesNotMatch(
    raw,
    /kadshow|\bSHW\b|\bADF\b|\bVR\b|\b2D\b|Patreon|\bdevelop\b|\/home\//iu,
  );
});

test('completion and halt decisions preserve failure handling flags', () => {
  const loop = flow.steps[6].then?.[7].steps ?? [];
  const completion = loop[3];
  const halt = loop[6];
  for (const decision of [completion, halt]) {
    assert.equal(decision.breakOn, 'yes');
    assert.equal(decision.continueOnFailure, true);
    assert.equal(decision.continueOnInvalidResponse, true);
    assert.equal(decision.breakOnFailure, false);
  }
  assert.equal(halt.haltFlow, true);
  const normalization = flow.steps[5];
  const initialDraft = flow.steps[6].then?.[1] as Step;
  assert.notEqual(normalization.continueOnFailure, true, normalization.label);
  assert.notEqual(initialDraft.continueOnFailure, true, initialDraft.label);
  assert.match(
    textOf(normalization),
    /stop before research, proposal or implementation/u,
  );
  for (const step of all.filter((item) => item.type === 'llm')) {
    if (step === normalization || step === initialDraft) continue;
    assert.equal(step.continueOnFailure, true, step.label);
  }
});

test('local and PR review children are direct best-effort stages', () => {
  const local = flow.steps[21];
  assert.equal(local.type, 'subflowWave');
  assert.equal(local.failureMode, 'best_effort');
  assert.equal(local.groups?.[0]?.id, 'codeinfo2_implement_current_plan');
  assert.equal(local.groups?.[0]?.flowName, 'local_review_current_plan');

  const remote = flow.steps[23];
  assert.equal(remote.type, 'subflowWave');
  assert.equal(remote.failureMode, 'best_effort');
  assert.equal(remote.groups?.[0]?.id, 'codeinfo2_pr_current_plan');
  assert.equal(remote.groups?.[0]?.flowName, 'pr_review_current_plan');
});

test('proposal self-assessment stages reference their intended prompt', () => {
  for (const stage of [
    flow.steps[6].then?.[2] as Step,
    flow.steps[6].then?.[7].steps?.[9] as Step,
  ]) {
    assert.match(
      textOf(stage),
      /\$CODEINFO_ROOT\/codeinfo_markdown\/codeinfo2_implement_story\/propose_plan\.md/u,
    );
  }
});

test('saved-plan reviews delegate to the max research agent from the main agent', () => {
  const early = flow.steps[6].then?.[4] as Step;
  const recovery = flow.steps[6].then?.[7].steps?.[11] as Step;
  for (const stage of [early, recovery]) {
    assert.equal(stage.agentType, 'research_agent');
    assert.equal(stage.identifier, 'codeinfo2_research_agent');
    assert.match(textOf(stage), /NEW CLEAN research_agent_max/u);
    assert.match(textOf(stage), /agentName research_agent_max/u);
    assert.match(
      textOf(stage),
      /same research_agent_max for scoped follow-ups/u,
    );
  }
});

// These assertions cover instruction text, not future agent execution.
test('all base integrations preserve wanted human edits alongside existing boundaries', () => {
  const merges = all.filter((step) =>
    textOf(step).includes(
      '$CODEINFO_ROOT/codeinfo_markdown/codeinfo2_implement_story/merge_base.md',
    ),
  );
  assert.deepEqual(merges, [flow.steps[0], flow.steps[11], flow.steps[16]]);
  for (const merge of merges) {
    const instructions = textOf(merge);
    assert.match(
      instructions,
      /unexplained edits presumed intentional human changes/u,
      merge.label,
    );
    assert.match(
      instructions,
      /do not exclude preexisting story edits solely because of provenance/u,
      merge.label,
    );
    assert.match(
      instructions,
      /preserving newer desired edits rather than overwriting them from the baseline/u,
      merge.label,
    );
    assert.match(
      instructions,
      /Do not stage ephemeral\/ignored state or unrelated staged work/u,
      merge.label,
    );
    assert.match(
      instructions,
      /active\/unknown-writer and no-race safeguards/u,
      merge.label,
    );
    assert.match(instructions, /FULL integration merge commit/u, merge.label);
  }
});

test('human edit policy applies to readers and publication without authorship-only blocking', () => {
  const read = (name: string) =>
    fs.readFileSync(path.join(repoRoot, 'codeinfo_markdown', name), 'utf8');
  const shared = read('codeinfo2_implement_story/shared.md');
  assert.match(shared, /## Human edits and provenance/u);
  assert.match(
    shared,
    /Unexplained existing or newly observed in-scope file edits are presumed intentional wanted human changes/u,
  );
  assert.match(shared, /preserve and incorporate their latest contents/u);
  assert.match(
    shared,
    /do not pause, block, revert, or refuse their commit solely because authorship is unknown/u,
  );
  assert.match(
    shared,
    /genuine active or unresolved ownership of an actually dispatched worker/u,
  );
  assert.match(
    shared,
    /Forward this policy concisely with delegated assignments/u,
  );
  for (const name of [
    'shared/current-task-handoff.md',
    'shared/story_behavior_lock.md',
    'final_push.md',
  ]) {
    assert.match(
      read(name),
      /Human edits and provenance[^\n]+codeinfo2_implement_story\/shared\.md/u,
      name,
    );
  }
  assert.match(
    read('shared/story_behavior_lock.md'),
    /Before assessing drift or provenance[^\n]+Human edits and provenance/u,
  );
  const publish = read('codeinfo2_implement_story/publish.md');
  assert.match(publish, /commit_attempt_push\.md/u);
  const publication = read('commit_attempt_push.md');
  assert.match(
    publication,
    /Unknown file authorship is not a reason to block staging or committing/u,
  );
  assert.match(
    publication,
    /stage all tracked changes and all untracked files Git does not ignore/u,
  );
  assert.match(publication, /every distinct additional repository/u);
  assert.match(publication, /Do not add eligibility checks or gates/u);
});

test('initial draft and independent review use distinct fresh research conversations', () => {
  const stages = flow.steps[6].then as Step[];
  const acceptance = textOf(flow.steps[5]);
  assert.match(acceptance, /Before Step 7 research or proposal/u);
  assert.match(acceptance, /human component of mixed obligations/u);
  assert.match(acceptance, /Do not change Jira/u);
  const draft = textOf(stages[1]);
  assert.match(draft, /NEW read-only research_agent_max/u);
  assert.match(draft, /no conversationId/u);
  assert.match(draft, /verified Step 7\.1 evidence/u);
  assert.match(draft, /FULL unsaved initial plan draft/u);
  assert.match(draft, /separate fresh research_agent_max conversation/u);
  assert.match(
    draft,
    /same research_agent_max using that SAME drafter conversationId/u,
  );
  assert.match(draft, /at most 5 exchanges TOTAL, including the initial call/u);
  assert.match(draft, /5 is a ceiling, not a minimum/u);
  assert.match(draft, /Stop early when useful/u);
  assert.match(
    draft,
    /best available draft to Step 7\.3, noting remaining gaps at the cap/u,
  );
  assert.match(draft, /If no draft is available, say so honestly/u);
  assert.match(
    draft,
    /Never invent a draft or treat a partial draft as complete/u,
  );
  assert.match(
    draft,
    /No file, state or Jira writes, tasking, checks, proof, commit or push/u,
  );
  assert.doesNotMatch(draft, /stop the initial planning path/u);
  assert.match(textOf(stages[2]), /use only verified materials/u);
  assert.match(textOf(stages[2]), /do not invent a draft, scope or evidence/u);
  assert.match(
    textOf(stages[2]),
    /same persistent research main conversation/u,
  );
  const review = textOf(stages[4]);
  assert.match(review, /NEW CLEAN research_agent_max/u);
  assert.match(review, /never the drafter’s conversationId/u);
});

test('recovery briefs a fresh drafter on the full remaining plan', () => {
  const recovery = flow.steps[6].then?.[7].steps ?? [];
  const briefing = textOf(recovery[7]);
  for (const requirement of [
    /concise evidence briefing/u,
    /completed\/current work including uncommitted changes/u,
    /restrictions, applicable proof, known problems, previous attempts and uncertainty/u,
    /Do not prescribe solutions or duplicate the drafter’s full investigation/u,
  ]) {
    assert.match(briefing, requirement);
  }
  const draft = textOf(recovery[8]);
  for (const requirement of [
    /EACH recovery proposal delegate the FULL unsaved remaining plan/u,
    /inventory/u,
    /NEW read-only research_agent_max/u,
    /no conversationId/u,
    /independently check what is left and any missed acceptance criteria gaps/u,
    /reconsider failed approaches and explain what differs/u,
    /no scope expansion/u,
    /SAME drafter conversationId/u,
    /at most 5 exchanges TOTAL, including the initial call/u,
    /Stop early when useful/u,
  ]) {
    assert.match(draft, requirement);
  }
});

test('both assessments follow up with their drafter before full output and save', () => {
  const prompt = fs.readFileSync(
    path.join(
      repoRoot,
      'codeinfo_markdown/codeinfo2_implement_story/propose_plan.md',
    ),
    'utf8',
  );
  const question =
    'Can the plan be made more KISS and minimal and simplified to help keep the whole system more robust, perhaps by looking for re-use or existing patterns or just general simplification? Remember that we still need to meet the ACs from a user point of view.';
  assert.equal(prompt.split(question).length - 1, 1);
  const kissSection = prompt
    .split(/#{1,6} KISS follow-up/u)[1]
    ?.split(/\n#{1,6} /u)[0];
  assert.ok(kissSection?.includes(question));
  assert.ok(!raw.includes(question));

  const paths = [
    {
      assessment: flow.steps[6].then?.[2] as Step,
      save: flow.steps[6].then?.[3] as Step,
      review: flow.steps[6].then?.[4] as Step,
    },
    {
      assessment: flow.steps[6].then?.[7].steps?.[9] as Step,
      save: flow.steps[6].then?.[7].steps?.[10] as Step,
      review: flow.steps[6].then?.[7].steps?.[11] as Step,
    },
  ];
  for (const { assessment, save, review } of paths) {
    const parts = (assessment.messages ?? []).flatMap(
      (message) => message.content,
    );
    const actions = parts.filter((part) => part.startsWith('KISS follow-up:'));
    assert.equal(actions.length, 1, assessment.label);
    const index = parts.indexOf(actions[0]);
    assert.ok(
      index > parts.findIndex((part) => part.startsWith('Apply KISS:')),
    );
    assert.ok(
      index < parts.findIndex((part) => part.startsWith('Output SEPARATELY:')),
    );
    for (const requirement of [
      /SAME research_agent_max drafter.*SAME drafter conversationId/u,
      /latest agreed full plan including assessment changes/u,
      /KISS follow-up heading in .*propose_plan\.md/u,
      /one read-only leaf call is outside the five drafting exchanges/u,
      /Main adjudicates.*verified evidence; no change is valid/u,
      /draft, drafter ID or result is unavailable/u,
    ]) {
      assert.match(actions[0], requirement, assessment.label);
    }
    assert.match(textOf(save), /FULL revised-or-retained/u);
    assert.match(textOf(review), /NEW CLEAN research_agent_max/u);
    assert.match(textOf(review), /NO conversationId/u);
    assert.match(
      textOf(review),
      /never (?:the drafter’s|using its) conversationId/u,
    );
  }
});
