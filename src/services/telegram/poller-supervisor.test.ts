import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPollerSupervisor,
  createCommandRegistrar,
  type PollerConfig,
  type CommandRegistration,
  type CommandRegistrationResult,
} from './poller-supervisor.js';

const config = (fingerprint = 'fp-1'): PollerConfig => ({ id: 1, fingerprint });

test('poller supervisor backs off failed starts and does not let refresh bypass nextRetryAt', async () => {
  let now: number = 1_000;
  let starts: number = 0;
  const supervisor: ReturnType<typeof createPollerSupervisor> = createPollerSupervisor({
    now: () => now,
    start: async () => {
      starts += 1;
      throw new Error('offline');
    },
    stop: async () => undefined,
  });
  await supervisor.refresh([config()]);
  assert.equal(starts, 1);
  assert.equal(supervisor.getState(1)?.nextRetryAt, 6_000);
  now = 5_999;
  await supervisor.refresh([config()]);
  assert.equal(starts, 1);
  now = 6_000;
  await supervisor.refresh([config()]);
  assert.equal(starts, 2);
});

test('fingerprint changes retry immediately and stable starts reset failure count', async () => {
  let now: number = 1_000;
  let starts: number = 0;
  const supervisor: ReturnType<typeof createPollerSupervisor> = createPollerSupervisor({
    now: () => now,
    start: async () => {
      starts += 1;
      if (starts === 1) throw new Error('offline');
    },
    stop: async () => undefined,
  });
  await supervisor.refresh([config()]);
  await supervisor.refresh([config('fp-2')]);
  assert.equal(starts, 2);
  assert.equal(supervisor.getState(1)?.consecutiveFailures, 0);
  supervisor.markStable(1);
  assert.equal(supervisor.getState(1)?.consecutiveFailures, 0);
  supervisor.stopped(1, new Error('crash'));
  assert.equal(supervisor.getState(1)?.consecutiveFailures, 1);
});

test('poller failures back off across immediate crashes until a stable mark', async () => {
  let now: number = 1_000;
  let starts: number = 0;
  const supervisor: ReturnType<typeof createPollerSupervisor> = createPollerSupervisor({
    now: () => now,
    start: async () => {
      starts += 1;
    },
    stop: async () => undefined,
  });
  await supervisor.refresh([config()]);
  supervisor.stopped(1, new Error('crash-1'));
  now = 6_000;
  await supervisor.refresh([config()]);
  supervisor.stopped(1, new Error('crash-2'));
  assert.equal(supervisor.getState(1)?.nextRetryAt, 16_000);
  now = 16_000;
  await supervisor.refresh([config()]);
  supervisor.stopped(1, new Error('crash-3'));
  assert.equal(supervisor.getState(1)?.nextRetryAt, 36_000);
  assert.equal(starts, 3);
  now = 36_000;
  await supervisor.refresh([config()]);
  supervisor.markStable(1);
  supervisor.stopped(1, new Error('crash-after-stable'));
  assert.equal(supervisor.getState(1)?.nextRetryAt, 41_000);
});

test('does not overwrite an immediate launch rejection with active state', async () => {
  let supervisor: ReturnType<typeof createPollerSupervisor>;
  supervisor = createPollerSupervisor({
    start: async () => {
      supervisor.stopped(1, new Error('launch rejected'));
    },
    stop: async () => undefined,
  });
  await supervisor.refresh([config()]);
  const state: ReturnType<typeof supervisor.getState> = supervisor.getState(1);
  assert.equal(state?.state, 'degraded');
  assert.equal(state?.consecutiveFailures, 1);
  assert.match(state?.lastError ?? '', /launch rejected/u);
});

test('serializes refreshes and cleans up a start superseded by removal or replacement', async () => {
  let releaseStart: (() => void) | undefined;
  let startedResolve: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  const startGate = new Promise<void>((resolve) => {
    releaseStart = resolve;
  });
  let starts: number = 0;
  let concurrentStarts: number = 0;
  let maxConcurrentStarts: number = 0;
  let stops: number = 0;
  const supervisor: ReturnType<typeof createPollerSupervisor> = createPollerSupervisor({
    start: async () => {
      starts += 1;
      concurrentStarts += 1;
      maxConcurrentStarts = Math.max(maxConcurrentStarts, concurrentStarts);
      startedResolve?.();
      await startGate;
      concurrentStarts -= 1;
    },
    stop: async () => {
      stops += 1;
    },
  });

  const first: Promise<void> = supervisor.refresh([config('fp-a')]);
  await started;
  const replacement: Promise<void> = supervisor.refresh([config('fp-b')]);
  releaseStart?.();
  await Promise.all([first, replacement]);

  assert.equal(starts, 2);
  assert.equal(maxConcurrentStarts, 1);
  assert.equal(stops, 1);
  assert.equal(supervisor.getState(1)?.state, 'active');
  assert.equal(supervisor.getState(1)?.fingerprint, 'fp-b');

  let secondStartedResolve: (() => void) | undefined;
  const secondStarted = new Promise<void>((resolve) => {
    secondStartedResolve = resolve;
  });
  let releaseSecond: (() => void) | undefined;
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const serialSupervisor: ReturnType<typeof createPollerSupervisor> = createPollerSupervisor({
    start: async () => {
      secondStartedResolve?.();
      await secondGate;
    },
    stop: async () => undefined,
  });
  const queuedA: Promise<void> = serialSupervisor.refresh([config('fp-a')]);
  await secondStarted;
  const queuedB: Promise<void> = serialSupervisor.refresh([]);
  releaseSecond?.();
  await Promise.all([queuedA, queuedB]);
  assert.equal(serialSupervisor.getState(1), undefined);
});

