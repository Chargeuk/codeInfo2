import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  getActiveRunOwnership,
  releaseConversationLock,
  tryAcquireConversationLock,
} from '../../agents/runLock.js';
import {
  abortInflight,
  registerPendingConversationCancel,
} from '../../chat/inflightRegistry.js';
import { ChatInterface } from '../../chat/interfaces/ChatInterface.js';
import {
  memoryConversations,
  memoryTurns,
  recordMemoryTurn,
} from '../../chat/memoryPersistence.js';
import { __resetProviderBootstrapStatusForTests } from '../../config/runtimeConfig.js';
import { __resetFlowDefinitionCatalogForTests } from '../../flows/flowDefinitionCatalog.js';
import { hashFlowInput } from '../../flows/flowInput.js';
import type { FlowResumeState } from '../../flows/flowState.js';
import {
  __setMarkdownFileResolverDepsForTests,
  __resetMarkdownFileResolverDepsForTests,
} from '../../flows/markdownFileResolver.js';
import {
  __resumePendingFlowWaitsForTests,
  __resetFlowWaitResumeDepsForTests,
  __setFlowWaitResumeDepsForTests,
  getFlowConversationLifecycleStatus,
  getFlowRunStatus,
  resumeInterruptedParentsWithPersistedChildWaitsForStartup,
  startFlowRun as startFlowRunService,
  stopFlowRun,
} from '../../flows/service.js';
import type { FlowJsonObject } from '../../flows/types.js';
import type { RepoEntry } from '../../lmstudio/toolService.js';
import {
  ConversationModel,
  type Conversation,
} from '../../mongo/conversation.js';
import {
  installDeterministicCodexAvailabilityBootstrap,
  resetDeterministicCodexAvailabilityBootstrap,
} from '../support/codexAvailabilityBootstrap.js';
import { withMockedMongoConversationPersistence } from '../support/conversationMongoPersistenceStub.js';
import { removeWritableTree } from '../support/fsCleanup.js';
import {
  clearScopedTestEnvValue,
  setScopedTestEnvValue,
} from '../support/processEnvIsolation.js';
import {
  createIsolatedProviderHomeEnv,
  type IsolatedProviderHomeEnv,
} from '../support/providerHomeHarness.js';
import {
  enterTestEnvOverrides,
  getScopedEnvValue,
  runWithTestEnvOverrides,
} from '../support/testEnvOverrideScope.js';
import {
  resolveConfiguredTestTimeoutMs,
  waitForTestCondition,
} from '../support/testTimeouts.js';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const createSlowChildControl = () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  return { gate, markStarted, release, started };
};
const execFile = promisify(execFileCb);

const buildRepoEntry = (containerPath: string): RepoEntry => ({
  id: path.posix.basename(containerPath.replace(/\\/g, '/')) || 'repo',
  description: null,
  containerPath,
  hostPath: containerPath,
  lastIngestAt: '2026-01-01T00:00:00.000Z',
  embeddingProvider: 'lmstudio',
  embeddingModel: 'model',
  embeddingDimensions: 768,
  model: 'model',
  modelId: 'model',
  lock: {
    embeddingProvider: 'lmstudio',
    embeddingModel: 'model',
    embeddingDimensions: 768,
    lockedModelId: 'model',
    modelId: 'model',
  },
  counts: { files: 0, chunks: 0, embedded: 0 },
  lastError: null,
});

const startFlowRun = async (
  params: Parameters<typeof startFlowRunService>[0],
) =>
  await startFlowRunService({
    listIngestedRepositories: async () => ({
      repos: [],
      lockedModelId: null,
    }),
    ...params,
  });

class SubflowChat extends ChatInterface {
  constructor(
    private readonly slowDelayMs: number,
    private readonly onExecute?: (params: {
      message: string;
      flags: Record<string, unknown>;
      conversationId: string;
    }) => unknown,
    private readonly slowChildGate?: Promise<void>,
  ) {
    super();
  }

  async execute(
    message: string,
    flags: Record<string, unknown>,
    conversationId: string,
    _model: string,
  ) {
    void _model;
    const responseOverride = await this.onExecute?.({
      message,
      flags,
      conversationId,
    });
    const signal = (flags as { signal?: AbortSignal }).signal;
    const abortIfNeeded = () => {
      if (!signal?.aborted) return false;
      this.emit('error', { type: 'error', message: 'aborted' });
      return true;
    };

    if (abortIfNeeded()) return;
    this.emit('thread', { type: 'thread', threadId: conversationId });

    if (message.includes('slow child')) {
      if (this.slowChildGate) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            signal?.removeEventListener('abort', finish);
            resolve();
          };
          signal?.addEventListener('abort', finish, { once: true });
          void this.slowChildGate?.then(finish);
          if (signal?.aborted) finish();
        });
      } else await delay(this.slowDelayMs);
      if (abortIfNeeded()) return;
    }

    if (message.includes('slow child fail')) {
      await delay(this.slowDelayMs);
      if (abortIfNeeded()) return;
      this.emit('error', { type: 'error', message: 'child failed' });
      return;
    }

    if (message.includes('child fail')) {
      this.emit('error', { type: 'error', message: 'child failed' });
      return;
    }

    if (typeof responseOverride === 'string') {
      this.emit('final', { type: 'final', content: responseOverride });
      this.emit('complete', { type: 'complete', threadId: conversationId });
      return;
    }

    if (
      message.includes(
        'Answer with JSON only: {"answer":"yes"} or {"answer":"no"}.',
      )
    ) {
      this.emit('final', {
        type: 'final',
        content: '{"answer":"yes"}',
      });
      this.emit('complete', { type: 'complete', threadId: conversationId });
      return;
    }

    if (abortIfNeeded()) return;
    this.emit('final', { type: 'final', content: 'child ok' });
    this.emit('complete', { type: 'complete', threadId: conversationId });
  }
}

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../',
);

const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> => {
  const resolvedTimeoutMs = resolveConfiguredTestTimeoutMs(timeoutMs);
  const started = Date.now();
  while (Date.now() - started < resolvedTimeoutMs) {
    if (predicate()) return;
    await delay(20);
  }
  throw new Error(
    `Timed out waiting for condition | conversations=${JSON.stringify(
      [...memoryConversations.values()].map((conversation) => ({
        id: conversation._id,
        flowName: conversation.flowName,
        flags: conversation.flags,
      })),
    )} | turns=${JSON.stringify([...memoryTurns.entries()])}`,
  );
};

const waitForAssistantStatus = async (
  conversationId: string,
  status: 'ok' | 'failed' | 'stopped',
  timeoutMs = 5000,
) => {
  await waitFor(() => {
    const turns = memoryTurns.get(conversationId) ?? [];
    return turns.some(
      (turn) => turn.role === 'assistant' && turn.status === status,
    );
  }, timeoutMs);
  const turns = memoryTurns.get(conversationId) ?? [];
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn?.role === 'assistant' && turn.status === status) {
      return turn;
    }
  }
  return undefined;
};

const waitForActiveSubflows = async (conversationId: string) => {
  await waitFor(() => {
    const conversation = memoryConversations.get(conversationId);
    return Array.isArray(
      (
        conversation?.flags as
          | { flow?: { activeSubflows?: unknown } }
          | undefined
      )?.flow?.activeSubflows,
    );
  });
  const conversation = memoryConversations.get(conversationId);
  return ((
    conversation?.flags as {
      flow?: { activeSubflows?: Record<string, unknown>[] };
    }
  )?.flow?.activeSubflows ?? []) as Record<string, unknown>[];
};

const waitForActiveSubflow = async (conversationId: string) => {
  const activeSubflows = await waitForActiveSubflows(conversationId);
  return activeSubflows[0] ?? null;
};

const waitForActiveSubflowCount = async (
  conversationId: string,
  expectedCount: number,
) => {
  await waitFor(() => {
    const conversation = memoryConversations.get(conversationId);
    const activeSubflows =
      (
        conversation?.flags as
          | { flow?: { activeSubflows?: unknown[] } }
          | undefined
      )?.flow?.activeSubflows ?? [];
    return (
      Array.isArray(activeSubflows) && activeSubflows.length === expectedCount
    );
  });
  return waitForActiveSubflows(conversationId);
};

const waitForConversationAssistantStatus = async (
  conversationId: string,
  status: 'ok' | 'failed' | 'stopped',
  timeoutMs = 5000,
) => {
  await waitFor(() => {
    const turns = memoryTurns.get(conversationId) ?? [];
    return turns.some(
      (turn) => turn.role === 'assistant' && turn.status === status,
    );
  }, timeoutMs);
};

const writeFlowFile = async (params: {
  tmpDir: string;
  flowName: string;
  steps: unknown[];
}) => {
  await fs.writeFile(
    path.join(params.tmpDir, `${params.flowName}.json`),
    JSON.stringify(
      {
        description: params.flowName,
        steps: params.steps,
      },
      null,
      2,
    ),
    'utf8',
  );
};

const llmStep = (content: string) => ({
  type: 'llm' as const,
  label: 'Child Step',
  agentType: 'planning_agent',
  identifier: 'planner',
  messages: [{ role: 'user' as const, content: [content] }],
});

const withChildLookupFixture = async (
  run: (fixture: {
    root: string;
    working: string;
    owner: string;
    other: string;
    harness: string;
    fallback: string;
    write: (root: string, name: string, steps: unknown[]) => Promise<void>;
    launch: (
      params?: Partial<Parameters<typeof startFlowRun>[0]>,
    ) => ReturnType<typeof startFlowRun>;
  }) => Promise<void>,
) => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'native-child-lookup-')),
  );
  const working = path.join(root, 'working');
  const owner = path.join(root, 'owner');
  const other = path.join(root, 'other');
  const harness = path.join(root, 'harness');
  const fallback = path.join(harness, 'custom-flows');
  for (const repo of [working, owner, other, harness]) {
    await fs.mkdir(path.join(repo, 'flows'), { recursive: true });
  }
  await fs.mkdir(fallback);
  const agentHome = path.join(harness, 'codeinfo_agents', 'planning_agent');
  await fs.mkdir(agentHome, { recursive: true });
  await fs.writeFile(
    path.join(agentHome, 'config.toml'),
    'model = "gpt-6-luna"\napproval_policy = "never"\nsandbox_mode = "danger-full-access"\n',
  );
  await fs.writeFile(path.join(agentHome, 'auth.json'), '{}');
  const write = async (flowsRoot: string, name: string, steps: unknown[]) =>
    writeFlowFile({ tmpDir: flowsRoot, flowName: name, steps });
  const listRepos = async () => ({
    repos: [working, owner, other, harness].map(buildRepoEntry),
    lockedModelId: null,
  });
  try {
    await runWithTestEnvOverrides(
      {
        FLOWS_DIR: fallback,
        CODEINFO_AGENT_HOME: path.join(harness, 'codeinfo_agents'),
        CODEINFO_CODEX_AGENT_HOME: undefined,
      },
      async () => {
        __setMarkdownFileResolverDepsForTests({
          listIngestedRepositories: listRepos,
        });
        await run({
          root,
          working,
          owner,
          other,
          harness,
          fallback,
          write,
          launch: (params = {}) =>
            startFlowRun({
              flowName: 'parent',
              sourceId: owner,
              working_folder: working,
              source: 'REST',
              listIngestedRepositories: listRepos,
              chatFactory: () => new SubflowChat(0),
              ...params,
            }),
        });
      },
    );
  } finally {
    // Own every child and parent, including authored waits, before removing fixtures.
    for (const conversation of memoryConversations.values()) {
      if (conversation.flowName) await stopFlowRun(conversation._id);
    }
    await waitForTestCondition(
      () =>
        [...memoryConversations.values()].every(
          (conversation) => !getActiveRunOwnership(conversation._id),
        ),
      { description: 'native child fixture run cleanup' },
    );
    __resetMarkdownFileResolverDepsForTests();
    await fs.rm(root, { recursive: true, force: true });
  }
};

const childLookupStep = (
  mode: 'subflow' | 'subflowWave',
  ...flowNames: string[]
) =>
  mode === 'subflow'
    ? subflowStep('Lookup children', ...flowNames)
    : {
        type: 'subflowWave',
        failureMode: 'best_effort',
        groups: flowNames.map((flowName, index) => ({
          kind: 'singleton',
          id: `job${index}`,
          flowName,
        })),
      };

const persistedLookupState = (conversationId: string) =>
  memoryConversations.get(conversationId)?.flags?.flow as
    | FlowResumeState
    | undefined;

const waitForLookupRun = async (conversationId: string) => {
  await waitForTestCondition(
    () => {
      const status = persistedLookupState(conversationId)?.runLifecycle?.status;
      return Boolean(
        status &&
          status !== 'running' &&
          !getActiveRunOwnership(conversationId),
      );
    },
    { description: `native child lookup run ${conversationId} to settle` },
  );
};

test('descendant transcript ancestry survives the sanitized Mongo creation path', async () => {
  await withChildLookupFixture(async ({ working, owner, write, launch }) => {
    await write(path.join(owner, 'flows'), 'parent', [
      subflowStep('Child', 'child'),
    ]);
    await write(path.join(working, 'flows'), 'child', [
      subflowStep('Grandchild', 'grandchild'),
    ]);
    await write(path.join(working, 'flows'), 'grandchild', [
      llmStep('Mongo descendant'),
    ]);
    await withMockedMongoConversationPersistence({
      seedConversations: [],
      run: async ({ conversations }) => {
        const originalSave = ConversationModel.prototype.save;
        const createdFlags = new Map<string, unknown>();
        ConversationModel.prototype.save = async function (
          this: InstanceType<typeof ConversationModel>,
        ) {
          const now = new Date();
          this.createdAt = now;
          this.updatedAt = now;
          const conversation = this.toObject() as Conversation;
          conversations.set(conversation._id, conversation);
          createdFlags.set(
            conversation._id,
            structuredClone(conversation.flags),
          );
          return this;
        } as typeof ConversationModel.prototype.save;
        try {
          const parent = await launch();
          await waitForTestCondition(
            () =>
              Boolean(
                conversations.get(parent.conversationId)?.flags?.flow
                  ?.runLifecycle,
              ) &&
              (
                conversations.get(parent.conversationId)?.flags?.flow
                  ?.runLifecycle as { status: string }
              ).status !== 'running' &&
              !getActiveRunOwnership(parent.conversationId),
            { description: 'Mongo nested flow tree to complete' },
          );
          const child = [...conversations.values()].find(
            (conversation) => conversation.flowName === 'child',
          )!;
          const grandchild = [...conversations.values()].find(
            (conversation) => conversation.flowName === 'grandchild',
          )!;
          assert.ok(child);
          assert.ok(grandchild);
          assert.equal(
            (createdFlags.get(child._id) as Record<string, unknown>).flowChild,
            undefined,
          );
          const parentAncestor = {
            conversationId: parent.conversationId,
            flowName: 'parent',
          };
          assert.deepEqual(
            conversations.get(parent.conversationId)?.flags?.flowChild
              ?.ancestors,
            [],
          );
          assert.deepEqual(child.flags?.flowChild?.ancestors, [parentAncestor]);
          assert.deepEqual(grandchild.flags?.flowChild?.ancestors, [
            parentAncestor,
            { conversationId: child._id, flowName: 'child' },
          ]);
        } finally {
          for (const conversation of conversations.values())
            if (conversation.flowName) await stopFlowRun(conversation._id);
          await waitForTestCondition(
            () =>
              [...conversations.keys()].every(
                (id) => !getActiveRunOwnership(id),
              ),
            { description: 'Mongo descendant fixture cleanup' },
          );
          ConversationModel.prototype.save = originalSave;
        }
      },
    });
  });
});

for (const mode of ['subflow', 'subflowWave'] as const) {
  test(`descendant transcript ancestry persists for new nested ${mode} runs and later waves`, async () => {
    await withChildLookupFixture(async ({ working, owner, write, launch }) => {
      await write(path.join(owner, 'flows'), 'parent', [
        childLookupStep(mode, 'child'),
        llmStep('after child wave'),
      ]);
      await write(path.join(working, 'flows'), 'child', [
        childLookupStep(mode, 'grandchild'),
      ]);
      await write(path.join(working, 'flows'), 'grandchild', [
        llmStep('nested response'),
      ]);
      const parent = await launch();
      await waitForLookupRun(parent.conversationId);
      assert.deepEqual(
        memoryConversations.get(parent.conversationId)?.flags?.flowChild
          ?.ancestors,
        [],
      );
      const children = [...memoryConversations.values()].filter(
        (conversation) =>
          Array.isArray(conversation.flags?.flowChild?.ancestors) &&
          conversation.flags.flowChild.ancestors.some(
            (ancestor) => ancestor.conversationId === parent.conversationId,
          ),
      );
      const child = children.find(
        (conversation) => conversation.flowName === 'child',
      )!;
      const grandchild = children.find(
        (conversation) => conversation.flowName === 'grandchild',
      )!;
      const parentAncestor = {
        conversationId: parent.conversationId,
        flowName: 'parent',
      };
      assert.deepEqual(child.flags?.flowChild?.ancestors, [parentAncestor]);
      assert.deepEqual(grandchild.flags?.flowChild?.ancestors, [
        parentAncestor,
        { conversationId: child._id, flowName: 'child' },
      ]);
      assert.equal(
        persistedLookupState(parent.conversationId)?.activeSubflows?.length ??
          0,
        0,
      );
      const grandchildTurn = (memoryTurns.get(grandchild._id) ?? []).find(
        (turn) => turn.role === 'assistant',
      );
      assert.ok(grandchildTurn);
      assert.deepEqual(grandchildTurn.command?.stepProgress, [
        { position: 1, total: 2 },
        { position: 1, total: 1 },
        { position: 1, total: 1 },
      ]);
      assert.deepEqual(
        persistedLookupState(grandchild._id)?.stepProgressPrefix,
        [
          { position: 1, total: 2 },
          { position: 1, total: 1 },
        ],
      );
      const resumed = await launch({
        conversationId: parent.conversationId,
        resumeStepPath: [],
      });
      await waitForLookupRun(resumed.conversationId);
      assert.equal(resumed.conversationId, parent.conversationId);
      assert.deepEqual(
        memoryConversations.get(parent.conversationId)?.flags?.flowChild
          ?.ancestors,
        [],
      );
      const laterChildren = [...memoryConversations.values()].filter(
        (conversation) => conversation.flowName === 'child',
      );
      assert.ok(laterChildren.length >= 2);
      for (const laterChild of laterChildren)
        assert.deepEqual(laterChild.flags?.flowChild?.ancestors, [
          parentAncestor,
        ]);
    });
  });

  test(`older ${mode} roots stay unrecorded when resumed with new children`, async () => {
    await withChildLookupFixture(async ({ working, owner, write, launch }) => {
      await write(path.join(owner, 'flows'), 'parent', [
        llmStep('old parent'),
        childLookupStep(mode, 'child'),
        llmStep('after old child wave'),
      ]);
      await write(path.join(working, 'flows'), 'child', [llmStep('old child')]);
      const parent = await launch();
      await waitForLookupRun(parent.conversationId);
      // Simulate the persisted shape written before descendant recording existed.
      const stored = memoryConversations.get(parent.conversationId)!;
      delete stored.flags!.flowChild;
      const existingIds = new Set(memoryConversations.keys());
      const resumed = await launch({
        conversationId: parent.conversationId,
        resumeStepPath: [0],
      });
      await waitForLookupRun(resumed.conversationId);
      assert.equal(
        memoryConversations.get(parent.conversationId)?.flags?.flowChild
          ?.ancestors,
        undefined,
      );
      const children = [...memoryConversations.values()].filter(
        (conversation) =>
          conversation.flowName === 'child' &&
          !existingIds.has(conversation._id),
      );
      assert.ok(children.length > 0);
      for (const child of children)
        assert.equal(child.flags?.flowChild?.ancestors, undefined);
    });
  });
}

for (const mode of ['subflow', 'subflowWave'] as const) {
  for (const local of [true, false]) {
    test(`native ${mode} ${local ? 'selects working definition' : 'falls back only after working absence'} and keeps cwd`, async () => {
      await withChildLookupFixture(
        async ({ working, owner, other, fallback, write, launch }) => {
          await write(path.join(owner, 'flows'), 'parent', [
            childLookupStep(mode, 'child'),
          ]);
          await write(path.join(owner, 'flows'), 'child', [
            llmStep('wrong parent owner'),
          ]);
          await write(path.join(other, 'flows'), 'child', [
            llmStep('wrong unrelated repository'),
          ]);
          await write(fallback, 'child', [llmStep('configured child')]);
          if (local)
            await write(path.join(working, 'flows'), 'child', [
              llmStep('working child'),
            ]);
          const executions: Array<{ message: string; cwd: unknown }> = [];
          const parent = await launch({
            chatFactory: () =>
              new SubflowChat(0, ({ message, flags }) => {
                executions.push({
                  message,
                  cwd: flags.workingDirectoryOverride,
                });
              }),
          });
          await waitForLookupRun(parent.conversationId);
          assert.deepEqual(executions, [
            {
              message: local ? 'working child' : 'configured child',
              cwd: working,
            },
          ]);
          const child = findChildFlowConversation({
            parentConversationId: parent.conversationId,
            childFlowName: 'child',
          });
          assert.ok(child);
          const state = persistedLookupState(child._id);
          assert.equal(state?.sourceId, local ? working : undefined);
          assert.equal(state?.workingFolder, working);
          assert.equal(
            state?.flowDefinitionRoot,
            local ? path.join(working, 'flows') : fallback,
          );
          assert.equal(child.flags?.workingFolder, working);
        },
      );
    });
  }

  test(`native ${mode} missing or invalid local children do not use owner or unrelated definitions and isolate success`, async () => {
    await withChildLookupFixture(
      async ({ working, owner, other, fallback, write, launch }) => {
        await write(path.join(owner, 'flows'), 'parent', [
          childLookupStep(mode, 'missing', 'invalid', 'good'),
        ]);
        for (const repo of [owner, other])
          await write(path.join(repo, 'flows'), 'missing', [
            llmStep('must not use other repository'),
          ]);
        await fs.writeFile(path.join(working, 'flows', 'invalid.json'), '{');
        await write(fallback, 'invalid', [
          llmStep('must not hide local invalid'),
        ]);
        await write(fallback, 'good', [llmStep('independent success')]);
        const messages: string[] = [];
        const parent = await launch({
          chatFactory: () =>
            new SubflowChat(0, ({ message }) => {
              messages.push(message);
            }),
        });
        await waitForLookupRun(parent.conversationId);
        assert.deepEqual(messages, ['independent success']);
        const turns = memoryTurns.get(parent.conversationId) ?? [];
        const content = turns.map((turn) => String(turn.content)).join('\n');
        assert.match(content, /missing/);
        assert.match(content, /invalid/);
        if (mode === 'subflowWave') {
          const progress = persistedLookupState(
            parent.conversationId,
          )?.subflowWaveProgress;
          assert.equal(progress?.failed, 2);
          assert.equal(progress?.completed, 1);
        }
      },
    );
  });
}

