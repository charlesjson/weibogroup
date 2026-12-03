import {
  WEIBO_MEDIA_CATEGORIES,
  WEIBO_MESSAGE_TYPES,
  WEIBO_SUB_TYPES,
  type WeiboMessageCategory,
} from '../types.js';
import { isMessageId } from '../utils/message-id.js';
import { asInt, asStr, isRecord } from '../utils/helpers.js';
import type { WeiboMessage } from './api.js';
import { assetMetadata } from './asset-presentation.js';
import {
  hasLinkedSharePayload,
  IDENTITY_FIELDS,
  linkedObjects,
  payloadCoordinates,
} from './payload-shape.js';

export {
  WEIBO_MEDIA_TYPES,
  WEIBO_MEDIA_CATEGORIES,
  WEIBO_MESSAGE_TYPES,
  WEIBO_SUB_TYPES,
  type WeiboMessageCategory,
} from '../types.js';

export interface WeiboMessageTypeInput {
  messageType?: unknown;
  subType?: unknown;
  mediaType?: unknown;
  content?: unknown;
  rawJson?: unknown;
}

export interface WeiboMessageDescriptor {
  messageType?: number;
  subType?: number;
  mediaType?: number;
  category: WeiboMessageCategory;
  isSystem: boolean;
  knownMessageType: boolean;
  knownSubType: boolean;
  knownMediaType: boolean;
}

function rawRecord(input: WeiboMessageTypeInput): Record<string, unknown> {
  if (isRecord(input.rawJson)) return input.rawJson;
  // `WeiboMessage` itself is also a valid descriptor input. Keeping this
  // fallback makes the helper useful at the ingestion boundary without
  // requiring callers to wrap every raw payload in { rawJson }.
  return isRecord(input) ? input : {};
}

function hasAnyField(value: unknown, keys: readonly string[]): boolean {
  if (!isRecord(value)) return false;
  return keys.some((key) => {
    const candidate: unknown = value[key];
    return candidate != null && candidate !== '';
  });
}

function hasNestedField(value: unknown, keys: readonly string[], depth = 0): boolean {
  if (depth > 4 || value == null) return false;
  if (hasAnyField(value, keys)) return true;
  if (Array.isArray(value)) return value.some((item) => hasNestedField(item, keys, depth + 1));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(
    ([key, item]) => !IDENTITY_FIELDS.has(key) && hasNestedField(item, keys, depth + 1),
  );
}

function hasNestedCoordinates(value: unknown, depth = 0): boolean {
  if (depth > 4 || value == null) return false;
  if (Array.isArray(value)) return value.some((item) => hasNestedCoordinates(item, depth + 1));
  if (!isRecord(value)) return false;
  return (
    Boolean(payloadCoordinates(value)) ||
    Object.entries(value).some(
      ([key, item]) => !IDENTITY_FIELDS.has(key) && hasNestedCoordinates(item, depth + 1),
    )
  );
}

function isFansGroupSender(raw: Record<string, unknown>): boolean {
  const fromUser: Record<string, unknown> | undefined = isRecord(raw.from_user) ? raw.from_user : undefined;
  const senderUid: string | undefined = asStr(raw.from_uid ?? fromUser?.id);
  const senderName: string | undefined = asStr(fromUser?.screen_name ?? fromUser?.name);
  const profileUrl: string | undefined = asStr(fromUser?.profile_url);
  return senderUid === '5394206608' || senderName === '粉丝群' || profileUrl === 'fansgroups';
}

function hasRecallLanguage(value: string): boolean {
  return /撤回[\s\S]{0,20}消息/u.test(value) || /\brecall(?:ed)?\b/iu.test(value);
}

export function isRecallNotice(type: number | undefined, ...parts: string[]): boolean {
  return type === WEIBO_MESSAGE_TYPES.RECALL && parts.some(hasRecallLanguage);
}
export function recallTargetIds(value: unknown): string[] {
  return [...new Set((Array.isArray(value) ? value : [value]).filter(isMessageId).map(String))];
}

function hasLifecycleLanguage(value: string): boolean {
  return /(?:加入|退出|离开|移出|禁言|管理员|群主).*(?:群|成员|消息)/u.test(value);
}

/**
 * Classify a raw web-im message without rejecting unknown numeric codes.
 * Shape-based checks are intentionally after known codes: they let older
 * records with missing/changed media_type values still render audio, cards,
 * locations, and forwards when their payload contains recognizable fields.
 */
