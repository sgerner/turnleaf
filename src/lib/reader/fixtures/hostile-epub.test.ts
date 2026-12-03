// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { crc32 } from 'node:zlib';
import ePub, { Book, EpubCFI, type Contents } from 'epubjs';
import { afterEach, expect, it, vi } from 'vitest';
import indexHtml from '../../../../index.html?raw';
import { defaultAppearance } from '../appearance';
import {
  EPUB_CONTENT_SECURITY_POLICY,
  MAX_CSS_FUNCTION_DEPTH,
  MAX_CSS_INPUT_LENGTH,
  MAX_CSS_TOKEN_BUDGET,
  MAX_STYLESHEET_IMPORT_COUNT,
  MAX_STYLESHEET_IMPORT_DEPTH,
  ReaderSession,
  registerEpubSpineSanitizer,
  sanitizeCss,
  sanitizeEpubDocument,
  type StylesheetCache,
} from '../session';
import fixture from './hostile-epub.xhtml?raw';

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);

function createPcmWavBuffer(sampleCount = 800, sampleRate = 8000): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + sampleCount, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(sampleCount, 40);
  const pcm = Buffer.alloc(sampleCount, 0x80);
  return Buffer.concat([header, pcm]);
}

const SAMPLE_WAV_BYTES = createPcmWavBuffer();
const SAMPLE_WAV_DATA_URL = `data:audio/wav;base64,${SAMPLE_WAV_BYTES.toString('base64')}`;
const SAMPLE_MP4_BYTES = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');
const SAMPLE_MP4_DATA_URL = `data:video/mp4;base64,${SAMPLE_MP4_BYTES.toString('base64')}`;
const COVER_VARIANT_PNG = Buffer.concat([ONE_PIXEL_PNG, Buffer.from('cover-front', 'utf8')]);
const BACK_COVER_VARIANT_PNG = Buffer.concat([
  ONE_PIXEL_PNG,
  Buffer.from('back-cover-plate', 'utf8'),
]);
const PLATE_1_VARIANT_PNG = Buffer.concat([ONE_PIXEL_PNG, Buffer.from('plate-one', 'utf8')]);
const PLATE_11_VARIANT_PNG = Buffer.concat([
  ONE_PIXEL_PNG,
  Buffer.from('plate-eleven-wide', 'utf8'),
]);
const HERO_SPACED_VARIANT_PNG = Buffer.concat([
  ONE_PIXEL_PNG,
  Buffer.from('hero-spaced-plate', 'utf8'),
]);
const SAMPLE_WOFF2_BYTES = Buffer.from('774f4632000100000000003000010000', 'hex');
const CAFE_BADGE_SVG = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 60" width="60" height="60">
  <rect x="2" y="2" width="56" height="56" rx="8" fill="#fef3c7" stroke="#b45309" stroke-width="2"/>
  <circle cx="30" cy="30" r="14" fill="#d97706"/>
</svg>`;

function buildEpubArchive(entries: Array<[string, string | Uint8Array]>): ArrayBuffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const dataBytes =
      typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    const checksum = crc32(dataBytes);
    const flags = name === 'mimetype' ? 0 : 0x0800;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(dataBytes.length, 18);
    local.writeUInt32LE(dataBytes.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, dataBytes);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(dataBytes.length, 20);
    central.writeUInt32LE(dataBytes.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += 30 + nameBytes.length + dataBytes.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const endOfCentralDirectory = Buffer.alloc(22);
  endOfCentralDirectory.writeUInt32LE(0x06054b50, 0);
  endOfCentralDirectory.writeUInt16LE(entries.length, 8);
  endOfCentralDirectory.writeUInt16LE(entries.length, 10);
  endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12);
  endOfCentralDirectory.writeUInt32LE(offset, 16);

  const archive = Buffer.concat([...localParts, centralDirectory, endOfCentralDirectory]);
  return new Uint8Array(archive).buffer;
}

function buildHostileEpubArchive(): ArrayBuffer {
  const chapterTwo = `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink">
  <head>
    <title>Chapter 2</title>
    <style>
      @import "../Text/styles/book.css";
      @\\69 mport "https://attacker.example/inline-escaped-import.css";
      @import "styles/missing-from-archive.css";
    </style>
  </head>
  <body>
    <section id="section">
      <p class="packaged-local spaced-local">Second chapter target</p>
      <p id="ch2-filename-prose">Follow-up paragraph comparing 1.png with 11.png, ./Images/cover.jpg beside Images/back-cover.jpg, and hero plate.png in Text/styles/book.css.</p>
      <a id="ch2-anchor" href="hostile-epub.xhtml#internal">1.png and cover.jpg</a>
      <map name="ch2-map">
        <area id="ch2-area" href="hostile-epub.xhtml#fragment" alt="11.png" />
      </map>
      <img id="ch2-cover" src="./../Images/cover.jpg" alt="Cover" />
      <img id="ch2-back-cover" src="../Images/back-cover.jpg" alt="Back cover" />
      <img id="ch2-plate-1" src="./../Images/1.png" alt="Plate 1" />
      <img id="ch2-plate-11" src="../Images/11.png" alt="Plate 11" />
      <img id="ch2-spaced" src="../Images/hero%20plate.png" srcset="../Images/hero%20plate.png 1x, ../Images/11.png 2x" imagesrcset="./../Images/1.png 1x, ../Images/11.png 2x" alt="Hero plate" />
      <picture>
        <source id="ch2-picture-source" srcset="./../Images/1.png 1x, ../Images/11.png 2x" imagesrcset="./../Images/1.png 1x, ../Images/11.png 2x" />
        <img id="ch2-picture-fallback" src="./../Images/1.png" alt="Picture fallback" />
      </picture>
      <video id="ch2-video-poster" poster="../Images/hero plate.png"></video>
      <div id="ch2-data-attr" data="../Images/11.png">Data attribute carrier</div>
      <table><tr><td id="ch2-cell-bg" background="../Images/1.png">Cell</td></tr></table>
      <figure id="ch2-svg-figure-wrap">
        <svg id="ch2-svg-figure" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 120 60" width="120" height="60">
          <image id="ch2-svg-raster" href="./../Images/11.png" width="60" height="60" />
          <image id="ch2-svg-nested" xlink:href="../Images/café-badge.svg" x="60" width="60" height="60" />
        </svg>
        <figcaption>Chapter 2 nested diagram</figcaption>
      </figure>
    </section>
  </body>
</html>`;
  const packagedCss = `
@import url('https://attacker.example/packaged-import.css');
@import'https://attacker.example/compact-import.css';
@\\69 mport "https://attacker.example/escaped-packaged-import.css";
@font-face {
  font-family: 'HostileSampleCafe';
  src: url('../../Fonts/Turnleaf%20Caf%C3%A9.woff2') format('woff2');
}
.packaged-local {
  background-image: url('./../../Images/paper.png');
  color: rgb(18, 52, 86);
}
.spaced-local {
  background-image: url('../../Images/hero plate.png');
}
.packaged-remote {
  background-image: \\75 rl('ht\\74ps\\3a //attacker.example/packaged-bg');
}
`;
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">urn:uuid:hostile-epub-fixture</dc:identifier>
    <dc:title>Hostile EPUB Fixture</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="chapter-1" href="Text/hostile-epub.xhtml" media-type="application/xhtml+xml" />
    <item id="chapter-2" href="Text/chapter-2.xhtml" media-type="application/xhtml+xml" properties="svg" />
    <item id="cover-image" href="./Images/cover.jpg" media-type="image/png" />
    <item id="missing-plate" href="Images/missing-plate.png" media-type="image/png" />
    <item id="book-css" href="Text/styles/book.css" media-type="text/css" />
    <item id="back-cover-image" href="Images/back-cover.jpg" media-type="image/png" />
    <item id="plate-1" href="./Images/1.png" media-type="image/png" />
    <item id="plate-11" href="Images/11.png" media-type="image/png" />
    <item id="paper-image" href="Images/paper.png" media-type="image/png" />
    <item id="srcset-image" href="Images/a.jpg" media-type="image/png" />
    <item id="spaced-image" href="Images/hero%20plate.png" media-type="image/png" />
    <item id="nested-svg" href="Images/caf%C3%A9-badge.svg" media-type="image/svg+xml" />
    <item id="cafe-font" href="Fonts/Turnleaf%20Caf%C3%A9.woff2" media-type="font/woff2" />
  </manifest>
  <spine>
    <itemref idref="chapter-1" />
    <itemref idref="chapter-2" />
  </spine>
</package>`;

  return buildEpubArchive([
    ['mimetype', 'application/epub+zip'],
    [
      'META-INF/container.xml',
      '<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ],
    ['OEBPS/content.opf', opf],
    ['OEBPS/Text/hostile-epub.xhtml', fixture],
    ['OEBPS/Text/chapter-2.xhtml', chapterTwo],
    ['OEBPS/Text/styles/book.css', packagedCss],
    ['OEBPS/Images/cover.jpg', COVER_VARIANT_PNG],
    ['OEBPS/Images/back-cover.jpg', BACK_COVER_VARIANT_PNG],
    ['OEBPS/Images/1.png', PLATE_1_VARIANT_PNG],
    ['OEBPS/Images/11.png', PLATE_11_VARIANT_PNG],
    ['OEBPS/Images/paper.png', ONE_PIXEL_PNG],
    ['OEBPS/Images/a.jpg', ONE_PIXEL_PNG],
    ['OEBPS/Images/hero plate.png', HERO_SPACED_VARIANT_PNG],
    ['OEBPS/Images/café-badge.svg', CAFE_BADGE_SVG],
    ['OEBPS/Fonts/Turnleaf Café.woff2', SAMPLE_WOFF2_BYTES],
  ]);
}

function parseCspDirectives(csp: string): Map<string, string[]> {
  return new Map(
    csp
      .split(';')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const [name, ...values] = entry.split(/\s+/);
        return [name ?? '', values];
      }),
  );
}

function getEffectiveFetchSources(directives: Map<string, string[]>, directive: string): string[] {
  const sources = directives.get(directive) ?? directives.get('default-src') ?? [];
  return sources.includes("'none'") ? [] : sources;
}

function intersectCspFetchDirective(
  parentDirectives: Map<string, string[]>,
  chapterDirectives: Map<string, string[]>,
  directive: string,
): string[] {
  const parentSources = new Set(getEffectiveFetchSources(parentDirectives, directive));
  return getEffectiveFetchSources(chapterDirectives, directive).filter((source) =>
    parentSources.has(source),
  );
}

function isUrlAllowedByEffectiveSources(
  rawUrl: string,
  effectiveSources: readonly string[],
  selfOrigin = window.location.origin,
): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed.toLowerCase().startsWith('data:')) return effectiveSources.includes('data:');
  if (trimmed.toLowerCase().startsWith('blob:')) {
    return effectiveSources.includes('blob:') && isSameOriginMediaBlob(trimmed, selfOrigin);
  }
  try {
    const parsed = new URL(trimmed, `${selfOrigin}/`);
    if (parsed.origin === selfOrigin) return effectiveSources.includes("'self'");
    return effectiveSources.includes(parsed.protocol);
  } catch {
    return false;
  }
}

function isSameOriginMediaBlob(blobUrl: string, selfOrigin: string): boolean {
  const inner = blobUrl.slice(5);
  if (inner.toLowerCase().startsWith('nodedata:')) return true;
  try {
    return new URL(inner).origin === selfOrigin;
  } catch {
    return false;
  }
}

function installObjectUrlTracker(): {
  createdUrls: string[];
  revokedUrls: string[];
  restore: () => void;
} {
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const nativeCreateObjectURL = URL.createObjectURL.bind(URL);
  const nativeRevokeObjectURL = URL.revokeObjectURL.bind(URL);
  const createObjectUrl = (blob: Blob | MediaSource): string => {
    const url = nativeCreateObjectURL(blob as Blob);
    createdUrls.push(url);
    return url;
  };
  const revokeObjectUrl = (url: string): void => {
    revokedUrls.push(url);
    nativeRevokeObjectURL(url);
  };
  Object.defineProperty(window.URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: createObjectUrl,
  });
  Object.defineProperty(window.URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: revokeObjectUrl,
  });
  vi.spyOn(URL, 'createObjectURL').mockImplementation(createObjectUrl);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revokeObjectUrl);

  return {
    createdUrls,
    revokedUrls,
    restore: () => {
      Object.defineProperty(window.URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: nativeCreateObjectURL,
      });
      Object.defineProperty(window.URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: nativeRevokeObjectURL,
      });
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('keeps local EPUB content while removing network and executable references', async () => {
  const document = new DOMParser().parseFromString(fixture, 'application/xhtml+xml');

  await sanitizeEpubDocument(document);

  expect(document.querySelector('base')).toBeNull();
  expect(document.querySelector('script, iframe, form, meta[http-equiv="refresh"]')).toBeNull();
  expect(
    document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'),
  ).toContain("connect-src 'none'");
  expect(document.body?.getAttribute('onload')).toBeNull();
  expect(document.querySelector('#internal')?.getAttribute('href')).toBe('chapter-2.xhtml#section');
  expect(document.querySelector('#fragment')?.getAttribute('href')).toBe('#section');
  expect(document.querySelector('#remote')?.getAttribute('href')).toBeNull();
  expect(document.querySelector('#encoded')?.getAttribute('href')).toBeNull();
  expect(document.querySelector('#scheme-relative')?.getAttribute('href')).toBeNull();
  expect(document.querySelector('#file')?.getAttribute('href')).toBeNull();
  expect(document.querySelector('#malformed')?.getAttribute('href')).toBeNull();
  expect(document.querySelector('#local-image')?.getAttribute('src')).toBe('../Images/cover.jpg');
  expect(document.querySelector('#embedded-image')?.getAttribute('src')).toMatch(
    /^data:image\/png/,
  );
  expect(document.querySelector('#remote-image')?.getAttribute('src')).toBeNull();
  expect(document.querySelector('#remote-srcset')?.getAttribute('srcset')).toBe(
    '../Images/a.jpg 2x',
  );
  expect(document.querySelector('#remote-svg-image')?.getAttribute('href')).toBeNull();
  expect(document.querySelector('#remote-video')?.getAttribute('poster')).toBeNull();
  expect(document.querySelector('link[href="styles/book.css"]')).toBeNull();
  expect(document.querySelector('link[href^="https:"]')).toBeNull();
  expect(document.querySelector('style')?.textContent).toContain('../Images/paper.png');
  expect(document.querySelector('style')?.textContent).not.toContain('attacker.example');
});

it('sanitizes a local stylesheet before restoring its safe rules', async () => {
  const chapter = () =>
    new DOMParser().parseFromString(
      '<html><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/book.css" /><link rel="stylesheet" href="styles/book.css" /></head><body /></html>',
      'application/xhtml+xml',
    );
  const document = chapter();
  const anotherChapter = chapter();
  const stylesheetCache: StylesheetCache = new Map();
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          '.cover { background: url(../Images/cover.jpg); } .remote { background: url(https://attacker.example/pixel); }',
          {
            status: 200,
            headers: { 'content-type': 'text/css' },
          },
        ),
    ),
  );

  await Promise.all([
    sanitizeEpubDocument(document, stylesheetCache),
    sanitizeEpubDocument(anotherChapter, stylesheetCache),
  ]);

  expect(fetch).toHaveBeenCalledOnce();
  expect(anotherChapter.querySelectorAll('style')).toHaveLength(2);
  expect(document.querySelector('base')?.getAttribute('href')).toContain('localhost');
  expect(document.querySelector('link[rel="stylesheet"]')).toBeNull();
  expect(document.querySelector('style')?.textContent).toContain('../Images/cover.jpg');
  expect(document.querySelector('style')?.textContent).not.toContain('attacker.example');
  const requested = vi.mocked(fetch).mock.calls[0]?.[0];
  expect(requested instanceof URL ? requested.href : requested).toBe(
    'http://localhost/_capacitor_file/books/book.epub/OEBPS/styles/book.css',
  );
});

