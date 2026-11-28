// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';
import { en, type MessageKey } from './en';
import { zhHans } from './zh-Hans';
import {
  formatMessage,
  getLocalePreference,
  getResolvedLocale,
  initLocale,
  normalizeLocalePreference,
  resolveSystemLocale,
  setLocalePreference,
  t,
  translate,
} from './index.svelte';

function extractPlaceholders(value: string): string[] {
  return [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();
}

afterEach(() => {
  setLocalePreference('system');
});

describe('i18n locale resolution and fallback', () => {
  it('resolves Simplified Chinese tags to zh-Hans and falls back to en otherwise', () => {
    expect(resolveSystemLocale(['zh-CN'])).toBe('zh-Hans');
    expect(resolveSystemLocale(['zh_CN'])).toBe('zh-Hans');
    expect(resolveSystemLocale(['zh-Hans'])).toBe('zh-Hans');
    expect(resolveSystemLocale(['zh-Hans-CN'])).toBe('zh-Hans');
    expect(resolveSystemLocale(['zh-SG'])).toBe('zh-Hans');
    expect(resolveSystemLocale(['zh'])).toBe('zh-Hans');
    expect(resolveSystemLocale(['en-US', 'zh-CN'])).toBe('en');
    expect(resolveSystemLocale(['fr-FR', 'zh-CN'])).toBe('zh-Hans');
    expect(resolveSystemLocale(['zh-TW'])).toBe('en');
    expect(resolveSystemLocale(['zh-Hant-HK'])).toBe('en');
    expect(resolveSystemLocale(['ja-JP'])).toBe('en');
    expect(resolveSystemLocale([])).toBe('en');
  });

  it('normalizes persisted locale preferences safely', () => {
    expect(normalizeLocalePreference(undefined)).toBe('system');
    expect(normalizeLocalePreference(null)).toBe('system');
    expect(normalizeLocalePreference('')).toBe('system');
    expect(normalizeLocalePreference('system')).toBe('system');
    expect(normalizeLocalePreference('en')).toBe('en');
    expect(normalizeLocalePreference('zh-Hans')).toBe('zh-Hans');
    expect(normalizeLocalePreference('fr')).toBe('system');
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

  it('translates all English keys in zh-Hans with matching placeholders', () => {
    const englishKeys = Object.keys(en) as MessageKey[];
    const zhKeys = Object.keys(zhHans) as MessageKey[];

    expect(zhKeys.sort()).toEqual([...englishKeys].sort());

    for (const key of englishKeys) {
      const zhValue = zhHans[key];
      expect(zhValue, `missing zh-Hans translation for ${key}`).toBeTruthy();
      expect(extractPlaceholders(zhValue!), `placeholder mismatch for ${key}`).toEqual(
        extractPlaceholders(en[key]),
      );
    }
  });
});
