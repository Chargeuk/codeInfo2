import { isDeepStrictEqual } from 'node:util';
import mongoose from 'mongoose';
import { sanitizeConversationFlagsForProvider } from '../chat/agentFlags.js';
import type { FlowResumeState } from '../flows/flowState.js';
import { append } from '../logStore.js';
import { baseLogger } from '../logger.js';
import {
  isPrivateAstStorageRoot,
  publishedAstStorageRoot,
  readAstSnapshot,
} from './astBuild.js';
import { AstCoverageModel } from './astCoverage.js';
import { AstEdgeModel } from './astEdge.js';
import { AstModuleImportModel } from './astModuleImport.js';
import { AstReferenceModel } from './astReference.js';
import { AstSymbolModel } from './astSymbol.js';
import {
  Conversation,
  ConversationModel,
  ConversationProvider,
  ConversationSource,
} from './conversation.js';
import {
  type ConversationEventSummary,
  emitConversationDelete,
  emitConversationUpsert,
} from './events.js';
import { IngestFileModel } from './ingestFile.js';
import {
  TurnModel,
  Turn,
  TurnCommandMetadata,
  TurnRole,
  TurnSource,
  TurnStatus,
  TurnRuntimeMetadata,
  TurnTimingMetadata,
  TurnUsageMetadata,
  TurnNativeMetadata,
} from './turn.js';

const repoReadyTimestamp = new Date().toISOString();
export const DEV_0000048_T4_WORKING_FOLDER_STATE_STORED =
  'DEV_0000048_T4_WORKING_FOLDER_STATE_STORED';

append({
  level: 'info',
  message: '0000020 ingest_files repo helpers ready',
  timestamp: repoReadyTimestamp,
  source: 'server',
  context: { module: 'server/src/mongo/repo.ts' },
});

function toConversationEvent(doc: Conversation): ConversationEventSummary {
  return {
    conversationId: doc._id,
    provider: doc.provider,
    model: doc.model,
    title: doc.title,
    agentName: doc.agentName,
    flowName: doc.flowName,
    source: (doc as Conversation).source ?? 'REST',
    lastMessageAt: doc.lastMessageAt,
    archived: doc.archivedAt != null,
    flags: doc.flags ?? {},
  };
}

function mergeConversationMetaFlags(params: {
  provider: ConversationProvider;
  baseFlags?: Record<string, unknown> | null;
  currentFlags?: Record<string, unknown> | null;
  nextFlags?: Record<string, unknown> | null;
  replaceFlags?: boolean;
}): Record<string, unknown> {
  const baseFlags = sanitizeConversationFlagsForProvider(
    params.provider,
    params.baseFlags,
    { preserveFlowState: true },
  );
  const currentFlags = sanitizeConversationFlagsForProvider(
    params.provider,
    params.currentFlags,
    { preserveFlowState: true },
  );
  const nextFlags = sanitizeConversationFlagsForProvider(
    params.provider,
    params.nextFlags,
    { preserveFlowState: true },
  );

  const safeNextFlags = Object.fromEntries(
    Object.entries(nextFlags).filter(
      ([key, value]) =>
        isDeepStrictEqual(currentFlags[key], baseFlags[key]) &&
        value !== undefined,
    ),
  );

  if (params.replaceFlags === true) {
    const next = { ...currentFlags };
    for (const key of Object.keys(currentFlags)) {
      if (
        !(key in nextFlags) &&
        isDeepStrictEqual(currentFlags[key], baseFlags[key])
      ) {
        delete next[key];
      }
    }
    return {
      ...next,
      ...safeNextFlags,
    };
  }

  return {
    ...currentFlags,
    ...safeNextFlags,
  };
}

export interface CreateConversationInput {
  conversationId: string;
  provider: ConversationProvider;
  model: string;
  title: string;
  agentName?: string;
  flowName?: string;
  source?: ConversationSource;
  flags?: Record<string, unknown>;
  lastMessageAt?: Date;
}

export interface UpdateConversationMetaInput {
  conversationId: string;
  title?: string;
  provider?: ConversationProvider;
  model?: string;
  flags?: Record<string, unknown>;
  replaceFlags?: boolean;
  lastMessageAt?: Date;
}

export type UpdateConversationMetaOutcome =
  | { outcome: 'applied'; conversation: Conversation }
  | { outcome: 'not_found' }
  | { outcome: 'retry_exhausted'; conversation: Conversation };

export interface UpdateConversationWorkingFolderInput {
  conversationId: string;
  workingFolder?: string | null;
  expectedWorkingFolder?: string | null;
}

export interface AppendTurnInput {
  conversationId: string;
  role: TurnRole;
  content: string;
  model: string;
  provider: string;
  source?: TurnSource;
  toolCalls?: Record<string, unknown> | null;
  status: TurnStatus;
  command?: TurnCommandMetadata;
  usage?: TurnUsageMetadata;
  timing?: TurnTimingMetadata;
  runtime?: TurnRuntimeMetadata;
  native?: TurnNativeMetadata;
  fork?: Turn['fork'];
  createdAt?: Date;
  firstUpdateAt?: Date;
  lastUpdateAt?: Date;
}

export interface ListConversationsParams {
  conversationId?: string;
  ancestorConversationId?: string;
  limit: number;
  cursor?: string | Date;
  state?: 'active' | 'archived' | 'all';
  includeArchived?: boolean;
  agentName?: string;
  flowName?: string;
}

export interface ListTurnsParams {
  conversationId: string;
  limit: number;
  cursor?: string | Date;
}

