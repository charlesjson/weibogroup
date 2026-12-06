import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  chmodSync,
  existsSync,
  readdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { dump } from 'js-yaml';
import { buildFixture, handback, https, inspect, record } from './retirement-fixture';
import { request, check, cookie, password } from '../http';
async function arun(ctx: ReturnType<typeof buildFixture>, files: string[], ...args: string[]) {
  const p = spawn('docker', ['compose', '-p', ctx.project, ...files.flatMap((f) => ['-f', f]), ...args], {
    env: ctx.fixture.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  p.stdout.on('data', (c) => (out += c));
  p.stderr.on('data', (c) => (out += c));
  const [code] = await once(p, 'close');
  assert.equal(code, 0, out);
}

test(
  'completed unreferenced snapshots permit a new handback without losing protected resources',
  { timeout: 300000 },
  async (t) => {
    const ctx = buildFixture(t),
      native = [ctx.root, ...ctx.native],
      guarded = [ctx.root, ctx.overlay, ctx.yaml];
    const marker = 'SYNTHETIC_PRIVATE_' + randomUUID(),
      cfg = JSON.parse(readFileSync(ctx.config, 'utf8'));
    cfg.metadata = { sample: Number.NaN, credential: marker };
    const text = '# retain exact bytes and format\n' + dump(cfg);
    writeFileSync(ctx.config, text);
    const archiveRace = join(ctx.dir, 'archive-race'),
      wrapper = join(ctx.dir, 'wrapper'),
      audit = join(ctx.dir, 'probe-audit.jsonl'),
      failCopy = join(ctx.dir, 'fail-copy'),
      killAfter = join(ctx.dir, 'kill-after-journal'),
      real = execFileSync('which', ['docker'], { encoding: 'utf8' }).trim();
    mkdirSync(wrapper);
    writeFileSync(
      join(wrapper, 'docker'),
      '#!' +
        process.execPath +
        '\n' +
        `const fs=require('fs'),cp=require('child_process'),a=process.argv.slice(2);const real=${JSON.stringify(real)},audit=${JSON.stringify(audit)};
 if(a[0]==='inspect'&&fs.existsSync(${JSON.stringify(archiveRace)})&&a[1]&&fs.readFileSync(${JSON.stringify(archiveRace)},'utf8').startsWith(a[1])){cp.spawnSync(real,['rm',a[1]],{stdio:'ignore'});fs.unlinkSync(${JSON.stringify(archiveRace)})}
 if(a[0]==='cp'&&a[1]?.startsWith('wg-target-')&&fs.existsSync(${JSON.stringify(failCopy)})){fs.unlinkSync(${JSON.stringify(failCopy)});process.exit(1)}
 if(a.includes('up')&&a.at(-1)==='viewer'&&fs.existsSync(${JSON.stringify(killAfter)})){fs.unlinkSync(${JSON.stringify(killAfter)});process.kill(process.ppid,'SIGKILL');process.exit(1)}
 if(a[0]==='rm'){const name=a.at(-1),identity=cp.spawnSync(real,['inspect','--format','{{ index .Config.Labels \"org.weibogroup.handoff.probe.identity\" }}',name],{encoding:'utf8'});if(identity.status===0&&identity.stdout.trim().startsWith('wg-target-')){const logs=cp.spawnSync(real,['logs',name],{encoding:'utf8'});fs.appendFileSync(audit,JSON.stringify({kind:'logs',stdout:logs.stdout,stderr:logs.stderr})+'\\n')}}
 const result=cp.spawnSync(real,a,{encoding:'utf8'});if(a.includes('run')&&a.includes('--name')&&a.some(x=>x.startsWith('wg-target-')))fs.appendFileSync(audit,JSON.stringify({kind:'probe',stdout:result.stdout,stderr:result.stderr,status:result.status})+'\\n');process.stdout.write(result.stdout||'');process.stderr.write(result.stderr||'');process.exit(result.status??1);`,
    );
    chmodSync(join(wrapper, 'docker'), 0o755);
    ctx.fixture.env.PATH = wrapper + ':' + process.env.PATH;
    await arun(
      ctx,
      native,
      'up',
      '-d',
      '--pull',
      'never',
      '--no-build',
      '--wait',
      'postgres',
      'redis',
      'viewer',
      'nginx',
    );
    const base = 'http://' + ctx.run(native, 'port', 'viewer', '8787'),
      reg = await request(base, '/api/auth/register', 'POST', {
        username: 'publication',
        password: password(),
      });
    check(reg, 201);
    const h = { cookie: cookie(reg) },
      viewer = ctx.run(native, 'ps', '-q', 'viewer'),
      nginx = ctx.run(native, 'ps', '-q', 'nginx'),
      tls = 'https://' + ctx.run(native, 'port', 'nginx', '8443');
    writeFileSync(failCopy, 'fail');
    const refused = await handback(ctx).done;
    record(t, 'private copy failure', refused);
    assert.notEqual(refused.code, 0);
    assert.doesNotMatch(refused.text, /draining:/);
    assert.equal(inspect(viewer).State.Running, true);
    assert.equal(inspect(nginx).State.Running, true);
    assert.equal((await https(ctx.fixture, 'GET', tls + '/api/auth/me', h)).status, 200);
    writeFileSync(killAfter, 'kill');
    const interrupted = await handback(ctx).done;
    record(t, 'kill after durable journal before replacement', interrupted);
    assert.notEqual(interrupted.code, 0);
    const journalFile = join(ctx.fixture.env.WG_HANDBACK_STATE_DIR!, 'journal.json'),
      journal = JSON.parse(readFileSync(journalFile, 'utf8'));
    assert.equal(journal.accepted, false);
    for (const [name, hash] of Object.entries(journal.resources)) {
      const bytes = readFileSync(join(journal.directory, name));
      assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
    }
    assert.equal(readFileSync(join(journal.directory, 'viewer.yaml'), 'utf8'), text);
    assert.equal(readFileSync(join(journal.directory, 'viewer-rollback.yaml'), 'utf8'), text);
    const resumed = await handback(ctx).done;
    record(t, 'recover fully published resources', resumed);
    assert.equal(resumed.code, 0, resumed.text);
    const final = JSON.parse(readFileSync(journalFile, 'utf8'));
    assert.equal(final.original.instance, journal.original.instance);
    assert.equal(final.directory, journal.directory);
    assert.equal(final.accepted, true);
    for (const name of Object.keys(journal.resources)) assert.ok(existsSync(join(journal.directory, name)));
    const evidence = readFileSync(audit, 'utf8');
    assert.ok(evidence.includes('"kind":"logs"'));
    assert.ok(evidence.includes('"kind":"probe"'));
    assert.equal(evidence.includes(marker), false);
    assert.equal(evidence.includes(Buffer.from(marker).toString('base64')), false);
    assert.equal(evidence.includes(Buffer.from(text).toString('base64')), false);
    assert.equal(resumed.text.includes(marker), false);
    assert.equal(refused.text.includes(marker), false);
    assert.equal(
      (
        await https(
          ctx.fixture,
          'GET',
          'https://' + ctx.run(guarded, 'port', 'nginx', '8443') + '/api/auth/me',
          h,
        )
      ).status,
      200,
    );
    t.diagnostic(
      'synthetic marker absent from probe stdout/stderr and Docker logs in success/failure; raw .nan YAML preserved; controller kill after journal leaves complete referenced resources, retry retains operation and session',
    );
    // A successful handback still references its approved files. Restart the actual retained containers before recovering native.
    const acceptedIDs = ['viewer', 'nginx', 'viewer-rollback'].map((n) => ctx.run(guarded, 'ps', '-q', n));
    const mountsBefore = acceptedIDs.map(
      (id) =>
        (inspect(id) as any).Mounts.filter((m: any) => m.Source?.startsWith(final.directory + '/')).length,
    );
    for (const id of [acceptedIDs[2], acceptedIDs[0]]) {
      const c = spawn('docker', ['restart', id], { stdio: 'ignore' });
      assert.equal((await once(c, 'close'))[0], 0);
      await new Promise<void>(async (resolve, reject) => {
        const end = Date.now() + 30000;
        while (Date.now() < end) {
          if (inspect(id).State.Health?.Status === 'healthy') {
            resolve();
            return;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        reject(new Error('restart readiness'));
      });
    }
    assert.equal(
      (
        await https(
          ctx.fixture,
          'GET',
          'https://' + ctx.run(guarded, 'port', 'nginx', '8443') + '/api/auth/me',
          h,
        )
      ).status,
      200,
    );
    await Promise.all(
      acceptedIDs.map(async (id) => {
        const child = spawn('docker', ['stop', '--timeout', '-1', id], { stdio: 'ignore' });
        assert.equal((await once(child, 'close'))[0], 0);
      }),
    );
    await arun(
      ctx,
      native,
      'up',
      '-d',
      '--pull',
      'never',
      '--no-build',
      '--force-recreate',
      '--wait',
      '--remove-orphans',
      'viewer',
      'nginx',
    );
    // The shared fixture defines a stopped rollback service even on the native overlay. Retire that owned stopped container before archiving.
    for (const old of acceptedIDs) {
      const state = spawnSync('docker', ['inspect', '--format', '{{.State.Status}}', old], {
        encoding: 'utf8',
      });
      if (state.status === 0) {
        assert.equal(state.stdout.trim(), 'exited');
        execFileSync('docker', ['rm', old], { stdio: 'pipe' });
      }
    }
    const services = execFileSync(
      'docker',
      ['ps', '-aq', '--filter', 'label=com.docker.compose.project=' + ctx.project],
      { encoding: 'utf8' },
    )
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const remainingReferences = services.filter((id) =>
      (inspect(id) as any).Mounts.some((v: any) => v.Source?.startsWith(final.directory + '/')),
    ).length;
    assert.equal(remainingReferences, 0);
    const moved = join(ctx.dir, 'completed-snapshot-archive');
    renameSync(final.directory, moved);
    const victim = execFileSync(
      real,
      [
        'create',
        '--label',
        'com.docker.compose.project=' + ctx.project + '-unrelated',
        '--entrypoint',
        'true',
        inspect(ctx.run(native, 'ps', '-q', 'viewer')).Image,
      ],
      { encoding: 'utf8' },
    ).trim();
    t.after(() => {
      spawnSync(real, ['rm', '-f', victim], { stdio: 'ignore' });
    });
    writeFileSync(archiveRace, victim);
    const checked = await handback(ctx).done;
    record(t, 'new operation after archiving unmounted completed resources', checked);
    assert.equal(checked.code, 0, checked.text);
    const tlsAfter = 'https://' + ctx.run(native, 'port', 'nginx', '8443');
    const me = await https(ctx.fixture, 'GET', tlsAfter + '/api/auth/me', h);
    const next = JSON.parse(readFileSync(journalFile, 'utf8'));
    assert.equal(next.accepted, true);
    assert.notEqual(next.original.instance, final.original.instance);
    assert.notEqual(next.directory, final.directory);
    assert.equal(me.status, 200);
    assert.equal(existsSync(final.directory), false);
    assert.equal(existsSync(archiveRace), false);
    assert.notEqual(spawnSync(real, ['inspect', victim], { stdio: 'ignore' }).status, 0);
    t.diagnostic(
      'completed unreferenced snapshot archived; journal retained; next operation accepted with a new snapshot, original session 200',
    );
  },
);
