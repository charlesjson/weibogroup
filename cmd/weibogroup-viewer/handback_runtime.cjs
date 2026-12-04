// Frozen 4562a69 startup adapter: validate the actual Pool options before any
// migration/query, then execute the unchanged business bundle and handlers.
const fs=require('node:fs'),Module=require('node:module'),crypto=require('node:crypto'),pg=require('pg');
const approval=JSON.parse(fs.readFileSync(process.env.WG_HANDOFF_APPROVAL_FILE,'utf8'));
const OriginalPool=pg.Pool;
async function verify(options){
 // Worker threads inherit NODE_OPTIONS but do not load the Viewer entry.
 // Their actual PG clients are still checked below; only the main Viewer
 // constructs the shared Redis asset cache from this captured configuration.
 const cfg=globalThis.__handoffRuntimeConfig;if(!cfg)return;
 let binding={enabled:false,runId:'',db:0};
 if(cfg.redisUrl){const redis=require('redis').createClient({url:cfg.redisUrl,socket:{connectTimeout:cfg.redisConnectTimeoutMs,reconnectStrategy:false}});redis.on('error',()=>{});
 try{await redis.connect();const info=await redis.sendCommand(['INFO','server']),detail=await redis.sendCommand(['CLIENT','INFO']);
 const runId=/^run_id:([a-f0-9]{40})\r?$/m.exec(info)?.[1],db=/(?:^| )db=(\d+)(?: |$)/.exec(detail)?.[1];if(!runId||db===undefined)throw new Error('Redis approval unavailable');binding={enabled:true,runId,db:Number(db)};
 }finally{redis.destroy()}}
 const expected=approval.original.redis;if(!expected||binding.enabled!==expected.enabled||binding.runId!==expected.runId||binding.db!==expected.db)throw new Error('Redis approval mismatch');
}
async function verifyPG(client){
 await client.query('begin read only');try{const result=await client.query(approval.query);if(JSON.stringify(result.rows[0].target)!==JSON.stringify(approval.original.target))throw new Error('PG approval mismatch')}finally{await client.query('rollback')}
}
const verifiedClients=new WeakSet();
pg.Pool=class extends OriginalPool {
 constructor(options){super(options);this.approved=verify(options).catch(()=>{throw new Error('HANDOFF_TARGET_UNAPPROVED')});this.approved.catch(()=>{})}
 connect(callback){const pending=this.approved.then(()=>super.connect()).then(async client=>{if(!verifiedClients.has(client)){try{await verifyPG(client);verifiedClients.add(client)}catch(error){client.release(error);throw new Error("HANDOFF_TARGET_UNAPPROVED")}}return client});if(callback){pending.then(c=>callback(null,c,c.release.bind(c)),error=>callback(error));return}return pending}
};
const originalLoader=Module._extensions['.js'];
Module._extensions['.js']=(module,filename)=>{
 if(filename!==process.cwd()+'/dist/app/viewer.js')return originalLoader(module,filename);
 let source=fs.readFileSync(filename,'utf8');if(crypto.createHash('sha256').update(source).digest('hex')!=='4eef8a3017a37df2493900597f8349e94bc173ff383d1970ec8a849765119360')throw new Error('unsupported handoff runtime bundle');
 const cacheGate='  if (cacheable && !refresh) {';if(source.split(cacheGate).length!==2)throw new Error('unsupported cache boundary');source=source.replace(cacheGate,'  if (cacheable && refresh) await context.assetCache.checkRefresh?.(rawUrl, accountId);\n'+cacheGate);
 const marker='startViewer().catch((error) => {';if(source.split(marker).length!==2)throw new Error('unsupported startup');
 module._compile(source.replace(marker,`const approvedConfig=loadConfig();globalThis.__handoffRuntimeConfig=approvedConfig;loadConfig=()=>approvedConfig;const originalAssetCache=createAssetCache;createAssetCache=(db,url,timeout=2000)=>url?require('/app/.handoff-config/cache.cjs')(db,url,timeout,JSON.parse(require('fs').readFileSync(process.env.WG_HANDOFF_APPROVAL_FILE,'utf8'))):originalAssetCache(db,url,timeout);const originalProxy=proxyAsset;proxyAsset=async(context,account,url,options={})=>{try{return await originalProxy(context,account,url,{...options,awaitCacheWrite:true})}catch(error){if(error.code==='ASSET_CACHE_UNAVAILABLE')throw new AssetProxyError('Approved media cache is unavailable',503,error.code);throw error}};`+marker),filename);
};
