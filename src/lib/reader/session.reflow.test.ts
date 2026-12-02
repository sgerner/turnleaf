// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost:5173/" }

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAppearance, type Appearance } from './appearance';
import { ReaderSession, type ReaderLocation, type ReaderLocationOrigin } from './session';

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

function write16(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
}

function write32(bytes: Uint8Array, offset: number, value: number): void {
  write16(bytes, offset, value);
  write16(bytes, offset + 2, Math.floor(value / 0x10000));
}

function createStoredZip(entries: ZipEntry[]): Uint8Array {
  const encoded = entries.map((entry) => ({
    name: new TextEncoder().encode(entry.name),
    data: entry.data,
  }));
  const localBytes = encoded.reduce(
    (sum, entry) => sum + 30 + entry.name.length + entry.data.length,
    0,
  );
  const centralBytes = encoded.reduce((sum, entry) => sum + 46 + entry.name.length, 0);
  const out = new Uint8Array(localBytes + centralBytes + 22);
  const offsets: number[] = [];
  let cursor = 0;

  for (const entry of encoded) {
    offsets.push(cursor);
    write32(out, cursor, 0x04034b50);
    write16(out, cursor + 4, 20);
    write16(out, cursor + 26, entry.name.length);
    write32(out, cursor + 18, entry.data.length);
    write32(out, cursor + 22, entry.data.length);
    cursor += 30;
    out.set(entry.name, cursor);
    cursor += entry.name.length;
    out.set(entry.data, cursor);
    cursor += entry.data.length;
  }

  const centralStart = cursor;
  encoded.forEach((entry, index) => {
    write32(out, cursor, 0x02014b50);
    write16(out, cursor + 4, 20);
    write16(out, cursor + 6, 20);
    write32(out, cursor + 20, entry.data.length);
    write32(out, cursor + 24, entry.data.length);
    write16(out, cursor + 28, entry.name.length);
    write32(out, cursor + 42, offsets[index]!);
    cursor += 46;
    out.set(entry.name, cursor);
    cursor += entry.name.length;
  });

  write32(out, cursor, 0x06054b50);
  write16(out, cursor + 8, encoded.length);
  write16(out, cursor + 10, encoded.length);
  write32(out, cursor + 12, centralBytes);
  write32(out, cursor + 16, centralStart);
  return out;
}

function buildTestEpub(): Uint8Array {
  const enc = (text: string) => new TextEncoder().encode(text);
  const chapterOneParagraphs = Array.from({ length: 24 }, (_, idx) => {
    const num = idx + 1;
    const link =
      num === 1 ? ' <a id="note-link" href="chapter-2.xhtml#c2-p8">See note eight</a>.' : '';
    return `<p id="c1-p${num}">Chapter one paragraph ${String(num).padStart(2, '0')} carries steady prose across multiple paginated columns so font size, line height, and margin changes shift column boundaries predictably.${link}</p>`;
  }).join('\n');

  const chapterTwoParagraphs = Array.from({ length: 12 }, (_, idx) => {
    const num = idx + 1;
    return `<p id="c2-p${num}">Chapter two paragraph ${String(num).padStart(2, '0')} continues the second spine section with enough body copy to span several columns after navigation or link jumps.</p>`;
  }).join('\n');

  return createStoredZip([
    { name: 'mimetype', data: enc('application/epub+zip') },
    {
      name: 'META-INF/container.xml',
      data: enc(`<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`),
    },
    {
      name: 'OEBPS/content.opf',
      data: enc(`<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:uuid:turnleaf-reflow-test</dc:identifier>
    <dc:title>Reflow Test Book</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="css" href="styles/book.css" media-type="text/css"/>
    <item id="c1" href="chapter-1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="chapter-2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="c1"/>
    <itemref idref="c2"/>
  </spine>
</package>`),
    },
    {
      name: 'OEBPS/nav.xhtml',
      data: enc(`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body>
    <nav epub:type="toc">
      <ol>
        <li><a href="chapter-1.xhtml">Chapter One</a></li>
        <li><a href="chapter-2.xhtml">Chapter Two</a></li>
      </ol>
    </nav>
  </body>
</html>`),
    },
    {
      name: 'OEBPS/styles/book.css',
      data: enc('p { margin-top: 0; line-height: 1.5; }'),
    },
    {
      name: 'OEBPS/chapter-1.xhtml',
      data: enc(`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <title>Chapter One</title>
    <link rel="stylesheet" type="text/css" href="styles/book.css"/>
  </head>
  <body>
    ${chapterOneParagraphs}
  </body>
</html>`),
    },
    {
      name: 'OEBPS/chapter-2.xhtml',
      data: enc(`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head>
    <title>Chapter Two</title>
    <link rel="stylesheet" type="text/css" href="styles/book.css"/>
  </head>
  <body>
    ${chapterTwoParagraphs}
  </body>
</html>`),
    },
  ]);
}

interface ParagraphBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

