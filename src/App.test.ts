// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import type * as CapacitorCoreModule from '@capacitor/core';
import type { RestoredListenerEvent } from '@capacitor/app';
import type { BookRecord, ServerConfig, StagedReadingNoteRecord } from './lib/database/database';
import type * as NativeDownloadModule from './lib/downloads/native-download';
import type * as ReleasesModule from './lib/github/releases';
import type * as ThemesModule from './lib/themes/themes';

import { clearDiagnostics, exportDiagnostics } from './lib/diagnostics/log';
import {
  createLibraryFingerprint,
  serializeServerIdentityBinding,
  SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
} from './lib/kavita/connection';

const {
  runtimeState,
  networkListeners,
  appRestoredListeners,
  networkGetStatusMock,
  networkAddListenerMock,
  appAddListenerMock,
  exportAndroidDocumentMock,
  capacitorHttpRequestMock,
  prepareCredentialsMock,
  checkLatestGithubReleaseMock,
  fetchLatestGithubReleaseMock,
  getServerMock,
  saveServerMock,
  getPreferencesMock,
  getPreferencesByPrefixMock,
  getStagedReadingNotesMock,
  setPreferenceMock,
  setPreferencesMock,
  getBooksMock,
  getReadingStateMock,
  getSyncStatusMock,
  markDownloadedMock,
  removeServerMock,
  resetLocalDatabaseMock,
  getApiKeyMock,
  removeApiKeyMock,
  loadThemeMock,
  listDownloadedEpubsMock,
  verifyDownloadedEpubMock,
  cleanupInterruptedEpubDownloadsMock,
  clearCoverCacheMock,
  openSessionMock,
  destroySessionMock,
} = vi.hoisted(() => {
  const listeners = new Set<(status: { connected: boolean; connectionType: string }) => void>();
  const restoredListeners = new Set<(event: RestoredListenerEvent) => void>();
  return {
    runtimeState: {
      platform: 'web' as 'web' | 'ios' | 'android',
    },
    networkListeners: listeners,
    appRestoredListeners: restoredListeners,
    networkGetStatusMock: vi
      .fn()
      .mockResolvedValue({ connected: false, connectionType: 'none' as string }),
    networkAddListenerMock: vi.fn(
      async (
        _event: string,
        listener: (status: { connected: boolean; connectionType: string }) => void,
      ) => {
        listeners.add(listener);
        return {
          remove: async () => {
            listeners.delete(listener);
          },
        };
      },
    ),
    appAddListenerMock: vi.fn(
      async (eventName: string, listener: (event: RestoredListenerEvent) => void) => {
        if (eventName === 'appRestoredResult') {
          restoredListeners.add(listener);
          return {
            remove: async () => {
              restoredListeners.delete(listener);
            },
          };
        }
        return { remove: async () => {} };
      },
    ),
    exportAndroidDocumentMock: vi.fn(),
    capacitorHttpRequestMock: vi.fn().mockImplementation(async (options?: { url?: string }) => {
      const url = options?.url ?? 'https://books.example.com/api/Series/v2';
      const data = url.includes('/api/Reader/get-progress')
        ? { pagesRead: 0, bookScrollId: null }
        : [];
      return {
        status: 200,
        headers: {},
        url,
        data,
      };
    }),
    prepareCredentialsMock: vi.fn().mockResolvedValue(undefined),
    checkLatestGithubReleaseMock: vi.fn(),
    fetchLatestGithubReleaseMock: vi.fn(),
    getServerMock: vi.fn(),
    saveServerMock: vi.fn().mockResolvedValue(undefined),
    getPreferencesMock: vi.fn(),
    getPreferencesByPrefixMock: vi.fn().mockResolvedValue(new Map()),
    getStagedReadingNotesMock: vi
      .fn<(serverId?: string) => Promise<StagedReadingNoteRecord[]>>()
      .mockResolvedValue([]),
    setPreferenceMock: vi.fn(),
    setPreferencesMock: vi.fn(),
    getBooksMock: vi.fn(),
    getReadingStateMock: vi.fn(),
    getSyncStatusMock: vi.fn(),
    markDownloadedMock: vi.fn().mockResolvedValue(undefined),
    removeServerMock: vi.fn(),
    resetLocalDatabaseMock: vi.fn(),
    getApiKeyMock: vi.fn(),
    removeApiKeyMock: vi.fn(),
    loadThemeMock: vi.fn(),
    listDownloadedEpubsMock: vi.fn().mockResolvedValue(null),
    verifyDownloadedEpubMock: vi.fn(),
    cleanupInterruptedEpubDownloadsMock: vi.fn(),
    clearCoverCacheMock: vi.fn(),
    openSessionMock: vi.fn(),
    destroySessionMock: vi.fn(),
  };
});

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCoreModule>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => runtimeState.platform !== 'web',
      getPlatform: () => runtimeState.platform,
      convertFileSrc: (uri: string) => uri,
    },
    CapacitorHttp: {
      ...actual.CapacitorHttp,
      request: capacitorHttpRequestMock,
    },
  };
});

vi.mock('./lib/github/releases', async (importOriginal) => {
  const actual = await importOriginal<typeof ReleasesModule>();
  return {
    ...actual,
    checkLatestGithubRelease: checkLatestGithubReleaseMock,
    fetchLatestGithubRelease: fetchLatestGithubReleaseMock,
  };
});

vi.mock('./lib/themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    loadTheme: loadThemeMock,
    skeletonThemes: ['fennec', 'eink', 'catppuccin'],
  };
});

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA', Documents: 'DOCUMENTS' },
  Encoding: { UTF8: 'utf8' },
  Filesystem: {
    readFile: vi.fn().mockRejectedValue(new Error('File not found')),
    writeFile: vi.fn().mockResolvedValue({ uri: 'file://DATA/diagnostics.json' }),
    deleteFile: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('./lib/native/credentials', () => ({
  prepare: prepareCredentialsMock,
  getApiKey: getApiKeyMock,
  removeApiKey: removeApiKeyMock,
  saveApiKey: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./lib/database/database', () => ({
  ServerCasMismatchError: class ServerCasMismatchError extends Error {},
  getServer: getServerMock,
  saveServer: saveServerMock,
  getPreferences: getPreferencesMock,
  getPreferencesByPrefix: getPreferencesByPrefixMock,
  getStagedReadingNotes: getStagedReadingNotesMock,
  setPreference: setPreferenceMock,
  setPreferences: setPreferencesMock,
  getBooks: getBooksMock,
  getBookById: vi.fn(),
  getReadingState: getReadingStateMock,
  getSeriesSyncState: vi.fn().mockResolvedValue({
    fingerprints: new Map(),
    seriesIdsWithBooks: new Set(),
  }),
  deleteSeriesFingerprint: vi.fn().mockResolvedValue(undefined),
  getSyncStatus: getSyncStatusMock,
  removeServer: removeServerMock,
  resetLocalDatabase: resetLocalDatabaseMock,
  acceptRemoteProgress: vi.fn(),
  acknowledgeConflictBaseline: vi.fn().mockResolvedValue(true),
  isBookDownloadOutdated: vi.fn(() => false),
  markDownloaded: markDownloadedMock,
  markBookCompleted: vi.fn(),
  removeDownload: vi.fn(),
  reconcileBooks: vi.fn(),
  reconcileSeriesBooks: vi.fn().mockResolvedValue(new Map()),
  saveLocalProgress: vi.fn(),
  saveRemoteProgress: vi.fn(),
  readBrowserShelfData: vi.fn(() => ({ libraries: [], shelves: [] })),
  updateBrowserShelfData: vi.fn(),
  runNativeShelfQuery: vi.fn(async () => []),
  runNativeShelfTransaction: vi.fn(async () => undefined),
}));

vi.mock('./lib/downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    ...actual,
    bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
    isServerBookDownloadPath: (path: string, serverId: string) =>
      path.startsWith(`books/${serverId.replaceAll(':', '-')}-`),
    cacheCover: vi.fn(),
    clearCoverCache: clearCoverCacheMock,
    clearDownloadedBooks: vi.fn().mockResolvedValue(undefined),
    cleanupInterruptedEpubDownloads: cleanupInterruptedEpubDownloadsMock,
    deleteDownloadedEpub: vi.fn().mockResolvedValue(undefined),
    downloadEpub: vi.fn(),
    EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
    EpubTransferError: class EpubTransferError extends Error {},
    listDownloadedEpubs: listDownloadedEpubsMock,
    verifyDownloadedEpub: verifyDownloadedEpubMock,
  };
});

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: networkGetStatusMock,
    addListener: networkAddListenerMock,
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: appAddListenerMock,
    exitApp: vi.fn(),
  },
}));

vi.mock('./lib/native/private-transfer', () => ({
  AppPrivateTransfer: {
    exportDocument: exportAndroidDocumentMock,
  },
}));

vi.mock('./lib/reader/session', () => ({
  resolveReaderKeyboardAction: vi.fn(() => null),
  ReaderSession: class MockReaderSession {
    open = openSessionMock;
    tableOfContents = () => [];
    getVisiblePassages = () => [];
    clearTextSelection = vi.fn();
    updateHighlights = vi.fn();
    destroy = destroySessionMock;
  },
}));

import App from './App.svelte';

function ensureElementAnimate(): void {
  if (typeof Element.prototype.animate !== 'function') {
    Element.prototype.animate = (() => {
      const anim = {
        currentTime: 0,
        playState: 'running',
        effect: null,
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
        cancel() {
          anim.playState = 'idle';
        },
        finish() {
          anim.playState = 'finished';
        },
      };
      queueMicrotask(() => {
        if (anim.playState !== 'idle') {
          anim.playState = 'finished';
          anim.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
        }
      });
      return anim as unknown as Animation;
    }) as typeof Element.prototype.animate;
  }
}

