import {
  saveServer,
  setPreference,
  type BookRecord,
  type SaveServerOptions,
  type ServerConfig,
} from '../database/database';
import { recordDiagnostic } from '../diagnostics/log';
import { isServerBookDownloadPath } from '../downloads/book-paths';
import type * as NativeDownloadModule from '../downloads/native-download';
import { en, type MessageKey } from '../i18n/en';
import { t } from '../i18n/index.svelte';
import { removeApiKey, saveApiKey } from '../native/credentials';
import { KavitaClient, KavitaError } from './client';
import type { ConnectedServer, KavitaAccountIdentity, KavitaLibrary } from './types';
import { hasSameServerOrigin, ServerUrlError } from './url';
import { isInteger, isRecord } from './validation';

export function serverUrlErrorMessageKey(error: ServerUrlError): MessageKey {
  switch (error.reason) {
    case 'empty':
      return 'onboarding.error.emptyServerUrl';
    case 'credentials-or-query':
      return 'onboarding.error.serverUrlCredentialsOrQuery';
    case 'protocol':
    case 'invalid':
      return 'onboarding.error.invalidServerUrl';
  }
}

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
export const PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY = 'pendingCleanupJournal';

export const STALE_CREDENTIAL_CLEANUP_WARNING = en['settings.warning.staleCredentialCleanup'];

export const STALE_CREDENTIAL_PERSIST_FAILED_WARNING =
  en['settings.warning.staleCredentialPersistFailed'];

export const STALE_CREDENTIAL_RETRY_FAILED_WARNING =
  en['settings.warning.staleCredentialRetryFailed'];

export const STALE_CREDENTIAL_RETRY_PERSIST_FAILED_WARNING =
  en['settings.warning.staleCredentialRetryPersistFailed'];

export const STALE_CREDENTIAL_STATUS_PERSIST_FAILED_WARNING =
  en['settings.warning.staleCredentialStatusPersistFailed'];

export interface PendingNamespaceCleanupEntry {
  serverId: string;
  trackedPaths: string[];
}

export interface PendingCleanupJournal {
  credentialRefs: string[];
  rotatedNamespaces: PendingNamespaceCleanupEntry[];
}

export interface RotateServerConnectionResult {
  server: ServerConfig;
  staleCredentialRefs: string[];
  pendingCleanupJournal: PendingCleanupJournal;
  cleanupWarning: string | null;
  cleanupPersisted: boolean;
}

export interface ServerIdentityBinding {
  serverId: string;
  accountKey: string | null;
  libraryFingerprint: string;
  libraries: KavitaLibrary[];
  verifiedAt: string;
  corrupted?: boolean;
}

export type PendingIdentityGateReason =
  'verify-continuity' | 'verify-catalog' | 'recover-binding' | 'unbound-legacy' | 'corrupted-state';

export interface PendingServerIdentityGate {
  serverId: string;
  expectedAccountKey: string | null;
  libraryFingerprint: string;
  createdAt: string;
  reason?: PendingIdentityGateReason;
  corrupted?: boolean;
}

import {
  hasSameChapterWorkIdentity,
  hasSameWorkIdentity,
  normalizeWorkIdentityText,
  type CatalogWorkIdentityBook,
} from './work-identity';

export { hasSameChapterWorkIdentity, hasSameWorkIdentity };

export type CatalogIdentityBook = CatalogWorkIdentityBook;

const normalizeIdentityText = normalizeWorkIdentityText;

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

function formatLibrarySignature(library: KavitaLibrary): string {
  return `${library.id}:${library.type ?? 'unknown'}:${normalizeIdentityText(library.name)}`;
}

export function createLibraryFingerprint(bookLibraries: readonly KavitaLibrary[]): string {
  return [...bookLibraries].map(formatLibrarySignature).sort().join('|');
}

export function serializeServerIdentityBinding(
  binding: Omit<ServerIdentityBinding, 'corrupted'>,
): string {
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

function createCorruptedBinding(expectedServerId?: string): ServerIdentityBinding {
  return {
    serverId: expectedServerId ?? '',
    accountKey: null,
    libraryFingerprint: '',
    libraries: [],
    verifiedAt: '',
    corrupted: true,
  };
}

export function parseServerIdentityBinding(
  raw: string | undefined,
  expectedServerId?: string,
): ServerIdentityBinding | null {
  if (raw === undefined) return null;
  if (raw === '' || raw === 'null') return createCorruptedBinding(expectedServerId);
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return createCorruptedBinding(expectedServerId);
    if (typeof parsed.serverId !== 'string' || !parsed.serverId.trim()) {
      return createCorruptedBinding(expectedServerId);
    }
    if (expectedServerId !== undefined && parsed.serverId !== expectedServerId) {
      return createCorruptedBinding(expectedServerId);
    }
    if (!('accountKey' in parsed)) return createCorruptedBinding(expectedServerId);
    let accountKey: string | null = null;
    if (parsed.accountKey !== null) {
      if (typeof parsed.accountKey !== 'string' || !parsed.accountKey.trim()) {
        return createCorruptedBinding(expectedServerId);
      }
      accountKey = parsed.accountKey.trim();
    }
    if (typeof parsed.libraryFingerprint !== 'string') {
      return createCorruptedBinding(expectedServerId);
    }
    if (!Array.isArray(parsed.libraries)) {
      return createCorruptedBinding(expectedServerId);
    }
    const libraries: KavitaLibrary[] = [];
    for (const entry of parsed.libraries) {
      if (
        !isRecord(entry) ||
        !isInteger(entry.id) ||
        !isInteger(entry.type) ||
        (entry.name !== null && entry.name !== undefined && typeof entry.name !== 'string')
      ) {
        return createCorruptedBinding(expectedServerId);
      }
      libraries.push({
        id: entry.id,
        name: typeof entry.name === 'string' ? entry.name : null,
        type: entry.type,
      });
    }
    if (createLibraryFingerprint(libraries) !== parsed.libraryFingerprint) {
      return createCorruptedBinding(expectedServerId);
    }
    if (typeof parsed.verifiedAt !== 'string' || !parsed.verifiedAt.trim()) {
      return createCorruptedBinding(expectedServerId);
    }
    return {
      serverId: parsed.serverId,
      accountKey,
      libraryFingerprint: parsed.libraryFingerprint,
      libraries,
      verifiedAt: parsed.verifiedAt,
    };
  } catch {
    return createCorruptedBinding(expectedServerId);
  }
}

