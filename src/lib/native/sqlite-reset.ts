import * as CapacitorCore from '@capacitor/core';

export interface SqliteResetStatus {
  pending: boolean;
}

export interface SqliteResetPlugin {
  deleteDatabase(options?: { database?: 'turnleaf' }): Promise<void>;
  getResetStatus(options?: { database?: 'turnleaf' }): Promise<SqliteResetStatus>;
  markResetPending(options?: { database?: 'turnleaf' }): Promise<void>;
}

type RegisteredSqliteResetPlugin = {
  deleteDatabase?: (options?: { database?: 'turnleaf' }) => Promise<void>;
  getResetStatus?: (options?: { database?: 'turnleaf' }) => Promise<SqliteResetStatus>;
  markResetPending?: (options?: { database?: 'turnleaf' }) => Promise<void>;
};

let cachedPlugin: RegisteredSqliteResetPlugin | null = null;

function resolveSqliteResetPlugin(): RegisteredSqliteResetPlugin | null {
  try {
    if (
      typeof CapacitorCore.Capacitor?.isPluginAvailable === 'function' &&
      !CapacitorCore.Capacitor.isPluginAvailable('SqliteReset')
    ) {
      return null;
    }
    if (cachedPlugin) return cachedPlugin;
    if ('registerPlugin' in CapacitorCore && typeof CapacitorCore.registerPlugin === 'function') {
      cachedPlugin = CapacitorCore.registerPlugin<RegisteredSqliteResetPlugin>('SqliteReset');
      return cachedPlugin;
    }
  } catch {
    return null;
  }
  return null;
}

export const SqliteReset: SqliteResetPlugin = {
  async deleteDatabase(options = { database: 'turnleaf' }): Promise<void> {
    const plugin = resolveSqliteResetPlugin();
    if (!plugin || typeof plugin.deleteDatabase !== 'function') {
      throw new Error('SqliteReset plugin registration is unavailable.');
    }
    await plugin.deleteDatabase(options);
  },
  async getResetStatus(options = { database: 'turnleaf' }): Promise<SqliteResetStatus> {
    const plugin = resolveSqliteResetPlugin();
    if (!plugin || typeof plugin.getResetStatus !== 'function') {
      return { pending: false };
    }
    const status = await plugin.getResetStatus(options);
    return { pending: status?.pending === true };
  },
  async markResetPending(options = { database: 'turnleaf' }): Promise<void> {
    const plugin = resolveSqliteResetPlugin();
    if (!plugin || typeof plugin.markResetPending !== 'function') {
      return;
    }
    await plugin.markResetPending(options);
  },
};

export function hasNativeSqliteResetPlugin(): boolean {
  const plugin = resolveSqliteResetPlugin();
  return plugin !== null && typeof plugin.deleteDatabase === 'function';
}
