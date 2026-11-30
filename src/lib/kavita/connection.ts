import {
  saveServer,
  setPreference,
  type BookRecord,
  type SaveServerOptions,
  type ServerConfig,
} from '../database/database';
import { recordDiagnostic } from '../diagnostics/log';
import { en } from '../i18n/en';
import { t } from '../i18n/index.svelte';
import { removeApiKey, saveApiKey } from '../native/credentials';
import { KavitaClient, KavitaError } from './client';
import type { ConnectedServer, KavitaLibrary } from './types';
import { hasSameServerOrigin, ServerUrlError } from './url';

export type InvalidConnectionField = 'address' | 'key' | null;

export interface SaveConnectionMessages {
  saveFailed: string;
  cleanupFailed: string;
}

export const ADDRESS_ROTATION_MESSAGES: SaveConnectionMessages = {
  saveFailed: en['onboarding.error.reconnectSaveFailed'],
  cleanupFailed: en['onboarding.error.reconnectCleanupFailed'],
};

export const INITIAL_SETUP_MESSAGES: SaveConnectionMessages = {
  saveFailed: en['onboarding.error.setupSaveFailed'],
  cleanupFailed: en['onboarding.error.setupCleanupFailed'],
};

export const STALE_CREDENTIAL_REFS_PREFERENCE_KEY = 'staleCredentialRefs';

export const STALE_CREDENTIAL_CLEANUP_WARNING = en['settings.warning.staleCredentialCleanup'];

export const STALE_CREDENTIAL_PERSIST_FAILED_WARNING =
  en['settings.warning.staleCredentialPersistFailed'];

export const STALE_CREDENTIAL_RETRY_FAILED_WARNING =
  en['settings.warning.staleCredentialRetryFailed'];

export const STALE_CREDENTIAL_RETRY_PERSIST_FAILED_WARNING =
  en['settings.warning.staleCredentialRetryPersistFailed'];

export const STALE_CREDENTIAL_STATUS_PERSIST_FAILED_WARNING =
  en['settings.warning.staleCredentialStatusPersistFailed'];

export interface RotateServerConnectionResult {
  server: ServerConfig;
  staleCredentialRefs: string[];
  cleanupWarning: string | null;
  cleanupPersisted: boolean;
}

export type CatalogIdentityBook = Pick<
  BookRecord,
  'libraryId' | 'seriesId' | 'chapterId' | 'title' | 'author' | 'series' | 'chapterKey'
>;

