import { EpubValidationError, type EpubValidationErrorCode } from '../downloads/epub-validation';
import { KavitaError, type KavitaErrorCode, type KavitaErrorParams } from '../kavita/redirects';
import { ServerUrlError, type ServerUrlErrorCode } from '../kavita/url';
import { en, type MessageKey } from './en';
import { t, type MessageParams } from './index.svelte';

const SERVER_URL_ERROR_KEYS: Record<ServerUrlErrorCode, MessageKey> = {
  empty: 'errors.serverUrl.empty',
  invalid: 'errors.serverUrl.invalid',
  protocol: 'errors.serverUrl.protocol',
  extras: 'errors.serverUrl.extras',
};

const EPUB_VALIDATION_ERROR_KEYS: Record<EpubValidationErrorCode, MessageKey> = {
  'empty-or-too-small': 'errors.epub.emptyOrTooSmall',
  'too-large': 'errors.epub.tooLarge',
  'expanded-too-large': 'errors.epub.expandedSizeExceeded',
  truncated: 'errors.epub.epubTruncated',
  'not-epub': 'errors.epub.notEpubContainer',
  'unsupported-or-encrypted': 'errors.epub.unsupportedOrEncryptedEntry',
  'unsafe-path': 'errors.epub.unsafeArchivePath',
  'missing-container': 'errors.epub.missingContainerFiles',
  'corrupted-archive': 'errors.epub.centralDirectoryMalformed',
};

const LEGACY_EPUB_VALIDATION_ERROR_KEYS: Record<string, MessageKey> = {
  invalid_filename_encoding: 'errors.epub.invalidFilenameEncoding',
  unsafe_archive_path: 'errors.epub.unsafeArchivePath',
  malformed_archive_path: 'errors.epub.malformedArchivePath',
  path_traversal: 'errors.epub.pathTraversal',
  invalid_archive_path: 'errors.epub.invalidArchivePath',
  central_directory_malformed: 'errors.epub.centralDirectoryMalformed',
  central_directory_truncated: 'errors.epub.centralDirectoryTruncated',
  central_directory_entry_truncated: 'errors.epub.centralDirectoryEntryTruncated',
  unsupported_zip_layout: 'errors.epub.unsupportedZipLayout',
  unsupported_or_encrypted_entry: 'errors.epub.unsupportedOrEncryptedEntry',
  duplicate_archive_paths: 'errors.epub.duplicateArchivePaths',
  overlapping_local_headers: 'errors.epub.overlappingLocalHeaders',
  out_of_bounds_local_header: 'errors.epub.outOfBoundsLocalHeader',
  truncated_file_entry: 'errors.epub.truncatedFileEntry',
  central_directory_trailing_data: 'errors.epub.centralDirectoryTrailingData',
  missing_uncompressed_mimetype: 'errors.epub.missingUncompressedMimetype',
  local_header_malformed: 'errors.epub.localHeaderMalformed',
  mimetype_header_malformed: 'errors.epub.mimetypeHeaderMalformed',
  mimetype_truncated: 'errors.epub.mimetypeTruncated',
  not_epub_container: 'errors.epub.notEpubContainer',
  container_xml_encoding_invalid: 'errors.epub.containerXmlEncodingInvalid',
  container_xml_malformed: 'errors.epub.containerXmlMalformed',
  container_xml_missing_rootfile: 'errors.epub.containerXmlMissingRootfile',
  container_entry_too_large: 'errors.epub.containerEntryTooLarge',
  container_header_truncated: 'errors.epub.containerHeaderTruncated',
  container_header_malformed: 'errors.epub.containerHeaderMalformed',
  container_entry_truncated: 'errors.epub.containerEntryTruncated',
  container_entry_encrypted: 'errors.epub.containerEntryEncrypted',
  container_entry_malformed: 'errors.epub.containerEntryMalformed',
  empty_or_too_small: 'errors.epub.emptyOrTooSmall',
  too_large: 'errors.epub.tooLarge',
  epub_truncated: 'errors.epub.epubTruncated',
  zip_end_truncated: 'errors.epub.zipEndTruncated',
  zip_end_missing: 'errors.epub.zipEndMissing',
  central_directory_invalid: 'errors.epub.centralDirectoryInvalid',
  expanded_size_exceeded: 'errors.epub.expandedSizeExceeded',
  missing_container_files: 'errors.epub.missingContainerFiles',
  container_entry_invalid: 'errors.epub.containerEntryInvalid',
  not_epub_file: 'errors.epub.notEpubFile',
};

