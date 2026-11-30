/** Trusted hosts used by the authenticated Weibo media proxy. */
export function isWeiboAssetHost(hostname: string): boolean {
  return (
    hostname === 'upload.api.weibo.com' ||
    hostname.endsWith('.sinaimg.cn') ||
    hostname.endsWith('.weibo.com') ||
    hostname === 'video.weibocdn.com' ||
    hostname.endsWith('.video.weibocdn.com')
  );
}

export function weiboVideoStreamUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 8192) return undefined;
  try {
    const url: URL = new URL(value.startsWith('//') ? `https:${value}` : value);
    if (url.protocol === 'http:' && isWeiboAssetHost(url.hostname)) url.protocol = 'https:';
    return url.protocol === 'https:' &&
      !url.port &&
      !url.username &&
      !url.password &&
      isWeiboAssetHost(url.hostname) &&
      /\.mp4$/iu.test(url.pathname)
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

export function weiboVideoId(value: string): string | undefined {
  try {
    const url: URL = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password)
      return undefined;
    const id: string | null | undefined =
      url.hostname === 'video.weibo.com' && url.pathname === '/show'
        ? url.searchParams.get('fid')
        : url.hostname === 'weibo.com'
          ? /^\/tv\/show\/(1034:\d+)\/?$/u.exec(decodeURIComponent(url.pathname))?.[1]
          : undefined;
    return id && /^1034:\d{10,30}$/u.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

export function isWeiboShortLink(value: string): boolean {
  try {
    const url: URL = new URL(value);
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      url.hostname === 't.cn' &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /^\/[A-Za-z0-9]{5,20}$/u.test(url.pathname)
    );
  } catch {
    return false;
  }
}
