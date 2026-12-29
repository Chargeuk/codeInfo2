import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import mongoose, { type Model } from 'mongoose';
import { baseLogger } from '../logger.js';
import { type AstCoverage, AstCoverageModel } from './astCoverage.js';
import { AstEdgeModel } from './astEdge.js';
import { AstModuleImportModel } from './astModuleImport.js';
import { AstReferenceModel } from './astReference.js';
import { AstSymbolModel } from './astSymbol.js';
import { IngestFileModel } from './ingestFile.js';
import { IngestQueueRequestModel } from './ingestQueueRequest.js';
import type { AstCoverageRecord } from './repo.js';

const STORAGE_ROOT_PREFIX = 'ast-build:';
const CLEANUP_BATCH_SIZE = 500;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

// In this deployment one server owns its database. Its readers and writers
// share these pins so a publish can move the pointer while old readers finish.
const activeBuilds = new Map<string, string>();
const readersByStorageRoot = new Map<string, number>();
const deferredCleanupRoots = new Set<string>();
let cleanupTail = Promise.resolve();
let readersSelecting = 0;

export class AstRebuildRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AstRebuildRequestError';
  }
}

function storagePrefix(root: string) {
  return (
    STORAGE_ROOT_PREFIX + createHash('sha256').update(root).digest('hex') + ':'
  );
}

export function isPrivateAstStorageRoot(value: string) {
  return value.startsWith(STORAGE_ROOT_PREFIX);
}

function belongsToRoot(root: string, storageRoot: string) {
  const prefix = storagePrefix(root);
  return (
    storageRoot.startsWith(prefix) &&
    UUID_PATTERN.test(storageRoot.slice(prefix.length))
  );
}

function assertBuildTarget(root: string, storageRoot: string) {
  if (!isAbsolute(root) || !belongsToRoot(root, storageRoot)) {
    throw new Error('Invalid AST build target');
  }
}

type AstCoverageState = Pick<AstCoverage, 'activeStorageRoot'>;

export function publishedAstStorageRoot(
  root: string,
  state?: AstCoverageState | null,
) {
  if (state?.activeStorageRoot === undefined) return root;
  assertBuildTarget(root, state.activeStorageRoot);
  return state.activeStorageRoot;
}

export async function readAstSnapshot<
  Snapshot extends { storageRoot: string },
  Result,
>(
  select: () => Promise<Snapshot>,
  read: (snapshot: Snapshot) => Promise<Result>,
): Promise<Result> {
  // Protect the time between Mongo selecting a coverage document and the
  // caller pinning its storage root. Publication may finish in that interval.
  readersSelecting += 1;
  let snapshot: Snapshot;
  try {
    snapshot = await select();
    const { storageRoot } = snapshot;
    readersByStorageRoot.set(
      storageRoot,
      (readersByStorageRoot.get(storageRoot) ?? 0) + 1,
    );
  } finally {
    readersSelecting -= 1;
    if (readersSelecting === 0) resumeDeferredCleanup();
  }

  try {
    return await read(snapshot);
  } finally {
    const { storageRoot } = snapshot;
    const count = readersByStorageRoot.get(storageRoot) ?? 0;
    if (count <= 1) {
      readersByStorageRoot.delete(storageRoot);
      resumeDeferredCleanup();
    } else {
      readersByStorageRoot.set(storageRoot, count - 1);
    }
  }
}

function resumeDeferredCleanup() {
  if (readersSelecting !== 0) return;
  for (const root of deferredCleanupRoots) {
    deferredCleanupRoots.delete(root);
    void queueCleanup(root);
  }
}

function requireConnection() {
  if (mongoose.connection.readyState !== 1) {
    throw new Error('AST build storage is unavailable');
  }
}

function readCoverage(root: string) {
  return AstCoverageModel.findOne({ root }).lean().exec();
}

function releaseBuild(root: string, storageRoot: string) {
  if (activeBuilds.get(root) === storageRoot) {
    activeBuilds.delete(root);
  }
}

export async function beginAstBuild(
  root: string,
  runId: string,
): Promise<string> {
  requireConnection();
  if (activeBuilds.has(root)) throw new Error('AST build is already active');
  const storageRoot = storagePrefix(root) + randomUUID();
  assertBuildTarget(root, storageRoot);
  activeBuilds.set(root, storageRoot);
  try {
    const current = await readCoverage(root);
    const previous = current?.buildingStorageRoot;
    if (previous != null) assertBuildTarget(root, previous);
    const now = new Date();
    // Register the private target and retry marker before writing any AST
    // rows. A retry may retire an interrupted attempt, even with the same run ID.
    const result = await AstCoverageModel.updateOne(
      { root, buildingStorageRoot: previous ?? null },
      {
        $set: {
          buildingStorageRoot: storageRoot,
          buildingRunId: runId,
          rebuildRequired: true,
        },
        $setOnInsert: {
          privateBuildOnly: true,
          createdAt: now,
          updatedAt: now,
        },
        ...(previous ? { $addToSet: { retiredStorageRoots: previous } } : {}),
      },
      { upsert: !current, timestamps: false },
    ).exec();
    if (
      !result.acknowledged ||
      result.matchedCount + result.upsertedCount !== 1
    ) {
      throw new Error('AST build could not acquire its storage target');
    }
    // A fresh storage key lets the retry proceed while old rows are deleted.
    if (previous || current?.retiredStorageRoots?.length)
      void queueCleanup(root);
    return storageRoot;
  } catch (error) {
    releaseBuild(root, storageRoot);
    throw error;
  }
}

