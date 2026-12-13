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

  const sections = [
    { href: 'OEBPS/Text/chapter-1.xhtml', cfiBase: '/6/2', index: 0 },
    { href: 'OEBPS/Notes/footnotes.xhtml', cfiBase: '/6/4', index: 1 },
  ];

  let contentHooks: ContentHook[] = [];
  let unloadedHooks: UnloadedHook[] = [];
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let activeContents: Contents[] = [];
  let viewportHost: HTMLElement | null = null;
  let epubContainer: HTMLDivElement | null = null;
  let currentFrame: HTMLIFrameElement | null = null;
  let currentLocation: Location | undefined = undefined;
  let pendingDisplayGate: (() => Promise<void>) | null = null;
  let pendingNextGate: (() => Promise<void>) | null = null;
  let autoEmitRelocated = true;
  let resizeObservers: ResizeObserverCallback[] = [];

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
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Chapter 1</title></head>
  <body>
    <p id="ch1-p1">
      Opening paragraph with a footnote reference
      <a id="fn-ref-1" href="../Notes/footnotes.xhtml#fn-1">[1]</a>
      and a same-chapter note
      <a id="fn-ref-local" href="#local-note">[2]</a>.
    </p>
    <p id="ch1-p2">Second column body copy citing <a id="ext-link" href="https://example.org/source?a=1">the source</a>.</p>
    <aside id="local-note">Local chapter note on column two.</aside>
  </body>
</html>`;
    }
    return `<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Footnotes</title></head>
  <body>
    <aside id="fn-1">
      <p id="fn-1-copy">1. Primary archival citation in the notes chapter.</p>
      <p><a id="nested-back-note" href="../Text/chapter-1.xhtml#local-note">See local note</a></p>
    </aside>
  </body>
