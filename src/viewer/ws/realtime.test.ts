import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ViewerContext } from '../context.js';
import { createRealtimeBroadcaster } from './realtime.js';

test('realtime polling never overlaps a slow refresh and resumes after failure', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let rejectQuery!: (error: Error) => void;
  let calls = 0;
  const context = {
    config: {}, websocketClients: new Set(),
    db: { groups: {
      listGroupRealtimeStates: async () => {
        calls++;
        if (calls === 1) return new Promise<never>((_, reject) => { rejectQuery = reject; });
        return [];
      },
      listRecentHistoryJobs: async () => [],
    } },
  } as unknown as ViewerContext;
  const timer = createRealtimeBroadcaster(context).startPollingFallback(10);
  try {
    t.mock.timers.tick(50);
    assert.equal(calls, 1);
    rejectQuery(new Error('temporary database failure'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(10);
    assert.equal(calls, 2);
  } finally { clearInterval(timer); }
});
