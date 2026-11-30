import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { renderDiscordAlert, renderTelegramAlert } from './render.js';

const alert: {
  matchedKeywords: string[];
  senderName: string;
  content: string;
  groupName: string;
  messageTime: number;
} = {
  matchedKeywords: ['积存金'],
  senderName: '十月的米兰',
  content: '@拱bot 积存金？',
  groupName: '茧房建筑师协会',
  messageTime: 1783654242,
};

describe('notification rendering', () => {
  test('formats alert message time in the configured timezone', () => {
    const text: string = renderTelegramAlert(undefined, alert, 'Asia/Shanghai');
    assert.match(text, /时间：<\/b>2026-07-10 11:30:42/);
    assert.doesNotMatch(text, /2026-07-10 03:30:42/);
  });

  test('formats template time in the configured timezone', () => {
    const text: string = renderTelegramAlert('{{time}} {{sender}}', alert, 'Asia/Taipei');
    assert.equal(text, '2026-07-10 11:30:42 十月的米兰');
  });

  test('uses the same timezone formatter for Discord alerts', () => {
    const text: string = renderDiscordAlert(undefined, alert, 'Asia/Shanghai');
    assert.match(text, /时间：2026-07-10 11:30:42/);
  });

  test('localizes default Telegram and Discord alert labels', () => {
    const telegram: string = renderTelegramAlert(undefined, alert, 'Asia/Shanghai', 'en');
    const discord: string = renderDiscordAlert(undefined, alert, 'Asia/Shanghai', 'en');
    assert.match(telegram, /<b>Sender:<\/b>/);
    assert.match(telegram, /<b>Group:<\/b>/);
    assert.match(discord, /Sender:/);
    assert.match(discord, /Group:/);
    assert.doesNotMatch(telegram + discord, /发送者|群组|时间|未知/);
  });
});