export function serializePendingServerIdentityGate(
  gate: Omit<PendingServerIdentityGate, 'corrupted'>,
): string {
  const reason: PendingIdentityGateReason = gate.reason ?? 'verify-continuity';
  return JSON.stringify({
    serverId: gate.serverId,
    expectedAccountKey: gate.expectedAccountKey,
    libraryFingerprint: gate.libraryFingerprint,
    createdAt: gate.createdAt,
    ...(reason !== 'verify-continuity' ? { reason } : {}),
  });
}

function createCorruptedGate(activeServerId?: string): PendingServerIdentityGate {
  return {
    serverId: activeServerId ?? '',
    expectedAccountKey: null,
    libraryFingerprint: '',
    createdAt: '',
    reason: 'corrupted-state',
    corrupted: true,
  };
}

function isPendingIdentityGateReason(value: unknown): value is PendingIdentityGateReason {
  return (
    value === 'verify-continuity' ||
    value === 'verify-catalog' ||
    value === 'recover-binding' ||
    value === 'unbound-legacy' ||
    value === 'corrupted-state'
  );
}

export function parsePendingServerIdentityGate(
  raw: string | undefined,
  activeServerId?: string,
): PendingServerIdentityGate | null {
  if (raw === undefined) return null;
  if (raw === '' || raw === 'null') return createCorruptedGate(activeServerId);
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.serverId !== 'string' || !parsed.serverId.trim()) {
      return createCorruptedGate(activeServerId);
    }
    if (activeServerId !== undefined && parsed.serverId !== activeServerId) {
      return createCorruptedGate(activeServerId);
    }
    if (
      !('expectedAccountKey' in parsed) ||
      typeof parsed.libraryFingerprint !== 'string' ||
      !parsed.libraryFingerprint.trim() ||
      (parsed.libraryFingerprint.startsWith(STRUCTURAL_FP_PREFIX) &&
        !parseStructuralLibraryFingerprint(parsed.libraryFingerprint)) ||
      typeof parsed.createdAt !== 'string' ||
      !parsed.createdAt.trim()
    ) {
      return createCorruptedGate(activeServerId);
    }
    const reason: PendingIdentityGateReason =
      parsed.reason === undefined
        ? 'verify-continuity'
        : isPendingIdentityGateReason(parsed.reason)
          ? parsed.reason
          : 'corrupted-state';
    if (parsed.reason !== undefined && !isPendingIdentityGateReason(parsed.reason)) {
      return createCorruptedGate(activeServerId);
    }
    if (reason === 'verify-continuity') {
      if (typeof parsed.expectedAccountKey !== 'string' || !parsed.expectedAccountKey.trim()) {
        return createCorruptedGate(activeServerId);
      }
      return {
        serverId: parsed.serverId,
        expectedAccountKey: parsed.expectedAccountKey.trim(),
        libraryFingerprint: parsed.libraryFingerprint,
        createdAt: parsed.createdAt,
        reason,
      };
    }
    if (reason === 'verify-catalog') {
      if (
        parsed.expectedAccountKey !== null &&
        (typeof parsed.expectedAccountKey !== 'string' || !parsed.expectedAccountKey.trim())
      ) {
        return createCorruptedGate(activeServerId);
      }
      return {
        serverId: parsed.serverId,
        expectedAccountKey:
          typeof parsed.expectedAccountKey === 'string' ? parsed.expectedAccountKey.trim() : null,
        libraryFingerprint: parsed.libraryFingerprint,
        createdAt: parsed.createdAt,
        reason,
      };
    }
    if (parsed.expectedAccountKey !== null) {
      return createCorruptedGate(activeServerId);
    }
    return {
      serverId: parsed.serverId,
      expectedAccountKey: null,
      libraryFingerprint: parsed.libraryFingerprint,
      createdAt: parsed.createdAt,
      reason,
      ...(reason === 'corrupted-state' ? { corrupted: true } : {}),
    };
  } catch {
    return createCorruptedGate(activeServerId);
  }
}

export function hasPendingServerIdentityGate(
  raw: string | undefined,
  activeServerId?: string,
  bindingRaw?: string | undefined,
): boolean {
  if (parsePendingServerIdentityGate(raw, activeServerId) !== null) {
    return true;
  }
  const binding = parseServerIdentityBinding(bindingRaw, activeServerId);
  return Boolean(binding?.corrupted);
}

