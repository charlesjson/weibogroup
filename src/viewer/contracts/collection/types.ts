import type { HistoryJobStatus } from '../../../db/types.js';
export type { HistoryJobBody, BackfillJobBody, AccountGroupParams, HistoryJobIdParams } from '../history.js';
export interface OperationPageQuery {
  limit?: number;
  offset?: number;
}
export interface CrawlerStatusQuery extends OperationPageQuery {
  accountId?: string;
}
export interface HistoryJobsQuery extends CrawlerStatusQuery {
  groupId?: string;
  status?: HistoryJobStatus;
  jobKind?: string;
}
