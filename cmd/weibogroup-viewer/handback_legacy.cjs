// Observe the released bundle's real Pool options before it can migrate, listen
// or write. Its existing loader selects file/env settings; pg.Client uses those
// exact options and the released pg driver for a read-only target check.
const pg = require('pg');
const originalExit = process.exit.bind(process);
const marker = 'HANDBACK_TARGET_ONLY';
let checking = false;
const fail = () => originalExit(2);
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
      console.log('HANDBACK_TARGET=' + JSON.stringify(result.rows[0]));
      originalExit(0);
    })().catch(fail);
    // Stop the original startup before it receives a pool or starts migrations.
    throw new Error(marker);
  }
};
setTimeout(fail, 12000).unref();
try { require(process.cwd() + '/dist/app/viewer.js'); }
catch (error) { if (!checking || error.message !== marker) fail(); }
