import type { FastifyReply } from 'fastify';
import type { SupportedLocale } from '../../i18n/locale.js';
import type { BoundedMessageExport, ExportFormat } from '../../exports/message-format.js';
import { serializeMessages } from '../../exports/runtime.js';

/** Serialize a bounded export and apply the same download/truncation headers on every route. */
export async function sendMessageExport(
  reply: FastifyReply,
  exported: BoundedMessageExport,
  format: ExportFormat,
  filenameBase: string,
  timeZone: string,
  locale: SupportedLocale,
  signal?: AbortSignal,
): Promise<FastifyReply> {
  const artifact = await serializeMessages(exported.rows, format, filenameBase, timeZone, locale, signal);
  reply.header('content-type', artifact.contentType);
  reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(artifact.filename)}`);
  reply.header('x-result-count', String(exported.rows.length));
  reply.header('x-result-limit', String(exported.rowLimit));
  reply.header('x-result-truncated', String(exported.truncated));
  return reply.send(artifact.body);
}
