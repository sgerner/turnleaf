// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DatabaseModule from './lib/database/database';
import type * as I18nModule from './lib/i18n/index.svelte';
import type * as ReleasesModule from './lib/github/releases';
import type * as ThemesModule from './lib/themes/themes';

const mocks = vi.hoisted(() => ({
  isNative: true,
  loadTheme: vi.fn<(theme: string) => Promise<boolean>>(async () => true),
  initLocale: vi.fn<(savedPreference?: string | null) => Promise<I18nModule.LocaleCode>>(
    async () => 'en',
  ),
  actualInitLocale: null as
    | ((
        savedPreference?: string | null,
        loader?: (locale: I18nModule.LocaleCode) => Promise<boolean>,
      ) => Promise<I18nModule.LocaleCode>)
    | null,
  getServer: vi.fn<() => Promise<DatabaseModule.ServerConfig | null>>(async () => null),
  getBooks: vi.fn<() => Promise<DatabaseModule.BookRecord[]>>(async () => []),
  getPreferences: vi.fn(async () => new Map<string, string>()),
  setPreference: vi.fn<(key: string, value: string) => Promise<void>>(async () => undefined),
  resetLocalDatabase: vi.fn(async () => undefined),
  getApiKey: vi.fn<(ref: string) => Promise<string | null>>(async () => null),
  setStyle: vi.fn(async () => undefined),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => mocks.isNative,
    getPlatform: () => (mocks.isNative ? 'android' : 'web'),
  },
  SystemBarsStyle: {
    Dark: 'DARK',
    Light: 'LIGHT',
    Default: 'DEFAULT',
  },
  SystemBars: {
    setStyle: mocks.setStyle,
  },
}));

vi.mock('./lib/github/releases', async (importOriginal) => {
  const actual = await importOriginal<typeof ReleasesModule>();
  return {
    ...actual,
    fetchLatestGithubRelease: vi.fn(async () => null),
  };
});

vi.mock('./lib/themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    loadTheme: mocks.loadTheme,
  };
});

vi.mock('./lib/i18n/index.svelte', async (importOriginal) => {
  const actual = await importOriginal<typeof I18nModule>();
  mocks.actualInitLocale = actual.initLocale;
  return {
    ...actual,
    initLocale: mocks.initLocale,
  };
});

vi.mock('./lib/database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    getServer: mocks.getServer,
    getBooks: mocks.getBooks,
    getPreferences: mocks.getPreferences,
    setPreference: mocks.setPreference,
    resetLocalDatabase: mocks.resetLocalDatabase,
  };
});

vi.mock('./lib/native/credentials', () => ({
  prepare: vi.fn(async () => undefined),
  getApiKey: (ref: string) => mocks.getApiKey(ref),
  setApiKey: vi.fn(async () => undefined),
  removeApiKey: vi.fn(async () => undefined),
}));

import App from './App.svelte';
import {
  BOOT_LOCALE_STORAGE_KEY,
  clearBootLocaleCache,
  LOCALE_PREFERENCE_KEY,
  setLocalePreference,
  SUPPORTED_LOCALES,
  writeBootLocaleCache,
} from './lib/i18n/index.svelte';
import { clearBootThemeCache, readBootThemeCache, writeBootThemeCache } from './lib/themes/themes';

let target: HTMLDivElement;
let instance: Record<string, unknown> | null = null;

beforeEach(() => {
  if (!Element.prototype.animate) {
    Element.prototype.animate = () =>
      ({
        cancel() {},
        finish() {},
        onfinish: null,
      }) as unknown as Animation;
  }
  mocks.isNative = true;
  mocks.loadTheme.mockReset();
  mocks.loadTheme.mockResolvedValue(true);
  mocks.initLocale.mockReset();
  mocks.initLocale.mockImplementation((savedPreference) =>
    mocks.actualInitLocale ? mocks.actualInitLocale(savedPreference) : Promise.resolve('en'),
  );
  mocks.getServer.mockReset();
  mocks.getServer.mockResolvedValue(null);
  mocks.getBooks.mockReset();
  mocks.getBooks.mockResolvedValue([]);
  mocks.getPreferences.mockReset();
  mocks.getPreferences.mockResolvedValue(new Map());
  mocks.setPreference.mockReset();
  mocks.setPreference.mockResolvedValue(undefined);
  mocks.resetLocalDatabase.mockReset();
  mocks.resetLocalDatabase.mockImplementation(async () => {
    clearBootThemeCache();
  });
  mocks.getApiKey.mockReset();
  mocks.getApiKey.mockResolvedValue(null);
  mocks.setStyle.mockClear();
  window.localStorage.clear();
  document.documentElement.dataset.theme = 'fennec';
  document.documentElement.dataset.mode = 'dark';
  document.head.innerHTML = '<meta name="theme-color" content="" />';
  target = document.createElement('div');
  document.body.innerHTML = '';
  document.body.append(target);
});

