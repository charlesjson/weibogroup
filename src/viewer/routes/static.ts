import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';

export async function registerStaticRoutes(app: FastifyInstance, context: ViewerContext): Promise<void> {
  app.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found' });
    const directPath = request.url === '/' ? 'index.html' : decodeURIComponent(request.url.split('?')[0].replace(/^\//, ''));
    const filePath = join(context.publicDir, directPath);
    if (existsSync(filePath)) return reply.sendFile(directPath);
    return reply.code(404).type('text/plain; charset=utf-8').send('Not found');
  });
}
