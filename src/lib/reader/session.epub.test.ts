// @vitest-environment jsdom

import type { Contents, Location } from 'epubjs';
import { Capacitor } from '@capacitor/core';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calculateVirtualWindow } from '../components/library-virtualization';
import {
  acceptRemoteProgress,
  getPendingSync,
  getPreferences,
  getReadingState,
  reconcileBooks,
  saveLocalProgress,
  saveRemoteProgress,
  setPreference,
  type BookRecord,
} from '../database/database';
import { addAnnotation } from './annotations';
import { SUPPORTED_LOCALES, setLocalePreference, t } from '../i18n/index.svelte';
import { cssColorToHex, skeletonThemes, themeTokens } from '../themes/themes';
import { defaultAppearance, type Appearance } from './appearance';
import { contrastRatio, parseCssColor } from './color-contrast';
import { getCachedReaderFontCss, warmReaderFontAssets } from './fonts';
import {
  parseLocationHistory,
  parseReturnStack,
  returnStackPreferenceKey,
  toggleBookmark,
} from './bookmarks';
import {
  TOC_OVERSCAN_ROWS,
  getRenderedTocIndices,
  indexToc,
  resolveActiveTocIndex,
  sectionLabelForHref,
  tocRowHeightFor,
} from './toc';

const appStateListeners = vi.hoisted(() => [] as Array<(state: { isActive: boolean }) => void>);
const createBookMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => unknown>());

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (event: string, listener: (state: { isActive: boolean }) => void) => {
      if (event === 'appStateChange') appStateListeners.push(listener);
      return { remove: async () => undefined };
    }),
    exitApp: vi.fn(async () => undefined),
  },
}));
vi.mock('epubjs', async (importOriginal) => ({
  ...(await importOriginal()),
  default: (...args: unknown[]) => createBookMock(...args),
}));

import epub, { EpubCFI } from 'epubjs';
import Reader from '../components/Reader.svelte';
import ReaderImageViewer from '../components/ReaderImageViewer.svelte';
import { loadThemeCssVariables } from '../themes/fixtures/theme-css';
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
  resolveReaderHardwareAction,
  resolveReaderKeyboardAction,
  resolveReaderSwipeAction,
  resolveReaderTapZone,
  sanitizeEpubDocument,
  syncDocumentWritingMode,
  type ReaderSelection,
} from './session';

const PASSAGE_BLOCK_SELECTOR = 'p, li, blockquote, pre, h1, h2, h3, h4, h5, h6, dt, dd, figcaption';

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
    | 'rendered'
    | 'resized'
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

function location(cfi: string, href = 'chapter.xhtml', index = 0, page = 2): Location {
  return {
    start: {
      cfi,
      href,
      index,
      percentage: 0.2,
      displayed: { page, total: 10 },
    },
  } as Location;
}

