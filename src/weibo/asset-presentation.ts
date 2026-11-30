import type { ApiAssetMetadata, ApiWeiboAuthor, ApiWeiboPost } from '../types.js';
import { isRecord } from '../utils/helpers.js';
import { isWeiboShortLink, weiboVideoId } from './media-url.js';
import {
  hasLinkedSharePayload,
  linkedObjects,
  payloadCoordinates,
  RED_ENVELOPE_OBJECT_TYPES,
} from './payload-shape.js';

const MAX_TEXT = 20_000 satisfies number;
const MAX_IMAGES = 18 satisfies number;

function string(value: unknown, limit = MAX_TEXT): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : undefined;
}

function identifier(value: unknown): string | undefined {
  const result: string | undefined =
    typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : string(value, 80);
  return result && /^[\da-z]+$/iu.test(result) ? result : undefined;
}

/** Only navigable web URLs and Weibo's native scheme may reach presentation. */
export function weiboAssetUrl(value: unknown, native = false): string | undefined {
  const input: string | undefined = string(value, 4096);
  if (!input) return undefined;
  try {
    const url: URL = new URL(input.startsWith('//') ? `https:${input}` : input);
    if (url.username || url.password) return undefined;
    if (['http:', 'https:'].includes(url.protocol)) return url.href;
    if (native && url.protocol === 'sinaweibo:') return url.href;
  } catch {
    /* malformed upstream link */
  }
  return undefined;
}

function firstUrl(record: Record<string, unknown>, keys: string[], native = false): string | undefined {
  for (const key of keys) {
    const value: unknown = record[key];
    const result: string | undefined = weiboAssetUrl(isRecord(value) ? value.url : value, native);
    if (result) return result;
  }
  return undefined;
}

function linkedUrlAliases(
  linked: Record<string, unknown>,
  targetUrl?: string,
): Pick<ApiAssetMetadata, 'urlAliases'> {
  const aliases = new Set<string>();
  for (const record of [linked, ...(isRecord(linked.info) ? [linked.info] : [])]) {
    for (const key of ['url_short', 'url_long', 'url_ori', 'target_url', 'url', 'page_url']) {
      const url: string | undefined = weiboAssetUrl(record[key]);
      if (url && url !== targetUrl) aliases.add(url);
    }
  }
  return aliases.size ? { urlAliases: [...aliases].slice(0, 8) } : {};
}

function decode(value: string): string {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/giu, (match, key: string) => {
    if (!key.startsWith('#')) return entities[key.toLowerCase()] ?? match;
    const code: number =
      key[1]?.toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
      ? String.fromCodePoint(code)
      : match;
  });
}

/** Upstream HTML becomes plain text, with usable links and emoji alt text. */
export function weiboPlainText(value: unknown, limit = MAX_TEXT): string | undefined {
  const text: string | undefined = string(value, limit);
  if (!text) return undefined;
  return (
    decode(
      text
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/giu, '')
        .replace(
          /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu,
          (_match, href: string, label: string) => {
            const plainLabel: string = label.replace(/<[^>]*>/gu, '');
            const url: string | undefined = weiboAssetUrl(decode(href));
            return url ? `${plainLabel} ${url}` : plainLabel;
          },
        )
        .replace(/<img\b[^>]*alt=["']([^"']*)["'][^>]*>/giu, '$1')
        .replace(/<br\s*\/?\s*>|<\/p\s*>/giu, '\n')
        .replace(/<[^>]*>/gu, ''),
    ).trim() || undefined
  );
}

function author(value: unknown): ApiWeiboAuthor | undefined {
  if (!isRecord(value)) return undefined;
  const name: string | undefined = string(value.screen_name ?? value.name, 160);
  if (!name) return undefined;
  const id: string | undefined =
    string(value.idstr) ??
    (typeof value.id === 'number' || typeof value.id === 'string' ? String(value.id) : undefined);
  const url: string | undefined =
    id && /^\d+$/u.test(id) ? `https://weibo.com/u/${id}` : weiboAssetUrl(value.profile_url);
  const avatarUrl: string | undefined = firstUrl(value, ['avatar_large', 'profile_image_url', 'avatar_hd']);
  return { name, ...(url ? { url } : {}), ...(avatarUrl ? { avatarUrl } : {}) };
}

