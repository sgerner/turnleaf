// @vitest-environment jsdom

import { Blob as NodeBlob } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EpubValidationError,
  MAX_EPUB_ENTRIES,
  MAX_EPUB_EXPANDED_SIZE,
  MAX_EPUB_FILE_SIZE,
  validateEpubArchive,
} from './epub-validation';

interface ZipTestEntry {
  name: string;
  data?: Uint8Array;
  declaredSize?: number;
  compressionMethod?: number;
  flags?: number;
  localFlags?: number;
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
  const normalized = entries.map((entry) => ({
    name: new TextEncoder().encode(entry.name),
    data: entry.data ?? new Uint8Array(),
    declaredSize: entry.declaredSize ?? entry.data?.length ?? 0,
    compressionMethod: entry.compressionMethod ?? 0,
    flags: entry.flags ?? 0,
    localFlags: entry.localFlags ?? entry.flags ?? 0,
  }));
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

  it('validates the bundled multilingual UTF-8 EPUB fixture and preserves non-ASCII chapter text', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const epubBytes = new Uint8Array(
      readFileSync(join(process.cwd(), 'dev/kavita/data/Books/multilingual-utf8.epub')),
    );
    await expect(
      validateEpubArchive(epubBytes.length, async (offset, length) =>
        epubBytes.slice(offset, offset + length),
      ),
    ).resolves.toBeUndefined();

    // Extract and inflate local ZIP entries to verify UTF-8 chapter payloads.
    const view = new DataView(epubBytes.buffer, epubBytes.byteOffset, epubBytes.byteLength);
    let offset = 0;
    const decodedEntries = new Map<string, string>();
    while (offset + 30 <= epubBytes.length && view.getUint32(offset, true) === 0x04034b50) {
      const method = view.getUint16(offset + 8, true);
      const compressedSize = view.getUint32(offset + 18, true);
      const nameLength = view.getUint16(offset + 26, true);
      const extraLength = view.getUint16(offset + 28, true);
      const name = new TextDecoder().decode(epubBytes.slice(offset + 30, offset + 30 + nameLength));
      const dataStart = offset + 30 + nameLength + extraLength;
      const rawData = epubBytes.slice(dataStart, dataStart + compressedSize);
      const inflated = method === 8 ? new Uint8Array(inflateRawSync(rawData)) : rawData;
      decodedEntries.set(name, new TextDecoder().decode(inflated));
      offset = dataStart + compressedSize;
    }

    expect(decodedEntries.get('mimetype')).toBe('application/epub+zip');
    expect(decodedEntries.get('OEBPS/text/chapter1.xhtml')).toContain('अध्याय १');
    expect(decodedEntries.get('OEBPS/text/chapter1.xhtml')).toContain('ぎんこう');
    expect(decodedEntries.get('OEBPS/text/chapter1.xhtml')).toContain('Café');
    expect(decodedEntries.get('OEBPS/text/chapter2.xhtml')).toContain('अध्याय २');
  });
});