const EPUB_VALIDATION_MESSAGE_KEYS: Record<string, MessageKey> = Object.fromEntries(
  (Object.keys(en) as MessageKey[])
    .filter((key) => key.startsWith('errors.epub.'))
    .map((key) => [en[key], key]),
);

export class LocalizedError extends Error {
  constructor(
    readonly key: MessageKey,
    readonly params?: MessageParams | undefined,
    options?: ErrorOptions,
  ) {
    super(t(key, params), options);
    this.name = 'LocalizedError';
  }
}

export function formatServerUrlErrorCode(code: string): string {
  const key = Object.hasOwn(SERVER_URL_ERROR_KEYS, code)
    ? SERVER_URL_ERROR_KEYS[code as ServerUrlErrorCode]
    : 'errors.serverUrl.invalid';
  return t(key);
}

export function formatServerUrlError(error: ServerUrlError): string {
  return formatServerUrlErrorCode(error.code);
}

export function formatKavitaErrorCode(code: string, params?: KavitaErrorParams): string {
  switch (code as KavitaErrorCode) {
    case 'redirect_https_to_http':
      return t('errors.kavita.redirectHttpsToHttp');
    case 'redirect_http_to_https':
      return t('errors.kavita.redirectHttpToHttps');
    case 'redirect_cross_origin':
      return t('errors.kavita.redirectCrossOrigin');
    case 'redirect_opaque':
      return t('errors.kavita.redirectOpaque');
    case 'redirect_unsupported_status':
      return t('errors.kavita.redirectUnsupportedStatus');
    case 'redirect_missing_location':
      return t('errors.kavita.redirectMissingLocation');
    case 'redirect_invalid_location':
      return t('errors.kavita.redirectInvalidLocation');
    case 'redirect_post_method_change':
      return t('errors.kavita.redirectPostMethodChange');
    case 'redirect_too_many':
      return t('errors.kavita.redirectTooMany');
    case 'redirect_loop':
      return t('errors.kavita.redirectLoop');
    case 'payload_invalid':
      return params?.endpoint
        ? t('errors.kavita.payloadInvalid', { endpoint: params.endpoint })
        : t('errors.kavita.invalidResponseGeneric');
    case 'series_page_oversized':
      return t('errors.kavita.seriesPageOversized');
    case 'series_page_repeated':
      return t('errors.kavita.seriesPageRepeated');
    case 'too_many_series':
      return t('errors.kavita.tooManySeries');
    case 'too_many_series_pages':
      return t('errors.kavita.tooManySeriesPages');
    case 'progress_invalid':
      return t('errors.kavita.progressInvalid');
    case 'timeout':
      return t('errors.kavita.timeout');
    case 'offline':
      return t('errors.kavita.offline');
    case 'offline_connect_to_load':
      return t('library.msg.offlineConnectToLoad');
    case 'unreachable':
      return t('errors.kavita.unreachable');
    case 'malformed_json':
      return params?.endpoint
        ? t('errors.kavita.malformedJson', { endpoint: params.endpoint })
        : t('errors.kavita.invalidResponseGeneric');
    case 'auth_rejected':
      return t('errors.kavita.authRejected');
    case 'api_not_found_404':
      return t('onboarding.error.apiNotFound404');
    case 'http_status':
      return params?.status !== undefined
        ? t('errors.kavita.httpStatus', { status: params.status })
        : t('errors.kavita.serverGeneric');
    default:
      return t('errors.kavita.serverGeneric');
  }
}

export function formatKavitaError(error: KavitaError): string {
  return formatKavitaErrorCode(error.code, error.params);
}

export function formatEpubValidationErrorCode(code: string): string {
  const key = Object.hasOwn(EPUB_VALIDATION_ERROR_KEYS, code)
    ? EPUB_VALIDATION_ERROR_KEYS[code as EpubValidationErrorCode]
    : Object.hasOwn(LEGACY_EPUB_VALIDATION_ERROR_KEYS, code)
      ? LEGACY_EPUB_VALIDATION_ERROR_KEYS[code]!
      : 'errors.epub.notEpubContainer';
  return t(key);
}

