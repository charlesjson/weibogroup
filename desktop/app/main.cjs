const { app, BrowserWindow, WebContentsView, Menu, ipcMain, session, shell } = require('electron');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const settingsFile = path.join(__dirname, 'index.html');
const settingsURL = pathToFileURL(settingsFile).href;
const addressFile = path.join(app.getPath('userData'), 'server.json');
const toolbarHeight = 48;
let window;
let viewer;
let timer;
let state = { mode: 'settings', endpoint: '', origin: '', error: '' };
const bundleRoot = path.resolve(__dirname, process.platform === 'darwin' ? '../../../../..' : '../../..');
const bundleLauncher = path.join(bundleRoot, process.platform === 'win32' ? 'start.cmd' : 'start.sh');
const bundleMode = process.argv.includes('--bundle') || fs.existsSync(bundleLauncher);

function defaultEndpoint() {
  if (bundleMode || process.argv.includes('--local')) return 'http://127.0.0.1:8787';
  const custom = process.argv.find((argument) => argument.startsWith('--server='));
  if (custom) return custom.slice('--server='.length);
  return process.env.WEIBOGROUP_SERVER;
}

function waitForViewer() {
  return new Promise((resolve, reject) => {
    const request = http.get('http://127.0.0.1:8787/health/ready', (response) => {
      response.resume();
      if (response.statusCode === 200) resolve();
      else reject(new Error(`Viewer health check returned HTTP ${response.statusCode}`));
    });
    request.setTimeout(2000, () => {
      request.destroy();
      reject(new Error('Viewer health check timed out'));
    });
    request.on('error', reject);
  });
}

function startLocalBundle() {
  const child = process.platform === 'win32'
    ? spawn('cmd.exe', ['/c', bundleLauncher], { detached: true, stdio: 'ignore', cwd: bundleRoot })
    : spawn(bundleLauncher, [], { detached: true, stdio: 'ignore', cwd: bundleRoot });
  child.unref();

  const deadline = Date.now() + 90_000;
  return new Promise((resolve, reject) => {
    const check = () => {
      waitForViewer().then(resolve, () => {
        if (Date.now() >= deadline) {
          reject(new Error('本地服务启动超时，请检查 Docker 和 logs 目录。'));
          return;
        }
        setTimeout(check, 1000);
      });
    };
    check();
  });
}

function webURL(value) {
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
  } catch {
    /* Invalid input stays on the connection screen. */
  }
}

function serverAddress(value) {
  if (typeof value !== 'string' || !value.trim()) return;
  const input = value.trim();
  const url = webURL(input.includes('://') ? input : 'https://' + input);
  if (url && !url.search && !url.hash && ['/', '/admin', '/admin/', '/login'].includes(url.pathname)) {
    return url.origin;
  }
}

function update(changes) {
  state = { ...state, ...changes };
  if (window && !window.isDestroyed()) window.webContents.send('server:state', state);
}

function closeViewer() {
  clearTimeout(timer);
  const previous = viewer;
  viewer = undefined;
  if (previous) {
    window.contentView.removeChildView(previous);
    previous.webContents.close();
  }
}

function settings(error = '') {
  closeViewer();
  update({ mode: 'settings', origin: '', error });
  window.webContents.focus();
}

function resizeViewer() {
  if (!viewer) return;
  const [width, height] = window.getContentSize();
  viewer.setBounds({ x: 0, y: toolbarHeight, width, height: Math.max(0, height - toolbarHeight) });
}

function connect(input) {
  const endpoint = serverAddress(input);
  if (!endpoint) {
    settings('请输入有效的服务器网址，例如 https://chat.example.com。');
    return;
  }
  closeViewer();
  update({ mode: 'connecting', endpoint, origin: '', error: '' });
  const key = createHash('sha256').update(endpoint).digest('hex');
  const profile = session.fromPartition('persist:server-' + key);
  profile.setPermissionRequestHandler((_contents, permission, respond) => {
    respond(permission === 'clipboard-sanitized-write' || permission === 'fullscreen');
  });
  const view = new WebContentsView({
    webPreferences: { session: profile, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  viewer = view;
  const contents = view.webContents;
  window.contentView.addChildView(view);
  view.setVisible(false);
  resizeViewer();

  const guard = (event) => {
    if (!webURL(event.url)) event.preventDefault();
  };
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);
  contents.setWindowOpenHandler(({ url }) => {
    const link = webURL(url);
    if (link?.origin === endpoint) {
      setImmediate(() => {
        if (viewer === view) void contents.loadURL(link.href).catch(() => {});
      });
    } else if (link) {
      void shell.openExternal(link.href).catch(() => {});
    }
    return { action: 'deny' };
  });

  const fail = (message) => {
    if (viewer === view) settings(message);
  };
  contents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
    if (mainFrame && code !== -3) fail('无法连接服务器，请检查地址、网络或服务器证书后重试。');
  });
  contents.on('render-process-gone', () => fail('页面已关闭，请重新连接。'));
  contents.on('did-navigate', (_event, destination, status) => {
    if (viewer !== view) return;
    const url = webURL(destination);
    if (!url) return;
    clearTimeout(timer);
    if (state.mode === 'connecting') {
      if (status >= 400) return fail('服务器返回 HTTP ' + status + '，请检查地址后重试。');
      try {
        fs.writeFileSync(addressFile + '.tmp', JSON.stringify({ endpoint }), { mode: 0o600 });
        fs.renameSync(addressFile + '.tmp', addressFile);
      } catch {
        return fail('无法保存服务器地址，请检查本机配置目录的写入权限。');
      }
      view.setVisible(true);
      contents.focus();
    }
    update({ mode: 'viewer', origin: url.origin });
  });
  timer = setTimeout(() => fail('连接超时，请检查服务器地址或稍后重试。'), 20000);
  void contents.loadURL(endpoint).catch((error) => {
    // Redirects during login may supersede the initial navigation.
    if (error.code !== 'ERR_ABORTED') fail('连接失败，请检查网络后重试。');
  });
}

function createWindow() {
  window = new BrowserWindow({
    title: 'WeiboGroup',
    width: 1180,
    height: 800,
    minWidth: 480,
    minHeight: 400,
    icon: path.join(__dirname, 'icon.png'),
    backgroundColor: '#f7f4ef',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true },
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.on('resize', resizeViewer);
  window.on('close', closeViewer);
  window.on('closed', () => {
    window = undefined;
  });
  state = { mode: 'settings', endpoint: '', origin: '', error: '' };
  window.webContents.once('did-finish-load', () => {
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(addressFile, 'utf8')).endpoint;
    } catch {
      /* First run. */
    }
    if (bundleMode) {
      update({ mode: 'connecting', endpoint: 'http://127.0.0.1:8787', origin: '', error: '' });
      startLocalBundle()
        .then(() => connect('http://127.0.0.1:8787'))
        .catch((error) => settings(error.message));
    } else {
      const fallback = defaultEndpoint();
      if (serverAddress(saved)) connect(saved);
      else if (serverAddress(fallback)) connect(fallback);
    }
  });
  void window.loadFile(settingsFile);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  app.whenReady().then(() => {
    ipcMain.handle('server:command', (event, action, value) => {
      if (
        !window ||
        event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url !== settingsURL
      )
        throw new Error('Invalid window');
      if (action === 'connect') connect(value);
      if (action === 'settings') settings();
      if (action === 'reload') viewer?.webContents.reload();
      return state;
    });
    Menu.setApplicationMenu(
      process.platform === 'darwin'
        ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
        : null,
    );
    createWindow();
    app.on('activate', () => {
      if (!window) createWindow();
    });
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
