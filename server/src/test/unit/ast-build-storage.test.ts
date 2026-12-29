import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import {
  abandonAstBuild,
  AstRebuildRequestError,
  beginAstBuild,
  needsAstRebuild,
  publishAstBuild,
  publishedAstStorageRoot,
  readAstSnapshot,
  recoverAstBuilds,
  requestAstRebuild,
  waitForAstBuildCleanupForTest,
} from '../../mongo/astBuild.js';
import { AstCoverageModel, type AstCoverage } from '../../mongo/astCoverage.js';
import { AstEdgeModel } from '../../mongo/astEdge.js';
import { AstModuleImportModel } from '../../mongo/astModuleImport.js';
import { AstReferenceModel } from '../../mongo/astReference.js';
import { AstSymbolModel } from '../../mongo/astSymbol.js';
import { IngestFileModel } from '../../mongo/ingestFile.js';
import { IngestQueueRequestModel } from '../../mongo/ingestQueueRequest.js';
import {
  listAstCoverageByRoot,
  listAstSymbolsByRoot,
} from '../../mongo/repo.js';
import { mockMongoReadyState } from '../support/mockMongoReadyState.js';
import { waitForTestCondition } from '../support/testTimeouts.js';

type StoredCoverage = Pick<AstCoverage, 'root'> & Partial<AstCoverage>;
type FilterValue = string | null | { $ne: string | boolean };
type CoverageFilter = Partial<Record<keyof AstCoverage, FilterValue>>;
type CoverageUpdate = {
  $set?: Partial<AstCoverage>;
  $setOnInsert?: Partial<AstCoverage>;
  $unset?: Partial<Record<keyof AstCoverage, 1>>;
  $addToSet?: { retiredStorageRoots: string };
  $pull?: { retiredStorageRoots: string };
};

function queryResult<T>(value: T) {
  return { exec: async () => value };
}

function leanResult<T>(value: T) {
  return { lean: () => queryResult(value) };
}

function matches(filter: CoverageFilter, row: StoredCoverage) {
  return Object.entries(filter).every(([key, filterValue]) => {
    const actual = row[key as keyof AstCoverage];
    if (filterValue === null) return actual == null;
    if (typeof filterValue === 'object') return actual !== filterValue.$ne;
    return actual === filterValue;
  });
}

