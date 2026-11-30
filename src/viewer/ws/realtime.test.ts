import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ViewerContext } from '../context.js';
import { createRealtimeBroadcaster } from './realtime.js';
import type { WebSocket } from 'ws';

test('a committed quote revision broadcasts a repair event without new messages or Redis', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let quoteRevision: number = 0;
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
  const broadcaster: ReturnType<typeof createRealtimeBroadcaster> = createRealtimeBroadcaster(context);
  broadcaster.registerConnection(socket, { ownerUserId: 'owner', sessionTokenHash: 'session' });
  const timer: NodeJS.Timeout = broadcaster.startPollingFallback(10);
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
  let calls: number = 0;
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
  const timer: NodeJS.Timeout = createRealtimeBroadcaster(context).startPollingFallback(10);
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

test('a group first seen after the polling baseline notifies the connected chat client', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const group: { accountId: string; groupId: string; newestMessageId: string; messageCount: number } = {
    accountId: 'a',
    groupId: 'new',
    newestMessageId: '1',
    messageCount: 1,
  };
  const rows: Array<typeof group> = [];
  const context = {
    websocketClients: new Set(),
    db: {
      accounts: { getAccount: async () => ({ ownerUserId: 'owner' }) },
      groups: { listGroupRealtimeStates: async () => rows, listRecentHistoryJobs: async () => [] },
      apiTokens: { activeReadTokenIds: async () => new Set([7]) },
    },
  } as unknown as ViewerContext;
  const sent: unknown[] = [];
  const socket = {
    readyState: 1,
    send: (raw: string) => sent.push(JSON.parse(raw)),
    on() {},
  } as unknown as WebSocket;
  const realtime: ReturnType<typeof createRealtimeBroadcaster> = createRealtimeBroadcaster(context);
  realtime.registerConnection(socket, { ownerUserId: 'owner', tokenId: 7 });
  const timer: NodeJS.Timeout = realtime.startPollingFallback(10);
  t.after(() => clearInterval(timer));
  await new Promise<void>((resolve) => setImmediate(resolve));
  rows.push(group);
  t.mock.timers.tick(10);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, [
    { type: 'ready' },
    { type: 'group-updated', accountId: 'a', groupId: 'new', newestMessageId: '1', source: 'db-poll' },
  ]);
});

test('AI progress is checked once for subscribed owners and each transition is sent once', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const row: {
    ownerUserId: string;
    id: string;
    accountId: string;
    groupId: string;
    status: string;
    processedChunks: number;
    totalChunks: number;
    updatedAt: number;
  } = {
    ownerUserId: 'reader',
    id: 'job',
    accountId: 'a',
    groupId: 'g',
    status: 'running',
    processedChunks: 0,
    totalChunks: 2,
    updatedAt: 0,
  };
  let queries: number = 0;
  const context = {
    websocketClients: new Set(),
    db: {
      auth: { activeSessionTokenHashes: async () => new Set(['s']) },
      aiAnalysisJobs: {
        listRealtimeProgress: async (owners: string[]) => {
          queries++;
          assert.deepEqual(owners, ['reader']);
          return [row];
        },
      },
    },
  } as unknown as ViewerContext;
  const api: ReturnType<typeof createRealtimeBroadcaster> = createRealtimeBroadcaster(context);
  const timer: NodeJS.Timeout = api.startTaskUpdates();
  t.after(() => clearInterval(timer));
  const tick = async (): Promise<void> => {
    t.mock.timers.tick(2000);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  await tick();
  assert.equal(queries, 0);
  const frames: Array<{ status?: string; processedChunks?: number }> = [];
  const socket = {
    readyState: 1,
    on() {},
    send(text: string) {
      frames.push(JSON.parse(text));
    },
  } as unknown as WebSocket;
  api.registerConnection(socket, { ownerUserId: 'reader', sessionTokenHash: 's' }, { jobs: true });
  await tick();
  await tick();
  row.processedChunks = 1;
  await tick();
  row.status = 'succeeded';
  await tick();
  assert.deepEqual(
    frames.slice(1).map((f) => [f.status, f.processedChunks]),
    [
      ['running', 0],
      ['running', 1],
      ['succeeded', 1],
    ],
  );
});

test('heartbeat pings live sockets and terminates unresponsive connections', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let pings: number = 0;
  let terminated: number = 0;
  const socket = {
    readyState: 1,
    send() {},
    on(event: string, fn: (...args: unknown[]) => void) {
      const list: ((...args: unknown[]) => void)[] = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    ping() {
      pings += 1;
    },
    terminate() {
      terminated += 1;
      for (const fn of listeners.get('close') ?? []) fn();
    },
  } as unknown as WebSocket;

  const context = {
    config: {},
    websocketClients: new Set(),
    db: {},
  } as unknown as ViewerContext;

  const realtime: ReturnType<typeof createRealtimeBroadcaster> = createRealtimeBroadcaster(context);
  realtime.registerConnection(socket, { ownerUserId: 'owner', sessionTokenHash: 's' });

  t.mock.timers.tick(30_000);
  assert.equal(pings, 1);
  assert.equal(terminated, 0);

  // Pong keeps the connection alive on the next heartbeat tick.
  for (const fn of listeners.get('pong') ?? []) fn();
  t.mock.timers.tick(30_000);
  assert.equal(pings, 2);
  assert.equal(terminated, 0);

  // Missing pong triggers termination on the next tick and cleans up websocketClients.
  t.mock.timers.tick(30_000);
  assert.equal(terminated, 1);
  assert.equal(context.websocketClients.size, 0);
});