test('story root dispatch refreshes evidence on every instruction, decision and retry through nested flows', async () => {
  await runWithTestEnvOverrides({ FLOW_AND_COMMAND_RETRIES: '2' }, async () => {
    await withChildLookupFixture(async ({ working, owner, write, launch }) => {
      await fs.mkdir(path.join(working, 'codeinfo_markdown'));
      await fs.writeFile(
        path.join(working, 'codeinfo_markdown', 'fresh.md'),
        'markdown evidence task',
      );
      await write(path.join(owner, 'flows'), 'codeinfo2_implement_story', [
        llmStep('inline evidence task'),
        {
          type: 'llm',
          agentType: 'planning_agent',
          identifier: 'planner',
          markdownFile: 'fresh.md',
        },
        {
          type: 'startLoop',
          maxIterations: 2,
          steps: [
            {
              type: 'break',
              agentType: 'planning_agent',
              identifier: 'planner',
              question: 'Is evidence ready?',
              breakOn: 'yes',
              breakOnFailure: true,
            },
          ],
        },
        subflowStep('Child', 'fresh-child'),
      ]);
      await write(path.join(working, 'flows'), 'fresh-child', [
        subflowStep('Grandchild', 'fresh-grandchild'),
      ]);
      await write(path.join(working, 'flows'), 'fresh-grandchild', [
        llmStep('nested evidence task'),
      ]);
      await write(
        path.join(owner, 'flows'),
        'codeinfo2_implement_story_extra',
        [llmStep('unrelated task')],
      );
      const messages: string[] = [];
      let decisions = 0;
      const parent = await launch({
        flowName: 'codeinfo2_implement_story',
        input: { review_batch: { batch_root: '/assigned/batch' } },
        chatFactory: () =>
          new SubflowChat(0, ({ message }) => {
            messages.push(message);
            if (message.includes('Is evidence ready?')) {
              decisions += 1;
              return decisions === 1
                ? '{"answer":"maybe"}'
                : decisions === 2
                  ? '{"answer":"no"}'
                  : '{"answer":"yes"}';
            }
          }),
      });
      await waitForLookupRun(parent.conversationId);
      assert.equal(
        (await getFlowRunStatus(parent.conversationId))?.status,
        'ok',
      );
      assert.equal(decisions, 3);
      assert.equal(messages.length, 6);
      for (const message of messages) {
        assert.equal(message.split('\n\nFresh evidence\n').length - 1, 1);
        assert.match(message, /agents may have changed files or evidence/u);
        assert.match(message, /previous understanding may be incorrect/u);
        assert.match(
          message,
          /tools in THIS invocation.*reread relevant files.*recheck current values/u,
        );
        assert.match(message, /identical instructions/u);
        assert.match(message, /after delegated changes/u);
        assert.match(message, /assigned pinned candidates/u);
        assert.match(
          message,
          /Never repeat tests or side effects merely to refresh/u,
        );
      }
      assert.ok(
        messages.some((message) => message.includes('inline evidence task')),
      );
      assert.ok(
        messages.some((message) => message.includes('markdown evidence task')),
      );
      assert.ok(
        messages.some((message) => message.includes('nested evidence task')),
      );
      const decisionMessages = messages.filter((message) =>
        message.includes('Is evidence ready?'),
      );
      assert.equal(decisionMessages.length, 3);
      for (const message of messages.filter(
        (item) => !item.includes('nested evidence task'),
      )) {
        assert.match(message, /# Scheduler-assigned review batch/u);
        assert.ok(message.includes('/assigned/batch'));
      }
      for (const message of decisionMessages) {
        assert.match(
          message,
          /Answer with JSON only: \{"answer":"yes"\} or \{"answer":"no"\}\./u,
        );
      }
      assert.match(decisionMessages[1], /previous attempt/u);

      const unrelatedMessages: string[] = [];
      const unrelated = await launch({
        flowName: 'codeinfo2_implement_story_extra',
        chatFactory: () =>
          new SubflowChat(0, ({ message }) => {
            unrelatedMessages.push(message);
          }),
      });
      await waitForLookupRun(unrelated.conversationId);
      assert.equal(
        (await getFlowRunStatus(unrelated.conversationId))?.status,
        'ok',
      );
      assert.deepEqual(unrelatedMessages, ['unrelated task']);
    });
  });
});

test('native default child uses harness instructions with working overrides and nested lookup returns to working repository', async () => {
  await withChildLookupFixture(
    async ({ working, owner, harness, fallback, write, launch }) => {
      for (const repo of [working, owner, harness])
        await fs.mkdir(path.join(repo, 'codeinfo_markdown'));
      await fs.writeFile(
        path.join(harness, 'codeinfo_markdown', 'default.md'),
        'harness instructions',
      );
      await fs.writeFile(
        path.join(owner, 'codeinfo_markdown', 'default.md'),
        'wrong parent owner instructions',
      );
      await fs.writeFile(
        path.join(harness, 'codeinfo_markdown', 'override.md'),
        'harness overridden instructions',
      );
      await fs.writeFile(
        path.join(working, 'codeinfo_markdown', 'override.md'),
        'working instructions',
      );
      const markdownStep = (markdownFile: string) => ({
        type: 'llm',
        agentType: 'planning_agent',
        identifier: 'planner',
        markdownFile,
      });
      await write(path.join(owner, 'flows'), 'parent', [
        subflowStep('Default child', 'outer'),
      ]);
      await write(fallback, 'outer', [
        markdownStep('default.md'),
        markdownStep('override.md'),
        subflowStep('Nested local', 'leaf'),
      ]);
      await write(path.join(working, 'flows'), 'leaf', [
        llmStep('nested working definition'),
      ]);
      await write(fallback, 'leaf', [llmStep('wrong nested default')]);
      const messages: string[] = [];
      const parent = await launch({
        chatFactory: () =>
          new SubflowChat(0, ({ message }) => {
            messages.push(message);
          }),
      });
      await waitForLookupRun(parent.conversationId);
      assert.deepEqual(messages, [
        'harness instructions',
        'working instructions',
        'nested working definition',
      ]);
      const outer = findChildFlowConversation({
        parentConversationId: parent.conversationId,
        childFlowName: 'outer',
      });
      const leaf = findChildFlowConversation({
        parentConversationId: parent.conversationId,
        childFlowName: 'leaf',
      });
      assert.equal(persistedLookupState(outer!._id)?.sourceId, undefined);
      assert.equal(persistedLookupState(leaf!._id)?.sourceId, working);
      assert.equal(persistedLookupState(leaf!._id)?.workingFolder, working);
    },
  );
});

test('native wave resolves each validated target cwd independently and isolates missing and invalid targets', async () => {
  await withChildLookupFixture(
    async ({ root, working, owner, fallback, write, launch }) => {
      const second = path.join(root, 'second');
      await fs.mkdir(path.join(second, 'flows'), { recursive: true });
      await write(path.join(working, 'flows'), 'review', [
        llmStep('first working review'),
      ]);
      await write(path.join(second, 'flows'), 'review', [
        llmStep('second working review'),
      ]);
      await write(fallback, 'review', [llmStep('fallback review')]);
      await write(path.join(owner, 'flows'), 'parent', [
        {
          type: 'subflowWave',
          failureMode: 'best_effort',
          groups: [
            {
              kind: 'matrix',
              id: 'reviews',
              itemsFrom: 'targets',
              itemName: 'target',
              flowNames: ['review'],
              bindings: { workingFolderFrom: 'target.repo_root' },
            },
          ],
        },
      ]);
      const messages: string[] = [];
      const parent = await launch({
        input: {
          targets: [
            { target_id: 'first', repo_root: working },
            { target_id: 'second', repo_root: second },
            { target_id: 'default', repo_root: owner },
            { target_id: 'unsafe', repo_root: path.join(root, 'unlisted') },
          ],
        },
        listIngestedRepositories: async () => ({
          repos: [working, owner, second].map(buildRepoEntry),
          lockedModelId: null,
        }),
        chatFactory: () =>
          new SubflowChat(0, ({ message }) => {
            messages.push(message);
          }),
      });
      await waitForLookupRun(parent.conversationId);
      assert.deepEqual(messages.sort(), [
        'fallback review',
        'first working review',
        'second working review',
      ]);
      const progress = persistedLookupState(
        parent.conversationId,
      )?.subflowWaveProgress;
      assert.equal(progress?.completed, 3);
      assert.equal(progress?.failed, 1);
      const children = findChildFlowConversations({
        parentConversationId: parent.conversationId,
        childFlowNames: ['review'],
      });
      assert.equal(children.length, 3);
      assert.deepEqual(
        children
          .map((child) => persistedLookupState(child._id)?.workingFolder)
          .sort(),
        [owner, second, working].sort(),
      );
    },
  );
});

test('native cycle identity permits same names across roots and detects true root recursion', async () => {
  await withChildLookupFixture(async ({ working, owner, write, launch }) => {
    await write(path.join(owner, 'flows'), 'parent', [
      subflowStep('Same name different root', 'parent'),
    ]);
    await write(path.join(working, 'flows'), 'parent', [
      llmStep('distinct root child'),
      childLookupStep('subflowWave', 'parent'),
    ]);
    const messages: string[] = [];
    const parent = await launch({
      chatFactory: () =>
        new SubflowChat(0, ({ message }) => {
          messages.push(message);
        }),
    });
    await waitForLookupRun(parent.conversationId);
    assert.deepEqual(messages, ['distinct root child']);
    const children = findChildFlowConversations({
      parentConversationId: parent.conversationId,
      childFlowNames: ['parent'],
    });
    assert.equal(children.length, 1);
    const progress = persistedLookupState(
      children[0]!._id,
    )?.subflowWaveProgress;
    assert.equal(progress?.failed, 1);
    assert.match(progress?.jobs[0]?.reason ?? '', /Subflow cycle detected/);
    assert.match(
      progress?.jobs[0]?.reason ?? '',
      new RegExp(path.join(working, 'flows')),
    );
  });
});

test('native unreadable local child reports its underlying cause and isolates an independent fallback child', async (t) => {
  await withChildLookupFixture(
    async ({ working, owner, fallback, write, launch }) => {
      await write(path.join(owner, 'flows'), 'parent', [
        childLookupStep('subflowWave', 'unreadable', 'good'),
      ]);
      await write(path.join(working, 'flows'), 'unreadable', [
        llmStep('must not execute unreadable local'),
      ]);
      await write(fallback, 'unreadable', [
        llmStep('must not execute shadowing fallback'),
      ]);
      await write(fallback, 'good', [llmStep('successful independent child')]);
      const originalRead = fs.readFile;
      const localFile = path.join(working, 'flows', 'unreadable.json');
      const mocked = t.mock.method(
        fs,
        'readFile',
        (...args: Parameters<typeof fs.readFile>) => {
          if (String(args[0]) === localFile)
            throw Object.assign(
              new Error('EACCES controlled local flow read'),
              { code: 'EACCES' },
            );
          return originalRead(...args);
        },
      );
      try {
        const messages: string[] = [];
        const parent = await launch({
          chatFactory: () =>
            new SubflowChat(0, ({ message }) => {
              messages.push(message);
            }),
        });
        await waitForLookupRun(parent.conversationId);
        assert.deepEqual(messages, ['successful independent child']);
        const progress = persistedLookupState(
          parent.conversationId,
        )?.subflowWaveProgress;
        assert.equal(progress?.completed, 1);
        assert.equal(progress?.failed, 1);
        const reason =
          progress?.jobs.find((job) => job.flowName === 'unreadable')?.reason ??
          '';
        assert.match(reason, /EACCES controlled local flow read/);
        assert.ok(reason.includes(localFile));
      } finally {
        mocked.mock.restore();
      }
    },
  );
});

for (const mode of ['subflow', 'subflowWave'] as const) {
  for (const [local, story] of [
    [true, false],
    [false, false],
    ...(mode === 'subflow' ? [[true, true]] : []),
  ]) {
    const parentName = story ? 'codeinfo2_implement_story' : 'parent';
    test(`native ${mode} pins ${local ? 'local' : 'default'} ${story ? 'story ' : ''}root through authored wait and startup wait recovery`, async () => {
      await withChildLookupFixture(
        async ({ working, owner, fallback, write, launch }) => {
          const selectedRoot = local ? path.join(working, 'flows') : fallback;
          const messages: string[] = [];
          const chatFactory = () =>
            new SubflowChat(0, ({ message }) => {
              messages.push(message);
            });
          const wakes: Array<() => void> = [];
          let parentObservedWait = false;
          __setFlowWaitResumeDepsForTests({
            scheduleWake: ({ onWake }) => {
              wakes.push(onWake);
              return { cancel: () => undefined };
            },
            resumeFlowRun: (params) => launch({ ...params, chatFactory }),
          });
          await write(path.join(owner, 'flows'), parentName, [
            childLookupStep(mode, 'child'),
          ]);
          await write(selectedRoot, 'child', [
            { type: 'wait', seconds: 60 },
            llmStep(local ? 'pinned local' : 'pinned default'),
          ]);
          await write(path.join(owner, 'flows'), 'child', [
            llmStep('wrong inherited parent definition'),
          ]);
          const parent = await launch({
            flowName: parentName,
            chatFactory,
            onStopUnwindCheckpoint: ({ checkpoint }) => {
              if (checkpoint === 'runSubflowJobs.child_wait_observed')
                parentObservedWait = true;
            },
          });
          await waitForTestCondition(() => wakes.length === 1, {
            description: 'native child authored wait to schedule',
          });
          const child = findChildFlowConversation({
            parentConversationId: parent.conversationId,
            childFlowName: 'child',
          });
          assert.ok(child);
          await waitForTestCondition(() => !getActiveRunOwnership(child._id), {
            description: 'waiting child ownership to release',
          });
          assert.equal(
            persistedLookupState(child._id)?.flowDefinitionRoot,
            selectedRoot,
          );
          await waitForTestCondition(() => parentObservedWait, {
            description: 'parent to observe authored child wait',
          });
          // A fresh process catalog may now see a competing definition; the saved binding wins.
          await write(local ? fallback : path.join(working, 'flows'), 'child', [
            { type: 'wait', seconds: 60 },
            llmStep('wrong competing definition'),
          ]);
          __resetFlowDefinitionCatalogForTests();
          __resetFlowWaitResumeDepsForTests();
          wakes.length = 0;
          __setFlowWaitResumeDepsForTests({
            scheduleWake: ({ onWake }) => {
              wakes.push(onWake);
              return { cancel: () => undefined };
            },
            // Deliberately supply the parent source to exercise intentional-default binding.
            resumeFlowRun: (params) =>
              launch({ ...params, sourceId: owner, chatFactory }),
          });
          assert.equal(await __resumePendingFlowWaitsForTests(), 1);
          assert.equal(wakes.length, 1);
          wakes[0]!();
          await waitForLookupRun(child._id);
          await waitForLookupRun(parent.conversationId);
          assert.equal(
            persistedLookupState(parent.conversationId)?.runLifecycle?.status,
            'ok',
          );
          assert.equal(
            persistedLookupState(child._id)?.runLifecycle?.status,
            'ok',
          );
          if (story) {
            assert.equal(messages.length, 1);
            assert.ok(messages[0]!.startsWith('pinned local'));
            assert.equal(
              messages[0]!.split('\n\nFresh evidence\n').length - 1,
              1,
            );
          } else {
            assert.deepEqual(messages, [
              local ? 'pinned local' : 'pinned default',
            ]);
          }
          assert.equal(
            persistedLookupState(child._id)?.flowDefinitionRoot,
            selectedRoot,
          );
          assert.equal(
            persistedLookupState(child._id)?.sourceId,
            local ? working : undefined,
          );
          assert.equal(persistedLookupState(child._id)?.workingFolder, working);
        },
      );
    });
  }
}

test('native pinned root rejects changed configuration, arbitrary persisted roots and missing selected definitions', async () => {
  await withChildLookupFixture(
    async ({ root, working, owner, fallback, write, launch }) => {
      __setFlowWaitResumeDepsForTests({
        scheduleWake: () => ({ cancel: () => undefined }),
      });
      await write(path.join(owner, 'flows'), 'parent', [
        subflowStep('Waiting child', 'child'),
      ]);
      await write(fallback, 'child', [
        { type: 'wait', seconds: 60 },
        { type: 'wait', seconds: 1 },
      ]);
      const parent = await launch();
      await waitForTestCondition(
        () =>
          Boolean(
            findChildFlowConversation({
              parentConversationId: parent.conversationId,
              childFlowName: 'child',
            })?.flags?.flow,
          ),
        { description: 'bound child state to persist' },
      );
      const child = findChildFlowConversation({
        parentConversationId: parent.conversationId,
        childFlowName: 'child',
      })!;
      await waitForTestCondition(
        () =>
          Boolean(persistedLookupState(child._id)?.wait) &&
          !getActiveRunOwnership(child._id),
        { description: 'bound child to pause' },
      );
      await stopFlowRun(parent.conversationId);
      const resume = () =>
        launch({
          flowName: 'child',
          conversationId: child._id,
          resumeStepPath: [0],
        });
      const untrusted = path.join(root, 'untrusted');
      (
        persistedLookupState(child._id) as unknown as Record<string, unknown>
      ).flowDefinitionRoot = 42;
      await assert.rejects(
        resume(),
        (error: unknown) =>
          (error as { code: string }).code === 'INVALID_REQUEST',
      );
      persistedLookupState(child._id)!.flowDefinitionRoot = untrusted;
      await assert.rejects(
        resume(),
        (error: unknown) =>
          (error as { code: string }).code === 'INVALID_REQUEST',
      );
      persistedLookupState(child._id)!.flowDefinitionRoot = fallback;
      await fs.mkdir(untrusted);
      await write(untrusted, 'child', [{ type: 'wait', seconds: 1 }]);
      await runWithTestEnvOverrides({ FLOWS_DIR: untrusted }, async () => {
        await assert.rejects(
          resume(),
          (error: unknown) =>
            (error as { code: string }).code === 'INVALID_REQUEST',
        );
      });
      await fs.rm(path.join(fallback, 'child.json'));
      await write(path.join(working, 'flows'), 'child', [
        { type: 'wait', seconds: 1 },
      ]);
      __resetFlowDefinitionCatalogForTests();
      await assert.rejects(
        resume(),
        (error: unknown) =>
          (error as { code: string }).code === 'FLOW_NOT_FOUND',
      );
    },
  );
});

test('native local harness definition resumes with an unlisted harness owner and a distinct configured fallback', async () => {
  await withChildLookupFixture(
    async ({ owner, harness, fallback, write, launch }) => {
      const wakes: Array<() => void> = [];
      let parentObservedWait = false;
      const messages: string[] = [];
      const chatFactory = () =>
        new SubflowChat(0, ({ message }) => {
          messages.push(message);
        });
      const listRepos = async () => ({
        repos: [buildRepoEntry(owner)],
        lockedModelId: null,
      });
      __setFlowWaitResumeDepsForTests({
        scheduleWake: ({ onWake }) => {
          wakes.push(onWake);
          return { cancel: () => undefined };
        },
        resumeFlowRun: (params) =>
          launch({
            ...params,
            working_folder: harness,
            listIngestedRepositories: listRepos,
            chatFactory,
          }),
      });
      await write(path.join(owner, 'flows'), 'parent', [
        subflowStep('Harness local', 'child'),
      ]);
      await write(path.join(harness, 'flows'), 'child', [
        { type: 'wait', seconds: 60 },
        llmStep('harness local child'),
      ]);
      await write(fallback, 'child', [
        { type: 'wait', seconds: 60 },
        llmStep('wrong harness fallback child'),
      ]);
      const parent = await launch({
        working_folder: harness,
        listIngestedRepositories: listRepos,
        chatFactory,
        onStopUnwindCheckpoint: ({ checkpoint }) => {
          if (checkpoint === 'runSubflowJobs.child_wait_observed')
            parentObservedWait = true;
        },
      });
      await waitForTestCondition(() => wakes.length === 1, {
        description: 'unlisted harness local child wait',
      });
      const child = findChildFlowConversation({
        parentConversationId: parent.conversationId,
        childFlowName: 'child',
      })!;
      await waitForTestCondition(() => !getActiveRunOwnership(child._id), {
        description: 'unlisted harness child wait release',
      });
      await waitForTestCondition(() => parentObservedWait, {
        description: 'parent to observe validated child wait',
      });
      wakes[0]!();
      await waitForLookupRun(parent.conversationId);
      assert.equal(
        persistedLookupState(parent.conversationId)?.runLifecycle?.status,
        'ok',
      );
      assert.deepEqual(messages, ['harness local child']);
      assert.equal(persistedLookupState(child._id)?.sourceId, harness);
      assert.equal(
        persistedLookupState(child._id)?.flowDefinitionRoot,
        path.join(harness, 'flows'),
      );
    },
  );
});

test('native child lookup and resume use the validated mounted working path', async () => {
  await withChildLookupFixture(
    async ({ root, owner, fallback, write, launch }) => {
      const host = path.join(root, 'host');
      const mounted = path.join(root, 'mounted');
      const working = path.join(mounted, 'mapped-repo');
      await fs.mkdir(path.join(working, 'flows'), { recursive: true });
      await write(path.join(owner, 'flows'), 'parent', [
        subflowStep('Mounted child', 'child'),
      ]);
      await write(path.join(working, 'flows'), 'child', [
        { type: 'wait', seconds: 60 },
        llmStep('mounted local child'),
      ]);
      await write(fallback, 'child', [
        { type: 'wait', seconds: 60 },
        llmStep('wrong mounted fallback'),
      ]);
      const wakes: Array<() => void> = [];
      let parentObservedWait = false;
      const calls: unknown[] = [];
      const chatFactory = () =>
        new SubflowChat(0, ({ flags }) => {
          calls.push(flags.workingDirectoryOverride);
        });
      const listRepos = async () => ({
        repos: [buildRepoEntry(owner), buildRepoEntry('/data/mapped-repo')],
        lockedModelId: null,
      });
      await runWithTestEnvOverrides(
        {
          CODEINFO_HOST_INGEST_DIR: host,
          CODEINFO_CODEX_WORKDIR: mounted,
          CODEX_WORKDIR: undefined,
        },
        async () => {
          __setFlowWaitResumeDepsForTests({
            scheduleWake: ({ onWake }) => {
              wakes.push(onWake);
              return { cancel: () => undefined };
            },
            resumeFlowRun: (params) =>
              launch({
                ...params,
                working_folder: undefined,
                listIngestedRepositories: listRepos,
                chatFactory,
              }),
          });
          const parent = await launch({
            working_folder: path.join(host, 'mapped-repo'),
            listIngestedRepositories: listRepos,
            chatFactory,
            onStopUnwindCheckpoint: ({ checkpoint }) => {
              if (checkpoint === 'runSubflowJobs.child_wait_observed')
                parentObservedWait = true;
            },
          });
          await waitForTestCondition(() => wakes.length === 1, {
            description: 'mapped native child wait',
          });
          const child = findChildFlowConversation({
            parentConversationId: parent.conversationId,
            childFlowName: 'child',
          })!;
          await waitForTestCondition(() => !getActiveRunOwnership(child._id), {
            description: 'mapped child wait release',
          });
          assert.equal(persistedLookupState(child._id)?.workingFolder, working);
          await waitForTestCondition(() => parentObservedWait, {
            description: 'parent to observe validated child wait',
          });
          wakes[0]!();
          await waitForLookupRun(parent.conversationId);
          assert.equal(
            persistedLookupState(parent.conversationId)?.runLifecycle?.status,
            'ok',
          );
          assert.deepEqual(calls, [working]);
          assert.equal(
            persistedLookupState(child._id)?.flowDefinitionRoot,
            path.join(working, 'flows'),
          );
        },
      );
    },
  );
});

for (const local of [true, false]) {
  test(`native child cancellation resume retains ${local ? 'local' : 'default'} definition after catalog restart`, async () => {
    await withChildLookupFixture(
      async ({ working, owner, fallback, write, launch }) => {
        const selectedRoot = local ? path.join(working, 'flows') : fallback;
        await write(path.join(owner, 'flows'), 'parent', [
          childLookupStep('subflowWave', 'child'),
        ]);
        await write(selectedRoot, 'child', [
          llmStep('before cancellation'),
          llmStep('slow child selected root'),
        ]);
        const control = createSlowChildControl();
        const messages: string[] = [];
        const parent = await launch({
          chatFactory: () =>
            new SubflowChat(
              0,
              ({ message }) => {
                messages.push(message);
                if (message.includes('slow child')) control.markStarted();
              },
              control.gate,
            ),
        });
        try {
          await control.started;
          const child = findChildFlowConversation({
            parentConversationId: parent.conversationId,
            childFlowName: 'child',
          });
          assert.ok(child);
          await waitForTestCondition(
            () =>
              Boolean(
                persistedLookupState(
                  parent.conversationId,
                )?.activeSubflows?.some(
                  (entry) => entry.conversationId === child._id,
                ),
              ),
            { description: 'parent to track gated child before cancellation' },
          );
          const recordedAncestry = structuredClone(
            child.flags?.flowChild?.ancestors,
          );
          assert.deepEqual(recordedAncestry, [
            { conversationId: parent.conversationId, flowName: 'parent' },
          ]);
          await stopFlowRun(parent.conversationId);
          await waitForLookupRun(parent.conversationId);
          await waitForLookupRun(child._id);
          assert.equal(
            persistedLookupState(child._id)?.runLifecycle?.status,
            'stopped',
          );
          await write(local ? fallback : path.join(working, 'flows'), 'child', [
            llmStep('wrong before cancellation'),
            llmStep('wrong competing resumed child'),
          ]);
          __resetFlowDefinitionCatalogForTests();
          const resumed = await launch({
            conversationId: parent.conversationId,
            resumeStepPath: persistedLookupState(parent.conversationId)!
              .stepPath,
            chatFactory: () =>
              new SubflowChat(0, ({ message }) => {
                messages.push(message);
              }),
          });
          await waitForLookupRun(resumed.conversationId);
          assert.deepEqual(
            memoryConversations.get(child._id)?.flags?.flowChild?.ancestors,
            recordedAncestry,
          );
          assert.equal(
            persistedLookupState(resumed.conversationId)?.runLifecycle?.status,
            'ok',
          );
          assert.deepEqual(messages, [
            'before cancellation',
            'slow child selected root',
            'slow child selected root',
          ]);
          assert.equal(
            persistedLookupState(child._id)?.flowDefinitionRoot,
            selectedRoot,
          );
          assert.equal(
            persistedLookupState(child._id)?.sourceId,
            local ? working : undefined,
          );
        } finally {
          control.release();
        }
      },
    );
  });
}

test('native legacy default child resume does not inherit the ingested parent source', async () => {
  await withChildLookupFixture(
    async ({ working, owner, fallback, write, launch }) => {
      __setFlowWaitResumeDepsForTests({
        scheduleWake: () => ({ cancel: () => undefined }),
      });
      await write(path.join(owner, 'flows'), 'parent', [
        childLookupStep('subflowWave', 'child'),
      ]);
      await write(fallback, 'child', [
        { type: 'wait', seconds: 60 },
        llmStep('legacy default child'),
      ]);
      await write(path.join(owner, 'flows'), 'child', [
        { type: 'wait', seconds: 60 },
        llmStep('wrong legacy parent source'),
      ]);
      const parent = await launch();
      await waitForTestCondition(
        () =>
          Boolean(
            findChildFlowConversation({
              parentConversationId: parent.conversationId,
              childFlowName: 'child',
            })?.flags?.flow,
          ),
        { description: 'legacy child state' },
      );
      const child = findChildFlowConversation({
        parentConversationId: parent.conversationId,
        childFlowName: 'child',
      })!;
      await waitForTestCondition(
        () =>
          Boolean(persistedLookupState(child._id)?.wait) &&
          !getActiveRunOwnership(child._id),
        { description: 'legacy child authored pause' },
      );
      await stopFlowRun(parent.conversationId);
      await waitForLookupRun(parent.conversationId);
      delete persistedLookupState(child._id)!.flowDefinitionRoot;
      await write(path.join(working, 'flows'), 'child', [
        { type: 'wait', seconds: 60 },
        llmStep('new local definition must not replace legacy default'),
      ]);
      __resetFlowDefinitionCatalogForTests();
      const messages: string[] = [];
      await launch({
        conversationId: parent.conversationId,
        resumeStepPath: persistedLookupState(parent.conversationId)!.stepPath,
        chatFactory: () =>
          new SubflowChat(0, ({ message }) => {
            messages.push(message);
          }),
      });
      await waitForLookupRun(parent.conversationId);
      assert.deepEqual(messages, ['legacy default child']);
      assert.equal(persistedLookupState(child._id)?.sourceId, undefined);
    },
  );
});

test('native startup keeps pinned parent and child roots when resuming the saved cursor', async () => {
  await withChildLookupFixture(async ({ harness, fallback, write }) => {
    const wakes: Array<{ resumeAt: number; onWake: () => void }> = [];
    __setFlowWaitResumeDepsForTests({
      now: () => now.getTime(),
      nowIso: () => now.toISOString(),
      scheduleWake: ({ resumeAt, onWake }) => {
        wakes.push({ resumeAt, onWake });
        return { cancel: () => undefined };
      },
    });
    await write(fallback, 'parent', [
      subflowStep('Waiting child', 'child'),
      { type: 'wait', seconds: 17 },
    ]);
    await write(fallback, 'child', [{ type: 'wait', seconds: 60 }]);
    await write(path.join(harness, 'flows'), 'parent', [
      subflowStep('Wrong parent', 'child'),
      { type: 'wait', seconds: 31 },
    ]);
    await write(path.join(harness, 'flows'), 'child', [
      { type: 'wait', seconds: 60 },
      { type: 'wait', seconds: 60 },
    ]);
    const now = new Date();
    const parentId = randomUUID();
    const childId = randomUUID();
    const parentExecutionId = randomUUID();
    const childExecutionId = randomUUID();
    const baseConversation = {
      provider: 'codex',
      model: 'gpt-6-luna',
      source: 'REST',
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    memoryConversations.set(childId, {
      ...baseConversation,
      _id: childId,
      title: 'Pinned child',
      flowName: 'child',
      flags: {
        workingFolder: harness,
        flow: {
          executionId: childExecutionId,
          flowDefinitionRoot: fallback,
          workingFolder: harness,
          stepPath: [0],
          loopStack: [],
          agentConversations: {},
          agentThreads: {},
          runLifecycle: { status: 'running', updatedAt: now.toISOString() },
          wait: {
            executionId: childExecutionId,
            stepPath: [0],
            loopStack: [],
            workingFolder: harness,
            resumeAt: now.getTime() + 60_000,
          },
        },
      },
    } as Conversation);
    memoryConversations.set(parentId, {
      ...baseConversation,
      _id: parentId,
      title: 'Pinned parent',
      flowName: 'parent',
      flags: {
        workingFolder: harness,
        flow: {
          executionId: parentExecutionId,
          flowDefinitionRoot: fallback,
          workingFolder: harness,
          stepPath: [0],
          loopStack: [],
          agentConversations: {},
          agentThreads: {},
          activeSubflows: [
            activeSubflowState({
              stepPath: [0],
              flowName: 'child',
              conversationId: childId,
              runToken: 'pre-restart-child-token',
            }),
          ],
          runLifecycle: { status: 'orphaned', updatedAt: now.toISOString() },
          restartReconciliation: {
            status: 'interrupted',
            reconciledAt: now.toISOString(),
            resumeStepPath: [0],
            interruptedSubflowCount: 1,
            interruptedWaveRunningCount: 0,
          },
        },
      },
    } as Conversation);
    assert.equal(
      await resumeInterruptedParentsWithPersistedChildWaitsForStartup(),
      1,
    );
    await waitForTestCondition(
      () =>
        Boolean(persistedLookupState(parentId)?.wait) &&
        !getActiveRunOwnership(parentId),
      {
        description:
          'startup parent to resume the saved cursor and reach its authored wait',
      },
    );
    // Resume cursors refer to completed steps; the next wait identifies the loaded definition.
    assert.deepEqual(persistedLookupState(parentId)?.wait?.stepPath, [1]);
    assert.equal(
      persistedLookupState(parentId)?.wait?.resumeAt,
      now.getTime() + 17_000,
    );
    assert.equal(persistedLookupState(parentId)?.flowDefinitionRoot, fallback);
    assert.equal(persistedLookupState(childId)?.flowDefinitionRoot, fallback);
    assert.equal(
      persistedLookupState(parentId)?.executionId,
      parentExecutionId,
    );
    assert.equal(persistedLookupState(childId)?.executionId, childExecutionId);
    assert.ok(persistedLookupState(childId)?.wait);
    assert.equal(await __resumePendingFlowWaitsForTests([childId]), 1);
    assert.equal(wakes.length, 2);
  });
});

const continueStep = (question: string) => ({
  type: 'continue' as const,
  agentType: 'planning_agent',
  identifier: 'planner',
  question,
  continueOn: 'yes' as const,
});

const subflowStep = (label: string, ...flowNames: string[]) => ({
  type: 'subflow' as const,
  label,
  flowNames,
});

const REVIEW_PLAN_MARKDOWN = `# Story 27

## Description

Review the intended behavior.

## Acceptance Criteria

- The review completes.

## Out Of Scope

- Planning file review.
`;

const initializeCodexReviewRepo = async (repoDir: string) => {
  await fs.mkdir(repoDir, { recursive: true });
  await execFile('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFile('git', ['config', 'user.email', 'codex@example.com'], {
    cwd: repoDir,
  });
  await execFile('git', ['config', 'user.name', 'Codex Test'], {
    cwd: repoDir,
  });
  await fs.mkdir(path.join(repoDir, 'planning'), { recursive: true });
  await fs.mkdir(path.join(repoDir, 'codeInfoStatus', 'flow-state'), {
    recursive: true,
  });
  await fs.writeFile(
    path.join(repoDir, '.gitignore'),
    'codeInfoTmp/\n',
    'utf8',
  );
  await fs.writeFile(
    path.join(repoDir, 'planning', '0000027-codex-review.md'),
    REVIEW_PLAN_MARKDOWN,
    'utf8',
  );
  await fs.writeFile(
    path.join(repoDir, 'codeInfoStatus', 'flow-state', 'current-plan.json'),
    JSON.stringify({
      plan_path: 'planning/0000027-codex-review.md',
      branched_from: 'main',
    }),
    'utf8',
  );
  await execFile('git', ['add', '.'], { cwd: repoDir });
  await execFile('git', ['commit', '-m', 'init'], { cwd: repoDir });
  await execFile('git', ['checkout', '-b', 'feature/0000027-codex-review'], {
    cwd: repoDir,
  });
};

const activeSubflowState = (params: {
  stepPath: number[];
  flowName: string;
  conversationId: string;
  runToken: string;
  instanceId?: string;
  waveInvocationId?: string;
  inputHash?: string;
  title?: string;
}) => ({
  stepPath: params.stepPath,
  flowName: params.flowName,
  conversationId: params.conversationId,
  runToken: params.runToken,
  ...(params.instanceId ? { instanceId: params.instanceId } : {}),
  ...(params.waveInvocationId
    ? { waveInvocationId: params.waveInvocationId }
    : {}),
  ...(params.inputHash ? { inputHash: params.inputHash } : {}),
  ...(params.title ? { title: params.title } : {}),
});

const findChildFlowConversation = (params: {
  parentConversationId: string;
  childFlowName: string;
}) =>
  Array.from(memoryConversations.values()).find(
    (conversation) =>
      conversation._id !== params.parentConversationId &&
      conversation.flowName === params.childFlowName,
  );

const findChildFlowConversations = (params: {
  parentConversationId: string;
  childFlowNames: string[];
}) =>
  Array.from(memoryConversations.values()).filter(
    (conversation) =>
      conversation._id !== params.parentConversationId &&
      params.childFlowNames.includes(String(conversation.flowName ?? '')),
  );

let previousAgentsHome: string | undefined;
let previousFlowsDir: string | undefined;
let providerHomes: IsolatedProviderHomeEnv | undefined;

beforeEach(async () => {
  previousAgentsHome = getScopedEnvValue('CODEINFO_CODEX_AGENT_HOME');
  previousFlowsDir = getScopedEnvValue('FLOWS_DIR');
  providerHomes = await createIsolatedProviderHomeEnv(
    'flow-subflow-provider-homes-',
  );
  installDeterministicCodexAvailabilityBootstrap();
  enterTestEnvOverrides({
    ...providerHomes.envOverrides,
    CODEINFO_CODEX_AGENT_HOME: path.join(repoRoot, 'codex_agents'),
  });
  memoryConversations.clear();
  memoryTurns.clear();
});

afterEach(async () => {
  __resetFlowWaitResumeDepsForTests();
  resetDeterministicCodexAvailabilityBootstrap();
  __resetProviderBootstrapStatusForTests();
  enterTestEnvOverrides({
    CODEINFO_CODEX_AGENT_HOME: previousAgentsHome,
    FLOWS_DIR: previousFlowsDir,
  });
  await providerHomes?.cleanup();
  providerHomes = undefined;
  memoryConversations.clear();
  memoryTurns.clear();
});

test('child lifecycle observation stays coherent across terminal persistence and ownership release', async () => {
  const conversationId = 'child-lifecycle-terminal-transition';
  const now = new Date();
  memoryConversations.set(conversationId, {
    _id: conversationId,
    provider: 'codex',
    model: 'gpt-6-luna',
    title: 'Child lifecycle transition',
    flowName: 'child-lifecycle-transition',
    source: 'REST',
    flags: {
      flow: {
        executionId: 'child-lifecycle-transition-execution',
        stepPath: [],
        loopStack: [],
        runLifecycle: {
          status: 'running',
          updatedAt: now.toISOString(),
        },
        agentConversations: {},
        agentThreads: {},
      },
    },
    lastMessageAt: now,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  } as Conversation);
  assert.equal(tryAcquireConversationLock(conversationId), true);
  const ownership = getActiveRunOwnership(conversationId);
  assert.ok(ownership);

  try {
    assert.equal(
      await getFlowConversationLifecycleStatus({
        conversationId,
        runToken: ownership.runToken,
      }),
      'running',
    );

    const conversation = memoryConversations.get(conversationId);
    assert.ok(conversation);
    memoryConversations.set(conversationId, {
      ...conversation,
      flags: {
        ...conversation.flags,
        flow: {
          ...((conversation.flags as { flow: Record<string, unknown> }).flow ??
            {}),
          runLifecycle: {
            status: 'ok',
            updatedAt: new Date().toISOString(),
          },
        },
      },
      updatedAt: new Date(),
    } as Conversation);
    recordMemoryTurn({
      conversationId,
      role: 'assistant',
      content: 'child completed',
      model: 'gpt-6-luna',
      provider: 'codex',
      toolCalls: null,
      status: 'ok',
      source: 'REST',
      createdAt: new Date(),
    });
    const observedTerminal = await getFlowRunStatus(conversationId);
    assert.equal(observedTerminal?.status, 'ok');
    assert.equal(observedTerminal?.terminal, true);
    assert.equal(
      releaseConversationLock(conversationId, ownership.runToken),
      true,
    );

    assert.equal(
      await getFlowConversationLifecycleStatus({
        conversationId,
        runToken: ownership.runToken,
      }),
      'ok',
    );
  } finally {
    releaseConversationLock(conversationId, ownership.runToken);
  }
});

test('orphaned flow lifecycle observation remains recoverable', async () => {
  const conversationId = `orphaned-lifecycle-observation-${randomUUID()}`;
  const now = new Date();
  memoryConversations.set(conversationId, {
    _id: conversationId,
    provider: 'codex',
    model: 'gpt-6-luna',
    title: 'Orphaned lifecycle observation',
    flowName: 'orphaned-lifecycle-observation',
    source: 'REST',
    flags: {
      flow: {
        executionId: 'orphaned-lifecycle-observation-execution',
        stepPath: [],
        loopStack: [],
        runLifecycle: {
          status: 'running',
          updatedAt: now.toISOString(),
        },
        agentConversations: {},
        agentThreads: {},
      },
    },
    lastMessageAt: now,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  } as Conversation);

  const observed = await getFlowRunStatus(conversationId);
  assert.equal(observed?.status, 'orphaned');
  assert.equal(observed?.terminal, false);
});

for (const mode of ['subflow', 'subflowWave'] as const) {
  test(`stopping the parent cancels its persisted ${mode} child wait before wake`, async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), `flow-${mode}-stop-child-wait-`),
    );
    const scheduledWakes: Array<{ cancelled: boolean }> = [];
    let parentConversationId: string | undefined;
    let childConversationId: string | undefined;
    enterTestEnvOverrides({ FLOWS_DIR: tmpDir });
    __setFlowWaitResumeDepsForTests({
      scheduleWake: () => {
        const wake = { cancelled: false };
        scheduledWakes.push(wake);
        return {
          cancel: () => {
            wake.cancelled = true;
          },
        };
      },
    });

    try {
      await writeFlowFile({
        tmpDir,
        flowName: `${mode}-stop-wait-child`,
        steps: [{ type: 'wait', seconds: 900 }, llmStep('must not run')],
      });
      await writeFlowFile({
        tmpDir,
        flowName: `${mode}-stop-wait-parent`,
        steps: [
          mode === 'subflow'
            ? subflowStep('Run waiting child', `${mode}-stop-wait-child`)
            : {
                type: 'subflowWave',
                groups: [
                  {
                    kind: 'singleton',
                    id: 'waiting-child',
                    flowName: `${mode}-stop-wait-child`,
                  },
                ],
              },
          llmStep('must not run'),
        ],
      });
      const parent = await startFlowRun({
        flowName: `${mode}-stop-wait-parent`,
        source: 'REST',
      });
      parentConversationId = parent.conversationId;
      const [child] = await waitForActiveSubflowCount(parent.conversationId, 1);
      childConversationId = String(child?.conversationId);
      await waitFor(() => scheduledWakes.length === 1);
      await waitFor(() => !getActiveRunOwnership(childConversationId!));

      // The scheduler is held: stopping must finish without firing the wake.
      const stopped = waitForAssistantStatus(parent.conversationId, 'stopped');
      assert.equal(await stopFlowRun(parent.conversationId), true);
      await stopped;
      const childState = memoryConversations.get(childConversationId)?.flags
        ?.flow as {
        wait?: unknown;
        runLifecycle?: { status?: string };
      };
      assert.equal(childState.wait, undefined);
      assert.equal(childState.runLifecycle?.status, 'stopped');
      assert.equal(scheduledWakes[0]?.cancelled, true);
      assert.equal((memoryTurns.get(childConversationId) ?? []).length, 0);
      assert.equal(
        (memoryTurns.get(parent.conversationId) ?? []).some((turn) =>
          turn.content.includes('must not run'),
        ),
        false,
      );
    } finally {
      if (parentConversationId) await stopFlowRun(parentConversationId);
      if (childConversationId) await stopFlowRun(childConversationId);
      await waitFor(
        () =>
          (!parentConversationId ||
            !getActiveRunOwnership(parentConversationId)) &&
          (!childConversationId || !getActiveRunOwnership(childConversationId)),
      );
      await removeWritableTree(tmpDir);
    }
  });

  test(`${mode} child waits remain paused until their scheduled wake`, async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), `flow-${mode}-child-wait-`),
    );
    const now = 1_800_000_000_000;
    const scheduledWakes: Array<{ resumeAt: number; onWake: () => void }> = [];
    enterTestEnvOverrides({ FLOWS_DIR: tmpDir });
    __setFlowWaitResumeDepsForTests({
      now: () => now,
      nowIso: () => new Date(now).toISOString(),
      scheduleWake: ({ resumeAt, onWake }) => {
        scheduledWakes.push({ resumeAt, onWake });
        return { cancel: () => undefined };
      },
    });

    try {
      await writeFlowFile({
        tmpDir,
        flowName: `${mode}-wait-child`,
        steps: [{ type: 'wait', label: 'Hold child work', seconds: 60 }],
      });
      await writeFlowFile({
        tmpDir,
        flowName: `${mode}-wait-parent`,
        steps:
          mode === 'subflow'
            ? [subflowStep('Run waiting child', `${mode}-wait-child`)]
            : [
                {
                  type: 'subflowWave',
                  groups: [
                    {
                      kind: 'singleton',
                      id: 'waiting-child',
                      flowName: `${mode}-wait-child`,
                    },
                  ],
                },
              ],
      });

      const parent = await startFlowRun({
        flowName: `${mode}-wait-parent`,
        source: 'REST',
      });
      const [activeChild] = await waitForActiveSubflowCount(
        parent.conversationId,
        1,
      );
      assert.ok(activeChild?.conversationId);
      assert.ok(activeChild?.runToken);
      const childConversationId = String(activeChild.conversationId);
      const childRunToken = String(activeChild.runToken);
      await waitFor(() => scheduledWakes.length === 1);
      await waitFor(() => !getActiveRunOwnership(childConversationId));

      const childState = (
        memoryConversations.get(childConversationId)?.flags as {
          flow?: { wait?: { resumeAt?: number } };
        }
      ).flow;
      assert.equal(childState?.wait?.resumeAt, now + 60_000);
      assert.equal(scheduledWakes[0]?.resumeAt, now + 60_000);
      assert.equal(
        await getFlowConversationLifecycleStatus({
          conversationId: childConversationId,
          runToken: childRunToken,
        }),
        'running',
      );

      scheduledWakes[0]?.onWake();
      await waitFor(() => {
        const flow = (
          memoryConversations.get(childConversationId)?.flags as {
            flow?: { runLifecycle?: { status?: string } };
          }
        ).flow;
        return flow?.runLifecycle?.status === 'ok';
      });
      await waitForAssistantStatus(parent.conversationId, 'ok');
      const children = findChildFlowConversations({
        parentConversationId: parent.conversationId,
        childFlowNames: [`${mode}-wait-child`],
      });
      assert.equal(children.length, 1);
      assert.equal(children[0]?._id, childConversationId);
    } finally {
      await removeWritableTree(tmpDir);
    }
  });
}

