// @vitest-environment node

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRotatedServerId } from '../kavita/connection';
import {
  annotationsPreferenceKey,
  bookmarksPreferenceKey,
  noteMetaPreferenceKey,
  parseReadingNotesBackup,
  READING_NOTE_PREFERENCE_PREFIXES,
  serializeReadingNotesBackup,
} from '../reader/notes-backup';
import { createSqliteTestAdapter } from './fixtures/sqlite-test-adapter';
import { createTestBook, testServer } from './fixtures/test-records';
import { chooseOpenProgress } from '../sync/conflict';

const native = vi.hoisted(() => ({
  platform: 'android' as 'android' | 'ios',
  hasRegisteredConnection: false,
  databasePath: '',
  database: null as DatabaseSync | null,
  isOpen: false,
  failPragmaContains: null as string | null,
  failTransactionAt: null as number | null,
  failStatementMatching: null as string | null,
  onTransactionTask: null as ((index: number) => void | Promise<void>) | null,
  beforeQuery: null as ((statement: string) => void | Promise<void>) | null,
  beforeOpenDatabase: null as (() => void | Promise<void>) | null,
  createAdapter: null as (() => unknown) | null,
  files: new Map<string, string>(),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => native.platform,
    isNativePlatform: () => true,
  },
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Encoding: { UTF8: 'utf8' },
  Filesystem: {
    mkdir: vi.fn(async () => {}),
    readFile: vi.fn(async ({ path }: { path: string }) => {
      const value = native.files.get(path);
      if (value === undefined) throw new Error('File does not exist');
      return { data: value };
    }),
    writeFile: vi.fn(async ({ path, data }: { path: string; data: string }) => {
      native.files.set(path, data);
    }),
    rename: vi.fn(async ({ from, to }: { from: string; to: string }) => {
      const value = native.files.get(from);
      if (value !== undefined) {
        native.files.set(to, value);
        native.files.delete(from);
      }
    }),
    deleteFile: vi.fn(async ({ path }: { path: string }) => {
      native.files.delete(path);
    }),
  },
}));

vi.mock('@capacitor-community/sqlite', () => ({
  CapacitorSQLite: {
    isDatabase: async () => ({ result: existsSync(native.databasePath) }),
    deleteDatabase: async () => {
      if (native.database) native.database.close();
      native.database = null;
      native.isOpen = false;
      rmSync(native.databasePath, { force: true });
    },
  },
  SQLiteConnection: class {
    async checkConnectionsConsistency(): Promise<{ result: boolean }> {
      return { result: native.hasRegisteredConnection && native.isOpen };
    }
    async isConnection(): Promise<{ result: boolean }> {
      return { result: native.hasRegisteredConnection && native.isOpen };
    }
    async retrieveConnection(): Promise<unknown> {
      return native.createAdapter?.();
    }
    async createConnection(): Promise<unknown> {
      native.hasRegisteredConnection = true;
      return native.createAdapter?.();
    }
    async closeConnection(): Promise<void> {
      if (native.database) native.database.close();
      native.database = null;
      native.isOpen = false;
      native.hasRegisteredConnection = false;
    }
  },
}));

