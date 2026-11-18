import type { SupportedLocale } from '../i18n/locale.js';
import { serverText } from '../i18n/server.js';
import { formatZonedDateTime } from '../time.js';

export interface NotifyAlert {
  matchedKeywords: string[];
  senderName: string;
  content: string;
  groupName: string;
  messageTime: number;
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function formatTime(epoch: number, timeZone?: string): string {
  return formatZonedDateTime(epoch, timeZone);
}

export function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 1) + '…';
}

function defaultTelegramAlertText(
  alert: NotifyAlert,
  timeZone: string | undefined,
  locale: SupportedLocale,
): string {
  const keywords = alert.matchedKeywords.map((k) => '#' + k).join(' ');
  const sender = escapeHtml(alert.senderName || serverText(locale, 'common.unknown'));
  const group = escapeHtml(alert.groupName || serverText(locale, 'common.unknown'));
  const time = formatTime(alert.messageTime, timeZone);
  const snippet = escapeHtml(truncate(alert.content, 200));

  return (
    '🔔 <b>' +
    keywords +
    '</b>\n\n' +
    '<b>' +
    serverText(locale, 'notification.sender') +
    '</b>' +
    sender +
    '\n' +
    '<b>' +
    serverText(locale, 'notification.group') +
    '</b>' +
    group +
    '\n' +
    '<b>' +
    serverText(locale, 'notification.time') +
    '</b>' +
    time +
    '\n\n' +
    snippet
  );
}

export function renderTelegramAlert(
  template: string | undefined,
  alert: NotifyAlert,
  timeZone?: string,
  locale: SupportedLocale = 'zh-CN',
): string {
  const raw = template?.trim();
  if (!raw) return defaultTelegramAlertText(alert, timeZone, locale);
  const values: Record<string, string> = {
    keywords: escapeHtml(alert.matchedKeywords.map((k) => '#' + k).join(' ')),
    sender: escapeHtml(alert.senderName || serverText(locale, 'common.unknown')),
    group: escapeHtml(alert.groupName || serverText(locale, 'common.unknown')),
    time: formatTime(alert.messageTime, timeZone),
    content: escapeHtml(truncate(alert.content, 200)),
  };
  return raw.replace(
    /\{\{\s*(keywords|sender|group|time|content)\s*\}\}/g,
    (_, key: string) => values[key] ?? '',
  );
}

function escapeDiscord(text: string): string {
  return text.replace(/([\\*_`~|>])/g, '\\$1');
}

function defaultDiscordAlertText(
  alert: NotifyAlert,
  timeZone: string | undefined,
  locale: SupportedLocale,
): string {
  const keywords = alert.matchedKeywords.map((k) => '#' + k).join(' ');
  return truncate(
    [
      '🔔 ' + escapeDiscord(keywords || serverText(locale, 'notification.senderMatch')),
      '',
      serverText(locale, 'notification.sender') +
        escapeDiscord(alert.senderName || serverText(locale, 'common.unknown')),
      serverText(locale, 'notification.group') +
        escapeDiscord(alert.groupName || serverText(locale, 'common.unknown')),
      serverText(locale, 'notification.time') + formatTime(alert.messageTime, timeZone),
      '',
      escapeDiscord(truncate(alert.content, 1200)),
    ].join('\n'),
    2000,
  );
}

export function renderDiscordAlert(
  template: string | undefined,
  alert: NotifyAlert,
  timeZone?: string,
  locale: SupportedLocale = 'zh-CN',
): string {
  const raw = template?.trim();
  if (!raw) return defaultDiscordAlertText(alert, timeZone, locale);
  const values: Record<string, string> = {
    keywords: escapeDiscord(alert.matchedKeywords.map((k) => '#' + k).join(' ')),
    sender: escapeDiscord(alert.senderName || serverText(locale, 'common.unknown')),
    group: escapeDiscord(alert.groupName || serverText(locale, 'common.unknown')),
    time: formatTime(alert.messageTime, timeZone),
    content: escapeDiscord(truncate(alert.content, 1200)),
  };
  return truncate(
    raw.replace(/\{\{\s*(keywords|sender|group|time|content)\s*\}\}/g, (_, key: string) => values[key] ?? ''),
    2000,
  );
}
