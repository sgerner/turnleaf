// @vitest-environment jsdom

import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { Contents, Location } from 'epubjs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { calculateVirtualWindow } from '../components/library-virtualization';
import { defaultAppearance, type Appearance } from './appearance';
import { contrastRatio, parseCssColor } from './color-contrast';
import hostileEpubFixture from './fixtures/hostile-epub.xhtml?raw';
import {
  TOC_OVERSCAN_ROWS,
  TOC_ROW_HEIGHT_PX,
  getRenderedTocIndices,
  indexToc,
  sectionLabelForHref,
} from './toc';

type TestTocItem = { label: string; href: string; subitems?: TestTocItem[] };
type TestSpineSection = { href: string; index: number };

const { createMockSerializeHook, defaultSpineSections, epubTestMode, mockBook, mockRendition } =
  vi.hoisted(() => {
    const epubTestMode = { useRealEpub: false };
    const defaultSpineSections: TestSpineSection[] = [
      { href: 'first.xhtml', index: 0 },
      { href: 'second.xhtml', index: 1 },
    ];
    let loadedContents: unknown[] = [];
    const createMockSerializeHook = () => {
      const callbacks: Array<(...args: unknown[]) => unknown> = [];
      return {
        register: vi.fn((cb: (...args: unknown[]) => unknown) => {
          callbacks.push(cb);
        }),
        deregister: vi.fn((cb: (...args: unknown[]) => unknown) => {
          const idx = callbacks.indexOf(cb);
          if (idx >= 0) callbacks.splice(idx, 1);
        }),
        trigger: vi.fn(async (...args: unknown[]) => {
          await Promise.all(callbacks.map((cb) => cb(...args)));
        }),
        list: vi.fn(() => callbacks),
        clear: vi.fn(() => {
          callbacks.length = 0;
        }),
      };
    };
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
      display: vi.fn(async () => {}),
      next: vi.fn(async () => {}),
      prev: vi.fn(async () => {}),
      resize: vi.fn(),
      destroy: vi.fn(),
    };
    const spine = {
      hooks: {
        serialize: createMockSerializeHook() as
          ReturnType<typeof createMockSerializeHook> | undefined,
      },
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
      packaging: { navPath: '' as string | false, ncxPath: '' as string | false },
      spine,
      navigation: { toc: [] as TestTocItem[] },
    };
    return {
      createMockSerializeHook,
      defaultSpineSections,
      epubTestMode,
      mockBook: book,
      mockRendition: rendition,
    };
  });

vi.mock('epubjs', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const realEpub = actual.default as (...args: unknown[]) => unknown;
  return {
    ...actual,
    default: vi.fn((...args: unknown[]) =>
      epubTestMode.useRealEpub ? realEpub(...args) : mockBook,
    ),
  };
});

import {
  ReaderSession,
  resolveReaderKeyboardAction,
  type ReaderLinkReturnTarget,
  type ReaderLocation,
  type ReaderLocationOrigin,
} from './session';

function getRenditionListener(
  event: 'click' | 'keydown' | 'relocated',
): (...args: unknown[]) => void {
  const listener = mockRendition.on.mock.calls.find(([name]) => name === event)?.[1];
  if (typeof listener !== 'function') {
    throw new Error(`Expected rendition listener for "${event}"`);
  }
  return listener;
}

function location(cfi: string): Location {
  return {
    start: {
      cfi,
      href: 'chapter.xhtml',
      index: 0,
      percentage: 0.2,
      displayed: { page: 2, total: 10 },
    },
  } as Location;
}

