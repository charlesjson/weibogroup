import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  ADMIN_SESSION_COOKIE,
  ADMIN_SESSION_MAX_AGE_SECONDS,
  createAdminSessionValue,
  hasValidAdminSession,
  safeSecretEqual,
  serializeAdminSessionCookie,
} from './session-auth.js';

describe('viewer/admin signed session', () => {
  test('round-trips a valid HttpOnly session and rejects expiry or tampering', () => {
    const now = 1_800_000_000;
    const token = 'admin-secret';
    const value = createAdminSessionValue(token, now);
    const header = `${ADMIN_SESSION_COOKIE}=${value}; theme=dark`;

    assert.equal(hasValidAdminSession(header, token, now), true);
    assert.equal(hasValidAdminSession(header, token, now + ADMIN_SESSION_MAX_AGE_SECONDS - 1), true);
    assert.equal(hasValidAdminSession(header, token, now + ADMIN_SESSION_MAX_AGE_SECONDS), false);
    const tamperedValue = `${value.slice(0, -1)}${value.endsWith('x') ? 'y' : 'x'}`;
    assert.equal(
      hasValidAdminSession(`${ADMIN_SESSION_COOKIE}=${tamperedValue}`, token, now),
      false,
    );
    const [payload64, signature] = value.split('.');
    const nonCanonicalValue = `${payload64}$.${signature}`;
    assert.equal(
      hasValidAdminSession(`${ADMIN_SESSION_COOKIE}=${nonCanonicalValue}`, token, now),
      false,
    );
    assert.equal(hasValidAdminSession(header, 'different-secret', now), false);
    assert.equal(hasValidAdminSession(undefined, token, now), false);
  });

  test('serializes a host-wide browser cookie without exposing it to JavaScript', () => {
    const cookie = serializeAdminSessionCookie('signed-value', { secure: true });
    assert.match(cookie, /^wg_admin=signed-value;/);
    assert.match(cookie, /Path=\//);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, new RegExp(`Max-Age=${ADMIN_SESSION_MAX_AGE_SECONDS}`));
  });

  test('compares secrets without accepting different lengths or values', () => {
    assert.equal(safeSecretEqual('same', 'same'), true);
    assert.equal(safeSecretEqual('same', 'different'), false);
    assert.equal(safeSecretEqual('', ''), true);
  });
});
