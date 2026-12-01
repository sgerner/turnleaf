// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';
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
  SUPPORTED_LOCALES,
  formatMessage,
  getLocalePreference,
  getResolvedLocale,
  hasMessageDescriptor,
  initLocale,
  interpolateSegments,
  isLocaleCode,
  isMessageKey,
  normalizeLocalePreference,
  resolveSystemLocale,
  setLocalePreference,
  t,
  translate,
  translateDescriptor,
  translateWithLang,
} from './index.svelte';

function extractPlaceholders(value: string): string[] {
  return [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();
}

afterEach(() => {
  setLocalePreference('system');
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

  it('rejects inherited Object.prototype keys across locale validation, message formatting, descriptors, and error localization', () => {
    const inheritedKeys = ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'];
    for (const key of inheritedKeys) {
      expect(isLocaleCode(key)).toBe(false);
      expect(isMessageKey(key)).toBe(false);
      expect(normalizeLocalePreference(key)).toBe('system');
      expect(initLocale(key)).toBe('en');
      expect(getLocalePreference()).toBe('system');
      expect(setLocalePreference(key as unknown as 'en')).toBe('en');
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

  it('updates reactive locale state and document lang attribute', () => {
    initLocale('zh-Hans');
    expect(getLocalePreference()).toBe('zh-Hans');
    expect(getResolvedLocale()).toBe('zh-Hans');
    expect(document.documentElement.lang).toBe('zh-Hans');
    expect(t('settings.title')).toBe('设置');

    setLocalePreference('en');
    expect(getLocalePreference()).toBe('en');
    expect(getResolvedLocale()).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(t('settings.title')).toBe('Settings');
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

  it('attaches lang="en" metadata when falling back to English in non-English locales', () => {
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

  it('localizes typed URL, Kavita, sync, and EPUB errors while keeping Error.message English and tagging unmapped errors', () => {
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

    setLocalePreference('ja');
    const uiErr = new LocalizedUiError('onboarding.error.missingAuthKey');
    expect(uiErr.message).toBe(en['onboarding.error.missingAuthKey']);
    expect(hasMessageDescriptor(uiErr)).toBe(true);
    expect(isMessageKey(uiErr.descriptor.key)).toBe(true);
    expect(isMessageKey('not.a.real.key')).toBe(false);
    expect(translateDescriptor(uiErr.descriptor)).toBe(ja['onboarding.error.missingAuthKey']);
    setLocalePreference('system');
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

  it('satisfies WCAG 2.5.3 Label in Name across all 8 locales for reader controls with visible text', () => {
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

  it('reacts to window languagechange when preference is system while keeping explicit overrides pinned', () => {
    const originalLanguages = Object.getOwnPropertyDescriptor(navigator, 'languages');
    try {
      Object.defineProperty(navigator, 'languages', {
        configurable: true,
        value: ['en-US'],
      });
      setLocalePreference('system');
      expect(getResolvedLocale()).toBe('en');

      Object.defineProperty(navigator, 'languages', {
        configurable: true,
        value: ['ja-JP', 'en-US'],
      });
      window.dispatchEvent(new Event('languagechange'));
      expect(getResolvedLocale()).toBe('ja');
      expect(document.documentElement.lang).toBe('ja');
      expect(t('settings.title')).toBe('設定');

      Object.defineProperty(navigator, 'languages', {
        configurable: true,
        value: ['fr-FR', 'en-US'],
      });
      window.dispatchEvent(new Event('focus'));
      expect(getResolvedLocale()).toBe('fr');
      expect(document.documentElement.lang).toBe('fr');

      setLocalePreference('de');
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
