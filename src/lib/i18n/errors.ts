import { EpubValidationError, type EpubValidationErrorCode } from '../downloads/epub-validation';
import { KavitaError, type KavitaErrorCode } from '../kavita/redirects';
import { ServerUrlError, type ServerUrlErrorCode } from '../kavita/url';
import {
  getResolvedLocale,
  hasMessageDescriptor,
  translate,
  translateWithLang,
  type LocaleCode,
  type MessageDescriptor,
  type MessageKey,
  type MessageParams,
  type PartialMessages,
  type TranslatedText,
} from './index.svelte';

export class LocalizedUiError extends Error {
  readonly descriptor: MessageDescriptor;

  constructor(
    readonly key: MessageKey,
    readonly params?: MessageParams | undefined,
    options?: ErrorOptions,
  ) {
    super(translate('en', key, params), options);
    this.name = 'LocalizedUiError';
    this.descriptor = params ? { key, params } : { key };
  }
}

const SERVER_URL_ERROR_KEYS: Record<ServerUrlErrorCode, MessageKey> = {
  empty: 'error.serverUrl.empty',
  'invalid-url': 'error.serverUrl.invalidUrl',
  'invalid-protocol': 'error.serverUrl.invalidProtocol',
  'forbidden-parts': 'error.serverUrl.forbiddenParts',
};

const KAVITA_ERROR_KEYS: Record<KavitaErrorCode, MessageKey> = {
  timeout: 'error.kavita.timeout',
  offline: 'error.kavita.offline',
  'no-network': 'error.kavita.noNetwork',
  unreachable: 'error.kavita.unreachable',
  'auth-rejected': 'error.kavita.authRejected',
  'http-status': 'error.kavita.httpStatus',
  'invalid-payload': 'error.kavita.invalidPayload',
  'malformed-json': 'error.kavita.malformedJson',
  'invalid-progress': 'error.kavita.invalidProgress',
  'incomplete-series-page': 'error.kavita.incompleteSeriesPage',
  'oversized-series-page': 'error.kavita.oversizedSeriesPage',
  'repeated-series-page': 'error.kavita.repeatedSeriesPage',
  'too-many-series': 'error.kavita.tooManySeries',
  'too-many-series-pages': 'error.kavita.tooManySeriesPages',
  'redirect-https-to-http': 'error.kavita.redirectHttpsToHttp',
  'redirect-http-to-https': 'error.kavita.redirectHttpToHttps',
  'redirect-different-server': 'error.kavita.redirectDifferentServer',
  'redirect-opaque': 'error.kavita.redirectOpaque',
  'redirect-unsupported': 'error.kavita.redirectUnsupported',
  'redirect-missing-location': 'error.kavita.redirectMissingLocation',
  'redirect-invalid-location': 'error.kavita.redirectInvalidLocation',
  'redirect-method-change': 'error.kavita.redirectMethodChange',
  'redirect-too-many': 'error.kavita.redirectTooMany',
  'redirect-loop': 'error.kavita.redirectLoop',
};

const EPUB_ERROR_KEYS: Record<EpubValidationErrorCode, MessageKey> = {
  'empty-or-too-small': 'error.epub.emptyOrTooSmall',
  'too-large': 'error.epub.tooLarge',
  'expanded-too-large': 'error.epub.expandedTooLarge',
  truncated: 'error.epub.truncated',
  'not-epub': 'error.epub.notEpub',
  'unsupported-or-encrypted': 'error.epub.unsupportedOrEncrypted',
  'unsafe-path': 'error.epub.unsafePath',
  'missing-container': 'error.epub.missingContainer',
  'corrupted-archive': 'error.epub.corruptedArchive',
};

const CANONICAL_KAVITA_MESSAGES: ReadonlyMap<string, KavitaErrorCode> = new Map([
  ['Kavita did not respond in time.', 'timeout'],
  ['Kavita could not be reached while offline.', 'offline'],
  ['No network connection.', 'no-network'],
  ['Kavita could not be reached. Check the address and network.', 'unreachable'],
  ['Kavita rejected this auth key.', 'auth-rejected'],
  ['Kavita returned an invalid reading progress response.', 'invalid-progress'],
  ['Kavita returned an incomplete series page.', 'incomplete-series-page'],
  ['Kavita returned an oversized series page.', 'oversized-series-page'],
  ['Kavita returned a repeated series page.', 'repeated-series-page'],
  ['Kavita returned too many series.', 'too-many-series'],
  ['Kavita returned too many series pages.', 'too-many-series-pages'],
  [
    'Kavita redirected from HTTPS to insecure HTTP. Check the server’s proxy configuration.',
    'redirect-https-to-http',
  ],
  [
    'Kavita redirected from HTTP to HTTPS. Update the saved address to its final HTTPS address.',
    'redirect-http-to-https',
  ],
  [
    'Kavita redirected to a different server. Update the saved address to its final address.',
    'redirect-different-server',
  ],
  [
    'Kavita redirected, but the browser could not safely verify the destination. Update the saved address to Kavita’s final address.',
    'redirect-opaque',
  ],
  [
    'Kavita returned a redirect type Turnleaf cannot follow. Update the saved address to the final API address.',
    'redirect-unsupported',
  ],
  ['Kavita redirected without a destination address.', 'redirect-missing-location'],
  ['Kavita returned an invalid redirect address.', 'redirect-invalid-location'],
  [
    'Kavita redirected a POST request with a status that changes its method. Update the saved address to the final API address.',
    'redirect-method-change',
  ],
  ['Kavita redirected too many times. Check the saved server address.', 'redirect-too-many'],
  ['Kavita redirected in a loop. Check the saved server address.', 'redirect-loop'],
]);

