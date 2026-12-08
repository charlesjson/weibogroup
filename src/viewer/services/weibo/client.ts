import { createHash } from 'node:crypto';
import { createWriteStream, type Stats } from 'node:fs';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { createFile, type MP4BoxBuffer } from 'mp4box';
import type { GroupUpdateEvent } from '../../../types.js';
import type { ChatDatabase } from '../../../db/index.js';
export interface WeiboClientContext {
  db: Pick<ChatDatabase, 'accounts' | 'heartbeats' | 'commands'>;
}
import {
  recallMessageUrl,
  sendMessageUrl,
  uploadFileUrl,
  uploadInitUrl,
  uploadVideoChunkUrl,
  uploadVideoInitUrl,
  WEIBO_SOURCE,
} from '../../../weibo/urls.js';
import {
  createWebImHandshakePayload,
  webImHandshakeUrl,
  type WebImHttpRequest,
  type WebImHttpResponse,
} from '../../../weibo/webim.js';
import { isRecord } from '../../../utils/helpers.js';
import { weiboHttpUserAgent } from '../../../weibo/urls.js';
import { cookieHeaderFor } from './cookies.js';
import { requestWebImHandshake } from './webimTransport.js';
import { rootLogger } from '../../../logger.js';
import type { WorkerHeartbeatRecord } from '../../../db/types.js';

const DEFAULT_COMMAND_WAIT_TIMEOUT_MS = 5000 satisfies number;
const DEFAULT_WEIBO_FETCH_TIMEOUT_MS: number = Number(process.env.WEIBO_REQUEST_TIMEOUT_MS || 30_000);
const UPLOAD_WEIBO_FETCH_TIMEOUT_MS = 60_000 satisfies number;
const HEARTBEAT_STALE_SECONDS = 90 satisfies number;
const WEBCHAT_ORIGIN = 'https://api.weibo.com' satisfies string;
const WEBCHAT_REFERER = 'https://api.weibo.com/chat' satisfies string;
const WEBCHAT_REQUEST_HEADERS = {
  origin: WEBCHAT_ORIGIN,
  'accept-language': 'zh-CN,zh;q=0.9',
} as const;

interface WeiboFetchInit {
  method?: string;
  body?: string | FormData | Buffer;
  contentType?: string;
  headers?: Record<string, string>;
  cookieOptional?: boolean;
  timeoutMs?: number;
}

export interface VideoMetadata {
  width: number;
  height: number;
  duration: number;
}

export class InvalidVideoMetadataError extends Error {
  readonly statusCode = 400 satisfies number;
  readonly code = 'INVALID_VIDEO_METADATA' satisfies string;

  constructor(message: string) {
    super(message);
    this.name = 'InvalidVideoMetadataError';
  }
}

export class EmptyFileError extends Error {
  readonly statusCode = 400 satisfies number;
  readonly code = 'EMPTY_FILE' satisfies string;

  constructor(message = 'File must not be empty') {
    super(message);
    this.name = 'EmptyFileError';
  }
}

export interface WeiboTransport {
  request(requestUrl: URL, init: WebImHttpRequest): Promise<WebImHttpResponse>;
}