test('startup reattaches an interrupted parent while its persisted child wait resumes', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-parent-restart-child-wait-'),
  );
  const wakes: Array<() => void> = [];
  const parentConversationId = 'parent-restart-child-wait';
  const childConversationId = 'child-restart-child-wait';
  const parentExecutionId = 'parent-restart-child-wait-execution';
  const now = new Date();
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });
  __setFlowWaitResumeDepsForTests({
    scheduleWake: ({ onWake }) => {
      wakes.push(onWake);
      return { cancel: () => undefined };
    },
  });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'restart-child-wait',
      steps: [{ type: 'wait', seconds: 60 }],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'restart-parent-wait',
      steps: [subflowStep('Run waiting child', 'restart-child-wait')],
    });
    memoryConversations.set(childConversationId, {
      _id: childConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Restarted waiting child',
      flowName: 'restart-child-wait',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'child-restart-child-wait-execution',
          stepPath: [0],
          loopStack: [],
          wait: {
            executionId: 'child-restart-child-wait-execution',
            stepPath: [0],
            loopStack: [],
            resumeAt: Date.now() + 60_000,
          },
          runLifecycle: { status: 'running', updatedAt: now.toISOString() },
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);
    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Restarted parent',
      flowName: 'restart-parent-wait',
      source: 'REST',
      flags: {
        flow: {
          executionId: parentExecutionId,
          stepPath: [0],
          loopStack: [],
          activeSubflows: [
            activeSubflowState({
              stepPath: [0],
              flowName: 'restart-child-wait',
              conversationId: childConversationId,
              runToken: 'released-child-run-token',
              title: 'Restarted waiting child',
            }),
          ],
          restartReconciliation: {
            status: 'interrupted',
            reconciledAt: now.toISOString(),
            resumeStepPath: [0],
            interruptedSubflowCount: 1,
            interruptedWaveRunningCount: 0,
          },
          runLifecycle: { status: 'orphaned', updatedAt: now.toISOString() },
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    assert.equal(
      await resumeInterruptedParentsWithPersistedChildWaitsForStartup(),
      1,
    );
    assert.equal(await __resumePendingFlowWaitsForTests(), 1);
    assert.equal(wakes.length, 1);

    wakes[0]?.();
    await waitFor(() => {
      const flow = memoryConversations.get(parentConversationId)?.flags
        ?.flow as { runLifecycle?: { status?: string } } | undefined;
      return flow?.runLifecycle?.status === 'ok';
    });
    assert.equal(
      (
        memoryConversations.get(parentConversationId)?.flags as {
          flow?: { executionId?: string; restartReconciliation?: unknown };
        }
      ).flow?.executionId,
      parentExecutionId,
    );
    assert.equal(
      (
        memoryConversations.get(parentConversationId)?.flags as {
          flow?: { restartReconciliation?: unknown };
        }
      ).flow?.restartReconciliation,
      undefined,
    );
    assert.equal(
      Array.from(memoryConversations.values()).filter(
        (conversation) => conversation.flowName === 'restart-child-wait',
      ).length,
      1,
    );
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('review initialization failures fail the flow instead of silently skipping the review cycle', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-review-initialization-failure-'),
  );
  const repoDir = path.join(tmpDir, 'repo');
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await initializeCodexReviewRepo(repoDir);
    await fs.writeFile(
      path.join(repoDir, 'codeInfoStatus', 'flow-state', 'current-plan.json'),
      '{ malformed current plan',
      'utf8',
    );
    await writeFlowFile({
      tmpDir,
      flowName: 'review-initialization-failure',
      steps: [
        {
          type: 'initializeReviewCycle',
          label: 'Initialize Final Review',
          outputKey: 'review-cycle',
          mode: 'final',
        },
        llmStep('must not run after review initialization failure'),
      ],
    });

    const executions: string[] = [];
    const result = await startFlowRun({
      flowName: 'review-initialization-failure',
      source: 'REST',
      working_folder: repoDir,
      chatFactory: () =>
        new SubflowChat(25, ({ message }) => executions.push(message)),
      listIngestedRepositories: async () => ({
        repos: [buildRepoEntry(repoDir)],
        lockedModelId: null,
      }),
    });

    const failedTurn = await waitForAssistantStatus(
      result.conversationId,
      'failed',
    );
    assert.match(failedTurn?.content ?? '', /Review initialization failed:/u);
    assert.equal(
      executions.includes('must not run after review initialization failure'),
      false,
    );
    const failure = JSON.parse(
      await fs.readFile(
        path.join(
          repoDir,
          'codeInfoStatus',
          'flow-state',
          'review-initialization-failure.json',
        ),
        'utf8',
      ),
    ) as Record<string, unknown>;
    assert.equal(failure.status, 'failed');
    assert.equal('parent_execution_id' in failure, false);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('a final review runs despite incomplete Markdown task markers', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-review-skipped-incomplete-story-'),
  );
  const repoDir = path.join(tmpDir, 'repo');
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await initializeCodexReviewRepo(repoDir);
    await fs.writeFile(
      path.join(repoDir, 'planning', '0000027-codex-review.md'),
      `${REVIEW_PLAN_MARKDOWN}\n### Task 1. Incomplete\n\n- Task Status: \`__in_progress__\`\n\n#### Subtasks\n\n1. [ ] Implement this first.\n`,
      'utf8',
    );
    const activePath = path.join(
      repoDir,
      'codeInfoStatus',
      'flow-state',
      'active-review-cycle.json',
    );
    const priorCycle = {
      schema_version: 'codeinfo-active-review-cycle/v2',
      review_cycle_id: '0000027-rc-20260719T212516Z-7280f8e7',
      review_mode: 'final',
      story_id: '0000027',
      plan_path: 'planning/0000027-codex-review.md',
      status: 'incomplete',
      created_at: '2026-07-19T21:25:16.322Z',
      completed_at: '2026-07-19T21:26:16.322Z',
      incomplete_reason: 'Prior review was interrupted.',
    };
    await fs.writeFile(activePath, JSON.stringify(priorCycle), 'utf8');
    await writeFlowFile({
      tmpDir,
      flowName: 'two_phase_review_cycle',
      steps: [
        {
          type: 'initializeReviewCycle',
          outputKey: 'review-cycle',
          mode: 'final',
        },
        llmStep('reviewer runs despite incomplete Markdown task markers'),
      ],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'review-parent-incomplete-markdown',
      steps: [
        { type: 'subflow', flowNames: ['two_phase_review_cycle'] },
        llmStep('parent continued after review'),
      ],
    });

    const executions: string[] = [];
    const result = await startFlowRun({
      flowName: 'review-parent-incomplete-markdown',
      source: 'REST',
      working_folder: repoDir,
      chatFactory: () =>
        new SubflowChat(25, ({ message }) => executions.push(message)),
      listIngestedRepositories: async () => ({
        repos: [buildRepoEntry(repoDir)],
        lockedModelId: null,
      }),
    });

    await waitFor(() => executions.includes('parent continued after review'));
    await waitForAssistantStatus(result.conversationId, 'ok');
    assert.equal(
      executions.includes(
        'reviewer runs despite incomplete Markdown task markers',
      ),
      true,
    );
    assert.equal(executions.includes('parent continued after review'), true);
    assert.notEqual(
      JSON.parse(await fs.readFile(activePath, 'utf8')).review_cycle_id,
      priorCycle.review_cycle_id,
    );
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('a failed two-phase review marks its cycle incomplete while the parent continues', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-review-incomplete-cycle-'),
  );
  const repoDir = path.join(tmpDir, 'repo');
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await initializeCodexReviewRepo(repoDir);
    await fs.writeFile(
      path.join(repoDir, 'planning', '0000027-codex-review.md'),
      `${REVIEW_PLAN_MARKDOWN}\n### Task 1. Complete\n\n- Task Status: \`__done__\`\n\n#### Subtasks\n\n1. [x] Implemented.\n\n#### Testing\n\n1. [x] Proven.\n`,
      'utf8',
    );
    await writeFlowFile({
      tmpDir,
      flowName: 'two_phase_review_cycle',
      steps: [
        {
          type: 'initializeReviewCycle',
          outputKey: 'review-cycle',
          mode: 'final',
        },
        llmStep('child fail'),
      ],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'review-parent-incomplete',
      steps: [
        { type: 'subflow', flowNames: ['two_phase_review_cycle'] },
        llmStep('parent continued after failed review'),
      ],
    });

    const executions: string[] = [];
    const result = await startFlowRun({
      flowName: 'review-parent-incomplete',
      source: 'REST',
      working_folder: repoDir,
      chatFactory: () =>
        new SubflowChat(25, ({ message }) => executions.push(message)),
      listIngestedRepositories: async () => ({
        repos: [buildRepoEntry(repoDir)],
        lockedModelId: null,
      }),
    });
    await waitFor(() =>
      executions.includes('parent continued after failed review'),
    );
    await waitForAssistantStatus(result.conversationId, 'ok');
    assert.equal(
      executions.includes('parent continued after failed review'),
      true,
    );
    const active = JSON.parse(
      await fs.readFile(
        path.join(
          repoDir,
          'codeInfoStatus',
          'flow-state',
          'active-review-cycle.json',
        ),
        'utf8',
      ),
    ) as Record<string, unknown>;
    assert.equal(active.status, 'incomplete');
    assert.match(String(active.incomplete_reason), /status failed/u);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('successful flow cleanup preserves the settlement auditor explicit incomplete decision', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-review-explicit-incomplete-cycle-'),
  );
  const repoDir = path.join(tmpDir, 'repo');
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await initializeCodexReviewRepo(repoDir);
    await fs.writeFile(
      path.join(repoDir, 'planning', '0000027-codex-review.md'),
      `${REVIEW_PLAN_MARKDOWN}\n### Task 1. Complete\n\n- Task Status: \`__done__\`\n\n#### Subtasks\n\n1. [x] Implemented.\n\n#### Testing\n\n1. [x] Proven.\n`,
      'utf8',
    );
    await writeFlowFile({
      tmpDir,
      flowName: 'two_phase_review_cycle',
      steps: [
        {
          type: 'initializeReviewCycle',
          outputKey: 'review-cycle',
          mode: 'final',
        },
        llmStep('record explicit incomplete settlement'),
      ],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'review-parent-explicit-incomplete',
      steps: [
        { type: 'subflow', flowNames: ['two_phase_review_cycle'] },
        llmStep('parent continued after explicit incomplete settlement'),
      ],
    });
    const activePath = path.join(
      repoDir,
      'codeInfoStatus',
      'flow-state',
      'active-review-cycle.json',
    );
    const result = await startFlowRun({
      flowName: 'review-parent-explicit-incomplete',
      source: 'REST',
      working_folder: repoDir,
      chatFactory: () =>
        new SubflowChat(25, async ({ message }) => {
          if (!message.includes('record explicit incomplete settlement'))
            return;
          const active = JSON.parse(
            await fs.readFile(activePath, 'utf8'),
          ) as Record<string, unknown>;
          await fs.writeFile(
            activePath,
            JSON.stringify({
              ...active,
              status: 'incomplete',
              completed_at: '2026-07-21T12:05:00.000Z',
              incomplete_reason:
                'One flexible settlement artifact remained ambiguous.',
            }),
          );
        }),
      listIngestedRepositories: async () => ({
        repos: [buildRepoEntry(repoDir)],
        lockedModelId: null,
      }),
    });

    await waitForAssistantStatus(result.conversationId, 'ok');
    const active = JSON.parse(await fs.readFile(activePath, 'utf8')) as Record<
      string,
      unknown
    >;
    assert.equal(active.status, 'incomplete');
    assert.equal(
      active.incomplete_reason,
      'One flexible settlement artifact remained ambiguous.',
    );
    assert.equal(active.completed_at, '2026-07-21T12:05:00.000Z');
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('an orphaned execution-owned review cycle cannot block a later best-effort review flow', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-review-orphaned-cycle-'),
  );
  const repoDir = path.join(tmpDir, 'repo');
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await initializeCodexReviewRepo(repoDir);
    await fs.writeFile(
      path.join(repoDir, 'planning', '0000027-codex-review.md'),
      `${REVIEW_PLAN_MARKDOWN}\n### Task 1. Complete\n\n- Task Status: \`__done__\`\n\n#### Subtasks\n\n1. [x] Implemented.\n\n#### Testing\n\n1. [x] Proven.\n`,
      'utf8',
    );
    const stateRoot = path.join(repoDir, 'codeInfoStatus', 'flow-state');
    await fs.writeFile(
      path.join(stateRoot, 'active-review-cycle.json'),
      JSON.stringify({
        schema_version: 'codeinfo-active-review-cycle/v1',
        review_cycle_id: '0000027-rc-20260719T212516Z-7280f8e7',
        review_mode: 'final',
        story_id: '0000027',
        plan_path: 'planning/0000027-codex-review.md',
        parent_execution_id: 'orphaned-run-g',
        created_at: '2026-07-19T21:25:16.322Z',
      }),
      'utf8',
    );
    await writeFlowFile({
      tmpDir,
      flowName: 'two_phase_review_cycle',
      steps: [
        {
          type: 'initializeReviewCycle',
          label: 'Initialize Final Review',
          outputKey: 'review-cycle',
          mode: 'final',
        },
        llmStep('reviewer launched after orphaned cycle'),
      ],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'review-parent',
      steps: [
        { type: 'subflow', flowNames: ['two_phase_review_cycle'] },
        llmStep('parent continued after review'),
      ],
    });

    const executions: string[] = [];
    const result = await startFlowRun({
      flowName: 'review-parent',
      source: 'REST',
      working_folder: repoDir,
      chatFactory: () =>
        new SubflowChat(25, ({ message }) => executions.push(message)),
      listIngestedRepositories: async () => ({
        repos: [buildRepoEntry(repoDir)],
        lockedModelId: null,
      }),
    });
    await waitFor(() => executions.includes('parent continued after review'));
    await waitForAssistantStatus(result.conversationId, 'ok');
    assert.equal(
      executions.includes('reviewer launched after orphaned cycle'),
      true,
    );
    assert.equal(executions.includes('parent continued after review'), true);
    const active = JSON.parse(
      await fs.readFile(
        path.join(stateRoot, 'active-review-cycle.json'),
        'utf8',
      ),
    ) as Record<string, unknown>;
    assert.equal(active.schema_version, 'codeinfo-active-review-cycle/v2');
    assert.equal(active.status, 'incomplete');
    assert.match(
      String(active.incomplete_reason),
      /without an explicit settlement outcome/u,
    );
    assert.equal('parent_execution_id' in active, false);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('subflow step launches a child flow, waits for completion, and uses the generated child title', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'flow-subflow-ok-'));
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-ok',
      steps: [llmStep('child ok')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-ok',
      steps: [subflowStep('Run Child', 'child-ok')],
    });

    const result = await startFlowRun({
      flowName: 'parent-ok',
      customTitle: 'Parent Review',
      source: 'REST',
      chatFactory: () => new SubflowChat(150),
    });

    await waitForAssistantStatus(result.conversationId, 'ok');

    const childConversation = findChildFlowConversation({
      parentConversationId: result.conversationId,
      childFlowName: 'child-ok',
    });
    assert.ok(childConversation);
    assert.notEqual(childConversation?._id, result.conversationId);
    assert.equal(childConversation?.title, 'Parent Review-Run Child');

    const parentTurns = memoryTurns.get(result.conversationId) ?? [];
    assert.ok(
      parentTurns.some(
        (turn) =>
          turn.role === 'user' && turn.content === 'Run subflow child-ok',
      ),
    );
    assert.ok(
      parentTurns.some(
        (turn) =>
          turn.role === 'assistant' &&
          turn.status === 'ok' &&
          turn.content === 'Completed subflow Parent Review-Run Child',
      ),
    );

    const parentConversation = memoryConversations.get(result.conversationId);
    assert.equal(
      (
        parentConversation?.flags as
          | { flow?: { activeSubflows?: unknown } }
          | undefined
      )?.flow?.activeSubflows,
      undefined,
    );
  } finally {
    resetDeterministicCodexAvailabilityBootstrap();
    installDeterministicCodexAvailabilityBootstrap();
    await removeWritableTree(tmpDir);
  }
});

