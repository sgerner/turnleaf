// @vitest-environment jsdom

import type { Contents, Location } from 'epubjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocalePreference } from '../i18n/index.svelte';
import { defaultAppearance, type ReaderFontFamily } from './appearance';
import { getReaderFontFamilyName } from './fonts';

function makeLocation(cfi: string, page = 3, total = 12): Location {
  return {
    start: {
      cfi,
      href: 'chapter-1.xhtml',
      index: 0,
      percentage: page / total,
      displayed: { page, total },
    },
  } as Location;
}

const createBookMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => unknown>());
vi.mock('epubjs', () => ({ default: (...args: unknown[]) => createBookMock(...args) }));

import { createMockEpubHarness, stubResizeObserver } from './fixtures/session-test-helpers';
import { ReaderSession, syncDocumentFontStyles } from './session';

let contentHooks: Array<(contents: Contents) => Promise<void> | void> = [];
const listeners = new Map<string, Array<(...args: unknown[]) => void>>();

const { rendition: baseMockRendition, reset: resetBaseHarness } = createMockEpubHarness({
  createBook: createBookMock,
  spine: {
    sections: [
      { href: 'chapter-1.xhtml', index: 0 },
      { href: 'chapter-2.xhtml', index: 1 },
    ],
  },
});

const mockRendition = Object.assign(baseMockRendition, {
  emit(event: string, ...args: unknown[]) {
    for (const callback of listeners.get(event) ?? []) {
      callback(...args);
    }
  },
  async runContentHooks(contents: Contents) {
    for (const hook of contentHooks) {
      await hook(contents);
    }
  },
});

function resetMocks(): void {
  resetBaseHarness();
  contentHooks = [];
  listeners.clear();
  mockRendition.hooks.content.register.mockImplementation(
    (hook: (contents: Contents) => Promise<void> | void) => {
      contentHooks.push(hook);
    },
  );
  mockRendition.on.mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
    const group = listeners.get(event) ?? [];
    group.push(callback);
    listeners.set(event, group);
  });
  mockRendition.off.mockImplementation((event: string, callback: (...args: unknown[]) => void) => {
    const group = listeners.get(event) ?? [];
    listeners.set(
      event,
      group.filter((entry) => entry !== callback),
    );
  });
}
resetMocks();

const mountedFrames: HTMLIFrameElement[] = [];

function createChapterDocument(): Document {
  const frame = document.createElement('iframe');
  document.body.appendChild(frame);
  mountedFrames.push(frame);
  const doc = frame.contentDocument!;
  doc.open();
  doc.write('<!doctype html><html><head></head><body><p>Opening passage</p></body></html>');
  doc.close();
  return doc;
}

