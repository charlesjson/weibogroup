import type { Asset, Message, WeiboAuthor, WeiboPost } from '../types';
import { canonicalMediaUrl } from './assets';

export interface WeiboRepostLine {
  sender: string | null;
  text: string;
}

export interface WeiboShare {
  url: string;
  author: string | null;
  authorUrl: string | null;
  authorAvatarUrl?: string;
  truncated?: boolean;
  texts: string[];
  quotes: Array<{
    text: string;
    url: string | null;
    author?: WeiboAuthor;
    images?: Asset[];
    truncated?: boolean;
    depth?: number;
  }>;
  images: Asset[];
  links: string[];
}

function postMedia(
  post: Pick<WeiboPost, 'images' | 'videoUrl' | 'videoPageUrl' | 'thumbnailUrl'>,
  source: Asset,
): Asset[] {
  return [
    ...(post.images ?? []).map((url) => ({
      ...source,
      assetType: 'image',
      assetKey: url,
      url,
      title: null,
      metadata: undefined,
    })),
    ...(post.videoUrl || post.videoPageUrl
      ? [
          {
            ...source,
            assetType: 'video',
            assetKey: post.videoUrl || post.videoPageUrl!,
            url: post.videoUrl ?? null,
            title: null,
            metadata: { thumbnailUrl: post.thumbnailUrl, videoPageUrl: post.videoPageUrl },
          },
        ]
      : []),
  ];
}

/** Structured status metadata assigns each quote and picture to its own post. */
function structuredShares(
  statuses: Asset[],
  assets: Asset[],
  content: string,
): { share: WeiboShare; shares: WeiboShare[]; assets: Asset[]; hideContent: boolean } {
  const consumed = new Set<Asset>(statuses);
  const usedUrls = new Set<string>();
  const usedCanonicalMedia = new Set<string>();
  const usedPostUrls = new Set<string>();
  const trackMediaUrl = (value: string | null | undefined): void => {
    if (!value) return;
    usedUrls.add(value);
    const canon: string = canonicalMediaUrl(value);
    if (canon) usedCanonicalMedia.add(canon);
  };
  const shares: WeiboShare[] = statuses.map((status) => {
    const metadata: typeof status.metadata = status.metadata;
    const statusUrl: string = metadata?.targetUrl || status.url!;
    const url: string = statuses.length === 1 && permalink(content) ? content : statusUrl;
    usedPostUrls.add(url);
    usedPostUrls.add(statusUrl);
    for (const asset of assets) {
      if (
        asset === status ||
        (asset.metadata?.kind === 'post' &&
          permalink(asset.metadata.targetUrl || asset.url) === permalink(statusUrl))
      ) {
        if (asset.url) usedPostUrls.add(asset.url);
        for (const alias of asset.metadata?.urlAliases ?? []) usedPostUrls.add(alias);
      }
    }
    const images: Asset[] = postMedia(metadata ?? {}, status);
    images.forEach((image) => trackMediaUrl(image.url));
    trackMediaUrl(metadata?.thumbnailUrl);
    trackMediaUrl(metadata?.videoUrl);
    trackMediaUrl(metadata?.videoPageUrl);
    const quotes: WeiboShare['quotes'] = [];
    const forwards: Asset[] = assets.filter(
      (asset) => asset !== status && asset.assetType === 'forward' && asset.metadata?.kind === 'post',
    );
    const original: Asset | undefined =
      statuses.length === 1 && forwards.length === 1 ? forwards[0] : undefined;
    let quote: WeiboPost | undefined =
      metadata?.quotedPost ??
      (original
        ? {
            ...original.metadata,
            text: original.metadata?.text || original.title || '',
            url: original.url ?? undefined,
          }
        : undefined);
    for (let depth: number = 0; quote && depth < 4; depth++, quote = quote.quotedPost) {
      const media: Asset[] = postMedia(quote, status);
      media.forEach((image) => trackMediaUrl(image.url));
      trackMediaUrl(quote.thumbnailUrl);
      trackMediaUrl(quote.videoUrl);
      trackMediaUrl(quote.videoPageUrl);
      if (quote.url) usedPostUrls.add(quote.url);
      quotes.push({
        text: quote.text,
        url: quote.url ?? null,
        author: quote.author,
        images: media,
        truncated: quote.truncated,
        depth,
      });
    }
    return {
      url,
      author: metadata?.author?.name ?? null,
      authorUrl: metadata?.author?.url ?? null,
      authorAvatarUrl: metadata?.author?.avatarUrl,
      truncated: metadata?.truncated,
      texts: [metadata?.text || visibleTitle(status)].filter(Boolean),
      quotes,
      images,
      links: [],
    };
  });
  for (const asset of assets) {
    if (asset.url && (usedUrls.has(asset.url) || usedPostUrls.has(asset.url))) consumed.add(asset);
    if (asset.url && ['video', 'audio', 'image'].includes(asset.assetType)) {
      const canon: string = canonicalMediaUrl(asset.url);
      if (canon && usedCanonicalMedia.has(canon)) consumed.add(asset);
    }
    if (
      asset.metadata?.kind === 'post' &&
      asset.metadata.targetUrl &&
      usedPostUrls.has(asset.metadata.targetUrl)
    )
      consumed.add(asset);
    if (asset.assetType === 'forward' && asset.url && usedPostUrls.has(asset.url)) consumed.add(asset);
    if (shares.length === 1 && authorProfile(asset) && visibleTitle(asset) === shares[0].author)
      consumed.add(asset);
  }
  return {
    share: shares[0],
    shares,
    assets: assets.filter((asset) => !consumed.has(asset)),
    hideContent: statuses.length === 1 && (Boolean(permalink(content)) || usedPostUrls.has(content)),
  };
}

