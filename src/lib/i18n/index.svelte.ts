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

export interface MessageDescriptor {
  readonly key: MessageKey;
  readonly params?: MessageParams | undefined;
}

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
  return typeof value === 'string' && Object.hasOwn(LOCALE_MESSAGES, value);
}

export function isMessageKey(value: unknown): value is MessageKey {
  return typeof value === 'string' && Object.hasOwn(en, value);
}

export function hasMessageDescriptor(
  value: unknown,
): value is { readonly descriptor: MessageDescriptor } {
  if (!value || typeof value !== 'object' || !('descriptor' in value)) return false;
  const candidate = (value as { descriptor?: unknown }).descriptor;
  if (!candidate || typeof candidate !== 'object' || !Object.hasOwn(candidate, 'key')) return false;
  return isMessageKey((candidate as { key?: unknown }).key);
}

export function normalizeLocalePreference(value: string | null | undefined): LocalePreference {
  if (typeof value !== 'string' || !value || value === 'system') return 'system';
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
    const value = Object.hasOwn(params, name) ? params[name] : undefined;
    return value === undefined ? match : String(value);
  });
}

export function translateWithLang(
  locale: LocaleCode,
  key: MessageKey,
  params?: MessageParams,
  overrides?: Partial<Record<LocaleCode, PartialMessages>>,
): TranslatedText {
  const safeLocale: LocaleCode = isLocaleCode(locale) ? locale : 'en';
  const table =
    overrides && Object.hasOwn(overrides, safeLocale)
      ? overrides[safeLocale]
      : LOCALE_MESSAGES[safeLocale];
  const localTemplate = table && Object.hasOwn(table, key) ? table[key] : undefined;
  const fallbackTemplate = Object.hasOwn(en, key) ? en[key] : key;
  const usedEnglishFallback = safeLocale !== 'en' && localTemplate === undefined;
  const text = formatMessage(localTemplate ?? fallbackTemplate, params);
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
  const safeLocale: LocaleCode = isLocaleCode(locale) ? locale : 'en';
  const table =
    overrides && Object.hasOwn(overrides, safeLocale)
      ? overrides[safeLocale]
      : LOCALE_MESSAGES[safeLocale];
  const localTemplate = table && Object.hasOwn(table, key) ? table[key] : undefined;
  const fallbackTemplate = Object.hasOwn(en, key) ? en[key] : key;
  const templateLang: 'en' | undefined =
    safeLocale !== 'en' && localTemplate === undefined ? 'en' : undefined;
  const template = localTemplate ?? fallbackTemplate;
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
    const value = Object.hasOwn(params, name) ? params[name] : undefined;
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

function sameLanguageList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function refreshSystemLocale(): LocaleCode {
  const nextLanguages = readNavigatorLanguages();
  if (!sameLanguageList(systemLanguages, nextLanguages)) {
    systemLanguages = nextLanguages;
  }
  const resolved = resolveLocale(localePreference, nextLanguages);
  if (localePreference === 'system') {
    syncDocumentLang(resolved);
  }
  return resolved;
}

export function setLocalePreference(next: LocalePreference): LocaleCode {
  localePreference = normalizeLocalePreference(next);
  if (localePreference === 'system') {
    const nextLanguages = readNavigatorLanguages();
    if (!sameLanguageList(systemLanguages, nextLanguages)) {
      systemLanguages = nextLanguages;
    }
  }
  const resolved = resolveLocale(localePreference, systemLanguages);
  syncDocumentLang(resolved);
  return resolved;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  const onSystemLocaleSignal = () => {
    refreshSystemLocale();
  };
  window.addEventListener('languagechange', onSystemLocaleSignal);
  window.addEventListener('focus', onSystemLocaleSignal);
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') refreshSystemLocale();
    });
  }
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

export function translateDescriptor(descriptor: MessageDescriptor): string {
  return t(descriptor.key, descriptor.params);
}

export type { MessageKey, Messages, PartialMessages } from './en';