export function formatEpubValidationError(error: EpubValidationError): string {
  if (Object.hasOwn(EPUB_VALIDATION_MESSAGE_KEYS, error.message)) {
    return t(EPUB_VALIDATION_MESSAGE_KEYS[error.message]!);
  }
  return formatEpubValidationErrorCode(error.code);
}

export function formatTurnleafError(cause: unknown, fallbackKey?: MessageKey): string {
  if (cause instanceof LocalizedError) return t(cause.key, cause.params);
  if (cause instanceof ServerUrlError) return formatServerUrlError(cause);
  if (cause instanceof KavitaError) return formatKavitaError(cause);
  if (cause instanceof EpubValidationError) return formatEpubValidationError(cause);
  if (cause instanceof Error) return cause.message;
  return fallbackKey ? t(fallbackKey) : t('errors.sync.failed');
}

interface StoredSyncErrorDescriptor {
  readonly v: 1;
  readonly kind: 'kavita' | 'serverUrl' | 'epub' | 'key';
  readonly code: string;
  readonly params?: Record<string, string | number> | undefined;
}

const MAX_SYNC_ERROR_LENGTH = 240;

function encodeSyncDescriptor(descriptor: StoredSyncErrorDescriptor): string {
  const encoded = JSON.stringify(descriptor);
  if (encoded.length <= MAX_SYNC_ERROR_LENGTH) return encoded;
  const compact: StoredSyncErrorDescriptor = {
    v: 1,
    kind: descriptor.kind,
    code: descriptor.code,
  };
  return JSON.stringify(compact).slice(0, MAX_SYNC_ERROR_LENGTH);
}

export function serializeSyncError(error: unknown): string {
  if (error instanceof KavitaError) {
    const params: Record<string, string | number> = {};
    if (error.params?.status !== undefined) params.status = error.params.status;
    if (error.params?.endpoint) params.endpoint = error.params.endpoint.slice(0, 100);
    return encodeSyncDescriptor({
      v: 1,
      kind: 'kavita',
      code: error.code,
      ...(Object.keys(params).length > 0 ? { params } : {}),
    });
  }
  if (error instanceof ServerUrlError) {
    return encodeSyncDescriptor({ v: 1, kind: 'serverUrl', code: error.code });
  }
  if (error instanceof EpubValidationError) {
    return encodeSyncDescriptor({ v: 1, kind: 'epub', code: error.code });
  }
  if (error instanceof LocalizedError) {
    return encodeSyncDescriptor({
      v: 1,
      kind: 'key',
      code: error.key,
      ...(error.params ? { params: error.params } : {}),
    });
  }
  if (error instanceof Error) {
    return error.message.slice(0, MAX_SYNC_ERROR_LENGTH);
  }
  return encodeSyncDescriptor({ v: 1, kind: 'key', code: 'errors.sync.failed' });
}

export function formatSyncError(stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (!stored.startsWith('{')) return stored;
  try {
    const parsed = JSON.parse(stored) as Partial<StoredSyncErrorDescriptor>;
    if (parsed?.v !== 1 || typeof parsed.kind !== 'string' || typeof parsed.code !== 'string') {
      return stored;
    }
    const rawParams =
      parsed.params && typeof parsed.params === 'object' ? parsed.params : undefined;
    switch (parsed.kind) {
      case 'kavita':
        return formatKavitaErrorCode(parsed.code, {
          status: typeof rawParams?.status === 'number' ? rawParams.status : undefined,
          endpoint: typeof rawParams?.endpoint === 'string' ? rawParams.endpoint : undefined,
        });
      case 'serverUrl':
        return formatServerUrlErrorCode(parsed.code);
      case 'epub':
        return formatEpubValidationErrorCode(parsed.code);
      case 'key':
        return Object.hasOwn(en, parsed.code)
          ? t(parsed.code as MessageKey, rawParams as MessageParams | undefined)
          : t('errors.sync.failed');
      default:
        return stored;
    }
  } catch {
    return stored;
  }
}
