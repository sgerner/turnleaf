import type { TocItem } from '../reader/toc';

const ZIP_END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY = 0x06064b50;
const ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR = 0x07064b50;
const ZIP_CENTRAL_DIRECTORY_ENTRY = 0x02014b50;
const ZIP_LOCAL_FILE_HEADER = 0x04034b50;
const ZIP_ZIP64_EXTRA_FIELD = 0x0001;
const ZIP_UNICODE_PATH_EXTRA_FIELD = 0x7075;
const ZIP_ENCRYPTION_FLAGS = 0x1 | 0x40;
const ZIP_END_OF_CENTRAL_DIRECTORY_LENGTH = 22;
const ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR_LENGTH = 20;
const ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY_MIN_LENGTH = 56;
const ZIP_MAX_COMMENT_LENGTH = 0xffff;

/** Maximum native file size that Turnleaf will make available as an EPUB. */
export const MAX_EPUB_FILE_SIZE = 512 * 1024 * 1024;
/** Maximum uncompressed size represented by an EPUB's central directory. */
export const MAX_EPUB_EXPANDED_SIZE = 1024 * 1024 * 1024;
/** Maximum native file size accepted for an outer Kavita multi-file `.cbz` chapter archive. */
export const MAX_CHAPTER_ARCHIVE_FILE_SIZE = 2 * 1024 * 1024 * 1024;
/** Maximum combined uncompressed size represented by an outer `.cbz` chapter archive. */
export const MAX_CHAPTER_ARCHIVE_EXPANDED_SIZE = 4 * 1024 * 1024 * 1024;
/** Keep central-directory inspection bounded even for a hostile entry count. */
export const MAX_EPUB_ENTRIES = 10_000;
const MAX_EPUB_CENTRAL_DIRECTORY_SIZE = 16 * 1024 * 1024;
const MAX_REPAIR_FILE_SIZE = 16 * 1024 * 1024;
const CONTAINER_PATH = 'META-INF/container.xml';
const OPF_MEDIA_TYPE = 'application/oebps-package+xml';
const OPF_NAMESPACE = 'http://www.idpf.org/2007/opf';
const MAX_CONTAINER_XML_SIZE = 1024 * 1024;
const ARCHIVE_READ_CHUNK_SIZE = 1024 * 1024;
const DEFLATE_WINDOW_BYTES = 32 * 1024;
/** Maximum compressed byte window buffered at once by the raw DEFLATE fallback. */
export const DEFLATE_FALLBACK_INPUT_WINDOW_BYTES = ARCHIVE_READ_CHUNK_SIZE;
/** Maximum uncompressed chunk buffered before flushing in the raw DEFLATE fallback. */
export const DEFLATE_FALLBACK_OUTPUT_CHUNK_BYTES = 256 * 1024;
const INITIAL_READ_SIZE = 4096;
const ZIP_TAIL_READ_SIZE = ZIP_END_OF_CENTRAL_DIRECTORY_LENGTH + ZIP_MAX_COMMENT_LENGTH;

interface EpubArchiveEntry {
  name: string;
  rawName: Uint8Array;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export interface EpubArchiveTarget {
  fileName?: string | null | undefined;
  expectedByteSize?: number | null | undefined;
  epubIndex?: number | null | undefined;
  /** True when the Kavita chapter exposes multiple EPUB files sharing a chapter archive. */
  multiEpub?: boolean | undefined;
  /** True when sibling EPUBs in the same chapter share indistinguishable matching metadata. */
  ambiguous?: boolean | undefined;
  /** True when sibling EPUBs share a case-insensitive basename with distinct casing. */
  caseVariantBasename?: boolean | undefined;
}

export interface ArchiveTargetBookLike {
  id: string;
  serverId: string;
  seriesId: number;
  chapterId: number;
  fileName?: string | null | undefined;
  fileSize?: number | null | undefined;
  remoteFileSize?: number | null | undefined;
  chapterEpubIndex?: number | undefined;
  syncProgress?: boolean | undefined;
  remoteAvailable?: boolean | undefined;
}

export interface EpubRangeReader {
  (offset: number, length: number): Promise<Uint8Array>;
}

export type EpubExtractedChunkConsumer = (chunk: Uint8Array) => Promise<void> | void;

export type EpubValidationErrorCode =
  | 'empty-or-too-small'
  | 'too-large'
  | 'expanded-too-large'
  | 'truncated'
  | 'not-epub'
  | 'unsupported-or-encrypted'
  | 'unsafe-path'
  | 'missing-container'
  | 'corrupted-archive';

export class EpubValidationError extends Error {
  constructor(
    message: string,
    readonly code: EpubValidationErrorCode = 'corrupted-archive',
  ) {
    super(message);
    this.name = 'EpubValidationError';
  }
}

function readUint16(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function readUint64(bytes: Uint8Array, offset: number): number {
  const low = readUint32(bytes, offset);
  const high = readUint32(bytes, offset + 4);
  if (high > 0x1fffff) {
    throw new EpubValidationError(
      'The EPUB ZIP64 value exceeds supported bounds.',
      'unsupported-or-encrypted',
    );
  }
  return high * 0x1_0000_0000 + low;
}

function hasSignature(bytes: Uint8Array, offset: number, signature: number): boolean {
  return offset >= 0 && offset + 4 <= bytes.length && readUint32(bytes, offset) === signature;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
    }
    table[index] = value >>> 0;
  }
  return table;
})();

const CRC32_INITIAL = 0xffffffff;

function updateCrc32(crc: number, bytes: Uint8Array): number {
  let current = crc;
  for (let index = 0; index < bytes.length; index += 1) {
    current = (current >>> 8) ^ CRC32_TABLE[(current ^ bytes[index]!) & 0xff]!;
  }
  return current;
}

function finalizeCrc32(crc: number): number {
  return (crc ^ 0xffffffff) >>> 0;
}

function computeCrc32(bytes: Uint8Array): number {
  return finalizeCrc32(updateCrc32(CRC32_INITIAL, bytes));
}

function decodeName(bytes: Uint8Array, utf8: boolean): string {
  try {
    return new TextDecoder('utf-8', { fatal: utf8 }).decode(bytes);
  } catch {
    throw new EpubValidationError('The EPUB contains an invalid filename encoding.', 'unsafe-path');
  }
}

function validatePath(name: string): void {
  if (!name || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new EpubValidationError('The EPUB contains an unsafe archive path.', 'unsafe-path');
  }
  const segments = name.split('/');
  for (const [index, segment] of segments.entries()) {
    if (segment === '' && index !== segments.length - 1) {
      throw new EpubValidationError('The EPUB contains a malformed archive path.', 'unsafe-path');
    }
    if (segment === '.' || segment === '..') {
      throw new EpubValidationError('The EPUB contains a path traversal entry.', 'unsafe-path');
    }
    if (
      [...segment].some((character) => {
        const code = character.charCodeAt(0);
        return code < 0x20 || code === 0x7f;
      })
    ) {
      throw new EpubValidationError('The EPUB contains an invalid archive path.', 'unsafe-path');
    }
  }
}

function requireRange(
  bytes: Uint8Array,
  expectedLength: number,
  message: string,
  code: EpubValidationErrorCode = 'truncated',
): void {
  if (bytes.length !== expectedLength) throw new EpubValidationError(message, code);
}

function parseCentralExtraFields(
  bytes: Uint8Array,
  extraStart: number,
  extraEnd: number,
  rawName: Uint8Array,
  initial: {
    uncompressedSize: number;
    compressedSize: number;
    localHeaderOffset: number;
    diskNumber: number;
  },
): {
  uncompressedSize: number;
  compressedSize: number;
  localHeaderOffset: number;
  diskNumber: number;
  unicodePath: string | undefined;
} {
  let { uncompressedSize, compressedSize, localHeaderOffset, diskNumber } = initial;
  const needsUncompressedSize = uncompressedSize === 0xffffffff;
  const needsCompressedSize = compressedSize === 0xffffffff;
  const needsLocalHeaderOffset = localHeaderOffset === 0xffffffff;
  const needsDiskNumber = diskNumber === 0xffff;
  const needsZip64 =
    needsUncompressedSize || needsCompressedSize || needsLocalHeaderOffset || needsDiskNumber;

  let foundZip64 = false;
  let foundUnicodePath = false;
  let unicodePath: string | undefined;
  let extraOffset = extraStart;
  while (extraOffset < extraEnd) {
    if (extraOffset + 4 > extraEnd) {
      throw new EpubValidationError('The EPUB central directory entry is truncated.', 'truncated');
    }
    const fieldId = readUint16(bytes, extraOffset);
    const fieldSize = readUint16(bytes, extraOffset + 2);
    const fieldStart = extraOffset + 4;
    const fieldEnd = fieldStart + fieldSize;
    if (fieldEnd > extraEnd) {
      throw new EpubValidationError('The EPUB central directory entry is truncated.', 'truncated');
    }
    if (fieldId === ZIP_ZIP64_EXTRA_FIELD) {
      if (foundZip64) {
        throw new EpubValidationError(
          'The EPUB central directory is malformed.',
          'corrupted-archive',
        );
      }
      foundZip64 = true;
      let cursor = fieldStart;
      if (needsUncompressedSize) {
        if (cursor + 8 > fieldEnd) {
          throw new EpubValidationError(
            'The EPUB central directory entry is truncated.',
            'truncated',
          );
        }
        uncompressedSize = readUint64(bytes, cursor);
        cursor += 8;
      }
      if (needsCompressedSize) {
        if (cursor + 8 > fieldEnd) {
          throw new EpubValidationError(
            'The EPUB central directory entry is truncated.',
            'truncated',
          );
        }
        compressedSize = readUint64(bytes, cursor);
        cursor += 8;
      }
      if (needsLocalHeaderOffset) {
        if (cursor + 8 > fieldEnd) {
          throw new EpubValidationError(
            'The EPUB central directory entry is truncated.',
            'truncated',
          );
        }
        localHeaderOffset = readUint64(bytes, cursor);
        cursor += 8;
      }
      if (needsDiskNumber) {
        if (cursor + 4 > fieldEnd) {
          throw new EpubValidationError(
            'The EPUB central directory entry is truncated.',
            'truncated',
          );
        }
        diskNumber = readUint32(bytes, cursor);
        cursor += 4;
      }
      if (needsZip64) {
        if (cursor !== fieldEnd) {
          throw new EpubValidationError(
            'The EPUB central directory is malformed.',
            'corrupted-archive',
          );
        }
      } else if (cursor < fieldEnd) {
        if (cursor + 8 <= fieldEnd && readUint64(bytes, cursor) === uncompressedSize) {
          cursor += 8;
        }
        if (cursor + 8 <= fieldEnd && readUint64(bytes, cursor) === compressedSize) {
          cursor += 8;
        }
        if (cursor + 8 <= fieldEnd && readUint64(bytes, cursor) === localHeaderOffset) {
          cursor += 8;
        }
        if (cursor + 4 <= fieldEnd && readUint32(bytes, cursor) === diskNumber) {
          cursor += 4;
        }
        if (cursor !== fieldEnd) {
          throw new EpubValidationError(
            'The EPUB central directory is malformed.',
            'corrupted-archive',
          );
        }
      }
    } else if (fieldId === ZIP_UNICODE_PATH_EXTRA_FIELD) {
      if (foundUnicodePath) {
        throw new EpubValidationError(
          'The EPUB central directory is malformed.',
          'corrupted-archive',
        );
      }
      if (fieldSize < 5) {
        throw new EpubValidationError(
          'The EPUB central directory entry is truncated.',
          'truncated',
        );
      }
      foundUnicodePath = true;
      const version = bytes[fieldStart]!;
      const nameCrc32 = readUint32(bytes, fieldStart + 1);
      const decodedUnicode = decodeName(bytes.subarray(fieldStart + 5, fieldEnd), true);
      validatePath(decodedUnicode);
      if (version !== 1 || nameCrc32 !== computeCrc32(rawName)) {
        throw new EpubValidationError(
          'The EPUB central directory is malformed.',
          'corrupted-archive',
        );
      }
      unicodePath = decodedUnicode;
    }
    extraOffset = fieldEnd;
  }

  if (needsZip64 && !foundZip64) {
    throw new EpubValidationError(
      'The EPUB uses an unsupported ZIP layout.',
      'unsupported-or-encrypted',
    );
  }

  return { uncompressedSize, compressedSize, localHeaderOffset, diskNumber, unicodePath };
}

interface ParsedCentralDirectory {
  entries: EpubArchiveEntry[];
  totalExpandedSize: number;
  maxEntryUncompressedSize: number;
}