describe('App shell releaseBanner layout', () => {
  let host: HTMLDivElement;
  let instance: Record<string, unknown> | null = null;
  let persistedPreferences: Map<string, string>;

  beforeEach(() => {
    vi.clearAllMocks();
    ensureElementAnimate();
    runtimeState.platform = 'android';
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    networkGetStatusMock.mockReset();
    networkGetStatusMock.mockResolvedValue({ connected: true, connectionType: 'wifi' });
    networkAddListenerMock.mockReset();
    networkAddListenerMock.mockResolvedValue({ remove: async () => {} });
    persistedPreferences = new Map();
    checkLatestGithubReleaseMock.mockReset();
    checkLatestGithubReleaseMock.mockResolvedValue({ status: 'up_to_date' });
    fetchLatestGithubReleaseMock.mockReset();
    fetchLatestGithubReleaseMock.mockResolvedValue({
      version: '0.3.5+271',
      title: 'Turnleaf 0.3.5',
      apkSizeBytes: 15_204_352,
      publishedAt: '2026-11-28T00:00:00Z',
      notesSummary: 'Faster startup · Improved offline sync',
      releaseUrl: 'https://github.com/sgerner/turnleaf/releases/tag/v0.3.5%2B271',
      downloadUrl:
        'https://github.com/sgerner/turnleaf/releases/download/v0.3.5%2B271/turnleaf.apk',
    });
    getServerMock.mockReset();
    getServerMock.mockResolvedValue(null);
    getPreferencesMock.mockReset();
    getPreferencesMock.mockImplementation(async (keys: readonly string[]) => {
      const result = new Map<string, string>();
      for (const key of keys) {
        const value = persistedPreferences.get(key);
        if (value !== undefined) result.set(key, value);
      }
      return result;
    });
    setPreferenceMock.mockReset();
    setPreferenceMock.mockImplementation(async (key: string, value: string) => {
      persistedPreferences.set(key, value);
    });
    getBooksMock.mockReset();
    getBooksMock.mockResolvedValue([]);
    getSyncStatusMock.mockReset();
    getSyncStatusMock.mockResolvedValue({ pendingCount: 0, failedCount: 0 });
    cleanupInterruptedEpubDownloadsMock.mockReset();
    cleanupInterruptedEpubDownloadsMock.mockResolvedValue(undefined);
    resetLocalDatabaseMock.mockReset();
    resetLocalDatabaseMock.mockResolvedValue(undefined);
    getApiKeyMock.mockReset();
    getApiKeyMock.mockResolvedValue(null);
    removeApiKeyMock.mockReset();
    removeApiKeyMock.mockResolvedValue(undefined);
    loadThemeMock.mockReset();
    loadThemeMock.mockResolvedValue(true);
    listDownloadedEpubsMock.mockReset().mockResolvedValue(null);

    host = document.createElement('div');
    document.body.append(host);
  });

  afterEach(async () => {
    if (instance) {
      await unmount(instance);
      instance = null;
    }
    runtimeState.platform = 'web';
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    host.remove();
  });

  it('renders releaseBanner once without duplicate titles above .app-stage, persists dismissal across remount, and shows newer releases', async () => {
    instance = mount(App, { target: host });
    await vi.waitFor(() => {
      expect(host.querySelector('.release-banner')).not.toBeNull();
    });
    await tick();

    const shell = host.querySelector<HTMLElement>('.app-shell')!;
    const banner = host.querySelector<HTMLElement>('.release-banner')!;
    const stage = host.querySelector<HTMLElement>('.app-stage')!;

    expect(banner.parentElement).toBe(shell);
    expect(stage.parentElement).toBe(shell);
    expect(stage.contains(banner)).toBe(false);
    expect(banner.classList.contains('sticky')).toBe(false);
    expect(stage.querySelector('.sticky')).toBeNull();
    expect(Boolean(banner.compareDocumentPosition(stage) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
      true,
    );

    const versionParagraph = banner.querySelector('p.font-medium');
    expect(versionParagraph?.textContent?.trim()).toBe('Turnleaf 0.3.5');
    expect(banner.textContent).not.toContain('Turnleaf 0.3.5 · Turnleaf 0.3.5');
    expect(banner.textContent).toContain('Published Nov 28, 2026 · APK 14.5 MB');
    expect(banner.textContent).toContain('Faster startup · Improved offline sync');

    const dismissButton = Array.from(banner.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Dismiss',
    )!;
    flushSync(() => {
      dismissButton.click();
    });

    await vi.waitFor(() => {
      expect(host.querySelector('.release-banner')).toBeNull();
    });
    expect(setPreferenceMock).toHaveBeenCalledWith('dismissedReleaseVersion', '0.3.5+271');

    await unmount(instance);
    instance = mount(App, { target: host });
    await vi.waitFor(() => {
      expect(fetchLatestGithubReleaseMock).toHaveBeenCalledTimes(2);
    });
    await tick();
    expect(host.querySelector('.release-banner')).toBeNull();

    await unmount(instance);
    fetchLatestGithubReleaseMock.mockResolvedValueOnce({
      version: '0.3.6+280',
      title: 'Accessibility Update',
      apkSizeBytes: null,
      publishedAt: '2026-02-30T00:00:00Z',
      notesSummary: '<script>alert(1)</script><b>Screen reader</b> navigation fixes',
      releaseUrl: 'https://github.com/sgerner/turnleaf/releases/tag/v0.3.6%2B280',
      downloadUrl:
        'https://github.com/sgerner/turnleaf/releases/download/v0.3.6%2B280/turnleaf.apk',
    });
    instance = mount(App, { target: host });
    await vi.waitFor(() => {
      expect(host.querySelector('.release-banner')).not.toBeNull();
    });
    await tick();
    const updatedBanner = host.querySelector<HTMLElement>('.release-banner')!;
    expect(updatedBanner.querySelector('p.font-medium')?.textContent?.trim()).toBe(
      'Turnleaf 0.3.6 · Accessibility Update',
    );
    expect(updatedBanner.textContent).not.toContain('Published');
    expect(updatedBanner.textContent).toContain('Screen reader navigation fixes');
    expect(updatedBanner.textContent).not.toContain('alert(1)');
    expect(updatedBanner.querySelector('b')).toBeNull();
  });

  it.each([
    { label: 'Web', platform: 'web' as const, connected: true, onLine: true },
    { label: 'iOS', platform: 'ios' as const, connected: true, onLine: true },
    {
      label: 'offline Android (Network)',
      platform: 'android' as const,
      connected: false,
      onLine: true,
    },
    {
      label: 'offline Android (WebView)',
      platform: 'android' as const,
      connected: true,
      onLine: false,
    },
  ])('skips GitHub release polling on $label startup', async ({ platform, connected, onLine }) => {
    runtimeState.platform = platform;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: onLine,
    });
    networkGetStatusMock.mockResolvedValue({
      connected,
      connectionType: connected ? 'wifi' : 'none',
    });

    instance = mount(App, { target: host });
    await vi.waitFor(() => {
      expect(getPreferencesMock).toHaveBeenCalledTimes(1);
    });
    await tick();

    expect(fetchLatestGithubReleaseMock).not.toHaveBeenCalled();
    expect(host.querySelector('.release-banner')).toBeNull();
  });

  it('waits for preferences before mounting so a dismissed release never flashes', async () => {
    let resolvePrefs!: (value: Map<string, string>) => void;
    getPreferencesMock.mockImplementationOnce(
      () =>
        new Promise<Map<string, string>>((resolve) => {
          resolvePrefs = resolve;
        }),
    );

    instance = mount(App, { target: host });
    await vi.waitFor(() => {
      expect(fetchLatestGithubReleaseMock).toHaveBeenCalledTimes(1);
    });
    await tick();
    expect(host.querySelector('.release-banner')).toBeNull();

    resolvePrefs(new Map([['dismissedReleaseVersion', '0.3.5+271']]));
    await tick();
    await Promise.resolve();
    await tick();
    expect(host.querySelector('.release-banner')).toBeNull();
  });

  it('marks .release-banner inert while Reader.svelte is open and restores it on close', async () => {
    await Promise.all([
      import('./lib/components/Library.svelte'),
      import('./lib/components/Reader.svelte'),
    ]);
    getServerMock.mockResolvedValue(savedServer);
    getApiKeyMock.mockResolvedValue('secret-api-key');
    getBooksMock.mockResolvedValue([downloadedBook]);
    getReadingStateMock.mockResolvedValue({
      bookId: downloadedBook.id,
      cfi: 'epubcfi(/6/2!/4/2)',
      xpath: null,
      percentage: 0.2,
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
    getSyncStatusMock.mockResolvedValue({ pendingCount: 0, failedCount: 0 });
    verifyDownloadedEpubMock.mockResolvedValue({
      path: downloadedBook.downloadPath,
      webViewUrl: 'blob:book-1',
    });
    cleanupInterruptedEpubDownloadsMock.mockResolvedValue(undefined);
    clearCoverCacheMock.mockResolvedValue(undefined);
    openSessionMock.mockResolvedValue(undefined);

    instance = mount(App, { target: host });
    await vi.waitFor(() => {
      expect(host.querySelector('.release-banner')).not.toBeNull();
      expect(
        [...host.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
          btn.textContent?.includes('Continue reading'),
        ),
      ).toBeDefined();
    });
    await tick();

    const banner = host.querySelector<HTMLElement>('.release-banner')!;
    expect(banner.inert).toBe(false);

    const continueButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Continue reading'),
    )!;
    continueButton.click();

    await vi.waitFor(
      () => {
        expect(host.querySelector('.reader-shell')).not.toBeNull();
      },
      { timeout: 3_000 },
    );
    await tick();
    expect(banner.inert).toBe(true);

    host.querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')?.click();
    flushSync();
    host.querySelector<HTMLButtonElement>('button[aria-label="Back to library"]')?.click();

    await vi.waitFor(() => {
      expect(host.querySelector('.reader-shell')).toBeNull();
    });
    await tick();
    expect(banner.inert).toBe(false);
  });

  it('keeps .release-banner inert across Library Settings and destructive ConfirmDialog transitions', async () => {
    getServerMock.mockResolvedValue(savedServer);
    getApiKeyMock.mockResolvedValue('secret-api-key');
    getBooksMock.mockResolvedValue([downloadedBook]);
    getSyncStatusMock.mockResolvedValue({ pendingCount: 0, failedCount: 0 });
    cleanupInterruptedEpubDownloadsMock.mockResolvedValue(undefined);

    instance = mount(App, { target: host });
    await vi.waitFor(() => {
      expect(host.querySelector('.release-banner')).not.toBeNull();
      expect(host.querySelector('button[aria-label="Open settings"]')).not.toBeNull();
    });

    const banner = host.querySelector<HTMLElement>('.release-banner')!;
    expect(banner.inert).toBe(false);

    flushSync(() => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')!.click();
    });
    expect(banner.inert).toBe(true);

    const deleteServerButton = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Delete server',
    )!;
    flushSync(() => {
      deleteServerButton.click();
    });

    const confirmDialog = host.querySelector<HTMLElement>('[role="alertdialog"]');
    const settingsDialog = host.querySelector<HTMLElement>(
      '[aria-labelledby="library-settings-title"]',
    )!;
    expect(confirmDialog).not.toBeNull();
    expect(banner.inert).toBe(true);
    expect(settingsDialog.parentElement?.inert).toBe(true);
    expect(confirmDialog!.closest('[inert]')).toBeNull();

    flushSync(() => {
      confirmDialog!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(banner.inert).toBe(true);
    expect(settingsDialog.parentElement?.inert).toBe(false);

    flushSync(() => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Close settings"]')!.click();
    });
    expect(banner.inert).toBe(false);
    await vi.waitFor(() => {
      expect(host.querySelector('[aria-labelledby="library-settings-title"]')).toBeNull();
    });
  });

  it('hides dismissed versions across restarts, allows manual checks on unvalidated Wi-Fi, reports errors with fallback link, and hides controls off Android', async () => {
    getServerMock.mockResolvedValue(savedServer);
    getApiKeyMock.mockResolvedValue('secret-api-key');
    networkGetStatusMock.mockResolvedValue({ connected: true, connectionType: 'wifi' });
    persistedPreferences.set('dismissedReleaseVersion', '0.5.0');
    const release050 = {
      version: '0.5.0+12',
      title: 'Turnleaf 0.5.0',
      apkSizeBytes: 12_582_912,
      publishedAt: '2026-12-01T00:00:00Z',
      notesSummary: 'Report APK update errors and release details',
      releaseUrl: 'https://github.com/sgerner/turnleaf/releases/tag/v0.5.0%2B12',
      downloadUrl:
        'https://github.com/sgerner/turnleaf/releases/download/v0.5.0%2B12/app-release.apk',
    };
    fetchLatestGithubReleaseMock.mockResolvedValue(release050);
    checkLatestGithubReleaseMock.mockResolvedValue({
      status: 'update_available',
      release: release050,
    });

    // Capture networkStatusChange listener before mounting so we can toggle connectivity live
    const activeListeners = new Set<
      (status: { connected: boolean; connectionType: string }) => void
    >();
    networkAddListenerMock.mockImplementation(
      async (
        event: string,
        cb: (status: { connected: boolean; connectionType: string }) => void,
      ) => {
        if (event === 'networkStatusChange') activeListeners.add(cb);
        return {
          remove: async () => {
            activeListeners.delete(cb);
          },
        };
      },
    );

    instance = mount(App, { target: host });
    await vi.waitFor(() => {
      expect(host.querySelector('button[aria-label="Open settings"]')).not.toBeNull();
    });
    await vi.waitFor(() => {
      expect(fetchLatestGithubReleaseMock).toHaveBeenCalledTimes(1);
    });
    await tick();

    // Dismissed 0.5.0 suppresses 0.5.0+12 at startup
    expect(host.querySelector('.release-banner')).toBeNull();

    // Switch to unvalidated Wi-Fi (NET_CAPABILITY_VALIDATED === false) and open Android Settings
    expect(activeListeners.size).toBeGreaterThan(0);
    networkGetStatusMock.mockResolvedValue({ connected: false, connectionType: 'wifi' });
    for (const cb of activeListeners) cb({ connected: false, connectionType: 'wifi' });
    await tick();

    host.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')!.click();
    flushSync();

    const findCheckButton = () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
        button.textContent?.includes('Check for updates'),
      ) ?? null;
    const findReleasesLink = () =>
      host.querySelector<HTMLAnchorElement>(
        'a[href="https://github.com/sgerner/turnleaf/releases"]',
      );

    const checkButton = findCheckButton();
    expect(checkButton).not.toBeNull();
    expect(checkButton?.disabled).toBe(false);
    expect(findReleasesLink()?.textContent).toContain('Open GitHub Releases');

    checkButton!.click();

    await vi.waitFor(() => {
      expect(setPreferenceMock).toHaveBeenCalledWith('dismissedReleaseVersion', '');
      expect(checkLatestGithubReleaseMock).toHaveBeenCalledTimes(1);
      expect(host.querySelector('.release-banner')).not.toBeNull();
    });
    await tick();

    const banner = host.querySelector<HTMLElement>('.release-banner')!;
    expect(banner.textContent).toContain('Turnleaf 0.5.0');
    expect(banner.textContent).not.toContain('Turnleaf 0.5.0 · Turnleaf 0.5.0');
    expect(banner.textContent).toContain('A newer GitHub release is available.');
    expect(banner.textContent).toContain('Published Dec 1, 2026 · APK 12.0 MB');
    expect(banner.textContent).toContain('Report APK update errors and release details');
    expect(banner.inert).toBe(false);

    // Opening Settings overlay marks .release-banner inert; dropping completely offline disables Check for updates and shows offline status + fallback link
    host.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')!.click();
    flushSync();
    await tick();
    expect(banner.inert).toBe(true);

    networkGetStatusMock.mockResolvedValue({ connected: false, connectionType: 'none' });
    for (const cb of activeListeners) cb({ connected: false, connectionType: 'none' });
    await vi.waitFor(() => {
      expect(findCheckButton()?.disabled).toBe(true);
      expect(host.querySelector('[role="dialog"]')?.textContent).toContain(
        'Connect to the internet to check for updates.',
      );
    });
    expect(findReleasesLink()).not.toBeNull();

    // Reconnect and verify error reasons and up_to_date keep Settings open and restore button focus
    networkGetStatusMock.mockResolvedValue({ connected: true, connectionType: 'wifi' });
    flushSync(() => {
      for (const cb of activeListeners) cb({ connected: true, connectionType: 'wifi' });
    });
    await vi.waitFor(() => {
      expect(findCheckButton()?.disabled).toBe(false);
    });

    const errorCases: Array<{
      result: ReleasesModule.ReleaseCheckResult;
      expectedMessage: string;
    }> = [
      {
        result: { status: 'error', reason: 'rate_limited', httpStatus: 429 },
        expectedMessage: 'GitHub rate limit reached. Try again later or open GitHub Releases.',
      },
      {
        result: { status: 'error', reason: 'timeout' },
        expectedMessage:
          'Checking GitHub Releases timed out. Check your connection or open GitHub Releases.',
      },
      {
        result: { status: 'error', reason: 'http_error', httpStatus: 502 },
        expectedMessage:
          'GitHub Releases returned HTTP 502. Try again later or open GitHub Releases.',
      },
      {
        result: { status: 'error', reason: 'network_error' },
        expectedMessage:
          'Could not reach GitHub Releases. Check your internet connection or open GitHub Releases.',
      },
      {
        result: { status: 'up_to_date' },
        expectedMessage: 'No newer release was found',
      },
    ];

    for (const { result, expectedMessage } of errorCases) {
      checkLatestGithubReleaseMock.mockResolvedValueOnce(result);
      const button = findCheckButton()!;
      button.focus();
      button.click();

      await vi.waitFor(() => {
        expect(host.querySelector('[role="dialog"]')?.textContent).toContain(expectedMessage);
      });
      await tick();
      expect(host.querySelector('[role="dialog"]')).not.toBeNull();
      expect(document.activeElement).toBe(findCheckButton());
    }

    // Dropping offline mid-request drops the stale manual response
    let resolveInFlightManual!: (value: ReleasesModule.ReleaseCheckResult) => void;
    checkLatestGithubReleaseMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInFlightManual = resolve;
        }),
    );
    findCheckButton()!.click();
    await vi.waitFor(() => {
      expect(checkLatestGithubReleaseMock).toHaveBeenCalledTimes(1 + errorCases.length + 1);
    });
    networkGetStatusMock.mockResolvedValue({ connected: false, connectionType: 'none' });
    for (const cb of activeListeners) cb({ connected: false, connectionType: 'none' });
    await vi.waitFor(() => {
      expect(findCheckButton()?.disabled).toBe(true);
    });
    resolveInFlightManual({
      status: 'error',
      reason: 'rate_limited',
      httpStatus: 429,
    });
    await tick();
    await Promise.resolve();
    await tick();
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain(
      'Connect to the internet to check for updates.',
    );
    expect(host.querySelector('[role="dialog"]')?.textContent).not.toContain(
      'GitHub rate limit reached',
    );

    // Non-Android Settings (web and iOS) omit Check for updates, fallback link, and Download APK
    for (const nonAndroidPlatform of ['web', 'ios'] as const) {
      await unmount(instance!);
      instance = null;
      runtimeState.platform = nonAndroidPlatform;
      instance = mount(App, { target: host });
      await vi.waitFor(() => {
        expect(host.querySelector('button[aria-label="Open settings"]')).not.toBeNull();
      });
      expect(host.textContent).not.toContain('Download APK');
      host.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')!.click();
      flushSync();
      expect(findCheckButton()).toBeNull();
      expect(findReleasesLink()).toBeNull();
    }
  });

  it('drops an in-flight Android startup release check if connectivity is lost before resolution', async () => {
    let resolveRelease!: (value: unknown) => void;
    fetchLatestGithubReleaseMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRelease = resolve;
        }),
    );

    instance = mount(App, { target: host });
    await vi.waitFor(() => {
      expect(fetchLatestGithubReleaseMock).toHaveBeenCalledTimes(1);
    });

    networkGetStatusMock.mockResolvedValue({ connected: false, connectionType: 'none' });
    resolveRelease({
      version: '0.6.0',
      title: null,
      releaseUrl: 'https://github.com/sgerner/turnleaf/releases/tag/v0.6.0',
      downloadUrl: 'https://github.com/sgerner/turnleaf/releases/download/v0.6.0/app-release.apk',
    });
    await tick();
    await Promise.resolve();
    await tick();

    expect(host.querySelector('.release-banner')).toBeNull();
  });
});

