import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
export const groups = [
  '-groups',
  'identity,account-management,directory,health,static,docs,messages,history,unread',
];
export const password = () => randomBytes(20).toString('hex');
export async function request(
  base: string,
  path: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const res = await fetch(base + path, {
    method,
    redirect: 'manual',
    headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(9000),
  });
  const raw = await res.text();
  const data = res.headers.get('content-type')?.includes('application/json') ? JSON.parse(raw) : raw;
  return { status: res.status, data, headers: res.headers, cookies: res.headers.getSetCookie() };
}
export type Reply = Awaited<ReturnType<typeof request>>;
export function check(res: Reply, status: number) {
  assert.equal(res.status, status, 'HTTP ' + res.status + ' ' + (res.data?.code ?? res.data?.error ?? ''));
  return res.data;
}
export function cookie(res: Reply, name = 'wg_session') {
  const field = res.cookies.find((c) => c.startsWith(name + '='));
  assert.ok(field, 'missing ' + name + ' cookie');
  return field.split(';')[0];
}
