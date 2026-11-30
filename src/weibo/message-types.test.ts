import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  describeWeiboMessage,
  WEIBO_MEDIA_TYPES,
  WEIBO_MESSAGE_TYPES,
  WEIBO_SUB_TYPES,
} from './message-types.js';

describe('Weibo message type descriptors', () => {
  test('prefers linked payloads over the shared red-envelope code, including sparse cards', () => {
    for (const object_type of [
      'webpage',
      'video',
      'wbox',
      'wenda',
      'cardlist',
      'topic_share',
      'group',
      'topic',
      'future_card',
    ]) {
      assert.equal(
        describeWeiboMessage({
          id: 'share',
          media_type: 13,
          url_objects: [{ object: { object: { object_type, target_url: 'https://example.com/share' } } }],
        }).category,
        'card',
        object_type,
      );
    }
    assert.equal(
      describeWeiboMessage({
        id: 'share',
        media_type: 13,
        url_objects: [{ info: { url_long: 'https://example.com/share' } }],
      }).category,
      'card',
    );
    assert.equal(
      describeWeiboMessage({
        id: 'share',
        media_type: 13,
        url_objects: [{ status: { mid: '123', text: '微博正文' } }],
      }).category,
      'weibo_status',
    );
    assert.equal(
      describeWeiboMessage({
        id: 'share',
        media_type: 13,
        url_objects: [{ object: { object: { emoticon_type: '1', gif_name: '开心' } } }],
      }).category,
      'emoticon_card',
    );
    assert.equal(
      describeWeiboMessage({
        id: 'red',
        media_type: 13,
        red_envelope: {},
        url_objects: [{ info: { url_long: 'https://example.com/red' } }],
      }).category,
      'red_envelope',
    );
  });

  test('does not infer attachments from sender or linked author identity fields', () => {
    const user: {
      idstr: string;
      screen_name: string;
      voice: { audio_url: string };
      latitude: number;
      longitude: number;
    } = {
      idstr: '123',
      screen_name: '作者',
      voice: { audio_url: 'https://example.com/intro.mp3' },
      latitude: 23,
      longitude: 113,
    };
    assert.equal(
      describeWeiboMessage({ media_type: 0, content: '普通文字', from_user: user }).category,
      'text',
    );
    assert.equal(describeWeiboMessage({ media_type: 999, content: '普通文字', user }).category, 'text');
    for (const coordinates of [
      { latitude: 23 },
      { latitude: 91, longitude: 113 },
      { latitude: 'unknown', longitude: 113 },
    ]) {
      assert.equal(
        describeWeiboMessage({ media_type: 0, content: '普通文字', ...coordinates }).category,
        'text',
      );
    }
  });
  test('does not classify a user-profile share reusing media_type=13 as a red envelope', () => {
    const raw: {
      type: number;
      media_type: number;
      content: string;
      url_objects: { info: { url_long: string }; user: { idstr: string; screen_name: string } }[];
    } = {
      type: 321,
      media_type: 13,
      content: 'http://weibo.com/u/5464236560',
      url_objects: [
        {
          info: { url_long: 'http://weibo.com/u/5464236560' },
          user: { idstr: '5464236560', screen_name: '分享的用户' },
        },
      ],
    };
    assert.equal(describeWeiboMessage(raw).category, 'card');
  });
  test('recognizes lifecycle envelopes as system notices', () => {
    assert.equal(
      describeWeiboMessage({ messageType: WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE, content: '加入了群' }).category,
      'system_notice',
    );
    assert.equal(
      describeWeiboMessage({ messageType: WEIBO_MESSAGE_TYPES.RECALL, content: '撤回了一条消息' }).isSystem,
      true,
    );
  });

  test('does not classify ordinary payloads that reuse lifecycle numeric codes', () => {
    const ordinary: ReturnType<typeof describeWeiboMessage> = describeWeiboMessage({
      messageType: WEIBO_MESSAGE_TYPES.RECALL,
      subType: WEIBO_SUB_TYPES.RECALL_PLACEHOLDER,
      mediaType: WEIBO_MEDIA_TYPES.TEXT,
      content: '普通正文，不是系统提示',
      rawJson: { type: WEIBO_MESSAGE_TYPES.RECALL, sub_type: WEIBO_SUB_TYPES.RECALL_PLACEHOLDER },
    });
    assert.equal(ordinary.category, 'text');
    assert.equal(ordinary.isSystem, false);

    const redEnvelope: ReturnType<typeof describeWeiboMessage> = describeWeiboMessage({
      messageType: WEIBO_MESSAGE_TYPES.CHAT,
      subType: WEIBO_SUB_TYPES.SAFETY_NOTICE,
      mediaType: WEIBO_MEDIA_TYPES.RED_ENVELOPE,
      content: '收到红包消息，请在手机上查看',
      rawJson: {
        type: WEIBO_MESSAGE_TYPES.CHAT,
        sub_type: WEIBO_SUB_TYPES.SAFETY_NOTICE,
        media_type: WEIBO_MEDIA_TYPES.RED_ENVELOPE,
      },
    });
    assert.equal(redEnvelope.category, 'red_envelope');
    assert.equal(redEnvelope.isSystem, false);
  });

  test('does not treat a non-empty template without lifecycle language as system', () => {
    const ordinary: ReturnType<typeof describeWeiboMessage> = describeWeiboMessage({
      messageType: WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE,
      content: '民用流量价格也涨了',
      rawJson: {
        type: WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE,
        template: '民用流量价格也涨了',
        content: '民用流量价格也涨了',
      },
    });
    assert.equal(ordinary.isSystem, false);
    assert.notEqual(ordinary.category, 'system_notice');

    const shareImage: ReturnType<typeof describeWeiboMessage> = describeWeiboMessage({
      messageType: WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE,
      content: '分享图片',
      rawJson: { type: WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE, template: '分享图片', content: '分享图片' },
    });
    assert.equal(shareImage.isSystem, false);
    assert.notEqual(shareImage.category, 'system_notice');
  });

  test('exposes the observed safety subtype as a shared enum', () => {
    assert.equal(WEIBO_SUB_TYPES.SAFETY_NOTICE, 101);
    assert.equal(WEIBO_SUB_TYPES.RECALL_PLACEHOLDER, WEIBO_SUB_TYPES.SAFETY_NOTICE);
    const descriptor: ReturnType<typeof describeWeiboMessage> = describeWeiboMessage({
      messageType: WEIBO_MESSAGE_TYPES.CHAT,
      subType: WEIBO_SUB_TYPES.SAFETY_NOTICE,
      mediaType: WEIBO_MEDIA_TYPES.TEXT,
      content: '涉及资金问题请务必提高警惕，谨防诈骗。查看案例',
      rawJson: {
        type: WEIBO_MESSAGE_TYPES.CHAT,
        sub_type: WEIBO_SUB_TYPES.SAFETY_NOTICE,
        from_uid: '5394206608',
        from_user: { id: '5394206608', screen_name: '粉丝群', profile_url: 'fansgroups' },
        template: '涉及资金问题请务必提高警惕，谨防诈骗。{{cases.DATA}}',
      },
    });
    assert.equal(descriptor.category, 'system_notice');
    assert.equal(descriptor.knownSubType, true);
  });

  test('maps observed media codes to semantic categories', () => {
    assert.equal(describeWeiboMessage({ mediaType: WEIBO_MEDIA_TYPES.IMAGE }).category, 'image');
    assert.equal(describeWeiboMessage({ mediaType: WEIBO_MEDIA_TYPES.VIDEO }).category, 'video');
    assert.equal(
      describeWeiboMessage({ mediaType: WEIBO_MEDIA_TYPES.RED_ENVELOPE }).category,
      'red_envelope',
    );
    assert.equal(
      describeWeiboMessage({ mediaType: WEIBO_MEDIA_TYPES.ANIMATED_EMOJI }).category,
      'animated_emoji',
    );
  });

  test('uses payload shape for media codes added by newer clients', () => {
    const descriptor: ReturnType<typeof describeWeiboMessage> = describeWeiboMessage({
      messageType: WEIBO_MESSAGE_TYPES.CHAT,
      rawJson: { voice: { audio_url: 'https://upload.api.weibo.com/voice.mp3' } },
    });
    assert.equal(descriptor.category, 'audio');
    assert.equal(descriptor.knownMediaType, false);
  });

  test('keeps unknown codes renderable through an explicit fallback', () => {
    const descriptor: ReturnType<typeof describeWeiboMessage> = describeWeiboMessage({
      messageType: 999,
      mediaType: 999,
    });
    assert.equal(descriptor.category, 'unknown');
    assert.equal(descriptor.knownMessageType, false);
    assert.equal(descriptor.knownMediaType, false);
  });

  test('recognizes the legacy text envelope used by older clients', () => {
    const descriptor: ReturnType<typeof describeWeiboMessage> = describeWeiboMessage({
      messageType: WEIBO_MESSAGE_TYPES.LEGACY_CHAT,
      mediaType: WEIBO_MEDIA_TYPES.TEXT,
      content: 'legacy text',
    });
    assert.equal(descriptor.knownMessageType, true);
    assert.equal(descriptor.category, 'text');
  });
});
