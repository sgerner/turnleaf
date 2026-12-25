import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build, type Rollup } from 'vite';
import { describe, expect, it } from 'vitest';
import {
  EPUBJS_LOCALFORAGE_STUB_ID,
  EPUBJS_STORE_STUB_ID,
  EPUBJS_XMLDOM_STUB_ID,
  epubjsBundleStubs,
  isEpubjsImporter,
  loadEpubjsStubModule,
  patchEpubjsListeners,
  resolveEpubjsStubId,
} from './epubjs-bundle-stubs.ts';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const VITE_CONFIG_PATH = fileURLToPath(new URL('../vite.config.ts', import.meta.url));

const UNREACHABLE_EPUBJS_BUNDLE_MODULES = [
  '/node_modules/@xmldom/xmldom/lib/conventions.js',
  '/node_modules/@xmldom/xmldom/lib/dom-parser.js',
  '/node_modules/@xmldom/xmldom/lib/dom.js',
  '/node_modules/@xmldom/xmldom/lib/entities.js',
  '/node_modules/@xmldom/xmldom/lib/errors.js',
  '/node_modules/@xmldom/xmldom/lib/grammar.js',
  '/node_modules/@xmldom/xmldom/lib/index.js',
  '/node_modules/@xmldom/xmldom/lib/sax.js',
  '/node_modules/localforage/dist/localforage.js',
  '/node_modules/epubjs/src/store.js',
] as const;

function getOutputChunks(result: Awaited<ReturnType<typeof build>>): Rollup.OutputChunk[] {
  const outputs = Array.isArray(result)
    ? result.flatMap((entry) => ('output' in entry ? entry.output : []))
    : 'output' in result
      ? result.output
      : [];
  return outputs.filter((item): item is Rollup.OutputChunk => item.type === 'chunk');
}

function normalizeModulePath(id: string): string {
  return id.replace(/\\/g, '/');
}