let rotationSequence = 0;

export function createRotatedServerId(previousId: string): string {
  rotationSequence = (rotationSequence + 1) % 1_000_000;
  const suffix = rotationSequence > 1 ? `_${rotationSequence.toString(36)}` : '';
  const candidate = `server_${Date.now().toString(36)}${suffix}`;
  return candidate === previousId ? `${candidate}_next` : candidate;
}

function formatLibraryTypeKey(type: KavitaLibrary['type']): string {
  return String(type ?? 'unknown');
}

function hasIncompatibleLibraryTypes(
  bookLibraries: readonly KavitaLibrary[],
  previousById: ReadonlyMap<number, string>,
): boolean {
  let sharedCount = 0;
  for (const library of bookLibraries) {
    const previousType = previousById.get(library.id);
    if (previousType === undefined) continue;
    if (previousType !== formatLibraryTypeKey(library.type)) return true;
    sharedCount += 1;
  }
  return sharedCount === 0;
}

const STRUCTURAL_FP_PREFIX = 'v2:';

export function createStructuralLibraryFingerprint(
  bookLibraries: readonly KavitaLibrary[],
): string {
  if (!bookLibraries.length) return '';
  const entries = bookLibraries
    .map((lib) => [lib.id, lib.type ?? null] as const)
    .sort((a, b) => a[0] - b[0] || (a[1] ?? -1) - (b[1] ?? -1));
  return STRUCTURAL_FP_PREFIX + JSON.stringify(entries);
}

function parseStructuralLibraryFingerprint(fingerprint: string): Map<number, string> | null {
  if (!fingerprint.startsWith(STRUCTURAL_FP_PREFIX)) return null;
  try {
    const parsed: unknown = JSON.parse(fingerprint.slice(STRUCTURAL_FP_PREFIX.length));
    if (!Array.isArray(parsed) || !parsed.length) return null;
    const byId = new Map<number, string>();
    for (const entry of parsed) {
      if (!Array.isArray(entry) || entry.length !== 2) return null;
      const [id, type] = entry as [unknown, unknown];
      if (!isInteger(id) || (type !== null && !isInteger(type))) return null;
      const typeKey = formatLibraryTypeKey(type as KavitaLibrary['type']);
      const prev = byId.get(id);
      if (prev !== undefined && prev !== typeKey) return null;
      byId.set(id, typeKey);
    }
    return byId;
  } catch {
    return null;
  }
}

export function hasIncompatibleLibraryFingerprint(
  bookLibraries: readonly KavitaLibrary[],
  previousFingerprint: string,
): boolean {
  if (previousFingerprint.startsWith(STRUCTURAL_FP_PREFIX)) {
    const prev = parseStructuralLibraryFingerprint(previousFingerprint);
    return !prev || hasIncompatibleLibraryTypes(bookLibraries, prev);
  }
  return createLibraryFingerprint(bookLibraries) !== previousFingerprint;
}

export function hasOnlyLibraryRenamesOrAdditions(
  previousLibraries: readonly KavitaLibrary[],
  nextLibraries: readonly KavitaLibrary[],
): boolean {
  if (previousLibraries.length === 0 || nextLibraries.length === 0) return false;
  const nextById = new Map<number, string>();
  for (const library of nextLibraries) {
    const typeKey = formatLibraryTypeKey(library.type);
    const existingType = nextById.get(library.id);
    if (existingType !== undefined && existingType !== typeKey) return false;
    nextById.set(library.id, typeKey);
  }
  return previousLibraries.every(
    (library) => nextById.get(library.id) === formatLibraryTypeKey(library.type),
  );
}

export function hasIncompatibleLibraries(
  existingBooks: readonly Pick<BookRecord, 'libraryId'>[],
  bookLibraries: readonly KavitaLibrary[],
  previousLibraries?: readonly KavitaLibrary[] | null,
): boolean {
  if (previousLibraries && previousLibraries.length > 0) {
    const previousById = new Map(
      previousLibraries.map((library) => [library.id, formatLibraryTypeKey(library.type)]),
    );
    if (hasIncompatibleLibraryTypes(bookLibraries, previousById)) return true;
  }
  if (existingBooks.length > 0) {
    const nextIds = new Set(bookLibraries.map((library) => library.id));
    if (existingBooks.every((book) => !nextIds.has(book.libraryId))) {
      return true;
    }
  }
  return false;
}

interface IndexedIncomingCatalog {
  byFile: Map<string, CatalogIdentityBook>;
  byChapter: Map<string, CatalogIdentityBook[]>;
}

function indexIncomingCatalogBooks(
  incomingBooks: readonly CatalogIdentityBook[],
): IndexedIncomingCatalog | null {
  const byFile = new Map<string, CatalogIdentityBook>();
  const byChapter = new Map<string, CatalogIdentityBook[]>();
  for (const book of incomingBooks) {
    const chapterKey = `${book.libraryId}:${book.seriesId}:${book.chapterId}`;
    const chapterGroup = byChapter.get(chapterKey);
    if (chapterGroup) {
      chapterGroup.push(book);
    } else {
      byChapter.set(chapterKey, [book]);
    }
    if (book.fileId != null) {
      const fileKey = `${chapterKey}:${book.fileId}`;
      if (byFile.has(fileKey)) return null;
      byFile.set(fileKey, book);
    }
  }
  for (const group of byChapter.values()) {
    if (group.length > 1 && group.some((book) => book.fileId == null)) {
      return null;
    }
  }
  return { byFile, byChapter };
}

