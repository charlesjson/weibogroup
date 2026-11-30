import assert from 'node:assert/strict';
import { test } from 'node:test';
import { databaseLogTarget } from './connection-string.js';

test('databaseLogTarget strips credentials and query parameters', () => {
  const target: string = databaseLogTarget(
    'postgres://secret-user:secret-pass@db.example:5432/weibogroup?sslmode=require',
  );
  assert.equal(target, 'postgres://db.example:5432/weibogroup');
  assert.doesNotMatch(target, /secret|sslmode/);
});