export async function createConversation(
  input: CreateConversationInput,
): Promise<Conversation> {
  const doc = new ConversationModel({
    _id: input.conversationId,
    provider: input.provider,
    model: input.model,
    title: input.title,
    agentName: input.agentName,
    flowName: input.flowName,
    source: input.source ?? 'REST',
    flags: sanitizeConversationFlagsForProvider(input.provider, input.flags),
    lastMessageAt: input.lastMessageAt ?? new Date(),
  });

  const saved = await doc.save();
  emitConversationUpsert(toConversationEvent(saved));
  return saved;
}

export async function updateConversationMeta(
  input: UpdateConversationMetaInput,
): Promise<UpdateConversationMetaOutcome> {
  const existing = await ConversationModel.findById(input.conversationId)
    .lean()
    .exec();
  if (!existing) return { outcome: 'not_found' };

  const buildUpdate = (current: Conversation): Partial<Conversation> => {
    const update: Partial<Conversation> = {} as Partial<Conversation>;

    if (input.title !== undefined) update.title = input.title;
    if (input.provider !== undefined) update.provider = input.provider;
    if (input.model !== undefined) update.model = input.model;
    if (input.flags !== undefined) {
      update.flags = mergeConversationMetaFlags({
        provider:
          input.provider ??
          current.provider ??
          ('codex' as ConversationProvider),
        baseFlags: existing?.flags ?? null,
        currentFlags: current.flags ?? null,
        nextFlags: input.flags,
        replaceFlags: input.replaceFlags,
      });
    }
    if (input.lastMessageAt !== undefined)
      update.lastMessageAt = input.lastMessageAt;

    return update;
  };

  let current = existing;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const update = buildUpdate(current);
    const updated = await ConversationModel.findOneAndUpdate(
      {
        _id: input.conversationId,
        updatedAt: current.updatedAt,
      },
      update,
      { new: true },
    ).exec();
    if (updated) {
      emitConversationUpsert(toConversationEvent(updated));
      return { outcome: 'applied', conversation: updated };
    }

    const refreshed = await ConversationModel.findById(input.conversationId)
      .lean()
      .exec();
    if (!refreshed) return { outcome: 'not_found' };
    current = refreshed;
  }

  return { outcome: 'retry_exhausted', conversation: current };
}

export async function updateConversationThreadId({
  conversationId,
  threadId,
}: {
  conversationId: string;
  threadId: string;
}): Promise<Conversation | null> {
  // Avoid Mongoose buffering timeouts when Mongo is unavailable (tests and degraded runtime).
  if (mongoose.connection.readyState !== 1) return null;

  const updated = await ConversationModel.findByIdAndUpdate(
    conversationId,
    { $set: { 'flags.threadId': threadId } },
    { new: true },
  ).exec();
  if (updated) emitConversationUpsert(toConversationEvent(updated));
  return updated;
}

export async function updateConversationFlowState({
  conversationId,
  flow,
}: {
  conversationId: string;
  flow: FlowResumeState;
}): Promise<Conversation | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const updated = await ConversationModel.findByIdAndUpdate(
    conversationId,
    { $set: { 'flags.flow': flow } },
    { new: true },
  ).exec();
  if (updated) emitConversationUpsert(toConversationEvent(updated));
  return updated;
}

export async function updateConversationFlowChildExecution({
  conversationId,
  executionId,
}: {
  conversationId: string;
  executionId: string;
}): Promise<Conversation | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const updated = await ConversationModel.findOneAndUpdate(
    {
      _id: conversationId,
      $expr: {
        $eq: [
          {
            $trim: {
              input: {
                $ifNull: ['$flags.flowChild.executionId', ''],
              },
            },
          },
          '',
        ],
      },
    },
    { $set: { 'flags.flowChild.executionId': executionId } },
    { new: true },
  ).exec();
  if (updated) emitConversationUpsert(toConversationEvent(updated));
  return updated;
}

export async function updateConversationWorkingFolder({
  conversationId,
  workingFolder,
  expectedWorkingFolder,
}: UpdateConversationWorkingFolderInput): Promise<Conversation | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const trimmedWorkingFolder = workingFolder?.trim();
  const trimmedExpectedWorkingFolder = expectedWorkingFolder?.trim();
  const filter = trimmedWorkingFolder
    ? { _id: conversationId }
    : trimmedExpectedWorkingFolder
      ? {
          _id: conversationId,
          'flags.workingFolder': trimmedExpectedWorkingFolder,
        }
      : { _id: conversationId };
  const update = trimmedWorkingFolder
    ? { $set: { 'flags.workingFolder': trimmedWorkingFolder } }
    : { $unset: { 'flags.workingFolder': 1 } };

  const updated = await ConversationModel.findOneAndUpdate(filter, update, {
    new: true,
  }).exec();
  if (updated) {
    append({
      level: 'info',
      message: DEV_0000048_T4_WORKING_FOLDER_STATE_STORED,
      timestamp: new Date().toISOString(),
      source: 'server',
      context: {
        conversationId,
        persistenceMode: 'mongo',
        action: trimmedWorkingFolder ? 'save' : 'clear',
      },
    });
    emitConversationUpsert(toConversationEvent(updated));
  }
  return updated;
}

export async function archiveConversation(
  conversationId: string,
): Promise<Conversation | null> {
  const updated = await ConversationModel.findByIdAndUpdate(
    conversationId,
    { archivedAt: new Date() },
    { new: true },
  ).exec();
  if (updated) emitConversationUpsert(toConversationEvent(updated));
  return updated;
}

export async function restoreConversation(
  conversationId: string,
): Promise<Conversation | null> {
  const updated = await ConversationModel.findByIdAndUpdate(
    conversationId,
    { archivedAt: null },
    { new: true },
  ).exec();
  if (updated) emitConversationUpsert(toConversationEvent(updated));
  return updated;
}

