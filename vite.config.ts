import tailwindcss from '@tailwindcss/vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { readFileSync } from 'node:fs';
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

const APP_CORE_CHUNK_PATTERN =
  /(?:[\\/]node_modules[\\/]svelte[\\/]|src[\\/]lib[\\/](?:a11y[\\/]|themes[\\/]color\.ts$|reader[\\/](?:kavita-xpath|bookmarks|annotation-records|preferences)\.ts$|i18n[\\/](?:index\.svelte|en)\.ts$))/;

const READER_CORE_CHUNK_PATTERN =
  /(?:src[\\/]lib[\\/]reader[\\/](?:session|continuous-view-manager|search|annotations|bookmark-range)\.ts$|[\\/]node_modules[\\/](?:epubjs|@xmldom[\\/]xmldom|localforage)[\\/]|turnleaf:epubjs-stub:)/;

const READER_VENDOR_CHUNK_PATTERN =
  /(?:[\\/]node_modules[\\/](?:jszip|pako|setimmediate|readable-stream|core-util-is|inherits|isarray|process-nextick-args|string_decoder|util-deprecate|marks-pane|path-webpack|lodash|es5-ext|event-emitter|d|type|es6-symbol|es6-iterator|ext|next-tick)[\\/]|src[\\/]lib[\\/](?:reader[\\/](?:appearance|color-contrast|toc|fonts|panel-virtualization|interactive-focus)\.ts$|components[\\/]ReaderImageViewer\.svelte))/;

function readerVendorChunk(): Plugin {
  return {
    name: 'turnleaf-reader-vendor-chunk',
    apply: 'build',
    config() {
      return {
        build: {
          rolldownOptions: {
            output: {
              chunkFileNames(chunkInfo) {
                if (
                  chunkInfo.facadeModuleId
                    ?.replace(/\\/g, '/')
                    .endsWith('/src/lib/components/Reader.svelte')
                ) {
                  return 'assets/reader-shell-[hash].js';
                }
                return 'assets/[name]-[hash].js';
              },
              codeSplitting: {
                groups: [
                  {
                    name: 'app-core',
                    priority: 20,
                    test: APP_CORE_CHUNK_PATTERN,
                  },
                  {
                    name: 'reader-vendor',
                    priority: 18,
                    test: READER_VENDOR_CHUNK_PATTERN,
                  },
                  {
                    name: 'Reader',
                    priority: 15,
                    test: READER_CORE_CHUNK_PATTERN,
                  },
                ],
              },
            },
          },
        },
      };
    },
  };
}

export default defineConfig({
  plugins: [tailwindcss(), svelte(), kavitaDevProxy(), epubjsBundleStubs(), readerVendorChunk()],
  ...(process.env.VITEST ? { resolve: { conditions: ['browser'] } } : {}),
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
});
