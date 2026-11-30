import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseSearchQuery, SearchQuerySyntaxError } from './utils.js';

describe('parseSearchQuery', () => {
  test('parses quoted terms, escaped quotes, and legacy filters', () => {
    const parsed: ReturnType<typeof parseSearchQuery> = parseSearchQuery(
      'from:"Alice Smith" AND "他说\\"你好\\"" msgtype:img',
    );
    assert.deepEqual(parsed.senderTerms, ['Alice Smith']);
    assert.deepEqual(parsed.textTerms, ['他说"你好"']);
    assert.deepEqual(parsed.mediaTypeFilters, ['img']);
    assert.deepEqual(parsed.positiveTextTerms, ['他说"你好"']);
    assert.throws(() => parseSearchQuery('他说\\"你好\\"'), SearchQuerySyntaxError);
  });

  test('honors NOT, AND, OR precedence and implicit AND', () => {
    const parsed: ReturnType<typeof parseSearchQuery> = parseSearchQuery('辅酶 OR 养生 AND NOT 牌');
    assert.deepEqual(parsed.expression, {
      type: 'or',
      left: { type: 'atom', atom: { kind: 'text', term: '辅酶' } },
      right: {
        type: 'and',
        left: { type: 'atom', atom: { kind: 'text', term: '养生' } },
        right: { type: 'not', expression: { type: 'atom', atom: { kind: 'text', term: '牌' } } },
      },
    });
    assert.deepEqual(parsed.positiveTextTerms, ['辅酶', '养生']);
    assert.deepEqual(parseSearchQuery('辅酶 (牌 OR 养生)').textTerms, ['辅酶', '牌', '养生']);
  });

  test('accepts symbolic operators and excludes negated terms from highlights', () => {
    const parsed: ReturnType<typeof parseSearchQuery> = parseSearchQuery('!(辅酶 || 养生) && "牌"');
    assert.deepEqual(parsed.positiveTextTerms, ['牌']);
    assert.deepEqual(parsed.textTerms, ['辅酶', '养生', '牌']);
  });

  test('rejects malformed expressions instead of silently broadening them', () => {
    for (const query of [
      'AND',
      '辅酶 OR',
      '(辅酶',
      '辅酶)',
      '辅酶 &&& 牌',
      '"未闭合',
      '"foo"bar',
      'foo"bar"',
      '"foo"OR"bar"',
      '"foo\\\\bar"',
      'msgtype:unknown',
    ]) {
      assert.throws(() => parseSearchQuery(query), SearchQuerySyntaxError);
    }
  });
});