it('normalizes CSS escapes, comments, string boundaries, and CSS4 functions before checking the EPUB allowlist', async () => {
  const hostileCss = [
    '@\\69 mport "https://attacker.example/escaped-import.css";',
    '@\\000069mport url("https://attacker.example/padded-import.css");',
    "@\\49\\4d\\50\\4f\\52\\54 'https://attacker.example/upper-import.css';",
    '@import/*comment*/"https://attacker.example/comment-import.css";',
    '@import \\75 rl("https://attacker.example/escaped-url-in-import.css");',
    '@import "https:\\\n//attacker.example/import-line-continuation.css";',
    '@\\69 mport "typography.css" screen and (min-width: 20em);',
    '<!-- @import "https://attacker.example/cdo-import.css";',
    '.hex-fn { background-image: \\75 rl("https://attacker.example/hex-fn.png"); }',
    '.mid-fn { background-image: u\\72 l("https://attacker.example/mid-fn.png"); }',
    '.padded-fn { background-image: \\000075rl(https://attacker.example/padded-fn.png); }',
    '.upper-fn { background-image: \\55\\52\\4c("https://attacker.example/upper-fn.png"); }',
    '.escaped-scheme-str { background-image: url("ht\\74ps\\3a //attacker.example/scheme-str.png"); }',
    '.escaped-scheme-raw { background-image: url(ht\\74ps://attacker.example/scheme-raw.png); }',
    '.escaped-js { background-image: url("java\\73 cript:alert(1)"); }',
    '.escaped-js-padded { background-image: url("java\\000073cript:alert(1)"); }',
    '.escaped-proto-rel { background-image: url("\\2f\\2fattacker.example/proto-rel.png"); }',
    '.escaped-foreign-blob { background-image: url("blob\\3a https://attacker.example/id"); }',
    '.line-continued { background-image: url("https:\\\r\n//attacker.example/continued.png"); }',
    '.css4-src { background-image: \\73 rc("https://attacker.example/css4-src.png"); }',
    '.css4-src-local { background-image: \\73 rc("../Images/local-src.png"); }',
    '.img-set-mixed { background-image: \\69 mage-set("https://attacker.example/1x.png" 1x, "../Images/local-2x.png" 2x); }',
    '.img-set-bad { background-image: -webkit-image-set(url("https://attacker.example/only-bad.png") 1x); }',
    '.ie-expr { width: \\65 xpression(alert(1)); }',
    'a::before { content: "/*"; }',
    '.after-comment-token-in-string { background-image: url("https://attacker.example/after-quote.png"); }',
    '/* url("https://attacker.example/inside-comment.png") */',
    '.bad-commented-url { background-image: url(/*c1*/ "https://attacker.example/bad-url.png"); }',
    '.commented-local { background-image: url( "../Images/paper.png" /*c2*/); }',
    '#fn\\:1 { font-weight: 700; } -->',
  ].join('\n');

  const sanitized = sanitizeCss(hostileCss, 'http://localhost/OEBPS/styles/book.css');
  expect(sanitized).not.toContain('attacker.example');
  expect(sanitized).not.toContain('javascript:');
  expect(sanitized).not.toContain('alert(1)');
  expect(sanitized).not.toContain('<!--');
  expect(sanitized).not.toContain('-->');
  expect(sanitized).toContain('@import "typography.css" screen and (min-width: 20em);');
  expect(sanitized).toContain('url("../Images/local-src.png")');
  expect(sanitized).toContain('image-set(url("../Images/local-2x.png") 2x)');
  expect(sanitized).toContain('.img-set-bad { background-image: none; }');
  expect(sanitized).toContain('.ie-expr { width: none; }');
  expect(sanitized).toContain('content: "/*"');
  expect(sanitized).toContain('.after-comment-token-in-string { background-image: none; }');
  expect(sanitized).toContain('.commented-local { background-image: url("../Images/paper.png"); }');
  expect(sanitized).toContain('#fn\\:1 { font-weight: 700; }');

  // Unclosed strings and URL tokens at EOF are auto-closed by CSS Syntax Level 3 parsers.
  expect(
    sanitizeCss(
      '@import "https://attacker.example/eof-import.css',
      'http://localhost/OEBPS/styles/book.css',
    ),
  ).toBe('');
  expect(
    sanitizeCss(
      'body { background: \\75 rl("ht\\74ps://attacker.example/eof-url.png',
      'http://localhost/OEBPS/styles/book.css',
    ),
  ).toBe('body { background: none');

  // Verify inline style="" attributes and <style> elements both normalize escaped tokens.
  const doc = new DOMParser().parseFromString(
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><style>${hostileCss}</style></head><body><p id="styled" style="font-style: italic; background-image: \\75 rl('ht\\74ps://attacker.example/inline-escaped.png')">Text</p></body></html>`,
    'application/xhtml+xml',
  );
  await sanitizeEpubDocument(doc);
  expect(doc.documentElement.outerHTML).not.toContain('attacker.example');
  expect(doc.querySelector('#styled')?.getAttribute('style')).toBe(
    'font-style: italic; background-image: none',
  );
});

it('enforces explicit EPUB and parent CSP directives and preserves every local permission sanitized EPUBs require', async () => {
  const epubDirectives = parseCspDirectives(EPUB_CONTENT_SECURITY_POLICY);
  expect(epubDirectives.get('default-src')).toEqual(["'none'"]);
  expect(epubDirectives.get('script-src')).toEqual(["'none'"]);
  expect(epubDirectives.get('connect-src')).toEqual(["'none'"]);
  expect(epubDirectives.get('form-action')).toEqual(["'none'"]);
  expect(epubDirectives.get('frame-src')).toEqual(["'none'"]);
  expect(epubDirectives.get('object-src')).toEqual(["'none'"]);
  expect(epubDirectives.get('manifest-src')).toEqual(["'none'"]);
  expect(epubDirectives.get('worker-src')).toEqual(["'none'"]);
  expect(epubDirectives.get('base-uri')).toEqual(["'self'"]);

  expect(epubDirectives.get('style-src')).toEqual(["'self'", "'unsafe-inline'", 'data:', 'blob:']);
  expect(epubDirectives.get('font-src')).toEqual(["'self'", 'data:', 'blob:']);
  expect(epubDirectives.get('img-src')).toEqual(["'self'", 'data:', 'blob:']);
  expect(epubDirectives.get('media-src')).toEqual(["'self'", 'data:', 'blob:']);

  for (const [, sources] of epubDirectives) {
    for (const forbidden of ['http:', 'https:', '*', "'unsafe-eval'", 'ws:', 'wss:']) {
      expect(sources).not.toContain(forbidden);
    }
  }

  const parsedIndex = new DOMParser().parseFromString(indexHtml, 'text/html');
  const parentCsp =
    parsedIndex
      .querySelector('meta[http-equiv="Content-Security-Policy"]')
      ?.getAttribute('content') ?? '';
  const parentDirectives = parseCspDirectives(parentCsp);
  expect(parentDirectives.get('default-src')).toEqual(["'self'", 'capacitor:']);
  expect(parentDirectives.get('connect-src')).toEqual([
    "'self'",
    'capacitor:',
    'blob:',
    'https:',
    'http:',
  ]);
  expect(parentDirectives.get('img-src')).toEqual(["'self'", 'capacitor:', 'data:', 'blob:']);
  expect(parentDirectives.get('media-src')).toEqual(["'self'", 'capacitor:', 'data:', 'blob:']);
  expect(parentDirectives.get('style-src')).toEqual([
    "'self'",
    "'unsafe-inline'",
    'data:',
    'blob:',
  ]);
  expect(parentDirectives.get('font-src')).toEqual(["'self'", 'data:', 'blob:']);
  expect(parentDirectives.get('frame-src')).toEqual(["'self'", 'capacitor:', 'blob:']);
  expect(parentDirectives.get('script-src')).toEqual(["'self'"]);
  expect(parentDirectives.get('base-uri')).toEqual(["'self'"]);
  expect(parentDirectives.get('object-src')).toEqual(["'none'"]);
  expect(parentDirectives.get('form-action')).toEqual(["'none'"]);

  // Verify the effective chapter style-src and media-src policies (parent CSP intersected with chapter CSP).
  expect(intersectCspFetchDirective(parentDirectives, epubDirectives, 'style-src')).toEqual([
    "'self'",
    "'unsafe-inline'",
    'data:',
    'blob:',
  ]);
  expect(intersectCspFetchDirective(parentDirectives, epubDirectives, 'media-src')).toEqual([
    "'self'",
    'data:',
    'blob:',
  ]);
  expect(intersectCspFetchDirective(parentDirectives, epubDirectives, 'connect-src')).toEqual([]);
  expect(intersectCspFetchDirective(parentDirectives, epubDirectives, 'script-src')).toEqual([]);
  expect(intersectCspFetchDirective(parentDirectives, epubDirectives, 'object-src')).toEqual([]);
  const parentWithoutDataStyleSrc = new Map(parentDirectives);
  parentWithoutDataStyleSrc.set('style-src', ["'self'", "'unsafe-inline'", 'blob:']);
  expect(
    intersectCspFetchDirective(parentWithoutDataStyleSrc, epubDirectives, 'style-src'),
  ).toEqual(["'self'", "'unsafe-inline'", 'blob:']);
  expect(
    isUrlAllowedByEffectiveSources(
      'data:text/css;charset=utf-8,.body%7Bmargin%3A0%7D',
      intersectCspFetchDirective(parentWithoutDataStyleSrc, epubDirectives, 'style-src'),
    ),
  ).toBe(false);
  const parentWithoutMediaSrc = new Map(parentDirectives);
  parentWithoutMediaSrc.delete('media-src');
  expect(intersectCspFetchDirective(parentWithoutMediaSrc, epubDirectives, 'media-src')).toEqual([
    "'self'",
  ]);

  // Exercise every local asset permission required by sanitized EPUBs vs remote counterparts.
  const tracker = installObjectUrlTracker();
  const blobCssUrl = URL.createObjectURL(
    new Blob(
      [
        [
          "@font-face { font-family: 'BlobFont'; src: url('blob:http://localhost/local-font') format('woff2'), url('data:font/woff2;base64,d09GMgABAAAAAA==') format('woff2'), url('https://attacker.example/font.woff2') format('woff2'); }",
          '.blob-styled { border-top: 2px solid rgb(180, 83, 9); }',
        ].join('\n'),
      ],
      { type: 'text/css' },
    ),
  );
  const blobImgUrl = 'blob:http://localhost/local-image';
  const blobAudioUrl = 'blob:http://localhost/local-audio';
  try {
    const doc = new DOMParser().parseFromString(
      [
        '<html xmlns="http://www.w3.org/1999/xhtml">',
        '<head>',
        '<base href="http://localhost/OEBPS/text/chapter1.xhtml" />',
        `<link rel="stylesheet" href="${blobCssUrl}" />`,
        '<link rel="stylesheet" href="data:text/css,.data-styled%7Bcolor%3Argb(12%2C34%2C56)%3B%7D" />',
        '<link rel="stylesheet" href="https://attacker.example/remote.css" />',
        '<style>.inline-styled { font-weight: 600; }</style>',
        '</head>',
        '<body>',
        '<p id="inline-attr" class="blob-styled data-styled inline-styled" style="font-style: italic">Local styling</p>',
        `<img id="blob-img" src="${blobImgUrl}" />`,
        '<img id="data-img" src="data:image/png;base64,iVBORw0KGgo=" />',
        `<img id="audio-data-on-img" src="${SAMPLE_WAV_DATA_URL}" />`,
        '<img id="remote-img" src="https://attacker.example/remote.png" />',
        `<audio id="blob-audio" src="${blobAudioUrl}" />`,
        `<audio id="data-audio" src="${SAMPLE_WAV_DATA_URL}" />`,
        `<video id="data-video" src="${SAMPLE_MP4_DATA_URL}" poster="data:image/png;base64,iVBORw0KGgo=" />`,
        '<audio id="playlist-audio" src="data:audio/mpegurl;base64,aHR0cHM6Ly9hdHRhY2tlci5leGFtcGxlL3NlZ21lbnQudHM=" />',
        '<audio id="remote-audio" src="https://attacker.example/remote.mp3" />',
        '</body>',
        '</html>',
      ].join(''),
      'application/xhtml+xml',
    );
    await sanitizeEpubDocument(doc);

    expect(
      doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'),
    ).toBe(EPUB_CONTENT_SECURITY_POLICY);
    expect(doc.querySelector('link[rel="stylesheet"]')).toBeNull();
    const allStyles = [...doc.querySelectorAll('style')]
      .map((style) => style.textContent ?? '')
      .join('\n');
    expect(allStyles).toContain('blob:http://localhost/local-font');
    expect(allStyles).toContain('data:font/woff2;base64,d09GMgABAAAAAA==');
    expect(allStyles).toContain('color:rgb(12,34,56)');
    expect(allStyles).toContain('.inline-styled { font-weight: 600; }');
    expect(allStyles).not.toContain('attacker.example');
    expect(doc.querySelector('#inline-attr')?.getAttribute('style')).toBe('font-style: italic');
    expect(doc.querySelector('#blob-img')?.getAttribute('src')).toBe(blobImgUrl);
    expect(doc.querySelector('#data-img')?.getAttribute('src')).toBe(
      'data:image/png;base64,iVBORw0KGgo=',
    );
    expect(doc.querySelector('#audio-data-on-img')?.getAttribute('src')).toBeNull();
    expect(doc.querySelector('#remote-img')?.getAttribute('src')).toBeNull();
    expect(doc.querySelector('#blob-audio')?.getAttribute('src')).toBe(blobAudioUrl);
    expect(doc.querySelector('#data-audio')?.getAttribute('src')).toBe(SAMPLE_WAV_DATA_URL);
    expect(doc.querySelector('#data-video')?.getAttribute('src')).toBe(SAMPLE_MP4_DATA_URL);
    expect(doc.querySelector('#data-video')?.getAttribute('poster')).toBe(
      'data:image/png;base64,iVBORw0KGgo=',
    );
    expect(doc.querySelector('#playlist-audio')?.getAttribute('src')).toBeNull();
    expect(doc.querySelector('#remote-audio')?.getAttribute('src')).toBeNull();
  } finally {
    URL.revokeObjectURL(blobCssUrl);
    tracker.restore();
  }
});

it('retains local blob stylesheets and @font-face rules while stripping remote CSS targets', async () => {
  const tracker = installObjectUrlTracker();
  const fontBlobUrl = 'blob:http://localhost/font-asset-id';
  const css = [
    "@import url('https://attacker.example/import-url.css');",
    '@import "https://attacker.example/import-string.css" screen;',
    '@import"https://attacker.example/no-space.css";',
    '@import/**/"https://attacker.example/comment-bypass.css";',
    "@import 'typography.css';",
    `@font-face { font-family: 'BookFont'; src: url('${fontBlobUrl}') format('woff2'), url('https://attacker.example/font.woff2') format('woff2'); }`,
    ".foreign-blob { background-image: url('blob:https://attacker.example/foreign-id'); }",
    ".callout { border-left: 4px solid rgb(180, 83, 9); background-image: url('https://attacker.example/pixel.png'); }",
  ].join('\n');

  const sanitized = sanitizeCss(css, 'http://localhost/OEBPS/styles/book.css');
  expect(sanitized).toContain('@import "typography.css";');
  expect(sanitized).toContain(fontBlobUrl);
  expect(sanitized).toContain('border-left: 4px solid rgb(180, 83, 9)');
  expect(sanitized).not.toContain('attacker.example');

  const styleBlobUrl = URL.createObjectURL(new Blob([css], { type: 'text/css' }));
  try {
    const doc = new DOMParser().parseFromString(
      `<html><head><base href="http://localhost/OEBPS/text/chapter1.xhtml" /><link rel="stylesheet" href="${styleBlobUrl}" /><link rel="stylesheet" href="blob:https://attacker.example/evil-css" /></head><body><p class="callout">Text</p></body></html>`,
      'application/xhtml+xml',
    );
    await sanitizeEpubDocument(doc);

    const styles = [...doc.querySelectorAll('style')]
      .map((node) => node.textContent ?? '')
      .join('\n');
    expect(doc.querySelector('link[rel="stylesheet"]')).toBeNull();
    expect(styles).toContain(fontBlobUrl);
    expect(styles).not.toContain('attacker.example');
  } finally {
    URL.revokeObjectURL(styleBlobUrl);
    tracker.restore();
  }
});

it('sanitizes Section.render output and packaged stylesheets before iframe serialization', async () => {
  const tracker = installObjectUrlTracker();
  const fetchSpy = vi.fn(async () => {
    throw new Error('Unexpected network fetch during Section.render');
  });
  vi.stubGlobal('fetch', fetchSpy);
  const book = ePub(buildHostileEpubArchive());
  registerEpubSpineSanitizer(book as unknown as Parameters<typeof registerEpubSpineSanitizer>[0]);

  try {
    await book.opened;
    const section = book.spine.get(0);
    const rendered = await section.render(book.load.bind(book));

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(rendered).toContain('http-equiv="Content-Security-Policy"');
    expect(rendered).toContain("img-src 'self' data: blob:");
    expect(rendered).not.toContain('attacker.example');

    const serializedDoc = new DOMParser().parseFromString(rendered, 'text/html');
    expect(
      serializedDoc.querySelectorAll('meta[http-equiv="Content-Security-Policy"]'),
    ).toHaveLength(1);
    expect(
      serializedDoc.querySelector(
        'script, iframe, form, meta[http-equiv="refresh"], link[rel="stylesheet"]',
      ),
    ).toBeNull();
    expect(serializedDoc.querySelector('#internal')?.getAttribute('href')).toBe(
      'chapter-2.xhtml#section',
    );
    expect(serializedDoc.querySelector('#fragment')?.getAttribute('href')).toBe('#section');
    expect(serializedDoc.querySelector('#remote')?.getAttribute('href')).toBeNull();
    expect(serializedDoc.querySelector('#local-image')?.getAttribute('src')).toMatch(/^blob:/);
    expect(serializedDoc.querySelector('#embedded-image')?.getAttribute('src')).toMatch(
      /^data:image\/png/,
    );
    expect(serializedDoc.querySelector('#remote-image')?.getAttribute('src')).toBeNull();
    expect(serializedDoc.querySelector('#remote-srcset')?.getAttribute('srcset')).toMatch(
      /^blob:\S+\s+2x$/,
    );
    expect(serializedDoc.querySelector('#remote-svg-image')?.getAttribute('href')).toBeNull();
    expect(serializedDoc.querySelector('#remote-video')?.getAttribute('poster')).toBeNull();

    const combinedStyles = [...serializedDoc.querySelectorAll('style')]
      .map((style) => style.textContent ?? '')
      .join('\n');
    expect(combinedStyles).toContain('color: rgb(18, 52, 86)');
    expect(combinedStyles).toMatch(/url\(['"]?blob:/);
    expect(combinedStyles).not.toContain('attacker.example');
    expect(combinedStyles).not.toMatch(/@import/i);

    // Chapter 2 uses inline <style>@import "../Text/styles/book.css";</style> + missing/escaped imports.
    const sectionTwo = book.spine.get(1);
    const renderedTwo = await sectionTwo.render(book.load.bind(book));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(renderedTwo).toContain('color: rgb(18, 52, 86)');
    expect(renderedTwo).not.toContain('attacker.example');
    expect(renderedTwo).not.toContain('missing-from-archive.css');
    expect(renderedTwo).not.toMatch(/@import/i);
  } finally {
    book.destroy();
    for (const url of tracker.createdUrls) URL.revokeObjectURL(url);
    tracker.restore();
  }
});

it('fails closed on cyclic, diamond, media-scoped, and excessive packaged @import chains without hanging', async () => {
  const tracker = installObjectUrlTracker();
  const fetchSpy = vi.fn(async () => {
    throw new Error('Unexpected network fetch during packaged stylesheet import resolution');
  });
  vi.stubGlobal('fetch', fetchSpy);

  const validChainEntries: Array<[string, string]> = Array.from(
    { length: MAX_STYLESHEET_IMPORT_DEPTH + 1 },
    (_, idx) => {
      const nextImport =
        idx < MAX_STYLESHEET_IMPORT_DEPTH ? `@import "valid-chain-${idx + 1}.css";\n` : '';
      return [
        `OEBPS/Text/styles/valid-chain-${idx}.css`,
        `${nextImport}.valid-step-${idx} { z-index: ${idx}; }`,
      ];
    },
  );
  const fanoutEntries: Array<[string, string]> = Array.from({ length: 22 }, (_, idx) => {
    const nextImport = idx < 21 ? `@import "chain-${idx + 1}.css";\n` : '';
    return [
      `OEBPS/Text/styles/chain-${idx}.css`,
      `.before-step-${idx} { opacity: 1; }\n${nextImport}.step-${idx} { z-index: ${idx}; }`,
    ];
  });
  const fanoutManifest = [...validChainEntries, ...fanoutEntries]
    .map(
      ([path], idx) =>
        `<item id="chain-${idx}" href="${path.replace(/^OEBPS\//, '')}" media-type="text/css" />`,
    )
    .join('\n    ');

  const chapter = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <title>Complex Imports</title>
    <link rel="stylesheet" href="styles/a.css" />
    <link rel="stylesheet" href="styles/diamond.css" />
    <link rel="stylesheet" href="styles/valid-chain-0.css" />
    <link rel="stylesheet" href="styles/chain-0.css" />
  </head>
  <body>
    <p class="cycle-a cycle-b shared">Complex stylesheet chapter</p>
  </body>
</html>`;
  const cachedChapter = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <title>Cached Imports</title>
    <link rel="stylesheet" href="styles/a.css" />
    <link rel="stylesheet" href="styles/diamond.css" />
    <link rel="stylesheet" href="styles/valid-chain-0.css" />
  </head>
  <body>
    <p class="cycle-a cycle-b shared">Cached stylesheet chapter</p>
  </body>
</html>`;
  const cssA = `
@\\69 mport url('nested/b.css');
@import url('https://attacker.example/cycle-a-remote.css');
.cycle-a {
  color: rgb(11, 22, 33);
  background-image: url('../../Images/paper.png');
}
`;
  const cssB = `
@import '../a.css';
@import url('b.css');
@import url('https://attacker.example/cycle-b-remote.css');
.cycle-b {
  border-color: rgb(44, 55, 66);
  background-image: url('../../../Images/cover.jpg');
  list-style-image: \\75 rl('https://attacker.example/cycle-b-bg.png');
}
`;
  const diamondCss = `
@import "shared.css";
@import "theme.css" screen;
`;
  const themeCss = `
@import "shared.css";
.theme-only { font-variant: small-caps; }
`;
  const sharedCss = `.shared { letter-spacing: 0.05em; }`;

  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">urn:uuid:cyclic-epub-fixture</dc:identifier>
    <dc:title>Cyclic Stylesheet Fixture</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="chapter-1" href="Text/chapter-1.xhtml" media-type="application/xhtml+xml" />
    <item id="chapter-2" href="Text/chapter-2.xhtml" media-type="application/xhtml+xml" />
    <item id="css-a" href="Text/styles/a.css" media-type="text/css" />
    <item id="css-b" href="Text/styles/nested/b.css" media-type="text/css" />
    <item id="css-diamond" href="Text/styles/diamond.css" media-type="text/css" />
    <item id="css-theme" href="Text/styles/theme.css" media-type="text/css" />
    <item id="css-shared" href="Text/styles/shared.css" media-type="text/css" />
    ${fanoutManifest}
    <item id="cover-image" href="Images/cover.jpg" media-type="image/png" />
    <item id="paper-image" href="Images/paper.png" media-type="image/png" />
  </manifest>
  <spine>
    <itemref idref="chapter-1" />
    <itemref idref="chapter-2" />
  </spine>
</package>`;

  const archive = buildEpubArchive([
    ['mimetype', 'application/epub+zip'],
    [
      'META-INF/container.xml',
      '<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ],
    ['OEBPS/content.opf', opf],
    ['OEBPS/Text/chapter-1.xhtml', chapter],
    ['OEBPS/Text/chapter-2.xhtml', cachedChapter],
    ['OEBPS/Text/styles/a.css', cssA],
    ['OEBPS/Text/styles/nested/b.css', cssB],
    ['OEBPS/Text/styles/diamond.css', diamondCss],
    ['OEBPS/Text/styles/theme.css', themeCss],
    ['OEBPS/Text/styles/shared.css', sharedCss],
    ...validChainEntries,
    ...fanoutEntries,
    ['OEBPS/Images/cover.jpg', ONE_PIXEL_PNG],
    ['OEBPS/Images/paper.png', ONE_PIXEL_PNG],
  ]);

  const stylesheetCache: StylesheetCache = new Map();
  const book = ePub(archive);
  registerEpubSpineSanitizer(
    book as unknown as Parameters<typeof registerEpubSpineSanitizer>[0],
    stylesheetCache,
  );

  try {
    await book.opened;
    const getTextSpy = vi.spyOn(
      (book as unknown as { archive: { getText: (path: string) => Promise<string> } }).archive,
      'getText',
    );
    const section = book.spine.get(0);
    const rendered = await Promise.race([
      section.render(book.load.bind(book)),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Timed out rendering cyclic stylesheet chapter')), 2000),
      ),
    ]);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(rendered).not.toContain('attacker.example');
    expect(rendered).not.toMatch(/@import/i);

    const serializedDoc = new DOMParser().parseFromString(rendered, 'text/html');
    expect(serializedDoc.querySelector('link[rel="stylesheet"]')).toBeNull();
    const combinedStyles = [...serializedDoc.querySelectorAll('style')]
      .map((style) => style.textContent ?? '')
      .join('\n');
    expect(combinedStyles).toContain('color: rgb(11, 22, 33)');
    expect(combinedStyles).toContain('border-color: rgb(44, 55, 66)');
    expect(combinedStyles).toContain('.shared { letter-spacing: 0.05em; }');
    expect(combinedStyles).toContain('@media screen');
    expect(combinedStyles).toContain('.theme-only { font-variant: small-caps; }');
    // Valid chains up to MAX_STYLESHEET_IMPORT_DEPTH succeed; over-depth chain-0.css fails closed with zero partial rules and zero cache entry.
    expect(combinedStyles).toContain('.valid-step-0 { z-index: 0; }');
    expect(combinedStyles).toContain(
      `.valid-step-${MAX_STYLESHEET_IMPORT_DEPTH} { z-index: ${MAX_STYLESHEET_IMPORT_DEPTH}; }`,
    );
    expect(combinedStyles).not.toContain('.before-step-0');
    expect(combinedStyles).not.toContain('.step-0');
    expect(combinedStyles).not.toContain('.step-4');
    expect(combinedStyles).not.toContain('.step-10');
    expect(combinedStyles).toMatch(/url\(['"]?blob:/);
    expect(combinedStyles).not.toContain('attacker.example');
    const hasCachedFanoutRoot = [...stylesheetCache.keys()].some((key) => {
      if (!key.startsWith('archive:')) return false;
      const primaryPath = key.split('->')[1]?.split(':', 1)[0];
      return /^\/OEBPS\/Text\/styles\/chain-\d+\.css$/.test(primaryPath ?? '');
    });
    expect(hasCachedFanoutRoot).toBe(false);

    // Rendering chapter 2 (which references only the valid a.css, diamond.css, and valid-chain-0.css sheets) hits stylesheetCache with zero additional CSS archive.getText reads.
    const cssCallsAfterFirstRender = getTextSpy.mock.calls.filter(([path]) =>
      path.endsWith('.css'),
    ).length;
    const sectionTwo = book.spine.get(1);
    const renderedTwo = await sectionTwo.render(book.load.bind(book));
    const cssCallsAfterSecondRender = getTextSpy.mock.calls.filter(([path]) =>
      path.endsWith('.css'),
    ).length;
    expect(cssCallsAfterSecondRender).toBe(cssCallsAfterFirstRender);
    expect(renderedTwo).toContain('color: rgb(11, 22, 33)');
  } finally {
    book.destroy();
    for (const url of tracker.createdUrls) URL.revokeObjectURL(url);
    tracker.restore();
  }
});

it('fails closed when epub.js Resources hooks or resource table shapes differ', async () => {
  const tracker = installObjectUrlTracker();
  const session = new ReaderSession(buildHostileEpubArchive());
  try {
    const installSanitizer = (
      session as unknown as { installResourceCssSanitizer: (target: unknown) => void }
    ).installResourceCssSanitizer.bind(session);

    const unsanitizedCreateCss = vi.fn(
      async (href: string): Promise<string | undefined> => `blob:http://localhost/${href}`,
    );
    const unsanitizedReplaceCss = vi.fn(async () => ['blob:http://localhost/unsanitized-css']);
    const rawPrepopulatedCssBlob = URL.createObjectURL(
      new Blob(['@import "https://attacker.example/raw.css";'], { type: 'text/css' }),
    );
    const nonCssAssetBlob = URL.createObjectURL(new Blob([ONE_PIXEL_PNG], { type: 'image/png' }));
    const archiveCache: Record<string, string> = {
      '/OEBPS/styles/book.css': rawPrepopulatedCssBlob,
      '/OEBPS/Images/cover.jpg': nonCssAssetBlob,
    };

    // Case 1: Malformed table shapes & missing resolver never delegate to original methods and purge raw CSS blobs.
    const malformedResources = {
      urls: ['styles/book.css', 'Images/cover.jpg'],
      cssUrls: ['styles/book.css'],
      replacementUrls: [rawPrepopulatedCssBlob, nonCssAssetBlob],
      settings: {
        archive: { urlCache: archiveCache },
        resolver: null,
      },
      createUrl: vi.fn(async (href: string) => `blob:http://localhost/raw-${href}`),
      createCssFile: unsanitizedCreateCss,
      replaceCss: unsanitizedReplaceCss,
    };
    installSanitizer(malformedResources);

    expect(await malformedResources.createUrl('styles/book.css')).toBe('');
    expect(await malformedResources.createCssFile('styles/book.css')).toBeUndefined();
    expect(await malformedResources.replaceCss()).toEqual(['', nonCssAssetBlob]);
    expect(unsanitizedCreateCss).not.toHaveBeenCalled();
    expect(unsanitizedReplaceCss).not.toHaveBeenCalled();
    expect(malformedResources.replacementUrls[0]).toBe('');
    expect(malformedResources.replacementUrls[1]).toBe(nonCssAssetBlob);
    expect(tracker.revokedUrls).toContain(rawPrepopulatedCssBlob);
    expect(archiveCache['/OEBPS/styles/book.css']).toBeUndefined();
    expect(archiveCache['/OEBPS/Images/cover.jpg']).toBe(nonCssAssetBlob);

    // Non-array urls/cssUrls also fail closed to [] and purge replacementUrls.
    const brokenArraysResources = {
      urls: null,
      cssUrls: [123],
      replacementUrls: [rawPrepopulatedCssBlob],
      replaceCss: unsanitizedReplaceCss,
    };
    installSanitizer(brokenArraysResources);
    expect(await brokenArraysResources.replaceCss()).toEqual([]);
    expect(brokenArraysResources.replacementUrls).toEqual(['']);
    expect(unsanitizedReplaceCss).not.toHaveBeenCalled();

    // Case 2: Unarchived resources missing substitute or request fail closed without throwing or delegating.
    const unarchivedMissingHooks = {
      urls: ['styles/book.css'],
      cssUrls: ['styles/book.css'],
      replacementUrls: ['blob:http://localhost/stale-css'],
      settings: {
        resolver: (href: string) => `/OEBPS/${href}`,
      },
    } as Record<string, unknown>;
    installSanitizer(unarchivedMissingHooks);
    const wrappedCreateCss = unarchivedMissingHooks.createCssFile as (
      href: string,
    ) => Promise<string | undefined>;
    const wrappedReplaceCss = unarchivedMissingHooks.replaceCss as () => Promise<string[]>;
    expect(await wrappedCreateCss('styles/book.css')).toBeUndefined();
    expect(await wrappedReplaceCss()).toEqual(['']);
    expect((unarchivedMissingHooks.replacementUrls as string[])[0]).toBe('');
  } finally {
    session.destroy();
    for (const url of tracker.createdUrls) URL.revokeObjectURL(url);
    tracker.restore();
  }
});

it('revokes in-flight blob URLs and aborts cleanly when destroyed during a pending chapter load', async () => {
  const tracker = installObjectUrlTracker();
  const archive = buildHostileEpubArchive();
  const session = new ReaderSession(archive);

  const viewport = document.createElement('div');
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 360, 640),
  );
  document.body.appendChild(viewport);

  try {
    const consoleErrorSpy = vi.spyOn(console, 'error');
    const internalBook = (
      session as unknown as {
        book: {
          archive: {
            getBlob: (url: string, mimeType?: string) => Promise<Blob>;
          };
        };
      }
    ).book;
    const archiveRef = internalBook.archive;

    let releasePendingBlobs!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePendingBlobs = resolve;
    });
    const pendingSettled: Array<Promise<Blob>> = [];
    let blobCallCount = 0;
    const originalGetBlob = archiveRef.getBlob;
    archiveRef.getBlob = (url: string, mimeType?: string) => {
      const index = blobCallCount++;
      const blobPromise = originalGetBlob.call(archiveRef, url, mimeType);
      if (index === 0) return blobPromise;
      const delayed = blobPromise.then((blob) => gate.then(() => blob));
      pendingSettled.push(delayed);
      return delayed;
    };

    const openPromise = session.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    await vi.waitFor(() => {
      expect(tracker.createdUrls.length).toBeGreaterThan(0);
      expect(pendingSettled.length).toBeGreaterThan(0);
    });
    const urlsBeforeDestroy = tracker.createdUrls.length;

    // Tear down session while remaining archive.getBlob -> createUrl promises are still pending.
    session.destroy();
    await openPromise;

    // Release pending archive.getBlob calls so late blob URL creations settle after destroy().
    releasePendingBlobs();
    await Promise.all(pendingSettled);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(tracker.createdUrls.length).toBeGreaterThan(urlsBeforeDestroy);
    for (const url of tracker.createdUrls) {
      expect(tracker.revokedUrls).toContain(url);
    }
  } finally {
    viewport.remove();
    tracker.restore();
  }
});

