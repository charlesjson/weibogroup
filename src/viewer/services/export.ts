import * as XLSX from 'xlsx';
import type { FastifyReply } from 'fastify';
import type { SupportedLocale } from '../../i18n/locale.js';
import { serverText } from '../../i18n/server.js';
import { formatZonedDateTime } from '../../time.js';

export type ExportFormat = 'csv' | 'xlsx' | 'json';

export interface ExportRow {
  messageId: string;
  messageTime: number | null;
  senderUid: string | null;
  senderName: string | null;
  content: string | null;
  messageKind: string;
}

export interface ExportArtifact {
  contentType: string;
  filename: string;
  /** UTF-8 string (CSV, with BOM) or binary buffer (XLSX). */
  body: string | Buffer;
}

export interface BoundedMessageExport {
  rows: ExportRow[];
  rowLimit: number;
  truncated: boolean;
}

function headers(locale: SupportedLocale): string[] {
  return [
    serverText(locale, 'export.messageId'),
    serverText(locale, 'export.time'),
    serverText(locale, 'export.senderUid'),
    serverText(locale, 'export.senderName'),
    serverText(locale, 'export.messageType'),
    serverText(locale, 'export.content'),
  ];
}

function formatTime(ts: number | null, timeZone: string): string {
  if (ts == null) return '';
  return formatZonedDateTime(ts, timeZone);
}

function csvEscape(v: string | null | undefined): string {
  if (v == null) return '';
  const flattened = String(v).replace(/\r\n?|\n/g, ' ');
  // Excel and similar tools execute cells beginning with these characters as
  // formulas. Prefix an apostrophe so exported chat/user content stays data.
  const s = /^[=+\-@\t]/.test(flattened) ? `'${flattened}` : flattened;
  return s.includes(',') || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Sanitize an arbitrary base name into a safe download filename stem. */
export function exportFilenameBase(groupId: string, from?: string, to?: string, keyword?: string): string {
  const keywordPart = keyword?.trim()
    ? `_keyword_${keyword.trim().replace(/\s+/gu, '_').slice(0, 80)}`
    : '';
  return `messages_${groupId}${keywordPart}_${from ?? 'all'}_${to ?? 'now'}`.replace(/[^\w\-_.]/g, '_');
}

/**
 * Serialize exported message rows to CSV or XLSX. Pure: no DB / HTTP coupling,
 * so it can be unit-tested and reused by other callers (CLI tools, etc.).
 */
export function buildMessageExport(
  rows: ExportRow[],
  format: ExportFormat,
  filenameBase: string,
  timeZone = 'Asia/Shanghai',
  locale: SupportedLocale = 'zh-CN',
): ExportArtifact {
  if (format === 'json') {
    return {
      contentType: 'application/json; charset=utf-8',
      filename: `${filenameBase}.json`,
      body: JSON.stringify(rows, null, 2),
    };
  }

  if (format === 'xlsx') {
    const sheetData = [
      headers(locale),
      ...rows.map((r) => [r.messageId, formatTime(r.messageTime, timeZone), r.senderUid ?? '', r.senderName ?? '', r.messageKind, r.content ?? '']),
    ];
    const ws = XLSX.utils.aoa_to_sheet(sheetData);
    ws['!cols'] = [12, 20, 16, 16, 14, 60].map((w) => ({ wch: w }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, serverText(locale, 'export.sheetName'));
    const body = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    return {
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: `${filenameBase}.xlsx`,
      body,
    };
  }

  const header = headers(locale).join(',') + '\n';
  const body = rows
    .map((r) => [r.messageId, formatTime(r.messageTime, timeZone), r.senderUid, r.senderName, r.messageKind, r.content]
      .map(csvEscape).join(','))
    .join('\n');
  return {
    contentType: 'text/csv; charset=utf-8',
    filename: `${filenameBase}.csv`,
    // Prepend BOM so Excel detects UTF-8.
    body: '﻿' + header + body,
  };
}

/** Serialize a bounded export and apply the same download/truncation headers on every route. */
export function sendMessageExport(
  reply: FastifyReply,
  exported: BoundedMessageExport,
  format: ExportFormat,
  filenameBase: string,
  timeZone: string,
  locale: SupportedLocale,
): FastifyReply {
  const artifact = buildMessageExport(exported.rows, format, filenameBase, timeZone, locale);
  reply.header('content-type', artifact.contentType);
  reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(artifact.filename)}`);
  reply.header('x-result-count', String(exported.rows.length));
  reply.header('x-result-limit', String(exported.rowLimit));
  reply.header('x-result-truncated', String(exported.truncated));
  return reply.send(artifact.body);
}