describe('epubjs bundle stub plugin', () => {
  it('scopes plugin hooks to production Vite builds with pre-resolution enforcement', () => {
    const plugin = epubjsBundleStubs();
    expect(plugin.name).toBe('turnleaf-epubjs-bundle-stubs');
    expect(plugin.apply).toBe('build');
    expect(plugin.enforce).toBe('pre');
  });

  it('patches the window listeners that installed epub.js never removes', () => {
    const patchInstalled = (file: string) => {
      const id = `${REPO_ROOT}node_modules/epubjs/src/managers/${file}`;
      return patchEpubjsListeners(readFileSync(id, 'utf8'), id);
    };
    for (const manager of ['default/index.js', 'continuous/index.js']) {
      const patched = patchInstalled(manager);
      expect(patched).toContain('addEventListeners(');
      expect(patched).not.toContain('"unload"');
    }
    const stage = patchInstalled('helpers/stage.js');
    expect(stage).toContain('window.removeEventListener("orientationchange"');
    expect(stage).not.toContain('"orientationChange"');
  });

  it('ignores other modules and fails when patched epub.js code changes', () => {
    expect(patchEpubjsListeners('code', '/app/node_modules/epubjs/src/book.js')).toBeNull();
    expect(() =>
      patchEpubjsListeners('code', '/app/node_modules/epubjs/src/managers/helpers/stage.js'),
    ).toThrow('changed; review its listener cleanup patch');
  });

  it('matches epubjs importers across POSIX, Windows, pnpm, and CommonJS-wrapped paths', () => {
    expect(isEpubjsImporter('/app/turnleaf/node_modules/epubjs/src/utils/core.js')).toBe(true);
    expect(isEpubjsImporter('C:\\Users\\dev\\turnleaf\\node_modules\\epubjs\\src\\book.js')).toBe(
      true,
    );
    expect(
      isEpubjsImporter('/repo/node_modules/.pnpm/epubjs@0.3.93/node_modules/epubjs/src/epub.js'),
    ).toBe(true);
    expect(
      isEpubjsImporter('\0/app/turnleaf/node_modules/epubjs/lib/section.js?commonjs-es-import'),
    ).toBe(true);

    expect(
      resolveEpubjsStubId(
        '@xmldom/xmldom',
        'C:\\Users\\dev\\turnleaf\\node_modules\\epubjs\\src\\section.js',
      ),
    ).toBe(EPUBJS_XMLDOM_STUB_ID);
    expect(
      resolveEpubjsStubId(
        'localforage',
        'C:\\Users\\dev\\turnleaf\\node_modules\\epubjs\\src\\store.js',
      ),
    ).toBe(EPUBJS_LOCALFORAGE_STUB_ID);
  });

  it('resolves .js and /index.js specifier variants from epubjs importers', () => {
    const windowsImporter = 'C:\\turnleaf\\node_modules\\epubjs\\src\\book.js';

    expect(resolveEpubjsStubId('./store', windowsImporter)).toBe(EPUBJS_STORE_STUB_ID);
    expect(resolveEpubjsStubId('./store.js', windowsImporter)).toBe(EPUBJS_STORE_STUB_ID);
    expect(resolveEpubjsStubId('./store/index', windowsImporter)).toBe(EPUBJS_STORE_STUB_ID);
    expect(resolveEpubjsStubId('./store/index.js', windowsImporter)).toBe(EPUBJS_STORE_STUB_ID);
  });

  it('passes through non-epubjs importers and active epubjs modules untouched', () => {
    expect(isEpubjsImporter(undefined)).toBe(false);
    expect(isEpubjsImporter('')).toBe(false);
    expect(isEpubjsImporter('/app/turnleaf/src/lib/reader/session.ts')).toBe(false);
    expect(isEpubjsImporter('/app/turnleaf/node_modules/jszip/lib/index.js')).toBe(false);
    expect(isEpubjsImporter('/app/turnleaf/node_modules/epubjs-extra/index.js')).toBe(false);
    expect(
      isEpubjsImporter('/app/turnleaf/node_modules/epubjs/node_modules/localforage/index.js'),
    ).toBe(false);

    for (const nonEpubImporter of [
      undefined,
      '/app/turnleaf/src/lib/reader/session.ts',
      'C:\\turnleaf\\src\\lib\\reader\\session.ts',
      '/app/turnleaf/node_modules/other-lib/index.js',
      '/app/turnleaf/node_modules/epubjs-extra/index.js',
      '/app/turnleaf/node_modules/epubjs/node_modules/other-lib/index.js',
    ]) {
      expect(resolveEpubjsStubId('@xmldom/xmldom', nonEpubImporter)).toBeNull();
      expect(resolveEpubjsStubId('localforage', nonEpubImporter)).toBeNull();
      expect(resolveEpubjsStubId('./store', nonEpubImporter)).toBeNull();
      expect(resolveEpubjsStubId('./managers/continuous', nonEpubImporter)).toBeNull();
    }

    const epubImporter = '/app/turnleaf/node_modules/epubjs/src/rendition.js';
    expect(resolveEpubjsStubId('./managers/default', epubImporter)).toBeNull();
    expect(resolveEpubjsStubId('./managers/default/index', epubImporter)).toBeNull();
    expect(resolveEpubjsStubId('./managers/continuous', epubImporter)).toBeNull();
    expect(resolveEpubjsStubId('./managers/continuous/index', epubImporter)).toBeNull();
    expect(resolveEpubjsStubId('./managers/views/iframe', epubImporter)).toBeNull();
    expect(resolveEpubjsStubId('./epubcfi', epubImporter)).toBeNull();
    expect(resolveEpubjsStubId('jszip', epubImporter)).toBeNull();
  });

  it('exports DOMParser and XMLSerializer bindings from the xmldom virtual stub', async () => {
    const xmldomCode = loadEpubjsStubModule(EPUBJS_XMLDOM_STUB_ID);
    expect(xmldomCode).toContain('export const DOMParser =');
    expect(xmldomCode).toContain('export const XMLSerializer =');

    const xmldomModuleUrl = `data:text/javascript;charset=utf-8,${encodeURIComponent(xmldomCode ?? '')}`;
    const xmldomModule = (await import(xmldomModuleUrl)) as Record<string, unknown>;
    expect('DOMParser' in xmldomModule).toBe(true);
    expect('XMLSerializer' in xmldomModule).toBe(true);

    for (const stubId of [EPUBJS_LOCALFORAGE_STUB_ID, EPUBJS_STORE_STUB_ID]) {
      expect(loadEpubjsStubModule(stubId)).toBe('export default undefined;\n');
    }
    expect(loadEpubjsStubModule('\0unknown')).toBeNull();
  });

  it('strips all 10 unreachable epubjs modules in vite.build while keeping paginated and continuous reader modules', async () => {
    const [stubbedBuild, unstubbedBuild] = await Promise.all([
      build({
        root: REPO_ROOT,
        configFile: VITE_CONFIG_PATH,
        logLevel: 'silent',
        build: { write: false, minify: false },
      }),
      build({
        root: REPO_ROOT,
        configFile: false,
        logLevel: 'silent',
        plugins: (await import('../vite.config.ts')).default.plugins?.filter(
          (plugin) =>
            !plugin ||
            typeof plugin !== 'object' ||
            !('name' in plugin) ||
            plugin.name !== 'turnleaf-epubjs-bundle-stubs',
        ),
        define: { __APP_VERSION__: JSON.stringify('0.0.0-test') },
        build: { target: 'es2022', sourcemap: false, write: false, minify: false },
      }),
    ]);

    const stubbedChunks = getOutputChunks(stubbedBuild);
    const unstubbedChunks = getOutputChunks(unstubbedBuild);

    const stubbedReader = stubbedChunks.find((chunk) => chunk.fileName.includes('Reader-'));
    const unstubbedReader = unstubbedChunks.find((chunk) => chunk.fileName.includes('Reader-'));
    const stubbedEntry = stubbedChunks.find((chunk) => chunk.isEntry);

    expect(stubbedReader).toBeDefined();
    expect(unstubbedReader).toBeDefined();
    expect(stubbedEntry).toBeDefined();

    const unstubbedReaderModules = Object.keys(unstubbedReader!.modules).map(normalizeModulePath);
    const stubbedReaderModules = Object.keys(stubbedReader!.modules).map(normalizeModulePath);
    const allStubbedModules = stubbedChunks.flatMap((chunk) =>
      Object.keys(chunk.modules).map(normalizeModulePath),
    );

    expect(UNREACHABLE_EPUBJS_BUNDLE_MODULES).toHaveLength(10);
    for (const deadModuleSuffix of UNREACHABLE_EPUBJS_BUNDLE_MODULES) {
      expect(
        unstubbedReaderModules.some((id) => id.endsWith(deadModuleSuffix)),
        `expected baseline Reader chunk to contain ${deadModuleSuffix}`,
      ).toBe(true);
      expect(
        allStubbedModules.some((id) => id.endsWith(deadModuleSuffix)),
        `expected stubbed build to exclude ${deadModuleSuffix}`,
      ).toBe(false);
    }

    const removedRealModules = unstubbedReaderModules.filter(
      (id) => !id.startsWith('\0') && !stubbedReaderModules.includes(id),
    );
    expect(removedRealModules).toHaveLength(10);

    for (const activeModuleSuffix of [
      '/node_modules/epubjs/src/book.js',
      '/node_modules/epubjs/src/rendition.js',
      '/node_modules/epubjs/src/section.js',
      '/node_modules/epubjs/src/utils/core.js',
      '/node_modules/epubjs/src/managers/default/index.js',
      '/node_modules/epubjs/src/managers/continuous/index.js',
      '/node_modules/epubjs/src/managers/views/iframe.js',
    ]) {
      expect(
        stubbedReaderModules.some((id) => id.endsWith(activeModuleSuffix)),
        `expected stubbed Reader chunk to retain ${activeModuleSuffix}`,
      ).toBe(true);
    }

    const entryModules = Object.keys(stubbedEntry!.modules).map(normalizeModulePath);
    expect(entryModules.some((id) => id.includes('/node_modules/epubjs/'))).toBe(false);
    expect(entryModules.some((id) => id.startsWith('\0turnleaf:epubjs-stub:'))).toBe(false);
  }, 30_000);
});
