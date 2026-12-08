import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { SQLInputValue } from 'node:sqlite';
import type { capSQLiteSet } from '@capacitor-community/sqlite';
import type { ServerConfig } from '../database';
import { migrations } from '../schema';
import { testServer } from './test-records';

export interface SqliteTestConnectionState {
  databasePath: string;
  database: DatabaseSync | null;
  isOpen: boolean;
  failPragmaContains?: string | null;
  failTransactionAt?: number | null;
  failStatementMatching?: string | null;
  onTransactionTask?: ((index: number) => void | Promise<void>) | null;
  beforeQuery?: ((statement: string, values?: unknown[]) => void | Promise<void>) | null;
  beforeOpenDatabase?: (() => void | Promise<void>) | null;
}

function splitStatements(statements: string): string[] {
  return statements
    .split(';\n')
    .map((statement) => statement.trim())
    .filter(Boolean)
    .map((statement) => (statement.endsWith(';') ? statement : `${statement};`));
}

export function createSqliteTestAdapter(target: DatabaseSync | SqliteTestConnectionState) {
  const state: SqliteTestConnectionState =
    target instanceof DatabaseSync
      ? {
          databasePath: ':memory:',
          database: target,
          isOpen: true,
        }
      : target;

  let inTransaction = false;

  return {
    async open(): Promise<void> {
      if (!state.database) state.database = new DatabaseSync(state.databasePath);
      state.isOpen = true;
      await state.beforeOpenDatabase?.();
    },
    async close(): Promise<void> {
      if (state.database) state.database.close();
      state.database = null;
      state.isOpen = false;
      inTransaction = false;
    },
    async beginTransaction(): Promise<{ changes: { changes: number } }> {
      const database = state.database;
      if (!database) throw new Error('database is not open');
      database.exec('BEGIN');
      inTransaction = true;
      return { changes: { changes: 0 } };
    },
    async commitTransaction(): Promise<{ changes: { changes: number } }> {
      const database = state.database;
      if (!database) throw new Error('database is not open');
      if (!inTransaction) throw new Error('No transaction active');
      try {
        database.exec('COMMIT');
        return { changes: { changes: 0 } };
      } finally {
        inTransaction = false;
      }
    },
    async rollbackTransaction(): Promise<{ changes: { changes: number } }> {
      const database = state.database;
      if (!database) throw new Error('database is not open');
      if (inTransaction) {
        try {
          database.exec('ROLLBACK');
        } finally {
          inTransaction = false;
        }
      }
      return { changes: { changes: 0 } };
    },
    async isTransactionActive(): Promise<{ result: boolean }> {
      return { result: inTransaction && state.database !== null };
    },
    async getUrl(): Promise<{ url: string }> {
      return { url: pathToFileURL(state.databasePath).href };
    },
    async isDBOpen(): Promise<{ result: boolean }> {
      return { result: state.isOpen && state.database !== null };
    },
    async getVersion(): Promise<{ version: number }> {
      const row = state.database?.prepare('PRAGMA user_version').get() as
        { user_version?: number } | undefined;
      return { version: Number(row?.user_version ?? 0) };
    },
    async execute(
      statements: string,
      transaction = true,
    ): Promise<{ changes: { changes: number } }> {
      const database = state.database;
      if (!database) throw new Error('database is not open');
      if (state.failPragmaContains && statements.includes(state.failPragmaContains)) {
        const match = state.failPragmaContains;
        state.failPragmaContains = null;
        throw new Error(`injected pragma failure for ${match}`);
      }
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
      const result = state.database?.prepare(statement).run(...(values as SQLInputValue[]));
      return { changes: { changes: Number(result?.changes ?? 0) } };
    },
    async query(
      statement: string,
      values: unknown[] = [],
    ): Promise<{ values: Record<string, unknown>[] }> {
      await state.beforeQuery?.(statement, values);
      if (state.failPragmaContains && statement.includes(state.failPragmaContains)) {
        const match = state.failPragmaContains;
        state.failPragmaContains = null;
        throw new Error(`injected pragma failure for ${match}`);
      }
      const rows = state.database?.prepare(statement).all(...(values as SQLInputValue[])) as
        Record<string, unknown>[] | undefined;
      return { values: rows ?? [] };
    },
    async executeSet(
      tasks: capSQLiteSet[],
      transaction = true,
    ): Promise<{ changes: { changes: number } }> {
      const database = state.database;
      if (!database) throw new Error('database is not open');
      const failAt = state.failTransactionAt ?? null;
      const failMatch = state.failStatementMatching ?? null;
      state.failTransactionAt = null;
      state.failStatementMatching = null;
      let totalChanges = 0;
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
          const result = database.prepare(task.statement).run(...(task.values as SQLInputValue[]));
          totalChanges += Number(result.changes ?? 0);
          await Promise.resolve();
          await state.onTransactionTask?.(index);
        }
        await Promise.resolve();
        if (transaction) database.exec('COMMIT');
        return { changes: { changes: totalChanges } };
      } catch (error) {
        await Promise.resolve();
        if (transaction) database.exec('ROLLBACK');
        throw error;
      }
    },
  };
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
