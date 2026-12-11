// @vitest-environment jsdom

import type * as CapacitorCore from '@capacitor/core';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

const {
  isNativePlatformMock,
  readerChromeSetEnabledMock,
  systemBarsSetStyleMock,
  systemBarsHideMock,
  systemBarsShowMock,
  volumeButtonsSetEnabledMock,
  keepAwakeSetEnabledMock,
  getPreferencesMock,
  setPreferencesMock,
} = vi.hoisted(() => ({
  isNativePlatformMock: vi.fn(() => false),
  readerChromeSetEnabledMock: vi.fn(async (_options: { enabled: boolean }) => undefined),
  systemBarsSetStyleMock: vi.fn(async () => undefined),
  systemBarsHideMock: vi.fn(async () => undefined),
  systemBarsShowMock: vi.fn(async () => undefined),
  volumeButtonsSetEnabledMock: vi.fn(async () => undefined),
  keepAwakeSetEnabledMock: vi.fn(async () => undefined),
  getPreferencesMock: vi.fn<() => Promise<Map<string, string>>>(async () => new Map()),
  setPreferencesMock: vi.fn<
    (entries: ReadonlyMap<string, string> | Record<string, string>) => Promise<void>
  >(async () => undefined),
}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCore>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => isNativePlatformMock(),
      getPlatform: () => (isNativePlatformMock() ? 'android' : 'web'),
    },
    SystemBars: {
      setStyle: () => systemBarsSetStyleMock(),
      hide: () => systemBarsHideMock(),
      show: () => systemBarsShowMock(),
      setAnimation: async () => undefined,
    },
  };
});

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: async () => ({ remove: async () => undefined }),
  },
}));

vi.mock('../native/reader-chrome', () => ({
  ReaderChrome: {
    setEnabled: (options: { enabled: boolean }) => readerChromeSetEnabledMock(options),
  },
}));

vi.mock('../native/volume-buttons', () => ({
  VolumeButtons: {
    setEnabled: () => volumeButtonsSetEnabledMock(),
  },
}));

vi.mock('../native/keep-awake', () => ({
  KeepAwake: {
    setEnabled: () => keepAwakeSetEnabledMock(),
  },
}));

vi.mock('../database/database', () => ({
  getPreferences: () => getPreferencesMock(),
  setPreferences: (entries: ReadonlyMap<string, string> | Record<string, string>) =>
    setPreferencesMock(entries),
}));

vi.mock('svelte/transition', () => ({
  fade: () => ({ duration: 0 }),
  fly: () => ({ duration: 0 }),
}));

const baseRequestAnimationFrame = window.requestAnimationFrame.bind(window);
const baseCancelAnimationFrame = window.cancelAnimationFrame.bind(window);
let activeRequestAnimationFrame: typeof window.requestAnimationFrame = baseRequestAnimationFrame;
let activeCancelAnimationFrame: typeof window.cancelAnimationFrame = baseCancelAnimationFrame;
window.requestAnimationFrame = (callback: FrameRequestCallback): number =>
  activeRequestAnimationFrame(callback);
window.cancelAnimationFrame = (id: number): void => activeCancelAnimationFrame(id);

import Reader from '../components/Reader.svelte';
import { defaultAppearance, serializeAppearance } from './appearance';
import { parseLocationHistory } from './bookmarks';
import { readerPreferenceKeys } from './preferences';
import { ReaderSession, type ReaderLocation } from './session';

if (typeof Element.prototype.animate !== 'function') {
  Element.prototype.animate = () =>
    ({
      cancel: () => undefined,
      finish: () => undefined,
      onfinish: null,
      finished: Promise.resolve(),
    }) as unknown as Animation;
}
window.scrollTo = () => {};

interface LayoutState {
  shellWidth: number;
  shellHeight: number;
  safeTop: number;
  safeRight: number;
  safeBottom: number;
  safeLeft: number;
}

function computeReaderViewportRect(_viewport: HTMLElement, state: LayoutState): DOMRect {
  const rootStyle = document.documentElement.style;
  const insetLeft = Math.max(
    state.safeLeft,
    Number.parseFloat(rootStyle.getPropertyValue('--safe-area-inset-left')) || 0,
  );
  const insetRight = Math.max(
    state.safeRight,
    Number.parseFloat(rootStyle.getPropertyValue('--safe-area-inset-right')) || 0,
  );
  const insetTop = Math.max(
    state.safeTop,
    Number.parseFloat(rootStyle.getPropertyValue('--safe-area-inset-top')) || 0,
  );
  const insetBottom = Math.max(
    state.safeBottom,
    Number.parseFloat(rootStyle.getPropertyValue('--safe-area-inset-bottom')) || 0,
  );

  // Matches Reader.svelte .reader-viewport outer safe-area inset geometry:
  const left = insetLeft;
  const right = insetRight;
  const width = Math.max(0, state.shellWidth - left - right);
  const top = Math.max(8, insetTop);
  const bottom = Math.max(16, insetBottom) + 48;
  const height = Math.max(120, state.shellHeight - top - bottom);

  return new DOMRect(left, top, width, height);
}

