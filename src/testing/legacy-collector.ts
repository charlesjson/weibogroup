import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import { poolOf } from './collector-matcher.js';

export const deployed0082 = '2b50a9ec8d97570035a5c612ec8a9ba32b7f007d';

function extractRevision(t: TestContext, revision: string, paths: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'weibo-historical-writer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archive = join(dir, 'source.tar');
  execFileSync('git', ['archive', '--format=tar', '-o', archive, revision, ...paths]);
  execFileSync('tar', ['-xf', archive, '-C', dir]);
  rmSync(archive);
  return dir;
}

/** Compile the deployed Go service with only its local test driver added. */
export function historicalWorker(t: TestContext, pkg: 'telegramworker' | 'matcher', revision = deployed0082) {
  const dir = extractRevision(t, revision, [
    pkg,
    'internal',
    'rpc',
    'go.mod',
    'go.sum',
    'drizzle-pg/embed.go',
    'drizzle-pg/*.sql',
    'drizzle-pg/meta/_journal.json',
  ]);
  const driver =
    pkg === 'matcher' ? 'matcher/collector_fixture_test.go' : 'telegramworker/recall_fixture_test.go';
  copyFileSync(resolve(driver), join(dir, driver));
  const exe = join(dir, 'worker.test');
  execFileSync('go', ['test', '-c', '-o', exe, './' + pkg], { cwd: dir });
  return exe;
}

function nodeSource(t: TestContext, revision: string) {
  const dir = extractRevision(t, revision, ['src', 'package.json', 'tsconfig.json']);
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'), 'dir');
  return dir;
}

export function historicalChannelUpdater(t: TestContext) {
  const requireOld = createRequire(join(nodeSource(t, deployed0082), 'package.json'));
  const lifecycle: typeof import('../db/repo/channel-lifecycle.js') = requireOld(
    './src/db/repo/channel-lifecycle.ts',
  );
  return lifecycle.updateNotificationChannel;
}

/** Run the actual collector writers against only this test's isolated schema. */
export function historicalWriter(t: TestContext, revision: string, db: ChatDatabase) {
  const dir = nodeSource(t, revision);
  return (
    operation: 'notice' | 'notice-text' | 'original' | 'incomplete-original' | 'inbox',
    mid?: string,
    content?: string,
  ) =>
    execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '-e',
        `
    const {ChatDatabase}=require('./src/db/index.ts');
    const db=new ChatDatabase(process.env.WEIBO_CHAT_TEST_DATABASE_URL);
    const group={accountId:'fixture',id:'7',name:'Group'};
    const {createPublisherStub,ScriptedWeiboGateway}=require('./src/testing/fake-weibo.ts');
    const {persistPublication}=require('./src/services/collector/webim-stream.ts');
    const {persistMessagesAtomically}=require('./src/services/collector/messages.ts');
    (async()=>{
      if(process.argv[1]==='inbox'){
        for(const [id,content] of [['20','x'+String.fromCharCode(0)],['21','valid']]){
          await db.webimInbox.stage('fixture',[{type:'groupchat',sub_type:321,info:{id,gid:'7',time:1711111111,type:321,media_type:0,from_uid:'42',from_user:{id:'42'},content}}]);
          const row=await db.webimInbox.next('fixture');if(!row)throw Error('missing fixture');
          await db.webimInbox.defer('fixture',row.id,row.attempts);
        }
      }else{
        for(const id of process.argv[2] ? [process.argv[2]] : ['20','21','22']){
          if(process.argv[1]==='notice'||process.argv[1]==='notice-text'){
            if(id!=='22')await persistPublication(db,createPublisherStub(),new ScriptedWeiboGateway(),group,undefined,
              {sub_type:331,info:{id,gid:'7',type:344,ids:[id],time:1711119999,template:'某人撤回了一条消息',...(process.argv[1]==='notice-text'?{content:process.argv[3]}:{})}});
            else await persistMessagesAtomically(db,group,[{id,gid:'7',type:321,time:1711119999,content:''}],undefined,'realtime');
          }else if(process.argv[1]==='incomplete-original')await persistMessagesAtomically(db,group,[{id,gid:'7',type:321,time:1711111111,content:''}],undefined,'catchup');
          else await persistMessagesAtomically(db,group,[{id,gid:'7',type:321,time:1711111111,from_uid:'42',from_user:{id:'42',screen_name:'Author'},content:process.argv[3]||'origin_keyword'}],undefined,'catchup');
        }
      }
    })().finally(()=>db.close()).catch(e=>{console.error(e.name);process.exitCode=1});
  `,
        operation,
        mid ?? '',
        content ?? '',
      ],
      {
        cwd: dir,
        env: {
          ...process.env,
          WEIBO_CHAT_TEST_DATABASE_URL: poolOf(db).options.connectionString,
          LOG_LEVEL: 'silent',
          LOG_DIR: dir,
        },
        timeout: 30000,
      },
    );
}
