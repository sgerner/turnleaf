import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { en, type MessageKey, type PartialMessages } from './en';

export const LOCALE_PREFERENCE_KEY = 'uiLocale';
export const BOOT_LOCALE_STORAGE_KEY = 'turnleaf_boot_locale_v1';

export type LocaleCode = 'en' | 'zh-Hans' | 'es' | 'fr' | 'hi' | 'pt' | 'de' | 'ja';
export type NonEnglishLocaleCode = Exclude<LocaleCode, 'en'>;
export type LocalePreference = 'system' | LocaleCode;
export type MessageParams = Record<string, string | number>;
export type LocaleLoader = () => Promise<PartialMessages>;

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

export const LOCALE_LOADERS: Readonly<Record<NonEnglishLocaleCode, LocaleLoader>> = {
  'zh-Hans': () => import('./zh-Hans').then((module) => module.zhHans),
  es: () => import('./es').then((module) => module.es),
  fr: () => import('./fr').then((module) => module.fr),
  hi: () => import('./hi').then((module) => module.hi),
  pt: () => import('./pt').then((module) => module.pt),
  de: () => import('./de').then((module) => module.de),
  ja: () => import('./ja').then((module) => module.ja),
};

const LOCALE_MESSAGES: Partial<Record<LocaleCode, PartialMessages>> = {
  en,
};
const inflightLocaleLoads: Partial<Record<NonEnglishLocaleCode, Promise<PartialMessages>>> = {};

function isNonEnglishLocaleCode(value: string): value is NonEnglishLocaleCode {
  return Object.hasOwn(LOCALE_LOADERS, value);
}

export function isLocaleCode(value: string): value is LocaleCode {
  return value === 'en' || isNonEnglishLocaleCode(value);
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

export async function loadLocale(
  locale: string,
  loaders: Readonly<Partial<Record<NonEnglishLocaleCode, LocaleLoader>>> = LOCALE_LOADERS,
): Promise<boolean> {
  if (locale === 'en') return true;
  if (!isNonEnglishLocaleCode(locale)) return false;
  if (
    loaders === LOCALE_LOADERS &&
    Object.hasOwn(LOCALE_MESSAGES, locale) &&
    LOCALE_MESSAGES[locale]
  ) {
    return true;
  }

  let pending = inflightLocaleLoads[locale];
  if (!pending) {
    const load = Object.hasOwn(loaders, locale) ? loaders[locale] : undefined;
    if (!load) return false;
    pending = load()
      .then((messages) => {
        LOCALE_MESSAGES[locale] = messages;
        return messages;
      })
      .finally(() => {
        if (inflightLocaleLoads[locale] === pending) {
          delete inflightLocaleLoads[locale];
        }
      });
    inflightLocaleLoads[locale] = pending;
  }

  await pending;
  return true;
}

let localePreference = $state<LocalePreference>('system');
let activeLocale = $state<LocaleCode>('en');
let localeSwitchSequence = 0;

export function syncDocumentLang(locale: LocaleCode = activeLocale): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
  }
}

export async function refreshSystemLocale(
  loader: (locale: LocaleCode) => Promise<boolean> = loadLocale,
): Promise<LocaleCode> {
  if (localePreference !== 'system') {
    return activeLocale;
  }

  const requestedLocale = resolveLocale('system');
  const requestId = ++localeSwitchSequence;
  let resolvedLocale: LocaleCode = 'en';
  try {
    if (await loader(requestedLocale)) {
      resolvedLocale = requestedLocale;
    }
  } catch {
    // Fall back to statically bundled English when a system locale chunk fails.
  }

  if (requestId !== localeSwitchSequence || localePreference !== 'system') {
    return activeLocale;
  }

  activeLocale = resolvedLocale;
  syncDocumentLang(resolvedLocale);
  return resolvedLocale;
}

export function getLocalePreference(): LocalePreference {
  return localePreference;
}

export function getResolvedLocale(): LocaleCode {
  return activeLocale;
}

export async function setLocalePreference(
  next: LocalePreference,
  loader: (locale: LocaleCode) => Promise<boolean> = loadLocale,
): Promise<boolean> {
  const normalized = normalizeLocalePreference(next);
  const requestedLocale = resolveLocale(normalized);
  const requestId = ++localeSwitchSequence;

  let loaded: boolean;
  try {
    loaded = await loader(requestedLocale);
  } catch {
    loaded = false;
  }

  if (!loaded || requestId !== localeSwitchSequence) {
    return false;
  }

  localePreference = normalized;
  activeLocale = requestedLocale;
  writeBootLocaleCache(normalized);
  syncDocumentLang(requestedLocale);
  return true;
}

export async function initLocale(
  savedPreference?: string | null,
  loader: (locale: LocaleCode) => Promise<boolean> = loadLocale,
): Promise<LocaleCode> {
  const normalized = normalizeLocalePreference(savedPreference);
  const requestedLocale = resolveLocale(normalized);
  const requestId = ++localeSwitchSequence;

  let nextPreference: LocalePreference = 'en';
  let resolvedLocale: LocaleCode = 'en';
  try {
    if (await loader(requestedLocale)) {
      nextPreference = normalized;
      resolvedLocale = requestedLocale;
    }
  } catch {
    // Fall back to statically bundled English when a boot locale chunk fails.
  }

  if (requestId !== localeSwitchSequence) {
    return activeLocale;
  }

  if (savedPreference) {
    writeBootLocaleCache(normalized);
  } else {
    clearBootLocaleCache();
  }

  localePreference = nextPreference;
  activeLocale = resolvedLocale;
  syncDocumentLang(resolvedLocale);
  return resolvedLocale;
}

export async function bootstrapBootLocale(
  loader: (locale: LocaleCode) => Promise<boolean> = loadLocale,
): Promise<LocaleCode> {
  const cachedPreference = readBootLocaleCache() ?? 'system';
  const requestedLocale = resolveLocale(cachedPreference);
  const requestId = ++localeSwitchSequence;

  let nextPreference: LocalePreference = 'en';
  let resolvedLocale: LocaleCode = 'en';
  try {
    if (await loader(requestedLocale)) {
      nextPreference = cachedPreference;
      resolvedLocale = requestedLocale;
    }
  } catch {
    // Fall back to statically bundled English when a boot locale chunk fails.
  }

  if (requestId !== localeSwitchSequence) {
    return activeLocale;
  }

  localePreference = nextPreference;
  activeLocale = resolvedLocale;
  syncDocumentLang(resolvedLocale);
  return resolvedLocale;
}

export const applyCachedBootLocale = bootstrapBootLocale;

export function t(key: MessageKey, params?: MessageParams): string {
  return translate(activeLocale, key, params);
}

let nativeAppResumeBound = false;

export async function bindNativeAppResumeLocaleListener(): Promise<void> {
  if (nativeAppResumeBound || typeof window === 'undefined') return;
  try {
    if (!Capacitor.isNativePlatform?.()) return;
    nativeAppResumeBound = true;
    await App.addListener('appStateChange', ({ isActive }) => {
      if (isActive) void refreshSystemLocale();
    });
  } catch {
    nativeAppResumeBound = false;
  }
}

if (typeof window !== 'undefined') {
  if (typeof window.addEventListener === 'function') {
    const onSystemLocaleSignal = () => {
      void refreshSystemLocale();
    };
    window.addEventListener('languagechange', onSystemLocaleSignal);
    window.addEventListener('focus', onSystemLocaleSignal);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void refreshSystemLocale();
    });
  }
  void bindNativeAppResumeLocaleListener();
}

export type { MessageKey, Messages, PartialMessages } from './en';
