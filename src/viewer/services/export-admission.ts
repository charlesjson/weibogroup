import type { FastifyReply } from 'fastify';

let activeExports = 0;
/** Includes reads and images, so waiting HTTP requests cannot accumulate full datasets. */
export async function withExportAdmission(
  reply: FastifyReply, run: (signal: AbortSignal) => Promise<unknown>,
): Promise<unknown> {
  if (activeExports >= 1) return reply.code(503).header('retry-after', '5').send({
    code: 'EXPORT_BUSY', error: 'An export is already running. Please retry shortly.',
  });
  activeExports++;
  const controller = new AbortController();
  const close = (): void => { if (!reply.raw.writableEnded) controller.abort(); };
  reply.raw.once('close', close);
  const timeout = setTimeout(() => controller.abort(new Error('Export time budget exceeded')), 10 * 60 * 1000);
  timeout.unref?.();
  try { return await run(controller.signal); }
  finally {
    clearTimeout(timeout); reply.raw.off('close', close); activeExports--;
  }
}
