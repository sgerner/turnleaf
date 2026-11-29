import { Capacitor, registerPlugin } from '@capacitor/core';

interface DatabaseResetPlugin {
  deleteDatabaseFiles(options: { database: string }): Promise<void>;
}

let databaseResetPlugin: DatabaseResetPlugin | null = null;

function getDatabaseResetPlugin(): DatabaseResetPlugin {
  databaseResetPlugin ??= registerPlugin<DatabaseResetPlugin>('DatabaseReset');
  return databaseResetPlugin;
}

export async function deleteAndroidDatabaseFiles(database = 'turnleaf'): Promise<void> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform?.() !== 'android') return;
  await getDatabaseResetPlugin().deleteDatabaseFiles({ database });
}