afterEach(async () => {
  if (instance) {
    unmount(instance);
    instance = null;
  }
  await setLocalePreference('system');
  clearBootLocaleCache();
});

describe('App cold boot appearance and reconciliation', () => {
  it('renders cached Light eink during startup splash before SQLite resolves and reconciles preferences', async () => {
    writeBootThemeCache('eink', 'light');
    let resolvePreferences!: (value: Map<string, string>) => void;
    mocks.getPreferences.mockImplementationOnce(
      () =>
        new Promise<Map<string, string>>((resolve) => {
          resolvePreferences = resolve;
        }),
    );

    instance = mount(App, { target });
    flushSync();

    expect(target.textContent).toContain('Opening your library...');
    expect(document.documentElement.dataset.theme).toBe('eink');
    expect(document.documentElement.dataset.mode).toBe('light');
    expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe(
      'oklch(1 0 0)',
    );
    await vi.waitFor(() => {
      expect(mocks.setStyle).toHaveBeenCalledWith({ style: 'LIGHT' });
    });

    resolvePreferences(
      new Map([
        ['uiTheme', 'vintage'],
        ['uiMode', 'dark'],
      ]),
    );

    await vi.waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('vintage');
      expect(document.documentElement.dataset.mode).toBe('dark');
    });
    await vi.waitFor(() => {
      expect(mocks.setStyle).toHaveBeenCalledWith({ style: 'DARK' });
    });
  });

  it('falls back cleanly to fennec when reconciled loadTheme fails', async () => {
    writeBootThemeCache('eink', 'light');
    mocks.loadTheme.mockRejectedValueOnce(new Error('missing theme chunk'));
    mocks.getPreferences.mockResolvedValueOnce(
      new Map([
        ['uiTheme', 'eink'],
        ['uiMode', 'light'],
      ]),
    );

    instance = mount(App, { target });
    flushSync();

    await vi.waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('fennec');
      expect(document.documentElement.dataset.mode).toBe('light');
    });
  });

  it('falls back to en without database-open-failed when boot locale chunk fails and clears boot locale cache on reset', async () => {
    mocks.initLocale.mockImplementationOnce((savedPreference) =>
      mocks.actualInitLocale!(savedPreference, async () => {
        throw new Error('locale chunk failed');
      }),
    );
    mocks.getPreferences.mockResolvedValueOnce(new Map([[LOCALE_PREFERENCE_KEY, 'zh-Hans']]));

    instance = mount(App, { target });
    flushSync();

    await vi.waitFor(() => {
      expect(target.querySelector('#kavita-auth-key')).not.toBeNull();
    });
    expect(target.textContent).not.toContain('Turnleaf could not open local storage');
    expect(document.documentElement.lang).toBe('en');

    unmount(instance);
    instance = null;

    writeBootLocaleCache('zh-Hans');
    expect(window.localStorage.getItem(BOOT_LOCALE_STORAGE_KEY)).toBe('zh-Hans');
    mocks.getServer.mockRejectedValueOnce(new Error('corrupt database'));
    const confirmSpy = vi.spyOn(window, 'confirm');

    try {
      instance = mount(App, { target });
      await vi.waitFor(() => {
        const resetBtn = [...target.querySelectorAll('button')].find(
          (btn) => btn.textContent?.trim() === 'Reset local data',
        );
        expect(resetBtn).toBeTruthy();
      });

      const resetBtn = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent?.trim() === 'Reset local data',
      )!;
      resetBtn.click();

      const dialog = await vi.waitFor(() => {
        const el = target.querySelector<HTMLElement>('[role="alertdialog"]');
        expect(el).not.toBeNull();
        return el!;
      });
      expect(confirmSpy).not.toHaveBeenCalled();
      const confirmResetBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent?.trim() === 'Reset local data',
      )!;
      confirmResetBtn.click();

      await vi.waitFor(() => {
        expect(mocks.resetLocalDatabase).toHaveBeenCalledOnce();
        expect(window.localStorage.getItem(BOOT_LOCALE_STORAGE_KEY)).toBeNull();
      });
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('boots into light mode and syncs StatusBar when localStorage is empty and prefers-color-scheme: light matches', async () => {
    const originalMatchMedia = window.matchMedia;
    try {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query === '(prefers-color-scheme: light)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));

      instance = mount(App, { target });
      flushSync();

      expect(document.documentElement.dataset.theme).toBe('fennec');
      expect(document.documentElement.dataset.mode).toBe('light');
      await vi.waitFor(() => {
        expect(mocks.setStyle).toHaveBeenCalledWith({ style: 'LIGHT' });
      });

      await vi.waitFor(() => {
        expect(target.querySelector('[data-setup-toolbar]')).not.toBeNull();
      });
      expect(document.documentElement.dataset.mode).toBe('light');
      expect(target.querySelector('[data-setup-mode="system"]')?.getAttribute('aria-pressed')).toBe(
        'true',
      );
      expect(target.querySelector('[data-setup-mode="light"]')?.getAttribute('aria-pressed')).toBe(
        'false',
      );
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('shows inline setup toolbar on onboarding, reconnect, and startupError, and unmounts it once Library opens', async () => {
    // 1. Initial onboarding (absent during booting splash, present once onboarding renders)
    let resolveServer!: (value: DatabaseModule.ServerConfig | null) => void;
    mocks.getServer.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveServer = resolve;
        }),
    );

    instance = mount(App, { target });
    flushSync();
    expect(target.querySelector('[data-setup-toolbar]')).toBeNull();

    resolveServer(null);
    await vi.waitFor(() => {
      expect(target.querySelector('[data-setup-toolbar]')).not.toBeNull();
      expect(target.querySelector('#onboarding-language')).not.toBeNull();
    });

    unmount(instance);
    instance = null;

    // 2. Saved-server reconnect (server present, apiKey missing)
    const savedServer: DatabaseModule.ServerConfig = {
      id: 'srv-1',
      baseUrl: 'https://books.example.com',
      credentialRef: 'cred-1',
      displayName: 'Home Library',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-01-01T00:00:00.000Z',
    };
    mocks.getServer.mockResolvedValueOnce(savedServer);
    mocks.getApiKey.mockResolvedValueOnce(null);

    instance = mount(App, { target });
    await vi.waitFor(() => {
      expect(target.querySelector('[data-credential-alert]')).not.toBeNull();
    });
    expect(target.querySelector('[data-setup-toolbar]')).toBeNull();
    target.querySelector<HTMLButtonElement>('[data-credential-alert] button')!.click();
    await vi.waitFor(() => {
      expect(target.querySelector('[data-setup-toolbar]')).not.toBeNull();
      expect(target.textContent).toContain('Reconnect to Kavita');
    });

    unmount(instance);
    instance = null;

    // 3. Connected Library (server + apiKey present -> setup toolbar unmounts)
    mocks.getServer.mockResolvedValueOnce(savedServer);
    mocks.getApiKey.mockResolvedValueOnce('valid-api-key');

    instance = mount(App, { target });
    await vi.waitFor(() => {
      expect(target.textContent).not.toContain('Opening your library...');
    });
    expect(target.querySelector('[data-setup-toolbar]')).toBeNull();
  });

  it('toggles Light/Dark, restores saved color theme when toggling E-ink off, disables animations, and switches across all 9 locales including zh-TW default', async () => {
    const originalLanguages = navigator.languages;
    const animateCalls: KeyframeAnimationOptions[] = [];
    const originalAnimate = Element.prototype.animate;
    Element.prototype.animate = function (_keyframes, options) {
      if (options && typeof options === 'object') {
        animateCalls.push(options);
      }
      return {
        cancel() {},
        finish() {},
        onfinish: null,
      } as unknown as Animation;
    };

    try {
      Object.defineProperty(navigator, 'languages', {
        value: ['zh-TW'],
        configurable: true,
      });
      mocks.getPreferences.mockResolvedValueOnce(new Map([['uiTheme', 'catppuccin']]));

      instance = mount(App, { target });
      await vi.waitFor(() => {
        expect(target.querySelector('[data-setup-toolbar]')).not.toBeNull();
      });

      // Traditional Chinese defaults to zh-Hant and updates unedited displayName to '書籍'
      expect(document.documentElement.lang).toBe('zh-Hant');
      const inputs = [...target.querySelectorAll<HTMLInputElement>('input')];
      const displayNameInput = inputs.at(-1)!;
      expect(displayNameInput.value).toBe('書籍');

      expect(document.documentElement.dataset.theme).toBe('catppuccin');
      expect(target.querySelector('.app-ambient')).not.toBeNull();

      // Toggle Light mode
      const lightBtn = target.querySelector<HTMLButtonElement>('[data-setup-mode="light"]')!;
      const darkBtn = target.querySelector<HTMLButtonElement>('[data-setup-mode="dark"]')!;
      lightBtn.click();
      flushSync();
      expect(document.documentElement.dataset.mode).toBe('light');
      expect(lightBtn.getAttribute('aria-pressed')).toBe('true');

      darkBtn.click();
      flushSync();
      expect(document.documentElement.dataset.mode).toBe('dark');
      expect(darkBtn.getAttribute('aria-pressed')).toBe('true');

      // Toggle E-ink ON: unmounts .app-ambient and sets data-theme="eink"
      const einkBtn = target.querySelector<HTMLButtonElement>('[data-setup-eink]')!;
      einkBtn.click();
      await vi.waitFor(() => {
        expect(document.documentElement.dataset.theme).toBe('eink');
      });
      expect(target.querySelector('.app-ambient')).toBeNull();
      expect(einkBtn.getAttribute('aria-pressed')).toBe('true');

      // Trigger HTTP warning under E-ink and verify 0ms transition duration
      animateCalls.length = 0;
      const urlInput = target.querySelector<HTMLInputElement>('input[type="url"]')!;
      urlInput.value = 'http://books.example.com';
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
      for (const opts of animateCalls) {
        expect(opts.duration ?? 0).toBe(0);
      }

      // Toggle E-ink OFF: restores saved 'catppuccin' theme rather than losing it
      einkBtn.click();
      await vi.waitFor(() => {
        expect(document.documentElement.dataset.theme).toBe('catppuccin');
      });
      expect(target.querySelector('.app-ambient')).not.toBeNull();

      // Switch across all 9 SUPPORTED_LOCALES via the inline select
      const languageSelect = target.querySelector<HTMLSelectElement>('#onboarding-language')!;
      for (const option of SUPPORTED_LOCALES) {
        languageSelect.value = option.code;
        languageSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await vi.waitFor(() => {
          expect(document.documentElement.lang).toBe(option.code);
        });
      }
    } finally {
      Element.prototype.animate = originalAnimate;
      Object.defineProperty(navigator, 'languages', {
        value: originalLanguages,
        configurable: true,
      });
    }
  });

  it('tolerates failed writes on startupError and re-persists active appearance and locale after Reset local data', async () => {
    mocks.getServer.mockRejectedValueOnce(new Error('corrupt database'));
    mocks.setPreference.mockRejectedValueOnce(new Error('sqlite unavailable'));
    const confirmSpy = vi.spyOn(window, 'confirm');

    try {
      instance = mount(App, { target });
      await vi.waitFor(() => {
        expect(target.querySelector('[data-setup-toolbar]')).not.toBeNull();
        expect(target.querySelector('[role="alert"]')).not.toBeNull();
      });

      // Switch to Light mode, E-ink theme, and Japanese on the startupError screen
      target.querySelector<HTMLButtonElement>('[data-setup-mode="light"]')!.click();
      flushSync();
      target.querySelector<HTMLButtonElement>('[data-setup-eink]')!.click();
      await vi.waitFor(() => {
        expect(document.documentElement.dataset.theme).toBe('eink');
      });

      const startupSelect = target.querySelector<HTMLSelectElement>('#startup-language')!;
      startupSelect.value = 'ja';
      startupSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await vi.waitFor(() => {
        expect(document.documentElement.lang).toBe('ja');
      });

      mocks.setPreference.mockReset();
      mocks.setPreference.mockResolvedValue(undefined);

      const resetBtn = [...target.querySelectorAll<HTMLButtonElement>('.alert button')].find(
        (btn) => btn.textContent?.includes('ローカルデータをリセット'),
      )!;
      expect(resetBtn).toBeTruthy();
      resetBtn.click();

      const dialog = await vi.waitFor(() => {
        const el = target.querySelector<HTMLElement>('[role="alertdialog"]');
        expect(el).not.toBeNull();
        return el!;
      });
      expect(confirmSpy).not.toHaveBeenCalled();
      const confirmResetBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent?.trim() === 'ローカルデータをリセット',
      )!;
      confirmResetBtn.click();

      await vi.waitFor(() => {
        expect(mocks.resetLocalDatabase).toHaveBeenCalledOnce();
        expect(target.querySelector('#kavita-auth-key')).not.toBeNull();
      });

      // Active appearance and locale remain intact and are re-persisted after reset
      expect(document.documentElement.dataset.theme).toBe('eink');
      expect(document.documentElement.dataset.mode).toBe('light');
      expect(document.documentElement.lang).toBe('ja');
      expect(readBootThemeCache()).toMatchObject({ theme: 'eink', mode: 'light' });
      expect(window.localStorage.getItem(BOOT_LOCALE_STORAGE_KEY)).toBe('ja');
      expect(mocks.setPreference).toHaveBeenCalledWith('uiTheme', 'eink');
      expect(mocks.setPreference).toHaveBeenCalledWith('uiMode', 'light');
      expect(mocks.setPreference).toHaveBeenCalledWith(LOCALE_PREFERENCE_KEY, 'ja');
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('persists system mode, syncs live OS color-scheme transitions, and keeps eink independent', async () => {
    const originalMatchMedia = window.matchMedia;
    let prefersLight = false;
    const changeHandlers: Array<(event: MediaQueryListEvent) => void> = [];
    try {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query === '(prefers-color-scheme: light)' && prefersLight;
        },
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn((_type: string, handler: (event: MediaQueryListEvent) => void) => {
          if (query === '(prefers-color-scheme: light)') changeHandlers.push(handler);
        }),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));

      instance = mount(App, { target });
      await vi.waitFor(() => {
        expect(target.querySelector('[data-setup-toolbar]')).not.toBeNull();
      });

      const systemBtn = target.querySelector<HTMLButtonElement>('[data-setup-mode="system"]')!;
      const lightBtn = target.querySelector<HTMLButtonElement>('[data-setup-mode="light"]')!;
      const einkBtn = target.querySelector<HTMLButtonElement>('[data-setup-eink]')!;

      expect(systemBtn.getAttribute('aria-pressed')).toBe('true');
      expect(document.documentElement.dataset.mode).toBe('dark');

      // Manual light selection stops following OS changes
      lightBtn.click();
      flushSync();
      expect(document.documentElement.dataset.mode).toBe('light');
      expect(mocks.setPreference).toHaveBeenCalledWith('uiMode', 'light');
      expect(readBootThemeCache()?.mode).toBe('light');

      // Returning to System persists 'system' and immediately matches OS (dark)
      systemBtn.click();
      flushSync();
      expect(systemBtn.getAttribute('aria-pressed')).toBe('true');
      expect(document.documentElement.dataset.mode).toBe('dark');
      expect(mocks.setPreference).toHaveBeenCalledWith('uiMode', 'system');
      expect(readBootThemeCache()?.mode).toBe('system');

      // Live OS transition to light updates DOM mode and native SystemBars
      prefersLight = true;
      for (const handler of changeHandlers) {
        handler({ matches: true } as MediaQueryListEvent);
      }
      flushSync();
      expect(document.documentElement.dataset.mode).toBe('light');
      await vi.waitFor(() => {
        expect(mocks.setStyle).toHaveBeenCalledWith({ style: 'LIGHT' });
      });

      // Focus refresh also picks up OS transitions without a change event
      prefersLight = false;
      window.dispatchEvent(new Event('focus'));
      flushSync();
      expect(document.documentElement.dataset.mode).toBe('dark');
      await vi.waitFor(() => {
        expect(mocks.setStyle).toHaveBeenCalledWith({ style: 'DARK' });
      });

      // Toggling E-ink preserves 'system' mode preference in boot cache
      einkBtn.click();
      await vi.waitFor(() => {
        expect(document.documentElement.dataset.theme).toBe('eink');
      });
      expect(systemBtn.getAttribute('aria-pressed')).toBe('true');
      expect(readBootThemeCache()).toMatchObject({ theme: 'eink', mode: 'system' });
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});
