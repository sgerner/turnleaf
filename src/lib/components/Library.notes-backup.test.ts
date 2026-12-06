// @vitest-environment jsdom

import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionStatus } from '@capacitor/network';
import type * as DatabaseModule from '../database/database';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as ThemesModule from '../themes/themes';

const platformState = vi.hoisted(() => ({
  native: true,
  browserDepth: 0,
  platform: 'android' as 'android' | 'ios' | 'web',
  mockExportAndroidJson: vi.fn<
    (options: {
      fileName: string;
      content: string;
    }) => Promise<{ exported: boolean; fileName?: string }>
  >(async ({ fileName }) => ({ exported: true, fileName })),
  mockExportIosJson: vi.fn<
    (options: {
      filename: string;
      json: string;
    }) => Promise<{ exported: boolean; fileName?: string }>
  >(async ({ filename }) => ({ exported: true, fileName: filename })),
  mockGetNetworkStatus: vi.fn<() => Promise<ConnectionStatus>>(async () => ({
    connected: false,
    connectionType: 'none',
  })),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => platformState.native && platformState.browserDepth === 0,
    getPlatform: () => platformState.platform,
    convertFileSrc: (url: string) => url,
  },
  registerPlugin: () => ({}),
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: platformState.mockGetNetworkStatus,
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => {}) })),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => {}) })),
    exitApp: vi.fn(async () => {}),
  },
}));

vi.mock('../native/private-transfer', () => ({
  AppPrivateTransfer: {
    downloadFile: vi.fn(),
    cancelTransfer: vi.fn(async () => {}),
    exportMarkdown: vi.fn(),
    exportJson: platformState.mockExportAndroidJson,
    exportText: vi.fn(),
    addListener: vi.fn(async () => ({ remove: async () => {} })),
  },
}));

vi.mock('../native/ios-note-export', () => ({
  IOSNoteExport: {
    exportMarkdown: vi.fn(),
    exportJson: platformState.mockExportIosJson,
    exportText: vi.fn(),
  },
}));

vi.mock('../native/credentials', () => ({
  removeApiKey: vi.fn(async () => {}),
  saveApiKey: vi.fn(async () => {}),
}));

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    ...actual,
    cacheCover: vi.fn(),
    clearCoverCache: vi.fn(async () => {}),
    clearDownloadedBooks: vi.fn(async () => {}),
    cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
    deleteDownloadedEpub: vi.fn(async () => {}),
    deleteDownloadedEpubs: async (paths: readonly string[]) => ({
      removedPaths: [...new Set(paths)],
      failedPaths: [],
    }),
    listDownloadedEpubs: vi.fn(async () => null),
    verifyDownloadedEpub: vi.fn(),
  };
});

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

// Keep database.ts on its fast in-memory/localStorage test backing while Library.svelte sees native/web platform flags
vi.mock('../database/database', async () => {
  platformState.browserDepth += 1;
  const actual = await vi.importActual<typeof DatabaseModule>('../database/database');
  platformState.browserDepth -= 1;
  const wrapBrowserCall = <Args extends unknown[], Result>(
    fn: (...args: Args) => Promise<Result>,
  ) => {
    return async (...args: Args): Promise<Result> => {
      platformState.browserDepth += 1;
      try {
        return await fn(...args);
      } finally {
        platformState.browserDepth -= 1;
      }
    };
  };
  return {
    ...actual,
    getBookById: wrapBrowserCall(actual.getBookById),
    getBookNoteMetadata: wrapBrowserCall(actual.getBookNoteMetadata),
    getBooks: wrapBrowserCall(actual.getBooks),
    getPreferences: wrapBrowserCall(actual.getPreferences),
    getPreferencesByPrefix: wrapBrowserCall(actual.getPreferencesByPrefix),
    getReadingState: wrapBrowserCall(actual.getReadingState),
    getSeriesSyncState: wrapBrowserCall(actual.getSeriesSyncState),
    getServer: wrapBrowserCall(actual.getServer),
    getSyncStatus: wrapBrowserCall(actual.getSyncStatus),
    reconcileBooks: wrapBrowserCall(actual.reconcileBooks),
    resetLocalDatabase: wrapBrowserCall(actual.resetLocalDatabase),
    restoreReadingNotesBackup: wrapBrowserCall(actual.restoreReadingNotesBackup),
    saveServer: wrapBrowserCall(actual.saveServer),
    setPreference: wrapBrowserCall(actual.setPreference),
    setPreferences: wrapBrowserCall(actual.setPreferences),
  };
});

