import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { WeiboMessage } from './api.js';
import { normalizeMessage } from './normalizer.js';
import { WEIBO_MEDIA_TYPES, WEIBO_MESSAGE_TYPES, WEIBO_SUB_TYPES } from './message-types.js';
import { WEIBO_AUDIO_FID_MARKER } from '../types.js';

describe('normalizeMessage asset extraction', () => {
  test('does not extract sender/author homepages, voice intros or coordinates as message attachments', () => {
    const user: {
      idstr: string;
      screen_name: string;
      url: string;
      latitude: number;
      longitude: number;
      voice: { audio_url: string };
    } = {
      idstr: '123',
      screen_name: '作者',
      url: 'https://example.com/personal',
      latitude: 23,
      longitude: 113,
      voice: { audio_url: 'https://example.com/intro.mp3' },
    };
    const text: ReturnType<typeof normalizeMessage> = normalizeMessage('a', 'g', {
      id: 'text',
      media_type: 0,
      content: '普通文字',
      from_user: user,
    });
    assert.deepEqual(text.assets, []);
    const post: ReturnType<typeof normalizeMessage> = normalizeMessage('a', 'g', {
      id: 'post',
      media_type: 14,
      url_objects: [{ status: { mid: '123', text: '微博正文', user } }],
    });
    assert.deepEqual(
      post.assets.map((asset) => asset.assetType),
      ['weibo_status'],
    );
  });

  test('extracts sparse code-13 cards and posts without false red placeholders', () => {
    const card: ReturnType<typeof normalizeMessage> = normalizeMessage('a', 'g', {
      id: 'card',
      media_type: 13,
      url_objects: [{ info: { url_long: 'https://example.com/share' } }],
    });
    assert.equal(
      card.assets.some((asset) => asset.assetType === 'red_envelope'),
      false,
    );
    assert.equal(
      card.assets.some((asset) => asset.assetType === 'card'),
      true,
    );
    const wrapped: ReturnType<typeof normalizeMessage> = normalizeMessage('a', 'g', {
      id: 'wrapped',
      media_type: 13,
      url_objects: [
        { info: { url_long: 'https://example.com/share' }, object: { object: { object_type: 'webpage' } } },
      ],
    });
    assert.equal(wrapped.assets.filter((asset) => asset.assetType === 'card').length, 1);
    const post: ReturnType<typeof normalizeMessage> = normalizeMessage('a', 'g', {
      id: 'post',
      media_type: 13,
      url_objects: [{ status: { mid: '123', text: '微博正文' } }],
    });
    assert.equal(
      post.assets.some((asset) => asset.assetType === 'red_envelope'),
      false,
    );
    assert.equal(
      post.assets.some((asset) => asset.assetType === 'weibo_status'),
      true,
    );
  });

  test('recognizes music play URLs and does not invent audio for untyped play URLs', () => {
    const music: ReturnType<typeof normalizeMessage> = normalizeMessage('a', 'g', {
      id: 'music',
      page_info: { object_type: 'audio', media_info: { play_url: 'https://example.com/stream' } },
    });
    assert.equal(
      music.assets.some((asset) => asset.assetType === 'audio'),
      true,
    );
    assert.equal(
      music.assets.some((asset) => asset.assetType === 'video'),
      false,
    );
    const unknown: ReturnType<typeof normalizeMessage> = normalizeMessage('a', 'g', {
      id: 'unknown',
      card_info: { play_url: 'https://example.com/unknown' },
    });
    assert.equal(
      unknown.assets.some((asset) => asset.assetType === 'audio'),
      false,
    );
  });
  test('extracts profile shares without generating a false red-envelope placeholder', () => {
    const source = 'http://weibo.com/u/5464236560' satisfies string;
    const normalized: ReturnType<typeof normalizeMessage> = normalizeMessage('a', 'g', {
      id: 'profile',
      type: 321,
      media_type: 13,
      content: source,
      url_objects: [
        {
          info: { url_long: source },
          url_ori: source,
          user: { idstr: '5464236560', screen_name: '分享的用户' },
        },
      ],
    });
    assert.equal(
      normalized.assets.some((asset) => asset.assetType === 'red_envelope'),
      false,
    );
    assert.equal(normalized.assets.filter((asset) => asset.assetType === 'card').length, 1);
  });
  test('recognizes mobile voice fids, collection stickers and video play_url', () => {
    const voice: ReturnType<typeof normalizeMessage> = normalizeMessage('a', 'g', {
      id: 'voice',
      media_type: 4,
      content: '分享语音',
      fids: ['voice-fid'],
    });
    assert.equal(voice.assets.find((asset) => asset.assetType === 'fid')?.title, WEIBO_AUDIO_FID_MARKER);
    const sticker: ReturnType<typeof normalizeMessage> = normalizeMessage('a', 'g', {
      id: 'sticker',
      media_type: 9,
      url_objects: [
        {
          object: {
            object: {
              id: 's1',
              object_type: 'collection',
              gif_name: '早',
              emoticon_type: '1',
              pic_ids: ['005EGbicly1ftcu7pz9qlg3074074ab0'],
              target_url: 'https://photo.weibo.com/sticker',
            },
          },
        },
      ],
    });
    assert.equal(
      sticker.assets.some((asset) => asset.assetType === 'sticker'),
      true,
    );
    const video: ReturnType<typeof normalizeMessage> = normalizeMessage('a', 'g', {
      id: 'video',
      media_type: 10,
      video: { play_url: 'https://example.com/movie.mp4' },
    });
    assert.equal(
      video.assets.some((asset) => asset.assetType === 'video'),
      true,
    );
    assert.equal(
      video.assets.some((asset) => asset.assetType === 'audio'),
      false,
    );
  });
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
            pid: 5350791084510939,
            text: 'linked status',
          },
        },
      ],
    };

    const normalized: ReturnType<typeof normalizeMessage> = normalizeMessage('account-1', 'group-1', raw);
    assert.equal(
      normalized.assets.some((asset) => asset.assetType === 'image'),
      false,
    );
    assert.deepEqual(
      normalized.assets.filter((asset) => asset.assetType === 'fid').map((asset) => asset.assetKey),
      ['top-level-upload-fid'],
    );
    assert.equal(
      normalized.assets.some(
        (asset) => asset.assetType === 'weibo_status' && asset.assetKey === 'linked-status-mid',
      ),
      true,
    );
  });

  test('extracts typed attachments and system lifecycle messages', () => {
    const normalized: ReturnType<typeof normalizeMessage> = normalizeMessage('account-1', 'group-1', {
      id: 'message-typed',
      type: WEIBO_MESSAGE_TYPES.CHAT,
      media_type: WEIBO_MEDIA_TYPES.RED_ENVELOPE,
      content: '收到红包消息，请在手机上查看',
      from_uid: 'sender-1',
    });
    assert.equal(normalized.message.isSystem, false);
    assert.equal(
      normalized.assets.some((asset) => asset.assetType === 'red_envelope'),
      true,
    );

    const system: ReturnType<typeof normalizeMessage> = normalizeMessage('account-1', 'group-1', {
      id: 'message-system',
      type: WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE,
      sub_type: WEIBO_SUB_TYPES.SAFETY_NOTICE,
      content: '某人加入了群',
      from_uid: 'sender-1',
    });
    assert.equal(system.message.isSystem, true);
    assert.equal(system.message.messageKind, 'system_notice');
  });

  test('extracts audio, location, card, and forward payloads without dropping raw data', () => {
    const normalized: ReturnType<typeof normalizeMessage> = normalizeMessage('account-1', 'group-1', {
      id: 'message-rich',
      type: WEIBO_MESSAGE_TYPES.CHAT,
      content: '',
      voice: { audio_url: 'https://upload.api.weibo.com/voice.mp3' },
      location: { latitude: '1.2', longitude: '3.4', name: 'A place' },
      card_info: { id: 'card-1', title: 'A card', url: 'https://weibo.com/card/1' },
      forward: { mid: 'forward-1', text: 'forwarded text' },
    } as WeiboMessage);
    const types: string[] = normalized.assets.map((asset) => asset.assetType);
    assert.equal(types.includes('audio'), true);
    assert.equal(types.includes('location'), true);
    assert.equal(types.includes('card'), true);
    assert.equal(types.includes('forward'), true);
    assert.equal(
      normalized.assets.some((asset) => asset.assetType === 'weibo_status' && asset.assetKey === 'card-1'),
      false,
    );
    assert.equal(normalized.message.rawJson && typeof normalized.message.rawJson === 'object', true);
  });

  test('handles compact top-level media fields and status ids', () => {
    const normalized: ReturnType<typeof normalizeMessage> = normalizeMessage('account-1', 'group-1', {
      id: 'message-compact',
      type: WEIBO_MESSAGE_TYPES.CHAT,
      media_type: WEIBO_MEDIA_TYPES.VIDEO,
      content: '',
      video_url: 'https://upload.api.weibo.com/video.mp4',
      status: { id: 'status-id-only', text: 'quoted status' },
    } as WeiboMessage);
    assert.equal(
      normalized.assets.some((asset) => asset.assetType === 'video'),
      true,
    );
    assert.equal(
      normalized.assets.some(
        (asset) => asset.assetType === 'weibo_status' && asset.assetKey === 'status-id-only',
      ),
      true,
    );

    const audio: ReturnType<typeof normalizeMessage> = normalizeMessage('account-1', 'group-1', {
      id: 'message-audio-fid',
      type: WEIBO_MESSAGE_TYPES.CHAT,
      content: '语音消息',
      voice: { fid: 'voice-fid' },
      fids: ['voice-fid'],
    } as WeiboMessage);
    assert.equal(
      audio.assets.some(
        (asset) =>
          asset.assetType === 'fid' &&
          asset.assetKey === 'voice-fid' &&
          asset.title === WEIBO_AUDIO_FID_MARKER,
      ),
      true,
    );

    const nestedAudio: ReturnType<typeof normalizeMessage> = normalizeMessage('account-1', 'group-1', {
      id: 'message-nested-audio',
      type: WEIBO_MESSAGE_TYPES.CHAT,
      content: '语音消息',
      voice: { fid: 'nested-voice-fid' },
    } as WeiboMessage);
    assert.equal(
      nestedAudio.assets.some((asset) => asset.assetType === 'fid' && asset.assetKey === 'nested-voice-fid'),
      true,
    );
    assert.deepEqual(nestedAudio.fids, ['nested-voice-fid']);
  });
});