export async function appendTurn(input: AppendTurnInput): Promise<Turn> {
  const createdAt = input.createdAt ?? new Date();
  const turn = await TurnModel.create({
    conversationId: input.conversationId,
    role: input.role,
    content: input.content,
    model: input.model,
    provider: input.provider,
    source: input.source ?? 'REST',
    toolCalls: input.toolCalls ?? null,
    status: input.status,
    command: input.command,
    usage: input.usage,
    timing: input.timing,
    firstUpdateAt: input.firstUpdateAt,
    lastUpdateAt: input.lastUpdateAt,
    runtime: input.runtime,
    native: input.native,
    fork: input.fork,
    createdAt,
  });

  const updated = await ConversationModel.findByIdAndUpdate(
    input.conversationId,
    {
      lastMessageAt: createdAt,
    },
    { new: true },
  ).exec();
  if (updated) emitConversationUpsert(toConversationEvent(updated));

  return turn;
}

export interface ConversationSummary {
  conversationId: string;
  provider: ConversationProvider;
  model: string;
  title: string;
  agentName?: string;
  flowName?: string;
  source: ConversationSource;
  lastMessageAt: Date;
  archived: boolean;
  flags: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export async function listConversations(
  params: ListConversationsParams,
): Promise<{ items: ConversationSummary[] }> {
  const state =
    params.state ??
    (params.includeArchived ? ('all' as const) : ('active' as const));

  const query: Record<string, unknown> = {};
  if (params.conversationId !== undefined) {
    query._id = params.conversationId;
  }
  if (state === 'active') {
    query.archivedAt = null;
  } else if (state === 'archived') {
    query.archivedAt = { $ne: null };
  }

  const agentName = params.agentName;
  const flowName = params.flowName;
  const agentNoneFilter = [
    { agentName: { $exists: false } },
    { agentName: null },
    { agentName: '' },
  ];
  const flowNoneFilter = [
    { flowName: { $exists: false } },
    { flowName: null },
    { flowName: '' },
  ];
  const hasAgentNoneFilter = agentName === '__none__';
  const hasFlowNoneFilter = flowName === '__none__';

  if (hasAgentNoneFilter && hasFlowNoneFilter) {
    query.$and = [{ $or: agentNoneFilter }, { $or: flowNoneFilter }];
    append({
      level: 'info',
      message: 'conversations.filter.chat_only_combined',
      timestamp: new Date().toISOString(),
      source: 'server',
      context: {
        agentName,
        flowName,
      },
    });
  } else {
    if (agentName !== undefined) {
      if (hasAgentNoneFilter) {
        query.$or = agentNoneFilter;
      } else {
        query.agentName = agentName;
      }
    }

    if (flowName !== undefined) {
      if (hasFlowNoneFilter) {
        query.$or = flowNoneFilter;
      } else {
        query.flowName = flowName;
      }
    }
  }

  if (params.ancestorConversationId) {
    query['flags.flowChild.ancestors.conversationId'] =
      params.ancestorConversationId;
    query.$and = [
      ...((query.$and as Record<string, unknown>[]) ?? []),
      { flowName: { $exists: true, $nin: [null, ''] } },
      { agentName: { $in: [null, ''] } },
    ];
  }

  if (params.cursor) {
    query.lastMessageAt = { $lt: toDate(params.cursor) };
  }

  const docs = (await ConversationModel.find(query)
    .sort({ lastMessageAt: -1, _id: -1 })
    .limit(params.limit)
    .lean()) as Conversation[];

  const items: ConversationSummary[] = docs.map((doc) => ({
    conversationId: doc._id,
    provider: doc.provider,
    model: doc.model,
    title: doc.title,
    ...(doc.agentName ? { agentName: doc.agentName } : {}),
    ...(doc.flowName ? { flowName: doc.flowName } : {}),
    source: (doc as Conversation).source ?? 'REST',
    lastMessageAt: doc.lastMessageAt,
    archived: doc.archivedAt != null,
    flags: doc.flags ?? {},
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  }));

  const flowNameCount = items.filter((item) => item.flowName).length;
  append({
    level: 'info',
    message: 'conversations.flowName.mapped',
    timestamp: new Date().toISOString(),
    source: 'server',
    context: {
      flowNameCount,
      totalCount: items.length,
    },
  });

  return { items };
}

export interface TurnSummary {
  turnId: string;
  conversationId: string;
  role: TurnRole;
  content: string;
  model: string;
  provider: string;
  source: TurnSource;
  toolCalls: Record<string, unknown> | null;
  status: TurnStatus;
  command?: TurnCommandMetadata;
  usage?: TurnUsageMetadata;
  timing?: TurnTimingMetadata;
  runtime?: TurnRuntimeMetadata;
  native?: TurnNativeMetadata;
  displayOrder?: number;
  chronologicalOrder?: number;
  fork?: Turn['fork'];
  createdAt: Date;
  firstUpdateAt?: Date;
  lastUpdateAt?: Date;
}

export async function listTurns(
  params: ListTurnsParams,
): Promise<{ items: TurnSummary[] }> {
  const query: Record<string, unknown> = {
    conversationId: params.conversationId,
  };

  if (params.cursor) {
    query.createdAt = { $lt: toDate(params.cursor) };
  }

  const docs = (await TurnModel.find(query)
    .sort({ createdAt: -1, displayOrder: -1, _id: -1 })
    .limit(params.limit)
    .lean()) as Array<Turn & { _id?: unknown }>;

  const items: TurnSummary[] = docs.map((doc) => ({
    turnId: String(doc._id ?? ''),
    conversationId: doc.conversationId,
    role: doc.role,
    content: doc.content,
    model: doc.model,
    provider: doc.provider,
    source: (doc as Turn).source ?? 'REST',
    toolCalls: doc.toolCalls ?? null,
    status: doc.status,
    command: doc.command,
    usage: doc.usage,
    timing: doc.timing,
    firstUpdateAt: doc.firstUpdateAt,
    lastUpdateAt: doc.lastUpdateAt,
    runtime: doc.runtime,
    native: doc.native,
    displayOrder: doc.displayOrder,
    chronologicalOrder: doc.chronologicalOrder,
    fork: doc.fork,
    createdAt: doc.createdAt,
  }));

  return { items };
}

const toForkTurnSummary = (doc: Turn & { _id?: unknown }): TurnSummary => ({
  turnId: String(doc._id ?? ''),
  conversationId: doc.conversationId,
  role: doc.role,
  content: doc.content,
  model: doc.model,
  provider: doc.provider,
  source: (doc as Turn).source ?? 'REST',
  toolCalls: doc.toolCalls ?? null,
  status: doc.status,
  command: doc.command,
  usage: doc.usage,
  timing: doc.timing,
  firstUpdateAt: doc.firstUpdateAt,
  lastUpdateAt: doc.lastUpdateAt,
  runtime: doc.runtime,
  native: doc.native,
  displayOrder: doc.displayOrder,
  chronologicalOrder: doc.chronologicalOrder,
  fork: doc.fork,
  createdAt: doc.createdAt,
});

export async function listAllTurns(
  conversationId: string,
): Promise<{ items: TurnSummary[] }> {
  const docs = (await TurnModel.find({ conversationId })
    // Fork boundaries follow source chronology; display tie breakers can put
    // a later prompt before an earlier answer with the same timestamp. Older
    // copies retain the source IDs, which are a better fallback than new IDs.
    .sort({
      createdAt: -1,
      chronologicalOrder: -1,
      'fork.sourceTurnId': -1,
      _id: -1,
    })
    .lean()) as Array<Turn & { _id?: unknown }>;

  const items = docs.map(toForkTurnSummary);

  return { items };
}

// Fork chronology deliberately differs from transcript display order. Missing
// legacy tie breakers sort before populated values, just as Mongo's sort does.
const forkChronology = {
  createdAt: -1,
  chronologicalOrder: -1,
  'fork.sourceTurnId': -1,
  _id: -1,
} as const;
type ForkCutoff = Turn & { _id: mongoose.Types.ObjectId };
function forkCutoffQuery(turn: ForkCutoff, after = false) {
  const keys = Object.keys(forkChronology);
  const values = [
    turn.createdAt,
    turn.chronologicalOrder,
    turn.fork?.sourceTurnId,
    turn._id,
  ];
  const alternatives: Record<string, unknown>[] = [];
  const equal: Record<string, unknown> = {};
  keys.forEach((key, index) => {
    const value = values[index];
    if (value !== undefined && value !== null) {
      alternatives.push({
        ...equal,
        [key]: { [after ? '$gt' : '$lt']: value },
      });
      if (!after && index > 0 && index < keys.length - 1)
        alternatives.push({ ...equal, [key]: null });
    } else if (after) {
      alternatives.push({ ...equal, [key]: { $ne: null } });
    }
    equal[key] = value ?? null;
  });
  if (!after) alternatives.push(equal);
  return { $or: alternatives };
}

/** Read one fork boundary, or only its chronological display prefix for copying. */
export async function listForkTurns(
  conversationId: string,
  sourceTurnId?: string,
  metadataOnly = false,
): Promise<{ items: TurnSummary[] }> {
  if (sourceTurnId && !mongoose.isValidObjectId(sourceTurnId))
    return { items: [] };
  const projection =
    '_id conversationId role status provider native createdAt chronologicalOrder fork';
  const selected = await TurnModel.findOne({
    conversationId,
    ...(sourceTurnId
      ? { _id: sourceTurnId }
      : { role: 'assistant', status: { $in: ['ok', 'warning'] } }),
  })
    .select(projection)
    .sort(forkChronology)
    .lean()
    .exec();
  if (!selected) return { items: [] };
  let cutoff = selected as ForkCutoff;
  if (!sourceTurnId) {
    // Preserve contiguous handovers following the latest completed response,
    // without reading a later active prompt or the rest of the conversation.
    const next = await TurnModel.findOne({
      conversationId,
      ...forkCutoffQuery(cutoff, true),
      'fork.handover': { $ne: true },
    })
      .select('_id createdAt chronologicalOrder fork')
      .sort({
        createdAt: 1,
        chronologicalOrder: 1,
        'fork.sourceTurnId': 1,
        _id: 1,
      })
      .lean()
      .exec();
    const tail = await TurnModel.findOne({
      conversationId,
      'fork.handover': true,
      $and: [
        forkCutoffQuery(cutoff, true),
        ...(next ? [forkCutoffQuery(next as ForkCutoff)] : []),
      ],
    })
      .select(projection)
      .sort(forkChronology)
      .lean()
      .exec();
    if (tail) cutoff = tail as ForkCutoff;
  }
  let response = selected;
  if (selected.fork?.handover) {
    const preceding = await TurnModel.findOne({
      conversationId,
      ...forkCutoffQuery(cutoff),
      'fork.handover': { $ne: true },
    })
      .select(projection)
      .sort(forkChronology)
      .lean()
      .exec();
    if (!preceding) return { items: [] };
    response = preceding;
  }
  if (
    response.role !== 'assistant' ||
    !['ok', 'warning'].includes(response.status)
  )
    return { items: [] };
  if (metadataOnly) {
    const items = [toForkTurnSummary(response)];
    if (String(cutoff._id) !== String(response._id))
      items.unshift(toForkTurnSummary(cutoff));
    return { items };
  }
  const docs = await TurnModel.find({
    conversationId,
    ...forkCutoffQuery(cutoff),
  })
    .sort(forkChronology)
    .lean()
    .exec();
  return { items: docs.map(toForkTurnSummary) };
}

type ConversationLite = { _id: string; archivedAt?: Date | null };

export type BulkConversationConflict = {
  status: 'conflict';
  invalidIds: string[];
  invalidStateIds: string[];
};

export type BulkConversationUpdateResult =
  | {
      status: 'ok';
      updatedCount: number;
      updatedConversationIds: string[];
    }
  | BulkConversationConflict;

export type BulkConversationDeleteResult =
  | {
      status: 'ok';
      deletedCount: number;
      deletedConversationIds: string[];
    }
  | BulkConversationConflict;

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values));
}

