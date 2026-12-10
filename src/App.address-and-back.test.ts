// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as ReleasesModule from './lib/github/releases';
import type * as ThemesModule from './lib/themes/themes';

const mocks = vi.hoisted(() => {
  const backListeners = new Set<() => void>();
  const restoredListeners = new Set<(event: Record<string, unknown>) => void>();
  const networkListeners = new Set<
    (status: { connected: boolean; connectionType?: string }) => void
  >();
  return {
    backListeners,
    restoredListeners,
    networkListeners,
    exitApp: vi.fn(async () => {}),
    getServer: vi.fn(),
    saveServer: vi.fn(),
    removeServer: vi.fn(),
    getPreferences: vi.fn(),
    getPreferencesByPrefix: vi.fn(async () => new Map<string, string>()),
    setPreference: vi.fn(),
    getBooks: vi.fn(),
    getSyncStatus: vi.fn(),
    reconcileBooks: vi.fn(),
    getApiKey: vi.fn(),
    saveApiKey: vi.fn(),
    removeApiKey: vi.fn(),
    fetchLatestGithubRelease: vi.fn(),
    loadTheme: vi.fn(),
    clearCoverCache: vi.fn(async () => {}),
    clearDownloadedBooks: vi.fn(async () => {}),
    getReadingState: vi.fn(async () => null),
    saveLocalProgress: vi.fn(async () => {}),
    verifyDownloadedEpub: vi.fn(async (path: string) => ({
      relativePath: path,
      webViewUrl: `blob:${path}`,
    })),
    readerProps: null as {
      bookId: string;
      title: string;
      onBack: () => void;
      onRelocated: (location: {
        cfi: string;
        xpath: string | null;
        percentage: number;
        spineIndex: number;
      }) => void;
    } | null,
    networkConnected: true,
  };
});

const syncMocks = vi.hoisted(() => ({ flushProgress: vi.fn(async () => {}) }));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (event: string, listener: (payload?: unknown) => void) => {
      if (event === 'backButton') {
        const backListener = listener as () => void;
        mocks.backListeners.add(backListener);
        return {
          remove: async () => {
            mocks.backListeners.delete(backListener);
          },
        };
      }
      if (event === 'appRestoredResult') {
        const restoredListener = listener as (payload: Record<string, unknown>) => void;
        mocks.restoredListeners.add(restoredListener);
        return {
          remove: async () => {
            mocks.restoredListeners.delete(restoredListener);
          },
        };
      }
      return { remove: async () => {} };
    }),
    exitApp: mocks.exitApp,
  },
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => false,
    getPlatform: () => 'web',
    convertFileSrc: (value: string) => value,
  },
  CapacitorHttp: {
    get: vi.fn(),
    request: vi.fn(),
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({ connected: mocks.networkConnected })),
    addListener: vi.fn(
      async (
        event: string,
        listener: (status: { connected: boolean; connectionType?: string }) => void,
      ) => {
        if (event === 'networkStatusChange') {
          mocks.networkListeners.add(listener);
          return {
            remove: async () => {
              mocks.networkListeners.delete(listener);
            },
          };
        }
        return { remove: async () => {} };
      },
    ),
  },
}));

vi.mock('./lib/database/database', () => ({
  ServerCasMismatchError: class ServerCasMismatchError extends Error {
    constructor(message = 'Server configuration changed concurrently.') {
      super(message);
      this.name = 'ServerCasMismatchError';
    }
  },
  getServer: mocks.getServer,
  saveServer: mocks.saveServer,
  removeServer: mocks.removeServer,
  getPreferences: mocks.getPreferences,
  getPreferencesByPrefix: mocks.getPreferencesByPrefix,
  setPreference: mocks.setPreference,
  getBooks: mocks.getBooks,
  getBookById: vi.fn(async () => null),
  getReadingState: mocks.getReadingState,
  getSeriesSyncState: vi.fn(async () => ({
    fingerprints: new Map(),
    seriesIdsWithBooks: new Set(),
  })),
  deleteSeriesFingerprint: vi.fn(async () => {}),
  getSyncStatus: mocks.getSyncStatus,
  acceptRemoteProgress: vi.fn(async () => {}),
  acknowledgeConflictBaseline: vi.fn(async () => true),
  isBookDownloadOutdated: vi.fn(() => false),
  markDownloaded: vi.fn(async () => {}),
  markBookCompleted: vi.fn(async () => {}),
  removeDownload: vi.fn(async () => {}),
  reconcileBooks: mocks.reconcileBooks,
  reconcileSeriesBooks: vi.fn(async () => new Map()),
  saveLocalProgress: mocks.saveLocalProgress,
  saveRemoteProgress: vi.fn(async () => {}),
  resetLocalDatabase: vi.fn(async () => {}),
}));

vi.mock('./lib/native/credentials', () => ({
  prepare: vi.fn(async () => {}),
  getApiKey: mocks.getApiKey,
  saveApiKey: mocks.saveApiKey,
  removeApiKey: mocks.removeApiKey,
}));

vi.mock('./lib/sync/sync', () => ({
  cancelProgressFlush: vi.fn(),
  flushProgress: syncMocks.flushProgress,
}));

vi.mock('./lib/github/releases', async (importOriginal) => {
  const actual = await importOriginal<typeof ReleasesModule>();
  return {
    ...actual,
    fetchLatestGithubRelease: mocks.fetchLatestGithubRelease,
  };
});

vi.mock('./lib/themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: mocks.loadTheme,
  };
});

vi.mock('./lib/downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: class extends Error {},
  bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
  isServerBookDownloadPath: (path: string, serverId: string) =>
    path.startsWith(`books/${serverId.replaceAll(':', '-')}-`),
  cacheCover: vi.fn(async () => ''),
  clearCoverCache: mocks.clearCoverCache,
  clearDownloadedBooks: mocks.clearDownloadedBooks,
  cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
  deleteDownloadedEpub: vi.fn(async () => {}),
  downloadEpub: vi.fn(async () => ''),
  getCoverCacheStorageBytes: vi.fn(async () => 0),
  listDownloadedEpubs: vi.fn(async () => null),
  verifyDownloadedEpub: mocks.verifyDownloadedEpub,
}));

vi.mock('./lib/components/Reader.svelte', async () => {
  interface MockReaderProps {
    bookId: string;
    title: string;
    onBack: () => void;
    onRelocated: (location: {
      cfi: string;
      xpath: string | null;
      percentage: number;
      spineIndex: number;
    }) => void;
  }
  const { createRawSnippet } = await import('svelte');
  const snippet = createRawSnippet((props: () => MockReaderProps) => {
    const initialProps = props();
    const initialTitle = initialProps.title;
    return {
      render: () => `<section data-testid="mock-reader"><h1>${initialTitle}</h1></section>`,
      setup: () => {
        mocks.readerProps = initialProps;
        return () => {
          if (mocks.readerProps === initialProps) mocks.readerProps = null;
        };
      },
    };
  });
  const renderSnippet = snippet as unknown as (
    anchor: Comment,
    getProps: () => MockReaderProps,
  ) => void;
  return {
    default: function MockReader(anchor: Comment, props: MockReaderProps) {
      return renderSnippet(anchor, () => props);
    },
  };
});

import App from './App.svelte';
import { clearDiagnostics, exportDiagnostics } from './lib/diagnostics/log';
import {
  clearBootLocaleCache,
  LOCALE_PREFERENCE_KEY,
  setLocalePreference,
} from './lib/i18n/index.svelte';

let target: HTMLDivElement;
let instance: Record<string, unknown> | null = null;

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
  flushSync();
  if (target?.querySelector('[aria-label="Opening Turnleaf"]')) {
    await vi.waitFor(() => {
      expect(target.querySelector('[aria-label="Opening Turnleaf"]')).toBeNull();
    });
  }
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  flushSync();
}

function setInputValue(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

function pasteText(input: HTMLInputElement, text: string): boolean {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, 'clipboardData', {
    value: {
      getData: (type: string) => (type === 'text' || type === 'text/plain' ? text : ''),
    },
  });
  const notCancelled = input.dispatchEvent(event);
  flushSync();
  return notCancelled;
}

function pressAndroidBack(): void {
  for (const listener of [...mocks.backListeners]) {
    listener();
  }
  flushSync();
}

