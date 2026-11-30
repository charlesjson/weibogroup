import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serializeMessages } from './runtime.js';
import type { ExportArtifact } from './message-format.js';

const rows: {
  messageId: string;
  messageTime: number;
  senderUid: string;
  senderName: string;
  content: string;
  messageKind: string;
}[] = Array.from({ length: 20000 }, (_, i) => ({
  messageId: String(i),
  messageTime: 1783654242,
  senderUid: 'u',
  senderName: '测试',
  content: 'export',
  messageKind: 'user_message',
}));

test('large serialization leaves the calling event loop responsive and preserves output', async () => {
  let completed: boolean = false;
  const pending: Promise<ExportArtifact> = serializeMessages(
    rows,
    'xlsx',
    'messages',
    'Asia/Shanghai',
    'zh-CN',
  ).then((value) => {
    completed = true;
    return value;
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.equal(completed, false);
  const artifact: ExportArtifact = await pending;
  assert.ok(Buffer.isBuffer(artifact.body));
  assert.equal(artifact.filename, 'messages.xlsx');
  assert.equal(artifact.body.subarray(0, 2).toString(), 'PK');
});

test('cancelling a large serialization terminates its worker', async () => {
  const controller: AbortController = new AbortController();
  const pending: ReturnType<typeof serializeMessages> = serializeMessages(
    rows,
    'csv',
    'messages',
    'UTC',
    'en',
    controller.signal,
  );
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});