export function remapBookIdForServer(
  item: Pick<
    BookRecord,
    'id' | 'serverId' | 'seriesId' | 'chapterId' | 'fileId' | 'multiFileChapter'
  >,
  nextServerId: string,
): string {
  const singleFilePrefix = `${item.serverId}:${item.seriesId}:${item.chapterId}`;
  const hasFileIdSuffix =
    item.fileId != null &&
    (item.id === `${singleFilePrefix}:${item.fileId}` ||
      (item.multiFileChapter === true && item.id !== singleFilePrefix));
  return hasFileIdSuffix
    ? `${nextServerId}:${item.seriesId}:${item.chapterId}:${item.fileId}`
    : `${nextServerId}:${item.seriesId}:${item.chapterId}`;
}

export function hasConflictingSavedChapters(
  existingBooks: readonly CatalogIdentityBook[],
  incomingBooks: readonly CatalogIdentityBook[],
): boolean {
  if (existingBooks.length === 0 || incomingBooks.length === 0) return false;
  const indexed = indexIncomingCatalogBooks(incomingBooks);
  if (!indexed) return true;

  const existingByChapter = new Map<string, CatalogIdentityBook[]>();
  const seenExistingFiles = new Set<string>();
  for (const oldBook of existingBooks) {
    const chapterKey = `${oldBook.libraryId}:${oldBook.seriesId}:${oldBook.chapterId}`;
    const existingGroup = existingByChapter.get(chapterKey);
    if (existingGroup) {
      existingGroup.push(oldBook);
    } else {
      existingByChapter.set(chapterKey, [oldBook]);
    }
    if (oldBook.fileId != null) {
      const fileKey = `${chapterKey}:${oldBook.fileId}`;
      if (seenExistingFiles.has(fileKey)) return true;
      seenExistingFiles.add(fileKey);
    }
  }
  for (const [chapterKey, existingGroup] of existingByChapter) {
    if (
      indexed.byChapter.has(chapterKey) &&
      existingGroup.length > 1 &&
      existingGroup.some((book) => book.fileId == null)
    ) {
      return true;
    }
  }

  for (const oldBook of existingBooks) {
    const chapterKey = `${oldBook.libraryId}:${oldBook.seriesId}:${oldBook.chapterId}`;
    const chapterGroup = indexed.byChapter.get(chapterKey);
    if (!chapterGroup) continue;
    if (oldBook.fileId != null) {
      const sameFile = indexed.byFile.get(`${chapterKey}:${oldBook.fileId}`);
      if (sameFile) {
        if (!hasSameChapterWorkIdentity(oldBook, sameFile)) return true;
        continue;
      }
      if (chapterGroup.length === 1 && chapterGroup[0]!.fileId == null) {
        if (!hasSameChapterWorkIdentity(oldBook, chapterGroup[0]!)) return true;
        continue;
      }
      if (!chapterGroup.some((candidate) => hasSameChapterWorkIdentity(oldBook, candidate))) {
        return true;
      }
      continue;
    }
    if (chapterGroup.length === 1) {
      if (!hasSameChapterWorkIdentity(oldBook, chapterGroup[0]!)) return true;
      continue;
    }
    if (!chapterGroup.some((candidate) => hasSameChapterWorkIdentity(oldBook, candidate))) {
      return true;
    }
  }

  return false;
}

export function doesCatalogMatchSavedServer(
  existingBooks: readonly CatalogIdentityBook[],
  incomingBooks: readonly CatalogIdentityBook[],
  options?: { verifiedSameAccount?: boolean | undefined },
): boolean {
  if (options?.verifiedSameAccount) {
    return !hasConflictingSavedChapters(existingBooks, incomingBooks);
  }
  const activeExisting = existingBooks.filter((book) => book.remoteAvailable !== false);
  if (activeExisting.length === 0 || incomingBooks.length === 0) return false;
  if (activeExisting.length !== incomingBooks.length) return false;
  if (hasConflictingSavedChapters(existingBooks, incomingBooks)) return false;

  const indexed = indexIncomingCatalogBooks(incomingBooks);
  if (!indexed) return false;

  const matchedSlots = new Set<string>();
  for (const oldBook of activeExisting) {
    const chapterKey = `${oldBook.libraryId}:${oldBook.seriesId}:${oldBook.chapterId}`;
    const chapterGroup = indexed.byChapter.get(chapterKey);
    if (!chapterGroup) return false;

    let matchedIncoming: CatalogIdentityBook | undefined;
    let slotKey: string;
    if (oldBook.fileId != null) {
      const exactFile = indexed.byFile.get(`${chapterKey}:${oldBook.fileId}`);
      if (exactFile) {
        matchedIncoming = exactFile;
        slotKey = `${chapterKey}:${oldBook.fileId}`;
      } else if (chapterGroup.length === 1 && chapterGroup[0]!.fileId == null) {
        matchedIncoming = chapterGroup[0]!;
        slotKey = chapterKey;
      } else {
        return false;
      }
    } else if (chapterGroup.length === 1) {
      const onlyIncoming = chapterGroup[0]!;
      matchedIncoming = onlyIncoming;
      slotKey = onlyIncoming.fileId != null ? `${chapterKey}:${onlyIncoming.fileId}` : chapterKey;
    } else {
      return false;
    }

    if (matchedSlots.has(slotKey) || !hasSameChapterWorkIdentity(oldBook, matchedIncoming)) {
      return false;
    }
    matchedSlots.add(slotKey);
  }

  return matchedSlots.size === incomingBooks.length;
}

