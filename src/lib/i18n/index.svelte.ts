import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { de } from './de';
import { en, type MessageKey, type PartialMessages } from './en';
import { es } from './es';
import { fr } from './fr';
import { hi } from './hi';
import { ja } from './ja';
import { pt } from './pt';
import { zhHans } from './zh-Hans';

export const LOCALE_PREFERENCE_KEY = 'uiLocale';
export const BOOT_LOCALE_STORAGE_KEY = 'turnleaf_boot_locale_v1';

export type LocaleCode = 'en' | 'zh-Hans' | 'es' | 'fr' | 'hi' | 'pt' | 'de' | 'ja';
export type LocalePreference = 'system' | LocaleCode;
export type MessageParams = Record<string, string | number>;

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
  return Object.hasOwn(LOCALE_MESSAGES, value);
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

function getBootLocaleStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readBootLocaleCache(): LocalePreference | null {
  try {
    const storage = getBootLocaleStorage();
    if (!storage) return null;
    const raw = storage.getItem(BOOT_LOCALE_STORAGE_KEY);
    if (!raw) return null;
    if (raw === 'system' || isLocaleCode(raw)) return raw;
    return null;
  } catch {
    return null;
  }
}

export function writeBootLocaleCache(preference: string | null | undefined): void {
  try {
    const storage = getBootLocaleStorage();
    if (!storage) return;
    storage.setItem(BOOT_LOCALE_STORAGE_KEY, normalizeLocalePreference(preference));
  } catch {
    // Boot cache is an optional startup optimization and must not block persistence.
  }
}

export function clearBootLocaleCache(): void {
  try {
    const storage = getBootLocaleStorage();
    if (!storage) return;
    storage.removeItem(BOOT_LOCALE_STORAGE_KEY);
  } catch {
    // Ignore storage cleanup failures in restricted environments.
  }
}

export function mirrorBootLocalePreferences(preferences: ReadonlyMap<string, string>): void {
  if (!preferences.has(LOCALE_PREFERENCE_KEY)) return;
  writeBootLocaleCache(preferences.get(LOCALE_PREFERENCE_KEY));
}

export function formatMessage(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = Object.hasOwn(params, name) ? params[name] : undefined;
    return value === undefined ? match : String(value);
  });
}

export function translate(
  locale: LocaleCode,
  key: MessageKey,
  params?: MessageParams,
  overrides?: Partial<Record<LocaleCode, PartialMessages>>,
): string {
  const table =
    overrides && Object.hasOwn(overrides, locale)
      ? overrides[locale]
      : Object.hasOwn(LOCALE_MESSAGES, locale)
        ? LOCALE_MESSAGES[locale]
        : undefined;
  const template = table && Object.hasOwn(table, key) ? (table[key] ?? en[key]) : en[key];
  return formatMessage(template, params);
}

let systemLanguages = $state<readonly string[]>(readNavigatorLanguages());
let localePreference = $state<LocalePreference>(readBootLocaleCache() ?? 'system');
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

export function applyCachedBootLocale(): LocaleCode {
  return setLocalePreference(readBootLocaleCache() ?? 'system');
}

export function initLocale(savedPreference?: string | null): LocaleCode {
  return setLocalePreference(normalizeLocalePreference(savedPreference));
}

export function t(key: MessageKey, params?: MessageParams): string {
  return translate(resolvedLocale, key, params);
}

let nativeAppResumeBound = false;

export async function bindNativeAppResumeLocaleListener(): Promise<void> {
  if (nativeAppResumeBound || typeof window === 'undefined') return;
  try {
    if (!Capacitor.isNativePlatform?.()) return;
    nativeAppResumeBound = true;
    await App.addListener('appStateChange', ({ isActive }) => {
      if (isActive) refreshSystemLocale();
    });
  } catch {
    nativeAppResumeBound = false;
  }
}

if (typeof window !== 'undefined') {
  const onSystemLocaleSignal = () => {
    refreshSystemLocale();
  };
  window.addEventListener('languagechange', onSystemLocaleSignal);
  window.addEventListener('focus', onSystemLocaleSignal);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') refreshSystemLocale();
    });
  }
  void bindNativeAppResumeLocaleListener();
}

export type { MessageKey, Messages, PartialMessages } from './en';