describe('Onboarding, inline Settings address editing, OPDS paste, and Android Back', () => {
  beforeEach(async () => {
    mocks.backListeners.clear();
    mocks.networkListeners.clear();
    await clearDiagnostics();
    mocks.exitApp.mockClear();
    mocks.getServer.mockReset().mockResolvedValue(null);
    mocks.saveServer.mockReset().mockResolvedValue(undefined);
    mocks.removeServer.mockReset().mockResolvedValue(undefined);
    mocks.getPreferences.mockReset().mockResolvedValue(new Map());
    mocks.getPreferencesByPrefix.mockReset().mockResolvedValue(new Map());
    mocks.setPreference.mockReset().mockResolvedValue(undefined);
    mocks.getBooks.mockReset().mockResolvedValue([]);
    mocks.getSyncStatus.mockReset().mockResolvedValue({
      pendingCount: 0,
      failedCount: 0,
      lastError: null,
      lastUpdatedAt: null,
    });
    mocks.reconcileBooks.mockReset().mockResolvedValue(undefined);
    mocks.getApiKey.mockReset().mockResolvedValue(null);
    mocks.saveApiKey.mockReset().mockResolvedValue(undefined);
    mocks.removeApiKey.mockReset().mockResolvedValue(undefined);
    mocks.fetchLatestGithubRelease.mockReset().mockResolvedValue(null);
    mocks.loadTheme.mockReset().mockResolvedValue(true);
    mocks.clearCoverCache.mockReset().mockResolvedValue(undefined);
    mocks.clearDownloadedBooks.mockReset().mockResolvedValue(undefined);
    mocks.getReadingState.mockReset().mockResolvedValue(null);
    mocks.saveLocalProgress.mockReset().mockResolvedValue(undefined);
    mocks.verifyDownloadedEpub.mockReset().mockImplementation(async (path: string) => ({
      relativePath: path,
      webViewUrl: `blob:${path}`,
    }));
    mocks.readerProps = null;
    syncMocks.flushProgress.mockReset().mockResolvedValue(undefined);
    mocks.networkConnected = true;

    Element.prototype.animate = () => {
      let canceled = false;
      const animation = {
        currentTime: 0,
        playState: 'finished',
        effect: null,
        finished: Promise.resolve(),
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
        cancel: () => {
          canceled = true;
        },
      };
      queueMicrotask(() => {
        if (!canceled) animation.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
      });
      return animation as unknown as Animation;
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/Library/libraries')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.endsWith('/api/Health')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ version: '0.8.5' }),
          };
        }
        if (url.endsWith('/api/Account/refresh-account')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ id: 1, username: 'reader' }),
          };
        }
        if (url.includes('/api/Series/v2')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => [],
          };
        }
        return {
          ok: false,
          status: 404,
          headers: { get: () => null },
          json: async () => ({}),
        };
      }) as unknown as typeof fetch,
    );

    target = document.createElement('div');
    document.body.appendChild(target);
  });

  afterEach(async () => {
    if (instance) {
      unmount(instance);
      instance = null;
    }
    target.remove();
    await setLocalePreference('system');
    clearBootLocaleCache();
  });

  it('disables native validation and mobile text corrections, parses OPDS pastes, and accepts bare hosts in Onboarding', async () => {
    instance = mount(App, { target });
    await settle();

    const form = target.querySelector('form')!;
    expect(form.hasAttribute('novalidate')).toBe(true);

    const urlInput = target.querySelector<HTMLInputElement>('input[type="url"]')!;
    const keyInput = target.querySelector<HTMLInputElement>('#kavita-auth-key')!;

    for (const input of [urlInput, keyInput]) {
      expect(input.getAttribute('autocapitalize')).toBe('none');
      expect(input.getAttribute('autocorrect')).toBe('off');
      expect(input.getAttribute('spellcheck')).toBe('false');
    }

    // Paste OPDS URL into empty form -> extracts baseUrl and populates empty key field
    pasteText(urlInput, 'https://books.example.com/kavita/api/opds/opds-token-42');
    expect(urlInput.value).toBe('https://books.example.com/kavita');
    expect(keyInput.value).toBe('opds-token-42');

    // Pasting another OPDS URL when key is non-empty updates baseUrl without overwriting key
    pasteText(urlInput, 'https://mirror.example.com/kavita/api/opds/other-token');
    expect(urlInput.value).toBe('https://mirror.example.com/kavita');
    expect(keyInput.value).toBe('opds-token-42');

    // Bare host with port also submits cleanly without native validation blocking it
    setInputValue(urlInput, '192.168.1.8:5000');
    target.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settle();

    expect(fetch).toHaveBeenCalledWith(
      'https://192.168.1.8:5000/api/Library/libraries',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-api-key': 'opds-token-42' }),
      }),
    );
    expect(mocks.saveServer).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://192.168.1.8:5000',
      }),
      expect.objectContaining({
        serverIdentityBinding: expect.any(String),
        pendingIdentityGate: null,
      }),
    );
  });

  it('marks the server address input invalid with route guidance on HTTP 404 during connection tests', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      status: 404,
      headers: { get: () => null },
      json: async () => ({}),
    } as unknown as Response);

    instance = mount(App, { target });
    await settle();

    const urlInput = target.querySelector<HTMLInputElement>('input[type="url"]')!;
    const keyInput = target.querySelector<HTMLInputElement>('#kavita-auth-key')!;
    setInputValue(urlInput, 'books.example.com/wrong-subpath');
    setInputValue(keyInput, 'valid-key');

    target.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settle();

    expect(urlInput.getAttribute('aria-invalid')).toBe('true');
    expect(keyInput.getAttribute('aria-invalid')).toBeNull();
    expect(target.querySelector('#connection-error')?.textContent).toContain('404');
  });

  it('edits server address inline in Settings, preserves catalog & focus on cancel, and reuses active auth key on save', async () => {
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://192.168.1.8:5000',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue('saved-active-key');
    mocks.getPreferences.mockResolvedValue(
      new Map([
        [
          'serverIdentityBinding',
          JSON.stringify({
            serverId: 'primary',
            accountKey: '1:reader',
            libraryFingerprint: '1:2:books',
            libraries: [{ id: 1, name: 'Books', type: 2 }],
            verifiedAt: '2026-01-01T00:00:00.000Z',
          }),
        ],
      ]),
    );

    instance = mount(App, { target });
    await settle();

    const seriesCallsAfterMount = vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => String(url).includes('/api/Series/v2')).length;
    expect(seriesCallsAfterMount).toBe(1);

    const openSettingsBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Open settings"]',
    )!;
    openSettingsBtn.focus();
    openSettingsBtn.click();
    await settle();

    const replacementKeyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    expect(replacementKeyInput.getAttribute('autocapitalize')).toBe('none');
    expect(replacementKeyInput.getAttribute('autocorrect')).toBe('off');
    expect(replacementKeyInput.getAttribute('spellcheck')).toBe('false');
    expect(replacementKeyInput.closest('form')?.hasAttribute('novalidate')).toBe(true);

    const changeBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Change server address',
    )!;
    changeBtn.focus();
    changeBtn.click();
    await settle();

    // Library remains mounted and focus moves to inline server URL input
    expect(target.querySelector('[aria-label="Open settings"]')).not.toBeNull();
    const inlineUrlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    expect(inlineUrlInput).not.toBeNull();
    expect(document.activeElement).toBe(inlineUrlInput);
    expect(inlineUrlInput.getAttribute('autocapitalize')).toBe('none');
    expect(inlineUrlInput.getAttribute('autocorrect')).toBe('off');
    expect(inlineUrlInput.getAttribute('spellcheck')).toBe('false');
    expect(inlineUrlInput.closest('form')?.hasAttribute('novalidate')).toBe(true);

    // Cancel inline edit -> keeps Library & Settings mounted, skips catalog reload, restores focus
    setInputValue(inlineUrlInput, 'books.example.com');
    const cancelBtn = Array.from(
      inlineUrlInput.closest('form')!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.trim() === 'Cancel')!;
    cancelBtn.click();
    await settle();

    const seriesCallsAfterCancel = vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => String(url).includes('/api/Series/v2')).length;
    expect(seriesCallsAfterCancel).toBe(seriesCallsAfterMount);

    const restoredChangeBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Change server address',
    )!;
    expect(document.activeElement).toBe(restoredChangeBtn);
    expect(document.activeElement).not.toBe(document.body);

    // Reopen inline edit: cross-origin change with blank replacement key reuses saved-active-key,
    // keeps address errors scoped to #settings-address-error without invalidating #replacement-api-key,
    // shows verified cross-origin continuity copy with Keep saved library focused first, and reverts cleanly on Cancel
    restoredChangeBtn.click();
    await settle();

    vi.mocked(fetch).mockClear();
    const reopenedUrlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    setInputValue(reopenedUrlInput, 'https://books.example.com/preferences#clients');
    expect(replacementKeyInput.value).toBe('');

    // First simulate a 401 auth rejection on the cross-origin candidate: error stays in #settings-address-error
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 401,
      headers: { get: () => null },
      json: async () => ({ message: 'Unauthorized' }),
    } as unknown as Response);

    reopenedUrlInput
      .closest('form')!
      .querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click();
    await settle();

    expect(fetch).toHaveBeenCalledWith(
      'https://books.example.com/api/Library/libraries',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-api-key': 'saved-active-key' }),
      }),
    );
    expect(replacementKeyInput.getAttribute('aria-invalid')).toBeNull();
    expect(replacementKeyInput.getAttribute('aria-describedby')).toBeNull();
    expect(target.querySelector('#settings-address-error')?.textContent).toContain(
      'Kavita rejected this auth key.',
    );

    // Next submit succeeds and opens Continuity confirmation showing both origins, account, libraries, and counts
    vi.mocked(fetch).mockClear();
    reopenedUrlInput
      .closest('form')!
      .querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click();
    await settle();

    const continuityDialog = target.querySelector('[role="alertdialog"]');
    expect(continuityDialog).not.toBeNull();
    expect(continuityDialog?.textContent).toContain('Keep your saved library or reset local data?');
    expect(continuityDialog?.textContent).toContain('https://192.168.1.8:5000');
    expect(continuityDialog?.textContent).toContain('https://books.example.com');
    expect(continuityDialog?.textContent).toContain('reader');
    expect(continuityDialog?.textContent).toContain('Books');
    expect(document.activeElement?.textContent?.trim()).toBe('Keep saved library');
    expect(mocks.saveServer).not.toHaveBeenCalled();

    // Cancel Continuity dialog -> reverts uncommitted inline edits and restores focus cleanly
    Array.from(continuityDialog!.querySelectorAll<HTMLButtonElement>('button'))
      .find((btn) => btn.textContent?.trim() === 'Cancel')!
      .click();
    await settle();

    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    expect(target.querySelector('#settings-server-url')).toBeNull();
    expect(mocks.saveServer).not.toHaveBeenCalled();
    expect(target.textContent).toContain('https://192.168.1.8:5000');
    expect(replacementKeyInput.value).toBe('');

    const changeBtnAfterContinuityCancel = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Change server address',
    )!;
    expect(document.activeElement).toBe(changeBtnAfterContinuityCancel);

    // Same-origin subpath update with blank replacement key reuses saved-active-key and normalizes UI routes
    changeBtnAfterContinuityCancel.click();
    await settle();
    vi.mocked(fetch).mockClear();
    const sameOriginUrlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    setInputValue(sameOriginUrlInput, 'https://192.168.1.8:5000/kavita/preferences#clients');
    sameOriginUrlInput
      .closest('form')!
      .querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click();
    await settle();

    expect(fetch).toHaveBeenCalledWith(
      'https://192.168.1.8:5000/kavita/api/Library/libraries',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-api-key': 'saved-active-key' }),
      }),
    );
    expect(mocks.saveServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'primary',
        baseUrl: 'https://192.168.1.8:5000/kavita',
      }),
      expect.objectContaining({
        staleCredentialRefs: ['server_primary_api_key'],
        serverIdentityBinding: expect.any(String),
        pendingIdentityGate: null,
      }),
    );
    expect(target.textContent).toContain('https://192.168.1.8:5000/kavita');
    expect(document.activeElement).not.toBe(document.body);
  });

  it('steps Android Back through inline Settings edit, Settings dialog, and app exit cleanly', async () => {
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://books.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue('saved-active-key');

    instance = mount(App, { target });
    await settle();

    const openSettingsBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Open settings"]',
    )!;
    openSettingsBtn.focus();
    openSettingsBtn.click();
    await settle();

    const changeBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Change server address',
    )!;
    changeBtn.focus();
    changeBtn.click();
    await settle();

    expect(target.querySelector('#settings-server-url')).not.toBeNull();

    // 1st Back: cancels inline address editing and restores focus inside Settings
    pressAndroidBack();
    await settle();
    expect(target.querySelector('#settings-server-url')).toBeNull();
    expect(target.querySelector('#library-settings-title')).not.toBeNull();
    expect(document.activeElement?.textContent?.trim()).toBe('Change server address');
    expect(mocks.exitApp).not.toHaveBeenCalled();

    // Open Delete server confirmation, then press Back -> cancels confirmation before closing Settings
    const deleteServerBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Delete server',
    )!;
    const cancelOtherFocusBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Clear cover cache',
    )!;
    deleteServerBtn.click();
    await settle();
    cancelOtherFocusBtn.focus();
    const confirmHeading = Array.from(target.querySelectorAll('h2, p')).find(
      (node) => node.textContent?.trim() === 'Delete this server?',
    )!;
    expect(confirmHeading).toBeTruthy();
    expect(confirmHeading.parentElement?.hasAttribute('inert')).toBe(false);

    pressAndroidBack();
    await settle();
    expect(!confirmHeading.isConnected || confirmHeading.parentElement?.hasAttribute('inert')).toBe(
      true,
    );
    expect(
      target
        .querySelector('#library-settings-title')
        ?.closest('[role="dialog"]')
        ?.hasAttribute('inert'),
    ).toBe(false);
    expect(document.activeElement).toBe(deleteServerBtn);
    expect(mocks.exitApp).not.toHaveBeenCalled();

    // Next Back: closes Settings and restores focus to Open settings button
    pressAndroidBack();
    await settle();
    expect(document.activeElement).toBe(openSettingsBtn);
    expect(mocks.exitApp).not.toHaveBeenCalled();

    // Final Back: exits Turnleaf cleanly via App.svelte
    pressAndroidBack();
    await settle();
    expect(mocks.exitApp).toHaveBeenCalledTimes(1);
  });

  it('handles Android Back during startup recovery and top-level onboarding without stalling', async () => {
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://books.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockRejectedValueOnce(new Error('Keystore locked'));

    instance = mount(App, { target });
    await settle();

    // Dismiss startup error to enter startup recovery
    const enterKeyBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Enter auth key',
    )!;
    enterKeyBtn.click();
    await settle();

    const changeAddressToggle = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Change server address',
    )!;
    changeAddressToggle.click();
    await settle();

    expect(target.querySelector('input[type="url"]')).not.toBeNull();

    // 1st Back during startup recovery returns to saved address prompt and restores focus
    pressAndroidBack();
    await settle();
    expect(target.querySelector('input[type="url"]')).toBeNull();
    expect(document.activeElement?.textContent?.trim()).toBe('Change server address');
    expect(mocks.exitApp).not.toHaveBeenCalled();

    // 2nd Back returns to the offline library, then Back exits Turnleaf.
    pressAndroidBack();
    await settle();
    expect(target.querySelector('[data-credential-alert]')).not.toBeNull();
    expect(mocks.exitApp).not.toHaveBeenCalled();
    pressAndroidBack();
    await settle();
    expect(mocks.exitApp).toHaveBeenCalledTimes(1);
  });

  it('supports OPDS paste, plain HTTP confirmation, and rollback in inline Settings address editing', async () => {
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://old.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue('saved-active-key');

    instance = mount(App, { target });
    await settle();

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await settle();

    const changeBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Change server address',
    )!;
    changeBtn.click();
    await settle();

    const inlineUrlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    const replacementKeyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    const inlineForm = inlineUrlInput.closest('form')!;
    const submitBtn = inlineForm.querySelector<HTMLButtonElement>('button[type="submit"]')!;

    // Plain HTTP requires explicit allowHttp confirmation
    setInputValue(inlineUrlInput, 'http://192.168.1.9:5000');
    submitBtn.click();
    await settle();
    expect(inlineUrlInput.getAttribute('aria-invalid')).toBe('true');
    expect(target.querySelector('#settings-address-error')?.textContent).toContain(
      'unencrypted HTTP',
    );
    expect(mocks.saveServer).not.toHaveBeenCalled();

    // Pasting an OPDS URL extracts baseUrl and populates blank replacement key
    pasteText(inlineUrlInput, 'https://books.example.com/kavita/api/opds/pasted-settings-key');
    expect(inlineUrlInput.value).toBe('https://books.example.com/kavita');
    expect(replacementKeyInput.value).toBe('pasted-settings-key');

    // Simulate saveServer failure -> rolls back rotated key and preserves old server
    mocks.saveServer.mockRejectedValueOnce(new Error('SQLite busy'));
    submitBtn.click();
    await settle();

    const keepSavedLibrary = () =>
      Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
        (button) => button.textContent?.trim() === 'Keep saved library',
      )!;
    keepSavedLibrary().click();
    await settle();

    const rotatedRef = mocks.saveApiKey.mock.calls[0]?.[0];
    expect(rotatedRef).toBeTruthy();
    expect(rotatedRef).not.toBe('server_primary_api_key');
    expect(mocks.removeApiKey).toHaveBeenCalledWith(rotatedRef);
    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'saved connection and auth key were left in place',
    );
    expect(target.textContent).toContain('https://old.example.com');

    // Retry succeeds, persists verify-catalog gate first, then clears gate after catalog verification
    keepSavedLibrary().click();
    await settle();

    expect(mocks.saveServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'primary',
        baseUrl: 'https://books.example.com/kavita',
      }),
      expect.objectContaining({
        staleCredentialRefs: ['server_primary_api_key'],
        pendingIdentityGate: expect.stringContaining('"reason":"verify-catalog"'),
      }),
    );
    expect(mocks.saveServer).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'primary',
        baseUrl: 'https://books.example.com/kavita',
      }),
      expect.objectContaining({
        serverIdentityBinding: expect.any(String),
        pendingIdentityGate: null,
      }),
    );
    expect(mocks.saveServer.mock.calls.at(-1)?.[0]?.baseUrl).not.toContain('pasted-settings-key');
  });

  it('registers a single native backButton listener, consumes Back while busy, and redacts OPDS tokens from diagnostics', async () => {
    let resolveAuthCheck!: (response: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveAuthCheck = resolve;
        }),
    );

    instance = mount(App, { target });
    await settle();
    expect(mocks.backListeners.size).toBe(1);

    const urlInput = target.querySelector<HTMLInputElement>('input[type="url"]')!;
    pasteText(urlInput, 'https://secret-host.example.com/kavita/api/opds/ultra-secret-opds-token');

    target.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    flushSync();

    // Pressing Back while connection verification is busy must neither exit nor reset inputs
    pressAndroidBack();
    await settle();
    expect(mocks.exitApp).not.toHaveBeenCalled();

    resolveAuthCheck({
      ok: false,
      status: 401,
      headers: { get: () => null },
      json: async () => ({ message: 'Unauthorized ultra-secret-opds-token' }),
    } as unknown as Response);
    await settle();

    const exported = exportDiagnostics({ appVersion: '0.3.5', platform: 'web' });
    expect(exported).toContain('endpoint=/api/Library/libraries status=401');
    expect(exported).not.toContain('ultra-secret-opds-token');
    expect(exported).not.toContain('secret-host.example.com');
  });

  it('sends zero authenticated requests after offline transition even when preceded by a cellular handoff event', async () => {
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://books.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.5',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue('saved-active-key');

    instance = mount(App, { target });
    await settle();
    expect(mocks.backListeners.size).toBe(1);

    vi.mocked(fetch).mockClear();

    // Simulate Wi-Fi disabling first (brief cellular connected event while already online)
    for (const listener of mocks.networkListeners) {
      listener({ connected: true, connectionType: 'cellular' });
    }
    // Immediately followed by mobile data disabling (full offline)
    mocks.networkConnected = false;
    for (const listener of mocks.networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    await settle();

    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps the new connection active, records diagnostics, and surfaces a retryable cleanup warning when old-key removal fails', async () => {
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://old.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue('saved-active-key');

    instance = mount(App, { target });
    await settle();

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await settle();

    const changeBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Change server address',
    )!;
    changeBtn.click();
    await settle();

    const inlineUrlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    const replacementKeyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    setInputValue(inlineUrlInput, 'https://new.example.com/kavita');
    setInputValue(replacementKeyInput, 'rotated-active-key');

    // Old credential removal rejects after new credential + server are saved
    mocks.removeApiKey.mockRejectedValueOnce(new Error('SecureStorage remove failed'));
    vi.mocked(fetch).mockClear();

    inlineUrlInput
      .closest('form')!
      .querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click();
    await settle();

    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((button) => button.textContent?.trim() === 'Keep saved library')!
      .click();
    await settle();

    // New connection is saved and active (catalog refresh hits the new server with the new key)
    const savedServer = mocks.saveServer.mock.calls.at(-1)?.[0] as {
      baseUrl: string;
      credentialRef: string;
    };
    expect(savedServer.baseUrl).toBe('https://new.example.com/kavita');
    expect(savedServer.credentialRef).not.toBe('server_primary_api_key');
    expect(fetch).toHaveBeenCalledWith(
      'https://new.example.com/kavita/api/Series/v2?PageNumber=1&PageSize=500',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-api-key': 'rotated-active-key' }),
      }),
    );
    expect(target.textContent).toContain('https://new.example.com/kavita');

    // Cleanup failure is recorded in diagnostics and surfaced with a retry warning in Settings
    const exported = exportDiagnostics({ appVersion: '0.3.5', platform: 'android' });
    expect(exported).toContain(
      'startup endpoint=local/credentials detail=credential-cleanup-failed',
    );
    const settingsWarning = target.querySelector('#settings-credential-cleanup-warning');
    expect(settingsWarning?.textContent).toContain(
      'previous auth key could not be removed from this device',
    );
    expect(mocks.setPreference).toHaveBeenCalledWith(
      'staleCredentialRefs',
      JSON.stringify(['server_primary_api_key']),
    );

    // Closing Settings keeps the warning visible and retryable in the Library view
    pressAndroidBack();
    await settle();
    expect(target.querySelector('#library-settings-title')).toBeNull();
    expect(target.textContent).toContain('previous auth key could not be removed from this device');

    const retryBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Retry cleanup',
    )!;
    expect(retryBtn).toBeTruthy();

    // Retry cleanup removes the stale credentialRef without touching the new credentialRef
    retryBtn.focus();
    retryBtn.click();
    await settle();

    expect(mocks.removeApiKey).toHaveBeenCalledTimes(2);
    expect(mocks.removeApiKey).toHaveBeenLastCalledWith('server_primary_api_key');
    expect(mocks.removeApiKey).not.toHaveBeenCalledWith(savedServer.credentialRef);
    expect(mocks.setPreference).toHaveBeenLastCalledWith('staleCredentialRefs', '[]');
    expect(target.textContent).not.toContain(
      'previous auth key could not be removed from this device',
    );
    expect(target.textContent).toContain('Previous auth key removed from this device.');
    expect(document.activeElement).not.toBe(document.body);
  });

  it('drains an in-flight progress sync before persisting replacement credentials and records failed cleanup before post-rotate sync', async () => {
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://old.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue('saved-active-key');

    let finishOldSync: (() => void) | undefined;
    let finishPostRotateSync: (() => void) | undefined;
    syncMocks.flushProgress
      .mockImplementationOnce(() => new Promise<void>((resolve) => (finishOldSync = resolve)))
      .mockImplementationOnce(
        () => new Promise<void>((resolve) => (finishPostRotateSync = resolve)),
      );

    instance = mount(App, { target });
    await settle();
    expect(finishOldSync).toBeDefined();

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await settle();
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    await settle();

    setInputValue(
      target.querySelector<HTMLInputElement>('#settings-server-url')!,
      'https://new.example.com',
    );
    setInputValue(
      target.querySelector<HTMLInputElement>('#replacement-api-key')!,
      'rotated-active-key',
    );
    mocks.removeApiKey.mockRejectedValueOnce(new Error('SecureStorage remove failed'));
    target
      .querySelector<HTMLInputElement>('#settings-server-url')!
      .closest('form')!
      .querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click();
    await settle();

    // Replacement credentials and server_config MUST NOT be persisted while old sync is still draining
    expect(mocks.saveApiKey).not.toHaveBeenCalled();
    expect(mocks.saveServer).not.toHaveBeenCalled();

    // Once old sync drains, credentials rotate and staleCredentialRefs is persisted even while post-rotate sync is still pending
    finishOldSync!();
    await settle();

    expect(mocks.saveApiKey).toHaveBeenCalledOnce();
    expect(mocks.saveServer).toHaveBeenCalledOnce();
    expect(mocks.setPreference).toHaveBeenCalledWith(
      'staleCredentialRefs',
      JSON.stringify(['server_primary_api_key']),
    );
    expect(target.querySelector('#settings-credential-cleanup-warning')?.textContent).toContain(
      'previous auth key could not be removed from this device',
    );

    finishPostRotateSync?.();
    await settle();
    expect(target.querySelector('#settings-credential-cleanup-warning')?.textContent).toContain(
      'previous auth key could not be removed from this device',
    );
  });

  it('keeps the reconnected library active and surfaces retryable cleanup warning if old-key deletion fails during Onboarding address change', async () => {
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://old.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue(null);
    mocks.removeApiKey.mockRejectedValueOnce(new Error('SecureStorage remove failed'));

    instance = mount(App, { target });
    await settle();
    Array.from(target.querySelectorAll<HTMLButtonElement>('[data-credential-alert] button'))
      .find((button) => button.textContent?.trim() === 'Enter auth key')!
      .click();
    await settle();

    const changeAddressToggle = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Change server address',
    )!;
    changeAddressToggle.click();
    await settle();

    const urlInput = target.querySelector<HTMLInputElement>('input[type="url"]')!;
    const keyInput = target.querySelector<HTMLInputElement>('#kavita-auth-key')!;
    setInputValue(urlInput, 'https://reconnected.example.com');
    setInputValue(keyInput, 'reconnected-key');

    target.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settle();

    // Library mounts with the new connection active while surfacing the retry warning
    expect(target.querySelector('[aria-label="Open settings"]')).not.toBeNull();
    const reconnectedServer = mocks.saveServer.mock.calls.at(-1)?.[0] as {
      id: string;
      baseUrl: string;
    };
    expect(reconnectedServer.baseUrl).toBe('https://reconnected.example.com');
    expect(reconnectedServer.id).toBe('primary');
    expect(syncMocks.flushProgress).toHaveBeenCalledWith(expect.anything(), reconnectedServer.id);
    expect(fetch).toHaveBeenCalledWith(
      'https://reconnected.example.com/api/Series/v2?PageNumber=1&PageSize=500',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-api-key': 'reconnected-key' }),
      }),
    );
    expect(target.textContent).toContain('previous auth key could not be removed from this device');

    const retryBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Retry cleanup',
    )!;
    retryBtn.click();
    await settle();

    expect(mocks.removeApiKey).toHaveBeenLastCalledWith('server_primary_api_key');
    expect(target.textContent).toContain('Previous auth key removed from this device.');
  });

  it('surfaces setPreference failures when persisting or clearing stale credential references and clears them on Delete server', async () => {
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://old.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue('saved-active-key');

    instance = mount(App, { target });
    await settle();

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await settle();
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    await settle();

    setInputValue(
      target.querySelector<HTMLInputElement>('#settings-server-url')!,
      'https://old.example.com/kavita',
    );
    mocks.removeApiKey.mockRejectedValueOnce(new Error('Keystore locked'));
    let failNextStalePersist = true;
    mocks.setPreference.mockImplementation(async (key: string) => {
      if (key === 'staleCredentialRefs' && failNextStalePersist) {
        failNextStalePersist = false;
        throw new Error('SQLite write failed');
      }
    });

    target
      .querySelector<HTMLInputElement>('#settings-server-url')!
      .closest('form')!
      .querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click();
    await settle();

    expect(target.querySelector('#settings-credential-cleanup-warning')?.textContent).toContain(
      'could not be removed or recorded for later cleanup',
    );
    expect(exportDiagnostics({ appVersion: '0.3.5', platform: 'android' })).toContain(
      'startup endpoint=local/database detail=stale-credential-persist-failed',
    );

    // Next retry removes the key, but clearing local status in preferences rejects once
    failNextStalePersist = true;
    target.querySelector<HTMLButtonElement>('#settings-credential-cleanup-warning button')!.click();
    await settle();

    expect(target.querySelector('#settings-credential-cleanup-warning')?.textContent).toContain(
      'local cleanup status could not be saved',
    );

    // Delete server removes any remaining stale refs and clears staleCredentialRefs preference
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Delete server')!
      .click();
    await settle();
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Delete now')!
      .click();
    await settle();

    expect(mocks.setPreference).toHaveBeenCalledWith('staleCredentialRefs', '[]');
    expect(mocks.removeServer).toHaveBeenCalledWith('primary');
  });

  it('localizes inline Settings address editing and 404 route guidance in Simplified Chinese (zh-Hans)', async () => {
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://old.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue('saved-active-key');
    mocks.getPreferences.mockResolvedValue(new Map([[LOCALE_PREFERENCE_KEY, 'zh-Hans']]));

    instance = mount(App, { target });
    await vi.waitFor(() => {
      expect(target.querySelector<HTMLButtonElement>('[aria-label="打开设置"]')).not.toBeNull();
    });

    target.querySelector<HTMLButtonElement>('[aria-label="打开设置"]')!.click();
    await settle();

    const changeBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === '更改服务器地址',
    )!;
    expect(changeBtn).toBeTruthy();
    changeBtn.click();
    await settle();

    expect(target.textContent).toContain('新的 Kavita 服务器地址');
    expect(target.textContent).toContain('保存地址');

    setInputValue(
      target.querySelector<HTMLInputElement>('#settings-server-url')!,
      'https://old.example.com/missing-route',
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 404,
        headers: { get: () => null },
        json: async () => ({}),
      })) as unknown as typeof fetch,
    );

    target
      .querySelector<HTMLInputElement>('#settings-server-url')!
      .closest('form')!
      .querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click();
    await settle();

    expect(target.querySelector('#settings-address-error')?.textContent).toContain(
      '在此地址未找到 Kavita API (404)',
    );
  });

  it('persists pendingServerIdentityGate atomically before activation, honors it across app restart, and rotates on post-restart mismatch', async () => {
    const persistedPrefs = new Map<string, string>([
      [
        'serverIdentityBinding',
        JSON.stringify({
          serverId: 'primary',
          accountKey: '1:reader',
          libraryFingerprint: '1:2:books',
          libraries: [{ id: 1, name: 'Books', type: 2 }],
          verifiedAt: '2026-09-01T00:00:00.000Z',
        }),
      ],
    ]);
    let persistedServer = {
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://books.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.5',
      lastConnectedAt: '2026-09-01T00:00:00.000Z',
    };
    const savedBooksByServer = new Map<string, Array<Record<string, unknown>>>([
      [
        'primary',
        [
          {
            id: 'primary:1:10',
            serverId: 'primary',
            libraryId: 1,
            seriesId: 1,
            volumeId: 1,
            chapterId: 10,
            title: 'The Left Hand of Darkness',
            author: 'Ursula K. Le Guin',
            series: 'Hainish Cycle',
            descriptionHtml: null,
            format: 'epub',
            pages: 100,
            pagesRead: 40,
            createdAt: '2026-09-01T00:00:00.000Z',
            lastReadAt: null,
            downloadPath: 'books/primary-1-10.epub',
            downloadStatus: 'available',
            fileSize: 2048,
          },
        ],
      ],
    ]);

    mocks.getServer.mockImplementation(async () => ({ ...persistedServer }));
    mocks.getApiKey.mockResolvedValue('saved-active-key');
    mocks.getPreferences.mockImplementation(async (keys: string[]) => {
      const result = new Map<string, string>();
      for (const key of keys) {
        const value = persistedPrefs.get(key);
        if (value !== undefined) result.set(key, value);
      }
      return result;
    });
    mocks.setPreference.mockImplementation(async (key: string, value: string) => {
      persistedPrefs.set(key, value);
    });
    mocks.getBooks.mockImplementation(async (serverId: string) => [
      ...(savedBooksByServer.get(serverId) ?? []),
    ]);
    mocks.saveServer.mockImplementation(
      async (
        next: typeof persistedServer,
        options?: {
          replaceServerId?: string;
          serverIdentityBinding?: string | null;
          pendingIdentityGate?: string | null;
        },
      ) => {
        persistedServer = { ...next };
        if (options?.replaceServerId && options.replaceServerId !== next.id) {
          savedBooksByServer.delete(options.replaceServerId);
        }
        if (options?.serverIdentityBinding !== undefined) {
          if (options.serverIdentityBinding === null) {
            persistedPrefs.delete('serverIdentityBinding');
          } else {
            persistedPrefs.set('serverIdentityBinding', options.serverIdentityBinding);
          }
        }
        if (options?.pendingIdentityGate !== undefined) {
          if (options.pendingIdentityGate === null) {
            persistedPrefs.delete('pendingServerIdentityGate');
          } else {
            persistedPrefs.set('pendingServerIdentityGate', options.pendingIdentityGate);
          }
        }
      },
    );

    let releaseGatedDetail!: () => void;
    let gatedAccount = { id: 1, username: 'reader' };
    const noHeaders = { get: (): string | null => null };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/Library/libraries')) {
          return {
            ok: true,
            status: 200,
            headers: noHeaders,
            json: async () => [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.endsWith('/api/Health')) {
          return {
            ok: true,
            status: 200,
            headers: noHeaders,
            json: async () => ({ version: '0.8.8' }),
          };
        }
        if (url.endsWith('/api/Account/refresh-account')) {
          return {
            ok: true,
            status: 200,
            headers: noHeaders,
            json: async () =>
              url.includes('/kavita/') || url.includes('/other/')
                ? gatedAccount
                : { id: 1, username: 'reader' },
          };
        }
        if (url.includes('/api/Series/v2')) {
          return {
            ok: true,
            status: 200,
            headers: noHeaders,
            json: async () => [
              {
                id: 1,
                libraryId: 1,
                name: 'The Left Hand of Darkness',
                format: 3,
                pages: 100,
                pagesRead: 40,
              },
            ],
          };
        }
        if (
          url.includes('/kavita/api/Series/series-detail') ||
          url.includes('/other/api/Series/series-detail')
        ) {
          await new Promise<void>((resolve) => {
            releaseGatedDetail = resolve;
          });
          return {
            ok: true,
            status: 200,
            headers: noHeaders,
            json: async () => ({
              volumes: [
                {
                  id: 1,
                  chapters: [
                    {
                      id: 10,
                      volumeId: 1,
                      title: 'The Left Hand of Darkness',
                      titleName: 'The Left Hand of Darkness',
                      pages: 100,
                      pagesRead: 40,
                      format: 3,
                      files: [{ id: 1, format: 3, extension: '.epub', bytes: 2048 }],
                    },
                  ],
                },
              ],
            }),
          };
        }
        if (url.includes('/api/Series/series-detail')) {
          return {
            ok: true,
            status: 200,
            headers: noHeaders,
            json: async () => ({
              volumes: [
                {
                  id: 1,
                  chapters: [
                    {
                      id: 10,
                      volumeId: 1,
                      title: 'The Left Hand of Darkness',
                      titleName: 'The Left Hand of Darkness',
                      pages: 100,
                      pagesRead: 40,
                      format: 3,
                      files: [{ id: 1, format: 3, extension: '.epub', bytes: 2048 }],
                    },
                  ],
                },
              ],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: noHeaders,
          blob: async () => new Blob(['cover']),
          json: async () => ({}),
        };
      }) as unknown as typeof fetch,
    );

    instance = mount(App, { target });
    await settle();

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await settle();
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    await settle();

    syncMocks.flushProgress.mockClear();
    mocks.getBooks.mockRejectedValueOnce(new Error('SQLite busy'));
    setInputValue(
      target.querySelector<HTMLInputElement>('#settings-server-url')!,
      'https://books.example.com/kavita',
    );
    target
      .querySelector<HTMLInputElement>('#settings-server-url')!
      .closest('form')!
      .querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click();
    await settle();

    // 1. Pending gate was atomically committed BEFORE verification completed, and survives app restart
    expect(persistedPrefs.get('pendingServerIdentityGate')).toContain('"serverId":"primary"');
    expect(syncMocks.flushProgress).not.toHaveBeenCalled();

    unmount(instance);
    instance = null;
    target.innerHTML = '';

    // Restarting offline while pendingServerIdentityGate is unresolved keeps downloaded books readable offline
    // while pausing progress uploads until continuity is confirmed
    mocks.networkConnected = false;
    instance = mount(App, { target });
    await settle();
    expect(syncMocks.flushProgress).not.toHaveBeenCalled();
    expect(target.textContent).toContain('The Left Hand of Darkness');
    expect(target.querySelector('[data-book-open]')).not.toBeNull();
    expect(target.textContent).toContain('No network connection. Showing your saved library.');

    unmount(instance);
    instance = null;
    target.innerHTML = '';
    mocks.networkConnected = true;

    instance = mount(App, { target });
    await settle();
    expect(syncMocks.flushProgress).not.toHaveBeenCalled();
    expect(target.querySelector('[data-book-open]')).not.toBeNull();

    // Matching account + catalog after restart clears the gate and flushes 'primary' progress
    releaseGatedDetail();
    await settle();
    expect(persistedServer.id).toBe('primary');
    expect(persistedPrefs.has('pendingServerIdentityGate')).toBe(false);
    expect(syncMocks.flushProgress).toHaveBeenCalledWith(expect.anything(), 'primary');

    // 2. Second address update + restart where post-restart account identity differs prompts before rotating namespace
    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await settle();
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    await settle();

    syncMocks.flushProgress.mockClear();
    mocks.getBooks.mockRejectedValueOnce(new Error('SQLite busy'));
    setInputValue(
      target.querySelector<HTMLInputElement>('#settings-server-url')!,
      'https://books.example.com/other',
    );
    target
      .querySelector<HTMLInputElement>('#settings-server-url')!
      .closest('form')!
      .querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click();
    await settle();

    expect(persistedPrefs.get('pendingServerIdentityGate')).toContain('"serverId":"primary"');
    expect(syncMocks.flushProgress).not.toHaveBeenCalled();

    unmount(instance);
    instance = null;
    target.innerHTML = '';

    gatedAccount = { id: 2, username: 'different-reader' };
    instance = mount(App, { target });
    await settle();
    expect(syncMocks.flushProgress).not.toHaveBeenCalled();

    releaseGatedDetail();
    await settle();

    // Destructive rotation waits for explicit user confirmation
    expect(persistedServer.id).toBe('primary');
    expect(mocks.clearDownloadedBooks).not.toHaveBeenCalled();
    expect(target.textContent).toContain('Reset local library for this account?');
    const confirmResetBtn = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Reset local data',
    )!;
    expect(confirmResetBtn).toBeTruthy();
    confirmResetBtn.click();
    await settle();
    expect(target.textContent).toContain('Confirm local data reset?');
    expect(target.textContent).toContain(
      'local books, downloads, bookmarks, highlights, notes, and unsynced progress',
    );
    Array.from(target.querySelectorAll<HTMLButtonElement>('button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    await settle();

    expect(persistedServer.id).not.toBe('primary');
    expect(persistedPrefs.has('pendingServerIdentityGate')).toBe(false);
    expect(syncMocks.flushProgress).not.toHaveBeenCalledWith(expect.anything(), 'primary');
    expect(mocks.clearDownloadedBooks).toHaveBeenCalledWith({
      serverId: 'primary',
      trackedPaths: ['books/primary-1-10.epub'],
    });
  });

  it('rotates namespace during Onboarding same-address key replacement when catalog matches but account identity differs', async () => {
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://books.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.5',
      lastConnectedAt: '2026-09-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue(null);
    mocks.getPreferences.mockResolvedValue(
      new Map([
        [
          'serverIdentityBinding',
          JSON.stringify({
            serverId: 'primary',
            accountKey: '1:alice',
            libraryFingerprint: '1:2:books',
            libraries: [{ id: 1, name: 'Books', type: 2 }],
            verifiedAt: '2026-09-01T00:00:00.000Z',
          }),
        ],
      ]),
    );
    mocks.getBooks.mockResolvedValue([
      {
        id: 'primary:1:10',
        serverId: 'primary',
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 10,
        title: 'The Left Hand of Darkness',
        author: 'Ursula K. Le Guin',
        series: 'Hainish Cycle',
        descriptionHtml: null,
        format: 'epub',
        pages: 100,
        pagesRead: 50,
        createdAt: '2026-09-01T00:00:00.000Z',
        lastReadAt: null,
        downloadPath: 'books/primary-1-10.epub',
        downloadStatus: 'available',
        fileSize: 2048,
      },
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/Library/libraries')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.endsWith('/api/Health')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ version: '0.8.8' }),
          };
        }
        if (url.endsWith('/api/Account/refresh-account')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ id: 2, username: 'bob' }),
          };
        }
        if (url.includes('/api/Series/v2')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => [],
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({}),
        };
      }) as unknown as typeof fetch,
    );

    instance = mount(App, { target });
    await settle();
    Array.from(target.querySelectorAll<HTMLButtonElement>('[data-credential-alert] button'))
      .find((button) => button.textContent?.trim() === 'Enter auth key')!
      .click();
    await settle();

    // Same-address Onboarding reconnect (without clicking "Change server address")
    expect(target.querySelector('input[type="url"]')).toBeNull();
    setInputValue(target.querySelector<HTMLInputElement>('#kavita-auth-key')!, 'bob-key');
    target.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settle();

    // Prompts before wiping local data; cancelling keeps saved data untouched
    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Reset local library for this account?',
    );
    expect(mocks.saveServer).not.toHaveBeenCalled();
    expect(mocks.clearDownloadedBooks).not.toHaveBeenCalled();

    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Cancel')!
      .click();
    await settle();
    expect(mocks.saveServer).not.toHaveBeenCalled();

    // Re-submit and confirm reset -> rotates namespace and removes old EPUBs
    target.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settle();
    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    await settle();
    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Confirm local data reset?',
    );
    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    await settle();

    const saved = mocks.saveServer.mock.calls.at(-1) as [
      { id: string; baseUrl: string },
      { replaceServerId?: string; pendingIdentityGate?: string | null },
    ];
    expect(saved[0].baseUrl).toBe('https://books.example.com');
    expect(saved[0].id).not.toBe('primary');
    expect(saved[1]).toMatchObject({
      replaceServerId: 'primary',
      pendingIdentityGate: null,
    });
    expect(mocks.clearCoverCache).toHaveBeenCalledWith('primary');
    expect(mocks.clearDownloadedBooks).toHaveBeenCalledWith({
      serverId: 'primary',
      trackedPaths: ['books/primary-1-10.epub'],
    });
    expect(syncMocks.flushProgress).not.toHaveBeenCalledWith(expect.anything(), 'primary');
  });

  it('offers keep-or-reset confirmation during Onboarding reconnect when refresh-account returns 403', async () => {
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://books.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.5',
      lastConnectedAt: '2026-09-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue(null);
    mocks.getPreferences.mockResolvedValue(new Map());
    mocks.getBooks.mockResolvedValue([
      {
        id: 'primary:1:10',
        serverId: 'primary',
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 10,
        title: 'The Dispossessed',
        author: 'Ursula K. Le Guin',
        series: 'Hainish Cycle',
        descriptionHtml: null,
        format: 'epub',
        pages: 100,
        pagesRead: 30,
        createdAt: '2026-09-01T00:00:00.000Z',
        lastReadAt: null,
        downloadPath: 'books/primary-1-10.epub',
        downloadStatus: 'available',
        fileSize: 2048,
      },
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/Library/libraries')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.endsWith('/api/Health')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ version: '0.8.8' }),
          };
        }
        if (url.endsWith('/api/Account/refresh-account')) {
          return {
            ok: false,
            status: 403,
            headers: { get: () => null },
            json: async () => ({}),
          };
        }
        if (url.includes('/api/Series/v2')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => [],
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({}),
        };
      }) as unknown as typeof fetch,
    );

    instance = mount(App, { target });
    await settle();
    Array.from(target.querySelectorAll<HTMLButtonElement>('[data-credential-alert] button'))
      .find((button) => button.textContent?.trim() === 'Enter auth key')!
      .click();
    await settle();

    setInputValue(target.querySelector<HTMLInputElement>('#kavita-auth-key')!, 'restricted-key');
    target.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settle();

    const dialog = target.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Keep your saved library or reset local data?');
    expect(mocks.saveServer).not.toHaveBeenCalled();

    Array.from(dialog!.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Keep saved library')!
      .click();
    await settle();

    expect(mocks.saveServer).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'primary', baseUrl: 'https://books.example.com' }),
      expect.objectContaining({
        serverIdentityBinding: expect.stringContaining('"serverId":"primary"'),
        pendingIdentityGate: null,
      }),
    );
    expect(mocks.clearDownloadedBooks).not.toHaveBeenCalled();
    expect(syncMocks.flushProgress).toHaveBeenCalledWith(expect.anything(), 'primary');
  });

  it('blocks inline Settings server address probes when offline without sending authenticated requests', async () => {
    mocks.networkConnected = false;
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://books.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.5',
      lastConnectedAt: '2026-09-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue('saved-active-key');

    instance = mount(App, { target });
    await settle();
    vi.mocked(fetch).mockClear();

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await settle();
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    await settle();

    const inlineUrlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    setInputValue(inlineUrlInput, 'https://books.example.com/kavita');
    await settle();

    const form = inlineUrlInput.closest('form')!;
    const submitBtn = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submitBtn.disabled).toBe(true);

    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await settle();

    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.saveServer).not.toHaveBeenCalled();
    expect(target.querySelector('#settings-address-error')?.textContent).toContain(
      'No network connection.',
    );
  });

  it('fences and drains old refresh, EPUB open, late Reader relocation, and overlapping second connection updates without leaking stale state or progress', async () => {
    const oldBook = {
      id: 'primary:1:10',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 10,
      title: 'Old Account Book',
      author: 'Author',
      series: null,
      descriptionHtml: null,
      format: 'epub' as const,
      pages: 100,
      pagesRead: 20,
      createdAt: '2026-09-01T00:00:00.000Z',
      lastReadAt: '2026-09-01T00:00:00.000Z',
      downloadPath: 'books/primary-1-10.epub',
      downloadStatus: 'available' as const,
      fileSize: 4096,
      hasLocalData: true,
    };
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://old.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.5',
      lastConnectedAt: '2026-09-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue('old-key');
    mocks.getBooks.mockImplementation(async (serverId: string) =>
      serverId === 'primary' ? [oldBook] : [],
    );

    instance = mount(App, { target });
    await settle();
    expect(target.textContent).toContain('Old Account Book');

    // 1. Open Reader on Old Account Book and capture its generation-bound onRelocated callback
    const openBtn = target.querySelector<HTMLButtonElement>('[data-book-open]')!;
    openBtn.click();
    await vi.waitFor(() => {
      expect(target.querySelector('[data-testid="mock-reader"]')).not.toBeNull();
    });
    const staleReaderCallback = mocks.readerProps!.onRelocated;

    // Close Reader, then start a second open() suspended inside getReadingState AND an old refresh suspended inside /api/Series/v2
    mocks.readerProps!.onBack();
    await settle();

    let releaseOpenReadingState!: (val: null) => void;
    mocks.getReadingState.mockImplementationOnce(
      () => new Promise((resolve) => (releaseOpenReadingState = resolve)),
    );
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await settle();

    let releaseOldRefresh!: (res: unknown) => void;
    let releaseServerARefresh!: (res: unknown) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const parsed = new URL(String(input));
        const signal = init?.signal;
        if (parsed.origin === 'https://old.example.com' && parsed.pathname === '/api/Series/v2') {
          return new Promise((resolve, reject) => {
            releaseOldRefresh = resolve;
            signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
          });
        }
        if (
          parsed.origin === 'https://server-a.example.com' &&
          parsed.pathname === '/api/Series/v2'
        ) {
          return new Promise((resolve, reject) => {
            releaseServerARefresh = resolve;
            signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
          });
        }
        if (parsed.pathname === '/api/Library/libraries') {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (parsed.pathname === '/api/Health') {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ version: '0.8.8' }),
          };
        }
        if (parsed.pathname === '/api/Account/refresh-account') {
          const isServerA = parsed.origin === 'https://server-a.example.com';
          const username = isServerA ? 'bob' : 'carol';
          const id = isServerA ? 2 : 3;
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ id, username }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => [],
        };
      }) as unknown as typeof fetch,
    );

    // Kick off old refresh so both old open() and old refreshCatalog() are in flight
    target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
    await settle();
    expect(releaseOldRefresh).toBeDefined();

    // Open Settings and submit Change #1 -> https://server-a.example.com
    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await settle();
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    await settle();

    setInputValue(
      target.querySelector<HTMLInputElement>('#settings-server-url')!,
      'https://server-a.example.com',
    );
    setInputValue(target.querySelector<HTMLInputElement>('#replacement-api-key')!, 'key-a');
    target
      .querySelector<HTMLInputElement>('#settings-server-url')!
      .closest('form')!
      .querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click();
    await settle();

    // While in-flight open() is still awaiting getReadingState, saveApiKey/saveServer must NOT have run yet!
    expect(mocks.saveApiKey).not.toHaveBeenCalled();
    expect(mocks.saveServer).not.toHaveBeenCalled();

    // Release suspended getReadingState; open() is fenced and discarded without mounting Reader
    releaseOpenReadingState(null);
    await settle();
    expect(target.querySelector('[data-testid="mock-reader"]')).toBeNull();
    expect(mocks.saveServer).not.toHaveBeenCalled();
    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    await settle();
    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    await settle();
    expect(mocks.saveServer).toHaveBeenCalledTimes(1);
    const serverA = mocks.saveServer.mock.calls[0]?.[0] as { id: string; baseUrl: string };
    expect(serverA.baseUrl).toBe('https://server-a.example.com');

    // Late Reader relocation callback from the closed old generation must NOT save progress or sync to primary or serverA
    syncMocks.flushProgress.mockClear();
    mocks.saveLocalProgress.mockClear();
    staleReaderCallback({
      cfi: 'epubcfi(/6/8!/4/2)',
      xpath: '//body/p[9]',
      percentage: 0.9,
      spineIndex: 2,
    });
    await settle();
    expect(mocks.saveLocalProgress).not.toHaveBeenCalled();
    expect(syncMocks.flushProgress).not.toHaveBeenCalledWith(expect.anything(), 'primary');

    // Overlapping Change #2 -> https://server-b.example.com while serverA's post-rotate refresh is still suspended
    expect(releaseServerARefresh).toBeDefined();
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    await settle();
    setInputValue(
      target.querySelector<HTMLInputElement>('#settings-server-url')!,
      'https://server-b.example.com',
    );
    setInputValue(target.querySelector<HTMLInputElement>('#replacement-api-key')!, 'key-b');
    target
      .querySelector<HTMLInputElement>('#settings-server-url')!
      .closest('form')!
      .querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click();
    await settle();

    // ServerA had 0 local books yet (refresh was still suspended), but its bound account (2:bob) differs from 3:carol -> confirm reset
    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    await settle();
    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    await settle();

    const serverB = mocks.saveServer.mock.calls.at(-1)?.[0] as { id: string; baseUrl: string };
    expect(serverB.baseUrl).toBe('https://server-b.example.com');
    expect(serverB.id).not.toBe(serverA.id);
    expect(target.textContent).toContain('https://server-b.example.com');
    expect(target.textContent).not.toContain('Old Account Book');
  });

  it('honors browser offline transport gate across Onboarding verification, account probe, and Library catalog load with zero authenticated fetches while offline', async () => {
    const offlineAuthenticatedUrls: string[] = [];
    let dropOfflineAfterVerify = false;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = init?.headers as Record<string, string> | undefined;
        if (window.navigator.onLine === false && headers?.['x-api-key']) {
          offlineAuthenticatedUrls.push(url);
        }
        if (url.endsWith('/api/Library/libraries')) {
          if (dropOfflineAfterVerify) {
            Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
          }
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.endsWith('/api/Health')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ version: '0.8.8' }),
          };
        }
        if (url.endsWith('/api/Account/refresh-account')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ id: 1, username: 'alice' }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => [],
        };
      }) as unknown as typeof fetch,
    );

    try {
      instance = mount(App, { target });
      await settle();

      const urlInput = target.querySelector<HTMLInputElement>('input[type="url"]')!;
      const keyInput = target.querySelector<HTMLInputElement>('#kavita-auth-key')!;
      setInputValue(urlInput, 'https://books.example.com');
      setInputValue(keyInput, 'onboarding-key');

      // 1. Offline before submit -> zero fetches
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
      vi.mocked(fetch).mockClear();
      target.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      await settle();
      expect(fetch).not.toHaveBeenCalled();
      expect(mocks.saveServer).not.toHaveBeenCalled();

      // 2. Drops offline between verifyKavitaConnection and probeKavitaAccountIdentity -> aborts before refresh-account fetch
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
      dropOfflineAfterVerify = true;
      vi.mocked(fetch).mockClear();
      target.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      await settle();

      expect(offlineAuthenticatedUrls).toEqual([]);
      expect(
        vi
          .mocked(fetch)
          .mock.calls.some(([u]) => String(u).includes('/api/Account/refresh-account')),
      ).toBe(false);
      expect(mocks.saveServer).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    }
  });

  it('dismisses startup gate-continuity via Android Back into a persistent Review connection banner without exiting the app', async () => {
    const persistedPrefs = new Map<string, string>([
      [
        'pendingServerIdentityGate',
        JSON.stringify({
          serverId: 'primary',
          expectedAccountKey: '1:alice',
          expectedLibraryFingerprint: '1:2:books',
          expectedLibraries: [{ id: 1, name: 'Books', type: 2 }],
          createdAt: '2026-09-01T00:00:00.000Z',
        }),
      ],
    ]);
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'https://books.example.com',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.5',
      lastConnectedAt: '2026-09-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue('saved-active-key');
    mocks.getPreferences.mockImplementation(async () => new Map(persistedPrefs));
    mocks.setPreference.mockImplementation(async (key: string, value: string | null) => {
      if (value === null) persistedPrefs.delete(key);
      else persistedPrefs.set(key, value);
    });
    mocks.saveServer.mockImplementation(
      async (
        _next: unknown,
        options?: { serverIdentityBinding?: string; pendingIdentityGate?: string | null },
      ) => {
        if (options && 'pendingIdentityGate' in options) {
          if (options.pendingIdentityGate === null) {
            persistedPrefs.delete('pendingServerIdentityGate');
          } else if (typeof options.pendingIdentityGate === 'string') {
            persistedPrefs.set('pendingServerIdentityGate', options.pendingIdentityGate);
          }
        }
        if (typeof options?.serverIdentityBinding === 'string') {
          persistedPrefs.set('serverIdentityBinding', options.serverIdentityBinding);
        }
      },
    );
    mocks.getBooks.mockResolvedValue([
      {
        id: 'primary:1:10',
        serverId: 'primary',
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 10,
        title: 'Downloaded Novel',
        author: 'Author',
        series: null,
        descriptionHtml: null,
        format: 'epub',
        pages: 100,
        pagesRead: 40,
        createdAt: '2026-09-01T00:00:00.000Z',
        lastReadAt: '2026-09-01T00:00:00.000Z',
        downloadPath: 'books/primary-1-10.epub',
        downloadStatus: 'available',
        fileSize: 2048,
      },
      {
        id: 'primary:2:20',
        serverId: 'primary',
        libraryId: 1,
        seriesId: 2,
        volumeId: 2,
        chapterId: 20,
        title: 'Online Only Novel',
        author: 'Author',
        series: null,
        descriptionHtml: null,
        format: 'epub',
        pages: 100,
        pagesRead: 0,
        createdAt: '2026-09-01T00:00:00.000Z',
        lastReadAt: null,
        downloadPath: null,
        downloadStatus: 'none',
        fileSize: 2048,
      },
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const noHeaders = { get: () => null };
        if (url.endsWith('/api/Library/libraries')) {
          return {
            ok: true,
            status: 200,
            headers: noHeaders,
            json: async () => [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.endsWith('/api/Account/refresh-account')) {
          return {
            ok: false,
            status: 403,
            headers: noHeaders,
            json: async () => ({}),
          };
        }
        if (url.includes('/api/Series/v2')) {
          return {
            ok: true,
            status: 200,
            headers: noHeaders,
            json: async () => [
              { id: 1, libraryId: 1, name: 'Downloaded Novel', pages: 100, pagesRead: 40 },
              { id: 2, libraryId: 1, name: 'Online Only Novel', pages: 100, pagesRead: 0 },
            ],
          };
        }
        if (url.includes('/api/Series/metadata')) {
          return {
            ok: true,
            status: 200,
            headers: noHeaders,
            json: async () => ({ writers: [{ name: 'Author' }] }),
          };
        }
        if (url.includes('/api/Series/series-detail')) {
          const isSeries1 = url.includes('seriesId=1');
          return {
            ok: true,
            status: 200,
            headers: noHeaders,
            json: async () => ({
              volumes: [
                {
                  id: isSeries1 ? 1 : 2,
                  chapters: [
                    {
                      id: isSeries1 ? 10 : 20,
                      volumeId: isSeries1 ? 1 : 2,
                      title: isSeries1 ? 'Downloaded Novel' : 'Online Only Novel',
                      titleName: isSeries1 ? 'Downloaded Novel' : 'Online Only Novel',
                      pages: 100,
                      pagesRead: isSeries1 ? 40 : 0,
                      format: 3,
                      files: [{ id: 1, format: 3, extension: '.epub', bytes: 2048 }],
                    },
                  ],
                },
              ],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: noHeaders,
          json: async () => [],
        };
      }) as unknown as typeof fetch,
    );

    instance = mount(App, { target });
    await settle();

    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Keep your saved library or reset local data?',
    );

    // 1st Android Back dismisses gate-continuity into the single persistent Review connection banner without exiting the app
    pressAndroidBack();
    await settle();

    expect(mocks.exitApp).not.toHaveBeenCalled();
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();
    const banners = target.querySelectorAll('[data-banner="continuity-gate"]');
    expect(banners).toHaveLength(1);
    const reviewBtn = Array.from(banners[0]!.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === 'Review connection',
    )!;
    expect(reviewBtn).toBeTruthy();

    // Downloaded book stays readable while online-only book remains paused
    const openButtonsWhileDismissed = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[data-book-open]'),
    );
    const downloadedOpen = openButtonsWhileDismissed.find((btn) =>
      btn.getAttribute('aria-label')?.includes('Downloaded Novel'),
    )!;
    const onlineOnlyOpen = openButtonsWhileDismissed.find((btn) =>
      btn.getAttribute('aria-label')?.includes('Online Only Novel'),
    )!;
    expect(downloadedOpen.disabled).toBe(false);
    expect(onlineOnlyOpen.disabled).toBe(true);

    // Reopen via Review connection and confirm Keep saved library -> clears banner and unblocks online book
    reviewBtn.click();
    await settle();
    expect(target.querySelector('[role="alertdialog"]')).not.toBeNull();

    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Keep saved library')!
      .click();
    await settle();

    expect(target.querySelector('[data-banner="continuity-gate"]')).toBeNull();
    const onlineOnlyOpenAfterConfirm = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[data-book-open]'),
    ).find((btn) => btn.getAttribute('aria-label')?.includes('Online Only Novel'))!;
    expect(onlineOnlyOpenAfterConfirm.disabled).toBe(false);
  });

  it('shows verified cross-origin copy in Onboarding reconnect, focuses Keep saved library first, reverts URL edits on cancel, and requires two-step reset confirmation', async () => {
    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'http://192.168.1.25:5000',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.5',
      lastConnectedAt: '2026-09-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue(null);
    mocks.getPreferences.mockResolvedValue(
      new Map([
        [
          'serverIdentityBinding',
          JSON.stringify({
            serverId: 'primary',
            accountKey: '1:alice',
            libraryFingerprint: '1:2:books',
            libraries: [{ id: 1, name: 'Books', type: 2 }],
            verifiedAt: '2026-09-01T00:00:00.000Z',
          }),
        ],
      ]),
    );
    mocks.getBooks.mockResolvedValue([
      {
        id: 'primary:1:10',
        serverId: 'primary',
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 10,
        title: 'Earthsea',
        author: 'Ursula K. Le Guin',
        series: 'Earthsea',
        descriptionHtml: null,
        format: 'epub',
        pages: 100,
        pagesRead: 35,
        createdAt: '2026-09-01T00:00:00.000Z',
        lastReadAt: null,
        downloadPath: 'books/primary-1-10.epub',
        downloadStatus: 'available',
        fileSize: 2048,
      },
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/Library/libraries')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (url.endsWith('/api/Health')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ version: '0.8.8' }),
          };
        }
        if (url.endsWith('/api/Account/refresh-account')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ id: 1, username: 'alice' }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => [],
        };
      }) as unknown as typeof fetch,
    );

    instance = mount(App, { target });
    await settle();
    Array.from(target.querySelectorAll<HTMLButtonElement>('[data-credential-alert] button'))
      .find((button) => button.textContent?.trim() === 'Enter auth key')!
      .click();
    await settle();

    // Open Change server address in Onboarding and submit cross-origin HTTPS URL for the same verified account
    Array.from(target.querySelectorAll<HTMLButtonElement>('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    await settle();

    setInputValue(
      target.querySelector<HTMLInputElement>('input[type="url"]')!,
      'https://reader.example.com',
    );
    setInputValue(target.querySelector<HTMLInputElement>('#kavita-auth-key')!, 'alice-key');
    target.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settle();

    const dialog = target.querySelector('[role="alertdialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('http://192.168.1.25:5000');
    expect(dialog.textContent).toContain('https://reader.example.com');
    expect(dialog.textContent).toContain('alice');
    expect(document.activeElement?.textContent?.trim()).toBe('Keep saved library');
    const setupToolbar = target.querySelector<HTMLElement>('[data-setup-toolbar]');
    expect(setupToolbar?.inert || setupToolbar?.hasAttribute('inert')).toBe(true);

    // Cancel reverts uncommitted URL change cleanly and restores setup toolbar interactivity
    Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
      .find((btn) => btn.textContent?.trim() === 'Cancel')!
      .click();
    await settle();
    expect(target.querySelector('input[type="url"]')).toBeNull();
    expect(target.textContent).toContain('http://192.168.1.25:5000');
    expect(mocks.saveServer).not.toHaveBeenCalled();
    expect(setupToolbar?.inert || setupToolbar?.hasAttribute('inert')).toBe(false);

    // Re-open Change server address, submit again, and verify two-step Reset local data confirmation
    Array.from(target.querySelectorAll<HTMLButtonElement>('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    await settle();
    setInputValue(
      target.querySelector<HTMLInputElement>('input[type="url"]')!,
      'https://reader.example.com',
    );
    target.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await settle();

    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    await settle();

    let stepTwoDialog = target.querySelector('[role="alertdialog"]')!;
    expect(stepTwoDialog.textContent).toContain('Confirm local data reset?');
    expect(stepTwoDialog.textContent).toContain(
      'local books, downloads, bookmarks, highlights, notes, and unsynced progress',
    );
    expect(document.activeElement?.textContent?.trim()).toBe('Cancel');
    expect(mocks.saveServer).not.toHaveBeenCalled();

    // Canceling step two unwinds back to step one without clearing the verified server address edit
    Array.from(stepTwoDialog.querySelectorAll<HTMLButtonElement>('button'))
      .find((btn) => btn.textContent?.trim() === 'Cancel')!
      .click();
    await settle();
    const unwoundDialog = target.querySelector('[role="alertdialog"]')!;
    expect(unwoundDialog).not.toBeNull();
    expect(unwoundDialog.textContent).toContain('https://reader.example.com');
    expect(target.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe(
      'https://reader.example.com',
    );
    expect(document.activeElement?.textContent?.trim()).toBe('Keep saved library');

    // Re-enter step two and confirm reset
    Array.from(unwoundDialog.querySelectorAll<HTMLButtonElement>('button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    await settle();

    stepTwoDialog = target.querySelector('[role="alertdialog"]')!;
    expect(stepTwoDialog.textContent).toContain('Confirm local data reset?');
    Array.from(stepTwoDialog.querySelectorAll<HTMLButtonElement>('button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    await settle();

    expect(mocks.saveServer).toHaveBeenCalledTimes(1);
    expect(mocks.clearDownloadedBooks).toHaveBeenCalledWith({
      serverId: 'primary',
      trackedPaths: ['books/primary-1-10.epub'],
    });
  });

  it('gates cross-origin Keep saved library against conflicting catalogs, blocks batch eviction and progress sync, and preserves multi-file chapter IDs on reset', async () => {
    const savedMultiPart1 = {
      id: 'primary:1:10:101',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 10,
      fileId: 101,
      multiFileChapter: true,
      title: 'Hainish Omnibus — Part 1',
      author: 'Ursula K. Le Guin',
      series: 'Hainish Cycle',
      chapterKey: null,
      descriptionHtml: null,
      format: 'epub' as const,
      pages: 120,
      pagesRead: 45,
      createdAt: '2026-09-01T00:00:00.000Z',
      lastReadAt: '2026-09-02T00:00:00.000Z',
      downloadPath: 'books/primary-1-10.file-101.epub',
      downloadStatus: 'available' as const,
      fileSize: 4096,
      hasLocalData: true,
    };
    const savedMultiPart2 = {
      ...savedMultiPart1,
      id: 'primary:1:10:102',
      fileId: 102,
      title: 'Hainish Omnibus — Part 2',
      downloadPath: null,
      downloadStatus: 'none' as const,
      fileSize: null,
    };

    mocks.getServer.mockResolvedValue({
      id: 'primary',
      displayName: 'Books',
      baseUrl: 'http://192.168.1.50:5000',
      credentialRef: 'server_primary_api_key',
      kavitaVersion: '0.8.8',
      lastConnectedAt: '2026-09-01T00:00:00.000Z',
    });
    mocks.getApiKey.mockResolvedValue('shared-tailscale-key');
    mocks.getBooks.mockImplementation(async (serverId: string) =>
      serverId === 'primary' ? [savedMultiPart1, savedMultiPart2] : [],
    );
    mocks.getSyncStatus.mockResolvedValue({
      pendingCount: 2,
      failedCount: 0,
      lastError: null,
      lastUpdatedAt: '2026-09-02T00:00:00.000Z',
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const parsed = new URL(String(input));
        if (parsed.pathname === '/api/Library/libraries') {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => [{ id: 1, name: 'Books', type: 2 }],
          };
        }
        if (parsed.pathname === '/api/Health') {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ version: '0.8.8' }),
          };
        }
        if (parsed.pathname === '/api/Account/refresh-account') {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ id: 1, username: 'alice' }),
          };
        }
        if (parsed.pathname === '/api/Series/v2') {
          if (parsed.origin === 'http://192.168.1.50:5000') {
            return {
              ok: true,
              status: 200,
              headers: { get: () => null },
              json: async () => [
                {
                  id: 1,
                  libraryId: 1,
                  name: 'Hainish Cycle',
                  format: 3,
                  pages: 240,
                  pagesRead: 45,
                  created: '2026-09-01T00:00:00Z',
                },
              ],
            };
          }
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => [
              {
                id: 1,
                libraryId: 1,
                name: 'Foreign Server Anthology',
                format: 3,
                pages: 300,
                pagesRead: 0,
                created: '2026-09-05T00:00:00Z',
              },
            ],
          };
        }
        if (parsed.pathname === '/api/Series/series-detail') {
          if (parsed.origin === 'http://192.168.1.50:5000') {
            return {
              ok: true,
              status: 200,
              headers: { get: () => null },
              json: async () => ({
                volumes: [
                  {
                    id: 1,
                    minNumber: 1,
                    name: '1',
                    pages: 240,
                    pagesRead: 45,
                    chapters: [
                      {
                        id: 10,
                        range: '1',
                        minNumber: 1,
                        titleName: 'Hainish Omnibus',
                        pages: 240,
                        pagesRead: 45,
                        writers: [{ name: 'Ursula K. Le Guin' }],
                        files: [
                          {
                            id: 101,
                            filePath: '/books/Hainish Omnibus - Part 1.epub',
                            pages: 120,
                            bytes: 4096,
                            format: 3,
                          },
                          {
                            id: 102,
                            filePath: '/books/Hainish Omnibus - Part 2.epub',
                            pages: 120,
                            bytes: 4096,
                            format: 3,
                          },
                        ],
                      },
                    ],
                  },
                ],
                chapters: [],
              }),
            };
          }
          // Foreign server also has series 1 / chapter 10 with two multi-file EPUBs, but completely different works!
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({
              volumes: [
                {
                  id: 1,
                  minNumber: 1,
                  name: '1',
                  pages: 300,
                  pagesRead: 0,
                  chapters: [
                    {
                      id: 10,
                      range: '1',
                      minNumber: 1,
                      titleName: 'Foreign Anthology',
                      pages: 300,
                      pagesRead: 0,
                      writers: [{ name: 'Different Author' }],
                      files: [
                        {
                          id: 101,
                          filePath: '/books/Foreign Anthology - Book One.epub',
                          pages: 150,
                          bytes: 8192,
                          format: 3,
                        },
                        {
                          id: 102,
                          filePath: '/books/Foreign Anthology - Book Two.epub',
                          pages: 150,
                          bytes: 8192,
                          format: 3,
                        },
                      ],
                    },
                  ],
                },
              ],
              chapters: [],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({}),
        };
      }) as unknown as typeof fetch,
    );

    instance = mount(App, { target });
    await settle();

    // Open Settings -> Change server address to HTTPS Tailscale hostname with blank replacement key
    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await settle();
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Change server address')!
      .click();
    await settle();

    mocks.reconcileBooks.mockClear();
    syncMocks.flushProgress.mockClear();
    mocks.saveServer.mockClear();

    const inlineUrlInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    setInputValue(inlineUrlInput, 'https://kavita.tailnet.ts.net');
    inlineUrlInput
      .closest('form')!
      .querySelector<HTMLButtonElement>('button[type="submit"]')!
      .click();
    await settle();

    // Continuity dialog renders candidate URL, Kavita username, libraries, and local item counts
    const settingsContinuityDialog = target.querySelector('[role="alertdialog"]')!;
    expect(settingsContinuityDialog).not.toBeNull();
    const summaryText =
      settingsContinuityDialog.querySelector('[data-continuity-summary]')?.textContent ?? '';
    expect(summaryText).toContain('https://kavita.tailnet.ts.net');
    expect(summaryText).toContain('alice');
    expect(summaryText).toContain('Books');
    expect(summaryText).toContain('2 saved books');
    expect(summaryText).toContain('1 download');
    expect(summaryText).toContain('2 pending syncs');

    // Choose "Keep saved library": verify-catalog gate stays active, catches conflicting multi-file chapters,
    // prevents reconcileBooks eviction and flushProgress sync, and prompts Reset/Cancel
    Array.from(settingsContinuityDialog.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Keep saved library')!
      .click();
    await settle();

    expect(mocks.saveServer).toHaveBeenCalledTimes(1);
    expect(mocks.saveServer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'primary',
        baseUrl: 'https://kavita.tailnet.ts.net',
      }),
      expect.objectContaining({
        pendingIdentityGate: expect.stringContaining('"reason":"verify-catalog"'),
      }),
    );
    expect(mocks.reconcileBooks).not.toHaveBeenCalled();
    expect(syncMocks.flushProgress).not.toHaveBeenCalled();

    // Gate mismatch prompt is deferred while Settings remains open
    expect(target.querySelector('[role="alertdialog"]')).toBeNull();

    // Closing Settings reveals the deferred gate mismatch dialog
    const closeSettingsBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) =>
        btn.getAttribute('aria-label') === 'Close settings' || btn.textContent?.trim() === 'Close',
    );
    closeSettingsBtn?.click();
    await settle();

    const gateMismatchDialog = target.querySelector('[role="alertdialog"]')!;
    expect(gateMismatchDialog).not.toBeNull();
    expect(gateMismatchDialog.textContent).toContain('Reset local library for this server?');
    expect(
      gateMismatchDialog.querySelector('[data-continuity-summary]')?.textContent ?? '',
    ).toContain('https://kavita.tailnet.ts.net');

    // Cancel gate mismatch dialog -> keeps local saved library untouched and still blocks progress sync
    Array.from(gateMismatchDialog.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Cancel')!
      .click();
    await settle();
    expect(mocks.reconcileBooks).not.toHaveBeenCalled();
    expect(syncMocks.flushProgress).not.toHaveBeenCalled();

    // Refresh library -> gate mismatch reappears -> step two Cancel unwinds to step one -> confirm Reset local data (two-step)
    target.querySelector<HTMLButtonElement>('[aria-label="Refresh library"]')!.click();
    await settle();

    const resetBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((btn) => btn.textContent?.trim() === 'Reset local data')!;
    resetBtn.click();
    await settle();

    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Confirm local data reset?',
    );
    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Cancel')!
      .click();
    await settle();

    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Reset local library for this server?',
    );
    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    await settle();

    expect(target.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Confirm local data reset?',
    );
    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((btn) => btn.textContent?.trim() === 'Reset local data')!
      .click();
    await settle();

    expect(mocks.reconcileBooks).toHaveBeenCalledTimes(1);
    const [rotatedServerId, reconciledCatalog] = mocks.reconcileBooks.mock.calls[0] as [
      string,
      Array<{ id: string; fileId?: number }>,
    ];
    expect(rotatedServerId).not.toBe('primary');
    expect(reconciledCatalog.map((book) => book.id)).toEqual([
      `${rotatedServerId}:1:10:101`,
      `${rotatedServerId}:1:10:102`,
    ]);
    expect(new Set(reconciledCatalog.map((book) => book.id)).size).toBe(2);
  });

  it('registers appRestoredResult on App mount and discards buffered events on unmount', async () => {
    const { subscribeRestoredTransfer } = await import('./lib/native/restored-transfer');
    mocks.getServer.mockResolvedValueOnce(null);
    mocks.getPreferences.mockResolvedValue(new Map());

    const instance = mount(App, { target });
    await settle();

    expect(mocks.restoredListeners.size).toBe(1);
    for (const listener of mocks.restoredListeners) {
      listener({
        pluginId: 'AppPrivateTransfer',
        methodName: 'importJsonDocument',
        success: true,
        data: { imported: true, content: '{"books":[]}', fileName: 'early.json' },
      });
    }

    unmount(instance);
    await settle();

    expect(mocks.restoredListeners.size).toBe(0);
    const received: unknown[] = [];
    const unsubscribe = subscribeRestoredTransfer((event) => {
      received.push(event);
    });
    expect(received).toHaveLength(0);
    unsubscribe();
  });

  it('routes startup recovery restored exportDocument results into ResetConfirmDialog while Library is unmounted and does not replay them on Library mount', async () => {
    mocks.getServer.mockRejectedValueOnce(new Error('corrupt server table'));
    mocks.getPreferencesByPrefix.mockResolvedValue(
      new Map([
        [
          'readerAnnotations:primary:1:10',
          JSON.stringify([
            {
              id: 'ann-startup-1',
              cfi: 'epubcfi(/6/4!/4/2)',
              excerpt: 'Recoverable highlight',
              note: 'Startup recovery note',
              createdAt: '2026-10-01T00:00:00.000Z',
            },
          ]),
        ],
      ]),
    );

    const instance = mount(App, { target });
    try {
      await settle();

      const resetButton = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
        (btn) => btn.textContent?.trim() === 'Reset local data',
      );
      expect(resetButton).not.toBeNull();
      resetButton!.click();
      await settle();

      const dialog = target.querySelector<HTMLElement>('[role="alertdialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain('Export backup first');

      // Restored exportDocument success updates ResetConfirmDialog status immediately.
      for (const listener of mocks.restoredListeners) {
        listener({
          pluginId: 'AppPrivateTransfer',
          methodName: 'exportDocument',
          success: true,
          data: { exported: true, fileName: 'startup-recovery.json' },
        });
      }
      await vi.waitFor(() => {
        expect(dialog?.querySelector('[role="status"]')?.textContent).toContain(
          'startup-recovery.json',
        );
      });

      // Restored exportDocument failure updates ResetConfirmDialog alert immediately.
      for (const listener of mocks.restoredListeners) {
        listener({
          pluginId: 'AppPrivateTransfer',
          methodName: 'exportDocument',
          success: false,
          error: { message: 'Could not export document.' },
        });
      }
      await vi.waitFor(() => {
        expect(dialog?.querySelector('[role="alert"]')?.textContent).toContain(
          'Could not save the exported file.',
        );
      });

      // After resetting local data and mounting Library, consumed startup events must not replay.
      const recoveredServer = {
        id: 'primary',
        name: 'Kavita',
        baseUrl: 'https://books.example.com',
        credentialRef: 'cred-recovered',
        kavitaVersion: '0.8.8',
      };
      mocks.getServer.mockResolvedValue(recoveredServer);
      mocks.getApiKey.mockResolvedValue('recovered-key');
      mocks.getBooks.mockResolvedValue([]);

      const confirmResetButton = Array.from(
        dialog!.querySelectorAll<HTMLButtonElement>('button'),
      ).find((btn) => btn.textContent?.trim() === 'Reset local data');
      expect(confirmResetButton).not.toBeNull();
      confirmResetButton!.click();
      await settle();

      await vi.waitFor(() => {
        expect(target.querySelector('[aria-label="Open settings"]')).not.toBeNull();
      });
      expect(target.querySelector('[aria-labelledby="library-settings-title"]')).toBeNull();
      expect(target.querySelector('[data-banner="status-message"]')).toBeNull();
    } finally {
      unmount(instance);
      await settle();
    }
  });
});