export interface ContinuityDecisionInput {
  savedServerId: string;
  previousBaseUrl: string;
  nextBaseUrl: string;
  keyChanged: boolean;
  localStateReadFailed: boolean;
  preferencesReadFailed?: boolean;
  existingBooks: readonly Pick<BookRecord, 'libraryId' | 'downloadPath'>[];
  pendingSyncCount: number;
  hasLocalDownloads?: boolean;
  bookLibraries: readonly KavitaLibrary[];
  lastVerifiedLibraries?: readonly KavitaLibrary[] | null;
  previousBinding: ServerIdentityBinding | null;
  previousPendingGate: PendingServerIdentityGate | null;
  nextAccountIdentity: KavitaAccountIdentity | null;
}

export function formatServerOrigin(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return baseUrl.trim();
  }
}

export type ContinuityConfirmationKind = 'keep-or-reset' | 'reset' | null;

export type ContinuityReason =
  | 'verified'
  | 'cross-origin-verified'
  | 'different-account'
  | 'incompatible-libraries'
  | 'unverified-account'
  | 'unbound-legacy'
  | 'corrupted-state'
  | 'local-read-failed';

export interface ContinuitySaveOptions {
  serverIdentityBinding?: string | null;
  pendingIdentityGate: string | null;
}

export interface ContinuityDecision {
  confirmation: ContinuityConfirmationKind;
  reason: ContinuityReason;
  rotateIdentity: boolean;
  requiresCatalogGate: boolean;
  nextAccountKey: string | null;
  libraryFingerprint: string;
  buildSaveOptions: (targetServerId: string) => ContinuitySaveOptions;
  buildKeepSaveOptions: (targetServerId: string) => ContinuitySaveOptions;
  buildResetSaveOptions: (targetServerId: string) => ContinuitySaveOptions;
}