it('opens a zipped EPUB in ReaderSession with zero outbound requests, aligned search CFIs, publisherStyles toggling, and blob cleanup', async () => {
  const tracker = installObjectUrlTracker();
  const outboundRequests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const target =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (
        /^\/node_modules\/@fontsource(?:-variable)?\/[^?#]+\/files\/[^/?#]+\.woff2$/.test(target)
      ) {
        return new Response(null, { status: 404 });
      }
      outboundRequests.push(target);
      throw new Error(`Unexpected outbound fetch: ${target}`);
    }),
  );

  const originalRangeRect = Range.prototype.getBoundingClientRect;
  const originalRangeRects = Range.prototype.getClientRects;
  const rectList = () =>
    ({
      length: 1,
      item: () => new DOMRect(0, 0, 320, 24),
      0: new DOMRect(0, 0, 320, 24),
      [Symbol.iterator]: function* () {
        yield new DOMRect(0, 0, 320, 24);
      },
    }) as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 320, 480);
  Range.prototype.getClientRects ??= rectList;
  const nativeCreateElement = document.createElement.bind(document);
  const assignedSrcdocs: string[] = [];
  vi.spyOn(document, 'createElement').mockImplementation(((
    tagName: string,
    options?: ElementCreationOptions,
  ) => {
    const element = nativeCreateElement(tagName, options);
    if (tagName.toLowerCase() === 'iframe') {
      const frame = element as HTMLIFrameElement;
      const srcdocDescriptor = Object.getOwnPropertyDescriptor(
        HTMLIFrameElement.prototype,
        'srcdoc',
      );
      if (srcdocDescriptor?.set && srcdocDescriptor.get) {
        Object.defineProperty(frame, 'srcdoc', {
          configurable: true,
          get: () => srcdocDescriptor.get!.call(frame),
          set: (value: string) => {
            assignedSrcdocs.push(value);
            srcdocDescriptor.set!.call(frame, value);
          },
        });
      }
      element.addEventListener(
        'load',
        () => {
          const frameWin = frame.contentWindow as (Window & typeof globalThis) | null;
          const frameDoc = frame.contentDocument;
          if (!frameWin || !frameDoc) return;
          if (frame.srcdoc && !frameDoc.body?.children.length) {
            const parsed = new DOMParser().parseFromString(frame.srcdoc, 'text/html');
            frameDoc.documentElement.replaceWith(frameDoc.importNode(parsed.documentElement, true));
          }
          frameWin.scrollTo = () => {};
          frameWin.Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 320, 480);
          frameWin.Range.prototype.getClientRects ??= rectList;
        },
        true,
      );
    }
    return element;
  }) as typeof document.createElement);

  const epubArchive = buildEpubArchive([
    ['mimetype', 'application/epub+zip'],
    [
      'META-INF/container.xml',
      '<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ],
    [
      'OEBPS/content.opf',
      '<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">hostile-zip-test</dc:identifier><dc:title>Hostile Styled EPUB</dc:title><dc:language>en</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="css" href="styles/book.css" media-type="text/css"/><item id="subcss" href="styles/typography.css" media-type="text/css"/><item id="font" href="fonts/sample.woff2" media-type="font/woff2"/><item id="ch1" href="text/chapter1.xhtml" media-type="application/xhtml+xml"/><item id="ch2" href="text/chapter2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/><itemref idref="ch2"/></spine></package>',
    ],
    [
      'OEBPS/nav.xhtml',
      '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="text/chapter1.xhtml">Chapter 1</a></li><li><a href="text/chapter2.xhtml">Chapter 2</a></li></ol></nav></body></html>',
    ],
    ['OEBPS/fonts/sample.woff2', new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00])],
    [
      'OEBPS/styles/book.css',
      [
        '@import "https://attacker.example/remote-import.css";',
        '@\\69 mport "typography.css";',
        'h1 { font-family: EmbeddedTestFont, serif; border-bottom: 2px solid rgb(180, 83, 9); }',
        ".callout { border-left: 4px solid rgb(180, 83, 9); background-image: \\75 rl('https://attacker.example/tracker.png'); }",
      ].join('\n'),
    ],
    [
      'OEBPS/styles/typography.css',
      [
        '@import "https://attacker.example/nested-import.css";',
        "@font-face { font-family: 'EmbeddedTestFont'; src: url('../fonts/sample.woff2') format('woff2'), url('https://attacker.example/evil.woff2') format('woff2'); }",
      ].join('\n'),
    ],
    [
      'OEBPS/text/chapter1.xhtml',
      [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<html xmlns="http://www.w3.org/1999/xhtml">',
        '<head>',
        '<base href="https://attacker.example/hijack/" />',
        '<link rel="stylesheet" type="text/css" href="../styles/book.css" />',
        '<link rel="stylesheet" type="text/css" href="https://attacker.example/external.css" />',
        '</head>',
        '<body onload="fetch(\'https://attacker.example/onload\')">',
        '<script>fetch("https://attacker.example/script")</script>',
        '<h1>Chapter 1</h1>',
        '<p class="callout" style="font-style: italic; background-image: \\75 rl(https://attacker.example/inline.png)">Styled paragraph with <a id="internal" href="chapter2.xhtml">Continue</a>.</p>',
        '<p>Supporting body paragraph one.</p>',
        '<p>Supporting body paragraph two.</p>',
        '<img id="remote" src="https://attacker.example/remote.jpg" />',
        '</body>',
        '</html>',
      ].join(''),
    ],
    [
      'OEBPS/text/chapter2.xhtml',
      [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<html xmlns="http://www.w3.org/1999/xhtml">',
        '<head>',
        '<link rel="stylesheet" type="text/css" href="../styles/book.css" />',
        '</head>',
        '<body>',
        '<h1>Chapter 2</h1>',
        '<p class="callout" style="font-style: italic">Second chapter target paragraph.</p>',
        '</body>',
        '</html>',
      ].join(''),
    ],
  ]);

  const viewport = document.createElement('div');
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 360, 640),
  );
  document.body.appendChild(viewport);

  const locations: string[] = [];
  const session = new ReaderSession(epubArchive);
  try {
    await session.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      (loc) => {
        locations.push(loc.cfi);
      },
      vi.fn(),
    );

    expect(outboundRequests).toEqual([]);
    expect(assignedSrcdocs.length).toBeGreaterThan(0);
    for (const srcdoc of assignedSrcdocs) {
      expect(srcdoc).toContain('http-equiv="Content-Security-Policy"');
      expect(srcdoc).not.toContain('attacker.example');
      expect(srcdoc).not.toContain('<script');
    }

    const frame = viewport.querySelector('iframe');
    expect(frame).not.toBeNull();
    expect(String(frame?.sandbox)).toBe('allow-same-origin');

    const chapterDoc = frame!.contentDocument!;
    const chapterWin = frame!.contentWindow!;
    let authorStyleText = '';
    await vi.waitFor(() => {
      expect(chapterDoc.querySelector('link[rel="stylesheet"]')).toBeNull();
      authorStyleText = [...chapterDoc.querySelectorAll('style')]
        .filter((style) => !style.id.startsWith('epubjs-inserted-css-'))
        .map((style) => style.textContent ?? '')
        .join('\n');
      expect(authorStyleText).toContain('border-bottom: 2px solid rgb(180, 83, 9)');
    });
    expect(authorStyleText).toContain('EmbeddedTestFont');
    expect(authorStyleText).toMatch(/url\("blob:/);
    expect(authorStyleText).not.toContain('attacker.example');
    expect(authorStyleText).not.toMatch(/@import/i);

    const heading = chapterDoc.querySelector('h1')!;
    const callout = chapterDoc.querySelector('p.callout')!;
    expect(chapterWin.getComputedStyle(heading).borderBottomWidth).toBe('2px');
    expect(chapterWin.getComputedStyle(callout).borderLeftWidth).toBe('4px');
    expect(chapterWin.getComputedStyle(callout).fontStyle).toBe('italic');

    const results = await session.search('Continue');
    expect(results).toHaveLength(1);
    expect(results[0]?.spineIndex).toBe(0);
    const rendition = (session as unknown as { rendition: { getContents: () => unknown } })
      .rendition;
    const contents = rendition.getContents() as Contents[];
    expect(contents[0]?.range(results[0]!.cfi)?.toString()).toBe('Continue');
    expect(new EpubCFI(results[0]!.cfi).toRange(chapterDoc)?.toString()).toBe('Continue');
    session.updateHighlights([{ cfi: results[0]!.cfi }]);

    await vi.waitFor(() => {
      expect(locations.length).toBeGreaterThan(0);
    });
    const activeCfi = locations.at(-1)!;
    expect(activeCfi).toMatch(/^epubcfi\(/);

    session.applyAppearance({ ...defaultAppearance, publisherStyles: false });
    expect(chapterWin.getComputedStyle(heading).borderBottomWidth).toBe('0px');
    expect(chapterWin.getComputedStyle(callout).borderLeftWidth).toBe('0px');
    expect(chapterWin.getComputedStyle(callout).fontStyle).toBe('normal');
    expect(chapterDoc.getElementById('epubjs-inserted-css-turnleaf')).not.toBeNull();
    expect(locations.at(-1)).toBe(activeCfi);

    await session.display('text/chapter2.xhtml');
    const ch2Frame = viewport.querySelector('iframe')!;
    await vi.waitFor(() => {
      expect(ch2Frame.contentDocument?.querySelector('h1')?.textContent).toBe('Chapter 2');
      expect(ch2Frame.contentDocument?.querySelector('link[rel="stylesheet"]')).toBeNull();
    });
    expect(
      ch2Frame.contentWindow!.getComputedStyle(ch2Frame.contentDocument!.querySelector('h1')!)
        .borderBottomWidth,
    ).toBe('0px');
    expect(
      ch2Frame.contentWindow!.getComputedStyle(
        ch2Frame.contentDocument!.querySelector('p.callout')!,
      ).fontStyle,
    ).toBe('normal');

    session.applyAppearance({ ...defaultAppearance, publisherStyles: true });
    expect(
      ch2Frame.contentWindow!.getComputedStyle(ch2Frame.contentDocument!.querySelector('h1')!)
        .borderBottomWidth,
    ).toBe('2px');
    expect(
      ch2Frame.contentWindow!.getComputedStyle(
        ch2Frame.contentDocument!.querySelector('p.callout')!,
      ).borderLeftWidth,
    ).toBe('4px');
    expect(
      ch2Frame.contentWindow!.getComputedStyle(
        ch2Frame.contentDocument!.querySelector('p.callout')!,
      ).fontStyle,
    ).toBe('italic');
    expect(outboundRequests).toEqual([]);
  } finally {
    session.destroy();
    viewport.remove();
    Range.prototype.getBoundingClientRect = originalRangeRect;
    Range.prototype.getClientRects = originalRangeRects;
  }

  expect(tracker.createdUrls.length).toBeGreaterThan(0);
  for (const url of tracker.createdUrls) {
    expect(tracker.revokedUrls).toContain(url);
  }
  tracker.restore();
});

it('blocks XHTML-to-srcdoc parser differentials, noscript/SMIL vectors, style tag breakouts, and encoded data:text/css imports', async () => {
  const embeddedHostile = Buffer.from(
    "@import url('https://attacker.example/embedded-import.css'); .embedded-ok { color: rgb(9, 8, 7); } .embedded-bad { background: url('https://attacker.example/embedded-bg.png'); }",
    'utf8',
  ).toString('base64');
  const cssWithBreakoutAndDataImport = [
    `@import "data:text/css;base64,${embeddedHostile}" screen;`,
    '@import "data:text/css;base64,%%%invalid%%%";',
    '.quote-breakout::after { content: "</style><script id=\'escaped-script\'>window.__xss=1</script>"; }',
    'a </style><img id="escaped-img" src="/escaped.png"> { font-weight: 600; }',
  ].join('\n');

  const sanitizedCssText = sanitizeCss(
    cssWithBreakoutAndDataImport,
    'http://localhost/OEBPS/styles/book.css',
  );
  expect(sanitizedCssText).toContain('@media screen');
  expect(sanitizedCssText).toContain('.embedded-ok { color: rgb(9, 8, 7); }');
  expect(sanitizedCssText).not.toContain('attacker.example');
  expect(sanitizedCssText.toLowerCase()).not.toContain('</style');

  const xhtml = [
    "<!DOCTYPE html [ <!ENTITY x \">&#60;img id='doctype-breakout' src='https://attacker.example/doctype.png'>\"> ]>",
    '<?pi ><img id="pi-breakout" src="https://attacker.example/pi.png" ?>',
    '<html xmlns="http://www.w3.org/1999/xhtml" xml:base="https://attacker.example/xml-base/">',
    '<head>',
    '<TITLE><!-- </TITLE><img id="title-comment-breakout" src="https://attacker.example/title-comment.png" /> --></TITLE>',
    '<BASE HREF="https://attacker.example/xhtml-base/" />',
    '<META HTTP-EQUIV="refresh" CONTENT="0;url=https://attacker.example/xhtml-refresh" />',
    '<META name="referrer" content="unsafe-url" />',
    '<LINK REL="preload" AS="style" HREF="styles/untrusted.css" />',
    '<LINK REL="dns-prefetch" HREF="//attacker.example" />',
    '<style>@import "https://attacker.example/empty-after-sanitize.css";</style>',
    `<STYLE><![CDATA[${cssWithBreakoutAndDataImport}]]></STYLE>`,
    '</head>',
    '<body>',
    '<!-- ><img id="comment-breakout" src="https://attacker.example/comment.png" /> -->',
    '<p id="cdata-paragraph">Safe <![CDATA[><img id="cdata-breakout" src="/cdata-probe.png" />]]> text</p>',
    '<SCRIPT>fetch("https://attacker.example/upper-script")</SCRIPT>',
    '<IFRAME SRC="https://attacker.example/upper-frame"></IFRAME>',
    '<noscript><img src="https://attacker.example/noscript.png" /></noscript>',
    '<template><img src="https://attacker.example/template.png" /></template>',
    '<xmp><img src="https://attacker.example/xmp.png" /></xmp>',
    '<textarea><img src="https://attacker.example/textarea.png" /></textarea>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a id="svg-link" href="#safe"><set attributeName="href" to="https://attacker.example/smil" /><animate attributeName="href" values="https://attacker.example/anim" /></a></svg>',
    '<A id="upper-internal" HREF="chapter-2.xhtml#section">Internal</A>',
    '<A id="upper-remote" HREF="https://attacker.example/upper-link">Remote</A>',
    '</body>',
    '</html>',
  ].join('');
  const xhtmlDoc = new DOMParser().parseFromString(xhtml, 'application/xhtml+xml');
  expect(xhtmlDoc.querySelector('parsererror')).toBeNull();
  await sanitizeEpubDocument(xhtmlDoc);

  // Reparse serialized XHTML as text/html just like iframe.srcdoc does in browsers.
  const serialized = new XMLSerializer().serializeToString(xhtmlDoc);
  const srcdocParsed = new DOMParser().parseFromString(serialized, 'text/html');
  expect(srcdocParsed.documentElement.outerHTML).not.toContain('attacker.example');
  expect(srcdocParsed.documentElement.hasAttribute('xml:base')).toBe(false);
  expect(
    srcdocParsed.querySelector(
      'base, script, iframe, img, noscript, template, xmp, textarea, set, animate, link, meta[http-equiv="refresh"], meta[name="referrer"]',
    ),
  ).toBeNull();
  expect(srcdocParsed.querySelectorAll('meta[http-equiv="Content-Security-Policy"]')).toHaveLength(
    1,
  );
  // Empty-after-sanitization <style> and empty <TITLE> must not emit self-closing <style/> or <title/> that swallow <body>.
  expect(srcdocParsed.querySelectorAll('style')).toHaveLength(1);
  expect(srcdocParsed.querySelector('#cdata-paragraph')?.textContent).toContain('Safe >');
  expect(srcdocParsed.querySelector('#upper-internal')?.getAttribute('href')).toBe(
    'chapter-2.xhtml#section',
  );
  expect(srcdocParsed.querySelector('#upper-remote')?.getAttribute('href')).toBeNull();
  expect(srcdocParsed.querySelector('style')?.textContent).toContain('.embedded-ok');

  // Malformed XML producing a <parsererror> document fails closed after replacing the tree with a clean CSP-protected shell.
  const malformedCache: StylesheetCache = new Map();
  const malformedXmlDoc = new DOMParser().parseFromString(
    '<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="styles/book.css"/></head><body><!-- --!><img src="https://attacker.example/malformed.png"/></body></html>',
    'application/xhtml+xml',
  );
  await expect(sanitizeEpubDocument(malformedXmlDoc, malformedCache)).rejects.toThrow(
    /XML parser error/i,
  );
  expect(malformedCache.size).toBe(0);
  const malformedSerialized = new XMLSerializer().serializeToString(malformedXmlDoc);
  expect(malformedSerialized).not.toContain('attacker.example');
  expect(malformedSerialized).not.toContain('parsererror');
  expect(malformedSerialized).toContain('http-equiv="Content-Security-Policy"');
});

