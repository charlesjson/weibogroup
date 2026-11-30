import { isRecord } from '../utils/helpers.js';
import { weiboPlainText } from './asset-presentation.js';

const digits = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ' satisfies string;
const webHosts: Set<string> = new Set(['weibo.com', 'www.weibo.com', 'm.weibo.cn', 'm.weibo.com']);
export interface PostTarget {
  url: string;
  mid?: string;
}
export interface PostBody {
  id: string;
  url: string;
  author: string | null;
  publishedAt: string | null;
  text: string;
  complete: boolean;
  quotedPost?: PostBody;
}
export interface PostRead {
  post: PostBody;
  source: 'archive' | 'api' | 'page';
  readAt: string;
  archivedAt?: string;
  complete: boolean;
  reason?: string;
}
export function postBid(mid: string): string {
  const chunks: string[] = [];
  for (let end: number = mid.length; end > 0; end -= 7) {
    let n: number = Number(mid.slice(Math.max(0, end - 7), end));
    let part: string = '';
    do {
      part = digits[n % 62] + part;
      n = Math.floor(n / 62);
    } while (n);
    chunks.unshift(end > 7 ? part.padStart(4, '0') : part);
  }
  return chunks.join('');
}
function bidMid(bid: string): string | undefined {
  const chunks: string[] = [];
  for (let end: number = bid.length; end > 0; end -= 4) {
    const n: number = [...bid.slice(Math.max(0, end - 4), end)].reduce(
      (v, c) => v * 62 + digits.indexOf(c),
      0,
    );
    if (n > 9_999_999) return undefined;
    chunks.unshift(end > 4 ? String(n).padStart(7, '0') : String(n));
  }
  const mid: string = chunks.join('');
  return /^[1-9]\d{0,19}$/.test(mid) && postBid(mid) === bid ? mid : undefined;
}
export function postTarget(input: string): PostTarget | undefined {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return undefined;
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.port || url.username || url.password)
    return undefined;
  if (url.hostname === 't.cn' && /^\/[a-zA-Z0-9]{1,32}\/?$/.test(url.pathname))
    return { url: 'https://t.cn' + url.pathname.replace(/\/$/, '') };
  if (!webHosts.has(url.hostname)) return undefined;
  const desktop: RegExpExecArray | null = /^\/\d{1,20}\/([A-Za-z0-9]{1,12})\/?$/.exec(url.pathname);
  const detail: RegExpExecArray | null = /^\/(?:status|detail)\/([A-Za-z0-9]{1,20})\/?$/.exec(url.pathname);
  const mid: string | undefined = desktop
    ? bidMid(desktop[1]!)
    : detail
      ? /^[1-9]\d{0,19}$/.test(detail[1]!)
        ? detail[1]
        : bidMid(detail[1]!)
      : undefined;
  return mid ? { mid, url: `https://weibo.com/detail/${mid}` } : undefined;
}
export function statusMid(value: Record<string, unknown>): string | undefined {
  const id: unknown = value.idstr ?? value.mid ?? value.id;
  if (typeof id === 'number' && !Number.isSafeInteger(id)) return undefined;
  return /^[1-9]\d{0,19}$/.test(String(id)) ? String(id) : undefined;
}
export function statusBody(value: unknown, expected?: string, depth = 0): PostBody | undefined {
  if (!isRecord(value)) return undefined;
  const id: string | undefined = statusMid(value);
  if (!id || (expected && id !== expected)) return undefined;
  const long: unknown = isRecord(value.longText)
    ? value.longText.longTextContent
    : (value.long_text_content ?? value.long_text);
  const full: string | undefined = weiboPlainText(long, Infinity);
  const plain: string = typeof value.text_raw === 'string' ? value.text_raw.trim() : '';
  const text: string = full ?? (plain || weiboPlainText(value.text ?? value.content, Infinity) || '');
  const deleted: boolean = Boolean(value.deleted) && value.deleted !== '0';
  let complete: boolean =
    Boolean(text) &&
    !deleted &&
    (Boolean(full) ||
      !(value.isLongText || value.is_long_text || value.truncated || /展开全文\s*$/.test(text)));
  const quoted: unknown = value.retweeted_status ?? value.retweet;
  const quotedPost: PostBody | undefined = depth < 3 ? statusBody(quoted, undefined, depth + 1) : undefined;
  if (quoted != null && !quotedPost?.complete) complete = false;
  return {
    id,
    url: `https://weibo.com/detail/${id}`,
    author:
      isRecord(value.user) && typeof value.user.screen_name === 'string' ? value.user.screen_name : null,
    publishedAt: typeof value.created_at === 'string' ? value.created_at : null,
    text,
    complete,
    ...(quotedPost ? { quotedPost } : {}),
  };
}

export async function resolvePostTarget(
  input: string,
  deadline: number,
  request = fetch,
): Promise<PostTarget> {
  let target: PostTarget | undefined = postTarget(input);
  const visited = new Set<string>();
  while (target && !target.mid && visited.size < 5 && !visited.has(target.url)) {
    if (Date.now() >= deadline) throw new Error('POST_READ_TIMEOUT');
    visited.add(target.url);
    const response: Response = await request(target.url, {
      redirect: 'manual',
      credentials: 'omit',
      signal: AbortSignal.timeout(Math.max(1, Math.min(deadline - Date.now(), 8000))),
    });
    await response.body?.cancel();
    const location: string | null = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
    let next: URL = new URL(location, target.url);
    if (next.origin === 'https://weibo.cn' && next.pathname === '/sinaurl') {
      const wrapped: string | null = next.searchParams.get('u');
      if (!wrapped) break;
      next = new URL(wrapped);
    }
    target = postTarget(next.href);
  }
  if (!target?.mid) throw new Error('UNSUPPORTED_POST_URL');
  return target;
}
