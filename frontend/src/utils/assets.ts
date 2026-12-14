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

const WEIBO_MEDIA_DOMAINS: readonly string[] = [
  'weibocdn.com',
  'weibocdn.cn',
  'sinaimg.cn',
  'weibo.com',
  'miaopai.com',
];

const CANONICAL_VIDEO_PATH_EXT_RE: RegExp = /\.(?:mp4|mov|m4v|flv|webm|m3u8)$/i;

const HEVC_TOKEN_RE: RegExp = /(?:^|[^a-z0-9])(?:hevc|h\.?265|hev1|hvc1)(?:[^a-z0-9]|$)/i;

const EPHEMERAL_MEDIA_QUERY_PARAMS = new Set<string>([
  'expires',
  'ssig',
  'kid',
  'sign',
  'sig',
  'signature',
  'auth_key',
  'token',
  'ts',
  'timestamp',
  't',
  'e',
  'h',
  'x-oss-expires',
  'x-oss-signature',
  'x-amz-expires',
  'x-amz-signature',
  'x-amz-date',
  'x-amz-credential',
  'x-amz-security-token',
]);

function isWeiboMediaHost(hostname: string): boolean {
  return WEIBO_MEDIA_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

export function canonicalMediaUrl(value: string | null | undefined): string {
  const trimmed: string = value?.trim() ?? '';
  if (!trimmed) return '';
  try {
    const parsed: URL = new URL(trimmed);
    const scheme: string = parsed.protocol.toLowerCase();
    if (scheme !== 'http:' && scheme !== 'https:') return trimmed;
    const hostname: string = parsed.hostname.toLowerCase();
    if (!hostname) return trimmed;
    parsed.protocol = 'https:';
    parsed.hostname = hostname;
    parsed.hash = '';

    if (isWeiboMediaHost(hostname)) {
      const mediaId: string = parsed.searchParams.get('media_id')?.trim() ?? '';
      if (mediaId) return `weibo_media:${mediaId}`;
      const livephoto: string = parsed.searchParams.get('livephoto')?.trim() ?? '';
      if (livephoto) return `weibo_livephoto:${canonicalMediaUrl(livephoto)}`;
      if (CANONICAL_VIDEO_PATH_EXT_RE.test(parsed.pathname)) {
        parsed.search = '';
        return parsed.href;
      }
    }

    const kept: Array<[string, string]> = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!EPHEMERAL_MEDIA_QUERY_PARAMS.has(k.toLowerCase())) {
        kept.push([k, v]);
      }
    }
    kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    parsed.search = '';
    for (const [k, v] of kept) {
      parsed.searchParams.append(k, v);
    }
    return parsed.href;
  } catch {
    return trimmed;
  }
}

export function isHevcVideoUrl(value: string | null | undefined): boolean {
  return Boolean(value && HEVC_TOKEN_RE.test(value));
}

export function mediaUrlExpires(value: string | null | undefined): number {
  const trimmed: string = value?.trim() ?? '';
  if (!trimmed) return 0;
  try {
    const parsed: URL = new URL(trimmed);
    for (const [k, v] of parsed.searchParams.entries()) {
      if (k.toLowerCase() === 'expires') {
        const exp: number = Number.parseInt(v.trim(), 10);
        if (Number.isFinite(exp) && exp > 0) return exp;
      }
    }
  } catch {
    /* ignore malformed URLs */
  }
  return 0;
}
