// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import type * as CapacitorCoreModule from '@capacitor/core';
import type { BookRecord, ServerConfig } from './lib/database/database';
import type * as DatabaseModule from './lib/database/database';
import type * as NativeDownloadModule from './lib/downloads/native-download';
import type * as ReleasesModule from './lib/github/releases';
import type * as SessionModule from './lib/reader/session';
import type * as ThemesModule from './lib/themes/themes';

const {
  runtimeState,
  networkGetStatusMock,
  networkAddListenerMock,
  fetchLatestGithubReleaseMock,
  getServerMock,
  getPreferencesMock,
  setPreferenceMock,
  setPreferencesMock,
  getBooksMock,
  getBookAnnotationCountsMock,
  getBookBookmarkCountsMock,
  getServerAnnotationsMock,
  getReadingStateMock,
  getSyncStatusMock,
  removeServerMock,
  resetLocalDatabaseMock,
  getApiKeyMock,
  removeApiKeyMock,
  loadThemeMock,
  verifyDownloadedEpubMock,
  cleanupInterruptedEpubDownloadsMock,
  clearCoverCacheMock,
  openSessionMock,
  destroySessionMock,
} = vi.hoisted(() => ({
  runtimeState: {
    platform: 'web' as 'web' | 'ios' | 'android',
  },
  networkGetStatusMock: vi
    .fn()
    .mockResolvedValue({ connected: false, connectionType: 'none' as string }),
  networkAddListenerMock: vi.fn().mockResolvedValue({ remove: async () => {} }),
  fetchLatestGithubReleaseMock: vi.fn(),
  getServerMock: vi.fn(),
  getPreferencesMock: vi.fn(),
  setPreferenceMock: vi.fn(),
  setPreferencesMock: vi.fn(),
  getBooksMock: vi.fn(),
  getBookAnnotationCountsMock: vi.fn(),
  getBookBookmarkCountsMock: vi.fn(),
  getServerAnnotationsMock: vi.fn(),
  getReadingStateMock: vi.fn(),
  getSyncStatusMock: vi.fn(),
  removeServerMock: vi.fn(),
  resetLocalDatabaseMock: vi.fn(),
  getApiKeyMock: vi.fn(),
  removeApiKeyMock: vi.fn(),
  loadThemeMock: vi.fn(),
  verifyDownloadedEpubMock: vi.fn(),
  cleanupInterruptedEpubDownloadsMock: vi.fn(),
  clearCoverCacheMock: vi.fn(),
  openSessionMock: vi.fn(),
  destroySessionMock: vi.fn(),
}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCoreModule>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => runtimeState.platform !== 'web',
      getPlatform: () => runtimeState.platform,
    },
  };
});

vi.mock('./lib/github/releases', async (importOriginal) => {
  const actual = await importOriginal<typeof ReleasesModule>();
  return {
    ...actual,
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

vi.mock('./lib/native/credentials', () => ({
  getApiKey: getApiKeyMock,
  removeApiKey: removeApiKeyMock,
  saveApiKey: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./lib/database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    createServerId: vi.fn(() => 'server-new'),
    getServer: getServerMock,
    getPreferences: getPreferencesMock,
    setPreference: setPreferenceMock,
    setPreferences: setPreferencesMock,
    getBooks: getBooksMock,
    getBookById: vi.fn(),
    getBookAnnotationCounts: getBookAnnotationCountsMock,
    getBookBookmarkCounts: getBookBookmarkCountsMock,
    getServerAnnotations: getServerAnnotationsMock,
    getBookAnnotations: vi.fn().mockResolvedValue([]),
    getBookBookmarks: vi.fn().mockResolvedValue([]),
    getBookHistory: vi.fn().mockResolvedValue([]),
    deleteBookAnnotation: vi.fn(),
    deleteBookBookmark: vi.fn(),
    recordBookHistory: vi.fn().mockResolvedValue([]),
    renameBookBookmark: vi.fn(),
    saveBookAnnotation: vi.fn(),
    saveBookBookmark: vi.fn(),
    saveResolvedBookAnnotations: vi.fn(),
    saveResolvedBookBookmarks: vi.fn(),
    updateBookAnnotationNote: vi.fn(),
    getReadingState: getReadingStateMock,
    getSyncStatus: getSyncStatusMock,
    removeServer: removeServerMock,
    resetLocalDatabase: resetLocalDatabaseMock,
    acceptRemoteProgress: vi.fn(),
    markDownloaded: vi.fn(),
    markBookCompleted: vi.fn(),
    removeDownload: vi.fn(),
    reconcileBooks: vi.fn(),
    saveLocalProgress: vi.fn(),
    saveRemoteProgress: vi.fn(),
    saveServer: vi.fn(),
  };
});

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
    listDownloadedEpubs: vi.fn().mockResolvedValue(null),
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
    addListener: vi.fn().mockResolvedValue({ remove: async () => {} }),
    exitApp: vi.fn(),
  },
}));

