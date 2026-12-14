import type { Asset, AssetMetadata, Message } from '../types';
import { canonicalMediaUrl, safeAssetLink } from './assets';
import { presentWeiboShare } from './weibo-share';

const RED_ENVELOPE_PLACEHOLDERS = new Set<string>([
  '收到红包消息，请在手机上查看',
  '[红包]',
  '红包',
  'red envelope',
]);

const GENERIC_CARD_TITLES = new Set<string>(['card', 'red envelope', 'location', 'forwarded message']);

function isRedEnvelopePlaceholder(value: string | null | undefined): boolean {
  if (!value) return false;
  return RED_ENVELOPE_PLACEHOLDERS.has(value.trim().toLowerCase());
}

function isUsableLabel(value: string | null | undefined): value is string {
  const trimmed: string = value?.trim() ?? '';
  if (!trimmed) return false;
  if (GENERIC_CARD_TITLES.has(trimmed.toLowerCase())) return false;
  if (isRedEnvelopePlaceholder(trimmed)) return false;
  if (/^(?:https?:\/\/|sinaweibo:\/\/)/iu.test(trimmed)) return false;
  return true;
}

function isRedEnvelopeAsset(asset: Asset): boolean {
  const meta: AssetMetadata | undefined = asset.metadata;
  if (meta?.kind === 'red_envelope') return true;
  if (asset.assetType === 'red_envelope' && !meta?.kind) return true;
  if (meta?.kind === 'card') {
    if (meta.thumbnailUrl && /\/red_envelope\//iu.test(meta.thumbnailUrl)) return true;
    if (meta.description && /的红包$/u.test(meta.description.trim())) return true;
  }
  return false;
}

function mergeRedEnvelopeAssets(assets: Asset[], messageContent: string | null | undefined): Asset[] {
  const hasRedEnvelope: boolean = assets.some((asset) => isRedEnvelopeAsset(asset));
  if (!hasRedEnvelope) return assets;

  const placeholderContent: boolean = isRedEnvelopePlaceholder(messageContent);
  const matching: Asset[] = assets.filter(
    (asset) =>
      isRedEnvelopeAsset(asset) ||
      (placeholderContent && asset.assetType === 'card') ||
      (asset.assetType === 'scheme' && !asset.metadata?.kind),
  );
  if (matching.length === 0) return assets;

  let bestTitle: string = '';
  let bestDescription: string = '';
  let bestText: string = '';
  let fallbackPlaceholder: string = '';
  let targetUrl: string = '';
  let thumbnailUrl: string = '';
  const urlAliases: Set<string> = new Set();

  for (const item of matching) {
    const meta: AssetMetadata | undefined = item.metadata;
    for (const candidate of [meta?.title, item.title]) {
      if (!bestTitle && isUsableLabel(candidate)) bestTitle = candidate.trim();
      if (!fallbackPlaceholder && isRedEnvelopePlaceholder(candidate))
        fallbackPlaceholder = candidate!.trim();
    }
    const desc: string = meta?.description?.trim() ?? '';
    if (desc && !isRedEnvelopePlaceholder(desc)) {
      if (!bestDescription || (/的红包$/u.test(desc) && !/的红包$/u.test(bestDescription))) {
        bestDescription = desc;
      }
    } else if (!fallbackPlaceholder && isRedEnvelopePlaceholder(desc)) {
      fallbackPlaceholder = desc;
    }

    const txt: string = meta?.text?.trim() ?? '';
    if (txt && !isRedEnvelopePlaceholder(txt) && !bestText) {
      bestText = txt;
    } else if (!fallbackPlaceholder && isRedEnvelopePlaceholder(txt)) {
      fallbackPlaceholder = txt;
    }

    for (const rawLink of [meta?.targetUrl, item.url, ...(meta?.urlAliases ?? [])]) {
      const safe: string = safeAssetLink(rawLink);
      if (!safe) continue;
      urlAliases.add(safe);
      if (!targetUrl || (/^https?:/iu.test(safe) && !/^https?:/iu.test(targetUrl))) {
        targetUrl = safe;
      }
    }

    const thumb: string = safeAssetLink(meta?.thumbnailUrl, false);
    if (thumb && !thumbnailUrl) thumbnailUrl = thumb;
  }

  if (!bestTitle && !bestDescription && !bestText) {
    bestDescription = fallbackPlaceholder || (placeholderContent ? messageContent!.trim() : '');
  }

  const base: Asset = matching.find((item) => item.assetType === 'red_envelope') ?? matching[0];
  const mergedMetadata: AssetMetadata = {
    ...(base.metadata ?? {}),
    kind: 'red_envelope',
    ...(bestTitle ? { title: bestTitle } : {}),
    ...(bestDescription ? { description: bestDescription } : {}),
    ...(bestText && bestText !== bestTitle && bestText !== bestDescription ? { text: bestText } : {}),
    ...(targetUrl ? { targetUrl } : {}),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(urlAliases.size > 0 ? { urlAliases: [...urlAliases] } : {}),
  };
  if (!bestTitle) delete mergedMetadata.title;
  if (!bestDescription) delete mergedMetadata.description;
  if (!bestText || bestText === bestTitle || bestText === bestDescription) delete mergedMetadata.text;

  const mergedAsset: Asset = {
    ...base,
    assetType: 'red_envelope',
    title: bestTitle || bestDescription || base.title,
    url: targetUrl || base.url,
    metadata: mergedMetadata,
  };

  const mergedSet = new Set<Asset>(matching);
  let inserted: boolean = false;
  const next: Asset[] = [];
  for (const asset of assets) {
    if (!mergedSet.has(asset)) {
      next.push(asset);
      continue;
    }
    if (!inserted) {
      next.push(mergedAsset);
      inserted = true;
    }
  }
  return next;
}

function isSearchTopicCard(asset: Asset): boolean {
  if (asset.metadata?.kind !== 'card') return false;
  const target: string = safeAssetLink(asset.metadata.targetUrl || asset.url);
  return /^https?:\/\/s\.weibo\.com\/weibo\/(?:%23|#)/iu.test(target);
}

function isSearchTopicScheme(asset: Asset): boolean {
  if (asset.assetType !== 'scheme' || asset.metadata?.kind || !asset.url) return false;
  return /^sinaweibo:\/\/(?:searchall|sendweibo)\b/iu.test(asset.url.trim());
}

/** A card owns its explicit links and media; unrelated attachments remain visible. */
export function presentMessageAssets(
  message: Pick<Message, 'content' | 'assets'>,
): ReturnType<typeof presentWeiboShare> {
  if (!message.assets?.length) {
    return { share: null, assets: [], hideContent: false };
  }
  const presentation: ReturnType<typeof presentWeiboShare> = presentWeiboShare(message);
  const assets: Asset[] = mergeRedEnvelopeAssets(presentation.assets, message.content);
  const hasRedEnvelope: boolean = assets.some((asset) => isRedEnvelopeAsset(asset));
  const hasSearchTopic: boolean = assets.some((asset) => isSearchTopicCard(asset));
  const links = new Set<string>();
  const media = new Set<string>();
  const mediaCanonical = new Set<string>();
  for (const asset of assets) {
    const metadata: typeof asset.metadata = asset.metadata;
    if (!metadata?.kind) continue;
    for (const value of [asset.url, metadata.targetUrl, ...(metadata.urlAliases ?? [])]) {
      const url: string = safeAssetLink(value);
      if (url) links.add(url);
    }
    for (const value of [
      metadata.thumbnailUrl,
      metadata.videoUrl,
      metadata.videoPageUrl,
      ...(metadata.images ?? []),
    ]) {
      const url: string = safeAssetLink(value, false);
      if (url) {
        media.add(url);
        const canon: string = canonicalMediaUrl(url);
        if (canon) mediaCanonical.add(canon);
      }
    }
  }
  const filteredAssets: Asset[] = [];
  for (const asset of assets) {
    if (isSearchTopicCard(asset)) {
      const topicTitle: string = asset.metadata?.title?.trim() ?? '';
      if (topicTitle && message.content?.includes(`#${topicTitle}#`)) {
        continue;
      }
      const { description: _desc, thumbnailUrl: _thumb, ...cleanMeta } = asset.metadata ?? {};
      filteredAssets.push({ ...asset, metadata: cleanMeta });
      continue;
    }
    if (hasSearchTopic && isSearchTopicScheme(asset)) continue;
    if (asset.metadata?.kind || !asset.url) {
      filteredAssets.push(asset);
      continue;
    }
    const url: string = safeAssetLink(asset.url);
    if (
      (['url', 'scheme'].includes(asset.assetType) && (links.has(url) || media.has(url))) ||
      (['image', 'video', 'audio'].includes(asset.assetType) &&
        (media.has(url) || mediaCanonical.has(canonicalMediaUrl(url))))
    ) {
      continue;
    }
    filteredAssets.push(asset);
  }
  return {
    ...presentation,
    assets: filteredAssets,
    hideContent:
      presentation.hideContent ||
      links.has(safeAssetLink(message.content?.trim())) ||
      (hasRedEnvelope && isRedEnvelopePlaceholder(message.content)),
  };
}
