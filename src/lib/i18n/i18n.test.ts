// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { de } from './de';
import { en, type MessageKey, type PartialMessages } from './en';
import { es } from './es';
import { fr } from './fr';
import { hi } from './hi';
import { ja } from './ja';
import { pt } from './pt';
import { zhHans } from './zh-Hans';
import { zhHant } from './zh-Hant';
import {
  BOOT_LOCALE_STORAGE_KEY,
  bootstrapBootLocale,
  clearBootLocaleCache,
  formatMessage,
  getLocalePreference,
  getResolvedLocale,
  hasMessageDescriptor,
  initLocale,
  isLocaleCode,
  isMessageKey,
  LOCALE_LOADERS,
  loadLocale,
  normalizeLocalePreference,
  readBootLocaleCache,
  refreshSystemLocale,
  resolveSystemLocale,
  setLocalePreference,
  SUPPORTED_LOCALES,
  t,
  translate,
  translateDescriptor,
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
    expect(resolveSystemLocale(['zh-TW'])).toBe('zh-Hant');
    expect(resolveSystemLocale(['zh-HK'])).toBe('zh-Hant');
    expect(resolveSystemLocale(['zh-MO'])).toBe('zh-Hant');
    expect(resolveSystemLocale(['zh-Hant'])).toBe('zh-Hant');
    expect(resolveSystemLocale(['zh-Hant-HK'])).toBe('zh-Hant');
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
    expect(normalizeLocalePreference('zh-Hant')).toBe('zh-Hant');
    expect(normalizeLocalePreference('es')).toBe('es');
    expect(normalizeLocalePreference('fr')).toBe('fr');
    expect(normalizeLocalePreference('hi')).toBe('hi');
    expect(normalizeLocalePreference('pt')).toBe('pt');
    expect(normalizeLocalePreference('de')).toBe('de');
    expect(normalizeLocalePreference('ja')).toBe('ja');
    expect(normalizeLocalePreference('ko')).toBe('system');
    expect(normalizeLocalePreference('toString')).toBe('system');
    expect(isLocaleCode('de')).toBe(true);
    expect(isLocaleCode('zh-Hant')).toBe(true);
    expect(isLocaleCode('toString')).toBe(false);
  });

  it('validates and translates MessageDescriptor objects across locales', async () => {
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

    await expect(setLocalePreference('de')).resolves.toBe(true);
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

  it('updates reactive locale state, boot cache, and document lang attribute', async () => {
    await expect(initLocale('zh-Hans')).resolves.toBe('zh-Hans');
    expect(getLocalePreference()).toBe('zh-Hans');
    expect(getResolvedLocale()).toBe('zh-Hans');
    expect(readBootLocaleCache()).toBe('zh-Hans');
    expect(document.documentElement.lang).toBe('zh-Hans');
    expect(t('settings.title')).toBe('设置');

    await expect(initLocale('zh-Hant')).resolves.toBe('zh-Hant');
    expect(getLocalePreference()).toBe('zh-Hant');
    expect(getResolvedLocale()).toBe('zh-Hant');
    expect(readBootLocaleCache()).toBe('zh-Hant');
    expect(document.documentElement.lang).toBe('zh-Hant');
    expect(t('settings.title')).toBe('設定');

    await expect(setLocalePreference('en')).resolves.toBe(true);
    expect(getLocalePreference()).toBe('en');
    expect(getResolvedLocale()).toBe('en');
    expect(readBootLocaleCache()).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(t('settings.title')).toBe('Settings');
  });

  it('keeps only en statically imported and maps all 8 non-English locales in LOCALE_LOADERS', async () => {
    const source = readFileSync(join(process.cwd(), 'src/lib/i18n/index.svelte.ts'), 'utf8');
    expect(source).toMatch(/import\s+\{[^}]*\ben\b[^}]*\}\s+from\s+'\.\/en'/);
    for (const code of ['zh-Hans', 'zh-Hant', 'es', 'fr', 'hi', 'pt', 'de', 'ja']) {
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

  it('keeps android/app/src/main/res/xml/locales_config.xml in exact parity with SUPPORTED_LOCALES', () => {
    const xmlSource = readFileSync(
      join(process.cwd(), 'android/app/src/main/res/xml/locales_config.xml'),
      'utf8',
    );
    const parsed = new DOMParser().parseFromString(xmlSource, 'application/xml');
    expect(parsed.getElementsByTagName('parsererror').length).toBe(0);

    const root = parsed.documentElement;
    expect(root.tagName).toBe('locale-config');
    expect(root.getAttribute('xmlns:android')).toBe('http://schemas.android.com/apk/res/android');

    const children = Array.from(root.children);
    for (const child of children) {
      expect(child.tagName).toBe('locale');
      expect(child.children.length).toBe(0);
    }

    const xmlLocales = children.map((child) => child.getAttribute('android:name'));
    expect(xmlLocales).toEqual(SUPPORTED_LOCALES.map((entry) => entry.code));
  });

  it('keeps ios/App/App/Info.plist CFBundleLocalizations in exact parity with SUPPORTED_LOCALES', () => {
    const plistSource = readFileSync(join(process.cwd(), 'ios/App/App/Info.plist'), 'utf8');
    const parsed = new DOMParser().parseFromString(plistSource, 'application/xml');
    expect(parsed.getElementsByTagName('parsererror').length).toBe(0);

    const root = parsed.documentElement;
    expect(root.tagName).toBe('plist');
    expect(root.children.length).toBe(1);

    const dict = root.children[0];
    expect(dict?.tagName).toBe('dict');

    const entries = new Map<string, Element>();
    const dictChildren = Array.from(dict?.children ?? []);
    expect(dictChildren.length % 2).toBe(0);
    for (let index = 0; index < dictChildren.length; index += 2) {
      const keyNode = dictChildren[index];
      const valueNode = dictChildren[index + 1];
      expect(keyNode?.tagName).toBe('key');
      if (keyNode && valueNode) {
        entries.set((keyNode.textContent ?? '').trim(), valueNode);
      }
    }

    const devRegion = entries.get('CFBundleDevelopmentRegion');
    expect(devRegion?.tagName).toBe('string');
    expect(devRegion?.textContent?.trim()).toBe('en');

    const localizations = entries.get('CFBundleLocalizations');
    expect(localizations?.tagName).toBe('array');

    const stringChildren = Array.from(localizations?.children ?? []);
    for (const child of stringChildren) {
      expect(child.tagName).toBe('string');
      expect(child.children.length).toBe(0);
    }

    const plistLocales = stringChildren.map((child) => (child.textContent ?? '').trim());
    expect(plistLocales).toEqual(SUPPORTED_LOCALES.map((entry) => entry.code));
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

  it('follows OS language changes without overriding a pending explicit choice', async () => {
    const languages = vi.spyOn(window.navigator, 'languages', 'get');
    languages.mockReturnValue(['en-US']);
    await setLocalePreference('system');
    languages.mockReturnValue(['es-MX']);
    await refreshSystemLocale();
    expect(getLocalePreference()).toBe('system');
    expect(document.documentElement.lang).toBe('es');

    let finish!: (loaded: boolean) => void;
    const pending = setLocalePreference(
      'en',
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    languages.mockReturnValue(['fr-FR']);
    await refreshSystemLocale();
    expect(getResolvedLocale()).toBe('es');
    finish(true);
    await pending;
    await refreshSystemLocale();
    expect(document.documentElement.lang).toBe('en');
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
      ['zh-Hant', zhHant],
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

    const allBundles: Array<[string, PartialMessages]> = [['en', en], ...bundles];
    for (const [locale, messages] of allBundles) {
      const authorChip = messages['library.chipAuthor']!;
      const authorChipAria = messages['library.clearAuthorChipAriaLabel']!;
      expect(
        authorChipAria.startsWith(authorChip),
        `WCAG 2.5.3 Author chip prefix mismatch for ${locale}: "${authorChipAria}" vs "${authorChip}"`,
      ).toBe(true);

      const seriesChip = messages['library.chipSeries']!;
      const seriesChipAria = messages['library.clearSeriesChipAriaLabel']!;
      expect(
        seriesChipAria.startsWith(seriesChip),
        `WCAG 2.5.3 Series chip prefix mismatch for ${locale}: "${seriesChipAria}" vs "${seriesChip}"`,
      ).toBe(true);

      const paperBtn = messages['reader.imageViewer.paper']!;
      const paperBtnAria = messages['reader.imageViewer.paperAriaLabel']!;
      expect(
        paperBtnAria.startsWith(paperBtn),
        `WCAG 2.5.3 Paper toggle prefix mismatch for ${locale}: "${paperBtnAria}" vs "${paperBtn}"`,
      ).toBe(true);
    }
  });

  it('uses singular verb agreement for library.syncFailedOne and keeps non-English error keys localized', () => {
    expect(en['library.syncFailedOne']).toContain('remains queued.');
    expect(en['library.syncFailedOne']).not.toContain('remain queued.');

    const errorKeys: MessageKey[] = [
      'app.error.viewLoadFailed',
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
      'library.msg.downloadStorageFull',
      'settings.error.credentialSaveFailed',
      'settings.error.deleteServerCredentialFailed',
      'settings.updatesErrorRateLimited',
      'settings.updatesErrorTimeout',
      'settings.updatesErrorHttpStatus',
      'settings.updatesErrorHttp',
      'settings.updatesErrorNetwork',
      'reader.error.epubOpenTimedOut',
      'reader.error.epubStartupDisplayFailed',
      'reader.error.epubXmlParseFailed',
      'reader.error.epubSecurityVerificationFailed',
    ];
    const bundles: Array<[string, PartialMessages]> = [
      ['zh-Hans', zhHans],
      ['zh-Hant', zhHant],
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

  it('localizes illustration viewer pan controls and keyboard help across all non-English locales', () => {
    const panKeys: MessageKey[] = [
      'reader.imageViewer.panLeft',
      'reader.imageViewer.panUp',
      'reader.imageViewer.panDown',
      'reader.imageViewer.panRight',
      'reader.imageViewer.keyboardHelp',
    ];
    expect(en['reader.imageViewer.panLeft']).toBe('Pan left');
    expect(en['reader.imageViewer.panUp']).toBe('Pan up');
    expect(en['reader.imageViewer.panDown']).toBe('Pan down');
    expect(en['reader.imageViewer.panRight']).toBe('Pan right');
    expect(en['reader.imageViewer.keyboardHelp']).toContain('pan buttons');

    const bundles: Array<[string, PartialMessages]> = [
      ['zh-Hans', zhHans],
      ['zh-Hant', zhHant],
      ['es', es],
      ['fr', fr],
      ['hi', hi],
      ['pt', pt],
      ['de', de],
      ['ja', ja],
    ];
    for (const [locale, messages] of bundles) {
      for (const key of panKeys) {
        expect(messages[key], `${locale}:${key} should be non-empty`).toBeTruthy();
        expect(messages[key], `${locale}:${key} should differ from English`).not.toBe(en[key]);
      }
    }
  });

  it('keeps Genre and Tag filter chip aria-labels prefixed with their visible chip labels across all locales (WCAG 2.5.3)', () => {
    const bundles: Array<[string, PartialMessages]> = [
      ['en', en],
      ['zh-Hans', zhHans],
      ['zh-Hant', zhHant],
      ['es', es],
      ['fr', fr],
      ['hi', hi],
      ['pt', pt],
      ['de', de],
      ['ja', ja],
    ];
    for (const [locale, messages] of bundles) {
      expect(
        messages['library.clearGenreChipAriaLabel'],
        `${locale} genre chip aria-label`,
      ).toBeDefined();
      expect(
        messages['library.clearGenreChipAriaLabel']!.startsWith(messages['library.chipGenre']!),
        `${locale} clearGenreChipAriaLabel must start with chipGenre`,
      ).toBe(true);
      expect(
        messages['library.clearTagChipAriaLabel'],
        `${locale} tag chip aria-label`,
      ).toBeDefined();
      expect(
        messages['library.clearTagChipAriaLabel']!.startsWith(messages['library.chipTag']!),
        `${locale} clearTagChipAriaLabel must start with chipTag`,
      ).toBe(true);
    }
  });
});
