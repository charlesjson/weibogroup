import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { presentSearchMatch, presentSearchRows } from './search-presentation.js';

describe('search presentation', () => {
  test('page presentation retains row-specific Boolean branches and supports lean results', () => {
    const rows: (
      | { content: string; _searchScore: number; _semanticScore?: undefined }
      | { content: string; _searchScore: number; _semanticScore: number }
    )[] = [
      { content: 'foo', _searchScore: 2 },
      { content: 'bar baz', _searchScore: 1, _semanticScore: 0.5 },
    ];
    const query = 'foo OR (bar AND baz)' satisfies string;
    const presented: Record<string, unknown>[] = presentSearchRows(rows, query);
    assert.deepEqual(
      presented.map((row) => row.search),
      rows.map((row) => presentSearchMatch(row, query)),
    );
    assert.deepEqual(presentSearchRows(rows, query, false), [{ content: 'foo' }, { content: 'bar baz' }]);
  });
  test('does not match ordinary code-13 shares as red envelopes in highlight branches', () => {
    for (const url_objects of [
      [{ info: { url_long: 'https://example.com/share' } }],
      [{ status: { mid: '123', text: 'foo' } }],
    ]) {
      const match: ReturnType<typeof presentSearchMatch> = presentSearchMatch(
        { content: 'foo bar', mediaType: 13, rawJson: { url_objects } },
        '(msgtype:hongbao AND foo) OR bar',
      );
      assert.deepEqual(
        match.highlights.map((hit) => hit.matchedText),
        ['bar'],
      );
    }
    assert.deepEqual(
      presentSearchMatch(
        { content: '红包 foo', mediaType: 13, rawJson: {} },
        'msgtype:hongbao AND foo',
      ).highlights.map((hit) => hit.matchedText),
      ['foo'],
    );
  });
  test('returns plain-text snippets and offsets into original fields', () => {
    const row: { content: string; senderName: string; senderUid: string; _searchScore: number } = {
      content: `${'x'.repeat(100)}incident report${'y'.repeat(200)}`,
      senderName: 'Incident Owner',
      senderUid: 'uid-1',
      _searchScore: 4.123456789,
    };
    const match: ReturnType<typeof presentSearchMatch> = presentSearchMatch(row, 'incident report');
    assert.equal(match.score, 4.123457);
    assert.equal(match.mode, 'lexical');
    assert.equal(match.lexicalScore, 4.123457);
    assert.equal(match.semanticScore, null);
    assert.ok(match.snippet?.startsWith('…'));
    assert.ok(match.snippet?.endsWith('…'));
    assert.ok(
      match.highlights.some(
        (highlight) =>
          highlight.field === 'content' &&
          highlight.start === 100 &&
          highlight.end === 108 &&
          highlight.matchedText === 'incident',
      ),
    );
    assert.ok(!match.snippet?.includes('<mark>'));
  });

  test('strips internal score columns and omits metadata without a query', () => {
    const [row]: Record<string, unknown>[] = presentSearchRows(
      [{ messageId: '1', _searchScore: 3 }],
      undefined,
    );
    assert.deepEqual(row, { messageId: '1' });
  });

  test('from terms highlight sender fields without treating from: as content', () => {
    const match: ReturnType<typeof presentSearchMatch> = presentSearchMatch(
      { content: 'hello', senderName: 'Alice', senderUid: '42' },
      'from:Alice',
    );
    assert.deepEqual(match.highlights, [
      {
        field: 'senderName',
        start: 0,
        end: 5,
        matchedText: 'Alice',
      },
    ]);
  });

  test('exposes semantic and hybrid component scores without inventing lexical highlights', () => {
    const match: ReturnType<typeof presentSearchMatch> = presentSearchMatch(
      {
        content: 'The vehicle stopped working',
        _searchMode: 'semantic',
        _searchScore: 0.91,
        _semanticScore: 0.91,
      },
      'car failure',
    );
    assert.equal(match.mode, 'semantic');
    assert.equal(match.lexicalScore, null);
    assert.equal(match.semanticScore, 0.91);
    assert.deepEqual(match.highlights, []);
    assert.equal(match.snippet, 'The vehicle stopped working');
  });

  test('highlights only positive branches of a boolean expression', () => {
    const match: ReturnType<typeof presentSearchMatch> = presentSearchMatch(
      { content: '辅酶和牌，排除其他' },
      '辅酶 AND 牌 NOT 养生',
    );
    assert.deepEqual(
      match.highlights.map((highlight) => highlight.matchedText),
      ['辅酶', '牌'],
    );
  });

  test('highlights only the matched OR branch when another AND branch is incomplete', () => {
    const match: ReturnType<typeof presentSearchMatch> = presentSearchMatch(
      { content: 'foo bar' },
      'foo OR (bar AND baz)',
    );
    assert.deepEqual(
      match.highlights.map((highlight) => highlight.matchedText),
      ['foo'],
    );
  });

  test('does not highlight an incomplete AND expression or a negated branch', () => {
    assert.deepEqual(presentSearchMatch({ content: 'foo' }, 'foo AND bar').highlights, []);
    assert.deepEqual(presentSearchMatch({ content: 'foo bar' }, 'foo AND NOT bar').highlights, []);
  });

  test('applies De Morgan semantics when selecting highlights through nested NOT', () => {
    assert.deepEqual(
      presentSearchMatch({ content: 'foo' }, 'NOT (NOT foo OR bar)').highlights.map(
        (highlight) => highlight.matchedText,
      ),
      ['foo'],
    );
    assert.deepEqual(
      presentSearchMatch({ content: 'bar' }, 'NOT (foo OR NOT bar)').highlights.map(
        (highlight) => highlight.matchedText,
      ),
      ['bar'],
    );
    assert.deepEqual(presentSearchMatch({ content: 'foo bar' }, 'NOT (NOT foo OR bar)').highlights, []);
  });

  test('evaluates media filters without treating their names as text', () => {
    const match: ReturnType<typeof presentSearchMatch> = presentSearchMatch(
      { content: 'image attachment', mediaType: 1 },
      'msgtype:image OR attachment',
    );
    assert.deepEqual(
      match.highlights.map((highlight) => highlight.matchedText),
      ['attachment'],
    );
  });
});