test('subflow step launches multiple child flows in parallel and waits for all of them before continuing', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-parallel-ok-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-fast',
      steps: [llmStep('child ok')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'child-slow',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-parallel',
      steps: [subflowStep('Run Child Batch', 'child-fast', 'child-slow')],
    });

    let releaseSlowChild!: () => void;
    const slowChildGate = new Promise<void>((resolve) => {
      releaseSlowChild = resolve;
    });
    const result = await startFlowRun({
      flowName: 'parent-parallel',
      customTitle: 'Parent Review',
      source: 'REST',
      chatFactory: () => new SubflowChat(140, undefined, slowChildGate),
    });

    const activeSubflows = await waitForActiveSubflowCount(
      result.conversationId,
      2,
    );
    assert.equal(activeSubflows.length, 2);

    const childConversations = findChildFlowConversations({
      parentConversationId: result.conversationId,
      childFlowNames: ['child-fast', 'child-slow'],
    });
    assert.equal(childConversations.length, 2);
    assert.equal(
      childConversations.some(
        (conversation) =>
          conversation.title === 'Parent Review-Run Child Batch-child-fast',
      ),
      true,
    );
    assert.equal(
      childConversations.some(
        (conversation) =>
          conversation.title === 'Parent Review-Run Child Batch-child-slow',
      ),
      true,
    );

    const fastChild = childConversations.find(
      (conversation) => conversation.flowName === 'child-fast',
    );
    const slowChild = childConversations.find(
      (conversation) => conversation.flowName === 'child-slow',
    );
    assert.ok(fastChild?._id);
    assert.ok(slowChild?._id);

    await waitForConversationAssistantStatus(String(fastChild?._id), 'ok');
    const parentTurnsBeforeSlowChildCompletes =
      memoryTurns.get(result.conversationId) ?? [];
    assert.equal(
      parentTurnsBeforeSlowChildCompletes.some(
        (turn) => turn.role === 'assistant',
      ),
      false,
    );
    releaseSlowChild();

    const finalAssistant = await waitForAssistantStatus(
      result.conversationId,
      'ok',
    );
    assert.equal(
      finalAssistant?.content,
      'Completed subflows Parent Review-Run Child Batch-child-fast, Parent Review-Run Child Batch-child-slow',
    );

    const parentTurns = memoryTurns.get(result.conversationId) ?? [];
    assert.ok(
      parentTurns.some(
        (turn) =>
          turn.role === 'user' &&
          turn.content === 'Run subflows child-fast, child-slow',
      ),
    );
    const parentConversation = memoryConversations.get(result.conversationId);
    assert.equal(
      (
        parentConversation?.flags as
          | { flow?: { activeSubflows?: unknown } }
          | undefined
      )?.flow?.activeSubflows,
      undefined,
    );
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('subflow wave launches every matrix cell and singleton concurrently with immutable identities', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-parallel-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    for (const flowName of ['main-review', 'codex-review', 'cross-review']) {
      await writeFlowFile({
        tmpDir,
        flowName,
        steps: [llmStep(`slow child ${flowName}`)],
      });
    }
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-wave',
      steps: [
        {
          type: 'subflowWave',
          label: 'Run Review Wave',
          groups: [
            {
              kind: 'matrix',
              id: 'reviews',
              itemsFrom: 'targets',
              itemName: 'target',
              flowNames: ['main-review', 'codex-review'],
              bindings: { input: { review_target: 'target' } },
            },
            {
              kind: 'singleton',
              id: 'cross',
              flowName: 'cross-review',
              bindings: { input: { review_targets: 'targets' } },
            },
          ],
        },
      ],
    });

    const input = {
      targets: [
        { target_id: 'client', repo_root: '/repos/client' },
        { target_id: 'server', repo_root: '/repos/server' },
      ],
    };
    const result = await startFlowRun({
      flowName: 'parent-wave',
      customTitle: 'Story Review',
      source: 'REST',
      input,
      chatFactory: () => new SubflowChat(250),
    });
    input.targets[0]!.repo_root = '/mutated';

    const activeSubflows = await waitForActiveSubflowCount(
      result.conversationId,
      5,
    );
    assert.deepEqual(activeSubflows.map((entry) => entry.instanceId).sort(), [
      'cross:cross-review',
      'reviews:client:codex-review',
      'reviews:client:main-review',
      'reviews:server:codex-review',
      'reviews:server:main-review',
    ]);
    assert.equal(
      new Set(activeSubflows.map((entry) => entry.conversationId)).size,
      5,
    );
    assert.deepEqual(
      activeSubflows.find(
        (entry) => entry.instanceId === 'reviews:client:main-review',
      )?.input,
      {
        review_target: {
          repo_root: '/repos/client',
          target_id: 'client',
        },
      },
    );
    assert.deepEqual(
      (
        memoryConversations.get(result.conversationId)?.flags as {
          flow?: { input?: unknown };
        }
      ).flow?.input,
      {
        targets: [
          { repo_root: '/repos/client', target_id: 'client' },
          { repo_root: '/repos/server', target_id: 'server' },
        ],
      },
    );
    const liveProgress = (
      memoryConversations.get(result.conversationId)?.flags as {
        flow?: {
          subflowWaveProgress?: {
            expected?: number;
            running?: number;
            completed?: number;
          };
        };
      }
    ).flow?.subflowWaveProgress;
    assert.equal(liveProgress?.expected, 5);
    assert.equal(
      (liveProgress?.running ?? 0) + (liveProgress?.completed ?? 0),
      5,
    );

    const clientChild = memoryConversations.get(
      String(
        activeSubflows.find(
          (entry) => entry.instanceId === 'reviews:client:main-review',
        )?.conversationId,
      ),
    );
    assert.match(clientChild?.title ?? '', /main-review \[client\]/u);
    assert.deepEqual(
      (
        clientChild?.flags as {
          flow?: { input?: unknown };
        }
      ).flow?.input,
      {
        review_target: {
          repo_root: '/repos/client',
          target_id: 'client',
        },
      },
    );
    const childWaveIdentity = (
      clientChild?.flags as { flowChild?: Record<string, unknown> }
    ).flowChild;
    assert.equal(
      childWaveIdentity?.executionId,
      (
        memoryConversations.get(result.conversationId)?.flags as {
          flow?: { executionId?: string };
        }
      ).flow?.executionId,
    );
    assert.equal(childWaveIdentity?.instanceId, 'reviews:client:main-review');
    assert.equal(childWaveIdentity?.targetId, 'client');
    assert.equal(childWaveIdentity?.displayName, 'main-review [client]');
    assert.equal(typeof childWaveIdentity?.waveInvocationId, 'string');

    const finalAssistant = await waitForAssistantStatus(
      result.conversationId,
      'ok',
    );
    assert.match(
      finalAssistant?.content ?? '',
      /Completed subflow wave: expected 5, running 0, completed 5, failed 0, stopped 0, not applicable 0/u,
    );
    const finalProgress = (
      memoryConversations.get(result.conversationId)?.flags as {
        flow?: { subflowWaveProgress?: { completed?: number } };
      }
    ).flow?.subflowWaveProgress;
    assert.equal(finalProgress?.completed, 5);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('prepared Copilot repository-model cells join the existing wave and persist deterministic values', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-copilot-review-wave-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });
  const previousModels = process.env.CODEINFO_COPILOT_REVIEW_MODELS;
  const previousCli = process.env.CODEINFO_COPILOT_CLI_PATH;
  setScopedTestEnvValue('CODEINFO_COPILOT_REVIEW_MODELS', 'missing-model|low');
  setScopedTestEnvValue(
    'CODEINFO_COPILOT_CLI_PATH',
    path.join(tmpDir, 'missing-copilot'),
  );
  let releaseChildren: (() => void) | undefined;
  const childGate = new Promise<void>((resolve) => {
    releaseChildren = resolve;
  });

  try {
    for (const flowName of ['existing-review', 'copilot_review']) {
      await writeFlowFile({
        tmpDir,
        flowName,
        steps: [llmStep(`slow child ${flowName}`)],
      });
    }
    await writeFlowFile({
      tmpDir,
      flowName: 'prepared-copilot-wave',
      steps: [
        {
          type: 'prepareCopilotReviewGroups',
          groupsFrom: 'review_groups',
          targetsFrom: 'review_batch_targets.targets',
          reviewWaveFrom: 'review_batch_targets',
          outputKey: 'effective_review_groups',
        },
        {
          type: 'subflowWave',
          groupsFrom: 'effective_review_groups',
        },
      ],
    });
    const repositoryA = await fs.mkdtemp(path.join(tmpDir, 'repo-a-'));
    const repositoryB = await fs.mkdtemp(path.join(tmpDir, 'repo-b-'));
    await Promise.all(
      [repositoryA, repositoryB].map((cwd) =>
        execFile('git', ['init', '-b', 'main'], { cwd }),
      ),
    );
    const targets = [
      { target_id: 'repo-a', repo_root: repositoryA },
      { target_id: 'repo-b', repo_root: repositoryB },
    ];
    const input = {
      review_batch_targets: { targets },
      review_groups: [
        {
          kind: 'matrix',
          id: 'existing',
          itemsFrom: 'review_batch_targets.targets',
          itemName: 'target',
          flowNames: ['existing-review'],
          bindings: { input: { target: 'target' } },
        },
      ],
    };
    const parent = await startFlowRun({
      flowName: 'prepared-copilot-wave',
      source: 'REST',
      input,
      listIngestedRepositories: async () => ({
        repos: [buildRepoEntry(repositoryA), buildRepoEntry(repositoryB)],
        lockedModel: null,
        lockedModelId: null,
      }),
      chatFactory: () => new SubflowChat(25, undefined, childGate),
    });
    let active: Record<string, unknown>[];
    try {
      active = await waitForActiveSubflowCount(parent.conversationId, 4);
    } catch {
      assert.fail(
        JSON.stringify({
          flags: memoryConversations.get(parent.conversationId)?.flags,
          turns: memoryTurns.get(parent.conversationId),
        }),
      );
    }
    assert.deepEqual(
      active.map((entry) => entry.instanceId).sort(),
      [
        'existing:repo-a:existing-review',
        'existing:repo-b:existing-review',
        active
          .map((entry) => String(entry.instanceId))
          .find((id) => id.includes(':repo-a:copilot_review')),
        active
          .map((entry) => String(entry.instanceId))
          .find((id) => id.includes(':repo-b:copilot_review')),
      ].sort(),
    );
    const persisted = (
      memoryConversations.get(parent.conversationId)?.flags as {
        flow?: {
          values?: {
            effective_review_groups?: Array<Record<string, unknown>>;
          };
          subflowWaveProgress?: { running?: number; completed?: number };
        };
      }
    ).flow;
    assert.equal(persisted?.values?.effective_review_groups?.length, 2);
    const copilotGroup =
      persisted?.values?.effective_review_groups?.find(
        (group) => group.id !== 'existing',
      ) ?? {};
    assert.match(String(copilotGroup.id), /^copilot-/u);
    assert.equal(
      (
        copilotGroup.bindings as {
          inputValues?: {
            copilot_review_spec?: { available?: boolean };
          };
        }
      ).inputValues?.copilot_review_spec?.available,
      false,
    );
    assert.equal(
      (persisted?.subflowWaveProgress?.running ?? 0) +
        (persisted?.subflowWaveProgress?.completed ?? 0),
      4,
    );
    releaseChildren?.();
    await waitForAssistantStatus(parent.conversationId, 'ok');
    assert.equal(
      findChildFlowConversations({
        parentConversationId: parent.conversationId,
        childFlowNames: ['existing-review', 'copilot_review'],
      }).length,
      4,
    );
  } finally {
    releaseChildren?.();
    if (previousModels === undefined) {
      clearScopedTestEnvValue('CODEINFO_COPILOT_REVIEW_MODELS');
    } else {
      setScopedTestEnvValue('CODEINFO_COPILOT_REVIEW_MODELS', previousModels);
    }
    if (previousCli === undefined) {
      clearScopedTestEnvValue('CODEINFO_COPILOT_CLI_PATH');
    } else {
      setScopedTestEnvValue('CODEINFO_COPILOT_CLI_PATH', previousCli);
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('cancelling Copilot group preparation interrupts readiness before any child admission', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-copilot-review-prepare-cancel-'),
  );
  const previousModels = process.env.CODEINFO_COPILOT_REVIEW_MODELS;
  const previousCli = process.env.CODEINFO_COPILOT_CLI_PATH;
  const previousMarker = process.env.COPILOT_PREP_CANCEL_MARKER;
  const marker = path.join(tmpDir, 'readiness-started');
  const cli = path.join(tmpDir, 'blocking-copilot.sh');
  enterTestEnvOverrides({
    FLOWS_DIR: tmpDir,
    CODEINFO_COPILOT_REVIEW_MODELS: 'gpt-5.4|low',
    CODEINFO_COPILOT_CLI_PATH: cli,
    COPILOT_PREP_CANCEL_MARKER: marker,
  });

  try {
    await fs.writeFile(
      cli,
      `#!/usr/bin/env bash
set -euo pipefail
printf 'started\n' > "$COPILOT_PREP_CANCEL_MARKER"
trap 'exit 143' TERM
while true; do sleep 0.05; done
`,
      { mode: 0o755 },
    );
    await writeFlowFile({
      tmpDir,
      flowName: 'cancel-copilot-preparation',
      steps: [
        {
          type: 'prepareCopilotReviewGroups',
          groupsFrom: 'review_groups',
          targetsFrom: 'review_batch_targets.targets',
          reviewWaveFrom: 'review_batch_targets',
          outputKey: 'effective_review_groups',
        },
      ],
    });
    let runToken: string | undefined;
    const result = await startFlowRun({
      flowName: 'cancel-copilot-preparation',
      source: 'REST',
      input: {
        review_groups: [
          {
            kind: 'singleton',
            id: 'existing',
            flowName: 'existing-review',
          },
        ],
        review_batch_targets: { targets: [] },
      },
      chatFactory: () => new SubflowChat(25),
      onOwnershipReady: (ownership) => {
        runToken = ownership.runToken;
      },
    });
    try {
      await waitFor(() => existsSync(marker));
    } catch {
      assert.fail(
        JSON.stringify({
          flags: memoryConversations.get(result.conversationId)?.flags,
          turns: memoryTurns.get(result.conversationId),
        }),
      );
    }
    assert.ok(runToken);
    registerPendingConversationCancel({
      conversationId: result.conversationId,
      runToken,
    });
    assert.equal(
      abortInflight({
        conversationId: result.conversationId,
        inflightId: result.inflightId,
      }).ok,
      true,
    );
    const stopped = await waitForAssistantStatus(
      result.conversationId,
      'stopped',
    );
    assert.match(stopped?.content ?? '', /^Stopped/u);
    const flow = (
      memoryConversations.get(result.conversationId)?.flags as {
        flow?: { values?: Record<string, unknown> };
      }
    ).flow;
    assert.equal(flow?.values?.effective_review_groups, undefined);
  } finally {
    if (previousModels === undefined)
      clearScopedTestEnvValue('CODEINFO_COPILOT_REVIEW_MODELS');
    else
      setScopedTestEnvValue('CODEINFO_COPILOT_REVIEW_MODELS', previousModels);
    if (previousCli === undefined)
      clearScopedTestEnvValue('CODEINFO_COPILOT_CLI_PATH');
    else setScopedTestEnvValue('CODEINFO_COPILOT_CLI_PATH', previousCli);
    if (previousMarker === undefined)
      clearScopedTestEnvValue('COPILOT_PREP_CANCEL_MARKER');
    else setScopedTestEnvValue('COPILOT_PREP_CANCEL_MARKER', previousMarker);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('an active subflow wave recovers an orphaned child in place', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-orphan-recovery-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  let releaseChildGate: (() => void) | undefined;
  const slowChildGate = new Promise<void>((resolve) => {
    releaseChildGate = resolve;
  });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'orphaned-wave-child',
      steps: [llmStep('slow child orphaned-wave-child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'orphaned-wave-parent',
      steps: [
        {
          type: 'subflowWave',
          groups: [
            {
              kind: 'singleton',
              id: 'orphaned',
              flowName: 'orphaned-wave-child',
            },
          ],
        },
      ],
    });

    const parent = await startFlowRun({
      flowName: 'orphaned-wave-parent',
      source: 'REST',
      chatFactory: () => new SubflowChat(25, undefined, slowChildGate),
    });
    const [activeChild] = await waitForActiveSubflowCount(
      parent.conversationId,
      1,
    );
    assert.ok(activeChild?.conversationId);
    const ownership = getActiveRunOwnership(String(activeChild.conversationId));
    assert.ok(ownership);
    assert.equal(
      releaseConversationLock(
        String(activeChild.conversationId),
        ownership.runToken,
      ),
      true,
    );
    assert.equal(
      await getFlowConversationLifecycleStatus({
        conversationId: String(activeChild.conversationId),
        runToken: ownership.runToken,
      }),
      'orphaned',
    );

    await waitFor(() =>
      Boolean(getActiveRunOwnership(String(activeChild.conversationId))),
    );
    releaseChildGate?.();
    await waitForAssistantStatus(parent.conversationId, 'ok');
    assert.equal(
      findChildFlowConversations({
        parentConversationId: parent.conversationId,
        childFlowNames: ['orphaned-wave-child'],
      }).length,
      1,
    );
  } finally {
    releaseChildGate?.();
    await removeWritableTree(tmpDir);
  }
});

test('stopping a subflow wave recovers and stops an orphaned child', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-orphan-stop-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  let releaseChildGate: (() => void) | undefined;
  const slowChildGate = new Promise<void>((resolve) => {
    releaseChildGate = resolve;
  });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'orphan-stop-wave-child',
      steps: [llmStep('slow child orphan-stop-wave-child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'orphan-stop-wave-parent',
      steps: [
        {
          type: 'subflowWave',
          groups: [
            {
              kind: 'singleton',
              id: 'orphan-stop',
              flowName: 'orphan-stop-wave-child',
            },
          ],
        },
      ],
    });

    let parentRunToken: string | undefined;
    const parent = await startFlowRun({
      flowName: 'orphan-stop-wave-parent',
      source: 'REST',
      chatFactory: () => new SubflowChat(25, undefined, slowChildGate),
      onOwnershipReady: ({ runToken }) => {
        parentRunToken = runToken;
      },
    });
    const [activeChild] = await waitForActiveSubflowCount(
      parent.conversationId,
      1,
    );
    assert.ok(activeChild?.conversationId);
    assert.ok(parentRunToken);
    const ownership = getActiveRunOwnership(String(activeChild.conversationId));
    assert.ok(ownership);
    assert.equal(
      releaseConversationLock(
        String(activeChild.conversationId),
        ownership.runToken,
      ),
      true,
    );
    assert.equal(
      await getFlowConversationLifecycleStatus({
        conversationId: String(activeChild.conversationId),
        runToken: ownership.runToken,
      }),
      'orphaned',
    );

    registerPendingConversationCancel({
      conversationId: parent.conversationId,
      runToken: parentRunToken,
    });
    assert.equal(
      abortInflight({
        conversationId: parent.conversationId,
        inflightId: parent.inflightId,
      }).ok,
      true,
    );

    await waitForConversationAssistantStatus(
      String(activeChild.conversationId),
      'stopped',
    );
    await waitForAssistantStatus(parent.conversationId, 'stopped');
  } finally {
    releaseChildGate?.();
    await removeWritableTree(tmpDir);
  }
});