export function evaluateServerContinuity(input: ContinuityDecisionInput): ContinuityDecision {
  const nextAccountKey = formatAccountIdentityKey(input.nextAccountIdentity);
  const libraryFingerprint = createLibraryFingerprint(input.bookLibraries);
  const pendingLibraryFingerprint = createStructuralLibraryFingerprint(input.bookLibraries);
  const gateCorrupted = Boolean(input.previousPendingGate?.corrupted);
  const bindingCorrupted = Boolean(input.previousBinding?.corrupted);
  const corruptedState =
    gateCorrupted || bindingCorrupted || input.previousPendingGate?.reason === 'corrupted-state';
  const preferencesReadFailed = Boolean(input.preferencesReadFailed);
  const localReadFailed = input.localStateReadFailed || preferencesReadFailed;
  const baselineLibraries =
    input.lastVerifiedLibraries && input.lastVerifiedLibraries.length > 0
      ? input.lastVerifiedLibraries
      : !bindingCorrupted && input.previousBinding && input.previousBinding.libraries.length > 0
        ? input.previousBinding.libraries
        : null;
  const librariesIncompatible =
    !input.localStateReadFailed &&
    (hasIncompatibleLibraries(input.existingBooks, input.bookLibraries, baselineLibraries) ||
      (input.existingBooks.length === 0 &&
        (!baselineLibraries || baselineLibraries.length === 0) &&
        !gateCorrupted &&
        Boolean(input.previousPendingGate?.libraryFingerprint) &&
        hasIncompatibleLibraryFingerprint(
          input.bookLibraries,
          input.previousPendingGate!.libraryFingerprint,
        )));

  const expectedAccountKey =
    !gateCorrupted && !bindingCorrupted
      ? input.previousPendingGate
        ? input.previousPendingGate.reason === 'unbound-legacy'
          ? null
          : input.previousPendingGate.reason === 'recover-binding'
            ? (input.previousBinding?.accountKey ?? null)
            : input.previousPendingGate.expectedAccountKey
        : (input.previousBinding?.accountKey ?? null)
      : null;

  const provenAccountMismatch =
    !localReadFailed &&
    !corruptedState &&
    expectedAccountKey !== null &&
    nextAccountKey !== null &&
    expectedAccountKey !== nextAccountKey;

  const sameAccountIdentity =
    !localReadFailed &&
    !corruptedState &&
    !librariesIncompatible &&
    expectedAccountKey !== null &&
    nextAccountKey !== null &&
    expectedAccountKey === nextAccountKey;

  const verifiedSameAccount =
    hasSameServerOrigin(input.previousBaseUrl, input.nextBaseUrl) && sameAccountIdentity;

  const hasLocalData =
    input.existingBooks.length > 0 ||
    input.pendingSyncCount > 0 ||
    Boolean(input.hasLocalDownloads);

  let confirmation: ContinuityConfirmationKind;
  let reason: ContinuityReason;
  let rotateIdentity = false;
  let requiresCatalogGate = false;

  if (provenAccountMismatch || librariesIncompatible) {
    confirmation = 'reset';
    reason = provenAccountMismatch ? 'different-account' : 'incompatible-libraries';
    rotateIdentity = true;
    requiresCatalogGate = false;
  } else if (verifiedSameAccount) {
    confirmation = null;
    reason = 'verified';
    rotateIdentity = false;
    requiresCatalogGate = false;
  } else if (localReadFailed) {
    confirmation = null;
    reason = 'local-read-failed';
    rotateIdentity = false;
    requiresCatalogGate = true;
  } else if (
    !corruptedState &&
    input.previousPendingGate === null &&
    input.previousBinding === null &&
    !hasLocalData
  ) {
    confirmation = null;
    reason = 'verified';
    rotateIdentity = false;
    requiresCatalogGate = false;
  } else {
    confirmation = 'keep-or-reset';
    reason = corruptedState
      ? 'corrupted-state'
      : sameAccountIdentity
        ? 'cross-origin-verified'
        : input.previousBinding === null && input.previousPendingGate === null
          ? 'unbound-legacy'
          : 'unverified-account';
    rotateIdentity = false;
    requiresCatalogGate = true;
  }

  const buildKeepSaveOptions = (targetServerId: string): ContinuitySaveOptions => {
    const now = new Date().toISOString();
    const confirmedAccountKey =
      nextAccountKey ?? (!bindingCorrupted ? (input.previousBinding?.accountKey ?? null) : null);
    if (requiresCatalogGate) {
      return {
        ...(bindingCorrupted ? { serverIdentityBinding: null } : {}),
        pendingIdentityGate: serializePendingServerIdentityGate({
          serverId: targetServerId,
          expectedAccountKey: confirmedAccountKey,
          libraryFingerprint: pendingLibraryFingerprint,
          createdAt: now,
          reason: 'verify-catalog',
        }),
      };
    }
    return {
      serverIdentityBinding: serializeServerIdentityBinding({
        serverId: targetServerId,
        accountKey: confirmedAccountKey,
        libraryFingerprint,
        libraries: [...input.bookLibraries],
        verifiedAt: now,
      }),
      pendingIdentityGate: null,
    };
  };

  const buildResetSaveOptions = (targetServerId: string): ContinuitySaveOptions => {
    const now = new Date().toISOString();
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
  };

  return {
    confirmation,
    reason,
    rotateIdentity,
    requiresCatalogGate,
    nextAccountKey,
    libraryFingerprint,
    buildKeepSaveOptions,
    buildResetSaveOptions,
    buildSaveOptions: (targetServerId: string) => {
      if (rotateIdentity) {
        return buildResetSaveOptions(targetServerId);
      }
      if (requiresCatalogGate) {
        const now = new Date().toISOString();
        const recoverBinding =
          preferencesReadFailed || input.previousPendingGate?.reason === 'recover-binding';
        const gateAccountKey =
          corruptedState || recoverBinding
            ? null
            : (expectedAccountKey ??
              (input.previousPendingGate === null && !input.keyChanged ? nextAccountKey : null));
        const gateReason: PendingIdentityGateReason = corruptedState
          ? 'corrupted-state'
          : recoverBinding
            ? 'recover-binding'
            : gateAccountKey !== null
              ? 'verify-continuity'
              : 'unbound-legacy';
        return {
          pendingIdentityGate: serializePendingServerIdentityGate({
            serverId: targetServerId,
            expectedAccountKey: gateAccountKey,
            libraryFingerprint: pendingLibraryFingerprint,
            createdAt: now,
            reason: gateReason,
          }),
        };
      }
      return buildKeepSaveOptions(targetServerId);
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

export function createEmptyPendingCleanupJournal(): PendingCleanupJournal {
  return {
    credentialRefs: [],
    rotatedNamespaces: [],
  };
}

export function normalizePendingCleanupJournal(
  journal: Partial<PendingCleanupJournal> | null | undefined,
  options: {
    activeServerId?: string;
    activeCredentialRef?: string;
  } = {},
): PendingCleanupJournal {
  if (!journal) return createEmptyPendingCleanupJournal();
  const credentialRefs = [
    ...new Set(
      (journal.credentialRefs ?? []).filter(
        (ref): ref is string =>
          typeof ref === 'string' && Boolean(ref.trim()) && ref !== options.activeCredentialRef,
      ),
    ),
  ];
  const namespacesById = new Map<string, Set<string>>();
  for (const entry of journal.rotatedNamespaces ?? []) {
    if (!entry || typeof entry.serverId !== 'string' || !entry.serverId.trim()) continue;
    const serverId = entry.serverId.trim();
    if (options.activeServerId !== undefined && serverId === options.activeServerId) continue;
    let pathSet = namespacesById.get(serverId);
    if (!pathSet) {
      pathSet = new Set<string>();
      namespacesById.set(serverId, pathSet);
    }
    for (const rawPath of entry.trackedPaths ?? []) {
      if (typeof rawPath !== 'string' || !rawPath) continue;
      if (!isServerBookDownloadPath(rawPath, serverId)) continue;
      pathSet.add(rawPath);
    }
  }
  const rotatedNamespaces: PendingNamespaceCleanupEntry[] = [];
  for (const [serverId, paths] of namespacesById) {
    rotatedNamespaces.push({
      serverId,
      trackedPaths: [...paths],
    });
  }
  return {
    credentialRefs,
    rotatedNamespaces,
  };
}

export function hasPendingCleanupWork(journal: PendingCleanupJournal | null | undefined): boolean {
  if (!journal) return false;
  return journal.credentialRefs.length > 0 || journal.rotatedNamespaces.length > 0;
}

export function serializePendingCleanupJournal(journal: PendingCleanupJournal): string {
  const normalized = normalizePendingCleanupJournal(journal);
  return JSON.stringify(normalized);
}

export function parsePendingCleanupJournal(
  raw: string | undefined,
  options: {
    activeServerId?: string;
    activeCredentialRef?: string;
  } = {},
): PendingCleanupJournal {
  if (!raw) return createEmptyPendingCleanupJournal();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return createEmptyPendingCleanupJournal();
    const credentialRefs = Array.isArray(parsed.credentialRefs)
      ? parsed.credentialRefs.filter((item): item is string => typeof item === 'string')
      : [];
    const rotatedNamespaces: PendingNamespaceCleanupEntry[] = Array.isArray(
      parsed.rotatedNamespaces,
    )
      ? parsed.rotatedNamespaces.flatMap((entry) => {
          if (!isRecord(entry) || typeof entry.serverId !== 'string') return [];
          const trackedPaths = Array.isArray(entry.trackedPaths)
            ? entry.trackedPaths.filter((path): path is string => typeof path === 'string')
            : [];
          return [{ serverId: entry.serverId, trackedPaths }];
        })
      : [];
    return normalizePendingCleanupJournal({ credentialRefs, rotatedNamespaces }, options);
  } catch {
    return createEmptyPendingCleanupJournal();
  }
}

export async function savePendingCleanupJournal(
  journal: PendingCleanupJournal,
  options: {
    previousJournal?: PendingCleanupJournal;
    activeServerId?: string;
    activeCredentialRef?: string;
  } = {},
): Promise<{ journal: PendingCleanupJournal; persisted: boolean }> {
  const normalizedNext = normalizePendingCleanupJournal(journal, {
    ...(options.activeServerId !== undefined ? { activeServerId: options.activeServerId } : {}),
    ...(options.activeCredentialRef !== undefined
      ? { activeCredentialRef: options.activeCredentialRef }
      : {}),
  });
  const normalizedPrevious = normalizePendingCleanupJournal(options.previousJournal, {
    ...(options.activeServerId !== undefined ? { activeServerId: options.activeServerId } : {}),
    ...(options.activeCredentialRef !== undefined
      ? { activeCredentialRef: options.activeCredentialRef }
      : {}),
  });
  if (!hasPendingCleanupWork(normalizedNext) && !hasPendingCleanupWork(normalizedPrevious)) {
    return { journal: normalizedNext, persisted: true };
  }
  try {
    await setPreference(
      PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
      serializePendingCleanupJournal(normalizedNext),
    );
    return { journal: normalizedNext, persisted: true };
  } catch {
    recordDiagnostic({
      category: 'startup',
      endpoint: 'local/database',
      detail: 'cleanup-journal-persist-failed',
    });
    return {
      journal: hasPendingCleanupWork(normalizedNext) ? normalizedNext : normalizedPrevious,
      persisted: false,
    };
  }
}

export async function cleanupPendingNamespaceFiles(
  entries: readonly PendingNamespaceCleanupEntry[],
  activeServerId?: string,
  runners: {
    clearCoverCache?: (serverId?: string) => Promise<void>;
    clearDownloadedBooks?: (options?: {
      serverId?: string;
      trackedPaths?: readonly string[];
    }) => Promise<void>;
  } = {},
): Promise<PendingNamespaceCleanupEntry[]> {
  const normalized = normalizePendingCleanupJournal(
    { credentialRefs: [], rotatedNamespaces: [...entries] },
    activeServerId !== undefined ? { activeServerId } : {},
  ).rotatedNamespaces;
  if (normalized.length === 0) return [];

  let defaultRunners:
    Pick<typeof NativeDownloadModule, 'clearCoverCache' | 'clearDownloadedBooks'> | undefined;
  if (!runners.clearCoverCache || !runners.clearDownloadedBooks) {
    try {
      defaultRunners = await import('../downloads/native-download');
    } catch {
      recordDiagnostic({
        category: 'startup',
        endpoint: 'local/filesystem',
        detail: 'namespace-file-cleanup-failed',
      });
      return [...normalized];
    }
  }

  const runClearCovers = runners.clearCoverCache ?? defaultRunners!.clearCoverCache;
  const runClearBooks = runners.clearDownloadedBooks ?? defaultRunners!.clearDownloadedBooks;
  const remaining: PendingNamespaceCleanupEntry[] = [];
  let failed = false;

  for (const entry of normalized) {
    try {
      await Promise.all([
        runClearCovers(entry.serverId),
        runClearBooks({ serverId: entry.serverId, trackedPaths: entry.trackedPaths }),
      ]);
    } catch {
      failed = true;
      remaining.push(entry);
    }
  }

  if (failed) {
    recordDiagnostic({
      category: 'startup',
      endpoint: 'local/filesystem',
      detail: 'namespace-file-cleanup-failed',
    });
  }

  return remaining;
}

export interface SaveConnectionJournalOptions {
  previousCleanupJournal?: PendingCleanupJournal | undefined;
  trackedPaths?: readonly string[] | undefined;
}

export async function saveConnection(
  server: ServerConfig,
  key: string,
  messages: SaveConnectionMessages,
  saveOptions?: SaveServerOptions,
  journalOptions?: SaveConnectionJournalOptions,
): Promise<PendingCleanupJournal> {
  const baseJournal = normalizePendingCleanupJournal(journalOptions?.previousCleanupJournal);
  const preWriteJournal = normalizePendingCleanupJournal({
    credentialRefs: [...baseJournal.credentialRefs, server.credentialRef],
    rotatedNamespaces: baseJournal.rotatedNamespaces,
  });

  try {
    await setPreference(
      PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
      serializePendingCleanupJournal(preWriteJournal),
    );
  } catch (journalError) {
    recordDiagnostic({
      category: 'startup',
      endpoint: 'local/database',
      detail: 'server-save-failed',
    });
    throw new Error(messages.saveFailed, { cause: journalError });
  }

  try {
    await saveApiKey(server.credentialRef, key);
  } catch (credentialError) {
    try {
      await removeApiKey(server.credentialRef);
      await setPreference(
        PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
        serializePendingCleanupJournal(baseJournal),
      ).catch(() => {});
    } catch {
      // Keep preWriteJournal durable so startup retry removes any partially written secret.
    }
    recordDiagnostic({
      category: 'startup',
      endpoint: 'local/credentials',
      detail: 'credential-save-failed',
    });
    throw credentialError;
  }

  const replacedServerId =
    saveOptions?.replaceServerId && saveOptions.replaceServerId !== server.id
      ? saveOptions.replaceServerId
      : undefined;
  const postCommitJournal = normalizePendingCleanupJournal(
    {
      credentialRefs: preWriteJournal.credentialRefs.filter((ref) => ref !== server.credentialRef),
      rotatedNamespaces: replacedServerId
        ? [
            ...preWriteJournal.rotatedNamespaces,
            {
              serverId: replacedServerId,
              trackedPaths: [...(journalOptions?.trackedPaths ?? [])],
            },
          ]
        : preWriteJournal.rotatedNamespaces,
    },
    { activeServerId: server.id, activeCredentialRef: server.credentialRef },
  );

  try {
    const mergedSaveOptions: SaveServerOptions = {
      ...saveOptions,
      pendingCleanupJournal: hasPendingCleanupWork(postCommitJournal)
        ? serializePendingCleanupJournal(postCommitJournal)
        : null,
    };
    await saveServer(server, mergedSaveOptions);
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
    await setPreference(
      PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
      serializePendingCleanupJournal(baseJournal),
    ).catch(() => {});
    recordDiagnostic({
      category: 'startup',
      endpoint: 'local/database',
      detail: 'server-save-failed',
    });
    throw new Error(messages.saveFailed, { cause: storageError });
  }

  return postCommitJournal;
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
      throw new KavitaError(t('onboarding.error.apiNotFound404'), 'server', 404, false, {
        key: 'onboarding.error.apiNotFound404',
      });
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
    previousCleanupJournal?: PendingCleanupJournal;
    trackedPaths?: readonly string[];
    enforceCurrentServerCas?: boolean;
  } = {},
): Promise<RotateServerConnectionResult> {
  const rotateIdentity = options.rotateIdentity ?? false;
  const nextServerId = rotateIdentity ? createRotatedServerId(savedServer.id) : savedServer.id;
  const journalCredentialRefs = options.previousCleanupJournal?.credentialRefs ?? [];
  let credentialRef = `server_${nextServerId}_api_key_${Date.now().toString(36)}`;
  if (
    credentialRef === savedServer.credentialRef ||
    previousStaleCredentialRefs.includes(credentialRef) ||
    journalCredentialRefs.includes(credentialRef)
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
      ...journalCredentialRefs,
      ...(savedServer.credentialRef !== credentialRef ? [savedServer.credentialRef] : []),
    ]),
  ].filter((ref) => Boolean(ref) && ref !== credentialRef);
  const identityOptions = options.identitySaveOptions?.(connectedServer.id);
  const baseJournalWithoutMovedRefs: PendingCleanupJournal = {
    credentialRefs: [],
    rotatedNamespaces: options.previousCleanupJournal?.rotatedNamespaces ?? [],
  };
  const postCommitJournal = await saveConnection(
    connectedServer,
    key,
    messages,
    {
      staleCredentialRefs: candidates,
      ...(connectedServer.id !== savedServer.id ? { replaceServerId: savedServer.id } : {}),
      ...(options.enforceCurrentServerCas
        ? {
            expectedCurrentServerId: savedServer.id,
            expectedCurrentCredentialRef: savedServer.credentialRef,
          }
        : {}),
      ...(identityOptions?.serverIdentityBinding !== undefined
        ? { serverIdentityBinding: identityOptions.serverIdentityBinding }
        : {}),
      ...(identityOptions?.pendingIdentityGate !== undefined
        ? { pendingIdentityGate: identityOptions.pendingIdentityGate }
        : {}),
    },
    {
      previousCleanupJournal: baseJournalWithoutMovedRefs,
      trackedPaths: options.trackedPaths,
    },
  );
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
    pendingCleanupJournal: postCommitJournal,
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
