import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loginLocation, safeAuthenticationCallback } from './continuation.js';

describe('browser authentication continuation', () => {
  test('keeps same-origin paths with query and hash', () => {
    assert.equal(
      safeAuthenticationCallback('/admin/jobs?status=running#latest'),
      '/admin/jobs?status=running#latest',
    );
  });

  test('rejects external, protocol-relative, login-loop and malformed callbacks', () => {
    for (const value of [
      'https://attacker.example/admin',
      '//attacker.example/admin',
      '/login?callback=/admin',
      '/\\attacker.example',
      '/admin\nLocation:https://attacker.example',
    ]) {
      assert.equal(safeAuthenticationCallback(value), '/');
    }
  });

  test('builds a login location carrying the original route', () => {
    assert.equal(
      loginLocation('/admin/telegram?section=rules'),
      '/login?callback=%2Fadmin%2Ftelegram%3Fsection%3Drules',
    );
  });
});
