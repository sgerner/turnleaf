// @vitest-environment jsdom

import { Contents, type Location } from 'epubjs';
import type * as EpubJsModule from 'epubjs';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function frameGlobals(frame: HTMLIFrameElement): Window & typeof globalThis {
  return frame.contentWindow! as Window & typeof globalThis;
}

const harness = vi.hoisted(() => {
  type ContentHook = (contents: Contents) => Promise<void> | void;
  type UnloadedHook = (view: { contents?: Contents }) => void;
  type SpineHookTask = (...args: unknown[]) => unknown;

  function createMockSpineContentHook() {
    const tasks: SpineHookTask[] = [];
    return {
      register(...entries: unknown[]) {
        for (const entry of entries) {
          if (typeof entry === 'function') tasks.push(entry as SpineHookTask);
          else if (Array.isArray(entry)) {
            for (const nested of entry) {
              if (typeof nested === 'function') tasks.push(nested as SpineHookTask);
            }
          }
        }
      },
      deregister(fn: SpineHookTask) {
        const index = tasks.indexOf(fn);
        if (index >= 0) tasks.splice(index, 1);
      },
      list() {
        return tasks;
      },
      async trigger(...args: unknown[]) {
        const promises: Promise<unknown>[] = [];
        for (const task of tasks) {
          const result = task(...args);
          if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
            promises.push(Promise.resolve(result));
          }
        }
        return Promise.all(promises);
      },
      clear() {
        tasks.length = 0;
        return tasks;
      },
    };
  }

  let contentHooks: ContentHook[] = [];
  let unloadedHooks: UnloadedHook[] = [];
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let activeContents: Contents[] = [];
  let viewportHost: HTMLElement | null = null;
  let epubContainer: HTMLDivElement | null = null;
  let currentFrame: HTMLIFrameElement | null = null;
  let currentLocation: Location | undefined = undefined;

  const getPreferencesMock = vi.fn<(keys: string[]) => Promise<Map<string, string>>>(() =>
    Promise.resolve(new Map()),
  );
  const setPreferencesMock = vi.fn<(entries: Record<string, string>) => Promise<void>>(() =>
    Promise.resolve(),
  );

  function emit(event: string, ...args: unknown[]): void {
    for (const handler of listeners.get(event) ?? []) {
      handler(...args);
    }
  }

  function buildSectionMarkup(sectionIndex: number): string {
    if (sectionIndex === 0) {
      return `<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <head><title>Chapter 1</title></head>
  <body>
    <p id="ch1-p1">
      The road leading away from the City<a id="fnref-same" epub:type="noteref" href="#fn-same">1</a>
      and the outlying parishes<a id="fnref-cross" role="doc-noteref" href="../Notes/endnotes.xhtml#en-1">2</a>
      plus a legacy EPUB 2 link<a id="fnref-legacy" href="../Notes/endnotes.xhtml#legacy-note">[3]</a>.
    </p>
    <p id="ch1-p2">
      Near the bottom of the page<a id="fnref-bottom" epub:type="noteref" href="#fn-bottom">4</a>.
    </p>
    <aside id="fn-same" epub:type="footnote">
      <p>In Panga's civic charter, the City refers to the walled metropolitan ring.<script>window.__xss = 1;</script> <a role="doc-backlink" href="#fnref-same">↩</a></p>
    </aside>
    <aside id="fn-bottom" epub:type="footnote">
      <p>Bottom reference note that should flip above the anchor.</p>
    </aside>
  </body>
</html>`;
    }
    return `<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <head><title>Endnotes</title></head>
  <body>
    <aside id="en-1" epub:type="endnote">
      <p>Cross-section endnote text for the outlying rural parishes. <a href="../Text/chapter-1.xhtml#fnref-cross">↩</a></p>
    </aside>
    <div id="legacy-note">
      <p>Legacy note without EPUB 3 semantic attributes.</p>
    </div>
  </body>
</html>`;
  }

  function mockSectionLayout(doc: Document, sectionIndex: number): void {
    if (sectionIndex === 0) {
      const rects: Record<string, DOMRect> = {
        'fnref-same': new DOMRect(210, 140, 20, 18),
        'fnref-cross': new DOMRect(120, 180, 20, 18),
        'fnref-legacy': new DOMRect(60, 220, 28, 18),
        'fnref-bottom': new DOMRect(180, 560, 20, 18),
        'ch1-p1': new DOMRect(16, 120, 320, 90),
        'ch1-p2': new DOMRect(16, 540, 320, 40),
      };
      for (const [id, rect] of Object.entries(rects)) {
        const el = doc.getElementById(id);
        if (el) {
          vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(rect);
          vi.spyOn(el, 'getClientRects').mockReturnValue([rect] as unknown as DOMRectList);
        }
      }
    }
  }

  interface MockSpineSection {
    href: string;
    cfiBase: string;
    index: number;
    document: Document | null;
    contents: Element | null;
    load: (request: (url: string) => Promise<Document>) => Promise<Element>;
    unload: () => void;
    loadSpy: ReturnType<typeof vi.fn>;
    unloadSpy: ReturnType<typeof vi.fn>;
  }

  function createSections(): MockSpineSection[] {
    const makeSection = (href: string, cfiBase: string, index: number): MockSpineSection => {
      const loadSpy = vi.fn();
      const unloadSpy = vi.fn();
      const section: MockSpineSection = {
        href,
        cfiBase,
        index,
        document: null,
        contents: null,
        loadSpy,
        unloadSpy,
        load: async (request: (url: string) => Promise<Document>) => {
          loadSpy(href);
          const loadedDoc = await request(href);
          section.document = loadedDoc;
          section.contents = loadedDoc.documentElement;
          await book.spine.hooks.content.trigger(loadedDoc, section);
          return loadedDoc.documentElement;
        },
        unload: () => {
          unloadSpy(href);
          section.document = null;
          section.contents = null;
        },
      };
      return section;
    };
    return [
      makeSection('OEBPS/Text/chapter-1.xhtml', '/6/2', 0),
      makeSection('OEBPS/Notes/endnotes.xhtml', '/6/4', 1),
    ];
  }

  let sections: MockSpineSection[] = createSections();

  async function mountSectionInRealIframe(
    sectionIndex: number,
  ): Promise<{ frame: HTMLIFrameElement; contents: Contents; location: Location }> {
    if (!viewportHost) throw new Error('Expected reader viewport host');
    if (!epubContainer) {
      epubContainer = document.createElement('div');
      epubContainer.className = 'epub-container';
      vi.spyOn(epubContainer, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));
      viewportHost.replaceChildren(epubContainer);
    }

    for (const prev of activeContents) {
      for (const hook of unloadedHooks) {
        hook({ contents: prev });
      }
      prev.destroy?.();
    }

    const viewWrapper = document.createElement('div');
    viewWrapper.className = 'epub-view';
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-same-origin');
    viewWrapper.append(frame);
    epubContainer.replaceChildren(viewWrapper);
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(15, 20, 360, 640));

    const doc = frame.contentDocument!;
    doc.open();
    doc.write(buildSectionMarkup(sectionIndex));
    doc.close();
    mockSectionLayout(doc, sectionIndex);

    const section = sections[sectionIndex]!;
    const originalResizeCheck = (Contents.prototype as unknown as { resizeCheck: () => void })
      .resizeCheck;
    (Contents.prototype as unknown as { resizeCheck: () => void }).resizeCheck = () => {};
    let contents: Contents;
    try {
      contents = new Contents(doc, doc.body, section.cfiBase, section.index);
    } finally {
      (Contents.prototype as unknown as { resizeCheck: () => void }).resizeCheck =
        originalResizeCheck;
    }
    (contents as unknown as { resizeCheck: () => void }).resizeCheck = () => {};
    contents.on('click', (event: MouseEvent) => {
      emit('click', event, contents);
    });
    doc.addEventListener('keydown', (event: KeyboardEvent) => {
      emit('keydown', event);
    });

    currentFrame = frame;
    activeContents = [contents];
    for (const hook of contentHooks) {
      await hook(contents);
    }

    const cfi = `epubcfi(${section.cfiBase}!/4/2/1:0)`;
    const location: Location = {
      start: {
        cfi,
        href: section.href,
        index: section.index,
        location: 0,
        percentage: sectionIndex === 0 ? 0.22 : 0.85,
        displayed: { page: 1, total: 1 },
      },
      end: {
        cfi,
        href: section.href,
        index: section.index,
        location: 0,
        percentage: sectionIndex === 0 ? 0.44 : 1,
        displayed: { page: 1, total: 1 },
      },
      atStart: sectionIndex === 0,
      atEnd: sectionIndex === 1,
    };
    return { frame, contents, location };
  }

  const rendition = {
    hooks: {
      content: {
        register: vi.fn((hook: ContentHook) => {
          contentHooks.push(hook);
        }),
      },
      unloaded: {
        register: vi.fn((hook: UnloadedHook) => {
          unloadedHooks.push(hook);
        }),
      },
    },
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
    }),
    off: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      listeners.set(
        event,
        list.filter((item) => item !== handler),
      );
    }),
    started: Promise.resolve(),
    get location() {
      return currentLocation;
    },
    themes: { register: vi.fn(), select: vi.fn() },
    annotations: { highlight: vi.fn(), remove: vi.fn() },
    getContents: vi.fn(() => activeContents),
    getRange: vi.fn(() => null),
    display: vi.fn(async (target?: string) => {
      const raw = target ?? 'OEBPS/Text/chapter-1.xhtml';
      const isNotes = raw.includes('endnotes.xhtml') || raw.startsWith('epubcfi(/6/4');
      const sectionIndex = isNotes ? 1 : 0;
      const mounted = await mountSectionInRealIframe(sectionIndex);
      currentLocation = mounted.location;
      void Promise.resolve().then(() => {
        queueMicrotask(() => {
          emit('relocated', mounted.location);
        });
      });
      return mounted.location;
    }),
    next: vi.fn(async () => {
      const mounted = await mountSectionInRealIframe(1);
      currentLocation = mounted.location;
      emit('relocated', mounted.location);
    }),
    previous: vi.fn(async () => {
      const mounted = await mountSectionInRealIframe(0);
      currentLocation = mounted.location;
      emit('relocated', mounted.location);
    }),
    resize: vi.fn(),
    flow: vi.fn(),
    spread: vi.fn(),
    destroy: vi.fn(() => {
      for (const prev of activeContents) {
        prev.destroy?.();
      }
      activeContents = [];
      currentFrame = null;
      epubContainer = null;
    }),
  };

  const spineContentHook = createMockSpineContentHook();

  const book = {
    ready: Promise.resolve(),
    loaded: {
      navigation: Promise.resolve({ toc: [] }),
      spine: Promise.resolve(),
      metadata: Promise.resolve({ direction: 'ltr' }),
      resources: Promise.resolve(),
    },
    packaging: { metadata: { direction: 'ltr' }, navPath: 'OEBPS/nav.xhtml' },
    navigation: { toc: [] },
    spine: {
      spineItems: sections,
      hooks: { content: spineContentHook },
      each: vi.fn((visit: (section: MockSpineSection) => void) => {
        for (const section of sections) {
          visit(section);
        }
      }),
      get: vi.fn((target: string | number) => {
        if (typeof target === 'number') return sections[target] ?? null;
        return sections.find((s) => s.href === target || target.includes(s.href)) ?? null;
      }),
    },
    locations: {
      total: 10,
      length: vi.fn(() => 10),
      percentageFromCfi: vi.fn((cfi: string) => (cfi.includes('/6/4') ? 0.85 : 0.22)),
      cfiFromPercentage: vi.fn(() => 'epubcfi(/6/2!/4/2/1:0)'),
      load: vi.fn(),
      save: vi.fn(() => '[]'),
      generate: vi.fn(async () => []),
    },
    load: vi.fn(async (url: string) => {
      const isNotes = url.includes('endnotes.xhtml');
      return new DOMParser().parseFromString(
        buildSectionMarkup(isNotes ? 1 : 0),
        'application/xhtml+xml',
      );
    }),
    renderTo: vi.fn((target: HTMLElement) => {
      viewportHost = target;
      return rendition;
    }),
    destroy: vi.fn(),
  };

  function reset(): void {
    contentHooks = [];
    unloadedHooks = [];
    listeners.clear();
    activeContents = [];
    viewportHost = null;
    epubContainer = null;
    currentFrame = null;
    currentLocation = undefined;
    sections = createSections();
    book.spine.spineItems = sections;
    book.spine.hooks.content = createMockSpineContentHook();
    getPreferencesMock.mockClear();
    setPreferencesMock.mockClear();
    rendition.display.mockClear();
    rendition.next.mockClear();
    rendition.previous.mockClear();
    book.load.mockClear();
  }

  return {
    book,
    rendition,
    getSections: () => sections,
    getCurrentFrame: () => currentFrame,
    getPreferencesMock,
    setPreferencesMock,
    reset,
  };
});