it('throws from registerEpubSpineSanitizer when the epub.js pre-serialization content hook is absent or invalid', () => {
  const reportedErrors: string[] = [];
  const recordError = (error: Error) => reportedErrors.push(error.message);

  expect(() =>
    registerEpubSpineSanitizer({} as never, new Map(), { onError: recordError }),
  ).toThrow(/spine content sanitizer hook is unavailable/i);
  expect(() =>
    registerEpubSpineSanitizer({ spine: {} }, new Map(), { onError: recordError }),
  ).toThrow(/spine content sanitizer hook is unavailable/i);
  expect(() =>
    registerEpubSpineSanitizer({ spine: { hooks: {} } }, new Map(), { onError: recordError }),
  ).toThrow(/spine content sanitizer hook is unavailable/i);
  expect(() =>
    registerEpubSpineSanitizer({ spine: { hooks: { content: {} } } }, new Map(), {
      onError: recordError,
    }),
  ).toThrow(/spine content sanitizer hook is unavailable/i);
  expect(() =>
    registerEpubSpineSanitizer(
      {
        spine: {
          hooks: {
            content: {
              register: () => {},
              list: () => [],
            },
          },
        },
      },
      new Map(),
      { onError: recordError },
    ),
  ).toThrow(/trigger hook is invalid/i);
  expect(() =>
    registerEpubSpineSanitizer(
      {
        spine: {
          hooks: {
            content: {
              register: () => {},
              trigger: 'invalid' as unknown as () => Promise<unknown>,
              list: () => [],
            },
          },
        },
      },
      new Map(),
      { onError: recordError },
    ),
  ).toThrow(/trigger hook is invalid/i);
  expect(() =>
    registerEpubSpineSanitizer(
      {
        spine: {
          hooks: {
            content: {
              register: () => {},
              trigger: async () => [],
            },
          },
        },
      },
      new Map(),
      { onError: recordError },
    ),
  ).toThrow(/hook list is unavailable/i);
  expect(() =>
    registerEpubSpineSanitizer(
      {
        spine: {
          hooks: {
            content: {
              register: () => {},
              trigger: async () => [],
              list: () => null,
            },
          },
        },
      },
      new Map(),
      { onError: recordError },
    ),
  ).toThrow(/hook list is invalid/i);
  expect(() =>
    registerEpubSpineSanitizer(
      {
        spine: {
          hooks: {
            content: {
              register: () => {
                throw new Error('direct register failure');
              },
              trigger: async () => [],
              list: () => [],
            },
          },
        },
      },
      new Map(),
      { onError: recordError },
    ),
  ).toThrow('direct register failure');
  expect(() =>
    registerEpubSpineSanitizer(
      {
        spine: {
          hooks: {
            content: {
              register: () => {},
              trigger: async () => [],
              list: () => [],
            },
          },
        },
      },
      new Map(),
      { onError: recordError },
    ),
  ).toThrow(/failed to register/i);
  expect(reportedErrors).toHaveLength(10);
});

it('aborts EPUB open before chapter serialization when the pre-serialization spine content hook is missing or throws', async () => {
  const tracker = installObjectUrlTracker();
  const outboundRequests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const target =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      outboundRequests.push(target);
      throw new Error(`Unexpected outbound fetch: ${target}`);
    }),
  );
  const xhrOpenSpy = vi.spyOn(XMLHttpRequest.prototype, 'open').mockImplementation(((
    method: string,
    url: string | URL,
  ) => {
    outboundRequests.push(`${method} ${String(url)}`);
    throw new Error(`Unexpected XHR request: ${String(url)}`);
  }) as typeof XMLHttpRequest.prototype.open);

  const serializeSpy = vi.spyOn(XMLSerializer.prototype, 'serializeToString');
  const assignedSrcdocs: string[] = [];
  const nativeCreateElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((
    tagName: string,
    options?: ElementCreationOptions,
  ) => {
    const element = nativeCreateElement(tagName, options);
    if (tagName.toLowerCase() === 'iframe') {
      const frame = element as HTMLIFrameElement;
      const srcdocDescriptor = Object.getOwnPropertyDescriptor(
        HTMLIFrameElement.prototype,
        'srcdoc',
      );
      if (srcdocDescriptor?.set && srcdocDescriptor.get) {
        Object.defineProperty(frame, 'srcdoc', {
          configurable: true,
          get: () => srcdocDescriptor.get!.call(frame),
          set: (value: string) => {
            assignedSrcdocs.push(value);
            srcdocDescriptor.set!.call(frame, value);
          },
        });
      }
    }
    return element;
  }) as typeof document.createElement);

  const archive = buildHostileEpubArchive();
  const viewport = document.createElement('div');
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 360, 640),
  );
  document.body.appendChild(viewport);

  const templateBook = new Book();
  const HookProto = Object.getPrototypeOf(
    (templateBook as unknown as { spine: { hooks: { content: object } } }).spine.hooks.content,
  ) as { register: (...args: unknown[]) => void };
  templateBook.destroy();

  try {
    // Case 1: Spine content hook missing at Book construction time (epub.js omits spine.hooks.content).
    const originalBookOpen = (
      Book.prototype as unknown as { open: (...args: unknown[]) => Promise<unknown> }
    ).open;
    const openSpyMissingHook = vi
      .spyOn(
        Book.prototype as unknown as { open: (...args: unknown[]) => Promise<unknown> },
        'open',
      )
      .mockImplementation(function (
        this: { spine?: { hooks?: { content?: unknown } } },
        ...args: unknown[]
      ) {
        if (this.spine?.hooks) {
          delete this.spine.hooks.content;
        }
        return originalBookOpen.apply(this, args);
      });
    const missingAtConstructSession = new ReaderSession(archive);
    openSpyMissingHook.mockRestore();

    await expect(
      missingAtConstructSession.open(
        viewport,
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      ),
    ).rejects.toThrow(/spine content sanitizer hook/i);
    expect(serializeSpy).not.toHaveBeenCalled();
    expect(assignedSrcdocs).toEqual([]);
    expect(outboundRequests).toEqual([]);
    missingAtConstructSession.destroy();

    // Case 2: Spine content hook register() throws when ReaderSession installs the pre-serialization sanitizer.
    const originalHookRegister = HookProto.register;
    let hookRegisterCount = 0;
    const registerThrowSpy = vi.spyOn(HookProto, 'register').mockImplementation(function (
      this: unknown,
      ...args: unknown[]
    ) {
      hookRegisterCount += 1;
      // Spine constructor registers replaceBase, replaceCanonical, replaceMeta (calls 1..3).
      if (hookRegisterCount === 4) {
        throw new Error('spine register threw');
      }
      return originalHookRegister.apply(this, args);
    });
    const registerThrowSession = new ReaderSession(archive);
    registerThrowSpy.mockRestore();

    await expect(
      registerThrowSession.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn()),
    ).rejects.toThrow('spine register threw');
    expect(serializeSpy).not.toHaveBeenCalled();
    expect(assignedSrcdocs).toEqual([]);
    expect(outboundRequests).toEqual([]);
    registerThrowSession.destroy();

    // Case 3: Spine content hook cleared or deleted after construction before open() renders any chapter.
    const clearedHookSession = new ReaderSession(archive);
    (
      clearedHookSession as unknown as {
        book: { spine: { hooks: { content: { clear: () => void } } } };
      }
    ).book.spine.hooks.content.clear();
    await expect(
      clearedHookSession.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn()),
    ).rejects.toThrow(/spine content sanitizer hook/i);
    expect(serializeSpy).not.toHaveBeenCalled();
    expect(assignedSrcdocs).toEqual([]);
    expect(outboundRequests).toEqual([]);
    clearedHookSession.destroy();

    // Case 3b: Spine content hook trigger or list removed after construction before open() renders any chapter.
    const missingTriggerSession = new ReaderSession(archive);
    (
      missingTriggerSession as unknown as {
        book: { spine: { hooks: { content: { trigger?: unknown } } } };
      }
    ).book.spine.hooks.content.trigger = undefined;
    await expect(
      missingTriggerSession.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn()),
    ).rejects.toThrow(/spine content sanitizer hook is unavailable/i);
    expect(serializeSpy).not.toHaveBeenCalled();
    expect(assignedSrcdocs).toEqual([]);
    expect(outboundRequests).toEqual([]);
    missingTriggerSession.destroy();

    const missingListSession = new ReaderSession(archive);
    (
      missingListSession as unknown as {
        book: { spine: { hooks: { content: { list?: unknown } } } };
      }
    ).book.spine.hooks.content.list = undefined;
    await expect(
      missingListSession.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn()),
    ).rejects.toThrow(/spine content sanitizer hook is unavailable/i);
    expect(serializeSpy).not.toHaveBeenCalled();
    expect(assignedSrcdocs).toEqual([]);
    expect(outboundRequests).toEqual([]);
    missingListSession.destroy();

    // Case 4: Spine content hook throws synchronously during chapter load (not swallowed by epub.js Hook.trigger).
    const syncThrowSession = new ReaderSession(archive);
    (
      syncThrowSession as unknown as {
        book: { spine: { hooks: { content: { register: (fn: () => void) => void } } } };
      }
    ).book.spine.hooks.content.register(() => {
      throw new Error('spine sync hook threw');
    });
    await expect(
      syncThrowSession.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn()),
    ).rejects.toThrow('spine sync hook threw');
    expect(serializeSpy).not.toHaveBeenCalled();
    expect(assignedSrcdocs).toEqual([]);
    expect(outboundRequests).toEqual([]);
    syncThrowSession.destroy();

    // Case 5: Spine content hook rejects asynchronously during chapter load even when initial cfi/XPath/percentage are passed.
    const asyncThrowSession = new ReaderSession(archive);
    (
      asyncThrowSession as unknown as {
        book: {
          spine: { hooks: { content: { register: (fn: () => Promise<void>) => void } } };
        };
      }
    ).book.spine.hooks.content.register(async () => {
      throw new Error('spine async hook threw');
    });
    await expect(
      asyncThrowSession.open(
        viewport,
        'epubcfi(/6/2!/4/2:0)',
        '//body/DocFragment[1]/body/p[1]',
        0.5,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      ),
    ).rejects.toThrow('spine async hook threw');
    expect(serializeSpy).not.toHaveBeenCalled();
    expect(assignedSrcdocs).toEqual([]);
    expect(outboundRequests).toEqual([]);
    expect(xhrOpenSpy).not.toHaveBeenCalled();
    asyncThrowSession.destroy();

    // Case 6: Spine content hook trigger silently resolves without running the sanitizer.
    const noopTriggerSession = new ReaderSession(archive);
    (
      noopTriggerSession as unknown as {
        book: { spine: { hooks: { content: { trigger: () => Promise<void> } } } };
      }
    ).book.spine.hooks.content.trigger = async () => {};
    await expect(
      noopTriggerSession.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn()),
    ).rejects.toThrow(/not sanitized before serialization/i);
    expect(serializeSpy).not.toHaveBeenCalled();
    expect(assignedSrcdocs).toEqual([]);
    expect(outboundRequests).toEqual([]);
    noopTriggerSession.destroy();

    for (const url of tracker.createdUrls) {
      expect(tracker.revokedUrls).toContain(url);
    }
  } finally {
    viewport.remove();
    tracker.restore();
  }
});

it('unpacks, sanitizes, and plays packaged blob and data media under the effective media CSP while blocking external media', async () => {
  const tracker = installObjectUrlTracker();
  const outboundRequests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const target =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (
        /^\/node_modules\/@fontsource(?:-variable)?\/[^?#]+\/files\/[^/?#]+\.woff2$/.test(target)
      ) {
        return new Response(null, { status: 404 });
      }
      outboundRequests.push(target);
      throw new Error(`Unexpected network fetch: ${target}`);
    }),
  );

  const rectList = () =>
    ({
      length: 1,
      item: () => new DOMRect(0, 0, 320, 24),
      0: new DOMRect(0, 0, 320, 24),
      [Symbol.iterator]: function* () {
        yield new DOMRect(0, 0, 320, 24);
      },
    }) as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 320, 480);
  Range.prototype.getClientRects ??= rectList;
  const nativeCreateElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((
    tagName: string,
    options?: ElementCreationOptions,
  ) => {
    const element = nativeCreateElement(tagName, options);
    if (tagName.toLowerCase() === 'iframe') {
      const frame = element as HTMLIFrameElement;
      element.addEventListener(
        'load',
        () => {
          const frameWin = frame.contentWindow as (Window & typeof globalThis) | null;
          const frameDoc = frame.contentDocument;
          if (!frameWin || !frameDoc) return;
          if (frame.srcdoc && !frameDoc.body?.children.length) {
            const parsed = new DOMParser().parseFromString(frame.srcdoc, 'text/html');
            frameDoc.documentElement.replaceWith(frameDoc.importNode(parsed.documentElement, true));
          }
          frameWin.scrollTo = () => {};
          frameWin.Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 320, 480);
          frameWin.Range.prototype.getClientRects ??= rectList;
        },
        true,
      );
    }
    return element;
  }) as typeof document.createElement);

  const mediaChapter = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <title>Media Chapter</title>
  </head>
  <body>
    <p>Chapter with packaged audio and video</p>
    <audio id="packaged-audio" controls="controls" src="../Audio/sample.wav"></audio>
    <audio id="packaged-source-audio" controls="controls">
      <source id="packaged-audio-source" src="../Audio/sample.wav" type="audio/wav" />
      <source id="remote-audio-source" src="https://attacker.example/fallback.mp3" type="audio/mpeg" />
    </audio>
    <audio id="inline-data-audio" controls="controls" src="${SAMPLE_WAV_DATA_URL}"></audio>
    <video id="packaged-video" controls="controls" src="../Video/sample.mp4" poster="../Images/poster.png"></video>
    <video id="inline-data-video" controls="controls" src="${SAMPLE_MP4_DATA_URL}"></video>
    <audio id="remote-audio" src="https://attacker.example/remote.mp3"></audio>
    <video id="remote-video" src="https://attacker.example/remote.mp4" poster="https://attacker.example/poster.png">
      <track id="remote-track" kind="captions" src="https://attacker.example/captions.vtt" />
    </video>
    <audio id="foreign-blob-audio" src="blob:https://attacker.example/foreign.wav"></audio>
    <audio id="playlist-data-audio" src="data:audio/mpegurl;base64,aHR0cHM6Ly9hdHRhY2tlci5leGFtcGxlL3NlZ21lbnQudHM="></audio>
  </body>
</html>`;

  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="media-book-id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="media-book-id">urn:uuid:media-epub-fixture</dc:identifier>
    <dc:title>Packaged Media Fixture</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="chapter-1" href="Text/chapter-1.xhtml" media-type="application/xhtml+xml" />
    <item id="sample-audio" href="Audio/sample.wav" media-type="audio/wav" />
    <item id="sample-video" href="Video/sample.mp4" media-type="video/mp4" />
    <item id="poster-image" href="Images/poster.png" media-type="image/png" />
  </manifest>
  <spine>
    <itemref idref="chapter-1" />
  </spine>
</package>`;

  const archive = buildEpubArchive([
    ['mimetype', 'application/epub+zip'],
    [
      'META-INF/container.xml',
      '<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ],
    ['OEBPS/content.opf', opf],
    ['OEBPS/Text/chapter-1.xhtml', mediaChapter],
    ['OEBPS/Audio/sample.wav', SAMPLE_WAV_BYTES],
    ['OEBPS/Video/sample.mp4', SAMPLE_MP4_BYTES],
    ['OEBPS/Images/poster.png', ONE_PIXEL_PNG],
  ]);

  const parsedIndex = new DOMParser().parseFromString(indexHtml, 'text/html');
  const parentDirectives = parseCspDirectives(
    parsedIndex
      .querySelector('meta[http-equiv="Content-Security-Policy"]')
      ?.getAttribute('content') ?? '',
  );

  const viewport = document.createElement('div');
  Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 400 });
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 600 });
  vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 600));
  document.body.appendChild(viewport);

  const onTap = vi.fn();
  const session = new ReaderSession(archive);
  const playedSources: string[] = [];

  try {
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), onTap);
    expect(outboundRequests).toEqual([]);

    const frame = viewport.querySelector('iframe');
    expect(String(frame?.sandbox)).toBe('allow-same-origin');
    const chapterDoc = frame?.contentDocument;
    expect(chapterDoc).toBeTruthy();

    const chapterDirectives = parseCspDirectives(
      chapterDoc
        ?.querySelector('meta[http-equiv="Content-Security-Policy"]')
        ?.getAttribute('content') ?? '',
    );
    const effectiveMediaSources = intersectCspFetchDirective(
      parentDirectives,
      chapterDirectives,
      'media-src',
    );
    expect(effectiveMediaSources).toEqual(["'self'", 'data:', 'blob:']);

    const MediaElementProto = (
      frame?.contentWindow as unknown as { HTMLMediaElement?: typeof HTMLMediaElement } | null
    )?.HTMLMediaElement?.prototype;
    expect(MediaElementProto).toBeTruthy();
    vi.spyOn(MediaElementProto!, 'play').mockImplementation(async function (
      this: HTMLMediaElement,
    ) {
      const candidate =
        this.getAttribute('src') ?? this.querySelector('source')?.getAttribute('src') ?? '';
      if (
        !candidate ||
        !isUrlAllowedByEffectiveSources(candidate, effectiveMediaSources, window.location.origin)
      ) {
        throw new DOMException(
          'Failed to load because no supported source was found.',
          'NotSupportedError',
        );
      }
      playedSources.push(candidate);
    });

    const packagedAudio = chapterDoc!.querySelector<HTMLAudioElement>('#packaged-audio')!;
    const packagedSourceAudio =
      chapterDoc!.querySelector<HTMLAudioElement>('#packaged-source-audio')!;
    const packagedAudioSource =
      chapterDoc!.querySelector<HTMLSourceElement>('#packaged-audio-source')!;
    const inlineDataAudio = chapterDoc!.querySelector<HTMLAudioElement>('#inline-data-audio')!;
    const packagedVideo = chapterDoc!.querySelector<HTMLVideoElement>('#packaged-video')!;
    const inlineDataVideo = chapterDoc!.querySelector<HTMLVideoElement>('#inline-data-video')!;

    expect(packagedAudio.getAttribute('src')).toMatch(/^blob:/);
    expect(packagedAudioSource.getAttribute('src')).toBe(packagedAudio.getAttribute('src'));
    expect(inlineDataAudio.getAttribute('src')).toBe(SAMPLE_WAV_DATA_URL);
    expect(packagedVideo.getAttribute('src')).toMatch(/^blob:/);
    expect(packagedVideo.getAttribute('poster')).toMatch(/^blob:/);
    expect(inlineDataVideo.getAttribute('src')).toBe(SAMPLE_MP4_DATA_URL);

    // Hostile remote, cross-origin blob, and playlist data media sources are stripped.
    expect(chapterDoc!.querySelector('#remote-audio-source')?.getAttribute('src')).toBeNull();
    expect(chapterDoc!.querySelector('#remote-audio')?.getAttribute('src')).toBeNull();
    expect(chapterDoc!.querySelector('#remote-video')?.getAttribute('src')).toBeNull();
    expect(chapterDoc!.querySelector('#remote-video')?.getAttribute('poster')).toBeNull();
    expect(chapterDoc!.querySelector('#remote-track')?.getAttribute('src')).toBeNull();
    expect(chapterDoc!.querySelector('#foreign-blob-audio')?.getAttribute('src')).toBeNull();
    expect(chapterDoc!.querySelector('#playlist-data-audio')?.getAttribute('src')).toBeNull();

    // Verify packaged blob: and data: audio/video elements play under the effective media CSP.
    await expect(packagedAudio.play()).resolves.toBeUndefined();
    await expect(packagedSourceAudio.play()).resolves.toBeUndefined();
    await expect(inlineDataAudio.play()).resolves.toBeUndefined();
    await expect(packagedVideo.play()).resolves.toBeUndefined();
    await expect(inlineDataVideo.play()).resolves.toBeUndefined();
    expect(playedSources).toHaveLength(5);

    const remoteAudio = chapterDoc!.querySelector<HTMLAudioElement>('#remote-audio')!;
    await expect(remoteAudio.play()).rejects.toMatchObject({ name: 'NotSupportedError' });

    // Clicking packaged media controls must not turn the reader page.
    vi.spyOn(frame!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 600));
    packagedAudio.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 40 }));
    packagedVideo.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 360 }));
    expect(onTap).not.toHaveBeenCalled();

    // Verify base64 replacement mode (data:audio/x-wav;base64,... and data:video/mp4;base64,...) also survives post-render sanitization.
    const base64Book = ePub(archive.slice(0), { replacements: 'base64' });
    registerEpubSpineSanitizer(
      base64Book as unknown as Parameters<typeof registerEpubSpineSanitizer>[0],
    );
    try {
      await base64Book.opened;
      await (base64Book as unknown as { replacements: () => Promise<unknown> }).replacements();
      const renderedBase64 = await base64Book.spine.get(0).render(base64Book.load.bind(base64Book));
      const base64Doc = new DOMParser().parseFromString(renderedBase64, 'text/html');
      await sanitizeEpubDocument(base64Doc);
      const base64AudioSrc = base64Doc.querySelector('#packaged-audio')?.getAttribute('src') ?? '';
      const base64VideoSrc = base64Doc.querySelector('#packaged-video')?.getAttribute('src') ?? '';
      expect(base64AudioSrc).toMatch(/^data:audio\/(?:x-)?wav;base64,/);
      expect(base64VideoSrc).toMatch(/^data:video\/mp4;base64,/);
      expect(
        isUrlAllowedByEffectiveSources(
          base64AudioSrc,
          effectiveMediaSources,
          window.location.origin,
        ),
      ).toBe(true);
      expect(
        isUrlAllowedByEffectiveSources(
          base64VideoSrc,
          effectiveMediaSources,
          window.location.origin,
        ),
      ).toBe(true);
    } finally {
      base64Book.destroy();
    }

    session.destroy();
    for (const url of tracker.createdUrls) {
      expect(tracker.revokedUrls).toContain(url);
    }
    expect(outboundRequests).toEqual([]);
  } finally {
    session.destroy();
    viewport.remove();
    tracker.restore();
  }
});