</html>`;
  }

  function mockSectionLayout(doc: Document, sectionIndex: number): void {
    if (sectionIndex === 0) {
      const ref1 = doc.getElementById('fn-ref-1');
      const refLocal = doc.getElementById('fn-ref-local');
      const p1 = doc.getElementById('ch1-p1');
      const p2 = doc.getElementById('ch1-p2');
      const localNote = doc.getElementById('local-note');
      if (ref1) {
        vi.spyOn(ref1, 'getClientRects').mockReturnValue([
          new DOMRect(32, 48, 28, 18),
        ] as unknown as DOMRectList);
      }
      if (refLocal) {
        vi.spyOn(refLocal, 'getClientRects').mockReturnValue([
          new DOMRect(84, 48, 28, 18),
        ] as unknown as DOMRectList);
      }
      if (p1) {
        vi.spyOn(p1, 'getClientRects').mockReturnValue([
          new DOMRect(16, 36, 300, 48),
        ] as unknown as DOMRectList);
      }
      if (p2) {
        vi.spyOn(p2, 'getClientRects').mockReturnValue([
          new DOMRect(380, 36, 300, 48),
        ] as unknown as DOMRectList);
      }
      if (localNote) {
        vi.spyOn(localNote, 'getClientRects').mockReturnValue([
          new DOMRect(380, 120, 300, 48),
        ] as unknown as DOMRectList);
      }
    } else {
      const fn1 = doc.getElementById('fn-1');
      const nestedLink = doc.getElementById('nested-back-note');
      if (fn1) {
        vi.spyOn(fn1, 'getClientRects').mockReturnValue([
          new DOMRect(20, 40, 300, 64),
        ] as unknown as DOMRectList);
      }
      if (nestedLink) {
        vi.spyOn(nestedLink, 'getClientRects').mockReturnValue([
          new DOMRect(24, 88, 120, 18),
        ] as unknown as DOMRectList);
      }
    }
  }

  async function mountSectionInRealIframe(
    sectionIndex: number,
    scrollLeft = 0,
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
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, sectionIndex === 0 ? 720 : 360, 640),
    );
    epubContainer.scrollLeft = scrollLeft;

    const doc = frame.contentDocument!;
    doc.open();
    doc.write(buildSectionMarkup(sectionIndex));
    doc.close();
    mockSectionLayout(doc, sectionIndex);

    const section = sections[sectionIndex]!;
    // Instantiate real epubjs Contents (attaches linksHandler/replaceLinks, click/keydown forwarders, and EpubCFI helpers).
    // Stub resizeCheck because jsdom's iframe Range.prototype lacks getBoundingClientRect.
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
    contents.on('link', (href: string) => {
      void rendition.display(href);
    });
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

    const page = scrollLeft >= 360 ? 2 : 1;
    const total = sectionIndex === 0 ? 2 : 1;
    let cfi = `epubcfi(${section.cfiBase}!/4/2/1:0)`;
    if (sectionIndex === 0 && page === 2) {
      const localNote = doc.getElementById('local-note');
      if (localNote) {
        const range = doc.createRange();
        range.selectNodeContents(localNote);
        cfi = contents.cfiFromRange(range);
      }
    }
    const location: Location = {
      start: {
        cfi,
        href: section.href,
        index: section.index,
        location: 0,
        percentage: sectionIndex === 0 ? (page - 1) * 0.25 : 0.5,
        displayed: { page, total },
      },
      end: {
        cfi,
        href: section.href,
        index: section.index,
        location: 0,
        percentage: sectionIndex === 0 ? page * 0.25 : 1,
        displayed: { page, total },
      },
      atStart: sectionIndex === 0 && page === 1,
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
    getRange: vi.fn((cfi: string) => {
      for (const contents of activeContents) {
        try {
          const found = contents.range(cfi);
          if (found) return found;
        } catch {
          // Ignore range lookup across unloaded sections.
        }
      }
      return null;
    }),
    display: vi.fn(async (target?: string) => {
      if (pendingDisplayGate) {
        const gate = pendingDisplayGate;
        await gate();
        if (pendingDisplayGate === gate) {
          pendingDisplayGate = null;
        }
      }
      const raw = target ?? 'OEBPS/Text/chapter-1.xhtml';
      const isNotes = raw.includes('footnotes.xhtml') || raw.startsWith('epubcfi(/6/4');
      const sectionIndex = isNotes ? 1 : 0;
      const scrollLeft =
        sectionIndex === 0 && (raw.includes('#local-note') || raw.includes('/4/6')) ? 360 : 0;

      const existingSameSection =
        activeContents.length === 1 &&
        activeContents[0]?.sectionIndex === sectionIndex &&
        currentFrame?.isConnected;
      let location: Location;
      if (existingSameSection && epubContainer) {
        epubContainer.scrollLeft = scrollLeft;
        const doc = activeContents[0]!.document;
        const section = sections[sectionIndex]!;
        let cfi = `epubcfi(${section.cfiBase}!/4/2/1:0)`;
        if (raw.startsWith('epubcfi(')) {
          cfi = raw;
        } else if (scrollLeft >= 360) {
          const localNote = doc.getElementById('local-note');
          if (localNote) {
            const range = doc.createRange();
            range.selectNodeContents(localNote);
            cfi = activeContents[0]!.cfiFromRange(range);
          }
        }
        const page = scrollLeft >= 360 ? 2 : 1;
        location = {
          start: {
            cfi,
            href: section.href,
            index: section.index,
            location: 0,
            percentage: (page - 1) * 0.25,
            displayed: { page, total: 2 },
          },
          end: {
            cfi,
            href: section.href,
            index: section.index,
            location: 0,
            percentage: page * 0.25,
            displayed: { page, total: 2 },
          },
          atStart: page === 1,
          atEnd: false,
        };
      } else {
        const mounted = await mountSectionInRealIframe(sectionIndex, scrollLeft);
        location = mounted.location;
      }

      if (autoEmitRelocated) {
        currentLocation = location;
        void Promise.resolve().then(() => {
          queueMicrotask(() => {
            emit('relocated', location);
          });
        });
      }
      return location;
    }),
    next: vi.fn(async () => {
      if (pendingNextGate) {
        const gate = pendingNextGate;
        pendingNextGate = null;
        await gate();
      }
      if (!epubContainer) return;
      epubContainer.scrollLeft = 360;
      const nextLocation: Location = {
        start: {
          cfi: 'epubcfi(/6/2!/4/4/1:0)',
          href: sections[0]!.href,
          index: 0,
          location: 0,
          percentage: 0.25,
          displayed: { page: 2, total: 2 },
        },
        end: {
          cfi: 'epubcfi(/6/2!/4/4/1:20)',
          href: sections[0]!.href,
          index: 0,
          location: 0,
          percentage: 0.5,
          displayed: { page: 2, total: 2 },
        },
        atStart: false,
        atEnd: false,
      };
      currentLocation = nextLocation;
      emit('relocated', nextLocation);
    }),
    prev: vi.fn(async () => {}),
    resize: vi.fn((width: number, height: number) => {
      emit('resized', { width, height });
      if (currentLocation) {
        emit('relocated', currentLocation);
      }
    }),
    destroy: vi.fn(() => {
      for (const prev of activeContents) {
        prev.destroy?.();
      }
      activeContents = [];
      currentFrame = null;
      epubContainer = null;
    }),
  };

  const book = {
    renderTo: vi.fn((element: HTMLElement) => {
      viewportHost = element;
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 640));
      return rendition;
    }),
    destroy: vi.fn(),
    packaging: { navPath: 'OEBPS/nav.xhtml', ncxPath: '' },
    spine: {
      hooks: { content: createMockSpineContentHook() },
      each: vi.fn((visit: (section: (typeof sections)[number]) => void) => {
        for (const section of sections) {
          visit(section);
        }
      }),
    },
    navigation: {
      toc: [
        { label: 'Chapter 1', href: 'Text/chapter-1.xhtml', subitems: [] },
        { label: 'Footnotes', href: 'Notes/footnotes.xhtml', subitems: [] },
      ],
    },
  };

  return {
    book,
    rendition,
    emit,
    getPreferencesMock,
    setPreferencesMock,
    getCurrentFrame: () => currentFrame,
    setCurrentLocation: (loc: Location | undefined) => {
      currentLocation = loc;
    },
    setPendingDisplayGate: (gate: (() => Promise<void>) | null) => {
      pendingDisplayGate = gate;
    },
    setPendingNextGate: (gate: (() => Promise<void>) | null) => {
      pendingNextGate = gate;
    },
    registerResizeObserver: (cb: ResizeObserverCallback) => {
      resizeObservers.push(cb);
    },
    triggerViewportResize: (width: number, height: number) => {
      for (const cb of resizeObservers) {
        cb([{ contentRect: { width, height } } as ResizeObserverEntry], {} as ResizeObserver);
      }
    },
    setAutoEmitRelocated: (enabled: boolean) => {
      autoEmitRelocated = enabled;
    },
    reset() {
      contentHooks = [];
      unloadedHooks = [];
      listeners.clear();
      activeContents = [];
      viewportHost = null;
      epubContainer = null;
      currentFrame = null;
      currentLocation = undefined;
      pendingDisplayGate = null;
      pendingNextGate = null;
      autoEmitRelocated = true;
      resizeObservers = [];
      book.spine.hooks.content = createMockSpineContentHook();
      rendition.display.mockClear();
      rendition.next.mockClear();
      rendition.prev.mockClear();
      rendition.resize.mockClear();
      getPreferencesMock.mockReset().mockResolvedValue(new Map());
      setPreferencesMock.mockReset().mockResolvedValue(undefined);
    },
  };
});

vi.mock('svelte/transition', () => ({
  fade: () => ({ duration: 0 }),
  fly: () => ({ duration: 0 }),
}));

vi.mock('../database/database', () => ({
  getPreferences: harness.getPreferencesMock,
  setPreferences: harness.setPreferencesMock,
}));

vi.mock('epubjs', async (importOriginal) => {
  const actual = await importOriginal<typeof EpubJsModule>();
  return {
    ...actual,
    default: vi.fn(() => harness.book),
  };
});

import Reader from './Reader.svelte';

async function flushReader(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
    await tick();
  }
  flushSync();
}

describe('Reader real-iframe EPUB link keyboard activation, reordered relocations, and Return to link', () => {
  let host: HTMLDivElement;
  let instance: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    harness.reset();
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        harness.registerResizeObserver(callback);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);
    host = document.createElement('div');
    document.body.append(host);
  });

  afterEach(() => {
    if (instance) {
      unmount(instance);
      instance = null;
    }
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps sanitized external links inert in the sandboxed iframe and asks before opening them', async () => {
    instance = mount(Reader, {
      target: host,
      props: {
        bookId: 'book-1',
        bookUrl: 'blob:test-epub',
        title: 'Test Book',
        initialCfi: null,
        initialXPath: null,
        initialPercentage: null,
        theme: 'cerberus',
        mode: 'light',
        onBack: vi.fn(),
        onModeChange: vi.fn(),
        onThemeChange: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await flushReader();

    const chapterFrame = harness.getCurrentFrame()!;
    const chapterDoc = chapterFrame.contentDocument!;
    const externalLink = chapterDoc.getElementById('ext-link') as HTMLAnchorElement;
    expect(externalLink.hasAttribute('href')).toBe(false);
    expect(externalLink.getAttribute('data-turnleaf-external-href')).toBe(
      'https://example.org/source?a=1',
    );
    harness.rendition.display.mockClear();
    const launchSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const click = new (frameGlobals(chapterFrame).MouseEvent)('click', {
      bubbles: true,
      cancelable: true,
      detail: 1,
    });
    externalLink.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    await flushReader();

    expect(harness.rendition.display).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Open link in browser?');
    expect(host.textContent).toContain('example.org');
    expect(launchSpy).not.toHaveBeenCalled();

    Array.from(host.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === 'Open link')!
      .click();
    await flushReader();
    expect(launchSpy).toHaveBeenCalledOnce();
    expect((launchSpy.mock.contexts[0] as HTMLAnchorElement).href).toBe(
      'https://example.org/source?a=1',
    );
  });

  it('activates EPUB links via keyboard Enter in a real iframe, ignores delayed page-turn and resize relocations, and restores origin focus on Return to link', async () => {
    const onRelocated = vi.fn();
    instance = mount(Reader, {
      target: host,
      props: {
        bookId: 'book-1',
        bookUrl: 'blob:test-epub',
        title: 'Test Book',
        initialCfi: null,
        initialXPath: null,
        initialPercentage: null,
        theme: 'cerberus',
        mode: 'light',
        onBack: vi.fn(),
        onModeChange: vi.fn(),
        onThemeChange: vi.fn(),
        onRelocated,
      },
    });
    await flushReader();

    const chapterFrame = harness.getCurrentFrame()!;
    expect(chapterFrame).toBeInstanceOf(HTMLIFrameElement);
    expect(chapterFrame.getAttribute('sandbox')).toBe('allow-same-origin');
    const chapterDoc = chapterFrame.contentDocument!;
    const originLink = chapterDoc.getElementById('fn-ref-1') as HTMLAnchorElement;
    expect(originLink).not.toBeNull();
    // Real epubjs Contents.linksHandler attached onclick, which ReaderSession cleared to prevent duplicate display races.
    expect(originLink.onclick).toBeNull();

    // Start an in-flight page turn (Next page button) whose relocation will arrive delayed AFTER link Enter.
    let releaseDelayedPageTurn!: () => void;
    harness.setPendingNextGate(
      () =>
        new Promise<void>((resolve) => {
          releaseDelayedPageTurn = resolve;
        }),
    );
    const nextPageBtn = host.querySelector<HTMLButtonElement>('[aria-label="Next page"]');
    expect(nextPageBtn).not.toBeNull();
    nextPageBtn!.click();

    // Focus the footnote link inside the real iframe and hold the notes chapter display open.
    chapterFrame.focus();
    originLink.focus();
    expect(document.activeElement).toBe(chapterFrame);
    expect(chapterDoc.activeElement).toBe(originLink);
    harness.rendition.display.mockClear();

    let releaseNotesDisplay!: () => void;
    harness.setPendingDisplayGate(
      () =>
        new Promise<void>((resolve) => {
          releaseNotesDisplay = resolve;
        }),
    );

    const enterKeydown = new (frameGlobals(chapterFrame).KeyboardEvent)('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    originLink.dispatchEvent(enterKeydown);
    expect(enterKeydown.defaultPrevented).toBe(true);
    // Synthesized detail=0 click emitted by browsers on Enter activation is deduplicated.
    originLink.dispatchEvent(
      new (frameGlobals(chapterFrame).MouseEvent)('click', {
        bubbles: true,
        cancelable: true,
        detail: 0,
      }),
    );
    expect(harness.rendition.display).toHaveBeenCalledExactlyOnceWith(
      'OEBPS/Notes/footnotes.xhtml#fn-1',
    );
    await flushReader();

    // Before notes.xhtml finishes displaying, let the delayed page-turn AND a real ResizeObserver viewport resize fire!
    releaseDelayedPageTurn();
    await flushReader();
    harness.triggerViewportResize(412, 680);
    await flushReader();

    // Intermediate relocations must NOT steal focus from the link or expose/consume excursion controls.
    expect(document.activeElement).toBe(chapterFrame);
    expect(chapterDoc.activeElement).toBe(originLink);
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect(onRelocated).not.toHaveBeenCalled();

    // Release the notes chapter display so the true destination relocation arrives.
    releaseNotesDisplay();
    await flushReader();

    const notesFrame = harness.getCurrentFrame()!;
    expect(notesFrame).not.toBe(chapterFrame);
    const notesDoc = notesFrame.contentDocument!;
    const footnoteTarget = notesDoc.getElementById('fn-1') as HTMLElement;
    expect(document.activeElement).toBe(notesFrame);
    expect(notesDoc.activeElement).toBe(footnoteTarget);
    expect(footnoteTarget.getAttribute('tabindex')).toBe('-1');
    // Progress remains gated while the link excursion is active on the return stack.
    expect(onRelocated).not.toHaveBeenCalled();

    const returnButton = host.querySelector<HTMLButtonElement>(
      '[aria-label^="Return to previous reading location"]',
    );
    expect(returnButton).not.toBeNull();
    expect(returnButton!.textContent?.trim()).toBe('Back to 25%');

    // Blurring the destination #fn-1 inside the real iframe cleans up temporary tabindex="-1".
    const nestedLink = notesDoc.getElementById('nested-back-note') as HTMLAnchorElement;
    nestedLink.focus();
    expect(footnoteTarget.hasAttribute('tabindex')).toBe(false);

    // Activate Return: navigates back to chapter-1 in a fresh real iframe and restores focus to #fn-ref-1.
    returnButton!.focus();
    returnButton!.click();
    await flushReader();

    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    const restoredChapterFrame = harness.getCurrentFrame()!;
    const restoredChapterDoc = restoredChapterFrame.contentDocument!;
    const restoredOriginLink = restoredChapterDoc.getElementById('fn-ref-1') as HTMLAnchorElement;
    expect(document.activeElement).toBe(restoredChapterFrame);
    expect(restoredChapterDoc.activeElement).toBe(restoredOriginLink);

    // Pressing Enter again on the restored origin link in the real iframe navigates cleanly a second time.
    restoredOriginLink.dispatchEvent(
      new (frameGlobals(restoredChapterFrame).KeyboardEvent)('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushReader();
    const secondNotesFrame = harness.getCurrentFrame()!;
    expect(secondNotesFrame.contentDocument?.activeElement?.id).toBe('fn-1');
    expect(
      host.querySelector('[aria-label^="Return to previous reading location"]'),
    ).not.toBeNull();
  });

  it('preserves existing Return to link state during delayed relocations before a nested link destination settles', async () => {
    instance = mount(Reader, {
      target: host,
      props: {
        bookId: 'book-2',
        bookUrl: 'blob:test-epub-2',
        title: 'Nested Link Book',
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

    // Jump 1: Chapter 1 -> Footnotes via pointer click in the real iframe.
    const chapterFrame = harness.getCurrentFrame()!;
    const originLink = chapterFrame.contentDocument!.getElementById(
      'fn-ref-1',
    ) as HTMLAnchorElement;
    originLink.dispatchEvent(
      new (frameGlobals(chapterFrame).MouseEvent)('click', {
        bubbles: true,
        cancelable: true,
        button: 0,
      }),
    );
    await flushReader();

    const notesFrame = harness.getCurrentFrame()!;
    const notesDoc = notesFrame.contentDocument!;
    expect(notesDoc.activeElement?.id).toBe('fn-1');
    expect(
      host.querySelector('[aria-label^="Return to previous reading location"]'),
    ).not.toBeNull();

    // Jump 2: Focus nested link in Footnotes and press Enter while gating display.
    const nestedLink = notesDoc.getElementById('nested-back-note') as HTMLAnchorElement;
    notesFrame.focus();
    nestedLink.focus();
    let releaseNestedDisplay!: () => void;
    harness.setPendingDisplayGate(
      () =>
        new Promise<void>((resolve) => {
          releaseNestedDisplay = resolve;
        }),
    );

    nestedLink.dispatchEvent(
      new (frameGlobals(notesFrame).KeyboardEvent)('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushReader();

    // Delayed resize relocation on footnotes.xhtml while nested jump to chapter-1#local-note is loading:
    // must NOT clear Jump 1's Return to link button or steal focus from nestedLink.
    harness.emit('relocated', {
      start: {
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        href: 'OEBPS/Notes/footnotes.xhtml',
        index: 1,
        percentage: 0.5,
        displayed: { page: 1, total: 1 },
      },
      end: {
        cfi: 'epubcfi(/6/4!/4/2/1:30)',
        href: 'OEBPS/Notes/footnotes.xhtml',
        index: 1,
        percentage: 1,
        displayed: { page: 1, total: 1 },
      },
      atStart: false,
      atEnd: true,
    });
    await flushReader();

    expect(notesDoc.activeElement).toBe(nestedLink);
    expect(
      host.querySelector('[aria-label^="Return to previous reading location"]'),
    ).not.toBeNull();

    // Once chapter-1#local-note settles, focus moves to #local-note and Return (2) unwinds to #nested-back-note then #fn-ref-1!
    releaseNestedDisplay();
    await flushReader();

    const targetChapterFrame = harness.getCurrentFrame()!;
    const localNote = targetChapterFrame.contentDocument!.getElementById('local-note')!;
    expect(targetChapterFrame.contentDocument!.activeElement).toBe(localNote);
    const updatedReturnBtn = host.querySelector<HTMLButtonElement>(
      '[aria-label^="Return (2) to previous reading location"]',
    );
    expect(updatedReturnBtn).not.toBeNull();

    updatedReturnBtn!.click();
    await flushReader();

    const returnedNotesFrame = harness.getCurrentFrame()!;
    const returnedNestedLink =
      returnedNotesFrame.contentDocument!.getElementById('nested-back-note')!;
    expect(document.activeElement).toBe(returnedNotesFrame);
    expect(returnedNotesFrame.contentDocument!.activeElement).toBe(returnedNestedLink);

    const remainingReturnBtn = host.querySelector<HTMLButtonElement>(
      '[aria-label^="Return to previous reading location"]',
    );
    expect(remainingReturnBtn).not.toBeNull();
    remainingReturnBtn!.click();
    await flushReader();

    const finalChapterFrame = harness.getCurrentFrame()!;
    const finalOriginLink = finalChapterFrame.contentDocument!.getElementById('fn-ref-1')!;
    expect(document.activeElement).toBe(finalChapterFrame);
    expect(finalChapterFrame.contentDocument!.activeElement).toBe(finalOriginLink);
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
  });

  it('activates same-chapter #fragment links via Enter in a real iframe, ignores stale column-1 relocations, and returns focus to the origin anchor', async () => {
    instance = mount(Reader, {
      target: host,
      props: {
        bookId: 'book-3',
        bookUrl: 'blob:test-epub-3',
        title: 'Same Chapter Link Book',
        initialCfi: null,
        initialXPath: null,
        initialPercentage: null,
        theme: 'cerberus',
        mode: 'light',
        onBack: vi.fn(),
        onModeChange: vi.fn(),
        onThemeChange: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await flushReader();

    const frame = harness.getCurrentFrame()!;
    const doc = frame.contentDocument!;
    const localRef = doc.getElementById('fn-ref-local') as HTMLAnchorElement;
    const localNote = doc.getElementById('local-note') as HTMLElement;
    frame.focus();
    localRef.focus();

    let releaseLocalDisplay!: () => void;
    harness.setPendingDisplayGate(
      () =>
        new Promise<void>((resolve) => {
          releaseLocalDisplay = resolve;
        }),
    );

    localRef.dispatchEvent(
      new (frameGlobals(frame).KeyboardEvent)('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    );
    await flushReader();

    // Stale column-1 relocation on the same chapter must not focus #local-note or expose Return prematurely.
    harness.emit('relocated', {
      start: {
        cfi: 'epubcfi(/6/2!/4/2/1:0)',
        href: 'OEBPS/Text/chapter-1.xhtml',
        index: 0,
        percentage: 0,
        displayed: { page: 1, total: 2 },
      },
      end: {
        cfi: 'epubcfi(/6/2!/4/2/1:30)',
        href: 'OEBPS/Text/chapter-1.xhtml',
        index: 0,
        percentage: 0.25,
        displayed: { page: 1, total: 2 },
      },
      atStart: true,
      atEnd: false,
    });
    await flushReader();
    expect(doc.activeElement).toBe(localRef);
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();

    releaseLocalDisplay();
    await flushReader();
    expect(document.activeElement).toBe(frame);
    expect(doc.activeElement).toBe(localNote);
    expect(localNote.getAttribute('tabindex')).toBe('-1');

    const returnBtn = host.querySelector<HTMLButtonElement>(
      '[aria-label^="Return to previous reading location"]',
    );
    expect(returnBtn).not.toBeNull();
    returnBtn!.focus();
    expect(localNote.hasAttribute('tabindex')).toBe(false);
    returnBtn!.click();
    await flushReader();

    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect(document.activeElement).toBe(frame);
    expect(doc.activeElement).toBe(localRef);
  });
});