function installRealEpubJsDomHarness(
  epubBytes: Uint8Array,
  initialLayout: LayoutState,
  options: {
    onBeforeIframeLoad?: (iframe: HTMLIFrameElement) => boolean | void;
  } = {},
): {
  epubUrl: string;
  layout: LayoutState;
  notifyViewportResize: () => DOMRect;
  cleanup: () => void;
} {
  const layout: LayoutState = { ...initialLayout };
  const observedElements = new Map<Element, Set<ResizeObserverCallback>>();

  class HarnessResizeObserver {
    private readonly callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
    }
    observe(target: Element): void {
      let listeners = observedElements.get(target);
      if (!listeners) {
        listeners = new Set();
        observedElements.set(target, listeners);
      }
      listeners.add(this.callback);
    }
    unobserve(target: Element): void {
      observedElements.get(target)?.delete(this.callback);
    }
    disconnect(): void {
      for (const listeners of observedElements.values()) {
        listeners.delete(this.callback);
      }
    }
  }
  vi.stubGlobal('ResizeObserver', HarnessResizeObserver);

  const blobContents = new Map<string, Blob>();
  let nextBlobId = 1;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    const url = `blob:http://localhost:3000/epub-${nextBlobId++}`;
    if (obj instanceof Blob) blobContents.set(url, obj);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    blobContents.delete(url);
  };
  const epubUrl = 'http://localhost:3000/books/lorem-ipsum.epub';
  blobContents.set(
    epubUrl,
    new Blob([new Uint8Array(epubBytes)], { type: 'application/epub+zip' }),
  );

  class MockBlobXHR {
    static readonly UNSENT = 0;
    static readonly OPENED = 1;
    static readonly HEADERS_RECEIVED = 2;
    static readonly LOADING = 3;
    static readonly DONE = 4;
    readonly DONE = 4;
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
        this.onerror?.(new Error(`Missing ${this.requestUrl}`));
        return;
      }
      void stored.arrayBuffer().then((buffer) => {
        this.status = 200;
        this.readyState = 4;
        if (this.responseType === 'arraybuffer') this.response = buffer;
        else if (this.responseType === 'blob') this.response = stored;
        else {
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
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const stored = blobContents.get(url);
    if (!stored) return new Response(null, { status: 404 });
    return new Response(stored, { status: 200 });
  });

  if (!('srcdoc' in HTMLIFrameElement.prototype)) {
    Object.defineProperty(HTMLIFrameElement.prototype, 'srcdoc', {
      configurable: true,
      get(this: HTMLIFrameElement) {
        return this.getAttribute('srcdoc') ?? '';
      },
      set(this: HTMLIFrameElement, value: string) {
        this.setAttribute('srcdoc', String(value));
      },
    });
  }

  const polyfillFrameGeometry = (win: Window & typeof globalThis) => {
    const sampleRect = () => new DOMRect(0, 0, 100, 20);
    if (win.HTMLElement?.prototype && win !== window) {
      win.HTMLElement.prototype.getBoundingClientRect = sampleRect;
    }
    if (win.Range?.prototype) {
      win.Range.prototype.getBoundingClientRect = sampleRect;
      win.Range.prototype.getClientRects = () =>
        Object.assign([sampleRect()], {
          item: (index: number) => (index === 0 ? sampleRect() : null),
        }) as unknown as DOMRectList;
    }
  };
  polyfillFrameGeometry(window);

  const originalClientWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth');
  const originalClientHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight');
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement): number {
      if (this.classList.contains('reader-shell')) return layout.shellWidth;
      if (this.classList.contains('reader-viewport')) {
        return Math.floor(computeReaderViewportRect(this, layout).width);
      }
      if (this.classList.contains('epub-container')) {
        const explicit = Number.parseFloat(this.style.width);
        if (Number.isFinite(explicit) && !this.style.width.endsWith('%')) return explicit;
        return this.parentElement?.clientWidth ?? 0;
      }
      return originalClientWidth?.get ? originalClientWidth.get.call(this) : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement): number {
      if (this.classList.contains('reader-shell')) return layout.shellHeight;
      if (this.classList.contains('reader-viewport')) {
        return Math.floor(computeReaderViewportRect(this, layout).height);
      }
      if (this.classList.contains('epub-container')) {
        const explicit = Number.parseFloat(this.style.height);
        if (Number.isFinite(explicit) && !this.style.height.endsWith('%')) return explicit;
        return this.parentElement?.clientHeight ?? 0;
      }
      return originalClientHeight?.get ? originalClientHeight.get.call(this) : 0;
    },
  });

  const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
  const rectSpy = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement): DOMRect {
      if (this.classList.contains('reader-shell')) {
        return new DOMRect(0, 0, layout.shellWidth, layout.shellHeight);
      }
      if (this.classList.contains('reader-viewport')) {
        return computeReaderViewportRect(this, layout);
      }
      if (this.classList.contains('epub-container')) {
        return new DOMRect(0, 0, this.clientWidth, this.clientHeight);
      }
      const w = Number.parseFloat(this.style.width);
      const h = Number.parseFloat(this.style.height);
      if (Number.isFinite(w) && w > 0 && !this.style.width.endsWith('%')) {
        return new DOMRect(0, 0, w, Number.isFinite(h) && h > 0 ? h : 20);
      }
      return originalGetBoundingClientRect.call(this);
    });

  const originalAppendChild = HTMLElement.prototype.appendChild;
  const appendSpy = vi.spyOn(HTMLElement.prototype, 'appendChild').mockImplementation(function <
    T extends Node,
  >(this: HTMLElement, node: T): T {
    if (node instanceof HTMLIFrameElement) {
      const srcdoc = node.getAttribute('srcdoc') || node.srcdoc;
      const savedOnload = node.onload;
      node.onload = null;
      const appended = originalAppendChild.call(this, node) as T;
      if (node.contentWindow) {
        node.contentWindow.scrollTo = () => {};
        polyfillFrameGeometry(node.contentWindow as Window & typeof globalThis);
      }
      if (srcdoc && node.contentDocument) {
        node.contentDocument.open();
        node.contentDocument.write(srcdoc);
        node.contentDocument.close();
        if (node.contentWindow) {
          node.contentWindow.scrollTo = () => {};
          polyfillFrameGeometry(node.contentWindow as Window & typeof globalThis);
        }
        if (savedOnload) {
          if (options.onBeforeIframeLoad?.(node) === false) {
            node.onload = null;
          } else {
            node.onload = savedOnload;
            setTimeout(() => {
              if (node.isConnected && node.onload === savedOnload) {
                savedOnload.call(node, new Event('load'));
              }
            }, 0);
          }
        }
      } else {
        node.onload = savedOnload;
      }
      return appended;
    }
    return originalAppendChild.call(this, node) as T;
  });

  const notifyViewportResize = (): DOMRect => {
    let latestRect = new DOMRect(0, 0, 0, 0);
    for (const [element, callbacks] of observedElements.entries()) {
      if (element instanceof HTMLElement && element.classList.contains('reader-viewport')) {
        latestRect = computeReaderViewportRect(element, layout);
        const entry = {
          target: element,
          contentRect: latestRect,
        } as unknown as ResizeObserverEntry;
        for (const cb of [...callbacks]) {
          cb([entry], {} as ResizeObserver);
        }
      }
    }
    return latestRect;
  };

  return {
    epubUrl,
    layout,
    notifyViewportResize,
    cleanup: () => {
      rectSpy.mockRestore();
      appendSpy.mockRestore();
      if (originalClientWidth) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
      }
      if (originalClientHeight) {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight');
      }
      document.documentElement.style.removeProperty('--safe-area-inset-left');
      document.documentElement.style.removeProperty('--safe-area-inset-right');
      document.documentElement.style.removeProperty('--safe-area-inset-top');
      document.documentElement.style.removeProperty('--safe-area-inset-bottom');
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    },
  };
}

