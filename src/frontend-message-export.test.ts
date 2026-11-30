import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSelectedMessageExport } from '../frontend/src/utils/message-export.js';
import type { ApiMessage } from './types.js';

type TestMessage = ApiMessage & { delivery?: { state: string; retry: () => void } };

const labels: {
  messageId: string;
  time: string;
  senderUid: string;
  senderName: string;
  messageKind: string;
  content: string;
} = {
  messageId: '消息 ID',
  time: '时间',
  senderUid: '发送者 ID',
  senderName: '发送者',
  messageKind: '消息类型',
  content: '内容',
};

function message(overrides: Partial<TestMessage> = {}): TestMessage {
  return {
    messageId: '9007199254740993',
    accountId: 'acc-1',
    groupId: 'group-1',
    groupName: '产品群',
    messageTime: 1_700_000_100,
    messageKind: 'text',
    isSystem: false,
    senderUid: '80001',
    senderName: '张三',
    senderAvatarUrl: null,
    senderProfileUrl: null,
    content: '消息',
    messageType: null,
    subType: null,
    mediaType: null,
    recallStatus: null,
    isRecalled: false,
    assets: [],
    ...overrides,
  };
}

test('selected CSV keeps IDs, multiline text, quotes and Unicode intact', () => {
  const result: ReturnType<typeof buildSelectedMessageExport> = buildSelectedMessageExport(
    [
      message({ content: '中文,"引号"\n第二行' }),
      message({ messageId: '2', messageTime: null, content: null, senderUid: null, senderName: null }),
    ],
    'csv',
    labels,
    (seconds) => `time:${seconds}`,
  );
  assert.equal(
    result.body,
    '\uFEFF消息 ID,时间,发送者 ID,发送者,消息类型,内容\r\n' +
      '9007199254740993,time:1700000100,80001,张三,text,"中文,""引号""\n第二行"\r\n' +
      '2,,,,text,',
  );
  assert.equal(result.contentType, 'text/csv;charset=utf-8');
});

test('selected CSV neutralizes spreadsheet formulas including leading whitespace', () => {
  for (const content of ['=1+1', '+1', '-1', '@SUM(A1)', '\tformula', '\rformula', '  =1+1']) {
    const result: ReturnType<typeof buildSelectedMessageExport> = buildSelectedMessageExport(
      [message({ content, senderName: '=1' })],
      'csv',
      labels,
      () => 'time',
    );
    assert.ok(result.body.includes(",'=1,text,"));
    assert.ok(result.body.includes(`'${content}`));
  }
});

test('selected JSON preserves quotes and media metadata without browser-only or raw state', () => {
  const quote: { sender: string; text: string; nested: null; messageId: string; quotedContent: string } = {
    sender: '李四',
    text: '回复',
    nested: null,
    messageId: '1',
    quotedContent: '原文',
  };
  const assets: {
    accountId: string;
    groupId: string;
    messageId: string;
    assetKey: string;
    assetType: string;
    url: string;
    title: string;
  }[] = [
    {
      accountId: 'acc-1',
      groupId: 'group-1',
      messageId: '2',
      assetKey: 'image',
      assetType: 'image',
      url: 'https://example.com/image.jpg',
      title: '图片',
    },
  ];
  const result: ReturnType<typeof buildSelectedMessageExport> = buildSelectedMessageExport(
    [
      message({ messageId: '2', quote, assets, rawJson: { extra: 'raw' } }),
      message({ messageId: '3', delivery: { state: 'sending', retry: () => {} } }),
      message({ messageId: '4', messageKind: 'system_notice', content: '加入群聊', isSystem: true }),
    ],
    'json',
    labels,
    () => 'time',
  );
  const rows: (Record<string, unknown> & { messageId: string })[] = JSON.parse(result.body);
  assert.deepEqual(
    rows.map((row: { messageId: string }) => row.messageId),
    ['2', '4'],
  );
  assert.deepEqual(rows[0].assets, assets);
  assert.deepEqual(rows[0].quote, quote);
  assert.equal(rows[0].rawJson, undefined);
  assert.equal(rows[0].delivery, undefined);
  assert.equal(rows[1].content, '加入群聊');
});
