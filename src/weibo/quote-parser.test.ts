import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseQuoteContent } from './quote-parser.js';
import { normalizeApiQuote, quoteSourceMatchesContent, quoteTreeMatchesTexts } from './quote-tree.js';

test('returns null for non-quote content', () => {
  assert.equal(parseQuoteContent('普通消息'), null);
  assert.equal(parseQuoteContent(''), null);
  assert.equal(parseQuoteContent('「引用」但没有分隔符'), null);
});

test('parses a single-level quote without sender', () => {
  const content =
    '「海南橡胶我前一阵建仓的」\n- - - - - - - - - - - - - - -\n@蓦回溯光 我感觉你要是涨了就后悔' satisfies string;
  const result: ReturnType<typeof parseQuoteContent> = parseQuoteContent(content);
  assert.equal(result?.sender, null);
  assert.equal(result?.text, '@蓦回溯光 我感觉你要是涨了就后悔');
  assert.equal(result?.nested?.sender, null);
  assert.equal(result?.nested?.text, '海南橡胶我前一阵建仓的');
  assert.equal(result?.nested?.nested, null);
});

test('parses a single-level quote with sender', () => {
  const content =
    '「@拱bot:焊电容只是破解的一环」\n- - - - - - - - - - - - - - -\n对，还需要 exploit' satisfies string;
  const result: ReturnType<typeof parseQuoteContent> = parseQuoteContent(content);
  assert.equal(result?.sender, '拱bot');
  assert.equal(result?.text, '对，还需要 exploit');
  assert.equal(result?.nested?.text, '焊电容只是破解的一环');
  assert.equal(result?.nested?.nested, null);
});

test('parses a single-level quote with a full-width sender separator', () => {
  const content: string =
    '「@6185659466：现在加密货币也不在去中心化了」\n' + '- - - - - - - - - - - - - - -\n' + '回复内容';
  const result: ReturnType<typeof parseQuoteContent> = parseQuoteContent(content);
  assert.equal(result?.sender, '6185659466');
  assert.equal(result?.nested?.text, '现在加密货币也不在去中心化了');
});

test('parses a two-level nested quote', () => {
  const content =
    '「@阿尼亚是安妮亞:「@拱bot:焊电容只是破解的一环」\n- - - - - - - - - - - - - - -\n对，还需要 exploit」\n- - - - - - - - - - - - - - -\n刚犹豫了半天要不要买' satisfies string;
  const result: ReturnType<typeof parseQuoteContent> = parseQuoteContent(content);
  assert.equal(result?.sender, '阿尼亚是安妮亞');
  assert.equal(result?.text, '刚犹豫了半天要不要买');
  assert.equal(result?.nested?.sender, '拱bot');
  assert.equal(result?.nested?.text, '对，还需要 exploit');
  assert.equal(result?.nested?.nested?.text, '焊电容只是破解的一环');
  assert.equal(result?.nested?.nested?.nested, null);
});

test('parses a three-level nested quote', () => {
  const content =
    '「@alice:「@bob:「@carol:deepest」\n- - - - - - - - - - - - - - -\nbobReply」\n- - - - - - - - - - - - - - -\naliceReply」\n- - - - - - - - - - - - - - -\nouterReply' satisfies string;
  const result: ReturnType<typeof parseQuoteContent> = parseQuoteContent(content);
  assert.equal(result?.sender, 'alice');
  assert.equal(result?.text, 'outerReply');
  assert.equal(result?.nested?.sender, 'bob');
  assert.equal(result?.nested?.text, 'aliceReply');
  assert.equal(result?.nested?.nested?.sender, 'carol');
  assert.equal(result?.nested?.nested?.text, 'bobReply');
  assert.equal(result?.nested?.nested?.nested?.text, 'deepest');
  assert.equal(result?.nested?.nested?.nested?.nested, null);
});

test('handles content with 「 used as regular quotation marks but no separator', () => {
  const content = '他说「你好」然后走了' satisfies string;
  assert.equal(parseQuoteContent(content), null);
});

test('handles deeply nested input without stack overflow', () => {
  let content: string = 'deepest';
  for (let i: number = 0; i < 15; i++) {
    content = `「@user${i}:${content}」\n- - - - - - - - - - - - - - -\nreply${i}`;
  }
  const result: ReturnType<typeof parseQuoteContent> = parseQuoteContent(content);
  assert.ok(result);
  assert.equal(result!.text, 'reply14');
});

test('handles quote content that itself contains the separator in plain text', () => {
  const content =
    '「测试 - - - - - - - - - - - - - - - 这种情况」\n- - - - - - - - - - - - - - -\nreply' satisfies string;
  const result: ReturnType<typeof parseQuoteContent> = parseQuoteContent(content);
  assert.ok(result);
  assert.equal(result!.text, 'reply');
});

test('normalizes persisted quote JSON and rejects malformed nested fields', () => {
  const normalized: ReturnType<typeof normalizeApiQuote> = normalizeApiQuote({
    sender: 'alice',
    senderUid: 'uid-1',
    text: 'reply',
    quotedContent: 'source',
    messageId: 'm-1',
    extra: 'discard me',
  });
  assert.deepEqual(normalized, {
    sender: 'alice',
    senderUid: 'uid-1',
    text: 'reply',
    nested: null,
    quotedContent: 'source',
    messageId: 'm-1',
  });
  assert.equal(normalizeApiQuote({ sender: 'alice', senderUid: 42, text: 'reply', nested: null }), null);
  assert.equal(normalizeApiQuote({ sender: 'alice', text: 'reply', nested: { quotedContent: 42 } }), null);
  assert.equal(normalizeApiQuote({ sender: 'alice', text: { bad: true }, nested: null }), null);
});

test('does not treat a bare ellipsis as an unbounded quote prefix', () => {
  const source: {
    messageId: string;
    messageTime: number;
    senderName: string;
    content: string;
    visibleText: null;
    quote: null;
  } = {
    messageId: 'source',
    messageTime: 1,
    senderName: 'Alice',
    content: 'some source text',
    visibleText: null,
    quote: null,
  };
  const quote: { sender: null; text: string; quotedContent: string; nested: null } = {
    sender: null,
    text: 'reply',
    quotedContent: '…',
    nested: null,
  };

  assert.equal(quoteSourceMatchesContent(source, '…'), false);
  assert.equal(quoteTreeMatchesTexts(quote, new Set(['some source text'])), false);
});

test('decodes the nested CADgen reply sent by the browser', () => {
  const { content } = JSON.parse(readFileSync('contracts/viewer/nested-reply.json', 'utf8'));
  const quote = parseQuoteContent(content);
  assert.equal(quote?.sender, 'CADgen的肉身');
  assert.equal(quote?.nested?.text, '@懒大王0916 10后马上就要上大学了…[衰]');
  assert.equal(quote?.nested?.nested?.text, '我们都算好的，10后被男女对立荼毒更严重');
});
