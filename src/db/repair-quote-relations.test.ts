import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repairGroup, type Row } from '../../scripts/repair-quote-relations.js';
import { parseQuoteContent } from '../weibo/quote-parser.js';

const sep = '\n- - - - - - - - - - - - - - -\n' satisfies string;
function row(id: string, sender: string, content: string): Row {
  return {
    account_id: 'a',
    group_id: 'g',
    message_id: id,
    message_time: Number(id),
    sender_name: sender,
    sender_uid: sender,
    content,
    quote: parseQuoteContent(content),
  };
}
function fixture(): Row[] {
  return [
    row('1', '懒大王', '原话'),
    row('2', 'CADgen', `「@懒大王:原话」${sep}@懒大王 我的看法`),
    row('3', '我', `「@懒大王:「@懒大王:原话」${sep}@懒大王 我的看法」${sep}我的回复`),
  ];
}
test('repairs nested author and links without changing raw text; repeat is idempotent', () => {
  const rows: Row[] = fixture();
  const result: ReturnType<typeof repairGroup> = repairGroup(rows);
  const change: (typeof result.changes)[number] = result.changes.find((c) => c.messageId === '3')!;
  assert.equal(change.after.sender, 'CADgen');
  assert.equal(change.after.messageId, '2');
  assert.equal(change.after.nested?.sender, '懒大王');
  assert.equal(change.after.nested?.messageId, '1');
  for (const change of result.changes)
    rows.find((r) => r.message_id === change.messageId)!.quote = change.after;
  assert.equal(repairGroup(rows).changes.length, 0);
  assert.match(rows[2]!.content!, /^「@懒大王:/);
});
test('does not rewrite historical nicknames or guess ambiguous duplicates', () => {
  const rows: Row[] = [row('1', '新昵称', '原话'), row('2', '我', `「@旧昵称:原话」${sep}回复`)];
  assert.equal(repairGroup(rows).changes.length, 0);
  const duplicate: Row[] = fixture();
  duplicate.unshift({ ...duplicate[1]!, message_id: '0', message_time: 0 });
  assert.equal(repairGroup(duplicate).changes.find((c) => c.messageId === '3')?.after.sender, '懒大王');
});
test('does not link future messages, other groups, media labels or truncated guesses', () => {
  for (const source of [row('4', '甲', '原话'), { ...row('1', '甲', '原话'), group_id: 'other' }]) {
    assert.equal(repairGroup([source, row('3', '我', `「原话」${sep}回复`)]).changes.length, 0);
  }
  assert.equal(repairGroup([row('1', '甲', '图片'), row('2', '我', `「图片」${sep}回复`)]).changes.length, 0);
  assert.equal(
    repairGroup([row('1', '甲', '长句子'), row('2', '我', `「长…」${sep}回复`)]).changes.length,
    0,
  );
});
