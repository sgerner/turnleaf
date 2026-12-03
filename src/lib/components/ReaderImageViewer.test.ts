// @vitest-environment jsdom

import { crc32 } from 'node:zlib';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReaderSession, type ReaderIllustration } from '../reader/session';
import ReaderImageViewer from './ReaderImageViewer.svelte';

if (typeof Element.prototype.animate !== 'function') {
  Element.prototype.animate = function animateStub() {
    let canceled = false;
    let finishHandler: ((event: AnimationPlaybackEvent) => void) | null = null;
    const animation = {
      currentTime: 0,
      cancel() {
        canceled = true;
      },
      finish() {
        if (!canceled) finishHandler?.(new Event('finish') as AnimationPlaybackEvent);
      },
      get onfinish() {
        return finishHandler;
      },
      set onfinish(handler: ((event: AnimationPlaybackEvent) => void) | null) {
        finishHandler = handler;
        if (handler) {
          queueMicrotask(() => {
            if (!canceled && finishHandler === handler) {
              handler(new Event('finish') as AnimationPlaybackEvent);
            }
          });
        }
      },
    };
    return animation as unknown as Animation;
  };
}

function parsePanTransform(transform: string): { x: number; y: number } {
  const match = transform.match(
    /translate3d\(calc\(-50%\s*([+-])\s*(-?\d+(?:\.\d+)?)px\),\s*calc\(-50%\s*([+-])\s*(-?\d+(?:\.\d+)?)px\),\s*0(?:px)?\)/,
  );
  if (!match) throw new Error(`Unexpected transform format: ${transform}`);
  const xSign = match[1] === '-' ? -1 : 1;
  const ySign = match[3] === '-' ? -1 : 1;
  return {
    x: xSign * Number.parseFloat(match[2]!) || 0,
    y: ySign * Number.parseFloat(match[4]!) || 0,
  };
}

