import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  buildPublicMessageUrl,
  messageReferenceSegments,
  normalizePublicBaseUrl,
  renderMessageReferencesHtml,
  renderMessageReferencesMarkdown,
} from './message-links.js';

describe('public message references', () => {
  test('normalizes an HTTP(S) public base without credentials, query or hash', () => {
    assert.equal(normalizePublicBaseUrl('https://chat.example.test/app'), 'https://chat.example.test/app/');
    for (const value of [
      'file:///tmp/chat',
      'https://user:secret@example.test',
      'https://example.test/?token=secret',
      'https://example.test/#fragment',
    ]) {
      assert.throws(() => normalizePublicBaseUrl(value), /publicBaseUrl/);
    }
  });

  test('builds an encoded viewer URL from account, group and message ids', () => {
    assert.equal(
      buildPublicMessageUrl('https://chat.example.test/app/', {
        accountId: 'acc/一',
        groupId: 'group & two',
        messageId: '5255825947109934',
      }),
      'https://chat.example.test/app/?accountId=acc%2F%E4%B8%80&groupId=group+%26+two&messageId=5255825947109934',
    );
  });

  test('recognizes single and grouped numeric citations without linking labels', () => {
    assert.deepEqual(messageReferenceSegments('结论 [5255825947109934]；证据 [5251, 5252]。[核心讨论]'), [
      { text: '结论 ' },
      { text: '[5255825947109934]', messageId: '5255825947109934' },
      { text: '；证据 [' },
      { text: '5251', messageId: '5251' },
      { text: ', ' },
      { text: '5252', messageId: '5252' },
      { text: ']。[核心讨论]' },
    ]);
  });

  test('renders escaped Telegram HTML with citation links', () => {
    assert.equal(
      renderMessageReferencesHtml('A < B [5251]', 'https://chat.example.test/', {
        accountId: 'acc',
        groupId: 'group',
      }),
      'A &lt; B <a href="https://chat.example.test/?accountId=acc&amp;groupId=group&amp;messageId=5251">[5251]</a>',
    );
  });

  test('renders single and grouped citations as Markdown links keeping brackets', () => {
    assert.equal(
      renderMessageReferencesMarkdown(
        '结论 [5255825947109934]；证据 [5251, 5252]。',
        (messageId) => `https://viewer.example.test/?messageId=${messageId}`,
      ),
      '结论 [[5255825947109934]](https://viewer.example.test/?messageId=5255825947109934)' +
        '；证据 [[5251](https://viewer.example.test/?messageId=5251), ' +
        '[5252](https://viewer.example.test/?messageId=5252)]。',
    );
  });

  test('leaves non-citation brackets and plain text untouched in Markdown', () => {
    assert.equal(
      renderMessageReferencesMarkdown('无引用 [核心讨论] 文本', (messageId) => `u/${messageId}`),
      '无引用 [核心讨论] 文本',
    );
  });
});
