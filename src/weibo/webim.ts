const WEBIM_HANDSHAKE_ENDPOINT = 'https://web.im.weibo.com/im/handshake' satisfies string;

export interface WebImHttpRequest {
  method: string;
  headers: Record<string, string>;
  body?: string | FormData | Buffer;
  timeoutMs?: number;
}

export interface WebImHttpResponse {
  ok: boolean;
  status: number;
  statusText: string;
  text(): Promise<string>;
}

export function webImHandshakeUrl(): URL {
  return new URL(WEBIM_HANDSHAKE_ENDPOINT);
}

export function createWebImHandshakePayload(): Array<Record<string, unknown>> {
  return [
    {
      id: '1',
      version: '1.0',
      minimumVersion: '1.0',
      channel: '/meta/handshake',
      supportedConnectionTypes: ['long-polling', 'callback-polling'],
      advice: { timeout: 60_000, interval: 0 },
    },
  ];
}
