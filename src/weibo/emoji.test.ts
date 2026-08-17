import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  extractWeiboEmojiFilenames,
  normalizeWeiboEmojiFilename,
  weiboEmojiAssetUrl,
} from './emoji.js';

describe('legacy Weibo emoji tokens', () => {
  test('extracts unique safe image filenames from message content', () => {
    assert.deepEqual(
      extractWeiboEmojiFilenames('a [/ee9092.png] b [/ee9092.png] c [/x_org.gif]'),
      ['ee9092.png', 'x_org.gif'],
    );
  });

  test('rejects path escapes and unsupported formats', () => {
    assert.equal(normalizeWeiboEmojiFilename('ee9092.png'), 'ee9092.png');
    assert.equal(normalizeWeiboEmojiFilename('../ee9092.png'), undefined);
    assert.equal(normalizeWeiboEmojiFilename('ee9092.jpg'), undefined);
    assert.deepEqual(extractWeiboEmojiFilenames('[/../escape.png] [/plain.txt]'), []);
  });

  test('builds the fixed Sina CDN URL without allowing a host override', () => {
    assert.equal(
      weiboEmojiAssetUrl('ee9092.png').href,
      'https://img.t.sinajs.cn/t3/style/images/common/face/emimage/ee9092.png',
    );
  });
});
