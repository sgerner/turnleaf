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
import type { ConnectedServer, KavitaAccountIdentity, KavitaLibrary } from './types';
import { hasSameServerOrigin, ServerUrlError } from './url';
import { isInteger, isRecord } from './validation';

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
export const SERVER_IDENTITY_BINDING_PREFERENCE_KEY = 'serverIdentityBinding';
export const PENDING_SERVER_IDENTITY_GATE_PREFERENCE_KEY = 'pendingServerIdentityGate';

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

export interface ServerIdentityBinding {
  serverId: string;
  accountKey: string | null;
  libraryFingerprint: string;
  libraries: KavitaLibrary[];
  verifiedAt: string;
}

export interface PendingServerIdentityGate {
  serverId: string;
  expectedAccountKey: string | null;
  libraryFingerprint: string;
  createdAt: string;
  corrupted?: boolean;
}

export type CatalogIdentityBook = Pick<
  BookRecord,
  'libraryId' | 'seriesId' | 'chapterId' | 'title' | 'author' | 'series' | 'chapterKey'
> & {
  remoteAvailable?: boolean | undefined;
};

function normalizeIdentityText(value: string | null | undefined): string {
  return (value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function formatAccountIdentityKey(
  identity: KavitaAccountIdentity | null | undefined,
): string | null {
  if (!identity) return null;
  if (identity.userId !== null && !isInteger(identity.userId, 1)) return null;
  const username = normalizeIdentityText(identity.username);
  if (!username) return null;
  const userIdPrefix = identity.userId !== null ? String(identity.userId) : 'user';
  const oidcSuffix =
    typeof identity.oidcId === 'string' && identity.oidcId.trim()
      ? `:${identity.oidcId.trim()}`
      : '';
  return `${userIdPrefix}:${username}${oidcSuffix}`;
}

export function serializeServerIdentityBinding(binding: ServerIdentityBinding): string {
  return JSON.stringify({
    serverId: binding.serverId,
    accountKey: binding.accountKey,
    libraryFingerprint: binding.libraryFingerprint,
    libraries: binding.libraries.map((library) => ({
      id: library.id,
      name: library.name ?? null,
      type: library.type,
    })),
    verifiedAt: binding.verifiedAt,
  });
}

export function parseServerIdentityBinding(
  raw: string | undefined,
  expectedServerId?: string,
): ServerIdentityBinding | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    if (typeof parsed.serverId !== 'string' || !parsed.serverId) return null;
    if (expectedServerId !== undefined && parsed.serverId !== expectedServerId) return null;
    if (parsed.accountKey !== null && typeof parsed.accountKey !== 'string') return null;
    const accountKey =
      typeof parsed.accountKey === 'string' && parsed.accountKey.trim()
        ? parsed.accountKey.trim()
        : null;
    const libraryFingerprint =
      typeof parsed.libraryFingerprint === 'string' ? parsed.libraryFingerprint : '';
    const libraries: KavitaLibrary[] = Array.isArray(parsed.libraries)
      ? parsed.libraries.flatMap((entry) => {
          if (!isRecord(entry) || !isInteger(entry.id) || !isInteger(entry.type)) return [];
          return [
            {
              id: entry.id,
              name: typeof entry.name === 'string' ? entry.name : null,
              type: entry.type,
            },
          ];
        })
      : [];
    const verifiedAt = typeof parsed.verifiedAt === 'string' ? parsed.verifiedAt : '';
    return {
      serverId: parsed.serverId,
      accountKey,
      libraryFingerprint,
      libraries,
      verifiedAt,
    };
  } catch {
    return null;
  }
}

export function serializePendingServerIdentityGate(
  gate: Omit<PendingServerIdentityGate, 'corrupted'>,
): string {
  return JSON.stringify({
    serverId: gate.serverId,
    expectedAccountKey: gate.expectedAccountKey,
    libraryFingerprint: gate.libraryFingerprint,
    createdAt: gate.createdAt,
  });
}

export function parsePendingServerIdentityGate(
  raw: string | undefined,
  activeServerId?: string,
): PendingServerIdentityGate | null {
  if (raw === undefined || raw === '' || raw === 'null') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.serverId !== 'string' || !parsed.serverId) {
      return {
        serverId: activeServerId ?? '',
        expectedAccountKey: null,
        libraryFingerprint: '',
        createdAt: '',
        corrupted: true,
      };
    }
    if (activeServerId !== undefined && parsed.serverId !== activeServerId) {
      return null;
    }
    return {
      serverId: parsed.serverId,
      expectedAccountKey:
        typeof parsed.expectedAccountKey === 'string' && parsed.expectedAccountKey.trim()
          ? parsed.expectedAccountKey.trim()
          : null,
      libraryFingerprint:
        typeof parsed.libraryFingerprint === 'string' ? parsed.libraryFingerprint : '',
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
    };
  } catch {
    return {
      serverId: activeServerId ?? '',
      expectedAccountKey: null,
      libraryFingerprint: '',
      createdAt: '',
      corrupted: true,
    };
  }
}

