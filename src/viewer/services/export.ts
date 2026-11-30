import type { FastifyReply } from 'fastify';
import type { ChatDatabase } from '../../db/index.js';
import type { AdminExportQuery } from '../contracts/admin.js';
import { parseDayRange } from './common.js';
import { parseExportKeywords } from '../../db/repo/messages.js';
import {
  exportFilenameBase,
  type BoundedMessageExport,
  type ExportArtifact,
} from '../../exports/message-format.js';
import { serializeMessages } from '../../exports/runtime.js';
import { sendExportDownload } from './export-download.js';

export type ResolvedMessageExport =
  | { ok: true; fromTs?: number; toTs?: number; keyword?: string }
  | { ok: false; code: string; error: string };

interface MessageExportContext {
  db: Pick<ChatDatabase, 'messages'>;
  config: { timezone: string };
}

export function resolveMessageExport(input: AdminExportQuery, timeZone: string): ResolvedMessageExport {
  const range: ReturnType<typeof parseDayRange> = parseDayRange(input.from, input.to, timeZone);
  if (!range.ok) return range;
  if (input.keyword !== undefined) {
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(input.keyword)) {
      return { ok: false, code: 'INVALID_KEYWORD', error: 'keyword contains unsupported control characters' };
    }
    if (parseExportKeywords(input.keyword).length === 0) {
      return { ok: false, code: 'INVALID_KEYWORD', error: 'keyword must not be blank' };
    }
  }
  return { ok: true, fromTs: range.fromTs, toTs: range.toTs, keyword: input.keyword?.trim() };
}

export async function buildMessageExportArtifact(
  context: MessageExportContext,
  input: AdminExportQuery,
  resolved: Extract<ResolvedMessageExport, { ok: true }>,
  ownerUserId: string,
  signal: AbortSignal,
): Promise<{ artifact: ExportArtifact; exported: BoundedMessageExport }> {
  const {
    accountId,
    groupId,
    senderUid,
    from,
    to,
    format = 'csv',
    limit,
    locale = 'zh-CN',
  }: AdminExportQuery = input;
  const exported: Awaited<ReturnType<typeof context.db.messages.exportMessagesResult>> =
    await context.db.messages.exportMessagesResult({
      ownerUserId,
      accountId,
      groupId,
      from: resolved.fromTs,
      to: resolved.toTs,
      keyword: resolved.keyword,
      limit,
      senderUid,
      order: input.order,
    });
  const artifact: ExportArtifact = await serializeMessages(
    exported.rows,
    format,
    exportFilenameBase(groupId, from, to, resolved.keyword) +
      (senderUid ? `_sender_${senderUid.replace(/[^\w.-]/gu, '_').slice(0, 64)}` : ''),
    context.config.timezone,
    locale,
    signal,
  );
  return { artifact, exported };
}

/** Apply legacy direct-download headers after the shared export generation. */
export function sendMessageExport(
  reply: FastifyReply,
  { artifact, exported }: { artifact: ExportArtifact; exported: BoundedMessageExport },
): FastifyReply {
  return sendExportDownload(reply, artifact, {
    'x-result-count': exported.rows.length,
    'x-result-limit': exported.rowLimit,
    'x-result-truncated': exported.truncated,
  });
}
