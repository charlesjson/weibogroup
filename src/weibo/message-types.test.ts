import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  describeWeiboMessage,
  WEIBO_MEDIA_TYPES,
  WEIBO_MESSAGE_TYPES,
  WEIBO_SUB_TYPES,
} from './message-types.js';

describe('Weibo message type descriptors', () => {
  test('recognizes lifecycle envelopes as system notices', () => {
    assert.equal(describeWeiboMessage({ messageType: WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE, content: '加入了群' }).category, 'system_notice');
    assert.equal(describeWeiboMessage({ messageType: WEIBO_MESSAGE_TYPES.RECALL, content: '撤回了一条消息' }).isSystem, true);
  });

  test('exposes the observed safety subtype as a shared enum', () => {
    assert.equal(WEIBO_SUB_TYPES.SAFETY_NOTICE, 101);
    assert.equal(WEIBO_SUB_TYPES.RECALL_PLACEHOLDER, WEIBO_SUB_TYPES.SAFETY_NOTICE);
    const descriptor = describeWeiboMessage({ messageType: WEIBO_MESSAGE_TYPES.CHAT, subType: WEIBO_SUB_TYPES.SAFETY_NOTICE, mediaType: WEIBO_MEDIA_TYPES.TEXT, content: '提醒' });
    assert.equal(descriptor.category, 'system_notice');
    assert.equal(descriptor.knownSubType, true);
  });

  test('maps observed media codes to semantic categories', () => {
    assert.equal(describeWeiboMessage({ mediaType: WEIBO_MEDIA_TYPES.IMAGE }).category, 'image');
    assert.equal(describeWeiboMessage({ mediaType: WEIBO_MEDIA_TYPES.VIDEO }).category, 'video');
    assert.equal(describeWeiboMessage({ mediaType: WEIBO_MEDIA_TYPES.RED_ENVELOPE }).category, 'red_envelope');
    assert.equal(describeWeiboMessage({ mediaType: WEIBO_MEDIA_TYPES.ANIMATED_EMOJI }).category, 'animated_emoji');
  });

  test('uses payload shape for media codes added by newer clients', () => {
    const descriptor = describeWeiboMessage({
      messageType: WEIBO_MESSAGE_TYPES.CHAT,
      rawJson: { voice: { audio_url: 'https://upload.api.weibo.com/voice.mp3' } },
    });
    assert.equal(descriptor.category, 'audio');
    assert.equal(descriptor.knownMediaType, false);
  });

  test('keeps unknown codes renderable through an explicit fallback', () => {
    const descriptor = describeWeiboMessage({ messageType: 999, mediaType: 999 });
    assert.equal(descriptor.category, 'unknown');
    assert.equal(descriptor.knownMessageType, false);
    assert.equal(descriptor.knownMediaType, false);
  });

  test('recognizes the legacy text envelope used by older clients', () => {
    const descriptor = describeWeiboMessage({ messageType: WEIBO_MESSAGE_TYPES.LEGACY_CHAT, mediaType: WEIBO_MEDIA_TYPES.TEXT, content: 'legacy text' });
    assert.equal(descriptor.knownMessageType, true);
    assert.equal(descriptor.category, 'text');
  });
});
