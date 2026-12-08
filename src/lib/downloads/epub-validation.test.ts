// @vitest-environment jsdom

import { Blob as NodeBlob } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildBookArchiveTarget,
  DEFLATE_FALLBACK_INPUT_WINDOW_BYTES,
  DEFLATE_FALLBACK_OUTPUT_CHUNK_BYTES,
  EpubValidationError,
  type EpubValidationErrorCode,
  inflateBoundedEntry,
  inspectDownloadedChapterResponse,
  MAX_CHAPTER_ARCHIVE_EXPANDED_SIZE,
  MAX_CHAPTER_ARCHIVE_FILE_SIZE,
  MAX_EPUB_ENTRIES,
  MAX_EPUB_EXPANDED_SIZE,
  MAX_EPUB_FILE_SIZE,
  prepareDownloadedEpub,
  validateEpubArchive,
} from './epub-validation';

interface ZipTestEntry {
  name: string;
  localName?: string;
  data?: Uint8Array;
  declaredSize?: number;
  compressionMethod?: number;
  flags?: number;
  localFlags?: number;
  localExtra?: Uint8Array;
  centralExtra?: Uint8Array;
  dataDescriptor?: Uint8Array;
  centralCompressedSize?: number;
  centralUncompressedSize?: number;
  centralLocalHeaderOffset?: number;
  centralDiskNumber?: number;
  versionMadeBy?: number;
  externalAttributes?: number;
}

interface Zip64Options {
  eocdEntriesOnDisk?: number;
  eocdEntries?: number;
  eocdCentralSize?: number;
  eocdCentralOffset?: number;
  eocdDiskNumber?: number;
  eocdCentralDisk?: number;
  locatorDiskNumber?: number;
  locatorTotalDisks?: number;
  zip64DiskNumber?: number;
  zip64CentralDisk?: number;
  zip64EntriesOnDisk?: number;
  zip64Entries?: number;
}

function write16(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
}

function write32(bytes: Uint8Array, offset: number, value: number): void {
  write16(bytes, offset, value);
  write16(bytes, offset + 2, value >>> 16);
}

function write64(bytes: Uint8Array, offset: number, value: bigint | number): void {
  const big = typeof value === 'bigint' ? value : BigInt(value);
  write32(bytes, offset, Number(big & 0xffffffffn));
  write32(bytes, offset + 4, Number((big >> 32n) & 0xffffffffn));
}

function makeExtraField(id: number, payload: Uint8Array): Uint8Array {
  const field = new Uint8Array(4 + payload.length);
  write16(field, 0, id);
  write16(field, 2, payload.length);
  field.set(payload, 4);
  return field;
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, item) => sum + item.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const item of arrays) {
    result.set(item, offset);
    offset += item.length;
  }
  return result;
}

function makeZip(entries: ZipTestEntry[], zip64?: Zip64Options): Uint8Array {
  const normalized = entries.map((entry) => ({
    name: new TextEncoder().encode(entry.name),
    localName: new TextEncoder().encode(entry.localName ?? entry.name),
    data: entry.data ?? new Uint8Array(),
    declaredSize: entry.declaredSize ?? entry.data?.length ?? 0,
    compressionMethod: entry.compressionMethod ?? 0,
    flags: entry.flags ?? 0,
    localFlags: entry.localFlags ?? entry.flags ?? 0,
    localExtra: entry.localExtra ?? new Uint8Array(),
    centralExtra: entry.centralExtra ?? new Uint8Array(),
    dataDescriptor: entry.dataDescriptor ?? new Uint8Array(),
    centralCompressedSize: entry.centralCompressedSize,
    centralUncompressedSize: entry.centralUncompressedSize,
    centralLocalHeaderOffset: entry.centralLocalHeaderOffset,
    centralDiskNumber: entry.centralDiskNumber ?? 0,
    versionMadeBy: entry.versionMadeBy,
    externalAttributes: entry.externalAttributes ?? 0,
  }));
  const localSize = normalized.reduce(
    (total, entry) =>
      total +
      30 +
      entry.localName.length +
      entry.localExtra.length +
      entry.data.length +
      entry.dataDescriptor.length,
    0,
  );
  const centralSize = normalized.reduce(
    (total, entry) => total + 46 + entry.name.length + entry.centralExtra.length,
    0,
  );
  const zip64Size = zip64 ? 56 + 20 : 0;
  const archive = new Uint8Array(localSize + centralSize + zip64Size + 22);
  let offset = 0;
  const localOffsets: number[] = [];
  for (const entry of normalized) {
    localOffsets.push(offset);
    write32(archive, offset, 0x04034b50);
    write16(archive, offset + 4, zip64 ? 45 : 20);
    write16(archive, offset + 6, entry.localFlags);
    write16(archive, offset + 8, entry.compressionMethod);
    write16(archive, offset + 26, entry.localName.length);
    write16(archive, offset + 28, entry.localExtra.length);
    offset += 30;
    archive.set(entry.localName, offset);
    offset += entry.localName.length;
    archive.set(entry.localExtra, offset);
    offset += entry.localExtra.length;
    archive.set(entry.data, offset);
    offset += entry.data.length;
    archive.set(entry.dataDescriptor, offset);
    offset += entry.dataDescriptor.length;
  }
  const centralOffset = offset;
  normalized.forEach((entry, index) => {
    write32(archive, offset, 0x02014b50);
    write16(archive, offset + 4, entry.versionMadeBy ?? (zip64 ? 45 : 20));
    write16(archive, offset + 6, zip64 ? 45 : 20);
    write16(archive, offset + 8, entry.flags);
    write16(archive, offset + 10, entry.compressionMethod);
    write32(archive, offset + 20, entry.centralCompressedSize ?? entry.data.length);
    write32(archive, offset + 24, entry.centralUncompressedSize ?? entry.declaredSize);
    write16(archive, offset + 28, entry.name.length);
    write16(archive, offset + 30, entry.centralExtra.length);
    write16(archive, offset + 34, entry.centralDiskNumber);
    write32(archive, offset + 38, entry.externalAttributes);
    write32(archive, offset + 42, entry.centralLocalHeaderOffset ?? localOffsets[index]!);
    offset += 46;
    archive.set(entry.name, offset);
    offset += entry.name.length;
    archive.set(entry.centralExtra, offset);
    offset += entry.centralExtra.length;
  });
  if (zip64) {
    const zip64EndOffset = offset;
    write32(archive, offset, 0x06064b50);
    write64(archive, offset + 4, 44);
    write16(archive, offset + 12, 45);
    write16(archive, offset + 14, 45);
    write32(archive, offset + 16, zip64.zip64DiskNumber ?? 0);
    write32(archive, offset + 20, zip64.zip64CentralDisk ?? 0);
    write64(archive, offset + 24, zip64.zip64EntriesOnDisk ?? normalized.length);
    write64(archive, offset + 32, zip64.zip64Entries ?? normalized.length);
    write64(archive, offset + 40, centralSize);
    write64(archive, offset + 48, centralOffset);
    offset += 56;

    write32(archive, offset, 0x07064b50);
    write32(archive, offset + 4, zip64.locatorDiskNumber ?? 0);
    write64(archive, offset + 8, zip64EndOffset);
    write32(archive, offset + 16, zip64.locatorTotalDisks ?? 1);
    offset += 20;
  }
  write32(archive, offset, 0x06054b50);
  write16(archive, offset + 4, zip64?.eocdDiskNumber ?? 0);
  write16(archive, offset + 6, zip64?.eocdCentralDisk ?? 0);
  write16(archive, offset + 8, zip64?.eocdEntriesOnDisk ?? normalized.length);
  write16(archive, offset + 10, zip64?.eocdEntries ?? normalized.length);
  write32(archive, offset + 12, zip64?.eocdCentralSize ?? centralSize);
  write32(archive, offset + 16, zip64?.eocdCentralOffset ?? centralOffset);
  return archive;
}

function validEntries(extra: ZipTestEntry[] = []): ZipTestEntry[] {
  return [
    { name: 'mimetype', data: new TextEncoder().encode('application/epub+zip') },
    {
      name: 'META-INF/container.xml',
      data: new TextEncoder().encode(
        '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
      ),
    },
    { name: 'OEBPS/cover.jpg', data: new Uint8Array(100_000) },
    ...extra,
  ];
}

async function expectInvalid(archive: Uint8Array, fileSize = archive.length): Promise<void> {
  await expect(
    validateEpubArchive(fileSize, async (offset, length) => archive.slice(offset, offset + length)),
  ).rejects.toBeInstanceOf(EpubValidationError);
}