test('stopping a subflow wave settles a missing child', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-missing-stop-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  let releaseChildGate: (() => void) | undefined;
  const slowChildGate = new Promise<void>((resolve) => {
    releaseChildGate = resolve;
  });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'missing-stop-wave-child',
      steps: [llmStep('slow child missing-stop-wave-child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'missing-stop-wave-parent',
      steps: [
        {
          type: 'subflowWave',
          groups: [
            {
              kind: 'singleton',
              id: 'missing-stop',
              flowName: 'missing-stop-wave-child',
            },
          ],
        },
      ],
    });

    let parentRunToken: string | undefined;
    const parent = await startFlowRun({
      flowName: 'missing-stop-wave-parent',
      source: 'REST',
      chatFactory: () => new SubflowChat(25, undefined, slowChildGate),
      onOwnershipReady: ({ runToken }) => {
        parentRunToken = runToken;
      },
    });
    const [activeChild] = await waitForActiveSubflowCount(
      parent.conversationId,
      1,
    );
    assert.ok(activeChild?.conversationId);
    assert.ok(parentRunToken);
    const childConversationId = String(activeChild.conversationId);
    const ownership = getActiveRunOwnership(childConversationId);
    assert.ok(ownership);
    assert.equal(
      releaseConversationLock(childConversationId, ownership.runToken),
      true,
    );
    const childConversation = memoryConversations.get(childConversationId);
    assert.ok(childConversation);
    memoryConversations.set(childConversationId, {
      ...childConversation,
      flags: {},
      updatedAt: new Date(),
    } as Conversation);
    assert.equal(
      await getFlowConversationLifecycleStatus({
        conversationId: childConversationId,
        runToken: ownership.runToken,
      }),
      'missing',
    );

    registerPendingConversationCancel({
      conversationId: parent.conversationId,
      runToken: parentRunToken,
    });
    assert.equal(
      abortInflight({
        conversationId: parent.conversationId,
        inflightId: parent.inflightId,
      }).ok,
      true,
    );

    await waitForAssistantStatus(parent.conversationId, 'stopped');
  } finally {
    releaseChildGate?.();
    await removeWritableTree(tmpDir);
  }
});

test('repeated subflow wave titles show their loop iteration', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-title-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'repeated-wave-child',
      steps: [llmStep('repeated wave child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'repeated-wave-parent',
      steps: [
        {
          type: 'startLoop',
          maxIterations: 2,
          steps: [
            {
              type: 'subflowWave',
              label: 'Run Repeated Review Wave',
              groups: [
                {
                  kind: 'singleton',
                  id: 'repeated-review',
                  flowName: 'repeated-wave-child',
                },
              ],
            },
          ],
        },
      ],
    });

    const result = await startFlowRun({
      flowName: 'repeated-wave-parent',
      customTitle: 'Repeated Review',
      source: 'REST',
      chatFactory: () => new SubflowChat(25),
    });
    await waitForAssistantStatus(result.conversationId, 'ok');
    await waitFor(
      () =>
        findChildFlowConversations({
          parentConversationId: result.conversationId,
          childFlowNames: ['repeated-wave-child'],
        }).length === 2,
    );

    const titles = findChildFlowConversations({
      parentConversationId: result.conversationId,
      childFlowNames: ['repeated-wave-child'],
    })
      .map((conversation) => conversation.title)
      .sort();
    assert.deepEqual(titles, [
      'Repeated Review-Run Repeated Review Wave (wave 1)',
      'Repeated Review-Run Repeated Review Wave (wave 2)',
    ]);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('stopping a subflow wave stops every repeated matrix and singleton child', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-stop-'),
  );
  let releaseSlowChildren = () => {};
  const slowChildrenGate = new Promise<void>((resolve) => {
    releaseSlowChildren = resolve;
  });
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    for (const flowName of ['wave-local', 'wave-cross']) {
      await writeFlowFile({
        tmpDir,
        flowName,
        steps: [llmStep(`slow child ${flowName}`)],
      });
    }
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-wave-stop',
      steps: [
        {
          type: 'subflowWave',
          groups: [
            {
              kind: 'matrix',
              id: 'locals',
              itemsFrom: 'targets',
              itemName: 'target',
              flowNames: ['wave-local'],
              bindings: { input: { target: 'target' } },
            },
            {
              kind: 'singleton',
              id: 'cross',
              flowName: 'wave-cross',
            },
          ],
        },
      ],
    });

    let parentRunToken: string | undefined;
    const result = await startFlowRun({
      flowName: 'parent-wave-stop',
      source: 'REST',
      input: { targets: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] },
      chatFactory: () => new SubflowChat(500, undefined, slowChildrenGate),
      onOwnershipReady: ({ runToken }) => {
        parentRunToken = runToken;
      },
    });
    const activeSubflows = await waitForActiveSubflowCount(
      result.conversationId,
      4,
    );
    assert.ok(parentRunToken);

    registerPendingConversationCancel({
      conversationId: result.conversationId,
      runToken: parentRunToken as string,
    });

    const cancelled = abortInflight({
      conversationId: result.conversationId,
      inflightId: result.inflightId,
    });
    assert.equal(cancelled.ok, true);

    await Promise.all(
      activeSubflows.map((entry) =>
        waitForConversationAssistantStatus(
          String(entry.conversationId),
          'stopped',
        ),
      ),
    );
    const parentAssistant = await waitForAssistantStatus(
      result.conversationId,
      'stopped',
    );
    assert.equal(parentAssistant?.status, 'stopped');
    assert.match(parentAssistant?.content ?? '', /^Stopped subflow wave:/u);
    const parentStoppedTurns = (
      memoryTurns.get(result.conversationId) ?? []
    ).filter((turn) => turn.role === 'assistant' && turn.status === 'stopped');
    assert.equal(parentStoppedTurns.length, 1);
    const parentFlow = (
      memoryConversations.get(result.conversationId)?.flags as {
        flow?: {
          activeSubflows?: unknown[];
          subflowWaveProgress?: {
            running?: number;
            jobs?: Array<{ status?: string }>;
          };
        };
      }
    )?.flow;
    assert.equal(parentFlow?.activeSubflows?.length ?? 0, 0);
    assert.equal(parentFlow?.subflowWaveProgress?.running, 0);
    assert.ok(
      parentFlow?.subflowWaveProgress?.jobs?.every(
        (job) => job.status === 'stopped',
      ),
    );
  } finally {
    releaseSlowChildren();
    await removeWritableTree(tmpDir);
  }
});

test('resuming a cancelled subflow wave restarts every stopped child in place', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-cancel-resume-'),
  );
  let releaseSlowChildren = () => {};
  const slowChildrenGate = new Promise<void>((resolve) => {
    releaseSlowChildren = resolve;
  });
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    for (const flowName of ['wave-resume-local', 'wave-resume-cross']) {
      await writeFlowFile({
        tmpDir,
        flowName,
        steps: [llmStep(`slow child ${flowName}`)],
      });
    }
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-wave-cancel-resume',
      steps: [
        {
          type: 'subflowWave',
          groups: [
            {
              kind: 'matrix',
              id: 'locals',
              itemsFrom: 'targets',
              itemName: 'target',
              flowNames: ['wave-resume-local'],
              bindings: { input: { target: 'target' } },
            },
            {
              kind: 'singleton',
              id: 'cross',
              flowName: 'wave-resume-cross',
            },
          ],
        },
      ],
    });

    let parentRunToken: string | undefined;
    const input = { targets: [{ id: 'a' }, { id: 'b' }] };
    const result = await startFlowRun({
      flowName: 'parent-wave-cancel-resume',
      source: 'REST',
      input,
      chatFactory: () => new SubflowChat(500, undefined, slowChildrenGate),
      onOwnershipReady: ({ runToken }) => {
        parentRunToken = runToken;
      },
    });
    const activeSubflows = await waitForActiveSubflowCount(
      result.conversationId,
      3,
    );
    assert.ok(parentRunToken);
    assert.deepEqual(
      activeSubflows.map((entry) => entry.input),
      [{ target: { id: 'a' } }, { target: { id: 'b' } }, undefined],
    );

    registerPendingConversationCancel({
      conversationId: result.conversationId,
      runToken: parentRunToken,
    });
    assert.equal(
      abortInflight({
        conversationId: result.conversationId,
        inflightId: result.inflightId,
      }).ok,
      true,
    );
    await waitForAssistantStatus(result.conversationId, 'stopped');
    await Promise.all(
      activeSubflows.map((entry) =>
        waitForConversationAssistantStatus(
          String(entry.conversationId),
          'stopped',
        ),
      ),
    );

    await startFlowRun({
      flowName: 'parent-wave-cancel-resume',
      conversationId: result.conversationId,
      resumeStepPath: [],
      source: 'REST',
      input,
      chatFactory: () => new SubflowChat(25),
    });
    await waitForAssistantStatus(result.conversationId, 'ok');
    await Promise.all(
      activeSubflows.map((entry) =>
        waitForConversationAssistantStatus(String(entry.conversationId), 'ok'),
      ),
    );

    const childConversations = Array.from(memoryConversations.values()).filter(
      (conversation) =>
        conversation.flowName === 'wave-resume-local' ||
        conversation.flowName === 'wave-resume-cross',
    );
    assert.equal(childConversations.length, 3);
    const parentFlow = (
      memoryConversations.get(result.conversationId)?.flags as {
        flow?: {
          subflowWaveProgress?: {
            completed?: number;
            stopped?: number;
          };
        };
      }
    )?.flow;
    assert.equal(parentFlow?.subflowWaveProgress?.completed, 3);
    assert.equal(parentFlow?.subflowWaveProgress?.stopped, 0);
    const resumedLocalInputs = childConversations
      .filter((conversation) => conversation.flowName === 'wave-resume-local')
      .map(
        (conversation) =>
          (conversation.flags as { flow?: { input?: unknown } }).flow?.input,
      )
      .sort((left, right) =>
        JSON.stringify(left).localeCompare(JSON.stringify(right)),
      );
    assert.deepEqual(resumedLocalInputs, [
      { target: { id: 'a' } },
      { target: { id: 'b' } },
    ]);
  } finally {
    releaseSlowChildren();
    await removeWritableTree(tmpDir);
  }
});

