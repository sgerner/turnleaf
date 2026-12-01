// @vitest-environment jsdom

import ePub from 'epubjs';
import JSZip from 'jszip';
import type Resources from 'epubjs/src/resources';
import Section from 'epubjs/src/section';
import Hook from 'epubjs/src/utils/hook';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildRelativeUrlMap,
  installEpubjsResourcePatches,
  substituteCssUrls,
  substituteMarkupUrls,
  substituteResourceUrls,
} from './epubjs-resources';

installEpubjsResourcePatches();

const TINY_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

async function createResourceFixtureEpub(): Promise<{
  epubUrl: string;
  blobContents: Map<string, Blob>;
}> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
  );
  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:uuid:turnleaf-resource-fixture</dc:identifier>
    <dc:title>Turnleaf Resource Fixture</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="styles/book.css" media-type="text/css"/>
    <item id="theme-css" href="styles/theme.css" media-type="text/css"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="nested-ch2" href="nested/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="img-1" href="1.png" media-type="image/png"/>
    <item id="img-11" href="11.png" media-type="image/png"/>
    <item id="sub-img-1" href="images/1.png" media-type="image/png"/>
    <item id="sub-img-11" href="images/11.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="nested-ch2"/>
  </spine>
</package>`,
  );
  zip.file(
    'OEBPS/nav.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <head><title>Nav</title></head>
  <body><nav epub:type="toc"><ol><li><a href="ch1.xhtml">One</a></li></ol></nav></body>
</html>`,
  );
  zip.file(
    'OEBPS/styles/theme.css',
    `.plate { color: inherit; background-image: url("../images/1.png"); }`,
  );
  zip.file(
    'OEBPS/styles/book.css',
    `@import "theme.css";
.hero-one { background-image: url("../1.png"); }
.hero-eleven { background-image: url("../11.png"); }
.nested-eleven { background-image: url("../images/11.png"); }`,
  );
  zip.file(
    'OEBPS/ch1.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter 1</title><link rel="stylesheet" type="text/css" href="styles/book.css"/></head>
  <body>
    <img id="img-one" src="1.png" alt="First"/>
    <img id="img-eleven" src="11.png" srcset="1.png 1x, 11.png 2x" alt="Eleventh"/>
    <img id="img-nested-eleven" src="images/11.png" alt="Nested eleventh"/>
    <div id="inline-bg" style="background-image: url(&quot;11.png&quot;)">Caption</div>
  </body>
</html>`,
  );
  zip.file(
    'OEBPS/nested/ch2.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter 2</title><link rel="stylesheet" type="text/css" href="../styles/book.css"/></head>
  <body>
    <img id="nested-rel-one" src="../1.png" alt="Root one"/>
    <img id="nested-rel-eleven" src="../11.png" alt="Root eleven"/>
    <img id="nested-sub-eleven" src="../images/11.png" alt="Sub eleven"/>
  </body>
</html>`,
  );
  zip.file('OEBPS/1.png', TINY_PNG);
  zip.file('OEBPS/11.png', new Uint8Array([...TINY_PNG, 11]));
  zip.file('OEBPS/images/1.png', new Uint8Array([...TINY_PNG, 21]));
  zip.file('OEBPS/images/11.png', new Uint8Array([...TINY_PNG, 31]));

  const bytes = await zip.generateAsync({ type: 'uint8array' });
  const blobContents = new Map<string, Blob>();
  let nextBlobId = 1;

  vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
    const url = `blob:http://localhost:3000/resource-fixture-${nextBlobId}`;
    nextBlobId += 1;
    if (obj instanceof Blob) {
      blobContents.set(url, obj);
    }
    return url;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
    blobContents.delete(url);
  });

  const epubBlob = new Blob([new Uint8Array(bytes)], { type: 'application/epub+zip' });
  const epubUrl = 'http://localhost:3000/books/resource-fixture.epub';
  blobContents.set(epubUrl, epubBlob);

  class MockBlobXHR {
    static readonly UNSENT = 0;
    static readonly OPENED = 1;
    static readonly HEADERS_RECEIVED = 2;
    static readonly LOADING = 3;
    static readonly DONE = 4;
    responseType = '';
    status = 0;
    statusText = '';
    readyState = 0;
    response: unknown = null;
    responseText = '';
    onreadystatechange: (() => void) | null = null;
    onload: (() => void) | null = null;
    onerror: ((err: unknown) => void) | null = null;
    private requestUrl = '';

    open(_method: string, url: string): void {
      this.requestUrl = url;
    }

    setRequestHeader(): void {}

    overrideMimeType(): void {}

    send(): void {
      const stored = blobContents.get(this.requestUrl);
      if (!stored) {
        this.status = 404;
        this.readyState = 4;
        this.onreadystatechange?.();
        this.onerror?.(new Error(`Missing blob ${this.requestUrl}`));
        return;
      }
      void stored.arrayBuffer().then((buffer) => {
        this.status = 200;
        this.readyState = 4;
        if (this.responseType === 'arraybuffer') {
          this.response = buffer;
        } else if (this.responseType === 'blob') {
          this.response = stored;
        } else {
          const text = new TextDecoder().decode(buffer);
          this.response = text;
          this.responseText = text;
        }
        this.onreadystatechange?.();
        this.onload?.();
      });
    }
  }
  vi.stubGlobal('XMLHttpRequest', MockBlobXHR);

  return { epubUrl, blobContents };
}

