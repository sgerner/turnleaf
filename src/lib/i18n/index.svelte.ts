import { SvelteDate } from 'svelte/reactivity';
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

export function isMessageKey(value: unknown): value is MessageKey {
  return typeof value === 'string' && Object.hasOwn(en, value);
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

export class LocalizedUiError extends Error {
  readonly descriptor: MessageDescriptor;

  constructor(key: MessageKey, params?: MessageParams, options?: ErrorOptions) {
    super(translate('en', key, params), options);
    this.name = 'LocalizedUiError';
    this.descriptor = params ? { key, params } : { key };
  }
}

export function hasMessageDescriptor(
  value: unknown,
): value is { readonly descriptor: MessageDescriptor } {
  if (!value || typeof value !== 'object' || !('descriptor' in value)) return false;
  const candidate = (value as { descriptor?: unknown }).descriptor;
  if (!candidate || typeof candidate !== 'object') return false;
  return isMessageKey((candidate as { key?: unknown }).key);
}

let localePreference = $state<LocalePreference>('system');
let systemLanguages = $state<readonly string[]>(readNavigatorLanguages());
const resolvedLocale = $derived<LocaleCode>(resolveLocale(localePreference, systemLanguages));

export function syncDocumentLang(locale: LocaleCode = resolvedLocale): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
  }
}

export function refreshSystemLocale(): LocaleCode {
  systemLanguages = readNavigatorLanguages();
  const resolved = resolveLocale(localePreference, systemLanguages);
  if (localePreference === 'system') {
    syncDocumentLang(resolved);
  }
  return resolved;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('languagechange', () => {
    refreshSystemLocale();
  });
}

export function getLocalePreference(): LocalePreference {
  return localePreference;
}

export function getResolvedLocale(): LocaleCode {
  return resolvedLocale;
}

export function setLocalePreference(next: LocalePreference): LocaleCode {
  systemLanguages = readNavigatorLanguages();
  localePreference = normalizeLocalePreference(next);
  const resolved = resolveLocale(localePreference, systemLanguages);
  syncDocumentLang(resolved);
  return resolved;
}

export function initLocale(savedPreference?: string | null): LocaleCode {
  return setLocalePreference(normalizeLocalePreference(savedPreference));
}

export function t(key: MessageKey, params?: MessageParams): string {
  return translate(resolvedLocale, key, params);
}

export function translateDescriptor(descriptor: MessageDescriptor): string {
  return t(descriptor.key, descriptor.params);
}

export function formatLocalizedDateTime(value: string | number | Date): string {
  const date = value instanceof Date ? value : new SvelteDate(value);
  if (Number.isNaN(date.getTime())) {
    return typeof value === 'string' ? value : String(value);
  }
  return date.toLocaleString(getResolvedLocale());
}

export type { MessageKey, Messages, PartialMessages } from './en';
