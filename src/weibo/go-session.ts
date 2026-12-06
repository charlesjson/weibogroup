import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import type { ChatDatabase } from '../db/index.js';
import { WeiboApiError, type PrimaryInfoResult, type WeiboApiErrorCode } from './api.js';

export type AssetReader = (
  url: URL,
  maxBytes: number,
  refresh?: boolean,
  timeout?: number,
) => Promise<Response>;
export interface ApiReader {
  get<T>(url: string, timeoutMs?: number): Promise<T>;
}

export type QrResult =
  | { state: 'awaiting_scan'; image?: string }
  | { state: 'awaiting_confirm' | 'expired' }
  | { state: 'confirmed'; primary: PrimaryInfoResult; cookies: unknown[] };

export interface RefreshCookieDiff {
  added?: string[];
  changed?: string[];
  removed?: string[];
  extended?: string[];
}

export interface RefreshResult {
  primary: PrimaryInfoResult;
  refreshed: boolean;
  mode: string;
  browsedPosts: number;
  cookieDiff: RefreshCookieDiff;
  wbpsessExpiresAt?: number;
}

interface Reply {
  expired?: boolean;
  id: number;
  result?: unknown;
  error?: WeiboApiErrorCode;
  cookies?: unknown[];
}

// Each account/QR attempt owns a separate process and pipe. No port, shared
// cookie directory, credential-bearing command-line argument or URL is needed.
export class GoSession implements ApiReader {
  private child = spawn(resolve(process.env.WEIBO_COLLECTOR_API || 'dist/bin/weibogroup-collector-api'), [], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  private pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private sequence = 0;
  private saves = Promise.resolve();
  private stopped = false;
  get closed(): boolean {
    return this.stopped;
  }
  expired = false;
  private ended: Promise<void>;

  constructor(private saveCookies?: (cookies: unknown[]) => Promise<void>) {
    this.ended = new Promise((resolve) =>
      this.child.once('close', () => {
        this.fail();
        resolve();
      }),
    );
    this.child.on('error', () => this.fail());
    this.child.stdin.on('error', () => this.fail());
    const lines = createInterface({ input: this.child.stdout });
    lines.on('line', (line) => {
      let reply: Reply;
      try {
        reply = JSON.parse(line);
      } catch {
        this.fail();
        return;
      }
      const pending = this.pending.get(reply.id);
      if (!pending) return;
      if (reply.expired) this.expired = true;
      if (reply.cookies && this.saveCookies) {
        const cookies = reply.cookies;
        this.saves = this.saves.then(() => this.saveCookies!(cookies));
      }
      // Commit rotation before returning data to the scheduler. A failed save
      // terminates this worker so concurrent responses cannot overwrite it.
      this.saves
        .then(() => {
          this.pending.delete(reply.id);
          if (reply.error || this.expired) {
            const code = this.expired ? 'auth' : reply.error!;
            pending.reject(new WeiboApiError('Weibo session request failed (' + code + ')', code));
          } else pending.resolve(reply.result);
        })
        .catch(() => this.fail());
    });
  }

  private fail(): void {
    this.stopped = true;
    this.child.kill();
    for (const request of this.pending.values())
      request.reject(new Error('Collector API process unavailable'));
    this.pending.clear();
  }
  private request<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    if (this.expired) return Promise.reject(new WeiboApiError('Weibo login expired', 'auth'));
    if (this.stopped) return Promise.reject(new Error('Collector API process unavailable'));
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      this.child.stdin.write(JSON.stringify({ id, op, ...args }) + '\n');
    });
  }
  restore(uid: string, cookies: unknown[]) {
    return this.request<PrimaryInfoResult>('restore', { uid, cookies });
  }
  verify() {
    return this.request<PrimaryInfoResult>('verify');
  }
  refresh(mode: 'periodic' | 'recovery' = 'periodic', options?: { browsePosts?: boolean; timeout?: number }) {
    return this.request<RefreshResult>('refresh', { mode, ...options });
  }
  startQr() {
    return this.request<QrResult>('qr-start');
  }
  checkQr() {
    return this.request<QrResult>('qr-check');
  }
  next() {
    return this.request<{ connected?: boolean; events?: unknown[] }>('next');
  }
  get<T>(url: string, timeout?: number) {
    return this.request<T>('get', { url, timeout });
  }
  asset: AssetReader = async (url, maxBytes, refresh, timeout) => {
    const result = await this.request<{
      status: number;
      location: string;
      type: string;
      body: string | null;
    }>('asset', { url: url.href, maxBytes, refresh, timeout });
    return new Response(result.body ? Uint8Array.from(Buffer.from(result.body, 'base64')) : null, {
      status: result.status,
      headers: {
        ...(result.location ? { location: result.location } : {}),
        ...(result.type ? { 'content-type': result.type } : {}),
      },
    });
  };
  async close(): Promise<void> {
    this.fail();
    await this.ended;
    await this.saves.catch(() => undefined);
  }
}