describe('ReaderSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetMockEpubHarness();
    appStateListeners.length = 0;
    const values = new Map<string, string>();
    const storage: Storage = {
      get length() {
        return values.size;
      },
      clear: () => values.clear(),
      getItem: (key) => values.get(key) ?? null,
      key: (index) => [...values.keys()][index] ?? null,
      removeItem: (key) => values.delete(key),
      setItem: (key, value) => values.set(key, value),
    };
    Object.defineProperty(window, 'localStorage', { value: storage, configurable: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    document.documentElement.removeAttribute('style');
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.removeAttribute('data-mode');
    vi.unstubAllGlobals();
  });

  it('rejects startup when the final EPUB display aborts before showing a page', async () => {
    const abort = new Error('EPUB view destroyed before display completed.');
    abort.name = 'TurnleafViewDisplayAborted';
    mockRendition.display.mockRejectedValue(abort);
    const session = new ReaderSession('book.epub');
    await expect(
      session.open(
        document.createElement('div'),
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      ),
    ).rejects.toThrow('EPUB startup display did not complete.');
  });

  it('cleans up offscreen links and selection when live contents are destroyed', async () => {
    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const firstFrame = document.createElement('iframe');
    const detachedFrame = document.createElement('iframe');
    container.append(firstFrame, detachedFrame);
    viewport.append(container);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    vi.spyOn(firstFrame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 900, 400));
    vi.spyOn(detachedFrame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 900, 400));

    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];

    const firstDoc = document.implementation.createHTMLDocument('first');
    const offscreenLink = firstDoc.createElement('a');
    offscreenLink.setAttribute('href', '#note');
    offscreenLink.textContent = 'Offscreen note';
    vi.spyOn(offscreenLink, 'getClientRects').mockReturnValue([
      new DOMRect(640, 20, 80, 18),
    ] as unknown as DOMRectList);
    firstDoc.body.append(offscreenLink);

    const firstRemoveRanges = vi.fn();
    const originalDestroy = vi.fn();
    const removeListener = vi.spyOn(firstDoc, 'removeEventListener');
    const firstContents = {
      window: {
        frameElement: firstFrame,
        getSelection: () => ({ removeAllRanges: firstRemoveRanges }),
      },
      document: firstDoc,
      sectionIndex: 0,
      destroy: originalDestroy,
      on: vi.fn(),
    };
    await prepareContents(firstContents);
    expect(offscreenLink.getAttribute('tabindex')).toBe('-1');
    expect(firstContents.destroy).not.toBe(originalDestroy);

    // Calling contents.destroy() (as IframeView.destroy does in DefaultViewManager.clear) cleans up immediately.
    firstContents.destroy();
    expect(originalDestroy).toHaveBeenCalledOnce();
    expect(firstContents.destroy).toBe(originalDestroy);
    expect(offscreenLink.getAttribute('tabindex')).toBeNull();
    expect(offscreenLink.hasAttribute('data-turnleaf-tabindex')).toBe(false);
    expect(removeListener).toHaveBeenCalledWith('load', expect.any(Function), true);

    session.clearTextSelection();
    expect(firstRemoveRanges).not.toHaveBeenCalled();

    session.destroy();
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

  it('counts section words from sanitized content and unloads the temporary section', async () => {
    const rawChapter = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Ignored title words</title></head><body><form><p>Removed form text</p></form><p>One two three, four.</p><p>Five</p></body></html>',
      'application/xhtml+xml',
    );
    const unload = vi.fn();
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
        unload();
        section.document = undefined;
        section.contents = undefined;
      },
    };
    mockBook.spine.sections = [section as unknown as MockSpineSection];
    const session = new ReaderSession('book.epub');

    try {
      expect(await session.countSectionWords(0)).toBe(5);
      expect(unload).toHaveBeenCalled();
      expect(await session.countSectionWords(7)).toBeNull();
      const aborted = new AbortController();
      aborted.abort();
      expect(await session.countSectionWords(0, aborted.signal)).toBeNull();
    } finally {
      session.destroy();
    }
  });

  it('serializes section word counts with spine searches that load temporary sections', async () => {
    const rawChapter = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Needle one two three four.</p></body></html>',
      'application/xhtml+xml',
    );
    let releaseLoad!: () => void;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    let loads = 0;
    let activeLoads = 0;
    let maxActiveLoads = 0;
    const unload = vi.fn();
    const section = {
      href: 'first.xhtml',
      index: 0,
      document: undefined as Document | undefined,
      contents: undefined as Element | undefined,
      hooks: mockBook.spine.hooks,
      async load() {
        loads += 1;
        activeLoads += 1;
        maxActiveLoads = Math.max(maxActiveLoads, activeLoads);
        section.document = rawChapter;
        section.contents = rawChapter.documentElement;
        try {
          await mockBook.spine.hooks.content.trigger(rawChapter, section);
          await loadGate;
          return section.contents;
        } finally {
          activeLoads -= 1;
        }
      },
      cfiFromRange: () => 'epubcfi(/6/2!/4/2/1:0)',
      unload() {
        unload();
        section.document = undefined;
        section.contents = undefined;
      },
    };
    mockBook.spine.sections = [section as unknown as MockSpineSection];
    const session = new ReaderSession('book.epub');

    try {
      const search = session.streamSearch('Needle');
      const count = session.countSectionWords(0);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const concurrentLoads = maxActiveLoads;
      releaseLoad();
      const [results, words] = await Promise.all([search, count]);

      expect(concurrentLoads).toBe(1);
      expect(loads).toBe(2);
      expect(results.results).toHaveLength(1);
      expect(words).toBe(5);
      expect(unload).toHaveBeenCalledTimes(2);
    } finally {
      releaseLoad();
      session.destroy();
    }
  });

  it('releases the spine chain when an aborted count load never settles', async () => {
    const rawChapter = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>One two three four five.</p></body></html>',
      'application/xhtml+xml',
    );
    let loads = 0;
    const section = {
      href: 'first.xhtml',
      index: 0,
      document: undefined as Document | undefined,
      contents: undefined as Element | undefined,
      hooks: mockBook.spine.hooks,
      load() {
        loads += 1;
        if (loads === 1) {
          // epub.js archive loads can pend forever when the decompress/parse
          // step fails (its deferred has no rejection path). The counting
          // scan must not wedge the shared spine chain on such a load.
          return new Promise<Element>(() => undefined);
        }
        section.document = rawChapter;
        section.contents = rawChapter.documentElement;
        return mockBook.spine.hooks.content
          .trigger(rawChapter, section)
          .then(() => section.contents!);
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
      const aborted = new AbortController();
      const pending = session.countSectionWords(0, aborted.signal);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(loads).toBe(1);
      aborted.abort();
      await expect(pending).resolves.toBeNull();

      // The chain was released: a later scan still runs to completion.
      expect(await session.countSectionWords(0)).toBe(5);
      expect(loads).toBe(2);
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

  it('applies current reader CSS at serialization without changing passage anchors', async () => {
    const chapter = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p id="epubjs-inserted-css-turnleaf">Original passage</p></body></html>',
      'application/xhtml+xml',
    );
    const section = {
      href: 'first.xhtml',
      index: 0,
      document: chapter,
      contents: chapter.documentElement,
      hooks: mockBook.spine.hooks,
      async load() {
        await mockBook.spine.hooks.content.trigger(chapter, section);
        return chapter.documentElement;
      },
      render: async () => '',
    };
    mockBook.spine.sections = [section];
    Object.defineProperty(mockBook.spine, 'spineItems', { value: [section], configurable: true });
    const session = new ReaderSession('book.epub');

    try {
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );
      expect(session.spineHrefs()).toEqual(['first.xhtml']);
      expect(chapter.querySelector('head style')).toBeNull();
      const initial = await section.render();
      expect(initial).toContain(`font-size: ${defaultAppearance.fontSize}px !important;`);
      expect(chapter.querySelector('body p')?.textContent).toBe('Original passage');

      const nextSize = defaultAppearance.fontSize + 6;
      session.applyAppearance({ ...defaultAppearance, fontSize: nextSize });
      const updated = await section.render();
      expect(updated).toContain(`font-size: ${nextSize}px !important;`);
      expect(chapter.querySelectorAll('head style#epubjs-inserted-css-turnleaf')).toHaveLength(1);
      expect(chapter.querySelector('body p')?.textContent).toBe('Original passage');
    } finally {
      session.destroy();
      Reflect.deleteProperty(mockBook.spine, 'spineItems');
    }
  });

  it('reuses the validated section and sanitizes once when displaying a saved CFI', async () => {
    const rawXhtml =
      '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><script>window.__xss = 1</script><p id="saved-target" onclick="evil()">Original passage</p></body></html>';
    const savedCfi = 'epubcfi(/6/2[first]!/4/2[saved-target]/1:0)';
    let uncachedSectionLoads = 0;
    const unloadSpy = vi.fn(() => {
      section.document = undefined;
      section.contents = undefined;
    });
    const section = {
      href: 'first.xhtml',
      url: 'first.xhtml',
      index: 0,
      document: undefined as Document | undefined,
      contents: undefined as Element | undefined,
      hooks: mockBook.spine.hooks,
      async load(request: (url: string) => Promise<Document>) {
        if (section.contents) return section.contents;
        uncachedSectionLoads += 1;
        const xml = await request(section.url);
        section.document = xml;
        section.contents = xml.documentElement;
        await mockBook.spine.hooks.content.trigger(xml, section);
        return section.contents;
      },
      render: async (_request?: (url: string) => Promise<Document>) => '',
      unload: unloadSpy,
    };
    mockBook.load.mockImplementation(async () =>
      new DOMParser().parseFromString(rawXhtml, 'application/xhtml+xml'),
    );
    mockBook.spine.sections = [section as unknown as MockSpineSection];
    Object.defineProperty(mockBook.spine, 'spineItems', { value: [section], configurable: true });
    const contentTriggerSpy = vi.spyOn(mockBook.spine.hooks.content, 'trigger');
    let serializedOutput = '';
    mockRendition.display.mockImplementation(async () => {
      serializedOutput = await section.render(
        mockBook.load as unknown as (url: string) => Promise<Document>,
      );
    });
    const epubRuntime = epub as unknown as { CFI?: typeof EpubCFI };
    const previousCfiClass = epubRuntime.CFI;
    epubRuntime.CFI = EpubCFI;
    const session = new ReaderSession('book.epub');

    try {
      const restored = await session.open(
        document.createElement('div'),
        savedCfi,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );

      expect(restored).toBe(true);
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(savedCfi);
      expect(uncachedSectionLoads).toBe(1);
      expect(mockBook.load).toHaveBeenCalledOnce();
      expect(contentTriggerSpy).toHaveBeenCalledOnce();
      expect(unloadSpy).not.toHaveBeenCalled();
      expect(serializedOutput).toContain(`font-size: ${defaultAppearance.fontSize}px !important;`);
      expect(serializedOutput).not.toContain('<script');
      expect(serializedOutput).not.toContain('onclick');
      expect(serializedOutput).toContain('Original passage');
    } finally {
      session.destroy();
      expect(unloadSpy).toHaveBeenCalled();
      expect(section.contents).toBeUndefined();
      expect(section.document).toBeUndefined();
      Reflect.deleteProperty(mockBook.spine, 'spineItems');
      if (previousCfiClass) epubRuntime.CFI = previousCfiClass;
      else delete epubRuntime.CFI;
    }
  });

  it('registers a non-passive EPUB iframe keydown listener so preventDefault works and removes it on destroy', async () => {
    const onKeyboardNavigation = vi.fn((event: KeyboardEvent) => {
      if (event.key === 'ArrowDown' || event.key === 'PageDown') {
        event.preventDefault();
      }
    });
    const onContentFocusChange = vi.fn();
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
      undefined,
      onContentFocusChange,
    );

    expect(mockRendition.on).not.toHaveBeenCalledWith('keydown', expect.anything());
    const registerKeydown = mockRendition.hooks.content.register.mock.calls[1]?.[0] as
      ((contents: { document: Document }) => void) | undefined;
    expect(registerKeydown).toBeTypeOf('function');

    const iframe = document.createElement('iframe');
    document.body.append(iframe);
    const iframeDoc = iframe.contentDocument!;
    const addListenerSpy = vi.spyOn(iframeDoc, 'addEventListener');
    const removeListenerSpy = vi.spyOn(iframeDoc, 'removeEventListener');

    registerKeydown!({ document: iframeDoc });
    expect(addListenerSpy).toHaveBeenCalledWith('keydown', onKeyboardNavigation, {
      passive: false,
    });
    expect(addListenerSpy).toHaveBeenCalledWith('focusin', onContentFocusChange);
    expect(addListenerSpy).toHaveBeenCalledWith('focusout', onContentFocusChange);

    iframeDoc.body.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(onContentFocusChange).toHaveBeenCalledOnce();

    const arrowDown = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
      cancelable: true,
      view: iframe.contentWindow,
    });
    iframeDoc.body.dispatchEvent(arrowDown);
    expect(onKeyboardNavigation).toHaveBeenCalledOnce();
    expect(arrowDown.defaultPrevented).toBe(true);

    session.destroy();
    expect(removeListenerSpy).toHaveBeenCalledWith('keydown', onKeyboardNavigation);
    expect(removeListenerSpy).toHaveBeenCalledWith('focusin', onContentFocusChange);
    expect(removeListenerSpy).toHaveBeenCalledWith('focusout', onContentFocusChange);
    expect(mockBook.destroy).toHaveBeenCalledOnce();

    onKeyboardNavigation.mockClear();
    const afterDestroy = new KeyboardEvent('keydown', {
      key: 'PageDown',
      bubbles: true,
      cancelable: true,
      view: iframe.contentWindow,
    });
    iframeDoc.body.dispatchEvent(afterDestroy);
    expect(onKeyboardNavigation).not.toHaveBeenCalled();
    iframe.remove();
  });

  it('ignores Shift+Arrow selection keys and open panels while mapping Up/Down/Shift+Space and clearing selection on Escape', () => {
    expect(resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowRight' }))).toBe(
      'next',
    );
    expect(resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowDown' }))).toBe(
      'next',
    );
    expect(resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))).toBe(
      'previous',
    );
    expect(resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowUp' }))).toBe(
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
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowUp', shiftKey: true })),
    ).toBeNull();
    expect(
      resolveReaderKeyboardAction(
        new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true }),
      ),
    ).toBeNull();
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: ' ', shiftKey: true })),
    ).toBe('previous');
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

    const container = document.createElement('div');
    const frame = document.createElement('iframe');
    container.append(frame);
    document.body.append(container);
    const link = frame.contentDocument!.createElement('a');
    link.href = '#note-1';
    frame.contentDocument!.body.append(link);
    link.focus();
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'PageDown' }), { container }),
    ).toBeNull();
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'PageUp' }), { container }),
    ).toBeNull();
    container.remove();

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
    const activeLink = document.createElement('a');
    activeLink.setAttribute('href', '#note');
    click({ target: activeLink, clientX: 250 }, contents);
    const activeArea = document.createElement('area');
    activeArea.setAttribute('href', '#map-zone');
    click({ target: activeArea, clientX: 250 }, contents);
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

    // Stripped external <a> without href passes clicks through to tap zones.
    click({ target: document.createElement('a'), clientX: 250 }, contents);
    click({ target: document.createElement('p'), clientX: 250 }, contents);
    expect(onTap.mock.calls).toEqual([['next'], ['next']]);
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
    selection.removeAllRanges();
    selection.addRange(range);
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

  it('bounds visible passage discovery to the active viewport without selector queries across nested, multi-column, and XHTML chapters', async () => {
    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const frame = document.createElement('iframe');
    container.append(frame);
    viewport.append(container);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(-3000, 0, 9000, 400));

    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const relocated = getRenditionListener('relocated');

    const doc = document.implementation.createHTMLDocument('large-chapter');
    const section = doc.createElement('section');
    doc.body.append(section);

    let clientRectCalls = 0;
    const mockBlockGeometry = (
      element: Element,
      bounding: DOMRect,
      clientRects: DOMRect[] = [bounding],
    ) => {
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(bounding);
      vi.spyOn(element, 'getClientRects').mockImplementation(() => {
        clientRectCalls += 1;
        return clientRects as unknown as DOMRectList;
      });
    };

    // 120 paragraphs across columns 0..29 (4 per 300px column); active viewport is column 10 (x: 3000..3300).
    for (let index = 0; index < 120; index += 1) {
      const col = Math.floor(index / 4);
      const row = index % 4;
      const x = col * 300 + 20;
      const y = row * 80 + 20;

      if (index === 40) {
        // Multi-column paragraph starting on previous page (col 9) and ending on active page (col 10)
        const splitP = doc.createElement('p');
        splitP.textContent = 'Split multi-column passage';
        mockBlockGeometry(splitP, new DOMRect(2720, 20, 560, 360), [
          new DOMRect(2720, 320, 260, 60),
          new DOMRect(3020, 20, 260, 40),
        ]);
        section.append(splitP);
        continue;
      }

      if (index === 41) {
        // Nested blockquote > p + leaf blockquote inside a zero-area display:contents wrapper
        const zeroAreaWrapper = doc.createElement('div');
        vi.spyOn(zeroAreaWrapper, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 0, 0));
        const quote = doc.createElement('blockquote');
        vi.spyOn(quote, 'getBoundingClientRect').mockReturnValue(new DOMRect(3020, 80, 260, 110));
        const nestedP = doc.createElement('p');
        nestedP.textContent = 'Nested quote paragraph';
        mockBlockGeometry(nestedP, new DOMRect(3024, 84, 250, 40));
        quote.append(nestedP);

        const leafQuote = doc.createElement('blockquote');
        leafQuote.innerHTML = '<em>Leaf blockquote text</em>';
        mockBlockGeometry(leafQuote, new DOMRect(3024, 134, 250, 40));

        const hiddenP = doc.createElement('p');
        hiddenP.textContent = 'Hidden display-none passage';
        mockBlockGeometry(hiddenP, new DOMRect(0, 0, 0, 0), []);

        zeroAreaWrapper.append(quote, leafQuote, hiddenP);
        section.append(zeroAreaWrapper);
        continue;
      }

      if (index === 42) {
        // Nested list where outer <li> contains inner <ul><li>
        const list = doc.createElement('ul');
        vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(3020, 190, 260, 70));
        const outerLi = doc.createElement('li');
        outerLi.textContent = 'Outer list heading ';
        vi.spyOn(outerLi, 'getBoundingClientRect').mockReturnValue(new DOMRect(3020, 190, 260, 70));
        const innerUl = doc.createElement('ul');
        const innerLi = doc.createElement('li');
        innerLi.textContent = 'Nested list leaf item';
        mockBlockGeometry(innerLi, new DOMRect(3040, 215, 240, 35));
        innerUl.append(innerLi);
        outerLi.append(innerUl);
        list.append(outerLi);
        section.append(list);
        continue;
      }

      if (index === 44) {
        // Floated figure in column 11 whose caption floats back into active column 10 within 1-page margin
        const figure = doc.createElement('figure');
        vi.spyOn(figure, 'getBoundingClientRect').mockReturnValue(new DOMRect(3250, 280, 320, 60));
        const caption = doc.createElement('figcaption');
        caption.textContent = 'Floated figure caption';
        mockBlockGeometry(caption, new DOMRect(3250, 280, 200, 40));
        figure.append(caption);
        section.append(figure);
        continue;
      }

      const p = doc.createElement('p');
      p.textContent = `Paragraph ${index}`;
      mockBlockGeometry(p, new DOMRect(x, y, 260, 50));
      section.append(p);
    }

    vi.spyOn(section, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 9000, 400));

    await prepareContents({
      window: { frameElement: frame },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: (range: Range) => `cfi:${range.toString().trim()}`,
    });
    relocated({
      start: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        displayed: { page: 11, total: 30 },
      },
    });

    const docQsaSpy = vi.spyOn(doc, 'querySelectorAll');
    const bodyQsaSpy = vi.spyOn(doc.body, 'querySelectorAll');
    const elementQsSpy = vi.spyOn(
      doc.defaultView?.Element.prototype ?? Element.prototype,
      'querySelector',
    );
    clientRectCalls = 0;

    expect(session.getVisiblePassages()).toEqual([
      { cfi: 'cfi:Split multi-column passage', text: 'Split multi-column passage' },
      { cfi: 'cfi:Nested quote paragraph', text: 'Nested quote paragraph' },
      { cfi: 'cfi:Leaf blockquote text', text: 'Leaf blockquote text' },
      { cfi: 'cfi:Nested list leaf item', text: 'Nested list leaf item' },
      { cfi: 'cfi:Paragraph 43', text: 'Paragraph 43' },
      { cfi: 'cfi:Floated figure caption', text: 'Floated figure caption' },
    ]);
    expect(docQsaSpy).not.toHaveBeenCalled();
    expect(bodyQsaSpy).not.toHaveBeenCalled();
    expect(elementQsSpy).not.toHaveBeenCalledWith(PASSAGE_BLOCK_SELECTOR);
    expect(clientRectCalls).toBe(7);

    elementQsSpy.mockRestore();

    // Verify XHTML namespace tags (application/xhtml+xml) work identically without selector queries.
    const xhtmlDoc = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><dl><dt>Term</dt><dd><p>XHTML definition</p></dd></dl><pre>Code sample</pre></body></html>',
      'application/xhtml+xml',
    );
    const dt = xhtmlDoc.getElementsByTagName('dt')[0]!;
    const ddP = xhtmlDoc.getElementsByTagName('p')[0]!;
    const pre = xhtmlDoc.getElementsByTagName('pre')[0]!;
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    mockBlockGeometry(dt, new DOMRect(20, 20, 240, 30));
    mockBlockGeometry(ddP, new DOMRect(20, 60, 240, 40));
    mockBlockGeometry(pre, new DOMRect(340, 20, 240, 60));

    mockRendition.getContents.mockReturnValue([
      {
        window: { frameElement: frame },
        document: xhtmlDoc,
        sectionIndex: 0,
        cfiFromRange: (range: Range) => `cfi:${range.toString().trim()}`,
      } as unknown as Contents,
    ]);
    const xhtmlQsSpy = vi.spyOn(Element.prototype, 'querySelector');
    expect(session.getVisiblePassages()).toEqual([
      { cfi: 'cfi:Term', text: 'Term' },
      { cfi: 'cfi:XHTML definition', text: 'XHTML definition' },
    ]);
    expect(xhtmlQsSpy).not.toHaveBeenCalledWith(PASSAGE_BLOCK_SELECTOR);
    xhtmlQsSpy.mockRestore();

    session.destroy();
  });

  it('includes visible grid items after offscreen DOM siblings', async () => {
    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const frame = document.createElement('iframe');
    container.append(frame);
    viewport.append(container);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));

    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const relocated = getRenditionListener('relocated');
    const doc = document.implementation.createHTMLDocument('reordered-grid');
    const grid = doc.createElement('div');
    // Grid order can place a later DOM sibling in the active viewport.
    grid.style.display = 'grid';
    let clientRectCalls = 0;

    for (let index = 0; index < 40; index += 1) {
      const block = doc.createElement('p');
      block.textContent = `Grid passage ${index}`;
      block.style.order = String(index === 5 ? -1 : index);
      const rect =
        index === 0 || index === 5
          ? new DOMRect(20, 40, 240, 30)
          : new DOMRect(index === 39 ? 6000 : 600, 40, 240, 30);
      vi.spyOn(block, 'getBoundingClientRect').mockReturnValue(rect);
      vi.spyOn(block, 'getClientRects').mockImplementation(() => {
        clientRectCalls += 1;
        return [rect] as unknown as DOMRectList;
      });
      grid.append(block);
    }
    doc.body.append(grid);

    await prepareContents({
      window: { frameElement: frame },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: (range: Range) => `cfi:${range.toString().trim()}`,
    });
    relocated({
      start: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        displayed: { page: 1, total: 1 },
      },
    });

    const qsaSpy = vi.spyOn(doc.body, 'querySelectorAll');
    const qsSpy = vi.spyOn(
      doc.defaultView?.Element.prototype ?? Element.prototype,
      'querySelector',
    );
    expect(session.getVisiblePassages()).toEqual([
      { cfi: 'cfi:Grid passage 0', text: 'Grid passage 0' },
      { cfi: 'cfi:Grid passage 5', text: 'Grid passage 5' },
    ]);
    expect(clientRectCalls).toBe(2);
    expect(qsaSpy).not.toHaveBeenCalled();
    expect(qsSpy).not.toHaveBeenCalledWith(PASSAGE_BLOCK_SELECTOR);
    qsaSpy.mockRestore();
    qsSpy.mockRestore();

    session.destroy();
  });

  it('collects visible passages in RTL, vertical, and fallback layouts without selector queries', async () => {
    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const frame = document.createElement('iframe');
    container.append(frame);
    viewport.append(container);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));

    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
    const relocated = getRenditionListener('relocated');

    const runLayoutScenario = (
      mode: 'rtl' | 'vertical-rl' | 'vertical-lr' | 'vertical-scroll' | 'jsdom-zero-bbox',
    ) => {
      const doc = document.implementation.createHTMLDocument(mode);
      let clientRectCalls = 0;

      if (mode === 'rtl') {
        // 80 paragraphs across 20 RTL columns (col 0 at x=5700..6000, col 19 at x=0..300); active col 8 at x=3300..3600
        vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(-3300, 0, 6000, 400));
      } else if (mode === 'vertical-rl') {
        // 80 vertical columns progressing right-to-left (width 50px each, x=3950 down to 0); active window x=1800..2100
        vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(-1800, 0, 4000, 400));
      } else if (mode === 'vertical-lr') {
        // 80 vertical columns progressing left-to-right (width 50px each, x=0..3950); active window x=1800..2100
        vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(-1800, 0, 4000, 400));
      } else if (mode === 'vertical-scroll') {
        // 80 paragraphs stacked vertically (height 100px each, y=0..7900); active window y=2000..2400
        vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -2000, 300, 8000));
      } else {
        vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
      }

      const expected: ReaderSelection[] = [];
      for (let index = 0; index < 80; index += 1) {
        const block = doc.createElement(index % 10 === 0 ? 'h2' : 'p');
        const label = `${mode} block ${index}`;
        block.textContent = label;

        let rect: DOMRect;
        if (mode === 'rtl') {
          const col = Math.floor(index / 4);
          const row = index % 4;
          const x = (19 - col) * 300 + 20;
          rect = new DOMRect(x, row * 80 + 20, 260, 50);
          if (col === 8) expected.push({ cfi: `cfi:${label}`, text: label });
        } else if (mode === 'vertical-rl') {
          const x = (79 - index) * 50 + 5;
          rect = new DOMRect(x, 20, 40, 360);
          if (x + 40 > 1800.5 && x < 2099.5) expected.push({ cfi: `cfi:${label}`, text: label });
        } else if (mode === 'vertical-lr') {
          const x = index * 50 + 5;
          rect = new DOMRect(x, 20, 40, 360);
          if (x + 40 > 1800.5 && x < 2099.5) expected.push({ cfi: `cfi:${label}`, text: label });
        } else if (mode === 'vertical-scroll') {
          const y = index * 100 + 10;
          rect = new DOMRect(20, y, 260, 80);
          if (y + 80 > 2000.5 && y < 2399.5) expected.push({ cfi: `cfi:${label}`, text: label });
        } else {
          // Unmocked 0x0 getBoundingClientRect with mocked getClientRects
          const visible = index === 52 || index === 53;
          rect = visible ? new DOMRect(20, 40, 240, 40) : new DOMRect(600, 40, 240, 40);
          if (visible) expected.push({ cfi: `cfi:${label}`, text: label });
        }

        if (mode !== 'jsdom-zero-bbox') {
          vi.spyOn(block, 'getBoundingClientRect').mockReturnValue(rect);
        }
        vi.spyOn(block, 'getClientRects').mockImplementation(() => {
          clientRectCalls += 1;
          return [rect] as unknown as DOMRectList;
        });
        doc.body.append(block);
      }

      mockRendition.getContents.mockReturnValue([
        {
          window: { frameElement: frame },
          document: doc,
          sectionIndex: 0,
          cfiFromRange: (range: Range) => `cfi:${range.toString().trim()}`,
        } as unknown as Contents,
      ]);
      relocated({
        start: {
          href: 'first.xhtml',
          index: 0,
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          displayed: { page: 5, total: 20 },
        },
      });

      const qsSpy = vi.spyOn(Element.prototype, 'querySelector');
      const qsaSpy = vi.spyOn(doc.body, 'querySelectorAll');
      const actual = session.getVisiblePassages();
      expect(actual).toEqual(expected);
      expect(qsSpy).not.toHaveBeenCalledWith(PASSAGE_BLOCK_SELECTOR);
      expect(qsaSpy).not.toHaveBeenCalled();
      if (mode !== 'jsdom-zero-bbox') {
        expect(clientRectCalls).toBe(expected.length);
      }
      qsSpy.mockRestore();
    };

    runLayoutScenario('rtl');
    runLayoutScenario('vertical-rl');
    runLayoutScenario('vertical-lr');
    runLayoutScenario('vertical-scroll');
    runLayoutScenario('jsdom-zero-bbox');

    // Fallback when metrics === null (viewport width 0) uses pageRange.intersectsNode without querySelector
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 0, 0));
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 0, 0));
    const fallbackDoc = document.implementation.createHTMLDocument('fallback');
    fallbackDoc.body.innerHTML =
      '<blockquote><p>First fallback block</p><p>Second fallback block</p></blockquote>';
    const secondP = fallbackDoc.body.firstElementChild!.firstElementChild!.nextElementSibling!;
    mockRendition.getContents.mockReturnValue([
      {
        window: { frameElement: frame },
        document: fallbackDoc,
        sectionIndex: 0,
        range: () => {
          const r = fallbackDoc.createRange();
          r.selectNodeContents(secondP);
          return r;
        },
        cfiFromRange: (range: Range) => `cfi:${range.toString().trim()}`,
      } as unknown as Contents,
    ]);
    relocated({
      start: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/4/1:0)',
        displayed: { page: 2, total: 2 },
      },
      end: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/4/1:21)',
        displayed: { page: 2, total: 2 },
      },
    });
    const fallbackQsSpy = vi.spyOn(Element.prototype, 'querySelector');
    const fallbackQsaSpy = vi.spyOn(fallbackDoc.body, 'querySelectorAll');
    expect(session.getVisiblePassages()).toEqual([
      { cfi: 'cfi:Second fallback block', text: 'Second fallback block' },
    ]);
    expect(fallbackQsSpy).not.toHaveBeenCalledWith(PASSAGE_BLOCK_SELECTOR);
    expect(fallbackQsaSpy).not.toHaveBeenCalled();
    fallbackQsSpy.mockRestore();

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

  it('reports passedAnchors across multi-anchor pages, visible end-range headings, CFI step IDs, front matter, and split continuations', async () => {
    mockBook.spine.sections = [
      { href: 'Text/cover.xhtml', index: 0 },
      { href: 'Text/omnibus.xhtml', index: 1 },
      { href: 'Text/omnibus_split_001.xhtml', index: 2 },
    ];
    mockBook.packaging = { navPath: 'Text/nav.xhtml', ncxPath: false };
    mockBook.navigation.toc = [
      {
        label: 'Part One',
        href: 'omnibus.xhtml#part-1',
        subitems: [
          { label: 'Chapter One', href: 'omnibus.xhtml#ch-1' },
          { label: 'Chapter Two', href: 'omnibus.xhtml#ch-2' },
        ],
      },
    ];

    const onLocation = vi.fn();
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

    await session.open(viewport, null, null, null, defaultAppearance, onLocation, vi.fn());
    expect(session.spineHrefs()).toEqual([
      'Text/cover.xhtml',
      'Text/omnibus.xhtml',
      'Text/omnibus_split_001.xhtml',
    ]);

    const indexed = indexToc(session.tableOfContents());
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const relocated = getRenditionListener('relocated');

    const doc = document.implementation.createHTMLDocument('omnibus');
    doc.body.innerHTML = [
      '<p id="front-epigraph">Front-matter epigraph before any heading</p>',
      '<p id="page-lead">Lead-in line above first heading</p>',
      '<h1 id="part-1">Part One</h1>',
      '<p id="p-part">Opening paragraph</p>',
      '<h2 id="ch-1">Chapter One</h2>',
      '<p id="p-ch1">Chapter one body</p>',
      '<h2 id="ch-2">Chapter Two</h2>',
      '<p id="p-ch2">Chapter two body</p>',
    ].join('');

    const ch1Heading = doc.getElementById('ch-1')!;
    const ch2Heading = doc.getElementById('ch-2')!;
    const partHeading = doc.getElementById('part-1')!;
    vi.spyOn(partHeading, 'getClientRects').mockReturnValue([
      new DOMRect(20, 60, 240, 32),
    ] as unknown as DOMRectList);
    // ch-1 and ch-2 start in later off-screen paginated columns (x > 300 viewport width)
    const ch1RectSpy = vi
      .spyOn(ch1Heading, 'getClientRects')
      .mockReturnValue([new DOMRect(340, 20, 240, 32)] as unknown as DOMRectList);
    const ch2RectSpy = vi
      .spyOn(ch2Heading, 'getClientRects')
      .mockReturnValue([new DOMRect(640, 180, 240, 32)] as unknown as DOMRectList);

    const rangeMap = new Map<string, Range>();
    const registerNodeStartRange = (cfi: string, id: string) => {
      const el = doc.getElementById(id)!;
      const range = doc.createRange();
      range.selectNodeContents(el);
      rangeMap.set(cfi, range);
    };
    registerNodeStartRange('cfi:epigraph', 'front-epigraph');
    registerNodeStartRange('cfi:lead', 'page-lead');
    registerNodeStartRange('cfi:p-part', 'p-part');
    registerNodeStartRange('cfi:p-ch1', 'p-ch1');
    registerNodeStartRange('cfi:p-ch2', 'p-ch2');

    await prepareContents({
      window: { frameElement: frame },
      document: doc,
      sectionIndex: 1,
      range: (cfi: string) => rangeMap.get(cfi) ?? null,
    });

    // 1. Front-matter section before omnibus.xhtml resolves to -1
    relocated({
      start: {
        href: 'Text/cover.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        displayed: { page: 1, total: 1 },
      },
    });
    const coverLoc = onLocation.mock.calls.at(-1)?.[0];
    expect(coverLoc.href).toBe('Text/cover.xhtml');
    expect(
      resolveActiveTocIndex(indexed, {
        href: coverLoc.href,
        spineIndex: coverLoc.spineIndex,
        passedAnchors: coverLoc.passedAnchors,
        spineHrefs: session.spineHrefs(),
      }),
    ).toBe(-1);

    // 2. Front-matter page inside omnibus.xhtml before #part-1 reports passedAnchors: [] -> -1
    relocated({
      start: {
        href: 'Text/omnibus.xhtml',
        index: 1,
        cfi: 'cfi:epigraph',
        displayed: { page: 1, total: 5 },
      },
      end: {
        href: 'Text/omnibus.xhtml',
        index: 1,
        cfi: 'cfi:lead',
        displayed: { page: 1, total: 5 },
      },
    });
    const preHeadingLoc = onLocation.mock.calls.at(-1)?.[0];
    expect(preHeadingLoc.href).toBe('Text/omnibus.xhtml');
    expect(preHeadingLoc.passedAnchors).toEqual([]);
    expect(
      resolveActiveTocIndex(indexed, {
        href: preHeadingLoc.href,
        spineIndex: preHeadingLoc.spineIndex,
        passedAnchors: preHeadingLoc.passedAnchors,
        spineHrefs: session.spineHrefs(),
      }),
    ).toBe(-1);

    // 3. start.cfi precedes #part-1 on the same page while end.cfi spans into #p-ch1 (with #ch-1 off-screen)
    relocated({
      start: {
        href: 'Text/omnibus.xhtml',
        index: 1,
        cfi: 'cfi:lead',
        displayed: { page: 2, total: 5 },
      },
      end: {
        href: 'Text/omnibus.xhtml',
        index: 1,
        cfi: 'cfi:p-ch1',
        displayed: { page: 2, total: 5 },
      },
    });
    const leadLoc = onLocation.mock.calls.at(-1)?.[0];
    expect(leadLoc.passedAnchors).toEqual(['part-1']);
    expect(
      resolveActiveTocIndex(indexed, {
        href: leadLoc.href,
        spineIndex: leadLoc.spineIndex,
        passedAnchors: leadLoc.passedAnchors,
        spineHrefs: session.spineHrefs(),
      }),
    ).toBe(0);

    // 4. Advancing into Chapter One body reports ['part-1', 'ch-1'] via compareDocumentPosition
    vi.spyOn(partHeading, 'getClientRects').mockReturnValue([
      new DOMRect(-280, 60, 240, 32),
    ] as unknown as DOMRectList);
    ch1RectSpy.mockReturnValue([new DOMRect(-280, 20, 240, 32)] as unknown as DOMRectList);
    relocated({
      start: {
        href: 'Text/omnibus.xhtml',
        index: 1,
        cfi: 'cfi:p-ch1',
        displayed: { page: 3, total: 5 },
      },
    });
    const ch1Loc = onLocation.mock.calls.at(-1)?.[0];
    expect(ch1Loc.passedAnchors).toEqual(['part-1', 'ch-1']);
    expect(
      resolveActiveTocIndex(indexed, {
        href: ch1Loc.href,
        spineIndex: ch1Loc.spineIndex,
        passedAnchors: ch1Loc.passedAnchors,
        spineHrefs: session.spineHrefs(),
      }),
    ).toBe(1);

    // 4b. Mid-section column starting in trailing Chapter One text where #ch-2 is visible lower on the same page
    ch2RectSpy.mockReturnValue([new DOMRect(20, 180, 240, 32)] as unknown as DOMRectList);
    relocated({
      start: {
        href: 'Text/omnibus.xhtml',
        index: 1,
        cfi: 'cfi:p-ch1',
        displayed: { page: 4, total: 5 },
      },
      end: {
        href: 'Text/omnibus.xhtml',
        index: 1,
        cfi: 'cfi:p-ch2',
        displayed: { page: 4, total: 5 },
      },
    });
    const midColumnCh2Loc = onLocation.mock.calls.at(-1)?.[0];
    expect(midColumnCh2Loc.passedAnchors).toEqual(['part-1', 'ch-1', 'ch-2']);
    expect(
      resolveActiveTocIndex(indexed, {
        href: midColumnCh2Loc.href,
        spineIndex: midColumnCh2Loc.spineIndex,
        passedAnchors: midColumnCh2Loc.passedAnchors,
        spineHrefs: session.spineHrefs(),
      }),
    ).toBe(2);

    // 4c. Single-page multi-anchor column where #ch-1 is visible at the top keeps #ch-1 as start anchor
    ch1RectSpy.mockReturnValue([new DOMRect(20, 20, 240, 32)] as unknown as DOMRectList);
    registerNodeStartRange('cfi:h-ch1', 'ch-1');
    relocated({
      start: {
        href: 'Text/omnibus.xhtml',
        index: 1,
        cfi: 'cfi:h-ch1',
        displayed: { page: 4, total: 5 },
      },
      end: {
        href: 'Text/omnibus.xhtml',
        index: 1,
        cfi: 'cfi:p-ch2',
        displayed: { page: 4, total: 5 },
      },
    });
    const singlePageMultiAnchorLoc = onLocation.mock.calls.at(-1)?.[0];
    expect(singlePageMultiAnchorLoc.passedAnchors).toEqual(['part-1', 'ch-1']);

    // 5. Fallback to CFI step IDs when range lookup returns null
    relocated({
      start: {
        href: 'Text/omnibus.xhtml',
        index: 1,
        cfi: 'epubcfi(/6/4!/4/14[ch-2]/1:0)',
        displayed: { page: 4, total: 5 },
      },
    });
    const cfiStepLoc = onLocation.mock.calls.at(-1)?.[0];
    expect(cfiStepLoc.passedAnchors).toEqual(['part-1', 'ch-1', 'ch-2']);
    expect(
      resolveActiveTocIndex(indexed, {
        href: cfiStepLoc.href,
        spineIndex: cfiStepLoc.spineIndex,
        passedAnchors: cfiStepLoc.passedAnchors,
        spineHrefs: session.spineHrefs(),
      }),
    ).toBe(2);

    // 6. Split continuation section omnibus_split_001.xhtml walks backward to Chapter Two
    relocated({
      start: {
        href: 'Text/omnibus_split_001.xhtml',
        index: 2,
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        displayed: { page: 1, total: 2 },
      },
    });
    const splitLoc = onLocation.mock.calls.at(-1)?.[0];
    expect(
      resolveActiveTocIndex(indexed, {
        href: splitLoc.href,
        spineIndex: splitLoc.spineIndex,
        passedAnchors: splitLoc.passedAnchors,
        spineHrefs: session.spineHrefs(),
      }),
    ).toBe(2);
    expect(
      sectionLabelForHref(indexed.labels, splitLoc.href, splitLoc.spineIndex, session.spineHrefs()),
    ).toBe('Part One');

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
        gap: 48,
        flow: 'paginated',
        spread: 'auto',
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
    const secondChapter = document.implementation.createHTMLDocument('second-chapter');
    secondChapter.body.append(secondChapter.createElement('p'));
    mockRendition.setContents([{ document: secondChapter, sectionIndex: 1 }]);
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
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('jump');
    expect(onLocation.mock.calls.at(-1)?.[2]).toEqual({ cfi: initialCfi, href: 'first.xhtml' });

    mockRendition.display.mockClear();
    session.applyAppearance({ ...defaultAppearance, fontSize: 24 });
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(finalCfi);

    session.destroy();
  });

  it('suppresses stale onResized restores during in-flight next() and defers post-turn viewport resize until relocated updates the chapter', async () => {
    const resizeObserver = stubResizeObserver();
    const firstChapterCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const secondChapterCfi = 'epubcfi(/6/4!/4/2/1:0)';
    const onLocation = vi.fn();
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 412, 843));

    const session = new ReaderSession('book.epub');
    await session.open(
      viewport,
      firstChapterCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    const relocated = getRenditionListener('relocated');
    const resized = getRenditionListener('resized');
    mockRendition.location = { start: { cfi: firstChapterCfi } };
    relocated(location(firstChapterCfi, 'first.xhtml', 0));
    onLocation.mockClear();
    mockRendition.display.mockClear();
    mockRendition.resize.mockClear();

    let finishNextTurn!: () => void;
    mockRendition.next.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishNextTurn = resolve;
        }),
    );
    mockRendition.resize.mockImplementationOnce((width: number, height: number) => {
      resized({ width, height });
      if (mockRendition.location?.start?.cfi) {
        void mockRendition.display(mockRendition.location.start.cfi);
      }
    });

    const turnPromise = session.next();
    expect(mockRendition.next).toHaveBeenCalledTimes(1);

    // 1. System-bar hide while next() is actively executing clears rendition.location on resized so onResized cannot revert to Chapter 1.
    resizeObserver.trigger(412, 900);
    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(412, 900);
    expect(mockRendition.display).not.toHaveBeenCalled();

    finishNextTurn();
    await turnPromise;

    // 2. Once next() resolves but before reportLocation / relocated updates current from Chapter 1 to Chapter 2, a late inset resize stays deferred.
    resizeObserver.trigger(412, 915);
    expect(mockRendition.resize).toHaveBeenCalledTimes(1);

    mockRendition.location = { start: { cfi: secondChapterCfi } };
    relocated(location(secondChapterCfi, 'second.xhtml', 1));

    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: secondChapterCfi, href: 'second.xhtml', spineIndex: 1 }),
      'page',
    );
    expect(mockRendition.resize).toHaveBeenCalledTimes(2);
    expect(mockRendition.resize).toHaveBeenLastCalledWith(412, 915);

    session.destroy();
  });

  it('applies a resize deferred during a completed page turn when the same-CFI relocation settles it', async () => {
    const resizeObserver = stubResizeObserver();
    const firstChapterCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const onLocation = vi.fn();
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 412, 843));

    const session = new ReaderSession('book.epub');
    await session.open(
      viewport,
      firstChapterCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    const relocated = getRenditionListener('relocated');
    mockRendition.location = { start: { cfi: firstChapterCfi } };
    relocated(location(firstChapterCfi, 'first.xhtml', 0));
    onLocation.mockClear();
    mockRendition.resize.mockClear();

    let finishNextTurn!: () => void;
    mockRendition.next.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishNextTurn = resolve;
        }),
    );
    const turnPromise = session.next();
    finishNextTurn();
    await turnPromise;

    // The turn completed but its relocation has not settled the operation yet:
    // a viewport resize (e.g. the status-bar pin releasing) stays deferred.
    resizeObserver.trigger(412, 915);
    expect(mockRendition.resize).not.toHaveBeenCalled();

    // A same-CFI relocation settles the completed turn without shifting it from
    // the pending queue (no CFI/page change), so the deferred resize must be
    // applied now instead of stranding behind the completed operation forever.
    relocated(location(firstChapterCfi, 'first.xhtml', 0));

    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(412, 915);

    session.destroy();
  });

  it('flushes a deferred resize from syncViewportLayout when the container size is unchanged', async () => {
    const resizeObserver = stubResizeObserver();
    const firstChapterCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const onLocation = vi.fn();
    const viewport = document.createElement('div');
    const viewportRect = vi
      .spyOn(viewport, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 412, 843));

    const session = new ReaderSession('book.epub');
    await session.open(
      viewport,
      firstChapterCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    const relocated = getRenditionListener('relocated');
    mockRendition.location = { start: { cfi: firstChapterCfi } };
    relocated(location(firstChapterCfi, 'first.xhtml', 0));
    mockRendition.resize.mockClear();

    let finishNextTurn!: () => void;
    mockRendition.next.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishNextTurn = resolve;
        }),
    );
    const turnPromise = session.next();
    finishNextTurn();
    await turnPromise;

    // Deferred behind the completed turn: viewportSize already holds the new
    // size, so an explicit layout sync must flush the pending resize rather
    // than early-returning as "unchanged".
    resizeObserver.trigger(412, 915);
    expect(mockRendition.resize).not.toHaveBeenCalled();

    viewportRect.mockReturnValue(new DOMRect(0, 0, 412, 915));
    session.syncViewportLayout();
    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(412, 915);

    session.syncViewportLayout();
    expect(mockRendition.resize).toHaveBeenCalledTimes(1);

    session.destroy();
  });

  it('applies a viewport resize that arrives after the same-CFI relocation settles a completed page turn', async () => {
    const resizeObserver = stubResizeObserver();
    const firstChapterCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const onLocation = vi.fn();
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 412, 843));

    const session = new ReaderSession('book.epub');
    await session.open(
      viewport,
      firstChapterCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    const relocated = getRenditionListener('relocated');
    mockRendition.location = { start: { cfi: firstChapterCfi } };
    relocated(location(firstChapterCfi, 'first.xhtml', 0));

    let finishNextTurn!: () => void;
    mockRendition.next.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishNextTurn = resolve;
        }),
    );
    const turnPromise = session.next();
    finishNextTurn();
    await turnPromise;

    // The same-CFI relocation is processed first: it settles the completed
    // turn without shifting it, so it stays queued (sawPostCompleteSameCfi).
    // No resize is pending yet, so nothing applies now.
    relocated(location(firstChapterCfi, 'first.xhtml', 0));
    mockRendition.resize.mockClear();

    // The viewport growth (e.g. the status-bar pin releasing on hide) lands
    // afterwards. It must apply immediately instead of deferring behind the
    // settled-but-queued completed turn, which no later relocation may ever
    // flush while the reader sits idle.
    resizeObserver.trigger(412, 915);
    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(412, 915);

    session.destroy();
  });

  it('applies a deferred viewport resize when a jump relocation settles after the growth', async () => {
    const resizeObserver = stubResizeObserver();
    const firstChapterCfi = 'epubcfi(/6/2!/4/2/1:0)';
    const secondChapterCfi = 'epubcfi(/6/4!/4/2/1:0)';
    const onLocation = vi.fn();
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 412, 843));

    const session = new ReaderSession('book.epub');
    await session.open(
      viewport,
      firstChapterCfi,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    const relocated = getRenditionListener('relocated');
    mockRendition.location = { start: { cfi: firstChapterCfi } };
    relocated(location(firstChapterCfi, 'first.xhtml', 0));

    let finishNextTurn!: () => void;
    mockRendition.next.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishNextTurn = resolve;
        }),
    );
    const turnPromise = session.next();
    finishNextTurn();
    await turnPromise;

    await session.displayCfi(secondChapterCfi, 'jump');
    mockRendition.resize.mockClear();

    // Growth lands while the completed page turn is still queued ahead of
    // the jump: deferred behind it.
    resizeObserver.trigger(412, 915);
    expect(mockRendition.resize).not.toHaveBeenCalled();

    // The jump relocation settles the queued operations; the deferred
    // resize must be applied by the time it has been processed.
    relocated(location(secondChapterCfi, 'second.xhtml', 1));

    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(412, 915);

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

  it('flushes the final page turn synchronously before detaching EPUB iframe key/focus listeners on destroy()', async () => {
    mockBook.spine.sections = [{ href: 'chapter.xhtml', index: 0 }];
    const contentCallbacks: Array<(contents: Contents) => void> = [];
    mockRendition.hooks.content.register.mockImplementation((cb: (contents: Contents) => void) => {
      contentCallbacks.push(cb);
    });

    let activeLocation: unknown = location('page-2-cfi', 'chapter.xhtml', 0, 2);
    mockRendition.currentLocation = vi.fn(() => activeLocation);
    let resolveNext!: () => void;
    mockRendition.next.mockImplementationOnce(() => {
      activeLocation = location('page-3-cfi', 'chapter.xhtml', 0, 3);
      return new Promise<void>((resolve) => {
        resolveNext = resolve;
      });
    });

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    const onKeyboardNavigation = vi.fn((event: KeyboardEvent) => {
      const action = resolveReaderKeyboardAction(event, {
        hasOpenPanel: false,
        hasSelection: false,
      });
      if (action === 'next') {
        event.preventDefault();
        void session.next();
      }
    });
    const onContentFocusChange = vi.fn();

    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
      undefined,
      onKeyboardNavigation,
      undefined,
      onContentFocusChange,
    );

    const chapterDoc = document.implementation.createHTMLDocument('chapter');
    const contents = {
      document: chapterDoc,
      window: {
        getSelection: () => ({ isCollapsed: true, toString: () => '' }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      on: vi.fn(),
    } as unknown as Contents;
    for (const cb of contentCallbacks) cb(contents);

    const relocated = getRenditionListener('relocated');
    relocated(location('page-2-cfi', 'chapter.xhtml', 0, 2));
    onLocation.mockClear();
    onContentFocusChange.mockClear();

    const turnKey = new KeyboardEvent('keydown', {
      key: 'PageDown',
      bubbles: true,
      cancelable: true,
    });
    chapterDoc.dispatchEvent(turnKey);
    expect(turnKey.defaultPrevented).toBe(true);
    expect(onLocation).not.toHaveBeenCalled();

    // Teardown runs synchronously before rendition.next() or RAF relocated resolves.
    session.destroy();
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: 'page-3-cfi', pageIndex: 2 }),
      'page',
    );

    // Post-destroy keydowns and focus transitions on the EPUB iframe document are completely detached.
    onKeyboardNavigation.mockClear();
    onContentFocusChange.mockClear();
    const postDestroyKey = new KeyboardEvent('keydown', {
      key: 'PageDown',
      bubbles: true,
      cancelable: true,
    });
    chapterDoc.dispatchEvent(postDestroyKey);
    chapterDoc.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    chapterDoc.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    expect(postDestroyKey.defaultPrevented).toBe(false);
    expect(onKeyboardNavigation).not.toHaveBeenCalled();
    expect(onContentFocusChange).not.toHaveBeenCalled();

    resolveNext();
    await Promise.resolve();
    expect(onLocation).toHaveBeenCalledOnce();
  });

  it('reports awaited page turns before animation-frame relocated events without duplicating navigation origin', async () => {
    mockBook.spine.sections = [{ href: 'chapter.xhtml', index: 0 }];
    let activeLocation: unknown = location('page-2-cfi', 'chapter.xhtml', 0, 2);
    mockRendition.currentLocation = vi.fn(() => activeLocation);
    mockRendition.next.mockImplementationOnce(async () => {
      activeLocation = location('page-3-cfi', 'chapter.xhtml', 0, 3);
    });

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
    relocated(location('page-2-cfi', 'chapter.xhtml', 0, 2));
    onLocation.mockClear();

    await session.next();
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: 'page-3-cfi', pageIndex: 2 }),
      'page',
    );

    relocated(location('page-3-cfi', 'chapter.xhtml', 0, 3));
    expect(onLocation).toHaveBeenCalledTimes(2);
    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({ cfi: 'page-3-cfi', pageIndex: 2 }),
      'restore',
    );

    session.destroy();
    expect(onLocation).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    'reports a same-CFI page turn (epub.js displayed page unchanged: %s)',
    async (unchangedDisplayedPage) => {
      mockBook.spine.sections = [{ href: 'chapter.xhtml', index: 0 }];
      let activeLocation: unknown = location('shared-cfi', 'chapter.xhtml', 0, 2);
      mockRendition.currentLocation = vi.fn(() => activeLocation);
      let visiblePageIndex = 1;
      const nextLocation = location(
        'shared-cfi',
        'chapter.xhtml',
        0,
        unchangedDisplayedPage ? 2 : 3,
      );
      mockRendition.next.mockImplementationOnce(async () => {
        visiblePageIndex = 2;
        activeLocation = nextLocation;
      });

      const onLocation = vi.fn();
      const session = new ReaderSession('book.epub');
      if (unchangedDisplayedPage) {
        vi.spyOn(session as unknown as { pageIndex: () => number }, 'pageIndex').mockImplementation(
          () => visiblePageIndex,
        );
      }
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
      relocated(location('shared-cfi', 'chapter.xhtml', 0, 2));
      onLocation.mockClear();

      await session.next();
      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cfi: 'shared-cfi', pageIndex: 2 }),
        'page',
      );

      relocated(nextLocation);
      expect(onLocation).toHaveBeenCalledTimes(2);
      expect(onLocation).toHaveBeenLastCalledWith(
        expect.objectContaining({ cfi: 'shared-cfi', pageIndex: 2 }),
        'restore',
      );

      session.destroy();
      expect(onLocation).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps EPUB page mapping on the destination column during a page slide', () => {
    const session = new ReaderSession('book.epub');
    const element = document.createElement('div');
    document.body.append(element);
    const view = { element, position: () => new DOMRect(-400, 0, 2_000, 800) };
    const internal = session as unknown as { instrumentView: (candidate: typeof view) => void };
    internal.instrumentView(view);
    expect(view.position().left).toBe(-400);

    element.style.willChange = 'transform';
    element.style.transform = 'matrix(1, 0, 0, 1, 400, 0)';
    const matrix = vi.fn(function () {
      return { m41: 400 };
    });
    vi.stubGlobal('DOMMatrixReadOnly', matrix);
    try {
      expect(view.position()).toMatchObject({ left: -800, right: 1_200, width: 2_000 });
      expect(matrix).toHaveBeenCalledWith('matrix(1, 0, 0, 1, 400, 0)');
    } finally {
      element.remove();
      vi.unstubAllGlobals();
      session.destroy();
    }
  });

  it('uses a visible word when a spanning node reports an earlier column', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>opening ending</p><p>visible destination</p>';
    const earlier = root.firstElementChild!.firstChild!;
    const visible = root.lastElementChild!.firstChild!;
    const createRange = document.createRange.bind(document);
    const geometry = vi.spyOn(document, 'createRange').mockImplementation(() => {
      const range = createRange();
      range.getBoundingClientRect = () => {
        if (range.startContainer === earlier) {
          // The whole-node measurement overlaps the column, but its words do not.
          if (range.startOffset === 0 && range.endOffset === 14) {
            return new DOMRect(848, 20, 420, 50);
          }
          return new DOMRect(848, 20, 80, 50);
        }
        return new DOMRect(1260, 20, 100, 50);
      };
      return range;
    });
    const session = new ReaderSession('book.epub');
    const internal = session as unknown as {
      resolvePageRanges: (
        doc: Document,
        root: Element,
        start: number,
        end: number,
        horizontal: boolean,
        direction: string,
        span: number,
        mode: 'start',
      ) => { start: Range } | null;
    };
    try {
      const page = internal.resolvePageRanges(
        document,
        root,
        1236,
        1648,
        true,
        'ltr',
        412,
        'start',
      );
      expect(page?.start.startContainer).toBe(visible);
      expect(page?.start.startOffset).toBe(0);
    } finally {
      geometry.mockRestore();
      session.destroy();
    }
  });

  it('persists the live column when epub.js reports a stale page locator', () => {
    const paragraph = document.createElement('p');
    paragraph.textContent = 'Earlier word';
    const earlier = document.createRange();
    earlier.setStart(paragraph.firstChild!, 0);
    earlier.collapse(true);
    earlier.getBoundingClientRect = () => new DOMRect(848, 20, 32, 30);
    vi.spyOn(earlier, 'cloneRange').mockReturnValue(earlier);
    const current = document.createRange();
    current.selectNodeContents(paragraph);
    Object.defineProperty(current, 'getBoundingClientRect', {
      value: () => new DOMRect(1260, 20, 32, 30),
    });
    const session = new ReaderSession('book.epub');
    const internal = session as unknown as {
      epubContainer: HTMLElement;
      getManager: () => unknown;
      getContentsForSection: () => unknown[];
      resolveSingleCfiRange: () => Range;
      resolvePageRanges: () => { start: Range };
      resolveTurnedPageCfi: (start: Location['start'], pageIndex: number) => string;
    };
    const cfiFromRange = vi.fn(() => 'current-cfi');
    try {
      internal.epubContainer = document.createElement('div');
      internal.epubContainer.scrollLeft = 1235.4286;
      vi.spyOn(internal, 'getManager').mockReturnValue({
        layout: { delta: 412 },
        views: { length: 1 },
      });
      vi.spyOn(internal, 'getContentsForSection').mockReturnValue([{ document, cfiFromRange }]);
      vi.spyOn(internal, 'resolveSingleCfiRange').mockReturnValue(earlier);
      const liveMapping = vi
        .spyOn(internal, 'resolvePageRanges')
        .mockReturnValue({ start: current });
      const start = location('earlier-cfi', 'chapter.xhtml', 0, 3).start;

      expect(internal.resolveTurnedPageCfi(start, 3)).toBe('current-cfi');
      expect(liveMapping).toHaveBeenCalledWith(
        document,
        document.body,
        1236,
        1648,
        true,
        'ltr',
        412,
        'start',
      );
      expect(current.collapsed).toBe(true);

      internal.epubContainer.scrollLeft = 824;
      expect(internal.resolveTurnedPageCfi(start, 3)).toBe('earlier-cfi');
    } finally {
      session.destroy();
    }
  });

  it('ignores undefined and promise currentLocation() results until rendition is ready', async () => {
    mockBook.spine.sections = [{ href: 'chapter.xhtml', index: 0 }];
    const currentLocationMock = vi.fn<() => unknown>().mockReturnValueOnce(undefined);
    mockRendition.currentLocation = currentLocationMock;
    mockRendition.next.mockImplementationOnce(async () => {
      currentLocationMock.mockReturnValueOnce(
        Promise.resolve(location('async-cfi', 'chapter.xhtml', 0, 3)),
      );
    });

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
    relocated(location('page-2-cfi', 'chapter.xhtml', 0, 2));
    onLocation.mockClear();

    await session.next();
    expect(onLocation).not.toHaveBeenCalled();

    relocated(location('async-cfi', 'chapter.xhtml', 0, 3));
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: 'async-cfi', pageIndex: 2 }),
      'page',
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
      linkHref: '#footnote',
    });

    const externalLink = document.createElement('a');
    externalLink.setAttribute('href', 'https://example.org');
    click({ target: externalLink, clientX: 100 }, contents);
    relocated(location('later-cfi'));

    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');
    expect(onLocation.mock.calls.at(-1)).toHaveLength(2);
    session.destroy();
  });

  it('focuses #fragment or chapter body on link jumps and restores focus to the origin anchor on return', async () => {
    mockBook.spine.sections = [
      { href: 'chapter.xhtml', index: 0 },
      { href: 'notes.xhtml', index: 1 },
    ];
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const frame = document.createElement('iframe');
    container.append(frame);
    viewport.append(container);
    document.body.append(viewport);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 600));
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 600));
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 720, 600));

    await session.open(viewport, null, null, null, defaultAppearance, onLocation, vi.fn());
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const unloadedHook = mockRendition.hooks.unloaded.register.mock.calls[0]?.[0];
    const relocated = getRenditionListener('relocated');

    const doc = frame.contentDocument!;
    doc.body.innerHTML = `
      <p>
        <a id="fn-ref-1" href="#fn-1">1</a>
        <a id="fn-ref-2" href="#fn-2">2</a>
        <a id="missing-ref" href="notes.xhtml#missing-target">Missing</a>
        <a id="ch-2-link" href="notes.xhtml">Notes</a>
      </p>
      <aside id="fn-1">Footnote body text.</aside>
      <ol><li id="fn-2">Second footnote list item.</li></ol>
    `;
    const originLink = doc.getElementById('fn-ref-1') as HTMLAnchorElement;
    const secondLink = doc.getElementById('fn-ref-2') as HTMLAnchorElement;
    const missingLink = doc.getElementById('missing-ref') as HTMLAnchorElement;
    const chapterLink = doc.getElementById('ch-2-link') as HTMLAnchorElement;
    const footnote = doc.getElementById('fn-1') as HTMLElement;
    const originRects = vi
      .spyOn(originLink, 'getClientRects')
      .mockReturnValue([new DOMRect(20, 40, 20, 18)] as unknown as DOMRectList);
    vi.spyOn(secondLink, 'getClientRects').mockReturnValue([
      new DOMRect(45, 40, 20, 18),
    ] as unknown as DOMRectList);
    vi.spyOn(missingLink, 'getClientRects').mockReturnValue([
      new DOMRect(70, 40, 50, 18),
    ] as unknown as DOMRectList);
    vi.spyOn(chapterLink, 'getClientRects').mockReturnValue([
      new DOMRect(130, 40, 50, 18),
    ] as unknown as DOMRectList);

    const contents = {
      window: frame.contentWindow!,
      document: doc,
      sectionIndex: 0,
      cfiFromRange: (range: Range) =>
        range.toString().trim() === '1'
          ? 'epubcfi(/6/2!/4/2/2/1:0,/1:0,/1:1)'
          : 'epubcfi(/6/2!/4/2/4/1:0,/1:0,/1:5)',
      range: (cfi: string) => {
        if (!cfi.includes('/4/2/2/')) return null;
        const range = doc.createRange();
        range.selectNodeContents(originLink);
        return range;
      },
    } as unknown as Contents;
    mockRendition.getContents.mockReturnValue([contents]);
    await prepareContents(contents);

    container.scrollLeft = 0;
    relocated({
      start: {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        href: 'chapter.xhtml',
        index: 0,
        percentage: 0.1,
        displayed: { page: 1, total: 2 },
      },
    } as Location);

    // 1. Safe #fragment link jump moves focus to <aside id="fn-1"> with temporary tabindex="-1" and locks scrollLeft.
    originLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    container.scrollLeft = 360;
    relocated({
      start: {
        cfi: 'epubcfi(/6/2!/4/4/1:0)',
        href: 'chapter.xhtml',
        index: 0,
        percentage: 0.5,
        displayed: { page: 2, total: 2 },
      },
    } as Location);

    const returnTarget = onLocation.mock.calls.at(-1)?.[2];
    expect(returnTarget).toEqual({
      cfi: 'epubcfi(/6/2!/4/2/1:0)',
      href: 'chapter.xhtml',
      linkId: 'fn-ref-1',
      linkCfi: 'epubcfi(/6/2!/4/2/2/1:0,/1:0,/1:1)',
      linkHref: '#fn-1',
    });
    expect(document.activeElement).toBe(frame);
    expect(doc.activeElement).toBe(footnote);
    expect(footnote.getAttribute('tabindex')).toBe('-1');

    // Blurring the #fragment target removes temporary tabindex="-1" to preserve Tab order.
    originLink.focus({ preventScroll: true });
    expect(footnote.hasAttribute('tabindex')).toBe(false);

    // 2. Link without #fragment or with missing #fragment focuses destination iframe + body and removes body tabindex on blur.
    for (const trigger of [missingLink, chapterLink]) {
      container.scrollLeft = 0;
      relocated({
        start: {
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          href: 'chapter.xhtml',
          index: 0,
          percentage: 0.1,
          displayed: { page: 1, total: 2 },
        },
      } as Location);
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
      relocated({
        start: {
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          href: 'notes.xhtml',
          index: 1,
          percentage: 0.6,
          displayed: { page: 1, total: 1 },
        },
      } as Location);
      expect(document.activeElement).toBe(frame);
      expect(doc.activeElement).toBe(doc.body);
      expect(doc.body.getAttribute('tabindex')).toBe('-1');
      originLink.focus({ preventScroll: true });
      expect(doc.body.hasAttribute('tabindex')).toBe(false);
    }

    // 3. focusLinkReturnTarget aligns off-screen origin anchors, reacquires replaced contents after display, and suppresses focus if a modal opens before display resolves.
    originRects.mockReturnValue([new DOMRect(420, 40, 20, 18)] as unknown as DOMRectList);
    const modalButton = document.createElement('button');
    modalButton.type = 'button';
    modalButton.textContent = 'Stay here';
    document.body.append(modalButton);
    let modalOpen = false;
    let resolvePendingDisplay!: () => void;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePendingDisplay = resolve;
        }),
    );
    const frameFocusSpy = vi.spyOn(frame, 'focus');
    const originFocusSpy = vi.spyOn(originLink, 'focus');
    const bodyFocusSpy = vi.spyOn(doc.body, 'focus');

    const guardedReturnPromise = session.focusLinkReturnTarget(returnTarget, () => !modalOpen);
    modalOpen = true;
    modalButton.focus();
    expect(document.activeElement).toBe(modalButton);
    originRects.mockReturnValue([new DOMRect(20, 40, 20, 18)] as unknown as DOMRectList);
    resolvePendingDisplay();

    await expect(guardedReturnPromise).resolves.toBe(false);
    expect(document.activeElement).toBe(modalButton);
    expect(frameFocusSpy).not.toHaveBeenCalled();
    expect(originFocusSpy).not.toHaveBeenCalled();
    expect(bodyFocusSpy).not.toHaveBeenCalled();
    frameFocusSpy.mockRestore();
    originFocusSpy.mockRestore();
    bodyFocusSpy.mockRestore();
    modalButton.remove();

    // Reacquires origin in newly rendered contents when display replaces the active section DOM while allowed to focus.
    originRects.mockReturnValue([new DOMRect(420, 40, 20, 18)] as unknown as DOMRectList);
    let reacquiredLink!: HTMLAnchorElement;
    mockRendition.display.mockImplementationOnce(async () => {
      doc.body.innerHTML = `
        <p>
          <a id="fn-ref-1" href="#fn-1">1</a>
          <a id="fn-ref-2" href="#fn-2">2</a>
        </p>
        <aside id="fn-1">Footnote body text.</aside>
        <ol><li id="fn-2">Second footnote list item.</li></ol>
      `;
      reacquiredLink = doc.getElementById('fn-ref-1') as HTMLAnchorElement;
      vi.spyOn(reacquiredLink, 'getClientRects').mockReturnValue([
        new DOMRect(20, 40, 20, 18),
      ] as unknown as DOMRectList);
      const refreshedContents = {
        ...contents,
        document: doc,
        range: (cfi: string) => {
          if (!cfi.includes('/4/2/2/')) return null;
          const range = doc.createRange();
          range.selectNodeContents(reacquiredLink);
          return range;
        },
      } as unknown as Contents;
      mockRendition.getContents.mockReturnValue([refreshedContents]);
      await prepareContents(refreshedContents);
    });
    doc.body.focus();
    await expect(session.focusLinkReturnTarget(returnTarget, () => true)).resolves.toBe(true);
    expect(mockRendition.display).toHaveBeenCalledWith('epubcfi(/6/2!/4/2/2/1:0,/1:0,/1:1)');
    expect(originLink.isConnected).toBe(false);
    expect(document.activeElement).toBe(frame);
    expect(doc.activeElement).toBe(reacquiredLink);

    // 4. Unloading a section removes temporary tabindex="-1" on <li> fragment targets even before blur.
    const refreshedSecondLink = doc.getElementById('fn-ref-2') as HTMLAnchorElement;
    const refreshedListItemFootnote = doc.getElementById('fn-2') as HTMLElement;
    vi.spyOn(refreshedSecondLink, 'getClientRects').mockReturnValue([
      new DOMRect(45, 40, 20, 18),
    ] as unknown as DOMRectList);
    mockRendition.getContents.mockReturnValue([contents]);
    refreshedSecondLink.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    relocated({
      start: {
        cfi: 'epubcfi(/6/2!/4/6/1:0)',
        href: 'chapter.xhtml',
        index: 0,
        percentage: 0.8,
        displayed: { page: 2, total: 2 },
      },
    } as Location);
    expect(doc.activeElement).toBe(refreshedListItemFootnote);
    expect(refreshedListItemFootnote.getAttribute('tabindex')).toBe('-1');
    unloadedHook?.({ contents });
    expect(refreshedListItemFootnote.hasAttribute('tabindex')).toBe(false);

    await prepareContents(contents);
    reacquiredLink.remove();
    await expect(session.focusLinkReturnTarget(returnTarget)).resolves.toBe(false);
    expect(doc.activeElement).toBe(doc.body);

    session.destroy();
    viewport.remove();
  });

  it('binds focus and Return state to the link operation across reordered page-turn and resize relocations, keyboard Enter, and failed targets', async () => {
    mockBook.spine.sections = [
      { href: 'OEBPS/Text/chapter.xhtml', index: 0 },
      { href: 'OEBPS/Notes/notes.xhtml', index: 1 },
    ];
    const resizeCallbacks: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const chapterFrame = document.createElement('iframe');
    const notesFrame = document.createElement('iframe');
    container.append(chapterFrame, notesFrame);
    viewport.append(container);
    document.body.append(viewport);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 600));
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 600));
    vi.spyOn(chapterFrame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1080, 600));
    vi.spyOn(notesFrame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 600));

    try {
      await session.open(viewport, null, null, null, defaultAppearance, onLocation, vi.fn());
      const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
      const relocated = getRenditionListener('relocated');
      const resized = getRenditionListener('resized');

      const chapterDoc = chapterFrame.contentDocument!;
      chapterDoc.body.innerHTML = `
        <p id="p1">
          <a id="cross-ref" href="../Notes/notes.xhtml#endnote-1">[1]</a>
          <a id="same-ref" href="#inline-fn">[2]</a>
          <a id="broken-ref" href="../Notes/missing.xhtml#gone">[3]</a>
          <a id="unsafe-ref" href="#ok">Unsafe</a>
        </p>
        <p id="p2">Second column prose.</p>
        <aside id="inline-fn">Third column inline footnote.</aside>
      `;
      const crossLink = chapterDoc.getElementById('cross-ref') as HTMLAnchorElement;
      const sameLink = chapterDoc.getElementById('same-ref') as HTMLAnchorElement;
      const brokenLink = chapterDoc.getElementById('broken-ref') as HTMLAnchorElement;
      const unsafeLink = chapterDoc.getElementById('unsafe-ref') as HTMLAnchorElement;
      const page2Paragraph = chapterDoc.getElementById('p2') as HTMLElement;
      const inlineFootnote = chapterDoc.getElementById('inline-fn') as HTMLElement;

      // Simulate epubjs replaceLinks attaching a legacy onclick before prepareContents runs.
      const legacyOnClick = vi.fn(() => false);
      crossLink.onclick = legacyOnClick;

      vi.spyOn(crossLink, 'getClientRects').mockReturnValue([
        new DOMRect(20, 40, 24, 18),
      ] as unknown as DOMRectList);
      vi.spyOn(sameLink, 'getClientRects').mockReturnValue([
        new DOMRect(50, 40, 24, 18),
      ] as unknown as DOMRectList);
      vi.spyOn(brokenLink, 'getClientRects').mockReturnValue([
        new DOMRect(80, 40, 24, 18),
      ] as unknown as DOMRectList);
      vi.spyOn(page2Paragraph, 'getClientRects').mockReturnValue([
        new DOMRect(380, 40, 200, 20),
      ] as unknown as DOMRectList);
      vi.spyOn(inlineFootnote, 'getClientRects').mockReturnValue([
        new DOMRect(740, 120, 220, 40),
      ] as unknown as DOMRectList);

      const chapterContents = {
        window: chapterFrame.contentWindow!,
        document: chapterDoc,
        sectionIndex: 0,
        cfiFromRange: (range: Range) => {
          const text = range.toString().trim();
          if (text === '[1]') return 'epubcfi(/6/2!/4/2/2/1:0,/1:0,/1:3)';
          if (text === '[2]') return 'epubcfi(/6/2!/4/2/4/1:0,/1:0,/1:3)';
          return 'epubcfi(/6/2!/4/2/6/1:0,/1:0,/1:3)';
        },
        range: (cfi: string) => {
          const range = chapterDoc.createRange();
          if (cfi.includes('/4/4/')) {
            range.selectNodeContents(page2Paragraph);
            return range;
          }
          if (cfi.includes('/4/6/')) {
            range.selectNodeContents(inlineFootnote);
            return range;
          }
          if (cfi.includes('/4/2/2/')) {
            range.selectNodeContents(crossLink);
            return range;
          }
          if (cfi.includes('/4/2/4/')) {
            range.selectNodeContents(sameLink);
            return range;
          }
          return null;
        },
      } as unknown as Contents;

      const notesDoc = notesFrame.contentDocument!;
      notesDoc.body.innerHTML = `<aside id="endnote-1">Endnote 1 destination body.</aside>`;
      const endnote = notesDoc.getElementById('endnote-1') as HTMLElement;
      vi.spyOn(endnote, 'getClientRects').mockReturnValue([
        new DOMRect(24, 48, 240, 36),
      ] as unknown as DOMRectList);
      const notesContents = {
        window: notesFrame.contentWindow!,
        document: notesDoc,
        sectionIndex: 1,
        cfiFromRange: () => 'epubcfi(/6/4!/4/2/1:0)',
        range: () => {
          const range = notesDoc.createRange();
          range.selectNodeContents(endnote);
          return range;
        },
      } as unknown as Contents;

      mockRendition.getContents.mockReturnValue([chapterContents]);
      await prepareContents(chapterContents);
      await prepareContents(notesContents);
      expect(crossLink.onclick).toBeNull();

      // Unsafe link activated after mutation via keyboard Enter fails closed.
      const chapterWin = chapterFrame.contentWindow! as Window & typeof globalThis;
      unsafeLink.setAttribute('href', 'https://attacker.example/phish');
      mockRendition.display.mockClear();
      const unsafeEnter = new chapterWin.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      unsafeLink.dispatchEvent(unsafeEnter);
      expect(unsafeEnter.defaultPrevented).toBe(true);
      expect(mockRendition.display).not.toHaveBeenCalled();

      container.scrollLeft = 0;
      const initialChapterLocation = {
        start: {
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          href: 'OEBPS/Text/chapter.xhtml',
          index: 0,
          percentage: 0.1,
          displayed: { page: 1, total: 3 },
        },
      } as Location;
      mockRendition.location = initialChapterLocation;
      relocated(initialChapterLocation);
      onLocation.mockClear();
      mockRendition.display.mockClear();

      // 1. Cross-chapter keyboard Enter activation + delayed page-turn relocation + resize abort/retry.
      chapterFrame.focus();
      crossLink.focus();
      expect(document.activeElement).toBe(chapterFrame);
      expect(chapterDoc.activeElement).toBe(crossLink);

      let rejectAbortedLinkDisplay!: (reason?: unknown) => void;
      let resolveRetriedLinkDisplay!: () => void;
      mockRendition.display
        .mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectAbortedLinkDisplay = reject;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              resolveRetriedLinkDisplay = resolve;
            }),
        );

      const enterEvent = new chapterWin.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      crossLink.dispatchEvent(enterEvent);
      expect(enterEvent.defaultPrevented).toBe(true);
      expect(legacyOnClick).not.toHaveBeenCalled();
      // Browser-synthesized detail=0 click immediately after Enter is deduplicated.
      crossLink.dispatchEvent(
        new chapterWin.MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          detail: 0,
        }),
      );
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(
        'OEBPS/Notes/notes.xhtml#endnote-1',
      );

      // Delayed page-turn relocation on chapter.xhtml arrives BEFORE notes.xhtml#endnote-1 settles.
      relocated({
        start: {
          cfi: 'epubcfi(/6/2!/4/4/1:0)',
          href: 'OEBPS/Text/chapter.xhtml',
          index: 0,
          percentage: 0.2,
          displayed: { page: 2, total: 3 },
        },
      } as Location);
      expect(chapterDoc.activeElement).toBe(crossLink);
      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          cfi: 'epubcfi(/6/2!/4/4/1:0)',
          href: 'OEBPS/Text/chapter.xhtml',
        }),
        'restore',
      );
      expect(onLocation.mock.calls.at(-1)).toHaveLength(2);
      onLocation.mockClear();

      // Viewport resize aborts the in-flight view display and emits a resize relocation on chapter.xhtml.
      mockRendition.resize.mockImplementationOnce(() => {
        const aborted = new Error('EPUB view destroyed before display completed.');
        aborted.name = 'TurnleafViewDisplayAborted';
        rejectAbortedLinkDisplay(aborted);
        relocated(initialChapterLocation);
      });
      resizeCallbacks[0]?.(
        [{ contentRect: { width: 420, height: 640 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }

      expect(chapterDoc.activeElement).toBe(crossLink);
      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cfi: 'epubcfi(/6/2!/4/2/1:0)' }),
        'restore',
      );
      expect(mockRendition.display.mock.calls).toEqual([
        ['OEBPS/Notes/notes.xhtml#endnote-1'],
        ['OEBPS/Notes/notes.xhtml#endnote-1'],
      ]);
      onLocation.mockClear();

      // Retried display settles and emits destination relocation on notes.xhtml.
      mockRendition.getContents.mockReturnValue([notesContents]);
      container.scrollLeft = 0;
      resolveRetriedLinkDisplay();
      await Promise.resolve();
      await Promise.resolve();
      relocated({
        start: {
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          href: 'OEBPS/Notes/notes.xhtml',
          index: 1,
          percentage: 0.75,
          displayed: { page: 1, total: 1 },
        },
      } as Location);

      expect(document.activeElement).toBe(notesFrame);
      expect(notesDoc.activeElement).toBe(endnote);
      expect(endnote.getAttribute('tabindex')).toBe('-1');
      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          href: 'OEBPS/Notes/notes.xhtml',
        }),
        'link',
        {
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          href: 'OEBPS/Text/chapter.xhtml',
          linkId: 'cross-ref',
          linkCfi: 'epubcfi(/6/2!/4/2/2/1:0,/1:0,/1:3)',
          linkHref: '../Notes/notes.xhtml#endnote-1',
        },
      );

      // 2. Same-chapter #fragment link ignores reordered page-2 and onResized relocations until #inline-fn is displayed.
      mockRendition.getContents.mockReturnValue([chapterContents]);
      container.scrollLeft = 0;
      mockRendition.location = initialChapterLocation;
      relocated(initialChapterLocation);
      chapterFrame.focus();
      sameLink.focus();
      onLocation.mockClear();
      mockRendition.display.mockReset().mockImplementation(async () => {});

      let resolveSameChapterLink!: () => void;
      let resolvePostResizeSameChapterLink!: () => void;
      mockRendition.display
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              resolveSameChapterLink = resolve;
            }),
        )
        .mockImplementationOnce(async () => {
          // Simulated epubjs onResized display(oldCfi)
        })
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              resolvePostResizeSameChapterLink = resolve;
            }),
        );

      sameLink.dispatchEvent(
        new chapterWin.KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );

      // Layout appearance change while link operation is pending defers reflow until destination lands.
      session.applyAppearance({ ...defaultAppearance, fontSize: 22 });

      // Delayed page-2 relocation arrives while link display is still queued.
      container.scrollLeft = 360;
      relocated({
        start: {
          cfi: 'epubcfi(/6/2!/4/4/1:0)',
          href: 'OEBPS/Text/chapter.xhtml',
          index: 0,
          percentage: 0.2,
          displayed: { page: 2, total: 3 },
        },
      } as Location);
      expect(chapterDoc.activeElement).toBe(sameLink);
      expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');
      expect(onLocation.mock.calls.at(-1)).toHaveLength(2);

      // Rendition emits 'resized' (like epubjs onResized), queueing display(oldCfi) and our retry.
      resized();
      await mockRendition.display('epubcfi(/6/2!/4/2/1:0)');
      resolveSameChapterLink();
      await Promise.resolve();
      await Promise.resolve();

      // Stale resize relocation arrives before post-resize link retry settles.
      container.scrollLeft = 0;
      relocated(initialChapterLocation);
      expect(chapterDoc.activeElement).toBe(sameLink);
      expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');

      // Post-resize link display moves column to page 3 (#inline-fn), but a stale page-2 Location snapshot arrives out of order first.
      container.scrollLeft = 720;
      resolvePostResizeSameChapterLink();
      await Promise.resolve();
      await Promise.resolve();
      relocated({
        start: {
          cfi: 'epubcfi(/6/2!/4/4/1:0)',
          href: 'OEBPS/Text/chapter.xhtml',
          index: 0,
          percentage: 0.2,
          displayed: { page: 2, total: 3 },
        },
      } as Location);
      expect(chapterDoc.activeElement).toBe(sameLink);
      expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');

      // True page-3 destination relocation arrives: focuses #inline-fn, emits Return state, and flushes deferred reflow!
      onLocation.mockClear();
      mockRendition.display.mockClear();
      relocated({
        start: {
          cfi: 'epubcfi(/6/2!/4/6/1:0)',
          href: 'OEBPS/Text/chapter.xhtml',
          index: 0,
          percentage: 0.3,
          displayed: { page: 3, total: 3 },
        },
      } as Location);
      expect(chapterDoc.activeElement).toBe(inlineFootnote);
      expect(inlineFootnote.getAttribute('tabindex')).toBe('-1');
      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          cfi: 'epubcfi(/6/2!/4/6/1:0)',
          href: 'OEBPS/Text/chapter.xhtml',
        }),
        'link',
        {
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          href: 'OEBPS/Text/chapter.xhtml',
          linkId: 'same-ref',
          linkCfi: 'epubcfi(/6/2!/4/2/4/1:0,/1:0,/1:3)',
          linkHref: '#inline-fn',
        },
      );
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('epubcfi(/6/2!/4/6/1:0)');

      // 3. Failed link target rejects display and cleans up pendingLinkOperation so later relocations are unaffected.
      mockRendition.display.mockRejectedValueOnce(new Error('No Section Found'));
      brokenLink.dispatchEvent(
        new chapterWin.MouseEvent('click', {
          bubbles: true,
          cancelable: true,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      onLocation.mockClear();
      relocated({
        start: {
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          href: 'OEBPS/Notes/notes.xhtml',
          index: 1,
          percentage: 0.75,
          displayed: { page: 1, total: 1 },
        },
      } as Location);
      expect(onLocation).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ cfi: 'epubcfi(/6/4!/4/2/1:0)' }),
        'restore',
      );
      expect(onLocation.mock.calls.at(-1)).toHaveLength(2);
    } finally {
      session.destroy();
      viewport.remove();
      vi.unstubAllGlobals();
    }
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
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('page');

    session.destroy();
  });

  it('turns pages across a 1,500-link chapter without rescanning DOM, calling getClientRects, or rewriting offscreen tabindex', async () => {
    mockBook.spine.sections = [{ href: 'chapter.xhtml', index: 0 }];
    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const frame = document.createElement('iframe');
    container.append(frame);
    viewport.append(container);
    const pageWidth = 390;
    const pageHeight = 844;
    const pageCount = 150;
    const totalWidth = pageWidth * pageCount;
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, pageWidth, pageHeight),
    );
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, pageWidth, pageHeight),
    );
    const frameRect = vi
      .spyOn(frame, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, totalWidth, pageHeight));

    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const unloaded = mockRendition.hooks.unloaded.register.mock.calls[0]?.[0];
    const rendered = getRenditionListener('rendered');
    const relocated = getRenditionListener('relocated');

    const doc = document.implementation.createHTMLDocument('chapter');
    const links: HTMLAnchorElement[] = [];
    let getClientRectsCalls = 0;
    let setAttributeCalls = 0;

    const wrappingLink = doc.createElement('a');
    wrappingLink.setAttribute('href', '#wrap');
    wrappingLink.setAttribute('tabindex', '0');
    wrappingLink.textContent = 'Wrapping link';
    vi.spyOn(wrappingLink, 'getClientRects').mockImplementation(() => {
      getClientRectsCalls += 1;
      return [
        new DOMRect(pageWidth - 60, 760, 52, 18),
        new DOMRect(pageWidth + 16, 24, 68, 18),
      ] as unknown as DOMRectList;
    });
    const wrappingSetAttr = vi.spyOn(wrappingLink, 'setAttribute');
    doc.body.append(wrappingLink);

    for (let i = 0; i < 1_499; i += 1) {
      const col = Math.floor(i / 10);
      const row = i % 10;
      const link = doc.createElement('a');
      link.setAttribute('href', `#fn-${i + 1}`);
      link.textContent = `[${i + 1}]`;
      const x = col * pageWidth + 32;
      const y = 40 + row * 60;
      vi.spyOn(link, 'getClientRects').mockImplementation(() => {
        getClientRectsCalls += 1;
        return [new DOMRect(x, y, 48, 18)] as unknown as DOMRectList;
      });
      const origSetAttr = link.setAttribute.bind(link);
      vi.spyOn(link, 'setAttribute').mockImplementation((name: string, value: string) => {
        setAttributeCalls += 1;
        origSetAttr(name, value);
      });
      links.push(link);
    }
    doc.body.append(...links);

    const querySpy = vi.spyOn(doc, 'querySelectorAll');
    const contents = {
      window: { frameElement: frame },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: () => 'cfi',
    } as unknown as Contents;
    mockRendition.getContents.mockReturnValue([contents]);

    await prepareContents(contents);
    rendered();
    relocated(location('page-1-cfi'));

    const linkSelectorCallsOnOpen = querySpy.mock.calls.filter(([selector]) =>
      String(selector).includes('a[href]'),
    );
    expect(linkSelectorCallsOnOpen).toHaveLength(1);
    expect(getClientRectsCalls).toBe(1_500);
    expect(wrappingLink.getAttribute('tabindex')).toBe('0');
    expect(links[0]!.getAttribute('tabindex')).toBeNull();
    expect(links[10]!.getAttribute('tabindex')).toBe('-1');

    querySpy.mockClear();
    wrappingSetAttr.mockClear();
    getClientRectsCalls = 0;
    setAttributeCalls = 0;

    // Run 20 intra-chapter turns with both pre-RAF (session.next) and post-RAF (relocated) passes.
    for (let page = 1; page <= 20; page += 1) {
      mockRendition.next.mockImplementationOnce(async () => {
        const offset = page * pageWidth;
        container.scrollLeft = offset;
        frameRect.mockReturnValue(new DOMRect(-offset, 0, totalWidth, pageHeight));
      });
      await session.next();
      relocated({
        start: {
          cfi: `page-${page + 1}-cfi`,
          href: 'chapter.xhtml',
          index: 0,
          percentage: page / pageCount,
          displayed: { page: page + 1, total: pageCount },
        },
      } as Location);

      if (page === 1) {
        // Wrapping link remains visible across column 0 -> column 1 with zero attribute writes.
        expect(wrappingLink.getAttribute('tabindex')).toBe('0');
        expect(wrappingLink.hasAttribute('data-turnleaf-tabindex')).toBe(false);
        expect(wrappingSetAttr).not.toHaveBeenCalled();
      }
      if (page === 2) {
        expect(wrappingLink.getAttribute('tabindex')).toBe('-1');
        expect(wrappingLink.getAttribute('data-turnleaf-tabindex')).toBe('0');
      }
    }

    expect(querySpy).not.toHaveBeenCalled();
    expect(getClientRectsCalls).toBe(0);
    // Across 20 turns, 20 columns of 10 links leave the viewport (20 * 10 * 2 setAttribute calls = 400).
    // The ~1,290 links on pages 22..150 receive zero setAttribute writes.
    expect(setAttributeCalls).toBe(400);
    expect(links[200]!.getAttribute('tabindex')).toBeNull();
    expect(links[190]!.getAttribute('tabindex')).toBe('-1');
    expect(links[1_498]!.getAttribute('tabindex')).toBe('-1');

    // Unloading the chapter restores modified links from cache without querying [data-turnleaf-tabindex].
    querySpy.mockClear();
    unloaded?.({ contents });
    expect(querySpy).not.toHaveBeenCalled();
    expect(wrappingLink.getAttribute('tabindex')).toBe('0');
    expect(wrappingLink.hasAttribute('data-turnleaf-tabindex')).toBe(false);
    expect(links[190]!.getAttribute('tabindex')).toBeNull();
    expect(links[1_498]!.getAttribute('tabindex')).toBeNull();

    session.destroy();
  });

  it('invalidates cached link geometry across appearance reflows, viewport resizes, and iframe expansion', async () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    mockBook.spine.sections = [{ href: 'chapter.xhtml', index: 0 }];
    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const frame = document.createElement('iframe');
    container.append(frame);
    viewport.append(container);

    const viewportRect = vi
      .spyOn(viewport, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 300, 400));
    const containerRect = vi
      .spyOn(container, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 300, 400));
    const frameRect = vi
      .spyOn(frame, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 900, 400));

    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const resized = getRenditionListener('resized');

    const doc = document.implementation.createHTMLDocument('chapter');
    const firstLink = doc.createElement('a');
    firstLink.setAttribute('href', '#a');
    let firstX = 40;
    const firstRectsSpy = vi
      .spyOn(firstLink, 'getClientRects')
      .mockImplementation(() => [new DOMRect(firstX, 30, 80, 18)] as unknown as DOMRectList);

    const secondLink = doc.createElement('a');
    secondLink.setAttribute('href', '#b');
    let secondX = 360;
    const secondRectsSpy = vi
      .spyOn(secondLink, 'getClientRects')
      .mockImplementation(() => [new DOMRect(secondX, 30, 80, 18)] as unknown as DOMRectList);

    const hiddenLink = doc.createElement('a');
    hiddenLink.setAttribute('href', '#hidden');
    let hiddenVisible = false;
    const hiddenRectsSpy = vi
      .spyOn(hiddenLink, 'getClientRects')
      .mockImplementation(
        () => (hiddenVisible ? [new DOMRect(120, 90, 60, 18)] : []) as unknown as DOMRectList,
      );
    const hiddenSetAttr = vi.spyOn(hiddenLink, 'setAttribute');

    doc.body.append(firstLink, secondLink, hiddenLink);
    const contents = {
      window: { frameElement: frame },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: () => 'cfi',
    } as unknown as Contents;
    mockRendition.getContents.mockReturnValue([contents]);

    await prepareContents(contents);
    expect(firstLink.getAttribute('tabindex')).toBeNull();
    expect(secondLink.getAttribute('tabindex')).toBe('-1');
    expect(hiddenLink.getAttribute('tabindex')).toBe('-1');

    // Hidden link does not rewrite attributes or re-measure on intra-chapter turns.
    firstRectsSpy.mockClear();
    secondRectsSpy.mockClear();
    hiddenRectsSpy.mockClear();
    hiddenSetAttr.mockClear();

    container.scrollLeft = 300;
    frameRect.mockReturnValue(new DOMRect(-300, 0, 900, 400));
    session.syncVisibleColumnLinks();
    expect(hiddenRectsSpy).not.toHaveBeenCalled();
    expect(hiddenSetAttr).not.toHaveBeenCalled();
    expect(firstLink.getAttribute('tabindex')).toBe('-1');
    expect(secondLink.getAttribute('tabindex')).toBeNull();

    // Color-only mode switch does not invalidate cached geometry.
    session.applyAppearance({ ...defaultAppearance, mode: 'dark' });
    expect(firstRectsSpy).not.toHaveBeenCalled();

    // Font-size layout change invalidates layoutGeneration and re-measures links.
    container.scrollLeft = 0;
    frameRect.mockReturnValue(new DOMRect(0, 0, 900, 400));
    firstX = 340;
    secondX = 60;
    session.applyAppearance({ ...defaultAppearance, fontSize: 24 });
    expect(firstRectsSpy).toHaveBeenCalledOnce();
    expect(secondRectsSpy).toHaveBeenCalledOnce();
    expect(firstLink.getAttribute('tabindex')).toBe('-1');
    expect(secondLink.getAttribute('tabindex')).toBeNull();

    // ResizeObserver updates bucket width and re-indexes links for a wider viewport (500px).
    firstRectsSpy.mockClear();
    viewportRect.mockReturnValue(new DOMRect(0, 0, 500, 400));
    containerRect.mockReturnValue(new DOMRect(0, 0, 500, 400));
    frameRect.mockReturnValue(new DOMRect(0, 0, 1000, 400));
    resizeCallbacks[0]?.(
      [{ contentRect: { width: 500, height: 400 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    expect(firstRectsSpy).toHaveBeenCalledOnce();
    expect(firstLink.getAttribute('tabindex')).toBeNull();

    // Iframe expansion + hidden link becoming visible re-measures and restores tabindex.
    hiddenRectsSpy.mockClear();
    hiddenVisible = true;
    frameRect.mockReturnValue(new DOMRect(0, 0, 1500, 400));
    session.syncVisibleColumnLinks();
    expect(hiddenRectsSpy).toHaveBeenCalledOnce();
    expect(hiddenLink.getAttribute('tabindex')).toBeNull();
    expect(hiddenLink.hasAttribute('data-turnleaf-tabindex')).toBe(false);

    // Rendition resized event also increments layoutGeneration and re-indexes.
    firstRectsSpy.mockClear();
    firstX = 700;
    resized();
    expect(firstRectsSpy).toHaveBeenCalledOnce();
    expect(firstLink.getAttribute('tabindex')).toBe('-1');

    session.destroy();
    expect(firstLink.getAttribute('tabindex')).toBeNull();
    expect(secondLink.getAttribute('tabindex')).toBeNull();
    expect(hiddenLink.getAttribute('tabindex')).toBeNull();
  });

  it('syncs indexed column links incrementally across inset outer-margin viewports and fractional-DPR scrollLeft', async () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    mockBook.spine.sections = [{ href: 'chapter.xhtml', index: 0 }];
    const shell = document.createElement('main');
    shell.className = 'reader-shell';
    const viewport = document.createElement('div');
    viewport.className = 'reader-viewport';
    const container = document.createElement('div');
    container.className = 'epub-container';
    const frame = document.createElement('iframe');
    container.append(frame);
    viewport.append(container);
    shell.append(viewport);

    let insetLeft = 56;
    let viewportWidth = 278;
    const viewportHeight = 772;
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));
    vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(insetLeft, 8, viewportWidth, viewportHeight),
    );
    vi.spyOn(container, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(insetLeft, 8, viewportWidth, viewportHeight),
    );
    Object.defineProperty(container, 'clientWidth', {
      get: () => viewportWidth,
      configurable: true,
    });
    const frameRect = vi
      .spyOn(frame, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(insetLeft, 8, viewportWidth * 3, viewportHeight));

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, onLocation, vi.fn());
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const relocated = getRenditionListener('relocated');

    const doc = document.implementation.createHTMLDocument('inset-chapter');
    const col0Link = doc.createElement('a');
    col0Link.setAttribute('href', '#c0');
    let col0X = 24;
    const col0Rects = vi
      .spyOn(col0Link, 'getClientRects')
      .mockImplementation(() => [new DOMRect(col0X, 40, 64, 18)] as unknown as DOMRectList);

    const col1Link = doc.createElement('a');
    col1Link.setAttribute('href', '#c1');
    let col1X = 278 + 32;
    const col1Rects = vi
      .spyOn(col1Link, 'getClientRects')
      .mockImplementation(() => [new DOMRect(col1X, 40, 64, 18)] as unknown as DOMRectList);

    const col2Link = doc.createElement('a');
    col2Link.setAttribute('href', '#c2');
    const col2Rects = vi
      .spyOn(col2Link, 'getClientRects')
      .mockReturnValue([new DOMRect(278 * 2 + 32, 40, 64, 18)] as unknown as DOMRectList);
    const col2SetAttr = vi.spyOn(col2Link, 'setAttribute');

    doc.body.append(col0Link, col1Link, col2Link);
    const contents = {
      window: { frameElement: frame },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: () => 'cfi',
    } as unknown as Contents;
    mockRendition.getContents.mockReturnValue([contents]);

    await prepareContents(contents);
    expect(col0Link.getAttribute('tabindex')).toBeNull();
    expect(col1Link.getAttribute('tabindex')).toBe('-1');
    expect(col2Link.getAttribute('tabindex')).toBe('-1');

    col0Rects.mockClear();
    col1Rects.mockClear();
    col2Rects.mockClear();
    col2SetAttr.mockClear();

    // Live margin layout invalidates cached link measurements once.
    session.applyAppearance({ ...defaultAppearance, margin: 40 });
    expect(col0Rects).toHaveBeenCalledOnce();
    col0Rects.mockClear();
    col1Rects.mockClear();
    col2Rects.mockClear();
    col2SetAttr.mockClear();

    // Fractional-DPR subpixel scrollLeft (e.g. 2.625 DPR Android WebView) updates visible column incrementally
    // without calling getClientRects or rewriting offscreen column-2 tabindex.
    const subpixelScroll = 277.80950927734375;
    container.scrollLeft = subpixelScroll;
    frameRect.mockReturnValue(
      new DOMRect(insetLeft - subpixelScroll, 8, viewportWidth * 3, viewportHeight),
    );
    relocated({
      start: {
        cfi: 'epubcfi(/6/2!/4/2/6:0)',
        href: 'chapter.xhtml',
        index: 0,
        percentage: 0,
        displayed: { page: 1, total: 3 },
      },
    } as Location);

    expect(col0Rects).not.toHaveBeenCalled();
    expect(col1Rects).not.toHaveBeenCalled();
    expect(col2Rects).not.toHaveBeenCalled();
    expect(col2SetAttr).not.toHaveBeenCalled();
    expect(col0Link.getAttribute('tabindex')).toBe('-1');
    expect(col1Link.getAttribute('tabindex')).toBeNull();
    expect(col2Link.getAttribute('tabindex')).toBe('-1');
    expect(onLocation.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ pageIndex: 1, pageCount: 3 }),
    );

    // When CSS --reader-margin resizes .reader-viewport via ResizeObserver, bucket width updates and re-indexes.
    insetLeft = 24;
    viewportWidth = 342;
    container.scrollLeft = 0;
    col0X = 40;
    col1X = 300;
    frameRect.mockReturnValue(new DOMRect(insetLeft, 8, viewportWidth * 3, viewportHeight));
    resizeCallbacks[0]?.(
      [{ contentRect: { width: viewportWidth, height: viewportHeight } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );

    expect(col0Rects).toHaveBeenCalledOnce();
    expect(col1Rects).toHaveBeenCalledOnce();
    expect(col0Link.getAttribute('tabindex')).toBeNull();
    expect(col1Link.getAttribute('tabindex')).toBeNull();

    session.destroy();
  });

  it('waits for sanitization and positive viewport width before caching chapter links', async () => {
    let resolveStylesheet!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveStylesheet = resolve;
          }),
      ),
    );

    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const frame = document.createElement('iframe');
    container.append(frame);
    viewport.append(container);

    let currentViewportWidth = 0;
    vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, currentViewportWidth, 400),
    );
    vi.spyOn(container, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, 0, currentViewportWidth, 400),
    );
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 900, 400));

    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn(), vi.fn());
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const registerSelection = mockRendition.hooks.content.register.mock.calls[1]?.[0];

    const doc = new DOMParser().parseFromString(
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="http://localhost/_capacitor_file/books/book.epub/OEBPS/" /><link rel="stylesheet" href="styles/book.css" /></head><body>
        <a id="safe-visible" href="#fn-1">Safe visible</a>
        <a id="safe-offscreen" href="#fn-2">Safe offscreen</a>
        <a id="unsafe-remote" href="https://attacker.example/phish">Unsafe remote</a>
      </body></html>`,
      'application/xhtml+xml',
    );
    const safeVisible = doc.getElementById('safe-visible')!;
    const safeOffscreen = doc.getElementById('safe-offscreen')!;
    const unsafeRemote = doc.getElementById('unsafe-remote')!;
    vi.spyOn(safeVisible, 'getClientRects').mockReturnValue([
      new DOMRect(20, 20, 60, 18),
    ] as unknown as DOMRectList);
    vi.spyOn(safeOffscreen, 'getClientRects').mockReturnValue([
      new DOMRect(420, 20, 60, 18),
    ] as unknown as DOMRectList);
    vi.spyOn(unsafeRemote, 'getClientRects').mockReturnValue([
      new DOMRect(440, 50, 60, 18),
    ] as unknown as DOMRectList);

    const contents = {
      window: {
        frameElement: frame,
        getSelection: () => ({ isCollapsed: true, rangeCount: 0, toString: () => '' }),
      },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: () => 'cfi',
    } as unknown as Contents;
    mockRendition.getContents.mockReturnValue([contents]);

    // Start prepareContents (suspends awaiting stylesheet fetch) while selection hook runs immediately.
    const preparePromise = prepareContents(contents);
    registerSelection(contents);
    currentViewportWidth = 300;
    session.syncVisibleColumnLinks();

    // While sanitizeEpubDocument is still running, links must not be indexed yet.
    expect(safeOffscreen.hasAttribute('tabindex')).toBe(false);
    expect(unsafeRemote.hasAttribute('data-turnleaf-tabindex')).toBe(false);

    // Pause at zero viewport width right as sanitization finishes: attributes remain untouched.
    currentViewportWidth = 0;
    resolveStylesheet(new Response('body { margin: 0; }', { status: 200 }));
    await preparePromise;

    expect(unsafeRemote.hasAttribute('href')).toBe(false);
    // Remote http(s) links become inert external links that open only after confirmation.
    expect(unsafeRemote.getAttribute('data-turnleaf-external-href')).toBe(
      'https://attacker.example/phish',
    );
    expect(unsafeRemote.getAttribute('tabindex')).toBe('0');
    expect(safeOffscreen.hasAttribute('tabindex')).toBe(false);
    expect(safeOffscreen.hasAttribute('data-turnleaf-tabindex')).toBe(false);

    // Once viewport width becomes positive, lazy sync caches only sanitized links and scopes offscreen tabindex.
    currentViewportWidth = 300;
    session.syncVisibleColumnLinks();
    expect(safeVisible.getAttribute('tabindex')).toBeNull();
    expect(safeOffscreen.getAttribute('tabindex')).toBe('-1');
    expect(unsafeRemote.getAttribute('tabindex')).toBe('-1');
    expect(unsafeRemote.getAttribute('data-turnleaf-tabindex')).toBe('0');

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

  it('resolves all four tap-zone presets in LTR and RTL and keeps swipes active when tap zones are disabled', async () => {
    // right-handed LTR & RTL
    expect(resolveReaderTapZone(0.2, 0.5, 'ltr', 'right-handed')).toBe('previous');
    expect(resolveReaderTapZone(0.4, 0.5, 'ltr', 'right-handed')).toBe('center');
    expect(resolveReaderTapZone(0.4, 0.7, 'ltr', 'right-handed')).toBe('next');
    expect(resolveReaderTapZone(0.8, 0.5, 'ltr', 'right-handed')).toBe('next');
    expect(resolveReaderTapZone(0.2, 0.5, 'rtl', 'right-handed')).toBe('next');
    expect(resolveReaderTapZone(0.5, 0.5, 'rtl', 'right-handed')).toBe('center');
    expect(resolveReaderTapZone(0.8, 0.5, 'rtl', 'right-handed')).toBe('previous');

    // left-handed LTR & RTL (mirrors horizontal boundaries)
    expect(resolveReaderTapZone(0.2, 0.5, 'ltr', 'left-handed')).toBe('next');
    expect(resolveReaderTapZone(0.5, 0.5, 'ltr', 'left-handed')).toBe('center');
    expect(resolveReaderTapZone(0.5, 0.7, 'ltr', 'left-handed')).toBe('next');
    expect(resolveReaderTapZone(0.8, 0.5, 'ltr', 'left-handed')).toBe('previous');
    expect(resolveReaderTapZone(0.2, 0.5, 'rtl', 'left-handed')).toBe('previous');
    expect(resolveReaderTapZone(0.4, 0.5, 'rtl', 'left-handed')).toBe('center');
    expect(resolveReaderTapZone(0.4, 0.7, 'rtl', 'left-handed')).toBe('next');
    expect(resolveReaderTapZone(0.8, 0.5, 'rtl', 'left-handed')).toBe('next');

    // top-bottom LTR & RTL (vertical bands do not invert in RTL)
    for (const dir of ['ltr', 'rtl'] as const) {
      expect(resolveReaderTapZone(0.1, 0.29, dir, 'top-bottom')).toBe('previous');
      expect(resolveReaderTapZone(0.9, 0.3, dir, 'top-bottom')).toBe('center');
      expect(resolveReaderTapZone(0.5, 0.7, dir, 'top-bottom')).toBe('center');
      expect(resolveReaderTapZone(0.1, 0.71, dir, 'top-bottom')).toBe('next');
    }

    // left-right: full-height 35/30/35 columns, ignoring the vertical position
    for (const yRatio of [0.05, 0.5, 0.95]) {
      expect(resolveReaderTapZone(0, yRatio, 'ltr', 'left-right')).toBe('previous');
      expect(resolveReaderTapZone(0.34, yRatio, 'ltr', 'left-right')).toBe('previous');
      expect(resolveReaderTapZone(0.35, yRatio, 'ltr', 'left-right')).toBe('center');
      expect(resolveReaderTapZone(0.65, yRatio, 'ltr', 'left-right')).toBe('center');
      expect(resolveReaderTapZone(0.66, yRatio, 'ltr', 'left-right')).toBe('next');
      expect(resolveReaderTapZone(1, yRatio, 'ltr', 'left-right')).toBe('next');
      // RTL page progression swaps the outer columns, like the right-handed layout
      expect(resolveReaderTapZone(0, yRatio, 'rtl', 'left-right')).toBe('next');
      expect(resolveReaderTapZone(0.34, yRatio, 'rtl', 'left-right')).toBe('next');
      expect(resolveReaderTapZone(0.35, yRatio, 'rtl', 'left-right')).toBe('center');
      expect(resolveReaderTapZone(0.65, yRatio, 'rtl', 'left-right')).toBe('center');
      expect(resolveReaderTapZone(0.66, yRatio, 'rtl', 'left-right')).toBe('previous');
      expect(resolveReaderTapZone(1, yRatio, 'rtl', 'left-right')).toBe('previous');
    }

    // disabled LTR & RTL (every tap toggles controls)
    for (const dir of ['ltr', 'rtl'] as const) {
      expect(resolveReaderTapZone(0.05, 0.1, dir, 'disabled')).toBe('center');
      expect(resolveReaderTapZone(0.5, 0.5, dir, 'disabled')).toBe('center');
      expect(resolveReaderTapZone(0.95, 0.9, dir, 'disabled')).toBe('center');
    }

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 600));
    const frame = document.createElement('iframe');
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 600));
    const doc = document.implementation.createHTMLDocument('chapter');
    const contents = {
      document: doc,
      window: {
        frameElement: frame,
        innerWidth: 400,
        getSelection: () => ({ isCollapsed: true }),
      },
    } as unknown as Contents;
    const onTap = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(
      viewport,
      null,
      null,
      null,
      { ...defaultAppearance, tapZones: 'left-handed' },
      vi.fn(),
      onTap,
    );
    const click = getRenditionListener('click');
    const touchstart = getRenditionListener('touchstart');
    const touchmove = getRenditionListener('touchmove');
    const touchend = getRenditionListener('touchend');

    // Left-handed LTR: left taps advance, right taps go back
    click(new MouseEvent('click', { clientX: 60, clientY: 300 }), contents);
    click(new MouseEvent('click', { clientX: 340, clientY: 300 }), contents);
    expect(onTap.mock.calls).toEqual([['next'], ['previous']]);

    // Switching to top-bottom updates content taps immediately
    onTap.mockClear();
    session.applyAppearance({ ...defaultAppearance, tapZones: 'top-bottom' });
    click(new MouseEvent('click', { clientX: 200, clientY: 100 }), contents);
    click(new MouseEvent('click', { clientX: 200, clientY: 300 }), contents);
    click(new MouseEvent('click', { clientX: 200, clientY: 500 }), contents);
    expect(onTap.mock.calls).toEqual([['previous'], ['center'], ['next']]);

    // Switching to left-right uses full-height columns (bottom center toggles the menu)
    onTap.mockClear();
    session.applyAppearance({ ...defaultAppearance, tapZones: 'left-right' });
    click(new MouseEvent('click', { clientX: 60, clientY: 550 }), contents);
    click(new MouseEvent('click', { clientX: 200, clientY: 550 }), contents);
    click(new MouseEvent('click', { clientX: 340, clientY: 550 }), contents);
    expect(onTap.mock.calls).toEqual([['previous'], ['center'], ['next']]);

    // Switching to disabled routes all taps to center while swipes still turn pages
    onTap.mockClear();
    session.applyAppearance({ ...defaultAppearance, tapZones: 'disabled' });
    click(new MouseEvent('click', { clientX: 40, clientY: 300 }), contents);
    click(new MouseEvent('click', { clientX: 360, clientY: 300 }), contents);
    expect(onTap.mock.calls).toEqual([['center'], ['center']]);

    onTap.mockClear();
    touchstart(
      {
        touches: [{ identifier: 1, clientX: 260, clientY: 300 }],
        timeStamp: 100,
        defaultPrevented: false,
        target: doc.body,
      },
      contents,
    );
    touchmove(
      {
        touches: [{ identifier: 1, clientX: 180, clientY: 302 }],
        timeStamp: 160,
      },
      contents,
    );
    touchend(
      {
        touches: [],
        changedTouches: [{ identifier: 1, clientX: 160, clientY: 304 }],
        timeStamp: 210,
        defaultPrevented: false,
      },
      contents,
    );
    expect(onTap.mock.calls).toEqual([['next']]);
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
      relocated(location('stale-page-cfi'));
      expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');
      await vi.advanceTimersByTimeAsync(0);
      relocated(location('footnote-cfi'));
      expect(onLocation.mock.calls.at(-1)?.[1]).toBe('link');
      expect(onLocation.mock.calls.at(-1)?.[2]).toEqual({
        cfi: 'after-drag-cfi',
        href: 'chapter.xhtml',
        linkCfi: 'cfi',
        linkHref: '#footnote',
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
      await vi.advanceTimersByTimeAsync(0);
      relocated(location('footnote-2-cfi'));
      expect(onLocation.mock.calls.at(-1)?.[1]).toBe('link');
      expect(onLocation.mock.calls.at(-1)?.[2]).toEqual({
        cfi: 'footnote-cfi',
        href: 'chapter.xhtml',
        linkCfi: 'cfi',
        linkHref: '#footnote',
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
      'padding-top: 0.5rem !important; padding-bottom: 0px !important; box-sizing: border-box; touch-action: pan-y;',
    );
    expect(styleEl?.textContent).toContain(
      'a[href], a[data-turnleaf-external-href] { color: #1943ba !important; text-decoration: underline !important; text-decoration-line: underline !important; text-underline-offset: 0.15em; }',
    );
    expect(styleEl?.textContent).toContain(
      'a[href], a[href] *, a[data-turnleaf-external-href], a[data-turnleaf-external-href] * { color: #1943ba !important; background-color: transparent !important; background-image: none !important; }',
    );
    expect(styleEl?.textContent).toContain(
      'a[href]:link, a[href]:visited, a[href]:hover, a[href]:active { color: #1943ba !important; text-decoration: underline !important; text-decoration-line: underline !important; }',
    );
    expect(styleEl?.textContent).toContain(
      'a:not([href]):not([data-turnleaf-external-href]) { color: inherit !important; text-decoration: none !important; text-decoration-line: none !important; }',
    );
    expect(styleEl?.textContent).toContain(
      'a[href]:focus-visible, area[href]:focus-visible, [tabindex]:not(body):focus-visible { outline: 3px solid #111827 !important; outline-offset: 2px !important; box-shadow: 0 0 0 2px #ffffff !important; border-radius: 2px; }',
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
      'a[href], a[data-turnleaf-external-href] { color: #93c5fd !important; text-decoration: underline !important; text-decoration-line: underline !important; text-underline-offset: 0.15em; }',
    );
    expect(styleEl?.textContent).toContain(
      'a[href], a[href] *, a[data-turnleaf-external-href], a[data-turnleaf-external-href] * { color: #93c5fd !important; background-color: transparent !important; background-image: none !important; }',
    );
    expect(styleEl?.textContent).toContain(
      'a[href]:link, a[href]:visited, a[href]:hover, a[href]:active { color: #93c5fd !important; text-decoration: underline !important; text-decoration-line: underline !important; }',
    );
    expect(styleEl?.textContent).toContain(
      'a:not([href]):not([data-turnleaf-external-href]) { color: inherit !important; text-decoration: none !important; text-decoration-line: none !important; }',
    );
    expect(styleEl?.textContent).toContain(
      'a[href]:focus-visible, area[href]:focus-visible, [tabindex]:not(body):focus-visible { outline: 3px solid #f4f4f5 !important; outline-offset: 2px !important; box-shadow: 0 0 0 2px #09090b !important; border-radius: 2px; }',
    );
    expect(mockRendition.themes.register).not.toHaveBeenCalled();
    expect(mockRendition.themes.select).not.toHaveBeenCalled();
    expect(mockRendition.display).not.toHaveBeenCalled();

    for (const theme of skeletonThemes) {
      const lightBg = parseCssColor(cssColorToHex(themeTokens[theme].surfaceLight)!)!;
      const darkBg = parseCssColor(cssColorToHex(themeTokens[theme].surfaceDark)!)!;
      expect(contrastRatio(darkBg, lightBg), `focus outline contrast for ${theme}`).toBeGreaterThan(
        6.45,
      );
    }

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

  it('skips theme updates and CFI reflow for non-layout appearance toggles', async () => {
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
      { progressBar: false },
      { keepAwake: true },
      { volumeButtons: true },
      { invertHardwareButtons: true },
      { tapZones: 'left-handed' },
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

  it('inverts hardware page-turn directions only when invert is enabled', () => {
    expect(resolveReaderHardwareAction('previous')).toBe('previous');
    expect(resolveReaderHardwareAction('next')).toBe('next');
    expect(resolveReaderHardwareAction('previous', false)).toBe('previous');
    expect(resolveReaderHardwareAction('next', false)).toBe('next');
    expect(resolveReaderHardwareAction('previous', true)).toBe('next');
    expect(resolveReaderHardwareAction('next', true)).toBe('previous');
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

  it('maps keyboard navigation across RTL horizontal, LTR vertical, and RTL vertical modes', () => {
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowLeft' }), {
        direction: 'rtl',
        axis: 'horizontal',
      }),
    ).toBe('next');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowRight' }), {
        direction: 'rtl',
        axis: 'horizontal',
      }),
    ).toBe('previous');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowDown' }), {
        direction: 'rtl',
        axis: 'horizontal',
      }),
    ).toBe('next');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowUp' }), {
        direction: 'rtl',
        axis: 'horizontal',
      }),
    ).toBe('previous');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: ' ', shiftKey: true }), {
        direction: 'rtl',
        axis: 'horizontal',
      }),
    ).toBe('previous');

    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowDown' }), {
        direction: 'ltr',
        axis: 'vertical',
      }),
    ).toBe('next');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowUp' }), {
        direction: 'ltr',
        axis: 'vertical',
      }),
    ).toBe('previous');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowLeft' }), {
        direction: 'ltr',
        axis: 'vertical',
      }),
    ).toBe('previous');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowRight' }), {
        direction: 'ltr',
        axis: 'vertical',
      }),
    ).toBe('next');

    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowLeft' }), {
        direction: 'rtl',
        axis: 'vertical',
      }),
    ).toBe('next');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowRight' }), {
        direction: 'rtl',
        axis: 'vertical',
      }),
    ).toBe('previous');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowDown' }), {
        direction: 'rtl',
        axis: 'vertical',
      }),
    ).toBe('next');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'ArrowUp' }), {
        direction: 'rtl',
        axis: 'vertical',
      }),
    ).toBe('previous');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'PageUp' }), {
        direction: 'rtl',
        axis: 'vertical',
      }),
    ).toBe('previous');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: 'PageDown' }), {
        direction: 'rtl',
        axis: 'vertical',
      }),
    ).toBe('next');
    expect(
      resolveReaderKeyboardAction(new KeyboardEvent('keydown', { key: ' ' }), {
        direction: 'rtl',
        axis: 'vertical',
      }),
    ).toBe('next');
  });

  it('inverts left and right tap zones for RTL books while preserving center controls', async () => {
    mockBook.packaging = { navPath: '', ncxPath: '', metadata: { direction: 'rtl' } };
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 0, 300, 400));
    const frame = document.createElement('iframe');
    const frameRect = vi.spyOn(frame, 'getBoundingClientRect');
    const contents = {
      window: { frameElement: frame, innerWidth: 1200, getSelection: () => null },
    } as unknown as Contents;
    const onTap = vi.fn();
    const session = new ReaderSession('rtl-book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), onTap);
    const click = getRenditionListener('click');

    for (const offset of [0, 300, 600, 900]) {
      frameRect.mockReturnValue(new DOMRect(20 - offset, 0, 1200, 400));
      for (const x of [20, 150, 280]) {
        click(new MouseEvent('click', { clientX: offset + x, clientY: 100 }), contents);
      }
    }

    expect(onTap.mock.calls).toEqual(
      Array.from({ length: 4 }, () => [['next'], ['center'], ['previous']]).flat(),
    );
    session.destroy();
  });

  it('reports spine direction and section writing-mode axis on each relocation', async () => {
    mockBook.packaging = { navPath: '', ncxPath: '', metadata: { direction: 'rtl' } };
    const verticalDoc = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><style>body { writing-mode: vertical-rl; }</style></head><body><p>縦書きの本文</p></body></html>',
      'application/xhtml+xml',
    );
    const horizontalDoc = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>あとがき</p></body></html>',
      'application/xhtml+xml',
    );
    mockRendition.getContents.mockReturnValue([{ document: verticalDoc }]);

    const onLocation = vi.fn();
    const session = new ReaderSession('vertical-rtl.epub');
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
    relocated({
      start: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        displayed: { page: 1, total: 5 },
      },
    });

    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        direction: 'rtl',
        axis: 'vertical',
      }),
      'restore',
    );
    expect(verticalDoc.documentElement.getAttribute('style')).toContain(
      'writing-mode: vertical-rl',
    );

    mockRendition.getContents.mockReturnValue([{ document: horizontalDoc }]);
    relocated({
      start: {
        href: 'second.xhtml',
        index: 1,
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        displayed: { page: 1, total: 2 },
      },
    });

    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        direction: 'rtl',
        axis: 'horizontal',
      }),
      'restore',
    );
    session.destroy();
  });

  it('mirrors vertical body writing-mode onto html after stylesheet sanitization', async () => {
    const cssDataUri =
      'data:text/css,' +
      encodeURIComponent(
        'body { -epub-writing-mode: vertical-rl; font-family: "Hiragino Mincho ProN", serif; }',
      );
    const doc = new DOMParser().parseFromString(
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="${cssDataUri}" /></head><body><p>第一章</p></body></html>`,
      'application/xhtml+xml',
    );

    await sanitizeEpubDocument(doc);

    expect(doc.querySelector('meta[http-equiv="Content-Security-Policy"]')).not.toBeNull();
    expect(doc.documentElement.getAttribute('style')).toContain('writing-mode: vertical-rl');
    expect(syncDocumentWritingMode(doc)).toBe('vertical-rl');

    const horizontalDoc = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Horizontal text</p></body></html>',
      'application/xhtml+xml',
    );
    await sanitizeEpubDocument(horizontalDoc);
    expect(horizontalDoc.documentElement.getAttribute('style')).toBeNull();
  });

  it('falls back to archived EPUB stylesheets when CSP blocks blob: stylesheet fetches', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Refused to connect to blob: URL under CSP connect-src');
      }),
    );

    const blobCssUrl = 'blob:http://localhost:5173/css-vertical-uuid';
    const bookWithArchive = mockBook as typeof mockBook & {
      archive?: { getText: (path: string) => Promise<string> };
      resources?: {
        urls: string[];
        replacementUrls: string[];
        substitute: (content: string) => string;
      };
      resolve?: (path: string) => string;
    };
    bookWithArchive.packaging = { navPath: '', ncxPath: '', metadata: { direction: 'rtl' } };
    bookWithArchive.resources = {
      urls: ['styles.css'],
      replacementUrls: [blobCssUrl],
      substitute: (content) => content,
    };
    bookWithArchive.resolve = (path) => `/OEBPS/${path}`;
    bookWithArchive.archive = {
      getText: vi.fn(
        async () => 'body { writing-mode: vertical-rl; font-family: "Noto Serif CJK JP", serif; }',
      ),
    };

    try {
      const session = new ReaderSession('vertical.epub');
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );

      const contentHook = mockRendition.hooks.content.register.mock.calls[0]?.[0] as (
        contents: unknown,
      ) => Promise<void>;
      const doc = new DOMParser().parseFromString(
        `<html xmlns="http://www.w3.org/1999/xhtml"><head><base href="http://localhost:5173/OEBPS/chapter-1.xhtml" /><link rel="stylesheet" href="${blobCssUrl}" /></head><body><p>縦書き</p></body></html>`,
        'application/xhtml+xml',
      );
      await contentHook({ document: doc });

      expect(bookWithArchive.archive.getText).toHaveBeenCalledWith('/OEBPS/styles.css');
      expect(doc.querySelector('style')?.textContent).toContain('writing-mode: vertical-rl');
      expect(doc.documentElement.getAttribute('style')).toContain('writing-mode: vertical-rl');
      session.destroy();
    } finally {
      delete bookWithArchive.archive;
      delete bookWithArchive.resources;
      delete bookWithArchive.resolve;
    }
  });

  it('defers initial link measurement until styled view expansion completes during view.display', async () => {
    mockBook.spine.sections = [{ href: 'chapter.xhtml', index: 0 }];
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const frame = document.createElement('iframe');
    container.append(frame);
    viewport.append(container);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));
    let frameWidth = 390;
    vi.spyOn(frame, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(-container.scrollLeft, 0, frameWidth, 844),
    );

    const doc = document.implementation.createHTMLDocument('styled-chapter');
    const page1Link = doc.createElement('a');
    page1Link.setAttribute('href', '#fn-1');
    page1Link.textContent = '[1]';
    const page2Link = doc.createElement('a');
    page2Link.setAttribute('href', '#fn-2');
    page2Link.textContent = '[2]';
    doc.body.append(page1Link, page2Link);

    let expanded = false;
    let getClientRectsCalls = 0;
    vi.spyOn(page1Link, 'getClientRects').mockImplementation(() => {
      getClientRectsCalls += 1;
      return [new DOMRect(32, 48, 40, 18)] as unknown as DOMRectList;
    });
    vi.spyOn(page2Link, 'getClientRects').mockImplementation(() => {
      getClientRectsCalls += 1;
      return [new DOMRect(expanded ? 422 : 120, 48, 40, 18)] as unknown as DOMRectList;
    });

    const contents = {
      window: { frameElement: frame },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: () => 'cfi',
    } as unknown as Contents;

    const renditionWithManager = mockRendition as typeof mockRendition & {
      manager?: {
        rendered: boolean;
        createView: () => {
          contents: Contents;
          displayed: boolean;
          display: () => Promise<void>;
          expand: () => void;
        };
      };
    };

    try {
      renditionWithManager.manager = {
        rendered: true,
        createView: () => {
          const view = {
            contents,
            displayed: true,
            display: async () => {},
            expand: () => {
              expanded = true;
              frameWidth = 780;
            },
          };
          return view;
        },
      };

      mockRendition.display.mockImplementationOnce(async () => {
        const view = renditionWithManager.manager!.createView();
        mockRendition.getContents.mockReturnValue([contents]);
        const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
        const rendered = getRenditionListener('rendered');
        const displayPromise = view.display();
        await Promise.resolve();
        await prepareContents(contents);
        await displayPromise;
        rendered();
      });

      const session = new ReaderSession('book.epub');
      await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());

      expect(expanded).toBe(true);
      expect(getClientRectsCalls).toBe(2);
      expect(page1Link.getAttribute('tabindex')).toBeNull();
      expect(page2Link.getAttribute('tabindex')).toBe('-1');

      const activeView = {
        contents,
        displayed: true,
        expand: () => {
          // Reflows page2Link onto column 0 while total frameWidth stays 780px (2 columns).
          expanded = false;
        },
      };
      (
        renditionWithManager as typeof renditionWithManager & {
          views?: () => (typeof activeView)[];
        }
      ).views = () => [activeView];

      const relocated = getRenditionListener('relocated');
      relocated(location('page-1-cfi'));

      getClientRectsCalls = 0;
      session.applyAppearance({ ...defaultAppearance, fontSize: 22 });
      await Promise.resolve();

      // Measured once after expandActiveViews (not wasted before expansion) even with unchanged frameWidth.
      expect(getClientRectsCalls).toBe(2);
      expect(page1Link.getAttribute('tabindex')).toBeNull();
      expect(page2Link.getAttribute('tabindex')).toBeNull();

      // Deferred reflowPending during in-flight navigation also re-indexes after expandActiveViews.
      let resolveNext!: () => void;
      mockRendition.next.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveNext = resolve;
          }),
      );
      const nextPromise = session.next();
      session.applyAppearance({ ...defaultAppearance, fontSize: 26 });

      activeView.expand = () => {
        // Reflows page2Link back onto column 1 while frameWidth remains 780px.
        expanded = true;
      };
      getClientRectsCalls = 0;
      resolveNext();
      await nextPromise;
      relocated(location('page-2-cfi'));
      await Promise.resolve();

      expect(getClientRectsCalls).toBe(2);
      expect(page1Link.getAttribute('tabindex')).toBeNull();
      expect(page2Link.getAttribute('tabindex')).toBe('-1');

      session.destroy();
    } finally {
      delete renditionWithManager.manager;
      delete (renditionWithManager as { views?: unknown }).views;
    }
  });

  it('does not let a delayed initial rAF relocation steal user navigation origin from next()', async () => {
    const queuedTasks: Array<() => Promise<unknown> | unknown> = [];
    const renditionWithQueue = mockRendition as typeof mockRendition & {
      q?: { enqueue: (task: () => Promise<unknown> | unknown) => Promise<unknown> };
    };
    let activeLocation: Location | undefined;
    mockRendition.currentLocation.mockImplementation(() => activeLocation);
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
        expect.objectContaining({
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          percentage: 1,
          atLinearEnd: true,
        }),
        'page',
      );

      // Subsequent 2-rAF reportLocation() for Chapter 2 reports idempotent 'restore'.
      relocated(chapterTwoLocation);
      expect(onLocation).toHaveBeenLastCalledWith(
        expect.objectContaining({
          cfi: 'epubcfi(/6/4!/4/2/1:0)',
          percentage: 1,
          atLinearEnd: true,
        }),
        'restore',
      );

      session.destroy();
    } finally {
      mockRendition.next = vi.fn(async () => {});
      mockRendition.currentLocation = vi.fn((): Location | undefined => undefined);
      delete renditionWithQueue.q;
    }
  });

  it('queues premature ResizeObserver callbacks until rendition manager and initial display are ready', async () => {
    const resizeObserver = stubResizeObserver();

    let resolveStarted!: () => void;
    const originalStarted = mockRendition.started;
    const renditionWithManager = mockRendition as typeof mockRendition & {
      manager?: { stage?: object; rendered?: boolean } | undefined;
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
    mockRendition.currentLocation.mockImplementation(() =>
      renditionWithManager.manager?.rendered ? chapterOneLocation : undefined,
    );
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
      mockRendition.currentLocation = vi.fn((): Location | undefined => undefined);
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
      expect(css).toContain(
        'a[href]:link, a[href]:visited, a[href]:hover, a[href]:active { color:',
      );
      expect(css).toContain('text-decoration-line: underline !important;');
      expect(css).toContain(
        'a:not([href]):not([data-turnleaf-external-href]) { color: inherit !important; text-decoration: none !important; text-decoration-line: none !important; }',
      );
      expect(css).toContain(
        'a[href]:focus-visible, area[href]:focus-visible, [tabindex]:not(body):focus-visible { outline: 3px solid',
      );
      expect(css).toContain('box-shadow: 0 0 0 2px');

      const linkMatch = css.match(
        /\na\[href\], a\[data-turnleaf-external-href\] \{ color:\s*([^;!]+?)\s*!important;/,
      );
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

  it('maps bundled font presets, omits body font-family for publisher, and awaits document.fonts.load before preserveCfi', async () => {
    await warmReaderFontAssets('book');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([0x77, 0x4f, 0x46, 0x32]), { status: 200 })),
    );
    expect(getCachedReaderFontCss('book')).toBeNull();
    let blobId = 0;
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      blobId += 1;
      return `blob:http://localhost/session-font-${blobId}`;
    });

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
    let resolveFontLoad!: () => void;
    const fontsLoad = vi.fn(() => Promise.resolve([]));
    Object.defineProperty(doc, 'fonts', {
      value: { load: fontsLoad },
      configurable: true,
    });
    const contents = {
      window: { frameElement: document.createElement('iframe') },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: () => 'cfi',
    } as unknown as Contents;

    mockRendition.setContents([contents]);
    await prepareContents(contents);

    const injectedStyle = doc.querySelector('style[data-turnleaf-fonts]');
    expect(injectedStyle).not.toBeNull();
    expect(injectedStyle?.textContent).toContain("font-family: 'Literata Variable';");
    expect(injectedStyle?.textContent).toContain('blob:http://localhost/');
    expect(doc.getElementById('epubjs-inserted-css-turnleaf')?.textContent).toContain(
      "font-family: 'Literata Variable'",
    );
    expect(fontsLoad).toHaveBeenCalledWith('18px "Literata Variable"');

    relocated({
      start: {
        href: 'first.xhtml',
        index: 0,
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        displayed: { page: 1, total: 4 },
      },
    });
    mockRendition.display.mockClear();

    // Gate document.fonts.load to verify preserveCfi waits until font decoding settles.
    fontsLoad.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFontLoad = () => resolve([]);
        }),
    );

    session.applyAppearance({ ...defaultAppearance, fontFamily: 'dyslexic', fontSize: 20 });

    expect(doc.getElementById('epubjs-inserted-css-turnleaf')?.textContent).toContain(
      "font-family: 'OpenDyslexic'",
    );
    expect(mockRendition.display).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      expect(fontsLoad).toHaveBeenCalledWith('20px "OpenDyslexic"');
    });
    expect(doc.querySelector('style[data-turnleaf-fonts]')?.textContent).toContain(
      "font-family: 'OpenDyslexic';",
    );
    expect(mockRendition.display).not.toHaveBeenCalled();

    resolveFontLoad();
    await vi.waitFor(() => {
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('epubcfi(/6/2!/4/2/1:0)');
    });

    session.applyAppearance({
      ...defaultAppearance,
      fontFamily: 'dyslexic',
      fontSize: 20,
      publisherStyles: false,
    });
    const activeFontStyle = doc.querySelector<HTMLStyleElement>('style[data-turnleaf-fonts]');
    expect(activeFontStyle?.disabled).toBe(false);
    expect(activeFontStyle?.getAttribute('media')).toBeNull();
    session.applyAppearance({
      ...defaultAppearance,
      fontFamily: 'dyslexic',
      fontSize: 20,
      publisherStyles: true,
    });

    // Selecting publisher omits body font-family override and removes app font @font-face rules.
    mockRendition.display.mockClear();
    session.applyAppearance({ ...defaultAppearance, fontFamily: 'publisher', fontSize: 20 });

    expect(doc.getElementById('epubjs-inserted-css-turnleaf')?.textContent).not.toContain(
      'font-family:',
    );
    expect(doc.querySelector('style[data-turnleaf-fonts]')).toBeNull();
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('epubcfi(/6/2!/4/2/1:0)');

    createObjectUrlSpy.mockRestore();
    session.destroy();
  });

  it('re-anchors a late font reflow to the shown search hit instead of the page start, until the reader turns the page', async () => {
    await warmReaderFontAssets('book');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([0x77, 0x4f, 0x46, 0x32]), { status: 200 })),
    );
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:http://localhost/search-font');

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
    Object.defineProperty(doc, 'fonts', {
      value: { load: vi.fn(() => Promise.resolve([])) },
      configurable: true,
    });
    const contents = {
      window: { frameElement: document.createElement('iframe') },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: () => 'cfi',
    } as unknown as Contents;
    mockRendition.setContents([contents]);
    await prepareContents(contents);

    const readingPage = 'epubcfi(/6/2!/4/2/1:0)';
    const pageStart = 'epubcfi(/6/2!/4/12/1:0)';
    const hit = 'epubcfi(/6/2!/4/14,/1:3,/1:10)';
    relocated({
      start: { href: 'first.xhtml', index: 0, cfi: readingPage, displayed: { page: 1, total: 6 } },
    });

    await expect(session.displayCfi(hit, 'search')).resolves.toBe(true);
    relocated({
      start: { href: 'first.xhtml', index: 0, cfi: pageStart, displayed: { page: 3, total: 6 } },
    });
    session.setSearchHighlight(hit);
    mockRendition.display.mockClear();

    session.applyAppearance({ ...defaultAppearance, fontFamily: 'dyslexic', fontSize: 20 });
    await vi.waitFor(() => {
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(hit);
    });

    // Turning the page moves the reader on, so later reflows keep the page start again.
    await session.next();
    relocated({
      start: { href: 'first.xhtml', index: 0, cfi: pageStart, displayed: { page: 4, total: 6 } },
    });
    mockRendition.display.mockClear();
    session.applyAppearance({ ...defaultAppearance, fontFamily: 'sans', fontSize: 20 });
    await vi.waitFor(() => {
      expect(mockRendition.display).toHaveBeenCalled();
    });
    expect(mockRendition.display).not.toHaveBeenCalledWith(hit);

    session.destroy();
  });

  it.each(['return', 'search'] as const)(
    'keeps a return (%s display) on the pre-search page when the dock closing resizes the reader before epub.js reports it',
    async (returnOrigin) => {
      const resizeObserver = stubResizeObserver();
      const viewport = document.createElement('div');
      let viewportHeight = 600;
      vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(0, 0, 400, viewportHeight),
      );

      const session = new ReaderSession('book.epub');
      await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
      const relocated = getRenditionListener('relocated');

      const origin = 'epubcfi(/6/2!/4/2/1:0)';
      const hitPage = 'epubcfi(/6/2!/4/12/1:0)';
      const hit = 'epubcfi(/6/2!/4/14,/1:3,/1:10)';
      relocated({
        start: { href: 'first.xhtml', index: 0, cfi: origin, displayed: { page: 1, total: 6 } },
      });
      await expect(session.displayCfi(hit, 'search')).resolves.toBe(true);
      relocated({
        start: { href: 'first.xhtml', index: 0, cfi: hitPage, displayed: { page: 3, total: 6 } },
      });
      session.setSearchHighlight(hit);

      // Return: the display resolves, but epub.js reports the new page a frame later, so
      // rendition.location still points at the hit's page. Closing the search dock resizes
      // the reader inside that gap; an unanchored resize makes epub.js re-display
      // rendition.location, i.e. snap back to the hit.
      await expect(session.displayCfi(origin, returnOrigin)).resolves.toBe(true);
      mockRendition.display.mockClear();
      viewportHeight = 680;
      resizeObserver.trigger(400, 680);
      await new Promise((resolve) => setTimeout(resolve, 50));
      relocated({
        start: { href: 'first.xhtml', index: 0, cfi: origin, displayed: { page: 1, total: 6 } },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(mockRendition.resize).toHaveBeenCalledWith(400, 680, origin);
      expect(mockRendition.display).not.toHaveBeenCalledWith(hit);
      expect(mockRendition.display).not.toHaveBeenCalledWith(hitPage);

      session.destroy();
    },
  );

  it('displays a search hit again when epub.js lands on a page that does not contain it', async () => {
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
    const hit = 'epubcfi(/6/4!/4/10/1:3)';
    const page = (startCfi: string, endCfi: string) =>
      ({
        start: {
          cfi: startCfi,
          href: 'second.xhtml',
          index: 1,
          displayed: { page: 1, total: 4 },
        },
        end: { cfi: endCfi, href: 'second.xhtml', index: 1, displayed: { page: 1, total: 4 } },
      }) as unknown as Location;

    // First landing is one page early; the retry lands on the hit's page.
    const landings = [
      page('epubcfi(/6/4!/4/2/1:0)', 'epubcfi(/6/4!/4/6/1:0)'),
      page('epubcfi(/6/4!/4/8/1:0)', 'epubcfi(/6/4!/4/12/1:0)'),
    ];
    let landed: Location | undefined;
    mockRendition.currentLocation = vi.fn(() => landed);
    mockRendition.display.mockImplementation(async () => {
      landed = landings.shift() ?? landed;
    });
    mockRendition.display.mockClear();

    await expect(session.displayCfi(hit, 'search')).resolves.toBe(true);
    expect(mockRendition.display.mock.calls.filter(([target]) => target === hit)).toHaveLength(2);

    // A hit already on the landed page is displayed once.
    landings.push(page('epubcfi(/6/4!/4/8/1:0)', 'epubcfi(/6/4!/4/12/1:0)'));
    mockRendition.display.mockClear();
    await expect(session.displayCfi('epubcfi(/6/4!/4/10/1:9)', 'search')).resolves.toBe(true);
    expect(mockRendition.display).toHaveBeenCalledOnce();

    session.destroy();
  });

  it('preserves navigation origin when next() runs before initial requestAnimationFrame relocation settles', async () => {
    const chapter1Location = {
      start: {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        href: 'first.xhtml',
        index: 0,
        percentage: 0,
        displayed: { page: 1, total: 1 },
      },
    } as Location;
    const chapter2Location = {
      start: {
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        href: 'second.xhtml',
        index: 1,
        percentage: 0.5,
        displayed: { page: 1, total: 1 },
      },
    } as Location;

    // Simulate epub.js where open()'s rendition.display() resolves with the active view
    // readable via currentLocation(), while reportLocation()'s RAF callback has not fired yet.
    mockRendition.currentLocation.mockReturnValue(chapter1Location);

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

    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        spineIndex: 0,
      }),
      'restore',
    );
    onLocation.mockClear();

    const relocated = getRenditionListener('relocated');
    let resolveNext!: () => void;
    mockRendition.next.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveNext = resolve;
        }),
    );

    const nextPromise = session.next();
    expect(mockRendition.next).toHaveBeenCalledOnce();

    // Deferred RAF from initial open() fires for Chapter 1 while next() is in flight.
    relocated(chapter1Location);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        spineIndex: 0,
      }),
      'restore',
    );

    resolveNext();
    await nextPromise;

    // Subsequent RAF for Chapter 2 still reports 'page' so reading progress persists.
    relocated(chapter2Location);
    expect(onLocation).toHaveBeenCalledTimes(2);
    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        href: 'second.xhtml',
        spineIndex: 1,
        percentage: 1,
        atLinearEnd: true,
      }),
      'page',
    );

    session.destroy();
  });

  it('bounds document.fonts.load within the initial readiness budget when a hidden iframe stalls decoding', async () => {
    await warmReaderFontAssets('book');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([0x77, 0x4f, 0x46, 0x32]), { status: 200 })),
    );
    expect(getCachedReaderFontCss('book')).toBeNull();
    const createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:http://localhost/stalled-font');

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
    const doc = document.implementation.createHTMLDocument('chapter');
    const neverSettlingDecode = vi.fn(() => new Promise<never>(() => {}));
    Object.defineProperty(doc, 'fonts', {
      value: { load: neverSettlingDecode },
      configurable: true,
    });
    const contents = {
      window: { frameElement: document.createElement('iframe') },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: () => 'cfi',
    } as unknown as Contents;

    await expect(prepareContents(contents)).resolves.toBeUndefined();
    expect(neverSettlingDecode).toHaveBeenCalledWith('18px "Literata Variable"');
    expect(doc.querySelector('style[data-turnleaf-fonts]')).not.toBeNull();

    createObjectUrlSpy.mockRestore();
    session.destroy();
  });

  it('preserves navigation origin when an in-flight font reflow shifts the starting column CFI before next() settles', async () => {
    (mockRendition as unknown as { q?: object }).q = {};
    const page2FallbackLocation = {
      start: {
        cfi: 'epubcfi(/6/2!/4/10/1:167)',
        href: 'first.xhtml',
        index: 0,
        percentage: 0.25,
        displayed: { page: 2, total: 2 },
      },
    } as Location;
    const page2ReflowedLocation = {
      start: {
        cfi: 'epubcfi(/6/2!/4/10/1:155)',
        href: 'first.xhtml',
        index: 0,
        percentage: 0.25,
        displayed: { page: 2, total: 2 },
      },
    } as Location;
    const chapter2Location = {
      start: {
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        href: 'second.xhtml',
        index: 1,
        percentage: 0.5,
        displayed: { page: 1, total: 1 },
      },
    } as Location;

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
    relocated(page2FallbackLocation);
    onLocation.mockClear();
    mockRendition.display.mockClear();

    // Trigger a layout reflow (preserveCfi) on Page 2 whose RAF relocation has not fired yet.
    session.applyAppearance({ ...defaultAppearance, fontSize: 20 });
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('epubcfi(/6/2!/4/10/1:167)');

    let resolveNext!: () => void;
    mockRendition.next.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveNext = resolve;
        }),
    );

    const nextPromise = session.next();

    // Queued preserveCfi relocation arrives with a shifted column-start CFI while next() is in flight.
    relocated(page2ReflowedLocation);
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        cfi: 'epubcfi(/6/2!/4/10/1:155)',
        spineIndex: 0,
      }),
      'restore',
    );

    resolveNext();
    await nextPromise;

    // Actual destination of next() on the single-page final chapter emits 'page' with 100% progress.
    relocated(chapter2Location);
    expect(onLocation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        href: 'second.xhtml',
        spineIndex: 1,
        percentage: 1,
        atLinearEnd: true,
      }),
      'page',
    );

    delete (mockRendition as unknown as { q?: object }).q;
    session.destroy();
  });

  it('captures the mid-chapter CFI before font insertion, decode, and view expansion move the visible anchor', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([0x77, 0x4f, 0x46, 0x32]), { status: 200 })),
    );
    let blobId = 0;
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      blobId += 1;
      return `blob:http://localhost/pre-reflow-font-${blobId}`;
    });

    const midChapterCfi = 'epubcfi(/6/2!/4/2/12:0)';
    const driftedDuringDecodeCfi = 'epubcfi(/6/2!/4/2/4:0)';
    const driftedDuringExpandCfi = 'epubcfi(/6/2!/4/2/2:0)';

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
    const fontsLoad = vi.fn<() => Promise<unknown>>(() => Promise.resolve([]));
    Object.defineProperty(doc, 'fonts', {
      value: { load: fontsLoad },
      configurable: true,
    });
    const contents = {
      window: { frameElement: document.createElement('iframe') },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: () => 'cfi',
    } as unknown as Contents;

    const expandSpy = vi.fn(() => {
      const expandedLoc = {
        start: {
          cfi: driftedDuringExpandCfi,
          href: 'first.xhtml',
          index: 0,
          percentage: 0.1,
          displayed: { page: 2, total: 6 },
        },
      } as Location;
      mockRendition.location = expandedLoc;
      mockRendition.currentLocation.mockReturnValue(expandedLoc);
    });
    (mockRendition as unknown as { views?: () => unknown }).views = () => ({
      forEach: (cb: (view: unknown) => void) =>
        cb({ displayed: true, contents, expand: expandSpy }),
    });

    mockRendition.setContents([contents]);
    await prepareContents(contents);

    relocated({
      start: {
        cfi: midChapterCfi,
        href: 'first.xhtml',
        index: 0,
        percentage: 0.4,
        displayed: { page: 5, total: 10 },
      },
    } as Location);
    mockRendition.display.mockClear();
    expandSpy.mockClear();

    let resolveDyslexicDecode!: () => void;
    fontsLoad.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDyslexicDecode = () => resolve([]);
        }),
    );

    session.applyAppearance({ ...defaultAppearance, fontFamily: 'dyslexic', fontSize: 22 });

    await vi.waitFor(() => {
      expect(fontsLoad).toHaveBeenCalledWith('22px "OpenDyslexic"');
    });

    // Simulate CSS/font reflow clamping scroll and moving the visible anchor before decode settles.
    relocated({
      start: {
        cfi: driftedDuringDecodeCfi,
        href: 'first.xhtml',
        index: 0,
        percentage: 0.2,
        displayed: { page: 3, total: 6 },
      },
    } as Location);
    expect(mockRendition.display).not.toHaveBeenCalled();

    resolveDyslexicDecode();
    await vi.waitFor(() => {
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(midChapterCfi);
    });
    expect(expandSpy).toHaveBeenCalled();

    // Verify back-to-back font switches before the first decode finishes still keep the pre-reflow anchor.
    relocated({
      start: {
        cfi: midChapterCfi,
        href: 'first.xhtml',
        index: 0,
        percentage: 0.4,
        displayed: { page: 5, total: 10 },
      },
    } as Location);
    mockRendition.display.mockClear();

    let resolveFirstSwitch!: () => void;
    let resolveSecondSwitch!: () => void;
    fontsLoad
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstSwitch = () => resolve([]);
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondSwitch = () => resolve([]);
          }),
      );

    session.applyAppearance({ ...defaultAppearance, fontFamily: 'sans', fontSize: 24 });
    await vi.waitFor(() => {
      expect(fontsLoad).toHaveBeenCalledWith('24px "Inter Variable"');
    });
    // Intermediate reflow moves the visible anchor before the second font switch is requested.
    relocated({
      start: {
        cfi: driftedDuringDecodeCfi,
        href: 'first.xhtml',
        index: 0,
        percentage: 0.2,
        displayed: { page: 3, total: 6 },
      },
    } as Location);

    session.applyAppearance({ ...defaultAppearance, fontFamily: 'accessible', fontSize: 24 });
    await vi.waitFor(() => {
      expect(fontsLoad).toHaveBeenCalledWith('24px "Atkinson Hyperlegible"');
    });

    resolveFirstSwitch();
    resolveSecondSwitch();
    await vi.waitFor(() => {
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(midChapterCfi);
    });

    delete (mockRendition as unknown as { views?: unknown }).views;
    createObjectUrlSpy.mockRestore();
    session.destroy();
  });

  it('discards the pre-reflow CFI when a user turn supersedes a late font decode', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([0x77, 0x4f, 0x46, 0x32]), { status: 200 })),
    );
    let blobId = 0;
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      blobId += 1;
      return `blob:http://localhost/turn-supersede-font-${blobId}`;
    });

    const page5Cfi = 'epubcfi(/6/2!/4/2/12:0)';
    const page6Cfi = 'epubcfi(/6/2!/4/2/14:0)';
    const chapter2Cfi = 'epubcfi(/6/4!/4/2/1:0)';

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

    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const relocated = getRenditionListener('relocated');

    const doc = document.implementation.createHTMLDocument('chapter');
    const fontsLoad = vi.fn<() => Promise<unknown>>(() => Promise.resolve([]));
    Object.defineProperty(doc, 'fonts', {
      value: { load: fontsLoad },
      configurable: true,
    });
    const expandSpy = vi.fn();
    const contents = {
      window: { frameElement: document.createElement('iframe') },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: () => 'cfi',
    } as unknown as Contents;
    (mockRendition as unknown as { views?: () => unknown }).views = () => ({
      forEach: (cb: (view: unknown) => void) =>
        cb({ displayed: true, contents, expand: expandSpy }),
    });

    mockRendition.setContents([contents]);
    await prepareContents(contents);

    relocated({
      start: {
        cfi: page5Cfi,
        href: 'first.xhtml',
        index: 0,
        percentage: 0.4,
        displayed: { page: 5, total: 10 },
      },
    } as Location);
    mockRendition.display.mockClear();
    onLocation.mockClear();
    expandSpy.mockClear();

    // Case 1: User turns to the next page and settles before late font decode finishes.
    let resolveLateDecode1!: () => void;
    fontsLoad.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLateDecode1 = () => resolve([]);
        }),
    );

    session.applyAppearance({ ...defaultAppearance, fontFamily: 'dyslexic', fontSize: 20 });
    await vi.waitFor(() => {
      expect(fontsLoad).toHaveBeenCalledWith('20px "OpenDyslexic"');
    });

    await session.next();
    relocated({
      start: {
        cfi: page6Cfi,
        href: 'first.xhtml',
        index: 0,
        percentage: 0.5,
        displayed: { page: 6, total: 10 },
      },
    } as Location);

    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: page6Cfi, pageIndex: 5 }),
      'page',
    );

    resolveLateDecode1();
    await vi.waitFor(() => {
      expect(expandSpy).toHaveBeenCalled();
    });
    await Promise.resolve();

    expect(mockRendition.display).not.toHaveBeenCalled();
    expect(onLocation).toHaveBeenCalledOnce();

    // Case 2: Late font decode finishes while a user turn is still in flight.
    onLocation.mockClear();
    expandSpy.mockClear();

    let resolveLateDecode2!: () => void;
    fontsLoad.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLateDecode2 = () => resolve([]);
        }),
    );

    session.applyAppearance({ ...defaultAppearance, fontFamily: 'accessible', fontSize: 20 });
    await vi.waitFor(() => {
      expect(fontsLoad).toHaveBeenCalledWith('20px "Atkinson Hyperlegible"');
    });

    let resolveInFlightNext!: () => void;
    mockRendition.next.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveInFlightNext = resolve;
        }),
    );

    const nextPromise = session.next();
    resolveLateDecode2();
    await vi.waitFor(() => {
      expect(expandSpy).toHaveBeenCalled();
    });
    expect(mockRendition.display).not.toHaveBeenCalled();

    resolveInFlightNext();
    await nextPromise;
    relocated({
      start: {
        cfi: chapter2Cfi,
        href: 'second.xhtml',
        index: 1,
        percentage: 0.5,
        displayed: { page: 1, total: 4 },
      },
    } as Location);

    expect(mockRendition.display).not.toHaveBeenCalled();
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: chapter2Cfi, href: 'second.xhtml', spineIndex: 1 }),
      'page',
    );

    delete (mockRendition as unknown as { views?: unknown }).views;
    createObjectUrlSpy.mockRestore();
    session.destroy();
  });

  it('realigns post-theme SVG highlights once document.fonts.load settles for bundled and publisher font switches', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([0x77, 0x4f, 0x46, 0x32]), { status: 200 })),
    );
    let blobId = 0;
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      blobId += 1;
      return `blob:http://localhost/highlight-font-${blobId}`;
    });

    const highlightCfi = 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:8)';
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));

    const session = new ReaderSession('book.epub');
    session.updateHighlights([{ cfi: highlightCfi }]);
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());

    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const rendered = mockRendition.on.mock.calls.find(([name]) => name === 'rendered')?.[1];

    let currentRects = [new DOMRect(20, 40, 160, 20)];
    let pendingReflowRects: DOMRect[] | null = null;
    const contentDoc = document.implementation.createHTMLDocument('chapter');
    const fontsLoad = vi.fn<() => Promise<unknown>>(() => Promise.resolve([]));
    Object.defineProperty(contentDoc, 'fonts', {
      value: { load: fontsLoad },
      configurable: true,
    });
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
    viewElement.append(frame);
    viewport.append(viewElement);
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    vi.spyOn(viewElement, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));

    const contents = {
      document: contentDoc,
      window: { frameElement: frame, scrollX: 0, scrollY: 0 },
      sectionIndex: 0,
      resizeCheck,
      cfiFromRange: () => highlightCfi,
      range: () => ({ getClientRects: () => currentRects }) as unknown as Range,
    };
    const view = {
      index: 0,
      displayed: true,
      element: viewElement,
      iframe: frame,
      contents,
    };

    mockRendition.setContents([contents as unknown as Contents]);
    await prepareContents(contents);
    rendered({ index: 0 }, view);
    expect(resizeCheck).toHaveBeenCalledOnce();

    let resolveDyslexicLoad!: () => void;
    fontsLoad.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDyslexicLoad = () => {
            pendingReflowRects = [new DOMRect(32, 88, 210, 26)];
            resolve([]);
          };
        }),
    );

    session.applyAppearance({
      ...defaultAppearance,
      mode: 'dark',
      fontFamily: 'dyslexic',
      fontSize: 22,
    });

    await vi.waitFor(() => {
      expect(fontsLoad).toHaveBeenCalledWith('22px "OpenDyslexic"');
    });
    // Before OpenDyslexic finishes decoding, resizeCheck must not measure stale pre-decode metrics.
    expect(resizeCheck).toHaveBeenCalledOnce();

    resolveDyslexicLoad();
    await vi.waitFor(() => {
      expect(resizeCheck).toHaveBeenCalledTimes(2);
    });
    const dyslexicRect = viewElement.querySelector('g.turnleaf-highlight rect');
    expect(dyslexicRect?.getAttribute('x')).toBe('32');
    expect(dyslexicRect?.getAttribute('y')).toBe('88');
    expect(dyslexicRect?.getAttribute('width')).toBe('210');
    expect(dyslexicRect?.getAttribute('height')).toBe('26');

    pendingReflowRects = [new DOMRect(24, 60, 176, 22)];
    session.applyAppearance({
      ...defaultAppearance,
      mode: 'dark',
      fontFamily: 'publisher',
      fontSize: 22,
    });
    expect(resizeCheck).toHaveBeenCalledTimes(3);
    const publisherRect = viewElement.querySelector('g.turnleaf-highlight rect');
    expect(publisherRect?.getAttribute('x')).toBe('24');
    expect(publisherRect?.getAttribute('y')).toBe('60');
    expect(publisherRect?.getAttribute('width')).toBe('176');
    expect(publisherRect?.getAttribute('height')).toBe('22');

    createObjectUrlSpy.mockRestore();
    session.destroy();
  });

  it('invalidates cached link geometry on fixed-dimension image/font layout shifts and preserves sequential tab order and focusability', async () => {
    const viewport = document.createElement('div');
    document.body.append(viewport);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 600));

    const frame = document.createElement('iframe');
    viewport.append(frame);
    // Fixed two-column 600x600 iframe inside a fixed 300x600 viewport across the entire test.
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 600));

    const doc = document;
    const host = doc.createElement('article');
    host.innerHTML = `
      <img
        id="hero-image"
        width="260"
        height="220"
        alt="Diagram"
        src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
      />
      <p><a id="link-lead" href="chapter-1.xhtml#lead">Lead note</a></p>
      <p><a id="link-priority" href="chapter-1.xhtml#priority" tabindex="2">Priority note</a></p>
      <p><a id="link-pushed" href="chapter-1.xhtml#pushed" tabindex="0">Pushed note</a></p>
      <p><a id="link-pulled" href="chapter-1.xhtml#pulled" tabindex="1">Pulled note</a></p>
    `;
    viewport.append(host);

    const heroImage = host.querySelector<HTMLImageElement>('#hero-image')!;
    const linkLead = host.querySelector<HTMLAnchorElement>('#link-lead')!;
    const linkPriority = host.querySelector<HTMLAnchorElement>('#link-priority')!;
    const linkPushed = host.querySelector<HTMLAnchorElement>('#link-pushed')!;
    const linkPulled = host.querySelector<HTMLAnchorElement>('#link-pulled')!;
    const allLinks = [linkLead, linkPriority, linkPushed, linkPulled];

    const rectsByLink = new Map<HTMLElement, DOMRect[]>([
      [linkLead, [new DOMRect(20, 40, 90, 18)]],
      [linkPriority, [new DOMRect(40, 90, 90, 18)]],
      [linkPushed, [new DOMRect(80, 280, 90, 18)]],
      [linkPulled, [new DOMRect(340, 60, 90, 18)]],
    ]);
    const rectSpies = new Map(
      allLinks.map((link) => [
        link,
        vi
          .spyOn(link, 'getClientRects')
          .mockImplementation(() => (rectsByLink.get(link) ?? []) as unknown as DOMRectList),
      ]),
    );

    const fontListeners = new Map<string, Set<EventListener>>();
    let resolveFontsReady!: () => void;
    const fontsReady = new Promise<void>((resolve) => {
      resolveFontsReady = resolve;
    });
    const mockFonts = {
      status: 'loading',
      ready: fontsReady,
      addEventListener: vi.fn((type: string, listener: EventListener) => {
        let listeners = fontListeners.get(type);
        if (!listeners) {
          listeners = new Set();
          fontListeners.set(type, listeners);
        }
        listeners.add(listener);
      }),
      removeEventListener: vi.fn((type: string, listener: EventListener) => {
        fontListeners.get(type)?.delete(listener);
      }),
      dispatch(type: string) {
        for (const listener of fontListeners.get(type) ?? []) {
          listener(new Event(type));
        }
      },
    };
    const originalFontsDescriptor = Object.getOwnPropertyDescriptor(doc, 'fonts');
    Object.defineProperty(doc, 'fonts', {
      configurable: true,
      value: mockFonts,
    });

    const sequentialTabOrder = (): string[] => {
      const candidates = allLinks.filter((link) => link.tabIndex >= 0);
      const positive = candidates
        .filter((link) => link.tabIndex > 0)
        .map((link, domOrder) => ({ link, domOrder }))
        .sort((a, b) => a.link.tabIndex - b.link.tabIndex || a.domOrder - b.domOrder)
        .map(({ link }) => link.id);
      const zero = candidates.filter((link) => link.tabIndex === 0).map((link) => link.id);
      return [...positive, ...zero];
    };

    const assertTabStopsAndFocusability = (expectedTabOrder: string[]) => {
      expect(sequentialTabOrder()).toEqual(expectedTabOrder);
      mockRendition.display.mockClear();
      const visibleSet = new Set(expectedTabOrder);
      for (const id of expectedTabOrder) {
        const link = host.querySelector<HTMLAnchorElement>(`#${id}`)!;
        expect(link.hasAttribute('data-turnleaf-tabindex')).toBe(false);
        expect(link.tabIndex).toBeGreaterThanOrEqual(0);
        link.focus();
        expect(doc.activeElement).toBe(link);
      }
      expect(mockRendition.display).not.toHaveBeenCalled();

      for (const link of allLinks) {
        if (!visibleSet.has(link.id)) {
          expect(link.getAttribute('tabindex')).toBe('-1');
          expect(link.tabIndex).toBe(-1);
          expect(link.hasAttribute('data-turnleaf-tabindex')).toBe(true);
        }
      }
    };

    const contents = {
      window: {
        frameElement: frame,
        getSelection: () => ({ isCollapsed: true, rangeCount: 0, toString: () => '' }),
      },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: () => 'epubcfi(/6/2!/4/2/1:0)',
      cfiFromNode: () => 'epubcfi(/6/2!/4/2)',
    } as unknown as Contents;
    mockRendition.getContents.mockReturnValue([contents]);

    try {
      const session = new ReaderSession('book.epub');
      await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
      const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
      expect(prepareContents).toBeTypeOf('function');
      if (!prepareContents) throw new Error('Expected content hook to be registered');
      await prepareContents(contents);

      // Initial column 0 state: tabindex="2" precedes default/0 links; column 1 link is disabled.
      assertTabStopsAndFocusability(['link-priority', 'link-lead', 'link-pushed']);
      expect(linkPulled.getAttribute('data-turnleaf-tabindex')).toBe('1');

      // Stage 1: Fixed-dimension <img> finishes decoding/loading (non-bubbling load event) and pushes
      // link-pushed into column 1 without changing viewport (300x600) or iframe (600x600) metrics.
      for (const spy of rectSpies.values()) spy.mockClear();
      rectsByLink.set(linkPushed, [new DOMRect(330, 60, 90, 18)]);
      heroImage.dispatchEvent(new Event('load', { bubbles: false }));

      for (const spy of rectSpies.values()) {
        expect(spy).toHaveBeenCalledTimes(1);
      }
      assertTabStopsAndFocusability(['link-priority', 'link-lead']);
      expect(linkPushed.getAttribute('data-turnleaf-tabindex')).toBe('0');

      // Stage 2: Late @font-face swap (document.fonts loadingdone + ready settlement) moves
      // link-priority into column 1 and pulls link-pulled (tabindex="1") into column 0 at fixed metrics.
      for (const spy of rectSpies.values()) spy.mockClear();
      rectsByLink.set(linkPriority, [new DOMRect(360, 20, 90, 18)]);
      rectsByLink.set(linkPulled, [new DOMRect(190, 240, 90, 18)]);
      mockFonts.status = 'loaded';
      mockFonts.dispatch('loadingdone');
      resolveFontsReady();
      await fontsReady;
      await Promise.resolve();

      // Deduplicated between loadingdone and fonts.ready: each link measured once.
      for (const spy of rectSpies.values()) {
        expect(spy).toHaveBeenCalledTimes(1);
      }
      assertTabStopsAndFocusability(['link-pulled', 'link-lead']);
      expect(linkPulled.getAttribute('tabindex')).toBe('1');
      expect(linkPriority.getAttribute('data-turnleaf-tabindex')).toBe('2');

      // Stage 3: Explicit invalidateContentLinks() re-syncs after a fixed-dimension layout change
      // where ordinary syncVisibleColumnLinks() returns early at unchanged viewport/frame metrics.
      for (const spy of rectSpies.values()) spy.mockClear();
      rectsByLink.set(linkPushed, [new DOMRect(210, 300, 90, 18)]);
      session.syncVisibleColumnLinks();
      for (const spy of rectSpies.values()) {
        expect(spy).not.toHaveBeenCalled();
      }
      expect(linkPushed.getAttribute('tabindex')).toBe('-1');

      session.invalidateContentLinks();
      for (const spy of rectSpies.values()) {
        expect(spy).toHaveBeenCalledTimes(1);
      }
      assertTabStopsAndFocusability(['link-pulled', 'link-lead', 'link-pushed']);
      expect(linkPushed.getAttribute('tabindex')).toBe('0');

      // Stage 3b: Capture-phase scroll inside the chapter document (e.g. a horizontally scrolled
      // inline table) re-indexes link rects even when viewport and iframe metrics stay unchanged.
      for (const spy of rectSpies.values()) spy.mockClear();
      rectsByLink.set(linkPriority, [new DOMRect(60, 20, 90, 18)]);
      host.dispatchEvent(new Event('scroll', { bubbles: false }));
      for (const spy of rectSpies.values()) {
        expect(spy).toHaveBeenCalledTimes(1);
      }
      assertTabStopsAndFocusability(['link-pulled', 'link-priority', 'link-lead', 'link-pushed']);

      // Stage 4: Unloading contents removes late-layout listeners and restores original tabindex attributes.
      for (const spy of rectSpies.values()) spy.mockClear();
      const unloadedHook = mockRendition.hooks.unloaded.register.mock.calls[0]?.[0];
      expect(unloadedHook).toBeTypeOf('function');
      if (!unloadedHook) throw new Error('Expected unloaded hook to be registered');
      unloadedHook({ contents });
      expect(mockFonts.removeEventListener).toHaveBeenCalledWith(
        'loadingdone',
        expect.any(Function),
      );
      expect(mockFonts.removeEventListener).toHaveBeenCalledWith(
        'loadingerror',
        expect.any(Function),
      );
      expect(linkLead.getAttribute('tabindex')).toBeNull();
      expect(linkPriority.getAttribute('tabindex')).toBe('2');
      expect(linkPushed.getAttribute('tabindex')).toBe('0');
      expect(linkPulled.getAttribute('tabindex')).toBe('1');
      for (const link of allLinks) {
        expect(link.hasAttribute('data-turnleaf-tabindex')).toBe(false);
      }

      heroImage.dispatchEvent(new Event('load', { bubbles: false }));
      mockFonts.dispatch('loadingdone');
      for (const spy of rectSpies.values()) {
        expect(spy).not.toHaveBeenCalled();
      }

      session.destroy();
    } finally {
      if (originalFontsDescriptor) {
        Object.defineProperty(doc, 'fonts', originalFontsDescriptor);
      } else {
        delete (doc as { fonts?: unknown }).fonts;
      }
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
      <a id="linked-anchor" href="second.xhtml#footnote-3">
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
      {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        href: 'chapter.xhtml',
        linkId: 'linked-anchor',
        linkHref: 'second.xhtml#footnote-3',
      },
    );

    session.destroy();
    viewport.remove();
  });

  it('serializes standalone SVG blobs with active root color and sanitized chapter styles for >= 3:1 contrast in ReaderImageViewer', async () => {
    const onIllustration = vi.fn();
    let createdBlob: Blob | null;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      createdBlob = obj as Blob;
      return 'blob:turnleaf-dark-svg';
    });

    const prevTheme = document.documentElement.dataset.theme;
    const prevMode = document.documentElement.dataset.mode;
    const rootStyle = document.documentElement.style;
    const syncedTokens = [
      '--color-surface-50',
      '--color-surface-400',
      '--color-surface-600',
      '--color-surface-950',
      '--color-primary-200',
      '--color-primary-300',
      '--color-primary-400',
      '--color-primary-600',
      '--color-primary-700',
      '--color-primary-800',
    ];
    const applyRootThemeVars = (theme: 'fallback' | 'fennec' | 'eink') => {
      for (const token of syncedTokens) rootStyle.removeProperty(token);
      if (theme === 'fallback') {
        delete document.documentElement.dataset.theme;
        return;
      }
      document.documentElement.dataset.theme = theme;
      const vars = loadThemeCssVariables(theme);
      for (const token of syncedTokens) {
        if (vars[token]) rootStyle.setProperty(token, vars[token]);
      }
    };

    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));
    const frame = document.createElement('iframe');
    viewport.appendChild(frame);
    document.body.appendChild(viewport);
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));

    const session = new ReaderSession('book.epub');
    await session.open(
      viewport,
      null,
      null,
      null,
      { ...defaultAppearance, mode: 'dark', publisherStyles: true },
      vi.fn(),
      vi.fn(),
      undefined,
      undefined,
      onIllustration,
    );

    const click = getRenditionListener('click');
    const doc = document.implementation.createHTMLDocument('svg-styles');
    Object.defineProperty(doc, 'baseURI', {
      value: 'http://localhost/epub/OEBPS/chapter2.xhtml',
      configurable: true,
    });
    doc.head.innerHTML = `
      <style id="epubjs-inserted-css-turnleaf">body { color: #ff00ff !important; }</style>
      <style data-turnleaf-fonts="">@font-face { font-family: "Test"; src: local("Arial"); }</style>
      <style id="chapter-diagram-style">
        .diagram-line { stroke: currentColor; fill: none; stroke-width: 2; }
        .diagram-callout { border: 1px solid #111111 !important; color: #111111 !important; background-image: url("https://evil.example/leak.png"); }
      </style>
    `;
    doc.body.innerHTML = `
      <figure>
        <svg id="styled-svg" viewBox="0 0 800 400" style="max-width: 100%; color: #000000 !important;">
          <title>Phase equilibrium diagram</title>
          <path id="curve" class="diagram-line" d="M 0 350 Q 400 50 800 200" />
          <text id="axis-label" x="24" y="380">Temperature (K)</text>
          <text id="accent-label" x="620" y="90" fill="#38bdf8">Liquidus</text>
          <rect id="child-swatch" width="20" height="20" style="color: rgb(200, 10, 20) !important;" fill="#ff0000" />
        </svg>
      </figure>
    `;

    const curve = doc.getElementById('curve')!;
    const contents = {
      document: doc,
      content: doc.body,
      window: {
        frameElement: frame,
        innerWidth: 390,
        location: { href: 'http://localhost/epub/OEBPS/chapter2.xhtml' },
        getSelection: () => ({ isCollapsed: true }),
      },
    } as unknown as Contents;

    const readBlobText = (blob: Blob) =>
      new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(blob);
      });

    let viewerMount: ReturnType<typeof mount> | null = null;
    const viewerHost = document.createElement('div');
    document.body.appendChild(viewerHost);

    try {
      for (const [theme, expectedBg] of [
        ['fallback', '#09090b'],
        ['fennec', '#212227'],
        ['eink', '#000000'],
      ] as const) {
        applyRootThemeVars(theme);
        document.documentElement.dataset.mode = 'dark';
        session.applyAppearance({ ...defaultAppearance, mode: 'dark', publisherStyles: true });
        onIllustration.mockClear();
        createdBlob = null;

        click({ target: curve, clientX: 195, clientY: 240 }, contents);
        await vi.waitFor(() => {
          expect(onIllustration).toHaveBeenCalledOnce();
        });

        const illustration = onIllustration.mock.calls[0]![0];
        expect(createdBlob).not.toBeNull();
        const svgMarkup = await readBlobText(createdBlob!);

        expect(svgMarkup).toContain(
          '.diagram-line { stroke: currentColor; fill: none; stroke-width: 2; }',
        );
        expect(svgMarkup).toContain(':where(text:not([fill])) { fill: currentColor; }');
        expect(svgMarkup).not.toContain('evil.example');
        expect(svgMarkup).not.toContain('!important');
        expect(svgMarkup).not.toContain('#ff00ff');
        expect(svgMarkup).not.toContain('@font-face');

        const standaloneDom = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml');
        const serializedRoot = standaloneDom.documentElement;
        expect(svgMarkup).toContain('color:');
        const rawRootColor =
          (serializedRoot as unknown as HTMLElement).style?.color ||
          serializedRoot.getAttribute('style')?.match(/color:\s*([^;]+)/i)?.[1] ||
          '';
        const rootColorHex = cssColorToHex(rawRootColor);
        expect(rootColorHex, `rawRootColor=${rawRootColor} markup=${svgMarkup}`).not.toBeNull();
        const stageBgRgb = parseCssColor(expectedBg)!;
        const rootColorRgb = parseCssColor(rootColorHex!)!;
        expect(
          contrastRatio(rootColorRgb, stageBgRgb),
          `${theme} zoomed SVG root color vs ${expectedBg}`,
        ).toBeGreaterThanOrEqual(4.5);

        const childSwatch = standaloneDom.getElementById('child-swatch')!;
        expect(childSwatch.getAttribute('fill')).toBe('#ff0000');
        expect(childSwatch.getAttribute('style')).toContain('rgb(200, 10, 20)');
        expect(standaloneDom.getElementById('accent-label')!.getAttribute('fill')).toBe('#38bdf8');

        viewerHost.style.setProperty('--reader-background', expectedBg);
        viewerHost.style.setProperty('--reader-text', rootColorHex);
        viewerMount = mount(ReaderImageViewer, {
          target: viewerHost,
          props: {
            illustration,
            onClose: vi.fn(),
          },
        });
        await tick();
        flushSync();

        const viewerDialog = viewerHost.querySelector<HTMLElement>('.reader-image-viewer')!;
        expect(viewerDialog).not.toBeNull();
        const viewerImg = viewerHost.querySelector<HTMLImageElement>('img.viewer-image')!;
        expect(viewerImg.getAttribute('src')).toBe(illustration.src);
        expect(contrastRatio(rootColorRgb, stageBgRgb)).toBeGreaterThanOrEqual(3);

        unmount(viewerMount);
        viewerMount = null;
      }

      // Disabling publisherStyles omits disabled chapter <style> blocks while keeping dark root color and text fill fallback.
      const chapterStyle = doc.getElementById('chapter-diagram-style') as HTMLStyleElement;
      chapterStyle.disabled = true;
      chapterStyle.setAttribute('media', 'not all');
      session.applyAppearance({ ...defaultAppearance, mode: 'dark', publisherStyles: false });
      onIllustration.mockClear();
      createdBlob = null;

      click({ target: curve, clientX: 195, clientY: 240 }, contents);
      await vi.waitFor(() => {
        expect(onIllustration).toHaveBeenCalledOnce();
      });
      const strippedMarkup = await readBlobText(createdBlob!);
      expect(strippedMarkup).not.toContain('.diagram-line');
      expect(strippedMarkup).toContain(':where(text:not([fill])) { fill: currentColor; }');
    } finally {
      if (viewerMount) unmount(viewerMount);
      viewerHost.remove();
      session.destroy();
      viewport.remove();
      for (const token of syncedTokens) rootStyle.removeProperty(token);
      if (prevTheme === undefined) delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = prevTheme;
      if (prevMode === undefined) delete document.documentElement.dataset.mode;
      else document.documentElement.dataset.mode = prevMode;
    }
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
      vi.fn((input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('.woff2')) {
          return Promise.resolve({ ok: false, status: 404 } as Response);
        }
        return new Promise<Response>((resolve) => {
          pendingFetches.push(resolve);
        });
      }),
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

  it('filters decorative media so clicks turn pages, stamps non-decorative illustrations as column-scoped buttons, and extracts alt fallback and SVG text', async () => {
    const onLocation = vi.fn();
    const onTap = vi.fn();
    const onIllustration = vi.fn();
    const createdBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      createdBlobs.push(obj as Blob);
      return `blob:turnleaf-a11y-svg-${createdBlobs.length}`;
    });

    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    viewport.className = 'epub-container';
    Object.defineProperty(viewport, 'clientWidth', { value: 390, configurable: true });
    Object.defineProperty(viewport, 'clientHeight', { value: 844, configurable: true });
    let scrollLeft = 0;
    Object.defineProperty(viewport, 'scrollLeft', {
      get: () => scrollLeft,
      set: (next: number) => {
        scrollLeft = next;
      },
      configurable: true,
    });
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));
    const frame = document.createElement('iframe');
    viewport.appendChild(frame);
    document.body.appendChild(viewport);
    vi.spyOn(frame, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(-scrollLeft, 0, 780, 844),
    );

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

    const prepare = mockRendition.hooks.content.register.mock.calls[0]?.[0] as
      ((contents: Contents) => Promise<void>) | undefined;
    const unloaded = mockRendition.hooks.unloaded.register.mock.calls[0]?.[0] as
      ((view: { contents?: Contents }) => void) | undefined;
    expect(typeof prepare).toBe('function');
    expect(typeof unloaded).toBe('function');

    const relocated = getRenditionListener('relocated');
    const click = getRenditionListener('click');

    const doc = frame.contentDocument!;
    Object.defineProperty(doc, 'baseURI', {
      value: 'http://localhost/epub/OEBPS/chapter1.xhtml',
      configurable: true,
    });
    doc.body.innerHTML = `
      <img id="decorative-empty-alt" src="images/flourish.png" alt="" width="240" height="40" />
      <img id="decorative-presentation" src="images/divider.png" alt="Divider" role="presentation" width="240" height="40" />
      <svg id="decorative-none" role="none" viewBox="0 0 120 20"><rect id="decorative-none-rect" width="120" height="20" /></svg>
      <svg id="decorative-hidden" aria-hidden="true" viewBox="0 0 120 20"><title>Ignored</title><rect width="120" height="20" /></svg>
      <p id="diagram-label" hidden>Orbital transfer trajectory</p>
      <img id="alt-empty-aria-label" src="images/orbit.png" alt="" aria-label="Lunar transfer orbit" width="1200" height="900" />
      <img id="alt-empty-labelledby" src="images/trajectory.png" alt="" aria-labelledby="diagram-label" width="1200" height="900" />
      <img id="unnamed-img" src="images/plate.png" width="1000" height="800" />
      <svg id="diagram-svg" viewBox="0 0 1200 800">
        <defs><text>Defs template label</text></defs>
        <symbol id="sym"><text>Symbol label</text></symbol>
        <g aria-hidden="true"><text>Decorative grid tick</text></g>
        <text hidden>Hidden note</text>
        <text>Phase I <tspan>Valve</tspan>   <tspan>Pressure</tspan></text>
        <text>42 kPa</text>
      </svg>
      <a id="linked-wrap" href="chapter.xhtml#note-1">
        <img id="linked-img" src="images/note.png" alt="Note icon" width="48" height="48" />
      </a>
    `;

    const emptyAlt = doc.getElementById('decorative-empty-alt')!;
    const presentationImg = doc.getElementById('decorative-presentation')!;
    const noneSvg = doc.getElementById('decorative-none')!;
    const noneSvgRect = doc.getElementById('decorative-none-rect')!;
    const hiddenSvg = doc.getElementById('decorative-hidden')!;
    const ariaLabelImg = doc.getElementById('alt-empty-aria-label') as HTMLImageElement;
    const labelledByImg = doc.getElementById('alt-empty-labelledby') as HTMLImageElement;
    const unnamedImg = doc.getElementById('unnamed-img') as HTMLImageElement;
    const diagramSvg = doc.getElementById('diagram-svg')!;
    const linkedImg = doc.getElementById('linked-img')!;
    const linkedWrap = doc.getElementById('linked-wrap')!;

    // Place ariaLabelImg & labelledByImg in column 1 (0..390) and unnamedImg & diagramSvg in column 2 (390..780)
    for (const el of [ariaLabelImg, labelledByImg, linkedWrap]) {
      vi.spyOn(el, 'getClientRects').mockReturnValue([
        new DOMRect(20, 40, 200, 120),
      ] as unknown as DOMRectList);
    }
    for (const el of [unnamedImg, diagramSvg]) {
      vi.spyOn(el, 'getClientRects').mockReturnValue([
        new DOMRect(420, 40, 200, 120),
      ] as unknown as DOMRectList);
    }

    const contents = {
      document: doc,
      content: doc.body,
      window: doc.defaultView!,
    } as unknown as Contents;

    await prepare!(contents);
    relocated(location('epubcfi(/6/2!/4/2/1:0)', 'chapter1.xhtml', 0, 1));

    // Theme CSS scopes zoom-in cursor strictly to [data-turnleaf-illustration]
    const injectedCss = doc.getElementById('epubjs-inserted-css-turnleaf')?.textContent ?? '';
    expect(injectedCss).toContain('[data-turnleaf-illustration] { cursor: zoom-in; }');
    expect(injectedCss).not.toContain(
      'img { width: auto; height: auto !important; cursor: zoom-in; }',
    );
    expect(injectedCss).not.toContain('svg { cursor: zoom-in; }');

    // Decorative media and linked images are NOT stamped as illustration buttons
    for (const decorative of [emptyAlt, presentationImg, noneSvg, hiddenSvg, linkedImg]) {
      expect(decorative.hasAttribute('data-turnleaf-illustration')).toBe(false);
      expect(decorative.getAttribute('role')).not.toBe('button');
      expect(decorative.hasAttribute('tabindex')).toBe(false);
    }

    // Non-decorative standalone media ARE stamped as accessible buttons
    for (const interactive of [ariaLabelImg, labelledByImg, unnamedImg, diagramSvg]) {
      expect(interactive.hasAttribute('data-turnleaf-illustration')).toBe(true);
      expect(interactive.getAttribute('role')).toBe('button');
      expect(interactive.getAttribute('aria-haspopup')).toBe('dialog');
    }
    expect(unnamedImg.getAttribute('aria-label')).toBe('Book illustration');

    // Column-scoped Tab sync: column 1 controls have tabindex="0"; offscreen column 2 controls have tabindex="-1"
    expect(ariaLabelImg.getAttribute('tabindex')).toBe('0');
    expect(labelledByImg.getAttribute('tabindex')).toBe('0');
    expect(unnamedImg.getAttribute('tabindex')).toBe('-1');
    expect(unnamedImg.getAttribute('data-turnleaf-tabindex')).toBe('0');
    expect(diagramSvg.getAttribute('tabindex')).toBe('-1');
    expect(diagramSvg.getAttribute('data-turnleaf-tabindex')).toBe('0');

    // Clicking decorative media in right/left/center zones falls through to emitTapAtClientPoint and ignores extractIllustration
    click({ target: emptyAlt, clientX: 350, clientY: 200 }, contents);
    click({ target: presentationImg, clientX: 30, clientY: 200 }, contents);
    click({ target: noneSvgRect, clientX: 195, clientY: 200 }, contents);
    await Promise.resolve();
    expect(onIllustration).not.toHaveBeenCalled();
    expect(onTap.mock.calls.map(([zone]) => zone)).toEqual(['next', 'previous', 'center']);
    onTap.mockClear();

    // Advance to column 2 and verify offscreen/visible tabindex swap
    scrollLeft = 390;
    relocated(location('epubcfi(/6/2!/4/2/8:0)', 'chapter1.xhtml', 0, 2));
    expect(ariaLabelImg.getAttribute('tabindex')).toBe('-1');
    expect(unnamedImg.getAttribute('tabindex')).toBe('0');
    expect(diagramSvg.getAttribute('tabindex')).toBe('0');

    // alt="" with aria-label and aria-labelledby falls back to the ARIA text alternative
    click({ target: ariaLabelImg, clientX: 195, clientY: 200 }, contents);
    await vi.waitFor(() => {
      expect(onIllustration).toHaveBeenCalledTimes(1);
    });
    expect(onIllustration).toHaveBeenLastCalledWith(
      expect.objectContaining({ alt: 'Lunar transfer orbit' }),
      ariaLabelImg,
    );

    click({ target: labelledByImg, clientX: 195, clientY: 200 }, contents);
    await vi.waitFor(() => {
      expect(onIllustration).toHaveBeenCalledTimes(2);
    });
    expect(onIllustration).toHaveBeenLastCalledWith(
      expect.objectContaining({ alt: 'Orbital transfer trajectory' }),
      labelledByImg,
    );

    // Unnamed standalone image gets spoken aria-label on trigger without fabricating a caption alt
    click({ target: unnamedImg, clientX: 195, clientY: 200 }, contents);
    await vi.waitFor(() => {
      expect(onIllustration).toHaveBeenCalledTimes(3);
    });
    expect(onIllustration).toHaveBeenLastCalledWith(
      expect.objectContaining({ alt: '', caption: '' }),
      unnamedImg,
    );

    // Inline SVG without title/desc/aria-label collects rendered <text>/<tspan> in reading order while skipping defs/symbol/hidden/aria-hidden
    click({ target: diagramSvg, clientX: 195, clientY: 200 }, contents);
    await vi.waitFor(() => {
      expect(onIllustration).toHaveBeenCalledTimes(4);
    });
    expect(onIllustration).toHaveBeenLastCalledWith(
      expect.objectContaining({ alt: 'Phase I Valve Pressure 42 kPa' }),
      diagramSvg,
    );
    const serializedSvg = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(createdBlobs[0]!);
    });
    expect(serializedSvg).not.toContain('role="button"');
    expect(serializedSvg).not.toContain('aria-haspopup');
    expect(serializedSvg).not.toContain('tabindex');

    // Unloading chapter restores saved tabindex attributes cleanly
    unloaded!({ contents });
    expect(ariaLabelImg.getAttribute('tabindex')).toBe('0');
    expect(ariaLabelImg.hasAttribute('data-turnleaf-tabindex')).toBe(false);

    session.destroy();
    viewport.remove();
  });

  it('activates [data-turnleaf-illustration] on Enter and Space without turning pages and restores focus across iframes or falls back after unload', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:turnleaf-kbd-svg');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const host = document.createElement('div');
    document.body.appendChild(host);
    const mounted = mount(Reader, {
      target: host,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'kbd-illustration-book',
        title: 'Keyboard Illustration Test',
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

      const prepare = mockRendition.hooks.content.register.mock.calls[0]?.[0] as (
        contents: Contents,
      ) => Promise<void>;
      const unloaded = mockRendition.hooks.unloaded.register.mock.calls[0]?.[0] as (view: {
        contents?: Contents;
      }) => void;
      const relocated = getRenditionListener('relocated');

      const doc = frame.contentDocument!;
      Object.defineProperty(doc, 'baseURI', {
        value: 'http://localhost/epub/OEBPS/chapter1.xhtml',
        configurable: true,
      });
      doc.body.innerHTML = `
        <figure>
          <img id="kbd-img" src="images/star-map.png" alt="Celestial navigation chart" width="1400" height="1000" />
        </figure>
        <figure>
          <svg id="kbd-svg" viewBox="0 0 1000 800">
            <text> Astrolabe   Scale </text>
          </svg>
        </figure>
      `;

      const kbdImg = doc.getElementById('kbd-img') as HTMLImageElement;
      const kbdSvg = doc.getElementById('kbd-svg') as unknown as SVGSVGElement;
      for (const el of [kbdImg, kbdSvg]) {
        vi.spyOn(el, 'getClientRects').mockReturnValue([
          new DOMRect(20, 40, 240, 180),
        ] as unknown as DOMRectList);
      }

      const contents = {
        document: doc,
        content: doc.body,
        window: doc.defaultView!,
      } as unknown as Contents;

      await prepare(contents);
      relocated(location('epubcfi(/6/2!/4/2/1:0)'));
      mockRendition.next.mockClear();
      mockRendition.prev.mockClear();

      // resolveReaderKeyboardAction suppresses page-turn Space shortcut on [data-turnleaf-illustration]
      const probeSpace = new doc.defaultView!.KeyboardEvent('keydown', { key: ' ' });
      Object.defineProperty(probeSpace, 'target', { value: kbdImg });
      expect(resolveReaderKeyboardAction(probeSpace, { direction: 'ltr' })).toBeNull();

      // 1. Activate <img> with Enter + synthesized detail===0 click, then close and verify iframe focus returns to kbdImg
      frame.focus();
      kbdImg.focus();
      expect(doc.activeElement).toBe(kbdImg);

      const enterEvent = new doc.defaultView!.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      kbdImg.dispatchEvent(enterEvent);
      kbdImg.dispatchEvent(
        new doc.defaultView!.MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          detail: 0,
        }),
      );
      expect(enterEvent.defaultPrevented).toBe(true);
      expect(mockRendition.next).not.toHaveBeenCalled();

      await vi.waitFor(() => {
        expect(host.querySelector('#reader-image-viewer')).not.toBeNull();
      });
      await tick();
      flushSync();

      host.querySelector<HTMLButtonElement>('[aria-label="Close illustration viewer"]')!.click();
      await tick();
      flushSync();
      await vi.waitFor(() => {
        expect(host.querySelector('#reader-image-viewer')).toBeNull();
        expect(doc.activeElement).toBe(kbdImg);
      });

      // 2. Activate <svg> with Space, verify no page turn, then unload chapter before closing and verify toolbar fallback focus
      frame.focus();
      kbdSvg.focus();
      const spaceEvent = new doc.defaultView!.KeyboardEvent('keydown', {
        key: ' ',
        bubbles: true,
        cancelable: true,
      });
      kbdSvg.dispatchEvent(spaceEvent);
      expect(spaceEvent.defaultPrevented).toBe(true);
      expect(mockRendition.next).not.toHaveBeenCalled();
      expect(mockRendition.prev).not.toHaveBeenCalled();

      await vi.waitFor(() => {
        expect(host.querySelector('#reader-image-viewer')).not.toBeNull();
      });
      await tick();
      flushSync();
      expect(host.querySelector('#reader-image-viewer-caption')?.textContent).toContain(
        'Astrolabe Scale',
      );

      // Simulate chapter unload while modal is open
      unloaded({ contents });
      frame.remove();

      host.querySelector<HTMLButtonElement>('[aria-label="Close illustration viewer"]')!.click();
      await tick();
      flushSync();
      await vi.waitFor(() => {
        expect(host.querySelector('#reader-image-viewer')).toBeNull();
      });
      await tick();
      const revealBtn = host.querySelector<HTMLElement>(
        '.reader-top-reveal[aria-label="Show reading controls"]',
      );
      expect(document.activeElement).toBe(revealBtn);
    } finally {
      unmount(mounted);
      host.remove();
    }
  });

  it('classifies restore, sequential page turn, explicit jump, internal link, and return origins', async () => {
    mockBook.spine.sections = [
      { href: 'chapter.xhtml', index: 0 },
      { href: 'endnotes.xhtml', index: 2 },
    ];
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub');
    const restored = await session.open(
      document.createElement('div'),
      'epubcfi(/6/2!/4/4)',
      null,
      null,
      defaultAppearance,
      onLocation,
      vi.fn(),
    );
    expect(restored).toBe(true);

    const relocated = getRenditionListener('relocated');
    relocated(location('epubcfi(/6/2!/4/4)'));
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');

    await session.next();
    relocated(location('epubcfi(/6/2!/4/6)'));
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('page');
    expect(onLocation.mock.calls.at(-1)).toHaveLength(2);

    await session.display('endnotes.xhtml');
    relocated(location('epubcfi(/6/6!/4/2)', 'endnotes.xhtml', 2, 1));
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('jump');
    expect(onLocation.mock.calls.at(-1)?.[2]).toEqual({
      cfi: 'epubcfi(/6/2!/4/6)',
      href: 'chapter.xhtml',
    });

    await session.displayCfi('epubcfi(/6/2!/4/6)', 'return');
    relocated(location('epubcfi(/6/2!/4/6)'));
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('return');
    expect(onLocation.mock.calls.at(-1)).toHaveLength(2);
    // Same-CFI relocation while next() is in flight or after next() resolves before destination RAF does not consume pending 'page'.
    let resolveNext!: () => void;
    mockRendition.next.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveNext = resolve;
        }),
    );
    const nextPromise = session.next();
    relocated(location('epubcfi(/6/2!/4/6)'));
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');
    resolveNext();
    await nextPromise;
    relocated(location('epubcfi(/6/2!/4/6)'));
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');
    relocated(location('epubcfi(/6/2!/4/8)'));
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('page');

    // Same-CFI jump keeps 'restore' origin and does not leak pending state into later relocations.
    await session.displayCfi('epubcfi(/6/2!/4/8)', 'jump');
    relocated(location('epubcfi(/6/2!/4/8)'));
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');
    relocated(location('epubcfi(/6/2!/4/10)'));
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');

    // Overlapping jump A followed by page turn B binds relocation A to 'jump' and relocation B to 'page'.
    let resolveJumpA!: () => void;
    let resolvePageB!: () => void;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveJumpA = resolve;
        }),
    );
    mockRendition.next.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePageB = resolve;
        }),
    );
    const jumpAPromise = session.displayCfi('epubcfi(/6/6!/4/2)', 'jump');
    const pageBPromise = session.next();
    resolveJumpA();
    resolvePageB();
    await Promise.all([jumpAPromise, pageBPromise]);

    relocated(location('epubcfi(/6/6!/4/2)', 'endnotes.xhtml', 2, 1));
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('jump');
    expect(onLocation.mock.calls.at(-1)?.[2]).toEqual({
      cfi: 'epubcfi(/6/2!/4/10)',
      href: 'chapter.xhtml',
    });

    relocated(location('epubcfi(/6/6!/4/6)', 'endnotes.xhtml', 2, 2));
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('page');
    expect(onLocation.mock.calls.at(-1)).toHaveLength(2);

    relocated(location('epubcfi(/6/6!/4/8)', 'endnotes.xhtml', 2, 3));
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');

    // A boundary no-op page turn whose post-completion relocation keeps the same CFI does not steal a later jump.
    await session.previous();
    relocated(location('epubcfi(/6/6!/4/8)', 'endnotes.xhtml', 2, 3));
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');
    await session.displayCfi('epubcfi(/6/2!/4/2)', 'jump');
    relocated(location('epubcfi(/6/2!/4/2)', 'chapter.xhtml', 0, 1));
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('jump');
    expect(onLocation.mock.calls.at(-1)?.[2]).toEqual({
      cfi: 'epubcfi(/6/6!/4/8)',
      href: 'endnotes.xhtml',
    });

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
      'a[href], a[data-turnleaf-external-href] { color: #1943ba !important; text-decoration: underline !important; text-decoration-line: underline !important; text-underline-offset: 0.15em; }',
    );
    expect(styleEl?.textContent).toContain(
      'a[href]:link, a[href]:visited, a[href]:hover, a[href]:active { color: #1943ba !important; text-decoration: underline !important; text-decoration-line: underline !important; }',
    );
    expect(styleEl?.textContent).not.toMatch(
      /a\[href\]:link, a\[href\]:visited, a\[href\]:hover, a\[href\]:active \{[^}]*text-underline-offset/,
    );
    expect(expandSingleContents).not.toHaveBeenCalled();

    session.applyAppearance({
      ...defaultAppearance,
      mode: 'dark',
      fontSize: 22,
      publisherStyles: false,
    });
    expect(styleEl?.textContent).toContain(
      'a[href], a[data-turnleaf-external-href] { color: #93c5fd !important; text-decoration: underline !important; text-decoration-line: underline !important; text-underline-offset: 0.15em; }',
    );
    expect(styleEl?.textContent).toContain(
      'a[href]:link, a[href]:visited, a[href]:hover, a[href]:active { color: #93c5fd !important; text-decoration: underline !important; text-decoration-line: underline !important; }',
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

    const resolvedCfi = 'epubcfi(/6/4!/4/2/1:0)';
    Object.assign(mockRendition, {
      currentLocation: () => location(resolvedCfi, 'second.xhtml', 1),
    });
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
      Reflect.deleteProperty(mockRendition, 'currentLocation');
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

  it('sets the book title on the EPUB iframe and falls back when blank or missing frameElement', async () => {
    const session = new ReaderSession('book.epub', 'The Left Hand of Darkness');
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0] as (
      contents: Contents,
    ) => Promise<void>;
    const frame = document.createElement('iframe');
    const doc = document.implementation.createHTMLDocument('chapter');
    doc.body.innerHTML = '<p>One</p>';

    await prepareContents({
      document: doc,
      window: { frameElement: frame },
    } as unknown as Contents);
    expect(frame.getAttribute('title')).toBe('The Left Hand of Darkness');

    await expect(
      prepareContents({ document: doc, window: { frameElement: null } } as unknown as Contents),
    ).resolves.toBeUndefined();
    session.destroy();

    const fallbackSession = new ReaderSession('book.epub', '   ');
    await fallbackSession.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );
    const fallbackPrepare = mockRendition.hooks.content.register.mock.calls.at(-1)?.[0] as (
      contents: Contents,
    ) => Promise<void>;
    const unnamedFrame = document.createElement('iframe');
    await fallbackPrepare({
      document: doc,
      window: { frameElement: unnamedFrame },
    } as unknown as Contents);
    expect(unnamedFrame.getAttribute('title')).toBe('Book content');
    fallbackSession.destroy();
  });

  it('navigates and reports navigation progress when assistive focus moves to an off-screen element', async () => {
    mockBook.spine.sections = [{ href: 'chapter.xhtml', index: 0 }];
    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub', 'Sample Book');
    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    const frame = document.createElement('iframe');
    container.append(frame);
    viewport.append(container);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 500));
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 500));
    const frameRect = vi
      .spyOn(frame, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 900, 500));

    await session.open(viewport, null, null, null, defaultAppearance, onLocation, vi.fn());
    const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
    const relocated = getRenditionListener('relocated');

    const doc = document.implementation.createHTMLDocument('chapter');
    const col3Heading = doc.createElement('h2');
    col3Heading.setAttribute('tabindex', '-1');
    col3Heading.textContent = 'Column three heading';
    vi.spyOn(col3Heading, 'getClientRects').mockReturnValue([
      new DOMRect(620, 24, 180, 24),
    ] as unknown as DOMRectList);
    doc.body.append(col3Heading);

    await prepareContents({
      window: { frameElement: frame },
      document: doc,
      sectionIndex: 0,
      cfiFromRange: () => 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:20)',
    });

    relocated(location('epubcfi(/6/2!/4/1:0)'));
    mockRendition.display.mockClear();

    mockRendition.display.mockImplementationOnce(async () => {
      container.scrollLeft = 600;
      frameRect.mockReturnValue(new DOMRect(-600, 0, 900, 500));
      relocated({
        start: {
          cfi: 'epubcfi(/6/2!/4/2/1:0)',
          href: 'chapter.xhtml',
          index: 0,
          percentage: 2 / 3,
          displayed: { page: 3, total: 3 },
        },
      } as Location);
    });

    col3Heading.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await vi.waitFor(() => {
      expect(mockRendition.display).toHaveBeenCalledWith('epubcfi(/6/2!/4/2/1:0,/1:0,/1:20)');
    });
    expect(onLocation.mock.calls.at(-1)).toEqual([
      expect.objectContaining({
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        pageIndex: 2,
        pageCount: 3,
      }),
      'page',
    ]);

    session.destroy();
  });

  it('aborts a display that is in flight during a resize and preserves the final CFI', async () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const onLocation = vi.fn();
    const session = new ReaderSession('book.epub', 'Resize Book');
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 600));

    await session.open(viewport, null, null, null, defaultAppearance, onLocation, vi.fn());
    const relocated = getRenditionListener('relocated');

    // Establish initial location at chapter 1.
    relocated(location('epubcfi(/6/2!/4/2/1:0)'));
    expect(onLocation.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ cfi: 'epubcfi(/6/2!/4/2/1:0)' }),
    );
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');
    onLocation.mockClear();

    // 1. Start a display that remains in flight when a viewport resize fires and aborts it.
    let rejectInFlightDisplay!: (reason?: unknown) => void;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectInFlightDisplay = reject;
        }),
    );

    const abortedDisplay = session.displayCfi('epubcfi(/6/4!/4/2/1:0)');

    resizeCallbacks[0]?.(
      [{ contentRect: { width: 480, height: 640 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    expect(mockRendition.resize).toHaveBeenCalledWith(480, 640);

    rejectInFlightDisplay(new DOMException('The operation was aborted.', 'AbortError'));
    await expect(abortedDisplay).resolves.toBe(false);

    // Post-resize relocation reports the reflowed chapter 1 CFI as 'restore', never the aborted target.
    relocated(location('epubcfi(/6/2!/4/2/1:8)'));
    expect(onLocation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cfi: 'epubcfi(/6/2!/4/2/1:8)' }),
      'restore',
    );

    // 2. Start a multi-step display that is aborted mid-resize by a newer CFI display and check final CFI.
    onLocation.mockClear();
    const secondChapter = document.implementation.createHTMLDocument('second-chapter');
    secondChapter.body.append(secondChapter.createElement('p'));
    mockRendition.setContents([{ document: secondChapter, sectionIndex: 1 }]);
    let resolveChapterLoad!: () => void;
    mockRendition.display
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveChapterLoad = resolve;
          }),
      )
      .mockImplementationOnce(async () => {
        relocated({
          start: {
            cfi: 'epubcfi(/6/4!/4/6/1:0)',
            href: 'second.xhtml',
            index: 1,
            percentage: 0.75,
            displayed: { page: 3, total: 4 },
          },
        } as Location);
      });

    const supersededServerDisplay = session.displayServerLocation(
      '//body/DocFragment[2]/body/p[1]',
    );

    resizeCallbacks[0]?.(
      [{ contentRect: { width: 520, height: 700 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    expect(mockRendition.resize).toHaveBeenLastCalledWith(520, 700);

    const finalNavigation = session.displayCfi('epubcfi(/6/4!/4/6/1:0)');
    resolveChapterLoad();

    await expect(supersededServerDisplay).resolves.toBe(false);
    await expect(finalNavigation).resolves.toBe(true);
    expect(onLocation.mock.calls.at(-1)).toEqual([
      expect.objectContaining({ cfi: 'epubcfi(/6/4!/4/6/1:0)' }),
      'jump',
      { cfi: 'epubcfi(/6/2!/4/2/1:8)', href: 'chapter.xhtml' },
    ]);

    session.destroy();
  });

  it('parses spine indices from standard EPUB CFIs without instantiating EpubCFI', () => {
    expect(parseCfiSpineIndex('epubcfi(/6/2!/4/2/1:0)')).toBe(0);
    expect(parseCfiSpineIndex('epubcfi(/6/4[chap01ref]!/4/2,/1:0,/1:8)')).toBe(1);
    expect(parseCfiSpineIndex('epubcfi(/6[spine]/40[ch20]!/4/2:0)')).toBe(19);
    expect(parseCfiSpineIndex('  epubcfi(/6/12!/4/2/1:0)  ')).toBe(5);

    expect(parseCfiSpineIndex('epubcfi(/6/3!/4/2/1:0)')).toBeNull();
    expect(parseCfiSpineIndex('epubcfi(/6/0!/4/2/1:0)')).toBeNull();
    expect(parseCfiSpineIndex('epubcfi(/4/2/1:0)')).toBeNull();
    expect(parseCfiSpineIndex('epubcfi(/6/2)')).toBeNull();
    expect(parseCfiSpineIndex('non-standard-cfi')).toBeNull();
  });

  it('scopes SVG highlights to active spine sections, attaches on chapter render, and diffs incrementally', async () => {
    mockBook.spine.sections = Array.from({ length: 20 }, (_, index) => ({
      href: `ch-${index + 1}.xhtml`,
      index,
    }));

    const viewport = document.createElement('div');
    const container = document.createElement('div');
    container.className = 'epub-container';
    viewport.append(container);

    const makeSectionView = (sectionIndex: number, invalidCfi?: string) => {
      const element = document.createElement('div');
      const iframe = document.createElement('iframe');
      element.append(iframe);
      container.append(element);
      const doc = document.implementation.createHTMLDocument(`ch-${sectionIndex}`);
      const resizeCheck = vi.fn();
      const range = vi.fn((cfi: string) => {
        if (cfi === invalidCfi) {
          throw new Error('Invalid CFI');
        }
        return {
          getClientRects: () => [new DOMRect(12 + sectionIndex, 24, 140, 18)],
        } as unknown as Range;
      });
      return {
        index: sectionIndex,
        displayed: true,
        element,
        iframe,
        contents: {
          document: doc,
          window: { frameElement: iframe, scrollX: 0, scrollY: 0 },
          sectionIndex,
          resizeCheck,
          range,
        },
      };
    };

    const session = new ReaderSession('book.epub');
    await session.open(
      viewport,
      'epubcfi(/6/2!/4/2/1:0)',
      null,
      null,
      { ...defaultAppearance, mode: 'light' },
      vi.fn(),
      vi.fn(),
    );

    const rendered = getRenditionListener('rendered');
    const invalidCh0 = { cfi: 'epubcfi(/6/2!/4/999/1:0)' };
    const ch0View = makeSectionView(0, invalidCh0.cfi);
    rendered({ index: 0 }, ch0View);

    const allSavedAnnotations = Array.from({ length: 40 }, (_, idx) => {
      const spineIndex = idx % 20;
      const spineStep = (spineIndex + 1) * 2;
      return { cfi: `epubcfi(/6/${spineStep}!/4/2/${(idx + 1) * 2}:0)` };
    });
    const nonStandard = { cfi: 'epubcfi(/4/2:0)' };

    session.updateHighlights([...allSavedAnnotations, nonStandard, invalidCh0]);

    expect(mockRendition.annotations.highlight).not.toHaveBeenCalled();
    // Only Chapter 0's CFIs + the non-standard fallback CFI are evaluated on open (38 unopened-chapter CFIs skipped)
    expect(ch0View.contents.range.mock.calls.map(([cfi]) => cfi)).toEqual([
      'epubcfi(/6/2!/4/2/2:0)',
      'epubcfi(/6/2!/4/2/42:0)',
      invalidCh0.cfi,
      nonStandard.cfi,
    ]);
    expect(
      [...ch0View.element.querySelectorAll<HTMLElement>('g.turnleaf-highlight')].map(
        (group) => group.dataset.epubcfi,
      ),
    ).toEqual(['epubcfi(/6/2!/4/2/2:0)', 'epubcfi(/6/2!/4/2/42:0)', nonStandard.cfi]);

    // Rendering Chapter 5 evaluates only Chapter 5's pending highlights + unscoped fallback without touching Chapter 0
    ch0View.contents.range.mockClear();
    ch0View.contents.resizeCheck.mockClear();
    const ch5View = makeSectionView(5);
    rendered({ index: 5 }, ch5View);
    expect(ch0View.contents.range).not.toHaveBeenCalled();
    expect(ch0View.contents.resizeCheck).not.toHaveBeenCalled();
    expect(ch5View.contents.range.mock.calls.map(([cfi]) => cfi)).toEqual([
      'epubcfi(/6/12!/4/2/12:0)',
      'epubcfi(/6/12!/4/2/52:0)',
      nonStandard.cfi,
    ]);

    // Incremental addition: 1 new highlight on active Chapter 5 re-syncs only Chapter 5; 1 on unopened Chapter 12 defers
    ch5View.contents.range.mockClear();
    ch5View.contents.resizeCheck.mockClear();
    const activeNew = { cfi: 'epubcfi(/6/12!/4/2/90:0)' };
    const unopenedNew = { cfi: 'epubcfi(/6/26!/4/2/92:0)' };
    session.updateHighlights([
      ...allSavedAnnotations,
      nonStandard,
      invalidCh0,
      activeNew,
      unopenedNew,
    ]);
    expect(ch0View.contents.range).not.toHaveBeenCalled();
    expect(ch5View.contents.resizeCheck).toHaveBeenCalledOnce();
    expect(
      [...ch5View.element.querySelectorAll<HTMLElement>('g.turnleaf-highlight')].map(
        (group) => group.dataset.epubcfi,
      ),
    ).toContain(activeNew.cfi);
    const lightFill = ch5View.element.querySelector('g.turnleaf-highlight')?.getAttribute('fill');

    // Incremental removal: dropping unopened Chapter 12 + active Chapter 5 highlight re-syncs only Chapter 5
    ch5View.contents.range.mockClear();
    ch5View.contents.resizeCheck.mockClear();
    session.updateHighlights([...allSavedAnnotations, nonStandard, invalidCh0]);
    expect(ch0View.contents.range).not.toHaveBeenCalled();
    expect(ch5View.contents.resizeCheck).toHaveBeenCalledOnce();
    expect(
      [...ch5View.element.querySelectorAll<HTMLElement>('g.turnleaf-highlight')].map(
        (group) => group.dataset.epubcfi,
      ),
    ).not.toContain(activeNew.cfi);

    // Switching reading mode updates active overlays without resizeCheck or touching unopened chapters
    ch0View.contents.resizeCheck.mockClear();
    ch5View.contents.resizeCheck.mockClear();
    session.applyAppearance({ ...defaultAppearance, mode: 'dark' });
    expect(ch0View.contents.resizeCheck).not.toHaveBeenCalled();
    expect(ch5View.contents.resizeCheck).not.toHaveBeenCalled();
    const darkFill = ch5View.element.querySelector('g.turnleaf-highlight')?.getAttribute('fill');
    expect(darkFill).not.toBe(lightFill);

    // Unloading Chapter 0 disposes its overlay and defers future Chapter 0 additions until Chapter 0 renders again
    ch0View.contents.range.mockClear();
    const unloadedCallback = mockRendition.hooks.unloaded.register.mock.calls[0]?.[0] as
      ((view: typeof ch0View) => void) | undefined;
    unloadedCallback?.(ch0View);
    expect(ch0View.element.querySelector('svg')).toBeNull();
    const deferredCh0 = { cfi: 'epubcfi(/6/2!/4/2/98:0)' };
    session.updateHighlights([...allSavedAnnotations, nonStandard, invalidCh0, deferredCh0]);
    expect(ch0View.contents.range).not.toHaveBeenCalled();

    rendered({ index: 0 }, ch0View);
    expect(
      [...ch0View.element.querySelectorAll<HTMLElement>('g.turnleaf-highlight')].map(
        (group) => group.dataset.epubcfi,
      ),
    ).toContain(deferredCh0.cfi);

    session.destroy();
  });

  it('indexes standalone img and root svg across paginated columns, computes localized fallback accessible names across all 8 locales, opens on Enter/Space without turning pages, and leaves linked illustrations untouched', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:turnleaf-inline-svg');
    const session = new ReaderSession('blob:test');
    const onIllustration = vi.fn();
    const onLocation = vi.fn();
    const onTap = vi.fn();
    const keyboardEvents: KeyboardEvent[] = [];

    const viewport = document.createElement('div');
    document.body.appendChild(viewport);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 600));

    const container = document.createElement('div');
    container.className = 'epub-container';
    Object.defineProperties(container, {
      clientWidth: { value: 400, configurable: true },
      clientHeight: { value: 600, configurable: true },
      scrollLeft: { value: 0, writable: true, configurable: true },
      scrollTop: { value: 0, writable: true, configurable: true },
    });
    const frame = document.createElement('iframe');
    container.appendChild(frame);
    viewport.appendChild(container);
    let frameOffsetLeft = 0;
    vi.spyOn(frame, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(frameOffsetLeft, 0, 1200, 600),
    );
    Object.defineProperties(frame, {
      clientWidth: { value: 1200, configurable: true },
      clientHeight: { value: 600, configurable: true },
    });

    await session.open(
      viewport,
      null,
      null,
      null,
      defaultAppearance,
      onLocation,
      onTap,
      undefined,
      (event) => {
        keyboardEvents.push(event);
      },
      onIllustration,
    );

    try {
      const relocated = getRenditionListener('relocated');
      relocated(location('epubcfi(/6/2!/4/2/1:0)'));
      onLocation.mockClear();

      const prepare = mockRendition.hooks.content.register.mock.calls[0]?.[0] as (
        contents: Contents,
      ) => Promise<void>;
      const forwardKeyListeners = mockRendition.hooks.content.register.mock.calls[1]?.[0] as
        ((contents: Contents) => void) | undefined;
      const unloaded = mockRendition.hooks.unloaded.register.mock.calls[0]?.[0] as (view: {
        contents?: Contents;
      }) => void;

      const doc = frame.contentDocument!;
      Object.defineProperty(doc, 'baseURI', {
        value: 'http://localhost/epub/OEBPS/chapter1.xhtml',
        configurable: true,
      });
      doc.body.innerHTML = `
        <figure>
          <img id="col0-img" src="images/plate1.png" alt="Plate 1: Boiler feed pump" width="800" height="600" />
          <figcaption>Figure 1.1: Boiler feed pump.</figcaption>
        </figure>
        <svg id="col0-svg-fallback" viewBox="0 0 800 600" focusable="false">
          <svg id="nested-svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" /></svg>
        </svg>
        <img id="col1-img-fallback" src="images/plate2.png" width="800" height="600" />
        <a id="col0-linked-anchor" href="second.xhtml#note-1">
          <img id="col0-linked-img" src="images/icon.png" alt="Footnote icon" width="64" height="64" />
          <svg id="col0-linked-svg" viewBox="0 0 24 24"><path d="M0 0h24v24H0z" /></svg>
        </a>
        <svg class="turnleaf-highlight-layer" aria-hidden="true" focusable="false"></svg>
      `;

      const col0Img = doc.getElementById('col0-img') as HTMLImageElement;
      const col0Svg = doc.getElementById('col0-svg-fallback') as unknown as SVGSVGElement;
      const nestedSvg = doc.getElementById('nested-svg')!;
      const col1Img = doc.getElementById('col1-img-fallback') as HTMLImageElement;
      const linkedAnchor = doc.getElementById('col0-linked-anchor') as HTMLAnchorElement;
      const linkedImg = doc.getElementById('col0-linked-img')!;
      const linkedSvg = doc.getElementById('col0-linked-svg')!;
      const highlightLayer = doc.querySelector('.turnleaf-highlight-layer')!;

      const mockColumnRect = (el: Element, columnIndex: number) => {
        const left = columnIndex * 400 + 20;
        const rect = new DOMRect(left, 40, 320, 200);
        vi.spyOn(el, 'getClientRects').mockReturnValue([rect] as unknown as DOMRectList);
        vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(rect);
      };
      mockColumnRect(col0Img, 0);
      mockColumnRect(col0Svg, 0);
      mockColumnRect(linkedAnchor, 0);
      mockColumnRect(col1Img, 1);

      const contents = {
        document: doc,
        content: doc.body,
        window: doc.defaultView!,
      } as unknown as Contents;
      mockRendition.getContents.mockReturnValue([contents]);

      await setLocalePreference('en');
      await prepare(contents);
      forwardKeyListeners?.(contents);
      session.syncVisibleColumnLinks();

      // Column 0 standalone illustrations are focusable buttons; offscreen column 1 is tabindex="-1"
      expect(col0Img.hasAttribute('data-turnleaf-illustration')).toBe(true);
      expect(col0Img.getAttribute('role')).toBe('button');
      expect(col0Img.getAttribute('aria-haspopup')).toBe('dialog');
      expect(col0Img.getAttribute('tabindex')).toBe('0');
      expect(col0Img.getAttribute('alt')).toBe('Plate 1: Boiler feed pump');
      expect(col0Img.hasAttribute('aria-label')).toBe(false);

      expect(col0Svg.hasAttribute('data-turnleaf-illustration')).toBe(true);
      expect(col0Svg.getAttribute('role')).toBe('button');
      expect(col0Svg.getAttribute('aria-haspopup')).toBe('dialog');
      expect(col0Svg.getAttribute('tabindex')).toBe('0');
      expect(col0Svg.getAttribute('focusable')).toBe('true');
      expect(col0Svg.getAttribute('aria-label')).toBe('Book illustration');

      expect(col1Img.hasAttribute('data-turnleaf-illustration')).toBe(true);
      expect(col1Img.getAttribute('role')).toBe('button');
      expect(col1Img.getAttribute('tabindex')).toBe('-1');
      expect(col1Img.getAttribute('data-turnleaf-tabindex')).toBe('0');
      expect(col1Img.getAttribute('aria-label')).toBe('Book illustration');

      // Nested SVG, linked media, and highlight overlay are NOT indexed as standalone buttons
      expect(nestedSvg.hasAttribute('tabindex')).toBe(false);
      expect(nestedSvg.hasAttribute('role')).toBe(false);
      expect(linkedImg.hasAttribute('tabindex')).toBe(false);
      expect(linkedImg.hasAttribute('role')).toBe(false);
      expect(linkedSvg.hasAttribute('tabindex')).toBe(false);
      expect(linkedSvg.hasAttribute('role')).toBe(false);
      expect(highlightLayer.hasAttribute('tabindex')).toBe(false);

      // Turning to Column 1 flips tabindex between columns
      frameOffsetLeft = -400;
      session.syncVisibleColumnLinks();
      expect(col0Img.getAttribute('tabindex')).toBe('-1');
      expect(col0Svg.getAttribute('tabindex')).toBe('-1');
      expect(col1Img.getAttribute('tabindex')).toBe('0');

      // Localized fallback aria-label updates across all 8 locales without polluting extractIllustration alt
      frameOffsetLeft = 0;
      for (const { code } of SUPPORTED_LOCALES) {
        await setLocalePreference(code);
        session.syncVisibleColumnLinks();
        expect(col0Svg.getAttribute('aria-label')).toBe(t('reader.imageViewer.illustrationAlt'));
        expect(col1Img.getAttribute('aria-label')).toBe(t('reader.imageViewer.illustrationAlt'));
        expect(col0Img.hasAttribute('aria-label')).toBe(false);
      }
      await setLocalePreference('en');
      session.syncVisibleColumnLinks();

      // Pressing Enter on focused standalone img opens viewer with col0Img as opener and does not turn pages
      mockRendition.next.mockClear();
      mockRendition.prev.mockClear();
      col0Img.focus();
      const enterEvent = new doc.defaultView!.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      col0Img.dispatchEvent(enterEvent);
      expect(enterEvent.defaultPrevented).toBe(true);
      await vi.waitFor(() => {
        expect(onIllustration).toHaveBeenCalledTimes(1);
      });
      expect(onIllustration).toHaveBeenLastCalledWith(
        expect.objectContaining({
          alt: 'Plate 1: Boiler feed pump',
          caption: 'Figure 1.1: Boiler feed pump.',
        }),
        col0Img,
      );

      // Pressing Space on focused unlabeled standalone svg opens viewer with empty alt (fallback not leaked into metadata) and does not turn pages
      col0Svg.focus();
      const spaceEvent = new doc.defaultView!.KeyboardEvent('keydown', {
        key: ' ',
        bubbles: true,
        cancelable: true,
      });
      col0Svg.dispatchEvent(spaceEvent);
      expect(spaceEvent.defaultPrevented).toBe(true);
      const actionFromSpace = resolveReaderKeyboardAction(spaceEvent, {
        hasOpenPanel: false,
        hasSelection: false,
        container: viewport,
      });
      expect(actionFromSpace).toBeNull();
      await vi.waitFor(() => {
        expect(onIllustration).toHaveBeenCalledTimes(2);
      });
      expect(onIllustration).toHaveBeenLastCalledWith(
        expect.objectContaining({
          src: 'blob:turnleaf-inline-svg',
          alt: '',
          caption: '',
          revokeOnClose: true,
        }),
        col0Svg,
      );
      expect(mockRendition.next).not.toHaveBeenCalled();
      expect(mockRendition.prev).not.toHaveBeenCalled();

      // Pressing Enter on a[href] > img activates link navigation instead of illustration viewer
      mockRendition.display.mockClear();
      linkedAnchor.focus();
      const linkEnter = new doc.defaultView!.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      linkedImg.dispatchEvent(linkEnter);
      expect(linkEnter.defaultPrevented).toBe(true);
      expect(onIllustration).toHaveBeenCalledTimes(2);
      expect(mockRendition.display).toHaveBeenCalled();

      // Chapter unload restores saved offscreen tabindex attributes cleanly
      unloaded({ contents });
      expect(col1Img.getAttribute('tabindex')).toBe('0');
      expect(col1Img.hasAttribute('data-turnleaf-tabindex')).toBe(false);
    } finally {
      await setLocalePreference('en');
      session.destroy();
      viewport.remove();
    }
  });

  it('applies normalized OPF dc:language across spine hooks, per-section hooks, and harden while ignoring undetermined metadata', async () => {
    const spineHook = createMockSpineContentHook();
    const standaloneBook = {
      packaging: { navPath: '', ncxPath: '', metadata: { language: ' zh_Hans_CN ' } },
      spine: { hooks: { content: spineHook } },
    };
    registerEpubSpineSanitizer(standaloneBook);

    const bareXhtml = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>简体中文段落</p></body></html>',
      'application/xhtml+xml',
    );
    const standaloneSection = {
      href: 'chapter-zh.xhtml',
      index: 0,
      document: bareXhtml,
      contents: bareXhtml.documentElement,
      hooks: standaloneBook.spine.hooks,
      async load() {
        await spineHook.trigger(bareXhtml, standaloneSection);
        return bareXhtml.documentElement;
      },
      render: async () => '',
    };
    standaloneBook.spine = {
      ...standaloneBook.spine,
      spineItems: [standaloneSection],
    } as typeof standaloneBook.spine;
    registerEpubSpineSanitizer(standaloneBook);

    const rendered = await standaloneSection.render();
    const reparsed = new DOMParser().parseFromString(rendered, 'text/html');
    expect(reparsed.documentElement.getAttribute('lang')).toBe('zh-Hans-CN');

    // Per-section hook forwarding and ReaderSession.harden fallback with live metadata
    const perSectionHook = createMockSpineContentHook();
    const perSectionDoc = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Section hook text</p></body></html>',
      'application/xhtml+xml',
    );
    const customSection: MockSpineSection & { hooks: { content: typeof perSectionHook } } = {
      href: 'first.xhtml',
      index: 0,
      document: perSectionDoc,
      contents: perSectionDoc.documentElement,
      hooks: { content: perSectionHook },
      async load() {
        await perSectionHook.trigger(perSectionDoc, customSection);
        return perSectionDoc.documentElement;
      },
      render: async () => '',
    };
    mockBook.spine.sections = [customSection];
    Object.defineProperty(mockBook.spine, 'spineItems', {
      value: [customSection],
      configurable: true,
    });
    (mockBook.packaging as { metadata?: { language?: string } }).metadata = {
      language: ' fr_CA ',
    };

    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    const frame = document.createElement('iframe');
    viewport.appendChild(frame);
    document.body.appendChild(viewport);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));

    try {
      await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
      const sectionOutput = await customSection.render!();
      const reparsedSection = new DOMParser().parseFromString(sectionOutput, 'text/html');
      expect(reparsedSection.documentElement.getAttribute('lang')).toBe('fr-CA');

      const prepareContents = mockRendition.hooks.content.register.mock.calls[0]?.[0];
      const liveHtmlDoc = document.implementation.createHTMLDocument('bare-live');
      liveHtmlDoc.body.innerHTML = '<p>Bonjour le monde</p>';
      await prepareContents({
        document: liveHtmlDoc,
        window: {
          frameElement: frame,
          getSelection: () => ({ removeAllRanges: () => {} }),
        },
        sectionIndex: 0,
        destroy: vi.fn(),
        on: vi.fn(),
      });
      expect(liveHtmlDoc.documentElement.getAttribute('lang')).toBe('fr-CA');

      // Undetermined OPF language must not stamp lang="und" onto bare chapters
      (mockBook.packaging as { metadata?: { language?: string } }).metadata = {
        language: 'und',
      };
      const undHtmlDoc = document.implementation.createHTMLDocument('und-live');
      undHtmlDoc.body.innerHTML = '<p>Unknown language chapter</p>';
      await prepareContents({
        document: undHtmlDoc,
        window: {
          frameElement: frame,
          getSelection: () => ({ removeAllRanges: () => {} }),
        },
        sectionIndex: 0,
        destroy: vi.fn(),
        on: vi.fn(),
      });
      expect(undHtmlDoc.documentElement.hasAttribute('lang')).toBe(false);
    } finally {
      session.destroy();
      viewport.remove();
      Reflect.deleteProperty(mockBook.spine, 'spineItems');
    }
  });

  it('resolves effective language and direction separately for illustration descriptions and captions', async () => {
    const onIllustration = vi.fn();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:turnleaf-lang-svg');
    (mockBook.packaging as { metadata?: { language?: string } }).metadata = { language: 'fr' };

    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    const frame = document.createElement('iframe');
    viewport.appendChild(frame);
    document.body.appendChild(viewport);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));

    try {
      await session.open(
        viewport,
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
        undefined,
        undefined,
        onIllustration,
      );

      const click = getRenditionListener('click');
      const doc = document.implementation.createHTMLDocument('multilingual-illustrations');
      doc.documentElement.setAttribute('lang', 'fr');
      doc.documentElement.setAttribute('dir', 'ltr');
      Object.defineProperty(doc, 'baseURI', {
        value: 'http://localhost/epub/OEBPS/chapter1.xhtml',
        configurable: true,
      });
      doc.body.innerHTML = `
        <figure id="mixed-figure">
          <img
            id="mixed-img"
            src="images/astrolabe.png"
            alt="Schematic of the brass rete"
            lang="en_GB"
            dir="ltr"
            width="1200"
            height="900"
          />
          <figcaption><p lang="ar" dir="rtl">شكل ١: شبكة الإسطرلاب النحاسية</p></figcaption>
        </figure>
        <figure id="svg-figure" lang="es" dir="ltr">
          <svg id="localized-svg" viewBox="0 0 1000 700">
            <title xml:lang="de_DE">Schnittansicht der Turbine</title>
            <rect id="localized-svg-hit" width="1000" height="700" />
          </svg>
          <figcaption>Figura 3: Sección transversal.</figcaption>
        </figure>
        <img
          id="bare-img"
          src="images/ornament.png"
          aria-label="Book illustration"
          data-turnleaf-illustration=""
          data-turnleaf-illustration-label="fallback"
          width="400"
          height="300"
        />
      `;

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

      click({ target: doc.getElementById('mixed-img'), clientX: 195, clientY: 200 }, contents);
      await vi.waitFor(() => expect(onIllustration).toHaveBeenCalledTimes(1));
      expect(onIllustration).toHaveBeenLastCalledWith(
        {
          src: 'http://localhost/epub/OEBPS/images/astrolabe.png',
          alt: 'Schematic of the brass rete',
          altLang: 'en-GB',
          altDir: 'ltr',
          caption: 'شكل ١: شبكة الإسطرلاب النحاسية',
          captionLang: 'ar',
          captionDir: 'rtl',
          naturalWidth: 1200,
          naturalHeight: 900,
          revokeOnClose: false,
        },
        frame,
      );

      click(
        { target: doc.getElementById('localized-svg-hit'), clientX: 195, clientY: 420 },
        contents,
      );
      await vi.waitFor(() => expect(onIllustration).toHaveBeenCalledTimes(2));
      expect(onIllustration).toHaveBeenLastCalledWith(
        {
          src: 'blob:turnleaf-lang-svg',
          alt: 'Schnittansicht der Turbine',
          altLang: 'de-DE',
          altDir: 'ltr',
          caption: 'Figura 3: Sección transversal.',
          captionLang: 'es',
          captionDir: 'ltr',
          naturalWidth: 1000,
          naturalHeight: 700,
          revokeOnClose: true,
        },
        frame,
      );

      click({ target: doc.getElementById('bare-img'), clientX: 195, clientY: 640 }, contents);
      await vi.waitFor(() => expect(onIllustration).toHaveBeenCalledTimes(3));
      expect(onIllustration).toHaveBeenLastCalledWith(
        {
          src: 'http://localhost/epub/OEBPS/images/ornament.png',
          alt: '',
          caption: '',
          naturalWidth: 400,
          naturalHeight: 300,
          revokeOnClose: false,
        },
        doc.getElementById('bare-img'),
      );
    } finally {
      session.destroy();
      viewport.remove();
    }
  });
});

