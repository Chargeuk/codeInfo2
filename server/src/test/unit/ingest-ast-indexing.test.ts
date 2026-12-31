import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach, mock } from 'node:test';
import type { LMStudioClient } from '@lmstudio/sdk';
import { ChromaClient } from 'chromadb';
import mongoose from 'mongoose';
import {
  __resetAstParserLogStateForTest,
  __setParseAstSourceForTest,
} from '../../ast/parser.js';
import type {
  AstParseResult,
  AstParseSuccess,
  ParseAstSourceInput,
} from '../../ast/types.js';
import { resetCollectionsForTests } from '../../ingest/chromaClient.js';
import { hashFile } from '../../ingest/hashing.js';
import {
  __resetIngestJobsForTest,
  __setBeforeTerminalStatusPublishHookForTest,
  __setQueueRequestIdForRunForTest,
  __setQueueRuntimeOpsForTest,
  __setRunSchedulerForTest,
  __waitForIngestRuntimeIdleForTest,
  cancelRun,
  getStatus,
  startIngest,
  waitForTerminalIngestStatus,
} from '../../ingest/ingestJob.js';
import { release } from '../../ingest/lock.js';
import { query, resetStore } from '../../logStore.js';
import { waitForAstBuildCleanupForTest } from '../../mongo/astBuild.js';
import { AstCoverageModel } from '../../mongo/astCoverage.js';
import { AstEdgeModel } from '../../mongo/astEdge.js';
import { AstModuleImportModel } from '../../mongo/astModuleImport.js';
import { AstReferenceModel } from '../../mongo/astReference.js';
import { AstSymbolModel } from '../../mongo/astSymbol.js';
import { IngestFileModel } from '../../mongo/ingestFile.js';
import { listIngestFilesByRoot } from '../../mongo/repo.js';
import { resolveConfiguredTestTimeoutMs } from '../support/testTimeouts.js';
const ORIGINAL_ENV = process.env.NODE_ENV;
const ORIGINAL_READY_STATE = mongoose.connection.readyState;
const baseAstResult: AstParseSuccess = {
  status: 'ok' as const,
  language: 'typescript' as const,
  symbols: [],
  edges: [],
  references: [],
  imports: [],
};
let mongoMocks: ReturnType<typeof setupMongoMocks>;
let chromaMocks: ReturnType<typeof setupChromaMocks>;
const createTempRepo = async (files: Record<string, string>) => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'codeinfo2-ingest-ast-'),
  );
  await fs.mkdir(path.join(root, '.git'));
  await Promise.all(
    Object.entries(files).map(async ([relPath, contents]) => {
      const fullPath = path.join(root, relPath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, contents, 'utf8');
    }),
  );
  setScopedTestEnvValue(
    'CODEINFO_INGEST_TEST_GIT_PATHS',
    Object.keys(files).join(','),
  );
  return {
    root,
    cleanup: async () => {
      await fs.rm(root, { recursive: true, force: true });
    },
  };
};
const waitForTerminal = async (runId: string) => {
  const terminal = await waitForTerminalIngestStatus(runId, {
    timeoutMs: resolveConfiguredTestTimeoutMs(5000),
    pollMs: 10,
  });
  if (terminal.reason === 'terminal' && terminal.status) {
    return terminal.status;
  }
  throw new Error(`Timed out waiting for ingest ${runId}`);
};
function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}
const buildDeps = (options?: {
  modelError?: Error;
  blockOnAbort?: boolean;
  onEmbedStart?: () => void;
}) => {
  let embedCalls = 0;
  let modelCalls = 0;
  const embeddingModel = {
    embed: async (
      _text?: string,
      embedOptions?: {
        signal?: AbortSignal;
      },
    ) => {
      embedCalls += 1;
      options?.onEmbedStart?.();
      if (options?.modelError) {
        throw options.modelError;
      }
      if (options?.blockOnAbort) {
        return await new Promise<{
          embedding: number[];
        }>((_resolve, reject) => {
          const abortError = new Error('aborted');
          abortError.name = 'AbortError';
          if (embedOptions?.signal?.aborted) {
            reject(abortError);
            return;
          }
          embedOptions?.signal?.addEventListener(
            'abort',
            () => reject(abortError),
            {
              once: true,
            },
          );
        });
      }
      return { embedding: [0.1, 0.2, 0.3] };
    },
    getContextLength: async () => 256,
    countTokens: async (text: string) =>
      text.split(/\s+/).filter(Boolean).length,
  };
  return {
    baseUrl: 'http://lmstudio.local',
    lmClientFactory: () =>
      ({
        embedding: {
          model: async () => {
            modelCalls += 1;
            return embeddingModel;
          },
        },
      }) as unknown as LMStudioClient,
    getEmbedCalls: () => embedCalls,
    getModelCalls: () => modelCalls,
  };
};
const mockParseAstSource = (
  impl: (
    input: ParseAstSourceInput,
  ) => Promise<AstParseResult> | AstParseResult = async () => baseAstResult,
) => {
  const calls: Array<{
    arguments: [ParseAstSourceInput, unknown?];
  }> = [];
  const wrapper = async (input: ParseAstSourceInput, options?: unknown) => {
    calls.push({ arguments: [input, options] });
    return impl(input);
  };
  __setParseAstSourceForTest(wrapper);
  return { mock: { calls } };
};
const setupChromaMocks = () => {
  const vectors = {
    metadata: { lockedModelId: null as string | null },
    add: async () => {},
    get: async () => ({ embeddings: [[0.1, 0.2, 0.3]] }),
    delete: async () => {},
    modify: async ({ metadata }: { metadata?: Record<string, unknown> }) => {
      vectors.metadata = {
        ...(vectors.metadata ?? {}),
        ...(metadata ?? {}),
      } as {
        lockedModelId: string | null;
      };
    },
    count: async () => 0,
  };
  const roots = {
    get: async () => ({ embeddings: [[0.1, 0.2, 0.3]] }),
    add: async () => {},
    update: mock.fn<
      (params: {
        ids: string[];
        metadatas: Record<string, unknown>[];
      }) => Promise<void>
    >(async () => {}),
    delete: async () => {},
  };
  mock.method(
    ChromaClient.prototype,
    'getOrCreateCollection',
    async (opts: { name?: string }) => {
      if (opts.name === 'ingest_roots') return roots as never;
      return vectors as never;
    },
  );
  mock.method(ChromaClient.prototype, 'deleteCollection', async () => {});
  return { vectors, roots };
};
type AstBulkOperation = {
  updateOne: {
    filter: Record<string, unknown> & { root: string };
    update: { $set?: Record<string, unknown> };
  };
};

type CoverageUpdate = {
  $set?: Record<string, unknown>;
  $setOnInsert?: Record<string, unknown>;
  $unset?: Record<string, unknown>;
  $addToSet?: { retiredStorageRoots: string };
  $pull?: { retiredStorageRoots: string };
};

type StoredCoverage = Record<string, unknown> & {
  retiredStorageRoots?: string[];
};

