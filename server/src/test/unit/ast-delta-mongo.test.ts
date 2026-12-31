import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import mongoose from 'mongoose';
import { GenericContainer, Wait } from 'testcontainers';
import {
  abandonAstBuild,
  beginAstBuild,
  notifySnapshotDrain,
  prepareAstDelta,
  publishAstBuild,
  readAstSnapshot,
  waitForAstBuildCleanupForTest,
} from '../../mongo/astBuild.js';
import { AstCoverageModel } from '../../mongo/astCoverage.js';
import { AstEdgeModel } from '../../mongo/astEdge.js';
import { AstModuleImportModel } from '../../mongo/astModuleImport.js';
import { AstReferenceModel } from '../../mongo/astReference.js';
import { AstSymbolModel } from '../../mongo/astSymbol.js';
import {
  listAstEdgesByRoot,
  listAstModuleImportsByRoot,
  listAstReferencesByRoot,
  listAstSymbolsByRoot,
} from '../../mongo/repo.js';
import {
  resolveConfiguredTestTimeoutMs,
  waitForTestCondition,
} from '../support/testTimeouts.js';

const range = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } };
const coverage = (root: string, count: number, failedFileCount = 0) => ({
  root,
  supportedFileCount: count,
  skippedFileCount: 0,
  failedFileCount,
  lastIndexedAt: new Date('2026-01-01T00:00:00Z'),
});

async function writeFile(
  root: string,
  relPath: string,
  version: string,
  symbolId = relPath,
) {
  const common = { root, relPath, fileHash: version };
  await AstSymbolModel.create({
    ...common,
    language: 'typescript',
    kind: 'Module',
    name: relPath,
    range,
    symbolId,
  });
  await AstEdgeModel.create({
    ...common,
    fromSymbolId: symbolId,
    toSymbolId: symbolId,
    type: 'calls',
  });
  await AstReferenceModel.create({ ...common, symbolId, name: version, range });
  await AstModuleImportModel.create({
    ...common,
    imports: [{ source: version, names: ['item'] }],
  });
}

function normalize<T extends { root: string; relPath: string }>(
  rows: T[] | null,
) {
  return rows
    ?.map((row) => {
      const copy = { ...row };
      delete (copy as Partial<T>).root;
      return copy;
    })
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
}

