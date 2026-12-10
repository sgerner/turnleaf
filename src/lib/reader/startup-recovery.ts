import * as database from '../database/database';
import { getBooks, getPreferences, getServer } from '../database/database';
import { t } from '../i18n/index.svelte';
import {
  parseServerIdentityBinding,
  SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
} from '../kavita/connection';
import type * as DocumentExportModule from '../native/document-export';
import { parseBookIdCoordinates, READING_NOTE_PREFERENCE_PREFIXES } from './note-meta';
import type * as NotesBackupModule from './notes-backup';
import type { ReadingNotesBookBackup } from './notes-backup';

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
}): Promise<StartupRecoveryBackupResult> {
  const { mode, fallbackNotes } = options;
  try {
    const saved = await getServer().catch(() => null);
    const canReadReadingStates =
      'getReadingStatesForServer' in database &&
      typeof database.getReadingStatesForServer === 'function';
    const canReadStagedNotes =
      'getStagedReadingNotes' in database && typeof database.getStagedReadingNotes === 'function';
    const [notePreferences, bindingPreferences, savedBooks, readingStates, stagedNotes] =
      await Promise.all([
        'getPreferencesByPrefix' in database &&
        typeof database.getPreferencesByPrefix === 'function'
          ? database.getPreferencesByPrefix(READING_NOTE_PREFERENCE_PREFIXES).catch(() => null)
          : Promise.resolve(null),
        getPreferences([SERVER_IDENTITY_BINDING_PREFERENCE_KEY]).catch(() => null),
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
    const {
      collectLibraryReadingNotes,
      copyTextWithExecFallback,
      createNotesExportFileName,
      createReadingNotesServerBinding,
      serializeReadingNotesBackup,
    } = await loadNotesBackup();
    let items =
      notePreferences || readingStates || stagedNotes
        ? collectLibraryReadingNotes(
            notePreferences ?? {},
            savedBooks,
            saved?.id,
            readingStates ?? undefined,
            stagedNotes ?? undefined,
          )
        : [...(fallbackNotes ?? [])];
    if (items.length === 0 && (notePreferences || canReadReadingStates || canReadStagedNotes)) {
      const [allReadingStates, allStagedNotes] = await Promise.all([
        canReadReadingStates
          ? database.getReadingStatesForServer().catch(() => null)
          : Promise.resolve(null),
        canReadStagedNotes
          ? database.getStagedReadingNotes().catch(() => null)
          : Promise.resolve(null),
      ]);
      items = collectLibraryReadingNotes(
        notePreferences ?? {},
        savedBooks,
        undefined,
        allReadingStates ?? undefined,
        allStagedNotes ?? undefined,
      );
    }
    if (items.length === 0) {
      return { statusMessage: t('notesBackup.emptyLibrary') };
    }

    const bindingRaw = bindingPreferences?.get(SERVER_IDENTITY_BINDING_PREFERENCE_KEY);
    let parsedBinding =
      saved && bindingRaw !== undefined ? parseServerIdentityBinding(bindingRaw, saved.id) : null;
    if (!parsedBinding && !saved && bindingRaw !== undefined) {
      const candidateNamespaces = [
        ...new Set(
          items
            .map((item) => parseBookIdCoordinates(item.bookId)?.namespace ?? null)
            .filter((namespace): namespace is string => Boolean(namespace)),
        ),
      ];
      const unverifiedBinding = parseServerIdentityBinding(bindingRaw);
      if (
        unverifiedBinding &&
        !unverifiedBinding.corrupted &&
        (candidateNamespaces.length === 0 ||
          candidateNamespaces.includes(unverifiedBinding.serverId))
      ) {
        parsedBinding = unverifiedBinding;
      }
    }
    const identity =
      parsedBinding &&
      !parsedBinding.corrupted &&
      (parsedBinding.accountKey || parsedBinding.libraryFingerprint.trim())
        ? {
            accountKey: parsedBinding.accountKey,
            libraryFingerprint: parsedBinding.libraryFingerprint,
          }
        : undefined;
    const serverBinding = await createReadingNotesServerBinding(
      saved?.baseUrl ?? 'https://turnleaf.local',
      identity,
    );
    const content = serializeReadingNotesBackup(items, serverBinding);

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