test('resuming a subflow wave reattaches by instance id without duplicate launches', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-resume-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    for (const flowName of ['wave-resume-local', 'wave-resume-cross']) {
      await writeFlowFile({
        tmpDir,
        flowName,
        steps: [llmStep(`slow child ${flowName}`)],
      });
    }
    const waveStep = {
      type: 'subflowWave' as const,
      groups: [
        {
          kind: 'matrix' as const,
          id: 'locals',
          itemsFrom: 'targets',
          itemName: 'target',
          flowNames: ['wave-resume-local'],
          bindings: { input: { target: 'target' } },
        },
        {
          kind: 'singleton' as const,
          id: 'cross',
          flowName: 'wave-resume-cross',
        },
      ],
    };
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-wave-resume',
      steps: [waveStep],
    });
    const input = { targets: [{ id: 'a' }, { id: 'b' }] };
    const jobs: Array<{
      instanceId: string;
      flowName: string;
      input?: FlowJsonObject;
    }> = [
      {
        instanceId: 'locals:a:wave-resume-local',
        flowName: 'wave-resume-local',
        input: { target: { id: 'a' } },
      },
      {
        instanceId: 'locals:b:wave-resume-local',
        flowName: 'wave-resume-local',
        input: { target: { id: 'b' } },
      },
      { instanceId: 'cross:wave-resume-cross', flowName: 'wave-resume-cross' },
    ];
    const activeSubflows: Record<string, unknown>[] = [];
    for (const job of jobs) {
      let childRunToken: string | undefined;
      const child = await startFlowRun({
        flowName: job.flowName,
        source: 'REST',
        input: job.input,
        chatFactory: () => new SubflowChat(300),
        onOwnershipReady: ({ runToken }) => {
          childRunToken = runToken;
        },
      });
      assert.ok(childRunToken);
      activeSubflows.push({
        stepPath: [0],
        flowName: job.flowName,
        instanceId: job.instanceId,
        conversationId: child.conversationId,
        runToken: childRunToken,
        ...(job.input
          ? { input: job.input, inputHash: hashFlowInput(job.input) }
          : {}),
      });
    }

    const parentConversationId = 'wave-resume-parent';
    const now = new Date();
    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Wave Resume Parent',
      flowName: 'parent-wave-resume',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'wave-resume-execution',
          stepPath: [],
          loopStack: [],
          input,
          inputHash: hashFlowInput(input),
          activeSubflows,
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    const resumed = await startFlowRun({
      flowName: 'parent-wave-resume',
      conversationId: parentConversationId,
      resumeStepPath: [],
      source: 'REST',
      chatFactory: () => new SubflowChat(300),
    });
    assert.equal(resumed.conversationId, parentConversationId);
    await waitForAssistantStatus(parentConversationId, 'ok');

    const childConversations = Array.from(memoryConversations.values()).filter(
      (conversation) =>
        conversation.flowName === 'wave-resume-local' ||
        conversation.flowName === 'wave-resume-cross',
    );
    assert.equal(childConversations.length, 3);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('rewinding before a completed subflow launches a fresh child without retaining terminal metadata', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-rewind-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'rewind-child',
      steps: [llmStep('rewind child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'rewind-parent',
      steps: [
        llmStep('rewind setup'),
        subflowStep('Run Rewind Child', 'rewind-child'),
      ],
    });

    let childRunToken: string | undefined;
    const completedChild = await startFlowRun({
      flowName: 'rewind-child',
      source: 'REST',
      chatFactory: () => new SubflowChat(0),
      onOwnershipReady: ({ runToken }) => {
        childRunToken = runToken;
      },
    });
    assert.ok(childRunToken);
    await waitForAssistantStatus(completedChild.conversationId, 'ok');

    const parentConversationId = 'rewind-parent-conversation';
    const now = new Date();
    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Rewind Parent',
      flowName: 'rewind-parent',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'rewind-parent-execution',
          stepPath: [1],
          loopStack: [],
          activeSubflows: [
            activeSubflowState({
              stepPath: [1],
              flowName: 'rewind-child',
              conversationId: completedChild.conversationId,
              runToken: childRunToken,
              title: 'Rewind Parent-Run Rewind Child',
            }),
          ],
          terminalOutcome: 'not_applicable',
          restartReconciliation: {
            status: 'interrupted',
            reconciledAt: now.toISOString(),
            resumeStepPath: [0],
            interruptedSubflowCount: 1,
            interruptedWaveRunningCount: 0,
          },
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    await startFlowRun({
      flowName: 'rewind-parent',
      conversationId: parentConversationId,
      resumeStepPath: [0],
      source: 'REST',
      chatFactory: () => new SubflowChat(0),
    });
    await waitForAssistantStatus(parentConversationId, 'ok');

    const childConversations = Array.from(memoryConversations.values()).filter(
      (conversation) => conversation.flowName === 'rewind-child',
    );
    assert.equal(childConversations.length, 2);
    const resumedFlowState = memoryConversations.get(parentConversationId)
      ?.flags?.flow as
      | {
          terminalOutcome?: unknown;
          restartReconciliation?: unknown;
        }
      | undefined;
    assert.equal(resumedFlowState?.terminalOutcome, undefined);
    assert.equal(resumedFlowState?.restartReconciliation, undefined);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('rewinding before a completed subflow wave launches a fresh wave generation', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-rewind-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'wave-rewind-child',
      steps: [llmStep('wave rewind child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'wave-rewind-parent',
      steps: [
        llmStep('wave rewind setup'),
        {
          type: 'subflowWave',
          groups: [
            {
              kind: 'singleton',
              id: 'wave-rewind',
              flowName: 'wave-rewind-child',
            },
          ],
        },
      ],
    });

    const firstRun = await startFlowRun({
      flowName: 'wave-rewind-parent',
      source: 'REST',
      chatFactory: () => new SubflowChat(0),
    });
    await waitForAssistantStatus(firstRun.conversationId, 'ok');
    await waitFor(() => !getActiveRunOwnership(firstRun.conversationId));

    await startFlowRun({
      flowName: 'wave-rewind-parent',
      conversationId: firstRun.conversationId,
      resumeStepPath: [0],
      source: 'REST',
      chatFactory: () => new SubflowChat(0),
    });
    await waitFor(
      () =>
        Array.from(memoryConversations.values()).filter(
          (conversation) => conversation.flowName === 'wave-rewind-child',
        ).length === 2,
    );

    const childConversations = Array.from(memoryConversations.values()).filter(
      (conversation) => conversation.flowName === 'wave-rewind-child',
    );
    assert.equal(childConversations.length, 2);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('failed flow runs persist failed lifecycle state from the complete flags wrapper', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-failed-lifecycle-state-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'failed-lifecycle-state',
      steps: [llmStep('child fail')],
    });

    const result = await startFlowRun({
      flowName: 'failed-lifecycle-state',
      source: 'REST',
      chatFactory: () => new SubflowChat(0),
    });
    await waitForAssistantStatus(result.conversationId, 'failed');

    const flowState = memoryConversations.get(result.conversationId)?.flags
      ?.flow as { runLifecycle?: { status?: unknown } } | undefined;
    assert.equal(flowState?.runLifecycle?.status, 'failed');
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('parent flows continue best-effort when child command steps are invalid', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-command-validation-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-command-validation',
      steps: [
        {
          type: 'command',
          label: 'Missing Child Command',
          agentType: 'planning_agent',
          identifier: 'planner',
          commandName: 'missing-child-command',
        },
      ],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-command-validation',
      steps: [
        subflowStep('Run Child Command', 'child-command-validation'),
        llmStep('parent after child command failure'),
      ],
    });

    const executions: string[] = [];
    const result = await startFlowRun({
      flowName: 'parent-command-validation',
      source: 'REST',
      working_folder: repoRoot,
      chatFactory: () =>
        new SubflowChat(25, ({ message }) => {
          executions.push(message);
        }),
      listIngestedRepositories: async () => ({
        repos: [buildRepoEntry(repoRoot)],
        lockedModelId: null,
      }),
    });
    await waitFor(() =>
      executions.includes('parent after child command failure'),
    );
    const assistantTurns = memoryTurns.get(result.conversationId) ?? [];
    assert.equal(
      assistantTurns.some(
        (turn) =>
          turn.role === 'assistant' &&
          turn.status === 'ok' &&
          String(turn.content).includes('best effort: 0 succeeded, 1 failed'),
      ),
      true,
    );
    await waitForAssistantStatus(result.conversationId, 'ok');
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('resume skips validating child subflow commands that are already behind resumeStepPath', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-command-resume-validation-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-command-resume-validation',
      steps: [
        {
          type: 'command',
          label: 'Removed Child Command',
          agentType: 'planning_agent',
          identifier: 'planner',
          commandName: 'missing-child-command',
        },
      ],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-command-resume-validation',
      steps: [
        subflowStep(
          'Completed Child Command',
          'child-command-resume-validation',
        ),
        llmStep('after resumed child subflow'),
      ],
    });

    const conversationId = 'resume-child-command-validation-conversation';
    const now = new Date();
    memoryConversations.set(conversationId, {
      _id: conversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Resume Child Command Validation',
      flowName: 'parent-command-resume-validation',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'resume-child-command-validation-execution',
          stepPath: [0],
          loopStack: [],
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    const executions: string[] = [];
    const resumed = await startFlowRun({
      flowName: 'parent-command-resume-validation',
      conversationId,
      resumeStepPath: [0],
      source: 'REST',
      working_folder: repoRoot,
      chatFactory: () =>
        new SubflowChat(25, ({ message }) => {
          executions.push(message);
        }),
      listIngestedRepositories: async () => ({
        repos: [buildRepoEntry(repoRoot)],
        lockedModelId: null,
      }),
    });

    assert.equal(resumed.conversationId, conversationId);
    await waitForAssistantStatus(conversationId, 'ok');
    assert.deepEqual(executions, ['after resumed child subflow']);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('parallel subflow waits for every child and continues best-effort when one child fails', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-parallel-fail-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-fast-fail',
      steps: [llmStep('child fail')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'child-slow-success',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-parallel-fail',
      steps: [
        subflowStep(
          'Run Failure Batch',
          'child-fast-fail',
          'child-slow-success',
        ),
        llmStep('parent after best-effort subflow batch'),
      ],
    });

    const executions: string[] = [];
    const result = await startFlowRun({
      flowName: 'parent-parallel-fail',
      customTitle: 'Parent Review',
      source: 'REST',
      chatFactory: () =>
        new SubflowChat(140, ({ message }) => {
          executions.push(message);
        }),
    });

    await waitFor(() =>
      Boolean(
        findChildFlowConversation({
          parentConversationId: result.conversationId,
          childFlowName: 'child-slow-success',
        }),
      ),
    );
    const slowChild = findChildFlowConversation({
      parentConversationId: result.conversationId,
      childFlowName: 'child-slow-success',
    });
    assert.ok(slowChild?._id);
    await waitForConversationAssistantStatus(String(slowChild?._id), 'ok');

    await waitFor(() =>
      executions.includes('parent after best-effort subflow batch'),
    );
    const assistantTurns = memoryTurns.get(result.conversationId) ?? [];
    assert.equal(
      assistantTurns.some(
        (turn) =>
          turn.role === 'assistant' &&
          turn.status === 'ok' &&
          String(turn.content).includes('best effort: 1 succeeded, 1 failed'),
      ),
      true,
    );
    await waitForAssistantStatus(result.conversationId, 'ok');
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('a review wave starts before an unavailable later loop controller is resolved', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-loop-controller-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'review-child',
      steps: [llmStep('review child work')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-review-wave',
      steps: [
        {
          type: 'startLoop',
          maxIterations: 1,
          steps: [
            {
              type: 'subflowWave',
              failureMode: 'best_effort',
              groups: [
                {
                  kind: 'singleton',
                  id: 'review',
                  flowName: 'review-child',
                },
              ],
            },
            {
              type: 'break',
              agentType: 'loop_control_agent',
              identifier: 'loop-controller',
              question: 'Is another review wave needed?',
              breakOn: 'yes',
              breakOnFailure: true,
            },
          ],
        },
        llmStep('record review outcome'),
      ],
    });

    const executions: string[] = [];
    const result = await startFlowRun({
      flowName: 'parent-review-wave',
      source: 'REST',
      chatFactory: () =>
        new SubflowChat(25, ({ message }) => {
          executions.push(message);
          if (message.includes('Is another review wave needed?')) {
            throw new Error('loop controller unavailable');
          }
        }),
    });

    await waitFor(
      () =>
        executions.includes('review child work') &&
        executions.includes('record review outcome'),
    );
    await waitForAssistantStatus(result.conversationId, 'ok');
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('a malformed later review-loop decision still records the review outcome', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-malformed-loop-controller-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'review-child',
      steps: [llmStep('review child work')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-review-wave',
      steps: [
        {
          type: 'startLoop',
          maxIterations: 1,
          steps: [
            {
              type: 'subflowWave',
              failureMode: 'best_effort',
              groups: [
                {
                  kind: 'singleton',
                  id: 'review',
                  flowName: 'review-child',
                },
              ],
            },
            {
              type: 'break',
              agentType: 'loop_control_agent',
              identifier: 'loop-controller',
              question: 'Is another review wave needed?',
              breakOn: 'yes',
              breakOnFailure: true,
            },
          ],
        },
        llmStep('record review outcome'),
      ],
    });

    const executions: string[] = [];
    const result = await startFlowRun({
      flowName: 'parent-review-wave',
      source: 'REST',
      chatFactory: () =>
        new SubflowChat(25, ({ message }) => {
          executions.push(message);
          if (message.includes('Is another review wave needed?')) {
            return 'not json';
          }
        }),
    });

    await waitFor(
      () =>
        executions.includes('review child work') &&
        executions.includes('record review outcome'),
    );
    await waitForAssistantStatus(result.conversationId, 'ok');
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('repeated repair gate skips empty batches, researches candidates, and preserves followup after gate failure', async () => {
  const scenarios = [
    { name: 'empty', gateResponse: '{"answer":"no"}', expectsResearch: false },
    {
      name: 'candidate',
      gateResponse: '{"answer":"yes"}',
      expectsResearch: true,
    },
    { name: 'invalid', gateResponse: 'not json', expectsResearch: false },
    { name: 'failed', gateResponse: null, expectsResearch: false },
  ] as const;

  for (const scenario of scenarios) {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), `repeated-repair-gate-${scenario.name}-`),
    );
    enterTestEnvOverrides({ FLOWS_DIR: tmpDir });
    try {
      await writeFlowFile({
        tmpDir,
        flowName: 'repeated-repair-gate',
        steps: [
          {
            type: 'startLoop',
            maxIterations: 1,
            steps: [
              {
                type: 'break',
                label: 'Enter Repeated Repair When Evidence Qualifies',
                agentType: 'review_agent_lite',
                identifier: 'batch_repeat_matcher',
                question:
                  scenario.name === 'failed'
                    ? 'repeated repair child fail candidate gate'
                    : 'repeated repair candidate gate',
                breakOn: 'no',
                breakOnFailure: true,
              },
              llmStep('repeated repair research'),
            ],
          },
          llmStep('ordinary followup'),
        ],
      });

      const executions: string[] = [];
      const result = await startFlowRun({
        flowName: 'repeated-repair-gate',
        source: 'REST',
        chatFactory: () =>
          new SubflowChat(0, ({ message }) => {
            executions.push(message);
            if (
              message.includes('repeated repair candidate gate') ||
              message.includes('repeated repair child fail candidate gate')
            ) {
              return scenario.gateResponse ?? undefined;
            }
            return undefined;
          }),
      });

      // A successful gate turn can precede the ordinary followup; wait for the flow itself to finish.
      await waitForTestCondition(
        async () =>
          (await getFlowRunStatus(result.conversationId))?.terminal === true,
        { description: 'repeated repair flow to reach terminal status' },
      );
      assert.equal(
        (await getFlowRunStatus(result.conversationId))?.status,
        'ok',
      );
      assert.equal(
        executions.includes('repeated repair research'),
        scenario.expectsResearch,
        JSON.stringify({ scenario, executions }),
      );
      assert.equal(executions.includes('ordinary followup'), true);
    } finally {
      await removeWritableTree(tmpDir);
    }
  }
});

test('subflow wave preserves a failed child launch reason in progress state', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-launch-failure-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-wave-launch-failure',
      steps: [
        {
          type: 'subflowWave',
          label: 'Run missing review child',
          failureMode: 'best_effort',
          groups: [
            {
              kind: 'singleton',
              id: 'missing-review',
              flowName: 'missing-review-flow',
            },
          ],
        },
        llmStep('parent after missing wave child'),
      ],
    });

    const executions: string[] = [];
    const result = await startFlowRun({
      flowName: 'parent-wave-launch-failure',
      customTitle: 'Parent Review',
      source: 'REST',
      chatFactory: () =>
        new SubflowChat(25, ({ message }) => executions.push(message)),
    });

    await waitFor(() => executions.includes('parent after missing wave child'));
    await waitForAssistantStatus(result.conversationId, 'ok');
    const progress = (
      memoryConversations.get(result.conversationId)?.flags as {
        flow?: {
          subflowWaveProgress?: {
            failed?: number;
            jobs?: Array<{
              status?: string;
              reason?: string;
              conversationId?: string;
            }>;
          };
        };
      }
    ).flow?.subflowWaveProgress;
    assert.equal(progress?.failed, 1);
    assert.equal(progress?.jobs?.[0]?.status, 'failed');
    assert.match(progress?.jobs?.[0]?.reason ?? '', /FLOW_NOT_FOUND/u);
    assert.equal(typeof progress?.jobs?.[0]?.conversationId, 'string');
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('review workspace records attempts for a configured reviewer with a non-review_batch name', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-review-workspace-generic-attempt-'),
  );
  const repoDir = path.join(tmpDir, 'repo');
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await initializeCodexReviewRepo(repoDir);
    const head = (
      await execFile('git', ['rev-parse', 'HEAD'], { cwd: repoDir })
    ).stdout.trim();
    const reviewCycleId = '0000027-rc-generic-attempt';
    const pinnedReviewCycleId = '0000027-rc-pinned-attempt';
    await fs.writeFile(
      path.join(
        repoDir,
        'codeInfoStatus',
        'flow-state',
        'active-review-cycle.json',
      ),
      JSON.stringify({
        schema_version: 'codeinfo-active-review-cycle/v2',
        review_cycle_id: reviewCycleId,
        review_mode: 'final',
        story_id: '0000027',
        plan_path: 'planning/0000027-codex-review.md',
        status: 'in_progress',
        created_at: '2026-07-24T00:00:00.000Z',
      }),
    );
    await writeFlowFile({
      tmpDir,
      flowName: 'configured-review-child',
      steps: [llmStep('configured reviewer work')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-configured-review-wave',
      steps: [
        {
          type: 'subflowWave',
          failureMode: 'best_effort',
          reviewWorkspace: { snapshotFrom: 'review_batch_targets' },
          groups: [
            {
              kind: 'singleton',
              id: 'configured-review',
              flowName: 'configured-review-child',
            },
          ],
        },
      ],
    });

    const result = await startFlowRun({
      flowName: 'parent-configured-review-wave',
      source: 'REST',
      working_folder: repoDir,
      input: {
        review_batch_targets: {
          schema_version: 'codeinfo-review-targets/v1',
          story_id: '0000027',
          plan_path: 'planning/0000027-codex-review.md',
          branched_from: 'main',
          plan_host_root: repoDir,
          review_cycle_id: pinnedReviewCycleId,
          review_wave_id: '0000027-rw-generic-attempt',
          targets_sha256: 'a'.repeat(64),
          created_at: '2026-07-24T00:00:00.000Z',
          targets: [
            {
              target_id: 'current_repository',
              repo_alias: 'current_repository',
              repo_root: repoDir,
              repository_id: repoDir,
              branch: 'feature/0000027-codex-review',
              head_commit: head,
              comparison_base_commit: head,
              story_id: '0000027',
              is_primary: true,
            },
          ],
        },
      },
      chatFactory: () => new SubflowChat(25),
      listIngestedRepositories: async () => ({
        repos: [buildRepoEntry(repoDir)],
        lockedModelId: null,
      }),
    });

    await waitForAssistantStatus(result.conversationId, 'ok');
    const attemptsDir = path.join(
      repoDir,
      'codeInfoTmp',
      'reviews',
      pinnedReviewCycleId,
      'attempts',
    );
    const [attempt] = await fs.readdir(attemptsDir);
    const evidence = await fs.readFile(
      path.join(attemptsDir, String(attempt)),
      'utf8',
    );
    assert.match(evidence, /Flow: configured-review-child/u);
    assert.match(evidence, /Status: completed/u);
    await assert.rejects(
      fs.readdir(
        path.join(repoDir, 'codeInfoTmp', 'reviews', reviewCycleId, 'attempts'),
      ),
      /ENOENT/u,
    );

    const failedPreparation = await startFlowRun({
      flowName: 'parent-configured-review-wave',
      source: 'REST',
      working_folder: repoDir,
      input: {
        review_batch_targets: {
          review_cycle_id: pinnedReviewCycleId,
          review_wave_id: '0000027-rw-generic-attempt',
          targets: [],
        },
      },
      chatFactory: () => new SubflowChat(25),
      listIngestedRepositories: async () => ({
        repos: [buildRepoEntry(repoDir)],
        lockedModelId: null,
      }),
    });
    await waitForAssistantStatus(failedPreparation.conversationId, 'failed');
    const failureEvidence = await fs.readFile(
      path.join(attemptsDir, String(attempt)),
      'utf8',
    );
    assert.match(failureEvidence, /Status: failed/u);
    assert.match(
      failureEvidence,
      /Review batch snapshot lacks a primary target/u,
    );
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('outer review_batch launch failures leave attempt evidence before a workspace exists', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-outer-review-batch-attempt-'),
  );
  const repoDir = path.join(tmpDir, 'repo');
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await initializeCodexReviewRepo(repoDir);
    const reviewCycleId = '0000027-rc-outer-attempt';
    await fs.writeFile(
      path.join(
        repoDir,
        'codeInfoStatus',
        'flow-state',
        'active-review-cycle.json',
      ),
      JSON.stringify({
        schema_version: 'codeinfo-active-review-cycle/v2',
        review_cycle_id: reviewCycleId,
        review_mode: 'final',
        story_id: '0000027',
        plan_path: 'planning/0000027-codex-review.md',
        status: 'in_progress',
        created_at: '2026-07-24T00:00:00.000Z',
      }),
    );
    await writeFlowFile({
      tmpDir,
      flowName: 'outer-review-batch-parent',
      steps: [
        {
          type: 'subflowWave',
          failureMode: 'best_effort',
          groups: [
            {
              kind: 'singleton',
              id: 'outer-review-batch',
              flowName: 'review_batch',
            },
          ],
        },
      ],
    });

    const result = await startFlowRun({
      flowName: 'outer-review-batch-parent',
      source: 'REST',
      working_folder: repoDir,
      chatFactory: () => new SubflowChat(25),
      listIngestedRepositories: async () => ({
        repos: [buildRepoEntry(repoDir)],
        lockedModelId: null,
      }),
    });

    await waitForAssistantStatus(result.conversationId, 'ok');
    const attemptsDir = path.join(
      repoDir,
      'codeInfoTmp',
      'reviews',
      reviewCycleId,
      'attempts',
    );
    const [attempt] = await fs.readdir(attemptsDir);
    const evidence = await fs.readFile(
      path.join(attemptsDir, String(attempt)),
      'utf8',
    );
    assert.match(evidence, /Flow: review_batch/u);
    assert.match(evidence, /Status: scheduled/u);
    assert.match(evidence, /Status: failed/u);
    assert.match(evidence, /FLOW_NOT_FOUND/u);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('nested subflows track only direct children per conversation and still complete recursively', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-nested-parallel-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'grandchild-ok',
      steps: [llmStep('child ok')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'child-nested',
      steps: [subflowStep('Run Grandchild', 'grandchild-ok')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'child-direct',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-nested',
      steps: [subflowStep('Run Child Batch', 'child-nested', 'child-direct')],
    });

    const result = await startFlowRun({
      flowName: 'parent-nested',
      customTitle: 'Parent Review',
      source: 'REST',
      chatFactory: () => new SubflowChat(140),
    });

    await waitForAssistantStatus(result.conversationId, 'ok');

    const nestedChild = findChildFlowConversation({
      parentConversationId: result.conversationId,
      childFlowName: 'child-nested',
    });
    assert.ok(nestedChild?._id);

    const directChild = findChildFlowConversation({
      parentConversationId: result.conversationId,
      childFlowName: 'child-direct',
    });
    assert.ok(directChild?._id);

    const grandchild = findChildFlowConversation({
      parentConversationId: String(nestedChild?._id),
      childFlowName: 'grandchild-ok',
    });
    assert.ok(grandchild?._id);

    const nestedFlags = memoryConversations.get(String(nestedChild?._id))
      ?.flags as { flow?: { activeSubflows?: unknown } } | undefined;
    assert.equal(nestedFlags?.flow?.activeSubflows, undefined);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('parent step after a successful subflow gets a fresh inflight id', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-inflight-rotation-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-ok',
      steps: [llmStep('child ok')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-two-step',
      steps: [
        subflowStep('Run Child', 'child-ok'),
        llmStep('parent after subflow'),
      ],
    });

    const executions: Array<{
      message: string;
      conversationId: string;
      inflightId: string | null;
    }> = [];
    const result = await startFlowRun({
      flowName: 'parent-two-step',
      customTitle: 'Parent Review',
      source: 'REST',
      chatFactory: () =>
        new SubflowChat(150, ({ message, flags, conversationId }) => {
          executions.push({
            message,
            conversationId,
            inflightId:
              typeof flags.inflightId === 'string' ? flags.inflightId : null,
          });
        }),
    });

    await waitFor(() => executions.length === 2);
    await waitForAssistantStatus(result.conversationId, 'ok');
    assert.equal(executions.length, 2);
    const parentFollowUpExecution = executions[1];
    assert.ok(parentFollowUpExecution);
    assert.equal(typeof parentFollowUpExecution?.inflightId, 'string');
    assert.notEqual(parentFollowUpExecution?.inflightId, result.inflightId);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('subflow step keeps the parent flow running when a single child fails', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'flow-subflow-fail-'));
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-fail',
      steps: [llmStep('child fail')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-fail',
      steps: [
        subflowStep('Run Broken Child', 'child-fail'),
        llmStep('parent after failed child'),
      ],
    });

    const executions: string[] = [];
    const result = await startFlowRun({
      flowName: 'parent-fail',
      customTitle: 'Parent Review',
      source: 'REST',
      chatFactory: () =>
        new SubflowChat(150, ({ message }) => {
          executions.push(message);
        }),
    });

    await waitFor(() => executions.includes('parent after failed child'));
    const assistantTurns = memoryTurns.get(result.conversationId) ?? [];
    assert.equal(
      assistantTurns.some(
        (turn) =>
          turn.role === 'assistant' &&
          turn.status === 'ok' &&
          String(turn.content).includes('best effort: 0 succeeded, 1 failed'),
      ),
      true,
    );
    await waitForAssistantStatus(result.conversationId, 'ok');
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('subflow waits for the full child flow and still continues best-effort after a later child failure', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-fail-later-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-fail-later',
      steps: [llmStep('child ok'), llmStep('slow child fail')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-fail-later',
      steps: [
        subflowStep('Run Later Failure', 'child-fail-later'),
        llmStep('parent after later child failure'),
      ],
    });

    const executions: string[] = [];
    let releaseSlowChild!: () => void;
    const slowChildGate = new Promise<void>((resolve) => {
      releaseSlowChild = resolve;
    });
    const result = await startFlowRun({
      flowName: 'parent-fail-later',
      customTitle: 'Parent Review',
      source: 'REST',
      chatFactory: () =>
        new SubflowChat(
          160,
          ({ message }) => {
            executions.push(message);
          },
          slowChildGate,
        ),
    });

    const childConversation = await waitFor(() => {
      const found = findChildFlowConversation({
        parentConversationId: result.conversationId,
        childFlowName: 'child-fail-later',
      });
      return Boolean(found);
    }).then(() =>
      findChildFlowConversation({
        parentConversationId: result.conversationId,
        childFlowName: 'child-fail-later',
      }),
    );

    assert.ok(childConversation?._id);
    await waitForConversationAssistantStatus(
      String(childConversation?._id),
      'ok',
    );
    const parentTurnsWhileChildContinues =
      memoryTurns.get(result.conversationId) ?? [];
    assert.equal(
      parentTurnsWhileChildContinues.some((turn) => turn.role === 'assistant'),
      false,
    );
    releaseSlowChild();

    await waitFor(() =>
      executions.includes('parent after later child failure'),
    );
    const assistantTurns = memoryTurns.get(result.conversationId) ?? [];
    assert.equal(
      assistantTurns.some(
        (turn) =>
          turn.role === 'assistant' &&
          turn.status === 'ok' &&
          String(turn.content).includes('best effort: 0 succeeded, 1 failed'),
      ),
      true,
    );
    await waitForAssistantStatus(result.conversationId, 'ok');
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('subflow continues best-effort when the child crashes after a prior successful step', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-stale-ok-crash-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-crash-after-ok',
      steps: [llmStep('child ok'), continueStep('Keep going?')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-crash-after-ok',
      steps: [
        subflowStep('Run Crashing Child', 'child-crash-after-ok'),
        llmStep('parent after crashing child'),
      ],
    });

    const executions: string[] = [];
    const result = await startFlowRun({
      flowName: 'parent-crash-after-ok',
      customTitle: 'Parent Review',
      source: 'REST',
      chatFactory: () =>
        new SubflowChat(100, ({ message }) => {
          executions.push(message);
        }),
    });

    await waitFor(() => executions.includes('parent after crashing child'));
    await waitForAssistantStatus(result.conversationId, 'ok');

    const childConversation = findChildFlowConversation({
      parentConversationId: result.conversationId,
      childFlowName: 'child-crash-after-ok',
    });
    assert.ok(childConversation?._id);

    const childTurns = memoryTurns.get(String(childConversation?._id)) ?? [];
    const latestChildAssistant = [...childTurns]
      .reverse()
      .find((turn) => turn.role === 'assistant');
    assert.equal(
      latestChildAssistant?.status,
      'failed',
      'child crash should persist a terminal failed assistant turn',
    );
    assert.equal(
      latestChildAssistant?.content,
      'A continue step was reached outside of a startLoop context.',
    );
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('subflow keeps the parent running when child flows reference each other recursively', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-recursive-cycle-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-cycle-b',
      steps: [subflowStep('Back To Parent', 'parent-cycle-a')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-cycle-a',
      steps: [
        subflowStep('Run Child', 'child-cycle-b'),
        llmStep('parent after recursive child failure'),
      ],
    });

    const executions: string[] = [];
    const result = await startFlowRun({
      flowName: 'parent-cycle-a',
      customTitle: 'Parent Review',
      source: 'REST',
      chatFactory: () =>
        new SubflowChat(100, ({ message }) => {
          executions.push(message);
        }),
    });

    await waitFor(() =>
      executions.includes('parent after recursive child failure'),
    );
    await waitForAssistantStatus(result.conversationId, 'ok');

    const childConversation = findChildFlowConversation({
      parentConversationId: result.conversationId,
      childFlowName: 'child-cycle-b',
    });
    assert.ok(childConversation?._id);

    const childTurns = memoryTurns.get(String(childConversation?._id)) ?? [];
    const latestChildAssistant = [...childTurns]
      .reverse()
      .find((turn) => turn.role === 'assistant');
    assert.equal(latestChildAssistant?.status, 'ok');

    const childCycleConversations = Array.from(memoryConversations.values())
      .filter((conversation) => conversation.flowName === 'parent-cycle-a')
      .map((conversation) => conversation._id);
    assert.deepEqual(childCycleConversations, [result.conversationId]);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('stopping the parent flow stops the running child subflow', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'flow-subflow-stop-'));
  const slowChild = createSlowChildControl();
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-slow',
      steps: [llmStep('child ok'), llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-stop',
      steps: [subflowStep('Run Slow Child', 'child-slow')],
    });

    let parentRunToken: string | undefined;
    const result = await startFlowRun({
      flowName: 'parent-stop',
      customTitle: 'Parent Review',
      source: 'REST',
      chatFactory: () =>
        new SubflowChat(
          250,
          ({ message }) => {
            if (message.includes('slow child')) slowChild.markStarted();
          },
          slowChild.gate,
        ),
      onOwnershipReady: ({ runToken }) => {
        parentRunToken = runToken;
      },
    });

    const activeSubflow = await waitForActiveSubflow(result.conversationId);
    assert.ok(activeSubflow);
    assert.ok(parentRunToken);

    await waitForConversationAssistantStatus(
      String(activeSubflow?.conversationId),
      'ok',
    );
    await slowChild.started;

    registerPendingConversationCancel({
      conversationId: result.conversationId,
      runToken: parentRunToken as string,
    });

    await waitForAssistantStatus(result.conversationId, 'stopped');
    await waitForAssistantStatus(
      String(activeSubflow?.conversationId),
      'stopped',
    );
  } finally {
    slowChild.release();
    await removeWritableTree(tmpDir);
  }
});

