import { expect, test } from 'playwright/test';
import {
  highlightSenderParts,
  projectContentHighlights,
  projectQuoteSenderHighlights,
  quoteChildSource,
} from '../src/utils/search-highlights';

const QUOTE_SEPARATOR = '」\n- - - - - - - - - - - - - - -\n' satisfies string;

test('projects raw offsets to the matching quote level without leaking across levels', () => {
  const raw: '「@Alice:foo」\n- - - - - - - - - - - - - - -\nfoo bar' = `「@Alice:foo${QUOTE_SEPARATOR}foo bar`;
  const nestedStart: number = raw.indexOf('foo');
  const replyStart: number = raw.lastIndexOf('foo');
  const highlights: (
    | { field: 'content'; start: number; end: number; matchedText: string }
    | { field: 'senderName'; start: number; end: number; matchedText: string }
  )[] = [
    { field: 'content' as const, start: nestedStart, end: nestedStart + 3, matchedText: 'foo' },
    { field: 'content' as const, start: replyStart, end: replyStart + 3, matchedText: 'foo' },
    { field: 'senderName' as const, start: 1, end: 6, matchedText: 'Alice' },
  ];
  const root: ReturnType<typeof projectContentHighlights> = projectContentHighlights('foo bar', highlights, {
    rawText: raw,
    start: 0,
  });
  expect(root.map(({ start, end, matchedText }) => ({ start, end, matchedText }))).toEqual([
    { start: 0, end: 3, matchedText: 'foo' },
  ]);

  const childSource: ReturnType<typeof quoteChildSource> = quoteChildSource({ rawText: raw, start: 0 });
  expect(childSource).toEqual({ rawText: 'foo', start: 8 });
  const child: ReturnType<typeof projectContentHighlights> = projectContentHighlights(
    'foo',
    highlights,
    childSource,
  );
  expect(child.map(({ start, end, matchedText }) => ({ start, end, matchedText }))).toEqual([
    { start: 0, end: 3, matchedText: 'foo' },
  ]);
});

test('falls back to exact matchedText for legacy normalized quote rows', () => {
  const projected: ReturnType<typeof projectContentHighlights> = projectContentHighlights('reply foo', [
    { field: 'content', start: 99, end: 102, matchedText: 'foo' },
    { field: 'senderName', start: 0, end: 5, matchedText: 'reply' },
  ]);
  expect(projected.map(({ start, end, matchedText }) => ({ start, end, matchedText }))).toEqual([
    { start: 6, end: 9, matchedText: 'foo' },
  ]);
});

test('keeps a UID match visible when a friendly sender name is present', () => {
  const parts: ReturnType<typeof highlightSenderParts> = highlightSenderParts('Alice', 'u-42', [
    { field: 'senderUid', start: 0, end: 4, matchedText: 'u-42' },
  ]);
  expect(parts).toEqual([
    { text: 'Alice', highlighted: false },
    { text: ' (', highlighted: false },
    { text: 'u-42', highlighted: true },
    { text: ')', highlighted: false },
  ]);
});

test('projects a raw quote-sender hit onto the visible @sender label', () => {
  const raw: '「@Alice:foo」\n- - - - - - - - - - - - - - -\nreply' = `「@Alice:foo${QUOTE_SEPARATOR}reply`;
  const start: number = raw.indexOf('Alice');
  const projected: ReturnType<typeof projectQuoteSenderHighlights> = projectQuoteSenderHighlights(
    '@Alice',
    [{ field: 'content', start, end: start + 5, matchedText: 'Alice' }],
    { rawText: raw, start: 0 },
  );
  expect(projected).toEqual([{ field: 'content', start: 1, end: 6, matchedText: 'Alice' }]);
});