import {
  getPreferencesByPrefix,
  reconcileBooks,
  resetLocalDatabase,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import { createLibraryFingerprint, serializeServerIdentityBinding } from '../kavita/connection';
import {
  annotationsPreferenceKey,
  bookmarksPreferenceKey,
  createReadingNotesServerFingerprint,
  parseReadingNotesBackup,
  READING_NOTE_PREFERENCE_PREFIXES,
  serializeReadingNotesBackup,
} from '../reader/notes-backup';
import Library from './Library.svelte';

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length(): number {
    return this.values.size;
  }
  clear(): void {
    this.values.clear();
  }
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

function makeBook(
  overrides: Partial<BookRecord> & Pick<BookRecord, 'id' | 'serverId'>,
): BookRecord {
  return {
    libraryId: 1,
    seriesId: 1,
    volumeId: 1,
    chapterId: 10,
    fileId: 100,
    title: 'Sample Book',
    author: 'Ursula K. Le Guin',
    series: 'Hainish Cycle',
    descriptionHtml: null,
    format: 'epub',
    pages: 220,
    pagesRead: 0,
    createdAt: '2026-09-01T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: 1_048_576,
    remoteAvailable: true,
    ...overrides,
  };
}

function findButton(root: ParentNode, label: string): HTMLButtonElement | undefined {
  return [...root.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.trim() === label,
  );
}

const sampleBookmark = {
  id: 'bm-1',
  cfi: 'epubcfi(/6/2!/4/2:0)',
  href: 'Text/ch1.xhtml',
  percentage: 0.2,
  label: 'Opening scene',
  savedAt: '2026-10-01T12:00:00.000Z',
};

const sampleAnnotation = {
  id: 'ann-1',
  cfi: 'epubcfi(/6/4!/4/2,/1:0,/1:10)',
  excerpt: 'Light is the left hand of darkness',
  note: 'Core theme',
  createdAt: '2026-10-01T12:05:00.000Z',
};

describe('Settings reading notes backup export, verification, confirmation, and catalog restore', () => {
  let host: HTMLDivElement;
  let mounted: ReturnType<typeof mount> | null = null;

  beforeEach(async () => {
    Element.prototype.animate ??= (() => {
      const animation = {
        onfinish: null as (() => void) | null,
        cancel: () => {},
        finish: () => {},
      };
      queueMicrotask(() => animation.onfinish?.());
      return animation as unknown as Animation;
    }) as typeof Element.prototype.animate;

    platformState.native = true;
    platformState.platform = 'android';
    vi.stubGlobal('localStorage', new MemoryStorage());
    vi.stubGlobal('navigator', {
      ...window.navigator,
      clipboard: {
        writeText: vi.fn(async () => {}),
      },
    });
    await resetLocalDatabase();
    vi.clearAllMocks();
    platformState.mockExportAndroidJson.mockImplementation(async ({ fileName }) => ({
      exported: true,
      fileName,
    }));
    platformState.mockExportIosJson.mockImplementation(async ({ filename }) => ({
      exported: true,
      fileName: filename,
    }));
    platformState.mockGetNetworkStatus.mockResolvedValue({
      connected: false,
      connectionType: 'none',
    });

    document.body.innerHTML = '';
    host = document.createElement('div');
    document.body.append(host);
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  async function mountLibraryForPlatform(
    server: ServerConfig,
    platform: 'android' | 'ios' | 'web',
  ): Promise<void> {
    platformState.platform = platform;
    platformState.native = platform !== 'web';
    mounted = mount(Library, {
      target: host,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerChange: vi.fn(),
        onServerDeleted: vi.fn(),
      },
    });
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await tick();
  }

  async function openSettingsDialog(): Promise<HTMLElement> {
    const settingsBtn = host.querySelector<HTMLButtonElement>('[aria-label="Open settings"]');
    expect(settingsBtn).not.toBeNull();
    settingsBtn!.click();
    flushSync();
    await tick();
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    return dialog!;
  }

  it('provides native Export JSON backup and Copy JSON on Android and iOS, and displays a valid version 2 paste hint', async () => {
    const server: ServerConfig = {
      id: 'primary',
      displayName: 'Home Kavita',
      baseUrl: 'https://kavita.example.com',
      credentialRef: 'cred-primary',
      kavitaVersion: '0.8.8',
      lastConnectedAt: '2026-10-01T00:00:00.000Z',
    };
    const libraries = [{ id: 1, name: 'Books', type: 2 }];
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '7:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        libraries,
        verifiedAt: '2026-10-01T00:00:00.000Z',
      }),
    });
    const book = makeBook({ id: 'primary:1:10', serverId: 'primary', seriesId: 1, chapterId: 10 });
    await reconcileBooks(server.id, [book]);
    await setPreference(bookmarksPreferenceKey(book.id), JSON.stringify([sampleBookmark]));

    // 1. Android: both Export JSON backup and Copy JSON buttons exist with >= 44px (min-h-11) class
    await mountLibraryForPlatform(server, 'android');
    const androidDialog = await openSettingsDialog();
    const exportBtn = findButton(androidDialog, 'Export JSON backup');
    const copyBtn = findButton(androidDialog, 'Copy JSON');
    const pasteToggleBtn = findButton(androidDialog, 'Paste JSON backup');
    expect(exportBtn).toBeDefined();
    expect(copyBtn).toBeDefined();
    expect(exportBtn!.className).toContain('min-h-11');
    expect(copyBtn!.className).toContain('min-h-11');

    exportBtn!.click();
    await vi.waitFor(() => {
      expect(platformState.mockExportAndroidJson).toHaveBeenCalledTimes(1);
    });
    const exportedPayload = platformState.mockExportAndroidJson.mock.calls[0]![0];
    expect(exportedPayload.fileName).toMatch(/^turnleaf-reading-notes-\d{4}-\d{2}-\d{2}\.json$/);
    const parsedExport = parseReadingNotesBackup(exportedPayload.content);
    expect(parsedExport.version).toBe(2);
    expect(parsedExport.books).toHaveLength(1);
    await vi.waitFor(() => {
      expect(androidDialog.querySelector('[role="status"]')?.textContent).toContain(
        `Saved JSON backup as ${exportedPayload.fileName}.`,
      );
    });

    copyBtn!.click();
    await vi.waitFor(() => {
      expect(androidDialog.querySelector('[role="status"]')?.textContent).toBe(
        'Reading notes JSON copied to clipboard.',
      );
    });

    // Expanding Paste JSON backup displays a valid version 2 JSON placeholder
    pasteToggleBtn!.click();
    flushSync();
    const pasteField = androidDialog.querySelector<HTMLTextAreaElement>('textarea');
    expect(pasteField).not.toBeNull();
    const parsedPlaceholder = parseReadingNotesBackup(pasteField!.placeholder);
    expect(parsedPlaceholder.version).toBe(2);
    expect(parsedPlaceholder.books).toEqual([]);

    await unmount(mounted!);
    mounted = null;

    // 2. iOS: Export JSON backup invokes IOSNoteExport.exportJson
    await mountLibraryForPlatform(server, 'ios');
    const iosDialog = await openSettingsDialog();
    findButton(iosDialog, 'Export JSON backup')!.click();
    await vi.waitFor(() => {
      expect(platformState.mockExportIosJson).toHaveBeenCalledTimes(1);
    });
    expect(platformState.mockExportIosJson.mock.calls[0]![0].filename).toMatch(/\.json$/);
    expect(
      parseReadingNotesBackup(platformState.mockExportIosJson.mock.calls[0]![0].json).version,
    ).toBe(2);
  });

  it('passes backup verification after renaming a library or adding a second library, and restores across primary <-> server_<timestamp> for single and multi-file EPUBs', async () => {
    const initialLibraries = [{ id: 1, name: 'Books', type: 2 }];
    const exportedFingerprint = await createReadingNotesServerFingerprint(
      'https://kavita.example.com',
      {
        accountKey: '7:alice',
        libraryFingerprint: createLibraryFingerprint(initialLibraries),
      },
    );
    const rawFromPrimary = serializeReadingNotesBackup(
      [
        {
          bookId: 'primary:11:22',
          title: 'Single File Novel',
          author: 'Author',
          series: null,
          bookmarks: [sampleBookmark],
          annotations: [],
        },
        {
          bookId: 'primary:11:23:402',
          title: 'Omnibus Part 2',
          author: 'Author',
          series: 'Omnibus',
          bookmarks: [],
          annotations: [sampleAnnotation],
        },
      ],
      exportedFingerprint,
    );

    //Rotated server_<timestamp> after renaming library 1 ("Novels") and adding library 2 ("Light Novels")
    const rotatedServer: ServerConfig = {
      id: 'server_1760000000000',
      displayName: 'Home Kavita',
      baseUrl: 'https://kavita.example.com',
      credentialRef: 'cred-rotated',
      kavitaVersion: '0.8.8',
      lastConnectedAt: '2026-10-05T00:00:00.000Z',
    };
    const updatedLibraries = [
      { id: 1, name: 'Novels', type: 2 },
      { id: 2, name: 'Light Novels', type: 3 },
    ];
    await saveServer(rotatedServer, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: rotatedServer.id,
        accountKey: '7:alice',
        libraryFingerprint: createLibraryFingerprint(updatedLibraries),
        libraries: updatedLibraries,
        verifiedAt: '2026-10-05T00:00:00.000Z',
      }),
    });
    await reconcileBooks(rotatedServer.id, [
      makeBook({
        id: `${rotatedServer.id}:11:22`,
        serverId: rotatedServer.id,
        seriesId: 11,
        chapterId: 22,
        fileId: 300,
        multiFileChapter: false,
        title: 'Single File Novel',
      }),
      makeBook({
        id: `${rotatedServer.id}:11:23:401`,
        serverId: rotatedServer.id,
        seriesId: 11,
        chapterId: 23,
        fileId: 401,
        multiFileChapter: true,
        title: 'Omnibus Part 1',
      }),
      makeBook({
        id: `${rotatedServer.id}:11:23:402`,
        serverId: rotatedServer.id,
        seriesId: 11,
        chapterId: 23,
        fileId: 402,
        multiFileChapter: true,
        title: 'Omnibus Part 2',
      }),
    ]);

    await mountLibraryForPlatform(rotatedServer, 'android');
    const dialog = await openSettingsDialog();
    findButton(dialog, 'Paste JSON backup')!.click();
    flushSync();
    const textarea = dialog.querySelector<HTMLTextAreaElement>('textarea')!;
    textarea.value = rawFromPrimary;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    findButton(dialog, 'Restore pasted JSON')!.click();

    await vi.waitFor(() => {
      expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
        'Restored bookmarks and notes for 2 books.',
      );
    });
    expect(dialog.querySelector('#notes-backup-mismatch-title')).toBeNull();
    expect(dialog.querySelector('p[role="alert"]')).toBeNull();

    const stored = await getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES);
    expect(
      JSON.parse(stored.get(bookmarksPreferenceKey(`${rotatedServer.id}:11:22`)) ?? '[]'),
    ).toEqual([sampleBookmark]);
    expect(
      JSON.parse(stored.get(annotationsPreferenceKey(`${rotatedServer.id}:11:23:402`)) ?? '[]'),
    ).toEqual([sampleAnnotation]);
  });

  it('displays an inline confirmation before writing notes on serverFingerprint mismatch, skips missing books safely, and immediately refreshes retained offline books in Library', async () => {
    const server: ServerConfig = {
      id: 'primary',
      displayName: 'Home Kavita',
      baseUrl: 'https://kavita.example.com',
      credentialRef: 'cred-primary',
      kavitaVersion: '0.8.8',
      lastConnectedAt: '2026-10-06T00:00:00.000Z',
    };
    const libraries = [{ id: 1, name: 'Books', type: 2 }];
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '7:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        libraries,
        verifiedAt: '2026-10-06T00:00:00.000Z',
      }),
    });

    const activeBook = makeBook({
      id: 'primary:1:10',
      serverId: 'primary',
      seriesId: 1,
      chapterId: 10,
      title: 'Currently Available Book',
    });
    const retainedOfflineBook = makeBook({
      id: 'primary:2:20',
      serverId: 'primary',
      seriesId: 2,
      chapterId: 20,
      title: 'Retained Removed Book',
      remoteAvailable: false,
      downloadPath: null,
      downloadStatus: 'none',
    });
    // Persist retainedOfflineBook with remoteAvailable: false and no local data yet
    await reconcileBooks(server.id, [
      activeBook,
      { ...retainedOfflineBook, downloadPath: 'books/temp.epub', downloadStatus: 'available' },
    ]);
    await reconcileBooks(server.id, [activeBook]);
    // Clear its downloadPath in browser storage so remoteAvailable === false && hasLocalData === false initially
    const rawState = JSON.parse(window.localStorage.getItem('turnleaf_browser_database_v1')!);
    for (const row of rawState.books) {
      if (row.id === 'primary:2:20') {
        row.downloadPath = null;
        row.downloadStatus = 'none';
      }
    }
    window.localStorage.setItem('turnleaf_browser_database_v1', JSON.stringify(rawState));

    await mountLibraryForPlatform(server, 'android');
    // Initially retainedOfflineBook has remoteAvailable === false and hasLocalData === false, so it is hidden from displayableBooks
    expect(host.textContent).toContain('Currently Available Book');
    expect(host.textContent).not.toContain('Retained Removed Book');

    const foreignFingerprint = await createReadingNotesServerFingerprint(
      'https://other.example.com',
      {
        accountKey: '99:bob',
        libraryFingerprint: createLibraryFingerprint(libraries),
      },
    );
    const mismatchedBackupRaw = serializeReadingNotesBackup(
      [
        {
          bookId: 'server_1755555555555:2:20',
          title: 'Retained Removed Book',
          author: 'Author',
          series: null,
          bookmarks: [sampleBookmark],
          annotations: [sampleAnnotation],
        },
        {
          bookId: 'server_1755555555555:999:888',
          title: 'Completely Absent Book',
          author: null,
          series: null,
          bookmarks: [sampleBookmark],
          annotations: [],
        },
      ],
      foreignFingerprint,
    );

    const dialog = await openSettingsDialog();
    findButton(dialog, 'Paste JSON backup')!.click();
    flushSync();
    const textarea = dialog.querySelector<HTMLTextAreaElement>('textarea')!;
    textarea.value = mismatchedBackupRaw;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    findButton(dialog, 'Restore pasted JSON')!.click();

    // Inline confirmation card appears BEFORE any notes are written
    await vi.waitFor(() => {
      expect(dialog.querySelector('#notes-backup-mismatch-title')?.textContent).toBe(
        'Restore backup from another server or account?',
      );
    });
    const confirmBtn = findButton(dialog, 'Restore matching books');
    const cancelBtn = findButton(dialog, 'Cancel');
    expect(confirmBtn?.className).toContain('min-h-11');
    expect(cancelBtn?.className).toContain('min-h-11');
    expect((await getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES)).size).toBe(0);

    // Cancel aborts without writing notes
    cancelBtn!.click();
    flushSync();
    expect(dialog.querySelector('#notes-backup-mismatch-title')).toBeNull();
    expect((await getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES)).size).toBe(0);

    // Trigger again and confirm restore
    findButton(dialog, 'Restore pasted JSON')!.click();
    await vi.waitFor(() => {
      expect(findButton(dialog, 'Restore matching books')).toBeDefined();
    });
    findButton(dialog, 'Restore matching books')!.click();

    await vi.waitFor(() => {
      expect(dialog.querySelector('[role="status"]')?.textContent).toBe(
        'Restored bookmarks and notes for 1 book (1 missing book skipped).',
      );
    });

    const prefsAfter = await getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES);
    expect(JSON.parse(prefsAfter.get(bookmarksPreferenceKey('primary:2:20')) ?? '[]')).toEqual([
      sampleBookmark,
    ]);
    expect(prefsAfter.has(bookmarksPreferenceKey('primary:999:888'))).toBe(false);

    // Close Settings and verify Retained Removed Book immediately appears in displayableBooks without restarting!
    dialog.querySelector<HTMLButtonElement>('button[title="Close"]')!.click();
    flushSync();
    await tick();
    expect(host.textContent).toContain('Retained Removed Book');
    expect(host.textContent).not.toContain('Completely Absent Book');
  });
});
