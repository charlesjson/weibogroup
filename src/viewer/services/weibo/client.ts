import type { GroupUpdateEvent } from '../../../types.js';
import type { ViewerContext } from '../../context.js';
import { sendMessageUrl } from '../../../weibo/urls.js';
import { isRecord } from '../../../utils/helpers.js';
import { cookieHeaderFor } from './cookies.js';

const DEFAULT_COMMAND_WAIT_TIMEOUT_MS = 5000;
const HEARTBEAT_STALE_SECONDS = 90;

export class CrawlCommandTimeoutError extends Error {
  readonly statusCode = 504;
  readonly code = 'CRAWL_COMMAND_TIMEOUT';

  constructor(message: string) {
    super(message);
    this.name = 'CrawlCommandTimeoutError';
  }
}

function commandWaitTimeoutMs(): number {
  const raw = Number(process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS || DEFAULT_COMMAND_WAIT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_COMMAND_WAIT_TIMEOUT_MS;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function commandTimeoutHint(context: ViewerContext, accountId: string): Promise<string> {
  const account = await context.db.accounts.getAccount(accountId).catch(() => undefined);
  const workerKey = String(account?.configId || accountId);
  const heartbeat = await context.db.heartbeats.getHeartbeat(workerKey).catch(() => undefined);
  if (!heartbeat) return `no collector heartbeat for ${workerKey}`;
  const now = Math.floor(Date.now() / 1000);
  const age = Math.max(0, now - heartbeat.lastBeatAt);
  if (age > HEARTBEAT_STALE_SECONDS) return `collector heartbeat for ${workerKey} is stale (${age}s old)`;
  return `collector heartbeat for ${workerKey} is ${age}s old; session=${heartbeat.sessionStatus}; breaker=${heartbeat.breakerState}`;
}

async function waitForCommandResult(context: ViewerContext, commandId: number, accountId: string): Promise<unknown> {
  const deadline = Date.now() + commandWaitTimeoutMs();
  while (Date.now() < deadline) {
    const command = await context.db.commands.getCommand(commandId);
    if (command?.status === 'succeeded') return command.resultJson;
    if (command?.status === 'expired') {
      throw new CrawlCommandTimeoutError(`${command.error || 'crawl command expired'}: ${await commandTimeoutHint(context, accountId)}`);
    }
    if (command?.status === 'failed') {
      throw new Error(command.error || 'crawl command failed');
    }
    await sleep(100);
  }
  await context.db.commands.expireStale().catch(() => 0);
  throw new CrawlCommandTimeoutError(`crawl command timed out waiting for collector: ${await commandTimeoutHint(context, accountId)}`);
}

async function recordExternalWeiboRequest(context: ViewerContext, accountId: string): Promise<void> {
  const account = await context.db.accounts.getAccount(accountId);
  const workerKey = String(account?.configId || accountId);
  await context.db.heartbeats.recordExternalRequest(workerKey).catch(() => undefined);
}

/**
 * Fetch JSON from a Weibo chat endpoint using the account's stored cookies.
 * Throws with a useful message when cookies are missing or the response is not
 * valid JSON / not OK.
 */
export async function fetchWeiboJson(
  context: ViewerContext,
  accountId: string,
  requestUrl: URL,
  init?: { method?: string; body?: string; contentType?: string },
): Promise<unknown> {
  const account = await context.db.accounts.getAccount(accountId);
  if (!account) throw new Error('Account not found');

  const cookie = cookieHeaderFor(account, requestUrl);
  if (!cookie) throw new Error('No saved Weibo cookies for this account. Run collector after logging in.');

  const response = await fetch(requestUrl, {
    method: init?.method || 'GET',
    headers: {
      cookie,
      referer: 'https://api.weibo.com/chat',
      'user-agent': 'Mozilla/5.0',
      accept: 'application/json, text/plain, */*',
      ...(init?.contentType ? { 'content-type': init.contentType } : {}),
    },
    body: init?.body,
  });

  const raw = await response.text();
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    throw new Error(raw || `HTTP ${response.status} ${response.statusText}`);
  }

  if (!response.ok) {
    const upstreamError: unknown = isRecord(parsed) ? parsed.error : undefined;
    throw new Error(upstreamError == null ? `HTTP ${response.status} ${response.statusText}` : String(upstreamError));
  }
  return parsed;
}

export async function syncLatestGroupMessages(context: ViewerContext, accountId: string, groupId: string): Promise<{ newestMessageId?: string; lastMessageTime?: number }> {
  const command = await context.db.commands.enqueueCommand({
    accountId,
    groupId,
    kind: 'sync-latest',
    payloadJson: { count: 20 },
    ttlSeconds: Math.ceil(commandWaitTimeoutMs() / 1000),
  });
  return await waitForCommandResult(context, command.id, accountId) as { newestMessageId?: string; lastMessageTime?: number };
}

export async function fetchOlderGroupMessages(
  context: ViewerContext,
  accountId: string,
  groupId: string,
  count: number,
): Promise<{ fetched: number; oldestMid?: string; exhausted: boolean }> {
  const command = await context.db.commands.enqueueCommand({
    accountId,
    groupId,
    kind: 'fetch-older',
    payloadJson: { count },
    ttlSeconds: Math.ceil(commandWaitTimeoutMs() / 1000),
  });
  return await waitForCommandResult(context, command.id, accountId) as { fetched: number; oldestMid?: string; exhausted: boolean };
}

export async function sendGroupTextMessage(context: ViewerContext, accountId: string, groupId: string, content: string): Promise<GroupUpdateEvent> {
  const url = sendMessageUrl(groupId);

  const body = new URLSearchParams({
    id: groupId,
    fids: '0',
    content,
    media_type: '0',
    annotations: JSON.stringify({}),
  });

  const responseBody: unknown = await fetchWeiboJson(context, accountId, url, {
    method: 'POST',
    body: body.toString(),
    contentType: 'application/x-www-form-urlencoded; charset=UTF-8',
  });
  const result: Record<string, unknown> = isRecord(responseBody) ? responseBody : {};

  if (result?.error) throw new Error(String(result.error));
  await recordExternalWeiboRequest(context, accountId);

  const synced = await syncLatestGroupMessages(context, accountId, groupId).catch(() => ({
    newestMessageId: result?.mid == null ? undefined : String(result.mid),
    lastMessageTime: undefined,
  }));

  return {
    type: 'group-updated',
    accountId,
    groupId,
    newestMessageId: synced.newestMessageId ?? (result?.mid == null ? undefined : String(result.mid)),
    lastMessageTime: synced.lastMessageTime,
    source: 'viewer-send',
  };
}
