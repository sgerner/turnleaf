const ZIP_END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP_CENTRAL_DIRECTORY_ENTRY = 0x02014b50;
const ZIP_LOCAL_FILE_HEADER = 0x04034b50;
const ZIP_ENCRYPTION_FLAGS = 0x1 | 0x40;
const ZIP_END_OF_CENTRAL_DIRECTORY_LENGTH = 22;
const ZIP_MAX_COMMENT_LENGTH = 0xffff;

/** Maximum native file size that Turnleaf will make available as an EPUB. */
export const MAX_EPUB_FILE_SIZE = 512 * 1024 * 1024;
/** Maximum uncompressed size represented by an EPUB's central directory. */
export const MAX_EPUB_EXPANDED_SIZE = 1024 * 1024 * 1024;
/** Keep central-directory inspection bounded even for a hostile entry count. */
export const MAX_EPUB_ENTRIES = 10_000;
const MAX_EPUB_CENTRAL_DIRECTORY_SIZE = 16 * 1024 * 1024;
const MAX_REPAIR_FILE_SIZE = 16 * 1024 * 1024;
const CONTAINER_PATH = 'META-INF/container.xml';
const MAX_CONTAINER_XML_SIZE = 1024 * 1024;
const INITIAL_READ_SIZE = 4096;
const ZIP_TAIL_READ_SIZE = ZIP_END_OF_CENTRAL_DIRECTORY_LENGTH + ZIP_MAX_COMMENT_LENGTH;

interface EpubArchiveEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export interface EpubRangeReader {
  (offset: number, length: number): Promise<Uint8Array>;
}

export type EpubValidationErrorCode =
  | 'invalid_filename_encoding'
  | 'unsafe_archive_path'
  | 'malformed_archive_path'
  | 'path_traversal'
  | 'invalid_archive_path'
  | 'central_directory_malformed'
  | 'central_directory_truncated'
  | 'central_directory_entry_truncated'
  | 'unsupported_zip_layout'
  | 'unsupported_or_encrypted_entry'
  | 'duplicate_archive_paths'
  | 'overlapping_local_headers'
  | 'out_of_bounds_local_header'
  | 'truncated_file_entry'
  | 'central_directory_trailing_data'
  | 'missing_uncompressed_mimetype'
  | 'local_header_malformed'
  | 'mimetype_header_malformed'
  | 'mimetype_truncated'
  | 'not_epub_container'
  | 'container_xml_encoding_invalid'
  | 'container_xml_malformed'
  | 'container_xml_missing_rootfile'
  | 'container_entry_too_large'
  | 'container_header_truncated'
  | 'container_header_malformed'
  | 'container_entry_truncated'
  | 'container_entry_encrypted'
  | 'container_entry_malformed'
  | 'empty_or_too_small'
  | 'too_large'
  | 'epub_truncated'
  | 'zip_end_truncated'
  | 'zip_end_missing'
  | 'central_directory_invalid'
  | 'expanded_size_exceeded'
  | 'missing_container_files'
  | 'container_entry_invalid'
  | 'not_epub_file';

