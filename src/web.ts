import { createReadStream, existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { loadConfig } from './config.js';
import { ChatDatabase } from './db.js';

const config = loadConfig();
const db = new ChatDatabase(config.databasePath);
const publicDir = join(process.cwd(), 'public');

const mimeTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function readJson<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return (raw ? JSON.parse(raw) : {}) as T;
}

function parseLimit(url: URL): number {
  const limit = Number(url.searchParams.get('limit') || 1000);
  if (!Number.isFinite(limit)) return 1000;
  return Math.max(1, Math.min(Math.floor(limit), 5000));
}

function withActiveFlag(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const now = Math.floor(Date.now() / 1000);
  const activeWindow = Math.max(60, Math.ceil((config.pollIntervalMs * 3) / 1000));
  return rows.map((row) => {
    const lastPollAt = Number(row.lastPollAt || 0);
    return {
      ...row,
      active: Number(row.tracked) === 1 && lastPollAt > 0 && now - lastPollAt <= activeWindow,
    };
  });
}

function isAllowedAssetUrl(assetUrl: URL): boolean {
  return (
    assetUrl.hostname === 'upload.api.weibo.com' ||
    assetUrl.hostname.endsWith('.sinaimg.cn') ||
    assetUrl.hostname.endsWith('.weibo.com')
  );
}

function cookieHeaderFor(account: Record<string, unknown>, assetUrl: URL): string {
  const raw = account.cookiesJson;
  if (!raw) return '';
  const cookies = JSON.parse(String(raw)) as Array<{ name?: string; value?: string; domain?: string; path?: string; expires?: number }>;
  const now = Date.now() / 1000;

  return cookies
    .filter((cookie) => {
      if (!cookie.name || cookie.value == null) return false;
      if (cookie.expires && cookie.expires > 0 && cookie.expires < now) return false;
      const domain = (cookie.domain || '').replace(/^\./, '');
      return assetUrl.hostname === domain || assetUrl.hostname.endsWith(`.${domain}`);
    })
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ');
}

function requiresWeiboCookie(assetUrl: URL): boolean {
  return assetUrl.hostname === 'upload.api.weibo.com' || assetUrl.hostname.endsWith('.weibo.com');
}

async function proxyAsset(response: ServerResponse, accountId: string, rawUrl: string): Promise<void> {
  const account = db.getAccount(accountId);
  if (!account) {
    sendJson(response, 404, { error: 'Account not found' });
    return;
  }

  const assetUrl = new URL(rawUrl);
  if (!isAllowedAssetUrl(assetUrl)) {
    sendJson(response, 400, { error: 'Asset host is not allowed' });
    return;
  }

  const cookie = cookieHeaderFor(account, assetUrl);
  if (requiresWeiboCookie(assetUrl) && !cookie) {
    sendJson(response, 401, { error: 'No saved Weibo cookies for this account. Run npm run scrape:latest after logging in.' });
    return;
  }

  if (assetUrl.hostname === 'upload.api.weibo.com' && assetUrl.pathname.includes('/msget_thumbnail')) {
    if (!assetUrl.searchParams.has('source')) assetUrl.searchParams.set('source', '209678993');
    if (!assetUrl.searchParams.has('imageType')) assetUrl.searchParams.set('imageType', 'origin');
  }

  const upstream = await fetch(assetUrl, {
    headers: {
      cookie,
      referer: 'https://api.weibo.com/chat',
      'user-agent': 'Mozilla/5.0',
      accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
    },
  });

  const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
  const cacheControl = contentType.startsWith('image/') ? 'private, max-age=300' : 'no-store';
  response.writeHead(upstream.status, {
    'content-type': contentType,
    'cache-control': cacheControl,
  });
  response.end(Buffer.from(await upstream.arrayBuffer()));
}

function serveStatic(response: ServerResponse, url: URL): void {
  const requestPath = url.pathname === '/' ? '/index.html' : url.pathname;
  const normalized = normalize(decodeURIComponent(requestPath)).replace(/^(\.\.[/\\])+/, '');
  const filePath = join(publicDir, normalized);

  if (!filePath.startsWith(publicDir) || !existsSync(filePath)) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('Not found');
    return;
  }

  response.writeHead(200, { 'content-type': mimeTypes[extname(filePath)] || 'application/octet-stream' });
  createReadStream(filePath).pipe(response);
}

async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);

  try {
    if (request.method === 'GET' && url.pathname === '/api/accounts') {
      sendJson(response, 200, { accounts: db.listAccounts() });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/admin/accounts') {
      const body = await readJson<{ accountId?: string; label?: string; profileDir?: string; enabled?: boolean }>(request);
      if (!body.accountId || !body.profileDir) {
        sendJson(response, 400, { error: 'accountId and profileDir are required' });
        return;
      }
      db.upsertAccount({
        accountId: body.accountId,
        label: body.label || body.accountId,
        profileDir: body.profileDir,
        enabled: body.enabled !== false,
      });
      sendJson(response, 200, { ok: true, account: db.getAccount(body.accountId) });
      return;
    }

    const accountGroupsMatch = url.pathname.match(/^\/api\/accounts\/([^/]+)\/groups$/);
    if (request.method === 'GET' && accountGroupsMatch) {
      sendJson(response, 200, { groups: withActiveFlag(db.listGroups(decodeURIComponent(accountGroupsMatch[1]))) });
      return;
    }

    const groupPatchMatch = url.pathname.match(/^\/api\/admin\/accounts\/([^/]+)\/groups\/([^/]+)$/);
    if (request.method === 'PATCH' && groupPatchMatch) {
      const body = await readJson<{ tracked?: boolean }>(request);
      db.setGroupTracked(decodeURIComponent(groupPatchMatch[1]), decodeURIComponent(groupPatchMatch[2]), Boolean(body.tracked));
      sendJson(response, 200, { ok: true });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/groups') {
      sendJson(response, 200, { groups: withActiveFlag(db.listGroups(url.searchParams.get('accountId') || undefined)) });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/messages') {
      sendJson(response, 200, {
        messages: db.listMessages({
          accountId: url.searchParams.get('accountId') || undefined,
          groupId: url.searchParams.get('groupId') || undefined,
          search: url.searchParams.get('q') || undefined,
          limit: parseLimit(url),
        }),
      });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/assets/proxy') {
      const accountId = url.searchParams.get('accountId');
      const assetUrl = url.searchParams.get('url');
      if (!accountId || !assetUrl) {
        sendJson(response, 400, { error: 'accountId and url are required' });
        return;
      }
      await proxyAsset(response, accountId, assetUrl);
      return;
    }

    if (request.method === 'DELETE' && url.pathname === '/api/admin/messages') {
      const accountId = url.searchParams.get('accountId');
      if (!accountId) {
        sendJson(response, 400, { error: 'accountId is required' });
        return;
      }
      const deleted = db.deleteMessages(accountId, url.searchParams.get('groupId') || undefined);
      sendJson(response, 200, { ok: true, deleted });
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      sendJson(response, 404, { error: 'Not found' });
      return;
    }

    serveStatic(response, url);
  } catch (error) {
    sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
  }
}

const server = createServer((request, response) => {
  void route(request, response);
});

server.listen(config.webPort, () => {
  console.log(`Weibo chat web UI listening on http://localhost:${config.webPort}`);
});

function shutdown(): void {
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
