import assert from 'node:assert/strict';
import { parseEmojiAssetUrl, resolveEmojiAssetPath, validateEmojiFilename } from './weibo-emoji-files.mjs';

assert.deepEqual(parseEmojiAssetUrl('https://face.t.sinajs.cn/a/2023_%20sprint_org.png'), {
  url: 'https://face.t.sinajs.cn/a/2023_%20sprint_org.png',
  filename: '2023_ sprint_org.png',
});
assert.equal(resolveEmojiAssetPath('/tmp/weibo-emoji-test', 'ok.gif'), '/tmp/weibo-emoji-test/ok.gif');

for (const value of [
  '',
  '.',
  '..',
  '../escape.png',
  'nested/file.png',
  'nested\\file.png',
  'bad\u0000.png',
  '.hidden.png',
  'plain.txt',
]) {
  assert.throws(() => validateEmojiFilename(value), value || '<empty>');
}
for (const url of [
  'file:///tmp/escape.png',
  'javascript:alert(1)',
  'https://face.t.sinajs.cn/a/%2e%2e%2fescape.png',
  'https://face.t.sinajs.cn/a/%00.png',
  'https://face.t.sinajs.cn/a/%ZZ.png',
  'https://face.t.sinajs.cn/a/',
]) {
  assert.throws(() => parseEmojiAssetUrl(url), url);
}

console.log('weibo emoji filename/URL safety checks passed');
