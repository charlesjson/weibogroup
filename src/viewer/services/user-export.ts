import type { FastifyReply } from 'fastify';
import type { UserExportResult } from '../../exports/user-export.js';

// ── Reply helper ─────────────────────────────────────────────────────────────

export function sendUserMessagesExport(reply: FastifyReply, result: UserExportResult): FastifyReply {
  reply.header('content-type', result.contentType);
  reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`);
  reply.header('x-result-count', String(result.messageCount));
  reply.header('x-result-truncated', String(result.truncated));
  reply.header('x-export-assets', String(result.assetCount));
  reply.header('x-export-failed-assets', String(result.failedAssetCount));
  return reply.send(result.body);
}
