// @vitest-environment jsdom

import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CapacitorCoreModule from '@capacitor/core';
import type { RestoredListenerEvent } from '@capacitor/app';
import type { ConnectionStatus } from '@capacitor/network';
import type * as DatabaseModule from '../database/database';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as ThemesModule from '../themes/themes';
import {
  createLibraryFingerprint,
  createRotatedServerId,
  serializeServerIdentityBinding,
  SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
} from '../kavita/connection';
import {
  annotationsPreferenceKey,
  bookmarksPreferenceKey,
  createReadingNotesServerBinding,
  NOTES_BACKUP_VERSION,
  READING_NOTE_PREFERENCE_PREFIXES,
  READING_NOTES_BACKUP_PLACEHOLDER,
  serializeReadingNotesBackup,
} from '../reader/notes-backup';

const {
  runtimeState,
  backListeners,
  restoredListeners,
  mockExportAndroidDocument,
  mockImportAndroidJsonDocument,
  mockExportIosDocument,
  mockRemoveApiKey,
  spyGetPreferences,
  spyGetPreferencesByPrefix,
  spyGetBooks,
  spyGetBookNoteMetadata,
} = vi.hoisted(() => ({
  runtimeState: {
    platform: 'web' as 'web' | 'android' | 'ios',
  },
  backListeners: [] as Array<() => void>,
  restoredListeners: new Set<(event: RestoredListenerEvent) => void>(),
  mockExportAndroidDocument: vi.fn(),
  mockImportAndroidJsonDocument: vi.fn(),
  mockExportIosDocument: vi.fn(),
  mockRemoveApiKey: vi.fn(async () => {}),
  spyGetPreferences: vi.fn<typeof DatabaseModule.getPreferences>(),
  spyGetPreferencesByPrefix: vi.fn<typeof DatabaseModule.getPreferencesByPrefix>(),
  spyGetBooks: vi.fn<typeof DatabaseModule.getBooks>(),
  spyGetBookNoteMetadata: vi.fn<typeof DatabaseModule.getBookNoteMetadata>(),
}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCoreModule>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => runtimeState.platform !== 'web',
      getPlatform: () => runtimeState.platform,
    },
  };
});

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn<() => Promise<ConnectionStatus>>(async () => ({
      connected: false,
      connectionType: 'none',
    })),
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => {}) })),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (eventName: string, callback: (payload?: never) => void) => {
      if (eventName === 'appRestoredResult') {
        const listener = callback as unknown as (payload: RestoredListenerEvent) => void;
        restoredListeners.add(listener);
        return {
          remove: vi.fn(async () => {
            restoredListeners.delete(listener);
          }),
        };
      }
      if (eventName === 'backButton') backListeners.push(callback as () => void);
      return {
        remove: vi.fn(async () => {
          const index = backListeners.indexOf(callback as () => void);
          if (index >= 0) backListeners.splice(index, 1);
        }),
      };
    }),
    exitApp: vi.fn(async () => {}),
  },
}));

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  spyGetPreferences.mockImplementation(actual.getPreferences);
  spyGetPreferencesByPrefix.mockImplementation(actual.getPreferencesByPrefix);
  spyGetBooks.mockImplementation(actual.getBooks);
  spyGetBookNoteMetadata.mockImplementation(actual.getBookNoteMetadata);
  return {
    ...actual,
    getPreferences: spyGetPreferences,
    getPreferencesByPrefix: spyGetPreferencesByPrefix,
    getBooks: spyGetBooks,
    getBookNoteMetadata: spyGetBookNoteMetadata,
  };
});

vi.mock('../native/private-transfer', () => ({
  AppPrivateTransfer: {
    downloadFile: vi.fn(),
    cancelTransfer: vi.fn(async () => {}),
    exportMarkdown: vi.fn(),
    exportDocument: mockExportAndroidDocument,
    exportText: vi.fn(),
    importJsonDocument: mockImportAndroidJsonDocument,
    addListener: vi.fn(async () => ({ remove: async () => {} })),
  },
}));

vi.mock('../native/ios-note-export', () => ({
  IOSNoteExport: {
    exportMarkdown: vi.fn(),
    exportDocument: mockExportIosDocument,
    exportText: vi.fn(),
  },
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
    deleteDownloadedEpubs: vi.fn(async () => ({ removedPaths: [], failedPaths: [] })),
    listDownloadedEpubs: vi.fn(async () => null),
    verifyDownloadedEpub: vi.fn(),
  };
});

