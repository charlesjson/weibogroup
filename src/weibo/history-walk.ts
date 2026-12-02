import type { WeiboMessage } from './api.js';
import type { WeiboGateway } from './gateway.js';
import { extractWeiboMessageId } from './normalizer.js';
import { compareMessageId, isMessageId, minMessageId } from '../utils/message-id.js';

export interface HistoryPageResult {
  messages: WeiboMessage[];
  oldestMid?: string;
  exhausted: boolean;
}

export interface FetchHistoryPageOptions {
  retryCount?: number;
  beforeRetry?: () => Promise<void>;
  onRequestTiming?: Parameters<WeiboGateway['queryMessages']>[3];
}

export async function fetchHistoryPage(
  gateway: WeiboGateway,
  groupId: string,
  cursorMid: string,
  count: number,
  options: FetchHistoryPageOptions = {},
): Promise<HistoryPageResult> {
  const retryCount: number = options.retryCount ?? 30;
  let result: Awaited<ReturnType<typeof gateway.queryMessages>> = await gateway.queryMessages(
    groupId,
    cursorMid,
    count,
    options.onRequestTiming,
  );
  let messages: WeiboMessage[] = result.messages || [];
  if (!messages.length) {
    await options.beforeRetry?.();
    result = await gateway.queryMessages(
      groupId,
      cursorMid,
      retryCount === count ? Math.min(50, count + 1) : retryCount,
      options.onRequestTiming,
    );
    messages = result.messages || [];
  }

  if (messages.some((m) => !isMessageId(m?.id ?? m?.mid))) throw new Error('Invalid MID in history page');
  const oldestMid: string | undefined = minMessageId(
    messages.map((message) => extractWeiboMessageId(message)).filter((id): id is string => id != null),
  );

  if (cursorMid !== '0' && messages.some((m) => compareMessageId(String(m.id ?? m.mid), cursorMid) > 0))
    throw new Error('History page exceeded the requested cursor');
  return {
    messages,
    oldestMid,
    exhausted: messages.length === 0,
  };
}
