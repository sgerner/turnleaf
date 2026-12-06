// @vitest-environment jsdom

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as NodeSqlite from 'node:sqlite';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { capSQLiteChanges, capSQLiteSet } from '@capacitor-community/sqlite';
import type * as CapacitorCoreModule from '@capacitor/core';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ThemesModule from '../themes/themes';

const harness = vi.hoisted(() => {
  const { DatabaseSync: NativeDatabaseSync } = process.getBuiltinModule(
    'node:sqlite',
  ) as typeof NodeSqlite;
  let sqliteDb: DatabaseSync | null = null;
  let sqlitePath = ':memory:';
  let httpHandler: (options: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
  }) => Promise<{
    status: number;
    headers: Record<string, string>;
    data: unknown;
  }> = async () => ({
    status: 200,
    headers: {},
    data: [],
  });

  function ensureSqlite(): DatabaseSync {
    if (!sqliteDb) {
      sqliteDb = new NativeDatabaseSync(sqlitePath);
    }
    return sqliteDb;
  }

  function closeSqlite(): void {
    if (sqliteDb) {
      try {
        sqliteDb.close();
      } catch {
        // Ignore already-closed database in teardown.
      }
      sqliteDb = null;
    }
  }

  const dbConnection = {
    isDBOpen: vi.fn(async () => ({ result: sqliteDb !== null })),
    open: vi.fn(async () => {
      ensureSqlite();
    }),
    close: vi.fn(async () => {
      closeSqlite();
    }),
    getVersion: vi.fn(async () => {
      const row = ensureSqlite().prepare('PRAGMA user_version').get() as
        { user_version?: number } | undefined;
      return { version: Number(row?.user_version ?? 0) };
    }),
    execute: vi.fn(async (statement: string, transaction = true) => {
      const db = ensureSqlite();
      if (!transaction) {
        db.exec(statement);
        return { changes: { changes: 0 } };
      }
      db.exec('BEGIN');
      try {
        db.exec(statement);
        db.exec('COMMIT');
        return { changes: { changes: 0 } };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }),
    run: vi.fn(async (statement: string, values: unknown[] = []) => {
      const result = ensureSqlite()
        .prepare(statement)
        .run(...(values as SQLInputValue[]));
      return { changes: { changes: Number(result.changes ?? 0) } };
    }),
    query: vi.fn(async (statement: string, values: unknown[] = []) => {
      const rows = ensureSqlite()
        .prepare(statement)
        .all(...(values as SQLInputValue[])) as Record<string, unknown>[];
      return { values: rows };
    }),
    executeSet: vi.fn(
      async (tasks: capSQLiteSet[], transaction = true): Promise<capSQLiteChanges> => {
        const db = ensureSqlite();
        if (transaction) db.exec('BEGIN');
        try {
          for (const task of tasks) {
            if (!task.statement || !Array.isArray(task.values)) {
              throw new Error('ExecuteSet: Must provide a set as Array of {statement,values}');
            }
            if (task.values.length > 0) {
              db.prepare(task.statement).run(...(task.values as SQLInputValue[]));
            } else {
              db.exec(task.statement);
            }
          }
          if (transaction) db.exec('COMMIT');
          return { changes: { changes: tasks.length } };
        } catch (error) {
          if (transaction) db.exec('ROLLBACK');
          throw error;
        }
      },
    ),
  };

  const sqlite = {
    closeConnection: vi.fn(async () => {
      closeSqlite();
    }),
    checkConnectionsConsistency: vi.fn(async () => ({ result: false })),
    isConnection: vi.fn(async () => ({ result: false })),
    retrieveConnection: vi.fn(async () => dbConnection),
    createConnection: vi.fn(async () => dbConnection),
  };

  return {
    sqlite,
    dbConnection,
    setDatabasePath(path: string) {
      closeSqlite();
      sqlitePath = path;
    },
    getSqliteDb() {
      return sqliteDb;
    },
    closeSqlite,
    get httpHandler() {
      return httpHandler;
    },
    set httpHandler(value: typeof httpHandler) {
      httpHandler = value;
    },
  };
});

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCoreModule>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      convertFileSrc: (value: string) => `web://${value}`,
    },
    CapacitorHttp: {
      ...actual.CapacitorHttp,
      request: vi.fn(
        (options: { url: string; method?: string; headers?: Record<string, string> }) =>
          harness.httpHandler(options),
      ),
    },
  };
});

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    deleteDatabase: vi.fn(async () => {
      await harness.dbConnection.close();
    }),
  },
  SQLiteConnection: class {
    constructor() {
      return harness.sqlite;
    }
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({ connected: true, connectionType: 'wifi' })),
    addListener: vi.fn(async () => ({ remove: async () => {} })),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => {} })),
    exitApp: vi.fn(async () => {}),
  },
}));

