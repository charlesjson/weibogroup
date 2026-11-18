import type { FastifyReply } from 'fastify';

/** Use identical UTF-8 filenames and private caching for all export downloads. */
export function sendExportDownload(
  reply: FastifyReply,
  artifact: { filename: string; contentType: string; body: string | Buffer | NodeJS.ReadableStream },
  metadata: Record<string, number | boolean> = {},
): FastifyReply {
  reply.header('content-type', artifact.contentType);
  reply.header(
    'content-disposition',
    `attachment; filename*=UTF-8''${encodeURIComponent(artifact.filename)}`,
  );
  reply.header('cache-control', 'private, no-store');
  for (const [header, value] of Object.entries(metadata)) reply.header(header, String(value));
  return reply.send(artifact.body);
}
