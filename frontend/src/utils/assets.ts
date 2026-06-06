import type { Asset, Message } from '../types';

export function proxiedAssetUrl(accountId: string, url: string): string {
  return `/api/assets/proxy?accountId=${encodeURIComponent(accountId)}&url=${encodeURIComponent(url)}`;
}

export function shouldProxyAsset(asset: Asset, url: string): boolean {
  try {
    const parsed = new URL(url);
    if (asset.assetType === 'fid' || asset.assetType === 'image') return true;
    if (parsed.hostname === 'upload.api.weibo.com') return true;
    if (parsed.hostname.endsWith('.sinaimg.cn')) return true;
    return false;
  } catch {
    return false;
  }
}

export function resolvedAssetUrl(asset: Asset, message: Message): string {
  const url = asset.url ?? '';
  return shouldProxyAsset(asset, url) ? proxiedAssetUrl(message.accountId, url) : url;
}