export class EpubValidationError extends Error {
  constructor(
    message: string,
    readonly code: EpubValidationErrorCode = 'not_epub_container',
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

function hasSignature(bytes: Uint8Array, offset: number, signature: number): boolean {
  return offset >= 0 && offset + 4 <= bytes.length && readUint32(bytes, offset) === signature;
}

function decodeName(bytes: Uint8Array, utf8: boolean): string {
  try {
    return new TextDecoder('utf-8', { fatal: utf8 }).decode(bytes);
  } catch {
    throw new EpubValidationError(
      'The EPUB contains an invalid filename encoding.',
      'invalid_filename_encoding',
    );
  }
}

function validatePath(name: string): void {
  if (!name || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new EpubValidationError(
      'The EPUB contains an unsafe archive path.',
      'unsafe_archive_path',
    );
  }
  const segments = name.split('/');
  for (const [index, segment] of segments.entries()) {
    if (segment === '' && index !== segments.length - 1) {
      throw new EpubValidationError(
        'The EPUB contains a malformed archive path.',
        'malformed_archive_path',
      );
    }
    if (segment === '.' || segment === '..') {
      throw new EpubValidationError('The EPUB contains a path traversal entry.', 'path_traversal');
    }
    if (
      [...segment].some((character) => {
        const code = character.charCodeAt(0);
        return code < 0x20 || code === 0x7f;
      })
    ) {
      throw new EpubValidationError(
        'The EPUB contains an invalid archive path.',
        'invalid_archive_path',
      );
    }
  }
}

function requireRange(
  bytes: Uint8Array,
  expectedLength: number,
  message: string,
  code: EpubValidationErrorCode,
): void {
  if (bytes.length !== expectedLength) throw new EpubValidationError(message, code);
}

function parseCentralDirectory(
  bytes: Uint8Array,
  expectedEntries: number,
  archiveOffset: number,
): EpubArchiveEntry[] {
  const entries: EpubArchiveEntry[] = [];
  const names = new Set<string>();
  const localOffsets = new Set<number>();
  let offset = 0;

  for (let index = 0; index < expectedEntries; index += 1) {
    if (!hasSignature(bytes, offset, ZIP_CENTRAL_DIRECTORY_ENTRY)) {
      throw new EpubValidationError(
        'The EPUB central directory is malformed.',
        'central_directory_malformed',
      );
    }
    if (offset + 46 > bytes.length) {
      throw new EpubValidationError(
        'The EPUB central directory is truncated.',
        'central_directory_truncated',
      );
    }

    const flags = readUint16(bytes, offset + 8);
    const compressionMethod = readUint16(bytes, offset + 10);
    const compressedSize = readUint32(bytes, offset + 20);
    const uncompressedSize = readUint32(bytes, offset + 24);
    const nameLength = readUint16(bytes, offset + 28);
    const extraLength = readUint16(bytes, offset + 30);
    const commentLength = readUint16(bytes, offset + 32);
    const diskNumber = readUint16(bytes, offset + 34);
    const localHeaderOffset = readUint32(bytes, offset + 42);
    const recordLength = 46 + nameLength + extraLength + commentLength;
    if (offset + recordLength > bytes.length) {
      throw new EpubValidationError(
        'The EPUB central directory entry is truncated.',
        'central_directory_entry_truncated',
      );
    }
    if (diskNumber !== 0 || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new EpubValidationError(
        'The EPUB uses an unsupported ZIP layout.',
        'unsupported_zip_layout',
      );
    }
    if (flags & ZIP_ENCRYPTION_FLAGS || (compressionMethod !== 0 && compressionMethod !== 8)) {
      throw new EpubValidationError(
        'The EPUB uses an unsupported or encrypted ZIP entry.',
        'unsupported_or_encrypted_entry',
      );
    }

    const name = decodeName(
      bytes.subarray(offset + 46, offset + 46 + nameLength),
      Boolean(flags & 0x800),
    );
    validatePath(name);
    if (names.has(name))
      throw new EpubValidationError(
        'The EPUB contains duplicate archive paths.',
        'duplicate_archive_paths',
      );
    names.add(name);
    if (localOffsets.has(localHeaderOffset)) {
      throw new EpubValidationError(
        'The EPUB contains overlapping local file headers.',
        'overlapping_local_headers',
      );
    }
    localOffsets.add(localHeaderOffset);

    if (localHeaderOffset > archiveOffset - 30) {
      throw new EpubValidationError(
        'The EPUB contains an out-of-bounds local file header.',
        'out_of_bounds_local_header',
      );
    }
    if (localHeaderOffset + 30 + compressedSize > archiveOffset) {
      throw new EpubValidationError(
        'The EPUB contains a truncated file entry.',
        'truncated_file_entry',
      );
    }

    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    offset += recordLength;
  }

  if (offset !== bytes.length) {
    throw new EpubValidationError(
      'The EPUB central directory contains trailing data.',
      'central_directory_trailing_data',
    );
  }
  return entries;
}

function validateMimetypeEntry(head: Uint8Array, entry: EpubArchiveEntry): void {
  if (
    entry.name !== 'mimetype' ||
    entry.localHeaderOffset !== 0 ||
    entry.compressionMethod !== 0 ||
    entry.compressedSize !== 20 ||
    entry.uncompressedSize !== 20
  ) {
    throw new EpubValidationError(
      'The EPUB must begin with an uncompressed mimetype entry.',
      'missing_uncompressed_mimetype',
    );
  }
  if (!hasSignature(head, 0, ZIP_LOCAL_FILE_HEADER) || head.length < 30) {
    throw new EpubValidationError(
      'The EPUB local file header is malformed.',
      'local_header_malformed',
    );
  }

  const flags = readUint16(head, 6);
  const compressionMethod = readUint16(head, 8);
  const nameLength = readUint16(head, 26);
  const extraLength = readUint16(head, 28);
  const dataOffset = 30 + nameLength + extraLength;
  if (
    flags & ZIP_ENCRYPTION_FLAGS ||
    compressionMethod !== 0 ||
    nameLength !== 8 ||
    extraLength !== 0
  ) {
    throw new EpubValidationError(
      'The EPUB mimetype local header is malformed.',
      'mimetype_header_malformed',
    );
  }
  if (dataOffset + 20 > head.length) {
    throw new EpubValidationError('The EPUB mimetype entry is truncated.', 'mimetype_truncated');
  }
  const localName = decodeName(head.subarray(30, dataOffset - extraLength), false);
  if (localName !== 'mimetype') {
    throw new EpubValidationError(
      'The EPUB mimetype local header is malformed.',
      'mimetype_header_malformed',
    );
  }
  const mimetype = new TextDecoder().decode(head.subarray(dataOffset, dataOffset + 20));
  if (mimetype !== 'application/epub+zip') {
    throw new EpubValidationError(
      'The downloaded file is not an EPUB container.',
      'not_epub_container',
    );
  }
}

function validateContainerXml(bytes: Uint8Array): void {
  let xml: string;
  try {
    xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new EpubValidationError(
      'The EPUB container.xml encoding is invalid.',
      'container_xml_encoding_invalid',
    );
  }
  if (typeof DOMParser === 'undefined') {
    if (!/<container(?:\s|>)/i.test(xml) || !/<rootfile\b[^>]*\bfull-path\s*=/i.test(xml)) {
      throw new EpubValidationError(
        'The EPUB container.xml document is malformed.',
        'container_xml_malformed',
      );
    }
    return;
  }
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  if (document.querySelector('parsererror') || document.documentElement.localName !== 'container') {
    throw new EpubValidationError(
      'The EPUB container.xml document is malformed.',
      'container_xml_malformed',
    );
  }
  const rootFile = Array.from(document.getElementsByTagName('*')).find(
    (element) => element.localName === 'rootfile',
  );
  if (!rootFile?.getAttribute('full-path')) {
    throw new EpubValidationError(
      'The EPUB container.xml document is missing its rootfile.',
      'container_xml_missing_rootfile',
    );
  }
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
        throw new EpubValidationError(
          'The EPUB container entry is too large.',
          'container_entry_too_large',
        );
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
): Promise<Uint8Array | undefined> {
  const localHeader = await readRange(entry.localHeaderOffset, 30);
  requireRange(
    localHeader,
    30,
    'The EPUB container local header is truncated.',
    'container_header_truncated',
  );
  if (!hasSignature(localHeader, 0, ZIP_LOCAL_FILE_HEADER)) {
    throw new EpubValidationError(
      'The EPUB container local header is malformed.',
      'container_header_malformed',
    );
  }
  const localFlags = readUint16(localHeader, 6);
  const localMethod = readUint16(localHeader, 8);
  const nameLength = readUint16(localHeader, 26);
  const extraLength = readUint16(localHeader, 28);
  const dataOffset = entry.localHeaderOffset + 30 + nameLength + extraLength;
  if (
    localMethod !== entry.compressionMethod ||
    dataOffset < entry.localHeaderOffset ||
    dataOffset + entry.compressedSize > archiveOffset ||
    dataOffset + entry.compressedSize > fileSize
  ) {
    throw new EpubValidationError(
      'The EPUB container entry is truncated.',
      'container_entry_truncated',
    );
  }
  if (localFlags & 0x1 || localFlags & 0x40) {
    throw new EpubValidationError(
      'The EPUB container entry is encrypted.',
      'container_entry_encrypted',
    );
  }

  // Container XML is deliberately bounded to one MiB above. Reading just this
  // entry lets us catch malformed stored XML while leaving large illustrated
  // assets out of JavaScript memory.
  const compressed = await readRange(dataOffset, entry.compressedSize);
  requireRange(
    compressed,
    entry.compressedSize,
    'The EPUB container entry is truncated.',
    'container_entry_truncated',
  );
  let uncompressed = compressed;
  if (entry.compressionMethod === 8 && typeof DecompressionStream !== 'undefined') {
    try {
      const stream = new Blob([new Uint8Array(compressed).buffer as ArrayBuffer])
        .stream()
        .pipeThrough(new DecompressionStream('deflate-raw'));
      uncompressed = await readBoundedStream(stream);
    } catch {
      throw new EpubValidationError(
        'The EPUB container entry is malformed.',
        'container_entry_malformed',
      );
    }
  } else if (entry.compressionMethod === 8) {
    // Older WebViews may not expose DecompressionStream. The central directory
    // and bounds checks still protect the file, and EPUB.js will inflate it on
    // open; do not reject otherwise valid illustrated EPUBs solely for that API.
    return;
  }
  if (
    uncompressed.length !== entry.uncompressedSize ||
    uncompressed.length > MAX_CONTAINER_XML_SIZE
  ) {
    throw new EpubValidationError(
      'The EPUB container entry is malformed.',
      'container_entry_malformed',
    );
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
  let crc = 0xffffffff;
  for (const byte of xml) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  crc ^= 0xffffffff;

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
): Promise<string | undefined> {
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
  if (!bytes) return;
  let xml: string;
  try {
    xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return;
  }
  if (/<!DOCTYPE/i.test(xml)) return;
  const root = new DOMParser().parseFromString(xml, 'application/xml').documentElement;
  if (root.localName !== 'package' || root.namespaceURI !== 'http://www.idpf.org/2007/opf') return;
  const children = Array.from(root.children);
  const metadata = children.find((child) => child.localName === 'metadata');
  const manifest = children.find((child) => child.localName === 'manifest');
  const spine = children.find((child) => child.localName === 'spine');
  if (!metadata || !manifest || !spine) return;

  const names = new Set(entries.map((archiveEntry) => archiveEntry.name));
  const base = new URL(entry.name, 'https://epub.invalid/');
  const itemIds = new Set<string>();
  for (const item of manifest.children) {
    const id = item.getAttribute('id');
    const href = item.getAttribute('href');
    if (item.localName !== 'item' || !id || !href || itemIds.has(id)) return;
    try {
      const url = new URL(href, base);
      if (
        url.origin !== base.origin ||
        url.pathname.endsWith('/') ||
        !names.has(decodeURIComponent(url.pathname.slice(1)))
      ) {
        return;
      }
    } catch {
      return;
    }
    itemIds.add(id);
  }

  const chapters = Array.from(spine.children).filter((child) => child.localName === 'itemref');
  if (
    chapters.length > 0 &&
    chapters.every((chapter) => itemIds.has(chapter.getAttribute('idref') ?? ''))
  ) {
    return entry.name;
  }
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
  allowContainerRecovery = false,
): Promise<Uint8Array | undefined> {
  if (!Number.isSafeInteger(fileSize) || fileSize < ZIP_END_OF_CENTRAL_DIRECTORY_LENGTH) {
    throw new EpubValidationError(
      'The downloaded EPUB is empty or too small.',
      'empty_or_too_small',
    );
  }
  if (fileSize > MAX_EPUB_FILE_SIZE) {
    throw new EpubValidationError('The downloaded EPUB is too large.', 'too_large');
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
  requireRange(head, headLength, 'The downloaded EPUB is truncated.', 'epub_truncated');
  requireRange(tail, tailLength, 'The EPUB ZIP end record is truncated.', 'zip_end_truncated');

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
  if (endOffset < 0)
    throw new EpubValidationError('The EPUB ZIP end record is missing.', 'zip_end_missing');

  const entriesOnDisk = readUint16(tail, endOffset + 8);
  const entries = readUint16(tail, endOffset + 10);
  const centralDirectorySize = readUint32(tail, endOffset + 12);
  const centralDirectoryOffset = readUint32(tail, endOffset + 16);
  const diskNumber = readUint16(tail, endOffset + 4);
  const centralDirectoryDisk = readUint16(tail, endOffset + 6);
  if (
    diskNumber !== 0 ||
    centralDirectoryDisk !== 0 ||
    entriesOnDisk !== entries ||
    entries === 0 ||
    entries > MAX_EPUB_ENTRIES ||
    centralDirectorySize > MAX_EPUB_CENTRAL_DIRECTORY_SIZE ||
    centralDirectorySize < entries * 46 ||
    centralDirectoryOffset + centralDirectorySize !== tailOffset + endOffset
  ) {
    throw new EpubValidationError(
      'The EPUB ZIP central directory is invalid.',
      'central_directory_invalid',
    );
  }

  const centralDirectory = await readBufferedRange(centralDirectoryOffset, centralDirectorySize);
  requireRange(
    centralDirectory,
    centralDirectorySize,
    'The EPUB central directory is truncated.',
    'central_directory_truncated',
  );
  const archiveEntries = parseCentralDirectory(centralDirectory, entries, centralDirectoryOffset);
  const totalExpandedSize = archiveEntries.reduce(
    (total, entry) => total + entry.uncompressedSize,
    0,
  );
  if (totalExpandedSize > MAX_EPUB_EXPANDED_SIZE) {
    throw new EpubValidationError(
      'The EPUB expands beyond the supported size.',
      'expanded_size_exceeded',
    );
  }

  const mimetype = archiveEntries[0];
  const container = archiveEntries.find((entry) => entry.name === CONTAINER_PATH);
  if (!mimetype || !container) {
    const error = new EpubValidationError(
      'The EPUB is missing its required container files.',
      'missing_container_files',
    );
    if (
      !allowContainerRecovery ||
      !mimetype ||
      fileSize > MAX_REPAIR_FILE_SIZE ||
      entries >= MAX_EPUB_ENTRIES
    ) {
      throw error;
    }
    validateMimetypeEntry(head, mimetype);
    const packagePath = await findRecoveryPackage(
      archiveEntries,
      centralDirectoryOffset,
      fileSize,
      readBufferedRange,
    );
    if (!packagePath) throw error;

    const records = createContainerRecords(
      packagePath,
      centralDirectory,
      centralDirectoryOffset,
      entries,
    );
    const repaired = new Uint8Array(centralDirectoryOffset + records.length);
    const prefix = await readBufferedRange(0, centralDirectoryOffset);
    requireRange(
      prefix,
      centralDirectoryOffset,
      'The downloaded EPUB is truncated.',
      'epub_truncated',
    );
    repaired.set(prefix);
    repaired.set(records, centralDirectoryOffset);
    return repaired;
  }
  if (
    container.name.endsWith('/') ||
    container.uncompressedSize === 0 ||
    container.uncompressedSize > MAX_CONTAINER_XML_SIZE
  ) {
    throw new EpubValidationError(
      'The EPUB container.xml entry is invalid.',
      'container_entry_invalid',
    );
  }
  validateMimetypeEntry(head, mimetype);
  const xml = await readXmlEntry(container, centralDirectoryOffset, fileSize, readBufferedRange);
  if (xml) validateContainerXml(xml);
}
