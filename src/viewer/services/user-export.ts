import { join } from 'node:path';
import type { FastifyReply } from 'fastify';
import type { ViewerContext } from '../context.js';
import type { SupportedLocale } from '../../i18n/locale.js';
import { serverText } from '../../i18n/server.js';
import { formatZonedDateTime } from '../../time.js';
import { WEIBO_AUDIO_FID_MARKER } from '../../types.js';
import { proxyAsset } from './weibo/asset-proxy.js';
import { compactMessages } from '../../utils/helpers.js';
import { normalizeApiQuote } from '../../weibo/quote-tree.js';
import type { ApiQuote } from '../../types.js';
import { rootLogger } from '../../logger.js';

// ── Types ────────────────────────────────────────────────────────────────────

export type UserExportFormat = 'pdf' | 'zip';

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
  /** Binary payload (PDF or ZIP). */
  body: Buffer;
  messageCount: number;
  assetCount: number;
  failedAssetCount: number;
  failedAssetReasons: Record<string, number>;
  truncated: boolean;
}

// ── Limits ───────────────────────────────────────────────────────────────────

/** Concurrent image fetches during one zip export. */
const IMAGE_FETCH_CONCURRENCY = 4;
/** Skip embedding an image into the PDF above this buffer size. */
const PDF_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** Bounded pause between image fetch batches to stay polite to the CDN. */
const IMAGE_FETCH_BATCH_DELAY_MS = 150;
const IMAGE_FETCH_BATCH_SIZE = 8;
const IMAGE_FETCH_MAX_ATTEMPTS = 3;
const IMAGE_FETCH_RETRY_DELAY_MS = 200;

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
  const fromType = byType[contentType.split(';', 1)[0]!.trim().toLowerCase()];
  if (fromType) return fromType;
  const match = url?.match(/\.([a-zA-Z0-9]{2,5})(?:[?#].*)?$/);
  if (match && /^[a-zA-Z0-9]{1,5}$/.test(match[1]!)) return match[1]!.toLowerCase();
  return 'jpg';
}

// ── Asset classification (mirrors the viewer's AssetRenderer logic) ─────────

const IMAGE_EXT = /\.(gif|png|jpe?g|webp|bmp|avif)(?:[?#].*)?$/i;
const VIDEO_EXT = /\.(mp4|mov|avi|mkv|webm|flv|m4v)$/i;
const AUDIO_EXT = /\.(mp3|aac|wav|m4a|ogg|oga|opus|amr|3gp)$/i;

interface ClassifiedAsset {
  asset: UserExportMessageAsset;
  kind: 'image' | 'video' | 'audio' | 'file' | 'other';
  /** URL the viewer proxy accepts for the binary payload (images only). */
  fetchUrl: string | null;
}

function classifyAsset(asset: UserExportMessageAsset): ClassifiedAsset {
  const name = asset.title || asset.assetKey || '';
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
  if (asset.assetType === 'video' || (asset.url && VIDEO_EXT.test(asset.url))) return { asset, kind: 'video', fetchUrl: asset.url };
  if (asset.assetType === 'file') return { asset, kind: 'file', fetchUrl: asset.url };
  return { asset, kind: 'other', fetchUrl: null };
}

// ── Message loading ──────────────────────────────────────────────────────────

interface LoadedExport {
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
  context: ViewerContext,
  accountId: string,
  groupId: string,
  messages: UserExportMessage[],
  ownerUserId: string,
): Promise<void> {
  const keys = [...new Set(messages
    .flatMap((message) => quoteNodes(message.quote))
    .map((quote) => quote.messageId)
    .filter((messageId): messageId is string => Boolean(messageId)))]
    .map((messageId) => ({ accountId, groupId, messageId }));
  if (keys.length === 0) return;

  const sourceRows = await context.db.messages.getMessagesByKeys(keys, ownerUserId);
  const senderById = new Map(sourceRows.map((row) => [
    String(row.messageId),
    typeof row.senderName === 'string' && row.senderName.trim()
      ? row.senderName
      : typeof row.senderUid === 'string' ? row.senderUid : null,
  ]));
  for (const quote of messages.flatMap((message) => quoteNodes(message.quote))) {
    if (!quote.sender && quote.messageId) quote.sender = senderById.get(quote.messageId) ?? null;
  }
}

async function loadUserExport(
  context: ViewerContext,
  input: UserExportInput & UserExportResolvedRange,
  ownerUserId: string,
): Promise<LoadedExport | null> {
  const { db } = context;
  const account = await db.accounts.getAccount(input.accountId, ownerUserId);
  if (!account) return null;
  const group = await db.groups.getGroup(input.accountId, input.groupId, ownerUserId);
  const result = await db.messages.listUserMessagesForExport({
    ownerUserId,
    accountId: input.accountId,
    groupId: input.groupId,
    senderUid: input.senderUid,
    from: input.fromTs,
    to: input.toTs,
  });
  const hydrated = result.rows;
  let senderName: string | null = null;
  for (const row of hydrated) {
    const name = row.senderName;
    if (typeof name === 'string' && name.trim()) {
      senderName = name;
      break;
    }
  }
  if (!senderName) {
    const profile = await db.users.getUserProfile(input.senderUid, ownerUserId);
    senderName = typeof profile?.screenName === 'string' && profile.screenName.trim() ? profile.screenName : null;
  }
  // Keep quote preparation identical to the browser API: compactMessages uses
  // the persisted normalized tree and only parses legacy envelope text when
  // the quote column is absent.
  const compacted = compactMessages(hydrated);
  const messages = compacted.map((row) => ({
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
    accountLabel: typeof account.screenName === 'string' && account.screenName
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
  let maxBackticks = 0;
  for (const match of text.matchAll(/`+/gu)) maxBackticks = Math.max(maxBackticks, match[0].length);
  const fence = '`'.repeat(Math.max(3, maxBackticks + 1));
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
  let node = normalizeApiQuote(message.quote);
  let depth = 0;
  while (node && depth <= 3) {
    // In the wire tree, node.sender names the author of node.nested.text.
    // node.text is the reply text shown as the current message body.
    const sourceText = node.nested?.text ?? node.quotedContent;
    if (sourceText) {
      const sender = node.sender
        || node.senderUid
        || node.nested?.sender
        || node.nested?.senderUid
        || serverText(locale, 'userExport.unknownSender');
      const prefix = '>'.repeat(depth + 1);
      const sourceLines = sourceText.split('\n');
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
  let node = normalizeApiQuote(message.quote);
  let depth = 0;
  while (node && depth <= 3) {
    const sourceText = node.nested?.text ?? node.quotedContent;
    if (sourceText) {
      const sender = node.sender
        || node.senderUid
        || node.nested?.sender
        || node.nested?.senderUid
        || serverText(locale, 'userExport.unknownSender');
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
  const time = message.messageTime != null ? formatZonedDateTime(message.messageTime, timeZone) : serverText(locale, 'userExport.unknownTime');
  const parts: string[] = [];

  const quotedSource = quoteSourceToMarkdown(message, locale);
  if (quotedSource) parts.push(quotedSource);

  // For a quote envelope the viewer displays quote.text as the current
  // message body, not the serialized envelope in messages.content.
  const content = (message.quote?.text ?? message.content ?? '').trim();
  if (content) parts.push(markdownLiteral(content));

  let assetIndex = 0;
  for (const classified of message.assets.map(classifyAsset)) {
    assetIndex += 1;
    const key = `${message.messageId}:${classified.asset.assetType}:${classified.asset.assetKey}`;
    const path = imagePaths.get(key);
    if (path) {
      parts.push(`![${serverText(locale, 'userExport.imageAlt')} ${message.messageId}-${assetIndex}](${path})`);
      continue;
    }
    if (classified.kind === 'image') {
      const url = classified.asset.url ?? classified.fetchUrl;
      if (failedKeys.has(key) || !url) {
        const reason = failedKeys.get(key);
        const skipped = reason?.startsWith('SKIPPED:') === true;
        const label = reason
          ? `${serverText(locale, skipped ? 'userExport.imageSkipped' : 'userExport.imageFailed')}: ${reason.replace(/^SKIPPED:\s*/u, '')}`
          : serverText(locale, 'userExport.imageFailed');
        parts.push(`[${label}](${url ?? classified.asset.assetKey})`);
      } else {
        parts.push(`[${serverText(locale, 'userExport.imageAlt')} ${message.messageId}-${assetIndex}](${url})`);
      }
      continue;
    }
    if (classified.kind === 'video') {
      const url = classified.asset.url ?? '';
      parts.push(url ? `[${serverText(locale, 'userExport.videoAttachment')}](${url})` : serverText(locale, 'userExport.videoAttachment'));
      continue;
    }
    if (classified.kind === 'audio') {
      const url = classified.asset.url ?? '';
      parts.push(url ? `[${serverText(locale, 'userExport.audioAttachment')}](${url})` : serverText(locale, 'userExport.audioAttachment'));
      continue;
    }
    if (classified.kind === 'file') {
      const label = classified.asset.title || classified.asset.assetKey;
      const url = classified.asset.url ?? '';
      parts.push(url ? `[${serverText(locale, 'userExport.fileAttachment')}: ${label}](${url})` : `${serverText(locale, 'userExport.fileAttachment')}: ${label}`);
    }
  }

  if (message.isRecalled) {
    parts.push(`*${serverText(locale, 'userExport.recalled')}*`);
  }

  const body = parts.filter(Boolean).join('\n\n') || `*${serverText(locale, 'userExport.noTextContent')}*`;
  return `#### ${time} · \`${message.messageId}\`\n\n${body}`;
}

function groupMessagesByDay(messages: UserExportMessage[], timeZone: string, locale: SupportedLocale): Array<{ day: string; messages: UserExportMessage[] }> {
  const groups: Array<{ day: string; messages: UserExportMessage[] }> = [];
  const index = new Map<string, { day: string; messages: UserExportMessage[] }>();
  for (const message of messages) {
    const day = message.messageTime != null
      ? formatZonedDateTime(message.messageTime, timeZone).slice(0, 10)
      : serverText(locale, 'userExport.unknownTime');
    let bucket = index.get(day);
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
  const senderLabel = loaded.senderName ?? input.senderUid;
  const range = input.from || input.to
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
    lines.push(`- ${serverText(locale, 'userExport.assetCountLabel')}: ${stats.assetCount}${stats.failedAssetCount > 0 ? ` (${serverText(locale, 'userExport.failedAssetCount', { count: stats.failedAssetCount })})` : ''}`);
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
    let index = 0;
    const seen = new Set<string>();
    for (const classified of message.assets.map(classifyAsset)) {
      if (classified.kind !== 'image' || !classified.fetchUrl) continue;
      const key = `${message.messageId}:${classified.asset.assetType}:${classified.asset.assetKey}`;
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
  context: ViewerContext,
  input: UserExportInput,
  item: PlannedImage,
  ownerUserId: string,
): Promise<
  | { item: PlannedImage; ok: true; buffer: Buffer; contentType: string }
  | { item: PlannedImage; ok: false; reason: string }
> {
  let lastReason = 'unknown error';
  for (let attempt = 1; attempt <= IMAGE_FETCH_MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await proxyAsset(context, input.accountId, item.fetchUrl, { ownerUserId });
      const contentType = response.headers['content-type'] ?? '';
      if ((response.status === 200 || response.status === 206) && contentType.startsWith('image/')) {
        return { item, ok: true, buffer: response.body, contentType };
      }
      lastReason = `HTTP ${response.status}${contentType ? ` (${contentType})` : ''}`;
      if (!retryableAssetStatus(response.status)) break;
    } catch (error) {
      lastReason = errorMessage(error);
    }
    if (attempt < IMAGE_FETCH_MAX_ATTEMPTS) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, IMAGE_FETCH_RETRY_DELAY_MS * attempt));
    }
  }
  return { item, ok: false, reason: lastReason };
}

async function fetchExportImages(
  context: ViewerContext,
  input: UserExportInput,
  planned: PlannedImage[],
  ownerUserId: string,
): Promise<{ fetched: Map<string, MarkdownAssetPlan>; failed: Map<string, string> }> {
  const fetched = new Map<string, MarkdownAssetPlan>();
  const failed = new Map<string, string>();
  let processed = 0;

  for (let start = 0; start < planned.length; start += IMAGE_FETCH_CONCURRENCY) {
    const batch = planned.slice(start, start + IMAGE_FETCH_CONCURRENCY);
    // eslint-disable-next-line no-await-in-loop
    const results = await Promise.all(batch.map((item) => fetchOneExportImage(context, input, item, ownerUserId)));

    for (const result of results) {
      if (!result.ok) {
        failed.set(result.item.key, result.reason);
        continue;
      }
      const filename = `${result.item.message.messageId}-${result.item.index}.${safeAssetExtension(result.contentType, result.item.fetchUrl)}`;
      fetched.set(result.item.key, {
        path: `assets/${filename}`,
        buffer: result.buffer,
        messageId: result.item.message.messageId,
        index: result.item.index,
      });
    }

    processed += batch.length;
    if (processed % IMAGE_FETCH_BATCH_SIZE === 0 && start + IMAGE_FETCH_CONCURRENCY < planned.length) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, IMAGE_FETCH_BATCH_DELAY_MS));
    }
  }

  return { fetched, failed };
}

// ── Public API ───────────────────────────────────────────────────────────────

export async function buildUserMessagesExport(
  context: ViewerContext,
  input: UserExportInput & UserExportResolvedRange,
  ownerUserId: string,
): Promise<UserExportResult | null> {
  const loaded = await loadUserExport(context, input, ownerUserId);
  if (!loaded || loaded.messages.length === 0) return null;

  const { timezone: timeZone } = context.config;
  const stem = safeFileStem(`user_${loaded.senderName ?? input.senderUid}_${input.senderUid}_${loaded.groupName}_${input.from ?? 'all'}_${input.to ?? 'now'}`);

  const planned = planImageFetches(loaded.messages);
  const imagePaths = new Map<string, string>();
  const failedKeys = new Map<string, string>();
  let assetCount = 0;

  if (input.format === 'zip') {
    const { fetched, failed } = await fetchExportImages(context, input, planned, ownerUserId);
    for (const [key, plan] of fetched) imagePaths.set(key, plan.path);
    for (const [key, reason] of failed) failedKeys.set(key, reason);
    assetCount = fetched.size;
    const failedAssetReasons: Record<string, number> = {};
    for (const reason of failed.values()) {
      const category = reason.startsWith('SKIPPED:') ? 'budget' : reason.split(' ', 1)[0] ?? 'unknown';
      failedAssetReasons[category] = (failedAssetReasons[category] ?? 0) + 1;
    }
    if (failed.size > 0) {
      rootLogger.warn({
        accountId: input.accountId,
        groupId: input.groupId,
        senderUid: input.senderUid,
        failedAssets: failed.size,
        failedAssetReasons,
        sample: [...failed.entries()].slice(0, 10),
      }, 'user export image failures');
    }

    const markdown = buildMarkdownDocument(input, loaded, imagePaths, failedKeys, timeZone, input.locale, {
      assetCount,
      failedAssetCount: failed.size,
    });

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const JSZip = require('jszip') as typeof import('jszip');
    const zip = new JSZip();
    zip.file(`${stem}.md`, markdown);
    for (const plan of fetched.values()) {
      zip.file(plan.path, plan.buffer);
    }
    const body = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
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

  // PDF: images fetched up front, embedded inline and downscaled to page width.
  const pdf = await buildUserMessagesPdf(input, loaded, context, planned, ownerUserId);
  return {
    contentType: 'application/pdf',
    filename: `${stem}.pdf`,
    body: pdf.body,
    messageCount: loaded.messages.length,
    assetCount: pdf.embeddedImages,
    failedAssetCount: pdf.skippedImages,
    failedAssetReasons: pdf.skippedImages > 0 ? { pdf: pdf.skippedImages } : {},
    truncated: loaded.truncated,
  };
}

// ── PDF rendering ────────────────────────────────────────────────────────────

const PDF_PAGE_WIDTH = 595.28;
const PDF_PAGE_HEIGHT = 841.89;
const PDF_MARGIN = 50;
const PDF_BOTTOM_LIMIT = PDF_PAGE_HEIGHT - PDF_MARGIN - 20;
const PDF_FOOTER_Y = PDF_PAGE_HEIGHT - 24;
const PDF_CONTENT_WIDTH = PDF_PAGE_WIDTH - PDF_MARGIN * 2;

async function buildUserMessagesPdf(
  input: UserExportInput,
  loaded: LoadedExport,
  context: ViewerContext,
  planned: PlannedImage[],
  ownerUserId: string,
): Promise<{ body: Buffer; embeddedImages: number; skippedImages: number }> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const PDFDocument = require('pdfkit') as typeof import('pdfkit');
  const doc: InstanceType<typeof PDFDocument> = new PDFDocument({
    size: [PDF_PAGE_WIDTH, PDF_PAGE_HEIGHT],
    margins: { top: PDF_MARGIN, bottom: PDF_MARGIN, left: PDF_MARGIN, right: PDF_MARGIN },
    bufferPages: true,
    info: {
      Title: `Weibo group messages - ${loaded.senderName ?? input.senderUid}`,
      Creator: 'weibogroup',
    },
  });
  const fontsDir = join(context.publicDir, 'fonts');
  doc.registerFont('NotoSansSC', join(fontsDir, 'NotoSansSC-Regular.ttf'));
  doc.registerFont('NotoSansSC-Bold', join(fontsDir, 'NotoSansSC-Bold.ttf'));

  const { timezone: timeZone } = context.config;
  const locale = input.locale;
  let cursorY = PDF_MARGIN;

  const ensureSpace = (height: number): void => {
    if (cursorY + height > PDF_BOTTOM_LIMIT) {
      doc.addPage();
      cursorY = PDF_MARGIN;
    }
  };

  const drawText = (text: string, options: {
    font?: 'NotoSansSC' | 'NotoSansSC-Bold';
    size?: number;
    color?: string;
    gapAfter?: number;
  } = {}): void => {
    const font = options.font ?? 'NotoSansSC';
    const size = options.size ?? 10;
    const color = options.color ?? '#323232';
    const height = doc.font(font).fontSize(size).heightOfString(text || ' ', { width: PDF_CONTENT_WIDTH });
    ensureSpace(height);
    doc.font(font).fontSize(size).fillColor(color).text(text, PDF_MARGIN, cursorY, { width: PDF_CONTENT_WIDTH });
    cursorY = doc.y + (options.gapAfter ?? 4);
  };

  const senderLabel = loaded.senderName ?? input.senderUid;
  drawText(`${serverText(locale, 'userExport.pdfTitle', { name: senderLabel })}`, { font: 'NotoSansSC-Bold', size: 16, color: '#1e1e1e', gapAfter: 6 });
  const range = input.from || input.to
    ? `${input.from ?? '…'} ~ ${input.to ?? '…'}`
    : serverText(locale, 'userExport.rangeAll');
  drawText(`${serverText(locale, 'userExport.senderLabel')}: ${senderLabel} (UID: ${input.senderUid})`, { size: 9, color: '#787878', gapAfter: 1 });
  drawText(`${serverText(locale, 'userExport.accountLabel')}: ${loaded.accountLabel} · ${serverText(locale, 'userExport.groupLabel')}: ${loaded.groupName}`, { size: 9, color: '#787878', gapAfter: 1 });
  drawText(`${serverText(locale, 'userExport.rangeLabel')}: ${range} · ${serverText(locale, 'userExport.countLabel')}: ${loaded.messages.length}`, { size: 9, color: '#787878', gapAfter: 10 });

  // Prefetch images (same budget rules as zip) so a failed fetch degrades to a
  // textual link instead of aborting the document halfway.
  const { fetched } = await fetchExportImages(context, input, planned, ownerUserId);
  const buffersByMessage = new Map<string, Array<{ index: number; buffer: Buffer }>>();
  for (const plan of fetched.values()) {
    const bucket = buffersByMessage.get(plan.messageId) ?? [];
    bucket.push({ index: plan.index, buffer: plan.buffer });
    buffersByMessage.set(plan.messageId, bucket);
  }
  for (const bucket of buffersByMessage.values()) bucket.sort((a, b) => a.index - b.index);

  let embeddedImages = 0;
  let skippedImages = 0;

  for (const day of groupMessagesByDay(loaded.messages, timeZone, locale)) {
    cursorY += 8;
    drawText(day.day, { font: 'NotoSansSC-Bold', size: 12, color: '#282828', gapAfter: 6 });

    for (const message of day.messages) {
      const time = message.messageTime != null ? formatZonedDateTime(message.messageTime, timeZone) : serverText(locale, 'userExport.unknownTime');

      const quoteLine = quoteSourceToPlainText(message, locale);
      if (quoteLine) {
        const height = doc.font('NotoSansSC').fontSize(9).heightOfString(quoteLine, { width: PDF_CONTENT_WIDTH - 10 });
        ensureSpace(height + 2);
        doc.font('NotoSansSC').fontSize(9).fillColor('#787878')
          .text(quoteLine, PDF_MARGIN + 10, cursorY, { width: PDF_CONTENT_WIDTH - 10 });
        cursorY = doc.y + 2;
      }

      const content = (message.quote?.text ?? message.content ?? '').trim();
      if (content) {
        drawText(content, { size: 10, gapAfter: 2 });
      }

      for (const image of buffersByMessage.get(message.messageId) ?? []) {
        if (image.buffer.byteLength > PDF_IMAGE_MAX_BYTES) {
          skippedImages += 1;
          continue;
        }
        try {
          // openImage exists at runtime but not in @types/pdfkit; sizing and
          // decoding happen inside try so unsupported formats degrade to text.
          const openImage = (doc as unknown as { openImage(src: Buffer): { width: number; height: number } }).openImage;
          const dims = openImage.call(doc, image.buffer);
          const scale = Math.min(1, PDF_CONTENT_WIDTH / Math.max(1, dims.width));
          const drawHeight = dims.height * scale;
          ensureSpace(drawHeight + 6);
          doc.image(image.buffer, PDF_MARGIN, cursorY, { width: dims.width * scale });
          cursorY = doc.y + 6;
          embeddedImages += 1;
        } catch {
          skippedImages += 1;
        }
      }

      // Non-image attachments and recall notices are textual in the PDF.
      for (const classified of message.assets.map(classifyAsset)) {
        if (classified.kind === 'image') continue;
        const label = attachmentLabel(classified, locale);
        if (label) drawText(label, { size: 9, color: '#787878', gapAfter: 1 });
      }
      if (message.isRecalled) {
        drawText(serverText(locale, 'userExport.recalled'), { size: 9, color: '#969696', gapAfter: 1 });
      }
      if (!content && !message.quote && (buffersByMessage.get(message.messageId) ?? []).length === 0) {
        drawText(serverText(locale, 'userExport.noTextContent'), { size: 9, color: '#969696', gapAfter: 1 });
      }

      drawText(`${time} · ${message.messageId}`, { size: 8, color: '#a0a0a0', gapAfter: 6 });
    }
  }

  const range2 = doc.bufferedPageRange();
  for (let pageIndex = 0; pageIndex < range2.count; pageIndex += 1) {
    doc.switchToPage(pageIndex);
    doc.font('NotoSansSC').fontSize(9).fillColor('#a0a0a0');
    const text = `${pageIndex + 1} / ${range2.count}`;
    const textWidth = doc.widthOfString(text);
    doc.text(text, (PDF_PAGE_WIDTH - textWidth) / 2, PDF_FOOTER_Y, { lineBreak: false });
  }
  doc.end();

  const body = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  return { body, embeddedImages, skippedImages };
}

function attachmentLabel(classified: ClassifiedAsset, locale: SupportedLocale): string | null {
  const label = classified.asset.title || classified.asset.assetKey || '';
  const url = classified.asset.url ?? '';
  switch (classified.kind) {
    case 'video':
      return `${serverText(locale, 'userExport.videoAttachment')}${url ? `: ${url}` : ''}`;
    case 'audio':
      return `${serverText(locale, 'userExport.audioAttachment')}${url ? `: ${url}` : ''}`;
    case 'file':
      return `${serverText(locale, 'userExport.fileAttachment')}: ${label}`;
    default:
      return null;
  }
}

// ── Reply helper ─────────────────────────────────────────────────────────────

export function sendUserMessagesExport(reply: FastifyReply, result: UserExportResult): FastifyReply {
  reply.header('content-type', result.contentType);
  reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`);
  reply.header('x-result-count', String(result.messageCount));
  reply.header('x-result-truncated', String(result.truncated));
  reply.header('x-export-assets', String(result.assetCount));
  reply.header('x-export-failed-assets', String(result.failedAssetCount));
  return reply.send(result.body);
}
