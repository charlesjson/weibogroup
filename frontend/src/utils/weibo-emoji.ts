import { ref } from 'vue';
import weiboEmojiImagesJson from './weibo-emoji-images.json';
import { getWeiboEmojiManifest, syncWeiboEmojis } from '../api/messages';
import type { SyncWeiboEmojisResult, WeiboEmojiManifest } from '../types';

const weiboEmojiImages: Record<string, string> = weiboEmojiImagesJson;
const dynamicWeiboEmojiImages: Record<string, string> = {};

/** Reactive version counter incremented whenever synced official emojis are merged. */
export const weiboEmojiVersion = ref<number>(0);
export const weiboEmojiManifestUpdatedAt = ref<number | null>(null);

// Older Weibo API responses can encode an image by its CDN filename rather
// than by the human-readable phrase (for example `[/ee8c92.png]`).  Keep the
// filename grammar deliberately narrow so arbitrary bracketed text is still
// rendered as text and the dynamic fallback can only address a single safe
// file name on the authenticated emoji endpoint.
const LEGACY_FILENAME_PATTERN: RegExp = /^\/([A-Za-z0-9][A-Za-z0-9._-]{0,158}\.(?:png|gif))$/iu;
const localEmojiImagesByFilename = new Map<string, string>();
const dynamicEmojiImagesByFilename = new Map<string, string>();
for (const image of Object.values(weiboEmojiImages)) {
  const filename: string = image.slice(image.lastIndexOf('/') + 1);
  localEmojiImagesByFilename.set(filename, image);
}

