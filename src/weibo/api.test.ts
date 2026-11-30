import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  assertContactsResult,
  assertPrimaryInfoResult,
  assertQueryMessagesResult,
  classifyWeiboFailure,
  queryGroupMessages,
  WeiboApiError,
} from './api.js';
import { weiboFailureFixtures } from '../testing/fake-weibo.js';

describe('Weibo failure classifier', () => {
  test('classifies known auth, rate-limit, risk-control and malformed fixtures', () => {
    assert.equal(classifyWeiboFailure({ body: weiboFailureFixtures.authExpired }), 'auth');
    assert.equal(classifyWeiboFailure({ body: weiboFailureFixtures.rateLimited }), 'rate-limit');
    assert.equal(classifyWeiboFailure({ body: weiboFailureFixtures.riskControl }), 'risk-control');
    assert.equal(classifyWeiboFailure({ body: weiboFailureFixtures.malformedUnknown }), 'malformed');
  });

  test('treats a genuine empty messages array as a valid exhausted page', () => {
    assert.doesNotThrow(() => assertQueryMessagesResult('group-1', weiboFailureFixtures.genuineEmptyPage));
  });

  test('assertQueryMessagesResult throws typed auth failures for missing messages arrays', () => {
    assert.throws(
      () => assertQueryMessagesResult('group-1', weiboFailureFixtures.authExpired),
      (error: unknown) => error instanceof WeiboApiError && error.code === 'auth',
    );
  });

  test('primary info and contacts assertions classify HTTP-200 auth bodies', () => {
    assert.throws(
      () => assertPrimaryInfoResult(weiboFailureFixtures.authExpired),
      (error: unknown) => error instanceof WeiboApiError && error.code === 'auth',
    );
    assert.throws(
      () => assertContactsResult(weiboFailureFixtures.authExpired),
      (error: unknown) => error instanceof WeiboApiError && error.code === 'auth',
    );
  });

  test('page-backed query routes HTTP failures through the classifier', async () => {
    const page: { evaluate(): Promise<{ ok: boolean; status: number; statusText: string; text: string }> } = {
      async evaluate() {
        return {
          ok: false,
          status: 429,
          statusText: 'Too Many Requests',
          text: JSON.stringify(weiboFailureFixtures.rateLimited),
        };
      },
    };

    await assert.rejects(
      queryGroupMessages(page as never, 'group-1', '0', 20),
      (error: unknown) => error instanceof WeiboApiError && error.code === 'rate-limit',
    );
  });

  test('transport errors never expose raw upstream response bodies', async () => {
    const page: { evaluate(): Promise<{ ok: boolean; status: number; statusText: string; text: string }> } = {
      async evaluate() {
        return {
          ok: false,
          status: 403,
          statusText: 'Forbidden',
          text: '<html>login required csrf_token=secret-value</html>',
        };
      },
    };

    await assert.rejects(queryGroupMessages(page as never, 'group-1', '0', 20), (error: unknown) => {
      assert.ok(error instanceof WeiboApiError);
      assert.equal(error.code, 'auth');
      assert.doesNotMatch(error.message, /secret-value|csrf_token/);
      return true;
    });
  });
});
