import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';

// The relay handles real length-delimited PG frames. It can withhold COMMIT
// itself or its server-side CommandComplete. Only the purge connection is cut.
export async function commitGate(dsn: string) {
  const u = new URL(dsn),
    upstream = { port: Number(u.port), host: u.hostname },
    live = new Set<Socket>();
  let fault: '' | 'aborted' | 'committed' = '',
    offline = false,
    pid = 0,
    waiting: Socket | undefined;
  const server = createServer((front) => {
    if (offline) {
      front.destroy();
      return;
    }
    const back = connect(upstream);
    for (const s of [front, back]) {
      live.add(s);
      s.on('error', () => {});
      s.on('close', () => live.delete(s));
      s.setNoDelay(true);
    }
    let startup = true,
      hold = false,
      backendPid = 0,
      toDB = Buffer.alloc(0),
      toClient = Buffer.alloc(0);
    const cut = () => {
      hold = true;
      pid = backendPid;
      waiting = front;
      fault = '';
      back.destroy();
    };
    front.once('close', () => back.destroy());
    back.once('close', () => {
      if (!hold) front.destroy();
    });
    front.on('data', (chunk: Buffer) => {
      toDB = Buffer.concat([toDB, chunk]);
      while (!hold && toDB.length >= (startup ? 4 : 5)) {
        const n = startup ? toDB.readUInt32BE(0) : toDB.readUInt32BE(1) + 1;
        if (toDB.length < n) return;
        const frame = toDB.subarray(0, n);
        toDB = toDB.subarray(n);
        if (
          !startup &&
          fault === 'aborted' &&
          frame[0] === 81 &&
          frame.subarray(5).toString() === 'COMMIT\0'
        ) {
          cut();
          return;
        }
        startup = false;
        back.write(frame);
      }
    });
    back.on('data', (chunk: Buffer) => {
      toClient = Buffer.concat([toClient, chunk]);
      while (!hold && toClient.length >= 5) {
        const n = toClient.readUInt32BE(1) + 1;
        if (toClient.length < n) return;
        const frame = toClient.subarray(0, n);
        toClient = toClient.subarray(n);
        if (frame[0] === 75) backendPid = frame.readUInt32BE(5);
        if (fault === 'committed' && frame[0] === 67 && frame.subarray(5).toString() === 'COMMIT\0') {
          cut();
          return;
        }
        front.write(frame);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const a = server.address();
  assert.ok(a && typeof a === 'object');
  u.hostname = '127.0.0.1';
  u.port = String(a.port);
  u.searchParams.set('sslmode', 'disable');
  u.searchParams.set('connect_timeout', '2');
  return {
    url: u.href,
    arm(outcome: typeof fault) {
      pid = 0;
      fault = outcome;
    },
    pid: () => pid,
    disconnect(unavailable: boolean) {
      assert.ok(waiting);
      offline = unavailable;
      waiting.destroy();
      waiting = undefined;
    },
    online() {
      offline = false;
    },
    async close() {
      for (const s of live) s.destroy();
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
}