describe('ReaderSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBook.packaging = { navPath: '', ncxPath: '' };
    mockBook.navigation.toc = [];
    mockBook.spine.sections = [...defaultSpineSections];
    mockBook.spine.hooks = { serialize: createMockSerializeHook() };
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
    expect(onLocation.mock.calls.at(-1)?.[1]).toBe('navigation');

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
    expect(styleEl).not.toBeNull();
    expect(styleEl?.parentElement).toBe(injectedDoc.head);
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
    expect(injectedDoc.getElementById('epubjs-inserted-css-turnleaf')).toBe(styleEl);
    expect(styleEl?.textContent).toContain('color-scheme: dark;');
    expect(styleEl?.textContent).toContain('background: transparent !important;');
    expect(styleEl?.textContent).not.toContain('color-scheme: light;');
    expect(parseCssColor(viewport.style.backgroundColor || viewport.style.background)).toEqual([
      15, 23, 42,
    ]);
    expect(viewport.style.colorScheme).toBe('dark');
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

  it('requires spine.hooks.serialize registration to succeed before displaying any iframe view', async () => {
    // 1. Missing serialize hook registry rejects open() before rendition.display is called.
    mockBook.spine.hooks = { serialize: undefined };
    const missingHookSession = new ReaderSession('book.epub');
    await expect(
      missingHookSession.open(
        document.createElement('div'),
        'epubcfi(/6/2!/4/2/1:0)',
        '//body/DocFragment[1]/body/p[1]',
        0.5,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      ),
    ).rejects.toThrow(/sanitizer hook/i);
    expect(mockRendition.display).not.toHaveBeenCalled();
    missingHookSession.destroy();

    // 2. Broken register() that fails to record the callback in list() rejects open() before rendition.display.
    const brokenHook = createMockSerializeHook();
    brokenHook.register.mockImplementation(() => {
      // Silently drops callback without adding to list().
    });
    mockBook.spine.hooks = { serialize: brokenHook };
    const brokenRegisterSession = new ReaderSession('book.epub');
    await expect(
      brokenRegisterSession.open(
        document.createElement('div'),
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      ),
    ).rejects.toThrow(/sanitizer hook/i);
    expect(mockRendition.display).not.toHaveBeenCalled();
    brokenRegisterSession.destroy();

    // 3. Removing or breaking serialize hooks after open() blocks subsequent display/navigation calls.
    mockBook.spine.hooks = { serialize: createMockSerializeHook() };
    const activeSession = new ReaderSession('book.epub');
    await activeSession.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );
    mockRendition.display.mockClear();

    mockBook.spine.hooks = { serialize: undefined };
    await expect(activeSession.display('second.xhtml')).rejects.toThrow(/sanitizer hook/i);
    await expect(activeSession.displayCfi('epubcfi(/6/4!/4/2/1:0)')).rejects.toThrow(
      /sanitizer hook/i,
    );
    await expect(
      activeSession.displayServerLocation('//body/DocFragment[2]/body/p[1]'),
    ).rejects.toThrow(/sanitizer hook/i);
    await expect(activeSession.displayServerPercentage(0.5)).rejects.toThrow(/sanitizer hook/i);
    await expect(activeSession.next()).rejects.toThrow(/sanitizer hook/i);
    expect(mockRendition.display).not.toHaveBeenCalled();
    expect(mockRendition.next).not.toHaveBeenCalled();

    activeSession.destroy();

    // 4. Awaits book.opened even when spine.hooks.serialize already exists and reorders sanitizer hook to the tail.
    const orderedHook = createMockSerializeHook();
    mockBook.spine.hooks = { serialize: orderedHook };
    let resolveBookOpened!: () => void;
    const bookWithOpened = mockBook as typeof mockBook & { opened?: Promise<void> };
    bookWithOpened.opened = new Promise<void>((resolve) => {
      resolveBookOpened = () => {
        orderedHook.register((output: unknown, section: unknown) => {
          (section as { output: string }).output = String(output);
        });
        resolve();
      };
    });
    try {
      const orderedSession = new ReaderSession('book.epub');
      const openOrdered = orderedSession.open(
        document.createElement('div'),
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );
      await Promise.resolve();
      expect(orderedHook.list()).toHaveLength(0);
      resolveBookOpened();
      await openOrdered;
      expect(orderedHook.list()).toHaveLength(2);

      // Registering another replacement hook later reorders the sanitizer hook back to the tail before display.
      orderedHook.register((output: unknown, section: unknown) => {
        (section as { output: string }).output = String(output);
      });
      await orderedSession.display('second.xhtml');
      const section = { output: '' };
      await orderedHook.trigger(
        '<html><head></head><body><script>window.__x=1</script><p>Safe</p></body></html>',
        section,
      );
      expect(section.output).toContain('Content-Security-Policy');
      expect(section.output).not.toContain('<script');
      expect(section.output).toContain('<p>Safe</p>');
      orderedSession.destroy();
    } finally {
      delete bookWithOpened.opened;
    }
  });

  it('scopes injected theme CSS to an app-created head style so book IDs cannot hijack insertion or bypass sanitizeCss', async () => {
    const chapterDoc = document.implementation.createHTMLDocument('hostile-chapter');
    chapterDoc.head.setAttribute('data-turnleaf-sanitized', 'forged-token');
    const hostileHeadStyle = chapterDoc.createElement('style');
    hostileHeadStyle.id = 'epubjs-inserted-css-turnleaf';
    hostileHeadStyle.setAttribute('media', 'not all');
    hostileHeadStyle.setAttribute('data-turnleaf-style', 'forged-token');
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

    expect(hostileHeadStyle.hasAttribute('id')).toBe(false);
    expect(hostileHeadStyle.hasAttribute('data-turnleaf-style')).toBe(false);
    expect(hostileHeadStyle.textContent).not.toContain('attacker.example');
    expect(hostilePrefixedStyle.textContent).not.toContain('attacker.example');
    expect(hostileSvgStyle.hasAttribute('id')).toBe(false);
    expect(hostileSvgStyle.textContent).not.toContain('attacker.example');
    expect(hostileBodyDiv.textContent).toBe('Book body hijack target');

    // Subsequent appearance updates modify the exact app-created <head> <style> in place.
    session.applyAppearance({ ...defaultAppearance, fontSize: 28, mode: 'dark' });
    expect(appStyle?.parentElement).toBe(chapterDoc.head);
    expect(appStyle?.textContent).toContain('font-size: 28px !important;');
    expect(appStyle?.textContent).toContain('color-scheme: dark;');
    expect(hostileBodyDiv.textContent).toBe('Book body hijack target');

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
      '    <style id="epubjs-inserted-css-turnleaf" media="not all">@import url(\'https://attacker.example/hijack.css\');</style>\n  </head>',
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

describe('ReaderSession unmocked EPUB layout', () => {
  let server: Server;
  let baseUrl = '';
  let restoreDomShims: (() => void) | null = null;
  const activeViewports: HTMLElement[] = [];

  async function waitForRelocated<T>(events: T[], previousCount: number): Promise<T> {
    await vi.waitFor(() => {
      expect(events.length).toBeGreaterThan(previousCount);
    });
    return events.at(-1)!;
  }

  beforeAll(async () => {
    const sampleEpub = readFileSync('dev/kavita/data/Books/lorem-ipsum.epub');
    const subdirStyledEpub = buildSubdirectoryStyledEpub();
    const hostileEpub = buildHostileFixtureEpub();
    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const payload =
        pathname === '/books/lorem-ipsum.epub'
          ? sampleEpub
          : pathname === '/books/subdir-styled.epub'
            ? subdirStyledEpub
            : pathname === '/books/hostile.epub'
              ? hostileEpub
              : null;
      if (!payload) {
        res.writeHead(404, { 'Access-Control-Allow-Origin': '*' }).end();
        return;
      }
      res
        .writeHead(200, {
          'Access-Control-Allow-Origin': '*',
          'Content-Type': 'application/epub+zip',
          'Content-Length': payload.byteLength,
        })
        .end(payload);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(() => {
    server?.close();
  });

  beforeEach(() => {
    epubTestMode.useRealEpub = true;
    activeViewportHeight = VIEWPORT_HEIGHT;

    const originalCreateObjectUrl = window.URL.createObjectURL;
    const originalRevokeObjectUrl = window.URL.revokeObjectURL;
    window.URL.createObjectURL = URL.createObjectURL.bind(URL);
    window.URL.revokeObjectURL = URL.revokeObjectURL.bind(URL);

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
      const firstSession = new ReaderSession(`${baseUrl}/books/lorem-ipsum.epub`);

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
      const reopenSession = new ReaderSession(`${baseUrl}/books/lorem-ipsum.epub`);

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
    const session = new ReaderSession(`${baseUrl}/books/lorem-ipsum.epub`);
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
    const session = new ReaderSession(`${baseUrl}/books/subdir-styled.epub`);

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

    // Local stylesheet was sanitized & inlined once in serialize; prepareContents skipped duplicate fetch.
    expect(blobStylesheetFetches).toBe(1);
    const ch1Doc = viewport.querySelector('iframe')!.contentDocument!;
    expect(ch1Doc.querySelector('link[rel="stylesheet"]')).toBeNull();
    expect(
      ch1Doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content'),
    ).toContain("script-src 'none'");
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
    expect(blobStylesheetFetches).toBe(1);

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
    const session = new ReaderSession(`${baseUrl}/books/lorem-ipsum.epub`);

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
    const reopened = new ReaderSession(`${baseUrl}/books/lorem-ipsum.epub`);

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
    const baselineXPathSession = new ReaderSession(`${baseUrl}/books/lorem-ipsum.epub`);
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
      const midOpenSession = new ReaderSession(`${baseUrl}/books/lorem-ipsum.epub`);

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
    const session = new ReaderSession(`${baseUrl}/books/hostile.epub`);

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
    expect(srcdoc.startsWith('<!DOCTYPE html>')).toBe(true);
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

    const bodyHijackDiv = liveDoc.body.querySelector('div#epubjs-inserted-css-turnleaf');
    expect(bodyHijackDiv?.textContent).toBe('Body hijack node');

    session.applyAppearance({ ...defaultAppearance, fontSize: 26, mode: 'dark' });
    expect(appHeadStyle.textContent).toContain('font-size: 26px !important;');
    expect(appHeadStyle.textContent).toContain('color-scheme: dark;');
    expect(bodyHijackDiv?.textContent).toBe('Body hijack node');

    session.destroy();
  });

  it('aborts in-flight chapter serialization on destroy() instead of resolving unsanitized output', async () => {
    const originalFetch = globalThis.fetch;
    let releaseCssFetch = null as (() => void) | null;
    let sawBlobStylesheetFetch = false;
    let fetchSignalAborted = false;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const href = input instanceof URL ? input.href : String(input);
        if (href.startsWith('blob:') && !sawBlobStylesheetFetch) {
          sawBlobStylesheetFetch = true;
          init?.signal?.addEventListener('abort', () => {
            fetchSignalAborted = true;
          });
          await new Promise<void>((resolve) => {
            releaseCssFetch = resolve;
          });
        }
        return originalFetch(input, init);
      }),
    );

    const viewport = createMountedViewport();
    const session = new ReaderSession(`${baseUrl}/books/hostile.epub`);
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
      expect(sawBlobStylesheetFetch).toBe(true);
    });

    const internalBook = (
      session as unknown as {
        book: { spine?: { spineItems?: Array<{ output?: string }> } };
      }
    ).book;
    const activeSection = internalBook.spine?.spineItems?.[0];
    expect(activeSection).toBeDefined();
    expect(activeSection?.output ?? '').toBe('');

    session.destroy();
    expect(fetchSignalAborted).toBe(true);
    releaseCssFetch?.();

    await expect(openPromise).resolves.toBeUndefined();
    expect(activeSection?.output ?? '').toBe('');
    expect(viewport.querySelector('iframe')).toBeNull();
  });

  it('settles open, display, and page-step relocation waits immediately when destroy() clears queues or pauses animation frames', async () => {
    // 1. Teardown during open() while awaiting queued relocation with paused RAF and cleared rendition.q.
    const openViewport = createMountedViewport();
    const openSession = new ReaderSession(`${baseUrl}/books/lorem-ipsum.epub`);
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
    const navSession = new ReaderSession(`${baseUrl}/books/lorem-ipsum.epub`);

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
    const session = new ReaderSession(`${baseUrl}/books/lorem-ipsum.epub`);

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
    const reopened = new ReaderSession(`${baseUrl}/books/lorem-ipsum.epub`);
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
