import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import type { capSQLiteSet } from '@capacitor-community/sqlite';
import type { ServerConfig } from '../database';
import { migrations } from '../schema';
import { testServer } from './test-records';

export interface SqliteTestConnectionState {
  databasePath: string;
  database: DatabaseSync | null;
  isOpen: boolean;
  failTransactionAt?: number | null;
  failStatementMatching?: string | null;
  onTransactionTask?: ((index: number) => void | Promise<void>) | null;
  beforeOpenDatabase?: (() => void | Promise<void>) | null;
  onQuery?: ((statement: string, values: unknown[]) => void | Promise<void>) | null;
  strictReceiver?: boolean;
}

function splitStatements(statements: string): string[] {
  return statements
    .split(';\n')
    .map((statement) => statement.trim())
    .filter(Boolean)
    .map((statement) => (statement.endsWith(';') ? statement : `${statement};`));
}

export function createSqliteTestAdapter(target: DatabaseSync | SqliteTestConnectionState) {
  const enforceStrictReceiver =
    target instanceof DatabaseSync ? false : (target.strictReceiver ?? true);
  const state: SqliteTestConnectionState =
    target instanceof DatabaseSync
      ? {
          databasePath: ':memory:',
          database: target,
          isOpen: true,
        }
      : target;

  function assertReceiver(receiver: unknown): void {
    if (receiver == null || (enforceStrictReceiver && receiver !== adapter)) {
      throw new TypeError('SQLiteDBConnection method called with unbound receiver');
    }
  }

  const adapter = {
    async open(): Promise<void> {
      assertReceiver(this);
      if (!state.database) state.database = new DatabaseSync(state.databasePath);
      state.isOpen = true;
      await state.beforeOpenDatabase?.();
    },
    async close(): Promise<void> {
      assertReceiver(this);
      if (state.database) state.database.close();
      state.database = null;
      state.isOpen = false;
    },
    async getVersion(): Promise<{ version: number }> {
      assertReceiver(this);
      const row = state.database?.prepare('PRAGMA user_version').get() as
        { user_version?: number } | undefined;
      return { version: Number(row?.user_version ?? 0) };
    },
    async execute(
      statements: string,
      transaction = true,
    ): Promise<{ changes: { changes: number } }> {
      assertReceiver(this);
      const database = state.database;
      if (!database) throw new Error('database is not open');
      if (!transaction) {
        database.exec(statements);
        return { changes: { changes: 0 } };
      }
      const failAt = state.failTransactionAt ?? null;
      state.failTransactionAt = null;
      const parts = splitStatements(statements);
      database.exec('BEGIN');
      await Promise.resolve();
      try {
        for (const [index, part] of parts.entries()) {
          if (index === failAt) throw new Error(`injected transaction failure at ${index}`);
          database.exec(part);
          await Promise.resolve();
          await state.onTransactionTask?.(index);
        }
        await Promise.resolve();
        database.exec('COMMIT');
        return { changes: { changes: 0 } };
      } catch (error) {
        await Promise.resolve();
        database.exec('ROLLBACK');
        throw error;
      }
    },
    async run(
      statement: string,
      values: unknown[] = [],
    ): Promise<{ changes: { changes: number } }> {
      assertReceiver(this);
      const result = state.database?.prepare(statement).run(...(values as SQLInputValue[]));
      return { changes: { changes: Number(result?.changes ?? 0) } };
    },
    async query(
      statement: string,
      values: unknown[] = [],
    ): Promise<{ values: Record<string, unknown>[] }> {
      assertReceiver(this);
      await state.onQuery?.(statement, values);
      const rows = state.database?.prepare(statement).all(...(values as SQLInputValue[])) as
        Record<string, unknown>[] | undefined;
      return { values: rows ?? [] };
    },
    async executeSet(
      tasks: capSQLiteSet[],
      transaction = true,
    ): Promise<{ changes: { changes: number } }> {
      assertReceiver(this);
      const database = state.database;
      if (!database) throw new Error('database is not open');
      const failAt = state.failTransactionAt ?? null;
      const failMatch = state.failStatementMatching ?? null;
      state.failTransactionAt = null;
      state.failStatementMatching = null;
      if (transaction) database.exec('BEGIN');
      await Promise.resolve();
      try {
        for (const [index, task] of tasks.entries()) {
          if (!task.statement || !Array.isArray(task.values)) {
            throw new Error('ExecuteSet: Must provide a set as Array of {statement,values}');
          }
          if (index === failAt) throw new Error(`injected transaction failure at ${index}`);
          if (failMatch && task.statement.includes(failMatch)) {
            throw Object.assign(new Error(`SQLITE_IOERR: ${failMatch}`), {
              code: 'SQLITE_IOERR',
            });
          }
          database.prepare(task.statement).run(...(task.values as SQLInputValue[]));
          await Promise.resolve();
          await state.onTransactionTask?.(index);
        }
        await Promise.resolve();
        if (transaction) database.exec('COMMIT');
        return { changes: { changes: tasks.length } };
      } catch (error) {
        await Promise.resolve();
        if (transaction) database.exec('ROLLBACK');
        throw error;
      }
    },
  };

  return adapter;
}

export async function createMemorySqliteDatabase(server: ServerConfig | null = testServer) {
  const db = new DatabaseSync(':memory:');
  const adapter = createSqliteTestAdapter(db);
  try {
    await adapter.execute('PRAGMA foreign_keys = ON;', false);
    for (const migration of migrations) {
      await adapter.execute(
        `${migration.statements.trim()}\nPRAGMA user_version = ${migration.version};`,
        true,
      );
    }
    if (server) {
      await adapter.run(
        `INSERT INTO server_config
          (id, display_name, base_url, credential_ref, kavita_version, last_connected_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
        [
          server.id,
          server.displayName,
          server.baseUrl,
          server.credentialRef,
          server.kavitaVersion,
          server.lastConnectedAt,
        ],
      );
    }
    return { db, adapter };
  } catch (error) {
    db.close();
    throw error;
  }
}
