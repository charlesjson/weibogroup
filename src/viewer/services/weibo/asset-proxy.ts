import type { AssetReader } from '../../../weibo/go-session.js';
import type { ChatDatabase } from '../../../db/index.js';
import type { AssetCache } from '../asset-cache.js';
import { isWeiboAssetHost } from '../../../weibo/media-url.js';
import { weiboHttpUserAgent } from '../../../weibo/urls.js';

export interface AssetProxyContext {
  db: Pick<ChatDatabase, 'accounts'>;
  assetCache: AssetCache;
}
import { cookieHeaderFor, requiresWeiboCookie } from './cookies.js';
import {
  MAX_AMR_INPUT_BYTES,
  type AmrTranscodeRunner,
  transcodeAmrToMp3,
  AmrTranscodeError,
} from './amr-transcoder.js';

function isCacheableHost(assetUrl: URL): boolean {
  if (assetUrl.hostname.endsWith('.sinaimg.cn')) return true;
  if (assetUrl.hostname === 'upload.api.weibo.com' && assetUrl.pathname.includes('/mss/msget')) return true;
  return false;
}

function isAllowedAssetHost(assetUrl: URL): boolean {
  return isWeiboAssetHost(assetUrl.hostname);
}

// Keep this validation at the server boundary even though the browser parser
// has the same shape check; client-side classification is never trusted.
const WEIBO_DYNAMIC_EMOJI_PATH_PATTERN: RegExp =
  /^\/h5\/comment\/compic_id\/[A-Za-z0-9][A-Za-z0-9:_-]{0,255}$/u;
const DYNAMIC_EMOJI_IMAGE_PATTERN: RegExp = /<img\b[^>]*\bsrc\s*=\s*(["'])(.*?)\1/iu;
const MAX_DYNAMIC_EMOJI_BYTES: number = 2 * 1024 * 1024;

function isWeiboDynamicEmojiUrl(assetUrl: URL): boolean {
  return (
    (assetUrl.protocol === 'https:' || assetUrl.protocol === 'http:') &&
    assetUrl.hostname === 'photo.weibo.com' &&
    assetUrl.port === '' &&
    assetUrl.username === '' &&
    assetUrl.password === '' &&
    assetUrl.search === '' &&
    assetUrl.hash === '' &&
    WEIBO_DYNAMIC_EMOJI_PATH_PATTERN.test(assetUrl.pathname)
  );
}

/**
 * Older Weibo chat responses commonly serialize Sina CDN images with an
 * `http://` URL even though the same resource is available over HTTPS. Keep
 * the proxy fail-closed (we never make a clear-text upstream request), but
 * normalize this known-host legacy form before validating/fetching it.
 */
function normalizeLegacyAssetProtocol(assetUrl: URL): URL {
  if (assetUrl.protocol === 'http:' && isAllowedAssetHost(assetUrl)) {
    assetUrl.protocol = 'https:';
  }
  return assetUrl;
}

const TRANSIENT_STATUSES: Set<number> = new Set([418, 429, 500, 502, 503, 504]);
const REDIRECT_STATUSES: Set<number> = new Set([301, 302, 303, 307, 308]);
const FETCH_TIMEOUT_MS = 60_000 satisfies number;
const MAX_REDIRECTS = 3 satisfies number;
const MAX_ASSET_BYTES: number = 200 * 1024 * 1024;

export class AssetProxyError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'AssetProxyError';
  }
}

function validateAssetUrl(assetUrl: URL): void {
  if (
    assetUrl.protocol !== 'https:' ||
    assetUrl.port !== '' ||
    assetUrl.username !== '' ||
    assetUrl.password !== '' ||
    !isAllowedAssetHost(assetUrl)
  ) {
    throw new AssetProxyError('Asset URL is not allowed', 400, 'ASSET_URL_NOT_ALLOWED');
  }
}

