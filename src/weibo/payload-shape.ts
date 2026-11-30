import { isRecord } from '../utils/helpers.js';

/** Identity data belongs to the sender/author, never to message attachments. */
export const IDENTITY_FIELDS: Set<string> = new Set(['from_user', 'to_user', 'user', 'author', 'sender']);
export const RED_ENVELOPE_FIELDS = ['red_envelope', 'redpacket', 'red_packet'] as const;
export const RED_ENVELOPE_OBJECT_TYPES = ['red_envelope', 'redpacket', 'red_packet'] as const;

export function payloadCoordinates(
  raw: Record<string, unknown>,
): { latitude: number; longitude: number } | undefined {
  const numeric = (value: unknown): number | undefined => {
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined;
    const parsed: number = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const latitude: number | undefined = numeric(raw.latitude ?? raw.lat);
  const longitude: number | undefined = numeric(raw.longitude ?? raw.lng ?? raw.lon);
  return latitude != null && longitude != null && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
    ? { latitude, longitude }
    : undefined;
}

export function linkedObjects(raw: unknown): Record<string, unknown>[] {
  return isRecord(raw) && Array.isArray(raw.url_objects)
    ? raw.url_objects.filter(
        (item): item is Record<string, unknown> => isRecord(item) && Object.keys(item).length > 0,
      )
    : [];
}

/** media_type=13 is shared by red envelopes and many unrelated linked cards. */
export function hasRedEnvelopePayload(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  if (RED_ENVELOPE_FIELDS.some((key) => isRecord(raw[key]))) return true;
  return linkedObjects(raw).some((item) => {
    let record: Record<string, unknown> = item;
    for (let depth: number = 0; depth <= 3; depth++) {
      if (RED_ENVELOPE_OBJECT_TYPES.some((type) => record.object_type === type)) return true;
      if (!isRecord(record.object)) break;
      record = record.object;
    }
    return false;
  });
}

export function hasLinkedSharePayload(raw: unknown): boolean {
  return linkedObjects(raw).length > 0 && !hasRedEnvelopePayload(raw);
}

/** Identifies old flat assets extracted from a standalone Weibo user record. */
export function isIdentityAsset(row: Record<string, unknown>): boolean {
  if (!['url', 'scheme', 'image', 'location'].includes(String(row.assetType))) return false;
  const raw: unknown = row.rawJson;
  return (
    isRecord(raw) &&
    (raw.id != null || raw.idstr != null) &&
    typeof raw.screen_name === 'string' &&
    raw.mid == null &&
    raw.text == null &&
    raw.object_type == null
  );
}
