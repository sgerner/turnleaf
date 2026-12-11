import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '../database/database';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';
import { en } from '../i18n/en';
import { KavitaError } from './client';
import {
  classifyConnectionError,
  cleanupPendingNamespaceFiles,
  cleanupStaleCredentials,
  createLibraryFingerprint,
  createStructuralLibraryFingerprint,
  doesCatalogMatchSavedServer,
  evaluateServerContinuity,
  formatAccountIdentityKey,
  formatServerOrigin,
  hasConflictingSavedChapters,
  hasIncompatibleLibraries,
  hasIncompatibleLibraryFingerprint,
  hasOnlyLibraryRenamesOrAdditions,
  hasPendingServerIdentityGate,
  parsePendingCleanupJournal,
  parsePendingServerIdentityGate,
  parseServerIdentityBinding,
  parseStaleCredentialRefs,
  PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
  remapBookIdForServer,
  rotateServerConnection,
  saveConnection,
  type SaveConnectionMessages,
  serializePendingServerIdentityGate,
  serializeServerIdentityBinding,
  serverUrlErrorMessageKey,
  STALE_CREDENTIAL_REFS_PREFERENCE_KEY,
  verifyKavitaConnection,
} from './connection';
import { ServerUrlError } from './url';
import { issue51VolumeDetail } from './fixtures/issue-51-volume-detail';
import { mapSeriesToBooks } from './mapper';
import { normalizeSeriesPage } from './normalization';

const mocks = vi.hoisted(() => ({
  removeServer: vi.fn(),
  saveServer: vi.fn(),
  setPreference: vi.fn(),
  saveApiKey: vi.fn(),
  removeApiKey: vi.fn(),
  testConnection: vi.fn(),
}));

vi.mock('../database/database', () => ({
  removeServer: mocks.removeServer,
  saveServer: mocks.saveServer,
  setPreference: mocks.setPreference,
}));

vi.mock('../native/credentials', () => ({
  saveApiKey: mocks.saveApiKey,
  removeApiKey: mocks.removeApiKey,
}));

vi.mock('./client', () => {
  class MockKavitaError extends Error {
    constructor(
      message: string,
      readonly kind: 'network' | 'authentication' | 'server' | 'invalid-response',
      readonly status?: number,
    ) {
      super(message);
    }
  }
  return {
    KavitaError: MockKavitaError,
    KavitaClient: class {
      constructor(
        readonly baseUrl: string,
        readonly apiKey: string,
      ) {}
      testConnection(signal?: AbortSignal) {
        return mocks.testConnection(this.baseUrl, this.apiKey, signal);
      }
    },
  };
});

const initialSetupMessages: SaveConnectionMessages = {
  saveFailed: en['onboarding.error.setupSaveFailed'],
  cleanupFailed: en['onboarding.error.setupCleanupFailed'],
};

const existingServer: ServerConfig = {
  id: 'primary',
  displayName: 'Books',
  baseUrl: 'https://old.example.com',
  credentialRef: 'server_primary_api_key',
  kavitaVersion: '0.8.4',
  lastConnectedAt: '2026-01-01T00:00:00.000Z',
};

