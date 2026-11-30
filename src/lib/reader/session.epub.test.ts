// @vitest-environment jsdom

import type { Contents, Location } from 'epubjs';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Reader from '../components/Reader.svelte';
import { calculateVirtualWindow } from '../components/library-virtualization';
import {
  getPendingSync,
  getPreferences,
  getReadingState,
  reconcileBooks,
  saveLocalProgress,
  setPreference,
  type BookRecord,
} from '../database/database';
import { addAnnotation } from './annotations';
import { defaultAppearance, type Appearance } from './appearance';
import { contrastRatio, parseCssColor } from './color-contrast';
import {
  parseLocationHistory,
  parseReturnStack,
  returnStackPreferenceKey,
  toggleBookmark,
} from './bookmarks';
import {
  TOC_OVERSCAN_ROWS,
  TOC_ROW_HEIGHT_PX,
  getRenderedTocIndices,
  indexToc,
  sectionLabelForHref,
} from './toc';

type TestTocItem = { label: string; href: string; subitems?: TestTocItem[] };
type TestSpineSection = {
  href: string;
  index: number;
  document?: Document;
  load?: () => Promise<void>;
  unload?: () => void;
  cfiFromRange?: (range: Range) => string;
};

const { defaultSpineSections, mockBook, mockRendition } = vi.hoisted(() => {
  const defaultSpineSections: TestSpineSection[] = [
    { href: 'first.xhtml', index: 0 },
    { href: 'second.xhtml', index: 1 },
  ];
  let loadedContents: unknown[] = [];
  const rendition = {
    hooks: { content: { register: vi.fn() } },
    on: vi.fn(),
    off: vi.fn(),
    started: Promise.resolve(),
    location: undefined as { start: { cfi: string } } | undefined,
    themes: { register: vi.fn(), select: vi.fn() },
    annotations: { highlight: vi.fn(), remove: vi.fn() },
    getContents: vi.fn((): unknown[] => loadedContents),
    setContents(next: unknown[]) {
      loadedContents = next;
      rendition.getContents.mockImplementation(() => loadedContents);
    },
    display: vi.fn(async (_target?: string) => {}),
    next: vi.fn(async () => {}),
    prev: vi.fn(async () => {}),
    resize: vi.fn(),
    destroy: vi.fn(),
  };
  const spine = {
    sections: [...defaultSpineSections],
    each: vi.fn((visit: (section: TestSpineSection) => void) => {
      for (const section of spine.sections) {
        visit(section);
      }
    }),
  };
  const book = {
    renderTo: vi.fn(() => rendition),
    destroy: vi.fn(),
    load: vi.fn(async () => document.implementation.createHTMLDocument('section')),
    packaging: { navPath: '' as string | false, ncxPath: '' as string | false },
    spine,
    navigation: { toc: [] as TestTocItem[] },
  };
  return { defaultSpineSections, mockBook: book, mockRendition: rendition };
});

vi.mock('epubjs', () => ({ default: vi.fn(() => mockBook) }));

import { ReaderSession, resolveReaderKeyboardAction } from './session';