async function query(root: string) {
  const [symbols, edges, references, imports] = await Promise.all([
    listAstSymbolsByRoot(root),
    listAstEdgesByRoot(root),
    listAstReferencesByRoot(root),
    listAstModuleImportsByRoot(root),
  ]);
  return [
    normalize(symbols),
    normalize(edges),
    normalize(references),
    normalize(imports),
  ];
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test(
  'replica-set delta publication preserves untouched rows, rolls back failures, and matches a full build',
  { timeout: resolveConfiguredTestTimeoutMs(120_000) },
  async () => {
    // This test owns its replica set and never consumes an externally supplied URI.
    const container = await new GenericContainer(
      process.env.CODEINFO_LOCAL_MONGO_IMAGE ?? 'mongo:8.2.9',
    )
      .withCommand(['mongod', '--replSet', 'rs0', '--bind_ip_all'])
      .withExposedPorts(27017)
      .withWaitStrategy(Wait.forLogMessage(/Waiting for connections/))
      .withStartupTimeout(resolveConfiguredTestTimeoutMs(120_000))
      .start();
    const root = `/delta-proof/${randomUUID()}`;
    const fullRoot = `${root}-full`;
    let stage: string | undefined;
    let stageRoot = root;
    try {
      const init = await container.exec([
        'mongosh',
        '--quiet',
        '--eval',
        'rs.initiate({_id:"rs0",members:[{_id:0,host:"localhost:27017"}]})',
      ]);
      assert.equal(init.exitCode, 0, init.output);
      await mongoose.connect(
        `mongodb://${container.getHost()}:${container.getMappedPort(27017)}/ast_delta_proof?directConnection=true`,
        {
          serverSelectionTimeoutMS: resolveConfiguredTestTimeoutMs(60_000),
        },
      );
      await waitForTestCondition(
        async () => {
          const hello = await mongoose.connection
            .db!.admin()
            .command({ hello: 1 });
          return hello.setName === 'rs0' && hello.isWritablePrimary === true;
        },
        { description: 'replica set primary election', timeoutMs: 60_000 },
      );
      await Promise.all([
        AstCoverageModel.init(),
        AstSymbolModel.init(),
        AstEdgeModel.init(),
        AstReferenceModel.init(),
        AstModuleImportModel.init(),
      ]);

      const previous = Array.from({ length: 30 }, (_, i) => `src/file-${i}.ts`);
      const baseline = await beginAstBuild(root, 'baseline');
      stage = baseline;
      for (const file of previous.filter((_, i) => i !== 2 && i !== 3))
        await writeFile(baseline, file, 'old');
      assert.equal(
        await publishAstBuild(
          root,
          baseline,
          coverage(root, previous.length, 2),
        ),
        true,
      );
      stage = undefined;
      const untouched = await AstSymbolModel.findOne({
        root: baseline,
        relPath: previous[5],
      })
        .lean()
        .exec();
      assert.ok(untouched);
      const before = await query(root);
      const touched = [previous[0], previous[1], previous[2], 'src/renamed.ts'];
      const delta = await prepareAstDelta(root, previous, touched);
      assert.ok(delta);
      assert.equal(delta.activeStorageRoot, baseline);
      assert.equal(delta.retainedFailedFileCount, 1);
      stage = await beginAstBuild(root, 'delta');
      await writeFile(stage, previous[0], 'updated');
      await writeFile(stage, previous[2], 'resolved');
      await writeFile(stage, 'src/renamed.ts', 'added');
      assert.equal(
        await publishAstBuild(
          root,
          stage,
          coverage(root, 30, 1),
          () => true,
          delta,
        ),
        false,
      );
      assert.deepEqual(await query(root), before);

      // A duplicate symbol conflicts with an untouched row only in the active
      // root. A real unique index forces the transaction to roll back.
      await writeFile(stage, previous[1], 'conflict', previous[5]);
      await assert.rejects(
        publishAstBuild(root, stage, coverage(root, 30, 1), undefined, delta),
      );
      assert.deepEqual(await query(root), before);
      assert.equal(
        (await AstCoverageModel.findOne({ root }).lean().exec())
          ?.supportedFileCount,
        previous.length,
      );
      await AstSymbolModel.deleteOne({
        root: stage,
        relPath: previous[1],
      }).exec();
      await AstEdgeModel.deleteMany({
        root: stage,
        relPath: previous[1],
      }).exec();
      await AstReferenceModel.deleteMany({
        root: stage,
        relPath: previous[1],
      }).exec();
      await AstModuleImportModel.deleteMany({
        root: stage,
        relPath: previous[1],
      }).exec();
      const pinned = gate();
      const finishRead = gate();
      const secondSelected = gate();
      let selections = 0;
      const reader = readAstSnapshot(
        async () => ({ storageRoot: baseline }),
        async ({ storageRoot }) => {
          pinned.release();
          await finishRead.promise;
          return AstSymbolModel.findOne({
            root: storageRoot,
            relPath: previous[0],
          })
            .lean()
            .exec();
        },
      );
      try {
        await Promise.race([
          pinned.promise,
          reader.then(() => {
            throw new Error('Reader finished before being pinned');
          }),
        ]);
        const writerWaiting = gate();
        let cancelled = false;
        let cancellationComplete = false;
        let subsequentQuery: ReturnType<typeof query> | undefined;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error('Timed out waiting for cancellation wake')),
            resolveConfiguredTestTimeoutMs(30_000),
          );
        });
        const cancelPublication = publishAstBuild(
          root,
          stage,
          coverage(root, 30, 1),
          () => {
            writerWaiting.release();
            return cancelled;
          },
          delta,
        );
        try {
          // The callback runs synchronously before the drain waiter is
          // registered; this continuation runs after registration.
          await Promise.race([
            writerWaiting.promise,
            cancelPublication.then(() => {
              throw new Error('Publication finished before waiting');
            }),
            deadline,
          ]);
          cancelled = true;
          notifySnapshotDrain();
          assert.equal(
            await Promise.race([cancelPublication, deadline]),
            false,
          );
          subsequentQuery = query(root);
          assert.deepEqual(
            await Promise.race([subsequentQuery, deadline]),
            before,
          );
          cancellationComplete = true;
        } finally {
          if (timeout) clearTimeout(timeout);
          if (!cancellationComplete) finishRead.release();
          await Promise.allSettled([
            cancelPublication,
            ...(subsequentQuery ? [subsequentQuery] : []),
          ]);
        }
        const publication = publishAstBuild(
          root,
          stage,
          coverage(root, 30, 1),
          undefined,
          delta,
        );
        const nextReader = readAstSnapshot(
          async () => {
            selections += 1;
            secondSelected.release();
            return { storageRoot: baseline };
          },
          async ({ storageRoot }) =>
            AstSymbolModel.findOne({ root: storageRoot, relPath: previous[0] })
              .lean()
              .exec(),
        );
        try {
          await Promise.race([
            secondSelected.promise,
            publication.then(() => {
              throw new Error(
                'Publication finished while the reader was pinned',
              );
            }),
            nextReader.then(() => {
              throw new Error('Second reader bypassed publication');
            }),
          ]);
          finishRead.release();
          assert.equal((await reader)?.fileHash, 'old');
          assert.equal(await publication, true);
          assert.equal((await nextReader)?.fileHash, 'updated');
          assert.ok(selections >= 2);
        } finally {
          finishRead.release();
          await Promise.allSettled([reader, publication, nextReader]);
        }
      } finally {
        finishRead.release();
        await Promise.allSettled([reader]);
      }
      stage = undefined;
      assert.equal(
        (await AstCoverageModel.findOne({ root }).lean().exec())
          ?.activeStorageRoot,
        baseline,
      );
      assert.equal(
        String(
          (
            await AstSymbolModel.findOne({
              root: baseline,
              relPath: previous[5],
            })
              .lean()
              .exec()
          )?._id,
        ),
        String(untouched._id),
      );

      stageRoot = fullRoot;
      const full = await beginAstBuild(fullRoot, 'full');
      stage = full;
      assert.equal(
        (await AstCoverageModel.findOne({ root }).lean().exec())
          ?.failedFileCount,
        1,
      );
      for (const file of previous.slice(4)) await writeFile(full, file, 'old');
      await writeFile(full, previous[0], 'updated');
      await writeFile(full, previous[2], 'resolved');
      await writeFile(full, 'src/renamed.ts', 'added');
      assert.equal(
        await publishAstBuild(fullRoot, full, coverage(fullRoot, 30, 1)),
        true,
      );
      stage = undefined;
      assert.deepEqual(await query(root), await query(fullRoot));
    } finally {
      try {
        if (stage && mongoose.connection.readyState === 1)
          await abandonAstBuild(stageRoot, stage);
        await waitForAstBuildCleanupForTest();
      } finally {
        try {
          await mongoose.disconnect();
        } finally {
          await container.stop();
        }
      }
    }
  },
);
