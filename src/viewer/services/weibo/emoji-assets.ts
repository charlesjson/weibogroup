import type { AssetReader } from '../../../weibo/go-session.js';
import type { StoredWeiboEmojiAsset } from '../../../db/types.js';
import { normalizeWeiboEmojiFilename, weiboEmojiAssetUrl } from '../../../weibo/emoji.js';
import { rootLogger } from '../../../logger.js';
import type { Logger } from 'pino';

const log: Logger<never, boolean> = rootLogger.child({ module: 'weibo-emoji-assets' });
const MAX_EMOJI_BYTES: number = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000 satisfies number;
const PREFETCH_CONCURRENCY = 4 satisfies number;
const ALLOWED_CONTENT_TYPES: Set<string> = new Set(['image/png', 'image/gif']);

export class WeiboEmojiAssetError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'WeiboEmojiAssetError';
  }
}

export interface EmojiAssetStore {
  get(filename: string): Promise<StoredWeiboEmojiAsset | undefined>;
  upsert(asset: StoredWeiboEmojiAsset): Promise<void>;
}

export interface ServedWeiboEmoji {
  filename: string;
  contentType: 'image/png' | 'image/gif';
  data: Buffer;
}

// Avoid duplicate upstream requests when a message page contains the same
// newly discovered token in several rows or several browser tabs request it
// at once. The map is scoped by repository instance so tests and databases do
// not share an in-flight result.
const inFlightByStore = new WeakMap<object, Map<string, Promise<ServedWeiboEmoji>>>();

function storeInFlight(store: EmojiAssetStore): Map<string, Promise<ServedWeiboEmoji>> {
  let inFlight: Map<string, Promise<ServedWeiboEmoji>> | undefined = inFlightByStore.get(store);
  if (!inFlight) {
    inFlight = new Map();
    inFlightByStore.set(store, inFlight);
  }
  return inFlight;
}

function contentTypeFor(filename: string, response: Response): ServedWeiboEmoji['contentType'] {
  const header: string = (response.headers.get('content-type') || '').split(';', 1)[0]!.trim().toLowerCase();
  if (ALLOWED_CONTENT_TYPES.has(header)) return header as ServedWeiboEmoji['contentType'];
  // A few Sina CDN responses omit content-type. The filename grammar only
  // permits these two formats, so infer the type rather than serving an HTML
  // error page as an image.
  const inferred: 'image/png' | 'image/gif' = filename.toLowerCase().endsWith('.gif')
    ? 'image/gif'
    : 'image/png';
  if (!header || header === 'application/octet-stream') return inferred;
  throw new WeiboEmojiAssetError(
    'Upstream returned an unsupported emoji type',
    502,
    'EMOJI_TYPE_NOT_ALLOWED',
  );
}

