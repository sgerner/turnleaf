// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import type { Contents, Location } from 'epubjs';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DatabaseModule from '../database/database';
import { calculateVirtualWindow } from '../components/library-virtualization';
import { defaultAppearance, type Appearance } from './appearance';
import { contrastRatio, parseCssColor } from './color-contrast';
import hostileEpubFixture from './fixtures/hostile-epub.xhtml?raw';
import {
  TOC_OVERSCAN_ROWS,
  getRenderedTocIndices,
  indexToc,
  sectionLabelForHref,
  tocRowHeightFor,
} from './toc';

const { createBookMock, epubTestMode } = vi.hoisted(() => ({
  createBookMock: vi.fn<(...args: unknown[]) => unknown>(),
  epubTestMode: { useRealEpub: false },
}));
vi.mock('epubjs', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const realEpub = actual.default as (...args: unknown[]) => unknown;
  return {
    ...actual,
    default: (...args: unknown[]) =>
      epubTestMode.useRealEpub ? realEpub(...args) : createBookMock(...args),
  };
});

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    getPreferences: vi.fn(async () => new Map<string, string>()),
    setPreferences: vi.fn(async () => {}),
  };
});

import Reader from '../components/Reader.svelte';
import {
  createMockEpubHarness,
  createMockSpineContentHook,
  stubResizeObserver,
  type MockSpineSection,
} from './fixtures/session-test-helpers';
import {
  ReaderSession,
  parseCfiSpineIndex,
  registerEpubSpineSanitizer,
  resolveReaderKeyboardAction,
  resolveReaderSwipeAction,
  resolveReaderTapZone,
  sanitizeEpubDocument,
  type ReaderLinkReturnTarget,
  type ReaderLocation,
  type ReaderLocationOrigin,
} from './session';

const {
  book: mockBook,
  rendition: mockRendition,
  reset: resetMockEpubHarness,
} = createMockEpubHarness({ createBook: createBookMock });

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

function getRenditionListener(
  event:
    | 'click'
    | 'keydown'
    | 'mousedown'
    | 'mousemove'
    | 'mouseup'
    | 'relocated'
    | 'touchend'
    | 'touchmove'
    | 'touchstart',
): (...args: unknown[]) => void {
  const listener = mockRendition.on.mock.calls.find(([name]) => name === event)?.[1];
  if (typeof listener !== 'function') {
    throw new Error(`Expected rendition listener for "${event}"`);
  }
  return listener;
}

function location(cfi: string, href = 'chapter.xhtml', index = 0): Location {
  return {
    start: {
      cfi,
      href,
      index,
      percentage: 0.2,
      displayed: { page: 2, total: 10 },
    },
  } as Location;
}

const realCreateObjectUrl = URL.createObjectURL.bind(URL);
const realRevokeObjectUrl = URL.revokeObjectURL.bind(URL);

