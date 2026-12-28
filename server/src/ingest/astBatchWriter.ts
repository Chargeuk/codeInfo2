import type { AstParseSuccess } from '../ast/types.js';
import {
  AST_IMPORT_WRITE_BATCH_SIZE,
  AST_RECORD_WRITE_BATCH_SIZE,
  type MongoUpsertBatchTiming,
  upsertAstEdges,
  upsertAstModuleImports,
  upsertAstReferences,
  upsertAstSymbols,
} from '../mongo/repo.js';

export function createAstBatchWriter({
  storageRoot,
  isCancelled,
  onBatchWritten,
}: {
  storageRoot: string;
  isCancelled: () => boolean;
  onBatchWritten: (metrics: AstBatchWriteMetrics) => void;
}) {
  function createBatch<T>(
    type: AstBatchWriteMetrics['type'],
    size: number,
    write: (
      records: T[],
      onBatch: (timing: MongoUpsertBatchTiming) => void,
    ) => Promise<{ ok: true } | null>,
  ) {
    const batch: T[] = [];
    const flush = async () => {
      if (isCancelled()) return false;
      if (batch.length === 0) return true;
      const written = await write(batch, (timing) =>
        onBatchWritten({ type, ...timing }),
      ).catch(() => {
        // Bulk errors can include private identifiers and source-derived records.
        throw new Error(`Could not stage AST ${type} batch`);
      });
      if (!written) {
        throw new Error('MongoDB became unavailable while staging AST records');
      }
      batch.length = 0;
      // A fast write can resolve without yielding to a pending cancellation request.
      await new Promise<void>((resolve) => setImmediate(resolve));
      return !isCancelled();
    };

    const add = async (records: T[]) => {
      if (isCancelled()) return false;
      // A single file can exceed the batch limit by itself. Move records into the
      // fixed-size buffer one at a time and await each flush before adding more.
      for (const record of records) {
        batch.push(record);
        if (batch.length === size && !(await flush())) return false;
      }
      return true;
    };

    return { add, flush };
  }

  const symbols = createBatch<AstParseSuccess['symbols'][number]>(
    'symbols',
    AST_RECORD_WRITE_BATCH_SIZE,
    (records, onBatch) =>
      upsertAstSymbols({ root: storageRoot, symbols: records, onBatch }),
  );
  const edges = createBatch<AstParseSuccess['edges'][number]>(
    'edges',
    AST_RECORD_WRITE_BATCH_SIZE,
    (records, onBatch) =>
      upsertAstEdges({ root: storageRoot, edges: records, onBatch }),
  );
  const references = createBatch<AstParseSuccess['references'][number]>(
    'references',
    AST_RECORD_WRITE_BATCH_SIZE,
    (records, onBatch) =>
      upsertAstReferences({ root: storageRoot, references: records, onBatch }),
  );
  const imports = createBatch<AstParseSuccess['imports'][number]>(
    'imports',
    AST_IMPORT_WRITE_BATCH_SIZE,
    (records, onBatch) =>
      upsertAstModuleImports({ root: storageRoot, modules: records, onBatch }),
  );

  return {
    add: async (result: AstParseSuccess) =>
      (await symbols.add(result.symbols)) &&
      (await edges.add(result.edges)) &&
      (await references.add(result.references)) &&
      (await imports.add(result.imports)),
    flush: async () =>
      (await symbols.flush()) &&
      (await edges.flush()) &&
      (await references.flush()) &&
      (await imports.flush()),
  };
}

type AstBatchWriteMetrics = MongoUpsertBatchTiming & {
  type: 'symbols' | 'edges' | 'references' | 'imports';
};