export async function publishAstBuild(
  root: string,
  storageRoot: string,
  coverage: AstCoverageRecord,
  shouldCancel?: () => boolean,
): Promise<boolean> {
  requireConnection();
  assertBuildTarget(root, storageRoot);
  if (coverage.root !== root || activeBuilds.get(root) !== storageRoot) {
    throw new Error('AST build no longer owns the publication target');
  }

  const current = await readCoverage(root);
  if (!current || current.buildingStorageRoot !== storageRoot) {
    throw new Error('AST build no longer owns the publication target');
  }
  const previous = current.privateBuildOnly
    ? null
    : publishedAstStorageRoot(root, current);
  if (shouldCancel?.()) return false;
  try {
    // Coverage and its pointer must move together. Once submitted, the result
    // of this update determines whether the old or complete new AST is visible.
    const result = await AstCoverageModel.updateOne(
      { root, buildingStorageRoot: storageRoot },
      {
        $set: {
          activeStorageRoot: storageRoot,
          privateBuildOnly: false,
          rebuildRequired: false,
          supportedFileCount: coverage.supportedFileCount,
          skippedFileCount: coverage.skippedFileCount,
          failedFileCount: coverage.failedFileCount,
          lastIndexedAt: coverage.lastIndexedAt,
        },
        $unset: { buildingStorageRoot: 1, buildingRunId: 1 },
        ...(previous ? { $addToSet: { retiredStorageRoots: previous } } : {}),
      },
    ).exec();
    if (!result.acknowledged || result.matchedCount !== 1) {
      throw new Error('AST coverage publication was incomplete');
    }
  } catch (error) {
    // A transport error may come after Mongo committed the switch. The pointer,
    // if readable, provides a definitive result without republishing anything.
    const confirmed = await readCoverage(root).catch(() => null);
    if (confirmed?.activeStorageRoot !== storageRoot) throw error;
  }
  releaseBuild(root, storageRoot);
  // The switch is complete. Deleting a large prior version can finish in the
  // background because its retirement is recorded durably in the same switch.
  if (previous || current.retiredStorageRoots?.length) void queueCleanup(root);
  return true;
}

async function retireBuild(root: string, storageRoot: string) {
  assertBuildTarget(root, storageRoot);
  const result = await AstCoverageModel.updateOne(
    {
      root,
      buildingStorageRoot: storageRoot,
      activeStorageRoot: { $ne: storageRoot },
    },
    {
      $set: { rebuildRequired: true },
      $unset: { buildingStorageRoot: 1, buildingRunId: 1 },
      $addToSet: { retiredStorageRoots: storageRoot },
    },
    { timestamps: false },
  ).exec();
  if (!result.acknowledged)
    throw new Error('AST build retirement was incomplete');
}

export async function abandonAstBuild(
  root: string,
  storageRoot: string,
): Promise<void> {
  try {
    requireConnection();
    // An unknown publish result or a stale callback must never retire the
    // live pointer or the next builder's target.
    await retireBuild(root, storageRoot);
  } finally {
    releaseBuild(root, storageRoot);
  }
  await queueCleanup(root);
}

export async function needsAstRebuild(root: string): Promise<boolean> {
  if (mongoose.connection.readyState !== 1) return false;
  return (await readCoverage(root))?.rebuildRequired === true;
}

export async function requestAstRebuild(root: string): Promise<void> {
  requireConnection();
  if (!isAbsolute(root) || resolve(root) !== root || root.includes('\0')) {
    throw new AstRebuildRequestError(
      'Choose an exact canonical repository root.',
    );
  }

  const current = await readCoverage(root);
  if (!current && !(await IngestFileModel.exists({ root }).exec())) {
    throw new AstRebuildRequestError('No stored repository matches that root.');
  }
  const active = await IngestQueueRequestModel.exists({
    canonicalTargetPath: root,
    queueState: 'running',
  }).exec();
  if (active || activeBuilds.has(root) || current?.buildingStorageRoot) {
    throw new AstRebuildRequestError(
      'An ingest is active for that repository.',
    );
  }

  const now = new Date();
  // The exact-root guard also catches a build that starts during the preflight.
  const result = await AstCoverageModel.updateOne(
    { root, buildingStorageRoot: null },
    {
      $set: { rebuildRequired: true },
      $setOnInsert: { privateBuildOnly: true, createdAt: now, updatedAt: now },
    },
    { upsert: !current, timestamps: false },
  )
    .exec()
    .catch((error: unknown) => {
      if (
        typeof error === 'object' &&
        error &&
        'code' in error &&
        error.code === 11000
      ) {
        throw new AstRebuildRequestError(
          'An ingest is active for that repository.',
        );
      }
      throw error;
    });
  if (!result.acknowledged)
    throw new Error('AST rebuild request was incomplete');
  if (result.matchedCount + result.upsertedCount !== 1) {
    throw new AstRebuildRequestError(
      'The repository changed during the request. Try again.',
    );
  }
}

