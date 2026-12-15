// @vitest-environment jsdom

import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DatabaseModule from '../database/database';
import { setLocalePreference } from '../i18n/index.svelte';
import { zhHant } from '../i18n/zh-Hant';
import type * as SessionModule from '../reader/session';
import {
  ReaderMessageError,
  type ReaderLocation,
  type ReaderLocationOrigin,
  type ReaderSelection,
  type TocItem,
} from '../reader/session';

const mocks = vi.hoisted(() => {
  const openImpl = vi.fn<() => Promise<boolean>>(() => Promise.resolve(false));
  const nextImpl = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const displayImpl = vi.fn<(target?: string) => Promise<void>>(() => Promise.resolve());
  const stepSearchImpl = vi.fn(() =>
    Promise.resolve({
      match: null,
      wrapped: false,
      chapterMatchIndex: -1,
      chapterMatchCount: 0,
      scannedChapters: 0,
      totalChapters: 0,
    }),
  );
  const streamSearchImpl = vi.fn(() =>
    Promise.resolve({
      results: [],
      scannedChapters: 0,
      totalChapters: 0,
      truncated: false,
      limit: 1000,
    }),
  );
  const getPreferencesMock = vi.fn<(keys: string[]) => Promise<Map<string, string>>>(() =>
    Promise.resolve(new Map()),
  );
  const setPreferencesMock = vi.fn<(entries: ReadonlyMap<string, string>) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const tableOfContentsMock = vi.fn<() => TocItem[]>(() => [
    { label: '第一章', href: 'ch1.xhtml', children: [] },
  ]);

  class MockReaderSession {
    open = vi.fn(
      async (
        _container: HTMLElement,
        _initialCfi: string | null,
        _initialXPath: string | null,
        _initialPercentage: number | null,
        _appearance: unknown,
        onRelocated: (location: ReaderLocation, origin: ReaderLocationOrigin) => void,
      ) => {
        const result = await openImpl();
        onRelocated(
          {
            cfi: 'epubcfi(/6/2!/4/2/1:0)',
            xpath: '/html/body/p[1]',
            percentage: 0.1,
            pageIndex: 1,
            pageCount: 10,
            chapterLabel: '第一章',
            href: 'ch1.xhtml',
            spineIndex: 0,
          },
          'restore',
        );
        return result;
      },
    );
    destroy = vi.fn();
    next = () => nextImpl();
    previous = vi.fn(() => Promise.resolve());
    display = (target?: string) => displayImpl(target);
    displayCfi = vi.fn(() => Promise.resolve(true));
    displayServerLocation = vi.fn(() => Promise.resolve(true));
    displayServerPercentage = vi.fn(() => Promise.resolve(true));
    hasPendingUserNavigation = vi.fn(() => false);
    applyAppearance = vi.fn();
    updateHighlights = vi.fn();
    clearTextSelection = vi.fn();
    getVisiblePassages = vi.fn<() => ReaderSelection[]>(() => []);
    tableOfContents = tableOfContentsMock;
    search = vi.fn(() => Promise.resolve([]));
    stepSearch = () => stepSearchImpl();
    streamSearch = () => streamSearchImpl();
    setSearchHighlight = vi.fn();
  }

  return {
    MockReaderSession,
    openImpl,
    nextImpl,
    displayImpl,
    stepSearchImpl,
    streamSearchImpl,
    getPreferencesMock,
    setPreferencesMock,
  };
});

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<typeof SessionModule>();
  return {
    ...actual,
    ReaderSession: mocks.MockReaderSession,
  };
});

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    getPreferences: mocks.getPreferencesMock,
    setPreferences: mocks.setPreferencesMock,
  };
});

import Reader from './Reader.svelte';

