import { isRecord, asString } from '../utils/helpers.js';
import { WEIBO_SUB_TYPES } from '../types.js';
import { describeWeiboMessage } from './message-types.js';

export type MessageKind = 'user_message' | 'system_notice';

export interface MessageClassification {
  isSystem: boolean;
  messageKind: MessageKind;
}

export interface ClassifiableMessage {
  senderUid?: unknown;
  senderName?: unknown;
  messageType?: unknown;
  subType?: unknown;
  content?: unknown;
  rawJson?: unknown;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function safeParseObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value)) return value;
  if (typeof value === 'string') return safeParseObject(value);
  return undefined;
}

export function classifyMessage(message: ClassifiableMessage): MessageClassification {
  const raw = asRecord(message.rawJson);
  const fromUser = asRecord(raw?.from_user);
  const senderUid = asString(message.senderUid ?? raw?.from_uid ?? fromUser?.id);
  const senderName = asString(message.senderName ?? fromUser?.screen_name ?? fromUser?.name);
  const subType = asNumber(message.subType ?? raw?.sub_type);
  const content = asString(message.content ?? raw?.content);
  const messageType = asNumber(message.messageType ?? raw?.type);
  const template = asString(raw?.template);
  const contentTemplate = asString(raw?.content_template);
  const profileUrl = asString(fromUser?.profile_url);

  const isFansGroupNoticeSender = senderUid === '5394206608' || senderName === '粉丝群' || profileUrl === 'fansgroups';
  const descriptor = describeWeiboMessage({ messageType, subType, content, rawJson: raw });

  // Lifecycle envelopes are notices only when their payload carries the
  // corresponding template/content shape. Numeric codes are hints: an
  // ordinary message with a client-specific 322/344 code must remain a user
  // message instead of being rendered as a system bubble.
  if (descriptor.isSystem) {
    return { isSystem: true, messageKind: 'system_notice' };
  }

  // Keep the sender-based fallback for callers that provide flattened fields
  // without a from_user object in rawJson (e.g. repository repairs).
  const isFraudSafetyNotice = (template.includes('谨防诈骗') || contentTemplate.includes('谨防诈骗') || content.includes('谨防诈骗'))
    || (subType === WEIBO_SUB_TYPES.SAFETY_NOTICE && template.length > 0);
  if (isFansGroupNoticeSender && isFraudSafetyNotice) {
    return { isSystem: true, messageKind: 'system_notice' };
  }

  return { isSystem: false, messageKind: 'user_message' };
}
