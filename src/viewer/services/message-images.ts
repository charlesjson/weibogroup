import type { ViewerContext } from '../context.js';
import type { MessageImageKey } from '../../http/image-payload.js';
import {
  MAX_ARCHIVE_IMAGE_BYTES,
  sniffImageMediaType,
  imageDigest,
  imageResourceBinding,
} from '../../http/image-payload.js';
import { isRecord } from '../../utils/helpers.js';
import { proxyAsset, AssetProxyError } from './weibo/asset-proxy.js';
import { ApiRequestError } from './api-errors.js';

/** Select only stored picture fields; navigation/payment targets are never image sources. */
export function archivedImageSources(
  asset: Record<string, unknown>,
): Array<{ url: string; preview: boolean }> {
  const sources = new Map<string, { url: string; preview: boolean }>();
  const add = (value: unknown, preview = false): void => {
    if (typeof value === 'string' && value && sources.size < 256) sources.set(value, { url: value, preview });
  };
  const metadata: Record<string, unknown> = isRecord(asset.metadata) ? asset.metadata : {};
  const pictures = (value: unknown, depth = 0): void => {
    if (!isRecord(value) || depth > 3) return;
    if (Array.isArray(value.images)) for (const url of value.images.slice(0, 18)) add(url);
    pictures(value.quotedPost, depth + 1);
  };
  pictures(metadata);
  if (asset.assetType === 'image' || asset.assetType === 'image_pid') {
    add(asset.url);
    if (!sources.size && typeof asset.assetKey === 'string' && /^[A-Za-z0-9]{16,80}$/.test(asset.assetKey))
      add(`https://wx1.sinaimg.cn/large/${asset.assetKey}.jpg`);
  } else if (asset.assetType === 'fid') {
    const name: string = typeof asset.title === 'string' ? asset.title : String(asset.assetKey);
    if (/\.(?:png|jpe?g|webp|gif)(?:$|[?#])/iu.test(name) || !/\.[a-z0-9]{1,8}(?:$|[?#])/iu.test(name)) {
      add(
        `https://upload.api.weibo.com/2/mss/msget?fid=${encodeURIComponent(String(asset.assetKey))}&source=209678993`,
      );
    }
  } else if (
    !sources.size &&
    typeof asset.url === 'string' &&
    /\.(?:png|jpe?g|webp|gif)(?:$|[?#])/iu.test(asset.url)
  )
    add(asset.url);
  if (!sources.size) add(metadata.thumbnailUrl, true);
  return [...sources.values()];
}

/** Narrow the public image capability to raster CDNs and known binary/emoji paths. */
function isArchiveImageSource(value: string): boolean {
  try {
    const url: URL = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.port || url.username || url.password) return false;
    if (url.hostname.endsWith('.sinaimg.cn')) return true;
    if (url.hostname === 'upload.api.weibo.com')
      return /^\/2\/mss\/msget(?:_thumbnail)?$/u.test(url.pathname);
    return (
      url.hostname === 'photo.weibo.com' &&
      /^\/h5\/comment\/compic_id\/[A-Za-z0-9][A-Za-z0-9:_-]{0,255}$/u.test(url.pathname)
    );
  } catch {
    return false;
  }
}

export async function readMessageImage(
  context: ViewerContext,
  ownerUserId: string,
  key: MessageImageKey,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const [asset]: Record<string, unknown>[] = await context.db.messages.getAssetsByKeys([key], ownerUserId);
  if (!asset) throw new ApiRequestError('IMAGE_NOT_FOUND', 'Archived image not found', 404);
  const sources: ReturnType<typeof archivedImageSources> = archivedImageSources(asset);
  const selected: (typeof sources)[number] = sources[key.imageIndex ?? 0];
  if (!selected) throw new ApiRequestError('IMAGE_NOT_FOUND', 'Archived image not found', 404);
  if (!isArchiveImageSource(selected.url))
    throw new ApiRequestError(
      'ASSET_URL_NOT_ALLOWED',
      'Stored image source is not a recognized image endpoint',
      400,
    );
  const result: Awaited<ReturnType<typeof proxyAsset>> = await proxyAsset(
    context,
    key.accountId,
    selected.url,
    {
      ownerUserId,
      maxBytes: MAX_ARCHIVE_IMAGE_BYTES,
      signal,
    },
  );
  signal?.throwIfAborted();
  if (result.status === 404 || result.status === 410)
    throw new ApiRequestError('IMAGE_NOT_FOUND', 'Archived image not found', 404);
  if (result.status !== 200 || result.headers['content-range'])
    throw new ApiRequestError('IMAGE_SOURCE_UNAVAILABLE', 'Image source is unavailable', 502);
  const mediaType: 'image/png' | 'image/gif' | 'image/jpeg' | 'image/webp' | undefined = sniffImageMediaType(
    result.body,
  );
  const declared: string = result.headers['content-type']
    ?.split(';')[0]
    ?.trim()
    .toLowerCase()
    .replace('image/jpg', 'image/jpeg');
  if (!mediaType || (declared && declared !== mediaType && declared !== 'application/octet-stream'))
    throw new ApiRequestError(
      'IMAGE_UNSUPPORTED_FORMAT',
      'Only PNG, JPEG, WebP and GIF images are supported',
      415,
    );
  return {
    data: result.body,
    mediaType,
    imageCount: sources.length,
    preview: selected.preview,
    digest: imageDigest(result.body),
    binding: imageResourceBinding(key),
  };
}
export { AssetProxyError };