if (typeof Element.prototype.animate !== 'function') {
  Element.prototype.animate = function animateStub() {
    let finishHandler: ((event: AnimationPlaybackEvent) => void) | null = null;
    const animation = {
      currentTime: 0,
      cancel() {},
      finish() {
        finishHandler?.(new Event('finish') as AnimationPlaybackEvent);
      },
      get onfinish() {
        return finishHandler;
      },
      set onfinish(handler: ((event: AnimationPlaybackEvent) => void) | null) {
        finishHandler = handler;
        if (handler) {
          queueMicrotask(() => handler(new Event('finish') as AnimationPlaybackEvent));
        }
      },
    };
    return animation as unknown as Animation;
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await tick();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  await tick();
}

describe('Reader localized error handling in zh-Hant', () => {
  let host: HTMLDivElement;
  let component: Record<string, unknown> | null = null;

  beforeEach(async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    mocks.openImpl.mockReset().mockResolvedValue(false);
    mocks.nextImpl.mockReset().mockResolvedValue(undefined);
    mocks.displayImpl.mockReset().mockResolvedValue(undefined);
    mocks.stepSearchImpl.mockReset().mockResolvedValue({
      match: null,
      wrapped: false,
      chapterMatchIndex: -1,
      chapterMatchCount: 0,
      scannedChapters: 0,
      totalChapters: 0,
    });
    mocks.streamSearchImpl.mockReset().mockResolvedValue({
      results: [],
      scannedChapters: 0,
      totalChapters: 0,
      truncated: false,
      limit: 1000,
    });
    await setLocalePreference('zh-Hant');
  });

  afterEach(async () => {
    if (component) {
      unmount(component);
      component = null;
    }
    host.remove();
    await setLocalePreference('en');
  });

  it('renders localized zh-Hant messages for timeout and XML errors without raw English', async () => {
    mocks.openImpl
      .mockRejectedValueOnce(
        new ReaderMessageError(
          { key: 'reader.error.epubOpenTimedOut' },
          'Opening this EPUB timed out.',
        ),
      )
      .mockRejectedValueOnce(
        new ReaderMessageError(
          { key: 'reader.error.epubXmlParseFailed' },
          'EPUB document contains XML parser error.',
        ),
      );

    component = mount(Reader, {
      target: host,
      props: {
        bookId: '1',
        title: '測試書籍',
        bookUrl: 'blob:https://turnleaf.local/test-1.epub',
        defaultMode: 'light',
        initialCfi: null,
        initialXPath: null,
        initialPercentage: null,
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onRetryDownload: vi.fn(async () => {}),
      },
    });
    flushSync();
    await settle();

    const alertDialog = host.querySelector('[role="alertdialog"]');
    expect(alertDialog).not.toBeNull();
    expect(alertDialog?.textContent).toContain(zhHant['reader.error.epubOpenTimedOut']);
    expect(alertDialog?.textContent).not.toContain('Opening this EPUB timed out.');

    const retryButton = Array.from(alertDialog!.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes(zhHant['reader.error.retryDownload']!),
    );
    expect(retryButton).toBeTruthy();
    retryButton!.click();
    await settle();

    const updatedAlertDialog = host.querySelector('[role="alertdialog"]');
    expect(updatedAlertDialog?.textContent).toContain(zhHant['reader.error.epubXmlParseFailed']);
    expect(updatedAlertDialog?.textContent).not.toContain(
      'EPUB document contains XML parser error.',
    );
  });

  it('suppresses raw English errors in TOC, search, page turn, and sync catches in zh-Hant', async () => {
    const onSyncLatest = vi.fn(async () => {
      throw new Error('Raw network sync failure');
    });

    component = mount(Reader, {
      target: host,
      props: {
        bookId: '2',
        title: '測試書籍',
        bookUrl: 'blob:https://turnleaf.local/test-2.epub',
        defaultMode: 'light',
        initialCfi: null,
        initialXPath: null,
        initialPercentage: null,
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onSyncLatest,
      },
    });
    flushSync();
    await settle();

    // 1. Page turn error
    mocks.nextImpl.mockRejectedValueOnce(new Error('Raw turn failure'));
    const nextButton = host.querySelector<HTMLButtonElement>(
      `button[aria-label="${zhHant['reader.nextPage']}"]`,
    );
    expect(nextButton).not.toBeNull();
    nextButton!.click();
    await settle();

    let alertDialog = host.querySelector('[role="alertdialog"]');
    expect(alertDialog?.textContent).toContain(zhHant['reader.error.pageDisplayFailed']);
    expect(alertDialog?.textContent).not.toContain('Raw turn failure');

    // Dismiss alert
    const dismissButton = Array.from(alertDialog!.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes(zhHant['common.dismiss']!),
    );
    dismissButton!.click();
    await settle();

    // Reveal reader toolbar controls
    const showControlsBtn = host.querySelector<HTMLButtonElement>(
      `button[aria-label="${zhHant['reader.showControls']}"]`,
    );
    showControlsBtn?.click();
    await settle();

    // 2. TOC display error
    mocks.displayImpl.mockRejectedValueOnce(new Error('Raw TOC failure'));
    const tocButton = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes(zhHant['reader.toolbar.contents']!),
    );
    expect(tocButton).toBeTruthy();
    tocButton!.click();
    await settle();

    const tocRow = host.querySelector<HTMLButtonElement>('[data-toc-index="0"]');
    expect(tocRow).not.toBeNull();
    tocRow!.click();
    await settle();

    alertDialog = host.querySelector('[role="alertdialog"]');
    expect(alertDialog?.textContent).toContain(zhHant['reader.error.pageDisplayFailed']);
    expect(alertDialog?.textContent).not.toContain('Raw TOC failure');
    Array.from(alertDialog!.querySelectorAll('button'))
      .find((btn) => btn.textContent?.includes(zhHant['common.dismiss']!))!
      .click();
    await settle();

    // Close TOC panel
    const closeToc = host.querySelector<HTMLButtonElement>(
      `button[aria-label="${zhHant['reader.toc.closeAriaLabel']}"]`,
    );
    closeToc?.click();
    await settle();

    // 3. Search error
    mocks.streamSearchImpl.mockRejectedValueOnce(new Error('Raw search failure'));
    const searchButton = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes(zhHant['reader.toolbar.search']!),
    );
    expect(searchButton).toBeTruthy();
    searchButton!.click();
    await settle();

    const searchInput = host.querySelector<HTMLInputElement>('input[type="search"]');
    expect(searchInput).not.toBeNull();
    searchInput!.value = '測試';
    searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    const searchForm = searchInput!.closest('form');
    searchForm!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();

    expect(host.textContent).toContain(zhHant['reader.search.failed']);
    expect(host.textContent).not.toContain('Raw search failure');

    // Close search panel
    const closeSearch = host.querySelector<HTMLButtonElement>(
      `button[aria-label="${zhHant['reader.search.closeAriaLabel']}"]`,
    );
    closeSearch?.click();
    await settle();

    // 4. Sync latest error
    const syncButton = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes(zhHant['reader.toolbar.sync']!),
    );
    expect(syncButton).toBeTruthy();
    syncButton!.click();
    await settle();

    const syncBanner = host.querySelector('[data-reader-sync-banner], .reader-sync-banner');
    expect(host.textContent).toContain(zhHant['reader.sync.failed']);
    expect(host.textContent).not.toContain('Raw network sync failure');
    if (syncBanner) {
      expect(syncBanner.textContent).toContain(zhHant['reader.sync.failed']);
    }
  });
});
