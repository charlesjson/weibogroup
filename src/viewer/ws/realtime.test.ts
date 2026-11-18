import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ViewerContext } from '../context.js';
import { createRealtimeBroadcaster } from './realtime.js';
import type { WebSocket } from 'ws';

test('a committed quote revision broadcasts a repair event without new messages or Redis', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let quoteRevision = 0;
  const sent: Array<Record<string, unknown>> = [];
  const context = {
    config: {},
    websocketClients: new Set(),
    db: {
      auth: { activeSessionTokenHashes: async () => new Set(['session']) },
      accounts: { getAccount: async () => ({ ownerUserId: 'owner' }) },
      groups: {
        listGroupRealtimeStates: async () => [
          { accountId: 'a', groupId: 'g', newestMessageId: '2', messageCount: 2, quoteRevision },
        ],
        listRecentHistoryJobs: async () => [],
      },
    },
  } as unknown as ViewerContext;
  const socket = {
    readyState: 1,
    send: (body: string) => sent.push(JSON.parse(body)),
    on() {},
    close() {},
  } as unknown as WebSocket;
  const broadcaster = createRealtimeBroadcaster(context);
  broadcaster.registerConnection(socket, { ownerUserId: 'owner', sessionTokenHash: 'session' });
  const timer = broadcaster.startPollingFallback(10);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    quoteRevision++;
    t.mock.timers.tick(10);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sent.filter((event) => event.type === 'group-updated').length, 1);
    assert.equal(sent.at(-1)?.source, 'quote-repair');
    t.mock.timers.tick(10);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sent.filter((event) => event.type === 'group-updated').length, 1);
  } finally {
    clearInterval(timer);
  }
});

test('realtime polling never overlaps a slow refresh and resumes after failure', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let rejectQuery!: (error: Error) => void;
  let calls = 0;
  const context = {
    config: {},
    websocketClients: new Set(),
    db: {
      groups: {
        listGroupRealtimeStates: async () => {
          calls++;
          if (calls === 1)
            return new Promise<never>((_, reject) => {
              rejectQuery = reject;
            });
          return [];
        },
        listRecentHistoryJobs: async () => [],
      },
    },
  } as unknown as ViewerContext;
  const timer = createRealtimeBroadcaster(context).startPollingFallback(10);
  try {
    t.mock.timers.tick(50);
    assert.equal(calls, 1);
    rejectQuery(new Error('temporary database failure'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(10);
    assert.equal(calls, 2);
  } finally {
    clearInterval(timer);
  }
});