const savedServer: ServerConfig = {
  id: 'server-1',
  baseUrl: 'https://books.example.com',
  displayName: 'Home Library',
  credentialRef: 'cred-1',
  kavitaVersion: '0.8.4',
  lastConnectedAt: '2026-01-01T00:00:00.000Z',
};

const downloadedBook: BookRecord = {
  id: 'book-1',
  serverId: 'server-1',
  libraryId: 1,
  seriesId: 10,
  volumeId: 100,
  chapterId: 1000,
  title: 'Static Glows Handbook',
  author: 'Ada Lovelace',
  series: 'Performance Notes',
  descriptionHtml: null,
  format: 'EPUB',
  pages: 200,
  pagesRead: 40,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastReadAt: '2026-01-02T00:00:00.000Z',
  downloadPath: 'books/book-1.epub',
  downloadStatus: 'downloaded',
  fileSize: 524_288,
  remoteAvailable: true,
};

describe('App.svelte static ambient glows and reader unmount behavior', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    ensureElementAnimate();
    runtimeState.platform = 'web';
    networkGetStatusMock.mockReset();
    networkGetStatusMock.mockResolvedValue({ connected: false, connectionType: 'none' });
    networkAddListenerMock.mockReset();
    networkAddListenerMock.mockResolvedValue({ remove: async () => {} });
    window.localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.removeAttribute('data-mode');

    fetchLatestGithubReleaseMock.mockResolvedValue(null);
    getServerMock.mockResolvedValue(savedServer);
    getApiKeyMock.mockResolvedValue('secret-api-key');
    removeApiKeyMock.mockResolvedValue(undefined);
    removeServerMock.mockResolvedValue(undefined);
    loadThemeMock.mockResolvedValue(true);
    getPreferencesMock.mockResolvedValue(new Map());
    setPreferenceMock.mockResolvedValue(undefined);
    setPreferencesMock.mockResolvedValue(undefined);
    getBooksMock.mockResolvedValue([downloadedBook]);
    getReadingStateMock.mockResolvedValue({
      bookId: downloadedBook.id,
      cfi: 'epubcfi(/6/2!/4/2)',
      xpath: null,
      percentage: 0.2,
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
    getSyncStatusMock.mockResolvedValue({ pendingCount: 0, failedCount: 0 });
    verifyDownloadedEpubMock.mockResolvedValue({
      path: downloadedBook.downloadPath,
      webViewUrl: 'blob:book-1',
    });
    cleanupInterruptedEpubDownloadsMock.mockResolvedValue(undefined);
    clearCoverCacheMock.mockResolvedValue(undefined);
    listDownloadedEpubsMock.mockReset().mockResolvedValue(null);
    openSessionMock.mockResolvedValue(undefined);

    target = document.createElement('div');
    document.body.append(target);
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    target.remove();
  });

  it('omits .mesh, will-change, translate3d, drift-* keyframes, and dead ambient/background-color rules in App.svelte', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/App.svelte'), 'utf8');

    expect(source).not.toContain('.mesh');
    expect(source).not.toContain('class="mesh"');
    expect(source).not.toContain('will-change');
    expect(source).not.toContain('translate3d');
    expect(source).not.toMatch(/drift-(primary|secondary|tertiary)/);
    expect(source).not.toContain('@keyframes');
    expect(source).not.toContain(":global([data-theme='eink']) .app-ambient");
    expect(source).not.toContain('background-color');

    expect(source).toContain('.orb-primary');
    expect(source).toContain('.orb-secondary');
    expect(source).toContain('.orb-tertiary');
    expect(source).toContain('.vignette');
  });

  it('mounts static .app-ambient in the library and unmounts it while Reader.svelte is open', async () => {
    mounted = mount(App, { target });

    const findContinueButton = () =>
      [...target.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) =>
          btn.textContent?.includes('Continue reading') &&
          btn.textContent?.includes('Static Glows Handbook'),
      ) ?? null;

    await vi.waitFor(() => {
      expect(findContinueButton()).not.toBeNull();
    });

    const ambient = target.querySelector('.app-ambient');
    expect(ambient).not.toBeNull();
    expect(ambient?.querySelectorAll('.orb')).toHaveLength(3);
    expect(ambient?.querySelector('.vignette')).not.toBeNull();
    expect(ambient?.querySelector('.mesh')).toBeNull();

    const continueButton = findContinueButton();
    continueButton?.click();

    await vi.waitFor(
      () => {
        expect(target.querySelector('.reader-shell')).not.toBeNull();
      },
      { timeout: 5000 },
    );
    flushSync();

    expect(target.querySelector('.app-ambient')).toBeNull();

    const showControlsButton = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Show reading controls"]',
    );
    showControlsButton?.click();
    flushSync();

    const backButton = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Back to library"]',
    );
    expect(backButton).not.toBeNull();
    backButton?.click();

    await vi.waitFor(() => {
      expect(target.querySelector('.reader-shell')).toBeNull();
      expect(target.querySelector('.app-ambient')).not.toBeNull();
    });
  });

  it('unmounts .app-ambient when uiTheme is eink and restores it for non-eink themes', async () => {
    getPreferencesMock.mockImplementation(async (keys: string[]) => {
      const map = new Map<string, string>();
      if (keys.includes('uiTheme')) map.set('uiTheme', 'eink');
      return map;
    });

    mounted = mount(App, { target });

    await vi.waitFor(() => {
      expect(target.querySelector('button[aria-label="Open settings"]')).not.toBeNull();
    });
    expect(document.documentElement.dataset.theme).toBe('eink');
    expect(target.querySelector('.app-ambient')).toBeNull();

    target.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')?.click();
    flushSync();

    target.querySelector<HTMLButtonElement>('button[aria-label="Use fennec theme"]')?.click();
    await vi.waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('fennec');
      expect(target.querySelector('.app-ambient')).not.toBeNull();
    });

    target.querySelector<HTMLButtonElement>('button[aria-label="Use eink theme"]')?.click();
    await vi.waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('eink');
      expect(target.querySelector('.app-ambient')).toBeNull();
    });
  });

  it('keeps .app-ambient mounted on Onboarding after leaving Library via server address change or deletion', async () => {
    mounted = mount(App, { target });

    await vi.waitFor(() => {
      expect(target.querySelector('button[aria-label="Open settings"]')).not.toBeNull();
    });

    target.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')?.click();
    flushSync();

    const changeAddressButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.includes('Change server address'),
    );
    expect(changeAddressButton).toBeDefined();
    changeAddressButton?.click();
    flushSync();

    expect(target.querySelector('.app-ambient')).not.toBeNull();

    const cancelButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes('Cancel'),
    );
    cancelButton?.click();

    await vi.waitFor(() => {
      expect(target.querySelector('button[aria-label="Open settings"]')).not.toBeNull();
    });
    target.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')?.click();
    flushSync();

    const deleteServerButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Delete server',
    );
    deleteServerButton?.click();
    flushSync();

    const confirmDeleteButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Delete now',
    );
    confirmDeleteButton?.click();

    await vi.waitFor(() => {
      expect(removeServerMock).toHaveBeenCalledWith('server-1');
    });
    flushSync();
    expect(target.querySelector('.app-ambient')).not.toBeNull();
  });

  it('prompts before resetting local data that valid downloaded EPUB files remain and reconnect after sync', async () => {
    getServerMock.mockRejectedValueOnce(new Error('corrupt database'));
    const confirmSpy = vi.spyOn(window, 'confirm');

    try {
      mounted = mount(App, { target });

      const findResetButton = () =>
        [...target.querySelectorAll<HTMLButtonElement>('button')].find(
          (btn) => btn.textContent?.trim() === 'Reset local data',
        ) ?? null;

      await vi.waitFor(() => {
        expect(findResetButton()).not.toBeNull();
      });

      findResetButton()?.click();

      const dialog = await vi.waitFor(() => {
        const el = target.querySelector<HTMLElement>('[role="alertdialog"]');
        expect(el).not.toBeNull();
        return el!;
      });
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(dialog.textContent).toContain(
        'Reset local data? This clears saved reading progress, bookmarks, highlights, notes, settings, and server configuration. Valid downloaded EPUB files stay on this device and reconnect after library sync.',
      );
      expect(dialog.textContent).not.toContain('Export backup first');

      const confirmResetBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent?.trim() === 'Reset local data',
      );
      confirmResetBtn?.click();

      await vi.waitFor(() => {
        expect(resetLocalDatabaseMock).toHaveBeenCalledOnce();
      });
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('offers Export backup first in a confirmation dialog before Reset local data when saved notes exist', async () => {
    getServerMock.mockRejectedValue(new Error('corrupt server table'));
    getPreferencesByPrefixMock.mockResolvedValue(
      new Map([
        [
          'readerAnnotations:primary:1:10',
          JSON.stringify([
            {
              id: 'ann-1',
              cfi: 'epubcfi(/6/4!/4/2)',
              excerpt: 'Recoverable highlight',
              note: 'Important note',
              createdAt: '2026-10-01T00:00:00.000Z',
            },
          ]),
        ],
      ]),
    );
    const libraries = [{ id: 1, name: 'Books', type: 1 }];
    getPreferencesMock.mockImplementation(async (keys: string[]) => {
      const result = new Map<string, string>();
      if (keys.includes(SERVER_IDENTITY_BINDING_PREFERENCE_KEY)) {
        result.set(
          SERVER_IDENTITY_BINDING_PREFERENCE_KEY,
          serializeServerIdentityBinding({
            serverId: 'primary',
            accountKey: '7:reader',
            libraryFingerprint: createLibraryFingerprint(libraries),
            libraries,
            verifiedAt: '2026-10-01T00:00:00.000Z',
          }),
        );
      }
      return result;
    });
    let exportedBlob: Blob | null = null;
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      exportedBlob = blob as Blob;
      return 'blob:backup';
    });
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    try {
      mounted = mount(App, { target });

      const findButton = (label: string) =>
        [...target.querySelectorAll<HTMLButtonElement>('button')].find(
          (btn) => btn.textContent?.trim() === label,
        ) ?? null;

      await vi.waitFor(() => {
        expect(findButton('Reset local data')).not.toBeNull();
      });

      // Wait a microtask for recoverableStartupNotes probe to settle.
      await tick();
      await Promise.resolve();
      await tick();

      findButton('Reset local data')?.click();
      flushSync();

      const dialog = target.querySelector('[role="alertdialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain('Export backup first');
      expect(dialog?.textContent).toContain(
        'clears saved reading progress, bookmarks, highlights, notes',
      );

      const exportFirstBtn = [
        ...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? []),
      ].find((btn) => btn.textContent?.trim() === 'Export backup first');
      exportFirstBtn?.click();

      await vi.waitFor(() => {
        expect(createObjectUrlSpy).toHaveBeenCalledOnce();
        expect(anchorClickSpy).toHaveBeenCalledOnce();
        expect(dialog?.querySelector('[role="status"]')?.textContent).toContain(
          'Downloaded reading notes JSON backup.',
        );
      });
      expect(exportedBlob).not.toBeNull();
      const exportedText = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob'));
        reader.readAsText(exportedBlob!);
      });
      const parsedExport = JSON.parse(exportedText) as {
        accountFingerprint?: string;
        books: Array<{ bookId: string; annotations: Array<{ excerpt: string }> }>;
      };
      expect(parsedExport.accountFingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(parsedExport.books).toHaveLength(1);
      expect(parsedExport.books[0]?.bookId).toBe('primary:1:10');
      expect(parsedExport.books[0]?.annotations[0]?.excerpt).toBe('Recoverable highlight');
      expect(resetLocalDatabaseMock).not.toHaveBeenCalled();

      const confirmResetBtn = [
        ...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? []),
      ].find((btn) => btn.textContent?.trim() === 'Reset local data');
      confirmResetBtn?.click();

      await vi.waitFor(() => {
        expect(resetLocalDatabaseMock).toHaveBeenCalledOnce();
      });
    } finally {
      getServerMock.mockResolvedValue(savedServer);
      getPreferencesByPrefixMock.mockResolvedValue(new Map());
      getPreferencesMock.mockResolvedValue(new Map());
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      anchorClickSpy.mockRestore();
    }
  });

  it('preserves appearance, syncFurthest, and library view preferences across repairLocalData and includes preferences in startup recovery export', async () => {
    getServerMock.mockRejectedValue(new Error('corrupt server table'));
    getPreferencesByPrefixMock.mockResolvedValue(
      new Map([
        [
          'readerAnnotations:primary:1:10',
          JSON.stringify([
            {
              id: 'ann-rec',
              cfi: 'epubcfi(/6/4!/4/2)',
              excerpt: 'Recovery highlight',
              note: '',
              createdAt: '2026-10-01T00:00:00.000Z',
            },
          ]),
        ],
      ]),
    );
    const savedAppearanceJson = JSON.stringify({
      mode: 'dark',
      flow: 'scrolled',
      columns: 'single',
      fontFamily: 'sans',
      fontSize: 23,
      lineHeight: 1.7,
      paragraphSpacing: 0.8,
      letterSpacing: 0.05,
      wordSpacing: 0.05,
      textIndent: 0,
      margin: 32,
      bottomMargin: 12,
      alignment: 'start',
      publisherStyles: false,
      hyphenation: true,
      progressBar: true,
      readingShortcuts: true,
      keepAwake: true,
      volumeButtons: true,
      invertHardwareButtons: true,
    });
    const storedPrefs = new Map<string, string>([
      ['appearance', savedAppearanceJson],
      ['syncFurthest', 'false'],
      ['libraryShelf', 'want-to-read'],
      ['librarySort', 'recent'],
      ['libraryAuthor', 'Tamsyn Muir'],
      ['librarySeries', 'Locked Tomb'],
      ['libraryView', 'list'],
      ['libraryDownloadedOnly', 'true'],
      ['libraryHideCompleted', 'false'],
    ]);
    getPreferencesMock.mockImplementation(async (keys: string[]) => {
      const result = new Map<string, string>();
      for (const key of keys) {
        const value = storedPrefs.get(key);
        if (value !== undefined) result.set(key, value);
      }
      return result;
    });
    let exportedBlob: Blob | null = null;
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      exportedBlob = blob as Blob;
      return 'blob:recovery-v5';
    });
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    try {
      mounted = mount(App, { target });

      const findButton = (label: string) =>
        [...target.querySelectorAll<HTMLButtonElement>('button')].find(
          (btn) => btn.textContent?.trim() === label,
        ) ?? null;

      await vi.waitFor(() => {
        expect(findButton('Reset local data')).not.toBeNull();
      });
      await tick();
      await Promise.resolve();
      await tick();

      findButton('Reset local data')?.click();
      flushSync();

      const dialog = target.querySelector('[role="alertdialog"]');
      const exportFirstBtn = [
        ...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? []),
      ].find((btn) => btn.textContent?.trim() === 'Export backup first');
      exportFirstBtn?.click();

      await vi.waitFor(() => {
        expect(createObjectUrlSpy).toHaveBeenCalledOnce();
      });
      const exportedText = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob'));
        reader.readAsText(exportedBlob!);
      });
      const parsedExport = JSON.parse(exportedText) as {
        version: number;
        preferences?: {
          reader?: Record<string, unknown>;
          app?: Record<string, unknown>;
        };
      };
      expect(parsedExport.version).toBe(5);
      expect(parsedExport.preferences?.reader).toMatchObject({
        fontSize: 23,
        volumeButtons: true,
        invertHardwareButtons: true,
      });
      expect(parsedExport.preferences?.app).toMatchObject({
        syncFurthest: 'false',
        libraryShelf: 'want-to-read',
        librarySort: 'recent',
        libraryAuthor: 'Tamsyn Muir',
        librarySeries: 'Locked Tomb',
        libraryView: 'list',
        libraryDownloadedOnly: 'true',
        libraryHideCompleted: 'false',
      });

      setPreferenceMock.mockClear();
      const confirmResetBtn = [
        ...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? []),
      ].find((btn) => btn.textContent?.trim() === 'Reset local data');
      confirmResetBtn?.click();

      await vi.waitFor(() => {
        expect(resetLocalDatabaseMock).toHaveBeenCalledOnce();
      });
      for (const [key, value] of storedPrefs) {
        expect(setPreferenceMock).toHaveBeenCalledWith(key, value);
      }
    } finally {
      getServerMock.mockResolvedValue(savedServer);
      getPreferencesByPrefixMock.mockResolvedValue(new Map());
      getPreferencesMock.mockResolvedValue(new Map());
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      anchorClickSpy.mockRestore();
    }
  });

  it('detects staged-only databases on startup error, opens ConfirmDialog, and exports staged notes in server-scoped and unscoped fallback paths', async () => {
    const serverScopedStaged: StagedReadingNoteRecord = {
      stagedId: 'staged-primary',
      serverId: savedServer.id,
      sourceBookId: `${savedServer.id}:10:100`,
      title: 'Scoped Staged Book',
      author: 'Ada Lovelace',
      series: 'Analytical Notes',
      chapterKey: null,
      fileName: null,
      libraryId: 1,
      seriesId: 10,
      chapterId: 100,
      fileId: null,
      bookmarksJson: JSON.stringify([
        {
          id: 'bm-staged-1',
          cfi: 'epubcfi(/6/2!/4/2)',
          href: 'chapter-1.xhtml',
          percentage: 0.25,
          label: 'Chapter 1',
          savedAt: '2026-10-01T00:00:00.000Z',
        },
      ]),
      annotationsJson: '[]',
      readingStateJson: null,
      updatedAt: '2026-10-01T00:00:00.000Z',
    };
    const otherServerStaged: StagedReadingNoteRecord = {
      stagedId: 'staged-other',
      serverId: 'other-server',
      sourceBookId: 'other-server:20:200',
      title: 'Fallback Staged Book',
      author: 'Grace Hopper',
      series: null,
      chapterKey: null,
      fileName: null,
      libraryId: 2,
      seriesId: 20,
      chapterId: 200,
      fileId: null,
      bookmarksJson: '[]',
      annotationsJson: JSON.stringify([
        {
          id: 'ann-staged-2',
          cfi: 'epubcfi(/6/4!/4/2)',
          excerpt: 'Staged fallback excerpt',
          note: 'Recovered across servers',
          createdAt: '2026-10-02T00:00:00.000Z',
        },
      ]),
      readingStateJson: null,
      updatedAt: '2026-10-02T00:00:00.000Z',
    };

    getServerMock
      .mockRejectedValueOnce(new Error('corrupt database'))
      .mockResolvedValueOnce(savedServer)
      .mockResolvedValueOnce(savedServer);
    getPreferencesByPrefixMock.mockResolvedValue(new Map());
    let exportPass = 0;
    getStagedReadingNotesMock.mockImplementation(async (serverId?: string) => {
      if (serverId === undefined) {
        return exportPass === 0 ? [serverScopedStaged] : [otherServerStaged];
      }
      return exportPass === 0 && serverId === savedServer.id ? [serverScopedStaged] : [];
    });

    const exportedBlobs: Blob[] = [];
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      exportedBlobs.push(blob as Blob);
      return `blob:staged-${exportedBlobs.length}`;
    });
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    try {
      mounted = mount(App, { target });

      const findButton = (label: string) =>
        [...target.querySelectorAll<HTMLButtonElement>('button')].find(
          (btn) => btn.textContent?.trim() === label,
        ) ?? null;

      await vi.waitFor(() => {
        expect(findButton('Reset local data')).not.toBeNull();
        expect(getStagedReadingNotesMock).toHaveBeenCalledWith();
      });
      await tick();
      await Promise.resolve();
      await tick();

      findButton('Reset local data')?.click();
      flushSync();

      expect(confirmSpy).not.toHaveBeenCalled();
      const dialog = target.querySelector('[role="alertdialog"]');
      expect(dialog).not.toBeNull();

      const readBlobJson = async (blob: Blob) => {
        const text = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? ''));
          reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob'));
          reader.readAsText(blob);
        });
        return JSON.parse(text) as {
          books: Array<{
            bookId: string;
            title: string;
            bookmarks: Array<{ id: string }>;
            annotations: Array<{ id: string }>;
          }>;
        };
      };

      const exportFirstBtn = [
        ...(dialog?.querySelectorAll<HTMLButtonElement>('button') ?? []),
      ].find((btn) => btn.textContent?.trim() === 'Export backup first');

      // Pass 1: server-scoped staged notes export
      exportFirstBtn?.click();
      await vi.waitFor(() => {
        expect(exportedBlobs).toHaveLength(1);
      });
      const scopedBackup = await readBlobJson(exportedBlobs[0]!);
      expect(scopedBackup.books).toHaveLength(1);
      expect(scopedBackup.books[0]?.title).toBe('Scoped Staged Book');
      expect(scopedBackup.books[0]?.bookmarks[0]?.id).toBe('bm-staged-1');

      // Pass 2: saved server has no staged notes; falls back to unscoped staged notes across servers
      exportPass = 1;
      exportFirstBtn?.click();
      await vi.waitFor(() => {
        expect(exportedBlobs).toHaveLength(2);
      });
      const fallbackBackup = await readBlobJson(exportedBlobs[1]!);
      expect(fallbackBackup.books).toHaveLength(1);
      expect(fallbackBackup.books[0]?.title).toBe('Fallback Staged Book');
      expect(fallbackBackup.books[0]?.annotations[0]?.id).toBe('ann-staged-2');
    } finally {
      getServerMock.mockResolvedValue(savedServer);
      getStagedReadingNotesMock.mockReset().mockResolvedValue([]);
      confirmSpy.mockRestore();
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      anchorClickSpy.mockRestore();
    }
  });

  it('consumes restored Android exportDocument success on startup error screen and does not replay it in Library', async () => {
    runtimeState.platform = 'android';
    appRestoredListeners.clear();
    getServerMock
      .mockRejectedValueOnce(new Error('corrupt database'))
      .mockResolvedValue(savedServer);
    getBooksMock.mockResolvedValue([downloadedBook]);

    try {
      mounted = mount(App, { target });

      await vi.waitFor(() => {
        expect(appRestoredListeners.size).toBe(1);
      });

      for (const listener of appRestoredListeners) {
        listener({
          pluginId: 'AppPrivateTransfer',
          methodName: 'exportDocument',
          success: true,
          data: { exported: true, fileName: 'turnleaf-recovery-2026-10-01.json' },
        });
      }

      await vi.waitFor(() => {
        expect(
          target.querySelector('[data-startup-restored-export-status]')?.textContent,
        ).toContain('Saved reading notes JSON backup as turnleaf-recovery-2026-10-01.json.');
      });

      const retryButton = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent?.trim() === 'Retry',
      );
      retryButton?.click();

      await vi.waitFor(() => {
        expect(target.textContent).toContain('Static Glows Handbook');
      });
      await tick();
      await Promise.resolve();
      expect(target.textContent).not.toContain('turnleaf-recovery-2026-10-01.json');
    } finally {
      runtimeState.platform = 'web';
      appRestoredListeners.clear();
      getServerMock.mockResolvedValue(savedServer);
    }
  });

  it('shows an explicit error alert with retry and clipboard fallback on startup when Android returns SPOOL_EXPORT_FAILED', async () => {
    runtimeState.platform = 'android';
    appRestoredListeners.clear();
    const stagedNote: StagedReadingNoteRecord = {
      stagedId: 'staged-spool-1',
      serverId: 'primary',
      sourceBookId: 'primary:30:300',
      title: 'Spool Recovery Book',
      author: 'Ursula K. Le Guin',
      series: null,
      chapterKey: null,
      fileName: null,
      libraryId: 1,
      seriesId: 30,
      chapterId: 300,
      fileId: null,
      bookmarksJson: '[]',
      annotationsJson: JSON.stringify([
        {
          id: 'ann-spool-1',
          cfi: 'epubcfi(/6/4!/4/2)',
          excerpt: 'Spool fallback highlight',
          note: 'Saved via fallback',
          createdAt: '2026-10-03T00:00:00.000Z',
        },
      ]),
      readingStateJson: null,
      updatedAt: '2026-10-03T00:00:00.000Z',
    };
    getServerMock.mockRejectedValue(new Error('corrupt database'));
    getStagedReadingNotesMock.mockResolvedValue([stagedNote]);
    exportAndroidDocumentMock
      .mockReset()
      .mockResolvedValue({ exported: true, fileName: 'turnleaf-retry-backup.json' });

    const clipboardWriteText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWriteText },
    });

    try {
      mounted = mount(App, { target });

      await vi.waitFor(() => {
        expect(appRestoredListeners.size).toBe(1);
        expect(target.querySelector('[role="alert"]')?.textContent).toContain(
          'Turnleaf could not open its local data.',
        );
      });

      const emitSpoolFailure = () => {
        for (const listener of appRestoredListeners) {
          listener({
            pluginId: 'AppPrivateTransfer',
            methodName: 'exportDocument',
            success: false,
            error: { message: 'Could not stage export payload.' },
          });
        }
      };

      emitSpoolFailure();

      await vi.waitFor(() => {
        const errorBox = target.querySelector('[data-startup-restored-export-error]');
        expect(errorBox).not.toBeNull();
        expect(errorBox?.querySelector('[role="alert"]')?.textContent).toContain(
          'Could not save the exported file. Try exporting again.',
        );
      });

      const copyButton = [
        ...(target.querySelectorAll<HTMLButtonElement>(
          '[data-startup-restored-export-error] button',
        ) ?? []),
      ].find((btn) => btn.textContent?.trim() === 'Copy JSON backup');
      expect(copyButton).not.toBeNull();
      copyButton?.click();

      await vi.waitFor(() => {
        expect(clipboardWriteText).toHaveBeenCalledOnce();
        expect(
          target.querySelector('[data-startup-restored-export-status]')?.textContent,
        ).toContain('Reading notes JSON copied to clipboard.');
      });
      const copiedPayload = JSON.parse(String(clipboardWriteText.mock.calls[0]?.[0] ?? '{}')) as {
        books: Array<{ title: string }>;
      };
      expect(copiedPayload.books[0]?.title).toBe('Spool Recovery Book');
      expect(target.querySelector('[data-startup-restored-export-error]')).toBeNull();

      // Emit another spool failure and verify one-tap retry calls Android SAF export
      emitSpoolFailure();
      await vi.waitFor(() => {
        expect(target.querySelector('[data-startup-restored-export-error]')).not.toBeNull();
      });

      const retryExportButton = [
        ...(target.querySelectorAll<HTMLButtonElement>(
          '[data-startup-restored-export-error] button',
        ) ?? []),
      ].find((btn) => btn.textContent?.trim() === 'Export JSON backup');
      expect(retryExportButton).not.toBeNull();
      retryExportButton?.click();

      await vi.waitFor(() => {
        expect(exportAndroidDocumentMock).toHaveBeenCalledOnce();
        expect(
          target.querySelector('[data-startup-restored-export-status]')?.textContent,
        ).toContain('Saved reading notes JSON backup as turnleaf-retry-backup.json.');
      });
      expect(target.querySelector('[data-startup-restored-export-error]')).toBeNull();
    } finally {
      runtimeState.platform = 'web';
      appRestoredListeners.clear();
      getServerMock.mockResolvedValue(savedServer);
      getStagedReadingNotesMock.mockReset().mockResolvedValue([]);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it('hydrates Library from a single concurrent startup pass and discards stale loadLocalData generations', async () => {
    let resolveSlowBooks!: (books: BookRecord[]) => void;
    const slowBooksPromise = new Promise<BookRecord[]>((res) => {
      resolveSlowBooks = res;
    });

    getApiKeyMock
      .mockRejectedValueOnce(new Error('keystore locked'))
      .mockResolvedValueOnce('secret-api-key');
    getBooksMock.mockResolvedValueOnce([downloadedBook]).mockReturnValueOnce(slowBooksPromise);

    mounted = mount(App, { target });

    await vi.waitFor(() => {
      expect(target.querySelector('[data-credential-alert]')?.textContent).toContain(
        'Turnleaf could not read the saved Kavita key.',
      );
    });
    expect(getPreferencesMock).toHaveBeenCalledTimes(1);
    expect(getBooksMock).toHaveBeenCalledTimes(1);

    const retryButton = [...target.querySelectorAll<HTMLButtonElement>('.alert button')].find(
      (btn) => btn.textContent?.trim() === 'Retry',
    );
    retryButton?.click();
    await vi.waitFor(() => {
      expect(getBooksMock).toHaveBeenCalledTimes(2);
    });

    // Start a third generation via unmount + remount check or overlapping Retry:
    // here, unmounting while generation 2 is still awaiting slowBooksPromise ensures
    // resolving slowBooksPromise afterwards does not mutate DOM or throw.
    await unmount(mounted);
    mounted = null;
    resolveSlowBooks([
      {
        ...downloadedBook,
        id: 'stale-book',
        title: 'Stale Generation Book',
      },
    ]);
    await tick();
    expect(target.textContent).not.toContain('Stale Generation Book');
  });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve();
  }
  flushSync();
}

