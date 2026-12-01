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
  formatMessage,
  getLocalePreference,
  getResolvedLocale,
  hasMessageDescriptor,
  initLocale,
  isLocaleCode,
  isMessageKey,
  normalizeLocalePreference,
  resolveSystemLocale,
  setLocalePreference,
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
    expect(normalizeLocalePreference('toString')).toBe('system');
    expect(isLocaleCode('de')).toBe(true);
    expect(isLocaleCode('toString')).toBe(false);
  });

  it('validates and translates MessageDescriptor objects across locales', () => {
    expect(isMessageKey('kavita.error.redirectHttpToHttps')).toBe(true);
    expect(isMessageKey('toString')).toBe(false);
    expect(isMessageKey('unknown.key')).toBe(false);
    expect(isMessageKey(42)).toBe(false);

    expect(hasMessageDescriptor(null)).toBe(false);
    expect(hasMessageDescriptor({})).toBe(false);
    expect(hasMessageDescriptor({ descriptor: { key: 'toString' } })).toBe(false);
    expect(
      hasMessageDescriptor({
        descriptor: { key: 'kavita.error.serverStatus', params: { status: 502 } },
      }),
    ).toBe(true);

    setLocalePreference('de');
    expect(
      translateDescriptor({
        key: 'kavita.error.serverStatus',
        params: { status: 502 },
      }),
    ).toBe(translate('de', 'kavita.error.serverStatus', { status: 502 }));
    expect(translateDescriptor({ key: 'kavita.error.redirectDifferentServer' })).toBe(
      translate('de', 'kavita.error.redirectDifferentServer'),
    );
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

  it('uses singular verb agreement for library.syncFailedOne and keeps non-English error keys localized', () => {
    expect(en['library.syncFailedOne']).toContain('remains queued.');
    expect(en['library.syncFailedOne']).not.toContain('remain queued.');

    const errorKeys: MessageKey[] = [
      'onboarding.error.invalidServerUrl',
      'onboarding.error.credentialSaveFailed',
      'kavita.error.authRejected',
      'kavita.error.network',
      'kavita.error.serverStatus',
      'kavita.error.server',
      'kavita.error.invalidResponse',
      'kavita.error.redirectHttpsToHttp',
      'kavita.error.redirectHttpToHttps',
      'kavita.error.redirectDifferentServer',
      'kavita.error.redirectOpaque',
      'kavita.error.redirectUnsupportedStatus',
      'kavita.error.redirectMissingLocation',
      'kavita.error.redirectInvalidLocation',
      'kavita.error.redirectPostMethodChanged',
      'kavita.error.redirectTooMany',
      'kavita.error.redirectLoop',
      'library.syncErrorHint',
      'library.msg.refreshInvalidUrl',
      'library.msg.refreshNetworkFailed',
      'library.msg.refreshHttpStatus',
      'library.msg.refreshInvalidResponse',
      'library.msg.downloadInvalidUrl',
      'library.msg.downloadInvalidResponse',
      'library.msg.downloadValidationFailed',
      'settings.error.credentialSaveFailed',
      'settings.error.deleteServerCredentialFailed',
    ];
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
      for (const key of errorKeys) {
        expect(messages[key], `${locale}:${key} should differ from English`).not.toBe(en[key]);
      }
    }
  });
});
