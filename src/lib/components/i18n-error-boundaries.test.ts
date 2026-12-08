// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import type * as DatabaseModule from '../database/database';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as ReleasesModule from '../github/releases';
import type * as KavitaClientModule from '../kavita/client';
import type * as SessionModule from '../reader/session';
import type * as ThemesModule from '../themes/themes';

const {
  getServerMock,
  getPreferencesMock,
  setPreferenceMock,
  setPreferencesMock,
  getBooksMock,
  getBookByIdMock,
  getReadingStateMock,
  getSyncStatusMock,
  removeDownloadMock,
  saveServerMock,
  removeServerMock,
  resetLocalDatabaseMock,
  getApiKeyMock,
  saveApiKeyMock,
  removeApiKeyMock,
  testConnectionMock,
  getBookSeriesMock,
  clearDownloadedBooksMock,
  downloadEpubMock,
  flushProgressMock,
  openSessionMock,
  destroySessionMock,
} = vi.hoisted(() => ({
  getServerMock: vi.fn(),
  getPreferencesMock: vi.fn(),
  setPreferenceMock: vi.fn(),
  setPreferencesMock: vi.fn(),
  getBooksMock: vi.fn(),
  getBookByIdMock: vi.fn(),
  getReadingStateMock: vi.fn(),
  getSyncStatusMock: vi.fn(),
  removeDownloadMock: vi.fn(),
  saveServerMock: vi.fn(),
  removeServerMock: vi.fn(),
  resetLocalDatabaseMock: vi.fn(),
  getApiKeyMock: vi.fn(),
  saveApiKeyMock: vi.fn(),
  removeApiKeyMock: vi.fn(),
  testConnectionMock: vi.fn(),
  getBookSeriesMock: vi.fn(),
  clearDownloadedBooksMock: vi.fn(),
  downloadEpubMock: vi.fn(),
  flushProgressMock: vi.fn(),
  openSessionMock: vi.fn(),
  destroySessionMock: vi.fn(),
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({ connected: true, connectionType: 'wifi' })),
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
    exitApp: vi.fn(async () => undefined),
  },
}));

vi.mock('../github/releases', async (importOriginal) => {
  const actual = await importOriginal<typeof ReleasesModule>();
  return {
    ...actual,
    fetchLatestGithubRelease: vi.fn(async () => null),
  };
});

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    loadTheme: vi.fn(async () => true),
  };
});

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    getServer: getServerMock,
    getPreferences: getPreferencesMock,
    setPreference: setPreferenceMock,
    setPreferences: setPreferencesMock,
    getBooks: getBooksMock,
    getBookById: getBookByIdMock,
    getReadingState: getReadingStateMock,
    getSyncStatus: getSyncStatusMock,
    removeDownload: removeDownloadMock,
    saveServer: saveServerMock,
    removeServer: removeServerMock,
    resetLocalDatabase: resetLocalDatabaseMock,
  };
});

vi.mock('../native/credentials', () => ({
  prepare: vi.fn(async () => undefined),
  getApiKey: getApiKeyMock,
  saveApiKey: saveApiKeyMock,
  removeApiKey: removeApiKeyMock,
}));

vi.mock('../kavita/client', async (importOriginal) => {
  const actual = await importOriginal<typeof KavitaClientModule>();
  return {
    ...actual,
    KavitaClient: class MockKavitaClient {
      readonly baseUrl: string;
      readonly apiKey: string;
      constructor(baseUrl: string, apiKey: string) {
        this.baseUrl = baseUrl;
        this.apiKey = apiKey;
      }
      testConnection = testConnectionMock;
      getBookSeries = getBookSeriesMock;
      getSeriesDetail = vi.fn(async () => ({ volumes: [], chapters: [], incomplete: false }));
      coverUrl = (seriesId: number) =>
        `${this.baseUrl}/api/Image/series-cover?seriesId=${seriesId}`;
      coverUrls = (target: number | string) => [
        `${this.baseUrl}/api/Image/series-cover?seriesId=${String(target)}`,
      ];
      getAccountIdentity = vi.fn(async () => ({ userId: 1, username: 'reader', oidcId: null }));
      getCover = vi.fn(async () => new Blob(['cover']));
      downloadUrl = (chapterId: number) =>
        `${this.baseUrl}/api/Download/chapter?chapterId=${chapterId}`;
      getProgress = vi.fn(async () => ({
        chapterId: 1,
        pageNum: 0,
        bookScrollId: null,
        lastModifiedUtc: null,
      }));
    },
  };
});

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    ...actual,
    cacheCover: vi.fn(async () => 'cover'),
    clearCoverCache: vi.fn(async () => undefined),
    clearDownloadedBooks: clearDownloadedBooksMock,
    cleanupInterruptedEpubDownloads: vi.fn(async () => undefined),
    deleteDownloadedEpub: vi.fn(async () => undefined),
    downloadEpub: downloadEpubMock,
    listDownloadedEpubs: vi.fn(async () => null),
    verifyDownloadedEpub: vi.fn(async (path: string) => ({
      relativePath: path,
      webViewUrl: `blob:${path}`,
    })),
  };
});