function readStylesheetProperty(doc: Document, selector: string, prop: string): string {
  let matched = '';
  for (const sheet of Array.from(doc.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    for (const rule of Array.from(rules)) {
      const styleRule = rule as CSSStyleRule;
      if (styleRule.selectorText?.trim() === selector && styleRule.style) {
        const val = styleRule.style.getPropertyValue(prop);
        if (val) matched = val.trim();
        else {
          const match = styleRule.cssText.match(new RegExp(`${prop}\\s*:\\s*([^;!]+)`, 'i'));
          if (match?.[1]) matched = match[1].trim();
        }
      }
    }
  }
  return matched;
}

function computeDocumentLayout(doc: Document): {
  boxes: Map<Element, ParagraphBox>;
  totalWidth: number;
  pageHeight: number;
} {
  const win = doc.defaultView ?? window;
  const body = doc.body;
  const boxes = new Map<Element, ParagraphBox>();
  if (!body) return { boxes, totalWidth: 360, pageHeight: 600 };

  const bodyStyle = win.getComputedStyle(body);
  const pageWidth = parseFloat(body.style.width) || parseFloat(bodyStyle.width) || 360;
  const pageHeight = parseFloat(body.style.height) || parseFloat(bodyStyle.height) || 600;
  const padLeft =
    parseFloat(body.style.getPropertyValue('padding-left')) ||
    parseFloat(bodyStyle.paddingLeft) ||
    20;
  const padRight =
    parseFloat(body.style.getPropertyValue('padding-right')) ||
    parseFloat(bodyStyle.paddingRight) ||
    20;
  const padTop = parseFloat(body.style.getPropertyValue('padding-top')) || 20;
  const padBottom = parseFloat(body.style.getPropertyValue('padding-bottom')) || 20;
  const cssFontSize = parseFloat(readStylesheetProperty(doc, 'body', 'font-size'));
  const fontSize =
    (Number.isFinite(cssFontSize) && cssFontSize > 0 ? cssFontSize : 0) ||
    parseFloat(bodyStyle.fontSize) ||
    18;
  const cssLineHeight = parseFloat(readStylesheetProperty(doc, 'body', 'line-height'));
  const rawLineHeight =
    Number.isFinite(cssLineHeight) && cssLineHeight > 0
      ? cssLineHeight
      : parseFloat(bodyStyle.lineHeight);
  const lineHeightMultiplier =
    Number.isFinite(rawLineHeight) && rawLineHeight > 4
      ? rawLineHeight / fontSize
      : Number.isFinite(rawLineHeight) && rawLineHeight > 0
        ? rawLineHeight
        : 1.6;
  const cssParagraphMarginBottom = parseFloat(readStylesheetProperty(doc, 'p', 'margin-bottom'));

  const innerWidth = Math.max(80, pageWidth - padLeft - padRight);
  const innerHeight = Math.max(120, pageHeight - padTop - padBottom);
  const charsPerLine = Math.max(10, Math.floor(innerWidth / (fontSize * 0.55)));
  const linePx = fontSize * lineHeightMultiplier;

  let column = 0;
  let y = padTop;
  const blocks = Array.from(body.children);

  for (const block of blocks) {
    const blockStyle = win.getComputedStyle(block);
    const marginBottomEm =
      (block.localName === 'p' && Number.isFinite(cssParagraphMarginBottom)
        ? cssParagraphMarginBottom
        : parseFloat(blockStyle.marginBottom)) || 0;
    const spacingPx = marginBottomEm > 4 ? marginBottomEm : marginBottomEm * fontSize;
    const textLen = Math.max(1, (block.textContent ?? '').trim().length);
    const lines = Math.max(1, Math.ceil(textLen / charsPerLine));
    const height = Math.ceil(lines * linePx);

    if (y > padTop && y + height > padTop + innerHeight) {
      column += 1;
      y = padTop;
    }

    const left = column * pageWidth + padLeft;
    boxes.set(block, { left, top: y, width: innerWidth, height });
    y += height + spacingPx;
  }

  const totalWidth = (column + 1) * pageWidth;
  return { boxes, totalWidth, pageHeight };
}

function installRangeGeometry(RangeCtor: typeof Range): void {
  const resolveBlock = (node: Node | null): Element | null => {
    if (!node) return null;
    const doc = node.ownerDocument;
    if (!doc?.body) return null;
    let el = node.nodeType === 1 ? (node as Element) : node.parentElement;
    while (el && el.parentElement && el.parentElement !== doc.body) {
      el = el.parentElement;
    }
    return el?.parentElement === doc.body ? el : null;
  };

  RangeCtor.prototype.getClientRects = function (this: Range): DOMRectList {
    const doc = this.startContainer.ownerDocument;
    if (!doc?.body) return [] as unknown as DOMRectList;
    const { boxes, totalWidth, pageHeight } = computeDocumentLayout(doc);
    if (this.startContainer === doc.body && this.endContainer === doc.body) {
      if (this.startOffset === 0 && this.endOffset >= doc.body.childNodes.length) {
        const padLeft = parseFloat(doc.body.style.getPropertyValue('padding-left')) || 20;
        const padRight = parseFloat(doc.body.style.getPropertyValue('padding-right')) || 20;
        return [
          new DOMRect(padLeft, 0, Math.max(0, totalWidth - padLeft - padRight), pageHeight),
        ] as unknown as DOMRectList;
      }
      const selectedNodes = Array.from(doc.body.childNodes).slice(this.startOffset, this.endOffset);
      const selectedRects = selectedNodes
        .filter((node): node is Element => node.nodeType === 1)
        .map((el) => boxes.get(el))
        .filter((box): box is ParagraphBox => box !== undefined)
        .map((box) => new DOMRect(box.left, box.top, box.width, box.height));
      if (selectedRects.length > 0) return selectedRects as unknown as DOMRectList;
    }
    const startBlock = resolveBlock(this.startContainer);
    const endBlock = resolveBlock(this.endContainer);
    const blocks = Array.from(doc.body.children);
    const startIdx = startBlock ? blocks.indexOf(startBlock) : -1;
    const endIdx = endBlock ? blocks.indexOf(endBlock) : startIdx;
    if (startIdx >= 0) {
      const from = Math.min(startIdx, endIdx >= 0 ? endIdx : startIdx);
      const to = Math.max(startIdx, endIdx >= 0 ? endIdx : startIdx);
      const rects = blocks
        .slice(from, to + 1)
        .map((el) => boxes.get(el))
        .filter((box): box is ParagraphBox => box !== undefined)
        .map((box) => new DOMRect(box.left, box.top, box.width, box.height));
      if (rects.length > 0) return rects as unknown as DOMRectList;
    }
    return [new DOMRect(0, 0, totalWidth, pageHeight)] as unknown as DOMRectList;
  };

  RangeCtor.prototype.getBoundingClientRect = function (this: Range): DOMRect {
    const rects = Array.from(this.getClientRects());
    if (rects.length === 0) return new DOMRect(0, 0, 0, 0);
    const minLeft = Math.min(...rects.map((r) => r.left));
    const minTop = Math.min(...rects.map((r) => r.top));
    const maxRight = Math.max(...rects.map((r) => r.right));
    const maxBottom = Math.max(...rects.map((r) => r.bottom));
    return new DOMRect(minLeft, minTop, maxRight - minLeft, maxBottom - minTop);
  };
}

function installIframeGeometry(iframeWin: Window & typeof globalThis): void {
  const patched = iframeWin as Window & { __turnleafPatched?: boolean };
  if (patched.__turnleafPatched) return;
  patched.__turnleafPatched = true;
  iframeWin.scrollTo = () => {};

  const resolveBlock = (node: Node | null): Element | null => {
    if (!node) return null;
    const doc = node.ownerDocument;
    if (!doc?.body) return null;
    let el = node.nodeType === 1 ? (node as Element) : node.parentElement;
    while (el && el.parentElement && el.parentElement !== doc.body) {
      el = el.parentElement;
    }
    return el?.parentElement === doc.body ? el : null;
  };

  iframeWin.Element.prototype.getClientRects = function (this: Element): DOMRectList {
    const doc = this.ownerDocument;
    if (!doc?.body) return [] as unknown as DOMRectList;
    const { boxes, totalWidth, pageHeight } = computeDocumentLayout(doc);
    if (this === doc.body || this === doc.documentElement) {
      return [new DOMRect(0, 0, totalWidth, pageHeight)] as unknown as DOMRectList;
    }
    const block = resolveBlock(this);
    const box = block ? boxes.get(block) : undefined;
    if (!box) return [] as unknown as DOMRectList;
    return [new DOMRect(box.left, box.top, box.width, box.height)] as unknown as DOMRectList;
  };

  iframeWin.Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
    const rects = Array.from(this.getClientRects());
    return rects[0] ?? new DOMRect(0, 0, 0, 0);
  };

  installRangeGeometry(iframeWin.Range);
}

