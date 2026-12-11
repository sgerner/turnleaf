// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Data: 'DATA' },
  Filesystem: {
    stat: vi.fn(),
    readFile: vi.fn(),
  },
}));

import { Directory, Filesystem } from '@capacitor/filesystem';
import { extractEpubTocAndSpine } from './epub-validation';
import {
  readDownloadedEpubTocAndSpine,
  resolveChapterLabelForSpineIndex,
  resolveDownloadedEpubChapterLabel,
} from './epub-toc';

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredZip(entries: Array<{ name: string; content: string }>): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const dataBytes = encoder.encode(entry.content);
    const crc = crc32(dataBytes);

    const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true);
    localView.setUint16(8, 0, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, dataBytes.length, true);
    localView.setUint32(22, dataBytes.length, true);
    localView.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(dataBytes, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, dataBytes.length, true);
    centralView.setUint32(24, dataBytes.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, offset, true);

  const totalLength = offset + centralSize + eocd.length;
  const archive = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    archive.set(part, cursor);
    cursor += part.length;
  }
  return archive;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

describe('extractEpubTocAndSpine & resolveChapterLabelForSpineIndex', () => {
  it('resolves EPUB 3 Nav TOC headings including Calibre-style split spine sections', async () => {
    const archive = buildStoredZip([
      { name: 'mimetype', content: 'application/epub+zip' },
      {
        name: 'META-INF/container.xml',
        content: `<?xml version="1.0"?>
          <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
            <rootfiles>
              <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
            </rootfiles>
          </container>`,
      },
      {
        name: 'OEBPS/content.opf',
        content: `<?xml version="1.0"?>
          <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
            <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
              <dc:title>Test Book</dc:title>
            </metadata>
            <manifest>
              <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
              <item id="cover" href="Text/cover.xhtml" media-type="application/xhtml+xml"/>
              <item id="ch1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
              <item id="ch1s" href="Text/ch1_split_001.xhtml" media-type="application/xhtml+xml"/>
              <item id="ch2" href="Text/ch2.xhtml" media-type="application/xhtml+xml"/>
            </manifest>
            <spine>
              <itemref idref="cover"/>
              <itemref idref="ch1"/>
              <itemref idref="ch1s"/>
              <itemref idref="ch2"/>
            </spine>
          </package>`,
      },
      {
        name: 'OEBPS/nav.xhtml',
        content: `<?xml version="1.0"?>
          <html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
            <body>
              <nav epub:type="toc">
                <ol>
                  <li><a href="Text/ch1.xhtml">Chapter 1: Into the Woods</a></li>
                  <li><a href="Text/ch2.xhtml#start">Chapter 2: The Clearing</a></li>
                </ol>
              </nav>
            </body>
          </html>`,
      },
    ]);

    const extracted = await extractEpubTocAndSpine(archive.length, async (offset, length) =>
      archive.subarray(offset, offset + length),
    );
    expect(extracted).not.toBeNull();
    expect(extracted!.spineHrefs).toEqual([
      'OEBPS/Text/cover.xhtml',
      'OEBPS/Text/ch1.xhtml',
      'OEBPS/Text/ch1_split_001.xhtml',
      'OEBPS/Text/ch2.xhtml',
    ]);

    // Frontmatter before first TOC entry returns null so UI falls back to Section X of Y
    expect(resolveChapterLabelForSpineIndex(extracted!.toc, extracted!.spineHrefs, 0)).toBeNull();
    // Direct TOC heading match
    expect(resolveChapterLabelForSpineIndex(extracted!.toc, extracted!.spineHrefs, 1)).toBe(
      'Chapter 1: Into the Woods',
    );
    // Split spine section inherits preceding TOC heading via precedingLabelBySpineIndex
    expect(resolveChapterLabelForSpineIndex(extracted!.toc, extracted!.spineHrefs, 2)).toBe(
      'Chapter 1: Into the Woods',
    );
    // Fragment-targeted TOC heading resolves for the spine document
    expect(resolveChapterLabelForSpineIndex(extracted!.toc, extracted!.spineHrefs, 3)).toBe(
      'Chapter 2: The Clearing',
    );
    // Out-of-range spine indices return null
    expect(resolveChapterLabelForSpineIndex(extracted!.toc, extracted!.spineHrefs, 4)).toBeNull();
    expect(resolveChapterLabelForSpineIndex(extracted!.toc, extracted!.spineHrefs, -1)).toBeNull();
  });

  it('falls back to EPUB 2 NCX TOC and resolves from data URL via resolveDownloadedEpubChapterLabel', async () => {
    const archive = buildStoredZip([
      { name: 'mimetype', content: 'application/epub+zip' },
      {
        name: 'META-INF/container.xml',
        content: `<?xml version="1.0"?>
          <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
            <rootfiles>
              <rootfile full-path="content.opf" media-type="application/oebps-package+xml"/>
            </rootfiles>
          </container>`,
      },
      {
        name: 'content.opf',
        content: `<?xml version="1.0"?>
          <package xmlns="http://www.idpf.org/2007/opf" version="2.0">
            <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
              <dc:title>NCX Book</dc:title>
            </metadata>
            <manifest>
              <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
              <item id="p1" href="part1.xhtml" media-type="application/xhtml+xml"/>
              <item id="p2" href="part2.xhtml" media-type="application/xhtml+xml"/>
            </manifest>
            <spine toc="ncx">
              <itemref idref="p1"/>
              <itemref idref="p2"/>
            </spine>
          </package>`,
      },
      {
        name: 'toc.ncx',
        content: `<?xml version="1.0"?>
          <ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
            <navMap>
              <navPoint id="np-1" playOrder="1">
                <navLabel><text>Part One</text></navLabel>
                <content src="part1.xhtml"/>
                <navPoint id="np-2" playOrder="2">
                  <navLabel><text>Part Two</text></navLabel>
                  <content src="part2.xhtml"/>
                </navPoint>
              </navPoint>
            </navMap>
          </ncx>`,
      },
    ]);

    const dataUrl = `data:application/epub+zip;base64,${toBase64(archive)}`;
    await expect(
      resolveDownloadedEpubChapterLabel({ relativePath: '', webViewUrl: dataUrl }, 1),
    ).resolves.toBe('Part Two');
  });
});

