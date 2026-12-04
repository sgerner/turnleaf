// @vitest-environment jsdom

import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';
import type { capSQLiteSet } from '@capacitor-community/sqlite';
import type { ConnectionStatus } from '@capacitor/network';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookRecord, ServerConfig } from '../database/database';
import type * as CapacitorCoreModule from '@capacitor/core';
import type * as ReachabilityModule from '../kavita/reachability';
import type * as SessionModule from '../reader/session';
import type * as ThemesModule from '../themes/themes';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: typeof DatabaseSyncType;
};
const { Blob: NodeBlob } = createRequire(import.meta.url)('node:buffer') as {
  Blob: typeof Blob;
};
if (typeof globalThis.Blob.prototype.stream !== 'function') {
  globalThis.Blob = NodeBlob;
}

import { crc32 } from 'node:zlib';

function buildStoredTenChapterEpub(): Buffer {
  const chapters = Array.from({ length: 10 }, (_, idx) => {
    const n = idx + 1;
    return {
      id: `ch${n}`,
      href: `text/chapter${n}.xhtml`,
      body: `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>Chapter ${n}</p><p>Second paragraph ${n}</p></body></html>`,
    };
  });
  const opf =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="pub-id">urn:uuid:lan-odyssey</dc:identifier><dc:title>LAN Odyssey</dc:title><dc:language>en</dc:language></metadata>' +
    `<manifest>${chapters.map((ch) => `<item id="${ch.id}" href="${ch.href}" media-type="application/xhtml+xml"/>`).join('')}</manifest>` +
    `<spine>${chapters.map((ch) => `<itemref idref="${ch.id}"/>`).join('')}</spine>` +
    '</package>';
  const containerXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
    '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>' +
    '</container>';
  const entries: Array<[string, Buffer]> = [
    ['mimetype', Buffer.from('application/epub+zip', 'utf8')],
    ['META-INF/container.xml', Buffer.from(containerXml, 'utf8')],
    ['OEBPS/content.opf', Buffer.from(opf, 'utf8')],
    ...chapters.map((ch): [string, Buffer] => [`OEBPS/${ch.href}`, Buffer.from(ch.body, 'utf8')]),
  ];
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const flags = name === 'mimetype' ? 0 : 0x0800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

const epubBytes = buildStoredTenChapterEpub();
const coverBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const harness = vi.hoisted(() => {
  type NetworkListener = (status: ConnectionStatus) => void;
  type AppStateListener = (state: { isActive: boolean }) => void;
  type TransferProgressListener = (event: {
    type: 'download';
    url: string;
    bytes: number;
    contentLength: number;
    lengthComputable: boolean;
  }) => void;

  const files = new Map<string, Uint8Array>();
  const secrets = new Map<string, string>();
  const networkListeners = new Set<NetworkListener>();
  const appStateListeners = new Set<AppStateListener>();
  const transferProgressListeners = new Set<TransferProgressListener>();

  return {
    files,
    secrets,
    networkListeners,
    appStateListeners,
    transferProgressListeners,
    networkStatus: { connected: false, connectionType: 'wifi' } as ConnectionStatus,
    databaseDir: '',
    databasePath: '',
    database: null as DatabaseSyncType | null,
    isOpen: false,
    createAdapter: null as (() => unknown) | null,
    clockOffsetMs: 0,
    useRealReader: false,
    readerSessionOpenCalls: [] as Array<{
      initialCfi: string | null;
      initialXpath: string | null;
      initialPercentage: number | null;
    }>,
    displayServerLocationCalls: [] as string[],
    displayServerPercentageCalls: [] as number[],
    hasPendingUserNavigation: false,
    onReaderRelocated: null as
      | ((
          location: SessionModule.ReaderLocation,
          origin: SessionModule.ReaderLocationOrigin,
        ) => void)
      | null,
    readerProps: null as {
      bookId: string;
      title: string;
      onBack: () => void;
      onRelocated: (location: {
        cfi: string;
        xpath: string | null;
        percentage: number;
        spineIndex: number;
      }) => void;
      onSyncLatest?: ((manual: boolean) => Promise<unknown>) | undefined;
    } | null,
    emitNetworkChange(status: ConnectionStatus) {
      this.networkStatus = status;
      for (const listener of networkListeners) listener(status);
    },
    emitAppState(isActive: boolean) {
      for (const listener of appStateListeners) listener({ isActive });
    },
  };
});

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function stripFileUri(uri: string): string {
  return uri.startsWith('file://') ? uri.slice('file://'.length) : uri;
}

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCoreModule>();
  return {
    ...actual,
    registerPlugin: vi.fn(() => ({
      setEnabled: vi.fn(async () => undefined),
      hide: vi.fn(async () => undefined),
      show: vi.fn(async () => undefined),
      addListener: vi.fn(async () => ({ remove: async () => undefined })),
    })),
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      convertFileSrc: (uri: string) => `web://${uri}`,
    },
    CapacitorHttp: {
      request: vi.fn(
        async (options: {
          url: string;
          method?: string;
          headers?: Record<string, string>;
          data?: unknown;
        }) => {
          const init: RequestInit = {
            method: options.method ?? 'GET',
            redirect: 'manual',
          };
          if (options.headers) init.headers = options.headers;
          if (options.data !== undefined) init.body = JSON.stringify(options.data);
          const response = await fetch(options.url, init);
          const headers: Record<string, string> = {};
          response.headers.forEach((value, key) => {
            headers[key] = value;
          });
          const text = await response.text();
          return {
            status: response.status,
            headers,
            url: options.url,
            data: text,
          };
        },
      ),
      get: vi.fn(async (options: { url: string; headers?: Record<string, string> }) => {
        const init: RequestInit = { redirect: 'manual' };
        if (options.headers) init.headers = options.headers;
        const response = await fetch(options.url, init);
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          headers[key] = value;
        });
        const bytes = new Uint8Array(await response.arrayBuffer());
        return {
          status: response.status,
          headers,
          url: options.url,
          data: toBase64(bytes),
        };
      }),
    },
  };
});

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({ ...harness.networkStatus })),
    addListener: vi.fn(async (eventName: string, listener: (status: ConnectionStatus) => void) => {
      if (eventName === 'networkStatusChange') harness.networkListeners.add(listener);
      return {
        remove: async () => {
          harness.networkListeners.delete(listener);
        },
      };
    }),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (eventName: string, listener: (payload: never) => void) => {
      if (eventName === 'appStateChange') {
        harness.appStateListeners.add(
          listener as unknown as (state: { isActive: boolean }) => void,
        );
      }
      return {
        remove: async () => {
          harness.appStateListeners.delete(
            listener as unknown as (state: { isActive: boolean }) => void,
          );
        },
      };
    }),
    exitApp: vi.fn(async () => undefined),
  },
}));

vi.mock('@aparajita/capacitor-secure-storage', () => ({
  SecureStorage: {
    setKeyPrefix: vi.fn(async () => undefined),
    setSynchronize: vi.fn(async () => undefined),
    set: vi.fn(async (key: string, value: string) => {
      harness.secrets.set(key, value);
    }),
    get: vi.fn(async (key: string) => harness.secrets.get(key) ?? null),
    remove: vi.fn(async (key: string) => {
      harness.secrets.delete(key);
    }),
  },
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Filesystem: {
    stat: vi.fn(async ({ path }: { path: string }) => {
      const content = harness.files.get(path);
      if (content) {
        return {
          type: 'file',
          size: content.byteLength,
          name: path.split('/').pop() ?? path,
          mtime: 0,
          uri: `file://${path}`,
        };
      }
      const prefix = `${path.replace(/\/+$/, '')}/`;
      if ([...harness.files.keys()].some((existing) => existing.startsWith(prefix))) {
        return {
          type: 'directory',
          size: 0,
          name: path,
          mtime: 0,
          uri: `file://${path}`,
        };
      }
      throw { code: 'OS-PLUG-FILE-0008' };
    }),
    mkdir: vi.fn(async () => undefined),
    readdir: vi.fn(async ({ path }: { path: string }) => {
      const prefix = `${path.replace(/\/+$/, '')}/`;
      const entries = [...harness.files.keys()]
        .filter((filePath) => filePath.startsWith(prefix))
        .map((filePath) => ({
          name: filePath.slice(prefix.length),
          type: 'file' as const,
          size: harness.files.get(filePath)?.byteLength ?? 0,
          mtime: 0,
          uri: `file://${filePath}`,
        }));
      return { files: entries };
    }),
    getUri: vi.fn(async ({ path }: { path: string }) => ({ uri: `file://${path}` })),
    readFile: vi.fn(
      async ({
        path,
        offset = 0,
        length = -1,
      }: {
        path: string;
        offset?: number;
        length?: number;
      }) => {
        const content = harness.files.get(path);
        if (!content) throw { code: 'OS-PLUG-FILE-0008' };
        const slice = content.slice(offset, length > 0 ? offset + length : undefined);
        return { data: toBase64(slice) };
      },
    ),
    writeFile: vi.fn(async ({ path, data }: { path: string; data: string }) => {
      harness.files.set(path, fromBase64(data));
      return { uri: `file://${path}` };
    }),
    rename: vi.fn(async ({ from, to }: { from: string; to: string }) => {
      const existing = harness.files.get(from);
      if (!existing) throw { code: 'OS-PLUG-FILE-0008' };
      harness.files.set(to, existing);
      harness.files.delete(from);
    }),
    deleteFile: vi.fn(async ({ path }: { path: string }) => {
      if (!harness.files.delete(path)) throw { code: 'OS-PLUG-FILE-0008' };
    }),
    rmdir: vi.fn(async ({ path }: { path: string }) => {
      const prefix = `${path.replace(/\/+$/, '')}/`;
      for (const existing of [...harness.files.keys()]) {
        if (existing.startsWith(prefix)) harness.files.delete(existing);
      }
    }),
  },
}));

vi.mock('../native/private-transfer', () => ({
  AppPrivateTransfer: {
    addListener: vi.fn(
      async (
        eventName: string,
        listener: (event: {
          type: 'download';
          url: string;
          bytes: number;
          contentLength: number;
          lengthComputable: boolean;
        }) => void,
      ) => {
        if (eventName === 'progress') harness.transferProgressListeners.add(listener);
        return {
          remove: async () => {
            harness.transferProgressListeners.delete(listener);
          },
        };
      },
    ),
    downloadFile: vi.fn(
      async ({
        url,
        path,
        headers,
      }: {
        url: string;
        path: string;
        headers?: Record<string, string>;
      }) => {
        let response: Response;
        try {
          const init: RequestInit = {};
          if (headers) init.headers = headers;
          response = await fetch(url, init);
        } catch {
          throw { code: 'OS-PLUG-FLTR-0008' };
        }
        if (!response.ok) {
          throw {
            code: 'OS-PLUG-FLTR-0010',
            data: { httpStatus: response.status },
          };
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        harness.files.set(stripFileUri(path), bytes);
        return { path };
      },
    ),
    cancelTransfer: vi.fn(async () => undefined),
    exportMarkdown: vi.fn(),
  },
}));

vi.mock('@capacitor/file-transfer', () => ({
  FileTransfer: {
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
    downloadFile: vi.fn(),
  },
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    deleteDatabase: async () => {
      if (harness.database) harness.database.close();
      harness.database = null;
      harness.isOpen = false;
      if (harness.databasePath) rmSync(harness.databasePath, { force: true });
    },
  },
  SQLiteConnection: class {
    async checkConnectionsConsistency(): Promise<{ result: boolean }> {
      return { result: true };
    }

    async isConnection(): Promise<{ result: boolean }> {
      return { result: harness.isOpen };
    }

    async closeConnection(): Promise<void> {
      if (harness.database) harness.database.close();
      harness.database = null;
      harness.isOpen = false;
    }

    async retrieveConnection(): Promise<unknown> {
      return harness.createAdapter?.();
    }

    async createConnection(): Promise<unknown> {
      return harness.createAdapter?.();
    }
  },
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    loadTheme: vi.fn(async () => true),
  };
});

vi.mock('../kavita/reachability', async (importOriginal) => {
  const actual = await importOriginal<typeof ReachabilityModule>();
  return {
    ...actual,
    readMonotonicTimeMs: () => actual.readMonotonicTimeMs() + harness.clockOffsetMs,
  };
});

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: class MockReaderSession {
      open = vi.fn(async (...args: Parameters<SessionModule.ReaderSession['open']>) => {
        const [containerEl, initialCfi, initialXpath, initialPercentage, , onRelocated] = args;
        const frame = document.createElement('iframe');
        containerEl.replaceChildren(frame);
        harness.readerSessionOpenCalls.push({
          initialCfi,
          initialXpath,
          initialPercentage,
        });
        harness.onReaderRelocated = onRelocated;
      });
      next = vi.fn(async () => undefined);
      previous = vi.fn(async () => undefined);
      flushPendingNavigation = vi.fn();
      hasPendingUserNavigation = () => harness.hasPendingUserNavigation;
      readingDirection = () => 'ltr' as const;
      tableOfContents = () => [];
      spineHrefs = () => [];
      getVisiblePassages = () => [];
      clearTextSelection = vi.fn();
      updateHighlights = vi.fn();
      display = vi.fn(async () => undefined);
      displayCfi = vi.fn(async () => true);
      displayServerLocation = vi.fn(async (xpath: string) => {
        harness.displayServerLocationCalls.push(xpath);
        return true;
      });
      displayServerPercentage = vi.fn(async (pct: number) => {
        harness.displayServerPercentageCalls.push(pct);
        return true;
      });
      applyAppearance = vi.fn();
      resize = vi.fn();
      search = vi.fn(async () => []);
      stepSearch = vi.fn(async () => ({
        match: null,
        wrapped: false,
        chapterMatchIndex: -1,
        chapterMatchCount: 0,
        scannedChapters: 0,
        totalChapters: 0,
      }));
      streamSearch = vi.fn(async () => ({
        results: [],
        scannedChapters: 0,
        totalChapters: 0,
        truncated: false,
        limit: 1000,
      }));
      setSearchHighlight = vi.fn();
      destroy = vi.fn(() => {
        harness.onReaderRelocated = null;
      });
    },
  };
});

