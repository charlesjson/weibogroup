import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createSecureServer, type ServerOptions } from 'node:https';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';

export const clientId = 'test-client' satisfies string;
export const clientSecret = 'test-oidc-secret' satisfies string;
export async function startOidcProvider(origin: string, tls?: ServerOptions) {
  let issuer: string;
  let privateKey: CryptoKey;
  let publicJwk: Awaited<ReturnType<typeof exportJWK>>;
  const grants = new Map<string, { challenge: string; nonce: string; claims: JWTPayload }>();
  const handler = async (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/.well-known/openid-configuration') {
      response.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/keys`,
        }),
      );
    } else if (request.url === '/keys') {
      response.end(JSON.stringify({ keys: [publicJwk] }));
    } else if (request.url === '/token') {
      let body: string = '';
      for await (const chunk of request) body += chunk;
      const form: URLSearchParams = new URLSearchParams(body);
      const code: string = form.get('code') || '';
      const grant: ReturnType<typeof grants.get> = grants.get(code);
      grants.delete(code); // Authorization codes may only be redeemed once.
      if (
        !grant ||
        request.headers.authorization !==
          `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}` ||
        form.get('redirect_uri') !== `${origin}/auth/lazycat/callback` ||
        createHash('sha256')
          .update(form.get('code_verifier') || '')
          .digest('base64url') !== grant.challenge
      ) {
        response.writeHead(400).end('{"error":"invalid_grant"}');
        return;
      }
      const now: number = Math.floor(Date.now() / 1000);
      const token: string = await new SignJWT({
        nonce: grant.nonce,
        groups: ['ADMIN'],
        iss: issuer,
        aud: clientId,
        sub: 'platform-user',
        iat: now,
        exp: now + 300,
        ...grant.claims,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
        .sign(privateKey);
      response.end(JSON.stringify({ id_token: token }));
    } else response.writeHead(404).end('{}');
  };
  const provider = tls ? createSecureServer(tls, handler) : createServer(handler);

  function issue(location: string, claims: JWTPayload = {}): { code: string; state: string } {
    const query: URLSearchParams = new URL(location).searchParams;
    assert.equal(query.get('code_challenge_method'), 'S256');
    const code: ReturnType<typeof randomUUID> = randomUUID();
    grants.set(code, { challenge: query.get('code_challenge')!, nonce: query.get('nonce')!, claims });
    return { code, state: query.get('state')! };
  }
  const keys: Awaited<ReturnType<typeof generateKeyPair>> = await generateKeyPair('RS256');
  privateKey = keys.privateKey;
  publicJwk = { ...(await exportJWK(keys.publicKey)), kid: 'test-key', alg: 'RS256' };
  await new Promise<void>((accept) => provider.listen(0, '127.0.0.1', accept));
  const address: ReturnType<typeof provider.address> = provider.address();
  assert.ok(address && typeof address === 'object');
  issuer = `${tls ? 'https' : 'http'}://127.0.0.1:${address.port}`;
  return {
    issuer,
    issue,
    close: () => new Promise<void>((ok, fail) => provider.close((err) => (err ? fail(err) : ok()))),
  };
}