function parseCentralDirectory(
  bytes: Uint8Array,
  expectedEntries: number,
  archiveOffset: number,
  maxExpandedSize = MAX_EPUB_EXPANDED_SIZE,
): ParsedCentralDirectory {
  const entries: EpubArchiveEntry[] = [];
  const names = new Set<string>();
  const localOffsets = new Set<number>();
  const localSpans: Array<{ start: number; minEnd: number }> = [];
  let totalExpandedSize = 0;
  let maxEntryUncompressedSize = 0;
  let offset = 0;

  for (let index = 0; index < expectedEntries; index += 1) {
    if (!hasSignature(bytes, offset, ZIP_CENTRAL_DIRECTORY_ENTRY)) {
      throw new EpubValidationError(
        'The EPUB central directory is malformed.',
        'corrupted-archive',
      );
    }
    if (offset + 46 > bytes.length) {
      throw new EpubValidationError('The EPUB central directory is truncated.', 'truncated');
    }

    const versionMadeBy = readUint16(bytes, offset + 4);
    const flags = readUint16(bytes, offset + 8);
    const compressionMethod = readUint16(bytes, offset + 10);
    const crc32 = readUint32(bytes, offset + 16);
    const rawCompressedSize = readUint32(bytes, offset + 20);
    const rawUncompressedSize = readUint32(bytes, offset + 24);
    const nameLength = readUint16(bytes, offset + 28);
    const extraLength = readUint16(bytes, offset + 30);
    const commentLength = readUint16(bytes, offset + 32);
    const rawDiskNumber = readUint16(bytes, offset + 34);
    const externalAttributes = readUint32(bytes, offset + 38);
    const rawLocalHeaderOffset = readUint32(bytes, offset + 42);
    const recordLength = 46 + nameLength + extraLength + commentLength;
    if (offset + recordLength > bytes.length) {
      throw new EpubValidationError('The EPUB central directory entry is truncated.', 'truncated');
    }
    const unixMode = versionMadeBy >>> 8 === 3 ? (externalAttributes >>> 16) & 0xffff : 0;
    const isUnixSymlink = (unixMode & 0xf000) === 0xa000;
    if (
      flags & ZIP_ENCRYPTION_FLAGS ||
      isUnixSymlink ||
      (compressionMethod !== 0 && compressionMethod !== 8)
    ) {
      throw new EpubValidationError(
        'The EPUB uses an unsupported or encrypted ZIP entry.',
        'unsupported-or-encrypted',
      );
    }

    const rawName = bytes.subarray(offset + 46, offset + 46 + nameLength);
    const extraStart = offset + 46 + nameLength;
    const { uncompressedSize, compressedSize, localHeaderOffset, diskNumber, unicodePath } =
      parseCentralExtraFields(bytes, extraStart, extraStart + extraLength, rawName, {
        uncompressedSize: rawUncompressedSize,
        compressedSize: rawCompressedSize,
        localHeaderOffset: rawLocalHeaderOffset,
        diskNumber: rawDiskNumber,
      });

    if (diskNumber !== 0) {
      throw new EpubValidationError(
        'The EPUB uses an unsupported ZIP layout.',
        'unsupported-or-encrypted',
      );
    }
    if (uncompressedSize > maxExpandedSize) {
      throw new EpubValidationError(
        'The EPUB expands beyond the supported size.',
        'expanded-too-large',
      );
    }
    if (uncompressedSize > maxEntryUncompressedSize) {
      maxEntryUncompressedSize = uncompressedSize;
    }
    totalExpandedSize += uncompressedSize;
    if (totalExpandedSize > maxExpandedSize) {
      throw new EpubValidationError(
        'The EPUB expands beyond the supported size.',
        'expanded-too-large',
      );
    }

    const utf8 = Boolean(flags & 0x800);
    const decodedName = decodeName(rawName, utf8);
    if (utf8) {
      validatePath(decodedName);
      if (unicodePath !== undefined && unicodePath !== decodedName) {
        throw new EpubValidationError(
          'The EPUB central directory is malformed.',
          'corrupted-archive',
        );
      }
    } else if (unicodePath === undefined) {
      validatePath(decodedName);
    }
    const name = !utf8 && unicodePath !== undefined ? unicodePath : decodedName;
    const isDirectoryAttribute = (externalAttributes & 0x10) !== 0 || (unixMode & 0x4000) !== 0;
    if (
      (isDirectoryAttribute && !name.endsWith('/')) ||
      (name.endsWith('/') && uncompressedSize > 0)
    ) {
      throw new EpubValidationError(
        'The EPUB central directory is malformed.',
        'corrupted-archive',
      );
    }
    if (names.has(name)) {
      throw new EpubValidationError(
        'The EPUB contains duplicate archive paths.',
        'corrupted-archive',
      );
    }
    names.add(name);
    if (localOffsets.has(localHeaderOffset)) {
      throw new EpubValidationError(
        'The EPUB contains overlapping local file headers.',
        'corrupted-archive',
      );
    }
    localOffsets.add(localHeaderOffset);

    if (localHeaderOffset > archiveOffset - 30) {
      throw new EpubValidationError(
        'The EPUB contains an out-of-bounds local file header.',
        'corrupted-archive',
      );
    }
    if (
      compressedSize > archiveOffset - localHeaderOffset - 30 ||
      nameLength > archiveOffset - localHeaderOffset - 30 - compressedSize
    ) {
      throw new EpubValidationError('The EPUB contains a truncated file entry.', 'truncated');
    }
    localSpans.push({
      start: localHeaderOffset,
      minEnd: localHeaderOffset + 30 + nameLength + compressedSize,
    });

    entries.push({
      name,
      rawName,
      compressionMethod,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    offset += recordLength;
  }

  if (offset !== bytes.length) {
    throw new EpubValidationError(
      'The EPUB central directory contains trailing data.',
      'corrupted-archive',
    );
  }
  localSpans.sort((left, right) => left.start - right.start);
  if (localSpans[0]!.start !== 0) {
    throw new EpubValidationError(
      'The EPUB contains an out-of-bounds local file header.',
      'corrupted-archive',
    );
  }
  for (let index = 1; index < localSpans.length; index += 1) {
    if (localSpans[index - 1]!.minEnd > localSpans[index]!.start) {
      throw new EpubValidationError(
        'The EPUB contains overlapping local file headers.',
        'corrupted-archive',
      );
    }
  }
  return { entries, totalExpandedSize, maxEntryUncompressedSize };
}

async function validateMimetypeEntry(
  entry: EpubArchiveEntry,
  archiveOffset: number,
  readRange: EpubRangeReader,
): Promise<void> {
  if (
    entry.name !== 'mimetype' ||
    entry.compressionMethod !== 0 ||
    entry.compressedSize !== 20 ||
    entry.uncompressedSize !== 20
  ) {
    throw new EpubValidationError('The downloaded file is not an EPUB container.', 'not-epub');
  }
  if (entry.localHeaderOffset > archiveOffset - 30) {
    throw new EpubValidationError('The EPUB local file header is malformed.', 'corrupted-archive');
  }

  const localHeader = await readRange(entry.localHeaderOffset, 30);
  requireRange(localHeader, 30, 'The EPUB local file header is malformed.', 'corrupted-archive');
  if (!hasSignature(localHeader, 0, ZIP_LOCAL_FILE_HEADER)) {
    throw new EpubValidationError('The EPUB local file header is malformed.', 'corrupted-archive');
  }

  const flags = readUint16(localHeader, 6);
  const compressionMethod = readUint16(localHeader, 8);
  const nameLength = readUint16(localHeader, 26);
  const extraLength = readUint16(localHeader, 28);
  const dataOffset = 30 + nameLength + extraLength;
  const recordLength = dataOffset + 20;
  if (flags & ZIP_ENCRYPTION_FLAGS || compressionMethod !== 0 || nameLength !== 8) {
    throw new EpubValidationError(
      'The EPUB mimetype local header is malformed.',
      'corrupted-archive',
    );
  }
  if (recordLength > archiveOffset - entry.localHeaderOffset) {
    throw new EpubValidationError('The EPUB mimetype entry is truncated.', 'truncated');
  }

  const record = await readRange(entry.localHeaderOffset, recordLength);
  requireRange(record, recordLength, 'The EPUB mimetype entry is truncated.', 'truncated');
  const localRawName = record.subarray(30, 30 + nameLength);
  const localName = decodeName(localRawName, false);
  if (localName !== 'mimetype' || !bytesEqual(localRawName, entry.rawName)) {
    throw new EpubValidationError(
      'The EPUB mimetype local header is malformed.',
      'corrupted-archive',
    );
  }
  const mimetype = new TextDecoder().decode(record.subarray(dataOffset, dataOffset + 20));
  if (mimetype !== 'application/epub+zip') {
    throw new EpubValidationError('The downloaded file is not an EPUB container.', 'not-epub');
  }
}

interface ContainerRootfile {
  fullPath: string;
  mediaType: string | null;
}

function validateContainerXml(bytes: Uint8Array): ContainerRootfile {
  let xml: string;
  try {
    xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new EpubValidationError(
      'The EPUB container.xml encoding is invalid.',
      'corrupted-archive',
    );
  }
  if (/<!DOCTYPE/i.test(xml)) {
    throw new EpubValidationError(
      'The EPUB container.xml document is malformed.',
      'corrupted-archive',
    );
  }
  if (typeof DOMParser === 'undefined') {
    if (!/<container(?:\s|>)/i.test(xml)) {
      throw new EpubValidationError(
        'The EPUB container.xml document is malformed.',
        'corrupted-archive',
      );
    }
    const rootfileTag = /<rootfile\b[^>]*>/i.exec(xml)?.[0];
    const fullPathMatch =
      rootfileTag && /\bfull-path\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(rootfileTag);
    const fullPath = fullPathMatch?.[1] ?? fullPathMatch?.[2];
    if (!fullPath) {
      throw new EpubValidationError(
        'The EPUB container.xml document is malformed.',
        'corrupted-archive',
      );
    }
    const mediaTypeMatch =
      rootfileTag && /\bmedia-type\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(rootfileTag);
    const mediaType = mediaTypeMatch ? (mediaTypeMatch[1] ?? mediaTypeMatch[2] ?? null) : null;
    return { fullPath, mediaType };
  }
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  if (document.querySelector('parsererror') || document.documentElement.localName !== 'container') {
    throw new EpubValidationError(
      'The EPUB container.xml document is malformed.',
      'corrupted-archive',
    );
  }
  const rootFiles = Array.from(document.getElementsByTagName('*')).filter(
    (element) => element.localName === 'rootfile',
  );
  const rootFile =
    rootFiles.find((element) => {
      const mediaType = element.getAttribute('media-type');
      return !mediaType || mediaType === OPF_MEDIA_TYPE;
    }) ?? rootFiles[0];
  const fullPath = rootFile?.getAttribute('full-path');
  if (!fullPath) {
    throw new EpubValidationError(
      'The EPUB container.xml document is missing its rootfile.',
      'missing-container',
    );
  }
  return { fullPath, mediaType: rootFile?.getAttribute('media-type') ?? null };
}

function resolvePackageHref(packagePath: string, href: string, names: Set<string>): boolean {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('?') || trimmed.includes('\\')) {
    return false;
  }
  try {
    const encodedPackagePath = packagePath.split('/').map(encodeURIComponent).join('/');
    const base = new URL(encodedPackagePath, 'https://epub.invalid/');
    const url = new URL(trimmed, base);
    if (url.origin !== base.origin || url.pathname.endsWith('/')) return false;
    const rawPath = url.pathname.slice(1);
    const decodedPath = decodeURIComponent(rawPath);
    if (
      rawPath === packagePath ||
      decodedPath === packagePath ||
      rawPath === CONTAINER_PATH ||
      decodedPath === CONTAINER_PATH
    ) {
      return false;
    }
    return names.has(decodedPath) || names.has(rawPath);
  } catch {
    return false;
  }
}

interface PackageSpineCounts {
  spineCount: number;
  linearSpineCount: number;
}

function isLinearItemrefAttrs(attrs: string): boolean {
  const linearMatch = /\blinear\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  const raw = (linearMatch?.[1] ?? linearMatch?.[2] ?? '').trim().toLowerCase();
  return raw !== 'no';
}

function isLinearItemrefElement(element: Element): boolean {
  return (element.getAttribute('linear') ?? '').trim().toLowerCase() !== 'no';
}

function parseValidPackageSpineCount(
  bytes: Uint8Array,
  packagePath: string,
  entries: EpubArchiveEntry[],
  requireAllManifestEntries: boolean,
): PackageSpineCounts | null {
  let xml: string;
  try {
    xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (/<!DOCTYPE/i.test(xml)) return null;

  const names = new Set(entries.map((archiveEntry) => archiveEntry.name));
  if (typeof DOMParser === 'undefined') {
    if (requireAllManifestEntries) return null;
    if (
      !/<package\b[^>]*\bxmlns\s*=\s*(?:"http:\/\/www\.idpf\.org\/2007\/opf"|'http:\/\/www\.idpf\.org\/2007\/opf')/i.test(
        xml,
      ) ||
      !/<(?:[A-Za-z0-9_.-]+:)?metadata(?:\s|>|\/)/i.test(xml) ||
      !/<(?:[A-Za-z0-9_.-]+:)?manifest(?:\s|>)/i.test(xml) ||
      !/<(?:[A-Za-z0-9_.-]+:)?spine(?:\s|>)/i.test(xml)
    ) {
      return null;
    }
    const items = new Map<string, string>();
    for (const match of xml.matchAll(/<(?:[A-Za-z0-9_.-]+:)?item\b([^>]*)>/gi)) {
      const attrs = match[1] ?? '';
      const idMatch = /\bid\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
      const hrefMatch = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
      const id = idMatch?.[1] ?? idMatch?.[2];
      const href = hrefMatch?.[1] ?? hrefMatch?.[2];
      if (!id || !href || items.has(id)) return null;
      items.set(id, href);
    }
    const spineRefs = [...xml.matchAll(/<(?:[A-Za-z0-9_.-]+:)?itemref\b([^>]*)>/gi)];
    if (spineRefs.length === 0) return null;
    let linearCount = 0;
    const valid = spineRefs.every((match) => {
      const attrs = match[1] ?? '';
      const idrefMatch = /\bidref\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
      const idref = idrefMatch?.[1] ?? idrefMatch?.[2];
      const href = idref ? items.get(idref) : undefined;
      if (!href || !resolvePackageHref(packagePath, href, names)) return false;
      if (isLinearItemrefAttrs(attrs)) linearCount += 1;
      return true;
    });
    if (!valid) return null;
    const spineCount = spineRefs.length;
    return {
      spineCount,
      linearSpineCount: linearCount > 0 ? linearCount : spineCount,
    };
  }

  const document = new DOMParser().parseFromString(xml, 'application/xml');
  if (document.querySelector('parsererror')) return null;
  const root = document.documentElement;
  if (root.localName !== 'package' || root.namespaceURI !== OPF_NAMESPACE) return null;
  const children = Array.from(root.children);
  const metadata = children.find((child) => child.localName === 'metadata');
  const manifest = children.find((child) => child.localName === 'manifest');
  const spine = children.find((child) => child.localName === 'spine');
  if (!metadata || !manifest || !spine) return null;

  const manifestHrefs = new Map<string, string>();
  for (const item of manifest.children) {
    const id = item.getAttribute('id');
    const href = item.getAttribute('href');
    if (item.localName !== 'item' || !id || !href || manifestHrefs.has(id)) return null;
    if (requireAllManifestEntries && !resolvePackageHref(packagePath, href, names)) {
      return null;
    }
    manifestHrefs.set(id, href);
  }

  const chapters = Array.from(spine.children).filter((child) => child.localName === 'itemref');
  let linearCount = 0;
  const valid =
    chapters.length > 0 &&
    chapters.every((chapter) => {
      const href = manifestHrefs.get(chapter.getAttribute('idref') ?? '');
      if (!href || !resolvePackageHref(packagePath, href, names)) return false;
      if (isLinearItemrefElement(chapter)) linearCount += 1;
      return true;
    });
  if (!valid) return null;
  const spineCount = chapters.length;
  return {
    spineCount,
    linearSpineCount: linearCount > 0 ? linearCount : spineCount,
  };
}

function parseLoosePackageSpineCount(bytes: Uint8Array): PackageSpineCounts | null {
  let xml: string;
  try {
    xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  if (/<!DOCTYPE/i.test(xml)) return null;

  if (typeof DOMParser === 'undefined') {
    if (!/<(?:[A-Za-z0-9_.-]+:)?package(?:\s|>)/i.test(xml)) return null;
    const spineMatch =
      /<(?:[A-Za-z0-9_.-]+:)?spine(?:\s[^>]*)?>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?spine>/i.exec(xml);
    if (!spineMatch) return null;
    const itemrefs = [
      ...(spineMatch[1] ?? '').matchAll(/<(?:[A-Za-z0-9_.-]+:)?itemref\b([^>]*)>/gi),
    ];
    const spineCount = itemrefs.length;
    if (spineCount <= 0) return null;
    const linearCount = itemrefs.filter((match) => isLinearItemrefAttrs(match[1] ?? '')).length;
    return {
      spineCount,
      linearSpineCount: linearCount > 0 ? linearCount : spineCount,
    };
  }

  const document = new DOMParser().parseFromString(xml, 'application/xml');
  if (document.querySelector('parsererror')) return null;
  const root = document.documentElement;
  if (root.localName !== 'package') return null;
  const spine = Array.from(root.children).find((child) => child.localName === 'spine');
  if (!spine) return null;
  const itemrefs = Array.from(spine.children).filter((child) => child.localName === 'itemref');
  const spineCount = itemrefs.length;
  if (spineCount <= 0) return null;
  const linearCount = itemrefs.filter(isLinearItemrefElement).length;
  return {
    spineCount,
    linearSpineCount: linearCount > 0 ? linearCount : spineCount,
  };
}

function findRootfileEntry(
  rootfile: ContainerRootfile,
  entries: EpubArchiveEntry[],
): EpubArchiveEntry | undefined {
  const { fullPath } = rootfile;
  let decodedPath: string | undefined;
  try {
    decodedPath = decodeURIComponent(fullPath);
  } catch {
    decodedPath = undefined;
  }
  return entries.find(
    (entry) => entry.name === fullPath || (decodedPath !== undefined && entry.name === decodedPath),
  );
}

async function validateRootfilePackage(
  rootfile: ContainerRootfile,
  entries: EpubArchiveEntry[],
  archiveOffset: number,
  fileSize: number,
  readRange: EpubRangeReader,
): Promise<PackageSpineCounts> {
  if (rootfile.mediaType && rootfile.mediaType !== OPF_MEDIA_TYPE) {
    throw new EpubValidationError('The downloaded file is not an EPUB container.', 'not-epub');
  }
  const { fullPath } = rootfile;
  if (!fullPath || fullPath.startsWith('/') || fullPath.includes('\\') || fullPath.endsWith('/')) {
    throw new EpubValidationError('The EPUB package path is invalid.', 'unsafe-path');
  }
  const packageEntry = findRootfileEntry(rootfile, entries);
  if (
    !packageEntry ||
    !/\.opf$/i.test(packageEntry.name) ||
    packageEntry.uncompressedSize === 0 ||
    packageEntry.compressedSize > MAX_CONTAINER_XML_SIZE ||
    packageEntry.uncompressedSize > MAX_CONTAINER_XML_SIZE
  ) {
    throw new EpubValidationError('The downloaded file is not an EPUB container.', 'not-epub');
  }

  const bytes = await readXmlEntry(packageEntry, archiveOffset, fileSize, readRange);
  const counts = parseValidPackageSpineCount(bytes, packageEntry.name, entries, false);
  if (counts === null) {
    throw new EpubValidationError('The downloaded file is not an EPUB container.', 'not-epub');
  }
  return counts;
}

async function inspectRootfileSpineCount(
  rootfile: ContainerRootfile,
  entries: EpubArchiveEntry[],
  archiveOffset: number,
  fileSize: number,
  readRange: EpubRangeReader,
): Promise<PackageSpineCounts | null> {
  if (rootfile.mediaType && rootfile.mediaType !== OPF_MEDIA_TYPE) return null;
  const { fullPath } = rootfile;
  if (!fullPath || fullPath.startsWith('/') || fullPath.includes('\\') || fullPath.endsWith('/')) {
    return null;
  }
  const packageEntry = findRootfileEntry(rootfile, entries);
  if (
    !packageEntry ||
    packageEntry.name.endsWith('/') ||
    !/\.opf$/i.test(packageEntry.name) ||
    packageEntry.uncompressedSize === 0 ||
    packageEntry.compressedSize > MAX_CONTAINER_XML_SIZE ||
    packageEntry.uncompressedSize > MAX_CONTAINER_XML_SIZE
  ) {
    return null;
  }
  try {
    const bytes = await readXmlEntry(packageEntry, archiveOffset, fileSize, readRange);
    return parseLoosePackageSpineCount(bytes);
  } catch {
    return null;
  }
}

const DEFLATE_MAX_BITS = 15;
const DEFLATE_CODE_LENGTH_ORDER = [
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];
const DEFLATE_LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const DEFLATE_LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DEFLATE_DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DEFLATE_DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];

interface HuffmanTable {
  readonly maxBits: number;
  readonly table: Int32Array;
}

let fixedLiteralTable: HuffmanTable | undefined;
let fixedDistanceTable: HuffmanTable | undefined;

function malformedContainerEntry(): never {
  throw new EpubValidationError('The EPUB container entry is malformed.', 'corrupted-archive');
}

function buildHuffmanTable(
  lengths: Uint8Array,
  allowSingleCode: boolean,
  allowEmpty: boolean,
): HuffmanTable {
  const count = new Int32Array(DEFLATE_MAX_BITS + 1);
  for (const len of lengths) {
    count[len] = (count[len] ?? 0) + 1;
  }
  let maxBits = 0;
  for (let len = DEFLATE_MAX_BITS; len >= 1; len -= 1) {
    if (count[len]! !== 0) {
      maxBits = len;
      break;
    }
  }
  if (maxBits === 0) {
    if (!allowEmpty) malformedContainerEntry();
    return { maxBits: 0, table: new Int32Array(0) };
  }

  let left = 1;
  for (let len = 1; len <= maxBits; len += 1) {
    left = (left << 1) - count[len]!;
    if (left < 0) malformedContainerEntry();
  }
  if (left > 0 && (!allowSingleCode || maxBits !== 1)) {
    malformedContainerEntry();
  }

  const offsets = new Int32Array(DEFLATE_MAX_BITS + 1);
  for (let len = 1; len < DEFLATE_MAX_BITS; len += 1) {
    offsets[len + 1] = offsets[len]! + count[len]!;
  }
  const sorted = new Int32Array(lengths.length);
  for (let sym = 0; sym < lengths.length; sym += 1) {
    const len = lengths[sym]!;
    if (len !== 0) {
      const index = offsets[len]!;
      sorted[index] = sym;
      offsets[len] = index + 1;
    }
  }

  const tableSize = 1 << maxBits;
  const table = new Int32Array(tableSize).fill(-1);
  let code = 0;
  let symbolIndex = 0;
  for (let len = 1; len <= maxBits; len += 1) {
    const lenCount = count[len]!;
    const step = 1 << len;
    for (let i = 0; i < lenCount; i += 1) {
      const sym = sorted[symbolIndex]!;
      symbolIndex += 1;
      let reversed = 0;
      for (let bit = 0; bit < len; bit += 1) {
        reversed = (reversed << 1) | ((code >>> bit) & 1);
      }
      const entry = (len << 16) | sym;
      for (let fill = reversed; fill < tableSize; fill += step) {
        table[fill] = entry;
      }
      code += 1;
    }
    code <<= 1;
  }
  return { maxBits, table };
}

function getFixedHuffmanTables(): { litTable: HuffmanTable; distTable: HuffmanTable } {
  if (!fixedLiteralTable || !fixedDistanceTable) {
    const litLengths = new Uint8Array(288);
    litLengths.fill(8, 0, 144);
    litLengths.fill(9, 144, 256);
    litLengths.fill(7, 256, 280);
    litLengths.fill(8, 280, 288);
    fixedLiteralTable = buildHuffmanTable(litLengths, true, false);

    const distLengths = new Uint8Array(32).fill(5);
    fixedDistanceTable = buildHuffmanTable(distLengths, true, false);
  }
  return { litTable: fixedLiteralTable, distTable: fixedDistanceTable };
}

function inflateRawBounded(
  compressed: Uint8Array,
  maxOutputBytes: number,
  tooLargeMessage = 'The EPUB container entry is too large.',
  tooLargeCode: EpubValidationErrorCode = 'too-large',
  malformedMessage = 'The EPUB container entry is malformed.',
): Uint8Array {
  const totalBits = compressed.length * 8;
  let bitPos = 0;
  let output = new Uint8Array(Math.min(Math.max(compressed.length * 2, 256), maxOutputBytes));
  let outLen = 0;

  const failMalformed = (): never => {
    throw new EpubValidationError(malformedMessage, 'corrupted-archive');
  };

  const ensureOutputCapacity = (additional: number): void => {
    if (outLen + additional > maxOutputBytes) {
      throw new EpubValidationError(tooLargeMessage, tooLargeCode);
    }
    if (outLen + additional <= output.length) return;
    let nextCapacity = Math.max(output.length * 2, outLen + additional);
    if (nextCapacity > maxOutputBytes) nextCapacity = maxOutputBytes;
    const grown = new Uint8Array(nextCapacity);
    grown.set(output.subarray(0, outLen));
    output = grown;
  };

  const readBits = (count: number): number => {
    if (count === 0) return 0;
    if (bitPos + count > totalBits) failMalformed();
    const byteIndex = bitPos >>> 3;
    const bitOffset = bitPos & 7;
    const raw =
      (compressed[byteIndex] ?? 0) |
      ((compressed[byteIndex + 1] ?? 0) << 8) |
      ((compressed[byteIndex + 2] ?? 0) << 16);
    bitPos += count;
    return (raw >>> bitOffset) & ((1 << count) - 1);
  };

  const decodeSymbol = (huffman: HuffmanTable): number => {
    if (huffman.maxBits === 0) failMalformed();
    const byteIndex = bitPos >>> 3;
    const bitOffset = bitPos & 7;
    const raw =
      (compressed[byteIndex] ?? 0) |
      ((compressed[byteIndex + 1] ?? 0) << 8) |
      ((compressed[byteIndex + 2] ?? 0) << 16);
    const lookahead = (raw >>> bitOffset) & ((1 << huffman.maxBits) - 1);
    const entry = huffman.table[lookahead]!;
    if (entry < 0) failMalformed();
    const len = entry >>> 16;
    if (bitPos + len > totalBits) failMalformed();
    bitPos += len;
    return entry & 0xffff;
  };

  try {
    let bfinal: number;
    do {
      bfinal = readBits(1);
      const btype = readBits(2);
      if (btype === 0) {
        bitPos = (bitPos + 7) & ~7;
        const headerOffset = bitPos >>> 3;
        if (headerOffset + 4 > compressed.length) failMalformed();
        const blockLen = readUint16(compressed, headerOffset);
        const blockNlen = readUint16(compressed, headerOffset + 2);
        if ((blockLen ^ blockNlen) !== 0xffff) failMalformed();
        const dataStart = headerOffset + 4;
        const available = compressed.length - dataStart;
        if (outLen + Math.min(blockLen, available) > maxOutputBytes) {
          throw new EpubValidationError(tooLargeMessage, tooLargeCode);
        }
        if (blockLen > available) failMalformed();
        ensureOutputCapacity(blockLen);
        output.set(compressed.subarray(dataStart, dataStart + blockLen), outLen);
        outLen += blockLen;
        bitPos = (dataStart + blockLen) * 8;
        continue;
      }
      if (btype === 3) failMalformed();

      let litTable: HuffmanTable;
      let distTable: HuffmanTable;
      if (btype === 1) {
        ({ litTable, distTable } = getFixedHuffmanTables());
      } else {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        if (hlit > 286) failMalformed();

        const codeLengthLengths = new Uint8Array(19);
        for (let i = 0; i < hclen; i += 1) {
          codeLengthLengths[DEFLATE_CODE_LENGTH_ORDER[i]!] = readBits(3);
        }
        const codeLengthTable = buildHuffmanTable(codeLengthLengths, false, false);

        const totalCodes = hlit + hdist;
        const lengths = new Uint8Array(totalCodes);
        let index = 0;
        while (index < totalCodes) {
          const sym = decodeSymbol(codeLengthTable);
          if (sym < 16) {
            lengths[index] = sym;
            index += 1;
          } else if (sym === 16) {
            if (index === 0) failMalformed();
            const repeat = 3 + readBits(2);
            if (index + repeat > totalCodes) failMalformed();
            lengths.fill(lengths[index - 1]!, index, index + repeat);
            index += repeat;
          } else if (sym === 17) {
            const repeat = 3 + readBits(3);
            if (index + repeat > totalCodes) failMalformed();
            index += repeat;
          } else {
            const repeat = 11 + readBits(7);
            if (index + repeat > totalCodes) failMalformed();
            index += repeat;
          }
        }
        if (lengths[256]! === 0) failMalformed();
        litTable = buildHuffmanTable(lengths.subarray(0, hlit), true, false);
        distTable = buildHuffmanTable(lengths.subarray(hlit, totalCodes), true, true);
      }

      for (;;) {
        const sym = decodeSymbol(litTable);
        if (sym < 256) {
          ensureOutputCapacity(1);
          output[outLen] = sym;
          outLen += 1;
        } else if (sym === 256) {
          break;
        } else if (sym <= 285) {
          const lengthIndex = sym - 257;
          const copyLength =
            DEFLATE_LENGTH_BASE[lengthIndex]! + readBits(DEFLATE_LENGTH_EXTRA[lengthIndex]!);
          const distSym = decodeSymbol(distTable);
          if (distSym >= 30) failMalformed();
          const distance = DEFLATE_DIST_BASE[distSym]! + readBits(DEFLATE_DIST_EXTRA[distSym]!);
          if (distance > outLen) failMalformed();
          ensureOutputCapacity(copyLength);
          let src = outLen - distance;
          for (let i = 0; i < copyLength; i += 1) {
            output[outLen] = output[src]!;
            outLen += 1;
            src += 1;
          }
        } else {
          failMalformed();
        }
      }
    } while (bfinal === 0);
  } catch (error) {
    if (
      malformedMessage !== 'The EPUB container entry is malformed.' &&
      error instanceof EpubValidationError &&
      error.code === 'corrupted-archive'
    ) {
      throw new EpubValidationError(malformedMessage, 'corrupted-archive');
    }
    throw error;
  }

  return output.subarray(0, outLen);
}

async function readBoundedStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      total += result.value.byteLength;
      if (total > MAX_CONTAINER_XML_SIZE) {
        await reader.cancel().catch(() => {});
        throw new EpubValidationError('The EPUB container entry is too large.', 'too-large');
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function readXmlEntry(
  entry: EpubArchiveEntry,
  archiveOffset: number,
  fileSize: number,
  readRange: EpubRangeReader,
): Promise<Uint8Array> {
  const localHeader = await readRange(entry.localHeaderOffset, 30);
  requireRange(localHeader, 30, 'The EPUB container local header is truncated.', 'truncated');
  if (!hasSignature(localHeader, 0, ZIP_LOCAL_FILE_HEADER)) {
    throw new EpubValidationError(
      'The EPUB container local header is malformed.',
      'corrupted-archive',
    );
  }
  const localFlags = readUint16(localHeader, 6);
  const localMethod = readUint16(localHeader, 8);
  const nameLength = readUint16(localHeader, 26);
  const extraLength = readUint16(localHeader, 28);
  const headerTailLength = nameLength + extraLength;
  const dataOffset = entry.localHeaderOffset + 30 + headerTailLength;
  if (
    localMethod !== entry.compressionMethod ||
    dataOffset < entry.localHeaderOffset ||
    dataOffset + entry.compressedSize > archiveOffset ||
    dataOffset + entry.compressedSize > fileSize
  ) {
    throw new EpubValidationError('The EPUB container entry is truncated.', 'truncated');
  }
  if (localFlags & ZIP_ENCRYPTION_FLAGS) {
    throw new EpubValidationError(
      'The EPUB container entry is encrypted.',
      'unsupported-or-encrypted',
    );
  }

  // Container XML is deliberately bounded to one MiB above. Reading the local
  // filename, extra field, and compressed payload in one bounded range verifies
  // central-vs-local filename parity with JSZip while leaving large assets unread.
  const bodyLength = headerTailLength + entry.compressedSize;
  const body = await readRange(entry.localHeaderOffset + 30, bodyLength);
  requireRange(body, bodyLength, 'The EPUB container entry is truncated.', 'truncated');
  const localRawName = body.subarray(0, nameLength);
  if (!bytesEqual(localRawName, entry.rawName)) {
    throw new EpubValidationError(
      'The EPUB container local header is malformed.',
      'corrupted-archive',
    );
  }
  if (localFlags & 0x800) {
    decodeName(localRawName, true);
  }
  const compressed = body.subarray(headerTailLength);
  let uncompressed = compressed;
  if (entry.compressionMethod === 8) {
    let decompressor: DecompressionStream | undefined;
    if (typeof DecompressionStream !== 'undefined') {
      try {
        decompressor = new DecompressionStream('deflate-raw');
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
      }
    }
    try {
      if (decompressor) {
        const stream = new Blob([new Uint8Array(compressed).buffer as ArrayBuffer])
          .stream()
          .pipeThrough(decompressor);
        uncompressed = await readBoundedStream(stream);
      } else {
        // Older WebViews may lack support for raw DEFLATE.
        uncompressed = inflateRawBounded(compressed, MAX_CONTAINER_XML_SIZE);
      }
    } catch (error) {
      if (error instanceof EpubValidationError) throw error;
      throw new EpubValidationError('The EPUB container entry is malformed.', 'corrupted-archive');
    }
  }
  if (
    uncompressed.length !== entry.uncompressedSize ||
    uncompressed.length > MAX_CONTAINER_XML_SIZE
  ) {
    throw new EpubValidationError('The EPUB container entry is malformed.', 'corrupted-archive');
  }
  return uncompressed;
}

function createContainerRecords(
  packagePath: string,
  centralDirectory: Uint8Array,
  centralDirectoryOffset: number,
  entryCount: number,
): Uint8Array {
  const encoder = new TextEncoder();
  const name = encoder.encode(CONTAINER_PATH);
  const xml = encoder.encode(
    '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
      '<rootfiles><rootfile media-type="application/oebps-package+xml" full-path="' +
      packagePath +
      '"/></rootfiles></container>',
  );
  const crc = computeCrc32(xml);

  // Replace the old directory with the new entry, updated directory and end record.
  // Offsets to all original entries remain valid.
  const localSize = 30 + name.length + xml.length;
  const newEntryOffset = localSize + centralDirectory.length;
  const endOffset = newEntryOffset + 46 + name.length;
  const bytes = new Uint8Array(endOffset + ZIP_END_OF_CENTRAL_DIRECTORY_LENGTH);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, ZIP_LOCAL_FILE_HEADER, true);
  view.setUint16(4, 20, true);
  view.setUint16(12, 33, true); // January 1, 1980 in DOS date format.
  view.setUint32(14, crc, true);
  view.setUint32(18, xml.length, true);
  view.setUint32(22, xml.length, true);
  view.setUint16(26, name.length, true);
  bytes.set(name, 30);
  bytes.set(xml, 30 + name.length);
  bytes.set(centralDirectory, localSize);

  view.setUint32(newEntryOffset, ZIP_CENTRAL_DIRECTORY_ENTRY, true);
  view.setUint16(newEntryOffset + 4, 20, true);
  bytes.set(bytes.subarray(4, 30), newEntryOffset + 6);
  view.setUint32(newEntryOffset + 42, centralDirectoryOffset, true);
  bytes.set(name, newEntryOffset + 46);

  view.setUint32(endOffset, ZIP_END_OF_CENTRAL_DIRECTORY, true);
  view.setUint16(endOffset + 8, entryCount + 1, true);
  view.setUint16(endOffset + 10, entryCount + 1, true);
  view.setUint32(endOffset + 12, endOffset - localSize, true);
  view.setUint32(endOffset + 16, centralDirectoryOffset + localSize, true);
  return bytes;
}

async function findRecoveryPackage(
  entries: EpubArchiveEntry[],
  archiveOffset: number,
  fileSize: number,
  readRange: EpubRangeReader,
): Promise<{ packagePath: string; spineCount: number; linearSpineCount: number } | undefined> {
  const candidates = entries.filter((entry) => /\.opf$/i.test(entry.name));
  const entry = candidates[0];
  if (
    candidates.length !== 1 ||
    !entry ||
    !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(entry.name) ||
    entry.compressedSize > MAX_CONTAINER_XML_SIZE ||
    entry.uncompressedSize > MAX_CONTAINER_XML_SIZE ||
    typeof DOMParser === 'undefined'
  ) {
    return;
  }

  const bytes = await readXmlEntry(entry, archiveOffset, fileSize, readRange);
  const counts = parseValidPackageSpineCount(bytes, entry.name, entries, true);
  if (counts !== null) {
    return {
      packagePath: entry.name,
      spineCount: counts.spineCount,
      linearSpineCount: counts.linearSpineCount,
    };
  }
}

interface ZipArchiveSizeLimits {
  maxFileSize: number;
  maxExpandedSize: number;
}

const SINGLE_EPUB_SIZE_LIMITS: ZipArchiveSizeLimits = {
  maxFileSize: MAX_EPUB_FILE_SIZE,
  maxExpandedSize: MAX_EPUB_EXPANDED_SIZE,
};

const CHAPTER_ARCHIVE_SIZE_LIMITS: ZipArchiveSizeLimits = {
  maxFileSize: MAX_CHAPTER_ARCHIVE_FILE_SIZE,
  maxExpandedSize: MAX_CHAPTER_ARCHIVE_EXPANDED_SIZE,
};

interface InspectedZipArchive {
  centralDirectory: Uint8Array;
  centralDirectoryOffset: number;
  entryCount: number;
  archiveEntries: EpubArchiveEntry[];
  totalExpandedSize: number;
  maxEntryUncompressedSize: number;
  readBufferedRange: EpubRangeReader;
}

async function inspectZipArchive(
  fileSize: number,
  readRange: EpubRangeReader,
  limits: ZipArchiveSizeLimits = SINGLE_EPUB_SIZE_LIMITS,
): Promise<InspectedZipArchive> {
  if (!Number.isSafeInteger(fileSize) || fileSize < ZIP_END_OF_CENTRAL_DIRECTORY_LENGTH) {
    throw new EpubValidationError(
      'The downloaded EPUB is empty or too small.',
      'empty-or-too-small',
    );
  }
  if (fileSize > limits.maxFileSize) {
    throw new EpubValidationError('The downloaded EPUB is too large.', 'too-large');
  }

  const headLength = Math.min(fileSize, INITIAL_READ_SIZE);
  const tailLength = Math.min(fileSize, ZIP_TAIL_READ_SIZE);
  const tailOffset = fileSize - tailLength;
  const tailRead = readRange(tailOffset, tailLength);
  const [head, tail] = await Promise.all([
    tailOffset === 0
      ? tailRead.then((bytes) => bytes.subarray(0, headLength))
      : readRange(0, headLength),
    tailRead,
  ]);
  requireRange(head, headLength, 'The downloaded EPUB is truncated.', 'truncated');
  requireRange(tail, tailLength, 'The EPUB ZIP end record is truncated.', 'truncated');

  const readBufferedRange: EpubRangeReader = (offset, length) => {
    if (offset >= 0 && offset + length <= head.length) {
      return Promise.resolve(head.subarray(offset, offset + length));
    }
    if (offset >= tailOffset && offset + length <= fileSize) {
      const start = offset - tailOffset;
      return Promise.resolve(tail.subarray(start, start + length));
    }
    return readRange(offset, length);
  };

  let endOffset = -1;
  for (let offset = tail.length - ZIP_END_OF_CENTRAL_DIRECTORY_LENGTH; offset >= 0; offset -= 1) {
    if (!hasSignature(tail, offset, ZIP_END_OF_CENTRAL_DIRECTORY)) continue;
    const commentLength = readUint16(tail, offset + 20);
    if (offset + ZIP_END_OF_CENTRAL_DIRECTORY_LENGTH + commentLength === tail.length) {
      endOffset = offset;
      break;
    }
  }
  if (endOffset < 0) {
    throw new EpubValidationError('The EPUB ZIP end record is missing.', 'corrupted-archive');
  }
  for (let offset = endOffset + 1; offset <= tail.length - 4; offset += 1) {
    if (hasSignature(tail, offset, ZIP_END_OF_CENTRAL_DIRECTORY)) {
      throw new EpubValidationError(
        'The EPUB ZIP central directory is invalid.',
        'corrupted-archive',
      );
    }
  }
  if (!hasSignature(head, 0, ZIP_LOCAL_FILE_HEADER)) {
    throw new EpubValidationError('The downloaded file is not an EPUB container.', 'not-epub');
  }

  const eocdOffset = tailOffset + endOffset;
  let diskNumber = readUint16(tail, endOffset + 4);
  let centralDirectoryDisk = readUint16(tail, endOffset + 6);
  let entriesOnDisk = readUint16(tail, endOffset + 8);
  let entries = readUint16(tail, endOffset + 10);
  let centralDirectorySize = readUint32(tail, endOffset + 12);
  let centralDirectoryOffset = readUint32(tail, endOffset + 16);
  let centralDirectoryEnd = eocdOffset;

  const needsZip64End =
    diskNumber === 0xffff ||
    centralDirectoryDisk === 0xffff ||
    entriesOnDisk === 0xffff ||
    entries === 0xffff ||
    centralDirectorySize === 0xffffffff ||
    centralDirectoryOffset === 0xffffffff;
  const minZip64Tail =
    ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR_LENGTH +
    ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY_MIN_LENGTH;

  if (needsZip64End) {
    if (eocdOffset < minZip64Tail) {
      throw new EpubValidationError('The EPUB ZIP end record is missing.', 'corrupted-archive');
    }
    const locatorTailStart = Math.max(
      0,
      endOffset - ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR_LENGTH + 1,
    );
    for (let offset = locatorTailStart; offset <= tail.length - 4; offset += 1) {
      if (hasSignature(tail, offset, ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR)) {
        throw new EpubValidationError(
          'The EPUB ZIP central directory is invalid.',
          'corrupted-archive',
        );
      }
    }
    const locatorOffset = eocdOffset - ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR_LENGTH;
    const locator = await readBufferedRange(
      locatorOffset,
      ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR_LENGTH,
    );
    requireRange(
      locator,
      ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR_LENGTH,
      'The EPUB ZIP end record is truncated.',
      'truncated',
    );
    if (!hasSignature(locator, 0, ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR)) {
      throw new EpubValidationError('The EPUB ZIP end record is missing.', 'corrupted-archive');
    }

    const zip64DiskNumber = readUint32(locator, 4);
    const zip64EndOffset = readUint64(locator, 8);
    const totalDisks = readUint32(locator, 16);
    if (zip64DiskNumber !== 0 || totalDisks > 1) {
      throw new EpubValidationError(
        'The EPUB uses an unsupported ZIP layout.',
        'unsupported-or-encrypted',
      );
    }
    if (zip64EndOffset > locatorOffset - ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY_MIN_LENGTH) {
      throw new EpubValidationError(
        'The EPUB ZIP central directory is invalid.',
        'corrupted-archive',
      );
    }

    const zip64End = await readBufferedRange(
      zip64EndOffset,
      ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY_MIN_LENGTH,
    );
    requireRange(
      zip64End,
      ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY_MIN_LENGTH,
      'The EPUB ZIP end record is truncated.',
      'truncated',
    );
    if (!hasSignature(zip64End, 0, ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY)) {
      throw new EpubValidationError('The EPUB ZIP end record is missing.', 'corrupted-archive');
    }

    const zip64EndSize = readUint64(zip64End, 4);
    if (
      zip64EndSize !== 44 ||
      locatorOffset - zip64EndOffset !== ZIP_ZIP64_END_OF_CENTRAL_DIRECTORY_MIN_LENGTH
    ) {
      throw new EpubValidationError(
        'The EPUB ZIP central directory is invalid.',
        'corrupted-archive',
      );
    }
    const zip64Disk = readUint32(zip64End, 16);
    const zip64CentralDirectoryDisk = readUint32(zip64End, 20);
    const zip64EntriesOnDisk = readUint64(zip64End, 24);
    const zip64Entries = readUint64(zip64End, 32);
    const zip64CentralDirectorySize = readUint64(zip64End, 40);
    const zip64CentralDirectoryOffset = readUint64(zip64End, 48);

    if (
      (diskNumber !== 0xffff && diskNumber !== zip64Disk) ||
      (centralDirectoryDisk !== 0xffff && centralDirectoryDisk !== zip64CentralDirectoryDisk) ||
      (entriesOnDisk !== 0xffff && entriesOnDisk !== zip64EntriesOnDisk) ||
      (entries !== 0xffff && entries !== zip64Entries) ||
      (centralDirectorySize !== 0xffffffff && centralDirectorySize !== zip64CentralDirectorySize) ||
      (centralDirectoryOffset !== 0xffffffff &&
        centralDirectoryOffset !== zip64CentralDirectoryOffset)
    ) {
      throw new EpubValidationError(
        'The EPUB ZIP central directory is invalid.',
        'corrupted-archive',
      );
    }

    diskNumber = zip64Disk;
    centralDirectoryDisk = zip64CentralDirectoryDisk;
    entriesOnDisk = zip64EntriesOnDisk;
    entries = zip64Entries;
    centralDirectorySize = zip64CentralDirectorySize;
    centralDirectoryOffset = zip64CentralDirectoryOffset;
    centralDirectoryEnd = zip64EndOffset;
  }

  if (
    diskNumber !== 0 ||
    centralDirectoryDisk !== 0 ||
    entriesOnDisk !== entries ||
    entries === 0 ||
    entries > MAX_EPUB_ENTRIES ||
    centralDirectorySize > MAX_EPUB_CENTRAL_DIRECTORY_SIZE ||
    centralDirectorySize < entries * 46 ||
    centralDirectoryOffset > centralDirectoryEnd ||
    centralDirectorySize !== centralDirectoryEnd - centralDirectoryOffset
  ) {
    throw new EpubValidationError(
      'The EPUB ZIP central directory is invalid.',
      'corrupted-archive',
    );
  }

  const centralDirectory = await readBufferedRange(centralDirectoryOffset, centralDirectorySize);
  requireRange(
    centralDirectory,
    centralDirectorySize,
    'The EPUB central directory is truncated.',
    'truncated',
  );
  const parsedDirectory = parseCentralDirectory(
    centralDirectory,
    entries,
    centralDirectoryOffset,
    limits.maxExpandedSize,
  );

  return {
    centralDirectory,
    centralDirectoryOffset,
    entryCount: entries,
    archiveEntries: parsedDirectory.entries,
    totalExpandedSize: parsedDirectory.totalExpandedSize,
    maxEntryUncompressedSize: parsedDirectory.maxEntryUncompressedSize,
    readBufferedRange,
  };
}

export interface ValidatedEpubArchive {
  repaired?: Uint8Array;
  spineCount: number | null;
  linearSpineCount: number | null;
}

export interface ValidateEpubArchiveOptions {
  allowContainerRecovery?: boolean;
  includeMetadata?: boolean;
}

export interface PreparedDownloadedEpub {
  bytes?: Uint8Array;
  transferredSize: number;
  spineCount: number | null;
  linearSpineCount: number | null;
}

async function validateTopLevelEpub(
  inspected: InspectedZipArchive,
  fileSize: number,
  allowContainerRecovery: boolean,
): Promise<ValidatedEpubArchive> {
  const {
    centralDirectory,
    centralDirectoryOffset,
    entryCount: entries,
    archiveEntries,
    readBufferedRange,
  } = inspected;
  const mimetype = archiveEntries.find((entry) => entry.name === 'mimetype');
  const container = archiveEntries.find((entry) => entry.name === CONTAINER_PATH);
  if (!container) {
    const error = new EpubValidationError(
      'The EPUB is missing its required container files.',
      'missing-container',
    );
    if (
      !allowContainerRecovery ||
      !mimetype ||
      fileSize > MAX_REPAIR_FILE_SIZE ||
      entries >= MAX_EPUB_ENTRIES
    ) {
      throw error;
    }
    await validateMimetypeEntry(mimetype, centralDirectoryOffset, readBufferedRange);
    const recovery = await findRecoveryPackage(
      archiveEntries,
      centralDirectoryOffset,
      fileSize,
      readBufferedRange,
    );
    if (!recovery) throw error;

    const records = createContainerRecords(
      recovery.packagePath,
      centralDirectory,
      centralDirectoryOffset,
      entries,
    );
    const repaired = new Uint8Array(centralDirectoryOffset + records.length);
    const prefix = await readBufferedRange(0, centralDirectoryOffset);
    requireRange(prefix, centralDirectoryOffset, 'The downloaded EPUB is truncated.', 'truncated');
    repaired.set(prefix);
    repaired.set(records, centralDirectoryOffset);
    return {
      repaired,
      spineCount: recovery.spineCount,
      linearSpineCount: recovery.linearSpineCount,
    };
  }

  if (
    container.name.endsWith('/') ||
    container.uncompressedSize === 0 ||
    container.uncompressedSize > MAX_CONTAINER_XML_SIZE ||
    container.compressedSize > MAX_CONTAINER_XML_SIZE + 1024
  ) {
    throw new EpubValidationError('The EPUB container.xml entry is invalid.', 'corrupted-archive');
  }
  if (mimetype) {
    await validateMimetypeEntry(mimetype, centralDirectoryOffset, readBufferedRange);
  }
  const xml = await readXmlEntry(container, centralDirectoryOffset, fileSize, readBufferedRange);
  const rootfile = validateContainerXml(xml);
  if (!mimetype) {
    const counts = await validateRootfilePackage(
      rootfile,
      archiveEntries,
      centralDirectoryOffset,
      fileSize,
      readBufferedRange,
    );
    return { spineCount: counts.spineCount, linearSpineCount: counts.linearSpineCount };
  }
  const counts = await inspectRootfileSpineCount(
    rootfile,
    archiveEntries,
    centralDirectoryOffset,
    fileSize,
    readBufferedRange,
  );
  return {
    spineCount: counts?.spineCount ?? null,
    linearSpineCount: counts?.linearSpineCount ?? null,
  };
}

function sanitizeTargetFileName(fileName: string | null | undefined): string | null {
  if (!fileName) return null;
  const tail = /[\\/]/.test(fileName)
    ? (fileName.split(/[\\/]/).at(-1) ?? '')
    : fileName.replace(/^[A-Za-z]:/, '');
  const cleaned = [...tail]
    .filter((character) => {
      const code = character.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return null;
  return cleaned.normalize('NFC');
}

function normalizePositiveByteSize(byteSize: number | null | undefined): number | null {
  return typeof byteSize === 'number' && Number.isSafeInteger(byteSize) && byteSize > 0
    ? byteSize
    : null;
}

function hasNonPrimaryEpubIndex(target?: EpubArchiveTarget): boolean {
  return (
    target?.epubIndex !== undefined &&
    target.epubIndex !== null &&
    (!Number.isSafeInteger(target.epubIndex) || target.epubIndex !== 0)
  );
}

function isKnownMultiEpubTarget(target?: EpubArchiveTarget): boolean {
  return Boolean(target?.multiEpub) || Boolean(target?.ambiguous) || hasNonPrimaryEpubIndex(target);
}

export function buildBookArchiveTarget(
  book: ArchiveTargetBookLike,
  catalogBooks: readonly ArchiveTargetBookLike[] = [],
): EpubArchiveTarget {
  const chapterSiblings = catalogBooks.filter(
    (item) =>
      item.remoteAvailable !== false &&
      item.serverId === book.serverId &&
      item.chapterId === book.chapterId &&
      item.id !== book.id,
  );
  const singleChapterBookId = `${book.serverId}:${book.seriesId}:${book.chapterId}`;
  const multiEpub =
    chapterSiblings.length > 0 ||
    book.id !== singleChapterBookId ||
    hasNonPrimaryEpubIndex({ epubIndex: book.chapterEpubIndex });
  const exactBookName = sanitizeTargetFileName(book.fileName);
  const normalizedBookName = exactBookName?.toLowerCase() ?? null;
  const expectedByteSize = normalizePositiveByteSize(book.remoteFileSize ?? book.fileSize);
  let caseVariantBasename = false;
  const ambiguous = chapterSiblings.some((sibling) => {
    const exactSiblingName = sanitizeTargetFileName(sibling.fileName);
    const siblingName = exactSiblingName?.toLowerCase() ?? null;
    const siblingByteSize = normalizePositiveByteSize(sibling.remoteFileSize ?? sibling.fileSize);
    if (normalizedBookName !== null) {
      if (exactSiblingName === exactBookName) {
        return true;
      }
      if (siblingName === normalizedBookName) {
        caseVariantBasename = true;
        return (
          expectedByteSize === null ||
          siblingByteSize === null ||
          expectedByteSize === siblingByteSize
        );
      }
      return false;
    }
    return (
      expectedByteSize === null || siblingByteSize === null || expectedByteSize === siblingByteSize
    );
  });
  return {
    fileName: book.fileName,
    expectedByteSize,
    epubIndex: book.chapterEpubIndex ?? 0,
    ...(multiEpub ? { multiEpub: true } : {}),
    ...(ambiguous ? { ambiguous: true } : {}),
    ...(caseVariantBasename ? { caseVariantBasename: true } : {}),
  };
}

function entryBasename(entryName: string): string {
  return (entryName.split('/').at(-1) ?? '').normalize('NFC');
}

function selectBasenameMatches(
  candidates: EpubArchiveEntry[],
  expectedSize: number | null,
  requireKnownSizeMatch: boolean,
): EpubArchiveEntry {
  if (!requireKnownSizeMatch) {
    if (candidates.length === 1) return candidates[0]!;
    throw new EpubValidationError(
      'The downloaded chapter archive could not be matched unambiguously to the requested EPUB file.',
      'not-epub',
    );
  }
  if (expectedSize === null) {
    throw new EpubValidationError(
      'The downloaded chapter archive could not be matched unambiguously to the requested EPUB file.',
      'not-epub',
    );
  }
  const narrowed = candidates.filter((entry) => entry.uncompressedSize === expectedSize);
  if (narrowed.length === 1) return narrowed[0]!;
  if (narrowed.length > 1) {
    throw new EpubValidationError(
      'The downloaded chapter archive could not be matched unambiguously to the requested EPUB file.',
      'not-epub',
    );
  }
  throw new EpubValidationError(
    'The downloaded chapter archive did not include the requested EPUB file.',
    'not-epub',
  );
}

function selectTargetEpubEntry(
  epubEntries: EpubArchiveEntry[],
  target?: EpubArchiveTarget,
): EpubArchiveEntry {
  if (target?.ambiguous) {
    throw new EpubValidationError(
      'The downloaded chapter archive could not be matched unambiguously to the requested EPUB file.',
      'not-epub',
    );
  }
  const wantedName = sanitizeTargetFileName(target?.fileName);
  const expectedSize = normalizePositiveByteSize(target?.expectedByteSize);
  const requiresDisambiguation = isKnownMultiEpubTarget(target) || epubEntries.length > 1;
  const requireBasenameSizeMatch = Boolean(target?.caseVariantBasename);

  if (wantedName !== null) {
    const exactMatches = epubEntries.filter((entry) => entryBasename(entry.name) === wantedName);
    if (exactMatches.length > 0) {
      return selectBasenameMatches(exactMatches, expectedSize, requireBasenameSizeMatch);
    }

    const lowerWanted = wantedName.toLowerCase();
    const caseMatches = epubEntries.filter(
      (entry) => entryBasename(entry.name).toLowerCase() === lowerWanted,
    );
    if (caseMatches.length > 0) {
      return selectBasenameMatches(caseMatches, expectedSize, requireBasenameSizeMatch);
    }

    throw new EpubValidationError(
      'The downloaded chapter archive did not include the requested EPUB file.',
      'not-epub',
    );
  }

  if (expectedSize !== null) {
    const sizeMatches = epubEntries.filter((entry) => entry.uncompressedSize === expectedSize);
    if (sizeMatches.length === 1) return sizeMatches[0]!;
    if (sizeMatches.length > 1) {
      throw new EpubValidationError(
        'The downloaded chapter archive could not be matched unambiguously to the requested EPUB file.',
        'not-epub',
      );
    }
    throw new EpubValidationError(
      'The downloaded chapter archive did not include the requested EPUB file.',
      'not-epub',
    );
  }

  if (!requiresDisambiguation && epubEntries.length === 1) {
    return epubEntries[0]!;
  }

  throw new EpubValidationError(
    'The downloaded chapter archive could not be matched unambiguously to the requested EPUB file.',
    'not-epub',
  );
}

async function inflateRawStreamBounded(
  dataOffset: number,
  compressedSize: number,
  maxOutputBytes: number,
  readRange: EpubRangeReader,
  onChunk: EpubExtractedChunkConsumer,
  tooLargeMessage: string,
  tooLargeCode: EpubValidationErrorCode,
  malformedMessage: string,
): Promise<number> {
  if (!Number.isSafeInteger(compressedSize) || compressedSize <= 0) {
    throw new EpubValidationError(malformedMessage, 'corrupted-archive');
  }

  const inputWindowCap = Math.min(compressedSize, DEFLATE_FALLBACK_INPUT_WINDOW_BYTES);
  const inBuf = new Uint8Array(inputWindowCap + 16);
  let fileReadOffset = 0;
  let bufByteLen = 0;
  let bitPos = 0;

  const emitCap = Math.min(DEFLATE_FALLBACK_OUTPUT_CHUNK_BYTES, Math.max(258, maxOutputBytes));
  const outBuf = new Uint8Array(DEFLATE_WINDOW_BYTES + emitCap);
  let emitStart = 0;
  let outPos = 0;
  let totalProduced = 0;

  const failMalformed = (): never => {
    throw new EpubValidationError(malformedMessage, 'corrupted-archive');
  };

  const failTooLarge = (): never => {
    throw new EpubValidationError(tooLargeMessage, tooLargeCode);
  };

  const refillInput = async (): Promise<void> => {
    const byteIndex = bitPos >>> 3;
    const bitOffset = bitPos & 7;
    const remaining = bufByteLen - byteIndex;
    if (remaining > 0 && byteIndex > 0) {
      inBuf.copyWithin(0, byteIndex, bufByteLen);
    }
    bufByteLen = remaining;
    bitPos = bitOffset;
    const maxChunk = Math.min(
      DEFLATE_FALLBACK_INPUT_WINDOW_BYTES,
      inBuf.length - bufByteLen,
      compressedSize - fileReadOffset,
    );
    if (maxChunk > 0) {
      const chunk = await readRange(dataOffset + fileReadOffset, maxChunk);
      requireRange(chunk, maxChunk, 'The downloaded chapter archive is truncated.', 'truncated');
      inBuf.set(chunk, bufByteLen);
      bufByteLen += maxChunk;
      fileReadOffset += maxChunk;
    }
    if (bufByteLen < inBuf.length) {
      inBuf.fill(0, bufByteLen, Math.min(inBuf.length, bufByteLen + 4));
    }
  };

  const flushPendingOutput = async (): Promise<void> => {
    if (outPos <= emitStart) return;
    const chunk = outBuf.slice(emitStart, outPos);
    const keep = Math.min(outPos, DEFLATE_WINDOW_BYTES);
    if (keep > 0 && outPos > keep) {
      outBuf.copyWithin(0, outPos - keep, outPos);
    }
    outPos = keep;
    emitStart = keep;
    await onChunk(chunk);
  };

  const readBits = (count: number): number => {
    if (count === 0) return 0;
    if (bitPos + count > bufByteLen * 8) failMalformed();
    const byteIndex = bitPos >>> 3;
    const bitOffset = bitPos & 7;
    const b0 = inBuf[byteIndex]!;
    const b1 = byteIndex + 1 < bufByteLen ? inBuf[byteIndex + 1]! : 0;
    const b2 = byteIndex + 2 < bufByteLen ? inBuf[byteIndex + 2]! : 0;
    const raw = b0 | (b1 << 8) | (b2 << 16);
    bitPos += count;
    return (raw >>> bitOffset) & ((1 << count) - 1);
  };

  const decodeSymbol = (huffman: HuffmanTable): number => {
    if (huffman.maxBits === 0) failMalformed();
    const byteIndex = bitPos >>> 3;
    if (byteIndex >= bufByteLen) failMalformed();
    const bitOffset = bitPos & 7;
    const b0 = inBuf[byteIndex]!;
    const b1 = byteIndex + 1 < bufByteLen ? inBuf[byteIndex + 1]! : 0;
    const b2 = byteIndex + 2 < bufByteLen ? inBuf[byteIndex + 2]! : 0;
    const raw = b0 | (b1 << 8) | (b2 << 16);
    const lookahead = (raw >>> bitOffset) & ((1 << huffman.maxBits) - 1);
    const entry = huffman.table[lookahead]!;
    if (entry < 0) failMalformed();
    const len = entry >>> 16;
    if (bitPos + len > bufByteLen * 8) failMalformed();
    bitPos += len;
    return entry & 0xffff;
  };

  await refillInput();

  try {
    let bfinal: number;
    do {
      if (bufByteLen - (bitPos >>> 3) < 2 && fileReadOffset < compressedSize) {
        await refillInput();
      }
      bfinal = readBits(1);
      const btype = readBits(2);
      if (btype === 0) {
        bitPos = (bitPos + 7) & ~7;
        if (bufByteLen - (bitPos >>> 3) < 4 && fileReadOffset < compressedSize) {
          await refillInput();
        }
        const headerOffset = bitPos >>> 3;
        if (headerOffset + 4 > bufByteLen) failMalformed();
        const blockLen = readUint16(inBuf, headerOffset);
        const blockNlen = readUint16(inBuf, headerOffset + 2);
        if ((blockLen ^ blockNlen) !== 0xffff) failMalformed();
        const dataStart = headerOffset + 4;
        bitPos = dataStart * 8;
        const available = bufByteLen - dataStart + (compressedSize - fileReadOffset);
        if (totalProduced + Math.min(blockLen, available) > maxOutputBytes) {
          failTooLarge();
        }
        if (blockLen > available) failMalformed();
        let remainingBlock = blockLen;
        while (remainingBlock > 0) {
          if (bitPos >>> 3 >= bufByteLen) {
            await refillInput();
          }
          const srcStart = bitPos >>> 3;
          if (srcStart >= bufByteLen) failMalformed();
          if (outPos - emitStart >= emitCap) {
            await flushPendingOutput();
          }
          const step = Math.min(
            remainingBlock,
            bufByteLen - srcStart,
            emitCap - (outPos - emitStart),
          );
          outBuf.set(inBuf.subarray(srcStart, srcStart + step), outPos);
          outPos += step;
          totalProduced += step;
          bitPos = (srcStart + step) * 8;
          remainingBlock -= step;
          if (outPos - emitStart >= emitCap) {
            await flushPendingOutput();
          }
        }
        continue;
      }
      if (btype === 3) failMalformed();

      let litTable: HuffmanTable;
      let distTable: HuffmanTable;
      if (btype === 1) {
        ({ litTable, distTable } = getFixedHuffmanTables());
      } else {
        if (bufByteLen - (bitPos >>> 3) < 4 && fileReadOffset < compressedSize) {
          await refillInput();
        }
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        if (hlit > 286) failMalformed();

        if (bufByteLen - (bitPos >>> 3) < 10 && fileReadOffset < compressedSize) {
          await refillInput();
        }
        const codeLengthLengths = new Uint8Array(19);
        for (let i = 0; i < hclen; i += 1) {
          codeLengthLengths[DEFLATE_CODE_LENGTH_ORDER[i]!] = readBits(3);
        }
        const codeLengthTable = buildHuffmanTable(codeLengthLengths, false, false);

        const totalCodes = hlit + hdist;
        const lengths = new Uint8Array(totalCodes);
        let index = 0;
        while (index < totalCodes) {
          if (bufByteLen - (bitPos >>> 3) < 4 && fileReadOffset < compressedSize) {
            await refillInput();
          }
          const sym = decodeSymbol(codeLengthTable);
          if (sym < 16) {
            lengths[index] = sym;
            index += 1;
          } else if (sym === 16) {
            if (index === 0) failMalformed();
            const repeat = 3 + readBits(2);
            if (index + repeat > totalCodes) failMalformed();
            lengths.fill(lengths[index - 1]!, index, index + repeat);
            index += repeat;
          } else if (sym === 17) {
            const repeat = 3 + readBits(3);
            if (index + repeat > totalCodes) failMalformed();
            index += repeat;
          } else {
            const repeat = 11 + readBits(7);
            if (index + repeat > totalCodes) failMalformed();
            index += repeat;
          }
        }
        if (lengths[256]! === 0) failMalformed();
        litTable = buildHuffmanTable(lengths.subarray(0, hlit), true, false);
        distTable = buildHuffmanTable(lengths.subarray(hlit, totalCodes), true, true);
      }

      for (;;) {
        if (bufByteLen - (bitPos >>> 3) < 8 && fileReadOffset < compressedSize) {
          await refillInput();
        }
        const sym = decodeSymbol(litTable);
        if (sym < 256) {
          if (totalProduced + 1 > maxOutputBytes) failTooLarge();
          if (outPos - emitStart >= emitCap) {
            await flushPendingOutput();
          }
          outBuf[outPos] = sym;
          outPos += 1;
          totalProduced += 1;
          if (outPos - emitStart >= emitCap) {
            await flushPendingOutput();
          }
        } else if (sym === 256) {
          break;
        } else if (sym <= 285) {
          const lengthIndex = sym - 257;
          const copyLength =
            DEFLATE_LENGTH_BASE[lengthIndex]! + readBits(DEFLATE_LENGTH_EXTRA[lengthIndex]!);
          const distSym = decodeSymbol(distTable);
          if (distSym >= 30) failMalformed();
          const distance = DEFLATE_DIST_BASE[distSym]! + readBits(DEFLATE_DIST_EXTRA[distSym]!);
          if (distance > outPos) failMalformed();
          if (totalProduced + copyLength > maxOutputBytes) failTooLarge();
          if (outPos - emitStart + copyLength > emitCap) {
            await flushPendingOutput();
          }
          let src = outPos - distance;
          for (let i = 0; i < copyLength; i += 1) {
            outBuf[outPos] = outBuf[src]!;
            outPos += 1;
            src += 1;
          }
          totalProduced += copyLength;
          if (outPos - emitStart >= emitCap) {
            await flushPendingOutput();
          }
        } else {
          failMalformed();
        }
      }
    } while (bfinal === 0);

    const consumedBytes = fileReadOffset - bufByteLen + ((bitPos + 7) >>> 3);
    if (consumedBytes !== compressedSize) {
      failMalformed();
    }
    await flushPendingOutput();
  } catch (error) {
    if (
      error instanceof EpubValidationError &&
      error.code === 'corrupted-archive' &&
      error.message === 'The EPUB container entry is malformed.'
    ) {
      throw new EpubValidationError(malformedMessage, 'corrupted-archive');
    }
    throw error;
  }

  return totalProduced;
}

export async function inflateBoundedEntry(
  dataOffset: number,
  compressedSize: number,
  expectedUncompressedSize: number,
  readRange: EpubRangeReader,
  onChunk: EpubExtractedChunkConsumer,
): Promise<void> {
  let decompressor: DecompressionStream | undefined;
  if (typeof DecompressionStream !== 'undefined') {
    try {
      decompressor = new DecompressionStream('deflate-raw');
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  if (!decompressor) {
    const totalProduced = await inflateRawStreamBounded(
      dataOffset,
      compressedSize,
      Math.max(0, Math.min(expectedUncompressedSize, MAX_EPUB_FILE_SIZE)),
      readRange,
      onChunk,
      'The extracted EPUB exceeds its declared size.',
      'expanded-too-large',
      'The chapter archive entry could not be extracted.',
    );
    if (totalProduced !== expectedUncompressedSize) {
      throw new EpubValidationError(
        'The extracted EPUB size did not match the chapter archive.',
        'corrupted-archive',
      );
    }
    return;
  }

  let readPosition = 0;
  const compressedStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (readPosition >= compressedSize) {
        controller.close();
        return;
      }
      const chunkLength = Math.min(ARCHIVE_READ_CHUNK_SIZE, compressedSize - readPosition);
      const chunk = await readRange(dataOffset + readPosition, chunkLength);
      requireRange(chunk, chunkLength, 'The downloaded chapter archive is truncated.', 'truncated');
      readPosition += chunkLength;
      controller.enqueue(chunk);
    },
  });

  const decompressedStream = compressedStream.pipeThrough(
    decompressor as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
  );
  const reader = decompressedStream.getReader();
  let total = 0;
  try {
    for (;;) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (error) {
        if (error instanceof EpubValidationError) throw error;
        throw new EpubValidationError(
          'The chapter archive entry could not be extracted.',
          'corrupted-archive',
        );
      }
      if (result.done) break;
      const chunk = result.value;
      if (chunk.byteLength === 0) continue;
      total += chunk.byteLength;
      if (total > expectedUncompressedSize || total > MAX_EPUB_FILE_SIZE) {
        await reader.cancel().catch(() => {});
        throw new EpubValidationError(
          'The extracted EPUB exceeds its declared size.',
          'expanded-too-large',
        );
      }
      try {
        await onChunk(chunk);
      } catch (sinkError) {
        await reader.cancel().catch(() => {});
        throw sinkError;
      }
    }
  } finally {
    reader.releaseLock();
  }

  if (total !== expectedUncompressedSize) {
    throw new EpubValidationError(
      'The extracted EPUB size did not match the chapter archive.',
      'corrupted-archive',
    );
  }
}

async function streamExtractArchiveEntry(
  entry: EpubArchiveEntry,
  archiveOffset: number,
  fileSize: number,
  readRange: EpubRangeReader,
  onChunk: EpubExtractedChunkConsumer,
): Promise<number> {
  if (entry.uncompressedSize < ZIP_END_OF_CENTRAL_DIRECTORY_LENGTH) {
    throw new EpubValidationError(
      'The extracted EPUB is empty or too small.',
      'empty-or-too-small',
    );
  }
  if (
    entry.uncompressedSize > MAX_EPUB_FILE_SIZE ||
    entry.compressedSize > MAX_EPUB_FILE_SIZE + DEFLATE_FALLBACK_INPUT_WINDOW_BYTES
  ) {
    throw new EpubValidationError('The extracted EPUB is too large.', 'too-large');
  }

  const localHeader = await readRange(entry.localHeaderOffset, 30);
  requireRange(localHeader, 30, 'The chapter archive local header is truncated.', 'truncated');
  if (!hasSignature(localHeader, 0, ZIP_LOCAL_FILE_HEADER)) {
    throw new EpubValidationError(
      'The chapter archive local header is malformed.',
      'corrupted-archive',
    );
  }
  const localFlags = readUint16(localHeader, 6);
  const localMethod = readUint16(localHeader, 8);
  const localCrc32 = readUint32(localHeader, 14);
  const localCompressedSize = readUint32(localHeader, 18);
  const localUncompressedSize = readUint32(localHeader, 22);
  const nameLength = readUint16(localHeader, 26);
  const extraLength = readUint16(localHeader, 28);
  const dataOffset = entry.localHeaderOffset + 30 + nameLength + extraLength;
  if (localFlags & ZIP_ENCRYPTION_FLAGS) {
    throw new EpubValidationError(
      'The chapter archive contains an encrypted entry.',
      'unsupported-or-encrypted',
    );
  }
  const hasDataDescriptor = Boolean(localFlags & 0x08);
  if (
    localMethod !== entry.compressionMethod ||
    (localMethod !== 0 && localMethod !== 8) ||
    (!hasDataDescriptor &&
      (localCrc32 !== entry.crc32 ||
        (localCompressedSize !== 0xffffffff && localCompressedSize !== entry.compressedSize) ||
        (localUncompressedSize !== 0xffffffff &&
          localUncompressedSize !== entry.uncompressedSize))) ||
    nameLength === 0 ||
    dataOffset < entry.localHeaderOffset ||
    dataOffset + entry.compressedSize > archiveOffset ||
    dataOffset + entry.compressedSize > fileSize
  ) {
    throw new EpubValidationError(
      'The chapter archive entry header is invalid.',
      'corrupted-archive',
    );
  }

  const localNameBytes = await readRange(entry.localHeaderOffset + 30, nameLength);
  requireRange(
    localNameBytes,
    nameLength,
    'The chapter archive entry name is truncated.',
    'truncated',
  );
  if (!bytesEqual(localNameBytes, entry.rawName)) {
    throw new EpubValidationError(
      'The chapter archive local header is malformed.',
      'corrupted-archive',
    );
  }
  const localName = decodeName(localNameBytes, Boolean(localFlags & 0x800));
  validatePath(localName);

  let rollingCrc = CRC32_INITIAL;
  let totalBytes = 0;
  const handleChunk: EpubExtractedChunkConsumer = async (chunk) => {
    if (chunk.byteLength === 0) return;
    rollingCrc = updateCrc32(rollingCrc, chunk);
    totalBytes += chunk.byteLength;
    await onChunk(chunk);
  };

  if (entry.compressionMethod === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw new EpubValidationError(
        'The stored chapter archive entry size is invalid.',
        'corrupted-archive',
      );
    }
    for (let offset = 0; offset < entry.compressedSize; offset += ARCHIVE_READ_CHUNK_SIZE) {
      const length = Math.min(ARCHIVE_READ_CHUNK_SIZE, entry.compressedSize - offset);
      const chunk = await readRange(dataOffset + offset, length);
      requireRange(chunk, length, 'The downloaded chapter archive is truncated.', 'truncated');
      await handleChunk(chunk);
    }
  } else {
    await inflateBoundedEntry(
      dataOffset,
      entry.compressedSize,
      entry.uncompressedSize,
      readRange,
      handleChunk,
    );
  }

  if (totalBytes !== entry.uncompressedSize || finalizeCrc32(rollingCrc) !== entry.crc32) {
    throw new EpubValidationError(
      'The extracted EPUB failed integrity verification.',
      'corrupted-archive',
    );
  }
  return totalBytes;
}

function enforceSingleEpubArchiveLimits(inspected: InspectedZipArchive, fileSize: number): void {
  if (fileSize > MAX_EPUB_FILE_SIZE) {
    throw new EpubValidationError('The downloaded EPUB is too large.', 'too-large');
  }
  if (
    inspected.maxEntryUncompressedSize > MAX_EPUB_EXPANDED_SIZE ||
    inspected.totalExpandedSize > MAX_EPUB_EXPANDED_SIZE
  ) {
    throw new EpubValidationError(
      'The EPUB expands beyond the supported size.',
      'expanded-too-large',
    );
  }
}

export type InspectedChapterDownload =
  | {
      kind: 'direct-epub';
      repaired?: Uint8Array;
      transferredSize: number;
      spineCount: number | null;
      linearSpineCount: number | null;
    }
  | {
      kind: 'chapter-archive';
      primaryEntrySize: number;
      extractPrimary: (onChunk: EpubExtractedChunkConsumer) => Promise<number>;
      matchAndExtractSibling: (
        siblingTarget: EpubArchiveTarget,
        onChunk: EpubExtractedChunkConsumer,
      ) => Promise<number | null>;
    };

export async function inspectDownloadedChapterResponse(
  fileSize: number,
  readRange: EpubRangeReader,
  target?: EpubArchiveTarget,
): Promise<InspectedChapterDownload> {
  if (target?.ambiguous) {
    throw new EpubValidationError(
      'The downloaded chapter archive could not be matched unambiguously to the requested EPUB file.',
      'not-epub',
    );
  }
  const inspected = await inspectZipArchive(fileSize, readRange, CHAPTER_ARCHIVE_SIZE_LIMITS);
  const isTopLevelEpubCandidate = inspected.archiveEntries.some(
    (entry) => entry.name === 'mimetype' || entry.name === CONTAINER_PATH,
  );
  if (isTopLevelEpubCandidate) {
    enforceSingleEpubArchiveLimits(inspected, fileSize);
    if (isKnownMultiEpubTarget(target)) {
      throw new EpubValidationError(
        'The downloaded EPUB could not be matched unambiguously to the requested chapter file.',
        'not-epub',
      );
    }
    const validated = await validateTopLevelEpub(inspected, fileSize, true);
    return {
      kind: 'direct-epub',
      ...(validated.repaired ? { repaired: validated.repaired } : {}),
      transferredSize: fileSize,
      spineCount: validated.spineCount,
      linearSpineCount: validated.linearSpineCount,
    };
  }

  const epubEntries = inspected.archiveEntries.filter(
    (entry) => !entry.name.endsWith('/') && /\.epub$/i.test(entry.name),
  );
  if (!epubEntries.length) {
    throw new EpubValidationError(
      'The downloaded chapter archive does not contain an EPUB file.',
      'not-epub',
    );
  }
  const selected = selectTargetEpubEntry(epubEntries, target);
  const claimedOffsets = new Set<number>([selected.localHeaderOffset]);
  return {
    kind: 'chapter-archive',
    primaryEntrySize: selected.uncompressedSize,
    extractPrimary: (onChunk) =>
      streamExtractArchiveEntry(
        selected,
        inspected.centralDirectoryOffset,
        fileSize,
        inspected.readBufferedRange,
        onChunk,
      ),
    matchAndExtractSibling: async (siblingTarget, onChunk) => {
      if (siblingTarget.ambiguous) return null;
      let siblingEntry: EpubArchiveEntry;
      try {
        siblingEntry = selectTargetEpubEntry(epubEntries, siblingTarget);
      } catch (error) {
        if (error instanceof EpubValidationError) return null;
        throw error;
      }
      if (claimedOffsets.has(siblingEntry.localHeaderOffset)) {
        return null;
      }
      claimedOffsets.add(siblingEntry.localHeaderOffset);
      return streamExtractArchiveEntry(
        siblingEntry,
        inspected.centralDirectoryOffset,
        fileSize,
        inspected.readBufferedRange,
        onChunk,
      );
    },
  };
}

/**
 * Inspect only the ZIP header, end record, and central directory. The caller
 * supplies a range reader so native files are never loaded wholesale merely
 * to decide whether they are safe to mark as available. When recovery is enabled,
 * return a repaired copy only for a small archive with an identifiable package.
 */
export async function validateEpubArchive(
  fileSize: number,
  readRange: EpubRangeReader,
  allowContainerRecovery?: boolean,
): Promise<Uint8Array | undefined>;
export async function validateEpubArchive(
  fileSize: number,
  readRange: EpubRangeReader,
  options: { allowContainerRecovery?: boolean; includeMetadata: true },
): Promise<ValidatedEpubArchive>;
export async function validateEpubArchive(
  fileSize: number,
  readRange: EpubRangeReader,
  allowContainerRecoveryOrOptions: boolean | ValidateEpubArchiveOptions = false,
): Promise<Uint8Array | undefined | ValidatedEpubArchive> {
  const allowContainerRecovery =
    typeof allowContainerRecoveryOrOptions === 'boolean'
      ? allowContainerRecoveryOrOptions
      : Boolean(allowContainerRecoveryOrOptions.allowContainerRecovery);
  const includeMetadata =
    typeof allowContainerRecoveryOrOptions === 'object' &&
    Boolean(allowContainerRecoveryOrOptions.includeMetadata);
  const inspected = await inspectZipArchive(fileSize, readRange);
  const validated = await validateTopLevelEpub(inspected, fileSize, allowContainerRecovery);
  return includeMetadata ? validated : validated.repaired;
}

/**
 * Validate a downloaded chapter response that may be either a direct EPUB file
 * or a Kavita multi-file outer `.cbz` archive. Returns undefined when the file
 * on disk is already a valid EPUB, or returns the extracted/repaired inner EPUB
 * bytes after validating its EPUB container.
 */
export async function prepareDownloadedEpub(
  fileSize: number,
  readRange: EpubRangeReader,
  target?: EpubArchiveTarget,
): Promise<Uint8Array | undefined>;
export async function prepareDownloadedEpub(
  fileSize: number,
  readRange: EpubRangeReader,
  target: EpubArchiveTarget | undefined,
  options: { includeMetadata: true },
): Promise<PreparedDownloadedEpub>;
export async function prepareDownloadedEpub(
  fileSize: number,
  readRange: EpubRangeReader,
  target?: EpubArchiveTarget,
  options?: { includeMetadata?: boolean },
): Promise<Uint8Array | undefined | PreparedDownloadedEpub> {
  if (target?.ambiguous) {
    throw new EpubValidationError(
      'The downloaded chapter archive could not be matched unambiguously to the requested EPUB file.',
      'not-epub',
    );
  }
  const includeMetadata = Boolean(options?.includeMetadata);
  const chapter = await inspectDownloadedChapterResponse(fileSize, readRange, target);
  if (chapter.kind === 'direct-epub') {
    if (includeMetadata) {
      return {
        ...(chapter.repaired ? { bytes: chapter.repaired } : {}),
        transferredSize: chapter.transferredSize,
        spineCount: chapter.spineCount,
        linearSpineCount: chapter.linearSpineCount,
      };
    }
    return chapter.repaired;
  }

  let extracted: Uint8Array | undefined;
  let writeOffset = 0;
  await chapter.extractPrimary((chunk) => {
    extracted ??= new Uint8Array(chapter.primaryEntrySize);
    extracted.set(chunk, writeOffset);
    writeOffset += chunk.byteLength;
  });
  const extractedBytes = extracted ?? new Uint8Array(0);
  const validated = await validateEpubArchive(
    extractedBytes.length,
    async (offset, length) => extractedBytes.subarray(offset, offset + length),
    { allowContainerRecovery: true, includeMetadata: true },
  );
  if (validated.repaired) {
    const repairedBytes = validated.repaired;
    const verified = await validateEpubArchive(
      repairedBytes.length,
      async (offset, length) => repairedBytes.subarray(offset, offset + length),
      { includeMetadata: true },
    );
    if (includeMetadata) {
      return {
        bytes: repairedBytes,
        transferredSize: extractedBytes.length,
        spineCount: verified.spineCount ?? validated.spineCount,
        linearSpineCount: verified.linearSpineCount ?? validated.linearSpineCount,
      };
    }
    return repairedBytes;
  }
  if (includeMetadata) {
    return {
      bytes: extractedBytes,
      transferredSize: extractedBytes.length,
      spineCount: validated.spineCount,
      linearSpineCount: validated.linearSpineCount,
    };
  }
  return extractedBytes;
}

export interface ExtractedEpubTocAndSpine {
  spineHrefs: string[];
  toc: TocItem[];
}

function collapseTocText(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

function resolveArchiveHref(
  basePath: string,
  href: string,
  includeFragment = false,
): string | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.includes('\\')) return null;
  if (trimmed.startsWith('#')) {
    if (!includeFragment) return null;
    const baseClean = basePath.replace(/^\/+/, '');
    return baseClean ? `${baseClean}${trimmed}` : trimmed;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;
  try {
    const encodedBase = basePath.split('/').map(encodeURIComponent).join('/');
    const base = new URL(encodedBase, 'https://epub.invalid/');
    const url = new URL(trimmed, base);
    if (url.origin !== base.origin) return null;
    const rawPath = url.pathname.slice(1);
    if (!rawPath || rawPath.endsWith('/')) return null;
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      decodedPath = rawPath;
    }
    return includeFragment && url.hash ? `${decodedPath}${url.hash}` : decodedPath;
  } catch {
    return null;
  }
}

