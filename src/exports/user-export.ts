import type { ChatDatabase } from '../db/index.js';
import type { AssetCache } from '../viewer/services/asset-cache.js';
import { runExportWorker } from './runtime.js';

export interface UserExportContext {
  db: Pick<ChatDatabase, 'accounts' | 'groups' | 'messages' | 'users'>;
  assetCache: AssetCache;
  config: { timezone: string };
}
import type { SupportedLocale } from '../i18n/locale.js';
import { serverText } from '../i18n/server.js';
import { formatZonedDateTime } from '../time.js';
import { WEIBO_AUDIO_FID_MARKER } from '../types.js';
import { proxyAsset } from '../viewer/services/weibo/asset-proxy.js';
import { compactMessages } from '../utils/helpers.js';
import { normalizeApiQuote } from '../weibo/quote-tree.js';
import type { ApiQuote } from '../types.js';
import { rootLogger } from '../logger.js';

// ── Types ────────────────────────────────────────────────────────────────────

export type UserExportFormat = 'zip';

type UserExportQuote = ApiQuote;

export interface UserExportMessageAsset {
  assetType: string;
  assetKey: string;
  url: string | null;
  title: string | null;
}

export interface UserExportMessage {
  messageId: string;
  messageTime: number | null;
  senderName: string | null;
  content: string | null;
  messageKind: string;
  isSystem: boolean;
  isRecalled: boolean;
  quote: UserExportQuote | null;
  assets: UserExportMessageAsset[];
}

export interface UserExportInput {
  accountId: string;
  groupId: string;
  senderUid: string;
  from?: string;
  to?: string;
  signal?: AbortSignal;
  format: UserExportFormat;
  locale: SupportedLocale;
}

/** Timestamps resolved by the route from `from`/`to` calendar days. */
export interface UserExportResolvedRange {
  fromTs?: number;
  toTs?: number;
}

export interface UserExportResult {
  contentType: string;
  filename: string;
  /** ZIP payload. */
  body: Buffer;
  messageCount: number;
  assetCount: number;
  failedAssetCount: number;
  failedAssetReasons: Record<string, number>;
  truncated: boolean;
}

// ── Limits ───────────────────────────────────────────────────────────────────

/** Concurrent image fetches during one ZIP export. */
const IMAGE_FETCH_CONCURRENCY = 4 satisfies number;
const ZIP_IMAGE_MAX_BYTES: number = 20 * 1024 * 1024;
const TOTAL_IMAGE_MAX_BYTES: number = 64 * 1024 * 1024;
const IMAGE_FETCH_MAX_ATTEMPTS = 3 satisfies number;
const IMAGE_FETCH_RETRY_DELAY_MS = 200 satisfies number;

// ── Filename helpers ─────────────────────────────────────────────────────────

function safeFileStem(value: string): string {
  return value.replace(/[^\w\-_.\u4e00-\u9fff]/gu, '_').slice(0, 80);
}

