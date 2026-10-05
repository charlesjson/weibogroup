import type { Asset, Message } from '../types';

export interface WeiboRepostLine {
  sender: string | null;
  text: string;
}

export interface WeiboShare {
  url: string;
  author: string | null;
  authorUrl: string | null;
  texts: string[];
  quotes: Array<{ text: string; url: string | null }>;
  images: Asset[];
  links: string[];
}

/** Only status permalinks qualify; profile pages and ordinary links stay as-is. */
function permalink(value: string | null | undefined): string | null {
  try {
    const url = new URL(value ?? '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    const host = url.hostname.replace(/^www\./u, '');
    const isStatus = host === 'weibo.com'
      ? /^\/(?:\d+\/[A-Za-z0-9]+|detail\/[A-Za-z0-9]+)\/?$/u.test(url.pathname)
      : ['m.weibo.cn', 'weibo.cn'].includes(host)
        && /^\/(?:status|detail)\/[A-Za-z0-9]+\/?$/u.test(url.pathname);
    return isStatus ? `${host}${url.pathname.replace(/\/$/u, '')}` : null;
  } catch {
    return null;
  }
}

function imageUrl(asset: Asset): boolean {
  if (!asset.url) return false;
  try {
    const url = new URL(asset.url);
    return ['http:', 'https:'].includes(url.protocol)
      && (asset.assetType === 'image'
        || (['url', 'scheme'].includes(asset.assetType)
          && (/\.(?:gif|png|jpe?g|webp)$/iu.test(url.pathname) || url.hostname.endsWith('.sinaimg.cn'))));
  } catch {
    return false;
  }
}

function visibleTitle(asset: Asset): string {
  const title = asset.title?.trim().replace(/[\s\u200b]+$/u, '') ?? '';
  return title && title !== asset.url && !['card', 'forwarded message'].includes(title) ? title : '';
}

function authorProfile(asset: Asset): boolean {
  if (!['url', 'scheme'].includes(asset.assetType) || !visibleTitle(asset)) return false;
  try {
    const url = new URL(asset.url ?? '');
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.port
      && url.hostname === 'blog.sina.com.cn' && /^\/u\/\d+\/?$/u.test(url.pathname);
  } catch {
    return false;
  }
}

/**
 * A linked status is stored as several flat assets. Reassemble a single share
 * without requiring raw JSON. Ambiguous multi-status messages keep their
 * original attachments rather than assigning images to the wrong post.
 */
export function presentWeiboShare(message: Pick<Message, 'content' | 'assets'>): {
  share: WeiboShare | null;
  assets: Asset[];
  hideContent: boolean;
} {
  const assets = message.assets ?? [];
  const fallback = { share: null, assets, hideContent: false };
  const statuses = assets.filter((asset) => asset.assetType === 'weibo_status' && visibleTitle(asset) && permalink(asset.url));
  const content = message.content?.trim() ?? '';
  const contentPermalink = permalink(content);
  const cards = assets.filter((asset) => ['card', 'forward'].includes(asset.assetType) && visibleTitle(asset));
  if (statuses.length > 1 || (!statuses.length && (!contentPermalink || cards.length !== 1))) return fallback;

  const status = statuses[0];
  // A sole URL in the message envelope is the human-facing permalink; the
  // normalizer also emits /detail/<mid> for the same linked status.
  const sourceUrl = contentPermalink ? content : status?.url;
  if (!sourceUrl) return fallback;
  const sourceKey = permalink(sourceUrl);
  const statusKey = permalink(status?.url);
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
    const key = permalink(asset.url);
    const isAlias = key !== null && (key === sourceKey || key === statusKey);
    if (!author && authorProfile(asset)) {
      consumed.add(asset);
      author = visibleTitle(asset);
      authorUrl = asset.url;
      continue;
    }
    if (asset !== status && !cards.includes(asset) && !(isAlias && ['url', 'scheme', 'content_url'].includes(asset.assetType))) continue;
    consumed.add(asset);
    const title = visibleTitle(asset);
    // A nested forward/card is the quoted source, not another paragraph of
    // the outer status. Asset storage order is unrelated to reading order.
    if (status && cards.includes(asset) && !isAlias && title !== visibleTitle(status)) {
      const url = asset.url && /^https?:\/\//iu.test(asset.url) ? asset.url : null;
      quotes.set(`${url ?? ''}\0${title}`, { text: title, url });
      continue;
    }
    if (title && title !== author) {
      // The URL object often carries the post's author as its link label.
      if (isAlias && ['url', 'scheme'].includes(asset.assetType) && !author
        && title.length <= 40 && !/[\r\n:：/。！？!?]/u.test(title)) author = title;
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
  let cursor = 0;
  let sender: string | null = null;
  for (const match of value.matchAll(/\/\/@([^:：\r\n]{1,80})[:：]/gu)) {
    const text = value.slice(cursor, match.index).trim();
    if (text || sender) lines.push({ sender, text });
    sender = match[1];
    cursor = match.index + match[0].length;
  }
  const text = value.slice(cursor).trim();
  if (text || sender) lines.push({ sender, text });
  return lines;
}
