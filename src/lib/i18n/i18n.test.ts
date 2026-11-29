// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';
import { de } from './de';
import { en, type MessageKey, type PartialMessages } from './en';
import { es } from './es';
import { fr } from './fr';
import { hi } from './hi';
import { ja } from './ja';
import { pt } from './pt';
import { zhHans } from './zh-Hans';
import {
  formatLocalizedDateTime,
  formatMessage,
  getLocalePreference,
  getResolvedLocale,
  hasMessageDescriptor,
  initLocale,
  isMessageKey,
  LocalizedUiError,
  normalizeLocalePreference,
  resolveSystemLocale,
  setLocalePreference,
  SUPPORTED_LOCALES,
  t,
  translate,
  translateDescriptor,
} from './index.svelte';

function extractPlaceholders(value: string): string[] {
  return [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();
}

afterEach(() => {
  setLocalePreference('system');
});

describe('i18n locale resolution and fallback', () => {
  it('reacts to window languagechange events when preference is system without overriding explicit locales', () => {
    const originalLanguages = navigator.languages;
    try {
      Object.defineProperty(navigator, 'languages', {
        configurable: true,
        value: ['en-US'],
      });
      window.dispatchEvent(new Event('languagechange'));
      initLocale('system');
      expect(getResolvedLocale()).toBe('en');
      expect(document.documentElement.lang).toBe('en');

      Object.defineProperty(navigator, 'languages', {
        configurable: true,
        value: ['es-MX', 'en-US'],
      });
      window.dispatchEvent(new Event('languagechange'));
      expect(getResolvedLocale()).toBe('es');
      expect(document.documentElement.lang).toBe('es');
      expect(t('settings.title')).toBe(es['settings.title']);

      // Explicit locale preference ignores system languagechange until switched back to system
      setLocalePreference('fr');
      Object.defineProperty(navigator, 'languages', {
        configurable: true,
        value: ['ja-JP'],
      });
      window.dispatchEvent(new Event('languagechange'));
      expect(getResolvedLocale()).toBe('fr');
      expect(document.documentElement.lang).toBe('fr');

      setLocalePreference('system');
      expect(getResolvedLocale()).toBe('ja');
      expect(document.documentElement.lang).toBe('ja');
      expect(t('settings.title')).toBe(ja['settings.title']);
    } finally {
      Object.defineProperty(navigator, 'languages', {
        configurable: true,
        value: originalLanguages,
      });
      window.dispatchEvent(new Event('languagechange'));
    }
  });

  it('preserves English Error.message on LocalizedUiError while translating descriptors dynamically', () => {
    setLocalePreference('de');
    const error = new LocalizedUiError('kavita.error.httpStatus', {
      status: 503,
    });
    expect(error.message).toBe('Kavita returned an error (503).');
    expect(hasMessageDescriptor(error)).toBe(true);
    expect(isMessageKey('kavita.error.httpStatus')).toBe(true);
    expect(isMessageKey('nonexistent.key')).toBe(false);
    expect(translateDescriptor(error.descriptor)).toBe(
      translate('de', 'kavita.error.httpStatus', {
        status: 503,
      }),
    );
  });

  it('formats ISO timestamps in the resolved locale across all eight supported locales', () => {
    const iso = '2026-09-08T14:30:00.000Z';
    for (const option of SUPPORTED_LOCALES) {
      setLocalePreference(option.code);
      expect(formatLocalizedDateTime(iso)).toBe(new Date(iso).toLocaleString(option.code));
    }
    expect(formatLocalizedDateTime('not-a-valid-date')).toBe('not-a-valid-date');
  });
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
});