const setupMongoMocks = () => {
  let ingestRows: Array<{ relPath: string; fileHash: string }> = [];
  const coverageRows = new Map<string, StoredCoverage>();
  const astCoveragePublication = mock.fn<
    (filter: Record<string, unknown>, update: CoverageUpdate) => Promise<void>
  >(async () => {});
  const coverageFindOne = mock.fn(({ root }: { root: string }) => ({
    lean: () => ({ exec: async () => coverageRows.get(root) ?? null }),
  }));
  mock.method(AstCoverageModel, 'findOne', coverageFindOne);
  mock.method(
    AstCoverageModel,
    'updateOne',
    (
      filter: Record<string, unknown> & { root: string },
      update: CoverageUpdate,
    ) => ({
      exec: async () => {
        if (update.$set?.activeStorageRoot)
          await astCoveragePublication(filter, update);
        const current = coverageRows.get(filter.root);
        const next: StoredCoverage = {
          ...(!current ? update.$setOnInsert : current),
          ...update.$set,
        };
        for (const field of Object.keys(update.$unset ?? {}))
          delete next[field];
        if (update.$addToSet) {
          next.retiredStorageRoots = [
            ...new Set([
              ...(next.retiredStorageRoots ?? []),
              update.$addToSet.retiredStorageRoots,
            ]),
          ];
        }
        if (update.$pull) {
          next.retiredStorageRoots = next.retiredStorageRoots?.filter(
            (root) => root !== update.$pull?.retiredStorageRoots,
          );
        }
        coverageRows.set(filter.root, next);
        return {
          acknowledged: true,
          matchedCount: current ? 1 : 0,
          upsertedCount: current ? 0 : 1,
        };
      },
    }),
  );
  const setupAstModel = (
    model:
      | typeof AstSymbolModel
      | typeof AstEdgeModel
      | typeof AstReferenceModel
      | typeof AstModuleImportModel,
  ) => {
    const rowsByRoot = new Map<string, Map<string, Record<string, unknown>>>();
    const writeRows = async (operations: AstBulkOperation[]) => {
      for (const {
        updateOne: { filter, update },
      } of operations) {
        const rows = rowsByRoot.get(filter.root) ?? new Map();
        rows.set(JSON.stringify(filter), { ...filter, ...update.$set });
        rowsByRoot.set(filter.root, rows);
      }
      return {
        acknowledged: true,
        matchedCount: 0,
        upsertedCount: operations.length,
      };
    };
    const bulkWrite = mock.fn(writeRows);
    const deleteMany = mock.fn(
      ({ root, _id }: { root: string; _id: { $in: string[] } }) => ({
        exec: async () => {
          for (const id of _id.$in) rowsByRoot.get(root)?.delete(id);
          return { acknowledged: true, deletedCount: _id.$in.length };
        },
      }),
    );
    mock.method(model, 'bulkWrite', bulkWrite);
    mock.method(model, 'deleteMany', deleteMany);
    mock.method(model, 'find', ({ root }: { root: string }) => ({
      select: () => ({
        limit: (limit: number) => ({
          lean: () => ({
            exec: async () =>
              [...(rowsByRoot.get(root)?.keys() ?? [])]
                .slice(0, limit)
                .map((_id) => ({ _id })),
          }),
        }),
      }),
    }));
    return { bulkWrite, deleteMany, rowsByRoot, writeRows };
  };
  const astSymbols = setupAstModel(AstSymbolModel);
  const astEdges = setupAstModel(AstEdgeModel);
  const astReferences = setupAstModel(AstReferenceModel);
  const astModuleImports = setupAstModel(AstModuleImportModel);
  mock.method(
    IngestFileModel,
    'bulkWrite',
    mock.fn(
      async (
        operations: Array<{
          updateOne: {
            filter: { relPath: string };
            update: { $set: { fileHash: string } };
          };
        }>,
      ) => {
        const rows = new Map(
          ingestRows.map(({ relPath, fileHash }) => [relPath, fileHash]),
        );
        for (const {
          updateOne: { filter, update },
        } of operations)
          rows.set(filter.relPath, update.$set.fileHash);
        ingestRows = Array.from(rows, ([relPath, fileHash]) => ({
          relPath,
          fileHash,
        }));
        return { upsertedCount: operations.length, matchedCount: 0 };
      },
    ),
  );
  mock.method(
    IngestFileModel,
    'deleteMany',
    mock.fn(({ relPath }: { relPath?: { $in: string[] } }) => ({
      exec: async () => {
        const before = ingestRows.length;
        ingestRows = relPath
          ? ingestRows.filter((row) => !relPath.$in.includes(row.relPath))
          : [];
        return { acknowledged: true, deletedCount: before - ingestRows.length };
      },
    })),
  );
  mock.method(IngestFileModel, 'find', () => ({
    select: () => ({ lean: () => ({ exec: async () => ingestRows }) }),
  }));
  return {
    astSymbols,
    astEdges,
    astReferences,
    astModuleImports,
    astSymbolsBulkWrite: astSymbols.bulkWrite,
    astSymbolsDeleteMany: astSymbols.deleteMany,
    astEdgesBulkWrite: astEdges.bulkWrite,
    astEdgesDeleteMany: astEdges.deleteMany,
    astReferencesDeleteMany: astReferences.deleteMany,
    astModuleImportsDeleteMany: astModuleImports.deleteMany,
    astCoveragePublication,
    coverageRows,
    coverageFindOne,
    setIngestFileRows: (rows: Array<{ relPath: string; fileHash: string }>) => {
      ingestRows = rows;
    },
  };
};
beforeEach(() => {
  setScopedTestEnvValue('NODE_ENV', 'test');
  resetStore();
  __resetAstParserLogStateForTest();
  __resetIngestJobsForTest();
  release();
  mock.restoreAll();
  mock.reset();
  resetCollectionsForTests();
  chromaMocks = setupChromaMocks();
  mongoMocks = setupMongoMocks();
  __setQueueRuntimeOpsForTest({
    findOldestCleanupBlockedQueueRequest: async () => null,
    promoteOldestWaitingQueueRequest: async () => null,
  });
  __setParseAstSourceForTest();
  (
    mongoose.connection as unknown as {
      readyState: number;
    }
  ).readyState = 1;
});
afterEach(async () => {
  await __waitForIngestRuntimeIdleForTest();
  await waitForAstBuildCleanupForTest();
  mock.restoreAll();
  mock.reset();
  __resetIngestJobsForTest();
  release();
  resetStore();
  resetCollectionsForTests();
  __setParseAstSourceForTest();
  if (ORIGINAL_ENV === undefined) {
    clearScopedTestEnvValue('NODE_ENV');
  } else {
    setScopedTestEnvValue('NODE_ENV', ORIGINAL_ENV);
  }
  if (ORIGINAL_READY_STATE === undefined) {
    delete (
      mongoose.connection as {
        readyState?: number;
      }
    ).readyState;
  } else {
    (
      mongoose.connection as unknown as {
        readyState: number;
      }
    ).readyState = ORIGINAL_READY_STATE;
  }
  clearScopedTestEnvValue('CODEINFO_INGEST_TEST_GIT_PATHS');
});
test('ingest tracks supported AST file count', async () => {
  const repoMocks = mongoMocks;
  mockParseAstSource();
  const { root, cleanup } = await createTempRepo({
    'src/a.ts': 'export const a = 1;\n',
    'src/b.tsx': 'export const b = 2;\n',
    'src/c.js': 'export const c = 3;\n',
    'src/d.jsx': 'export const d = 4;\n',
    'docs/readme.md': 'Hello',
  });
  try {
    const runId = await startIngest(
      {
        path: root,
        name: 'repo',
        model: 'embed-model',
      },
      buildDeps(),
    );
    await waitForTerminal(runId);
    const coverageCall = repoMocks.astCoveragePublication.mock.calls.at(-1) as
      | {
          arguments: [
            unknown,
            {
              $set: Record<string, unknown>;
            },
          ];
        }
      | undefined;
    if (!coverageCall) throw new Error('Expected coverage upsert');
    const coverage = coverageCall.arguments[1].$set as {
      supportedFileCount: number;
      skippedFileCount: number;
      failedFileCount: number;
    };
    assert.equal(coverage.supportedFileCount, 4);
    assert.equal(coverage.skippedFileCount, 1);
    assert.equal(coverage.failedFileCount, 0);
  } finally {
    await cleanup();
  }
});
test('ingest counts new language extensions as supported', async () => {
  const repoMocks = mongoMocks;
  mockParseAstSource();
  const { root, cleanup } = await createTempRepo({
    'python/sample.py': 'print("hi")\n',
    'csharp/sample.cs': 'class Greeter { void Run() {} }\n',
    'rust/sample.rs': 'fn greet() { let name = "hi"; }\n',
    'cpp/sample.cpp': 'int greet() { return 0; }\n',
    'cpp/sample.h': 'int greet();\n',
    'docs/readme.md': 'Hello',
  });
  try {
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model' },
      buildDeps(),
    );
    await waitForTerminal(runId);
    const coverageCall = repoMocks.astCoveragePublication.mock.calls.at(-1) as
      | {
          arguments: [
            unknown,
            {
              $set: Record<string, unknown>;
            },
          ];
        }
      | undefined;
    if (!coverageCall) throw new Error('Expected coverage upsert');
    const coverage = coverageCall.arguments[1].$set as {
      supportedFileCount: number;
      skippedFileCount: number;
      failedFileCount: number;
    };
    assert.equal(coverage.supportedFileCount, 5);
    assert.equal(coverage.skippedFileCount, 1);
    assert.equal(coverage.failedFileCount, 0);
  } finally {
    await cleanup();
  }
});
test('ingest logs unsupported extension skips with reason', async () => {
  const originalIncludes = process.env.CODEINFO_INGEST_INCLUDE;
  setScopedTestEnvValue('CODEINFO_INGEST_INCLUDE', 'pyw');
  mockParseAstSource();
  const { root, cleanup } = await createTempRepo({
    'python/unsupported.pyw': 'print("hi")',
  });
  try {
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model' },
      buildDeps(),
    );
    await waitForTerminal(runId);
    const warnings = query({ level: ['warn'], text: 'unsupported language' });
    assert.ok(warnings.length > 0);
    const context = warnings[0]?.context as
      | {
          skippedFileCount?: number;
          root?: string;
          skippedExtensions?: string[];
          reason?: string;
        }
      | undefined;
    assert.equal(context?.skippedFileCount, 1);
    assert.equal(context?.root, root);
    assert.deepEqual(context?.skippedExtensions, ['pyw']);
    assert.equal(context?.reason, 'unsupported_language');
  } finally {
    await cleanup();
    if (originalIncludes === undefined) {
      clearScopedTestEnvValue('CODEINFO_INGEST_INCLUDE');
    } else {
      setScopedTestEnvValue('CODEINFO_INGEST_INCLUDE', originalIncludes);
    }
  }
});
test('reembed still attempts AST parsing for new languages', async () => {
  const parseMock = mockParseAstSource();
  const { root, cleanup } = await createTempRepo({
    'python/sample.py': 'print("hi")\n',
    'csharp/sample.cs': 'class Greeter { void Run() {} }\n',
    'rust/sample.rs': 'fn greet() { let name = "hi"; }\n',
    'cpp/sample.cpp': 'int greet() { return 0; }\n',
    'cpp/sample.h': 'int greet();\n',
  });
  try {
    const rows = await Promise.all(
      [
        'python/sample.py',
        'csharp/sample.cs',
        'rust/sample.rs',
        'cpp/sample.cpp',
        'cpp/sample.h',
      ].map(async (relPath) => ({
        relPath,
        fileHash: `old-${relPath}`,
      })),
    );
    mongoMocks.setIngestFileRows(rows);
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      buildDeps(),
    );
    await waitForTerminal(runId);
    const parsedRelPaths = parseMock.mock.calls.map(
      (call) => call.arguments[0].relPath,
    );
    assert.equal(parsedRelPaths.length, 5);
    assert.deepEqual(
      new Set(parsedRelPaths),
      new Set(rows.map((row) => row.relPath)),
    );
  } finally {
    await cleanup();
  }
});
test('ingest does not log missing queries for new languages', async () => {
  const { root, cleanup } = await createTempRepo({
    'python/sample.py': 'print("hi")\n',
    'csharp/sample.cs': 'class Greeter { void Run() {} }\n',
    'rust/sample.rs': 'fn greet() { let name = "hi"; }\n',
    'cpp/sample.cpp': 'int greet() { return 0; }\n',
  });
  try {
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model' },
      buildDeps(),
    );
    await waitForTerminal(runId);
    const entries = query({ text: 'DEV-0000032:T4:ast-queries-missing' });
    assert.equal(entries.length, 0);
  } finally {
    await cleanup();
  }
});
test('ingest persists new AST edge types', async () => {
  const repoMocks = mongoMocks;
  mockParseAstSource(async (input: ParseAstSourceInput) => ({
    ...baseAstResult,
    edges: [
      {
        root: input.root,
        relPath: input.relPath,
        fileHash: input.fileHash,
        fromSymbolId: 'from-extends',
        toSymbolId: 'to-extends',
        type: 'EXTENDS',
      },
      {
        root: input.root,
        relPath: input.relPath,
        fileHash: input.fileHash,
        fromSymbolId: 'from-implements',
        toSymbolId: 'to-implements',
        type: 'IMPLEMENTS',
      },
      {
        root: input.root,
        relPath: input.relPath,
        fileHash: input.fileHash,
        fromSymbolId: 'from-ref',
        toSymbolId: 'to-ref',
        type: 'REFERENCES_TYPE',
      },
    ],
  }));
  const { root, cleanup } = await createTempRepo({
    'src/edges.ts': 'export class EdgeCase {}\n',
  });
  try {
    const runId = await startIngest(
      {
        path: root,
        name: 'repo',
        model: 'embed-model',
      },
      buildDeps(),
    );
    await waitForTerminal(runId);
    const bulkCall = repoMocks.astEdgesBulkWrite.mock.calls.at(-1) as
      | {
          arguments: [
            Array<{
              updateOne: {
                filter: {
                  type: string;
                };
              };
            }>,
          ];
        }
      | undefined;
    if (!bulkCall) throw new Error('Expected edge upsert');
    const types = bulkCall.arguments[0].map(
      (operation) => operation.updateOne.filter.type,
    );
    assert.deepEqual(
      new Set(types),
      new Set(['EXTENDS', 'IMPLEMENTS', 'REFERENCES_TYPE']),
    );
  } finally {
    await cleanup();
  }
});
test('ingest logs unsupported-language skips', async () => {
  mockParseAstSource();
  const { root, cleanup } = await createTempRepo({
    'docs/readme.md': 'Hello',
    'src/script.py': 'print("hi")',
  });
  try {
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model' },
      buildDeps(),
    );
    await waitForTerminal(runId);
    const warnings = query({ level: ['warn'], text: 'unsupported language' });
    assert.ok(warnings.length > 0);
    const context = warnings[0]?.context as
      | {
          skippedFileCount?: number;
          root?: string;
          skippedExtensions?: string[];
        }
      | undefined;
    assert.equal(context?.skippedFileCount, 1);
    assert.equal(context?.root, root);
    assert.deepEqual(context?.skippedExtensions, ['md']);
  } finally {
    await cleanup();
  }
});
test('ingest increments failed count for parse failures', async () => {
  const repoMocks = mongoMocks;
  mockParseAstSource(async () => ({
    status: 'failed' as const,
    language: 'typescript' as const,
    error: 'parse error',
  }));
  const { root, cleanup } = await createTempRepo({
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': 'export const b = 2;\n',
  });
  try {
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model' },
      buildDeps(),
    );
    await waitForTerminal(runId);
    const coverageCall = repoMocks.astCoveragePublication.mock.calls.at(-1) as
      | {
          arguments: [
            unknown,
            {
              $set: Record<string, unknown>;
            },
          ];
        }
      | undefined;
    if (!coverageCall) throw new Error('Expected coverage upsert');
    const coverage = coverageCall.arguments[1].$set as {
      failedFileCount: number;
    };
    assert.equal(coverage.failedFileCount, 2);
  } finally {
    await cleanup();
  }
});
test('full rebuild parse failures remove the failed file from the published replacement', async () => {
  const repoMocks = mongoMocks;
  const { root, cleanup } = await createTempRepo({
    'src/a.ts': 'export const a = 1;\n',
  });
  try {
    const fileHash = await hashFile(path.join(root, 'src/a.ts'));
    repoMocks.setIngestFileRows([{ relPath: 'src/a.ts', fileHash }]);
    repoMocks.coverageRows.set(root, { supportedFileCount: 1 });
    repoMocks.astSymbols.rowsByRoot.set(
      root,
      new Map([['legacy-symbol', { relPath: 'src/a.ts' }]]),
    );
    mockParseAstSource(async () => ({
      status: 'failed' as const,
      language: 'typescript' as const,
      error: 'parse error',
    }));
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model' },
      buildDeps(),
    );
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'completed');
    const published = repoMocks.coverageRows.get(root);
    assert.equal(published?.failedFileCount, 1);
    assert.equal(typeof published?.activeStorageRoot, 'string');
    assert.equal(
      repoMocks.astSymbols.rowsByRoot.get(String(published?.activeStorageRoot))
        ?.size ?? 0,
      0,
    );
    assert.deepEqual(
      repoMocks.astSymbolsDeleteMany.mock.calls[0]?.arguments[0],
      {
        root,
        _id: { $in: ['legacy-symbol'] },
      },
    );
  } finally {
    await cleanup();
  }
});
test('ingest dry-run parses without writes', async () => {
  const repoMocks = mongoMocks;
  const parseMock = mockParseAstSource();
  const { root, cleanup } = await createTempRepo({
    'src/a.ts': 'export const a = 1;\n',
  });
  try {
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', dryRun: true },
      buildDeps(),
    );
    await waitForTerminal(runId);
    assert.equal(parseMock.mock.calls.length, 1);
    assert.equal(repoMocks.astSymbolsBulkWrite.mock.calls.length, 0);
    assert.equal(repoMocks.astCoveragePublication.mock.calls.length, 0);
  } finally {
    await cleanup();
  }
});
test('ingest cancellation stops AST writes', async () => {
  const repoMocks = mongoMocks;
  let releaseParse!: () => void;
  let signalParseStart!: () => void;
  const parseStart = new Promise<void>((resolve) => {
    signalParseStart = resolve;
  });
  const parseGate = new Promise<void>((resolve) => {
    releaseParse = resolve;
  });
  const parseMock = mockParseAstSource(async () => {
    signalParseStart();
    await parseGate;
    return baseAstResult;
  });
  const { root, cleanup } = await createTempRepo({
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': 'export const b = 2;\n',
  });
  try {
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model' },
      buildDeps(),
    );
    await parseStart;
    const cancellation = cancelRun(runId);
    releaseParse();
    await cancellation;
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'cancelled');
    assert.equal(parseMock.mock.calls.length, 1);
    assert.equal(repoMocks.astSymbolsBulkWrite.mock.calls.length, 0);
  } finally {
    releaseParse();
    await cleanup();
  }
});
test('mongo disconnect skips AST writes with warning', async () => {
  const repoMocks = mongoMocks;
  mockParseAstSource();
  (
    mongoose.connection as unknown as {
      readyState: number;
    }
  ).readyState = 0;
  const { root, cleanup } = await createTempRepo({
    'src/a.ts': 'export const a = 1;\n',
  });
  try {
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model' },
      buildDeps(),
    );
    await waitForTerminal(runId);
    const warnings = query({ level: ['warn'], text: 'MongoDB is unavailable' });
    assert.ok(warnings.length > 0);
    assert.equal(repoMocks.astSymbolsBulkWrite.mock.calls.length, 0);
  } finally {
    await cleanup();
  }
});

