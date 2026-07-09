import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';

function isPathSafe(baseDir: string, target: string): boolean {
  const resolved = resolve(baseDir, target);
  // Reject paths that escape the base directory (e.g. ../ attacks).
  if (!resolved.startsWith(baseDir + '/') && resolved !== baseDir) return false;
  // Reject bare baseDir — the not-found handler must not serve directory listings.
  if (resolved === baseDir) return false;
  return true;
}

export async function registerStaticRoutes(app: FastifyInstance, context: ViewerContext): Promise<void> {
  const publicDir = resolve(context.publicDir);
  const htmlCacheControl = 'no-store, no-cache, must-revalidate';

  app.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found' });
    const rawPath = request.url.split('?')[0];

    // Well-known SPA routes — always map to the two HTML entry points.
    if (rawPath === '/' || rawPath === '/index.html') {
      reply.header('cache-control', htmlCacheControl);
      return reply.sendFile('index.html');
    }
    if (rawPath === '/admin' || rawPath === '/admin/' || rawPath === '/admin.html' || rawPath.startsWith('/admin/')) {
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

    const filePath = join(publicDir, directPath);
    if (existsSync(filePath)) {
      if (directPath.endsWith('.html')) reply.header('cache-control', htmlCacheControl);
      return reply.sendFile(directPath);
    }
    return reply.code(404).type('text/plain; charset=utf-8').send('Not found');
  });
}
