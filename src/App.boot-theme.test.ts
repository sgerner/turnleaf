// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
  getPreferences: vi.fn(async () => new Map<string, string>()),
  resetLocalDatabase: vi.fn(async () => undefined),
  setStyle: vi.fn(async () => undefined),
  setBackgroundColor: vi.fn(async () => undefined),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => mocks.isNative,
    getPlatform: () => (mocks.isNative ? 'android' : 'web'),
  },
}));

vi.mock('@capacitor/status-bar', () => ({
  Style: {
    Dark: 'DARK',
    Light: 'LIGHT',
    Default: 'DEFAULT',
  },
  StatusBar: {
    setStyle: mocks.setStyle,
    setBackgroundColor: mocks.setBackgroundColor,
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
    getPreferences: mocks.getPreferences,
    resetLocalDatabase: mocks.resetLocalDatabase,
  };
});

import App from './App.svelte';
import {
  BOOT_LOCALE_STORAGE_KEY,
  bootstrapBootLocale,
  clearBootLocaleCache,
  LOCALE_PREFERENCE_KEY,
  setLocalePreference,
  translate,
  writeBootLocaleCache,
} from './lib/i18n/index.svelte';
import { bootstrapBootTheme, writeBootThemeCache } from './lib/themes/themes';

const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
const originalLanguagesDescriptor = Object.getOwnPropertyDescriptor(window.navigator, 'languages');

let target: HTMLDivElement;
let instance: Record<string, unknown> | null = null;

beforeEach(async () => {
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
  mocks.getPreferences.mockReset();
  mocks.getPreferences.mockResolvedValue(new Map());
  mocks.setStyle.mockClear();
  mocks.setBackgroundColor.mockClear();
  window.localStorage.clear();
  await setLocalePreference('system');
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
  if (originalLocalStorageDescriptor) {
    Object.defineProperty(window, 'localStorage', originalLocalStorageDescriptor);
  }
  if (originalLanguagesDescriptor) {
    Object.defineProperty(window.navigator, 'languages', originalLanguagesDescriptor);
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
      expect(mocks.setBackgroundColor).toHaveBeenCalledWith({ color: '#ffffff' });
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

  it('renders cached boot locale during startup splash before SQLite opens and reconciles uiLocale', async () => {
    writeBootLocaleCache('ja');
    await bootstrapBootLocale();
    let resolvePreferences!: (value: Map<string, string>) => void;
    mocks.getPreferences.mockImplementationOnce(
      () =>
        new Promise<Map<string, string>>((resolve) => {
          resolvePreferences = resolve;
        }),
    );

    instance = mount(App, { target });
    flushSync();

    expect(document.documentElement.lang).toBe('ja');
    expect(target.textContent).toContain('ライブラリを開いています…');

    resolvePreferences(new Map([['uiLocale', 'hi']]));

    await vi.waitFor(() => {
      expect(document.documentElement.lang).toBe('hi');
      expect(window.localStorage.getItem('turnleaf_boot_locale_v1')).toBe('hi');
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
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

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

      await vi.waitFor(() => {
        expect(mocks.resetLocalDatabase).toHaveBeenCalledOnce();
        expect(window.localStorage.getItem(BOOT_LOCALE_STORAGE_KEY)).toBeNull();
      });
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('falls back to system locale and continues startup when window.localStorage getter throws SecurityError', async () => {
    Object.defineProperty(window.navigator, 'languages', {
      configurable: true,
      get: () => ['hi-IN', 'en-US'],
    });
    let storageGetterCalls = 0;
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        storageGetterCalls += 1;
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
    });

    const bootScript = readFileSync(join(process.cwd(), 'public/boot-theme.js'), 'utf8');
    expect(() => new Function(bootScript)()).not.toThrow();
    expect(document.documentElement.lang).toBe('hi');

    const bootAppearance = await bootstrapBootTheme();
    await bootstrapBootLocale();
    expect(bootAppearance).toEqual({ theme: 'fennec', mode: 'dark' });

    let resolvePreferences!: (value: Map<string, string>) => void;
    mocks.getPreferences.mockImplementationOnce(
      () =>
        new Promise<Map<string, string>>((resolve) => {
          resolvePreferences = resolve;
        }),
    );

    instance = mount(App, {
      target,
      props: {
        initialTheme: bootAppearance.theme,
        initialMode: bootAppearance.mode,
      },
    });
    flushSync();

    expect(document.documentElement.lang).toBe('hi');
    expect(target.textContent).toContain(translate('hi', 'app.openingLibrary'));

    resolvePreferences(new Map());

    await vi.waitFor(() => {
      expect(target.querySelector('[data-language-select]')).not.toBeNull();
    });
    expect(document.documentElement.lang).toBe('hi');
    expect(target.textContent).toContain(translate('hi', 'onboarding.connectButton'));
    expect(target.querySelector('#connection-error')?.textContent?.trim()).toBe('');

    unmount(instance);
    instance = null;

    mocks.getPreferences.mockResolvedValueOnce(
      new Map([
        ['uiLocale', 'ja'],
        ['uiTheme', 'eink'],
        ['uiMode', 'light'],
      ]),
    );
    instance = mount(App, {
      target,
      props: {
        initialTheme: bootAppearance.theme,
        initialMode: bootAppearance.mode,
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(document.documentElement.lang).toBe('ja');
      expect(document.documentElement.dataset.theme).toBe('eink');
      expect(target.querySelector('[data-language-select]')).not.toBeNull();
    });
    expect(target.textContent).toContain(translate('ja', 'onboarding.connectButton'));
    expect(target.querySelector('#connection-error')?.textContent?.trim()).toBe('');
    expect(storageGetterCalls).toBeGreaterThanOrEqual(6);
  });

  it('falls back to system locale when boot cache or saved preferences contain inherited Object.prototype keys', async () => {
    Object.defineProperty(window.navigator, 'languages', {
      configurable: true,
      get: () => ['hi-IN', 'en-US'],
    });
    const bootScript = readFileSync(join(process.cwd(), 'public/boot-theme.js'), 'utf8');

    for (const protoKey of ['constructor', 'toString', '__proto__']) {
      document.documentElement.lang = 'en';
      window.localStorage.setItem('turnleaf_boot_locale_v1', protoKey);
      new Function(bootScript)();
      expect(document.documentElement.lang).toBe('hi');

      window.localStorage.removeItem('turnleaf_boot_locale_v1');
      window.localStorage.setItem('turnleaf_boot_theme_v1', JSON.stringify({ uiLocale: protoKey }));
      new Function(bootScript)();
      expect(document.documentElement.lang).toBe('hi');
    }

    window.localStorage.removeItem('turnleaf_boot_theme_v1');
    window.localStorage.setItem('turnleaf_boot_locale_v1', 'constructor');
    await bootstrapBootLocale();

    let resolvePreferences!: (value: Map<string, string>) => void;
    mocks.getPreferences.mockImplementationOnce(
      () =>
        new Promise<Map<string, string>>((resolve) => {
          resolvePreferences = resolve;
        }),
    );

    instance = mount(App, { target });
    flushSync();

    expect(document.documentElement.lang).toBe('hi');
    expect(target.textContent).toContain(translate('hi', 'app.openingLibrary'));

    resolvePreferences(new Map([['uiLocale', 'toString']]));

    await vi.waitFor(() => {
      expect(target.querySelector('[data-language-select]')).not.toBeNull();
    });
    expect(document.documentElement.lang).toBe('hi');
    expect(window.localStorage.getItem('turnleaf_boot_locale_v1')).toBe('system');
    expect(target.textContent).toContain(translate('hi', 'onboarding.connectButton'));
  });
});
