// @vitest-environment jsdom

import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CapacitorCoreModule from '@capacitor/core';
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
  READING_NOTES_BACKUP_PLACEHOLDER,
  serializeReadingNotesBackup,
} from '../reader/notes-backup';

const {
  runtimeState,
  mockExportAndroidDocument,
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
  mockExportAndroidDocument: vi.fn(),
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
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => {}) })),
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

import {
  getPreferences,
  reconcileBooks,
  resetLocalDatabase,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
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
      version: 3,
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

  it('restores pasted v3 JSON across rotated server IDs, reports skipped unsynced books, and offers Export backup first on Delete server', async () => {
    const actualDb = await vi.importActual<typeof DatabaseModule>('../database/database');
    spyGetPreferences.mockImplementation(actualDb.getPreferences);
    spyGetPreferencesByPrefix.mockImplementation(actualDb.getPreferencesByPrefix);
    spyGetBooks.mockImplementation(actualDb.getBooks);
    spyGetBookNoteMetadata.mockImplementation(actualDb.getBookNoteMetadata);

    const rotatedId = createRotatedServerId('primary');
    const server = makeServer(rotatedId);
    const syncedBook = makeBook(rotatedId);
    await saveServer(server);
    await reconcileBooks(rotatedId, [syncedBook]);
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
        'Restored bookmarks and notes for 2 books (1 unsynced skipped).',
      );
    });

    const prefs = await getPreferences([
      bookmarksPreferenceKey(syncedBook.id),
      bookmarksPreferenceKey(`${rotatedId}:99:999:999`),
    ]);
    expect(JSON.parse(prefs.get(bookmarksPreferenceKey(syncedBook.id)) ?? '[]')).toHaveLength(1);
    expect(
      JSON.parse(prefs.get(bookmarksPreferenceKey(`${rotatedId}:99:999:999`)) ?? '[]'),
    ).toHaveLength(1);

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

    // Verify staged preferences exist before the book enters the catalog
    const stagedId = `${rotatedId}:1:100:500`;
    const stagedPrefs = await getPreferences([
      bookmarksPreferenceKey(stagedId),
      annotationsPreferenceKey(stagedId),
    ]);
    expect(JSON.parse(stagedPrefs.get(bookmarksPreferenceKey(stagedId)) ?? '[]')).toHaveLength(1);
    expect(JSON.parse(stagedPrefs.get(annotationsPreferenceKey(stagedId)) ?? '[]')).toHaveLength(1);

    // Book later enters the catalog with re-indexed Kavita IDs
    const reindexedBook: BookRecord = {
      ...makeBook(rotatedId),
      id: `${rotatedId}:88:880:990`,
      seriesId: 88,
      chapterId: 880,
      fileId: 990,
    };
    await reconcileBooks(rotatedId, [reindexedBook]);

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
});
