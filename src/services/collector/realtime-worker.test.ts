import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountSessionGovernor } from './governor.js';
import { recordRealtimeFailure } from './realtime-worker.js';

test('realtime auth failures open the account breaker', () => {
  const governor = new AccountSessionGovernor({ mode: 'observe' });

  recordRealtimeFailure(governor, new Error('HTTP 401 Unauthorized'));

  assert.equal(governor.sessionStatus, 'degraded');
  assert.equal(governor.breakerState, 'open');
  assert.equal(governor.snapshot().counters.latest.auth, 1);
});

test('ordinary realtime network failures remain transient', () => {
  const governor = new AccountSessionGovernor({ mode: 'observe' });

  recordRealtimeFailure(governor, new Error('net::ERR_NAME_NOT_RESOLVED'));

  assert.equal(governor.sessionStatus, 'unknown');
  assert.equal(governor.breakerState, 'closed');
  assert.equal(governor.snapshot().counters.latest.transient, 1);
});