it('permits all supported stylesheet modes under the effective intersected style-src policy while blocking remote stylesheets and scripts', async () => {
  const tracker = installObjectUrlTracker();
  const outboundRequests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const target =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      outboundRequests.push(target);
      throw new Error(`Unexpected outbound fetch: ${target}`);
    }),
  );

  const parsedIndex = new DOMParser().parseFromString(indexHtml, 'text/html');
  const parentCsp =
    parsedIndex
      .querySelector('meta[http-equiv="Content-Security-Policy"]')
      ?.getAttribute('content') ?? '';
  const parentDirectives = parseCspDirectives(parentCsp);
  const chapterDirectives = parseCspDirectives(EPUB_CONTENT_SECURITY_POLICY);
  const effectiveStyleSources = intersectCspFetchDirective(
    parentDirectives,
    chapterDirectives,
    'style-src',
  );
  expect(effectiveStyleSources).toEqual(["'self'", "'unsafe-inline'", 'data:', 'blob:']);
  expect(intersectCspFetchDirective(parentDirectives, chapterDirectives, 'script-src')).toEqual([]);
  expect(intersectCspFetchDirective(parentDirectives, chapterDirectives, 'connect-src')).toEqual(
    [],
  );
  expect(intersectCspFetchDirective(parentDirectives, chapterDirectives, 'object-src')).toEqual([]);
  expect(intersectCspFetchDirective(parentDirectives, chapterDirectives, 'frame-src')).toEqual([]);

  const archive = buildHostileEpubArchive();
  const blobSession = new ReaderSession(archive.slice(0));
  const base64Session = new ReaderSession(archive.slice(0));

  try {
    const blobBook = (
      blobSession as unknown as {
        book: {
          opened: Promise<unknown>;
          resources: {
            settings: { replacements?: string };
            urls: string[];
            cssUrls: string[];
            replacementUrls: Array<string | undefined>;
            createCssFile: (href: string) => Promise<string | undefined>;
            replaceCss: () => Promise<Array<string | undefined>>;
          };
        };
      }
    ).book;
    await blobBook.opened;

    // 1. Default blob stylesheet replacement mode (blob: URL).
    const mintedBlobCssUrl = (await blobBook.resources.createCssFile('Text/styles/book.css')) ?? '';
    expect(mintedBlobCssUrl).toMatch(/^blob:/);
    expect(
      isUrlAllowedByEffectiveSources(
        mintedBlobCssUrl,
        effectiveStyleSources,
        window.location.origin,
      ),
    ).toBe(true);

    // 2. Base64 stylesheet replacement mode (data:text/css;charset=utf-8,... at mintCssUrl).
    const base64Book = (
      base64Session as unknown as {
        book: {
          opened: Promise<unknown>;
          replacements: () => Promise<unknown>;
          load: (path: string) => Promise<Document>;
          spine: { get: (index: number) => { render: (req: unknown) => Promise<string> } };
          resources: {
            settings: { replacements?: string };
            urls: string[];
            cssUrls: string[];
            replacementUrls: Array<string | undefined>;
            createCssFile: (href: string) => Promise<string | undefined>;
            replaceCss: () => Promise<Array<string | undefined>>;
          };
        };
      }
    ).book;
    await base64Book.opened;
    base64Book.resources.settings.replacements = 'base64';

    const mintedBase64CssUrl =
      (await base64Book.resources.createCssFile('Text/styles/book.css')) ?? '';
    expect(mintedBase64CssUrl).toMatch(/^data:text\/css;charset=utf-8,/);
    expect(
      isUrlAllowedByEffectiveSources(
        mintedBase64CssUrl,
        effectiveStyleSources,
        window.location.origin,
      ),
    ).toBe(true);
    const decodedMintedCss = decodeURIComponent(
      mintedBase64CssUrl.slice('data:text/css;charset=utf-8,'.length),
    );
    expect(decodedMintedCss).toContain('.packaged-local');
    expect(decodedMintedCss).not.toContain('attacker.example');

    await base64Book.resources.replaceCss();
    const cssIndex = base64Book.resources.urls.indexOf('Text/styles/book.css');
    expect(cssIndex).toBeGreaterThanOrEqual(0);
    const replacedCssUrl = base64Book.resources.replacementUrls[cssIndex] ?? '';
    expect(replacedCssUrl).toMatch(/^data:text\/css;charset=utf-8,/);
    expect(
      isUrlAllowedByEffectiveSources(replacedCssUrl, effectiveStyleSources, window.location.origin),
    ).toBe(true);

    // 3. Same-origin 'self' stylesheet and inline <style>/style="" under effective style-src, while remote/foreign-blob fail.
    expect(
      isUrlAllowedByEffectiveSources(
        `${window.location.origin}/assets/index.css`,
        effectiveStyleSources,
        window.location.origin,
      ),
    ).toBe(true);
    expect(effectiveStyleSources).toContain("'unsafe-inline'");
    expect(
      isUrlAllowedByEffectiveSources(
        'https://attacker.example/remote.css',
        effectiveStyleSources,
        window.location.origin,
      ),
    ).toBe(false);
    expect(
      isUrlAllowedByEffectiveSources(
        'http://attacker.example/remote.css',
        effectiveStyleSources,
        window.location.origin,
      ),
    ).toBe(false);
    expect(
      isUrlAllowedByEffectiveSources(
        'blob:https://attacker.example/foreign.css',
        effectiveStyleSources,
        window.location.origin,
      ),
    ).toBe(false);

    // Verify rendered chapter with base64 replacements retains inline sanitized CSS and effective chapter CSP.
    const renderedChapter = await base64Book.spine.get(0).render(base64Book.load.bind(base64Book));
    const renderedDoc = new DOMParser().parseFromString(renderedChapter, 'text/html');
    await sanitizeEpubDocument(renderedDoc);
    expect(
      renderedDoc
        .querySelector('meta[http-equiv="Content-Security-Policy"]')
        ?.getAttribute('content'),
    ).toBe(EPUB_CONTENT_SECURITY_POLICY);
    expect(renderedDoc.querySelector('link[rel="stylesheet"]')).toBeNull();
    const combinedStyles = [...renderedDoc.querySelectorAll('style')]
      .map((style) => style.textContent ?? '')
      .join('\n');
    expect(combinedStyles).toContain('.packaged-local');
    expect(combinedStyles).not.toContain('attacker.example');
    expect(outboundRequests).toEqual([]);
  } finally {
    blobSession.destroy();
    base64Session.destroy();
    tracker.restore();
  }
});

it('enforces a clear CSS nesting bound and fails closed when exceeded without unbounded work', async () => {
  const buildNestedCalc = (depth: number): string =>
    `${'calc('.repeat(depth)}1rem${')'.repeat(depth)}`;

  const withinLimitCss = `.ok { width: ${buildNestedCalc(MAX_CSS_FUNCTION_DEPTH)}; background-image: url("../Images/safe.png"); }`;
  const withinLimitResult = sanitizeCss(withinLimitCss, 'http://localhost/OEBPS/styles/book.css');
  expect(withinLimitResult).toContain('url("../Images/safe.png")');
  expect(withinLimitResult).toContain('calc(');

  const overLimitCalcCss = `.before { background-image: url("../Images/safe.png"); } .over { width: ${buildNestedCalc(MAX_CSS_FUNCTION_DEPTH + 1)}; } .after { background-image: url("https://attacker.example/leak.png"); }`;
  expect(sanitizeCss(overLimitCalcCss, 'http://localhost/OEBPS/styles/book.css')).toBe('');

  const unclosedOverLimitCss = `.over { width: ${'calc('.repeat(MAX_CSS_FUNCTION_DEPTH + 1)}1rem; background-image: url("https://attacker.example/unclosed.png"); }`;
  expect(sanitizeCss(unclosedOverLimitCss, 'http://localhost/OEBPS/styles/book.css')).toBe('');

  const nestedImageSetBomb = `.set { background-image: ${'image-set('.repeat(MAX_CSS_FUNCTION_DEPTH + 1)}"../Images/safe.png" 1x${')'.repeat(MAX_CSS_FUNCTION_DEPTH + 1)}; }`;
  expect(sanitizeCss(nestedImageSetBomb, 'http://localhost/OEBPS/styles/book.css')).toBe('');

  const doc = new DOMParser().parseFromString(
    `<html xmlns="http://www.w3.org/1999/xhtml">
      <head>
        <style id="over-limit-style">${overLimitCalcCss}</style>
        <style id="safe-style">.safe { font-style: italic; }</style>
        <link rel="stylesheet" href="data:text/css,${encodeURIComponent(overLimitCalcCss)}" />
      </head>
      <body>
        <p id="over-limit-inline" style="color: inherit; width: ${buildNestedCalc(MAX_CSS_FUNCTION_DEPTH + 1)}">Bounded</p>
      </body>
    </html>`,
    'application/xhtml+xml',
  );

  await sanitizeEpubDocument(doc);

  expect(doc.querySelector('#over-limit-style')).toBeNull();
  expect(doc.querySelector('link[rel="stylesheet"]')).toBeNull();
  expect(doc.querySelectorAll('style')).toHaveLength(1);
  expect(doc.querySelector('#safe-style')?.textContent).toBe('.safe { font-style: italic; }');
  expect(doc.querySelector('#over-limit-inline')?.getAttribute('style')).toBeNull();
  expect(doc.documentElement.outerHTML).not.toContain('attacker.example');
});

it('reconciles local @import cycles, 32-entry LRU stylesheet eviction, RFC 2045 data URIs, escaped !important colors, and WeakSet document idempotence', async () => {
  // 1. Local stylesheet detachment before fetch resolves, nested @import cycle handling, and 32-entry LRU eviction.
  const lruCache: StylesheetCache = new Map();
  let resolveEntrySheet: ((response: Response) => void) | undefined;
  const fetchSpy = vi.fn((input: URL | RequestInfo) => {
    const href = input instanceof URL ? input.href : String(input);
    if (href.endsWith('/styles/entry.css')) {
      return new Promise<Response>((resolve) => {
        resolveEntrySheet = resolve;
      });
    }
    if (href.endsWith('/styles/nested.css')) {
      return Promise.resolve(
        new Response(
          '@import "entry.css"; body { font-family: Georgia, serif; background: url(https://attacker.example/nested); }',
          { status: 200, headers: { 'content-type': 'text/css' } },
        ),
      );
    }
    return Promise.resolve(
      new Response(`.sheet { content: "${href}"; }`, {
        status: 200,
        headers: { 'content-type': 'text/css' },
      }),
    );
  });
  vi.stubGlobal('fetch', fetchSpy);

  const pendingDoc = new DOMParser().parseFromString(
    '<html><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/entry.css" /></head><body /></html>',
    'application/xhtml+xml',
  );
  const pendingSanitize = sanitizeEpubDocument(pendingDoc, lruCache);

  // CSP is installed synchronously and <link rel="stylesheet"> is detached before fetch settles.
  expect(
    pendingDoc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'),
  ).toBe(EPUB_CONTENT_SECURITY_POLICY);
  expect(pendingDoc.querySelectorAll('link[rel="stylesheet"]')).toHaveLength(0);

  resolveEntrySheet?.(
    new Response(
      '@import "nested.css" screen; @import url("https://attacker.example/remote.css"); .cover { background: url(../Images/cover.jpg); }',
      { status: 200, headers: { 'content-type': 'text/css' } },
    ),
  );
  await pendingSanitize;
  const resolvedCss = pendingDoc.querySelector('style')?.textContent ?? '';
  expect(resolvedCss).toContain('@media screen');
  expect(resolvedCss).toContain('font-family: Georgia, serif');
  expect(resolvedCss).toContain('../Images/cover.jpg');
  expect(resolvedCss).not.toContain('@import');
  expect(resolvedCss).not.toContain('attacker.example');

  const lruOnlyCache: StylesheetCache = new Map();
  fetchSpy.mockClear();
  const makeSheetChapter = (idx: number) =>
    new DOMParser().parseFromString(
      `<html><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/sheet-${idx}.css" /></head><body /></html>`,
      'application/xhtml+xml',
    );
  const activeZero = makeSheetChapter(0);
  await sanitizeEpubDocument(activeZero, lruOnlyCache);
  for (let idx = 1; idx < 32; idx += 1) {
    await sanitizeEpubDocument(makeSheetChapter(idx), lruOnlyCache);
  }
  await sanitizeEpubDocument(makeSheetChapter(0), lruOnlyCache);
  expect(fetchSpy).toHaveBeenCalledTimes(32);

  await sanitizeEpubDocument(makeSheetChapter(32), lruOnlyCache);
  expect(lruOnlyCache.size).toBe(32);
  expect(activeZero.querySelector('style')?.textContent).toContain('sheet-0.css');

  await sanitizeEpubDocument(makeSheetChapter(0), lruOnlyCache);
  expect(fetchSpy).toHaveBeenCalledTimes(33);
  await sanitizeEpubDocument(makeSheetChapter(1), lruOnlyCache);
  expect(fetchSpy).toHaveBeenCalledTimes(34);

  // 2. RFC 2045 wrapped data:image & data:font, SVG data URI rejection, forged attributes, escaped !important color, --!> CDC, and unchanged style non-mutation.
  const plain = 'p { margin: 0; text-indent: 1.5em; font-style: italic; }';
  expect(sanitizeCss(plain)).toBe(plain);
  const escapedColorAndCdc = sanitizeCss(
    '.escaped-color { c\\6f lor: #000 !\\69 mportant; font-weight: 700 !important; } <!-- .cdo { color: inherit; } --!>',
  );
  expect(escapedColorAndCdc).not.toMatch(/#000\s*!/);
  expect(escapedColorAndCdc).toContain('font-weight: 700 !important');
  expect(escapedColorAndCdc).not.toContain('<!--');
  expect(escapedColorAndCdc).not.toContain('--!>');

  const pngLine1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YA';
  const pngLine2 = 'AAAASUVORK5CYII=';
  const wrappedPng = `data:image/png;base64,${pngLine1}\r\n${pngLine2}`;
  const xmlWrappedPng = `data:image/png;base64,${pngLine1}&#13;&#10;${pngLine2}`;
  const cssContinuedFont = `data:font/woff2;base64,${'d09GMgABAAAAAAK8AA0AAAAABbQAAActAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGhYbgcg='}\\\r\n${'PAr4GYACCahEICo1oATYCJAMUBCAFhG4HbBv8Z8S8xZ4A'}`;

  const dataDoc = new DOMParser().parseFromString(
    `<html xmlns="http://www.w3.org/1999/xhtml" data-turnleaf-sanitized="forged">
      <head>
        <style id="fonts">@font-face { font-family: "EmbeddedSerif"; src: url("${cssContinuedFont}") format("woff2"); }</style>
      </head>
      <body>
        <p id="unchanged" style="font-style: italic">Hello</p>
        <a id="forged-tabindex" href="#note" tabindex="-1" data-turnleaf-tabindex="0">Note</a>
        <img id="rfc2045-image" src="${xmlWrappedPng}" />
        <img id="svg-base64" src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIi8+" />
      </body>
    </html>`,
    'application/xhtml+xml',
  );
  const unchangedParagraph = dataDoc.querySelector('#unchanged')!;
  const setAttributeSpy = vi.spyOn(unchangedParagraph, 'setAttribute');
  await sanitizeEpubDocument(dataDoc);

  expect(dataDoc.documentElement.getAttribute('data-turnleaf-sanitized')).toBeNull();
  expect(
    dataDoc.querySelector('#forged-tabindex')?.getAttribute('data-turnleaf-tabindex'),
  ).toBeNull();
  expect(setAttributeSpy).not.toHaveBeenCalled();
  expect(dataDoc.querySelector('#rfc2045-image')?.getAttribute('src')).toBe(wrappedPng);
  expect(dataDoc.querySelector('#svg-base64')?.getAttribute('src')).toBeNull();
  expect(dataDoc.querySelector('#fonts')?.textContent).toContain('data:font/woff2;base64,');

  // 3. Cross-chapter archived stylesheet deduplication in /OEBPS/Text/ and WeakSet<Document> idempotence in ReaderSession.harden.
  const session = new ReaderSession(buildHostileEpubArchive());
  try {
    const internalBook = (
      session as unknown as {
        book: {
          opened: Promise<unknown>;
          archive: { getText: (path: string) => Promise<string> };
          spine: {
            hooks: {
              content: {
                trigger: (doc: Document, section: { href: string; url: string }) => Promise<void>;
              };
            };
          };
        };
      }
    ).book;
    await internalBook.opened;
    const getTextSpy = vi.spyOn(internalBook.archive, 'getText');

    const ch1 = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="styles/book.css" /></head><body><p>One</p></body></html>',
      'application/xhtml+xml',
    );
    const ch2 = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="styles/book.css" /></head><body><p>Two</p></body></html>',
      'application/xhtml+xml',
    );
    await internalBook.spine.hooks.content.trigger(ch1, {
      href: 'Text/chapter-1.xhtml',
      url: '/OEBPS/Text/chapter-1.xhtml',
    });
    await internalBook.spine.hooks.content.trigger(ch2, {
      href: 'Text/chapter-2.xhtml',
      url: '/OEBPS/Text/chapter-2.xhtml',
    });
    expect(getTextSpy).toHaveBeenCalledTimes(1);

    const paragraph = ch1.querySelector('p')!;
    const attrSpy = vi.spyOn(paragraph, 'attributes', 'get');
    await (session as unknown as { harden: (contents: Contents) => Promise<void> }).harden({
      document: ch1,
    } as unknown as Contents);
    expect(attrSpy).not.toHaveBeenCalled();
  } finally {
    session.destroy();
  }
});

