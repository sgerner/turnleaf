import tailwindcss from '@tailwindcss/vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import {
  DEV_PROXY_PREFIX,
  decodeProxyTarget,
  parseAllowedOrigins,
  proxyRequestHeaders,
  readProxyBody,
  sendProxyResponse,
  DevProxyError,
  fetchProxyTarget,
  validateProxyTarget,
} from './scripts/dev-proxy.ts';
import { epubjsBundleStubs } from './scripts/epubjs-bundle-stubs.ts';

const packageJson = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as {
  version: string;
};
const appVersion = process.env.TURNLEAF_VERSION_NAME ?? packageJson.version;

function kavitaDevProxy(): Plugin {
  const allowedOrigins = parseAllowedOrigins();

  return {
    name: 'turnleaf-kavita-dev-proxy',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith(DEV_PROXY_PREFIX)) {
          next();
          return;
        }

        try {
          const encodedTarget = req.url.slice(DEV_PROXY_PREFIX.length);
          const target = decodeProxyTarget(encodedTarget);
          const targetResult = validateProxyTarget(target, allowedOrigins);
          if (!targetResult.ok) {
            throw new DevProxyError(400, 'The Kavita development proxy target is not allowed.');
          }

          const body = await readProxyBody(req);
          const response = await fetchProxyTarget(targetResult.url, {
            method: req.method ?? 'GET',
            headers: proxyRequestHeaders(req.headers),
            body: body as unknown as BodyInit | undefined,
          });
          await sendProxyResponse(res, response);
        } catch (error) {
          if (res.headersSent) {
            res.destroy();
            return;
          }

          const proxyError =
            error instanceof DevProxyError
              ? error
              : new DevProxyError(502, 'The Kavita development proxy request failed.');
          res.statusCode = proxyError.statusCode;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.end(proxyError.message);
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [tailwindcss(), svelte(), kavitaDevProxy(), epubjsBundleStubs()],
  resolve: {
    alias: [
      {
        find: /^epubjs$/,
        replacement: fileURLToPath(new URL('./node_modules/epubjs/src/index.js', import.meta.url)),
      },
    ],
    ...(process.env.VITEST ? { conditions: ['browser'] } : {}),
  },
  optimizeDeps: {
    exclude: ['epubjs'],
    include: [
      '@xmldom/xmldom',
      'event-emitter',
      'jszip/dist/jszip',
      'localforage',
      'lodash/debounce',
      'lodash/throttle',
      'marks-pane',
      'path-webpack',
    ],
  },
  test: {
    server: {
      deps: {
        inline: ['epubjs'],
      },
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
});