vi.mock('../native/private-transfer', () => ({
  AppPrivateTransfer: {
    downloadFile: vi.fn(),
    cancelTransfer: vi.fn(async () => {}),
    exportMarkdown: vi.fn(),
    addListener: vi.fn(async () => ({ remove: async () => {} })),
  },
}));

vi.mock('@capacitor/file-transfer', () => ({
  FileTransfer: {
    downloadFile: vi.fn(),
    addListener: vi.fn(async () => ({ remove: async () => {} })),
  },
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Filesystem: {
    mkdir: vi.fn(async () => {}),
    getUri: vi.fn(async ({ path }: { path: string }) => ({ uri: `file://${path}` })),
    stat: vi.fn(async () => {
      throw { code: 'OS-PLUG-FILE-0008' };
    }),
    readFile: vi.fn(async () => {
      throw { code: 'OS-PLUG-FILE-0008' };
    }),
    writeFile: vi.fn(async ({ path }: { path: string }) => ({ uri: `file://${path}` })),
    readdir: vi.fn(async () => {
      throw { code: 'OS-PLUG-FILE-0008' };
    }),
    rmdir: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
    deleteFile: vi.fn(async () => {}),
  },
}));

vi.mock('../native/credentials', () => ({
  saveApiKey: vi.fn(async () => {}),
  removeApiKey: vi.fn(async () => {}),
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
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import {
  createLibraryFingerprint,
  createRotatedServerId,
  serializeServerIdentityBinding,
} from '../kavita/connection';
import {
  annotationsPreferenceKey,
  bookmarksPreferenceKey,
  createReadingNotesServerFingerprint,
  serializeReadingNotesBackup,
} from '../reader/notes-backup';

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function findButton(root: ParentNode, label: string): HTMLButtonElement | null {
  return (
    [...root.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.trim().includes(label),
    ) ?? null
  );
}

function ensureElementAnimate(): void {
  if (typeof Element.prototype.animate !== 'function') {
    Element.prototype.animate = (() => {
      const anim = {
        currentTime: 0,
        playState: 'running',
        effect: null,
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
        cancel() {
          anim.playState = 'idle';
        },
        finish() {
          anim.playState = 'finished';
        },
      };
      queueMicrotask(() => {
        if (anim.playState !== 'idle') {
          anim.playState = 'finished';
          anim.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
        }
      });
      return anim as unknown as Animation;
    }) as typeof Element.prototype.animate;
  }
}

describe('Library Settings reading notes backup restore (Scenario 3)', () => {
  let tempDir: string | null = null;
  const mountedInstances: Array<Record<string, unknown>> = [];
  const containers: HTMLElement[] = [];

  beforeEach(() => {
    ensureElementAnimate();
    tempDir = mkdtempSync(join(tmpdir(), 'turnleaf-lib-notes-'));
    harness.setDatabasePath(join(tempDir, 'turnleaf.db'));
  });

  afterEach(async () => {
    while (mountedInstances.length > 0) {
      const instance = mountedInstances.pop()!;
      await unmount(instance);
    }
    while (containers.length > 0) {
      containers.pop()!.remove();
    }
    await resetLocalDatabase();
    harness.closeSqlite();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('restores account-anchored, legacy library-scoped, and rotated primary backups after Kavita library edits while rejecting another account with serverMismatch', async () => {
    const rotatedServerId = createRotatedServerId('primary');
    const server: ServerConfig = {
      id: rotatedServerId,
      displayName: 'Home Library',
      baseUrl: 'https://kavita.example.com',
      credentialRef: 'cred-rotated',
      kavitaVersion: '0.8.8',
      lastConnectedAt: '2026-10-01T00:00:00.000Z',
    };

    // Initial library 'Books' was renamed to 'Novels' and a second library 'Essays' was added;
    // serverIdentityBinding has upgraded to accountKey '7:alice' under rotatedServerId.
    const initialLibraries = [{ id: 1, name: 'Books', type: 2 }];
    const updatedLibraries = [
      { id: 1, name: 'Novels', type: 2 },
      { id: 2, name: 'Essays', type: 2 },
    ];
    await saveServer(server, {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: rotatedServerId,
        accountKey: '7:alice',
        libraryFingerprint: createLibraryFingerprint(updatedLibraries),
        libraries: updatedLibraries,
        verifiedAt: '2026-10-02T00:00:00.000Z',
      }),
      pendingIdentityGate: null,
    });

    const syncedBook: BookRecord = {
      id: `${rotatedServerId}:10:100`,
      serverId: rotatedServerId,
      libraryId: 1,
      seriesId: 10,
      volumeId: 10,
      chapterId: 100,
      chapterKey: 'isbn:9780684833392',
      fileId: 1000,
      title: 'The Lathe of Heaven',
      author: 'Ursula K. Le Guin',
      series: null,
      descriptionHtml: null,
      format: 'epub',
      pages: 180,
      pagesRead: 0,
      createdAt: '2026-10-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: 4096,
    };
    const sameTitleDifferentWork: BookRecord = {
      id: `${rotatedServerId}:99:990`,
      serverId: rotatedServerId,
      libraryId: 1,
      seriesId: 99,
      volumeId: 99,
      chapterId: 990,
      chapterKey: 'isbn:9780060934347',
      fileId: 9900,
      title: 'The Wind’s Twelve Quarters',
      author: 'Ursula K. Le Guin',
      series: 'Short Stories',
      descriptionHtml: null,
      format: 'epub',
      pages: 300,
      pagesRead: 0,
      createdAt: '2026-10-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: 4096,
    };

    await reconcileBooks(rotatedServerId, [syncedBook, sameTitleDifferentWork]);

    harness.httpHandler = async ({ url }) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/api/Library/libraries') {
        return { status: 200, headers: {}, data: updatedLibraries };
      }
      if (parsed.pathname === '/api/Account/refresh-account') {
        return { status: 200, headers: {}, data: { username: 'alice', id: 7 } };
      }
      if (parsed.pathname === '/api/Series/v2') {
        return {
          status: 200,
          headers: {},
          data: [syncedBook, sameTitleDifferentWork].map((book) => ({
            id: book.seriesId,
            libraryId: book.libraryId,
            name: book.title,
            format: 3,
            pages: book.pages,
            pagesRead: book.pagesRead,
          })),
        };
      }
      if (parsed.pathname === '/api/Series/series-detail') {
        const seriesId = Number(parsed.searchParams.get('seriesId'));
        const book = [syncedBook, sameTitleDifferentWork].find(
          (entry) => entry.seriesId === seriesId,
        );
        if (!book) return { status: 404, headers: {}, data: {} };
        return {
          status: 200,
          headers: {},
          data: {
            volumes: [
              {
                id: book.volumeId,
                chapters: [
                  {
                    id: book.chapterId,
                    volumeId: book.volumeId,
                    title: book.title,
                    titleName: book.title,
                    isbn: (book.chapterKey ?? '').replace(/^isbn:/, ''),
                    pages: book.pages,
                    pagesRead: book.pagesRead,
                    format: 3,
                    files: [
                      {
                        id: book.fileId ?? 1,
                        format: 3,
                        extension: '.epub',
                        bytes: 4096,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (parsed.pathname === '/api/Series/metadata') {
        return { status: 200, headers: {}, data: { writers: [{ name: 'Ursula K. Le Guin' }] } };
      }
      return { status: 200, headers: {}, data: [] };
    };

    const Library = (await import('./Library.svelte')).default;
    const target = document.createElement('div');
    target.className = 'app-stage';
    document.body.appendChild(target);
    containers.push(target);

    const instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: () => {},
        onModeChange: () => {},
        onApiKeyChange: () => {},
        onServerDeleted: () => {},
        onServerChange: () => {},
      },
    });
    mountedInstances.push(instance as Record<string, unknown>);
    flushSync();

    await vi.waitFor(() => {
      expect(target.textContent).toContain('The Lathe of Heaven');
    });

    const settingsBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Open settings"]',
    )!;
    expect(settingsBtn).not.toBeNull();
    settingsBtn.click();
    flushSync();

    await vi.waitFor(() => {
      expect(target.textContent).toContain('Reading notes backup');
    });

    // 1) Reject a backup exported from a DIFFERENT Kavita account ('8:bob') with serverMismatch.
    const otherAccountFingerprint = await createReadingNotesServerFingerprint(server.baseUrl, {
      accountKey: '8:bob',
      libraryFingerprint: createLibraryFingerprint(updatedLibraries),
    });
    const wrongAccountBackupJson = serializeReadingNotesBackup(
      [
        {
          bookId: 'primary:10:100',
          title: 'The Lathe of Heaven',
          author: 'Ursula K. Le Guin',
          series: null,
          bookmarks: [
            {
              id: 'bm-wrong',
              cfi: 'epubcfi(/6/2!/4/2)',
              href: 'ch1.xhtml',
              percentage: 0.1,
              label: 'Wrong account bookmark',
              savedAt: '2026-10-02T00:00:00.000Z',
            },
          ],
          annotations: [],
        },
      ],
      otherAccountFingerprint,
    );

    findButton(target, 'Paste JSON backup')!.click();
    flushSync();

    const backupSection = target.querySelector<HTMLElement>(
      'section[aria-labelledby="library-settings-notes-backup-title"]',
    )!;
    const pasteInput = backupSection.querySelector<HTMLTextAreaElement>('textarea')!;
    pasteInput.value = wrongAccountBackupJson;
    pasteInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    findButton(backupSection, 'Restore pasted JSON')!.click();
    flushSync();

    await vi.waitFor(() => {
      expect(target.textContent).toContain(
        'This backup belongs to a different Kavita server or account. No notes were changed.',
      );
    });
    const prefsAfterRejected = await getPreferences([bookmarksPreferenceKey(syncedBook.id)]);
    expect(prefsAfterRejected.has(bookmarksPreferenceKey(syncedBook.id))).toBe(false);

    // 2) Restore an account-anchored backup exported BEFORE renaming 'Books' -> 'Novels' and adding 'Essays'
    //    (and under 'primary' before namespace rotation), plus verify legacy library subset acceptance.
    const preRenameAccountFingerprint = await createReadingNotesServerFingerprint(server.baseUrl, {
      accountKey: '7:alice',
      libraryFingerprint: createLibraryFingerprint(initialLibraries),
    });
    const legacySingleLibraryFingerprint = await sha256Hex(
      'account-libraries\0' + '7:alice\0' + createLibraryFingerprint([updatedLibraries[0]!]),
    );

    for (const [index, fingerprint] of [
      preRenameAccountFingerprint,
      legacySingleLibraryFingerprint,
    ].entries()) {
      const validBackupJson = serializeReadingNotesBackup(
        [
          {
            bookId: 'primary:10:100',
            title: 'The Lathe of Heaven',
            author: 'Ursula K. Le Guin',
            series: null,
            libraryId: 1,
            seriesId: 10,
            chapterId: 100,
            chapterKey: 'isbn:9780684833392',
            bookmarks: [
              {
                id: `bm-lathe-${index}`,
                cfi: `epubcfi(/6/2!/4/${4 + index * 2})`,
                href: 'ch1.xhtml',
                percentage: 0.25 + index * 0.1,
                label: `Favorite dream scene ${index}`,
                savedAt: '2026-10-02T00:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: `ann-lathe-${index}`,
                cfi: `epubcfi(/6/2!/4/${10 + index * 2})`,
                excerpt: 'A rock, a tree, a cloud.',
                note: `Key passage ${index}`,
                createdAt: '2026-10-02T00:00:00.000Z',
              },
            ],
          },
          {
            // Same title as 99:990, but seriesId, chapterId, and chapterKey all differ -> must skip!
            bookId: 'primary:30:300',
            title: 'The Wind’s Twelve Quarters',
            author: 'Ursula K. Le Guin',
            series: 'Short Stories',
            libraryId: 1,
            seriesId: 30,
            chapterId: 300,
            chapterKey: 'isbn:9780553264920',
            bookmarks: [
              {
                id: 'bm-ambiguous',
                cfi: 'epubcfi(/6/2!/4/8)',
                href: 'ch2.xhtml',
                percentage: 0.5,
                label: 'Should skip',
                savedAt: '2026-10-02T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
          {
            // Unsynced book in the newly added 'Essays' library -> stages cleanly in preferences!
            bookId: 'primary:50:500',
            title: 'Dancing at the Edge of the World',
            author: 'Ursula K. Le Guin',
            series: null,
            libraryId: 2,
            seriesId: 50,
            chapterId: 500,
            chapterKey: 'isbn:9780802135292',
            bookmarks: [
              {
                id: 'bm-staged-essay',
                cfi: 'epubcfi(/6/2!/4/20)',
                href: 'essay.xhtml',
                percentage: 0.3,
                label: 'Carrier bag theory',
                savedAt: '2026-10-02T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
        ],
        fingerprint,
      );

      const currentPasteInput =
        backupSection.querySelector<HTMLTextAreaElement>('textarea') ??
        (() => {
          findButton(backupSection, 'Paste JSON backup')!.click();
          flushSync();
          return backupSection.querySelector<HTMLTextAreaElement>('textarea')!;
        })();
      currentPasteInput.value = validBackupJson;
      currentPasteInput.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();

      findButton(backupSection, 'Restore pasted JSON')!.click();
      flushSync();

      await vi.waitFor(() => {
        expect(target.textContent).toContain('Restored bookmarks and notes for 2 books.');
      });
    }

    const prefsAfterRestore = await getPreferences([
      bookmarksPreferenceKey(syncedBook.id),
      annotationsPreferenceKey(syncedBook.id),
      bookmarksPreferenceKey(sameTitleDifferentWork.id),
      bookmarksPreferenceKey(`${rotatedServerId}:50:500`),
    ]);
    expect(
      JSON.parse(prefsAfterRestore.get(bookmarksPreferenceKey(syncedBook.id)) ?? '[]'),
    ).toHaveLength(2);
    expect(
      JSON.parse(prefsAfterRestore.get(annotationsPreferenceKey(syncedBook.id)) ?? '[]'),
    ).toHaveLength(2);
    expect(prefsAfterRestore.has(bookmarksPreferenceKey(sameTitleDifferentWork.id))).toBe(false);
    expect(
      JSON.parse(
        prefsAfterRestore.get(bookmarksPreferenceKey(`${rotatedServerId}:50:500`)) ?? '[]',
      ),
    ).toMatchObject([{ id: 'bm-staged-essay', label: 'Carrier bag theory' }]);

    // Verify SQLite relational tables + WAL + foreign_keys invariants!
    const db = harness.getSqliteDb()!;
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(
      16,
    );
    expect(
      (
        db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
      ).journal_mode.toLowerCase(),
    ).toBe('wal');
    expect((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(
      1,
    );
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.prepare('SELECT book_id, id FROM bookmarks ORDER BY id').all()).toEqual([
      { book_id: syncedBook.id, id: `${syncedBook.id}:bm-lathe-0` },
      { book_id: syncedBook.id, id: `${syncedBook.id}:bm-lathe-1` },
    ]);
    expect(db.prepare('SELECT book_id, id FROM annotations ORDER BY id').all()).toEqual([
      { book_id: syncedBook.id, id: `${syncedBook.id}:ann-lathe-0` },
      { book_id: syncedBook.id, id: `${syncedBook.id}:ann-lathe-1` },
    ]);
  });
});
