import * as CapacitorCore from '@capacitor/core';

interface DatabaseResetPlugin {
  deleteDatabaseFiles(options: { database: string }): Promise<void>;
}

let databaseResetPlugin: DatabaseResetPlugin | null = null;

function getDatabaseResetPlugin(): DatabaseResetPlugin {
  if (!databaseResetPlugin) {
    if (typeof CapacitorCore.registerPlugin !== 'function') {
      throw new Error('Capacitor registerPlugin is unavailable.');
    }
    databaseResetPlugin = CapacitorCore.registerPlugin<DatabaseResetPlugin>('DatabaseReset');
  }
  return databaseResetPlugin;
}

export async function deleteAndroidDatabaseFiles(database = 'turnleaf'): Promise<void> {
  const { Capacitor } = CapacitorCore;
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform?.() !== 'android') return;
  await getDatabaseResetPlugin().deleteDatabaseFiles({ database });
}