test('stopping the parent flow stops every running child in a parallel subflow step', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-stop-parallel-'),
  );
  let releaseSlowChildren = () => {};
  const slowChildrenGate = new Promise<void>((resolve) => {
    releaseSlowChildren = resolve;
  });
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-slow-a',
      steps: [llmStep('child ok'), llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'child-slow-b',
      steps: [llmStep('child ok'), llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-stop-parallel',
      steps: [subflowStep('Run Slow Batch', 'child-slow-a', 'child-slow-b')],
    });

    let parentRunToken: string | undefined;
    const result = await startFlowRun({
      flowName: 'parent-stop-parallel',
      customTitle: 'Parent Review',
      source: 'REST',
      chatFactory: () => new SubflowChat(250, undefined, slowChildrenGate),
      onOwnershipReady: ({ runToken }) => {
        parentRunToken = runToken;
      },
    });

    const activeSubflows = await waitForActiveSubflowCount(
      result.conversationId,
      2,
    );
    assert.equal(activeSubflows.length, 2);
    assert.ok(parentRunToken);

    await Promise.all(
      activeSubflows.map((activeSubflow) =>
        waitForConversationAssistantStatus(
          String(activeSubflow.conversationId),
          'ok',
        ),
      ),
    );

    registerPendingConversationCancel({
      conversationId: result.conversationId,
      runToken: parentRunToken as string,
    });

    const finalAssistant = await waitForAssistantStatus(
      result.conversationId,
      'stopped',
    );
    assert.equal(
      finalAssistant?.content,
      'Stopped subflows Parent Review-Run Slow Batch-child-slow-a, Parent Review-Run Slow Batch-child-slow-b',
    );
    await Promise.all(
      activeSubflows.map((activeSubflow) =>
        waitForAssistantStatus(String(activeSubflow.conversationId), 'stopped'),
      ),
    );
  } finally {
    releaseSlowChildren();
    await removeWritableTree(tmpDir);
  }
});

test('parent stop stays stopped even if the child reports ok after cancel', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-sticky-parent-stop-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-fast-ok',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-sticky-stop',
      steps: [
        subflowStep('Run Fast Child', 'child-fast-ok'),
        llmStep('should not run'),
      ],
    });

    let releaseChild!: () => void;
    const childGate = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });
    let markChildStarted!: () => void;
    const childStarted = new Promise<void>((resolve) => {
      markChildStarted = resolve;
    });
    class CompletionAfterCancelChat extends ChatInterface {
      async execute(
        message: string,
        flags: Record<string, unknown>,
        conversationId: string,
        _model: string,
      ) {
        void _model;
        executions.push(message);
        childSignal = (flags as { signal?: AbortSignal }).signal;
        this.emit('thread', { type: 'thread', threadId: conversationId });
        markChildStarted();
        await childGate;
        this.emit('final', { type: 'final', content: 'child ok' });
        this.emit('complete', { type: 'complete', threadId: conversationId });
      }
    }

    let parentRunToken: string | undefined;
    let childSignal: AbortSignal | undefined;
    const executions: string[] = [];
    const result = await startFlowRun({
      flowName: 'parent-sticky-stop',
      customTitle: 'Parent Review',
      source: 'REST',
      chatFactory: () => new CompletionAfterCancelChat(),
      onOwnershipReady: ({ runToken }) => {
        parentRunToken = runToken;
      },
    });

    const activeSubflow = await waitForActiveSubflow(result.conversationId);
    assert.ok(activeSubflow);
    assert.ok(parentRunToken);
    await childStarted;

    registerPendingConversationCancel({
      conversationId: result.conversationId,
      runToken: parentRunToken as string,
    });
    await waitFor(() => childSignal?.aborted === true);
    releaseChild();

    const finalAssistant = await waitForAssistantStatus(
      result.conversationId,
      'stopped',
    );
    assert.equal(
      finalAssistant?.content,
      'Stopped subflow Parent Review-Run Fast Child',
    );
    assert.equal(
      executions.some((message) => message.includes('should not run')),
      false,
    );
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('pending parent stop prevents launching a new child subflow', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-stop-before-launch-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-never-started-a',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'child-never-started-b',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-stop-before-launch',
      steps: [
        subflowStep(
          'Run Children',
          'child-never-started-a',
          'child-never-started-b',
        ),
      ],
    });

    const result = await startFlowRun({
      flowName: 'parent-stop-before-launch',
      customTitle: 'Parent Review',
      source: 'REST',
      chatFactory: () => new SubflowChat(250),
      onOwnershipReady: ({ conversationId, runToken }) => {
        registerPendingConversationCancel({
          conversationId,
          runToken,
        });
      },
    });

    const finalAssistant = await waitForAssistantStatus(
      result.conversationId,
      'stopped',
    );
    assert.equal(finalAssistant?.content, 'Stopped');

    const childFlowConversations = Array.from(
      memoryConversations.values(),
    ).filter(
      (conversation) =>
        conversation.flowName === 'child-never-started-a' ||
        conversation.flowName === 'child-never-started-b',
    );
    assert.equal(childFlowConversations.length, 0);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('resume reattaches to an already running child subflow instead of launching a second child run', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-resume-'),
  );
  const slowChild = createSlowChildControl();
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-resume',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-resume',
      steps: [subflowStep('Run Slow Child', 'child-resume')],
    });

    let childRunToken: string | undefined;
    const childStart = await startFlowRun({
      flowName: 'child-resume',
      customTitle: 'Resume Parent-Run Slow Child',
      source: 'REST',
      chatFactory: () =>
        new SubflowChat(
          180,
          ({ message }) => {
            if (message.includes('slow child')) slowChild.markStarted();
          },
          slowChild.gate,
        ),
      onOwnershipReady: ({ runToken }) => {
        childRunToken = runToken;
      },
    });
    assert.ok(childRunToken);
    await slowChild.started;
    assert.ok(getActiveRunOwnership(childStart.conversationId));

    const parentConversationId = 'resume-parent-conversation';
    const now = new Date();
    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Resume Parent',
      flowName: 'parent-resume',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'resume-parent-execution',
          stepPath: [],
          loopStack: [],
          activeSubflows: [
            activeSubflowState({
              stepPath: [0],
              flowName: 'child-resume',
              conversationId: childStart.conversationId,
              runToken: childRunToken as string,
              title: 'Resume Parent-Run Slow Child',
            }),
          ],
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    const resumed = await startFlowRun({
      flowName: 'parent-resume',
      conversationId: parentConversationId,
      resumeStepPath: [],
      source: 'REST',
      chatFactory: () => new SubflowChat(180, undefined, slowChild.gate),
    });

    assert.equal(resumed.conversationId, parentConversationId);
    assert.ok(getActiveRunOwnership(childStart.conversationId));
    slowChild.release();
    await waitForAssistantStatus(parentConversationId, 'ok');

    const childFlowConversations = Array.from(
      memoryConversations.values(),
    ).filter((conversation) => conversation.flowName === 'child-resume');
    assert.equal(childFlowConversations.length, 1);
  } finally {
    slowChild.release();
    await removeWritableTree(tmpDir);
  }
});

test('resume reattaches when persisted state still uses legacy activeSubflow', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-resume-legacy-'),
  );
  const slowChild = createSlowChildControl();
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-resume-legacy',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-resume-legacy',
      steps: [subflowStep('Run Slow Child', 'child-resume-legacy')],
    });

    let childRunToken: string | undefined;
    const childStart = await startFlowRun({
      flowName: 'child-resume-legacy',
      customTitle: 'Resume Parent-Run Slow Child',
      source: 'REST',
      chatFactory: () =>
        new SubflowChat(
          180,
          ({ message }) => {
            if (message.includes('slow child')) slowChild.markStarted();
          },
          slowChild.gate,
        ),
      onOwnershipReady: ({ runToken }) => {
        childRunToken = runToken;
      },
    });
    assert.ok(childRunToken);
    await slowChild.started;
    assert.ok(getActiveRunOwnership(childStart.conversationId));

    const parentConversationId = 'resume-parent-legacy-conversation';
    const now = new Date();
    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Resume Parent',
      flowName: 'parent-resume-legacy',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'resume-parent-legacy-execution',
          stepPath: [],
          loopStack: [],
          activeSubflow: activeSubflowState({
            stepPath: [0],
            flowName: 'child-resume-legacy',
            conversationId: childStart.conversationId,
            runToken: childRunToken as string,
            title: 'Resume Parent-Run Slow Child',
          }),
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    const resumed = await startFlowRun({
      flowName: 'parent-resume-legacy',
      conversationId: parentConversationId,
      resumeStepPath: [],
      source: 'REST',
      chatFactory: () => new SubflowChat(180, undefined, slowChild.gate),
    });

    assert.equal(resumed.conversationId, parentConversationId);
    assert.ok(getActiveRunOwnership(childStart.conversationId));
    slowChild.release();
    await waitForAssistantStatus(parentConversationId, 'ok');

    const childFlowConversations = Array.from(
      memoryConversations.values(),
    ).filter((conversation) => conversation.flowName === 'child-resume-legacy');
    assert.equal(childFlowConversations.length, 1);
  } finally {
    slowChild.release();
    await removeWritableTree(tmpDir);
  }
});

test('resume reattaches to already running parallel child subflows instead of launching duplicate runs', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-resume-parallel-'),
  );
  const slowChildren = createSlowChildControl();
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-resume-a',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'child-resume-b',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-resume-parallel',
      steps: [
        subflowStep('Run Slow Batch', 'child-resume-a', 'child-resume-b'),
      ],
    });

    let childRunTokenA: string | undefined;
    let childRunTokenB: string | undefined;
    const childStartA = await startFlowRun({
      flowName: 'child-resume-a',
      customTitle: 'Resume Parent-Run Slow Batch-child-resume-a',
      source: 'REST',
      chatFactory: () =>
        new SubflowChat(
          180,
          ({ message }) => {
            if (message.includes('slow child')) slowChildren.markStarted();
          },
          slowChildren.gate,
        ),
      onOwnershipReady: ({ runToken }) => {
        childRunTokenA = runToken;
      },
    });
    const childStartB = await startFlowRun({
      flowName: 'child-resume-b',
      customTitle: 'Resume Parent-Run Slow Batch-child-resume-b',
      source: 'REST',
      chatFactory: () =>
        new SubflowChat(
          180,
          ({ message }) => {
            if (message.includes('slow child')) slowChildren.markStarted();
          },
          slowChildren.gate,
        ),
      onOwnershipReady: ({ runToken }) => {
        childRunTokenB = runToken;
      },
    });
    assert.ok(childRunTokenA);
    assert.ok(childRunTokenB);
    await slowChildren.started;
    assert.ok(getActiveRunOwnership(childStartA.conversationId));
    assert.ok(getActiveRunOwnership(childStartB.conversationId));

    const parentConversationId = 'resume-parent-parallel-conversation';
    const now = new Date();
    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Resume Parent',
      flowName: 'parent-resume-parallel',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'resume-parent-parallel-execution',
          stepPath: [],
          loopStack: [],
          activeSubflows: [
            activeSubflowState({
              stepPath: [0],
              flowName: 'child-resume-a',
              conversationId: childStartA.conversationId,
              runToken: childRunTokenA as string,
              title: 'Resume Parent-Run Slow Batch-child-resume-a',
            }),
            activeSubflowState({
              stepPath: [0],
              flowName: 'child-resume-b',
              conversationId: childStartB.conversationId,
              runToken: childRunTokenB as string,
              title: 'Resume Parent-Run Slow Batch-child-resume-b',
            }),
          ],
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    const resumed = await startFlowRun({
      flowName: 'parent-resume-parallel',
      conversationId: parentConversationId,
      resumeStepPath: [],
      source: 'REST',
      chatFactory: () => new SubflowChat(180, undefined, slowChildren.gate),
    });

    assert.equal(resumed.conversationId, parentConversationId);
    assert.ok(getActiveRunOwnership(childStartA.conversationId));
    assert.ok(getActiveRunOwnership(childStartB.conversationId));
    slowChildren.release();
    await waitForAssistantStatus(parentConversationId, 'ok');

    const childAConversations = Array.from(memoryConversations.values()).filter(
      (conversation) => conversation.flowName === 'child-resume-a',
    );
    const childBConversations = Array.from(memoryConversations.values()).filter(
      (conversation) => conversation.flowName === 'child-resume-b',
    );
    assert.equal(childAConversations.length, 1);
    assert.equal(childBConversations.length, 1);
  } finally {
    slowChildren.release();
    await removeWritableTree(tmpDir);
  }
});