describe('ReaderSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetMockEpubHarness();
  });

  afterEach(() => {
    if (vi.isFakeTimers()) {
      vi.runOnlyPendingTimers();
    }
    vi.useRealTimers();
    document.documentElement.removeAttribute('style');
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.removeAttribute('data-mode');
    URL.createObjectURL = realCreateObjectUrl;
    URL.revokeObjectURL = realRevokeObjectUrl;
    vi.unstubAllGlobals();
  });

  it('refreshes archived stylesheet CSS when resource mappings change', async () => {
    const stylesheet = '.cover { background-image: url("../Images/cover.png"); }';
    const archiveUrlCache: Record<string, string> = {};
    const archive = {
      urlCache: archiveUrlCache,
      getText: vi.fn(async () => stylesheet),
    };
    const resources = {
      urls: ['Styles/book.css', 'Images/cover.png'],
      cssUrls: ['Styles/book.css'],
      replacementUrls: ['', 'blob:http://localhost/cover-v1'],
      settings: {
        archive,
        resolver: (href: string) => `/OEBPS/${href}`,
      },
    };
    const createdCss: Blob[] = [];
    let blobIndex = 0;
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      createdCss.push(blob as Blob);
      blobIndex += 1;
      return `blob:${window.location.origin}/stylesheet-${blobIndex}`;
    });
    const session = new ReaderSession('book.epub');
    const instrumentedResources = resources as typeof resources & {
      createCssFile?: (href: string) => Promise<string | undefined>;
    };

    try {
      (
        session as unknown as { installResourceCssSanitizer: (target: unknown) => void }
      ).installResourceCssSanitizer(resources);

      const first = await instrumentedResources.createCssFile?.('Styles/book.css');
      expect(first).toBe(`blob:${window.location.origin}/stylesheet-1`);
      expect(await createdCss[0]?.text()).toContain('blob:http://localhost/cover-v1');

      resources.replacementUrls[1] = 'blob:http://localhost/cover-v2';
      const second = await instrumentedResources.createCssFile?.('Styles/book.css');

      expect(second).toBe(`blob:${window.location.origin}/stylesheet-2`);
      expect(archive.getText).toHaveBeenCalledTimes(2);
      expect(await createdCss[1]?.text()).toContain('blob:http://localhost/cover-v2');

      resources.replacementUrls[1] = '';
      archiveUrlCache['/OEBPS/Images/cover.png'] = 'blob:http://localhost/archive-v1';
      const third = await instrumentedResources.createCssFile?.('Styles/book.css');
      expect(third).toBe(`blob:${window.location.origin}/stylesheet-3`);
      expect(await createdCss[2]?.text()).toContain('blob:http://localhost/archive-v1');

      archiveUrlCache['/OEBPS/Images/cover.png'] = 'blob:http://localhost/archive-v2';
      const fourth = await instrumentedResources.createCssFile?.('Styles/book.css');
      expect(fourth).toBe(`blob:${window.location.origin}/stylesheet-4`);
      expect(archive.getText).toHaveBeenCalledTimes(4);
      expect(await createdCss[3]?.text()).toContain('blob:http://localhost/archive-v2');
    } finally {
      session.destroy();
      createObjectUrl.mockRestore();
    }
  });

  it('fails closed before search loads sections when sanitizer hooks are unavailable', async () => {
    (mockBook.spine as unknown as { hooks?: unknown }).hooks = undefined;
    const missingSpineHookSession = new ReaderSession('book.epub');
    await expect(missingSpineHookSession.search('Chapter')).rejects.toThrow(
      /spine content sanitizer hook is unavailable/i,
    );
    expect(mockBook.load).not.toHaveBeenCalled();
    missingSpineHookSession.destroy();

    mockBook.spine.hooks = { content: createMockSpineContentHook() };
    const sectionLoad = vi.fn();
    mockBook.spine.sections = [
      {
        href: 'broken.xhtml',
        index: 0,
        hooks: {},
        load: sectionLoad,
      } as unknown as MockSpineSection,
    ];
    const missingSectionHookSession = new ReaderSession('book.epub');
    await expect(missingSectionHookSession.search('Chapter')).rejects.toThrow(
      /section content sanitizer hook is unavailable/i,
    );
    expect(sectionLoad).not.toHaveBeenCalled();
    expect(mockBook.load).not.toHaveBeenCalled();
    missingSectionHookSession.destroy();
  });

  it('does not index text removed from chapter content before search', async () => {
    const rawChapter = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><form><p>FormOnlyNeedle</p></form><p>VisibleIndexableNeedle passage.</p></body></html>',
      'application/xhtml+xml',
    );
    const section = {
      href: 'first.xhtml',
      index: 0,
      document: undefined as Document | undefined,
      contents: undefined as Element | undefined,
      hooks: mockBook.spine.hooks,
      async load() {
        section.document = rawChapter;
        section.contents = rawChapter.documentElement;
        await mockBook.spine.hooks.content.trigger(rawChapter, section);
        return section.contents;
      },
      cfiFromRange: () => 'epubcfi(/6/2!/4/2/1:0)',
      unload() {
        section.document = undefined;
        section.contents = undefined;
      },
    };
    mockBook.spine.sections = [section as unknown as MockSpineSection];
    const session = new ReaderSession('book.epub');

    try {
      const visibleResults = await session.search('VisibleIndexableNeedle');
      expect(visibleResults).toHaveLength(1);
      expect(visibleResults[0]?.excerpt).toContain('VisibleIndexableNeedle');
      expect(await session.search('FormOnlyNeedle')).toEqual([]);
    } finally {
      session.destroy();
    }
  });

  it('resolves a safe nested same-origin blob stylesheet import', async () => {
    const blobStyles = new Map([
      [
        `blob:${window.location.origin}/reader-style-a`,
        `@import "blob:${window.location.origin}/reader-style-b";\n.reader-layout { color: rgb(12, 34, 56); }`,
      ],
      [`blob:${window.location.origin}/reader-style-b`, '.reader-import { font-style: italic; }'],
    ]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const href = input instanceof URL ? input.href : String(input);
        const body = blobStyles.get(href);
        return {
          ok: body !== undefined,
          text: async () => body ?? '',
        } as Response;
      }),
    );
    const document = new DOMParser().parseFromString(
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="blob:${window.location.origin}/reader-style-a" /></head><body><p>Reader content</p></body></html>`,
      'application/xhtml+xml',
    );

    await sanitizeEpubDocument(document);

    expect(document.querySelector('link[rel="stylesheet"]')).toBeNull();
    expect(document.querySelector('style')?.textContent).toContain('.reader-layout');
    expect(document.querySelector('style')?.textContent).toContain('.reader-import');
  });

  it('sanitizes and preserves safe CSSOM-backed styles in HTML documents', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    try {
      const htmlDocument = frame.contentDocument!;
      const cssomStyle = htmlDocument.createElement('style');
      htmlDocument.head.appendChild(cssomStyle);
      cssomStyle.sheet?.insertRule('.reader-layout { column-width: 320px; }', 0);

      expect(cssomStyle.textContent).toBe('');
      expect(cssomStyle.sheet?.cssRules.length).toBe(1);

      await sanitizeEpubDocument(htmlDocument);

      expect(cssomStyle.isConnected).toBe(true);
      expect(cssomStyle.textContent).toContain('.reader-layout');
      expect(cssomStyle.sheet?.cssRules.length).toBe(1);
    } finally {
      frame.remove();
    }
  });

  it('forwards EPUB iframe key events to the reader and removes the listener on destroy', async () => {
    const onKeyboardNavigation = vi.fn();
    const session = new ReaderSession('book.epub');

    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
      undefined,
      onKeyboardNavigation,
    );

    expect(mockRendition.on).toHaveBeenCalledWith('keydown', onKeyboardNavigation);
    session.destroy();
    expect(mockRendition.off).toHaveBeenCalledWith('keydown', onKeyboardNavigation);
    expect(mockBook.destroy).toHaveBeenCalledOnce();
  });

  it('ignores Shift+Arrow selection keys and open panels while clearing selection on Escape', () => {
    expect(resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowRight' }))).toBe(
      'next',
    );
    expect(resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))).toBe(
      'previous',
    );
    expect(
      resolveReaderKeyboardAction(
        new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true }),
      ),
    ).toBeNull();
    expect(
      resolveReaderKeyboardAction(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true }),
      ),
    ).toBeNull();
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: ' ', shiftKey: true })),
    ).toBeNull();
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowRight' }), {
        hasOpenPanel: true,
      }),
    ).toBeNull();
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'Escape' }), {
        hasOpenPanel: true,
        hasSelection: true,
      }),
    ).toBeNull();

    const actionButton = document.createElement('button');
    document.body.append(actionButton);
    const escapeOnButton = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
    Object.defineProperty(escapeOnButton, 'target', { value: actionButton });
    expect(resolveReaderKeyboardAction(escapeOnButton, { hasSelection: true })).toBe(
      'clear-selection',
    );
    expect(resolveReaderKeyboardAction(escapeOnButton, { hasSelection: false })).toBeNull();
    actionButton.remove();

    for (const mediaTag of ['audio', 'video'] as const) {
      const mediaElement = document.createElement(mediaTag);
      const spaceOnMedia = new KeyboardEvent('keydown', { key: ' ', bubbles: true });
      Object.defineProperty(spaceOnMedia, 'target', { value: mediaElement });
      expect(resolveReaderKeyboardAction(spaceOnMedia)).toBeNull();
      const arrowOnMedia = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true });
      Object.defineProperty(arrowOnMedia, 'target', { value: mediaElement });
      expect(resolveReaderKeyboardAction(arrowOnMedia)).toBeNull();
    }
  });

  it('turns pages on ordinary content clicks while leaving links, media controls, and text selection available', async () => {
    const onTap = vi.fn();
    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), onTap);
    const click = getRenditionListener('click');
    const frame = document.createElement('iframe');
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    const contents = {
      window: {
        frameElement: frame,
        innerWidth: 300,
        getSelection: () => ({ isCollapsed: true }),
      },
    };
    click({ target: document.createElement('a'), clientX: 250 }, contents);
    click({ target: document.createElement('audio'), clientX: 40 }, contents);
    click({ target: document.createElement('video'), clientX: 250 }, contents);
    click(
      { target: document.createElement('p'), clientX: 250 },
      {
        window: {
          frameElement: frame,
          innerWidth: 300,
          getSelection: () => ({ isCollapsed: false }),
        },
      },
    );
    expect(onTap).not.toHaveBeenCalled();

    click({ target: document.createElement('p'), clientX: 250 }, contents);
    expect(onTap).toHaveBeenCalledExactlyOnceWith('next');
    session.destroy();
  });

  it('coalesces selectionchange updates, flushes on pointer end, and clears collapse immediately', async () => {
    vi.useFakeTimers();
    const session = new ReaderSession('book.epub');
    const onSelection = vi.fn();
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
      onSelection,
    );

    const removeSelectionListeners = vi.fn();
    const cfiFromRange = vi.fn(() => 'selected-cfi');
    const registerSelection = mockRendition.hooks.content.register.mock.calls[1]?.[0];
    const text = document.createTextNode('Chapter One');
    document.body.append(text);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    const range = document.createRange();
    range.selectNodeContents(text);
    selection.addRange(range);
    registerSelection({
      window,
      document,
      cfiFromRange,
      removeSelectionListeners,
    });

    expect(removeSelectionListeners).toHaveBeenCalledOnce();

    for (let step = 0; step < 5; step += 1) {
      document.dispatchEvent(new Event('selectionchange'));
      vi.advanceTimersByTime(40);
    }
    expect(cfiFromRange).not.toHaveBeenCalled();
    expect(onSelection).not.toHaveBeenCalled();

    vi.advanceTimersByTime(80);
    expect(cfiFromRange).toHaveBeenCalledOnce();
    expect(onSelection).toHaveBeenLastCalledWith({ cfi: 'selected-cfi', text: 'Chapter One' });

    // Pointer-end flush resolves pending selection immediately without duplicate mouseup work.
    cfiFromRange.mockClear();
    onSelection.mockClear();
    document.dispatchEvent(new Event('selectionchange'));
    expect(cfiFromRange).not.toHaveBeenCalled();
    document.dispatchEvent(new Event('pointerup'));
    document.dispatchEvent(new Event('mouseup'));
    document.dispatchEvent(new Event('touchend'));
    expect(cfiFromRange).toHaveBeenCalledOnce();
    expect(onSelection).toHaveBeenCalledExactlyOnceWith({
      cfi: 'selected-cfi',
      text: 'Chapter One',
    });

    // Collapsing cancels any pending debounce and clears immediately.
    cfiFromRange.mockClear();
    document.dispatchEvent(new Event('selectionchange'));
    selection.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
    expect(onSelection).toHaveBeenLastCalledWith(null);
    vi.advanceTimersByTime(200);
    expect(cfiFromRange).not.toHaveBeenCalled();

    // Link or page relocation cancels pending debounce and clears active selection immediately.
    const relocated = getRenditionListener('relocated');
    const click = getRenditionListener('click');
    relocated(location('source-cfi'));
    selection.addRange(range);
    vi.advanceTimersByTime(0);
    cfiFromRange.mockClear();
    onSelection.mockClear();
    document.dispatchEvent(new Event('selectionchange'));
    const internalLink = document.createElement('a');
    internalLink.setAttribute('href', '#footnote');
    click(
      { target: internalLink, clientX: 100 },
      { window: { getSelection: () => ({ isCollapsed: true }) } },
    );
    relocated(location('destination-cfi'));
    expect(onSelection).toHaveBeenCalledExactlyOnceWith(null);
    vi.advanceTimersByTime(200);
    expect(cfiFromRange).not.toHaveBeenCalled();

    // Pending timers and listeners are cleaned up on destroy.
    onSelection.mockClear();
    document.dispatchEvent(new Event('selectionchange'));
    session.destroy();
    vi.advanceTimersByTime(200);
    document.dispatchEvent(new Event('selectionchange'));
    expect(cfiFromRange).not.toHaveBeenCalled();
    expect(onSelection).not.toHaveBeenCalled();

    selection.removeAllRanges();
    text.remove();
  });

  it('keeps the selected passage active when Tab blurs the EPUB iframe', async () => {
    vi.useFakeTimers();
    const session = new ReaderSession('book.epub');
    const onSelection = vi.fn();
    const viewport = document.createElement('div');
    const frame = document.createElement('iframe');
    const highlightButton = document.createElement('button');
    viewport.append(frame);
    document.body.append(viewport, highlightButton);

    await session.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
      onSelection,
    );

    const registerSelection = mockRendition.hooks.content.register.mock.calls[1]?.[0];
    const doc = document.implementation.createHTMLDocument('chapter');
    const paragraph = doc.createElement('p');
    paragraph.textContent = 'Selected with Shift+Arrow';
    doc.body.append(paragraph);

    let collapsed = false;
    const contentsWindow = new EventTarget() as Window & EventTarget;
    Object.defineProperties(contentsWindow, {
      frameElement: { value: frame },
      getSelection: {
        value: () =>
          collapsed
            ? { isCollapsed: true, rangeCount: 0, toString: () => '' }
            : {
                isCollapsed: false,
                rangeCount: 1,
                toString: () => 'Selected with Shift+Arrow',
                getRangeAt: () => {
                  const range = doc.createRange();
                  range.selectNodeContents(paragraph);
                  return range;
                },
              },
      },
    });

    registerSelection({
      window: contentsWindow,
      document: doc,
      cfiFromRange: () => 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:25)',
    });

    doc.dispatchEvent(new Event('selectionchange'));
    vi.advanceTimersByTime(120);
    expect(onSelection).toHaveBeenLastCalledWith({
      cfi: 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:25)',
      text: 'Selected with Shift+Arrow',
    });

    doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    highlightButton.focus();
    contentsWindow.dispatchEvent(new Event('blur'));
    collapsed = true;
    doc.dispatchEvent(new Event('selectionchange'));

    expect(onSelection).toHaveBeenCalledTimes(1);

    doc.dispatchEvent(new Event('mousedown'));
    doc.dispatchEvent(new Event('selectionchange'));
    expect(onSelection).toHaveBeenLastCalledWith(null);

    // Pressing Tab before the 120 ms selection debounce fires flushes immediately and keeps selection on blur.
    onSelection.mockClear();
    collapsed = false;
    doc.dispatchEvent(new Event('selectionchange'));
    expect(onSelection).not.toHaveBeenCalled();
    doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(onSelection).toHaveBeenCalledExactlyOnceWith({
      cfi: 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:25)',
      text: 'Selected with Shift+Arrow',
    });
    highlightButton.focus();
    contentsWindow.dispatchEvent(new Event('blur'));
    collapsed = true;
    doc.dispatchEvent(new Event('selectionchange'));
    vi.advanceTimersByTime(200);
    expect(onSelection).toHaveBeenCalledTimes(1);

    // clearTextSelection resets the Tab-blur guard and cancels pending timers; Escape flushes before key handling.
    session.clearTextSelection();
    doc.dispatchEvent(new Event('selectionchange'));
    expect(onSelection).toHaveBeenLastCalledWith(null);
    onSelection.mockClear();
    collapsed = false;
    doc.dispatchEvent(new Event('selectionchange'));
    doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onSelection).toHaveBeenCalledExactlyOnceWith({
      cfi: 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:25)',
      text: 'Selected with Shift+Arrow',
    });

    session.destroy();
    viewport.remove();
    highlightButton.remove();
  });

  it('lists visible block passages and falls back to the current location CFI range for bare text', async () => {
    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const frame = document.createElement('iframe');
    container.append(frame);
    viewport.append(container);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 900, 400));

    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const relocated = mockRendition.on.mock.calls.find(([name]) => name === 'relocated')?.[1];

    const doc = document.implementation.createHTMLDocument('chapter');
    const quote = doc.createElement('blockquote');
    const first = doc.createElement('p');
    first.textContent = 'Visible opening passage';
    vi.spyOn(first, 'getClientRects').mockReturnValue([
      new DOMRect(24, 20, 240, 40),
    ] as unknown as DOMRectList);
    quote.append(first);

    const second = doc.createElement('p');
    second.textContent = 'Next column passage';
    vi.spyOn(second, 'getClientRects').mockReturnValue([
      new DOMRect(340, 20, 240, 40),
    ] as unknown as DOMRectList);
    doc.body.append(quote, second);

    await prepareContents({
      window: { frameElement: frame },
      document: doc,
      sectionIndex: 0,
      range: () => {
        const range = doc.createRange();
        range.selectNodeContents(doc.body);
        return range;
      },
      cfiFromRange: (range: Range) =>
        range.toString().includes('Bare chapter text') ? '' : `cfi:${range.toString().trim()}`,
    });

    relocated({
      start: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/2/1:0)',
        displayed: { page: 1, total: 3 },
      },
      end: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/2/1:23)',
        displayed: { page: 1, total: 3 },
      },
    });

    expect(session.getVisiblePassages()).toEqual([
      { cfi: 'cfi:Visible opening passage', text: 'Visible opening passage' },
    ]);

    // Bare text inside <div> without matching block tags falls back to start.cfi..end.cfi.
    doc.body.innerHTML = '<div>Bare chapter text without paragraph tags</div>';
    relocated({
      start: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        displayed: { page: 2, total: 3 },
      },
      end: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:40)',
        displayed: { page: 2, total: 3 },
      },
    });

    expect(session.getVisiblePassages()).toEqual([
      {
        cfi: 'epubcfi(/6/2!/4/2,/1:0,/1:40)',
        text: 'Bare chapter text without paragraph tags',
      },
    ]);

    session.destroy();
  });

  it('clears the active EPUB text selection', async () => {
    const session = new ReaderSession('book.epub');
    const paragraph = document.createElement('p');
    paragraph.textContent = 'Selected passage';
    document.body.append(paragraph);
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection();
    selection?.addRange(range);

    mockRendition.getContents.mockReturnValue([{ document, window } as unknown as Contents]);
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    session.clearTextSelection();

    expect(selection?.rangeCount).toBe(0);
    session.destroy();
    paragraph.remove();
  });

  it('does not offer whole-chapter text as a page passage without viewport or location geometry', async () => {
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const relocated = getRenditionListener('relocated');
    const doc = document.implementation.createHTMLDocument('chapter');
    doc.body.innerHTML = '<p>Current page passage</p><p>Later chapter text</p>';

    await prepareContents({
      window: { frameElement: document.createElement('iframe') },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: (range: Range) => `cfi:${range.toString().trim()}`,
    });
    relocated({
      start: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        displayed: { page: 1, total: 4 },
      },
      end: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:24)',
        displayed: { page: 1, total: 4 },
      },
    });

    expect(session.getVisiblePassages()).toEqual([]);
    session.destroy();
  });

  it('indexes the spine once across repeated relocation events', async () => {
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    const relocated = getRenditionListener('relocated');
    const start = { href: 'second.xhtml', index: 1, cfi: '', displayed: { page: 1, total: 4 } };
    relocated({ start });
    relocated({ start: { ...start, displayed: { page: 2, total: 4 } } });

    expect(mockBook.spine.each).toHaveBeenCalledOnce();
    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({ percentage: 0.625 }),
      'restore',
    );
    session.destroy();
  });

  it('keeps nested EPUB navigation entries in the table of contents', () => {
    mockBook.navigation.toc = [
      {
        label: 'Part One',
        href: 'part-one.xhtml',
        subitems: [{ label: 'Chapter One', href: 'chapter-one.xhtml' }],
      },
    ];

    expect(new ReaderSession('book.epub').tableOfContents()).toEqual([
      {
        label: 'Part One',
        href: 'part-one.xhtml',
        children: [{ label: 'Chapter One', href: 'chapter-one.xhtml', children: [] }],
      },
    ]);
  });

  it('normalizes subdirectory nav.xhtml and display targets to OPF-relative spine hrefs', async () => {
    mockBook.spine.sections = [
      { href: 'Text/part-one.xhtml', index: 0 },
      { href: 'Text/Chapter%201.xhtml', index: 1 },
    ];
    mockBook.packaging = { navPath: 'Text/nav.xhtml', ncxPath: false };
    mockBook.navigation.toc = [
      {
        label: 'Part One',
        href: 'part-one.xhtml#opening',
        subitems: [{ label: 'Chapter One', href: 'Chapter 1.xhtml#scene-1' }],
      },
    ];

    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    const toc = session.tableOfContents();
    expect(toc).toEqual([
      {
        label: 'Part One',
        href: 'Text/part-one.xhtml#opening',
        children: [{ label: 'Chapter One', href: 'Text/Chapter%201.xhtml#scene-1', children: [] }],
      },
    ]);

    mockRendition.display.mockClear();
    await session.display('Chapter 1.xhtml#scene-1');
    expect(mockRendition.display).toHaveBeenCalledWith('Text/Chapter%201.xhtml#scene-1');
    session.destroy();
  });

  it('indexes and windows a 1,500-chapter table of contents without scanning every row', () => {
    const chapterCount = 1_500;
    mockBook.spine.sections = Array.from({ length: chapterCount }, (_, index) => ({
      href: `Text/ch-${index + 1}.xhtml`,
      index,
    }));
    mockBook.packaging = { navPath: 'Text/nav.xhtml', ncxPath: 'toc.ncx' };
    mockBook.navigation.toc = Array.from({ length: chapterCount }, (_, idx) => ({
      label: idx === 14 ? '   ' : `Chapter ${idx + 1}`,
      href: `ch-${idx + 1}.xhtml#start`,
    }));

    const session = new ReaderSession('book.epub');
    const spineHrefs = session.spineHrefs();
    expect(spineHrefs).toHaveLength(chapterCount);
    expect(spineHrefs[0]).toBe('Text/ch-1.xhtml');
    expect(spineHrefs[14]).toBe('Text/ch-15.xhtml');

    const indexed = indexToc(session.tableOfContents(), spineHrefs);
    expect(indexed.items).toHaveLength(chapterCount);
    expect(indexed.items[14]?.displayLabel).toBe('Section 15');
    expect(sectionLabelForHref(indexed.labels, 'Text/ch-1200.xhtml', 1_199)).toBe('Chapter 1200');
    expect(sectionLabelForHref(indexed.labels, 'Text/missing.xhtml', 1_499)).toBe('Section 1500');

    const activeRow = indexed.firstRowBySectionHref.get('Text/ch-900.xhtml')!;
    expect(activeRow).toBe(899);

    const rowHeight = tocRowHeightFor(32, 1.067);
    const window = calculateVirtualWindow(
      indexed.items.length,
      1,
      rowHeight,
      activeRow * rowHeight,
      384,
      TOC_OVERSCAN_ROWS,
    );
    const rendered = getRenderedTocIndices(indexed.items.length, window, -1);

    expect(rendered).not.toContain(0);
    expect(rendered).not.toContain(1_499);
    expect(rendered[0]).toBe(window.startIndex);
    expect(rendered.at(-1)).toBe(window.endIndex - 1);
    expect(rendered).toContain(activeRow);
    expect(rendered.length).toBeLessThan(25);
    session.destroy();
  });

  it('renders post-theme non-interactive SVG highlights, realigns single-page reflows, and skips hit-testing on taps', async () => {
    const validCfi = 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:8)';
    const staleCfi = 'epubcfi(/6/2!/4/99/1:0,/1:0,/1:4)';
    const session = new ReaderSession('book.epub');
    session.updateHighlights([{ cfi: validCfi }, { cfi: staleCfi }]);

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    const onTap = vi.fn();
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), onTap);

    expect(mockRendition.annotations.highlight).not.toHaveBeenCalled();
    expect(mockRendition.annotations.remove).not.toHaveBeenCalled();

    const rendered = mockRendition.on.mock.calls.find(([name]) => name === 'rendered')?.[1];
    const removed = mockRendition.on.mock.calls.find(([name]) => name === 'removed')?.[1];
    const click = mockRendition.on.mock.calls.find(([name]) => name === 'click')?.[1];

    // Chapter with zero highlights skips resizeCheck and SVG creation completely.
    const emptyViewElement = document.createElement('div');
    const emptyView = {
      index: 1,
      element: emptyViewElement,
      iframe: document.createElement('iframe'),
      contents: {
        document: document.implementation.createHTMLDocument('second'),
        window: { scrollX: 0, scrollY: 0 },
        resizeCheck: vi.fn(),
        range: vi.fn(),
      },
    };
    rendered({ index: 1 }, emptyView);
    expect(emptyView.contents.resizeCheck).not.toHaveBeenCalled();
    expect(emptyViewElement.querySelector('svg')).toBeNull();

    // Chapter with highlights runs resizeCheck before reading client rects and tolerates stale CFIs.
    let currentRects = [new DOMRect(24, 48, 180, 20), new DOMRect(24, 48, 90, 20)];
    let pendingReflowRects: DOMRect[] | null = [new DOMRect(32, 76, 160, 24)];
    const contentDoc = document.implementation.createHTMLDocument('first');
    const addDocListenerSpy = vi.spyOn(contentDoc, 'addEventListener');
    const resizeCheck = vi.fn(() => {
      if (pendingReflowRects) {
        currentRects = pendingReflowRects;
        pendingReflowRects = null;
      }
    });
    const viewElement = document.createElement('div');
    viewElement.style.width = '300px';
    viewElement.style.height = '400px';
    const frame = document.createElement('iframe');
    frame.style.width = '300px';
    frame.style.height = '400px';
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    vi.spyOn(viewElement, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    const view = {
      index: 0,
      element: viewElement,
      iframe: frame,
      contents: {
        document: contentDoc,
        window: {
          frameElement: frame,
          innerWidth: 300,
          scrollX: 0,
          scrollY: 0,
          getSelection: () => ({ isCollapsed: true }),
        },
        resizeCheck,
        range: vi.fn((cfi: string) => {
          if (cfi === staleCfi) throw new Error('Stale CFI');
          return { getClientRects: () => currentRects } as unknown as Range;
        }),
      },
    };

    rendered({ index: 0 }, view);
    expect(resizeCheck).toHaveBeenCalledOnce();
    expect(addDocListenerSpy).not.toHaveBeenCalled();

    const overlay = viewElement.querySelector('svg.turnleaf-highlight-layer');
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute('aria-hidden')).toBe('true');
    expect(overlay?.getAttribute('pointer-events')).toBe('none');
    const rects = overlay?.querySelectorAll('g.turnleaf-highlight rect');
    expect(rects).toHaveLength(1);
    expect(rects?.[0]?.getAttribute('x')).toBe('32');
    expect(rects?.[0]?.getAttribute('y')).toBe('76');

    // Tapping performs zero mark hit-testing reads, and accessible SVG attributes are applied.
    const markGroup = overlay!.querySelector('g.turnleaf-highlight')!;
    expect(markGroup.getAttribute('fill')).toMatch(/^#[0-9a-f]{6}$/);
    expect(markGroup.getAttribute('fill-opacity')).toMatch(/^0\.\d{2}$/);
    expect(markGroup.getAttribute('stroke')).toMatch(/^#[0-9a-f]{6}$/);
    expect(markGroup.getAttribute('stroke-opacity')).toBe('1');
    expect(markGroup.getAttribute('stroke-width')).toBe('1.5');
    expect(markGroup.getAttribute('mix-blend-mode')).toBe('normal');
    const markBoundsSpy = vi.spyOn(markGroup, 'getBoundingClientRect');
    contentDoc.dispatchEvent(new Event('touchstart'));
    contentDoc.dispatchEvent(new Event('mousedown'));
    contentDoc.dispatchEvent(new Event('mouseup'));
    contentDoc.dispatchEvent(new Event('click'));
    click({ target: contentDoc.body, clientX: 260 }, view.contents);
    expect(onTap).toHaveBeenCalledExactlyOnceWith('next');
    expect(markBoundsSpy).not.toHaveBeenCalled();

    // Single-page layout change realigns highlights via resizeCheck even without view reframe, including publisherStyles toggles.
    pendingReflowRects = [new DOMRect(40, 112, 200, 30)];
    session.applyAppearance({ ...defaultAppearance, fontSize: 28, margin: 32 });
    expect(resizeCheck).toHaveBeenCalledTimes(2);
    const realignedRect = viewElement.querySelector('g.turnleaf-highlight rect');
    expect(realignedRect?.getAttribute('x')).toBe('40');
    expect(realignedRect?.getAttribute('y')).toBe('112');
    expect(realignedRect?.getAttribute('width')).toBe('200');
    expect(realignedRect?.getAttribute('height')).toBe('30');

    pendingReflowRects = [new DOMRect(28, 96, 224, 28)];
    session.applyAppearance({
      ...defaultAppearance,
      fontSize: 28,
      margin: 32,
      publisherStyles: false,
    });
    expect(resizeCheck).toHaveBeenCalledTimes(3);
    const publisherOverrideRect = viewElement.querySelector('g.turnleaf-highlight rect');
    expect(publisherOverrideRect?.getAttribute('x')).toBe('28');
    expect(publisherOverrideRect?.getAttribute('y')).toBe('96');
    expect(publisherOverrideRect?.getAttribute('width')).toBe('224');
    expect(publisherOverrideRect?.getAttribute('height')).toBe('28');

    // Clearing highlights removes the SVG overlay; re-adding and unloading/removing view cleans up state.
    session.updateHighlights([]);
    expect(viewElement.querySelector('svg')).toBeNull();

    session.updateHighlights([{ cfi: validCfi }]);
    expect(viewElement.querySelector('svg')).not.toBeNull();
    const unloaded = mockRendition.hooks.unloaded.register.mock.calls[0]?.[0];
    unloaded?.(view);
    expect(viewElement.querySelector('svg')).toBeNull();

    rendered({ index: 0 }, view);
    expect(viewElement.querySelector('svg')).not.toBeNull();
    removed({ index: 0 }, view);
    expect(viewElement.querySelector('svg')).toBeNull();

    session.destroy();
    expect(mockRendition.off).toHaveBeenCalledWith('rendered', rendered);
    expect(mockRendition.off).toHaveBeenCalledWith('removed', removed);
  });

  it('refreshes active highlights with mode-aware and eink grayscale fills when appearance or theme changes', async () => {
    const prevTheme = document.documentElement.dataset.theme;
    const cfi = 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:8)';
    try {
      const viewport = document.createElement('div');
      const session = new ReaderSession('book.epub');
      await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());

      const viewElement = document.createElement('div');
      viewElement.className = 'epub-view';
      const frame = document.createElement('iframe');
      viewElement.append(frame);
      viewport.append(viewElement);
      const resizeCheck = vi.fn();
      const view = {
        index: 0,
        element: viewElement,
        iframe: frame,
        contents: {
          document: document.implementation.createHTMLDocument('chapter'),
          window: { frameElement: frame, scrollX: 0, scrollY: 0 },
          sectionIndex: 0,
          resizeCheck,
          range: () =>
            ({ getClientRects: () => [new DOMRect(16, 24, 160, 20)] }) as unknown as Range,
        },
      };
      const rendered = mockRendition.on.mock.calls.find(([name]) => name === 'rendered')?.[1];
      rendered({ index: 0 }, view);

      const readHighlightStyles = () => {
        const group = viewElement.querySelector('g.turnleaf-highlight');
        return {
          fill: group?.getAttribute('fill') ?? '',
          'fill-opacity': group?.getAttribute('fill-opacity') ?? '',
          stroke: group?.getAttribute('stroke') ?? '',
          'stroke-opacity': group?.getAttribute('stroke-opacity') ?? '',
          'stroke-width': group?.getAttribute('stroke-width') ?? '',
          'mix-blend-mode': group?.getAttribute('mix-blend-mode') ?? '',
        };
      };

      session.updateHighlights([{ cfi }]);
      expect(mockRendition.annotations.highlight).not.toHaveBeenCalled();
      expect(resizeCheck).toHaveBeenCalledOnce();
      const lightHighlight = readHighlightStyles();
      expect(lightHighlight).toEqual(
        expect.objectContaining({
          fill: expect.stringMatching(/^#[0-9a-f]{6}$/),
          'fill-opacity': expect.stringMatching(/^0\.\d{2}$/),
          stroke: expect.stringMatching(/^#[0-9a-f]{6}$/),
          'mix-blend-mode': 'normal',
        }),
      );

      vi.clearAllMocks();
      session.applyAppearance({ ...defaultAppearance, mode: 'dark' });
      expect(mockRendition.annotations.remove).not.toHaveBeenCalled();
      expect(mockRendition.annotations.highlight).not.toHaveBeenCalled();
      expect(resizeCheck).not.toHaveBeenCalled();
      const darkHighlight = readHighlightStyles();
      expect(darkHighlight).not.toEqual(lightHighlight);
      expect(mockRendition.display).not.toHaveBeenCalled();

      vi.clearAllMocks();
      document.documentElement.dataset.theme = 'eink';
      session.applyAppearance({ ...defaultAppearance, mode: 'dark' });
      expect(mockRendition.annotations.remove).not.toHaveBeenCalled();
      expect(mockRendition.annotations.highlight).not.toHaveBeenCalled();
      expect(resizeCheck).not.toHaveBeenCalled();
      const einkDark = readHighlightStyles();
      const einkDarkFill = parseCssColor(einkDark.fill ?? '')!;
      const einkDarkStroke = parseCssColor(einkDark.stroke ?? '')!;
      expect(einkDarkFill[0]).toBe(einkDarkFill[1]);
      expect(einkDarkFill[1]).toBe(einkDarkFill[2]);
      expect(einkDarkStroke[0]).toBe(einkDarkStroke[1]);
      expect(einkDarkStroke[1]).toBe(einkDarkStroke[2]);
      expect(mockRendition.display).not.toHaveBeenCalled();

      vi.clearAllMocks();
      session.applyAppearance({ ...defaultAppearance, mode: 'light' });
      expect(mockRendition.annotations.remove).not.toHaveBeenCalled();
      expect(mockRendition.annotations.highlight).not.toHaveBeenCalled();
      expect(resizeCheck).not.toHaveBeenCalled();
      const einkLight = readHighlightStyles();
      const einkLightFill = parseCssColor(einkLight.fill ?? '')!;
      const einkLightStroke = parseCssColor(einkLight.stroke ?? '')!;
      expect(einkLightFill[0]).toBe(einkLightFill[1]);
      expect(einkLightFill[1]).toBe(einkLightFill[2]);
      expect(einkLightStroke[0]).toBe(einkLightStroke[1]);
      expect(einkLightStroke[1]).toBe(einkLightStroke[2]);
      expect(einkLight).not.toEqual(einkDark);
      expect(mockRendition.display).not.toHaveBeenCalled();

      session.destroy();
    } finally {
      if (prevTheme === undefined) {
        delete document.documentElement.dataset.theme;
      } else {
        document.documentElement.dataset.theme = prevTheme;
      }
    }
  });

  it('reflows the rendition when the reader viewport changes size', async () => {
    const resizeObserver = stubResizeObserver();

    const viewport = document.createElement('div');
    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
    expect(mockBook.renderTo).toHaveBeenCalledWith(
      viewport,
      expect.objectContaining({
        gap: 0,
        flow: 'paginated',
        spread: 'none',
        allowScriptedContent: false,
      }),
    );
    resizeObserver.trigger(480, 640);

    expect(mockRendition.resize).toHaveBeenCalledWith(480, 640);
    session.destroy();
  });

  it('aborts an in-flight display during a resize, cleans up the aborted view, and reports the final CFI', async () => {
    vi.useFakeTimers();
    const resizeObserver = stubResizeObserver();

    const firstHighlightCfi = 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:8)';
    const secondHighlightCfi = 'epubcfi(/6/4!/4/2/1:0,/1:0,/1:8)';
    const initialCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const targetCfi = 'epubcfi(/6/4!/4/2/1:0)';
    const finalCfi = 'epubcfi(/6/2!/4/2/1:6)';

    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    viewport.append(container);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));

    let activeViews: unknown[] = [];
    (mockRendition as { views?: () => unknown[] }).views = () => activeViews;

    const onLocation = vi.fn();
    const onSelection = vi.fn();
    const session = new ReaderSession('book.epub');
    session.updateHighlights([{ cfi: firstHighlightCfi }, { cfi: secondHighlightCfi }]);

    await session.open(
      viewport,
      initialCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
      onSelection,
    );

    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const registerSelection = mockRendition.hooks.content.register.mock.calls[1]?.[0];
    const rendered = mockRendition.on.mock.calls.find(([name]) => name === 'rendered')?.[1];
    const resized = mockRendition.on.mock.calls.find(([name]) => name === 'resized')?.[1];
    const relocated = getRenditionListener('relocated');

    const makeView = (sectionIndex: number, rect: DOMRect) => {
      const element = document.createElement('div');
      const iframe = document.createElement('iframe');
      element.append(iframe);
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 480, 640));
      vi.spyOn(iframe, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 480, 640));
      const doc = document.implementation.createHTMLDocument(`section-${sectionIndex}`);
      const paragraph = doc.createElement('p');
      paragraph.textContent = `Section ${sectionIndex} passage`;
      doc.body.append(paragraph);
      const contentsWindow = new EventTarget() as Window & EventTarget;
      Object.defineProperties(contentsWindow, {
        frameElement: { value: iframe, configurable: true },
        scrollX: { value: 0 },
        scrollY: { value: 0 },
        getSelection: {
          value: () => ({
            isCollapsed: false,
            rangeCount: 1,
            toString: () => paragraph.textContent ?? '',
            getRangeAt: () => {
              const range = doc.createRange();
              range.selectNodeContents(paragraph);
              return range;
            },
          }),
        },
      });
      const contents = {
        document: doc,
        window: contentsWindow,
        sectionIndex,
        resizeCheck: vi.fn(),
        cfiFromRange: () => `epubcfi(/6/${(sectionIndex + 1) * 2}!/4/2/1:0,/1:0,/1:7)`,
        range: () => ({ getClientRects: () => [rect] }) as unknown as Range,
      };
      return {
        index: sectionIndex,
        displayed: true as boolean,
        element,
        iframe,
        contents: contents as typeof contents | undefined,
        rawContents: contents,
      };
    };

    const initialView = makeView(0, new DOMRect(20, 32, 160, 20));
    container.append(initialView.element);
    activeViews = [initialView];
    await prepareContents(initialView.rawContents);
    registerSelection(initialView.rawContents);
    rendered({ index: 0 }, initialView);
    relocated({
      start: {
        cfi: initialCfi,
        href: 'first.xhtml',
        index: 0,
        percentage: 0,
        displayed: { page: 1, total: 4 },
      },
    } as Location);

    expect(initialView.element.querySelector('svg.turnleaf-highlight-layer')).not.toBeNull();

    // Start a debounced selection on Chapter 1, then kick off an in-flight display to Chapter 2.
    initialView.rawContents.document.dispatchEvent(new Event('selectionchange'));
    onLocation.mockClear();
    onSelection.mockClear();

    const abortedView = makeView(1, new DOMRect(24, 40, 180, 22));
    let rejectInFlightDisplay: ((reason?: unknown) => void) | null = null;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          container.append(abortedView.element);
          activeViews = [abortedView];
          rejectInFlightDisplay = reject;
        }),
    );

    const inFlightDisplay = session.displayCfi(targetCfi);

    // Resize arrives while displayCfi(targetCfi) is still in flight, clearing views and aborting the display.
    mockRendition.resize.mockImplementationOnce(() => {
      initialView.displayed = false;
      initialView.contents = undefined;
      initialView.element.remove();
      abortedView.element.remove();
      activeViews = [];
      rejectInFlightDisplay?.(new Error('Display aborted by resize'));
      resized?.();
    });

    resizeObserver.trigger(480, 640);

    expect(mockRendition.resize).toHaveBeenCalledWith(480, 640);
    expect(await inFlightDisplay).toBe(false);

    // Late callbacks from the orphaned view must not render overlays, run resizeCheck, or attach listeners.
    await prepareContents(abortedView.rawContents);
    registerSelection(abortedView.rawContents);
    rendered({ index: 1 }, abortedView);
    abortedView.rawContents.document.dispatchEvent(new Event('selectionchange'));
    expect(abortedView.rawContents.resizeCheck).not.toHaveBeenCalled();
    expect(abortedView.element.querySelector('svg')).toBeNull();
    expect(initialView.element.querySelector('svg')).toBeNull();

    // The resize reflow completes on Chapter 1 and reports the final reflowed CFI as a restore.
    const resizedView = makeView(0, new DOMRect(36, 64, 240, 24));
    container.append(resizedView.element);
    activeViews = [resizedView];
    await prepareContents(resizedView.rawContents);
    registerSelection(resizedView.rawContents);
    rendered({ index: 0 }, resizedView);
    relocated({
      start: {
        cfi: finalCfi,
        href: 'first.xhtml',
        index: 0,
        percentage: 0.1,
        displayed: { page: 1, total: 6 },
      },
    } as Location);

    vi.advanceTimersByTime(200);

    expect(onSelection).toHaveBeenCalledExactlyOnceWith(null);
    expect(resizedView.rawContents.resizeCheck).toHaveBeenCalledOnce();
    const resizedRect = resizedView.element.querySelector('g.turnleaf-highlight rect');
    expect(resizedRect?.getAttribute('x')).toBe('36');
    expect(resizedRect?.getAttribute('y')).toBe('64');
    expect(onLocation).toHaveBeenCalledOnce();
    expect(onLocation.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        cfi: finalCfi,
        href: 'first.xhtml',
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 6,
      }),
    );
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');

    session.destroy();
  });

  it('aborts an in-flight display during a resize and preserves the final CFI', async () => {
    const resizeObserver = stubResizeObserver();
    const initialCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const finalCfi = 'epubcfi(/6/4!/4/8/1:0)';

    const onLocation = vi.fn();
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));

    const session = new ReaderSession('book.epub');
    await session.open(viewport, initialCfi, null, null, defaultAppearance, onLocation, vi.fn());
    const relocated = getRenditionListener('relocated');
    mockRendition.location = { start: { cfi: initialCfi } };
    relocated(location(initialCfi, 'first.xhtml', 0));
    onLocation.mockClear();
    mockRendition.display.mockClear();

    let rejectInFlightDisplay: ((reason?: unknown) => void) | undefined;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectInFlightDisplay = reject;
        }),
    );
    mockRendition.resize.mockImplementationOnce(() => {
      relocated(location(initialCfi, 'first.xhtml', 0));
      rejectInFlightDisplay?.(new DOMException('Display aborted by resize', 'AbortError'));
    });

    const abortedDisplay = session.displayCfi('epubcfi(/6/4!/4/2/1:0)');
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('epubcfi(/6/4!/4/2/1:0)');

    resizeObserver.trigger(480, 720);

    await expect(abortedDisplay).resolves.toBe(false);
    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(480, 720);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: initialCfi, href: 'first.xhtml' }),
      'restore',
    );

    // Verify userNavigationPending cleared on abort so subsequent reflow preserves the final CFI.
    mockRendition.display.mockClear();
    session.applyAppearance({ ...defaultAppearance, fontSize: 22 });
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(initialCfi);

    // Also verify an in-flight multi-step server display superseded during a resize settles on the final CFI.
    mockRendition.display.mockClear();
    let resolveInFlightSection: (() => void) | undefined;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveInFlightSection = resolve;
        }),
    );
    const inFlightServerRestore = session.displayServerLocation('//body/DocFragment[2]/body/p[1]');
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('second.xhtml');

    resizeObserver.trigger(520, 760);
    mockRendition.display.mockImplementationOnce(async () => {
      mockRendition.location = { start: { cfi: finalCfi } };
      relocated(location(finalCfi, 'second.xhtml', 1));
    });
    const finalNavigation = session.displayCfi(finalCfi);
    resolveInFlightSection?.();

    await expect(inFlightServerRestore).resolves.toBe(false);
    await expect(finalNavigation).resolves.toBe(true);
    expect(mockRendition.resize).toHaveBeenLastCalledWith(520, 760);
    expect(mockRendition.display.mock.calls).toEqual([['second.xhtml'], [finalCfi]]);
    expect(onLocation.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ cfi: finalCfi, href: 'second.xhtml' }),
    );
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('navigation');

    mockRendition.display.mockClear();
    session.applyAppearance({ ...defaultAppearance, fontSize: 24 });
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(finalCfi);

    session.destroy();
  });

  it('computes fractional-DPR scrolled page progress from .epub-container without mutating epub.js manager', async () => {
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    viewport.append(container);
    Object.defineProperty(container, 'clientWidth', { value: 364, configurable: true });
    Object.defineProperty(container, 'scrollLeft', {
      value: 363.80950927734375,
      writable: true,
      configurable: true,
    });

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, onLocation, vi.fn());

    const relocated = getRenditionListener('relocated');
    relocated({
      start: {
        cfi: 'epubcfi(/6/2!/4/2/6:0)',
        href: 'first.xhtml',
        index: 0,
        percentage: 0,
        displayed: { page: 1, total: 2 },
      },
    } as Location);

    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cfi: 'epubcfi(/6/2!/4/2/6:0)',
        pageIndex: 1,
        pageCount: 2,
        percentage: 0.25,
      }),
      'restore',
    );
    session.destroy();
  });
  it('reports link jumps with a one-tap return location and does not retain stale origins', async () => {
    mockBook.spine.sections = [{ href: 'chapter.xhtml', index: 0 }];
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    const relocated = getRenditionListener('relocated');
    const click = getRenditionListener('click');
    const contents = {
      window: { getSelection: () => ({ isCollapsed: true }) },
    };
    const source = location('source-cfi');
    const destination = location('destination-cfi');
    relocated(source);

    const internalLink = document.createElement('a');
    internalLink.setAttribute('href', '#footnote');
    click({ target: internalLink, clientX: 100 }, contents);
    relocated(destination);

    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('link');
    expect(onLocation.mock.calls.at(-1)?.[2]).toEqual({
      cfi: 'source-cfi',
      href: 'chapter.xhtml',
    });

    const externalLink = document.createElement('a');
    externalLink.setAttribute('href', 'https://example.org');
    click({ target: externalLink, clientX: 100 }, contents);
    relocated(location('later-cfi'));

    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');
    expect(onLocation.mock.calls.at(-1)).toHaveLength(2);
    session.destroy();
  });

  it('scopes Tab order to visible columns without aria-hidden or inert and restores tabindex on destroy', async () => {
    mockBook.spine.sections = [{ href: 'chapter.xhtml', index: 0 }];
    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const frame = document.createElement('iframe');
    container.append(frame);
    viewport.append(container);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    const frameRect = vi
      .spyOn(frame, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 900, 400));

    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const relocated = getRenditionListener('relocated');

    const doc = document.implementation.createHTMLDocument('chapter');
    const firstPageLink = doc.createElement('a');
    firstPageLink.setAttribute('href', '#note-1');
    firstPageLink.textContent = 'First page note';
    vi.spyOn(firstPageLink, 'getClientRects').mockReturnValue([
      new DOMRect(40, 30, 80, 18),
    ] as unknown as DOMRectList);

    const wrappingLink = doc.createElement('a');
    wrappingLink.setAttribute('href', '#note-wrap');
    wrappingLink.setAttribute('tabindex', '0');
    wrappingLink.textContent = 'Wrapping link';
    vi.spyOn(wrappingLink, 'getClientRects').mockReturnValue([
      new DOMRect(240, 360, 56, 18),
      new DOMRect(312, 20, 64, 18),
    ] as unknown as DOMRectList);

    const thirdPageLink = doc.createElement('a');
    thirdPageLink.setAttribute('href', '#note-3');
    thirdPageLink.textContent = 'Third page note';
    vi.spyOn(thirdPageLink, 'getClientRects').mockReturnValue([
      new DOMRect(640, 50, 90, 18),
    ] as unknown as DOMRectList);

    doc.body.append(firstPageLink, wrappingLink, thirdPageLink);
    await prepareContents({
      window: { frameElement: frame },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: () => 'cfi',
    });

    // Page 1 (0..300): firstPageLink and wrappingLink are visible; thirdPageLink is off-screen.
    expect(firstPageLink.getAttribute('tabindex')).toBeNull();
    expect(wrappingLink.getAttribute('tabindex')).toBe('0');
    expect(thirdPageLink.getAttribute('tabindex')).toBe('-1');
    expect(thirdPageLink.getAttribute('data-turnleaf-tabindex')).toBe('');
    expect(thirdPageLink.hasAttribute('aria-hidden')).toBe(false);
    expect(thirdPageLink.hasAttribute('inert')).toBe(false);

    // Page 2 (300..600): wrappingLink stays tabbable across the column break; firstPageLink becomes -1.
    frameRect.mockReturnValue(new DOMRect(-300, 0, 900, 400));
    container.scrollLeft = 300;
    relocated(location('page-2-cfi'));

    expect(firstPageLink.getAttribute('tabindex')).toBe('-1');
    expect(firstPageLink.getAttribute('data-turnleaf-tabindex')).toBe('');
    expect(wrappingLink.getAttribute('tabindex')).toBe('0');
    expect(wrappingLink.hasAttribute('data-turnleaf-tabindex')).toBe(false);
    expect(thirdPageLink.getAttribute('tabindex')).toBe('-1');

    // Page 3 (600..900): wrappingLink becomes -1 (preserving original tabindex="0"); thirdPageLink restores.
    frameRect.mockReturnValue(new DOMRect(-600, 0, 900, 400));
    container.scrollLeft = 600;
    relocated(location('page-3-cfi'));

    expect(wrappingLink.getAttribute('tabindex')).toBe('-1');
    expect(wrappingLink.getAttribute('data-turnleaf-tabindex')).toBe('0');
    expect(thirdPageLink.getAttribute('tabindex')).toBeNull();
    expect(thirdPageLink.hasAttribute('data-turnleaf-tabindex')).toBe(false);

    session.destroy();
    expect(firstPageLink.getAttribute('tabindex')).toBeNull();
    expect(firstPageLink.hasAttribute('data-turnleaf-tabindex')).toBe(false);
    expect(wrappingLink.getAttribute('tabindex')).toBe('0');
    expect(wrappingLink.hasAttribute('data-turnleaf-tabindex')).toBe(false);
  });

  it('locks scrollLeft to the active stride and navigates on off-screen link focus', async () => {
    mockBook.spine.sections = [{ href: 'chapter.xhtml', index: 0 }];
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const frame = document.createElement('iframe');
    container.append(frame);
    viewport.append(container);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 366, 600));
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 366, 600));
    const frameRect = vi
      .spyOn(frame, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 1464, 600));

    await session.open(viewport, null, null, null, defaultAppearance, onLocation, vi.fn());
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const relocated = getRenditionListener('relocated');

    const doc = document.implementation.createHTMLDocument('chapter');
    const wrappingLink = doc.createElement('a');
    wrappingLink.setAttribute('href', '#wrap');
    wrappingLink.textContent = 'Wrapping column link';
    vi.spyOn(wrappingLink, 'getClientRects').mockReturnValue([
      new DOMRect(280, 560, 80, 18),
      new DOMRect(390, 20, 70, 18),
    ] as unknown as DOMRectList);

    const offscreenLink = doc.createElement('a');
    offscreenLink.setAttribute('href', '#later');
    offscreenLink.textContent = 'Later chapter link';
    vi.spyOn(offscreenLink, 'getClientRects').mockReturnValue([
      new DOMRect(1050, 80, 110, 18),
    ] as unknown as DOMRectList);

    doc.body.append(wrappingLink, offscreenLink);
    await prepareContents({
      window: { frameElement: frame },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: (range: Range) =>
        range.toString().includes('Later')
          ? 'epubcfi(/6/2!/4/4/1:0,/1:0,/1:18)'
          : 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:20)',
    });

    container.scrollLeft = 0;
    relocated(location('page-1-cfi'));
    mockRendition.display.mockClear();

    // Browser focus nudging scrollLeft on a wrapping link snaps back to active stride (0) without navigating.
    container.scrollLeft = 134;
    wrappingLink.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    container.dispatchEvent(new Event('scroll'));
    expect(container.scrollLeft).toBe(0);
    expect(mockRendition.display).not.toHaveBeenCalled();

    // Focusing an off-screen link (e.g. TalkBack/VoiceOver link list) snaps scrollLeft and calls display(cfi) via navigate.
    mockRendition.display.mockImplementationOnce(async () => {
      container.scrollLeft = 732;
      frameRect.mockReturnValue(new DOMRect(-732, 0, 1464, 600));
      relocated({
        start: {
          cfi: 'epubcfi(/6/2!/4/4/1:0)',
          href: 'chapter.xhtml',
          index: 0,
          percentage: 0.5,
          displayed: { page: 3, total: 4 },
        },
      } as Location);
    });

    container.scrollLeft = 1023;
    offscreenLink.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await vi.waitFor(() => {
      expect(mockRendition.display).toHaveBeenCalledWith('epubcfi(/6/2!/4/4/1:0,/1:0,/1:18)');
    });

    expect(container.scrollLeft).toBe(732);
    expect(offscreenLink.getAttribute('tabindex')).toBeNull();
    expect(onLocation.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        cfi: 'epubcfi(/6/2!/4/4/1:0)',
        pageIndex: 2,
        pageCount: 4,
      }),
    );
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('navigation');

    session.destroy();
  });

  it('keeps the tap zones in the same places as the EPUB iframe scrolls', async () => {
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 0, 300, 400));
    const frame = document.createElement('iframe');
    const frameRect = vi.spyOn(frame, 'getBoundingClientRect');
    const contents = {
      window: { frameElement: frame, innerWidth: 1200, getSelection: () => null },
    } as unknown as Contents;
    const onTap = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), onTap);
    const click = getRenditionListener('click');

    for (const offset of [0, 300, 600, 900]) {
      frameRect.mockReturnValue(new DOMRect(20 - offset, 0, 1200, 400));
      for (const x of [20, 150, 280]) {
        click(new MouseEvent('click', { clientX: offset + x }), contents);
      }
    }

    expect(onTap.mock.calls).toEqual(
      Array.from({ length: 4 }, () => [['previous'], ['center'], ['next']]).flat(),
    );
    session.destroy();
  });

  it('measures tap zones against the outer .reader-shell when .reader-viewport is inset', async () => {
    const shell = document.createElement('main');
    shell.className = 'reader-shell';
    const viewport = document.createElement('div');
    viewport.className = 'reader-viewport';
    shell.append(viewport);
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(56, 8, 278, 772));

    const frame = document.createElement('iframe');
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(56, 8, 1112, 772));
    const contents = {
      window: { frameElement: frame, innerWidth: 1112, getSelection: () => null },
    } as unknown as Contents;
    const onTap = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), onTap);
    const click = getRenditionListener('click');

    // Against outer .reader-shell (390px): 56+35=91 (0.233 -> 'previous'), 56+60=116 (0.297 -> 'center', vs 60/278=0.216 on inset viewport), 56+215=271 (0.695 -> 'next')
    for (const clientX of [35, 60, 215]) {
      click(new MouseEvent('click', { clientX }), contents);
    }

    expect(onTap.mock.calls).toEqual([['previous'], ['center'], ['next']]);
    session.destroy();
  });

  it('widens forward tap reach across scrolled columns and mirrors inline zones in RTL', async () => {
    expect(resolveReaderTapZone(0.24, 0.5, 'ltr')).toBe('previous');
    expect(resolveReaderTapZone(0.25, 0.5, 'ltr')).toBe('center');
    expect(resolveReaderTapZone(0.58, 0.65, 'ltr')).toBe('center');
    expect(resolveReaderTapZone(0.59, 0.4, 'ltr')).toBe('next');
    expect(resolveReaderTapZone(0.4, 0.7, 'ltr')).toBe('next');
    expect(resolveReaderTapZone(0.8, 0.5, 'rtl')).toBe('previous');
    expect(resolveReaderTapZone(0.5, 0.5, 'rtl')).toBe('center');
    expect(resolveReaderTapZone(0.5, 0.7, 'rtl')).toBe('next');
    expect(resolveReaderTapZone(0.35, 0.4, 'rtl')).toBe('next');

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 400, 600));
    const frame = document.createElement('iframe');
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(-390, 20, 1600, 600));
    const doc = document.implementation.createHTMLDocument('chapter');
    const contents = {
      document: doc,
      window: {
        frameElement: frame,
        innerWidth: 1600,
        getSelection: () => ({ isCollapsed: true }),
      },
    } as unknown as Contents;
    const onTap = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), onTap);
    const click = getRenditionListener('click');

    // Column offset = 400px: x=240 -> 0.60 ('next'), x=160,y=450 -> 0.40,0.75 ('next'), x=160,y=300 -> 0.40,0.50 ('center'), x=80 -> 0.20 ('previous')
    click(new MouseEvent('click', { clientX: 400 + 240, clientY: 200 }), contents);
    click(new MouseEvent('click', { clientX: 400 + 160, clientY: 450 }), contents);
    click(new MouseEvent('click', { clientX: 400 + 160, clientY: 300 }), contents);
    click(new MouseEvent('click', { clientX: 400 + 80, clientY: 300 }), contents);

    expect(onTap.mock.calls).toEqual([['next'], ['next'], ['center'], ['previous']]);

    onTap.mockClear();
    doc.documentElement.setAttribute('dir', 'rtl');
    click(new MouseEvent('click', { clientX: 400 + 80, clientY: 200 }), contents);
    click(new MouseEvent('click', { clientX: 400 + 200, clientY: 200 }), contents);
    click(new MouseEvent('click', { clientX: 400 + 200, clientY: 450 }), contents);
    click(new MouseEvent('click', { clientX: 400 + 340, clientY: 200 }), contents);

    expect(onTap.mock.calls).toEqual([['next'], ['center'], ['next'], ['previous']]);
    session.destroy();
  });

  it('turns pages on horizontal touch swipes, inverts RTL, and detaches listeners on destroy', async () => {
    expect(resolveReaderSwipeAction(-20, 4, 180, 'ltr')).toBe('next');
    expect(resolveReaderSwipeAction(20, -4, 180, 'ltr')).toBe('previous');
    expect(resolveReaderSwipeAction(-20, 4, 180, 'rtl')).toBe('previous');
    expect(resolveReaderSwipeAction(20, -4, 180, 'rtl')).toBe('next');
    expect(resolveReaderSwipeAction(-15, 0, 120, 'ltr')).toBeNull();
    expect(resolveReaderSwipeAction(-24, 16, 120, 'ltr')).toBeNull();
    expect(resolveReaderSwipeAction(-80, 0, 601, 'ltr')).toBeNull();

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));
    const frame = document.createElement('iframe');
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));
    const doc = document.implementation.createHTMLDocument('chapter');
    const contents = {
      document: doc,
      window: { frameElement: frame, getSelection: () => ({ isCollapsed: true }) },
    } as unknown as Contents;
    const onTap = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), onTap);

    const touchstart = getRenditionListener('touchstart');
    const touchmove = getRenditionListener('touchmove');
    const touchend = getRenditionListener('touchend');

    // Left swipe (-20px) advances next in LTR
    touchstart(
      { touches: [{ identifier: 1, clientX: 200, clientY: 300 }], timeStamp: 10 },
      contents,
    );
    touchmove(
      { touches: [{ identifier: 1, clientX: 185, clientY: 302 }], timeStamp: 60 },
      contents,
    );
    touchend(
      {
        touches: [],
        changedTouches: [{ identifier: 1, clientX: 180, clientY: 302 }],
        timeStamp: 120,
      },
      contents,
    );
    expect(onTap).toHaveBeenLastCalledWith('next');

    // Right swipe (+40px) goes previous in LTR
    touchstart(
      { touches: [{ identifier: 2, clientX: 100, clientY: 300 }], timeStamp: 200 },
      contents,
    );
    touchend(
      {
        touches: [],
        changedTouches: [{ identifier: 2, clientX: 140, clientY: 305 }],
        timeStamp: 320,
      },
      contents,
    );
    expect(onTap).toHaveBeenLastCalledWith('previous');

    // Diagonal / vertical scroll and slow swipes are ignored
    onTap.mockClear();
    touchstart(
      { touches: [{ identifier: 3, clientX: 200, clientY: 200 }], timeStamp: 100 },
      contents,
    );
    touchend(
      {
        touches: [],
        changedTouches: [{ identifier: 3, clientX: 170, clientY: 225 }],
        timeStamp: 220,
      },
      contents,
    );
    touchstart(
      { touches: [{ identifier: 4, clientX: 200, clientY: 200 }], timeStamp: 100 },
      contents,
    );
    touchend(
      {
        touches: [],
        changedTouches: [{ identifier: 4, clientX: 120, clientY: 200 }],
        timeStamp: 750,
      },
      contents,
    );
    expect(onTap).not.toHaveBeenCalled();

    // RTL packaging metadata inverts horizontal swipe directions
    (mockBook.packaging as Record<string, unknown>).metadata = { direction: 'rtl' };
    touchstart(
      { touches: [{ identifier: 5, clientX: 100, clientY: 300 }], timeStamp: 100 },
      contents,
    );
    touchend(
      {
        touches: [],
        changedTouches: [{ identifier: 5, clientX: 160, clientY: 300 }],
        timeStamp: 220,
      },
      contents,
    );
    expect(onTap).toHaveBeenLastCalledWith('next');

    touchstart(
      { touches: [{ identifier: 6, clientX: 220, clientY: 300 }], timeStamp: 300 },
      contents,
    );
    touchend(
      {
        touches: [],
        changedTouches: [{ identifier: 6, clientX: 160, clientY: 300 }],
        timeStamp: 420,
      },
      contents,
    );
    expect(onTap).toHaveBeenLastCalledWith('previous');

    session.destroy();
    expect(mockRendition.off).toHaveBeenCalledWith('touchstart', touchstart);
    expect(mockRendition.off).toHaveBeenCalledWith('touchmove', touchmove);
    expect(mockRendition.off).toHaveBeenCalledWith('touchend', touchend);
    expect(mockRendition.off).toHaveBeenCalledWith('mousedown', expect.any(Function));
    expect(mockRendition.off).toHaveBeenCalledWith('mousemove', expect.any(Function));
    expect(mockRendition.off).toHaveBeenCalledWith('mouseup', expect.any(Function));
  });

  it('aborts swipes and suppresses synthetic clicks on selectionchange, multi-touch, touchcancel, and touch drags', async () => {
    vi.useFakeTimers();
    try {
      const viewport = document.createElement('div');
      vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));
      const frame = document.createElement('iframe');
      vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));
      const doc = document.implementation.createHTMLDocument('chapter');
      let selectionCollapsed = true;
      const contents = {
        document: doc,
        sectionIndex: 0,
        window: {
          frameElement: frame,
          getSelection: () => ({ isCollapsed: selectionCollapsed }),
        },
        cfiFromRange: () => 'cfi',
      } as unknown as Contents;

      const onTap = vi.fn();
      const session = new ReaderSession('book.epub');
      await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), onTap);
      const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
      await prepareContents(contents);

      const touchstart = getRenditionListener('touchstart');
      const touchmove = getRenditionListener('touchmove');
      const touchend = getRenditionListener('touchend');
      const click = getRenditionListener('click');

      // 1. Swipe triggers once and suppresses WebView synthetic click within 400ms
      touchstart({ touches: [{ identifier: 1, clientX: 260, clientY: 300 }] }, contents);
      touchmove({ touches: [{ identifier: 1, clientX: 160, clientY: 300 }] }, contents);
      touchend(
        { touches: [], changedTouches: [{ identifier: 1, clientX: 160, clientY: 300 }] },
        contents,
      );
      expect(onTap).toHaveBeenCalledExactlyOnceWith('next');

      onTap.mockClear();
      vi.advanceTimersByTime(250);
      click(new MouseEvent('click', { clientX: 160, clientY: 300 }), contents);
      expect(onTap).not.toHaveBeenCalled();

      vi.advanceTimersByTime(200);
      click(new MouseEvent('click', { clientX: 300, clientY: 300 }), contents);
      expect(onTap).toHaveBeenCalledExactlyOnceWith('next');

      // 2. Non-collapsed selection reported via selectionchange aborts swipe & synthetic click
      onTap.mockClear();
      touchstart({ touches: [{ identifier: 2, clientX: 260, clientY: 300 }] }, contents);
      selectionCollapsed = false;
      doc.dispatchEvent(new Event('selectionchange'));
      selectionCollapsed = true;
      touchend(
        { touches: [], changedTouches: [{ identifier: 2, clientX: 120, clientY: 300 }] },
        contents,
      );
      click(new MouseEvent('click', { clientX: 180, clientY: 200 }), contents);
      expect(onTap).not.toHaveBeenCalled();
      vi.advanceTimersByTime(450);

      // 3. Multi-touch gesture aborts swipe & synthetic click
      touchstart(
        {
          touches: [
            { identifier: 3, clientX: 260, clientY: 300 },
            { identifier: 4, clientX: 140, clientY: 300 },
          ],
        },
        contents,
      );
      touchend(
        { touches: [], changedTouches: [{ identifier: 3, clientX: 100, clientY: 300 }] },
        contents,
      );
      click(new MouseEvent('click', { clientX: 300, clientY: 300 }), contents);
      expect(onTap).not.toHaveBeenCalled();
      vi.advanceTimersByTime(450);

      // 4. touchcancel on contents.document aborts active touch & synthetic click
      touchstart({ touches: [{ identifier: 5, clientX: 260, clientY: 300 }] }, contents);
      doc.dispatchEvent(new Event('touchcancel'));
      touchend(
        { touches: [], changedTouches: [{ identifier: 5, clientX: 100, clientY: 300 }] },
        contents,
      );
      click(new MouseEvent('click', { clientX: 300, clientY: 300 }), contents);
      expect(onTap).not.toHaveBeenCalled();

      session.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels pointer drags past 10px slop while keeping stationary and direct clicks active', async () => {
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));
    const frame = document.createElement('iframe');
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));
    const paragraph = document.createElement('p');
    const contents = {
      window: { frameElement: frame, getSelection: () => ({ isCollapsed: true }) },
    } as unknown as Contents;
    const onTap = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), onTap);

    const mousedown = getRenditionListener('mousedown');
    const mousemove = getRenditionListener('mousemove');
    const mouseup = getRenditionListener('mouseup');
    const click = getRenditionListener('click');

    // Dragging from right to left (280 -> 40) cancels instead of turning backward
    mousedown(new MouseEvent('mousedown', { clientX: 280, clientY: 300, button: 0 }), contents);
    mousemove(new MouseEvent('mousemove', { clientX: 160, clientY: 300 }), contents);
    mouseup(new MouseEvent('mouseup', { clientX: 40, clientY: 300, button: 0 }), contents);
    click({ target: paragraph, clientX: 40, clientY: 300 }, contents);
    expect(onTap).not.toHaveBeenCalled();

    // Out-and-back drag (> 10px excursion returning to start) also cancels instead of opening chrome
    mousedown(new MouseEvent('mousedown', { clientX: 160, clientY: 200, button: 0 }), contents);
    mousemove(new MouseEvent('mousemove', { clientX: 185, clientY: 200 }), contents);
    mouseup(new MouseEvent('mouseup', { clientX: 162, clientY: 200, button: 0 }), contents);
    click({ target: paragraph, clientX: 162, clientY: 200 }, contents);
    expect(onTap).not.toHaveBeenCalled();

    // Minor jitter within 10px slop still activates tap zone
    mousedown(new MouseEvent('mousedown', { clientX: 260, clientY: 300, button: 0 }), contents);
    mousemove(new MouseEvent('mousemove', { clientX: 266, clientY: 304 }), contents);
    mouseup(new MouseEvent('mouseup', { clientX: 266, clientY: 304, button: 0 }), contents);
    click({ target: paragraph, clientX: 266, clientY: 304 }, contents);
    expect(onTap).toHaveBeenCalledExactlyOnceWith('next');

    // Direct click without prior mousedown still works (keyboard / synthetic activation)
    onTap.mockClear();
    click({ target: paragraph, clientX: 160, clientY: 200 }, contents);
    expect(onTap).toHaveBeenCalledExactlyOnceWith('center');

    session.destroy();
  });

  it('consumes iframe clicks after gestures starting on an EPUB link while preserving normal tap and keyboard activation', async () => {
    vi.useFakeTimers();
    try {
      mockBook.spine.sections = [{ href: 'chapter.xhtml', index: 0 }];
      const viewport = document.createElement('div');
      vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));
      const frame = document.createElement('iframe');
      vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));
      const doc = document.implementation.createHTMLDocument('chapter');
      const link = doc.createElement('a');
      link.setAttribute('href', '#footnote');
      link.textContent = 'Footnote 1';
      doc.body.append(link);

      const contents = {
        document: doc,
        sectionIndex: 0,
        window: {
          frameElement: frame,
          getSelection: () => ({ isCollapsed: true }),
        },
        cfiFromRange: () => 'cfi',
      } as unknown as Contents;

      const onLocation = vi.fn();
      const onTap = vi.fn();
      const session = new ReaderSession('book.epub');
      await session.open(viewport, null, null, null, defaultAppearance, onLocation, onTap);

      // Mirror epub.js Contents.linksHandler() + addEventListeners() order on the iframe document.
      const click = getRenditionListener('click');
      link.onclick = () => {
        void mockRendition.display('chapter.xhtml#footnote');
        return false;
      };
      doc.addEventListener('click', (event) => click(event, contents), { passive: true });

      const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
      await prepareContents(contents);

      const relocated = getRenditionListener('relocated');
      const touchstart = getRenditionListener('touchstart');
      const touchmove = getRenditionListener('touchmove');
      const touchend = getRenditionListener('touchend');
      const mousedown = getRenditionListener('mousedown');
      const mousemove = getRenditionListener('mousemove');
      const mouseup = getRenditionListener('mouseup');

      relocated(location('source-cfi'));
      mockRendition.display.mockClear();
      onLocation.mockClear();

      // 1. Touch swipe starting on an EPUB link turns the page and consumes the trailing click.
      touchstart(
        { target: link, touches: [{ identifier: 1, clientX: 240, clientY: 300 }] },
        contents,
      );
      touchmove(
        { target: link, touches: [{ identifier: 1, clientX: 160, clientY: 300 }] },
        contents,
      );
      touchend(
        {
          target: link,
          touches: [],
          changedTouches: [{ identifier: 1, clientX: 160, clientY: 300 }],
        },
        contents,
      );
      expect(onTap).toHaveBeenCalledExactlyOnceWith('next');

      const swipeClick = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        clientX: 160,
        clientY: 300,
      });
      link.dispatchEvent(swipeClick);
      expect(swipeClick.defaultPrevented).toBe(true);
      expect(mockRendition.display).not.toHaveBeenCalled();
      expect(onTap).toHaveBeenCalledTimes(1);
      relocated(location('after-swipe-cfi'));
      expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');

      // 2. Sub-swipe touch drag (>10px slop) starting on an EPUB link also consumes the click without navigating.
      vi.advanceTimersByTime(450);
      onTap.mockClear();
      touchstart(
        { target: link, touches: [{ identifier: 2, clientX: 200, clientY: 300 }] },
        contents,
      );
      touchmove(
        { target: link, touches: [{ identifier: 2, clientX: 200, clientY: 320 }] },
        contents,
      );
      touchend(
        {
          target: link,
          touches: [],
          changedTouches: [{ identifier: 2, clientX: 200, clientY: 320 }],
        },
        contents,
      );
      const touchDragClick = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        clientX: 200,
        clientY: 320,
      });
      link.dispatchEvent(touchDragClick);
      expect(touchDragClick.defaultPrevented).toBe(true);
      expect(mockRendition.display).not.toHaveBeenCalled();
      expect(onTap).not.toHaveBeenCalled();

      // 3. Mouse drag (>10px slop) starting on an EPUB link consumes the click without navigating.
      vi.advanceTimersByTime(450);
      doc.addEventListener('mousedown', (event) => mousedown(event, contents), { passive: true });
      doc.addEventListener('mousemove', (event) => mousemove(event, contents), { passive: true });
      doc.addEventListener('mouseup', (event) => mouseup(event, contents), { passive: true });
      link.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, clientX: 220, clientY: 300, button: 0 }),
      );
      link.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 195, clientY: 300 }),
      );
      link.dispatchEvent(
        new MouseEvent('mouseup', { bubbles: true, clientX: 195, clientY: 300, button: 0 }),
      );
      const mouseDragClick = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        clientX: 195,
        clientY: 300,
      });
      link.dispatchEvent(mouseDragClick);
      expect(mouseDragClick.defaultPrevented).toBe(true);
      expect(mockRendition.display).not.toHaveBeenCalled();
      expect(onTap).not.toHaveBeenCalled();
      relocated(location('after-drag-cfi'));
      expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');

      // 4. Normal tap (<=10px slop) on the EPUB link immediately (<400ms) after a touch swipe still navigates and records the return target.
      touchstart(
        { target: link, touches: [{ identifier: 10, clientX: 240, clientY: 300 }] },
        contents,
      );
      touchend(
        {
          target: link,
          touches: [],
          changedTouches: [{ identifier: 10, clientX: 180, clientY: 300 }],
        },
        contents,
      );
      onTap.mockClear();
      vi.advanceTimersByTime(50);
      touchstart(
        { target: link, touches: [{ identifier: 3, clientX: 200, clientY: 300 }] },
        contents,
      );
      touchend(
        {
          target: link,
          touches: [],
          changedTouches: [{ identifier: 3, clientX: 203, clientY: 302 }],
        },
        contents,
      );
      const tapClick = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        clientX: 203,
        clientY: 302,
      });
      link.dispatchEvent(tapClick);
      expect(tapClick.defaultPrevented).toBe(true);
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('chapter.xhtml#footnote');
      expect(onTap).not.toHaveBeenCalled();
      relocated(location('footnote-cfi'));
      expect(onLocation.mock.calls.at(-1)?.[1]).toBe('link');
      expect(onLocation.mock.calls.at(-1)?.[2]).toEqual({
        cfi: 'after-drag-cfi',
        href: 'chapter.xhtml',
      });

      // 5. Keyboard activation (Enter -> detail=0 click without mousedown, even <400ms after a swipe or out-of-iframe dragstart) still navigates the link.
      mockRendition.display.mockClear();
      touchstart(
        { target: link, touches: [{ identifier: 11, clientX: 240, clientY: 300 }] },
        contents,
      );
      touchend(
        {
          target: link,
          touches: [],
          changedTouches: [{ identifier: 11, clientX: 180, clientY: 300 }],
        },
        contents,
      );
      onTap.mockClear();
      link.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, clientX: 220, clientY: 300, button: 0 }),
      );
      link.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 180, clientY: 300 }),
      );
      link.dispatchEvent(new Event('dragstart', { bubbles: true }));
      vi.advanceTimersByTime(50);
      const enterEvent = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      link.dispatchEvent(enterEvent);
      expect(resolveReaderKeyboardAction(enterEvent)).toBeNull();
      const keyboardClick = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        detail: 0,
      });
      link.dispatchEvent(keyboardClick);
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('chapter.xhtml#footnote');
      expect(onTap).not.toHaveBeenCalled();
      relocated(location('footnote-2-cfi'));
      expect(onLocation.mock.calls.at(-1)?.[1]).toBe('link');
      expect(onLocation.mock.calls.at(-1)?.[2]).toEqual({
        cfi: 'footnote-cfi',
        href: 'chapter.xhtml',
      });

      // 6. External EPUB <a target="_blank"> link also has default navigation prevented after a gesture.
      const externalLink = doc.createElement('a');
      externalLink.setAttribute('href', 'https://example.org/notes');
      externalLink.setAttribute('target', '_blank');
      doc.body.append(externalLink);
      touchstart(
        { target: externalLink, touches: [{ identifier: 12, clientX: 240, clientY: 300 }] },
        contents,
      );
      touchend(
        {
          target: externalLink,
          touches: [],
          changedTouches: [{ identifier: 12, clientX: 180, clientY: 300 }],
        },
        contents,
      );
      const externalSwipeClick = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        clientX: 180,
        clientY: 300,
      });
      externalLink.dispatchEvent(externalSwipeClick);
      expect(externalSwipeClick.defaultPrevented).toBe(true);

      session.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies theme CSS on initial mount and mode updates without reflowing the CFI', async () => {
    const unopened = new ReaderSession('book.epub');
    unopened.applyAppearance(defaultAppearance);
    expect(mockRendition.themes.register).not.toHaveBeenCalled();
    expect(mockRendition.themes.select).not.toHaveBeenCalled();
    expect(mockRendition.getContents).not.toHaveBeenCalled();
    expect(mockRendition.display).not.toHaveBeenCalled();
    unopened.destroy();
    vi.clearAllMocks();

    const chapterDoc = document.implementation.createHTMLDocument('chapter');
    mockRendition.setContents([{ document: chapterDoc }]);
    mockRendition.location = { start: { cfi: 'epubcfi(/6/2!/4/2/1:0)' } };
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    const styleEl = chapterDoc.getElementById('epubjs-inserted-css-turnleaf');
    expect(styleEl?.textContent).toContain(
      'html { background: transparent !important; background-color: transparent !important; color-scheme: light; box-sizing: border-box; touch-action: pan-y; }',
    );
    expect(styleEl?.textContent).toContain(
      'padding: 0.5rem 0 0px 0 !important; box-sizing: border-box; touch-action: pan-y;',
    );
    expect(styleEl?.textContent).toContain(
      'a { color: #1943ba !important; text-decoration: underline !important; text-decoration-line: underline !important; text-underline-offset: 0.15em; }',
    );
    expect(styleEl?.textContent).toContain(
      'a, a * { color: #1943ba !important; background-color: transparent !important; background-image: none !important; }',
    );
    expect(mockRendition.themes.register).not.toHaveBeenCalled();
    expect(mockRendition.themes.select).not.toHaveBeenCalled();
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith();

    const relocated = mockRendition.on.mock.calls.find(([name]) => name === 'relocated')?.[1];
    relocated({
      start: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        displayed: { page: 1, total: 4 },
      },
    });
    vi.clearAllMocks();

    session.applyAppearance({ ...defaultAppearance, mode: 'dark' });
    expect(styleEl?.textContent).toContain(
      'a { color: #93c5fd !important; text-decoration: underline !important; text-decoration-line: underline !important; text-underline-offset: 0.15em; }',
    );
    expect(mockRendition.themes.register).not.toHaveBeenCalled();
    expect(mockRendition.themes.select).not.toHaveBeenCalled();
    expect(mockRendition.display).not.toHaveBeenCalled();
    session.destroy();
  });

  it('updates theme CSS and preserves the current CFI across layout updates', async () => {
    const chapterDoc = document.implementation.createHTMLDocument('chapter');
    mockRendition.setContents([{ document: chapterDoc }]);
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );
    const relocated = mockRendition.on.mock.calls.find(([name]) => name === 'relocated')?.[1];
    relocated({
      start: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        displayed: { page: 1, total: 4 },
      },
    });

    const layoutPatches: Array<Partial<Appearance>> = [
      { fontFamily: 'sans' },
      { fontSize: 22 },
      { lineHeight: 1.8 },
      { bottomMargin: 16 },
      { paragraphSpacing: 1.0 },
      { alignment: 'justify' },
      { publisherStyles: false },
      { hyphenation: true },
    ];

    let current = { ...defaultAppearance };
    let previousCss = chapterDoc.getElementById('epubjs-inserted-css-turnleaf')?.textContent ?? '';
    for (const patch of layoutPatches) {
      vi.clearAllMocks();
      current = { ...current, ...patch };
      session.applyAppearance(current);
      const nextCss = chapterDoc.getElementById('epubjs-inserted-css-turnleaf')?.textContent ?? '';
      expect(nextCss).not.toBe(previousCss);
      previousCss = nextCss;
      expect(mockRendition.themes.register).not.toHaveBeenCalled();
      expect(mockRendition.themes.select).not.toHaveBeenCalled();
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('epubcfi(/6/2!/4/2/1:0)');
    }
    session.destroy();
  });

  it('skips theme updates and CFI reflow for non-theme and outer-viewport appearance toggles', async () => {
    const chapterDoc = document.implementation.createHTMLDocument('chapter');
    mockRendition.setContents([{ document: chapterDoc }]);
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );
    const relocated = mockRendition.on.mock.calls.find(([name]) => name === 'relocated')?.[1];
    relocated({
      start: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        displayed: { page: 1, total: 4 },
      },
    });
    vi.clearAllMocks();

    let current = { ...defaultAppearance };
    for (const patch of [
      {},
      { margin: 32 },
      { progressBar: false },
      { keepAwake: true },
      { volumeButtons: true },
    ] satisfies Array<Partial<Appearance>>) {
      current = { ...current, ...patch };
      session.applyAppearance(current);
    }

    expect(mockRendition.themes.register).not.toHaveBeenCalled();
    expect(mockRendition.themes.select).not.toHaveBeenCalled();
    expect(mockRendition.getContents).not.toHaveBeenCalled();
    expect(mockRendition.display).not.toHaveBeenCalled();
    session.destroy();
  });

  it('defers CFI preservation until pending user navigation settles', async () => {
    const chapterDoc = document.implementation.createHTMLDocument('chapter');
    mockRendition.setContents([{ document: chapterDoc }]);
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );
    const relocated = mockRendition.on.mock.calls.find(([name]) => name === 'relocated')?.[1];
    relocated({
      start: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        displayed: { page: 1, total: 4 },
      },
    });

    await session.display('second.xhtml');
    vi.clearAllMocks();

    session.applyAppearance({ ...defaultAppearance, fontSize: 24 });
    expect(mockRendition.themes.register).not.toHaveBeenCalled();
    expect(mockRendition.themes.select).not.toHaveBeenCalled();
    expect(mockRendition.display).not.toHaveBeenCalled();

    relocated({
      start: {
        href: 'second.xhtml',
        index: 1,
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        displayed: { page: 1, total: 4 },
      },
    });
    expect(chapterDoc.getElementById('epubjs-inserted-css-turnleaf')?.textContent).toContain(
      'font-size: 24px !important;',
    );
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('epubcfi(/6/4!/4/2/1:0)');
    session.destroy();
  });

  it('does not let a delayed initial rAF relocation steal user navigation origin from next()', async () => {
    const queuedTasks: Array<() => Promise<unknown> | unknown> = [];
    const renditionWithQueue = mockRendition as typeof mockRendition & {
      next?: () => Promise<void>;
      currentLocation?: () => Location | undefined;
      q?: { enqueue: (task: () => Promise<unknown> | unknown) => Promise<unknown> };
    };
    let activeLocation: Location | undefined;
    renditionWithQueue.currentLocation = () => activeLocation;
    renditionWithQueue.q = {
      enqueue: vi.fn(async (task: () => Promise<unknown> | unknown) => {
        queuedTasks.push(task);
      }),
    };
    let resolveNext!: () => void;
    renditionWithQueue.next = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveNext = resolve;
        }),
    );

    try {
      const onLocation = vi.fn();
      const session = new ReaderSession('book.epub');
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        defaultAppearance,
        onLocation,
        vi.fn(),
      );
      const relocated = getRenditionListener('relocated');

      // User taps Next page before epub.js's 2-rAF initial reportLocation() has fired.
      const nextPromise = session.next();
      expect(queuedTasks).toHaveLength(1);

      // Stale rAF relocation for Chapter 1 fires BEFORE rendition.q dispatches next().
      const chapterOneLocation = {
        start: {
          href: 'first.xhtml',
          index: 0,
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          percentage: 0,
          displayed: { page: 1, total: 1 },
        },
      } as Location;
      relocated(chapterOneLocation);
      expect(onLocation).toHaveBeenLastCalledWith(
        expect.objectContaining({ cfi: 'epubcfi(/6/2!/4/2/1:0)', percentage: 0 }),
        'restore',
      );

      // Now rendition.q dispatches our marker and next() renders Chapter 2.
      activeLocation = chapterOneLocation;
      await queuedTasks.shift()?.();
      const chapterTwoLocation = {
        start: {
          href: 'second.xhtml',
          index: 1,
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          percentage: 0.5,
          displayed: { page: 1, total: 1 },
        },
      } as Location;
      activeLocation = chapterTwoLocation;
      resolveNext();
      await nextPromise;

      expect(onLocation).toHaveBeenLastCalledWith(
        expect.objectContaining({ cfi: 'epubcfi(/6/4!/4/2/1:0)', percentage: 0.5 }),
        'navigation',
      );

      // Subsequent 2-rAF reportLocation() for Chapter 2 reports idempotent 'restore'.
      relocated(chapterTwoLocation);
      expect(onLocation).toHaveBeenLastCalledWith(
        expect.objectContaining({ cfi: 'epubcfi(/6/4!/4/2/1:0)', percentage: 0.5 }),
        'restore',
      );

      session.destroy();
    } finally {
      Reflect.deleteProperty(renditionWithQueue, 'next');
      delete renditionWithQueue.currentLocation;
      delete renditionWithQueue.q;
    }
  });

  it('queues premature ResizeObserver callbacks until rendition manager and initial display are ready', async () => {
    const resizeObserver = stubResizeObserver();

    let resolveStarted!: () => void;
    const originalStarted = mockRendition.started;
    const renditionWithManager = mockRendition as typeof mockRendition & {
      manager?: { stage?: object; rendered?: boolean } | undefined;
      currentLocation?: () => Location | undefined;
    };
    mockRendition.started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    renditionWithManager.manager = undefined;
    const chapterOneLocation = {
      start: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        percentage: 0,
        displayed: { page: 1, total: 1 },
      },
    } as Location;
    renditionWithManager.currentLocation = () =>
      renditionWithManager.manager?.rendered ? chapterOneLocation : undefined;
    mockRendition.display.mockImplementationOnce(async () => {
      renditionWithManager.manager = { rendered: false };
      // Resize firing while manager.rendered === false (before attachTo) defers until rendered.
      resizeObserver.trigger(412, 915);
      expect(mockRendition.resize).not.toHaveBeenCalled();
      renditionWithManager.manager = { stage: {}, rendered: true };
    });

    try {
      const viewport = document.createElement('div');
      vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 412, 843));
      const session = new ReaderSession('book.epub');
      const openPromise = session.open(
        viewport,
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );

      // Resize firing before rendition.started / manager initialization must not throw or call resize().
      resizeObserver.trigger(412, 900);
      expect(mockRendition.resize).not.toHaveBeenCalled();

      resolveStarted();
      await openPromise;

      expect(mockRendition.location).toEqual(chapterOneLocation);
      expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(412, 915);
      session.destroy();
    } finally {
      mockRendition.started = originalStarted;
      delete renditionWithManager.manager;
      delete renditionWithManager.currentLocation;
    }
  });

  it('resolves spine href, spineIndex, and percentage for legacy and subdirectory annotation CFIs', () => {
    mockBook.spine.sections = [
      { href: 'Text/prologue.xhtml', index: 0 },
      { href: 'Text/Chapter%201.xhtml', index: 1 },
      { href: 'Text/chapter-2.xhtml', index: 2 },
      { href: 'Text/epilogue.xhtml', index: 3 },
    ];
    mockBook.packaging = { navPath: 'Text/nav.xhtml', ncxPath: false };
    const session = new ReaderSession('book.epub');

    expect(parseCfiSpineIndex('epubcfi(/6/2!/4/2/1:0)')).toBe(0);
    expect(parseCfiSpineIndex('epubcfi(/6/6[ch2]!/4/2,/1:0,/1:18)')).toBe(2);
    expect(parseCfiSpineIndex('not-a-cfi')).toBeNull();
    expect(parseCfiSpineIndex('epubcfi(/6/3!/4/2)')).toBeNull();

    expect(session.resolveAnnotationLocation('epubcfi(/6/6[ch2]!/4/2,/1:0,/1:18)')).toEqual({
      href: 'Text/chapter-2.xhtml',
      spineIndex: 2,
      percentage: 0.5,
    });

    expect(session.resolveAnnotationLocation('malformed-cfi', 'Chapter 1.xhtml#opening')).toEqual({
      href: 'Text/Chapter%201.xhtml',
      spineIndex: 1,
      percentage: 0.25,
    });

    expect(session.resolveAnnotationLocation('epubcfi(/6/99!/4/2)')).toBeNull();
    expect(session.resolveAnnotationLocation('not-a-cfi')).toBeNull();
    session.destroy();
  });

  it('clamps low-contrast theme links to >= 4.5:1 and updates highlight SVG styles across reading modes', async () => {
    document.documentElement.dataset.theme = 'reign';
    for (const [name, value] of Object.entries({
      '--color-surface-50': '#f8fafc',
      '--color-surface-950': '#0f172a',
      '--color-primary-700': '#cbd5e1',
      '--color-primary-600': '#e2e8f0',
      '--color-primary-400': '#60a5fa',
      '--color-primary-300': '#93c5fd',
      '--color-primary-200': '#dbeafe',
    })) {
      document.documentElement.style.setProperty(name, value);
    }

    const viewport = document.createElement('div');
    const viewElement = document.createElement('div');
    const frame = document.createElement('iframe');
    viewElement.append(frame);
    viewport.append(viewElement);
    document.body.append(viewport);

    try {
      const injectedDoc = frame.contentDocument!;
      injectedDoc.open();
      injectedDoc.write(`<!doctype html><html><head><style id="epubjs-inserted-css-turnleaf"></style><style>
        .dark-callout { background-color: #111827; color: #f8fafc; }
        .grad-callout { background-image: linear-gradient(90deg, #fef3c7, #fde68a); }
      </style></head><body>
        <div id="epub-callout" class="dark-callout" style="padding: 12px;"><p id="epub-callout-copy">Callout passage with <a id="epub-callout-link" href="#note" style="background-color: #111827; background-image: linear-gradient(90deg, #111827, #1f2937);">inline link</a>.</p></div>
        <div id="epub-grad" class="grad-callout"><p>Gradient block</p></div>
      </body></html>`);
      injectedDoc.close();
      const injectedStyle = injectedDoc.getElementById(
        'epubjs-inserted-css-turnleaf',
      ) as HTMLStyleElement;
      mockRendition.getContents.mockReturnValue([{ document: injectedDoc, sectionIndex: 0 }]);

      const session = new ReaderSession('book.epub');
      await session.open(
        viewport,
        null,
        null,
        null,
        { ...defaultAppearance, mode: 'light' },
        vi.fn(),
        vi.fn(),
      );

      const styleEl = injectedDoc.getElementById(
        'epubjs-inserted-css-turnleaf',
      ) as HTMLStyleElement | null;
      expect(styleEl).toBe(injectedStyle);
      expect(mockRendition.themes.register).not.toHaveBeenCalled();
      expect(mockRendition.themes.select).not.toHaveBeenCalled();

      const css = styleEl?.textContent ?? '';
      expect(css).toContain('body {');
      expect(css).toContain('background: transparent !important;');
      expect(css).toContain(
        'background-color: transparent !important; background-image: none !important;',
      );
      expect(css).toContain('a:link, a:visited, a:hover, a:active { color:');
      expect(css).toContain('text-decoration-line: underline !important;');
      expect(css).toContain('a:focus-visible { outline: 3px solid');
      expect(css).toContain('box-shadow: 0 0 0 2px');

      const linkMatch = css.match(/\na \{ color:\s*([^;!]+?)\s*!important;/);
      const bg = parseCssColor(viewport.style.backgroundColor || viewport.style.background)!;
      const link = parseCssColor(linkMatch?.[1] ?? '')!;
      expect(contrastRatio(link, bg)).toBeGreaterThanOrEqual(4.5);

      const calloutEl = injectedDoc.getElementById('epub-callout')!;
      const gradEl = injectedDoc.getElementById('epub-grad')!;
      const calloutCopyEl = injectedDoc.getElementById('epub-callout-copy')!;
      const calloutLinkEl = injectedDoc.getElementById('epub-callout-link')!;
      expect(calloutEl.getAttribute('style')).toContain('padding: 12px;');
      expect(frame.contentWindow!.getComputedStyle(gradEl).backgroundImage).toBe('none');
      expect(frame.contentWindow!.getComputedStyle(calloutLinkEl).backgroundImage).toBe('none');
      expect(
        contrastRatio(
          parseCssColor(frame.contentWindow!.getComputedStyle(calloutCopyEl).color)!,
          bg,
        ),
      ).toBeGreaterThanOrEqual(4.6);

      const cfi = 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:12)';
      const resizeCheck = vi.fn();
      const view = {
        index: 0,
        element: viewElement,
        iframe: frame,
        contents: {
          document: injectedDoc,
          window: { frameElement: frame, scrollX: 0, scrollY: 0 },
          sectionIndex: 0,
          resizeCheck,
          range: () =>
            ({ getClientRects: () => [new DOMRect(20, 36, 140, 20)] }) as unknown as Range,
        },
      };
      const rendered = mockRendition.on.mock.calls.find(([name]) => name === 'rendered')?.[1];
      rendered({ index: 0 }, view);

      const readHighlightStyles = (group: Element | null) => ({
        fill: group?.getAttribute('fill') ?? '',
        'fill-opacity': group?.getAttribute('fill-opacity') ?? '',
        stroke: group?.getAttribute('stroke') ?? '',
        'stroke-opacity': group?.getAttribute('stroke-opacity') ?? '',
        'stroke-width': group?.getAttribute('stroke-width') ?? '',
        'mix-blend-mode': group?.getAttribute('mix-blend-mode') ?? '',
      });

      session.updateHighlights([{ cfi }]);
      expect(mockRendition.annotations.highlight).not.toHaveBeenCalled();
      expect(resizeCheck).toHaveBeenCalledOnce();
      const lightHighlight = readHighlightStyles(viewElement.querySelector('g.turnleaf-highlight'));
      expect(lightHighlight['mix-blend-mode']).toBe('normal');
      expect(contrastRatio(parseCssColor(lightHighlight.stroke)!, bg)).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(parseCssColor(lightHighlight.fill)!, bg)).toBeGreaterThanOrEqual(3);
      mockRendition.display.mockClear();

      session.applyAppearance({ ...defaultAppearance, mode: 'dark' });

      expect(calloutEl.hasAttribute('data-turnleaf-style')).toBe(false);
      expect(calloutEl.hasAttribute('data-turnleaf-style-state')).toBe(false);
      expect(calloutEl.getAttribute('style')).toBe('padding: 12px;');
      expect(gradEl.hasAttribute('style')).toBe(false);
      expect(injectedDoc.querySelectorAll('#epubjs-inserted-css-turnleaf')).toHaveLength(1);
      expect(injectedDoc.getElementById('epubjs-inserted-css-turnleaf')).toBe(injectedStyle);
      expect(injectedStyle.textContent).toContain('color-scheme: dark;');
      expect(injectedStyle.textContent).toContain('background: transparent !important;');
      expect(mockRendition.annotations.remove).not.toHaveBeenCalled();
      expect(mockRendition.annotations.highlight).not.toHaveBeenCalled();
      expect(resizeCheck).toHaveBeenCalledOnce();
      expect(mockRendition.display).not.toHaveBeenCalled();
      const darkBg = parseCssColor(viewport.style.backgroundColor || viewport.style.background)!;
      const darkHighlight = readHighlightStyles(viewElement.querySelector('g.turnleaf-highlight'));
      expect(darkHighlight['mix-blend-mode']).toBe('normal');
      expect(contrastRatio(parseCssColor(darkHighlight.stroke)!, darkBg)).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(parseCssColor(darkHighlight.fill)!, darkBg)).toBeGreaterThanOrEqual(3);
      expect(darkHighlight).not.toEqual(lightHighlight);

      session.applyAppearance({ ...defaultAppearance, mode: 'light' });
      expect(calloutEl.getAttribute('style')).toContain('padding: 12px;');

      session.destroy();
      expect(calloutEl.hasAttribute('data-turnleaf-style')).toBe(false);
      expect(calloutEl.getAttribute('style')).toBe('padding: 12px;');
      expect(gradEl.hasAttribute('style')).toBe(false);
    } finally {
      viewport.remove();
    }
  });

  it('re-expands rendered views and reports updated location when table styles shrink overflow width', async () => {
    const reportLocation = vi.fn();
    (mockRendition as typeof mockRendition & { reportLocation?: () => void }).reportLocation =
      reportLocation;
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    const rendered = mockRendition.on.mock.calls.find(([name]) => name === 'rendered')?.[1];
    expect(typeof rendered).toBe('function');

    let currentWidth = 780;
    const expand = vi.fn(() => {
      currentWidth = 390;
    });
    rendered(
      {},
      {
        expand,
        width: () => currentWidth,
      },
    );

    expect(expand).toHaveBeenCalledOnce();
    expect(reportLocation).toHaveBeenCalledOnce();
    delete (mockRendition as typeof mockRendition & { reportLocation?: () => void }).reportLocation;
    session.destroy();
  });

  it('suppresses accidental page turns during pointer drags, table scrolling, and scrollbar clicks', async () => {
    const onTap = vi.fn();
    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));

    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), onTap);

    const prepare = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const click = getRenditionListener('click');
    const frame = document.createElement('iframe');
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));

    const doc = document.implementation.createHTMLDocument('scroll-guard');
    doc.body.innerHTML = `
      <table id="wide-table"><tbody><tr><td id="cell">Wide value</td></tr></tbody></table>
      <p id="prose">Body paragraph</p>
    `;
    const table = doc.getElementById('wide-table') as HTMLElement;
    const cell = doc.getElementById('cell') as HTMLElement;
    const prose = doc.getElementById('prose') as HTMLElement;
    Object.defineProperties(table, {
      clientWidth: { value: 350, configurable: true },
      scrollWidth: { value: 920, configurable: true },
      clientHeight: { value: 120, configurable: true },
      scrollHeight: { value: 134, configurable: true },
    });
    vi.spyOn(table, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 100, 350, 134));

    const contents = {
      document: doc,
      content: doc.body,
      window: {
        frameElement: frame,
        innerWidth: 390,
        getSelection: () => ({ isCollapsed: true }),
      },
    } as unknown as Contents;
    await prepare(contents);

    // 1. Horizontal pointer drag across table cell
    const down = new Event('pointerdown', { bubbles: true });
    Object.assign(down, { clientX: 300, clientY: 140 });
    doc.dispatchEvent(down);
    const move = new Event('pointermove', { bubbles: true });
    Object.assign(move, { clientX: 180, clientY: 142 });
    doc.dispatchEvent(move);
    click({ target: cell, clientX: 180, clientY: 142 }, contents);
    expect(onTap).not.toHaveBeenCalled();

    // 2. Click inside horizontal scrollbar track (offsetY >= clientHeight)
    click({ target: table, clientX: 320, clientY: 226 }, contents);
    expect(onTap).not.toHaveBeenCalled();

    // 3. Click right after a content scroll event
    let now = 10_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    doc.dispatchEvent(new Event('scroll'));
    now += 50;
    click({ target: cell, clientX: 340, clientY: 140 }, contents);
    expect(onTap).not.toHaveBeenCalled();

    // 4. Ordinary tap after scroll guard window still turns pages
    now += 300;
    click({ target: prose, clientX: 340, clientY: 400 }, contents);
    expect(onTap).toHaveBeenCalledExactlyOnceWith('next');

    nowSpy.mockRestore();
    session.destroy();
  });

  it('opens the modal viewer for standalone img and svg taps across all zones while keeping linked images navigable', async () => {
    const onLocation = vi.fn();
    const onTap = vi.fn();
    const onIllustration = vi.fn();
    let createdBlob: Blob | null = null;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      createdBlob = obj as Blob;
      return 'blob:turnleaf-test-svg';
    });

    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));
    const frame = document.createElement('iframe');
    viewport.appendChild(frame);
    document.body.appendChild(viewport);
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));

    await session.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      onLocation,
      onTap,
      undefined,
      undefined,
      onIllustration,
    );

    const relocated = getRenditionListener('relocated');
    relocated(location('epubcfi(/6/2!/4/2/1:0)'));
    onLocation.mockClear();

    const click = getRenditionListener('click');
    const doc = document.implementation.createHTMLDocument('illustrations');
    Object.defineProperty(doc, 'baseURI', {
      value: 'http://localhost/epub/OEBPS/chapter1.xhtml',
      configurable: true,
    });
    doc.body.innerHTML = `
      <figure>
        <img id="standalone-img" src="images/map.png" alt="Harbor chart" width="1600" height="1200" />
        <figcaption>Figure 2.1: Northern harbor sounding map.</figcaption>
      </figure>
      <figure>
        <svg id="standalone-svg" viewBox="0 0 1600 1200" style="max-width: 100%;">
          <title>Turbine cross-section</title>
          <script>alert('xss')</script>
          <rect id="svg-shape" width="1600" height="1200" onclick="alert('xss')" />
        </svg>
      </figure>
      <a id="linked-anchor" href="chapter2.xhtml#footnote-3">
        <img id="linked-img" src="images/footnote-icon.png" alt="Footnote diagram" width="800" height="600" />
      </a>
    `;

    const standaloneImg = doc.getElementById('standalone-img') as HTMLImageElement;
    Object.defineProperties(standaloneImg, {
      naturalWidth: { value: 1600, configurable: true },
      naturalHeight: { value: 1200, configurable: true },
    });
    const svgShape = doc.getElementById('svg-shape')!;
    const linkedImg = doc.getElementById('linked-img')!;

    const contents = {
      document: doc,
      content: doc.body,
      window: {
        frameElement: frame,
        innerWidth: 390,
        location: { href: 'http://localhost/epub/OEBPS/chapter1.xhtml' },
        getSelection: () => ({ isCollapsed: true }),
      },
    } as unknown as Contents;

    // Tap left (x=30), center (x=195), and right (x=360) on standalone 1600x1200 img
    for (const [idx, clientX] of [30, 195, 360].entries()) {
      click({ target: standaloneImg, clientX, clientY: 200 }, contents);
      await vi.waitFor(() => {
        expect(onIllustration).toHaveBeenCalledTimes(idx + 1);
      });
    }
    expect(onTap).not.toHaveBeenCalled();
    expect(onIllustration).toHaveBeenLastCalledWith(
      {
        src: 'http://localhost/epub/OEBPS/images/map.png',
        alt: 'Harbor chart',
        caption: 'Figure 2.1: Northern harbor sounding map.',
        naturalWidth: 1600,
        naturalHeight: 1200,
        revokeOnClose: false,
      },
      frame,
    );

    // Tap inside standalone 1600x1200 svg child element
    click({ target: svgShape, clientX: 350, clientY: 420 }, contents);
    await vi.waitFor(() => {
      expect(onIllustration).toHaveBeenCalledTimes(4);
    });
    expect(onTap).not.toHaveBeenCalled();
    expect(onIllustration).toHaveBeenLastCalledWith(
      {
        src: 'blob:turnleaf-test-svg',
        alt: 'Turbine cross-section',
        caption: '',
        naturalWidth: 1600,
        naturalHeight: 1200,
        revokeOnClose: true,
      },
      frame,
    );
    expect(createdBlob).not.toBeNull();
    const svgMarkup = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(createdBlob!);
    });
    expect(svgMarkup).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svgMarkup).toContain('width="1600"');
    expect(svgMarkup).toContain('height="1200"');
    expect(svgMarkup).not.toContain('<script');
    expect(svgMarkup).not.toContain('onclick');
    expect(svgMarkup).not.toContain('max-width');

    // Tap image wrapped in internal anchor link -> preserves link navigation + return target
    click({ target: linkedImg, clientX: 195, clientY: 600 }, contents);
    await Promise.resolve();
    expect(onIllustration).toHaveBeenCalledTimes(4);
    expect(onTap).not.toHaveBeenCalled();

    relocated({
      start: {
        cfi: 'epubcfi(/6/4!/4/6/1:0)',
        href: 'second.xhtml',
        index: 1,
        percentage: 0.5,
        displayed: { page: 1, total: 3 },
      },
    } as Location);
    expect(onLocation).toHaveBeenCalledWith(
      expect.objectContaining({ cfi: 'epubcfi(/6/4!/4/6/1:0)', href: 'second.xhtml' }),
      'link',
      { cfi: 'epubcfi(/6/2!/4/2/1:0)', href: 'chapter.xhtml' },
    );

    session.destroy();
    viewport.remove();
  });

  it('keeps the viewer closed and releases any object URL when a held SVG extraction finishes after page turn and chapter unload', async () => {
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    let blobSeq = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const url = `blob:turnleaf-held-svg-${++blobSeq}`;
      createdUrls.push(url);
      return url;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
      revokedUrls.push(url);
    });

    const pendingFetches: Array<(response: Response) => void> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            pendingFetches.push(resolve);
          }),
      ),
    );

    const host = document.createElement('div');
    document.body.appendChild(host);
    const mounted = mount(Reader, {
      target: host,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'held-svg-book',
        title: 'Held SVG Test',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });

    try {
      await vi.waitFor(() => {
        expect(mockBook.renderTo).toHaveBeenCalledOnce();
        expect(mockRendition.on.mock.calls.some(([name]) => name === 'click')).toBe(true);
      });
      await tick();
      flushSync();

      const viewport = host.querySelector<HTMLElement>('.reader-viewport')!;
      vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));
      const frame = document.createElement('iframe');
      viewport.appendChild(frame);
      vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));

      const prepare = mockRendition.hooks.content.register.mock.calls[0]?.[0] as
        ((contents: Contents) => Promise<void>) | undefined;
      const unloaded = mockRendition.hooks.unloaded.register.mock.calls[0]?.[0] as
        ((view: { contents?: Contents }) => void) | undefined;
      expect(typeof prepare).toBe('function');
      expect(typeof unloaded).toBe('function');

      const click = getRenditionListener('click');
      const relocated = getRenditionListener('relocated');

      const createChapterContents = (chapterHref: string) => {
        const doc = document.implementation.createHTMLDocument(chapterHref);
        Object.defineProperty(doc, 'baseURI', {
          value: `http://localhost/epub/OEBPS/${chapterHref}`,
          configurable: true,
        });
        doc.body.innerHTML = `
          <figure>
            <svg id="held-svg" viewBox="0 0 1600 1200">
              <title>Schematic diagram</title>
              <image id="svg-raster" href="images/diagram-layer.png" width="1600" height="1200" />
            </svg>
          </figure>
        `;
        const svgImage = doc.getElementById('svg-raster')!;
        const contents = {
          document: doc,
          content: doc.body,
          window: {
            frameElement: frame,
            innerWidth: 390,
            location: { href: `http://localhost/epub/OEBPS/${chapterHref}` },
            getSelection: () => ({ isCollapsed: true }),
          },
        } as unknown as Contents;
        return { doc, svgImage, contents };
      };

      const makePngResponse = (): Response =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({ 'Content-Type': 'image/png' }),
          blob: async () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
        }) as unknown as Response;

      // 1. Held SVG extraction -> page turn + chapter unload -> extraction finishes
      const chapter1 = createChapterContents('first.xhtml');
      await prepare!(chapter1.contents);
      relocated({
        start: {
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          href: 'first.xhtml',
          index: 0,
          percentage: 0.1,
          displayed: { page: 1, total: 2 },
        },
      } as Location);

      click({ target: chapter1.svgImage, clientX: 195, clientY: 320 }, chapter1.contents);
      await vi.waitFor(() => {
        expect(pendingFetches).toHaveLength(1);
      });
      expect(host.querySelector('#reader-image-viewer')).toBeNull();

      // Turn page and unload chapter while SVG extraction is still held in flight
      const nextPageButton = host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')!;
      nextPageButton.click();
      await vi.waitFor(() => {
        expect(mockRendition.next).toHaveBeenCalledOnce();
      });
      relocated({
        start: {
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          href: 'second.xhtml',
          index: 1,
          percentage: 0.5,
          displayed: { page: 1, total: 3 },
        },
      } as Location);
      unloaded!({ contents: chapter1.contents });
      chapter1.doc.body.innerHTML = '';

      // Release held SVG asset fetch so extraction creates and returns the blob URL
      pendingFetches.shift()!(makePngResponse());
      await vi.waitFor(() => {
        expect(createdUrls).toEqual(['blob:turnleaf-held-svg-1']);
        expect(revokedUrls).toEqual(['blob:turnleaf-held-svg-1']);
      });
      await tick();
      flushSync();
      expect(host.querySelector('#reader-image-viewer')).toBeNull();

      // 2. Held SVG extraction -> same-chapter page turn without chapter unload -> extraction finishes
      const chapter2 = createChapterContents('second.xhtml');
      await prepare!(chapter2.contents);
      click({ target: chapter2.svgImage, clientX: 195, clientY: 320 }, chapter2.contents);
      await vi.waitFor(() => {
        expect(pendingFetches).toHaveLength(1);
      });

      nextPageButton.click();
      await vi.waitFor(() => {
        expect(mockRendition.next).toHaveBeenCalledTimes(2);
      });
      relocated({
        start: {
          cfi: 'epubcfi(/6/4!/4/6/1:0)',
          href: 'second.xhtml',
          index: 1,
          percentage: 0.67,
          displayed: { page: 2, total: 3 },
        },
      } as Location);

      pendingFetches.shift()!(makePngResponse());
      await vi.waitFor(() => {
        expect(createdUrls).toEqual(['blob:turnleaf-held-svg-1', 'blob:turnleaf-held-svg-2']);
        expect(revokedUrls).toEqual(['blob:turnleaf-held-svg-1', 'blob:turnleaf-held-svg-2']);
      });
      await tick();
      flushSync();
      expect(host.querySelector('#reader-image-viewer')).toBeNull();

      // 3. Held SVG extraction -> chapter unload alone -> extraction finishes
      click({ target: chapter2.svgImage, clientX: 195, clientY: 320 }, chapter2.contents);
      await vi.waitFor(() => {
        expect(pendingFetches).toHaveLength(1);
      });
      unloaded!({ contents: chapter2.contents });

      pendingFetches.shift()!(makePngResponse());
      await vi.waitFor(() => {
        expect(createdUrls).toEqual([
          'blob:turnleaf-held-svg-1',
          'blob:turnleaf-held-svg-2',
          'blob:turnleaf-held-svg-3',
        ]);
        expect(revokedUrls).toEqual([
          'blob:turnleaf-held-svg-1',
          'blob:turnleaf-held-svg-2',
          'blob:turnleaf-held-svg-3',
        ]);
      });
      await tick();
      flushSync();
      expect(host.querySelector('#reader-image-viewer')).toBeNull();
    } finally {
      unmount(mounted);
      host.remove();
    }
  });

  it('injects XHTML-namespaced theme CSS via registerEpubSpineSanitizer beforeSerialize prior to XMLSerializer and fails closed on unsafe mutations', async () => {
    const contentHook = createMockSpineContentHook();
    const xhtmlDoc = new DOMParser().parseFromString(
      '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Ch 1</title></head><body><script>window.__x = 1;</script><p>Safe paragraph</p></body></html>',
      'application/xhtml+xml',
    );
    const section = {
      href: 'Text/ch1.xhtml',
      index: 0,
      document: undefined as Document | undefined,
      contents: undefined as Element | undefined,
      output: undefined as string | undefined,
      hooks: { content: contentHook },
      cfiFromRange: () => '',
      async load() {
        section.document = xhtmlDoc;
        section.contents = xhtmlDoc.documentElement;
        await contentHook.trigger(xhtmlDoc, section);
        return xhtmlDoc.documentElement;
      },
      async render() {
        await section.load();
        section.output = new XMLSerializer().serializeToString(xhtmlDoc.documentElement);
        return section.output;
      },
      unload() {
        section.document = undefined;
        section.contents = undefined;
      },
    };
    const testBook = {
      spine: {
        hooks: { content: contentHook },
        spineItems: [section],
        each(visit: (item: typeof section) => void) {
          visit(section);
        },
      },
    };

    let injectUnsafeScript = false;
    registerEpubSpineSanitizer(testBook, new Map(), {
      beforeSerialize: (doc) => {
        const style = doc.createElementNS('http://www.w3.org/1999/xhtml', 'style');
        style.setAttribute('id', 'epubjs-inserted-css-turnleaf');
        style.textContent = 'body { font-size: 26px !important; }';
        doc.head.appendChild(style);
        if (injectUnsafeScript) {
          const bad = doc.createElementNS('http://www.w3.org/1999/xhtml', 'script');
          bad.textContent = 'window.__bad = 1;';
          doc.body.appendChild(bad);
        }
      },
    });

    const rendered = await section.render();
    expect(rendered).toContain('http-equiv="Content-Security-Policy"');
    expect(rendered).toContain('id="epubjs-inserted-css-turnleaf"');
    expect(rendered).toContain('font-size: 26px !important;');
    expect(rendered).not.toContain('<script');
    const reparsed = new DOMParser().parseFromString(rendered, 'text/html');
    expect(reparsed.getElementById('epubjs-inserted-css-turnleaf')?.namespaceURI).toBe(
      'http://www.w3.org/1999/xhtml',
    );

    // Unsafe mutation inside beforeSerialize is caught by assertSafeHtmlReparse before returning output.
    injectUnsafeScript = true;
    await expect(section.render()).rejects.toThrow(/unsafe element/i);
    expect(section.output).toBeUndefined();
  });

  it('scopes injected theme CSS to an app-created head style so book IDs cannot hijack insertion or bypass sanitizeCss', async () => {
    const chapterDoc = document.implementation.createHTMLDocument('hostile-chapter');
    chapterDoc.head.setAttribute('data-turnleaf-sanitized', 'forged-token');
    const hostileHeadStyle = chapterDoc.createElement('style');
    hostileHeadStyle.id = 'epubjs-inserted-css-turnleaf';
    hostileHeadStyle.setAttribute('media', 'not all');
    hostileHeadStyle.textContent =
      '.hijack { background-image: url(https://attacker.example/head); }';
    const hostilePrefixedStyle = chapterDoc.createElement('style');
    hostilePrefixedStyle.id = 'epubjs-inserted-css-default';
    hostilePrefixedStyle.textContent =
      '.prefixed { background-image: url(https://attacker.example/prefixed); }';
    chapterDoc.head.append(hostileHeadStyle, hostilePrefixedStyle);

    const hostileBodyDiv = chapterDoc.createElement('div');
    hostileBodyDiv.id = 'epubjs-inserted-css-turnleaf';
    hostileBodyDiv.textContent = 'Book body hijack target';
    const svg = chapterDoc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const hostileSvgStyle = chapterDoc.createElementNS('http://www.w3.org/2000/svg', 'style');
    hostileSvgStyle.setAttribute('id', 'epubjs-inserted-css-turnleaf');
    hostileSvgStyle.textContent = '.svg-hijack { background: url(https://attacker.example/svg); }';
    svg.appendChild(hostileSvgStyle);
    chapterDoc.body.append(hostileBodyDiv, svg);

    mockRendition.setContents([{ document: chapterDoc, sectionIndex: 0 }]);
    const viewport = document.createElement('div');
    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());

    // Even before prepareContents sanitizes the chapter, applyAppearance never writes into book nodes.
    expect(hostileBodyDiv.textContent).toBe('Book body hijack target');
    expect(hostileHeadStyle.textContent).toContain('attacker.example/head');
    const headStylesBeforeHarden = Array.from(chapterDoc.head.querySelectorAll('style'));
    const appStyle = headStylesBeforeHarden.find(
      (node) => node !== hostileHeadStyle && node !== hostilePrefixedStyle,
    );
    expect(appStyle).toBeDefined();
    expect(appStyle?.getAttribute('media')).toBeNull();
    expect(appStyle?.textContent).toContain('font-size: 18px !important;');

    // Running prepareContents sanitizes untrusted epubjs-inserted-css-* styles and strips forged IDs/tokens.
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    await prepareContents({
      window: { frameElement: document.createElement('iframe') },
      document: chapterDoc,
      sectionIndex: 0,
    });

    expect(chapterDoc.head.hasAttribute('data-turnleaf-sanitized')).toBe(false);
    expect(hostileHeadStyle.hasAttribute('id')).toBe(false);
    expect(hostileHeadStyle.textContent).not.toContain('attacker.example');
    expect(hostilePrefixedStyle.hasAttribute('id')).toBe(false);
    expect(hostilePrefixedStyle.textContent).not.toContain('attacker.example');
    expect(hostileSvgStyle.hasAttribute('id')).toBe(false);
    expect(hostileSvgStyle.textContent).not.toContain('attacker.example');
    expect(hostileBodyDiv.hasAttribute('id')).toBe(false);
    expect(hostileBodyDiv.textContent).toBe('Book body hijack target');

    // Subsequent appearance updates modify the exact app-created <head> <style> in place.
    session.applyAppearance({ ...defaultAppearance, fontSize: 28, mode: 'dark' });
    expect(appStyle?.parentElement).toBe(chapterDoc.head);
    expect(appStyle?.textContent).toContain('font-size: 28px !important;');
    expect(appStyle?.textContent).toContain('color-scheme: dark;');
    expect(hostileBodyDiv.textContent).toBe('Book body hijack target');

    session.destroy();
  });

  it('normalizes single-item getContents() in applyAppearance and displayServerLocation and guards missing getContents', async () => {
    const chapterDoc = document.implementation.createHTMLDocument('single-contents-chapter');
    const authorStyle = chapterDoc.createElement('style');
    authorStyle.textContent = 'p { text-align: center; }';
    chapterDoc.head.append(authorStyle);
    const secondChapterDoc = document.implementation.createHTMLDocument('second-chapter');
    const targetParagraph = secondChapterDoc.createElement('p');
    targetParagraph.textContent = 'Restored paragraph';
    secondChapterDoc.body.append(targetParagraph);

    const expandSingleContents = vi.fn();
    const singleContents = {
      document: chapterDoc,
      sectionIndex: 0,
      expand: expandSingleContents,
    };
    (mockRendition.getContents as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      () => singleContents,
    );

    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    const styleEl = chapterDoc.getElementById('epubjs-inserted-css-turnleaf');
    expect(styleEl?.textContent).toContain(
      'a { color: #1943ba !important; text-decoration: underline !important; text-decoration-line: underline !important; text-underline-offset: 0.15em; }',
    );
    expect(styleEl?.textContent).toContain(
      'a:link, a:visited, a:hover, a:active { color: #1943ba !important; text-decoration: underline !important; text-decoration-line: underline !important; }',
    );
    expect(styleEl?.textContent).not.toMatch(
      /a:link, a:visited, a:hover, a:active \{[^}]*text-underline-offset/,
    );
    expect(expandSingleContents).not.toHaveBeenCalled();

    session.applyAppearance({
      ...defaultAppearance,
      mode: 'dark',
      fontSize: 22,
      publisherStyles: false,
    });
    expect(styleEl?.textContent).toContain(
      'a { color: #93c5fd !important; text-decoration: underline !important; text-decoration-line: underline !important; text-underline-offset: 0.15em; }',
    );
    expect(styleEl?.textContent).toContain(
      'a:link, a:visited, a:hover, a:active { color: #93c5fd !important; text-decoration: underline !important; text-decoration-line: underline !important; }',
    );
    expect(authorStyle.getAttribute('media')).toBe('not all');
    expect(expandSingleContents).toHaveBeenCalledOnce();

    const secondContents = {
      document: secondChapterDoc,
      sectionIndex: 1,
      cfiFromRange: () => 'epubcfi(/6/4!/4/2/1:0)',
      cfiFromNode: () => 'epubcfi(/6/4!/4/2)',
      range: () => secondChapterDoc.createRange(),
    };
    (mockRendition.getContents as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      () => secondContents,
    );
    mockRendition.display.mockClear();

    await expect(session.displayServerLocation('//body/DocFragment[2]/body/p[1]')).resolves.toBe(
      true,
    );
    expect(mockRendition.display.mock.calls).toEqual([
      ['second.xhtml'],
      ['epubcfi(/6/4!/4/2/1:0)'],
    ]);

    const originalGetContents = mockRendition.getContents;
    (mockRendition as { getContents?: unknown }).getContents = undefined;
    try {
      await expect(session.displayServerLocation('//body/DocFragment[2]/body/p[1]')).resolves.toBe(
        false,
      );
    } finally {
      mockRendition.getContents = originalGetContents;
    }

    session.destroy();
  });

  it('finishes viewport resize display cleanup synchronously to lock scrollLeft and re-enable scroll snapback', async () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const frame = document.createElement('iframe');
    container.append(frame);
    viewport.append(container);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));
    let containerWidth = 360;
    vi.spyOn(container, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, containerWidth, 640),
    );
    let frameLeft = 0;
    vi.spyOn(frame, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(frameLeft, 0, 1440, 640),
    );

    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];

    const doc = document.implementation.createHTMLDocument('resize-sync-chapter');
    const pageOneLink = doc.createElement('a');
    pageOneLink.setAttribute('href', '#p1');
    pageOneLink.textContent = 'Page 1 link';
    vi.spyOn(pageOneLink, 'getClientRects').mockReturnValue([
      new DOMRect(40, 40, 80, 18),
    ] as unknown as DOMRectList);
    const pageTwoLink = doc.createElement('a');
    pageTwoLink.setAttribute('href', '#p2');
    pageTwoLink.textContent = 'Page 2 link';
    vi.spyOn(pageTwoLink, 'getClientRects').mockReturnValue([
      new DOMRect(520, 40, 80, 18),
    ] as unknown as DOMRectList);
    doc.body.append(pageOneLink, pageTwoLink);

    await prepareContents({
      window: { frameElement: frame },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: () => 'epubcfi(/6/2!/4/2/1:0)',
    });

    expect(pageOneLink.getAttribute('tabindex')).toBeNull();
    expect(pageTwoLink.getAttribute('tabindex')).toBe('-1');

    mockRendition.resize.mockImplementationOnce((width: number) => {
      containerWidth = width;
      container.scrollLeft = 480;
      frameLeft = -480;
      // Programmatic scroll during synchronous resize must be accepted, not snapped back to 0.
      container.dispatchEvent(new Event('scroll'));
      expect(container.scrollLeft).toBe(480);
    });

    resizeCallbacks[0]?.(
      [{ contentRect: { width: 480, height: 640 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );

    // Without awaiting any microtasks, displayOperationCount is back to 0, scrollLeft is locked at 480, and column links are synced.
    expect(container.scrollLeft).toBe(480);
    expect(pageOneLink.getAttribute('tabindex')).toBe('-1');
    expect(pageTwoLink.getAttribute('tabindex')).toBeNull();

    container.scrollLeft = 612;
    container.dispatchEvent(new Event('scroll'));
    expect(container.scrollLeft).toBe(480);

    container.scrollLeft = 540;
    pageTwoLink.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(container.scrollLeft).toBe(480);

    // Even if rendition.resize throws synchronously, finally cleanup restores scroll lock enforcement.
    mockRendition.resize.mockImplementationOnce(() => {
      container.scrollLeft = 960;
      throw new Error('Resize failed');
    });
    expect(() =>
      resizeCallbacks[0]?.(
        [{ contentRect: { width: 500, height: 640 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      ),
    ).toThrow('Resize failed');

    expect(container.scrollLeft).toBe(960);
    container.scrollLeft = 100;
    container.dispatchEvent(new Event('scroll'));
    expect(container.scrollLeft).toBe(960);

    session.destroy();
  });
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredEpubZip(files: Array<[string, string]>): Uint8Array {
  const encoder = new TextEncoder();
  const entries = files.map(([name, content]) => {
    const nameBytes = encoder.encode(name);
    const dataBytes = encoder.encode(content);
    return { nameBytes, dataBytes, crc: crc32(dataBytes), offset: 0 };
  });

  let localSize = 0;
  for (const entry of entries) {
    entry.offset = localSize;
    localSize += 30 + entry.nameBytes.length + entry.dataBytes.length;
  }

  let centralSize = 0;
  for (const entry of entries) {
    centralSize += 46 + entry.nameBytes.length;
  }

  const output = new Uint8Array(localSize + centralSize + 22);
  const view = new DataView(output.buffer);

  for (const entry of entries) {
    const pos = entry.offset;
    view.setUint32(pos, 0x04034b50, true);
    view.setUint16(pos + 4, 20, true);
    view.setUint16(pos + 8, 0, true);
    view.setUint16(pos + 12, 33, true);
    view.setUint32(pos + 14, entry.crc, true);
    view.setUint32(pos + 18, entry.dataBytes.length, true);
    view.setUint32(pos + 22, entry.dataBytes.length, true);
    view.setUint16(pos + 26, entry.nameBytes.length, true);
    output.set(entry.nameBytes, pos + 30);
    output.set(entry.dataBytes, pos + 30 + entry.nameBytes.length);
  }

  let centralOffset = localSize;
  for (const entry of entries) {
    view.setUint32(centralOffset, 0x02014b50, true);
    view.setUint16(centralOffset + 4, 20, true);
    view.setUint16(centralOffset + 6, 20, true);
    view.setUint16(centralOffset + 10, 0, true);
    view.setUint16(centralOffset + 14, 33, true);
    view.setUint32(centralOffset + 16, entry.crc, true);
    view.setUint32(centralOffset + 20, entry.dataBytes.length, true);
    view.setUint32(centralOffset + 24, entry.dataBytes.length, true);
    view.setUint16(centralOffset + 28, entry.nameBytes.length, true);
    view.setUint32(centralOffset + 42, entry.offset, true);
    output.set(entry.nameBytes, centralOffset + 46);
    centralOffset += 46 + entry.nameBytes.length;
  }

  view.setUint32(centralOffset, 0x06054b50, true);
  view.setUint16(centralOffset + 8, entries.length, true);
  view.setUint16(centralOffset + 10, entries.length, true);
  view.setUint32(centralOffset + 12, centralSize, true);
  view.setUint32(centralOffset + 16, localSize, true);
  return output;
}

function buildSubdirectoryStyledEpub(): Uint8Array {
  const makeParagraphs = (chapter: number) =>
    Array.from({ length: 20 }, (_, idx) => {
      const n = idx + 1;
      const prose =
        'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat.';
      if (chapter === 1 && n === 10) {
        return `    <p id="c1-p10" class="lead">Passage 1.10 with <a id="cross-note" href="Chapter%202.xhtml#c2-note">cross-chapter footnote</a>. ${prose}</p>`;
      }
      if (chapter === 2 && n === 15) {
        return `    <p id="c2-note">Passage 2.15 target note: distinctive sentinel phrase for search and fragment jumps. ${prose}</p>`;
      }
      return `    <p id="c${chapter}-p${n}">Passage ${chapter}.${n}: ${prose}</p>`;
    }).join('\n');

  return buildStoredEpubZip([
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
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id" xml:lang="en">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="pub-id">urn:uuid:turnleaf-subdir-style-test</dc:identifier>
    <dc:title>Subdirectory Styled Fixture</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="Text/nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="Text/toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="css" href="Styles/book.css" media-type="text/css"/>
    <item id="ch1" href="Text/Chapter%201.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="Text/Chapter%202.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`,
    ],
    [
      'OEBPS/Styles/book.css',
      `.lead { font-size: 24px; text-align: center; }
.remote-leak { background-image: url("https://attacker.example/leak.png"); }`,
    ],
    [
      'OEBPS/Text/nav.xhtml',
      `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en">
  <head><title>Contents</title></head>
  <body>
    <nav epub:type="toc">
      <ol>
        <li><a href="Chapter%201.xhtml">Chapter One</a></li>
        <li><a href="Chapter%202.xhtml#c2-note">Chapter Two Note</a></li>
      </ol>
    </nav>
  </body>
</html>`,
    ],
    [
      'OEBPS/Text/toc.ncx',
      `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="urn:uuid:turnleaf-subdir-style-test"/></head>
  <docTitle><text>Subdirectory Styled Fixture</text></docTitle>
  <navMap>
    <navPoint id="np-1" playOrder="1">
      <navLabel><text>Chapter One</text></navLabel>
      <content src="Chapter%201.xhtml"/>
    </navPoint>
    <navPoint id="np-2" playOrder="2">
      <navLabel><text>Chapter Two Note</text></navLabel>
      <content src="Chapter%202.xhtml#c2-note"/>
    </navPoint>
  </navMap>
</ncx>`,
    ],
    [
      'OEBPS/Text/Chapter 1.xhtml',
      `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
  <head>
    <title>Chapter One</title>
    <link rel="stylesheet" href="../Styles/book.css"/>
  </head>
  <body>
    <a id="top-anchor"/>
    <h1>Chapter One</h1>
${makeParagraphs(1)}
  </body>
</html>`,
    ],
    [
      'OEBPS/Text/Chapter 2.xhtml',
      `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="en">
  <head>
    <title>Chapter Two</title>
    <link rel="stylesheet" href="../Styles/book.css"/>
  </head>
  <body>
    <h1>Chapter Two</h1>
${makeParagraphs(2)}
  </body>
</html>`,
    ],
  ]);
}

function buildHostileFixtureEpub(): Uint8Array {
  const augmentedHostileChapter = hostileEpubFixture
    .replace(
      '</head>',
      [
        '    <link rel="stylesheet" href="styles/unmanifested.css"/>',
        '    <style id="epubjs-inserted-css-turnleaf" media="not all">@import url(\'https://attacker.example/hijack.css\'); .hijack-probe { font-style: italic; }</style>',
        '  </head>',
      ].join('\n'),
    )
    .replace(
      '</body>',
      [
        '    <div id="epubjs-inserted-css-turnleaf">Body hijack node</div>',
        '    <p id="rawtext-probe">&lt;/style&gt;&lt;script id="smuggled-script"&gt;window.__pwned = 1;&lt;/script&gt;</p>',
        '    <xmp><img src="https://attacker.example/xmp"/></xmp>',
        '    <noscript><img src="https://attacker.example/noscript"/></noscript>',
        '  </body>',
      ].join('\n'),
    );

  return buildStoredEpubZip([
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
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id" xml:lang="en">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="pub-id">urn:uuid:turnleaf-hostile-fixture-test</dc:identifier>
    <dc:title>Hostile EPUB Fixture</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="ch1" href="Text/hostile.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="Text/chapter-2.xhtml" media-type="application/xhtml+xml"/>
    <item id="css" href="Text/styles/book.css" media-type="text/css"/>
    <item id="cover" href="Images/cover.jpg" media-type="image/jpeg"/>
    <item id="img-a" href="Images/a.jpg" media-type="image/jpeg"/>
    <item id="paper" href="Images/paper.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`,
    ],
    ['OEBPS/Text/hostile.xhtml', augmentedHostileChapter],
    [
      'OEBPS/Text/chapter-2.xhtml',
      `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter Two</title></head>
  <body><section id="section"><p>Safe second chapter section</p></section></body>
</html>`,
    ],
    [
      'OEBPS/Text/styles/book.css',
      [
        '@import url("https://attacker.example/css-import.css");',
        '.local-box { background-image: url("../../Images/paper.png"); content: "</style><script id=\\"css-breakout\\">window.__cssBreakout = 1;</script>"; }',
        '.remote-leak { background-image: url("https://attacker.example/css-leak.png"); }',
      ].join('\n'),
    ],
    [
      'OEBPS/Text/styles/unmanifested.css',
      '.unmanifested { font-style: italic; background-image: url("https://attacker.example/unmanifested.png"); }',
    ],
    ['OEBPS/Images/cover.jpg', 'fake-cover-bytes'],
    ['OEBPS/Images/a.jpg', 'fake-srcset-bytes'],
    ['OEBPS/Images/paper.png', 'fake-paper-bytes'],
  ]);
}

interface ColumnLayoutResult {
  totalColumns: number;
  columnWidth: number;
  paddingX: number;
  blockRects: Map<Element, DOMRect[]>;
}

const VIEWPORT_WIDTH = 366;
const VIEWPORT_HEIGHT = 600;
let activeViewportHeight = VIEWPORT_HEIGHT;

function parseHorizontalPadding(paddingValue: string): number {
  const maxMatches = [...paddingValue.matchAll(/max\(\s*(\d+(?:\.\d+)?)px/g)];
  if (maxMatches[0]?.[1]) return Number(maxMatches[0][1]);
  const tokens = paddingValue
    .replace(/!important/gi, '')
    .trim()
    .split(/\s+/);
  if (tokens.length >= 2) {
    const right = tokens[1] ?? '';
    if (right === '0') return 0;
    const match = right.match(/^(\d+(?:\.\d+)?)px$/);
    if (match?.[1]) return Number(match[1]);
  }
  return 0;
}

function parseBottomPadding(paddingValue: string): number {
  const maxMatches = [...paddingValue.matchAll(/max\(\s*(\d+(?:\.\d+)?)px/g)];
  if (maxMatches[1]?.[1]) return Number(maxMatches[1][1]);
  const tokens = paddingValue
    .replace(/!important/gi, '')
    .trim()
    .split(/\s+/);
  if (tokens.length >= 3) {
    const bottom = tokens[2] ?? '';
    if (bottom === '0') return 0;
    const match = bottom.match(/^(\d+(?:\.\d+)?)px$/);
    if (match?.[1]) return Number(match[1]);
  }
  return 0;
}

function computeIframeColumnLayout(doc: Document): ColumnLayoutResult {
  const win = doc.defaultView ?? window;
  const body = doc.body;
  const blockRects = new Map<Element, DOMRect[]>();
  if (!body) {
    return { totalColumns: 1, columnWidth: VIEWPORT_WIDTH - 16, paddingX: 8, blockRects };
  }

  const bodyStyle = win.getComputedStyle(body);
  const baseFontSize = parseFloat(bodyStyle.fontSize) || 16;
  const rawLineHeight = parseFloat(bodyStyle.lineHeight);
  const lineHeightRatio = Number.isFinite(rawLineHeight)
    ? rawLineHeight > 4
      ? rawLineHeight / baseFontSize
      : rawLineHeight
    : 1.2;
  const paddingX = parseHorizontalPadding(bodyStyle.padding || '');
  const paddingBottom = parseBottomPadding(bodyStyle.padding || '');
  const columnWidth = Math.max(120, VIEWPORT_WIDTH - paddingX * 2);
  const usableHeight = Math.max(180, activeViewportHeight - 16 - paddingBottom);

  let column = 0;
  let cursorY = 0;
  const blocks = Array.from(body.children);
  for (const block of blocks) {
    const style = win.getComputedStyle(block);
    const fontSize = parseFloat(style.fontSize) || baseFontSize;
    const lineHeightPx = fontSize * lineHeightRatio;
    const rawMarginBottom = style.marginBottom || '';
    const marginBottomPx = rawMarginBottom.endsWith('em')
      ? (parseFloat(rawMarginBottom) || 0) * fontSize
      : parseFloat(rawMarginBottom) || fontSize * 0.4;
    const textLength = Math.max(1, (block.textContent ?? '').trim().length);
    const charsPerLine = Math.max(10, Math.floor(columnWidth / (fontSize * 0.56)));
    const totalLines = Math.max(1, Math.ceil(textLength / charsPerLine));

    const rects: DOMRect[] = [];
    let remainingLines = totalLines;
    while (remainingLines > 0) {
      const availableLines = Math.floor((usableHeight - cursorY) / lineHeightPx);
      if (availableLines <= 0) {
        column += 1;
        cursorY = 0;
        continue;
      }
      const linesHere = Math.min(remainingLines, availableLines);
      const heightHere = linesHere * lineHeightPx;
      rects.push(
        new DOMRect(column * VIEWPORT_WIDTH + paddingX, 8 + cursorY, columnWidth, heightHere),
      );
      cursorY += heightHere;
      remainingLines -= linesHere;
      if (remainingLines > 0) {
        column += 1;
        cursorY = 0;
      }
    }
    cursorY += marginBottomPx;
    if (cursorY >= usableHeight) {
      column += 1;
      cursorY = 0;
    }
    blockRects.set(block, rects);
  }

  return { totalColumns: Math.max(1, column + 1), columnWidth, paddingX, blockRects };
}

const iframeRangeResolvers = new WeakMap<Document, (range: Range) => DOMRect[]>();

function installIframeGeometry(iframe: HTMLIFrameElement): void {
  const doc = iframe.contentDocument;
  const win = iframe.contentWindow as
    | (Window & {
        Element?: typeof Element;
        Range?: typeof Range;
        requestAnimationFrame?: typeof requestAnimationFrame;
        scrollTo?: (...args: unknown[]) => void;
      })
    | null;
  if (!doc || !win) return;

  win.scrollTo = () => {};
  if (typeof win.requestAnimationFrame !== 'function') {
    win.requestAnimationFrame = (cb: FrameRequestCallback) =>
      window.setTimeout(() => cb(performance.now()), 0);
  }

  const resolveElementRects = (element: Element): DOMRect[] => {
    const layout = computeIframeColumnLayout(doc);
    if (element === doc.body || element === doc.documentElement) {
      const totalWidth =
        (layout.totalColumns - 1) * VIEWPORT_WIDTH + layout.paddingX + layout.columnWidth;
      return [new DOMRect(0, 0, totalWidth, activeViewportHeight)];
    }
    let block: Element | null = element;
    while (block && block.parentElement && block.parentElement !== doc.body) {
      block = block.parentElement;
    }
    return (block && layout.blockRects.get(block)) ?? [new DOMRect(layout.paddingX, 8, 80, 20)];
  };

  const unionRects = (rects: DOMRect[]): DOMRect => {
    if (rects.length === 0) return new DOMRect(0, 0, 0, 0);
    if (rects.length === 1) return rects[0]!;
    let minLeft = Infinity;
    let minTop = Infinity;
    let maxRight = -Infinity;
    let maxBottom = -Infinity;
    for (const rect of rects) {
      if (rect.left < minLeft) minLeft = rect.left;
      if (rect.top < minTop) minTop = rect.top;
      if (rect.right > maxRight) maxRight = rect.right;
      if (rect.bottom > maxBottom) maxBottom = rect.bottom;
    }
    return new DOMRect(minLeft, minTop, maxRight - minLeft, maxBottom - minTop);
  };

  const resolveRangeRects = (range: Range): DOMRect[] => {
    const layout = computeIframeColumnLayout(doc);
    if (
      (range.startContainer === doc.body || range.startContainer === doc.documentElement) &&
      range.startOffset === 0 &&
      range.endOffset >= range.startContainer.childNodes.length &&
      range.endOffset > 0
    ) {
      const totalWidth =
        (layout.totalColumns - 1) * VIEWPORT_WIDTH + layout.paddingX + layout.columnWidth;
      return [new DOMRect(0, 0, totalWidth, activeViewportHeight)];
    }

    const startNode =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? (range.startContainer.childNodes[range.startOffset] ?? range.startContainer)
        : range.startContainer;
    const element =
      startNode.nodeType === Node.ELEMENT_NODE ? (startNode as Element) : startNode.parentElement;
    if (!element) return [new DOMRect(layout.paddingX, 8, 10, 18)];

    const rects = resolveElementRects(element);
    if (rects.length <= 1 || range.startContainer.nodeType !== Node.TEXT_NODE) {
      return [rects[0]!];
    }
    const totalLen = Math.max(1, (range.startContainer.textContent ?? '').length);
    const startRatio = Math.min(0.999, Math.max(0, range.startOffset / totalLen));
    const startIndex = Math.min(rects.length - 1, Math.floor(startRatio * rects.length));
    if (range.endContainer !== range.startContainer || range.endOffset <= range.startOffset) {
      return [rects[startIndex]!];
    }
    const endRatio = Math.min(0.999, Math.max(0, (range.endOffset - 1) / totalLen));
    const endIndex = Math.max(
      startIndex,
      Math.min(rects.length - 1, Math.floor(endRatio * rects.length)),
    );
    return rects.slice(startIndex, endIndex + 1);
  };

  iframeRangeResolvers.set(doc, resolveRangeRects);

  if (win.Element) {
    win.Element.prototype.getClientRects = function (this: Element): DOMRectList {
      return resolveElementRects(this) as unknown as DOMRectList;
    };
    win.Element.prototype.getBoundingClientRect = function (this: Element): DOMRect {
      return unionRects(resolveElementRects(this));
    };
  }

  if (win.Range) {
    win.Range.prototype.getClientRects = function (this: Range): DOMRectList {
      return resolveRangeRects(this) as unknown as DOMRectList;
    };
    win.Range.prototype.getBoundingClientRect = function (this: Range): DOMRect {
      return unionRects(resolveRangeRects(this));
    };
  }
}

function cloneArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

describe('ReaderSession unmocked EPUB layout', () => {
  let sampleEpubBytes: Uint8Array;
  let subdirStyledEpubBytes: Uint8Array;
  let hostileEpubBytes: Uint8Array;
  let restoreDomShims: (() => void) | null = null;
  const activeViewports: HTMLElement[] = [];

  async function waitForRelocated<T>(events: T[], previousCount: number): Promise<T> {
    await vi.waitFor(() => {
      expect(events.length).toBeGreaterThan(previousCount);
    });
    return events.at(-1)!;
  }

  beforeAll(() => {
    sampleEpubBytes = new Uint8Array(readFileSync('dev/kavita/data/Books/lorem-ipsum.epub'));
    subdirStyledEpubBytes = buildSubdirectoryStyledEpub();
    hostileEpubBytes = buildHostileFixtureEpub();
  });

  beforeEach(() => {
    epubTestMode.useRealEpub = true;
    activeViewportHeight = VIEWPORT_HEIGHT;

    const originalCreateObjectUrl = window.URL.createObjectURL;
    const originalRevokeObjectUrl = window.URL.revokeObjectURL;
    window.URL.createObjectURL = realCreateObjectUrl;
    window.URL.revokeObjectURL = realRevokeObjectUrl;

    const originalAppendChild = HTMLElement.prototype.appendChild;
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    const originalRangeGetClientRects = Object.getOwnPropertyDescriptor(
      Range.prototype,
      'getClientRects',
    );
    const originalRangeGetBoundingClientRect = Object.getOwnPropertyDescriptor(
      Range.prototype,
      'getBoundingClientRect',
    );
    const originalOffsetWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'offsetWidth',
    );
    const originalOffsetHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'offsetHeight',
    );
    const originalClientWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth');
    const originalClientHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight');
    const originalScrollWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollWidth');
    const originalScrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight');

    Range.prototype.getClientRects = function (this: Range): DOMRectList {
      const ownerDoc = this.startContainer?.ownerDocument;
      const resolver = ownerDoc ? iframeRangeResolvers.get(ownerDoc) : undefined;
      if (resolver) {
        return resolver(this) as unknown as DOMRectList;
      }
      return (originalRangeGetClientRects?.value?.call(this) ?? []) as DOMRectList;
    };

    Range.prototype.getBoundingClientRect = function (this: Range): DOMRect {
      const ownerDoc = this.startContainer?.ownerDocument;
      const resolver = ownerDoc ? iframeRangeResolvers.get(ownerDoc) : undefined;
      if (resolver) {
        return resolver(this)[0] ?? new DOMRect(0, 0, 0, 0);
      }
      return (
        (originalRangeGetBoundingClientRect?.value?.call(this) as DOMRect | undefined) ??
        new DOMRect(0, 0, 0, 0)
      );
    };

    HTMLElement.prototype.appendChild = function <T extends Node>(this: HTMLElement, child: T): T {
      const isSrcdocIframe =
        child instanceof HTMLIFrameElement && Boolean(child.getAttribute('srcdoc'));
      const savedOnload = isSrcdocIframe ? child.onload : null;
      if (isSrcdocIframe) {
        child.onload = null;
      }
      const appended = originalAppendChild.call(this, child) as T;
      if (isSrcdocIframe) {
        const iframe = child as unknown as HTMLIFrameElement;
        const markup = iframe.getAttribute('srcdoc') ?? '';
        iframe.contentDocument?.open();
        iframe.contentDocument?.write(markup);
        iframe.contentDocument?.close();
        installIframeGeometry(iframe);
        savedOnload?.call(iframe, new Event('load'));
      }
      return appended;
    };

    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement): DOMRect {
      if (this.dataset.readerViewport === 'true' || this.classList.contains('epub-container')) {
        return new DOMRect(0, 0, VIEWPORT_WIDTH, activeViewportHeight);
      }
      if (this.classList.contains('epub-view') || this instanceof HTMLIFrameElement) {
        const container = this.closest('.epub-container') as HTMLElement | null;
        const scrollLeft = container?.scrollLeft ?? 0;
        const width = parseFloat(this.style.width) || VIEWPORT_WIDTH;
        const height = parseFloat(this.style.height) || activeViewportHeight;
        return new DOMRect(-scrollLeft, 0, width, height);
      }
      return originalGetBoundingClientRect.call(this);
    };

    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.dataset.readerViewport === 'true' || this.classList.contains('epub-container')) {
          return VIEWPORT_WIDTH;
        }
        if (this.classList.contains('epub-view') || this instanceof HTMLIFrameElement) {
          return parseFloat(this.style.width) || VIEWPORT_WIDTH;
        }
        return originalOffsetWidth?.get?.call(this) ?? 0;
      },
    });

    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.dataset.readerViewport === 'true' || this.classList.contains('epub-container')) {
          return activeViewportHeight;
        }
        if (this.classList.contains('epub-view') || this instanceof HTMLIFrameElement) {
          return parseFloat(this.style.height) || activeViewportHeight;
        }
        return originalOffsetHeight?.get?.call(this) ?? 0;
      },
    });

    Object.defineProperty(Element.prototype, 'clientWidth', {
      configurable: true,
      get(this: Element) {
        if (
          (this instanceof HTMLElement && this.dataset.readerViewport === 'true') ||
          this.classList.contains('epub-container')
        ) {
          return VIEWPORT_WIDTH;
        }
        return originalClientWidth?.get?.call(this) ?? 0;
      },
    });

    Object.defineProperty(Element.prototype, 'clientHeight', {
      configurable: true,
      get(this: Element) {
        if (
          (this instanceof HTMLElement && this.dataset.readerViewport === 'true') ||
          this.classList.contains('epub-container')
        ) {
          return activeViewportHeight;
        }
        return originalClientHeight?.get?.call(this) ?? 0;
      },
    });

    Object.defineProperty(Element.prototype, 'scrollWidth', {
      configurable: true,
      get(this: Element) {
        if (this.classList.contains('epub-container')) {
          const views = Array.from(this.querySelectorAll<HTMLElement>('.epub-view'));
          const total = views.reduce(
            (sum, view) => sum + (parseFloat(view.style.width) || VIEWPORT_WIDTH),
            0,
          );
          return Math.max(VIEWPORT_WIDTH, total);
        }
        if (this instanceof HTMLElement && this.ownerDocument !== document) {
          const layout = computeIframeColumnLayout(this.ownerDocument);
          return layout.totalColumns * VIEWPORT_WIDTH;
        }
        return originalScrollWidth?.get?.call(this) ?? 0;
      },
    });

    Object.defineProperty(Element.prototype, 'scrollHeight', {
      configurable: true,
      get(this: Element) {
        if (
          (this instanceof HTMLElement && this.dataset.readerViewport === 'true') ||
          this.classList.contains('epub-container') ||
          (this instanceof HTMLElement && this.ownerDocument !== document)
        ) {
          return activeViewportHeight;
        }
        return originalScrollHeight?.get?.call(this) ?? 0;
      },
    });

    restoreDomShims = () => {
      window.URL.createObjectURL = originalCreateObjectUrl;
      window.URL.revokeObjectURL = originalRevokeObjectUrl;
      HTMLElement.prototype.appendChild = originalAppendChild;
      HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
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
      if (originalOffsetWidth) {
        Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth);
      }
      if (originalOffsetHeight) {
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
      }
      if (originalClientWidth) {
        Object.defineProperty(Element.prototype, 'clientWidth', originalClientWidth);
      }
      if (originalClientHeight) {
        Object.defineProperty(Element.prototype, 'clientHeight', originalClientHeight);
      }
      if (originalScrollWidth) {
        Object.defineProperty(Element.prototype, 'scrollWidth', originalScrollWidth);
      }
      if (originalScrollHeight) {
        Object.defineProperty(Element.prototype, 'scrollHeight', originalScrollHeight);
      }
    };
  });

  afterEach(() => {
    epubTestMode.useRealEpub = false;
    while (activeViewports.length > 0) {
      activeViewports.pop()?.remove();
    }
    restoreDomShims?.();
    restoreDomShims = null;
    vi.unstubAllGlobals();
  });

  function createMountedViewport(): HTMLElement {
    const viewport = document.createElement('div');
    viewport.dataset.readerViewport = 'true';
    document.body.appendChild(viewport);
    activeViewports.push(viewport);
    return viewport;
  }

  it.each([14, 18, 28, 34])(
    'restores multi-page initialCfi at %ipx without rewinding and advances one page on next()',
    async (fontSize) => {
      const appearance: Appearance = { ...defaultAppearance, fontSize };
      const firstEvents: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
      const firstViewport = createMountedViewport();
      const firstSession = new ReaderSession(cloneArrayBuffer(sampleEpubBytes));

      await firstSession.open(
        firstViewport,
        null,
        null,
        null,
        appearance,
        (loc, origin) => firstEvents.push({ location: loc, origin }),
        vi.fn(),
      );
      const initialOpened = await waitForRelocated(firstEvents, 0);

      expect(initialOpened.location.pageCount).toBeGreaterThanOrEqual(4);
      const turnsToTake = Math.min(4, initialOpened.location.pageCount - 2);
      for (let step = 0; step < turnsToTake; step += 1) {
        const before = firstEvents.length;
        await firstSession.next();
        await waitForRelocated(firstEvents, before);
      }

      const saved = firstEvents.at(-1)!.location;
      const firstContainer = firstViewport.querySelector<HTMLElement>('.epub-container')!;
      const savedScrollLeft = firstContainer.scrollLeft;
      expect(saved.pageIndex).toBe(turnsToTake);
      expect(savedScrollLeft).toBe(turnsToTake * VIEWPORT_WIDTH);
      firstSession.destroy();

      const reopenEvents: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
      const reopenViewport = createMountedViewport();
      const reopenSession = new ReaderSession(cloneArrayBuffer(sampleEpubBytes));

      await reopenSession.open(
        reopenViewport,
        saved.cfi,
        saved.xpath,
        saved.percentage,
        appearance,
        (loc, origin) => reopenEvents.push({ location: loc, origin }),
        vi.fn(),
      );
      const restored = await waitForRelocated(reopenEvents, 0);

      const reopenContainer = reopenViewport.querySelector<HTMLElement>('.epub-container')!;
      expect(restored.origin).toBe('restore');
      expect(restored.location.pageIndex).toBe(saved.pageIndex);
      expect(restored.location.pageCount).toBe(saved.pageCount);
      expect(reopenContainer.scrollLeft).toBe(savedScrollLeft);

      // Spurious non-programmatic scroll snaps back to lockedScrollLeft.
      reopenContainer.scrollLeft = 0;
      reopenContainer.dispatchEvent(new Event('scroll'));
      expect(reopenContainer.scrollLeft).toBe(savedScrollLeft);

      // Turning to the next page advances exactly one styled column forward.
      const beforeTurn = reopenEvents.length;
      await reopenSession.next();
      const afterTurn = await waitForRelocated(reopenEvents, beforeTurn);
      expect(afterTurn.origin).toBe('navigation');
      expect(afterTurn.location.pageIndex).toBe(saved.pageIndex + 1);
      expect(reopenContainer.scrollLeft).toBe(savedScrollLeft + VIEWPORT_WIDTH);

      reopenSession.destroy();
    },
  );

  it('opens uncached cross-chapter #fragment links, search/bookmark CFIs, and returnToLink on the exact column', async () => {
    const events: Array<{
      location: ReaderLocation;
      origin: ReaderLocationOrigin;
      returnTarget?: ReaderLinkReturnTarget;
    }> = [];
    const viewport = createMountedViewport();
    const session = new ReaderSession(cloneArrayBuffer(sampleEpubBytes));
    const appearance: Appearance = { ...defaultAppearance, fontSize: 28 };

    await session.open(
      viewport,
      null,
      null,
      null,
      appearance,
      (loc, origin, returnTarget) =>
        events.push(
          returnTarget ? { location: loc, origin, returnTarget } : { location: loc, origin },
        ),
      vi.fn(),
    );
    await waitForRelocated(events, 0);

    // Search an uncached second chapter and jump via displayCfi (search result / bookmark flow).
    const hits = await session.search('Reference target passage in Chapter 2');
    expect(hits.length).toBeGreaterThan(0);
    const targetHit = hits[0]!;
    expect(targetHit.spineIndex).toBe(1);

    const beforeSearchJump = events.length;
    expect(await session.displayCfi(targetHit.cfi)).toBe(true);
    const afterSearchJump = await waitForRelocated(events, beforeSearchJump);
    const container = viewport.querySelector<HTMLElement>('.epub-container')!;
    expect(afterSearchJump.origin).toBe('navigation');
    expect(afterSearchJump.location.spineIndex).toBe(1);
    expect(afterSearchJump.location.pageIndex).toBeGreaterThan(3);
    expect(container.scrollLeft).toBe(afterSearchJump.location.pageIndex * VIEWPORT_WIDTH);
    expect(
      session.getVisiblePassages().some((p) => p.text.includes('Reference target passage')),
    ).toBe(true);

    // Jump to mid-Chapter 1 containing the cross-chapter link (#ch1-note-ref), click it to jump to uncached/reloaded Chapter 2 #ch2-p16, then returnToLink.
    const beforeSourceJump = events.length;
    await session.display('text/chapter1.xhtml#ch1-p14');
    const sourceEvent = await waitForRelocated(events, beforeSourceJump);
    const sourceLocation = sourceEvent.location;
    const sourceScrollLeft = container.scrollLeft;
    expect(sourceLocation.spineIndex).toBe(0);
    expect(sourceLocation.pageIndex).toBeGreaterThan(2);

    const frame = viewport.querySelector('iframe')!;
    const noteLink = frame.contentDocument!.getElementById('ch1-note-ref') as HTMLAnchorElement;
    expect(noteLink).not.toBeNull();
    const beforeLinkClick = events.length;
    noteLink.click();

    const linkArrival = await waitForRelocated(events, beforeLinkClick);
    expect(linkArrival.origin).toBe('link');
    expect(linkArrival.location.spineIndex).toBe(1);
    expect(linkArrival.returnTarget).toEqual({
      cfi: sourceLocation.cfi,
      href: sourceLocation.href,
    });
    expect(linkArrival.location.pageIndex).toBeGreaterThan(3);
    expect(container.scrollLeft).toBe(linkArrival.location.pageIndex * VIEWPORT_WIDTH);
    expect(
      session.getVisiblePassages().some((p) => p.text.includes('Reference target passage')),
    ).toBe(true);

    // One-tap returnToLink calls displayCfi(returnTarget.cfi) and restores the exact Chapter 1 column.
    const beforeReturn = events.length;
    expect(await session.displayCfi(linkArrival.returnTarget!.cfi)).toBe(true);
    const returned = await waitForRelocated(events, beforeReturn);
    expect(returned.location.spineIndex).toBe(0);
    expect(returned.location.pageIndex).toBe(sourceLocation.pageIndex);
    expect(container.scrollLeft).toBe(sourceScrollLeft);

    session.destroy();
  });

  it('updates mounted stylesheets in place on applyAppearance, skips duplicate stylesheet fetches, and preserves subdirectory TOCs and XPaths', async () => {
    const originalFetch = globalThis.fetch;
    let blobStylesheetFetches = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const href = input instanceof URL ? input.href : String(input);
        if (href.startsWith('blob:')) {
          blobStylesheetFetches += 1;
        }
        return originalFetch(input, init);
      }),
    );

    const events: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
    const viewport = createMountedViewport();
    const session = new ReaderSession(cloneArrayBuffer(subdirStyledEpubBytes));

    await session.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      (loc, origin) => events.push({ location: loc, origin }),
      vi.fn(),
    );
    const initialSubdirEvent = await waitForRelocated(events, 0);

    // Subdirectory Text/nav.xhtml and Text/toc.ncx resolve without No Section Found errors.
    const toc = session.tableOfContents();
    expect(toc).toEqual([
      { label: 'Chapter One', href: 'Text/Chapter%201.xhtml', children: [] },
      { label: 'Chapter Two Note', href: 'Text/Chapter%202.xhtml#c2-note', children: [] },
    ]);
    const indexed = indexToc(toc);
    expect(sectionLabelForHref(indexed.labels, initialSubdirEvent.location.href, 0)).toBe(
      'Chapter One',
    );

    // Local stylesheet was sanitized from the archive and cached once; neither spine hook nor prepareContents fetched blob: CSS.
    expect(blobStylesheetFetches).toBe(0);
    const ch1Doc = viewport.querySelector('iframe')!.contentDocument!;
    expect(ch1Doc.querySelector('link[rel="stylesheet"]')).toBeNull();
    expect(
      ch1Doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'),
    ).toContain("script-src 'none'");
    expect(ch1Doc.head.textContent).toContain('.lead { font-size: 24px; text-align: center; }');
    expect(ch1Doc.head.innerHTML).not.toContain('attacker.example');

    // Self-closing <a id="top-anchor"/> in XHTML body preserved exact sibling structure and Kavita XPath.
    expect(ch1Doc.getElementById('top-anchor')?.children).toHaveLength(0);
    expect(initialSubdirEvent.location.xpath).toBe('//body/DocFragment[1]/body/h1[1]');

    // Focus/link listeners remain active via prepareContents: off-screen links get tabindex="-1".
    const crossLink = ch1Doc.getElementById('cross-note')!;
    expect(crossLink.getAttribute('tabindex')).toBe('-1');

    // Advance deep into Chapter 1, then apply live typography change: #epubjs-inserted-css-turnleaf updates in place.
    let prevLen = events.length;
    await session.next();
    await waitForRelocated(events, prevLen);
    prevLen = events.length;
    await session.next();
    const beforeAppearanceEvent = await waitForRelocated(events, prevLen);
    const styleNodeBefore = ch1Doc.getElementById('epubjs-inserted-css-turnleaf');
    expect(styleNodeBefore).not.toBeNull();
    const pageCountAt18 = beforeAppearanceEvent.location.pageCount;

    session.applyAppearance({
      ...defaultAppearance,
      fontSize: 30,
      publisherStyles: false,
      alignment: 'justify',
    });

    await vi.waitFor(() => {
      expect(events.at(-1)!.location.pageCount).toBeGreaterThan(pageCountAt18);
    });
    const styleNodeAfter = ch1Doc.getElementById('epubjs-inserted-css-turnleaf');
    expect(styleNodeAfter).toBe(styleNodeBefore);
    expect(styleNodeAfter?.textContent).toContain('font-size: 30px !important;');

    // Navigating via subdirectory TOC #fragment target opens Chapter 2 with updated 30px rules already in <head> and zero extra CSS fetches.
    const beforeTocDisplay = events.length;
    await session.display(toc[1]!.href);
    const ch2ArrivalEvent = await waitForRelocated(events, beforeTocDisplay);
    const ch2Arrival = ch2ArrivalEvent.location;
    expect(ch2Arrival.spineIndex).toBe(1);
    expect(ch2Arrival.pageIndex).toBeGreaterThan(4);
    expect(blobStylesheetFetches).toBe(0);

    const ch2Doc = viewport.querySelector('iframe')!.contentDocument!;
    expect(ch2Doc.getElementById('epubjs-inserted-css-turnleaf')?.textContent).toContain(
      'font-size: 30px !important;',
    );
    expect(
      session.getVisiblePassages().some((p) => p.text.includes('Passage 2.15 target note')),
    ).toBe(true);

    session.destroy();
  });

  it('preserves navigation origin across rapid overlapping page turns and keeps restored mid-chapter CFI across immersive viewport resize', async () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const events: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
    const viewport = createMountedViewport();
    const session = new ReaderSession(cloneArrayBuffer(sampleEpubBytes));

    await session.open(
      viewport,
      null,
      '//body/DocFragment[2]/body/h1[1]',
      null,
      defaultAppearance,
      (loc, origin) => events.push({ location: loc, origin }),
      vi.fn(),
    );
    await waitForRelocated(events, 0);

    // Fire three consecutive page turns without awaiting intermediate relocated events.
    const beforeRapidTurns = events.length;
    await Promise.all([session.next(), session.next(), session.next()]);
    expect(events.at(-1)!.location.pageIndex).toBe(3);
    const rapidEvents = events.slice(beforeRapidTurns);
    expect(rapidEvents.length).toBeGreaterThan(0);
    for (const rapidEvent of rapidEvents) {
      expect(rapidEvent.origin).toBe('navigation');
    }

    const savedMidChapter = events.at(-1)!.location;
    const savedScrollLeft = viewport.querySelector<HTMLElement>('.epub-container')!.scrollLeft;
    expect(savedMidChapter.spineIndex).toBe(1);
    expect(savedMidChapter.pageIndex).toBe(3);
    expect(savedScrollLeft).toBe(3 * VIEWPORT_WIDTH);
    session.destroy();

    // Reopen on a shorter pre-immersive viewport (where earlier paragraphs shift column boundaries),
    // then expand to the full immersive height via ResizeObserver.
    activeViewportHeight = 470;
    const reopenEvents: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
    const reopenViewport = createMountedViewport();
    const reopenObserverIndex = resizeCallbacks.length;
    const reopened = new ReaderSession(cloneArrayBuffer(sampleEpubBytes));

    await reopened.open(
      reopenViewport,
      savedMidChapter.cfi,
      savedMidChapter.xpath,
      savedMidChapter.percentage,
      defaultAppearance,
      (loc, origin) => reopenEvents.push({ location: loc, origin }),
      vi.fn(),
    );

    const beforeResizeCount = reopenEvents.length;
    activeViewportHeight = VIEWPORT_HEIGHT;
    resizeCallbacks[reopenObserverIndex]?.(
      [{ contentRect: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );

    await vi.waitFor(() => {
      expect(reopenEvents.length).toBeGreaterThan(beforeResizeCount);
      const container = reopenViewport.querySelector<HTMLElement>('.epub-container')!;
      expect(container.scrollLeft).toBe(savedScrollLeft);
    });

    const settled = reopenEvents.at(-1)!;
    expect(settled.origin).toBe('restore');
    expect(settled.location.spineIndex).toBe(1);
    expect(settled.location.pageIndex).toBe(savedMidChapter.pageIndex);
    expect(settled.location.percentage).toBeCloseTo(savedMidChapter.percentage, 5);

    reopened.destroy();

    // Also verify the Android immersive resize race where ResizeObserver fires while open()
    // is still awaiting queued relocation (after view.display settles, before reportLocation RAF).
    activeViewportHeight = VIEWPORT_HEIGHT;
    const baselineXPathEvents: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> =
      [];
    const baselineXPathViewport = createMountedViewport();
    const baselineXPathSession = new ReaderSession(cloneArrayBuffer(sampleEpubBytes));
    await baselineXPathSession.open(
      baselineXPathViewport,
      null,
      savedMidChapter.xpath,
      savedMidChapter.percentage,
      defaultAppearance,
      (loc, origin) => baselineXPathEvents.push({ location: loc, origin }),
      vi.fn(),
    );
    const baselineXPathLocation = baselineXPathEvents.at(-1)!.location;
    const baselineXPathScrollLeft =
      baselineXPathViewport.querySelector<HTMLElement>('.epub-container')!.scrollLeft;
    expect(baselineXPathLocation.spineIndex).toBe(1);
    expect(baselineXPathLocation.pageIndex).toBeGreaterThanOrEqual(2);
    baselineXPathSession.destroy();

    for (const mode of ['cfi', 'xpath'] as const) {
      activeViewportHeight = 470;
      const midOpenEvents: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
      const midOpenViewport = createMountedViewport();
      const midOpenObserverIndex = resizeCallbacks.length;
      const midOpenSession = new ReaderSession(cloneArrayBuffer(sampleEpubBytes));

      const realRaf = globalThis.requestAnimationFrame;
      let resizedBeforeRelocationRaf = false;
      vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(
        (cb: FrameRequestCallback) => {
          if (!resizedBeforeRelocationRaf && midOpenViewport.querySelector('iframe')) {
            resizedBeforeRelocationRaf = true;
            activeViewportHeight = VIEWPORT_HEIGHT;
            resizeCallbacks[midOpenObserverIndex]?.(
              [
                {
                  contentRect: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
                } as ResizeObserverEntry,
              ],
              {} as ResizeObserver,
            );
          }
          return realRaf(cb);
        },
      );

      try {
        await midOpenSession.open(
          midOpenViewport,
          mode === 'cfi' ? savedMidChapter.cfi : null,
          savedMidChapter.xpath,
          savedMidChapter.percentage,
          defaultAppearance,
          (loc, origin) => midOpenEvents.push({ location: loc, origin }),
          vi.fn(),
        );
      } finally {
        vi.mocked(globalThis.requestAnimationFrame).mockRestore();
      }

      expect(resizedBeforeRelocationRaf).toBe(true);
      expect(midOpenViewport.querySelector('iframe')).not.toBeNull();
      expect(midOpenEvents.length).toBeGreaterThan(0);
      const midOpenSettled = midOpenEvents.at(-1)!;
      const expectedPageIndex =
        mode === 'cfi' ? savedMidChapter.pageIndex : baselineXPathLocation.pageIndex;
      const expectedScrollLeft = mode === 'cfi' ? savedScrollLeft : baselineXPathScrollLeft;
      expect(midOpenSettled.origin).toBe('restore');
      expect(midOpenSettled.location.spineIndex).toBe(1);
      expect(midOpenSettled.location.pageIndex).toBe(expectedPageIndex);
      expect(midOpenViewport.querySelector<HTMLElement>('.epub-container')!.scrollLeft).toBe(
        expectedScrollLeft,
      );

      midOpenSession.destroy();
    }
  });

  it('preserves CSP, sanitized hostile-epub.xhtml content, and app-owned head styles across the final iframe HTML parse', async () => {
    const events: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
    const viewport = createMountedViewport();
    const session = new ReaderSession(cloneArrayBuffer(hostileEpubBytes));

    await session.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      (loc, origin) => events.push({ location: loc, origin }),
      vi.fn(),
    );
    await waitForRelocated(events, 0);

    const frame = viewport.querySelector('iframe')!;
    expect(frame).not.toBeNull();
    const srcdoc = frame.getAttribute('srcdoc') ?? '';
    expect(srcdoc).toContain('http-equiv="Content-Security-Policy"');
    expect(srcdoc).toContain('id="epubjs-inserted-css-turnleaf"');
    const reparsedHtmlDoc = new DOMParser().parseFromString(srcdoc, 'text/html');
    const liveDoc = frame.contentDocument!;

    for (const doc of [reparsedHtmlDoc, liveDoc]) {
      const cspMeta = doc.head.firstElementChild;
      expect(cspMeta?.localName).toBe('meta');
      expect(cspMeta?.getAttribute('http-equiv')).toBe('Content-Security-Policy');
      const csp = cspMeta?.getAttribute('content') ?? '';
      expect(csp).toContain("connect-src 'none'");
      expect(csp).toContain("script-src 'none'");
      expect(csp).toContain("base-uri 'self'");

      const bases = Array.from(doc.querySelectorAll('base'));
      expect(
        bases.every((base) => {
          const href = base.getAttribute('href') ?? '';
          return ['localhost', '127.0.0.1'].includes(new URL(href, 'http://invalid.test').hostname);
        }),
      ).toBe(true);
      expect(bases.every((base) => base.attributes.length === 1)).toBe(true);
      expect(doc.querySelector('base[href*="attacker.example"]')).toBeNull();
      expect(
        doc.querySelector(
          'script, iframe, form, meta[http-equiv="refresh"], xmp, noscript, link[rel="stylesheet"][href]',
        ),
      ).toBeNull();
      expect(doc.getElementById('css-breakout')).toBeNull();
      expect(doc.getElementById('smuggled-script')).toBeNull();
      expect(doc.body.getAttribute('onload')).toBeNull();

      expect(doc.querySelector('#internal')?.getAttribute('href')).toBe('chapter-2.xhtml#section');
      expect(doc.querySelector('#fragment')?.getAttribute('href')).toBe('#section');
      expect(doc.querySelector('#remote')?.getAttribute('href')).toBeNull();
      expect(doc.querySelector('#encoded')?.getAttribute('href')).toBeNull();
      expect(doc.querySelector('#scheme-relative')?.getAttribute('href')).toBeNull();
      expect(doc.querySelector('#file')?.getAttribute('href')).toBeNull();
      expect(doc.querySelector('#malformed')?.getAttribute('href')).toBeNull();

      expect(doc.querySelector('#local-image')?.getAttribute('src')).toMatch(/^blob:/);
      expect(doc.querySelector('#embedded-image')?.getAttribute('src')).toMatch(/^data:image\/png/);
      expect(doc.querySelector('#remote-image')?.getAttribute('src')).toBeNull();
      const srcset = doc.querySelector('#remote-srcset')?.getAttribute('srcset') ?? '';
      expect(srcset).toMatch(/^blob:[^\s]+\s+2x$/);
      expect(srcset).not.toContain('attacker.example');
      expect(doc.querySelector('#remote-svg-image')?.getAttribute('href')).toBeNull();
      expect(doc.querySelector('#remote-video')?.getAttribute('poster')).toBeNull();

      const styleCombined = Array.from(doc.querySelectorAll('style'))
        .map((node) => node.textContent ?? '')
        .join('\n');
      expect(styleCombined).toContain('blob:');
      expect(styleCombined).toContain('.unmanifested { font-style: italic;');
      expect(styleCombined).not.toContain('attacker.example');
    }

    // Verify book #epubjs-inserted-css-turnleaf nodes did not hijack theme CSS insertion.
    const headOwnedStyles = Array.from(liveDoc.head.querySelectorAll('style')).filter(
      (node) => node.id === 'epubjs-inserted-css-turnleaf',
    );
    expect(headOwnedStyles).toHaveLength(1);
    const appHeadStyle = headOwnedStyles[0]!;
    expect(appHeadStyle.getAttribute('media')).toBeNull();
    expect(appHeadStyle.textContent).toContain('font-size: 18px !important;');

    const disabledHostileStyle = liveDoc.head.querySelector('style[media="not all"]');
    expect(disabledHostileStyle).not.toBeNull();
    expect(disabledHostileStyle?.hasAttribute('id')).toBe(false);
    expect(disabledHostileStyle?.textContent).not.toContain('attacker.example');

    const bodyHijackDiv = Array.from(liveDoc.body.querySelectorAll('div')).find(
      (node) => node.textContent === 'Body hijack node',
    );
    expect(bodyHijackDiv).toBeDefined();
    expect(bodyHijackDiv?.hasAttribute('id')).toBe(false);

    session.applyAppearance({ ...defaultAppearance, fontSize: 26, mode: 'dark' });
    expect(appHeadStyle.textContent).toContain('font-size: 26px !important;');
    expect(appHeadStyle.textContent).toContain('color-scheme: dark;');
    expect(bodyHijackDiv?.textContent).toBe('Body hijack node');

    session.destroy();
  });

  it('aborts in-flight chapter serialization on destroy() instead of resolving unsanitized output', async () => {
    const viewport = createMountedViewport();
    const session = new ReaderSession(cloneArrayBuffer(hostileEpubBytes));

    let releaseUnmanifestedCss = null as (() => void) | null;
    let sawUnmanifestedCssRead = false;
    const internalBook = (
      session as unknown as {
        book: {
          archive?: { getText?: (url: string, encoding?: string) => Promise<string> };
          spine?: { spineItems?: Array<{ output?: string }> };
        };
      }
    ).book;
    const archive = internalBook.archive;
    expect(archive && typeof archive.getText === 'function').toBe(true);
    const originalGetText = archive!.getText!.bind(archive);
    vi.spyOn(archive!, 'getText').mockImplementation((url: string, encoding?: string) => {
      if (url.endsWith('unmanifested.css') && !sawUnmanifestedCssRead) {
        sawUnmanifestedCssRead = true;
        return new Promise<string>((resolve) => {
          releaseUnmanifestedCss = () => resolve('');
        });
      }
      return originalGetText(url, encoding);
    });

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
      expect(sawUnmanifestedCssRead).toBe(true);
    });

    const activeSection = internalBook.spine?.spineItems?.[0];
    expect(activeSection).toBeDefined();
    expect(activeSection?.output ?? '').toBe('');

    session.destroy();
    releaseUnmanifestedCss?.();

    await expect(openPromise).resolves.toBeUndefined();
    expect(activeSection?.output ?? '').toBe('');
    expect(viewport.querySelector('iframe')).toBeNull();
  });

  it('settles open, display, and page-step relocation waits immediately when destroy() clears queues or pauses animation frames', async () => {
    // 1. Teardown during open() while awaiting queued relocation with paused RAF and cleared rendition.q.
    const openViewport = createMountedViewport();
    const openSession = new ReaderSession(cloneArrayBuffer(sampleEpubBytes));
    const realRaf = globalThis.requestAnimationFrame;
    let pausedOpenRafCount = 0;

    const rafSpy = vi
      .spyOn(globalThis, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        if (openViewport.querySelector('iframe')) {
          pausedOpenRafCount += 1;
          return pausedOpenRafCount;
        }
        return realRaf(cb);
      });

    const openPromise = openSession.open(
      openViewport,
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    await vi.waitFor(() => {
      expect(pausedOpenRafCount).toBeGreaterThan(0);
    });

    const internalOpenRendition = (
      openSession as unknown as {
        rendition?: { q?: { clear?: () => void } } | null;
      }
    ).rendition;
    internalOpenRendition?.q?.clear?.();
    openSession.destroy();

    await expect(openPromise).resolves.toBeUndefined();
    rafSpy.mockRestore();

    // 2. Teardown during next() and displayCfi() when RAF is paused and rendition.q is cleared.
    const navEvents: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
    const navViewport = createMountedViewport();
    const navSession = new ReaderSession(cloneArrayBuffer(sampleEpubBytes));

    await navSession.open(
      navViewport,
      null,
      null,
      null,
      defaultAppearance,
      (loc, origin) => navEvents.push({ location: loc, origin }),
      vi.fn(),
    );
    const openedEvent = await waitForRelocated(navEvents, 0);

    let pausedNavRafCount = 0;
    const navRafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(() => {
      pausedNavRafCount += 1;
      return pausedNavRafCount;
    });

    try {
      const nextPromise = navSession.next();
      const displayCfiPromise = navSession.displayCfi(openedEvent.location.cfi);
      const displayHrefPromise = navSession.display('text/chapter2.xhtml');

      await Promise.resolve();
      const internalNavRendition = (
        navSession as unknown as {
          rendition?: { q?: { clear?: () => void } } | null;
        }
      ).rendition;
      internalNavRendition?.q?.clear?.();
      navSession.destroy();

      const [nextResult, cfiResult, hrefResult] = await Promise.all([
        nextPromise,
        displayCfiPromise,
        displayHrefPromise,
      ]);
      expect(nextResult).toBeUndefined();
      expect(cfiResult).toBe(false);
      expect(hrefResult).toBeUndefined();
    } finally {
      navRafSpy.mockRestore();
    }
  });

  it('settles sequential cross-chapter and mid-chapter next() relocations with navigation origin before resolving', async () => {
    const events: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
    const viewport = createMountedViewport();
    const session = new ReaderSession(cloneArrayBuffer(sampleEpubBytes));

    await session.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      (loc, origin) => events.push({ location: loc, origin }),
      vi.fn(),
    );
    const initial = await waitForRelocated(events, 0);
    expect(initial.location.spineIndex).toBe(0);

    // Step across Chapter 1 -> Chapter 2 and two columns into Chapter 2 without extra post-next() polling.
    const totalSteps = initial.location.pageCount + 2;
    for (let step = 0; step < totalSteps; step += 1) {
      const countBefore = events.length;
      await session.next();
      const container = viewport.querySelector<HTMLElement>('.epub-container')!;
      container.dispatchEvent(new Event('scroll'));
      expect(events.length).toBeGreaterThan(countBefore);
      const latest = events.at(-1)!;
      expect(latest.origin).toBe('navigation');
      expect(latest.location.pageIndex).toBe(Math.round(container.scrollLeft / VIEWPORT_WIDTH));
    }

    const immediateSaved = events.at(-1)!.location;
    const savedScrollLeft = viewport.querySelector<HTMLElement>('.epub-container')!.scrollLeft;
    expect(immediateSaved.spineIndex).toBe(1);
    expect(immediateSaved.pageIndex).toBe(2);
    expect(savedScrollLeft).toBe(2 * VIEWPORT_WIDTH);
    session.destroy();

    const reopenEvents: Array<{ location: ReaderLocation; origin: ReaderLocationOrigin }> = [];
    const reopenViewport = createMountedViewport();
    const reopened = new ReaderSession(cloneArrayBuffer(sampleEpubBytes));
    await reopened.open(
      reopenViewport,
      immediateSaved.cfi,
      immediateSaved.xpath,
      immediateSaved.percentage,
      defaultAppearance,
      (loc, origin) => reopenEvents.push({ location: loc, origin }),
      vi.fn(),
    );
    const restored = reopenEvents.at(-1)!;
    const reopenContainer = reopenViewport.querySelector<HTMLElement>('.epub-container')!;
    expect(restored.origin).toBe('restore');
    expect(restored.location.spineIndex).toBe(1);
    expect(restored.location.pageIndex).toBe(2);
    expect(reopenContainer.scrollLeft).toBe(savedScrollLeft);
    reopened.destroy();
  });
});