function pictures(record: Record<string, unknown>, sticker = false): string[] {
  const result = new Set<string>();
  const add = (value: unknown): void => {
    const url: string | undefined = weiboAssetUrl(value);
    if (url && result.size < MAX_IMAGES) result.add(url);
  };
  const info: unknown = record.pic_infos ?? record.pics ?? record.images;
  const entries: unknown[] = Array.isArray(info) ? info : isRecord(info) ? Object.values(info) : [];
  for (const value of entries.slice(0, MAX_IMAGES)) {
    if (isRecord(value))
      add(firstUrl(value, ['original_pic', 'original', 'large', 'bmiddle_pic', 'url', 'thumbnail_pic']));
    else add(value);
  }
  add(firstUrl(record, ['original_pic', 'bmiddle_pic', 'thumbnail_pic']));
  if (Array.isArray(record.pic_ids)) {
    const existing: string[] = [...result];
    for (const pid of record.pic_ids.slice(0, MAX_IMAGES)) {
      if (
        typeof pid !== 'string' ||
        !/^[\da-z]{16,80}$/iu.test(pid) ||
        existing.some((url) => url.includes(pid))
      )
        continue;
      add(`https://wx1.sinaimg.cn/large/${pid}.${sticker ? 'gif' : 'jpg'}`);
    }
  }
  return [...result];
}

