import type { Asset, Message } from '../types';

type ProxyableAsset = Pick<Asset, 'assetType'> & Partial<Pick<Asset, 'url' | 'assetKey'>>;
type AssetOwnerMessage = Pick<Message, 'accountId'>;

export function proxiedAssetUrl(accountId: string, url: string): string {
  return `/api/ui/assets/proxy?accountId=${encodeURIComponent(accountId)}&url=${encodeURIComponent(url)}`;
}

export function shouldProxyAsset(asset: ProxyableAsset, url: string): boolean {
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

export function resolvedAssetUrl(asset: ProxyableAsset, message: AssetOwnerMessage): string {
  const url = asset.url ?? '';
  return shouldProxyAsset(asset, url) ? proxiedAssetUrl(message.accountId, url) : url;
}

export function fidDirectUrl(accountId: string, assetKey: string): string {
  return proxiedAssetUrl(
    accountId,
    `https://upload.api.weibo.com/2/mss/msget?fid=${encodeURIComponent(assetKey)}&source=209678993`,
  );
}

export function proxiedAvatarUrl(accountId: string, url: string | undefined | null): string {
  if (!url) return '';
  try {
    const { hostname } = new URL(url);
    if (hostname.endsWith('.sinaimg.cn') || hostname.endsWith('.weibo.com')) {
      return proxiedAssetUrl(accountId, url);
    }
  } catch { /* ignore malformed URLs */ }
  return url;
}