function findArchiveEntryByPath(
  entries: readonly EpubArchiveEntry[],
  targetPath: string,
): EpubArchiveEntry | undefined {
  let decodedPath: string | undefined;
  try {
    decodedPath = decodeURIComponent(targetPath);
  } catch {
    decodedPath = undefined;
  }
  return entries.find(
    (entry) =>
      !entry.name.endsWith('/') &&
      (entry.name === targetPath || (decodedPath !== undefined && entry.name === decodedPath)),
  );
}

function parseNavOlItems(ol: Element, navPath: string): TocItem[] {
  const result: TocItem[] = [];
  for (const child of Array.from(ol.children)) {
    if (child.localName.toLowerCase() !== 'li') continue;
    const liChildren = Array.from(child.children);
    const anchor = liChildren.find((el) => el.localName.toLowerCase() === 'a');
    const span = liChildren.find((el) => el.localName.toLowerCase() === 'span');
    const nestedOl = liChildren.find((el) => el.localName.toLowerCase() === 'ol');
    const rawHref = anchor?.getAttribute('href')?.trim() ?? '';
    const resolvedHref = rawHref ? (resolveArchiveHref(navPath, rawHref, true) ?? rawHref) : '';
    const label = collapseTocText(anchor?.textContent ?? span?.textContent);
    const children = nestedOl ? parseNavOlItems(nestedOl, navPath) : [];
    if (label || children.length > 0) {
      result.push({ label, href: resolvedHref, children });
    }
  }
  return result;
}