export function describeWeiboMessage(input: WeiboMessageTypeInput | WeiboMessage): WeiboMessageDescriptor {
  const raw: Record<string, unknown> = rawRecord(input);
  const messageType: number | undefined = asInt(input.messageType ?? raw.type);
  const subType: number | undefined = asInt(input.subType ?? raw.sub_type);
  const mediaType: number | undefined = asInt(input.mediaType ?? raw.media_type);
  const content: string = asStr(input.content ?? raw.content) ?? '';
  const template: string = asStr(raw.template) ?? '';
  const contentTemplate: string = asStr(raw.content_template) ?? '';
  const knownMessageType: boolean =
    messageType === WEIBO_MESSAGE_TYPES.LEGACY_CHAT ||
    messageType === WEIBO_MESSAGE_TYPES.CHAT ||
    messageType === WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE ||
    messageType === WEIBO_MESSAGE_TYPES.RECALL;
  const knownSubType: boolean = subType === WEIBO_SUB_TYPES.SAFETY_NOTICE;
  const mediaCategory: WeiboMessageCategory | undefined =
    mediaType == null ? undefined : WEIBO_MEDIA_CATEGORIES[mediaType];
  const knownMediaType: boolean = mediaCategory !== undefined;
  const base: {
    messageType: number | undefined;
    subType: number | undefined;
    mediaType: number | undefined;
    knownMessageType: boolean;
    knownSubType: boolean;
    knownMediaType: boolean;
  } = { messageType, subType, mediaType, knownMessageType, knownSubType, knownMediaType };
  const isRecallPlaceholder: boolean = isRecallNotice(messageType, content, template, contentTemplate);
  const isLifecycleNotice: boolean =
    messageType === WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE &&
    (hasLifecycleLanguage(template) ||
      hasLifecycleLanguage(contentTemplate) ||
      hasLifecycleLanguage(content));
  const isFansGroupTemplateNotice: boolean =
    isFansGroupSender(raw) &&
    (Boolean(template.trim()) || Boolean(contentTemplate.trim()) || content.includes('谨防诈骗'));

  if (isRecallPlaceholder || isLifecycleNotice || isFansGroupTemplateNotice) {
    return { ...base, category: 'system_notice', isSystem: true };
  }

  // Linked objects are stronger evidence than the reused red-envelope code,
  // even when upstream omitted the title, cover or a recognized object type.
  if (mediaType === 13 && hasLinkedSharePayload(raw)) {
    const kinds: ('post' | 'profile' | 'red_envelope' | 'card' | 'location' | 'sticker' | undefined)[] =
      linkedObjects(raw).map((item) => assetMetadata('url', item)?.kind);
    const category: 'card' | 'weibo_status' | 'emoticon_card' = kinds.includes('post')
      ? 'weibo_status'
      : kinds.includes('sticker')
        ? 'emoticon_card'
        : 'card';
    return { ...base, category, isSystem: false };
  }

  // Known media codes take precedence over incidental nested fields such as a
  // sender profile's location. Shape-based inference is reserved for unknown
  // media codes and the text envelope carrying a richer payload.
  if (mediaCategory && mediaCategory !== 'text') {
    return { ...base, category: mediaCategory, isSystem: false };
  }

  if (hasNestedField(raw, ['audio_url', 'audioUrl', 'voice_url', 'voiceUrl', 'audio', 'voice'])) {
    return { ...base, category: 'audio', isSystem: false };
  }
  const hasCoordinates: boolean = hasNestedCoordinates(raw);
  const hasLocationEnvelope: boolean = raw.location != null || raw.location_info != null || raw.poi != null;
  if (hasCoordinates || hasLocationEnvelope) {
    return { ...base, category: 'location', isSystem: false };
  }
  if (hasNestedField(raw, ['forward', 'forward_info', 'retweeted_status', 'retweet'])) {
    return { ...base, category: 'forward', isSystem: false };
  }
  if (hasNestedField(raw, ['card_info', 'cardInfo', 'page_info', 'pageInfo', 'template_card'])) {
    return { ...base, category: 'card', isSystem: false };
  }

  if (mediaCategory === 'text') {
    return { ...base, category: mediaCategory, isSystem: false };
  }

  // A plain text body is more useful than an unknown numeric placeholder.
  if (content.trim()) {
    return { ...base, category: 'text', isSystem: false };
  }
  return { ...base, category: 'unknown', isSystem: false };
}

export function describeRawWeiboMessage(raw: WeiboMessage): WeiboMessageDescriptor {
  return describeWeiboMessage(raw);
}