describe('SQLite portable v3 reading notes backup restore and server removal', () => {
  let directory = '';

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'turnleaf-notes-sqlite-'));
    native.platform = 'android';
    native.hasRegisteredConnection = false;
    native.databasePath = join(directory, 'turnleafSQLite.db');
    native.database = null;
    native.isOpen = false;
    native.createAdapter = () => createSqliteTestAdapter(native);
  });

  afterEach(() => {
    if (native.database) native.database.close();
    native.database = null;
    native.isOpen = false;
    native.hasRegisteredConnection = false;
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it('commits synced books and skips missing books without SQLite FOREIGN KEY batch rollback while remapping rotated server IDs', async () => {
    vi.resetModules();
    const database = await import('./database');

    const rotatedId = createRotatedServerId('primary');
    const rotatedServer = {
      ...testServer,
      id: rotatedId,
      credentialRef: `cred_${rotatedId}`,
    };
    const syncedBook = createTestBook({
      id: `${rotatedId}:88:880:990`,
      serverId: rotatedId,
      libraryId: 2,
      seriesId: 88,
      volumeId: 18,
      chapterId: 880,
      fileId: 990,
      title: 'The Left Hand of Darkness',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      chapterKey: 'isbn:9780441478125',
    });

    await database.saveServer(rotatedServer);
    await database.reconcileBooks(rotatedId, [syncedBook]);
    await database.setPreference('librarySort', 'title');

    // Seed an older local note and bookmark on the rotated book so recency merge is exercised too.
    await database.setPreferences(
      new Map([
        [
          annotationsPreferenceKey(syncedBook.id),
          JSON.stringify([
            {
              id: 'ann-1',
              cfi: 'epubcfi(/6/4!/4/2)',
              excerpt: 'Light is the left hand of darkness',
              note: 'Initial note',
              createdAt: '2026-10-01T00:00:00.000Z',
            },
          ]),
        ],
        [
          bookmarksPreferenceKey(syncedBook.id),
          JSON.stringify([
            {
              id: 'bm-1',
              cfi: 'epubcfi(/6/2!/4/2)',
              href: 'chapter-1.xhtml',
              percentage: 0.12,
              label: 'Initial label',
              savedAt: '2026-10-01T00:00:00.000Z',
            },
          ]),
        ],
      ]),
    );

    const backup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            // Exported from an earlier `primary` namespace before server rotation & library re-index
            bookId: 'primary:10:100:500',
            title: 'The Left Hand of Darkness',
            author: 'Ursula K. Le Guin',
            series: 'Hainish Cycle',
            chapterKey: 'isbn:978-0-441-47812-5',
            seriesId: 10,
            chapterId: 100,
            fileId: 500,
            bookmarks: [
              {
                id: 'bm-1',
                cfi: 'epubcfi(/6/2!/4/2)',
                href: 'chapter-1.xhtml',
                percentage: 0.12,
                label: 'Renamed in v3 backup',
                savedAt: '2026-10-01T00:00:00.000Z',
                updatedAt: '2026-11-15T10:30:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'ann-1',
                cfi: 'epubcfi(/6/4!/4/2)',
                excerpt: 'Light is the left hand of darkness',
                note: 'Updated reflection in v3 backup',
                createdAt: '2026-10-01T00:00:00.000Z',
                updatedAt: '2026-11-15T10:30:00.000Z',
                chapter: 'Chapter 1',
                percentage: 0.15,
              },
            ],
          },
          {
            // Book absent from SQLite `books` table — staged in `preferences` without FOREIGN KEY constraint failure
            bookId: 'primary:999:9999:9999',
            title: 'Book Not Yet Synced',
            author: 'Ursula K. Le Guin',
            series: null,
            seriesId: 999,
            chapterId: 9999,
            fileId: 9999,
            bookmarks: [
              {
                id: 'bm-missing',
                cfi: 'epubcfi(/6/8!/4/2)',
                href: 'chapter-9.xhtml',
                percentage: 0.8,
                label: 'Missing book bookmark',
                savedAt: '2026-10-05T00:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'ann-missing',
                cfi: 'epubcfi(/6/8!/4/4)',
                excerpt: 'Passage from unsynced book',
                note: 'Unsynced note',
                createdAt: '2026-10-05T00:00:00.000Z',
              },
            ],
          },
          {
            // Foreign server entry without portable identity — skipped
            bookId: 'other-server:77:777',
            title: 'other-server:77:777',
            author: null,
            series: null,
            bookmarks: [
              {
                id: 'bm-foreign',
                cfi: 'epubcfi(/6/10!/4/2)',
                href: 'chapter-10.xhtml',
                percentage: 0.9,
                label: 'Foreign bookmark',
                savedAt: '2026-10-05T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
        ],
        'b'.repeat(64),
      ),
    );

    const outcome = await database.restoreReadingNotesBackupForCatalog(backup, rotatedId);
    expect(outcome).toEqual({
      matchedBookCount: 1,
      stagedBookCount: 1,
      skippedBookCount: 1,
    });

    // Relational SQLite rows are committed for the matched book and absent for the staged book until synced.
    const annotationRows = native
      .database!.prepare('SELECT book_id, note, updated_at FROM annotations')
      .all();
    expect(annotationRows).toEqual([
      {
        book_id: syncedBook.id,
        note: 'Updated reflection in v3 backup',
        updated_at: '2026-11-15T10:30:00.000Z',
      },
    ]);

    const bookmarkRows = native
      .database!.prepare('SELECT book_id, label, updated_at FROM bookmarks')
      .all();
    expect(bookmarkRows).toEqual([
      {
        book_id: syncedBook.id,
        label: 'Renamed in v3 backup',
        updated_at: '2026-11-15T10:30:00.000Z',
      },
    ]);

    const stagedBookId = `${rotatedId}:999:9999:9999`;
    const notePrefs = await database.getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES);
    expect(JSON.parse(notePrefs.get(annotationsPreferenceKey(syncedBook.id))!)).toEqual([
      expect.objectContaining({
        note: 'Updated reflection in v3 backup',
        updatedAt: '2026-11-15T10:30:00.000Z',
      }),
    ]);
    expect(JSON.parse(notePrefs.get(bookmarksPreferenceKey(syncedBook.id))!)).toEqual([
      expect.objectContaining({
        label: 'Renamed in v3 backup',
        updatedAt: '2026-11-15T10:30:00.000Z',
      }),
    ]);
    expect(notePrefs.has(noteMetaPreferenceKey(syncedBook.id))).toBe(true);
    expect(notePrefs.has(annotationsPreferenceKey(stagedBookId))).toBe(false);
    expect(notePrefs.has(bookmarksPreferenceKey(stagedBookId))).toBe(false);
    expect(notePrefs.has(noteMetaPreferenceKey(stagedBookId))).toBe(false);

    const stagedRows = native
      .database!.prepare(
        'SELECT server_id, source_book_id, title, bookmarks_json, annotations_json FROM staged_reading_notes',
      )
      .all() as Array<{
      server_id: string;
      source_book_id: string;
      title: string;
      bookmarks_json: string;
      annotations_json: string;
    }>;
    expect(stagedRows).toHaveLength(1);
    expect(stagedRows[0]).toMatchObject({
      server_id: rotatedId,
      source_book_id: stagedBookId,
      title: 'Book Not Yet Synced',
    });
    expect(JSON.parse(stagedRows[0]!.annotations_json)).toEqual([
      expect.objectContaining({ note: 'Unsynced note' }),
    ]);
    expect(JSON.parse(stagedRows[0]!.bookmarks_json)).toEqual([
      expect.objectContaining({ label: 'Missing book bookmark' }),
    ]);

    // Removing the server deletes relational study rows, staged_reading_notes (via ON DELETE CASCADE), AND matched preferences.
    await database.removeServer(rotatedId);
    expect(native.database!.prepare('SELECT * FROM staged_reading_notes').all()).toEqual([]);
    const afterRemove = await database.getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES);
    expect([...afterRemove.keys()]).toEqual([]);
    const globalPrefs = await database.getPreferences(['librarySort']);
    expect(globalPrefs.get('librarySort')).toBe('title');
  });

  it('restores unmatched v3 notes before books enter SQLite catalog and promotes them into relational study tables on reconcileBooks', async () => {
    vi.resetModules();
    const database = await import('./database');

    const rotatedId = createRotatedServerId('primary');
    const rotatedServer = {
      ...testServer,
      id: rotatedId,
      credentialRef: `cred_${rotatedId}`,
    };
    await database.saveServer(rotatedServer);

    // Confirm catalog is completely empty before restore (`books` has 0 rows, `PRAGMA foreign_keys = ON`).
    expect(
      native.database!.prepare('SELECT COUNT(*) AS count FROM books').get() as { count: number },
    ).toEqual({ count: 0 });

    const backup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: 'primary:10:100:500',
            title: 'The Left Hand of Darkness',
            author: 'Ursula K. Le Guin',
            series: 'Hainish Cycle',
            chapterKey: 'isbn:978-0-441-47812-5',
            seriesId: 10,
            chapterId: 100,
            fileId: 500,
            bookmarks: [
              {
                id: 'bm-pre-1',
                cfi: 'epubcfi(/6/2!/4/2)',
                href: 'chapter-1.xhtml',
                percentage: 0.12,
                label: 'Restored before sync',
                savedAt: '2026-10-01T00:00:00.000Z',
                updatedAt: '2026-11-20T09:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'ann-pre-1',
                cfi: 'epubcfi(/6/4!/4/2)',
                excerpt: 'Light is the left hand of darkness',
                note: 'Restored note before catalog sync',
                createdAt: '2026-10-01T00:00:00.000Z',
                updatedAt: '2026-11-20T09:00:00.000Z',
                chapter: 'Chapter 1',
                percentage: 0.15,
              },
            ],
          },
          {
            bookId: 'primary:20:200:600',
            title: 'The Dispossessed',
            author: 'Ursula K. Le Guin',
            series: 'Hainish Cycle',
            seriesId: 20,
            chapterId: 200,
            fileId: 600,
            bookmarks: [
              {
                id: 'bm-pre-2',
                cfi: 'epubcfi(/6/6!/4/2)',
                href: 'chapter-3.xhtml',
                percentage: 0.34,
                label: 'Coordinate-matched bookmark',
                savedAt: '2026-10-03T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
        ],
        'c'.repeat(64),
      ),
    );

    const outcome = await database.restoreReadingNotesBackupForCatalog(backup, rotatedId);
    expect(outcome).toEqual({
      matchedBookCount: 0,
      stagedBookCount: 2,
      skippedBookCount: 0,
    });

    // Relational study tables stay empty until books enter `books`, avoiding FK violations.
    expect(native.database!.prepare('SELECT * FROM annotations').all()).toEqual([]);
    expect(native.database!.prepare('SELECT * FROM bookmarks').all()).toEqual([]);

    // Preference flushes on unmatched book IDs also succeed cleanly with `PRAGMA foreign_keys = ON`.
    const extraStagedBookmark = {
      id: 'bm-pre-2b',
      cfi: 'epubcfi(/6/6!/4/8)',
      href: 'chapter-3.xhtml',
      percentage: 0.36,
      label: 'Added while staged',
      savedAt: '2026-10-04T00:00:00.000Z',
    };
    await database.setPreference(
      bookmarksPreferenceKey(`${rotatedId}:20:200:600`),
      JSON.stringify([
        {
          id: 'bm-pre-2',
          cfi: 'epubcfi(/6/6!/4/2)',
          href: 'chapter-3.xhtml',
          percentage: 0.34,
          label: 'Coordinate-matched bookmark',
          savedAt: '2026-10-03T00:00:00.000Z',
        },
        extraStagedBookmark,
      ]),
    );

    // Now the catalog syncs: Book 1 arrives with re-indexed Kavita IDs (matched via ISBN),
    // and Book 2 arrives with matching coordinates.
    const reindexedBook1 = createTestBook({
      id: `${rotatedId}:88:880:990`,
      serverId: rotatedId,
      libraryId: 2,
      seriesId: 88,
      volumeId: 18,
      chapterId: 880,
      fileId: 990,
      title: 'The Left Hand of Darkness',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      chapterKey: 'isbn:9780441478125',
    });
    const exactCoordBook2 = createTestBook({
      id: `${rotatedId}:20:200:600`,
      serverId: rotatedId,
      libraryId: 2,
      seriesId: 20,
      volumeId: 2,
      chapterId: 200,
      fileId: 600,
      title: 'The Dispossessed',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      chapterKey: null,
    });

    await database.reconcileBooks(rotatedId, [reindexedBook1, exactCoordBook2]);

    // Relational SQLite `annotations` and `bookmarks` tables now hold the promoted study rows!
    const promotedAnnotations = native
      .database!.prepare('SELECT book_id, note, updated_at FROM annotations ORDER BY book_id')
      .all();
    expect(promotedAnnotations).toEqual([
      {
        book_id: reindexedBook1.id,
        note: 'Restored note before catalog sync',
        updated_at: '2026-11-20T09:00:00.000Z',
      },
    ]);

    const promotedBookmarks = native
      .database!.prepare(
        'SELECT book_id, label, updated_at FROM bookmarks ORDER BY book_id, saved_at DESC',
      )
      .all();
    expect(promotedBookmarks).toEqual([
      {
        book_id: exactCoordBook2.id,
        label: 'Added while staged',
        updated_at: '2026-10-04T00:00:00.000Z',
      },
      {
        book_id: exactCoordBook2.id,
        label: 'Coordinate-matched bookmark',
        updated_at: '2026-10-03T00:00:00.000Z',
      },
      {
        book_id: reindexedBook1.id,
        label: 'Restored before sync',
        updated_at: '2026-11-20T09:00:00.000Z',
      },
    ]);

    // Superseded staged preference keys under `${rotatedId}:10:100:500` were cleaned up.
    const oldStagedRowCount = native
      .database!.prepare('SELECT COUNT(*) AS count FROM preferences WHERE key LIKE ?')
      .get(`%:${rotatedId}:10:100:500`) as { count: number };
    expect(oldStagedRowCount).toEqual({ count: 0 });

    const notePrefsAfterSync = await database.getPreferencesByPrefix(
      READING_NOTE_PREFERENCE_PREFIXES,
    );
    expect(
      JSON.parse(notePrefsAfterSync.get(annotationsPreferenceKey(reindexedBook1.id))!),
    ).toEqual([
      expect.objectContaining({
        note: 'Restored note before catalog sync',
        updatedAt: '2026-11-20T09:00:00.000Z',
      }),
    ]);
    expect(
      JSON.parse(notePrefsAfterSync.get(bookmarksPreferenceKey(exactCoordBook2.id))!),
    ).toHaveLength(2);
  });

  it('restores matched retained books and skips unmatched foreign local-namespace entries without staging preferences when stageUnmatchedBooks is false', async () => {
    vi.resetModules();
    const database = await import('./database');

    await database.saveServer({
      ...testServer,
      id: 'primary',
      credentialRef: 'cred_primary',
    });
    const activeBook = createTestBook({
      id: 'primary:1:10:100',
      serverId: 'primary',
      seriesId: 1,
      chapterId: 10,
      fileId: 100,
      title: 'Active Book',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
    });
    const retainedBook = createTestBook({
      id: 'primary:2:20:200',
      serverId: 'primary',
      seriesId: 2,
      chapterId: 20,
      fileId: 200,
      title: 'Retained Offline Book',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      downloadPath: 'books/retained.epub',
      downloadStatus: 'available',
    });
    await database.reconcileBooks('primary', [activeBook, retainedBook]);
    // Mark retainedBook remoteAvailable = 0 on next reconcile, then clear download_path so hasLocalData is initially false
    await database.reconcileBooks('primary', [activeBook]);
    native
      .database!.prepare(
        "UPDATE books SET download_path = NULL, download_status = 'none' WHERE id = ?",
      )
      .run(retainedBook.id);

    const initialBooks = await database.getBooks('primary');
    expect(initialBooks.find((item) => item.id === retainedBook.id)).toMatchObject({
      remoteAvailable: false,
      hasLocalData: false,
    });

    const foreignBackup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: 'server_1755555555555:88:880:990',
            title: 'Retained Offline Book',
            author: 'Ursula K. Le Guin',
            series: 'Hainish Cycle',
            bookmarks: [
              {
                id: 'bm-retained',
                cfi: 'epubcfi(/6/2!/4/2)',
                href: 'chapter-1.xhtml',
                percentage: 0.25,
                label: 'Cross-server bookmark',
                savedAt: '2026-10-10T00:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'ann-retained',
                cfi: 'epubcfi(/6/4!/4/2)',
                excerpt: 'Cross-server highlight',
                note: 'Restored on matching retained book',
                createdAt: '2026-10-10T00:00:00.000Z',
              },
            ],
          },
          {
            bookId: 'primary:999:888:777',
            title: 'Unmatched Foreign Primary Book',
            author: 'Different Author',
            series: null,
            bookmarks: [
              {
                id: 'bm-unmatched-primary',
                cfi: 'epubcfi(/6/8!/4/2)',
                href: 'chapter-2.xhtml',
                percentage: 0.5,
                label: 'Should not stage',
                savedAt: '2026-10-10T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
          {
            bookId: 'server_1755555555555:555:444',
            title: 'Unmatched Foreign Rotated Book',
            author: 'Different Author',
            series: null,
            bookmarks: [
              {
                id: 'bm-unmatched-rotated',
                cfi: 'epubcfi(/6/10!/4/2)',
                href: 'chapter-3.xhtml',
                percentage: 0.7,
                label: 'Should not stage either',
                savedAt: '2026-10-10T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
        ],
        'd'.repeat(64),
      ),
    );

    const outcome = await database.restoreReadingNotesBackupForCatalog(
      foreignBackup,
      'primary',
      () => true,
      { stageUnmatchedBooks: false },
    );
    expect(outcome).toEqual({
      matchedBookCount: 1,
      stagedBookCount: 0,
      skippedBookCount: 2,
    });

    expect(native.database!.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(native.database!.prepare('SELECT book_id, note FROM annotations').all()).toEqual([
      { book_id: retainedBook.id, note: 'Restored on matching retained book' },
    ]);
    expect(native.database!.prepare('SELECT book_id, label FROM bookmarks').all()).toEqual([
      { book_id: retainedBook.id, label: 'Cross-server bookmark' },
    ]);

    const notePrefs = await database.getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES);
    expect(notePrefs.has(bookmarksPreferenceKey(retainedBook.id))).toBe(true);
    expect(notePrefs.has(bookmarksPreferenceKey('primary:999:888:777'))).toBe(false);
    expect(notePrefs.has(bookmarksPreferenceKey('primary:555:444'))).toBe(false);

    const refreshedBooks = await database.getBooks('primary');
    expect(refreshedBooks.find((item) => item.id === retainedBook.id)).toMatchObject({
      remoteAvailable: false,
      hasLocalData: true,
    });
  });

  it('batches multi-row study upserts, chunks executeSet within 200 statements and 1 MiB, skips full FROM books scan when catalogBooks is provided, and guards against concurrently deleted books', async () => {
    vi.resetModules();
    const queries: string[] = [];
    const executeSetBatches: Array<{ count: number; bytes: number; statements: string[] }> = [];
    const baseCreateAdapter = native.createAdapter!;
    native.createAdapter = () => {
      const adapter = baseCreateAdapter() as ReturnType<typeof createSqliteTestAdapter>;
      return {
        ...adapter,
        async query(statement: string, values?: unknown[]) {
          queries.push(statement);
          return adapter.query(statement, values);
        },
        async executeSet(
          tasks: Array<{ statement: string; values: unknown[] }>,
          transaction?: boolean,
        ) {
          executeSetBatches.push({
            count: tasks.length,
            bytes: Buffer.byteLength(JSON.stringify(tasks), 'utf8'),
            statements: tasks.map((task) => task.statement),
          });
          return adapter.executeSet(tasks, transaction);
        },
      };
    };

    const database = await import('./database');

    const serverId = testServer.id;
    await database.saveServer(testServer);
    const persistedBooks = Array.from({ length: 45 }, (_, index) =>
      createTestBook({
        id: `${serverId}:${index + 1}:${(index + 1) * 10}:${(index + 1) * 100}`,
        serverId,
        libraryId: 1,
        seriesId: index + 1,
        volumeId: index + 1,
        chapterId: (index + 1) * 10,
        fileId: (index + 1) * 100,
        title: `Scale Book ${index + 1}`,
        author: 'Author Name',
        series: 'Scale Series',
        chapterKey: `isbn:978000000${String(index + 1).padStart(4, '0')}`,
      }),
    );
    await database.reconcileBooks(serverId, persistedBooks);

    // Simulate a hydrated book that was concurrently deleted before restore runs.
    const deletedHydratedBook = createTestBook({
      id: `${serverId}:999:9990:99900`,
      serverId,
      libraryId: 1,
      seriesId: 999,
      volumeId: 999,
      chapterId: 9990,
      fileId: 99900,
      title: 'Concurrently Deleted Book',
      author: 'Author Name',
      series: null,
      chapterKey: null,
    });

    queries.length = 0;
    executeSetBatches.length = 0;

    // Create a backup with 45 persisted books (each with 6 annotations & 6 bookmarks -> 270 annotations + 270 bookmarks)
    // plus the concurrently deleted hydrated book, with large notes to also exercise byte-size chunking.
    const largeNote = 'N'.repeat(1_800);
    const backup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          ...persistedBooks.map((book, bookIndex) => ({
            bookId: book.id,
            title: book.title,
            author: book.author,
            series: book.series,
            libraryId: book.libraryId,
            seriesId: book.seriesId,
            chapterId: book.chapterId,
            fileId: book.fileId ?? null,
            chapterKey: book.chapterKey ?? null,
            bookmarks: Array.from({ length: 6 }, (_, bmIndex) => ({
              id: `bm-${bookIndex}-${bmIndex}`,
              cfi: `epubcfi(/6/4!/4/${bookIndex}/${bmIndex})`,
              href: 'ch1.xhtml',
              percentage: 0.1 * (bmIndex + 1),
              label: `Bookmark ${bmIndex}`,
              savedAt: '2026-10-01T00:00:00.000Z',
            })),
            annotations: Array.from({ length: 6 }, (_, annIndex) => ({
              id: `ann-${bookIndex}-${annIndex}`,
              cfi: `epubcfi(/6/6!/4/${bookIndex}/${annIndex})`,
              excerpt: `Excerpt ${bookIndex}-${annIndex}`,
              note: `${largeNote}-${bookIndex}-${annIndex}`,
              createdAt: '2026-10-01T00:00:00.000Z',
              href: 'ch1.xhtml',
              chapter: 'Chapter 1',
              percentage: 0.2,
            })),
          })),
          {
            bookId: deletedHydratedBook.id,
            title: deletedHydratedBook.title,
            author: deletedHydratedBook.author,
            series: deletedHydratedBook.series,
            bookmarks: [
              {
                id: 'bm-deleted',
                cfi: 'epubcfi(/6/4!/4/999)',
                href: 'ch1.xhtml',
                percentage: 0.5,
                label: 'Deleted book bookmark',
                savedAt: '2026-10-01T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
        ],
        'e'.repeat(64),
      ),
    );

    const matchedIdsReported: string[] = [];
    const outcome = await database.restoreReadingNotesBackupForCatalog(
      backup,
      serverId,
      () => true,
      {
        catalogBooks: [...persistedBooks, deletedHydratedBook],
        onMatchedBookIds: (ids) => {
          matchedIdsReported.push(...ids);
        },
      },
    );

    expect(outcome).toEqual({
      matchedBookCount: 45,
      stagedBookCount: 1,
      skippedBookCount: 0,
    });
    expect(matchedIdsReported).toHaveLength(45);
    expect(matchedIdsReported).not.toContain(deletedHydratedBook.id);

    // Must skip 9-column full catalog scan and use chunked ID confirmation instead
    expect(queries.some((sql) => sql.includes('SELECT id, library_id, series_id'))).toBe(false);
    expect(
      queries.some((sql) => sql.includes('SELECT id FROM books WHERE server_id = ? AND id IN (')),
    ).toBe(true);

    // Every executeSet batch must stay within 200 statements and 1 MiB serialized JSON
    expect(executeSetBatches.length).toBeGreaterThanOrEqual(2);
    for (const batch of executeSetBatches) {
      expect(batch.count).toBeLessThanOrEqual(200);
      expect(batch.bytes).toBeLessThanOrEqual(1024 * 1024);
    }

    // Study upserts must be multi-row (far fewer than 270 annotation + 270 bookmark statements)
    const allStatements = executeSetBatches.flatMap((batch) => batch.statements);
    const annotationInserts = allStatements.filter((sql) =>
      sql.startsWith('INSERT INTO annotations'),
    );
    const bookmarkInserts = allStatements.filter((sql) => sql.startsWith('INSERT INTO bookmarks'));
    expect(annotationInserts.length).toBeGreaterThan(0);
    expect(annotationInserts.length).toBeLessThan(30);
    expect(bookmarkInserts.length).toBeGreaterThan(0);
    expect(bookmarkInserts.length).toBeLessThan(30);

    // Foreign key integrity preserved and all 270 annotations + 270 bookmarks committed
    expect(native.database!.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    const annotationCount = native
      .database!.prepare('SELECT COUNT(*) AS count FROM annotations')
      .get() as { count: number };
    const bookmarkCount = native
      .database!.prepare('SELECT COUNT(*) AS count FROM bookmarks')
      .get() as { count: number };
    expect(annotationCount.count).toBe(270);
    expect(bookmarkCount.count).toBe(270);
  });

  it('batches removed study record deletes with IN (...) predicates and stops between executeSet chunks when shouldCommit turns false', async () => {
    vi.resetModules();
    const executedStatements: string[] = [];
    let cancelAfterCalls: number | null = null;
    let restoreExecuteSetCalls = 0;
    let keepCommitting = true;
    const baseCreateAdapter = native.createAdapter!;
    native.createAdapter = () => {
      const adapter = baseCreateAdapter() as ReturnType<typeof createSqliteTestAdapter>;
      return {
        ...adapter,
        async executeSet(
          tasks: Array<{ statement: string; values: unknown[] }>,
          transaction?: boolean,
        ) {
          for (const task of tasks) executedStatements.push(task.statement);
          const result = await adapter.executeSet(tasks, transaction);
          if (cancelAfterCalls !== null) {
            restoreExecuteSetCalls += 1;
            if (restoreExecuteSetCalls >= cancelAfterCalls) {
              keepCommitting = false;
            }
          }
          return result;
        },
      };
    };

    const database = await import('./database');

    const serverId = testServer.id;
    await database.saveServer(testServer);
    const books = Array.from({ length: 40 }, (_, index) =>
      createTestBook({
        id: `${serverId}:${index + 1}:${(index + 1) * 10}:${(index + 1) * 100}`,
        serverId,
        libraryId: 1,
        seriesId: index + 1,
        volumeId: index + 1,
        chapterId: (index + 1) * 10,
        fileId: (index + 1) * 100,
        title: `Batch Book ${index + 1}`,
        author: 'Author',
        series: null,
      }),
    );
    await database.reconcileBooks(serverId, books);

    const firstBook = books[0]!;
    const initialBookmarks = Array.from({ length: 10 }, (_, index) => ({
      id: `bm-del-${index}`,
      cfi: `epubcfi(/6/4!/4/${index})`,
      href: 'ch1.xhtml',
      percentage: 0.05 * (index + 1),
      label: `BM ${index}`,
      savedAt: '2026-10-01T00:00:00.000Z',
    }));
    await database.setPreference(
      bookmarksPreferenceKey(firstBook.id),
      JSON.stringify(initialBookmarks),
    );
    executedStatements.length = 0;

    // 1. Remove 8 of the 10 bookmarks in one preference update -> should emit a single batched IN (...) delete statement
    await database.setPreference(
      bookmarksPreferenceKey(firstBook.id),
      JSON.stringify(initialBookmarks.slice(0, 2)),
    );
    const deleteBookmarkStatements = executedStatements.filter((sql) =>
      sql.startsWith('DELETE FROM bookmarks WHERE book_id=? AND id IN ('),
    );
    expect(deleteBookmarkStatements).toHaveLength(1);
    const remainingCount = native
      .database!.prepare('SELECT COUNT(*) AS count FROM bookmarks')
      .get() as { count: number };
    expect(remainingCount.count).toBe(2);

    // 2. Multi-batch restore stops between executeSet chunks when shouldCommit() turns false
    cancelAfterCalls = 1;
    restoreExecuteSetCalls = 0;
    const largeNote = 'X'.repeat(2_000);
    const multiBatchBackup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        books.map((book, bookIndex) => ({
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          bookmarks: [],
          annotations: Array.from({ length: 6 }, (_, annIndex) => ({
            id: `ann-cancel-${bookIndex}-${annIndex}`,
            cfi: `epubcfi(/6/6!/4/${bookIndex}/${annIndex})`,
            excerpt: `Excerpt ${bookIndex}-${annIndex}`,
            note: `${largeNote}-${bookIndex}-${annIndex}`,
            createdAt: '2026-10-01T00:00:00.000Z',
          })),
        })),
        'f'.repeat(64),
      ),
    );
    const cancelledOutcome = await database.restoreReadingNotesBackupForCatalog(
      multiBatchBackup,
      serverId,
      () => keepCommitting,
      { catalogBooks: books },
    );
    expect(cancelledOutcome).toEqual({
      matchedBookCount: 0,
      stagedBookCount: 0,
      skippedBookCount: 0,
    });
    expect(restoreExecuteSetCalls).toBe(1);
  });

  it('upserts newer v4 reading_state rows in SQLite without overwriting newer local rows or queueing syncProgress:false uploads', async () => {
    vi.resetModules();
    const database = await import('./database');

    await database.saveServer({ ...testServer, id: 'primary', credentialRef: 'cred_primary' });

    const unsyncedMultiFile = createTestBook({
      id: 'primary:50:500:101',
      serverId: 'primary',
      seriesId: 50,
      chapterId: 500,
      fileId: 101,
      title: 'Omnibus Box - Part 1.epub',
      author: 'Omnibus Author',
      series: 'Omnibus Collection',
      fileName: 'Omnibus Box - Part 1.epub',
      multiFileChapter: true,
      syncProgress: false,
    });
    const newerLocalBook = createTestBook({
      id: 'primary:60:600',
      serverId: 'primary',
      seriesId: 60,
      chapterId: 600,
      fileId: 102,
      title: 'Newer Local Book',
      author: 'Local Author',
      series: null,
    });
    await database.reconcileBooks('primary', [unsyncedMultiFile, newerLocalBook]);
    await database.saveLocalProgress(
      newerLocalBook,
      'epubcfi(/6/30!/4/2)',
      '/body/p[30]',
      0.9,
      15,
      'Chapter 15',
    );

    const backup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: unsyncedMultiFile.id,
            title: unsyncedMultiFile.title,
            author: unsyncedMultiFile.author,
            series: unsyncedMultiFile.series,
            fileName: unsyncedMultiFile.fileName ?? null,
            readingState: {
              cfi: 'epubcfi(/6/14!/4/2/1:0)',
              xpath: '/body/p[7]',
              percentage: 0.68,
              chapterLabel: 'Chapter 7',
              localUpdatedAt: '2026-11-10T12:00:00.000Z',
            },
            bookmarks: [],
            annotations: [],
          },
          {
            bookId: newerLocalBook.id,
            title: newerLocalBook.title,
            author: newerLocalBook.author,
            series: newerLocalBook.series,
            readingState: {
              cfi: 'epubcfi(/6/4!/4/2)',
              xpath: '/body/p[2]',
              percentage: 0.12,
              chapterLabel: 'Chapter 1',
              localUpdatedAt: '2020-01-01T00:00:00.000Z',
            },
            bookmarks: [],
            annotations: [],
          },
        ],
        'c'.repeat(64),
      ),
    );

    const outcome = await database.restoreReadingNotesBackupForCatalog(
      backup,
      'primary',
      () => true,
      { includeSummary: true },
    );
    expect(outcome.matchedBookCount).toBe(2);
    expect(outcome.restoredPositionCount).toBe(1);
    expect(native.database!.prepare('PRAGMA user_version').get()).toEqual({ user_version: 21 });
    expect(native.database!.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    const states = await database.getReadingStatesForServer('primary');
    expect(states.get(unsyncedMultiFile.id)).toMatchObject({
      cfi: 'epubcfi(/6/14!/4/2/1:0)',
      xpath: '/body/p[7]',
      percentage: 0.68,
      chapterLabel: 'Chapter 7',
      localUpdatedAt: '2026-11-10T12:00:00.000Z',
      pendingSync: false,
    });
    expect(states.get(newerLocalBook.id)?.percentage).toBe(0.9);
    const queuedForUnsynced = native
      .database!.prepare('SELECT * FROM sync_queue WHERE book_id = ?')
      .all(unsyncedMultiFile.id);
    expect(queuedForUnsynced).toEqual([]);
  });

  it('stages :offline backup entries in staged_reading_notes and promotes them into bookmarks and annotations on reconcileBooks with PRAGMA foreign_keys = ON', async () => {
    vi.resetModules();
    const database = await import('./database');
    await database.saveServer(testServer);

    const backup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: 'server:10:20:500:offline',
            title: 'Displaced Offline Novel',
            author: 'Octavia E. Butler',
            series: 'Patternist',
            chapterKey: 'isbn:9780446676106',
            seriesId: 10,
            chapterId: 20,
            fileId: 500,
            bookmarks: [
              {
                id: 'bm-offline-1',
                cfi: 'epubcfi(/6/4!/4/2)',
                href: 'ch1.xhtml',
                percentage: 0.25,
                label: 'Offline bookmark',
                savedAt: '2026-10-10T00:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'ann-offline-1',
                cfi: 'epubcfi(/6/6!/4/2)',
                excerpt: 'All that you touch you change.',
                note: 'Offline highlight note',
                createdAt: '2026-10-10T00:00:00.000Z',
              },
            ],
          },
        ],
        'd'.repeat(64),
      ),
    );

    const outcome = await database.restoreReadingNotesBackupForCatalog(backup, testServer.id);
    expect(outcome).toEqual({
      matchedBookCount: 0,
      stagedBookCount: 1,
      skippedBookCount: 0,
    });

    const prefRows = native.database!.prepare('SELECT key FROM preferences').all() as Array<{
      key: string;
    }>;
    expect(prefRows.filter((row) => /:(?:offline|staged)/.test(row.key))).toEqual([]);

    const stagedBefore = native
      .database!.prepare('SELECT staged_id, source_book_id, title FROM staged_reading_notes')
      .all();
    expect(stagedBefore).toHaveLength(1);
    expect(stagedBefore[0]).toMatchObject({
      source_book_id: 'server:10:20:500:offline',
      title: 'Displaced Offline Novel',
    });

    const liveBook = createTestBook({
      id: 'server:10:20:500',
      serverId: testServer.id,
      libraryId: 1,
      seriesId: 10,
      volumeId: 1,
      chapterId: 20,
      fileId: 500,
      title: 'Displaced Offline Novel',
      author: 'Octavia E. Butler',
      series: 'Patternist',
      chapterKey: 'isbn:9780446676106',
    });
    await database.reconcileBooks(testServer.id, [liveBook]);

    expect(native.database!.prepare('SELECT * FROM staged_reading_notes').all()).toEqual([]);
    expect(native.database!.prepare('SELECT book_id, label FROM bookmarks').all()).toEqual([
      { book_id: 'server:10:20:500', label: 'Offline bookmark' },
    ]);
    expect(native.database!.prepare('SELECT book_id, note FROM annotations').all()).toEqual([
      { book_id: 'server:10:20:500', note: 'Offline highlight note' },
    ]);
    expect(native.database!.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('creates two independent staged_reading_notes rows for colliding-coordinate restores of distinct books and promotes without cross-contamination', async () => {
    vi.resetModules();
    const database = await import('./database');
    await database.saveServer(testServer);

    const backupA = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: 'server:10:20:500',
            title: 'Book Alpha',
            author: 'Author Alpha',
            series: 'Series Alpha',
            seriesId: 10,
            chapterId: 20,
            fileId: 500,
            bookmarks: [
              {
                id: 'bm-alpha',
                cfi: 'epubcfi(/6/2!/4/2)',
                href: 'a.xhtml',
                percentage: 0.1,
                label: 'Alpha bookmark',
                savedAt: '2026-10-01T00:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'ann-alpha',
                cfi: 'epubcfi(/6/2!/4/4)',
                excerpt: 'Alpha excerpt',
                note: 'Alpha note',
                createdAt: '2026-10-01T00:00:00.000Z',
              },
            ],
          },
        ],
        'e'.repeat(64),
      ),
    );
    const backupB = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: 'server:10:20:500',
            title: 'Book Beta',
            author: 'Author Beta',
            series: 'Series Beta',
            seriesId: 10,
            chapterId: 20,
            fileId: 500,
            bookmarks: [
              {
                id: 'bm-beta',
                cfi: 'epubcfi(/6/4!/4/2)',
                href: 'b.xhtml',
                percentage: 0.2,
                label: 'Beta bookmark',
                savedAt: '2026-10-02T00:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'ann-beta',
                cfi: 'epubcfi(/6/4!/4/4)',
                excerpt: 'Beta excerpt',
                note: 'Beta note',
                createdAt: '2026-10-02T00:00:00.000Z',
              },
            ],
          },
        ],
        'e'.repeat(64),
      ),
    );

    await database.restoreReadingNotesBackupForCatalog(backupA, testServer.id);
    await database.restoreReadingNotesBackupForCatalog(backupB, testServer.id);

    const stagedRows = native
      .database!.prepare('SELECT staged_id, source_book_id, title FROM staged_reading_notes')
      .all() as Array<{ staged_id: string; source_book_id: string; title: string }>;
    expect(stagedRows).toHaveLength(2);
    expect(new Set(stagedRows.map((row) => row.staged_id)).size).toBe(2);
    expect(stagedRows.map((row) => row.title).sort()).toEqual(['Book Alpha', 'Book Beta']);

    // Re-restoring Book Alpha with an additional bookmark merges into Book Alpha's row only
    const backupA2 = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: 'server:10:20:500',
            title: 'Book Alpha',
            author: 'Author Alpha',
            series: 'Series Alpha',
            seriesId: 10,
            chapterId: 20,
            fileId: 500,
            bookmarks: [
              {
                id: 'bm-alpha-2',
                cfi: 'epubcfi(/6/6!/4/2)',
                href: 'a2.xhtml',
                percentage: 0.3,
                label: 'Alpha bookmark 2',
                savedAt: '2026-10-03T00:00:00.000Z',
              },
            ],
            annotations: [],
          },
        ],
        'e'.repeat(64),
      ),
    );
    await database.restoreReadingNotesBackupForCatalog(backupA2, testServer.id);
    expect(
      native.database!.prepare('SELECT COUNT(*) AS count FROM staged_reading_notes').get(),
    ).toEqual({ count: 2 });

    const liveAlpha = createTestBook({
      id: 'server:10:20:500',
      serverId: testServer.id,
      seriesId: 10,
      chapterId: 20,
      fileId: 500,
      title: 'Book Alpha',
      author: 'Author Alpha',
      series: 'Series Alpha',
    });
    const liveBeta = createTestBook({
      id: 'server:99:199:599',
      serverId: testServer.id,
      seriesId: 99,
      chapterId: 199,
      fileId: 599,
      title: 'Book Beta',
      author: 'Author Beta',
      series: 'Series Beta',
    });
    await database.reconcileBooks(testServer.id, [liveAlpha, liveBeta]);

    expect(native.database!.prepare('SELECT * FROM staged_reading_notes').all()).toEqual([]);
    const bookmarks = native
      .database!.prepare('SELECT book_id, label FROM bookmarks ORDER BY book_id, label')
      .all();
    expect(bookmarks).toEqual([
      { book_id: 'server:10:20:500', label: 'Alpha bookmark' },
      { book_id: 'server:10:20:500', label: 'Alpha bookmark 2' },
      { book_id: 'server:99:199:599', label: 'Beta bookmark' },
    ]);
    const annotations = native
      .database!.prepare('SELECT book_id, note FROM annotations ORDER BY book_id')
      .all();
    expect(annotations).toEqual([
      { book_id: 'server:10:20:500', note: 'Alpha note' },
      { book_id: 'server:99:199:599', note: 'Beta note' },
    ]);
    expect(native.database!.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('verifies v4 composite matching, timestamp precedence, and transactional reading_state restore across a chunk boundary', async () => {
    vi.resetModules();
    const executeSetBatches: Array<{
      count: number;
      bytes: number;
      transaction: boolean | undefined;
      hasNotesOrStudy: boolean;
      hasReadingState: boolean;
    }> = [];
    let failOnBatchNumber: number | null = null;
    const baseCreateAdapter = native.createAdapter!;
    native.createAdapter = () => {
      const adapter = baseCreateAdapter() as ReturnType<typeof createSqliteTestAdapter>;
      return {
        ...adapter,
        async executeSet(
          tasks: Array<{ statement: string; values: unknown[] }>,
          transaction?: boolean,
        ) {
          const batchNumber = executeSetBatches.length + 1;
          executeSetBatches.push({
            count: tasks.length,
            bytes: Buffer.byteLength(JSON.stringify(tasks), 'utf8'),
            transaction,
            hasNotesOrStudy: tasks.some(
              (task) =>
                task.statement.includes('INSERT INTO preferences') ||
                task.statement.includes('INSERT INTO annotations') ||
                task.statement.includes('INSERT INTO bookmarks'),
            ),
            hasReadingState: tasks.some((task) =>
              task.statement.includes('INSERT INTO reading_state'),
            ),
          });
          if (failOnBatchNumber === batchNumber) {
            // Append an invalid statement to the chunk so SQLite rolls back the entire chunk transactionally
            return adapter.executeSet(
              [
                ...tasks,
                {
                  statement:
                    'INSERT INTO reading_state (book_id, cfi, percentage, local_updated_at) VALUES (?, ?, ?, ?)',
                  values: [
                    'nonexistent-fk-book',
                    'epubcfi(/6/2!/4/2)',
                    0.5,
                    '2026-12-01T00:00:00.000Z',
                  ],
                },
              ],
              transaction,
            );
          }
          return adapter.executeSet(tasks, transaction);
        },
      };
    };

    const database = await import('./database');
    const serverId = testServer.id;
    await database.saveServer(testServer);

    // 45 catalog books including:
    // - index 0 & 1: "Volume 1" across two distinct series
    // - index 2 & 3: multi-file syncProgress:false books in the same chapter disambiguated by fileName
    // - index 4: book with newer local reading_state (must NOT be overwritten by older backup)
    // - index 5..44: remaining books with large notes + reading_state to force multi-chunk executeSet
    const catalogBooks = [
      createTestBook({
        id: `${serverId}:501:5010:50100`,
        serverId,
        libraryId: 1,
        seriesId: 501,
        volumeId: 501,
        chapterId: 5010,
        fileId: 50100,
        title: 'Volume 1',
        author: 'Isuna Hasekura',
        series: 'Spice and Wolf',
        chapterKey: 'number:1',
      }),
      createTestBook({
        id: `${serverId}:502:5020:50200`,
        serverId,
        libraryId: 1,
        seriesId: 502,
        volumeId: 502,
        chapterId: 5020,
        fileId: 50200,
        title: 'Volume 1',
        author: 'Miya Kazuki',
        series: 'Ascendance of a Bookworm',
        chapterKey: 'number:1',
      }),
      createTestBook({
        id: `${serverId}:503:5030:50301`,
        serverId,
        libraryId: 1,
        seriesId: 503,
        volumeId: 503,
        chapterId: 5030,
        fileId: 50301,
        title: 'Chunk Omnibus',
        author: 'Omnibus Author',
        series: 'Chunk Collection',
        chapterKey: 'number:1',
        fileName: 'Chunk Omnibus - Part 1.epub',
        multiFileChapter: true,
        syncProgress: false,
      }),
      createTestBook({
        id: `${serverId}:503:5030:50302`,
        serverId,
        libraryId: 1,
        seriesId: 503,
        volumeId: 503,
        chapterId: 5030,
        fileId: 50302,
        title: 'Chunk Omnibus',
        author: 'Omnibus Author',
        series: 'Chunk Collection',
        chapterKey: 'number:1',
        fileName: 'Chunk Omnibus - Part 2.epub',
        multiFileChapter: true,
        syncProgress: false,
      }),
      createTestBook({
        id: `${serverId}:504:5040:50400`,
        serverId,
        libraryId: 1,
        seriesId: 504,
        volumeId: 504,
        chapterId: 5040,
        fileId: 50400,
        title: 'Newer Local Across Chunks',
        author: 'Local Author',
        series: null,
      }),
      ...Array.from({ length: 40 }, (_, index) =>
        createTestBook({
          id: `${serverId}:${index + 1}:${(index + 1) * 10}:${(index + 1) * 100}`,
          serverId,
          libraryId: 1,
          seriesId: index + 1,
          volumeId: index + 1,
          chapterId: (index + 1) * 10,
          fileId: (index + 1) * 100,
          title: `Chunked V4 Book ${index + 1}`,
          author: 'Author Name',
          series: 'Chunked Series',
          chapterKey: `isbn:978000010${String(index + 1).padStart(4, '0')}`,
        }),
      ),
    ];
    await database.reconcileBooks(serverId, catalogBooks);

    // Seed newer local reading_state for index 4
    const newerLocalBook = catalogBooks[4]!;
    await database.saveLocalProgress(
      newerLocalBook,
      'epubcfi(/6/99!/4/2)',
      '/body/p[99]',
      0.92,
      20,
      'Chapter 20',
    );
    executeSetBatches.length = 0;

    // Cross-server backup (different IDs) to exercise composite matching + chunked writes + reading_state
    const largeNote = 'V'.repeat(1_800);
    const backup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          ...catalogBooks.map((book, index) => ({
            bookId: `old-server:${9000 + index}:${90000 + index}`,
            title: book.title,
            author: book.author,
            series: book.series,
            chapterKey: book.chapterKey ?? null,
            ...(book.fileName ? { fileName: book.fileName } : {}),
            readingState: {
              cfi: `epubcfi(/6/${index + 2}!/4/2/1:0)`,
              xpath: `/body/p[${index + 1}]`,
              percentage: index === 4 ? 0.15 : Math.min(0.95, 0.1 + index * 0.015),
              chapterLabel: `Chapter ${index + 1}`,
              localUpdatedAt: index === 4 ? '2020-01-01T00:00:00.000Z' : '2026-11-15T12:00:00.000Z',
            },
            bookmarks: Array.from({ length: 4 }, (_, bmIndex) => ({
              id: `v4-bm-${index}-${bmIndex}`,
              cfi: `epubcfi(/6/4!/4/${index}/${bmIndex})`,
              href: 'ch1.xhtml',
              percentage: 0.1 * (bmIndex + 1),
              label: `BM ${bmIndex}`,
              savedAt: '2026-11-15T12:00:00.000Z',
            })),
            annotations: Array.from({ length: 6 }, (_, annIndex) => ({
              id: `v4-ann-${index}-${annIndex}`,
              cfi: `epubcfi(/6/6!/4/${index}/${annIndex})`,
              excerpt: `Excerpt ${index}-${annIndex}`,
              note: `${largeNote}-${index}-${annIndex}`,
              createdAt: '2026-11-15T12:00:00.000Z',
            })),
          })),
          // Ambiguous duplicate composite entries without ISBN -> must remain skipped
          {
            bookId: 'old-server:9991:99910',
            title: 'Volume 1',
            author: 'Isuna Hasekura',
            series: 'Spice and Wolf',
            chapterKey: 'number:1',
            bookmarks: [],
            annotations: [],
            readingState: {
              cfi: 'epubcfi(/6/2!/4/2)',
              xpath: null,
              percentage: 0.5,
              chapterLabel: 'Ambiguous 1',
              localUpdatedAt: '2026-11-20T00:00:00.000Z',
            },
          },
        ],
        'd'.repeat(64),
      ),
    );

    // Notice index 0 and the extra entry share the exact same composite key ("Volume 1" / "Spice and Wolf"),
    // so both are ambiguous and skipped (44 matched, 2 skipped), while index 1 ("Ascendance of a Bookworm")
    // and multi-file Part 1 / Part 2 still match cleanly!
    const outcome = await database.restoreReadingNotesBackupForCatalog(
      backup,
      serverId,
      () => true,
      {
        stageUnmatchedBooks: false,
        includeSummary: true,
        catalogBooks,
      },
    );

    expect(outcome.matchedBookCount).toBe(44);
    expect(outcome.stagedBookCount).toBe(0);
    expect(outcome.skippedBookCount).toBe(2);
    // 44 matched books minus 1 with newer local reading_state = 43 restored positions
    expect(outcome.restoredPositionCount).toBe(43);

    // Must span multiple bounded transactional executeSet batches with reading_state across chunk boundary
    expect(executeSetBatches.length).toBeGreaterThanOrEqual(2);
    for (const batch of executeSetBatches) {
      expect(batch.count).toBeLessThanOrEqual(200);
      expect(batch.bytes).toBeLessThanOrEqual(1024 * 1024);
      expect(batch.transaction).not.toBe(false);
    }
    expect(executeSetBatches[0]?.hasNotesOrStudy).toBe(true);
    expect(executeSetBatches[executeSetBatches.length - 1]?.hasReadingState).toBe(true);
    expect(native.database!.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    const states = await database.getReadingStatesForServer(serverId);
    // Ambiguous Spice and Wolf Volume 1 was skipped
    expect(states.has(catalogBooks[0]!.id)).toBe(false);
    // Distinct series Volume 1 matched cleanly
    expect(states.get(catalogBooks[1]!.id)).toMatchObject({
      chapterLabel: 'Chapter 2',
      localUpdatedAt: '2026-11-15T12:00:00.000Z',
      pendingSync: false,
    });
    // Multi-file syncProgress:false Part 1 and Part 2 matched by fileName with zero sync_queue entries
    expect(states.get(catalogBooks[2]!.id)?.chapterLabel).toBe('Chapter 3');
    expect(states.get(catalogBooks[3]!.id)?.chapterLabel).toBe('Chapter 4');
    expect(
      native
        .database!.prepare('SELECT * FROM sync_queue WHERE book_id IN (?, ?)')
        .all(catalogBooks[2]!.id, catalogBooks[3]!.id),
    ).toEqual([]);
    // Newer local reading_state preserved despite backup entry
    expect(states.get(newerLocalBook.id)?.percentage).toBe(0.92);
    // Last book (in final chunk) has both notes and reading_state committed
    const lastBook = catalogBooks[catalogBooks.length - 1]!;
    expect(states.get(lastBook.id)).toMatchObject({
      chapterLabel: `Chapter ${catalogBooks.length}`,
      localUpdatedAt: '2026-11-15T12:00:00.000Z',
      pendingSync: false,
    });

    // Verify atomic transactional rollback when the final chunk (carrying reading_state updates) fails
    executeSetBatches.length = 0;
    failOnBatchNumber = 2;
    const newerBackup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        catalogBooks.map((book, index) => ({
          bookId: book.id,
          title: book.title,
          author: book.author,
          series: book.series,
          chapterKey: book.chapterKey ?? null,
          ...(book.fileName ? { fileName: book.fileName } : {}),
          readingState: {
            cfi: `epubcfi(/6/${index + 2}!/4/4/1:0)`,
            xpath: `/body/p[${index + 100}]`,
            percentage: 0.99,
            chapterLabel: `Rolled Back ${index + 1}`,
            localUpdatedAt: '2026-12-01T00:00:00.000Z',
          },
          bookmarks: [],
          annotations: Array.from({ length: 6 }, (_, annIndex) => ({
            id: `v4-rb-ann-${index}-${annIndex}`,
            cfi: `epubcfi(/6/6!/4/${index}/${annIndex})`,
            excerpt: `Rollback Excerpt ${index}-${annIndex}`,
            note: `${largeNote}-rb-${index}-${annIndex}`,
            createdAt: '2026-12-01T00:00:00.000Z',
          })),
        })),
        'e'.repeat(64),
      ),
    );
    await expect(
      database.restoreReadingNotesBackupForCatalog(newerBackup, serverId, () => true, {
        stageUnmatchedBooks: false,
        catalogBooks,
      }),
    ).rejects.toThrow();
    const afterRollback = await database.getReadingStatesForServer(serverId);
    // The failed second chunk's reading_state updates must have rolled back atomically
    expect(afterRollback.get(lastBook.id)?.chapterLabel).toBe(`Chapter ${catalogBooks.length}`);
    expect(native.database!.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('clears pre-existing sync_queue rows on newer v4 restore, skips stale reconnect uploads, and preserves restored local position on reopen', async () => {
    vi.resetModules();
    const database = await import('./database');
    const { flushProgress } = await import('../sync/sync');

    await database.saveServer(testServer);
    const serverId = testServer.id;
    const restoredBook = createTestBook({
      id: `${serverId}:71:710`,
      serverId,
      seriesId: 71,
      chapterId: 710,
      fileId: 7100,
      title: 'Restored Offline Book',
      author: 'Offline Author',
      series: null,
      pages: 200,
    });
    const newerLocalBook = createTestBook({
      id: `${serverId}:72:720`,
      serverId,
      seriesId: 72,
      chapterId: 720,
      fileId: 7200,
      title: 'Newer Local Queued Book',
      author: 'Offline Author',
      series: null,
      pages: 200,
    });
    await database.reconcileBooks(serverId, [restoredBook, newerLocalBook]);

    // Establish a synced server baseline on restoredBook before reading offline
    const baselineRemote = {
      libraryId: restoredBook.libraryId,
      seriesId: restoredBook.seriesId,
      volumeId: restoredBook.volumeId,
      chapterId: restoredBook.chapterId,
      pageNum: 40,
      bookScrollId: '/body/p[40]',
      lastModifiedUtc: '2026-10-01T00:00:00.000Z',
    };
    await database.saveRemoteProgress(restoredBook, baselineRemote, null, 'epubcfi(/6/8!/4/2)');

    // Read both books offline, queueing sync_queue rows for both
    await database.saveLocalProgress(
      restoredBook,
      'epubcfi(/6/10!/4/2)',
      '/body/p[50]',
      0.25,
      5,
      'Chapter 5',
    );
    await database.saveLocalProgress(
      newerLocalBook,
      'epubcfi(/6/20!/4/2)',
      '/body/p[90]',
      0.85,
      10,
      'Chapter 10',
    );
    expect(await database.getPendingSync(serverId)).toHaveLength(2);

    const offlineState = await database.getReadingState(restoredBook.id);
    const newerBackupTimestamp = new Date(
      Date.parse(offlineState!.localUpdatedAt) + 60_000,
    ).toISOString();

    const backup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: restoredBook.id,
            title: restoredBook.title,
            author: restoredBook.author,
            series: restoredBook.series,
            readingState: {
              cfi: 'epubcfi(/6/16!/4/2/1:0)',
              xpath: '/body/p[80]',
              percentage: 0.72,
              chapterLabel: 'Chapter 8',
              localUpdatedAt: newerBackupTimestamp,
            },
            bookmarks: [],
            annotations: [],
          },
          {
            bookId: newerLocalBook.id,
            title: newerLocalBook.title,
            author: newerLocalBook.author,
            series: newerLocalBook.series,
            readingState: {
              cfi: 'epubcfi(/6/4!/4/2)',
              xpath: '/body/p[2]',
              percentage: 0.1,
              chapterLabel: 'Chapter 1',
              localUpdatedAt: '2020-01-01T00:00:00.000Z',
            },
            bookmarks: [],
            annotations: [],
          },
        ],
        'f'.repeat(64),
      ),
    );

    const outcome = await database.restoreReadingNotesBackupForCatalog(
      backup,
      serverId,
      () => true,
      { includeSummary: true },
    );
    expect(outcome.restoredPositionCount).toBe(1);

    // Pre-existing sync_queue row for restoredBook must be deleted; newerLocalBook stays queued
    expect(
      native.database!.prepare('SELECT * FROM sync_queue WHERE book_id = ?').all(restoredBook.id),
    ).toEqual([]);
    const remainingPending = await database.getPendingSync(serverId);
    expect(remainingPending.map((item) => item.bookId)).toEqual([newerLocalBook.id]);

    // Reconnect flushProgress uploads only newerLocalBook and never uploads restoredBook
    const saveProgress = vi.fn().mockResolvedValue(undefined);
    await flushProgress({ saveProgress } as never, serverId);
    expect(saveProgress).toHaveBeenCalledTimes(1);
    expect(saveProgress).toHaveBeenCalledWith(
      expect.objectContaining({ chapterId: newerLocalBook.chapterId }),
      expect.any(AbortSignal),
    );

    // Reopening restoredBook while Kavita still matches the saved baseline keeps the restored local position
    const restoredState = await database.getReadingState(restoredBook.id);
    expect(restoredState).toMatchObject({
      cfi: 'epubcfi(/6/16!/4/2/1:0)',
      xpath: '/body/p[80]',
      percentage: 0.72,
      pendingSync: false,
      serverPageNum: 40,
      serverXpath: '/body/p[40]',
    });
    expect(chooseOpenProgress(restoredState, baselineRemote, restoredBook.pages, true)).toBe(
      'local',
    );
  });

  it('excludes orphaned SQLite sync_queue rows from sync queries/status and guards confirmSync against stale confirmations', async () => {
    vi.resetModules();
    const database = await import('./database');
    const { flushProgress } = await import('../sync/sync');

    await database.saveServer(testServer);
    const serverId = testServer.id;
    const orphanClearedBook = createTestBook({
      id: `${serverId}:81:810`,
      serverId,
      seriesId: 81,
      chapterId: 810,
      fileId: 8100,
      title: 'Orphan Pending Cleared',
      author: 'Author',
      series: null,
      pages: 200,
    });
    const orphanMismatchBook = createTestBook({
      id: `${serverId}:82:820`,
      serverId,
      seriesId: 82,
      chapterId: 820,
      fileId: 8200,
      title: 'Orphan Revision Mismatch',
      author: 'Author',
      series: null,
      pages: 200,
    });
    await database.reconcileBooks(serverId, [orphanClearedBook, orphanMismatchBook]);

    await database.saveLocalProgress(
      orphanClearedBook,
      'epubcfi(/6/6!/4/2)',
      '/body/p[10]',
      0.2,
      2,
      'Chapter 2',
    );
    await database.saveLocalProgress(
      orphanMismatchBook,
      'epubcfi(/6/8!/4/2)',
      '/body/p[20]',
      0.3,
      3,
      'Chapter 3',
    );

    const clearedQueueBefore = native
      .database!.prepare('SELECT updated_at, revision FROM sync_queue WHERE book_id = ?')
      .get(orphanClearedBook.id) as { updated_at: string; revision: number };
    const mismatchQueueBefore = native
      .database!.prepare('SELECT updated_at, revision FROM sync_queue WHERE book_id = ?')
      .get(orphanMismatchBook.id) as { updated_at: string; revision: number };

    // Simulate legacy orphaned sync_queue rows left behind by an earlier build
    native
      .database!.prepare(
        'UPDATE reading_state SET pending_sync = 0, sync_revision = sync_revision + 1 WHERE book_id = ?',
      )
      .run(orphanClearedBook.id);
    native
      .database!.prepare(
        'UPDATE reading_state SET sync_revision = sync_revision + 1 WHERE book_id = ?',
      )
      .run(orphanMismatchBook.id);

    expect(await database.getPendingSync(serverId)).toEqual([]);
    expect(
      await database.getActivePendingSyncItem(
        serverId,
        orphanClearedBook.id,
        clearedQueueBefore.revision,
        clearedQueueBefore.updated_at,
      ),
    ).toBeNull();
    expect(
      await database.getActivePendingSyncItem(
        serverId,
        orphanMismatchBook.id,
        mismatchQueueBefore.revision,
        mismatchQueueBefore.updated_at,
      ),
    ).toBeNull();
    expect(await database.getSyncStatus(serverId)).toMatchObject({
      pendingCount: 0,
      failedCount: 0,
      conflictCount: 0,
    });

    const saveProgress = vi.fn().mockResolvedValue(undefined);
    await flushProgress({ saveProgress } as never, serverId);
    expect(saveProgress).not.toHaveBeenCalled();

    // Calling confirmSync with an outdated expectedRevision deletes the stale queue row
    // without modifying reading_state or regressing sync_revision
    const clearedStateBeforeConfirm = await database.getReadingState(orphanClearedBook.id);
    const mismatchStateBeforeConfirm = await database.getReadingState(orphanMismatchBook.id);
    await database.confirmSync(
      orphanClearedBook.id,
      '2026-12-01T00:00:00.000Z',
      clearedQueueBefore.revision,
      clearedQueueBefore.updated_at,
    );
    await database.confirmSync(
      orphanMismatchBook.id,
      '2026-12-01T00:00:00.000Z',
      mismatchQueueBefore.revision,
      mismatchQueueBefore.updated_at,
    );

    expect(native.database!.prepare('SELECT * FROM sync_queue').all()).toEqual([]);
    expect(await database.getReadingState(orphanClearedBook.id)).toEqual(clearedStateBeforeConfirm);
    expect(await database.getReadingState(orphanMismatchBook.id)).toEqual(
      mismatchStateBeforeConfirm,
    );
  });

  it('removes matching native unconfirmed-uploads.json entries when SQLite backup restore replaces reading state', async () => {
    vi.resetModules();
    const database = await import('./database');
    const { getUnconfirmedUpload, recordUnconfirmedUpload } =
      await import('../sync/unconfirmed-uploads');
    const serverId = testServer.id;
    await database.saveServer(testServer);

    const bookA = createTestBook({
      id: `${serverId}:91:910`,
      serverId,
      seriesId: 91,
      chapterId: 910,
      fileId: 9100,
      title: 'Restored Native Book',
      author: 'Author',
      series: null,
      pages: 200,
    });
    const bookB = createTestBook({
      id: `${serverId}:92:920`,
      serverId,
      seriesId: 92,
      chapterId: 920,
      fileId: 9200,
      title: 'Untouched Native Book',
      author: 'Author',
      series: null,
      pages: 200,
    });
    await database.reconcileBooks(serverId, [bookA, bookB]);
    await database.saveLocalProgress(bookA, 'epubcfi(/6/6!/4/2)', '/body/p[10]', 0.2, 2, 'Ch 2');

    const beforeState = await database.getReadingState(bookA.id);
    expect(beforeState?.pendingSync).toBe(true);
    const newerUpdatedAt = new Date(Date.parse(beforeState!.localUpdatedAt) + 5_000).toISOString();

    await recordUnconfirmedUpload(serverId, bookA.id, {
      status: 'accepted',
      revision: beforeState!.syncRevision ?? 1,
      updatedAt: beforeState!.localUpdatedAt,
      payload: JSON.stringify({
        libraryId: bookA.libraryId,
        seriesId: bookA.seriesId,
        volumeId: bookA.volumeId,
        chapterId: bookA.chapterId,
        pageNum: 40,
      }),
      serverUpdatedAt: beforeState!.localUpdatedAt,
    });
    await recordUnconfirmedUpload(serverId, bookB.id, {
      status: 'accepted',
      revision: 1,
      updatedAt: beforeState!.localUpdatedAt,
      payload: JSON.stringify({
        libraryId: bookB.libraryId,
        seriesId: bookB.seriesId,
        volumeId: bookB.volumeId,
        chapterId: bookB.chapterId,
        pageNum: 50,
      }),
      serverUpdatedAt: beforeState!.localUpdatedAt,
    });
    expect(await getUnconfirmedUpload(serverId, bookA.id)).toBeDefined();
    expect(await getUnconfirmedUpload(serverId, bookB.id)).toBeDefined();

    const backup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: bookA.id,
            title: bookA.title,
            author: bookA.author,
            series: bookA.series,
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
        'a'.repeat(64),
      ),
    );

    const outcome = await database.restoreReadingNotesBackupForCatalog(backup, serverId);
    expect(outcome.restoredPositionCount).toBe(1);
    expect(await getUnconfirmedUpload(serverId, bookA.id)).toBeUndefined();
    expect(await getUnconfirmedUpload(serverId, bookB.id)).toBeDefined();
  });
  it('reads staged reading notes across servers on SQLite when serverId is omitted and returns [] when the table is missing', async () => {
    vi.resetModules();
    const database = await import('./database');

    await database.saveServer(testServer);
    const insertServer = native.database!.prepare(`
      INSERT INTO server_config (
        id, display_name, base_url, credential_ref, kavita_version, last_connected_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);
    insertServer.run(
      'server-a',
      'Server A',
      'https://a.example',
      'cred_a',
      '0.8.0',
      '2026-10-01T00:00:00.000Z',
    );
    insertServer.run(
      'server-b',
      'Server B',
      'https://b.example',
      'cred_b',
      '0.8.0',
      '2026-10-02T00:00:00.000Z',
    );
    const insert = native.database!.prepare(`
      INSERT INTO staged_reading_notes (
        staged_id, server_id, source_book_id, title, author, series, chapter_key,
        file_name, library_id, series_id, chapter_id, file_id,
        bookmarks_json, annotations_json, reading_state_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const readingStateJson = JSON.stringify({
      cfi: 'epubcfi(/6/4!/4/2)',
      xpath: null,
      percentage: 0.42,
      localUpdatedAt: '2026-10-02T00:00:00.000Z',
    });
    insert.run(
      'staged-2',
      'server-b',
      'server-b:2:20',
      'Server B Book',
      null,
      null,
      null,
      null,
      1,
      2,
      20,
      null,
      '[{"id":"bm-2","cfi":"cfi-2","href":"ch.xhtml","percentage":0.5,"label":"B2","savedAt":"2026-10-02T00:00:00.000Z"}]',
      '[]',
      readingStateJson,
      '2026-10-02T00:00:00.000Z',
    );
    insert.run(
      'staged-1',
      'server-a',
      'server-a:1:10',
      'Server A Book',
      null,
      null,
      null,
      null,
      1,
      1,
      10,
      null,
      '[{"id":"bm-1","cfi":"cfi-1","href":"ch.xhtml","percentage":0.2,"label":"B1","savedAt":"2026-10-01T00:00:00.000Z"}]',
      '[]',
      null,
      '2026-10-01T00:00:00.000Z',
    );

    const allRows = await database.getStagedReadingNotes();
    expect(allRows.map((row) => row.stagedId)).toEqual(['staged-1', 'staged-2']);
    expect(allRows.map((row) => row.serverId)).toEqual(['server-a', 'server-b']);
    expect(allRows[1]?.readingStateJson).toBe(readingStateJson);

    const serverARows = await database.getStagedReadingNotes('server-a');
    expect(serverARows.map((row) => row.stagedId)).toEqual(['staged-1']);

    native.database!.exec('DROP TABLE staged_reading_notes');
    expect(await database.getStagedReadingNotes()).toEqual([]);
  });

  it('migrates v19 to v20 idempotently with PRAGMA foreign_keys = ON and cascades staged reading_state_json on server deletion', async () => {
    vi.resetModules();
    const { DatabaseSync } = await import('node:sqlite');
    const { migrations, V19_MIGRATION_VERSION, V21_MIGRATION_VERSION } = await import('./schema');
    const { createSqliteTestAdapter } = await import('./fixtures/sqlite-test-adapter');
    const { migrateDatabase } = await import('./database');

    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON;');
      for (const migration of migrations) {
        if (migration.version > V19_MIGRATION_VERSION) break;
        db.exec(migration.statements);
        db.exec(`PRAGMA user_version = ${migration.version};`);
      }
      db.prepare(
        `INSERT INTO server_config (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        'srv-v19',
        'V19 Server',
        'https://v19.example',
        'cred-v19',
        '0.8.8',
        '2026-11-01T00:00:00.000Z',
      );
      db.prepare(
        `INSERT INTO staged_reading_notes (
           staged_id, server_id, source_book_id, title, bookmarks_json, annotations_json, updated_at
         ) VALUES (?, ?, ?, ?, '[]', '[]', ?)`,
      ).run(
        'staged-v19',
        'srv-v19',
        'srv-v19:1:10',
        'Existing V19 Staged',
        '2026-11-01T00:00:00.000Z',
      );

      const adapter = createSqliteTestAdapter(db);
      await migrateDatabase(adapter);
      expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });

      const columns = (
        db.prepare("PRAGMA table_info('staged_reading_notes')").all() as Array<{ name: string }>
      ).map((col) => col.name);
      expect(columns).toContain('reading_state_json');

      // Re-running migration from v19 when reading_state_json already exists must be idempotent
      db.exec(`PRAGMA user_version = ${V19_MIGRATION_VERSION};`);
      await migrateDatabase(adapter);
      expect(await adapter.getVersion()).toEqual({ version: V21_MIGRATION_VERSION });

      // Store reading_state_json and verify ON DELETE CASCADE on server_config deletion
      db.prepare('UPDATE staged_reading_notes SET reading_state_json = ? WHERE staged_id = ?').run(
        JSON.stringify({
          cfi: 'epubcfi(/6/4!/4/2)',
          xpath: '/body/p[4]',
          percentage: 0.35,
          localUpdatedAt: '2026-11-15T00:00:00.000Z',
        }),
        'staged-v19',
      );
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

      db.prepare('DELETE FROM server_config WHERE id = ?').run('srv-v19');
      expect(db.prepare('SELECT * FROM staged_reading_notes').all()).toEqual([]);
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('stages position-only and note-plus-position backup entries, exports them, merges newest timestamps, and promotes across progressive batches + final sweep when all server IDs change', async () => {
    vi.resetModules();
    const database = await import('./database');
    const { collectLibraryReadingNotes } = await import('../reader/notes-backup');

    await database.saveServer(testServer);
    const serverId = testServer.id;

    // Restore backup before catalog sync with 1 position-only book and 1 note-plus-position book
    const initialBackup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: `${serverId}:10:100:1000`,
            title: 'Dune',
            author: 'Frank Herbert',
            series: 'Dune Chronicles',
            chapterKey: 'number:1',
            fileName: 'dune.epub',
            readingState: {
              cfi: 'epubcfi(/6/6!/4/10/1:0)',
              xpath: '/body/p[10]',
              percentage: 0.33,
              chapterLabel: 'Book One',
              localUpdatedAt: '2026-11-10T10:00:00.000Z',
            },
            bookmarks: [],
            annotations: [],
          },
          {
            bookId: `${serverId}:20:200:2000`,
            title: 'Hyperion',
            author: 'Dan Simmons',
            series: 'Hyperion Cantos',
            chapterKey: 'number:1',
            fileName: 'hyperion.epub',
            readingState: {
              cfi: 'epubcfi(/6/8!/4/14/1:0)',
              xpath: '/body/p[14]',
              percentage: 0.55,
              chapterLabel: 'The Priest Tale',
              localUpdatedAt: '2026-11-12T12:00:00.000Z',
            },
            bookmarks: [
              {
                id: 'bm-hyp-1',
                cfi: 'epubcfi(/6/8!/4/2)',
                href: 'ch1.xhtml',
                percentage: 0.2,
                label: 'Shrike',
                savedAt: '2026-11-11T09:00:00.000Z',
              },
            ],
            annotations: [
              {
                id: 'ann-hyp-1',
                cfi: 'epubcfi(/6/8!/4/4)',
                excerpt: 'Time Tombs',
                note: 'Key plot detail',
                createdAt: '2026-11-11T09:30:00.000Z',
              },
            ],
          },
        ],
        'f'.repeat(64),
      ),
    );

    const firstOutcome = await database.restoreReadingNotesBackupForCatalog(
      initialBackup,
      serverId,
      () => true,
      { stageUnmatchedBooks: true, includeSummary: true },
    );
    expect(firstOutcome.matchedBookCount).toBe(0);
    expect(firstOutcome.stagedBookCount).toBe(2);
    expect(firstOutcome.skippedBookCount).toBe(0);
    expect(firstOutcome.restoredPositionCount).toBe(2);
    expect(firstOutcome.restoredBooks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: 'Dune',
          noteCount: 0,
          restoredPosition: true,
          readingPercentage: 0.33,
          chapterLabel: 'Book One',
          staged: true,
        }),
        expect.objectContaining({
          title: 'Hyperion',
          noteCount: 2,
          restoredPosition: true,
          readingPercentage: 0.55,
          chapterLabel: 'The Priest Tale',
          staged: true,
        }),
      ]),
    );

    // Re-restoring with a newer position for Dune and an older position for Hyperion merges by newest timestamp
    const secondBackup = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: `${serverId}:10:100:1000`,
            title: 'Dune',
            author: 'Frank Herbert',
            series: 'Dune Chronicles',
            chapterKey: 'number:1',
            fileName: 'dune.epub',
            readingState: {
              cfi: 'epubcfi(/6/10!/4/22/1:0)',
              xpath: '/body/p[22]',
              percentage: 0.62,
              chapterLabel: 'Book Two',
              localUpdatedAt: '2026-11-18T15:00:00.000Z',
            },
            bookmarks: [],
            annotations: [],
          },
          {
            bookId: `${serverId}:20:200:2000`,
            title: 'Hyperion',
            author: 'Dan Simmons',
            series: 'Hyperion Cantos',
            chapterKey: 'number:1',
            fileName: 'hyperion.epub',
            readingState: {
              cfi: 'epubcfi(/6/2!/4/2/1:0)',
              xpath: '/body/p[2]',
              percentage: 0.1,
              chapterLabel: 'Prologue',
              localUpdatedAt: '2026-11-01T00:00:00.000Z',
            },
            bookmarks: [],
            annotations: [],
          },
        ],
        'f'.repeat(64),
      ),
    );

    const secondOutcome = await database.restoreReadingNotesBackupForCatalog(
      secondBackup,
      serverId,
      () => true,
      { stageUnmatchedBooks: true, includeSummary: true },
    );
    expect(secondOutcome.stagedBookCount).toBe(2);
    expect(secondOutcome.restoredPositionCount).toBe(1);

    // Exporting while staged rows are still pending preserves both staged readingState payloads
    const stagedBeforeSync = await database.getStagedReadingNotes(serverId);
    expect(stagedBeforeSync).toHaveLength(2);
    const exportedBooks = collectLibraryReadingNotes(
      new Map(),
      [],
      serverId,
      new Map(),
      stagedBeforeSync,
    );
    expect(exportedBooks.find((item) => item.title === 'Dune')?.readingState).toMatchObject({
      percentage: 0.62,
      chapterLabel: 'Book Two',
      localUpdatedAt: '2026-11-18T15:00:00.000Z',
    });
    expect(exportedBooks.find((item) => item.title === 'Hyperion')?.readingState).toMatchObject({
      percentage: 0.55,
      chapterLabel: 'The Priest Tale',
      localUpdatedAt: '2026-11-12T12:00:00.000Z',
    });

    // Simulate Kavita server rebuild: all series/chapter/file IDs changed, arriving in progressive batches
    const rebuiltDune = createTestBook({
      id: `${serverId}:901:9101:9901`,
      serverId,
      seriesId: 901,
      volumeId: 910,
      chapterId: 9101,
      fileId: 9901,
      title: 'Dune',
      author: 'Frank Herbert',
      series: 'Dune Chronicles',
      chapterKey: 'number:1',
      fileName: 'dune.epub',
      pages: 412,
    });
    const rebuiltHyperion = createTestBook({
      id: `${serverId}:902:9102:9902`,
      serverId,
      seriesId: 902,
      volumeId: 920,
      chapterId: 9102,
      fileId: 9902,
      title: 'Hyperion',
      author: 'Dan Simmons',
      series: 'Hyperion Cantos',
      chapterKey: 'number:1',
      fileName: 'hyperion.epub',
      pages: 482,
    });

    // Progressive batches insert both books with preserveMissing: true (Pass 3 skipped)
    await database.reconcileBooks(serverId, [rebuiltDune], { preserveMissing: true });
    await database.reconcileBooks(serverId, [rebuiltHyperion], { preserveMissing: true });
    expect(await database.getStagedReadingNotes(serverId)).toHaveLength(2);

    // Seed an older local progress + stale sync_queue row on rebuiltDune so we verify sync_queue cleanup
    await database.saveLocalProgress(
      rebuiltDune,
      'epubcfi(/6/2!/4/1)',
      '/body/p[1]',
      0.05,
      20,
      'Prologue',
    );
    native
      .database!.prepare('UPDATE reading_state SET local_updated_at = ? WHERE book_id = ?')
      .run('2026-11-05T00:00:00.000Z', rebuiltDune.id);
    expect(
      native
        .database!.prepare('SELECT book_id FROM sync_queue WHERE book_id = ?')
        .all(rebuiltDune.id),
    ).toHaveLength(1);

    // Final sweep with preserveMissing: false must promote both staged rows even though both books already exist with the same IDs
    await database.reconcileBooks(serverId, [rebuiltDune, rebuiltHyperion], {
      preserveMissing: false,
    });
    expect(await database.getStagedReadingNotes(serverId)).toEqual([]);

    const duneState = await database.getReadingState(rebuiltDune.id);
    expect(duneState).toMatchObject({
      cfi: 'epubcfi(/6/10!/4/22/1:0)',
      xpath: '/body/p[22]',
      percentage: 0.62,
      chapterLabel: 'Book Two',
      localUpdatedAt: '2026-11-18T15:00:00.000Z',
      pendingSync: false,
    });
    expect(
      native
        .database!.prepare('SELECT book_id FROM sync_queue WHERE book_id = ?')
        .all(rebuiltDune.id),
    ).toEqual([]);

    const hyperionState = await database.getReadingState(rebuiltHyperion.id);
    expect(hyperionState).toMatchObject({
      cfi: 'epubcfi(/6/8!/4/14/1:0)',
      xpath: '/body/p[14]',
      percentage: 0.55,
      chapterLabel: 'The Priest Tale',
      localUpdatedAt: '2026-11-12T12:00:00.000Z',
      pendingSync: false,
    });
    const hyperionPrefs = await database.getPreferences([
      `readerBookmarks:${rebuiltHyperion.id}`,
      `readerAnnotations:${rebuiltHyperion.id}`,
    ]);
    expect(JSON.parse(hyperionPrefs.get(`readerBookmarks:${rebuiltHyperion.id}`) ?? '[]')).toEqual([
      expect.objectContaining({ id: 'bm-hyp-1', label: 'Shrike' }),
    ]);
    expect(
      JSON.parse(hyperionPrefs.get(`readerAnnotations:${rebuiltHyperion.id}`) ?? '[]'),
    ).toEqual([expect.objectContaining({ id: 'ann-hyp-1', note: 'Key plot detail' })]);
    expect(native.database!.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
