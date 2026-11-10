#!/usr/bin/env node
// Bounded, read-only production probes. Write routes receive invalid resource
// identifiers and empty payloads, so even an auth regression cannot send/recall.
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
const { values } = parseArgs({ options: { output: { type: 'string' }, 'connection-file': { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, rounds: { type: 'string', default: '3' }, concurrency: { type: 'string', default: '3' } } });
const rounds = Number(values.rounds), concurrency = Number(values.concurrency);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10 || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) throw Error('Use rounds=1..10 and concurrency=1..4');
const connection = JSON.parse(await readFile(values['connection-file'] ?? join(homedir(), '.config/dsh-weibogroup/connection.json'), 'utf8'));
const results = [];
async function request(name, path, query = {}, method = 'GET', expected = 200) {
  const url = new URL(path, connection.baseUrl);
  if (method === 'GET') for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
  const started = performance.now();
  const response = await fetch(url, { method, redirect: 'manual', signal: AbortSignal.timeout(30000),
    headers: { authorization: `Bearer ${connection.apiToken}`, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
    ...(method === 'POST' ? { body: JSON.stringify(query) } : {}),
  });
  const body = await response.text();
  let value; try { value = JSON.parse(body) } catch { throw Error(`${name}: HTTP ${response.status} non-JSON response`) }
  results.push({ operation: name, status: response.status, ms: Math.round(performance.now() - started), bytes: Buffer.byteLength(body),
    ok: response.status === expected || name === 'marketQuote' && response.status === 503 && /^MARKET_DATA_(DISABLED|NOT_CONFIGURED)$/.test(value.code),
    unavailable: name === 'marketQuote' && response.status === 503 && /^MARKET_DATA_(DISABLED|NOT_CONFIGURED)$/.test(value.code),
    ...(response.ok ? {} : { code: value.code }) });
  return value;
}
const accounts = await request('listAccounts', '/api/v1/accounts', { limit: 10 });
const groups = await request('listGroups', '/api/v1/groups', { limit: 20 });
const group = groups.groups.toSorted((a, b) => b.messageCount - a.messageCount)[0];
if (!group) throw Error('No visible groups');
const scope = { accountId: group.accountId, groupId: group.groupId };
const rosterPath = `/api/v1/accounts/${scope.accountId}/groups/${scope.groupId}/members`;
const roster = await request('listGroupMembers', rosterPath, { limit: 3 });
const member = roster.members[0];
if (!member) throw Error('No visible profiles');
const page = await request('searchMessages', '/api/v1/messages', { ...scope, limit: 3 });
const message = page.messages[0];
if (!message) throw Error('No visible messages');
const key = { ...scope, messageId: message.messageId };
const asset = message.assets[0] ?? { ...key, assetType: 'image', assetKey: 'qa-missing-asset' };
const date = value => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(value * 1000));
const range = { from: values.from ?? date((message.messageTime ?? Date.now() / 1000) - 6 * 86400), to: values.to ?? date(message.messageTime ?? Date.now() / 1000) };
await request('listUserMessageStats', '/api/v1/analytics/user-messages', { ...scope, ...range, limit: 3 });
await request('getKeywordStats', '/api/v1/analytics/keyword-stats', { ...scope, ...range, keyword: 'API' });
const jobs = [
 ['listAccounts', '/api/v1/accounts', { limit: 10 }],
 ['listGroups', '/api/v1/groups', { q: group.name, limit: 3 }],
 ['listGroupMembers', rosterPath, { q: member.uid, limit: 3 }],
 ['listUsers', '/api/v1/users', { ...scope, q: member.uid, limit: 3 }],
 ['getUserProfile', `/api/v1/users/${member.uid}`, {}],
 ['getUsersBatch', '/api/v1/users/batch', { uids: [member.uid] }, 'POST'],
 ['searchMessages', '/api/v1/messages', { ...scope, ...range, limit: 3 }],
 ['getMessagesBatch', '/api/v1/messages/batch', { keys: [key], raw: false }, 'POST'],
 ['getAssetsBatch', '/api/v1/assets/batch', { keys: [{ ...key, assetType: asset.assetType, assetKey: asset.assetKey }] }, 'POST'],
 ['getMessageContext', '/api/v1/messages/context', { ...key, before: 1, after: 1 }],
 ['getMessageWindow', '/api/v1/messages/window', { ...scope, beforeMessageId: key.messageId, limit: 3 }],
 ['findFirstMessageInRange', '/api/v1/messages/jump', { ...scope, ...range }],
 ['getMessageTimeline', '/api/v1/messages/timeline', { ...scope, ...range, period: 'daily' }],
 ['getPlatformStats', '/api/v1/analytics/stats', {}],
 ['listUserMessageStats', '/api/v1/analytics/user-messages', { ...scope, limit: 3 }],
 ['getKeywordStats', '/api/v1/analytics/keyword-stats', { ...scope, keyword: 'API', period: 'monthly' }],
 ['getWordCloud', '/api/v1/analytics/wordcloud', { ...scope, ...range, limit: 10 }],
 ['marketQuote', '/api/v1/market/quote', { assetType: 'crypto', symbol: 'BTCUSDT' }],
];
const queue = Array.from({ length: rounds }, () => jobs).flat();
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (queue.length) {
    const job = queue.shift(); if (!job) return;
    try { await request(...job) } catch (error) { results.push({ operation: job[0], ok: false, error: error.message }) }
  }
}));
for (const [name, suffix] of [['sendGroupMessage', ''], ['sendGroupImage', '/image'], ['sendGroupVideo', '/video'], ['recallGroupMessage', '/qa-missing-message/recall']]) {
  await request(name, `/api/v1/accounts/qa-nonexistent-account/groups/qa-nonexistent-group/messages${suffix}`, {}, 'POST', 403);
}
const operations = [...new Set(results.map(row => row.operation))].map(operation => {
 const rows = results.filter(row => row.operation === operation), times = rows.map(row => row.ms).filter(Number.isFinite).sort((a, b) => a - b);
 return { operation, calls: rows.length, failures: rows.filter(row => !row.ok).length, statuses: [...new Set(rows.map(row => row.status))],
   unavailableCalls: rows.filter(row => row.unavailable).length,
   medianMs: times[Math.floor(times.length / 2)], maxMs: times.at(-1), maxBytes: Math.max(...rows.map(row => row.bytes ?? 0)) };
});
const report = { at: new Date().toISOString(), rounds, concurrency, totalCalls: results.length, failedCalls: results.filter(row => !row.ok).length,
  unavailableCalls: results.filter(row => row.unavailable).length, unavailableOperations: [...new Set(results.filter(row => row.unavailable).map(row => row.operation))], operations, results };
if (values.output) await writeFile(values.output, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ totalCalls: report.totalCalls, failedCalls: report.failedCalls, unavailableCalls: report.unavailableCalls, unavailableOperations: report.unavailableOperations, operations }));
if (report.failedCalls) process.exitCode = 1;