describe('ReaderSession unmocked epubjs reflow and resize anchoring', { timeout: 15_000 }, () => {
  const archive = buildTestEpub();
  const originalAppendChild = Node.prototype.appendChild;
  const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
  const originalRangeGetClientRects = Object.getOwnPropertyDescriptor(
    Range.prototype,
    'getClientRects',
  );
  const originalRangeGetBoundingClientRect = Object.getOwnPropertyDescriptor(
    Range.prototype,
    'getBoundingClientRect',
  );
  const originalWindowScrollTo = window.scrollTo;
  const originalScrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth');
  const originalScrollHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollHeight',
  );
  const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
  const originalClientHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'clientHeight',
  );
  const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
  const originalOffsetHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'offsetHeight',
  );
  const originalXhr = globalThis.XMLHttpRequest;
  const originalFetch = globalThis.fetch;

  let blobUrls: Map<string, Blob>;
  let resizeCallbacks: ResizeObserverCallback[];
  let activeSessions: ReaderSession[];
  let viewportWidth: number;
  let viewportHeight: number;
  let viewport: HTMLDivElement;

  function createSession(url = 'http://localhost/book.epub'): ReaderSession {
    const session = new ReaderSession(url);
    activeSessions.push(session);
    return session;
  }

  async function settleReader(passes = 5): Promise<void> {
    for (let i = 0; i < passes; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  function triggerViewportResize(width: number, height: number): void {
    viewportWidth = width;
    viewportHeight = height;
    for (const callback of resizeCallbacks) {
      callback([{ contentRect: { width, height } } as ResizeObserverEntry], {} as ResizeObserver);
    }
  }

  beforeEach(() => {
    blobUrls = new Map();
    resizeCallbacks = [];
    activeSessions = [];
    viewportWidth = 360;
    viewportHeight = 600;

    window.scrollTo = () => {};
    installRangeGeometry(window.Range);

    Node.prototype.appendChild = function <T extends Node>(this: Node, child: T): T {
      if (child instanceof HTMLIFrameElement) {
        const srcdoc = child.getAttribute('srcdoc');
        const onload = child.onload;
        child.onload = null;
        const appended = originalAppendChild.call(this, child) as T;
        if (child.contentWindow) {
          installIframeGeometry(child.contentWindow as Window & typeof globalThis);
        }
        if (srcdoc !== null && child.contentDocument) {
          child.contentDocument.open();
          child.contentDocument.write(srcdoc);
          child.contentDocument.close();
          if (child.contentWindow) {
            installIframeGeometry(child.contentWindow as Window & typeof globalThis);
          }
        }
        if (onload) {
          let fired = false;
          const runOnce = (ev: Event) => {
            if (fired || !child.isConnected || !child.contentDocument) return;
            fired = true;
            child.onload = null;
            onload.call(child, ev);
          };
          child.onload = runOnce;
          queueMicrotask(() => {
            runOnce(new Event('load'));
          });
        }
        return appended;
      }
      return originalAppendChild.call(this, child) as T;
    };

    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: (blob: Blob) => {
        const url = `blob:http://localhost/test-${blobUrls.size + 1}`;
        blobUrls.set(url, blob);
        return url;
      },
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: (url: string) => {
        blobUrls.delete(url);
      },
    });

    class TestXhr {
      readyState = 0;
      status = 0;
      responseType = '';
      response: unknown = null;
      responseXML: Document | null = null;
      withCredentials = false;
      onreadystatechange: (() => void) | null = null;
      onerror: ((err: unknown) => void) | null = null;
      private requestUrl = '';

      open(_method: string, url: string): void {
        this.requestUrl = url;
      }
      setRequestHeader(): void {}
      overrideMimeType(): void {}
      send(): void {
        queueMicrotask(() => {
          if (this.requestUrl.endsWith('.epub')) {
            this.status = 200;
            this.readyState = 4;
            this.response = archive.buffer.slice(
              archive.byteOffset,
              archive.byteOffset + archive.byteLength,
            );
            this.onreadystatechange?.();
          } else {
            this.status = 404;
            this.readyState = 4;
            this.onerror?.(new Error(`Not found: ${this.requestUrl}`));
          }
        });
      }
    }
    Object.assign(TestXhr, { DONE: 4 });
    globalThis.XMLHttpRequest = TestXhr as unknown as typeof XMLHttpRequest;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const href =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const blob = blobUrls.get(href);
      if (blob) {
        return new Response(await blob.text(), { status: 200 });
      }
      return new Response('p { margin-top: 0; line-height: 1.5; }', { status: 200 });
    }) as typeof fetch;

    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement) {
        if (this === viewport || this.classList.contains('epub-container')) {
          return parseFloat(this.style.width) > 0 && !this.style.width.endsWith('%')
            ? parseFloat(this.style.width)
            : viewportWidth;
        }
        return parseFloat(this.style.width) || 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this === viewport || this.classList.contains('epub-container')) {
          return parseFloat(this.style.height) > 0 && !this.style.height.endsWith('%')
            ? parseFloat(this.style.height)
            : viewportHeight;
        }
        return parseFloat(this.style.height) || 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return this.clientWidth;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.clientHeight;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList.contains('epub-container')) {
          const viewWidths = Array.from(this.querySelectorAll<HTMLElement>('.epub-view')).reduce(
            (sum, el) => sum + (parseFloat(el.style.width) || 0),
            0,
          );
          return Math.max(this.clientWidth, viewWidths);
        }
        return parseFloat(this.style.width) || this.clientWidth;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return Math.max(this.clientHeight, parseFloat(this.style.height) || 0);
      },
    });

    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement): DOMRect {
      if (this === viewport || this.classList.contains('epub-container')) {
        return new DOMRect(0, 0, this.clientWidth, this.clientHeight);
      }
      if (this.classList.contains('epub-view') || this instanceof HTMLIFrameElement) {
        const container = this.closest<HTMLElement>('.epub-container');
        const scrollLeft = container?.scrollLeft ?? 0;
        const w = parseFloat(this.style.width) || viewportWidth;
        const h = parseFloat(this.style.height) || viewportHeight;
        return new DOMRect(-scrollLeft, 0, w, h);
      }
      return originalGetBoundingClientRect.call(this);
    };

    viewport = document.createElement('div');
    document.body.append(viewport);
  });

  afterEach(() => {
    for (const session of activeSessions.splice(0)) {
      session.destroy();
    }
    viewport.remove();
    window.scrollTo = originalWindowScrollTo;
    if (originalRangeGetClientRects) {
      Object.defineProperty(Range.prototype, 'getClientRects', originalRangeGetClientRects);
    } else {
      Reflect.deleteProperty(Range.prototype, 'getClientRects');
    }
    if (originalRangeGetBoundingClientRect) {
      Object.defineProperty(
        Range.prototype,
        'getBoundingClientRect',
        originalRangeGetBoundingClientRect,
      );
    } else {
      Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
    }
    Node.prototype.appendChild = originalAppendChild;
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    if (originalScrollWidth) {
      Object.defineProperty(HTMLElement.prototype, 'scrollWidth', originalScrollWidth);
    }
    if (originalScrollHeight) {
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight);
    }
    if (originalClientWidth) {
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
    }
    if (originalClientHeight) {
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
    }
    if (originalOffsetWidth) {
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth);
    }
    if (originalOffsetHeight) {
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
    }
    globalThis.XMLHttpRequest = originalXhr;
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('expands multi-column iframe width before preserveCfi on large font jumps and pins reflowAnchorCfi across slider drags', async () => {
    const locations: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
    const session = createSession();
    await session.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      (location, origin) => locations.push({ location, origin }),
      () => {},
    );
    await settleReader();

    // Advance to the last page of Chapter 1 at 18px font size.
    const initialPages = locations.at(-1)!.location.pageCount;
    expect(initialPages).toBeGreaterThan(2);
    for (let step = 1; step < initialPages; step += 1) {
      await session.next();
      await settleReader();
    }

    const anchorPassage = session.getVisiblePassages()[0]!;
    expect(anchorPassage).toBeDefined();

    const preReflowContainer = viewport.querySelector<HTMLElement>('.epub-container')!;
    const preReflowScrollWidth = preReflowContainer.scrollWidth;
    const anchorStartCfi = locations.at(-1)!.location.cfi;
    const anchorPageIndex = locations.at(-1)!.location.pageIndex;

    // Large font jump (18px -> 32px) doubles column count; scrollLeft must exceed old scrollWidth without clamping.
    session.applyAppearance({ ...defaultAppearance, fontSize: 32 });
    await settleReader();

    expect(preReflowContainer.scrollWidth).toBeGreaterThan(preReflowScrollWidth);
    expect(preReflowContainer.scrollLeft).toBeGreaterThanOrEqual(preReflowScrollWidth);
    expect(
      session.getVisiblePassages().some((passage) => passage.text === anchorPassage.text),
    ).toBe(true);
    expect(locations.at(-1)?.origin).toBe('restore');

    // Simulate dragging font size across multiple steps and back to 18px without navigating: anchor must not drift.
    for (const fontSize of [20, 24, 28, 34, 26, 18]) {
      session.applyAppearance({ ...defaultAppearance, fontSize });
      await settleReader();
    }
    expect(locations.at(-1)?.location.cfi).toBe(anchorStartCfi);
    expect(locations.at(-1)?.location.pageIndex).toBe(anchorPageIndex);
    expect(
      session.getVisiblePassages().some((passage) => passage.text === anchorPassage.text),
    ).toBe(true);

    // Turning a page clears reflowAnchorCfi so subsequent reflows anchor to the new page.
    await session.previous();
    await settleReader();

    const navigatedCfi = locations.at(-1)!.location.cfi;
    const navigatedPageIndex = locations.at(-1)!.location.pageIndex;
    const navigatedPassage = session.getVisiblePassages()[0]!;
    expect(navigatedCfi).not.toBe(anchorStartCfi);

    session.applyAppearance({ ...defaultAppearance, fontSize: 24 });
    await settleReader();
    session.applyAppearance({ ...defaultAppearance, fontSize: 18 });
    await settleReader();
    expect(locations.at(-1)?.location.cfi).toBe(navigatedCfi);
    expect(locations.at(-1)?.location.pageIndex).toBe(navigatedPageIndex);

    session.destroy();
    viewport.innerHTML = '';

    // Re-open from the saved mid-chapter CFI and verify in-place #epubjs-inserted-css-turnleaf reflows preserve saved CFI and pageIndex.
    const reopenedLocations: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
    const reopenedSession = createSession();
    await reopenedSession.open(
      viewport,
      navigatedCfi,
      null,
      null,
      defaultAppearance,
      (location, origin) => reopenedLocations.push({ location, origin }),
      () => {},
    );
    await settleReader();

    expect(reopenedLocations.at(-1)?.location.cfi).toBe(navigatedCfi);
    expect(reopenedLocations.at(-1)?.location.pageIndex).toBe(navigatedPageIndex);
    expect(reopenedLocations.at(-1)?.origin).toBe('restore');

    reopenedSession.applyAppearance({
      ...defaultAppearance,
      fontSize: 28,
      lineHeight: 1.8,
      publisherStyles: false,
    });
    await settleReader();
    const reopenedDoc = viewport.querySelector('iframe')!.contentDocument!;
    expect(reopenedDoc.querySelectorAll('#epubjs-inserted-css-turnleaf')).toHaveLength(1);
    expect(
      reopenedSession
        .getVisiblePassages()
        .some((passage) => passage.text === navigatedPassage.text),
    ).toBe(true);

    reopenedSession.applyAppearance(defaultAppearance);
    await settleReader();
    expect(reopenedLocations.at(-1)?.location.cfi).toBe(navigatedCfi);
    expect(reopenedLocations.at(-1)?.location.pageIndex).toBe(navigatedPageIndex);
    expect(reopenedLocations.at(-1)?.origin).toBe('restore');

    reopenedSession.destroy();
  });

  it('keeps epub.js column gap at zero for outer-viewport margins, anchors multi-step margin resizes, and refreshes marks-pane highlight overlays across harden and reflows', async () => {
    const locations: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
    const session = createSession();
    const customAppearance: Appearance = { ...defaultAppearance, margin: 28 };
    await session.open(
      viewport,
      null,
      null,
      null,
      customAppearance,
      (location, origin) => locations.push({ location, origin }),
      () => {},
    );
    await settleReader();

    const iframe = viewport.querySelector('iframe')!;
    const body = iframe.contentDocument!.body;
    expect(body.style.getPropertyValue('padding-left')).toBe('0px');
    expect(body.style.getPropertyPriority('padding-left')).toBe('important');
    expect(body.style.getPropertyValue('padding-right')).toBe('0px');
    expect(body.style.getPropertyPriority('padding-right')).toBe('important');
    expect(body.style.getPropertyValue('column-gap')).toBe('0px');

    // Highlight paragraph 2 on page 1 and verify marks-pane renders an SVG rect.
    const passages = session.getVisiblePassages();
    expect(passages.length).toBeGreaterThanOrEqual(2);
    const highlighted = passages[1]!;
    session.updateHighlights([{ cfi: highlighted.cfi }]);
    await settleReader();

    const readHighlightRect = () => {
      const rect = viewport.querySelector<SVGRectElement>('svg g.turnleaf-highlight rect');
      expect(rect).not.toBeNull();
      return {
        x: Number(rect!.getAttribute('x')),
        y: Number(rect!.getAttribute('y')),
        width: Number(rect!.getAttribute('width')),
        height: Number(rect!.getAttribute('height')),
      };
    };

    const beforeRect = readHighlightRect();
    expect(beforeRect.width).toBeGreaterThan(0);
    expect(beforeRect.height).toBeGreaterThan(0);

    // 1. In-place typography reflow updates vertical highlight rect position via pane.render().
    session.applyAppearance({
      ...customAppearance,
      paragraphSpacing: 1.1,
      lineHeight: 1.7,
    });
    await settleReader();

    const reflowRect = readHighlightRect();
    expect(reflowRect.y).toBeGreaterThan(beforeRect.y);

    // 2. Outer-viewport margin resize (360 -> 272) narrows highlight rect width while keeping iframe gap at 0.
    triggerViewportResize(272, 600);
    await settleReader();

    const resizedBody = viewport.querySelector('iframe')!.contentDocument!.body;
    expect(resizedBody.style.getPropertyValue('padding-left')).toBe('0px');
    expect(resizedBody.style.getPropertyValue('padding-right')).toBe('0px');
    expect(resizedBody.style.getPropertyValue('column-gap')).toBe('0px');

    const resizedRect = readHighlightRect();
    expect(resizedRect.width).toBeLessThan(beforeRect.width);

    // Reset to default appearance and viewport width, advance to the last page of Chapter 1,
    // and verify multi-step outer-viewport margin resizes preserve saved CFI and page position.
    triggerViewportResize(360, 600);
    session.applyAppearance(defaultAppearance);
    await settleReader();

    const totalPages = locations.at(-1)!.location.pageCount;
    expect(totalPages).toBeGreaterThan(2);
    while (locations.at(-1)!.location.pageIndex < totalPages - 1) {
      await session.next();
      await settleReader();
    }

    const anchorLocation = locations.at(-1)!.location;
    const anchorPassage = session.getVisiblePassages()[0]!;
    expect(anchorPassage).toBeDefined();

    for (const width of [312, 280, 248, 300, 360]) {
      triggerViewportResize(width, 600);
      await settleReader();
      expect(locations.at(-1)?.origin).toBe('restore');
      expect(
        session.getVisiblePassages().some((passage) => passage.text === anchorPassage.text),
      ).toBe(true);
    }

    expect(locations.at(-1)?.location.cfi).toBe(anchorLocation.cfi);
    expect(locations.at(-1)?.location.pageIndex).toBe(anchorLocation.pageIndex);

    session.destroy();
  });

  it('prevents blank views on immediate post-open resize and preserves Chapter 2, page turns, and link jumps across resizes', async () => {
    const locations: Array<{
      location: ReaderLocation;
      origin: ReaderLocationOrigin;
      returnTarget?: { cfi: string; href: string };
    }> = [];
    const session = createSession();
    await session.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      (location, origin, returnTarget) =>
        locations.push(returnTarget ? { location, origin, returnTarget } : { location, origin }),
      () => {},
    );

    // open() seeds initial location synchronously as 'restore'; immediate resize before RAF never leaves blank views.
    expect(locations.every((entry) => entry.origin === 'restore')).toBe(true);
    triggerViewportResize(412, 732);
    await settleReader();

    expect(viewport.querySelectorAll('.epub-view').length).toBeGreaterThan(0);
    expect(locations.length).toBeGreaterThan(0);
    expect(locations.at(-1)?.location.href).toContain('chapter-1.xhtml');

    // Navigate to Chapter 2 via TOC href, then fire window resize (Stage listener) BEFORE ResizeObserver and BEFORE reportLocation's RAF fires.
    const pendingChapterTwoDisplay = session.display('chapter-2.xhtml');
    expect(locations.at(-1)?.location.href).toContain('chapter-1.xhtml');

    viewportWidth = 480;
    viewportHeight = 640;
    window.dispatchEvent(new Event('resize'));
    triggerViewportResize(480, 640);
    await pendingChapterTwoDisplay;
    await settleReader();

    expect(locations.at(-1)?.location.href).toContain('chapter-2.xhtml');
    expect(
      locations.some(
        (entry) => entry.location.href.includes('chapter-2.xhtml') && entry.origin === 'navigation',
      ),
    ).toBe(true);

    // Return to Chapter 1, turn to page 2 via next(), and resize before reportLocation RAF settles.
    await session.display('chapter-1.xhtml');
    await settleReader();

    const pageOneCfi = locations.at(-1)!.location.cfi;
    locations.length = 0;
    await session.next();
    const pageTwoFirstPassage = session.getVisiblePassages()[0]!;
    expect(pageTwoFirstPassage).toBeDefined();

    triggerViewportResize(360, 560);
    await settleReader();

    expect(locations.at(-1)?.location.cfi).not.toBe(pageOneCfi);
    expect(locations.some((entry) => entry.origin === 'navigation')).toBe(true);
    expect(
      session.getVisiblePassages().some((passage) => passage.text === pageTwoFirstPassage.text),
    ).toBe(true);

    // Return to Chapter 1 page 1, click internal link to chapter-2.xhtml#c2-p8, and resize before reportLocation RAF settles.
    await session.display('chapter-1.xhtml');
    await settleReader();

    const chapterOneIframe = viewport.querySelector('iframe')!;
    const noteLink = chapterOneIframe.contentDocument!.getElementById(
      'note-link',
    ) as HTMLAnchorElement;
    expect(noteLink).not.toBeNull();
    const heldRafCallbacks: FrameRequestCallback[] = [];
    const realRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      heldRafCallbacks.push(callback);
      return heldRafCallbacks.length;
    }) as typeof requestAnimationFrame;

    try {
      const clickEvent = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
      });
      // jsdom skips IDL onclick handlers inside sandbox="allow-same-origin" iframes even when registered from the parent realm.
      noteLink.onclick?.call(noteLink, clickEvent as PointerEvent);
      noteLink.dispatchEvent(clickEvent);

      // Wait until epub.js displays Chapter 2 and scrolls to #c2-p8 while reportLocation's RAF is still pending.
      await vi.waitFor(
        () => {
          const currentIframe = viewport.querySelector('iframe');
          const container = viewport.querySelector<HTMLElement>('.epub-container');
          expect(currentIframe?.contentDocument?.getElementById('c2-p8')).not.toBeNull();
          expect(container?.scrollLeft ?? 0).toBeGreaterThan(0);
        },
        { interval: 1 },
      );

      triggerViewportResize(430, 820);

      // Deterministically wait for onResized's display() to queue its second reportLocation RAF so both RAFs flush in one frame.
      await vi.waitFor(
        () => {
          const resizedView = viewport.querySelector<HTMLElement>('.epub-view');
          expect(resizedView?.style.height).toBe('820px');
          expect(heldRafCallbacks.length).toBeGreaterThanOrEqual(2);
        },
        { interval: 1 },
      );
    } finally {
      globalThis.requestAnimationFrame = realRaf;
      for (const callback of heldRafCallbacks) {
        realRaf(callback);
      }
    }
    await settleReader();

    expect(locations.at(-1)?.location.href).toContain('chapter-2.xhtml');
    const linkEvents = locations.filter((entry) => entry.origin === 'link');
    expect(linkEvents).toHaveLength(1);
    expect(linkEvents[0]?.location.href).toContain('chapter-2.xhtml');
    expect(linkEvents[0]?.returnTarget?.href).toContain('chapter-1.xhtml');
    expect(
      session
        .getVisiblePassages()
        .some((passage) => passage.text.includes('Chapter two paragraph 08')),
    ).toBe(true);

    session.destroy();
  });

  it('preserves Chapter 2 navigation origin and offline CFI restore across pre-RAF relocations and multi-frame viewport resizes', async () => {
    const locations: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
    const heldLocationRafs: FrameRequestCallback[] = [];
    const realRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      if (callback.name.includes('reportedLocationAfterRAF')) {
        heldLocationRafs.push(callback);
        return heldLocationRafs.length;
      }
      return realRaf(callback);
    }) as typeof requestAnimationFrame;

    const firstSession = createSession();
    let pageOneInitialCfi = '';
    try {
      await firstSession.open(
        viewport,
        null,
        null,
        null,
        defaultAppearance,
        (location, origin) => locations.push({ location, origin }),
        () => {},
      );

      // Simulate Android ReaderChrome inset resize arriving before Chapter 1's initial reportLocation RAF runs.
      expect(locations.every((entry) => entry.origin === 'restore')).toBe(true);
      triggerViewportResize(360, 620);
      await settleReader(3);
      expect(locations.every((entry) => entry.origin === 'restore')).toBe(true);

      // User navigates before Chapter 1 page 1's initial reportLocation RAF has run.
      const firstTurn = firstSession.next();

      // Flush Chapter 1 page 1's stale pre-navigation RAF before next() settles: it must NOT steal origin='navigation'.
      for (const cb of heldLocationRafs.splice(0)) {
        cb(performance.now());
      }
      await firstTurn;
    } finally {
      globalThis.requestAnimationFrame = realRaf;
      for (const cb of heldLocationRafs.splice(0)) {
        realRaf(cb);
      }
    }
    await settleReader();

    expect(locations.length).toBeGreaterThanOrEqual(2);
    pageOneInitialCfi = locations[0]!.location.cfi;
    expect(
      locations
        .filter((entry) => entry.location.cfi === pageOneInitialCfi)
        .every((entry) => entry.origin === 'restore'),
    ).toBe(true);
    const firstTurnPersisted = locations.filter((entry) => entry.origin !== 'restore');
    expect(firstTurnPersisted.length).toBeGreaterThan(0);
    expect(firstTurnPersisted.at(-1)?.origin).toBe('navigation');
    expect(firstTurnPersisted.at(-1)?.location.cfi).not.toBe(pageOneInitialCfi);

    // Advance to the last page of Chapter 1, then turn into Chapter 2 while multi-frame viewport resizes fire.
    while (
      locations.at(-1)!.location.href.includes('chapter-1.xhtml') &&
      locations.at(-1)!.location.pageIndex + 1 < locations.at(-1)!.location.pageCount
    ) {
      await firstSession.next();
      await settleReader();
    }
    expect(locations.at(-1)?.location.href).toContain('chapter-1.xhtml');

    locations.length = 0;
    const crossChapterTurn = firstSession.next();
    triggerViewportResize(360, 650);
    await new Promise((resolve) => setTimeout(resolve, 10));
    triggerViewportResize(360, 680);
    await crossChapterTurn;
    await settleReader(8);

    const navigationEvents = locations.filter((entry) => entry.origin === 'navigation');
    expect(navigationEvents.length).toBeGreaterThan(0);
    expect(navigationEvents.every((entry) => entry.location.href.includes('chapter-2.xhtml'))).toBe(
      true,
    );
    const savedChapterTwoCfi = navigationEvents.at(-1)!.location.cfi;
    expect(savedChapterTwoCfi).toContain('/6/4!');

    firstSession.destroy();
    viewport.innerHTML = '';

    // Simulate offline app restart restoring savedChapterTwoCfi while multi-frame ReaderChrome resizes fire.
    viewportWidth = 360;
    viewportHeight = 600;
    const restoredLocations: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
    const restartedSession = createSession();
    await restartedSession.open(
      viewport,
      savedChapterTwoCfi,
      null,
      null,
      defaultAppearance,
      (location, origin) => restoredLocations.push({ location, origin }),
      () => {},
    );

    // Fire back-to-back viewport resizes immediately after open() resolves, before reportLocation's RAF runs.
    expect(restoredLocations.every((entry) => entry.origin === 'restore')).toBe(true);
    triggerViewportResize(360, 640);
    triggerViewportResize(360, 680);
    await settleReader(8);

    expect(restoredLocations.length).toBeGreaterThan(0);
    expect(restoredLocations.at(-1)?.location.href).toContain('chapter-2.xhtml');
    expect(restoredLocations.every((entry) => entry.origin === 'restore')).toBe(true);
    expect(
      restartedSession
        .getVisiblePassages()
        .some((passage) => passage.text.includes('Chapter two paragraph 01')),
    ).toBe(true);

    // Verify a no-op previous() at the very start of Chapter 1 clears userNavigationPending so subsequent reflows work.
    await restartedSession.display('chapter-1.xhtml');
    await settleReader();
    expect(restoredLocations.at(-1)?.location.href).toContain('chapter-1.xhtml');

    await restartedSession.previous();
    await settleReader();

    restartedSession.applyAppearance({ ...defaultAppearance, fontSize: 30 });
    await settleReader();
    const chapterOneIframe = viewport.querySelector('iframe')!;
    expect(
      readStylesheetProperty(chapterOneIframe.contentDocument!, 'body', 'font-size'),
    ).toContain('30px');

    // Verify a mid-load TOC display('chapter-2.xhtml') interrupted while its view is mounting retries cleanly on resize.
    let releaseFirstHarden!: () => void;
    let notifyHardenEntered!: () => void;
    const hardenEntered = new Promise<void>((resolve) => {
      notifyHardenEntered = resolve;
    });
    const sessionWithHarden = restartedSession as unknown as {
      harden: (contents: unknown) => Promise<void>;
      pendingViewWaits: Set<() => void>;
    };
    const originalHarden = sessionWithHarden.harden.bind(restartedSession);
    vi.spyOn(sessionWithHarden, 'harden').mockImplementationOnce(async (contents: unknown) => {
      notifyHardenEntered();
      await new Promise<void>((resolve) => {
        releaseFirstHarden = resolve;
      });
      return originalHarden(contents);
    });

    const midLoadTocDisplay = restartedSession.display('chapter-2.xhtml');
    await hardenEntered;
    expect(sessionWithHarden.pendingViewWaits.size).toBeGreaterThan(0);

    triggerViewportResize(480, 620);
    releaseFirstHarden();
    await midLoadTocDisplay;
    await settleReader(8);

    expect(restoredLocations.at(-1)?.location.href).toContain('chapter-2.xhtml');
    expect(
      restoredLocations.some(
        (entry) => entry.location.href.includes('chapter-2.xhtml') && entry.origin === 'navigation',
      ),
    ).toBe(true);

    restartedSession.destroy();
  });

  it('bounds repeated mid-load resize aborts and settles cleanly when superseded by a newer navigation', async () => {
    const locations: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
    const session = createSession();
    await session.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      (location, origin) => locations.push({ location, origin }),
      () => {},
    );
    await settleReader();

    // Advance to page 2 of Chapter 1 so we have a distinct target CFI for superseding navigation.
    await session.next();
    await settleReader();
    const chapterOnePageTwoCfi = locations.at(-1)!.location.cfi;
    await session.previous();
    await settleReader();
    const chapterOneStartCfi = locations.at(-1)!.location.cfi;
    expect(chapterOnePageTwoCfi).not.toBe(chapterOneStartCfi);

    const sessionInternal = session as unknown as {
      harden: (contents: { document: Document }) => Promise<void>;
      queuedAbortableDisplayDepth: number;
    };
    const originalHarden = sessionInternal.harden.bind(session);

    let chapterTwoHardenCalls = 0;
    const heldHardenGates: Array<() => void> = [];
    let notifyChapterTwoHarden: ((count: number) => void) | null = null;
    let holdChapterTwoHarden = true;

    const waitForChapterTwoHarden = (expectedCount: number) =>
      new Promise<void>((resolve) => {
        if (chapterTwoHardenCalls >= expectedCount) {
          resolve();
          return;
        }
        notifyChapterTwoHarden = (count) => {
          if (count >= expectedCount) {
            notifyChapterTwoHarden = null;
            resolve();
          }
        };
      });

    vi.spyOn(sessionInternal, 'harden').mockImplementation(async (contents) => {
      const isChapterTwo = contents.document.getElementById('c2-p1') !== null;
      if (isChapterTwo && holdChapterTwoHarden && sessionInternal.queuedAbortableDisplayDepth > 0) {
        chapterTwoHardenCalls += 1;
        const count = chapterTwoHardenCalls;
        await new Promise<void>((resolve) => {
          heldHardenGates.push(resolve);
          notifyChapterTwoHarden?.(count);
        });
      }
      return originalHarden(contents);
    });

    // 1. Repeated resize aborts during sustained viewport changes settle deterministically after 1 + 3 attempts.
    locations.length = 0;
    const attempt1 = waitForChapterTwoHarden(1);
    const boundedNav = session.display('chapter-2.xhtml');
    await attempt1;

    for (const [idx, width] of [400, 430, 460].entries()) {
      const nextAttempt = waitForChapterTwoHarden(idx + 2);
      triggerViewportResize(width, 620);
      heldHardenGates.splice(0).forEach((release) => release());
      await nextAttempt;
    }
    expect(chapterTwoHardenCalls).toBe(4);

    // 4th resize abort hits MAX_RESIZE_ABORT_RETRIES and restores Chapter 1 instead of looping unboundedly.
    triggerViewportResize(490, 620);
    heldHardenGates.splice(0).forEach((release) => release());
    await expect(boundedNav).resolves.toBeUndefined();
    await settleReader(6);

    expect(chapterTwoHardenCalls).toBe(4);
    expect(locations.at(-1)?.location.href).toContain('chapter-1.xhtml');
    expect(locations.at(-1)?.origin).toBe('restore');

    // Additional viewport resize does not restart Chapter 2 navigation.
    triggerViewportResize(510, 620);
    await settleReader(6);
    expect(chapterTwoHardenCalls).toBe(4);

    // 2. Repeated resize aborts followed by a newer navigation superseding the old one.
    chapterTwoHardenCalls = 0;
    locations.length = 0;

    const staleAttempt1 = waitForChapterTwoHarden(1);
    const staleNav = session.display('chapter-2.xhtml');
    await staleAttempt1;

    const staleAttempt2 = waitForChapterTwoHarden(2);
    triggerViewportResize(480, 620);
    heldHardenGates.splice(0).forEach((release) => release());
    await staleAttempt2;

    const staleAttempt3 = waitForChapterTwoHarden(3);
    triggerViewportResize(360, 600);
    heldHardenGates.splice(0).forEach((release) => release());
    await staleAttempt3;

    // Supersede 'chapter-2.xhtml' with displayCfi(chapterOnePageTwoCfi) while attempt 3 is in flight.
    holdChapterTwoHarden = false;
    const supersedingNav = session.displayCfi(chapterOnePageTwoCfi);
    await expect(staleNav).resolves.toBeUndefined();
    heldHardenGates.splice(0).forEach((release) => release());

    await expect(supersedingNav).resolves.toBe(true);
    await settleReader(6);

    expect(chapterTwoHardenCalls).toBe(3);
    expect(locations.some((entry) => entry.location.href.includes('chapter-2.xhtml'))).toBe(false);
    const navEvents = locations.filter((entry) => entry.origin === 'navigation');
    expect(navEvents).toHaveLength(1);
    expect(navEvents[0]?.location.cfi).toBe(chapterOnePageTwoCfi);
    expect(locations.at(-1)?.location.cfi).toBe(chapterOnePageTwoCfi);

    session.destroy();
  });
});
