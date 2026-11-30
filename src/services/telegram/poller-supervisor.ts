import { AbortController, type AbortSignal } from 'abort-controller';
import { rootLogger } from '../../logger.js';

export interface PollerConfig {
  id: number;
  fingerprint: string;
}

export interface PollerState {
  id: number;
  fingerprint: string;
  state: 'idle' | 'starting' | 'active' | 'degraded';
  consecutiveFailures: number;
  nextRetryAt: number;
  lastError: string | null;
}

export interface CommandRegistrationResult {
  registered: boolean;
  deduped: boolean;
  retryAt: number;
  error?: string;
}

export interface PollerSupervisorOptions {
  now?: () => number;
  start: (config: PollerConfig) => Promise<void>;
  stop: (id: number) => Promise<void>;
  baseRetryMs?: number;
  maxRetryMs?: number;
}

export interface PollerSupervisor {
  refresh(configs: readonly PollerConfig[]): Promise<void>;
  stopped(id: number, error?: unknown, fingerprint?: string): void;
  markStable(id: number): void;
  getState(id: number): PollerState | undefined;
  states(): PollerState[];
}

function errorType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export function createPollerSupervisor(options: PollerSupervisorOptions): PollerSupervisor {
  const now: () => number = options.now ?? Date.now;
  const baseRetryMs: number = options.baseRetryMs ?? 5_000;
  const maxRetryMs: number = options.maxRetryMs ?? 300_000;
  const states: Map<number, PollerState> = new Map<number, PollerState>();
  const active: Set<number> = new Set<number>();
  let refreshTail: Promise<void> = Promise.resolve();
  let latestDesired: Map<number, PollerConfig> = new Map<number, PollerConfig>();

  const failure = (state: PollerState, error: unknown): void => {
    state.state = 'degraded';
    state.consecutiveFailures += 1;
    state.nextRetryAt = now() + Math.min(maxRetryMs, baseRetryMs * 2 ** (state.consecutiveFailures - 1));
    state.lastError = error instanceof Error ? error.message : String(error);
    rootLogger.warn(
      {
        pollerId: state.id,
        failures: state.consecutiveFailures,
        errorType: errorType(error),
      },
      'telegram poller failed; retry scheduled',
    );
  };

  async function refreshOnce(configs: readonly PollerConfig[]): Promise<void> {
    const desired: Map<number, PollerConfig> = new Map(configs.map((config) => [config.id, config]));
    for (const [id, state] of states) {
      if (!desired.has(id)) {
        if (active.has(id)) await options.stop(id);
        active.delete(id);
        states.delete(id);
      }
    }
    for (const config of configs) {
      let state: PollerState | undefined = states.get(config.id);
      const changed: boolean = state !== undefined && state.fingerprint !== config.fingerprint;
      if (!state) {
        state = {
          id: config.id,
          fingerprint: config.fingerprint,
          state: 'idle',
          consecutiveFailures: 0,
          nextRetryAt: 0,
          lastError: null,
        };
        states.set(config.id, state);
      } else if (changed) {
        if (active.has(config.id)) await options.stop(config.id);
        active.delete(config.id);
        state.fingerprint = config.fingerprint;
        state.state = 'idle';
        state.consecutiveFailures = 0;
        state.nextRetryAt = 0;
        state.lastError = null;
      }
      if (active.has(config.id) || state.state === 'starting' || now() < state.nextRetryAt) continue;
      state.state = 'starting';
      try {
        await options.start(config);
        // A start callback may observe an immediate launch rejection and call
        // stopped() before its promise resolves. Do not overwrite that degraded
        // state with a false active status.
        if (state.state !== 'starting') continue;
        // A newer refresh may have removed or replaced this configuration while
        // the asynchronous start was in flight. Clean up the late start rather
        // than allowing an orphaned poller to become active.
        const currentDesired: PollerConfig | undefined = latestDesired.get(config.id);
        if (states.get(config.id) !== state || currentDesired?.fingerprint !== config.fingerprint) {
          await options.stop(config.id).catch(() => undefined);
          active.delete(config.id);
          if (!currentDesired && states.get(config.id) === state) states.delete(config.id);
          continue;
        }
        active.add(config.id);
        state.state = 'active';
        state.nextRetryAt = 0;
        state.lastError = null;
      } catch (error: unknown) {
        failure(state, error);
      }
    }
  }

  function refresh(configs: readonly PollerConfig[]): Promise<void> {
    const snapshot: PollerConfig[] = configs.map((config) => ({ ...config }));
    latestDesired = new Map(snapshot.map((config) => [config.id, config]));
    const run: Promise<void> = refreshTail.then(() => refreshOnce(snapshot));
    refreshTail = run.catch(() => undefined);
    return run;
  }

  function stopped(id: number, error?: unknown, fingerprint?: string): void {
    const state: PollerState | undefined = states.get(id);
    if (fingerprint !== undefined && state?.fingerprint !== fingerprint) return;
    active.delete(id);
    if (state && error) failure(state, error);
    else if (state) state.state = 'idle';
  }

  function markStable(id: number): void {
    const state: PollerState | undefined = states.get(id);
    if (!state || !active.has(id)) return;
    state.consecutiveFailures = 0;
    state.nextRetryAt = 0;
    state.lastError = null;
    state.state = 'active';
  }

  return {
    refresh,
    stopped,
    markStable,
    getState: (id: number): PollerState | undefined => states.get(id),
    states: (): PollerState[] => [...states.values()].map((state) => ({ ...state })),
  };
}