function getRenditionListener(
  event: 'click' | 'keydown' | 'relocated',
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
    mockRendition.display.mockImplementation(async () => {});
    mockRendition.next.mockImplementation(async () => {});
    mockRendition.prev.mockImplementation(async () => {});
    mockRendition.resize.mockImplementation(() => {});
    mockBook.packaging = { navPath: '', ncxPath: '' };
    mockBook.navigation.toc = [];
    mockBook.spine.sections = [...defaultSpineSections];
    mockRendition.location = undefined;
    mockRendition.setContents([]);
  });

  afterEach(() => {
    document.documentElement.removeAttribute('style');
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.removeAttribute('data-mode');
    vi.unstubAllGlobals();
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
  });

  it('turns pages on ordinary content clicks while leaving links and text selection available', async () => {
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

  it('reports selection collapse to clear the reader selection actions', async () => {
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

    const registerSelection = mockRendition.hooks.content.register.mock.calls[1]?.[0];
    const text = document.createTextNode('Chapter One');
    document.body.append(text);
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(text);
    selection.addRange(range);
    registerSelection({ window, document, cfiFromRange: () => 'selected-cfi' });

    document.dispatchEvent(new Event('selectionchange'));
    expect(onSelection).toHaveBeenLastCalledWith({ cfi: 'selected-cfi', text: 'Chapter One' });
    selection.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
    expect(onSelection).toHaveBeenLastCalledWith(null);

    session.destroy();
    text.remove();
  });

  it('keeps the selected passage active when Tab blurs the EPUB iframe', async () => {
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
      label: `Chapter ${idx + 1}`,
      href: `ch-${idx + 1}.xhtml#start`,
    }));

    const session = new ReaderSession('book.epub');
    const indexed = indexToc(session.tableOfContents());
    expect(indexed.items).toHaveLength(chapterCount);
    expect(sectionLabelForHref(indexed.labels, 'Text/ch-1200.xhtml', 1_199)).toBe('Chapter 1200');
    expect(sectionLabelForHref(indexed.labels, 'Text/missing.xhtml', 1_499)).toBe('Section 1500');

    const activeRow = indexed.firstRowBySectionHref.get('Text/ch-900.xhtml')!;
    expect(activeRow).toBe(899);

    const window = calculateVirtualWindow(
      indexed.items.length,
      1,
      TOC_ROW_HEIGHT_PX,
      activeRow * TOC_ROW_HEIGHT_PX,
      384,
      TOC_OVERSCAN_ROWS,
    );
    const rendered = getRenderedTocIndices(indexed.items.length, window, -1);

    expect(rendered[0]).toBe(0);
    expect(rendered.at(-1)).toBe(1_499);
    expect(rendered).toContain(activeRow);
    expect(rendered.length).toBeLessThan(25);
    session.destroy();
  });

  it('adds and removes persistent CFI highlights in the EPUB rendition', async () => {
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

    session.updateHighlights([{ cfi: 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:8)' }]);
    expect(mockRendition.annotations.highlight).toHaveBeenCalledWith(
      'epubcfi(/6/2!/4/2/1:0,/1:0,/1:8)',
      {},
      undefined,
      'turnleaf-highlight',
      expect.objectContaining({
        fill: expect.stringMatching(/^#[0-9a-f]{6}$/),
        'fill-opacity': expect.stringMatching(/^0\.\d{2}$/),
        stroke: expect.stringMatching(/^#[0-9a-f]{6}$/),
        'stroke-opacity': '1',
        'stroke-width': '1.5',
        'mix-blend-mode': 'normal',
      }),
    );

    session.updateHighlights([]);
    expect(mockRendition.annotations.remove).toHaveBeenCalledWith(
      'epubcfi(/6/2!/4/2/1:0,/1:0,/1:8)',
      'highlight',
    );
    session.destroy();
  });

  it('refreshes active highlights with mode-aware and eink grayscale fills when appearance or theme changes', async () => {
    const prevTheme = document.documentElement.dataset.theme;
    const cfi = 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:8)';
    try {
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

      session.updateHighlights([{ cfi }]);
      const lightHighlight = mockRendition.annotations.highlight.mock.calls.at(-1)?.[4] as Record<
        string,
        string
      >;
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
      expect(mockRendition.annotations.remove).toHaveBeenCalledWith(cfi, 'highlight');
      expect(mockRendition.annotations.highlight).toHaveBeenCalledOnce();
      const darkHighlight = mockRendition.annotations.highlight.mock.calls[0]?.[4] as Record<
        string,
        string
      >;
      expect(darkHighlight).not.toEqual(lightHighlight);
      expect(mockRendition.display).not.toHaveBeenCalled();

      vi.clearAllMocks();
      document.documentElement.dataset.theme = 'eink';
      session.applyAppearance({ ...defaultAppearance, mode: 'dark' });
      expect(mockRendition.annotations.remove).toHaveBeenCalledWith(cfi, 'highlight');
      expect(mockRendition.annotations.highlight).toHaveBeenCalledOnce();
      const einkDark = mockRendition.annotations.highlight.mock.calls[0]?.[4] as Record<
        string,
        string
      >;
      const einkDarkFill = parseCssColor(einkDark.fill ?? '')!;
      const einkDarkStroke = parseCssColor(einkDark.stroke ?? '')!;
      expect(einkDarkFill[0]).toBe(einkDarkFill[1]);
      expect(einkDarkFill[1]).toBe(einkDarkFill[2]);
      expect(einkDarkStroke[0]).toBe(einkDarkStroke[1]);
      expect(einkDarkStroke[1]).toBe(einkDarkStroke[2]);
      expect(mockRendition.display).not.toHaveBeenCalled();

      vi.clearAllMocks();
      session.applyAppearance({ ...defaultAppearance, mode: 'light' });
      expect(mockRendition.annotations.remove).toHaveBeenCalledWith(cfi, 'highlight');
      expect(mockRendition.annotations.highlight).toHaveBeenCalledOnce();
      const einkLight = mockRendition.annotations.highlight.mock.calls[0]?.[4] as Record<
        string,
        string
      >;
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
    resizeCallbacks[0]?.(
      [{ contentRect: { width: 480, height: 640 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );

    expect(mockRendition.resize).toHaveBeenCalledWith(480, 640);
    session.destroy();
  });

  it('aborts an in-flight display during a resize and preserves the final CFI', async () => {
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
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));

    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, onLocation, vi.fn());
    const relocated = getRenditionListener('relocated');
    relocated(location('epubcfi(/6/2!/4/2/1:0)'));
    vi.clearAllMocks();

    let rejectInFlightDisplay: ((reason?: unknown) => void) | undefined;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectInFlightDisplay = reject;
        }),
    );
    mockRendition.resize.mockImplementationOnce(() => {
      relocated(location('epubcfi(/6/2!/4/2/1:0)'));
      rejectInFlightDisplay?.(new DOMException('Display aborted by resize', 'AbortError'));
    });

    const abortedDisplay = session.displayCfi('epubcfi(/6/4!/4/2/1:0)');
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('epubcfi(/6/4!/4/2/1:0)');

    resizeCallbacks[0]?.(
      [{ contentRect: { width: 480, height: 720 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );

    await expect(abortedDisplay).resolves.toBe(false);
    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(480, 720);
    expect(onLocation.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ cfi: 'epubcfi(/6/2!/4/2/1:0)' }),
    );
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('restore');

    // Verify userNavigationPending cleared on abort so subsequent reflow preserves the final CFI.
    mockRendition.display.mockClear();
    session.applyAppearance({ ...defaultAppearance, fontSize: 22 });
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('epubcfi(/6/2!/4/2/1:0)');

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

    resizeCallbacks[0]?.(
      [{ contentRect: { width: 520, height: 760 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    mockRendition.display.mockImplementationOnce(async () => {
      relocated(location('epubcfi(/6/2!/4/8/1:0)'));
    });
    const finalNavigation = session.displayCfi('epubcfi(/6/2!/4/8/1:0)');
    resolveInFlightSection?.();

    await expect(inFlightServerRestore).resolves.toBe(false);
    await expect(finalNavigation).resolves.toBe(true);
    expect(mockRendition.resize).toHaveBeenLastCalledWith(520, 760);
    expect(mockRendition.display.mock.calls).toEqual([
      ['second.xhtml'],
      ['epubcfi(/6/2!/4/8/1:0)'],
    ]);
    expect(onLocation.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ cfi: 'epubcfi(/6/2!/4/8/1:0)' }),
    );
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('jump');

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
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('page');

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

    for (const clientX of [60, 80, 215]) {
      click(new MouseEvent('click', { clientX }), contents);
    }

    expect(onTap.mock.calls).toEqual([['previous'], ['center'], ['next']]);
    session.destroy();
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
    expect(styleEl?.textContent).toContain('padding: 0.5rem 0 0px 0 !important;');
    expect(styleEl?.textContent).toContain(
      'a { color: #1d4ed8 !important; text-decoration: underline !important; text-decoration-line: underline !important; text-underline-offset: 0.15em; }',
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

    const injectedDoc = document.implementation.createHTMLDocument('chapter');
    const injectedStyle = injectedDoc.createElement('style');
    injectedStyle.id = 'epubjs-inserted-css-turnleaf';
    injectedDoc.head.append(injectedStyle);
    mockRendition.getContents.mockReturnValue([{ document: injectedDoc, sectionIndex: 0 }]);

    const viewport = document.createElement('div');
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
    expect(css).toContain('a:link, a:visited, a:hover, a:active { color:');
    expect(css).toContain('text-decoration-line: underline !important;');
    expect(css).toContain('a:focus-visible { outline: 3px solid');
    expect(css).toContain('box-shadow: 0 0 0 2px');

    const linkMatch = css.match(/\na \{ color:\s*([^;!]+?)\s*!important;/);
    const bg = parseCssColor(viewport.style.backgroundColor || viewport.style.background)!;
    const link = parseCssColor(linkMatch?.[1] ?? '')!;
    expect(contrastRatio(link, bg)).toBeGreaterThanOrEqual(4.5);

    const cfi = 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:12)';
    session.updateHighlights([{ cfi }]);
    const lightHighlight = mockRendition.annotations.highlight.mock.calls[0]?.[4] as Record<
      string,
      string
    >;
    mockRendition.display.mockClear();

    session.applyAppearance({ ...defaultAppearance, mode: 'dark' });

    expect(injectedDoc.querySelectorAll('#epubjs-inserted-css-turnleaf')).toHaveLength(1);
    expect(injectedDoc.getElementById('epubjs-inserted-css-turnleaf')).toBe(injectedStyle);
    expect(injectedStyle.textContent).toContain('color-scheme: dark;');
    expect(mockRendition.annotations.remove).toHaveBeenCalledWith(cfi, 'highlight');
    expect(mockRendition.annotations.highlight).toHaveBeenCalledTimes(2);
    expect(mockRendition.display).not.toHaveBeenCalled();
    const darkHighlight = mockRendition.annotations.highlight.mock.calls[1]?.[4] as Record<
      string,
      string
    >;
    expect(darkHighlight['mix-blend-mode']).toBe('normal');
    expect(darkHighlight).not.toEqual(lightHighlight);

    session.destroy();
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

    session.destroy();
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
    return parseReturnStack(prefs.get(returnStackPreferenceKey(testBook.id)) ?? null);
  }

  function clickExcursion(action: 'Return' | 'Stay'): void {
    const controls = host.querySelector('[aria-label="Reading excursion controls"]');
    [...(controls?.querySelectorAll('button') ?? [])]
      .find((btn) => btn.textContent?.includes(action))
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
      initialPercentage?: number | null;
      onSyncLatest?: (manual: boolean) => Promise<{
        xpath: string | null;
        percentage: number | null;
        accept?: () => Promise<void>;
      } | null>;
      registerBackHandler?: (handler: () => boolean) => () => void;
    } = {},
  ) {
    return mount(Reader, {
      target: host,
      props: {
        bookUrl: 'book.epub',
        bookId: testBook.id,
        title: testBook.title,
        initialCfi: options.initialCfi ?? null,
        initialPercentage: options.initialPercentage ?? null,
        onBack: vi.fn(),
        onRelocated: (loc) => {
          void saveLocalProgress(testBook, loc.cfi, loc.xpath, loc.percentage, loc.spineIndex);
        },
        ...(options.onSyncLatest ? { onSyncLatest: options.onSyncLatest } : {}),
        ...(options.registerBackHandler
          ? { registerBackHandler: options.registerBackHandler }
          : {}),
      },
    });
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    if (!Element.prototype.animate) {
      Element.prototype.animate = () => {
        const anim = { onfinish: null as (() => void) | null, cancel: () => {}, finish: () => {} };
        queueMicrotask(() => anim.onfinish?.());
        return anim as unknown as Animation;
      };
    }
    const makeDoc = (bodyHtml: string): Document =>
      new DOMParser().parseFromString(`<html><body>${bodyHtml}</body></html>`, 'text/html');
    const sections: TestSpineSection[] = [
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
    mockBook.spine.sections = sections;
    mockBook.navigation.toc = [
      { label: 'Chapter 1', href: 'chapter-1.xhtml' },
      { label: 'Chapter 2', href: 'chapter-2.xhtml' },
      { label: 'Endnotes', href: 'endnotes.xhtml' },
    ];
    mockRendition.getContents.mockReturnValue([]);
    mockRendition.resize.mockImplementation(() => {});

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
    mockRendition.next.mockImplementation(async () => {
      state.page += 1;
      state.cfi = `epubcfi(/6/${(state.sectionIndex + 1) * 2}!/4/${state.page * 2 + 2})`;
      emitCurrent();
    });
    mockRendition.prev.mockImplementation(async () => {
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
    prefs = await getPreferences([`readerHistory:${testBook.id}`]);
    expect(
      parseLocationHistory(prefs.get(`readerHistory:${testBook.id}`) ?? null).map((i) => i.cfi),
    ).toContain(restoredCfi);

    clickExcursion('Return');
    await settle();
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();

    // 2. Search result jump
    host.querySelector<HTMLButtonElement>('[aria-label="Search this book"]')?.click();
    await settle();
    const searchInput = host.querySelector<HTMLInputElement>('#reader-search-query')!;
    searchInput.value = 'match';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    host
      .querySelector<HTMLFormElement>('#reader-search form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    host.querySelector<HTMLButtonElement>('[aria-label="Search results"] button')?.click();
    await settle();

    expect((await getReadingState(testBook.id))?.cfi).toBe(restoredCfi);
    expect(await savedReturnStack()).toEqual([{ cfi: restoredCfi, href: 'chapter-2.xhtml' }]);
    clickExcursion('Return');
    await settle();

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
    expect(JSON.parse(pendingBeforeRestart[0]!.payload).bookScrollId).toBe(
      '//body/DocFragment[2]/body/p[1]',
    );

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
    expect(JSON.parse(pendingAfterRestart[0]!.payload).bookScrollId).toBe(
      '//body/DocFragment[2]/body/p[1]',
    );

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
});