function getActiveIframeBody(root: ParentNode): HTMLElement | null {
  const frames = root.querySelectorAll<HTMLIFrameElement>('.epub-view iframe');
  const lastFrame = frames[frames.length - 1];
  return lastFrame?.contentDocument?.body ?? null;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  isNativePlatformMock.mockReset();
  isNativePlatformMock.mockReturnValue(false);
  readerChromeSetEnabledMock.mockReset();
  readerChromeSetEnabledMock.mockResolvedValue(undefined);
  systemBarsSetStyleMock.mockReset();
  systemBarsSetStyleMock.mockResolvedValue(undefined);
  systemBarsHideMock.mockReset();
  systemBarsHideMock.mockResolvedValue(undefined);
  systemBarsShowMock.mockReset();
  systemBarsShowMock.mockResolvedValue(undefined);
  volumeButtonsSetEnabledMock.mockReset();
  volumeButtonsSetEnabledMock.mockResolvedValue(undefined);
  keepAwakeSetEnabledMock.mockReset();
  keepAwakeSetEnabledMock.mockResolvedValue(undefined);
  getPreferencesMock.mockReset();
  getPreferencesMock.mockResolvedValue(new Map());
  setPreferencesMock.mockReset();
  setPreferencesMock.mockResolvedValue(undefined);
  window.scrollTo = () => {};
});