vi.mock('../sync/sync', () => ({
  cancelProgressFlush: vi.fn(),
  flushProgress: flushProgressMock,
}));

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: class MockReaderSession {
      open = openSessionMock;
      tableOfContents = () => [];
      getVisiblePassages = () => [];
      clearTextSelection = vi.fn();
      updateHighlights = vi.fn();
      setAppearance = vi.fn();
      destroy = destroySessionMock;
    },
  };
});

import App from '../../App.svelte';
import Onboarding from './Onboarding.svelte';
import Library from './Library.svelte';
import Reader from './Reader.svelte';
import { KavitaError } from '../kavita/client';
import { assertSafeTransferTarget, redirectTarget } from '../kavita/redirects';
import { EpubValidationError } from '../downloads/epub-validation';
import { EpubTransferError } from '../downloads/native-download';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';
import { ServerUrlError } from '../kavita/url';
import {
  clearBootLocaleCache,
  LOCALE_PREFERENCE_KEY,
  setLocalePreference,
  translate,
  type LocaleCode,
  type MessageKey,
} from '../i18n/index.svelte';
import type { BookRecord, ServerConfig } from '../database/database';

const NON_ENGLISH_LOCALES: readonly LocaleCode[] = ['de', 'es', 'fr', 'hi', 'ja', 'pt', 'zh-Hans'];

const ENGLISH_LEAK_FRAGMENTS = [
  'Enter a Kavita server URL.',
  'Enter a full http:// or https:// Kavita server URL.',
  'Do not include usernames, passwords, or query strings in the server URL.',
  'Kavita rejected this auth key.',
  'Unable to reach Kavita',
  'Kavita could not be reached',
  'Kavita request failed',
  'unexpected response',
  'not a valid EPUB',
  'Keychain failure',
  'Keystore locked',
  'Could not remove the saved Kavita auth key.',
  'Kavita redirected to another server.',
  'Kavita redirected from HTTP to HTTPS.',
  'Kavita redirected from HTTPS to insecure HTTP.',
];

const server: ServerConfig = {
  id: 'server-1',
  displayName: 'Kavita',
  baseUrl: 'https://books.example.com',
  credentialRef: 'cred-1',
  kavitaVersion: '0.8.8',
  lastConnectedAt: '2026-01-01T00:00:00.000Z',
};

const sampleBook: BookRecord = {
  id: 'server-1:1:1',
  serverId: 'server-1',
  libraryId: 1,
  seriesId: 1,
  volumeId: 1,
  chapterId: 101,
  title: 'Test Novel',
  author: 'Ada Lovelace',
  series: 'Computing',
  descriptionHtml: null,
  format: 'epub',
  pages: 120,
  pagesRead: 30,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastReadAt: '2026-01-02T00:00:00.000Z',
  downloadPath: 'books/test.epub',
  downloadStatus: 'available',
  fileSize: 2_097_152,
  remoteAvailable: true,
};