test('resumed parent stop wins when the restored child already finished', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-resume-terminal-stop-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-resume-terminal',
      steps: [llmStep('child ok')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-resume-terminal',
      steps: [subflowStep('Run Finished Child', 'child-resume-terminal')],
    });

    let childRunToken: string | undefined;
    const childStart = await startFlowRun({
      flowName: 'child-resume-terminal',
      customTitle: 'Resume Parent-Run Finished Child',
      source: 'REST',
      chatFactory: () => new SubflowChat(100),
      onOwnershipReady: ({ runToken }) => {
        childRunToken = runToken;
      },
    });
    assert.ok(childRunToken);
    await waitForAssistantStatus(childStart.conversationId, 'ok');

    const parentConversationId = 'resume-parent-terminal-conversation';
    const now = new Date();
    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Resume Parent',
      flowName: 'parent-resume-terminal',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'resume-parent-terminal-execution',
          stepPath: [],
          loopStack: [],
          activeSubflows: [
            activeSubflowState({
              stepPath: [0],
              flowName: 'child-resume-terminal',
              conversationId: childStart.conversationId,
              runToken: childRunToken as string,
              title: 'Resume Parent-Run Finished Child',
            }),
          ],
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    const resumed = await startFlowRun({
      flowName: 'parent-resume-terminal',
      conversationId: parentConversationId,
      resumeStepPath: [],
      source: 'REST',
      chatFactory: () => new SubflowChat(100),
      onOwnershipReady: ({ conversationId, runToken }) => {
        registerPendingConversationCancel({
          conversationId,
          runToken,
        });
      },
    });

    assert.equal(resumed.conversationId, parentConversationId);
    const finalAssistant = await waitForAssistantStatus(
      parentConversationId,
      'stopped',
    );
    assert.equal(finalAssistant?.content, 'Stopped');
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('resumed parent stop clears remembered terminal parallel child tracking before returning stopped', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-resume-terminal-parallel-stop-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-resume-terminal-a',
      steps: [llmStep('child ok')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'child-resume-terminal-b',
      steps: [llmStep('child ok')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-resume-terminal-parallel',
      steps: [
        subflowStep(
          'Run Finished Batch',
          'child-resume-terminal-a',
          'child-resume-terminal-b',
        ),
      ],
    });

    let childRunTokenA: string | undefined;
    let childRunTokenB: string | undefined;
    const childStartA = await startFlowRun({
      flowName: 'child-resume-terminal-a',
      customTitle: 'Resume Parent-Run Finished Batch-child-resume-terminal-a',
      source: 'REST',
      chatFactory: () => new SubflowChat(100),
      onOwnershipReady: ({ runToken }) => {
        childRunTokenA = runToken;
      },
    });
    const childStartB = await startFlowRun({
      flowName: 'child-resume-terminal-b',
      customTitle: 'Resume Parent-Run Finished Batch-child-resume-terminal-b',
      source: 'REST',
      chatFactory: () => new SubflowChat(100),
      onOwnershipReady: ({ runToken }) => {
        childRunTokenB = runToken;
      },
    });
    assert.ok(childRunTokenA);
    assert.ok(childRunTokenB);
    await waitForAssistantStatus(childStartA.conversationId, 'ok');
    await waitForAssistantStatus(childStartB.conversationId, 'ok');

    const parentConversationId = 'resume-parent-terminal-parallel-conversation';
    const now = new Date();
    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Resume Parent',
      flowName: 'parent-resume-terminal-parallel',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'resume-parent-terminal-parallel-execution',
          stepPath: [],
          loopStack: [],
          activeSubflows: [
            activeSubflowState({
              stepPath: [0],
              flowName: 'child-resume-terminal-a',
              conversationId: childStartA.conversationId,
              runToken: childRunTokenA as string,
              title: 'Resume Parent-Run Finished Batch-child-resume-terminal-a',
            }),
            activeSubflowState({
              stepPath: [0],
              flowName: 'child-resume-terminal-b',
              conversationId: childStartB.conversationId,
              runToken: childRunTokenB as string,
              title: 'Resume Parent-Run Finished Batch-child-resume-terminal-b',
            }),
          ],
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    const resumed = await startFlowRun({
      flowName: 'parent-resume-terminal-parallel',
      conversationId: parentConversationId,
      resumeStepPath: [],
      source: 'REST',
      chatFactory: () => new SubflowChat(100),
      onOwnershipReady: ({ conversationId, runToken }) => {
        registerPendingConversationCancel({
          conversationId,
          runToken,
        });
      },
    });

    assert.equal(resumed.conversationId, parentConversationId);
    const finalAssistant = await waitForAssistantStatus(
      parentConversationId,
      'stopped',
    );
    assert.equal(finalAssistant?.content, 'Stopped');

    const parentConversation = memoryConversations.get(parentConversationId);
    assert.ok(parentConversation);
    assert.equal(
      (
        parentConversation.flags as
          | { flow?: { activeSubflows?: unknown } }
          | undefined
      )?.flow?.activeSubflows,
      undefined,
    );
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('resume tolerates stale subflows that have no active child run or terminal result', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-resume-stale-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-stale',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-stale',
      steps: [subflowStep('Run Stale Child', 'child-stale')],
    });

    const childConversationId = 'stale-child-conversation';
    const parentConversationId = 'stale-parent-conversation';
    const now = new Date();

    memoryConversations.set(childConversationId, {
      _id: childConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Stale Child',
      flowName: 'child-stale',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'stale-child-execution',
          stepPath: [],
          loopStack: [],
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Stale Parent',
      flowName: 'parent-stale',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'stale-parent-execution',
          stepPath: [],
          loopStack: [],
          activeSubflows: [
            activeSubflowState({
              stepPath: [0],
              flowName: 'child-stale',
              conversationId: childConversationId,
              runToken: 'stale-child-run-token',
              title: 'Stale Parent-Run Stale Child',
            }),
          ],
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    const resumed = await startFlowRun({
      flowName: 'parent-stale',
      conversationId: parentConversationId,
      resumeStepPath: [],
      source: 'REST',
      chatFactory: () => new SubflowChat(100),
    });

    assert.equal(resumed.conversationId, parentConversationId);
    const finalAssistant = await waitForAssistantStatus(
      parentConversationId,
      'ok',
    );
    assert.match(
      String(finalAssistant?.content ?? ''),
      /best effort: 0 succeeded, 1 failed/u,
    );
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('resume rejects malformed persisted wave progress instead of discarding its jobs', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-malformed-recovery-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-wave-malformed-recovery',
      steps: [
        {
          type: 'subflowWave',
          groups: [
            {
              kind: 'singleton',
              id: 'malformed',
              flowName: 'child-wave-malformed-recovery',
            },
          ],
        },
      ],
    });

    const parentConversationId = 'wave-malformed-recovery-parent';
    const now = new Date();
    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Malformed Wave Recovery Parent',
      flowName: 'parent-wave-malformed-recovery',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'wave-malformed-recovery-execution',
          stepPath: [],
          loopStack: [],
          subflowWaveProgress: {
            stepPath: [0],
            expected: 1,
            running: 1,
            completed: 0,
            failed: 0,
            stopped: 0,
            notApplicable: 0,
            jobs: [
              {
                instanceId: 'malformed:child-wave-malformed-recovery',
                flowName: 'child-wave-malformed-recovery',
                title: '',
                status: 'running',
              },
            ],
            updatedAt: now.toISOString(),
          },
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    await assert.rejects(
      startFlowRun({
        flowName: 'parent-wave-malformed-recovery',
        conversationId: parentConversationId,
        resumeStepPath: [],
        source: 'REST',
        chatFactory: () => new SubflowChat(25),
      }),
      (error: unknown) =>
        (error as { code?: unknown; reason?: unknown }).code ===
          'INVALID_REQUEST' &&
        (error as { reason?: unknown }).reason ===
          'resumeStepPath requires saved flow state',
    );
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('resume rejects malformed persisted child inputs and prior flow values', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-malformed-resume-inputs-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-malformed-resume-inputs',
      steps: [llmStep('should not run')],
    });

    for (const [suffix, malformedFlowState] of [
      [
        'child-input',
        {
          activeSubflows: [
            {
              stepPath: [0],
              flowName: 'child-malformed-input',
              conversationId: 'child-malformed-input-conversation',
              runToken: 'child-malformed-input-token',
              input: { unsupported: undefined },
            },
          ],
        },
      ],
      ['prior-values', { values: { unsupported: undefined } }],
    ] as const) {
      const conversationId = `parent-malformed-resume-${suffix}`;
      const now = new Date();
      memoryConversations.set(conversationId, {
        _id: conversationId,
        provider: 'codex',
        model: 'gpt-6-luna',
        title: `Malformed Resume ${suffix}`,
        flowName: 'parent-malformed-resume-inputs',
        source: 'REST',
        flags: {
          flow: {
            executionId: `malformed-resume-${suffix}-execution`,
            stepPath: [],
            loopStack: [],
            agentConversations: {},
            agentThreads: {},
            ...malformedFlowState,
          },
        },
        lastMessageAt: now,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      } as Conversation);

      await assert.rejects(
        startFlowRun({
          flowName: 'parent-malformed-resume-inputs',
          conversationId,
          resumeStepPath: [],
          source: 'REST',
          chatFactory: () => new SubflowChat(25),
        }),
        (error: unknown) =>
          (error as { code?: unknown; reason?: unknown }).code ===
            'INVALID_REQUEST' &&
          (error as { reason?: unknown }).reason ===
            'resumeStepPath requires saved flow state',
      );
    }
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('restart recovery rejects a stale wave input hash and launches the current child', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-restart-recovery-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-wave-restart',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-wave-restart',
      steps: [
        {
          type: 'subflowWave',
          groups: [
            {
              kind: 'singleton',
              id: 'restart',
              flowName: 'child-wave-restart',
              bindings: { inputValues: { generation: 'current' } },
            },
          ],
        },
      ],
    });

    const childConversationId = 'wave-restart-child-conversation';
    const parentConversationId = 'wave-restart-parent-conversation';
    const now = new Date();
    memoryConversations.set(childConversationId, {
      _id: childConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Restarted Wave Child',
      flowName: 'child-wave-restart',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'wave-restart-child-execution',
          stepPath: [],
          loopStack: [],
          runLifecycle: { status: 'running', updatedAt: now.toISOString() },
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);
    recordMemoryTurn({
      conversationId: childConversationId,
      role: 'assistant',
      content: 'stale terminal assistant result',
      model: 'gpt-6-luna',
      provider: 'codex',
      toolCalls: null,
      status: 'ok',
      source: 'REST',
      createdAt: now,
    });
    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Restarted Wave Parent',
      flowName: 'parent-wave-restart',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'wave-restart-parent-execution',
          stepPath: [],
          loopStack: [],
          restartReconciliation: {
            status: 'interrupted',
            reconciledAt: now.toISOString(),
            resumeStepPath: [],
            interruptedSubflowCount: 1,
            interruptedWaveRunningCount: 1,
          },
          activeSubflows: [
            activeSubflowState({
              stepPath: [0],
              flowName: 'child-wave-restart',
              conversationId: childConversationId,
              runToken: 'interrupted-wave-child-run-token',
              instanceId: 'restart:child-wave-restart',
              inputHash: 'stale-input-hash',
              title: 'Restarted Wave Parent-child-wave-restart',
            }),
          ],
          subflowWaveProgress: {
            stepPath: [0],
            expected: 1,
            running: 1,
            completed: 0,
            failed: 0,
            stopped: 0,
            notApplicable: 0,
            jobs: [
              {
                instanceId: 'restart:child-wave-restart',
                flowName: 'child-wave-restart',
                title: 'Restarted Wave Parent-child-wave-restart',
                status: 'running',
              },
            ],
            updatedAt: now.toISOString(),
          },
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    const resumed = await startFlowRun({
      flowName: 'parent-wave-restart',
      conversationId: parentConversationId,
      resumeStepPath: [],
      source: 'REST',
      chatFactory: () => new SubflowChat(25),
    });

    assert.equal(resumed.conversationId, parentConversationId);
    await waitForAssistantStatus(parentConversationId, 'ok');
    const childConversations = Array.from(memoryConversations.values()).filter(
      (conversation) => conversation.flowName === 'child-wave-restart',
    );
    assert.equal(childConversations.length, 2);
    const recreatedChild = childConversations.find(
      (conversation) => conversation._id !== childConversationId,
    );
    assert(recreatedChild);
    await waitForAssistantStatus(recreatedChild._id, 'ok');
    assert.equal(
      (memoryTurns.get(childConversationId) ?? []).filter(
        (turn) => turn.role === 'assistant' && turn.status === 'ok',
      ).length,
      1,
    );
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('restart recovery re-enters an interrupted later-loop wave with its existing child identity', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-later-loop-restart-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-wave-later-loop-restart',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-wave-later-loop-restart',
      steps: [
        {
          type: 'startLoop',
          maxIterations: 2,
          steps: [
            llmStep('completed decision'),
            {
              type: 'subflowWave',
              groups: [
                {
                  kind: 'singleton',
                  id: 'later-loop-restart',
                  flowName: 'child-wave-later-loop-restart',
                },
              ],
            },
          ],
        },
      ],
    });

    const childConversationId = 'wave-later-loop-restart-child';
    const parentConversationId = 'wave-later-loop-restart-parent';
    const parentExecutionId = 'wave-later-loop-restart-execution';
    const waveInvocationId = JSON.stringify({
      stepPath: [0, 1],
      loopStack: [{ loopStepPath: [0], iteration: 2 }],
    });
    const now = new Date();
    memoryConversations.set(childConversationId, {
      _id: childConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Later Loop Restarted Wave Child',
      flowName: 'child-wave-later-loop-restart',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'wave-later-loop-restart-child-execution',
          stepPath: [],
          loopStack: [],
          runLifecycle: { status: 'running', updatedAt: now.toISOString() },
          agentConversations: {},
          agentThreads: {},
        },
        flowChild: {
          executionId: parentExecutionId,
          instanceId: 'later-loop-restart:child-wave-later-loop-restart',
          waveInvocationId,
          displayName: 'Later Loop Restarted Wave Child',
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);
    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Later Loop Restarted Wave Parent',
      flowName: 'parent-wave-later-loop-restart',
      source: 'REST',
      flags: {
        flow: {
          executionId: parentExecutionId,
          stepPath: [0, 0],
          loopStack: [{ loopStepPath: [0], iteration: 2 }],
          restartReconciliation: {
            status: 'interrupted',
            reconciledAt: now.toISOString(),
            resumeStepPath: [0, 1],
            interruptedSubflowCount: 1,
            interruptedWaveRunningCount: 1,
          },
          activeSubflows: [
            activeSubflowState({
              stepPath: [0, 1],
              flowName: 'child-wave-later-loop-restart',
              conversationId: childConversationId,
              runToken: 'interrupted-later-loop-child-run-token',
              instanceId: 'later-loop-restart:child-wave-later-loop-restart',
              waveInvocationId,
              title: 'Later Loop Restarted Wave Child',
            }),
          ],
          subflowWaveProgress: {
            stepPath: [0, 1],
            expected: 1,
            running: 1,
            completed: 0,
            failed: 0,
            stopped: 0,
            notApplicable: 0,
            jobs: [
              {
                instanceId: 'later-loop-restart:child-wave-later-loop-restart',
                flowName: 'child-wave-later-loop-restart',
                title: 'Later Loop Restarted Wave Child',
                status: 'running',
              },
            ],
            updatedAt: now.toISOString(),
          },
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    const resumed = await startFlowRun({
      flowName: 'parent-wave-later-loop-restart',
      conversationId: parentConversationId,
      resumeStepPath: [0, 1],
      source: 'REST',
      chatFactory: () => new SubflowChat(25),
    });

    assert.equal(resumed.conversationId, parentConversationId);
    await waitForAssistantStatus(parentConversationId, 'ok');
    await waitForAssistantStatus(childConversationId, 'ok');
    assert.equal(
      Array.from(memoryConversations.values()).filter(
        (conversation) =>
          conversation.flowName === 'child-wave-later-loop-restart',
      ).length,
      1,
    );
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('restart recovery reattaches only the matching wave invocation when the parent crashed before persisting it', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-wave-crash-window-recovery-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-wave-crash-window',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-wave-crash-window',
      steps: [
        {
          type: 'subflowWave',
          groups: [
            {
              kind: 'singleton',
              id: 'crash-window',
              flowName: 'child-wave-crash-window',
            },
          ],
        },
      ],
    });

    const childConversationId = 'wave-crash-window-child-conversation';
    const parentConversationId = 'wave-crash-window-parent-conversation';
    const parentExecutionId = 'wave-crash-window-parent-execution';
    const instanceId = 'crash-window:child-wave-crash-window';
    const waveInvocationId = JSON.stringify({ stepPath: [0], loopStack: [] });
    const now = new Date();
    memoryConversations.set(childConversationId, {
      _id: childConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Crash Window Wave Child',
      flowName: 'child-wave-crash-window',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'wave-crash-window-child-execution',
          stepPath: [],
          loopStack: [],
          runLifecycle: { status: 'running', updatedAt: now.toISOString() },
          agentConversations: {},
          agentThreads: {},
        },
        flowChild: {
          executionId: parentExecutionId,
          instanceId,
          waveInvocationId,
          displayName: 'child-wave-crash-window',
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);
    const earlierChildConversationId = 'wave-crash-window-earlier-child';
    const currentChild = memoryConversations.get(childConversationId)!;
    memoryConversations.set(earlierChildConversationId, {
      ...currentChild,
      _id: earlierChildConversationId,
      title: 'Earlier Wave Child',
      flags: {
        ...(currentChild.flags ?? {}),
        flowChild: {
          executionId: parentExecutionId,
          instanceId,
          waveInvocationId: 'earlier-wave-invocation',
          displayName: 'child-wave-crash-window',
        },
      },
    });
    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Crash Window Wave Parent',
      flowName: 'parent-wave-crash-window',
      source: 'REST',
      flags: {
        flow: {
          executionId: parentExecutionId,
          stepPath: [],
          loopStack: [],
          restartReconciliation: {
            status: 'interrupted',
            reconciledAt: now.toISOString(),
            resumeStepPath: [],
            interruptedSubflowCount: 0,
            interruptedWaveRunningCount: 1,
          },
          subflowWaveProgress: {
            stepPath: [0],
            expected: 1,
            running: 1,
            completed: 0,
            failed: 0,
            stopped: 0,
            notApplicable: 0,
            jobs: [
              {
                instanceId,
                flowName: 'child-wave-crash-window',
                title: 'Crash Window Wave Child',
                status: 'running',
              },
            ],
            updatedAt: now.toISOString(),
          },
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    const resumed = await startFlowRun({
      flowName: 'parent-wave-crash-window',
      conversationId: parentConversationId,
      resumeStepPath: [],
      source: 'REST',
      chatFactory: () => new SubflowChat(25),
    });

    assert.equal(resumed.conversationId, parentConversationId);
    await waitForAssistantStatus(parentConversationId, 'ok');
    await waitForAssistantStatus(childConversationId, 'ok');
    assert.equal(
      Array.from(memoryConversations.values()).filter(
        (conversation) => conversation.flowName === 'child-wave-crash-window',
      ).length,
      2,
    );
    assert.equal(memoryTurns.get(earlierChildConversationId)?.length ?? 0, 0);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('resume tolerates stale legacy activeSubflow state that has no active child run or terminal result', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-resume-stale-legacy-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-stale-legacy',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-stale-legacy',
      steps: [subflowStep('Run Stale Child', 'child-stale-legacy')],
    });

    const childConversationId = 'stale-legacy-child-conversation';
    const parentConversationId = 'stale-legacy-parent-conversation';
    const now = new Date();

    memoryConversations.set(childConversationId, {
      _id: childConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Stale Child',
      flowName: 'child-stale-legacy',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'stale-legacy-child-execution',
          stepPath: [],
          loopStack: [],
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Stale Parent',
      flowName: 'parent-stale-legacy',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'stale-legacy-parent-execution',
          stepPath: [],
          loopStack: [],
          activeSubflow: activeSubflowState({
            stepPath: [0],
            flowName: 'child-stale-legacy',
            conversationId: childConversationId,
            runToken: 'stale-legacy-child-run-token',
            title: 'Stale Parent-Run Stale Child',
          }),
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    const resumed = await startFlowRun({
      flowName: 'parent-stale-legacy',
      conversationId: parentConversationId,
      resumeStepPath: [],
      source: 'REST',
      chatFactory: () => new SubflowChat(100),
    });

    assert.equal(resumed.conversationId, parentConversationId);
    const finalAssistant = await waitForAssistantStatus(
      parentConversationId,
      'ok',
    );
    assert.match(
      String(finalAssistant?.content ?? ''),
      /best effort: 0 succeeded, 1 failed/u,
    );
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('resume tolerates stale remembered subflows before launching missing parallel children', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-resume-stale-before-launch-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-stale',
      steps: [llmStep('slow child')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'child-missing',
      steps: [llmStep('child ok')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-stale-parallel',
      steps: [subflowStep('Run Child Batch', 'child-stale', 'child-missing')],
    });

    const childConversationId = 'stale-before-launch-child-conversation';
    const parentConversationId = 'stale-before-launch-parent-conversation';
    const now = new Date();

    memoryConversations.set(childConversationId, {
      _id: childConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Stale Child',
      flowName: 'child-stale',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'stale-before-launch-child-execution',
          stepPath: [],
          loopStack: [],
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Stale Parent',
      flowName: 'parent-stale-parallel',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'stale-before-launch-parent-execution',
          stepPath: [],
          loopStack: [],
          activeSubflows: [
            activeSubflowState({
              stepPath: [0],
              flowName: 'child-stale',
              conversationId: childConversationId,
              runToken: 'stale-before-launch-child-run-token',
              title: 'Stale Parent-Run Child Batch-child-stale',
            }),
          ],
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    const resumed = await startFlowRun({
      flowName: 'parent-stale-parallel',
      conversationId: parentConversationId,
      resumeStepPath: [],
      source: 'REST',
      chatFactory: () => new SubflowChat(100),
    });

    assert.equal(resumed.conversationId, parentConversationId);
    const finalAssistant = await waitForAssistantStatus(
      parentConversationId,
      'ok',
    );
    assert.match(
      String(finalAssistant?.content ?? ''),
      /best effort: 1 succeeded, 1 failed/u,
    );

    const missingChildConversations = Array.from(
      memoryConversations.values(),
    ).filter((conversation) => conversation.flowName === 'child-missing');
    assert.equal(missingChildConversations.length, 1);
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('resumed parent flow uses its persisted conversation title for new subflow titles', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-subflow-persisted-title-'),
  );
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });

  try {
    await writeFlowFile({
      tmpDir,
      flowName: 'child-title',
      steps: [llmStep('child ok')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'parent-title',
      steps: [subflowStep('Run Child', 'child-title')],
    });

    const parentConversationId = 'persisted-title-parent';
    const now = new Date();
    memoryConversations.set(parentConversationId, {
      _id: parentConversationId,
      provider: 'codex',
      model: 'gpt-6-luna',
      title: 'Persisted Parent Title',
      flowName: 'parent-title',
      source: 'REST',
      flags: {
        flow: {
          executionId: 'persisted-title-execution',
          stepPath: [],
          loopStack: [],
          agentConversations: {},
          agentThreads: {},
        },
      },
      lastMessageAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    } as Conversation);

    const resumed = await startFlowRun({
      flowName: 'parent-title',
      conversationId: parentConversationId,
      resumeStepPath: [],
      source: 'REST',
      chatFactory: () => new SubflowChat(100),
    });

    await waitForAssistantStatus(resumed.conversationId, 'ok');
    const childConversation = findChildFlowConversation({
      parentConversationId,
      childFlowName: 'child-title',
    });
    assert.equal(childConversation?.title, 'Persisted Parent Title-Run Child');
  } finally {
    await removeWritableTree(tmpDir);
  }
});

test('review wave pins parent, decisions, and resumed context despite conflicting pointers', async () => {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'flow-review-wave-pinned-context-'),
  );
  const repoDir = path.join(await fs.realpath(tmpDir), 'repo');
  enterTestEnvOverrides({ FLOWS_DIR: tmpDir });
  const executions: string[] = [];
  let checkpoint: Conversation['flags'] | undefined;
  try {
    await initializeCodexReviewRepo(repoDir);
    await fs.copyFile(
      path.join(repoDir, 'planning/0000027-codex-review.md'),
      path.join(repoDir, 'planning/0000060-story.md'),
    );
    await fs.writeFile(
      path.join(repoDir, 'codeInfoStatus/flow-state/current-plan.json'),
      JSON.stringify({
        plan_path: 'planning/0000060-story.md',
        branched_from: 'main',
      }),
    );
    await execFile('git', ['branch', '-m', 'feature/0000060-story'], {
      cwd: repoDir,
    });
    await execFile('git', ['add', '.'], { cwd: repoDir });
    await execFile('git', ['commit', '-m', 'story 60'], { cwd: repoDir });
    const head = (
      await execFile('git', ['rev-parse', 'HEAD'], { cwd: repoDir })
    ).stdout.trim();
    await writeFlowFile({
      tmpDir,
      flowName: 'pinned-review-child',
      steps: [llmStep('review child work')],
    });
    await writeFlowFile({
      tmpDir,
      flowName: 'pinned-review-parent',
      steps: [
        { type: 'prepareReviewTargets', outputKey: 'assigned_snapshot' },
        {
          type: 'startLoop',
          maxIterations: 1,
          steps: [
            {
              type: 'subflowWave',
              reviewWorkspace: { snapshotFrom: 'assigned_snapshot' },
              groups: [
                {
                  kind: 'singleton',
                  id: 'reviewer',
                  flowName: 'pinned-review-child',
                },
              ],
            },
            llmStep('parent review after wave'),
            {
              type: 'break',
              agentType: 'planning_agent',
              identifier: 'planner',
              question: 'Does the assigned batch finish?',
              breakOn: 'yes',
            },
          ],
        },
        llmStep('parent outcome after wave'),
      ],
    });
    const chatFactory = () =>
      new SubflowChat(0, async ({ message }) => {
        executions.push(message);
        if (message.endsWith('review child work')) {
          // Simulate the wrong-story locator that caused Run E's misattribution.
          await fs.writeFile(
            path.join(repoDir, 'codeInfoStatus/flow-state/current-plan.json'),
            JSON.stringify({ plan_path: 'planning/0000065-other.md' }),
          );
          await fs.writeFile(
            path.join(
              repoDir,
              'codeInfoTmp/reviews/0000060-current-review-batch.md',
            ),
            'Story: 0000065\nBatch directory: /wrong-story-65\n',
          );
        }
        if (message.endsWith('parent review after wave') && !checkpoint) {
          const parent = Array.from(memoryConversations.values()).find(
            (entry) => entry.flowName === 'pinned-review-parent',
          );
          assert.ok(parent);
          checkpoint = structuredClone(parent.flags);
        }
      });
    const result = await startFlowRun({
      flowName: 'pinned-review-parent',
      source: 'REST',
      working_folder: repoDir,
      input: {
        review_batch: { story_id: '0000065', plan_path: '/wrong-story-65' },
      },
      chatFactory,
      listIngestedRepositories: async () => ({
        repos: [buildRepoEntry(repoDir)],
        lockedModelId: null,
      }),
    });
    await waitFor(() => !getActiveRunOwnership(result.conversationId));
    assert.equal((await getFlowRunStatus(result.conversationId))?.status, 'ok');
    assert.ok(checkpoint);
    const savedFlow = (
      checkpoint as {
        flow: {
          values: { assigned_snapshot: { review_wave_id: string } };
          subflowWaveProgress: { stepPath: number[] };
          stepPath: number[];
        };
      }
    ).flow;
    assert.deepEqual(savedFlow.subflowWaveProgress.stepPath, [1, 0]);
    assert.deepEqual(savedFlow.stepPath, [1, 0]);
    const batchRoot = path.join(
      repoDir,
      'codeInfoTmp/reviews/0000060-standalone-review-pass/batches',
      `${savedFlow.values.assigned_snapshot.review_wave_id}--head-${head.slice(0, 12)}`,
    );
    const assertParentContexts = (messages: string[]) => {
      assert.equal(messages.length, 3);
      for (const message of messages) {
        assert.match(message, /# Scheduler-assigned review batch/u);
        assert.match(message, /"story_id": "0000060"/u);
        assert.ok(
          message.includes(
            JSON.stringify(path.join(repoDir, 'planning/0000060-story.md')),
          ),
        );
        assert.ok(message.includes(JSON.stringify(batchRoot)));
        assert.ok(message.includes(JSON.stringify(head)));
        assert.doesNotMatch(message, /0000065|wrong-story-65/u);
      }
    };
    const childMessages = executions.filter((message) =>
      message.endsWith('review child work'),
    );
    assert.equal(childMessages.length, 1);
    assert.match(childMessages[0], /# Scheduler-assigned review job/u);
    assert.match(childMessages[0], /# Scheduler-assigned review batch/u);
    assert.ok(childMessages[0].includes(JSON.stringify(batchRoot)));
    assertParentContexts(
      executions.filter((message) => !message.endsWith('review child work')),
    );

    // Restore the actual persisted post-wave checkpoint, as after a server restart.
    // Both mutable pointers are now wrong; resume must use values and the recorded wave.
    const parent = memoryConversations.get(result.conversationId)!;
    parent.flags = checkpoint;
    executions.length = 0;
    await startFlowRun({
      flowName: 'pinned-review-parent',
      conversationId: result.conversationId,
      resumeStepPath: savedFlow.stepPath,
      source: 'REST',
      working_folder: repoDir,
      chatFactory,
      listIngestedRepositories: async () => ({
        repos: [buildRepoEntry(repoDir)],
        lockedModelId: null,
      }),
    });
    await waitFor(() => !getActiveRunOwnership(result.conversationId));
    assert.equal((await getFlowRunStatus(result.conversationId))?.status, 'ok');
    assertParentContexts(executions);
    assert.equal(
      Array.from(memoryConversations.values()).filter(
        (entry) => entry.flowName === 'pinned-review-child',
      ).length,
      1,
      'resume must not relaunch the reviewer',
    );
    // A lost snapshot must be reported, not replaced by the stale input batch.
    const unavailableCheckpoint = structuredClone(checkpoint) as {
      flow: { values: FlowJsonObject };
    };
    unavailableCheckpoint.flow.values = {};
    memoryConversations.get(result.conversationId)!.flags =
      unavailableCheckpoint;
    executions.length = 0;
    await startFlowRun({
      flowName: 'pinned-review-parent',
      conversationId: result.conversationId,
      resumeStepPath: savedFlow.stepPath,
      source: 'REST',
      working_folder: repoDir,
      chatFactory,
      listIngestedRepositories: async () => ({
        repos: [buildRepoEntry(repoDir)],
        lockedModelId: null,
      }),
    });
    await waitFor(() => !getActiveRunOwnership(result.conversationId));
    assert.equal((await getFlowRunStatus(result.conversationId))?.status, 'ok');
    assert.equal(executions.length, 3);
    for (const message of executions) {
      assert.match(message, /"status": "unavailable"/u);
      assert.match(message, /Do not look up or write another batch or plan/u);
      assert.doesNotMatch(message, /0000065|wrong-story-65/u);
    }
  } finally {
    await removeWritableTree(tmpDir);
  }
});