// Exercise orchestration with an in-memory transaction; Mongo transaction semantics
// are covered separately by the integration tests.
function setupIncrementalAstMocks(root: string, previousPaths: string[]) {
  const activeRoot = `ast-build:${createHash('sha256').update(root).digest('hex')}:00000000-0000-4000-8000-000000000001`;
  const dbDescriptor = Object.getOwnPropertyDescriptor(
    mongoose.connection,
    'db',
  );
  Object.defineProperty(mongoose.connection, 'db', {
    configurable: true,
    value: {
      admin: () => ({
        command: async () => ({
          setName: 'test',
          logicalSessionTimeoutMinutes: 30,
          maxWireVersion: 7,
        }),
      }),
    },
  });
  mock.method(mongoose.connection, 'transaction', (async (
    fn: (session: object) => Promise<unknown>,
  ) => fn({})) as never);
  mongoMocks.coverageRows.set(root, {
    activeStorageRoot: activeRoot,
    privateBuildOnly: false,
    rebuildRequired: false,
    lastIndexedAt: new Date(),
    supportedFileCount: previousPaths.length,
    skippedFileCount: 0,
    failedFileCount: 0,
  });
  const kinds = [
    [AstSymbolModel, mongoMocks.astSymbols],
    [AstEdgeModel, mongoMocks.astEdges],
    [AstReferenceModel, mongoMocks.astReferences],
    [AstModuleImportModel, mongoMocks.astModuleImports],
  ] as const;
  mongoMocks.astSymbols.rowsByRoot.set(
    activeRoot,
    new Map(
      previousPaths.map((relPath) => [
        `module:${relPath}`,
        { relPath, kind: 'Module', name: relPath },
      ]),
    ),
  );
  for (const [model, store] of kinds) {
    const originalFind = model.find.bind(model) as unknown as (filter: {
      root: string;
    }) => unknown;
    const originalDelete = model.deleteMany.bind(model);
    type Filter = {
      root: string;
      relPath?: { $in?: string[]; $nin?: string[] };
      kind?: string;
    };
    const matching = (filter: Filter) =>
      [...(store.rowsByRoot.get(filter.root)?.entries() ?? [])].filter(
        ([, row]) =>
          (!filter.relPath?.$in ||
            filter.relPath.$in.includes(String(row.relPath))) &&
          (!filter.relPath?.$nin ||
            !filter.relPath.$nin.includes(String(row.relPath))) &&
          (!filter.kind ||
            (row.kind === filter.kind && row.name === row.relPath)),
      );
    mock.method(model, 'find', ((filter: Filter) =>
      filter.kind
        ? {
            select: () => ({
              limit: () => ({
                lean: () => ({
                  exec: async () => matching(filter).map(([, row]) => row),
                }),
              }),
            }),
          }
        : originalFind(filter)) as never);
    mock.method(model, 'countDocuments', ((filter: Filter) => {
      const query = {
        session: () => query,
        limit: () => query,
        exec: async () => matching(filter).length,
      };
      return query;
    }) as never);
    mock.method(model, 'exists', ((filter: Filter) => ({
      session: () => ({
        exec: async () => (matching(filter).length ? { _id: 'found' } : null),
      }),
    })) as never);
    mock.method(model, 'deleteMany', ((filter: Filter) => {
      if (!filter.relPath) return originalDelete(filter as never);
      return {
        exec: async () => {
          const rows = matching(filter);
          for (const [id] of rows)
            store.rowsByRoot.get(filter.root)?.delete(id);
          return { acknowledged: true, deletedCount: rows.length };
        },
      };
    }) as never);
    mock.method(model, 'updateMany', ((
      filter: Filter,
      update: { $set: { root: string } },
    ) => ({
      exec: async () => {
        const rows = matching(filter);
        const destination = store.rowsByRoot.get(update.$set.root) ?? new Map();
        for (const [id, row] of rows) {
          store.rowsByRoot.get(filter.root)?.delete(id);
          destination.set(id, { ...row, root: update.$set.root });
        }
        store.rowsByRoot.set(update.$set.root, destination);
        return {
          acknowledged: true,
          matchedCount: rows.length,
          modifiedCount: rows.length,
        };
      },
    })) as never);
  }
  return {
    activeRoot,
    restore: async () => {
      await waitForAstBuildCleanupForTest();
      if (dbDescriptor)
        Object.defineProperty(mongoose.connection, 'db', dbDescriptor);
      else Reflect.deleteProperty(mongoose.connection, 'db');
    },
  };
}

