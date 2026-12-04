// Frozen 4562a69 startup adapter: validate the actual Pool options before any
// migration/query, then execute the unchanged business bundle and handlers.
const fs=require('node:fs'),Module=require('node:module'),crypto=require('node:crypto'),pg=require('pg');
const approval=JSON.parse(fs.readFileSync(process.env.WG_HANDOFF_APPROVAL_FILE,'utf8'));
const OriginalPool=pg.Pool;
async function verify(options){
 const client=new pg.Client(options);
 try{await client.connect();await client.query('begin read only');const result=await client.query(approval.query);await client.query('rollback');
 if(JSON.stringify(result.rows[0].target)!==JSON.stringify(approval.original.target))throw new Error('PG approval mismatch');
 }finally{await client.end()}
 const cfg=globalThis.__handoffRuntimeConfig;if(!cfg)throw new Error('missing runtime configuration');
 let binding={enabled:false,runId:'',db:0};
 if(cfg.redisUrl){const redis=require('redis').createClient({url:cfg.redisUrl,socket:{connectTimeout:cfg.redisConnectTimeoutMs,reconnectStrategy:false}});redis.on('error',()=>{});
 try{await redis.connect();const info=await redis.sendCommand(['INFO','server']),detail=await redis.sendCommand(['CLIENT','INFO']);
 const runId=/^run_id:([a-f0-9]{40})\r?$/m.exec(info)?.[1],db=/(?:^| )db=(\d+)(?: |$)/.exec(detail)?.[1];if(!runId||db===undefined)throw new Error('Redis approval unavailable');binding={enabled:true,runId,db:Number(db)};
 }finally{redis.destroy()}}
 const expected=approval.original.redis;if(!expected||binding.enabled!==expected.enabled||binding.runId!==expected.runId||binding.db!==expected.db)throw new Error('Redis approval mismatch');
}
pg.Pool=class extends OriginalPool {
 constructor(options){super(options);this.approved=verify(options).catch(()=>{throw new Error('HANDOFF_TARGET_UNAPPROVED')});this.approved.catch(()=>{})}
 connect(callback){const pending=this.approved.then(()=>super.connect());if(callback){pending.then(c=>callback(null,c,c.release.bind(c)),error=>callback(error));return}return pending}
};
const originalLoader=Module._extensions['.js'];
Module._extensions['.js']=(module,filename)=>{
 if(filename!==process.cwd()+'/dist/app/viewer.js')return originalLoader(module,filename);
 const source=fs.readFileSync(filename,'utf8');if(crypto.createHash('sha256').update(source).digest('hex')!=='4eef8a3017a37df2493900597f8349e94bc173ff383d1970ec8a849765119360')throw new Error('unsupported handoff runtime bundle');
 const marker='startViewer().catch((error) => {';if(source.split(marker).length!==2)throw new Error('unsupported startup');
 module._compile(source.replace(marker,`const approvedConfig=loadConfig();globalThis.__handoffRuntimeConfig=approvedConfig;loadConfig=()=>approvedConfig;`+marker),filename);
};
