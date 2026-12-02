// @vitest-environment jsdom

import { Blob as NodeBlob } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildBookArchiveTarget,
  EpubValidationError,
  type EpubValidationErrorCode,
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
  deflate?: boolean;
  declaredSize?: number;
  compressionMethod?: number;
  flags?: number;
  localFlags?: number;
  crc?: number;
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
  const normalized = entries.map((entry) => {
    const rawData = entry.data ?? new Uint8Array();
    const compressionMethod = entry.compressionMethod ?? (entry.deflate ? 8 : 0);
    const storedData = entry.deflate ? new Uint8Array(deflateRawSync(rawData)) : rawData;
    return {
      name: new TextEncoder().encode(entry.name),
      localName: new TextEncoder().encode(entry.localName ?? entry.name),
      data: storedData,
      declaredSize: entry.declaredSize ?? rawData.length,
      compressionMethod,
      flags: entry.flags ?? 0,
      localFlags: entry.localFlags ?? entry.flags ?? 0,
      crc: entry.crc ?? crc32(rawData),
      localExtra: entry.localExtra ?? new Uint8Array(),
      centralExtra: entry.centralExtra ?? new Uint8Array(),
      dataDescriptor: entry.dataDescriptor ?? new Uint8Array(),
      centralCompressedSize: entry.centralCompressedSize,
      centralUncompressedSize: entry.centralUncompressedSize,
      centralLocalHeaderOffset: entry.centralLocalHeaderOffset,
      centralDiskNumber: entry.centralDiskNumber ?? 0,
      versionMadeBy: entry.versionMadeBy,
      externalAttributes: entry.externalAttributes ?? 0,
    };
  });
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
    if ((entry.localFlags & 0x08) === 0) {
      write32(archive, offset + 14, entry.crc);
      write32(
        archive,
        offset + 18,
        entry.centralCompressedSize === 0xffffffff ? 0xffffffff : entry.data.length,
      );
      write32(
        archive,
        offset + 22,
        entry.centralUncompressedSize === 0xffffffff ? 0xffffffff : entry.declaredSize,
      );
    }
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
    write32(archive, offset + 16, entry.crc);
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

  it('extracts only the requested EPUB from stored and deflated multi-file outer archives', async () => {
    const epubOne = makeZip(
      validEntries([
        { name: 'OEBPS/ed1.xhtml', data: new TextEncoder().encode('<h1>Edition One</h1>') },
      ]),
    );
    const epubTwo = makeZip(
      validEntries([
        {
          name: 'OEBPS/ed2.xhtml',
          data: new TextEncoder().encode('<h1>Edition Two Extended Content</h1>'),
        },
      ]),
    );
    const largePdf = new Uint8Array(250_000).fill(0x25);

    for (const method of [0, 8] as const) {
      const outer = makeZip([
        {
          name: 'scan-edition/scan-edition.pdf',
          data: largePdf,
          compressionMethod: 0,
        },
        {
          name: 'pg16163-images-3/pg16163-images-3.epub',
          data: epubOne,
          compressionMethod: method,
          deflate: method === 8,
          crc: crc32(epubOne),
        },
        {
          name: 'Vol-3-Media/Vol-3-Media.epub',
          data: epubTwo,
          compressionMethod: method,
          deflate: method === 8,
          crc: crc32(epubTwo),
        },
      ]);

      const readOffsets: Array<{ offset: number; length: number }> = [];
      const extractedSecond = await prepareDownloadedEpub(
        outer.length,
        async (offset, length) => {
          readOffsets.push({ offset, length });
          return outer.slice(offset, offset + length);
        },
        {
          fileName: 'Vol-3-Media.epub',
          expectedByteSize: epubTwo.length,
          epubIndex: 1,
        },
      );

      expect(extractedSecond).toEqual(epubTwo);
      // Bytes 4096..180_000 sit inside the 250 KB PDF before both epubTwo and the 64 KB EOCD tail window.
      expect(readOffsets.some((read) => read.offset >= 4096 && read.offset < 180_000)).toBe(false);
    }
  });

  it('requires unambiguous inner EPUB matching across forward and reversed ZIP entry orders', async () => {
    const epubAlpha = makeZip(
      validEntries([{ name: 'OEBPS/a.xhtml', data: new TextEncoder().encode('alpha') }]),
    );
    const epubBeta = makeZip(
      validEntries([
        { name: 'OEBPS/b.xhtml', data: new TextEncoder().encode('beta-longer-edition') },
      ]),
    );
    const epubAlphaTwin = makeZip(
      validEntries([{ name: 'OEBPS/a.xhtml', data: new TextEncoder().encode('bravo') }]),
    );
    expect(epubAlphaTwin.length).toBe(epubAlpha.length);

    const forwardOuter = makeZip([
      { name: 'alpha/alpha.epub', data: epubAlpha, deflate: true },
      { name: 'beta/beta.epub', data: epubBeta, deflate: true },
    ]);
    const reversedOuter = makeZip([
      { name: 'beta/beta.epub', data: epubBeta, deflate: true },
      { name: 'alpha/alpha.epub', data: epubAlpha, deflate: true },
    ]);

    for (const outer of [forwardOuter, reversedOuter]) {
      const reader = async (offset: number, length: number) => outer.slice(offset, offset + length);

      // 1. Unique file name (exact or case-insensitive) matches when known remote size also matches, regardless of ZIP order or epubIndex.
      await expect(
        prepareDownloadedEpub(outer.length, reader, {
          fileName: 'alpha.epub',
          expectedByteSize: epubAlpha.length,
          epubIndex: 1,
        }),
      ).resolves.toEqual(epubAlpha);
      await expect(
        prepareDownloadedEpub(outer.length, reader, {
          fileName: 'BETA.EPUB',
          expectedByteSize: epubBeta.length,
          epubIndex: 0,
        }),
      ).resolves.toEqual(epubBeta);

      // Multi-EPUB basename matches reject when known remote size contradicts the target or is missing.
      await expect(
        prepareDownloadedEpub(outer.length, reader, {
          fileName: 'alpha.epub',
          expectedByteSize: epubBeta.length,
          epubIndex: 0,
          multiEpub: true,
        }),
      ).rejects.toBeInstanceOf(EpubValidationError);
      await expect(
        prepareDownloadedEpub(outer.length, reader, {
          fileName: 'BETA.EPUB',
          expectedByteSize: epubAlpha.length,
          epubIndex: 1,
          multiEpub: true,
        }),
      ).rejects.toBeInstanceOf(EpubValidationError);
      await expect(
        prepareDownloadedEpub(outer.length, reader, {
          fileName: 'alpha.epub',
          expectedByteSize: null,
          epubIndex: 0,
          multiEpub: true,
        }),
      ).rejects.toBeInstanceOf(EpubValidationError);

      // 2. Missing file name (null) matches when expectedByteSize uniquely identifies one entry.
      await expect(
        prepareDownloadedEpub(outer.length, reader, {
          fileName: null,
          expectedByteSize: epubAlpha.length,
          epubIndex: 1,
        }),
      ).resolves.toEqual(epubAlpha);
      await expect(
        prepareDownloadedEpub(outer.length, reader, {
          fileName: null,
          expectedByteSize: epubBeta.length,
          epubIndex: 0,
        }),
      ).resolves.toEqual(epubBeta);

      // 3. Explicit file name missing from archive rejects instead of stealing a sibling by byte size or index.
      await expect(
        prepareDownloadedEpub(outer.length, reader, {
          fileName: 'renamed-on-server.epub',
          expectedByteSize: epubBeta.length,
          epubIndex: 0,
        }),
      ).rejects.toBeInstanceOf(EpubValidationError);

      // 4. Ambiguous/non-matching metadata never falls back to positional ZIP entry order.
      await expect(
        prepareDownloadedEpub(outer.length, reader, {
          fileName: null,
          expectedByteSize: 999_999,
          epubIndex: 1,
        }),
      ).rejects.toBeInstanceOf(EpubValidationError);
      await expect(prepareDownloadedEpub(outer.length, reader)).rejects.toBeInstanceOf(
        EpubValidationError,
      );
    }

    // Case-variant siblings Book.epub (smaller) and book.epub (larger):
    // full archives select the exact target, while a response containing only one sibling rejects the other.
    const caseVariantCatalog = [
      {
        id: 'srv:1:10:101',
        serverId: 'srv',
        seriesId: 1,
        chapterId: 10,
        fileName: 'Book.epub',
        remoteFileSize: epubAlpha.length,
        chapterEpubIndex: 0,
        syncProgress: true,
      },
      {
        id: 'srv:1:10:102',
        serverId: 'srv',
        seriesId: 1,
        chapterId: 10,
        fileName: 'book.epub',
        remoteFileSize: epubBeta.length,
        chapterEpubIndex: 1,
        syncProgress: false,
      },
    ];
    const upperTarget = buildBookArchiveTarget(caseVariantCatalog[0]!, caseVariantCatalog);
    const lowerTarget = buildBookArchiveTarget(caseVariantCatalog[1]!, caseVariantCatalog);
    expect(upperTarget.ambiguous).toBeUndefined();
    expect(lowerTarget.ambiguous).toBeUndefined();

    for (const bothCaseVariants of [
      makeZip([
        { name: 'ed1/Book.epub', data: epubAlpha, deflate: true },
        { name: 'ed2/book.epub', data: epubBeta, deflate: true },
      ]),
      makeZip([
        { name: 'ed2/book.epub', data: epubBeta, deflate: true },
        { name: 'ed1/Book.epub', data: epubAlpha, deflate: true },
      ]),
    ]) {
      const reader = async (offset: number, length: number) =>
        bothCaseVariants.slice(offset, offset + length);
      await expect(
        prepareDownloadedEpub(bothCaseVariants.length, reader, upperTarget),
      ).resolves.toEqual(epubAlpha);
      await expect(
        prepareDownloadedEpub(bothCaseVariants.length, reader, lowerTarget),
      ).resolves.toEqual(epubBeta);
    }

    const onlyLowerOuter = makeZip([{ name: 'ed2/book.epub', data: epubBeta, deflate: true }]);
    await expect(
      prepareDownloadedEpub(
        onlyLowerOuter.length,
        async (offset, length) => onlyLowerOuter.slice(offset, offset + length),
        upperTarget,
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);
    await expect(
      prepareDownloadedEpub(
        onlyLowerOuter.length,
        async (offset, length) => onlyLowerOuter.slice(offset, offset + length),
        { fileName: 'Book.epub', expectedByteSize: epubAlpha.length, epubIndex: 0 },
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);

    const onlyUpperOuter = makeZip([{ name: 'ed1/Book.epub', data: epubAlpha, deflate: true }]);
    await expect(
      prepareDownloadedEpub(
        onlyUpperOuter.length,
        async (offset, length) => onlyUpperOuter.slice(offset, offset + length),
        lowerTarget,
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);

    // Case-variant sibling with unknown byte size cannot be treated as size-disambiguated.
    const unknownSiblingSizeCatalog = [
      caseVariantCatalog[0]!,
      { ...caseVariantCatalog[1]!, remoteFileSize: null },
    ];
    expect(
      buildBookArchiveTarget(unknownSiblingSizeCatalog[0]!, unknownSiblingSizeCatalog).ambiguous,
    ).toBe(true);

    // Direct top-level EPUB responses are rejected for known multi-EPUB chapter downloads,
    // even when fileSize matches expectedByteSize, while single-EPUB chapter targets still pass.
    await expect(
      prepareDownloadedEpub(
        epubAlpha.length,
        async (offset, length) => epubAlpha.slice(offset, offset + length),
        upperTarget,
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);
    await expect(
      prepareDownloadedEpub(
        epubBeta.length,
        async (offset, length) => epubBeta.slice(offset, offset + length),
        lowerTarget,
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);
    await expect(
      prepareDownloadedEpub(
        epubBeta.length,
        async (offset, length) => epubBeta.slice(offset, offset + length),
        { fileName: 'beta.epub', expectedByteSize: epubBeta.length, epubIndex: 1 },
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);

    const singleCatalogBook = {
      id: 'srv:1:20',
      serverId: 'srv',
      seriesId: 1,
      chapterId: 20,
      fileName: 'alpha.epub',
      remoteFileSize: epubAlpha.length,
      chapterEpubIndex: 0,
      syncProgress: true,
    };
    await expect(
      prepareDownloadedEpub(
        epubAlpha.length,
        async (offset, length) => epubAlpha.slice(offset, offset + length),
        buildBookArchiveTarget(singleCatalogBook, [singleCatalogBook]),
      ),
    ).resolves.toBeUndefined();

    // Duplicate basenames narrowed by unique byte size succeed in both ZIP entry orders.
    for (const duplicateNamesOuter of [
      makeZip([
        { name: 'ed1/edition.epub', data: epubAlpha, deflate: true },
        { name: 'ed2/edition.epub', data: epubBeta, deflate: true },
      ]),
      makeZip([
        { name: 'ed2/edition.epub', data: epubBeta, deflate: true },
        { name: 'ed1/edition.epub', data: epubAlpha, deflate: true },
      ]),
    ]) {
      const reader = async (offset: number, length: number) =>
        duplicateNamesOuter.slice(offset, offset + length);
      await expect(
        prepareDownloadedEpub(duplicateNamesOuter.length, reader, {
          fileName: 'edition.epub',
          expectedByteSize: epubAlpha.length,
          epubIndex: 1,
        }),
      ).resolves.toEqual(epubAlpha);
      await expect(
        prepareDownloadedEpub(duplicateNamesOuter.length, reader, {
          fileName: 'edition.epub',
          expectedByteSize: epubBeta.length,
          epubIndex: 0,
        }),
      ).resolves.toEqual(epubBeta);
    }

    // Ambiguous equal-size entries without distinguishing basenames reject in both ZIP entry orders.
    for (const equalSizeOuter of [
      makeZip([
        { name: 'ed1/edition.epub', data: epubAlpha, deflate: true },
        { name: 'ed2/edition.epub', data: epubAlphaTwin, deflate: true },
      ]),
      makeZip([
        { name: 'ed2/edition.epub', data: epubAlphaTwin, deflate: true },
        { name: 'ed1/edition.epub', data: epubAlpha, deflate: true },
      ]),
    ]) {
      const reader = async (offset: number, length: number) =>
        equalSizeOuter.slice(offset, offset + length);
      await expect(
        prepareDownloadedEpub(equalSizeOuter.length, reader, {
          fileName: 'edition.epub',
          expectedByteSize: epubAlpha.length,
          epubIndex: 0,
        }),
      ).rejects.toBeInstanceOf(EpubValidationError);
      await expect(
        prepareDownloadedEpub(equalSizeOuter.length, reader, {
          fileName: null,
          expectedByteSize: epubAlpha.length,
          epubIndex: 1,
        }),
      ).rejects.toBeInstanceOf(EpubValidationError);
    }

    // Sibling catalog ambiguity blocks extraction even if only one archive entry currently matches size.
    const driftedOuter = makeZip([
      { name: 'ed1/a.epub', data: epubAlpha, deflate: true },
      { name: 'ed2/b.epub', data: epubBeta, deflate: true },
    ]);
    const catalogBooks = [
      {
        id: 'srv:1:10:101',
        serverId: 'srv',
        seriesId: 1,
        chapterId: 10,
        fileName: null,
        remoteFileSize: epubAlpha.length,
        chapterEpubIndex: 0,
      },
      {
        id: 'srv:1:10:102',
        serverId: 'srv',
        seriesId: 1,
        chapterId: 10,
        fileName: null,
        remoteFileSize: epubAlpha.length,
        chapterEpubIndex: 1,
      },
    ];
    const targetForFirst = buildBookArchiveTarget(catalogBooks[0]!, catalogBooks);
    expect(targetForFirst.ambiguous).toBe(true);
    await expect(
      prepareDownloadedEpub(
        driftedOuter.length,
        async (offset, length) => driftedOuter.slice(offset, offset + length),
        targetForFirst,
      ),
    ).rejects.toBeInstanceOf(EpubValidationError);
  });

  it('rejects outer archives with missing, corrupted, zero-CRC, encrypted, or invalid inner EPUBs', async () => {
    const validInner = makeZip(validEntries());
    const readerFor = (archive: Uint8Array) => async (offset: number, length: number) =>
      archive.slice(offset, offset + length);

    // Outer archive with only a PDF and no EPUB.
    const pdfOnly = makeZip([{ name: 'doc/scan.pdf', data: new TextEncoder().encode('%PDF-1.7') }]);
    await expect(prepareDownloadedEpub(pdfOnly.length, readerFor(pdfOnly))).rejects.toBeInstanceOf(
      EpubValidationError,
    );

    // Requested sibling EPUB index missing from archive.
    const singleOuter = makeZip([{ name: 'only/only.epub', data: validInner, deflate: true }]);
    await expect(
      prepareDownloadedEpub(singleOuter.length, readerFor(singleOuter), {
        fileName: 'missing-second.epub',
        expectedByteSize: validInner.length + 50,
        epubIndex: 1,
      }),
    ).rejects.toBeInstanceOf(EpubValidationError);

    // Corrupted inner EPUB payload (not a valid EPUB container).
    const bogusInner = new TextEncoder().encode('not-an-epub-archive-at-all-1234567890');
    const bogusOuter = makeZip([{ name: 'broken/broken.epub', data: bogusInner, deflate: true }]);
    await expect(
      prepareDownloadedEpub(bogusOuter.length, readerFor(bogusOuter)),
    ).rejects.toBeInstanceOf(EpubValidationError);

    // CRC-32 mismatch on extracted inner EPUB (non-zero corrupted CRC).
    const badCrcOuter = makeZip([
      {
        name: 'corrupt/corrupt.epub',
        data: validInner,
        compressionMethod: 0,
        crc: (crc32(validInner) ^ 0xff) >>> 0,
      },
    ]);
    await expect(prepareDownloadedEpub(badCrcOuter.length, readerFor(badCrcOuter))).rejects.toThrow(
      'The extracted EPUB failed integrity verification.',
    );

    // Declared CRC-32 of zero on stored and deflated entries (including streaming data-descriptor flag 0x08).
    for (const zeroCrcEntry of [
      { name: 'zero-stored/book.epub', data: validInner, compressionMethod: 0, crc: 0 },
      { name: 'zero-deflated/book.epub', data: validInner, deflate: true, crc: 0 },
      {
        name: 'zero-descriptor/book.epub',
        data: validInner,
        deflate: true,
        flags: 0x08,
        localFlags: 0x08,
        crc: 0,
      },
    ]) {
      const zeroCrcOuter = makeZip([zeroCrcEntry]);
      await expect(
        prepareDownloadedEpub(zeroCrcOuter.length, readerFor(zeroCrcOuter)),
      ).rejects.toThrow('The extracted EPUB failed integrity verification.');
    }

    // Encrypted outer archive entry.
    const encryptedOuter = makeZip([{ name: 'secret/secret.epub', data: validInner, flags: 0x1 }]);
    await expect(
      prepareDownloadedEpub(encryptedOuter.length, readerFor(encryptedOuter)),
    ).rejects.toBeInstanceOf(EpubValidationError);

    // Declared uncompressed size smaller than actual inflated stream (zip-bomb guard).
    const bombOuter = makeZip([
      {
        name: 'bomb/bomb.epub',
        data: validInner,
        deflate: true,
        declaredSize: 64,
      },
    ]);
    await expect(
      prepareDownloadedEpub(bombOuter.length, readerFor(bombOuter)),
    ).rejects.toBeInstanceOf(EpubValidationError);
  });

  it('supports reordered/missing-mimetype top-level EPUBs and raw-DEFLATE outer archives in prepareDownloadedEpub', async () => {
    const [mimetype, container, cover] = validEntries();
    const reorderedDirectEpub = makeZip([container!, mimetype!, cover!]);
    const validOpf = {
      name: 'OEBPS/content.opf',
      data: new TextEncoder().encode(
        '<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata/>' +
          '<manifest><item id="ch1" href="text/chapter1.xhtml" media-type="application/xhtml+xml"/></manifest>' +
          '<spine><itemref idref="ch1"/></spine></package>',
      ),
    };
    const missingMimetypeDirectEpub = makeZip([
      container!,
      validOpf,
      {
        name: 'OEBPS/text/chapter1.xhtml',
        data: new TextEncoder().encode('<html xmlns="http://www.w3.org/1999/xhtml"><body/></html>'),
      },
    ]);

    for (const directEpub of [reorderedDirectEpub, missingMimetypeDirectEpub]) {
      const reader = async (offset: number, length: number) =>
        directEpub.slice(offset, offset + length);
      await expect(
        prepareDownloadedEpub(directEpub.length, reader, {
          fileName: 'single.epub',
          expectedByteSize: directEpub.length,
          epubIndex: 0,
        }),
      ).resolves.toBeUndefined();
      await expect(
        prepareDownloadedEpub(directEpub.length, reader, {
          fileName: 'multi.epub',
          expectedByteSize: directEpub.length,
          epubIndex: 0,
          multiEpub: true,
        }),
      ).rejects.toMatchObject({
        name: 'EpubValidationError',
        code: 'not-epub',
      });
    }

    vi.stubGlobal('DecompressionStream', undefined);
    const deflatedOuter = makeZip([
      {
        name: 'ed1/reordered.epub',
        data: reorderedDirectEpub,
        deflate: true,
      },
      {
        name: 'ed2/missing-mimetype.epub',
        data: missingMimetypeDirectEpub,
        deflate: true,
      },
    ]);
    await expect(
      prepareDownloadedEpub(
        deflatedOuter.length,
        async (offset, length) => deflatedOuter.slice(offset, offset + length),
        {
          fileName: 'missing-mimetype.epub',
          expectedByteSize: missingMimetypeDirectEpub.length,
          epubIndex: 1,
          multiEpub: true,
        },
      ),
    ).resolves.toEqual(missingMimetypeDirectEpub);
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

    // 3. Corrupt raw deflate streams (reserved BTYPE=3, bad stored NLEN, out-of-range distance, size mismatch) fail closed.
    for (const badCompressed of [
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
});
