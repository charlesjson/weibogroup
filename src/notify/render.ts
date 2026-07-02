export interface NotifyAlert {
  matchedKeywords: string[];
  senderName: string;
  content: string;
  groupName: string;
  messageTime: number;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function formatTime(epoch: number): string {
  const d = new Date(epoch * 1000);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + ' '
    + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds());
}

export function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 1) + '…';
}

function defaultTelegramAlertText(alert: NotifyAlert): string {
  const keywords = alert.matchedKeywords.map((k) => '#' + k).join(' ');
  const sender = escapeHtml(alert.senderName || '未知');
  const group = escapeHtml(alert.groupName || '未知');
  const time = formatTime(alert.messageTime);
  const snippet = escapeHtml(truncate(alert.content, 200));

  return (
    '🔔 <b>' + keywords + '</b>\n\n' +
    '<b>发送者：</b>' + sender + '\n' +
    '<b>群组：</b>' + group + '\n' +
    '<b>时间：</b>' + time + '\n\n' +
    snippet
  );
}

export function renderTelegramAlert(template: string | undefined, alert: NotifyAlert): string {
  const raw = template?.trim();
  if (!raw) return defaultTelegramAlertText(alert);
  const values: Record<string, string> = {
    keywords: escapeHtml(alert.matchedKeywords.map((k) => '#' + k).join(' ')),
    sender: escapeHtml(alert.senderName || '未知'),
    group: escapeHtml(alert.groupName || '未知'),
    time: formatTime(alert.messageTime),
    content: escapeHtml(truncate(alert.content, 200)),
  };
  return raw.replace(/\{\{\s*(keywords|sender|group|time|content)\s*\}\}/g, (_, key: string) => values[key] ?? '');
}

function escapeDiscord(text: string): string {
  return text.replace(/([\\*_`~|>])/g, '\\$1');
}

function defaultDiscordAlertText(alert: NotifyAlert): string {
  const keywords = alert.matchedKeywords.map((k) => '#' + k).join(' ');
  return truncate([
    '🔔 ' + escapeDiscord(keywords || 'sender match'),
    '',
    '发送者：' + escapeDiscord(alert.senderName || '未知'),
    '群组：' + escapeDiscord(alert.groupName || '未知'),
    '时间：' + formatTime(alert.messageTime),
    '',
    escapeDiscord(truncate(alert.content, 1200)),
  ].join('\n'), 2000);
}

export function renderDiscordAlert(template: string | undefined, alert: NotifyAlert): string {
  const raw = template?.trim();
  if (!raw) return defaultDiscordAlertText(alert);
  const values: Record<string, string> = {
    keywords: escapeDiscord(alert.matchedKeywords.map((k) => '#' + k).join(' ')),
    sender: escapeDiscord(alert.senderName || '未知'),
    group: escapeDiscord(alert.groupName || '未知'),
    time: formatTime(alert.messageTime),
    content: escapeDiscord(truncate(alert.content, 1200)),
  };
  return truncate(raw.replace(/\{\{\s*(keywords|sender|group|time|content)\s*\}\}/g, (_, key: string) => values[key] ?? ''), 2000);
}