function buildSampleNcxArchive(
  extraEntries: Array<{ name: string; content: string }> = [],
): Uint8Array {
  return buildStoredZip([
    { name: 'mimetype', content: 'application/epub+zip' },
    {
      name: 'META-INF/container.xml',
      content: `<?xml version="1.0"?>
        <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
          <rootfiles>
            <rootfile full-path="content.opf" media-type="application/oebps-package+xml"/>
          </rootfiles>
        </container>`,
    },
    {
      name: 'content.opf',
      content: `<?xml version="1.0"?>
        <package xmlns="http://www.idpf.org/2007/opf" version="2.0">
          <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
            <dc:title>NCX Book</dc:title>
          </metadata>
          <manifest>
            <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
            <item id="p1" href="part1.xhtml" media-type="application/xhtml+xml"/>
            <item id="p2" href="part2.xhtml" media-type="application/xhtml+xml"/>
          </manifest>
          <spine toc="ncx">
            <itemref idref="p1"/>
            <itemref idref="p2"/>
          </spine>
        </package>`,
    },
    {
      name: 'toc.ncx',
      content: `<?xml version="1.0"?>
        <ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
          <navMap>
            <navPoint id="np-1" playOrder="1">
              <navLabel><text>Part One</text></navLabel>
              <content src="part1.xhtml"/>
              <navPoint id="np-2" playOrder="2">
                <navLabel><text>Part Two</text></navLabel>
                <content src="part2.xhtml"/>
              </navPoint>
            </navPoint>
          </navMap>
        </ncx>`,
    },
    ...extraEntries,
  ]);
}

