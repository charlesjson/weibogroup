import { lookup } from 'node:dns/promises';
import { connect as connectTls, type TLSSocket } from 'node:tls';
import { SocksClient } from 'socks';
import { Agent, ProxyAgent, type Dispatcher, type buildConnector } from 'undici';
import type { ProxyConfig } from '../../notify/proxy.js';
import type { LookupAddress } from 'node:dns';

function proxyUrl(proxy: ProxyConfig): URL {
  const url: URL = new URL('http://localhost');
  url.hostname = proxy.host;
  url.port = String(proxy.port);
  return url;
}

function errorFrom(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

async function connectTlsSocket(
  socket: import('node:net').Socket,
  options: buildConnector.Options,
): Promise<TLSSocket> {
  return new Promise<TLSSocket>((resolve, reject: (reason?: unknown) => void) => {
    const secureSocket: TLSSocket = connectTls({
      socket,
      servername: options.servername || options.hostname,
      ALPNProtocols: ['http/1.1'],
    });
    secureSocket.once('secureConnect', () => resolve(secureSocket));
    secureSocket.once('error', reject);
  });
}

async function connectThroughSocks(
  proxy: ProxyConfig,
  options: buildConnector.Options,
): Promise<import('node:net').Socket | TLSSocket> {
  // Keep the existing socks5 behavior: resolve the destination locally before
  // asking the proxy to open the connection. This also gives SocksClient a
  // concrete IPv4/IPv6 address for Discord's endpoint.
  const destination: LookupAddress = await lookup(options.hostname);
  const { socket }: Awaited<ReturnType<typeof SocksClient.createConnection>> =
    await SocksClient.createConnection({
      command: 'connect',
      proxy: {
        host: proxy.host,
        port: proxy.port,
        type: 5,
        userId: proxy.username,
        password: proxy.password,
      },
      destination: {
        host: destination.address,
        port: Number(options.port),
      },
      timeout: 30_000,
      set_tcp_nodelay: true,
    });
  if (options.protocol !== 'https:') return socket;
  return connectTlsSocket(socket, options);
}

/** Build the Undici transport required by discord.js REST requests. */
export function createDiscordDispatcher(proxy: ProxyConfig): Dispatcher {
  if (proxy.type === 'http') {
    const token: string | undefined = proxy.username
      ? `Basic ${Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64')}`
      : undefined;
    return new ProxyAgent({ uri: proxyUrl(proxy).href, token });
  }

  const connect: buildConnector.connector = (options, callback) => {
    void connectThroughSocks(proxy, options).then(
      (socket) => callback(null, socket),
      (error: unknown) => callback(errorFrom(error), null),
    );
  };
  return new Agent({ connect });
}
