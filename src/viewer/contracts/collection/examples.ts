import type { ApiHistoryJob } from '../../../types.js';
export const exampleJob = {
  id: 1,
  accountId: 'account-id',
  groupId: 'group-id',
  status: 'queued',
  jobKind: 'manual',
  requestCount: 20,
  requestedPages: 1,
  intervalSeconds: 0,
  durationSeconds: 0,
  fetchedCount: 0,
  savedCount: 0,
  exhausted: false,
  cursorMid: null,
  targetMid: null,
  nextRunAt: 1794355200,
  attempts: 0,
  pagesDone: 0,
  completionReason: null,
  pausedAt: null,
  retryOfJobId: null,
  createdAt: 1794355200,
  startedAt: null,
  finishedAt: null,
  updatedAt: 1794355200,
  errorCode: null,
} satisfies Pick<ApiHistoryJob, 'id' | 'accountId' | 'groupId' | 'status' | 'jobKind'> &
  Record<string, unknown>;
export const parameters: {
  accountId: string;
  groupId: string;
  id: string;
  limit: number;
  offset: number;
  status: string;
  jobKind: string;
} = {
  accountId: 'account-id',
  groupId: 'group-id',
  id: '1',
  limit: 20,
  offset: 0,
  status: 'queued',
  jobKind: 'manual',
};
export const page: { nextOffset: null; truncated: boolean } = { nextOffset: null, truncated: false };
export const groupErrors: {
  404: { description: string; example: { code: string; error: string } };
  409: { description: string; example: { code: string; error: string } };
} = {
  404: {
    description: 'Unknown group or a group owned by another user.',
    example: { code: 'GROUP_NOT_FOUND', error: 'Group not found' },
  },
  409: {
    description: 'Concurrent task state changed; read the current task before retrying.',
    example: { code: 'HISTORY_JOB_STATE_CHANGED', error: 'History job state changed; refresh and retry' },
  },
};
export const jobErrors: {
  404: { description: string; example: { code: string; error: string } };
  409: { description: string; example: { code: string; error: string } };
} = {
  ...groupErrors,
  404: {
    description: 'Unknown task or a task owned by another user.',
    example: { code: 'HISTORY_JOB_NOT_FOUND', error: 'History job not found' },
  },
};
export const accountErrors: {
  404: { description: string; example: { code: string; error: string } };
  409: { description: string; example: { code: string; error: string } };
} = {
  ...groupErrors,
  404: {
    description: 'Unknown account or an account owned by another user.',
    example: { code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' },
  },
};
