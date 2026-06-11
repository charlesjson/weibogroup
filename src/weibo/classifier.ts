export type MessageKind = 'user_message' | 'system_notice';

export interface MessageClassification {
  isSystem: boolean;
  messageKind: MessageKind;
}

export interface ClassifiableMessage {
  senderUid?: unknown;
  senderName?: unknown;
  subType?: unknown;
  content?: unknown;
  rawJson?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeParseObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw);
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

function asString(value: unknown): string {
  return value == null ? '' : String(value);
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function classifyMessage(message: ClassifiableMessage): MessageClassification {
  const raw = asRecord(message.rawJson);
  const fromUser = asRecord(raw?.from_user);
  const senderUid = asString(message.senderUid ?? raw?.from_uid ?? fromUser?.id);
  const senderName = asString(message.senderName ?? fromUser?.screen_name ?? fromUser?.name);
  const subType = asNumber(message.subType ?? raw?.sub_type);
  const content = asString(message.content ?? raw?.content);
  const template = asString(raw?.template);
  const profileUrl = asString(fromUser?.profile_url);

  const isFansGroupNoticeSender = senderUid === '5394206608' || senderName === '粉丝群' || profileUrl === 'fansgroups';
  const isFraudSafetyNotice = subType === 101 || template.length > 0 || content.includes('谨防诈骗');

  if (isFansGroupNoticeSender && isFraudSafetyNotice) {
    return { isSystem: true, messageKind: 'system_notice' };
  }

  return { isSystem: false, messageKind: 'user_message' };
}