vi.mock('../native/credentials', () => ({
  removeApiKey: mockRemoveApiKey,
  saveApiKey: vi.fn(async () => {}),
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

import { Network } from '@capacitor/network';
import {
  BROWSER_BOOKS_STORAGE_KEY,
  getPreferences,
  getPreferencesByPrefix,
  getReadingState,
  getSyncStatus,
  markSyncConflictHold,
  reconcileBooks,
  resetLocalDatabase,
  restoreReadingNotesBackupForCatalog,
  saveLocalProgress,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import {
  resetRestoredTransferCoordinator,
  startRestoredTransferListener,
} from '../native/restored-transfer';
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

async function flushUi(): Promise<void> {
  await tick();
  await Promise.resolve();
  await tick();
}

function makeServer(id = 'primary'): ServerConfig {
  return {
    id,
    displayName: 'Home Kavita',
    baseUrl: 'https://kavita.example.com',
    credentialRef: `cred_${id}`,
    kavitaVersion: '0.8.0',
    lastConnectedAt: '2026-10-01T00:00:00.000Z',
  };
}

function makeBook(serverId = 'primary'): BookRecord {
  return {
    id: `${serverId}:1:100:500`,
    serverId,
    libraryId: 1,
    seriesId: 1,
    volumeId: 10,
    chapterId: 100,
    fileId: 500,
    title: 'The Left Hand of Darkness',
    author: 'Ursula K. Le Guin',
    series: 'Hainish Cycle',
    descriptionHtml: null,
    chapterKey: 'isbn:9780441478125',
    pages: 300,
    pagesRead: 40,
    format: 'epub',
    createdAt: '2026-10-01T00:00:00.000Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
    remoteAvailable: true,
  };
}

describe('Library Settings reading notes backup and native export', () => {
  let target: HTMLDivElement;
  let component: ReturnType<typeof mount> | null = null;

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

    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: new MemoryStorage(),
    });
    runtimeState.platform = 'web';
    backListeners.length = 0;
    mockExportAndroidDocument.mockReset();
    mockExportIosDocument.mockReset();
    await resetLocalDatabase();
    target = document.createElement('div');
    document.body.appendChild(target);
  });

  afterEach(async () => {
    if (component) {
      await unmount(component);
      component = null;
    }
    target.remove();
  });

  function findButton(root: ParentNode, label: string): HTMLButtonElement | null {
    return (
      [...root.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent?.trim() === label,
      ) ?? null
    );
  }

  async function openSettingsDialog(activeServer: ServerConfig) {
    component = mount(Library, {
      target,
      props: {
        server: activeServer,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    await flushUi();
    const settingsBtn = target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]');
    expect(settingsBtn).not.toBeNull();
    settingsBtn?.click();
    await flushUi();
    const settingsDialog = target.querySelector<HTMLElement>(
      '[aria-labelledby="library-settings-title"]',
    );
    expect(settingsDialog).not.toBeNull();
    return settingsDialog!;
  }

  it('exports v3 JSON backup and chapter-grouped Markdown via Android SAF and iOS document pickers', async () => {
    const server = makeServer('primary');
    const book = makeBook('primary');
    const storedNotes = new Map<string, string>([
      [
        annotationsPreferenceKey(book.id),
        JSON.stringify([
          {
            id: 'ann-1',
            cfi: 'epubcfi(/6/4!/4/2)',
            excerpt: 'Light is the left hand of darkness',
            note: 'Key theme',
            chapter: 'Chapter 1',
            percentage: 0.12,
            createdAt: '2026-10-01T00:00:00.000Z',
          },
        ]),
      ],
    ]);
    spyGetPreferences.mockResolvedValue(new Map());
    spyGetPreferencesByPrefix.mockResolvedValue(storedNotes);
    spyGetBooks.mockResolvedValue([book]);
    spyGetBookNoteMetadata.mockResolvedValue([book]);

    // 1. Android SAF export for JSON and Markdown
    runtimeState.platform = 'android';
    mockExportAndroidDocument
      .mockResolvedValueOnce({ exported: true, fileName: 'turnleaf-reading-notes-2026-12-06.json' })
      .mockResolvedValueOnce({ exported: true, fileName: 'turnleaf-reading-notes-2026-12-06.md' });

    const androidDialog = await openSettingsDialog(server);
    expect(findButton(androidDialog, 'Export JSON backup')).not.toBeNull();
    expect(findButton(androidDialog, 'Export Markdown')).not.toBeNull();
    expect(findButton(androidDialog, 'Copy JSON backup')).not.toBeNull();

    findButton(androidDialog, 'Export JSON backup')?.click();
    await vi.waitFor(() => {
      expect(mockExportAndroidDocument).toHaveBeenCalledTimes(1);
    });
    const jsonCall = mockExportAndroidDocument.mock.calls[0]?.[0] as {
      fileName: string;
      content: string;
      mimeType: string;
    };
    expect(jsonCall.mimeType).toBe('application/json');
    expect(jsonCall.fileName).toMatch(/\.json$/);
    expect(JSON.parse(jsonCall.content)).toMatchObject({
      format: 'turnleaf-reading-notes',
      version: NOTES_BACKUP_VERSION,
    });
    await vi.waitFor(() => {
      expect(androidDialog.textContent).toContain(
        'Saved reading notes JSON backup as turnleaf-reading-notes-2026-12-06.json.',
      );
    });

    findButton(androidDialog, 'Export Markdown')?.click();
    await vi.waitFor(() => {
      expect(mockExportAndroidDocument).toHaveBeenCalledTimes(2);
    });
    const mdCall = mockExportAndroidDocument.mock.calls[1]?.[0] as {
      fileName: string;
      content: string;
      mimeType: string;
    };
    expect(mdCall.mimeType).toBe('text/markdown');
    expect(mdCall.fileName).toMatch(/\.md$/);
    expect(mdCall.content).toContain('## The Left Hand of Darkness');
    expect(mdCall.content).toContain('### Chapter 1');
    expect(mdCall.content).toContain('> Light is the left hand of darkness');

    await unmount(component!);
    component = null;

    // 2. iOS UIDocumentPicker export for JSON
    runtimeState.platform = 'ios';
    mockExportIosDocument.mockResolvedValueOnce({
      exported: true,
      fileName: 'turnleaf-reading-notes-2026-12-06.json',
    });
    const iosDialog = await openSettingsDialog(server);
    findButton(iosDialog, 'Export JSON backup')?.click();
    await vi.waitFor(() => {
      expect(mockExportIosDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          mimeType: 'application/json',
        }),
      );
    });
  });

  it('restores pasted v3 JSON across rotated server IDs, refreshes retained offline books immediately, and offers Export backup first on Delete server', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    spyGetPreferences.mockImplementation(actualDb.getPreferences);
    spyGetPreferencesByPrefix.mockImplementation(actualDb.getPreferencesByPrefix);
    spyGetBooks.mockImplementation(actualDb.getBooks);
    spyGetBookNoteMetadata.mockImplementation(actualDb.getBookNoteMetadata);

    const rotatedId = createRotatedServerId('primary');
    const server = makeServer(rotatedId);
    const syncedBook = makeBook(rotatedId);
    const retainedBook: BookRecord = {
      ...makeBook(rotatedId),
      id: `${rotatedId}:2:200:600`,
      seriesId: 2,
      chapterId: 200,
      fileId: 600,
      title: 'The Dispossessed',
      chapterKey: null,
      downloadPath: 'books/dispossessed.epub',
      downloadStatus: 'available',
    };
    await saveServer(server);
    await reconcileBooks(rotatedId, [syncedBook, retainedBook]);
    await reconcileBooks(rotatedId, [syncedBook]);
    // Clear downloadPath so retainedBook starts with remoteAvailable === false && hasLocalData === false
    const rawBooks = JSON.parse(window.localStorage.getItem(BROWSER_BOOKS_STORAGE_KEY)!);
    for (const row of rawBooks.books) {
      if (row.id === retainedBook.id) {
        delete row.downloadPath;
        delete row.downloadStatus;
      }
    }
    window.localStorage.setItem(BROWSER_BOOKS_STORAGE_KEY, JSON.stringify(rawBooks));

    const libraries = [
      { id: 1, name: 'Books', type: 1 },
      { id: 2, name: 'Added Library', type: 1 },
    ];
    await setPreference(
      SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
      serializeServerIdentityBinding({
        serverId: rotatedId,
        accountKey: '7:reader',
        libraryFingerprint: createLibraryFingerprint(libraries),
        libraries,
        verifiedAt: '2026-11-05T08:00:00.000Z',
      }),
    );

    const dialog = await openSettingsDialog(server);
    await vi.waitFor(() => {
      expect(target.textContent).toContain('The Left Hand of Darkness');
    });
    expect(target.textContent).not.toContain('The Dispossessed');

    findButton(dialog, 'Paste JSON backup')?.click();
    await flushUi();

    const textarea = dialog.querySelector<HTMLTextAreaElement>('textarea');
    expect(textarea?.getAttribute('placeholder')).toBe(READING_NOTES_BACKUP_PLACEHOLDER);

    // Backup created before library 2 was added and under `primary` namespace
    const binding = await createReadingNotesServerBinding(server.baseUrl, {
      accountKey: '7:reader',
      libraryFingerprint: '1:books:book',
    });
    const payload = serializeReadingNotesBackup(
      [
        {
          bookId: 'primary:1:100:500',
          title: 'The Left Hand of Darkness',
          author: 'Ursula K. Le Guin',
          series: 'Hainish Cycle',
          chapterKey: 'isbn:9780441478125',
          seriesId: 1,
          chapterId: 100,
          fileId: 500,
          bookmarks: [
            {
              id: 'bm-1',
              cfi: 'epubcfi(/6/2!/4/2)',
              href: 'chapter-1.xhtml',
              percentage: 0.2,
              label: 'Saved on previous install',
              savedAt: '2026-11-01T00:00:00.000Z',
            },
          ],
          annotations: [],
        },
        {
          bookId: 'primary:2:200:600',
          title: 'The Dispossessed',
          author: 'Ursula K. Le Guin',
          series: 'Hainish Cycle',
          seriesId: 2,
          chapterId: 200,
          fileId: 600,
          bookmarks: [
            {
              id: 'bm-retained-compat',
              cfi: 'epubcfi(/6/3!/4/2)',
              href: 'chapter-1.xhtml',
              percentage: 0.15,
              label: 'Retained book bookmark',
              savedAt: '2026-11-01T00:00:00.000Z',
            },
          ],
          annotations: [],
        },
        {
          bookId: 'primary:99:999:999',
          title: 'Not Synced Yet',
          author: 'Another Author',
          series: null,
          seriesId: 99,
          chapterId: 999,
          fileId: 999,
          bookmarks: [
            {
              id: 'bm-2',
              cfi: 'epubcfi(/6/4!/4/2)',
              href: 'chapter-2.xhtml',
              percentage: 0.5,
              label: 'Staged bookmark',
              savedAt: '2026-11-01T00:00:00.000Z',
            },
          ],
          annotations: [],
        },
        {
          bookId: 'other-server:77:777',
          title: 'other-server:77:777',
          author: null,
          series: null,
          bookmarks: [
            {
              id: 'bm-3',
              cfi: 'epubcfi(/6/6!/4/2)',
              href: 'chapter-3.xhtml',
              percentage: 0.7,
              label: 'Foreign bookmark',
              savedAt: '2026-11-01T00:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      binding,
    );

    textarea!.value = payload;
    textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const backupSection = dialog.querySelector<HTMLElement>(
      '[aria-labelledby="library-settings-notes-backup-title"]',
    )!;
    findButton(dialog, 'Restore pasted JSON')?.click();
    await vi.waitFor(() => {
      expect(backupSection.querySelector('[role="status"]')?.textContent).toContain(
        'Restored bookmarks and notes for 3 books (1 unsynced skipped).',
      );
    });
    expect(dialog.querySelector('#notes-backup-mismatch-title')).toBeNull();

    const prefs = await getPreferences([
      bookmarksPreferenceKey(syncedBook.id),
      bookmarksPreferenceKey(retainedBook.id),
      bookmarksPreferenceKey(`${rotatedId}:99:999:999`),
    ]);
    expect(JSON.parse(prefs.get(bookmarksPreferenceKey(syncedBook.id)) ?? '[]')).toHaveLength(1);
    expect(JSON.parse(prefs.get(bookmarksPreferenceKey(retainedBook.id)) ?? '[]')).toHaveLength(1);
    expect(prefs.has(bookmarksPreferenceKey(`${rotatedId}:99:999:999`))).toBe(false);
    const stagedAfterRestore = await actualDb.getStagedReadingNotes(rotatedId);
    expect(stagedAfterRestore).toHaveLength(1);
    expect(stagedAfterRestore[0]?.sourceBookId).toBe(`${rotatedId}:99:999:999`);
    expect(JSON.parse(stagedAfterRestore[0]!.bookmarksJson)).toHaveLength(1);

    // Retained offline book now has local notes and immediately appears in displayableBooks!
    expect(target.textContent).toContain('The Dispossessed');

    // Open Delete server confirmation: warns about note deletion and offers Export backup first
    findButton(dialog, 'Delete server')?.click();
    await flushUi();
    const confirmDialog = target.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(confirmDialog).not.toBeNull();
    expect(confirmDialog?.textContent).toContain('bookmarks, highlights, notes');
    await vi.waitFor(() => {
      expect(findButton(confirmDialog!, 'Export backup first')).not.toBeNull();
    });
  });

  it('restores unmatched v3 JSON backup in Settings before any book enters the catalog and promotes staged notes on sync', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    spyGetPreferences.mockImplementation(actualDb.getPreferences);
    spyGetPreferencesByPrefix.mockImplementation(actualDb.getPreferencesByPrefix);
    spyGetBooks.mockImplementation(actualDb.getBooks);
    spyGetBookNoteMetadata.mockImplementation(actualDb.getBookNoteMetadata);

    const rotatedId = createRotatedServerId('primary');
    const server = makeServer(rotatedId);
    // Save server with zero books in catalog (restoring before initial catalog sync completes)
    await saveServer(server);
    const libraries = [{ id: 1, name: 'Books', type: 1 }];
    await setPreference(
      SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
      serializeServerIdentityBinding({
        serverId: rotatedId,
        accountKey: '7:reader',
        libraryFingerprint: createLibraryFingerprint(libraries),
        libraries,
        verifiedAt: '2026-11-05T08:00:00.000Z',
      }),
    );

    const dialog = await openSettingsDialog(server);
    findButton(dialog, 'Paste JSON backup')?.click();
    await flushUi();

    const binding = await createReadingNotesServerBinding(server.baseUrl, {
      accountKey: '7:reader',
      libraryFingerprint: '1:books:book',
    });
    const payload = serializeReadingNotesBackup(
      [
        {
          bookId: 'primary:1:100:500',
          title: 'The Left Hand of Darkness',
          author: 'Ursula K. Le Guin',
          series: 'Hainish Cycle',
          chapterKey: 'isbn:9780441478125',
          seriesId: 1,
          chapterId: 100,
          fileId: 500,
          bookmarks: [
            {
              id: 'bm-pre-sync',
              cfi: 'epubcfi(/6/2!/4/2)',
              href: 'chapter-1.xhtml',
              percentage: 0.2,
              label: 'Restored before catalog sync',
              savedAt: '2026-11-01T00:00:00.000Z',
              updatedAt: '2026-11-12T08:00:00.000Z',
            },
          ],
          annotations: [
            {
              id: 'ann-pre-sync',
              cfi: 'epubcfi(/6/4!/4/2)',
              excerpt: 'Light is the left hand of darkness',
              note: 'Restored highlight before catalog sync',
              createdAt: '2026-11-01T00:00:00.000Z',
              updatedAt: '2026-11-12T08:00:00.000Z',
            },
          ],
        },
      ],
      binding,
    );

    const textarea = dialog.querySelector<HTMLTextAreaElement>('textarea')!;
    textarea.value = payload;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const backupSection = dialog.querySelector<HTMLElement>(
      '[aria-labelledby="library-settings-notes-backup-title"]',
    )!;
    findButton(dialog, 'Restore pasted JSON')?.click();
    await vi.waitFor(() => {
      expect(backupSection.querySelector('[role="status"]')?.textContent).toContain(
        'Restored bookmarks and notes for 1 book.',
      );
    });
    expect(dialog.querySelector('textarea')).toBeNull();

    // Verify staged notes exist in stagedReadingNotes (not preferences) before the book enters the catalog
    const stagedId = `${rotatedId}:1:100:500`;
    const stagedPrefs = await getPreferences([
      bookmarksPreferenceKey(stagedId),
      annotationsPreferenceKey(stagedId),
    ]);
    expect(stagedPrefs.size).toBe(0);
    const stagedRows = await actualDb.getStagedReadingNotes(rotatedId);
    expect(stagedRows).toHaveLength(1);
    expect(stagedRows[0]?.sourceBookId).toBe(stagedId);
    expect(JSON.parse(stagedRows[0]!.bookmarksJson)).toHaveLength(1);
    expect(JSON.parse(stagedRows[0]!.annotationsJson)).toHaveLength(1);

    // Book later enters the catalog with re-indexed Kavita IDs
    const reindexedBook: BookRecord = {
      ...makeBook(rotatedId),
      id: `${rotatedId}:88:880:990`,
      seriesId: 88,
      chapterId: 880,
      fileId: 990,
    };
    await reconcileBooks(rotatedId, [reindexedBook]);
    expect(await actualDb.getStagedReadingNotes(rotatedId)).toEqual([]);

    const promotedPrefs = await getPreferences([
      bookmarksPreferenceKey(reindexedBook.id),
      annotationsPreferenceKey(reindexedBook.id),
      bookmarksPreferenceKey(stagedId),
      annotationsPreferenceKey(stagedId),
    ]);
    expect(JSON.parse(promotedPrefs.get(bookmarksPreferenceKey(reindexedBook.id)) ?? '[]')).toEqual(
      [
        expect.objectContaining({
          label: 'Restored before catalog sync',
          updatedAt: '2026-11-12T08:00:00.000Z',
        }),
      ],
    );
    expect(
      JSON.parse(promotedPrefs.get(annotationsPreferenceKey(reindexedBook.id)) ?? '[]'),
    ).toEqual([
      expect.objectContaining({
        note: 'Restored highlight before catalog sync',
        updatedAt: '2026-11-12T08:00:00.000Z',
      }),
    ]);
    expect(promotedPrefs.has(bookmarksPreferenceKey(stagedId))).toBe(false);
    expect(promotedPrefs.has(annotationsPreferenceKey(stagedId))).toBe(false);
  });

  it('displays an inline confirmation before writing notes on server/account mismatch, skips unmatched foreign books without staging, and immediately refreshes retained offline books', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    spyGetPreferences.mockImplementation(actualDb.getPreferences);
    spyGetPreferencesByPrefix.mockImplementation(actualDb.getPreferencesByPrefix);
    spyGetBooks.mockImplementation(actualDb.getBooks);
    spyGetBookNoteMetadata.mockImplementation(actualDb.getBookNoteMetadata);

    const server = makeServer('primary');
    const libraries = [{ id: 1, name: 'Books', type: 1 }];
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '7:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        libraries,
        verifiedAt: '2026-11-05T08:00:00.000Z',
      }),
    });

    const activeBook = makeBook('primary');
    const retainedOfflineBook: BookRecord = {
      ...makeBook('primary'),
      id: 'primary:2:20:200',
      seriesId: 2,
      chapterId: 20,
      fileId: 200,
      title: 'Retained Removed Book',
      chapterKey: null,
      downloadPath: 'books/temp.epub',
      downloadStatus: 'available',
    };
    await reconcileBooks(server.id, [activeBook, retainedOfflineBook]);
    await reconcileBooks(server.id, [activeBook]);
    const rawBooks = JSON.parse(window.localStorage.getItem(BROWSER_BOOKS_STORAGE_KEY)!);
    for (const row of rawBooks.books) {
      if (row.id === retainedOfflineBook.id) {
        delete row.downloadPath;
        delete row.downloadStatus;
      }
    }
    window.localStorage.setItem(BROWSER_BOOKS_STORAGE_KEY, JSON.stringify(rawBooks));

    const dialog = await openSettingsDialog(server);
    await vi.waitFor(() => {
      expect(target.textContent).toContain('The Left Hand of Darkness');
    });
    expect(target.textContent).not.toContain('Retained Removed Book');

    const foreignBinding = await createReadingNotesServerBinding('https://other-kavita.example', {
      accountKey: '99:bob',
      libraryFingerprint: createLibraryFingerprint(libraries),
    });
    const mismatchedPayload = serializeReadingNotesBackup(
      [
        {
          bookId: 'server_1755555555555:88:880:990',
          title: 'Retained Removed Book',
          author: 'Ursula K. Le Guin',
          series: 'Hainish Cycle',
          seriesId: 88,
          chapterId: 880,
          fileId: 990,
          bookmarks: [
            {
              id: 'bm-mismatch-1',
              cfi: 'epubcfi(/6/2!/4/2)',
              href: 'chapter-1.xhtml',
              percentage: 0.2,
              label: 'Cross-server bookmark',
              savedAt: '2026-11-01T00:00:00.000Z',
            },
          ],
          annotations: [
            {
              id: 'ann-mismatch-1',
              cfi: 'epubcfi(/6/4!/4/2)',
              excerpt: 'Saved passage',
              note: 'Cross-server highlight',
              createdAt: '2026-11-01T00:00:00.000Z',
            },
          ],
        },
        {
          bookId: 'primary:999:888:777',
          title: 'Foreign Unmatched Primary Book',
          author: 'Other Author',
          series: null,
          seriesId: 999,
          chapterId: 888,
          fileId: 777,
          bookmarks: [
            {
              id: 'bm-foreign-primary',
              cfi: 'epubcfi(/6/6!/4/2)',
              href: 'chapter-2.xhtml',
              percentage: 0.4,
              label: 'Must not stage on mismatch',
              savedAt: '2026-11-01T00:00:00.000Z',
            },
          ],
          annotations: [],
        },
        {
          bookId: 'server_1755555555555:555:444',
          title: 'Completely Absent Book',
          author: null,
          series: null,
          bookmarks: [
            {
              id: 'bm-absent',
              cfi: 'epubcfi(/6/8!/4/2)',
              href: 'chapter-3.xhtml',
              percentage: 0.6,
              label: 'Also skipped',
              savedAt: '2026-11-01T00:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      foreignBinding,
    );

    findButton(dialog, 'Paste JSON backup')?.click();
    await flushUi();
    const textarea = dialog.querySelector<HTMLTextAreaElement>('textarea')!;
    textarea.value = mismatchedPayload;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    findButton(dialog, 'Restore pasted JSON')?.click();

    // Modal confirmation dialog appears over inert Settings BEFORE any notes are written
    await vi.waitFor(() => {
      const alertDialog = target.querySelector<HTMLElement>('[role="alertdialog"]');
      expect(alertDialog?.querySelector('h2')?.textContent?.trim()).toBe(
        'Restore backup from another server or account?',
      );
    });
    const alertDialog = target.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const settingsBackdrop = dialog.parentElement as HTMLElement | null;
    expect(
      Boolean(
        dialog.closest('[inert]') || settingsBackdrop?.inert || (dialog as HTMLElement).inert,
      ),
    ).toBe(true);
    const confirmBtn = findButton(alertDialog, 'Restore matching books');
    const cancelBtn = findButton(alertDialog, 'Cancel');
    expect(confirmBtn?.className).toContain('min-h-11');
    expect(cancelBtn?.className).toContain('min-h-11');
    expect((await getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES)).size).toBe(0);

    // Cancel aborts with zero writes while keeping Settings, pasted JSON, and opener focus intact
    const restorePastedBtn = findButton(dialog, 'Restore pasted JSON');
    cancelBtn?.click();
    await flushUi();
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(dialog.isConnected).toBe(true);
    expect(dialog.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(mismatchedPayload);
    expect(document.activeElement).toBe(restorePastedBtn);
    expect((await getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES)).size).toBe(0);

    // Trigger again and confirm Escape closes only the modal prompt without clearing pasted JSON
    restorePastedBtn?.click();
    await vi.waitFor(() => {
      expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();
    });
    target
      .querySelector<HTMLElement>('[role="alertdialog"]')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    await flushUi();
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(dialog.isConnected).toBe(true);
    expect(dialog.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(mismatchedPayload);
    expect(document.activeElement).toBe(restorePastedBtn);

    // Trigger again and confirm Restore matching books
    restorePastedBtn?.click();
    await vi.waitFor(() => {
      expect(
        findButton(
          target.querySelector<HTMLElement>('[role="alertdialog"]')!,
          'Restore matching books',
        ),
      ).not.toBeNull();
    });
    findButton(
      target.querySelector<HTMLElement>('[role="alertdialog"]')!,
      'Restore matching books',
    )?.click();

    const backupSection = dialog.querySelector<HTMLElement>(
      '[aria-labelledby="library-settings-notes-backup-title"]',
    )!;
    await vi.waitFor(() => {
      expect(backupSection.querySelector('[role="status"]')?.textContent).toBe(
        'Restored bookmarks and notes for 1 book (2 unsynced skipped).',
      );
    });

    const prefsAfter = await getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES);
    expect(
      JSON.parse(prefsAfter.get(bookmarksPreferenceKey(retainedOfflineBook.id)) ?? '[]'),
    ).toHaveLength(1);
    expect(
      JSON.parse(prefsAfter.get(annotationsPreferenceKey(retainedOfflineBook.id)) ?? '[]'),
    ).toHaveLength(1);
    expect(prefsAfter.has(bookmarksPreferenceKey('primary:999:888:777'))).toBe(false);
    expect(prefsAfter.has(bookmarksPreferenceKey('primary:555:444'))).toBe(false);

    // Close Settings and verify Retained Removed Book immediately appears in Library without restarting
    dialog.querySelector<HTMLButtonElement>('button[title="Close"]')?.click();
    await flushUi();
    expect(target.textContent).toContain('Retained Removed Book');
    expect(target.textContent).not.toContain('Foreign Unmatched Primary Book');
    expect(target.textContent).not.toContain('Completely Absent Book');
  });

  it('reports no matching books after confirming mismatch restore when zero catalog books match', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    spyGetPreferences.mockImplementation(actualDb.getPreferences);
    spyGetPreferencesByPrefix.mockImplementation(actualDb.getPreferencesByPrefix);
    spyGetBooks.mockImplementation(actualDb.getBooks);
    spyGetBookNoteMetadata.mockImplementation(actualDb.getBookNoteMetadata);

    const server = makeServer('primary');
    const libraries = [{ id: 1, name: 'Books', type: 1 }];
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '7:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        libraries,
        verifiedAt: '2026-11-05T08:00:00.000Z',
      }),
    });
    await reconcileBooks(server.id, [makeBook('primary')]);

    const foreignBinding = await createReadingNotesServerBinding('https://other-kavita.example', {
      accountKey: '99:bob',
    });
    const unmatchedForeignPayload = serializeReadingNotesBackup(
      [
        {
          bookId: 'primary:999:888:777',
          title: 'Unrelated Foreign Book',
          author: 'Other Author',
          series: null,
          bookmarks: [
            {
              id: 'bm-unrelated',
              cfi: 'epubcfi(/6/2!/4/2)',
              href: 'chapter-1.xhtml',
              percentage: 0.2,
              label: 'Unrelated bookmark',
              savedAt: '2026-11-01T00:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      foreignBinding,
    );

    const dialog = await openSettingsDialog(server);
    findButton(dialog, 'Paste JSON backup')?.click();
    await flushUi();
    const textarea = dialog.querySelector<HTMLTextAreaElement>('textarea')!;
    textarea.value = unmatchedForeignPayload;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    findButton(dialog, 'Restore pasted JSON')?.click();

    await vi.waitFor(() => {
      const alertDialog = target.querySelector<HTMLElement>('[role="alertdialog"]');
      expect(alertDialog && findButton(alertDialog, 'Restore matching books')).not.toBeNull();
    });
    findButton(
      target.querySelector<HTMLElement>('[role="alertdialog"]')!,
      'Restore matching books',
    )?.click();

    const backupSection = dialog.querySelector<HTMLElement>(
      '[aria-labelledby="library-settings-notes-backup-title"]',
    )!;
    await vi.waitFor(() => {
      expect(backupSection.querySelector('p[role="alert"]')?.textContent).toBe(
        'This backup does not contain notes for the connected server.',
      );
    });
    expect((await getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES)).size).toBe(0);
  });

  it('enables pre-delete export when only local reading_state exists, exports v4 reading_state, and renders the inline restore summary card on cross-server Volume 1 restore', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    spyGetPreferences.mockImplementation(actualDb.getPreferences);
    spyGetPreferencesByPrefix.mockImplementation(actualDb.getPreferencesByPrefix);
    spyGetBooks.mockImplementation(actualDb.getBooks);
    spyGetBookNoteMetadata.mockImplementation(actualDb.getBookNoteMetadata);

    const server = makeServer('primary');
    const libraries = [{ id: 1, name: 'Light Novels', type: 1 }];
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '7:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        libraries,
        verifiedAt: '2026-11-05T08:00:00.000Z',
      }),
    });

    const spiceVol1: BookRecord = {
      ...makeBook('primary'),
      id: 'primary:101:1001',
      seriesId: 101,
      chapterId: 1001,
      fileId: 10001,
      title: 'Volume 1',
      author: 'Isuna Hasekura',
      series: 'Spice and Wolf',
      chapterKey: 'number:1',
    };
    const bookwormVol1: BookRecord = {
      ...makeBook('primary'),
      id: 'primary:202:2002',
      seriesId: 202,
      chapterId: 2002,
      fileId: 20002,
      title: 'Volume 1',
      author: 'Miya Kazuki',
      series: 'Ascendance of a Bookworm',
      chapterKey: 'number:1',
    };
    const omnibusPart1: BookRecord = {
      ...makeBook('primary'),
      id: 'primary:303:3003:30003',
      seriesId: 303,
      chapterId: 3003,
      fileId: 30003,
      fileName: 'Omnibus Box - Part 1.epub',
      title: 'Omnibus Box - Part 1.epub',
      author: null,
      series: 'Omnibus Collection',
      chapterKey: 'number:7',
      multiFileChapter: true,
      syncProgress: false,
    };
    await reconcileBooks(server.id, [spiceVol1, bookwormVol1, omnibusPart1]);

    // Save ONLY a local reading_state row (no bookmarks or annotations at all)
    await actualDb.saveLocalProgress(
      omnibusPart1,
      'epubcfi(/6/14!/4/2/1:0)',
      '/body/p[7]',
      0.68,
      7,
      'Chapter 7',
    );

    const dialog = await openSettingsDialog(server);

    // 1. Opening Delete server dialog shows "Export backup first" even with zero bookmarks/annotations
    findButton(dialog, 'Delete server')?.click();
    await flushUi();
    await vi.waitFor(() => {
      expect(findButton(target, 'Export backup first')).not.toBeNull();
    });
    findButton(target, 'Cancel')?.click();
    await flushUi();

    // 2. Copy JSON backup writes v4 backup containing readingState CFI, XPath, percentage, and timestamp
    let copiedBackupJson = '';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async (text: string) => {
          copiedBackupJson = text;
        }),
      },
    });
    findButton(dialog, 'Copy JSON backup')?.click();
    await vi.waitFor(() => {
      expect(copiedBackupJson).not.toBe('');
    });
    const exportedPayload = JSON.parse(copiedBackupJson) as {
      version: number;
      books: Array<{
        bookId: string;
        fileName?: string;
        readingState?: {
          cfi: string;
          xpath: string | null;
          percentage: number;
          chapterLabel?: string | null;
          localUpdatedAt: string;
        };
      }>;
    };
    expect(exportedPayload.version).toBe(5);
    expect(exportedPayload.books).toHaveLength(1);
    expect(exportedPayload.books[0]).toMatchObject({
      bookId: omnibusPart1.id,
      fileName: 'Omnibus Box - Part 1.epub',
      readingState: {
        cfi: 'epubcfi(/6/14!/4/2/1:0)',
        xpath: '/body/p[7]',
        percentage: 0.68,
        chapterLabel: 'Chapter 7',
      },
    });
    expect(exportedPayload.books[0]?.readingState?.localUpdatedAt).toBeTruthy();

    // 3. Cross-server restore with two "Volume 1" books across distinct series + multi-file readingState
    const foreignBinding = await createReadingNotesServerBinding('https://old-kavita.example', {
      accountKey: '42:migrator',
    });
    const crossServerJson = serializeReadingNotesBackup(
      [
        {
          bookId: 'primary:10:10',
          title: 'Volume 1',
          author: 'Isuna Hasekura',
          series: 'Spice and Wolf',
          chapterKey: 'number:1',
          readingState: {
            cfi: 'epubcfi(/6/8!/4/2)',
            xpath: '/body/p[4]',
            percentage: 0.42,
            chapterLabel: 'Chapter 4',
            localUpdatedAt: '2026-11-12T10:00:00.000Z',
          },
          bookmarks: [
            {
              id: 'bm-sw-1',
              cfi: 'epubcfi(/6/8!/4/2)',
              href: 'ch4.xhtml',
              percentage: 0.42,
              label: 'Holo quote',
              savedAt: '2026-11-12T10:00:00.000Z',
            },
          ],
          annotations: [],
        },
        {
          bookId: 'primary:20:20',
          title: 'Volume 1',
          author: 'Miya Kazuki',
          series: 'Ascendance of a Bookworm',
          chapterKey: 'number:1',
          bookmarks: [
            {
              id: 'bm-bw-1',
              cfi: 'epubcfi(/6/6!/4/2)',
              href: 'ch2.xhtml',
              percentage: 0.2,
              label: 'Myne note',
              savedAt: '2026-11-12T10:00:00.000Z',
            },
          ],
          annotations: [],
        },
        {
          bookId: 'primary:99:99',
          title: 'Unmatched Foreign Book',
          author: 'Unknown',
          series: null,
          bookmarks: [
            {
              id: 'bm-skip',
              cfi: 'epubcfi(/6/2!/4/2)',
              href: 'ch1.xhtml',
              percentage: 0.1,
              label: 'Skipped',
              savedAt: '2026-11-12T10:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      foreignBinding,
    );

    findButton(dialog, 'Paste JSON backup')?.click();
    await flushUi();
    const textarea = dialog.querySelector<HTMLTextAreaElement>('textarea')!;
    textarea.value = crossServerJson;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    findButton(dialog, 'Restore pasted JSON')?.click();

    await vi.waitFor(() => {
      const alertDialog = target.querySelector<HTMLElement>('[role="alertdialog"]');
      expect(alertDialog && findButton(alertDialog, 'Restore matching books')).not.toBeNull();
    });
    findButton(
      target.querySelector<HTMLElement>('[role="alertdialog"]')!,
      'Restore matching books',
    )?.click();

    await vi.waitFor(() => {
      const card = dialog.querySelector<HTMLElement>('[data-purpose="restore-summary-card"]');
      expect(card).not.toBeNull();
      expect(card?.textContent).toContain('Restored 2 books and 1 reading position');
      expect(card?.textContent).toContain('1 entry skipped');
      expect(card?.textContent).toContain('Spice and Wolf · Volume 1');
      expect(card?.textContent).toContain('Ascendance of a Bookworm · Volume 1');
      expect(card?.textContent).toContain('42%');
    });

    const restoredSpiceState = await actualDb.getReadingState(spiceVol1.id);
    expect(restoredSpiceState?.percentage).toBe(0.42);
    expect(restoredSpiceState?.cfi).toBe('epubcfi(/6/8!/4/2)');
  });

  it('routes Restore JSON backup through native SAF importJsonDocument on Android and restores recovery backups', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    spyGetPreferences.mockImplementation(actualDb.getPreferences);
    spyGetPreferencesByPrefix.mockImplementation(actualDb.getPreferencesByPrefix);
    spyGetBooks.mockImplementation(actualDb.getBooks);
    spyGetBookNoteMetadata.mockImplementation(actualDb.getBookNoteMetadata);

    const server = makeServer('primary');
    const libraries = [{ id: 1, name: 'Books', type: 1 }];
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '7:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        libraries,
        verifiedAt: '2026-11-05T08:00:00.000Z',
      }),
    });
    const book = makeBook('primary');
    await reconcileBooks(server.id, [book]);

    // Build a metadata-free startup-recovery backup bound to https://turnleaf.local
    const recoveryBinding = await createReadingNotesServerBinding('https://turnleaf.local');
    const recoveryPayload = serializeReadingNotesBackup(
      [
        {
          bookId: book.id,
          title: book.id,
          author: null,
          series: null,
          bookmarks: [],
          annotations: [
            {
              id: 'ann-recovery',
              cfi: 'epubcfi(/6/4!/4/2)',
              excerpt: 'Recovered passage',
              note: 'Restored via Android SAF',
              createdAt: '2026-11-01T00:00:00.000Z',
            },
          ],
        },
      ],
      recoveryBinding,
    );

    mockImportAndroidJsonDocument.mockReset();
    mockImportAndroidJsonDocument.mockResolvedValueOnce({ imported: false });
    mockImportAndroidJsonDocument.mockImplementationOnce(async () => {
      // Switch back to browser DB backing after native SAF picker resolves so JSDOM test executes browser storage.
      runtimeState.platform = 'web';
      return {
        imported: true,
        content: recoveryPayload,
        fileName: 'turnleaf-notes-recovery.json',
      };
    });

    const dialog = await openSettingsDialog(server);
    const restoreBtn = findButton(dialog, 'Restore JSON backup')!;
    runtimeState.platform = 'android';
    // First tap: user cancels SAF picker cleanly.
    restoreBtn.click();
    await flushUi();
    await vi.waitFor(() => {
      expect(mockImportAndroidJsonDocument).toHaveBeenCalledTimes(1);
      expect(restoreBtn.disabled).toBe(false);
    });
    const backupSection = dialog.querySelector<HTMLElement>(
      '[aria-labelledby="library-settings-notes-backup-title"]',
    )!;
    expect(backupSection.querySelector('p[role="alert"]')?.textContent?.trim() ?? '').toBe('');

    // Second tap: user picks the startup-recovery backup JSON.
    restoreBtn.click();
    await vi.waitFor(() => {
      expect(mockImportAndroidJsonDocument).toHaveBeenCalledTimes(2);
      const alertDialog = target.querySelector<HTMLElement>('[role="alertdialog"]');
      expect(alertDialog && findButton(alertDialog, 'Restore matching books')).not.toBeNull();
    });
    findButton(
      target.querySelector<HTMLElement>('[role="alertdialog"]')!,
      'Restore matching books',
    )?.click();

    await vi.waitFor(() => {
      expect(backupSection.querySelector('p[role="status"]')?.textContent).toContain(
        'Restored bookmarks and notes for 1 book.',
      );
    });
    const prefsAfter = await getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES);
    expect(prefsAfter.get(annotationsPreferenceKey(book.id))).toContain('Recovered passage');
  });

  it('parks focus on settingsDialog, blocks Settings dismissal while busy, restores focus to clicked export buttons, and keeps live regions mounted in place', async () => {
    const server = makeServer('primary');
    const book = makeBook('primary');
    const storedNotes = new Map<string, string>([
      [
        annotationsPreferenceKey(book.id),
        JSON.stringify([
          {
            id: 'ann-focus',
            cfi: 'epubcfi(/6/4!/4/2)',
            excerpt: 'Focus test passage',
            note: 'Focus test note',
            chapter: 'Chapter 1',
            percentage: 0.25,
            createdAt: '2026-10-01T00:00:00.000Z',
          },
        ]),
      ],
    ]);

    let resolvePendingRead: ((value: Map<string, string>) => void) | null = null;
    spyGetPreferences.mockResolvedValue(new Map());
    spyGetBookNoteMetadata.mockResolvedValue([book]);
    spyGetPreferencesByPrefix.mockImplementation(
      () =>
        new Promise<Map<string, string>>((resolve) => {
          resolvePendingRead = resolve;
        }),
    );

    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    runtimeState.platform = 'android';
    mockExportAndroidDocument.mockResolvedValue({
      exported: true,
      fileName: 'turnleaf-notes.json',
    });

    const dialog = await openSettingsDialog(server);
    const backupSection = dialog.querySelector<HTMLElement>(
      '[aria-labelledby="library-settings-notes-backup-title"]',
    )!;
    const statusRegion = backupSection.querySelector<HTMLParagraphElement>('p[role="status"]');
    const alertRegion = backupSection.querySelector<HTMLParagraphElement>('p[role="alert"]');
    expect(statusRegion).not.toBeNull();
    expect(alertRegion).not.toBeNull();
    expect(statusRegion?.textContent?.trim()).toBe('');
    expect(alertRegion?.textContent?.trim()).toBe('');
    expect(statusRegion?.className).not.toContain('mt-2');
    expect(alertRegion?.className).not.toContain('mt-2');

    const exportJsonBtn = findButton(dialog, 'Export JSON backup')!;
    const exportMdBtn = findButton(dialog, 'Export Markdown')!;
    const copyJsonBtn = findButton(dialog, 'Copy JSON backup')!;
    const closeBtn = dialog.querySelector<HTMLButtonElement>('button[title="Close"]')!;
    const backdrop = dialog.parentElement as HTMLElement;

    // 1. Export JSON backup: focus parks on settingsDialog while busy, and all dismissals are blocked
    exportJsonBtn.focus();
    expect(document.activeElement).toBe(exportJsonBtn);
    exportJsonBtn.click();
    await flushUi();

    expect(document.activeElement).toBe(dialog);
    expect(exportJsonBtn.disabled).toBe(true);
    expect(exportMdBtn.disabled).toBe(true);
    expect(copyJsonBtn.disabled).toBe(true);
    expect(closeBtn.disabled).toBe(true);

    // Attempt Escape, backdrop click, Close button, and Android Back while busy
    dialog.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    closeBtn.click();
    for (const listener of backListeners) listener();
    await flushUi();
    expect(dialog.isConnected).toBe(true);

    resolvePendingRead!(storedNotes);
    await vi.waitFor(() => {
      expect(statusRegion?.textContent).toContain(
        'Saved reading notes JSON backup as turnleaf-notes.json.',
      );
      expect(document.activeElement).toBe(exportJsonBtn);
    });
    expect(backupSection.querySelector('p[role="status"]')).toBe(statusRegion);
    expect(statusRegion?.className).toContain('mt-2');
    expect(closeBtn.disabled).toBe(false);

    // 2. Export Markdown: returns focus to Export Markdown button on failure and updates mounted alert region in place
    spyGetPreferencesByPrefix.mockRejectedValueOnce(new Error('DB read failed'));
    exportMdBtn.focus();
    exportMdBtn.click();
    await vi.waitFor(() => {
      expect(alertRegion?.textContent?.trim().length).toBeGreaterThan(0);
      expect(document.activeElement).toBe(exportMdBtn);
    });
    expect(backupSection.querySelector('p[role="alert"]')).toBe(alertRegion);
    expect(alertRegion?.className).toContain('mt-2');

    // 3. Copy JSON backup: returns focus to Copy JSON backup button on completion
    spyGetPreferencesByPrefix.mockResolvedValueOnce(storedNotes);
    copyJsonBtn.focus();
    copyJsonBtn.click();
    await vi.waitFor(() => {
      expect(statusRegion?.textContent).toContain('Reading notes JSON copied to clipboard.');
      expect(document.activeElement).toBe(copyJsonBtn);
    });
    expect(alertRegion?.textContent?.trim()).toBe('');
    expect(alertRegion?.className).not.toContain('mt-2');
  });

  it('restores focus to pasteRestoreToggleButton after compatible paste restore collapses the paste panel', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    spyGetPreferences.mockImplementation(actualDb.getPreferences);
    spyGetPreferencesByPrefix.mockImplementation(actualDb.getPreferencesByPrefix);
    spyGetBooks.mockImplementation(actualDb.getBooks);
    spyGetBookNoteMetadata.mockImplementation(actualDb.getBookNoteMetadata);

    const server = makeServer('primary');
    const libraries = [{ id: 1, name: 'Books', type: 1 }];
    const libraryFingerprint = createLibraryFingerprint(libraries);
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '7:alice',
        libraryFingerprint,
        libraries,
        verifiedAt: '2026-11-05T08:00:00.000Z',
      }),
    });
    const book = makeBook('primary');
    await reconcileBooks(server.id, [book]);

    const binding = await createReadingNotesServerBinding(server.baseUrl, {
      accountKey: '7:alice',
      libraryFingerprint,
    });
    const payload = serializeReadingNotesBackup(
      [
        {
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [
            {
              id: 'bm-paste-focus',
              cfi: 'epubcfi(/6/4!/4/2)',
              href: 'chapter-1.xhtml',
              percentage: 0.3,
              label: 'Focus fallback bookmark',
              savedAt: '2026-11-06T08:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      binding,
    );

    const dialog = await openSettingsDialog(server);
    const pasteToggleBtn = findButton(dialog, 'Paste JSON backup')!;
    pasteToggleBtn.click();
    await flushUi();

    const textarea = dialog.querySelector<HTMLTextAreaElement>('#settings-notes-paste-input')!;
    textarea.value = payload;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const restorePastedBtn = findButton(dialog, 'Restore pasted JSON')!;
    restorePastedBtn.focus();
    expect(document.activeElement).toBe(restorePastedBtn);
    restorePastedBtn.click();

    const backupSection = dialog.querySelector<HTMLElement>(
      '[aria-labelledby="library-settings-notes-backup-title"]',
    )!;
    await vi.waitFor(() => {
      expect(backupSection.querySelector('p[role="status"]')?.textContent).toContain(
        'Restored bookmarks and notes for 1 book.',
      );
      expect(dialog.querySelector('#settings-notes-paste-input')).toBeNull();
      expect(document.activeElement).toBe(pasteToggleBtn);
    });
    expect(document.activeElement).not.toBe(document.body);
  });

  it('locks notes backup actions across Android SAF importJsonDocument and restores focus to restoreFileBackupButton on cancel, error, and completion', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    spyGetPreferences.mockImplementation(actualDb.getPreferences);
    spyGetPreferencesByPrefix.mockImplementation(actualDb.getPreferencesByPrefix);
    spyGetBooks.mockImplementation(actualDb.getBooks);
    spyGetBookNoteMetadata.mockImplementation(actualDb.getBookNoteMetadata);

    const server = makeServer('primary');
    const libraries = [{ id: 1, name: 'Books', type: 1 }];
    const libraryFingerprint = createLibraryFingerprint(libraries);
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: '7:alice',
        libraryFingerprint,
        libraries,
        verifiedAt: '2026-11-05T08:00:00.000Z',
      }),
    });
    const book = makeBook('primary');
    await reconcileBooks(server.id, [book]);

    const binding = await createReadingNotesServerBinding(server.baseUrl, {
      accountKey: '7:alice',
      libraryFingerprint,
    });
    const payload = serializeReadingNotesBackup(
      [
        {
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [
            {
              id: 'bm-saf-lock',
              cfi: 'epubcfi(/6/4!/4/2)',
              href: 'chapter-1.xhtml',
              percentage: 0.4,
              label: 'SAF lock bookmark',
              savedAt: '2026-11-06T08:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      binding,
    );

    mockImportAndroidJsonDocument.mockReset();
    let resolvePicker:
      ((value: { imported: boolean; content?: string; fileName?: string }) => void) | null = null;
    let rejectPicker: ((error: Error) => void) | null = null;

    const dialog = await openSettingsDialog(server);
    const restoreBtn = findButton(dialog, 'Restore JSON backup')!;
    const exportJsonBtn = findButton(dialog, 'Export JSON backup')!;
    const closeBtn = dialog.querySelector<HTMLButtonElement>('button[title="Close"]')!;
    const backupSection = dialog.querySelector<HTMLElement>(
      '[aria-labelledby="library-settings-notes-backup-title"]',
    )!;

    // 1. Pending SAF picker disables all buttons, blocks duplicate picker / concurrent export / Back / Escape, and restores focus on cancel
    runtimeState.platform = 'android';
    mockImportAndroidJsonDocument.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePicker = resolve;
        }),
    );

    restoreBtn.focus();
    restoreBtn.click();
    await flushUi();

    expect(mockImportAndroidJsonDocument).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(dialog);
    expect(restoreBtn.disabled).toBe(true);
    expect(exportJsonBtn.disabled).toBe(true);
    expect(closeBtn.disabled).toBe(true);

    // Concurrent clicks and dismissals while SAF picker is open do nothing
    restoreBtn.click();
    exportJsonBtn.click();
    dialog.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    for (const listener of backListeners) listener();
    await flushUi();
    expect(mockImportAndroidJsonDocument).toHaveBeenCalledTimes(1);
    expect(mockExportAndroidDocument).not.toHaveBeenCalled();
    expect(dialog.isConnected).toBe(true);

    resolvePicker!({ imported: false });
    await vi.waitFor(() => {
      expect(restoreBtn.disabled).toBe(false);
      expect(document.activeElement).toBe(restoreBtn);
    });

    // 2. SAF picker error restores focus to restoreFileBackupButton and announces error
    mockImportAndroidJsonDocument.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPicker = reject;
        }),
    );
    restoreBtn.focus();
    restoreBtn.click();
    await flushUi();
    expect(document.activeElement).toBe(dialog);
    rejectPicker!(new Error('Selected file is too large (5 MiB limit)'));
    await vi.waitFor(() => {
      expect(backupSection.querySelector('p[role="alert"]')?.textContent?.trim()).not.toBe('');
      expect(document.activeElement).toBe(restoreBtn);
    });

    // 3. SAF picker completion holds busy lock through restore without re-entrancy early return and restores focus
    mockImportAndroidJsonDocument.mockImplementationOnce(async () => {
      runtimeState.platform = 'web';
      return {
        imported: true,
        content: payload,
        fileName: 'turnleaf-notes.json',
      };
    });
    restoreBtn.focus();
    restoreBtn.click();
    await vi.waitFor(() => {
      expect(backupSection.querySelector('p[role="status"]')?.textContent).toContain(
        'Restored bookmarks and notes for 1 book.',
      );
      expect(document.activeElement).toBe(restoreBtn);
    });
  });

  it('guards pickAndroidNotesBackupFile with notesBackupBusy against rapid repeated taps', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    spyGetPreferences.mockImplementation(actualDb.getPreferences);
    spyGetPreferencesByPrefix.mockImplementation(actualDb.getPreferencesByPrefix);
    spyGetBooks.mockImplementation(actualDb.getBooks);
    spyGetBookNoteMetadata.mockImplementation(actualDb.getBookNoteMetadata);

    const server = makeServer('primary');
    const libraries = [{ id: 1, name: 'Books', type: 1 }];
    const identity = {
      accountKey: '7:alice',
      libraryFingerprint: createLibraryFingerprint(libraries),
    };
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: identity.accountKey,
        libraryFingerprint: identity.libraryFingerprint,
        libraries,
        verifiedAt: '2026-11-05T08:00:00.000Z',
      }),
    });
    const book = makeBook('primary');
    await reconcileBooks(server.id, [book]);

    const binding = await createReadingNotesServerBinding(server.baseUrl, identity);
    const payload = serializeReadingNotesBackup(
      [
        {
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [],
          annotations: [
            {
              id: 'ann-busy-lock',
              cfi: 'epubcfi(/6/4!/4/2)',
              excerpt: 'Busy lock excerpt',
              note: 'Restored after single picker launch',
              createdAt: '2026-11-01T00:00:00.000Z',
            },
          ],
        },
      ],
      binding,
    );

    let resolvePicker!: (value: { imported: boolean; content?: string; fileName?: string }) => void;
    mockImportAndroidJsonDocument.mockReset();
    mockImportAndroidJsonDocument.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePicker = resolve;
        }),
    );

    const dialog = await openSettingsDialog(server);
    const restoreBtn = findButton(dialog, 'Restore JSON backup')!;
    runtimeState.platform = 'android';

    restoreBtn.click();
    restoreBtn.click();
    await tick();

    expect(mockImportAndroidJsonDocument).toHaveBeenCalledTimes(1);
    expect(restoreBtn.disabled).toBe(true);

    // Switch back to web DB backing before resolving so JSDOM executes browser storage restore.
    runtimeState.platform = 'web';
    resolvePicker({
      imported: true,
      content: payload,
      fileName: 'turnleaf-notes-backup.json',
    });

    const backupSection = dialog.querySelector<HTMLElement>(
      '[aria-labelledby="library-settings-notes-backup-title"]',
    )!;
    await vi.waitFor(() => {
      expect(backupSection.querySelector('p[role="status"]')?.textContent).toContain(
        'Restored bookmarks and notes for 1 book.',
      );
      expect(restoreBtn.disabled).toBe(false);
    });
    const prefsAfter = await getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES);
    expect(prefsAfter.get(annotationsPreferenceKey(book.id))).toContain('Busy lock excerpt');
  });

  it('delivers buffered appRestoredResult importJsonDocument events on Library mount and handles cancel and errors', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    spyGetPreferences.mockImplementation(actualDb.getPreferences);
    spyGetPreferencesByPrefix.mockImplementation(actualDb.getPreferencesByPrefix);
    spyGetBooks.mockImplementation(actualDb.getBooks);
    spyGetBookNoteMetadata.mockImplementation(actualDb.getBookNoteMetadata);

    const server = makeServer('primary');
    const libraries = [{ id: 1, name: 'Books', type: 1 }];
    const identity = {
      accountKey: '7:alice',
      libraryFingerprint: createLibraryFingerprint(libraries),
    };
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: server.id,
        accountKey: identity.accountKey,
        libraryFingerprint: identity.libraryFingerprint,
        libraries,
        verifiedAt: '2026-11-05T08:00:00.000Z',
      }),
    });
    const book = makeBook('primary');
    await reconcileBooks(server.id, [book]);

    const binding = await createReadingNotesServerBinding(server.baseUrl, identity);
    const payload = serializeReadingNotesBackup(
      [
        {
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [],
          annotations: [
            {
              id: 'ann-restored-buffer',
              cfi: 'epubcfi(/6/4!/4/2)',
              excerpt: 'Restored across process death',
              note: 'Buffered appRestoredResult payload',
              createdAt: '2026-11-01T00:00:00.000Z',
            },
          ],
        },
      ],
      binding,
    );

    const stopCoordinator = startRestoredTransferListener();
    try {
      await vi.waitFor(() => {
        expect(restoredListeners.size).toBe(1);
      });

      // Emit BEFORE Library.svelte mounts to simulate early Capacitor appRestoredResult delivery.
      for (const listener of restoredListeners) {
        listener({
          pluginId: 'AppPrivateTransfer',
          methodName: 'importJsonDocument',
          success: true,
          data: {
            imported: true,
            content: payload,
            fileName: 'restored-backup.json',
          },
        });
      }

      component = mount(Library, {
        target,
        props: {
          server,
          apiKey: 'secret-key',
          theme: 'fennec',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });

      await vi.waitFor(() => {
        const dialog = target.querySelector<HTMLElement>(
          '[aria-labelledby="library-settings-title"]',
        );
        const backupSection = dialog?.querySelector<HTMLElement>(
          '[aria-labelledby="library-settings-notes-backup-title"]',
        );
        expect(backupSection?.querySelector('p[role="status"]')?.textContent).toContain(
          'Restored bookmarks and notes for 1 book.',
        );
      });

      const dialog = target.querySelector<HTMLElement>(
        '[aria-labelledby="library-settings-title"]',
      )!;
      const backupSection = dialog.querySelector<HTMLElement>(
        '[aria-labelledby="library-settings-notes-backup-title"]',
      )!;
      const restoreBtn = findButton(dialog, 'Restore JSON backup')!;
      expect(restoreBtn.disabled).toBe(false);

      // Clean cancel produces no error alert and leaves notesBackupBusy false.
      for (const listener of restoredListeners) {
        listener({
          pluginId: 'AppPrivateTransfer',
          methodName: 'importJsonDocument',
          success: true,
          data: { imported: false },
        });
      }
      await tick();
      expect(backupSection.querySelector('p[role="alert"]')?.textContent?.trim() ?? '').toBe('');
      expect(restoreBtn.disabled).toBe(false);

      // Oversized failure displays size-limit alert in Settings.
      for (const listener of restoredListeners) {
        listener({
          pluginId: 'AppPrivateTransfer',
          methodName: 'importJsonDocument',
          success: false,
          error: { message: 'Selected JSON file exceeds the 5 MiB limit.' },
        });
      }
      await vi.waitFor(() => {
        expect(backupSection.querySelector('p[role="alert"]')?.textContent).toContain(
          'too large to import safely',
        );
      });

      // Generic read failure displays fileReadFailed alert in Settings.
      for (const listener of restoredListeners) {
        listener({
          pluginId: 'AppPrivateTransfer',
          methodName: 'importJsonDocument',
          success: false,
          error: { message: 'Could not read selected JSON document.' },
        });
      }
      await vi.waitFor(() => {
        expect(backupSection.querySelector('p[role="alert"]')?.textContent).toContain(
          'Could not read the selected backup file.',
        );
      });
    } finally {
      stopCoordinator();
      resetRestoredTransferCoordinator();
      restoredListeners.clear();
    }
  });

  it('surfaces restored exportDocument, exportMarkdown, and exportText outcomes and retryable errors', async () => {
    const server = makeServer('primary');
    await saveServer(server);

    const stopCoordinator = startRestoredTransferListener();
    try {
      await vi.waitFor(() => {
        expect(restoredListeners.size).toBe(1);
      });

      component = mount(Library, {
        target,
        props: {
          server,
          apiKey: 'secret-key',
          theme: 'fennec',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });
      await vi.waitFor(() => {
        expect(target.querySelector('[aria-label="Open settings"]')).not.toBeNull();
      });

      const emit = (event: RestoredListenerEvent): void => {
        for (const listener of restoredListeners) {
          listener(event);
        }
      };

      // Clean export cancel stays silent.
      emit({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportDocument',
        success: true,
        data: { exported: false },
      });
      await tick();
      expect(target.querySelector('[data-banner="status-message"]')).toBeNull();
      expect(target.querySelector('[data-banner="restored-export-error"]')).toBeNull();

      // Restored JSON export success surfaces saved filename.
      emit({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportDocument',
        success: true,
        data: { exported: true, fileName: 'my-notes-backup.json' },
      });
      await vi.waitFor(() => {
        expect(target.querySelector('[data-banner="status-message"]')?.textContent).toContain(
          'my-notes-backup.json',
        );
      });

      // Restored Markdown export success surfaces saved filename.
      emit({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportMarkdown',
        success: true,
        data: { exported: true, fileName: 'book-notes.md' },
      });
      await vi.waitFor(() => {
        expect(target.querySelector('[data-banner="status-message"]')?.textContent).toContain(
          'book-notes.md',
        );
      });

      // Restored diagnostics export success surfaces saved filename.
      emit({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportText',
        success: true,
        data: { exported: true, fileName: 'turnleaf-diagnostics-123.txt' },
      });
      await vi.waitFor(() => {
        expect(target.querySelector('[data-banner="status-message"]')?.textContent).toContain(
          'turnleaf-diagnostics-123.txt',
        );
      });

      // Restored diagnostics export failure shows a visible retryable alert banner.
      emit({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportText',
        success: false,
        error: { message: 'Could not export text file.' },
      });
      await vi.waitFor(() => {
        const alert = target.querySelector('[data-banner="restored-export-error"]');
        expect(alert?.textContent).toContain('Could not save the diagnostics log.');
      });

      // Restored backup export failure opens Settings and shows retryable alert in backup section.
      emit({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportDocument',
        success: false,
        error: { message: 'Could not export document.' },
      });
      await vi.waitFor(() => {
        const dialog = target.querySelector<HTMLElement>(
          '[aria-labelledby="library-settings-title"]',
        );
        const backupSection = dialog?.querySelector<HTMLElement>(
          '[aria-labelledby="library-settings-notes-backup-title"]',
        );
        expect(backupSection?.querySelector('p[role="alert"]')?.textContent).toContain(
          'Could not save the exported file.',
        );
      });
    } finally {
      stopCoordinator();
      resetRestoredTransferCoordinator();
      restoredListeners.clear();
    }
  });

  it('awaits a buffered appRestoredResult importJsonDocument restore before startup sync uploads queued progress', async () => {
    const server = makeServer('primary');
    const book = makeBook(server.id);
    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    await saveLocalProgress(book, 'epubcfi(/6/4!/4/2)', '/body/p[4]', 0.15, 1, 'Chapter 1');

    const queuedState = await getReadingState(book.id);
    expect(queuedState?.pendingSync).toBe(true);
    const newerUpdatedAt = new Date(Date.parse(queuedState!.localUpdatedAt) + 10_000).toISOString();
    const startupBackupBinding = await createReadingNotesServerBinding(server.baseUrl);
    const backupJson = serializeReadingNotesBackup(
      [
        {
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [],
          annotations: [],
          readingState: {
            cfi: 'epubcfi(/6/12!/4/2)',
            xpath: '/body/p[60]',
            percentage: 0.6,
            chapterLabel: 'Chapter 6',
            localUpdatedAt: newerUpdatedAt,
          },
        },
      ],
      startupBackupBinding,
    );

    const progressUploads: unknown[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/Reader/progress')) {
        progressUploads.push(init?.body ? JSON.parse(String(init.body)) : {});
        return new Response('{}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/Reader/get-progress')) {
        return new Response(
          JSON.stringify({
            libraryId: 1,
            seriesId: 1,
            volumeId: 10,
            chapterId: 100,
            pageNum: 0,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/Library/libraries')) {
        return new Response(JSON.stringify([{ id: 1, name: 'Books', type: 2 }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/Series/all-v2')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: true,
      connectionType: 'wifi',
    });

    const stopCoordinator = startRestoredTransferListener();
    try {
      await vi.waitFor(() => {
        expect(restoredListeners.size).toBe(1);
      });

      // Buffer the restored SAF import before Library mounts.
      for (const listener of restoredListeners) {
        listener({
          pluginId: 'AppPrivateTransfer',
          methodName: 'importJsonDocument',
          success: true,
          data: { imported: true, content: backupJson, fileName: 'restored-backup.json' },
        });
      }

      component = mount(Library, {
        target,
        props: {
          server,
          apiKey: 'secret-key',
          theme: 'fennec',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });

      await vi.waitFor(() => {
        expect(target.querySelector('[data-purpose="restore-summary-card"]')).not.toBeNull();
      });
      await flushUi();

      const afterState = await getReadingState(book.id);
      expect(afterState?.cfi).toBe('epubcfi(/6/12!/4/2)');
      expect(afterState?.pendingSync).toBe(false);
      expect((await getSyncStatus(server.id)).pendingCount).toBe(0);
      expect(progressUploads).toEqual([]);
    } finally {
      stopCoordinator();
      resetRestoredTransferCoordinator();
      restoredListeners.clear();
      fetchSpy.mockRestore();
      vi.mocked(Network.getStatus).mockResolvedValue({
        connected: false,
        connectionType: 'none',
      });
    }
  });

  it('defers reconnect progress sync while a server mismatch confirmation is active and replays after cancel', async () => {
    const server = makeServer('primary');
    const book = makeBook(server.id);
    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    await saveLocalProgress(book, 'epubcfi(/6/4!/4/2)', '/body/p[4]', 0.15, 1, 'Chapter 1');

    const foreignBinding = await createReadingNotesServerBinding(
      'https://other-kavita.example.com',
    );
    const foreignBackupJson = serializeReadingNotesBackup(
      [
        {
          bookId: 'other:1:100:500',
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [
            {
              id: 'bm-foreign',
              cfi: 'epubcfi(/6/6!/4/2)',
              href: 'chapter.xhtml',
              percentage: 0.3,
              label: 'Foreign bookmark',
              savedAt: '2026-10-02T00:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      foreignBinding,
    );

    const progressUploads: unknown[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/Reader/progress')) {
        progressUploads.push(init?.body ? JSON.parse(String(init.body)) : {});
        return new Response('{}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/Reader/get-progress')) {
        return new Response(
          JSON.stringify({
            libraryId: 1,
            seriesId: 1,
            volumeId: 10,
            chapterId: 100,
            pageNum: 0,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/Library/libraries')) {
        return new Response(JSON.stringify([{ id: 1, name: 'Books', type: 2 }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/Series/all-v2')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const networkListeners: Array<(status: ConnectionStatus) => void> = [];
    vi.mocked(Network.addListener).mockImplementation(async (_eventName, listener) => {
      networkListeners.push(listener as (status: ConnectionStatus) => void);
      return { remove: vi.fn(async () => {}) };
    });

    try {
      const settingsDialog = await openSettingsDialog(server);
      findButton(settingsDialog, 'Paste JSON backup')?.click();
      await flushUi();

      const textarea = settingsDialog.querySelector<HTMLTextAreaElement>(
        '#settings-notes-paste-input',
      );
      expect(textarea).not.toBeNull();
      textarea!.value = foreignBackupJson;
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
      await flushUi();

      findButton(settingsDialog, 'Restore pasted JSON')?.click();
      await vi.waitFor(() => {
        expect(findButton(target, 'Restore matching books')).not.toBeNull();
      });

      // Trigger reconnect while the mismatch confirmation dialog is open.
      vi.mocked(Network.getStatus).mockResolvedValue({
        connected: true,
        connectionType: 'wifi',
      });
      for (const listener of networkListeners) {
        listener({ connected: true, connectionType: 'wifi' });
      }
      await flushUi();
      await new Promise((resolve) => setTimeout(resolve, 30));

      expect(progressUploads).toHaveLength(0);

      // Cancel the mismatch prompt; deferred progress sync should replay automatically.
      const cancelButtons = [...target.querySelectorAll<HTMLButtonElement>('button')].filter(
        (btn) => btn.textContent?.trim() === 'Cancel',
      );
      expect(cancelButtons.length).toBeGreaterThan(0);
      cancelButtons.at(-1)?.click();

      await vi.waitFor(() => {
        expect(progressUploads).toHaveLength(1);
      });
    } finally {
      fetchSpy.mockRestore();
      vi.mocked(Network.getStatus).mockResolvedValue({
        connected: false,
        connectionType: 'none',
      });
      vi.mocked(Network.addListener).mockImplementation(async () => ({
        remove: vi.fn(async () => {}),
      }));
    }
  });

  it('refreshes sync status and immediately clears held conflict banners after backup restore', async () => {
    const server = makeServer('primary');
    const book = makeBook(server.id);
    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    await saveLocalProgress(book, 'epubcfi(/6/4!/4/2)', '/body/p[4]', 0.15, 1, 'Chapter 1');

    const queuedState = await getReadingState(book.id);
    expect(queuedState?.pendingSync).toBe(true);
    await markSyncConflictHold(
      book.id,
      {
        remote: {
          libraryId: 1,
          seriesId: 1,
          volumeId: 10,
          chapterId: 100,
          pageNum: 120,
          bookScrollId: '/body/p[120]',
          lastModifiedUtc: '2026-10-02T00:00:00.000Z',
        },
        baselinePageNum: null,
        baselineXpath: null,
        baselineUpdatedAt: null,
      },
      queuedState!.syncRevision ?? 1,
      queuedState!.localUpdatedAt,
    );

    const newerUpdatedAt = new Date(Date.parse(queuedState!.localUpdatedAt) + 10_000).toISOString();
    const conflictBackupBinding = await createReadingNotesServerBinding(server.baseUrl);
    const backupJson = serializeReadingNotesBackup(
      [
        {
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [],
          annotations: [],
          readingState: {
            cfi: 'epubcfi(/6/12!/4/2)',
            xpath: '/body/p[60]',
            percentage: 0.6,
            chapterLabel: 'Chapter 6',
            localUpdatedAt: newerUpdatedAt,
          },
        },
      ],
      conflictBackupBinding,
    );

    component = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await vi.waitFor(() => {
      expect(target.querySelector('[data-sync-conflict-banner]')).not.toBeNull();
    });

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')?.click();
    await flushUi();
    const settingsDialog = target.querySelector<HTMLElement>(
      '[aria-labelledby="library-settings-title"]',
    );
    expect(settingsDialog).not.toBeNull();

    findButton(settingsDialog!, 'Paste JSON backup')?.click();
    await flushUi();
    const textarea = settingsDialog!.querySelector<HTMLTextAreaElement>(
      '#settings-notes-paste-input',
    );
    textarea!.value = backupJson;
    textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    findButton(settingsDialog!, 'Restore pasted JSON')?.click();
    await vi.waitFor(() => {
      expect(target.querySelector('[data-purpose="restore-summary-card"]')).not.toBeNull();
    });

    // Held conflict banner should already be cleared without manual refresh.
    expect(target.querySelector('[data-sync-conflict-banner]')).toBeNull();
  });

  it('refreshes sync status and skips opening the conflict modal when reviewHeldConflict sees local.pendingSync is false', async () => {
    const server = makeServer('primary');
    const book = makeBook(server.id);
    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    await saveLocalProgress(book, 'epubcfi(/6/4!/4/2)', '/body/p[4]', 0.15, 1, 'Chapter 1');

    const queuedState = await getReadingState(book.id);
    await markSyncConflictHold(
      book.id,
      {
        remote: {
          libraryId: 1,
          seriesId: 1,
          volumeId: 10,
          chapterId: 100,
          pageNum: 120,
          bookScrollId: '/body/p[120]',
          lastModifiedUtc: '2026-10-02T00:00:00.000Z',
        },
        baselinePageNum: null,
        baselineXpath: null,
        baselineUpdatedAt: null,
      },
      queuedState!.syncRevision ?? 1,
      queuedState!.localUpdatedAt,
    );

    component = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });

    await vi.waitFor(() => {
      expect(target.querySelector('[data-review-conflict]')).not.toBeNull();
    });

    // Clear pendingSync out-of-band so the mounted banner is stale.
    const newerUpdatedAt = new Date(Date.parse(queuedState!.localUpdatedAt) + 10_000).toISOString();
    const { parseReadingNotesBackup } = await import('../reader/notes-backup');
    const staleBinding = await createReadingNotesServerBinding(server.baseUrl);
    await restoreReadingNotesBackupForCatalog(
      parseReadingNotesBackup(
        serializeReadingNotesBackup(
          [
            {
              bookId: book.id,
              title: book.title,
              author: book.author,
              series: book.series,
              bookmarks: [],
              annotations: [],
              readingState: {
                cfi: 'epubcfi(/6/12!/4/2)',
                xpath: '/body/p[60]',
                percentage: 0.6,
                localUpdatedAt: newerUpdatedAt,
              },
            },
          ],
          staleBinding,
        ),
      ),
      server.id,
    );

    target.querySelector<HTMLButtonElement>('[data-review-conflict]')?.click();

    await vi.waitFor(() => {
      expect(target.querySelector('[data-sync-conflict-banner]')).toBeNull();
    });
    expect(target.querySelector('[aria-labelledby="conflict-title"]')).toBeNull();
  });

  it('releases the restore barrier and resumes startup sync when a buffered importJsonDocument restore fails', async () => {
    const server = makeServer('primary');
    const book = makeBook(server.id);
    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    await saveLocalProgress(book, 'epubcfi(/6/4!/4/2)', '/body/p[4]', 0.15, 1, 'Chapter 1');

    const progressUploads: unknown[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/Reader/progress')) {
        progressUploads.push(init?.body ? JSON.parse(String(init.body)) : {});
        return new Response('{}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/Library/libraries')) {
        return new Response(JSON.stringify([{ id: 1, name: 'Books', type: 2 }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/Series/all-v2')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: true,
      connectionType: 'wifi',
    });

    const stopCoordinator = startRestoredTransferListener();
    try {
      await vi.waitFor(() => {
        expect(restoredListeners.size).toBe(1);
      });
      for (const listener of restoredListeners) {
        listener({
          pluginId: 'AppPrivateTransfer',
          methodName: 'importJsonDocument',
          success: true,
          data: {
            imported: true,
            content: '{not-valid-json',
            fileName: 'corrupt-backup.json',
          },
        });
      }

      component = mount(Library, {
        target,
        props: {
          server,
          apiKey: 'secret-key',
          theme: 'fennec',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });

      await vi.waitFor(() => {
        expect(progressUploads).toHaveLength(1);
      });
      const state = await getReadingState(book.id);
      expect(state?.pendingSync).toBe(false);
    } finally {
      fetchSpy.mockRestore();
      stopCoordinator();
      resetRestoredTransferCoordinator();
      restoredListeners.clear();
      vi.mocked(Network.getStatus).mockResolvedValue({
        connected: false,
        connectionType: 'none',
      });
    }
  });

  it('resumes sync after backup restore and surfaces a fresh held conflict without reusing stale pre-restore conflict data', async () => {
    const server = makeServer('primary');
    const book = makeBook(server.id);
    await saveServer(server);
    await reconcileBooks(server.id, [book]);
    await saveLocalProgress(book, 'epubcfi(/6/4!/4/2)', '/body/p[4]', 0.15, 1, 'Chapter 1');

    const queuedState = await getReadingState(book.id);
    expect(queuedState?.pendingSync).toBe(true);
    await markSyncConflictHold(
      book.id,
      {
        remote: {
          libraryId: 1,
          seriesId: 1,
          volumeId: 10,
          chapterId: 100,
          pageNum: 120,
          bookScrollId: '/body/p[120]',
          lastModifiedUtc: '2026-10-02T00:00:00.000Z',
        },
        baselinePageNum: null,
        baselineXpath: null,
        baselineUpdatedAt: null,
      },
      queuedState!.syncRevision ?? 1,
      queuedState!.localUpdatedAt,
    );

    const newerUpdatedAt = new Date(Date.parse(queuedState!.localUpdatedAt) + 10_000).toISOString();
    const conflictBackupBinding = await createReadingNotesServerBinding(server.baseUrl);
    const backupJson = serializeReadingNotesBackup(
      [
        {
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [],
          annotations: [],
          readingState: {
            cfi: 'epubcfi(/6/12!/4/2)',
            xpath: '/body/p[60]',
            percentage: 0.6,
            chapterLabel: 'Chapter 6',
            localUpdatedAt: newerUpdatedAt,
          },
        },
      ],
      conflictBackupBinding,
    );

    let failNextProgressUpload = false;
    const postRestoreRemoteTimestamp = new Date(Date.now() + 120_000).toISOString();
    let remoteProgressResponse = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 10,
      chapterId: 100,
      pageNum: 0,
      bookScrollId: null as string | null,
      lastModifiedUtc: '2026-10-01T00:00:00.000Z',
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/Reader/progress')) {
        if (failNextProgressUpload) {
          failNextProgressUpload = false;
          return new Response('{}', {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('{}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/Reader/get-progress')) {
        return new Response(JSON.stringify(remoteProgressResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/Library/libraries')) {
        return new Response(JSON.stringify([{ id: 1, name: 'Books', type: 2 }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/Series/all-v2')) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: true,
      connectionType: 'wifi',
    });
    const networkListeners: Array<(status: ConnectionStatus) => void> = [];
    vi.mocked(Network.addListener).mockImplementation(async (_eventName, listener) => {
      networkListeners.push(listener as (status: ConnectionStatus) => void);
      return { remove: vi.fn(async () => {}) };
    });

    try {
      component = mount(Library, {
        target,
        props: {
          server,
          apiKey: 'secret-key',
          theme: 'fennec',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });

      await vi.waitFor(() => {
        expect(target.querySelector('[data-sync-conflict-banner]')).not.toBeNull();
      });

      target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')?.click();
      await flushUi();
      const settingsDialog = target.querySelector<HTMLElement>(
        '[aria-labelledby="library-settings-title"]',
      );
      expect(settingsDialog).not.toBeNull();

      findButton(settingsDialog!, 'Paste JSON backup')?.click();
      await flushUi();
      const textarea = settingsDialog!.querySelector<HTMLTextAreaElement>(
        '#settings-notes-paste-input',
      );
      textarea!.value = backupJson;
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
      await flushUi();

      findButton(settingsDialog!, 'Restore pasted JSON')?.click();
      await vi.waitFor(() => {
        expect(target.querySelector('[data-purpose="restore-summary-card"]')).not.toBeNull();
      });
      expect(target.querySelector('[data-sync-conflict-banner]')).toBeNull();

      target.querySelector<HTMLButtonElement>('button[aria-label="Close settings"]')?.click();
      await flushUi();

      // Queue new local progress after restore and simulate an ambiguous upload failure followed
      // by a distinct divergent remote update.
      await saveLocalProgress(book, 'epubcfi(/6/14!/4/2)', '/body/p[70]', 0.7, 2, 'Chapter 7');
      failNextProgressUpload = true;
      remoteProgressResponse = {
        libraryId: 1,
        seriesId: 1,
        volumeId: 10,
        chapterId: 100,
        pageNum: 150,
        bookScrollId: '/body/p[150]',
        lastModifiedUtc: postRestoreRemoteTimestamp,
      };

      // Trigger reconnect sync (first attempt leaves intent on 503, second reconciles to hold).
      for (const listener of networkListeners) {
        listener({ connected: false, connectionType: 'none' });
      }
      await flushUi();
      for (const listener of networkListeners) {
        listener({ connected: true, connectionType: 'wifi' });
      }
      await vi.waitFor(() => {
        const retryBtn = [...target.querySelectorAll('button')].find(
          (b) => b.textContent?.trim() === 'Retry sync',
        );
        if (retryBtn && !retryBtn.disabled) {
          retryBtn.click();
        }
        expect(target.querySelector('[data-sync-conflict-banner]')).not.toBeNull();
      });

      const status = await getSyncStatus(server.id);
      expect(status.conflictCount).toBe(1);
      expect(status.conflicts[0]?.remote?.bookScrollId).toBe('/body/p[150]');
      expect(status.conflicts[0]?.remote?.lastModifiedUtc).toBe(postRestoreRemoteTimestamp);
      expect(status.conflicts[0]?.remote?.bookScrollId).not.toBe('/body/p[120]');
    } finally {
      fetchSpy.mockRestore();
      vi.mocked(Network.getStatus).mockResolvedValue({
        connected: false,
        connectionType: 'none',
      });
      vi.mocked(Network.addListener).mockImplementation(async () => ({
        remove: vi.fn(async () => {}),
      }));
    }
  });

  it('exports v5 preferences with zero books, restores and applies live theme/mode/locale/library preferences, and respects the preferences checkbox', async () => {
    const db = await import('../database/database');
    const {
      APPEARANCE_PREFERENCE_KEY,
      PORTABLE_APP_PREFERENCE_KEYS,
      createReadingNotesServerBinding,
      serializeReadingNotesBackup,
    } = await import('../reader/notes-backup');
    const { defaultAppearance, serializeAppearance } = await import('../reader/appearance');
    const { getLocalePreference, setLocalePreference } = await import('../i18n/index.svelte');

    const server = makeServer();
    const book = makeBook(server.id);
    await db.saveServer(server);
    await db.reconcileBooks(server.id, [book]);

    const savedAppearance = {
      ...defaultAppearance,
      mode: 'dark' as const,
      fontFamily: 'accessible' as const,
      fontSize: 21,
      volumeButtons: true,
      invertHardwareButtons: true,
    };
    await db.setPreference(APPEARANCE_PREFERENCE_KEY, serializeAppearance(savedAppearance));
    await db.setPreference('uiTheme', 'fennec');
    await db.setPreference('uiMode', 'dark');
    await db.setPreference('locale', 'en');
    await db.setPreference('syncFurthest', 'true');
    await db.setPreference('libraryView', 'grid');
    await db.setPreference('libraryDownloadedOnly', 'false');
    await db.setPreference('libraryHideCompleted', 'true');

    let copiedJson = '';
    const writeTextSpy = vi.fn(async (text: string) => {
      copiedJson = text;
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextSpy },
    });

    const onThemeChange = vi.fn();
    const onModeChange = vi.fn();

    component = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange,
        onModeChange,
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    await flushUi();

    await vi.waitFor(() => {
      expect(target.querySelector('[aria-label="Open settings"]')).not.toBeNull();
    });
    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')?.click();
    await flushUi();

    const backupSection = target.querySelector<HTMLElement>(
      '[aria-labelledby="library-settings-notes-backup-title"]',
    );
    expect(backupSection).not.toBeNull();
    const checkboxes = [
      ...backupSection!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ];
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]!.checked).toBe(true);
    expect(checkboxes[1]!.checked).toBe(true);

    // Copy JSON backup with zero bookmarks/annotations succeeds because preferences are included.
    const copyBtn = [...backupSection!.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Copy JSON backup',
    );
    expect(copyBtn).toBeDefined();
    copyBtn!.click();
    await vi.waitFor(() => {
      expect(writeTextSpy).toHaveBeenCalledOnce();
    });

    const exported = JSON.parse(copiedJson) as {
      version: number;
      books: unknown[];
      preferences?: {
        reader?: Record<string, unknown>;
        app?: Record<string, unknown>;
      };
    };
    expect(exported.version).toBe(5);
    expect(exported.books).toEqual([]);
    expect(exported.preferences?.reader).toEqual(savedAppearance);
    expect(Object.keys(exported.preferences?.app ?? {}).sort()).toEqual(
      [...PORTABLE_APP_PREFERENCE_KEYS].sort(),
    );
    expect(copiedJson).not.toContain('serverIdentityBinding');
    expect(copiedJson).not.toContain('staleCredentialRefs');

    // Paste a v5 preferences backup with updated theme/mode/locale/library view and verify live apply.
    const binding = await createReadingNotesServerBinding(server.baseUrl);
    const incomingJson = serializeReadingNotesBackup([], binding, '2026-12-10T02:00:00.000Z', {
      reader: { ...defaultAppearance, fontSize: 26, keepAwake: true },
      app: {
        uiTheme: 'catppuccin',
        uiMode: 'light',
        locale: 'de',
        syncFurthest: 'false',
        libraryView: 'list',
        libraryDownloadedOnly: 'true',
        libraryHideCompleted: 'false',
      },
    });

    const pasteToggle = [...backupSection!.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Paste JSON backup',
    );
    pasteToggle!.click();
    await flushUi();

    const textarea = backupSection!.querySelector<HTMLTextAreaElement>(
      '#settings-notes-paste-input',
    );
    expect(textarea).not.toBeNull();
    textarea!.value = incomingJson;
    textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const restorePastedBtn = [...backupSection!.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Restore pasted JSON',
    );
    restorePastedBtn!.click();

    await vi.waitFor(() => {
      expect(onThemeChange).toHaveBeenCalledWith('catppuccin');
      expect(onModeChange).toHaveBeenCalledWith('light');
      expect(getLocalePreference()).toBe('de');
    });
    const prefsAfterRestore = await db.getPreferences([
      'libraryView',
      'syncFurthest',
      APPEARANCE_PREFERENCE_KEY,
    ]);
    expect(prefsAfterRestore.get('libraryView')).toBe('list');
    expect(prefsAfterRestore.get('syncFurthest')).toBe('false');
    expect(JSON.parse(prefsAfterRestore.get(APPEARANCE_PREFERENCE_KEY) ?? '{}')).toMatchObject({
      fontSize: 26,
      keepAwake: true,
    });

    // Reset locale back to English for subsequent assertions.
    await setLocalePreference('en');
    await flushUi();

    // Unchecking "Reader & app preferences" leaves local preferences unchanged on restore.
    checkboxes[1]!.checked = false;
    checkboxes[1]!.dispatchEvent(new Event('change', { bubbles: true }));
    await flushUi();

    const skippedPrefsJson = serializeReadingNotesBackup(
      [
        {
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [
            {
              id: 'bm-skip-prefs',
              cfi: 'epubcfi(/6/4!/4/2)',
              href: 'ch1.xhtml',
              percentage: 0.3,
              label: 'Ch 1',
              savedAt: '2026-12-10T03:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      binding,
      '2026-12-10T03:00:00.000Z',
      {
        reader: { ...defaultAppearance, fontSize: 14 },
        app: { uiTheme: 'eink', uiMode: 'dark', libraryView: 'grid' },
      },
    );

    const pasteToggleAgain = [...backupSection!.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.getAttribute('aria-controls') === 'settings-notes-paste-panel',
    );
    pasteToggleAgain!.click();
    await flushUi();
    const textarea2 = backupSection!.querySelector<HTMLTextAreaElement>(
      '#settings-notes-paste-input',
    );
    textarea2!.value = skippedPrefsJson;
    textarea2!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    const restorePastedBtn2 = [
      ...backupSection!.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.textContent?.trim() === 'Restore pasted JSON');
    restorePastedBtn2!.click();

    await vi.waitFor(() => {
      expect(backupSection!.querySelector('p[role="status"]')?.textContent).toContain('Restored');
    });
    expect(onThemeChange).not.toHaveBeenCalledWith('eink');
    const prefsAfterSkip = await db.getPreferences(['libraryView', APPEARANCE_PREFERENCE_KEY]);
    expect(prefsAfterSkip.get('libraryView')).toBe('list');
    expect(JSON.parse(prefsAfterSkip.get(APPEARANCE_PREFERENCE_KEY) ?? '{}')).toMatchObject({
      fontSize: 26,
    });
  });

  it('matches already-synced persisted books directly instead of staging when Library.svelte holds only a partial in-memory book list', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    spyGetPreferences.mockImplementation(actualDb.getPreferences);
    spyGetPreferencesByPrefix.mockImplementation(actualDb.getPreferencesByPrefix);
    spyGetBookNoteMetadata.mockImplementation(actualDb.getBookNoteMetadata);

    const server = makeServer('primary');
    const libraries = [{ id: 1, name: 'Books', type: 1 }];
    const identityBinding = serializeServerIdentityBinding({
      serverId: server.id,
      accountKey: '7:alice',
      libraryFingerprint: createLibraryFingerprint(libraries),
      libraries,
      verifiedAt: '2026-11-05T08:00:00.000Z',
    });
    await saveServer(server, { serverIdentityBinding: identityBinding });

    const hydratedBook = makeBook(server.id);
    const persistedOnlyBook: BookRecord = {
      ...makeBook(server.id),
      id: `${server.id}:2:200:2000`,
      seriesId: 2,
      chapterId: 200,
      fileId: 2000,
      title: 'The Dispossessed',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      fileName: 'the-dispossessed.epub',
      chapterKey: 'number:2',
    };
    await reconcileBooks(server.id, [hydratedBook, persistedOnlyBook]);

    // Simulate Library.svelte only holding the first book in memory (partial hydration)
    spyGetBooks.mockResolvedValue([hydratedBook]);

    const dialog = await openSettingsDialog(server);
    await vi.waitFor(() => {
      expect(target.textContent).toContain('The Left Hand of Darkness');
    });
    expect(target.textContent).not.toContain('The Dispossessed');

    const binding = await createReadingNotesServerBinding(server.baseUrl, {
      accountKey: '7:alice',
      libraryFingerprint: createLibraryFingerprint(libraries),
    });
    const payload = serializeReadingNotesBackup(
      [
        {
          bookId: persistedOnlyBook.id,
          title: persistedOnlyBook.title,
          author: persistedOnlyBook.author,
          series: persistedOnlyBook.series,
          chapterKey: persistedOnlyBook.chapterKey ?? null,
          fileName: persistedOnlyBook.fileName ?? null,
          readingState: {
            cfi: 'epubcfi(/6/6!/4/12/1:0)',
            xpath: '/body/p[12]',
            percentage: 0.48,
            chapterLabel: 'Chapter 5',
            localUpdatedAt: '2026-11-22T14:00:00.000Z',
          },
          bookmarks: [
            {
              id: 'bm-dispossessed-1',
              cfi: 'epubcfi(/6/6!/4/4)',
              href: 'ch2.xhtml',
              percentage: 0.2,
              label: 'Anarres',
              savedAt: '2026-11-22T13:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      binding,
    );

    findButton(dialog, 'Paste JSON backup')?.click();
    await flushUi();
    const textarea = dialog.querySelector('textarea')!;
    textarea.value = payload;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const backupSection = dialog.querySelector<HTMLElement>(
      '[aria-labelledby="library-settings-notes-backup-title"]',
    )!;
    findButton(dialog, 'Restore pasted JSON')?.click();
    await vi.waitFor(() => {
      expect(backupSection.querySelector('[role="status"]')?.textContent).toContain('1 book');
    });

    // Must match persistedOnlyBook directly without staging it
    expect(await actualDb.getStagedReadingNotes(server.id)).toEqual([]);
    const restoredState = await actualDb.getReadingState(persistedOnlyBook.id);
    expect(restoredState).toMatchObject({
      cfi: 'epubcfi(/6/6!/4/12/1:0)',
      percentage: 0.48,
      chapterLabel: 'Chapter 5',
      localUpdatedAt: '2026-11-22T14:00:00.000Z',
    });
    const restoredPrefs = await getPreferences([bookmarksPreferenceKey(persistedOnlyBook.id)]);
    expect(
      JSON.parse(restoredPrefs.get(bookmarksPreferenceKey(persistedOnlyBook.id)) ?? '[]'),
    ).toEqual([expect.objectContaining({ id: 'bm-dispossessed-1', label: 'Anarres' })]);
  });

  it('restores focus to [data-view-focus] when dismissing [data-banner="restored-export-error"]', async () => {
    const server = makeServer('primary');
    await saveServer(server);

    const stopCoordinator = startRestoredTransferListener();
    try {
      await vi.waitFor(() => {
        expect(restoredListeners.size).toBe(1);
      });

      component = mount(Library, {
        target,
        props: {
          server,
          apiKey: 'secret-key',
          theme: 'fennec',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });
      await vi.waitFor(() => {
        expect(target.querySelector('[aria-label="Open settings"]')).not.toBeNull();
      });

      for (const listener of restoredListeners) {
        listener({
          pluginId: 'AppPrivateTransfer',
          methodName: 'exportText',
          success: false,
          error: { message: 'Could not export text file.' },
        });
      }

      let dismissButton: HTMLButtonElement | null = null;
      await vi.waitFor(() => {
        const banner = target.querySelector<HTMLElement>('[data-banner="restored-export-error"]');
        expect(banner).not.toBeNull();
        dismissButton = findButton(banner!, 'Dismiss');
        expect(dismissButton).not.toBeNull();
      });

      dismissButton!.focus();
      expect(document.activeElement).toBe(dismissButton);
      dismissButton!.click();

      await vi.waitFor(() => {
        expect(target.querySelector('[data-banner="restored-export-error"]')).toBeNull();
        const viewFocus = target.querySelector<HTMLElement>('[data-view-focus]');
        expect(viewFocus).not.toBeNull();
        expect(document.activeElement).toBe(viewFocus);
      });
    } finally {
      stopCoordinator();
      resetRestoredTransferCoordinator();
      restoredListeners.clear();
    }
  });

  it('populates notesBackupError after Settings mounts and scrolls the backup section and alert into view respecting reduced motion', async () => {
    const server = makeServer('primary');
    await saveServer(server);

    const scrollCalls: Array<{
      target: Element;
      options: ScrollIntoViewOptions | boolean | undefined;
    }> = [];
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    const originalMatchMedia = window.matchMedia;
    let reducedMotion = true;

    Element.prototype.scrollIntoView = function (options?: ScrollIntoViewOptions | boolean): void {
      scrollCalls.push({ target: this, options });
    };
    window.matchMedia = vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })) as typeof window.matchMedia;

    const stopCoordinator = startRestoredTransferListener();
    try {
      await vi.waitFor(() => {
        expect(restoredListeners.size).toBe(1);
      });

      component = mount(Library, {
        target,
        props: {
          server,
          apiKey: 'secret-key',
          theme: 'fennec',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });
      await vi.waitFor(() => {
        expect(target.querySelector('[aria-label="Open settings"]')).not.toBeNull();
      });

      const emit = (event: RestoredListenerEvent): void => {
        for (const listener of restoredListeners) {
          listener(event);
        }
      };

      emit({
        pluginId: 'AppPrivateTransfer',
        methodName: 'importJsonDocument',
        success: false,
        error: { message: 'Could not read selected JSON document.' },
      });

      // Immediately after the first tick, Settings is mounted and alert populates post-mount.
      await vi.waitFor(() => {
        const dialog = target.querySelector<HTMLElement>(
          '[aria-labelledby="library-settings-title"]',
        );
        const backupSection = dialog?.querySelector<HTMLElement>(
          '[aria-labelledby="library-settings-notes-backup-title"]',
        );
        const alertEl = backupSection?.querySelector<HTMLElement>('p[role="alert"]');
        expect(alertEl?.textContent).toContain('Could not read the selected backup file.');
        expect(scrollCalls.some((call) => call.target === backupSection)).toBe(true);
        expect(scrollCalls.some((call) => call.target === alertEl)).toBe(true);
      });

      const dialog = target.querySelector<HTMLElement>(
        '[aria-labelledby="library-settings-title"]',
      )!;
      const backupSection = dialog.querySelector<HTMLElement>(
        '[aria-labelledby="library-settings-notes-backup-title"]',
      )!;
      const alertEl = backupSection.querySelector<HTMLElement>('p[role="alert"]')!;
      const restoreBtn = findButton(dialog, 'Restore JSON backup')!;
      expect(document.activeElement).toBe(restoreBtn);
      expect(scrollCalls).toContainEqual({
        target: backupSection,
        options: { behavior: 'auto', block: 'nearest' },
      });
      expect(scrollCalls).toContainEqual({
        target: alertEl,
        options: { behavior: 'auto', block: 'nearest' },
      });

      // When motion is allowed, smooth scrolling is used.
      reducedMotion = false;
      scrollCalls.length = 0;
      emit({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportDocument',
        success: false,
        error: { message: 'Could not export document.' },
      });
      await vi.waitFor(() => {
        expect(alertEl.textContent).toContain('Could not save the exported file.');
        expect(scrollCalls).toContainEqual({
          target: alertEl,
          options: { behavior: 'smooth', block: 'nearest' },
        });
      });
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
      window.matchMedia = originalMatchMedia;
      stopCoordinator();
      resetRestoredTransferCoordinator();
      restoredListeners.clear();
    }
  });

  it('captures mounted restoreFileBackupButton after tick on restored importJsonDocument and keeps focus after restore', async () => {
    const server = makeServer('primary');
    const book = makeBook(server.id);
    await saveServer(server);
    await reconcileBooks(server.id, [book]);

    const binding = await createReadingNotesServerBinding(server.baseUrl);
    const backupJson = serializeReadingNotesBackup(
      [
        {
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [],
          annotations: [
            {
              id: 'ann-focus-1',
              cfi: 'epubcfi(/6/6!/4/2)',
              excerpt: 'Focus highlight',
              note: 'Focus restore note',
              createdAt: '2026-10-01T00:00:00.000Z',
            },
          ],
        },
      ],
      binding,
    );

    const stopCoordinator = startRestoredTransferListener();
    try {
      await vi.waitFor(() => {
        expect(restoredListeners.size).toBe(1);
      });

      component = mount(Library, {
        target,
        props: {
          server,
          apiKey: 'secret-key',
          theme: 'fennec',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });
      await vi.waitFor(() => {
        expect(target.querySelector('[aria-label="Open settings"]')).not.toBeNull();
      });

      for (const listener of restoredListeners) {
        listener({
          pluginId: 'AppPrivateTransfer',
          methodName: 'importJsonDocument',
          success: true,
          data: { imported: true, content: backupJson, fileName: 'focus-restore.json' },
        });
      }

      await vi.waitFor(() => {
        const dialog = target.querySelector<HTMLElement>(
          '[aria-labelledby="library-settings-title"]',
        );
        const backupSection = dialog?.querySelector<HTMLElement>(
          '[aria-labelledby="library-settings-notes-backup-title"]',
        );
        expect(backupSection?.querySelector('p[role="status"]')?.textContent).toContain(
          'Restored bookmarks and notes for 1 book.',
        );
      });

      const dialog = target.querySelector<HTMLElement>(
        '[aria-labelledby="library-settings-title"]',
      )!;
      const restoreBtn = findButton(dialog, 'Restore JSON backup')!;
      await vi.waitFor(() => {
        expect(document.activeElement).toBe(restoreBtn);
      });
    } finally {
      stopCoordinator();
      resetRestoredTransferCoordinator();
      restoredListeners.clear();
    }
  });

  it('defers restored transfer Settings auto-open while Book Actions dialog is open and flushes after it closes', async () => {
    const server = makeServer('primary');
    const book = makeBook(server.id);
    await saveServer(server);
    await reconcileBooks(server.id, [book]);

    const stopCoordinator = startRestoredTransferListener();
    try {
      await vi.waitFor(() => {
        expect(restoredListeners.size).toBe(1);
      });

      component = mount(Library, {
        target,
        props: {
          server,
          apiKey: 'secret-key',
          theme: 'fennec',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });

      let actionsBtn: HTMLButtonElement | null = null;
      await vi.waitFor(() => {
        actionsBtn = target.querySelector<HTMLButtonElement>('[data-book-actions]');
        expect(actionsBtn).not.toBeNull();
      });

      // Open Book Actions dialog.
      actionsBtn!.click();
      await vi.waitFor(() => {
        expect(target.querySelector('[aria-labelledby="book-actions-title"]')).not.toBeNull();
      });

      // Emit restored export failure while Book Actions is active: Settings must not stack over it.
      for (const listener of restoredListeners) {
        listener({
          pluginId: 'AppPrivateTransfer',
          methodName: 'exportDocument',
          success: false,
          error: { message: 'Could not export document.' },
        });
      }
      await tick();
      await Promise.resolve();
      await tick();
      expect(target.querySelector('[aria-labelledby="library-settings-title"]')).toBeNull();

      // Close Book Actions: queued event flushes, opens Settings, and displays the alert.
      const closeActionsBtn = target.querySelector<HTMLButtonElement>(
        '[aria-labelledby="book-actions-title"] [aria-label="Close book actions"]',
      );
      expect(closeActionsBtn).not.toBeNull();
      closeActionsBtn!.click();

      await vi.waitFor(() => {
        expect(target.querySelector('[aria-labelledby="book-actions-title"]')).toBeNull();
        const dialog = target.querySelector<HTMLElement>(
          '[aria-labelledby="library-settings-title"]',
        );
        expect(dialog).not.toBeNull();
        const backupSection = dialog?.querySelector<HTMLElement>(
          '[aria-labelledby="library-settings-notes-backup-title"]',
        );
        expect(backupSection?.querySelector('p[role="alert"]')?.textContent).toContain(
          'Could not save the exported file.',
        );
      });
    } finally {
      stopCoordinator();
      resetRestoredTransferCoordinator();
      restoredListeners.clear();
    }
  });

  it('drains two restored Settings results queued behind the same overlay serially in arrival order and delivers both outcomes', async () => {
    const server = makeServer('primary');
    const book = makeBook(server.id);
    await saveServer(server);
    await reconcileBooks(server.id, [book]);

    const binding = await createReadingNotesServerBinding(server.baseUrl);
    const backupJson = serializeReadingNotesBackup(
      [
        {
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [],
          annotations: [
            {
              id: 'ann-queued-serial-1',
              cfi: 'epubcfi(/6/6!/4/2)',
              excerpt: 'Queued serial highlight',
              note: 'Queued serial note',
              createdAt: '2026-10-02T00:00:00.000Z',
            },
          ],
        },
      ],
      binding,
    );

    const stopCoordinator = startRestoredTransferListener();
    try {
      await vi.waitFor(() => {
        expect(restoredListeners.size).toBe(1);
      });

      component = mount(Library, {
        target,
        props: {
          server,
          apiKey: 'secret-key',
          theme: 'fennec',
          mode: 'dark',
          onThemeChange: vi.fn(),
          onModeChange: vi.fn(),
          onApiKeyChange: vi.fn(),
          onServerDeleted: vi.fn(),
          onServerChange: vi.fn(),
        },
      });

      let actionsBtn: HTMLButtonElement | null = null;
      await vi.waitFor(() => {
        actionsBtn = target.querySelector<HTMLButtonElement>('[data-book-actions]');
        expect(actionsBtn).not.toBeNull();
      });

      // Open Book Actions dialog.
      actionsBtn!.click();
      await vi.waitFor(() => {
        expect(target.querySelector('[aria-labelledby="book-actions-title"]')).not.toBeNull();
      });

      // Queue two Settings-requiring results behind the same overlay:
      // 1) a restored JSON backup import, followed by
      // 2) a restored export failure.
      for (const listener of restoredListeners) {
        listener({
          pluginId: 'AppPrivateTransfer',
          methodName: 'importJsonDocument',
          success: true,
          data: { imported: true, content: backupJson, fileName: 'queued-serial.json' },
        });
        listener({
          pluginId: 'AppPrivateTransfer',
          methodName: 'exportDocument',
          success: false,
          error: { message: 'Could not export document.' },
        });
      }
      await tick();
      await Promise.resolve();
      await tick();
      expect(target.querySelector('[aria-labelledby="library-settings-title"]')).toBeNull();

      // Close Book Actions: the queue must drain serially in arrival order so the restore
      // completes first and persists its notes, then the export failure alert is delivered
      // without being wiped out or overlapping Settings mount/session state.
      const closeActionsBtn = target.querySelector<HTMLButtonElement>(
        '[aria-labelledby="book-actions-title"] [aria-label="Close book actions"]',
      );
      expect(closeActionsBtn).not.toBeNull();
      closeActionsBtn!.click();

      await vi.waitFor(() => {
        expect(target.querySelector('[aria-labelledby="book-actions-title"]')).toBeNull();
        const dialog = target.querySelector<HTMLElement>(
          '[aria-labelledby="library-settings-title"]',
        );
        expect(dialog).not.toBeNull();
        const backupSection = dialog?.querySelector<HTMLElement>(
          '[aria-labelledby="library-settings-notes-backup-title"]',
        );
        expect(backupSection?.querySelector('p[role="alert"]')?.textContent).toContain(
          'Could not save the exported file.',
        );
      });

      const prefs = await getPreferences([annotationsPreferenceKey(book.id)]);
      const savedAnnotations = prefs.get(annotationsPreferenceKey(book.id));
      expect(savedAnnotations).toContain('ann-queued-serial-1');
    } finally {
      stopCoordinator();
      resetRestoredTransferCoordinator();
      restoredListeners.clear();
    }
  });

  it('drops a restored shelf and author filter that no longer exist in the library', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    spyGetPreferences.mockImplementation(actualDb.getPreferences);
    spyGetPreferencesByPrefix.mockImplementation(actualDb.getPreferencesByPrefix);
    spyGetBooks.mockImplementation(actualDb.getBooks);
    spyGetBookNoteMetadata.mockImplementation(actualDb.getBookNoteMetadata);
    const server = makeServer('primary');
    await saveServer(server);
    const book = makeBook('primary');
    await reconcileBooks(server.id, [book]);

    // Exported when a reading list and an author filter existed that have since been removed
    // (or from another server whose catalog this library does not have).
    const binding = await createReadingNotesServerBinding(server.baseUrl);
    const payload = serializeReadingNotesBackup([], binding, '2026-12-12T00:00:00.000Z', {
      app: { libraryShelf: 'reading-list:999', libraryAuthor: 'Removed Author' },
    });

    const dialog = await openSettingsDialog(server);
    await vi.waitFor(() => {
      expect(target.querySelector(`article[data-book-id="${book.id}"]`)).not.toBeNull();
    });
    findButton(dialog, 'Paste JSON backup')?.click();
    await flushUi();
    const textarea = dialog.querySelector<HTMLTextAreaElement>('#settings-notes-paste-input')!;
    textarea.value = payload;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    findButton(dialog, 'Restore pasted JSON')?.click();
    await vi.waitFor(() =>
      expect(dialog.querySelector('p[role="status"]')?.textContent).toContain('Restored'),
    );
    await flushUi();

    // At launch these stale values are dropped (clearUnavailableFacets); a restore validates them
    // the same way instead of hiding every book behind a shelf that is gone.
    await vi.waitFor(() =>
      expect(target.querySelector(`article[data-book-id="${book.id}"]`)).not.toBeNull(),
    );
    const prefs = await getPreferences(['libraryShelf', 'libraryAuthor']);
    expect(prefs.get('libraryShelf')).not.toBe('reading-list:999');
    expect(prefs.get('libraryAuthor')).not.toBe('Removed Author');
  });
});