describe('connection helpers', () => {
  beforeEach(async () => {
    await clearDiagnostics();
    mocks.removeServer.mockReset().mockResolvedValue(undefined);
    mocks.saveServer.mockReset().mockResolvedValue(undefined);
    mocks.setPreference.mockReset().mockResolvedValue(undefined);
    mocks.saveApiKey.mockReset().mockResolvedValue(undefined);
    mocks.removeApiKey.mockReset().mockResolvedValue(undefined);
    mocks.testConnection.mockReset().mockResolvedValue({
      version: '0.8.5',
      bookLibraries: [{ id: 1, name: 'Books', type: 2 }],
    });
  });

  it('marks 404 route errors as address errors with route guidance', async () => {
    mocks.testConnection.mockRejectedValueOnce(
      new KavitaError('Kavita returned an error (404).', 'server', 404),
    );

    let caught: unknown;
    try {
      await verifyKavitaConnection('https://books.example.com/wrong', 'key');
    } catch (error) {
      caught = error;
    }

    const classified = classifyConnectionError(caught, 'Fallback');
    expect(classified.invalidField).toBe('address');
    expect(classified.message).toContain('404');
    expect(classified.message).toContain('OPDS URL');
  });

  it('classifies URL and authentication errors to their respective fields', () => {
    expect(classifyConnectionError(new ServerUrlError('Bad URL'), 'Fallback')).toEqual({
      message: 'Bad URL',
      invalidField: 'address',
    });
    expect(
      classifyConnectionError(
        new KavitaError('Kavita rejected this auth key.', 'authentication', 401),
        'Fallback',
      ),
    ).toEqual({
      message: 'Kavita rejected this auth key.',
      invalidField: 'key',
    });
  });

  it('rejects accounts with no book or light novel libraries', async () => {
    mocks.testConnection.mockResolvedValueOnce({ version: '0.8.5', bookLibraries: [] });

    await expect(verifyKavitaConnection('https://books.example.com', 'key')).rejects.toThrow(
      'no book or light novel libraries',
    );
  });

  it('rotates credentials and cleans up the old credentialRef after saving', async () => {
    const rotation = await rotateServerConnection(
      existingServer,
      'https://books.example.com/kavita',
      'active-key',
      '0.8.5',
    );

    expect(rotation.server.baseUrl).toBe('https://books.example.com/kavita');
    expect(rotation.server.credentialRef).not.toBe(existingServer.credentialRef);
    expect(rotation.staleCredentialRefs).toEqual([]);
    expect(rotation.cleanupWarning).toBeNull();
    expect(mocks.setPreference).toHaveBeenCalledWith(
      PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
      JSON.stringify({ credentialRefs: [rotation.server.credentialRef], rotatedNamespaces: [] }),
    );
    expect(mocks.saveApiKey).toHaveBeenCalledWith(rotation.server.credentialRef, 'active-key');
    expect(mocks.saveServer).toHaveBeenCalledWith(rotation.server, {
      staleCredentialRefs: [existingServer.credentialRef],
      pendingCleanupJournal: null,
    });
    expect(mocks.removeApiKey).toHaveBeenCalledWith(existingServer.credentialRef);
  });

  it('keeps the new connection active while recording and returning retryable cleanup status when old-key deletion fails', async () => {
    mocks.removeApiKey.mockRejectedValueOnce(new Error('Keystore locked'));

    const rotation = await rotateServerConnection(
      existingServer,
      'https://books.example.com/kavita',
      'active-key',
      '0.8.5',
    );

    expect(rotation.server.baseUrl).toBe('https://books.example.com/kavita');
    expect(rotation.server.credentialRef).not.toBe(existingServer.credentialRef);
    expect(rotation.staleCredentialRefs).toEqual([existingServer.credentialRef]);
    expect(rotation.cleanupWarning).toBe(en['settings.warning.staleCredentialCleanup']);
    expect(rotation.cleanupPersisted).toBe(true);
    expect(mocks.setPreference).toHaveBeenCalledWith(
      STALE_CREDENTIAL_REFS_PREFERENCE_KEY,
      JSON.stringify([existingServer.credentialRef]),
    );

    const diagnostics = exportDiagnostics({ appVersion: '0.3.5', platform: 'android' });
    expect(diagnostics).toContain(
      'startup endpoint=local/credentials detail=credential-cleanup-failed',
    );

    const remaining = await cleanupStaleCredentials(
      [...rotation.staleCredentialRefs, rotation.server.credentialRef],
      rotation.server.credentialRef,
    );
    expect(remaining).toEqual([]);
    expect(mocks.removeApiKey).toHaveBeenCalledTimes(2);
    expect(mocks.removeApiKey).toHaveBeenLastCalledWith(existingServer.credentialRef);
  });

  it('records diagnostics and surfaces an explicit warning when persisting failed cleanup references rejects', async () => {
    mocks.removeApiKey.mockRejectedValueOnce(new Error('Keystore locked'));
    mocks.setPreference.mockImplementation(async (key: string) => {
      if (key === STALE_CREDENTIAL_REFS_PREFERENCE_KEY) {
        throw new Error('SQLite disk full');
      }
    });

    const rotation = await rotateServerConnection(
      existingServer,
      'https://books.example.com/kavita',
      'active-key',
      '0.8.5',
    );

    expect(rotation.staleCredentialRefs).toEqual([existingServer.credentialRef]);
    expect(rotation.cleanupPersisted).toBe(false);
    expect(rotation.cleanupWarning).toBe(en['settings.warning.staleCredentialPersistFailed']);

    const diagnostics = exportDiagnostics({ appVersion: '0.3.5', platform: 'android' });
    expect(diagnostics).toContain(
      'startup endpoint=local/credentials detail=credential-cleanup-failed',
    );
    expect(diagnostics).toContain(
      'startup endpoint=local/database detail=stale-credential-persist-failed',
    );
  });

  it('retains retryable references and surfaces status persistence failure when clearing previous stale refs fails', async () => {
    mocks.setPreference.mockImplementation(async (key: string) => {
      if (key === STALE_CREDENTIAL_REFS_PREFERENCE_KEY) {
        throw new Error('SQLite busy');
      }
    });

    const rotation = await rotateServerConnection(
      existingServer,
      'https://books.example.com/kavita',
      'active-key',
      '0.8.5',
      undefined,
      ['server_older_api_key'],
    );

    expect(rotation.cleanupPersisted).toBe(false);
    expect(rotation.staleCredentialRefs).toEqual([
      'server_older_api_key',
      existingServer.credentialRef,
    ]);
    expect(rotation.cleanupWarning).toBe(en['settings.warning.staleCredentialStatusPersistFailed']);
    expect(
      parseStaleCredentialRefs(
        JSON.stringify(['server_older_api_key', rotation.server.credentialRef]),
        rotation.server.credentialRef,
      ),
    ).toEqual(['server_older_api_key']);
  });

  it('rolls back the newly stored key and keeps old credentials untouched when saveServer fails', async () => {
    mocks.saveServer.mockRejectedValueOnce(new Error('DB write failed'));

    await expect(
      rotateServerConnection(existingServer, 'https://books.example.com', 'active-key', '0.8.5'),
    ).rejects.toThrow('saved connection and auth key were left in place');

    const rotatedRef = mocks.saveApiKey.mock.calls[0]?.[0];
    expect(rotatedRef).toBeTruthy();
    expect(rotatedRef).not.toBe(existingServer.credentialRef);
    expect(mocks.removeApiKey).toHaveBeenCalledTimes(1);
    expect(mocks.removeApiKey).toHaveBeenCalledWith(rotatedRef);
  });

  it('reports cleanup failure when both saveServer and key rollback fail', async () => {
    mocks.saveServer.mockRejectedValueOnce(new Error('DB write failed'));
    mocks.removeApiKey.mockRejectedValueOnce(new Error('Keystore error'));

    await expect(saveConnection(existingServer, 'key', initialSetupMessages)).rejects.toThrow(
      initialSetupMessages.cleanupFailed,
    );
  });

  it('commits pending old credentialRef cleanup atomically at saveServer before removeApiKey runs so process exit cannot orphan old credentials', async () => {
    let releaseRemoveApiKey!: () => void;
    const removeStarted = new Promise<void>((resolve) => {
      mocks.removeApiKey.mockImplementationOnce(
        () =>
          new Promise<void>((done) => {
            releaseRemoveApiKey = done;
            resolve();
          }),
      );
    });

    const pendingRotation = rotateServerConnection(
      existingServer,
      'https://books.example.com/kavita',
      'active-key',
      '0.8.5',
      undefined,
      ['server_older_api_key'],
    );

    await removeStarted;

    // Even if the app exits before removeApiKey settles, saveServer already committed
    // both the rotated server_config and the durable staleCredentialRefs list atomically.
    expect(mocks.saveServer).toHaveBeenCalledTimes(1);
    const [committedServer, committedOptions] = mocks.saveServer.mock.calls[0] as [
      ServerConfig,
      { staleCredentialRefs: string[]; replaceServerId?: string },
    ];
    expect(committedServer.baseUrl).toBe('https://books.example.com/kavita');
    expect(committedOptions).toEqual({
      staleCredentialRefs: ['server_older_api_key', existingServer.credentialRef],
      pendingCleanupJournal: null,
    });
    expect(mocks.setPreference).toHaveBeenCalledExactlyOnceWith(
      PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY,
      JSON.stringify({ credentialRefs: [committedServer.credentialRef], rotatedNamespaces: [] }),
    );

    releaseRemoveApiKey();
    const completed = await pendingRotation;
    expect(completed.staleCredentialRefs).toEqual([]);
    expect(mocks.setPreference).toHaveBeenCalledWith(STALE_CREDENTIAL_REFS_PREFERENCE_KEY, '[]');
  });

  it('preserves server id across cross-origin and same-origin updates unless rotateIdentity is true', async () => {
    const crossOrigin = await rotateServerConnection(
      existingServer,
      'https://books.example.com/kavita',
      'new-key',
      '0.8.5',
    );
    expect(crossOrigin.server.id).toBe(existingServer.id);
    expect(mocks.saveServer).toHaveBeenLastCalledWith(crossOrigin.server, {
      staleCredentialRefs: [existingServer.credentialRef],
      pendingCleanupJournal: null,
    });

    const sameOrigin = await rotateServerConnection(
      existingServer,
      'https://old.example.com/kavita',
      'active-key',
      '0.8.5',
    );
    expect(sameOrigin.server.id).toBe(existingServer.id);
    expect(mocks.saveServer).toHaveBeenLastCalledWith(sameOrigin.server, {
      staleCredentialRefs: [existingServer.credentialRef],
      pendingCleanupJournal: null,
    });

    const forcedRotation = await rotateServerConnection(
      existingServer,
      'https://old.example.com/kavita',
      'active-key',
      '0.8.5',
      undefined,
      [],
      { rotateIdentity: true },
    );
    expect(forcedRotation.server.id).not.toBe(existingServer.id);
    expect(mocks.saveServer).toHaveBeenLastCalledWith(forcedRotation.server, {
      staleCredentialRefs: [existingServer.credentialRef],
      replaceServerId: existingServer.id,
      pendingCleanupJournal: JSON.stringify({
        credentialRefs: [],
        rotatedNamespaces: [{ serverId: existingServer.id, trackedPaths: [] }],
      }),
    });
  });

  it('detects incompatible library and catalog identities across Kavita instances', () => {
    expect(
      createLibraryFingerprint([
        { id: 2, name: 'Light Novels', type: 4 },
        { id: 1, name: ' Books ', type: 2 },
      ]),
    ).toBe('1:2:books|2:4:light novels');

    expect(
      hasIncompatibleLibraries(
        [{ libraryId: 1 }],
        [
          { id: 1, name: 'Books', type: 2 },
          { id: 2, name: 'Sci-Fi', type: 2 },
        ],
        [{ id: 1, name: 'Books', type: 2 }],
      ),
    ).toBe(false);

    // Renaming a shared library ID with the same type remains compatible
    expect(
      hasIncompatibleLibraries(
        [{ libraryId: 1 }],
        [{ id: 1, name: 'Novels', type: 2 }],
        [{ id: 1, name: 'Books', type: 2 }],
      ),
    ).toBe(false);

    // Changing the library type for a shared ID or having disjoint IDs is incompatible
    expect(
      hasIncompatibleLibraries(
        [{ libraryId: 1 }],
        [{ id: 1, name: 'Books', type: 4 }],
        [{ id: 1, name: 'Books', type: 2 }],
      ),
    ).toBe(true);
    expect(
      hasIncompatibleLibraries(
        [{ libraryId: 1 }],
        [{ id: 2, name: 'Books', type: 2 }],
        [{ id: 1, name: 'Books', type: 2 }],
      ),
    ).toBe(true);

    expect(hasIncompatibleLibraries([{ libraryId: 9 }], [{ id: 1, name: 'Books', type: 2 }])).toBe(
      true,
    );

    const savedBook = {
      libraryId: 1,
      seriesId: 1,
      chapterId: 10,
      title: 'The Left Hand of Darkness',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      chapterKey: null,
    };

    expect(doesCatalogMatchSavedServer([savedBook], [savedBook])).toBe(true);
    expect(
      doesCatalogMatchSavedServer(
        [savedBook],
        [
          {
            ...savedBook,
            title: 'Dune',
            author: 'Frank Herbert',
            series: 'Dune Chronicles',
          },
        ],
      ),
    ).toBe(false);
    // Reject partial/overlapping catalogs and different chapter IDs for same title
    const secondBook = {
      ...savedBook,
      seriesId: 2,
      chapterId: 20,
      title: 'The Dispossessed',
    };
    expect(doesCatalogMatchSavedServer([savedBook, secondBook], [savedBook])).toBe(false);
    expect(doesCatalogMatchSavedServer([savedBook], [savedBook, secondBook])).toBe(false);
    expect(
      doesCatalogMatchSavedServer([savedBook, secondBook], [savedBook], {
        verifiedSameAccount: true,
      }),
    ).toBe(true);
    expect(
      doesCatalogMatchSavedServer([savedBook], [savedBook, secondBook], {
        verifiedSameAccount: true,
      }),
    ).toBe(true);
    expect(
      doesCatalogMatchSavedServer([savedBook], [{ ...savedBook, seriesId: 99, chapterId: 990 }]),
    ).toBe(false);
    expect(doesCatalogMatchSavedServer([savedBook], [])).toBe(false);

    // Multi-file chapters key by fileId so sibling EPUBs do not false-positive conflict,
    // while per-fileId or cross-server multi-file mismatches are caught.
    const multiFilePart1 = {
      libraryId: 1,
      seriesId: 5,
      chapterId: 50,
      fileId: 501,
      multiFileChapter: true,
      title: 'Omnibus — Volume 1',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      chapterKey: null,
    };
    const multiFilePart2 = {
      ...multiFilePart1,
      fileId: 502,
      title: 'Omnibus — Volume 2',
    };
    expect(
      hasConflictingSavedChapters(
        [multiFilePart1, multiFilePart2],
        [multiFilePart1, multiFilePart2],
      ),
    ).toBe(false);
    expect(
      doesCatalogMatchSavedServer(
        [multiFilePart1, multiFilePart2],
        [multiFilePart1, multiFilePart2],
        { verifiedSameAccount: true },
      ),
    ).toBe(true);

    const conflictingPart2 = {
      ...multiFilePart2,
      title: 'Unrelated Foreign Omnibus',
      author: 'Another Author',
      series: 'Foreign Series',
    };
    expect(
      hasConflictingSavedChapters(
        [multiFilePart1, multiFilePart2],
        [multiFilePart1, conflictingPart2],
      ),
    ).toBe(true);
    expect(
      doesCatalogMatchSavedServer(
        [multiFilePart1, multiFilePart2],
        [multiFilePart1, conflictingPart2],
        { verifiedSameAccount: true },
      ),
    ).toBe(false);

    const foreignServerMultiFiles = [
      {
        ...conflictingPart2,
        fileId: 901,
        title: 'Foreign Book A',
      },
      {
        ...conflictingPart2,
        fileId: 902,
        title: 'Foreign Book B',
      },
    ];
    expect(
      hasConflictingSavedChapters([multiFilePart1, multiFilePart2], foreignServerMultiFiles),
    ).toBe(true);
    expect(
      doesCatalogMatchSavedServer([multiFilePart1, multiFilePart2], foreignServerMultiFiles, {
        verifiedSameAccount: true,
      }),
    ).toBe(false);

    expect(
      remapBookIdForServer(
        {
          id: 's1:5:50:502',
          serverId: 's1',
          seriesId: 5,
          chapterId: 50,
          fileId: 502,
          multiFileChapter: true,
        },
        's2',
      ),
    ).toBe('s2:5:50:502');
    expect(
      remapBookIdForServer(
        { id: 's1:5:50:502', serverId: 's1', seriesId: 5, chapterId: 50, fileId: 502 },
        's2',
      ),
    ).toBe('s2:5:50:502');
    expect(
      remapBookIdForServer(
        { id: 's1:5:50', serverId: 's1', seriesId: 5, chapterId: 50, fileId: 501 },
        's2',
      ),
    ).toBe('s2:5:50');
    expect(serverUrlErrorMessageKey(new ServerUrlError('Empty', 'empty'))).toBe(
      'onboarding.error.emptyServerUrl',
    );
    expect(serverUrlErrorMessageKey(new ServerUrlError('Creds', 'credentials-or-query'))).toBe(
      'onboarding.error.serverUrlCredentialsOrQuery',
    );
    expect(serverUrlErrorMessageKey(new ServerUrlError('Protocol', 'protocol'))).toBe(
      'onboarding.error.invalidServerUrl',
    );
  });

  it('parses pending identity gates fail-closed and enforces account+catalog continuity across credential and endpoint changes', () => {
    expect(formatAccountIdentityKey({ userId: 1, username: 'Reader', oidcId: null })).toBe(
      '1:reader',
    );
    expect(formatAccountIdentityKey({ userId: null, username: 'Reader', oidcId: 'sub-1' })).toBe(
      'user:reader:sub-1',
    );
    expect(parsePendingServerIdentityGate('{not-json', 'primary')).toMatchObject({
      serverId: 'primary',
      corrupted: true,
    });
    expect(parsePendingServerIdentityGate('{"unexpected":1}', 'primary')).toMatchObject({
      serverId: 'primary',
      corrupted: true,
    });

    const libraries = [{ id: 1, name: 'Books', type: 2 }];
    const verifiedBinding = parseServerIdentityBinding(
      serializeServerIdentityBinding({
        serverId: 'primary',
        accountKey: '1:alice',
        libraryFingerprint: createLibraryFingerprint(libraries),
        libraries,
        verifiedAt: '2026-09-01T00:00:00.000Z',
      }),
      'primary',
    )!;

    // 1. Same-catalog / different-account key replacement at the same address MUST rotate
    const differentAccountDecision = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'https://books.example.com',
      nextBaseUrl: 'https://books.example.com',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [{ libraryId: 1, downloadPath: 'books/primary-1-10.epub' }],
      pendingSyncCount: 1,
      hasLocalDownloads: true,
      bookLibraries: libraries,
      previousBinding: verifiedBinding,
      previousPendingGate: null,
      nextAccountIdentity: { userId: 2, username: 'bob', oidcId: null },
    });
    expect(differentAccountDecision.confirmation).toBe('reset');
    expect(differentAccountDecision.reason).toBe('different-account');
    expect(differentAccountDecision.rotateIdentity).toBe(true);
    expect(differentAccountDecision.requiresCatalogGate).toBe(false);

    // 2. Same-origin key replacement can preserve a bound account. Across origins, account IDs can coincide.
    const sameAddressSameAccount = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'https://books.example.com',
      nextBaseUrl: 'https://books.example.com',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [{ libraryId: 1, downloadPath: null }],
      pendingSyncCount: 1,
      hasLocalDownloads: false,
      bookLibraries: libraries,
      previousBinding: verifiedBinding,
      previousPendingGate: null,
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(sameAddressSameAccount.confirmation).toBeNull();
    expect(sameAddressSameAccount.reason).toBe('verified');
    expect(sameAddressSameAccount.rotateIdentity).toBe(false);
    expect(sameAddressSameAccount.requiresCatalogGate).toBe(false);
    const verifiedOptions = sameAddressSameAccount.buildSaveOptions('primary');
    expect(verifiedOptions.pendingIdentityGate).toBeNull();
    expect(
      parseServerIdentityBinding(verifiedOptions.serverIdentityBinding ?? undefined, 'primary'),
    ).toMatchObject({
      serverId: 'primary',
      accountKey: '1:alice',
    });

    const crossOriginSameAccount = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'http://192.168.1.50:5000',
      nextBaseUrl: 'https://books.tailnet.ts.net',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [{ libraryId: 1, downloadPath: 'books/primary-1-10.epub' }],
      pendingSyncCount: 2,
      hasLocalDownloads: true,
      bookLibraries: libraries,
      previousBinding: verifiedBinding,
      previousPendingGate: null,
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(crossOriginSameAccount.confirmation).toBe('keep-or-reset');
    expect(crossOriginSameAccount.reason).toBe('cross-origin-verified');
    expect(crossOriginSameAccount.rotateIdentity).toBe(false);
    expect(crossOriginSameAccount.requiresCatalogGate).toBe(true);
    expect(formatServerOrigin('http://192.168.1.50:5000/kavita')).toBe('http://192.168.1.50:5000');
    expect(formatServerOrigin('https://books.tailnet.ts.net/library')).toBe(
      'https://books.tailnet.ts.net',
    );
    const keepCrossOrigin = crossOriginSameAccount.buildKeepSaveOptions('primary');
    expect(keepCrossOrigin.serverIdentityBinding).toBeUndefined();
    const parsedCrossOriginGate = parsePendingServerIdentityGate(
      keepCrossOrigin.pendingIdentityGate ?? undefined,
      'primary',
    );
    expect(parsedCrossOriginGate?.corrupted).toBeFalsy();
    expect(parsedCrossOriginGate).toMatchObject({
      serverId: 'primary',
      expectedAccountKey: '1:alice',
      reason: 'verify-catalog',
    });

    // 3. Failed local read keeps old namespace durably gated and retryable without rotating or destroying data
    const failedLocalRead = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'https://books.example.com',
      nextBaseUrl: 'https://books.example.com/kavita',
      keyChanged: false,
      localStateReadFailed: true,
      existingBooks: [],
      pendingSyncCount: 0,
      bookLibraries: libraries,
      previousBinding: verifiedBinding,
      previousPendingGate: null,
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(failedLocalRead.rotateIdentity).toBe(false);
    expect(failedLocalRead.requiresCatalogGate).toBe(true);

    // 4. Unprovable account identity on same-origin address change keeps old namespace durably gated rather than destroying data
    const unprovableEndpointAccount = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'https://books.example.com',
      nextBaseUrl: 'https://books.example.com/kavita',
      keyChanged: false,
      localStateReadFailed: false,
      existingBooks: [{ libraryId: 1, downloadPath: null }],
      pendingSyncCount: 0,
      bookLibraries: libraries,
      previousBinding: verifiedBinding,
      previousPendingGate: null,
      nextAccountIdentity: null,
    });
    expect(unprovableEndpointAccount.confirmation).toBe('keep-or-reset');
    expect(unprovableEndpointAccount.reason).toBe('unverified-account');
    expect(unprovableEndpointAccount.rotateIdentity).toBe(false);
    expect(unprovableEndpointAccount.requiresCatalogGate).toBe(true);

    // 5. Confirmed different account on same-origin reconnect requires reset confirmation before rotating
    const confirmedDifferentAccount = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'https://books.example.com',
      nextBaseUrl: 'https://books.example.com/kavita',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [{ libraryId: 1, downloadPath: null }],
      pendingSyncCount: 1,
      bookLibraries: libraries,
      previousBinding: verifiedBinding,
      previousPendingGate: null,
      nextAccountIdentity: { userId: 2, username: 'bob', oidcId: null },
    });
    expect(confirmedDifferentAccount.confirmation).toBe('reset');
    expect(confirmedDifferentAccount.rotateIdentity).toBe(true);

    // 6. Unbound legacy namespace with existing books/progress offers keep-or-reset choice
    const unboundLegacy = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'https://books.example.com',
      nextBaseUrl: 'https://books.example.com/kavita',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [{ libraryId: 1, downloadPath: 'books/primary-1-10.epub' }],
      pendingSyncCount: 1,
      hasLocalDownloads: true,
      bookLibraries: libraries,
      previousBinding: null,
      previousPendingGate: null,
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(unboundLegacy.confirmation).toBe('keep-or-reset');
    expect(unboundLegacy.reason).toBe('unbound-legacy');
    expect(unboundLegacy.rotateIdentity).toBe(false);
    expect(unboundLegacy.requiresCatalogGate).toBe(true);
    const keepLegacy = unboundLegacy.buildKeepSaveOptions('primary');
    expect(keepLegacy.serverIdentityBinding).toBeUndefined();
    const parsedLegacyGate = parsePendingServerIdentityGate(
      keepLegacy.pendingIdentityGate ?? undefined,
      'primary',
    );
    expect(parsedLegacyGate?.corrupted).toBeFalsy();
    expect(parsedLegacyGate).toMatchObject({
      serverId: 'primary',
      expectedAccountKey: '1:alice',
      reason: 'verify-catalog',
    });
    const unboundSave = unboundLegacy.buildSaveOptions('primary');
    expect(unboundSave.serverIdentityBinding).toBeUndefined();
    expect(
      parsePendingServerIdentityGate(unboundSave.pendingIdentityGate ?? undefined, 'primary'),
    ).toMatchObject({
      serverId: 'primary',
      expectedAccountKey: null,
      reason: 'unbound-legacy',
    });
  });

  it('strictly marks empty, null, malformed, incomplete, tampered, or wrong-serverId gates and bindings as corrupted', () => {
    const libraries = [{ id: 1, name: 'Books', type: 2 }];
    const fingerprint = createLibraryFingerprint(libraries);

    expect(parsePendingServerIdentityGate(undefined, 'primary')).toBeNull();
    expect(parseServerIdentityBinding(undefined, 'primary')).toBeNull();

    for (const badGate of [
      '',
      'null',
      '{not-json',
      '{}',
      JSON.stringify({
        serverId: 'other',
        expectedAccountKey: '1:alice',
        libraryFingerprint: fingerprint,
        createdAt: '2026-09-01T00:00:00Z',
      }),
      JSON.stringify({
        serverId: 'primary',
        expectedAccountKey: '',
        libraryFingerprint: fingerprint,
        createdAt: '2026-09-01T00:00:00Z',
      }),
      JSON.stringify({
        serverId: 'primary',
        expectedAccountKey: null,
        libraryFingerprint: fingerprint,
        createdAt: '2026-09-01T00:00:00Z',
      }),
      JSON.stringify({
        serverId: 'primary',
        expectedAccountKey: '1:alice',
        libraryFingerprint: '',
        createdAt: '2026-09-01T00:00:00Z',
      }),
      JSON.stringify({
        serverId: 'primary',
        expectedAccountKey: null,
        libraryFingerprint: fingerprint,
        createdAt: '2026-09-01T00:00:00Z',
        reason: 'unknown',
      }),
    ]) {
      const parsed = parsePendingServerIdentityGate(badGate, 'primary');
      expect(parsed?.corrupted).toBe(true);
      expect(hasPendingServerIdentityGate(badGate, 'primary')).toBe(true);
    }

    for (const badBinding of [
      '',
      'null',
      '{not-json',
      '{}',
      JSON.stringify({
        serverId: 'other',
        accountKey: '1:alice',
        libraryFingerprint: fingerprint,
        libraries,
        verifiedAt: '2026-09-01T00:00:00Z',
      }),
      JSON.stringify({
        serverId: 'primary',
        accountKey: '1:alice',
        libraryFingerprint: 'tampered',
        libraries,
        verifiedAt: '2026-09-01T00:00:00Z',
      }),
      JSON.stringify({
        serverId: 'primary',
        accountKey: '1:alice',
        libraryFingerprint: fingerprint,
        libraries: [{ id: 'bad' }],
        verifiedAt: '2026-09-01T00:00:00Z',
      }),
      JSON.stringify({
        serverId: 'primary',
        accountKey: '1:alice',
        libraryFingerprint: fingerprint,
        libraries,
        verifiedAt: '',
      }),
    ]) {
      const parsed = parseServerIdentityBinding(badBinding, 'primary');
      expect(parsed?.corrupted).toBe(true);
      expect(hasPendingServerIdentityGate(undefined, 'primary', badBinding)).toBe(true);
    }

    const corruptedContinuity = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'https://books.example.com',
      nextBaseUrl: 'https://books.example.com',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [],
      pendingSyncCount: 0,
      bookLibraries: libraries,
      previousBinding: parseServerIdentityBinding('null', 'primary'),
      previousPendingGate: parsePendingServerIdentityGate('', 'primary'),
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(corruptedContinuity.rotateIdentity).toBe(false);
    expect(corruptedContinuity.requiresCatalogGate).toBe(true);
    const corruptedSave = corruptedContinuity.buildSaveOptions('primary');
    expect(
      parsePendingServerIdentityGate(corruptedSave.pendingIdentityGate ?? undefined, 'primary'),
    ).toMatchObject({
      reason: 'corrupted-state',
      corrupted: true,
    });
    expect(
      serializePendingServerIdentityGate({
        serverId: 'primary',
        expectedAccountKey: null,
        libraryFingerprint: fingerprint,
        createdAt: '2026-09-01T00:00:00.000Z',
        reason: 'recover-binding',
      }),
    ).toContain('recover-binding');
  });

  it('journals new credentials before saveApiKey and recovers across force-stop and storage failures', async () => {
    // (a) Journal write failure aborts before writing secret to secure storage
    mocks.setPreference.mockRejectedValueOnce(new Error('SQLite locked'));
    await expect(saveConnection(existingServer, 'secret', initialSetupMessages)).rejects.toThrow(
      initialSetupMessages.saveFailed,
    );
    expect(mocks.saveApiKey).not.toHaveBeenCalled();
    expect(mocks.saveServer).not.toHaveBeenCalled();

    // (b) Force-stop after saveApiKey before saveServer leaves credentialRef recorded in pendingCleanupJournal
    let journalBeforeSaveServer: string | undefined;
    mocks.setPreference.mockImplementation(async (key: string, value: string) => {
      if (key === PENDING_CLEANUP_JOURNAL_PREFERENCE_KEY) {
        journalBeforeSaveServer = value;
      }
    });
    let releaseSaveServer!: () => void;
    const pausedAtSaveServer = new Promise<void>((resolve) => {
      mocks.saveServer.mockImplementationOnce(
        () =>
          new Promise<void>((done) => {
            releaseSaveServer = done;
            resolve();
          }),
      );
    });
    const inFlightSave = rotateServerConnection(
      existingServer,
      'https://books.example.com',
      'next-secret',
      '0.8.5',
      undefined,
      [],
      {
        rotateIdentity: true,
        trackedPaths: ['books/primary-1-10.epub', 'books/foreign-2-99.epub'],
      },
    );
    await pausedAtSaveServer;
    const newRef = mocks.saveApiKey.mock.calls[0]?.[0] as string;
    expect(newRef).toBeTruthy();
    expect(
      parsePendingCleanupJournal(journalBeforeSaveServer, {
        activeServerId: existingServer.id,
        activeCredentialRef: existingServer.credentialRef,
      }),
    ).toEqual({
      credentialRefs: [newRef],
      rotatedNamespaces: [],
    });

    releaseSaveServer();
    const finished = await inFlightSave;
    // Foreign trackedPaths are stripped from rotatedNamespaces journal entry
    expect(finished.pendingCleanupJournal).toEqual({
      credentialRefs: [],
      rotatedNamespaces: [
        { serverId: existingServer.id, trackedPaths: ['books/primary-1-10.epub'] },
      ],
    });

    // (c) cleanupPendingNamespaceFiles retains failed namespaces for retry while stripping foreign paths
    const clearCovers = vi
      .fn<(serverId?: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('cover rmdir failed'))
      .mockResolvedValueOnce(undefined);
    const clearBooks = vi.fn().mockResolvedValue(undefined);
    const remainingFirst = await cleanupPendingNamespaceFiles(
      finished.pendingCleanupJournal.rotatedNamespaces,
      finished.server.id,
      { clearCoverCache: clearCovers, clearDownloadedBooks: clearBooks },
    );
    expect(remainingFirst).toEqual([
      { serverId: existingServer.id, trackedPaths: ['books/primary-1-10.epub'] },
    ]);

    const remainingRetry = await cleanupPendingNamespaceFiles(remainingFirst, finished.server.id, {
      clearCoverCache: clearCovers,
      clearDownloadedBooks: clearBooks,
    });
    expect(remainingRetry).toEqual([]);
  });

  it('matches multi-EPUB catalogs per fileId without self-conflict while preserving legacy single-file chapter fallback', () => {
    const series = normalizeSeriesPage([
      {
        id: 82,
        libraryId: 1,
        format: 3,
        name: 'The Seven Great Monarchies Of The Ancient Eastern World',
      },
    ])[0]!;
    const multiEpubBooks = mapSeriesToBooks('primary', series, issue51VolumeDetail);
    expect(multiEpubBooks).toHaveLength(5);

    expect(hasConflictingSavedChapters(multiEpubBooks, multiEpubBooks)).toBe(false);
    expect(doesCatalogMatchSavedServer(multiEpubBooks, multiEpubBooks)).toBe(true);

    // Reversed sibling order within chapter 1406 still matches cleanly by fileId
    const reorderedIncoming = [multiEpubBooks[1]!, multiEpubBooks[0]!, ...multiEpubBooks.slice(2)];
    expect(hasConflictingSavedChapters(multiEpubBooks, reorderedIncoming)).toBe(false);
    expect(doesCatalogMatchSavedServer(multiEpubBooks, reorderedIncoming)).toBe(true);

    // Legacy single-file rows with fileId: null still match incoming books that report fileId
    const legacySavedSingle = multiEpubBooks.slice(2).map((book) => ({ ...book, fileId: null }));
    expect(hasConflictingSavedChapters(legacySavedSingle, multiEpubBooks.slice(2))).toBe(false);
    expect(doesCatalogMatchSavedServer(legacySavedSingle, multiEpubBooks.slice(2))).toBe(true);

    // Conflicting title on sibling fileId 2115 is caught
    const conflictingIncoming = multiEpubBooks.map((book) =>
      book.fileId === 2115
        ? { ...book, title: 'Completely Unrelated Novel', author: 'Other Author', series: 'Other' }
        : book,
    );
    expect(hasConflictingSavedChapters(multiEpubBooks, conflictingIncoming)).toBe(true);
    expect(doesCatalogMatchSavedServer(multiEpubBooks, conflictingIncoming)).toBe(false);

    // Duplicate incoming fileIds in the same chapter fail closed
    const duplicateFileIncoming = [
      multiEpubBooks[0]!,
      { ...multiEpubBooks[1]!, fileId: 2114 },
      ...multiEpubBooks.slice(2),
    ];
    expect(hasConflictingSavedChapters(multiEpubBooks, duplicateFileIncoming)).toBe(true);
    expect(doesCatalogMatchSavedServer(multiEpubBooks, duplicateFileIncoming)).toBe(false);
  });

  it('preserves library continuity across renames while rejecting type changes and disjoint IDs', () => {
    const initialLibraries = [{ id: 1, name: 'Books', type: 2 }];
    const renamedLibraries = [{ id: 1, name: 'Novels', type: 2 }];
    const addedLibraries = [
      { id: 1, name: 'Novels', type: 2 },
      { id: 2, name: 'Light Novels', type: 4 },
    ];
    const changedTypeLibraries = [{ id: 1, name: 'Books', type: 4 }];
    const disjointLibraries = [{ id: 2, name: 'Books', type: 2 }];

    // Versioned structured fingerprint checks allow renames and additions, reject type changes/disjoint IDs, and fail closed on malformed v2 payloads
    const structuredFingerprint = createStructuralLibraryFingerprint(initialLibraries);
    expect(structuredFingerprint).toBe('v2:[[1,2]]');
    expect(createStructuralLibraryFingerprint([])).toBe('');
    expect(
      createStructuralLibraryFingerprint([
        { id: 2, name: 'Light Novels', type: 4 },
        { id: 1, name: 'Books|2:4:Other', type: 2 },
      ]),
    ).toBe('v2:[[1,2],[2,4]]');
    expect(hasIncompatibleLibraryFingerprint(renamedLibraries, structuredFingerprint)).toBe(false);
    expect(hasIncompatibleLibraryFingerprint(addedLibraries, structuredFingerprint)).toBe(false);
    expect(hasIncompatibleLibraryFingerprint(changedTypeLibraries, structuredFingerprint)).toBe(
      true,
    );
    expect(hasIncompatibleLibraryFingerprint(disjointLibraries, structuredFingerprint)).toBe(true);
    expect(hasIncompatibleLibraryFingerprint([], structuredFingerprint)).toBe(true);
    expect(hasIncompatibleLibraryFingerprint(renamedLibraries, 'v2:not-json')).toBe(true);
    expect(hasIncompatibleLibraryFingerprint(renamedLibraries, 'v2:[]')).toBe(true);
    expect(hasIncompatibleLibraryFingerprint(renamedLibraries, 'v2:[["bad",2]]')).toBe(true);
    expect(hasIncompatibleLibraryFingerprint(renamedLibraries, 'v2:[[1,2],[1,4]]')).toBe(true);

    // Malformed v2 pending gate fingerprints fail closed as corrupted
    for (const badV2Fingerprint of ['v2:not-json', 'v2:[]', 'v2:[["bad",2]]', 'v2:[[1,2],[1,4]]']) {
      const parsedBadV2 = parsePendingServerIdentityGate(
        JSON.stringify({
          serverId: 'primary',
          expectedAccountKey: '1:alice',
          libraryFingerprint: badV2Fingerprint,
          createdAt: '2026-09-01T00:00:00.000Z',
          reason: 'verify-catalog',
        }),
        'primary',
      );
      expect(parsedBadV2?.corrupted).toBe(true);
    }

    // Legacy delimiter-joined fingerprint strings preserve strict legacy comparison instead of splitting display names
    const delimiterLegacyLibraries = [{ id: 1, name: 'Books|2:4:Other', type: 2 }];
    const unrelatedSpoofedLibraries = [{ id: 2, name: 'Other', type: 4 }];
    const delimiterLegacyFingerprint = createLibraryFingerprint(delimiterLegacyLibraries);
    expect(delimiterLegacyFingerprint).toBe('1:2:books|2:4:other');
    expect(
      hasIncompatibleLibraryFingerprint(delimiterLegacyLibraries, delimiterLegacyFingerprint),
    ).toBe(false);
    expect(
      hasIncompatibleLibraryFingerprint(unrelatedSpoofedLibraries, delimiterLegacyFingerprint),
    ).toBe(true);
    expect(hasIncompatibleLibraryFingerprint(renamedLibraries, delimiterLegacyFingerprint)).toBe(
      true,
    );
    expect(hasIncompatibleLibraryFingerprint(renamedLibraries, 'malformed-fingerprint')).toBe(true);

    // hasOnlyLibraryRenamesOrAdditions permits name changes and added libraries, rejects removals/type changes/disjoint sets
    expect(hasOnlyLibraryRenamesOrAdditions(initialLibraries, renamedLibraries)).toBe(true);
    expect(hasOnlyLibraryRenamesOrAdditions(initialLibraries, addedLibraries)).toBe(true);
    expect(hasOnlyLibraryRenamesOrAdditions(addedLibraries, renamedLibraries)).toBe(false);
    expect(hasOnlyLibraryRenamesOrAdditions(initialLibraries, changedTypeLibraries)).toBe(false);
    expect(hasOnlyLibraryRenamesOrAdditions(initialLibraries, disjointLibraries)).toBe(false);
    expect(hasOnlyLibraryRenamesOrAdditions([], renamedLibraries)).toBe(false);

    // Legacy persisted serverIdentityBinding JSON from previous Turnleaf versions parses cleanly with corrupted unset
    const legacyPayload = JSON.stringify({
      serverId: 'primary',
      accountKey: '1:alice',
      libraryFingerprint: '1:2:books',
      libraries: [{ id: 1, name: 'Books', type: 2 }],
      verifiedAt: '2026-09-01T00:00:00.000Z',
    });
    const parsedLegacyBinding = parseServerIdentityBinding(legacyPayload, 'primary');
    expect(parsedLegacyBinding).not.toBeNull();
    expect(parsedLegacyBinding?.corrupted).toBeUndefined();
    expect(parsedLegacyBinding?.libraryFingerprint).toBe('1:2:books');
    expect(parsedLegacyBinding?.libraries).toEqual(initialLibraries);

    // Same-origin verified account after a library rename keeps local data without confirmation and updates binding metadata
    const sameOriginRenamed = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'https://books.example.com',
      nextBaseUrl: 'https://books.example.com',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [{ libraryId: 1, downloadPath: 'books/primary-1-10.epub' }],
      pendingSyncCount: 1,
      hasLocalDownloads: true,
      bookLibraries: renamedLibraries,
      previousBinding: parsedLegacyBinding,
      previousPendingGate: null,
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(sameOriginRenamed.confirmation).toBeNull();
    expect(sameOriginRenamed.reason).toBe('verified');
    expect(sameOriginRenamed.rotateIdentity).toBe(false);
    expect(sameOriginRenamed.requiresCatalogGate).toBe(false);
    const sameOriginSave = sameOriginRenamed.buildSaveOptions('primary');
    expect(sameOriginSave.pendingIdentityGate).toBeNull();
    const updatedBinding = parseServerIdentityBinding(
      sameOriginSave.serverIdentityBinding ?? undefined,
      'primary',
    );
    expect(updatedBinding?.corrupted).toBeUndefined();
    expect(updatedBinding?.libraries).toEqual(renamedLibraries);
    expect(updatedBinding?.libraryFingerprint).toBe('1:2:novels');

    // Cross-origin URL change after a library rename offers keep-or-reset with catalog verification gate
    const crossOriginRenamed = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'http://192.168.1.50:5000',
      nextBaseUrl: 'https://books.tailnet.ts.net',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [{ libraryId: 1, downloadPath: null }],
      pendingSyncCount: 1,
      hasLocalDownloads: false,
      bookLibraries: renamedLibraries,
      previousBinding: parsedLegacyBinding,
      previousPendingGate: null,
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(crossOriginRenamed.confirmation).toBe('keep-or-reset');
    expect(crossOriginRenamed.reason).toBe('cross-origin-verified');
    expect(crossOriginRenamed.rotateIdentity).toBe(false);
    expect(crossOriginRenamed.requiresCatalogGate).toBe(true);
    const keepCrossOrigin = crossOriginRenamed.buildKeepSaveOptions('primary');
    expect(
      parsePendingServerIdentityGate(keepCrossOrigin.pendingIdentityGate ?? undefined, 'primary'),
    ).toMatchObject({
      serverId: 'primary',
      expectedAccountKey: '1:alice',
      libraryFingerprint: 'v2:[[1,2]]',
      reason: 'verify-catalog',
    });

    // Empty-library active pending gate with a versioned structured fingerprint tolerates library renames
    // while still forcing reset confirmation for an unrelated library set
    const activeGate = parsePendingServerIdentityGate(
      serializePendingServerIdentityGate({
        serverId: 'primary',
        expectedAccountKey: '1:alice',
        libraryFingerprint: structuredFingerprint,
        createdAt: '2026-09-01T00:00:00.000Z',
        reason: 'verify-catalog',
      }),
      'primary',
    )!;
    const renamedDuringEmptyGate = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'http://192.168.1.50:5000',
      nextBaseUrl: 'https://books.tailnet.ts.net',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [],
      pendingSyncCount: 0,
      hasLocalDownloads: false,
      bookLibraries: renamedLibraries,
      previousBinding: null,
      previousPendingGate: activeGate,
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(renamedDuringEmptyGate.confirmation).toBe('keep-or-reset');
    expect(renamedDuringEmptyGate.rotateIdentity).toBe(false);
    expect(renamedDuringEmptyGate.requiresCatalogGate).toBe(true);

    const unrelatedDuringStructuredGate = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'http://192.168.1.50:5000',
      nextBaseUrl: 'https://books.tailnet.ts.net',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [],
      pendingSyncCount: 0,
      hasLocalDownloads: false,
      bookLibraries: unrelatedSpoofedLibraries,
      previousBinding: null,
      previousPendingGate: activeGate,
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(unrelatedDuringStructuredGate.confirmation).toBe('reset');
    expect(unrelatedDuringStructuredGate.reason).toBe('incompatible-libraries');
    expect(unrelatedDuringStructuredGate.rotateIdentity).toBe(true);

    // When stored structured libraries exist in previousBinding, continuity uses them even if a legacy
    // pending gate carries an ambiguous delimiter-containing fingerprint string
    const delimiterLegacyBinding = parseServerIdentityBinding(
      serializeServerIdentityBinding({
        serverId: 'primary',
        accountKey: '1:alice',
        libraryFingerprint: delimiterLegacyFingerprint,
        libraries: delimiterLegacyLibraries,
        verifiedAt: '2026-09-01T00:00:00.000Z',
      }),
      'primary',
    )!;
    const delimiterLegacyGate = parsePendingServerIdentityGate(
      serializePendingServerIdentityGate({
        serverId: 'primary',
        expectedAccountKey: '1:alice',
        libraryFingerprint: delimiterLegacyFingerprint,
        createdAt: '2026-09-01T00:00:00.000Z',
        reason: 'verify-catalog',
      }),
      'primary',
    )!;
    const renamedWithStoredBindingAndLegacyGate = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'https://books.example.com',
      nextBaseUrl: 'https://books.example.com',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [],
      pendingSyncCount: 0,
      hasLocalDownloads: false,
      bookLibraries: renamedLibraries,
      previousBinding: delimiterLegacyBinding,
      previousPendingGate: delimiterLegacyGate,
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(renamedWithStoredBindingAndLegacyGate.confirmation).toBeNull();
    expect(renamedWithStoredBindingAndLegacyGate.reason).toBe('verified');
    expect(renamedWithStoredBindingAndLegacyGate.rotateIdentity).toBe(false);

    const unrelatedWithStoredBindingAndLegacyGate = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'https://books.example.com',
      nextBaseUrl: 'https://books.example.com',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [],
      pendingSyncCount: 0,
      hasLocalDownloads: false,
      bookLibraries: unrelatedSpoofedLibraries,
      previousBinding: delimiterLegacyBinding,
      previousPendingGate: delimiterLegacyGate,
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(unrelatedWithStoredBindingAndLegacyGate.confirmation).toBe('reset');
    expect(unrelatedWithStoredBindingAndLegacyGate.reason).toBe('incompatible-libraries');
    expect(unrelatedWithStoredBindingAndLegacyGate.rotateIdentity).toBe(true);

    // When only the ambiguous legacy pending gate string is available (no stored structured libraries),
    // strict legacy comparison is preserved: an unrelated library set matching an injected delimiter
    // fragment still goes through reset confirmation, while the exact unchanged legacy set stays compatible
    const unrelatedDuringLegacyDelimiterGate = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'http://192.168.1.50:5000',
      nextBaseUrl: 'https://books.tailnet.ts.net',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [],
      pendingSyncCount: 0,
      hasLocalDownloads: false,
      bookLibraries: unrelatedSpoofedLibraries,
      previousBinding: null,
      previousPendingGate: delimiterLegacyGate,
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(unrelatedDuringLegacyDelimiterGate.confirmation).toBe('reset');
    expect(unrelatedDuringLegacyDelimiterGate.reason).toBe('incompatible-libraries');
    expect(unrelatedDuringLegacyDelimiterGate.rotateIdentity).toBe(true);

    const exactMatchDuringLegacyDelimiterGate = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'http://192.168.1.50:5000',
      nextBaseUrl: 'https://books.tailnet.ts.net',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [],
      pendingSyncCount: 0,
      hasLocalDownloads: false,
      bookLibraries: delimiterLegacyLibraries,
      previousBinding: null,
      previousPendingGate: delimiterLegacyGate,
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(exactMatchDuringLegacyDelimiterGate.confirmation).toBe('keep-or-reset');
    expect(exactMatchDuringLegacyDelimiterGate.rotateIdentity).toBe(false);
    expect(exactMatchDuringLegacyDelimiterGate.requiresCatalogGate).toBe(true);

    const renamedDuringLegacyOnlyGate = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'http://192.168.1.50:5000',
      nextBaseUrl: 'https://books.tailnet.ts.net',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [],
      pendingSyncCount: 0,
      hasLocalDownloads: false,
      bookLibraries: renamedLibraries,
      previousBinding: null,
      previousPendingGate: delimiterLegacyGate,
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(renamedDuringLegacyOnlyGate.confirmation).toBe('reset');
    expect(renamedDuringLegacyOnlyGate.reason).toBe('incompatible-libraries');
    expect(renamedDuringLegacyOnlyGate.rotateIdentity).toBe(true);

    // Changing library type or switching to disjoint library IDs still forces reset and identity rotation
    const typeChangedDecision = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'https://books.example.com',
      nextBaseUrl: 'https://books.example.com',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [{ libraryId: 1, downloadPath: null }],
      pendingSyncCount: 0,
      hasLocalDownloads: false,
      bookLibraries: changedTypeLibraries,
      previousBinding: parsedLegacyBinding,
      previousPendingGate: null,
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(typeChangedDecision.confirmation).toBe('reset');
    expect(typeChangedDecision.reason).toBe('incompatible-libraries');
    expect(typeChangedDecision.rotateIdentity).toBe(true);

    const disjointDecision = evaluateServerContinuity({
      savedServerId: 'primary',
      previousBaseUrl: 'https://books.example.com',
      nextBaseUrl: 'https://books.example.com',
      keyChanged: true,
      localStateReadFailed: false,
      existingBooks: [{ libraryId: 1, downloadPath: null }],
      pendingSyncCount: 0,
      hasLocalDownloads: false,
      bookLibraries: disjointLibraries,
      previousBinding: parsedLegacyBinding,
      previousPendingGate: null,
      nextAccountIdentity: { userId: 1, username: 'alice', oidcId: null },
    });
    expect(disjointDecision.confirmation).toBe('reset');
    expect(disjointDecision.reason).toBe('incompatible-libraries');
    expect(disjointDecision.rotateIdentity).toBe(true);
  });
});