function extractDynamicEmojiImageUrl(pageUrl: URL, body: Buffer): URL {
  const source: string | undefined = DYNAMIC_EMOJI_IMAGE_PATTERN.exec(body.toString('utf8'))?.[2];
  if (!source) {
    throw new AssetProxyError(
      'Weibo dynamic emoji page does not contain an image',
      502,
      'DYNAMIC_EMOJI_IMAGE_NOT_FOUND',
    );
  }

  let imageUrl: URL;
  try {
    imageUrl = new URL(source, pageUrl);
  } catch {
    throw new AssetProxyError('Weibo dynamic emoji image URL is invalid', 502, 'INVALID_DYNAMIC_EMOJI_IMAGE');
  }
  normalizeLegacyAssetProtocol(imageUrl);
  if (!imageUrl.hostname.endsWith('.sinaimg.cn')) {
    throw new AssetProxyError(
      'Weibo dynamic emoji image URL is not allowed',
      502,
      'INVALID_DYNAMIC_EMOJI_IMAGE',
    );
  }
  validateAssetUrl(imageUrl);
  return imageUrl;
}

function isHtmlResponse(response: Response): boolean {
  const contentType: string = (response.headers.get('content-type') || '')
    .split(';', 1)[0]!
    .trim()
    .toLowerCase();
  return contentType === 'text/html' || contentType === 'application/xhtml+xml';
}

function parseAssetUrl(rawUrl: string): URL {
  let assetUrl: URL;
  try {
    assetUrl = new URL(rawUrl);
  } catch {
    throw new AssetProxyError('Asset URL is invalid', 400, 'INVALID_ASSET_URL');
  }
  normalizeLegacyAssetProtocol(assetUrl);
  validateAssetUrl(assetUrl);
  return assetUrl;
}

// Bounded-concurrency gate for the complete upstream operation, including body
// buffering. A handed-over slot remains counted, so timeouts cannot make the
// active counter drift.
const MAX_CONCURRENT_FETCHES = 10 satisfies number;
const FETCH_SLOT_TIMEOUT_MS = 30_000 satisfies number;

interface FetchWaiter {
  settled: boolean;
  timeout: ReturnType<typeof setTimeout>;
  resolve(): void;
  reject(err: Error): void;
}

let activeFetches: number = 0;
const fetchWaiters: FetchWaiter[] = [];