vi.mock('svelte/transition', () => ({
  fade: () => ({ duration: 0 }),
  fly: () => ({ duration: 0 }),
}));

vi.mock('epubjs', async (importOriginal) => {
  const actual = await importOriginal<typeof EpubJsModule>();
  return {
    ...actual,
    default: vi.fn(() => harness.book),
  };
});

vi.mock('../database/database', () => ({
  getPreferences: harness.getPreferencesMock,
  setPreferences: harness.setPreferencesMock,
}));

vi.mock('../storage/files', () => ({
  readCachedBookData: vi.fn(async () => new Uint8Array([1, 2, 3]).buffer),
}));

vi.mock('../platform/native', () => ({
  isNativePlatform: () => false,
  isAndroidPlatform: () => false,
  isIOSPlatform: () => false,
}));

import Reader from './Reader.svelte';

async function flushReader(): Promise<void> {
  await Promise.resolve();
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await tick();
  flushSync();
}

describe('Reader anchored inline popover for EPUB 3 semantic footnotes', () => {
  let host: HTMLDivElement;
  let instance: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    harness.reset();
    host = document.createElement('div');
    document.body.append(host);
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 700, configurable: true });
  });

  afterEach(async () => {
    if (instance) {
      await unmount(instance);
      instance = null;
    }
    host.remove();
  });

  async function mountReader(): Promise<HTMLIFrameElement> {
    instance = mount(Reader, {
      target: host,
      props: {
        bookId: 'book-42',
        bookUrl: 'blob:test-epub',
        title: 'A Psalm for the Wild-Built',
        initialCfi: null,
        initialXPath: null,
        initialPercentage: null,
        theme: 'cerberus',
        mode: 'dark',
        onBack: vi.fn(),
        onModeChange: vi.fn(),
        onThemeChange: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await flushReader();
    const shell = host.querySelector<HTMLElement>('.reader-shell');
    const viewportEl = host.querySelector<HTMLElement>('.reader-viewport');
    if (shell) {
      vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 700));
    }
    if (viewportEl) {
      vi.spyOn(viewportEl, 'getBoundingClientRect').mockReturnValue(new DOMRect(12, 16, 366, 624));
    }
    const frame = harness.getCurrentFrame();
    expect(frame).not.toBeNull();
    harness.rendition.display.mockClear();
    return frame!;
  }

  it('opens a sanitized non-modal popover for same-section EPUB 3 noteref without navigating or dimming', async () => {
    const frame = await mountReader();
    const doc = frame.contentDocument!;
    const refLink = doc.getElementById('fnref-same')!;
    const win = frameGlobals(frame);

    refLink.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await flushReader();

    const popover = host.querySelector<HTMLElement>('.reader-footnote-popover');
    expect(popover).not.toBeNull();
    expect(popover!.getAttribute('role')).toBe('note');
    expect(popover!.getAttribute('aria-label')).toBe('Footnote 1');
    expect(popover!.textContent).toContain('walled metropolitan ring');
    expect(popover!.innerHTML).not.toContain('<script');
    expect(popover!.textContent).not.toContain('↩');

    // Reading location and returnStack remain untouched; page is not inert or dimmed.
    expect(harness.rendition.display).not.toHaveBeenCalled();
    expect(host.querySelector('.reader-link-return')).toBeNull();
    expect(host.querySelector('.reader-alert-backdrop')).toBeNull();
    expect(host.querySelector('.reader-viewport')?.hasAttribute('inert')).toBe(false);

    // Clicking Close dismisses cleanly.
    const closeBtn = popover!.querySelector<HTMLButtonElement>('.reader-footnote-close')!;
    closeBtn.click();
    await flushReader();
    expect(host.querySelector('.reader-footnote-popover')).toBeNull();
  });

  it('loads cross-section EPUB 3 endnote via section.load, unloads temporary section, and supports Jump to note', async () => {
    const frame = await mountReader();
    const doc = frame.contentDocument!;
    const crossRef = doc.getElementById('fnref-cross')!;
    const win = frameGlobals(frame);

    crossRef.dispatchEvent(
      new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    await flushReader();

    const endnotesSection = harness.getSections()[1]!;
    expect(endnotesSection.loadSpy).toHaveBeenCalledTimes(1);
    expect(endnotesSection.unloadSpy).toHaveBeenCalledTimes(1);
    expect(harness.rendition.display).not.toHaveBeenCalled();

    const popover = host.querySelector<HTMLElement>('.reader-footnote-popover');
    expect(popover).not.toBeNull();
    expect(popover!.textContent).toContain('Cross-section endnote text');
    expect(popover!.textContent).not.toContain('↩');

    // Clicking Jump to note closes popover, navigates, and reveals reader-link-return.
    const jumpBtn = popover!.querySelector<HTMLButtonElement>('.reader-footnote-jump')!;
    jumpBtn.click();
    await flushReader();

    expect(host.querySelector('.reader-footnote-popover')).toBeNull();
    expect(harness.rendition.display).toHaveBeenCalledWith('OEBPS/Notes/endnotes.xhtml#en-1');
    expect(host.querySelector('.reader-link-return')).not.toBeNull();
  });

  it('falls back directly to executeLinkNavigation for legacy EPUB 2 links without semantic attributes', async () => {
    const frame = await mountReader();
    const doc = frame.contentDocument!;
    const legacyRef = doc.getElementById('fnref-legacy')!;
    const win = frameGlobals(frame);

    legacyRef.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await flushReader();

    expect(host.querySelector('.reader-footnote-popover')).toBeNull();
    expect(harness.rendition.display).toHaveBeenCalledWith(
      'OEBPS/Notes/endnotes.xhtml#legacy-note',
    );
    expect(host.querySelector('.reader-link-return')).not.toBeNull();
  });

  it('flips above the anchor when near the bottom and dismisses on Escape, outside tap, and resize', async () => {
    const frame = await mountReader();
    const doc = frame.contentDocument!;
    const bottomRef = doc.getElementById('fnref-bottom')!;
    const win = frameGlobals(frame);

    // Open near bottom -> flips above
    bottomRef.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await flushReader();
    const popover = host.querySelector<HTMLElement>('.reader-footnote-popover');
    expect(popover).not.toBeNull();
    expect(popover!.dataset.placement).toBe('above');

    // Escape dismisses
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushReader();
    expect(host.querySelector('.reader-footnote-popover')).toBeNull();

    // Outside pointerdown dismisses
    bottomRef.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await flushReader();
    expect(host.querySelector('.reader-footnote-popover')).not.toBeNull();
    window.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await flushReader();
    expect(host.querySelector('.reader-footnote-popover')).toBeNull();

    // Window resize dismisses
    bottomRef.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await flushReader();
    expect(host.querySelector('.reader-footnote-popover')).not.toBeNull();
    window.dispatchEvent(new Event('resize'));
    await flushReader();
    expect(host.querySelector('.reader-footnote-popover')).toBeNull();

    // Page turn dismisses
    bottomRef.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true }));
    await flushReader();
    expect(host.querySelector('.reader-footnote-popover')).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await flushReader();
    expect(host.querySelector('.reader-footnote-popover')).toBeNull();
    expect(harness.rendition.next).toHaveBeenCalledTimes(1);
  });
});
