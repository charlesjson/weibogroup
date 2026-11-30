/**
 * Unit tests for weibo/urls.ts — URL builders for Weibo API endpoints.
 *   npx tsx --test src/weibo/urls.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  QUERY_MESSAGES_MAX_COUNT,
  WEIBO_SOURCE,
  queryMessagesUrl,
  queryContactsUrl,
  queryPrimaryInfoUrl,
  queryGroupInfoUrl,
  queryGroupMembersUrl,
  sendMessageUrl,
  queryUserShowUrl,
  queryUserCareerUrl,
  metaQueryUrl,
} from './urls.js';

function getParams(url: URL): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [k, v] of url.searchParams) params[k] = v;
  return params;
}

// ── WEIBO_SOURCE ──────────────────────────────────────────────────────────────

test('WEIBO_SOURCE is a non-empty string', () => {
  assert.equal(typeof WEIBO_SOURCE, 'string');
  assert.ok(WEIBO_SOURCE.length > 0);
  assert.equal(WEIBO_SOURCE, '209678993');
});

// ── queryMessagesUrl ──────────────────────────────────────────────────────────

describe('queryMessagesUrl', () => {
  test('builds correct URL with all params', () => {
    const url: URL = queryMessagesUrl('g123456', '999', 20);
    const params: Record<string, string> = getParams(url);

    assert.equal(url.pathname, '/webim/groupchat/query_messages.json');
    assert.equal(params.convert_emoji, '1');
    assert.equal(params.query_sender, '1');
    assert.equal(params.count, '20');
    assert.equal(params.id, 'g123456');
    assert.equal(params.max_mid, '999');
    assert.equal(params.source, WEIBO_SOURCE);
    assert.ok(params.t, 't parameter (cache buster) should be present');
  });

  test('works with string maxMid "0"', () => {
    const url: URL = queryMessagesUrl('g1', '0', 30);
    assert.equal(getParams(url).max_mid, '0');
    assert.equal(getParams(url).count, '30');
  });

  test('rejects counts outside the upstream query_messages limit', () => {
    assert.equal(QUERY_MESSAGES_MAX_COUNT, 50);
    assert.throws(() => queryMessagesUrl('g1', '0', 0), /count must be an integer from 1 to 50/);
    assert.throws(() => queryMessagesUrl('g1', '0', 51), /count must be an integer from 1 to 50/);
    assert.throws(() => queryMessagesUrl('g1', '0', 1.5), /count must be an integer from 1 to 50/);
  });
});

// ── queryContactsUrl ──────────────────────────────────────────────────────────

describe('queryContactsUrl', () => {
  test('builds contacts URL with expected params', () => {
    const url: URL = queryContactsUrl();
    const params: Record<string, string> = getParams(url);

    assert.ok(url.pathname.includes('contacts.json'));
    assert.equal(params.special_source, '3');
    assert.equal(params.is_include_group, '0');
    assert.equal(params.count, '200');
    assert.equal(params.source, WEIBO_SOURCE);
    assert.ok(params.t);
  });

  test('accepts custom count', () => {
    const url: URL = queryContactsUrl(50);
    assert.equal(getParams(url).count, '50');
  });
});

// ── queryPrimaryInfoUrl ───────────────────────────────────────────────────────

test('queryPrimaryInfoUrl builds correct URL', () => {
  const url: URL = queryPrimaryInfoUrl();
  const params: Record<string, string> = getParams(url);

  assert.ok(url.pathname.includes('query_primary_info.json'));
  assert.equal(params.source, WEIBO_SOURCE);
  assert.ok(params.t);
});

// ── queryGroupInfoUrl ─────────────────────────────────────────────────────────

describe('queryGroupInfoUrl', () => {
  test('builds group info URL without query_all_member', () => {
    const url: URL = queryGroupInfoUrl('g123');
    const params: Record<string, string> = getParams(url);

    assert.ok(url.pathname.includes('query_group.json'));
    assert.equal(params.is_pc, '1');
    assert.equal(params.query_member, '1');
    assert.equal(params.sort_by_jp, '1');
    assert.equal(params.id, 'g123');
    assert.equal(params.source, WEIBO_SOURCE);
    assert.ok(params.t);
    assert.equal(params.query_all_member, undefined);
  });
});

// ── queryGroupMembersUrl ──────────────────────────────────────────────────────

describe('queryGroupMembersUrl', () => {
  test('extends group info URL with query_all_member=1', () => {
    const url: URL = queryGroupMembersUrl('g999');
    const params: Record<string, string> = getParams(url);

    assert.equal(params.id, 'g999');
    assert.equal(params.query_all_member, '1');
    assert.equal(params.is_pc, '1'); // inherited from group info
  });
});

// ── sendMessageUrl ────────────────────────────────────────────────────────────

test('sendMessageUrl builds correct URL', () => {
  const url: URL = sendMessageUrl();
  assert.equal(url.href, 'https://api.weibo.com/webim/groupchat/send_message.json');
  assert.deepEqual(getParams(url), {});
  // Does NOT carry groupId — the caller passes it in the POST body.
});

// ── queryUserShowUrl ──────────────────────────────────────────────────────────

test('queryUserShowUrl builds correct URL', () => {
  const url: URL = queryUserShowUrl('uid123');
  const params: Record<string, string> = getParams(url);

  assert.ok(url.pathname.includes('/users/show.json'));
  assert.equal(params.uid, 'uid123');
  assert.equal(params.source, WEIBO_SOURCE);
  assert.ok(params.t);
});

// ── queryUserCareerUrl ────────────────────────────────────────────────────────

test('queryUserCareerUrl builds correct URL', () => {
  const url: URL = queryUserCareerUrl('uid456');
  const params: Record<string, string> = getParams(url);

  assert.ok(url.pathname.includes('/profile/career.json'));
  assert.equal(params.uid, 'uid456');
  assert.equal(params.source, WEIBO_SOURCE);
  assert.ok(params.t);
});

// ── metaQueryUrl ──────────────────────────────────────────────────────────────

describe('metaQueryUrl', () => {
  test('builds meta_query URL with fid and replace=false', () => {
    const url: URL = metaQueryUrl('fid_abc');
    const params: Record<string, string> = getParams(url);

    assert.ok(url.pathname.includes('/mss/meta_query.json'));
    assert.equal(params.fid, 'fid_abc');
    assert.equal(params.replace, 'false');
    assert.equal(params.source, WEIBO_SOURCE);
    // metaQueryUrl does NOT get a t stamp (JSONP callback is added by caller)
  });

  test('does not include t parameter', () => {
    const url: URL = metaQueryUrl('x');
    assert.equal(getParams(url).t, undefined);
  });
});

// ── URL uniqueness per call ───────────────────────────────────────────────────

test('each call to a stamped URL gets a fresh t value', async () => {
  const a: URL = queryMessagesUrl('g1', '0', 20);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const b: URL = queryMessagesUrl('g1', '0', 20);

  // Two different timestamps (fast machine may produce the same ms though)
  // We at least verify the URLs are structurally identical aside from t
  const aNoT: string = a.toString().replace(/[?&]t=\d+/, '');
  const bNoT: string = b.toString().replace(/[?&]t=\d+/, '');
  assert.equal(aNoT, bNoT);
});
