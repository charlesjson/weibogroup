import { defineConfig } from 'playwright/test';
import base from './playwright.config';

export default defineConfig({
  ...base,
  retries: 0,
  use: {
    ...base.use,
    proxy: { server: 'http://127.0.0.1:19174', bypass: '127.0.0.1,localhost' },
    launchOptions: {
      args: ['--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'],
    },
  },
  webServer: [
    { command: 'node frontend/e2e/support/deny-proxy.cjs', port: 19174, reuseExistingServer: false },
    {
      ...(base.webServer as Exclude<typeof base.webServer, unknown[] | undefined>),
      command:
        './node_modules/.bin/vite --config frontend/e2e/support/vite-loopback.config.ts --host 127.0.0.1 --port 5173 --strictPort',
      reuseExistingServer: false,
    },
  ],
});
