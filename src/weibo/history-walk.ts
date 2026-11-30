import type { WeiboMessage } from './api.js';
import type { WeiboGateway } from './gateway.js';
import { extractWeiboMessageId } from './normalizer.js';
import { minMessageId } from '../utils/message-id.js';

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
  if (!messages.length && retryCount !== count) {
    await options.beforeRetry?.();
    result = await gateway.queryMessages(groupId, cursorMid, retryCount, options.onRequestTiming);
    messages = result.messages || [];
  }

  const oldestMid: string | undefined = minMessageId(
    messages.map((message) => extractWeiboMessageId(message)).filter((id): id is string => id != null),
  );

  return {
    messages,
    oldestMid,
    exhausted: messages.length === 0 || !oldestMid || oldestMid === cursorMid,
  };
}