function ensureAnimations(): void {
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

async function selectLanguage(select: HTMLSelectElement, value: string): Promise<void> {
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await vi.waitFor(() => {
    expect(document.documentElement.lang).toBe(value);
  });
  flushSync();
}

describe('i18n pre-login selectors, UI error boundaries, and formatters', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;
  const originalLanguages = navigator.languages;

  beforeEach(async () => {
    vi.clearAllMocks();
    ensureAnimations();
    await setLocalePreference('en');
    getServerMock.mockResolvedValue(null);
    getPreferencesMock.mockResolvedValue(new Map());
    setPreferenceMock.mockResolvedValue(undefined);
    setPreferencesMock.mockResolvedValue(undefined);
    getBooksMock.mockResolvedValue([sampleBook]);
    getBookByIdMock.mockResolvedValue(sampleBook);
    getReadingStateMock.mockResolvedValue(null);
    getSyncStatusMock.mockResolvedValue({
      pendingCount: 0,
      failedCount: 0,
      lastError: null,
      lastUpdatedAt: null,
    });
    removeDownloadMock.mockResolvedValue(undefined);
    saveServerMock.mockResolvedValue(undefined);
    removeServerMock.mockResolvedValue(undefined);
    resetLocalDatabaseMock.mockResolvedValue(undefined);
    getApiKeyMock.mockResolvedValue('valid-key');
    saveApiKeyMock.mockResolvedValue(undefined);
    removeApiKeyMock.mockResolvedValue(undefined);
    testConnectionMock.mockResolvedValue({
      version: '0.8.8',
      bookLibraries: [{ id: 1, name: 'Books', type: 2 }],
    });
    getBookSeriesMock.mockResolvedValue([]);
    clearDownloadedBooksMock.mockResolvedValue(undefined);
    downloadEpubMock.mockResolvedValue({ relativePath: 'books/new.epub', size: 1024 });
    flushProgressMock.mockResolvedValue(undefined);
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
    Object.defineProperty(navigator, 'languages', {
      value: originalLanguages,
      configurable: true,
    });
    await setLocalePreference('system');
    clearBootLocaleCache();
  });

  it('switches pre-login language in Onboarding across fallback OS tags, updates <html lang>, persists to SQLite, and derives displayName until edited', async () => {
    for (const traditionalChinese of [
      ['zh-TW'],
      ['zh-HK'],
      ['zh-MO'],
      ['zh-Hant'],
      ['zh-Hant-HK'],
    ]) {
      Object.defineProperty(navigator, 'languages', {
        value: traditionalChinese,
        configurable: true,
      });
      await setLocalePreference('system');
      expect(document.documentElement.lang).toBe('zh-Hant');
    }

    for (const simplifiedChinese of [['zh'], ['zh-CN'], ['zh-SG'], ['zh-Hans']]) {
      Object.defineProperty(navigator, 'languages', {
        value: simplifiedChinese,
        configurable: true,
      });
      await setLocalePreference('system');
      expect(document.documentElement.lang).toBe('zh-Hans');
    }

    for (const fallbackLanguages of [['ko-KR'], []]) {
      Object.defineProperty(navigator, 'languages', {
        value: fallbackLanguages,
        configurable: true,
      });
      await setLocalePreference('system');
      expect(document.documentElement.lang).toBe('en');
    }

    mounted = mount(Onboarding, {
      target,
      props: {
        onConnected: vi.fn(),
      },
    });
    flushSync();

    const languageSelect = target.querySelector<HTMLSelectElement>('#onboarding-language');
    expect(languageSelect).not.toBeNull();

    const inputs = [...target.querySelectorAll<HTMLInputElement>('input')];
    const displayNameInput = inputs.at(-1)!;
    expect(displayNameInput.value).toBe('Books');

    await selectLanguage(languageSelect!, 'de');
    await vi.waitFor(() => {
      expect(setPreferenceMock).toHaveBeenCalledWith(LOCALE_PREFERENCE_KEY, 'de');
    });
    expect(displayNameInput.value).toBe(translate('de', 'onboarding.defaultLibraryName'));

    await selectLanguage(languageSelect!, 'ja');
    expect(displayNameInput.value).toBe(translate('ja', 'onboarding.defaultLibraryName'));

    // Once edited by the user, changing language preserves the custom name.
    displayNameInput.value = 'My Custom Shelf';
    displayNameInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    await selectLanguage(languageSelect!, 'fr');
    expect(displayNameInput.value).toBe('My Custom Shelf');
  });

  it('re-translates startup and offline credential errors and only writes preferences when SQLite is open', async () => {
    // Case 1: Database open failed (server === null -> SQLite unavailable)
    getServerMock.mockRejectedValueOnce(new Error('sqlite corrupt'));
    mounted = mount(App, { target });
    flushSync();

    await vi.waitFor(() => {
      expect(target.querySelector('[role="alert"]')).not.toBeNull();
    });

    const startupSelect = target.querySelector<HTMLSelectElement>('#startup-language');
    expect(startupSelect).not.toBeNull();

    await selectLanguage(startupSelect!, 'es');
    await tick();
    expect(target.querySelector('[role="alert"]')?.textContent).toContain(
      translate('es', 'app.error.databaseOpenFailed'),
    );
    expect(setPreferenceMock).not.toHaveBeenCalled();

    await unmount(mounted);
    mounted = null;

    // Case 2: Credential read failed (server !== null -> SQLite open)
    await setLocalePreference('en');
    getServerMock.mockResolvedValueOnce(server);
    getApiKeyMock.mockRejectedValueOnce(new Error('Keystore locked'));
    mounted = mount(App, { target });
    flushSync();

    await vi.waitFor(() => {
      expect(target.querySelector('[data-credential-alert]')).not.toBeNull();
    });

    target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await tick();
    const credentialStartupSelect = target.querySelector<HTMLSelectElement>(
      '#library-settings-language',
    )!;
    await selectLanguage(credentialStartupSelect, 'fr');
    await vi.waitFor(() => {
      expect(setPreferenceMock).toHaveBeenCalledWith(LOCALE_PREFERENCE_KEY, 'fr');
    });
    expect(target.querySelector('[data-credential-alert]')?.textContent).toContain(
      translate('fr', 'app.error.credentialReadFailed'),
    );
  });

  it('maps Onboarding domain errors without English fragments across all 7 non-English locales', async () => {
    mounted = mount(Onboarding, {
      target,
      props: {
        onConnected: vi.fn(),
      },
    });
    flushSync();

    const form = target.querySelector('form')!;
    const urlInput = target.querySelector<HTMLInputElement>('input[type="url"]')!;
    const keyInput = target.querySelector<HTMLInputElement>('#kavita-auth-key')!;
    const alert = target.querySelector<HTMLElement>('#connection-error')!;

    const scenarios: Array<{
      setup: () => void;
      expected: (locale: LocaleCode) => string;
    }> = [
      {
        setup: () => {
          urlInput.value = '   ';
          urlInput.dispatchEvent(new Event('input', { bubbles: true }));
          keyInput.value = 'secret';
          keyInput.dispatchEvent(new Event('input', { bubbles: true }));
        },
        expected: (locale) => translate(locale, 'onboarding.error.emptyServerUrl'),
      },
      {
        setup: () => {
          urlInput.value = 'https://user:pass@books.example.com?token=1';
          urlInput.dispatchEvent(new Event('input', { bubbles: true }));
          keyInput.value = 'secret';
          keyInput.dispatchEvent(new Event('input', { bubbles: true }));
        },
        expected: (locale) => translate(locale, 'onboarding.error.serverUrlCredentialsOrQuery'),
      },
      {
        setup: () => {
          urlInput.value = 'ftp://books.example.com';
          urlInput.dispatchEvent(new Event('input', { bubbles: true }));
          keyInput.value = 'secret';
          keyInput.dispatchEvent(new Event('input', { bubbles: true }));
        },
        expected: (locale) => translate(locale, 'onboarding.error.invalidServerUrl'),
      },
      {
        setup: () => {
          urlInput.value = 'https://books.example.com';
          urlInput.dispatchEvent(new Event('input', { bubbles: true }));
          keyInput.value = 'bad-key';
          keyInput.dispatchEvent(new Event('input', { bubbles: true }));
          testConnectionMock.mockRejectedValueOnce(
            new KavitaError('Kavita rejected this auth key.', 'authentication', 401),
          );
        },
        expected: (locale) => translate(locale, 'kavita.error.authRejected'),
      },
      {
        setup: () => {
          testConnectionMock.mockRejectedValueOnce(
            new KavitaError(
              'Unable to reach Kavita. Check the server address, certificate, or network connection.',
              'network',
            ),
          );
        },
        expected: (locale) => translate(locale, 'kavita.error.network'),
      },
      {
        setup: () => {
          testConnectionMock.mockRejectedValueOnce(
            new KavitaError('Kavita request failed (502).', 'server', 502),
          );
        },
        expected: (locale) => translate(locale, 'kavita.error.serverStatus', { status: 502 }),
      },
      {
        setup: () => {
          testConnectionMock.mockRejectedValueOnce(
            new KavitaError('Kavita returned an unexpected response.', 'invalid-response'),
          );
        },
        expected: (locale) => translate(locale, 'kavita.error.invalidResponse'),
      },
      {
        setup: () => {
          testConnectionMock.mockResolvedValueOnce({
            version: '0.8.8',
            bookLibraries: [{ id: 1, name: 'Books', type: 2 }],
          });
          saveApiKeyMock.mockRejectedValueOnce(new Error('Keychain failure'));
        },
        expected: (locale) => translate(locale, 'onboarding.error.credentialSaveFailed'),
      },
    ];

    for (const scenario of scenarios) {
      await setLocalePreference('en');
      flushSync();
      scenario.setup();
      form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
      await vi.waitFor(() => {
        expect(alert.textContent?.trim()).toBe(scenario.expected('en'));
      });

      for (const locale of NON_ENGLISH_LOCALES) {
        await setLocalePreference(locale);
        flushSync();
        const text = alert.textContent?.trim() ?? '';
        expect(text).toBe(scenario.expected(locale));
        for (const fragment of ENGLISH_LEAK_FRAGMENTS) {
          expect(text).not.toContain(fragment);
        }
      }
    }
  });

  it('maps Library refresh, download, settings, and sync banner errors without English fragments across all 7 non-English locales', async () => {
    const remoteBook: BookRecord = {
      ...sampleBook,
      id: 'server-1:2:2',
      chapterId: 202,
      title: 'Remote Book',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    getBooksMock.mockResolvedValue([sampleBook, remoteBook]);
    getPreferencesMock.mockResolvedValue(
      new Map([
        [
          'serverIdentityBinding',
          JSON.stringify({
            serverId: 'server-1',
            accountKey: '1:reader',
            libraryFingerprint: '1:2:books',
            libraries: [{ id: 1, name: 'Books', type: 2 }],
            verifiedAt: '2026-01-01T00:00:00.000Z',
          }),
        ],
      ]),
    );
    getSyncStatusMock.mockResolvedValue({
      pendingCount: 1,
      failedCount: 1,
      lastError: 'Kavita request failed (502).',
      lastUpdatedAt: '2026-01-02T00:00:00.000Z',
    });
    getBookSeriesMock.mockRejectedValueOnce(
      new KavitaError('Kavita request failed (502).', 'server', 502),
    );

    await setLocalePreference('de');
    mounted = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'secret',
        theme: 'fennec',
        mode: 'light',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerChange: vi.fn(),
        onServerDeleted: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(target.querySelector('.alert.preset-tonal-warning')).not.toBeNull();
    });

    // 1. Refresh HTTP 502 banner & persisted sync error hint in German
    const warnings = [...target.querySelectorAll('.alert.preset-tonal-warning')].map(
      (node) => node.textContent ?? '',
    );
    expect(warnings.join(' ')).toContain('502');
    expect(warnings.join(' ')).toContain(translate('de', 'library.syncErrorHint'));
    for (const fragment of ENGLISH_LEAK_FRAGMENTS) {
      expect(warnings.join(' ')).not.toContain(fragment);
    }

    // 2. Active sync failure maps KavitaError across all 7 non-English locales
    flushProgressMock.mockRejectedValueOnce(
      new AggregateError([new KavitaError('Kavita request failed (502).', 'server', 502)]),
    );
    const retrySyncBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes(translate('de', 'library.retrySync')),
    );
    expect(retrySyncBtn).toBeDefined();
    retrySyncBtn!.click();
    await vi.waitFor(() => {
      expect(flushProgressMock).toHaveBeenCalled();
    });
    await tick();
    flushSync();

    for (const locale of NON_ENGLISH_LOCALES) {
      await setLocalePreference(locale);
      flushSync();
      const syncBannerText =
        [...target.querySelectorAll('.alert.preset-tonal-warning')]
          .map((node) => node.textContent ?? '')
          .join(' ') ?? '';
      expect(syncBannerText).toContain(
        translate(locale, 'library.lastError', {
          error: translate(locale, 'kavita.error.serverStatus', { status: 502 }),
        }),
      );
      for (const fragment of ENGLISH_LEAK_FRAGMENTS) {
        expect(syncBannerText).not.toContain(fragment);
      }
    }

    // 3. Download validation / transfer / URL errors in non-English locales
    const downloadErrors: Array<{
      error: unknown;
      expectedKey:
        | 'library.msg.downloadValidationFailed'
        | 'library.msg.downloadInvalidUrl'
        | 'library.msg.downloadInvalidResponse'
        | 'library.msg.downloadHttpStatus';
    }> = [
      {
        error: new EpubValidationError('Downloaded file is not a valid EPUB.'),
        expectedKey: 'library.msg.downloadValidationFailed',
      },
      {
        error: new ServerUrlError('Enter a full http:// or https:// Kavita server URL.'),
        expectedKey: 'library.msg.downloadInvalidUrl',
      },
      {
        error: new EpubTransferError(undefined, false, false, true),
        expectedKey: 'library.msg.downloadInvalidUrl',
      },
      {
        error: new KavitaError('Kavita returned an unexpected response.', 'invalid-response'),
        expectedKey: 'library.msg.downloadInvalidResponse',
      },
      {
        error: new EpubTransferError(502, false),
        expectedKey: 'library.msg.downloadHttpStatus',
      },
    ];

    await setLocalePreference('fr');
    flushSync();
    // Uncheck downloadedOnly / hideCompleted if needed and trigger download on Remote Book via action menu
    const actionButtons = target.querySelectorAll<HTMLButtonElement>('[data-book-actions]');
    expect(actionButtons.length).toBeGreaterThan(0);

    for (const item of downloadErrors) {
      for (const locale of NON_ENGLISH_LOCALES) {
        await clearDiagnostics();
        await setLocalePreference(locale);
        flushSync();
        downloadEpubMock.mockRejectedValueOnce(item.error);
        const menuButtons = [...target.querySelectorAll<HTMLButtonElement>('[data-book-actions]')];
        menuButtons[0]!.click();
        flushSync();
        const dialogButtons = [
          ...target.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
        ];
        const downloadBtn = dialogButtons.find((btn) =>
          btn.textContent?.includes(translate(locale, 'bookActions.downloadAndOpen')),
        );
        expect(downloadBtn).toBeDefined();
        downloadBtn!.click();

        await vi.waitFor(() => {
          const alertText = target.querySelector('[role="alert"]')?.textContent ?? '';
          expect(alertText).toContain(
            translate(
              locale,
              item.expectedKey,
              item.expectedKey.endsWith('Status') ? { status: 502 } : undefined,
            ),
          );
          for (const fragment of ENGLISH_LEAK_FRAGMENTS) {
            expect(alertText).not.toContain(fragment);
          }
        });
        if (item.expectedKey === 'library.msg.downloadInvalidUrl') {
          expect(exportDiagnostics({ appVersion: 'test', platform: 'android' })).toContain(
            'download endpoint=/api/Download/chapter detail=download-invalid-url',
          );
        }
      }
    }

    // 4. Settings: localized MB formatter, updateApiKey credential error, and deleteServer credential error
    await setLocalePreference('fr');
    flushSync();
    const settingsBtn = target.querySelector<HTMLButtonElement>(
      `button[aria-label="${translate('fr', 'library.openSettingsAriaLabel')}"]`,
    )!;
    settingsBtn.click();
    flushSync();

    const expectedFrMb = new Intl.NumberFormat('fr', {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }).format(2);
    expect(target.textContent).toContain(
      translate('fr', 'settings.megabytes', { value: expectedFrMb }),
    );

    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    keyInput.value = 'new-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    saveApiKeyMock.mockRejectedValueOnce(new Error('Keychain failure'));
    keyInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(target.querySelector('#settings-key-error')?.textContent?.trim()).toBeTruthy();
    });

    for (const locale of NON_ENGLISH_LOCALES) {
      await setLocalePreference(locale);
      flushSync();
      const errText = target.querySelector('#settings-key-error')?.textContent?.trim() ?? '';
      expect(errText).toBe(translate(locale, 'settings.error.credentialSaveFailed'));
      for (const fragment of ENGLISH_LEAK_FRAGMENTS) {
        expect(errText).not.toContain(fragment);
      }
    }

    // Inline server address editing error reacts across all 7 non-English locales
    await setLocalePreference('de');
    flushSync();
    const changeAddressBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes(translate('de', 'settings.changeServerAddress')),
    )!;
    changeAddressBtn.click();
    flushSync();

    const inlineAddressInput = target.querySelector<HTMLInputElement>('#settings-server-url')!;
    inlineAddressInput.value = 'https://books.example.com/subpath';
    inlineAddressInput.dispatchEvent(new Event('input', { bubbles: true }));
    testConnectionMock.mockRejectedValueOnce(new KavitaError('Not Found', 'server', 404));
    inlineAddressInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(target.querySelector('#settings-address-error')?.textContent?.trim()).toBeTruthy();
    });

    for (const locale of NON_ENGLISH_LOCALES) {
      await setLocalePreference(locale);
      flushSync();
      const addrErrText =
        target.querySelector('#settings-address-error')?.textContent?.trim() ?? '';
      expect(addrErrText).toBe(translate(locale, 'onboarding.error.apiNotFound404'));
    }

    inlineAddressInput.value = 'https://user:pass@books.example.com?token=1';
    inlineAddressInput.dispatchEvent(new Event('input', { bubbles: true }));
    inlineAddressInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(target.querySelector('#settings-address-error')?.textContent?.trim()).toBe(
        translate('zh-Hans', 'onboarding.error.serverUrlCredentialsOrQuery'),
      );
    });
    expect(keyInput.getAttribute('aria-invalid')).toBeNull();

    for (const locale of NON_ENGLISH_LOCALES) {
      await setLocalePreference(locale);
      flushSync();
      const addrErrText =
        target.querySelector('#settings-address-error')?.textContent?.trim() ?? '';
      expect(addrErrText).toBe(translate(locale, 'onboarding.error.serverUrlCredentialsOrQuery'));
      for (const fragment of ENGLISH_LEAK_FRAGMENTS) {
        expect(addrErrText).not.toContain(fragment);
      }
    }

    const cancelAddressBtn = inlineAddressInput
      .closest('form')!
      .querySelector<HTMLButtonElement>('button[type="button"]')!;
    cancelAddressBtn.click();
    flushSync();

    // Delete server cleanup failure & credential failure
    await setLocalePreference('de');
    flushSync();
    const deleteServerBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes(translate('de', 'settings.deleteServer')),
    )!;
    deleteServerBtn.click();
    flushSync();

    clearDownloadedBooksMock.mockRejectedValueOnce(new Error('Books directory busy'));
    let confirmDeleteBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes(translate('de', 'settings.deleteNow')),
    )!;
    confirmDeleteBtn.click();

    await vi.waitFor(() => {
      const cleanupErr = target.querySelector('#settings-key-error')?.textContent?.trim() ?? '';
      expect(cleanupErr).toBe(
        translate('de', 'settings.error.deleteServerDetail', {
          detail: translate('de', 'library.msg.removeAllCleanupFailed', {
            detail: translate('de', 'library.msg.storageError'),
          }),
        }),
      );
      expect(cleanupErr).not.toContain('Books directory busy');
    });

    deleteServerBtn.click();
    flushSync();

    removeApiKeyMock.mockRejectedValueOnce(
      new Error('Could not remove the saved Kavita auth key.'),
    );
    confirmDeleteBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
      btn.textContent?.includes(translate('de', 'settings.deleteNow')),
    )!;
    confirmDeleteBtn.click();

    await vi.waitFor(() => {
      expect(target.querySelector('#settings-key-error')?.textContent?.trim()).toBe(
        translate('de', 'settings.error.deleteServerCredentialFailed'),
      );
    });
  });

  it('formats Reader numbers with getResolvedLocale() and raises icon-toolbar breakpoint to 64rem', async () => {
    const readerSource = readFileSync(
      resolve(process.cwd(), 'src/lib/components/Reader.svelte'),
      'utf8',
    );
    expect(readerSource).toContain('@container (min-width: 64rem)');
    expect(readerSource).not.toContain('@container (min-width: 44rem)');
    expect(readerSource).not.toContain('@media (max-width: 40rem)');

    await setLocalePreference('de');
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-1',
        title: 'Testbuch',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(openSessionMock).toHaveBeenCalledOnce();
    });

    const revealBtn = target.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
    revealBtn.click();
    flushSync();

    // Verify all header toolbar buttons carry localized aria-label and title
    const toolbarButtons = [
      ...target.querySelectorAll<HTMLButtonElement>('.reader-toolbar-actions button'),
    ];
    expect(toolbarButtons).toHaveLength(7);
    for (const button of toolbarButtons) {
      expect(button.getAttribute('aria-label')).toBeTruthy();
      expect(button.getAttribute('title')).toBeTruthy();
    }

    // Open typography panel and verify German decimal comma formatting (1,6 and 0,7)
    const displayBtn = toolbarButtons.find(
      (btn) => btn.getAttribute('aria-controls') === 'reader-appearance',
    )!;
    displayBtn.click();
    flushSync();

    const panelText = target.querySelector('#reader-appearance')?.textContent ?? '';
    expect(panelText).toContain(
      new Intl.NumberFormat('de', { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(
        1.6,
      ),
    );
  });

  it('preserves typed, localized guidance for changed origin, HTTP upgrade, and insecure downgrade redirects across Onboarding and Library in non-English locales', async () => {
    function captureError(run: () => void): KavitaError {
      try {
        run();
      } catch (caught) {
        if (caught instanceof KavitaError) return caught;
        throw caught;
      }
      throw new Error('Expected redirect helper to throw KavitaError');
    }

    const redirectCases: ReadonlyArray<{
      readonly name: string;
      readonly key: MessageKey;
      readonly status: number;
      readonly makeRedirectError: () => KavitaError;
      readonly makeTransferTargetError: () => KavitaError;
    }> = [
      {
        name: 'changed origin',
        key: 'kavita.error.redirectDifferentServer',
        status: 302,
        makeRedirectError: () =>
          captureError(() =>
            redirectTarget(
              302,
              'https://other.example.com/api/Plugin/version',
              'https://books.example.com/api/Plugin/version',
              'https://books.example.com',
              'GET',
            ),
          ),
        makeTransferTargetError: () =>
          captureError(() =>
            assertSafeTransferTarget(
              'https://other.example.com/api/Download/chapter?chapterId=202',
              'https://books.example.com',
            ),
          ),
      },
      {
        name: 'HTTP upgrade',
        key: 'kavita.error.redirectHttpToHttps',
        status: 301,
        makeRedirectError: () =>
          captureError(() =>
            redirectTarget(
              301,
              'https://books.example.com/api/Plugin/version',
              'http://books.example.com/api/Plugin/version',
              'http://books.example.com',
              'GET',
            ),
          ),
        makeTransferTargetError: () =>
          captureError(() =>
            assertSafeTransferTarget(
              'https://books.example.com/api/Download/chapter?chapterId=202',
              'http://books.example.com',
            ),
          ),
      },
      {
        name: 'insecure downgrade',
        key: 'kavita.error.redirectHttpsToHttp',
        status: 302,
        makeRedirectError: () =>
          captureError(() =>
            redirectTarget(
              302,
              'http://books.example.com/api/Plugin/version',
              'https://books.example.com/api/Plugin/version',
              'https://books.example.com',
              'GET',
            ),
          ),
        makeTransferTargetError: () =>
          captureError(() =>
            assertSafeTransferTarget(
              'http://books.example.com/api/Download/chapter?chapterId=202',
              'https://books.example.com',
            ),
          ),
      },
    ];

    // 1. Onboarding preserves distinct redirect guidance instead of generic HTTP status
    mounted = mount(Onboarding, {
      target,
      props: {
        onConnected: vi.fn(),
      },
    });
    flushSync();

    const onboardingForm = target.querySelector('form')!;
    const urlInput = target.querySelector<HTMLInputElement>('input[type="url"]')!;
    const onboardingKeyInput = target.querySelector<HTMLInputElement>('#kavita-auth-key')!;
    const onboardingAlert = target.querySelector<HTMLElement>('#connection-error')!;

    urlInput.value = 'https://books.example.com';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    onboardingKeyInput.value = 'test-auth-key';
    onboardingKeyInput.dispatchEvent(new Event('input', { bubbles: true }));

    for (const redirectCase of redirectCases) {
      await setLocalePreference('de');
      flushSync();
      testConnectionMock.mockRejectedValueOnce(redirectCase.makeRedirectError());
      onboardingForm.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
      await vi.waitFor(() => {
        expect(onboardingAlert.textContent?.trim()).toBe(translate('de', redirectCase.key));
      });

      for (const locale of NON_ENGLISH_LOCALES) {
        await setLocalePreference(locale);
        flushSync();
        const text = onboardingAlert.textContent?.trim() ?? '';
        expect(text, `Onboarding ${redirectCase.name} in ${locale}`).toBe(
          translate(locale, redirectCase.key),
        );
        expect(text).not.toBe(
          translate(locale, 'kavita.error.serverStatus', { status: redirectCase.status }),
        );
        for (const fragment of ENGLISH_LEAK_FRAGMENTS) {
          expect(text).not.toContain(fragment);
        }
      }
    }

    await unmount(mounted);
    mounted = null;

    // 2. Library refresh, download, settings key update, and sync preserve distinct redirect guidance
    const remoteBook: BookRecord = {
      ...sampleBook,
      id: 'server-1:2:2',
      chapterId: 202,
      title: 'Remote Redirect Book',
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
    };
    getBooksMock.mockResolvedValue([sampleBook, remoteBook]);
    getSyncStatusMock.mockResolvedValue({
      pendingCount: 1,
      failedCount: 1,
      lastError: 'Redirect failed',
      lastUpdatedAt: '2026-01-02T00:00:00.000Z',
    });
    getBookSeriesMock.mockRejectedValueOnce(redirectCases[0]!.makeRedirectError());

    await setLocalePreference('de');
    mounted = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-auth-key',
        theme: 'fennec',
        mode: 'light',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerChange: vi.fn(),
        onServerDeleted: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      const warnings = [...target.querySelectorAll('.alert.preset-tonal-warning')].map(
        (node) => node.textContent ?? '',
      );
      expect(warnings.join(' ')).toContain(translate('de', redirectCases[0]!.key));
    });

    // Verify initial refresh banner & live locale switching for all 3 redirect cases
    for (let index = 0; index < redirectCases.length; index += 1) {
      const redirectCase = redirectCases[index]!;
      if (index > 0) {
        await setLocalePreference('de');
        flushSync();
        getBookSeriesMock.mockRejectedValueOnce(redirectCase.makeRedirectError());
        const refreshBtn = target.querySelector<HTMLButtonElement>(
          `button[aria-label="${translate('de', 'library.refreshLibraryButton')}"]`,
        )!;
        refreshBtn.click();
        await vi.waitFor(() => {
          const warnings = [...target.querySelectorAll('.alert.preset-tonal-warning')].map(
            (node) => node.textContent ?? '',
          );
          expect(warnings.join(' ')).toContain(translate('de', redirectCase.key));
        });
      }

      for (const locale of NON_ENGLISH_LOCALES) {
        await setLocalePreference(locale);
        flushSync();
        const bannerText = [...target.querySelectorAll('.alert.preset-tonal-warning')]
          .map((node) => node.textContent ?? '')
          .join(' ');
        const expectedRefreshBanner = `${translate(locale, redirectCase.key)} ${translate(
          locale,
          'library.msg.showingSaved',
        )}`;
        expect(bannerText, `Library refresh ${redirectCase.name} in ${locale}`).toContain(
          expectedRefreshBanner,
        );
        expect(bannerText).not.toContain(
          translate(locale, 'library.msg.refreshHttpStatus', {
            status: redirectCase.status,
            savedBooks: translate(locale, 'library.msg.showingSaved'),
          }),
        );
        for (const fragment of ENGLISH_LEAK_FRAGMENTS) {
          expect(bannerText).not.toContain(fragment);
        }
      }
    }

    // Verify Library download preserves redirect guidance for both redirectTarget and assertSafeTransferTarget
    for (const redirectCase of redirectCases) {
      for (const errorFactory of [
        redirectCase.makeRedirectError,
        redirectCase.makeTransferTargetError,
      ]) {
        for (const locale of ['de', 'ja', 'zh-Hans'] as const) {
          await setLocalePreference(locale);
          flushSync();
          downloadEpubMock.mockRejectedValueOnce(errorFactory());
          const menuButtons = [
            ...target.querySelectorAll<HTMLButtonElement>('[data-book-actions]'),
          ];
          menuButtons[0]!.click();
          flushSync();
          const dialogButtons = [
            ...target.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
          ];
          const downloadBtn = dialogButtons.find((btn) =>
            btn.textContent?.includes(translate(locale, 'bookActions.downloadAndOpen')),
          )!;
          downloadBtn.click();

          await vi.waitFor(() => {
            const alertText = target.querySelector('[role="alert"]')?.textContent ?? '';
            expect(alertText, `Library download ${redirectCase.name} in ${locale}`).toContain(
              translate(locale, redirectCase.key),
            );
            expect(alertText).not.toContain(
              translate(locale, 'library.msg.downloadHttpStatus', {
                status: redirectCase.status,
              }),
            );
            for (const fragment of ENGLISH_LEAK_FRAGMENTS) {
              expect(alertText).not.toContain(fragment);
            }
          });
        }
      }
    }

    // Verify active sync failure preserves redirect guidance across non-English locales
    for (const redirectCase of redirectCases) {
      await setLocalePreference('de');
      flushSync();
      flushProgressMock.mockRejectedValueOnce(
        new AggregateError([redirectCase.makeRedirectError()]),
      );
      const retrySyncBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find((btn) =>
        btn.textContent?.includes(translate('de', 'library.retrySync')),
      )!;
      retrySyncBtn.click();
      await vi.waitFor(() => {
        const syncBannerText = [...target.querySelectorAll('.alert.preset-tonal-warning')]
          .map((node) => node.textContent ?? '')
          .join(' ');
        expect(syncBannerText).toContain(
          translate('de', 'library.lastError', {
            error: translate('de', redirectCase.key),
          }),
        );
      });

      for (const locale of NON_ENGLISH_LOCALES) {
        await setLocalePreference(locale);
        flushSync();
        const syncBannerText = [...target.querySelectorAll('.alert.preset-tonal-warning')]
          .map((node) => node.textContent ?? '')
          .join(' ');
        expect(syncBannerText, `Library sync ${redirectCase.name} in ${locale}`).toContain(
          translate(locale, 'library.lastError', {
            error: translate(locale, redirectCase.key),
          }),
        );
        expect(syncBannerText).not.toContain(
          translate(locale, 'kavita.error.serverStatus', { status: redirectCase.status }),
        );
      }
    }

    // Verify Settings updateApiKey preserves redirect guidance across non-English locales
    await setLocalePreference('de');
    flushSync();
    const settingsBtn = target.querySelector<HTMLButtonElement>(
      `button[aria-label="${translate('de', 'library.openSettingsAriaLabel')}"]`,
    )!;
    settingsBtn.click();
    flushSync();

    const replacementKeyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    for (const redirectCase of redirectCases) {
      await setLocalePreference('de');
      flushSync();
      replacementKeyInput.value = 'replacement-auth-key';
      replacementKeyInput.dispatchEvent(new Event('input', { bubbles: true }));
      testConnectionMock.mockRejectedValueOnce(redirectCase.makeRedirectError());
      replacementKeyInput
        .closest('form')!
        .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

      await vi.waitFor(() => {
        expect(target.querySelector('#settings-key-error')?.textContent?.trim()).toBe(
          translate('de', redirectCase.key),
        );
      });

      for (const locale of NON_ENGLISH_LOCALES) {
        await setLocalePreference(locale);
        flushSync();
        const errText = target.querySelector('#settings-key-error')?.textContent?.trim() ?? '';
        expect(errText, `Settings key update ${redirectCase.name} in ${locale}`).toBe(
          translate(locale, redirectCase.key),
        );
        expect(errText).not.toBe(
          translate(locale, 'kavita.error.serverStatus', { status: redirectCase.status }),
        );
      }
    }
  });
});
