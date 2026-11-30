import type { Asset, Message } from '../types';

type ProxyableAsset = Pick<Asset, 'assetType'> & Partial<Pick<Asset, 'url' | 'assetKey' | 'title'>>;
type AssetOwnerMessage = Pick<Message, 'accountId'>;

/** Change the browser cache key without modifying the proxy's signed source URL. */
export function retryImageUrl(value: string, token: number): string {
  const url: URL = new URL(value, 'https://weibogroup.invalid');
  const proxy: boolean = value.startsWith('/api/ui/assets/proxy?');
  url.searchParams.set(proxy ? 'refresh' : '_weibogroup_reload', String(token));
  return proxy ? `${url.pathname}${url.search}${url.hash}` : url.href;
}

export function safeAssetLink(value: string | null | undefined, native = true): string {
  try {
    const url: URL = new URL(value ?? '');
    return !url.username &&
      !url.password &&
      (['http:', 'https:'].includes(url.protocol) || (native && url.protocol === 'sinaweibo:'))
      ? url.href
      : '';
  } catch {
    return '';
  }
}

export interface AssetProxyUrlOptions {
  transcode?: 'mp3';
  filename?: string;
  /** Persist avatar bytes in the server cache and reuse them across sessions. */
  avatar?: boolean;
}

export function proxiedAssetUrl(accountId: string, url: string, options: AssetProxyUrlOptions = {}): string {
  const params: string[] = [`accountId=${encodeURIComponent(accountId)}`, `url=${encodeURIComponent(url)}`];
  if (options.filename) params.push(`filename=${encodeURIComponent(options.filename)}`);
  if (options.transcode) params.push(`transcode=${encodeURIComponent(options.transcode)}`);
  if (options.avatar) params.push('avatar=1');
  return `/api/ui/assets/proxy?${params.join('&')}`;
}

export function isAmrAsset(asset: ProxyableAsset, url = asset.url ?? ''): boolean {
  return [asset.assetKey, asset.title, asset.url, url].some((value) =>
    /\.amr(?:$|[?#&])/iu.test(value ?? ''),
  );
}

export function shouldProxyAsset(asset: ProxyableAsset, url: string): boolean {
  try {
    const parsed: URL = new URL(url);
    if (asset.assetType === 'fid' || asset.assetType === 'image') return true;
    if (parsed.hostname === 'upload.api.weibo.com') return true;
    if (parsed.hostname.endsWith('.sinaimg.cn')) return true;
    if (parsed.hostname === 'video.weibocdn.com' || parsed.hostname.endsWith('.video.weibocdn.com'))
      return true;
    return false;
  } catch {
    return false;
  }
}

export function resolvedAssetUrl(asset: ProxyableAsset, message: AssetOwnerMessage): string {
  const url: string = safeAssetLink(
    asset.url,
    !['image', 'image_pid', 'audio', 'video', 'fid'].includes(asset.assetType),
  );
  return shouldProxyAsset(asset, url) ? proxiedAssetUrl(message.accountId, url) : url;
}

export function fidDirectUrl(
  accountId: string,
  assetKey: string,
  options: AssetProxyUrlOptions = {},
): string {
  return proxiedAssetUrl(
    accountId,
    `https://upload.api.weibo.com/2/mss/msget?fid=${encodeURIComponent(assetKey)}&source=209678993`,
    options,
  );
}

export function proxiedAvatarUrl(accountId: string, url: string | undefined | null): string {
  if (!url) return '';
  try {
    const { hostname }: URL = new URL(url);
    if (hostname.endsWith('.sinaimg.cn') || hostname.endsWith('.weibo.com')) {
      return proxiedAssetUrl(accountId, url, { avatar: true });
    }
  } catch {
    /* ignore malformed URLs */
  }
  return url;
}