test('eligible AST delta stages only changed files and removes stale paths', async () => {
  const { root, cleanup } = await createTempRepo({
    'src/keep.ts': 'export const keep = 1;\n',
    'src/changed.ts': 'export const changed = 2;\n',
    'src/added.ts': 'export const added = 1;\n',
    'docs/readme.md': '# docs\n',
  });
  const delta = setupIncrementalAstMocks(root, [
    'src/keep.ts',
    'src/changed.ts',
    'src/deleted.ts',
  ]);
  const parse = mockParseAstSource((input) => generateAstRecords(input, 1));
  try {
    mongoMocks.setIngestFileRows([
      {
        relPath: 'src/keep.ts',
        fileHash: await hashFile(path.join(root, 'src/keep.ts')),
      },
      { relPath: 'src/changed.ts', fileHash: 'old' },
      { relPath: 'src/deleted.ts', fileHash: 'old' },
      {
        relPath: 'docs/readme.md',
        fileHash: await hashFile(path.join(root, 'docs/readme.md')),
      },
    ]);
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      buildDeps(),
    );
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'completed', status.lastError ?? undefined);
    assert.deepEqual(
      new Set(parse.mock.calls.map((call) => call.arguments[0].relPath)),
      new Set(['src/changed.ts', 'src/added.ts']),
    );
    assert.ok(
      query({ text: 'DEV-0000054:delta_ast_mode_selected' }).some(
        (entry) =>
          entry.context?.root === root &&
          entry.context?.mode === 'ast_incremental',
      ),
    );
    const paths = [
      ...(mongoMocks.astSymbols.rowsByRoot.get(delta.activeRoot)?.values() ??
        []),
    ].map((row) => row.relPath);
    assert.deepEqual(
      new Set(paths),
      new Set(['src/keep.ts', 'src/changed.ts', 'src/added.ts']),
    );
    assert.equal(
      paths.filter((relPath) => relPath === 'src/changed.ts').length,
      1,
    );
    assert.equal(mongoMocks.coverageRows.get(root)?.supportedFileCount, 3);
    assert.equal(mongoMocks.coverageRows.get(root)?.skippedFileCount, 1);
    assert.equal(
      mongoMocks.coverageRows.get(root)?.activeStorageRoot,
      delta.activeRoot,
    );
    const progress = query({ text: 'AST rebuild progress' }).find(
      (entry) => entry.context?.root === root && entry.context?.stagingComplete,
    );
    assert.equal(progress?.context?.parsedFiles, 2);
    assert.equal(progress?.context?.totalFiles, 2);
  } finally {
    await delta.restore();
    await cleanup();
  }
});

test('eligible delete-only AST delta removes stale records without parsing retained files', async () => {
  const { root, cleanup } = await createTempRepo({
    'src/keep.ts': 'export const keep = 1;\n',
  });
  const delta = setupIncrementalAstMocks(root, [
    'src/keep.ts',
    'src/deleted.ts',
  ]);
  const parse = mockParseAstSource();
  try {
    mongoMocks.setIngestFileRows([
      {
        relPath: 'src/keep.ts',
        fileHash: await hashFile(path.join(root, 'src/keep.ts')),
      },
      { relPath: 'src/deleted.ts', fileHash: 'old' },
    ]);
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      buildDeps(),
    );
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'completed', status.lastError ?? undefined);
    assert.equal(parse.mock.calls.length, 0);
    assert.ok(
      query({ text: 'DEV-0000054:delta_ast_mode_selected' }).some(
        (entry) =>
          entry.context?.root === root &&
          entry.context?.mode === 'ast_incremental',
      ),
    );
    assert.deepEqual(
      [
        ...(mongoMocks.astSymbols.rowsByRoot.get(delta.activeRoot)?.values() ??
          []),
      ].map((row) => row.relPath),
      ['src/keep.ts'],
    );
    assert.equal(mongoMocks.coverageRows.get(root)?.supportedFileCount, 1);
    const progress = query({ text: 'AST rebuild progress' }).find(
      (entry) => entry.context?.root === root && entry.context?.stagingComplete,
    );
    assert.equal(progress?.context?.parsedFiles, 0);
    assert.equal(progress?.context?.totalFiles, 0);
  } finally {
    await delta.restore();
    await cleanup();
  }
});

test('incremental staging over the record limit falls back to a full AST rebuild', async () => {
  const { root, cleanup } = await createTempRepo({
    'src/changed.ts': 'export const changed = 2;\n',
    'src/keep.ts': 'export const keep = 1;\n',
  });
  const delta = setupIncrementalAstMocks(root, [
    'src/changed.ts',
    'src/keep.ts',
  ]);
  let overflow = true;
  const parse = mockParseAstSource((input) => {
    if (overflow) {
      overflow = false;
      const result = generateAstRecords(input, 20001);
      return { ...baseAstResult, symbols: result.symbols };
    }
    return generateAstRecords(input, 1);
  });
  try {
    mongoMocks.setIngestFileRows([
      { relPath: 'src/changed.ts', fileHash: 'old' },
      {
        relPath: 'src/keep.ts',
        fileHash: await hashFile(path.join(root, 'src/keep.ts')),
      },
    ]);
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      buildDeps(),
    );
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'completed', status.lastError ?? undefined);
    assert.deepEqual(
      parse.mock.calls.map((call) => call.arguments[0].relPath).sort(),
      ['src/changed.ts', 'src/changed.ts', 'src/keep.ts'],
    );
    const modes = query({ text: 'DEV-0000054:delta_ast_mode_selected' }).filter(
      (entry) => entry.context?.root === root,
    );
    assert.ok(modes.some((entry) => entry.context?.mode === 'ast_incremental'));
    assert.ok(
      modes.some(
        (entry) =>
          entry.context?.mode === 'ast_full_rebuild' &&
          entry.context?.reason === 'delta_stage_record_limit_exceeded',
      ),
    );
    assert.notEqual(
      mongoMocks.coverageRows.get(root)?.activeStorageRoot,
      delta.activeRoot,
    );
    assert.equal(mongoMocks.coverageRows.get(root)?.supportedFileCount, 2);
  } finally {
    await delta.restore();
    await cleanup();
  }
});

