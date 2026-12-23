import { defineConfig } from 'vite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));

/** Name the service worker's cache after this build (see web/public/sw.js). */
const versionServiceWorker = () => {
  let version = '';
  return {
    name: 'version-service-worker',
    apply: 'build' as const,
    generateBundle(_options: unknown, bundle: Record<string, unknown>) {
      version = createHash('sha256').update(Object.keys(bundle).sort().join()).digest('hex').slice(0, 12);
    },
    closeBundle() {
      const file = `${root}dist/sw.js`;
      const text = fs.readFileSync(file, 'utf8');
      if (!text.includes('webssh-shell-dev')) throw new Error('sw.js: cache name not found');
      fs.writeFileSync(file, text.replace('webssh-shell-dev', `webssh-shell-${version}`));
    },
  };
};

export default defineConfig({
  root,
  publicDir: 'public',
  plugins: [versionServiceWorker()],
  oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } },
  resolve: {
    alias: { react: 'preact/compat', 'react-dom': 'preact/compat' },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
    rolldownOptions: {
      output: {
        manualChunks: (id) => {
          if (id.includes('@xterm')) return 'xterm';
          if (id.includes('@codemirror') || id.includes('@lezer') || id.includes('/codemirror/')) return 'codemirror';
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:8080', ws: true, changeOrigin: false },
      '/healthz': 'http://localhost:8080',
    },
  },
});
