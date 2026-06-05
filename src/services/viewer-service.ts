import { createReadStream, existsSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db.js';
import { createEventSubscriber, type GroupUpdateEvent } from '../event-bus.js';
import { normalizeMessage } from '../normalizer.js';

export async function startViewer(): Promise<void> {
  const config = loadConfig();
  const db = new ChatDatabase(config.databasePath);
  const publicDir = join(process.cwd(), 'public');
  const websocketClients = new Set<WebSocket>();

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
    return assetUrl.hostname === 'upload.api.weibo.com' || assetUrl.hostname.endsWith('.sinaimg.cn') || assetUrl.hostname.endsWith('.weibo.com');
  }

  function cookieHeaderFor(account: Record<string, unknown>, assetUrl: URL): string {
    const raw = account.cookiesJson;
    if (!raw) return '';
    const cookies = JSON.parse(String(raw)) as Array<{ name?: string; value?: string; domain?: string; expires?: number }>;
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

  async function fetchWeiboJson(accountId: string, requestUrl: URL, init?: { method?: string; body?: string; contentType?: string }): Promise<any> {
    const account = db.getAccount(accountId);
    if (!account) throw new Error('Account not found');

    const cookie = cookieHeaderFor(account, requestUrl);
    if (!cookie) throw new Error('No saved Weibo cookies for this account. Run collector after logging in.');

    const response = await fetch(requestUrl, {
      method: init?.method || 'GET',
      headers: {
        cookie,
        referer: 'https://api.weibo.com/chat',
        'user-agent': 'Mozilla/5.0',
        accept: 'application/json, text/plain, */*',
        ...(init?.contentType ? { 'content-type': init.contentType } : {}),
      },
      body: init?.body,
    });

    const raw = await response.text();
    let parsed: any = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      throw new Error(raw || `HTTP ${response.status} ${response.statusText}`);
    }

    if (!response.ok) {
      throw new Error(parsed?.error || `HTTP ${response.status} ${response.statusText}`);
    }

    return parsed;
  }

  async function syncLatestGroupMessages(accountId: string, groupId: string): Promise<{ newestMessageId?: string; lastMessageTime?: number }> {
    const url = new URL('https://api.weibo.com/webim/groupchat/query_messages.json');
    url.searchParams.set('convert_emoji', '1');
    url.searchParams.set('query_sender', '1');
    url.searchParams.set('count', '20');
    url.searchParams.set('id', groupId);
    url.searchParams.set('max_mid', '0');
    url.searchParams.set('source', '209678993');
    url.searchParams.set('t', String(Date.now()));

    const result = await fetchWeiboJson(accountId, url);
    const messages = Array.isArray(result?.messages) ? result.messages : [];
    let newestMessageId: string | undefined;
    let lastMessageTime: number | undefined;

    for (const raw of messages) {
      const normalized = normalizeMessage(accountId, groupId, raw);
      if (normalized.user) db.upsertUser(normalized.user);
      db.upsertMessage(normalized.message);
      for (const asset of normalized.assets) db.upsertAsset(asset);

      const messageId = String(normalized.message.messageId);
      const messageTime = normalized.message.messageTime;
      if (!newestMessageId || BigInt(messageId) > BigInt(newestMessageId)) newestMessageId = messageId;
      if (typeof messageTime === 'number' && (!lastMessageTime || messageTime > lastMessageTime)) lastMessageTime = messageTime;
    }

    return { newestMessageId, lastMessageTime };
  }

  async function sendGroupTextMessage(accountId: string, groupId: string, content: string): Promise<GroupUpdateEvent> {
    const url = new URL('https://api.weibo.com/webim/groupchat/send_message.json');
    url.searchParams.set('source', '209678993');
    url.searchParams.set('t', String(Date.now()));

    const body = new URLSearchParams({
      id: groupId,
      fids: '',
      content,
      media_type: '0',
      annotations: JSON.stringify({}),
    });

    const result = await fetchWeiboJson(accountId, url, {
      method: 'POST',
      body: body.toString(),
      contentType: 'application/x-www-form-urlencoded; charset=UTF-8',
    });

    if (result?.error) throw new Error(String(result.error));

    const synced = await syncLatestGroupMessages(accountId, groupId).catch(() => ({
      newestMessageId: result?.mid == null ? undefined : String(result.mid),
      lastMessageTime: undefined,
    }));

    return {
      type: 'group-updated',
      accountId,
      groupId,
      newestMessageId: synced.newestMessageId ?? (result?.mid == null ? undefined : String(result.mid)),
      lastMessageTime: synced.lastMessageTime,
      source: 'viewer-send',
    };
  }

  async function proxyAsset(response: ServerResponse, accountId: string, rawUrl: string): Promise<void> {
    const account = db.getAccount(accountId);
    if (!account) return sendJson(response, 404, { error: 'Account not found' });

    const assetUrl = new URL(rawUrl);
    if (!isAllowedAssetUrl(assetUrl)) return sendJson(response, 400, { error: 'Asset host is not allowed' });

    const cookie = cookieHeaderFor(account, assetUrl);
    if (requiresWeiboCookie(assetUrl) && !cookie) {
      return sendJson(response, 401, { error: 'No saved Weibo cookies for this account. Run collector after logging in.' });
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
    response.writeHead(upstream.status, {
      'content-type': contentType,
      'cache-control': contentType.startsWith('image/') ? 'private, max-age=300' : 'no-store',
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

  function sendSocket(ws: WebSocket, body: unknown): void {
    if (ws.readyState !== 1) return;
    ws.send(JSON.stringify(body));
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
        if (!body.accountId || !body.profileDir) return sendJson(response, 400, { error: 'accountId and profileDir are required' });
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

      if (request.method === 'POST' && url.pathname === '/api/messages/send') {
        const body = await readJson<{ accountId?: string; groupId?: string; content?: string }>(request);
        const accountId = body.accountId?.trim();
        const groupId = body.groupId?.trim();
        const content = body.content?.trim();
        if (!accountId || !groupId || !content) return sendJson(response, 400, { error: 'accountId, groupId and content are required' });
        const event = await sendGroupTextMessage(accountId, groupId, content);
        broadcastRealtimeUpdate(event);
        sendJson(response, 200, { ok: true, event });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/assets/proxy') {
        const accountId = url.searchParams.get('accountId');
        const assetUrl = url.searchParams.get('url');
        if (!accountId || !assetUrl) return sendJson(response, 400, { error: 'accountId and url are required' });
        await proxyAsset(response, accountId, assetUrl);
        return;
      }

      if (request.method === 'DELETE' && url.pathname === '/api/admin/messages') {
        const accountId = url.searchParams.get('accountId');
        if (!accountId) return sendJson(response, 400, { error: 'accountId is required' });
        const deleted = db.deleteMessages(accountId, url.searchParams.get('groupId') || undefined);
        sendJson(response, 200, { ok: true, deleted });
        return;
      }

      if (url.pathname.startsWith('/api/')) return sendJson(response, 404, { error: 'Not found' });
      serveStatic(response, url);
    } catch (error) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  const server = createServer((request, response) => {
    void route(request, response);
  });

  const wss = new WebSocketServer({ noServer: true });
  const realtimeStateCache = new Map<string, string>();

  function broadcastRealtimeUpdate(payload: GroupUpdateEvent | { type: 'ready' }): void {
    for (const ws of websocketClients) sendSocket(ws, payload);
  }

  function refreshRealtimeStates(): void {
    const nextSeen = new Set<string>();
    for (const row of db.listGroupRealtimeStates()) {
      const key = `${row.accountId}:${row.groupId}`;
      const signature = `${row.newestMessageId ?? ''}|${row.lastMessageTime ?? ''}|${row.messageCount ?? 0}`;
      nextSeen.add(key);
      const previous = realtimeStateCache.get(key);
      if (previous === signature) continue;
      realtimeStateCache.set(key, signature);
      if (previous == null) continue;
      broadcastRealtimeUpdate({
        type: 'group-updated',
        accountId: row.accountId,
        groupId: row.groupId,
        newestMessageId: row.newestMessageId,
        lastMessageTime: row.lastMessageTime,
        source: 'db-poll',
      });
    }

    for (const key of [...realtimeStateCache.keys()]) {
      if (!nextSeen.has(key)) realtimeStateCache.delete(key);
    }
  }

  wss.on('connection', (ws) => {
    websocketClients.add(ws);
    sendSocket(ws, { type: 'ready' });
    ws.on('close', () => {
      websocketClients.delete(ws);
    });
  });

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  });

  const subscriber = await createEventSubscriber(config, (event) => {
    broadcastRealtimeUpdate(event);
  }, (message) => console.log(`[viewer] ${message}`));

  const realtimeInterval = subscriber.available ? undefined : setInterval(refreshRealtimeStates, 2000);
  if (!subscriber.available) refreshRealtimeStates();

  server.listen(config.webPort, () => {
    console.log(`Weibo chat web UI listening on http://localhost:${config.webPort}`);
  });

  const shutdown = async () => {
    if (realtimeInterval) clearInterval(realtimeInterval);
    for (const ws of websocketClients) ws.close();
    wss.close();
    await subscriber.close().catch(() => undefined);
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}
