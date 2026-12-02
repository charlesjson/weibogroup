#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
const image = process.argv[2];
if (!image) throw new Error('Specify the built runtime image');
const baseCheck = String.raw`
// Match the initializer's root-to-node transition. A numeric Docker --user
// alone supplies the correct home automatically and misses this failure mode.
process.setgid(1000);
process.setuid(1000);
const fs = require('node:fs');
const assert = require('node:assert/strict');
assert.ok(fs.statSync('/etc/ssl/certs/ca-certificates.crt').size > 0,'Go HTTPS requires system roots');
assert.ok(fs.statSync('/app/dist/app/collector.js').isFile());
const worker = require('node:child_process').spawnSync('/app/dist/bin/weibogroup-collector-api', [], {
  input: '{"id":1,"op":"get"}\n', encoding:'utf8'
});
assert.equal(worker.status,0);
assert.equal(JSON.parse(worker.stdout).error,'malformed');
assert.equal(fs.existsSync('/usr/bin/google-chrome-stable'),false);
`;
const runtimeCheck = String.raw`
for (const directory of ['src','frontend','scripts','tests','.git','backups']) {
  assert.equal(fs.existsSync('/app/' + directory), false, directory + ' must not be in runtime');
}
for (const name of ['package-lock.json','tsconfig.json','vite.config.ts','README.md','config.yaml']) {
  assert.equal(fs.existsSync('/app/' + name), false, name + ' must not be in runtime');
}
for (const directory of ['dist','public','resources','config']) {
  for (const entry of fs.readdirSync('/app/' + directory, { recursive: true })) {
    assert.ok(!/\.(ts|tsx|vue|map)$/.test(entry), 'Unexpected application source/map: ' + entry);
  }
}
assert.deepEqual(fs.readdirSync('/app/config'), []);
assert.equal(typeof process.execve, 'function');
for (const name of ['typescript','tsx','vite','esbuild']) {
  assert.equal(fs.existsSync('/app/node_modules/' + name), false, 'Development dependency: ' + name);
}
for (const service of ['viewer','collector','discord-worker','lazycat-init']) {
  const bundle = '/app/dist/app/' + service + '.js';
  assert.ok(fs.statSync(bundle).size > 0, 'Missing compiled ' + service);
  assert.ok(!fs.readFileSync(bundle, 'utf8').includes('sourceMappingURL='), 'Source-map reference: ' + service);
}
assert.ok(fs.existsSync(process.env.WEIBO_WEBIM_CA_PATH));
assert.ok(fs.existsSync('/app/drizzle-pg/meta/_journal.json'));
require('pg'); require('@fastify/static'); require('telegraf'); require('discord.js');
(async () => {
  const { Worker } = require('node:worker_threads');
  const render = (name, input) => new Promise((resolve, reject) => {
    const worker = new Worker('/app/dist/exports/' + name + '-worker.js', { workerData: input });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => { if (code) reject(new Error('Export worker exited: ' + code)); });
  });
  const message = { messageId: '1', messageTime: 1783654242, senderUid: 'u', senderName: '测试',
    content: 'Runtime export verification', messageKind: 'user_message', isSystem: false, isRecalled: false, quote: null, assets: [] };
  const table = await render('message', { rows: [message], format: 'xlsx', filename: 'check', timeZone: 'Asia/Shanghai', locale: 'zh-CN' });
  assert.equal(Buffer.from(table.body).subarray(0, 2).toString(), 'PK');
  const document = await render('user', { input: { accountId: 'a', groupId: 'g', senderUid: 'u', format: 'zip', locale: 'zh-CN' },
    loaded: { messages: [message], truncated: false, accountLabel: 'a', groupName: 'g', senderName: '测试' },
    timeZone: 'Asia/Shanghai', fetched: new Map(), failed: new Map() });
  assert.equal(Buffer.from(document.body).subarray(0, 2).toString(), 'PK');
  console.log('PASS: compiled services, exports and browser-free Go collector');

})().catch(error => { console.error(error); process.exitCode=1; });
`;
const check =
  baseCheck +
  (process.argv[3] === '--collector' ? "console.log('PASS: Go collector and TLS roots');" : runtimeCheck);
execFileSync(
  'docker',
  [
    'run',
    '--rm',
    '--network',
    'none',
    '--user',
    '0:0',
    '--env',
    'HOME=/home/node',
    '--entrypoint',
    'node',
    image,
    '-e',
    check,
  ],
  { stdio: 'inherit' },
);
