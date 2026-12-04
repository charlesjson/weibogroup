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
      const redis=await redisBinding(globalThis.__handoffConfig);
      const path=process.env.WG_HANDOFF_TARGET_FILE;if(!path)fail();const fs=require('node:fs');fs.mkdirSync(require('node:path').dirname(path),{recursive:true,mode:0o700});const fd=fs.openSync(path,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify({...result.rows[0],resources,redis,config:globalThis.__handoffRaw}));fs.fsyncSync(fd)}finally{fs.closeSync(fd)};
      originalExit(0);
    })().catch(fail);
    // Stop the original startup before it receives a pool or starts migrations.
    throw new Error(marker);
  }
};
setTimeout(fail, 12000).unref();
async function redisBinding(config) {
 if(!config)throw new Error('missing actual config');
 if(!config.redisUrl)return {enabled:false,runId:'',db:0};
 const client=require('redis').createClient({url:config.redisUrl,socket:{connectTimeout:config.redisConnectTimeoutMs,reconnectStrategy:false}});client.on('error',()=>{});
 try {await client.connect();const info=await client.sendCommand(['INFO','server']),detail=await client.sendCommand(['CLIENT','INFO']);
 const runId=/^run_id:([a-f0-9]{40})\r?$/m.exec(info)?.[1],db=/(?:^| )db=(\d+)(?: |$)/.exec(detail)?.[1];
 if(!runId||db===undefined)throw new Error('unverifiable Redis binding');return {enabled:true,runId,db:Number(db)};
 }finally{client.destroy()}
}
try {
 const fs=require('node:fs'),Module=require('node:module'),file=process.cwd()+'/dist/app/viewer.js';
 const source=fs.readFileSync(file,'utf8'),hash=require('node:crypto').createHash('sha256').update(source).digest('hex');
 if(hash!=='4eef8a3017a37df2493900597f8349e94bc173ff383d1970ec8a849765119360')fail();
 const marker='startViewer().catch((error) => {';
 if(source.split(marker).length!==2)fail();
 // Capture the actual frozen loader result; no second parser or guessed env
 // precedence. The original Pool interception still prevents all migrations.
 const instrumented=source.replace(marker,`const originalHandoffLoader=loadConfig;loadConfig=(...args)=>{const read=fs.readFileSync;let captured;fs.readFileSync=(name,...options)=>{const result=read(name,...options);if(typeof result==='string')captured={path:require('node:path').resolve(String(name)),data:Buffer.from(result).toString('base64'),format:String(name).endsWith('.json')?'json':'yaml'};return result};try{const cfg=originalHandoffLoader(...args);if(!captured)throw new Error('missing configuration snapshot');globalThis.__handoffRaw=captured;globalThis.__handoffConfig=cfg;return cfg}finally{fs.readFileSync=read}};`+marker);
 const loaded=new Module(file,module);loaded.filename=file;loaded.paths=Module._nodeModulePaths(process.cwd()+'/dist/app');loaded._compile(instrumented,file);
}
catch (error) { if (!checking || error.message !== marker) fail(); }
