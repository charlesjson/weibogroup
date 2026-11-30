import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { diffCookies, isChatUiLoggedInText, summarizePrimaryInfo } from './session.js';

describe('collector session helpers', () => {
  test('isChatUiLoggedInText accepts visible chat UI text', () => {
    assert.equal(isChatUiLoggedInText('陈陈想吃西瓜\n聊天\n联系人\n茧房建筑师协会'), true);
    assert.equal(isChatUiLoggedInText('消息\n群\n联系人'), true);
  });

  test('isChatUiLoggedInText rejects login prompts even with chat-like words', () => {
    assert.equal(isChatUiLoggedInText('扫码登录\n消息\n请输入手机号'), false);
    assert.equal(isChatUiLoggedInText('账号登录 验证码 联系人'), false);
    assert.equal(isChatUiLoggedInText('微博首页 热搜'), false);
  });

  test('summarizePrimaryInfo reports shape without exposing nested profile data', () => {
    const summary: Record<string, unknown> = summarizePrimaryInfo({
      profile: {
        id: '8014516591',
        screen_name: '陈陈想吃西瓜',
        token: 'secret-token',
      },
      result: true,
      extra: 'value',
    });

    assert.deepEqual(summary, {
      keys: ['profile', 'result', 'extra'],
      hasProfile: true,
      profileIdPresent: true,
      result: true,
      errorCode: undefined,
      error: undefined,
    });
  });

  test('summarizePrimaryInfo extracts common error fields', () => {
    const summary: Record<string, unknown> = summarizePrimaryInfo({
      error_code: 10001,
      errmsg: 'auth failed',
    });
    assert.equal(summary.hasProfile, false);
    assert.equal(summary.profileIdPresent, false);
    assert.equal(summary.errorCode, 10001);
    assert.equal(summary.error, 'auth failed');
  });

  test('diffCookies detects added, removed and changed cookies by name + domain', () => {
    const diff: ReturnType<typeof diffCookies> = diffCookies(
      [
        { name: 'SUB', domain: '.sina.com.cn', value: 'old' },
        { name: 'XSRF-TOKEN', domain: '.weibo.com', value: 'gone' },
        { name: 'ULV', domain: '.weibo.com', value: 'same' },
      ],
      [
        { name: 'SUB', domain: '.sina.com.cn', value: 'new' },
        { name: 'BAYEUX_BROWSER', domain: '.weibo.com', value: 'added' },
        { name: 'ULV', domain: '.weibo.com', value: 'same' },
      ],
    );

    assert.deepEqual(diff.added, ['BAYEUX_BROWSER']);
    assert.deepEqual(diff.removed, ['XSRF-TOKEN']);
    assert.deepEqual(diff.changed, ['SUB']);
  });
});