test('ignores a late stop notification from a replaced fingerprint', async () => {
  const supervisor: ReturnType<typeof createPollerSupervisor> = createPollerSupervisor({
    start: async () => undefined,
    stop: async () => undefined,
  });
  await supervisor.refresh([config('fp-old')]);
  await supervisor.refresh([config('fp-new')]);
  supervisor.stopped(1, new Error('old poller stopped'), 'fp-old');
  assert.equal(supervisor.getState(1)?.state, 'active');
  assert.equal(supervisor.getState(1)?.fingerprint, 'fp-new');
});

test('command registrar deduplicates fingerprints and honors Telegram retry_after', async () => {
  let now: number = 10_000;
  let calls: number = 0;
  const registrar: ReturnType<typeof createCommandRegistrar> = createCommandRegistrar(() => now);
  const register = async (): Promise<void> => {
    calls += 1;
    if (calls === 1) {
      const error: Error & { response: { parameters: { retry_after: number } } } = Object.assign(
        new Error('429'),
        { response: { parameters: { retry_after: 30 } } },
      );
      throw error;
    }
  };
  const commands: { command: string; description: string }[] = [{ command: 'daily', description: 'Daily' }];
  await registrar.register({ botId: 1, botToken: 'token', locale: 'en', commands, register });
  await registrar.register({ botId: 1, botToken: 'token', locale: 'en', commands, register });
  assert.equal(calls, 1);
  now = 39_999;
  await registrar.register({ botId: 1, botToken: 'token', locale: 'en', commands, register });
  assert.equal(calls, 1);
  now = 40_000;
  await registrar.register({ botId: 1, botToken: 'token', locale: 'en', commands, register });
  assert.equal(calls, 2);
});

test('command registrar keeps locale fingerprints independent and retries generic failures', async () => {
  let now: number = 10_000;
  const registrar: ReturnType<typeof createCommandRegistrar> = createCommandRegistrar(() => now);
  const calls: string[] = [];
  const register =
    (locale: string, shouldFail = false): (() => Promise<void>) =>
    async (): Promise<void> => {
      calls.push(locale);
      if (shouldFail) throw new Error('offline');
    };
  const command = (locale: string): { command: string; description: string } => ({
    command: 'daily',
    description: locale,
  });
  await registrar.register({
    botId: 1,
    botToken: 'token',
    locale: 'default',
    commands: [command('default')],
    register: register('default'),
  });
  await registrar.register({
    botId: 1,
    botToken: 'token',
    locale: 'en',
    commands: [command('en')],
    register: register('en'),
  });
  await registrar.register({
    botId: 1,
    botToken: 'token',
    locale: 'zh',
    commands: [command('zh')],
    register: register('zh'),
  });
  await registrar.register({
    botId: 1,
    botToken: 'token',
    locale: 'default',
    commands: [command('default')],
    register: register('default'),
  });
  assert.deepEqual(calls, ['default', 'en', 'zh']);

  const failed: ReturnType<typeof registrar.register> = registrar.register({
    botId: 2,
    botToken: 'token-2',
    locale: 'en',
    commands: [command('en')],
    register: register('failed', true),
  });
  await failed;
  await registrar.register({
    botId: 2,
    botToken: 'token-2',
    locale: 'en',
    commands: [command('en')],
    register: register('failed', true),
  });
  assert.equal(calls.filter((locale) => locale === 'failed').length, 1);
  now += 5_000;
  await registrar.register({
    botId: 2,
    botToken: 'token-2',
    locale: 'en',
    commands: [command('en')],
    register: register('failed', true),
  });
  assert.equal(calls.filter((locale) => locale === 'failed').length, 2);
});

test('command registrar coalesces concurrent registration for the same fingerprint', async () => {
  const registrar: ReturnType<typeof createCommandRegistrar> = createCommandRegistrar();
  let calls: number = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const input: {
    botId: number;
    botToken: string;
    locale: string;
    commands: { command: string; description: string }[];
    register: () => Promise<void>;
  } = {
    botId: 1,
    botToken: 'shared-token',
    locale: 'default',
    commands: [{ command: 'daily', description: 'Daily' }],
    register: async (): Promise<void> => {
      calls += 1;
      await gate;
    },
  };
  const first: ReturnType<typeof registrar.register> = registrar.register(input);
  const second: ReturnType<typeof registrar.register> = registrar.register(input);
  await Promise.resolve();
  assert.equal(calls, 1);
  release?.();
  const [firstResult, secondResult]: [CommandRegistrationResult, CommandRegistrationResult] =
    await Promise.all([first, second]);
  assert.equal(firstResult.registered, true);
  assert.equal(secondResult.registered, false);
  assert.equal(secondResult.deduped, true);
});

test('command registrar releases a stalled in-flight registration into backoff', async () => {
  let now: number = 10_000;
  let calls: number = 0;
  let aborted: boolean = false;
  const registrar: ReturnType<typeof createCommandRegistrar> = createCommandRegistrar(() => now, 5);
  const input = {
    botId: 1,
    botToken: 'stalled-token',
    locale: 'default',
    commands: [{ command: 'daily', description: 'Daily' }],
    register: async (signal: import('abort-controller').AbortSignal): Promise<void> => {
      calls += 1;
      await new Promise<void>((_, reject) =>
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        }),
      );
    },
  } satisfies CommandRegistration;
  const first: Awaited<ReturnType<typeof registrar.register>> = await registrar.register(input);
  assert.match(first.error ?? '', /timed out/u);
  assert.equal(aborted, true);
  assert.equal(calls, 1);
  await registrar.register(input);
  assert.equal(calls, 1);
  now += 5_000;
  await registrar.register(input);
  assert.equal(calls, 2);
});
