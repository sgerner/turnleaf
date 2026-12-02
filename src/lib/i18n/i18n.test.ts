// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EpubValidationError } from '../downloads/epub-validation';
import { KavitaError } from '../kavita/client';
import { ServerUrlError } from '../kavita/url';
import { de } from './de';
import { en, type MessageKey, type PartialMessages } from './en';
import {
  LocalizedUiError,
  formatSyncFailureMessage,
  localizeError,
  localizeStoredSyncError,
} from './errors';
import { es } from './es';
import { fr } from './fr';
import { hi } from './hi';
import { ja } from './ja';
import { pt } from './pt';
import { zhHans } from './zh-Hans';
import {
  BOOT_LOCALE_STORAGE_KEY,
  bootstrapBootLocale,
  clearBootLocaleCache,
  formatMessage,
  getLocalePreference,
  getResolvedLocale,
  hasMessageDescriptor,
  initLocale,
  interpolateSegments,
  isLocaleCode,
  isMessageKey,
  LOCALE_LOADERS,
  loadLocale,
  normalizeLocalePreference,
  readBootLocaleCache,
  resolveSystemLocale,
  setLocalePreference,
  SUPPORTED_LOCALES,
  t,
  translate,
  translateDescriptor,
  translateWithLang,
  writeBootLocaleCache,
  type LocaleCode,
} from './index.svelte';