function fakeMongo(t: TestContext) {
  mockMongoReadyState(t, 1);
  const coverage = new Map<string, StoredCoverage>();
  const ingestFiles = new Set<string>();
  const runningJobs = new Set<string>();
  const faults: {
    losePublishReply: boolean;
    failNextDelete: boolean;
    beforeDelete?: (storageRoot: string) => Promise<void>;
  } = { losePublishReply: false, failNextDelete: false };
  const updates: CoverageUpdate[] = [];
  t.mock.method(AstCoverageModel, 'findOne', (filter: CoverageFilter) => {
    const match = Array.from(coverage.values()).find((row) =>
      matches(filter, row),
    );
    const result = leanResult(match ? structuredClone(match) : null);
    return { ...result, select: () => result };
  });
  t.mock.method(
    AstCoverageModel,
    'updateOne',
    (
      filter: CoverageFilter & { root: string },
      update: CoverageUpdate,
      options: { upsert?: boolean } = {},
    ) => ({
      exec: async () => {
        updates.push(update);
        const found = coverage.get(filter.root);
        const current = found && matches(filter, found) ? found : undefined;
        if (!current && !options.upsert) {
          return { acknowledged: true, matchedCount: 0, upsertedCount: 0 };
        }
        assert.ok(
          !found || current,
          'fake does not support conflicting upserts',
        );
        const next = current ?? { root: filter.root, ...update.$setOnInsert };
        Object.assign(next, update.$set);
        for (const key of Object.keys(update.$unset ?? {}) as Array<
          Exclude<keyof AstCoverage, 'root'>
        >) {
          delete next[key];
        }
        if (update.$addToSet) {
          next.retiredStorageRoots = Array.from(
            new Set([
              ...(next.retiredStorageRoots ?? []),
              update.$addToSet.retiredStorageRoots,
            ]),
          );
        }
        if (update.$pull) {
          next.retiredStorageRoots = next.retiredStorageRoots?.filter(
            (key) => key !== update.$pull?.retiredStorageRoots,
          );
        }
        coverage.set(filter.root, next);
        if (faults.losePublishReply && update.$set?.activeStorageRoot) {
          faults.losePublishReply = false;
          throw new Error('lost acknowledgement');
        }
        return {
          acknowledged: true,
          matchedCount: Number(!!current),
          upsertedCount: Number(!current),
        };
      },
    }),
  );
  t.mock.method(AstCoverageModel, 'find', () => ({
    lean: () => ({
      cursor: async function* () {
        for (const row of coverage.values()) {
          if (row.buildingStorageRoot || row.retiredStorageRoots?.length) {
            yield structuredClone(row);
          }
        }
      },
    }),
  }));
  t.mock.method(IngestFileModel, 'exists', ({ root }: { root: string }) =>
    queryResult(ingestFiles.has(root) ? { _id: 'file' } : null),
  );
  t.mock.method(
    IngestQueueRequestModel,
    'exists',
    ({
      canonicalTargetPath,
      queueState,
    }: {
      canonicalTargetPath: string;
      queueState: string;
    }) => {
      assert.equal(queueState, 'running');
      return queryResult(
        runningJobs.has(canonicalTargetPath) ? { _id: 'job' } : null,
      );
    },
  );

  const collections = [
    AstSymbolModel,
    AstEdgeModel,
    AstReferenceModel,
    AstModuleImportModel,
  ].map((model) => {
    const rows = new Map<string, string[]>();
    const deletions: Array<{ root: string; ids: string[] }> = [];
    t.mock.method(model, 'find', ({ root }: { root: string }) => ({
      select: () => {
        const matching = (rows.get(root) ?? []).map((_id) => ({ root, _id }));
        return {
          ...leanResult(matching),
          limit: (size: number) => leanResult(matching.slice(0, size)),
        };
      },
    }));
    t.mock.method(
      model,
      'deleteMany',
      ({ root, _id }: { root: string; _id: { $in: string[] } }) => ({
        exec: async () => {
          await faults.beforeDelete?.(root);
          if (faults.failNextDelete) {
            faults.failNextDelete = false;
            throw new Error('simulated cleanup failure');
          }
          const ids = _id.$in;
          const prior = rows.get(root) ?? [];
          const remaining = prior.filter((id) => !ids.includes(id));
          rows.set(root, remaining);
          deletions.push({ root, ids });
          return {
            acknowledged: true,
            deletedCount: prior.length - remaining.length,
          };
        },
      }),
    );
    return { rows, deletions };
  });
  return { coverage, collections, faults, ingestFiles, runningJobs, updates };
}

function coverageFor(root: string, supportedFileCount = 1) {
  return {
    root,
    supportedFileCount,
    skippedFileCount: 0,
    failedFileCount: 0,
    lastIndexedAt: new Date('2026-01-01T00:00:00Z'),
  };
}