test('excluded JSON is removed from the index and later edits skip ingestion', async () => {
  const jsonPath = 'apps/web/src/i18n/translations/de.json';
  const keepPath = 'src/keep.ts';
  const { root, cleanup } = await createTempRepo({
    [keepPath]: 'export const keep = 1;\n',
    [jsonPath]: '{"hello":"Hallo"}\n',
  });
  const originalInclude = process.env.CODEINFO_INGEST_INCLUDE;
  const originalExclude = process.env.CODEINFO_INGEST_EXCLUDE;
  setScopedTestEnvValue('CODEINFO_INGEST_INCLUDE', 'ts,json');
  setScopedTestEnvValue('CODEINFO_INGEST_EXCLUDE', 'translations');
  const parse = mockParseAstSource();
  const vectorDeletes: unknown[] = [];
  mock.method(chromaMocks.vectors, 'delete', (async (params: unknown) => {
    vectorDeletes.push(params);
  }) as never);
  const deps = buildDeps();
  try {
    const keepHash = await hashFile(path.join(root, keepPath));
    mongoMocks.setIngestFileRows([
      { relPath: keepPath, fileHash: keepHash },
      {
        relPath: jsonPath,
        fileHash: await hashFile(path.join(root, jsonPath)),
      },
    ]);
    const input = {
      path: root,
      name: 'repo',
      model: 'embed-model',
      operation: 'reembed' as const,
    };
    const firstStatus = await waitForTerminal(await startIngest(input, deps));
    assert.equal(
      firstStatus.state,
      'completed',
      firstStatus.lastError ?? undefined,
    );
    assert.deepEqual(vectorDeletes, [
      { where: { $and: [{ root }, { relPath: jsonPath }] } },
    ]);
    assert.deepEqual(await listIngestFilesByRoot(root), [
      { relPath: keepPath, fileHash: keepHash },
    ]);
    assert.equal(
      await fs.readFile(path.join(root, jsonPath), 'utf8'),
      '{"hello":"Hallo"}\n',
    );
    assert.equal(parse.mock.calls.length, 0);
    assert.equal(mongoMocks.astSymbolsBulkWrite.mock.calls.length, 0);
    assert.equal(mongoMocks.astCoveragePublication.mock.calls.length, 0);
    assert.ok(
      query({ text: 'DEV-0000054:delta_ast_mode_selected' }).some(
        (entry) =>
          entry.context?.root === root &&
          entry.context?.mode === 'ast_skip_non_ast_delta',
      ),
    );

    await fs.writeFile(path.join(root, jsonPath), '{"hello":"Guten Tag"}\n');
    const secondStatus = await waitForTerminal(await startIngest(input, deps));
    assert.equal(
      secondStatus.state,
      'completed',
      secondStatus.lastError ?? undefined,
    );
    assert.match(String(secondStatus.message ?? ''), /no changes/i);
    assert.equal(deps.getEmbedCalls(), 0);
    assert.equal(parse.mock.calls.length, 0);
    assert.equal(mongoMocks.astSymbolsBulkWrite.mock.calls.length, 0);
    assert.equal(mongoMocks.astCoveragePublication.mock.calls.length, 0);
    assert.equal(vectorDeletes.length, 1);
    assert.equal(await hashFile(path.join(root, keepPath)), keepHash);
    assert.deepEqual(await listIngestFilesByRoot(root), [
      { relPath: keepPath, fileHash: keepHash },
    ]);
  } finally {
    if (originalInclude === undefined)
      clearScopedTestEnvValue('CODEINFO_INGEST_INCLUDE');
    else setScopedTestEnvValue('CODEINFO_INGEST_INCLUDE', originalInclude);
    if (originalExclude === undefined)
      clearScopedTestEnvValue('CODEINFO_INGEST_EXCLUDE');
    else setScopedTestEnvValue('CODEINFO_INGEST_EXCLUDE', originalExclude);
    await cleanup();
  }
});

