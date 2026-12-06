import assert from 'node:assert/strict';
import { createServer, connect, type Socket } from 'node:net';
import { once } from 'node:events';

// Transparent PG protocol relay. Withhold the media retirement connection's
// executed BEGIN response; CancelRequest and all other connections continue to the real server.
export async function pgBeginGate(host: string, port: number, listenHost: string) {
  const sockets = new Set<Socket>();
  let armed = true,
    held = false,
    heldAt = 0;
  const server = createServer((client) => {
    const remote = connect(port, host);
    sockets.add(client);
    sockets.add(remote);
    remote.pipe(client);
    let startup = true,
      pending = Buffer.alloc(0),
      application = '';
    client.on('data', (chunk) => {
      pending = Buffer.concat([pending, typeof chunk === 'string' ? Buffer.from(chunk) : chunk]);
      while (pending.length) {
        if (startup) {
          if (pending.length < 8) return;
          const n = pending.readInt32BE(0);
          if (pending.length < n) return;
          const frame = pending.subarray(0, n);
          pending = pending.subarray(n);
          const protocol = frame.readInt32BE(4);
          if (protocol === 196608) {
            startup = false;
            const fields = frame.subarray(8).toString().split('\0');
            for (let i = 0; i < fields.length; i += 2)
              if (fields[i] === 'application_name') application = fields[i + 1];
          }
          remote.write(frame);
          continue;
        }
        if (pending.length < 5) return;
        const n = pending.readInt32BE(1) + 1;
        if (pending.length < n) return;
        const frame = pending.subarray(0, n);
        pending = pending.subarray(n);
        if (
          armed &&
          application === 'weibogroup-viewer-media-handoff' &&
          frame[0] === 81 &&
          frame.subarray(5, -1).toString().trim().toUpperCase() === 'BEGIN'
        ) {
          armed = false;
          remote.unpipe(client);
          remote.once('data', () => {
            held = true;
            heldAt = Date.now();
          });
          remote.resume();
          remote.write(frame);
          continue;
        }
        remote.write(frame);
      }
    });
    remote.on('error', () => client.destroy());
    client.on('error', () => remote.destroy());
    client.on('close', () => {
      remote.destroy();
      sockets.delete(client);
    });
    remote.on('close', () => {
      client.destroy();
      sockets.delete(remote);
    });
  }).listen(0, listenHost);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    port: address.port,
    get held() {
      return held;
    },
    get heldAt() {
      return heldAt;
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
