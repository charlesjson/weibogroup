/**
 * The `alert_events.payload_json` shape — the contract between the collector
 * (producer), the matcher (consumer), and the crash-recovery backfill.
 *
 * Build and parse live here and only here on the TS side. The one other
 * producer is SQL: `AlertRepo.backfillAlertEventsFromMessages` mirrors this
 * build with `json_build_object` — keep the two in sync;
 * `alert-payload.test.ts` asserts the shapes stay identical.
 */
export interface AlertEventPayload {
  content: string;
  senderUid: string;
  senderName: string;
  messageTime?: number;
  groupName: string;
}

export function buildAlertEventPayload(input: {
  content: string;
  senderUid: string;
  senderName: string;
  messageTime?: number;
  groupName: string;
}): string {
  return JSON.stringify({
    content: input.content,
    senderUid: input.senderUid,
    senderName: input.senderName,
    messageTime: input.messageTime,
    groupName: input.groupName,
  });
}

/**
 * Parse with per-field defaults; returns undefined for malformed JSON or
 * non-object payloads. Callers decide what an empty `content` means (the
 * matcher dead-letters those events).
 */
export function parseAlertEventPayload(json: string): AlertEventPayload | undefined {
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== 'object') return undefined;
    raw = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  return {
    content: typeof raw.content === 'string' ? raw.content : '',
    senderUid: typeof raw.senderUid === 'string' ? raw.senderUid : String(raw.senderUid ?? ''),
    senderName: typeof raw.senderName === 'string' ? raw.senderName : '',
    messageTime: typeof raw.messageTime === 'number' ? raw.messageTime : undefined,
    groupName: typeof raw.groupName === 'string' ? raw.groupName : '',
  };
}
