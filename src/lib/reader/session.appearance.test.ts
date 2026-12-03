// @vitest-environment jsdom

import type { Contents, Location } from 'epubjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAppearance } from './appearance';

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
import { ReaderSession, measureClampedContentsTextWidth } from './session';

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

  it('keeps #epubjs-inserted-css-turnleaf at 17 rules in place and caches getComputedStyle across 30 appearance updates', async () => {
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
    expect(styleEl.sheet?.cssRules).toHaveLength(17);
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
    expect(darkStyle?.sheet?.cssRules).toHaveLength(19);
    expect(darkStyle?.textContent).toContain('0 0 0 2px #18181b !important');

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

    // Newly opened chapters receive the current 17 light-mode rules in harden
    const secondChapter = createChapterDocument();
    await mockRendition.runContentHooks({
      document: secondChapter,
      window,
    } as unknown as Contents);
    const secondStyle = secondChapter.getElementById(
      'epubjs-inserted-css-turnleaf',
    ) as HTMLStyleElement | null;
    expect(secondStyle?.sheet?.cssRules).toHaveLength(17);
    expect(secondStyle?.textContent).toContain('0 0 0 2px #eff1f5 !important');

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
    expect(styleEl?.sheet?.cssRules).toHaveLength(17);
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
    expect(styleEl?.sheet?.cssRules).toHaveLength(18);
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
    expect(styleEl?.sheet?.cssRules).toHaveLength(17);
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

  it('overrides class-scoped p.calibre1, li, and dd prose while publisherStyles is true and preserves headings, scene breaks, epigraphs, asides, pre, figcaption, and aligned classes', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    mountedFrames.push(frame);
    const chapterDoc = frame.contentDocument!;
    chapterDoc.open();
    chapterDoc.write(`<!doctype html><html><head><style>
      h1.chapter-title { text-align: center; text-indent: 0; }
      p.calibre1 { line-height: 1.2; margin-bottom: 0; text-align: left; hyphens: none; text-indent: 1.2em; }
      li.calibre2 { line-height: 1.2; margin-bottom: 0; text-align: left; }
      dd.calibre3 { line-height: 1.2; margin-bottom: 0; text-align: left; }
      .scene-break { text-align: center; margin: 1.5em 0; }
      .epigraph { text-align: right; margin: 1.5em 2em; }
      .epigraph p { margin-bottom: 0.25em; text-indent: 0; }
      aside.callout p { text-align: left; text-indent: 0; margin-bottom: 0.5em; }
      figure figcaption p { text-align: center; text-indent: 0; }
      p.text-center { text-align: center; text-indent: 0; }
      p.flush-right { text-align: right; text-indent: 0; }
    </style></head><body>
      <h1 id="chapter-heading" class="chapter-title">Chapter One</h1>
      <h2 id="plain-subheading">Subheading</h2>
      <p id="calibre-body" class="calibre1">Commercial body paragraph.</p>
      <ul><li id="calibre-li" class="calibre2">List prose item</li></ul>
      <dl><dt>Term</dt><dd id="calibre-dd" class="calibre3">Definition prose</dd></dl>
      <p id="scene-break" class="scene-break">* * *</p>
      <blockquote class="epigraph"><p id="epigraph-line">Epigraph quote</p></blockquote>
      <aside class="callout"><p id="aside-line">Callout note</p></aside>
      <pre id="pre-block">const x = 1;</pre>
      <figure><figcaption><p id="caption-line">Figure 1</p></figcaption></figure>
      <p id="centered-class" class="text-center">Centered line</p>
      <p id="right-class" class="flush-right">Signed</p>
    </body></html>`);
    chapterDoc.close();

    mockRendition.setContents([{ document: chapterDoc }]);
    const savedCfi = 'epubcfi(/6/2!/4/2/6:0)';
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

    const styleOf = (id: string) =>
      frame.contentWindow!.getComputedStyle(chapterDoc.getElementById(id)!);

    // 1. Default textIndent (0) preserves author first-line indent on p.calibre1 while overriding WCAG spacing, alignment, line-height, and hyphenation
    session.applyAppearance({
      ...defaultAppearance,
      fontSize: 20,
      lineHeight: 1.8,
      paragraphSpacing: 2.0,
      letterSpacing: 0.12,
      wordSpacing: 0.16,
      textIndent: 0,
      alignment: 'justify',
      hyphenation: true,
      publisherStyles: true,
    });

    expect(styleOf('calibre-body').lineHeight).toBe('36px');
    expect(styleOf('calibre-body').marginBottom).toBe('40px');
    expect(styleOf('calibre-body').letterSpacing).toBe('2.4px');
    expect(styleOf('calibre-body').wordSpacing).toBe('3.2px');
    expect(styleOf('calibre-body').textAlign).toBe('justify');
    expect(styleOf('calibre-body').hyphens).toBe('auto');
    expect(styleOf('calibre-body').textIndent).toBe('24px');

    expect(styleOf('calibre-li').lineHeight).toBe('36px');
    expect(styleOf('calibre-li').marginBottom).toBe('40px');
    expect(styleOf('calibre-li').textAlign).toBe('justify');
    expect(styleOf('calibre-dd').lineHeight).toBe('36px');
    expect(styleOf('calibre-dd').marginBottom).toBe('40px');
    expect(styleOf('calibre-dd').textAlign).toBe('justify');

    expect(styleOf('chapter-heading').textAlign).toBe('center');
    expect(styleOf('plain-subheading').textAlign).toBe('start');
    expect(styleOf('scene-break').textAlign).toBe('center');
    expect(styleOf('scene-break').marginBottom).toBe('30px');
    expect(styleOf('epigraph-line').textAlign).toBe('right');
    expect(styleOf('epigraph-line').marginBottom).toBe('5px');
    expect(styleOf('aside-line').textAlign).toBe('left');
    expect(styleOf('caption-line').textAlign).toBe('center');
    expect(styleOf('centered-class').textAlign).toBe('center');
    expect(styleOf('right-class').textAlign).toBe('right');

    // 2. Non-zero textIndent overrides p.calibre1 without indenting structural blocks or centered/right-aligned classes
    session.applyAppearance({
      ...defaultAppearance,
      fontSize: 20,
      lineHeight: 1.8,
      paragraphSpacing: 2.0,
      letterSpacing: 0.12,
      wordSpacing: 0.16,
      textIndent: 1.6,
      alignment: 'justify',
      hyphenation: true,
      publisherStyles: true,
    });

    expect(styleOf('calibre-body').textIndent).toBe('32px');
    expect(styleOf('chapter-heading').textIndent).toBe('0px');
    expect(styleOf('scene-break').textAlign).toBe('center');
    expect(styleOf('epigraph-line').textIndent).toBe('0px');
    expect(styleOf('aside-line').textIndent).toBe('0px');
    expect(styleOf('caption-line').textIndent).toBe('0px');
    expect(styleOf('centered-class').textIndent).toBe('0px');
    expect(styleOf('right-class').textIndent).toBe('0px');

    session.destroy();
  });

  it('normalizes vertical-rl chapters for RTL horizontal pagination, preserves full column height, and retains vertical-rl when publisherStyles is false', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    mountedFrames.push(frame);
    const chapterDoc = frame.contentDocument!;
    chapterDoc.open();
    chapterDoc.write(`<!doctype html><html lang="ja"><head><style>
      body.vrtl { -epub-writing-mode: vertical-rl; writing-mode: vertical-rl; }
      p.calibre1 { margin: 0; }
    </style></head><body class="vrtl">
      <p id="jp-p1" class="calibre1">第一段落の縦書き本文です。</p>
      <p id="jp-p2" class="calibre1">第二段落の縦書き本文です。</p>
    </body></html>`);
    chapterDoc.close();

    const originalColumns = vi.fn(
      (width: number, height: number, columnWidth: number, gap: number) => {
        chapterDoc.body.style.width = `${width}px`;
        chapterDoc.body.style.height = `${height}px`;
        chapterDoc.body.style.setProperty('padding-top', `${gap / 2}px`, 'important');
        chapterDoc.body.style.setProperty('padding-bottom', `${gap / 2}px`, 'important');
        chapterDoc.body.style.setProperty('padding-left', '20px');
        chapterDoc.body.style.setProperty('padding-right', '20px');
        chapterDoc.body.style.setProperty('column-axis', 'vertical');
        chapterDoc.body.style.setProperty('column-width', `${columnWidth}px`);
      },
    );

    const viewContents = {
      document: chapterDoc,
      documentElement: chapterDoc.documentElement,
      content: chapterDoc.body,
      window: frame.contentWindow!,
      columns: originalColumns,
      textWidth: () => 0,
      resizeCheck: vi.fn(),
    } as unknown as Contents;

    const stageDirectionSpy = vi.fn();
    const updateAxisSpy = vi.fn((axis: string) => {
      mockManager.settings.axis = axis;
    });
    const viewElement = document.createElement('div');
    viewElement.style.flex = 'initial';
    const mockView = {
      section: { href: 'chapter-1.xhtml', index: 0 },
      contents: viewContents,
      element: viewElement,
      axis: 'vertical',
      settings: {
        axis: 'vertical',
        direction: 'ltr',
        flow: 'paginated',
        width: 360,
        height: 640,
      },
      displayed: true,
      size: vi.fn(),
      expand: vi.fn(),
    };
    const mockManager = {
      isPaginated: true,
      stage: {
        size: () => ({ width: 360, height: 640 }),
        direction: stageDirectionSpy,
      },
      _stageSize: { width: 360, height: 640 },
      settings: { axis: 'vertical', direction: 'ltr', gap: 48 },
      viewSettings: { axis: 'vertical', direction: 'ltr', width: 360, height: 640 },
      layout: {
        gap: 48,
        divisor: 1,
        columnWidth: 312,
        pageWidth: 360,
        delta: 640,
        format: vi.fn((contents: Contents) => {
          contents.columns(360, 640, 312, 48, 'ltr');
        }),
      },
      views: {
        forEach: (cb: (v: typeof mockView) => void) => cb(mockView),
      },
      updateAxis: updateAxisSpy,
    };
    (mockRendition as unknown as { manager?: unknown; views?: () => unknown[] }).manager =
      mockManager;
    (mockRendition as unknown as { views?: () => unknown[] }).views = () => [mockView];
    mockRendition.setContents([viewContents]);

    const rangeSpy = vi.spyOn(chapterDoc, 'createRange').mockReturnValue({
      selectNodeContents: vi.fn(),
      getBoundingClientRect: () => new DOMRect(-960, 0, 1280, 640),
    } as unknown as Range);

    const session = new ReaderSession('light-novel.epub');
    try {
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        {
          ...defaultAppearance,
          fontSize: 20,
          margin: 24,
          bottomMargin: 28,
          paragraphSpacing: 1.2,
          publisherStyles: true,
        },
        vi.fn(),
        vi.fn(),
      );
      await mockRendition.runContentHooks(viewContents);

      // 1. Opening a vertical-rl chapter sets readingDirection to 'rtl' and keeps horizontal pagination for RTL columns
      expect(session.readingDirection()).toBe('rtl');
      expect(mockManager.settings.axis).toBe('horizontal');
      expect(mockManager.settings.direction).toBe('rtl');
      expect(stageDirectionSpy).toHaveBeenCalledWith('rtl');
      expect(mockManager.layout.delta).toBe(360);
      expect(mockView.axis).toBe('horizontal');
      expect(mockView.element.style.flexShrink).toBe('0');
      expect(mockView.settings.axis).toBe('horizontal');
      expect(mockView.settings.direction).toBe('rtl');
      expect(mockView.size).toHaveBeenCalled();

      // 2. Full vertical column height is preserved via padding-inline: 0 and column-width: height, while padding-block and margin-block-end separate along the horizontal block axis
      expect(chapterDoc.documentElement.style.getPropertyValue('writing-mode')).toBe('vertical-rl');
      expect(chapterDoc.documentElement.style.getPropertyValue('direction')).toBe('');
      expect(chapterDoc.body.style.getPropertyValue('direction')).toBe('');
      expect(chapterDoc.body.style.getPropertyValue('padding-top')).toBe('');
      expect(chapterDoc.body.style.getPropertyValue('padding-bottom')).toBe('');
      expect(chapterDoc.body.style.getPropertyValue('padding-inline')).toBe('0px');
      expect(chapterDoc.body.style.getPropertyPriority('padding-inline')).toBe('important');
      expect(chapterDoc.body.style.getPropertyValue('padding-block')).toBe('32px 52px');
      expect(chapterDoc.body.style.getPropertyPriority('padding-block')).toBe('important');
      expect(chapterDoc.body.style.getPropertyValue('column-width')).toBe('640px');
      expect(chapterDoc.body.style.getPropertyValue('width')).toBe('auto');

      const p1Style = frame.contentWindow!.getComputedStyle(chapterDoc.getElementById('jp-p1')!);
      expect(p1Style.getPropertyValue('margin-block-end')).toBe('24px');

      // Horizontal text width measurement accounts for vertical-rl logical padding-block (32 + 52 = 84px)
      expect(
        measureClampedContentsTextWidth({
          document: chapterDoc,
          content: chapterDoc.body,
          window: frame.contentWindow!,
        }),
      ).toBe(1280 + 84);

      // 3. Toggling publisherStyles to false retains writing-mode: vertical-rl on html and body
      session.applyAppearance({
        ...defaultAppearance,
        fontSize: 20,
        margin: 24,
        bottomMargin: 28,
        paragraphSpacing: 1.2,
        publisherStyles: false,
      });

      expect(chapterDoc.documentElement.style.getPropertyValue('writing-mode')).toBe('vertical-rl');
      expect(chapterDoc.body.style.getPropertyValue('writing-mode')).toBe('vertical-rl');
      expect(frame.contentWindow!.getComputedStyle(chapterDoc.documentElement).writingMode).toBe(
        'vertical-rl',
      );
      expect(frame.contentWindow!.getComputedStyle(chapterDoc.body).writingMode).toBe(
        'vertical-rl',
      );
      expect(session.readingDirection()).toBe('rtl');

      // Toggling publisherStyles back to true restores author stylesheet and keeps vertical-rl
      session.applyAppearance({
        ...defaultAppearance,
        fontSize: 20,
        margin: 24,
        bottomMargin: 28,
        paragraphSpacing: 1.2,
        publisherStyles: true,
      });
      expect(frame.contentWindow!.getComputedStyle(chapterDoc.body).writingMode).toBe(
        'vertical-rl',
      );
      expect(session.readingDirection()).toBe('rtl');
    } finally {
      rangeSpy.mockRestore();
      session.destroy();
      (mockRendition as unknown as { manager?: unknown; views?: unknown }).manager = undefined;
      (mockRendition as unknown as { views?: unknown }).views = undefined;
    }
  });
});
