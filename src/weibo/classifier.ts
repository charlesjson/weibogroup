import { isRecord, asString } from '../utils/helpers.js';
import { WEIBO_MESSAGE_TYPES, WEIBO_SUB_TYPES } from '../types.js';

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
  const profileUrl = asString(fromUser?.profile_url);

  const isFansGroupNoticeSender = senderUid === '5394206608' || senderName === '粉丝群' || profileUrl === 'fansgroups';
  const isFraudSafetyNotice = subType === WEIBO_SUB_TYPES.SAFETY_NOTICE
    || template.length > 0
    || content.includes('谨防诈骗');

  // These message envelopes are lifecycle notices regardless of the sender
  // profile. In particular, type=322 carries join/leave/role-change templates
  // and type=344 is the recall placeholder emitted by the chat API.
  if (messageType === WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE || messageType === WEIBO_MESSAGE_TYPES.RECALL) {
    return { isSystem: true, messageKind: 'system_notice' };
  }

  if (isFansGroupNoticeSender && isFraudSafetyNotice) {
    return { isSystem: true, messageKind: 'system_notice' };
  }

  return { isSystem: false, messageKind: 'user_message' };
}
