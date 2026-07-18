import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { presentSearchMatch, presentSearchRows } from './search-presentation.js';

describe('search presentation', () => {
  test('returns plain-text snippets and offsets into original fields', () => {
    const row = {
      content: `${'x'.repeat(100)}incident report${'y'.repeat(200)}`,
      senderName: 'Incident Owner',
      senderUid: 'uid-1',
      _searchScore: 4.123456789,
    };
    const match = presentSearchMatch(row, 'incident report');
    assert.equal(match.score, 4.123457);
    assert.ok(match.snippet?.startsWith('…'));
    assert.ok(match.snippet?.endsWith('…'));
    assert.ok(match.highlights.some((highlight) => (
      highlight.field === 'content'
      && highlight.start === 100
      && highlight.end === 108
      && highlight.matchedText === 'incident'
    )));
    assert.ok(!match.snippet?.includes('<mark>'));
  });

  test('strips internal score columns and omits metadata without a query', () => {
    const [row] = presentSearchRows([{ messageId: '1', _searchScore: 3 }], undefined);
    assert.deepEqual(row, { messageId: '1' });
  });

  test('from terms highlight sender fields without treating from: as content', () => {
    const match = presentSearchMatch({ content: 'hello', senderName: 'Alice', senderUid: '42' }, 'from:Alice');
    assert.deepEqual(match.highlights, [{
      field: 'senderName', start: 0, end: 5, matchedText: 'Alice',
    }]);
  });
});
