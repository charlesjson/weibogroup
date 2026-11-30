import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { WeiboApiError } from '../weibo/api.js';
import {
  acquireVerificationLease,
  boundaryFileSlug,
  isTransientQueryError,
  queryPageWithRetry,
  selectVerificationStartCursor,
  verificationExitCode,
  verificationOutputFilename,
  verificationPageSize,
  type VerificationCursorQuery,
  type VerificationLeaseDb,
} from './verify-range-cookies.js';

function fakeLeaseDb(overrides: { acquired?: boolean; configId?: string | null } = {}): {
  db: VerificationLeaseDb;
  calls: Array<{ method: string; args: unknown[] }>;
} {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const accounts = {
    async getAccount(accountId: string) {
      calls.push({ method: 'getAccount', args: [accountId] });
      return { accountId, configId: overrides.configId ?? null };
    },
    async acquireAccountLease(...args: unknown[]) {
      calls.push({ method: 'acquireAccountLease', args });
      return overrides.acquired ?? true;
    },
    async renewAccountLease(...args: unknown[]) {
      calls.push({ method: 'renewAccountLease', args });
      return true;
    },
    async releaseAccountLease(...args: unknown[]) {
      calls.push({ method: 'releaseAccountLease', args });
    },
  } satisfies VerificationLeaseDb['accounts'];
  return { db: { accounts }, calls };
}