function extractPlaceholders(value: string): string[] {
  return [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();
}

afterEach(async () => {
  vi.restoreAllMocks();
  await setLocalePreference('system');
  clearBootLocaleCache();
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
  });

  it('rejects inherited Object.prototype keys across locale validation, message formatting, descriptors, and error localization', async () => {
    await loadLocale('es');
    const inheritedKeys = ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'];
    for (const key of inheritedKeys) {
      expect(isLocaleCode(key)).toBe(false);
      expect(isMessageKey(key)).toBe(false);
      expect(normalizeLocalePreference(key)).toBe('system');
      await expect(initLocale(key)).resolves.toBe('en');
      expect(getLocalePreference()).toBe('system');
      expect(readBootLocaleCache()).toBeNull();
      await expect(setLocalePreference(key as unknown as 'en')).resolves.toBe(true);
      expect(getLocalePreference()).toBe('system');
    }

    expect(formatMessage('Hello {constructor} {toString} {name}', { name: 'World' })).toBe(
      'Hello {constructor} {toString} World',
    );
    expect(
      interpolateSegments('es', 'library.lastError', {
        // Inherited keys on params object must not match {error}
      }),
    ).toEqual([{ text: 'Último error: {error}' }]);

    const protoDescriptor = Object.create({ key: 'settings.title' }) as { key?: unknown };
    expect(hasMessageDescriptor({ descriptor: protoDescriptor })).toBe(false);
    expect(hasMessageDescriptor({ descriptor: { key: 'toString' } })).toBe(false);

    expect(translateWithLang('constructor' as unknown as 'en', 'settings.title')).toEqual({
      text: 'Settings',
    });

    const corruptKavitaErr = new KavitaError(
      'Custom server failure',
      'server',
      500,
      'constructor' as unknown as 'http-status',
    );
    expect(localizeError(corruptKavitaErr, 'library.msg.refreshFailed', 'es')).toEqual({
      text: 'Custom server failure',
      lang: 'en',
    });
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

  it('attaches lang="en" metadata when falling back to English in non-English locales', async () => {
    await loadLocale('es');
    const partialOverrides = {
      es: {
        'settings.title': 'Ajustes',
      },
    };
    expect(translateWithLang('es', 'settings.title', undefined, partialOverrides)).toEqual({
      text: 'Ajustes',
    });
    expect(translateWithLang('es', 'common.cancel', undefined, partialOverrides)).toEqual({
      text: 'Cancel',
      lang: 'en',
    });
    expect(translateWithLang('en', 'common.cancel', undefined, partialOverrides)).toEqual({
      text: 'Cancel',
    });

    expect(
      interpolateSegments('es', 'library.lastError', {
        error: { text: 'Socket closed unexpectedly', lang: 'en' },
      }),
    ).toEqual([{ text: 'Último error: ' }, { text: 'Socket closed unexpectedly', lang: 'en' }]);
  });

  it('localizes typed URL, Kavita, sync, and EPUB errors while keeping Error.message English and tagging unmapped errors', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((option) => loadLocale(option.code)));
    const urlErr = new ServerUrlError(
      'Only http:// and https:// server URLs are supported.',
      'invalid-protocol',
    );
    expect(urlErr.message).toBe('Only http:// and https:// server URLs are supported.');
    expect(localizeError(urlErr, 'onboarding.error.setupFailed', 'fr')).toEqual({
      text: fr['error.serverUrl.invalidProtocol']!,
    });

    const kavitaHttpErr = new KavitaError(
      'Kavita returned an error (502).',
      'server',
      502,
      'http-status',
      { status: 502 },
    );
    expect(kavitaHttpErr.message).toBe('Kavita returned an error (502).');
    expect(localizeError(kavitaHttpErr, 'library.msg.refreshFailed', 'ja')).toEqual({
      text: translate('ja', 'error.kavita.httpStatus', { status: 502 }),
    });

    const kavitaIncompletePageErr = new KavitaError(
      'Kavita returned an incomplete series page.',
      'invalid-response',
      undefined,
      'incomplete-series-page',
    );
    expect(localizeError(kavitaIncompletePageErr, 'library.msg.refreshFailed', 'es')).toEqual({
      text: es['error.kavita.incompleteSeriesPage']!,
    });
    expect(localizeStoredSyncError('Kavita returned an incomplete series page.', 'de')).toEqual({
      text: de['error.kavita.incompleteSeriesPage']!,
    });

    const kavitaTransportDeniedPositional = new KavitaError(
      'No network connection.',
      'network',
      undefined,
      true,
    );
    expect(kavitaTransportDeniedPositional.transportDenied).toBe(true);
    expect(
      localizeError(kavitaTransportDeniedPositional, 'library.msg.refreshFailed', 'en'),
    ).toEqual({
      text: 'No network connection.',
    });
    expect(
      localizeError(kavitaTransportDeniedPositional, 'library.msg.refreshFailed', 'fr'),
    ).toEqual({
      text: fr['error.kavita.noNetwork']!,
    });

    const kavitaTransportDeniedTyped = new KavitaError(
      'No network connection.',
      'network',
      undefined,
      'no-network',
      undefined,
      true,
    );
    expect(kavitaTransportDeniedTyped.transportDenied).toBe(true);
    expect(kavitaTransportDeniedTyped.code).toBe('no-network');
    expect(localizeError(kavitaTransportDeniedTyped, 'library.msg.refreshFailed', 'ja')).toEqual({
      text: ja['error.kavita.noNetwork']!,
    });

    const epubErr = new EpubValidationError('The downloaded EPUB is truncated.', 'truncated');
    expect(epubErr.message).toBe('The downloaded EPUB is truncated.');
    expect(localizeError(epubErr, 'library.msg.downloadSaveFailed', 'de')).toEqual({
      text: de['error.epub.truncated']!,
    });

    const zip64CorruptMessages = [
      'The EPUB ZIP64 extra field is malformed.',
      'The EPUB ZIP64 end record is missing.',
      'The EPUB ZIP64 end record is invalid.',
    ];
    for (const message of zip64CorruptMessages) {
      expect(
        localizeError(new EpubValidationError(message), 'library.msg.downloadSaveFailed', 'es'),
      ).toEqual({
        text: es['error.epub.corruptedArchive']!,
      });
    }
    expect(
      localizeError(
        new EpubValidationError(
          'The EPUB ZIP64 value exceeds supported bounds.',
          'unsupported-or-encrypted',
        ),
        'library.msg.downloadSaveFailed',
        'ja',
      ),
    ).toEqual({
      text: ja['error.epub.unsupportedOrEncrypted']!,
    });
    expect(
      localizeError(
        new EpubValidationError('The EPUB package path is invalid.', 'unsafe-path'),
        'library.msg.downloadSaveFailed',
        'fr',
      ),
    ).toEqual({
      text: fr['error.epub.unsafePath']!,
    });
    expect(
      localizeError(
        new EpubValidationError('Custom parser fault'),
        'library.msg.downloadSaveFailed',
        'es',
      ),
    ).toEqual({
      text: 'Custom parser fault',
      lang: 'en',
    });

    await setLocalePreference('ja');
    const uiErr = new LocalizedUiError('onboarding.error.missingAuthKey');
    expect(uiErr.message).toBe(en['onboarding.error.missingAuthKey']);
    expect(hasMessageDescriptor(uiErr)).toBe(true);
    expect(isMessageKey(uiErr.descriptor.key)).toBe(true);
    expect(isMessageKey('not.a.real.key')).toBe(false);
    expect(translateDescriptor(uiErr.descriptor)).toBe(ja['onboarding.error.missingAuthKey']);
    await setLocalePreference('system');
    expect(localizeError(uiErr, 'onboarding.error.setupFailed', 'pt')).toEqual({
      text: pt['onboarding.error.missingAuthKey']!,
    });

    const descriptorCarrier = {
      descriptor: { key: 'error.kavita.httpStatus' as const, params: { status: 504 } },
    };
    expect(hasMessageDescriptor(descriptorCarrier)).toBe(true);
    expect(localizeError(descriptorCarrier, 'library.msg.refreshFailed', 'de')).toEqual({
      text: translate('de', 'error.kavita.httpStatus', { status: 504 }),
    });
    expect(formatSyncFailureMessage(descriptorCarrier, 'de')).toBe(
      translate('de', 'error.kavita.httpStatus', { status: 504 }),
    );

    const rawErr = new Error('Native keystore timed out');
    expect(localizeError(rawErr, 'onboarding.error.setupFailed', 'es')).toEqual({
      text: 'Native keystore timed out',
      lang: 'en',
    });
    expect(localizeError(rawErr, 'onboarding.error.setupFailed', 'en')).toEqual({
      text: 'Native keystore timed out',
    });

    expect(formatSyncFailureMessage('non-error', 'hi')).toBe(hi['sync.error.failed']);
    expect(formatSyncFailureMessage(rawErr, 'hi')).toBe('Native keystore timed out');
    expect(localizeStoredSyncError('Sync failed', 'zh-Hans')).toEqual({
      text: zhHans['sync.error.failed']!,
    });
    expect(localizeStoredSyncError('Kavita returned an error (503).', 'es')).toEqual({
      text: translate('es', 'error.kavita.httpStatus', { status: 503 }),
    });
    expect(localizeStoredSyncError('first item failed', 'fr')).toEqual({
      text: 'first item failed',
      lang: 'en',
    });
    expect(localizeStoredSyncError('first item failed', 'en')).toEqual({
      text: 'first item failed',
    });
  });

  it('satisfies WCAG 2.5.3 Label in Name across all 8 locales for reader controls with visible text', async () => {
    await Promise.all(SUPPORTED_LOCALES.map((option) => loadLocale(option.code)));
    const labelPairs: ReadonlyArray<readonly [MessageKey, MessageKey]> = [
      ['reader.returnToLink', 'reader.returnToLinkAriaLabel'],
      ['common.back', 'reader.toolbar.backAriaLabel'],
      ['reader.toolbar.contents', 'reader.toolbar.contents'],
      ['reader.toolbar.text', 'reader.toolbar.textAriaLabel'],
      ['reader.toolbar.marks', 'reader.toolbar.marksAriaLabel'],
      ['reader.toolbar.notes', 'reader.toolbar.notesAriaLabel'],
      ['reader.toolbar.search', 'reader.toolbar.searchTitle'],
      ['reader.toolbar.sync', 'reader.toolbar.syncTitle'],
      ['reader.annotations.editNote', 'reader.annotations.editNoteAriaLabel'],
      ['common.delete', 'reader.annotations.deleteHighlightAriaLabel'],
    ];

    for (const option of SUPPORTED_LOCALES) {
      for (const [visibleKey, ariaKey] of labelPairs) {
        const visible = translate(option.code, visibleKey, { excerpt: 'Sample excerpt' }).trim();
        const ariaLabel = translate(option.code, ariaKey, { excerpt: 'Sample excerpt' }).trim();
        expect(
          ariaLabel.startsWith(visible),
          `WCAG 2.5.3 mismatch in ${option.code} for ${visibleKey} ("${visible}") vs ${ariaKey} ("${ariaLabel}")`,
        ).toBe(true);
      }
    }
  });

  it('reacts to window languagechange when preference is system while keeping explicit overrides pinned', async () => {
    const originalLanguages = Object.getOwnPropertyDescriptor(navigator, 'languages');
    try {
      Object.defineProperty(navigator, 'languages', {
        configurable: true,
        value: ['en-US'],
      });
      await setLocalePreference('system');
      expect(getResolvedLocale()).toBe('en');

      Object.defineProperty(navigator, 'languages', {
        configurable: true,
        value: ['ja-JP', 'en-US'],
      });
      window.dispatchEvent(new Event('languagechange'));
      await vi.waitFor(() => {
        expect(getResolvedLocale()).toBe('ja');
        expect(document.documentElement.lang).toBe('ja');
        expect(t('settings.title')).toBe('設定');
      });

      Object.defineProperty(navigator, 'languages', {
        configurable: true,
        value: ['fr-FR', 'en-US'],
      });
      window.dispatchEvent(new Event('focus'));
      await vi.waitFor(() => {
        expect(getResolvedLocale()).toBe('fr');
        expect(document.documentElement.lang).toBe('fr');
      });

      await setLocalePreference('de');
      Object.defineProperty(navigator, 'languages', {
        configurable: true,
        value: ['es-ES'],
      });
      window.dispatchEvent(new Event('languagechange'));
      expect(getResolvedLocale()).toBe('de');
      expect(document.documentElement.lang).toBe('de');
    } finally {
      if (originalLanguages) {
        Object.defineProperty(navigator, 'languages', originalLanguages);
      }
      window.dispatchEvent(new Event('languagechange'));
    }
  });
});
