const { _electron } = require('playwright');
const { createServer } = require('node:http');
const { readFile, mkdtemp, rm } = require('node:fs/promises');
const { extname, resolve, join } = require('node:path');
const { tmpdir } = require('node:os');
const assert = require('node:assert/strict');
(async () => {
  const profile = await mkdtemp(join(tmpdir(), 'electron-smoke-'));
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path.startsWith('/api/')) {
      const body =
        path === '/api/auth/me'
          ? { user: { id: 'fixture', username: 'fixture', role: 'admin' } }
          : path === '/api/auth/status'
            ? { setupRequired: false, registrationEnabled: true }
            : { accounts: [], groups: [], jobs: [], messages: [], stats: {}, nextCursor: null };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      return;
    }
    const file = resolve('public', '.' + (path === '/' ? '/index.html' : path));
    if (!file.startsWith(resolve('public') + '/')) return res.writeHead(404).end();
    try {
      const b = await readFile(file);
      res
        .writeHead(200, {
          'content-type':
            { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' }[extname(file)] ||
            'application/octet-stream',
        })
        .end(b);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port;
  let electron;
  try {
    electron = await _electron.launch({
      executablePath:
        process.env.ELECTRON_BIN || require(require.resolve('electron', { paths: [resolve('desktop')] })),
      args: [
        '--ozone-platform=headless',
        '--disable-gpu',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--user-data-dir=' + profile,
        resolve('desktop'),
      ],
      timeout: 15000,
    });
    const shell = await electron.firstWindow();
    await shell.evaluate((url) => window.server.connect(url), url);
    await shell.waitForFunction(async () => (await window.server.state()).mode === 'viewer', null, {
      timeout: 10000,
    });
    for (const [path, selector] of [
      ['/', '.app-shell'],
      ['/admin.html', '.admin-shell'],
    ]) {
      await electron.evaluate(async ({ BrowserWindow }, url) => {
        const view = BrowserWindow.getAllWindows()[0].contentView.children[0];
        if (!view) throw new Error('No WebContentsView');
        if (view.webContents.getURL() !== url) await view.webContents.loadURL(url);
      }, url + path);
      const end = Date.now() + 10000;
      let mounted = false;
      while (!mounted && Date.now() < end) {
        mounted = await electron.evaluate(async ({ BrowserWindow }, selector) => {
          const view = BrowserWindow.getAllWindows()[0].contentView.children[0];
          return view.webContents.executeJavaScript(
            '!!document.querySelector(' + JSON.stringify(selector) + ')',
          );
        }, selector);
        if (!mounted) await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(mounted, selector);
      assert.equal((await shell.evaluate(() => window.server.state())).mode, 'viewer');
      console.log(path, selector, 'mounted in desktop WebContentsView');
    }
  } finally {
    await electron?.close();
    server.closeAllConnections();
    server.close();
    await rm(profile, { force: true, recursive: true });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