vi.mock('./Reader.svelte', async (importOriginal) => {
  const actual = await importOriginal<{
    default: (anchor: Comment, props: unknown) => unknown;
  }>();
  interface MockReaderProps {
    bookId: string;
    title: string;
    onBack: () => void;
    onRelocated: (location: {
      cfi: string;
      xpath: string | null;
      percentage: number;
      spineIndex: number;
    }) => void;
    onSyncLatest?: ((manual: boolean) => Promise<unknown>) | undefined;
  }
  const { createRawSnippet } = await import('svelte');
  const snippet = createRawSnippet((props: () => MockReaderProps) => ({
    render: () => `<section data-testid="mock-reader"><h1>${props().title}</h1></section>`,
    setup: (element) => {
      harness.readerProps = props();
      const backButton = document.createElement('button');
      backButton.type = 'button';
      backButton.setAttribute('aria-label', 'Back to library');
      backButton.addEventListener('click', () => props().onBack());

      const syncButton = document.createElement('button');
      syncButton.type = 'button';
      syncButton.setAttribute('aria-label', 'Sync latest reading position');
      syncButton.disabled = !props().onSyncLatest;
      syncButton.addEventListener('click', () => {
        void props().onSyncLatest?.(true);
      });

      element.append(backButton, syncButton);
      return () => {
        if (harness.readerProps === props()) harness.readerProps = null;
      };
    },
  }));
  const renderSnippet = snippet as unknown as (
    anchor: Comment,
    getProps: () => MockReaderProps,
  ) => void;
  return {
    default: function MockReader(anchor: Comment, props: MockReaderProps) {
      if (harness.useRealReader) {
        harness.readerProps = props;
        return actual.default(anchor, props);
      }
      return renderSnippet(anchor, () => props);
    },
  };
});