describe('ReaderImageViewer', () => {
  let target: HTMLDivElement;
  let mounted: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    document.body.innerHTML = '';
    target = document.createElement('div');
    document.body.appendChild(target);
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 844,
    });
  });

  afterEach(() => {
    if (mounted) {
      unmount(mounted);
      mounted = null;
    }
    vi.restoreAllMocks();
  });

  it('zooms to 100% and beyond, pans to all four corners, supports pinch zoom, and renders plain-text captions', async () => {
    const onClose = vi.fn();
    const illustration: ReaderIllustration = {
      src: 'blob:test-illustration',
      alt: 'Detailed schematic of the main gearbox assembly',
      caption: 'Figure 4.3: Main gearbox assembly.',
      naturalWidth: 1600,
      naturalHeight: 1200,
      revokeOnClose: true,
    };

    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList?.contains('viewer-stage')) {
        return new DOMRect(0, 60, 390, 660);
      }
      return originalGetBoundingClientRect.call(this);
    });

    mounted = mount(ReaderImageViewer, {
      target,
      props: {
        illustration,
        onClose,
      },
    });
    await tick();
    flushSync();

    const dialog = target.querySelector<HTMLElement>('#reader-image-viewer[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('aria-modal')).toBe('true');

    // Caption and alt text rendered as plain strings
    const captionFooter = target.querySelector<HTMLElement>('#reader-image-viewer-caption');
    expect(captionFooter).not.toBeNull();
    expect(captionFooter!.textContent).toContain('Figure 4.3: Main gearbox assembly.');
    expect(captionFooter!.textContent).toContain('Detailed schematic of the main gearbox assembly');

    const img = target.querySelector<HTMLImageElement>('.viewer-image')!;
    const stage = target.querySelector<HTMLDivElement>('.viewer-stage')!;
    const fitBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Fit illustration to screen"]',
    )!;
    const actualBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Show illustration at 100% actual size"]',
    )!;
    const zoomInBtn = target.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!;
    const closeBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Close illustration viewer"]',
    )!;

    // Initial Fit state: 390 / 1600 = 0.24375 (~24%), rendered width = 390px
    expect(fitBtn.getAttribute('aria-pressed')).toBe('true');
    expect(actualBtn.getAttribute('aria-pressed')).toBe('false');
    expect(Number.parseFloat(img.style.width)).toBeCloseTo(390, 1);

    // Zoom to 100% natural size (1600x1200)
    actualBtn.click();
    flushSync();
    expect(actualBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fitBtn.getAttribute('aria-pressed')).toBe('false');
    expect(img.style.width).toBe('1600px');
    expect(img.style.height).toBe('1200px');
    expect(target.querySelector('[role="status"]')?.textContent?.trim()).toBe('100%');

    // Pan to all four corners at 100% (maxPanX = (1600 - 390)/2 = 605, maxPanY = (1200 - 660)/2 = 270)
    const dragBy = (dx: number, dy: number) => {
      const down = new Event('pointerdown', { bubbles: true });
      Object.assign(down, {
        pointerId: 1,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 300,
      });
      stage.dispatchEvent(down);
      const move = new Event('pointermove', { bubbles: true });
      Object.assign(move, {
        pointerId: 1,
        pointerType: 'touch',
        button: 0,
        clientX: 200 + dx,
        clientY: 300 + dy,
      });
      stage.dispatchEvent(move);
      const up = new Event('pointerup', { bubbles: true });
      Object.assign(up, {
        pointerId: 1,
        pointerType: 'touch',
        button: 0,
        clientX: 200 + dx,
        clientY: 300 + dy,
      });
      stage.dispatchEvent(up);
      flushSync();
    };

    // Top-left corner (+605, +270)
    dragBy(1000, 1000);
    expect(parsePanTransform(img.style.transform)).toEqual({ x: 605, y: 270 });

    // Top-right corner (-605, +270)
    dragBy(-2000, 200);
    expect(parsePanTransform(img.style.transform)).toEqual({ x: -605, y: 270 });

    // Bottom-right corner (-605, -270)
    dragBy(-200, -1000);
    expect(parsePanTransform(img.style.transform)).toEqual({ x: -605, y: -270 });

    // Bottom-left corner (+605, -270)
    dragBy(2000, -200);
    expect(parsePanTransform(img.style.transform)).toEqual({ x: 605, y: -270 });

    // Zoom in further via toolbar button
    zoomInBtn.click();
    flushSync();
    expect(Number.parseFloat(img.style.width)).toBeGreaterThan(1600);

    // Reset to Fit, then two-finger pinch-to-zoom
    fitBtn.click();
    flushSync();
    expect(fitBtn.getAttribute('aria-pressed')).toBe('true');

    const p1Down = new Event('pointerdown', { bubbles: true });
    Object.assign(p1Down, { pointerId: 10, pointerType: 'touch', clientX: 145, clientY: 390 });
    const p2Down = new Event('pointerdown', { bubbles: true });
    Object.assign(p2Down, { pointerId: 11, pointerType: 'touch', clientX: 245, clientY: 390 });
    stage.dispatchEvent(p1Down);
    stage.dispatchEvent(p2Down);

    // Spread fingers 3x wider (100px -> 300px)
    const p1Move = new Event('pointermove', { bubbles: true });
    Object.assign(p1Move, { pointerId: 10, pointerType: 'touch', clientX: 45, clientY: 390 });
    const p2Move = new Event('pointermove', { bubbles: true });
    Object.assign(p2Move, { pointerId: 11, pointerType: 'touch', clientX: 345, clientY: 390 });
    stage.dispatchEvent(p1Move);
    stage.dispatchEvent(p2Move);
    flushSync();

    expect(Number.parseFloat(img.style.width)).toBeCloseTo(390 * 3, 0);

    const p1Up = new Event('pointerup', { bubbles: true });
    Object.assign(p1Up, { pointerId: 10, pointerType: 'touch', clientX: 45, clientY: 390 });
    const p2Up = new Event('pointerup', { bubbles: true });
    Object.assign(p2Up, { pointerId: 11, pointerType: 'touch', clientX: 345, clientY: 390 });
    stage.dispatchEvent(p1Up);
    stage.dispatchEvent(p2Up);

    // Focus trap & Escape dismissal
    closeBtn.focus();
    dialog!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('renders a zoomed <svg> figure with a sanitized base64 data:image/svg+xml nested <image> asset', async () => {
    const buildStoredArchive = (entries: Array<[string, string | Uint8Array]>): ArrayBuffer => {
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
        central.writeUInt32LE(checksum, 16);
        central.writeUInt32LE(dataBytes.length, 20);
        central.writeUInt32LE(dataBytes.length, 24);
        central.writeUInt16LE(nameBytes.length, 28);
        central.writeUInt32LE(offset, 42);
        centralParts.push(central, nameBytes);
        offset += 30 + nameBytes.length + dataBytes.length;
      }
      const centralDir = Buffer.concat(centralParts);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(centralDir.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return new Uint8Array(Buffer.concat([...localParts, centralDir, eocd])).buffer;
    };

    const blobsByUrl = new Map<string, Blob>();
    const nativeCreateObjectURL = URL.createObjectURL.bind(URL);
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => {
      const url = nativeCreateObjectURL(blob as Blob);
      if (blob instanceof Blob) blobsByUrl.set(url, blob);
      return url;
    });

    const nestedSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100" onload="alert(1)">
  <script>alert(1)</script>
  <circle id="nested-emblem" cx="50" cy="50" r="40" fill="#d97706" />
</svg>`;
    const chapterXhtml = `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink">
  <head><title>Chapter 1</title></head>
  <body>
    <figure>
      <svg id="chapter-diagram" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 320 200" width="320" height="200" aria-label="Nested emblem diagram">
        <rect x="0" y="0" width="320" height="200" fill="#fffbeb" />
        <image id="nested-svg-img" xlink:href="../images/café-emblem.svg" x="110" y="50" width="100" height="100" />
      </svg>
      <figcaption>Figure 5.1: Nested SVG emblem.</figcaption>
    </figure>
  </body>
</html>`;
    const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="id">urn:uuid:viewer-svg-test</dc:identifier>
    <dc:title>Viewer SVG Test</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="c1" href="text/ch1.xhtml" media-type="application/xhtml+xml" properties="svg" />
    <item id="emblem" href="images/caf%C3%A9-emblem.svg" media-type="image/svg+xml" />
  </manifest>
  <spine><itemref idref="c1" /></spine>
</package>`;

    const session = new ReaderSession(
      buildStoredArchive([
        ['mimetype', 'application/epub+zip'],
        [
          'META-INF/container.xml',
          '<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        ],
        ['OEBPS/content.opf', opf],
        ['OEBPS/text/ch1.xhtml', chapterXhtml],
        ['OEBPS/images/café-emblem.svg', nestedSvg],
      ]),
    );

    try {
      const internalSession = session as unknown as {
        book: {
          opened: Promise<unknown>;
          replacements: () => Promise<void>;
          load: (path: string) => Promise<Document>;
          spine: { get: (index: number) => { render: (req: unknown) => Promise<string> } };
        };
        extractIllustration: (el: Element) => Promise<ReaderIllustration | null>;
      };
      await internalSession.book.opened;
      await internalSession.book.replacements();
      const rendered = await internalSession.book.spine
        .get(0)
        .render(internalSession.book.load.bind(internalSession.book));
      const doc = new DOMParser().parseFromString(rendered, 'application/xhtml+xml');
      const illustration = await internalSession.extractIllustration(
        doc.querySelector('#chapter-diagram')!,
      );
      expect(illustration).not.toBeNull();

      const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        if (this.classList?.contains('viewer-stage')) {
          return new DOMRect(0, 60, 390, 660);
        }
        return originalGetBoundingClientRect.call(this);
      });

      const onClose = vi.fn();
      mounted = mount(ReaderImageViewer, {
        target,
        props: {
          illustration: illustration!,
          onClose,
        },
      });
      await tick();
      flushSync();

      const img = target.querySelector<HTMLImageElement>('.viewer-image')!;
      expect(img.getAttribute('src')).toBe(illustration!.src);
      const svgMarkup = await blobsByUrl.get(illustration!.src)!.text();
      expect(svgMarkup).toContain('href="data:image/svg+xml;base64,');
      expect(svgMarkup).not.toContain('onload');
      expect(svgMarkup).not.toContain('<script');

      // Simulate browser decoding the zoomed SVG blob without overwriting extracted viewBox dimensions
      Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 300 });
      Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 150 });
      img.dispatchEvent(new Event('load'));
      flushSync();

      const actualBtn = target.querySelector<HTMLButtonElement>(
        '[aria-label="Show illustration at 100% actual size"]',
      )!;
      actualBtn.click();
      flushSync();
      expect(img.style.width).toBe('320px');
      expect(img.style.height).toBe('200px');
      expect(target.querySelector('#reader-image-viewer-caption')?.textContent).toContain(
        'Figure 5.1: Nested SVG emblem.',
      );
    } finally {
      session.destroy();
    }
  });
});
