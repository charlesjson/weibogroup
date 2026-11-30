import * as XLSX from 'xlsx';
import type { SupportedLocale } from '../i18n/locale.js';
import { serverText } from '../i18n/server.js';
import { formatZonedDateTime } from '../time.js';
import type { ExportJobResult } from './types.js';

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
  result?: ExportJobResult;
}

/** Artifact written directly to disk by a streaming worker (zero Node heap buffering). */
export interface StreamedExportArtifact {
  contentType: string;
  filename: string;
  filePath: string;
  size: number;
  result?: ExportJobResult;
}

export type ExportJobArtifact = ExportArtifact | StreamedExportArtifact;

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
  const flattened: string = String(v).replace(/\r\n?|\n/g, ' ');
  // Excel and similar tools execute cells beginning with these characters as
  // formulas. Prefix an apostrophe so exported chat/user content stays data.
  const s: string = /^[=+\-@\t]/.test(flattened) ? `'${flattened}` : flattened;
  return s.includes(',') || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Sanitize an arbitrary base name into a safe download filename stem. */
export function exportFilenameBase(groupId: string, from?: string, to?: string, keyword?: string): string {
  const keywordPart: string = keyword?.trim()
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
    const sheetData: string[][] = [
      headers(locale),
      ...rows.map((r) => [
        r.messageId,
        formatTime(r.messageTime, timeZone),
        r.senderUid ?? '',
        r.senderName ?? '',
        r.messageKind,
        r.content ?? '',
      ]),
    ];
    const ws: XLSX.WorkSheet = XLSX.utils.aoa_to_sheet(sheetData);
    ws['!cols'] = [12, 20, 16, 16, 14, 60].map((w) => ({ wch: w }));
    const wb: XLSX.WorkBook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, serverText(locale, 'export.sheetName'));
    const body = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    return {
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename: `${filenameBase}.xlsx`,
      body,
    };
  }

  const header: string = headers(locale).join(',') + '\n';
  const body: string = rows
    .map((r) =>
      [r.messageId, formatTime(r.messageTime, timeZone), r.senderUid, r.senderName, r.messageKind, r.content]
        .map(csvEscape)
        .join(','),
    )
    .join('\n');
  return {
    contentType: 'text/csv; charset=utf-8',
    filename: `${filenameBase}.csv`,
    // Prepend BOM so Excel detects UTF-8.
    body: '﻿' + header + body,
  };
}
