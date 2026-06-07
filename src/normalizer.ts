import type { StoredAsset, StoredMessage, StoredUser } from './db.js';
import { classifyMessage } from './message-classifier.js';
import type { WeiboMessage } from './weibo-api.js';

export interface NormalizedMessage {
  user?: StoredUser;
  message: StoredMessage;
  assets: StoredAsset[];
  fids: string[];
}

const urlPattern = /https?:\/\/[^\s"'<>）)]+/g;

function asString(value: unknown): string | undefined {
  if (value == null) return undefined;
  return String(value);
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim()) return Number(value);
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeMessage(accountId: string, groupId: string, raw: WeiboMessage): NormalizedMessage {
  const messageId = asString(raw.id);
  if (!messageId) {
    throw new Error(`Message is missing id: ${JSON.stringify(raw)}`);
  }

  const fromUser = isRecord(raw.from_user) ? raw.from_user : undefined;
  const senderUid = asString(raw.from_uid ?? fromUser?.id);
  const senderName = asString(fromUser?.screen_name ?? fromUser?.name);
  const assets = extractAssets(groupId, messageId, raw);
  const fids = (raw.fids || []).map((fid) => String(fid));
  const classification = classifyMessage({
    senderUid,
    senderName,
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
          profileUrl: asString(fromUser?.profile_url),
          avatarUrl: asString(fromUser?.profile_image_url ?? fromUser?.avatar_large),
          rawJson: fromUser ?? { id: senderUid, screen_name: senderName },
        }
      : undefined,
    message: {
      groupId,
      accountId,
      messageId,
      messageTime: asNumber(raw.time),
      senderUid,
      senderName,
      content: asString(raw.content),
      messageType: asNumber(raw.type),
      subType: asNumber(raw.sub_type),
      mediaType: asNumber(raw.media_type),
      recallStatus: asNumber(raw.recall_status),
      isSystem: classification.isSystem,
      messageKind: classification.messageKind,
      rawJson: raw,
    },
    assets: assets.map((asset) => ({ ...asset, accountId })),
    fids,
  };
}

function extractAssets(groupId: string, messageId: string, raw: WeiboMessage): Array<Omit<StoredAsset, 'accountId'>> {
  const assets = new Map<string, Omit<StoredAsset, 'accountId'>>();

  function add(asset: Omit<StoredAsset, 'accountId' | 'groupId' | 'messageId'>): void {
    if (!asset.assetKey) return;
    const key = `${asset.assetType}:${asset.assetKey}`;
    if (!assets.has(key)) {
      assets.set(key, { groupId, messageId, ...asset });
    }
  }

  for (const fid of raw.fids || []) {
    add({ assetType: 'fid', assetKey: String(fid), rawJson: { fid } });
  }

  for (const pid of raw.pids || []) {
    add({ assetType: 'image_pid', assetKey: String(pid), rawJson: { pid } });
  }

  if (raw.content) {
    for (const url of raw.content.match(urlPattern) || []) {
      add({ assetType: 'content_url', assetKey: url, url, title: url });
    }
  }

  function visit(value: unknown): void {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }

    if (!isRecord(value)) return;

    const fid = asString(value.fid ?? value.fidstr);
    // _mblog fids (e.g. "232532_mblog") are hot-page blog references, not file uploads.
    if (fid && !fid.endsWith('_mblog')) {
      add({ assetType: 'fid', assetKey: fid, rawJson: value });
    }

    const pid = asString(value.pid);
    const originalPic = asString(value.original_pic);
    const thumbnailPic = asString(value.thumbnail_pic);
    const bmiddlePic = asString(value.bmiddle_pic);
    if (pid || originalPic || thumbnailPic || bmiddlePic) {
      add({
        assetType: 'image',
        assetKey: pid || originalPic || thumbnailPic || bmiddlePic || '',
        url: originalPic || bmiddlePic || thumbnailPic,
        title: asString(value.filename),
        rawJson: value,
      });
    }

    const scheme = asString(value.scheme);
    if (scheme?.startsWith('http')) {
      add({
        assetType: 'scheme',
        assetKey: scheme,
        url: scheme,
        title: asString(value.value ?? value.title ?? value.name),
        rawJson: value,
      });
    }

    const url = asString(value.url);
    if (url?.startsWith('http')) {
      add({
        assetType: 'url',
        assetKey: url,
        url,
        title: asString(value.title ?? value.name ?? value.value),
        rawJson: value,
      });
    }

    const mid = asString(value.mid ?? value.idstr);
    if (mid && (value.text || value.text_raw || value.created_at)) {
      add({
        assetType: 'weibo_status',
        assetKey: mid,
        url: `https://weibo.com/detail/${mid}`,
        title: asString(value.text_raw ?? value.text),
        rawJson: value,
      });
    }

    for (const nested of Object.values(value)) {
      visit(nested);
    }
  }

  visit(raw);
  return [...assets.values()];
}