test('delta reembed with AST-supported changes clears and rebuilds the full AST', async () => {
  const repoMocks = mongoMocks;
  const parseMock = mockParseAstSource(async (input: ParseAstSourceInput) => ({
    ...baseAstResult,
    symbols: [
      {
        root: input.root,
        relPath: input.relPath,
        fileHash: input.fileHash,
        language: 'typescript',
        kind: 'Function',
        name: 'fn',
        range: {
          start: { line: 1, column: 1 },
          end: { line: 1, column: 2 },
        },
        symbolId: `${input.relPath}-fn`,
      },
    ],
  }));
  const { root, cleanup } = await createTempRepo({
    'src/added.ts': 'export const added = 1;\n',
    'src/changed.ts': 'export const changed = 2;\n',
    'src/unchanged.ts': 'export const unchanged = 3;\n',
  });
  try {
    const changedHash = await hashFile(path.join(root, 'src/changed.ts'));
    const unchangedHash = await hashFile(path.join(root, 'src/unchanged.ts'));
    repoMocks.setIngestFileRows([
      { relPath: 'src/unchanged.ts', fileHash: unchangedHash },
      { relPath: 'src/changed.ts', fileHash: `${changedHash}-old` },
      { relPath: 'src/deleted.ts', fileHash: 'deleted-hash' },
    ]);
    repoMocks.coverageRows.set(root, { supportedFileCount: 4 });
    repoMocks.astSymbols.rowsByRoot.set(
      root,
      new Map([['legacy-deleted-symbol', { relPath: 'src/deleted.ts' }]]),
    );
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      buildDeps(),
    );
    await waitForTerminal(runId);
    assert.equal(parseMock.mock.calls.length, 3);
    const parsedRelPaths = parseMock.mock.calls.map(
      (call) => call.arguments[0].relPath,
    );
    assert.deepEqual(
      new Set(parsedRelPaths),
      new Set(['src/added.ts', 'src/changed.ts', 'src/unchanged.ts']),
    );
    assert.deepEqual(
      repoMocks.astSymbolsDeleteMany.mock.calls[0]?.arguments[0],
      {
        root,
        _id: { $in: ['legacy-deleted-symbol'] },
      },
    );
    const activeStorageRoot =
      repoMocks.coverageRows.get(root)?.activeStorageRoot;
    assert.equal(typeof activeStorageRoot, 'string');
    assert.notEqual(activeStorageRoot, root);
    assert.ok(
      repoMocks.astSymbolsBulkWrite.mock.calls.every((call) =>
        call.arguments[0].every(
          (op) => op.updateOne.filter.root === activeStorageRoot,
        ),
      ),
    );
    const upsertSymbols = repoMocks.astSymbolsBulkWrite.mock.calls.at(-1) as
      | {
          arguments: [
            Array<{
              updateOne: {
                update: {
                  $set: {
                    relPath: string;
                  };
                };
              };
            }>,
          ];
        }
      | undefined;
    if (!upsertSymbols) throw new Error('Expected symbols upsert');
    const operations = upsertSymbols.arguments[0];
    const symbolRelPaths = operations.map(
      (op) => op.updateOne.update.$set.relPath,
    );
    assert.deepEqual(
      new Set(symbolRelPaths),
      new Set(['src/added.ts', 'src/changed.ts', 'src/unchanged.ts']),
    );
    const coverageCall = repoMocks.astCoveragePublication.mock.calls.at(-1) as
      | {
          arguments: [
            unknown,
            {
              $set: Record<string, unknown>;
            },
          ];
        }
      | undefined;
    if (!coverageCall) throw new Error('Expected coverage upsert');
    const coverage = coverageCall.arguments[1].$set as {
      supportedFileCount: number;
      skippedFileCount: number;
    };
    assert.equal(coverage.supportedFileCount, 3);
    assert.equal(coverage.skippedFileCount, 0);
    const astModeLogs = query({
      text: 'DEV-0000054:delta_ast_mode_selected',
    });
    assert.ok(
      astModeLogs.some(
        (entry) =>
          entry.context?.mode === 'ast_full_rebuild' &&
          entry.context?.root === root,
      ),
    );
  } finally {
    await cleanup();
  }
});
test('delta reembed with only non-AST delta work skips AST entirely', async () => {
  const repoMocks = mongoMocks;
  const parseMock = mockParseAstSource(async (input: ParseAstSourceInput) => ({
    ...baseAstResult,
    symbols: [
      {
        root: input.root,
        relPath: input.relPath,
        fileHash: input.fileHash,
        language: 'typescript',
        kind: 'Function',
        name: 'fn',
        range: {
          start: { line: 1, column: 1 },
          end: { line: 1, column: 2 },
        },
        symbolId: `${input.relPath}-fn`,
      },
    ],
  }));
  const { root, cleanup } = await createTempRepo({
    'src/keep.ts': 'export const keep = 1;\n',
    'docs/changed.md': '# changed\n\ntext\n',
  });
  try {
    const keepHash = await hashFile(path.join(root, 'src/keep.ts'));
    repoMocks.setIngestFileRows([
      { relPath: 'src/keep.ts', fileHash: keepHash },
      { relPath: 'docs/changed.md', fileHash: 'old-hash' },
    ]);
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      buildDeps(),
    );
    await waitForTerminal(runId);
    assert.equal(parseMock.mock.calls.length, 0);
    assert.equal(repoMocks.astSymbolsDeleteMany.mock.calls.length, 0);
    assert.equal(repoMocks.astSymbolsBulkWrite.mock.calls.length, 0);
    assert.equal(repoMocks.astCoveragePublication.mock.calls.length, 0);
    const astModeLogs = query({
      text: 'DEV-0000054:delta_ast_mode_selected',
    });
    assert.ok(
      astModeLogs.some(
        (entry) =>
          entry.context?.mode === 'ast_skip_non_ast_delta' &&
          entry.context?.root === root,
      ),
    );
  } finally {
    await cleanup();
  }
});
test('delta reembed no-change returns completed before AST parse and embedding calls', async () => {
  const repoMocks = mongoMocks;
  const parseMock = mockParseAstSource();
  const deps = buildDeps();
  const { root, cleanup } = await createTempRepo({
    'src/unchanged.ts': 'export const unchanged = 1;\n',
  });
  try {
    const unchangedHash = await hashFile(path.join(root, 'src/unchanged.ts'));
    repoMocks.setIngestFileRows([
      { relPath: 'src/unchanged.ts', fileHash: unchangedHash },
    ]);
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      deps,
    );
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'completed');
    assert.match(String(status.message ?? ''), /no changes/i);
    assert.equal(parseMock.mock.calls.length, 0);
    assert.equal(repoMocks.astCoveragePublication.mock.calls.length, 0);
    assert.equal(deps.getEmbedCalls(), 0);
    assert.equal(chromaMocks.roots.update.mock.calls.length, 0);
    const earlyReturnLogs = query({
      text: '[DEV-0000038][T6] REEMBED_NO_CHANGE_EARLY_RETURN',
    });
    assert.ok(earlyReturnLogs.length > 0);
    const deltaPathLogs = query({
      text: '[DEV-0000038][T6] REEMBED_DELTA_PATH',
    });
    assert.equal(deltaPathLogs.length, 0);
    const astModeLogs = query({
      text: 'DEV-0000054:delta_ast_mode_selected',
    });
    assert.ok(
      astModeLogs.some(
        (entry) =>
          entry.context?.mode === 'ast_skip_non_ast_delta' &&
          entry.context?.root === root,
      ),
    );
  } finally {
    await cleanup();
  }
});
test('delta reembed AST-relevant deletions rebuild AST and do not claim no changes', async () => {
  const parseMock = mockParseAstSource(async (input: ParseAstSourceInput) => ({
    ...baseAstResult,
    symbols: [
      {
        root: input.root,
        relPath: input.relPath,
        fileHash: input.fileHash,
        language: 'typescript',
        kind: 'Function',
        name: 'fn',
        range: {
          start: { line: 1, column: 1 },
          end: { line: 1, column: 2 },
        },
        symbolId: `${input.relPath}-fn`,
      },
    ],
  }));
  const { root, cleanup } = await createTempRepo({
    'src/keep.ts': 'export const keep = 2;\n',
    'src/deleted.ts': 'export const deleted = 1;\n',
  });
  try {
    const keepHash = await hashFile(path.join(root, 'src/keep.ts'));
    const deletedHash = await hashFile(path.join(root, 'src/deleted.ts'));
    mongoMocks.setIngestFileRows([
      { relPath: 'src/keep.ts', fileHash: keepHash },
      { relPath: 'src/deleted.ts', fileHash: deletedHash },
    ]);
    await fs.rm(path.join(root, 'src/deleted.ts'));
    setScopedTestEnvValue('CODEINFO_INGEST_TEST_GIT_PATHS', '');
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      buildDeps(),
    );
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'completed');
    assert.notEqual(status.message, 'No changes detected');
    const deltaPathLogs = query({
      text: '[DEV-0000038][T6] REEMBED_DELTA_PATH',
    });
    assert.ok(deltaPathLogs.length > 0);
    assert.equal(parseMock.mock.calls.length, 1);
    assert.equal(parseMock.mock.calls[0]?.arguments[0].relPath, 'src/keep.ts');
    assert.equal(mongoMocks.astCoveragePublication.mock.calls.length, 1);
    const astModeLogs = query({
      text: 'DEV-0000054:delta_ast_mode_selected',
    });
    assert.ok(
      astModeLogs.some(
        (entry) =>
          entry.context?.mode === 'ast_full_rebuild' &&
          entry.context?.root === root,
      ),
    );
  } finally {
    await cleanup();
  }
});
test('delta reembed AST-only deletions stay provider-free when model lookup would fail', async () => {
  const deps = buildDeps({
    modelError: new Error('provider unavailable'),
  });
  const { root, cleanup } = await createTempRepo({
    'src/deleted.ts': 'export const deleted = 1;\n',
  });
  try {
    const deletedHash = await hashFile(path.join(root, 'src/deleted.ts'));
    mongoMocks.setIngestFileRows([
      { relPath: 'src/deleted.ts', fileHash: deletedHash },
    ]);
    await fs.rm(path.join(root, 'src/deleted.ts'));
    setScopedTestEnvValue('CODEINFO_INGEST_TEST_GIT_PATHS', '');
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      deps,
    );
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'completed');
    assert.equal(status.error, null);
    assert.equal(deps.getModelCalls(), 0);
    const astModeLogs = query({
      text: 'DEV-0000054:delta_ast_mode_selected',
    });
    assert.ok(
      astModeLogs.some(
        (entry) =>
          entry.context?.mode === 'ast_full_rebuild' &&
          entry.context?.root === root,
      ),
    );
  } finally {
    await cleanup();
  }
});
test('delta reembed mixed changes returns completed', async () => {
  const { root, cleanup } = await createTempRepo({
    'src/mixed.ts': 'export const mixed = 1;\n',
  });
  try {
    mongoMocks.setIngestFileRows([
      { relPath: 'src/mixed.ts', fileHash: 'old' },
    ]);
    await fs.writeFile(
      path.join(root, 'src/mixed.ts'),
      'export const mixed = 2;\n',
    );
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      buildDeps(),
    );
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'completed');
    const deltaPathLogs = query({
      text: '[DEV-0000038][T6] REEMBED_DELTA_PATH',
    });
    assert.ok(deltaPathLogs.length > 0);
    const astModeLogs = query({
      text: 'DEV-0000054:delta_ast_mode_selected',
    });
    assert.ok(
      astModeLogs.some(
        (entry) =>
          entry.context?.mode === 'ast_full_rebuild' &&
          entry.context?.root === root,
      ),
    );
  } finally {
    await cleanup();
  }
});
test('delta reembed changed-file AST parse failures remain non-terminal and preserve completed status', async () => {
  mockParseAstSource(async () => ({
    status: 'failed' as const,
    language: 'typescript' as const,
    error: 'parse error',
  }));
  const { root, cleanup } = await createTempRepo({
    'src/changed.ts': 'export const changed = 1;\n',
  });
  try {
    mongoMocks.setIngestFileRows([
      { relPath: 'src/changed.ts', fileHash: 'old' },
    ]);
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      buildDeps(),
    );
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'completed');
    assert.equal(status.ast?.failedFileCount, 1);
  } finally {
    await cleanup();
  }
});
test('delta AST full rebuild cancel does not clear live AST data before finalization', async () => {
  const embedStarted = createDeferred<void>();
  mockParseAstSource(async (input: ParseAstSourceInput) => ({
    ...baseAstResult,
    symbols: [
      {
        root: input.root,
        relPath: input.relPath,
        fileHash: input.fileHash,
        language: 'typescript',
        kind: 'Function',
        name: 'fn',
        range: {
          start: { line: 1, column: 1 },
          end: { line: 1, column: 2 },
        },
        symbolId: `${input.relPath}-fn`,
      },
    ],
  }));
  const { root, cleanup } = await createTempRepo({
    'src/changed.ts': 'export const changed = 2;\n',
  });
  try {
    mongoMocks.setIngestFileRows([
      { relPath: 'src/changed.ts', fileHash: 'old-hash' },
    ]);
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      buildDeps({
        blockOnAbort: true,
        onEmbedStart: () => embedStarted.resolve(),
      }),
    );
    await embedStarted.promise;
    await cancelRun(runId);
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'cancelled');
    await __waitForIngestRuntimeIdleForTest();
    const privateRoot =
      mongoMocks.astSymbolsBulkWrite.mock.calls[0]?.arguments[0][0]?.updateOne
        .filter.root;
    assert.ok(privateRoot);
    assert.notEqual(privateRoot, root);
    assert.deepEqual(
      mongoMocks.astSymbolsDeleteMany.mock.calls.map(
        (call) => call.arguments[0].root,
      ),
      [privateRoot],
    );
    assert.equal(mongoMocks.astCoveragePublication.mock.calls.length, 0);
    assert.equal(mongoMocks.coverageRows.get(root)?.rebuildRequired, true);
    assert.equal(mongoMocks.astEdgesDeleteMany.mock.calls.length, 0);
    assert.equal(mongoMocks.astReferencesDeleteMany.mock.calls.length, 0);
    assert.equal(mongoMocks.astModuleImportsDeleteMany.mock.calls.length, 0);
  } finally {
    await cleanup();
  }
});
test('delta AST full rebuild error does not clear live AST data before finalization', async () => {
  mockParseAstSource(async (input: ParseAstSourceInput) => ({
    ...baseAstResult,
    symbols: [
      {
        root: input.root,
        relPath: input.relPath,
        fileHash: input.fileHash,
        language: 'typescript',
        kind: 'Function',
        name: 'fn',
        range: {
          start: { line: 1, column: 1 },
          end: { line: 1, column: 2 },
        },
        symbolId: `${input.relPath}-fn`,
      },
    ],
  }));
  const { root, cleanup } = await createTempRepo({
    'src/changed.ts': 'export const changed = 2;\n',
  });
  try {
    mongoMocks.setIngestFileRows([
      { relPath: 'src/changed.ts', fileHash: 'old-hash' },
    ]);
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      buildDeps({
        modelError: new Error('provider unavailable'),
      }),
    );
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'error');
    await __waitForIngestRuntimeIdleForTest();
    const privateRoot =
      mongoMocks.astSymbolsBulkWrite.mock.calls[0]?.arguments[0][0]?.updateOne
        .filter.root;
    assert.ok(privateRoot);
    assert.notEqual(privateRoot, root);
    assert.deepEqual(
      mongoMocks.astSymbolsDeleteMany.mock.calls.map(
        (call) => call.arguments[0].root,
      ),
      [privateRoot],
    );
    assert.equal(mongoMocks.astCoveragePublication.mock.calls.length, 0);
    assert.equal(mongoMocks.coverageRows.get(root)?.rebuildRequired, true);
    assert.equal(mongoMocks.astEdgesDeleteMany.mock.calls.length, 0);
    assert.equal(mongoMocks.astReferencesDeleteMany.mock.calls.length, 0);
    assert.equal(mongoMocks.astModuleImportsDeleteMany.mock.calls.length, 0);
  } finally {
    await cleanup();
  }
});