const CANONICAL_TRANSFER_MESSAGES: ReadonlyMap<string, MessageKey> = new Map([
  ['Invalid Kavita download address.', 'error.kavita.invalidDownloadAddress'],
  ['Invalid Kavita server origin.', 'error.kavita.invalidServerOrigin'],
]);

const CANONICAL_EPUB_MESSAGES: ReadonlyMap<string, EpubValidationErrorCode> = new Map([
  ['The downloaded EPUB is empty or too small.', 'empty-or-too-small'],
  ['The downloaded EPUB is too large.', 'too-large'],
  ['The EPUB container entry is too large.', 'too-large'],
  ['The EPUB expands beyond the supported size.', 'expanded-too-large'],
  ['The downloaded EPUB is truncated.', 'truncated'],
  ['The EPUB ZIP end record is truncated.', 'truncated'],
  ['The EPUB central directory is truncated.', 'truncated'],
  ['The EPUB central directory entry is truncated.', 'truncated'],
  ['The EPUB contains a truncated file entry.', 'truncated'],
  ['The EPUB mimetype entry is truncated.', 'truncated'],
  ['The EPUB container local header is truncated.', 'truncated'],
  ['The EPUB container entry is truncated.', 'truncated'],
  ['The EPUB ZIP64 extra field is truncated.', 'truncated'],
  ['The EPUB ZIP64 end record is truncated.', 'truncated'],
  ['The downloaded file is not an EPUB container.', 'not-epub'],
  ['Kavita did not return an EPUB file.', 'not-epub'],
  ['The EPUB uses an unsupported ZIP layout.', 'unsupported-or-encrypted'],
  ['The EPUB uses an unsupported or encrypted ZIP entry.', 'unsupported-or-encrypted'],
  ['The EPUB container entry is encrypted.', 'unsupported-or-encrypted'],
  ['The EPUB ZIP64 value exceeds supported bounds.', 'unsupported-or-encrypted'],
  ['The EPUB contains an invalid filename encoding.', 'unsafe-path'],
  ['The EPUB contains an unsafe archive path.', 'unsafe-path'],
  ['The EPUB contains a malformed archive path.', 'unsafe-path'],
  ['The EPUB contains a path traversal entry.', 'unsafe-path'],
  ['The EPUB contains an invalid archive path.', 'unsafe-path'],
  ['The EPUB package path is invalid.', 'unsafe-path'],
  ['The EPUB must begin with an uncompressed mimetype entry.', 'missing-container'],
  ['The EPUB is missing its required container files.', 'missing-container'],
  ['The EPUB container.xml document is missing its rootfile.', 'missing-container'],
  ['The EPUB central directory is malformed.', 'corrupted-archive'],
  ['The EPUB contains duplicate archive paths.', 'corrupted-archive'],
  ['The EPUB contains overlapping local file headers.', 'corrupted-archive'],
  ['The EPUB contains an out-of-bounds local file header.', 'corrupted-archive'],
  ['The EPUB central directory contains trailing data.', 'corrupted-archive'],
  ['The EPUB local file header is malformed.', 'corrupted-archive'],
  ['The EPUB mimetype local header is malformed.', 'corrupted-archive'],
  ['The EPUB container.xml encoding is invalid.', 'corrupted-archive'],
  ['The EPUB container.xml document is malformed.', 'corrupted-archive'],
  ['The EPUB container local header is malformed.', 'corrupted-archive'],
  ['The EPUB container entry is malformed.', 'corrupted-archive'],
  ['The EPUB ZIP end record is missing.', 'corrupted-archive'],
  ['The EPUB ZIP central directory is invalid.', 'corrupted-archive'],
  ['The EPUB container.xml entry is invalid.', 'corrupted-archive'],
  ['The EPUB ZIP64 extra field is malformed.', 'corrupted-archive'],
  ['The EPUB ZIP64 end record is missing.', 'corrupted-archive'],
  ['The EPUB ZIP64 end record is invalid.', 'corrupted-archive'],
]);