function isSafeEmojiAssetUrl(value: string): boolean {
  const trimmed: string = value.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  try {
    const url: URL = new URL(trimmed);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function mergeWeiboEmojiManifest(
  emojis: Record<string, string> | null | undefined,
  updatedAt?: number | null,
): number {
  let changed: boolean = false;
  if (emojis && typeof emojis === 'object') {
    for (const [rawCode, rawUrl] of Object.entries(emojis)) {
      if (typeof rawUrl !== 'string' || !isSafeEmojiAssetUrl(rawUrl)) continue;
      const code: string = rawCode.trim().replace(/^\[|\]$/gu, '');
      if (!code || /[\[\]\r\n]/u.test(code)) continue;
      const url: string = rawUrl.trim();
      if (dynamicWeiboEmojiImages[code] !== url) {
        dynamicWeiboEmojiImages[code] = url;
        const lastSlash: number = url.lastIndexOf('/');
        if (lastSlash >= 0 && lastSlash < url.length - 1) {
          dynamicEmojiImagesByFilename.set(url.slice(lastSlash + 1), url);
        }
        changed = true;
      }
    }
  }
  if (updatedAt !== undefined && weiboEmojiManifestUpdatedAt.value !== updatedAt) {
    weiboEmojiManifestUpdatedAt.value = updatedAt;
    changed = true;
  }
  if (changed) {
    weiboEmojiVersion.value += 1;
  }
  return Object.keys(dynamicWeiboEmojiImages).length;
}

export function getSyncedWeiboEmojiCount(): number {
  void weiboEmojiVersion.value;
  return Object.keys(dynamicWeiboEmojiImages).length;
}

/**
 * Loads the persisted official Weibo emoji manifest from the backend and merges
 * it with the bundled static fallback. Never throws on network/auth errors so
 * startup stays resilient.
 */
export async function loadWeiboEmojiManifest(signal?: AbortSignal): Promise<WeiboEmojiManifest> {
  try {
    const manifest: WeiboEmojiManifest = await getWeiboEmojiManifest(signal);
    mergeWeiboEmojiManifest(manifest.emojis, manifest.updatedAt);
    return manifest;
  } catch {
    return {
      emojis: {},
      updatedAt: weiboEmojiManifestUpdatedAt.value,
      count: Object.keys(dynamicWeiboEmojiImages).length,
    };
  }
}

/**
 * Triggers a live sync of official Weibo emojis for the given account and
 * immediately merges the refreshed manifest into runtime rendering.
 */
export async function refreshWeiboEmojiManifest(accountId: string): Promise<SyncWeiboEmojisResult> {
  const result: SyncWeiboEmojisResult = await syncWeiboEmojis(accountId);
  mergeWeiboEmojiManifest(result.emojis, result.updatedAt);
  return result;
}

function resolveWeiboEmojiImage(code: string): string | undefined {
  void weiboEmojiVersion.value;
  const mapped: string | undefined = weiboEmojiImages[code] ?? dynamicWeiboEmojiImages[code];
  if (mapped) return mapped;

  const legacyFilename: string | undefined = LEGACY_FILENAME_PATTERN.exec(code)?.[1];
  if (!legacyFilename) return undefined;

  // Prefer the bundled pack, then synced official emojis, then fall back to the
  // authenticated endpoint. The endpoint validates the same filename grammar
  // and stores the fetched bytes in PostgreSQL, so newly encountered legacy
  // codes survive rebuilds.
  const decodedFilename: string = (() => {
    try {
      return decodeURIComponent(legacyFilename);
    } catch {
      return legacyFilename;
    }
  })();
  return (
    localEmojiImagesByFilename.get(legacyFilename) ??
    localEmojiImagesByFilename.get(decodedFilename) ??
    dynamicEmojiImagesByFilename.get(legacyFilename) ??
    dynamicEmojiImagesByFilename.get(decodedFilename) ??
    `/api/ui/emojis/${encodeURIComponent(decodedFilename)}`
  );
}

const WEIBO_EMOJI_MAP: Record<string, string> = {
  doge: '🐶',
  nosweat: '😅',
  smile: '🙂',
  funny: '😄',
  happy: '😀',
  haha: '😆',
  笑cry: '😂',
  偷笑: '🤭',
  微笑: '🙂',
  可爱: '😘',
  色: '😍',
  害羞: '😳',
  衰: '🥀',
  囧: '😣',
  黑线: '😓',
  汗: '😓',
  鄙视: '😤',
  不高兴: '😒',
  疑问: '❓',
  吃惊: '😲',
  惊讶: '😮',
  晕: '😵',
  困: '😪',
  思考: '🤔',
  生病: '🤒',
  泪: '😢',
  伤心: '😢',
  悲伤: '😭',
  大哭: '😭',
  无奈: '😐',
  无语: '😶',
  怒: '😠',
  生气: '😡',
  坏笑: '😏',
  亲亲: '😚',
  憧憬: '🤩',
  哈欠: '🥱',
  赞: '👍',
  点赞: '👍',
  强: '👍',
  good: '👍',
  弱: '👎',
  ok: '👌',
  耶: '✌️',
  加油: '💪',
  拳头: '👊',
  握手: '🤝',
  鼓掌: '👏',
  打call: '🙌',
  送花: '💐',
  花心: '💗',
  心: '❤️',
  爱心: '❤️',
  蛋糕: '🎂',
  蜡烛: '🕯️',
  礼物: '🎁',
  红包: '🧧',
  干杯: '🍻',
  啤酒: '🍺',
  咖啡: '☕',
  话筒: '🎤',
  音乐: '🎵',
  相机: '📷',
  钱: '💰',
  灯泡: '💡',
  钟: '🕐',
  月亮: '🌙',
  太阳: '☀️',
  浮云: '☁️',
  微风: '🌬️',
  下雨: '🌧️',
  雪花: '❄️',
  火: '🔥',
  星星: '⭐',
  草: '🌿',
  樱桃: '🍒',
  西瓜: '🍉',
  便便: '💩',
  沙发: '🛋️',
  纸巾: '🧻',
  药丸: '💊',
  叉: '❌',
  好: '✅',
  喵: '🐱',
  猪头: '🐷',
  允悲: '😢',
  喝彩: '🎉',
  酷: '😎',
  阴险: '😈',
  害羞微笑: '😳',
  期待: '🤩',
  赞啊: '👍',
  求关注: '👀',
  给力: '🔥',
  威武: '💪',
  泪流满面: '😭',
  神仙: '🧚',
  作揖: '🙏',
  抱拳: '🙏',
  路过: '🚶',
  睡: '😴',
  足球: '⚽',
  篮球: '🏀',
  棒球: '⚾',
  气球: '🎈',
  彩虹: '🌈',
  浪花: '🌊',
  树叶: '🍃',
  菊花: '🌼',
  玫瑰: '🌹',
  向日葵: '🌻',
  樱花: '🌸',
  枫叶: '🍁',
  书: '📚',
  眼镜: '👓',
  电脑: '💻',
  手机: '📱',
  电视: '📺',
  游戏机: '🎮',
  手表: '⌚',
  铃铛: '🔔',
  闹钟: '⏰',
  雨伞: '☂️',
  高跟鞋: '👠',
  口红: '💄',
  裙子: '👗',
  戒指: '💍',
  皇冠: '👑',
  奖杯: '🏆',
  奖牌: '🏅',
  吉他: '🎸',
  钢琴: '🎹',
  小提琴: '🎻',
  喇叭: '🎺',
  鼓: '🥁',
  耳机: '🎧',
  麦克风: '🎙️',
  电影: '🎬',
  视频: '📹',
  拍照: '📸',
  录音: '🎚️',
  云朵: '☁️',
  雪花飘: '🌨️',
  打雷: '⛈️',
  龙卷风: '🌪️',
  雾: '🌫️',
  热: '🥵',
  冷: '🥶',
  水滴: '💧',
  气泡: '💭',
  炸弹: '💣',
  雪花人: '⛄',
  雪人: '☃️',
  南瓜灯: '🎃',
  鬼: '👻',
  圣诞树: '🎄',
  圣诞老人: '🎅',
  礼物盒: '🎁',
  铃铛球: '🔔',
  丝带: '🎀',
  气球飞: '🎈',
};

export interface WeiboEmojiSegment {
  text: string;
  href?: string;
  img?: string;
  alt?: string;
  /** Original H5 page URL for a Weibo dynamic emoji. */
  dynamicEmojiUrl?: string;
}

export interface RangedWeiboEmojiSegment extends WeiboEmojiSegment {
  /** UTF-16 offsets into the original source string. */
  sourceStart: number;
  sourceEnd: number;
}

const CONTENT_PATTERN: RegExp = /(https?:\/\/[^\s"'<>）)]+)|\[([^\[\]]{1,160})\]/gu;
// This browser-side copy intentionally mirrors the proxy boundary. The
// server must enforce the same allowlist independently of client markup.
const WEIBO_DYNAMIC_EMOJI_PATH_PATTERN: RegExp =
  /^\/h5\/comment\/compic_id\/[A-Za-z0-9][A-Za-z0-9:_-]{0,255}$/u;
const WEIBO_SHORT_URL_PATTERN: RegExp = /^https?:\/\/t\.cn\/[A-Za-z0-9]{1,32}\/?$/u;

/** Return whether a URL is a resolvable Weibo `t.cn` short link. */
export function isWeiboShortUrl(value: string): boolean {
  const trimmed: string = value.trim();
  return trimmed.length >= 10 && trimmed.length <= 120 && WEIBO_SHORT_URL_PATTERN.test(trimmed);
}

/** Return whether a URL is the safe Weibo H5 dynamic-emoji form. */
export function isWeiboDynamicEmojiUrl(value: string): boolean {
  try {
    const url: URL = new URL(value);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.hostname === 'photo.weibo.com' &&
      url.port === '' &&
      url.username === '' &&
      url.password === '' &&
      url.search === '' &&
      url.hash === '' &&
      WEIBO_DYNAMIC_EMOJI_PATH_PATTERN.test(url.pathname)
    );
  } catch {
    return false;
  }
}

function parseWeiboEmojiSegmentsInternal(
  text: string,
  includeRanges: boolean,
): Array<WeiboEmojiSegment | RangedWeiboEmojiSegment> {
  void weiboEmojiVersion.value;
  const segments: Array<WeiboEmojiSegment | RangedWeiboEmojiSegment> = [];
  const push = (segment: WeiboEmojiSegment, start: number, end: number): void => {
    segments.push(includeRanges ? { ...segment, sourceStart: start, sourceEnd: end } : segment);
  };
  let lastIndex: number = 0;
  for (const match of text.matchAll(CONTENT_PATTERN)) {
    const index: number = match.index!;
    if (index > lastIndex) push({ text: text.slice(lastIndex, index) }, lastIndex, index);
    const [full, url, code]: RegExpExecArray = match;
    if (url) {
      push(
        isWeiboDynamicEmojiUrl(url)
          ? { text: url, href: url, dynamicEmojiUrl: url, alt: '微博动态表情' }
          : { text: url, href: url },
        index,
        index + full.length,
      );
      lastIndex = index + full.length;
      continue;
    }
    const img: string | undefined = resolveWeiboEmojiImage(code);
    if (img) {
      push({ text: full, img, alt: full }, index, index + full.length);
    } else {
      const unicode: string = WEIBO_EMOJI_MAP[code];
      push({ text: unicode ?? full }, index, index + full.length);
    }
    lastIndex = index + full.length;
  }
  if (lastIndex < text.length) push({ text: text.slice(lastIndex) }, lastIndex, text.length);
  return segments;
}

export function parseWeiboEmojiSegments(text: string): WeiboEmojiSegment[] {
  return parseWeiboEmojiSegmentsInternal(text, false) as WeiboEmojiSegment[];
}

export function parseWeiboEmojiSegmentsWithRanges(text: string): RangedWeiboEmojiSegment[] {
  return parseWeiboEmojiSegmentsInternal(text, true) as RangedWeiboEmojiSegment[];
}

export interface WeiboEmojiItem {
  code: string;
  emoji: string;
  img?: string;
}

export function weiboEmojiList(): WeiboEmojiItem[] {
  void weiboEmojiVersion.value;
  const items: WeiboEmojiItem[] = [];
  const seen = new Set<string>();
  for (const [code, img] of Object.entries(weiboEmojiImages)) {
    // Filename aliases are parser-only compatibility entries. Keeping them
    // out of the picker avoids showing hundreds of opaque `[/name.gif]`
    // buttons alongside the human-readable Weibo phrases.
    if (code.startsWith('/')) continue;
    seen.add(code);
    items.push({ code, emoji: `[${code}]`, img });
  }
  for (const [code, img] of Object.entries(dynamicWeiboEmojiImages)) {
    if (code.startsWith('/') || seen.has(code)) continue;
    seen.add(code);
    items.push({ code, emoji: `[${code}]`, img });
  }
  for (const [code, emoji] of Object.entries(WEIBO_EMOJI_MAP)) {
    if (seen.has(code)) continue;
    seen.add(code);
    items.push({ code, emoji });
  }
  return items;
}
