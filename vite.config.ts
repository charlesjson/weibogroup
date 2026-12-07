import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import { readFileSync } from 'node:fs';
import { resolve } from 'path';
import yaml from 'js-yaml';

const buildVersion: string = String(Date.now());
const appVersion: string = (
  yaml.load(readFileSync(resolve(__dirname, 'package.yml'), 'utf8')) as { version: string }
).version;

function versionedHtmlPlugin(): Plugin {
  return {
    name: 'versioned-html',
    apply: 'build',
    generateBundle(_, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type !== 'asset' || !file.fileName.endsWith('.html')) continue;
        const source: string = typeof file.source === 'string' ? file.source : file.source.toString();
        file.source = source.replace(/((?:src|href)="[^"]+\.(?:js|css))(?:")/g, `$1?v=${buildVersion}"`);
      }
    },
  };
}

export default defineConfig({
  root: 'frontend',
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  plugins: [
    tailwindcss(),
    vue(),
    versionedHtmlPlugin(),
    {
      name: 'admin-history-fallback',
      configureServer(server) {
        // Match the production server's admin SPA fallback for direct links and reloads.
        server.middlewares.use((request, _response, next) => {
          const path: string | undefined = request.url?.split('?')[0];
          if (
            request.method === 'GET' &&
            (path === '/admin' || path?.startsWith('/admin/')) &&
            request.headers.accept?.includes('text/html')
          ) {
            request.url = '/admin.html';
          }
          next();
        });
      },
    },
  ],
  build: {
    outDir: '../public',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'frontend/index.html'),
        admin: resolve(__dirname, 'frontend/admin.html'),
      },
      output: {
        manualChunks(id: string): string | undefined {
          if (
            id.includes('node_modules/vue/') ||
            id.includes('node_modules/@vue/') ||
            id.includes('node_modules/vue-i18n/') ||
            id.includes('node_modules/@intlify/')
          ) {
            return 'vendor-vue';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api/v1/chat/ws': { target: 'ws://localhost:8787', ws: true },
      '/api': { target: 'http://localhost:8787' },
      '/ws': { target: 'ws://localhost:8787', ws: true },
    },
  },
});
