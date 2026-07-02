import type { Page } from 'playwright';
import { queryGroupMessages, type QueryMessagesResult } from './api.js';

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
  queryMessages(groupId: string, maxMid: string, count: number): Promise<QueryMessagesResult>;
}

/** Production implementation backed by the account's logged-in Playwright page. */
export function createPageWeiboGateway(page: Page): WeiboGateway {
  return {
    queryMessages: (groupId, maxMid, count) => queryGroupMessages(page, groupId, maxMid, count),
  };
}
