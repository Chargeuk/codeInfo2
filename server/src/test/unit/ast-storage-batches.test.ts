import assert from 'node:assert/strict';
import test from 'node:test';
import { AstEdgeModel } from '../../mongo/astEdge.js';
import { AstModuleImportModel } from '../../mongo/astModuleImport.js';
import { AstReferenceModel } from '../../mongo/astReference.js';
import { AstSymbolModel } from '../../mongo/astSymbol.js';
import { IngestFileModel } from '../../mongo/ingestFile.js';
import {
  upsertAstEdges,
  upsertAstModuleImports,
  upsertAstReferences,
  upsertAstSymbols,
  upsertIngestFiles,
} from '../../mongo/repo.js';
import { mockMongoReadyState } from '../support/mockMongoReadyState.js';

const root = '/repo';
const records = Array.from({ length: 2001 }, (_, index) => ({
  root,
  relPath: `file-${index}.ts`,
  fileHash: 'file-hash',
  symbolId: `symbol-${index}`,
  fromSymbolId: 'from',
  toSymbolId: 'to',
  type: 'CALLS',
  kind: 'Function',
  language: 'typescript',
  name: 'function',
  range: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
  imports: [{ source: './module', names: ['other'] }],
}));

type BulkModel = {
  bulkWrite: (
    operations: unknown[],
    options: { ordered: boolean },
  ) => Promise<{ matchedCount: number; upsertedCount: number }>;
};

const cases = [
  {
    name: 'symbols',
    model: AstSymbolModel,
    run: () => upsertAstSymbols({ root, symbols: records }),
    batchSize: 1000,
  },
  {
    name: 'edges',
    model: AstEdgeModel,
    run: () => upsertAstEdges({ root, edges: records }),
    batchSize: 1000,
  },
  {
    name: 'references',
    model: AstReferenceModel,
    run: () => upsertAstReferences({ root, references: records }),
    batchSize: 1000,
  },
  {
    name: 'module imports',
    model: AstModuleImportModel,
    run: () => upsertAstModuleImports({ root, modules: records }),
    batchSize: 500,
  },
  {
    name: 'ingest files',
    model: IngestFileModel,
    run: () => upsertIngestFiles({ root, files: records }),
    batchSize: 1000,
  },
];

for (const { name, model, run, batchSize } of cases) {
  test(`upserts ${name} in sequential bounded bulk writes`, async (t) => {
    mockMongoReadyState(t, 1);
    const batchLengths: number[] = [];
    let pending = false;
    t.mock.method(
      model as unknown as BulkModel,
      'bulkWrite',
      async (operations: unknown[], options: { ordered: boolean }) => {
        assert.equal(pending, false);
        assert.equal(options.ordered, false);
        pending = true;
        batchLengths.push(operations.length);
        await Promise.resolve();
        pending = false;
        return { matchedCount: operations.length - 1, upsertedCount: 1 };
      },
    );

    assert.deepEqual(await run(), { ok: true });
    assert.deepEqual(batchLengths, [
      ...Array<number>(2000 / batchSize).fill(batchSize),
      1,
    ]);
  });
}

test('incomplete bulk upsert stops before constructing or sending a later batch', async (t) => {
  mockMongoReadyState(t, 1);
  const bulkWrite = t.mock.method(
    AstSymbolModel as unknown as BulkModel,
    'bulkWrite',
    async (operations: unknown[]) => ({
      matchedCount: operations.length - 1,
      upsertedCount: 0,
    }),
  );
  const symbols = records.slice(0, 1001);
  symbols[1000] = {
    ...symbols[1000],
    get symbolId() {
      return assert.fail(
        'a later batch was constructed after an incomplete write',
      );
    },
  };
  await assert.rejects(
    upsertAstSymbols({ root, symbols }),
    /did not apply every operation/,
  );
  assert.equal(bulkWrite.mock.callCount(), 1);
});