describe('App cold-launch parallel hydration', () => {
  let container: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(async () => {
    vi.clearAllMocks();
    await clearDiagnostics();
    ensureElementAnimate();
    runtimeState.platform = 'android';
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    networkListeners.clear();
    document.documentElement.dataset.theme = 'fennec';
    document.documentElement.dataset.mode = 'dark';
    container = document.createElement('div');
    document.body.append(container);

    networkGetStatusMock
      .mockReset()
      .mockResolvedValue({ connected: false, connectionType: 'none' });
    networkAddListenerMock
      .mockReset()
      .mockImplementation(
        async (
          _event: string,
          listener: (status: { connected: boolean; connectionType: string }) => void,
        ) => {
          networkListeners.add(listener);
          return {
            remove: async () => {
              networkListeners.delete(listener);
            },
          };
        },
      );
    capacitorHttpRequestMock.mockReset().mockImplementation(async (options?: { url?: string }) => {
      const url = options?.url ?? 'https://books.example.com/api/Series/v2';
      const data = url.includes('/api/Reader/get-progress')
        ? { pagesRead: 0, bookScrollId: null }
        : [];
      return {
        status: 200,
        headers: {},
        url,
        data,
      };
    });
    prepareCredentialsMock.mockReset().mockResolvedValue(undefined);
    fetchLatestGithubReleaseMock.mockReset().mockResolvedValue(null);
    getServerMock.mockReset().mockResolvedValue(savedServer);
    getPreferencesMock.mockReset().mockResolvedValue(new Map());
    getBooksMock.mockReset().mockResolvedValue([downloadedBook]);
    getSyncStatusMock.mockReset().mockResolvedValue({ pendingCount: 0, failedCount: 0 });
    markDownloadedMock.mockReset().mockResolvedValue(undefined);
    resetLocalDatabaseMock.mockReset().mockResolvedValue(undefined);
    getApiKeyMock.mockReset().mockResolvedValue('secret-api-key');
    loadThemeMock.mockReset().mockResolvedValue(true);
    listDownloadedEpubsMock.mockReset().mockResolvedValue(null);
    verifyDownloadedEpubMock.mockReset().mockResolvedValue({
      relativePath: downloadedBook.downloadPath,
      size: 524_288,
      uri: 'file:///books/book-1.epub',
      webViewUrl: 'blob:book-1',
    });
    cleanupInterruptedEpubDownloadsMock.mockReset().mockResolvedValue(undefined);
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    runtimeState.platform = 'web';
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    networkListeners.clear();
    container.remove();
  });

  it('merges preference reads, overlaps hydration work, skips duplicate Library reads, and shares initial connectivity with online Android release checks', async () => {
    const serverDeferred = deferred<ServerConfig | null>();
    const preferencesDeferred = deferred<Map<string, string>>();
    const networkDeferred = deferred<{ connected: boolean; connectionType: string }>();
    const themeDeferred = deferred<boolean>();
    const apiKeyDeferred = deferred<string | null>();
    const booksDeferred = deferred<BookRecord[]>();

    getServerMock.mockReturnValueOnce(serverDeferred.promise);
    getPreferencesMock.mockReturnValueOnce(preferencesDeferred.promise);
    networkGetStatusMock.mockReturnValueOnce(networkDeferred.promise);
    loadThemeMock.mockReturnValueOnce(themeDeferred.promise);
    getApiKeyMock.mockReturnValueOnce(apiKeyDeferred.promise);
    getBooksMock.mockReturnValueOnce(booksDeferred.promise);

    mounted = mount(App, { target: container });
    await flushMicrotasks(2);

    expect(prepareCredentialsMock).toHaveBeenCalledOnce();
    expect(getServerMock).toHaveBeenCalledOnce();
    expect(getPreferencesMock).toHaveBeenCalledExactlyOnceWith([
      'uiTheme',
      'uiMode',
      'uiLocale',
      'dismissedReleaseVersion',
      'staleCredentialRefs',
      'pendingCleanupJournal',
      'pendingServerIdentityGate',
      'serverIdentityBinding',
      'syncFurthest',
      'libraryShelf',
      'librarySort',
      'libraryAuthor',
      'librarySeries',
      'libraryGenre',
      'libraryTag',
      'libraryView',
      'libraryDownloadedOnly',
      'libraryReadingStatus',
      'libraryHideCompleted',
      'lastOpenBook',
      'reopenLastBook',
      'libraryRatingBadges',
      'seriesRatings',
    ]);
    expect(networkGetStatusMock).toHaveBeenCalledOnce();
    expect(fetchLatestGithubReleaseMock).not.toHaveBeenCalled();
    expect(cleanupInterruptedEpubDownloadsMock).not.toHaveBeenCalled();

    serverDeferred.resolve(savedServer);
    preferencesDeferred.resolve(
      new Map([
        ['uiTheme', 'catppuccin'],
        ['uiMode', 'dark'],
        ['librarySort', 'recent'],
        ['libraryDownloadedOnly', 'true'],
        ['libraryHideCompleted', 'false'],
      ]),
    );
    await flushMicrotasks(4);

    expect(loadThemeMock).toHaveBeenCalledExactlyOnceWith('catppuccin');
    expect(getApiKeyMock).toHaveBeenCalledExactlyOnceWith('cred-1');
    expect(getBooksMock).toHaveBeenCalledExactlyOnceWith('server-1', {
      includeDescription: false,
    });
    expect(fetchLatestGithubReleaseMock).not.toHaveBeenCalled();
    expect(cleanupInterruptedEpubDownloadsMock).not.toHaveBeenCalled();

    themeDeferred.resolve(true);
    apiKeyDeferred.resolve('secret-api-key');
    booksDeferred.resolve([downloadedBook]);
    networkDeferred.resolve({ connected: false, connectionType: 'none' });
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Static Glows Handbook');
    });
    await flushMicrotasks(8);

    expect(document.documentElement.dataset.mode).toBe('dark');
    expect(document.documentElement.dataset.theme).toBe('catppuccin');
    expect(container.textContent).toContain('Static Glows Handbook');
    expect(container.textContent).toContain('No network connection. Showing your saved library.');
    const filterButtons = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '[role="group"][aria-label="Library filters"] button',
      ),
    ];
    expect(
      filterButtons
        .find((btn) => btn.textContent?.includes('Downloaded Only'))
        ?.getAttribute('aria-pressed'),
    ).toBe('true');
    const readingStatusSelect = container.querySelector<HTMLSelectElement>(
      '#library-reading-status-filter',
    );
    expect(readingStatusSelect).not.toBeNull();
    expect(readingStatusSelect?.value).toBe('all');
    expect(getPreferencesMock).toHaveBeenCalledOnce();
    expect(getBooksMock).toHaveBeenCalledOnce();
    expect(networkGetStatusMock).toHaveBeenCalledOnce();
    expect(fetchLatestGithubReleaseMock).not.toHaveBeenCalled();
    expect(cleanupInterruptedEpubDownloadsMock).toHaveBeenCalled();

    await unmount(mounted);
    mounted = null;
    container.innerHTML = '';
    const onlineBooksDeferred = deferred<BookRecord[]>();
    getBooksMock.mockReturnValueOnce(onlineBooksDeferred.promise);
    networkGetStatusMock.mockReset().mockResolvedValue({ connected: true, connectionType: 'wifi' });

    mounted = mount(App, { target: container });
    await vi.waitFor(() => {
      expect(fetchLatestGithubReleaseMock).toHaveBeenCalledOnce();
    });
    expect(networkGetStatusMock).toHaveBeenCalledOnce();
    onlineBooksDeferred.resolve([downloadedBook]);
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Static Glows Handbook');
    });
  });

  it('preserves Retry, Enter auth key, Reset local data, and post-unmount diagnostic guards', async () => {
    getApiKeyMock.mockRejectedValueOnce(new Error('keystore locked'));
    mounted = mount(App, { target: container });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-credential-alert]')?.textContent).toContain(
        'Turnleaf could not read the saved Kavita key. Retry or enter the key again.',
      );
    });
    expect(exportDiagnostics({ appVersion: '0.3.5', platform: 'android' })).toContain(
      'startup endpoint=local/credentials detail=credential-read-failed',
    );
    const enterKeyBtn = [...container.querySelectorAll<HTMLButtonElement>('.alert button')].find(
      (btn) => btn.textContent?.trim() === 'Enter auth key',
    );
    enterKeyBtn?.click();
    flushSync();
    expect(container.textContent).toContain('Reconnect to Kavita');

    await unmount(mounted);
    container.innerHTML = '';
    await clearDiagnostics();

    getServerMock.mockRejectedValueOnce(new Error('sqlite corrupt')).mockResolvedValueOnce(null);
    const confirmSpy = vi.spyOn(window, 'confirm');
    try {
      mounted = mount(App, { target: container });
      await vi.waitFor(() => {
        expect(container.querySelector('[role="alert"]')?.textContent ?? '').toContain(
          'Turnleaf could not open its local data.',
        );
      });
      const resetBtn = [...container.querySelectorAll<HTMLButtonElement>('.alert button')].find(
        (btn) => btn.textContent?.includes('Reset local data'),
      );
      resetBtn?.click();
      const dialog = await vi.waitFor(() => {
        const el = container.querySelector<HTMLElement>('[role="alertdialog"]');
        expect(el).not.toBeNull();
        return el!;
      });
      expect(confirmSpy).not.toHaveBeenCalled();
      const confirmResetBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent?.trim() === 'Reset local data',
      );
      confirmResetBtn?.click();
      await vi.waitFor(() => {
        expect(resetLocalDatabaseMock).toHaveBeenCalledOnce();
        expect(container.textContent).toContain('Your books,');
      });
    } finally {
      confirmSpy.mockRestore();
    }

    await unmount(mounted);
    container.innerHTML = '';
    await clearDiagnostics();

    const staleBooks = deferred<BookRecord[]>();
    getBooksMock.mockReturnValueOnce(staleBooks.promise);
    mounted = mount(App, { target: container });
    await flushMicrotasks(4);
    await unmount(mounted);
    mounted = null;
    staleBooks.reject(new Error('late sqlite failure'));
    await flushMicrotasks(4);
    expect(exportDiagnostics({ appVersion: '0.3.5', platform: 'android' })).not.toContain(
      'database-open-failed',
    );
  });

  it('reconciles WebView offline state, unvalidated LAN Wi-Fi, and stale startup Network.getStatus', async () => {
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    networkGetStatusMock.mockResolvedValue({ connected: true, connectionType: 'wifi' });

    mounted = mount(App, { target: container });
    await vi.waitFor(() => {
      expect(container.textContent).toContain('No network connection. Showing your saved library.');
    });
    await flushMicrotasks(6);
    expect(capacitorHttpRequestMock).not.toHaveBeenCalled();

    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => {
      expect(capacitorHttpRequestMock).toHaveBeenCalled();
    });

    await unmount(mounted);
    mounted = null;
    container.innerHTML = '';
    capacitorHttpRequestMock.mockClear();

    networkGetStatusMock
      .mockResolvedValueOnce({ connected: true, connectionType: 'wifi' })
      .mockResolvedValue({ connected: false, connectionType: 'none' });

    mounted = mount(App, { target: container });
    await vi.waitFor(() => {
      expect(container.textContent).toContain('No network connection. Showing your saved library.');
    });
    expect(capacitorHttpRequestMock).not.toHaveBeenCalled();

    networkGetStatusMock.mockResolvedValue({ connected: true, connectionType: 'wifi' });
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    await vi.waitFor(() => {
      expect(capacitorHttpRequestMock).toHaveBeenCalled();
    });

    await unmount(mounted);
    mounted = null;
    container.innerHTML = '';
    capacitorHttpRequestMock.mockClear();

    networkGetStatusMock.mockResolvedValue({ connected: false, connectionType: 'wifi' });
    mounted = mount(App, { target: container });
    await vi.waitFor(() => {
      expect(capacitorHttpRequestMock).toHaveBeenCalled();
    });
  });

  it('preserves reconnect/disconnect ordering against stale async Network.getStatus reads during startup', async () => {
    // 1. Slow initial Network.getStatus() resolving online AFTER a disconnect event must not overwrite disconnect.
    const slowInitialStatus = deferred<{ connected: boolean; connectionType: string }>();
    networkGetStatusMock.mockReturnValueOnce(slowInitialStatus.promise);

    mounted = mount(App, { target: container });
    await flushMicrotasks(4);
    expect(networkListeners.size).toBe(1);

    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    slowInitialStatus.resolve({ connected: true, connectionType: 'wifi' });

    await vi.waitFor(() => {
      expect(container.textContent).toContain('No network connection. Showing your saved library.');
    });
    await flushMicrotasks(8);
    expect(capacitorHttpRequestMock).not.toHaveBeenCalled();
    expect(networkListeners.size).toBe(1);

    await unmount(mounted);
    mounted = null;
    expect(networkListeners.size).toBe(0);
    container.innerHTML = '';

    // 2. Slow native confirmation Network.getStatus() superseded by a newer disconnect must not overwrite disconnect.
    const slowConfirmStatus = deferred<{ connected: boolean; connectionType: string }>();
    const booksHold = deferred<BookRecord[]>();
    getBooksMock.mockReturnValueOnce(booksHold.promise);
    networkGetStatusMock
      .mockResolvedValueOnce({ connected: false, connectionType: 'none' })
      .mockReturnValueOnce(slowConfirmStatus.promise)
      .mockResolvedValue({ connected: false, connectionType: 'none' });

    mounted = mount(App, { target: container });
    await flushMicrotasks(4);

    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    slowConfirmStatus.resolve({ connected: true, connectionType: 'wifi' });
    booksHold.resolve([downloadedBook]);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('No network connection. Showing your saved library.');
    });
    await flushMicrotasks(8);
    expect(capacitorHttpRequestMock).not.toHaveBeenCalled();

    await unmount(mounted);
    mounted = null;
    expect(networkListeners.size).toBe(0);
    container.innerHTML = '';

    // 3. Disconnect followed by confirmed reconnect during startup comes online and refreshes catalog.
    const booksHoldReconnect = deferred<BookRecord[]>();
    getBooksMock.mockReturnValueOnce(booksHoldReconnect.promise);
    networkGetStatusMock
      .mockResolvedValueOnce({ connected: false, connectionType: 'none' })
      .mockResolvedValue({ connected: true, connectionType: 'wifi' });

    mounted = mount(App, { target: container });
    await flushMicrotasks(4);

    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    booksHoldReconnect.resolve([downloadedBook]);

    await vi.waitFor(() => {
      expect(capacitorHttpRequestMock).toHaveBeenCalled();
    });
  });

  it('delivers networkStatusChange events arriving before Library finishes subscribing without loss or duplication', async () => {
    // Case A: Disconnect arrives while Library's own Network.addListener is still pending on the bridge.
    let libraryListenerCallback:
      ((status: { connected: boolean; connectionType: string }) => void) | null = null;
    const libraryAddListenerDeferred = deferred<{ remove: () => Promise<void> }>();
    let addListenerCalls = 0;
    networkAddListenerMock.mockImplementation(
      (
        _event: string,
        listener: (status: { connected: boolean; connectionType: string }) => void,
      ) => {
        addListenerCalls += 1;
        if (addListenerCalls === 1) {
          networkListeners.add(listener);
          return Promise.resolve({
            remove: async () => {
              networkListeners.delete(listener);
            },
          });
        }
        libraryListenerCallback = listener;
        return libraryAddListenerDeferred.promise;
      },
    );
    networkGetStatusMock.mockResolvedValue({ connected: true, connectionType: 'wifi' });

    mounted = mount(App, { target: container });
    await vi.waitFor(() => {
      expect(addListenerCalls).toBe(2);
    });
    // Library has not registered its listener yet; emit disconnect now!
    networkGetStatusMock.mockResolvedValue({ connected: false, connectionType: 'none' });
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }

    networkListeners.add(libraryListenerCallback!);
    libraryAddListenerDeferred.resolve({
      remove: async () => {
        networkListeners.delete(libraryListenerCallback!);
      },
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain('No network connection. Showing your saved library.');
    });
    await flushMicrotasks(8);
    expect(capacitorHttpRequestMock).not.toHaveBeenCalled();
    expect(networkListeners.size).toBe(1);

    await unmount(mounted);
    mounted = null;
    expect(networkListeners.size).toBe(0);
    container.innerHTML = '';
    capacitorHttpRequestMock.mockClear();

    // Case B: Reconnect arrives after offline boot while Library's Network.addListener is still pending.
    let secondLibraryCallback:
      ((status: { connected: boolean; connectionType: string }) => void) | null = null;
    const secondLibraryAddListenerDeferred = deferred<{ remove: () => Promise<void> }>();
    addListenerCalls = 0;
    networkAddListenerMock.mockImplementation(
      (
        _event: string,
        listener: (status: { connected: boolean; connectionType: string }) => void,
      ) => {
        addListenerCalls += 1;
        if (addListenerCalls === 1) {
          networkListeners.add(listener);
          return Promise.resolve({
            remove: async () => {
              networkListeners.delete(listener);
            },
          });
        }
        secondLibraryCallback = listener;
        return secondLibraryAddListenerDeferred.promise;
      },
    );
    networkGetStatusMock.mockResolvedValue({ connected: false, connectionType: 'none' });

    mounted = mount(App, { target: container });
    await vi.waitFor(() => {
      expect(addListenerCalls).toBe(2);
    });
    expect(container.textContent).toContain('No network connection. Showing your saved library.');

    networkGetStatusMock.mockResolvedValue({ connected: true, connectionType: 'wifi' });
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }

    networkListeners.add(secondLibraryCallback!);
    secondLibraryAddListenerDeferred.resolve({
      remove: async () => {
        networkListeners.delete(secondLibraryCallback!);
      },
    });

    await vi.waitFor(() => {
      expect(
        capacitorHttpRequestMock.mock.calls.filter(([options]) =>
          String((options as { url?: string } | undefined)?.url ?? '').includes(
            '/api/Library/libraries',
          ),
        ),
      ).toHaveLength(1);
    });
    await flushMicrotasks(8);
    expect(
      capacitorHttpRequestMock.mock.calls.filter(([options]) =>
        String((options as { url?: string } | undefined)?.url ?? '').includes(
          '/api/Library/libraries',
        ),
      ),
    ).toHaveLength(1);
    expect(networkListeners.size).toBe(1);

    await unmount(mounted);
    mounted = null;
    expect(networkListeners.size).toBe(0);
    container.innerHTML = '';
    capacitorHttpRequestMock.mockClear();

    // Case C: Disconnect arrives after App finishes loadLocalData(), while Library is still running
    // reconcileLocalDownloads() before calling Network.addListener at all.
    addListenerCalls = 0;
    networkAddListenerMock.mockImplementation(
      async (
        _event: string,
        listener: (status: { connected: boolean; connectionType: string }) => void,
      ) => {
        addListenerCalls += 1;
        networkListeners.add(listener);
        return {
          remove: async () => {
            networkListeners.delete(listener);
          },
        };
      },
    );
    const reconcileHold = deferred<Array<{ relativePath: string; size: number }> | null>();
    listDownloadedEpubsMock.mockReturnValueOnce(reconcileHold.promise);
    networkGetStatusMock.mockResolvedValue({ connected: true, connectionType: 'wifi' });

    mounted = mount(App, { target: container });
    await vi.waitFor(() => {
      expect(cleanupInterruptedEpubDownloadsMock).toHaveBeenCalled();
    });
    // Library is mounted and awaiting listDownloadedEpubs, so it has NOT called Network.addListener yet.
    expect(addListenerCalls).toBe(1);

    networkGetStatusMock.mockResolvedValue({ connected: false, connectionType: 'none' });
    for (const listener of networkListeners) {
      listener({ connected: false, connectionType: 'none' });
    }
    reconcileHold.resolve(null);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('No network connection. Showing your saved library.');
    });
    await flushMicrotasks(8);
    expect(addListenerCalls).toBe(2);
    expect(capacitorHttpRequestMock).not.toHaveBeenCalled();
    expect(networkListeners.size).toBe(1);
  });

  it('cleans up startup Network.addListener across unmount during hydration, missing keys, errors, and Retry', async () => {
    // 1. Unmount while App's Network.addListener promise itself is still pending.
    const pendingHandleRemove = vi.fn().mockResolvedValue(undefined);
    const appAddListenerDeferred = deferred<{ remove: () => Promise<void> }>();
    const pendingBooks = deferred<BookRecord[]>();
    networkAddListenerMock.mockReturnValueOnce(appAddListenerDeferred.promise);
    getBooksMock.mockReturnValueOnce(pendingBooks.promise);

    mounted = mount(App, { target: container });
    await flushMicrotasks(4);
    await unmount(mounted);
    mounted = null;

    appAddListenerDeferred.resolve({ remove: pendingHandleRemove });
    pendingBooks.resolve([downloadedBook]);
    await flushMicrotasks(6);
    expect(pendingHandleRemove).toHaveBeenCalledOnce();
    expect(networkListeners.size).toBe(0);

    // 2. Credential errors leave local books available and retain one Library listener.
    getApiKeyMock
      .mockRejectedValueOnce(new Error('keystore locked'))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('secret-api-key');

    mounted = mount(App, { target: container });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-credential-alert]')?.textContent).toContain(
        'Turnleaf could not read the saved Kavita key.',
      );
    });
    expect(container.textContent).toContain('Static Glows Handbook');
    expect(networkListeners.size).toBe(1);
    expect(capacitorHttpRequestMock).not.toHaveBeenCalled();

    // Retry returns no key and keeps the same offline library available.
    const retryBtn = [...container.querySelectorAll<HTMLButtonElement>('.alert button')].find(
      (btn) => btn.textContent?.trim() === 'Retry',
    );
    retryBtn?.click();
    await vi.waitFor(() => {
      expect(container.querySelector('[data-credential-alert]')?.textContent).toContain(
        'Enter a Kavita auth key.',
      );
    });
    expect(networkListeners.size).toBe(1);

    await unmount(mounted);
    mounted = null;
    container.innerHTML = '';

    // Mount again with valid key -> hands off to Library (1 active listener) -> unmount cleans up to 0.
    mounted = mount(App, { target: container });
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Static Glows Handbook');
    });
    expect(networkListeners.size).toBe(1);

    await unmount(mounted);
    mounted = null;
    expect(networkListeners.size).toBe(0);
  });

  it('completes local download file reconciliation before publishing cached Library rows on startup', async () => {
    const unadoptedBook: BookRecord = {
      ...downloadedBook,
      downloadPath: null,
      downloadStatus: 'none',
    };
    const epubScanDeferred = deferred<Array<{ relativePath: string; size: number }> | null>();
    getBooksMock.mockResolvedValueOnce([unadoptedBook]);
    getPreferencesMock.mockResolvedValueOnce(new Map([['libraryDownloadedOnly', 'true']]));
    listDownloadedEpubsMock.mockReturnValueOnce(epubScanDeferred.promise);

    mounted = mount(App, { target: container });
    await flushMicrotasks(8);

    // Before listDownloadedEpubs / reconcileLocalDownloads finishes, Library stays in loading state
    // rather than publishing stale unadopted rows or an empty filtered state.
    expect(container.querySelector('[data-book-open]')).toBeNull();
    expect(markDownloadedMock).not.toHaveBeenCalled();

    epubScanDeferred.resolve([{ relativePath: 'books/book-1.epub', size: 524_288 }]);

    await vi.waitFor(() => {
      expect(markDownloadedMock).toHaveBeenCalledWith('book-1', 'books/book-1.epub', 524_288, {
        downloadedBytes: 524_288,
        downloadedPages: undefined,
        preserveCatalogBaseline: true,
      });
      expect(
        container.querySelector('[aria-label*="downloaded for offline reading"]'),
      ).not.toBeNull();
    });
  });

  it('keeps cached catalog, covers, and sync fail-closed during parallel startup when pendingServerIdentityGate is set', async () => {
    const requestedUrls: string[] = [];
    const persistedPrefs = new Map<string, string>([
      [
        'serverIdentityBinding',
        JSON.stringify({
          serverId: 'server-1',
          accountKey: '1:reader',
          libraryFingerprint: '1:2:books',
          libraries: [{ id: 1, name: 'Books', type: 2 }],
          verifiedAt: '2026-09-01T00:00:00.000Z',
        }),
      ],
      [
        'pendingServerIdentityGate',
        JSON.stringify({
          serverId: 'server-1',
          expectedAccountKey: '1:reader',
          libraryFingerprint: '1:2:books',
          createdAt: '2026-09-02T00:00:00.000Z',
          reason: 'verify-continuity',
        }),
      ],
    ]);

    getPreferencesMock.mockImplementation(async (keys: readonly string[]) => {
      const result = new Map<string, string>();
      for (const key of keys) {
        const value = persistedPrefs.get(key);
        if (value !== undefined) result.set(key, value);
      }
      return result;
    });
    setPreferenceMock.mockImplementation(async (key: string, value: string) => {
      persistedPrefs.set(key, value);
    });

    const accountDeferred = deferred<{ id: number; username: string }>();
    capacitorHttpRequestMock.mockImplementation(async (options?: { url?: string }) => {
      const url = options?.url ?? '';
      requestedUrls.push(url);
      if (url.endsWith('/api/Library/libraries')) {
        return { status: 200, headers: {}, url, data: [{ id: 1, name: 'Books', type: 2 }] };
      }
      if (url.endsWith('/api/Health')) {
        return { status: 200, headers: {}, url, data: { version: '0.8.8' } };
      }
      if (url.endsWith('/api/Account/refresh-account')) {
        return { status: 200, headers: {}, url, data: await accountDeferred.promise };
      }
      if (url.includes('/api/Series/series-detail')) {
        return {
          status: 200,
          headers: {},
          url,
          data: {
            chapters: [],
            specials: [],
            storylineChapters: [],
            volumes: [
              {
                id: 100,
                number: 1,
                name: '1',
                pages: 200,
                pagesRead: 40,
                chapters: [
                  {
                    id: 1000,
                    range: '1',
                    number: '1',
                    titleName: 'Static Glows Handbook',
                    pages: 200,
                    pagesRead: 40,
                    files: [{ id: 1, format: 3, bytes: 524_288 }],
                    writers: [{ name: 'Ada Lovelace' }],
                  },
                ],
              },
            ],
          },
        };
      }
      if (url.includes('/api/Series/v2')) {
        return {
          status: 200,
          headers: {},
          url,
          data: [
            {
              id: 10,
              libraryId: 1,
              name: 'Performance Notes',
              format: 3,
              pages: 200,
              pagesRead: 40,
            },
          ],
        };
      }
      if (url.includes('/api/Reader/get-progress')) {
        return { status: 200, headers: {}, url, data: { pagesRead: 40, bookScrollId: null } };
      }
      return { status: 200, headers: {}, url, data: [] };
    });

    // Offline cold launch with pendingServerIdentityGate: downloaded books remain visible and readable
    // offline while cover requests and progress uploads stay paused until verification completes.
    networkGetStatusMock.mockResolvedValue({ connected: false, connectionType: 'none' });
    mounted = mount(App, { target: container });
    await vi.waitFor(() => {
      expect(container.textContent).toContain('Static Glows Handbook');
    });
    expect(listDownloadedEpubsMock).toHaveBeenCalledTimes(1);
    expect(requestedUrls).toEqual([]);

    // Reconnect starts refresh + account probe; before /api/Account/refresh-account resolves,
    // local books remain accessible while remote cover downloads and progress uploads stay blocked.
    networkGetStatusMock.mockResolvedValue({ connected: true, connectionType: 'wifi' });
    for (const listener of networkListeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }

    await vi.waitFor(() => {
      expect(requestedUrls.some((url) => url.endsWith('/api/Account/refresh-account'))).toBe(true);
    });
    expect(container.textContent).toContain('Static Glows Handbook');
    expect(requestedUrls.some((url) => url.includes('/api/Image/'))).toBe(false);
    expect(requestedUrls.some((url) => url.includes('/api/Reader/save-progress'))).toBe(false);

    // Once account + catalog continuity verify, the gate clears and Library publishes the verified book.
    accountDeferred.resolve({ id: 1, username: 'reader' });
    await vi.waitFor(() => {
      expect(saveServerMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'server-1' }),
        expect.objectContaining({
          pendingIdentityGate: null,
          expectedCurrentServerId: 'server-1',
        }),
      );
    });
    expect(container.textContent).toContain('Static Glows Handbook');
  });
});
