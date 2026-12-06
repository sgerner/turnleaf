// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SessionModule from '../reader/session';
import type {
  ReaderLinkReturnTarget,
  ReaderLocation,
  ReaderLocationOrigin,
  ReaderSelection,
  ReaderTapZone,
  TocItem,
} from '../reader/session';

const mockState = vi.hoisted(() => {
  const preferences = new Map<string, string>();
  let toc: TocItem[] = [{ label: 'Chapter One', href: 'ch1.xhtml', children: [] }];
  let currentLocation: ReaderLocation = {
    cfi: 'epubcfi(/6/2!/4/2:2)',
    xpath: '//body/DocFragment[1]/body/p[2]',
    href: 'ch1.xhtml',
    percentage: 0.05,
    spineIndex: 0,
    pageIndex: 1,
    pageCount: 20,
  };
  let onLocationCallback:
    | ((
        location: ReaderLocation,
        origin: ReaderLocationOrigin,
        returnTarget?: ReaderLinkReturnTarget,
      ) => void)
    | null = null;
  let onTapCallback: ((zone: ReaderTapZone) => void) | null = null;
  let onSelectionCallback: ((selection: ReaderSelection | null) => void) | null = null;
  let onKeyboardCallback: ((event: KeyboardEvent) => void) | null = null;

  const sessionInstance = {
    open: vi.fn(
      async (
        _target: HTMLElement,
        _cfi: string | null,
        _xpath: string | null,
        _percentage: number | null,
        _appearance: unknown,
        onLocation: typeof onLocationCallback,
        onTap: (zone: ReaderTapZone) => void,
        onSelection?: (selection: ReaderSelection | null) => void,
        onKeyboard?: (event: KeyboardEvent) => void,
      ) => {
        onLocationCallback = onLocation;
        onTapCallback = onTap;
        onSelectionCallback = onSelection ?? null;
        onKeyboardCallback = onKeyboard ?? null;
        onLocation?.(currentLocation, 'restore');
        return false;
      },
    ),
    tableOfContents: vi.fn(() => toc),
    spineHrefs: vi.fn(() => ['ch1.xhtml']),
    readingDirection: vi.fn(() => 'ltr' as const),
    updateHighlights: vi.fn(),
    applyAppearance: vi.fn(),
    clearTextSelection: vi.fn(),
    next: vi.fn(async () => {
      currentLocation = {
        ...currentLocation,
        cfi: `epubcfi(/6/2!/4/2:${currentLocation.pageIndex + 2})`,
        pageIndex: currentLocation.pageIndex + 1,
        percentage: (currentLocation.pageIndex + 1) / currentLocation.pageCount,
      };
      onLocationCallback?.(currentLocation, 'page');
    }),
    previous: vi.fn(async () => {}),
    jumpToPercentage: vi.fn(async (percentage: number) => {
      const prev = currentLocation;
      const nextIndex = Math.min(
        currentLocation.pageCount - 1,
        Math.floor(percentage * currentLocation.pageCount),
      );
      currentLocation = {
        ...currentLocation,
        cfi: `epubcfi(/6/2!/4/2:${nextIndex + 1})`,
        pageIndex: nextIndex,
        percentage,
      };
      onLocationCallback?.(currentLocation, 'jump', { cfi: prev.cfi, href: prev.href });
      return true;
    }),
    jumpToPage: vi.fn(async (pageNumber: number) => {
      const prev = currentLocation;
      const nextIndex = pageNumber - 1;
      currentLocation = {
        ...currentLocation,
        cfi: `epubcfi(/6/2!/4/2:${pageNumber})`,
        pageIndex: nextIndex,
        percentage: nextIndex / currentLocation.pageCount,
      };
      onLocationCallback?.(currentLocation, 'jump', { cfi: prev.cfi, href: prev.href });
      return true;
    }),
    displayCfi: vi.fn(async (cfi: string, origin: 'jump' | 'return' | 'search' = 'jump') => {
      const prev = currentLocation;
      const pageNumber = Number(cfi.match(/:(\d+)\)$/)?.[1] ?? 1);
      currentLocation = {
        ...currentLocation,
        cfi,
        pageIndex: pageNumber - 1,
        percentage: (pageNumber - 1) / currentLocation.pageCount,
      };
      if (origin === 'jump') {
        onLocationCallback?.(currentLocation, 'jump', { cfi: prev.cfi, href: prev.href });
      } else {
        onLocationCallback?.(currentLocation, origin);
      }
      return true;
    }),
    display: vi.fn(async () => {}),
    destroy: vi.fn(),
  };

  return {
    preferences,
    sessionInstance,
    getCurrentLocation() {
      return currentLocation;
    },
    setCurrentLocation(next: ReaderLocation) {
      currentLocation = next;
    },
    emitLocation(
      location: ReaderLocation,
      origin: ReaderLocationOrigin,
      returnTarget?: ReaderLinkReturnTarget,
    ) {
      currentLocation = location;
      onLocationCallback?.(location, origin, returnTarget);
    },
    setToc(next: TocItem[]) {
      toc = next;
    },
    emitSelection(selection: ReaderSelection | null) {
      onSelectionCallback?.(selection);
    },
    emitTap(zone: ReaderTapZone) {
      onTapCallback?.(zone);
    },
    emitKeydown(event: KeyboardEvent) {
      onKeyboardCallback?.(event);
    },
    reset() {
      preferences.clear();
      toc = [{ label: 'Chapter One', href: 'ch1.xhtml', children: [] }];
      currentLocation = {
        cfi: 'epubcfi(/6/2!/4/2:2)',
        xpath: '//body/DocFragment[1]/body/p[2]',
        href: 'ch1.xhtml',
        percentage: 0.05,
        spineIndex: 0,
        pageIndex: 1,
        pageCount: 20,
      };
      onLocationCallback = null;
      onTapCallback = null;
      onSelectionCallback = null;
      onKeyboardCallback = null;
    },
  };
});

