import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '../database/database';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';
import { KavitaError } from './client';
import {
  classifyConnectionError,
  cleanupStaleCredentials,
  createLibraryFingerprint,
  doesCatalogMatchSavedServer,
  evaluateServerContinuity,
  formatAccountIdentityKey,
  hasIncompatibleLibraries,
  INITIAL_SETUP_MESSAGES,
  parsePendingServerIdentityGate,
  parseServerIdentityBinding,
  parseStaleCredentialRefs,
  rotateServerConnection,
  saveConnection,
  serializeServerIdentityBinding,
  STALE_CREDENTIAL_CLEANUP_WARNING,
  STALE_CREDENTIAL_PERSIST_FAILED_WARNING,
  STALE_CREDENTIAL_REFS_PREFERENCE_KEY,
  STALE_CREDENTIAL_STATUS_PERSIST_FAILED_WARNING,
  verifyKavitaConnection,
} from './connection';
import { ServerUrlError } from './url';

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
    expect(mocks.saveApiKey).toHaveBeenCalledWith(rotation.server.credentialRef, 'active-key');
    expect(mocks.saveServer).toHaveBeenCalledWith(rotation.server, {
      staleCredentialRefs: [existingServer.credentialRef],
      replaceServerId: existingServer.id,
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
    expect(rotation.cleanupWarning).toBe(STALE_CREDENTIAL_CLEANUP_WARNING);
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
    mocks.setPreference.mockRejectedValueOnce(new Error('SQLite disk full'));

    const rotation = await rotateServerConnection(
      existingServer,
      'https://books.example.com/kavita',
      'active-key',
      '0.8.5',
    );

    expect(rotation.staleCredentialRefs).toEqual([existingServer.credentialRef]);
    expect(rotation.cleanupPersisted).toBe(false);
    expect(rotation.cleanupWarning).toBe(STALE_CREDENTIAL_PERSIST_FAILED_WARNING);

    const diagnostics = exportDiagnostics({ appVersion: '0.3.5', platform: 'android' });
    expect(diagnostics).toContain(
      'startup endpoint=local/credentials detail=credential-cleanup-failed',
    );
    expect(diagnostics).toContain(
      'startup endpoint=local/database detail=stale-credential-persist-failed',
    );
  });

  it('retains retryable references and surfaces status persistence failure when clearing previous stale refs fails', async () => {
    mocks.setPreference.mockRejectedValueOnce(new Error('SQLite busy'));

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
    expect(rotation.cleanupWarning).toBe(STALE_CREDENTIAL_STATUS_PERSIST_FAILED_WARNING);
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

    await expect(saveConnection(existingServer, 'key', INITIAL_SETUP_MESSAGES)).rejects.toThrow(
      INITIAL_SETUP_MESSAGES.cleanupFailed,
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
      replaceServerId: existingServer.id,
    });
    expect(mocks.setPreference).not.toHaveBeenCalled();

    releaseRemoveApiKey();
    const completed = await pendingRotation;
    expect(completed.staleCredentialRefs).toEqual([]);
    expect(mocks.setPreference).toHaveBeenCalledWith(STALE_CREDENTIAL_REFS_PREFERENCE_KEY, '[]');
  });

  it('rotates server id on cross-origin updates and preserves server id on same-origin subpath updates unless forced', async () => {
    const crossOrigin = await rotateServerConnection(
      existingServer,
      'https://books.example.com/kavita',
      'new-key',
      '0.8.5',
    );
    expect(crossOrigin.server.id).not.toBe(existingServer.id);
    expect(mocks.saveServer).toHaveBeenLastCalledWith(crossOrigin.server, {
      staleCredentialRefs: [existingServer.credentialRef],
      replaceServerId: existingServer.id,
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

    expect(
      hasIncompatibleLibraries(
        [{ libraryId: 1 }],
        [{ id: 1, name: 'Novels', type: 2 }],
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
      doesCatalogMatchSavedServer([savedBook], [{ ...savedBook, seriesId: 99, chapterId: 990 }]),
    ).toBe(false);
    expect(doesCatalogMatchSavedServer([savedBook], [])).toBe(false);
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
    expect(differentAccountDecision.rotateIdentity).toBe(true);
    expect(differentAccountDecision.requiresCatalogGate).toBe(false);

    // 2. Same-address key replacement for the SAME account with local state persists a durable catalog gate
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
    expect(sameAddressSameAccount.rotateIdentity).toBe(false);
    expect(sameAddressSameAccount.requiresCatalogGate).toBe(true);
    const gateOptions = sameAddressSameAccount.buildSaveOptions('primary');
    expect(
      parsePendingServerIdentityGate(gateOptions.pendingIdentityGate ?? undefined, 'primary'),
    ).toMatchObject({
      serverId: 'primary',
      expectedAccountKey: '1:alice',
    });

    // 3. Failed local read fails closed and rotates even when account and URL match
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
    expect(failedLocalRead.rotateIdentity).toBe(true);

    // 4. Unprovable account identity on same-origin address change rotates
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
    expect(unprovableEndpointAccount.rotateIdentity).toBe(true);
  });
});
