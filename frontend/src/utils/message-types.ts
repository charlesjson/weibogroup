import {
  WEIBO_AUDIO_FID_MARKER,
  WEIBO_MEDIA_CATEGORIES,
  type Message,
  type WeiboMessageCategory,
} from '../types';

type MessageCategoryInput = Pick<Message, 'messageType' | 'subType' | 'mediaType' | 'content' | 'isSystem'> &
  Partial<Pick<Message, 'assets'>>;

/**
 * UI-side counterpart of the backend descriptor. The API intentionally keeps
 * numeric codes for compatibility, so this helper is tolerant of null and
 * newly introduced values and always returns a stable semantic category.
 */
export function messageCategory(message: MessageCategoryInput): WeiboMessageCategory {
  if (message.isSystem) {
    return 'system_notice';
  }

  const assetTypes: Set<string> = new Set((message.assets ?? []).map((asset) => asset.assetType));
  if (
    assetTypes.has('audio') ||
    (message.assets ?? []).some(
      (asset) => asset.assetType === 'fid' && asset.title === WEIBO_AUDIO_FID_MARKER,
    )
  )
    return 'audio';
  if (assetTypes.has('video')) return 'video';
  if (assetTypes.has('file')) return 'file';
  const kinds: Set<'location' | 'post' | 'card' | 'profile' | 'sticker' | 'red_envelope' | undefined> =
    new Set((message.assets ?? []).map((asset) => asset.metadata?.kind));
  if (kinds.has('sticker')) return 'emoticon_card';
  if (kinds.has('card') || kinds.has('profile')) return 'card';
  if (kinds.has('post')) return 'weibo_status';
  if (assetTypes.has('location')) return 'location';
  if (assetTypes.has('card')) return 'card';
  if (assetTypes.has('forward')) return 'forward';
  if (assetTypes.has('red_envelope')) return 'red_envelope';

  const mediaCategory: WeiboMessageCategory | undefined =
    message.mediaType == null ? undefined : WEIBO_MEDIA_CATEGORIES[message.mediaType];
  return mediaCategory ?? (message.content?.trim() ? 'text' : 'unknown');
}

/** Translation key used when a message has no textual content to display. */
export function messageCategoryLabelKey(message: MessageCategoryInput): string {
  switch (messageCategory(message)) {
    case 'system_notice':
      return 'viewer.messageTypeSystem';
    case 'image':
      return 'viewer.messageTypeImage';
    case 'file':
      return 'viewer.messageTypeFile';
    case 'emoticon_card':
      return 'viewer.messageTypeEmoticon';
    case 'video':
      return 'viewer.messageTypeVideo';
    case 'link':
      return 'viewer.messageTypeLink';
    case 'red_envelope':
      return 'viewer.messageTypeRedEnvelope';
    case 'weibo_status':
      return 'viewer.messageTypeWeiboStatus';
    case 'animated_emoji':
      return 'viewer.messageTypeAnimatedEmoji';
    case 'audio':
      return 'viewer.messageTypeAudio';
    case 'location':
      return 'viewer.messageTypeLocation';
    case 'card':
      return 'viewer.messageTypeCard';
    case 'forward':
      return 'viewer.messageTypeForward';
    case 'text':
      return 'viewer.messageTypeText';
    default:
      return 'viewer.messageTypeUnknown';
  }
}