describe('ReaderSession theme CSS replacement, palette caching, and resize interruption', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetMocks();
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.removeAttribute('data-mode');
    document.documentElement.removeAttribute('style');
    document.documentElement.style.setProperty('--color-surface-50', '#faf8f5');
    document.documentElement.style.setProperty('--color-surface-950', '#18181b');
    document.documentElement.style.setProperty('--color-primary-700', '#1d4ed8');
    document.documentElement.style.setProperty('--color-primary-200', '#bfdbfe');
    document.documentElement.style.setProperty('--color-primary-300', '#93c5fd');
    document.documentElement.style.setProperty('--color-primary-800', '#1e40af');
  });

  afterEach(() => {
    for (const frame of mountedFrames.splice(0)) {
      frame.remove();
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps #epubjs-inserted-css-turnleaf at 19 rules in place and caches getComputedStyle across 30 appearance updates', async () => {
    const chapterDoc = createChapterDocument();
    mockRendition.setContents([{ document: chapterDoc }]);
    const onLocation = vi.fn();
    const computedStyleSpy = vi.spyOn(window, 'getComputedStyle');
    const viewport = document.createElement('div');

    const initialCfi = 'epubcfi(/6/2!/4/2/10:0)';
    const session = new ReaderSession('book.epub');
    await session.open(viewport, initialCfi, null, null, defaultAppearance, onLocation, vi.fn());
    await mockRendition.runContentHooks({
      document: chapterDoc,
      window,
    } as unknown as Contents);

    mockRendition.emit('relocated', makeLocation(initialCfi));
    mockRendition.display.mockClear();

    for (let step = 1; step <= 30; step += 1) {
      session.applyAppearance({
        ...defaultAppearance,
        fontSize: 14 + (step % 20),
        lineHeight: Number((1.4 + (step % 5) * 0.1).toFixed(1)),
        margin: 16 + step,
        bottomMargin: (step % 8) * 4,
        paragraphSpacing: Number(((step % 10) * 0.1).toFixed(1)),
      });
    }

    const styles = chapterDoc.querySelectorAll<HTMLStyleElement>('#epubjs-inserted-css-turnleaf');
    expect(styles).toHaveLength(1);
    const styleEl = styles[0]!;
    expect(styleEl.sheet?.cssRules).toHaveLength(19);
    expect(styleEl.textContent).toContain('font-size: 24px !important;');
    expect(styleEl.textContent).toContain('background: transparent !important;');
    expect(styleEl.textContent).toContain('0 0 0 2px #faf8f5 !important');
    expect(viewport.style.background).toBe('rgb(250, 248, 245)');
    expect(mockRendition.themes.register).not.toHaveBeenCalled();
    expect(mockRendition.themes.select).not.toHaveBeenCalled();

    // Root palette tokens resolved with a single getComputedStyle call across open + 30 updates
    expect(computedStyleSpy).toHaveBeenCalledTimes(1);
    expect(mockRendition.display).toHaveBeenLastCalledWith(initialCfi);

    session.destroy();
  });

  it('refreshes cached palette colors when root theme dataset, mode, or inline style changes and injects rules on harden', async () => {
    const firstChapter = createChapterDocument();
    mockRendition.setContents([{ document: firstChapter }]);
    const computedStyleSpy = vi.spyOn(window, 'getComputedStyle');

    document.documentElement.dataset.theme = 'fennec';
    document.documentElement.dataset.mode = 'light';

    const viewport = document.createElement('div');
    const session = new ReaderSession('book.epub');
    await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
    await mockRendition.runContentHooks({
      document: firstChapter,
      window,
    } as unknown as Contents);
    mockRendition.display.mockClear();

    expect(computedStyleSpy).toHaveBeenCalledTimes(1);

    // Switching to dark mode resolves dark tokens once without triggering a layout display
    session.applyAppearance({ ...defaultAppearance, mode: 'dark' });
    expect(computedStyleSpy).toHaveBeenCalledTimes(2);
    expect(mockRendition.display).not.toHaveBeenCalled();
    expect(viewport.style.background).toBe('rgb(24, 24, 27)');
    const darkStyle = firstChapter.getElementById(
      'epubjs-inserted-css-turnleaf',
    ) as HTMLStyleElement | null;
    expect(darkStyle?.sheet?.cssRules).toHaveLength(24);
    expect(darkStyle?.textContent).toContain('0 0 0 2px #18181b !important');
    expect(darkStyle?.textContent).toContain('svg:not(svg *):not(a[href] *)');
    expect(darkStyle?.textContent).toContain(
      ':where(svg text:not([fill])) { fill: currentColor; }',
    );

    // Switching back to light mode reuses the cached light palette
    session.applyAppearance({ ...defaultAppearance, mode: 'light' });
    expect(computedStyleSpy).toHaveBeenCalledTimes(2);

    // Updating root dataset.theme or inline style invalidates the cache and refreshes reader colors
    document.documentElement.dataset.theme = 'catppuccin';
    document.documentElement.style.setProperty('--color-surface-50', '#eff1f5');
    session.applyAppearance({ ...defaultAppearance, mode: 'light' });
    expect(computedStyleSpy).toHaveBeenCalledTimes(3);
    expect(viewport.style.background).toBe('rgb(239, 241, 245)');
    expect(firstChapter.getElementById('epubjs-inserted-css-turnleaf')?.textContent).toContain(
      '0 0 0 2px #eff1f5 !important',
    );

    // Newly opened chapters receive the current 19 light-mode rules in harden
    const secondChapter = createChapterDocument();
    await mockRendition.runContentHooks({
      document: secondChapter,
      window,
    } as unknown as Contents);
    const secondStyle = secondChapter.getElementById(
      'epubjs-inserted-css-turnleaf',
    ) as HTMLStyleElement | null;
    expect(secondStyle?.sheet?.cssRules).toHaveLength(19);
    expect(secondStyle?.textContent).toContain('0 0 0 2px #eff1f5 !important');

    session.destroy();
  });

  it('paints the fixed sepia palette with a light color scheme regardless of the app theme', async () => {
    const chapter = createChapterDocument();
    mockRendition.setContents([{ document: chapter }]);
    document.documentElement.dataset.theme = 'fennec';
    document.documentElement.dataset.mode = 'dark';

    const viewport = document.createElement('div');
    const session = new ReaderSession('book.epub');
    await session.open(
      viewport,
      null,
      null,
      null,
      { ...defaultAppearance, mode: 'sepia' },
      vi.fn(),
      vi.fn(),
    );
    await mockRendition.runContentHooks({ document: chapter, window } as unknown as Contents);

    expect(viewport.style.background).toBe('rgb(251, 240, 220)');
    const sepiaCss = chapter.getElementById('epubjs-inserted-css-turnleaf')?.textContent ?? '';
    expect(sepiaCss).toContain('color-scheme: light;');
    expect(sepiaCss).toContain('0 0 0 2px #fbf0dc !important');
    expect(sepiaCss).not.toContain('svg:not(svg *):not(a[href] *)');

    session.applyAppearance({ ...defaultAppearance, mode: 'light' });
    expect(viewport.style.background).not.toBe('rgb(251, 240, 220)');

    session.destroy();
  });

  it('preserves publisher-specific styles across typography updates and publisherStyles toggles and tolerates minimal rendition mocks', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    mountedFrames.push(frame);
    const chapterDoc = frame.contentDocument!;
    chapterDoc.open();
    chapterDoc.write(`<!doctype html><html><head><style>
      .scene-break { text-align: center; margin: 1.5em 0; }
      .epigraph { text-align: right; margin: 1.5em 2em; }
      .epigraph p { margin-bottom: 0.25em; }
    </style></head><body>
      <p id="body-copy">Ordinary paragraph</p>
      <p id="scene-break" class="scene-break">* * *</p>
      <blockquote class="epigraph"><p id="epigraph-line">Epigraph quote</p></blockquote>
    </body></html>`);
    chapterDoc.close();

    mockRendition.setContents([{ document: chapterDoc }]);
    const savedCfi = 'epubcfi(/6/2!/4/2/10:0)';

    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      savedCfi,
      null,
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );
    await mockRendition.runContentHooks({
      document: chapterDoc,
      window: frame.contentWindow!,
    } as unknown as Contents);
    mockRendition.emit('relocated', makeLocation(savedCfi));
    mockRendition.display.mockClear();

    const styleOf = (id: string) =>
      frame.contentWindow!.getComputedStyle(chapterDoc.getElementById(id)!);

    // 1. Apply custom typography with publisherStyles enabled
    session.applyAppearance({
      ...defaultAppearance,
      fontSize: 24,
      paragraphSpacing: 1.0,
      letterSpacing: 0.04,
      wordSpacing: 0.1,
      alignment: 'justify',
      publisherStyles: true,
    });

    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(savedCfi);
    expect(chapterDoc.querySelectorAll('#epubjs-inserted-css-turnleaf')).toHaveLength(1);
    const styleEl = chapterDoc.getElementById(
      'epubjs-inserted-css-turnleaf',
    ) as HTMLStyleElement | null;
    expect(styleEl?.sheet?.cssRules).toHaveLength(19);
    expect(styleOf('body-copy').fontSize).toBe('24px');
    expect(styleOf('body-copy').letterSpacing).toBe('0.96px');
    expect(styleOf('body-copy').wordSpacing).toBe('2.4px');
    expect(styleOf('body-copy').textAlign).toBe('justify');
    expect(styleOf('body-copy').marginBottom).toBe('24px');
    expect(styleOf('scene-break').textAlign).toBe('center');
    expect(styleOf('scene-break').marginBottom).toBe('36px');
    expect(styleOf('epigraph-line').textAlign).toBe('right');
    expect(styleOf('epigraph-line').marginBottom).toBe('6px');

    mockRendition.display.mockClear();
    session.applyAppearance({
      ...defaultAppearance,
      fontSize: 24,
      paragraphSpacing: 1.0,
      letterSpacing: 0.08,
      wordSpacing: 0.12,
      alignment: 'justify',
      publisherStyles: true,
    });
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(savedCfi);
    expect(styleOf('body-copy').letterSpacing).toBe('1.92px');
    expect(styleOf('body-copy').wordSpacing).toBe('2.88px');

    // 2. Toggle publisherStyles off: reflows to savedCfi and overrides publisher classes with !important
    mockRendition.display.mockClear();
    session.applyAppearance({
      ...defaultAppearance,
      fontSize: 24,
      paragraphSpacing: 1.0,
      alignment: 'justify',
      publisherStyles: false,
    });

    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(savedCfi);
    expect(styleEl?.sheet?.cssRules).toHaveLength(20);
    expect(styleOf('body-copy').textAlign).toBe('justify');
    expect(styleOf('body-copy').marginBottom).toBe('24px');
    expect(styleOf('scene-break').textAlign).toBe('justify');
    expect(styleOf('scene-break').marginBottom).toBe('24px');
    expect(styleOf('epigraph-line').textAlign).toBe('justify');
    expect(styleOf('epigraph-line').marginBottom).toBe('24px');

    // 3. Toggle publisherStyles back on alongside updated typography
    mockRendition.display.mockClear();
    session.applyAppearance({
      ...defaultAppearance,
      fontSize: 20,
      paragraphSpacing: 0.5,
      alignment: 'justify',
      publisherStyles: true,
    });

    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(savedCfi);
    expect(styleEl?.sheet?.cssRules).toHaveLength(19);
    expect(styleOf('body-copy').fontSize).toBe('20px');
    expect(styleOf('body-copy').textAlign).toBe('justify');
    expect(styleOf('body-copy').marginBottom).toBe('10px');
    expect(styleOf('scene-break').textAlign).toBe('center');
    expect(styleOf('scene-break').marginBottom).toBe('30px');
    expect(styleOf('epigraph-line').textAlign).toBe('right');
    expect(styleOf('epigraph-line').marginBottom).toBe('5px');

    // 4. Tolerates minimal rendition mocks without getContents
    const originalGetContents = mockRendition.getContents;
    (mockRendition as { getContents?: unknown }).getContents = undefined;
    try {
      mockRendition.display.mockClear();
      session.applyAppearance({ ...defaultAppearance, fontSize: 22 });
      expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(savedCfi);
    } finally {
      mockRendition.getContents = originalGetContents;
    }

    session.destroy();
  });

  it('aborts a display that is in flight during a resize and checks the final CFI', async () => {
    const resizeObserver = stubResizeObserver();

    const chapterDoc = createChapterDocument();
    mockRendition.setContents([{ document: chapterDoc }]);
    const onLocation = vi.fn();
    const initialCfi = 'epubcfi(/6/2!/4/2/4:0)';

    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));

    await session.open(viewport, initialCfi, null, null, defaultAppearance, onLocation, vi.fn());
    mockRendition.emit('relocated', makeLocation(initialCfi, 1, 10));
    onLocation.mockClear();
    mockRendition.display.mockClear();

    // 1. Start an in-flight navigation displayCfi, then trigger a viewport resize that aborts it
    let abortNavigationDisplay: ((reason?: unknown) => void) | null = null;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          abortNavigationDisplay = reject;
        }),
    );

    const resizedAfterNavAbortCfi = 'epubcfi(/6/2!/4/2/6:0)';
    mockRendition.resize.mockImplementationOnce(() => {
      abortNavigationDisplay?.(new DOMException('Display aborted by resize', 'AbortError'));
      setTimeout(() => {
        mockRendition.emit('relocated', makeLocation(resizedAfterNavAbortCfi, 2, 8));
      }, 0);
    });

    const navigationResultPromise = session.displayCfi('epubcfi(/6/4!/4/2/12:0)');
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('epubcfi(/6/4!/4/2/12:0)');

    resizeObserver.trigger(480, 720);

    await expect(navigationResultPromise).resolves.toBe(false);
    await vi.waitFor(() => {
      expect(onLocation).toHaveBeenCalledTimes(1);
    });
    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(480, 720);
    expect(onLocation.mock.calls.at(-1)).toEqual([
      expect.objectContaining({
        cfi: resizedAfterNavAbortCfi,
        pageIndex: 1,
        pageCount: 8,
      }),
      'restore',
    ]);

    // 2. Start an in-flight appearance reflow display, then trigger a viewport resize that aborts it
    onLocation.mockClear();
    mockRendition.display.mockClear();
    mockRendition.resize.mockClear();

    let abortReflowDisplay: ((reason?: unknown) => void) | null = null;
    mockRendition.display.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          abortReflowDisplay = reject;
        }),
    );

    const finalResizedCfi = 'epubcfi(/6/2!/4/2/8:0)';
    mockRendition.resize.mockImplementationOnce(() => {
      abortReflowDisplay?.(new DOMException('Reflow display aborted by resize', 'AbortError'));
      setTimeout(() => {
        mockRendition.emit('relocated', makeLocation(finalResizedCfi, 3, 7));
      }, 0);
    });

    session.applyAppearance({ ...defaultAppearance, fontSize: 24 });
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(resizedAfterNavAbortCfi);

    Object.defineProperty(viewport, 'clientWidth', { value: 520 });
    resizeObserver.trigger(519.7, 760);

    await vi.waitFor(() => {
      expect(onLocation).toHaveBeenCalledTimes(1);
    });
    expect(mockRendition.resize).toHaveBeenCalledExactlyOnceWith(520, 760, resizedAfterNavAbortCfi);
    expect(onLocation.mock.calls.at(-1)).toEqual([
      expect.objectContaining({
        cfi: finalResizedCfi,
        pageIndex: 2,
        pageCount: 7,
      }),
      'restore',
    ]);

    mockRendition.display.mockClear();
    session.applyAppearance({ ...defaultAppearance, fontSize: 26 });
    session.applyAppearance({ ...defaultAppearance, fontSize: 28 });
    expect(mockRendition.display.mock.calls).toEqual([
      [resizedAfterNavAbortCfi],
      [resizedAfterNavAbortCfi],
    ]);

    const navigationCfi = 'epubcfi(/6/2!/4/2/10:0)';
    await session.displayCfi(navigationCfi);
    mockRendition.emit('relocated', makeLocation(navigationCfi, 4, 8));
    mockRendition.display.mockClear();
    session.applyAppearance({ ...defaultAppearance, fontSize: 30 });
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith(navigationCfi);
    session.destroy();
  });

  it('stops retrying a display that is interrupted by every viewport resize', async () => {
    const resizeObserver = stubResizeObserver();
    const initialCfi = 'epubcfi(/6/2!/4/2/4:0)';
    const targetCfi = 'epubcfi(/6/4!/4/2/4:0)';
    const session = new ReaderSession('book.epub');
    const viewport = document.createElement('div');
    await session.open(viewport, initialCfi, null, null, defaultAppearance, vi.fn(), vi.fn());
    mockRendition.emit('relocated', makeLocation(initialCfi, 1, 10));
    let attempts = 0;
    mockRendition.display.mockImplementation(async (cfi) => {
      if (cfi !== targetCfi) return;
      attempts += 1;
      resizeObserver.trigger(480 + attempts, 720);
      throw Object.assign(new Error('Interrupted by resize'), {
        name: 'TurnleafViewDisplayAborted',
      });
    });

    try {
      await expect(session.displayCfi(targetCfi)).resolves.toBe(false);
      expect(attempts).toBe(4);
    } finally {
      session.destroy();
    }
  });

  it('renders dark-safe active search match SVG highlights, refreshes on mode switches, and preserves overlapping user highlights', async () => {
    const doc = createChapterDocument();
    const contents = { document: doc };
    mockRendition.setContents([contents]);
    const matchCfi = 'epubcfi(/6/2!/4/2/1:0)';

    const viewContainer = document.createElement('div');
    viewContainer.className = 'epub-view';
    const iframe = document.createElement('iframe');
    viewContainer.appendChild(iframe);
    const viewport = document.createElement('div');
    const epubContainer = document.createElement('div');
    epubContainer.className = 'epub-container';
    epubContainer.appendChild(viewContainer);
    viewport.appendChild(epubContainer);
    document.body.appendChild(viewport);

    const mockRange = {
      getClientRects: () => [new DOMRect(12, 24, 96, 18)],
    } as unknown as Range;
    const viewContents = {
      ...contents,
      document: doc,
      window: window,
      sectionIndex: 0,
      range: vi.fn((cfi: string) => (cfi === matchCfi ? mockRange : null)),
      resizeCheck: vi.fn(),
    };
    const mockView = {
      index: 0,
      displayed: true,
      element: viewContainer,
      iframe,
      contents: viewContents,
      on: vi.fn(),
      off: vi.fn(),
    };
    (mockRendition as unknown as { views?: () => unknown[] }).views = () => [mockView];

    const session = new ReaderSession('book.epub');
    try {
      await session.open(
        viewport,
        matchCfi,
        null,
        null,
        { ...defaultAppearance, mode: 'light' },
        vi.fn(),
        vi.fn(),
      );

      // 1. Highlight active search match with 0 user annotations and verify mode switch refreshes styles
      session.setSearchHighlight(matchCfi);
      expect(session.getSearchHighlight()).toBe(matchCfi);
      const lightSearchGroup = viewContainer.querySelector<SVGGElement>(
        'svg.turnleaf-highlight-layer g.turnleaf-search-highlight[data-search-match="true"]',
      );
      expect(lightSearchGroup).not.toBeNull();
      expect(lightSearchGroup?.dataset.epubcfi).toBe(matchCfi);
      expect(lightSearchGroup?.getAttribute('stroke-width')).toBe('2');
      const lightStroke = lightSearchGroup?.getAttribute('stroke');

      document.documentElement.dataset.mode = 'dark';
      session.applyAppearance({ ...defaultAppearance, mode: 'dark' });
      const darkSearchGroup = viewContainer.querySelector<SVGGElement>(
        'svg.turnleaf-highlight-layer g.turnleaf-search-highlight[data-search-match="true"]',
      );
      expect(darkSearchGroup).not.toBeNull();
      expect(darkSearchGroup?.getAttribute('stroke')).not.toBe(lightStroke);

      // 2. Add an overlapping saved user annotation at the exact same CFI, then clear search highlight
      session.updateHighlights([{ cfi: matchCfi }]);
      expect(
        viewContainer.querySelectorAll('svg.turnleaf-highlight-layer g.turnleaf-highlight'),
      ).toHaveLength(2);

      session.setSearchHighlight(null);
      expect(session.getSearchHighlight()).toBeNull();
      expect(viewContainer.querySelector('g.turnleaf-search-highlight')).toBeNull();
      const preservedUserGroup = viewContainer.querySelectorAll<SVGGElement>(
        'svg.turnleaf-highlight-layer g.turnleaf-highlight',
      );
      expect(preservedUserGroup).toHaveLength(1);
      expect(preservedUserGroup[0]?.dataset.epubcfi).toBe(matchCfi);
      expect(preservedUserGroup[0]?.getAttribute('stroke-width')).toBe('1.5');
    } finally {
      session.destroy();
      (mockRendition as unknown as { views?: unknown }).views = undefined;
      viewport.remove();
    }
  });

  it('scans light publisher surfaces once on chapter open and skips unchanged surface scans across slider, font, column, and link tabindex updates', async () => {
    const viewport = document.createElement('div');
    const epubContainer = document.createElement('div');
    epubContainer.className = 'epub-container';
    Object.defineProperty(epubContainer, 'clientWidth', { value: 360, configurable: true });
    Object.defineProperty(epubContainer, 'clientHeight', { value: 640, configurable: true });
    viewport.appendChild(epubContainer);
    document.body.appendChild(viewport);

    type ManagedTestView = {
      index: number;
      section: { href: string; index: number };
      displayed: boolean;
      element: HTMLDivElement;
      iframe: HTMLIFrameElement;
      contents: {
        document: Document;
        window: Window;
        content: HTMLElement;
        sectionIndex: number;
        columns: (w: number, h: number, colW: number, gap: number, dir: string) => void;
        width: (w?: number) => number;
        height: (h?: number) => number;
        expand: () => void;
        resizeCheck: () => void;
        range: () => Range | null;
        cfiFromRange: () => string;
      };
      load: (html: string) => Promise<ManagedTestView['contents']>;
      expand: () => void;
      destroy: () => void;
      on: ReturnType<typeof vi.fn>;
      off: ReturnType<typeof vi.fn>;
    };

    const activeViews: ManagedTestView[] = [];
    const layout = {
      name: 'reflowable',
      _flow: 'paginated',
      width: 360,
      height: 640,
      columnWidth: 312,
      pageWidth: 360,
      gap: 48,
      divisor: 1,
      delta: 360,
      props: { divisor: 1, columnWidth: 312, delta: 360 },
      calculate: vi.fn(),
      format: vi.fn((contents: ManagedTestView['contents']) => {
        contents.columns(360, 640, 312, 48, 'ltr');
      }),
    };
    const manager = {
      container: epubContainer,
      stage: epubContainer,
      isPaginated: true,
      settings: { axis: 'horizontal', offset: 360, gap: 48, direction: 'ltr' },
      layout,
      views: {
        forEach(cb: (view: ManagedTestView) => void) {
          for (const view of activeViews) cb(view);
        },
      },
      updateLayout: vi.fn(() => {
        for (const view of activeViews) {
          layout.format(view.contents);
        }
      }),
      createView(section: { href: string; index: number }): ManagedTestView {
        const viewElement = document.createElement('div');
        viewElement.className = 'epub-view';
        const frame = document.createElement('iframe');
        Object.defineProperty(frame, 'clientWidth', { value: 720, configurable: true });
        Object.defineProperty(frame, 'clientHeight', { value: 640, configurable: true });
        vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 720, 640));
        viewElement.appendChild(frame);
        epubContainer.appendChild(viewElement);
        mountedFrames.push(frame);

        const view: ManagedTestView = {
          index: section.index,
          section,
          displayed: false,
          element: viewElement,
          iframe: frame,
          contents: null as unknown as ManagedTestView['contents'],
          on: vi.fn(),
          off: vi.fn(),
          expand: vi.fn(),
          destroy: vi.fn(() => {
            view.displayed = false;
            viewElement.remove();
          }),
          async load(html: string) {
            const doc = frame.contentDocument!;
            doc.open();
            doc.write(html);
            doc.close();
            const win = frame.contentWindow!;
            for (const link of doc.querySelectorAll<HTMLElement>('a[href]')) {
              const left = link.id === 'offscreen-link' ? 420 : 24;
              vi.spyOn(link, 'getClientRects').mockReturnValue([
                new DOMRect(left, 20, 80, 18),
              ] as unknown as DOMRectList);
              vi.spyOn(link, 'getBoundingClientRect').mockReturnValue(
                new DOMRect(left, 20, 80, 18),
              );
            }
            const contents = {
              document: doc,
              window: win,
              content: doc.body,
              sectionIndex: section.index,
              columns(w: number, h: number, colW: number, gap: number) {
                doc.body.style.width = `${w}px`;
                doc.body.style.height = `${h}px`;
                doc.body.style.columnWidth = `${colW}px`;
                doc.body.style.columnGap = `${gap}px`;
              },
              width(w?: number) {
                if (w !== undefined) doc.body.style.width = `${w}px`;
                return w ?? 360;
              },
              height(h?: number) {
                if (h !== undefined) doc.body.style.height = `${h}px`;
                return h ?? 640;
              },
              expand: vi.fn(),
              resizeCheck: vi.fn(),
              range: () => null,
              cfiFromRange: () => 'epubcfi(/6/2!/4/2/2:0)',
            } as unknown as ManagedTestView['contents'];
            view.contents = contents;
            return contents;
          },
        };
        activeViews.push(view);
        return view;
      },
    };

    (mockRendition as unknown as { manager?: unknown; views?: () => unknown[] }).manager = manager;
    (mockRendition as unknown as { views?: () => unknown[] }).views = () => activeViews;

    const initialCfi = 'epubcfi(/6/2!/4/2/2:0)';
    const cleanSection = { href: 'chapter-1.xhtml', index: 0 };
    const countSurfaceComputedStyleReads = (
      win: Window,
      probeElement: Element,
    ): { count: () => number; clear: () => void } => {
      let reads = 0;
      const orig = win.getComputedStyle.bind(win);
      vi.spyOn(win, 'getComputedStyle').mockImplementation((elt, pseudoElt) => {
        if (elt === probeElement) reads += 1;
        return orig(elt, pseudoElt);
      });
      return {
        count: () => reads,
        clear: () => {
          reads = 0;
        },
      };
    };

    let cleanView!: ManagedTestView;
    let cleanCounter!: ReturnType<typeof countSurfaceComputedStyleReads>;
    mockRendition.display.mockImplementation(async () => {
      const existing = activeViews.find(
        (candidate) => candidate.displayed && candidate.section.index === cleanSection.index,
      );
      if (existing) {
        manager.layout.format(existing.contents);
        mockRendition.emit('displayed', cleanSection, existing);
        mockRendition.emit('relocated', makeLocation(initialCfi));
        return;
      }
      cleanView = manager.createView(cleanSection);
      const origCleanLoad = cleanView.load;
      cleanView.load = async (html: string) => {
        const origClose = cleanView.iframe.contentDocument!.close.bind(
          cleanView.iframe.contentDocument!,
        );
        cleanView.iframe.contentDocument!.close = () => {
          origClose();
          cleanCounter = countSurfaceComputedStyleReads(
            cleanView.iframe.contentWindow!,
            cleanView.iframe.contentDocument!.getElementById('clean-para')!,
          );
        };
        return origCleanLoad(html);
      };
      await cleanView.load(`<!doctype html><html><head></head><body>
        <p id="clean-para">Clean prose paragraph without publisher callouts.</p>
        <p><a id="visible-link" href="#fn-1">Visible note</a> <a id="offscreen-link" href="#fn-2">Offscreen note</a></p>
      </body></html>`);
      cleanView.displayed = true;
      mockRendition.setContents(activeViews.map((v) => v.contents));
      manager.layout.format(cleanView.contents);
      await mockRendition.runContentHooks(cleanView.contents as unknown as Contents);
      mockRendition.emit('rendered', cleanSection, cleanView);
      mockRendition.emit('displayed', cleanSection, cleanView);
      mockRendition.emit('relocated', makeLocation(initialCfi));
    });

    const session = new ReaderSession('book.epub');
    try {
      // 1. Clean prose chapter (savedLightInlineStyles stays empty) scans once across open (view.load + hooks.content + rendered + displayed)
      await session.open(viewport, initialCfi, null, null, defaultAppearance, vi.fn(), vi.fn());

      expect(cleanCounter.count()).toBe(1);
      expect(
        cleanView.contents.document.getElementById('offscreen-link')?.getAttribute('tabindex'),
      ).toBe('-1');

      // 2. Styled callout chapter also scans once across the full epub.js chapter open lifecycle
      const styledSection = { href: 'chapter-2.xhtml', index: 1 };
      const styledView = manager.createView(styledSection);
      const origStyledLoad = styledView.load;
      let styledCounter!: ReturnType<typeof countSurfaceComputedStyleReads>;
      styledView.load = async (html: string) => {
        const origClose = styledView.iframe.contentDocument!.close.bind(
          styledView.iframe.contentDocument!,
        );
        styledView.iframe.contentDocument!.close = () => {
          origClose();
          styledCounter = countSurfaceComputedStyleReads(
            styledView.iframe.contentWindow!,
            styledView.iframe.contentDocument!.getElementById('callout-box')!,
          );
        };
        return origStyledLoad(html);
      };

      await styledView.load(`<!doctype html><html><head><style>
        .dark-callout { background-color: #111827; color: #f9fafb; }
      </style></head><body>
        <div id="callout-box" class="dark-callout" style="padding: 12px;">
          <p id="callout-copy">Styled callout body</p>
        </div>
      </body></html>`);
      styledView.displayed = true;
      mockRendition.setContents([cleanView.contents, styledView.contents]);
      manager.layout.format(styledView.contents);
      await mockRendition.runContentHooks(styledView.contents as unknown as Contents);
      mockRendition.emit('rendered', styledSection, styledView);
      mockRendition.emit('displayed', styledSection, styledView);

      expect(styledCounter.count()).toBe(1);
      const calloutBox = styledView.contents.document.getElementById('callout-box')!;
      expect(calloutBox.style.backgroundColor).toContain('rgba(');

      // 3. 30 slider updates + internal font, column, and link tabindex writes cause zero surface re-scans
      cleanCounter.clear();
      styledCounter.clear();

      for (let step = 1; step <= 30; step += 1) {
        session.applyAppearance({
          ...defaultAppearance,
          fontSize: 15 + (step % 16),
          lineHeight: Number((1.3 + (step % 6) * 0.1).toFixed(1)),
          paragraphSpacing: Number(((step % 8) * 0.15).toFixed(2)),
          letterSpacing: Number(((step % 4) * 0.02).toFixed(2)),
          wordSpacing: Number(((step % 5) * 0.03).toFixed(2)),
          textIndent: step % 2 === 0 ? 1.2 : 0,
          margin: 16 + step,
          bottomMargin: (step % 6) * 4,
          alignment: step % 2 === 0 ? 'justify' : 'start',
          hyphenation: step % 2 === 1,
        });
      }
      syncDocumentFontStyles(cleanView.contents.document, '@font-face { font-family: "Book"; }');
      syncDocumentFontStyles(cleanView.contents.document, '');
      cleanView.contents.columns(360, 640, 300, 60, 'ltr');
      epubContainer.scrollLeft = 360;
      mockRendition.emit('relocated', makeLocation(initialCfi, 2, 12));
      await Promise.resolve();
      await Promise.resolve();

      expect(cleanCounter.count()).toBe(0);
      expect(styledCounter.count()).toBe(0);
      expect(calloutBox.style.backgroundColor).toContain('rgba(');

      // 4. Unloading one view and destroying the session restores styles and disconnects observers
      mockRendition.emit('removed', cleanSection, cleanView);
      cleanView.contents.document.body.appendChild(
        cleanView.contents.document.createElement('blockquote'),
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(cleanCounter.count()).toBe(0);

      session.destroy();
      expect(calloutBox.getAttribute('style')).toBe('padding: 12px;');
      styledView.contents.document.body.appendChild(
        styledView.contents.document.createElement('blockquote'),
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(styledCounter.count()).toBe(0);
    } finally {
      session.destroy();
      delete (mockRendition as unknown as { manager?: unknown }).manager;
      delete (mockRendition as unknown as { views?: unknown }).views;
      viewport.remove();
    }
  });

  it('re-syncs cached light surfaces when palette tokens, reading mode, or publisherStyles change', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    mountedFrames.push(frame);
    const chapterDoc = frame.contentDocument!;
    chapterDoc.open();
    chapterDoc.write(`<!doctype html><html><head><style>
      .callout { background-color: #111827; color: #f8fafc; }
    </style></head><body>
      <div id="callout" class="callout" style="padding: 10px;"><p id="callout-text">Callout note</p></div>
    </body></html>`);
    chapterDoc.close();

    const contents = {
      document: chapterDoc,
      window: frame.contentWindow!,
    } as unknown as Contents;
    mockRendition.setContents([contents]);

    let surfaceScans = 0;
    const calloutEl = chapterDoc.getElementById('callout')!;
    const origGetComputedStyle = frame.contentWindow!.getComputedStyle.bind(frame.contentWindow!);
    vi.spyOn(frame.contentWindow!, 'getComputedStyle').mockImplementation((elt, pseudoElt) => {
      if (elt === calloutEl) surfaceScans += 1;
      return origGetComputedStyle(elt, pseudoElt);
    });

    const viewport = document.createElement('div');
    const session = new ReaderSession('book.epub');
    try {
      await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
      await mockRendition.runContentHooks(contents);
      // Initial open scanned unsanitized doc once, then harden sanitized doc and re-synced once
      const postOpenScans = surfaceScans;
      expect(postOpenScans).toBeGreaterThanOrEqual(1);
      const initialTint = calloutEl.style.backgroundColor;
      expect(initialTint).toContain('rgba(');

      // Re-running harden after sanitization is cached skips surface scanning
      surfaceScans = 0;
      await mockRendition.runContentHooks(contents);
      expect(surfaceScans).toBe(0);

      // Changing link/selection tokens that do not affect background/text/highlight skips surface scanning
      document.documentElement.style.setProperty('--color-primary-700', '#1e3a8a');
      document.documentElement.style.setProperty('--color-primary-200', '#dbeafe');
      session.applyAppearance({ ...defaultAppearance });
      expect(surfaceScans).toBe(0);

      // Changing surface background token triggers exactly one re-scan and updates unmixed tint
      document.documentElement.style.setProperty('--color-surface-50', '#eef2ff');
      session.applyAppearance({ ...defaultAppearance });
      expect(surfaceScans).toBe(1);
      expect(calloutEl.style.backgroundColor).not.toBe(initialTint);

      // Changing text or highlight accent token triggers a single re-scan
      surfaceScans = 0;
      document.documentElement.style.setProperty('--color-surface-950', '#09090b');
      session.applyAppearance({ ...defaultAppearance });
      expect(surfaceScans).toBe(1);

      surfaceScans = 0;
      document.documentElement.style.setProperty('--color-primary-600', '#0f766e');
      session.applyAppearance({ ...defaultAppearance });
      expect(surfaceScans).toBe(1);

      // Switching light -> dark restores inline styles without scanning; dark -> light re-scans once
      surfaceScans = 0;
      session.applyAppearance({ ...defaultAppearance, mode: 'dark' });
      expect(surfaceScans).toBe(0);
      expect(calloutEl.getAttribute('style')).toBe('padding: 10px;');

      session.applyAppearance({ ...defaultAppearance, mode: 'dark', fontSize: 22 });
      expect(surfaceScans).toBe(0);

      session.applyAppearance({ ...defaultAppearance, mode: 'light', fontSize: 22 });
      expect(surfaceScans).toBe(1);
      expect(calloutEl.style.backgroundColor).toContain('rgba(');

      session.applyAppearance({ ...defaultAppearance, mode: 'light', fontSize: 24 });
      expect(surfaceScans).toBe(1);

      // Toggling publisherStyles off restores inline styles; toggling back on re-scans once
      surfaceScans = 0;
      session.applyAppearance({ ...defaultAppearance, publisherStyles: false });
      expect(surfaceScans).toBe(0);
      expect(calloutEl.hasAttribute('style')).toBe(false);

      session.applyAppearance({ ...defaultAppearance, publisherStyles: true });
      expect(surfaceScans).toBe(1);
      expect(calloutEl.getAttribute('style')).toContain('padding: 10px;');
      expect(calloutEl.style.backgroundColor).toContain('rgba(');
    } finally {
      session.destroy();
    }
  });

  it('coalesces stylesheet and DOM edits into one microtask re-sync, drops externally edited inline styles from savedLightInlineStyles, and skips headless spine caching', async () => {
    // 1. Headless spine document (defaultView === null) does not cache state or block iframe scan
    const headlessDoc = new DOMParser().parseFromString(
      `<!doctype html><html><head><style>.box { background-color: #111827; color: #f8fafc; }</style></head><body><div id="box" class="box">Headless</div></body></html>`,
      'text/html',
    );
    expect(headlessDoc.defaultView).toBeNull();
    mockRendition.setContents([{ document: headlessDoc }]);

    const viewport = document.createElement('div');
    const session = new ReaderSession('book.epub');
    try {
      await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());
      await mockRendition.runContentHooks({
        document: headlessDoc,
        window: null,
      } as unknown as Contents);
      expect(headlessDoc.getElementById('box')?.hasAttribute('style')).toBe(false);

      // Mounting the chapter in a live iframe still scans and normalizes once
      const frame = document.createElement('iframe');
      document.body.appendChild(frame);
      mountedFrames.push(frame);
      const liveDoc = frame.contentDocument!;
      liveDoc.open();
      liveDoc.write(`<!doctype html><html><head><style id="author-css">
        .box { background-color: #111827; color: #f8fafc; }
      </style></head><body>
        <div id="box" class="box" style="padding: 8px;"><p id="box-text">Initial callout</p></div>
      </body></html>`);
      liveDoc.close();

      const liveContents = {
        document: liveDoc,
        window: frame.contentWindow!,
      } as unknown as Contents;
      mockRendition.setContents([liveContents]);

      let scans = 0;
      const boxEl = liveDoc.getElementById('box')!;
      const origGetComputedStyle = frame.contentWindow!.getComputedStyle.bind(frame.contentWindow!);
      vi.spyOn(frame.contentWindow!, 'getComputedStyle').mockImplementation((elt, pseudoElt) => {
        if (elt === boxEl) scans += 1;
        return origGetComputedStyle(elt, pseudoElt);
      });

      await mockRendition.runContentHooks(liveContents);
      expect(scans).toBe(1);
      expect(boxEl.style.backgroundColor).toContain('rgba(');

      // 2. Multiple synchronous stylesheet + DOM edits + stylesheet load coalesce into one microtask re-sync
      scans = 0;
      const authorCss = liveDoc.getElementById('author-css')!;
      authorCss.textContent = `
        .box { background-color: #111827; color: #f8fafc; }
        .late-callout { background-color: #1e3a8a; color: #eff6ff; }
      `;
      const lateSheet = liveDoc.createElement('link');
      lateSheet.id = 'late-sheet';
      lateSheet.rel = 'stylesheet';
      lateSheet.href = 'chapter.css';
      liveDoc.head.appendChild(lateSheet);
      const lateCallout = liveDoc.createElement('div');
      lateCallout.id = 'late-callout';
      lateCallout.className = 'late-callout';
      lateCallout.innerHTML = '<p id="late-copy">Late callout text</p>';
      liveDoc.body.appendChild(lateCallout);
      lateSheet.dispatchEvent(new Event('load'));

      expect(scans).toBe(0);
      await Promise.resolve();
      expect(scans).toBe(1);
      expect(lateCallout.style.backgroundColor).toContain('rgba(');

      // Standalone stylesheet load event on an existing <link rel="stylesheet"> also triggers one microtask re-sync
      scans = 0;
      lateSheet.dispatchEvent(new Event('load'));
      expect(scans).toBe(0);
      await Promise.resolve();
      expect(scans).toBe(1);

      // 3. Draining pending observer records before synchronous applyAppearance re-syncs once without duplicate microtask pass
      scans = 0;
      const inlineAdded = liveDoc.createElement('div');
      inlineAdded.style.backgroundColor = '#0f172a';
      inlineAdded.textContent = 'Synchronous mutation before slider update';
      liveDoc.body.appendChild(inlineAdded);
      session.applyAppearance({ ...defaultAppearance, fontSize: 21 });
      expect(scans).toBe(1);
      expect(inlineAdded.style.backgroundColor).toContain('rgba(');
      await Promise.resolve();
      expect(scans).toBe(1);

      // 4. External style edit on a normalized element drops stale savedLightInlineStyles before re-sync
      scans = 0;
      boxEl.setAttribute('style', 'background-color: #7f1d1d; padding: 16px;');
      await Promise.resolve();
      await Promise.resolve();
      expect(scans).toBe(1);
      expect(boxEl.style.padding).toBe('16px');
      expect(boxEl.style.backgroundColor).toContain('rgba(');

      // Destroy restores the updated external inline style rather than the stale pre-edit style
      session.destroy();
      expect(boxEl.getAttribute('style')).toBe('background-color: #7f1d1d; padding: 16px;');
    } finally {
      session.destroy();
    }
  });

  it('applies all 4 bundled presets across Pandoc, Standard Ebooks, Calibre, and InDesign stylesheets while preserving publisher layout, technical subtrees, and native publisher preset', async () => {
    const publisherFixtures: ReadonlyArray<{
      name: string;
      nativeFont: string;
      html: string;
    }> = [
      {
        name: 'Pandoc',
        nativeFont: 'Georgia',
        html: `<!doctype html><html><head><style>
          html { font-family: Georgia, serif; }
          code, pre, kbd, samp, tt, var { font-family: 'Fira Code', monospace; }
          .scene-break { text-align: center; margin: 1.5em 0; }
        </style></head><body>
          <p id="prose">Pandoc body paragraph with <code id="inline-code"><span id="code-span">const x = 1;</span></code>, <kbd id="inline-kbd">Ctrl+F</kbd>, <samp id="inline-samp">OK</samp>, <tt id="inline-tt">tty0</tt>, and <var id="inline-var">n</var>.</p>
          <p id="scene-break" class="scene-break">* * *</p>
          <pre id="code-block"><code id="block-code"><span>let total = 0;</span></code></pre>
        </body></html>`,
      },
      {
        name: 'Standard Ebooks',
        nativeFont: 'League Spartan',
        html: `<!doctype html><html><head><style>
          body { font-family: 'League Spartan', Georgia, serif; }
          blockquote.epigraph { text-align: right; margin: 1.5em 2em; }
          .poem p { margin-left: 32px; }
          code, pre, kbd, samp { font-family: 'Source Code Pro', monospace; }
        </style></head><body>
          <section><p id="prose">Standard Ebooks chapter prose <svg id="se-inline-svg" viewBox="0 0 80 20"><text id="se-svg-text"><tspan id="se-svg-tspan">Plate I</tspan></text></svg> <code id="inline-code"><span id="code-span">epub:type</span></code> <kbd id="inline-kbd">Esc</kbd> <samp id="inline-samp">200</samp>.</p></section>
          <blockquote class="epigraph"><p id="epigraph">Right-aligned epigraph</p></blockquote>
          <div class="poem"><p id="poem-line">Indented verse line</p></div>
          <pre id="code-block"><code id="block-code">verse()</code></pre>
        </body></html>`,
      },
      {
        name: 'Calibre',
        nativeFont: 'Liberation Serif',
        html: `<!doctype html><html><head><style>
          .calibre { font-family: 'Liberation Serif', serif; }
          .calibre1 { font-family: 'Liberation Serif', serif; }
          .calibre2 { font-family: 'Liberation Serif', serif; }
          .callout { border-left: 4px solid #1d4ed8; background-color: #111827; color: #f8fafc; padding: 12px; }
          code, pre, kbd, samp { font-family: 'DejaVu Sans Mono', monospace; }
        </style></head><body class="calibre">
          <p id="prose" class="calibre1"><span id="prose-span" class="calibre2">Calibre span prose</span> <code id="inline-code"><span id="code-span" class="calibre-token">calibre-cli</span></code> <kbd id="inline-kbd">Tab</kbd> <samp id="inline-samp">done</samp></p>
          <aside id="callout" class="callout"><p id="callout-prose" class="calibre1">Callout note</p></aside>
          <pre id="code-block"><code id="block-code">ebook-convert</code></pre>
        </body></html>`,
      },
      {
        name: 'InDesign',
        nativeFont: 'Minion Pro',
        html: `<!doctype html><html><head><style>
          p.Basic-Paragraph { font-family: 'Minion Pro', serif; }
          span.CharOverride-1 { font-family: 'Minion Pro', serif; }
          svg text, svg tspan { font-family: Helvetica, sans-serif; }
          math, math * { font-family: 'STIX Two Math', math; }
          code, pre, kbd, samp { font-family: Consolas, monospace; }
        </style></head><body>
          <div class="_idGenObjectStyleOverride-1">
            <p id="prose" class="Basic-Paragraph"><span id="prose-span" class="CharOverride-1">InDesign character style prose</span> <code id="inline-code"><span id="code-span">idml</span></code> <kbd id="inline-kbd">Cmd+D</kbd> <samp id="inline-samp">export</samp></p>
            <svg id="diagram" viewBox="0 0 100 30"><text id="svg-text"><tspan id="svg-tspan">Figure 1</tspan></text></svg>
            <math id="formula"><mi id="math-mi">x</mi></math>
            <pre id="code-block"><code id="block-code">package()</code></pre>
          </div>
        </body></html>`,
      },
      {
        name: 'Ancestor font with unstyled inline SVG',
        nativeFont: 'Gill Sans',
        html: `<!doctype html><html><head><style>
          html { font-family: 'Palatino Linotype', Georgia, serif; }
          .diagram-section { font-family: 'Gill Sans', sans-serif; }
        </style></head><body>
          <svg id="body-svg" viewBox="0 0 100 24"><text id="body-svg-text">Header diagram</text></svg>
          <p id="root-prose">Root prose with <var id="inherited-var">k</var>, <svg id="html-prose-svg" viewBox="0 0 100 24"><text id="html-svg-text"><tspan id="html-svg-tspan">Root inline diagram</tspan></text></svg>, <code id="inline-code"><span id="code-span">x = 1</span></code>, <kbd id="inline-kbd">Enter</kbd>, and <samp id="inline-samp">ok</samp>.</p>
          <section class="diagram-section">
            <p id="prose">Section prose with unstyled inline SVG <svg id="inline-svg" viewBox="0 0 100 24"><text id="unstyled-svg-text"><tspan id="unstyled-svg-tspan">Axis label</tspan></text></svg></p>
          </section>
          <pre id="code-block"><code id="block-code">renderDiagram()</code></pre>
        </body></html>`,
      },
    ];

    const bundledPresets: readonly Exclude<ReaderFontFamily, 'publisher'>[] = [
      'book',
      'sans',
      'accessible',
      'dyslexic',
    ];

    for (const fixture of publisherFixtures) {
      const frame = document.createElement('iframe');
      document.body.appendChild(frame);
      mountedFrames.push(frame);
      const doc = frame.contentDocument!;
      doc.open();
      doc.write(fixture.html);
      doc.close();

      const contents = {
        document: doc,
        window: frame.contentWindow!,
      } as unknown as Contents;
      mockRendition.setContents([contents]);

      const session = new ReaderSession('book.epub');
      try {
        await session.open(
          document.createElement('div'),
          null,
          null,
          null,
          { ...defaultAppearance, publisherStyles: true, fontFamily: 'book' },
          vi.fn(),
          vi.fn(),
        );
        await mockRendition.runContentHooks(contents);

        const styleOf = (id: string) =>
          frame.contentWindow!.getComputedStyle(doc.getElementById(id)!);

        for (const preset of bundledPresets) {
          session.applyAppearance({
            ...defaultAppearance,
            publisherStyles: true,
            fontFamily: preset,
          });
          const expectedFamily = getReaderFontFamilyName(preset)!;
          const themeStyle = doc.getElementById(
            'epubjs-inserted-css-turnleaf',
          ) as HTMLStyleElement | null;
          expect(themeStyle?.sheet?.cssRules).toHaveLength(19);
          expect(styleOf('prose').fontFamily).toContain(expectedFamily);
          if (doc.getElementById('root-prose')) {
            expect(styleOf('root-prose').fontFamily).toContain(expectedFamily);
          }
          if (doc.getElementById('prose-span')) {
            expect(styleOf('prose-span').fontFamily).toContain(expectedFamily);
          }
          if (doc.getElementById('callout-prose')) {
            expect(styleOf('callout-prose').fontFamily).toContain(expectedFamily);
          }

          // Monospace, math, and SVG subtrees retain their technical or inherited publisher fonts under every preset.
          expect(styleOf('inline-code').fontFamily).not.toContain(expectedFamily);
          expect(styleOf('inline-code').fontFamily).toContain('monospace');
          expect(styleOf('code-span').fontFamily).not.toContain(expectedFamily);
          expect(styleOf('code-span').fontFamily).toContain('monospace');
          expect(styleOf('inline-kbd').fontFamily).toContain('monospace');
          expect(styleOf('inline-samp').fontFamily).toContain('monospace');
          expect(styleOf('code-block').fontFamily).toContain('monospace');
          expect(styleOf('block-code').fontFamily).toContain('monospace');
          if (doc.getElementById('inline-tt')) {
            expect(styleOf('inline-tt').fontFamily).toContain('monospace');
          }
          if (doc.getElementById('inline-var')) {
            expect(styleOf('inline-var').fontFamily).toContain('monospace');
          }
          if (doc.getElementById('svg-tspan')) {
            expect(styleOf('svg-tspan').fontFamily).toContain('Helvetica');
          }
          if (doc.getElementById('math-mi')) {
            expect(styleOf('math-mi').fontFamily).toContain('STIX Two Math');
          }
          if (doc.getElementById('se-svg-tspan')) {
            expect(styleOf('se-svg-text').fontFamily).toContain('League Spartan');
            expect(styleOf('se-svg-tspan').fontFamily).toContain('League Spartan');
            expect(styleOf('se-svg-tspan').fontFamily).not.toContain(expectedFamily);
          }
          if (doc.getElementById('body-svg-text')) {
            expect(styleOf('body-svg-text').fontFamily).toContain('Palatino Linotype');
            expect(styleOf('body-svg-text').fontFamily).not.toContain(expectedFamily);
          }
          if (doc.getElementById('html-svg-tspan')) {
            expect(styleOf('html-svg-text').fontFamily).toContain('Palatino Linotype');
            expect(styleOf('html-svg-tspan').fontFamily).toContain('Palatino Linotype');
            expect(styleOf('html-svg-tspan').fontFamily).not.toContain(expectedFamily);
          }
          if (doc.getElementById('inherited-var')) {
            expect(styleOf('inherited-var').fontFamily).toContain('Palatino Linotype');
            expect(styleOf('inherited-var').fontFamily).not.toContain(expectedFamily);
          }
          if (doc.getElementById('unstyled-svg-tspan')) {
            expect(styleOf('unstyled-svg-text').fontFamily).toContain('Gill Sans');
            expect(styleOf('unstyled-svg-tspan').fontFamily).toContain('Gill Sans');
            expect(styleOf('unstyled-svg-tspan').fontFamily).not.toContain(expectedFamily);
          }

          // Publisher scene breaks, right-aligned epigraphs, poetry indentation, and callout layout stay intact.
          if (doc.getElementById('scene-break')) {
            expect(styleOf('scene-break').textAlign).toBe('center');
          }
          if (doc.getElementById('epigraph')) {
            expect(styleOf('epigraph').textAlign).toBe('right');
          }
          if (doc.getElementById('poem-line')) {
            expect(styleOf('poem-line').marginLeft).toBe('32px');
          }
          if (doc.getElementById('callout')) {
            expect(styleOf('callout').borderLeftWidth).toBe('4px');
            expect(doc.getElementById('callout')!.style.backgroundColor).toContain('rgba(');
          }
        }

        // Selecting publisher omits reader font overrides (18 light / 23 dark rules) and restores native book fonts.
        session.applyAppearance({
          ...defaultAppearance,
          publisherStyles: true,
          fontFamily: 'publisher',
        });
        const publisherThemeStyle = doc.getElementById(
          'epubjs-inserted-css-turnleaf',
        ) as HTMLStyleElement | null;
        expect(publisherThemeStyle?.sheet?.cssRules).toHaveLength(18);
        expect(publisherThemeStyle?.textContent).not.toContain('font-family:');
        expect(doc.getElementById('epubjs-inserted-css-turnleaf-excluded-fonts')).toBeNull();
        expect(styleOf('prose').fontFamily).toContain(fixture.nativeFont);
        if (doc.getElementById('root-prose')) {
          expect(styleOf('root-prose').fontFamily).toContain('Palatino Linotype');
        }
        if (doc.getElementById('unstyled-svg-tspan')) {
          expect(styleOf('unstyled-svg-tspan').fontFamily).toContain('Gill Sans');
        }
        if (doc.getElementById('prose-span')) {
          expect(styleOf('prose-span').fontFamily).toContain(fixture.nativeFont);
        }

        session.applyAppearance({
          ...defaultAppearance,
          mode: 'dark',
          publisherStyles: true,
          fontFamily: 'publisher',
        });
        expect(publisherThemeStyle?.sheet?.cssRules).toHaveLength(23);
        expect(publisherThemeStyle?.textContent).not.toContain('font-family:');

        // Disabling publisherStyles clears excluded publisher font rules and applies the reader font to body; re-enabling restores them.
        if (doc.getElementById('unstyled-svg-tspan')) {
          session.applyAppearance({
            ...defaultAppearance,
            publisherStyles: false,
            fontFamily: 'sans',
          });
          expect(doc.getElementById('epubjs-inserted-css-turnleaf-excluded-fonts')).toBeNull();
          expect(styleOf('unstyled-svg-tspan').fontFamily).toContain('Inter Variable');

          session.applyAppearance({
            ...defaultAppearance,
            publisherStyles: true,
            fontFamily: 'sans',
          });
          expect(styleOf('prose').fontFamily).toContain('Inter Variable');
          expect(styleOf('unstyled-svg-tspan').fontFamily).toContain('Gill Sans');
          expect(styleOf('unstyled-svg-tspan').fontFamily).not.toContain('Inter Variable');
        }
      } finally {
        session.destroy();
      }
    }
  });

  it('resolves per-chapter font stacks from document lang, OPF metadata language, and getResolvedLocale while keeping palette reads cached', async () => {
    const makeTaggedChapter = (langAttr: string) => {
      const frame = document.createElement('iframe');
      document.body.appendChild(frame);
      mountedFrames.push(frame);
      const doc = frame.contentDocument!;
      doc.open();
      doc.write(
        `<!doctype html><html${langAttr}><head></head><body><p id="prose">Multilingual passage</p></body></html>`,
      );
      doc.close();
      return {
        doc,
        contents: { document: doc, window: frame.contentWindow! } as unknown as Contents,
      };
    };

    const zhChapter = makeTaggedChapter(' lang="zh-CN"');
    const jaChapter = makeTaggedChapter(' lang="ja"');
    const hiChapter = makeTaggedChapter(' lang="hi"');
    const untaggedChapter = makeTaggedChapter('');

    try {
      await setLocalePreference('hi');
      const computedStyleSpy = vi.spyOn(window, 'getComputedStyle');

      // 1. No OPF metadata language: untagged chapter falls back to getResolvedLocale() ('hi'),
      // while tagged chapters override with their own document lang ('zh-CN', 'ja', 'hi').
      mockRendition.setContents([
        zhChapter.contents,
        jaChapter.contents,
        hiChapter.contents,
        untaggedChapter.contents,
      ]);

      const sessionWithoutOpfLang = new ReaderSession('multilingual.epub');
      try {
        await sessionWithoutOpfLang.open(
          document.createElement('div'),
          null,
          null,
          null,
          { ...defaultAppearance, fontFamily: 'book', publisherStyles: true },
          vi.fn(),
          vi.fn(),
        );
        for (const entry of [zhChapter, jaChapter, hiChapter, untaggedChapter]) {
          await mockRendition.runContentHooks(entry.contents);
        }

        const cssOf = (doc: Document) =>
          doc.getElementById('epubjs-inserted-css-turnleaf')?.textContent ?? '';

        const zhCss = cssOf(zhChapter.doc);
        expect(zhCss.indexOf("'Noto Serif CJK SC'")).toBeLessThan(
          zhCss.indexOf("'Noto Serif CJK JP'"),
        );

        const jaCss = cssOf(jaChapter.doc);
        expect(jaCss.indexOf("'Noto Serif CJK JP'")).toBeLessThan(
          jaCss.indexOf("'Noto Serif CJK SC'"),
        );

        const hiCss = cssOf(hiChapter.doc);
        expect(hiCss.indexOf("'Noto Serif Devanagari'")).toBeLessThan(hiCss.indexOf('Georgia'));

        const fallbackLocaleCss = cssOf(untaggedChapter.doc);
        expect(fallbackLocaleCss.indexOf("'Noto Serif Devanagari'")).toBeLessThan(
          fallbackLocaleCss.indexOf('Georgia'),
        );

        // Multi-chapter language resolution reuses the cached light palette with a single root getComputedStyle read.
        expect(computedStyleSpy).toHaveBeenCalledTimes(1);
      } finally {
        sessionWithoutOpfLang.destroy();
      }

      // 2. OPF metadata language ('ja') overrides getResolvedLocale() ('hi') for untagged chapters,
      // while explicit chapter lang ('zh-Hans') still overrides OPF metadata.
      const baseFactory = createBookMock.getMockImplementation()!;
      createBookMock.mockImplementationOnce((...args: unknown[]) => {
        const created = baseFactory(...args) as Record<string, unknown>;
        created.packaging = { metadata: { language: 'ja' } };
        return created;
      });

      const opfUntagged = makeTaggedChapter('');
      const opfZhOverride = makeTaggedChapter(' lang="zh-Hans"');
      mockRendition.setContents([opfUntagged.contents, opfZhOverride.contents]);

      const sessionWithOpfLang = new ReaderSession('opf-ja.epub');
      try {
        await sessionWithOpfLang.open(
          document.createElement('div'),
          null,
          null,
          null,
          { ...defaultAppearance, fontFamily: 'sans', publisherStyles: true },
          vi.fn(),
          vi.fn(),
        );
        await mockRendition.runContentHooks(opfUntagged.contents);
        await mockRendition.runContentHooks(opfZhOverride.contents);

        const opfUntaggedCss =
          opfUntagged.doc.getElementById('epubjs-inserted-css-turnleaf')?.textContent ?? '';
        expect(opfUntaggedCss.indexOf("'Noto Sans CJK JP'")).toBeLessThan(
          opfUntaggedCss.indexOf("'Noto Sans CJK SC'"),
        );

        const opfZhCss =
          opfZhOverride.doc.getElementById('epubjs-inserted-css-turnleaf')?.textContent ?? '';
        expect(opfZhCss.indexOf("'Noto Sans CJK SC'")).toBeLessThan(
          opfZhCss.indexOf("'Noto Sans CJK JP'"),
        );
      } finally {
        sessionWithOpfLang.destroy();
      }
    } finally {
      await setLocalePreference('en');
    }
  });

  it('preserves publisher display and ancestor-inherited heading fonts across all bundled presets when publisherStyles is enabled, and overrides headings when publisherStyles is disabled', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    mountedFrames.push(frame);
    const doc = frame.contentDocument!;
    doc.open();
    doc.write(`<!doctype html><html><head><style>
      html { font-family: 'Palatino Linotype', Georgia, serif; }
      h1 {
        font-family: 'TurnleafSample', Georgia, serif;
        letter-spacing: 0.04em;
        border-bottom: 2px solid rgb(180, 83, 9);
      }
      .chapter-header {
        font-family: 'Gill Sans', sans-serif;
      }
      p.lead {
        border-left: 3px solid rgb(180, 83, 9);
        padding-left: 0.75em;
      }
    </style></head><body>
      <h1 id="display-heading"><span id="heading-span">Chapter 1</span></h1>
      <header class="chapter-header">
        <hgroup id="heading-group">
          <h2 id="inherited-heading">Section Title</h2>
          <p id="hgroup-subtitle">Subtitle</p>
        </hgroup>
        <h3 id="direct-inherited-heading">Subheading</h3>
      </header>
      <p id="lead" class="lead">Lorem ipsum dolor sit amet, consectetur adipiscing elit.</p>
    </body></html>`);
    doc.close();

    const contents = {
      document: doc,
      window: frame.contentWindow!,
    } as unknown as Contents;
    mockRendition.setContents([contents]);

    const bundledPresets: readonly Exclude<ReaderFontFamily, 'publisher'>[] = [
      'book',
      'sans',
      'accessible',
      'dyslexic',
    ];

    const session = new ReaderSession('journey.epub');
    try {
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        { ...defaultAppearance, publisherStyles: true, fontFamily: 'book' },
        vi.fn(),
        vi.fn(),
      );
      await mockRendition.runContentHooks(contents);

      const styleOf = (id: string) =>
        frame.contentWindow!.getComputedStyle(doc.getElementById(id)!);

      for (const preset of bundledPresets) {
        session.applyAppearance({
          ...defaultAppearance,
          publisherStyles: true,
          fontFamily: preset,
        });
        const expectedFamily = getReaderFontFamilyName(preset)!;
        const themeStyle = doc.getElementById(
          'epubjs-inserted-css-turnleaf',
        ) as HTMLStyleElement | null;
        expect(themeStyle?.sheet?.cssRules).toHaveLength(19);

        expect(styleOf('lead').fontFamily).toContain(expectedFamily);
        expect(styleOf('lead').borderLeftWidth).toBe('3px');
        expect(styleOf('lead').borderLeftColor).toBe('rgb(180, 83, 9)');

        expect(styleOf('display-heading').fontFamily).toContain('TurnleafSample');
        expect(styleOf('display-heading').fontFamily).not.toContain(expectedFamily);
        expect(styleOf('display-heading').borderBottomWidth).toBe('2px');
        expect(styleOf('display-heading').borderBottomColor).toBe('rgb(180, 83, 9)');
        expect(styleOf('heading-span').fontFamily).toContain('TurnleafSample');
        expect(styleOf('heading-span').fontFamily).not.toContain(expectedFamily);

        expect(styleOf('inherited-heading').fontFamily).toContain('Gill Sans');
        expect(styleOf('inherited-heading').fontFamily).not.toContain(expectedFamily);
        expect(styleOf('hgroup-subtitle').fontFamily).toContain('Gill Sans');
        expect(styleOf('hgroup-subtitle').fontFamily).not.toContain(expectedFamily);
        expect(styleOf('direct-inherited-heading').fontFamily).toContain('Gill Sans');
        expect(styleOf('direct-inherited-heading').fontFamily).not.toContain(expectedFamily);
      }

      session.applyAppearance({
        ...defaultAppearance,
        publisherStyles: false,
        fontFamily: 'sans',
      });
      const unstyledThemeStyle = doc.getElementById(
        'epubjs-inserted-css-turnleaf',
      ) as HTMLStyleElement | null;
      expect(unstyledThemeStyle?.sheet?.cssRules).toHaveLength(20);
      expect(doc.getElementById('epubjs-inserted-css-turnleaf-excluded-fonts')).toBeNull();
      expect(styleOf('lead').fontFamily).toContain('Inter Variable');
      expect(styleOf('display-heading').fontFamily).toContain('Inter Variable');
      expect(styleOf('heading-span').fontFamily).toContain('Inter Variable');
      expect(styleOf('inherited-heading').fontFamily).toContain('Inter Variable');
      expect(styleOf('hgroup-subtitle').fontFamily).toContain('Inter Variable');
      expect(styleOf('direct-inherited-heading').fontFamily).toContain('Inter Variable');

      session.applyAppearance({
        ...defaultAppearance,
        publisherStyles: true,
        fontFamily: 'book',
      });
      expect(styleOf('lead').fontFamily).toContain('Literata Variable');
      expect(styleOf('display-heading').fontFamily).toContain('TurnleafSample');
      expect(styleOf('display-heading').fontFamily).not.toContain('Literata Variable');
      expect(styleOf('heading-span').fontFamily).toContain('TurnleafSample');
      expect(styleOf('inherited-heading').fontFamily).toContain('Gill Sans');
      expect(styleOf('hgroup-subtitle').fontFamily).toContain('Gill Sans');
      expect(styleOf('direct-inherited-heading').fontFamily).toContain('Gill Sans');
    } finally {
      session.destroy();
    }
  });

  it('lets the browser cascade resolve @layer precedence and ignore false @supports blocks on excluded subtrees while overriding publisher #id !important prose rules', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    mountedFrames.push(frame);
    const doc = frame.contentDocument!;
    doc.open();
    doc.write(`<!doctype html><html><head><style>
      @layer fallback, theme;
      @layer theme {
        .layered-prose {
          font-family: 'Gill Sans', sans-serif;
        }
      }
      @layer fallback {
        section.layered-prose {
          font-family: 'Courier New', monospace;
        }
      }
      @supports (not-a-supported-turnleaf-prop: 1px) {
        section.layered-prose {
          font-family: 'InactiveSupportsFont', fantasy !important;
        }
      }
      @supports not (display: block) {
        section.layered-prose {
          font-family: 'NegatedSupportsFont', fantasy;
        }
      }
      #loud-prose {
        font-family: 'Impact', fantasy !important;
      }
      #chapter-root #callout-box #nested-loud-prose {
        font-family: 'Trebuchet MS', sans-serif !important;
      }
    </style></head><body>
      <div id="chapter-root">
        <section class="layered-prose">
          <p id="layered-body">
            Layered prose with <var id="layered-var">k</var>, <code id="layered-code">fn()</code>, and
            <svg id="layered-svg" viewBox="0 0 80 20"><text id="layered-svg-text"><tspan id="layered-svg-tspan">Axis</tspan></text></svg>
          </p>
          <div class="heading-wrap">
            <hgroup id="layered-hgroup">
              <h2 id="layered-h2">Layered Heading</h2>
              <p id="layered-subtitle">Layered Subtitle</p>
            </hgroup>
          </div>
        </section>
        <p id="loud-prose">
          ID important prose with
          <svg id="loud-svg" viewBox="0 0 80 20"><text id="loud-svg-text">Loud Axis</text></svg>
        </p>
        <aside id="callout-box">
          <p id="nested-loud-prose">Chained ID important prose</p>
        </aside>
      </div>
    </body></html>`);
    doc.close();

    const contents = {
      document: doc,
      window: frame.contentWindow!,
    } as unknown as Contents;
    mockRendition.setContents([contents]);

    const bundledPresets: readonly Exclude<ReaderFontFamily, 'publisher'>[] = [
      'book',
      'sans',
      'accessible',
      'dyslexic',
    ];

    const session = new ReaderSession('cascade.epub');
    try {
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        { ...defaultAppearance, publisherStyles: true, fontFamily: 'book' },
        vi.fn(),
        vi.fn(),
      );
      await mockRendition.runContentHooks(contents);

      const styleOf = (id: string) =>
        frame.contentWindow!.getComputedStyle(doc.getElementById(id)!);

      for (const preset of bundledPresets) {
        session.applyAppearance({
          ...defaultAppearance,
          publisherStyles: true,
          fontFamily: preset,
        });
        const expectedFamily = getReaderFontFamilyName(preset)!;

        // Selected reader font overrides layered prose AND publisher #id !important prose rules.
        expect(styleOf('layered-body').fontFamily).toContain(expectedFamily);
        expect(styleOf('loud-prose').fontFamily).toContain(expectedFamily);
        expect(styleOf('loud-prose').fontFamily).not.toContain('Impact');
        expect(styleOf('nested-loud-prose').fontFamily).toContain(expectedFamily);
        expect(styleOf('nested-loud-prose').fontFamily).not.toContain('Trebuchet MS');

        // Excluded subtrees nested under .layered-prose inherit the winning @layer theme font ('Gill Sans')
        // and ignore higher-specificity @layer fallback ('Courier New') and false @supports blocks.
        for (const excludedId of [
          'layered-svg-text',
          'layered-svg-tspan',
          'layered-h2',
          'layered-subtitle',
          'layered-var',
        ]) {
          expect(styleOf(excludedId).fontFamily).toContain('Gill Sans');
          expect(styleOf(excludedId).fontFamily).not.toContain('Courier New');
          expect(styleOf(excludedId).fontFamily).not.toContain('InactiveSupportsFont');
          expect(styleOf(excludedId).fontFamily).not.toContain('NegatedSupportsFont');
          expect(styleOf(excludedId).fontFamily).not.toContain(expectedFamily);
        }

        // Excluded SVG nested inside #loud-prose inherits #loud-prose's publisher font ('Impact').
        expect(styleOf('loud-svg-text').fontFamily).toContain('Impact');
        expect(styleOf('loud-svg-text').fontFamily).not.toContain(expectedFamily);
        expect(styleOf('layered-code').fontFamily).toContain('monospace');
      }

      // publisher preset restores native fonts on prose, including #id !important rules.
      session.applyAppearance({
        ...defaultAppearance,
        publisherStyles: true,
        fontFamily: 'publisher',
      });
      expect(doc.getElementById('epubjs-inserted-css-turnleaf-excluded-fonts')).toBeNull();
      expect(styleOf('layered-body').fontFamily).toContain('Gill Sans');
      expect(styleOf('loud-prose').fontFamily).toContain('Impact');
      expect(styleOf('nested-loud-prose').fontFamily).toContain('Trebuchet MS');

      // publisherStyles: false overrides prose, headings, and unstyled SVG text.
      session.applyAppearance({
        ...defaultAppearance,
        publisherStyles: false,
        fontFamily: 'sans',
      });
      expect(styleOf('layered-body').fontFamily).toContain('Inter Variable');
      expect(styleOf('loud-prose').fontFamily).toContain('Inter Variable');
      expect(styleOf('nested-loud-prose').fontFamily).toContain('Inter Variable');
      expect(styleOf('layered-h2').fontFamily).toContain('Inter Variable');
      expect(styleOf('layered-svg-tspan').fontFamily).toContain('Inter Variable');
      expect(styleOf('loud-svg-text').fontFamily).toContain('Inter Variable');
    } finally {
      session.destroy();
    }
  });

  it('reuses cached baseline fonts across preset and mode switches without toggling TURNLEAF_STYLE_ID and strips bucket attributes on clear and destroy', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    mountedFrames.push(frame);
    const doc = frame.contentDocument!;
    doc.open();
    doc.write(`<!doctype html><html><head><style>
      .chapter { font-family: 'Gill Sans', sans-serif; }
      .callout { background-color: rgb(250, 250, 250); color: rgb(20, 20, 20); }
    </style></head><body>
      <section class="chapter">
        <p id="prose">Intro with <code id="code-1">a()</code>, <code id="code-2">b()</code>, and <var id="var-1">x</var>.</p>
        <div class="callout">
          <h3 id="heading-1">Section Title</h3>
          <h3 id="heading-2">Another Title</h3>
        </div>
      </section>
    </body></html>`);
    doc.close();

    const contents = {
      document: doc,
      window: frame.contentWindow!,
    } as unknown as Contents;
    mockRendition.setContents([contents]);

    const session = new ReaderSession('bucket-cache.epub');
    try {
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        { ...defaultAppearance, mode: 'light', publisherStyles: true, fontFamily: 'book' },
        vi.fn(),
        vi.fn(),
      );
      await mockRendition.runContentHooks(contents);

      const excludedStyle = doc.getElementById(
        'epubjs-inserted-css-turnleaf-excluded-fonts',
      ) as HTMLStyleElement | null;
      expect(excludedStyle).not.toBeNull();
      expect(excludedStyle?.textContent).not.toContain(':nth-child(');
      expect(excludedStyle?.textContent).toContain(':where([data-turnleaf-excluded-font="');

      const taggedInitial = doc.querySelectorAll('[data-turnleaf-excluded-font]');
      expect(taggedInitial.length).toBeGreaterThanOrEqual(4);
      // Both <code> elements share the same bucket index, and both <h3> elements share the same bucket index.
      expect(doc.getElementById('code-1')?.getAttribute('data-turnleaf-excluded-font')).toBe(
        doc.getElementById('code-2')?.getAttribute('data-turnleaf-excluded-font'),
      );
      expect(doc.getElementById('heading-1')?.getAttribute('data-turnleaf-excluded-font')).toBe(
        doc.getElementById('heading-2')?.getAttribute('data-turnleaf-excluded-font'),
      );

      // Spy on TURNLEAF_STYLE_ID disabled setter to ensure preset and light/dark switches perform zero stylesheet toggles.
      const themeStyle = doc.getElementById('epubjs-inserted-css-turnleaf') as HTMLStyleElement;
      const disabledDescriptor = Object.getOwnPropertyDescriptor(
        HTMLStyleElement.prototype,
        'disabled',
      );
      let themeDisabledWrites = 0;
      let currentDisabled = themeStyle.disabled;
      Object.defineProperty(themeStyle, 'disabled', {
        configurable: true,
        get: () => disabledDescriptor?.get?.call(themeStyle) ?? currentDisabled,
        set: (value: boolean) => {
          themeDisabledWrites += 1;
          currentDisabled = value;
          disabledDescriptor?.set?.call(themeStyle, value);
        },
      });

      const resolveSpy = vi.spyOn(
        session as unknown as { resolveExcludedPublisherFontCss: (d: Document) => string | null },
        'resolveExcludedPublisherFontCss',
      );

      for (const preset of ['sans', 'accessible', 'dyslexic', 'book'] as const) {
        session.applyAppearance({
          ...defaultAppearance,
          mode: 'light',
          publisherStyles: true,
          fontFamily: preset,
        });
      }
      session.applyAppearance({
        ...defaultAppearance,
        mode: 'dark',
        publisherStyles: true,
        fontFamily: 'sans',
      });
      session.applyAppearance({
        ...defaultAppearance,
        mode: 'light',
        publisherStyles: true,
        fontFamily: 'book',
      });

      expect(themeDisabledWrites).toBe(0);
      expect(resolveSpy).not.toHaveBeenCalled();

      // Unrelated sibling insertion in body keeps baseline cache without re-resolving.
      doc.body.insertBefore(doc.createElement('div'), doc.body.firstChild);
      await new Promise((r) => setTimeout(r, 20));
      expect(resolveSpy).not.toHaveBeenCalled();
      expect(themeDisabledWrites).toBe(0);

      // Inserting a new excluded element invalidates cache and assigns its bucket attribute.
      const newHeading = doc.createElement('h4');
      newHeading.id = 'dynamic-heading';
      newHeading.textContent = 'Dynamic Heading';
      doc.querySelector('.chapter')!.appendChild(newHeading);
      await new Promise((r) => setTimeout(r, 20));
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      expect(newHeading.getAttribute('data-turnleaf-excluded-font')).toBe(
        doc.getElementById('heading-1')?.getAttribute('data-turnleaf-excluded-font'),
      );

      // Switching to 'publisher' clears all bucket attributes and removes the excluded style element.
      session.applyAppearance({
        ...defaultAppearance,
        mode: 'light',
        publisherStyles: true,
        fontFamily: 'publisher',
      });
      expect(doc.getElementById('epubjs-inserted-css-turnleaf-excluded-fonts')).toBeNull();
      expect(doc.querySelectorAll('[data-turnleaf-excluded-font]')).toHaveLength(0);

      // Re-enabling 'sans' restores bucket attributes; switching publisherStyles: false clears them again.
      session.applyAppearance({
        ...defaultAppearance,
        mode: 'light',
        publisherStyles: true,
        fontFamily: 'sans',
      });
      expect(doc.querySelectorAll('[data-turnleaf-excluded-font]').length).toBeGreaterThanOrEqual(
        5,
      );

      session.applyAppearance({
        ...defaultAppearance,
        mode: 'light',
        publisherStyles: false,
        fontFamily: 'sans',
      });
      expect(doc.getElementById('epubjs-inserted-css-turnleaf-excluded-fonts')).toBeNull();
      expect(doc.querySelectorAll('[data-turnleaf-excluded-font]')).toHaveLength(0);

      // Re-enabling publisherStyles: true restores bucket attributes; destroy() strips all of them.
      session.applyAppearance({
        ...defaultAppearance,
        mode: 'light',
        publisherStyles: true,
        fontFamily: 'book',
      });
      expect(doc.querySelectorAll('[data-turnleaf-excluded-font]').length).toBeGreaterThanOrEqual(
        5,
      );
    } finally {
      session.destroy();
    }
    expect(doc.getElementById('epubjs-inserted-css-turnleaf-excluded-fonts')).toBeNull();
    expect(doc.querySelectorAll('[data-turnleaf-excluded-font]')).toHaveLength(0);
  });
});