function inferKavitaCodeFromMessage(
  message: string,
): { code: KavitaErrorCode; params?: MessageParams } | null {
  const direct = CANONICAL_KAVITA_MESSAGES.get(message);
  if (direct) return { code: direct };

  const httpMatch = /^Kavita returned an error \((\d+)\)\.$/.exec(message);
  if (httpMatch) {
    return { code: 'http-status', params: { status: Number(httpMatch[1]) } };
  }

  const jsonMatch = /^Kavita returned malformed JSON at (.+)\.$/.exec(message);
  if (jsonMatch?.[1]) {
    return { code: 'malformed-json', params: { endpoint: jsonMatch[1] } };
  }

  const payloadMatch = /^Kavita response at (.+?) could not be read(?:: .+)?\.?$/.exec(message);
  if (payloadMatch?.[1]) {
    return { code: 'invalid-payload', params: { target: payloadMatch[1] } };
  }

  return null;
}

function unmappedEnglishFallback(text: string, locale: LocaleCode): TranslatedText {
  return locale === 'en' ? { text } : { text, lang: 'en' };
}

export function localizeError(
  error: unknown,
  fallbackKey: MessageKey,
  locale: LocaleCode = getResolvedLocale(),
  overrides?: Partial<Record<LocaleCode, PartialMessages>>,
): TranslatedText {
  if (error instanceof LocalizedUiError) {
    return translateWithLang(locale, error.key, error.params, overrides);
  }

  if (hasMessageDescriptor(error)) {
    return translateWithLang(locale, error.descriptor.key, error.descriptor.params, overrides);
  }

  if (error instanceof ServerUrlError) {
    if (Object.hasOwn(SERVER_URL_ERROR_KEYS, error.code)) {
      return translateWithLang(locale, SERVER_URL_ERROR_KEYS[error.code], undefined, overrides);
    }
    return unmappedEnglishFallback(error.message, locale);
  }

  if (error instanceof KavitaError) {
    if (error.code && Object.hasOwn(KAVITA_ERROR_KEYS, error.code)) {
      return translateWithLang(locale, KAVITA_ERROR_KEYS[error.code], error.params, overrides);
    }
    const inferred = inferKavitaCodeFromMessage(error.message);
    if (inferred) {
      return translateWithLang(
        locale,
        KAVITA_ERROR_KEYS[inferred.code],
        inferred.params,
        overrides,
      );
    }
    return unmappedEnglishFallback(error.message, locale);
  }

  if (error instanceof EpubValidationError) {
    const inferredCode = CANONICAL_EPUB_MESSAGES.get(error.message);
    if (inferredCode) {
      return translateWithLang(locale, EPUB_ERROR_KEYS[inferredCode], undefined, overrides);
    }
    if (error.code !== 'corrupted-archive' && Object.hasOwn(EPUB_ERROR_KEYS, error.code)) {
      return translateWithLang(locale, EPUB_ERROR_KEYS[error.code], undefined, overrides);
    }
    return unmappedEnglishFallback(error.message, locale);
  }

  if (error instanceof Error) {
    const transferKey = CANONICAL_TRANSFER_MESSAGES.get(error.message);
    if (transferKey) {
      return translateWithLang(locale, transferKey, undefined, overrides);
    }
    return unmappedEnglishFallback(error.message, locale);
  }

  return translateWithLang(locale, fallbackKey, undefined, overrides);
}

export function formatSyncFailureMessage(
  error: unknown,
  locale: LocaleCode = getResolvedLocale(),
): string {
  if (
    error instanceof KavitaError ||
    error instanceof ServerUrlError ||
    error instanceof LocalizedUiError ||
    hasMessageDescriptor(error)
  ) {
    return localizeError(error, 'sync.error.failed', locale).text;
  }
  if (error instanceof Error) {
    const transferKey = CANONICAL_TRANSFER_MESSAGES.get(error.message);
    if (transferKey) return translate(locale, transferKey);
    return error.message;
  }
  return translate(locale, 'sync.error.failed');
}

function isKnownLocalizedSyncString(raw: string, locale: LocaleCode): boolean {
  if (raw === translate(locale, 'sync.error.failed')) return true;
  for (const key of Object.values(KAVITA_ERROR_KEYS)) {
    const template = translate(locale, key);
    if (raw === template) return true;
    if (template.includes('{')) {
      const pattern = new RegExp(
        `^${template.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\{\w+\\\}/g, '.+')}$`,
      );
      if (pattern.test(raw)) return true;
    }
  }
  return false;
}

export function localizeStoredSyncError(
  rawError: string,
  locale: LocaleCode = getResolvedLocale(),
  overrides?: Partial<Record<LocaleCode, PartialMessages>>,
): TranslatedText {
  if (rawError === 'Sync failed') {
    return translateWithLang(locale, 'sync.error.failed', undefined, overrides);
  }
  const inferred = inferKavitaCodeFromMessage(rawError);
  if (inferred) {
    return translateWithLang(locale, KAVITA_ERROR_KEYS[inferred.code], inferred.params, overrides);
  }
  const transferKey = CANONICAL_TRANSFER_MESSAGES.get(rawError);
  if (transferKey) {
    return translateWithLang(locale, transferKey, undefined, overrides);
  }
  if (locale === 'en' || isKnownLocalizedSyncString(rawError, locale)) {
    return { text: rawError };
  }
  return { text: rawError, lang: 'en' };
}
