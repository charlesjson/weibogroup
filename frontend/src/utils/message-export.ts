export type SelectedMessageExportFormat = 'csv' | 'json';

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

function csvCell(value: string | null | undefined): string {
  let text: string = value ?? '';
  // Keep chat text as data when a spreadsheet opens the CSV.
  if (/^\s*[=+\-@\t\r]/u.test(text)) text = `'${text}`;
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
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
