import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  hashPassword,
  isValidPassword,
  isValidUsername,
  normalizeUsername,
  verifyPassword,
} from './password.js';

describe('application-user credentials', () => {
  test('normalizes and validates login names', () => {
    assert.equal(normalizeUsername('  Alice.Admin  '), 'alice.admin');
    assert.equal(isValidUsername('alice-admin'), true);
    assert.equal(isValidUsername('ab'), false);
    assert.equal(isValidUsername('../admin'), false);
  });

  test('hashes passwords with a random salt and verifies without plaintext storage', async () => {
    const password = 'correct horse battery staple' satisfies string;
    const first: string = await hashPassword(password);
    const second: string = await hashPassword(password);
    assert.notEqual(first, second);
    assert.equal(first.includes(password), false);
    assert.equal(await verifyPassword(password, first), true);
    assert.equal(await verifyPassword('wrong password value', first), false);
    assert.equal(await verifyPassword(password, `${first}$tampered`), false);
  });

  test('requires bounded non-trivial password length', () => {
    assert.equal(isValidPassword('short'), false);
    assert.equal(isValidPassword('long-enough-password'), true);
    assert.equal(isValidPassword('x'.repeat(257)), false);
  });
});
