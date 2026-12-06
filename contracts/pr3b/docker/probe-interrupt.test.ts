import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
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
  'interrupted private probes are collected, one-offs remain isolated and failed admission drains the real writer',
  { timeout: 300000 },
  async (t) => {
    const ctx = buildFixture(t),
      native = [ctx.root, ...ctx.native],
      guarded = [ctx.root, ctx.overlay, ctx.yaml];
    const sentinel = 'SYNTHETIC_PRIVATE_' + randomUUID(),
      cfg = JSON.parse(readFileSync(ctx.config, 'utf8'));
    cfg.metadata = { credential: sentinel };
    writeFileSync(ctx.config, JSON.stringify(cfg));
    const wrapper = join(ctx.dir, 'probe-wrapper'),
      nameFile = join(ctx.dir, 'own-probe-name'),
      fail = join(ctx.dir, 'fail-final'),
      real = execFileSync('which', ['docker'], { encoding: 'utf8' }).trim();
    mkdirSync(wrapper);
    writeFileSync(
      join(wrapper, 'docker'),
      '#!' +
        process.execPath +
        '\n' +
        `const f=require('fs'),c=require('child_process'),a=process.argv.slice(2),path=${JSON.stringify(nameFile)},fail=${JSON.stringify(fail)};
 if(a[0]==='cp'&&a[1]?.startsWith('wg-target-')&&!f.existsSync(path)){f.writeFileSync(path,a[1].split(':')[0]);process.kill(process.ppid,'SIGKILL');process.exit(1)}
 if(a[0]==='inspect'&&f.existsSync(fail)&&f.readFileSync(fail,'utf8')==='armed'){f.unlinkSync(fail);process.exit(1)}
 const r=c.spawnSync(${JSON.stringify(real)},a,{stdio:'inherit'});if(r.status===0&&a.includes('up')&&a.at(-1)==='viewer-rollback'&&f.existsSync(fail))f.writeFileSync(fail,'armed');process.exit(r.status??1);`,
    );
    chmodSync(join(wrapper, 'docker'), 0o755);
    ctx.fixture.env.PATH = wrapper + ':' + ctx.fixture.env.PATH;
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
        username: 'probe-owner',
        password: password(),
      });
    check(reg, 201);
    const h = { cookie: cookie(reg) };
    const extras: string[] = [];
    let own = '';
    try {
      const lost = await handback(ctx).done;
      assert.notEqual(lost.code, 0);
      own = readFileSync(nameFile, 'utf8');
      assert.equal(inspect(own).State.Running, false);
      const image = inspect(own).Image;
      const registry = join(ctx.fixture.env.WG_HANDBACK_STATE_DIR!, 'probes'),
        owned = JSON.parse(readFileSync(join(registry, own + '.json'), 'utf8'));
      assert.equal(inspect(own).Config.Labels['org.weibogroup.handoff.probe.operation'], owned.operation);
      const nativeID = ctx.run(native, 'ps', '-q', 'viewer'),
        proof = JSON.parse(
          execFileSync(
            real,
            [
              'exec',
              nativeID,
              '/app/bin/native-viewer',
              '-handoff-status',
              '-handoff-dir',
              '/tmp/weibogroup-viewer-handoff',
            ],
            { encoding: 'utf8' },
          ),
        );
      assert.equal(owned.operation, proof.instance);
      const activeName = 'wg-target-' + randomUUID(),
        activeRecord = { ...owned, identity: activeName };
      writeFileSync(join(registry, activeName + '.json'), JSON.stringify(activeRecord), { mode: 0o600 });
      // Running one-off in this project and stopped one-off in another project are not writers or abandoned owned probes.
      for (const [project, active] of [
        [ctx.project, true],
        [ctx.project + '-other', false],
      ] as const) {
        const args = [
          'run',
          '-d',
          ...(active
            ? [
                '--name',
                activeName,
                '--label',
                'org.weibogroup.handoff.probe.scope=' + owned.scope,
                '--label',
                'org.weibogroup.handoff.probe.operation=' + owned.operation,
                '--label',
                'org.weibogroup.handoff.probe.identity=' + activeName,
              ]
            : []),
          '--label',
          'com.docker.compose.project=' + project,
          '--label',
          'com.docker.compose.service=viewer-rollback',
          '--label',
          'com.docker.compose.oneoff=True',
          '--entrypoint',
          'sh',
          image,
          '-c',
          active ? 'sleep 300' : 'exit 0',
        ];
        extras.push(execFileSync(real, args, { encoding: 'utf8' }).trim());
      }
      const retry = await handback(ctx).done;
      record(t, 'normal retry after killed probe transfer', retry);
      assert.equal(retry.code, 0, retry.text);
      assert.notEqual(spawnSync(real, ['inspect', own], { stdio: 'ignore' }).status, 0);
      assert.equal(inspect(extras[0]!).State.Running, true);
      assert.ok(existsSync(join(registry, activeName + '.json')));
      assert.equal(inspect(extras[1]!).Config.Labels['com.docker.compose.project'], ctx.project + '-other');
      const services = ['viewer', 'nginx', 'viewer-rollback'];
      const ids = services.map((s) =>
        execFileSync(
          real,
          [
            'ps',
            '-aq',
            '--filter',
            'label=com.docker.compose.project=' + ctx.project,
            '--filter',
            'label=com.docker.compose.service=' + s,
            '--filter',
            'label=com.docker.compose.oneoff=False',
          ],
          { encoding: 'utf8' },
        ).trim(),
      );
      assert.ok(ids.every(Boolean));
      await Promise.all(
        ids.map(async (id) => {
          const p = spawn(real, ['stop', '--timeout', '-1', id], { stdio: 'ignore' });
          assert.equal((await once(p, 'close'))[0], 0);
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
      writeFileSync(fail, 'pending');
      const refused = await handback(ctx).done;
      record(t, 'forced final check failure', refused);
      assert.equal(refused.code, 1);
      for (const service of services) {
        const id = execFileSync(
          real,
          [
            'ps',
            '-aq',
            '--filter',
            'label=com.docker.compose.project=' + ctx.project,
            '--filter',
            'label=com.docker.compose.service=' + service,
            '--filter',
            'label=com.docker.compose.oneoff=False',
          ],
          { encoding: 'utf8' },
        ).trim();
        const state = inspect(id).State;
        assert.equal(state.Running, false, service);
        assert.equal(state.ExitCode, 0, service);
      }
      assert.equal(inspect(extras[0]!).State.Running, true);
      const repaired = await handback(ctx).done;
      assert.equal(repaired.code, 0, repaired.text);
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
      assert.equal(
        [lost, retry, refused, repaired].some((r) => r.text.includes(sentinel)),
        false,
      );
      t.diagnostic(
        'killed private result reclaimed on formal retry; same-project active one-off and other-project probe retained; forced final failure verified all real writers exited 0; same session recovered',
      );
    } finally {
      for (const id of extras) spawnSync(real, ['rm', '-f', id], { stdio: 'ignore' });
      if (own) spawnSync(real, ['rm', '-f', own], { stdio: 'ignore' });
    }
  },
);
