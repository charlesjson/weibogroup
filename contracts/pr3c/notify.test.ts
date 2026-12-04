import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Pool} from 'pg';
import {database,sandbox} from '../pr2/support';
import {freePort,oldTree,start} from '../pr3a/process';
import {request,check,cookie,password,groups} from '../pr3b/http';

test('notification targets and rule transactions match old HTTP, retain worker rows and owner scopes',{timeout:120000},async t=>{
 const dir=sandbox(t,'pr3c-notify-'),old=oldTree(dir);
 for(const kind of ['ts','go'] as const)await t.test(kind,async st=>{
 const db=await database(st),pool=new Pool({connectionString:db.url});
 try{
 // Channels are served by the unchanged private legacy group in this slice.
 const legacy=await start(st,'ts',dir,old,db.url,await freePort(),[],{profilesRootDir:dir,redisUrl:false});
 const v=kind==='ts'?legacy:await start(st,'go',dir,dir,db.url,await freePort(),['-groups',groups[1]+',notification-rules,notification-targets','-legacy-url',legacy.base],{profilesRootDir:dir,redisUrl:false});
 const pw=password();const user=async(username:string)=>{const res=await request(v.base,'/api/auth/register','POST',{username,password:pw});check(res,201);return {cookie:cookie(res)}};
 const a=await user('alice'),b=await user('bob');
 const req=(path:string,method='GET',body?:unknown,h=a)=>request(v.base,path,method,body,h);
 const channel=check(await req('/api/admin/channels','POST',{platform:'telegram',botToken:'synthetic',enabled:false}),200).id;
 const other=check(await req('/api/admin/channels','POST',{platform:'telegram',botToken:'other',enabled:false},b),200).id;
 const createTarget=(chatId:string,ch=channel,h=a)=>req('/api/admin/targets','POST',{platform:'telegram',channelConfigId:ch,chatId,chatType:'channel',displayName:'fixture'},h);
 check(await createTarget('foreign',other),404);
 const first=check(await createTarget('-100123456'),200).id,second=check(await createTarget('-100987654'),200).id;
 assert.equal(check(await createTarget('-100123456'),200).id,first);
 assert.equal(check(await req('/api/admin/targets'),200).targets.length,2);
 assert.equal(check(await req('/api/admin/targets','GET',undefined,b),200).targets.length,0);
 check(await req('/api/admin/targets/'+first,'PATCH',{displayName:'other'},b),404);
 check(await req('/api/admin/targets/'+first,'PATCH',{displayName:'renamed'}),200);
 const rule={platform:'telegram',targetIds:[first,second],name:'monitor',keywords:'alpha,beta',matchType:'contains',sourceAccounts:[],ingestSources:['realtime'],template:'initial'};
 const created=check(await req('/api/admin/rules','POST',rule),200).id;
 const read=()=>req('/api/admin/rules');
 const value=check(await read(),200).rules[0];assert.equal(value.id,created);assert.deepEqual(value.keywords,['alpha','beta']);assert.equal(value.destinations.length,2);
 const destination=value.destinations.find((d:any)=>d.targetId===first).id;
 check(await req('/api/admin/rules/'+created,'PATCH',{targetIds:[first],template:'updated'}),200);
 const updated=check(await read(),200).rules[0];assert.equal(updated.destinations.length,1);assert.equal(updated.destinations[0].id,destination);assert.equal(updated.destinations[0].template,'updated');
 check(await req('/api/admin/rules/'+created,'PATCH',{enabled:false},b),404);
 check(await req('/api/admin/rules/'+created,'PATCH',{sourceAccounts:['foreign']}),400);
 const foreignTarget=check(await createTarget('other-target',other,b),200).id;
 check(await req('/api/admin/rules/'+created,'PATCH',{targetIds:[foreignTarget]}),400);
 assert.equal(check(await read(),200).rules[0].destinations[0].targetId,first);
 const input={rows:[{platform:'telegram',channelConfigId:channel,targetId:first,keywords:'gamma',name:'import'},{platform:'telegram',channelConfigId:channel,targetId:foreignTarget,keywords:'delta'}],apply:true};
 check(await req('/api/admin/rules/import','POST',input),400);assert.equal(check(await read(),200).rules.length,1);
 input.rows.pop();const imported=check(await req('/api/admin/rules/import','POST',input),200);assert.equal(imported.results[0].ok,true);assert.equal(check(await read(),200).rules.length,2);
 check(await req('/api/admin/rules/batch','POST',{action:'disable',ids:[created]}),200);assert.equal(check(await read(),200).rules.find((r:any)=>r.id===created).enabled,0);
 check(await req('/api/admin/rules/'+created,'DELETE'),200);assert.equal(check(await read(),200).rules.length,1);
 check(await req('/api/admin/targets/'+second,'DELETE'),200);
 const parsed=check(await req('/api/admin/targets/parse','POST',{lines:'https://t.me/channel_name\n-100123456\nhttps://t.me/+invite'}),200);assert.deepEqual(parsed.targets,['@channel_name','-100123456']);
 if(kind==='go')await v.stop();await legacy.stop();
 }finally{await pool.end()}
 });
});
