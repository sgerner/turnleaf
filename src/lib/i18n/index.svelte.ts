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

const BOOT_THEME_STORAGE_KEY = 'turnleaf_boot_theme_v1';

function isNonEnglishLocaleCode(value: string): value is NonEnglishLocaleCode {
  return typeof value === 'string' && Object.hasOwn(LOCALE_LOADERS, value);
}

export function isLocaleCode(value: string): value is LocaleCode {
  return value === 'en' || isNonEnglishLocaleCode(value);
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

function getSafeLocalStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readBootLocaleCache(): LocalePreference | null {
  const storage = getSafeLocalStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(BOOT_LOCALE_STORAGE_KEY);
    if (raw) {
      return raw === 'system' || isLocaleCode(raw) ? raw : null;
    }
  } catch {
    return null;
  }
  try {
    const rawTheme = storage.getItem(BOOT_THEME_STORAGE_KEY);
    if (!rawTheme) return null;
    const parsed: unknown = JSON.parse(rawTheme);
    if (!parsed || typeof parsed !== 'object') return null;
    const candidate = Object.hasOwn(parsed, 'uiLocale')
      ? (parsed as { uiLocale?: unknown }).uiLocale
      : undefined;
    return typeof candidate === 'string' && isLocaleCode(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

export function writeBootLocaleCache(preference: string | null | undefined): void {
  const storage = getSafeLocalStorage();
  if (!storage) return;
  const normalized = normalizeLocalePreference(preference);
  try {
    storage.setItem(BOOT_LOCALE_STORAGE_KEY, normalized);
  } catch {
    // Boot cache is an optional startup optimization and must not block persistence.
  }
}

export function clearBootLocaleCache(): void {
  const storage = getSafeLocalStorage();
  if (!storage) return;
  try {
    storage.removeItem(BOOT_LOCALE_STORAGE_KEY);
    const rawTheme = storage.getItem(BOOT_THEME_STORAGE_KEY);
    if (rawTheme) {
      const parsed: unknown = JSON.parse(rawTheme);
      if (parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'uiLocale')) {
        const rest = { ...(parsed as Record<string, unknown>) };
        delete rest.uiLocale;
        storage.setItem(BOOT_THEME_STORAGE_KEY, JSON.stringify(rest));
      }
    }
  } catch {
    // Ignore storage cleanup failures in restricted environments.
  }
}

let localePreference = $state<LocalePreference>('system');
let activeLocale = $state<LocaleCode>('en');
let localeSwitchSequence = 0;
let pendingExplicitSwitches = 0;

export function syncDocumentLang(locale: LocaleCode = activeLocale): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
  }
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
  pendingExplicitSwitches += 1;

  let loaded: boolean;
  try {
    loaded = await loader(requestedLocale);
  } catch {
    loaded = false;
  } finally {
    pendingExplicitSwitches -= 1;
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
  pendingExplicitSwitches += 1;

  let nextPreference: LocalePreference = 'en';
  let resolvedLocale: LocaleCode = 'en';
  try {
    if (await loader(requestedLocale)) {
      nextPreference = normalized;
      resolvedLocale = requestedLocale;
    }
  } catch {
    // Fall back to statically bundled English when a boot locale chunk fails.
  } finally {
    pendingExplicitSwitches -= 1;
  }

  if (requestId !== localeSwitchSequence) {
    return activeLocale;
  }

  if (
    savedPreference === 'system' ||
    (typeof savedPreference === 'string' && isLocaleCode(savedPreference))
  ) {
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
  pendingExplicitSwitches += 1;

  let nextPreference: LocalePreference = 'en';
  let resolvedLocale: LocaleCode = 'en';
  try {
    if (await loader(requestedLocale)) {
      nextPreference = cachedPreference;
      resolvedLocale = requestedLocale;
    }
  } catch {
    // Fall back to statically bundled English when a boot locale chunk fails.
  } finally {
    pendingExplicitSwitches -= 1;
  }

  if (requestId !== localeSwitchSequence) {
    return activeLocale;
  }

  localePreference = nextPreference;
  activeLocale = resolvedLocale;
  syncDocumentLang(resolvedLocale);
  return resolvedLocale;
}

export async function refreshSystemLocale(
  loader: (locale: LocaleCode) => Promise<boolean> = loadLocale,
): Promise<LocaleCode> {
  if (localePreference !== 'system' || pendingExplicitSwitches > 0) {
    return activeLocale;
  }
  const requestedLocale = resolveSystemLocale();
  if (requestedLocale === activeLocale) {
    syncDocumentLang(activeLocale);
    return activeLocale;
  }
  if (
    loader === loadLocale &&
    (requestedLocale === 'en' || Boolean(LOCALE_MESSAGES[requestedLocale]))
  ) {
    activeLocale = requestedLocale;
    syncDocumentLang(requestedLocale);
    return requestedLocale;
  }
  const requestId = ++localeSwitchSequence;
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
  const onSystemLocaleSignal = () => {
    void refreshSystemLocale();
  };
  window.addEventListener('languagechange', onSystemLocaleSignal);
  window.addEventListener('focus', onSystemLocaleSignal);
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void refreshSystemLocale();
    });
  }
}

export function t(key: MessageKey, params?: MessageParams): string {
  return translate(activeLocale, key, params);
}

export function tWithLang(key: MessageKey, params?: MessageParams): TranslatedText {
  return translateWithLang(activeLocale, key, params);
}

export function tSegments(key: MessageKey, params?: SegmentParams): TranslatedText[] {
  return interpolateSegments(activeLocale, key, params);
}

export function translateDescriptor(descriptor: MessageDescriptor): string {
  return t(descriptor.key, descriptor.params);
}

export type { MessageKey, Messages, PartialMessages } from './en';