async function readEmojiBody(response: Response): Promise<Buffer> {
  const contentLength: string | null = response.headers.get('content-length');
  const declaredBytes: number = contentLength === null ? NaN : Number.parseInt(contentLength, 10);
  if (Number.isFinite(declaredBytes) && declaredBytes > MAX_EMOJI_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new WeiboEmojiAssetError('Upstream emoji exceeds the size limit', 413, 'EMOJI_TOO_LARGE');
  }
  if (!response.body) {
    throw new WeiboEmojiAssetError('Upstream returned an empty emoji', 502, 'EMPTY_EMOJI');
  }
  const chunks: Buffer[] = [];
  let totalBytes: number = 0;
  const reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> = response.body.getReader();
  try {
    while (true) {
      const { done, value }: ReadableStreamReadResult<Uint8Array<ArrayBuffer>> = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_EMOJI_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new WeiboEmojiAssetError('Upstream emoji exceeds the size limit', 413, 'EMOJI_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  if (totalBytes === 0) {
    throw new WeiboEmojiAssetError('Upstream returned an empty emoji', 502, 'EMPTY_EMOJI');
  }
  return Buffer.concat(chunks, totalBytes);
}

async function fetchAndStore(
  store: EmojiAssetStore,
  filename: string,
  readAsset?: AssetReader,
): Promise<ServedWeiboEmoji> {
  const cached: StoredWeiboEmojiAsset | undefined = await store.get(filename);
  if (cached) {
    return { filename: cached.filename, contentType: cached.contentType, data: cached.data };
  }

  const sourceUrl: URL = weiboEmojiAssetUrl(filename);
  const controller: AbortController = new AbortController();
  const timeout: ReturnType<typeof setTimeout> = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let response: Response;
  try {
    response = readAsset
      ? await readAsset(sourceUrl, MAX_EMOJI_BYTES, false, FETCH_TIMEOUT_MS)
      : await fetch(sourceUrl, {
          redirect: 'error',
          headers: {
            accept: 'image/png,image/gif;q=0.9,*/*;q=0.1',
            referer: 'https://weibo.com/',
            'user-agent': 'weibogroup-emoji-fetcher',
          },
          signal: controller.signal,
        });
  } catch {
    if (controller.signal.aborted) {
      throw new WeiboEmojiAssetError('Emoji CDN request timed out', 504, 'EMOJI_FETCH_TIMEOUT');
    }
    throw new WeiboEmojiAssetError('Emoji CDN request failed', 502, 'EMOJI_FETCH_FAILED');
  } finally {
    clearTimeout(timeout);
  }

  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel().catch(() => undefined);
    throw new WeiboEmojiAssetError('Emoji was not found on the Weibo CDN', 404, 'EMOJI_NOT_FOUND');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new WeiboEmojiAssetError(`Emoji CDN returned HTTP ${response.status}`, 502, 'EMOJI_FETCH_FAILED');
  }

  const contentType: 'image/png' | 'image/gif' = contentTypeFor(filename, response);
  const data: Buffer<ArrayBufferLike> = await readEmojiBody(response);
  await store.upsert({ filename, sourceUrl: sourceUrl.href, contentType, data });
  return { filename, contentType, data };
}

/** Fetch an emoji once and persist its bytes for all future renders. */
export function getOrFetchWeiboEmoji(
  store: EmojiAssetStore,
  filename: string,
  readAsset?: AssetReader,
): Promise<ServedWeiboEmoji> {
  const normalized: string | undefined = normalizeWeiboEmojiFilename(filename);
  if (!normalized) {
    return Promise.reject(
      new WeiboEmojiAssetError('Emoji filename is invalid', 400, 'INVALID_EMOJI_FILENAME'),
    );
  }

  const inFlight: Map<string, Promise<ServedWeiboEmoji>> = storeInFlight(store);
  const existing: Promise<ServedWeiboEmoji> | undefined = inFlight.get(normalized);
  if (existing) return existing;

  const pending: Promise<ServedWeiboEmoji> = fetchAndStore(store, normalized, readAsset).finally(() => {
    if (inFlight.get(normalized) === pending) inFlight.delete(normalized);
  });
  inFlight.set(normalized, pending);
  return pending;
}

/** Best-effort background capture used by the collector after message writes. */
export async function prefetchWeiboEmojiAssets(
  store: EmojiAssetStore,
  filenames: Iterable<string>,
  readAsset?: AssetReader,
): Promise<void> {
  const unique: string[] = [...new Set(filenames)];
  if (unique.length === 0) return;
  const queue: [number, string][] = [...unique.entries()];
  const worker = async (): Promise<void> => {
    while (queue.length > 0) {
      const item: [number, string] | undefined = queue.shift();
      if (!item) return;
      const [index, filename]: [number, string] = item;
      try {
        await getOrFetchWeiboEmoji(store, filename, readAsset);
      } catch (error: unknown) {
        log.warn(
          { filename: unique[index], err: error instanceof Error ? error.message : String(error) },
          'legacy Weibo emoji capture failed',
        );
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PREFETCH_CONCURRENCY, queue.length) }, worker));
}
