import type { WeiboReader } from './api.js';
import type { ChatDatabase } from '../db/index.js';
import {
  assertQueryMessagesResult,
  classifyWeiboFailure,
  queryGroupMessages,
  type QueryMessagesResult,
  WeiboApiError,
} from './api.js';
import { weiboHttpUserAgent } from './urls.js';
import { cookieHeaderFor } from './cookies.js';
import { queryMessagesUrl } from './urls.js';

/** Account-scoped history reads used by the job, command and latest schedulers. */
export interface WeiboGateway {
  queryMessages(
    groupId: string,
    maxMid: string,
    count: number,
    onTiming?: (timing: { governorWaitMs: number; upstreamMs: number }) => void,
  ): Promise<QueryMessagesResult>;
}

/** Shared page validation for the Go collector and explicit browser diagnostics. */
export function createWeiboGateway(page: WeiboReader): WeiboGateway {
  return {
    queryMessages: (groupId, maxMid, count) => queryGroupMessages(page, groupId, maxMid, count),
  };
}

export const createPageWeiboGateway = createWeiboGateway;

const DEFAULT_REQUEST_TIMEOUT_MS: number = Number(process.env.WEIBO_REQUEST_TIMEOUT_MS || 20_000);

type CookieGatewayDb = Pick<ChatDatabase, 'accounts'>;

export function createCookieWeiboGateway(db: CookieGatewayDb, accountId: string): WeiboGateway {
  return {
    async queryMessages(groupId, maxMid, count) {
      const account: Record<string, unknown> | undefined = await db.accounts.getAccount(accountId);
      if (!account) throw new Error('Account not found');

      const requestUrl: URL = queryMessagesUrl(groupId, maxMid, count);
      const cookie: string = cookieHeaderFor(account, requestUrl);
      if (!cookie)
        throw new Error('No saved Weibo cookies for this account. Run collector after logging in.');

      const controller: AbortController = new AbortController();
      const timeout: ReturnType<typeof setTimeout> = setTimeout(
        () => controller.abort(),
        DEFAULT_REQUEST_TIMEOUT_MS,
      );
      try {
        const response: Response = await fetch(requestUrl, {
          headers: {
            cookie,
            referer: 'https://api.weibo.com/chat',
            'user-agent': weiboHttpUserAgent(),
            accept: 'application/json, text/plain, */*',
          },
          signal: controller.signal,
        });

        const raw: string = await response.text();
        let parsed: unknown = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          const code: ReturnType<typeof classifyWeiboFailure> = classifyWeiboFailure({
            status: response.status,
            rawText: raw,
          });
          throw new WeiboApiError(`Weibo returned non-JSON data (HTTP ${response.status}, ${code})`, code);
        }

        if (!response.ok) {
          const code: ReturnType<typeof classifyWeiboFailure> = classifyWeiboFailure({
            status: response.status,
            body: parsed,
            rawText: raw,
          });
          throw new WeiboApiError(`Weibo request failed (HTTP ${response.status}, ${code})`, code);
        }

        assertQueryMessagesResult(groupId, parsed);
        return parsed;
      } catch (error: unknown) {
        if (error instanceof WeiboApiError) throw error;
        if (error instanceof Error && error.name === 'AbortError') {
          throw new WeiboApiError(
            `query_messages timed out after ${DEFAULT_REQUEST_TIMEOUT_MS}ms`,
            'timeout',
          );
        }
        throw error;
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