describe('readDownloadedEpubTocAndSpine native bounded range reads', () => {
  beforeEach(() => {
    vi.mocked(Filesystem.stat).mockReset();
    vi.mocked(Filesystem.readFile).mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses bounded Filesystem.stat and Filesystem.readFile range reads without fetching full archive', async () => {
    const archive = buildSampleNcxArchive([
      { name: 'part1.xhtml', content: 'A'.repeat(256 * 1024) },
    ]);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    vi.mocked(Filesystem.stat).mockResolvedValue({
      type: 'file',
      size: archive.length,
      name: 'test.epub',
      mtime: 0,
      uri: 'file:///books/test.epub',
    });
    vi.mocked(Filesystem.readFile).mockImplementation(async ({ offset, length }) => {
      if (typeof offset !== 'number' || typeof length !== 'number') {
        throw new Error('Expected bounded offset and length');
      }
      return {
        data: toBase64(archive.subarray(offset, offset + length)),
      };
    });

    await expect(
      resolveDownloadedEpubChapterLabel(
        {
          relativePath: 'books/test.epub',
          webViewUrl: 'capacitor://localhost/_capacitor_file_/books/test.epub',
        },
        1,
      ),
    ).resolves.toBe('Part Two');

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(Filesystem.stat).toHaveBeenCalledExactlyOnceWith({
      path: 'books/test.epub',
      directory: Directory.Data,
    });
    const readCalls = vi.mocked(Filesystem.readFile).mock.calls;
    expect(readCalls.length).toBeGreaterThan(0);
    let totalBytesRead = 0;
    for (const [options] of readCalls) {
      expect(options.path).toBe('books/test.epub');
      expect(options.directory).toBe(Directory.Data);
      expect(typeof options.offset).toBe('number');
      expect(typeof options.length).toBe('number');
      totalBytesRead += options.length!;
    }
    expect(totalBytesRead).toBeLessThan(archive.length / 2);
  });

  it('decodes Blob slices returned by Filesystem.readFile', async () => {
    const archive = buildSampleNcxArchive();

    vi.mocked(Filesystem.stat).mockResolvedValue({
      type: 'file',
      size: archive.length,
      name: 'blob.epub',
      mtime: 0,
      uri: 'file:///books/blob.epub',
    });
    vi.mocked(Filesystem.readFile).mockImplementation(async ({ offset = 0, length = 0 }) => ({
      data: new Blob([archive.slice(offset, offset + length)]),
    }));

    await expect(
      resolveDownloadedEpubChapterLabel({ relativePath: 'books/blob.epub' }, 1),
    ).resolves.toBe('Part Two');
  });

  it('rejects unsafe relativePath values without touching Filesystem or fetch', async () => {
    const archive = buildSampleNcxArchive();
    const dataUrl = `data:application/epub+zip;base64,${toBase64(archive)}`;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    for (const unsafePath of ['../escape.epub', '/abs/book.epub', 'books/../escape.epub']) {
      await expect(
        readDownloadedEpubTocAndSpine({ relativePath: unsafePath, webViewUrl: dataUrl }),
      ).resolves.toBeNull();
    }

    expect(Filesystem.stat).not.toHaveBeenCalled();
    expect(Filesystem.readFile).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns null for non-files and zero-byte files without reading ranges', async () => {
    vi.mocked(Filesystem.stat).mockResolvedValueOnce({
      type: 'directory',
      size: 4096,
      name: 'books',
      mtime: 0,
      uri: 'file:///books',
    });
    await expect(readDownloadedEpubTocAndSpine({ relativePath: 'books' })).resolves.toBeNull();

    vi.mocked(Filesystem.stat).mockResolvedValueOnce({
      type: 'file',
      size: 0,
      name: 'empty.epub',
      mtime: 0,
      uri: 'file:///books/empty.epub',
    });
    await expect(
      readDownloadedEpubTocAndSpine({ relativePath: 'books/empty.epub' }),
    ).resolves.toBeNull();

    expect(Filesystem.readFile).not.toHaveBeenCalled();
  });

  it('returns null when a native range read returns fewer bytes than requested or throws', async () => {
    const archive = buildSampleNcxArchive();
    vi.mocked(Filesystem.stat).mockResolvedValue({
      type: 'file',
      size: archive.length,
      name: 'short.epub',
      mtime: 0,
      uri: 'file:///books/short.epub',
    });
    vi.mocked(Filesystem.readFile).mockImplementationOnce(async ({ offset = 0, length = 0 }) => ({
      data: toBase64(archive.subarray(offset, offset + Math.max(0, length - 1))),
    }));

    await expect(
      readDownloadedEpubTocAndSpine({ relativePath: 'books/short.epub' }),
    ).resolves.toBeNull();

    vi.mocked(Filesystem.stat).mockRejectedValueOnce(new Error('ENOENT'));
    await expect(
      readDownloadedEpubTocAndSpine({ relativePath: 'books/missing.epub' }),
    ).resolves.toBeNull();
  });
});
