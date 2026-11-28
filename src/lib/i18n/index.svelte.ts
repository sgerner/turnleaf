import { en, type MessageKey, type PartialMessages } from './en';
import { zhHans } from './zh-Hans';

export const LOCALE_PREFERENCE_KEY = 'uiLocale';

export type LocaleCode = 'en' | 'zh-Hans';
export type LocalePreference = 'system' | LocaleCode;
export type MessageParams = Record<string, string | number>;

export interface LocaleOption {
  code: LocaleCode;
  nativeName: string;
}

export const SUPPORTED_LOCALES: readonly LocaleOption[] = [
  { code: 'en', nativeName: 'English' },
  { code: 'zh-Hans', nativeName: '简体中文' },
];

const LOCALE_MESSAGES: Record<LocaleCode, PartialMessages> = {
  en,
  'zh-Hans': zhHans,
};

export function isLocaleCode(value: string): value is LocaleCode {
  return value === 'en' || value === 'zh-Hans';
}

export function normalizeLocalePreference(value: string | null | undefined): LocalePreference {
  if (!value || value === 'system') return 'system';
  return isLocaleCode(value) ? value : 'system';
}

export function resolveSystemLocale(languages?: readonly string[] | null): LocaleCode {
  const candidates =
    languages ??
    (typeof navigator !== 'undefined'
      ? navigator.languages?.length
        ? navigator.languages
        : navigator.language
          ? [navigator.language]
          : []
      : []);

  for (const raw of candidates) {
    const tag = raw.trim().toLowerCase().replaceAll('_', '-');
    if (!tag) continue;
    if (
      tag === 'zh' ||
      tag === 'zh-hans' ||
      tag.startsWith('zh-hans-') ||
      tag === 'zh-cn' ||
      tag.startsWith('zh-cn-') ||
      tag === 'zh-sg' ||
      tag.startsWith('zh-sg-')
    ) {
      return 'zh-Hans';
    }
    if (tag === 'en' || tag.startsWith('en-')) {
      return 'en';
    }
  }

  return 'en';
}

export function resolveLocale(
  preference: LocalePreference,
  languages?: readonly string[] | null,
): LocaleCode {
  return preference === 'system' ? resolveSystemLocale(languages) : preference;
}

export function formatMessage(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

export function translate(
  locale: LocaleCode,
  key: MessageKey,
  params?: MessageParams,
  overrides?: Partial<Record<LocaleCode, PartialMessages>>,
): string {
  const table = overrides?.[locale] ?? LOCALE_MESSAGES[locale];
  const template = table?.[key] ?? en[key];
  return formatMessage(template, params);
}

let localePreference = $state<LocalePreference>('system');
const resolvedLocale = $derived<LocaleCode>(resolveLocale(localePreference));

export function syncDocumentLang(locale: LocaleCode = resolvedLocale): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
  }
}

export function getLocalePreference(): LocalePreference {
  return localePreference;
}

export function getResolvedLocale(): LocaleCode {
  return resolvedLocale;
}

export function setLocalePreference(next: LocalePreference): LocaleCode {
  localePreference = normalizeLocalePreference(next);
  const resolved = resolveLocale(localePreference);
  syncDocumentLang(resolved);
  return resolved;
}

export function initLocale(savedPreference?: string | null): LocaleCode {
  return setLocalePreference(normalizeLocalePreference(savedPreference));
}

export function t(key: MessageKey, params?: MessageParams): string {
  return translate(resolvedLocale, key, params);
}

export type { MessageKey, Messages, PartialMessages } from './en';
