/** Owns read lifetimes: scope changes supersede reads; refreshes coalesce. */
export function createLatestTask<T>(options: {
  load(signal: AbortSignal): Promise<T>;
  commit(value: T): void;
  error(error: unknown): void;
  pending?(pending: boolean): void;
}) {
  let generation: number = 0;
  let controller: AbortController | undefined;
  let active: Promise<void> | undefined;
  let dirty: boolean = false;

  function cancel(): void {
    generation++;
    controller?.abort();
    controller = undefined;
    active = undefined;
    dirty = false;
    options.pending?.(false);
  }

  function run(): Promise<void> {
    cancel();
    const ownGeneration: number = generation;
    controller = new AbortController();
    const signal: AbortSignal = controller.signal;
    options.pending?.(true);
    const execute = async (): Promise<void> => {
      try {
        const result: Awaited<T> = await options.load(signal);
        if (generation === ownGeneration) options.commit(result);
      } catch (error: unknown) {
        if (generation === ownGeneration && !signal.aborted) options.error(error);
      } finally {
        if (generation === ownGeneration) {
          active = undefined;
          controller = undefined;
          options.pending?.(false);
          if (dirty) {
            dirty = false;
            void run();
          }
        }
      }
    };
    const pending: Promise<void> = execute();
    if (generation === ownGeneration && controller) active = pending;
    return pending;
  }

  function refresh(): Promise<void> {
    if (active) {
      dirty = true;
      return active;
    }
    return run();
  }

  return { run, refresh, cancel };
}