function generatedRoot(root: string) {
  const identity = createHash('sha256').update(root).digest('hex');
  return `ast-build:${identity}:${randomUUID()}`;
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

test('publication switches coverage and pointer together, retaining a legacy reader and bounding cleanup', async (t) => {
  const db = fakeMongo(t);
  const root = '/repo/legacy';
  const other = '/repo/other';
  db.coverage.set(root, coverageFor(root, 4));
  for (const { rows } of db.collections) {
    rows.set(
      root,
      Array.from({ length: 1001 }, (_, index) => `old-${index}`),
    );
    rows.set(other, ['unrelated']);
  }
  const build = await beginAstBuild(root, 'same-job');
  for (const { rows } of db.collections) rows.set(build, ['ready']);
  assert.equal(db.coverage.get(root)?.activeStorageRoot, undefined);
  assert.equal(db.coverage.get(root)?.supportedFileCount, 4);
  assert.equal(await needsAstRebuild(root), true);

  const selected = gate();
  const finishSelect = gate();
  const readStarted = gate();
  const finishRead = gate();
  const reader = readAstSnapshot(
    async () => {
      const storageRoot = publishedAstStorageRoot(root, db.coverage.get(root));
      selected.open();
      await finishSelect.wait;
      return { storageRoot };
    },
    async ({ storageRoot }) => {
      readStarted.open();
      await finishRead.wait;
      return db.collections[0].rows.get(storageRoot)?.length;
    },
  );

  try {
    await selected.wait;
    assert.equal(
      await publishAstBuild(root, build, coverageFor(root, 1)),
      true,
    );
    const switchUpdate = db.updates.find(
      (update) => update.$set?.activeStorageRoot,
    );
    assert.equal(switchUpdate?.$set?.activeStorageRoot, build);
    assert.equal(switchUpdate?.$set?.supportedFileCount, 1);
    assert.equal(switchUpdate?.$set?.rebuildRequired, false);
    assert.ok(db.collections.every(({ deletions }) => deletions.length === 0));
    finishSelect.open();
    await readStarted.wait;
    await recoverAstBuilds();
    await waitForAstBuildCleanupForTest();
    assert.ok(
      db.collections.every(({ rows }) => rows.get(root)?.length === 1001),
    );
  } finally {
    finishSelect.open();
    finishRead.open();
    await reader;
    await abandonAstBuild(root, build);
  }

  assert.equal(await reader, 1001);
  assert.equal(await needsAstRebuild(root), false);
  assert.equal((await listAstSymbolsByRoot(root))?.[0].root, root);
  assert.deepEqual(await listAstSymbolsByRoot(build), []);
  for (const { rows, deletions } of db.collections) {
    assert.deepEqual(
      deletions.map(({ root, ids }) => [root, ids.length]),
      [
        [root, 500],
        [root, 500],
        [root, 1],
      ],
    );
    assert.deepEqual(rows.get(build), ['ready']);
    assert.deepEqual(rows.get(other), ['unrelated']);
  }
});

test('cancelled first build stays invisible and retry clears the durable marker only on publication', async (t) => {
  const db = fakeMongo(t);
  const root = '/repo/first';
  const build = await beginAstBuild(root, 'same-run');
  for (const { rows } of db.collections) rows.set(build, ['partial']);
  assert.equal(await listAstCoverageByRoot(root), null);
  assert.equal(
    await publishAstBuild(root, build, coverageFor(root), () => true),
    false,
  );
  await abandonAstBuild(root, build);
  assert.equal(await listAstCoverageByRoot(root), null);
  assert.equal(await needsAstRebuild(root), true);
  assert.ok(db.collections.every(({ rows }) => !rows.get(build)?.length));
  assert.equal(db.coverage.get(root)?.buildingStorageRoot, undefined);

  const replacement = await beginAstBuild(root, 'same-run');
  assert.notEqual(replacement, build);
  try {
    await abandonAstBuild(root, build);
    assert.equal(db.coverage.get(root)?.buildingStorageRoot, replacement);
    db.faults.losePublishReply = true;
    assert.equal(
      await publishAstBuild(root, replacement, coverageFor(root)),
      true,
    );
    assert.equal(await needsAstRebuild(root), false);
    assert.equal(db.coverage.get(root)?.activeStorageRoot, replacement);
  } finally {
    await abandonAstBuild(root, replacement);
  }
});

test('startup reclaims abandoned storage, retries cleanup failures, and rejects foreign keys', async (t) => {
  const db = fakeMongo(t);
  const root = '/repo/recovery';
  const stale = generatedRoot(root);
  const live = generatedRoot(root);
  const foreign = generatedRoot('/repo/other-recovery');
  db.coverage.set(root, {
    ...coverageFor(root),
    activeStorageRoot: live,
    buildingStorageRoot: stale,
    rebuildRequired: true,
    retiredStorageRoots: [foreign, live],
  });
  for (const { rows } of db.collections) {
    rows.set(stale, ['stale']);
    rows.set(live, ['published']);
    rows.set(foreign, ['foreign']);
  }
  db.faults.failNextDelete = true;
  await recoverAstBuilds();
  await waitForAstBuildCleanupForTest();
  assert.equal(db.coverage.get(root)?.buildingStorageRoot, undefined);
  assert.ok(db.coverage.get(root)?.retiredStorageRoots?.includes(stale));
  assert.equal(await needsAstRebuild(root), true);
  await recoverAstBuilds();
  await waitForAstBuildCleanupForTest();
  assert.ok(!db.coverage.get(root)?.retiredStorageRoots?.includes(stale));
  for (const { deletions, rows } of db.collections) {
    assert.deepEqual(deletions, [{ root: stale, ids: ['stale'] }]);
    assert.deepEqual(rows.get(live), ['published']);
    assert.deepEqual(rows.get(foreign), ['foreign']);
  }
});

test('startup retires every interrupted build while row deletion stays in one background queue', async (t) => {
  const db = fakeMongo(t);
  const roots = ['/repo/recovery-first', '/repo/recovery-second'];
  const retired = roots.map((root) => {
    const storageRoot = generatedRoot(root);
    db.coverage.set(root, {
      ...coverageFor(root),
      buildingStorageRoot: storageRoot,
    });
    for (const { rows } of db.collections) rows.set(storageRoot, ['partial']);
    return storageRoot;
  });
  const releaseDelete = gate();
  const deleting: string[] = [];
  db.faults.beforeDelete = async (storageRoot) => {
    deleting.push(storageRoot);
    await releaseDelete.wait;
  };

  let recovered = false;
  const recovery = recoverAstBuilds().finally(() => {
    recovered = true;
  });
  const settledRecovery = Promise.allSettled([recovery]);
  try {
    await waitForTestCondition(() => recovered && deleting.length > 0, {
      description: 'startup retirement to finish with a deletion still blocked',
    });
    await recovery;
    assert.deepEqual(deleting, [retired[0]]);
    for (const [index, root] of roots.entries()) {
      const state = db.coverage.get(root);
      assert.equal(state?.buildingStorageRoot, undefined);
      assert.equal(state?.rebuildRequired, true);
      assert.deepEqual(state?.retiredStorageRoots, [retired[index]]);
    }
  } finally {
    releaseDelete.open();
    await settledRecovery;
    await waitForAstBuildCleanupForTest();
  }

  assert.deepEqual(deleting, [
    ...Array<string>(4).fill(retired[0]),
    ...Array<string>(4).fill(retired[1]),
  ]);
  for (const root of roots) {
    assert.deepEqual(db.coverage.get(root)?.retiredStorageRoots, []);
  }
  for (const { rows } of db.collections) {
    assert.ok(retired.every((key) => rows.get(key)?.length === 0));
  }
});

test('admin rebuild requires exact repository identity and guards durable active ingest', async (t) => {
  const db = fakeMongo(t);
  const root = '/repo/admin';
  await assert.rejects(requestAstRebuild(root), AstRebuildRequestError);
  db.ingestFiles.add(root);
  await assert.rejects(
    requestAstRebuild('/repo/../repo/admin'),
    AstRebuildRequestError,
  );
  db.runningJobs.add(root);
  await assert.rejects(requestAstRebuild(root), /ingest is active/);
  db.runningJobs.delete(root);

  await requestAstRebuild(root);
  assert.equal(await needsAstRebuild(root), true);
  assert.equal(await listAstCoverageByRoot(root), null);
  const build = await beginAstBuild(root, 'job');
  try {
    await assert.rejects(requestAstRebuild(root), /ingest is active/);
    await recoverAstBuilds();
    assert.equal(db.coverage.get(root)?.buildingStorageRoot, build);
  } finally {
    await abandonAstBuild(root, build);
  }
});
