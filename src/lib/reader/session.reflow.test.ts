// @vitest-environment jsdom

import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DefaultViewManager from 'epubjs/src/managers/default/index';
import Stage from 'epubjs/src/managers/helpers/stage';
import type Resources from 'epubjs/src/resources';
import type Section from 'epubjs/src/section';
import { defaultAppearance, type Appearance } from './appearance';
import { substituteResourceUrls } from './epubjs-patches';
import { ReaderSession, type ReaderLocation } from './session';

const TINY_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

function buildParagraphs(prefix: string, count: number): string {
  const parts: string[] = [];
  for (let index = 1; index <= count; index += 1) {
    parts.push(
      `<p id="${prefix}-p${index}">Paragraph ${index} of ${prefix}: steady cadence across multi-column pages for deterministic pagination testing.</p>`,
    );
  }
  return parts.join('\n');
}

async function createTestEpubBlobUrl(options?: {
  paragraphCount?: number;
  overlappingAssets?: boolean;
}): Promise<{ blobUrl: string; blobContents: Map<string, Blob> }> {
  const paragraphCount = options?.paragraphCount ?? 60;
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

  const extraAssetsManifest = options?.overlappingAssets
    ? `
    <item id="img-1" href="1.png" media-type="image/png"/>
    <item id="img-11" href="11.png" media-type="image/png"/>
    <item id="sub-img-1" href="images/1.png" media-type="image/png"/>
    <item id="sub-img-11" href="images/11.png" media-type="image/png"/>`
    : '';

  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:uuid:turnleaf-reflow-test</dc:identifier>
    <dc:title>Turnleaf Reflow Test</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="book.css" media-type="text/css"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>${extraAssetsManifest}
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`,
  );

  zip.file(
    'OEBPS/nav.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <head><title>Navigation</title></head>
  <body>
    <nav epub:type="toc">
      <ol>
        <li><a href="ch1.xhtml">Chapter One</a></li>
        <li><a href="ch2.xhtml#ch2-p48">Chapter Two Deep</a></li>
      </ol>
    </nav>
  </body>
</html>`,
  );

  zip.file(
    'OEBPS/book.css',
    options?.overlappingAssets
      ? `.hero-one { background-image: url("1.png"); }
.hero-eleven { background-image: url("11.png"); }
.nested-eleven { background-image: url("images/11.png"); }`
      : `body { margin: 0; }`,
  );

  const assetMarkup = options?.overlappingAssets
    ? `<figure id="overlap-assets">
        <img id="img-one" src="1.png" alt="First diagram"/>
        <img id="img-eleven" src="11.png" srcset="1.png 1x, 11.png 2x" alt="Eleventh diagram"/>
        <img id="img-nested-eleven" src="images/11.png" alt="Nested eleventh diagram"/>
        <div id="inline-bg" style="background-image: url(&quot;11.png&quot;)">Caption</div>
      </figure>`
    : '';

  zip.file(
    'OEBPS/ch1.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <title>Chapter 1</title>
    <link rel="stylesheet" type="text/css" href="book.css"/>
  </head>
  <body>
    <section id="ch1-root">
      <h1>Chapter One</h1>
      ${assetMarkup}
      ${buildParagraphs('ch1', paragraphCount)}
    </section>
  </body>
</html>`,
  );

  zip.file(
    'OEBPS/ch2.xhtml',
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <title>Chapter 2</title>
    <link rel="stylesheet" type="text/css" href="book.css"/>
  </head>
  <body>
    <section id="ch2-root">
      <h1>Chapter Two</h1>
      ${buildParagraphs('ch2', paragraphCount)}
    </section>
  </body>
</html>`,
  );

  if (options?.overlappingAssets) {
    zip.file('OEBPS/1.png', TINY_PNG);
    zip.file('OEBPS/11.png', new Uint8Array([...TINY_PNG, 11]));
    zip.file('OEBPS/images/1.png', new Uint8Array([...TINY_PNG, 21]));
    zip.file('OEBPS/images/11.png', new Uint8Array([...TINY_PNG, 31]));
  }

  const bytes = await zip.generateAsync({ type: 'uint8array' });
  const blobContents = new Map<string, Blob>();
  let nextBlobId = 1;

  vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
    const url = `blob:http://localhost:3000/test-asset-${nextBlobId}`;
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
  const epubUrl = 'http://localhost:3000/books/turnleaf-reflow-test.epub';
  blobContents.set(epubUrl, epubBlob);

  const originalFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const stored = blobContents.get(url);
    if (stored) {
      const arrayBuffer = await stored.arrayBuffer();
      return new Response(arrayBuffer, {
        status: 200,
        headers: { 'content-type': stored.type || 'application/octet-stream' },
      });
    }
    if (typeof originalFetch === 'function') {
      return originalFetch(input, init);
    }
    throw new Error(`Unhandled fetch URL in test: ${url}`);
  });

  // Polyfill XMLHttpRequest for epub.js binary/blob requests over mocked blob: URLs in JSDOM.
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
      void stored.arrayBuffer().then(async (buffer) => {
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

  return { blobUrl: epubUrl, blobContents };
}

/**
 * Installs deterministic font-size-aware and viewport-size-aware multi-column
 * geometry on JSDOM iframe documents so `Contents.textWidth()`, `locationOf()`,
 * `container.scrollWidth`, and `Mapping.page()` behave like real browser columns.
 */
function installSyntheticColumnLayout(viewport: HTMLElement): {
  cleanup: () => void;
  refresh: () => void;
} {
  const cleanups: Array<() => void> = [];

  const readFontSizePx = (doc: Document): number => {
    const themeStyle = doc.getElementById(
      'epubjs-inserted-css-turnleaf',
    ) as HTMLStyleElement | null;
    const sheetRules = themeStyle?.sheet?.cssRules
      ? Array.from(themeStyle.sheet.cssRules)
          .map((rule) => rule.cssText)
          .join('\n')
      : '';
    const cssText = `${sheetRules}\n${themeStyle?.textContent ?? ''}`;
    const match = cssText.match(/font-size:\s*(\d+(?:\.\d+)?)px/i);
    return match?.[1] ? Number(match[1]) : 16;
  };

  const readLayoutDimensions = (doc: Document): { pageWidth: number; columnHeight: number } => {
    const frameEl = doc.defaultView?.frameElement as HTMLElement | null;
    const epubContainer = frameEl?.closest('.epub-container') as HTMLElement | null;
    const containerWidth = Number.parseFloat(epubContainer?.style.width || '');
    const bodyHeight = Number.parseFloat(
      doc.body?.style.height || doc.documentElement.style.height || '',
    );
    const viewportRect = viewport.getBoundingClientRect();
    const pageWidth =
      Number.isFinite(containerWidth) && containerWidth > 0
        ? containerWidth
        : Math.max(320, Math.floor(viewportRect.width || 400));
    const columnHeight =
      Number.isFinite(bodyHeight) && bodyHeight > 0
        ? bodyHeight
        : Math.max(320, Math.floor(viewportRect.height || 800));
    return { pageWidth, columnHeight };
  };

  const paragraphsPerColumn = (fontSize: number, columnHeight: number): number => {
    // At 16px in an 800px tall viewport: ~6 paragraphs/column (60 paragraphs = 10 pages).
    // At 34px (200%+ scaling) in an 800px tall viewport: ~1.3 paragraphs/column (~46 pages).
    const scale = (16 / fontSize) ** 2 * (columnHeight / 800);
    return Math.max(1, Math.floor(6 * scale));
  };

  const paragraphIndexForNode = (node: Node | null): number => {
    let el: Element | null =
      node?.nodeType === Node.ELEMENT_NODE ? (node as Element) : (node?.parentElement ?? null);
    while (el && el.localName !== 'p' && el.parentElement) {
      if (el.id && /-p\d+$/.test(el.id)) break;
      el = el.parentElement;
    }
    const idMatch = el?.id?.match(/-p(\d+)$/);
    if (idMatch?.[1]) {
      return Math.max(0, Number(idMatch[1]) - 1);
    }
    const paragraphs = el?.ownerDocument ? Array.from(el.ownerDocument.querySelectorAll('p')) : [];
    const idx = el ? paragraphs.indexOf(el as HTMLParagraphElement) : -1;
    return Math.max(0, idx);
  };

  const computeNodeRect = (node: Node | null): DOMRect => {
    const doc = node?.nodeType === Node.DOCUMENT_NODE ? (node as Document) : node?.ownerDocument;
    if (!doc) return new DOMRect(0, 0, 100, 24);
    const fontSize = readFontSizePx(doc);
    const { pageWidth, columnHeight } = readLayoutDimensions(doc);
    const perCol = paragraphsPerColumn(fontSize, columnHeight);

    if (
      node === doc ||
      node === doc.documentElement ||
      node === doc.body ||
      (node?.nodeType === Node.ELEMENT_NODE && (node as Element).querySelectorAll('p').length > 1)
    ) {
      const totalParagraphs = Math.max(1, doc.querySelectorAll('p').length);
      const totalColumns = Math.max(1, Math.ceil(totalParagraphs / perCol));
      return new DOMRect(0, 0, totalColumns * pageWidth, columnHeight);
    }

    const pIdx = paragraphIndexForNode(node);
    const col = Math.floor(pIdx / perCol);
    const rowInCol = pIdx % perCol;
    const left = col * pageWidth + 16;
    const top = rowInCol * Math.max(24, fontSize * 1.6);
    return new DOMRect(left, top, Math.max(80, pageWidth - 32), Math.max(20, fontSize * 1.5));
  };

  const computeRangeRect = (range: Range): DOMRect => {
    const start = range.startContainer;
    const end = range.endContainer;
    if (start !== end) {
      return computeNodeRect(range.commonAncestorContainer);
    }
    if (start.nodeType === Node.ELEMENT_NODE && range.endOffset === range.startOffset + 1) {
      const selectedChild = start.childNodes[range.startOffset];
      if (selectedChild) {
        return computeNodeRect(selectedChild);
      }
    }
    return computeNodeRect(start);
  };

  const originalRangeRect = Range.prototype.getBoundingClientRect;
  const originalRangeRects = Range.prototype.getClientRects;
  Range.prototype.getBoundingClientRect = function (this: Range): DOMRect {
    return computeRangeRect(this);
  };
  Range.prototype.getClientRects = function (this: Range): DOMRectList {
    const rect = computeRangeRect(this);
    return [rect] as unknown as DOMRectList;
  };
  cleanups.push(() => {
    Range.prototype.getBoundingClientRect = originalRangeRect;
    Range.prototype.getClientRects = originalRangeRects;
  });

  const instrumentIframe = (iframe: HTMLIFrameElement): void => {
    const doc = iframe.contentDocument;
    if (!doc || (doc as Document & { __syntheticLayout?: boolean }).__syntheticLayout) return;
    (doc as Document & { __syntheticLayout?: boolean }).__syntheticLayout = true;

    const frameRangeCtor = (iframe.contentWindow as (Window & { Range?: typeof Range }) | null)
      ?.Range;
    if (frameRangeCtor?.prototype) {
      frameRangeCtor.prototype.getBoundingClientRect = function (this: Range): DOMRect {
        return computeRangeRect(this);
      };
      frameRangeCtor.prototype.getClientRects = function (this: Range): DOMRectList {
        const rect = computeRangeRect(this);
        return [rect] as unknown as DOMRectList;
      };
    }

    const computeTotalColumns = (): {
      totalColumns: number;
      pageWidth: number;
      columnHeight: number;
    } => {
      const fontSize = readFontSizePx(doc);
      const { pageWidth, columnHeight } = readLayoutDimensions(doc);
      const totalParagraphs = Math.max(1, doc.querySelectorAll('p').length);
      const perCol = paragraphsPerColumn(fontSize, columnHeight);
      const totalColumns = Math.max(1, Math.ceil(totalParagraphs / perCol));
      return { totalColumns, pageWidth, columnHeight };
    };

    Object.defineProperty(doc.documentElement, 'scrollWidth', {
      configurable: true,
      get: () => {
        const { totalColumns, pageWidth } = computeTotalColumns();
        return totalColumns * pageWidth;
      },
    });
    Object.defineProperty(doc.body, 'scrollWidth', {
      configurable: true,
      get: () => {
        const { totalColumns, pageWidth } = computeTotalColumns();
        return totalColumns * pageWidth;
      },
    });

    const patchElementRect = (el: Element): void => {
      el.getBoundingClientRect = () => computeNodeRect(el);
      el.getClientRects = () => {
        const rect = computeNodeRect(el);
        return [rect] as unknown as DOMRectList;
      };
    };

    for (const el of Array.from(doc.querySelectorAll('*'))) {
      patchElementRect(el);
    }

    const viewWrapper = iframe.parentElement as HTMLElement | null;
    if (viewWrapper) {
      viewWrapper.getBoundingClientRect = () => {
        const container = viewWrapper.parentElement as HTMLElement | null;
        const scrollLeft = container?.scrollLeft ?? 0;
        const width =
          Number.parseFloat(viewWrapper.style.width || iframe.style.width || '400') || 400;
        const height =
          Number.parseFloat(viewWrapper.style.height || iframe.style.height || '800') || 800;
        return new DOMRect(-scrollLeft, 0, width, height);
      };
    }
    iframe.getBoundingClientRect = () => {
      const container = iframe.closest('.epub-container') as HTMLElement | null;
      const scrollLeft = container?.scrollLeft ?? 0;
      const width = Number.parseFloat(iframe.style.width || '400') || 400;
      const height = Number.parseFloat(iframe.style.height || '800') || 800;
      return new DOMRect(-scrollLeft, 0, width, height);
    };
  };

  const instrumentContainer = (): void => {
    const container = viewport.querySelector<HTMLElement>('.epub-container');
    if (
      container &&
      !(container as HTMLElement & { __syntheticContainer?: boolean }).__syntheticContainer
    ) {
      (container as HTMLElement & { __syntheticContainer?: boolean }).__syntheticContainer = true;
      Object.defineProperty(container, 'scrollWidth', {
        configurable: true,
        get: () => {
          let total = 0;
          for (const viewEl of Array.from(container.children) as HTMLElement[]) {
            total += Number.parseFloat(viewEl.style.width || '0') || 0;
          }
          const rect = viewport.getBoundingClientRect();
          return Math.max(total, Math.floor(rect.width || 0));
        },
      });
      Object.defineProperty(container, 'scrollHeight', {
        configurable: true,
        get: () => {
          const rect = viewport.getBoundingClientRect();
          return Math.max(1, Math.floor(rect.height || 800));
        },
      });
      container.getBoundingClientRect = () => viewport.getBoundingClientRect();
    }
    for (const iframe of Array.from(viewport.querySelectorAll('iframe'))) {
      instrumentIframe(iframe);
    }
  };

  const mutationObserver = new MutationObserver(() => {
    instrumentContainer();
  });
  mutationObserver.observe(viewport, { childList: true, subtree: true, attributes: true });
  cleanups.push(() => mutationObserver.disconnect());

  return {
    cleanup: () => {
      for (const cleanup of cleanups) cleanup();
    },
    refresh: instrumentContainer,
  };
}

function cfiForElement(
  contents: { document: Document; cfiFromRange: (range: Range) => string },
  element: Element,
): string {
  const range = contents.document.createRange();
  const textNode = element.firstChild;
  if (textNode && textNode.nodeType === Node.TEXT_NODE) {
    range.setStart(textNode, 0);
    range.setEnd(textNode, Math.min(5, textNode.textContent?.length ?? 0));
  } else {
    range.selectNodeContents(element);
  }
  return contents.cfiFromRange(range);
}

describe('ReaderSession concurrent inset resize, in-place column reflow, large-font jumps, assets, and teardown', () => {
  let viewport: HTMLDivElement;
  let viewportRect: DOMRect;
  let resizeObservers: ResizeObserverCallback[];
  let cleanupLayout: (() => void) | null = null;

  beforeEach(() => {
    resizeObservers = [];
    class ControlledResizeObserver {
      private readonly cb: ResizeObserverCallback;
      private observedViewport = false;
      constructor(callback: ResizeObserverCallback) {
        this.cb = callback;
      }
      observe(target: Element): void {
        if (target === viewport && !this.observedViewport) {
          this.observedViewport = true;
          resizeObservers.push(this.cb);
        }
      }
      unobserve(target: Element): void {
        if (target === viewport && this.observedViewport) {
          this.observedViewport = false;
          const idx = resizeObservers.indexOf(this.cb);
          if (idx >= 0) resizeObservers.splice(idx, 1);
        }
      }
      disconnect(): void {
        if (this.observedViewport) {
          this.observedViewport = false;
          const idx = resizeObservers.indexOf(this.cb);
          if (idx >= 0) resizeObservers.splice(idx, 1);
        }
      }
    }
    vi.stubGlobal('ResizeObserver', ControlledResizeObserver);
    window.scrollTo = vi.fn();

    viewport = document.createElement('div');
    viewportRect = new DOMRect(0, 0, 400, 800);
    viewport.getBoundingClientRect = () => viewportRect;
    document.body.appendChild(viewport);
    const syntheticLayout = installSyntheticColumnLayout(viewport);
    cleanupLayout = syntheticLayout.cleanup;

    // JSDOM sets `'srcdoc' in HTMLIFrameElement.prototype === true` without implementing
    // `srcdoc` document parsing. Populate `contentDocument` from `srcdoc` on mount so epub.js
    // `IframeView` renders real chapter DOM in JSDOM.
    const originalAppendChild = HTMLElement.prototype.appendChild;
    vi.spyOn(HTMLElement.prototype, 'appendChild').mockImplementation(function <T extends Node>(
      this: HTMLElement,
      node: T,
    ): T {
      if (node instanceof HTMLIFrameElement) {
        const srcdoc = node.getAttribute('srcdoc') || node.srcdoc;
        const savedOnload = node.onload;
        node.onload = null;
        const appended = originalAppendChild.call(this, node) as T;
        if (node.contentWindow) {
          node.contentWindow.scrollTo = vi.fn();
        }
        if (srcdoc && node.contentDocument) {
          node.contentDocument.open();
          node.contentDocument.write(srcdoc);
          node.contentDocument.close();
          if (node.contentWindow) {
            node.contentWindow.scrollTo = vi.fn();
          }
          syntheticLayout.refresh();
          if (savedOnload) {
            node.onload = savedOnload;
            queueMicrotask(() => {
              savedOnload.call(node, new Event('load'));
            });
          }
        } else {
          node.onload = savedOnload;
        }
        return appended;
      }
      return originalAppendChild.call(this, node) as T;
    });
  });

  afterEach(() => {
    cleanupLayout?.();
    cleanupLayout = null;
    viewport.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps 1 mounted iframe and restores initialCfi when an inset resize fires before reportLocation finishes', async () => {
    const { blobUrl } = await createTestEpubBlobUrl({ paragraphCount: 60 });

    // Hold the second rAF of reportLocation so we can trigger an open-time inset resize
    // before rendition.location has been populated.
    let holdReportLocationRaf = true;
    const heldRafQueue: FrameRequestCallback[] = [];
    const realSetTimeout = window.setTimeout.bind(window);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      if (holdReportLocationRaf && cb.toString().includes('emitLocated')) {
        heldRafQueue.push(cb);
        return heldRafQueue.length + 1000;
      }
      return realSetTimeout(() => cb(performance.now()), 0) as unknown as number;
    });

    const clearSpy = vi.spyOn(DefaultViewManager.prototype, 'clear');
    const relocations: Array<{ loc: ReaderLocation; origin: string }> = [];
    const largeAppearance: Appearance = { ...defaultAppearance, fontSize: 34 };

    // First discover the exact CFI of paragraph 42 in chapter 1.
    const probeSession = new ReaderSession(blobUrl);
    holdReportLocationRaf = false;
    await probeSession.open(
      viewport,
      null,
      null,
      null,
      largeAppearance,
      () => undefined,
      () => undefined,
    );
    const probeIframe = viewport.querySelector('iframe')!;
    const p42 = probeIframe.contentDocument!.getElementById('ch1-p42')!;
    const probeContents = (
      probeSession as unknown as {
        rendition: {
          getContents: () => Array<{ document: Document; cfiFromRange: (r: Range) => string }>;
        };
      }
    ).rendition.getContents()[0]!;
    const targetInitialCfi = cfiForElement(probeContents, p42);
    probeSession.destroy();
    clearSpy.mockClear();
    resizeObservers.length = 0;

    // Reopen at targetInitialCfi while holding reportLocation's completion rAF.
    holdReportLocationRaf = true;
    const session = new ReaderSession(blobUrl);
    await session.open(
      viewport,
      targetInitialCfi,
      null,
      null,
      largeAppearance,
      (loc, origin) => relocations.push({ loc, origin }),
      () => undefined,
    );

    const internalRendition = (session as unknown as { rendition: { location?: unknown } })
      .rendition;
    expect(internalRendition.location).toBeUndefined();
    expect(viewport.querySelectorAll('iframe')).toHaveLength(1);
    const initialIframe = viewport.querySelector('iframe');
    const clearCallsAfterOpen = clearSpy.mock.calls.length;

    // Trigger system-bar inset resize before reportLocation populates rendition.location.
    viewportRect = new DOMRect(0, 0, 400, 844);
    for (const observerCallback of [...resizeObservers]) {
      observerCallback(
        [{ contentRect: { width: 400, height: 844 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    }

    // Flush the coalesced resize rAF, then release reportLocation's rAF.
    holdReportLocationRaf = false;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    while (heldRafQueue.length > 0) {
      heldRafQueue.shift()?.(performance.now());
    }
    await vi.waitFor(() => {
      expect(relocations.length).toBeGreaterThan(0);
    });

    expect(viewport.querySelectorAll('iframe')).toHaveLength(1);
    expect(viewport.querySelector('iframe')).toBe(initialIframe);
    expect(clearSpy.mock.calls.length).toBe(clearCallsAfterOpen);

    const latest = relocations.at(-1)!.loc;
    expect(latest.pageIndex).toBeGreaterThan(25);
    session.destroy();
  });

  it('reflows columns in place across a 12-frame rotation with 0 clear calls, 0 replacement iframes, and 0 extra XMLSerializer passes', async () => {
    const { blobUrl } = await createTestEpubBlobUrl({ paragraphCount: 60 });
    const largeAppearance: Appearance = { ...defaultAppearance, fontSize: 34 };
    const relocations: ReaderLocation[] = [];

    const session = new ReaderSession(blobUrl);
    await session.open(
      viewport,
      null,
      null,
      null,
      largeAppearance,
      (loc) => relocations.push(loc),
      () => undefined,
    );

    const initialIframe = viewport.querySelector('iframe')!;
    expect(initialIframe).not.toBeNull();
    const p36 = initialIframe.contentDocument!.getElementById('ch1-p36')!;
    const contents = (
      session as unknown as {
        rendition: {
          getContents: () => Array<{ document: Document; cfiFromRange: (r: Range) => string }>;
        };
      }
    ).rendition.getContents()[0]!;
    const targetCfi = cfiForElement(contents, p36);

    await session.displayCfi(targetCfi);
    await vi.waitFor(() => {
      expect(relocations.at(-1)?.pageIndex ?? 0).toBeGreaterThan(20);
    });

    const clearSpy = vi.spyOn(DefaultViewManager.prototype, 'clear');
    const serializerSpy = vi.spyOn(XMLSerializer.prototype, 'serializeToString');
    const originalCreateElement = document.createElement.bind(document);
    let createdIframes = 0;
    vi.spyOn(document, 'createElement').mockImplementation(((
      tagName: string,
      options?: ElementCreationOptions,
    ) => {
      if (String(tagName).toLowerCase() === 'iframe') createdIframes += 1;
      return originalCreateElement(tagName, options);
    }) as typeof document.createElement);

    // Simulate 12 animation frames rotating from 400x800 portrait to 800x400 landscape,
    // including bursts of multiple ResizeObserver callbacks inside a single frame.
    for (let frame = 1; frame <= 12; frame += 1) {
      const progress = frame / 12;
      const intermediateWidth = Math.round(400 + 400 * (progress - 0.03));
      const finalWidth = Math.round(400 + 400 * progress);
      const finalHeight = Math.round(800 - 400 * progress);
      viewportRect = new DOMRect(0, 0, finalWidth, finalHeight);

      for (const cb of [...resizeObservers]) {
        cb(
          [
            {
              contentRect: { width: intermediateWidth, height: finalHeight },
            } as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
        cb(
          [{ contentRect: { width: finalWidth, height: finalHeight } } as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }

    await new Promise<void>((resolve) => setTimeout(resolve, 40));

    expect(clearSpy).not.toHaveBeenCalled();
    expect(createdIframes).toBe(0);
    expect(serializerSpy).not.toHaveBeenCalled();
    expect(viewport.querySelectorAll('iframe')).toHaveLength(1);
    expect(viewport.querySelector('iframe')).toBe(initialIframe);
    expect(initialIframe.style.height).toBe('400px');

    // Verify Section.render caches serialized output until unload().
    const spineSection = (
      session as unknown as { book: { spine: { get: (index: number) => Section } } }
    ).book.spine.get(0);
    expect(typeof spineSection.output).toBe('string');
    const cachedOutput = await spineSection.render();
    expect(cachedOutput).toBe(spineSection.output);
    expect(serializerSpy).not.toHaveBeenCalled();

    session.destroy();
  });

  it('expands themed width synchronously after Themes.inject so initialCfi and cross-chapter jumps at 24px-34px drop 0 pages', async () => {
    const { blobUrl } = await createTestEpubBlobUrl({ paragraphCount: 60 });

    // Probe exact CFIs for deep paragraphs in Chapter 1 and Chapter 2.
    const probeSession = new ReaderSession(blobUrl);
    await probeSession.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      () => undefined,
      () => undefined,
    );
    const getActiveContents = () =>
      (
        probeSession as unknown as {
          rendition: {
            getContents: () => Array<{ document: Document; cfiFromRange: (r: Range) => string }>;
          };
        }
      ).rendition.getContents()[0]!;

    const ch1DeepCfi = cfiForElement(
      getActiveContents(),
      getActiveContents().document.getElementById('ch1-p54')!,
    );
    await probeSession.display('ch2.xhtml');
    const ch2DeepCfi = cfiForElement(
      getActiveContents(),
      getActiveContents().document.getElementById('ch2-p52')!,
    );
    probeSession.destroy();

    for (const fontSize of [24, 34]) {
      const scaledAppearance: Appearance = { ...defaultAppearance, fontSize };
      const persistedNavigations: ReaderLocation[] = [];
      const allLocations: ReaderLocation[] = [];

      const session = new ReaderSession(blobUrl);
      await session.open(
        viewport,
        ch1DeepCfi,
        null,
        null,
        scaledAppearance,
        (loc, origin) => {
          allLocations.push(loc);
          if (origin === 'navigation' || origin === 'link') {
            persistedNavigations.push(loc);
          }
        },
        () => undefined,
      );

      await vi.waitFor(() => {
        expect(allLocations.length).toBeGreaterThan(0);
      });

      const container = viewport.querySelector<HTMLElement>('.epub-container')!;
      const expectedCh1Column = Math.floor(53 / Math.max(1, Math.floor(6 * (16 / fontSize) ** 2)));
      expect(container.scrollLeft).toBe(expectedCh1Column * 400);
      expect(allLocations.at(-1)!.pageIndex).toBe(expectedCh1Column);

      // Jump across chapters to a deep CFI in Chapter 2 (annotations / bookmarks / search results).
      const jumped = await session.displayCfi(ch2DeepCfi);
      expect(jumped).toBe(true);

      await vi.waitFor(() => {
        expect(persistedNavigations.length).toBeGreaterThan(0);
      });

      const expectedCh2Column = Math.floor(51 / Math.max(1, Math.floor(6 * (16 / fontSize) ** 2)));
      expect(container.scrollLeft).toBe(expectedCh2Column * 400);
      const persistedCfiLocation = persistedNavigations.at(-1)!;
      expect(persistedCfiLocation.spineIndex).toBe(1);
      expect(persistedCfiLocation.pageIndex).toBe(expectedCh2Column);

      // Jump back to Chapter 1 and then jump via TOC fragment link ch2.xhtml#ch2-p48.
      await session.display('ch1.xhtml');
      await session.display('ch2.xhtml#ch2-p48');

      const expectedTocColumn = Math.floor(47 / Math.max(1, Math.floor(6 * (16 / fontSize) ** 2)));
      await vi.waitFor(() => {
        expect(persistedNavigations.at(-1)?.pageIndex).toBe(expectedTocColumn);
      });
      expect(container.scrollLeft).toBe(expectedTocColumn * 400);

      session.destroy();
    }
  });

  it('rewrites overlapping asset names 1.png and 11.png without 1blob: prefix corruption and clears cached URL maps on destroy', async () => {
    // Direct unit check on overlapping filenames in markup, srcset, and inline CSS.
    const direct = substituteResourceUrls(
      `<div style="background: url(&quot;11.png&quot;)"><img src="1.png"/><img src="11.png" srcset="1.png 1x, 11.png 2x"/></div>`,
      ['1.png', '11.png'],
      ['blob:http://localhost/one', 'blob:http://localhost/eleven'],
    );
    expect(direct).not.toContain('1blob:');
    expect(direct).toContain('src="blob:http://localhost/one"');
    expect(direct).toContain('src="blob:http://localhost/eleven"');
    expect(direct).toContain(
      'srcset="blob:http://localhost/one 1x, blob:http://localhost/eleven 2x"',
    );
    expect(direct).toContain('url(&quot;blob:http://localhost/eleven&quot;)');

    // End-to-end check through EPUB Resources.replaceCss + Resources.substitute + ReaderSession.
    const { blobUrl, blobContents } = await createTestEpubBlobUrl({
      paragraphCount: 8,
      overlappingAssets: true,
    });
    const session = new ReaderSession(blobUrl);
    await session.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      () => undefined,
      () => undefined,
    );

    const iframeDoc = viewport.querySelector('iframe')!.contentDocument!;
    const imgOneSrc = iframeDoc.getElementById('img-one')?.getAttribute('src') ?? '';
    const imgElevenSrc = iframeDoc.getElementById('img-eleven')?.getAttribute('src') ?? '';
    const imgElevenSrcset = iframeDoc.getElementById('img-eleven')?.getAttribute('srcset') ?? '';
    const imgNestedElevenSrc =
      iframeDoc.getElementById('img-nested-eleven')?.getAttribute('src') ?? '';
    const inlineBgStyle = iframeDoc.getElementById('inline-bg')?.getAttribute('style') ?? '';

    expect(imgOneSrc).toMatch(/^blob:/);
    expect(imgElevenSrc).toMatch(/^blob:/);
    expect(imgNestedElevenSrc).toMatch(/^blob:/);
    expect(imgOneSrc).not.toBe(imgElevenSrc);
    expect(imgElevenSrc).not.toBe(imgNestedElevenSrc);
    expect(imgElevenSrc).not.toContain('1blob:');
    expect(imgNestedElevenSrc).not.toContain('1blob:');
    expect(imgElevenSrcset).not.toContain('1blob:');
    expect(inlineBgStyle).not.toContain('1blob:');

    const resources = (
      session as unknown as {
        book: { resources: Resources & { _lookupCache?: Map<string, Map<string, string>> } };
      }
    ).book.resources;
    const cssIndex = resources.urls?.indexOf('book.css') ?? -1;
    expect(cssIndex).toBeGreaterThanOrEqual(0);
    const rewrittenCssUrl = resources.replacementUrls?.[cssIndex] ?? '';
    const rewrittenCssBlob = blobContents.get(rewrittenCssUrl);
    expect(rewrittenCssBlob).toBeDefined();
    const cssText = await rewrittenCssBlob!.text();
    expect(cssText).not.toContain('1blob:');
    expect(cssText).toContain(`url("${imgOneSrc}")`);
    expect(cssText).toContain(`url("${imgElevenSrc}")`);
    expect(cssText).toContain(`url("${imgNestedElevenSrc}")`);

    // Sanitized inline <style> in iframe head also preserves exact rewritten blob URLs.
    await vi.waitFor(() => {
      expect(iframeDoc.head.innerHTML).toContain(imgElevenSrc);
    });
    expect(iframeDoc.head.innerHTML).not.toContain('1blob:');
    expect(resources._lookupCache?.size ?? 0).toBeGreaterThan(0);

    session.destroy();
    expect(resources._lookupCache).toBeUndefined();
  });

  it('destroys 20 ReaderSession instances with 0 leaked window/document listeners and 0 retained sessions', async () => {
    const { blobUrl } = await createTestEpubBlobUrl({ paragraphCount: 12 });

    const windowListeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
    const documentListeners = new Map<string, Set<EventListenerOrEventListenerObject>>();

    const origWinAdd = window.addEventListener.bind(window);
    const origWinRemove = window.removeEventListener.bind(window);
    vi.spyOn(window, 'addEventListener').mockImplementation(
      (
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
      ) => {
        if (!listener) return;
        let set = windowListeners.get(type);
        if (!set) {
          set = new Set();
          windowListeners.set(type, set);
        }
        set.add(listener);
        origWinAdd(type, listener, options);
      },
    );
    vi.spyOn(window, 'removeEventListener').mockImplementation(
      (
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | EventListenerOptions,
      ) => {
        if (!listener) return;
        windowListeners.get(type)?.delete(listener);
        origWinRemove(type, listener, options);
      },
    );

    const origDocAdd = document.addEventListener.bind(document);
    const origDocRemove = document.removeEventListener.bind(document);
    vi.spyOn(document, 'addEventListener').mockImplementation(
      (
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
      ) => {
        if (!listener) return;
        let set = documentListeners.get(type);
        if (!set) {
          set = new Set();
          documentListeners.set(type, set);
        }
        set.add(listener);
        origDocAdd(type, listener, options);
      },
    );
    vi.spyOn(document, 'removeEventListener').mockImplementation(
      (
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | EventListenerOptions,
      ) => {
        if (!listener) return;
        documentListeners.get(type)?.delete(listener);
        origDocRemove(type, listener, options);
      },
    );

    // Also verify Stage.prototype.destroy removes lowercase orientationchange when directly registered.
    const standaloneStageContainer = document.createElement('div');
    document.body.appendChild(standaloneStageContainer);
    const stage = new (
      Stage as unknown as new (el: HTMLElement, settings: Record<string, unknown>) => Stage
    )(standaloneStageContainer, { width: '100%', height: '100%', resizeOnOrientationChange: true });
    (stage as unknown as { onResize: (fn: () => void) => void }).onResize(() => undefined);
    (stage as unknown as { onOrientationChange: (fn: () => void) => void }).onOrientationChange(
      () => undefined,
    );
    expect(windowListeners.get('orientationchange')?.size ?? 0).toBe(1);
    expect(windowListeners.get('resize')?.size ?? 0).toBe(1);
    stage.destroy();
    standaloneStageContainer.remove();
    expect(windowListeners.get('orientationchange')?.size ?? 0).toBe(0);
    expect(windowListeners.get('resize')?.size ?? 0).toBe(0);

    const sessionRefs: Array<WeakRef<ReaderSession>> = [];
    const hookSnapshots: Array<Record<string, { list?: () => unknown[] }>> = [];

    const openAndDestroyOnce = async (): Promise<void> => {
      const session = new ReaderSession(blobUrl);
      sessionRefs.push(new WeakRef(session));
      await session.open(
        viewport,
        null,
        null,
        null,
        defaultAppearance,
        () => undefined,
        () => undefined,
      );
      const hooks = (
        session as unknown as {
          rendition: { hooks: Record<string, { list?: () => unknown[] }> };
        }
      ).rendition.hooks;
      session.destroy();
      for (const hook of Object.values(hooks)) {
        expect(hook?.list?.() ?? []).toHaveLength(0);
      }
      hookSnapshots.push(hooks);
    };

    for (let index = 0; index < 20; index += 1) {
      await openAndDestroyOnce();
    }

    expect(hookSnapshots).toHaveLength(20);
    hookSnapshots.length = 0;

    expect(windowListeners.get('orientationchange')?.size ?? 0).toBe(0);
    expect(windowListeners.get('unload')?.size ?? 0).toBe(0);
    expect(windowListeners.get('resize')?.size ?? 0).toBe(0);
    expect(documentListeners.get('visibilitychange')?.size ?? 0).toBe(0);
    expect(viewport.querySelectorAll('iframe')).toHaveLength(0);

    const gcFn = (globalThis as { gc?: () => void }).gc;
    if (typeof gcFn === 'function') {
      for (let pass = 0; pass < 4; pass += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        gcFn();
      }
      const retained = sessionRefs.filter((ref) => ref.deref() !== undefined).length;
      expect(retained).toBe(0);
    }
  });

  it('buffers a ResizeObserver callback fired before rendition.started settles and applies the resized dimensions on open', async () => {
    const { blobUrl } = await createTestEpubBlobUrl({ paragraphCount: 6 });
    const session = new ReaderSession(blobUrl);

    const openPromise = session.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      () => undefined,
      () => undefined,
    );

    const renditionDuringOpen = (session as unknown as { rendition: { manager?: unknown } | null })
      .rendition;
    expect(renditionDuringOpen?.manager).toBeUndefined();

    // Simulate concurrent native ReaderChrome inset expansion before rendition.started resolves.
    viewportRect = new DOMRect(0, 0, 412, 891);
    expect(() => {
      for (const observerCallback of [...resizeObservers]) {
        observerCallback(
          [{ contentRect: { width: 412, height: 891 } } as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      }
    }).not.toThrow();

    await openPromise;

    const mountedIframe = viewport.querySelector('iframe');
    expect(mountedIframe).not.toBeNull();
    expect(mountedIframe!.style.height).toBe('891px');
    const expandedWidth = Number.parseFloat(mountedIframe!.style.width);
    expect(expandedWidth).toBeGreaterThanOrEqual(412);
    expect(expandedWidth % 412).toBe(0);

    session.destroy();
  });

  it('keeps advancing to Chapter Two when an immersive ResizeObserver callback fires mid-session.next() and before open reportLocation settles', async () => {
    const { blobUrl } = await createTestEpubBlobUrl({ paragraphCount: 2 });

    let holdReportLocationRaf = true;
    const heldRafQueue: FrameRequestCallback[] = [];
    const realSetTimeout = window.setTimeout.bind(window);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      if (holdReportLocationRaf && cb.toString().includes('emitLocated')) {
        heldRafQueue.push(cb);
        return heldRafQueue.length + 2000;
      }
      return realSetTimeout(() => cb(performance.now()), 0) as unknown as number;
    });

    const relocations: Array<{ loc: ReaderLocation; origin: string }> = [];
    const session = new ReaderSession(blobUrl);
    await session.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      (loc, origin) => relocations.push({ loc, origin }),
      () => undefined,
    );

    // Chapter 1 DOM is visible (1-page chapter), while open()'s reportLocation rAF has not fired yet.
    expect(viewport.querySelector('iframe')?.contentDocument?.body.textContent).toContain(
      'Chapter One',
    );
    expect(relocations).toHaveLength(0);

    // Pause DefaultViewManager.append right after DefaultViewManager.next() calls this.clear()
    // (so views.displayed() is empty) to fire the concurrent immersive ResizeObserver callback.
    const manager = (
      session as unknown as {
        rendition: {
          manager: DefaultViewManager & {
            append: (section: Section, forceRight?: boolean) => Promise<unknown>;
          };
        };
      }
    ).rendition.manager;
    Object.defineProperty(manager.container, 'offsetWidth', {
      configurable: true,
      get: () => Math.floor(viewport.getBoundingClientRect().width),
    });
    manager.container.scrollLeft = Math.max(0, manager.container.scrollWidth - 400);
    const originalAppend = manager.append.bind(manager);
    let releaseAppend!: () => void;
    const appendPaused = new Promise<void>((resolve) => {
      releaseAppend = resolve;
    });
    let notifyAppendEntered!: () => void;
    const appendEntered = new Promise<void>((resolve) => {
      notifyAppendEntered = resolve;
    });
    vi.spyOn(manager, 'append').mockImplementationOnce(async (section, forceRight) => {
      notifyAppendEntered();
      await appendPaused;
      return originalAppend(section, forceRight);
    });

    const nextPromise = session.next();
    await appendEntered;
    expect(manager.views.displayed()).toHaveLength(0);

    viewportRect = new DOMRect(0, 0, 412, 891);
    for (const observerCallback of [...resizeObservers]) {
      observerCallback(
        [{ contentRect: { width: 412, height: 891 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    }

    releaseAppend();
    holdReportLocationRaf = false;
    while (heldRafQueue.length > 0) {
      heldRafQueue.shift()?.(performance.now());
    }

    await nextPromise;
    await vi.waitFor(() => {
      expect(relocations.some((entry) => entry.loc.spineIndex === 1)).toBe(true);
    });

    const activeIframe = viewport.querySelector('iframe');
    expect(activeIframe).not.toBeNull();
    expect(activeIframe!.contentDocument?.body.textContent).toContain('Chapter Two');
    expect(activeIframe!.contentDocument?.body.textContent).not.toContain('Chapter One');
    expect(activeIframe!.style.height).toBe('891px');

    const latestRelocation = relocations.at(-1)!;
    expect(latestRelocation.loc.spineIndex).toBe(1);
    expect(latestRelocation.loc.href).toBe('ch2.xhtml');
    expect(latestRelocation.origin).toBe('navigation');

    session.destroy();
  });

  it('does not revert to Chapter One when ResizeObserver fires after session.next() mounts Chapter Two before reportLocation rAF runs', async () => {
    const { blobUrl } = await createTestEpubBlobUrl({ paragraphCount: 2 });

    let holdReportLocationRaf = false;
    const heldRafQueue: FrameRequestCallback[] = [];
    const realSetTimeout = window.setTimeout.bind(window);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      if (holdReportLocationRaf && cb.toString().includes('emitLocated')) {
        heldRafQueue.push(cb);
        return heldRafQueue.length + 3000;
      }
      return realSetTimeout(() => cb(performance.now()), 0) as unknown as number;
    });

    const relocations: Array<{ loc: ReaderLocation; origin: string }> = [];
    const session = new ReaderSession(blobUrl);
    await session.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      (loc, origin) => relocations.push({ loc, origin }),
      () => undefined,
    );

    // Wait for Chapter One's initial relocation so rendition.location & manager.location cache Chapter One.
    await vi.waitFor(() => {
      expect(relocations.some((entry) => entry.loc.spineIndex === 0)).toBe(true);
    });

    const manager = (
      session as unknown as {
        rendition: { manager: DefaultViewManager };
      }
    ).rendition.manager;
    Object.defineProperty(manager.container, 'offsetWidth', {
      configurable: true,
      get: () => Math.floor(viewport.getBoundingClientRect().width),
    });
    manager.container.scrollLeft = Math.max(0, manager.container.scrollWidth - 400);

    // Hold the reportLocation rAF for session.next() so ResizeObserver fires in the exact window
    // where Chapter Two is already displayed, _navigationCount is 0, and cached location is still Chapter One.
    holdReportLocationRaf = true;
    await session.next();

    expect(viewport.querySelector('iframe')?.contentDocument?.body.textContent).toContain(
      'Chapter Two',
    );

    viewportRect = new DOMRect(0, 0, 412, 891);
    for (const observerCallback of [...resizeObservers]) {
      observerCallback(
        [{ contentRect: { width: 412, height: 891 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    }

    holdReportLocationRaf = false;
    while (heldRafQueue.length > 0) {
      heldRafQueue.shift()?.(performance.now());
    }
    await new Promise<void>((resolve) => realSetTimeout(resolve, 20));

    const activeIframe = viewport.querySelector('iframe');
    expect(activeIframe).not.toBeNull();
    expect(activeIframe!.contentDocument?.body.textContent).toContain('Chapter Two');
    expect(activeIframe!.contentDocument?.body.textContent).not.toContain('Chapter One');
    expect(activeIframe!.style.height).toBe('891px');

    await vi.waitFor(() => {
      expect(relocations.at(-1)?.loc.spineIndex).toBe(1);
    });
    expect(relocations.at(-1)?.loc.href).toBe('ch2.xhtml');
    expect(relocations.at(-1)?.origin).toBe('navigation');

    session.destroy();
  });
});
