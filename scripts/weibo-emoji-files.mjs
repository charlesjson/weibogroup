import path from 'node:path';

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u;
const SAFE_FILENAME_PATTERN = /^(?=.{1,128}$)[\p{L}\p{N}][\p{L}\p{N}._()\- ]*\.(?:png|gif)$/iu;

/**
 * Validate a decoded local emoji filename before it is passed to path APIs.
 * The source registries are remote data, so this must remain stricter than a
 * generic basename check: no separators, dot segments, controls, or shell/
 * filesystem punctuation are accepted.
 */
export function validateEmojiFilename(filename) {
  if (typeof filename !== 'string' || filename.length === 0) {
    throw new Error('emoji filename must not be empty');
  }
  if (filename === '.' || filename === '..') {
    throw new Error(`emoji filename is a dot segment: ${filename}`);
  }
  if (filename.includes('/') || filename.includes('\\')) {
    throw new Error(`emoji filename contains a path separator: ${filename}`);
  }
  if (CONTROL_CHARACTER_PATTERN.test(filename)) {
    throw new Error('emoji filename contains a control character');
  }
  if (!SAFE_FILENAME_PATTERN.test(filename)) {
    throw new Error(`unsafe emoji filename: ${filename}`);
  }
  return filename;
}

/**
 * Parse and validate a registry URL, returning a normalized URL and safe
 * decoded basename. Only HTTP(S) URLs are valid download sources.
 */
export function parseEmojiAssetUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error('emoji URL must not be empty');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`invalid emoji URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported emoji URL protocol: ${parsed.protocol}`);
  }

  const encodedFilename = parsed.pathname.slice(parsed.pathname.lastIndexOf('/') + 1);
  if (encodedFilename.length === 0) {
    throw new Error(`emoji URL has no filename: ${rawUrl}`);
  }
  let filename;
  try {
    filename = decodeURIComponent(encodedFilename);
  } catch {
    throw new Error(`malformed encoded emoji filename: ${rawUrl}`);
  }
  return { url: parsed.href, filename: validateEmojiFilename(filename) };
}

/**
 * Resolve a validated filename as a direct child of the emoji asset root.
 * This is a defense-in-depth check before any write, even if a caller later
 * changes filename parsing or validation.
 */
export function resolveEmojiAssetPath(assetRoot, filename) {
  const checkedFilename = validateEmojiFilename(filename);
  const resolvedRoot = path.resolve(assetRoot);
  const resolvedTarget = path.resolve(resolvedRoot, checkedFilename);
  if (path.dirname(resolvedTarget) !== resolvedRoot) {
    throw new Error(`emoji asset escaped its root: ${filename}`);
  }
  return resolvedTarget;
}