vi.mock('./lib/reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    resolveReaderKeyboardAction: vi.fn(() => null),
    ReaderSession: class MockReaderSession {
      open = openSessionMock;
      tableOfContents = () => [];
      getVisiblePassages = () => [];
      clearTextSelection = vi.fn();
      updateHighlights = vi.fn();
      resolveAnnotationLocations = vi.fn(async (items: unknown[]) => items);
      resolveBookmarkLocations = vi.fn(async (items: unknown[]) => items);
      destroy = destroySessionMock;
    },
  };
});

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
    fetchLatestGithubReleaseMock.mockReset();
    fetchLatestGithubReleaseMock.mockResolvedValue({
      version: '0.3.5+271',
      title: 'Turnleaf 0.3.5',
      publishedAt: '2026-11-28T00:00:00Z',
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
    getBookAnnotationCountsMock.mockReset();
    getBookAnnotationCountsMock.mockResolvedValue(new Map());
    getBookBookmarkCountsMock.mockReset();
    getBookBookmarkCountsMock.mockResolvedValue(new Map());
    getServerAnnotationsMock.mockReset();
    getServerAnnotationsMock.mockResolvedValue([]);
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
      publishedAt: '2026-11-29T00:00:00Z',
      releaseUrl: 'https://github.com/sgerner/turnleaf/releases/tag/v0.3.6%2B280',
      downloadUrl:
        'https://github.com/sgerner/turnleaf/releases/download/v0.3.6%2B280/turnleaf.apk',
    });
    instance = mount(App, { target: host });
    await vi.waitFor(() => {
      expect(host.querySelector('.release-banner')).not.toBeNull();
    });
    await tick();
    expect(host.querySelector('.release-banner p.font-medium')?.textContent?.trim()).toBe(
      'Turnleaf 0.3.6 · Accessibility Update',
    );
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
    await import('./lib/components/Reader.svelte');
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

  it('hides dismissed versions across restarts, marks .release-banner inert during overlays, and supports manual Check for updates in Android Settings', async () => {
    getServerMock.mockResolvedValue(savedServer);
    getApiKeyMock.mockResolvedValue('secret-api-key');
    networkGetStatusMock.mockResolvedValue({ connected: true, connectionType: 'wifi' });
    persistedPreferences.set('dismissedReleaseVersion', '0.5.0');
    fetchLatestGithubReleaseMock.mockResolvedValue({
      version: '0.5.0+12',
      title: 'Turnleaf 0.5.0',
      releaseUrl: 'https://github.com/sgerner/turnleaf/releases/tag/v0.5.0%2B12',
      downloadUrl:
        'https://github.com/sgerner/turnleaf/releases/download/v0.5.0%2B12/app-release.apk',
    });

    // Capture networkStatusChange listener before mounting so we can toggle offline live
    let networkListener:
      ((status: { connected: boolean; connectionType?: string }) => void) | undefined;
    networkAddListenerMock.mockImplementation(async (event: string, cb: typeof networkListener) => {
      if (event === 'networkStatusChange') networkListener = cb;
      return { remove: async () => {} };
    });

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

    // Open Android Settings and click Check for updates online
    host.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')!.click();
    flushSync();

    const findCheckButton = () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find((button) =>
        button.textContent?.includes('Check for updates'),
      ) ?? null;

    const checkButton = findCheckButton();
    expect(checkButton).not.toBeNull();
    expect(checkButton?.disabled).toBe(false);

    checkButton!.click();

    await vi.waitFor(() => {
      expect(setPreferenceMock).toHaveBeenCalledWith('dismissedReleaseVersion', '');
      expect(fetchLatestGithubReleaseMock).toHaveBeenCalledTimes(2);
      expect(host.querySelector('.release-banner')).not.toBeNull();
    });
    await tick();

    const banner = host.querySelector<HTMLElement>('.release-banner')!;
    expect(banner.textContent).toContain('Turnleaf 0.5.0');
    expect(banner.textContent).not.toContain('Turnleaf 0.5.0 · Turnleaf 0.5.0');
    expect(banner.textContent).toContain('A newer GitHub release is available.');
    expect(banner.inert).toBe(false);

    // Opening Settings overlay marks .release-banner inert; dropping offline or onto LAN-only Wi-Fi disables Check for updates
    host.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')!.click();
    flushSync();
    await tick();
    expect(banner.inert).toBe(true);

    expect(networkListener).toBeDefined();
    networkGetStatusMock.mockResolvedValue({ connected: false, connectionType: 'wifi' });
    networkListener!({ connected: false, connectionType: 'wifi' });
    await vi.waitFor(() => {
      expect(findCheckButton()?.disabled).toBe(true);
    });

    networkGetStatusMock.mockResolvedValue({ connected: false, connectionType: 'none' });
    networkListener!({ connected: false, connectionType: 'none' });
    await vi.waitFor(() => {
      expect(findCheckButton()?.disabled).toBe(true);
    });

    // Reconnect and verify focus stays inside Settings when no newer release is found
    networkGetStatusMock.mockResolvedValue({ connected: true, connectionType: 'wifi' });
    fetchLatestGithubReleaseMock.mockResolvedValueOnce(null);
    flushSync(() => {
      networkListener!({ connected: true, connectionType: 'wifi' });
    });
    await vi.waitFor(() => {
      expect(findCheckButton()?.disabled).toBe(false);
    });
    const reenabledButton = findCheckButton()!;
    reenabledButton.focus();
    reenabledButton.click();

    await vi.waitFor(() => {
      expect(host.querySelector('[role="dialog"]')?.textContent).toContain(
        'No newer release was found',
      );
    });
    await tick();
    expect(host.querySelector('[role="dialog"]')?.contains(document.activeElement)).toBe(true);

    // Non-Android Settings (web and iOS) omit Check for updates and never render Download APK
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
    getBookAnnotationCountsMock.mockResolvedValue(new Map());
    getBookBookmarkCountsMock.mockResolvedValue(new Map());
    getServerAnnotationsMock.mockResolvedValue([]);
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
      { timeout: 5_000 },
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

  it('scopes library study-data counts to the active server ID and clears the library view on server deletion', async () => {
    getBookAnnotationCountsMock.mockImplementation(async (serverId: string) =>
      serverId === 'server-1' ? new Map([[downloadedBook.id, 2]]) : new Map(),
    );
    getBookBookmarkCountsMock.mockImplementation(async (serverId: string) =>
      serverId === 'server-1' ? new Map([[downloadedBook.id, 1]]) : new Map(),
    );

    mounted = mount(App, { target });

    await vi.waitFor(() => {
      expect(getBookAnnotationCountsMock).toHaveBeenCalledWith('server-1');
      expect(getBookBookmarkCountsMock).toHaveBeenCalledWith('server-1');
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
      expect(removeApiKeyMock).toHaveBeenCalledWith('cred-1');
    });
    flushSync();

    expect(target.textContent).not.toContain('Static Glows Handbook');
  });

  it('prompts before resetting local data that valid downloaded EPUB files remain and reconnect after sync', async () => {
    getServerMock.mockRejectedValueOnce(new Error('corrupt database'));
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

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
      flushSync();

      expect(confirmSpy).toHaveBeenCalledWith(
        'Reset local data? This clears saved reading progress, settings, and server configuration. Valid downloaded EPUB files stay on this device and reconnect after library sync.',
      );
      await vi.waitFor(() => {
        expect(resetLocalDatabaseMock).toHaveBeenCalledOnce();
      });
    } finally {
      confirmSpy.mockRestore();
    }
  });
});