async function acquireFetchSlot(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (activeFetches < MAX_CONCURRENT_FETCHES) {
    activeFetches += 1;
    return;
  }
  await new Promise<void>((resolve, reject: (reason?: unknown) => void) => {
    const cleanup = (): void => {
      clearTimeout(waiter.timeout);
      signal?.removeEventListener('abort', abort);
    };
    const waiter: FetchWaiter = {
      settled: false,
      timeout: undefined as unknown as ReturnType<typeof setTimeout>,
      resolve: () => {
        cleanup();
        resolve();
      },
      reject: (error) => {
        cleanup();
        reject(error);
      },
    };
    const remove = (error: Error): void => {
      if (waiter.settled) return;
      waiter.settled = true;
      const index: number = fetchWaiters.indexOf(waiter);
      if (index >= 0) fetchWaiters.splice(index, 1);
      waiter.reject(error);
    };
    const abort = (): void =>
      remove(signal?.reason instanceof Error ? signal.reason : new Error('Asset request cancelled'));
    waiter.timeout = setTimeout(
      () => remove(new Error('Fetch slot acquisition timed out')),
      FETCH_SLOT_TIMEOUT_MS,
    );
    fetchWaiters.push(waiter);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

function releaseFetchSlot(): void {
  while (fetchWaiters.length > 0) {
    const next: FetchWaiter | undefined = fetchWaiters.shift();
    if (!next || next.settled) continue;
    next.settled = true;
    clearTimeout(next.timeout);
    next.resolve();
    return;
  }
  activeFetches -= 1;
}

async function readBoundedBody(response: Response, maxBytes = MAX_ASSET_BYTES): Promise<Buffer> {
  const contentLength: string | null = response.headers.get('content-length');
  if (contentLength !== null) {
    const declaredSize: number = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new AssetProxyError('Upstream asset exceeds the size limit', 413, 'ASSET_TOO_LARGE');
    }
  }
  if (!response.body) return Buffer.alloc(0);

  const chunks: Buffer[] = [];
  let totalBytes: number = 0;
  const reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> = response.body.getReader();
  try {
    while (true) {
      const { done, value }: ReadableStreamReadResult<Uint8Array<ArrayBuffer>> = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new AssetProxyError('Upstream asset exceeds the size limit', 413, 'ASSET_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes);
}

async function fetchWithRetries(
  assetUrl: URL,
  headers: Record<string, string>,
  signal: AbortSignal,
  collectorRequest?: () => Promise<Response>,
): Promise<Response> {
  for (let attempt: number = 0; ; attempt += 1) {
    const response: Response = collectorRequest
      ? await collectorRequest()
      : await fetch(assetUrl, { headers, redirect: 'manual', signal });
    signal.throwIfAborted();
    if (attempt >= 2 || response.ok || !TRANSIENT_STATUSES.has(response.status)) return response;
    await response.body?.cancel().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
  }
}

interface BufferedUpstream {
  response: Response;
  body: Buffer;
}

async function fetchUpstreamAsset(
  initialUrl: URL,
  headersForUrl: (url: URL) => Record<string, string>,
  maxBytes = MAX_ASSET_BYTES,
  signal?: AbortSignal,
  readAsset?: AssetReader,
  refresh?: boolean,
): Promise<BufferedUpstream> {
  try {
    await acquireFetchSlot(signal);
  } catch {
    signal?.throwIfAborted();
    throw new AssetProxyError('Asset proxy is busy', 503, 'ASSET_PROXY_BUSY');
  }

  const controller: AbortController = new AbortController();
  const abort = (): void => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) controller.abort();
  const timeout: ReturnType<typeof setTimeout> = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    let assetUrl: URL = initialUrl;
    for (let redirects: number = 0; ; redirects += 1) {
      const response: Response = await fetchWithRetries(
        assetUrl,
        readAsset ? {} : headersForUrl(assetUrl),
        controller.signal,
        readAsset ? () => readAsset(assetUrl, maxBytes, refresh, FETCH_TIMEOUT_MS) : undefined,
      );
      if (!REDIRECT_STATUSES.has(response.status)) {
        return { response, body: await readBoundedBody(response, maxBytes) };
      }

      const location: string | null = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (!location) {
        throw new AssetProxyError('Upstream redirect has no Location header', 502, 'INVALID_ASSET_REDIRECT');
      }
      if (redirects >= MAX_REDIRECTS) {
        throw new AssetProxyError('Upstream redirected too many times', 502, 'TOO_MANY_ASSET_REDIRECTS');
      }
      let redirectedUrl: URL;
      try {
        redirectedUrl = new URL(location, assetUrl);
      } catch {
        throw new AssetProxyError('Upstream redirect URL is invalid', 502, 'INVALID_ASSET_REDIRECT');
      }
      normalizeLegacyAssetProtocol(redirectedUrl);
      validateAssetUrl(redirectedUrl);
      assetUrl = redirectedUrl;
    }
  } catch (error: unknown) {
    if (error instanceof AssetProxyError) throw error;
    if (controller.signal.aborted) {
      throw new AssetProxyError('Upstream asset request timed out', 504, 'ASSET_FETCH_TIMEOUT');
    }
    throw new AssetProxyError('Upstream asset request failed', 502, 'ASSET_FETCH_FAILED');
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
    releaseFetchSlot();
  }
}

function hasAmrExtension(value: string | null | undefined): boolean {
  return Boolean(value && /\.amr(?:$|[?#])/iu.test(value));
}

function isAmrAssetUrl(assetUrl: URL, sourceFilename?: string): boolean {
  if (hasAmrExtension(assetUrl.pathname) || hasAmrExtension(sourceFilename)) return true;
  // FID-backed voice assets carry their original filename in the fid query
  // value even though the msget endpoint itself has no file extension.
  return hasAmrExtension(assetUrl.searchParams.get('fid'));
}

export interface ProxyAssetOptions {
  readAsset?: AssetReader;
  permanentCache?: boolean;
  awaitCacheWrite?: boolean;
  refresh?: boolean;
  signal?: AbortSignal;
  maxBytes?: number;
  ownerUserId?: string;
  rangeHeader?: string;
  transcode?: 'mp3';
  sourceFilename?: string;
  transcodeRunner?: AmrTranscodeRunner;
}

function mapTranscodeError(error: unknown): AssetProxyError {
  if (!(error instanceof AmrTranscodeError)) {
    return new AssetProxyError('AMR audio conversion failed', 502, 'ASSET_TRANSCODE_FAILED');
  }
  switch (error.code) {
    case 'AMR_INPUT_TOO_LARGE':
      return new AssetProxyError('AMR audio exceeds the size limit', 413, 'ASSET_TOO_LARGE');
    case 'AMR_INVALID_INPUT':
      return new AssetProxyError('Asset is not an AMR audio file', 415, 'ASSET_TRANSCODE_UNSUPPORTED');
    case 'AMR_OUTPUT_TOO_LARGE':
      return new AssetProxyError('Converted audio exceeds the size limit', 413, 'ASSET_TRANSCODE_TOO_LARGE');
    case 'AMR_TRANSCODE_BUSY':
      return new AssetProxyError('Asset proxy is busy', 503, 'ASSET_PROXY_BUSY');
    case 'AMR_TRANSCODE_TIMEOUT':
      return new AssetProxyError('AMR audio conversion timed out', 504, 'ASSET_TRANSCODE_TIMEOUT');
    case 'AMR_TRANSCODE_FAILED':
      return new AssetProxyError('AMR audio conversion failed', 502, 'ASSET_TRANSCODE_FAILED');
  }
}

/**
 * Proxy a Weibo image/asset through the viewer, attaching account cookies and
 * enforcing URL, redirect, timeout, concurrency and response-size boundaries.
 */
export async function proxyAsset(
  context: AssetProxyContext,
  accountId: string,
  rawUrl: string,
  options: ProxyAssetOptions = {},
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const { ownerUserId, rangeHeader, transcode, sourceFilename, refresh }: ProxyAssetOptions = options;
  options.signal?.throwIfAborted();
  const maxBytes: number = Math.min(MAX_ASSET_BYTES, options.maxBytes ?? MAX_ASSET_BYTES);
  const account: Record<string, unknown> | undefined = await context.db.accounts.getAccount(
    accountId,
    ownerUserId,
  );
  if (!account) throw new AssetProxyError('Account not found', 404, 'ACCOUNT_NOT_FOUND');

  if (transcode !== undefined && transcode !== 'mp3') {
    throw new AssetProxyError('Asset transcode option is not allowed', 400, 'ASSET_TRANSCODE_NOT_ALLOWED');
  }
  const assetUrl: URL = parseAssetUrl(rawUrl);
  const wantsMp3: boolean = transcode === 'mp3';
  const isPersistentAvatar: boolean | undefined =
    options.permanentCache &&
    (assetUrl.hostname.endsWith('.sinaimg.cn') || assetUrl.hostname.endsWith('.weibo.com'));
  if (wantsMp3 && !isAmrAssetUrl(assetUrl, sourceFilename)) {
    throw new AssetProxyError('Only AMR audio may be transcoded', 400, 'ASSET_TRANSCODE_NOT_ALLOWED');
  }
  const cacheable: boolean | undefined = !wantsMp3 && (isCacheableHost(assetUrl) || isPersistentAvatar);
  if (cacheable && !refresh) {
    const cached: Awaited<ReturnType<typeof context.assetCache.get>> = await context.assetCache.get(
      rawUrl,
      accountId,
    );
    if (cached) {
      if (cached.data.byteLength > maxBytes)
        throw new AssetProxyError('Asset exceeds export size limit', 413, 'ASSET_TOO_LARGE');
      if (isPersistentAvatar && cached.expiresAt !== null) {
        const promotion: Promise<void> = context.assetCache.set(
          rawUrl,
          accountId,
          { contentType: cached.contentType, data: cached.data },
          { permanent: true },
        );
        if (options.awaitCacheWrite) await promotion;
        else void promotion.catch(() => undefined);
      }
      return {
        status: 200,
        headers: { 'content-type': cached.contentType, 'cache-control': 'private, max-age=3600' },
        body: cached.data,
      };
    }
  }

  if (assetUrl.hostname === 'upload.api.weibo.com' && assetUrl.pathname.includes('/msget_thumbnail')) {
    assetUrl.pathname = assetUrl.pathname.replace('/msget_thumbnail', '/msget');
  }
  if (assetUrl.hostname === 'upload.api.weibo.com' && assetUrl.pathname.includes('/mss/msget')) {
    if (!assetUrl.searchParams.has('source')) assetUrl.searchParams.set('source', '209678993');
    if (!assetUrl.searchParams.has('imageType')) assetUrl.searchParams.set('imageType', 'origin');
    assetUrl.searchParams.delete('high');
    assetUrl.searchParams.delete('width');
    assetUrl.searchParams.delete('size');
  }

  const headersForUrl = (requestUrl: URL): Record<string, string> => {
    const cookie: string = cookieHeaderFor(account, requestUrl);
    if (requiresWeiboCookie(requestUrl) && !cookie) {
      throw new AssetProxyError(
        'No saved Weibo cookies for this account. Run collector after logging in.',
        400,
        'ASSET_COOKIES_REQUIRED',
      );
    }
    return {
      ...(cookie ? { cookie } : {}),
      referer: 'https://api.weibo.com/chat',
      origin: 'https://api.weibo.com',
      'user-agent': weiboHttpUserAgent(),
      accept: '*/*',
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      'sec-fetch-mode': 'no-cors',
      'sec-fetch-site': 'same-site',
      ...(!wantsMp3 && rangeHeader ? { range: rangeHeader } : {}),
      ...(refresh ? { 'cache-control': 'no-cache', pragma: 'no-cache' } : {}),
    };
  };

  let upstream: BufferedUpstream = await fetchUpstreamAsset(
    assetUrl,
    headersForUrl,
    isWeiboDynamicEmojiUrl(assetUrl) ? MAX_DYNAMIC_EMOJI_BYTES : wantsMp3 ? MAX_AMR_INPUT_BYTES : maxBytes,
    options.signal,
    options.readAsset,
    refresh,
  );
  // The H5 compic endpoint is an HTML wrapper around the actual animated GIF.
  // Resolve only this known shape and only to Sina's image CDN; arbitrary HTML
  // pages and arbitrary image URLs remain ordinary proxy responses/errors.
  if (isWeiboDynamicEmojiUrl(assetUrl) && upstream.response.ok && isHtmlResponse(upstream.response)) {
    const imageUrl: URL = extractDynamicEmojiImageUrl(assetUrl, upstream.body);
    upstream = await fetchUpstreamAsset(
      imageUrl,
      headersForUrl,
      Math.min(maxBytes, MAX_DYNAMIC_EMOJI_BYTES),
      options.signal,
      options.readAsset,
      refresh,
    );
  }

  const contentType: string = upstream.response.headers.get('content-type') || 'application/octet-stream';
  const isImage: boolean = contentType.startsWith('image/');
  const body: Buffer<ArrayBufferLike> = upstream.body;
  const contentRange: string | null = upstream.response.headers.get('content-range');
  // Some upstream CDNs (e.g. Weibo msget) return 200 with a content-range
  // header for range requests instead of the standard 206. Treat any response
  // that carries a content-range as partial so the browser <video> element
  // can seek correctly.
  const isPartial: boolean = upstream.response.status === 206 || Boolean(contentRange);

  if (!upstream.response.ok && !isPartial) {
    const expired: boolean = /20345|does ?not exist/i.test(body.toString('utf8').slice(0, 300));
    return {
      status: expired ? 404 : upstream.response.status,
      headers: { 'content-type': contentType, 'cache-control': 'no-store' },
      body,
    };
  }

  if (wantsMp3) {
    if (upstream.response.status !== 200 || contentRange) {
      throw new AssetProxyError(
        'AMR source did not return a complete response',
        502,
        'ASSET_TRANSCODE_SOURCE_PARTIAL',
      );
    }
    let body: Buffer;
    try {
      body = await transcodeAmrToMp3(upstream.body, { runner: options.transcodeRunner });
    } catch (error: unknown) {
      throw mapTranscodeError(error);
    }
    return {
      status: 200,
      headers: { 'content-type': 'audio/mpeg', 'cache-control': 'no-store' },
      body,
    };
  }

  if (cacheable && isImage && !isPartial) {
    const cacheWrite: Promise<void> = context.assetCache.set(
      rawUrl,
      accountId,
      { contentType, data: body },
      { permanent: isPersistentAvatar },
    );
    if (options.awaitCacheWrite) await cacheWrite;
    else void cacheWrite.catch(() => undefined);
  }

  const headers: Record<string, string> = {
    'content-type': contentType,
    'cache-control': isImage && !refresh ? 'private, max-age=3600' : 'no-store',
    'accept-ranges': 'bytes',
  };
  if (contentRange) headers['content-range'] = contentRange;

  return {
    status: isPartial ? 206 : 200,
    headers,
    body,
  };
}