function generateAstRecords(
  input: ParseAstSourceInput,
  size: number,
  importCount = 0,
): AstParseSuccess {
  const { root, relPath, fileHash } = input;
  const makeId = (index: number) => `${root}:${relPath}:${index}`;
  const symbols = Array.from({ length: size }, (_, index) => ({
    root,
    relPath,
    fileHash,
    language: 'typescript',
    kind: 'Function',
    name: `function${index}`,
    symbolId: makeId(index),
    range: {
      start: { line: index + 1, column: 1 },
      end: { line: index + 1, column: 2 },
    },
  }));
  return {
    ...baseAstResult,
    symbols,
    edges: symbols.map(({ symbolId }, index) => ({
      root,
      relPath,
      fileHash,
      fromSymbolId: symbolId,
      toSymbolId: makeId(index + 1),
      type: 'CALLS',
    })),
    references: symbols.map(({ symbolId, name, range }) => ({
      root,
      relPath,
      fileHash,
      symbolId,
      name,
      range,
    })),
    imports: Array.from({ length: importCount }, (_, index) => ({
      root,
      relPath: `${relPath}.${index}`,
      fileHash,
      imports: [{ source: `module${index}`, names: ['exported'] }],
    })),
  };
}

test('AST stages bounded batches while parsing and flushes every record before embedding', async () => {
  const { root, cleanup } = await createTempRepo({
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': 'export const b = 2;\n',
  });
  const kinds = [
    mongoMocks.astSymbols,
    mongoMocks.astEdges,
    mongoMocks.astReferences,
    mongoMocks.astModuleImports,
  ];
  const batchSizes = () =>
    kinds.map((kind) =>
      kind.bulkWrite.mock.calls.map((call) => call.arguments[0].length),
    );
  mockParseAstSource((input) => {
    assert.equal(input.root, root);
    if (input.relPath === 'src/a.ts')
      return generateAstRecords(input, 2051, 501);
    assert.deepEqual(batchSizes(), [
      [1000, 1000],
      [1000, 1000],
      [1000, 1000],
      [500],
    ]);
    assert.equal(mongoMocks.astCoveragePublication.mock.calls.length, 0);
    return generateAstRecords(input, 2, 1);
  });
  const assertFullyStaged = () => {
    assert.deepEqual(batchSizes(), [
      [1000, 1000, 53],
      [1000, 1000, 53],
      [1000, 1000, 53],
      [500, 2],
    ]);
    assert.equal(mongoMocks.astCoveragePublication.mock.calls.length, 0);
  };
  try {
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model' },
      buildDeps({ onEmbedStart: assertFullyStaged }),
    );
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'completed', status.lastError ?? undefined);
    const published = mongoMocks.coverageRows.get(root);
    const storageRoot = String(published?.activeStorageRoot);
    assert.notEqual(storageRoot, root);
    assert.equal(published?.rebuildRequired, false);
    const byKind = kinds.map((kind) => [
      ...(kind.rowsByRoot.get(storageRoot)?.values() ?? []),
    ]);
    const expectedIds = [
      ...Array.from(
        { length: 2051 },
        (_, index) => `${root}:src/a.ts:${index}`,
      ),
      `${root}:src/b.ts:0`,
      `${root}:src/b.ts:1`,
    ];
    assert.deepEqual(
      byKind[0].map((row) => row.symbolId),
      expectedIds,
    );
    assert.deepEqual(
      byKind[1].map((row) => row.fromSymbolId),
      expectedIds,
    );
    assert.deepEqual(
      byKind[2].map((row) => row.symbolId),
      expectedIds,
    );
    assert.equal(byKind[3].length, 502);
    const completedProgress = query({ text: 'AST rebuild progress' }).find(
      (entry) => entry.context?.stagingComplete,
    );
    assert.deepEqual(completedProgress?.context?.writtenRecords, {
      symbols: 2053,
      edges: 2053,
      references: 2053,
      imports: 502,
    });
    assert.equal(completedProgress?.context?.parsedFiles, 2);
  } finally {
    await cleanup();
  }
});

test(
  'queue-managed AST staging awaits a pending write on cancellation and stays replayable',
  {
    timeout: resolveConfiguredTestTimeoutMs(5000),
  },
  async () => {
    const { root, cleanup } = await createTempRepo({
      'src/a.ts': 'export const a = 1;\n',
    });
    const writeStarted = createDeferred<void>();
    const releaseWrite = createDeferred<void>();
    const previousWorkdir = process.env.CODEINFO_CODEX_WORKDIR;
    setScopedTestEnvValue('CODEINFO_CODEX_WORKDIR', root);
    let scheduled: (() => void) | undefined;
    let replayBarriers = 0;
    const deps = buildDeps();
    mockParseAstSource((input) => generateAstRecords(input, 1001));
    mongoMocks.astSymbols.bulkWrite.mock.mockImplementationOnce(
      async (operations) => {
        writeStarted.resolve();
        await releaseWrite.promise;
        return mongoMocks.astSymbols.writeRows(operations);
      },
    );
    __setRunSchedulerForTest((task) => {
      scheduled = task;
    });
    __setQueueRuntimeOpsForTest({
      markQueueRequestNonReplayable: async () => {
        replayBarriers += 1;
        return null;
      },
      markQueueRequestTerminalPublished: async () => null,
      deleteQueueRequestById: async () => null,
      findQueueRequestById: async () => null,
      findOldestCleanupBlockedQueueRequest: async () => null,
      promoteOldestWaitingQueueRequest: async () => null,
    });
    try {
      const runId = await startIngest(
        { path: root, name: 'repo', model: 'embed-model' },
        deps,
      );
      __setQueueRequestIdForRunForTest(runId, 'queue-staging-cancel');
      const scheduledTask = scheduled as (() => void) | undefined;
      assert.ok(scheduledTask);
      scheduledTask();
      const runFinished = __waitForIngestRuntimeIdleForTest();
      const first = await Promise.race([
        writeStarted.promise.then(() => 'write started'),
        runFinished.then(() => 'run finished'),
      ]);
      assert.equal(
        first,
        'write started',
        getStatus(runId)?.lastError ?? undefined,
      );
      assert.equal(replayBarriers, 0);
      const cancellation = cancelRun(runId);
      assert.equal(getStatus(runId)?.state, 'scanning');
      assert.equal(mongoMocks.astSymbols.deleteMany.mock.calls.length, 0);
      releaseWrite.resolve();
      await cancellation;
      await runFinished;
      assert.equal(getStatus(runId)?.state, 'cancelled');
      assert.equal(deps.getModelCalls(), 0);
      assert.equal(mongoMocks.astSymbols.bulkWrite.mock.calls.length, 1);
      assert.equal(mongoMocks.astEdges.bulkWrite.mock.calls.length, 0);
      assert.equal(mongoMocks.astCoveragePublication.mock.calls.length, 0);
      const privateRoot =
        mongoMocks.astSymbols.bulkWrite.mock.calls[0]?.arguments[0][0]
          ?.updateOne.filter.root;
      assert.notEqual(privateRoot, root);
      assert.deepEqual(
        mongoMocks.astSymbols.deleteMany.mock.calls.map(
          (call) => call.arguments[0].root,
        ),
        [privateRoot, privateRoot],
      );
      assert.equal(mongoMocks.coverageRows.get(root)?.rebuildRequired, true);
    } finally {
      releaseWrite.resolve();
      await __waitForIngestRuntimeIdleForTest();
      if (previousWorkdir === undefined) {
        clearScopedTestEnvValue('CODEINFO_CODEX_WORKDIR');
      } else {
        setScopedTestEnvValue('CODEINFO_CODEX_WORKDIR', previousWorkdir);
      }
      await cleanup();
    }
  },
);

test('failed staging preserves the previous AST and its retry marker', async () => {
  const { root, cleanup } = await createTempRepo({
    'src/a.ts': 'export const a = 1;\n',
  });
  const deps = buildDeps();
  mongoMocks.setIngestFileRows([{ relPath: 'src/a.ts', fileHash: 'old-hash' }]);
  mongoMocks.coverageRows.set(root, { supportedFileCount: 8 });
  mongoMocks.astSymbols.rowsByRoot.set(
    root,
    new Map([['published', { name: 'previous' }]]),
  );
  mockParseAstSource((input) => generateAstRecords(input, 1100));
  mongoMocks.astSymbols.bulkWrite.mock.mockImplementationOnce(async () => {
    throw new Error('staging write failed');
  }, 1);
  try {
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      deps,
    );
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'error');
    assert.match(status.lastError ?? '', /Could not stage AST symbols batch/);
    assert.equal(deps.getModelCalls(), 0);
    assert.equal(mongoMocks.astCoveragePublication.mock.calls.length, 0);
    assert.equal(mongoMocks.coverageRows.get(root)?.supportedFileCount, 8);
    assert.equal(mongoMocks.coverageRows.get(root)?.rebuildRequired, true);
    assert.equal(
      mongoMocks.astSymbols.rowsByRoot.get(root)?.get('published')?.name,
      'previous',
    );
    assert.equal(mongoMocks.astSymbols.bulkWrite.mock.calls.length, 2);
  } finally {
    await cleanup();
  }
});

