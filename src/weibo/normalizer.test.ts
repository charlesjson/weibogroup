import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { WeiboMessage } from './api.js';
import { normalizeMessage } from './normalizer.js';
import { WEIBO_MEDIA_TYPES, WEIBO_MESSAGE_TYPES, WEIBO_SUB_TYPES } from './message-types.js';
import { WEIBO_AUDIO_FID_MARKER } from '../types.js';

describe('normalizeMessage asset extraction', () => {
  test('recognizes mobile voice fids, collection stickers and video play_url', () => {
    const voice = normalizeMessage('a', 'g', { id: 'voice', media_type: 4, content: '分享语音', fids: ['voice-fid'] });
    assert.equal(voice.assets.find(asset => asset.assetType === 'fid')?.title, WEIBO_AUDIO_FID_MARKER);
    const sticker = normalizeMessage('a', 'g', { id: 'sticker', media_type: 9, url_objects: [{ object: { object: { id: 's1', object_type: 'collection', gif_name: '早', emoticon_type: '1', pic_ids: ['005EGbicly1ftcu7pz9qlg3074074ab0'], target_url: 'https://photo.weibo.com/sticker' } } }] });
    assert.equal(sticker.assets.some(asset => asset.assetType === 'sticker'), true);
    const video = normalizeMessage('a', 'g', { id: 'video', media_type: 10, video: { play_url: 'https://example.com/movie.mp4' } });
    assert.equal(video.assets.some(asset => asset.assetType === 'video'), true);
    assert.equal(video.assets.some(asset => asset.assetType === 'audio'), false);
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

    const normalized = normalizeMessage('account-1', 'group-1', raw);
    assert.equal(normalized.assets.some(asset => asset.assetType === 'image'), false);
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

  test('extracts typed attachments and system lifecycle messages', () => {
    const normalized = normalizeMessage('account-1', 'group-1', {
      id: 'message-typed',
      type: WEIBO_MESSAGE_TYPES.CHAT,
      media_type: WEIBO_MEDIA_TYPES.RED_ENVELOPE,
      content: '收到红包消息，请在手机上查看',
      from_uid: 'sender-1',
    });
    assert.equal(normalized.message.isSystem, false);
    assert.equal(normalized.assets.some((asset) => asset.assetType === 'red_envelope'), true);

    const system = normalizeMessage('account-1', 'group-1', {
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
    const normalized = normalizeMessage('account-1', 'group-1', {
      id: 'message-rich',
      type: WEIBO_MESSAGE_TYPES.CHAT,
      content: '',
      voice: { audio_url: 'https://upload.api.weibo.com/voice.mp3' },
      location: { latitude: '1.2', longitude: '3.4', name: 'A place' },
      card_info: { id: 'card-1', title: 'A card', url: 'https://weibo.com/card/1' },
      forward: { mid: 'forward-1', text: 'forwarded text' },
    } as WeiboMessage);
    const types = normalized.assets.map((asset) => asset.assetType);
    assert.equal(types.includes('audio'), true);
    assert.equal(types.includes('location'), true);
    assert.equal(types.includes('card'), true);
    assert.equal(types.includes('forward'), true);
    assert.equal(normalized.assets.some((asset) => asset.assetType === 'weibo_status' && asset.assetKey === 'card-1'), false);
    assert.equal(normalized.message.rawJson && typeof normalized.message.rawJson === 'object', true);
  });

  test('handles compact top-level media fields and status ids', () => {
    const normalized = normalizeMessage('account-1', 'group-1', {
      id: 'message-compact',
      type: WEIBO_MESSAGE_TYPES.CHAT,
      media_type: WEIBO_MEDIA_TYPES.VIDEO,
      content: '',
      video_url: 'https://upload.api.weibo.com/video.mp4',
      status: { id: 'status-id-only', text: 'quoted status' },
    } as WeiboMessage);
    assert.equal(normalized.assets.some((asset) => asset.assetType === 'video'), true);
    assert.equal(normalized.assets.some((asset) => asset.assetType === 'weibo_status' && asset.assetKey === 'status-id-only'), true);

    const audio = normalizeMessage('account-1', 'group-1', {
      id: 'message-audio-fid',
      type: WEIBO_MESSAGE_TYPES.CHAT,
      content: '语音消息',
      voice: { fid: 'voice-fid' },
      fids: ['voice-fid'],
    } as WeiboMessage);
    assert.equal(audio.assets.some((asset) => asset.assetType === 'fid' && asset.assetKey === 'voice-fid' && asset.title === WEIBO_AUDIO_FID_MARKER), true);

    const nestedAudio = normalizeMessage('account-1', 'group-1', {
      id: 'message-nested-audio',
      type: WEIBO_MESSAGE_TYPES.CHAT,
      content: '语音消息',
      voice: { fid: 'nested-voice-fid' },
    } as WeiboMessage);
    assert.equal(nestedAudio.assets.some((asset) => asset.assetType === 'fid' && asset.assetKey === 'nested-voice-fid'), true);
    assert.deepEqual(nestedAudio.fids, ['nested-voice-fid']);
  });
});
