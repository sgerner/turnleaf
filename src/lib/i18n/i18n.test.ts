// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EpubValidationError } from '../downloads/epub-validation';
import { KavitaError } from '../kavita/redirects';
import { ServerUrlError } from '../kavita/url';
import { de } from './de';
import { en, type MessageKey, type PartialMessages } from './en';
import { LocalizedError, formatSyncError, formatTurnleafError, serializeSyncError } from './errors';
import { es } from './es';
import { fr } from './fr';
import { hi } from './hi';
import { ja } from './ja';
import { pt } from './pt';
import { zhHans } from './zh-Hans';
import {
  applyCachedBootLocale,
  BOOT_LOCALE_STORAGE_KEY,
  bootstrapBootLocale,
  clearBootLocaleCache,
  formatMessage,
  getLocalePreference,
  getResolvedLocale,
  initLocale,
  isLocaleCode,
  LOCALE_LOADERS,
  loadLocale,
  mirrorBootLocalePreferences,
  normalizeLocalePreference,
  readBootLocaleCache,
  refreshSystemLocale,
  resolveSystemLocale,
  setLocalePreference,
  SUPPORTED_LOCALES,
  t,
  translate,
  writeBootLocaleCache,
  type LocaleCode,
} from './index.svelte';

const originalLanguagesDescriptor = Object.getOwnPropertyDescriptor(window.navigator, 'languages');
const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');

function mockNavigatorLanguages(languages: readonly string[]): void {
  Object.defineProperty(window.navigator, 'languages', {
    configurable: true,
    get: () => languages,
  });
}

function extractPlaceholders(value: string): string[] {
  return [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (originalLocalStorageDescriptor) {
    Object.defineProperty(window, 'localStorage', originalLocalStorageDescriptor);
  }
  if (originalLanguagesDescriptor) {
    Object.defineProperty(window.navigator, 'languages', originalLanguagesDescriptor);
  }
  await setLocalePreference('system');
  clearBootLocaleCache();
  window.localStorage.clear();
});

