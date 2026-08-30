import type { Asset, Message } from '../types';

type ProxyableAsset = Pick<Asset, 'assetType'> & Partial<Pick<Asset, 'url' | 'assetKey' | 'title'>>;
type AssetOwnerMessage = Pick<Message, 'accountId'>;

export interface AssetProxyUrlOptions {
  transcode?: 'mp3';
  filename?: string;
}

export function proxiedAssetUrl(accountId: string, url: string, options: AssetProxyUrlOptions = {}): string {
  const params = [
    `accountId=${encodeURIComponent(accountId)}`,
    `url=${encodeURIComponent(url)}`,
  ];
  if (options.filename) params.push(`filename=${encodeURIComponent(options.filename)}`);
  if (options.transcode) params.push(`transcode=${encodeURIComponent(options.transcode)}`);
  return `/api/ui/assets/proxy?${params.join('&')}`;
}

export function isAmrAsset(asset: ProxyableAsset, url = asset.url ?? ''): boolean {
  return [asset.assetKey, asset.title, asset.url, url].some((value) => /\.amr(?:$|[?#&])/iu.test(value ?? ''));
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

export function fidDirectUrl(accountId: string, assetKey: string, options: AssetProxyUrlOptions = {}): string {
  return proxiedAssetUrl(
    accountId,
    `https://upload.api.weibo.com/2/mss/msget?fid=${encodeURIComponent(assetKey)}&source=209678993`,
    options,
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
