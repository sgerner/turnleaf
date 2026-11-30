// @vitest-environment jsdom

import { Blob as NodeBlob } from 'node:buffer';
import { crc32, deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildBookArchiveTarget,
  EpubValidationError,
  MAX_EPUB_ENTRIES,
  MAX_EPUB_EXPANDED_SIZE,
  MAX_EPUB_FILE_SIZE,
  prepareDownloadedEpub,
  validateEpubArchive,
} from './epub-validation';

interface ZipTestEntry {
  name: string;
  data?: Uint8Array;
  deflate?: boolean;
  declaredSize?: number;
  compressionMethod?: number;
  flags?: number;
  localFlags?: number;
  crc?: number;
}

function write16(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
}

function write32(bytes: Uint8Array, offset: number, value: number): void {
  write16(bytes, offset, value);
  write16(bytes, offset + 2, value / 0x10000);
}

function makeZip(entries: ZipTestEntry[]): Uint8Array {
  const normalized = entries.map((entry) => {
    const rawData = entry.data ?? new Uint8Array();
    const method = entry.compressionMethod ?? (entry.deflate ? 8 : 0);
    const storedData = entry.deflate ? new Uint8Array(deflateRawSync(rawData)) : rawData;
    return {
      name: new TextEncoder().encode(entry.name),
      data: storedData,
      declaredSize: entry.declaredSize ?? rawData.length,
      compressionMethod: method,
      flags: entry.flags ?? 0,
      localFlags: entry.localFlags ?? entry.flags ?? 0,
      crc: entry.crc ?? crc32(rawData),
    };
  });
  const localSize = normalized.reduce(
    (total, entry) => total + 30 + entry.name.length + entry.data.length,
    0,
  );
  const centralSize = normalized.reduce((total, entry) => total + 46 + entry.name.length, 0);
  const archive = new Uint8Array(localSize + centralSize + 22);
  let offset = 0;
  const localOffsets: number[] = [];
  for (const entry of normalized) {
    localOffsets.push(offset);
    write32(archive, offset, 0x04034b50);
    write16(archive, offset + 4, 20);
    write16(archive, offset + 6, entry.localFlags);
    write16(archive, offset + 8, entry.compressionMethod);
    write32(archive, offset + 14, entry.crc);
    write32(archive, offset + 18, entry.data.length);
    write32(archive, offset + 22, entry.declaredSize);
    write16(archive, offset + 26, entry.name.length);
    offset += 30;
    archive.set(entry.name, offset);
    offset += entry.name.length;
    archive.set(entry.data, offset);
    offset += entry.data.length;
  }
  const centralOffset = offset;
  normalized.forEach((entry, index) => {
    write32(archive, offset, 0x02014b50);
    write16(archive, offset + 4, 20);
    write16(archive, offset + 6, 20);
    write16(archive, offset + 8, entry.flags);
    write16(archive, offset + 10, entry.compressionMethod);
    write32(archive, offset + 16, entry.crc);
    write16(archive, offset + 28, entry.name.length);
    write32(archive, offset + 20, entry.data.length);
    write32(archive, offset + 24, entry.declaredSize);
    write32(archive, offset + 42, localOffsets[index]!);
    offset += 46;
    archive.set(entry.name, offset);
    offset += entry.name.length;
  });
  write32(archive, offset, 0x06054b50);
  write16(archive, offset + 8, normalized.length);
  write16(archive, offset + 10, normalized.length);
  write32(archive, offset + 12, centralSize);
  write32(archive, offset + 16, centralOffset);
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

    vi.stubGlobal('DecompressionStream', undefined);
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
});