async function validateConversationIds(conversationIds: string[]): Promise<{
  uniqueIds: string[];
  docs: ConversationLite[];
  invalidIds: string[];
}> {
  const uniqueIds = uniqueStrings(conversationIds);
  const docs = (await ConversationModel.find({
    _id: { $in: uniqueIds },
  })
    .select({ _id: 1, archivedAt: 1 })
    .lean()
    .exec()) as ConversationLite[];
  const foundIds = new Set(docs.map((d) => d._id));
  const invalidIds = uniqueIds.filter((id) => !foundIds.has(id));

  return { uniqueIds, docs, invalidIds };
}

export async function bulkArchiveConversations(
  conversationIds: string[],
): Promise<BulkConversationUpdateResult> {
  const { uniqueIds, invalidIds } =
    await validateConversationIds(conversationIds);

  if (invalidIds.length > 0) {
    return { status: 'conflict', invalidIds, invalidStateIds: [] };
  }

  await ConversationModel.updateMany(
    { _id: { $in: uniqueIds } },
    { $set: { archivedAt: new Date() } },
  ).exec();

  const docs = (await ConversationModel.find({
    _id: { $in: uniqueIds },
  })
    .lean()
    .exec()) as Conversation[];
  docs.forEach((doc) => emitConversationUpsert(toConversationEvent(doc)));

  const archivedConversationIds = uniqueIds.filter((id) =>
    docs.some((doc) => doc._id === id && doc.archivedAt != null),
  );

  return {
    status: 'ok',
    updatedCount: archivedConversationIds.length,
    updatedConversationIds: archivedConversationIds,
  };
}