it('rejects root and nested parsererror chapters fail-closed without partial output or caching', async () => {
  const tracker = installObjectUrlTracker();
  const outboundRequests: string[] = [];
  const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
    const target =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    outboundRequests.push(target);
    throw new Error(`Unexpected network fetch during parsererror rejection: ${target}`);
  });
  vi.stubGlobal('fetch', fetchSpy);

  const buildBlinkNestedParserErrorDoc = (): Document => {
    const doc = new DOMParser().parseFromString(
      `<html xmlns="http://www.w3.org/1999/xhtml">
        <head><link rel="stylesheet" href="styles/book.css" /></head>
        <body>
          <p id="partial-before-error">Partial chapter text before XML error</p>
          <img id="hostile-before-error" src="https://attacker.example/partial.png" />
        </body>
      </html>`,
      'application/xhtml+xml',
    );
    const nestedError = doc.createElementNS('http://www.w3.org/1999/xhtml', 'parsererror');
    nestedError.setAttribute('style', 'display: block; white-space: pre;');
    nestedError.textContent = 'error on line 9 at column 12: Opening and ending tag mismatch';
    doc.body.appendChild(nestedError);
    return doc;
  };

  const buildMozillaNestedParserErrorDoc = (): Document => {
    const doc = new DOMParser().parseFromString(
      `<html xmlns="http://www.w3.org/1999/xhtml">
        <head><link rel="stylesheet" href="styles/book.css" /></head>
        <body><div><p id="partial-moz">Partial</p></div></body>
      </html>`,
      'application/xhtml+xml',
    );
    const nestedError = doc.createElementNS(
      'http://www.mozilla.org/newlayout/xml/parsererror.xml',
      'ns:parsererror',
    );
    nestedError.textContent = 'XML Parsing Error: mismatched tag.';
    doc.querySelector('div')!.appendChild(nestedError);
    return doc;
  };

  // 1. Direct sanitizeEpubDocument rejects nested Blink/WebKit and Mozilla parsererror trees without resolving CSS or caching.
  for (const makeDoc of [buildBlinkNestedParserErrorDoc, buildMozillaNestedParserErrorDoc]) {
    const cache: StylesheetCache = new Map();
    const resolverSpy = vi.fn(async () => 'body { font-style: italic; }');
    const doc = makeDoc();
    await expect(sanitizeEpubDocument(doc, cache, resolverSpy)).rejects.toThrow(
      /XML parser error/i,
    );
    expect(resolverSpy).not.toHaveBeenCalled();
    expect(cache.size).toBe(0);
    expect(doc.querySelector('#partial-before-error')).toBeNull();
    expect(doc.querySelector('#partial-moz')).toBeNull();
    expect(doc.querySelector('#hostile-before-error')).toBeNull();
    expect(doc.getElementsByTagName('parsererror')).toHaveLength(0);
    expect(
      doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'),
    ).toBe(EPUB_CONTENT_SECURITY_POLICY);
  }

  // 2. registerEpubSpineSanitizer + Section.render rejects nested parsererror, clears section.contents/document/output, and never serializes or caches.
  const book = ePub(buildHostileEpubArchive());
  await book.opened;
  const sectionCache: StylesheetCache = new Map();
  const sanitizedDocuments = new WeakSet<Document>();
  const reportedErrors: string[] = [];
  registerEpubSpineSanitizer(book as never, sectionCache, {
    sanitizedDocuments,
    onError: (err) => reportedErrors.push(err.message),
  });

  const archiveGetTextSpy = vi.spyOn(
    (book as unknown as { archive: { getText: (path: string) => Promise<string> } }).archive,
    'getText',
  );
  const serializeSpy = vi.spyOn(XMLSerializer.prototype, 'serializeToString');
  const section = book.spine.get(0) as unknown as {
    document?: Document | undefined;
    contents?: Element | undefined;
    output?: string | undefined;
    load: (request: (url: string) => Promise<Document>) => Promise<unknown>;
    render: (request: (url: string) => Promise<Document>) => Promise<string>;
  };

  let nestedDoc!: Document;
  const failingRequest = vi.fn(async () => {
    nestedDoc = buildBlinkNestedParserErrorDoc();
    return nestedDoc;
  });

  await expect(section.render(failingRequest)).rejects.toThrow(/XML parser error/i);
  expect(failingRequest).toHaveBeenCalledTimes(1);
  expect(serializeSpy).not.toHaveBeenCalled();
  expect(archiveGetTextSpy).not.toHaveBeenCalled();
  expect(sectionCache.size).toBe(0);
  expect(sanitizedDocuments.has(nestedDoc)).toBe(false);
  expect(section.document).toBeUndefined();
  expect(section.contents).toBeUndefined();
  expect(section.output).toBeUndefined();
  expect(reportedErrors.some((msg) => /XML parser error/i.test(msg))).toBe(true);

  // Subsequent section.load / section.render must NOT short-circuit on stale section.contents.
  await expect(section.load(failingRequest)).rejects.toThrow(/XML parser error/i);
  expect(failingRequest).toHaveBeenCalledTimes(2);
  expect(section.contents).toBeUndefined();
  book.destroy();

  // 3. ReaderSession.open fails closed (even when cfi, serverXPath, and serverPercentage fallbacks are supplied) on a Blink/WebKit nested parsererror chapter.
  tracker.createdUrls.length = 0;
  tracker.revokedUrls.length = 0;
  const viewport = document.createElement('div');
  Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 640 });
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 480 });
  document.body.appendChild(viewport);

  const assignedSrcdocs: string[] = [];
  const srcdocDescriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'srcdoc');
  if (srcdocDescriptor?.set) {
    vi.spyOn(HTMLIFrameElement.prototype, 'srcdoc', 'set').mockImplementation(function (
      this: HTMLIFrameElement,
      value: string,
    ) {
      assignedSrcdocs.push(value);
      srcdocDescriptor.set!.call(this, value);
    });
  }

  const originalParseFromString = DOMParser.prototype.parseFromString;
  vi.spyOn(DOMParser.prototype, 'parseFromString').mockImplementation(function (
    this: DOMParser,
    source: string,
    mimeType: DOMParserSupportedType,
  ) {
    if (mimeType === 'application/xhtml+xml' && source.includes('TRUNCATED_BLINK_CHAPTER')) {
      return buildBlinkNestedParserErrorDoc();
    }
    return originalParseFromString.call(this, source, mimeType);
  });

  const malformedChapterArchive = buildEpubArchive([
    ['mimetype', 'application/epub+zip'],
    [
      'META-INF/container.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
    ],
    [
      'OEBPS/content.opf',
      `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:uuid:parsererror-test</dc:identifier>
    <dc:title>Parsererror Test</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="ch1" href="Text/chapter-1.xhtml" media-type="application/xhtml+xml"/>
    <item id="css" href="Text/styles/book.css" media-type="text/css"/>
  </manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`,
    ],
    ['OEBPS/Text/styles/book.css', 'p { font-style: italic; }'],
    [
      'OEBPS/Text/chapter-1.xhtml',
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="styles/book.css"/></head><body><p>TRUNCATED_BLINK_CHAPTER</p></body></html>',
    ],
  ]);

  const session = new ReaderSession(malformedChapterArchive);
  try {
    await expect(
      session.open(
        viewport,
        'epubcfi(/6/2!/4/2:0)',
        '//body/DocFragment[1]/body/p[1]',
        0.5,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      ),
    ).rejects.toThrow(/XML parser error/i);
    expect(assignedSrcdocs).toEqual([]);
    expect(outboundRequests).toEqual([]);
    for (const url of tracker.createdUrls) {
      expect(tracker.revokedUrls).toContain(url);
    }
  } finally {
    session.destroy();
    viewport.remove();
    tracker.restore();
  }
});

it('neutralizes XHTML-to-srcdoc namespace, foreign-content breakout, and reparse differentials', async () => {
  // 1. Missing default xmlns on <html>, custom XML namespaces, SVG/MathML HTML breakouts, and split </style> across @import boundaries.
  const cache: StylesheetCache = new Map();
  const resolver = vi.fn(async (href: string) => {
    if (href.endsWith('imported.css')) {
      return '.imported-rule { font-style: italic; }';
    }
    return null;
  });

  const differentialXhtml = `<html>
    <head>
      <title></title>
      <style><![CDATA[
        .before { content: "<"; }
        @import "styles/imported.css";
        .after { content: "</style><script id='style-breakout'>window.__pwned = true;</script>"; }
      ]]></style>
    </head>
    <body>
      <div id="no-xmlns-empty"></div>
      <p id="no-xmlns-sibling">Visible after empty div</p>
      <img id="no-xmlns-remote" src="https://attacker.example/no-xmlns.png" />
      <section xmlns="urn:ebook:custom-ns" id="custom-ns-section">
        <div id="custom-empty"></div>
        <p id="custom-sibling">Sibling inside custom namespace</p>
        <script id="custom-ns-script">window.__customNs = true;</script>
      </section>
      <svg id="chapter-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">
        <g id="svg-group">
          <p xmlns="http://www.w3.org/1999/xhtml" id="svg-html-breakout">Breakout</p>
          <source xmlns="http://www.w3.org/1999/xhtml" src="https://attacker.example/svg-breakout.mp3" />
          <rect id="svg-rect-after" width="10" height="10" />
        </g>
      </svg>
      <math id="chapter-math" xmlns="http://www.w3.org/1998/Math/MathML">
        <annotation-xml encoding="text/html">
          <style>@import "https://attacker.example/math.css";</style>
          <img id="math-breakout-img" src="x" onerror="alert(1)" />
        </annotation-xml>
        <mi id="math-symbol">x</mi>
      </math>
    </body>
  </html>`;

  const xhtmlDoc = new DOMParser().parseFromString(differentialXhtml, 'application/xhtml+xml');
  await sanitizeEpubDocument(xhtmlDoc, cache, resolver);

  const serialized = new XMLSerializer().serializeToString(xhtmlDoc);
  const reparsedHtml = new DOMParser().parseFromString(serialized, 'text/html');

  expect(reparsedHtml.querySelectorAll('script')).toHaveLength(0);
  expect(reparsedHtml.querySelector('#no-xmlns-remote')?.getAttribute('src')).toBeNull();
  expect(reparsedHtml.querySelector('#svg-html-breakout')).toBeNull();
  expect(reparsedHtml.querySelector('annotation-xml')).toBeNull();
  expect(reparsedHtml.querySelector('#math-breakout-img')).toBeNull();

  // Empty divs in null/custom XML namespaces must not serialize as <div/> and swallow following siblings under text/html.
  const emptyDiv = reparsedHtml.querySelector('#no-xmlns-empty')!;
  const afterDiv = reparsedHtml.querySelector('#no-xmlns-sibling')!;
  expect(emptyDiv).not.toBeNull();
  expect(afterDiv).not.toBeNull();
  expect(emptyDiv.contains(afterDiv)).toBe(false);
  expect(afterDiv.textContent).toBe('Visible after empty div');

  const customEmpty = reparsedHtml.querySelector('#custom-empty')!;
  const customSibling = reparsedHtml.querySelector('#custom-sibling')!;
  expect(customEmpty).not.toBeNull();
  expect(customSibling).not.toBeNull();
  expect(customEmpty.contains(customSibling)).toBe(false);

  // SVG and MathML legitimate children stay inside foreign content after text/html reparsing.
  const svgRoot = reparsedHtml.querySelector('#chapter-svg')!;
  const svgRect = reparsedHtml.querySelector('#svg-rect-after')!;
  expect(svgRoot.contains(svgRect)).toBe(true);
  expect(
    reparsedHtml
      .querySelector('#chapter-math')
      ?.contains(reparsedHtml.querySelector('#math-symbol')),
  ).toBe(true);
  expect(reparsedHtml.querySelector('style')?.textContent).toContain('.imported-rule');

  // 2. Simulated serializer differential tampering fails closed in assertSafeHtmlReparse without marking sanitizedDocuments or retaining content.
  const originalSerialize = XMLSerializer.prototype.serializeToString;
  vi.spyOn(XMLSerializer.prototype, 'serializeToString').mockImplementation(function (
    this: XMLSerializer,
    root: Node,
  ) {
    const raw = originalSerialize.call(this, root);
    if (raw.includes('TRIGGER_REPARSE_MISMATCH')) {
      return raw.replace(
        'TRIGGER_REPARSE_MISMATCH',
        'TRIGGER_REPARSE_MISMATCH<script id="tampered">alert(1)</script>',
      );
    }
    return raw;
  });

  const book = ePub(buildHostileEpubArchive());
  await book.opened;
  const sanitizedDocuments = new WeakSet<Document>();
  registerEpubSpineSanitizer(book as never, new Map(), { sanitizedDocuments });
  const section = book.spine.get(0) as unknown as {
    document?: Document | undefined;
    contents?: Element | undefined;
    output?: string | undefined;
    render: (request: (url: string) => Promise<Document>) => Promise<string>;
  };

  let mismatchDoc!: Document;
  await expect(
    section.render(async () => {
      mismatchDoc = new DOMParser().parseFromString(
        '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>TRIGGER_REPARSE_MISMATCH</p></body></html>',
        'application/xhtml+xml',
      );
      return mismatchDoc;
    }),
  ).rejects.toThrow(/survived XHTML-to-HTML reparse/i);

  expect(sanitizedDocuments.has(mismatchDoc)).toBe(false);
  expect(mismatchDoc.body.innerHTML).toBe('');
  expect(section.document).toBeUndefined();
  expect(section.contents).toBeUndefined();
  expect(section.output).toBeUndefined();
  book.destroy();
});

