import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { Agent } from 'node:https';

export interface ProxyConfig {
  type: 'http' | 'socks5';
  host: string;
  port: number;
  username?: string;
  password?: string;
}

/**
 * Build a {@link ProxyConfig} from the raw columns stored on a telegram bot
 * row. Returns `undefined` when proxying is disabled or misconfigured (unknown
 * type, missing host/port), so callers can treat "no proxy" uniformly.
 */
export function toProxyConfig(
  proxyType: string,
  proxyHost: string,
  proxyPort: number,
  proxyUsername: string,
  proxyPassword: string,
): ProxyConfig | undefined {
  if ((proxyType !== 'http' && proxyType !== 'socks5') || !proxyHost || !proxyPort) return undefined;
  return {
    type: proxyType,
    host: proxyHost,
    port: proxyPort,
    username: proxyUsername || undefined,
    password: proxyPassword || undefined,
  };
}

/** Create an HTTP(S)/SOCKS5 agent for the given proxy, with URL-encoded auth. */
export function createAgent(proxy: ProxyConfig): Agent {
  const auth = proxy.username && proxy.password
    ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password)}@`
    : proxy.username
      ? `${encodeURIComponent(proxy.username)}@`
      : '';
  if (proxy.type === 'socks5') return new SocksProxyAgent(`socks5://${auth}${proxy.host}:${proxy.port}`);
  return new HttpsProxyAgent(`http://${auth}${proxy.host}:${proxy.port}`);
}
