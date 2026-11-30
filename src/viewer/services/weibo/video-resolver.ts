import type { ChatDatabase } from '../../../db/index.js';
import { isRecord } from '../../../utils/helpers.js';
import { isWeiboShortLink, weiboVideoId, weiboVideoStreamUrl } from '../../../weibo/media-url.js';
import { AssetProxyError } from './asset-proxy.js';
import { cookieHeaderFor } from './cookies.js';

type Context = { db: { accounts: Pick<ChatDatabase['accounts'], 'getAccount'> } };
export interface ResolvedWeiboVideo {
  videoUrl: string;
  thumbnailUrl?: string;
  title?: string;
  durationSeconds?: number;
}
const MAX_METADATA_BYTES: number = 2 * 1024 * 1024;
const MAX_CONCURRENT = 4 satisfies number;
let active: number = 0;

async function boundedText(response: Response, limit: number): Promise<string> {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new AssetProxyError('Video metadata exceeds the size limit', 502, 'VIDEO_METADATA_TOO_LARGE');
  }
  if (!response.body) return '';
  const reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes: number = 0;
  try {
    while (true) {
      const { done, value }: ReadableStreamReadResult<Uint8Array<ArrayBuffer>> = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new AssetProxyError('Video metadata exceeds the size limit', 502, 'VIDEO_METADATA_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Resolve only t.cn links to known Weibo video pages; never follow arbitrary hosts. */
async function resolveId(source: string, signal: AbortSignal): Promise<string> {
  const direct: string | undefined = weiboVideoId(source);
  if (direct) return direct;
  let target: string = source;
  for (let hop: number = 0; hop < 3; hop++) {
    if (!isWeiboShortLink(target))
      throw new AssetProxyError('This link is not a supported Weibo video', 400, 'VIDEO_LINK_NOT_SUPPORTED');
    const url: URL = new URL(target);
    url.protocol = 'https:';
    const response: Response = await fetch(url, {
      signal,
      redirect: 'manual',
      headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://weibo.com/' },
    });
    let location: string | null = response.headers.get('location');
    if (location) await response.body?.cancel();
    else {
      const html: string = await boundedText(response, 64 * 1024);
      location = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["']/iu.exec(html)?.[1] ?? null;
    }
    if (!location) break;
    try {
      target = new URL(location.replace(/&amp;/gu, '&'), url).href;
    } catch {
      break;
    }
    const id: string | undefined = weiboVideoId(target);
    if (id) return id;
  }
  throw new AssetProxyError('This link does not resolve to a Weibo video', 400, 'VIDEO_LINK_NOT_SUPPORTED');
}

export async function resolveWeiboVideo(
  context: Context,
  accountId: string,
  source: string,
  ownerUserId?: string,
): Promise<ResolvedWeiboVideo> {
  const account: Record<string, unknown> | undefined = await context.db.accounts.getAccount(
    accountId,
    ownerUserId,
  );
  if (!account) throw new AssetProxyError('Account not found', 404, 'ACCOUNT_NOT_FOUND');
  if (!weiboVideoId(source) && !isWeiboShortLink(source))
    throw new AssetProxyError('This link is not a supported Weibo video', 400, 'VIDEO_LINK_NOT_SUPPORTED');
  let cookie: string;
  try {
    cookie = cookieHeaderFor(account, new URL('https://weibo.com/'));
  } catch {
    cookie = '';
  }
  if (!cookie)
    throw new AssetProxyError(
      'Saved Weibo login is required to load this video',
      400,
      'VIDEO_COOKIES_REQUIRED',
    );
  if (active >= MAX_CONCURRENT)
    throw new AssetProxyError('Video resolver is busy', 503, 'VIDEO_RESOLVE_BUSY');
  active++;
  try {
    const signal: AbortSignal = AbortSignal.timeout(15_000);
    const id: string = await resolveId(source, signal);
    const endpoint: URL = new URL('https://weibo.com/tv/api/component');
    endpoint.searchParams.set('page', `/tv/show/${id}`);
    const response: Response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        cookie,
        referer: `https://weibo.com/tv/show/${id}`,
        origin: 'https://weibo.com',
        'user-agent': 'Mozilla/5.0',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ data: JSON.stringify({ Component_Play_Playinfo: { oid: id } }) }),
    });
    const text: string = await boundedText(response, MAX_METADATA_BYTES);
    if (!response.ok) throw new AssetProxyError('Video information is unavailable', 502, 'VIDEO_UNAVAILABLE');
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new AssetProxyError('Video information is unavailable', 502, 'VIDEO_UNAVAILABLE');
    }
    if (!isRecord(body) || String(body.code) !== '100000')
      throw new AssetProxyError('Video information is unavailable', 502, 'VIDEO_UNAVAILABLE');
    const data: Record<string, unknown> = isRecord(body) && isRecord(body.data) ? body.data : {};
    const info: Record<string, unknown> = isRecord(data.Component_Play_Playinfo)
      ? data.Component_Play_Playinfo
      : {};
    const urls: Record<string, unknown> = isRecord(info.urls) ? info.urls : {};
    const candidates: [string, unknown][] = Object.entries(urls).sort(
      ([left], [right]) => Number(right.match(/\d+/u)?.[0] ?? 0) - Number(left.match(/\d+/u)?.[0] ?? 0),
    );
    const videoUrl: string | undefined =
      candidates.map(([, value]) => weiboVideoStreamUrl(value)).find(Boolean) ??
      weiboVideoStreamUrl(info.stream_url);
    if (!videoUrl) throw new AssetProxyError('No playable video is available', 502, 'VIDEO_UNAVAILABLE');
    const title: string | undefined = typeof info.title === 'string' ? info.title.slice(0, 200) : undefined;
    const durationSeconds: number | undefined =
      typeof info.duration === 'number' && Number.isFinite(info.duration) && info.duration >= 0
        ? info.duration
        : undefined;
    let thumbnailUrl: string | undefined;
    try {
      const cover: URL = new URL(String(info.cover_image), 'https://weibo.com/');
      if (cover.protocol === 'http:') cover.protocol = 'https:';
      if (
        cover.protocol === 'https:' &&
        !cover.port &&
        !cover.username &&
        !cover.password &&
        cover.hostname.endsWith('.sinaimg.cn')
      )
        thumbnailUrl = cover.href;
    } catch {
      /* optional cover */
    }
    return {
      videoUrl,
      ...(title ? { title } : {}),
      ...(durationSeconds != null ? { durationSeconds } : {}),
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
    };
  } catch (error: unknown) {
    if (error instanceof AssetProxyError) throw error;
    throw new AssetProxyError(
      'Could not load the video. Try again or open it on Weibo.',
      502,
      'VIDEO_UNAVAILABLE',
    );
  } finally {
    active--;
  }
}
