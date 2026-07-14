import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { WeiboMessage } from './api.js';
import { normalizeMessage } from './normalizer.js';

describe('normalizeMessage asset extraction', () => {
  test('does not classify a linked Weibo status fid as an upload attachment', () => {
    const raw: WeiboMessage = {
      id: 'message-1',
      time: 1_784_013_409,
      type: 321,
      media_type: 14,
      content: 'http://t.cn/example',
      fids: ['top-level-upload-fid'],
      url_objects: [
        {
          status: {
            fid: 'linked-status-fid',
            mid: 'linked-status-mid',
            text: 'linked status',
          },
        },
      ],
    };

    const normalized = normalizeMessage('account-1', 'group-1', raw);
    assert.deepEqual(
      normalized.assets
        .filter((asset) => asset.assetType === 'fid')
        .map((asset) => asset.assetKey),
      ['top-level-upload-fid'],
    );
    assert.equal(
      normalized.assets.some(
        (asset) => asset.assetType === 'weibo_status' && asset.assetKey === 'linked-status-mid',
      ),
      true,
    );
  });
});