export interface CommandRegistration {
  botId: number;
  botToken: string;
  locale: string;
  commands: readonly unknown[];
  register: (signal: AbortSignal) => Promise<void>;
}

interface CommandRegistrationState {
  retryAt: number;
  failures: number;
  registered: boolean;
  lastError?: string;
}

export interface CommandRegistrar {
  register(input: CommandRegistration): Promise<CommandRegistrationResult>;
  state(
    input: Pick<CommandRegistration, 'botToken' | 'locale' | 'commands'>,
  ): CommandRegistrationResult | undefined;
}

export function createCommandRegistrar(
  now: () => number = Date.now,
  registrationTimeoutMs: number = 15_000,
): CommandRegistrar {
  const entries: Map<string, CommandRegistrationState> = new Map<string, CommandRegistrationState>();
  const inFlight: Map<string, Promise<CommandRegistrationResult>> = new Map<
    string,
    Promise<CommandRegistrationResult>
  >();
  const baseRetryMs: number = 5_000;
  const maxRetryMs: number = 300_000;
  async function register(input: CommandRegistration): Promise<CommandRegistrationResult> {
    const fingerprint: string = JSON.stringify({
      token: input.botToken,
      locale: input.locale,
      commands: input.commands,
    });
    const previous: CommandRegistrationState | undefined = entries.get(fingerprint);
    if (previous?.registered) return { registered: false, deduped: true, retryAt: 0 };
    if (previous && now() < previous.retryAt) {
      return { registered: false, deduped: false, retryAt: previous.retryAt, error: 'retry deferred' };
    }
    const pending: Promise<CommandRegistrationResult> | undefined = inFlight.get(fingerprint);
    if (pending) {
      const result: CommandRegistrationResult = await pending;
      return { ...result, registered: false, deduped: true };
    }
    const operation: Promise<CommandRegistrationResult> = (async (): Promise<CommandRegistrationResult> => {
      try {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const abortController: AbortController = new AbortController();
        try {
          await Promise.race([
            input.register(abortController.signal),
            new Promise<never>((_, reject) => {
              timeout = setTimeout(() => {
                abortController.abort();
                reject(new Error('command registration timed out'));
              }, registrationTimeoutMs);
            }),
          ]);
        } finally {
          if (timeout) clearTimeout(timeout);
        }
        entries.set(fingerprint, { retryAt: 0, failures: 0, registered: true });
        return { registered: true, deduped: false, retryAt: 0 };
      } catch (error: unknown) {
        const response: { parameters?: { retry_after?: unknown } } | undefined =
          typeof error === 'object' && error !== null && 'response' in error
            ? (error as { response?: { parameters?: { retry_after?: unknown } } }).response
            : undefined;
        const retryAfter: number = Number(response?.parameters?.retry_after ?? 0);
        const failures: number = (previous?.failures ?? 0) + 1;
        const retryDelay: number =
          retryAfter > 0 ? retryAfter * 1000 : Math.min(maxRetryMs, baseRetryMs * 2 ** (failures - 1));
        const lastError: string = error instanceof Error ? error.message : String(error);
        const retryAt: number = now() + retryDelay;
        entries.set(fingerprint, { retryAt, failures, registered: false, lastError });
        rootLogger.warn(
          {
            botId: input.botId,
            failures,
            errorType: errorType(error),
          },
          'telegram command registration failed; retry scheduled',
        );
        return { registered: false, deduped: false, retryAt, error: lastError };
      } finally {
        inFlight.delete(fingerprint);
      }
    })();
    inFlight.set(fingerprint, operation);
    return operation;
  }
  return {
    register,
    state(
      input: Pick<CommandRegistration, 'botToken' | 'locale' | 'commands'>,
    ): CommandRegistrationResult | undefined {
      const fingerprint: string = JSON.stringify({
        token: input.botToken,
        locale: input.locale,
        commands: input.commands,
      });
      const entry: CommandRegistrationState | undefined = entries.get(fingerprint);
      if (!entry) return undefined;
      return { registered: entry.registered, deduped: false, retryAt: entry.retryAt, error: entry.lastError };
    },
  };
}
