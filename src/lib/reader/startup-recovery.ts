import * as database from '../database/database';
import { getBooks, getPreferences, getServer } from '../database/database';
import { t } from '../i18n/index.svelte';
import {
  parseServerIdentityBinding,
  SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
} from '../kavita/connection';
import type * as DocumentExportModule from '../native/document-export';
import { READING_NOTE_PREFERENCE_PREFIXES } from './note-meta';
import type * as NotesBackupModule from './notes-backup';
import type { BackupAppPreferences, ReadingNotesBookBackup } from './notes-backup';

let notesBackupPromise: Promise<typeof NotesBackupModule> | null = null;
let documentExportPromise: Promise<typeof DocumentExportModule> | null = null;

function loadNotesBackup(): Promise<typeof NotesBackupModule> {
  if (!notesBackupPromise) {
    const loading = import('./notes-backup').catch((error: unknown) => {
      if (notesBackupPromise === loading) notesBackupPromise = null;
      throw error;
    });
    notesBackupPromise = loading;
  }
  return notesBackupPromise;
}

function loadDocumentExport(): Promise<typeof DocumentExportModule> {
  if (!documentExportPromise) {
    const loading = import('../native/document-export').catch((error: unknown) => {
      if (documentExportPromise === loading) documentExportPromise = null;
      throw error;
    });
    documentExportPromise = loading;
  }
  return documentExportPromise;
}

export interface StartupRecoveryBackupResult {
  statusMessage?: string | undefined;
  error?: string | undefined;
}

export async function probeStartupRecoverableNotes(): Promise<ReadingNotesBookBackup[] | null> {
  const canReadPreferences =
    'getPreferencesByPrefix' in database && typeof database.getPreferencesByPrefix === 'function';
  const canReadReadingStates =
    'getReadingStatesForServer' in database &&
    typeof database.getReadingStatesForServer === 'function';
  const canReadStagedNotes =
    'getStagedReadingNotes' in database && typeof database.getStagedReadingNotes === 'function';
  if (!canReadPreferences && !canReadReadingStates && !canReadStagedNotes) {
    return null;
  }
  try {
    const [notePreferences, readingStates, stagedNotes] = await Promise.all([
      canReadPreferences
        ? database.getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES).catch(() => null)
        : Promise.resolve(null),
      canReadReadingStates
        ? database.getReadingStatesForServer().catch(() => null)
        : Promise.resolve(null),
      canReadStagedNotes
        ? database.getStagedReadingNotes().catch(() => null)
        : Promise.resolve(null),
    ]);
    const prefSize = notePreferences?.size ?? 0;
    const stateSize = readingStates?.size ?? 0;
    const stagedCount = stagedNotes?.length ?? 0;
    if (prefSize === 0 && stateSize === 0 && stagedCount === 0) {
      return null;
    }
    const { collectLibraryReadingNotes } = await loadNotesBackup();
    const items = collectLibraryReadingNotes(
      notePreferences ?? {},
      [],
      undefined,
      readingStates ?? undefined,
      stagedNotes ?? undefined,
    );
    return items.length > 0 ? items : null;
  } catch {
    return null;
  }
}

export async function executeStartupRecoveryBackup(options: {
  mode: 'export' | 'copy';
  fallbackNotes: readonly ReadingNotesBookBackup[] | null;
  fallbackAppPreferences: Partial<BackupAppPreferences>;
}): Promise<StartupRecoveryBackupResult> {
  const { mode, fallbackNotes, fallbackAppPreferences } = options;
  try {
    const {
      buildStartupRecoveryBackupJson,
      copyTextWithExecFallback,
      createNotesExportFileName,
      PORTABLE_STORAGE_PREFERENCE_KEYS,
    } = await loadNotesBackup();
    const saved = await getServer().catch(() => null);
    const canReadReadingStates =
      'getReadingStatesForServer' in database &&
      typeof database.getReadingStatesForServer === 'function';
    const canReadStagedNotes =
      'getStagedReadingNotes' in database && typeof database.getStagedReadingNotes === 'function';
    const [notePreferences, bindingAndPortablePreferences, savedBooks, readingStates, stagedNotes] =
      await Promise.all([
        'getPreferencesByPrefix' in database &&
        typeof database.getPreferencesByPrefix === 'function'
          ? database.getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES).catch(() => null)
          : Promise.resolve(null),
        getPreferences([
          SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
          ...PORTABLE_STORAGE_PREFERENCE_KEYS,
        ]).catch(() => null),
        saved
          ? getBooks(saved.id, { includeDescription: false }).catch(() => [])
          : Promise.resolve([]),
        canReadReadingStates
          ? database.getReadingStatesForServer(saved?.id).catch(() => null)
          : Promise.resolve(null),
        canReadStagedNotes
          ? database.getStagedReadingNotes(saved?.id).catch(() => null)
          : Promise.resolve(null),
      ]);
    const content = await buildStartupRecoveryBackupJson({
      savedServer: saved,
      savedBooks,
      notePreferences,
      bindingAndPortablePreferences,
      readingStates,
      ...(canReadReadingStates
        ? {
            loadAllReadingStates: () => database.getReadingStatesForServer().catch(() => null),
          }
        : {}),
      stagedNotes,
      ...(canReadStagedNotes
        ? {
            loadAllStagedNotes: () => database.getStagedReadingNotes().catch(() => null),
          }
        : {}),
      recoverableStartupNotes: fallbackNotes,
      fallbackAppPreferences: fallbackAppPreferences,
      bindingPreferenceKey: SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
      parseServerIdentityBinding,
    });
    if (!content) return { statusMessage: t('notesBackup.emptyLibrary') };

    let statusMessage = '';
    if (mode === 'copy') {
      const copied = await copyTextWithExecFallback(content);
      statusMessage = copied ? t('notesBackup.copied') : t('notesBackup.readFailed');
    } else {
      try {
        const { exportTextDocument } = await loadDocumentExport();
        const outcome = await exportTextDocument({
          fileName: createNotesExportFileName('json'),
          content,
          mimeType: 'application/json',
        });
        if (outcome.kind === 'saved') {
          statusMessage = t('notesBackup.savedJson', { filename: outcome.fileName });
        } else if (outcome.kind === 'downloaded') {
          statusMessage = t('notesBackup.downloaded');
        }
      } catch {
        const copied = await copyTextWithExecFallback(content);
        statusMessage = copied ? t('notesBackup.copied') : t('notesBackup.readFailed');
      }
    }
    if (!statusMessage) return {};
    return statusMessage === t('notesBackup.readFailed')
      ? { error: statusMessage }
      : { statusMessage };
  } catch (cause) {
    return {
      error:
        cause instanceof Error && cause.message === t('notesBackup.error.tooLarge')
          ? cause.message
          : t('notesBackup.readFailed'),
    };
  }
}
