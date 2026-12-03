// @vitest-environment jsdom

import type { Contents } from 'epubjs';
import { describe, expect, it, vi } from 'vitest';
import { defaultAppearance } from '../appearance';
import fixture from './late-layout-links.xhtml?raw';

const { createMockSpineContentHook, mockRendition } = vi.hoisted(() => {
  type HookTask = (...args: unknown[]) => unknown;
  function createMockSpineContentHook() {
    const tasks: HookTask[] = [];
    return {
      register(...entries: unknown[]) {
        for (const entry of entries) {
          if (typeof entry === 'function') tasks.push(entry as HookTask);
          else if (Array.isArray(entry)) {
            for (const nested of entry) {
              if (typeof nested === 'function') tasks.push(nested as HookTask);
            }
          }
        }
      },
      deregister(fn: HookTask) {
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

  const rendition = {
    hooks: {
      content: { register: vi.fn() },
      unloaded: { register: vi.fn() },
    },
    on: vi.fn(),
    off: vi.fn(),
    started: Promise.resolve(),
    themes: { register: vi.fn(), select: vi.fn() },
    annotations: { highlight: vi.fn(), remove: vi.fn() },
    location: undefined as { start: { cfi: string } } | undefined,
    getContents: vi.fn<() => Contents[]>(() => []),
    display: vi.fn(async () => undefined),
    next: vi.fn(async () => undefined),
    prev: vi.fn(async () => undefined),
    resize: vi.fn(),
    destroy: vi.fn(),
  };
  return { createMockSpineContentHook, mockRendition: rendition };
});

vi.mock('epubjs', () => ({
  default: vi.fn(() => ({
    renderTo: vi.fn(() => mockRendition),
    destroy: vi.fn(),
    spine: {
      hooks: { content: createMockSpineContentHook() },
      each: vi.fn(),
    },
    navigation: { toc: [] },
  })),
}));

import { ReaderSession } from '../session';

describe('late-layout-links.xhtml fixture', () => {
  it('updates sequential tab order and focusability when fixed-dimension image/font shifts move links at unchanged viewport metrics', async () => {
    const viewport = document.createElement('div');
    document.body.append(viewport);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 600));

    const frame = document.createElement('iframe');
    viewport.append(frame);
    // Fixed 600x600 two-column iframe inside a fixed 300x600 viewport throughout all stages.
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 600));

    const parsed = new DOMParser().parseFromString(fixture, 'application/xhtml+xml');
    const styleNode = document.importNode(parsed.querySelector('style')!, true);
    const articleNode = document.importNode(parsed.querySelector('#chapter-root')!, true);
    document.head.append(styleNode);
    viewport.append(articleNode);

    const heroImage = articleNode.querySelector<HTMLImageElement>('#fixed-hero')!;
    const linkCaption = articleNode.querySelector<HTMLAnchorElement>('#link-caption')!;
    const linkPriority = articleNode.querySelector<HTMLAnchorElement>('#link-priority')!;
    const linkMid = articleNode.querySelector<HTMLAnchorElement>('#link-mid')!;
    const linkTrailing = articleNode.querySelector<HTMLAnchorElement>('#link-trailing')!;
    const allLinks = [linkCaption, linkPriority, linkMid, linkTrailing];

    expect(heroImage.getAttribute('width')).toBe('260');
    expect(heroImage.getAttribute('height')).toBe('220');

    const rectsByLink = new Map<HTMLElement, DOMRect[]>([
      [linkCaption, [new DOMRect(20, 232, 110, 18)]],
      [linkPriority, [new DOMRect(30, 290, 120, 18)]],
      [linkMid, [new DOMRect(40, 520, 130, 18)]],
      [linkTrailing, [new DOMRect(340, 48, 130, 18)]],
    ]);
    for (const link of allLinks) {
      vi.spyOn(link, 'getClientRects').mockImplementation(
        () => (rectsByLink.get(link) ?? []) as unknown as DOMRectList,
      );
    }

    const fontListeners = new Map<string, Set<EventListener>>();
    const mockFonts = {
      status: 'loaded',
      ready: Promise.resolve(),
      addEventListener: vi.fn((type: string, listener: EventListener) => {
        let set = fontListeners.get(type);
        if (!set) {
          set = new Set();
          fontListeners.set(type, set);
        }
        set.add(listener);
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
    const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    Object.defineProperty(document, 'fonts', { configurable: true, value: mockFonts });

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

    const verifyTabOrderAndFocusability = (expectedIds: string[]) => {
      expect(sequentialTabOrder()).toEqual(expectedIds);
      mockRendition.display.mockClear();
      const visibleIds = new Set(expectedIds);
      for (const id of expectedIds) {
        const link = articleNode.querySelector<HTMLAnchorElement>(`#${id}`)!;
        expect(link.tabIndex).toBeGreaterThanOrEqual(0);
        expect(link.hasAttribute('data-turnleaf-tabindex')).toBe(false);
        link.focus();
        expect(document.activeElement).toBe(link);
      }
      expect(mockRendition.display).not.toHaveBeenCalled();

      for (const link of allLinks) {
        if (!visibleIds.has(link.id)) {
          expect(link.tabIndex).toBe(-1);
          expect(link.getAttribute('tabindex')).toBe('-1');
          expect(link.hasAttribute('data-turnleaf-tabindex')).toBe(true);
        }
      }
    };

    const contents = {
      window: {
        frameElement: frame,
        getSelection: () => ({ isCollapsed: true, rangeCount: 0, toString: () => '' }),
      },
      document,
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
      await prepareContents(contents);

      // Baseline column 0: positive tabindex="2" precedes DOM-ordered default/0 links.
      verifyTabOrderAndFocusability(['link-priority', 'link-caption', 'link-mid']);

      // Late fixed-dimension image load pushes link-mid into column 1 while viewport/iframe stay 300x600 / 600x600.
      rectsByLink.set(linkMid, [new DOMRect(320, 44, 130, 18)]);
      heroImage.dispatchEvent(new Event('load', { bubbles: false }));
      verifyTabOrderAndFocusability(['link-priority', 'link-caption']);

      // Late @font-face swap pushes link-priority to column 1 and pulls link-trailing (tabindex="1") into column 0.
      rectsByLink.set(linkPriority, [new DOMRect(330, 24, 120, 18)]);
      rectsByLink.set(linkTrailing, [new DOMRect(180, 480, 130, 18)]);
      mockFonts.dispatch('loadingdone');
      verifyTabOrderAndFocusability(['link-trailing', 'link-caption']);
      expect(linkTrailing.getAttribute('tabindex')).toBe('1');
      expect(linkPriority.getAttribute('data-turnleaf-tabindex')).toBe('2');

      // Explicit invalidateContentLinks(contents) updates tab stops when geometry moves without resource events.
      rectsByLink.set(linkMid, [new DOMRect(160, 380, 130, 18)]);
      session.invalidateContentLinks(contents);
      verifyTabOrderAndFocusability(['link-trailing', 'link-caption', 'link-mid']);

      session.destroy();
    } finally {
      if (originalFonts) {
        Object.defineProperty(document, 'fonts', originalFonts);
      } else {
        delete (document as { fonts?: unknown }).fonts;
      }
      styleNode.remove();
      viewport.remove();
    }
  });
});
