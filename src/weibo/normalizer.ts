import type { StoredAsset, StoredMessage, StoredUser } from '../db/types.js';
import { classifyMessage } from './classifier.js';
import type { WeiboMessage } from './api.js';
import { asInt, asStr, isRecord } from '../utils/helpers.js';
import { describeRawWeiboMessage } from './message-types.js';
import { WEIBO_AUDIO_FID_MARKER, WEIBO_MEDIA_TYPES } from '../types.js';
import { parseQuoteContent } from './quote-parser.js';
import { assetMetadata } from './asset-presentation.js';
import { IDENTITY_FIELDS, payloadCoordinates } from './payload-shape.js';

export interface NormalizedMessage {
  user?: StoredUser;
  message: StoredMessage;
  assets: StoredAsset[];
  fids: string[];
}

const urlPattern: RegExp = /https?:\/\/[^\s"'<>）)]+/g;

export function extractWeiboMessageId(raw: { id?: unknown; mid?: unknown }): string | undefined {
  return asStr(raw.id ?? raw.mid);
}

export function normalizeMessage(accountId: string, groupId: string, raw: WeiboMessage): NormalizedMessage {
  const messageId: string | undefined = extractWeiboMessageId(raw);
  if (!messageId) {
    throw new Error(`Message is missing id: ${JSON.stringify(raw)}`);
  }

  const fromUser: Record<string, unknown> | undefined = isRecord(raw.from_user) ? raw.from_user : undefined;
  const senderUid: string | undefined = asStr(raw.from_uid ?? fromUser?.idstr ?? fromUser?.id);
  const senderName: string | undefined = asStr(fromUser?.screen_name ?? fromUser?.name);
  const assets: Omit<StoredAsset, 'accountId'>[] = extractAssets(groupId, messageId, raw);
  const fids: Set<string> = new Set((raw.fids || []).map((fid) => String(fid)));
  // Compact voice payloads sometimes carry only voice.fid rather than the
  // top-level fids array. The extractor keeps it as a canonical fid asset so
  // the normal metadata-repair queue can still enrich it.
  for (const asset of assets) {
    if (asset.assetType === 'fid') fids.add(asset.assetKey);
  }
  const classification: ReturnType<typeof classifyMessage> = classifyMessage({
    senderUid,
    senderName,
    messageType: raw.type,
    subType: raw.sub_type,
    content: raw.content,
    rawJson: raw,
  });

  return {
    user: senderUid
      ? {
          uid: senderUid,
          accountId,
          screenName: senderName,
          profileUrl: asStr(fromUser?.profile_url),
          avatarUrl: asStr(fromUser?.profile_image_url ?? fromUser?.avatar_large),
          rawJson: fromUser ?? { id: senderUid, screen_name: senderName },
        }
      : undefined,
    message: {
      groupId,
      accountId,
      messageId,
      messageTime: asInt(raw.time),
      senderUid,
      senderName,
      content: asStr(raw.content),
      messageType: asInt(raw.type),
      subType: asInt(raw.sub_type),
      mediaType: asInt(raw.media_type),
      recallStatus: asInt(raw.recall_status),
      isSystem: classification.isSystem,
      messageKind: classification.messageKind,
      rawJson: raw,
      quote: (() => {
        const c: string | undefined = asStr(raw.content);
        return c ? parseQuoteContent(c) : null;
      })(),
    },
    assets: assets.map((asset) => ({ ...asset, accountId })),
    fids: [...fids],
  };
}

export const IMAGE_ASSET_TYPES = ['fid', 'image', 'image_pid'];

export function hasPublicationMedia(raw: WeiboMessage): boolean {
  const assets = extractAssets(String(raw.gid ?? ''), String(raw.id), raw, false);
  if (raw.media_type === WEIBO_MEDIA_TYPES.IMAGE)
    return assets.some((asset) => IMAGE_ASSET_TYPES.includes(asset.assetType));
  return assets.length > 0;
}

export function extractAssets(
  groupId: string,
  messageId: string,
  raw: WeiboMessage,
  includePlaceholders = true,
): Array<Omit<StoredAsset, 'accountId'>> {
  const assets = new Map<string, Omit<StoredAsset, 'accountId'>>();
  const descriptor: ReturnType<typeof describeRawWeiboMessage> = describeRawWeiboMessage(raw);

  function add(asset: Omit<StoredAsset, 'accountId' | 'groupId' | 'messageId'>): void {
    if (!asset.assetKey) return;
    const key: string = `${asset.assetType}:${asset.assetKey}`;
    if (!assets.has(key)) {
      assets.set(key, { groupId, messageId, ...asset });
    }
  }

  function navigableUrl(value: unknown): string | undefined {
    const candidate: string | undefined = asStr(value);
    if (!candidate) return undefined;
    return /^(?:https?|sinaweibo):\/\//i.test(candidate) ? candidate : undefined;
  }

  function firstUrl(value: unknown, keys: readonly string[]): string | undefined {
    if (!isRecord(value)) return undefined;
    for (const key of keys) {
      const url: string | undefined = navigableUrl(value[key]);
      if (url) return url;
    }
    return undefined;
  }

  function recordTitle(value: unknown): string | undefined {
    if (!isRecord(value)) return undefined;
    return asStr(value.title ?? value.name ?? value.description ?? value.text_raw ?? value.text);
  }

  // Top-level fids / pids / content URLs — extracted once, not re-visited below.
  for (const fid of raw.fids || []) {
    const assetKey: string = String(fid);
    if (descriptor.category === 'audio') {
      add({
        // Keep the canonical `fid` asset so the existing metadata repair queue
        // can enrich it in place; the viewer recognizes this temporary title as
        // audio until the queue replaces it with the real filename.
        assetType: 'fid',
        assetKey,
        title: WEIBO_AUDIO_FID_MARKER,
        rawJson: { fid, mediaCategory: descriptor.category },
      });
    } else {
      add({ assetType: 'fid', assetKey, rawJson: { fid } });
    }
  }

  for (const pid of raw.pids || []) {
    add({ assetType: 'image_pid', assetKey: String(pid), rawJson: { pid } });
  }

  if (raw.content) {
    for (const url of raw.content.match(urlPattern) || []) {
      add({ assetType: 'content_url', assetKey: url, url, title: url });
    }
  }

  // Red-envelope messages do not expose a downloadable asset, but retaining a
  // typed placeholder lets the viewer render a meaningful card instead of a
  // bare numeric media_type marker.
  if (includePlaceholders && descriptor.category === 'red_envelope') {
    add({
      assetType: 'red_envelope',
      assetKey: `${messageId}:red-envelope`,
      title: asStr(raw.content) || 'red envelope',
      rawJson: raw,
    });
  }

  const MAX_DEPTH = 32 satisfies number; // guards against deeply nested or circular raw JSON

  function visit(
    value: unknown,
    isRoot: boolean,
    depth = 0,
    seen = new WeakSet<object>(),
    parentKey = '',
    mediaHint?: 'audio' | 'video',
    insideLinkedCard = false,
  ): void {
    if (depth > MAX_DEPTH) return;

    if (Array.isArray(value)) {
      const items: unknown[] = value;
      if (seen.has(items)) return;
      seen.add(items);
      for (const item of items) visit(item, false, depth + 1, seen, parentKey, mediaHint, insideLinkedCard);
      return;
    }

    if (!isRecord(value)) return;

    // Detect circular references in the raw JSON tree (e.g. Weibo sometimes
    // embeds self-referencing user objects inside a status.user chain).
    if (seen.has(value)) return;
    seen.add(value);
    const hint: 'audio' | 'video' | undefined =
      /^(?:voice|audio|audio_info|voice_info)$/u.test(parentKey) ||
      ['audio', 'music', 'voice'].includes(String(value.object_type))
        ? 'audio'
        : /^(?:video|video_info)$/u.test(parentKey) || value.object_type === 'video'
          ? 'video'
          : mediaHint;
    const metadata: ReturnType<typeof assetMetadata> = assetMetadata('url', value);
    const ownsLinkedCard: boolean =
      parentKey === 'url_objects' && ['profile', 'card', 'sticker'].includes(metadata?.kind ?? '');

    {
      // Extract direct media fields for both the root envelope and nested
      // records; only linked-status detection below needs the root guard.
      // MSS upload attachments are declared only by the message's top-level
      // `fids` array (handled above). A nested `status.fid` belongs to a linked
      // Weibo status and is not reliably addressable through mss/meta_query.
      const pid: string | undefined = asStr(value.pid);
      const originalPic: string | undefined = asStr(value.original_pic);
      const thumbnailPic: string | undefined = asStr(value.thumbnail_pic);
      const bmiddlePic: string | undefined = asStr(value.bmiddle_pic);
      // status.pid can be another status ID, not a picture ID. A real picture
      // supplies a CDN URL or an alphanumeric Sina image identifier.
      if ((pid && /[a-z]/iu.test(pid)) || originalPic || thumbnailPic || bmiddlePic) {
        add({
          assetType: 'image',
          assetKey: pid || originalPic || thumbnailPic || bmiddlePic || '',
          url: originalPic || bmiddlePic || thumbnailPic,
          title: asStr(value.filename),
          rawJson: value,
        });
      }

      const imageUrl: string | undefined = firstUrl(value, [
        'image_url',
        'imageUrl',
        'pic_url',
        'cover_url',
        'coverUrl',
      ]);
      if (imageUrl) {
        add({
          assetType: 'image',
          assetKey: pid || imageUrl,
          url: imageUrl,
          title: recordTitle(value),
          rawJson: value,
        });
      }

      const genericPlayUrl: string | undefined = firstUrl(value, ['play_url', 'playUrl']);
      const playType: '' | 'audio' | 'video' | undefined =
        genericPlayUrl &&
        (/\.(?:mp4|webm|mov|m4v|flv)(?:$|[?#])/iu.test(genericPlayUrl)
          ? 'video'
          : /\.(?:mp3|aac|wav|m4a|ogg|oga|opus|amr)(?:$|[?#])/iu.test(genericPlayUrl)
            ? 'audio'
            : hint);
      const audioUrl: string | undefined =
        firstUrl(value, ['audio_url', 'audioUrl', 'voice_url', 'voiceUrl']) ??
        (playType === 'audio' ? genericPlayUrl : undefined);
      const audioFid: string | undefined =
        descriptor.category === 'audio' && /^(?:voice|audio|audio_info|voice_info)$/u.test(parentKey)
          ? asStr(value.fid ?? value.fidstr)
          : undefined;
      if (audioFid) {
        add({
          assetType: 'fid',
          assetKey: audioFid,
          title: WEIBO_AUDIO_FID_MARKER,
          rawJson: { ...value, mediaCategory: descriptor.category },
        });
      }
      if (audioUrl && !audioFid && !(descriptor.category === 'audio' && (raw.fids?.length ?? 0) > 0)) {
        add({
          assetType: 'audio',
          assetKey: audioUrl,
          url: audioUrl,
          title: recordTitle(value),
          rawJson: value,
        });
      }

      const videoUrl: string | undefined =
        firstUrl(value, [
          'video_url',
          'videoUrl',
          'video_play_url',
          'videoPlayUrl',
          'mp4_720p_mp4',
          'mp4_hd_url',
          'stream_url_hd',
          'stream_url',
          'mp4_sd_url',
        ]) ?? (playType === 'video' ? genericPlayUrl : undefined);
      if (videoUrl) {
        add({
          assetType: 'video',
          assetKey: videoUrl,
          url: videoUrl,
          title: recordTitle(value),
          rawJson: value,
        });
      }

      const fileUrl: string | undefined = firstUrl(value, [
        'file_url',
        'fileUrl',
        'download_url',
        'downloadUrl',
      ]);
      if (fileUrl) {
        add({
          assetType: 'file',
          assetKey: fileUrl,
          url: fileUrl,
          title: recordTitle(value),
          rawJson: value,
        });
      }

      // URL objects frequently expose the resolved target under url_long or
      // url_ori rather than the generic `url` field.
      const resolvedUrl: string | undefined = firstUrl(value, [
        'url_long',
        'url_ori',
        'target_url',
        'page_url',
      ]);
      if (resolvedUrl) {
        add({
          assetType: 'url',
          assetKey: resolvedUrl,
          url: resolvedUrl,
          title: recordTitle(value),
          rawJson: value,
        });
      }

      const coordinates: ReturnType<typeof payloadCoordinates> = payloadCoordinates(value);
      if (coordinates) {
        const { latitude, longitude }: typeof coordinates = coordinates;
        const locationName: string =
          recordTitle(value) ?? asStr(value.address ?? value.location) ?? 'location';
        add({
          assetType: 'location',
          assetKey: `${latitude},${longitude}:${locationName}`,
          title: `${locationName} (${latitude}, ${longitude})`,
          rawJson: value,
        });
      }

      const cardValue: {} | undefined =
        value.card_info ??
        value.cardInfo ??
        value.page_info ??
        value.pageInfo ??
        value.template_card ??
        (/^(?:card_info|cardInfo|page_info|pageInfo|template_card)$/u.test(parentKey) ? value : undefined);
      if (!insideLinkedCard && isRecord(cardValue)) {
        const cardUrl: string | undefined = firstUrl(cardValue, ['url', 'target_url', 'page_url', 'scheme']);
        const cardTitle: string = recordTitle(cardValue) ?? 'card';
        add({
          assetType: 'card',
          assetKey: asStr(cardValue.id ?? cardValue.card_id ?? cardUrl ?? cardTitle) ?? cardTitle,
          url: cardUrl,
          title: cardTitle,
          rawJson: cardValue,
        });
      }

      // URL-object cards (including collection stickers and AI summaries)
      // are not necessarily wrapped in page_info/card_info.
      if (
        !insideLinkedCard &&
        (metadata?.kind === 'profile' ||
          (['card', 'sticker'].includes(metadata?.kind ?? '') &&
            (value.object_type != null || value.emoticon_type != null || parentKey === 'url_objects')))
      ) {
        const cardUrl: string | undefined = metadata?.targetUrl;
        add({
          assetType: metadata?.kind === 'sticker' ? 'sticker' : 'card',
          assetKey: asStr(value.id ?? value.object_id ?? cardUrl) ?? `${messageId}:card`,
          url: cardUrl,
          title: metadata?.title,
          rawJson: value,
        });
      }

      const forwarded: {} | undefined =
        value.forward ??
        value.forward_info ??
        value.retweeted_status ??
        value.retweet ??
        (/^(?:forward|forward_info|retweeted_status|retweet)$/u.test(parentKey) ? value : undefined);
      if (isRecord(forwarded)) {
        const forwardedMid: string | undefined = asStr(forwarded.mid ?? forwarded.idstr ?? forwarded.id);
        const forwardedUrl: string | undefined = firstUrl(forwarded, ['url', 'target_url', 'page_url']);
        const forwardedTitle: string = recordTitle(forwarded) ?? 'forwarded message';
        add({
          assetType: 'forward',
          assetKey: forwardedMid ?? forwardedUrl ?? forwardedTitle,
          url: forwardedUrl ?? (forwardedMid ? `https://weibo.com/detail/${forwardedMid}` : undefined),
          title: forwardedTitle,
          rawJson: forwarded,
        });
      }

      const scheme: string | undefined = navigableUrl(value.scheme);
      if (scheme) {
        add({
          assetType: 'scheme',
          assetKey: scheme,
          url: scheme,
          title: asStr(value.value ?? value.title ?? value.name),
          rawJson: value,
        });
      }

      const url: string | undefined = navigableUrl(value.url);
      if (url) {
        add({
          assetType: 'url',
          assetKey: url,
          url,
          title: asStr(value.title ?? value.name ?? value.value),
          rawJson: value,
        });
      }

      if (!isRoot) {
        const isStatusContext: boolean = /^(?:status|url_objects|object|weibo_status)$/u.test(parentKey);
        const genericStatusId: unknown = isStatusContext ? value.id : undefined;
        const mid: string | undefined = asStr(value.mid ?? value.idstr ?? value.status_id ?? genericStatusId);
        if (isStatusContext && mid && (value.text || value.text_raw || value.created_at)) {
          add({
            assetType: 'weibo_status',
            assetKey: mid,
            url: `https://weibo.com/detail/${mid}`,
            title: asStr(value.text_raw ?? value.text),
            rawJson: value,
          });
        }
      }
    }

    for (const [key, nested] of Object.entries(value)) {
      if (!IDENTITY_FIELDS.has(key))
        visit(nested, false, depth + 1, seen, key, hint, insideLinkedCard || ownsLinkedCard);
    }
  }

  // Start from the root message object. Top-level fids/pids/content URLs are
  // de-duplicated above, while direct scalar media fields and every nested
  // child are still inspected. The root itself is excluded only from linked
  // status detection so a chat envelope cannot masquerade as a quoted status.
  visit(
    raw,
    true,
    0,
    new WeakSet(),
    '',
    descriptor.category === 'audio' || descriptor.category === 'video' ? descriptor.category : undefined,
  );

  // A voice payload may expose both a direct URL and a fid. Prefer the fid so
  // it is represented by one player and remains eligible for metadata repair.
  if (descriptor.category === 'audio' && [...assets.values()].some((asset) => asset.assetType === 'fid')) {
    for (const [key, asset] of assets) {
      if (asset.assetType === 'audio') assets.delete(key);
    }
  }

  if (!includePlaceholders) return [...assets.values()];
  // Ensure a known media envelope with no nested URL still has a semantic
  // placeholder. This is especially useful for clients that send a location,
  // card, or voice payload as compact scalar fields.
  if (
    descriptor.category === 'location' &&
    ![...assets.values()].some((asset) => asset.assetType === 'location')
  ) {
    add({ assetType: 'location', assetKey: `${messageId}:location`, title: 'location', rawJson: raw });
  }
  if (descriptor.category === 'card' && ![...assets.values()].some((asset) => asset.assetType === 'card')) {
    add({ assetType: 'card', assetKey: `${messageId}:card`, title: 'card', rawJson: raw });
  }
  if (
    descriptor.category === 'forward' &&
    ![...assets.values()].some((asset) => asset.assetType === 'forward')
  ) {
    add({ assetType: 'forward', assetKey: `${messageId}:forward`, title: 'forwarded message', rawJson: raw });
  }
  return [...assets.values()];
}
