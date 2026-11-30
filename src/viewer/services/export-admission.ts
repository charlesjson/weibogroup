import type { FastifyReply } from 'fastify';

let activeExports: number = 0;
async function runInExportSlot<T>(run: (signal: AbortSignal) => Promise<T>, source: AbortSignal): Promise<T> {
  source.throwIfAborted();
  activeExports++;
  const controller: AbortController = new AbortController();
  const abort = (): void => controller.abort(source.reason);
  source.addEventListener('abort', abort, { once: true });
  const timeout: ReturnType<typeof setTimeout> = setTimeout(
    () => controller.abort(new Error('Export time budget exceeded')),
    10 * 60 * 1000,
  );
  timeout.unref?.();
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timeout);
    source.removeEventListener('abort', abort);
    activeExports--;
  }
}

/** Background jobs wait for the same single export slot used by legacy downloads. */
export async function runBackgroundExport<T>(
  run: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  while (activeExports >= 1) {
    signal.throwIfAborted();
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
  }
  return runInExportSlot(run, signal);
}
/** Includes reads and images, so waiting HTTP requests cannot accumulate full datasets. */
export async function withExportAdmission(
  reply: FastifyReply,
  run: (signal: AbortSignal) => Promise<unknown>,
): Promise<unknown> {
  if (activeExports >= 1)
    return reply.code(503).header('retry-after', '5').send({
      code: 'EXPORT_BUSY',
      error: 'An export is already running. Please retry shortly.',
    });
  const controller: AbortController = new AbortController();
  const close = (): void => {
    if (!reply.raw.writableEnded) controller.abort();
  };
  reply.raw.once('close', close);
  try {
    return await runInExportSlot(run, controller.signal);
  } finally {
    reply.raw.off('close', close);
  }
}