function post(record: Record<string, unknown>, depth = 0, seen = new Set<object>()): ApiWeiboPost {
  seen.add(record);
  const long: unknown = isRecord(record.longText)
    ? record.longText.longTextContent
    : (record.long_text ?? record.long_text_content);
  const full: string | undefined = weiboPlainText(long);
  const rawText: unknown = full ? long : (record.text_raw ?? record.text ?? record.content);
  const text: string = full ?? weiboPlainText(rawText) ?? '';
  const truncated: boolean =
    ((record.truncated === true || record.isLongText === true) && !full) ||
    (typeof rawText === 'string' && rawText.length > MAX_TEXT);
  const mid: string | undefined = identifier(record.mid ?? record.idstr ?? record.id);
  const url: string | undefined =
    firstUrl(record, ['url', 'page_url']) ?? (mid ? `https://weibo.com/detail/${mid}` : undefined);
  const by: ApiWeiboAuthor | undefined = author(record.user);
  const images: string[] = pictures(record);
  const page: Record<string, unknown> = isRecord(record.page_info) ? record.page_info : {};
  const media: Record<string, unknown> = isRecord(page.media_info)
    ? page.media_info
    : isRecord(record.media_info)
      ? record.media_info
      : record;
  const videoUrl: string | undefined = firstUrl(media, [
    'stream_url_hd',
    'stream_url',
    'mp4_720p_mp4',
    'mp4_hd_url',
    'mp4_sd_url',
    'video_url',
  ]);
  const explicitVideoPage: string | undefined = firstUrl(page, ['page_url', 'url']);
  const textLinks: [] | RegExpMatchArray = text.match(/https?:\/\/[^\s<>"'\u200b]+/gu) ?? [];
  const hasVideo: boolean =
    page.object_type === 'video' ||
    (Array.isArray(record.biz_ids) && record.biz_ids.some((id) => String(id) === '230444'));
  const videoPageUrl: string | undefined =
    explicitVideoPage && weiboVideoId(explicitVideoPage)
      ? explicitVideoPage
      : textLinks.find((link) => weiboVideoId(link) || (hasVideo && isWeiboShortLink(link)));
  const thumbnailUrl: string | undefined = firstUrl(page, ['page_pic', 'cover_url', 'pic_url']);
  const nested: unknown = record.retweeted_status ?? record.retweet ?? record.forward ?? record.forward_info;
  const quotedPost: ApiWeiboPost | undefined =
    depth < 3 && isRecord(nested) && !seen.has(nested) ? post(nested, depth + 1, seen) : undefined;
  return {
    text,
    ...(url ? { url } : {}),
    ...(by ? { author: by } : {}),
    ...(images.length ? { images } : {}),
    ...(videoUrl ? { videoUrl } : {}),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(videoPageUrl ? { videoPageUrl } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(quotedPost ? { quotedPost } : {}),
  };
}

function number(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (value === '' || (typeof value === 'string' && !value.trim())) return undefined;
  const result: number = Number(value);
  return Number.isFinite(result) ? result : undefined;
}

export function unwrapAsset(raw: Record<string, unknown>, type: string): Record<string, unknown> {
  const keys: string[] =
    type === 'location'
      ? ['location', 'location_info', 'poi']
      : type === 'card'
        ? ['card_info', 'cardInfo', 'page_info', 'pageInfo', 'template_card']
        : type === 'forward'
          ? ['forward', 'forward_info', 'retweeted_status', 'retweet']
          : type === 'red_envelope'
            ? ['red_envelope', 'redpacket', 'red_packet']
            : [];
  for (const key of keys) if (isRecord(raw[key])) return raw[key];
  let record: Record<string, unknown> = raw;
  if (['red_envelope', 'card'].includes(type) && hasLinkedSharePayload(raw)) record = linkedObjects(raw)[0];
  if (['url', 'red_envelope', 'card'].includes(type) && isRecord(record.status)) record = record.status;
  for (let i: number = 0; i < 3 && isRecord(record.object); i++) record = record.object;
  return record;
}

function rawAssetMetadata(assetType: string, raw: unknown): ApiAssetMetadata | undefined {
  if (!isRecord(raw)) return undefined;
  const record: Record<string, unknown> = unwrapAsset(raw, assetType);
  const linked: Record<string, unknown> =
    ['red_envelope', 'card'].includes(assetType) && hasLinkedSharePayload(raw) ? linkedObjects(raw)[0] : raw;
  const linkedTarget: string | undefined =
    firstUrl(linked, ['url_ori', 'url_long', 'target_url', 'url', 'page_url']) ??
    (isRecord(linked.info) ? firstUrl(linked.info, ['url_long', 'url']) : undefined);
  const linkedUser: ApiWeiboAuthor | undefined = author(record.user);
  const profileTarget: string | undefined =
    firstUrl(record, ['url_ori', 'url_long', 'target_url', 'url', 'page_url']) ??
    (isRecord(record.info) ? firstUrl(record.info, ['url_long', 'url']) : undefined) ??
    linkedTarget;
  // A linked user object whose target is that user's profile is stronger
  // evidence than the reused media_type=13 hint. A status author is not a card.
  if (linkedUser?.url && profileTarget && !record.mid && !record.text && !record.status) {
    const target: URL = new URL(profileTarget);
    const userUrl: URL = new URL(linkedUser.url);
    if (
      target.hostname.replace(/^www\./u, '') === 'weibo.com' &&
      target.pathname.replace(/\/$/u, '') === userUrl.pathname.replace(/\/$/u, '')
    ) {
      const description: string | undefined = isRecord(record.user)
        ? weiboPlainText(record.user.description)
        : undefined;
      return {
        kind: 'profile',
        title: linkedUser.name,
        targetUrl: linkedUser.url,
        ...linkedUrlAliases(linked, linkedUser.url),
        author: linkedUser,
        ...(linkedUser.avatarUrl ? { thumbnailUrl: linkedUser.avatarUrl } : {}),
        ...(description ? { description } : {}),
      };
    }
  }
  const isLinkedStatus: boolean = isRecord(linked.status) || record.object_type === 'status';
  if (
    (['weibo_status', 'forward'].includes(assetType) || isLinkedStatus) &&
    (record.mid != null || record.idstr != null || record.user != null)
  ) {
    const { url, ...value }: ApiWeiboPost = post(record);
    return { kind: 'post', ...value, ...(url ? { targetUrl: url } : {}), ...linkedUrlAliases(linked, url) };
  }
  const sticker: boolean = record.emoticon_type != null || record.gif_name != null;
  const title: string | undefined = weiboPlainText(
    record.title ?? record.title_main ?? record.display_name ?? record.gif_name,
  );
  const images: string[] = pictures(record, sticker);
  const text: string | undefined = weiboPlainText(
    record.text_raw ?? record.text ?? record.content ?? record.gif_name,
  );
  const description: string | undefined = weiboPlainText(
    record.description ?? record.desc ?? record.summary ?? record.address ?? record.location_address,
  );
  const targetUrl: string | undefined =
    firstUrl(record, ['target_url', 'page_url', 'url_long', 'url_ori', 'url', 'scheme'], true) ??
    linkedTarget ??
    (assetType === 'red_envelope' ? weiboAssetUrl(record.content) : undefined);
  const thumbnailUrl: string | undefined = firstUrl(record, [
    'page_pic',
    'cover_url',
    'coverUrl',
    'pic_url',
    'image_url',
    'imageUrl',
    'image',
    'content_image',
    'thumbnail_pic',
  ]);
  const videoPageUrl: string | undefined =
    targetUrl && (weiboVideoId(targetUrl) || (record.object_type === 'video' && isWeiboShortLink(targetUrl)))
      ? targetUrl
      : undefined;
  const semantic: boolean = !['fid', 'image', 'image_pid', 'audio', 'video', 'file'].includes(assetType);
  const coordinates: { latitude: number; longitude: number } | undefined = semantic
    ? payloadCoordinates(record)
    : undefined;
  const location: { address?: string | undefined; latitude: number; longitude: number } | undefined =
    coordinates ? { ...coordinates, ...(description ? { address: description } : {}) } : undefined;
  const durationSeconds: number | undefined = number(
    record.duration ?? record.audio_duration ?? record.video_duration,
  );
  const sizeBytes: number | undefined = number(record.size ?? record.file_size ?? record.filesize);
  const explicitRed: boolean = RED_ENVELOPE_OBJECT_TYPES.some((type) => record.object_type === type);
  const isCard: boolean =
    (typeof record.object_type === 'string' && record.object_type !== 'status') ||
    (isRecord(linked.info) && Boolean(linkedTarget)) ||
    hasLinkedSharePayload(raw);
  const kind: 'card' | 'red_envelope' | 'location' | 'sticker' | undefined = !semantic
    ? undefined
    : explicitRed
      ? 'red_envelope'
      : sticker
        ? 'sticker'
        : location
          ? 'location'
          : isCard || assetType === 'card'
            ? 'card'
            : assetType === 'red_envelope'
              ? 'red_envelope'
              : undefined;
  const metadata: ApiAssetMetadata = {
    ...(kind ? { kind } : {}),
    ...(title ? { title } : {}),
    ...(text ? { text } : {}),
    ...(description ? { description } : {}),
    ...(targetUrl ? { targetUrl } : {}),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(images.length ? { images } : {}),
    ...(kind ? linkedUrlAliases(linked, targetUrl) : {}),
    ...(videoPageUrl ? { videoPageUrl } : {}),
    ...(location ? { location } : {}),
    ...(durationSeconds != null && durationSeconds >= 0 ? { durationSeconds } : {}),
    ...(sizeBytes != null && sizeBytes >= 0 ? { sizeBytes } : {}),
  };
  return Object.keys(metadata).length ? metadata : undefined;
}

/** Recover link relationships from the archived envelope without rewriting assets. */
export function linkedShareMetadata(raw: unknown): ApiAssetMetadata[] {
  return linkedObjects(raw)
    .slice(0, 32)
    .flatMap((linked) => {
      const metadata: ApiAssetMetadata | undefined = rawAssetMetadata('url', linked);
      return metadata?.kind && metadata.targetUrl ? [metadata] : [];
    });
}

export function assetMetadata(
  assetType: string,
  raw: unknown,
  linkedShares: ApiAssetMetadata[] = [],
): ApiAssetMetadata | undefined {
  const metadata: ApiAssetMetadata | undefined = rawAssetMetadata(assetType, raw);
  if (!metadata?.kind || !metadata.targetUrl) return metadata;
  const aliases: Set<string> = new Set(metadata.urlAliases);
  for (const linked of linkedShares) {
    if (
      linked.kind !== metadata.kind ||
      !(linked.targetUrl === metadata.targetUrl || linked.urlAliases?.includes(metadata.targetUrl))
    )
      continue;
    for (const url of [linked.targetUrl, ...(linked.urlAliases ?? [])]) {
      if (url && url !== metadata.targetUrl) aliases.add(url);
    }
  }
  return aliases.size ? { ...metadata, urlAliases: [...aliases].slice(0, 8) } : metadata;
}

/** Shared by message hydration and the asset batch API. Raw data stays server-side. */
export function presentAsset(
  row: Record<string, unknown>,
  linkedShares?: ApiAssetMetadata[],
): Record<string, unknown> {
  const { rawJson, ...asset }: Record<string, unknown> = row;
  const metadata: ApiAssetMetadata | undefined = assetMetadata(String(row.assetType), rawJson, linkedShares);
  return { ...asset, ...(metadata ? { metadata } : {}) };
}