function createStandaloneSectionFixture(markup: string): {
  section: Section;
  request: ReturnType<typeof vi.fn<(url: string) => Promise<Document>>>;
} {
  const hooks = {
    serialize: new (
      Hook as unknown as new (context?: unknown) => NonNullable<Section['hooks']>['serialize']
    )(),
    content: new (
      Hook as unknown as new (context?: unknown) => NonNullable<Section['hooks']>['content']
    )(),
  };
  const section = new (
    Section as unknown as new (
      item: { idref: string; href: string; url: string; canonical: string; index: number },
      hooksObj: typeof hooks,
    ) => Section
  )(
    {
      idref: 'standalone-ch1',
      href: 'Text/ch1.xhtml',
      url: '/OEBPS/Text/ch1.xhtml',
      canonical: 'Text/ch1.xhtml',
      index: 0,
    },
    hooks,
  );
  const request = vi.fn(async (_url: string) => {
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    return new DOMParser().parseFromString(markup, 'application/xhtml+xml');
  });
  return { section, request };
}

describe('epubjs global resource URL rewriting and Section output cache', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('rewrites overlapping relative URLs in CSS, attributes, srcset, and inline styles without 1blob: prefix corruption', () => {
    const map = buildRelativeUrlMap(
      ['./1.png', '11.png', 'images/1.png', 'images/11.png', 'Chapter%2011.png'],
      [
        'blob:http://localhost/one',
        'blob:http://localhost/eleven',
        'blob:http://localhost/sub-one',
        'blob:http://localhost/sub-eleven',
        'blob:http://localhost/chapter-eleven',
      ],
    );

    const css = substituteCssUrls(
      `@import url("11.png"); .a { background: url(1.png); } .b { background: url("images/11.png#frag"); }`,
      map,
    );
    expect(css).not.toContain('1blob:');
    expect(css).toContain('@import url("blob:http://localhost/eleven")');
    expect(css).toContain('url(blob:http://localhost/one)');
    expect(css).toContain('url("blob:http://localhost/sub-eleven#frag")');

    const markup = substituteMarkupUrls(
      `<div style="background: url(&quot;11.png&quot;)"><img src="1.png"/><img src="Chapter 11.png" srcset="1.png 1x, 11.png 2x, images/11.png 3x"/></div>`,
      map,
    );
    expect(markup).not.toContain('1blob:');
    expect(markup).toContain('src="blob:http://localhost/one"');
    expect(markup).toContain('src="blob:http://localhost/chapter-eleven"');
    expect(markup).toContain(
      'srcset="blob:http://localhost/one 1x, blob:http://localhost/eleven 2x, blob:http://localhost/sub-eleven 3x"',
    );
    expect(markup).toContain('url(&quot;blob:http://localhost/eleven&quot;)');

    expect(
      substituteResourceUrls(
        `<img src="11.png"/>`,
        ['1.png', '11.png'],
        ['blob:http://localhost/one', 'blob:http://localhost/eleven'],
      ),
    ).toBe('<img src="blob:http://localhost/eleven"/>');
  });

  it('rewrites root and nested EPUB archive resources via Resources.prototype, invalidates on replacement updates, and clears caches on destroy', async () => {
    const { epubUrl, blobContents } = await createResourceFixtureEpub();
    const book = ePub(epubUrl);
    await book.opened;

    const resources = (
      book as unknown as {
        resources: Resources & {
          _lookupCache?: Map<string, Map<string, string>>;
          _lookupSignature?: string;
        };
        spine: { get: (target: string | number) => Section };
        load: (url: string) => Promise<Document>;
      }
    ).resources;

    const urlFor = (href: string): string => {
      const idx = resources.urls?.indexOf(href) ?? -1;
      expect(idx).toBeGreaterThanOrEqual(0);
      return resources.replacementUrls?.[idx] ?? '';
    };

    const blob1 = urlFor('1.png');
    const blob11 = urlFor('11.png');
    const blobSub1 = urlFor('images/1.png');
    const blobSub11 = urlFor('images/11.png');
    const blobThemeCss = urlFor('styles/theme.css');
    const blobBookCss = urlFor('styles/book.css');

    expect(blob1).toMatch(/^blob:/);
    expect(blob11).toMatch(/^blob:/);
    expect(blobSub1).toMatch(/^blob:/);
    expect(blobSub11).toMatch(/^blob:/);
    expect(blob1).not.toBe(blob11);
    expect(blob11).not.toBe(blobSub11);

    const rewrittenThemeCss = await blobContents.get(blobThemeCss)!.text();
    expect(rewrittenThemeCss).toContain(`url("${blobSub1}")`);

    const rewrittenBookCss = await blobContents.get(blobBookCss)!.text();
    expect(rewrittenBookCss).not.toContain('1blob:');
    expect(rewrittenBookCss).toContain(`@import "${blobThemeCss}";`);
    expect(rewrittenBookCss).toContain(`url("${blob1}")`);
    expect(rewrittenBookCss).toContain(`url("${blob11}")`);
    expect(rewrittenBookCss).toContain(`url("${blobSub11}")`);

    const spine = (
      book as unknown as {
        spine: { get: (index: number) => Section };
        load: (url: string) => Promise<Document>;
      }
    ).spine;
    const request = book.load.bind(book);
    const ch1Markup = await spine.get(0).render(request);
    const ch2Markup = await spine.get(1).render(request);

    expect(ch1Markup).not.toContain('1blob:');
    expect(ch1Markup).toContain(`src="${blob1}"`);
    expect(ch1Markup).toContain(`src="${blob11}"`);
    expect(ch1Markup).toContain(`src="${blobSub11}"`);

    expect(ch2Markup).not.toContain('1blob:');
    expect(ch2Markup).toContain(`href="${blobBookCss}"`);
    expect(ch2Markup).toContain(`src="${blob1}"`);
    expect(ch2Markup).toContain(`src="${blob11}"`);
    expect(ch2Markup).toContain(`src="${blobSub11}"`);

    expect(resources._lookupCache?.size ?? 0).toBeGreaterThanOrEqual(2);
    const previousSignature = resources._lookupSignature;

    // Mutating replacementUrls invalidates the cached lookup map on the next substitute() call.
    const idx11 = resources.urls!.indexOf('11.png');
    resources.replacementUrls![idx11] = 'blob:http://localhost:3000/replaced-eleven';
    const updated = resources.substitute('<img src="11.png"/>', '/OEBPS/ch1.xhtml');
    expect(updated).toBe('<img src="blob:http://localhost:3000/replaced-eleven"/>');
    expect(resources._lookupSignature).not.toBe(previousSignature);

    book.destroy();
    expect(resources._lookupCache).toBeUndefined();
    expect(resources._lookupSignature).toBeUndefined();
  });

  it('caches Section.render output, deduplicates concurrent renders, and invalidates on unload', async () => {
    const serializerSpy = vi.spyOn(XMLSerializer.prototype, 'serializeToString');
    const { section, request } = createStandaloneSectionFixture(
      `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Standalone Section</title></head>
  <body><p id="p1">Independent section render cache fixture.</p></body>
</html>`,
    );

    const [first, second, third] = await Promise.all([
      section.render(request),
      section.render(request),
      section.render(request),
    ]);

    expect(first).toContain('Independent section render cache fixture.');
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(request).toHaveBeenCalledTimes(1);
    expect(serializerSpy).toHaveBeenCalledTimes(1);

    // Subsequent render() reuses cached section.output without invoking request or XMLSerializer.
    const cached = await section.render(request);
    expect(cached).toBe(first);
    expect(request).toHaveBeenCalledTimes(1);
    expect(serializerSpy).toHaveBeenCalledTimes(1);

    // Unloading clears cached output so the next render() reloads and re-serializes cleanly.
    section.unload();
    expect(section.output).toBeUndefined();

    const afterUnload = await section.render(request);
    expect(afterUnload).toContain('Independent section render cache fixture.');
    expect(request).toHaveBeenCalledTimes(2);
    expect(serializerSpy).toHaveBeenCalledTimes(2);

    section.destroy();
  });
});
