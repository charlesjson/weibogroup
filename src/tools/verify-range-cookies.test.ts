import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { acquireVerificationLease, selectVerificationStartCursor } from './verify-range-cookies.js';

function fakeLeaseDb(overrides: { acquired?: boolean; configId?: string | null } = {}) {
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
  };
  return { db: { accounts } as any, calls };
}

describe('verify-range-cookies', () => {
  test('starts from the oldest known DB message newer than the requested range', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      async query(_sql: string, params: unknown[]) {
        calls.push({ sql: _sql, params });
        return { rows: [{ message_id: 'cursor-above-range' }] };
      },
    };

    const cursor = await selectVerificationStartCursor(pool as any, 'acc', 'group', 1_783_671_999);

    assert.equal(cursor, 'cursor-above-range');
    assert.deepEqual(calls[0]?.params, ['acc', 'group', 1_783_671_999]);
    assert.match(calls[0]?.sql ?? '', /message_time > \$3/);
    assert.doesNotMatch(calls[0]?.sql ?? '', /message_time <= \$3/);
    assert.match(calls[0]?.sql ?? '', /ORDER BY message_time ASC, message_id ASC/);
  });

  test('falls back to the latest API page when no DB message is newer than the range', async () => {
    const pool = {
      async query() {
        return { rows: [] };
      },
    };

    assert.equal(await selectVerificationStartCursor(pool as any, 'acc', 'group', 1), '0');
  });

  test('acquires the account lease keyed on configId and wires renew/release to the same key+owner', async () => {
    const { db, calls } = fakeLeaseDb({ configId: 'cfg-1' });

    const lease = await acquireVerificationLease(db, 'acc-1');

    assert.ok(lease);
    assert.equal(lease.leaseKey, 'cfg-1');
    assert.match(lease.owner, /:verify-range$/);
    const acquire = calls.find((call) => call.method === 'acquireAccountLease');
    assert.deepEqual(acquire?.args.slice(0, 2), ['cfg-1', lease.owner]);

    await lease.renew();
    await lease.release();
    const renew = calls.find((call) => call.method === 'renewAccountLease');
    const release = calls.find((call) => call.method === 'releaseAccountLease');
    assert.deepEqual(renew?.args.slice(0, 2), ['cfg-1', lease.owner]);
    assert.deepEqual(release?.args, ['cfg-1', lease.owner]);
  });

  test('falls back to accountId as the lease key when the account has no configId', async () => {
    const { db, calls } = fakeLeaseDb({ configId: null });

    const lease = await acquireVerificationLease(db, 'acc-2');

    assert.equal(lease?.leaseKey, 'acc-2');
    const acquire = calls.find((call) => call.method === 'acquireAccountLease');
    assert.equal(acquire?.args[0], 'acc-2');
  });

  test('returns undefined without walking when the lease is held elsewhere', async () => {
    const { db, calls } = fakeLeaseDb({ acquired: false });

    const lease = await acquireVerificationLease(db, 'acc-3');

    assert.equal(lease, undefined);
    assert.equal(calls.filter((call) => call.method === 'releaseAccountLease').length, 0);
  });
});
