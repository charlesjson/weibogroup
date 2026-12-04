// Observe the released bundle's real Pool options before it can migrate, listen
// or write. Its existing loader selects file/env settings; pg.Client uses those
// exact options and the released pg driver for a read-only target check.
const pg = require('pg');
const originalExit = process.exit.bind(process);
const marker = 'HANDBACK_TARGET_ONLY';
let checking = false;
const fail = () => originalExit(2);
// Compose run retains the frozen service's image, environment, mounts and UID.
// The Pool interception below happens before AI routes register, so explicitly
// perform the same protocol load here before admitting any traffic cutover.
const resources = { uid: process.getuid(), analysisEnabled: Boolean(process.env.AI_ANALYSIS_SOCKET), protocolSHA256: '' };
try {
  if (resources.analysisEnabled) {
    const path = require('node:path').resolve('rpc/analysis.proto');
    const bytes = require('node:fs').readFileSync(path);
    resources.protocolSHA256 = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
    if (resources.protocolSHA256 !== '705ef5c2369d19d824871ea64515f89b9b66351d9f1e507c2819f074c0cc21d5') fail();
    const definition = require('@grpc/proto-loader').loadSync(path);
    if (definition['weibogroup.analysis.Analysis']?.Submit?.path !== '/weibogroup.analysis.Analysis/Submit') fail();
  }
} catch { fail(); }
process.exit = () => { if (!checking) fail(); };
pg.Pool = class {
  constructor(options) {
    if (checking) fail();
    checking = true;
    const client = new pg.Client(options);
    (async () => {
      await client.connect();
      await client.query('begin read only');
      const result = await client.query(process.env.WG_HANDOFF_QUERY);
      await client.query('rollback');
      await client.end();
      console.log('HANDBACK_TARGET=' + JSON.stringify({ ...result.rows[0], resources }));
      originalExit(0);
    })().catch(fail);
    // Stop the original startup before it receives a pool or starts migrations.
    throw new Error(marker);
  }
};
setTimeout(fail, 12000).unref();
try { require(process.cwd() + '/dist/app/viewer.js'); }
catch (error) { if (!checking || error.message !== marker) fail(); }
