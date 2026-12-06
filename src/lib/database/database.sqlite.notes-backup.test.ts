// @vitest-environment node

import { SQLiteConnection, type CapacitorSQLite } from '@capacitor-community/sqlite';
import type * as SqlitePluginModule from '@capacitor-community/sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  annotationsPreferenceKey,
  bookmarksPreferenceKey,
  collectLibraryReadingNotes,
  parseReadingNotesBackup,
  READING_NOTE_PREFERENCE_PREFIXES,
  serializeReadingNotesBackup,
} from '../reader/notes-backup';
import {
  createSqliteTestAdapter,
  type SqliteTestConnectionState,
} from './fixtures/sqlite-test-adapter';
import { createTestBook } from './fixtures/test-records';

const sqliteHarness = vi.hoisted(() => {
  let activePlugin: Partial<typeof CapacitorSQLite> | null = null;
  return {
    setPlugin(plugin: Partial<typeof CapacitorSQLite> | null) {
      activePlugin = plugin;
    },
    getPlugin(): typeof CapacitorSQLite {
      if (!activePlugin) {
        throw new Error('SQLite test plugin not initialized');
      }
      return activePlugin as typeof CapacitorSQLite;
    },
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
  },
}));

vi.mock('@capacitor-community/sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof SqlitePluginModule>();
  class DelegatingSQLiteConnection extends actual.SQLiteConnection {
    constructor() {
      super(sqliteHarness.getPlugin());
    }
  }
  return {
    ...actual,
    SQLiteConnection: DelegatingSQLiteConnection,
  };
});

