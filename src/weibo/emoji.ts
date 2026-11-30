/**
 * Legacy Weibo chat messages sometimes contain the file name of an emoji
 * instead of its human-readable code, for example `[/ee9092.png]`.
 *
 * Keep this grammar deliberately narrow. The value is later used to construct
 * a URL to Weibo's emoji CDN, so accepting path separators, query strings, or
 * control characters here would turn message content into an SSRF/path escape
 * primitive.
 */
export const WEIBO_EMOJI_FILENAME_PATTERN: RegExp = /^[A-Za-z0-9][A-Za-z0-9._-]{0,158}\.(?:png|gif)$/iu;
export const WEIBO_EMOJI_TOKEN_PATTERN: RegExp = /\[\/([A-Za-z0-9][A-Za-z0-9._-]{0,158}\.(?:png|gif))\]/giu;

export function normalizeWeiboEmojiFilename(filename: string): string | undefined {
  if (!WEIBO_EMOJI_FILENAME_PATTERN.test(filename)) return undefined;
  return filename;
}

/** Build the fixed Sina CDN URL used by legacy file-name emoji tokens. */
export function weiboEmojiAssetUrl(filename: string): URL {
  if (!normalizeWeiboEmojiFilename(filename)) throw new Error('invalid Weibo emoji filename');
  const url: URL = new URL('https://img.t.sinajs.cn/t3/style/images/common/face/emimage/');
  url.pathname += encodeURIComponent(filename);
  return url;
}

/** Return the safe legacy file names embedded in a message body. */
export function extractWeiboEmojiFilenames(text: string | null | undefined): string[] {
  if (!text) return [];
  const filenames = new Set<string>();
  for (const match of text.matchAll(WEIBO_EMOJI_TOKEN_PATTERN)) {
    const filename: string | undefined = normalizeWeiboEmojiFilename(match[1] ?? '');
    if (filename) filenames.add(filename);
  }
  return [...filenames];
}