describe('verify-range-cookies', () => {
  test('starts from the oldest known DB message newer than the requested range', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool: VerificationCursorQuery = {
      async query(_sql: string, params: unknown[]) {
        calls.push({ sql: _sql, params });
        return { rows: [{ message_id: 'cursor-above-range' }] };
      },
    };

    const cursor: string = await selectVerificationStartCursor(pool, 'acc', 'group', 1_783_671_999);

    assert.equal(cursor, 'cursor-above-range');
    assert.deepEqual(calls[0]?.params, ['acc', 'group', 1_783_671_999]);
    assert.match(calls[0]?.sql ?? '', /message_time > \$3/);
    assert.doesNotMatch(calls[0]?.sql ?? '', /message_time <= \$3/);
    assert.match(calls[0]?.sql ?? '', /ORDER BY message_time ASC, message_id ASC/);
  });

  test('falls back to the latest API page when no DB message is newer than the range', async () => {
    const pool: VerificationCursorQuery = {
      async query() {
        return { rows: [] };
      },
    };

    assert.equal(await selectVerificationStartCursor(pool, 'acc', 'group', 1), '0');
  });

  test('acquires the account lease keyed on configId and wires renew/release to the same key+owner', async () => {
    const { db, calls }: ReturnType<typeof fakeLeaseDb> = fakeLeaseDb({ configId: 'cfg-1' });

    const lease: Awaited<ReturnType<typeof acquireVerificationLease>> = await acquireVerificationLease(
      db,
      'acc-1',
    );

    assert.ok(lease);
    assert.equal(lease.leaseKey, 'cfg-1');
    assert.match(lease.owner, /:verify-range$/);
    const acquire: { method: string; args: unknown[] } | undefined = calls.find(
      (call) => call.method === 'acquireAccountLease',
    );
    assert.deepEqual(acquire?.args.slice(0, 2), ['cfg-1', lease.owner]);

    await lease.renew();
    await lease.release();
    const renew: { method: string; args: unknown[] } | undefined = calls.find(
      (call) => call.method === 'renewAccountLease',
    );
    const release: { method: string; args: unknown[] } | undefined = calls.find(
      (call) => call.method === 'releaseAccountLease',
    );
    assert.deepEqual(renew?.args.slice(0, 2), ['cfg-1', lease.owner]);
    assert.deepEqual(release?.args, ['cfg-1', lease.owner]);
  });

  test('falls back to accountId as the lease key when the account has no configId', async () => {
    const { db, calls }: ReturnType<typeof fakeLeaseDb> = fakeLeaseDb({ configId: null });

    const lease: Awaited<ReturnType<typeof acquireVerificationLease>> = await acquireVerificationLease(
      db,
      'acc-2',
    );

    assert.equal(lease?.leaseKey, 'acc-2');
    const acquire: { method: string; args: unknown[] } | undefined = calls.find(
      (call) => call.method === 'acquireAccountLease',
    );
    assert.equal(acquire?.args[0], 'acc-2');
  });

  test('returns undefined without walking when the lease is held elsewhere', async () => {
    const { db, calls }: ReturnType<typeof fakeLeaseDb> = fakeLeaseDb({ acquired: false });

    const lease: Awaited<ReturnType<typeof acquireVerificationLease>> = await acquireVerificationLease(
      db,
      'acc-3',
    );

    assert.equal(lease, undefined);
    assert.equal(calls.filter((call) => call.method === 'releaseAccountLease').length, 0);
  });

  test('classifies socket failures, timeouts, and rate limits as transient but not session rejections', () => {
    assert.equal(isTransientQueryError(new TypeError('fetch failed')), true);
    assert.equal(isTransientQueryError(new WeiboApiError('t', 'timeout')), true);
    assert.equal(isTransientQueryError(new WeiboApiError('h', 'http')), true);
    assert.equal(isTransientQueryError(new WeiboApiError('r', 'rate-limit')), true);
    assert.equal(isTransientQueryError(new WeiboApiError('a', 'auth')), false);
    assert.equal(isTransientQueryError(new WeiboApiError('rc', 'risk-control')), false);
    assert.equal(isTransientQueryError(new WeiboApiError('m', 'malformed')), false);
    assert.equal(isTransientQueryError(new Error('boom')), false);
  });

  test('retries transient page fetches with backoff and renews the lease between attempts', async () => {
    let calls: number = 0;
    let renewals: number = 0;
    const result: string = await queryPageWithRetry(
      async () => {
        calls += 1;
        if (calls < 3) throw new TypeError('fetch failed');
        return 'page';
      },
      async () => {
        renewals += 1;
        return true;
      },
      [1, 1, 1],
    );
    assert.equal(result, 'page');
    assert.equal(calls, 3);
    assert.equal(renewals, 2);
  });

  test('gives up after exhausting retries and rethrows non-transient errors immediately', async () => {
    let transientCalls: number = 0;
    await assert.rejects(
      queryPageWithRetry(
        async () => {
          transientCalls += 1;
          throw new TypeError('fetch failed');
        },
        async () => true,
        [1],
      ),
      TypeError,
    );
    assert.equal(transientCalls, 2);

    let authCalls: number = 0;
    await assert.rejects(
      queryPageWithRetry(
        async () => {
          authCalls += 1;
          throw new WeiboApiError('a', 'auth');
        },
        async () => true,
        [1, 1],
      ),
      (error: unknown) => error instanceof WeiboApiError && error.code === 'auth',
    );
    assert.equal(authCalls, 1);
  });

  test('aborts the retry loop when the lease cannot be renewed during backoff', async () => {
    let calls: number = 0;
    await assert.rejects(
      queryPageWithRetry(
        async () => {
          calls += 1;
          throw new TypeError('fetch failed');
        },
        async () => false,
        [1, 1, 1],
      ),
      TypeError,
    );
    assert.equal(calls, 1);
  });

  test('output filename slug keeps date-only boundaries unchanged and flattens datetimes', () => {
    assert.equal(boundaryFileSlug('2026-06-15'), '2026-06-15');
    assert.equal(boundaryFileSlug('2026-06-15 12:00'), '2026-06-15T1200');
    assert.equal(boundaryFileSlug('2026-06-15T13:00:59'), '2026-06-15T130059');
  });

  test('caps verification pages at the upstream query_messages limit', () => {
    assert.equal(verificationPageSize(undefined), 50);
    assert.equal(verificationPageSize('20'), 20);
    assert.equal(verificationPageSize('50'), 50);
    assert.throws(() => verificationPageSize('51'), /page-size must be an integer from 1 to 50/);
    assert.throws(() => verificationPageSize('abc'), /page-size must be an integer from 1 to 50/);
  });

  test('treats skipped or interrupted verification as inconclusive instead of missing=0 success', () => {
    assert.equal(verificationExitCode([]), 3);
    assert.equal(verificationExitCode([{ missingCount: 0, stoppedReason: 'range-start' }]), 0);
    assert.equal(verificationExitCode([{ missingCount: 2, stoppedReason: 'range-start' }]), 2);
    assert.equal(verificationExitCode([{ missingCount: 0, stoppedReason: 'account-leased' }]), 3);
    assert.equal(verificationExitCode([{ missingCount: 0, stoppedReason: 'lease-lost' }]), 3);
    assert.equal(verificationExitCode([{ missingCount: 0, stoppedReason: 'cursor-stalled' }]), 3);
    assert.equal(verificationExitCode([{ missingCount: 0, stoppedReason: 'interrupted' }]), 3);
    assert.equal(verificationExitCode([{ missingCount: 0, stoppedReason: 'source-exhausted' }]), 3);
    assert.equal(verificationExitCode([{ missingCount: Number.NaN, stoppedReason: 'range-start' }]), 3);
  });

  test('filtered verification outputs do not overwrite the unfiltered range result', () => {
    assert.equal(
      verificationOutputFilename('2026-07-01', '2026-07-02'),
      'verify-range-2026-07-01-2026-07-02.json',
    );
    assert.equal(
      verificationOutputFilename('2026-07-01', '2026-07-02', 'acc/1', '群 A'),
      'verify-range-2026-07-01-2026-07-02-account-acc_1-group-群_A.json',
    );
  });
});