it('enforces CSS input and token limits across all paths with zero partial rules and zero cache entries', async () => {
  const tracker = installObjectUrlTracker();
  try {
    // 1. Plain CSS fast path (no @, (, <, \, or /*), with and without !important, enforces MAX_CSS_INPUT_LENGTH.
    const plainChunk = '.p{margin:0}';
    const oversizedPlain = plainChunk.repeat(
      Math.ceil((MAX_CSS_INPUT_LENGTH + 32) / plainChunk.length),
    );
    expect(oversizedPlain.length).toBeGreaterThan(MAX_CSS_INPUT_LENGTH);
    expect(oversizedPlain).not.toMatch(/[@(<\\]|\/\*/);
    expect(sanitizeCss(oversizedPlain)).toBe('');

    const oversizedImportantColor =
      '.c{color:#111 !important}' +
      plainChunk.repeat(Math.ceil((MAX_CSS_INPUT_LENGTH + 32) / plainChunk.length));
    expect(oversizedImportantColor.length).toBeGreaterThan(MAX_CSS_INPUT_LENGTH);
    expect(oversizedImportantColor).not.toMatch(/[@(<\\]|\/\*/);
    expect(sanitizeCss(oversizedImportantColor)).toBe('');

    // Pre-comment-strip / pre-tokenize path also enforces MAX_CSS_INPUT_LENGTH before scanning.
    const oversizedWithComments =
      '/* comment */ @media screen { ' +
      plainChunk.repeat(Math.ceil((MAX_CSS_INPUT_LENGTH + 32) / plainChunk.length)) +
      ' }';
    expect(sanitizeCss(oversizedWithComments)).toBe('');

    // Just-under-limit plain CSS still succeeds cleanly.
    const withinLimitPlain = '.ok { margin: 0; font-style: italic; }';
    expect(sanitizeCss(withinLimitPlain)).toBe(withinLimitPlain);

    // 2. Token budget bound (compact input < MAX_CSS_INPUT_LENGTH bytes, > MAX_CSS_TOKEN_BUDGET tokens) fails closed on both tokenizeCss and stripImportantColorDeclarations.
    const tokenFloodCount = MAX_CSS_TOKEN_BUDGET + 25;
    const compactTokenFlood = 'url(safe.png)' + ';'.repeat(tokenFloodCount);
    expect(compactTokenFlood.length).toBeLessThan(MAX_CSS_INPUT_LENGTH);
    expect(sanitizeCss(compactTokenFlood, 'https://epub.local/OEBPS/Text/ch1.xhtml')).toBe('');

    const compactImportantFlood = 'a{color:red!important}' + ';'.repeat(tokenFloodCount);
    expect(compactImportantFlood.length).toBeLessThan(MAX_CSS_INPUT_LENGTH);
    expect(sanitizeCss(compactImportantFlood)).toBe('');

    // 3. Direct sanitizeCss data: and relative @import depth & count bounds.
    const buildNestedDataImportCss = (hops: number): string => {
      let current = `.data-leaf { z-index: ${hops}; }`;
      for (let level = hops - 1; level >= 0; level -= 1) {
        current = `.data-before-${level} { margin: ${level}px; }\n@import "data:text/css,${encodeURIComponent(current)}";\n.data-after-${level} { padding: ${level}px; }`;
      }
      return current;
    };
    const exactDepthDataCss = buildNestedDataImportCss(MAX_STYLESHEET_IMPORT_DEPTH);
    const exactDepthSanitized = sanitizeCss(
      exactDepthDataCss,
      'https://epub.local/OEBPS/Text/ch1.xhtml',
    );
    expect(exactDepthSanitized).toContain('.data-before-0');
    expect(exactDepthSanitized).toContain(
      `.data-leaf { z-index: ${MAX_STYLESHEET_IMPORT_DEPTH}; }`,
    );

    const overDepthDataCss = buildNestedDataImportCss(MAX_STYLESHEET_IMPORT_DEPTH + 1);
    expect(sanitizeCss(overDepthDataCss, 'https://epub.local/OEBPS/Text/ch1.xhtml')).toBe('');

    const exactCountDataCss = [
      '.count-before { margin: 1px; }',
      ...Array.from(
        { length: MAX_STYLESHEET_IMPORT_COUNT },
        (_, idx) =>
          `@import "data:text/css,${encodeURIComponent(`.count-item-${idx} { padding: 1px; }`)}";`,
      ),
      '.count-after { margin: 2px; }',
    ].join('\n');
    const exactCountSanitized = sanitizeCss(
      exactCountDataCss,
      'https://epub.local/OEBPS/Text/ch1.xhtml',
    );
    expect(exactCountSanitized).toContain('.count-before');
    expect(exactCountSanitized).toContain(
      `.count-item-${MAX_STYLESHEET_IMPORT_COUNT - 1} { padding: 1px; }`,
    );
    expect(exactCountSanitized).toContain('.count-after');

    const overCountDataCss = [
      '.count-before { margin: 1px; }',
      ...Array.from(
        { length: MAX_STYLESHEET_IMPORT_COUNT + 1 },
        (_, idx) =>
          `@import "data:text/css,${encodeURIComponent(`.count-item-${idx} { padding: 1px; }`)}";`,
      ),
      '.count-after { margin: 2px; }',
    ].join('\n');
    expect(sanitizeCss(overCountDataCss, 'https://epub.local/OEBPS/Text/ch1.xhtml')).toBe('');

    const overCountRelativeCss = [
      '.rel-before { margin: 1px; }',
      ...Array.from(
        { length: MAX_STYLESHEET_IMPORT_COUNT + 1 },
        (_, idx) => `@import "part-${idx}.css";`,
      ),
      '.rel-after { margin: 2px; }',
    ].join('\n');
    expect(sanitizeCss(overCountRelativeCss, 'https://epub.local/OEBPS/Text/ch1.xhtml')).toBe('');

    // 4. Nested @import limit failures (function depth, nested input size, cumulative @import input size, data:text/css import depth & count, and local @import depth & count) reject the ENTIRE root stylesheet with zero partial rules and zero cache entries.
    let deepExpr = '1px';
    for (let idx = 0; idx < MAX_CSS_FUNCTION_DEPTH + 4; idx += 1) {
      deepExpr = `calc(${deepExpr})`;
    }
    const overDepthChildCss = `.nested-bad { width: ${deepExpr}; }`;
    const halfBudgetCss = '.chunk{margin:0}'.repeat(
      Math.ceil((Math.floor(MAX_CSS_INPUT_LENGTH * 0.6) + 16) / '.chunk{margin:0}'.length),
    );

    const localOrigin = window.location.origin;
    const localImportDepthSheets: Record<string, string> = {};
    for (let idx = 0; idx <= MAX_STYLESHEET_IMPORT_DEPTH + 1; idx += 1) {
      const nextImport =
        idx <= MAX_STYLESHEET_IMPORT_DEPTH ? `\n@import "local-imp-d${idx + 1}.css";\n` : '\n';
      localImportDepthSheets[`${localOrigin}/OEBPS/Text/styles/local-imp-d${idx}.css`] =
        `.local-depth-before-${idx} { opacity: 1; }${nextImport}.local-depth-after-${idx} { opacity: 1; }`;
    }
    const localImportCountSheets: Record<string, string> = {
      [`${localOrigin}/OEBPS/Text/styles/local-imp-count-root.css`]: [
        '.local-count-before { font-weight: 700; }',
        ...Array.from(
          { length: MAX_STYLESHEET_IMPORT_COUNT + 1 },
          (_, idx) => `@import "local-imp-c${idx}.css";`,
        ),
        '.local-count-after { font-style: italic; }',
      ].join('\n'),
    };
    for (let idx = 0; idx <= MAX_STYLESHEET_IMPORT_COUNT; idx += 1) {
      localImportCountSheets[`${localOrigin}/OEBPS/Text/styles/local-imp-c${idx}.css`] =
        `.local-count-item-${idx} { padding: 2px; }`;
    }

    const stylesheets: Record<string, string> = {
      [`${localOrigin}/OEBPS/Text/styles/parent-depth.css`]:
        '.before-parent { font-weight: 700; }\n@import "nested-over-depth.css";\n.after-parent { font-style: italic; }',
      [`${localOrigin}/OEBPS/Text/styles/nested-over-depth.css`]: overDepthChildCss,
      [`${localOrigin}/OEBPS/Text/styles/parent-size.css`]:
        '.before-size { letter-spacing: 0.02em; }\n@import "nested-over-size.css";\n.after-size { line-height: 1.5; }',
      [`${localOrigin}/OEBPS/Text/styles/nested-over-size.css`]: oversizedPlain,
      [`${localOrigin}/OEBPS/Text/styles/parent-cumulative.css`]:
        '.before-cum { text-indent: 1em; }\n@import "half-a.css";\n@import "half-b.css";\n.after-cum { margin-top: 1em; }',
      [`${localOrigin}/OEBPS/Text/styles/half-a.css`]: halfBudgetCss,
      [`${localOrigin}/OEBPS/Text/styles/half-b.css`]: halfBudgetCss,
      [`${localOrigin}/OEBPS/Text/styles/parent-data.css`]: `.before-data { font-variant: small-caps; }\n@import "data:text/css,${encodeURIComponent(overDepthChildCss)}";\n.after-data { font-weight: 600; }`,
      [`${localOrigin}/OEBPS/Text/styles/parent-data-import-depth.css`]: `.before-data-depth { font-variant: small-caps; }\n@import "data:text/css,${encodeURIComponent(buildNestedDataImportCss(MAX_STYLESHEET_IMPORT_DEPTH))}";\n.after-data-depth { font-weight: 600; }`,
      [`${localOrigin}/OEBPS/Text/styles/parent-data-import-count.css`]: `.before-data-count { font-variant: small-caps; }\n${overCountDataCss}\n.after-data-count { font-weight: 600; }`,
      ...localImportDepthSheets,
      ...localImportCountSheets,
    };

    const fetchCounts = new Map<string, number>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const target =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        fetchCounts.set(target, (fetchCounts.get(target) ?? 0) + 1);
        const body = stylesheets[target];
        if (body !== undefined) {
          return new Response(body, { status: 200, headers: { 'content-type': 'text/css' } });
        }
        return new Response('', { status: 404 });
      }),
    );

    for (const sheetHref of [
      'styles/parent-depth.css',
      'styles/parent-size.css',
      'styles/parent-cumulative.css',
      'styles/parent-data.css',
      'styles/parent-data-import-depth.css',
      'styles/parent-data-import-count.css',
      'styles/local-imp-d0.css',
      'styles/local-imp-count-root.css',
      `data:text/css,${encodeURIComponent(overDepthDataCss)}`,
      `data:text/css,${encodeURIComponent(overCountDataCss)}`,
    ]) {
      const cache: StylesheetCache = new Map();
      const doc = new DOMParser().parseFromString(
        `<!DOCTYPE html>
        <html xmlns="http://www.w3.org/1999/xhtml">
          <head>
            <base href="${localOrigin}/OEBPS/Text/chapter-1.xhtml" />
            <link rel="stylesheet" href="${sheetHref}" />
            <style>.inline-before { padding: 4px; } @import "${sheetHref}"; .inline-after { margin: 4px; }</style>
          </head>
          <body><p>Body text</p></body>
        </html>`,
        'application/xhtml+xml',
      );
      await sanitizeEpubDocument(doc, cache);

      expect(doc.querySelectorAll('link[rel="stylesheet"]')).toHaveLength(0);
      expect(doc.querySelectorAll('style')).toHaveLength(0);
      const serialized = new XMLSerializer().serializeToString(doc);
      expect(serialized).not.toContain('before-parent');
      expect(serialized).not.toContain('after-parent');
      expect(serialized).not.toContain('before-size');
      expect(serialized).not.toContain('after-size');
      expect(serialized).not.toContain('before-cum');
      expect(serialized).not.toContain('after-cum');
      expect(serialized).not.toContain('before-data');
      expect(serialized).not.toContain('after-data');
      expect(serialized).not.toContain('local-depth-before');
      expect(serialized).not.toContain('local-depth-after');
      expect(serialized).not.toContain('local-count-before');
      expect(serialized).not.toContain('local-count-item');
      expect(serialized).not.toContain('local-count-after');
      expect(serialized).not.toContain('data-before-0');
      expect(serialized).not.toContain('count-before');
      expect(serialized).not.toContain('inline-before');
      expect(serialized).not.toContain('inline-after');
      expect(cache.size).toBe(0);
    }

    // Inline <style> directly exceeding MAX_STYLESHEET_IMPORT_COUNT leaf local imports must also leave zero rules and zero cache entries.
    {
      const inlineCountCache: StylesheetCache = new Map();
      const inlineOverCountCss = [
        '.inline-direct-before { margin: 3px; }',
        ...Array.from(
          { length: MAX_STYLESHEET_IMPORT_COUNT + 1 },
          (_, idx) => `@import "styles/local-imp-c${idx}.css";`,
        ),
        '.inline-direct-after { padding: 3px; }',
      ].join('\n');
      const inlineCountDoc = new DOMParser().parseFromString(
        `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head><base href="${localOrigin}/OEBPS/Text/chapter-1.xhtml" /><style>${inlineOverCountCss}</style></head><body><p>Inline count</p></body></html>`,
        'application/xhtml+xml',
      );
      await sanitizeEpubDocument(inlineCountDoc, inlineCountCache);
      expect(inlineCountDoc.querySelectorAll('style')).toHaveLength(0);
      expect(inlineCountCache.size).toBe(0);
    }

    // Re-running with the same cache must re-fetch rather than serving a cached empty string.
    const sharedCache: StylesheetCache = new Map();
    const makeDepthDoc = () =>
      new DOMParser().parseFromString(
        `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head><base href="${localOrigin}/OEBPS/Text/chapter-1.xhtml" /><link rel="stylesheet" href="styles/local-imp-d0.css" /></head><body><p>Retry</p></body></html>`,
        'application/xhtml+xml',
      );
    fetchCounts.clear();
    await sanitizeEpubDocument(makeDepthDoc(), sharedCache);
    expect(sharedCache.size).toBe(0);
    expect(fetchCounts.get(`${localOrigin}/OEBPS/Text/styles/local-imp-d0.css`)).toBe(1);
    expect(
      fetchCounts.get(
        `${localOrigin}/OEBPS/Text/styles/local-imp-d${MAX_STYLESHEET_IMPORT_DEPTH}.css`,
      ),
    ).toBe(1);
    expect(
      fetchCounts.get(
        `${localOrigin}/OEBPS/Text/styles/local-imp-d${MAX_STYLESHEET_IMPORT_DEPTH + 1}.css`,
      ) ?? 0,
    ).toBe(0);

    await sanitizeEpubDocument(makeDepthDoc(), sharedCache);
    expect(sharedCache.size).toBe(0);
    expect(fetchCounts.get(`${localOrigin}/OEBPS/Text/styles/local-imp-d0.css`)).toBe(2);
    expect(
      fetchCounts.get(
        `${localOrigin}/OEBPS/Text/styles/local-imp-d${MAX_STYLESHEET_IMPORT_DEPTH}.css`,
      ),
    ).toBe(2);

    // 5. Archived EPUB resources.createCssFile, resources.replaceCss, and Section.render reject archived and data: @import depth & count overflows with zero partial CSS, zero cache entries, and zero minted blob:/data: URLs.
    const archiveDepthEntries: Array<[string, string]> = Array.from(
      { length: MAX_STYLESHEET_IMPORT_DEPTH + 2 },
      (_, idx) => {
        const nextImport =
          idx <= MAX_STYLESHEET_IMPORT_DEPTH ? `\n@import "arch-d${idx + 1}.css";\n` : '\n';
        return [
          `OEBPS/Text/styles/arch-d${idx}.css`,
          `.arch-depth-before-${idx} { font-weight: 700; }${nextImport}.arch-depth-after-${idx} { font-style: italic; }`,
        ];
      },
    );
    const archiveCountChildEntries: Array<[string, string]> = Array.from(
      { length: MAX_STYLESHEET_IMPORT_COUNT + 1 },
      (_, idx) => [
        `OEBPS/Text/styles/arch-c${idx}.css`,
        `.arch-count-item-${idx} { letter-spacing: 1px; }`,
      ],
    );
    const archiveCountRootCss = [
      '.arch-count-before { font-weight: 700; }',
      ...Array.from(
        { length: MAX_STYLESHEET_IMPORT_COUNT + 1 },
        (_, idx) => `@import "arch-c${idx}.css";`,
      ),
      '.arch-count-after { font-style: italic; }',
    ].join('\n');
    const archiveDataDepthRootCss = `.arch-data-before { font-weight: 700; }\n@import "data:text/css,${encodeURIComponent(buildNestedDataImportCss(MAX_STYLESHEET_IMPORT_DEPTH))}";\n.arch-data-after { font-style: italic; }`;
    const archiveMixedCountRootCss = [
      '.arch-mixed-before { font-weight: 700; }',
      ...Array.from({ length: 10 }, (_, idx) => `@import "arch-c${idx}.css";`),
      ...Array.from(
        { length: MAX_STYLESHEET_IMPORT_COUNT - 9 },
        (_, idx) =>
          `@import "data:text/css,${encodeURIComponent(`.arch-mixed-data-${idx} { margin: 1px; }`)}";`,
      ),
      '.arch-mixed-after { font-style: italic; }',
    ].join('\n');

    const extraArchiveCssEntries: Array<[string, string]> = [
      ...archiveDepthEntries,
      ['OEBPS/Text/styles/arch-count-root.css', archiveCountRootCss],
      ...archiveCountChildEntries,
      ['OEBPS/Text/styles/arch-data-depth.css', archiveDataDepthRootCss],
      ['OEBPS/Text/styles/arch-mixed-count.css', archiveMixedCountRootCss],
    ];
    const extraArchiveManifest = [
      'Text/styles/arch-d0.css',
      'Text/styles/arch-count-root.css',
      'Text/styles/arch-data-depth.css',
      'Text/styles/arch-mixed-count.css',
    ]
      .map((href, idx) => `    <item id="extra-${idx}" href="${href}" media-type="text/css"/>`)
      .join('\n');

    const limitArchive = buildEpubArchive([
      ['mimetype', 'application/epub+zip'],
      [
        'META-INF/container.xml',
        `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
      ],
      [
        'OEBPS/content.opf',
        `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:uuid:css-limit-test</dc:identifier>
    <dc:title>CSS Limit Test</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="ch1" href="Text/chapter-1.xhtml" media-type="application/xhtml+xml"/>
    <item id="parentcss" href="Text/styles/parent.css" media-type="text/css"/>
    <item id="childcss" href="Text/styles/nested-over-depth.css" media-type="text/css"/>
${extraArchiveManifest}
  </manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`,
      ],
      [
        'OEBPS/Text/styles/parent.css',
        '.archive-before { font-weight: 700; }\n@import "nested-over-depth.css";\n.archive-after { font-style: italic; }',
      ],
      ['OEBPS/Text/styles/nested-over-depth.css', overDepthChildCss],
      ...extraArchiveCssEntries,
      [
        'OEBPS/Text/chapter-1.xhtml',
        `<html xmlns="http://www.w3.org/1999/xhtml"><head>
          <link rel="stylesheet" href="styles/parent.css"/>
          <link rel="stylesheet" href="styles/arch-d0.css"/>
          <link rel="stylesheet" href="styles/arch-count-root.css"/>
          <link rel="stylesheet" href="styles/arch-data-depth.css"/>
          <link rel="stylesheet" href="styles/arch-mixed-count.css"/>
          <style>.arch-inline-before { padding: 4px; } @import "styles/arch-d0.css"; .arch-inline-after { margin: 4px; }</style>
        </head><body><p>Chapter text</p></body></html>`,
      ],
    ]);

    const session = new ReaderSession(limitArchive);
    try {
      const internal = session as unknown as {
        stylesheetCache: StylesheetCache;
        book: {
          opened: Promise<unknown>;
          archive: { getText: (path: string) => Promise<string> };
          resources: {
            cssUrls: string[];
            urls: string[];
            replacementUrls: Array<string | undefined>;
            createCssFile: (href: string) => Promise<string | undefined>;
            replaceCss: () => Promise<unknown[]>;
          };
          spine: {
            get: (index: number) => {
              render: (request: (url: string) => Promise<Document>) => Promise<string>;
            };
          };
        };
      };
      await internal.book.opened;
      tracker.createdUrls.length = 0;

      const rootOverflowHrefs = [
        'Text/styles/parent.css',
        'Text/styles/arch-d0.css',
        'Text/styles/arch-count-root.css',
        'Text/styles/arch-data-depth.css',
        'Text/styles/arch-mixed-count.css',
      ];
      for (const href of rootOverflowHrefs) {
        const createdCssUrl = await internal.book.resources.createCssFile(href);
        expect(createdCssUrl).toBeUndefined();
        expect(internal.stylesheetCache.size).toBe(0);
        expect(tracker.createdUrls).toEqual([]);
      }

      internal.book.resources.cssUrls = [...rootOverflowHrefs];
      internal.book.resources.urls = [...rootOverflowHrefs];
      internal.book.resources.replacementUrls = rootOverflowHrefs.map(
        (_, idx) => `blob:https://stale.example/should-be-cleared-${idx}`,
      );
      await internal.book.resources.replaceCss();
      expect(internal.book.resources.replacementUrls).toEqual(rootOverflowHrefs.map(() => ''));
      expect(internal.stylesheetCache.size).toBe(0);
      expect(tracker.createdUrls).toEqual([]);

      const rendered = await internal.book.spine.get(0).render(async (path: string) => {
        const xml = await internal.book.archive.getText(path);
        return new DOMParser().parseFromString(xml, 'application/xhtml+xml');
      });
      expect(rendered).not.toContain('archive-before');
      expect(rendered).not.toContain('archive-after');
      expect(rendered).not.toContain('arch-depth-before');
      expect(rendered).not.toContain('arch-depth-after');
      expect(rendered).not.toContain('arch-count-before');
      expect(rendered).not.toContain('arch-count-item');
      expect(rendered).not.toContain('arch-count-after');
      expect(rendered).not.toContain('arch-data-before');
      expect(rendered).not.toContain('arch-data-after');
      expect(rendered).not.toContain('arch-mixed-before');
      expect(rendered).not.toContain('arch-mixed-data');
      expect(rendered).not.toContain('arch-mixed-after');
      expect(rendered).not.toContain('arch-inline-before');
      expect(rendered).not.toContain('arch-inline-after');
      expect(internal.stylesheetCache.size).toBe(0);
    } finally {
      session.destroy();
    }
  } finally {
    tracker.restore();
  }
});

it('keeps the spine sanitizer completion guard active across abort and destroy between load and serialization', async () => {
  const tracker = installObjectUrlTracker();
  const outboundRequests: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const target =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      outboundRequests.push(target);
      throw new Error(`Unexpected network fetch during abort test: ${target}`);
    }),
  );

  try {
    // 1. Abort flipped AFTER section.load resolves and BEFORE section.render is invoked.
    {
      const book = ePub(buildHostileEpubArchive());
      await book.opened;
      let aborted = false;
      const sanitizedDocuments = new WeakSet<Document>();
      registerEpubSpineSanitizer(book as never, new Map(), {
        isAborted: () => aborted,
        sanitizedDocuments,
      });

      const archive = (
        book as unknown as { archive: { getText: (path: string) => Promise<string> } }
      ).archive;
      const request = async (path: string) =>
        new DOMParser().parseFromString(await archive.getText(path), 'application/xhtml+xml');

      const section = book.spine.get(0) as unknown as {
        document?: Document | undefined;
        contents?: Element | undefined;
        output?: string | undefined;
        load: (req: (url: string) => Promise<Document>) => Promise<unknown>;
        render: (req: (url: string) => Promise<Document>) => Promise<string>;
      };

      await section.load(request);
      expect(section.document).toBeDefined();
      expect(sanitizedDocuments.has(section.document!)).toBe(true);

      aborted = true;
      const serializeSpy = vi.spyOn(XMLSerializer.prototype, 'serializeToString');
      serializeSpy.mockClear();

      await expect(section.render(request)).rejects.toThrow(/aborted/i);
      expect(serializeSpy).not.toHaveBeenCalled();
      expect(section.document).toBeUndefined();
      expect(section.contents).toBeUndefined();
      expect(section.output).toBeUndefined();
      serializeSpy.mockRestore();
      book.destroy();
    }

    // 2. In-flight section.render where abort flips right as section.load resolves (before Section.render serializes) AND during hooks.serialize.
    {
      const book = ePub(buildHostileEpubArchive());
      await book.opened;
      let aborted = false;
      registerEpubSpineSanitizer(book as never, new Map(), {
        isAborted: () => aborted,
      });

      const archive = (
        book as unknown as { archive: { getText: (path: string) => Promise<string> } }
      ).archive;
      const request = async (path: string) =>
        new DOMParser().parseFromString(await archive.getText(path), 'application/xhtml+xml');

      const section = book.spine.get(0) as unknown as {
        document?: Document | undefined;
        contents?: Element | undefined;
        output?: string | undefined;
        hooks: { serialize: { register: (fn: () => void) => void } };
        load: (req: (url: string) => Promise<Document>) => Promise<unknown>;
        render: (req: (url: string) => Promise<Document>) => Promise<string>;
      };

      // Flip aborted in the exact async boundary right after section.load resolves, before Section.render runs XMLSerializer.
      const guardedLoad = section.load;
      const serializeSpy = vi.spyOn(XMLSerializer.prototype, 'serializeToString');
      section.load = async function (req) {
        const result = await guardedLoad.call(this, req);
        serializeSpy.mockClear();
        aborted = true;
        return result;
      };

      await expect(section.render(request)).rejects.toThrow(/aborted/i);
      expect(serializeSpy).not.toHaveBeenCalled();
      expect(section.document).toBeUndefined();
      expect(section.contents).toBeUndefined();
      expect(section.output).toBeUndefined();
      serializeSpy.mockRestore();

      // Also verify abort flipping inside hooks.serialize rejects before render resolves and clears section.output.
      aborted = false;
      section.load = guardedLoad;
      const section2 = book.spine.get(1) as unknown as typeof section;
      section2.hooks.serialize.register(() => {
        aborted = true;
      });
      await expect(section2.render(request)).rejects.toThrow(/aborted/i);
      expect(section2.document).toBeUndefined();
      expect(section2.contents).toBeUndefined();
      expect(section2.output).toBeUndefined();
      book.destroy();
    }

    // 3. ReaderSession.destroy() fired between section.load resolving and Section.render serializing during session.open().
    const viewport = document.createElement('div');
    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 640 });
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 480 });
    document.body.appendChild(viewport);

    const assignedSrcdocs: string[] = [];
    const srcdocDescriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'srcdoc');
    if (srcdocDescriptor?.set) {
      vi.spyOn(HTMLIFrameElement.prototype, 'srcdoc', 'set').mockImplementation(function (
        this: HTMLIFrameElement,
        value: string,
      ) {
        assignedSrcdocs.push(value);
        srcdocDescriptor.set!.call(this, value);
      });
    }

    const session = new ReaderSession(buildHostileEpubArchive());
    try {
      const internalBook = (
        session as unknown as {
          book: {
            opened: Promise<unknown>;
            spine: {
              spineItems: Array<{
                document?: Document | undefined;
                contents?: Element | undefined;
                output?: string | undefined;
                load: (req: (url: string) => Promise<Document>) => Promise<unknown>;
                render: (req: (url: string) => Promise<Document>) => Promise<string>;
              }>;
            };
          };
        }
      ).book;

      const serializeSpy = vi.spyOn(XMLSerializer.prototype, 'serializeToString');
      let renderOutcome: PromiseSettledResult<string> | null = null;
      let capturedFirstSection: {
        document?: Document | undefined;
        contents?: Element | undefined;
        output?: string | undefined;
        load: (req: (url: string) => Promise<Document>) => Promise<unknown>;
        render: (req: (url: string) => Promise<Document>) => Promise<string>;
      } | null = null;
      tracker.createdUrls.length = 0;
      tracker.revokedUrls.length = 0;

      void internalBook.opened.then(() => {
        const firstSection = internalBook.spine.spineItems[0]!;
        capturedFirstSection = firstSection;
        const currentLoad = firstSection.load;
        firstSection.load = async function (req) {
          const loaded = await currentLoad.call(this, req);
          serializeSpy.mockClear();
          session.destroy();
          return loaded;
        };
        const currentRender = firstSection.render;
        firstSection.render = function (req) {
          const promise = currentRender.call(this, req);
          void promise.then(
            (value) => {
              renderOutcome = { status: 'fulfilled', value };
            },
            (reason: unknown) => {
              renderOutcome = { status: 'rejected', reason };
            },
          );
          return promise;
        };
      });

      await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
      await new Promise((resolve) => setTimeout(resolve, 25));

      const settledOutcome = renderOutcome as PromiseSettledResult<string> | null;
      expect(settledOutcome).not.toBeNull();
      if (!settledOutcome || settledOutcome.status !== 'rejected') {
        throw new Error('Expected in-flight section.render to reject on destroy.');
      }
      expect(String(settledOutcome.reason)).toMatch(/aborted/i);
      expect(serializeSpy).not.toHaveBeenCalled();
      expect(assignedSrcdocs).toEqual([]);
      expect(outboundRequests).toEqual([]);

      const firstSectionAfterDestroy = capturedFirstSection as {
        document?: Document | undefined;
        contents?: Element | undefined;
        output?: string | undefined;
        render: (req: (url: string) => Promise<Document>) => Promise<string>;
      } | null;
      expect(firstSectionAfterDestroy).not.toBeNull();
      expect(firstSectionAfterDestroy!.document).toBeUndefined();
      expect(firstSectionAfterDestroy!.contents).toBeUndefined();
      expect(firstSectionAfterDestroy!.output).toBeUndefined();
      await expect(
        firstSectionAfterDestroy!.render(async () =>
          new DOMParser().parseFromString(
            '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Late</p></body></html>',
            'application/xhtml+xml',
          ),
        ),
      ).rejects.toThrow(/aborted/i);

      for (const url of tracker.createdUrls) {
        expect(tracker.revokedUrls).toContain(url);
      }
    } finally {
      session.destroy();
      viewport.remove();
    }
  } finally {
    tracker.restore();
  }
});

function installBlobPayloadRegistry() {
  const blobs = new Map<string, Blob>();
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  const nativeCreateObjectURL = URL.createObjectURL.bind(URL);
  const nativeRevokeObjectURL = URL.revokeObjectURL.bind(URL);
  const createObjectUrl = (blob: Blob | MediaSource): string => {
    const url = nativeCreateObjectURL(blob as Blob);
    if (blob instanceof Blob) {
      blobs.set(url, blob);
    }
    createdUrls.push(url);
    return url;
  };
  const revokeObjectUrl = (url: string): void => {
    revokedUrls.push(url);
    nativeRevokeObjectURL(url);
  };
  Object.defineProperty(window.URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: createObjectUrl,
  });
  Object.defineProperty(window.URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: revokeObjectUrl,
  });
  vi.spyOn(URL, 'createObjectURL').mockImplementation(createObjectUrl);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revokeObjectUrl);
  return {
    blobs,
    createdUrls,
    revokedUrls,
    restore: () => {
      Object.defineProperty(window.URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: nativeCreateObjectURL,
      });
      Object.defineProperty(window.URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: nativeRevokeObjectURL,
      });
    },
  };
}

