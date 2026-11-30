import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { cookieValue } from './session.js';
import { safeAuthenticationCallback } from './continuation.js';

export const OIDC_FLOW_COOKIE = 'wg_oidc_flow' satisfies string;
export const OIDC_LINK_COOKIE = 'wg_oidc_link' satisfies string;
const MAX_AGE = 600 satisfies number;

interface Identity {
  issuer: string;
  subject: string;
  administrator?: boolean;
  username?: string;
}
interface Flow {
  state: string;
  nonce: string;
  verifier: string;
  callback: string;
}
interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}
export interface LazycatOidcOptions {
  issuer: string;
  clientId: string;
  clientSecret: string;
  publicBaseUrl: string;
  provisionNewUsers?: boolean;
  /** Only in local provider tests; never enabled by a deployment variable. */
  allowHttpForTests?: boolean;
}

export class LazycatOidc {
  private discovery?: Promise<Discovery>;
  private jwks?: ReturnType<typeof createRemoteJWKSet>;
  readonly redirectUri: string;
  readonly provisionNewUsers: boolean;

  constructor(private options: LazycatOidcOptions) {
    this.redirectUri = new URL('/auth/lazycat/callback', options.publicBaseUrl).href;
    this.provisionNewUsers = options.provisionNewUsers === true;
    for (const url of [options.issuer, this.redirectUri]) {
      if (new URL(url).protocol !== 'https:' && !options.allowHttpForTests)
        throw new Error('OIDC requires HTTPS');
    }
  }

  private seal(value: object, purpose: 'flow' | 'link'): string {
    const payload: string = Buffer.from(
      JSON.stringify({ ...value, purpose, expires: Math.floor(Date.now() / 1000) + MAX_AGE }),
    ).toString('base64url');
    const signature: string = createHmac('sha256', this.options.clientSecret)
      .update(payload)
      .digest('base64url');
    return `${payload}.${signature}`;
  }

  private unseal<T>(value: string | undefined, purpose: 'flow' | 'link'): T | undefined {
    if (!value || value.length > 4096) return undefined;
    const parts: string[] = value.split('.');
    if (parts.length !== 2) return undefined;
    const [payload, signature]: string[] = parts;
    const expected: NonSharedBuffer = createHmac('sha256', this.options.clientSecret)
      .update(payload)
      .digest();
    const supplied: Buffer<ArrayBuffer> = Buffer.from(signature, 'base64url');
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return undefined;
    try {
      const decoded: T & { purpose: string; expires: number } = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      );
      if (decoded.purpose !== purpose) return undefined;
      if (!Number.isInteger(decoded.expires) || decoded.expires <= Date.now() / 1000) return undefined;
      return decoded;
    } catch {
      return undefined;
    }
  }

  cookie(name: string, value = '', maxAge = MAX_AGE): string {
    return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
  }

  private async discover(): Promise<Discovery> {
    this.discovery ??= (async () => {
      const response: Response = await fetch(
        `${this.options.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`,
        {
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
        },
      );
      if (!response.ok) throw new Error('OIDC discovery failed');
      const document = (await response.json()) as Discovery;
      if (document.issuer !== this.options.issuer) throw new Error('OIDC issuer mismatch');
      for (const endpoint of [document.authorization_endpoint, document.token_endpoint, document.jwks_uri]) {
        const url: URL = new URL(endpoint);
        if (url.origin !== new URL(this.options.issuer).origin) throw new Error('Unexpected OIDC endpoint');
      }
      this.jwks = createRemoteJWKSet(new URL(document.jwks_uri));
      return document;
    })();
    try {
      return await this.discovery;
    } catch (error: unknown) {
      this.discovery = undefined;
      throw error;
    }
  }

  async start(callback: unknown): Promise<{ location: string; cookie: string }> {
    const discovery: Discovery = await this.discover();
    const flow: Flow = {
      state: randomBytes(32).toString('base64url'),
      nonce: randomBytes(32).toString('base64url'),
      verifier: randomBytes(32).toString('base64url'),
      callback: safeAuthenticationCallback(callback),
    };
    const location: URL = new URL(discovery.authorization_endpoint);
    location.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.options.clientId,
      redirect_uri: this.redirectUri,
      scope: 'openid profile groups',
      state: flow.state,
      nonce: flow.nonce,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(flow.verifier).digest('base64url'),
    }).toString();
    return { location: location.href, cookie: this.cookie(OIDC_FLOW_COOKIE, this.seal(flow, 'flow')) };
  }

  async complete(
    code: unknown,
    state: unknown,
    cookies?: string,
  ): Promise<{ identity: Identity; callback: string; linkCookie: string }> {
    const flow = this.unseal<Flow>(cookieValue(cookies, OIDC_FLOW_COOKIE), 'flow');
    if (
      !flow ||
      typeof flow.state !== 'string' ||
      typeof flow.nonce !== 'string' ||
      typeof flow.verifier !== 'string' ||
      typeof code !== 'string' ||
      !code ||
      state !== flow.state
    )
      throw new Error('Invalid OIDC state');
    const discovery: Discovery = await this.discover();
    const response: Response = await fetch(discovery.token_endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${encodeURIComponent(this.options.clientId)}:${encodeURIComponent(this.options.clientSecret)}`).toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.redirectUri,
        code_verifier: flow.verifier,
      }),
    });
    if (!response.ok) throw new Error('OIDC token exchange failed');
    const tokens = (await response.json()) as { id_token?: unknown };
    if (typeof tokens.id_token !== 'string') throw new Error('Missing OIDC identity token');
    const { payload }: { payload: import('jose', { with: { 'resolution-mode': 'import' } }).JWTPayload } =
      await jwtVerify(tokens.id_token, this.jwks!, {
        issuer: this.options.issuer,
        audience: this.options.clientId,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp', 'iat'],
        maxTokenAge: '10m',
      });
    if (payload.nonce !== flow.nonce || typeof payload.sub !== 'string' || !payload.sub)
      throw new Error('OIDC nonce or subject mismatch');
    if (payload.azp !== undefined && payload.azp !== this.options.clientId)
      throw new Error('OIDC authorized party mismatch');
    if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== this.options.clientId)
      throw new Error('OIDC authorized party missing');
    const identity: Identity = {
      issuer: this.options.issuer,
      subject: payload.sub,
      administrator: Array.isArray(payload.groups) && payload.groups.includes('ADMIN'),
      ...(typeof payload.preferred_username === 'string' ? { username: payload.preferred_username } : {}),
    };
    return {
      identity,
      callback: safeAuthenticationCallback(flow.callback),
      linkCookie: this.cookie(OIDC_LINK_COOKIE, this.seal(identity, 'link')),
    };
  }

  pendingIdentity(cookies?: string): Identity | undefined {
    const identity = this.unseal<Identity>(cookieValue(cookies, OIDC_LINK_COOKIE), 'link');
    return identity?.issuer === this.options.issuer &&
      typeof identity.subject === 'string' &&
      identity.subject
      ? identity
      : undefined;
  }
}

export function createLazycatOidc(
  publicBaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): LazycatOidc | undefined {
  if (!env.OIDC_CLIENT_ID || !env.OIDC_CLIENT_SECRET || !env.OIDC_ISSUER_URI) return undefined;
  return new LazycatOidc({
    issuer: env.OIDC_ISSUER_URI,
    clientId: env.OIDC_CLIENT_ID,
    clientSecret: env.OIDC_CLIENT_SECRET,
    publicBaseUrl,
    provisionNewUsers: env.WEIBOGROUP_MIGRATION_MODE === 'false',
  });
}
