import { SvelteDate } from 'svelte/reactivity';
import { en, type MessageKey, type PartialMessages } from './en';

export const LOCALE_PREFERENCE_KEY = 'uiLocale';
export const BOOT_LOCALE_STORAGE_KEY = 'turnleaf_boot_locale_v1';

export type LocaleCode = 'en' | 'zh-Hans' | 'es' | 'fr' | 'hi' | 'pt' | 'de' | 'ja';
export type NonEnglishLocaleCode = Exclude<LocaleCode, 'en'>;
export type LocalePreference = 'system' | LocaleCode;
export type MessageParams = Record<string, string | number>;
export type LocaleLoader = () => Promise<PartialMessages>;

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

export async function loadLocale(
  locale: string,
  loaders: Readonly<Partial<Record<NonEnglishLocaleCode, LocaleLoader>>> = LOCALE_LOADERS,
): Promise<boolean> {
  if (locale === 'en') return true;
  if (!isNonEnglishLocaleCode(locale)) return false;
  if (loaders === LOCALE_LOADERS && LOCALE_MESSAGES[locale]) return true;

  let pending = inflightLocaleLoads[locale];
  if (!pending) {
    const load = loaders[locale];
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

export function readBootLocaleCache(): LocalePreference | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(BOOT_LOCALE_STORAGE_KEY);
    if (!raw) return null;
    return raw === 'system' || isLocaleCode(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function writeBootLocaleCache(preference: string | null | undefined): void {
  if (typeof window === 'undefined') return;
  const normalized = normalizeLocalePreference(preference);
  try {
    window.localStorage.setItem(BOOT_LOCALE_STORAGE_KEY, normalized);
  } catch {
    // Boot cache is an optional startup optimization and must not block persistence.
  }
}

export function clearBootLocaleCache(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(BOOT_LOCALE_STORAGE_KEY);
  } catch {
    // Ignore storage cleanup failures in restricted environments.
  }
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
  if (
    loader === loadLocale &&
    (requestedLocale === 'en' || Boolean(LOCALE_MESSAGES[requestedLocale]))
  ) {
    activeLocale = requestedLocale;
    syncDocumentLang(requestedLocale);
    return requestedLocale;
  }

  let loaded: boolean;
  try {
    loaded = await loader(requestedLocale);
  } catch {
    loaded = false;
  }

  if (!loaded || requestId !== localeSwitchSequence || localePreference !== 'system') {
    return activeLocale;
  }

  activeLocale = requestedLocale;
  syncDocumentLang(requestedLocale);
  return requestedLocale;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('languagechange', () => {
    void refreshSystemLocale();
  });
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

export function t(key: MessageKey, params?: MessageParams): string {
  return translate(activeLocale, key, params);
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