describe('native SQLite catalog-matched reading notes backup restore', () => {
  const tempDirs: string[] = [];
  const openStates: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (openStates.length > 0) {
      await openStates.pop()?.close();
    }
    sqliteHarness.setPlugin(null);
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  async function bootFreshDatabaseModule() {
    const directory = mkdtempSync(join(tmpdir(), 'turnleaf-notes-sqlite-'));
    tempDirs.push(directory);
    const state: SqliteTestConnectionState = {
      databasePath: join(directory, 'turnleafSQLite.db'),
      database: null,
      isOpen: false,
    };
    const adapter = createSqliteTestAdapter(state);
    openStates.push({ close: adapter.close });
    const plugin: Partial<typeof CapacitorSQLite> = {
      checkConnectionsConsistency: async () => ({ result: false }),
      createConnection: async () => {},
      closeConnection: adapter.close,
      open: async () => {
        await adapter.open();
        await adapter.execute('PRAGMA foreign_keys = ON;', false);
      },
      getVersion: adapter.getVersion,
      execute: ({ statements, transaction }) => adapter.execute(statements ?? '', transaction),
      executeSet: ({ set, transaction }) => adapter.executeSet(set ?? [], transaction),
      run: ({ statement, values }) => adapter.run(statement ?? '', values),
      query: ({ statement, values }) => adapter.query(statement ?? '', values),
    };
    sqliteHarness.setPlugin(plugin);
    vi.resetModules();
    const database = await import('./database');
    return { database, state, sqlite: new SQLiteConnection(plugin as typeof CapacitorSQLite) };
  }

  const savedBookmark = {
    id: 'bm-1',
    cfi: 'epubcfi(/6/2!/4/2:0)',
    href: 'Text/ch1.xhtml',
    percentage: 0.3,
    label: 'Chapter 1',
    savedAt: '2026-10-10T10:00:00.000Z',
  };
  const savedAnnotation = {
    id: 'ann-1',
    cfi: 'epubcfi(/6/4!/4/2,/1:0,/1:12)',
    excerpt: 'Highlighted sentence',
    note: 'Margin thought',
    createdAt: '2026-10-10T10:05:00.000Z',
  };

  it('restores single-file and multi-file EPUB notes across primary <-> server_<timestamp> rotations', async () => {
    const first = await bootFreshDatabaseModule();
    await first.database.saveServer({
      id: 'primary',
      displayName: 'Kavita',
      baseUrl: 'https://kavita.example.com',
      credentialRef: 'cred-primary',
      kavitaVersion: '0.8.8',
      lastConnectedAt: '2026-10-10T00:00:00.000Z',
    });
    const primarySingle = createTestBook({
      id: 'primary:11:22',
      serverId: 'primary',
      seriesId: 11,
      chapterId: 22,
      fileId: 300,
      multiFileChapter: false,
      title: 'Single EPUB Book',
    });
    const primaryMultiA = createTestBook({
      id: 'primary:11:23:401',
      serverId: 'primary',
      seriesId: 11,
      chapterId: 23,
      fileId: 401,
      multiFileChapter: true,
      chapterEpubIndex: 0,
      title: 'Omnibus Part 1',
    });
    const primaryMultiB = createTestBook({
      id: 'primary:11:23:402',
      serverId: 'primary',
      seriesId: 11,
      chapterId: 23,
      fileId: 402,
      multiFileChapter: true,
      chapterEpubIndex: 1,
      title: 'Omnibus Part 2',
    });
    await first.database.reconcileBooks('primary', [primarySingle, primaryMultiA, primaryMultiB]);
    await first.database.setPreferences(
      new Map([
        [bookmarksPreferenceKey(primarySingle.id), JSON.stringify([savedBookmark])],
        [annotationsPreferenceKey(primaryMultiB.id), JSON.stringify([savedAnnotation])],
      ]),
    );

    const exportedFromPrimary = serializeReadingNotesBackup(
      collectLibraryReadingNotes(
        await first.database.getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES),
        await first.database.getBooks('primary', { includeDescription: false }),
        'primary',
      ),
      'a'.repeat(64),
    );

    // Rotate to server_1760000000000 in a clean database and restore
    const rotatedId = 'server_1760000000000';
    const second = await bootFreshDatabaseModule();
    await second.database.saveServer({
      id: rotatedId,
      displayName: 'Kavita',
      baseUrl: 'https://kavita.example.com',
      credentialRef: 'cred-rotated',
      kavitaVersion: '0.8.8',
      lastConnectedAt: '2026-10-11T00:00:00.000Z',
    });
    await second.database.reconcileBooks(rotatedId, [
      { ...primarySingle, id: `${rotatedId}:11:22`, serverId: rotatedId },
      { ...primaryMultiA, id: `${rotatedId}:11:23:401`, serverId: rotatedId },
      { ...primaryMultiB, id: `${rotatedId}:11:23:402`, serverId: rotatedId },
    ]);

    const restoredOnRotated = await second.database.restoreReadingNotesBackup(
      parseReadingNotesBackup(exportedFromPrimary),
      rotatedId,
    );
    expect(restoredOnRotated).toBe(2);

    const rotatedPrefs = await second.database.getPreferencesByPrefix(
      READING_NOTE_PREFERENCE_PREFIXES,
    );
    expect(
      JSON.parse(rotatedPrefs.get(bookmarksPreferenceKey(`${rotatedId}:11:22`)) ?? '[]'),
    ).toEqual([savedBookmark]);
    expect(
      JSON.parse(rotatedPrefs.get(annotationsPreferenceKey(`${rotatedId}:11:23:402`)) ?? '[]'),
    ).toEqual([savedAnnotation]);
    expect(rotatedPrefs.has(annotationsPreferenceKey(`${rotatedId}:11:23:401`))).toBe(false);

    // Re-export from server_<timestamp> and restore onto clean reinstall with serverId = 'primary'
    const exportedFromRotated = serializeReadingNotesBackup(
      collectLibraryReadingNotes(
        rotatedPrefs,
        await second.database.getBooks(rotatedId, { includeDescription: false }),
        rotatedId,
      ),
      'a'.repeat(64),
    );

    const third = await bootFreshDatabaseModule();
    await third.database.saveServer({
      id: 'primary',
      displayName: 'Kavita',
      baseUrl: 'https://kavita.example.com',
      credentialRef: 'cred-reinstall',
      kavitaVersion: '0.8.8',
      lastConnectedAt: '2026-10-12T00:00:00.000Z',
    });
    await third.database.reconcileBooks('primary', [primarySingle, primaryMultiA, primaryMultiB]);

    const restoredOnReinstall = await third.database.restoreReadingNotesBackup(
      parseReadingNotesBackup(exportedFromRotated),
      'primary',
    );
    expect(restoredOnReinstall).toBe(2);
    const reinstallPrefs = await third.database.getPreferencesByPrefix(
      READING_NOTE_PREFERENCE_PREFIXES,
    );
    expect(JSON.parse(reinstallPrefs.get(bookmarksPreferenceKey('primary:11:22')) ?? '[]')).toEqual(
      [savedBookmark],
    );
    expect(
      JSON.parse(reinstallPrefs.get(annotationsPreferenceKey('primary:11:23:402')) ?? '[]'),
    ).toEqual([savedAnnotation]);
  });

  it('skips missing catalog books without synthesizing stubs or violating SQLite foreign keys, and marks retained books hasLocalData', async () => {
    const { database, state } = await bootFreshDatabaseModule();
    await database.saveServer({
      id: 'primary',
      displayName: 'Kavita',
      baseUrl: 'https://kavita.example.com',
      credentialRef: 'cred-primary',
      kavitaVersion: '0.8.8',
      lastConnectedAt: '2026-10-12T00:00:00.000Z',
    });
    const presentRetainedBook = createTestBook({
      id: 'primary:50:60',
      serverId: 'primary',
      seriesId: 50,
      chapterId: 60,
      fileId: 600,
      title: 'Retained Book',
      remoteAvailable: false,
      downloadPath: null,
      downloadStatus: 'none',
    });
    await database.reconcileBooks('primary', [presentRetainedBook]);
    // Force remote_available = 0 to simulate a retained offline book row before notes are restored
    state.database
      ?.prepare('UPDATE books SET remote_available = 0 WHERE id = ?')
      .run(presentRetainedBook.id);

    const backupWithMissingBook = parseReadingNotesBackup(
      serializeReadingNotesBackup(
        [
          {
            bookId: 'server_1750000000000:50:60',
            title: 'Retained Book',
            author: null,
            series: null,
            bookmarks: [savedBookmark],
            annotations: [savedAnnotation],
          },
          {
            bookId: 'server_1750000000000:99:100',
            title: 'Deleted From Server',
            author: null,
            series: null,
            bookmarks: [savedBookmark],
            annotations: [savedAnnotation],
          },
        ],
        'b'.repeat(64),
      ),
    );

    const restoredCount = await database.restoreReadingNotesBackup(
      backupWithMissingBook,
      'primary',
    );
    expect(restoredCount).toBe(1);

    const booksAfter = await database.getBooks('primary', { includeDescription: false });
    expect(booksAfter).toHaveLength(1);
    expect(booksAfter[0]).toMatchObject({
      id: 'primary:50:60',
      remoteAvailable: false,
      hasLocalData: true,
    });

    const fkCheck = state.database?.prepare('PRAGMA foreign_key_check').all() ?? [];
    expect(fkCheck).toEqual([]);
    const storedAnnotations =
      state.database?.prepare('SELECT book_id, id FROM annotations').all() ?? [];
    expect(storedAnnotations).toEqual([{ book_id: 'primary:50:60', id: 'primary:50:60:ann-1' }]);
    const storedBookmarks =
      state.database?.prepare('SELECT book_id, id FROM bookmarks').all() ?? [];
    expect(storedBookmarks).toEqual([{ book_id: 'primary:50:60', id: 'primary:50:60:bm-1' }]);
  });
});
