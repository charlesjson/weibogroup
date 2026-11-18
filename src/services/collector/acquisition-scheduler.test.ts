import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountSessionGovernor } from './governor.js';
import { createFairAcquisitionScheduler } from './acquisition-scheduler.js';

test('fair acquisition tick pauses commands/jobs at needs-login and resumes after probe success', async () => {
  const governor = new AccountSessionGovernor({ mode: 'enforce', cooldownBaseMs: 1, cooldownMaxMs: 1 });
  governor.recordOutcome('job', 'auth');
  governor.recordConfirmedAuthFailure();
  let commandCalls = 0;
  let historyCalls = 0;
  const callbacks = {
    runCanceling: async () => 'idle' as const,
    runCommand: async () => {
      commandCalls += 1;
      return 'processed' as const;
    },
    runHistory: async () => {
      historyCalls += 1;
      return 'processed' as const;
    },
  };

  const scheduler = createFairAcquisitionScheduler(governor, callbacks);
  assert.equal(await scheduler.runTick(), 'idle');
  assert.equal(commandCalls, 0);
  assert.equal(historyCalls, 0);

  await new Promise((resolve) => setTimeout(resolve, 2));
  await governor.executeProbe(async () => undefined);
  assert.equal(await scheduler.runTick(), 'processed');
  assert.equal(commandCalls, 1);
  assert.equal(historyCalls, 0);
});

test('fair acquisition tick seals cancellations before commands', async () => {
  const governor = new AccountSessionGovernor({ mode: 'enforce' });
  let commandCalls = 0;

  assert.equal(
    await createFairAcquisitionScheduler(governor, {
      runCanceling: async () => 'processed',
      runCommand: async () => {
        commandCalls += 1;
        return 'processed';
      },
      runHistory: async () => 'processed',
    }).runTick(),
    'processed',
  );
  assert.equal(commandCalls, 0);
});

test('continuous ready commands leave a bounded share of ticks for history', async () => {
  const governor = new AccountSessionGovernor({ mode: 'enforce' });
  const turns: string[] = [];
  const callbacks = {
    runCanceling: async () => 'idle' as const,
    runCommand: async () => {
      turns.push('command');
      return 'processed' as const;
    },
    runHistory: async () => {
      turns.push('history');
      return 'processed' as const;
    },
  };
  const scheduler = createFairAcquisitionScheduler(governor, callbacks);
  for (let tick = 0; tick < 30; tick++) await scheduler.runTick();
  assert.deepEqual(turns, Array.from({ length: 10 }, () => ['command', 'command', 'history']).flat());
});

test('an idle queue yields its slot immediately and due history retains priority', async () => {
  const governor = new AccountSessionGovernor({ mode: 'enforce' });
  const turns: string[] = [];
  let historyReady = false;
  let commandReady = true;
  const scheduler = createFairAcquisitionScheduler(governor, {
    runCanceling: async () => 'idle',
    runCommand: async () => {
      if (!commandReady) return 'idle';
      turns.push('command');
      return 'processed';
    },
    runHistory: async () => {
      if (!historyReady) return 'idle';
      turns.push('history');
      return 'processed';
    },
  });
  for (let tick = 0; tick < 6; tick++) assert.equal(await scheduler.runTick(), 'processed');
  assert.deepEqual(turns, Array(6).fill('command'));
  historyReady = true;
  await scheduler.runTick();
  assert.equal(turns.at(-1), 'history');
  commandReady = false;
  for (let tick = 0; tick < 3; tick++) assert.equal(await scheduler.runTick(), 'processed');
  assert.deepEqual(turns.slice(-4), Array(4).fill('history'));
  historyReady = false;
  assert.equal(await scheduler.runTick(), 'idle');
});

test("cancellations and governor pauses preserve an account's owed history turn", async () => {
  const governor = new AccountSessionGovernor({ mode: 'enforce' });
  const turns: string[] = [];
  let canceling = false;
  const scheduler = createFairAcquisitionScheduler(governor, {
    runCanceling: async () => {
      if (!canceling) return 'idle';
      turns.push('cancel');
      return 'processed';
    },
    runCommand: async () => {
      turns.push('command');
      return 'processed';
    },
    runHistory: async () => {
      turns.push('history');
      return 'processed';
    },
  });
  await scheduler.runTick();
  await scheduler.runTick();
  governor.setSessionStatus('needs-login');
  canceling = true;
  assert.equal(await scheduler.runTick(), 'processed');
  canceling = false;
  assert.equal(await scheduler.runTick(), 'idle');
  governor.setSessionStatus('active');
  await scheduler.runTick();
  assert.deepEqual(turns, ['command', 'command', 'cancel', 'history']);
});

test('fairness state belongs to each account independently', async () => {
  const turns: string[] = [];
  const createScheduler = (account: string) =>
    createFairAcquisitionScheduler(new AccountSessionGovernor(), {
      runCanceling: async () => 'idle',
      runCommand: async () => {
        turns.push(`${account}:command`);
        return 'processed';
      },
      runHistory: async () => {
        turns.push(`${account}:history`);
        return 'processed';
      },
    });
  const first = createScheduler('first');
  const second = createScheduler('second');
  await first.runTick();
  await first.runTick();
  await second.runTick();
  await first.runTick();
  assert.deepEqual(turns, ['first:command', 'first:command', 'second:command', 'first:history']);
});
