import type { Page } from 'playwright';
import type { ChatDatabase } from '../db/index.js';
import {
  assertQueryMessagesResult,
  classifyWeiboFailure,
  queryGroupMessages,
  type QueryMessagesResult,
  WeiboApiError,
} from './api.js';
import { defaultWeiboUserAgent } from './browser.js';
import { cookieHeaderFor } from './cookies.js';
import { queryMessagesUrl } from './urls.js';

/**
 * Narrow transport boundary between crawler logic and the Weibo web session.
 *
 * The history quantum and latest-poll pipelines depend on this interface rather
 * than on a raw Playwright `Page`, so scheduling/persistence logic is testable
 * without a browser and the transport (in-page fetch today) can change without
 * touching the crawler. Timeouts and response validation live below this
 * boundary (`fetchJsonInPage` + `queryGroupMessages`, P0-4); callers only see
 * a valid page or a typed `WeiboApiError`.
 */
export interface WeiboGateway {
  queryMessages(
    groupId: string,
    maxMid: string,
    count: number,
    onTiming?: (timing: { governorWaitMs: number; upstreamMs: number }) => void,
  ): Promise<QueryMessagesResult>;
}

/** Production implementation backed by the account's logged-in Playwright page. */
export function createPageWeiboGateway(page: Page): WeiboGateway {
  return {
    queryMessages: (groupId, maxMid, count) => queryGroupMessages(page, groupId, maxMid, count),
  };
}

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
            'user-agent': defaultWeiboUserAgent(),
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
