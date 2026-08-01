import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseAccountGroupScope } from './common.js';

describe('viewer query scope parser', () => {
  test('accepts an account-only or account-and-group scope', () => {
    assert.deepEqual(parseAccountGroupScope('account-1'), {
      ok: true,
      accountId: 'account-1',
      groupId: undefined,
    });
    assert.deepEqual(parseAccountGroupScope('account-1', 'group-1'), {
      ok: true,
      accountId: 'account-1',
      groupId: 'group-1',
    });
  });

  test('rejects a group without its account scope', () => {
    assert.deepEqual(parseAccountGroupScope(undefined, 'group-1'), {
      ok: false,
      code: 'ACCOUNT_ID_REQUIRED',
      error: 'accountId is required when groupId is provided',
    });
  });
});
