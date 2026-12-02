// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
  setPreference: vi.fn<(key: string, value: string) => Promise<void>>(async () => undefined),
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
    setPreference: mocks.setPreference,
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
  writeBootLocaleCache,
} from './lib/i18n/index.svelte';
import { clearBootThemeCache, readBootLocaleCache, writeBootThemeCache } from './lib/themes/themes';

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
  mocks.getPreferences.mockReset();
  mocks.getPreferences.mockResolvedValue(new Map());
  mocks.setPreference.mockReset();
  mocks.setPreference.mockResolvedValue(undefined);
  mocks.resetLocalDatabase.mockReset();
  mocks.resetLocalDatabase.mockResolvedValue(undefined);
  mocks.setStyle.mockClear();
  mocks.setBackgroundColor.mockClear();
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

  it('validates cached uiLocale against the 8-locale allowlist in boot-theme.js', () => {
    const script = readFileSync(resolve(process.cwd(), 'public/boot-theme.js'), 'utf8');
    document.documentElement.lang = 'en';

    window.localStorage.setItem(
      'turnleaf_boot_theme_v1',
      JSON.stringify({ theme: 'fennec', mode: 'dark', uiLocale: 'ja' }),
    );
    new Function(script)();
    expect(document.documentElement.lang).toBe('ja');

    window.localStorage.setItem(
      'turnleaf_boot_theme_v1',
      JSON.stringify({ theme: 'fennec', mode: 'dark', uiLocale: 'ko-KR' }),
    );
    document.documentElement.lang = 'en';
    new Function(script)();
    expect(document.documentElement.lang).toBe('en');

    window.localStorage.setItem(
      'turnleaf_boot_theme_v1',
      JSON.stringify({ theme: 'fennec', mode: 'dark', uiLocale: '<script>alert(1)</script>' }),
    );
    document.documentElement.lang = 'ja';
    new Function(script)();
    expect(document.documentElement.lang).toBe('en');

    for (const inheritedKey of [
      'constructor',
      'toString',
      '__proto__',
      'hasOwnProperty',
      'valueOf',
    ]) {
      window.localStorage.setItem(
        'turnleaf_boot_theme_v1',
        `{"theme":"fennec","mode":"dark","uiLocale":"${inheritedKey}"}`,
      );
      document.documentElement.lang = 'ja';
      new Function(script)();
      expect(document.documentElement.lang).toBe('en');

      window.localStorage.setItem('turnleaf_boot_locale_v1', inheritedKey);
      document.documentElement.lang = 'ja';
      new Function(script)();
      expect(document.documentElement.lang).toBe('en');
    }

    window.localStorage.setItem('turnleaf_boot_locale_v1', 'fr');
    window.localStorage.setItem(
      'turnleaf_boot_theme_v1',
      JSON.stringify({ theme: 'fennec', mode: 'dark' }),
    );
    new Function(script)();
    expect(document.documentElement.lang).toBe('fr');
  });

  it('rejects inherited Object.prototype keys and corrupt saved locale values in both boot cache and runtime preference reconciliation', async () => {
    const originalLanguagesDescriptor = Object.getOwnPropertyDescriptor(navigator, 'languages');
    Object.defineProperty(navigator, 'languages', {
      configurable: true,
      value: ['es-ES', 'en-US'],
    });

    try {
      for (const corrupt of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
        window.localStorage.setItem(
          'turnleaf_boot_theme_v1',
          `{"theme":"eink","mode":"light","uiLocale":"${corrupt}"}`,
        );
        window.localStorage.setItem('turnleaf_boot_locale_v1', corrupt);
        expect(readBootLocaleCache()).toBeNull();
      }

      window.localStorage.removeItem('turnleaf_boot_locale_v1');
      writeBootThemeCache('eink', 'light', 'constructor');
      expect(readBootLocaleCache()).toBeNull();
      expect(
        JSON.parse(window.localStorage.getItem('turnleaf_boot_theme_v1') ?? '{}'),
      ).not.toHaveProperty('uiLocale');

      // Seed corrupt boot cache and corrupt SQLite preference ('constructor' then 'toString')
      window.localStorage.setItem(
        'turnleaf_boot_theme_v1',
        '{"theme":"eink","mode":"light","uiLocale":"constructor"}',
      );
      window.localStorage.setItem('turnleaf_boot_locale_v1', 'constructor');
      let resolvePreferences!: (value: Map<string, string>) => void;
      mocks.getPreferences.mockImplementationOnce(
        () =>
          new Promise<Map<string, string>>((resolve) => {
            resolvePreferences = resolve;
          }),
      );

      await bootstrapBootLocale();
      instance = mount(App, { target });
      flushSync();

      // Cold splash falls back safely to resolved system locale ('es')
      expect(document.documentElement.lang).toBe('es');
      expect(target.querySelector('main')?.getAttribute('aria-label')).toBe('Abriendo Turnleaf');

      // Runtime SQLite preference returns inherited key 'toString' -> falls back safely to 'es' and strips corrupt boot cache key
      resolvePreferences(
        new Map([
          ['uiTheme', 'eink'],
          ['uiMode', 'light'],
          ['uiLocale', 'toString'],
        ]),
      );

      await vi.waitFor(() => {
        expect(target.querySelector('#onboarding-language[data-language-select]')).not.toBeNull();
      });
      expect(document.documentElement.lang).toBe('es');
      expect(target.querySelector<HTMLSelectElement>('#onboarding-language')?.value).toBe('system');
      expect(readBootLocaleCache()).toBeNull();
      expect(window.localStorage.getItem('turnleaf_boot_locale_v1')).toBeNull();
    } finally {
      if (originalLanguagesDescriptor) {
        Object.defineProperty(navigator, 'languages', originalLanguagesDescriptor);
      }
    }
  });

  it('restores cached uiLocale during cold splash and preserves it on databaseOpenFailed recovery screen', async () => {
    writeBootThemeCache('eink', 'light', 'es');
    let rejectPreferences!: (reason?: unknown) => void;
    mocks.getPreferences.mockImplementationOnce(
      () =>
        new Promise<Map<string, string>>((_, reject) => {
          rejectPreferences = reject;
        }),
    );

    await bootstrapBootLocale();
    instance = mount(App, { target });
    flushSync();

    expect(document.documentElement.lang).toBe('es');
    expect(target.querySelector('main')?.getAttribute('aria-label')).toBe('Abriendo Turnleaf');
    expect(target.textContent).toContain('Abriendo tu biblioteca…');

    rejectPreferences(new Error('SQLite corrupt'));

    await vi.waitFor(() => {
      const alert = target.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain('Turnleaf no pudo abrir sus datos locales.');
    });
    expect(document.documentElement.lang).toBe('es');
    expect(target.textContent).toContain('Reintentar');
    expect(target.textContent).toContain('Restablecer datos locales');

    mocks.resetLocalDatabase.mockImplementationOnce(async () => {
      window.localStorage.removeItem('turnleaf_boot_theme_v1');
    });
    mocks.getPreferences.mockImplementationOnce(async () => new Map());
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValueOnce(true);

    try {
      const resetBtn = [...target.querySelectorAll('button')].find((btn) =>
        btn.textContent?.includes('Restablecer datos locales'),
      )!;
      resetBtn.click();

      await vi.waitFor(() => {
        expect(mocks.resetLocalDatabase).toHaveBeenCalledOnce();
        expect(window.localStorage.getItem(BOOT_LOCALE_STORAGE_KEY)).toBeNull();
        expect(target.querySelector('#onboarding-language')).not.toBeNull();
      });
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('keeps LanguageSelect and Onboarding free of reader module imports so reader chunks remain lazy-loaded', () => {
    const languageSelectSource = readFileSync(
      resolve(process.cwd(), 'src/lib/components/LanguageSelect.svelte'),
      'utf8',
    );
    const onboardingSource = readFileSync(
      resolve(process.cwd(), 'src/lib/components/Onboarding.svelte'),
      'utf8',
    );

    expect(languageSelectSource).not.toMatch(/from\s+['"][^'"]*reader/i);
    expect(onboardingSource).not.toMatch(/from\s+['"][^'"]*reader/i);
  });

  it('falls back to system locale and continues startup when window.localStorage getter throws SecurityError', async () => {
    const script = readFileSync(resolve(process.cwd(), 'public/boot-theme.js'), 'utf8');
    const originalStorageDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
    const originalLanguagesDescriptor = Object.getOwnPropertyDescriptor(navigator, 'languages');

    Object.defineProperty(navigator, 'languages', {
      configurable: true,
      value: ['fr-FR', 'en-US'],
    });
    await setLocalePreference('system');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Blocked storage access', 'SecurityError');
      },
    });

    try {
      expect(() => new Function(script)()).not.toThrow();
      expect(readBootLocaleCache()).toBeNull();
      expect(() => writeBootThemeCache('eink', 'light', 'ja')).not.toThrow();
      expect(() => clearBootThemeCache()).not.toThrow();

      await bootstrapBootLocale();
      instance = mount(App, { target });
      flushSync();

      expect(document.documentElement.lang).toBe('fr');
      await vi.waitFor(() => {
        expect(target.querySelector('#onboarding-language[data-language-select]')).not.toBeNull();
      });
      expect(document.documentElement.lang).toBe('fr');
      expect(
        target
          .querySelector<HTMLLabelElement>('label[for="onboarding-language"]')
          ?.textContent?.trim(),
      ).toBe('Langue');
    } finally {
      if (originalStorageDescriptor) {
        Object.defineProperty(window, 'localStorage', originalStorageDescriptor);
      }
      if (originalLanguagesDescriptor) {
        Object.defineProperty(navigator, 'languages', originalLanguagesDescriptor);
      }
    }
  });
});
