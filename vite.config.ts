import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'path';

const buildVersion = String(Date.now());

function versionedHtmlPlugin(): Plugin {
  return {
    name: 'versioned-html',
    apply: 'build',
    generateBundle(_, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type !== 'asset' || !file.fileName.endsWith('.html')) continue;
        const source = typeof file.source === 'string' ? file.source : file.source.toString();
        file.source = source.replace(
          /((?:src|href)="[^"]+\.(?:js|css))(?:")/g,
          `$1?v=${buildVersion}"`,
        );
      }
    },
  };
}

export default defineConfig({
  root: 'frontend',
  resolve: {
    alias: {
      // Backend-boundary alias. Only the two designated boundary modules
      // (frontend/src/types.ts and frontend/src/utils/telegram.ts) may use it;
      // everything else imports through them.
      '@backend': resolve(__dirname, 'src'),
    },
  },
  plugins: [tailwindcss(), vue(), versionedHtmlPlugin()],
  build: {
    outDir: '../public',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'frontend/index.html'),
        admin: resolve(__dirname, 'frontend/admin.html'),
        designPreview: resolve(__dirname, 'frontend/design-preview.html'),
        designA: resolve(__dirname, 'frontend/design-a.html'),
        designB: resolve(__dirname, 'frontend/design-b.html'),
        designC: resolve(__dirname, 'frontend/design-c.html'),
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:8787' },
      '/ws': { target: 'ws://localhost:8787', ws: true },
    },
  },
});