harness.createAdapter = () => ({
  async isDBOpen(): Promise<{ result: boolean }> {
    return { result: harness.isOpen };
  },
  async open(): Promise<void> {
    if (!harness.database) harness.database = new DatabaseSync(harness.databasePath);
    harness.isOpen = true;
  },
  async close(): Promise<void> {
    if (harness.database) harness.database.close();
    harness.database = null;
    harness.isOpen = false;
  },
  async getVersion(): Promise<{ version: number }> {
    const row = harness.database?.prepare('PRAGMA user_version').get() as
      { user_version?: number } | undefined;
    return { version: Number(row?.user_version ?? 0) };
  },
  async execute(statements: string, transaction = true): Promise<{ changes: { changes: number } }> {
    const database = harness.database;
    if (!database) throw new Error('database is not open');
    if (!transaction) {
      database.exec(statements);
      return { changes: { changes: 0 } };
    }
    const parts = statements
      .split(';\n')
      .map((statement) => statement.trim())
      .filter(Boolean)
      .map((statement) => (statement.endsWith(';') ? statement : `${statement};`));
    database.exec('BEGIN');
    try {
      for (const part of parts) {
        database.exec(part);
      }
      database.exec('COMMIT');
      return { changes: { changes: 0 } };
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  },
  async run(statement: string, values: unknown[] = []): Promise<{ changes: { changes: number } }> {
    const result = harness.database?.prepare(statement).run(...(values as SQLInputValue[]));
    return { changes: { changes: Number(result?.changes ?? 0) } };
  },
  async query(
    statement: string,
    values: unknown[] = [],
  ): Promise<{ values: Record<string, unknown>[] }> {
    const rows = harness.database?.prepare(statement).all(...(values as SQLInputValue[])) as
      Record<string, unknown>[] | undefined;
    return { values: rows ?? [] };
  },
  async executeSet(
    tasks: capSQLiteSet[],
    transaction = true,
  ): Promise<{ changes: { changes: number } }> {
    const database = harness.database;
    if (!database) throw new Error('database is not open');
    if (transaction) database.exec('BEGIN');
    try {
      for (const task of tasks) {
        if (!task.statement || !Array.isArray(task.values)) {
          throw new Error('ExecuteSet: Must provide a set as Array of {statement,values}');
        }
        database.prepare(task.statement).run(...(task.values as SQLInputValue[]));
      }
      if (transaction) database.exec('COMMIT');
      return { changes: { changes: tasks.length } };
    } catch (error) {
      if (transaction) database.exec('ROLLBACK');
      throw error;
    }
  },
});

interface RecordedRequest {
  method: string;
  path: string;
  apiKey: string | undefined;
}

interface KavitaFixture {
  baseUrl: string;
  requests: RecordedRequest[];
  uploads: Array<{
    libraryId?: number;
    seriesId?: number;
    volumeId?: number;
    chapterId: number;
    pageNum: number;
    bookScrollId?: string;
  }>;
  setAllowedKey(nextKey: string): void;
  setDropConnections(drop: boolean): void;
  setStallGetProgressMs(ms: number): void;
  close(): Promise<void>;
}

async function startKavitaFixture(
  initialKey = 'lan-key-1',
  options: { seriesCount?: number } = {},
): Promise<KavitaFixture> {
  const seriesCount = options.seriesCount ?? 2;
  let allowedKey = initialKey;
  let dropConnections = false;
  let stallGetProgressMs = 0;
  const requests: RecordedRequest[] = [];
  const uploads: Array<{
    libraryId?: number;
    seriesId?: number;
    volumeId?: number;
    chapterId: number;
    pageNum: number;
    bookScrollId?: string;
  }> = [];

  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const apiKeyHeader = request.headers['x-api-key'];
    const apiKey = Array.isArray(apiKeyHeader) ? apiKeyHeader[0] : apiKeyHeader;
    requests.push({
      method: request.method ?? 'GET',
      path: url.pathname,
      apiKey,
    });

    if (dropConnections) {
      request.socket.destroy();
      return;
    }

    if (apiKey !== allowedKey) {
      response.writeHead(401, { 'Content-Type': 'application/json' }).end('{}');
      return;
    }

    const pagesRead = uploads.at(-1)?.pageNum ?? 0;

    switch (url.pathname) {
      case '/api/Health':
        response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ version: '0.8.4' }));
        return;
      case '/api/Library/libraries':
        response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify([{ id: 1, name: 'Home LAN Books', type: 2 }]));
        return;
      case '/api/Account/refresh-account':
        response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ id: 1, username: 'reader' }));
        return;
      case '/api/Series/v2':
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify(
            Array.from({ length: seriesCount }, (_, index) => {
              const id = index + 1;
              const name = id === 1 ? 'LAN Odyssey' : id === 2 ? 'Second Shelf' : `Volume ${id}`;
              return {
                id,
                libraryId: 1,
                name,
                format: 3,
                pages: id === 1 ? 10 : 12,
                pagesRead: id === 1 ? pagesRead : 0,
              };
            }),
          ),
        );
        return;
      case '/api/Series/series-detail': {
        const seriesId = Number(url.searchParams.get('seriesId') ?? '1');
        const chapterId = seriesId * 101;
        const bookTitle =
          seriesId === 1 ? 'LAN Odyssey' : seriesId === 2 ? 'Second Shelf' : `Volume ${seriesId}`;
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            volumes: [
              {
                id: seriesId * 10,
                chapters: [
                  {
                    id: chapterId,
                    volumeId: seriesId * 10,
                    title: bookTitle,
                    titleName: bookTitle,
                    pages: seriesId === 1 ? 10 : 12,
                    pagesRead: seriesId === 1 ? pagesRead : 0,
                    format: 3,
                    files: [
                      {
                        id: chapterId,
                        format: 3,
                        extension: '.epub',
                        bytes: epubBytes.byteLength,
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        );
        return;
      }
      case '/api/Image/chapter-cover':
      case '/api/Image/volume-cover':
      case '/api/Image/series-cover':
        response
          .writeHead(200, {
            'Content-Type': 'image/png',
            'Content-Length': coverBytes.byteLength,
          })
          .end(coverBytes);
        return;
      case '/api/Download/chapter':
        response
          .writeHead(200, {
            'Content-Type': 'application/epub+zip',
            'Content-Length': epubBytes.byteLength,
          })
          .end(epubBytes);
        return;
      case '/api/Reader/get-progress':
        if (stallGetProgressMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, stallGetProgressMs));
        }
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify(
            uploads.at(-1) ?? {
              libraryId: 1,
              seriesId: 1,
              volumeId: 10,
              chapterId: 101,
              pageNum: 0,
            },
          ),
        );
        return;
      case '/api/Reader/progress': {
        let body = '';
        for await (const chunk of request) body += chunk;
        uploads.push(
          JSON.parse(body) as { chapterId: number; pageNum: number; bookScrollId?: string },
        );
        response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
        return;
      }
      default:
        response.writeHead(404).end();
    }
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    uploads,
    setAllowedKey(nextKey: string) {
      allowedKey = nextKey;
    },
    setDropConnections(drop: boolean) {
      dropConnections = drop;
    },
    setStallGetProgressMs(ms: number) {
      stallGetProgressMs = ms;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function waitForCondition(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const queueDump = harness.database
    ? JSON.stringify(harness.database.prepare('SELECT * FROM sync_queue').all())
    : 'closed';
  throw new Error(
    `Timed out waiting for condition: ${check.toString()} | queue=${queueDump} | DOM=${container?.textContent?.slice(0, 200)} | requests=${JSON.stringify(fixture?.requests)}`,
  );
}

function setInputValue(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let fixture: KavitaFixture | null = null;
let mountedComponent: Record<string, unknown> | null = null;
let container: HTMLDivElement | null = null;

beforeEach(async () => {
  harness.files.clear();
  harness.secrets.clear();
  harness.networkListeners.clear();
  harness.appStateListeners.clear();
  harness.transferProgressListeners.clear();
  harness.clockOffsetMs = 0;
  harness.useRealReader = false;
  harness.readerSessionOpenCalls.length = 0;
  harness.displayServerLocationCalls.length = 0;
  harness.displayServerPercentageCalls.length = 0;
  harness.hasPendingUserNavigation = false;
  harness.onReaderRelocated = null;
  harness.readerProps = null;
  harness.networkStatus = { connected: false, connectionType: 'wifi' };
  harness.databaseDir = mkdtempSync(join(tmpdir(), 'turnleaf-lan-test-'));
  harness.databasePath = join(harness.databaseDir, 'turnleaf.sqlite');
  harness.database = null;
  harness.isOpen = false;
  const [{ resetLocalDatabase }, { resetNativeNetworkTracker }] = await Promise.all([
    import('../database/database'),
    import('../native/network'),
  ]);
  resetNativeNetworkTracker();
  await resetLocalDatabase();
  if (!Element.prototype.animate) {
    Element.prototype.animate = () => {
      const animation = {
        cancel: () => undefined,
        finish: () => undefined,
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
      };
      queueMicrotask(() => animation.onfinish?.(new Event('finish') as AnimationPlaybackEvent));
      return animation as unknown as Animation;
    };
  }
  document.body.innerHTML = '';
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(async () => {
  if (mountedComponent) {
    await unmount(mountedComponent);
    mountedComponent = null;
  }
  if (fixture) {
    await fixture.close();
    fixture = null;
  }
  if (harness.database) {
    harness.database.close();
    harness.database = null;
  }
  harness.isOpen = false;
  if (harness.databaseDir) {
    rmSync(harness.databaseDir, { recursive: true, force: true });
  }
});

describe('LAN transport and Kavita reachability component journeys', () => {
  it('completes HTTP onboarding and Library catalog load, cover caching, download/open check, key update, and sync on unvalidated Wi-Fi', async () => {
    fixture = await startKavitaFixture('lan-key-1');
    harness.networkStatus = { connected: false, connectionType: 'wifi' };

    const [{ default: Onboarding }, { default: Library }] = await Promise.all([
      import('./Onboarding.svelte'),
      import('./Library.svelte'),
    ]);

    let connectedServer: ServerConfig | null = null;
    let connectedKey = '';

    mountedComponent = mount(Onboarding, {
      target: container!,
      props: {
        onConnected(server, key) {
          connectedServer = server;
          connectedKey = key;
        },
      },
    });
    flushSync();

    const urlInput = container!.querySelector<HTMLInputElement>('input[type="url"]')!;
    const keyInput = container!.querySelector<HTMLInputElement>('#kavita-auth-key')!;
    setInputValue(urlInput, fixture.baseUrl);
    setInputValue(keyInput, 'lan-key-1');
    flushSync();

    // Plain HTTP requires explicit user confirmation.
    const submitButton = container!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    submitButton.click();
    await waitForCondition(() =>
      Boolean(container!.textContent?.includes('unencrypted HTTP connection')),
    );

    const allowHttpCheckbox = container!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    allowHttpCheckbox.click();
    flushSync();
    submitButton.click();

    await waitForCondition(() => connectedServer !== null);
    expect(connectedKey).toBe('lan-key-1');
    expect(fixture.requests.map((item) => item.path)).toEqual(
      expect.arrayContaining(['/api/Library/libraries', '/api/Health']),
    );

    await unmount(mountedComponent);
    mountedComponent = null;
    container!.innerHTML = '';

    let latestApiKey = connectedKey;
    mountedComponent = mount(Library, {
      target: container!,
      props: {
        server: connectedServer!,
        apiKey: latestApiKey,
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: (next) => {
          latestApiKey = next;
        },
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    // Catalog loads and covers cache when connected === false on Wi-Fi.
    await waitForCondition(() => Boolean(container!.textContent?.includes('LAN Odyssey')));
    expect(container!.textContent).not.toContain('No network connection');

    await waitForCondition(() => harness.files.has('covers/primary/s1-v10-c101.img'));
    await waitForCondition(() =>
      Boolean(container!.querySelector('img[src*="covers/primary/s1-v10-c101.img"]')),
    );

    // Download EPUB and open book, verifying remote open-progress check runs on unvalidated Wi-Fi.
    const openBookButton = container!.querySelector<HTMLButtonElement>('[data-book-open]')!;
    openBookButton.click();

    await waitForCondition(() => harness.readerProps !== null);
    expect(
      [...harness.files.keys()].some((path) =>
        /^books\/primary-1-101\.dl-[a-z0-9-]+\.epub$/i.test(path),
      ),
    ).toBe(true);
    expect(fixture.requests.some((item) => item.path === '/api/Reader/get-progress')).toBe(true);

    // Relocate inside Reader and verify automatic sync uploads over unvalidated Wi-Fi.
    harness.readerProps!.onRelocated({
      cfi: 'epubcfi(/6/4!/4/2:0)',
      xpath: '/body/DocFragment[5]/body/p[1]',
      percentage: 0.5,
      spineIndex: 4,
    });

    await waitForCondition(() => fixture!.uploads.length === 1);
    expect(fixture.uploads[0]).toMatchObject({
      chapterId: 101,
      pageNum: 5,
      bookScrollId: '/body/DocFragment[5]/body/p[1]',
    });

    // Queue another reading relocation and rotate API key on server so background sync waits for key update.
    fixture.setAllowedKey('lan-key-2');
    harness.readerProps!.onRelocated({
      cfi: 'epubcfi(/6/4!/4/4:0)',
      xpath: '/body/DocFragment[8]/body/p[2]',
      percentage: 0.8,
      spineIndex: 7,
    });
    await waitForCondition(() =>
      fixture!.requests.some(
        (item) => item.path === '/api/Reader/progress' && item.apiKey === 'lan-key-1',
      ),
    );

    // Exit Reader, open Settings, replace API key, and verify catalog refresh + progress flush use the new key on LAN Wi-Fi.
    container!.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    await waitForCondition(() => Boolean(container!.querySelector('[aria-label="Open settings"]')));

    container!.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await waitForCondition(() =>
      Boolean(container!.querySelector<HTMLInputElement>('#replacement-api-key')),
    );

    const replacementInput = container!.querySelector<HTMLInputElement>('#replacement-api-key')!;
    setInputValue(replacementInput, 'lan-key-2');
    flushSync();

    const keyForm = replacementInput.closest('form')!;
    keyForm.requestSubmit();

    await waitForCondition(
      () =>
        fixture!.uploads.some((upload) => upload.pageNum === 8) &&
        fixture!.requests.some(
          (item) => item.path === '/api/Series/v2' && item.apiKey === 'lan-key-2',
        ),
    );
    expect(latestApiKey).toBe('lan-key-2');
    expect(
      Boolean(container!.querySelector('[aria-label*="downloaded for offline reading"]')),
    ).toBe(true);
    expect(
      fixture.requests.some(
        (item) => item.path === '/api/Series/v2' && item.apiKey === 'lan-key-2',
      ),
    ).toBe(true);
    expect(
      fixture.requests.some(
        (item) => item.path === '/api/Reader/progress' && item.apiKey === 'lan-key-2',
      ),
    ).toBe(true);
  }, 15_000);

  it('sends zero requests and disables network controls when connectionType is none, then syncs on unvalidated Wi-Fi reconnect', async () => {
    fixture = await startKavitaFixture('lan-key-1');
    const database = await import('../database/database');
    const { saveApiKey } = await import('../native/credentials');
    const { default: Library } = await import('./Library.svelte');

    const server = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: fixture.baseUrl,
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    await saveApiKey(server.credentialRef, 'lan-key-1');
    await database.saveServer(server);

    const downloadedBook: BookRecord = {
      id: 'primary:1:101',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 101,
      title: 'LAN Odyssey',
      author: 'Author One',
      series: 'LAN Odyssey',
      descriptionHtml: null,
      format: 'epub',
      pages: 10,
      pagesRead: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: '2026-01-02T00:00:00.000Z',
      downloadPath: 'books/primary-1-101.epub',
      downloadStatus: 'available',
      fileSize: epubBytes.byteLength,
    };
    const remoteOnlyBook: BookRecord = {
      id: 'primary:2:202',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 2,
      volumeId: 20,
      chapterId: 202,
      title: 'Second Shelf',
      author: 'Author Two',
      series: 'Second Shelf',
      descriptionHtml: null,
      format: 'epub',
      pages: 12,
      pagesRead: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };

    harness.files.set('books/primary-1-101.epub', epubBytes);
    await database.reconcileBooks('primary', [downloadedBook, remoteOnlyBook], {
      snapshotStartedAt: '2026-01-01T00:00:00.000Z',
    });
    await database.markDownloaded(
      downloadedBook.id,
      'books/primary-1-101.epub',
      epubBytes.byteLength,
    );
    await database.saveLocalProgress(
      downloadedBook,
      'epubcfi(/6/4!/4/2:0)',
      '/body/DocFragment[5]/body/p[1]',
      0.5,
      4,
    );

    harness.networkStatus = { connected: false, connectionType: 'none' };
    fixture.requests.length = 0;

    mountedComponent = mount(Library, {
      target: container!,
      props: {
        server,
        apiKey: 'lan-key-1',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await waitForCondition(() => Boolean(container!.textContent?.includes('LAN Odyssey')));
    expect(container!.textContent).toContain('No network connection. Showing your saved library.');

    const headerRefresh = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh library"]',
    )!;
    expect(headerRefresh.disabled).toBe(true);

    await waitForCondition(() =>
      Boolean(
        Array.from(container!.querySelectorAll('button')).find((button) =>
          button.textContent?.includes('Retry sync'),
        ),
      ),
    );
    const retrySyncButton = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Retry sync'))!;
    expect(retrySyncButton.disabled).toBe(true);

    // Undownloaded book open control is disabled while disconnected.
    const undownloadedOpen = container!.querySelector<HTMLButtonElement>(
      '[data-book-id="primary:2:202"] [data-book-open]',
    )!;
    expect(undownloadedOpen.disabled).toBe(true);

    // Downloaded book opens offline with zero network calls and Reader sync disabled.
    const downloadedOpen = container!.querySelector<HTMLButtonElement>(
      '[data-book-id="primary:1:101"] [data-book-open]',
    )!;
    expect(downloadedOpen.disabled).toBe(false);
    downloadedOpen.click();

    await waitForCondition(() => harness.readerProps !== null);
    const readerSyncButton = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Sync latest reading position"]',
    )!;
    expect(readerSyncButton.disabled).toBe(true);
    expect(fixture.requests).toHaveLength(0);

    // Return to library, reconnect to unvalidated Wi-Fi, and verify automatic catalog refresh + progress upload.
    container!.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    await waitForCondition(() => harness.readerProps === null);
    expect(fixture.requests).toHaveLength(0);

    harness.emitNetworkChange({ connected: false, connectionType: 'wifi' });

    await waitForCondition(
      () =>
        fixture!.uploads.length === 1 &&
        fixture!.requests.some((item) => item.path === '/api/Series/v2'),
    );
    expect(fixture.uploads[0]).toMatchObject({
      chapterId: 101,
      pageNum: 5,
      bookScrollId: '/body/DocFragment[5]/body/p[1]',
    });
    expect(fixture.requests.some((item) => item.path === '/api/Series/v2')).toBe(true);
    await waitForCondition(() => harness.files.has('covers/primary/s1-v10-c101.img'));
  });

  it('pauses background cover, open-check, and sync calls while Kavita is unreachable and recovers on manual retry', async () => {
    fixture = await startKavitaFixture('lan-key-1');
    const database = await import('../database/database');
    const { saveApiKey } = await import('../native/credentials');
    const { default: Library } = await import('./Library.svelte');

    const server = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: fixture.baseUrl,
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    await saveApiKey(server.credentialRef, 'lan-key-1');
    await database.saveServer(server);
    await database.setPreference('syncFurthest', 'true');

    const downloadedBook: BookRecord = {
      id: 'primary:1:101',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 101,
      title: 'LAN Odyssey',
      author: 'Author One',
      series: 'LAN Odyssey',
      descriptionHtml: null,
      format: 'epub',
      pages: 10,
      pagesRead: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: '2026-01-02T00:00:00.000Z',
      downloadPath: 'books/primary-1-101.epub',
      downloadStatus: 'available',
      fileSize: epubBytes.byteLength,
    };
    harness.files.set('books/primary-1-101.epub', epubBytes);
    await database.reconcileBooks('primary', [downloadedBook], {
      snapshotStartedAt: '2026-01-01T00:00:00.000Z',
    });
    await database.markDownloaded(
      downloadedBook.id,
      'books/primary-1-101.epub',
      epubBytes.byteLength,
    );
    await database.saveLocalProgress(
      downloadedBook,
      'epubcfi(/6/4!/4/2:0)',
      '/body/DocFragment[2]/body/p[1]',
      0.5,
      1,
    );

    // Simulate mobile data away from home LAN server: transport is active, but Kavita is unreachable.
    harness.networkStatus = { connected: true, connectionType: 'cellular' };
    fixture.setDropConnections(true);
    fixture.requests.length = 0;

    mountedComponent = mount(Library, {
      target: container!,
      props: {
        server,
        apiKey: 'lan-key-1',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await waitForCondition(
      () =>
        Boolean(container!.textContent?.includes('Kavita could not be reached')) &&
        Boolean(container!.textContent?.includes('failed and remains queued')),
    );

    // Concurrent initial catalog probe (/api/Library/libraries) and queued progress upload (/api/Reader/progress)
    // run once on mount (#314), with 0 cover requests while initialRefreshPending / kavitaUnreachable hold.
    expect([...fixture.requests.map((item) => item.path)].sort()).toEqual([
      '/api/Library/libraries',
      '/api/Reader/progress',
    ]);
    const startupRequestCount = fixture.requests.length;

    // Duplicate cellular status events and app backgrounding must not trigger background retries.
    harness.emitNetworkChange({ connected: true, connectionType: 'cellular' });
    harness.emitAppState(false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.requests).toHaveLength(startupRequestCount);

    // Opening a downloaded book while Kavita is unreachable skips remote progress checks immediately.
    container!
      .querySelector<HTMLButtonElement>('[data-book-id="primary:1:101"] [data-book-open]')!
      .click();
    await waitForCondition(() => harness.readerProps !== null);
    expect(fixture.requests).toHaveLength(startupRequestCount);

    // Background Reader sync is suppressed while Kavita is unreachable, while manual sync stays enabled.
    expect(harness.readerProps!.onSyncLatest).toBeTypeOf('function');
    await expect(harness.readerProps!.onSyncLatest!(false)).resolves.toBeNull();
    expect(fixture.requests).toHaveLength(startupRequestCount);

    container!.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    await waitForCondition(() => harness.readerProps === null);

    // Manual controls stay enabled on active transports and clear unreachable state on success.
    const headerRefresh = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh library"]',
    )!;
    const retrySyncButton = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Retry sync'))!;
    expect(headerRefresh.disabled).toBe(false);
    expect(retrySyncButton.disabled).toBe(false);

    fixture.setDropConnections(false);
    retrySyncButton.click();

    await waitForCondition(() => fixture!.uploads.length === 1);
    await waitForCondition(() => harness.files.has('covers/primary/s1-v10-c101.img'));
  });

  it('preserves the Open offline action while a remote open-progress check is in flight', async () => {
    fixture = await startKavitaFixture('lan-key-1');
    harness.networkStatus = { connected: false, connectionType: 'wifi' };

    const database = await import('../database/database');
    const { saveApiKey } = await import('../native/credentials');
    const { default: Library } = await import('./Library.svelte');

    const server = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: fixture.baseUrl,
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    await saveApiKey(server.credentialRef, 'lan-key-1');
    await database.saveServer(server);
    harness.files.set('books/primary-1-101.epub', epubBytes);

    mountedComponent = mount(Library, {
      target: container!,
      props: {
        server,
        apiKey: 'lan-key-1',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await waitForCondition(() => Boolean(container!.textContent?.includes('LAN Odyssey')));
    await database.markDownloaded(
      'primary:1:101',
      'books/primary-1-101.epub',
      epubBytes.byteLength,
    );
    container!.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')!.click();
    await waitForCondition(() =>
      Boolean(container!.querySelector('[aria-label*="downloaded for offline reading"]')),
    );

    fixture.setStallGetProgressMs(2_500);
    container!
      .querySelector<HTMLButtonElement>('[data-book-id="primary:1:101"] [data-book-open]')!
      .click();

    await waitForCondition(() =>
      Boolean(
        Array.from(container!.querySelectorAll('button')).find((button) =>
          button.textContent?.includes('Open offline'),
        ),
      ),
    );
    const openOfflineButton = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Open offline'))!;
    openOfflineButton.click();

    await waitForCondition(() => harness.readerProps !== null);
  });

  it('blocks stale reconnect events and mid-refresh Series/v2 requests when native status drops to none', async () => {
    fixture = await startKavitaFixture('lan-key-1');
    harness.networkStatus = { connected: true, connectionType: 'wifi' };

    const database = await import('../database/database');
    const { Network } = await import('@capacitor/network');
    const { saveApiKey } = await import('../native/credentials');
    const { default: Library } = await import('./Library.svelte');

    const server: ServerConfig = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: fixture.baseUrl,
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    await saveApiKey(server.credentialRef, 'lan-key-1');
    await database.saveServer(server);

    mountedComponent = mount(Library, {
      target: container!,
      props: {
        server,
        apiKey: 'lan-key-1',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await waitForCondition(
      () =>
        !container!.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')!
          .disabled &&
        Boolean(container!.querySelector('img[src*="covers/primary/s1-v10-c101.img"]')) &&
        Boolean(container!.querySelector('img[src*="covers/primary/s2-v20-c202.img"]')),
      2_000,
    );
    fixture.requests.length = 0;

    // 1. Simulate Wi-Fi + cellular teardown: OS getStatus() already reports 'none',
    // while a queued cellular networkStatusChange arrives late from the native bridge.
    harness.emitNetworkChange({ connected: false, connectionType: 'none' });
    harness.networkStatus = { connected: false, connectionType: 'none' };
    for (const listener of harness.networkListeners) {
      listener({ connected: false, connectionType: 'cellular' });
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.requests).toHaveLength(0);
    expect(container!.textContent).toContain('No network connection');

    // 2. Reconnect cleanly, then simulate native status dropping to 'none' between
    // refreshCatalog's initial admission check and KavitaClient's /api/Series/v2 call.
    harness.emitNetworkChange({ connected: false, connectionType: 'wifi' });
    await waitForCondition(
      () =>
        fixture!.requests.some((request) => request.path === '/api/Series/v2') &&
        !container!.textContent?.includes('No network connection') &&
        !container!.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')!
          .disabled &&
        Boolean(container!.querySelector('img[src*="covers/primary/s1-v10-c101.img"]')) &&
        Boolean(container!.querySelector('img[src*="covers/primary/s2-v20-c202.img"]')),
      2_000,
    );
    fixture.requests.length = 0;

    vi.mocked(Network.getStatus).mockClear();
    container!.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')!.click();
    expect(Network.getStatus).not.toHaveBeenCalled();
    queueMicrotask(() => {
      harness.emitNetworkChange({ connected: false, connectionType: 'none' });
    });
    await waitForCondition(
      () => Boolean(container!.textContent?.includes('No network connection')),
      2_000,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(fixture.requests).toHaveLength(0);
    expect(
      container!.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')!.disabled,
    ).toBe(true);
  });

  it('claims download ownership synchronously after deferred status probes across concurrent opens and cleanup interleavings', async () => {
    fixture = await startKavitaFixture('lan-key-1');
    harness.networkStatus = { connected: false, connectionType: 'wifi' };

    const database = await import('../database/database');
    const { Filesystem } = await import('@capacitor/filesystem');
    const { AppPrivateTransfer } = await import('../native/private-transfer');
    const { Network } = await import('@capacitor/network');
    const { saveApiKey } = await import('../native/credentials');
    const { default: Library } = await import('./Library.svelte');

    function createDeferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    const server: ServerConfig = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: fixture.baseUrl,
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    await saveApiKey(server.credentialRef, 'lan-key-1');
    await database.saveServer(server);

    mountedComponent = mount(Library, {
      target: container!,
      props: {
        server,
        apiKey: 'lan-key-1',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await waitForCondition(
      () =>
        Boolean(container!.querySelector('[data-book-id="primary:1:101"] [data-book-open]')) &&
        Boolean(container!.querySelector('[data-book-id="primary:2:202"] [data-book-open]')) &&
        Boolean(container!.querySelector('img[src*="covers/primary/s1-v10-c101.img"]')) &&
        Boolean(container!.querySelector('img[src*="covers/primary/s2-v20-c202.img"]')),
    );

    // 1. Seed leftover-file cleanup state: fail markDownloaded once and fail the automatic
    // deleteFile once so failedDownloadCleanupPath and Retry cleanup are active.
    const markDownloadedSpy = vi
      .spyOn(database, 'markDownloaded')
      .mockRejectedValueOnce(new Error('SQLITE_FULL'));
    const isTokenizedBookOneEpub = (path: string) =>
      /^books\/primary-1-101\.dl-[a-z0-9-]+\.epub$/i.test(path);
    const defaultDeleteFile = vi.mocked(Filesystem.deleteFile).getMockImplementation()!;
    vi.mocked(Filesystem.deleteFile).mockImplementation(async (options) => {
      if (isTokenizedBookOneEpub(options.path)) {
        throw new Error('EACCES');
      }
      return defaultDeleteFile(options);
    });

    container!
      .querySelector<HTMLButtonElement>('[data-book-id="primary:1:101"] [data-book-open]')!
      .click();
    await waitForCondition(() =>
      Boolean(
        Array.from(container!.querySelectorAll('button')).find((button) =>
          button.textContent?.includes('Retry cleanup'),
        ),
      ),
    );
    markDownloadedSpy.mockRestore();

    // Interleave a deferred-status open with Retry cleanup claiming ownership before the probe returns.
    vi.mocked(AppPrivateTransfer.downloadFile).mockClear();
    const cleanupOpenProbe = createDeferred<ConnectionStatus>();
    vi.mocked(Network.getStatus).mockImplementationOnce(() => cleanupOpenProbe.promise);

    const cleanupDeleteGate = createDeferred<void>();
    vi.mocked(Filesystem.deleteFile).mockImplementation(async (options) => {
      if (isTokenizedBookOneEpub(options.path)) {
        await cleanupDeleteGate.promise;
      }
      return defaultDeleteFile(options);
    });

    container!
      .querySelector<HTMLButtonElement>('[data-book-id="primary:2:202"] [data-book-open]')!
      .click();
    await waitForCondition(() => vi.mocked(Network.getStatus).mock.calls.length > 0);

    const retryCleanupButton = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.includes('Retry cleanup'))!;
    retryCleanupButton.click();
    flushSync();

    expect(retryCleanupButton.disabled).toBe(true);
    expect(retryCleanupButton.textContent).toContain('Cleaning up');

    // Release the open probe while cleanup owns the lock: zero transfers start and cleanup state stays intact.
    cleanupOpenProbe.resolve({ connected: false, connectionType: 'wifi' });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(vi.mocked(AppPrivateTransfer.downloadFile)).not.toHaveBeenCalled();
    expect(retryCleanupButton.disabled).toBe(true);
    expect(retryCleanupButton.textContent).toContain('Cleaning up');
    expect([...harness.files.keys()].some(isTokenizedBookOneEpub)).toBe(true);

    cleanupDeleteGate.resolve();
    await waitForCondition(() =>
      Boolean(container!.textContent?.includes('The leftover local file was removed.')),
    );
    expect([...harness.files.keys()].some(isTokenizedBookOneEpub)).toBe(false);
    vi.mocked(Filesystem.deleteFile).mockImplementation(defaultDeleteFile);

    // 2. Two concurrent opens with deferred Network.getStatus(): both pass the pre-await check,
    // first probe claims ownership and starts one transfer, second probe loses and leaves owner's state intact.
    vi.mocked(AppPrivateTransfer.downloadFile).mockClear();
    const firstOpenProbe = createDeferred<ConnectionStatus>();
    const secondOpenProbe = createDeferred<ConnectionStatus>();
    let deferredProbeCalls = 0;
    vi.mocked(Network.getStatus).mockImplementation(async () => {
      deferredProbeCalls += 1;
      if (deferredProbeCalls === 1) return firstOpenProbe.promise;
      if (deferredProbeCalls === 2) return secondOpenProbe.promise;
      return { ...harness.networkStatus };
    });

    const defaultDownloadFile = vi.mocked(AppPrivateTransfer.downloadFile).getMockImplementation()!;
    const transferStarted = createDeferred<string>();
    const transferGate = createDeferred<void>();
    vi.mocked(AppPrivateTransfer.downloadFile).mockImplementationOnce(async (options) => {
      transferStarted.resolve(options.url);
      await transferGate.promise;
      return defaultDownloadFile(options);
    });

    const bookOneOpen = container!.querySelector<HTMLButtonElement>(
      '[data-book-id="primary:1:101"] [data-book-open]',
    )!;
    const bookTwoOpen = container!.querySelector<HTMLButtonElement>(
      '[data-book-id="primary:2:202"] [data-book-open]',
    )!;

    bookOneOpen.click();
    bookTwoOpen.click();
    await waitForCondition(() => deferredProbeCalls === 2);

    firstOpenProbe.resolve({ connected: false, connectionType: 'wifi' });
    const activeDownloadUrl = await transferStarted.promise;
    for (const listener of harness.transferProgressListeners) {
      listener({
        type: 'download',
        url: activeDownloadUrl,
        bytes: 45,
        contentLength: 100,
        lengthComputable: true,
      });
    }
    flushSync();

    expect(vi.mocked(AppPrivateTransfer.downloadFile)).toHaveBeenCalledTimes(1);
    expect(bookOneOpen.disabled).toBe(true);
    expect(
      container!
        .querySelector('[data-book-id="primary:1:101"] [role="progressbar"]')
        ?.getAttribute('aria-valuenow'),
    ).toBe('45');

    // Resolve the losing open's status probe while book 1 is mid-transfer.
    secondOpenProbe.resolve({ connected: false, connectionType: 'wifi' });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(vi.mocked(AppPrivateTransfer.downloadFile)).toHaveBeenCalledTimes(1);
    expect(bookOneOpen.disabled).toBe(true);
    expect(bookTwoOpen.disabled).toBe(false);
    expect(
      container!
        .querySelector('[data-book-id="primary:1:101"] [role="progressbar"]')
        ?.getAttribute('aria-valuenow'),
    ).toBe('45');

    transferGate.resolve();
    await waitForCondition(() => harness.readerProps?.bookId === 'primary:1:101');
    expect(vi.mocked(AppPrivateTransfer.downloadFile)).toHaveBeenCalledTimes(1);
    vi.mocked(Network.getStatus).mockImplementation(async () => ({ ...harness.networkStatus }));
  });

  it('schedules reconnect work once across both probe/listener handover orders and rejects probes from older disconnect generations', async () => {
    fixture = await startKavitaFixture('lan-key-1', { seriesCount: 4 });
    harness.networkStatus = { connected: true, connectionType: 'wifi' };

    const database = await import('../database/database');
    const { AppPrivateTransfer } = await import('../native/private-transfer');
    const { Network } = await import('@capacitor/network');
    const { saveApiKey } = await import('../native/credentials');
    const { default: Library } = await import('./Library.svelte');

    function createDeferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    }

    const server: ServerConfig = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: fixture.baseUrl,
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    await saveApiKey(server.credentialRef, 'lan-key-1');
    await database.saveServer(server);
    await database.setPreference('syncFurthest', 'true');

    const downloadedBook: BookRecord = {
      id: 'primary:1:101',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 101,
      title: 'LAN Odyssey',
      author: 'Author One',
      series: 'LAN Odyssey',
      descriptionHtml: null,
      format: 'epub',
      pages: 10,
      pagesRead: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: '2026-01-02T00:00:00.000Z',
      downloadPath: 'books/primary-1-101.epub',
      downloadStatus: 'available',
      fileSize: epubBytes.byteLength,
    };
    harness.files.set('books/primary-1-101.epub', epubBytes);
    await database.reconcileBooks('primary', [downloadedBook], {
      snapshotStartedAt: '2026-01-01T00:00:00.000Z',
    });
    await database.markDownloaded(
      downloadedBook.id,
      'books/primary-1-101.epub',
      epubBytes.byteLength,
    );

    mountedComponent = mount(Library, {
      target: container!,
      props: {
        server,
        apiKey: 'lan-key-1',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await waitForCondition(
      () =>
        Boolean(container!.querySelector('img[src*="covers/primary/s1-v10-c101.img"]')) &&
        Boolean(container!.querySelector('img[src*="covers/primary/s2-v20-c202.img"]')) &&
        Boolean(container!.querySelector('img[src*="covers/primary/s3-v30-c303.img"]')),
    );

    // Order 1: Mark Kavita unreachable on Wi-Fi with queued progress, hold listener confirmation for
    // Wi-Fi -> cellular handover, resolve concurrent download request probe as cellular FIRST, then
    // release listener confirmation. Reconnect refresh + queued progress run once.
    await database.saveLocalProgress(
      downloadedBook,
      'epubcfi(/6/4!/4/2:0)',
      '/body/DocFragment[3]/body/p[1]',
      0.3,
      2,
    );
    fixture.setDropConnections(true);
    harness.emitAppState(false);
    await waitForCondition(() =>
      Boolean(container!.textContent?.includes('failed and remains queued')),
    );
    fixture.setDropConnections(false);
    fixture.requests.length = 0;
    fixture.uploads.length = 0;

    const listenerCellularProbe = createDeferred<ConnectionStatus>();
    const requestCellularProbe = createDeferred<ConnectionStatus>();
    let orderOneCalls = 0;
    harness.networkStatus = { connected: true, connectionType: 'cellular' };
    vi.mocked(Network.getStatus).mockImplementation(async () => {
      orderOneCalls += 1;
      if (orderOneCalls === 1) return listenerCellularProbe.promise;
      if (orderOneCalls === 2) return requestCellularProbe.promise;
      return { ...harness.networkStatus };
    });

    for (const listener of harness.networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }
    container!
      .querySelector<HTMLButtonElement>('[data-book-id="primary:2:202"] [data-book-open]')!
      .click();
    await waitForCondition(() => orderOneCalls === 2);

    requestCellularProbe.resolve({ connected: true, connectionType: 'cellular' });
    await waitForCondition(() => harness.readerProps?.bookId === 'primary:2:202');
    listenerCellularProbe.resolve({ connected: true, connectionType: 'cellular' });

    await waitForCondition(
      () =>
        fixture!.uploads.length === 1 &&
        fixture!.requests.filter((item) => item.path === '/api/Series/v2').length === 1,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.uploads).toHaveLength(1);
    expect(fixture.requests.filter((item) => item.path === '/api/Series/v2')).toHaveLength(1);

    container!.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    await waitForCondition(() => harness.readerProps === null);

    // Order 2: Mark Kavita unreachable on cellular with queued progress, hold listener confirmation
    // for cellular -> unvalidated Wi-Fi handover, resolve listener confirmation FIRST, then release
    // concurrent download request probe. Reconnect refresh + queued progress run once.
    await database.saveLocalProgress(
      downloadedBook,
      'epubcfi(/6/4!/4/4:0)',
      '/body/DocFragment[6]/body/p[1]',
      0.6,
      5,
    );
    fixture.setDropConnections(true);
    harness.emitAppState(false);
    await waitForCondition(() =>
      Boolean(container!.textContent?.includes('failed and remains queued')),
    );
    fixture.setDropConnections(false);
    fixture.requests.length = 0;
    fixture.uploads.length = 0;

    const listenerWifiProbe = createDeferred<ConnectionStatus>();
    const requestWifiProbe = createDeferred<ConnectionStatus>();
    let orderTwoCalls = 0;
    harness.networkStatus = { connected: false, connectionType: 'wifi' };
    vi.mocked(Network.getStatus).mockImplementation(async () => {
      orderTwoCalls += 1;
      if (orderTwoCalls === 1) return listenerWifiProbe.promise;
      if (orderTwoCalls === 2) return requestWifiProbe.promise;
      return { ...harness.networkStatus };
    });

    for (const listener of harness.networkListeners) {
      listener({ connected: false, connectionType: 'wifi' });
    }
    container!
      .querySelector<HTMLButtonElement>('[data-book-id="primary:3:303"] [data-book-open]')!
      .click();
    await waitForCondition(() => orderTwoCalls === 2);

    listenerWifiProbe.resolve({ connected: false, connectionType: 'wifi' });
    await waitForCondition(() => fixture!.uploads.length === 1);
    requestWifiProbe.resolve({ connected: false, connectionType: 'wifi' });
    await waitForCondition(() => harness.readerProps?.bookId === 'primary:3:303');

    await waitForCondition(
      () => fixture!.requests.filter((item) => item.path === '/api/Series/v2').length === 1,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.uploads).toHaveLength(1);
    expect(fixture.requests.filter((item) => item.path === '/api/Series/v2')).toHaveLength(1);

    // Return to library and test a request probe spanning disconnect and completed reconnect.
    container!.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    await waitForCondition(() => harness.readerProps === null);

    vi.mocked(AppPrivateTransfer.downloadFile).mockClear();
    const spanningProbe = createDeferred<ConnectionStatus>();
    vi.mocked(Network.getStatus).mockImplementation(async () => ({ ...harness.networkStatus }));
    vi.mocked(Network.getStatus).mockImplementationOnce(() => spanningProbe.promise);

    container!
      .querySelector<HTMLButtonElement>('[data-book-id="primary:4:404"] [data-book-open]')!
      .click();
    await waitForCondition(() => vi.mocked(Network.getStatus).mock.calls.length > 0);

    // Disconnect and complete reconnect while spanningProbe is still pending.
    harness.emitNetworkChange({ connected: false, connectionType: 'none' });
    harness.emitNetworkChange({ connected: false, connectionType: 'wifi' });
    await waitForCondition(
      () =>
        !container!.textContent?.includes('No network connection') &&
        !container!.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')!
          .disabled,
    );
    fixture.requests.length = 0;

    // Resolve the stale pre-disconnect probe as active Wi-Fi: it must be rejected even after reconnect completed.
    spanningProbe.resolve({ connected: true, connectionType: 'wifi' });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(vi.mocked(AppPrivateTransfer.downloadFile)).not.toHaveBeenCalled();
    expect(fixture.requests.filter((item) => item.path === '/api/Download/chapter')).toHaveLength(
      0,
    );
  });

  it('stops progress flush on transport denial without failure accounting and retries once after held native response settles across disconnect and reconnect', async () => {
    fixture = await startKavitaFixture('lan-key-1', { seriesCount: 3 });
    harness.networkStatus = { connected: false, connectionType: 'wifi' };

    const { CapacitorHttp } = await import('@capacitor/core');
    const database = await import('../database/database');
    const { saveApiKey } = await import('../native/credentials');
    const { default: Library } = await import('./Library.svelte');

    const server: ServerConfig = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: fixture.baseUrl,
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    await saveApiKey(server.credentialRef, 'lan-key-1');
    await database.saveServer(server);

    const makeBook = (index: number, chapterId: number, title: string): BookRecord => ({
      id: `primary:${index}:${chapterId}`,
      serverId: 'primary',
      libraryId: 1,
      seriesId: index,
      volumeId: index * 10,
      chapterId,
      title,
      author: 'Author',
      series: title,
      descriptionHtml: null,
      format: 'epub',
      pages: 10,
      pagesRead: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: `2026-01-0${index}T00:00:00.000Z`,
      downloadPath: `books/primary-${index}-${chapterId}.epub`,
      downloadStatus: 'available',
      fileSize: epubBytes.byteLength,
    });

    const bookOne = makeBook(1, 101, 'LAN Odyssey');
    const bookTwo = makeBook(2, 202, 'Second Shelf');
    const bookThree = makeBook(3, 303, 'Volume 3');
    harness.files.set(bookOne.downloadPath!, epubBytes);
    harness.files.set(bookTwo.downloadPath!, epubBytes);
    harness.files.set(bookThree.downloadPath!, epubBytes);

    await database.reconcileBooks('primary', [bookOne, bookTwo, bookThree], {
      snapshotStartedAt: '2026-01-01T00:00:00.000Z',
    });
    for (const [offset, book] of [bookOne, bookTwo, bookThree].entries()) {
      await database.markDownloaded(book.id, book.downloadPath!, epubBytes.byteLength);
      await database.saveLocalProgress(
        book,
        `epubcfi(/6/4!/4/${offset + 2}:0)`,
        `/body/DocFragment[${offset + 2}]/body/p[1]`,
        (offset + 2) / 10,
        offset + 1,
      );
    }

    const defaultNativeRequest = vi.mocked(CapacitorHttp.request).getMockImplementation()!;
    const firstBridgeDispatched = createDeferred<void>();
    const releaseFirstBridgeResponse = createDeferred<void>();
    const retryBridgeDispatched = createDeferred<void>();
    const releaseRetryBridgeResponse = createDeferred<void>();
    let nativeProgressCalls = 0;

    vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
      if (options.url.includes('/api/Reader/progress')) {
        nativeProgressCalls += 1;
        if (nativeProgressCalls === 1) {
          firstBridgeDispatched.resolve();
          await releaseFirstBridgeResponse.promise;
        } else if (nativeProgressCalls === 2) {
          retryBridgeDispatched.resolve();
          await releaseRetryBridgeResponse.promise;
        }
      }
      return defaultNativeRequest(options);
    });

    mountedComponent = mount(Library, {
      target: container!,
      props: {
        server,
        apiKey: 'lan-key-1',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    // Item 1 has already passed beforeNativeRequest and been dispatched to CapacitorHttp.request.
    await firstBridgeDispatched.promise;
    expect(nativeProgressCalls).toBe(1);

    // Disconnect and reconnect while Item 1's native bridge call is still held in flight:
    // head does not cancel the already-dispatched native request, and must record one post-settle retry.
    harness.emitNetworkChange({ connected: false, connectionType: 'none' });
    flushSync();
    expect(nativeProgressCalls).toBe(1);
    expect(container!.textContent).toContain('No network connection');

    fixture.requests.length = 0;
    harness.emitNetworkChange({ connected: false, connectionType: 'wifi' });
    await waitForCondition(
      () =>
        fixture!.requests.some((item) => item.path === '/api/Series/v2') &&
        !container!.textContent?.includes('No network connection'),
    );
    expect(nativeProgressCalls).toBe(1);

    // Settle Item 1's held native response: the previous flush stops at Item 2's disconnect boundary
    // without marking Item 2 or Item 3 as upload failures, then schedules one retry after settling.
    releaseFirstBridgeResponse.resolve();
    await retryBridgeDispatched.promise;

    const queuedBeforeRetryCompletes = harness
      .database!.prepare(
        'SELECT book_id, attempt_count, last_error FROM sync_queue ORDER BY book_id',
      )
      .all() as Array<{ book_id: string; attempt_count: number; last_error: string | null }>;
    expect(queuedBeforeRetryCompletes).toEqual([
      { book_id: bookTwo.id, attempt_count: 0, last_error: null },
      { book_id: bookThree.id, attempt_count: 0, last_error: null },
    ]);
    expect(nativeProgressCalls).toBe(2);

    releaseRetryBridgeResponse.resolve();
    await waitForCondition(() => fixture!.uploads.length === 3);
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(nativeProgressCalls).toBe(3);
    expect(fixture.uploads.map((item) => item.chapterId)).toEqual([101, 202, 303]);
    const remainingQueue = harness.database!.prepare('SELECT * FROM sync_queue').all();
    expect(remainingQueue).toEqual([]);

    // Also verify when the already-dispatched native request rejects on socket teardown after
    // disconnect + reconnect: skipped items remain at attempt_count 0 and one post-settle retry uploads both.
    fixture.uploads.length = 0;
    await database.saveLocalProgress(
      bookOne,
      'epubcfi(/6/4!/4/6:0)',
      '/body/DocFragment[6]/body/p[1]',
      0.6,
      5,
    );
    await database.saveLocalProgress(
      bookTwo,
      'epubcfi(/6/4!/4/7:0)',
      '/body/DocFragment[7]/body/p[1]',
      0.7,
      6,
    );

    const droppedBridgeDispatched = createDeferred<void>();
    const rejectDroppedBridge = createDeferred<never>();
    const droppedRetryDispatched = createDeferred<void>();
    const releaseDroppedRetry = createDeferred<void>();
    let secondWaveCalls = 0;

    vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
      if (options.url.includes('/api/Reader/progress')) {
        secondWaveCalls += 1;
        if (secondWaveCalls === 1) {
          droppedBridgeDispatched.resolve();
          return await rejectDroppedBridge.promise;
        }
        if (secondWaveCalls === 2) {
          droppedRetryDispatched.resolve();
          await releaseDroppedRetry.promise;
        }
      }
      return defaultNativeRequest(options);
    });

    harness.emitAppState(false);
    await droppedBridgeDispatched.promise;

    harness.emitNetworkChange({ connected: false, connectionType: 'none' });
    fixture.requests.length = 0;
    harness.emitNetworkChange({ connected: false, connectionType: 'wifi' });
    await waitForCondition(() => fixture!.requests.some((item) => item.path === '/api/Series/v2'));

    rejectDroppedBridge.reject(new Error('Socket closed during interface teardown'));

    await droppedRetryDispatched.promise;
    const queueAfterDroppedSocket = harness
      .database!.prepare(
        'SELECT book_id, attempt_count, last_error FROM sync_queue ORDER BY book_id',
      )
      .all() as Array<{ book_id: string; attempt_count: number; last_error: string | null }>;
    expect(queueAfterDroppedSocket).toEqual([
      {
        book_id: bookOne.id,
        attempt_count: 1,
        last_error: 'Kavita could not be reached. Check the address and network.',
      },
      { book_id: bookTwo.id, attempt_count: 0, last_error: null },
    ]);

    releaseDroppedRetry.resolve();
    await waitForCondition(
      () =>
        fixture!.uploads.length === 2 &&
        harness.database!.prepare('SELECT * FROM sync_queue').all().length === 0,
    );
    expect(fixture.uploads.map((item) => item.chapterId)).toEqual([101, 202]);
    expect(harness.database!.prepare('SELECT * FROM sync_queue').all()).toEqual([]);
    vi.mocked(CapacitorHttp.request).mockImplementation(defaultNativeRequest);
  });

  it('routes manual Reader sync through generation-bound syncWork, preserves upload failures, and keeps unreachable set across void flushes', async () => {
    fixture = await startKavitaFixture('lan-key-1', { seriesCount: 3 });
    harness.networkStatus = { connected: false, connectionType: 'wifi' };

    const { CapacitorHttp } = await import('@capacitor/core');
    const database = await import('../database/database');
    const { saveApiKey } = await import('../native/credentials');
    const { default: Library } = await import('./Library.svelte');

    const server: ServerConfig = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: fixture.baseUrl,
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    await saveApiKey(server.credentialRef, 'lan-key-1');
    await database.saveServer(server);

    const makeBook = (index: number, chapterId: number, title: string): BookRecord => ({
      id: `primary:${index}:${chapterId}`,
      serverId: 'primary',
      libraryId: 1,
      seriesId: index,
      volumeId: index * 10,
      chapterId,
      title,
      author: 'Author',
      series: title,
      descriptionHtml: null,
      format: 'epub',
      pages: 10,
      pagesRead: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: `2026-01-0${index}T00:00:00.000Z`,
      downloadPath: `books/primary-${index}-${chapterId}.epub`,
      downloadStatus: 'available',
      fileSize: epubBytes.byteLength,
    });

    const bookOne = makeBook(1, 101, 'LAN Odyssey');
    const bookTwo = makeBook(2, 202, 'Second Shelf');
    const bookThree = makeBook(3, 303, 'Volume 3');
    harness.files.set(bookOne.downloadPath!, epubBytes);
    harness.files.set(bookTwo.downloadPath!, epubBytes);
    harness.files.set(bookThree.downloadPath!, epubBytes);

    await database.reconcileBooks('primary', [bookOne, bookTwo, bookThree], {
      snapshotStartedAt: '2026-01-01T00:00:00.000Z',
    });
    for (const book of [bookOne, bookTwo, bookThree]) {
      await database.markDownloaded(book.id, book.downloadPath!, epubBytes.byteLength);
    }

    mountedComponent = mount(Library, {
      target: container!,
      props: {
        server,
        apiKey: 'lan-key-1',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await waitForCondition(() =>
      Boolean(container!.querySelector('[data-book-id="primary:1:101"] [data-book-open]')),
    );
    await waitForCondition(() => harness.files.has('covers/primary/s1-v10-c101.img'));

    container!
      .querySelector<HTMLButtonElement>('[data-book-id="primary:1:101"] [data-book-open]')!
      .click();
    await waitForCondition(() => harness.readerProps !== null);

    // Queue progress across 3 books and trigger manual Reader sync while holding Item 1 on the bridge.
    for (const [offset, book] of [bookOne, bookTwo, bookThree].entries()) {
      await database.saveLocalProgress(
        book,
        `epubcfi(/6/4!/4/${offset + 2}:0)`,
        `/body/DocFragment[${offset + 2}]/body/p[1]`,
        (offset + 2) / 10,
        offset + 1,
      );
    }

    const defaultNativeRequest = vi.mocked(CapacitorHttp.request).getMockImplementation()!;
    const firstManualBridgeDispatched = createDeferred<void>();
    const releaseFirstManualBridge = createDeferred<void>();
    const reconnectRetryDispatched = createDeferred<void>();
    const releaseReconnectRetry = createDeferred<void>();
    let manualWaveProgressCalls = 0;

    try {
      vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
        if (options.url.includes('/api/Reader/progress')) {
          manualWaveProgressCalls += 1;
          if (manualWaveProgressCalls === 1) {
            firstManualBridgeDispatched.resolve();
            await releaseFirstManualBridge.promise;
          } else if (manualWaveProgressCalls === 2) {
            reconnectRetryDispatched.resolve();
            await releaseReconnectRetry.promise;
          }
        }
        return defaultNativeRequest(options);
      });

      const manualSyncPromise = harness.readerProps!.onSyncLatest!(true);
      await firstManualBridgeDispatched.promise;
      expect(manualWaveProgressCalls).toBe(1);

      // Disconnect and reconnect while manual Reader sync's Item 1 bridge request is still held:
      // reconnect must NOT inherit an unguarded flush and must schedule one deferred post-settle retry.
      harness.emitNetworkChange({ connected: false, connectionType: 'none' });
      flushSync();

      fixture.requests.length = 0;
      harness.emitNetworkChange({ connected: false, connectionType: 'wifi' });
      await waitForCondition(() =>
        fixture!.requests.some((item) => item.path === '/api/Series/v2'),
      );
      expect(manualWaveProgressCalls).toBe(1);

      releaseFirstManualBridge.resolve();
      await expect(manualSyncPromise).rejects.toThrow(
        'Reading progress is saved here and still waiting to upload.',
      );

      await reconnectRetryDispatched.promise;
      const queuedBeforeReconnectRetryFinishes = harness
        .database!.prepare(
          'SELECT book_id, attempt_count, last_error FROM sync_queue ORDER BY book_id',
        )
        .all() as Array<{ book_id: string; attempt_count: number; last_error: string | null }>;
      expect(queuedBeforeReconnectRetryFinishes).toEqual([
        { book_id: bookTwo.id, attempt_count: 0, last_error: null },
        { book_id: bookThree.id, attempt_count: 0, last_error: null },
      ]);
      expect(manualWaveProgressCalls).toBe(2);

      releaseReconnectRetry.resolve();
      await waitForCondition(
        () =>
          fixture!.uploads.length === 3 &&
          harness.database!.prepare('SELECT * FROM sync_queue').all().length === 0,
      );
      expect(fixture.uploads.map((item) => item.chapterId)).toEqual([101, 202, 303]);
      expect(harness.database!.prepare('SELECT * FROM sync_queue').all()).toEqual([]);

      // Next, verify manual Reader sync preserves upload failure outcomes even when joining an
      // already-in-flight background syncWork.
      await database.saveLocalProgress(
        bookOne,
        'epubcfi(/6/4!/4/8:0)',
        '/body/DocFragment[8]/body/p[1]',
        0.8,
        7,
      );
      const sharedBgDispatched = createDeferred<void>();
      const rejectSharedBg = createDeferred<never>();
      vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
        if (options.url.includes('/api/Reader/progress')) {
          sharedBgDispatched.resolve();
          return await rejectSharedBg.promise;
        }
        return defaultNativeRequest(options);
      });

      harness.emitAppState(false);
      await sharedBgDispatched.promise;

      const joinedManualSync = harness.readerProps!.onSyncLatest!(true);
      rejectSharedBg.reject(new Error('Connection reset by peer'));
      await expect(joinedManualSync).rejects.toThrow(
        'Reading progress is saved here and still waiting to upload.',
      );
    } finally {
      vi.mocked(CapacitorHttp.request).mockImplementation(defaultNativeRequest);
    }

    // Clear queued items so subsequent flushes are void (0 uploads) while kavitaUnreachable is true.
    harness.database!.exec('DELETE FROM sync_queue; UPDATE reading_state SET pending_sync = 0;');
    fixture.setDropConnections(true);
    fixture.requests.length = 0;

    // Foreground resume after prior backgrounding runs one bounded catalog probe (and void flush);
    // when that probe fails, kavitaUnreachable stays true and automatic Reader sync remains paused.
    await database.setPreference('reader.autoSyncLatest', 'true');
    harness.emitAppState(true);
    await expect(harness.readerProps!.onSyncLatest!(false)).resolves.toBeNull();
    expect(fixture.requests.map((item) => item.path)).toEqual(['/api/Library/libraries']);
    fixture.requests.length = 0;

    // Manual Reader sync with 0 queued items performs a void flush before getProgress:
    // when getProgress fails, kavitaUnreachable must never have been cleared by the void flush.
    await expect(harness.readerProps!.onSyncLatest!(true)).rejects.toThrow(
      'Kavita could not be reached',
    );
    expect(fixture.requests.map((item) => item.path)).toEqual([
      '/api/Reader/get-progress',
      '/api/Reader/get-progress',
    ]);

    fixture.requests.length = 0;
    await expect(harness.readerProps!.onSyncLatest!(false)).resolves.toBeNull();
    expect(fixture.requests).toHaveLength(0);

    // Hold getProgress in flight after the void flush completes: kavitaUnreachable must still be
    // true until getProgress resolves, and clear immediately afterward.
    fixture.setDropConnections(false);
    const getProgressInFlight = createDeferred<void>();
    const releaseGetProgress = createDeferred<void>();
    try {
      vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
        if (options.url.includes('/api/Reader/get-progress')) {
          getProgressInFlight.resolve();
          await releaseGetProgress.promise;
        }
        return defaultNativeRequest(options);
      });

      const manualRecoverySync = harness.readerProps!.onSyncLatest!(true);
      await getProgressInFlight.promise;

      // Void flush has completed, getProgress has not yet succeeded -> kavitaUnreachable is STILL true.
      await expect(harness.readerProps!.onSyncLatest!(false)).resolves.toBeNull();
      expect(
        fixture.requests.filter((item) => item.path === '/api/Reader/get-progress'),
      ).toHaveLength(0);

      releaseGetProgress.resolve();
      await expect(manualRecoverySync).resolves.toMatchObject({
        percentage: expect.any(Number),
      });
    } finally {
      vi.mocked(CapacitorHttp.request).mockImplementation(defaultNativeRequest);
    }

    // Now that getProgress I/O succeeded, kavitaUnreachable is cleared so auto-sync probes again.
    fixture.requests.length = 0;
    await harness.readerProps!.onSyncLatest!(false);
    expect(
      fixture.requests.filter((item) => item.path === '/api/Reader/get-progress'),
    ).toHaveLength(1);
  });

  it('keeps kavitaUnreachable set during bounded reconnect recovery probes and clears it only after retry I/O succeeds', async () => {
    fixture = await startKavitaFixture('lan-key-1', { seriesCount: 1 });
    harness.networkStatus = { connected: false, connectionType: 'none' };

    const { CapacitorHttp } = await import('@capacitor/core');
    const database = await import('../database/database');
    const { saveApiKey } = await import('../native/credentials');
    const { default: Library } = await import('./Library.svelte');

    const server: ServerConfig = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: fixture.baseUrl,
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    await saveApiKey(server.credentialRef, 'lan-key-1');
    await database.saveServer(server);

    const bookOne: BookRecord = {
      id: 'primary:1:101',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 101,
      title: 'LAN Odyssey',
      author: 'Author',
      series: 'LAN Odyssey',
      descriptionHtml: null,
      format: 'epub',
      pages: 10,
      pagesRead: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: '2026-01-02T00:00:00.000Z',
      downloadPath: 'books/primary-1-101.epub',
      downloadStatus: 'available',
      fileSize: epubBytes.byteLength,
    };
    harness.files.set(bookOne.downloadPath!, epubBytes);
    await database.reconcileBooks('primary', [bookOne], {
      snapshotStartedAt: '2026-01-01T00:00:00.000Z',
    });
    await database.markDownloaded(bookOne.id, bookOne.downloadPath!, epubBytes.byteLength);

    const defaultNativeRequest = vi.mocked(CapacitorHttp.request).getMockImplementation()!;
    const originalSetTimeout = window.setTimeout.bind(window);
    const scheduledRetryDelays: number[] = [];
    const pendingRetryCallbacks: Array<() => void> = [];
    let nextTimerId = 90_000;
    const activeSyntheticTimers = new Set<number>();
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout').mockImplementation(((
      handler: TimerHandler,
      timeout?: number,
      ...args: unknown[]
    ) => {
      if (
        typeof handler === 'function' &&
        (timeout === 500 || timeout === 1000 || timeout === 2000)
      ) {
        const timerId = ++nextTimerId;
        activeSyntheticTimers.add(timerId);
        scheduledRetryDelays.push(timeout);
        pendingRetryCallbacks.push(() => {
          if (!activeSyntheticTimers.has(timerId)) return;
          activeSyntheticTimers.delete(timerId);
          handler(...args);
        });
        return timerId as unknown as ReturnType<typeof setTimeout>;
      }
      return originalSetTimeout(handler, timeout, ...args);
    }) as typeof window.setTimeout);
    const originalClearTimeout = window.clearTimeout.bind(window);
    const clearTimeoutSpy = vi.spyOn(window, 'clearTimeout').mockImplementation(((id?: number) => {
      if (id !== undefined && activeSyntheticTimers.delete(id)) return;
      originalClearTimeout(id);
    }) as typeof window.clearTimeout);

    try {
      mountedComponent = mount(Library, {
        target: container!,
        props: {
          server,
          apiKey: 'lan-key-1',
          theme: 'vintage',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });

      await waitForCondition(
        () => container!.textContent?.includes('No network connection') === true,
      );
      expect(fixture.requests).toHaveLength(0);

      // Phase 1: Reconnect with an empty sync_queue while Kavita drops connections.
      // Void progress flushes must NOT clear kavitaUnreachable or cancel bounded recovery probes,
      // and recovery probes must stop after 3 bounded attempts (500ms, 1000ms, 2000ms).
      fixture.setDropConnections(true);
      harness.emitNetworkChange({ connected: false, connectionType: 'wifi' });
      await waitForCondition(() => scheduledRetryDelays.length === 1);
      expect(scheduledRetryDelays).toEqual([500]);
      expect(container!.textContent).toContain('Kavita could not be reached');
      expect(harness.files.has('covers/primary/s1-v10-c101.img')).toBe(false);

      const holdFirstProbeCatalog = createDeferred<void>();
      const firstProbeCatalogInFlight = createDeferred<void>();
      vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
        if (options.url.includes('/api/Library/libraries')) {
          firstProbeCatalogInFlight.resolve();
          await holdFirstProbeCatalog.promise;
        }
        return defaultNativeRequest(options);
      });

      // Fire Retry Probe 1 (500ms) and hold its /api/Library/libraries request in flight:
      // even after the empty void flush finishes, kavitaUnreachable must still be true!
      fixture.requests.length = 0;
      pendingRetryCallbacks.shift()!();
      await firstProbeCatalogInFlight.promise;
      await new Promise((resolve) => originalSetTimeout(resolve, 40));

      expect(container!.textContent).toContain('Kavita could not be reached');
      expect(fixture.requests.filter((item) => item.path.startsWith('/api/Image/'))).toHaveLength(
        0,
      );

      holdFirstProbeCatalog.resolve();
      vi.mocked(CapacitorHttp.request).mockImplementation(defaultNativeRequest);
      await waitForCondition(() => scheduledRetryDelays.length === 2);
      expect(scheduledRetryDelays).toEqual([500, 1000]);

      // Fire Retry Probe 2 (1000ms) and Retry Probe 3 (2000ms) while Kavita remains down:
      // retries stop strictly at 3 attempts and kavitaUnreachable remains true.
      pendingRetryCallbacks.shift()!();
      await waitForCondition(() => scheduledRetryDelays.length === 3);
      expect(scheduledRetryDelays).toEqual([500, 1000, 2000]);

      fixture.requests.length = 0;
      pendingRetryCallbacks.shift()!();
      await waitForCondition(
        () =>
          fixture!.requests.filter((item) => item.path === '/api/Library/libraries').length === 1,
      );
      await new Promise((resolve) => originalSetTimeout(resolve, 60));
      expect(scheduledRetryDelays).toEqual([500, 1000, 2000]);
      expect(pendingRetryCallbacks).toHaveLength(0);
      expect(harness.files.has('covers/primary/s1-v10-c101.img')).toBe(false);

      // Phase 2: Disconnect, queue reading progress, reconnect while Kavita drops connections once,
      // then recover Kavita on bounded Retry Probe 1 and verify kavitaUnreachable stays true until
      // retry I/O finishes and clears immediately afterward.
      harness.emitNetworkChange({ connected: false, connectionType: 'none' });
      await waitForCondition(
        () => container!.textContent?.includes('No network connection') === true,
      );
      await database.saveLocalProgress(
        bookOne,
        'epubcfi(/6/4!/4/4:0)',
        '/body/DocFragment[4]/body/p[1]',
        0.4,
        3,
      );

      scheduledRetryDelays.length = 0;
      pendingRetryCallbacks.length = 0;

      harness.emitNetworkChange({ connected: false, connectionType: 'wifi' });
      await waitForCondition(() => scheduledRetryDelays.length === 1);
      expect(scheduledRetryDelays).toEqual([500]);
      expect(harness.files.has('covers/primary/s1-v10-c101.img')).toBe(false);

      fixture.setDropConnections(false);
      const holdRecoveryUpload = createDeferred<void>();
      const holdRecoveryCatalog = createDeferred<void>();
      const recoveryProbeInFlight = createDeferred<void>();
      let seenInFlightCalls = 0;
      vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
        if (options.url.includes('/api/Reader/progress')) {
          seenInFlightCalls += 1;
          if (seenInFlightCalls === 2) recoveryProbeInFlight.resolve();
          await holdRecoveryUpload.promise;
        } else if (options.url.includes('/api/Series/v2')) {
          seenInFlightCalls += 1;
          if (seenInFlightCalls === 2) recoveryProbeInFlight.resolve();
          await holdRecoveryCatalog.promise;
        }
        return defaultNativeRequest(options);
      });

      fixture.requests.length = 0;
      pendingRetryCallbacks.shift()!();
      await recoveryProbeInFlight.promise;
      await new Promise((resolve) => originalSetTimeout(resolve, 40));

      // Before retry I/O resolves, kavitaUnreachable is STILL true: zero cover downloads and
      // unreachable banner still present.
      expect(container!.textContent).toContain('Kavita could not be reached');
      expect(fixture.requests.filter((item) => item.path.startsWith('/api/Image/'))).toHaveLength(
        0,
      );
      expect(harness.files.has('covers/primary/s1-v10-c101.img')).toBe(false);

      holdRecoveryUpload.resolve();
      holdRecoveryCatalog.resolve();
      vi.mocked(CapacitorHttp.request).mockImplementation(defaultNativeRequest);

      await waitForCondition(
        () =>
          fixture!.uploads.length === 1 &&
          harness.files.has('covers/primary/s1-v10-c101.img') &&
          !container!.textContent?.includes('Kavita could not be reached'),
      );
      expect(fixture.uploads[0]?.chapterId).toBe(101);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      vi.mocked(CapacitorHttp.request).mockImplementation(defaultNativeRequest);
    }
  });

  it('recovers from kavitaUnreachable on validated-to-unvalidated Wi-Fi and cellular VPN flips while ignoring duplicate status events', async () => {
    fixture = await startKavitaFixture('lan-key-1', { seriesCount: 1 });
    const database = await import('../database/database');
    const { saveApiKey } = await import('../native/credentials');
    const { default: Library } = await import('./Library.svelte');

    const server = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: fixture.baseUrl,
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    await saveApiKey(server.credentialRef, 'lan-key-1');
    await database.saveServer(server);

    const downloadedBook: BookRecord = {
      id: 'primary:1:101',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 101,
      title: 'LAN Odyssey',
      author: 'Author One',
      series: 'LAN Odyssey',
      descriptionHtml: null,
      format: 'epub',
      pages: 10,
      pagesRead: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: '2026-01-02T00:00:00.000Z',
      downloadPath: 'books/primary-1-101.epub',
      downloadStatus: 'available',
      fileSize: epubBytes.byteLength,
    };
    harness.files.set('books/primary-1-101.epub', epubBytes);
    await database.reconcileBooks('primary', [downloadedBook], {
      snapshotStartedAt: '2026-01-01T00:00:00.000Z',
    });
    await database.markDownloaded(
      downloadedBook.id,
      'books/primary-1-101.epub',
      epubBytes.byteLength,
    );
    await database.saveLocalProgress(
      downloadedBook,
      'epubcfi(/6/4!/4/4:0)',
      '/body/DocFragment[4]/body/p[1]',
      0.4,
      3,
    );

    // Start on validated public Wi-Fi away from home LAN: Kavita is unreachable.
    harness.networkStatus = { connected: true, connectionType: 'wifi' };
    fixture.setDropConnections(true);
    fixture.requests.length = 0;

    mountedComponent = mount(Library, {
      target: container!,
      props: {
        server,
        apiKey: 'lan-key-1',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await waitForCondition(
      () =>
        Boolean(container!.textContent?.includes('Kavita could not be reached')) &&
        Boolean(container!.textContent?.includes('failed and remains queued')),
    );

    // Duplicate validated Wi-Fi status events send zero requests.
    fixture.requests.length = 0;
    harness.emitNetworkChange({ connected: true, connectionType: 'wifi' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.requests).toHaveLength(0);

    // Roaming from validated public Wi-Fi to unvalidated home LAN Wi-Fi (or unvalidated Wi-Fi VPN)
    // flips validated true -> false and triggers automatic reconnect sync and cover caching.
    fixture.setDropConnections(false);
    harness.emitNetworkChange({ connected: false, connectionType: 'wifi' });

    await waitForCondition(
      () =>
        fixture!.uploads.length === 1 &&
        harness.files.has('covers/primary/s1-v10-c101.img') &&
        !container!.textContent?.includes('Kavita could not be reached') &&
        container!.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')
          ?.disabled === false,
    );
    expect(fixture.uploads[0]).toMatchObject({ chapterId: 101, pageNum: 4 });

    // Queue new reading progress, then switch to validated cellular while Kavita is unreachable:
    // active-to-active transport change attempts to flush queued progress and marks cellular unreachable.
    await database.saveLocalProgress(
      downloadedBook,
      'epubcfi(/6/4!/4/6:0)',
      '/body/DocFragment[6]/body/p[1]',
      0.6,
      5,
    );
    fixture.setDropConnections(true);
    fixture.requests.length = 0;
    harness.emitNetworkChange({ connected: true, connectionType: 'cellular' });
    await waitForCondition(
      () =>
        fixture!.requests.some((item) => item.path === '/api/Reader/progress') &&
        Boolean(container!.textContent?.includes('failed and remains queued')),
    );

    // Duplicate validated cellular events send zero requests.
    fixture.requests.length = 0;
    harness.emitNetworkChange({ connected: true, connectionType: 'cellular' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.requests).toHaveLength(0);

    // Connecting an unvalidated full-tunnel cellular VPN flips validated true -> false on cellular
    // and recovers Kavita automatically.
    fixture.setDropConnections(false);
    harness.emitNetworkChange({ connected: false, connectionType: 'cellular' });

    await waitForCondition(
      () =>
        fixture!.uploads.length === 2 &&
        !container!.textContent?.includes('Kavita could not be reached') &&
        container!.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')
          ?.disabled === false,
    );
    expect(fixture.uploads[1]).toMatchObject({ chapterId: 101, pageNum: 6 });

    // Also verify duplicate unvalidated cellular events stay quiet while unreachable.
    fixture.setDropConnections(true);
    container!.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')!.click();
    await waitForCondition(() =>
      Boolean(container!.textContent?.includes('Kavita could not be reached')),
    );
    fixture.requests.length = 0;
    harness.emitNetworkChange({ connected: false, connectionType: 'cellular' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.requests).toHaveLength(0);
  }, 15_000);

  it('recovers on app-switched foreground resume across split-tunnel Wi-Fi and cellular VPNs while enforcing monotonic and cooldown guards', async () => {
    fixture = await startKavitaFixture('lan-key-1', { seriesCount: 1 });
    const database = await import('../database/database');
    const { saveApiKey } = await import('../native/credentials');
    const { default: Library } = await import('./Library.svelte');

    const server = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: fixture.baseUrl,
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    await saveApiKey(server.credentialRef, 'lan-key-1');
    await database.saveServer(server);

    const downloadedBook: BookRecord = {
      id: 'primary:1:101',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 101,
      title: 'LAN Odyssey',
      author: 'Author One',
      series: 'LAN Odyssey',
      descriptionHtml: null,
      format: 'epub',
      pages: 10,
      pagesRead: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: '2026-01-02T00:00:00.000Z',
      downloadPath: 'books/primary-1-101.epub',
      downloadStatus: 'available',
      fileSize: epubBytes.byteLength,
    };
    harness.files.set('books/primary-1-101.epub', epubBytes);
    await database.reconcileBooks('primary', [downloadedBook], {
      snapshotStartedAt: '2026-01-01T00:00:00.000Z',
    });
    await database.markDownloaded(
      downloadedBook.id,
      'books/primary-1-101.epub',
      epubBytes.byteLength,
    );
    await database.saveLocalProgress(
      downloadedBook,
      'epubcfi(/6/4!/4/5:0)',
      '/body/DocFragment[5]/body/p[1]',
      0.5,
      4,
    );

    // Mount on validated public Wi-Fi before split-tunnel VPN is connected.
    harness.networkStatus = { connected: true, connectionType: 'wifi' };
    fixture.setDropConnections(true);
    fixture.requests.length = 0;

    mountedComponent = mount(Library, {
      target: container!,
      props: {
        server,
        apiKey: 'lan-key-1',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await waitForCondition(
      () =>
        Boolean(container!.textContent?.includes('Kavita could not be reached')) &&
        Boolean(container!.textContent?.includes('failed and remains queued')),
    );
    fixture.requests.length = 0;

    // Spurious active event without prior background transition must not probe.
    harness.emitAppState(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.requests).toHaveLength(0);

    // Background + resume while VPN is still disconnected runs ONE bounded syncAndRefresh probe,
    // fails, keeps kavitaUnreachable true, and schedules zero retry timers.
    harness.emitAppState(false);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(fixture.requests).toHaveLength(0);

    harness.emitAppState(true);
    await waitForCondition(() => fixture!.requests.length === 3);
    expect([...fixture.requests.map((item) => item.path)].sort()).toEqual([
      '/api/Library/libraries',
      '/api/Reader/get-progress',
      '/api/Reader/get-progress',
    ]);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fixture.requests).toHaveLength(3);
    expect(container!.textContent).toContain('Kavita could not be reached');
    fixture.requests.length = 0;

    // Monotonic guard: duplicate active event without a new background transition sends zero probes,
    // even after cooldown has elapsed.
    harness.clockOffsetMs += 6_000;
    harness.emitAppState(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.requests).toHaveLength(0);

    // Reset offset to within the 5_000ms window from the first probe to verify cooldown suppression:
    // rapid app switch within RESUME_PROBE_COOLDOWN_MS sends zero probes.
    harness.clockOffsetMs = 1_000;
    harness.emitAppState(false);
    harness.emitAppState(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.requests).toHaveLength(0);

    // User switches to VPN app, connects a split-tunnel VPN on Wi-Fi (NetworkStatus stays
    // { connected: true, connectionType: 'wifi' }, so NetworkPlugin suppresses networkStatusChange),
    // and switches back after cooldown.
    harness.emitAppState(false);
    fixture.setDropConnections(false);
    harness.clockOffsetMs += 6_000;
    harness.emitAppState(true);

    await waitForCondition(
      () =>
        fixture!.uploads.length === 1 &&
        harness.files.has('covers/primary/s1-v10-c101.img') &&
        !container!.textContent?.includes('Kavita could not be reached') &&
        container!.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')
          ?.disabled === false,
    );
    expect(fixture.uploads[0]).toMatchObject({ chapterId: 101, pageNum: 5 });

    // Healthy reachability guard: when kavitaUnreachable is false, foreground resume sends zero probes.
    fixture.requests.length = 0;
    harness.clockOffsetMs += 6_000;
    harness.emitAppState(false);
    harness.emitAppState(true);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fixture.requests).toHaveLength(0);

    // Also verify app-switched full-tunnel cellular VPN recovery where status stays
    // { connected: true, connectionType: 'cellular' }.
    await database.saveLocalProgress(
      downloadedBook,
      'epubcfi(/6/4!/4/7:0)',
      '/body/DocFragment[7]/body/p[1]',
      0.7,
      6,
    );
    fixture.setDropConnections(true);
    fixture.requests.length = 0;
    harness.emitNetworkChange({ connected: true, connectionType: 'cellular' });
    await waitForCondition(
      () =>
        fixture!.requests.some((item) => item.path === '/api/Reader/progress') &&
        Boolean(container!.textContent?.includes('failed and remains queued')),
    );
    fixture.requests.length = 0;

    harness.emitAppState(false);
    fixture.setDropConnections(false);
    harness.clockOffsetMs += 6_000;
    harness.emitAppState(true);

    await waitForCondition(
      () =>
        fixture!.uploads.length === 2 &&
        !container!.textContent?.includes('Kavita could not be reached') &&
        container!.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')
          ?.disabled === false,
    );
    expect(fixture.uploads[1]).toMatchObject({ chapterId: 101, pageNum: 7 });

    // Offline guard: when connectionType is none (offline), foreground resume sends zero probes.
    harness.emitNetworkChange({ connected: false, connectionType: 'none' });
    await waitForCondition(() =>
      Boolean(container!.textContent?.includes('No network connection')),
    );
    harness.clockOffsetMs += 6_000;
    fixture.requests.length = 0;
    harness.emitAppState(false);
    harness.emitAppState(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.requests).toHaveLength(0);
  }, 15_000);

  it('sequences Library resume recovery before Reader auto-sync so an open book with saved initialCfi adopts remote progress unless navigated locally', async () => {
    harness.useRealReader = true;

    fixture = await startKavitaFixture('lan-key-1', { seriesCount: 1 });
    // Seed remote Kavita progress ahead at page 8 on another device.
    fixture.uploads.push({
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 101,
      pageNum: 8,
      bookScrollId: '/body/DocFragment[8]/body/p[4]',
    });

    const database = await import('../database/database');
    const { saveApiKey } = await import('../native/credentials');
    const { default: Library } = await import('./Library.svelte');

    const server = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: fixture.baseUrl,
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    await saveApiKey(server.credentialRef, 'lan-key-1');
    await database.saveServer(server);
    await database.setPreference('syncFurthest', 'true');
    await database.setPreference('reader.autoSyncLatest', 'true');

    const downloadedBook: BookRecord = {
      id: 'primary:1:101',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 101,
      title: 'LAN Odyssey',
      author: 'Author One',
      series: 'LAN Odyssey',
      descriptionHtml: null,
      format: 'epub',
      pages: 10,
      pagesRead: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: '2026-01-02T00:00:00.000Z',
      downloadPath: 'books/primary-1-101.epub',
      downloadStatus: 'available',
      fileSize: epubBytes.byteLength,
    };
    harness.files.set('books/primary-1-101.epub', epubBytes);
    await database.reconcileBooks('primary', [downloadedBook], {
      snapshotStartedAt: '2026-01-01T00:00:00.000Z',
    });
    await database.markDownloaded(
      downloadedBook.id,
      'books/primary-1-101.epub',
      epubBytes.byteLength,
    );
    // Persist synced local reading progress so initialCfi is non-null when opening offline/unreachable.
    await database.saveLocalProgress(
      downloadedBook,
      'epubcfi(/6/4!/4/2:0)',
      '/body/DocFragment[2]/body/p[1]',
      0.2,
      1,
    );
    harness.database!.exec('DELETE FROM sync_queue; UPDATE reading_state SET pending_sync = 0;');

    harness.networkStatus = { connected: true, connectionType: 'wifi' };
    fixture.setDropConnections(true);
    fixture.requests.length = 0;

    mountedComponent = mount(Library, {
      target: container!,
      props: {
        server,
        apiKey: 'lan-key-1',
        theme: 'vintage',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await waitForCondition(() =>
      Boolean(container!.textContent?.includes('Kavita could not be reached')),
    );
    fixture.requests.length = 0;

    // Open the downloaded book while Kavita is unreachable: remote open-check is skipped,
    // and real Reader.svelte opens at the saved local CFI.
    container!
      .querySelector<HTMLButtonElement>('[data-book-id="primary:1:101"] [data-book-open]')!
      .click();
    await waitForCondition(() => harness.readerSessionOpenCalls.length === 1);
    expect(harness.readerSessionOpenCalls[0]).toEqual({
      initialCfi: 'epubcfi(/6/4!/4/2:0)',
      initialXpath: '/body/DocFragment[2]/body/p[1]',
      initialPercentage: 0.2,
    });

    // Spurious foreground event while Reader is open without prior backgrounding must not sync.
    harness.emitAppState(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fixture.requests).toHaveLength(0);
    expect(harness.displayServerLocationCalls).toHaveLength(0);

    // Switch to VPN app, connect VPN, and resume Reader: Library recovers reachability first,
    // then Reader's resume auto-sync fetches and adopts remote progress even though initialCfi was non-null.
    harness.emitAppState(false);
    fixture.setDropConnections(false);
    harness.clockOffsetMs += 6_000;
    harness.emitAppState(true);

    await waitForCondition(() => harness.displayServerLocationCalls.length === 1);
    expect(harness.displayServerLocationCalls).toEqual(['/body/DocFragment[8]/body/p[4]']);
    await waitForCondition(async () => {
      const state = await database.getReadingState(downloadedBook.id);
      const storedBook = await database.getBookById(downloadedBook.id);
      return (
        state?.xpath === '/body/DocFragment[8]/body/p[4]' &&
        state.percentage === 0.8 &&
        !state.pendingSync &&
        storedBook?.pagesRead === 8 &&
        fixture!.requests.some((item) => item.path === '/api/Series/series-detail')
      );
    });

    // Next, if Kavita goes unreachable again and the user navigates locally during the session,
    // foreground resume recovers reachability and flushes local progress without jumping to server XPath.
    fixture.setDropConnections(true);
    await expect(harness.readerProps!.onSyncLatest!(true)).rejects.toThrow(
      'Kavita could not be reached',
    );
    harness.displayServerLocationCalls.length = 0;

    harness.onReaderRelocated?.(
      {
        cfi: 'epubcfi(/6/4!/4/9:0)',
        xpath: '/body/DocFragment[9]/body/p[1]',
        href: 'chapter-9.xhtml',
        percentage: 0.9,
        spineIndex: 8,
        pageIndex: 0,
        pageCount: 1,
      },
      'navigation',
    );
    await waitForCondition(
      () => harness.database!.prepare('SELECT * FROM sync_queue').all().length === 1,
    );

    harness.emitAppState(false);
    fixture.setDropConnections(false);
    harness.clockOffsetMs += 6_000;
    fixture.requests.length = 0;
    harness.emitAppState(true);

    await waitForCondition(
      () =>
        fixture!.uploads.some((item) => item.pageNum === 9) &&
        harness.database!.prepare('SELECT * FROM sync_queue').all().length === 0 &&
        fixture!.requests.some((item) => item.path === '/api/Series/series-detail'),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(harness.displayServerLocationCalls).toHaveLength(0);
  }, 15_000);

  it('rejects stale reachability confirmations and disconnect-during-probe races after native offline status', async () => {
    fixture = await startKavitaFixture('lan-key-1', { seriesCount: 2 });
    harness.networkStatus = { connected: true, connectionType: 'wifi' };

    const { FileTransfer } = await import('@capacitor/file-transfer');
    const { Network } = await import('@capacitor/network');
    const database = await import('../database/database');
    const { saveApiKey } = await import('../native/credentials');
    const { AppPrivateTransfer } = await import('../native/private-transfer');
    const { default: Library } = await import('./Library.svelte');

    const server: ServerConfig = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: fixture.baseUrl,
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    await saveApiKey(server.credentialRef, 'lan-key-1');
    await database.saveServer(server);

    const bookOne: BookRecord = {
      id: 'primary:1:101',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 101,
      title: 'LAN Odyssey',
      author: 'Author One',
      series: 'LAN Odyssey',
      descriptionHtml: null,
      format: 'epub',
      pages: 10,
      pagesRead: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: '2026-01-02T00:00:00.000Z',
      downloadPath: 'books/primary-1-101.epub',
      downloadStatus: 'available',
      fileSize: epubBytes.byteLength,
    };
    harness.files.set(bookOne.downloadPath!, epubBytes);
    await database.reconcileBooks('primary', [bookOne], {
      snapshotStartedAt: '2026-01-01T00:00:00.000Z',
    });
    await database.markDownloaded(bookOne.id, bookOne.downloadPath!, epubBytes.byteLength);

    try {
      mountedComponent = mount(Library, {
        target: container!,
        props: {
          server,
          apiKey: 'lan-key-1',
          theme: 'vintage',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerChange: vi.fn(),
          onServerDeleted: vi.fn(),
        },
      });

      await waitForCondition(
        () =>
          Boolean(
            container!.querySelector('button[aria-label="Refresh library"]:not(:disabled)'),
          ) &&
          Boolean(container!.querySelector('img[src*="covers/primary/s1-v10-c101.img"]')) &&
          Boolean(container!.querySelector('img[src*="covers/primary/s2-v20-c202.img"]')),
      );

      // 1. Go offline, queue reading progress in Reader, and return to Library.
      harness.emitNetworkChange({ connected: false, connectionType: 'none' });
      await waitForCondition(
        () => container!.textContent?.includes('No network connection') === true,
      );
      fixture.requests.length = 0;

      container!
        .querySelector<HTMLButtonElement>('[data-book-id="primary:1:101"] [data-book-open]')!
        .click();
      await waitForCondition(() => harness.readerProps !== null);
      harness.readerProps!.onRelocated({
        cfi: 'epubcfi(/6/4!/4/4:0)',
        xpath: '/body/DocFragment[2]/body/p[1]',
        percentage: 0.5,
        spineIndex: 1,
      });
      container!.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
      await waitForCondition(() => harness.readerProps === null);
      expect(fixture.requests).toHaveLength(0);

      // 2. Stale reachability confirmation while already offline:
      // A cellular handover event starts a native status check while offline, then native status
      // reports offline again before the stale probe resolves as cellular.
      const staleCellularConfirmation = createDeferred<ConnectionStatus>();
      vi.mocked(Network.getStatus).mockImplementationOnce(() => staleCellularConfirmation.promise);
      for (const listener of harness.networkListeners) {
        listener({ connected: false, connectionType: 'cellular' });
      }
      await waitForCondition(() => vi.mocked(Network.getStatus).mock.calls.length > 0);

      // Second offline observation arrives while reachability.offline is already true.
      harness.emitNetworkChange({ connected: false, connectionType: 'none' });
      staleCellularConfirmation.resolve({ connected: true, connectionType: 'cellular' });
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(fixture.requests).toHaveLength(0);
      expect(container!.textContent).toContain('No network connection');

      // 3. Stale cached lastKnownNativeStatus across WebView online event / settle check:
      // Native cellular is recorded while navigator.onLine is false, then OS drops to 'none' before
      // navigator.onLine flips to true and window 'online' fires.
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
      harness.networkStatus = { connected: false, connectionType: 'cellular' };
      for (const listener of harness.networkListeners) {
        listener({ connected: false, connectionType: 'cellular' });
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(fixture.requests).toHaveLength(0);

      // OS silently becomes 'none' before WebView dispatches 'online'.
      harness.networkStatus = { connected: false, connectionType: 'none' };
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
      window.dispatchEvent(new Event('online'));
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(fixture.requests).toHaveLength(0);
      expect(container!.textContent).toContain('No network connection');

      // 4. Disconnect-during-probe on active download admission + handover probe:
      // Reconnect cleanly first, queue another progress update, open book actions, then disconnect
      // while both probeDownloadTransport() and a native handover probe await Network.getStatus().
      harness.emitNetworkChange({ connected: false, connectionType: 'wifi' });
      await waitForCondition(
        () =>
          fixture!.uploads.length === 1 &&
          fixture!.requests.filter((request) => request.path === '/api/Series/series-detail')
            .length === 2 &&
          Boolean(
            container!.querySelector('button[aria-label="Refresh library"]:not(:disabled)'),
          ) &&
          !container!.textContent?.includes('No network connection'),
      );
      fixture.requests.length = 0;
      vi.mocked(AppPrivateTransfer.downloadFile).mockClear();
      vi.mocked(FileTransfer.downloadFile).mockClear();

      await database.saveLocalProgress(
        bookOne,
        'epubcfi(/6/4!/4/6:0)',
        '/body/DocFragment[3]/body/p[1]',
        0.6,
        2,
      );

      container!
        .querySelector<HTMLButtonElement>(
          '[data-book-id="primary:2:202"] button:not([data-book-open])',
        )!
        .click();
      await waitForCondition(() =>
        Boolean(container!.querySelector('[aria-labelledby="book-actions-title"]')),
      );

      const pendingDownloadProbe = createDeferred<ConnectionStatus>();
      const pendingHandoverProbe = createDeferred<ConnectionStatus>();
      let probeCount = 0;
      vi.mocked(Network.getStatus).mockImplementation(async () => {
        probeCount += 1;
        if (probeCount === 1) return pendingDownloadProbe.promise;
        if (probeCount === 2) return pendingHandoverProbe.promise;
        return { ...harness.networkStatus };
      });

      container!
        .querySelectorAll<HTMLButtonElement>(
          '[aria-labelledby="book-actions-title"] .grid button',
        )[1]!
        .click();
      for (const listener of harness.networkListeners) {
        listener({ connected: false, connectionType: 'cellular' });
      }
      await waitForCondition(() => probeCount === 2);

      // Native offline status arrives while both probes are in flight.
      harness.emitNetworkChange({ connected: false, connectionType: 'none' });
      pendingDownloadProbe.resolve({ connected: false, connectionType: 'wifi' });
      pendingHandoverProbe.resolve({ connected: false, connectionType: 'wifi' });
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(fixture.requests).toHaveLength(0);
      expect(AppPrivateTransfer.downloadFile).not.toHaveBeenCalled();
      expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
      expect(container!.textContent).toContain('No network connection');
    } finally {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
      vi.mocked(Network.getStatus).mockImplementation(async () => ({ ...harness.networkStatus }));
    }
  }, 15_000);

  it('rejects /api/Series/v2, /api/Reader/progress, and EPUB downloads on disconnect-at-dispatch and syncs on reconnect', async () => {
    fixture = await startKavitaFixture('lan-key-1', { seriesCount: 2 });
    harness.networkStatus = { connected: false, connectionType: 'wifi' };

    const { CapacitorHttp } = await import('@capacitor/core');
    const { FileTransfer } = await import('@capacitor/file-transfer');
    const { Network } = await import('@capacitor/network');
    const database = await import('../database/database');
    const { saveApiKey } = await import('../native/credentials');
    const { AppPrivateTransfer } = await import('../native/private-transfer');
    const { default: Library } = await import('./Library.svelte');

    const server: ServerConfig = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: fixture.baseUrl,
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    await saveApiKey(server.credentialRef, 'lan-key-1');
    await database.saveServer(server);

    const bookOne: BookRecord = {
      id: 'primary:1:101',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 101,
      title: 'LAN Odyssey',
      author: 'Author One',
      series: 'LAN Odyssey',
      descriptionHtml: null,
      format: 'epub',
      pages: 10,
      pagesRead: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: '2026-01-02T00:00:00.000Z',
      downloadPath: 'books/primary-1-101.epub',
      downloadStatus: 'available',
      fileSize: epubBytes.byteLength,
    };
    harness.files.set(bookOne.downloadPath!, epubBytes);
    await database.reconcileBooks('primary', [bookOne], {
      snapshotStartedAt: '2026-01-01T00:00:00.000Z',
    });
    await database.markDownloaded(bookOne.id, bookOne.downloadPath!, epubBytes.byteLength);

    try {
      mountedComponent = mount(Library, {
        target: container!,
        props: {
          server,
          apiKey: 'lan-key-1',
          theme: 'vintage',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerChange: vi.fn(),
          onServerDeleted: vi.fn(),
        },
      });

      await waitForCondition(
        () =>
          Boolean(
            container!.querySelector('button[aria-label="Refresh library"]:not(:disabled)'),
          ) &&
          Boolean(container!.querySelector('[data-book-id="primary:2:202"] [data-book-open]')) &&
          Boolean(container!.querySelector('img[src*="covers/primary/s1-v10-c101.img"]')) &&
          Boolean(container!.querySelector('img[src*="covers/primary/s2-v20-c202.img"]')),
      );

      // 1. Queue reading progress and simulate disconnect-at-dispatch on both /api/Reader/progress
      // (which runs without an AbortSignal) and /api/Series/v2:
      // Both flows pass synchronous/cached admission checks, while queued microtasks emit native
      // offline status right before KavitaClient's settled-generation dispatch check runs.
      await database.saveLocalProgress(
        bookOne,
        'epubcfi(/6/4!/4/8:0)',
        '/body/DocFragment[2]/body/p[1]',
        0.5,
        1,
      );
      fixture.requests.length = 0;
      fixture.uploads.length = 0;
      vi.mocked(CapacitorHttp.request).mockClear();
      vi.mocked(AppPrivateTransfer.downloadFile).mockClear();
      vi.mocked(FileTransfer.downloadFile).mockClear();

      container!.querySelector<HTMLButtonElement>('button[aria-label="Refresh library"]')!.click();
      harness.emitAppState(false);
      queueMicrotask(() => {
        queueMicrotask(() => {
          queueMicrotask(() => {
            harness.emitNetworkChange({ connected: false, connectionType: 'none' });
          });
        });
      });

      await waitForCondition(
        () => container!.textContent?.includes('No network connection') === true,
      );
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(CapacitorHttp.request).not.toHaveBeenCalled();
      expect(fixture.requests).toHaveLength(0);
      const queuedAfterDispatchDisconnect = harness
        .database!.prepare('SELECT book_id, attempt_count, last_error FROM sync_queue')
        .all() as Array<{ book_id: string; attempt_count: number; last_error: string | null }>;
      expect(queuedAfterDispatchDisconnect).toEqual([
        { book_id: bookOne.id, attempt_count: 0, last_error: null },
      ]);

      // 2. Reconnect to unvalidated Wi-Fi: queued progress uploads and catalog refreshes cleanly.
      vi.mocked(Network.getStatus).mockImplementation(async () => ({ ...harness.networkStatus }));
      harness.emitNetworkChange({ connected: false, connectionType: 'wifi' });
      await waitForCondition(
        () =>
          fixture!.uploads.length === 1 &&
          fixture!.requests.filter((request) => request.path === '/api/Series/series-detail')
            .length === 2 &&
          Boolean(
            container!.querySelector('button[aria-label="Refresh library"]:not(:disabled)'),
          ) &&
          !container!.textContent?.includes('No network connection'),
      );
      expect(fixture.uploads[0]).toMatchObject({
        chapterId: 101,
        pageNum: 2,
        bookScrollId: '/body/DocFragment[2]/body/p[1]',
      });

      // 3. Disconnect-at-dispatch for EPUB download via action menu (probeDownloadTransport resolves
      // Wi-Fi, then queued microtasks emit 'none' right before native transfer dispatch):
      fixture.requests.length = 0;
      vi.mocked(CapacitorHttp.request).mockClear();
      vi.mocked(AppPrivateTransfer.downloadFile).mockClear();
      vi.mocked(FileTransfer.downloadFile).mockClear();

      container!
        .querySelector<HTMLButtonElement>(
          '[data-book-id="primary:2:202"] button:not([data-book-open])',
        )!
        .click();
      await waitForCondition(() =>
        Boolean(container!.querySelector('[aria-labelledby="book-actions-title"]')),
      );

      let downloadProbeCalls = 0;
      vi.mocked(Network.getStatus).mockImplementation(async () => {
        downloadProbeCalls += 1;
        if (downloadProbeCalls === 1) {
          queueMicrotask(() => {
            queueMicrotask(() => {
              queueMicrotask(() => {
                harness.emitNetworkChange({ connected: false, connectionType: 'none' });
              });
            });
          });
        }
        return { ...harness.networkStatus };
      });

      container!
        .querySelectorAll<HTMLButtonElement>(
          '[aria-labelledby="book-actions-title"] .grid button',
        )[1]!
        .click();

      await waitForCondition(
        () => container!.textContent?.includes('No network connection') === true,
      );
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(CapacitorHttp.request).not.toHaveBeenCalled();
      expect(AppPrivateTransfer.downloadFile).not.toHaveBeenCalled();
      expect(FileTransfer.downloadFile).not.toHaveBeenCalled();
      expect(fixture.requests).toHaveLength(0);
    } finally {
      vi.mocked(Network.getStatus).mockImplementation(async () => ({ ...harness.networkStatus }));
    }
  }, 15_000);
});
