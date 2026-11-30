import type { UnreadSnapshot } from '../db/repo/ai-analysis-jobs.js';
import type { ExportMessageRow } from '../db/repo/messages.js';
import type { AiAnalysisContext } from './ai-analysis-context.js';
import { type ConversationAiInput, type ConversationSampling } from '../llm/conversation.js';
import type { AiConversationBody } from '../viewer/contracts/ai.js';
import { createApiError } from '../viewer/contracts/common.js';
import { parseDayRange } from '../time.js';
import type { ConversationSearchScope } from '../viewer/services/ai-search-tool.js';
import { localScheduleClock } from '../ai-summary-schedules/time.js';

export const HISTORICAL_SUMMARY_MESSAGE_LIMIT: number = 100_000;

export interface AiConversationError {
  statusCode: number;
  body: { code: string; error: string };
}

export interface AiConversationQuery {
  ownerUserId: string;
  accountId: string;
  groupId: string;
  messageIds?: string[];
  from?: number;
  to?: number;
}

export interface AiConversationInspection {
  group: { accountId: string; groupId: string; name: string };
  query: AiConversationQuery;
  fromTs?: number;
  toTs?: number;
  totalMessageCount: number;
}

export interface LoadedAiConversation {
  input: ConversationAiInput;
  sampledMessageCount: number;
  truncated: boolean;
  searchScope: ConversationSearchScope;
}

export interface LoadAiConversationOptions {
  messageLimit?: number;
  unreadSnapshot?: UnreadSnapshot | null;
}

/** Validate the owner-scoped range and perform only the cheap message count. */
export async function inspectAiConversation(
  requestBody: AiConversationBody,
  context: AiAnalysisContext,
  ownerUserId: string,
  timeZone: string = context.config.timezone,
  unreadSnapshot?: UnreadSnapshot | null,
): Promise<AiConversationInspection | { error: AiConversationError }> {
  const range: ReturnType<typeof parseDayRange> = parseDayRange(requestBody.from, requestBody.to, timeZone);
  if (!range.ok) {
    return { error: { statusCode: 400, body: createApiError(range.code, range.error) } };
  }
  const group: Awaited<ReturnType<typeof context.db.groups.getGroup>> = await context.db.groups.getGroup(
    requestBody.accountId,
    requestBody.groupId,
    ownerUserId,
  );
  if (!group) {
    return {
      error: {
        statusCode: 404,
        body: createApiError('GROUP_NOT_FOUND', 'The requested group was not found'),
      },
    };
  }
  const query: AiConversationQuery = {
    ownerUserId,
    accountId: requestBody.accountId,
    groupId: requestBody.groupId,
    ...(unreadSnapshot ? { messageIds: unreadSnapshot.ids } : { from: range.fromTs, to: range.toTs }),
  };
  return {
    group,
    query,
    fromTs: range.fromTs,
    toTs: range.toTs,
    totalMessageCount: unreadSnapshot?.total ?? (await context.db.messages.countMessages(query)),
  };
}

/** Load the bounded evidence sample after the worker has acquired its slot. */
export async function loadAiConversation(
  requestBody: AiConversationBody,
  context: AiAnalysisContext,
  ownerUserId: string,
  timeZone: string = context.config.timezone,
  options: LoadAiConversationOptions = {},
): Promise<LoadedAiConversation | { error: AiConversationError }> {
  const inspection: Awaited<ReturnType<typeof inspectAiConversation>> = await inspectAiConversation(
    requestBody,
    context,
    ownerUserId,
    timeZone,
    options.unreadSnapshot,
  );
  if ('error' in inspection) return inspection;
  const [currentEpoch, gapCounts, messages]: [
    number,
    Array<{ groupId: string; openGapCount: number }>,
    ExportMessageRow[],
  ] = await Promise.all([
    context.db.groups.currentEpoch(),
    context.db.groups.getOpenGapCounts(requestBody.accountId, ownerUserId),
    context.db.messages.sampleMessagesAcrossRange(
      {
        ...inspection.query,
        limit: Math.max(context.config.llm.maxMessages, options.messageLimit ?? 0),
        order: 'asc',
      },
      options.unreadSnapshot?.ids.length ?? inspection.totalMessageCount,
    ),
  ]);
  const openGapCount: number =
    gapCounts.find((entry: { groupId: string }): boolean => entry.groupId === requestBody.groupId)
      ?.openGapCount ?? 0;
  let observedFirstMessageTime: number | null = null;
  let observedLastMessageTime: number | null = null;
  for (const message of messages) {
    if (message.messageTime == null) continue;
    if (observedFirstMessageTime === null || message.messageTime < observedFirstMessageTime) {
      observedFirstMessageTime = message.messageTime;
    }
    if (observedLastMessageTime === null || message.messageTime > observedLastMessageTime) {
      observedLastMessageTime = message.messageTime;
    }
  }
  const sampling: ConversationSampling =
    inspection.totalMessageCount > messages.length ? 'head-tail' : 'complete';
  return {
    input: {
      unread: Boolean(options.unreadSnapshot),
      groupName: inspection.group.name,
      fromDate: requestBody.from,
      toDate: requestBody.to,
      timezone: timeZone,
      currentDate: localScheduleClock(currentEpoch, timeZone).date,
      observedFirstMessageTime,
      observedLastMessageTime,
      openGapCount,
      totalMessageCount: inspection.totalMessageCount,
      messages,
      sampling,
    },
    sampledMessageCount: messages.length,
    truncated: inspection.totalMessageCount > messages.length,
    searchScope: {
      ownerUserId,
      accountId: requestBody.accountId,
      groupId: requestBody.groupId,
      timezone: timeZone,
      fromTs: inspection.fromTs,
      toTs: inspection.toTs,
    },
  };
}
