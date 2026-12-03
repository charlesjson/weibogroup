// Chromium sends every non-loopback HTTP(S) request here, including IP literals.
const { createServer } = require('node:http');
const proxy = createServer((_req, res) => res.writeHead(403).end());
proxy.on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'));
proxy.listen(19174, '127.0.0.1');
