/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, gzipSync } from 'node:zlib';

const serviceTarget = process.env.SERVICE_URL ?? 'http://127.0.0.1:8787';
const gatewayTarget = process.env.GATEWAY_URL ?? 'http://127.0.0.1:9000';

// Writes a max-level `.gz` next to every compressible build file, for nginx's `gzip_static`:
// compressed once at build time instead of on every request at nginx's cheaper on-the-fly level.
// node:zlib only — not worth a plugin dependency. Files nginx would not compress anyway
// (below its gzip_min_length) are skipped.
function precompress(): Plugin {
  let outDir = 'dist';
  return {
    name: 'claude-proxy:precompress',
    apply: 'build',
    configResolved(cfg) { outDir = cfg.build.outDir; },
    writeBundle(_opts, bundle) {
      for (const file of Object.keys(bundle)) {
        if (!/\.(js|css|svg|json|html)$/.test(file)) continue;
        const path = join(outDir, file);
        const raw = readFileSync(path);
        if (raw.length < 1024) continue;
        writeFileSync(path + '.gz', gzipSync(raw, { level: constants.Z_BEST_COMPRESSION }));
      }
    },
  };
}

// Dev: proxy management calls to Kotlin and all datapath routes to the Go gateway.
// Build: emit to ./dist — the nginx image serves it (no longer baked into the jar).
export default defineConfig({
  plugins: [react(), precompress()],
  // tests/setup.ts takes jsdom's real WebSocket away so pages poll the mocked fetch
  test: { setupFiles: ['./tests/setup.ts'] },
  server: {
    port: 5173,
    proxy: {
      // ws: the live socket (/api/ws). Host is passed through unchanged (no changeOrigin), which
      // the service's Origin check on the handshake relies on.
      '/api': { target: serviceTarget, ws: true },
      '/healthz': serviceTarget,
      '/gateway': { target: gatewayTarget, rewrite: (p) => p.replace(/^\/gateway/, '') },
      '/v1': gatewayTarget,
      '/routing/openai': gatewayTarget,
      '/routing/anthropic': gatewayTarget,
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // An admin panel for people running Claude Code: evergreen browsers only, so skip the
    // down-levelling that bloats every chunk.
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      output: {
        // React + the router change only on a dependency bump; in their own chunk they stay
        // cached across every app deploy instead of riding along in the entry chunk.
        manualChunks(id) {
          if (/node_modules\/(\.pnpm\/[^/]+\/node_modules\/)?(react|react-dom|react-router|react-router-dom|@remix-run\/router|scheduler)\//.test(id)) {
            return 'vendor';
          }
        },
      },
    },
  },
});