const DEFAULT_WEIBO_TRANSPORT: WeiboTransport = {
  request: async (requestUrl, init) => {
    if (requestUrl.href === webImHandshakeUrl().href) {
      return requestWebImHandshake(init);
    }
    const timeoutMs: number =
      typeof init.timeoutMs === 'number' && Number.isFinite(init.timeoutMs) && init.timeoutMs > 0
        ? init.timeoutMs
        : DEFAULT_WEIBO_FETCH_TIMEOUT_MS;
    return fetch(requestUrl, {
      method: init.method,
      headers: init.headers,
      body: init.body as BodyInit | undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  },
};

export class CrawlCommandTimeoutError extends Error {
  readonly statusCode = 504 satisfies number;
  readonly code = 'CRAWL_COMMAND_TIMEOUT' satisfies string;

  constructor(message: string) {
    super(message);
    this.name = 'CrawlCommandTimeoutError';
  }
}

function commandWaitTimeoutMs(): number {
  const raw: number = Number(process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS || DEFAULT_COMMAND_WAIT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_COMMAND_WAIT_TIMEOUT_MS;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function commandTimeoutHint(context: WeiboClientContext, accountId: string): Promise<string> {
  const account: Record<string, unknown> | undefined = await context.db.accounts
    .getAccount(accountId)
    .catch(() => undefined);
  const workerKey: string = String(account?.configId || accountId);
  const heartbeat: WorkerHeartbeatRecord | undefined = await context.db.heartbeats
    .getHeartbeat(workerKey)
    .catch(() => undefined);
  if (!heartbeat) return `no collector heartbeat for ${workerKey}`;
  const now: number = Math.floor(Date.now() / 1000);
  const age: number = Math.max(0, now - heartbeat.lastBeatAt);
  if (age > HEARTBEAT_STALE_SECONDS) return `collector heartbeat for ${workerKey} is stale (${age}s old)`;
  return `collector heartbeat for ${workerKey} is ${age}s old; session=${heartbeat.sessionStatus}; breaker=${heartbeat.breakerState}`;
}

async function waitForCommandResult(
  context: WeiboClientContext,
  commandId: number,
  accountId: string,
): Promise<unknown> {
  const deadline: number = Date.now() + commandWaitTimeoutMs();
  while (Date.now() < deadline) {
    const command: Awaited<ReturnType<typeof context.db.commands.getCommand>> =
      await context.db.commands.getCommand(commandId);
    if (command?.status === 'succeeded') return command.resultJson;
    if (command?.status === 'expired') {
      throw new CrawlCommandTimeoutError(
        `${command.error || 'crawl command expired'}: ${await commandTimeoutHint(context, accountId)}`,
      );
    }
    if (command?.status === 'failed') {
      throw new Error(command.error || 'crawl command failed');
    }
    await sleep(100);
  }
  await context.db.commands.expireStale().catch(() => 0);
  throw new CrawlCommandTimeoutError(
    `crawl command timed out waiting for collector: ${await commandTimeoutHint(context, accountId)}`,
  );
}

async function recordExternalWeiboRequest(context: WeiboClientContext, accountId: string): Promise<void> {
  const account: Record<string, unknown> | undefined = await context.db.accounts.getAccount(accountId);
  const workerKey: string = String(account?.configId || accountId);
  await context.db.heartbeats.recordExternalRequest(workerKey).catch(() => undefined);
}

/**
 * Fetch JSON from a Weibo chat endpoint using the account's stored cookies.
 * Throws with a useful message when cookies are missing or the response is not
 * valid JSON / not OK.
 */
export async function fetchWeiboJson(
  context: WeiboClientContext,
  accountId: string,
  requestUrl: URL,
  init?: WeiboFetchInit,
  transport: WeiboTransport = DEFAULT_WEIBO_TRANSPORT,
): Promise<unknown> {
  const account: Record<string, unknown> | undefined = await context.db.accounts.getAccount(accountId);
  if (!account) throw new Error('Account not found');
  if (account.archivedAt != null) throw new Error('Account is archived');

  const cookie: string = cookieHeaderFor(account, requestUrl);
  if (!cookie && !init?.cookieOptional)
    throw new Error('No saved Weibo cookies for this account. Run collector after logging in.');

  const requestInit: WebImHttpRequest = {
    method: init?.method || 'GET',
    headers: {
      ...(cookie ? { cookie } : {}),
      referer: WEBCHAT_REFERER,
      'user-agent': weiboHttpUserAgent(),
      accept: 'application/json, text/plain, */*',
      ...(init?.contentType ? { 'content-type': init.contentType } : {}),
      ...init?.headers,
    },
    body: init?.body,
    ...(init?.timeoutMs !== undefined ? { timeoutMs: init.timeoutMs } : {}),
  };
  await recordExternalWeiboRequest(context, accountId);
  const response: WebImHttpResponse = await transport.request(requestUrl, requestInit);

  const raw: string = await response.text();
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    throw new Error(raw || `HTTP ${response.status} ${response.statusText}`);
  }

  if (!response.ok) {
    const upstreamError: unknown = isRecord(parsed) ? parsed.error : undefined;
    throw new Error(
      upstreamError == null ? `HTTP ${response.status} ${response.statusText}` : String(upstreamError),
    );
  }
  return parsed;
}

async function fetchWebchatClientId(
  context: WeiboClientContext,
  accountId: string,
  transport: WeiboTransport,
): Promise<string> {
  const response: unknown = await fetchWeiboJson(
    context,
    accountId,
    webImHandshakeUrl(),
    {
      method: 'POST',
      body: JSON.stringify(createWebImHandshakePayload()),
      contentType: 'application/json;charset=UTF-8',
      headers: WEBCHAT_REQUEST_HEADERS,
    },
    transport,
  );
  const handshake: unknown = Array.isArray(response) ? response[0] : undefined;
  if (
    !isRecord(handshake) ||
    handshake.successful !== true ||
    typeof handshake.clientId !== 'string' ||
    !handshake.clientId
  ) {
    throw new Error('WebIM handshake did not return a clientId');
  }
  return handshake.clientId;
}

function encodeWebFormComponent(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeWebForm(fields: ReadonlyArray<readonly [string, string]>): string {
  return fields
    .map(([name, value]) => `${encodeWebFormComponent(name)}=${encodeWebFormComponent(value)}`)
    .join('&');
}

export async function syncLatestGroupMessages(
  context: WeiboClientContext,
  accountId: string,
  groupId: string,
): Promise<{ newestMessageId?: string; lastMessageTime?: number }> {
  const command: Awaited<ReturnType<typeof context.db.commands.enqueueCommand>> =
    await context.db.commands.enqueueCommand({
      accountId,
      groupId,
      kind: 'sync-latest',
      payloadJson: { count: 20 },
      ttlSeconds: Math.ceil(commandWaitTimeoutMs() / 1000),
    });
  return (await waitForCommandResult(context, command.id, accountId)) as {
    newestMessageId?: string;
    lastMessageTime?: number;
  };
}

type SendSyncCallback = (event: GroupUpdateEvent) => void;

function syncSentMessageInBackground(
  context: WeiboClientContext,
  accountId: string,
  groupId: string,
  fallbackMessageId: string | undefined,
  onSynced?: SendSyncCallback,
): void {
  void syncLatestGroupMessages(context, accountId, groupId)
    .then((synced): void => {
      onSynced?.({
        type: 'group-updated',
        accountId,
        groupId,
        newestMessageId: synced.newestMessageId ?? fallbackMessageId,
        lastMessageTime: synced.lastMessageTime,
        source: 'viewer-send',
      });
    })
    .catch((error: unknown): void => {
      rootLogger.warn({ err: error, accountId, groupId }, 'background sent-message sync failed');
    });
}

export async function fetchOlderGroupMessages(
  context: WeiboClientContext,
  accountId: string,
  groupId: string,
  count: number,
): Promise<{ fetched: number; oldestMid?: string; exhausted: boolean }> {
  const command: Awaited<ReturnType<typeof context.db.commands.enqueueCommand>> =
    await context.db.commands.enqueueCommand({
      accountId,
      groupId,
      kind: 'fetch-older',
      payloadJson: { count },
      ttlSeconds: Math.ceil(commandWaitTimeoutMs() / 1000),
    });
  return (await waitForCommandResult(context, command.id, accountId)) as {
    fetched: number;
    oldestMid?: string;
    exhausted: boolean;
  };
}

export async function sendGroupTextMessage(
  context: WeiboClientContext,
  accountId: string,
  groupId: string,
  content: string,
  transport: WeiboTransport = DEFAULT_WEIBO_TRANSPORT,
  onSynced?: SendSyncCallback,
): Promise<GroupUpdateEvent> {
  const clientId: string = await fetchWebchatClientId(context, accountId, transport);
  const url: URL = sendMessageUrl();
  const body: string = encodeWebForm([
    ['setTimeout', '50'],
    ['content', content],
    ['id', groupId],
    ['media_type', '0'],
    ['annotations', JSON.stringify({ webchat: 1, clientid: clientId })],
    ['is_encoded', '0'],
    ['source', WEIBO_SOURCE],
  ]);

  const responseBody: unknown = await fetchWeiboJson(
    context,
    accountId,
    url,
    {
      method: 'POST',
      body,
      contentType: 'application/x-www-form-urlencoded',
      headers: WEBCHAT_REQUEST_HEADERS,
    },
    transport,
  );
  const result: Record<string, unknown> = isRecord(responseBody) ? responseBody : {};

  if (result?.error) throw new Error(String(result.error));
  const newestMessageId: string | undefined = result?.mid == null ? undefined : String(result.mid);
  syncSentMessageInBackground(context, accountId, groupId, newestMessageId, onSynced);

  return {
    type: 'group-updated',
    accountId,
    groupId,
    newestMessageId,
    source: 'viewer-send',
  };
}

export async function recallGroupMessage(
  context: WeiboClientContext,
  accountId: string,
  groupId: string,
  messageId: string,
  transport: WeiboTransport = DEFAULT_WEIBO_TRANSPORT,
  onSynced?: SendSyncCallback,
): Promise<GroupUpdateEvent> {
  const url: URL = recallMessageUrl();
  const body: string = encodeWebForm([
    ['gid', groupId],
    ['mid', messageId],
    ['source', WEIBO_SOURCE],
  ]);

  const responseBody: unknown = await fetchWeiboJson(
    context,
    accountId,
    url,
    {
      method: 'POST',
      body,
      contentType: 'application/x-www-form-urlencoded',
      headers: WEBCHAT_REQUEST_HEADERS,
    },
    transport,
  );
  const result: Record<string, unknown> = isRecord(responseBody) ? responseBody : {};

  if (result?.error) throw new Error(String(result.error));
  syncSentMessageInBackground(context, accountId, groupId, undefined, onSynced);

  return {
    type: 'group-updated',
    accountId,
    groupId,
    source: 'viewer-recall',
  };
}

const IMAGE_ATTACHMENT_TYPE = 'dm_attachment_pic' satisfies string;
const VIDEO_ATTACHMENT_TYPE = 'dm_attachment_video' satisfies string;
const FILE_ATTACHMENT_TYPE = 'dm_attachment_default' satisfies string;
const DEFAULT_FILE_CHUNK_KB = 256 satisfies number;

function describeUploadFailure(response: Record<string, unknown>): string {
  const keys: string = Object.keys(response).sort().join(',') || '(none)';
  const details: string = ['code', 'error', 'msg', 'message']
    .flatMap((key: string): string[] => {
      const value: unknown = response[key];
      return typeof value === 'string' || typeof value === 'number' ? [`${key}=${String(value)}`] : [];
    })
    .join(' ');
  return `response keys: ${keys}${details ? `; ${details}` : ''}`;
}

function positiveInteger(value: unknown): number | undefined {
  const parsed: number = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

async function readMp4Metadata(filePath: string, bytes: number): Promise<VideoMetadata> {
  const parser: ReturnType<typeof createFile> = createFile();
  const handle: Awaited<ReturnType<typeof open>> = await open(filePath, 'r');
  let metadata: VideoMetadata | undefined;
  parser.onReady = (info): void => {
    const track: (typeof info.videoTracks)[number] = info.videoTracks[0];
    const width: number = track?.video?.width ?? track?.track_width ?? 0;
    const height: number = track?.video?.height ?? track?.track_height ?? 0;
    metadata = { width, height, duration: info.timescale > 0 ? info.duration / info.timescale : 0 };
  };
  try {
    const chunkBytes: number = 1024 * 1024;
    for (let offset: number = 0; offset < bytes && !metadata; offset += chunkBytes) {
      const length: number = Math.min(chunkBytes, bytes - offset);
      const chunk: Buffer = Buffer.allocUnsafe(length);
      await handle.read(chunk, 0, length, offset);
      const arrayBuffer = chunk.buffer.slice(
        chunk.byteOffset,
        chunk.byteOffset + chunk.byteLength,
      ) as MP4BoxBuffer;
      arrayBuffer.fileStart = offset;
      parser.appendBuffer(arrayBuffer, offset + length >= bytes);
    }
  } finally {
    await handle.close();
    parser.stop();
  }
  if (!metadata) throw new InvalidVideoMetadataError('Could not read MP4 metadata');
  return metadata;
}

function validVideoMetadata(metadata: VideoMetadata): boolean {
  return (
    Number.isFinite(metadata.width) &&
    metadata.width > 0 &&
    Number.isFinite(metadata.height) &&
    metadata.height > 0 &&
    Number.isFinite(metadata.duration) &&
    metadata.duration > 0 &&
    metadata.duration < 300
  );
}

/**
 * Upload an image to the group chat's file platform and return the new fid.
 * Mirrors the webchat client flow: preflight (fileplatform/init.json) to get
 * a file token, then a multipart chunk upload (uploadx.json) which returns the
 * fid used by sendGroupImageMessage.
 */
export async function uploadGroupImage(
  context: WeiboClientContext,
  accountId: string,
  groupId: string,
  image: Buffer,
  fileName: string,
  transport: WeiboTransport = DEFAULT_WEIBO_TRANSPORT,
): Promise<string> {
  const md5: string = createHash('md5').update(image).digest('hex');
  const extprops: string = JSON.stringify({ uploadType: 3, recipientId: groupId });

  const initBody: string = encodeWebForm([
    ['extprops', extprops],
    ['length', String(image.length)],
    ['name', fileName],
    ['type', IMAGE_ATTACHMENT_TYPE],
    ['md5', md5],
    ['check', md5],
    ['source', WEIBO_SOURCE],
  ]);
  const initResponse: unknown = await fetchWeiboJson(
    context,
    accountId,
    uploadInitUrl(),
    {
      method: 'POST',
      body: initBody,
      contentType: 'application/x-www-form-urlencoded',
      headers: WEBCHAT_REQUEST_HEADERS,
    },
    transport,
  );
  const initResult: Record<string, unknown> = isRecord(initResponse) ? initResponse : {};
  const fileToken: string = typeof initResult.fileToken === 'string' ? initResult.fileToken : '';
  if (!fileToken) throw new Error('Weibo upload preflight did not return a file token');

  const form: FormData = new FormData();
  form.append('name', fileName);
  form.append('chunk', '0');
  form.append('chunks', '1');
  form.append('source', WEIBO_SOURCE);
  form.append('filelength', '');
  form.append('filecheck', '');
  form.append('filetoken', fileToken);
  form.append('startloc', '0');
  form.append('selectId', groupId);
  form.append('percent', '');
  form.append('file', new Blob([new Uint8Array(image)]), fileName);

  const uploadResponse: unknown = await fetchWeiboJson(
    context,
    accountId,
    uploadFileUrl(),
    {
      method: 'POST',
      body: form,
      headers: WEBCHAT_REQUEST_HEADERS,
      timeoutMs: UPLOAD_WEIBO_FETCH_TIMEOUT_MS,
    },
    transport,
  );
  const uploadResult: Record<string, unknown> = isRecord(uploadResponse) ? uploadResponse : {};
  const fid: string | undefined =
    typeof uploadResult.fid === 'string'
      ? uploadResult.fid
      : uploadResult.fid == null
        ? undefined
        : String(uploadResult.fid);
  if (!fid) throw new Error('Weibo upload did not return a fid');
  return fid;
}

/**
 * Send a previously uploaded image (fid) as a group-chat message, exactly like
 * the webchat client: media_type=1, content="分享图片", fids=<fid>.
 */
export async function sendGroupImageMessage(
  context: WeiboClientContext,
  accountId: string,
  groupId: string,
  fid: string,
  transport: WeiboTransport = DEFAULT_WEIBO_TRANSPORT,
  onSynced?: SendSyncCallback,
): Promise<GroupUpdateEvent> {
  const clientId: string = await fetchWebchatClientId(context, accountId, transport);
  const url: URL = sendMessageUrl();
  const body: string = encodeWebForm([
    ['annotations', JSON.stringify({ webchat: 1, clientid: clientId })],
    ['content', '分享图片'],
    ['fids', fid],
    ['id', groupId],
    ['return_detail', '1'],
    ['media_type', '1'],
    ['source', WEIBO_SOURCE],
  ]);

  const responseBody: unknown = await fetchWeiboJson(
    context,
    accountId,
    url,
    {
      method: 'POST',
      body,
      contentType: 'application/x-www-form-urlencoded',
      headers: WEBCHAT_REQUEST_HEADERS,
    },
    transport,
  );
  const result: Record<string, unknown> = isRecord(responseBody) ? responseBody : {};

  if (result?.error) throw new Error(String(result.error));
  const newestMessageId: string | undefined = result?.mid == null ? undefined : String(result.mid);
  syncSentMessageInBackground(context, accountId, groupId, newestMessageId, onSynced);

  return {
    type: 'group-updated',
    accountId,
    groupId,
    newestMessageId,
    source: 'viewer-send',
  };
}

export async function uploadGroupVideo(
  context: WeiboClientContext,
  accountId: string,
  groupId: string,
  video: Readable,
  fileName: string,
  contentType: string,
  metadata: VideoMetadata | undefined,
  transport: WeiboTransport = DEFAULT_WEIBO_TRANSPORT,
): Promise<{ bytes: number; send: () => Promise<string>; cleanup: () => Promise<void> }> {
  const tempDir: string = await mkdtemp(join(tmpdir(), 'weibogroup-video-'));
  const safeFileName: string = basename(fileName) || 'video.mp4';
  const tempPath: string = join(tempDir, safeFileName);
  const hash: ReturnType<typeof createHash> = createHash('md5');
  video.on('data', (chunk: Buffer): void => {
    hash.update(chunk);
  });
  try {
    await pipeline(video, createWriteStream(tempPath, { flags: 'wx' }));
  } catch (error: unknown) {
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
  const fileStats: Stats = await stat(tempPath);
  const bytes: number = fileStats.size;
  let resolvedMetadata: VideoMetadata;
  try {
    resolvedMetadata =
      metadata && validVideoMetadata(metadata) ? metadata : await readMp4Metadata(tempPath, bytes);
  } catch (error: unknown) {
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
  if (!validVideoMetadata(resolvedMetadata)) {
    await rm(tempDir, { recursive: true, force: true });
    throw new InvalidVideoMetadataError('Video metadata is invalid or duration is at least 5 minutes');
  }
  const md5: string = hash.digest('hex');
  const extprops: string = JSON.stringify({ uploadType: 3, recipientId: groupId });
  const mediaprops: string = JSON.stringify({
    raw_md5: md5,
    video_type: 'dm_video',
    screenshot: 1,
    width: resolvedMetadata.width,
    height: resolvedMetadata.height,
    duration: resolvedMetadata.duration,
    dm_video_props: { togid: groupId, touid: 0, gid: 0 },
  });
  const send = async (): Promise<string> => {
    const initBody: string = encodeWebForm([
      ['extprops', extprops],
      ['length', String(bytes)],
      ['name', safeFileName],
      ['type', VIDEO_ATTACHMENT_TYPE],
      ['md5', md5],
      ['check', md5],
      ['mediaprops', mediaprops],
      ['source', WEIBO_SOURCE],
    ]);
    const initResponse: unknown = await fetchWeiboJson(
      context,
      accountId,
      uploadVideoInitUrl(),
      {
        method: 'POST',
        body: initBody,
        contentType: 'application/x-www-form-urlencoded',
        headers: WEBCHAT_REQUEST_HEADERS,
      },
      transport,
    );
    const initResult: Record<string, unknown> = isRecord(initResponse) ? initResponse : {};
    const fileToken: string = typeof initResult.fileToken === 'string' ? initResult.fileToken : '';
    const auth: string = typeof initResult.auth === 'string' ? initResult.auth : '';
    if (!fileToken) throw new Error('Weibo upload preflight did not return a file token');
    if (!auth) throw new Error('Weibo video upload preflight did not return authorization');
    const explicitPieceLength: number | undefined = positiveInteger(initResult.pieceSplitLength);
    const pieceLengthKb: number | undefined = positiveInteger(initResult.length);
    const pieceLength: number | undefined =
      explicitPieceLength ?? (pieceLengthKb == null ? undefined : pieceLengthKb * 1024);
    if (!pieceLength) throw new Error('Weibo upload preflight did not return a valid piece length');

    const chunks: number = Math.max(1, Math.ceil(bytes / pieceLength));
    let fid: string | undefined;
    let lastUploadResult: Record<string, unknown> = {};
    const handle: Awaited<ReturnType<typeof open>> = await open(tempPath, 'r');
    try {
      for (let chunk: number = 0; chunk < chunks; chunk += 1) {
        const start: number = chunk * pieceLength;
        const length: number = Math.min(pieceLength, bytes - start);
        const piece: Buffer = Buffer.allocUnsafe(length);
        await handle.read(piece, 0, length, start);
        const sectioncheck: string = createHash('md5').update(piece).digest('hex');
        const uploadUrl: URL = uploadVideoChunkUrl();
        for (const [name, value] of [
          ['name', safeFileName],
          ['chunk', String(chunk)],
          ['chunks', String(chunks)],
          ['source', WEIBO_SOURCE],
          ['filelength', ''],
          ['filecheck', ''],
          ['filetoken', fileToken],
          ['startloc', String(start)],
          ['selectId', groupId],
          ['percent', ''],
          ['check', md5],
          ['sectioncheck', sectioncheck],
        ] as const)
          uploadUrl.searchParams.set(name, value);
        const uploadResponse: unknown = await fetchWeiboJson(
          context,
          accountId,
          uploadUrl,
          {
            method: 'POST',
            body: piece,
            headers: { ...WEBCHAT_REQUEST_HEADERS, 'X-Up-Auth': auth },
            cookieOptional: true,
            timeoutMs: UPLOAD_WEIBO_FETCH_TIMEOUT_MS,
          },
          transport,
        );
        const uploadResult: Record<string, unknown> = isRecord(uploadResponse) ? uploadResponse : {};
        lastUploadResult = uploadResult;
        if (uploadResult.error != null || uploadResult.error_code != null) {
          throw new Error(`Weibo video upload failed (${describeUploadFailure(uploadResult)})`);
        }
        const responseFid: string | undefined =
          typeof uploadResult.fid === 'string'
            ? uploadResult.fid
            : uploadResult.fid == null
              ? undefined
              : String(uploadResult.fid);
        fid = responseFid ?? fid;
      }
    } finally {
      await handle.close();
    }
    if (!fid)
      throw new Error(`Weibo upload did not return a fid (${describeUploadFailure(lastUploadResult)})`);
    return fid;
  };
  const cleanup = (): Promise<void> => rm(tempDir, { recursive: true, force: true });
  return { bytes, send, cleanup };
}

export async function sendGroupVideoMessage(
  context: WeiboClientContext,
  accountId: string,
  groupId: string,
  fid: string,
  transport: WeiboTransport = DEFAULT_WEIBO_TRANSPORT,
  onSynced?: SendSyncCallback,
): Promise<GroupUpdateEvent> {
  const clientId: string = await fetchWebchatClientId(context, accountId, transport);
  const url: ReturnType<typeof sendMessageUrl> = sendMessageUrl();
  const body: string = encodeWebForm([
    ['annotations', JSON.stringify({ video_pic_fid: '', webchat: 1, clientid: clientId })],
    ['content', '分享视频'],
    ['fids', fid],
    ['id', groupId],
    ['return_detail', '1'],
    ['media_type', '10'],
    ['source', WEIBO_SOURCE],
  ]);
  const responseBody: unknown = await fetchWeiboJson(
    context,
    accountId,
    url,
    {
      method: 'POST',
      body,
      contentType: 'application/x-www-form-urlencoded',
      headers: WEBCHAT_REQUEST_HEADERS,
    },
    transport,
  );
  const result: Record<string, unknown> = isRecord(responseBody) ? responseBody : {};
  if (result?.error) throw new Error(String(result.error));
  const newestMessageId: string | undefined = result?.mid == null ? undefined : String(result.mid);
  syncSentMessageInBackground(context, accountId, groupId, newestMessageId, onSynced);
  return {
    type: 'group-updated',
    accountId,
    groupId,
    newestMessageId,
    source: 'viewer-send',
  };
}

export async function uploadGroupFile(
  context: WeiboClientContext,
  accountId: string,
  groupId: string,
  file: Readable,
  fileName: string,
  transport: WeiboTransport = DEFAULT_WEIBO_TRANSPORT,
): Promise<{ bytes: number; send: () => Promise<string>; cleanup: () => Promise<void> }> {
  const tempDir: string = await mkdtemp(join(tmpdir(), 'weibogroup-file-'));
  const safeFileName: string = basename(fileName) || 'file';
  const tempPath: string = join(tempDir, safeFileName);
  const hash: ReturnType<typeof createHash> = createHash('md5');
  file.on('data', (chunk: Buffer): void => {
    hash.update(chunk);
  });
  try {
    await pipeline(file, createWriteStream(tempPath, { flags: 'wx' }));
  } catch (error: unknown) {
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
  const fileStats: Stats = await stat(tempPath);
  const bytes: number = fileStats.size;
  if (bytes === 0) {
    await rm(tempDir, { recursive: true, force: true });
    throw new EmptyFileError('File must not be empty');
  }
  const md5: string = hash.digest('hex');
  const extprops: string = JSON.stringify({ uploadType: 3, recipientId: groupId });
  const send = async (): Promise<string> => {
    const initBody: string = encodeWebForm([
      ['extprops', extprops],
      ['length', String(bytes)],
      ['name', safeFileName],
      ['type', FILE_ATTACHMENT_TYPE],
      ['md5', md5],
      ['check', md5],
      ['source', WEIBO_SOURCE],
    ]);
    const initResponse: unknown = await fetchWeiboJson(
      context,
      accountId,
      uploadInitUrl(),
      {
        method: 'POST',
        body: initBody,
        contentType: 'application/x-www-form-urlencoded',
        headers: WEBCHAT_REQUEST_HEADERS,
      },
      transport,
    );
    const initResult: Record<string, unknown> = isRecord(initResponse) ? initResponse : {};
    const fileToken: string = typeof initResult.fileToken === 'string' ? initResult.fileToken : '';
    if (!fileToken) throw new Error('Weibo upload preflight did not return a file token');

    const chunkKb: number = positiveInteger(initResult.length) ?? DEFAULT_FILE_CHUNK_KB;
    const chunkBytes: number = chunkKb * 1024;
    const chunks: number = Math.max(1, Math.ceil(bytes / chunkBytes));
    let fid: string | undefined;
    let lastUploadResult: Record<string, unknown> = {};
    const handle: Awaited<ReturnType<typeof open>> = await open(tempPath, 'r');
    try {
      for (let chunk: number = 0; chunk < chunks; chunk += 1) {
        const start: number = chunk * chunkBytes;
        const length: number = Math.min(chunkBytes, bytes - start);
        const piece: Buffer = Buffer.allocUnsafe(length);
        await handle.read(piece, 0, length, start);
        const form: FormData = new FormData();
        form.append('name', safeFileName);
        form.append('chunk', String(chunk));
        form.append('chunks', String(chunks));
        form.append('source', WEIBO_SOURCE);
        form.append('filelength', '');
        form.append('filecheck', '');
        form.append('filetoken', fileToken);
        form.append('startloc', String(start));
        form.append('selectId', groupId);
        form.append('percent', '');
        form.append('file', new Blob([new Uint8Array(piece)]), safeFileName);

        const uploadResponse: unknown = await fetchWeiboJson(
          context,
          accountId,
          uploadFileUrl(),
          {
            method: 'POST',
            body: form,
            headers: WEBCHAT_REQUEST_HEADERS,
            timeoutMs: UPLOAD_WEIBO_FETCH_TIMEOUT_MS,
          },
          transport,
        );
        const uploadResult: Record<string, unknown> = isRecord(uploadResponse) ? uploadResponse : {};
        lastUploadResult = uploadResult;
        if (uploadResult.error != null || uploadResult.error_code != null) {
          throw new Error(`Weibo file upload failed (${describeUploadFailure(uploadResult)})`);
        }
        const responseFid: string | undefined =
          typeof uploadResult.fid === 'string'
            ? uploadResult.fid
            : uploadResult.fid == null
              ? undefined
              : String(uploadResult.fid);
        fid = responseFid ?? fid;
      }
    } finally {
      await handle.close();
    }
    if (!fid)
      throw new Error(`Weibo upload did not return a fid (${describeUploadFailure(lastUploadResult)})`);
    return fid;
  };
  const cleanup = (): Promise<void> => rm(tempDir, { recursive: true, force: true });
  return { bytes, send, cleanup };
}

export async function sendGroupFileMessage(
  context: WeiboClientContext,
  accountId: string,
  groupId: string,
  fid: string,
  fileName: string,
  transport: WeiboTransport = DEFAULT_WEIBO_TRANSPORT,
  onSynced?: SendSyncCallback,
): Promise<GroupUpdateEvent> {
  const clientId: string = await fetchWebchatClientId(context, accountId, transport);
  const url: URL = sendMessageUrl();
  const body: string = encodeWebForm([
    ['annotations', JSON.stringify({ webchat: 1, clientid: clientId })],
    ['content', fileName],
    ['fids', fid],
    ['id', groupId],
    ['return_detail', '1'],
    ['media_type', '5'],
    ['source', WEIBO_SOURCE],
  ]);
  const responseBody: unknown = await fetchWeiboJson(
    context,
    accountId,
    url,
    {
      method: 'POST',
      body,
      contentType: 'application/x-www-form-urlencoded',
      headers: WEBCHAT_REQUEST_HEADERS,
    },
    transport,
  );
  const result: Record<string, unknown> = isRecord(responseBody) ? responseBody : {};
  if (result?.error) throw new Error(String(result.error));
  const newestMessageId: string | undefined = result?.mid == null ? undefined : String(result.mid);
  syncSentMessageInBackground(context, accountId, groupId, newestMessageId, onSynced);
  return {
    type: 'group-updated',
    accountId,
    groupId,
    newestMessageId,
    source: 'viewer-send',
  };
}
