import assert from 'node:assert/strict';
type Credential = Record<string, string>;
type Data = Record<string, any>;
export async function call(
  base: string,
  path: string,
  credential: Credential = {},
  body?: unknown,
  method = body ? 'POST' : 'GET',
) {
  const response = await fetch(base + path, {
    method,
    redirect: 'manual',
    headers: { ...credential, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const raw = Buffer.from(await response.arrayBuffer()),
    type = response.headers.get('content-type');
  return {
    status: response.status,
    headers: Object.fromEntries(
      ['content-type', 'cache-control', 'location', 'content-range'].map((k) => [k, response.headers.get(k)]),
    ),
    body: (type?.includes('application/json') && raw.length
      ? JSON.parse(raw.toString())
      : raw.toString()) as Data,
    bytes: raw.length,
  };
}
export async function issue(base: string, name: string) {
  const res = await fetch(base + '/api/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: name, password: 'local-test-password-123' }),
  });
  const body = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  const cookie = res.headers
    .getSetCookie()
    .map((s) => s.split(';')[0])
    .find((s) => s.startsWith('wg_session='));
  assert.ok(cookie);
  const session = { cookie };
  const token = async (scopes: string[]) => {
    const res = await call(base, '/api/admin/api-tokens', session, { name: 'fixture', scopes });
    assert.equal(res.status, 201);
    return { authorization: 'Bearer ' + res.body.token };
  };
  return { id: body.user.id, session, token };
}