function parseEpub3NavToc(xml: string, navPath: string): TocItem[] {
  if (typeof DOMParser === 'undefined') return [];
  let doc = new DOMParser().parseFromString(xml, 'application/xhtml+xml');
  if (doc.querySelector('parsererror')) {
    doc = new DOMParser().parseFromString(xml, 'text/html');
  }
  const navElements = Array.from(doc.getElementsByTagName('*')).filter(
    (el) => el.localName.toLowerCase() === 'nav',
  );
  const hasToken = (attr: string | null, token: string): boolean =>
    (attr ?? '').trim().toLowerCase().split(/\s+/).includes(token);
  const tocNav =
    navElements.find((nav) => {
      const epubType =
        nav.getAttributeNS('http://www.idpf.org/2007/ops', 'type') ??
        nav.getAttribute('epub:type') ??
        nav.getAttribute('type');
      return hasToken(epubType, 'toc') || hasToken(nav.getAttribute('role'), 'doc-toc');
    }) ??
    navElements.find((nav) =>
      Array.from(nav.children).some((child) => child.localName.toLowerCase() === 'ol'),
    );
  if (!tocNav) return [];
  const rootOl = Array.from(tocNav.children).find(
    (child) => child.localName.toLowerCase() === 'ol',
  );
  return rootOl ? parseNavOlItems(rootOl, navPath) : [];
}