/** Only status permalinks qualify; profile pages and ordinary links stay as-is. */
function permalink(value: string | null | undefined): string | null {
  try {
    const url: URL = new URL(value ?? '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    const host: string = url.hostname.replace(/^www\./u, '');
    const isStatus: boolean =
      host === 'weibo.com'
        ? /^\/(?:\d+\/[A-Za-z0-9]+|detail\/[A-Za-z0-9]+)\/?$/u.test(url.pathname)
        : ['m.weibo.cn', 'weibo.cn'].includes(host) &&
          /^\/(?:status|detail)\/[A-Za-z0-9]+\/?$/u.test(url.pathname);
    return isStatus ? `${host}${url.pathname.replace(/\/$/u, '')}` : null;
  } catch {
    return null;
  }
}

function imageUrl(asset: Asset): boolean {
  if (!asset.url) return false;
  try {
    const url: URL = new URL(asset.url);
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      (asset.assetType === 'image' ||
        (['url', 'scheme'].includes(asset.assetType) &&
          (/\.(?:gif|png|jpe?g|webp)$/iu.test(url.pathname) || url.hostname.endsWith('.sinaimg.cn'))))
    );
  } catch {
    return false;
  }
}

function visibleTitle(asset: Asset): string {
  const title: string = asset.title?.trim().replace(/[\s\u200b]+$/u, '') ?? '';
  return title && title !== asset.url && !['card', 'forwarded message'].includes(title) ? title : '';
}

