import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';
import { loginLocation, safeAuthenticationCallback } from '../../auth/continuation.js';
import { resolveBrowserSession } from '../user-auth.js';

function isPathSafe(baseDir: string, target: string): boolean {
  const resolved: string = resolve(baseDir, target);
  // Reject paths that escape the base directory (e.g. ../ attacks).
  if (!resolved.startsWith(baseDir + '/') && resolved !== baseDir) return false;
  // Reject bare baseDir — the not-found handler must not serve directory listings.
  if (resolved === baseDir) return false;
  return true;
}

export async function registerStaticRoutes(app: FastifyInstance, context: ViewerContext): Promise<void> {
  const publicDir: string = resolve(context.publicDir);
  const htmlCacheControl = 'no-store, no-cache, must-revalidate' satisfies string;

  // Register this hook before @fastify/static. With wildcard=false the plugin
  // creates concrete routes for files such as /index.html; enforcing auth only
  // in the not-found handler would let those concrete routes bypass login.
  app.addHook('onRequest', async (request, reply) => {
    const rawPath: string = request.url.split('?')[0];
    const isLoginPath: boolean = rawPath === '/login';
    const isViewerPath: boolean = rawPath === '/' || rawPath === '/index.html';
    const isAdminPath: boolean =
      rawPath === '/admin' ||
      rawPath === '/admin/' ||
      rawPath === '/admin.html' ||
      rawPath.startsWith('/admin/');
    if (!isLoginPath && !isViewerPath && !isAdminPath) return;

    const session: Awaited<ReturnType<typeof resolveBrowserSession>> = await resolveBrowserSession(
      request,
      context.db,
    );
    if (isLoginPath) {
      if (!session) return;
      const callback: string | null = new URL(request.url, 'https://weibogroup.invalid').searchParams.get(
        'callback',
      );
      return reply
        .code(302)
        .header('cache-control', htmlCacheControl)
        .redirect(safeAuthenticationCallback(callback));
    }
    if (!session) {
      return reply.code(302).header('cache-control', htmlCacheControl).redirect(loginLocation(request.url));
    }
  });

  app.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found' });
    const rawPath: string = request.url.split('?')[0];
    const isLoginPath: boolean = rawPath === '/login';
    const isViewerPath: boolean = rawPath === '/' || rawPath === '/index.html';
    const isAdminPath: boolean =
      rawPath === '/admin' ||
      rawPath === '/admin/' ||
      rawPath === '/admin.html' ||
      rawPath.startsWith('/admin/');

    if (isLoginPath) {
      reply.header('cache-control', htmlCacheControl);
      return reply.sendFile('index.html');
    }

    // Well-known SPA routes — always map to the two HTML entry points.
    if (isViewerPath) {
      reply.header('cache-control', htmlCacheControl);
      return reply.sendFile('index.html');
    }
    if (isAdminPath) {
      reply.header('cache-control', htmlCacheControl);
      return reply.sendFile('admin.html');
    }

    let directPath: string;
    try {
      directPath = decodeURIComponent(rawPath.replace(/^\//, ''));
    } catch {
      // Malformed percent-encoding — reject with 400 rather than 500.
      return reply.code(400).type('text/plain; charset=utf-8').send('Bad request');
    }

    // Reject paths that try to escape the public directory via ../ segments.
    if (!isPathSafe(publicDir, directPath)) {
      return reply.code(404).type('text/plain; charset=utf-8').send('Not found');
    }

    const filePath: string = join(publicDir, directPath);
    if (existsSync(filePath)) {
      if (directPath.endsWith('.html')) reply.header('cache-control', htmlCacheControl);
      return reply.sendFile(directPath);
    }
    return reply.code(404).type('text/plain; charset=utf-8').send('Not found');
  });
}
