import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { rootCertificates } from 'node:tls';
import { Agent, fetch as undiciFetch } from 'undici';
import { webImHandshakeUrl, type WebImHttpRequest, type WebImHttpResponse } from '../../../weibo/webim.js';

const WEBIM_INTERMEDIATE_CA: string = readFileSync(
  process.env.WEIBO_WEBIM_CA_PATH ||
    resolve(process.cwd(), 'src/weibo/certs/geotrust-g2-tls-cn-rsa4096-sha256-2022-ca1.pem'),
  'utf8',
);

/** Make the authenticated handshake with TLS verification scoped to this host. */
export async function requestWebImHandshake(request: WebImHttpRequest): Promise<WebImHttpResponse> {
  const dispatcher: Agent = new Agent({
    connect: { ca: [...rootCertificates, WEBIM_INTERMEDIATE_CA] },
  });
  try {
    const response: Awaited<ReturnType<typeof undiciFetch>> = await undiciFetch(webImHandshakeUrl(), {
      method: request.method,
      headers: request.headers,
      body: typeof request.body === 'string' ? request.body : undefined,
      dispatcher,
    });
    const raw: string = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      text: async () => raw,
    };
  } finally {
    await dispatcher.close();
  }
}