function parseNcxNavPoints(parent: Element, ncxPath: string): TocItem[] {
  const result: TocItem[] = [];
  for (const child of Array.from(parent.children)) {
    if (child.localName.toLowerCase() !== 'navpoint') continue;
    const directChildren = Array.from(child.children);
    const navLabel = directChildren.find((el) => el.localName.toLowerCase() === 'navlabel');
    const textEl = navLabel
      ? Array.from(navLabel.children).find((el) => el.localName.toLowerCase() === 'text')
      : undefined;
    const contentEl = directChildren.find((el) => el.localName.toLowerCase() === 'content');
    const label = collapseTocText(textEl?.textContent ?? navLabel?.textContent);
    const rawSrc = contentEl?.getAttribute('src')?.trim() ?? '';
    const href = rawSrc ? (resolveArchiveHref(ncxPath, rawSrc, true) ?? rawSrc) : '';
    const children = parseNcxNavPoints(child, ncxPath);
    if (label || children.length > 0) {
      result.push({ label, href, children });
    }
  }
  return result;
}

function parseEpub2NcxToc(xml: string, ncxPath: string): TocItem[] {
  if (typeof DOMParser === 'undefined') return [];
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) return [];
  const navMap = Array.from(doc.getElementsByTagName('*')).find(
    (el) => el.localName.toLowerCase() === 'navmap',
  );
  return navMap ? parseNcxNavPoints(navMap, ncxPath) : [];
}

