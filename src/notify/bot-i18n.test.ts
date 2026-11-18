import assert from 'node:assert/strict';
import test from 'node:test';
import { botLocale, botText } from './bot-i18n.js';

test('botLocale defaults to Chinese and supports English Telegram language codes', () => {
  assert.equal(botLocale(), 'zh-CN');
  assert.equal(botLocale('zh-hans'), 'zh-CN');
  assert.equal(botLocale('en'), 'en');
  assert.equal(botLocale('en-US'), 'en');
});

test('botText interpolates Telegram binding messages', () => {
  assert.equal(
    botText('zh-CN', 'telegram.bind.successPrivate', { level: 'admin' }),
    '✅ 绑定成功，当前权限：admin',
  );
  assert.equal(
    botText('en', 'telegram.bind.successPrivate', { level: 'admin' }),
    '✅ Binding complete. Current permission: admin',
  );
});
