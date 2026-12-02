import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SQLInputValue } from 'node:sqlite';

interface NativeConnectionEntry {
  database: string;
  readonly: boolean;
  handle: DatabaseSync | null;
  inTransaction: boolean;
}

type StatementMatcher =
  string | RegExp | ((statement: string, values: unknown[], statementIndex: number) => boolean);

type TransactionTaskHandler = (taskIndex: number) => void | Promise<void>;
type AsyncLifecycleHook = () => void | Promise<void>;
type BeforeQueryHook = (statement: string) => string | void | Promise<string | void>;
type RunErrorHook = (statement: string, error: unknown) => void | Promise<void>;

type DbOptions = { database: string; readonly?: boolean };
type PendingFault =
  | { kind: 'transaction'; taskIndex: number; rejection: Error | string }
  | { kind: 'statement'; matcher: StatementMatcher; rejection: Error | string };

function stripDbSuffix(database: string): string {
  return database.endsWith('.db') ? database.slice(0, -3) : database;
}

function connectionKey(database: string, readonly = false): string {
  return `${readonly ? 'RO' : 'RW'}_${stripDbSuffix(database)}`;
}

function normalizeSqlValues(values: unknown[] = []): SQLInputValue[] {
  return values.map((value) => {
    if (value === undefined || value === null) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    return value as SQLInputValue;
  });
}

function matchesStatement(
  matcher: StatementMatcher,
  statement: string,
  values: unknown[],
  statementIndex: number,
): boolean {
  if (typeof matcher === 'string') return statement.includes(matcher);
  if (matcher instanceof RegExp) return matcher.test(statement);
  return matcher(statement, values, statementIndex);
}

export interface SQLiteTestBridge {
  readonly plugin: Record<string, (...args: never[]) => Promise<unknown>>;
  readonly directory: string;
  platform: 'android' | 'ios';
  enforceNativePluginContracts: boolean;
  deletedIosSidecars: string[];
  createConnectionCalls: number;
  closeConnectionCalls: number;
  beforeCreateConnection: AsyncLifecycleHook | null;
  beforeOpenDatabase: AsyncLifecycleHook | null;
  beforeDeleteDatabase: AsyncLifecycleHook | null;
  beforeQuery: BeforeQueryHook | null;
  beforeRun: ((statement: string) => void | Promise<void>) | null;
  onRunError: RunErrorHook | null;
  useNewDirectory(prefix?: string): string;
  cleanup(): void;
  databasePath(database?: string): string;
  openDirect(database?: string): DatabaseSync;
  activeHandle(database?: string, readonly?: boolean): DatabaseSync | null;
  hasNativeConnection(database?: string, readonly?: boolean): boolean;
  isNativeHandleOpen(database?: string, readonly?: boolean): boolean;
  deleteIosSidecarFile(options: { path: string; directory?: string }): Promise<void>;
  failTransactionAt(taskIndex: number, rejection?: Error | string): void;
  failStatement(matcher: StatementMatcher, rejection?: Error | string): void;
  onTransactionTask(handler: TransactionTaskHandler | null): void;
  clearFaults(): void;
}