/**
 * Extract the ordered OPF spine hrefs and TOC hierarchy from a local EPUB archive
 * without instantiating a full epubjs Book/Rendition.
 */
export async function extractEpubTocAndSpine(
  fileSize: number,
  readRange: EpubRangeReader,
): Promise<ExtractedEpubTocAndSpine | null> {
  if (typeof DOMParser === 'undefined') return null;
  try {
    const inspected = await inspectZipArchive(fileSize, readRange);
    const { archiveEntries, centralDirectoryOffset, readBufferedRange } = inspected;
    const container = archiveEntries.find((entry) => entry.name === CONTAINER_PATH);
    if (
      !container ||
      container.name.endsWith('/') ||
      container.uncompressedSize === 0 ||
      container.uncompressedSize > MAX_CONTAINER_XML_SIZE ||
      container.compressedSize > MAX_CONTAINER_XML_SIZE + 1024
    ) {
      return null;
    }
    const containerXml = await readXmlEntry(
      container,
      centralDirectoryOffset,
      fileSize,
      readBufferedRange,
    );
    const rootfile = validateContainerXml(containerXml);
    const packageEntry = findRootfileEntry(rootfile, archiveEntries);
    if (
      !packageEntry ||
      packageEntry.name.endsWith('/') ||
      packageEntry.uncompressedSize === 0 ||
      packageEntry.uncompressedSize > MAX_CONTAINER_XML_SIZE ||
      packageEntry.compressedSize > MAX_CONTAINER_XML_SIZE + 1024
    ) {
      return null;
    }
    const opfBytes = await readXmlEntry(
      packageEntry,
      centralDirectoryOffset,
      fileSize,
      readBufferedRange,
    );
    const opfXml = new TextDecoder('utf-8', { fatal: false }).decode(opfBytes);
    const opfDoc = new DOMParser().parseFromString(opfXml, 'application/xml');
    if (opfDoc.querySelector('parsererror')) return null;

    const packagePath = packageEntry.name;
    const root = opfDoc.documentElement;
    const rootChildren = Array.from(root.children);
    const manifestEl = rootChildren.find((el) => el.localName.toLowerCase() === 'manifest');
    const spineEl = rootChildren.find((el) => el.localName.toLowerCase() === 'spine');
    if (!manifestEl || !spineEl) return null;

    const manifestById = new Map<string, string>();
    let navPath: string | null = null;
    let ncxFallbackPath: string | null = null;
    for (const item of Array.from(manifestEl.children)) {
      if (item.localName.toLowerCase() !== 'item') continue;
      const id = item.getAttribute('id')?.trim();
      const href = item.getAttribute('href')?.trim();
      if (!id || !href) continue;
      const resolved = resolveArchiveHref(packagePath, href, false);
      if (!resolved) continue;
      manifestById.set(id, resolved);
      const properties = (item.getAttribute('properties') ?? '').trim().toLowerCase().split(/\s+/);
      if (!navPath && properties.includes('nav')) {
        navPath = resolved;
      }
      const mediaType = (item.getAttribute('media-type') ?? '').trim().toLowerCase();
      if (!ncxFallbackPath && mediaType === 'application/x-dtbncx+xml') {
        ncxFallbackPath = resolved;
      }
    }

    const spineHrefs: string[] = [];
    for (const itemref of Array.from(spineEl.children)) {
      if (itemref.localName.toLowerCase() !== 'itemref') continue;
      const idref = itemref.getAttribute('idref')?.trim();
      if (!idref) continue;
      const href = manifestById.get(idref);
      if (href) spineHrefs.push(href);
    }
    if (spineHrefs.length === 0) return null;

    const spineTocId = spineEl.getAttribute('toc')?.trim();
    const ncxPath = (spineTocId ? manifestById.get(spineTocId) : undefined) ?? ncxFallbackPath;

    const readTocXml = async (entryPath: string | null): Promise<string | null> => {
      if (!entryPath) return null;
      const entry = findArchiveEntryByPath(archiveEntries, entryPath);
      if (
        !entry ||
        entry.uncompressedSize === 0 ||
        entry.uncompressedSize > MAX_CONTAINER_XML_SIZE ||
        entry.compressedSize > MAX_CONTAINER_XML_SIZE + 1024
      ) {
        return null;
      }
      try {
        const bytes = await readXmlEntry(
          entry,
          centralDirectoryOffset,
          fileSize,
          readBufferedRange,
        );
        return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      } catch {
        return null;
      }
    };

    let toc: TocItem[] = [];
    if (navPath) {
      const navXml = await readTocXml(navPath);
      if (navXml) {
        toc = parseEpub3NavToc(navXml, navPath);
      }
    }
    if (toc.length === 0 && ncxPath) {
      const ncxXml = await readTocXml(ncxPath);
      if (ncxXml) {
        toc = parseEpub2NcxToc(ncxXml, ncxPath);
      }
    }

    return { spineHrefs, toc };
  } catch {
    return null;
  }
}