describe('Real epub.js landscape cutout columns, CFI preservation, and deferred recovery', () => {
  const epubBytes = new Uint8Array(
    readFileSync(resolve(process.cwd(), 'dev/kavita/data/Books/lorem-ipsum.epub')),
  );

  it('produces intended landscape columns and preserves the requested CFI across delayed Android insets and margin changes', async () => {
    isNativePlatformMock.mockReturnValue(true);
    getPreferencesMock.mockResolvedValue(
      new Map([
        ['appearance', serializeAppearance({ ...defaultAppearance, fontSize: 34, margin: 24 })],
      ]),
    );

    const { epubUrl, notifyViewportResize, cleanup } = installRealEpubJsDomHarness(epubBytes, {
      shellWidth: 915,
      shellHeight: 412,
      safeTop: 0,
      safeRight: 0,
      safeBottom: 0,
      safeLeft: 0,
    });

    // Resolve a real Chapter 2 CFI from lorem-ipsum.epub first so we can verify exact CFI preservation.
    const probeShell = document.createElement('div');
    probeShell.className = 'reader-shell';
    const probeViewport = document.createElement('div');
    probeViewport.className = 'reader-viewport';
    probeShell.append(probeViewport);
    document.body.append(probeShell);
    let requestedChapter2Cfi = '';
    try {
      let probeLoc: ReaderLocation | null = null;
      const probeSession = new ReaderSession(epubUrl);
      await probeSession.open(
        probeViewport,
        null,
        '//body/DocFragment[2]/body/p[2]',
        null,
        defaultAppearance,
        (loc) => {
          probeLoc = loc;
        },
        vi.fn(),
      );
      await vi.waitFor(() => {
        expect(probeLoc?.href).toBe('text/chapter2.xhtml');
        expect(probeLoc?.cfi).toMatch(/^epubcfi\(/);
      });
      requestedChapter2Cfi = probeLoc!.cfi;
      probeSession.destroy();
    } finally {
      probeShell.remove();
    }

    let deliverDelayedCutoutInsets!: () => void;
    const cutoutReady = new Promise<void>((resolveReady) => {
      readerChromeSetEnabledMock.mockImplementationOnce(async () => {
        deliverDelayedCutoutInsets = () => {
          document.documentElement.style.setProperty('--safe-area-inset-left', '48px');
          notifyViewportResize();
        };
        resolveReady();
      });
    });

    const host = document.createElement('div');
    document.body.append(host);
    const navigationRelocations: ReaderLocation[] = [];
    let mounted: ReturnType<typeof mount> | null = null;

    try {
      mounted = mount(Reader, {
        target: host,
        props: {
          bookUrl: epubUrl,
          bookId: 'lorem-landscape-cfi',
          title: 'Lorem Ipsum',
          initialCfi: requestedChapter2Cfi,
          onBack: vi.fn(),
          onRelocated: (loc) => navigationRelocations.push(loc),
        },
      });

      await cutoutReady;
      expect(readerChromeSetEnabledMock).toHaveBeenCalledWith({ enabled: true });

      // Wait for Chapter 2 iframe to mount before delayed insets arrive
      // (single-column stageWidth = 915px with 24px inline padding -> 867px prose column),
      // then inject delayed Android cutout insets (--safe-area-inset-left: 48px -> stageWidth 867px, 819px prose column)
      // immediately in the post-open / pre-relocated window:
      await vi.waitFor(() => {
        const body = getActiveIframeBody(host);
        expect(body?.style.columnWidth).toBe('915px');
        expect(body?.style.columnGap).toBe('48px');
      });

      deliverDelayedCutoutInsets();

      await vi.waitFor(() => {
        const body = getActiveIframeBody(host);
        expect(body).not.toBeNull();
        expect(body?.style.columnWidth).toBe('867px');
        expect(body?.style.columnGap).toBe('48px');
        expect(body?.textContent).toContain('Chapter 2');
      });

      const cutoutBody = getActiveIframeBody(host)!;
      const cutoutComputed = cutoutBody.ownerDocument.defaultView!.getComputedStyle(cutoutBody);
      expect(cutoutComputed.paddingLeft).toBe('24px');
      expect(cutoutComputed.paddingRight).toBe('24px');
      expect(cutoutBody.style.getPropertyPriority('padding-left')).toBe('important');
      expect(cutoutBody.style.getPropertyPriority('padding-right')).toBe('important');
      expect(navigationRelocations).toEqual([]);

      // Verify exact requested Chapter 2 CFI is preserved across live Page margins updates:
      host.querySelector<HTMLButtonElement>('.reader-top-reveal')?.click();
      await tick();
      flushSync();
      host.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')?.click();
      await tick();
      flushSync();

      const marginSlider = host.querySelector<HTMLInputElement>(
        '#reader-appearance input[type="range"][min="8"][max="56"]',
      );
      expect(marginSlider).not.toBeNull();

      // Margin 8px (gap = 16px, inline padding 8px each side -> 851px prose column inside 867px stage):
      marginSlider!.value = '8';
      marginSlider!.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));

      await vi.waitFor(() => {
        const body = getActiveIframeBody(host);
        expect(body?.style.columnWidth).toBe('867px');
        expect(body?.style.columnGap).toBe('16px');
        expect(body?.ownerDocument.defaultView?.getComputedStyle(body).paddingLeft).toBe('8px');
        expect(body?.ownerDocument.defaultView?.getComputedStyle(body).paddingRight).toBe('8px');
        expect(body?.textContent).toContain('Chapter 2');
      });

      // Margin 56px (gap = 112px, inline padding 56px each side -> 755px prose column inside 867px stage):
      marginSlider!.value = '56';
      marginSlider!.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));

      await vi.waitFor(() => {
        const body = getActiveIframeBody(host);
        expect(body?.style.columnWidth).toBe('867px');
        expect(body?.style.columnGap).toBe('112px');
        expect(body?.ownerDocument.defaultView?.getComputedStyle(body).paddingLeft).toBe('56px');
        expect(body?.ownerDocument.defaultView?.getComputedStyle(body).paddingRight).toBe('56px');
        expect(body?.textContent).toContain('Chapter 2');
      });

      // Also verify ReaderSession directly reports and preserves the exact requested CFI across delayed pre-rAF resize
      // in 2-column spread mode (867px -> even stageWidth 866px, pageWidth 433px - gap 48px = 385px):
      const directShell = document.createElement('div');
      directShell.className = 'reader-shell';
      const directViewport = document.createElement('div');
      directViewport.className = 'reader-viewport';
      directShell.append(directViewport);
      document.body.append(directShell);
      try {
        document.documentElement.style.setProperty('--safe-area-inset-left', '0px');
        let latestReported: ReaderLocation | null = null;
        const directSession = new ReaderSession(epubUrl);
        await directSession.open(
          directViewport,
          requestedChapter2Cfi,
          null,
          null,
          defaultAppearance,
          (loc) => {
            latestReported = loc;
          },
          vi.fn(),
        );
        // Trigger delayed Android cutout inset BEFORE reportLocation's animation frame runs:
        document.documentElement.style.setProperty('--safe-area-inset-left', '48px');
        notifyViewportResize();

        await vi.waitFor(() => {
          expect(getActiveIframeBody(directViewport)?.style.columnWidth).toBe('385px');
          expect(getActiveIframeBody(directViewport)?.style.columnGap).toBe('48px');
          expect(latestReported?.cfi).toBe(requestedChapter2Cfi);
          expect(latestReported?.href).toBe('text/chapter2.xhtml');
        });
        const chapterBeforePreflight = getActiveIframeBody(directViewport);
        await expect(
          directSession.displayServerLocation('//body/DocFragment[1]/body/p[9999]'),
        ).resolves.toBe(false);
        expect(getActiveIframeBody(directViewport)).toBe(chapterBeforePreflight);
        expect(getActiveIframeBody(directViewport)?.textContent).toContain('Chapter 2');
        directSession.destroy();
      } finally {
        directShell.remove();
      }
    } finally {
      if (mounted) await unmount(mounted);
      host.remove();
      cleanup();
    }
  });

  it('keeps explicit navigation and close authoritative during delayed cutout resizing', async () => {
    const persistedPreferences = new Map<string, string>();
    getPreferencesMock.mockImplementation(async () => new Map(persistedPreferences));
    setPreferencesMock.mockImplementation(
      async (entries: ReadonlyMap<string, string> | Record<string, string>) => {
        const pairs = entries instanceof Map ? entries.entries() : Object.entries(entries);
        for (const [key, value] of pairs) {
          persistedPreferences.set(key, value);
        }
      },
    );

    const { epubUrl, notifyViewportResize, cleanup } = installRealEpubJsDomHarness(epubBytes, {
      shellWidth: 915,
      shellHeight: 412,
      safeTop: 0,
      safeRight: 0,
      safeBottom: 0,
      safeLeft: 0,
    });

    const bookId = 'lorem-deferred-recovery';
    const prefKeys = readerPreferenceKeys(bookId);
    const startupCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const host = document.createElement('div');
    document.body.append(host);
    const persistedRelocations: ReaderLocation[] = [];
    let mounted: ReturnType<typeof mount> | null = null;

    const holdAnimationFrames = () => {
      let nextFrameId = 1;
      const held = new Map<number, FrameRequestCallback>();
      activeRequestAnimationFrame = (callback: FrameRequestCallback): number => {
        const id = nextFrameId++;
        held.set(id, callback);
        return id;
      };
      activeCancelAnimationFrame = (id: number): void => {
        held.delete(id);
      };
      return () => {
        activeRequestAnimationFrame = baseRequestAnimationFrame;
        activeCancelAnimationFrame = baseCancelAnimationFrame;
        for (const callback of held.values()) {
          baseRequestAnimationFrame(callback);
        }
        held.clear();
      };
    };

    let releaseHeldFrames: (() => void) | null = null;
    try {
      releaseHeldFrames = holdAnimationFrames();
      mounted = mount(Reader, {
        target: host,
        props: {
          bookUrl: epubUrl,
          bookId,
          title: 'Lorem Ipsum',
          initialCfi: startupCfi,
          onBack: vi.fn(),
          onRelocated: (loc) => persistedRelocations.push(loc),
        },
      });

      // Wait until openReaderSession() resolves (populating TOC) while epub.js's
      // reportLocation requestAnimationFrame is still pending:
      flushSync(() => {
        host.querySelector<HTMLButtonElement>('.reader-top-reveal')?.click();
      });
      flushSync(() => {
        host.querySelector<HTMLButtonElement>('[aria-controls="reader-contents"]')?.click();
      });

      let chapter2Button: HTMLButtonElement | undefined;
      await vi.waitFor(() => {
        expect(getActiveIframeBody(host)?.textContent).toContain('Chapter 1');
        const tocButtons = [...host.querySelectorAll<HTMLButtonElement>('#reader-contents button')];
        chapter2Button = tocButtons.find((btn) => btn.textContent?.includes('Chapter 2'));
        expect(chapter2Button).toBeDefined();
      });

      // Issue explicit navigation while the resize-driven startup relocation is pending.
      document.documentElement.style.setProperty('--safe-area-inset-left', '48px');
      notifyViewportResize();
      chapter2Button!.click();
      releaseHeldFrames();
      releaseHeldFrames = null;

      await vi.waitFor(() => {
        expect(getActiveIframeBody(host)?.textContent).toContain('Chapter 2');
        expect(
          host.querySelector<HTMLButtonElement>(
            '[aria-label="Stay at this page and save reading position"]',
          ),
        ).not.toBeNull();
      });
      expect(persistedRelocations).toEqual([]);
      flushSync(() => {
        host
          .querySelector<HTMLButtonElement>(
            '[aria-label="Stay at this page and save reading position"]',
          )
          ?.click();
      });
      expect(persistedRelocations.at(-1)?.href).toBe('text/chapter2.xhtml');

      // Flush extra microtasks and animation frames to confirm no stale Chapter 1 recovery replays:
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));

      const currentChapter2Cfi = persistedRelocations.at(-1)!.cfi;
      expect(currentChapter2Cfi).not.toBe(startupCfi);
      expect(getActiveIframeBody(host)?.textContent).toContain('Chapter 2');
      expect(persistedRelocations.map((loc) => loc.cfi)).toEqual([currentChapter2Cfi]);

      // Close Reader (unmount flushes pending preferences and destroys session) and verify persisted CFIs:
      await unmount(mounted);
      mounted = null;

      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
      expect(persistedRelocations.map((loc) => loc.cfi)).toEqual([currentChapter2Cfi]);
      const savedHistory = parseLocationHistory(persistedPreferences.get(prefKeys.history) ?? '');
      expect(savedHistory.map((item) => item.cfi)).toEqual([currentChapter2Cfi, startupCfi]);

      // Reopen and close during the delayed cutout resize without overwriting Chapter 2.
      document.documentElement.style.setProperty('--safe-area-inset-left', '0px');
      releaseHeldFrames = holdAnimationFrames();
      mounted = mount(Reader, {
        target: host,
        props: {
          bookUrl: epubUrl,
          bookId,
          title: 'Lorem Ipsum',
          initialCfi: startupCfi,
          onBack: vi.fn(),
          onRelocated: (loc) => persistedRelocations.push(loc),
        },
      });

      flushSync(() => {
        host.querySelector<HTMLButtonElement>('.reader-top-reveal')?.click();
      });
      flushSync(() => {
        host.querySelector<HTMLButtonElement>('[aria-controls="reader-contents"]')?.click();
      });

      await vi.waitFor(() => {
        expect(getActiveIframeBody(host)?.textContent).toContain('Chapter 1');
        const tocButtons = [...host.querySelectorAll<HTMLButtonElement>('#reader-contents button')];
        expect(tocButtons.some((btn) => btn.textContent?.includes('Chapter 2'))).toBe(true);
      });

      // Close before the startup relocation frame runs.
      document.documentElement.style.setProperty('--safe-area-inset-left', '44px');
      notifyViewportResize();
      await unmount(mounted);
      mounted = null;
      releaseHeldFrames();
      releaseHeldFrames = null;

      await Promise.resolve();
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));

      expect(persistedRelocations.map((loc) => loc.cfi)).toEqual([currentChapter2Cfi]);
      const savedHistoryAfterClose = parseLocationHistory(
        persistedPreferences.get(prefKeys.history) ?? '',
      );
      expect(savedHistoryAfterClose.map((item) => item.cfi)).toEqual([
        startupCfi,
        currentChapter2Cfi,
      ]);
    } finally {
      releaseHeldFrames?.();
      if (mounted) await unmount(mounted);
      host.remove();
      cleanup();
    }
  });

  it('awaits final startup display retries and surfaces a recoverable error when resizes abort all startup attempts', async () => {
    let abortRemainingFrames = 4;
    let frameAttempt = 0;
    const { epubUrl, layout, notifyViewportResize, cleanup } = installRealEpubJsDomHarness(
      epubBytes,
      {
        shellWidth: 412,
        shellHeight: 867,
        safeTop: 0,
        safeRight: 0,
        safeBottom: 0,
        safeLeft: 0,
      },
      {
        onBeforeIframeLoad: () => {
          frameAttempt += 1;
          if (abortRemainingFrames > 0) {
            abortRemainingFrames -= 1;
            queueMicrotask(() => {
              layout.shellHeight = 867 + frameAttempt * 12;
              notifyViewportResize();
            });
            return false;
          }
          return true;
        },
      },
    );

    const host = document.createElement('div');
    document.body.append(host);
    let mounted: ReturnType<typeof mount> | null = null;
    try {
      let retryCalls = 0;
      const onRetryDownload = vi.fn(async () => {
        retryCalls += 1;
        // On retry, abort the first final-display attempt once, then allow the retry attempt to render.
        abortRemainingFrames = 1;
      });

      mounted = mount(Reader, {
        target: host,
        props: {
          bookUrl: epubUrl,
          bookId: 'lorem-startup-abort',
          title: 'Lorem Ipsum',
          // Invalid CFI forces restoreInitialLocation through to the final startup display fallback.
          initialCfi: 'epubcfi(/6/999!/4/2/1:0)',
          onBack: vi.fn(),
          onRelocated: vi.fn(),
          onRetryDownload,
        },
      });

      await vi.waitFor(() => {
        const dialog = host.querySelector('[role="alertdialog"]');
        expect(dialog).not.toBeNull();
        expect(dialog?.textContent).toContain('Unable to open book');
      });
      expect(frameAttempt).toBe(4);
      expect(host.querySelectorAll('.epub-view iframe')).toHaveLength(0);

      // Recoverable retry survives a single resize abort on the final display and renders Chapter 1 visibly.
      const retryButton = [
        ...host.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
      ].find((button) => button.textContent?.includes('Retry'));
      expect(retryButton).toBeDefined();
      retryButton!.click();

      await vi.waitFor(() => {
        expect(retryCalls).toBe(1);
        expect(host.querySelector('[role="alertdialog"]')).toBeNull();
        expect(getActiveIframeBody(host)?.textContent).toContain('Chapter 1');
      });
      expect(frameAttempt).toBe(6);
    } finally {
      if (mounted) await unmount(mounted);
      host.remove();
      cleanup();
    }
  });

  it('opens a 10-chapter local EPUB at section 8 via displayPercentage when remote 22/25 omits incompatible xpath', async () => {
    const { crc32: zipCrc32 } = await import('node:zlib');
    const chapters = Array.from({ length: 10 }, (_, idx) => ({
      id: `ch${idx + 1}`,
      href: `text/chapter${idx + 1}.xhtml`,
      body: `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Section ${idx}</title></head><body><h1>Section ${idx}</h1><p>Content for section ${idx}.</p></body></html>`,
    }));
    const opf =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id">' +
      '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="pub-id">urn:uuid:ten-sections</dc:identifier><dc:title>Ten Sections</dc:title><dc:language>en</dc:language></metadata>' +
      `<manifest>${chapters.map((c) => `<item id="${c.id}" href="${c.href}" media-type="application/xhtml+xml"/>`).join('')}</manifest>` +
      `<spine>${chapters.map((c) => `<itemref idref="${c.id}"/>`).join('')}</spine>` +
      '</package>';
    const containerXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
      '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>' +
      '</container>';
    const entries: Array<[string, Uint8Array]> = [
      ['mimetype', new TextEncoder().encode('application/epub+zip')],
      ['META-INF/container.xml', new TextEncoder().encode(containerXml)],
      ['OEBPS/content.opf', new TextEncoder().encode(opf)],
      ...chapters.map((c): [string, Uint8Array] => [
        `OEBPS/${c.href}`,
        new TextEncoder().encode(c.body),
      ]),
    ];
    const localParts: Buffer[] = [];
    const centralParts: Buffer[] = [];
    let offset = 0;
    for (const [name, raw] of entries) {
      const nameBuf = Buffer.from(name, 'utf8');
      const dataBuf = Buffer.from(raw);
      const crc = zipCrc32(dataBuf);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(dataBuf.length, 18);
      local.writeUInt32LE(dataBuf.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      localParts.push(local, nameBuf, dataBuf);
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt32LE(crc, 16);
      central.writeUInt32LE(dataBuf.length, 20);
      central.writeUInt32LE(dataBuf.length, 24);
      central.writeUInt16LE(nameBuf.length, 28);
      central.writeUInt32LE(offset, 42);
      centralParts.push(central, nameBuf);
      offset += 30 + nameBuf.length + dataBuf.length;
    }
    const centralDir = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(offset, 16);
    const tenChapterBytes = new Uint8Array(Buffer.concat([...localParts, centralDir, eocd]));

    const { epubUrl, cleanup } = installRealEpubJsDomHarness(tenChapterBytes, {
      shellWidth: 800,
      shellHeight: 600,
      safeTop: 0,
      safeRight: 0,
      safeBottom: 0,
      safeLeft: 0,
    });
    const shell = document.createElement('div');
    shell.className = 'reader-shell';
    const viewport = document.createElement('div');
    viewport.className = 'reader-viewport';
    shell.append(viewport);
    document.body.append(shell);

    let lastLocation: ReaderLocation | null = null;
    const session = new ReaderSession(epubUrl);
    try {
      await session.open(
        viewport,
        null,
        null,
        22 / 25,
        defaultAppearance,
        (loc) => {
          lastLocation = loc;
        },
        vi.fn(),
      );
      await vi.waitFor(() => {
        expect(lastLocation?.spineIndex).toBe(8);
        expect(lastLocation?.href).toBe('text/chapter9.xhtml');
      });
    } finally {
      session.destroy();
      shell.remove();
      cleanup();
    }
  });

  it('honors single-column on wide screens, two-column at 768px, narrow fallback, pre-startup reconciliation, and CFI preservation', async () => {
    // Resolve a real Chapter 2 CFI from lorem-ipsum.epub.
    const { epubUrl: probeUrl, cleanup: cleanupProbe } = installRealEpubJsDomHarness(epubBytes, {
      shellWidth: 900,
      shellHeight: 700,
      safeTop: 0,
      safeRight: 0,
      safeBottom: 0,
      safeLeft: 0,
    });
    const probeShell = document.createElement('div');
    probeShell.className = 'reader-shell';
    const probeViewport = document.createElement('div');
    probeViewport.className = 'reader-viewport';
    probeShell.append(probeViewport);
    document.body.append(probeShell);
    let chapter2Cfi = '';
    try {
      let probeLoc: ReaderLocation | null = null;
      const probeSession = new ReaderSession(probeUrl);
      await probeSession.open(
        probeViewport,
        null,
        '//body/DocFragment[2]/body/p[2]',
        null,
        defaultAppearance,
        (loc) => {
          probeLoc = loc;
        },
        vi.fn(),
      );
      await vi.waitFor(() => {
        expect(probeLoc?.href).toBe('text/chapter2.xhtml');
        expect(probeLoc?.cfi).toMatch(/^epubcfi\(/);
      });
      chapter2Cfi = probeLoc!.cfi;
      probeSession.destroy();
    } finally {
      probeShell.remove();
      cleanupProbe();
    }

    // 1. Wide viewport (1280x800): Reader UI selector switches auto (2 cols) -> single (1 col, 588px) -> two (2 cols)
    //    while preserving the active Chapter 2 CFI and hiding the Columns selector in continuous scroll mode.
    const wideHarness = installRealEpubJsDomHarness(epubBytes, {
      shellWidth: 1280,
      shellHeight: 800,
      safeTop: 0,
      safeRight: 0,
      safeBottom: 0,
      safeLeft: 0,
    });
    const host = document.createElement('div');
    document.body.append(host);
    let mounted: ReturnType<typeof mount> | null = null;
    try {
      mounted = mount(Reader, {
        target: host,
        props: {
          bookUrl: wideHarness.epubUrl,
          bookId: 'lorem-wide-columns',
          title: 'Lorem Ipsum',
          initialCfi: chapter2Cfi,
          onBack: vi.fn(),
          onRelocated: vi.fn(),
        },
      });

      // Default 'auto' at 1280px -> stageWidth = min(1280, 2 * 588) = 1176, columnWidth = 1176 / 2 - 48 = 540px
      await vi.waitFor(() => {
        const body = getActiveIframeBody(host);
        expect(body?.style.columnWidth).toBe('540px');
        expect(body?.textContent).toContain('Chapter 2');
      });

      host.querySelector<HTMLButtonElement>('.reader-top-reveal')?.click();
      await tick();
      flushSync();
      host.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')?.click();
      await tick();
      flushSync();

      const findColumnsSelect = () =>
        Array.from(host.querySelectorAll<HTMLSelectElement>('#reader-appearance select')).find(
          (select) => Array.from(select.options).some((opt) => opt.value === 'single'),
        ) ?? null;
      const findFlowSelect = () =>
        Array.from(host.querySelectorAll<HTMLSelectElement>('#reader-appearance select')).find(
          (select) => Array.from(select.options).some((opt) => opt.value === 'scrolled'),
        ) ?? null;

      const columnsSelect = findColumnsSelect();
      expect(columnsSelect).not.toBeNull();
      expect(columnsSelect?.value).toBe('auto');

      // Switch to single column -> stageWidth capped at 588px (maxColumnWidth 540 + gap 48), 1 column
      columnsSelect!.value = 'single';
      columnsSelect!.dispatchEvent(new Event('change', { bubbles: true }));
      await tick();
      flushSync();

      await vi.waitFor(() => {
        const body = getActiveIframeBody(host);
        expect(body?.style.columnWidth).toBe('588px');
        expect(body?.textContent).toContain('Chapter 2');
      });

      // Switch to continuous scroll -> Columns selector hides
      const flowSelect = findFlowSelect();
      expect(flowSelect).not.toBeNull();
      flowSelect!.value = 'scrolled';
      flowSelect!.dispatchEvent(new Event('change', { bubbles: true }));
      await tick();
      flushSync();
      expect(findColumnsSelect()).toBeNull();
    } finally {
      if (mounted) await unmount(mounted);
      host.remove();
      wideHarness.cleanup();
    }

    // 2. Portrait tablet (768x1024): 'auto' is 1 column (588px), 'two' enables 2 columns (336px each) and preserves CFI.
    const tabletHarness = installRealEpubJsDomHarness(epubBytes, {
      shellWidth: 768,
      shellHeight: 1024,
      safeTop: 0,
      safeRight: 0,
      safeBottom: 0,
      safeLeft: 0,
    });
    const tabletShell = document.createElement('div');
    tabletShell.className = 'reader-shell';
    const tabletViewport = document.createElement('div');
    tabletViewport.className = 'reader-viewport';
    tabletShell.append(tabletViewport);
    document.body.append(tabletShell);
    try {
      let latestReported: ReaderLocation | null = null;
      const tabletSession = new ReaderSession(tabletHarness.epubUrl);
      await tabletSession.open(
        tabletViewport,
        chapter2Cfi,
        null,
        null,
        defaultAppearance,
        (loc) => {
          latestReported = loc;
        },
        vi.fn(),
      );
      await vi.waitFor(() => {
        expect(getActiveIframeBody(tabletViewport)?.style.columnWidth).toBe('588px');
        expect(latestReported?.cfi).toBe(chapter2Cfi);
      });

      tabletSession.applyAppearance({ ...defaultAppearance, columns: 'two' });
      // 768 / 2 - 48 = 336px per column
      await vi.waitFor(() => {
        expect(getActiveIframeBody(tabletViewport)?.style.columnWidth).toBe('336px');
        expect(getActiveIframeBody(tabletViewport)?.textContent).toContain('Chapter 2');
      });
      tabletSession.destroy();
    } finally {
      tabletShell.remove();
      tabletHarness.cleanup();
    }

    // 3. Narrow phone (500x800): 'two' safely falls back to 1 column (500px).
    const narrowHarness = installRealEpubJsDomHarness(epubBytes, {
      shellWidth: 500,
      shellHeight: 800,
      safeTop: 0,
      safeRight: 0,
      safeBottom: 0,
      safeLeft: 0,
    });
    const narrowShell = document.createElement('div');
    narrowShell.className = 'reader-shell';
    const narrowViewport = document.createElement('div');
    narrowViewport.className = 'reader-viewport';
    narrowShell.append(narrowViewport);
    document.body.append(narrowShell);
    try {
      const narrowSession = new ReaderSession(narrowHarness.epubUrl);
      await narrowSession.open(
        narrowViewport,
        chapter2Cfi,
        null,
        null,
        { ...defaultAppearance, columns: 'two' },
        vi.fn(),
        vi.fn(),
      );
      await vi.waitFor(() => {
        expect(getActiveIframeBody(narrowViewport)?.style.columnWidth).toBe('500px');
        expect(getActiveIframeBody(narrowViewport)?.textContent).toContain('Chapter 2');
      });
      narrowSession.destroy();
    } finally {
      narrowShell.remove();
      narrowHarness.cleanup();
    }

    // 4. Pre-startup applyAppearance before rendition.started reconciles appliedStageColumns.
    const preStartupHarness = installRealEpubJsDomHarness(epubBytes, {
      shellWidth: 1280,
      shellHeight: 800,
      safeTop: 0,
      safeRight: 0,
      safeBottom: 0,
      safeLeft: 0,
    });
    const preStartupShell = document.createElement('div');
    preStartupShell.className = 'reader-shell';
    const preStartupViewport = document.createElement('div');
    preStartupViewport.className = 'reader-viewport';
    preStartupShell.append(preStartupViewport);
    document.body.append(preStartupShell);
    try {
      const preStartupSession = new ReaderSession(preStartupHarness.epubUrl);
      const openPromise = preStartupSession.open(
        preStartupViewport,
        chapter2Cfi,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );
      // Update columns to 'single' before rendition.started resolves.
      preStartupSession.applyAppearance({ ...defaultAppearance, columns: 'single' });
      await openPromise;
      await vi.waitFor(() => {
        expect(getActiveIframeBody(preStartupViewport)?.style.columnWidth).toBe('588px');
        expect(getActiveIframeBody(preStartupViewport)?.textContent).toContain('Chapter 2');
      });
      preStartupSession.destroy();
    } finally {
      preStartupShell.remove();
      preStartupHarness.cleanup();
    }
  });

  it('starts in and switches between column and flow layouts without unhandled epub.js Rendition.start teardown errors', async () => {
    const unhandledErrors: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledErrors.push(reason);
    };
    const onWindowError = (event: ErrorEvent) => {
      unhandledErrors.push(event.error ?? event.message);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    window.addEventListener('error', onWindowError);

    const flushAnimationFrames = async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
    };

    const wideHarness = installRealEpubJsDomHarness(epubBytes, {
      shellWidth: 1280,
      shellHeight: 800,
      safeTop: 0,
      safeRight: 0,
      safeBottom: 0,
      safeLeft: 0,
    });
    const shell = document.createElement('div');
    shell.className = 'reader-shell';
    const viewport = document.createElement('div');
    viewport.className = 'reader-viewport';
    shell.append(viewport);
    document.body.append(shell);

    try {
      // 1. Start directly in paginated 'single' column on wide screen -> 588px single column
      const singleStartSession = new ReaderSession(wideHarness.epubUrl);
      await singleStartSession.open(
        viewport,
        null,
        null,
        null,
        { ...defaultAppearance, columns: 'single', flow: 'paginated' },
        vi.fn(),
        vi.fn(),
      );
      await vi.waitFor(() => {
        expect(getActiveIframeBody(viewport)?.style.columnWidth).toBe('588px');
      });

      // Switch in-session: paginated single -> scrolled -> back to paginated single -> paginated two
      singleStartSession.applyAppearance({
        ...defaultAppearance,
        columns: 'single',
        flow: 'scrolled',
      });
      await vi.waitFor(() => {
        const container = viewport.querySelector<HTMLElement>('.epub-container');
        expect(container?.style.width).toBe('588px');
        // Continuous scrolled mode can prefetch Chapter 2 into a subsequent .epub-view iframe;
        // check the first scrolled iframe rather than the last frame in DOM order.
        const firstScrolledBody =
          container?.querySelector<HTMLIFrameElement>('.epub-view iframe')?.contentDocument?.body ??
          null;
        expect(firstScrolledBody?.style.columnWidth ?? '').toBe('');
        expect(firstScrolledBody?.textContent).toContain('Chapter 1');
      });

      singleStartSession.applyAppearance({
        ...defaultAppearance,
        columns: 'single',
        flow: 'paginated',
      });
      await vi.waitFor(() => {
        expect(getActiveIframeBody(viewport)?.style.columnWidth).toBe('588px');
      });

      singleStartSession.applyAppearance({
        ...defaultAppearance,
        columns: 'two',
        flow: 'paginated',
      });
      await vi.waitFor(() => {
        expect(getActiveIframeBody(viewport)?.style.columnWidth).toBe('540px');
      });

      // Trigger rapid flow swaps and immediately destroy before Rendition.start's rAF fires
      singleStartSession.applyAppearance({
        ...defaultAppearance,
        columns: 'two',
        flow: 'scrolled',
      });
      singleStartSession.applyAppearance({
        ...defaultAppearance,
        columns: 'single',
        flow: 'paginated',
      });
      singleStartSession.destroy();
      await flushAnimationFrames();

      // 2. Start directly in 'scrolled' mode and tear down immediately after switching to paginated
      viewport.innerHTML = '';
      const scrolledStartSession = new ReaderSession(wideHarness.epubUrl);
      await scrolledStartSession.open(
        viewport,
        null,
        null,
        null,
        { ...defaultAppearance, columns: 'single', flow: 'scrolled' },
        vi.fn(),
        vi.fn(),
      );
      await vi.waitFor(() => {
        const container = viewport.querySelector<HTMLElement>('.epub-container');
        expect(container?.style.width).toBe('588px');
      });
      scrolledStartSession.applyAppearance({
        ...defaultAppearance,
        columns: 'single',
        flow: 'paginated',
      });
      scrolledStartSession.destroy();
      await flushAnimationFrames();

      expect(unhandledErrors).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      window.removeEventListener('error', onWindowError);
      shell.remove();
      wideHarness.cleanup();
    }
  });
});