function safeAssetExtension(contentType: string, url: string | null): string {
  const byType: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/bmp': 'bmp',
    'image/avif': 'avif',
  };
  const fromType: string = byType[contentType.split(';', 1)[0]!.trim().toLowerCase()];
  if (fromType) return fromType;
  const match: RegExpMatchArray | null | undefined = url?.match(/\.([a-zA-Z0-9]{2,5})(?:[?#].*)?$/);
  if (match && /^[a-zA-Z0-9]{1,5}$/.test(match[1]!)) return match[1]!.toLowerCase();
  return 'jpg';
}

// ── Asset classification (mirrors the viewer's AssetRenderer logic) ─────────

const IMAGE_EXT: RegExp = /\.(gif|png|jpe?g|webp|bmp|avif)(?:[?#].*)?$/i;
const VIDEO_EXT: RegExp = /\.(mp4|mov|avi|mkv|webm|flv|m4v)$/i;
const AUDIO_EXT: RegExp = /\.(mp3|aac|wav|m4a|ogg|oga|opus|amr|3gp)$/i;

interface ClassifiedAsset {
  asset: UserExportMessageAsset;
  kind: 'image' | 'video' | 'audio' | 'file' | 'other';
  /** URL the viewer proxy accepts for the binary payload (images only). */
  fetchUrl: string | null;
}

function classifyAsset(asset: UserExportMessageAsset): ClassifiedAsset {
  const name: string = asset.title || asset.assetKey || '';
  if (asset.assetType === 'image' || (asset.assetType !== 'fid' && asset.url && IMAGE_EXT.test(asset.url))) {
    return { asset, kind: 'image', fetchUrl: asset.url };
  }
  if (asset.assetType === 'fid') {
    if (asset.title === WEIBO_AUDIO_FID_MARKER || AUDIO_EXT.test(name)) {
      return { asset, kind: 'audio', fetchUrl: null };
    }
    if (VIDEO_EXT.test(name)) {
      return { asset, kind: 'video', fetchUrl: null };
    }
    if (IMAGE_EXT.test(name)) {
      return {
        asset,
        kind: 'image',
        fetchUrl: `https://upload.api.weibo.com/2/mss/msget?fid=${encodeURIComponent(asset.assetKey)}&source=209678993`,
      };
    }
    // An extension-less fid may still be an image (Weibo originals), but the
    // viewer refuses to guess; keep it as a file reference here too.
    return { asset, kind: 'file', fetchUrl: null };
  }
  if (asset.assetType === 'audio') return { asset, kind: 'audio', fetchUrl: asset.url };
  if (asset.assetType === 'video' || (asset.url && VIDEO_EXT.test(asset.url)))
    return { asset, kind: 'video', fetchUrl: asset.url };
  if (asset.assetType === 'file') return { asset, kind: 'file', fetchUrl: asset.url };
  return { asset, kind: 'other', fetchUrl: null };
}

// ── Message loading ──────────────────────────────────────────────────────────

export interface LoadedExport {
  messages: UserExportMessage[];
  truncated: boolean;
  accountLabel: string;
  groupName: string;
  senderName: string | null;
}

function quoteNodes(quote: UserExportQuote | null): UserExportQuote[] {
  if (!quote) return [];
  return [quote, ...quoteNodes(quote.nested)];
}

async function resolveQuoteSenders(
  context: UserExportContext,
  accountId: string,
  groupId: string,
  messages: UserExportMessage[],
  ownerUserId: string,
): Promise<void> {
  const keys: { accountId: string; groupId: string; messageId: string }[] = [
    ...new Set(
      messages
        .flatMap((message) => quoteNodes(message.quote))
        .filter((quote) => !quote.sender)
        .map((quote) => quote.messageId)
        .filter((messageId): messageId is string => Boolean(messageId)),
    ),
  ].map((messageId) => ({ accountId, groupId, messageId }));
  if (keys.length === 0) return;

  const sourceRows: Awaited<ReturnType<typeof context.db.messages.getMessageSendersByKeys>> =
    await context.db.messages.getMessageSendersByKeys(keys, ownerUserId);
  const senderById: Map<string, string | null> = new Map(
    sourceRows.map((row) => [
      String(row.messageId),
      typeof row.senderName === 'string' && row.senderName.trim()
        ? row.senderName
        : typeof row.senderUid === 'string'
          ? row.senderUid
          : null,
    ]),
  );
  for (const quote of messages.flatMap((message) => quoteNodes(message.quote))) {
    if (!quote.sender && quote.messageId) quote.sender = senderById.get(quote.messageId) ?? null;
  }
}

async function loadUserExport(
  context: UserExportContext,
  input: UserExportInput & UserExportResolvedRange,
  ownerUserId: string,
): Promise<LoadedExport | null> {
  const { db }: UserExportContext = context;
  const account: Record<string, unknown> | undefined = await db.accounts.getAccount(
    input.accountId,
    ownerUserId,
  );
  if (!account) return null;
  const group: Awaited<ReturnType<typeof db.groups.getGroup>> = await db.groups.getGroup(
    input.accountId,
    input.groupId,
    ownerUserId,
  );
  const result: Awaited<ReturnType<typeof db.messages.listUserMessagesForExport>> =
    await db.messages.listUserMessagesForExport({
      ownerUserId,
      accountId: input.accountId,
      groupId: input.groupId,
      senderUid: input.senderUid,
      from: input.fromTs,
      to: input.toTs,
    });
  const hydrated: Record<string, unknown>[] = result.rows;
  let senderName: string | null = null;
  for (const row of hydrated) {
    const name: unknown = row.senderName;
    if (typeof name === 'string' && name.trim()) {
      senderName = name;
      break;
    }
  }
  if (!senderName) {
    const profile: Record<string, unknown> | undefined = await db.users.getUserProfile(
      input.senderUid,
      ownerUserId,
    );
    senderName =
      typeof profile?.screenName === 'string' && profile.screenName.trim() ? profile.screenName : null;
  }
  // Keep quote preparation identical to the browser API: compactMessages uses
  // the persisted normalized tree and only parses legacy envelope text when
  // the quote column is absent.
  const compacted: Record<string, unknown>[] = compactMessages(hydrated);
  const messages: UserExportMessage[] = compacted.map((row) => ({
    messageId: String(row.messageId),
    messageTime: row.messageTime != null ? Number(row.messageTime) : null,
    senderName: row.senderName != null ? String(row.senderName) : null,
    content: row.content != null ? String(row.content) : null,
    messageKind: String(row.messageKind ?? 'user_message'),
    isSystem: Boolean(row.isSystem),
    isRecalled: Boolean(row.isRecalled),
    quote: normalizeApiQuote(row.quote),
    assets: (Array.isArray(row.assets) ? row.assets : []).map((asset) => ({
      assetType: String(asset.assetType ?? ''),
      assetKey: String(asset.assetKey ?? ''),
      url: asset.url != null ? String(asset.url) : null,
      title: asset.title != null ? String(asset.title) : null,
    })),
  }));
  await resolveQuoteSenders(context, input.accountId, input.groupId, messages, ownerUserId);
  return {
    messages,
    truncated: result.truncated,
    accountLabel:
      typeof account.screenName === 'string' && account.screenName
        ? account.screenName
        : typeof account.label === 'string' && account.label
          ? account.label
          : input.accountId,
    groupName: group?.name ?? input.groupId,
    senderName,
  };
}

// ── Markdown rendering ───────────────────────────────────────────────────────

export interface MarkdownAssetPlan {
  /** Markdown-relative path, e.g. `assets/12345-1.jpg`. */
  path: string;
  buffer: Buffer;
  /** Message the asset belongs to. */
  messageId: string;
  /** One-based index within the message. */
  index: number;
}

function markdownEscape(text: string): string {
  return text.replace(/\u00a0/gu, ' ');
}

function markdownLiteral(text: string): string {
  let maxBackticks: number = 0;
  for (const match of text.matchAll(/`+/gu)) maxBackticks = Math.max(maxBackticks, match[0].length);
  const fence: string = '`'.repeat(Math.max(3, maxBackticks + 1));
  return `${fence}\n${text}\n${fence}`;
}

function markdownLiteralInline(text: string): string {
  return markdownEscape(text).replace(/[\\`*_[\]{}()#+\-.!|>]/gu, '\\$&');
}

function quoteSenderLabel(sender: string): string {
  return sender.startsWith('@') ? sender : `@${sender}`;
}

/**
 * The persisted quote node contains the visible reply text in `quote.text`.
 * Viewer renders that text as the current message body and only renders
 * `quote.nested` as the quoted source. Keep export output aligned with that
 * behavior instead of duplicating the reply text as a quote.
 */
function quoteSourceToMarkdown(message: UserExportMessage, locale: SupportedLocale): string {
  const lines: string[] = [];
  let node: ApiQuote | null = normalizeApiQuote(message.quote);
  let depth: number = 0;
  while (node && depth <= 3) {
    // In the wire tree, node.sender names the author of node.nested.text.
    // node.text is the reply text shown as the current message body.
    const sourceText: string | undefined = node.nested?.text ?? node.quotedContent;
    if (sourceText) {
      const sender: string =
        node.sender ||
        node.senderUid ||
        node.nested?.sender ||
        node.nested?.senderUid ||
        serverText(locale, 'userExport.unknownSender');
      const prefix: string = '>'.repeat(depth + 1);
      const sourceLines: string[] = sourceText.split('\n');
      lines.push(`${prefix} ${quoteSenderLabel(sender)}：${markdownLiteralInline(sourceLines[0] ?? '')}`);
      for (const continuation of sourceLines.slice(1)) {
        lines.push(`${prefix} ${markdownLiteralInline(continuation)}`);
      }
    }
    node = node.nested;
    depth += 1;
  }
  return lines.join('\n');
}

function quoteSourceToPlainText(message: UserExportMessage, locale: SupportedLocale): string {
  const lines: string[] = [];
  let node: ApiQuote | null = normalizeApiQuote(message.quote);
  let depth: number = 0;
  while (node && depth <= 3) {
    const sourceText: string | undefined = node.nested?.text ?? node.quotedContent;
    if (sourceText) {
      const sender: string =
        node.sender ||
        node.senderUid ||
        node.nested?.sender ||
        node.nested?.senderUid ||
        serverText(locale, 'userExport.unknownSender');
      lines.push(`${'>'.repeat(depth + 1)} ${quoteSenderLabel(sender)}：${sourceText}`);
    }
    node = node.nested;
    depth += 1;
  }
  return lines.join('\n');
}

function renderMessageMarkdown(
  message: UserExportMessage,
  imagePaths: Map<string, string>,
  failedKeys: Map<string, string>,
  timeZone: string,
  locale: SupportedLocale,
): string {
  const time: string =
    message.messageTime != null
      ? formatZonedDateTime(message.messageTime, timeZone)
      : serverText(locale, 'userExport.unknownTime');
  const parts: string[] = [];

  const quotedSource: string = quoteSourceToMarkdown(message, locale);
  if (quotedSource) parts.push(quotedSource);

  // For a quote envelope the viewer displays quote.text as the current
  // message body, not the serialized envelope in messages.content.
  const content: string = (message.quote?.text ?? message.content ?? '').trim();
  if (content) parts.push(markdownLiteral(content));

  let assetIndex: number = 0;
  for (const classified of message.assets.map(classifyAsset)) {
    assetIndex += 1;
    const key: string = `${message.messageId}:${classified.asset.assetType}:${classified.asset.assetKey}`;
    const path: string | undefined = imagePaths.get(key);
    if (path) {
      parts.push(
        `![${serverText(locale, 'userExport.imageAlt')} ${message.messageId}-${assetIndex}](${path})`,
      );
      continue;
    }
    if (classified.kind === 'image') {
      const url: string | null = classified.asset.url ?? classified.fetchUrl;
      if (failedKeys.has(key) || !url) {
        const reason: string | undefined = failedKeys.get(key);
        const skipped: boolean = reason?.startsWith('SKIPPED:') === true;
        const label: string = reason
          ? `${serverText(locale, skipped ? 'userExport.imageSkipped' : 'userExport.imageFailed')}: ${reason.replace(/^SKIPPED:\s*/u, '')}`
          : serverText(locale, 'userExport.imageFailed');
        parts.push(`[${label}](${url ?? classified.asset.assetKey})`);
      } else {
        parts.push(
          `[${serverText(locale, 'userExport.imageAlt')} ${message.messageId}-${assetIndex}](${url})`,
        );
      }
      continue;
    }
    if (classified.kind === 'video') {
      const url: string = classified.asset.url ?? '';
      parts.push(
        url
          ? `[${serverText(locale, 'userExport.videoAttachment')}](${url})`
          : serverText(locale, 'userExport.videoAttachment'),
      );
      continue;
    }
    if (classified.kind === 'audio') {
      const url: string = classified.asset.url ?? '';
      parts.push(
        url
          ? `[${serverText(locale, 'userExport.audioAttachment')}](${url})`
          : serverText(locale, 'userExport.audioAttachment'),
      );
      continue;
    }
    if (classified.kind === 'file') {
      const label: string = classified.asset.title || classified.asset.assetKey;
      const url: string = classified.asset.url ?? '';
      parts.push(
        url
          ? `[${serverText(locale, 'userExport.fileAttachment')}: ${label}](${url})`
          : `${serverText(locale, 'userExport.fileAttachment')}: ${label}`,
      );
    }
  }

  if (message.isRecalled) {
    parts.push(`*${serverText(locale, 'userExport.recalled')}*`);
  }

  const body: string =
    parts.filter(Boolean).join('\n\n') || `*${serverText(locale, 'userExport.noTextContent')}*`;
  return `#### ${time} · \`${message.messageId}\`\n\n${body}`;
}

function groupMessagesByDay(
  messages: UserExportMessage[],
  timeZone: string,
  locale: SupportedLocale,
): Array<{ day: string; messages: UserExportMessage[] }> {
  const groups: Array<{ day: string; messages: UserExportMessage[] }> = [];
  const index = new Map<string, { day: string; messages: UserExportMessage[] }>();
  for (const message of messages) {
    const day: string =
      message.messageTime != null
        ? formatZonedDateTime(message.messageTime, timeZone).slice(0, 10)
        : serverText(locale, 'userExport.unknownTime');
    let bucket: ReturnType<typeof index.get> = index.get(day);
    if (!bucket) {
      bucket = { day, messages: [] };
      index.set(day, bucket);
      groups.push(bucket);
    }
    bucket.messages.push(message);
  }
  return groups;
}

function buildMarkdownDocument(
  input: UserExportInput,
  loaded: LoadedExport,
  imagePaths: Map<string, string>,
  failedKeys: Map<string, string>,
  timeZone: string,
  locale: SupportedLocale,
  stats: { assetCount: number; failedAssetCount: number },
): string {
  const lines: string[] = [];
  const senderLabel: string = loaded.senderName ?? input.senderUid;
  const range: string =
    input.from || input.to
      ? `${input.from ?? '…'} ~ ${input.to ?? '…'}`
      : serverText(locale, 'userExport.rangeAll');
  lines.push(`# ${serverText(locale, 'userExport.markdownTitle', { name: senderLabel })}`);
  lines.push('');
  lines.push(`- ${serverText(locale, 'userExport.senderLabel')}: ${senderLabel} (UID: ${input.senderUid})`);
  lines.push(`- ${serverText(locale, 'userExport.accountLabel')}: ${loaded.accountLabel}`);
  lines.push(`- ${serverText(locale, 'userExport.groupLabel')}: ${loaded.groupName}`);
  lines.push(`- ${serverText(locale, 'userExport.rangeLabel')}: ${range}`);
  lines.push(`- ${serverText(locale, 'userExport.countLabel')}: ${loaded.messages.length}`);
  if (stats.assetCount > 0) {
    lines.push(
      `- ${serverText(locale, 'userExport.assetCountLabel')}: ${stats.assetCount}${stats.failedAssetCount > 0 ? ` (${serverText(locale, 'userExport.failedAssetCount', { count: stats.failedAssetCount })})` : ''}`,
    );
  }
  if (loaded.truncated) {
    lines.push(`- *${serverText(locale, 'userExport.truncatedNotice')}*`);
  }
  lines.push('');

  for (const day of groupMessagesByDay(loaded.messages, timeZone, locale)) {
    lines.push(`## ${day.day}`);
    lines.push('');
    for (const message of day.messages) {
      lines.push(renderMessageMarkdown(message, imagePaths, failedKeys, timeZone, locale));
      lines.push('');
    }
  }
  return lines.join('\n');
}

// ── Image fetching ───────────────────────────────────────────────────────────

interface PlannedImage {
  key: string;
  fetchUrl: string;
  /** Zero-based index within its message for stable filenames. */
  index: number;
  message: UserExportMessage;
}

function planImageFetches(messages: UserExportMessage[]): PlannedImage[] {
  const planned: PlannedImage[] = [];
  for (const message of messages) {
    let index: number = 0;
    const seen = new Set<string>();
    for (const classified of message.assets.map(classifyAsset)) {
      if (classified.kind !== 'image' || !classified.fetchUrl) continue;
      const key: string = `${message.messageId}:${classified.asset.assetType}:${classified.asset.assetKey}`;
      if (seen.has(key)) continue;
      seen.add(key);
      index += 1;
      planned.push({ key, fetchUrl: classified.fetchUrl, index, message });
    }
  }
  return planned;
}

function retryableAssetStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

async function fetchOneExportImage(
  context: UserExportContext,
  input: UserExportInput,
  item: PlannedImage,
  ownerUserId: string,
  remainingBytes: number,
): Promise<
  | { item: PlannedImage; ok: true; buffer: Buffer; contentType: string }
  | { item: PlannedImage; ok: false; reason: string }
> {
  input.signal?.throwIfAborted();
  let lastReason: string = 'unknown error';
  for (let attempt: number = 1; attempt <= IMAGE_FETCH_MAX_ATTEMPTS; attempt += 1) {
    try {
      const response: Awaited<ReturnType<typeof proxyAsset>> = await proxyAsset(
        context,
        input.accountId,
        item.fetchUrl,
        {
          ownerUserId,
          signal: input.signal,
          maxBytes: Math.min(remainingBytes, ZIP_IMAGE_MAX_BYTES),
        },
      );
      const contentType: string = response.headers['content-type'] ?? '';
      if ((response.status === 200 || response.status === 206) && contentType.startsWith('image/')) {
        return { item, ok: true, buffer: response.body, contentType };
      }
      lastReason = `HTTP ${response.status}${contentType ? ` (${contentType})` : ''}`;
      if (!retryableAssetStatus(response.status)) break;
    } catch (error: unknown) {
      input.signal?.throwIfAborted();
      lastReason = errorMessage(error);
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ASSET_TOO_LARGE') break;
    }
    if (attempt < IMAGE_FETCH_MAX_ATTEMPTS) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, IMAGE_FETCH_RETRY_DELAY_MS * attempt));
    }
  }
  return { item, ok: false, reason: lastReason };
}

async function fetchExportImages(
  context: UserExportContext,
  input: UserExportInput,
  planned: PlannedImage[],
  ownerUserId: string,
): Promise<{ fetched: Map<string, MarkdownAssetPlan>; failed: Map<string, string> }> {
  const fetched = new Map<string, MarkdownAssetPlan>();
  const failed = new Map<string, string>();
  let next: number = 0;
  let retainedBytes: number = 0;
  // Keep all four slots useful when one image is slow or retrying. The proxy
  // also enforces a process-wide upstream limit; retries retain their backoff.
  async function worker(): Promise<void> {
    while (next < planned.length) {
      input.signal?.throwIfAborted();
      const item: PlannedImage = planned[next++]!;
      if (retainedBytes >= TOTAL_IMAGE_MAX_BYTES) {
        failed.set(item.key, 'SKIPPED: image budget exceeded');
        continue;
      }
      const result: Awaited<ReturnType<typeof fetchOneExportImage>> = await fetchOneExportImage(
        context,
        input,
        item,
        ownerUserId,
        TOTAL_IMAGE_MAX_BYTES - retainedBytes,
      );
      if (!result.ok) {
        failed.set(item.key, result.reason);
        continue;
      }
      if (retainedBytes + result.buffer.byteLength > TOTAL_IMAGE_MAX_BYTES) {
        failed.set(item.key, 'SKIPPED: image budget exceeded');
        continue;
      }
      retainedBytes += result.buffer.byteLength;
      const filename: string = `${item.message.messageId}-${item.index}.${safeAssetExtension(result.contentType, item.fetchUrl)}`;
      fetched.set(item.key, {
        path: `assets/${filename}`,
        buffer: result.buffer,
        messageId: item.message.messageId,
        index: item.index,
      });
    }
  }
  await Promise.all(Array.from({ length: Math.min(IMAGE_FETCH_CONCURRENCY, planned.length) }, worker));

  return { fetched, failed };
}

// ── Public API ───────────────────────────────────────────────────────────────

export async function buildUserMessagesExport(
  context: UserExportContext,
  input: UserExportInput & UserExportResolvedRange,
  ownerUserId: string,
): Promise<UserExportResult | null> {
  const loaded: LoadedExport | null = await loadUserExport(context, input, ownerUserId);
  if (!loaded || loaded.messages.length === 0) return null;

  input.signal?.throwIfAborted();
  const planned: PlannedImage[] = planImageFetches(loaded.messages);
  const { fetched, failed }: Awaited<ReturnType<typeof fetchExportImages>> = await fetchExportImages(
    context,
    input,
    planned,
    ownerUserId,
  );
  const { signal, ...renderInput }: UserExportInput & UserExportResolvedRange = input;
  return runExportWorker<UserExportResult>(
    'user',
    {
      input: renderInput,
      loaded,
      timeZone: context.config.timezone,
      fetched,
      failed,
    },
    signal,
  );
}

export interface UserRenderInput {
  input: UserExportInput;
  loaded: LoadedExport;
  timeZone: string;
  fetched: Map<string, MarkdownAssetPlan>;
  failed: Map<string, string>;
}

/** Runs in the export worker, with no database, HTTP application or account credentials. */
export async function renderUserExport({
  input,
  loaded,
  timeZone,
  fetched,
  failed,
}: UserRenderInput): Promise<UserExportResult> {
  if (input.format !== 'zip') throw new Error('UNSUPPORTED_EXPORT_FORMAT');
  // Structured cloning transports buffers as Uint8Array.
  for (const plan of fetched.values()) plan.buffer = Buffer.from(plan.buffer);
  const stem: string = safeFileStem(
    `user_${loaded.senderName ?? input.senderUid}_${input.senderUid}_${loaded.groupName}_${input.from ?? 'all'}_${input.to ?? 'now'}`,
  );

  const imagePaths = new Map<string, string>();
  const failedKeys = new Map<string, string>();
  const assetCount: number = fetched.size;

  for (const [key, plan] of fetched) imagePaths.set(key, plan.path);
  for (const [key, reason] of failed) failedKeys.set(key, reason);
  const failedAssetReasons: Record<string, number> = {};
  for (const reason of failed.values()) {
    const category: string = reason.startsWith('SKIPPED:')
      ? 'budget'
      : (reason.split(' ', 1)[0] ?? 'unknown');
    failedAssetReasons[category] = (failedAssetReasons[category] ?? 0) + 1;
  }
  if (failed.size > 0) {
    rootLogger.warn(
      {
        accountId: input.accountId,
        groupId: input.groupId,
        senderUid: input.senderUid,
        failedAssets: failed.size,
        failedAssetReasons,
        sample: [...failed.entries()].slice(0, 10),
      },
      'user export image failures',
    );
  }

  const markdown: string = buildMarkdownDocument(
    input,
    loaded,
    imagePaths,
    failedKeys,
    timeZone,
    input.locale,
    {
      assetCount,
      failedAssetCount: failed.size,
    },
  );

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const JSZip = require('jszip') as typeof import('jszip');
  const zip: import('jszip') = new JSZip();
  zip.file(`${stem}.md`, markdown);
  for (const plan of fetched.values()) {
    zip.file(plan.path, plan.buffer);
  }
  const body: Buffer<ArrayBufferLike> = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
  return {
    contentType: 'application/zip',
    filename: `${stem}.zip`,
    body,
    messageCount: loaded.messages.length,
    assetCount,
    failedAssetCount: failed.size,
    failedAssetReasons,
    truncated: loaded.truncated,
  };
}