vi.mock('../database/database', () => ({
  getPreferences: vi.fn(async (keys: string[]) => {
    const result = new Map<string, string>();
    for (const key of keys) {
      const value = mockState.preferences.get(key);
      if (value !== undefined) result.set(key, value);
    }
    return result;
  }),
  setPreferences: vi.fn(async (entries: Map<string, string>) => {
    for (const [key, value] of entries) mockState.preferences.set(key, value);
  }),
}));

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: vi.fn(function MockReaderSession() {
      return mockState.sessionInstance;
    }),
  };
});

import Reader from './Reader.svelte';

const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Reader.svelte scrubbing, page jumps, empty TOC controls, and one-tap return', () => {
  let host: HTMLDivElement;
  let component: Record<string, unknown> | null = null;
  let onBackMock = vi.fn<() => void>();
  let onRelocatedMock = vi.fn<(location: ReaderLocation) => void>();

  beforeEach(() => {
    vi.clearAllMocks();
    mockState.reset();
    onBackMock = vi.fn<() => void>();
    onRelocatedMock = vi.fn<(location: ReaderLocation) => void>();
    Element.prototype.animate = vi.fn(() => {
      const animation = {
        finished: Promise.resolve(),
        cancel: vi.fn(),
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
      };
      queueMicrotask(() => animation.onfinish?.(new Event('finish') as AnimationPlaybackEvent));
      return animation as unknown as Animation;
    });
    host = document.createElement('div');
    document.body.append(host);
  });

  afterEach(() => {
    if (component) {
      unmount(component);
      component = null;
    }
    host.remove();
  });

  async function mountReader(bookId = 'book-1'): Promise<void> {
    component = mount(Reader, {
      target: host,
      props: {
        bookUrl: 'blob:book',
        bookId,
        title: 'Novel',
        onBack: onBackMock,
        onRelocated: onRelocatedMock,
      },
    });
    await flushAsync();
  }

  function showControls(): void {
    flushSync(() => {
      host
        .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
        .click();
    });
  }

  it('keeps .reader-progress non-interactive while hidden, scrubs when open, and restores previous CFI in one tap', async () => {
    await mountReader('book-1');

    expect(host.querySelector('.reader-progress')?.getAttribute('role')).toBe('progressbar');
    expect(host.querySelector('[aria-label="Scrub book reading progress"]')).toBeNull();

    showControls();
    const pageIndicator = host.querySelector<HTMLButtonElement>('[aria-controls="reader-jump"]')!;
    expect(pageIndicator.textContent).toContain('Page 2 of 20 · 5%');

    const scrubber = host.querySelector<HTMLInputElement>(
      '[aria-label="Scrub book reading progress"]',
    )!;
    scrubber.value = '60';
    flushSync(() => {
      scrubber.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushAsync();

    expect(mockState.sessionInstance.jumpToPercentage).toHaveBeenCalledWith(0.6);
    expect(pageIndicator.textContent).toContain('Page 13 of 20 · 60%');
    expect(onRelocatedMock).not.toHaveBeenCalled();

    const savedHistory = JSON.parse(mockState.preferences.get('readerHistory:book-1') ?? '[]');
    expect(savedHistory.map((item: { cfi: string }) => item.cfi)).toEqual([
      'epubcfi(/6/2!/4/2:13)',
      'epubcfi(/6/2!/4/2:2)',
    ]);

    const returnBtn = host.querySelector<HTMLButtonElement>(
      '[aria-label="Return to previous reading location"]',
    )!;
    expect(
      returnBtn
        .closest('.reader-bottom-overlays')
        ?.classList.contains('reader-bottom-overlays-with-controls'),
    ).toBe(true);
    flushSync(() => returnBtn.click());
    await flushAsync();

    expect(mockState.sessionInstance.displayCfi).toHaveBeenCalledWith(
      'epubcfi(/6/2!/4/2:2)',
      'return',
    );
    expect(host.querySelector('[aria-label="Return to previous reading location"]')).toBeNull();
  });

  it('validates and jumps to pages and percentages from both #reader-jump and empty TOC', async () => {
    await mountReader('book-2');
    showControls();

    const pageIndicator = host.querySelector<HTMLButtonElement>('[aria-controls="reader-jump"]')!;
    flushSync(() => pageIndicator.click());

    const jumpDialog = host.querySelector<HTMLElement>('#reader-jump')!;
    const backdrop = jumpDialog.parentElement;
    expect(backdrop?.tagName).toBe('DIV');
    expect(backdrop?.getAttribute('role')).toBe('presentation');
    expect(backdrop?.hasAttribute('aria-hidden')).toBe(false);
    expect(host.querySelector<HTMLElement>('.reader-viewport')?.inert).toBe(true);

    (document.activeElement as HTMLElement | null)?.blur();
    const externalTab = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    mockState.emitKeydown(externalTab);
    expect(externalTab.defaultPrevented).toBe(true);
    expect(jumpDialog.contains(document.activeElement)).toBe(true);

    const pageInput = jumpDialog.querySelector<HTMLInputElement>('#reader-jump-page-input')!;
    pageInput.value = '99';
    flushSync(() => {
      pageInput.dispatchEvent(new Event('input', { bubbles: true }));
      pageInput
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(jumpDialog.textContent).toContain('Enter a page between 1 and 20.');

    pageInput.value = '15';
    flushSync(() => {
      pageInput.dispatchEvent(new Event('input', { bubbles: true }));
      pageInput
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushAsync();
    expect(mockState.sessionInstance.jumpToPage).toHaveBeenCalledWith(15);
    expect(host.querySelector('#reader-jump')).toBeNull();

    flushSync(() => pageIndicator.click());
    const percentInput = host.querySelector<HTMLInputElement>('#reader-jump-percent-input')!;
    percentInput.value = '40';
    flushSync(() => {
      percentInput.dispatchEvent(new Event('input', { bubbles: true }));
      percentInput
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushAsync();
    expect(mockState.sessionInstance.jumpToPercentage).toHaveBeenCalledWith(0.4);

    unmount(component!);
    component = null;
    mockState.reset();
    mockState.setToc([]);
    await mountReader('book-empty-toc');
    showControls();
    flushSync(() => {
      host.querySelector<HTMLButtonElement>('[aria-controls="reader-contents"]')!.click();
    });

    const emptyTocPageInput = host.querySelector<HTMLInputElement>('#reader-empty-toc-page-input')!;
    emptyTocPageInput.value = '9';
    flushSync(() => {
      emptyTocPageInput.dispatchEvent(new Event('input', { bubbles: true }));
      emptyTocPageInput
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushAsync();
    expect(mockState.sessionInstance.jumpToPage).toHaveBeenCalledWith(9);
    expect(host.querySelector('[aria-label="Return to previous reading location"]')).not.toBeNull();
  });

  it('guards jump UI completion across overlapping keyboard scrubs/page jumps, panel dismissal/reopening, and Back navigation', async () => {
    await mountReader('book-races');
    showControls();

    const pageIndicator = host.querySelector<HTMLButtonElement>('[aria-controls="reader-jump"]')!;
    flushSync(() => pageIndicator.click());

    // 1. Overlapping keyboard scrub jumps in #reader-jump: stale failure cannot surface error or close panel.
    const firstScrub = createDeferred<boolean>();
    const secondScrub = createDeferred<boolean>();
    mockState.sessionInstance.jumpToPercentage
      .mockImplementationOnce(() => firstScrub.promise)
      .mockImplementationOnce(async (pct: number) => {
        const ok = await secondScrub.promise;
        if (ok) {
          mockState.emitLocation(
            {
              ...mockState.getCurrentLocation(),
              cfi: 'epubcfi(/6/2!/4/2:14)',
              pageIndex: 13,
              percentage: pct,
            },
            'jump',
            { cfi: 'epubcfi(/6/2!/4/2:2)', href: 'ch1.xhtml' },
          );
        }
        return ok;
      });

    const jumpScrubber = host.querySelector<HTMLInputElement>('#reader-jump-scrub')!;
    jumpScrubber.value = '40';
    flushSync(() => {
      jumpScrubber.dispatchEvent(new Event('input', { bubbles: true }));
    });
    jumpScrubber.value = '65';
    flushSync(() => {
      jumpScrubber.dispatchEvent(new Event('input', { bubbles: true }));
    });

    firstScrub.resolve(false);
    await flushAsync();
    expect(host.querySelector('#reader-jump')).not.toBeNull();
    expect(host.querySelector('#reader-jump [role="alert"]')).toBeNull();

    secondScrub.resolve(true);
    await flushAsync();
    expect(host.querySelector('#reader-jump')).toBeNull();
    expect(onRelocatedMock).not.toHaveBeenCalled();
    flushSync(() => {
      host
        .querySelector<HTMLButtonElement>(
          '[aria-label="Stay at this page and save reading position"]',
        )!
        .click();
    });
    expect(onRelocatedMock.mock.calls.at(-1)?.[0].cfi).toBe('epubcfi(/6/2!/4/2:14)');

    // 2. Pending page jump superseded by newer validation error: stale completion cannot clear error or close #reader-jump.
    flushSync(() => {
      host.querySelector<HTMLButtonElement>('[aria-controls="reader-jump"]')!.click();
    });
    const stalePageJump = createDeferred<boolean>();
    mockState.sessionInstance.jumpToPage.mockImplementationOnce(() => stalePageJump.promise);

    const pageInput = host.querySelector<HTMLInputElement>('#reader-jump-page-input')!;
    pageInput.value = '10';
    flushSync(() => {
      pageInput.dispatchEvent(new Event('input', { bubbles: true }));
      pageInput
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    pageInput.value = '99';
    flushSync(() => {
      pageInput.dispatchEvent(new Event('input', { bubbles: true }));
      pageInput
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(host.querySelector('#reader-jump')?.textContent).toContain(
      'Enter a page between 1 and 20.',
    );

    stalePageJump.resolve(true);
    await flushAsync();
    expect(host.querySelector('#reader-jump')).not.toBeNull();
    expect(host.querySelector('#reader-jump')?.textContent).toContain(
      'Enter a page between 1 and 20.',
    );

    // 3. Dismissing and reopening #reader-jump while a jump is pending prevents stale result from closing the reopened panel.
    const reopenedStaleJump = createDeferred<boolean>();
    mockState.sessionInstance.jumpToPage.mockImplementationOnce(() => reopenedStaleJump.promise);
    pageInput.value = '8';
    flushSync(() => {
      pageInput.dispatchEvent(new Event('input', { bubbles: true }));
      pageInput
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    // Dismiss via Escape, then reopen #reader-jump before the pending jump finishes.
    flushSync(() => {
      mockState.emitKeydown(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    await flushAsync();
    expect(host.querySelector('#reader-jump')).toBeNull();
    flushSync(() => {
      host.querySelector<HTMLButtonElement>('[aria-controls="reader-jump"]')!.click();
    });
    expect(host.querySelector('#reader-jump')).not.toBeNull();

    reopenedStaleJump.resolve(true);
    await flushAsync();
    expect(host.querySelector('#reader-jump')).not.toBeNull();

    // 4. Dismissing chrome while a bottom-bar scrub is pending prevents stale completion from restoring chrome.
    flushSync(() => {
      mockState.emitKeydown(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    await flushAsync();
    const pendingChromeScrub = createDeferred<boolean>();
    mockState.sessionInstance.jumpToPercentage.mockImplementationOnce(
      () => pendingChromeScrub.promise,
    );
    const bottomScrubber = host.querySelector<HTMLInputElement>(
      '[aria-label="Scrub book reading progress"]',
    )!;
    bottomScrubber.value = '80';
    flushSync(() => {
      bottomScrubber.dispatchEvent(new Event('input', { bubbles: true }));
    });
    // Hide controls via center tap zone while scrub is still pending.
    flushSync(() => {
      mockState.emitTap('center');
    });
    await flushAsync();
    expect(host.querySelector('[data-controls]')).toBeNull();

    pendingChromeScrub.resolve(true);
    await flushAsync();
    expect(host.querySelector('[data-controls]')).toBeNull();
  });

  it('turns pages on swipe/tap actions unless a dialog panel is open or text is selected on reveal strips', async () => {
    await mountReader('book-swipe');

    mockState.emitTap('next');
    await flushAsync();
    expect(mockState.sessionInstance.next).toHaveBeenCalledOnce();

    flushSync(() => {
      mockState.emitSelection({ cfi: 'epubcfi(/6/2!/4/2/1:0,/1:0,/1:5)', text: 'Words' });
    });
    const topReveal = host.querySelector<HTMLButtonElement>('.reader-top-reveal')!;
    topReveal.dispatchEvent(
      Object.assign(new Event('touchstart', { bubbles: true }), {
        touches: [{ identifier: 1, clientX: 280, clientY: 16 }],
      }),
    );
    topReveal.dispatchEvent(
      Object.assign(new Event('touchend', { bubbles: true }), {
        touches: [],
        changedTouches: [{ identifier: 1, clientX: 100, clientY: 18 }],
      }),
    );
    await flushAsync();
    expect(mockState.sessionInstance.next).toHaveBeenCalledOnce();

    flushSync(() => {
      mockState.emitSelection(null);
      mockState.emitTap('center');
    });
    flushSync(() => {
      host.querySelector<HTMLButtonElement>('[aria-controls="reader-jump"]')!.click();
    });
    mockState.emitTap('next');
    await flushAsync();
    expect(mockState.sessionInstance.next).toHaveBeenCalledOnce();
  });

  it('keeps page-form and scrubber jumps gated on landing and auto-commits on the first page turn', async () => {
    await mountReader('book-jump-turn');
    onRelocatedMock.mockClear();

    flushSync(() => {
      mockState.emitTap('center');
    });
    flushSync(() => {
      host.querySelector<HTMLButtonElement>('[aria-controls="reader-jump"]')!.click();
    });

    mockState.sessionInstance.jumpToPage.mockImplementationOnce(async (pageIndex: number) => {
      mockState.emitLocation(
        {
          ...mockState.getCurrentLocation(),
          cfi: `epubcfi(/6/2!/4/2:${pageIndex})`,
          pageIndex,
          percentage: pageIndex / 20,
        },
        'jump',
        { cfi: 'epubcfi(/6/2!/4/2:2)', href: 'ch1.xhtml' },
      );
      return true;
    });

    const pageInput = host.querySelector<HTMLInputElement>('#reader-jump-page-input')!;
    pageInput.value = '9';
    flushSync(() => {
      pageInput.dispatchEvent(new Event('input', { bubbles: true }));
      pageInput
        .closest('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushAsync();

    expect(onRelocatedMock).not.toHaveBeenCalled();
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();

    flushSync(() => {
      mockState.emitLocation(
        {
          ...mockState.getCurrentLocation(),
          cfi: 'epubcfi(/6/2!/4/2:9)',
          pageIndex: 9,
          percentage: 9 / 20,
        },
        'page',
      );
    });
    await flushAsync();

    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect(onRelocatedMock.mock.calls.at(-1)?.[0].cfi).toBe('epubcfi(/6/2!/4/2:9)');
  });
});