describe('Reader return stack and excursion gating integration', () => {
  const testBook: BookRecord = {
    id: 'server:1:10',
    serverId: 'server',
    libraryId: 1,
    seriesId: 1,
    volumeId: 10,
    chapterId: 10,
    title: 'Excursion Test Book',
    author: 'Turnleaf Author',
    series: null,
    descriptionHtml: null,
    format: 'epub',
    pages: 120,
    pagesRead: 40,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastReadAt: '2026-01-02T00:00:00.000Z',
    downloadPath: 'books/server-1-10.epub',
    downloadStatus: 'available',
    fileSize: 2048,
  };
  const state = { sectionIndex: 0, page: 1, cfi: 'epubcfi(/6/2!/4/2)', href: 'chapter-1.xhtml' };
  let host: HTMLDivElement;

  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }

  async function savedReturnStack() {
    const prefs = await getPreferences([returnStackPreferenceKey(testBook.id)]);
    // Compare locators only; the "Back to N%" percentage is covered separately.
    return parseReturnStack(prefs.get(returnStackPreferenceKey(testBook.id)) ?? null).map(
      ({ cfi, href }) => ({ cfi, href }),
    );
  }

  async function savedReturnPercentages() {
    const prefs = await getPreferences([returnStackPreferenceKey(testBook.id)]);
    return parseReturnStack(prefs.get(returnStackPreferenceKey(testBook.id)) ?? null).map(
      (entry) => entry.percentage,
    );
  }

  function clickExcursion(action: 'Return' | 'Stay'): void {
    const controls = host.querySelector('[aria-label="Reading excursion controls"]');
    [...(controls?.querySelectorAll('button') ?? [])]
      .find((btn) => btn.getAttribute('aria-label')?.startsWith(action))
      ?.click();
  }

  function clickInternalLink(href: string): void {
    const click = [...mockRendition.on.mock.calls]
      .reverse()
      .find(([name]) => name === 'click')?.[1] as
      ((event: unknown, contents: unknown) => void) | undefined;
    const anchor = document.createElement('a');
    anchor.setAttribute('href', href);
    click?.(
      { target: anchor, clientX: 100 },
      { window: { getSelection: () => ({ isCollapsed: true }) } },
    );
  }

  function mountReader(
    options: {
      initialCfi?: string | null;
      initialXPath?: string | null;
      initialPercentage?: number | null;
      initialRemoteAdoption?: {
        fallback: {
          cfi: string | null;
          xpath: string | null;
          percentage: number | null;
        } | null;
        accept: (resolvedCfi?: string) => Promise<boolean>;
        abort?: () => void;
      } | null;
      onBack?: () => void;
      onSyncLatest?: (manual: boolean) => Promise<{
        xpath: string | null;
        percentage: number | null;
        accept?: (resolvedCfi?: string) => Promise<void>;
      } | null>;
      registerBackHandler?: (handler: () => boolean) => () => void;
      registerBeforeFlush?: (handler: () => void) => () => void;
    } = {},
  ) {
    return mount(Reader, {
      target: host,
      props: {
        bookUrl: 'book.epub',
        bookId: testBook.id,
        title: testBook.title,
        initialCfi: options.initialCfi ?? null,
        initialXPath: options.initialXPath ?? null,
        initialPercentage: options.initialPercentage ?? null,
        initialRemoteAdoption: options.initialRemoteAdoption ?? null,
        onBack: options.onBack ?? vi.fn(),
        onRelocated: (loc) => {
          void saveLocalProgress(testBook, loc.cfi, loc.xpath, loc.percentage, loc.spineIndex);
        },
        ...(options.onSyncLatest ? { onSyncLatest: options.onSyncLatest } : {}),
        ...(options.registerBackHandler
          ? { registerBackHandler: options.registerBackHandler }
          : {}),
        ...(options.registerBeforeFlush
          ? { registerBeforeFlush: options.registerBeforeFlush }
          : {}),
      },
    });
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    appStateListeners.length = 0;
    if (!Element.prototype.animate) {
      Element.prototype.animate = () => {
        const anim = { onfinish: null as (() => void) | null, cancel: () => {}, finish: () => {} };
        queueMicrotask(() => anim.onfinish?.());
        return anim as unknown as Animation;
      };
    }
    const makeDoc = (bodyHtml: string): Document =>
      new DOMParser().parseFromString(`<html><body>${bodyHtml}</body></html>`, 'text/html');
    const sections: MockSpineSection[] = [
      {
        href: 'chapter-1.xhtml',
        index: 0,
        document: makeDoc('<p>Opening paragraph highlight</p>'),
        load: vi.fn(async () => {}),
        unload: vi.fn(),
        cfiFromRange: vi.fn(() => 'epubcfi(/6/2!/4/2)'),
      },
      {
        href: 'chapter-2.xhtml',
        index: 1,
        document: makeDoc('<p>Search match in chapter 2</p>'),
        load: vi.fn(async () => {}),
        unload: vi.fn(),
        cfiFromRange: vi.fn(() => 'epubcfi(/6/4!/4/8)'),
      },
      {
        href: 'endnotes.xhtml',
        index: 2,
        document: makeDoc('<p>Endnotes text</p>'),
        load: vi.fn(async () => {}),
        unload: vi.fn(),
        cfiFromRange: vi.fn(() => 'epubcfi(/6/6!/4/2)'),
      },
    ];
    mockBook.packaging = { navPath: '', ncxPath: '' };
    mockBook.spine.hooks.content = createMockSpineContentHook();
    mockBook.spine.sections = sections;
    mockBook.navigation.toc = [
      { label: 'Chapter 1', href: 'chapter-1.xhtml' },
      { label: 'Chapter 2', href: 'chapter-2.xhtml' },
      { label: 'Endnotes', href: 'endnotes.xhtml' },
    ];
    mockRendition.location = undefined;
    mockRendition.setContents([]);
    mockRendition.resize.mockImplementation(() => {});
    (mockRendition as { views?: unknown }).views = undefined;

    const emitCurrent = () => {
      const relocated = [...mockRendition.on.mock.calls]
        .reverse()
        .find(([name]) => name === 'relocated')?.[1];
      if (typeof relocated === 'function') {
        relocated({
          start: {
            cfi: state.cfi,
            href: state.href,
            index: state.sectionIndex,
            percentage: (state.sectionIndex + (state.page - 1) / 4) / sections.length,
            displayed: { page: state.page, total: 4 },
          },
        } as Location);
      }
    };
    mockRendition.display.mockImplementation(async (target?: string) => {
      if (!target) {
        Object.assign(state, {
          sectionIndex: 0,
          href: 'chapter-1.xhtml',
          page: 1,
          cfi: 'epubcfi(/6/2!/4/2)',
        });
      } else if (target.startsWith('epubcfi(')) {
        const idx = target.includes('/6/6!') ? 2 : target.includes('/6/4!') ? 1 : 0;
        Object.assign(state, {
          cfi: target,
          sectionIndex: idx,
          href: sections[idx]!.href,
          page: target.endsWith('/6)') ? 2 : 1,
        });
      } else {
        const cleanHref = target.split('#')[0] ?? target;
        const found = sections.find((s) => s.href === cleanHref) ?? sections[0]!;
        Object.assign(state, {
          sectionIndex: found.index,
          href: found.href,
          page: 1,
          cfi: `epubcfi(/6/${(found.index + 1) * 2}!/4/2)`,
        });
      }
      emitCurrent();
    });
    mockRendition.next = vi.fn(async () => {
      state.page += 1;
      state.cfi = `epubcfi(/6/${(state.sectionIndex + 1) * 2}!/4/${state.page * 2 + 2})`;
      emitCurrent();
    });
    mockRendition.prev = vi.fn(async () => {
      state.page = Math.max(1, state.page - 1);
      state.cfi = `epubcfi(/6/${(state.sectionIndex + 1) * 2}!/4/${state.page * 2})`;
      emitCurrent();
    });

    const values = new Map<string, string>();
    const storage: Storage = {
      get length() {
        return values.size;
      },
      clear: () => values.clear(),
      getItem: (key) => values.get(key) ?? null,
      key: (index) => [...values.keys()][index] ?? null,
      removeItem: (key) => values.delete(key),
      setItem: (key, value) => values.set(key, value),
    };
    Object.defineProperty(window, 'localStorage', { value: storage, configurable: true });
    host = document.createElement('div');
    document.body.innerHTML = '';
    document.body.append(host);
    await reconcileBooks('server', [testBook]);
  });

  it('preserves restored CFI in the return stack and history across Contents, Search, Bookmark, and Highlight jumps', async () => {
    const restoredCfi = 'epubcfi(/6/4!/4/2)';
    await saveLocalProgress(testBook, restoredCfi, '//body/DocFragment[2]/body/p[1]', 0.35, 1);
    const bookmarks = toggleBookmark(
      [],
      { cfi: 'epubcfi(/6/6!/4/2)', href: 'endnotes.xhtml', percentage: 0.7 },
      '2026-01-01T00:00:00.000Z',
    );
    const annotations = addAnnotation(
      [],
      'epubcfi(/6/2!/4/2)',
      'Opening paragraph highlight',
      '',
      '2026-01-01T00:00:00.000Z',
    );
    await setPreference(`readerBookmarks:${testBook.id}`, JSON.stringify(bookmarks));
    await setPreference(`readerAnnotations:${testBook.id}`, JSON.stringify(annotations));

    const reader = mountReader({ initialCfi: restoredCfi, initialPercentage: 0.35 });
    await settle();

    let prefs = await getPreferences([`readerHistory:${testBook.id}`]);
    expect(parseLocationHistory(prefs.get(`readerHistory:${testBook.id}`) ?? null)[0]?.cfi).toBe(
      restoredCfi,
    );

    // 1. Contents jump
    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Contents"]')?.click();
    await settle();
    [...host.querySelectorAll<HTMLButtonElement>('#reader-contents button')]
      .find((btn) => btn.textContent?.trim() === 'Endnotes')
      ?.click();
    await settle();

    expect((await getReadingState(testBook.id))?.cfi).toBe(restoredCfi);
    expect(await savedReturnStack()).toEqual([{ cfi: restoredCfi, href: 'chapter-2.xhtml' }]);
    expect(await savedReturnPercentages()).toEqual([expect.any(Number)]);
    prefs = await getPreferences([`readerHistory:${testBook.id}`]);
    expect(
      parseLocationHistory(prefs.get(`readerHistory:${testBook.id}`) ?? null).map((i) => i.cfi),
    ).toContain(restoredCfi);

    clickExcursion('Return');
    await settle();
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();

    // 2. Search result jump (uses search match bar and keeps reading_state gated)
    host.querySelector<HTMLButtonElement>('[aria-label="Search this book"]')?.click();
    await settle();
    const searchInput = host.querySelector<HTMLInputElement>('#reader-search-query')!;
    searchInput.value = 'match';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    searchInput.form?.requestSubmit();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Search results"] button')?.click();
    await settle();

    expect((await getReadingState(testBook.id))?.cfi).toBe(restoredCfi);
    expect(host.querySelector('#reader-search-match-bar')).not.toBeNull();
    host
      .querySelector<HTMLButtonElement>(
        '#reader-search-match-bar [aria-label="Close search match bar"]',
      )
      ?.click();
    await settle();
    expect(host.querySelector('#reader-search-match-bar')).toBeNull();
    expect((await getReadingState(testBook.id))?.cfi).toBe(restoredCfi);
    clickExcursion('Return');
    await settle();
    expect((await getReadingState(testBook.id))?.cfi).toBe(restoredCfi);
    expect(host.querySelector('#reader-search-match-bar')).toBeNull();
    expect(state.cfi).toBe(restoredCfi);

    // 3. Bookmark jump
    host.querySelector<HTMLButtonElement>('[aria-label="Marks, bookmarks and history"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-location"]')?.click();
    await settle();

    expect((await getReadingState(testBook.id))?.cfi).toBe(restoredCfi);
    expect(await savedReturnStack()).toEqual([{ cfi: restoredCfi, href: 'chapter-2.xhtml' }]);
    clickExcursion('Return');
    await settle();

    // 4. Highlight jump
    host
      .querySelector<HTMLButtonElement>('[aria-label="Notes: highlights and annotations"]')
      ?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('#reader-annotations article button')?.click();
    await settle();

    expect((await getReadingState(testBook.id))?.cfi).toBe(restoredCfi);
    expect(await savedReturnStack()).toEqual([{ cfi: restoredCfi, href: 'chapter-2.xhtml' }]);
    await unmount(reader);
  });

  it('keeps Return and Stay active across multi-page endnotes, unwinds nested links via Back/Return, and survives restarts', async () => {
    const chapterCfi = 'epubcfi(/6/4!/4/2)';
    await saveLocalProgress(testBook, chapterCfi, '//body/DocFragment[2]/body/p[1]', 0.35, 1);

    const back = { current: null as (() => boolean) | null };
    const registerBackHandler = (handler: () => boolean) => {
      back.current = handler;
      return () => {
        back.current = null;
      };
    };
    const reader = mountReader({
      initialCfi: chapterCfi,
      initialPercentage: 0.35,
      registerBackHandler,
    });
    await settle();

    clickInternalLink('endnotes.xhtml#fn1');
    await mockRendition.display('epubcfi(/6/6!/4/2)');
    await settle();

    host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')?.click();
    await settle();

    const endnotePage2Cfi = state.cfi;
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();
    expect((await getReadingState(testBook.id))?.cfi).toBe(chapterCfi);
    const pendingBeforeRestart = await getPendingSync('server');
    expect(pendingBeforeRestart).toHaveLength(1);
    expect(JSON.parse(pendingBeforeRestart[0]!.payload).bookScrollId).toBe('//body/p[1]');

    clickInternalLink('chapter-1.xhtml#ref');
    await mockRendition.display('epubcfi(/6/2!/4/2)');
    await settle();

    expect(await savedReturnStack()).toEqual([
      { cfi: endnotePage2Cfi, href: 'endnotes.xhtml' },
      { cfi: chapterCfi, href: 'chapter-2.xhtml' },
    ]);

    await unmount(reader);
    const reopenedAtExcursion = mountReader({
      initialCfi: 'epubcfi(/6/2!/4/2)',
      registerBackHandler,
    });
    await settle();

    expect(host.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();
    back.current?.();
    await settle();
    expect(state.cfi).toBe(endnotePage2Cfi);
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

    clickExcursion('Return');
    await settle();
    expect(state.cfi).toBe(chapterCfi);
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();

    clickInternalLink('endnotes.xhtml#fn2');
    await mockRendition.display('epubcfi(/6/6!/4/2)');
    await settle();

    await unmount(reopenedAtExcursion);
    const savedState = await getReadingState(testBook.id);
    expect(savedState?.cfi).toBe(chapterCfi);

    const reopenedFromCommitted = mountReader({
      initialCfi: savedState?.cfi ?? null,
      initialPercentage: savedState?.percentage ?? null,
    });
    await settle();

    expect(state.cfi).toBe(chapterCfi);
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    const pendingAfterRestart = await getPendingSync('server');
    expect(JSON.parse(pendingAfterRestart[0]!.payload).bookScrollId).toBe('//body/p[1]');

    host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')?.click();
    await settle();
    expect((await getReadingState(testBook.id))?.cfi).toBe(state.cfi);
    await unmount(reopenedFromCommitted);
  });

  it('commits Stay confirmation in one tap, commits unread 0% jumps immediately, and clears stack on remote sync', async () => {
    const unreadReader = mountReader({ initialCfi: null, initialPercentage: null });
    await settle();
    expect(state.cfi).toBe('epubcfi(/6/2!/4/2)');

    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Contents"]')?.click();
    await settle();
    [...host.querySelectorAll<HTMLButtonElement>('#reader-contents button')]
      .find((btn) => btn.textContent?.trim() === 'Chapter 2')
      ?.click();
    await settle();

    const committedChapter2Cfi = 'epubcfi(/6/4!/4/2)';
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect((await getReadingState(testBook.id))?.cfi).toBe(committedChapter2Cfi);

    host.querySelector<HTMLButtonElement>('[aria-label="Contents"]')?.click();
    await settle();
    [...host.querySelectorAll<HTMLButtonElement>('#reader-contents button')]
      .find((btn) => btn.textContent?.trim() === 'Endnotes')
      ?.click();
    await settle();

    const endnotesCfi = 'epubcfi(/6/6!/4/2)';
    expect((await getReadingState(testBook.id))?.cfi).toBe(committedChapter2Cfi);
    clickExcursion('Stay');
    await settle();

    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect((await getReadingState(testBook.id))?.cfi).toBe(endnotesCfi);
    expect(await getPendingSync('server')).toHaveLength(1);
    expect(await savedReturnStack()).toEqual([]);

    clickInternalLink('chapter-1.xhtml#back');
    await mockRendition.display('epubcfi(/6/2!/4/2)');
    await settle();
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

    await unmount(unreadReader);
    const acceptRemote = vi.fn(async () => {});
    const syncReader = mountReader({
      initialCfi: 'epubcfi(/6/2!/4/2)',
      onSyncLatest: async () => ({ xpath: null, percentage: 0.5, accept: acceptRemote }),
    });
    await settle();

    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')?.click();
    await settle();
    [...host.querySelectorAll('button')]
      .find((btn) => btn.textContent?.includes('Go to latest position'))
      ?.click();
    await settle();

    expect(acceptRemote).toHaveBeenCalledOnce();
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect(await savedReturnStack()).toEqual([]);
    await unmount(syncReader);
  });

  it('preserves return stack across resize-aborted Return and honors concurrent Stay during in-flight Return', async () => {
    const chapterCfi = 'epubcfi(/6/4!/4/6)';
    await saveLocalProgress(testBook, chapterCfi, '//body/DocFragment[2]/body/p[2]', 0.4, 1);

    const reader = mountReader({ initialCfi: chapterCfi, initialPercentage: 0.4 });
    await settle();

    // Enter a two-level excursion (chapter -> endnotes -> chapter-1)
    clickInternalLink('endnotes.xhtml#fn1');
    await mockRendition.display('epubcfi(/6/6!/4/6)');
    await settle();
    clickInternalLink('chapter-1.xhtml#ref');
    await mockRendition.display('epubcfi(/6/2!/4/2)');
    await settle();

    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/6!/4/6)', href: 'endnotes.xhtml' },
      { cfi: chapterCfi, href: 'chapter-2.xhtml' },
    ]);

    // 1. Resize-aborted Return does not fall back to target.href page 1, pop the stack, or open an error dialog
    mockRendition.display.mockClear();
    mockRendition.display.mockRejectedValueOnce(
      new DOMException('Display aborted during resize', 'AbortError'),
    );
    clickExcursion('Return');
    await settle();

    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('epubcfi(/6/6!/4/6)');
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/6!/4/6)', href: 'endnotes.xhtml' },
      { cfi: chapterCfi, href: 'chapter-2.xhtml' },
    ]);

    // 2. Concurrent Stay clicked while Return displayCfi is still in flight is not overwritten by stale remaining stack
    let resolveInFlightReturn!: () => void;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveInFlightReturn = resolve;
        }),
    );
    clickExcursion('Return');
    clickExcursion('Stay');
    resolveInFlightReturn();
    await settle();

    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect(await savedReturnStack()).toEqual([]);

    await unmount(reader);
  });

  it('binds jump A and page turns to their owning relocations before committing after reading on', async () => {
    const chapterCfi = 'epubcfi(/6/4!/4/2)';
    await saveLocalProgress(testBook, chapterCfi, '//body/DocFragment[2]/body/p[1]', 0.35, 1);

    const reader = mountReader({ initialCfi: chapterCfi, initialPercentage: 0.35 });
    await settle();

    const relocated = [...mockRendition.on.mock.calls]
      .reverse()
      .find(([name]) => name === 'relocated')?.[1] as ((loc: Location) => void) | undefined;
    expect(relocated).toBeTypeOf('function');

    // Hold relocation RAFs while starting jump A (Endnotes) followed immediately by page turn B (Next page)
    mockRendition.display.mockImplementationOnce(async () => {});
    mockRendition.next.mockImplementationOnce(async () => {});

    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Contents"]')?.click();
    await settle();
    [...host.querySelectorAll<HTMLButtonElement>('#reader-contents button')]
      .find((btn) => btn.textContent?.trim() === 'Endnotes')
      ?.click();
    host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')?.click();
    await settle();

    // Emit relocation A (jump destination) followed by relocation B (excursion page turn)
    Object.assign(state, {
      sectionIndex: 2,
      href: 'endnotes.xhtml',
      page: 1,
      cfi: 'epubcfi(/6/6!/4/2)',
    });
    relocated!({
      start: {
        cfi: state.cfi,
        href: state.href,
        index: state.sectionIndex,
        percentage: 2 / 3,
        displayed: { page: 1, total: 4 },
      },
    } as Location);
    await settle();

    expect(host.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();
    expect(await savedReturnStack()).toEqual([{ cfi: chapterCfi, href: 'chapter-2.xhtml' }]);
    expect((await getReadingState(testBook.id))?.cfi).toBe(chapterCfi);

    Object.assign(state, {
      sectionIndex: 2,
      href: 'endnotes.xhtml',
      page: 2,
      cfi: 'epubcfi(/6/6!/4/6)',
    });
    relocated!({
      start: {
        cfi: state.cfi,
        href: state.href,
        index: state.sectionIndex,
        percentage: (2 + 1 / 4) / 3,
        displayed: { page: 2, total: 4 },
      },
    } as Location);
    await settle();

    // Relocation B is owned by the excursion: browsing keeps Back to and the synced position.
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();
    expect(await savedReturnStack()).toEqual([{ cfi: chapterCfi, href: 'chapter-2.xhtml' }]);
    expect((await getReadingState(testBook.id))?.cfi).toBe(chapterCfi);

    for (let turn = 0; turn < 2; turn += 1) {
      host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')?.click();
      await settle();
    }

    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect(await savedReturnStack()).toEqual([]);
    const savedState = await getReadingState(testBook.id);
    expect(savedState?.cfi).toBe(state.cfi);
    expect(savedState?.cfi).not.toBe(chapterCfi);
    const pending = await getPendingSync('server');
    expect(pending).toHaveLength(1);
    expect(JSON.parse(pending[0]!.payload).bookScrollId).toBeNull();

    await unmount(reader);
  });

  it('defers return-stack pop until destination relocation settles when Next or Stay runs during a held Return relocation RAF', async () => {
    const chapterCfi = 'epubcfi(/6/4!/4/2)';
    const nextChapterCfi = 'epubcfi(/6/4!/4/6)';
    await saveLocalProgress(testBook, chapterCfi, '//body/DocFragment[2]/body/p[1]', 0.333333, 1);

    const docForRange = new DOMParser().parseFromString(
      '<html><body><p id="p1">First</p><p id="p2">Second</p><p id="p3">Third</p></body></html>',
      'text/html',
    );
    mockRendition.getRange.mockImplementation((cfi: string) => {
      const id = cfi.endsWith('/6)') ? 'p2' : cfi.endsWith('/8)') ? 'p3' : 'p1';
      const el = docForRange.getElementById(id)!;
      const range = docForRange.createRange();
      range.selectNodeContents(el);
      return range;
    });

    const reader = mountReader({ initialCfi: chapterCfi, initialPercentage: 1 / 3 });
    await settle();

    const getRelocated = () =>
      [...mockRendition.on.mock.calls].reverse().find(([name]) => name === 'relocated')?.[1] as (
        loc: Location,
      ) => void;

    // 1. Hold relocation RAF after Return display resolves, then issue Next
    clickInternalLink('endnotes.xhtml#fn1');
    await mockRendition.display('epubcfi(/6/6!/4/2)');
    await settle();
    expect(await savedReturnStack()).toEqual([{ cfi: chapterCfi, href: 'chapter-2.xhtml' }]);

    const queuedRafs: Array<() => void> = [];
    mockRendition.display.mockImplementationOnce(async (target?: string) => {
      Object.assign(state, {
        sectionIndex: 1,
        href: 'chapter-2.xhtml',
        page: 1,
        cfi: target ?? chapterCfi,
      });
      const snapshot = { ...state };
      queuedRafs.push(() => {
        getRelocated()({
          start: {
            cfi: snapshot.cfi,
            href: snapshot.href,
            index: snapshot.sectionIndex,
            percentage: 1 / 3,
            displayed: { page: snapshot.page, total: 4 },
          },
        } as Location);
      });
    });
    mockRendition.next.mockImplementationOnce(async () => {
      Object.assign(state, {
        sectionIndex: 1,
        href: 'chapter-2.xhtml',
        page: 2,
        cfi: nextChapterCfi,
      });
      const snapshot = { ...state };
      queuedRafs.push(() => {
        getRelocated()({
          start: {
            cfi: snapshot.cfi,
            href: snapshot.href,
            index: snapshot.sectionIndex,
            percentage: (1 + 1 / 4) / 3,
            displayed: { page: snapshot.page, total: 4 },
          },
        } as Location);
      });
    });

    clickExcursion('Return');
    await settle();
    // Return display resolved, but destination relocation RAF is still held: stack is NOT popped yet
    expect(queuedRafs).toHaveLength(1);
    expect(await savedReturnStack()).toEqual([{ cfi: chapterCfi, href: 'chapter-2.xhtml' }]);

    host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')?.click();
    await settle();
    expect(queuedRafs).toHaveLength(2);

    while (queuedRafs.length > 0) {
      queuedRafs.shift()?.();
    }
    await settle();

    const expectedNextPercentage = (1 + 1 / 4) / 3;
    expect(state.cfi).toBe(nextChapterCfi);
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect(await savedReturnStack()).toEqual([]);
    expect(
      host.querySelector('.reader-progress[role="progressbar"]')?.getAttribute('aria-valuenow'),
    ).toBe(String(Math.round(expectedNextPercentage * 100)));
    const stateAfterNext = await getReadingState(testBook.id);
    expect(stateAfterNext?.cfi).toBe(nextChapterCfi);
    expect(stateAfterNext?.xpath).toBe('//body/DocFragment[2]/body/p[2]');
    expect(stateAfterNext?.percentage).toBeCloseTo(expectedNextPercentage, 5);
    const pendingAfterNext = await getPendingSync('server');
    expect(pendingAfterNext).toHaveLength(1);
    expect(JSON.parse(pendingAfterNext[0]!.payload)).toEqual(
      expect.objectContaining({
        pageNum: 1,
        bookScrollId: '//body/p[2]',
      }),
    );

    // 2. Hold relocation RAF after Return display resolves on a nested stack, then issue Stay
    clickInternalLink('endnotes.xhtml#fn2');
    await mockRendition.display('epubcfi(/6/6!/4/6)');
    await settle();
    clickInternalLink('chapter-1.xhtml#intro');
    await mockRendition.display('epubcfi(/6/2!/4/2)');
    await settle();
    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/6!/4/6)', href: 'endnotes.xhtml' },
      { cfi: nextChapterCfi, href: 'chapter-2.xhtml' },
    ]);

    mockRendition.display.mockImplementationOnce(async (target?: string) => {
      Object.assign(state, {
        sectionIndex: 2,
        href: 'endnotes.xhtml',
        page: 2,
        cfi: target ?? 'epubcfi(/6/6!/4/6)',
      });
      const snapshot = { ...state };
      queuedRafs.push(() => {
        getRelocated()({
          start: {
            cfi: snapshot.cfi,
            href: snapshot.href,
            index: snapshot.sectionIndex,
            percentage: (2 + 1 / 4) / 3,
            displayed: { page: snapshot.page, total: 4 },
          },
        } as Location);
      });
    });

    clickExcursion('Return');
    await settle();
    expect(queuedRafs).toHaveLength(1);
    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/6!/4/6)', href: 'endnotes.xhtml' },
      { cfi: nextChapterCfi, href: 'chapter-2.xhtml' },
    ]);

    clickExcursion('Stay');
    await settle();
    expect(await savedReturnStack()).toEqual([]);

    queuedRafs.shift()?.();
    await settle();

    const expectedStayPercentage = (2 + 1 / 4) / 3;
    expect(state.cfi).toBe('epubcfi(/6/6!/4/6)');
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect(await savedReturnStack()).toEqual([]);
    expect(
      host.querySelector('.reader-progress[role="progressbar"]')?.getAttribute('aria-valuenow'),
    ).toBe(String(Math.round(expectedStayPercentage * 100)));
    const stateAfterStay = await getReadingState(testBook.id);
    expect(stateAfterStay?.cfi).toBe('epubcfi(/6/6!/4/6)');
    expect(stateAfterStay?.xpath).toBe('//body/DocFragment[3]/body/p[2]');
    expect(stateAfterStay?.percentage).toBeCloseTo(expectedStayPercentage, 5);
    const pendingAfterStay = await getPendingSync('server');
    expect(pendingAfterStay).toHaveLength(1);
    expect(JSON.parse(pendingAfterStay[0]!.payload)).toEqual(
      expect.objectContaining({
        pageNum: 2,
        bookScrollId: '//body/p[2]',
      }),
    );

    // 3. Also verify EPUB.js live-location RAFs where Next updates live state before Return's held RAF runs
    clickInternalLink('chapter-1.xhtml#fn3');
    await mockRendition.display('epubcfi(/6/2!/4/2)');
    await settle();
    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/6!/4/6)', href: 'endnotes.xhtml' },
    ]);

    const emitLiveLocation = () => {
      getRelocated()({
        start: {
          cfi: state.cfi,
          href: state.href,
          index: state.sectionIndex,
          percentage: (state.sectionIndex + (state.page - 1) / 4) / 3,
          displayed: { page: state.page, total: 4 },
        },
      } as Location);
    };
    mockRendition.display.mockImplementationOnce(async (target?: string) => {
      Object.assign(state, {
        sectionIndex: 2,
        href: 'endnotes.xhtml',
        page: 2,
        cfi: target ?? 'epubcfi(/6/6!/4/6)',
      });
      queuedRafs.push(emitLiveLocation);
    });
    mockRendition.next.mockImplementationOnce(async () => {
      Object.assign(state, {
        sectionIndex: 2,
        href: 'endnotes.xhtml',
        page: 3,
        cfi: 'epubcfi(/6/6!/4/8)',
      });
      queuedRafs.push(emitLiveLocation);
    });

    clickExcursion('Return');
    await settle();
    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/6!/4/6)', href: 'endnotes.xhtml' },
    ]);
    host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')?.click();
    await settle();
    while (queuedRafs.length > 0) {
      queuedRafs.shift()?.();
    }
    await settle();

    expect(state.cfi).toBe('epubcfi(/6/6!/4/8)');
    expect(await savedReturnStack()).toEqual([]);
    expect((await getReadingState(testBook.id))?.cfi).toBe('epubcfi(/6/6!/4/8)');
    expect(JSON.parse((await getPendingSync('server'))[0]!.payload)).toEqual(
      expect.objectContaining({
        pageNum: 2,
        bookScrollId: '//body/p[3]',
      }),
    );

    // 4. Also verify single-entry Return held RAF followed by Stay matches settled visible CFI
    clickInternalLink('chapter-1.xhtml#fn4');
    await mockRendition.display('epubcfi(/6/2!/4/2)');
    await settle();
    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/6!/4/8)', href: 'endnotes.xhtml' },
    ]);

    mockRendition.display.mockImplementationOnce(async (target?: string) => {
      Object.assign(state, {
        sectionIndex: 2,
        href: 'endnotes.xhtml',
        page: 3,
        cfi: target ?? 'epubcfi(/6/6!/4/8)',
      });
      queuedRafs.push(emitLiveLocation);
    });
    clickExcursion('Return');
    await settle();
    expect(queuedRafs).toHaveLength(1);
    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/6!/4/8)', href: 'endnotes.xhtml' },
    ]);

    clickExcursion('Stay');
    await settle();
    expect(await savedReturnStack()).toEqual([]);

    queuedRafs.shift()?.();
    await settle();

    expect(state.cfi).toBe('epubcfi(/6/6!/4/8)');
    expect(await savedReturnStack()).toEqual([]);
    expect((await getReadingState(testBook.id))?.cfi).toBe('epubcfi(/6/6!/4/8)');
    expect(JSON.parse((await getPendingSync('server'))[0]!.payload)).toEqual(
      expect.objectContaining({
        pageNum: 2,
        bookScrollId: '//body/p[3]',
      }),
    );
    mockRendition.getRange.mockReset();
    await unmount(reader);
  });

  it('orders remote adoption and stack clearing with active navigation so an excursion started during paused remote acceptance stays gated', async () => {
    const initialRemote = {
      chapterId: testBook.chapterId,
      pageNum: 20,
      bookScrollId: '//body/DocFragment[1]/body/p[1]',
      seriesId: testBook.seriesId,
      volumeId: testBook.volumeId,
      libraryId: testBook.libraryId,
      lastModifiedUtc: '2026-01-02T00:00:00.000Z',
    };
    const adoptedRemote = {
      ...initialRemote,
      pageNum: 60,
      bookScrollId: '//body/DocFragment[2]/body/p[1]',
      lastModifiedUtc: '2026-01-03T00:00:00.000Z',
    };
    expect(await saveRemoteProgress(testBook, initialRemote, null)).toBe(true);

    const nativeSpy = vi
      .spyOn(Capacitor, 'isNativePlatform')
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true);

    let notifyAcceptPaused!: () => void;
    const acceptPaused = new Promise<void>((resolve) => {
      notifyAcceptPaused = resolve;
    });
    let releaseAccept!: () => void;
    const acceptGate = new Promise<void>((resolve) => {
      releaseAccept = resolve;
    });

    const reader = mountReader({
      initialCfi: null,
      initialPercentage: 20 / testBook.pages,
      onSyncLatest: async () => {
        const localSnapshot = await getReadingState(testBook.id);
        return {
          xpath: adoptedRemote.bookScrollId,
          percentage: adoptedRemote.pageNum / testBook.pages,
          accept: async (resolvedCfi) => {
            expect(resolvedCfi).toBe('epubcfi(/6/4!/4/2)');
            notifyAcceptPaused();
            await acceptGate;
            expect(
              await saveRemoteProgress(testBook, adoptedRemote, localSnapshot, resolvedCfi),
            ).toBe(true);
          },
        };
      },
    });
    nativeSpy.mockRestore();
    await settle();
    expect(appStateListeners).toHaveLength(1);

    // 1. Start background syncLatestLocation(false); restore remote target first, then pause inside progress.accept(resolvedCfi)
    appStateListeners[0]!({ isActive: false });
    appStateListeners[0]!({ isActive: true });
    await acceptPaused;

    // Establish a gated excursion from the restored remote position while remote acceptance is paused
    clickInternalLink('endnotes.xhtml#fn1');
    await mockRendition.display('epubcfi(/6/6!/4/2)');
    await settle();
    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/4!/4/2)', href: 'chapter-2.xhtml' },
    ]);

    // Release remote acceptance, then turn a page inside the excursion
    releaseAccept();
    await settle();

    host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')?.click();
    await settle();

    expect(state.cfi).toBe('epubcfi(/6/6!/4/6)');
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();
    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/4!/4/2)', href: 'chapter-2.xhtml' },
    ]);
    const readingStateAfterPageTurn = await getReadingState(testBook.id);
    expect(readingStateAfterPageTurn?.xpath).toBe(adoptedRemote.bookScrollId);
    expect(readingStateAfterPageTurn?.percentage).toBeCloseTo(0.5, 5);
    expect(readingStateAfterPageTurn?.cfi).toBe('epubcfi(/6/4!/4/2)');
    expect(readingStateAfterPageTurn?.pendingSync).toBe(false);
    expect(await getPendingSync('server')).toEqual([]);

    await unmount(reader);

    // 2. Also verify teardown during remote acceptance preserves persisted returnStack without clearing before acceptance completes
    let notifyTeardownAcceptPaused!: () => void;
    const teardownAcceptPaused = new Promise<void>((resolve) => {
      notifyTeardownAcceptPaused = resolve;
    });
    let releaseTeardownAccept!: () => void;
    const teardownAcceptGate = new Promise<void>((resolve) => {
      releaseTeardownAccept = resolve;
    });
    const manualSyncReader = mountReader({
      initialCfi: 'epubcfi(/6/6!/4/6)',
      initialPercentage: 0.5,
      onSyncLatest: async () => ({
        xpath: '//body/DocFragment[2]/body/p[1]',
        percentage: 0.5,
        accept: async () => {
          notifyTeardownAcceptPaused();
          await teardownAcceptGate;
        },
      }),
    });
    await settle();
    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/4!/4/2)', href: 'chapter-2.xhtml' },
    ]);

    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')?.click();
    await settle();
    [...host.querySelectorAll('button')]
      .find((btn) => btn.textContent?.includes('Go to latest position'))
      ?.click();
    await teardownAcceptPaused;

    await unmount(manualSyncReader);
    releaseTeardownAccept();
    await settle();

    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/4!/4/2)', href: 'chapter-2.xhtml' },
    ]);

    // 3. Also verify manual confirmSyncLocation paused inside accept(resolvedCfi) keeps a concurrent excursion gated across page turns
    await setPreference(returnStackPreferenceKey(testBook.id), '[]');
    const manualAdoptedRemote = {
      ...initialRemote,
      pageNum: 80,
      bookScrollId: '//body/DocFragment[3]/body/p[1]',
      lastModifiedUtc: '2026-01-04T00:00:00.000Z',
    };
    let notifyManualAcceptPaused!: () => void;
    const manualAcceptPaused = new Promise<void>((resolve) => {
      notifyManualAcceptPaused = resolve;
    });
    let releaseManualAccept!: () => void;
    const manualAcceptGate = new Promise<void>((resolve) => {
      releaseManualAccept = resolve;
    });
    const confirmExcursionReader = mountReader({
      initialCfi: null,
      initialPercentage: 0.5,
      onSyncLatest: async () => {
        const localSnapshot = await getReadingState(testBook.id);
        return {
          xpath: manualAdoptedRemote.bookScrollId,
          percentage: manualAdoptedRemote.pageNum / testBook.pages,
          accept: async (resolvedCfi) => {
            expect(resolvedCfi).toBe('epubcfi(/6/6!/4/2)');
            notifyManualAcceptPaused();
            await manualAcceptGate;
            expect(
              await saveRemoteProgress(testBook, manualAdoptedRemote, localSnapshot, resolvedCfi),
            ).toBe(true);
          },
        };
      },
    });
    await settle();

    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')?.click();
    await settle();
    [...host.querySelectorAll('button')]
      .find((btn) => btn.textContent?.includes('Go to latest position'))
      ?.click();
    await manualAcceptPaused;

    clickInternalLink('chapter-1.xhtml#ref1');
    await mockRendition.display('epubcfi(/6/2!/4/2)');
    await settle();
    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/6!/4/2)', href: 'endnotes.xhtml' },
    ]);

    releaseManualAccept();
    await settle();

    host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')?.click();
    await settle();

    expect(state.cfi).toBe('epubcfi(/6/2!/4/6)');
    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/6!/4/2)', href: 'endnotes.xhtml' },
    ]);
    const stateAfterManualAcceptExcursion = await getReadingState(testBook.id);
    expect(stateAfterManualAcceptExcursion?.xpath).toBe(manualAdoptedRemote.bookScrollId);
    expect(stateAfterManualAcceptExcursion?.percentage).toBeCloseTo(80 / testBook.pages, 5);
    expect(stateAfterManualAcceptExcursion?.cfi).toBe('epubcfi(/6/6!/4/2)');
    expect(stateAfterManualAcceptExcursion?.pendingSync).toBe(false);
    expect(await getPendingSync('server')).toEqual([]);

    await unmount(confirmExcursionReader);
  });

  it('aborts remote adoption on failing displayXPath at pageNum = 0 preserving local cfi, sync_queue, and returnStack, and saves resolved EPUB CFI on valid remote XPath open', async () => {
    const savedLocalCfi = 'epubcfi(/6/6!/4/2)';
    const savedLocalXPath = '//body/DocFragment[3]/body/p[1]';
    await saveLocalProgress(testBook, savedLocalCfi, savedLocalXPath, 0.75, 2);
    await setPreference(
      returnStackPreferenceKey(testBook.id),
      JSON.stringify([{ cfi: 'epubcfi(/6/4!/4/2)', href: 'chapter-2.xhtml' }]),
    );
    const localBeforeAbort = await getReadingState(testBook.id);
    expect(localBeforeAbort?.pendingSync).toBe(true);
    expect(await getPendingSync('server')).toHaveLength(1);

    const acceptSpy = vi.fn(async (resolvedCfi?: string) =>
      acceptRemoteProgress(
        testBook,
        {
          libraryId: testBook.libraryId,
          seriesId: testBook.seriesId,
          volumeId: testBook.volumeId,
          chapterId: testBook.chapterId,
          pageNum: 0,
          bookScrollId: '//body/DocFragment[1]/body/p[999]',
          lastModifiedUtc: '2026-01-05T00:00:00.000Z',
        },
        localBeforeAbort!.syncRevision!,
        localBeforeAbort!.localUpdatedAt,
        resolvedCfi,
      ),
    );
    const abortSpy = vi.fn();

    // 1. Failing displayXPath at pageNum = 0 aborts remote adoption, preserves local cfi/sync_queue/returnStack, and restores local passage
    const failedRemoteReader = mountReader({
      initialCfi: null,
      initialXPath: '//body/DocFragment[1]/body/p[999]',
      initialPercentage: 0,
      initialRemoteAdoption: {
        fallback: {
          cfi: savedLocalCfi,
          xpath: savedLocalXPath,
          percentage: 0.75,
        },
        accept: acceptSpy,
        abort: abortSpy,
      },
    });
    await settle();

    expect(acceptSpy).not.toHaveBeenCalled();
    expect(abortSpy).toHaveBeenCalledOnce();
    expect(state.cfi).toBe(savedLocalCfi);
    expect(await getReadingState(testBook.id)).toMatchObject({
      cfi: savedLocalCfi,
      xpath: savedLocalXPath,
      percentage: 0.75,
      pendingSync: true,
    });
    expect(await getPendingSync('server')).toHaveLength(1);
    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/4!/4/2)', href: 'chapter-2.xhtml' },
    ]);

    await unmount(failedRemoteReader);

    // 2. Restoring a valid remote XPath on open saves resolved EPUB CFI into reading_state and retains it on close without turning pages
    const validRemote = {
      libraryId: testBook.libraryId,
      seriesId: testBook.seriesId,
      volumeId: testBook.volumeId,
      chapterId: testBook.chapterId,
      pageNum: 60,
      bookScrollId: '//body/DocFragment[2]/body/p[1]',
      lastModifiedUtc: '2026-01-06T00:00:00.000Z',
    };
    const localSnapshotForAccept = await getReadingState(testBook.id);
    const validRemoteReader = mountReader({
      initialCfi: null,
      initialXPath: validRemote.bookScrollId,
      initialPercentage: validRemote.pageNum / testBook.pages,
      initialRemoteAdoption: {
        fallback: {
          cfi: savedLocalCfi,
          xpath: savedLocalXPath,
          percentage: 0.75,
        },
        accept: async (resolvedCfi) =>
          acceptRemoteProgress(
            testBook,
            validRemote,
            localSnapshotForAccept!.syncRevision!,
            localSnapshotForAccept!.localUpdatedAt,
            resolvedCfi,
          ),
      },
    });
    await settle();

    const expectedResolvedRemoteCfi = 'epubcfi(/6/4!/4/2)';
    expect(state.cfi).toBe(expectedResolvedRemoteCfi);
    expect(await savedReturnStack()).toEqual([]);
    expect(await getPendingSync('server')).toEqual([]);
    expect(await getReadingState(testBook.id)).toMatchObject({
      cfi: expectedResolvedRemoteCfi,
      xpath: validRemote.bookScrollId,
      percentage: validRemote.pageNum / testBook.pages,
      pendingSync: false,
      serverPageNum: 60,
    });

    // Close without turning pages: exact resolved CFI remains persisted in reading_state
    await unmount(validRemoteReader);
    await settle();
    expect(await getReadingState(testBook.id)).toMatchObject({
      cfi: expectedResolvedRemoteCfi,
      xpath: validRemote.bookScrollId,
      pendingSync: false,
    });
  });

  it('keeps jumps and links gated until 3 turns or a chapter change, survives flush/exit, and saves on Sync Stay here', async () => {
    const startCfi = 'epubcfi(/6/2!/4/2)';
    await saveLocalProgress(testBook, startCfi, '//body/DocFragment[1]/body/p[1]', 0.05, 0);
    const savedBookmarks = toggleBookmark(
      [],
      { cfi: 'epubcfi(/6/6!/4/2)', href: 'endnotes.xhtml', percentage: 2 / 3 },
      '2026-01-01T00:00:00.000Z',
    );
    const savedAnnotations = addAnnotation(
      [],
      'epubcfi(/6/4!/4/2)',
      'Search match in chapter 2',
      'Chapter 2 note',
      '2026-01-01T00:00:00.000Z',
    );
    await setPreference(`readerBookmarks:${testBook.id}`, JSON.stringify(savedBookmarks));
    await setPreference(`readerAnnotations:${testBook.id}`, JSON.stringify(savedAnnotations));

    let flushBeforeSync = null as (() => void) | null;
    const onBack = vi.fn();
    let remoteProgressResponse: {
      xpath: string | null;
      percentage: number | null;
      accept?: (resolvedCfi?: string) => Promise<void>;
    } | null = null;
    const seenSyncReadingStates: Array<string | null> = [];
    const onSyncLatest = vi.fn(async () => {
      flushBeforeSync?.();
      await settle();
      seenSyncReadingStates.push((await getReadingState(testBook.id))?.cfi ?? null);
      return remoteProgressResponse;
    });

    const reader = mountReader({
      initialCfi: startCfi,
      initialPercentage: 0.05,
      onBack,
      onSyncLatest,
      registerBeforeFlush: (handler) => {
        flushBeforeSync = handler;
        return () => {
          flushBeforeSync = null;
        };
      },
    });
    await settle();

    const nextPage = async () => {
      host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')?.click();
      await settle();
    };
    const readOn = async () => {
      for (let turn = 0; turn < 3; turn += 1) await nextPage();
    };

    // 1. Bookmark jump -> browsing keeps the excursion; reading on commits reading_state, books.pagesRead, and sync_queue
    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Marks, bookmarks and history"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[data-reader-focus="bookmark-location"]')?.click();
    await settle();
    expect(await savedReturnStack()).toEqual([{ cfi: startCfi, href: 'chapter-1.xhtml' }]);
    expect((await getReadingState(testBook.id))?.cfi).toBe(startCfi);

    await nextPage();
    expect(await savedReturnStack()).toEqual([{ cfi: startCfi, href: 'chapter-1.xhtml' }]);
    expect((await getReadingState(testBook.id))?.cfi).toBe(startCfi);
    await nextPage();
    await nextPage();
    const afterBookmarkTurnCfi = state.cfi;
    expect(await savedReturnStack()).toEqual([]);
    expect((await getReadingState(testBook.id))?.cfi).toBe(afterBookmarkTurnCfi);
    expect((await getPendingSync('server')).length).toBe(1);

    // 2. Scrubber jump & page-form jump -> reading on commits
    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    const scrubber = host.querySelector<HTMLInputElement>('.reader-scrubber-range')!;
    scrubber.value = '0';
    scrubber.dispatchEvent(new Event('input', { bubbles: true }));
    scrubber.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(state.cfi).toBe('epubcfi(/6/2!/4/2)');
    expect((await getReadingState(testBook.id))?.cfi).toBe(afterBookmarkTurnCfi);
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

    await nextPage();
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();
    expect((await getReadingState(testBook.id))?.cfi).toBe(afterBookmarkTurnCfi);
    await nextPage();
    await nextPage();
    const afterScrubTurnCfi = state.cfi;
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect((await getReadingState(testBook.id))?.cfi).toBe(afterScrubTurnCfi);

    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-controls="reader-jump"]')?.click();
    await settle();
    const percentInput = host.querySelector<HTMLInputElement>('#reader-jump-percent-input')!;
    percentInput.value = '67';
    percentInput.dispatchEvent(new Event('input', { bubbles: true }));
    percentInput
      .closest('form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    expect(state.cfi).toBe('epubcfi(/6/6!/4/2)');
    expect((await getReadingState(testBook.id))?.cfi).toBe(afterScrubTurnCfi);
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

    await readOn();
    const afterPageFormTurnCfi = state.cfi;
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect((await getReadingState(testBook.id))?.cfi).toBe(afterPageFormTurnCfi);

    // 3. Annotation/note jump -> reading on commits
    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    host
      .querySelector<HTMLButtonElement>('[aria-label="Notes: highlights and annotations"]')
      ?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('#reader-annotations article button')?.click();
    await settle();
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();
    await readOn();
    const afterNoteTurnCfi = state.cfi;
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect((await getReadingState(testBook.id))?.cfi).toBe(afterNoteTurnCfi);

    // 3. Link excursion stays gated for 2 turns in same spine, then commits on 3rd turn
    clickInternalLink('endnotes.xhtml#fn1');
    await mockRendition.display('epubcfi(/6/6!/4/2)');
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')?.click();
    await settle();
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();
    expect((await getReadingState(testBook.id))?.cfi).toBe(afterNoteTurnCfi);

    host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')?.click();
    await settle();
    const afterThirdLinkTurnCfi = state.cfi;
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect((await getReadingState(testBook.id))?.cfi).toBe(afterThirdLinkTurnCfi);

    // 4. appStateChange/registerBeforeFlush keeps an active Contents jump gated (browsing only)
    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Contents"]')?.click();
    await settle();
    [...host.querySelectorAll<HTMLButtonElement>('#reader-contents button')]
      .find((btn) => btn.textContent?.trim() === 'Chapter 1')
      ?.click();
    await settle();
    expect(state.cfi).toBe('epubcfi(/6/2!/4/2)');
    expect((await getReadingState(testBook.id))?.cfi).toBe(afterThirdLinkTurnCfi);
    flushBeforeSync?.();
    await settle();
    expect(await savedReturnStack()).toHaveLength(1);
    expect((await getReadingState(testBook.id))?.cfi).toBe(afterThirdLinkTurnCfi);
    clickExcursion('Stay');
    await settle();
    expect(await savedReturnStack()).toEqual([]);
    expect((await getReadingState(testBook.id))?.cfi).toBe('epubcfi(/6/2!/4/2)');

    // 5. Manual Sync flushes an active jump landing BEFORE querying remote progress
    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Contents"]')?.click();
    await settle();
    [...host.querySelectorAll<HTMLButtonElement>('#reader-contents button')]
      .find((btn) => btn.textContent?.trim() === 'Chapter 2')
      ?.click();
    await settle();
    expect(state.cfi).toBe('epubcfi(/6/4!/4/2)');
    expect((await getReadingState(testBook.id))?.cfi).toBe('epubcfi(/6/2!/4/2)');

    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')?.click();
    await settle();
    expect(seenSyncReadingStates).toEqual(['epubcfi(/6/4!/4/2)']);
    expect(await savedReturnStack()).toEqual([]);

    // 6. Manual Sync -> Stay here during a link excursion saves the excursion page and clears returnStack
    clickInternalLink('endnotes.xhtml#fn2');
    await mockRendition.display('epubcfi(/6/6!/4/2)');
    await settle();
    expect((await getReadingState(testBook.id))?.cfi).toBe('epubcfi(/6/4!/4/2)');
    remoteProgressResponse = {
      xpath: '//body/DocFragment[2]/body/p[1]',
      percentage: 0.35,
      accept: vi.fn(async () => undefined),
    };
    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')?.click();
    await settle();
    [...host.querySelectorAll('button')]
      .find((btn) => btn.textContent?.trim() === 'Stay here')
      ?.click();
    await settle();
    expect(await savedReturnStack()).toEqual([]);
    expect((await getReadingState(testBook.id))?.cfi).toBe('epubcfi(/6/6!/4/2)');

    // 7. Back to library after an explicit jump keeps the synced position and the Back to stack
    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Contents"]')?.click();
    await settle();
    [...host.querySelectorAll<HTMLButtonElement>('#reader-contents button')]
      .find((btn) => btn.textContent?.trim() === 'Chapter 1')
      ?.click();
    await settle();
    expect((await getReadingState(testBook.id))?.cfi).toBe('epubcfi(/6/6!/4/2)');
    host.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')?.click();
    await settle();
    expect(onBack).toHaveBeenCalledOnce();
    expect(await savedReturnStack()).toEqual([
      { cfi: 'epubcfi(/6/6!/4/2)', href: 'endnotes.xhtml' },
    ]);
    expect((await getReadingState(testBook.id))?.cfi).toBe('epubcfi(/6/6!/4/2)');

    await unmount(reader);
  });
});
