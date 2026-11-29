import type { Plugin } from 'vite';

export const EPUBJS_XMLDOM_STUB_ID = '\0turnleaf:epubjs-stub:xmldom';
export const EPUBJS_LOCALFORAGE_STUB_ID = '\0turnleaf:epubjs-stub:localforage';
export const EPUBJS_STORE_STUB_ID = '\0turnleaf:epubjs-stub:store';
export const EPUBJS_CONTINUOUS_MANAGER_STUB_ID = '\0turnleaf:epubjs-stub:continuous-manager';

const EPUBJS_STUB_SPECIFIERS = new Map<string, string>([
  ['@xmldom/xmldom', EPUBJS_XMLDOM_STUB_ID],
  ['localforage', EPUBJS_LOCALFORAGE_STUB_ID],
  ['./store', EPUBJS_STORE_STUB_ID],
  ['./store.js', EPUBJS_STORE_STUB_ID],
  ['./store/index', EPUBJS_STORE_STUB_ID],
  ['./store/index.js', EPUBJS_STORE_STUB_ID],
  ['./managers/continuous', EPUBJS_CONTINUOUS_MANAGER_STUB_ID],
  ['./managers/continuous.js', EPUBJS_CONTINUOUS_MANAGER_STUB_ID],
  ['./managers/continuous/index', EPUBJS_CONTINUOUS_MANAGER_STUB_ID],
  ['./managers/continuous/index.js', EPUBJS_CONTINUOUS_MANAGER_STUB_ID],
]);

const EPUBJS_XMLDOM_STUB_CODE = [
  'export const DOMParser = globalThis.DOMParser;',
  'export const XMLSerializer = globalThis.XMLSerializer;',
  'export default undefined;',
  '',
].join('\n');

const EPUBJS_DEFAULT_UNDEFINED_STUB_CODE = 'export default undefined;\n';

const EPUBJS_STUB_MODULES = new Map<string, string>([
  [EPUBJS_XMLDOM_STUB_ID, EPUBJS_XMLDOM_STUB_CODE],
  [EPUBJS_LOCALFORAGE_STUB_ID, EPUBJS_DEFAULT_UNDEFINED_STUB_CODE],
  [EPUBJS_STORE_STUB_ID, EPUBJS_DEFAULT_UNDEFINED_STUB_CODE],
  [EPUBJS_CONTINUOUS_MANAGER_STUB_ID, EPUBJS_DEFAULT_UNDEFINED_STUB_CODE],
]);

export function isEpubjsImporter(importer: string | undefined): boolean {
  if (!importer) return false;
  const cleanImporter = importer.replace(/^\0/, '').split('?')[0]?.replace(/\\/g, '/') ?? '';
  if (!cleanImporter) return false;
  const normalized = cleanImporter.startsWith('/') ? cleanImporter : `/${cleanImporter}`;
  const marker = '/node_modules/';
  const lastNodeModules = normalized.lastIndexOf(marker);
  if (lastNodeModules === -1) return false;
  return normalized.slice(lastNodeModules + marker.length).startsWith('epubjs/');
}

export function resolveEpubjsStubId(source: string, importer: string | undefined): string | null {
  if (!isEpubjsImporter(importer)) return null;
  const cleanSource = source.split('?')[0]?.replace(/\\/g, '/') ?? '';
  return EPUBJS_STUB_SPECIFIERS.get(cleanSource) ?? null;
}

export function loadEpubjsStubModule(id: string): string | null {
  return EPUBJS_STUB_MODULES.get(id) ?? null;
}

export function epubjsBundleStubs(): Plugin {
  return {
    name: 'turnleaf-epubjs-bundle-stubs',
    apply: 'build',
    enforce: 'pre',
    resolveId(source, importer) {
      return resolveEpubjsStubId(source, importer);
    },
    load(id) {
      return loadEpubjsStubModule(id);
    },
  };
}