it('rewrites DOM attributes and CSS tokens over the canonical asset index without resources.substitute, index shifting, or prose/CFI mutation', async () => {
  const registry = installBlobPayloadRegistry();
  const fetchSpy = vi.fn(async () => {
    throw new Error('Unexpected outbound fetch during canonical asset rewriting');
  });
  vi.stubGlobal('fetch', fetchSpy);

  const session = new ReaderSession(buildHostileEpubArchive());
  try {
    const internalBook = (
      session as unknown as {
        book: {
          opened: Promise<unknown>;
          replacements: () => Promise<void>;
          load: (path: string) => Promise<Document>;
          archive: {
            urlCache: Record<string, string>;
            createUrl: (path: string, options?: { base64?: boolean }) => Promise<string>;
            getBlob: (path: string, mimeType?: string) => Promise<Blob>;
            getText: (path: string) => Promise<string>;
          };
          resources: {
            urls: string[];
            cssUrls: string[];
            replacementUrls: Array<string | undefined>;
            substitute: (content: string, url?: string) => string;
          };
          spine: {
            get: (target: number | string) => {
              href: string;
              render: (req: unknown) => Promise<string>;
              find: (query: string) => Array<{ cfi: string; excerpt: string }>;
            };
          };
        };
      }
    ).book;

    await internalBook.opened;
    const substituteSpy = vi.spyOn(internalBook.resources, 'substitute');
    await internalBook.replacements();

    // Missing manifest item keeps empty slot instead of compacting replacementUrls.
    expect(internalBook.resources.replacementUrls).toHaveLength(internalBook.resources.urls.length);
    const missingIdx = internalBook.resources.urls.findIndex((u) =>
      u.includes('missing-plate.png'),
    );
    expect(missingIdx).toBeGreaterThanOrEqual(0);
    expect(internalBook.resources.replacementUrls[missingIdx]).toBe('');

    const plate1Idx = internalBook.resources.urls.findIndex((u) => /(?:^|\/)1\.png$/.test(u));
    const plate11Idx = internalBook.resources.urls.findIndex((u) => /(?:^|\/)11\.png$/.test(u));
    expect(plate1Idx).toBeGreaterThan(missingIdx);
    expect(plate11Idx).toBeGreaterThan(missingIdx);
    const plate1SlotUrl = internalBook.resources.replacementUrls[plate1Idx]!;
    const plate11SlotUrl = internalBook.resources.replacementUrls[plate11Idx]!;
    expect(plate1SlotUrl).toMatch(/^blob:/);
    expect(plate11SlotUrl).toMatch(/^blob:/);
    expect(plate1SlotUrl).not.toBe(plate11SlotUrl);
    expect(
      Buffer.from(await registry.blobs.get(plate1SlotUrl)!.arrayBuffer()).equals(
        PLATE_1_VARIANT_PNG,
      ),
    ).toBe(true);
    expect(
      Buffer.from(await registry.blobs.get(plate11SlotUrl)!.arrayBuffer()).equals(
        PLATE_11_VARIANT_PNG,
      ),
    ).toBe(true);

    // Archive lookup normalizes raw, ./, spaced, percent-encoded, and NFC/NFD Unicode keys to the same cached blob URL.
    const spacedRawUrl = await internalBook.archive.createUrl('/OEBPS/Images/hero plate.png');
    const spacedEncodedUrl = await internalBook.archive.createUrl(
      '/OEBPS/./Images/hero%20plate.png',
    );
    expect(spacedRawUrl).toMatch(/^blob:/);
    expect(spacedEncodedUrl).toBe(spacedRawUrl);

    const nfcSvgUrl = await internalBook.archive.createUrl('/OEBPS/Images/café-badge.svg');
    const nfdSvgUrl = await internalBook.archive.createUrl(
      '/OEBPS/Images/cafe\u0301-badge.svg'.normalize('NFD'),
    );
    const pctSvgUrl = await internalBook.archive.createUrl('/OEBPS/Images/caf%C3%A9-badge.svg');
    expect(nfcSvgUrl).toMatch(/^blob:/);
    expect(nfdSvgUrl).toBe(nfcSvgUrl);
    expect(pctSvgUrl).toBe(nfcSvgUrl);
    expect(registry.blobs.get(nfcSvgUrl)?.type).toBe('image/svg+xml');

    const nfdSvgText = await internalBook.archive.getText(
      '/OEBPS/Images/cafe\u0301-badge.svg'.normalize('NFD'),
    );
    expect(nfdSvgText).toContain('<circle cx="30" cy="30"');

    // Render Chapter 2 without ever running resources.substitute regex over XHTML.
    const sectionTwo = internalBook.spine.get(1);
    const renderedTwo = await sectionTwo.render(internalBook.load.bind(internalBook));
    expect(substituteSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    const docTwo = new DOMParser().parseFromString(renderedTwo, 'text/html');
    const coverUrl = docTwo.querySelector('#ch2-cover')?.getAttribute('src') ?? '';
    const backCoverUrl = docTwo.querySelector('#ch2-back-cover')?.getAttribute('src') ?? '';
    const plate1Url = docTwo.querySelector('#ch2-plate-1')?.getAttribute('src') ?? '';
    const plate11Url = docTwo.querySelector('#ch2-plate-11')?.getAttribute('src') ?? '';
    const spacedImgUrl = docTwo.querySelector('#ch2-spaced')?.getAttribute('src') ?? '';
    const spacedSrcset = docTwo.querySelector('#ch2-spaced')?.getAttribute('srcset') ?? '';
    const spacedImageSrcset =
      docTwo.querySelector('#ch2-spaced')?.getAttribute('imagesrcset') ?? '';
    const pictureSourceSrcset =
      docTwo.querySelector('#ch2-picture-source')?.getAttribute('srcset') ?? '';
    const pictureSourceImageSrcset =
      docTwo.querySelector('#ch2-picture-source')?.getAttribute('imagesrcset') ?? '';
    const posterUrl = docTwo.querySelector('#ch2-video-poster')?.getAttribute('poster') ?? '';
    const objectDataUrl = docTwo.querySelector('#ch2-data-attr')?.getAttribute('data') ?? '';
    const cellBgUrl = docTwo.querySelector('#ch2-cell-bg')?.getAttribute('background') ?? '';
    const svgRasterHref = docTwo.querySelector('#ch2-svg-raster')?.getAttribute('href') ?? '';
    const svgNestedHref =
      docTwo.querySelector('#ch2-svg-nested')?.getAttribute('xlink:href') ??
      docTwo.querySelector('#ch2-svg-nested')?.getAttribute('href') ??
      '';

    expect(coverUrl).toMatch(/^blob:/);
    expect(backCoverUrl).toMatch(/^blob:/);
    expect(coverUrl).not.toBe(backCoverUrl);
    expect(
      Buffer.from(await registry.blobs.get(coverUrl)!.arrayBuffer()).equals(COVER_VARIANT_PNG),
    ).toBe(true);
    expect(
      Buffer.from(await registry.blobs.get(backCoverUrl)!.arrayBuffer()).equals(
        BACK_COVER_VARIANT_PNG,
      ),
    ).toBe(true);

    expect(plate1Url).toBe(plate1SlotUrl);
    expect(plate11Url).toBe(plate11SlotUrl);
    expect(spacedImgUrl).toBe(spacedRawUrl);
    expect(spacedSrcset).toBe(`${spacedRawUrl} 1x, ${plate11SlotUrl} 2x`);
    expect(spacedImageSrcset).toBe(`${plate1SlotUrl} 1x, ${plate11SlotUrl} 2x`);
    expect(pictureSourceSrcset).toBe(`${plate1SlotUrl} 1x, ${plate11SlotUrl} 2x`);
    expect(pictureSourceImageSrcset).toBe(`${plate1SlotUrl} 1x, ${plate11SlotUrl} 2x`);
    expect(posterUrl).toBe(spacedRawUrl);
    expect(objectDataUrl).toBe(plate11SlotUrl);
    expect(cellBgUrl).toBe(plate1SlotUrl);
    expect(svgRasterHref).toBe(plate11SlotUrl);
    expect(svgNestedHref).toBe(nfcSvgUrl);

    // @font-face and url() inside @imported packaged stylesheet are rewritten to canonical blob URLs.
    const combinedCss = [...docTwo.querySelectorAll('style')]
      .map((s) => s.textContent ?? '')
      .join('\n');
    expect(combinedCss).toContain('HostileSampleCafe');
    expect(combinedCss).toContain(spacedRawUrl);
    const fontBlobUrlMatch = combinedCss.match(
      /font-family:\s*['"]HostileSampleCafe['"][\s\S]*?url\(['"]?(blob:[^'")\s]+)['"]?\)/,
    );
    expect(fontBlobUrlMatch).not.toBeNull();
    expect(registry.blobs.get(fontBlobUrlMatch![1]!)?.type).toBe('font/woff2');

    // Navigation links (<a href>, <area href>) and chapter prose mentioning manifest filenames remain untouched.
    expect(docTwo.querySelector('#ch2-anchor')?.getAttribute('href')).toBe(
      'hostile-epub.xhtml#internal',
    );
    expect(docTwo.querySelector('#ch2-anchor')?.textContent).toBe('1.png and cover.jpg');
    expect(docTwo.querySelector('#ch2-area')?.getAttribute('href')).toBe(
      'hostile-epub.xhtml#fragment',
    );
    const proseEl = docTwo.querySelector('#ch2-filename-prose')!;
    expect(proseEl.textContent).toBe(
      'Follow-up paragraph comparing 1.png with 11.png, ./Images/cover.jpg beside Images/back-cover.jpg, and hero plate.png in Text/styles/book.css.',
    );
    const range = docTwo.createRange();
    range.selectNodeContents(proseEl);
    expect(range.toString()).toContain('1.png with 11.png, ./Images/cover.jpg');
    expect(range.toString()).not.toContain('blob:');

    // session.search resolves accurate CFIs for manifest filenames inside prose.
    const searchHits = await session.search('11.png');
    expect(searchHits.length).toBeGreaterThan(0);
    expect(searchHits[0]!.excerpt).toContain('1.png with 11.png');
    expect(searchHits[0]!.excerpt).not.toContain('blob:');
    expect(searchHits[0]!.cfi).toMatch(/^epubcfi\(/);
    const rawChapterTwoXml = await internalBook.archive.getText('/OEBPS/Text/chapter-2.xhtml');
    const cfiXmlDoc = new DOMParser().parseFromString(rawChapterTwoXml, 'application/xhtml+xml');
    const resolvedRange = new EpubCFI(searchHits[0]!.cfi).toRange(cfiXmlDoc);
    expect(resolvedRange?.toString()).toBe('11.png');

    // Post-load harden is idempotent on rewritten blob: attributes.
    const hardenedXmlDoc = new DOMParser().parseFromString(renderedTwo, 'application/xhtml+xml');
    await (session as unknown as { harden: (contents: Contents) => Promise<void> }).harden({
      document: hardenedXmlDoc,
    } as unknown as Contents);
    expect(hardenedXmlDoc.querySelector('#ch2-cover')?.getAttribute('src')).toBe(coverUrl);
    expect(hardenedXmlDoc.querySelector('#ch2-plate-11')?.getAttribute('src')).toBe(plate11Url);
  } finally {
    session.destroy();
    for (const url of registry.createdUrls) {
      expect(registry.revokedUrls).toContain(url);
    }
    registry.restore();
  }
});

it('sanitizes nested image/svg+xml <image> assets into base64 data URLs for zoomed <svg> figures while rejecting raw book-supplied data:image/svg+xml', async () => {
  const registry = installBlobPayloadRegistry();
  const fetchSpy = vi.fn(async () => {
    throw new Error('Unexpected outbound fetch during nested SVG illustration extraction');
  });
  vi.stubGlobal('fetch', fetchSpy);

  const hostileNestedSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 80 80" width="80" height="80" onload="fetch('https://attacker.example/svg-onload')">
  <script>fetch('https://attacker.example/svg-script');</script>
  <style>@import url('https://attacker.example/svg.css'); .safe-ring { stroke: #b45309; fill: #fef3c7; }</style>
  <foreignObject width="40" height="40">
    <iframe xmlns="http://www.w3.org/1999/xhtml" src="https://attacker.example/frame"></iframe>
  </foreignObject>
  <circle id="safe-nested-circle" class="safe-ring" cx="40" cy="40" r="28" />
  <image id="deep-local-png" href="./1.png" x="24" y="24" width="32" height="32" />
  <image id="deep-remote-png" xlink:href="https://attacker.example/deep.png" width="10" height="10" />
</svg>`;

  const rawBookSvgPayload = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><circle r="5"/></svg>',
    'utf8',
  ).toString('base64');

  const chapterXhtml = `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink">
  <head><title>Nested SVG Zoom</title></head>
  <body>
    <img id="raw-book-data-svg" src="data:image/svg+xml;base64,${rawBookSvgPayload}" alt="Blocked raw SVG" />
    <figure id="zoom-svg-figure">
      <svg id="zoom-svg-root" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 200 120" width="200" height="120" aria-label="Gearbox schematic">
        <rect x="2" y="2" width="196" height="116" fill="#fffbeb" stroke="#92400e" />
        <image id="outer-raster" href="../Images/11.png" x="12" y="20" width="64" height="64" />
        <image id="outer-nested-svg" xlink:href="../Images/hostile%20caf%C3%A9.svg" x="96" y="20" width="80" height="80" />
      </svg>
      <figcaption>Figure 3.2: Nested vector schematic.</figcaption>
    </figure>
  </body>
</html>`;

  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">urn:uuid:nested-svg-zoom</dc:identifier>
    <dc:title>Nested SVG Zoom</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="ch1" href="Text/chapter-1.xhtml" media-type="application/xhtml+xml" properties="svg" />
    <item id="p1" href="Images/1.png" media-type="image/png" />
    <item id="p11" href="Images/11.png" media-type="image/png" />
    <item id="nested-svg" href="Images/hostile%20caf%C3%A9.svg" media-type="image/svg+xml" />
  </manifest>
  <spine><itemref idref="ch1" /></spine>
</package>`;

  const archive = buildEpubArchive([
    ['mimetype', 'application/epub+zip'],
    [
      'META-INF/container.xml',
      '<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ],
    ['OEBPS/content.opf', opf],
    ['OEBPS/Text/chapter-1.xhtml', chapterXhtml],
    ['OEBPS/Images/1.png', PLATE_1_VARIANT_PNG],
    ['OEBPS/Images/11.png', PLATE_11_VARIANT_PNG],
    ['OEBPS/Images/hostile café.svg', hostileNestedSvg],
  ]);

  const session = new ReaderSession(archive);
  try {
    const internalSession = session as unknown as {
      book: {
        opened: Promise<unknown>;
        replacements: () => Promise<void>;
        load: (path: string) => Promise<Document>;
        spine: { get: (index: number) => { render: (req: unknown) => Promise<string> } };
      };
      extractIllustration: (target: Element) => Promise<{
        src: string;
        alt: string;
        caption: string;
        naturalWidth: number;
        naturalHeight: number;
        revokeOnClose: boolean;
      } | null>;
    };

    await internalSession.book.opened;
    await internalSession.book.replacements();
    const rendered = await internalSession.book.spine
      .get(0)
      .render(internalSession.book.load.bind(internalSession.book));
    const chapterDoc = new DOMParser().parseFromString(rendered, 'application/xhtml+xml');

    // Raw data:image/svg+xml supplied directly by book XHTML remains blocked.
    expect(chapterDoc.querySelector('#raw-book-data-svg')?.getAttribute('src')).toBeNull();

    const svgTarget = chapterDoc.querySelector('#zoom-svg-root')!;
    expect(svgTarget.querySelector('#outer-nested-svg')?.getAttribute('xlink:href')).toMatch(
      /^blob:/,
    );

    const illustration = await internalSession.extractIllustration(svgTarget);
    expect(illustration).not.toBeNull();
    expect(illustration!.revokeOnClose).toBe(true);
    expect(illustration!.alt).toBe('Gearbox schematic');
    expect(illustration!.caption).toBe('Figure 3.2: Nested vector schematic.');
    expect(illustration!.naturalWidth).toBe(200);
    expect(illustration!.naturalHeight).toBe(120);

    const zoomedSvgBlob = registry.blobs.get(illustration!.src)!;
    expect(zoomedSvgBlob.type).toBe('image/svg+xml;charset=utf-8');
    const zoomedSvgMarkup = await zoomedSvgBlob.text();
    const zoomedSvgDoc = new DOMParser().parseFromString(zoomedSvgMarkup, 'image/svg+xml');

    const outerRasterHref = zoomedSvgDoc.querySelector('#outer-raster')?.getAttribute('href') ?? '';
    expect(outerRasterHref).toMatch(/^data:image\/png;base64,/);

    const inlinedNestedSvgHref =
      zoomedSvgDoc.querySelector('#outer-nested-svg')?.getAttribute('href') ?? '';
    expect(inlinedNestedSvgHref).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(zoomedSvgDoc.querySelector('#outer-nested-svg')?.getAttribute('xlink:href')).toBeNull();

    const decodedNestedSvg = Buffer.from(
      inlinedNestedSvgHref.slice('data:image/svg+xml;base64,'.length),
      'base64',
    ).toString('utf8');
    expect(decodedNestedSvg).toContain('id="safe-nested-circle"');
    expect(decodedNestedSvg).not.toContain('attacker.example');
    expect(decodedNestedSvg).not.toContain('<script');
    expect(decodedNestedSvg).not.toContain('onload');
    expect(decodedNestedSvg).not.toContain('foreignObject');

    const nestedSvgDoc = new DOMParser().parseFromString(decodedNestedSvg, 'image/svg+xml');
    expect(nestedSvgDoc.querySelector('#deep-remote-png')?.getAttribute('href')).toBeNull();
    expect(nestedSvgDoc.querySelector('#deep-remote-png')?.getAttribute('xlink:href')).toBeNull();
    expect(nestedSvgDoc.querySelector('#deep-local-png')?.getAttribute('href')).toMatch(
      /^data:image\/png;base64,/,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    session.destroy();
    for (const url of registry.createdUrls) {
      expect(registry.revokedUrls).toContain(url);
    }
    registry.restore();
  }
});

it('renders bundled lorem-ipsum.epub with non-shifted local assets, intact filename prose, and accurate search CFIs', async () => {
  const registry = installBlobPayloadRegistry();
  const fetchSpy = vi.fn(async () => {
    throw new Error('Unexpected outbound fetch while rendering bundled lorem-ipsum.epub');
  });
  vi.stubGlobal('fetch', fetchSpy);

  const epubBytes = readFileSync(resolve(process.cwd(), 'dev/kavita/data/Books/lorem-ipsum.epub'));
  const epubBuffer = epubBytes.buffer.slice(
    epubBytes.byteOffset,
    epubBytes.byteOffset + epubBytes.byteLength,
  );
  const session = new ReaderSession(epubBuffer);
  try {
    const internalBook = (
      session as unknown as {
        book: {
          opened: Promise<unknown>;
          replacements: () => Promise<void>;
          load: (path: string) => Promise<Document>;
          resources: {
            urls: string[];
            replacementUrls: Array<string | undefined>;
          };
          spine: { get: (index: number) => { render: (req: unknown) => Promise<string> } };
        };
      }
    ).book;
    await internalBook.opened;
    await internalBook.replacements();
    expect(internalBook.resources.replacementUrls).toHaveLength(internalBook.resources.urls.length);

    const renderedCh1 = await internalBook.spine
      .get(0)
      .render(internalBook.load.bind(internalBook));
    const doc = new DOMParser().parseFromString(renderedCh1, 'application/xhtml+xml');

    const coverSrc = doc.querySelector('#cover-thumb')?.getAttribute('src') ?? '';
    const backCoverSrc = doc.querySelector('#back-cover-thumb')?.getAttribute('src') ?? '';
    const plate1Src = doc.querySelector('#plate-1-img')?.getAttribute('src') ?? '';
    const plate11Src = doc.querySelector('#plate-11-img')?.getAttribute('src') ?? '';
    const spacedSrc = doc.querySelector('#spaced-plate-img')?.getAttribute('src') ?? '';
    const svgRasterHref = doc.querySelector('#svg-raster-plate')?.getAttribute('href') ?? '';
    const svgOrnamentHref =
      doc.querySelector('#svg-nested-ornament')?.getAttribute('xlink:href') ??
      doc.querySelector('#svg-nested-ornament')?.getAttribute('href') ??
      '';

    expect(coverSrc).toMatch(/^blob:/);
    expect(backCoverSrc).toMatch(/^blob:/);
    expect(coverSrc).not.toBe(backCoverSrc);
    expect(plate1Src).toMatch(/^blob:/);
    expect(plate11Src).toMatch(/^blob:/);
    expect(plate1Src).not.toBe(plate11Src);
    expect(spacedSrc).toMatch(/^blob:/);
    expect(svgRasterHref).toBe(plate11Src);
    expect(svgOrnamentHref).toMatch(/^blob:/);
    expect(registry.blobs.get(svgOrnamentHref)?.type).toBe('image/svg+xml');

    const prose = doc.querySelector('#ch1-p2')?.textContent ?? '';
    expect(prose).toContain('Catalog notes compare 1.png against 11.png');
    expect(prose).not.toContain('blob:');

    const searchResults = await session.search('back-cover.jpg');
    expect(searchResults.length).toBeGreaterThan(0);
    expect(searchResults[0]!.excerpt).toContain('cover.jpg beside back-cover.jpg');
    expect(searchResults[0]!.cfi).toMatch(/^epubcfi\(/);
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    session.destroy();
    for (const url of registry.createdUrls) {
      expect(registry.revokedUrls).toContain(url);
    }
    registry.restore();
  }
});
