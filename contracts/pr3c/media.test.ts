import assert from 'node:assert/strict';
import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {writeFileSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createServer as httpsServer} from 'node:https';
import {createServer} from 'node:http';
import {connect} from 'node:net';
import {once} from 'node:events';
import {Pool} from 'pg';
import {database,sandbox,until} from '../pr2/support';
import {freePort,oldTree,start} from '../pr3a/process';
import {request,check,cookie,password,groups} from '../pr3b/http';

test('released TS and native Go media HTTP preserve cold/hot cache, Range, visibility and audio conversion', {timeout:120000},async t=>{
 const dir=sandbox(t,'pr3c-media-'),old=oldTree(dir),key=join(dir,'key.pem'),cert=join(dir,'cert.pem');
 execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=fixture.sinaimg.cn','-addext','subjectAltName=DNS:fixture.sinaimg.cn,DNS:upload.api.weibo.com,DNS:weibo.com,DNS:api.weibo.com,DNS:web.im.weibo.com,DNS:up.video.weibocdn.com'],{stdio:'ignore'});
 const amr=Buffer.concat([Buffer.from('#!AMR\n'),...Array.from({length:50},()=>Buffer.concat([Buffer.from([4]),Buffer.alloc(12)]))]);
 let calls=0,sends=0;
 const upstream=httpsServer({key:readFileSync(key),cert:readFileSync(cert)},(req,res)=>{
 calls++;
 if(req.url==='/im/handshake'){res.setHeader('content-type','application/json');res.end(JSON.stringify([{successful:true,clientId:'fixture-client'}]));return}
 if(req.url?.includes('/init.json')){res.setHeader('content-type','application/json');res.end(JSON.stringify({fileToken:'fixture-token',auth:'fixture-auth',pieceSplitLength:4}));return}
 if(req.url?.includes('/uploadx.json')||req.url?.includes('/upload.json')){req.resume();res.setHeader('content-type','application/json');res.end(JSON.stringify({fid:'fixture-fid'}));return}
 if(req.url?.includes('/send_message.json')){let body='';req.on('data',b=>body+=b);req.on('end',()=>{sends++;if(new URLSearchParams(body).get('content')==='unknown'){res.destroy();return}res.setHeader('content-type','application/json');const complete=()=>res.end('{"mid":"9007199254740993"}');if(new URLSearchParams(body).get('content')==='slow')setTimeout(complete,500);else complete()});return}
 if(req.url?.includes('/recall.json')){res.setHeader('content-type','application/json');res.end('{}');return}
 if(req.url==='/voice.amr'){res.setHeader('content-type','audio/amr');res.end(amr);return}
 if(req.url==='/video.mp4'){assert.equal(req.headers.range,'bytes=2-4');res.setHeader('content-type','video/mp4');res.setHeader('content-range','bytes 2-4/10');res.end('234');return}
 if(req.url?.startsWith('/tv/api/component')){res.setHeader('content-type','application/json');res.end(JSON.stringify({code:100000,data:{Component_Play_Playinfo:{urls:{'720p':'https://fixture.sinaimg.cn/video.mp4'},title:'test',duration:1}}}));return}
 res.setHeader('content-type','image/png');res.end(Buffer.from('89504e470d0a1a0a','hex'));
 }).listen(0,'127.0.0.1');await once(upstream,'listening');
 const addr=upstream.address();assert.ok(addr&&typeof addr==='object');
 upstream.on('tlsClientError',e=>console.error('fixture TLS',e.message));
 const tunnels=new Set<import('node:stream').Duplex>();
 const proxy=createServer();proxy.on('connect',(req,client,head)=>{
 assert.ok(['fixture.sinaimg.cn:443','upload.api.weibo.com:443','weibo.com:443','api.weibo.com:443','web.im.weibo.com:443','up.video.weibocdn.com:443'].includes(req.url!),'unexpected upstream');
 const remote=connect(addr.port,'127.0.0.1');tunnels.add(remote);tunnels.add(client);
 remote.on('connect',()=>{client.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)remote.write(head);client.pipe(remote);remote.pipe(client)});
 remote.on('error',()=>client.destroy());client.on('error',()=>remote.destroy());remote.on('close',()=>{client.destroy();tunnels.delete(remote)});client.on('close',()=>{remote.destroy();tunnels.delete(client)});
 });proxy.listen(0,'127.0.0.1');await once(proxy,'listening');const pa=proxy.address();assert.ok(pa&&typeof pa==='object');
 const proxyURL='http://127.0.0.1:'+pa.port,preload=join(dir,'proxy.cjs');
 writeFileSync(preload,`const u=require(${JSON.stringify(resolve('node_modules/undici'))});const agent=new u.ProxyAgent({uri:process.env.HTTPS_PROXY,requestTls:{ca:require('fs').readFileSync(process.env.SSL_CERT_FILE)}});const original=u.fetch;u.fetch=(url,options)=>original(url,{...options,dispatcher:agent});globalThis.fetch=u.fetch;u.setGlobalDispatcher(agent);`);
 try{
 for(const kind of ['ts','go'] as const)await t.test(kind,async st=>{
 const db=await database(st),pool=new Pool({connectionString:db.url});
 try{
 const v=await start(st,kind,dir,kind==='ts'?old:dir,db.url,await freePort(),kind==='go'?['-groups',groups[1]+',media,chat-write']:[],{profilesRootDir:dir,redisUrl:false},{SSL_CERT_FILE:cert,HTTPS_PROXY:proxyURL,NODE_EXTRA_CA_CERTS:cert,NODE_OPTIONS:kind==='ts'?'--require '+preload:undefined,WEIBO_CHAT_TEST_PATH:process.env.PATH});
 const pw=password();const a=await request(v.base,'/api/auth/register','POST',{username:'alice',password:pw});check(a,201);const h={cookie:cookie(a)};
 const b=await request(v.base,'/api/auth/register','POST',{username:'bob',password:pw});check(b,201);const foreign={cookie:cookie(b)};
 check(await request(v.base,'/api/admin/accounts','POST',{accountId:'100',profileDir:dir+'/profile-'+kind},h),200);
 await pool.query('update accounts set cookies_json=$1 where account_id=\'100\'',[JSON.stringify([{name:'synthetic',value:'test',domain:'.weibo.com',path:'/'}])]);
 const proxyPath=(url:string,extra:Record<string,string>={})=>'/api/ui/assets/proxy?'+new URLSearchParams({accountId:'100',url,...extra});
 const image=proxyPath('https://fixture.sinaimg.cn/image.png');
 check(await request(v.base,image,'GET',undefined,foreign),404);assert.equal(calls,kind==='ts'?0:calls);
 const before=calls;const cold=await fetch(v.base+image,{headers:h});assert.equal(cold.status,200,cold.status===200?'':await cold.text());assert.equal(cold.headers.get('content-type'),'image/png');assert.equal((await cold.arrayBuffer()).byteLength,8);assert.equal(calls,before+1);
 const hot=await fetch(v.base+image,{headers:{...h,range:'bytes=0-1'}});assert.equal(hot.status,200);assert.equal((await hot.arrayBuffer()).byteLength,8);assert.equal(calls,before+1);
 const refresh=await fetch(v.base+image+'&refresh=1',{headers:h});assert.equal(refresh.status,200);await refresh.arrayBuffer();assert.equal(calls,before+2);
 const ranged=await fetch(v.base+proxyPath('https://fixture.sinaimg.cn/video.mp4'),{headers:{...h,range:'bytes=2-4'}});assert.equal(ranged.status,206);assert.equal(ranged.headers.get('content-range'),'bytes 2-4/10');assert.equal(await ranged.text(),'234');
 const audio=await fetch(v.base+proxyPath('https://fixture.sinaimg.cn/voice.amr',{transcode:'mp3'}),{headers:h});assert.equal(audio.status,200,await (audio.status!==200?audio.text():Promise.resolve('')));assert.equal(audio.headers.get('content-type'),'audio/mpeg');assert.ok((await audio.arrayBuffer()).byteLength>100);
 const video=check(await request(v.base,'/api/ui/assets/video?'+new URLSearchParams({accountId:'100',url:'https://weibo.com/tv/show/1034:1234567890123'}),'GET',undefined,h),200);assert.equal(video.videoUrl,'https://fixture.sinaimg.cn/video.mp4');
 check(await request(v.base,proxyPath('https://foreign.invalid/image'),'GET',undefined,h),400);
 assert.equal((await pool.query('select count(*)::int n from proxy_cache')).rows[0].n,1);
 await pool.query("insert into groups(account_id,group_id,name,updated_at) values('100','200','fixture',1)");
 const send='/api/ui/accounts/100/groups/200/messages';const key='stable-send-'+kind;
 const beforeSend=sends;
 const receipt=check(await request(v.base,send,'POST',{content:'hello'},{...h,'Idempotency-Key':key}),200);
 assert.equal(receipt.event.source,'viewer-send');
 const again=check(await request(v.base,send,'POST',{content:'hello'},{...h,'Idempotency-Key':key}),200);
 assert.equal(sends,beforeSend+(kind==='go'?1:2));
 if(kind==='go'){assert.equal(receipt.event.newestMessageId,'9007199254740993');assert.deepEqual(again,receipt);check(await request(v.base,send,'POST',{content:'different'},{...h,'Idempotency-Key':key}),409)}
 check(await request(v.base,send+'/image','POST',{image:Buffer.from('synthetic').toString('base64'),fileName:'image.png'},h),200);
 const form=new FormData();form.append('width','320');form.append('height','200');form.append('duration','1');form.append('video',new Blob([Buffer.from('synthetic video')],{type:'video/mp4'}),'video.mp4');
 const vr=await fetch(v.base+send+'/video',{method:'POST',headers:h,body:form});assert.equal(vr.status,200,vr.status===200?'':await vr.text());await vr.text();
 check(await request(v.base,send+'/9007199254740993/recall','POST',undefined,h),200);
 if(kind==='go'){
  const headers={...h,'Idempotency-Key':'unknown-result'};
  check(await request(v.base,send,'POST',{content:'unknown'},headers),502);
  const count=sends;check(await request(v.base,send,'POST',{content:'unknown'},headers),503);assert.equal(sends,count);
  const beforeSlow=sends,abort=new AbortController();
  const inflight=fetch(v.base+send,{method:'POST',headers:{...h,'content-type':'application/json','Idempotency-Key':'disconnect'},body:JSON.stringify({content:'slow'}),signal:abort.signal}).catch(()=>undefined);
  await until(()=>sends>beforeSlow,'accepted upstream send');abort.abort();await inflight;
  await until(async()=>((await pool.query("select state from viewer_send_receipts where request_key='disconnect'")).rows[0]?.state)==='succeeded','receipt after client disconnect');
  check(await request(v.base,send,'POST',{content:'slow'},{...h,'Idempotency-Key':'disconnect'}),200);assert.equal(sends,beforeSlow+1);
  const states=(await pool.query('select state,count(*)::int n from viewer_send_receipts group by state order by state')).rows;
  assert.deepEqual(states,[{state:'succeeded',n:5},{state:'unknown',n:1}]);
 }

 await v.stop();
 if(kind==='go'){
  const prior=sends;
  const restarted=await start(st,'go',dir,dir,db.url,await freePort(),['-groups',groups[1]+',chat-write'],{redisUrl:false,profilesRootDir:dir},{SSL_CERT_FILE:cert,HTTPS_PROXY:proxyURL});
  check(await request(restarted.base,send,'POST',{content:'hello'},{...h,'Idempotency-Key':key}),200);
  check(await request(restarted.base,send,'POST',{content:'unknown'},{...h,'Idempotency-Key':'unknown-result'}),503);assert.equal(sends,prior);await restarted.stop();
  const legacy=await start(st,'ts',dir,old,db.url,await freePort(),[],{redisUrl:false,profilesRootDir:dir},{SSL_CERT_FILE:cert,HTTPS_PROXY:proxyURL,NODE_EXTRA_CA_CERTS:cert,NODE_OPTIONS:'--require '+preload});
  const guard=await start(st,'go',dir,dir,db.url,await freePort(),['-groups','legacy','-legacy-url',legacy.base],{redisUrl:false,profilesRootDir:dir});
  check(await request(guard.base,send,'POST',{content:'unknown'},{...h,'Idempotency-Key':'unknown-result'}),503);
  check(await request(guard.base,send,'POST',{content:'hello'},{...h,'Idempotency-Key':key}),503);assert.equal(sends,prior);
  await guard.stop();await legacy.stop();
 }
 }finally{await pool.end()}
 });
 }finally{for(const s of tunnels)s.destroy();await Promise.all([new Promise<void>(r=>proxy.close(()=>r())),new Promise<void>(r=>upstream.close(()=>r()))])}
});