function authorProfile(asset: Asset): boolean {
  if (!['url', 'scheme'].includes(asset.assetType) || !visibleTitle(asset)) return false;
  try {
    const url: URL = new URL(asset.url ?? '');
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.port &&
      url.hostname === 'blog.sina.com.cn' &&
      /^\/u\/\d+\/?$/u.test(url.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * A linked status is stored as several flat assets. Reassemble a single share
 * without requiring raw JSON. Structured metadata assigns media to each post;
 * ambiguous legacy media stays outside the status cards.
 */
export function presentWeiboShare(message: Pick<Message, 'content' | 'assets'>): {
  share: WeiboShare | null;
  shares?: WeiboShare[];
  assets: Asset[];
  hideContent: boolean;
} {
  const assets: Asset[] = message.assets ?? [];
  const fallback: { share: null; assets: Asset[]; hideContent: boolean } = {
    share: null,
    assets,
    hideContent: false,
  };
  if (assets.length === 0) return fallback;
  // Historical synthetic red/card rows may carry a real post. Metadata is
  // authoritative, while storage keys stay stable for batched asset hydration.
  const postsByUrl = new Map<string, Asset>();
  for (const asset of assets) {
    const url: string | null = asset.metadata?.targetUrl || asset.url;
    const key: string | null = permalink(url);
    if (
      !key ||
      !(
        asset.assetType === 'weibo_status' ||
        (asset.assetType !== 'forward' && asset.metadata?.kind === 'post')
      )
    )
      continue;
    const existing: Asset | undefined = postsByUrl.get(key);
    // Keep first-seen post order, but prefer structured data and saved full
    // text over legacy titles or truncated summaries for the same identity.
    const richer: boolean =
      asset.metadata?.kind === 'post' &&
      (existing?.metadata?.kind !== 'post' ||
        (existing.metadata.truncated === true &&
          asset.metadata.truncated !== true &&
          Boolean(asset.metadata.text?.trim())));
    if (!existing || richer) postsByUrl.set(key, asset);
  }
  const statuses: Asset[] = [...postsByUrl.values()];
  if (!statuses.length)
    statuses.push(
      ...assets.filter(
        (asset) => asset.assetType === 'forward' && asset.metadata?.kind === 'post' && permalink(asset.url),
      ),
    );
  const content: string = message.content?.trim() ?? '';
  const contentPermalink: string | null = permalink(content);
  const cards: Asset[] = assets.filter(
    (asset) => ['card', 'forward'].includes(asset.assetType) && visibleTitle(asset),
  );
  if (statuses.length && (statuses.length > 1 || statuses.some((asset) => asset.metadata?.kind === 'post')))
    return structuredShares(statuses, assets, content);
  if (!statuses.length && (!contentPermalink || cards.length !== 1)) return fallback;

  const status: Asset = statuses[0];
  // A sole URL in the message envelope is the human-facing permalink; the
  // normalizer also emits /detail/<mid> for the same linked status.
  const sourceUrl: string | null = contentPermalink ? content : status?.url;
  if (!sourceUrl) return fallback;
  const sourceKey: string | null = permalink(sourceUrl);
  const statusKey: string | null = permalink(status?.url);
  const consumed = new Set<Asset>();
  const texts = new Set<string>();
  const quotes = new Map<string, { text: string; url: string | null }>();
  const images = new Map<string, Asset>();
  const links = new Map<string, string>();
  let author: string | null = null;
  let authorUrl: string | null = null;

  for (const asset of assets) {
    if (imageUrl(asset)) {
      consumed.add(asset);
      images.set(asset.url!, asset);
      continue;
    }
    const key: string | null = permalink(asset.url);
    const isAlias: boolean = key !== null && (key === sourceKey || key === statusKey);
    if (!author && authorProfile(asset)) {
      consumed.add(asset);
      author = visibleTitle(asset);
      authorUrl = asset.url;
      continue;
    }
    if (
      asset !== status &&
      !cards.includes(asset) &&
      !(isAlias && ['url', 'scheme', 'content_url'].includes(asset.assetType))
    )
      continue;
    consumed.add(asset);
    const title: string = visibleTitle(asset);
    // A nested forward/card is the quoted source, not another paragraph of
    // the outer status. Asset storage order is unrelated to reading order.
    if (status && cards.includes(asset) && !isAlias && title !== visibleTitle(status)) {
      const url: string | null = asset.url && /^https?:\/\//iu.test(asset.url) ? asset.url : null;
      quotes.set(`${url ?? ''}\0${title}`, { text: title, url });
      continue;
    }
    if (title && title !== author) {
      // The URL object often carries the post's author as its link label.
      if (
        isAlias &&
        ['url', 'scheme'].includes(asset.assetType) &&
        !author &&
        title.length <= 40 &&
        !/[\r\n:：/。！？!?]/u.test(title)
      )
        author = title;
      else texts.add(title);
    }
    if (asset.url && !isAlias && /^https?:\/\//iu.test(asset.url)) {
      links.set(permalink(asset.url) ?? asset.url, asset.url);
    }
  }

  return {
    share: {
      url: sourceUrl,
      author,
      authorUrl,
      texts: [...texts],
      quotes: [...quotes.values()],
      images: [...images.values()],
      links: [...links.values()].filter((link) => ![...texts].some((text) => text.includes(link))),
    },
    assets: assets.filter((asset) => !consumed.has(asset)),
    hideContent: Boolean(contentPermalink),
  };
}

/** Break the familiar //@name: chain into readable rows, keeping every body. */
export function splitWeiboReposts(value: string): WeiboRepostLine[] {
  const lines: WeiboRepostLine[] = [];
  let cursor: number = 0;
  let sender: string | null = null;
  for (const match of value.matchAll(/\/\/@([^:：\r\n]{1,80})[:：]/gu)) {
    const text: string = value.slice(cursor, match.index).trim();
    if (text || sender) lines.push({ sender, text });
    sender = match[1];
    cursor = match.index + match[0].length;
  }
  const text: string = value.slice(cursor).trim();
  if (text || sender) lines.push({ sender, text });
  return lines;
}