function queueCleanup(root: string): Promise<void> {
  // Each repository can have large retired versions. Use one worker so startup
  // recovery cannot fan out deletions across all repositories at once.
  cleanupTail = cleanupTail.then(async () => {
    const started = performance.now();
    try {
      const storageCount = await cleanupRetiredAst(root);
      if (storageCount > 0) {
        baseLogger.info(
          {
            event: 'ast-build-cleanup-complete',
            root,
            storageCount,
            durationMs: Math.round(performance.now() - started),
          },
          'Retired AST storage removed',
        );
      }
    } catch (error) {
      // Cleanup can be retried at startup or on the next build. Publication must
      // stay successful once the switch is durable.
      baseLogger.warn(
        {
          event: 'ast-build-cleanup-deferred',
          root,
          durationMs: Math.round(performance.now() - started),
          error: error instanceof Error ? error.name : undefined,
        },
        'AST build cleanup will retry at startup or on a later build',
      );
    }
  });
  return cleanupTail;
}

export async function waitForAstBuildCleanupForTest(): Promise<void> {
  let pending: Promise<void>;
  do {
    pending = cleanupTail;
    await pending;
  } while (pending !== cleanupTail);
}

async function deleteRows<T>(model: Model<T>, storageRoot: string) {
  for (;;) {
    const rows = await model
      .find({ root: storageRoot })
      .select({ _id: 1 })
      .limit(CLEANUP_BATCH_SIZE)
      .lean()
      .exec();
    if (rows.length === 0) return;
    const result = await model
      .deleteMany({
        root: storageRoot,
        _id: { $in: rows.map((row) => row._id) },
      })
      .exec();
    if (!result.acknowledged || result.deletedCount !== rows.length) {
      throw new Error('AST build cleanup was incomplete');
    }
  }
}

async function cleanupRetiredAst(root: string) {
  requireConnection();
  const current = await readCoverage(root);
  if (!current || !isAbsolute(root)) return 0;
  let storageCount = 0;
  for (const storageRoot of current.retiredStorageRoots ?? []) {
    // Retired keys never become active again. The real root may be purged only
    // after this repository has a verified published replacement.
    if (
      storageRoot === current.activeStorageRoot ||
      storageRoot === current.buildingStorageRoot ||
      storageRoot === activeBuilds.get(root)
    )
      continue;
    const verified =
      storageRoot === root
        ? !current.privateBuildOnly &&
          current.activeStorageRoot !== undefined &&
          belongsToRoot(root, current.activeStorageRoot)
        : belongsToRoot(root, storageRoot);
    if (!verified) {
      baseLogger.warn(
        { event: 'ast-build-cleanup-invalid-scope', root },
        'AST build cleanup scope could not be verified',
      );
      continue;
    }
    if (readersSelecting > 0 || readersByStorageRoot.has(storageRoot)) {
      deferredCleanupRoots.add(root);
      continue;
    }
    await deleteRows(AstSymbolModel, storageRoot);
    await deleteRows(AstEdgeModel, storageRoot);
    await deleteRows(AstReferenceModel, storageRoot);
    await deleteRows(AstModuleImportModel, storageRoot);
    const result = await AstCoverageModel.updateOne(
      {
        root,
        activeStorageRoot: { $ne: storageRoot },
        buildingStorageRoot: { $ne: storageRoot },
      },
      { $pull: { retiredStorageRoots: storageRoot } },
      { timestamps: false },
    ).exec();
    if (!result.acknowledged || result.matchedCount !== 1) {
      throw new Error('AST build cleanup accounting was incomplete');
    }
    storageCount += 1;
  }
  return storageCount;
}

export async function recoverAstBuilds(): Promise<void> {
  if (mongoose.connection.readyState !== 1) return;
  const cursor = AstCoverageModel.find({
    $or: [
      { buildingStorageRoot: { $type: 'string' } },
      { 'retiredStorageRoots.0': { $exists: true } },
    ],
  })
    .lean()
    .cursor({ batchSize: 100 });
  for await (const coverage of cursor) {
    try {
      const { root, buildingStorageRoot } = coverage;
      if (buildingStorageRoot && !activeBuilds.has(root)) {
        await retireBuild(root, buildingStorageRoot);
      }
      // Queue replay can proceed once interrupted storage is retired durably.
      // The server does not need to finish deleting rows before it can listen.
      void queueCleanup(root);
    } catch {
      baseLogger.warn(
        { event: 'ast-build-recovery-deferred', root: coverage.root },
        'AST build recovery deferred',
      );
    }
  }
}
