import type { ViewerContext } from '../../context.js';
import { rootLogger } from '../../../logger.js';
import { isRecord } from '../../../utils/helpers.js';
import { metaQueryUrl } from '../../../weibo/urls.js';
import { cookieHeaderFor } from './cookies.js';

const log = rootLogger.child({ module: 'weibo-fid-repair' });

function parseJsonOrJsonp(raw: string): unknown {
  if (!raw) return null;
  const jsonpMatch = raw.match(/^\s*\w[\w.]*\s*\((.+)\)\s*;?\s*$/s);
  return JSON.parse(jsonpMatch ? jsonpMatch[1] : raw);
}

async function fetchFidMeta(
  context: ViewerContext,
  accountId: string,
  fid: string,
): Promise<Record<string, unknown>> {
  const account = await context.db.accounts.getAccount(accountId);
  if (!account) throw new Error('Account not found');

  const url = metaQueryUrl(fid);
  const cookie = cookieHeaderFor(account, url);
  if (!cookie) throw new Error('No cookies for account');

  const response = await fetch(url, {
    headers: {
      cookie,
      referer: 'https://api.weibo.com/chat',
      'user-agent': 'Mozilla/5.0',
      accept: 'application/json, */*',
    },
  });

  const raw = await response.text();
  const parsed = parseJsonOrJsonp(raw);
  if (!isRecord(parsed)) throw new Error(`Unexpected response: ${raw.slice(0, 100)}`);
  return parsed;
}

export interface FidRefetchResult {
  total: number;
  updated: number;
  failed: number;
}

/**
 * Backfill asset URLs for stored messages whose `fid` asset has no resolved URL
 * (older rows captured before metadata was fetched). Best-effort and paced.
 */
export async function refetchMissingFidMeta(context: ViewerContext): Promise<FidRefetchResult> {
  const broken = await context.db.messages.listBrokenFidAssets();
  if (broken.length === 0) return { total: 0, updated: 0, failed: 0 };

  log.info({ count: broken.length }, 'fid asset(s) with no URL — fetching metadata');
  let updated = 0;
  let failed = 0;

  for (const asset of broken) {
    try {
      const meta = await fetchFidMeta(context, asset.accountId, asset.assetKey);
      // Use msget (original file) instead of msget_thumbnail so the
      // frontend always gets the original resolution.  The msget_thumbnail
      // URL caps at 600px even with imageType=origin.
      const msgetUrl = `https://upload.api.weibo.com/2/mss/msget?fid=${encodeURIComponent(asset.assetKey)}&source=209678993`;
      await context.db.messages.upsertAsset({
        accountId: asset.accountId,
        groupId: asset.groupId,
        messageId: asset.messageId,
        assetType: 'fid',
        assetKey: asset.assetKey,
        url: msgetUrl,
        title: meta.filename ? String(meta.filename) : undefined,
        rawJson: meta,
      });
      updated++;
    } catch {
      failed++;
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }

  log.info({ updated, failed }, 'fid-refetch done');
  return { total: broken.length, updated, failed };
}