export async function bulkRestoreConversations(
  conversationIds: string[],
): Promise<BulkConversationUpdateResult> {
  const { uniqueIds, invalidIds } =
    await validateConversationIds(conversationIds);

  if (invalidIds.length > 0) {
    return { status: 'conflict', invalidIds, invalidStateIds: [] };
  }

  await ConversationModel.updateMany(
    { _id: { $in: uniqueIds } },
    { $set: { archivedAt: null } },
  ).exec();

  const docs = (await ConversationModel.find({
    _id: { $in: uniqueIds },
  })
    .lean()
    .exec()) as Conversation[];
  docs.forEach((doc) => emitConversationUpsert(toConversationEvent(doc)));

  const restoredConversationIds = uniqueIds.filter((id) =>
    docs.some((doc) => doc._id === id && doc.archivedAt == null),
  );

  return {
    status: 'ok',
    updatedCount: restoredConversationIds.length,
    updatedConversationIds: restoredConversationIds,
  };
}

export async function bulkDeleteConversations(
  conversationIds: string[],
): Promise<BulkConversationDeleteResult> {
  const { uniqueIds, docs, invalidIds } =
    await validateConversationIds(conversationIds);

  const invalidStateIds = docs
    .filter((d) => d.archivedAt == null)
    .map((d) => d._id);

  if (invalidIds.length > 0 || invalidStateIds.length > 0) {
    return { status: 'conflict', invalidIds, invalidStateIds };
  }

  await TurnModel.deleteMany({ conversationId: { $in: uniqueIds } }).exec();
  await ConversationModel.deleteMany({
    _id: { $in: uniqueIds },
  }).exec();

  const remainingIds = new Set(
    (
      (await ConversationModel.find({
        _id: { $in: uniqueIds },
      })
        .select({ _id: 1 })
        .lean()
        .exec()) as Pick<Conversation, '_id'>[]
    ).map((doc) => doc._id),
  );
  const deletedConversationIds = uniqueIds.filter(
    (id) => !remainingIds.has(id),
  );
  deletedConversationIds.forEach((conversationId) =>
    emitConversationDelete(conversationId),
  );

  return {
    status: 'ok',
    deletedCount: deletedConversationIds.length,
    deletedConversationIds,
  };
}

function toDate(value: string | Date): Date {
  return value instanceof Date ? value : new Date(value);
}

export type IngestFileIndexRow = { relPath: string; fileHash: string };

export type AstRange = {
  start: { line: number; column: number };
  end: { line: number; column: number };
};

export type AstSymbolRecord = {
  root: string;
  relPath: string;
  fileHash: string;
  language: string;
  kind: string;
  name: string;
  range: AstRange;
  container?: string;
  symbolId: string;
};

export type AstEdgeRecord = {
  root: string;
  relPath: string;
  fileHash: string;
  fromSymbolId: string;
  toSymbolId: string;
  type: string;
};

export type AstReferenceRecord = {
  root: string;
  relPath: string;
  fileHash: string;
  symbolId?: string;
  name: string;
  kind?: string;
  range: AstRange;
};

export type AstModuleImportRecord = {
  root: string;
  relPath: string;
  fileHash: string;
  imports: { source: string; names: string[] }[];
};

export type AstCoverageRecord = {
  root: string;
  supportedFileCount: number;
  skippedFileCount: number;
  failedFileCount: number;
  lastIndexedAt: Date;
};

