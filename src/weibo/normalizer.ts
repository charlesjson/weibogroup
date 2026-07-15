import type { StoredAsset, StoredMessage, StoredUser } from '../db/types.js';
import { classifyMessage } from './classifier.js';
import type { WeiboMessage } from './api.js';
import { asInt, asStr, isRecord } from '../utils/helpers.js';

export interface NormalizedMessage {
  user?: StoredUser;
  message: StoredMessage;
  assets: StoredAsset[];
  fids: string[];
}

const urlPattern = /https?:\/\/[^\s"'<>）)]+/g;

export function normalizeMessage(accountId: string, groupId: string, raw: WeiboMessage): NormalizedMessage {
  const messageId = asStr(raw.id);
  if (!messageId) {
    throw new Error(`Message is missing id: ${JSON.stringify(raw)}`);
  }

  const fromUser = isRecord(raw.from_user) ? raw.from_user : undefined;
  const senderUid = asStr(raw.from_uid ?? fromUser?.id);
  const senderName = asStr(fromUser?.screen_name ?? fromUser?.name);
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

  // Top-level fids / pids / content URLs — extracted once, not re-visited below.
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

  const MAX_DEPTH = 32; // guards against deeply nested or circular raw JSON

  function visit(value: unknown, isRoot: boolean, depth = 0, seen = new WeakSet<object>()): void {
    if (depth > MAX_DEPTH) return;

    if (Array.isArray(value)) {
      const items: unknown[] = value;
      for (const item of items) visit(item, false, depth + 1, seen);
      return;
    }

    if (!isRecord(value)) return;

    // Detect circular references in the raw JSON tree (e.g. Weibo sometimes
    // embeds self-referencing user objects inside a status.user chain).
    if (seen.has(value)) return;
    seen.add(value);

    // Only skip extraction for the raw message root itself — top-level
    // fids/pids are already extracted above.  Root children like
    // raw.page_info, raw.data, raw.annotations etc. are depth=0 calls
    // with isRoot=false and ARE scanned for asset fields.
    if (!isRoot) {
      // MSS upload attachments are declared only by the message's top-level
      // `fids` array (handled above). A nested `status.fid` belongs to a linked
      // Weibo status and is not reliably addressable through mss/meta_query.
      const pid = asStr(value.pid);
      const originalPic = asStr(value.original_pic);
      const thumbnailPic = asStr(value.thumbnail_pic);
      const bmiddlePic = asStr(value.bmiddle_pic);
      if (pid || originalPic || thumbnailPic || bmiddlePic) {
        add({
          assetType: 'image',
          assetKey: pid || originalPic || thumbnailPic || bmiddlePic || '',
          url: originalPic || bmiddlePic || thumbnailPic,
          title: asStr(value.filename),
          rawJson: value,
        });
      }

      const scheme = asStr(value.scheme);
      if (scheme?.startsWith('http')) {
        add({
          assetType: 'scheme',
          assetKey: scheme,
          url: scheme,
          title: asStr(value.value ?? value.title ?? value.name),
          rawJson: value,
        });
      }

      const url = asStr(value.url);
      if (url?.startsWith('http')) {
        add({
          assetType: 'url',
          assetKey: url,
          url,
          title: asStr(value.title ?? value.name ?? value.value),
          rawJson: value,
        });
      }

      const mid = asStr(value.mid ?? value.idstr);
      if (mid && (value.text || value.text_raw || value.created_at)) {
        add({
          assetType: 'weibo_status',
          assetKey: mid,
          url: `https://weibo.com/detail/${mid}`,
          title: asStr(value.text_raw ?? value.text),
          rawJson: value,
        });
      }
    }

    for (const nested of Object.values(value)) {
      visit(nested, false, depth + 1, seen);
    }
  }

  // Start from the root message object. isRoot=true skips extraction on raw
  // itself (fids/pids/content-urls are already handled above).  Every nested
  // value — including direct children like raw.page_info — is visited with
  // isRoot=false so its asset fields are extracted.
  visit(raw, true);
  return [...assets.values()];
}
