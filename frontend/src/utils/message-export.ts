export type SelectedMessageExportFormat = 'csv' | 'json' | 'txt' | 'md';

// A structural input keeps this pure serializer usable in both browser and
// Node tests without importing frontend-only types or runtime state.
export interface SelectedMessageExportInput {
  messageId: string;
  accountId: string;
  groupId: string;
  groupName: string | null;
  messageTime: number | null;
  senderUid: string | null;
  senderName: string | null;
  messageKind: string;
  content: string | null;
  isRecalled: boolean;
  assets: unknown[];
  quote?: unknown;
  delivery?: unknown;
}

export interface MessageExportLabels {
  messageId: string;
  time: string;
  senderUid: string;
  senderName: string;
  messageKind: string;
  content: string;
}

interface QuotePreview {
  sender?: string | null;
  senderUid?: string | null;
  text?: string | null;
  nested?: QuotePreview | null;
}

interface AssetPreview {
  assetType?: string;
  title?: string | null;
  url?: string | null;
}

function csvCell(value: string | null | undefined): string {
  let text: string = value ?? '';
  // Keep chat text as data when a spreadsheet opens the CSV.
  if (/^\s*[=+\-@\t\r]/u.test(text)) text = `'${text}`;
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function formatSender(message: SelectedMessageExportInput): string {
  const name: string = message.senderName?.trim() ?? '';
  const uid: string = message.senderUid?.trim() ?? '';
  if (name && uid && name !== uid) return `${name} (${uid})`;
  return name || uid || '-';
}

function quoteSummary(quote: unknown): { sender: string; text: string } | null {
  if (!quote || typeof quote !== 'object') return null;
  const q = quote as QuotePreview;
  const target: QuotePreview = q.nested ?? q;
  const text: string = typeof target.text === 'string' ? target.text.trim() : '';
  const sender: string =
    (typeof q.sender === 'string' && q.sender.trim()) ||
    (typeof q.senderUid === 'string' && q.senderUid.trim()) ||
    (typeof target.sender === 'string' && target.sender.trim()) ||
    '';
  if (!text && !sender) return null;
  return { sender, text };
}

function formatAssetsList(assets: unknown[]): string[] {
  const items: string[] = [];
  for (const raw of assets) {
    if (!raw || typeof raw !== 'object') continue;
    const asset = raw as AssetPreview;
    const kind: string = asset.assetType || 'asset';
    const title: string = asset.title?.trim() || '';
    const url: string = asset.url?.trim() || '';
    if (title && url) items.push(`[${kind}] ${title} (${url})`);
    else if (url) items.push(`[${kind}] ${url}`);
    else if (title) items.push(`[${kind}] ${title}`);
    else items.push(`[${kind}]`);
  }
  return items;
}

/** Serialize the selected, persisted messages in their displayed order. */
export function buildSelectedMessageExport(
  messages: SelectedMessageExportInput[],
  format: SelectedMessageExportFormat,
  labels: MessageExportLabels,
  formatTime: (seconds: number | null) => string,
): { body: string; contentType: string } {
  const persisted: SelectedMessageExportInput[] = messages.filter((message) => !message.delivery);
  if (format === 'json') {
    const rows: {
      messageId: string;
      accountId: string;
      groupId: string;
      groupName: string | null;
      messageTime: number | null;
      senderUid: string | null;
      senderName: string | null;
      messageKind: string;
      content: string | null;
      isRecalled: boolean;
      assets: unknown[];
      quote: {} | null;
    }[] = persisted.map((message) => ({
      messageId: message.messageId,
      accountId: message.accountId,
      groupId: message.groupId,
      groupName: message.groupName,
      messageTime: message.messageTime,
      senderUid: message.senderUid,
      senderName: message.senderName,
      messageKind: message.messageKind,
      content: message.content,
      isRecalled: message.isRecalled,
      assets: message.assets ?? [],
      quote: message.quote ?? null,
    }));
    return { body: JSON.stringify(rows, null, 2), contentType: 'application/json;charset=utf-8' };
  }
  if (format === 'txt') {
    const blocks: string[] = persisted.map((message) => {
      const time: string = message.messageTime == null ? '-' : formatTime(message.messageTime);
      const header: string = `[${time}] ${formatSender(message)} (#${message.messageId})`;
      const lines: string[] = [header];
      const quoted = quoteSummary(message.quote);
      if (quoted) {
        const prefix: string = quoted.sender ? `@${quoted.sender}: ` : '';
        lines.push(`  > ${prefix}${quoted.text.replace(/\r?\n/gu, '\n  > ')}`);
      }
      const body: string = message.content?.trim() ?? '';
      if (body) lines.push(body);
      else if (message.messageKind && message.messageKind !== 'text') lines.push(`[${message.messageKind}]`);
      if (message.isRecalled) lines.push('(recalled)');
      const assets: string[] = formatAssetsList(message.assets ?? []);
      for (const item of assets) lines.push(`  ${item}`);
      return lines.join('\n');
    });
    return {
      body: blocks.join('\n\n') + (blocks.length ? '\n' : ''),
      contentType: 'text/plain;charset=utf-8',
    };
  }
  if (format === 'md') {
    const groupTitle: string = persisted[0]?.groupName?.trim() || persisted[0]?.groupId || 'Messages';
    const lines: string[] = [`# ${groupTitle}`, ''];
    for (const message of persisted) {
      const time: string = message.messageTime == null ? '-' : formatTime(message.messageTime);
      const recalledTag: string = message.isRecalled ? ' _(recalled)_' : '';
      lines.push(`### ${formatSender(message)} · \`${time}\` · \`#${message.messageId}\`${recalledTag}`, '');
      const quoted = quoteSummary(message.quote);
      if (quoted) {
        const prefix: string = quoted.sender ? `**@${quoted.sender}**: ` : '';
        const quotedLines: string[] = `${prefix}${quoted.text}`.split(/\r?\n/u);
        for (const qLine of quotedLines) lines.push(`> ${qLine}`);
        lines.push('');
      }
      const body: string = message.content?.trim() ?? '';
      if (body) lines.push(body, '');
      else if (message.messageKind && message.messageKind !== 'text') lines.push(`_[${message.messageKind}]_`, '');
      const assets: string[] = formatAssetsList(message.assets ?? []);
      if (assets.length) {
        for (const item of assets) lines.push(`- ${item}`);
        lines.push('');
      }
    }
    return {
      body: lines.join('\n'),
      contentType: 'text/markdown;charset=utf-8',
    };
  }
  const rows: (string | null)[][] = [
    [labels.messageId, labels.time, labels.senderUid, labels.senderName, labels.messageKind, labels.content],
    ...persisted.map((message) => [
      message.messageId,
      message.messageTime == null ? '' : formatTime(message.messageTime),
      message.senderUid,
      message.senderName,
      message.messageKind,
      message.content,
    ]),
  ];
  return {
    body: '\uFEFF' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n'),
    contentType: 'text/csv;charset=utf-8',
  };
}