describe('i18n locale resolution and fallback', () => {
  it('resolves supported language tags and falls back to en otherwise', () => {
    expect(resolveSystemLocale(['zh-CN'])).toBe('zh-Hans');
    expect(resolveSystemLocale(['zh_CN'])).toBe('zh-Hans');
    expect(resolveSystemLocale(['zh-Hans'])).toBe('zh-Hans');
    expect(resolveSystemLocale(['zh-Hans-CN'])).toBe('zh-Hans');
    expect(resolveSystemLocale(['zh-SG'])).toBe('zh-Hans');
    expect(resolveSystemLocale(['zh'])).toBe('zh-Hans');
    expect(resolveSystemLocale(['es-MX'])).toBe('es');
    expect(resolveSystemLocale(['fr-CA'])).toBe('fr');
    expect(resolveSystemLocale(['hi-IN'])).toBe('hi');
    expect(resolveSystemLocale(['pt-BR'])).toBe('pt');
    expect(resolveSystemLocale(['de-DE'])).toBe('de');
    expect(resolveSystemLocale(['ja-JP'])).toBe('ja');
    expect(resolveSystemLocale(['en-US', 'zh-CN'])).toBe('en');
    expect(resolveSystemLocale(['ko-KR', 'zh-CN'])).toBe('zh-Hans');
    expect(resolveSystemLocale(['zh-TW'])).toBe('en');
    expect(resolveSystemLocale(['zh-Hant-HK'])).toBe('en');
    expect(resolveSystemLocale(['ko-KR'])).toBe('en');
    expect(resolveSystemLocale([])).toBe('en');
  });

  it('normalizes persisted locale preferences safely', () => {
    for (const { code } of SUPPORTED_LOCALES) {
      expect(isLocaleCode(code)).toBe(true);
    }
    expect(isLocaleCode('system')).toBe(false);
    expect(isLocaleCode('ko')).toBe(false);
    expect(isLocaleCode('constructor')).toBe(false);
    expect(isLocaleCode('toString')).toBe(false);
    expect(isLocaleCode('__proto__')).toBe(false);

    expect(normalizeLocalePreference(undefined)).toBe('system');
    expect(normalizeLocalePreference(null)).toBe('system');
    expect(normalizeLocalePreference('')).toBe('system');
    expect(normalizeLocalePreference('system')).toBe('system');
    expect(normalizeLocalePreference('en')).toBe('en');
    expect(normalizeLocalePreference('zh-Hans')).toBe('zh-Hans');
    expect(normalizeLocalePreference('es')).toBe('es');
    expect(normalizeLocalePreference('fr')).toBe('fr');
    expect(normalizeLocalePreference('hi')).toBe('hi');
    expect(normalizeLocalePreference('pt')).toBe('pt');
    expect(normalizeLocalePreference('de')).toBe('de');
    expect(normalizeLocalePreference('ja')).toBe('ja');
    expect(normalizeLocalePreference('ko')).toBe('system');
    expect(normalizeLocalePreference('constructor')).toBe('system');
    expect(normalizeLocalePreference('toString')).toBe('system');
    expect(normalizeLocalePreference('__proto__')).toBe('system');
    expect(normalizeLocalePreference('hasOwnProperty')).toBe('system');
    expect(normalizeLocalePreference('valueOf')).toBe('system');
  });

  it('interpolates named parameters and leaves missing parameters intact', () => {
    expect(formatMessage('{visible} of {total} books', { visible: 3, total: 10 })).toBe(
      '3 of 10 books',
    );
    expect(formatMessage('Hello {name}', {})).toBe('Hello {name}');
  });

  it('falls back to English when a key is missing in a partial locale', () => {
    const partialOverrides = {
      'zh-Hans': {
        'settings.title': '设置',
      },
    };
    expect(translate('zh-Hans', 'settings.title', undefined, partialOverrides)).toBe('设置');
    expect(translate('zh-Hans', 'common.cancel', undefined, partialOverrides)).toBe('Cancel');
    expect(
      translate('zh-Hans', 'library.booksCount', { visible: 2, total: 5 }, partialOverrides),
    ).toBe('2 of 5 books');
  });

  it('updates reactive locale state, boot cache, and document lang attribute', async () => {
    await expect(initLocale('zh-Hans')).resolves.toBe('zh-Hans');
    expect(getLocalePreference()).toBe('zh-Hans');
    expect(getResolvedLocale()).toBe('zh-Hans');
    expect(readBootLocaleCache()).toBe('zh-Hans');
    expect(document.documentElement.lang).toBe('zh-Hans');
    expect(t('settings.title')).toBe('设置');

    await expect(setLocalePreference('en')).resolves.toBe(true);
    expect(getLocalePreference()).toBe('en');
    expect(getResolvedLocale()).toBe('en');
    expect(readBootLocaleCache()).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(t('settings.title')).toBe('Settings');
  });

  it('keeps only en statically imported and maps all 7 non-English locales in LOCALE_LOADERS', async () => {
    const source = readFileSync(join(process.cwd(), 'src/lib/i18n/index.svelte.ts'), 'utf8');
    expect(source).toMatch(/import\s+\{[^}]*\ben\b[^}]*\}\s+from\s+'\.\/en'/);
    for (const code of ['zh-Hans', 'es', 'fr', 'hi', 'pt', 'de', 'ja']) {
      expect(source).not.toMatch(new RegExp(`^import\\s+.*from\\s+'\\./${code}';`, 'm'));
    }

    const expectedNonEnglish = SUPPORTED_LOCALES.map((entry) => entry.code)
      .filter((code) => code !== 'en')
      .sort();
    expect(Object.keys(LOCALE_LOADERS).sort()).toEqual(expectedNonEnglish);

    for (const code of expectedNonEnglish) {
      const loaded = await LOCALE_LOADERS[code]();
      expect(loaded['settings.title']).toBeTruthy();
    }
  });

  it('deduplicates concurrent in-flight loadLocale requests and retries cleanly after failure', async () => {
    await expect(loadLocale('en')).resolves.toBe(true);
    await expect(loadLocale('ko')).resolves.toBe(false);

    let resolveEs!: (messages: PartialMessages) => void;
    const esLoader = vi.fn(
      () =>
        new Promise<PartialMessages>((resolve) => {
          resolveEs = resolve;
        }),
    );

    const first = loadLocale('es', { es: esLoader });
    const second = loadLocale('es', { es: esLoader });
    expect(esLoader).toHaveBeenCalledTimes(1);

    resolveEs(es);
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);

    let attempts = 0;
    const flakyDeLoader = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('network error');
      return de;
    });

    await expect(loadLocale('de', { de: flakyDeLoader })).rejects.toThrow('network error');
    await expect(loadLocale('de', { de: flakyDeLoader })).resolves.toBe(true);
    expect(flakyDeLoader).toHaveBeenCalledTimes(2);
  });

  it('guards concurrent async setLocalePreference calls and retains active locale on load failure', async () => {
    await setLocalePreference('en');

    let finishSlowDe!: (loaded: boolean) => void;
    const slowDeLoader = vi.fn<(locale: LocaleCode) => Promise<boolean>>(
      () =>
        new Promise<boolean>((resolve) => {
          finishSlowDe = resolve;
        }),
    );

    const pendingDe = setLocalePreference('de', slowDeLoader);
    expect(t('settings.title')).toBe('Settings');

    const appliedEs = await setLocalePreference('es');
    expect(appliedEs).toBe(true);
    expect(getLocalePreference()).toBe('es');
    expect(getResolvedLocale()).toBe('es');
    expect(document.documentElement.lang).toBe('es');
    expect(readBootLocaleCache()).toBe('es');
    expect(t('settings.title')).toBe(es['settings.title']);

    finishSlowDe(true);
    await expect(pendingDe).resolves.toBe(false);
    expect(getLocalePreference()).toBe('es');
    expect(getResolvedLocale()).toBe('es');
    expect(document.documentElement.lang).toBe('es');
    expect(t('settings.title')).toBe(es['settings.title']);

    const failedFr = await setLocalePreference('fr', async () => {
      throw new Error('chunk error');
    });
    expect(failedFr).toBe(false);
    expect(getLocalePreference()).toBe('es');
    expect(getResolvedLocale()).toBe('es');
    expect(document.documentElement.lang).toBe('es');
    expect(readBootLocaleCache()).toBe('es');
  });

  it('preloads cached or system boot locales and falls back to en when boot chunks fail', async () => {
    writeBootLocaleCache('ja');
    expect(window.localStorage.getItem(BOOT_LOCALE_STORAGE_KEY)).toBe('ja');

    await expect(bootstrapBootLocale()).resolves.toBe('ja');
    expect(getLocalePreference()).toBe('ja');
    expect(getResolvedLocale()).toBe('ja');
    expect(document.documentElement.lang).toBe('ja');
    expect(t('settings.title')).toBe(ja['settings.title']);

    clearBootLocaleCache();
    expect(readBootLocaleCache()).toBeNull();
    vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['fr-FR']);

    await expect(bootstrapBootLocale()).resolves.toBe('fr');
    expect(getLocalePreference()).toBe('system');
    expect(getResolvedLocale()).toBe('fr');
    expect(document.documentElement.lang).toBe('fr');
    expect(t('settings.title')).toBe(fr['settings.title']);

    writeBootLocaleCache('hi');
    await expect(
      bootstrapBootLocale(async () => {
        throw new Error('offline chunk missing');
      }),
    ).resolves.toBe('en');
    expect(getLocalePreference()).toBe('en');
    expect(getResolvedLocale()).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(t('settings.title')).toBe('Settings');

    await expect(
      initLocale('pt', async () => {
        throw new Error('boot locale failed');
      }),
    ).resolves.toBe('en');
    expect(getLocalePreference()).toBe('en');
    expect(getResolvedLocale()).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(readBootLocaleCache()).toBe('pt');

    await expect(initLocale(undefined)).resolves.toBe('fr');
    expect(readBootLocaleCache()).toBeNull();
  });

  it('translates all English keys in every bundled locale with matching placeholders', () => {
    const englishKeys = Object.keys(en) as MessageKey[];
    const bundles: Array<[string, PartialMessages]> = [
      ['zh-Hans', zhHans],
      ['es', es],
      ['fr', fr],
      ['hi', hi],
      ['pt', pt],
      ['de', de],
      ['ja', ja],
    ];

    for (const [locale, messages] of bundles) {
      const localeKeys = Object.keys(messages) as MessageKey[];
      expect(localeKeys.sort(), `key set mismatch for ${locale}`).toEqual([...englishKeys].sort());

      for (const key of englishKeys) {
        const translated = messages[key];
        expect(translated, `missing ${locale} translation for ${key}`).toBeTruthy();
        expect(
          extractPlaceholders(translated!),
          `placeholder mismatch for ${locale}:${key}`,
        ).toEqual(extractPlaceholders(en[key]));
      }
    }
  });

  it('refreshes system locale on languagechange, focus, and visibilitychange while preserving explicit overrides', async () => {
    mockNavigatorLanguages(['en-US']);
    await setLocalePreference('system');
    expect(getResolvedLocale()).toBe('en');
    expect(document.documentElement.lang).toBe('en');

    mockNavigatorLanguages(['hi-IN', 'en-US']);
    window.dispatchEvent(new Event('languagechange'));
    await vi.waitFor(() => {
      expect(getResolvedLocale()).toBe('hi');
      expect(document.documentElement.lang).toBe('hi');
      expect(t('settings.title')).toBe('सेटिंग्स');
    });

    mockNavigatorLanguages(['ja-JP']);
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => {
      expect(getResolvedLocale()).toBe('ja');
      expect(document.documentElement.lang).toBe('ja');
      expect(t('settings.title')).toBe('設定');
    });

    mockNavigatorLanguages(['es-ES']);
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => {
      expect(getResolvedLocale()).toBe('es');
      expect(document.documentElement.lang).toBe('es');
    });

    await setLocalePreference('fr');
    mockNavigatorLanguages(['de-DE']);
    window.dispatchEvent(new Event('languagechange'));
    await refreshSystemLocale();
    expect(getLocalePreference()).toBe('fr');
    expect(getResolvedLocale()).toBe('fr');
    expect(document.documentElement.lang).toBe('fr');
  });

  it('persists, mirrors, and clears the cold-boot locale cache', async () => {
    expect(readBootLocaleCache()).toBeNull();
    await setLocalePreference('en');
    clearBootLocaleCache();
    expect(readBootLocaleCache()).toBeNull();

    writeBootLocaleCache('hi');
    expect(window.localStorage.getItem(BOOT_LOCALE_STORAGE_KEY)).toBe('hi');
    expect(readBootLocaleCache()).toBe('hi');

    await expect(applyCachedBootLocale()).resolves.toBe('hi');
    expect(document.documentElement.lang).toBe('hi');

    mirrorBootLocalePreferences(new Map([['uiTheme', 'eink']]));
    expect(readBootLocaleCache()).toBe('hi');

    mirrorBootLocalePreferences(new Map([['uiLocale', 'ja']]));
    expect(readBootLocaleCache()).toBe('ja');

    clearBootLocaleCache();
    expect(readBootLocaleCache()).toBeNull();
  });

  it('rejects inherited Object.prototype keys in normalization and boot-cache helpers and falls back to system locale', async () => {
    mockNavigatorLanguages(['hi-IN', 'en-US']);
    const prototypeKeys = [
      'constructor',
      'toString',
      '__proto__',
      'hasOwnProperty',
      'valueOf',
    ] as const;

    for (const key of prototypeKeys) {
      await setLocalePreference('ja');
      await expect(initLocale(key)).resolves.toBe('hi');
      expect(getLocalePreference()).toBe('system');
      expect(getResolvedLocale()).toBe('hi');
      expect(document.documentElement.lang).toBe('hi');

      await setLocalePreference('ja');
      window.localStorage.setItem(BOOT_LOCALE_STORAGE_KEY, key);
      expect(readBootLocaleCache()).toBeNull();
      await expect(applyCachedBootLocale()).resolves.toBe('hi');
      expect(getLocalePreference()).toBe('system');
      expect(getResolvedLocale()).toBe('hi');
      expect(document.documentElement.lang).toBe('hi');

      writeBootLocaleCache(key);
      expect(window.localStorage.getItem(BOOT_LOCALE_STORAGE_KEY)).toBe('system');
      expect(readBootLocaleCache()).toBe('system');

      mirrorBootLocalePreferences(new Map([['uiLocale', key]]));
      expect(window.localStorage.getItem(BOOT_LOCALE_STORAGE_KEY)).toBe('system');

      window.localStorage.setItem(BOOT_LOCALE_STORAGE_KEY, key);
      vi.resetModules();
      const freshModule = await import('./index.svelte');
      expect(freshModule.isLocaleCode(key)).toBe(false);
      expect(freshModule.normalizeLocalePreference(key)).toBe('system');
      expect(freshModule.readBootLocaleCache()).toBeNull();
      await expect(freshModule.bootstrapBootLocale()).resolves.toBe('hi');
      expect(freshModule.getLocalePreference()).toBe('system');
      expect(freshModule.getResolvedLocale()).toBe('hi');
    }
  });

  it('falls back to system locale without throwing when window.localStorage getter throws SecurityError', async () => {
    mockNavigatorLanguages(['hi-IN', 'en-US']);
    await setLocalePreference('ja');

    let storageGetterCalls = 0;
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        storageGetterCalls += 1;
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
    });

    expect(() => readBootLocaleCache()).not.toThrow();
    expect(readBootLocaleCache()).toBeNull();
    expect(() => writeBootLocaleCache('fr')).not.toThrow();
    expect(() => mirrorBootLocalePreferences(new Map([['uiLocale', 'fr']]))).not.toThrow();
    expect(() => clearBootLocaleCache()).not.toThrow();
    await expect(applyCachedBootLocale()).resolves.toBe('hi');
    expect(getLocalePreference()).toBe('system');
    expect(getResolvedLocale()).toBe('hi');
    expect(document.documentElement.lang).toBe('hi');
    expect(storageGetterCalls).toBeGreaterThanOrEqual(5);

    vi.resetModules();
    const freshModule = await import('./index.svelte');
    await expect(freshModule.bootstrapBootLocale()).resolves.toBe('hi');
    expect(freshModule.getLocalePreference()).toBe('system');
    expect(freshModule.getResolvedLocale()).toBe('hi');
  });

  it('formats coded errors and sync descriptors dynamically across locale switches', async () => {
    const serverUrlError = new ServerUrlError(
      'The server address must use HTTPS or HTTP.',
      'protocol',
    );
    const kavitaError = new KavitaError(
      'Kavita returned an error (503).',
      'server',
      503,
      'http_status',
      { status: 503 },
    );
    const epubError = new EpubValidationError(
      'The downloaded file is not an EPUB container.',
      'not-epub',
    );
    const localizedError = new LocalizedError('library.booksCount', { visible: 2, total: 5 });

    await setLocalePreference('en');
    expect(formatTurnleafError(serverUrlError)).toBe(en['errors.serverUrl.protocol']);
    expect(formatTurnleafError(kavitaError)).toBe('Kavita returned an error (503).');
    expect(formatTurnleafError(epubError)).toBe(en['errors.epub.notEpubContainer']);
    expect(formatTurnleafError(localizedError)).toBe('2 of 5 books');

    await setLocalePreference('hi');
    expect(formatTurnleafError(serverUrlError)).toBe(hi['errors.serverUrl.protocol']);
    expect(formatTurnleafError(kavitaError)).toBe(
      formatMessage(hi['errors.kavita.httpStatus']!, { status: 503 }),
    );
    expect(formatTurnleafError(epubError)).toBe(hi['errors.epub.notEpubContainer']);
    expect(formatTurnleafError(localizedError)).toBe(
      formatMessage(hi['library.booksCount']!, { visible: 2, total: 5 }),
    );

    const storedKavita = serializeSyncError(kavitaError);
    expect(storedKavita).toBe(
      JSON.stringify({ v: 1, kind: 'kavita', code: 'http_status', params: { status: 503 } }),
    );
    expect(storedKavita.length).toBeLessThanOrEqual(240);

    await setLocalePreference('ja');
    expect(formatSyncError(storedKavita)).toBe('Kavita がエラーを返しました（503）。');
    await setLocalePreference('es');
    expect(formatSyncError(storedKavita)).toBe(
      formatMessage(es['errors.kavita.httpStatus']!, { status: 503 }),
    );

    expect(formatSyncError('legacy plain text error')).toBe('legacy plain text error');
    expect(formatSyncError(JSON.stringify({ v: 1, kind: 'serverUrl', code: 'constructor' }))).toBe(
      es['errors.serverUrl.invalid'],
    );
    expect(formatSyncError(JSON.stringify({ v: 1, kind: 'epub', code: 'toString' }))).toBe(
      es['errors.epub.notEpubContainer'],
    );
    expect(formatSyncError(JSON.stringify({ v: 1, kind: 'key', code: '__proto__' }))).toBe(
      es['errors.sync.failed'],
    );
    expect(formatSyncError(null)).toBeNull();
  });

  it('declares all 8 bundled locales in Android locales_config.xml and keeps MainActivity configChanges intact', () => {
    const repoRoot = process.cwd();
    const localesXml = readFileSync(
      join(repoRoot, 'android/app/src/main/res/xml/locales_config.xml'),
      'utf8',
    );
    const declaredLocales = [...localesXml.matchAll(/android:name="([^"]+)"/g)].map(
      (match) => match[1]!,
    );
    expect(declaredLocales).toEqual(SUPPORTED_LOCALES.map((option) => option.code));

    const manifestXml = readFileSync(
      join(repoRoot, 'android/app/src/main/AndroidManifest.xml'),
      'utf8',
    );
    expect(manifestXml).toContain('android:localeConfig="@xml/locales_config"');
    const configChangesMatch = manifestXml.match(/android:configChanges="([^"]+)"/);
    expect(configChangesMatch).not.toBeNull();
    const configFlags = configChangesMatch![1]!.split('|');
    expect(configFlags).toContain('locale');
    expect(configFlags).toContain('layoutDirection');
  });
});
