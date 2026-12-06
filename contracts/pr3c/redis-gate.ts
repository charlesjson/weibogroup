import assert from 'node:assert/strict';
import { createServer, connect, type Socket } from 'node:net';
import { once } from 'node:events';

// RESP command relay: delays only a selected cache publication, never a reply
// or the other writer. The delayed bytes can arrive after the caller timed out.
export async function redisGate(url: string, listenHost = '127.0.0.1') {
  const target = new URL(url),
    sockets = new Set<Socket>();
  let drop: (parts: Buffer[]) => boolean = () => false;
  let evalDelay = 0,
    reject: (parts: Buffer[]) => boolean = () => false;
  let select: (parts: Buffer[]) => boolean = () => false,
    held: (() => Promise<void>) | undefined;
  const server = createServer((client) => {
    const remote = connect(Number(target.port || 6379), target.hostname);
    sockets.add(client);
    sockets.add(remote);
    let pending = Buffer.alloc(0),
      holding = false;
    let queue = Promise.resolve();
    remote.pipe(client);
    remote.on('error', () => client.destroy());
    client.on('error', () => {});
    client.on('close', () => {
      sockets.delete(client);
      if (!holding) remote.destroy();
    });
    remote.on('close', () => sockets.delete(remote));
    client.on('data', (chunk) => {
      pending = Buffer.concat([pending, typeof chunk === 'string' ? Buffer.from(chunk) : chunk]);
      while (pending.length) {
        const first = pending.indexOf('\r\n');
        if (first < 0) return;
        assert.equal(pending[0], 42);
        const count = Number(pending.subarray(1, first));
        let offset = first + 2;
        const parts: Buffer[] = [];
        for (let i = 0; i < count; i++) {
          const end = pending.indexOf('\r\n', offset);
          if (end < 0) return;
          assert.equal(pending[offset], 36);
          const size = Number(pending.subarray(offset + 1, end));
          if (pending.length < end + 2 + size + 2) return;
          parts.push(pending.subarray(end + 2, end + 2 + size));
          offset = end + 2 + size + 2;
        }
        const bytes = pending.subarray(0, offset);
        pending = pending.subarray(offset);
        if (!held && select(parts)) {
          holding = true;
          select = () => false;
          held = async () => {
            const drained = once(remote, 'data');
            remote.resume();
            remote.write(bytes);
            await drained;
            holding = false;
            if (client.destroyed) remote.end();
          };
        } else {
          queue = queue
            .then(async () => {
              if (parts[0]?.toString().toUpperCase() === 'EVAL' && evalDelay)
                await new Promise((r) => setTimeout(r, evalDelay));
              if (reject(parts)) {
                client.write('-ERR injected retirement failure\r\n');
                return;
              }
              if (!remote.destroyed) {
                if (drop(parts)) {
                  remote.unpipe(client);
                  remote.once('data', () => client.destroy());
                }
                remote.write(bytes);
              }
            })
            .catch(() => {
              client.destroy();
            });
        }
      }
    });
  }).listen(0, listenHost);
  await once(server, 'listening');
  const a = server.address();
  assert.ok(a && typeof a === 'object');
  const gated = new URL(url);
  gated.hostname = listenHost;
  gated.port = String(a.port);
  return {
    url: gated.toString(),
    dropReplyWhen(predicate: (parts: Buffer[]) => boolean) {
      drop = predicate;
    },
    setEvalDelay(ms: number) {
      evalDelay = ms;
    },
    rejectWhen(predicate: (parts: Buffer[]) => boolean) {
      reject = predicate;
    },
    arm(predicate: (parts: Buffer[]) => boolean) {
      assert.equal(held, undefined);
      select = predicate;
    },
    get held() {
      return Boolean(held);
    },
    release() {
      assert.ok(held);
      const release = held;
      held = undefined;
      return release();
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
