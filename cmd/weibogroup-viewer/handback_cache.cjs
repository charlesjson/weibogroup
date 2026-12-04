// Strict cache used by the approved frozen Viewer. This is the actual business
// client: no PG-only fallback, no offline write queue, and every ready/reconnect
// must verify the server/DB before reads or refreshes are admitted.
const crypto=require('node:crypto');
const reserve=`if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
local prior=redis.call('GET',KEYS[2]);local token=ARGV[2]
if prior and string.sub(prior,1,#ARGV[1]+1)==ARGV[1]..'|' and (#prior>#token or (#prior==#token and prior>token)) then return 0 end
redis.call('SET',KEYS[2],token);redis.call('DEL',KEYS[3]);return 1`;
const publish=`if redis.call('GET',KEYS[1])~=ARGV[1] then return -1 end
if redis.call('GET',KEYS[2])~=ARGV[2] then return 0 end
redis.call('SET',KEYS[3],ARGV[3],'EX',3600);return 1`;
module.exports=async function approvedCache(db,url,timeout,approval){
 const client=require('redis').createClient({url,name:'weibogroup-approved-media',disableOfflineQueue:true,socket:{connectTimeout:timeout,reconnectStrategy:attempt=>Math.min(100*attempt,1000)}});
 let closed=false,epoch=0,verified=-1,validation=Promise.resolve(),reconnect,revalidation;
 const unavailable=()=>Object.assign(new Error('Approved media cache is unavailable'),{code:'ASSET_CACHE_UNAVAILABLE'});
 const invalidate=()=>{verified=-1;clearTimeout(revalidation);revalidation=undefined};
 function reconnectLater(){if(closed||reconnect)return;reconnect=setTimeout(()=>{reconnect=undefined;if(!client.isOpen)void client.connect().catch(()=>reconnectLater())},100)}
 async function bounded(promise,current=epoch){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>{if(current===epoch){invalidate();if(client.isOpen)client.destroy();reconnectLater()}reject(unavailable())},timeout)})])}finally{clearTimeout(timer)}}
 function validate(current,attempt=0){
  validation=(async()=>{
   const info=await bounded(client.sendCommand(['INFO','server']),current),detail=await bounded(client.sendCommand(['CLIENT','INFO']),current);
   const runId=/^run_id:([a-f0-9]{40})\r?$/m.exec(info)?.[1],database=/(?:^| )db=(\d+)(?: |$)/.exec(detail)?.[1];
   if(!approval.original.redis?.enabled||runId!==approval.original.redis.runId||Number(database)!==approval.original.redis.db)throw unavailable();
   if(closed||current!==epoch||!client.isReady)throw unavailable();verified=current;
  })();
  validation.catch(()=>{if(!closed&&current===epoch){invalidate();if(client.isReady){revalidation=setTimeout(()=>{revalidation=undefined;if(!closed&&current===epoch&&client.isReady)validate(current,attempt+1)},Math.min(100*2**Math.min(attempt,4),1000));revalidation.unref()}}});
 }
 client.on('error',invalidate);client.on('end',invalidate);client.on('reconnecting',invalidate);
 client.on('ready',()=>{const current=++epoch;invalidate();validate(current)});
 try{await bounded(client.connect());await validation;if(verified!==epoch||!client.isReady)throw unavailable()}catch{closed=true;invalidate();clearTimeout(reconnect);if(client.isOpen)client.destroy();throw unavailable()}
 // Check at enqueue, after any intervening PG await, and again at reply. Never
 // retry a business command: only the read-only identity proof is retried.
 async function command(send){const current=epoch;if(closed||!client.isReady||verified!==current)throw unavailable();try{const result=await bounded(send(),current);if(closed||current!==epoch||verified!==current||!client.isReady)throw unavailable();return result}catch{throw unavailable()}}
 const pool=db.pool;if(!pool?.connect){closed=true;client.destroy();throw unavailable()}
 const connection=await pool.connect();let scope;
 try{scope=(await connection.query("select current_database()||':'||current_schema() scope")).rows[0].scope}finally{connection.release()}
 const master='proxy_cache_generation:'+crypto.createHash('sha256').update(scope).digest('hex');
 const generation=await command(()=>client.get(master));if(!generation?.startsWith('legacy:')){closed=true;client.destroy();throw unavailable()}
 async function ready(){if(closed||!client.isReady||verified!==epoch)throw unavailable();if(await command(()=>client.get(master))!==generation)throw unavailable()}
 function key(url,namespace){try{const parsed=new URL(url);if(parsed.hostname.endsWith('.sinaimg.cn'))return namespace+':'+parsed.protocol+'//'+parsed.hostname+parsed.pathname}catch{}return namespace+':'+url}
 function payload(row){return JSON.stringify({ct:row.content_type,d:row.data.toString('base64'),p:row.expires_at===null})}
 async function locked(cacheKey,work){await ready();const c=await pool.connect();let committed=false;try{await c.query('begin');await c.query('select pg_advisory_xact_lock(hashtextextended($1,739031))',[cacheKey]);const result=await work(c,async()=>{await c.query('commit');committed=true});return result}finally{if(!committed)await c.query('rollback').catch(()=>{});c.release()}}
 async function prepare(c,cacheKey){await ready();const id=(await c.query('select pg_current_xact_id()::text id')).rows[0].id,token=generation+'|'+id,keys=[master,'proxy_cache_fence:'+cacheKey,'proxy_cache:'+cacheKey];if(await command(()=>client.eval(reserve,{keys,arguments:[generation,token]}))!==1)throw unavailable();return {keys,token}}
 async function save(claim,row){await ready();if(await command(()=>client.eval(publish,{keys:claim.keys,arguments:[generation,claim.token,payload(row)]}))<0)throw unavailable()}
 async function hasEntry(url,namespace){return (await pool.query('select 1 from proxy_cache where cache_key=$1 and (expires_at is null or expires_at>extract(epoch from now())::int)',[key(url,namespace)])).rowCount>0}
 return {
  async checkRefresh(url,namespace){if(await hasEntry(url,namespace))await ready()},
  async get(url,namespace){if(!await hasEntry(url,namespace))return undefined;return locked(key(url,namespace),async(c,commit)=>{
   const cacheKey=key(url,namespace),row=(await c.query('select content_type,data,expires_at from proxy_cache where cache_key=$1 and (expires_at is null or expires_at>extract(epoch from now())::int)',[cacheKey])).rows[0];
   const cached=await command(()=>client.get('proxy_cache:'+cacheKey));
   if(!row){if(cached)await prepare(c,cacheKey);await commit();return undefined}
   if(cached!==payload(row)){const claim=await prepare(c,cacheKey);await commit();await save(claim,row)}else await commit();
   return {contentType:row.content_type,data:row.data,expiresAt:row.expires_at===null?null:row.expires_at*1000};
  })},
  async set(url,namespace,entry,options={}){return locked(key(url,namespace),async(c,commit)=>{
   const cacheKey=key(url,namespace),claim=await prepare(c,cacheKey);
   const row=(await c.query("insert into proxy_cache(cache_key,content_type,data,expires_at) values($1,$2,$3,case when $4::boolean then null else extract(epoch from now())::int+604800 end) on conflict(cache_key) do update set content_type=excluded.content_type,data=excluded.data,expires_at=case when proxy_cache.expires_at is null then null else excluded.expires_at end returning content_type,data,expires_at",[cacheKey,entry.contentType,entry.data,Boolean(options.permanent)])).rows[0];
   await commit();await save(claim,row);
  })},
  evictExpired(){void db.messages.evictExpiredCachedAssets().catch(()=>{})},
  async close(){closed=true;invalidate();clearTimeout(reconnect);if(client.isOpen)client.destroy()}
 };
};
