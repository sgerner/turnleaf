// @vitest-environment node

import { SQLiteConnection, SQLiteDBConnection } from '@capacitor-community/sqlite';
import type { CapacitorSQLite } from '@capacitor-community/sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createSqliteTestAdapter,
  type SqliteTestConnectionState,
} from './fixtures/sqlite-test-adapter';
import { migrateDatabase, reconcileBooksInTransaction } from './database';
import { createTestBook, testServer } from './fixtures/test-records';
import { migrations } from './schema';

describe('Capacitor SQLite wrapper with a file-backed database', () => {
  it('migrates, rolls back a failed catalog update, and reopens with child rows intact', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'turnleaf-wrapper-'));
    const state: SqliteTestConnectionState = {
      databasePath: join(directory, 'turnleafSQLite.db'),
      database: null,
      isOpen: false,
    };
    const adapter = createSqliteTestAdapter(state);
    const plugin: Partial<typeof CapacitorSQLite> = {
      createConnection: async () => {},
      closeConnection: adapter.close,
      open: adapter.open,
      getVersion: adapter.getVersion,
      execute: ({ statements, transaction }) => adapter.execute(statements ?? '', transaction),
      executeSet: ({ set, transaction }) => adapter.executeSet(set ?? [], transaction),
      run: ({ statement, values }) => adapter.run(statement ?? '', values),
      query: ({ statement, values }) => adapter.query(statement ?? '', values),
    };
    const sqlite = new SQLiteConnection(plugin as typeof CapacitorSQLite);
    try {
      const db = await sqlite.createConnection('turnleaf', false, 'no-encryption', 1, false);
      expect(db).toBeInstanceOf(SQLiteDBConnection);
      await db.open();
      await db.execute('PRAGMA foreign_keys = ON;', false);
      await migrateDatabase(db);
      expect(await db.getVersion()).toEqual({ version: migrations.at(-1)?.version });
      await db.run(
        'INSERT INTO server_config (id, display_name, base_url, credential_ref, last_connected_at) VALUES (?, ?, ?, ?, ?)',
        [
          testServer.id,
          testServer.displayName,
          testServer.baseUrl,
          testServer.credentialRef,
          testServer.lastConnectedAt,
        ],
      );

      const book = createTestBook({ title: 'Original title' });
      await reconcileBooksInTransaction(db, testServer.id, [book], '2026-01-01T00:00:00Z');
      state.failTransactionAt = 1;
      await expect(
        reconcileBooksInTransaction(
          db,
          testServer.id,
          [{ ...book, title: 'Updated title' }],
          '2026-01-02T00:00:00Z',
        ),
      ).rejects.toThrow();
      await sqlite.closeConnection('turnleaf', false);
      const reopened = await sqlite.createConnection('turnleaf', false, 'no-encryption', 1, false);
      await reopened.open();

      expect(
        (await reopened.query('SELECT title FROM books WHERE id=?', [book.id])).values,
      ).toEqual([{ title: 'Original title' }]);
      expect((await reopened.query('PRAGMA foreign_key_check')).values).toEqual([]);
      await sqlite.closeConnection('turnleaf', false);
    } finally {
      await adapter.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