export async function restoreAccount(
  db: ChatDatabase,
  accountId: string,
  owner?: string,
  lease?: { leaseKey: string; owner: string },
) {
  const row = await db.accounts.getAccount(accountId, owner);
  if (!row) throw new Error('Account unavailable');
  let previous = row.cookiesJson == null ? null : String(row.cookiesJson);
  let cookies: unknown;
  try {
    cookies = previous ? JSON.parse(previous) : null;
  } catch {
    cookies = null;
  }
  if (!Array.isArray(cookies) || !cookies.length)
    throw new WeiboApiError('请在账户管理中重新扫码登录微博', 'auth');
  const uid = String(row.uid || accountId);
  if (!/^[1-9]\d*$/.test(uid)) throw new WeiboApiError('Account needs QR login', 'auth');
  const bound = await db.accounts.accountForVerifiedUid(uid);
  if (!bound || bound.accountId !== accountId || bound.ownerUserId !== row.ownerUserId)
    throw new WeiboApiError('Account identity mismatch', 'auth');
  // Preserve legacy cookies outside this first-party jar for rollback. A
  // partitioned cookie must never become an unpartitioned cookie.
  const isLocal = (c: Record<string, unknown>) =>
    typeof c?.domain === 'string' &&
    /(^|\.)(weibo\.com|weibo\.cn|sina\.com\.cn)$/i.test(c.domain) &&
    c.partitionKey == null;
  const preserved = cookies.filter((c) => !isLocal(c));
  const scoped = cookies.filter(isLocal);
  if (!scoped.length) throw new WeiboApiError('Account needs QR login', 'auth');
  const session = new GoSession(async (cookies) => {
    const next = JSON.stringify([...preserved, ...cookies]);
    if (
      !(await db.accounts.rotateCookies(
        accountId,
        String(row.ownerUserId),
        previous,
        next,
        Number(row.sessionGeneration),
        lease,
      ))
    )
      throw new Error('Account session replaced');
    previous = next;
  });
  try {
    const primary = await session.restore(uid, scoped);
    return { session, primary, generation: Number(row.sessionGeneration) };
  } catch (error) {
    await session.close();
    throw error;
  }
}

// Post-commit asset queues retain the reader of the account that enqueued the
// work. Closing that worker also closes any remaining authenticated downloads.
const mediaReaders = new WeakMap<object, Map<string, AssetReader>>();
export function attachCollectorMedia(db: object, accountId: string, session: GoSession) {
  const readers = mediaReaders.get(db) || new Map<string, AssetReader>();
  mediaReaders.set(db, readers);
  readers.set(accountId, session.asset);
  return () => {
    if (readers.get(accountId) === session.asset) readers.delete(accountId);
  };
}
export function collectorMedia(db: object, accountId: string) {
  return mediaReaders.get(db)?.get(accountId);
}
