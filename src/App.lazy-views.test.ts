// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as BookOpenModule from './lib/components/book-open';
import type * as DatabaseModule from './lib/database/database';
import type { BookRecord, ServerConfig } from './lib/database/database';
import type * as DownloadSessionModule from './lib/downloads/download-session';
import type * as EpubValidationModule from './lib/downloads/epub-validation';
import type * as NativeDownloadModule from './lib/downloads/native-download';
import type * as ReleasesModule from './lib/github/releases';
import type * as DocumentExportModule from './lib/native/document-export';
import type * as NotesBackupModule from './lib/reader/notes-backup';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const savedServer: ServerConfig = {
  id: 'primary',
  displayName: 'Books',
  baseUrl: 'https://kavita.example.com',
  credentialRef: 'server_primary_api_key',
  kavitaVersion: '0.8.5',
  lastConnectedAt: '2026-01-01T00:00:00.000Z',
};

const sampleBook: BookRecord = {
  id: 'primary:1:101',
  serverId: 'primary',
  libraryId: 1,
  seriesId: 1,
  volumeId: 10,
  chapterId: 101,
  title: 'Deferred Bundle Odyssey',
  author: 'Ada Lovelace',
  series: 'Startup Chronicles',
  descriptionHtml: null,
  format: 'epub',
  pages: 120,
  pagesRead: 24,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastReadAt: '2026-01-02T00:00:00.000Z',
  downloadPath: null,
  downloadStatus: 'none',
  fileSize: null,
};

