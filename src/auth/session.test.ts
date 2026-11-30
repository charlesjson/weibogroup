import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  cookieValue,
  generateSessionToken,
  hashSessionToken,
  serializeExpiredUserSessionCookie,
  serializeUserSessionCookie,
  USER_SESSION_COOKIE,
  USER_SESSION_MAX_AGE_SECONDS,
} from './session.js';

describe('application-user browser sessions', () => {
  test('generates random opaque tokens and stable storage hashes', () => {
    const first: string = generateSessionToken();
    const second: string = generateSessionToken();
    assert.match(first, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(first, second);
    assert.equal(hashSessionToken(first), hashSessionToken(first));
    assert.notEqual(hashSessionToken(first), first);
  });

  test('reads an exact cookie name without decoding or accepting a prefix match', () => {
    const header: 'other=1; wg_session=opaque=value; wg_session_old=ignored' = `other=1; ${USER_SESSION_COOKIE}=opaque=value; ${USER_SESSION_COOKIE}_old=ignored`;
    assert.equal(cookieValue(header, USER_SESSION_COOKIE), 'opaque=value');
    assert.equal(cookieValue(header, 'missing'), undefined);
    assert.equal(cookieValue(undefined, USER_SESSION_COOKIE), undefined);
  });

  test('serializes secure, HttpOnly session and matching expiry cookies', () => {
    const active: string = serializeUserSessionCookie('opaque-token', { secure: true });
    assert.match(active, new RegExp(`^${USER_SESSION_COOKIE}=opaque-token;`));
    assert.match(active, /Path=\//);
    assert.match(active, /HttpOnly/);
    assert.match(active, /SameSite=Lax/);
    assert.match(active, new RegExp(`Max-Age=${USER_SESSION_MAX_AGE_SECONDS}`));
    assert.match(active, /; Secure$/);

    const expired: string = serializeExpiredUserSessionCookie({ secure: true });
    assert.match(expired, new RegExp(`^${USER_SESSION_COOKIE}=;`));
    assert.match(expired, /Max-Age=0/);
    assert.match(expired, /; Secure$/);
  });
});
