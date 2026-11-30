import type { AccountSessionGovernor } from './governor.js';

export type WorkQuantumResult = 'processed' | 'idle';

/** One scheduler per account; two interactive quanta reserve the next turn for history. */
export function createFairAcquisitionScheduler(
  governor: AccountSessionGovernor,
  callbacks: {
    runCanceling: () => Promise<WorkQuantumResult>;
    runCommand: () => Promise<WorkQuantumResult>;
    runHistory: () => Promise<WorkQuantumResult>;
  },
): { runTick(): Promise<WorkQuantumResult> } {
  let consecutiveCommands: number = 0;
  return {
    async runTick(): Promise<WorkQuantumResult> {
      const canceling: WorkQuantumResult = await callbacks.runCanceling();
      if (canceling === 'processed') return canceling;
      if (governor.shouldPauseBackgroundWork()) return 'idle';

      const historyFirst: boolean = consecutiveCommands >= 2;
      if (historyFirst && (await callbacks.runHistory()) === 'processed') {
        consecutiveCommands = 0;
        return 'processed';
      }
      const command: WorkQuantumResult = await callbacks.runCommand();
      if (command === 'processed') {
        consecutiveCommands = Math.min(2, consecutiveCommands + 1);
        return command;
      }
      if (historyFirst) return 'idle';
      const history: WorkQuantumResult = await callbacks.runHistory();
      if (history === 'processed') consecutiveCommands = 0;
      return history;
    },
  };
}
