import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildMessageExport, exportFilenameBase, type ExportRow } from '../../exports/message-format.js';

const rows: ExportRow[] = [
  {
    messageId: '1',
    messageTime: 1700000000,
    senderUid: 'u1',
    senderName: '张三',
    content: 'hello, "world"',
    messageKind: 'user_message',
  },
  {
    messageId: '2',
    messageTime: null,
    senderUid: null,
    senderName: null,
    content: null,
    messageKind: 'system',
  },
];

describe('buildMessageExport', () => {
  test('CSV escapes commas/quotes and prepends a BOM', () => {
    const out: ReturnType<typeof buildMessageExport> = buildMessageExport(rows, 'csv', 'msgs');
    assert.equal(out.filename, 'msgs.csv');
    assert.match(out.contentType, /text\/csv/);
    const text: string = String(out.body);
    assert.ok(text.startsWith('﻿'), 'has UTF-8 BOM');
    assert.ok(text.includes('"hello, ""world"""'), 'escapes quotes and commas');
  });

  test('CSV neutralizes spreadsheet formulas in untrusted fields', () => {
    const out: ReturnType<typeof buildMessageExport> = buildMessageExport(
      [
        {
          messageId: '=1+1',
          messageTime: null,
          senderUid: '+cmd',
          senderName: '@SUM(A1)',
          content: '-2+3',
          messageKind: 'user_message',
        },
      ],
      'csv',
      'msgs',
    );
    const text: string = String(out.body);
    assert.match(text, /'=1\+1/);
    assert.match(text, /'\+cmd/);
    assert.match(text, /'@SUM\(A1\)/);
    assert.match(text, /'-2\+3/);
  });

  test('JSON export returns the rows verbatim', () => {
    const out: ReturnType<typeof buildMessageExport> = buildMessageExport(rows, 'json', 'msgs');
    assert.equal(out.filename, 'msgs.json');
    assert.match(out.contentType, /application\/json/);
    assert.deepEqual(JSON.parse(String(out.body)), rows);
  });

  test('CSV export formats message time in the configured timezone', () => {
    const out: ReturnType<typeof buildMessageExport> = buildMessageExport(
      [
        {
          messageId: 'tz',
          messageTime: 1783654242,
          senderUid: 'u1',
          senderName: '十月的米兰',
          content: '积存金？',
          messageKind: 'user_message',
        },
      ],
      'csv',
      'msgs',
      'Asia/Shanghai',
    );
    assert.match(String(out.body), /2026-07-10 11:30:42/);
    assert.doesNotMatch(String(out.body), /2026-07-10 03:30:42/);
  });

  test('XLSX export returns a binary buffer', () => {
    const out: ReturnType<typeof buildMessageExport> = buildMessageExport(rows, 'xlsx', 'msgs');
    assert.equal(out.filename, 'msgs.xlsx');
    assert.ok(Buffer.isBuffer(out.body));
    assert.ok((out.body as Buffer).length > 0);
  });

  test('localizes CSV headers', () => {
    const out: ReturnType<typeof buildMessageExport> = buildMessageExport(
      rows,
      'csv',
      'msgs',
      'Asia/Shanghai',
      'en',
    );
    assert.match(String(out.body), /Message ID,Time,Sender UID,Sender name,Message type,Content/);
    assert.doesNotMatch(String(out.body).split('\n')[0], /消息|发送者|内容/);
  });

  test('exportFilenameBase strips path/unsafe characters', () => {
    const base: string = exportFilenameBase('群/组:1', '2026-01-01', '2026-01-31');
    assert.doesNotMatch(base, /[/:]/, 'no slashes or colons remain');
    assert.ok(base.startsWith('messages_'));
    assert.ok(base.endsWith('_2026-01-01_2026-01-31'));
  });

  test('exportFilenameBase identifies a keyword-filtered export', () => {
    const base: string = exportFilenameBase('g1', undefined, undefined, 'alpha beta');
    assert.equal(base, 'messages_g1_keyword_alpha_beta_all_now');
  });
});