function normalizeIdentityText(value: string | null | undefined): string {
  return (value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
}

function formatLibrarySignature(library: KavitaLibrary): string {
  return `${library.id}:${library.type ?? 'unknown'}:${normalizeIdentityText(library.name)}`;
}

export function createLibraryFingerprint(bookLibraries: readonly KavitaLibrary[]): string {
  return [...bookLibraries].map(formatLibrarySignature).sort().join('|');
}

export function createRotatedServerId(previousId: string): string {
  const candidate = `server_${Date.now().toString(36)}`;
  return candidate === previousId ? `${candidate}_next` : candidate;
}

export function hasIncompatibleLibraries(
  existingBooks: readonly Pick<BookRecord, 'libraryId'>[],
  bookLibraries: readonly KavitaLibrary[],
  previousLibraries?: readonly KavitaLibrary[] | null,
): boolean {
  if (previousLibraries && previousLibraries.length > 0) {
    const previousById = new Map(
      previousLibraries.map((library) => [library.id, formatLibrarySignature(library)]),
    );
    let sharedCount = 0;
    for (const library of bookLibraries) {
      const previousSignature = previousById.get(library.id);
      if (previousSignature === undefined) continue;
      if (previousSignature !== formatLibrarySignature(library)) return true;
      sharedCount += 1;
    }
    if (sharedCount === 0) return true;
  }
  if (existingBooks.length > 0) {
    const nextIds = new Set(bookLibraries.map((library) => library.id));
    if (existingBooks.every((book) => !nextIds.has(book.libraryId))) {
      return true;
    }
  }
  return false;
}

function buildWorkIdentityKey(book: CatalogIdentityBook): string {
  return `${book.libraryId}|${normalizeIdentityText(book.title)}|${normalizeIdentityText(book.author)}|${normalizeIdentityText(book.series)}`;
}

function hasSameChapterWorkIdentity(
  first: CatalogIdentityBook,
  second: CatalogIdentityBook,
): boolean {
  if (first.libraryId !== second.libraryId) return false;
  if (
    first.chapterKey &&
    second.chapterKey &&
    normalizeIdentityText(first.chapterKey) !== normalizeIdentityText(second.chapterKey)
  ) {
    return false;
  }
  const firstTitle = normalizeIdentityText(first.title);
  const secondTitle = normalizeIdentityText(second.title);
  const firstSeries = normalizeIdentityText(first.series);
  const secondSeries = normalizeIdentityText(second.series);
  if (firstTitle && firstTitle === secondTitle) {
    return !firstSeries || !secondSeries || firstSeries === secondSeries;
  }
  return Boolean(firstSeries && firstSeries === secondSeries && firstTitle === secondTitle);
}

export function doesCatalogMatchSavedServer(
  existingBooks: readonly CatalogIdentityBook[],
  incomingBooks: readonly CatalogIdentityBook[],
): boolean {
  if (existingBooks.length === 0) return true;
  if (incomingBooks.length === 0) return false;

  const incomingByChapter = new Map<string, CatalogIdentityBook>();
  const incomingWorkKeys = new Set<string>();
  for (const book of incomingBooks) {
    incomingByChapter.set(`${book.seriesId}:${book.chapterId}`, book);
    incomingWorkKeys.add(buildWorkIdentityKey(book));
  }

  let matchedCount = 0;
  for (const oldBook of existingBooks) {
    const sameChapter = incomingByChapter.get(`${oldBook.seriesId}:${oldBook.chapterId}`);
    if (sameChapter) {
      if (!hasSameChapterWorkIdentity(oldBook, sameChapter)) {
        return false;
      }
      matchedCount += 1;
      continue;
    }
    if (incomingWorkKeys.has(buildWorkIdentityKey(oldBook))) {
      matchedCount += 1;
    }
  }
  return matchedCount > 0;
}

export async function saveConnection(
  server: ServerConfig,
  key: string,
  messages: SaveConnectionMessages,
  saveOptions?: SaveServerOptions,
): Promise<void> {
  try {
    await saveApiKey(server.credentialRef, key);
  } catch (credentialError) {
    recordDiagnostic({
      category: 'startup',
      endpoint: 'local/credentials',
      detail: 'credential-save-failed',
    });
    throw credentialError;
  }
  try {
    if (saveOptions) {
      await saveServer(server, saveOptions);
    } else {
      await saveServer(server);
    }
  } catch (storageError) {
    try {
      await removeApiKey(server.credentialRef);
    } catch (cleanupError) {
      recordDiagnostic({
        category: 'startup',
        endpoint: 'local/credentials',
        detail: 'credential-cleanup-failed',
      });
      throw new Error(messages.cleanupFailed, { cause: cleanupError });
    }
    recordDiagnostic({
      category: 'startup',
      endpoint: 'local/database',
      detail: 'server-save-failed',
    });
    throw new Error(messages.saveFailed, { cause: storageError });
  }
}

export async function verifyKavitaConnection(
  baseUrl: string,
  key: string,
  signal?: AbortSignal,
  noBookLibrariesMessage = t('onboarding.error.noBookLibraries'),
): Promise<ConnectedServer> {
  let result: ConnectedServer;
  try {
    result = await new KavitaClient(baseUrl, key).testConnection(signal);
  } catch (cause) {
    if (cause instanceof KavitaError && cause.status === 404) {
      throw new KavitaError(t('onboarding.error.apiNotFound404'), 'server', 404);
    }
    throw cause;
  }

  if (result.bookLibraries.length === 0) {
    recordDiagnostic({
      category: 'validation',
      endpoint: '/api/Library/libraries',
      detail: 'no-book-libraries',
    });
    throw new Error(noBookLibrariesMessage);
  }
  return result;
}

export async function cleanupStaleCredentials(
  references: readonly string[],
  activeCredentialRef?: string,
): Promise<string[]> {
  const uniqueRefs = [...new Set(references)].filter(
    (ref) => Boolean(ref) && ref !== activeCredentialRef,
  );
  const remaining: string[] = [];
  let failed = false;
  for (const ref of uniqueRefs) {
    try {
      await removeApiKey(ref);
    } catch {
      failed = true;
      remaining.push(ref);
    }
  }
  if (failed) {
    recordDiagnostic({
      category: 'startup',
      endpoint: 'local/credentials',
      detail: 'credential-cleanup-failed',
    });
  }
  return remaining;
}

export function parseStaleCredentialRefs(
  raw: string | undefined,
  activeCredentialRef?: string,
): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [
      ...new Set(
        parsed.filter((item): item is string => typeof item === 'string' && item.length > 0),
      ),
    ].filter((ref) => ref !== activeCredentialRef);
  } catch {
    return [];
  }
}