export function createSQLiteTestBridge(prefix = 'turnleaf-sqlite-'): SQLiteTestBridge {
  let currentDirectory = '';
  const createdDirectories = new Set<string>();
  const connections = new Map<string, NativeConnectionEntry>();
  let platform: 'android' | 'ios' = 'android';
  let enforceNativePluginContracts = false;
  let deletedIosSidecars: string[] = [];
  let createConnectionCalls = 0;
  let closeConnectionCalls = 0;
  let beforeCreateConnection: AsyncLifecycleHook | null = null;
  let beforeOpenDatabase: AsyncLifecycleHook | null = null;
  let beforeDeleteDatabase: AsyncLifecycleHook | null = null;
  let beforeQuery: BeforeQueryHook | null = null;
  let beforeRun: ((statement: string) => void | Promise<void>) | null = null;
  let onRunError: RunErrorHook | null = null;
  let pendingFaults: PendingFault[] = [];
  let transactionTaskHandler: TransactionTaskHandler | null = null;
  let transactionTaskIndex = 0;
  let totalStatementIndex = 0;

  function ensureDirectory(): string {
    if (!currentDirectory) {
      currentDirectory = mkdtempSync(join(tmpdir(), prefix));
      createdDirectories.add(currentDirectory);
    }
    return currentDirectory;
  }

  function databasePath(database = 'turnleaf'): string {
    return join(ensureDirectory(), `${stripDbSuffix(database)}SQLite.db`);
  }

  function closeEntryHandle(entry: NativeConnectionEntry): void {
    if (entry.handle) {
      try {
        if (entry.inTransaction) entry.handle.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors during teardown.
      }
      try {
        entry.handle.close();
      } catch {
        // Ignore duplicate close errors during teardown.
      }
    }
    entry.handle = null;
    entry.inTransaction = false;
  }

  function closeAllNativeConnections(): void {
    for (const entry of connections.values()) closeEntryHandle(entry);
    connections.clear();
    transactionTaskIndex = 0;
  }

  function requireConnection(database: string, readonly = false): NativeConnectionEntry {
    const dbName = stripDbSuffix(database);
    const entry = connections.get(connectionKey(dbName, readonly));
    if (!entry) {
      throw new Error(
        platform === 'ios'
          ? `Connection to ${dbName} not available`
          : `No available connection for database ${dbName}`,
      );
    }
    return entry;
  }

  function clearHooksAndFaults(): void {
    pendingFaults = [];
    transactionTaskHandler = null;
    beforeCreateConnection = null;
    beforeOpenDatabase = null;
    beforeDeleteDatabase = null;
    beforeQuery = null;
    beforeRun = null;
    onRunError = null;
  }

  function resetBridgeState(): void {
    closeAllNativeConnections();
    clearHooksAndFaults();
    platform = 'android';
    enforceNativePluginContracts = false;
    deletedIosSidecars = [];
    createConnectionCalls = 0;
    closeConnectionCalls = 0;
    transactionTaskIndex = 0;
    totalStatementIndex = 0;
  }

  function requireOpenEntry(
    database: string,
    readonly = false,
  ): { entry: NativeConnectionEntry; handle: DatabaseSync } {
    const entry = requireConnection(database, readonly);
    if (!entry.handle) throw new Error(`database ${entry.database} not opened`);
    return { entry, handle: entry.handle };
  }

  function runWithOptionalTransaction<T>(
    handle: DatabaseSync,
    useTransaction: boolean,
    run: () => T,
  ): T {
    if (!useTransaction) return run();
    handle.exec('BEGIN');
    try {
      const result = run();
      handle.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        handle.exec('ROLLBACK');
      } catch {
        // Ignore secondary rollback failure.
      }
      throw error;
    }
  }

  function maybeInjectFault(statement: string, values: unknown[], inTransaction: boolean): number {
    const statementIndex = totalStatementIndex++;
    const currentTaskIndex = inTransaction ? transactionTaskIndex++ : -1;
    for (let i = 0; i < pendingFaults.length; i += 1) {
      const fault = pendingFaults[i]!;
      const matched =
        fault.kind === 'transaction'
          ? inTransaction && currentTaskIndex === fault.taskIndex
          : matchesStatement(fault.matcher, statement, values, statementIndex);
      if (matched) {
        pendingFaults.splice(i, 1);
        throw fault.rejection;
      }
    }
    return currentTaskIndex;
  }

  const plugin = {
    async createConnection(options: DbOptions): Promise<void> {
      createConnectionCalls += 1;
      await beforeCreateConnection?.();
      const dbName = stripDbSuffix(options.database);
      const readonly = Boolean(options.readonly);
      const key = connectionKey(dbName, readonly);
      if (connections.has(key)) throw new Error(`Connection ${dbName} already exists`);
      connections.set(key, { database: dbName, readonly, handle: null, inTransaction: false });
    },

    async checkConnectionsConsistency(options: {
      dbNames?: string[];
      openModes?: string[];
    }): Promise<{ result: boolean }> {
      const dbNames = options.dbNames ?? [];
      const openModes = options.openModes ?? [];
      const jsKeys = new Set(
        dbNames.map((name, index) => `${openModes[index] ?? 'RW'}_${stripDbSuffix(name)}`),
      );
      if (jsKeys.size === 0 || connections.size < jsKeys.size) {
        closeAllNativeConnections();
        return { result: false };
      }
      for (const [key, entry] of [...connections.entries()]) {
        if (!jsKeys.has(key)) {
          closeEntryHandle(entry);
          connections.delete(key);
        }
      }
      if (connections.size === jsKeys.size && [...jsKeys].every((key) => connections.has(key))) {
        return { result: true };
      }
      closeAllNativeConnections();
      return { result: false };
    },

    async closeConnection(options: DbOptions): Promise<void> {
      closeConnectionCalls += 1;
      const dbName = stripDbSuffix(options.database);
      const readonly = Boolean(options.readonly);
      closeEntryHandle(requireConnection(dbName, readonly));
      connections.delete(connectionKey(dbName, readonly));
    },

    async open(options: DbOptions): Promise<void> {
      const entry = requireConnection(options.database, options.readonly);
      await beforeOpenDatabase?.();
      if (!entry.handle) {
        const handle = new DatabaseSync(databasePath(entry.database), { readOnly: entry.readonly });
        if (!entry.readonly) handle.exec('PRAGMA foreign_keys = ON;');
        entry.handle = handle;
        entry.inTransaction = false;
      }
    },

    async close(options: DbOptions): Promise<void> {
      const { entry, handle } = requireOpenEntry(options.database, options.readonly);
      if (entry.inTransaction) {
        throw new Error(`database ${entry.database} failed to close still in transaction`);
      }
      handle.close();
      entry.handle = null;
    },

    async isDBOpen(options: DbOptions): Promise<{ result: boolean }> {
      return { result: requireConnection(options.database, options.readonly).handle !== null };
    },

    async isDBExists(options: DbOptions): Promise<{ result: boolean }> {
      const entry = requireConnection(options.database, options.readonly);
      return { result: existsSync(databasePath(entry.database)) };
    },

    async isDatabase(options: { database: string }): Promise<{ result: boolean }> {
      return { result: existsSync(databasePath(options.database)) };
    },

    async deleteDatabase(options: DbOptions): Promise<void> {
      if (options.readonly) throw new Error('not allowed in read-only mode');
      const entry = requireConnection(options.database, false);
      closeEntryHandle(entry);
      await beforeDeleteDatabase?.();
      const filePath = databasePath(entry.database);
      const suffixes =
        enforceNativePluginContracts && platform === 'ios'
          ? ['']
          : ['', '-wal', '-shm', '-journal'];
      for (const suffix of suffixes) {
        rmSync(`${filePath}${suffix}`, { force: true });
      }
    },

    async getVersion(options: DbOptions): Promise<{ version: number }> {
      const { handle } = requireOpenEntry(options.database, options.readonly);
      const row = handle.prepare('PRAGMA user_version').get() as
        { user_version?: number } | undefined;
      return { version: Number(row?.user_version ?? 0) };
    },

    async getUrl(options: DbOptions): Promise<{ url: string }> {
      const entry = requireConnection(options.database, options.readonly);
      return { url: pathToFileURL(databasePath(entry.database)).href };
    },

    async beginTransaction(options: {
      database: string;
    }): Promise<{ changes: { changes: number } }> {
      const { entry, handle } = requireOpenEntry(options.database, false);
      if (entry.inTransaction) throw new Error('Already in transaction');
      handle.exec('BEGIN');
      entry.inTransaction = true;
      transactionTaskIndex = 0;
      return { changes: { changes: 0 } };
    },

    async isTransactionActive(options: { database: string }): Promise<{ result: boolean }> {
      return { result: requireOpenEntry(options.database, false).entry.inTransaction };
    },

    async commitTransaction(options: {
      database: string;
    }): Promise<{ changes: { changes: number } }> {
      const { entry, handle } = requireOpenEntry(options.database, false);
      if (!entry.inTransaction) throw new Error('No transaction active');
      try {
        handle.exec('COMMIT');
        return { changes: { changes: 0 } };
      } finally {
        entry.inTransaction = false;
        transactionTaskIndex = 0;
      }
    },

    async rollbackTransaction(options: {
      database: string;
    }): Promise<{ changes: { changes: number } }> {
      const { entry, handle } = requireOpenEntry(options.database, false);
      try {
        if (entry.inTransaction) handle.exec('ROLLBACK');
        return { changes: { changes: 0 } };
      } finally {
        entry.inTransaction = false;
        transactionTaskIndex = 0;
      }
    },

    async execute(
      options: DbOptions & { statements: string; transaction?: boolean },
    ): Promise<{ changes: { changes: number } }> {
      if (options.readonly) throw new Error('not allowed in read-only mode');
      const { entry, handle } = requireOpenEntry(options.database, false);
      const useTransaction = options.transaction !== false && !entry.inTransaction;
      if (!useTransaction) {
        const taskIndex = maybeInjectFault(options.statements, [], entry.inTransaction);
        handle.exec(options.statements);
        if (taskIndex >= 0 && transactionTaskHandler) await transactionTaskHandler(taskIndex);
        return { changes: { changes: 0 } };
      }
      const parts = options.statements
        .split(';\n')
        .map((statement) => statement.trim())
        .filter(Boolean)
        .map((statement) => (statement.endsWith(';') ? statement : `${statement};`));
      handle.exec('BEGIN');
      entry.inTransaction = true;
      transactionTaskIndex = 0;
      try {
        for (const part of parts) {
          const taskIndex = maybeInjectFault(part, [], true);
          handle.exec(part);
          if (taskIndex >= 0 && transactionTaskHandler) await transactionTaskHandler(taskIndex);
        }
        handle.exec('COMMIT');
        entry.inTransaction = false;
        transactionTaskIndex = 0;
        return { changes: { changes: 0 } };
      } catch (error) {
        try {
          handle.exec('ROLLBACK');
        } catch {
          // Ignore secondary rollback failure.
        }
        entry.inTransaction = false;
        transactionTaskIndex = 0;
        throw error;
      }
    },

    async executeSet(
      options: DbOptions & {
        set: Array<{ statement: string; values?: unknown[] }>;
        transaction?: boolean;
        returnMode?: string;
      },
    ): Promise<{ changes: { changes: number; lastId?: number; values?: unknown[] } }> {
      if (options.readonly) throw new Error('not allowed in read-only mode');
      const { entry, handle } = requireOpenEntry(options.database, false);
      const useTransaction = options.transaction !== false;
      if (useTransaction) {
        if (entry.inTransaction) throw new Error('Already in transaction');
        handle.exec('BEGIN');
        entry.inTransaction = true;
        transactionTaskIndex = 0;
      }
      let totalChanges = 0;
      let lastId = -1;
      const collectedValues: Record<string, unknown>[] = [];
      try {
        for (const item of options.set ?? []) {
          if (!item?.statement || !Array.isArray(item.values)) {
            throw new Error('ExecuteSet: Must provide a set as Array of {statement,values}');
          }
          const taskIndex = maybeInjectFault(item.statement, item.values, entry.inTransaction);
          const sqlValues = normalizeSqlValues(item.values);
          const prepared = handle.prepare(item.statement);
          if (options.returnMode === 'all' || options.returnMode === 'one') {
            const rows = (prepared.all(...sqlValues) as Record<string, unknown>[]).map((row) => ({
              ...row,
            }));
            totalChanges += rows.length;
            lastId = rows.length;
            collectedValues.push(...(options.returnMode === 'one' ? rows.slice(0, 1) : rows));
          } else {
            const runResult = prepared.run(...sqlValues);
            totalChanges += Number(runResult.changes ?? 0);
            lastId = Number(runResult.lastInsertRowid ?? 0);
          }
          if (taskIndex >= 0 && transactionTaskHandler) {
            await transactionTaskHandler(taskIndex);
          }
        }
        if (useTransaction) {
          handle.exec('COMMIT');
          entry.inTransaction = false;
          transactionTaskIndex = 0;
        }
        return {
          changes: {
            changes: totalChanges,
            lastId,
            values: collectedValues,
          },
        };
      } catch (error) {
        if (useTransaction && entry.inTransaction) {
          try {
            handle.exec('ROLLBACK');
          } catch {
            // Ignore secondary rollback failure.
          }
          entry.inTransaction = false;
          transactionTaskIndex = 0;
        }
        throw error;
      }
    },

    async run(
      options: DbOptions & {
        statement: string;
        values?: unknown[];
        transaction?: boolean;
        returnMode?: string;
      },
    ): Promise<{ changes: { changes: number; lastId?: number; values?: unknown[] } }> {
      if (options.readonly) throw new Error('not allowed in read-only mode');
      const { entry, handle } = requireOpenEntry(options.database, false);
      const rawValues = options.values ?? [];
      try {
        if (beforeRun) await beforeRun(options.statement);
        const taskIndex = maybeInjectFault(options.statement, rawValues, entry.inTransaction);
        const sqlValues = normalizeSqlValues(rawValues);
        const useTransaction = options.transaction !== false && !entry.inTransaction;
        const result = runWithOptionalTransaction(handle, useTransaction, () => {
          const prepared = handle.prepare(options.statement);
          if (options.returnMode === 'all') {
            const rows = (prepared.all(...sqlValues) as Record<string, unknown>[]).map((row) => ({
              ...row,
            }));
            return { changes: { changes: rows.length, values: rows } };
          }
          const runResult = prepared.run(...sqlValues);
          return {
            changes: {
              changes: Number(runResult.changes ?? 0),
              lastId: Number(runResult.lastInsertRowid ?? -1),
            },
          };
        });
        if (!useTransaction && taskIndex >= 0 && transactionTaskHandler) {
          await transactionTaskHandler(taskIndex);
        }
        return result;
      } catch (error) {
        if (onRunError) {
          await onRunError(options.statement, error);
        }
        throw error;
      }
    },

    async query(
      options: DbOptions & { statement: string; values?: unknown[] },
    ): Promise<{ values: Record<string, unknown>[] }> {
      const { entry, handle } = requireOpenEntry(options.database, options.readonly);
      const overridden = beforeQuery ? await beforeQuery(options.statement) : undefined;
      const statement = typeof overridden === 'string' ? overridden : options.statement;
      const rawValues = options.values ?? [];
      maybeInjectFault(statement, rawValues, entry.inTransaction);
      const rows = handle.prepare(statement).all(...normalizeSqlValues(rawValues)) as Record<
        string,
        unknown
      >[];
      return { values: rows.map((row) => ({ ...row })) };
    },
  };

  return {
    plugin: plugin as unknown as Record<string, (...args: never[]) => Promise<unknown>>,
    get directory(): string {
      return ensureDirectory();
    },
    get platform(): 'android' | 'ios' {
      return platform;
    },
    set platform(value: 'android' | 'ios') {
      platform = value;
    },
    get enforceNativePluginContracts(): boolean {
      return enforceNativePluginContracts;
    },
    set enforceNativePluginContracts(value: boolean) {
      enforceNativePluginContracts = value;
    },
    get deletedIosSidecars(): string[] {
      return deletedIosSidecars;
    },
    set deletedIosSidecars(value: string[]) {
      deletedIosSidecars = value;
    },
    get createConnectionCalls(): number {
      return createConnectionCalls;
    },
    set createConnectionCalls(value: number) {
      createConnectionCalls = value;
    },
    get closeConnectionCalls(): number {
      return closeConnectionCalls;
    },
    set closeConnectionCalls(value: number) {
      closeConnectionCalls = value;
    },
    get beforeCreateConnection(): AsyncLifecycleHook | null {
      return beforeCreateConnection;
    },
    set beforeCreateConnection(value: AsyncLifecycleHook | null) {
      beforeCreateConnection = value;
    },
    get beforeOpenDatabase(): AsyncLifecycleHook | null {
      return beforeOpenDatabase;
    },
    set beforeOpenDatabase(value: AsyncLifecycleHook | null) {
      beforeOpenDatabase = value;
    },
    get beforeDeleteDatabase(): AsyncLifecycleHook | null {
      return beforeDeleteDatabase;
    },
    set beforeDeleteDatabase(value: AsyncLifecycleHook | null) {
      beforeDeleteDatabase = value;
    },
    get beforeQuery(): BeforeQueryHook | null {
      return beforeQuery;
    },
    set beforeQuery(value: BeforeQueryHook | null) {
      beforeQuery = value;
    },
    get beforeRun(): ((statement: string) => void | Promise<void>) | null {
      return beforeRun;
    },
    set beforeRun(value: ((statement: string) => void | Promise<void>) | null) {
      beforeRun = value;
    },
    get onRunError(): RunErrorHook | null {
      return onRunError;
    },
    set onRunError(value: RunErrorHook | null) {
      onRunError = value;
    },
    useNewDirectory(nextPrefix = prefix): string {
      resetBridgeState();
      currentDirectory = mkdtempSync(join(tmpdir(), nextPrefix));
      createdDirectories.add(currentDirectory);
      return currentDirectory;
    },
    cleanup(): void {
      resetBridgeState();
      for (const dir of createdDirectories) rmSync(dir, { recursive: true, force: true });
      createdDirectories.clear();
      currentDirectory = '';
    },
    databasePath,
    openDirect(database = 'turnleaf'): DatabaseSync {
      const db = new DatabaseSync(databasePath(database));
      db.exec('PRAGMA foreign_keys = ON;');
      return db;
    },
    activeHandle(database = 'turnleaf', readonly = false): DatabaseSync | null {
      return connections.get(connectionKey(database, readonly))?.handle ?? null;
    },
    hasNativeConnection(database = 'turnleaf', readonly = false): boolean {
      return connections.has(connectionKey(database, readonly));
    },
    isNativeHandleOpen(database = 'turnleaf', readonly = false): boolean {
      return connections.get(connectionKey(database, readonly))?.handle != null;
    },
    async deleteIosSidecarFile({
      path,
      directory,
    }: {
      path: string;
      directory?: string;
    }): Promise<void> {
      if (directory === undefined) {
        const targetPath = fileURLToPath(path);
        if (!existsSync(targetPath)) {
          throw Object.assign(new Error('File does not exist'), { code: 'OS-PLUG-FILE-0008' });
        }
        rmSync(targetPath, { force: true });
        return;
      }
      if (directory !== 'DOCUMENTS') {
        throw new Error(`Unexpected directory ${String(directory)}`);
      }
      deletedIosSidecars.push(path);
      const dbFile = databasePath('turnleaf');
      const suffix = path.startsWith('turnleafSQLite.db')
        ? path.slice('turnleafSQLite.db'.length)
        : null;
      const targetPath = suffix !== null ? `${dbFile}${suffix}` : join(dirname(dbFile), path);
      if (!existsSync(targetPath)) {
        throw Object.assign(new Error('File does not exist'), { code: 'OS-PLUG-FILE-0008' });
      }
      rmSync(targetPath, { force: true });
    },
    failTransactionAt(
      taskIndex: number,
      rejection: Error | string = new Error(`injected transaction failure at ${taskIndex}`),
    ): void {
      pendingFaults.push({
        kind: 'transaction',
        taskIndex,
        rejection: typeof rejection === 'string' ? new Error(rejection) : rejection,
      });
    },
    failStatement(
      matcher: StatementMatcher,
      rejection: Error | string = new Error('injected statement failure'),
    ): void {
      pendingFaults.push({
        kind: 'statement',
        matcher,
        rejection,
      });
    },
    onTransactionTask(handler: TransactionTaskHandler | null): void {
      transactionTaskHandler = handler;
    },
    clearFaults(): void {
      clearHooksAndFaults();
    },
  };
}
