import { de } from './de';
import { en, type MessageKey, type PartialMessages } from './en';
import { es } from './es';
import { fr } from './fr';
import { hi } from './hi';
import { ja } from './ja';
import { pt } from './pt';
import { zhHans } from './zh-Hans';

export const LOCALE_PREFERENCE_KEY = 'uiLocale';

export type LocaleCode = 'en' | 'zh-Hans' | 'es' | 'fr' | 'hi' | 'pt' | 'de' | 'ja';
export type LocalePreference = 'system' | LocaleCode;
export type MessageParams = Record<string, string | number>;

export interface TranslatedText {
  text: string;
  lang?: 'en';
}

export type SegmentParam = string | number | TranslatedText | readonly TranslatedText[];
export type SegmentParams = Record<string, SegmentParam>;

export interface LocaleOption {
  code: LocaleCode;
  nativeName: string;
}

export const SUPPORTED_LOCALES: readonly LocaleOption[] = [
  { code: 'en', nativeName: 'English' },
  { code: 'zh-Hans', nativeName: '简体中文' },
  { code: 'es', nativeName: 'Español' },
  { code: 'fr', nativeName: 'Français' },
  { code: 'hi', nativeName: 'हिन्दी' },
  { code: 'pt', nativeName: 'Português' },
  { code: 'de', nativeName: 'Deutsch' },
  { code: 'ja', nativeName: '日本語' },
];

const LOCALE_MESSAGES: Record<LocaleCode, PartialMessages> = {
  en,
  'zh-Hans': zhHans,
  es,
  fr,
  hi,
  pt,
  de,
  ja,
};

export function isLocaleCode(value: string): value is LocaleCode {
  return value in LOCALE_MESSAGES;
}

export function normalizeLocalePreference(value: string | null | undefined): LocalePreference {
  if (!value || value === 'system') return 'system';
  return isLocaleCode(value) ? value : 'system';
}

function readNavigatorLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return [];
  if (navigator.languages?.length) return [...navigator.languages];
  return navigator.language ? [navigator.language] : [];
}

export function resolveSystemLocale(languages?: readonly string[] | null): LocaleCode {
  const candidates = languages ?? readNavigatorLanguages();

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
    if (tag === 'es' || tag.startsWith('es-')) return 'es';
    if (tag === 'fr' || tag.startsWith('fr-')) return 'fr';
    if (tag === 'hi' || tag.startsWith('hi-')) return 'hi';
    if (tag === 'pt' || tag.startsWith('pt-')) return 'pt';
    if (tag === 'de' || tag.startsWith('de-')) return 'de';
    if (tag === 'ja' || tag.startsWith('ja-')) return 'ja';
    if (tag === 'en' || tag.startsWith('en-')) return 'en';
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

export function translateWithLang(
  locale: LocaleCode,
  key: MessageKey,
  params?: MessageParams,
  overrides?: Partial<Record<LocaleCode, PartialMessages>>,
): TranslatedText {
  const table = overrides?.[locale] ?? LOCALE_MESSAGES[locale];
  const localTemplate = table?.[key];
  const usedEnglishFallback = locale !== 'en' && localTemplate === undefined;
  const text = formatMessage(localTemplate ?? en[key], params);
  return usedEnglishFallback ? { text, lang: 'en' } : { text };
}

export function translate(
  locale: LocaleCode,
  key: MessageKey,
  params?: MessageParams,
  overrides?: Partial<Record<LocaleCode, PartialMessages>>,
): string {
  return translateWithLang(locale, key, params, overrides).text;
}

export function mergeSegments(segments: readonly TranslatedText[]): TranslatedText[] {
  const merged: TranslatedText[] = [];
  for (const segment of segments) {
    if (!segment.text) continue;
    const previous = merged[merged.length - 1];
    if (previous && previous.lang === segment.lang) {
      merged[merged.length - 1] =
        previous.lang === 'en'
          ? { text: previous.text + segment.text, lang: 'en' }
          : { text: previous.text + segment.text };
    } else {
      merged.push(
        segment.lang === 'en' ? { text: segment.text, lang: 'en' } : { text: segment.text },
      );
    }
  }
  return merged;
}

export function interpolateSegments(
  locale: LocaleCode,
  key: MessageKey,
  params?: SegmentParams,
  overrides?: Partial<Record<LocaleCode, PartialMessages>>,
): TranslatedText[] {
  const table = overrides?.[locale] ?? LOCALE_MESSAGES[locale];
  const localTemplate = table?.[key];
  const templateLang: 'en' | undefined =
    locale !== 'en' && localTemplate === undefined ? 'en' : undefined;
  const template = localTemplate ?? en[key];
  if (!params) {
    return mergeSegments([
      templateLang ? { text: template, lang: templateLang } : { text: template },
    ]);
  }

  const raw: TranslatedText[] = [];
  let lastIndex = 0;
  for (const match of template.matchAll(/\{(\w+)\}/g)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      const slice = template.slice(lastIndex, index);
      raw.push(templateLang ? { text: slice, lang: templateLang } : { text: slice });
    }
    const name = match[1]!;
    const value = params[name];
    if (value === undefined) {
      raw.push(templateLang ? { text: match[0], lang: templateLang } : { text: match[0] });
    } else if (Array.isArray(value)) {
      raw.push(...value);
    } else if (typeof value === 'object') {
      raw.push(value as TranslatedText);
    } else {
      raw.push(
        templateLang ? { text: String(value), lang: templateLang } : { text: String(value) },
      );
    }
    lastIndex = index + match[0].length;
  }
  if (lastIndex < template.length) {
    const tail = template.slice(lastIndex);
    raw.push(templateLang ? { text: tail, lang: templateLang } : { text: tail });
  }
  return mergeSegments(raw);
}

let localePreference = $state<LocalePreference>('system');
let systemLanguages = $state<readonly string[]>(readNavigatorLanguages());
const resolvedLocale = $derived<LocaleCode>(resolveLocale(localePreference, systemLanguages));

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

export function refreshSystemLocale(): LocaleCode {
  systemLanguages = readNavigatorLanguages();
  const resolved = resolveLocale(localePreference, systemLanguages);
  syncDocumentLang(resolved);
  return resolved;
}

export function setLocalePreference(next: LocalePreference): LocaleCode {
  localePreference = normalizeLocalePreference(next);
  if (localePreference === 'system') {
    systemLanguages = readNavigatorLanguages();
  }
  const resolved = resolveLocale(localePreference, systemLanguages);
  syncDocumentLang(resolved);
  return resolved;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('languagechange', () => {
    refreshSystemLocale();
  });
}

export function initLocale(savedPreference?: string | null): LocaleCode {
  return setLocalePreference(normalizeLocalePreference(savedPreference));
}

export function t(key: MessageKey, params?: MessageParams): string {
  return translate(resolvedLocale, key, params);
}

export function tWithLang(key: MessageKey, params?: MessageParams): TranslatedText {
  return translateWithLang(resolvedLocale, key, params);
}

export function tSegments(key: MessageKey, params?: SegmentParams): TranslatedText[] {
  return interpolateSegments(resolvedLocale, key, params);
}

export type { MessageKey, Messages, PartialMessages } from './en';