function logAstUpsert(root: string) {
  // Ingestion reports throttled progress for private writes at the real root.
  if (isPrivateAstStorageRoot(root)) return;
  const timestamp = new Date().toISOString();
  append({
    level: 'info',
    message: 'DEV-0000032:T2:ast-repo-upsert',
    timestamp,
    source: 'server',
    context: { root },
  });
  baseLogger.info(
    { event: 'DEV-0000032:T2:ast-repo-upsert', root },
    'AST repo upsert',
  );
}

export async function listIngestFilesByRoot(
  root: string,
): Promise<IngestFileIndexRow[] | null> {
  // Avoid Mongoose buffering timeouts when Mongo is unavailable (tests and degraded runtime).
  if (mongoose.connection.readyState !== 1) return null;

  const docs = (await IngestFileModel.find({ root })
    .select({ _id: 0, relPath: 1, fileHash: 1 })
    .lean()
    .exec()) as IngestFileIndexRow[];

  return docs;
}

export async function listAstSymbolsByRoot(
  root: string,
): Promise<AstSymbolRecord[] | null> {
  if (mongoose.connection.readyState !== 1) return null;

  return listPublishedAstRecords(
    root,
    async (storageRoot) =>
      (await AstSymbolModel.find({ root: storageRoot })
        .select({
          _id: 0,
          root: 1,
          relPath: 1,
          fileHash: 1,
          language: 1,
          kind: 1,
          name: 1,
          range: 1,
          container: 1,
          symbolId: 1,
        })
        .lean()
        .exec()) as AstSymbolRecord[],
  );
}

export async function listAstEdgesByRoot(
  root: string,
): Promise<AstEdgeRecord[] | null> {
  if (mongoose.connection.readyState !== 1) return null;

  return listPublishedAstRecords(
    root,
    async (storageRoot) =>
      (await AstEdgeModel.find({ root: storageRoot })
        .select({
          _id: 0,
          root: 1,
          relPath: 1,
          fileHash: 1,
          fromSymbolId: 1,
          toSymbolId: 1,
          type: 1,
        })
        .lean()
        .exec()) as AstEdgeRecord[],
  );
}

export async function listAstReferencesByRoot(
  root: string,
): Promise<AstReferenceRecord[] | null> {
  if (mongoose.connection.readyState !== 1) return null;

  return listPublishedAstRecords(
    root,
    async (storageRoot) =>
      (await AstReferenceModel.find({ root: storageRoot })
        .select({
          _id: 0,
          root: 1,
          relPath: 1,
          fileHash: 1,
          symbolId: 1,
          name: 1,
          kind: 1,
          range: 1,
        })
        .lean()
        .exec()) as AstReferenceRecord[],
  );
}

export async function listAstModuleImportsByRoot(
  root: string,
): Promise<AstModuleImportRecord[] | null> {
  if (mongoose.connection.readyState !== 1) return null;

  return listPublishedAstRecords(
    root,
    async (storageRoot) =>
      (await AstModuleImportModel.find({ root: storageRoot })
        .select({ _id: 0, root: 1, relPath: 1, fileHash: 1, imports: 1 })
        .lean()
        .exec()) as AstModuleImportRecord[],
  );
}

async function listPublishedAstRecords<T extends { root: string }>(
  root: string,
  read: (storageRoot: string) => Promise<T[]>,
): Promise<T[]> {
  if (isPrivateAstStorageRoot(root)) return [];
  return readAstSnapshot(
    async () => {
      const coverage = await AstCoverageModel.findOne({ root })
        .select({ _id: 0, activeStorageRoot: 1 })
        .lean()
        .exec();
      return { storageRoot: publishedAstStorageRoot(root, coverage) };
    },
    async ({ storageRoot }) => {
      const records = await read(storageRoot);
      return storageRoot === root
        ? records
        : records.map((record) => ({ ...record, root }));
    },
  );
}

export async function listAstCoverageByRoot(
  root: string,
): Promise<AstCoverageRecord | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const doc = (await AstCoverageModel.findOne({
    root,
    privateBuildOnly: { $ne: true },
  })
    .select({
      _id: 0,
      root: 1,
      supportedFileCount: 1,
      skippedFileCount: 1,
      failedFileCount: 1,
      lastIndexedAt: 1,
    })
    .lean()
    .exec()) as AstCoverageRecord | null;

  return doc ?? null;
}

export const AST_RECORD_WRITE_BATCH_SIZE = 1000;
export const AST_IMPORT_WRITE_BATCH_SIZE = 500;

export type MongoUpsertBatchTiming = {
  operationCount: number;
  preparationMs: number;
  bulkWriteMs: number;
};

async function writeUpsertBatches<Row, Operation>(
  rows: Row[],
  size: number,
  toOperation: (row: Row) => Operation,
  write: (operations: Operation[]) => Promise<{
    matchedCount: number;
    upsertedCount: number;
  }>,
  onBatch?: (timing: MongoUpsertBatchTiming) => void,
) {
  // Build operations just before sending each batch to bound temporary memory.
  for (let index = 0; index < rows.length; index += size) {
    const preparationStarted = performance.now();
    const operations = rows.slice(index, index + size).map(toOperation);
    const writeStarted = performance.now();
    const result = await write(operations);
    if (result.matchedCount + result.upsertedCount !== operations.length) {
      throw new Error('Mongo bulk upsert did not apply every operation');
    }
    onBatch?.({
      operationCount: operations.length,
      preparationMs: writeStarted - preparationStarted,
      bulkWriteMs: performance.now() - writeStarted,
    });
  }
}

