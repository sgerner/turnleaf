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
      '[aria-label^="Return to previous reading location"]',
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
    expect(host.querySelector('[aria-label^="Return to previous reading location"]')).toBeNull();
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
    expect(mockState.sessionInstance.jumpToPage).toHaveBeenCalledWith(15, { retryOnResize: true });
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
    expect(mockState.sessionInstance.jumpToPercentage).toHaveBeenCalledWith(0.4, {
      retryOnResize: true,
    });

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
    expect(mockState.sessionInstance.jumpToPage).toHaveBeenCalledWith(9, { retryOnResize: true });
    expect(
      host.querySelector('[aria-label^="Return to previous reading location"]'),
    ).not.toBeNull();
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
    expect(host.querySelector('#reader-jump')).not.toBeNull();
    const enterConfirm = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    flushSync(() => {
      jumpScrubber.dispatchEvent(enterConfirm);
    });
    expect(enterConfirm.defaultPrevented).toBe(true);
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

  it('keeps page-form and scrubber jumps gated with Back to visible until the reader turns three pages', async () => {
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

    const turnTo = async (pageIndex: number) => {
      flushSync(() => {
        mockState.emitLocation(
          {
            ...mockState.getCurrentLocation(),
            cfi: `epubcfi(/6/2!/4/2:${pageIndex})`,
            pageIndex,
            percentage: pageIndex / 20,
          },
          'page',
        );
      });
      await flushAsync();
    };

    // Browsing a couple of pages at the destination keeps "Back to" and the synced position.
    await turnTo(10);
    await turnTo(11);
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).not.toBeNull();
    expect(onRelocatedMock).not.toHaveBeenCalled();

    // Reading on commits the new spot and retires the chip.
    await turnTo(12);
    expect(host.querySelector('[aria-label="Reading excursion controls"]')).toBeNull();
    expect(onRelocatedMock.mock.calls.at(-1)?.[0].cfi).toBe('epubcfi(/6/2!/4/2:12)');
  });

  it('keeps #reader-jump and empty #reader-contents open across keyboard scrubber keys and confirms on Enter, Go to %, Escape, or pointer release', async () => {
    const stepScrubberByKey = async (scrubber: HTMLInputElement, key: string): Promise<number> => {
      expect(document.activeElement).toBe(scrubber);
      const keydown = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      });
      flushSync(() => {
        scrubber.dispatchEvent(keydown);
      });
      expect(keydown.defaultPrevented).toBe(false);

      const current = Number(scrubber.value);
      const rtl = scrubber.dir === 'rtl';
      let next = current;
      if (key === 'ArrowRight') next = current + (rtl ? -1 : 1);
      else if (key === 'ArrowLeft') next = current + (rtl ? 1 : -1);
      else if (key === 'ArrowUp') next = current + 1;
      else if (key === 'ArrowDown') next = current - 1;
      else if (key === 'PageUp') next = current + 10;
      else if (key === 'PageDown') next = current - 10;
      else if (key === 'Home') next = 0;
      else if (key === 'End') next = 100;
      next = Math.max(0, Math.min(100, next));

      scrubber.value = String(next);
      flushSync(() => {
        scrubber.dispatchEvent(new Event('input', { bubbles: true }));
        scrubber.dispatchEvent(new Event('change', { bubbles: true }));
        scrubber.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
      });
      await flushAsync();
      return next;
    };

    const installQuantizedPercentageJump = () => {
      mockState.sessionInstance.jumpToPercentage.mockImplementation(async (percentage: number) => {
        const prev = mockState.getCurrentLocation();
        const nextIndex = Math.min(prev.pageCount - 1, Math.floor(percentage * prev.pageCount));
        const nextLocation: ReaderLocation = {
          ...prev,
          cfi: `epubcfi(/6/2!/4/2:${nextIndex + 1})`,
          pageIndex: nextIndex,
          percentage: nextIndex / prev.pageCount,
        };
        mockState.emitLocation(nextLocation, 'jump', { cfi: prev.cfi, href: prev.href });
        return true;
      });
    };

    const verifyDialogScrubberWorkflow = async (options: {
      bookId: string;
      emptyToc: boolean;
      dialogSelector: string;
      openerSelector: string;
      scrubberSelector: string;
      percentInputSelector: string;
    }) => {
      mockState.reset();
      if (options.emptyToc) mockState.setToc([]);
      installQuantizedPercentageJump();
      await mountReader(options.bookId);
      showControls();

      const openDialog = () => {
        const opener = host.querySelector<HTMLButtonElement>(options.openerSelector)!;
        flushSync(() => {
          opener.focus();
          opener.click();
        });
        return opener;
      };

      // 1. Stationary pointer press focuses scrubber without committing or closing dialog;
      //    all 8 keyboard keys keep dialog open, preserve 1% preview on multi-percent pages,
      //    clear preview on blur, and confirm on unmodified Enter without duplicate returnStack CFIs.
      let opener = openDialog();
      await flushAsync();
      let scrubber = host.querySelector<HTMLInputElement>(options.scrubberSelector)!;
      scrubber.focus();

      mockState.sessionInstance.jumpToPercentage.mockClear();
      flushSync(() => {
        scrubber.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        scrubber.dispatchEvent(new Event('pointerup', { bubbles: true }));
      });
      await flushAsync();
      expect(mockState.sessionInstance.jumpToPercentage).not.toHaveBeenCalled();
      expect(host.querySelector(options.dialogSelector)).not.toBeNull();
      expect(document.activeElement).toBe(scrubber);

      // 1% steps stay on page 2 (location.percentage === 0.05) without snapping back to 5%.
      expect(await stepScrubberByKey(scrubber, 'ArrowRight')).toBe(6);
      expect(scrubber.value).toBe('6');
      expect(scrubber.getAttribute('aria-valuenow')).toBe('6');
      expect(await stepScrubberByKey(scrubber, 'ArrowRight')).toBe(7);
      expect(scrubber.value).toBe('7');
      expect(await stepScrubberByKey(scrubber, 'ArrowUp')).toBe(8);
      expect(scrubber.value).toBe('8');
      expect(await stepScrubberByKey(scrubber, 'ArrowLeft')).toBe(7);
      expect(scrubber.value).toBe('7');
      expect(await stepScrubberByKey(scrubber, 'ArrowDown')).toBe(6);
      expect(scrubber.value).toBe('6');
      expect(host.querySelector(options.dialogSelector)).not.toBeNull();

      // Blurring the scrubber clears scrubPreviewPercent so settled percentage (5%) displays,
      // while percentJumpDraft preserves '6'.
      const percentInput = host.querySelector<HTMLInputElement>(options.percentInputSelector)!;
      flushSync(() => {
        percentInput.focus();
        scrubber.dispatchEvent(new FocusEvent('blur'));
      });
      expect(scrubber.value).toBe('5');
      expect(percentInput.value).toBe('6');

      // Exercise PageUp, PageDown, End, and Home while keeping dialog open and focus on scrubber.
      flushSync(() => scrubber.focus());
      expect(await stepScrubberByKey(scrubber, 'PageUp')).toBe(15);
      expect(scrubber.value).toBe('15');
      expect(await stepScrubberByKey(scrubber, 'PageDown')).toBe(5);
      expect(scrubber.value).toBe('5');
      expect(await stepScrubberByKey(scrubber, 'End')).toBe(100);
      expect(scrubber.value).toBe('100');
      expect(await stepScrubberByKey(scrubber, 'Home')).toBe(0);
      expect(scrubber.value).toBe('0');
      expect(await stepScrubberByKey(scrubber, 'PageUp')).toBe(10);
      expect(scrubber.value).toBe('10');
      expect(await stepScrubberByKey(scrubber, 'PageUp')).toBe(20);
      expect(scrubber.value).toBe('20');
      expect(host.querySelector(options.dialogSelector)).not.toBeNull();
      expect(document.activeElement).toBe(scrubber);

      // Modified Enter does not close the dialog; unmodified Enter confirms and closes.
      const shiftEnter = new KeyboardEvent('keydown', {
        key: 'Enter',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      flushSync(() => scrubber.dispatchEvent(shiftEnter));
      expect(shiftEnter.defaultPrevented).toBe(false);
      expect(host.querySelector(options.dialogSelector)).not.toBeNull();

      const enterKey = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      flushSync(() => scrubber.dispatchEvent(enterKey));
      expect(enterKey.defaultPrevented).toBe(true);
      await flushAsync();
      expect(host.querySelector(options.dialogSelector)).toBeNull();
      expect(document.activeElement).toBe(opener);

      const savedStack = JSON.parse(
        mockState.preferences.get(`readerReturnStack:${options.bookId}`) ?? '[]',
      ) as Array<{ cfi: string }>;
      const stackCfis = savedStack.map((entry) => entry.cfi);
      expect(new Set(stackCfis).size).toBe(stackCfis.length);
      expect(stackCfis).not.toContain(mockState.getCurrentLocation().cfi);

      // Clear excursion stack before next subcase.
      flushSync(() => {
        host
          .querySelector<HTMLButtonElement>(
            '[aria-label="Stay at this page and save reading position"]',
          )!
          .click();
      });
      await flushAsync();

      // 2. Go to % form submission confirms keyboard-scrubbed percentage and closes dialog.
      opener = openDialog();
      await flushAsync();
      scrubber = host.querySelector<HTMLInputElement>(options.scrubberSelector)!;
      scrubber.focus();
      expect(await stepScrubberByKey(scrubber, 'PageUp')).toBe(30);
      expect(host.querySelector(options.dialogSelector)).not.toBeNull();

      const goToPercentForm = host
        .querySelector<HTMLInputElement>(options.percentInputSelector)!
        .closest('form')!;
      flushSync(() => {
        goToPercentForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      await flushAsync();
      expect(host.querySelector(options.dialogSelector)).toBeNull();
      expect(document.activeElement).toBe(opener);
      expect(mockState.getCurrentLocation().pageIndex).toBe(6);

      // 3. Escape dismisses open dialog after keyboard step and restores opener focus.
      opener = openDialog();
      await flushAsync();
      scrubber = host.querySelector<HTMLInputElement>(options.scrubberSelector)!;
      scrubber.focus();
      expect(await stepScrubberByKey(scrubber, 'ArrowRight')).toBe(31);
      expect(host.querySelector(options.dialogSelector)).not.toBeNull();

      const escapeKey = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      flushSync(() => scrubber.dispatchEvent(escapeKey));
      expect(escapeKey.defaultPrevented).toBe(true);
      await flushAsync();
      expect(host.querySelector(options.dialogSelector)).toBeNull();
      expect(document.activeElement).toBe(opener);

      // 4. Pointer drag previews during input, commits once on pointerup before change, and closes dialog.
      opener = openDialog();
      await flushAsync();
      scrubber = host.querySelector<HTMLInputElement>(options.scrubberSelector)!;
      scrubber.focus();
      mockState.sessionInstance.jumpToPercentage.mockClear();

      flushSync(() => {
        scrubber.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      });
      scrubber.value = '55';
      flushSync(() => {
        scrubber.dispatchEvent(new Event('input', { bubbles: true }));
      });
      scrubber.value = '75';
      flushSync(() => {
        scrubber.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(mockState.sessionInstance.jumpToPercentage).not.toHaveBeenCalled();
      expect(host.querySelector(options.dialogSelector)).not.toBeNull();

      flushSync(() => {
        scrubber.dispatchEvent(new Event('pointerup', { bubbles: true }));
        scrubber.dispatchEvent(new Event('input', { bubbles: true }));
        scrubber.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await flushAsync();
      expect(mockState.sessionInstance.jumpToPercentage).toHaveBeenCalledTimes(1);
      expect(mockState.sessionInstance.jumpToPercentage).toHaveBeenCalledWith(0.75);
      expect(host.querySelector(options.dialogSelector)).toBeNull();
      expect(document.activeElement).toBe(opener);

      unmount(component!);
      component = null;
    };

    await verifyDialogScrubberWorkflow({
      bookId: 'book-kbd-jump',
      emptyToc: false,
      dialogSelector: '#reader-jump',
      openerSelector: '[aria-controls="reader-jump"]',
      scrubberSelector: '#reader-jump-scrub',
      percentInputSelector: '#reader-jump-percent-input',
    });

    await verifyDialogScrubberWorkflow({
      bookId: 'book-kbd-empty-toc',
      emptyToc: true,
      dialogSelector: '#reader-contents',
      openerSelector: '[aria-controls="reader-contents"]',
      scrubberSelector: '#reader-empty-toc-scrub',
      percentInputSelector: '#reader-empty-toc-percent-input',
    });
  });
});