describe('EPUB container validation', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('accepts a valid illustrated EPUB while using bounded range reads', async () => {
    const archive = makeZip(validEntries());
    const reads: Array<{ offset: number; length: number }> = [];
    await validateEpubArchive(archive.length, async (offset, length) => {
      reads.push({ offset, length });
      return archive.slice(offset, offset + length);
    });

    expect(reads).toHaveLength(2);
    expect(Math.max(...reads.map((read) => read.length))).toBeLessThan(archive.length);
  });

  it('accepts the UTF-8 filename flag used by real Kavita EPUBs', async () => {
    const archive = makeZip(
      validEntries().map((entry) => ({
        ...entry,
        flags: 0x800,
      })),
    );

    await validateEpubArchive(archive.length, async (offset, length) =>
      archive.slice(offset, offset + length),
    );
  });

  it('continues to reject encrypted entries while allowing the UTF-8 flag', async () => {
    await expectInvalid(
      makeZip(
        validEntries().map((entry, index) =>
          index === 0
            ? {
                ...entry,
                flags: 0x801,
              }
            : entry,
        ),
      ),
    );
  });

  it('rejects an encrypted local mimetype header when central directory flags are clear', async () => {
    for (const localFlags of [0x1, 0x40]) {
      const archive = makeZip(
        validEntries().map((entry, index) =>
          index === 0
            ? {
                ...entry,
                flags: 0,
                localFlags,
              }
            : entry,
        ),
      );
      await expect(
        validateEpubArchive(archive.length, async (offset, length) =>
          archive.slice(offset, offset + length),
        ),
      ).rejects.toThrow('The EPUB mimetype local header is malformed.');
      await expectInvalid(archive);
    }
  });

  it('validates deflated META-INF/container.xml entries and rejects corrupt deflate streams', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const xml = new TextEncoder().encode(
      '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
    );
    const deflatedValid = makeZip([
      { name: 'mimetype', data: new TextEncoder().encode('application/epub+zip') },
      {
        name: 'META-INF/container.xml',
        data: new Uint8Array(deflateRawSync(xml)),
        declaredSize: xml.length,
        compressionMethod: 8,
      },
      { name: 'OEBPS/cover.jpg', data: new Uint8Array(100_000) },
    ]);
    await expect(
      validateEpubArchive(deflatedValid.length, async (offset, length) =>
        deflatedValid.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    const malformedXml = new TextEncoder().encode('<container>');
    await expectInvalid(
      makeZip([
        { name: 'mimetype', data: new TextEncoder().encode('application/epub+zip') },
        {
          name: 'META-INF/container.xml',
          data: new Uint8Array(deflateRawSync(malformedXml)),
          declaredSize: malformedXml.length,
          compressionMethod: 8,
        },
      ]),
    );

    await expectInvalid(
      makeZip([
        { name: 'mimetype', data: new TextEncoder().encode('application/epub+zip') },
        {
          name: 'META-INF/container.xml',
          data: new Uint8Array([0xff, 0xff]),
          declaredSize: xml.length,
          compressionMethod: 8,
        },
      ]),
    );

    vi.stubGlobal(
      'DecompressionStream',
      class {
        constructor() {
          throw new TypeError('Unsupported compression format');
        }
      },
    );
    await expect(
      validateEpubArchive(deflatedValid.length, async (offset, length) =>
        deflatedValid.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();
  });

  it('rejects an HTML error body, even when it is larger than the old size check', async () => {
    const body = new TextEncoder().encode(`<html>${'error '.repeat(20)}</html>`);
    await expectInvalid(body);
  });

  it('rejects truncated ZIP data and a missing container entry', async () => {
    const archive = makeZip(validEntries());
    await expectInvalid(archive.slice(0, -3), archive.length);
    await expectInvalid(
      makeZip([{ name: 'mimetype', data: new TextEncoder().encode('application/epub+zip') }]),
    );
  });

  it('repairs a missing container only when one package points to chapters in the ZIP', async () => {
    const packageDocument = {
      name: 'OEBPS/content.opf',
      data: new TextEncoder().encode(
        '<package xmlns="http://www.idpf.org/2007/opf"><metadata/><manifest>' +
          '<item id="chapter" href="chapter.xhtml"/></manifest>' +
          '<spine><itemref idref="chapter"/></spine></package>',
      ),
    };
    const entries = validEntries([
      packageDocument,
      { name: 'OEBPS/chapter.xhtml', data: new TextEncoder().encode('<html/>') },
    ]).filter((entry) => entry.name !== 'META-INF/container.xml');
    const repair = (archive: Uint8Array) =>
      validateEpubArchive(
        archive.length,
        async (offset, length) => archive.slice(offset, offset + length),
        true,
      );
    const original = makeZip(entries);
    await expectInvalid(original);
    const repaired = await repair(original);
    expect(repaired).toBeDefined();
    expect(new TextDecoder().decode(repaired)).toContain('full-path="OEBPS/content.opf"');
    await expect(
      validateEpubArchive(repaired!.length, async (offset, length) =>
        repaired!.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    await expect(
      repair(makeZip([...entries, { ...packageDocument, name: 'alternate.opf' }])),
    ).rejects.toThrow(/missing its required container files/);
    await expect(
      repair(makeZip(entries.filter((entry) => !entry.name.endsWith('.xhtml')))),
    ).rejects.toThrow(/missing its required container files/);
  });

  it('rejects malformed container XML even when the ZIP structure is intact', async () => {
    await expectInvalid(
      makeZip([
        { name: 'mimetype', data: new TextEncoder().encode('application/epub+zip') },
        { name: 'META-INF/container.xml', data: new TextEncoder().encode('<container>') },
      ]),
    );
  });

  it('rejects path traversal and excessive entry counts', async () => {
    await expectInvalid(
      makeZip(validEntries([{ name: '../outside.xhtml', data: new Uint8Array([1]) }])),
    );
    const entries = Array.from({ length: MAX_EPUB_ENTRIES - 1 }, (_, index) => ({
      name: `OEBPS/page-${index}.xhtml`,
      data: new Uint8Array([1]),
    }));
    await expectInvalid(makeZip(validEntries(entries)));
  });

  it('rejects an archive whose declared expanded size exceeds the bound', async () => {
    const archive = makeZip(
      validEntries([
        {
          name: 'OEBPS/huge.bin',
          data: new Uint8Array([1]),
          declaredSize: MAX_EPUB_EXPANDED_SIZE,
        },
      ]),
    );
    await expectInvalid(archive);
  });

  it('rejects an oversized file before reading any bytes', async () => {
    const readRange = vi.fn(async () => new Uint8Array());
    await expect(validateEpubArchive(MAX_EPUB_FILE_SIZE + 1, readRange)).rejects.toBeInstanceOf(
      EpubValidationError,
    );
    expect(readRange).not.toHaveBeenCalled();
  });

  it('accepts Info-ZIP extra fields on mimetype while preserving two range reads', async () => {
    const utLocal = makeExtraField(
      0x5455,
      new Uint8Array([0x03, 0xf5, 0xe1, 0x0b, 0x6b, 0xf5, 0xe1, 0x0b, 0x6b]),
    );
    const utCentral = makeExtraField(0x5455, new Uint8Array([0x03, 0xf5, 0xe1, 0x0b, 0x6b]));
    const uxExtra = makeExtraField(
      0x7875,
      new Uint8Array([0x01, 0x04, 0xe9, 0x03, 0x00, 0x00, 0x04, 0xe9, 0x03, 0x00, 0x00]),
    );
    const archive = makeZip(
      validEntries().map((entry, index) =>
        index === 0
          ? {
              ...entry,
              localExtra: concatBytes(utLocal, uxExtra),
              centralExtra: concatBytes(utCentral, uxExtra),
            }
          : entry,
      ),
    );

    const reads: Array<{ offset: number; length: number }> = [];
    await expect(
      validateEpubArchive(archive.length, async (offset, length) => {
        reads.push({ offset, length });
        return archive.slice(offset, offset + length);
      }),
    ).resolves.toBeUndefined();
    expect(reads).toHaveLength(2);
  });

  it('accepts reordered mimetype entries and rejects invalid mimetype payloads anywhere in the ZIP', async () => {
    const [mimetype, container, cover] = validEntries();
    const reorderedBuffered = makeZip([container!, mimetype!, cover!]);
    await expect(
      validateEpubArchive(reorderedBuffered.length, async (offset, length) =>
        reorderedBuffered.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    // Place mimetype between two 100 KB entries so it lies outside both head and tail buffers.
    const reorderedUnbuffered = makeZip([
      container!,
      cover!,
      {
        ...mimetype!,
        localExtra: makeExtraField(0x5455, new Uint8Array([0x01, 0x00, 0x00, 0x00, 0x00])),
      },
      { name: 'OEBPS/illustration.jpg', data: new Uint8Array(100_000) },
    ]);
    await expect(
      validateEpubArchive(reorderedUnbuffered.length, async (offset, length) =>
        reorderedUnbuffered.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    // Present mimetype with wrong value or compression must always be rejected.
    await expectInvalid(
      makeZip([
        container!,
        { name: 'mimetype', data: new TextEncoder().encode('application/pdf     ') },
        cover!,
      ]),
    );
    await expectInvalid(
      makeZip([
        container!,
        { name: 'mimetype', data: new TextEncoder().encode('text/plain') },
        cover!,
      ]),
    );
    const deflatedMimetype = deflateRawSync(new TextEncoder().encode('application/epub+zip'));
    await expectInvalid(
      makeZip([
        container!,
        {
          name: 'mimetype',
          data: new Uint8Array(deflatedMimetype),
          declaredSize: 20,
          compressionMethod: 8,
        },
        cover!,
      ]),
    );
  });

  it('accepts missing mimetype only when container.xml references a valid .opf package and rejects outer ZIP bundles', async () => {
    const validOpf = {
      name: 'OEBPS/content.opf',
      data: new TextEncoder().encode(
        '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata/>' +
          '<manifest><item id="ch1" href="text/chapter1.xhtml" media-type="application/xhtml+xml"/></manifest>' +
          '<spine><itemref idref="ch1"/></spine></package>',
      ),
    };
    const validChapter = {
      name: 'OEBPS/text/chapter1.xhtml',
      data: new TextEncoder().encode('<html xmlns="http://www.w3.org/1999/xhtml"><body/></html>'),
    };
    const withoutMimetype = makeZip([
      {
        name: 'META-INF/container.xml',
        data: new TextEncoder().encode(
          '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
            '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>' +
            '</container>',
        ),
      },
      validOpf,
      validChapter,
      { name: 'OEBPS/cover.jpg', data: new Uint8Array(100_000) },
    ]);

    const reads: Array<{ offset: number; length: number }> = [];
    await expect(
      validateEpubArchive(withoutMimetype.length, async (offset, length) => {
        reads.push({ offset, length });
        return withoutMimetype.slice(offset, offset + length);
      }),
    ).resolves.toBeUndefined();
    expect(reads).toHaveLength(2);

    // Also works when DOMParser is unavailable (Node fallback).
    vi.stubGlobal('DOMParser', undefined);
    await expect(
      validateEpubArchive(withoutMimetype.length, async (offset, length) =>
        withoutMimetype.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();
    vi.unstubAllGlobals();

    // Outer ZIP bundle wrapping multiple EPUB/chapter files (e.g. Kavita multi-file chapter download).
    const innerEpub = makeZip(validEntries());
    await expectInvalid(
      makeZip([
        { name: 'Volume 1 - Chapter 1.epub', data: innerEpub },
        { name: 'Volume 1 - Chapter 2.epub', data: innerEpub },
      ]),
    );

    // Missing referenced .opf, non-.opf rootfile, wrong rootfile media-type, or missing spine chapter.
    await expectInvalid(makeZip(validEntries().filter((entry) => entry.name !== 'mimetype')));
    await expectInvalid(
      makeZip([
        {
          name: 'META-INF/container.xml',
          data: new TextEncoder().encode(
            '<container><rootfiles><rootfile full-path="OEBPS/document.xml"/></rootfiles></container>',
          ),
        },
        { ...validOpf, name: 'OEBPS/document.xml' },
        validChapter,
      ]),
    );
    await expectInvalid(
      makeZip([
        {
          name: 'META-INF/container.xml',
          data: new TextEncoder().encode(
            '<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/pdf"/></rootfiles></container>',
          ),
        },
        validOpf,
        validChapter,
      ]),
    );
    await expectInvalid(
      makeZip([
        {
          name: 'META-INF/container.xml',
          data: new TextEncoder().encode(
            '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
          ),
        },
        validOpf,
      ]),
    );

    // Container recovery must still reject archives that lack both mimetype and container.xml.
    const missingBoth = makeZip([validOpf, validChapter]);
    await expect(
      validateEpubArchive(
        missingBoth.length,
        async (offset, length) => missingBoth.slice(offset, offset + length),
        true,
      ),
    ).rejects.toThrow(/missing its required container files/);
  });

  it('accepts streaming ZIP64 archives with 0x0001 extra fields and data descriptors', async () => {
    const zip64Sizes = (uncompressed: number, compressed: number, localOffset?: number) => {
      const payload = new Uint8Array(localOffset !== undefined ? 24 : 16);
      write64(payload, 0, uncompressed);
      write64(payload, 8, compressed);
      if (localOffset !== undefined) write64(payload, 16, localOffset);
      return makeExtraField(0x0001, payload);
    };
    const zip64Descriptor = (compressed: number, uncompressed: number) => {
      const descriptor = new Uint8Array(24);
      write32(descriptor, 0, 0x08074b50);
      write64(descriptor, 8, compressed);
      write64(descriptor, 16, uncompressed);
      return descriptor;
    };

    const mimetypeBytes = new TextEncoder().encode('application/epub+zip');
    const containerBytes = new TextEncoder().encode(
      '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
    );
    const coverBytes = new Uint8Array(100_000);

    // Sentinel ZIP64 EOCD + streaming bit-3 flags + 0x0001 extra fields.
    const mimetypeRecordLen = 30 + 8 + 20 + mimetypeBytes.length + 24;
    const containerLocalOffset = mimetypeRecordLen;
    const streamingZip64 = makeZip(
      [
        {
          name: 'mimetype',
          data: mimetypeBytes,
          flags: 0x0008,
          localExtra: zip64Sizes(20, 20),
          dataDescriptor: zip64Descriptor(20, 20),
          centralCompressedSize: 0xffffffff,
          centralUncompressedSize: 0xffffffff,
          centralLocalHeaderOffset: 0xffffffff,
          centralDiskNumber: 0xffff,
          centralExtra: (() => {
            const payload = new Uint8Array(28);
            write64(payload, 0, 20);
            write64(payload, 8, 20);
            write64(payload, 16, 0);
            write32(payload, 24, 0);
            return makeExtraField(0x0001, payload);
          })(),
        },
        {
          name: 'META-INF/container.xml',
          data: containerBytes,
          flags: 0x0808,
          localExtra: zip64Sizes(containerBytes.length, containerBytes.length),
          dataDescriptor: zip64Descriptor(containerBytes.length, containerBytes.length),
          centralUncompressedSize: 0xffffffff,
          centralLocalHeaderOffset: 0xffffffff,
          centralExtra: (() => {
            const payload = new Uint8Array(16);
            write64(payload, 0, containerBytes.length);
            write64(payload, 8, containerLocalOffset);
            return concatBytes(
              makeExtraField(0x5455, new Uint8Array([0x03, 0x01, 0x02, 0x03, 0x04])),
              makeExtraField(0x0001, payload),
            );
          })(),
        },
        {
          name: 'OEBPS/cover.jpg',
          data: coverBytes,
          flags: 0x0008,
          dataDescriptor: zip64Descriptor(coverBytes.length, coverBytes.length),
          centralCompressedSize: 0xffffffff,
          centralUncompressedSize: 0xffffffff,
          centralExtra: zip64Sizes(coverBytes.length, coverBytes.length),
        },
      ],
      {
        eocdDiskNumber: 0xffff,
        eocdCentralDisk: 0xffff,
        eocdEntriesOnDisk: 0xffff,
        eocdEntries: 0xffff,
        eocdCentralSize: 0xffffffff,
        eocdCentralOffset: 0xffffffff,
      },
    );

    await expect(
      validateEpubArchive(streamingZip64.length, async (offset, length) =>
        streamingZip64.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    // Partial-sentinel ZIP64 (like Info-ZIP `zip -fz`, where EOCD keeps non-sentinel counts/sizes
    // alongside sentinel centralDirOffset = 0xffffffff) is accepted and matches JSZip; completely
    // non-sentinel EOCDs with extra 76-byte ZIP64 records are rejected to block JSZip reader.zero shifts.
    const partialSentinelZip64 = makeZip(validEntries(), { eocdCentralOffset: 0xffffffff });
    await expect(
      validateEpubArchive(partialSentinelZip64.length, async (offset, length) =>
        partialSentinelZip64.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();
    await expectInvalid(makeZip(validEntries(), {}));
  });

  it('rejects multi-disk ZIP64 records, truncated 0x0001 fields, and ZIP64 zip-bomb bounds', async () => {
    // Multi-disk ZIP64 end records and 0x0001 disk start numbers.
    await expectInvalid(
      makeZip(validEntries(), { eocdCentralOffset: 0xffffffff, locatorDiskNumber: 1 }),
    );
    await expectInvalid(
      makeZip(validEntries(), { eocdCentralOffset: 0xffffffff, locatorTotalDisks: 2 }),
    );
    await expectInvalid(makeZip(validEntries(), { eocdDiskNumber: 0xffff, zip64DiskNumber: 1 }));
    await expectInvalid(makeZip(validEntries(), { eocdCentralDisk: 0xffff, zip64CentralDisk: 1 }));
    await expectInvalid(
      makeZip(
        validEntries([
          {
            name: 'OEBPS/extra.xhtml',
            data: new Uint8Array([1]),
            centralDiskNumber: 0xffff,
            centralExtra: (() => {
              const payload = new Uint8Array(4);
              write32(payload, 0, 1);
              return makeExtraField(0x0001, payload);
            })(),
          },
        ]),
      ),
    );

    // Missing or truncated 0x0001 extra fields.
    await expectInvalid(
      makeZip(
        validEntries([
          {
            name: 'OEBPS/missing-zip64.bin',
            data: new Uint8Array([1]),
            centralUncompressedSize: 0xffffffff,
          },
        ]),
      ),
    );
    await expectInvalid(
      makeZip(
        validEntries([
          {
            name: 'OEBPS/truncated-header.bin',
            data: new Uint8Array([1]),
            centralExtra: new Uint8Array([0x01, 0x00]),
          },
        ]),
      ),
    );
    await expectInvalid(
      makeZip(
        validEntries([
          {
            name: 'OEBPS/truncated-size.bin',
            data: new Uint8Array([1]),
            centralUncompressedSize: 0xffffffff,
            centralCompressedSize: 0xffffffff,
            centralExtra: (() => {
              const payload = new Uint8Array(8);
              write64(payload, 0, 1);
              return makeExtraField(0x0001, payload);
            })(),
          },
        ]),
      ),
    );

    // ZIP64 zip-bomb expanded sizes and excessive entry counts.
    await expectInvalid(
      makeZip(
        validEntries([
          {
            name: 'OEBPS/zip64-bomb.bin',
            data: new Uint8Array([1]),
            centralUncompressedSize: 0xffffffff,
            centralExtra: (() => {
              const payload = new Uint8Array(8);
              write64(payload, 0, MAX_EPUB_EXPANDED_SIZE + 1);
              return makeExtraField(0x0001, payload);
            })(),
          },
        ]),
      ),
    );
    await expectInvalid(
      makeZip(
        validEntries([
          {
            name: 'OEBPS/zip64-overflow.bin',
            data: new Uint8Array([1]),
            centralUncompressedSize: 0xffffffff,
            centralExtra: (() => {
              const payload = new Uint8Array(8);
              write64(payload, 0, 1n << 54n);
              return makeExtraField(0x0001, payload);
            })(),
          },
        ]),
      ),
    );
    await expectInvalid(
      makeZip(validEntries(), {
        eocdEntriesOnDisk: 0xffff,
        eocdEntries: 0xffff,
        zip64EntriesOnDisk: MAX_EPUB_ENTRIES + 1,
        zip64Entries: MAX_EPUB_ENTRIES + 1,
      }),
    );
  });

  it('assigns typed EpubValidationErrorCode values across validation failures', async () => {
    const expectCode = async (
      archive: Uint8Array,
      expectedCode: EpubValidationErrorCode,
      fileSize = archive.length,
    ) => {
      await expect(
        validateEpubArchive(fileSize, async (offset, length) =>
          archive.slice(offset, offset + length),
        ),
      ).rejects.toMatchObject({
        name: 'EpubValidationError',
        code: expectedCode,
      });
    };

    await expectCode(new Uint8Array(10), 'empty-or-too-small');
    await expectCode(new Uint8Array(0), 'too-large', MAX_EPUB_FILE_SIZE + 1);

    const valid = makeZip(validEntries());
    await expectCode(valid.slice(0, -4), 'truncated', valid.length);

    await expectCode(
      makeZip([
        { name: 'mimetype', data: new TextEncoder().encode('application/pdf     ') },
        validEntries()[1]!,
      ]),
      'not-epub',
    );
    await expectCode(
      makeZip(validEntries(), { eocdCentralOffset: 0xffffffff, locatorTotalDisks: 2 }),
      'unsupported-or-encrypted',
    );
    await expectCode(
      makeZip(validEntries([{ name: '../escape.xhtml', data: new Uint8Array([1]) }])),
      'unsafe-path',
    );
    await expectCode(
      makeZip([{ name: 'mimetype', data: new TextEncoder().encode('application/epub+zip') }]),
      'missing-container',
    );
    await expectCode(
      makeZip([
        validEntries()[0]!,
        { name: 'META-INF/container.xml', data: new TextEncoder().encode('<container>') },
      ]),
      'corrupted-archive',
    );
    await expectCode(
      makeZip(
        validEntries([
          {
            name: 'OEBPS/zip64-bomb.bin',
            data: new Uint8Array([1]),
            centralUncompressedSize: 0xffffffff,
            centralExtra: (() => {
              const payload = new Uint8Array(8);
              write64(payload, 0, MAX_EPUB_EXPANDED_SIZE + 1);
              return makeExtraField(0x0001, payload);
            })(),
          },
        ]),
      ),
      'expanded-too-large',
    );
  });

  it('fails closed on polyglot prefixes, overlapping local spans, extensible ZIP64 sectors, local-name mismatches, and fragment-only spine hrefs', async () => {
    // 1. Prepended HTML/SFX polyglot prefix before relocated ZIP offsets.
    const [mimetype, container, cover] = validEntries();
    const baseZip = makeZip([container!, mimetype!, cover!]);
    const prefix = new TextEncoder().encode('<html><script>alert(1)</script></html>');
    const polyglot = concatBytes(prefix, baseZip);
    // Shift EOCD centralOffset and central directory localHeaderOffsets by prefix.length.
    const eocdPos = polyglot.length - 22;
    const oldCentralOffset =
      polyglot[eocdPos + 16]! |
      (polyglot[eocdPos + 17]! << 8) |
      (polyglot[eocdPos + 18]! << 16) |
      (polyglot[eocdPos + 19]! << 24);
    const newCentralOffset = oldCentralOffset + prefix.length;
    write32(polyglot, eocdPos + 16, newCentralOffset);
    let cdCursor = newCentralOffset;
    for (let i = 0; i < 3; i += 1) {
      const nameLen = polyglot[cdCursor + 28]! | (polyglot[cdCursor + 29]! << 8);
      const extraLen = polyglot[cdCursor + 30]! | (polyglot[cdCursor + 31]! << 8);
      const localOff =
        polyglot[cdCursor + 42]! |
        (polyglot[cdCursor + 43]! << 8) |
        (polyglot[cdCursor + 44]! << 16) |
        (polyglot[cdCursor + 45]! << 24);
      write32(polyglot, cdCursor + 42, localOff + prefix.length);
      cdCursor += 46 + nameLen + extraLen;
    }
    await expect(
      validateEpubArchive(polyglot.length, async (offset, length) =>
        polyglot.slice(offset, offset + length),
      ),
    ).rejects.toMatchObject({ code: 'not-epub' });

    // Even if byte 0 starts with a dummy PK\x03\x04 signature, unindexed leading bytes must fail.
    const dummyPkPrefix = new Uint8Array(64);
    write32(dummyPkPrefix, 0, 0x04034b50);
    const dummyPkArchive = concatBytes(dummyPkPrefix, baseZip);
    const dummyEocdPos = dummyPkArchive.length - 22;
    const dummyCentralOffset = oldCentralOffset + dummyPkPrefix.length;
    write32(dummyPkArchive, dummyEocdPos + 16, dummyCentralOffset);
    cdCursor = dummyCentralOffset;
    for (let i = 0; i < 3; i += 1) {
      const nameLen = dummyPkArchive[cdCursor + 28]! | (dummyPkArchive[cdCursor + 29]! << 8);
      const extraLen = dummyPkArchive[cdCursor + 30]! | (dummyPkArchive[cdCursor + 31]! << 8);
      const localOff =
        dummyPkArchive[cdCursor + 42]! |
        (dummyPkArchive[cdCursor + 43]! << 8) |
        (dummyPkArchive[cdCursor + 44]! << 16) |
        (dummyPkArchive[cdCursor + 45]! << 24);
      write32(dummyPkArchive, cdCursor + 42, localOff + dummyPkPrefix.length);
      cdCursor += 46 + nameLen + extraLen;
    }
    await expectInvalid(dummyPkArchive);

    // 2. Overlapping non-identical local entry spans (entry pointing inside preceding payload).
    await expect(
      validateEpubArchive(
        (() => {
          const overlapping = makeZip(
            validEntries([
              {
                name: 'OEBPS/overlap.bin',
                data: new Uint8Array([1, 2, 3]),
                centralLocalHeaderOffset: 60,
              },
            ]),
          );
          return overlapping;
        })().length,
        async (offset, length) => {
          const overlapping = makeZip(
            validEntries([
              {
                name: 'OEBPS/overlap.bin',
                data: new Uint8Array([1, 2, 3]),
                centralLocalHeaderOffset: 60,
              },
            ]),
          );
          return overlapping.slice(offset, offset + length);
        },
      ),
    ).rejects.toThrow('The EPUB contains overlapping local file headers.');

    // 3. Trailing unexpected bytes in sentinel 0x0001 extra field.
    await expectInvalid(
      makeZip(
        validEntries([
          {
            name: 'OEBPS/trailing-zip64.bin',
            data: new Uint8Array(10),
            centralCompressedSize: 0xffffffff,
            centralExtra: (() => {
              const payload = new Uint8Array(16);
              write64(payload, 0, 10);
              write64(payload, 8, 10);
              return makeExtraField(0x0001, payload);
            })(),
          },
        ]),
      ),
    );

    // 4. ZIP64 extensible data sector (zip64EndSize > 44) rejected to prevent JSZip loop DoS.
    const zip64Base = makeZip(validEntries(), {
      eocdEntriesOnDisk: 0xffff,
      eocdEntries: 0xffff,
    });
    const zip64EndPos = zip64Base.length - 22 - 20 - 56;
    const extensibleSector = new Uint8Array(12);
    const withExtensible = concatBytes(
      zip64Base.slice(0, zip64EndPos + 56),
      extensibleSector,
      zip64Base.slice(zip64EndPos + 56),
    );
    write64(withExtensible, zip64EndPos + 4, 44 + extensibleSector.length);
    await expectInvalid(withExtensible);

    // 5. Central-vs-local filename mismatch on META-INF/container.xml.
    await expect(
      validateEpubArchive(
        makeZip([mimetype!, { ...container!, localName: 'META-INF/not-container.xml' }, cover!])
          .length,
        async (offset, length) =>
          makeZip([
            mimetype!,
            { ...container!, localName: 'META-INF/not-container.xml' },
            cover!,
          ]).slice(offset, offset + length),
      ),
    ).rejects.toThrow('The EPUB container local header is malformed.');

    // 6. Self-referential fragment or container.xml href in missing-mimetype .opf spine.
    const selfRefOpf = makeZip([
      {
        name: 'META-INF/container.xml',
        data: new TextEncoder().encode(
          '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
        ),
      },
      {
        name: 'OEBPS/content.opf',
        data: new TextEncoder().encode(
          '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata/>' +
            '<manifest><item id="self" href="#frag" media-type="application/xhtml+xml"/></manifest>' +
            '<spine><itemref idref="self"/></spine></package>',
        ),
      },
    ]);
    await expectInvalid(selfRefOpf);

    const containerSpineOpf = makeZip([
      {
        name: 'META-INF/container.xml',
        data: new TextEncoder().encode(
          '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
        ),
      },
      {
        name: 'OEBPS/content.opf',
        data: new TextEncoder().encode(
          '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata/>' +
            '<manifest><item id="c" href="../META-INF/container.xml" media-type="application/xhtml+xml"/></manifest>' +
            '<spine><itemref idref="c"/></spine></package>',
        ),
      },
    ]);
    await expectInvalid(containerSpineOpf);

    // 7. EOCD comment smuggling PK\x05\x06 or PK\x06\x07 signatures (JSZip lastIndexOfSignature differential).
    const cleanZip = makeZip(validEntries());
    const fakeEocdComment = new Uint8Array(24);
    write32(fakeEocdComment, 4, 0x06054b50);
    const withFakeEocdComment = concatBytes(cleanZip, fakeEocdComment);
    write16(withFakeEocdComment, cleanZip.length - 2, fakeEocdComment.length);
    await expectInvalid(withFakeEocdComment);

    const cleanZip64 = makeZip(validEntries(), { eocdCentralOffset: 0xffffffff });
    const fakeLocatorComment = new Uint8Array(24);
    write32(fakeLocatorComment, 2, 0x07064b50);
    const withFakeLocatorComment = concatBytes(cleanZip64, fakeLocatorComment);
    write16(withFakeLocatorComment, cleanZip64.length - 2, fakeLocatorComment.length);
    await expectInvalid(withFakeLocatorComment);

    // 8. 0x7075 Info-ZIP Unicode Path extra field traversal, shadowing, and CRC mismatch.
    const testCrc32 = (input: Uint8Array): number => {
      let crc = 0xffffffff;
      for (const byte of input) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit += 1) {
          crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
      }
      return (crc ^ 0xffffffff) >>> 0;
    };
    const makeUnicodePathField = (rawName: string, unicodePath: string, crcOverride?: number) => {
      const rawBytes = new TextEncoder().encode(rawName);
      const unicodeBytes = new TextEncoder().encode(unicodePath);
      const payload = new Uint8Array(5 + unicodeBytes.length);
      payload[0] = 1;
      write32(payload, 1, crcOverride ?? testCrc32(rawBytes));
      payload.set(unicodeBytes, 5);
      return makeExtraField(0x7075, payload);
    };

    // Traversal via 0x7075 fails closed with 'unsafe-path'.
    const traversalUpath = makeZip(
      validEntries([
        {
          name: 'OEBPS/safe.xhtml',
          data: new Uint8Array([1]),
          centralExtra: makeUnicodePathField('OEBPS/safe.xhtml', '../../evil.xhtml'),
        },
      ]),
    );
    await expect(
      validateEpubArchive(traversalUpath.length, async (offset, length) =>
        traversalUpath.slice(offset, offset + length),
      ),
    ).rejects.toMatchObject({ code: 'unsafe-path' });

    // Shadowing META-INF/container.xml via 0x7075 fails closed as duplicate path.
    const shadowedContainerUpath = makeZip(
      validEntries([
        {
          name: 'OEBPS/safe.xml',
          data: new TextEncoder().encode('<malicious/>'),
          centralExtra: makeUnicodePathField('OEBPS/safe.xml', 'META-INF/container.xml'),
        },
      ]),
    );
    await expect(
      validateEpubArchive(shadowedContainerUpath.length, async (offset, length) =>
        shadowedContainerUpath.slice(offset, offset + length),
      ),
    ).rejects.toThrow('The EPUB contains duplicate archive paths.');

    // Mismatched 0x7075 CRC or UTF-8 flag mismatch fails closed.
    await expectInvalid(
      makeZip(
        validEntries([
          {
            name: 'OEBPS/safe.xhtml',
            data: new Uint8Array([1]),
            centralExtra: makeUnicodePathField('OEBPS/safe.xhtml', 'OEBPS/safe.xhtml', 0xdeadbeef),
          },
        ]),
      ),
    );
    await expectInvalid(
      makeZip(
        validEntries([
          {
            name: 'OEBPS/safe.xhtml',
            flags: 0x800,
            data: new Uint8Array([1]),
            centralExtra: makeUnicodePathField('OEBPS/safe.xhtml', 'OEBPS/other.xhtml'),
          },
        ]),
      ),
    );

    // Valid 0x7075 UTF-8 path (e.g. non-ASCII chapter without 0x800) is accepted.
    const validUpath = makeZip(
      validEntries([
        {
          name: 'OEBPS/ch1.xhtml',
          data: new TextEncoder().encode('<html/>'),
          centralExtra: makeUnicodePathField('OEBPS/ch1.xhtml', 'OEBPS/第1章.xhtml'),
        },
      ]),
    );
    await expect(
      validateEpubArchive(validUpath.length, async (offset, length) =>
        validUpath.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    // 9. Deflate bomb in META-INF/container.xml (> 1 MiB inflated despite small declared size) preserves 'too-large'.
    vi.stubGlobal('Blob', NodeBlob);
    const oversizedDeflatedXml = deflateRawSync(new Uint8Array(1024 * 1024 + 64).fill(0x61));
    const deflateBombContainer = makeZip([
      mimetype!,
      {
        name: 'META-INF/container.xml',
        data: new Uint8Array(oversizedDeflatedXml),
        declaredSize: 128,
        compressionMethod: 8,
      },
    ]);
    await expect(
      validateEpubArchive(deflateBombContainer.length, async (offset, length) =>
        deflateBombContainer.slice(offset, offset + length),
      ),
    ).rejects.toMatchObject({
      name: 'EpubValidationError',
      code: 'too-large',
    });

    // 10. <!DOCTYPE entity-expansion declarations in META-INF/container.xml fail closed.
    const doctypeContainer = makeZip([
      mimetype!,
      {
        name: 'META-INF/container.xml',
        data: new TextEncoder().encode(
          '<!DOCTYPE container [<!ENTITY x "boom">]><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
        ),
      },
      cover!,
    ]);
    await expect(
      validateEpubArchive(doctypeContainer.length, async (offset, length) =>
        doctypeContainer.slice(offset, offset + length),
      ),
    ).rejects.toMatchObject({
      name: 'EpubValidationError',
      code: 'corrupted-archive',
    });

    // 11. DOS/Unix directory attributes on non-slash files, Unix symlinks, and backslash spine hrefs fail closed.
    await expect(
      validateEpubArchive(
        makeZip([mimetype!, { ...container!, externalAttributes: 0x10 }, cover!]).length,
        async (offset, length) =>
          makeZip([mimetype!, { ...container!, externalAttributes: 0x10 }, cover!]).slice(
            offset,
            offset + length,
          ),
      ),
    ).rejects.toMatchObject({
      name: 'EpubValidationError',
      code: 'corrupted-archive',
    });
    await expect(
      validateEpubArchive(
        makeZip([
          mimetype!,
          { ...container!, versionMadeBy: 0x0314, externalAttributes: (0o040755 << 16) >>> 0 },
          cover!,
        ]).length,
        async (offset, length) =>
          makeZip([
            mimetype!,
            { ...container!, versionMadeBy: 0x0314, externalAttributes: (0o040755 << 16) >>> 0 },
            cover!,
          ]).slice(offset, offset + length),
      ),
    ).rejects.toMatchObject({
      name: 'EpubValidationError',
      code: 'corrupted-archive',
    });
    await expect(
      validateEpubArchive(
        makeZip(
          validEntries([
            {
              name: 'OEBPS/symlink.xhtml',
              data: new TextEncoder().encode('/etc/passwd'),
              versionMadeBy: 0x0314,
              externalAttributes: (0o120777 << 16) >>> 0,
            },
          ]),
        ).length,
        async (offset, length) =>
          makeZip(
            validEntries([
              {
                name: 'OEBPS/symlink.xhtml',
                data: new TextEncoder().encode('/etc/passwd'),
                versionMadeBy: 0x0314,
                externalAttributes: (0o120777 << 16) >>> 0,
              },
            ]),
          ).slice(offset, offset + length),
      ),
    ).rejects.toMatchObject({
      name: 'EpubValidationError',
      code: 'unsupported-or-encrypted',
    });
    const backslashHrefOpf = makeZip([
      {
        name: 'META-INF/container.xml',
        data: new TextEncoder().encode(
          '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
        ),
      },
      {
        name: 'OEBPS/content.opf',
        data: new TextEncoder().encode(
          '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata/>' +
            '<manifest><item id="ch1" href="text\\chapter1.xhtml" media-type="application/xhtml+xml"/></manifest>' +
            '<spine><itemref idref="ch1"/></spine></package>',
        ),
      },
      {
        name: 'OEBPS/text/chapter1.xhtml',
        data: new TextEncoder().encode('<html/>'),
      },
    ]);
    await expectInvalid(backslashHrefOpf);
  });

  it('validates the bundled Kavita smoke-test EPUB fixture in a single bounded range read', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const fixture = new Uint8Array(
      await readFile(resolve(process.cwd(), 'dev/kavita/data/Books/lorem-ipsum.epub')),
    );

    for (const allowContainerRecovery of [false, true]) {
      const reads: Array<{ offset: number; length: number }> = [];
      await expect(
        validateEpubArchive(
          fixture.length,
          async (offset, length) => {
            expect(offset).toBeGreaterThanOrEqual(0);
            expect(length).toBeGreaterThan(0);
            expect(offset + length).toBeLessThanOrEqual(fixture.length);
            reads.push({ offset, length });
            return fixture.slice(offset, offset + length);
          },
          allowContainerRecovery,
        ),
      ).resolves.toBeUndefined();
      expect(reads).toEqual([{ offset: 0, length: fixture.length }]);
    }

    vi.stubGlobal('DecompressionStream', undefined);
    await expect(
      validateEpubArchive(fixture.length, async (offset, length) =>
        fixture.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();
  });

  it('validates compressed XML, rejects malformed compressed XML and deflate bombs, and supports normal ZIP64 EPUBs on older WebViews without DecompressionStream', async () => {
    vi.stubGlobal('DecompressionStream', undefined);

    const containerXml = new TextEncoder().encode(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
        '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>' +
        '</container>',
    );
    const repeatedMetadata =
      '<dc:subject xmlns:dc="http://purl.org/dc/elements/1.1/">reading</dc:subject>'.repeat(40);
    const opfXml = new TextEncoder().encode(
      `<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata>${repeatedMetadata}</metadata>` +
        '<manifest><item id="ch1" href="text/chapter1.xhtml" media-type="application/xhtml+xml"/></manifest>' +
        '<spine><itemref idref="ch1"/></spine></package>',
    );
    const chapterBytes = new TextEncoder().encode(
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Hello world</p></body></html>',
    );
    const mimetypeEntry: ZipTestEntry = {
      name: 'mimetype',
      data: new TextEncoder().encode('application/epub+zip'),
    };

    // 1. Stored (BTYPE=0, level 0), fixed Huffman (Z_FIXED), and dynamic Huffman (default) deflate streams.
    for (const options of [{ level: 0 }, { strategy: 4 }, {}]) {
      const deflatedContainer = new Uint8Array(deflateRawSync(containerXml, options));
      const archive = makeZip([
        mimetypeEntry,
        {
          name: 'META-INF/container.xml',
          data: deflatedContainer,
          declaredSize: containerXml.length,
          compressionMethod: 8,
        },
        { name: 'OEBPS/cover.jpg', data: new Uint8Array(32_768) },
      ]);
      await expect(
        validateEpubArchive(archive.length, async (offset, length) =>
          archive.slice(offset, offset + length),
        ),
      ).resolves.toBeUndefined();
    }

    // 1b. Trailing bytes after a valid raw DEFLATE stream in META-INF/container.xml remain accepted
    // by the fallback XML decoder (rejectTrailingBytes = false).
    const deflatedContainerWithTrailing = concatBytes(
      new Uint8Array(deflateRawSync(containerXml)),
      new Uint8Array([0x00, 0xde, 0xad, 0xbe, 0xef]),
    );
    const trailingContainerArchive = makeZip([
      mimetypeEntry,
      {
        name: 'META-INF/container.xml',
        data: deflatedContainerWithTrailing,
        declaredSize: containerXml.length,
        compressionMethod: 8,
      },
      { name: 'OEBPS/cover.jpg', data: new Uint8Array(1024) },
    ]);
    await expect(
      validateEpubArchive(trailingContainerArchive.length, async (offset, length) =>
        trailingContainerArchive.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    // 1c. Multi-chunk XML (> 256 KiB, <= 1 MiB) concatenates cleanly across fallback output flushes.
    const multiChunkComment = 'a'.repeat(DEFLATE_FALLBACK_OUTPUT_CHUNK_BYTES + 4096);
    const multiChunkContainerXml = new TextEncoder().encode(
      `<?xml version="1.0" encoding="UTF-8"?><!--${multiChunkComment}-->` +
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
        '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>' +
        '</container>',
    );
    const multiChunkArchive = makeZip([
      mimetypeEntry,
      {
        name: 'META-INF/container.xml',
        data: new Uint8Array(deflateRawSync(multiChunkContainerXml)),
        declaredSize: multiChunkContainerXml.length,
        compressionMethod: 8,
      },
      { name: 'OEBPS/cover.jpg', data: new Uint8Array(1024) },
    ]);
    await expect(
      validateEpubArchive(multiChunkArchive.length, async (offset, length) =>
        multiChunkArchive.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    // 2. Malformed compressed container.xml with valid mimetype MUST fail on older WebViews.
    for (const badXmlText of [
      '<container>',
      '<not-container/>',
      '<!DOCTYPE container [<!ENTITY x "1">]><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
    ]) {
      const badXml = new TextEncoder().encode(badXmlText);
      const badArchive = makeZip([
        mimetypeEntry,
        {
          name: 'META-INF/container.xml',
          data: new Uint8Array(deflateRawSync(badXml)),
          declaredSize: badXml.length,
          compressionMethod: 8,
        },
      ]);
      await expect(
        validateEpubArchive(badArchive.length, async (offset, length) =>
          badArchive.slice(offset, offset + length),
        ),
      ).rejects.toMatchObject({
        name: 'EpubValidationError',
        code: 'corrupted-archive',
      });
    }

    const missingRootfileXml = new TextEncoder().encode('<container><rootfiles/></container>');
    const missingRootfileArchive = makeZip([
      mimetypeEntry,
      {
        name: 'META-INF/container.xml',
        data: new Uint8Array(deflateRawSync(missingRootfileXml)),
        declaredSize: missingRootfileXml.length,
        compressionMethod: 8,
      },
    ]);
    await expect(
      validateEpubArchive(missingRootfileArchive.length, async (offset, length) =>
        missingRootfileArchive.slice(offset, offset + length),
      ),
    ).rejects.toMatchObject({
      name: 'EpubValidationError',
      code: 'missing-container',
    });

    // 3. Corrupt raw deflate streams (empty buffer, reserved BTYPE=3, bad stored NLEN, out-of-range distance, size mismatch) fail closed.
    for (const badCompressed of [
      new Uint8Array(0),
      new Uint8Array([0xff, 0xff]),
      new Uint8Array([0x07]), // BFINAL=1, BTYPE=3 (reserved)
      new Uint8Array([0x01, 0x04, 0x00, 0x00, 0x00, 0x3c, 0x61, 0x2f, 0x3e]), // Stored block with invalid NLEN
      new Uint8Array([0x03, 0x02, 0x00]), // Fixed Huffman match with distance > outLen (outLen === 0)
    ]) {
      const corruptArchive = makeZip([
        mimetypeEntry,
        {
          name: 'META-INF/container.xml',
          data: badCompressed,
          declaredSize: containerXml.length,
          compressionMethod: 8,
        },
      ]);
      await expect(
        validateEpubArchive(corruptArchive.length, async (offset, length) =>
          corruptArchive.slice(offset, offset + length),
        ),
      ).rejects.toMatchObject({
        name: 'EpubValidationError',
        code: 'corrupted-archive',
      });
    }

    const sizeMismatchArchive = makeZip([
      mimetypeEntry,
      {
        name: 'META-INF/container.xml',
        data: new Uint8Array(deflateRawSync(containerXml)),
        declaredSize: containerXml.length + 1,
        compressionMethod: 8,
      },
    ]);
    await expect(
      validateEpubArchive(sizeMismatchArchive.length, async (offset, length) =>
        sizeMismatchArchive.slice(offset, offset + length),
      ),
    ).rejects.toMatchObject({
      name: 'EpubValidationError',
      code: 'corrupted-archive',
    });

    // 4. Deflate bomb (> 1 MiB inflated despite small declaredSize) fails closed with 'too-large' without DecompressionStream.
    const oversizedDeflated = new Uint8Array(
      deflateRawSync(new Uint8Array(1024 * 1024 + 128).fill(0x61)),
    );
    const bombArchive = makeZip([
      mimetypeEntry,
      {
        name: 'META-INF/container.xml',
        data: oversizedDeflated,
        declaredSize: 256,
        compressionMethod: 8,
      },
    ]);
    await expect(
      validateEpubArchive(bombArchive.length, async (offset, length) =>
        bombArchive.slice(offset, offset + length),
      ),
    ).rejects.toMatchObject({
      name: 'EpubValidationError',
      code: 'too-large',
    });

    // 5. Missing-mimetype EPUB and container recovery with deflated container.xml and deflated .opf without DecompressionStream.
    const deflatedMissingMimetype = makeZip([
      {
        name: 'META-INF/container.xml',
        data: new Uint8Array(deflateRawSync(containerXml)),
        declaredSize: containerXml.length,
        compressionMethod: 8,
      },
      {
        name: 'OEBPS/content.opf',
        data: new Uint8Array(deflateRawSync(opfXml)),
        declaredSize: opfXml.length,
        compressionMethod: 8,
      },
      {
        name: 'OEBPS/text/chapter1.xhtml',
        data: new Uint8Array(deflateRawSync(chapterBytes)),
        declaredSize: chapterBytes.length,
        compressionMethod: 8,
      },
    ]);
    await expect(
      validateEpubArchive(deflatedMissingMimetype.length, async (offset, length) =>
        deflatedMissingMimetype.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    const badOpfXml = new TextEncoder().encode('<package xmlns="http://www.idpf.org/2007/opf"/>');
    const badDeflatedMissingMimetype = makeZip([
      {
        name: 'META-INF/container.xml',
        data: new Uint8Array(deflateRawSync(containerXml)),
        declaredSize: containerXml.length,
        compressionMethod: 8,
      },
      {
        name: 'OEBPS/content.opf',
        data: new Uint8Array(deflateRawSync(badOpfXml)),
        declaredSize: badOpfXml.length,
        compressionMethod: 8,
      },
    ]);
    await expect(
      validateEpubArchive(badDeflatedMissingMimetype.length, async (offset, length) =>
        badDeflatedMissingMimetype.slice(offset, offset + length),
      ),
    ).rejects.toMatchObject({
      name: 'EpubValidationError',
      code: 'not-epub',
    });

    const recoverableDeflatedOpf = makeZip([
      mimetypeEntry,
      {
        name: 'OEBPS/content.opf',
        data: new Uint8Array(deflateRawSync(opfXml)),
        declaredSize: opfXml.length,
        compressionMethod: 8,
      },
      {
        name: 'OEBPS/text/chapter1.xhtml',
        data: new Uint8Array(deflateRawSync(chapterBytes)),
        declaredSize: chapterBytes.length,
        compressionMethod: 8,
      },
    ]);
    const repaired = await validateEpubArchive(
      recoverableDeflatedOpf.length,
      async (offset, length) => recoverableDeflatedOpf.slice(offset, offset + length),
      true,
    );
    expect(repaired).toBeDefined();

    // 6. Normal (non-streaming) deflated ZIP64 EPUB validated with and without DecompressionStream.
    const deflatedContainerBytes = new Uint8Array(deflateRawSync(containerXml));
    const deflatedOpfBytes = new Uint8Array(deflateRawSync(opfXml));
    const deflatedChapterBytes = new Uint8Array(deflateRawSync(chapterBytes));
    const zip64ExtraSizesAndOffset = (
      uncompressed: number,
      compressed: number,
      localOffset: number,
    ) => {
      const payload = new Uint8Array(24);
      write64(payload, 0, uncompressed);
      write64(payload, 8, compressed);
      write64(payload, 16, localOffset);
      return makeExtraField(0x0001, payload);
    };
    const mimetypeSpan = 30 + 8 + 20;
    const containerSpan = 30 + 'META-INF/container.xml'.length + deflatedContainerBytes.length;
    const opfSpan = 30 + 'OEBPS/content.opf'.length + deflatedOpfBytes.length;
    const normalZip64Epub = makeZip(
      [
        mimetypeEntry,
        {
          name: 'META-INF/container.xml',
          data: deflatedContainerBytes,
          declaredSize: containerXml.length,
          compressionMethod: 8,
          flags: 0x0800,
          centralCompressedSize: 0xffffffff,
          centralUncompressedSize: 0xffffffff,
          centralLocalHeaderOffset: 0xffffffff,
          centralExtra: zip64ExtraSizesAndOffset(
            containerXml.length,
            deflatedContainerBytes.length,
            mimetypeSpan,
          ),
        },
        {
          name: 'OEBPS/content.opf',
          data: deflatedOpfBytes,
          declaredSize: opfXml.length,
          compressionMethod: 8,
          flags: 0x0800,
          centralCompressedSize: 0xffffffff,
          centralUncompressedSize: 0xffffffff,
          centralLocalHeaderOffset: 0xffffffff,
          centralExtra: zip64ExtraSizesAndOffset(
            opfXml.length,
            deflatedOpfBytes.length,
            mimetypeSpan + containerSpan,
          ),
        },
        {
          name: 'OEBPS/text/chapter1.xhtml',
          data: deflatedChapterBytes,
          declaredSize: chapterBytes.length,
          compressionMethod: 8,
          flags: 0x0800,
          centralCompressedSize: 0xffffffff,
          centralUncompressedSize: 0xffffffff,
          centralLocalHeaderOffset: 0xffffffff,
          centralExtra: zip64ExtraSizesAndOffset(
            chapterBytes.length,
            deflatedChapterBytes.length,
            mimetypeSpan + containerSpan + opfSpan,
          ),
        },
      ],
      {
        eocdEntriesOnDisk: 0xffff,
        eocdEntries: 0xffff,
        eocdCentralSize: 0xffffffff,
        eocdCentralOffset: 0xffffffff,
      },
    );

    await expect(
      validateEpubArchive(normalZip64Epub.length, async (offset, length) =>
        normalZip64Epub.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    // Also verify with native DecompressionStream restored and ensure malformed deflated XML in normal ZIP64 fails.
    vi.unstubAllGlobals();
    vi.stubGlobal('Blob', NodeBlob);
    await expect(
      validateEpubArchive(normalZip64Epub.length, async (offset, length) =>
        normalZip64Epub.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    const malformedXmlBytes = new TextEncoder().encode('<container>');
    const malformedDeflatedBytes = new Uint8Array(deflateRawSync(malformedXmlBytes));
    const malformedNormalZip64 = makeZip(
      [
        mimetypeEntry,
        {
          name: 'META-INF/container.xml',
          data: malformedDeflatedBytes,
          declaredSize: malformedXmlBytes.length,
          compressionMethod: 8,
          centralCompressedSize: 0xffffffff,
          centralUncompressedSize: 0xffffffff,
          centralLocalHeaderOffset: 0xffffffff,
          centralExtra: zip64ExtraSizesAndOffset(
            malformedXmlBytes.length,
            malformedDeflatedBytes.length,
            mimetypeSpan,
          ),
        },
      ],
      {
        eocdCentralSize: 0xffffffff,
        eocdCentralOffset: 0xffffffff,
      },
    );
    for (const disableStream of [false, true]) {
      if (disableStream) vi.stubGlobal('DecompressionStream', undefined);
      await expect(
        validateEpubArchive(malformedNormalZip64.length, async (offset, length) =>
          malformedNormalZip64.slice(offset, offset + length),
        ),
      ).rejects.toMatchObject({
        name: 'EpubValidationError',
        code: 'corrupted-archive',
      });
    }
  });

  it('parses OPF spine item counts across standard, repaired, missing-mimetype, Node fallback, CBZ, and oversized OPF archives', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const fixture = new Uint8Array(
      await readFile(resolve(process.cwd(), 'dev/kavita/data/Books/lorem-ipsum.epub')),
    );
    await expect(
      validateEpubArchive(
        fixture.length,
        async (offset, length) => fixture.slice(offset, offset + length),
        { includeMetadata: true },
      ),
    ).resolves.toEqual({ spineCount: 2, linearSpineCount: 2 });

    // Build a 25-chapter standard EPUB, missing-mimetype EPUB, and missing-container repairable EPUB.
    const containerXml = new TextEncoder().encode(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
        '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>' +
        '</container>',
    );
    const chapterEntries: ZipTestEntry[] = Array.from({ length: 25 }, (_, i) => ({
      name: `OEBPS/text/ch${i + 1}.xhtml`,
      data: new TextEncoder().encode(`<html xmlns="http://www.w3.org/1999/xhtml"><body/></html>`),
    }));
    const opf25 = new TextEncoder().encode(
      '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">' +
        '<metadata><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">25 Chapters</dc:title></metadata>' +
        `<manifest>${chapterEntries
          .map(
            (_, i) =>
              `<item id="c${i + 1}" href="text/ch${i + 1}.xhtml" media-type="application/xhtml+xml"/>`,
          )
          .join('')}</manifest>` +
        `<spine>${chapterEntries.map((_, i) => `<itemref idref="c${i + 1}"/>`).join('')}</spine>` +
        '</package>',
    );
    const mimetypeEntry: ZipTestEntry = {
      name: 'mimetype',
      data: new TextEncoder().encode('application/epub+zip'),
    };

    const standard25 = makeZip([
      mimetypeEntry,
      { name: 'META-INF/container.xml', data: containerXml },
      { name: 'OEBPS/content.opf', data: opf25 },
      ...chapterEntries,
    ]);
    await expect(
      validateEpubArchive(
        standard25.length,
        async (offset, length) => standard25.slice(offset, offset + length),
        { includeMetadata: true },
      ),
    ).resolves.toEqual({ spineCount: 25, linearSpineCount: 25 });

    // Node fallback without DOMParser still parses 25 spine itemrefs.
    vi.stubGlobal('DOMParser', undefined);
    await expect(
      validateEpubArchive(
        standard25.length,
        async (offset, length) => standard25.slice(offset, offset + length),
        { includeMetadata: true },
      ),
    ).resolves.toEqual({ spineCount: 25, linearSpineCount: 25 });

    const missingMimetype25 = makeZip([
      { name: 'META-INF/container.xml', data: containerXml },
      { name: 'OEBPS/content.opf', data: opf25 },
      ...chapterEntries,
    ]);
    await expect(
      validateEpubArchive(
        missingMimetype25.length,
        async (offset, length) => missingMimetype25.slice(offset, offset + length),
        { includeMetadata: true },
      ),
    ).resolves.toEqual({ spineCount: 25, linearSpineCount: 25 });
    vi.unstubAllGlobals();
    vi.stubGlobal('Blob', NodeBlob);

    // Repairable archive missing container.xml returns repaired bytes and spineCount = 25.
    const repairable25 = makeZip([
      mimetypeEntry,
      { name: 'OEBPS/content.opf', data: opf25 },
      ...chapterEntries,
    ]);
    const repairedResult = await validateEpubArchive(
      repairable25.length,
      async (offset, length) => repairable25.slice(offset, offset + length),
      { allowContainerRecovery: true, includeMetadata: true },
    );
    expect(repairedResult.repaired).toBeInstanceOf(Uint8Array);
    expect(repairedResult.spineCount).toBe(25);
    expect(repairedResult.linearSpineCount).toBe(25);

    // Multi-file outer CBZ reports inner EPUB transferredSize and spineCount = 25.
    const makeStoredArchiveWithCrc = (items: Array<{ name: string; data: Uint8Array }>) => {
      const encodedItems = items.map((item) => ({
        name: new TextEncoder().encode(item.name),
        data: item.data,
        crc: crc32(item.data) >>> 0,
      }));
      const localBytes = encodedItems.reduce(
        (sum, item) => sum + 30 + item.name.length + item.data.length,
        0,
      );
      const centralBytes = encodedItems.reduce((sum, item) => sum + 46 + item.name.length, 0);
      const zip = new Uint8Array(localBytes + centralBytes + 22);
      let pos = 0;
      const offsets: number[] = [];
      for (const item of encodedItems) {
        offsets.push(pos);
        write32(zip, pos, 0x04034b50);
        write16(zip, pos + 4, 20);
        write32(zip, pos + 14, item.crc);
        write32(zip, pos + 18, item.data.length);
        write32(zip, pos + 22, item.data.length);
        write16(zip, pos + 26, item.name.length);
        pos += 30;
        zip.set(item.name, pos);
        pos += item.name.length;
        zip.set(item.data, pos);
        pos += item.data.length;
      }
      const centralPos = pos;
      encodedItems.forEach((item, idx) => {
        write32(zip, pos, 0x02014b50);
        write16(zip, pos + 4, 20);
        write16(zip, pos + 6, 20);
        write32(zip, pos + 16, item.crc);
        write32(zip, pos + 20, item.data.length);
        write32(zip, pos + 24, item.data.length);
        write16(zip, pos + 28, item.name.length);
        write32(zip, pos + 42, offsets[idx]!);
        pos += 46;
        zip.set(item.name, pos);
        pos += item.name.length;
      });
      write32(zip, pos, 0x06054b50);
      write16(zip, pos + 8, encodedItems.length);
      write16(zip, pos + 10, encodedItems.length);
      write32(zip, pos + 12, centralBytes);
      write32(zip, pos + 16, centralPos);
      return zip;
    };
    const outerCbz = makeStoredArchiveWithCrc([
      { name: 'vol1.epub', data: standard25 },
      { name: 'notes.txt', data: new Uint8Array(4096) },
    ]);
    const preparedCbz = await prepareDownloadedEpub(
      outerCbz.length,
      async (offset, length) => outerCbz.slice(offset, offset + length),
      { fileName: 'vol1.epub', expectedByteSize: standard25.length },
      { includeMetadata: true },
    );
    expect(preparedCbz.transferredSize).toBe(standard25.length);
    expect(preparedCbz.spineCount).toBe(25);
    expect(preparedCbz.linearSpineCount).toBe(25);
    expect(preparedCbz.bytes?.length).toBe(standard25.length);

    // EPUB with 8 linear chapters + 4 linear="no" endnotes exposes linearSpineCount = 8 alongside total spineCount = 12.
    const mixedOpf12 = new TextEncoder().encode(
      '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">' +
        '<metadata><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">Mixed Linear</dc:title></metadata>' +
        `<manifest>${chapterEntries
          .slice(0, 12)
          .map(
            (_, i) =>
              `<item id="c${i + 1}" href="text/ch${i + 1}.xhtml" media-type="application/xhtml+xml"/>`,
          )
          .join('')}</manifest>` +
        `<spine>${chapterEntries
          .slice(0, 12)
          .map((_, i) => `<itemref idref="c${i + 1}"${i >= 8 ? ' linear="no"' : ''}/>`)
          .join('')}</spine>` +
        '</package>',
    );
    const mixedArchive = makeZip([
      mimetypeEntry,
      { name: 'META-INF/container.xml', data: containerXml },
      { name: 'OEBPS/content.opf', data: mixedOpf12 },
      ...chapterEntries.slice(0, 12),
    ]);
    await expect(
      validateEpubArchive(
        mixedArchive.length,
        async (offset, length) => mixedArchive.slice(offset, offset + length),
        { includeMetadata: true },
      ),
    ).resolves.toEqual({ spineCount: 12, linearSpineCount: 8 });
    vi.stubGlobal('DOMParser', undefined);
    await expect(
      validateEpubArchive(
        mixedArchive.length,
        async (offset, length) => mixedArchive.slice(offset, offset + length),
        { includeMetadata: true },
      ),
    ).resolves.toEqual({ spineCount: 12, linearSpineCount: 8 });
    vi.unstubAllGlobals();
    vi.stubGlobal('Blob', NodeBlob);

    // All-linear="no" OPF falls back to total spineCount.
    const allLinearNoOpf = new TextEncoder().encode(
      '<package xmlns="http://www.idpf.org/2007/opf" version="3.0">' +
        '<metadata><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">All Non-Linear</dc:title></metadata>' +
        `<manifest>${chapterEntries
          .slice(0, 3)
          .map(
            (_, i) =>
              `<item id="c${i + 1}" href="text/ch${i + 1}.xhtml" media-type="application/xhtml+xml"/>`,
          )
          .join('')}</manifest>` +
        `<spine>${chapterEntries
          .slice(0, 3)
          .map((_, i) => `<itemref idref="c${i + 1}" linear="no"/>`)
          .join('')}</spine>` +
        '</package>',
    );
    const allLinearNoArchive = makeZip([
      mimetypeEntry,
      { name: 'META-INF/container.xml', data: containerXml },
      { name: 'OEBPS/content.opf', data: allLinearNoOpf },
      ...chapterEntries.slice(0, 3),
    ]);
    await expect(
      validateEpubArchive(
        allLinearNoArchive.length,
        async (offset, length) => allLinearNoArchive.slice(offset, offset + length),
        { includeMetadata: true },
      ),
    ).resolves.toEqual({ spineCount: 3, linearSpineCount: 3 });

    // Oversized OPF (> MAX_CONTAINER_XML_SIZE = 1 MiB) is never read into memory during spine inspection.
    const oversizedOpfPadding = ' '.repeat(1024 * 1024 + 64);
    const oversizedOpf = new TextEncoder().encode(
      `<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata>${oversizedOpfPadding}</metadata><manifest><item id="c1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`,
    );
    const largeChapter = new Uint8Array(128 * 1024);
    const oversizedOpfArchive = makeZip([
      mimetypeEntry,
      { name: 'META-INF/container.xml', data: containerXml },
      { name: 'OEBPS/big-pre.bin', data: largeChapter },
      { name: 'OEBPS/content.opf', data: oversizedOpf },
      { name: 'OEBPS/big-post.bin', data: largeChapter },
    ]);
    const readOffsets: Array<{ offset: number; length: number }> = [];
    const oversizedResult = await validateEpubArchive(
      oversizedOpfArchive.length,
      async (offset, length) => {
        readOffsets.push({ offset, length });
        return oversizedOpfArchive.slice(offset, offset + length);
      },
      { includeMetadata: true },
    );
    expect(oversizedResult).toEqual({ spineCount: null, linearSpineCount: null });
    expect(readOffsets.every((r) => r.length <= 66_000)).toBe(true);
  });

  const makeStoredArchiveWithCrc = (items: Array<{ name: string; data: Uint8Array }>) => {
    const encodedItems = items.map((item) => ({
      name: new TextEncoder().encode(item.name),
      data: item.data,
      crc: crc32(item.data) >>> 0,
    }));
    const localBytes = encodedItems.reduce(
      (sum, item) => sum + 30 + item.name.length + item.data.length,
      0,
    );
    const centralBytes = encodedItems.reduce((sum, item) => sum + 46 + item.name.length, 0);
    const zip = new Uint8Array(localBytes + centralBytes + 22);
    let pos = 0;
    const offsets: number[] = [];
    for (const item of encodedItems) {
      offsets.push(pos);
      write32(zip, pos, 0x04034b50);
      write16(zip, pos + 4, 20);
      write32(zip, pos + 14, item.crc);
      write32(zip, pos + 18, item.data.length);
      write32(zip, pos + 22, item.data.length);
      write16(zip, pos + 26, item.name.length);
      pos += 30;
      zip.set(item.name, pos);
      pos += item.name.length;
      zip.set(item.data, pos);
      pos += item.data.length;
    }
    const centralPos = pos;
    encodedItems.forEach((item, idx) => {
      write32(zip, pos, 0x02014b50);
      write16(zip, pos + 4, 20);
      write16(zip, pos + 6, 20);
      write32(zip, pos + 16, item.crc);
      write32(zip, pos + 20, item.data.length);
      write32(zip, pos + 24, item.data.length);
      write16(zip, pos + 28, item.name.length);
      write32(zip, pos + 42, offsets[idx]!);
      pos += 46;
      zip.set(item.name, pos);
      pos += item.name.length;
    });
    write32(zip, pos, 0x06054b50);
    write16(zip, pos + 8, encodedItems.length);
    write16(zip, pos + 10, encodedItems.length);
    write32(zip, pos + 12, centralBytes);
    write32(zip, pos + 16, centralPos);
    return zip;
  };

  it('extracts a unique .epub basename from a multi-file chapter archive when remoteFileSize is 0 or shifted, while rejecting duplicate basenames', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const duneEpub = makeZip(validEntries());
    const otherEpub = makeZip(
      validEntries([{ name: 'OEBPS/appendix.xhtml', data: new Uint8Array(2048) }]),
    );

    const mixedArchive = makeStoredArchiveWithCrc([
      { name: 'Dune.pdf', data: new Uint8Array(8192) },
      { name: 'Dune.epub', data: duneEpub },
    ]);
    const mixedBookZeroSize = {
      id: 'primary:77:7001',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 77,
      chapterId: 7001,
      fileId: 8002,
      fileName: 'Dune.epub',
      fileSize: 0,
      remoteFileSize: 0,
      multiFileChapter: true,
      syncProgress: false,
    };
    const mixedTarget = buildBookArchiveTarget(mixedBookZeroSize, [mixedBookZeroSize]);
    expect(mixedTarget).toMatchObject({
      fileName: 'Dune.epub',
      expectedByteSize: null,
    });
    expect(mixedTarget.multiEpub).toBeFalsy();
    expect(mixedTarget.ambiguous).toBeFalsy();
    await expect(
      prepareDownloadedEpub(
        mixedArchive.length,
        async (offset, length) => mixedArchive.slice(offset, offset + length),
        buildBookArchiveTarget(mixedBookZeroSize, [mixedBookZeroSize]),
      ),
    ).resolves.toEqual(duneEpub);

    const multiEpubArchive = makeStoredArchiveWithCrc([
      { name: 'ed1/File-2114.epub', data: duneEpub },
      { name: 'ed2/File-2115.epub', data: otherEpub },
    ]);
    const sibling2114StaleSize = {
      id: 'primary:82:1406:2114',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 82,
      chapterId: 1406,
      fileId: 2114,
      fileName: 'File-2114.epub',
      fileSize: duneEpub.length + 4096,
      remoteFileSize: duneEpub.length + 4096,
      multiFileChapter: true,
      syncProgress: false,
    };
    const sibling2115ZeroSize = {
      id: 'primary:82:1406:2115',
      serverId: 'primary',
      libraryId: 1,
      seriesId: 82,
      chapterId: 1406,
      fileId: 2115,
      fileName: 'File-2115.epub',
      fileSize: 0,
      remoteFileSize: 0,
      multiFileChapter: true,
      syncProgress: false,
    };
    const siblings = [sibling2114StaleSize, sibling2115ZeroSize];
    await expect(
      prepareDownloadedEpub(
        multiEpubArchive.length,
        async (offset, length) => multiEpubArchive.slice(offset, offset + length),
        buildBookArchiveTarget(sibling2114StaleSize, siblings),
      ),
    ).resolves.toEqual(duneEpub);
    await expect(
      prepareDownloadedEpub(
        multiEpubArchive.length,
        async (offset, length) => multiEpubArchive.slice(offset, offset + length),
        buildBookArchiveTarget(sibling2115ZeroSize, siblings),
      ),
    ).resolves.toEqual(otherEpub);

    // Duplicate basenames in archive or catalog fail closed instead of guessing
    const duplicateArchive = makeStoredArchiveWithCrc([
      { name: 'disc1/Dune.epub', data: duneEpub },
      { name: 'disc2/Dune.epub', data: otherEpub },
    ]);
    await expect(
      prepareDownloadedEpub(
        duplicateArchive.length,
        async (offset, length) => duplicateArchive.slice(offset, offset + length),
        buildBookArchiveTarget(mixedBookZeroSize, [mixedBookZeroSize]),
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);

    const duplicateCatalogSiblings = [
      sibling2114StaleSize,
      { ...sibling2115ZeroSize, fileName: 'File-2114.epub' },
    ];
    await expect(
      prepareDownloadedEpub(
        multiEpubArchive.length,
        async (offset, length) => multiEpubArchive.slice(offset, offset + length),
        buildBookArchiveTarget(sibling2114StaleSize, duplicateCatalogSiblings),
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);
  });

  it('ignores retained offline rows (remoteAvailable: false) when building single-file and multi-EPUB archive targets', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const duneEpub = makeZip(validEntries());
    const otherEpub = makeZip(
      validEntries([{ name: 'OEBPS/appendix.xhtml', data: new Uint8Array(2048) }]),
    );

    const revisedSingleBook = {
      id: 'primary:1:1',
      serverId: 'primary',
      seriesId: 1,
      chapterId: 1,
      fileName: 'Chapter-1-Revised.epub',
      fileSize: duneEpub.length,
      remoteFileSize: duneEpub.length,
      remoteAvailable: true,
    };
    const retainedDistinctOfflineSibling = {
      id: 'primary:1:1:offline',
      serverId: 'primary',
      seriesId: 1,
      chapterId: 1,
      fileName: 'Chapter-1-Original.epub',
      fileSize: duneEpub.length,
      remoteFileSize: duneEpub.length,
      remoteAvailable: false,
    };
    const distinctTarget = buildBookArchiveTarget(revisedSingleBook, [
      revisedSingleBook,
      retainedDistinctOfflineSibling,
    ]);
    expect(distinctTarget.multiEpub).toBeFalsy();
    expect(distinctTarget.ambiguous).toBeFalsy();
    const distinctInspected = await inspectDownloadedChapterResponse(
      duneEpub.length,
      async (offset, length) => duneEpub.slice(offset, offset + length),
      distinctTarget,
    );
    expect(distinctInspected.kind).toBe('direct-epub');

    const retainedMatchingOfflineSibling = {
      ...retainedDistinctOfflineSibling,
      fileName: 'Chapter-1-Revised.epub',
    };
    const matchingTarget = buildBookArchiveTarget(revisedSingleBook, [
      revisedSingleBook,
      retainedMatchingOfflineSibling,
    ]);
    expect(matchingTarget.multiEpub).toBeFalsy();
    expect(matchingTarget.ambiguous).toBeFalsy();
    const matchingInspected = await inspectDownloadedChapterResponse(
      duneEpub.length,
      async (offset, length) => duneEpub.slice(offset, offset + length),
      matchingTarget,
    );
    expect(matchingInspected.kind).toBe('direct-epub');

    const multiEpubArchive = makeStoredArchiveWithCrc([
      { name: 'ed1/File-2114.epub', data: duneEpub },
      { name: 'ed2/File-2115.epub', data: otherEpub },
    ]);
    const activeMultiA = {
      id: 'primary:82:1406:2114',
      serverId: 'primary',
      seriesId: 82,
      chapterId: 1406,
      fileName: 'File-2114.epub',
      fileSize: duneEpub.length,
      remoteFileSize: duneEpub.length,
      remoteAvailable: true,
    };
    const activeMultiB = {
      id: 'primary:82:1406:2115',
      serverId: 'primary',
      seriesId: 82,
      chapterId: 1406,
      fileName: 'File-2115.epub',
      fileSize: otherEpub.length,
      remoteFileSize: otherEpub.length,
    };
    const retainedMultiOffline = {
      id: 'primary:82:1406:2114:offline',
      serverId: 'primary',
      seriesId: 82,
      chapterId: 1406,
      fileName: 'File-2114.epub',
      fileSize: duneEpub.length,
      remoteFileSize: duneEpub.length,
      remoteAvailable: false,
    };
    const multiTargetWithOffline = buildBookArchiveTarget(activeMultiA, [
      activeMultiA,
      activeMultiB,
      retainedMultiOffline,
    ]);
    expect(multiTargetWithOffline.multiEpub).toBe(true);
    expect(multiTargetWithOffline.ambiguous).toBeFalsy();
    await expect(
      prepareDownloadedEpub(
        multiEpubArchive.length,
        async (offset, length) => multiEpubArchive.slice(offset, offset + length),
        multiTargetWithOffline,
      ),
    ).resolves.toEqual(duneEpub);

    const activeAmbiguousTarget = buildBookArchiveTarget(activeMultiA, [
      activeMultiA,
      { ...activeMultiB, fileName: 'File-2114.epub' },
      retainedMultiOffline,
    ]);
    expect(activeAmbiguousTarget.multiEpub).toBe(true);
    expect(activeAmbiguousTarget.ambiguous).toBe(true);
    await expect(
      inspectDownloadedChapterResponse(
        multiEpubArchive.length,
        async (offset, length) => multiEpubArchive.slice(offset, offset + length),
        activeAmbiguousTarget,
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);
  });

  it('allows outer .cbz bundles up to 2 GiB wire and 4 GiB expanded while keeping 512 MiB / 1 GiB limits on each EPUB', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const sampleEpub = new Uint8Array(
      await readFile(resolve(process.cwd(), 'dev/kavita/data/Books/lorem-ipsum.epub')),
    );
    const compressedEpub = new Uint8Array(deflateRawSync(sampleEpub));
    const epubCrc = crc32(sampleEpub);

    const buildVirtualOuterCbz = (options: {
      totalWireSize: number;
      totalExpandedSize: number;
      innerEpubDeclaredSize?: number;
      innerEpubCompressed?: Uint8Array;
    }) => {
      const innerPayload = options.innerEpubCompressed ?? compressedEpub;
      const innerUncompressed = options.innerEpubDeclaredSize ?? sampleEpub.length;
      const name0 = new TextEncoder().encode('supplement/part-1.pdf');
      const name1 = new TextEncoder().encode('supplement/part-2.pdf');
      const name2 = new TextEncoder().encode('volumes/Target.epub');

      const makeLocalHeader = (
        nameBytes: Uint8Array,
        entryCrc: number,
        compSize: number,
        uncompSize: number,
      ) => {
        const header = new Uint8Array(30 + nameBytes.length);
        write32(header, 0, 0x04034b50);
        write16(header, 4, 20);
        write16(header, 6, 0x800);
        write16(header, 8, 8);
        write32(header, 14, entryCrc);
        write32(header, 18, compSize);
        write32(header, 22, uncompSize);
        write16(header, 26, nameBytes.length);
        header.set(nameBytes, 30);
        return header;
      };

      const centralLength = 46 * 3 + name0.length + name1.length + name2.length;
      const eocdLength = 22;
      const entry2RecordLength = 30 + name2.length + innerPayload.length;
      const centralOffset = options.totalWireSize - eocdLength - centralLength;
      const entry2Offset = centralOffset - entry2RecordLength;

      const remainingWire = entry2Offset - (30 + name0.length) - (30 + name1.length);
      const comp0 = Math.floor(remainingWire / 2);
      const comp1 = remainingWire - comp0;
      const entry0Offset = 0;
      const entry1Offset = 30 + name0.length + comp0;

      const remainingExpanded = options.totalExpandedSize - innerUncompressed;
      const uncomp0 = Math.min(2_500_000_000, Math.floor(remainingExpanded / 2));
      const uncomp1 = remainingExpanded - uncomp0;

      const header0 = makeLocalHeader(name0, 0, comp0, uncomp0);
      // If uncomp1 exceeds 32-bit 0xffffffff, encode ZIP64 extra field in central directory
      const needsZip64For1 = uncomp1 >= 0xffffffff;
      const zip64Extra1 = new Uint8Array(12);
      if (needsZip64For1) {
        write16(zip64Extra1, 0, 0x0001);
        write16(zip64Extra1, 2, 8);
        write64(zip64Extra1, 4, uncomp1);
      }
      const actualCentralLength = centralLength + (needsZip64For1 ? zip64Extra1.length : 0);
      const actualCentralOffset = options.totalWireSize - eocdLength - actualCentralLength;
      const actualEntry2Offset = actualCentralOffset - entry2RecordLength;
      const actualComp1 = comp1 - (needsZip64For1 ? zip64Extra1.length : 0);

      const header1 = makeLocalHeader(name1, 0, actualComp1, needsZip64For1 ? 0xffffffff : uncomp1);
      const header2 = makeLocalHeader(
        name2,
        epubCrc,
        innerPayload.length,
        innerUncompressed >= 0xffffffff ? 0xffffffff : innerUncompressed,
      );

      const tailSegment = new Uint8Array(entry2RecordLength + actualCentralLength + eocdLength);
      tailSegment.set(header2, 0);
      tailSegment.set(innerPayload, header2.length);

      let cursor = entry2RecordLength;
      const writeCentral = (
        nameBytes: Uint8Array,
        entryCrc: number,
        compSize: number,
        uncompSize: number,
        localOffset: number,
        extra?: Uint8Array,
      ) => {
        const extraBytes = extra ?? new Uint8Array(0);
        write32(tailSegment, cursor, 0x02014b50);
        write16(tailSegment, cursor + 4, 45);
        write16(tailSegment, cursor + 6, 45);
        write16(tailSegment, cursor + 8, 0x800);
        write16(tailSegment, cursor + 10, 8);
        write32(tailSegment, cursor + 16, entryCrc);
        write32(tailSegment, cursor + 20, compSize);
        write32(tailSegment, cursor + 24, uncompSize);
        write16(tailSegment, cursor + 28, nameBytes.length);
        write16(tailSegment, cursor + 30, extraBytes.length);
        write32(tailSegment, cursor + 42, localOffset);
        tailSegment.set(nameBytes, cursor + 46);
        tailSegment.set(extraBytes, cursor + 46 + nameBytes.length);
        cursor += 46 + nameBytes.length + extraBytes.length;
      };

      writeCentral(name0, 0, comp0, uncomp0, entry0Offset);
      writeCentral(
        name1,
        0,
        actualComp1,
        needsZip64For1 ? 0xffffffff : uncomp1,
        entry1Offset,
        needsZip64For1 ? zip64Extra1 : undefined,
      );
      writeCentral(name2, epubCrc, innerPayload.length, innerUncompressed, actualEntry2Offset);

      write32(tailSegment, cursor, 0x06054b50);
      write16(tailSegment, cursor + 8, 3);
      write16(tailSegment, cursor + 10, 3);
      write32(tailSegment, cursor + 12, actualCentralLength);
      write32(tailSegment, cursor + 16, actualCentralOffset);

      const segments = [
        { start: entry0Offset, bytes: header0 },
        { start: entry1Offset, bytes: header1 },
        { start: actualEntry2Offset, bytes: tailSegment },
      ];

      const readRange = async (offset: number, length: number): Promise<Uint8Array> => {
        const end = Math.min(options.totalWireSize, offset + length);
        if (offset < 0 || end <= offset) return new Uint8Array(0);
        const out = new Uint8Array(end - offset);
        for (const seg of segments) {
          const segEnd = seg.start + seg.bytes.length;
          const overlapStart = Math.max(offset, seg.start);
          const overlapEnd = Math.min(end, segEnd);
          if (overlapStart < overlapEnd) {
            out.set(
              seg.bytes.subarray(overlapStart - seg.start, overlapEnd - seg.start),
              overlapStart - offset,
            );
          }
        }
        return out;
      };

      return { fileSize: options.totalWireSize, readRange };
    };

    // 1. Exact 2 GiB wire and 4 GiB expanded outer .cbz succeeds for a valid < 512 MiB inner EPUB
    const maxValidBundle = buildVirtualOuterCbz({
      totalWireSize: MAX_CHAPTER_ARCHIVE_FILE_SIZE,
      totalExpandedSize: MAX_CHAPTER_ARCHIVE_EXPANDED_SIZE,
    });
    const extracted = await prepareDownloadedEpub(
      maxValidBundle.fileSize,
      maxValidBundle.readRange,
      { fileName: 'Target.epub', expectedByteSize: sampleEpub.length },
    );
    expect(extracted).toEqual(sampleEpub);

    // 2. Outer .cbz above 2 GiB wire is rejected with too-large
    const overWireBundle = buildVirtualOuterCbz({
      totalWireSize: MAX_CHAPTER_ARCHIVE_FILE_SIZE,
      totalExpandedSize: MAX_EPUB_EXPANDED_SIZE,
    });
    await expect(
      prepareDownloadedEpub(MAX_CHAPTER_ARCHIVE_FILE_SIZE + 1, overWireBundle.readRange, {
        fileName: 'Target.epub',
      }),
    ).rejects.toMatchObject({ code: 'too-large' });

    // 3. Outer .cbz above 4 GiB expanded is rejected with expanded-too-large
    const overExpandedBundle = buildVirtualOuterCbz({
      totalWireSize: MAX_CHAPTER_ARCHIVE_FILE_SIZE,
      totalExpandedSize: MAX_CHAPTER_ARCHIVE_EXPANDED_SIZE + 1,
    });
    await expect(
      prepareDownloadedEpub(overExpandedBundle.fileSize, overExpandedBundle.readRange, {
        fileName: 'Target.epub',
      }),
    ).rejects.toMatchObject({ code: 'expanded-too-large' });

    // 4. Inner EPUB > 512 MiB inside an otherwise valid outer .cbz is rejected with too-large
    const oversizedInnerEpubBundle = buildVirtualOuterCbz({
      totalWireSize: 700 * 1024 * 1024,
      totalExpandedSize: 900 * 1024 * 1024,
      innerEpubDeclaredSize: MAX_EPUB_FILE_SIZE + 1,
    });
    await expect(
      prepareDownloadedEpub(oversizedInnerEpubBundle.fileSize, oversizedInnerEpubBundle.readRange, {
        fileName: 'Target.epub',
      }),
    ).rejects.toMatchObject({ code: 'too-large' });

    // 5. Direct top-level EPUB > 512 MiB passed to prepareDownloadedEpub is still rejected with too-large
    const buildVirtualOversizedTopLevelEpub = (totalWireSize: number) => {
      const mimeName = new TextEncoder().encode('mimetype');
      const mimeData = new TextEncoder().encode('application/epub+zip');
      const padName = new TextEncoder().encode('OEBPS/huge.bin');
      const centralLength = 46 * 2 + mimeName.length + padName.length;
      const centralOffset = totalWireSize - 22 - centralLength;
      const mimeRecordLen = 30 + mimeName.length + mimeData.length;
      const padOffset = mimeRecordLen;
      const padCompSize = centralOffset - padOffset - (30 + padName.length);

      const headBytes = new Uint8Array(mimeRecordLen + 30 + padName.length);
      write32(headBytes, 0, 0x04034b50);
      write16(headBytes, 4, 20);
      write32(headBytes, 14, crc32(mimeData));
      write32(headBytes, 18, mimeData.length);
      write32(headBytes, 22, mimeData.length);
      write16(headBytes, 26, mimeName.length);
      headBytes.set(mimeName, 30);
      headBytes.set(mimeData, 30 + mimeName.length);

      write32(headBytes, padOffset, 0x04034b50);
      write16(headBytes, padOffset + 4, 20);
      write16(headBytes, padOffset + 8, 8);
      write32(headBytes, padOffset + 18, padCompSize);
      write32(headBytes, padOffset + 22, padCompSize);
      write16(headBytes, padOffset + 26, padName.length);
      headBytes.set(padName, padOffset + 30);

      const tailBytes = new Uint8Array(centralLength + 22);
      let c = 0;
      write32(tailBytes, c, 0x02014b50);
      write16(tailBytes, c + 4, 20);
      write16(tailBytes, c + 6, 20);
      write32(tailBytes, c + 16, crc32(mimeData));
      write32(tailBytes, c + 20, mimeData.length);
      write32(tailBytes, c + 24, mimeData.length);
      write16(tailBytes, c + 28, mimeName.length);
      write32(tailBytes, c + 42, 0);
      tailBytes.set(mimeName, c + 46);
      c += 46 + mimeName.length;

      write32(tailBytes, c, 0x02014b50);
      write16(tailBytes, c + 4, 20);
      write16(tailBytes, c + 6, 20);
      write16(tailBytes, c + 10, 8);
      write32(tailBytes, c + 20, padCompSize);
      write32(tailBytes, c + 24, padCompSize);
      write16(tailBytes, c + 28, padName.length);
      write32(tailBytes, c + 42, padOffset);
      tailBytes.set(padName, c + 46);
      c += 46 + padName.length;

      write32(tailBytes, c, 0x06054b50);
      write16(tailBytes, c + 8, 2);
      write16(tailBytes, c + 10, 2);
      write32(tailBytes, c + 12, centralLength);
      write32(tailBytes, c + 16, centralOffset);

      return async (offset: number, length: number): Promise<Uint8Array> => {
        const end = Math.min(totalWireSize, offset + length);
        const out = new Uint8Array(Math.max(0, end - offset));
        for (const seg of [
          { start: 0, bytes: headBytes },
          { start: centralOffset, bytes: tailBytes },
        ]) {
          const s = Math.max(offset, seg.start);
          const e = Math.min(end, seg.start + seg.bytes.length);
          if (s < e) {
            out.set(seg.bytes.subarray(s - seg.start, e - seg.start), s - offset);
          }
        }
        return out;
      };
    };

    const oversizedDirectSize = MAX_EPUB_FILE_SIZE + 1024;
    const oversizedDirectRead = buildVirtualOversizedTopLevelEpub(oversizedDirectSize);
    await expect(
      prepareDownloadedEpub(oversizedDirectSize, oversizedDirectRead),
    ).rejects.toMatchObject({ code: 'too-large' });
    await expect(
      validateEpubArchive(oversizedDirectSize, oversizedDirectRead),
    ).rejects.toMatchObject({ code: 'too-large' });
  });

  it('streams chunks through inflateBoundedEntry and rolling CRC-32 without holding full uncompressed copies and extracts unambiguous siblings', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const payload = new Uint8Array(2 * 1024 * 1024 + 321);
    for (let index = 0; index < payload.length; index += 1) {
      payload[index] = (index * 31 + (index >>> 10)) & 0xff;
    }
    const deflated = new Uint8Array(deflateRawSync(payload));

    let chunkCalls = 0;
    let maxSingleChunkBytes = 0;
    let rollingTotal = 0;
    let runningCrc = 0;
    await inflateBoundedEntry(
      0,
      deflated.length,
      payload.length,
      async (offset, length) => deflated.subarray(offset, offset + length),
      (chunk) => {
        chunkCalls += 1;
        maxSingleChunkBytes = Math.max(maxSingleChunkBytes, chunk.byteLength);
        rollingTotal += chunk.byteLength;
        runningCrc = crc32(chunk, runningCrc);
      },
    );
    expect(chunkCalls).toBeGreaterThan(1);
    expect(maxSingleChunkBytes).toBeLessThan(payload.length);
    expect(rollingTotal).toBe(payload.length);
    expect(runningCrc >>> 0).toBe(crc32(payload) >>> 0);

    // Rethrows sink AbortError untouched instead of masking as corrupted-archive
    const abortError = new DOMException('Aborted', 'AbortError');
    await expect(
      inflateBoundedEntry(
        0,
        deflated.length,
        payload.length,
        async (offset, length) => deflated.subarray(offset, offset + length),
        () => {
          throw abortError;
        },
      ),
    ).rejects.toBe(abortError);

    // Multi-sibling inspection extracts primary + unambiguous sibling and skips ambiguous or corrupt CRC entries
    const primaryEpub = new Uint8Array(
      await readFile(resolve(process.cwd(), 'dev/kavita/data/Books/lorem-ipsum.epub')),
    );
    const comment = new TextEncoder().encode('vol-2');
    const siblingEpub = new Uint8Array(primaryEpub.length + comment.length);
    siblingEpub.set(primaryEpub);
    siblingEpub[primaryEpub.length - 2] = comment.length;
    siblingEpub[primaryEpub.length - 1] = 0;
    siblingEpub.set(comment, primaryEpub.length);

    const makeMixedArchiveWithCrc = (
      items: Array<{ name: string; data: Uint8Array; compressionMethod: 0 | 8 }>,
    ) => {
      const encoded = items.map((item) => ({
        name: new TextEncoder().encode(item.name),
        rawSize: item.data.length,
        compressed:
          item.compressionMethod === 8 ? new Uint8Array(deflateRawSync(item.data)) : item.data,
        compressionMethod: item.compressionMethod,
        crc: crc32(item.data) >>> 0,
      }));
      const localBytes = encoded.reduce(
        (sum, item) => sum + 30 + item.name.length + item.compressed.length,
        0,
      );
      const centralBytes = encoded.reduce((sum, item) => sum + 46 + item.name.length, 0);
      const zip = new Uint8Array(localBytes + centralBytes + 22);
      let pos = 0;
      const offsets: number[] = [];
      for (const item of encoded) {
        offsets.push(pos);
        write32(zip, pos, 0x04034b50);
        write16(zip, pos + 4, 20);
        write16(zip, pos + 8, item.compressionMethod);
        write32(zip, pos + 14, item.crc);
        write32(zip, pos + 18, item.compressed.length);
        write32(zip, pos + 22, item.rawSize);
        write16(zip, pos + 26, item.name.length);
        pos += 30;
        zip.set(item.name, pos);
        pos += item.name.length;
        zip.set(item.compressed, pos);
        pos += item.compressed.length;
      }
      const centralPos = pos;
      encoded.forEach((item, idx) => {
        write32(zip, pos, 0x02014b50);
        write16(zip, pos + 4, 20);
        write16(zip, pos + 6, 20);
        write16(zip, pos + 10, item.compressionMethod);
        write32(zip, pos + 16, item.crc);
        write32(zip, pos + 20, item.compressed.length);
        write32(zip, pos + 24, item.rawSize);
        write16(zip, pos + 28, item.name.length);
        write32(zip, pos + 42, offsets[idx]!);
        pos += 46;
        zip.set(item.name, pos);
        pos += item.name.length;
      });
      write32(zip, pos, 0x06054b50);
      write16(zip, pos + 8, encoded.length);
      write16(zip, pos + 10, encoded.length);
      write32(zip, pos + 12, centralBytes);
      write32(zip, pos + 16, centralPos);
      return zip;
    };

    const outer = makeMixedArchiveWithCrc([
      { name: 'vol1/Vol-01.epub', data: primaryEpub, compressionMethod: 8 },
      { name: 'vol2/Vol-02.epub', data: siblingEpub, compressionMethod: 0 },
      { name: 'dup-a/Bonus.epub', data: primaryEpub, compressionMethod: 8 },
      { name: 'dup-b/Bonus.epub', data: siblingEpub, compressionMethod: 8 },
    ]);

    const inspected = await inspectDownloadedChapterResponse(
      outer.length,
      async (offset, length) => outer.subarray(offset, offset + length),
      { fileName: 'Vol-01.epub', expectedByteSize: primaryEpub.length, multiEpub: true },
    );
    expect(inspected.kind).toBe('chapter-archive');
    if (inspected.kind !== 'chapter-archive') return;

    const primaryOut = new Uint8Array(primaryEpub.length);
    let pOff = 0;
    await inspected.extractPrimary((chunk) => {
      primaryOut.set(chunk, pOff);
      pOff += chunk.byteLength;
    });
    expect(primaryOut).toEqual(primaryEpub);

    const siblingOut = new Uint8Array(siblingEpub.length);
    let sOff = 0;
    const extractedSiblingLen = await inspected.matchAndExtractSibling(
      { fileName: 'Vol-02.epub', expectedByteSize: siblingEpub.length, multiEpub: true },
      (chunk) => {
        siblingOut.set(chunk, sOff);
        sOff += chunk.byteLength;
      },
    );
    expect(extractedSiblingLen).toBe(siblingEpub.length);
    expect(siblingOut).toEqual(siblingEpub);

    // Ambiguous target or duplicate basename inside archive returns null without throwing
    await expect(
      inspected.matchAndExtractSibling(
        { fileName: 'Bonus.epub', ambiguous: true, multiEpub: true },
        () => {},
      ),
    ).resolves.toBeNull();
    await expect(
      inspected.matchAndExtractSibling({ fileName: 'Bonus.epub', multiEpub: true }, () => {}),
    ).resolves.toBeNull();
    // Re-claiming already-claimed Vol-01 entry returns null
    await expect(
      inspected.matchAndExtractSibling({ fileName: 'Vol-01.epub', multiEpub: true }, () => {}),
    ).resolves.toBeNull();
  });

  it('streams raw DEFLATE fallback with bounded input and output windows on WebViews without deflate-raw support', async () => {
    // Build a ~3.3 MiB payload whose compressed representation exceeds 2 MiB (> 2x input window)
    // while exercising full 32 KiB LZ77 backward distances across 256 KiB output flush boundaries.
    const payloadLength = 3 * 1024 * 1024 + 345_678;
    const payload = new Uint8Array(payloadLength);
    let prng = 0x9e3779b9;
    let cursor = 0;
    while (cursor < payloadLength) {
      // 96 KiB high-entropy run (keeps compressed stream > 2 MiB)
      const highEntropyEnd = Math.min(payloadLength, cursor + 96 * 1024);
      while (cursor < highEntropyEnd) {
        prng ^= prng << 13;
        prng ^= prng >>> 17;
        prng ^= prng << 5;
        payload[cursor] = prng & 0xff;
        cursor += 1;
      }
      // 32 KiB back-reference copy at exact max RFC 1951 distance (32,768 bytes)
      const backRefEnd = Math.min(payloadLength, cursor + 32 * 1024);
      while (cursor < backRefEnd) {
        payload[cursor] = payload[cursor - 32 * 1024]!;
        cursor += 1;
      }
    }
    const expectedCrc = crc32(payload) >>> 0;

    const deflatedDynamic = new Uint8Array(deflateRawSync(payload));
    expect(deflatedDynamic.byteLength).toBeGreaterThan(2 * DEFLATE_FALLBACK_INPUT_WINDOW_BYTES);

    const forceFallbackModes: Array<() => void> = [
      () => {
        vi.stubGlobal(
          'DecompressionStream',
          class {
            constructor(format: string) {
              throw new TypeError(`Unsupported compression format: ${format}`);
            }
          },
        );
      },
      () => {
        vi.stubGlobal('DecompressionStream', undefined);
      },
    ];

    for (const stubFallback of forceFallbackModes) {
      stubFallback();

      const events: Array<'read' | 'chunk'> = [];
      let maxReadLength = 0;
      let readCalls = 0;
      let maxChunkLength = 0;
      let chunkCalls = 0;
      let producedTotal = 0;
      let runningCrc = 0;

      await inflateBoundedEntry(
        64,
        deflatedDynamic.byteLength,
        payload.byteLength,
        async (offset, length) => {
          events.push('read');
          readCalls += 1;
          maxReadLength = Math.max(maxReadLength, length);
          const rel = offset - 64;
          return deflatedDynamic.subarray(rel, rel + length);
        },
        (chunk) => {
          events.push('chunk');
          chunkCalls += 1;
          maxChunkLength = Math.max(maxChunkLength, chunk.byteLength);
          producedTotal += chunk.byteLength;
          runningCrc = crc32(chunk, runningCrc);
        },
      );

      expect(readCalls).toBeGreaterThanOrEqual(3);
      expect(maxReadLength).toBeLessThanOrEqual(DEFLATE_FALLBACK_INPUT_WINDOW_BYTES);
      expect(chunkCalls).toBeGreaterThanOrEqual(
        Math.ceil(payload.byteLength / DEFLATE_FALLBACK_OUTPUT_CHUNK_BYTES),
      );
      expect(maxChunkLength).toBeLessThanOrEqual(DEFLATE_FALLBACK_OUTPUT_CHUNK_BYTES);
      expect(producedTotal).toBe(payload.byteLength);
      expect(runningCrc >>> 0).toBe(expectedCrc);

      // Output chunks must be emitted incrementally BEFORE later input windows are read.
      const firstChunkIdx = events.indexOf('chunk');
      const lastReadIdx = events.lastIndexOf('read');
      expect(firstChunkIdx).toBeGreaterThan(0);
      expect(firstChunkIdx).toBeLessThan(lastReadIdx);
    }

    // Stored (level 0) and fixed-Huffman (strategy 4) multi-window streams also honor both bounds.
    vi.stubGlobal(
      'DecompressionStream',
      class {
        constructor() {
          throw new TypeError('deflate-raw unsupported');
        }
      },
    );
    const mediumPayload = payload.subarray(0, 600 * 1024 + 19);
    const mediumCrc = crc32(mediumPayload) >>> 0;
    for (const zlibOptions of [{ level: 0 }, { strategy: 4 }]) {
      const compressed = new Uint8Array(deflateRawSync(mediumPayload, zlibOptions));
      let maxOut = 0;
      let totalOut = 0;
      let running = 0;
      await inflateBoundedEntry(
        0,
        compressed.byteLength,
        mediumPayload.byteLength,
        async (offset, length) => {
          expect(length).toBeLessThanOrEqual(DEFLATE_FALLBACK_INPUT_WINDOW_BYTES);
          return compressed.subarray(offset, offset + length);
        },
        (chunk) => {
          maxOut = Math.max(maxOut, chunk.byteLength);
          totalOut += chunk.byteLength;
          running = crc32(chunk, running);
        },
      );
      expect(maxOut).toBeLessThanOrEqual(DEFLATE_FALLBACK_OUTPUT_CHUNK_BYTES);
      expect(totalOut).toBe(mediumPayload.byteLength);
      expect(running >>> 0).toBe(mediumCrc);
    }

    // Virtual 400 MiB compressed / 450 MiB declared entry stops reading after the first bounded
    // window on early abort or declared-size overrun without reading or allocating 400+ MiB.
    const hugeCompressedSize = 400 * 1024 * 1024;
    let abortBytesRead = 0;
    const abortError = new DOMException('Aborted', 'AbortError');
    await expect(
      inflateBoundedEntry(
        0,
        hugeCompressedSize,
        450 * 1024 * 1024,
        async (offset, length) => {
          expect(length).toBeLessThanOrEqual(DEFLATE_FALLBACK_INPUT_WINDOW_BYTES);
          abortBytesRead += length;
          return deflatedDynamic.subarray(
            offset % 1024,
            Math.min(deflatedDynamic.byteLength, (offset % 1024) + length),
          );
        },
        () => {
          throw abortError;
        },
      ),
    ).rejects.toBe(abortError);
    expect(abortBytesRead).toBeLessThanOrEqual(DEFLATE_FALLBACK_INPUT_WINDOW_BYTES);

    const overCapPayload = new Uint8Array(DEFLATE_FALLBACK_OUTPUT_CHUNK_BYTES + 4096).fill(0x5a);
    const overCapDeflated = new Uint8Array(deflateRawSync(overCapPayload));
    let bombBytesRead = 0;
    await expect(
      inflateBoundedEntry(
        0,
        hugeCompressedSize,
        DEFLATE_FALLBACK_OUTPUT_CHUNK_BYTES + 128,
        async (offset, length) => {
          expect(length).toBeLessThanOrEqual(DEFLATE_FALLBACK_INPUT_WINDOW_BYTES);
          bombBytesRead += length;
          const out = new Uint8Array(length);
          if (offset < overCapDeflated.byteLength) {
            const slice = overCapDeflated.subarray(
              offset,
              Math.min(overCapDeflated.byteLength, offset + length),
            );
            out.set(slice, 0);
          }
          return out;
        },
        () => {},
      ),
    ).rejects.toMatchObject({
      name: 'EpubValidationError',
      code: 'expanded-too-large',
    });
    expect(bombBytesRead).toBeLessThanOrEqual(DEFLATE_FALLBACK_INPUT_WINDOW_BYTES);

    // Trailing unconsumed compressed bytes after BFINAL=1 fail closed without reading the full tail.
    const smallValidDeflated = new Uint8Array(deflateRawSync(new Uint8Array(512).fill(0x42)));
    let trailingBytesRead = 0;
    await expect(
      inflateBoundedEntry(
        0,
        hugeCompressedSize,
        512,
        async (offset, length) => {
          trailingBytesRead += length;
          const out = new Uint8Array(length);
          if (offset < smallValidDeflated.byteLength) {
            out.set(
              smallValidDeflated.subarray(
                offset,
                Math.min(smallValidDeflated.byteLength, offset + length),
              ),
              0,
            );
          }
          return out;
        },
        () => {},
      ),
    ).rejects.toMatchObject({
      name: 'EpubValidationError',
      code: 'corrupted-archive',
    });
    expect(trailingBytesRead).toBeLessThanOrEqual(DEFLATE_FALLBACK_INPUT_WINDOW_BYTES);

    // Outer .cbz entry whose compressedSize exceeds MAX_EPUB_FILE_SIZE + input window is rejected
    // upfront with 'too-large' before reading entry payload bytes.
    const bloatedName = new TextEncoder().encode('Target.epub');
    const bloatedCompSize = MAX_EPUB_FILE_SIZE + DEFLATE_FALLBACK_INPUT_WINDOW_BYTES + 1;
    const bloatedCentralOffset = 30 + bloatedName.length + bloatedCompSize;
    const bloatedCentralLen = 46 + bloatedName.length;
    const bloatedTotalSize = bloatedCentralOffset + bloatedCentralLen + 22;
    const bloatedHead = new Uint8Array(30 + bloatedName.length);
    write32(bloatedHead, 0, 0x04034b50);
    write16(bloatedHead, 4, 20);
    write16(bloatedHead, 8, 8);
    write32(bloatedHead, 18, bloatedCompSize);
    write32(bloatedHead, 22, 4096);
    write16(bloatedHead, 26, bloatedName.length);
    bloatedHead.set(bloatedName, 30);
    const bloatedTail = new Uint8Array(bloatedCentralLen + 22);
    write32(bloatedTail, 0, 0x02014b50);
    write16(bloatedTail, 4, 20);
    write16(bloatedTail, 6, 20);
    write16(bloatedTail, 10, 8);
    write32(bloatedTail, 20, bloatedCompSize);
    write32(bloatedTail, 24, 4096);
    write16(bloatedTail, 28, bloatedName.length);
    write32(bloatedTail, 42, 0);
    bloatedTail.set(bloatedName, 46);
    write32(bloatedTail, bloatedCentralLen, 0x06054b50);
    write16(bloatedTail, bloatedCentralLen + 8, 1);
    write16(bloatedTail, bloatedCentralLen + 10, 1);
    write32(bloatedTail, bloatedCentralLen + 12, bloatedCentralLen);
    write32(bloatedTail, bloatedCentralLen + 16, bloatedCentralOffset);

    let readCalls = 0;
    await expect(
      prepareDownloadedEpub(
        bloatedTotalSize,
        async (offset, length) => {
          readCalls += 1;
          const end = Math.min(bloatedTotalSize, offset + length);
          const out = new Uint8Array(Math.max(0, end - offset));
          for (const seg of [
            { start: 0, bytes: bloatedHead },
            { start: bloatedCentralOffset, bytes: bloatedTail },
          ]) {
            const s = Math.max(offset, seg.start);
            const e = Math.min(end, seg.start + seg.bytes.length);
            if (s < e) {
              out.set(seg.bytes.subarray(s - seg.start, e - seg.start), s - offset);
            }
          }
          return out;
        },
        { fileName: 'Target.epub' },
      ),
    ).rejects.toMatchObject({
      name: 'EpubValidationError',
      code: 'too-large',
    });
    // Only inspectZipArchive's 4 KiB head and 64 KiB EOCD tail reads run; zero entry reads occur.
    expect(readCalls).toBe(2);
  });

  it('permits RFC 1951 dynamic-block HDIST counts 31 and 32 and rejects reserved distance symbols 30 and 31 at decode time', async () => {
    vi.stubGlobal('Blob', NodeBlob);

    const buildDynamicDeflateBlock = (options: {
      hdistCount: 31 | 32;
      literals: Uint8Array;
      backRefDistSym?: number;
      zeroReservedLengths?: boolean;
    }): Uint8Array => {
      // HLIT = 258 (symbols 0..257): 254 symbols of length 8 + 4 symbols of length 9 => Kraft sum 1.
      const hlit = 258;
      const litLengths = new Uint8Array(hlit);
      litLengths.fill(8, 0, 254);
      litLengths.fill(9, 254, 258);

      // HDIST = 31 or 32: either assign non-zero lengths across all hdist symbols
      // or zero lengths on reserved symbols 30/31 (PKZIP-style trailing zero lengths).
      const hdist = options.hdistCount;
      const distLengths = new Uint8Array(hdist);
      if (options.zeroReservedLengths) {
        // 2 symbols (0 and 1) of length 4 + 14 symbols (2..15) of length 4 = 16 * 2^-4 = 1,
        // leaving symbols 16..hdist-1 (including 30/31) with code length 0.
        distLengths.fill(4, 0, 16);
      } else if (hdist === 31) {
        distLengths[0] = 4;
        distLengths.fill(5, 1, 31);
      } else {
        distLengths.fill(5, 0, 32);
      }

      const buildCanonicalCodes = (lengths: Uint8Array) => {
        const maxBits = Math.max(...lengths);
        const count = new Int32Array(maxBits + 1);
        for (const len of lengths) {
          if (len > 0) count[len]! += 1;
        }
        const nextCode = new Int32Array(maxBits + 1);
        let code = 0;
        for (let bits = 1; bits <= maxBits; bits += 1) {
          code = (code + count[bits - 1]!) << 1;
          nextCode[bits] = code;
        }
        const codes = new Int32Array(lengths.length);
        for (let sym = 0; sym < lengths.length; sym += 1) {
          const len = lengths[sym]!;
          if (len > 0) {
            codes[sym] = nextCode[len]!;
            nextCode[len]! += 1;
          }
        }
        return codes;
      };

      const litCodes = buildCanonicalCodes(litLengths);
      const distCodes = buildCanonicalCodes(distLengths);

      // Only code lengths {0, 4, 5, 8, 9} appear; assign lengths {1, 3, 3, 3, 3} => 1/2 + 4/8 = 1.
      const codeLengthOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
      const clLengths = new Uint8Array(19);
      clLengths[0] = 1;
      clLengths[4] = 3;
      clLengths[5] = 3;
      clLengths[8] = 3;
      clLengths[9] = 3;
      const clCodes = buildCanonicalCodes(clLengths);
      const hclen = 12; // covers indices 0..11 in codeLengthOrder (includes 0, 8, 9, 5, 4)

      const bytes: number[] = [];
      let bitBuf = 0;
      let bitCount = 0;
      const writeBitsLsb = (val: number, count: number) => {
        for (let i = 0; i < count; i += 1) {
          bitBuf |= ((val >>> i) & 1) << bitCount;
          bitCount += 1;
          if (bitCount === 8) {
            bytes.push(bitBuf);
            bitBuf = 0;
            bitCount = 0;
          }
        }
      };
      const writeHuffmanMsb = (huffCode: number, len: number) => {
        for (let i = len - 1; i >= 0; i -= 1) {
          writeBitsLsb((huffCode >>> i) & 1, 1);
        }
      };

      // Block header: BFINAL=1, BTYPE=2 (dynamic Huffman)
      writeBitsLsb(1, 1);
      writeBitsLsb(2, 2);
      writeBitsLsb(hlit - 257, 5);
      writeBitsLsb(hdist - 1, 5);
      writeBitsLsb(hclen - 4, 4);

      for (let i = 0; i < hclen; i += 1) {
        const sym = codeLengthOrder[i]!;
        writeBitsLsb(clLengths[sym]!, 3);
      }

      for (let sym = 0; sym < hlit; sym += 1) {
        const len = litLengths[sym]!;
        writeHuffmanMsb(clCodes[len]!, clLengths[len]!);
      }
      for (let sym = 0; sym < hdist; sym += 1) {
        const len = distLengths[sym]!;
        writeHuffmanMsb(clCodes[len]!, clLengths[len]!);
      }

      for (const byte of options.literals) {
        writeHuffmanMsb(litCodes[byte]!, litLengths[byte]!);
      }

      if (options.backRefDistSym !== undefined) {
        // Symbol 257 = copy length 3 (0 extra bits)
        writeHuffmanMsb(litCodes[257]!, litLengths[257]!);
        writeHuffmanMsb(distCodes[options.backRefDistSym]!, distLengths[options.backRefDistSym]!);
      }

      // End-of-block symbol 256
      writeHuffmanMsb(litCodes[256]!, litLengths[256]!);
      if (bitCount > 0) {
        bytes.push(bitBuf);
      }
      return new Uint8Array(bytes);
    };

    const xmlPrefix = new TextEncoder().encode(
      '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container> ',
    );
    // With backRefDistSym = 0 (distance 1, length 3), repeats trailing ' ' 3 more times.
    const expectedValidXml = new Uint8Array(xmlPrefix.length + 3);
    expectedValidXml.set(xmlPrefix, 0);
    expectedValidXml.fill(0x20, xmlPrefix.length);

    const forceFallbackModes: Array<() => void> = [
      () => {
        vi.stubGlobal(
          'DecompressionStream',
          class {
            constructor(format: string) {
              throw new TypeError(`Unsupported compression format: ${format}`);
            }
          },
        );
      },
      () => {
        vi.stubGlobal('DecompressionStream', undefined);
      },
    ];

    for (const hdistCount of [31, 32] as const) {
      for (const zeroReservedLengths of [false, true]) {
        const validStream = buildDynamicDeflateBlock({
          hdistCount,
          literals: xmlPrefix,
          backRefDistSym: 0,
          zeroReservedLengths,
        });

        // 1. Streaming fallback (inflateRawStreamBounded) accepts HDIST counts 31 and 32.
        for (const stubFallback of forceFallbackModes) {
          stubFallback();
          const chunks: Uint8Array[] = [];
          await inflateBoundedEntry(
            0,
            validStream.byteLength,
            expectedValidXml.byteLength,
            async (offset, length) => validStream.subarray(offset, offset + length),
            (chunk) => {
              chunks.push(chunk);
            },
          );
          expect(concatBytes(...chunks)).toEqual(expectedValidXml);
        }

        // 2. XML metadata validation (readXmlEntry via inflateRawStreamBounded) accepts HDIST 31 and 32.
        const epubWithDynamicHdist = makeZip([
          { name: 'mimetype', data: new TextEncoder().encode('application/epub+zip') },
          {
            name: 'META-INF/container.xml',
            data: validStream,
            declaredSize: expectedValidXml.byteLength,
            compressionMethod: 8,
          },
          { name: 'OEBPS/cover.jpg', data: new Uint8Array(1024) },
        ]);
        await expect(
          validateEpubArchive(epubWithDynamicHdist.byteLength, async (offset, length) =>
            epubWithDynamicHdist.slice(offset, offset + length),
          ),
        ).resolves.toBeUndefined();
      }
    }

    // 3. Reserved distance symbols 30 and 31 are rejected at decode time in both entry points.
    const reservedCases: Array<{ hdistCount: 31 | 32; distSym: 30 | 31 }> = [
      { hdistCount: 31, distSym: 30 },
      { hdistCount: 32, distSym: 30 },
      { hdistCount: 32, distSym: 31 },
    ];

    for (const { hdistCount, distSym } of reservedCases) {
      const reservedStream = buildDynamicDeflateBlock({
        hdistCount,
        literals: xmlPrefix,
        backRefDistSym: distSym,
      });

      for (const stubFallback of forceFallbackModes) {
        stubFallback();
        await expect(
          inflateBoundedEntry(
            0,
            reservedStream.byteLength,
            expectedValidXml.byteLength,
            async (offset, length) => reservedStream.subarray(offset, offset + length),
            () => {},
          ),
        ).rejects.toMatchObject({
          name: 'EpubValidationError',
          code: 'corrupted-archive',
        });
      }

      const invalidEpub = makeZip([
        { name: 'mimetype', data: new TextEncoder().encode('application/epub+zip') },
        {
          name: 'META-INF/container.xml',
          data: reservedStream,
          declaredSize: expectedValidXml.byteLength,
          compressionMethod: 8,
        },
      ]);
      await expect(
        validateEpubArchive(invalidEpub.byteLength, async (offset, length) =>
          invalidEpub.slice(offset, offset + length),
        ),
      ).rejects.toMatchObject({
        name: 'EpubValidationError',
        code: 'corrupted-archive',
      });
    }

    // 4. Fixed-Huffman blocks (BTYPE=1) also reject reserved distance symbols 30 and 31 at decode time.
    const buildFixedBlockWithDistSym = (distSym: 30 | 31): Uint8Array => {
      const bytes: number[] = [];
      let bitBuf = 0;
      let bitCount = 0;
      const writeBitsLsb = (val: number, count: number) => {
        for (let i = 0; i < count; i += 1) {
          bitBuf |= ((val >>> i) & 1) << bitCount;
          bitCount += 1;
          if (bitCount === 8) {
            bytes.push(bitBuf);
            bitBuf = 0;
            bitCount = 0;
          }
        }
      };
      const writeHuffmanMsb = (huffCode: number, len: number) => {
        for (let i = len - 1; i >= 0; i -= 1) {
          writeBitsLsb((huffCode >>> i) & 1, 1);
        }
      };
      // BFINAL=1, BTYPE=1 (fixed Huffman)
      writeBitsLsb(1, 1);
      writeBitsLsb(1, 2);
      // Literal 'A' (0x41 = 65): fixed literal 0..143 uses 8-bit code (0x30 + sym)
      writeHuffmanMsb(0x30 + 0x41, 8);
      // Length symbol 257 (length 3, 0 extra bits): fixed 256..279 uses 7-bit code (sym - 256) = 1
      writeHuffmanMsb(1, 7);
      // Distance symbol 30 or 31: fixed distance uses 5-bit code = distSym
      writeHuffmanMsb(distSym, 5);
      // EOB 256: 7-bit code 0
      writeHuffmanMsb(0, 7);
      if (bitCount > 0) bytes.push(bitBuf);
      return new Uint8Array(bytes);
    };

    for (const distSym of [30, 31] as const) {
      const fixedReserved = buildFixedBlockWithDistSym(distSym);
      for (const stubFallback of forceFallbackModes) {
        stubFallback();
        await expect(
          inflateBoundedEntry(
            0,
            fixedReserved.byteLength,
            4,
            async (offset, length) => fixedReserved.subarray(offset, offset + length),
            () => {},
          ),
        ).rejects.toMatchObject({
          name: 'EpubValidationError',
          code: 'corrupted-archive',
        });
      }
    }
  });
});