describe('Deferred root views, download modules, and transfer errors', () => {
  let target: HTMLDivElement;
  let cleanupMount: (() => Promise<void>) | null = null;
  let originalAnimate: typeof Element.prototype.animate | undefined;
  let loads: {
    onboarding: number;
    library: number;
    diagnosticsPanel: number;
    confirmDialog: number;
    nativeDownload: number;
    downloadSession: number;
    epubValidation: number;
    bookOpen: number;
    notesBackup: number;
    documentExport: number;
  };
  let libraryGate: Promise<void> | null;
  let failNextOnboardingImport: boolean;
  let getServerImpl: () => Promise<ServerConfig | null>;

  beforeEach(() => {
    vi.resetModules();
    window.localStorage.clear();
    loads = {
      onboarding: 0,
      library: 0,
      diagnosticsPanel: 0,
      confirmDialog: 0,
      nativeDownload: 0,
      downloadSession: 0,
      epubValidation: 0,
      bookOpen: 0,
      notesBackup: 0,
      documentExport: 0,
    };
    libraryGate = null;
    failNextOnboardingImport = false;
    getServerImpl = async () => null;

    originalAnimate = Element.prototype.animate;
    Element.prototype.animate = (() => {
      const animation = {
        currentTime: 0,
        playState: 'finished',
        effect: null,
        finished: Promise.resolve(),
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
        cancel() {},
      };
      queueMicrotask(() => animation.onfinish?.(new Event('finish') as AnimationPlaybackEvent));
      return animation as unknown as Animation;
    }) as typeof Element.prototype.animate;

    vi.stubGlobal('scrollBy', () => {});
    vi.stubGlobal('scrollTo', () => {});
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    vi.doMock('@capacitor/core', () => ({
      Capacitor: {
        isNativePlatform: () => false,
        getPlatform: () => 'web',
        convertFileSrc: (value: string) => value,
      },
    }));
    vi.doMock('@capacitor/app', () => ({
      App: {
        addListener: vi.fn(async () => ({ remove: async () => {} })),
        exitApp: vi.fn(async () => {}),
      },
    }));
    vi.doMock('@capacitor/network', () => ({
      Network: {
        getStatus: vi.fn(async () => ({ connected: true, connectionType: 'wifi' })),
        addListener: vi.fn(async () => ({ remove: async () => {} })),
      },
    }));
    vi.doMock('./lib/database/database', async (importOriginal) => {
      const actual = await importOriginal<typeof DatabaseModule>();
      return {
        ...actual,
        getServer: vi.fn(() => getServerImpl()),
        getPreferences: vi.fn(async () => new Map()),
        getPreferencesByPrefix: vi.fn(async () => new Map()),
        getBooks: vi.fn(async () => [sampleBook]),
        getReadingState: vi.fn(async () => null),
        getSyncStatus: vi.fn(async () => ({
          pendingCount: 0,
          failedCount: 0,
          lastError: null,
          lastUpdatedAt: null,
        })),
        markDownloaded: vi.fn(async () => {}),
      };
    });
    vi.doMock('./lib/native/credentials', () => ({
      prepare: vi.fn(async () => {}),
      getApiKey: vi.fn(async () => 'saved-key'),
      saveApiKey: vi.fn(async () => {}),
      removeApiKey: vi.fn(async () => {}),
    }));
    vi.doMock('./lib/github/releases', async (importOriginal) => {
      const actual = await importOriginal<typeof ReleasesModule>();
      return {
        ...actual,
        fetchLatestGithubRelease: vi.fn(async () => null),
      };
    });
    vi.doMock('./lib/components/Reader.svelte', () => ({
      default: function MockReader(anchor: Comment) {
        const marker = document.createElement('div');
        marker.setAttribute('data-testid', 'mock-reader');
        anchor.before(marker);
        return {};
      },
    }));
    vi.doMock('./lib/components/Onboarding.svelte', async (importOriginal) => {
      loads.onboarding += 1;
      if (failNextOnboardingImport) {
        failNextOnboardingImport = false;
        throw new Error('simulated onboarding chunk failure');
      }
      return importOriginal();
    });
    vi.doMock('./lib/components/Library.svelte', async (importOriginal) => {
      loads.library += 1;
      if (libraryGate) await libraryGate;
      return importOriginal();
    });
    vi.doMock('./lib/components/DiagnosticsPanel.svelte', async (importOriginal) => {
      loads.diagnosticsPanel += 1;
      return importOriginal();
    });
    vi.doMock('./lib/components/ConfirmDialog.svelte', async (importOriginal) => {
      loads.confirmDialog += 1;
      return importOriginal();
    });
    vi.doMock('./lib/downloads/native-download', async (importOriginal) => {
      loads.nativeDownload += 1;
      const actual = await importOriginal<typeof NativeDownloadModule>();
      return {
        ...actual,
        clearCoverCache: vi.fn(async () => {}),
        clearDownloadedBooks: vi.fn(async () => {}),
        downloadEpub: vi.fn(async () => ({
          relativePath: 'books/primary-1-101.epub',
          size: 1024,
          webViewUrl: 'blob:primary-1-101',
        })),
        listDownloadedEpubs: vi.fn(async () => null),
        verifyDownloadedEpub: vi.fn(async () => ({
          relativePath: 'books/primary-1-101.epub',
          size: 1024,
          webViewUrl: 'blob:primary-1-101',
        })),
      };
    });
    vi.doMock('./lib/downloads/download-session', async (importOriginal) => {
      loads.downloadSession += 1;
      return importOriginal<typeof DownloadSessionModule>();
    });
    vi.doMock('./lib/downloads/epub-validation', async (importOriginal) => {
      loads.epubValidation += 1;
      return importOriginal<typeof EpubValidationModule>();
    });
    vi.doMock('./lib/components/book-open', async (importOriginal) => {
      loads.bookOpen += 1;
      return importOriginal<typeof BookOpenModule>();
    });
    vi.doMock('./lib/reader/notes-backup', async (importOriginal) => {
      loads.notesBackup += 1;
      return importOriginal<typeof NotesBackupModule>();
    });
    vi.doMock('./lib/native/document-export', async (importOriginal) => {
      loads.documentExport += 1;
      return importOriginal<typeof DocumentExportModule>();
    });

    target = document.createElement('div');
    document.body.append(target);
  });

  afterEach(async () => {
    if (cleanupMount) {
      await cleanupMount();
      cleanupMount = null;
    }
    if (originalAnimate) {
      Element.prototype.animate = originalAnimate;
    } else {
      Reflect.deleteProperty(Element.prototype, 'animate');
    }
    target.remove();
    vi.unstubAllGlobals();
  });

  it('extracts EpubTransferError and CoverTransferError without loading native-download or epub-validation until needed', async () => {
    const transferErrors = await import('./lib/downloads/transfer-errors');
    const reachability = await import('./lib/kavita/reachability');
    expect(loads.nativeDownload).toBe(0);
    expect(loads.epubValidation).toBe(0);

    const networkEpubError = new transferErrors.EpubTransferError(undefined, true);
    const httpEpubError = new transferErrors.EpubTransferError(500, false);
    const deniedEpubError = new transferErrors.EpubTransferError(undefined, true, true);
    const networkCoverError = new transferErrors.CoverTransferError(undefined, true);

    expect(reachability.isKavitaNetworkFailure(networkEpubError)).toBe(true);
    expect(reachability.isKavitaNetworkFailure(httpEpubError)).toBe(false);
    expect(reachability.isKavitaNetworkFailure(deniedEpubError)).toBe(false);
    expect(reachability.isKavitaNetworkFailure(networkCoverError)).toBe(true);

    const connection = await import('./lib/kavita/connection');
    expect(loads.nativeDownload).toBe(0);

    await expect(connection.cleanupPendingNamespaceFiles([], 'primary')).resolves.toEqual([]);
    expect(loads.nativeDownload).toBe(0);

    await expect(
      connection.cleanupPendingNamespaceFiles(
        [{ serverId: 'rotated-old', trackedPaths: ['books/rotated-old-1.epub'] }],
        'primary',
      ),
    ).resolves.toEqual([]);
    expect(loads.nativeDownload).toBe(1);
    expect(loads.epubValidation).toBe(0);

    const nativeDownload = await import('./lib/downloads/native-download');
    expect(nativeDownload.EpubTransferError).toBe(transferErrors.EpubTransferError);
    expect(nativeDownload.CoverTransferError).toBe(transferErrors.CoverTransferError);
  });

  it('cold-boots into Onboarding and startupError without evaluating Library, download, or validation modules, and preloads Library before onConnected switches', async () => {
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
        return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
      }),
    );

    // 1. Cold boot into startupError
    getServerImpl = async () => {
      throw new Error('SQLite unavailable');
    };
    const svelte = await import('svelte');
    const { default: App } = await import('./App.svelte');
    const instance = svelte.mount(App, { target });
    cleanupMount = () => svelte.unmount(instance);

    await vi.waitFor(() => {
      expect(target.querySelector('[role="alert"]')?.textContent).toContain(
        'Turnleaf could not open its local data.',
      );
    });
    expect(loads).toEqual({
      onboarding: 0,
      library: 0,
      diagnosticsPanel: 1,
      confirmDialog: 0,
      nativeDownload: 0,
      downloadSession: 0,
      epubValidation: 0,
      bookOpen: 0,
      notesBackup: 0,
      documentExport: 0,
    });
    expect(document.activeElement?.hasAttribute('data-view-focus')).toBe(true);

    // 2. Transient dynamic-import rejection resets cached loader promise cleanly on Retry
    getServerImpl = async () => null;
    failNextOnboardingImport = true;
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Retry')!
      .click();

    await vi.waitFor(() => {
      expect(loads.onboarding).toBe(1);
      expect(target.querySelector('[role="alert"]')).not.toBeNull();
    });

    // Next Retry loads Onboarding cleanly without evaluating Library or download modules
    Array.from(target.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Retry')!
      .click();

    await vi.waitFor(() => {
      expect(target.querySelector('form')).not.toBeNull();
    });
    expect(loads).toEqual({
      onboarding: 2,
      library: 0,
      diagnosticsPanel: 1,
      confirmDialog: 1,
      nativeDownload: 0,
      downloadSession: 0,
      epubValidation: 0,
      bookOpen: 0,
      notesBackup: 0,
      documentExport: 0,
    });

    // 3. Connect from Onboarding with Library gated: Onboarding remains visible (no blank frame) until Library resolves
    const gate = deferred<void>();
    libraryGate = gate.promise;
    const urlInput = target.querySelector<HTMLInputElement>('input[type="url"]')!;
    const keyInput = target.querySelector<HTMLInputElement>('#kavita-auth-key')!;
    urlInput.value = 'https://kavita.example.com';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    keyInput.value = 'test-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    svelte.flushSync();

    target.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    await vi.waitFor(() => {
      expect(loads.library).toBe(1);
    });
    expect(target.querySelector('form')).not.toBeNull();

    libraryGate = null;
    gate.resolve();
    await vi.waitFor(
      () => {
        expect(target.querySelector('[aria-label="Open settings"]')).not.toBeNull();
      },
      { timeout: 5000 },
    );
    expect(loads.downloadSession).toBe(0);
    expect(loads.epubValidation).toBe(0);
    expect(loads.bookOpen).toBe(0);
    expect(loads.notesBackup).toBe(0);
    expect(loads.documentExport).toBe(0);
  }, 15_000);

  it('cold-boots into Library with zero bytes evaluated from Onboarding, download-session, epub-validation, book-open, notes-backup, or document-export, then loads them on demand', async () => {
    getServerImpl = async () => savedServer;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/Series/v2')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => [],
          };
        }
        return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) };
      }),
    );

    const svelte = await import('svelte');
    const { default: App } = await import('./App.svelte');
    const instance = svelte.mount(App, { target });
    cleanupMount = () => svelte.unmount(instance);

    await vi.waitFor(() => {
      expect(target.textContent).toContain('Deferred Bundle Odyssey');
      expect(document.activeElement?.hasAttribute('data-view-focus')).toBe(true);
    });

    const { Network } = await import('@capacitor/network');
    expect(Network.getStatus).toHaveBeenCalledTimes(1);

    expect(loads.onboarding).toBe(0);
    expect(loads.library).toBe(1);
    expect(loads.downloadSession).toBe(0);
    expect(loads.epubValidation).toBe(0);
    expect(loads.bookOpen).toBe(0);
    expect(loads.notesBackup).toBe(0);
    expect(loads.documentExport).toBe(0);

    // Opening Settings still does NOT load notes-backup or document-export until export/restore runs
    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    svelte.flushSync();
    expect(loads.notesBackup).toBe(0);
    expect(loads.documentExport).toBe(0);

    const exportBtn = Array.from(document.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Export JSON backup'),
    )!;
    exportBtn.click();
    await vi.waitFor(() => {
      expect(loads.notesBackup).toBe(1);
      expect(loads.documentExport).toBe(1);
    });

    const closeSettingsBtn = Array.from(document.querySelectorAll('button')).find(
      (btn) =>
        btn.getAttribute('aria-label') === 'Close settings' ||
        btn.getAttribute('aria-label') === 'Close' ||
        btn.textContent?.trim() === 'Close',
    );
    closeSettingsBtn?.click();
    svelte.flushSync();

    // Opening Book actions menu still defers download-session, epub-validation, and book-open
    const bookActionsBtn = target.querySelector<HTMLButtonElement>('[data-book-actions]')!;
    bookActionsBtn.click();
    svelte.flushSync();
    expect(loads.downloadSession).toBe(0);
    expect(loads.epubValidation).toBe(0);
    expect(loads.bookOpen).toBe(0);

    const closeActionsBtn = Array.from(document.querySelectorAll('button')).find(
      (btn) => btn.getAttribute('aria-label') === 'Close' || btn.textContent?.trim() === 'Cancel',
    );
    closeActionsBtn?.click();
    svelte.flushSync();

    // Clicking [data-book-open] on an undownloaded book loads book-open, download-session, and epub-validation on demand
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await vi.waitFor(() => {
      expect(loads.bookOpen).toBe(1);
      expect(loads.downloadSession).toBe(1);
      expect(loads.epubValidation).toBe(1);
    });
    expect(loads.onboarding).toBe(0);
  }, 15_000);
});