export async function upsertAstSymbols(params: {
  root: string;
  symbols: AstSymbolRecord[];
  onBatch?: (timing: MongoUpsertBatchTiming) => void;
}): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const { root, symbols } = params;
  if (symbols.length === 0) return { ok: true };
  const now = new Date();
  logAstUpsert(root);

  await writeUpsertBatches(
    symbols,
    AST_RECORD_WRITE_BATCH_SIZE,
    (symbol) => ({
      updateOne: {
        filter: { root, symbolId: symbol.symbolId },
        update: {
          $set: {
            relPath: symbol.relPath,
            fileHash: symbol.fileHash,
            language: symbol.language,
            kind: symbol.kind,
            name: symbol.name,
            range: symbol.range,
            container: symbol.container,
            updatedAt: now,
          },
          $setOnInsert: { createdAt: now },
        },
        upsert: true,
      },
    }),
    (operations) => AstSymbolModel.bulkWrite(operations, { ordered: false }),
    params.onBatch,
  );

  return { ok: true };
}

export async function upsertAstEdges(params: {
  root: string;
  edges: AstEdgeRecord[];
  onBatch?: (timing: MongoUpsertBatchTiming) => void;
}): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const { root, edges } = params;
  if (edges.length === 0) return { ok: true };
  const now = new Date();
  logAstUpsert(root);

  await writeUpsertBatches(
    edges,
    AST_RECORD_WRITE_BATCH_SIZE,
    (edge) => ({
      updateOne: {
        filter: {
          root,
          relPath: edge.relPath,
          fileHash: edge.fileHash,
          fromSymbolId: edge.fromSymbolId,
          toSymbolId: edge.toSymbolId,
          type: edge.type,
        },
        update: {
          $setOnInsert: { createdAt: now },
        },
        upsert: true,
      },
    }),
    (operations) => AstEdgeModel.bulkWrite(operations, { ordered: false }),
    params.onBatch,
  );

  return { ok: true };
}

export async function upsertAstReferences(params: {
  root: string;
  references: AstReferenceRecord[];
  onBatch?: (timing: MongoUpsertBatchTiming) => void;
}): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const { root, references } = params;
  if (references.length === 0) return { ok: true };
  const now = new Date();
  logAstUpsert(root);

  await writeUpsertBatches(
    references,
    AST_RECORD_WRITE_BATCH_SIZE,
    (reference) => {
      const filter: Record<string, unknown> = {
        root,
        relPath: reference.relPath,
        fileHash: reference.fileHash,
        name: reference.name,
        'range.start.line': reference.range.start.line,
        'range.start.column': reference.range.start.column,
        'range.end.line': reference.range.end.line,
        'range.end.column': reference.range.end.column,
      };

      if (reference.kind) filter.kind = reference.kind;
      if (reference.symbolId) filter.symbolId = reference.symbolId;

      return {
        updateOne: {
          filter,
          update: {
            $setOnInsert: { createdAt: now },
          },
          upsert: true,
        },
      };
    },
    (operations) => AstReferenceModel.bulkWrite(operations, { ordered: false }),
    params.onBatch,
  );

  return { ok: true };
}

export async function upsertAstModuleImports(params: {
  root: string;
  modules: AstModuleImportRecord[];
  onBatch?: (timing: MongoUpsertBatchTiming) => void;
}): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const { root, modules } = params;
  if (modules.length === 0) return { ok: true };
  const now = new Date();

  await writeUpsertBatches(
    modules,
    AST_IMPORT_WRITE_BATCH_SIZE,
    (moduleImport) => ({
      updateOne: {
        filter: {
          root,
          relPath: moduleImport.relPath,
          fileHash: moduleImport.fileHash,
        },
        update: {
          $set: { imports: moduleImport.imports, updatedAt: now },
          $setOnInsert: { createdAt: now },
        },
        upsert: true,
      },
    }),
    (operations) =>
      AstModuleImportModel.bulkWrite(operations, { ordered: false }),
    params.onBatch,
  );

  return { ok: true };
}

export async function upsertAstCoverage(params: {
  root: string;
  coverage: AstCoverageRecord;
}): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const { root, coverage } = params;
  const now = new Date();

  await AstCoverageModel.updateOne(
    { root },
    {
      $set: {
        supportedFileCount: coverage.supportedFileCount,
        skippedFileCount: coverage.skippedFileCount,
        failedFileCount: coverage.failedFileCount,
        lastIndexedAt: coverage.lastIndexedAt,
        updatedAt: now,
      },
      $setOnInsert: { createdAt: now },
    },
    { upsert: true },
  ).exec();

  return { ok: true };
}

export async function clearAstSymbolsByRoot(
  root: string,
): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  await AstSymbolModel.deleteMany({ root }).exec();
  return { ok: true };
}

export async function clearAstEdgesByRoot(
  root: string,
): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  await AstEdgeModel.deleteMany({ root }).exec();
  return { ok: true };
}

export async function clearAstReferencesByRoot(
  root: string,
): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  await AstReferenceModel.deleteMany({ root }).exec();
  return { ok: true };
}

export async function clearAstModuleImportsByRoot(
  root: string,
): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  await AstModuleImportModel.deleteMany({ root }).exec();
  return { ok: true };
}

export async function clearAstCoverageByRoot(
  root: string,
): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  await AstCoverageModel.deleteMany({ root }).exec();
  return { ok: true };
}

const STALE_AST_DELETE_BATCH_SIZE = 200;

function chunkItems<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

type AstDeleteModelLike = {
  deleteMany: (query: Record<string, unknown>) => {
    exec: () => Promise<unknown>;
  };
  distinct: (
    field: string,
    query: Record<string, unknown>,
  ) => { exec: () => Promise<unknown> };
};