test('failed publication after saving hashes retries on unchanged files without provider lookup', async () => {
  const { root, cleanup } = await createTempRepo({
    'src/a.ts': 'export const a = 1;\n',
  });
  mockParseAstSource((input) => generateAstRecords(input, 1));
  mongoMocks.setIngestFileRows([{ relPath: 'src/a.ts', fileHash: 'old-hash' }]);
  mongoMocks.coverageRows.set(root, { supportedFileCount: 8 });
  mongoMocks.astCoveragePublication.mock.mockImplementationOnce(async () => {
    throw new Error('publication failed');
  });
  try {
    const input = {
      path: root,
      name: 'repo',
      model: 'embed-model',
      operation: 'reembed',
    } as const;
    const failedRun = await startIngest(input, buildDeps());
    assert.equal((await waitForTerminal(failedRun)).state, 'error');
    await __waitForIngestRuntimeIdleForTest();
    assert.equal(mongoMocks.coverageRows.get(root)?.supportedFileCount, 8);
    assert.equal(mongoMocks.coverageRows.get(root)?.rebuildRequired, true);
    assert.equal(chromaMocks.roots.update.mock.calls.length, 0);

    const storedMetadata = {
      root,
      runId: 'previous-run',
      state: 'completed',
      lastIngestAt: '2024-01-01T00:00:00.000Z',
      files: 7,
      chunks: 12,
      embedded: 12,
      astSupportedFileCount: 8,
      astLastIndexedAt: '2024-01-01T00:00:00.000Z',
    };
    mock.method(chromaMocks.roots, 'get', async () => ({
      embeddings: [[0.1, 0.2, 0.3]],
      ids: ['previous-run'],
      metadatas: [storedMetadata],
    }));
    chromaMocks.roots.update.mock.mockImplementation(
      async ({ ids, metadatas }) => {
        assert.equal(mongoMocks.coverageRows.get(root)?.rebuildRequired, false);
        assert.deepEqual(ids, ['previous-run']);
        Object.assign(storedMetadata, metadatas[0]);
      },
    );
    const retryDeps = buildDeps({
      modelError: new Error('provider unavailable'),
    });
    const retry = await startIngest(input, retryDeps);
    const status = await waitForTerminal(retry);
    assert.equal(status.state, 'completed', status.lastError ?? undefined);
    assert.match(status.message ?? '', /Rebuilt AST index/);
    assert.deepEqual(status.counts, { files: 0, chunks: 0, embedded: 0 });
    assert.equal(retryDeps.getModelCalls(), 0);
    assert.equal(retryDeps.getEmbedCalls(), 0);
    assert.equal(mongoMocks.coverageRows.get(root)?.supportedFileCount, 1);
    assert.equal(mongoMocks.coverageRows.get(root)?.rebuildRequired, false);
    assert.equal(chromaMocks.roots.update.mock.calls.length, 1);
    assert.deepEqual(chromaMocks.roots.update.mock.calls[0]?.arguments[0].ids, [
      'previous-run',
    ]);
    assert.deepEqual(
      chromaMocks.roots.update.mock.calls[0]?.arguments[0].metadatas[0],
      {
        astSupportedFileCount: 1,
        astSkippedFileCount: 0,
        astFailedFileCount: 0,
        astLastIndexedAt: storedMetadata.astLastIndexedAt,
      },
    );
    assert.notEqual(
      storedMetadata.astLastIndexedAt,
      '2024-01-01T00:00:00.000Z',
    );
    assert.equal(storedMetadata.runId, 'previous-run');
    assert.equal(storedMetadata.lastIngestAt, '2024-01-01T00:00:00.000Z');
    assert.deepEqual(
      [storedMetadata.files, storedMetadata.chunks, storedMetadata.embedded],
      [7, 12, 12],
    );
  } finally {
    await cleanup();
  }
});

test('published unchanged-file AST retry remains completed if Chroma metadata refresh fails', async () => {
  const { root, cleanup } = await createTempRepo({
    'src/a.ts': 'export const a = 1;\n',
  });
  mockParseAstSource();
  try {
    mongoMocks.setIngestFileRows([
      {
        relPath: 'src/a.ts',
        fileHash: await hashFile(path.join(root, 'src/a.ts')),
      },
    ]);
    mongoMocks.coverageRows.set(root, { rebuildRequired: true });
    mock.method(chromaMocks.roots, 'get', async () => ({
      embeddings: [[0.1, 0.2, 0.3]],
      ids: ['previous-run'],
      metadatas: [{ root, state: 'completed' }],
    }));
    chromaMocks.roots.update.mock.mockImplementation(async () => {
      throw new Error('Chroma unavailable');
    });
    const deps = buildDeps({ modelError: new Error('provider unavailable') });
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      deps,
    );
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'completed', status.lastError ?? undefined);
    assert.equal(mongoMocks.coverageRows.get(root)?.rebuildRequired, false);
    assert.equal(chromaMocks.roots.update.mock.calls.length, 1);
    assert.equal(deps.getModelCalls(), 0);
    assert.equal(deps.getEmbedCalls(), 0);
    assert.ok(
      query({ text: 'published AST root metadata refresh failed' }).length,
    );
  } finally {
    await cleanup();
  }
});

test('a non-AST delta retries a pending AST rebuild while embedding only changed files', async () => {
  const { root, cleanup } = await createTempRepo({
    'src/a.ts': 'export const a = 1;\n',
    'docs/guide.md': '# Updated guide\n',
  });
  const parse = mockParseAstSource((input) => generateAstRecords(input, 1));
  try {
    const fileHash = await hashFile(path.join(root, 'src/a.ts'));
    mongoMocks.setIngestFileRows([
      { relPath: 'src/a.ts', fileHash },
      { relPath: 'docs/guide.md', fileHash: 'old-guide' },
    ]);
    mongoMocks.coverageRows.set(root, { rebuildRequired: true });
    const runId = await startIngest(
      { path: root, name: 'repo', model: 'embed-model', operation: 'reembed' },
      buildDeps(),
    );
    const status = await waitForTerminal(runId);
    assert.equal(status.state, 'completed', status.lastError ?? undefined);
    assert.equal(status.counts.files, 1);
    assert.deepEqual(
      parse.mock.calls.map((call) => call.arguments[0].relPath),
      ['src/a.ts'],
    );
    assert.equal(mongoMocks.coverageRows.get(root)?.rebuildRequired, false);
  } finally {
    await cleanup();
  }
});

test(
  'cancellation just before publication leaves the previous AST visible',
  {
    timeout: resolveConfiguredTestTimeoutMs(5000),
  },
  async () => {
    const { root, cleanup } = await createTempRepo({
      'src/a.ts': 'export const a = 1;\n',
    });
    const beforePublish = createDeferred<void>();
    const releasePublish = createDeferred<void>();
    mockParseAstSource((input) => generateAstRecords(input, 1));
    mongoMocks.coverageRows.set(root, { supportedFileCount: 8 });
    __setBeforeTerminalStatusPublishHookForTest(async () => {
      beforePublish.resolve();
      await releasePublish.promise;
    });
    try {
      const runId = await startIngest(
        { path: root, name: 'repo', model: 'embed-model' },
        buildDeps(),
      );
      await beforePublish.promise;
      const cancellation = cancelRun(runId);
      releasePublish.resolve();
      await cancellation;
      assert.equal((await waitForTerminal(runId)).state, 'cancelled');
      assert.equal(mongoMocks.astCoveragePublication.mock.calls.length, 0);
      assert.equal(mongoMocks.coverageRows.get(root)?.supportedFileCount, 8);
      assert.equal(mongoMocks.coverageRows.get(root)?.rebuildRequired, true);
    } finally {
      releasePublish.resolve();
      await cleanup();
    }
  },
);

test(
  'a cancel during the atomic AST publication waits for completed status',
  {
    timeout: resolveConfiguredTestTimeoutMs(5000),
  },
  async () => {
    const { root, cleanup } = await createTempRepo({
      'src/a.ts': 'export const a = 1;\n',
    });
    const writeStarted = createDeferred<void>();
    const releaseWrite = createDeferred<void>();
    mockParseAstSource((input) => generateAstRecords(input, 1));
    mongoMocks.coverageRows.set(root, { supportedFileCount: 8 });
    mongoMocks.astCoveragePublication.mock.mockImplementationOnce(async () => {
      writeStarted.resolve();
      await releaseWrite.promise;
    });
    try {
      const runId = await startIngest(
        { path: root, name: 'repo', model: 'embed-model' },
        buildDeps(),
      );
      await writeStarted.promise;
      const cancellation = cancelRun(runId);
      assert.equal(mongoMocks.coverageRows.get(root)?.supportedFileCount, 8);
      releaseWrite.resolve();
      await cancellation;
      assert.equal((await waitForTerminal(runId)).state, 'completed');
      assert.equal(mongoMocks.coverageRows.get(root)?.supportedFileCount, 1);
      assert.equal(mongoMocks.coverageRows.get(root)?.rebuildRequired, false);
    } finally {
      releaseWrite.resolve();
      await cleanup();
    }
  },
);