export async function saveStaleCredentialRefs(
  nextRefs: readonly string[],
  options: {
    previousRefs?: readonly string[];
    activeCredentialRef?: string;
  } = {},
): Promise<{ refs: string[]; persisted: boolean }> {
  const { previousRefs = [], activeCredentialRef } = options;
  const normalizedNext = [...new Set(nextRefs)].filter(
    (ref) => Boolean(ref) && ref !== activeCredentialRef,
  );
  const normalizedPrevious = [...new Set(previousRefs)].filter(
    (ref) => Boolean(ref) && ref !== activeCredentialRef,
  );
  if (normalizedNext.length === 0 && normalizedPrevious.length === 0) {
    return { refs: [], persisted: true };
  }
  try {
    await setPreference(STALE_CREDENTIAL_REFS_PREFERENCE_KEY, JSON.stringify(normalizedNext));
    return { refs: normalizedNext, persisted: true };
  } catch {
    recordDiagnostic({
      category: 'startup',
      endpoint: 'local/database',
      detail: 'stale-credential-persist-failed',
    });
    return {
      refs: normalizedNext.length > 0 ? normalizedNext : normalizedPrevious,
      persisted: false,
    };
  }
}

export async function rotateServerConnection(
  savedServer: ServerConfig,
  baseUrl: string,
  key: string,
  version: string | null,
  messages: SaveConnectionMessages = {
    saveFailed: t('onboarding.error.reconnectSaveFailed'),
    cleanupFailed: t('onboarding.error.reconnectCleanupFailed'),
  },
  previousStaleCredentialRefs: readonly string[] = [],
  options: {
    rotateIdentity?: boolean;
  } = {},
): Promise<RotateServerConnectionResult> {
  const rotateIdentity =
    options.rotateIdentity ?? !hasSameServerOrigin(savedServer.baseUrl, baseUrl);
  const nextServerId = rotateIdentity ? createRotatedServerId(savedServer.id) : savedServer.id;
  let credentialRef = `server_${nextServerId}_api_key_${Date.now().toString(36)}`;
  if (
    credentialRef === savedServer.credentialRef ||
    previousStaleCredentialRefs.includes(credentialRef)
  ) {
    credentialRef = `${credentialRef}_next`;
  }
  const connectedServer: ServerConfig = {
    ...savedServer,
    id: nextServerId,
    baseUrl,
    credentialRef,
    kavitaVersion: version,
    lastConnectedAt: new Date().toISOString(),
  };
  const candidates = [
    ...new Set([
      ...previousStaleCredentialRefs,
      ...(savedServer.credentialRef !== credentialRef ? [savedServer.credentialRef] : []),
    ]),
  ].filter((ref) => Boolean(ref) && ref !== credentialRef);
  await saveConnection(connectedServer, key, messages, {
    staleCredentialRefs: candidates,
    ...(connectedServer.id !== savedServer.id ? { replaceServerId: savedServer.id } : {}),
  });
  const remaining = await cleanupStaleCredentials(candidates, credentialRef);
  const persistedState = await saveStaleCredentialRefs(remaining, {
    previousRefs: candidates,
    activeCredentialRef: credentialRef,
  });
  let cleanupWarning: string | null = null;
  if (remaining.length > 0) {
    cleanupWarning = persistedState.persisted
      ? t('settings.warning.staleCredentialCleanup')
      : t('settings.warning.staleCredentialPersistFailed');
  } else if (!persistedState.persisted) {
    cleanupWarning = t('settings.warning.staleCredentialStatusPersistFailed');
  }
  return {
    server: connectedServer,
    staleCredentialRefs: persistedState.refs,
    cleanupWarning,
    cleanupPersisted: persistedState.persisted,
  };
}

export function classifyConnectionError(
  cause: unknown,
  fallbackMessage: string,
): { message: string; invalidField: InvalidConnectionField } {
  let invalidField: InvalidConnectionField = null;
  if (cause instanceof ServerUrlError) {
    invalidField = 'address';
  } else if (cause instanceof KavitaError && cause.status === 404) {
    invalidField = 'address';
  } else if (cause instanceof KavitaError && cause.kind === 'authentication') {
    invalidField = 'key';
  }

  if (cause instanceof KavitaError || cause instanceof ServerUrlError || cause instanceof Error) {
    return { message: cause.message, invalidField };
  }
  return { message: fallbackMessage, invalidField };
}