async function deleteStaleAstRecordsByRootFiles(params: {
  model: AstDeleteModelLike;
  root: string;
  files: Array<{ relPath: string; fileHash: string }>;
}) {
  const { model, root, files } = params;
  if (files.length === 0) {
    await model.deleteMany({ root }).exec();
    return;
  }

  const currentRelPaths = new Set(files.map((file) => file.relPath));
  const existingRelPaths = (await model
    .distinct('relPath', { root })
    .exec()) as string[] | undefined;
  const staleRelPaths = (existingRelPaths ?? []).filter(
    (relPath) => !currentRelPaths.has(relPath),
  );

  for (const batch of chunkItems(staleRelPaths, STALE_AST_DELETE_BATCH_SIZE)) {
    await model.deleteMany({ root, relPath: { $in: batch } }).exec();
  }

  for (const batch of chunkItems(files, STALE_AST_DELETE_BATCH_SIZE)) {
    await model
      .deleteMany({
        root,
        $or: batch.map((file) => ({
          relPath: file.relPath,
          fileHash: { $ne: file.fileHash },
        })),
      })
      .exec();
  }
}

export async function deleteStaleAstSymbolsByRootFiles(params: {
  root: string;
  files: Array<{ relPath: string; fileHash: string }>;
}): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const { root, files } = params;
  await deleteStaleAstRecordsByRootFiles({
    model: AstSymbolModel as unknown as AstDeleteModelLike,
    root,
    files,
  });
  return { ok: true };
}

export async function deleteStaleAstEdgesByRootFiles(params: {
  root: string;
  files: Array<{ relPath: string; fileHash: string }>;
}): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const { root, files } = params;
  await deleteStaleAstRecordsByRootFiles({
    model: AstEdgeModel as unknown as AstDeleteModelLike,
    root,
    files,
  });
  return { ok: true };
}

export async function deleteStaleAstReferencesByRootFiles(params: {
  root: string;
  files: Array<{ relPath: string; fileHash: string }>;
}): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const { root, files } = params;
  await deleteStaleAstRecordsByRootFiles({
    model: AstReferenceModel as unknown as AstDeleteModelLike,
    root,
    files,
  });
  return { ok: true };
}

export async function deleteStaleAstModuleImportsByRootFiles(params: {
  root: string;
  files: Array<{ relPath: string; fileHash: string }>;
}): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const { root, files } = params;
  await deleteStaleAstRecordsByRootFiles({
    model: AstModuleImportModel as unknown as AstDeleteModelLike,
    root,
    files,
  });
  return { ok: true };
}

export async function deleteAstSymbolsByRelPaths(params: {
  root: string;
  relPaths: string[];
}): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const { root, relPaths } = params;
  if (relPaths.length === 0) return { ok: true };

  await AstSymbolModel.deleteMany({ root, relPath: { $in: relPaths } }).exec();
  return { ok: true };
}

export async function deleteAstEdgesByRelPaths(params: {
  root: string;
  relPaths: string[];
}): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const { root, relPaths } = params;
  if (relPaths.length === 0) return { ok: true };

  await AstEdgeModel.deleteMany({ root, relPath: { $in: relPaths } }).exec();
  return { ok: true };
}

export async function deleteAstReferencesByRelPaths(params: {
  root: string;
  relPaths: string[];
}): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const { root, relPaths } = params;
  if (relPaths.length === 0) return { ok: true };

  await AstReferenceModel.deleteMany({
    root,
    relPath: { $in: relPaths },
  }).exec();
  return { ok: true };
}

export async function deleteAstModuleImportsByRelPaths(params: {
  root: string;
  relPaths: string[];
}): Promise<{ ok: true } | null> {
  if (mongoose.connection.readyState !== 1) return null;

  const { root, relPaths } = params;
  if (relPaths.length === 0) return { ok: true };

  await AstModuleImportModel.deleteMany({
    root,
    relPath: { $in: relPaths },
  }).exec();
  return { ok: true };
}

export async function upsertIngestFiles(params: {
  root: string;
  files: IngestFileIndexRow[];
  onBatch?: (timing: MongoUpsertBatchTiming) => void;
}): Promise<{ ok: true } | null> {
  // Avoid Mongoose buffering timeouts when Mongo is unavailable (tests and degraded runtime).
  if (mongoose.connection.readyState !== 1) return null;

  const { root, files } = params;
  if (files.length === 0) return { ok: true };
  const now = new Date();

  await writeUpsertBatches(
    files,
    AST_RECORD_WRITE_BATCH_SIZE,
    (file) => ({
      updateOne: {
        filter: { root, relPath: file.relPath },
        update: {
          $set: { fileHash: file.fileHash, updatedAt: now },
          $setOnInsert: { createdAt: now },
        },
        upsert: true,
      },
    }),
    (operations) => IngestFileModel.bulkWrite(operations, { ordered: false }),
    params.onBatch,
  );

  return { ok: true };
}

// Keep delta re-embed deleted-file cleanup from building one unbounded relPath selector.
const INGEST_FILE_REL_PATH_DELETE_BATCH_SIZE = 200;

export async function deleteIngestFilesByRelPaths(params: {
  root: string;
  relPaths: string[];
}): Promise<{ ok: true } | null> {
  // Avoid Mongoose buffering timeouts when Mongo is unavailable (tests and degraded runtime).
  if (mongoose.connection.readyState !== 1) return null;

  const { root } = params;
  const relPaths = uniqueStrings(params.relPaths);
  if (relPaths.length === 0) return { ok: true };

  for (const batch of chunkItems(
    relPaths,
    INGEST_FILE_REL_PATH_DELETE_BATCH_SIZE,
  )) {
    await IngestFileModel.deleteMany({ root, relPath: { $in: batch } }).exec();
  }

  return { ok: true };
}

export async function clearIngestFilesByRoot(
  root: string,
): Promise<{ ok: true } | null> {
  // Avoid Mongoose buffering timeouts when Mongo is unavailable (tests and degraded runtime).
  if (mongoose.connection.readyState !== 1) return null;

  await IngestFileModel.deleteMany({ root }).exec();
  return { ok: true };
}