export function hasPendingServerIdentityGate(
  raw: string | undefined,
  activeServerId?: string,
): boolean {
  return parsePendingServerIdentityGate(raw, activeServerId) !== null;
}

function formatLibrarySignature(library: KavitaLibrary): string {
  return `${library.id}:${library.type ?? 'unknown'}:${normalizeIdentityText(library.name)}`;
}

export function createLibraryFingerprint(bookLibraries: readonly KavitaLibrary[]): string {
  return [...bookLibraries].map(formatLibrarySignature).sort().join('|');
}

let rotationSequence = 0;

export function createRotatedServerId(previousId: string): string {
  rotationSequence = (rotationSequence + 1) % 1_000_000;
  const suffix = rotationSequence > 1 ? `_${rotationSequence.toString(36)}` : '';
  const candidate = `server_${Date.now().toString(36)}${suffix}`;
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

function hasSameChapterWorkIdentity(
  first: CatalogIdentityBook,
  second: CatalogIdentityBook,
): boolean {
  if (
    first.libraryId !== second.libraryId ||
    first.seriesId !== second.seriesId ||
    first.chapterId !== second.chapterId
  ) {
    return false;
  }
  if (
    first.chapterKey &&
    second.chapterKey &&
    normalizeIdentityText(first.chapterKey) !== normalizeIdentityText(second.chapterKey)
  ) {
    return false;
  }
  const firstAuthor = normalizeIdentityText(first.author);
  const secondAuthor = normalizeIdentityText(second.author);
  if (firstAuthor && secondAuthor && firstAuthor !== secondAuthor) {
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
  const activeExisting = existingBooks.filter((book) => book.remoteAvailable !== false);
  if (activeExisting.length === 0 || incomingBooks.length === 0) return false;
  if (activeExisting.length !== incomingBooks.length) return false;

  const incomingByChapter = new Map<string, CatalogIdentityBook>();
  for (const book of incomingBooks) {
    const key = `${book.libraryId}:${book.seriesId}:${book.chapterId}`;
    if (incomingByChapter.has(key)) return false;
    incomingByChapter.set(key, book);
  }

  for (const oldBook of existingBooks) {
    const sameChapter = incomingByChapter.get(
      `${oldBook.libraryId}:${oldBook.seriesId}:${oldBook.chapterId}`,
    );
    if (sameChapter && !hasSameChapterWorkIdentity(oldBook, sameChapter)) {
      return false;
    }
  }

  const matchedKeys = new Set<string>();
  for (const oldBook of activeExisting) {
    const key = `${oldBook.libraryId}:${oldBook.seriesId}:${oldBook.chapterId}`;
    if (matchedKeys.has(key)) return false;
    const sameChapter = incomingByChapter.get(key);
    if (!sameChapter || !hasSameChapterWorkIdentity(oldBook, sameChapter)) {
      return false;
    }
    matchedKeys.add(key);
  }

  return matchedKeys.size === incomingByChapter.size;
}

export interface ContinuityDecisionInput {
  savedServerId: string;
  previousBaseUrl: string;
  nextBaseUrl: string;
  keyChanged: boolean;
  localStateReadFailed: boolean;
  existingBooks: readonly Pick<BookRecord, 'libraryId' | 'downloadPath'>[];
  pendingSyncCount: number;
  hasLocalDownloads?: boolean;
  bookLibraries: readonly KavitaLibrary[];
  lastVerifiedLibraries?: readonly KavitaLibrary[] | null;
  previousBinding: ServerIdentityBinding | null;
  previousPendingGate: PendingServerIdentityGate | null;
  nextAccountIdentity: KavitaAccountIdentity | null;
}

export interface ContinuityDecision {
  rotateIdentity: boolean;
  requiresCatalogGate: boolean;
  nextAccountKey: string | null;
  libraryFingerprint: string;
  buildSaveOptions: (targetServerId: string) => {
    serverIdentityBinding?: string | null;
    pendingIdentityGate: string | null;
  };
}

export function evaluateServerContinuity(input: ContinuityDecisionInput): ContinuityDecision {
  const nextAccountKey = formatAccountIdentityKey(input.nextAccountIdentity);
  const libraryFingerprint = createLibraryFingerprint(input.bookLibraries);
  const sameOrigin = hasSameServerOrigin(input.previousBaseUrl, input.nextBaseUrl);
  const addressChanged = input.nextBaseUrl !== input.previousBaseUrl;
  const hasNamespaceState =
    input.existingBooks.length > 0 ||
    input.pendingSyncCount > 0 ||
    Boolean(input.hasLocalDownloads);
  const baselineLibraries =
    input.lastVerifiedLibraries && input.lastVerifiedLibraries.length > 0
      ? input.lastVerifiedLibraries
      : input.previousBinding && input.previousBinding.libraries.length > 0
        ? input.previousBinding.libraries
        : null;
  const librariesIncompatible = hasIncompatibleLibraries(
    input.existingBooks,
    input.bookLibraries,
    baselineLibraries,
  );

  const expectedAccountKey =
    input.previousPendingGate?.expectedAccountKey ?? input.previousBinding?.accountKey ?? null;

  let rotateIdentity = false;
  let requiresCatalogGate = false;

  if (
    input.localStateReadFailed ||
    input.previousPendingGate?.corrupted ||
    !sameOrigin ||
    librariesIncompatible
  ) {
    rotateIdentity = true;
  } else if (input.keyChanged) {
    const accountProven =
      input.previousPendingGate === null &&
      input.previousBinding !== null &&
      input.previousBinding.serverId === input.savedServerId &&
      input.previousBinding.accountKey !== null &&
      nextAccountKey !== null &&
      input.previousBinding.accountKey === nextAccountKey;
    if (!accountProven) {
      rotateIdentity = true;
    } else {
      requiresCatalogGate = hasNamespaceState;
    }
  } else if (addressChanged || input.previousPendingGate !== null) {
    if (hasNamespaceState || input.previousPendingGate !== null) {
      const accountProven =
        expectedAccountKey !== null &&
        nextAccountKey !== null &&
        expectedAccountKey === nextAccountKey;
      if (!accountProven) {
        rotateIdentity = true;
      } else {
        requiresCatalogGate = true;
      }
    } else if (
      (expectedAccountKey !== null && nextAccountKey !== expectedAccountKey) ||
      nextAccountKey === null
    ) {
      rotateIdentity = true;
    }
  } else if (
    hasNamespaceState
      ? expectedAccountKey === null ||
        nextAccountKey === null ||
        expectedAccountKey !== nextAccountKey
      : expectedAccountKey !== null && nextAccountKey !== expectedAccountKey
  ) {
    rotateIdentity = true;
  }

  return {
    rotateIdentity,
    requiresCatalogGate,
    nextAccountKey,
    libraryFingerprint,
    buildSaveOptions: (targetServerId: string) => {
      const now = new Date().toISOString();
      if (rotateIdentity) {
        return {
          serverIdentityBinding: serializeServerIdentityBinding({
            serverId: targetServerId,
            accountKey: nextAccountKey,
            libraryFingerprint,
            libraries: [...input.bookLibraries],
            verifiedAt: now,
          }),
          pendingIdentityGate: null,
        };
      }
      if (requiresCatalogGate) {
        return {
          pendingIdentityGate: serializePendingServerIdentityGate({
            serverId: targetServerId,
            expectedAccountKey:
              input.previousPendingGate?.expectedAccountKey ??
              input.previousBinding?.accountKey ??
              nextAccountKey,
            libraryFingerprint,
            createdAt: now,
          }),
        };
      }
      return {
        serverIdentityBinding: serializeServerIdentityBinding({
          serverId: targetServerId,
          accountKey: nextAccountKey ?? input.previousBinding?.accountKey ?? null,
          libraryFingerprint,
          libraries: [...input.bookLibraries],
          verifiedAt: now,
        }),
        pendingIdentityGate: null,
      };
    },
  };
}

export async function probeKavitaAccountIdentity(
  baseUrl: string,
  key: string,
  signal?: AbortSignal,
  beforeNativeRequest?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined,
): Promise<KavitaAccountIdentity | null> {
  const client = new KavitaClient(baseUrl, key, beforeNativeRequest) as Partial<
    Pick<KavitaClient, 'getAccountIdentity'>
  >;
  if (typeof client.getAccountIdentity !== 'function') return null;
  return await client.getAccountIdentity(signal);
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
  beforeNativeRequest?: ((signal?: AbortSignal) => Promise<boolean> | boolean) | undefined,
): Promise<ConnectedServer> {
  let result: ConnectedServer;
  try {
    result = await new KavitaClient(baseUrl, key, beforeNativeRequest).testConnection(signal);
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
    identitySaveOptions?: (targetServerId: string) => {
      serverIdentityBinding?: string | null;
      pendingIdentityGate?: string | null;
    };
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
  const identityOptions = options.identitySaveOptions?.(connectedServer.id);
  await saveConnection(connectedServer, key, messages, {
    staleCredentialRefs: candidates,
    ...(connectedServer.id !== savedServer.id ? { replaceServerId: savedServer.id } : {}),
    ...(identityOptions?.serverIdentityBinding !== undefined
      ? { serverIdentityBinding: identityOptions.serverIdentityBinding }
      : {}),
    ...(identityOptions?.pendingIdentityGate !== undefined
      ? { pendingIdentityGate: identityOptions.pendingIdentityGate }
      : {}),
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
