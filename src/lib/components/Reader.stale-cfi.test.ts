// @vitest-environment jsdom

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { flushSync, mount, unmount } from 'svelte';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getPreferences,
  getReadingState,
  reconcileBooks,
  saveLocalProgress,
  setPreferences,
  type BookRecord,
} from '../database/database';
import { setLocalePreference } from '../i18n/index.svelte';
import { parseAnnotations, type StoredAnnotation } from '../reader/annotations';
import { parseLocationHistory, type StoredReaderLocation } from '../reader/bookmarks';
import { ReaderSession, type ReaderLocation } from '../reader/session';
import {
  buildTestEpub,
  installEpubJsdomEnvironment,
  triggerTestViewportResize,
} from '../reader/fixtures/test-epub-harness';
import Reader from './Reader.svelte';

async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for Reader.svelte condition.');
}

describe('Reader.svelte stale bookmark and highlight recovery (real epubjs + marks-pane)', () => {
  const books = new Map<string, Uint8Array>();
  let server: Server;
  let baseUrl = '';
  let restoreDom: (() => void) | null = null;
  let mountedComponents: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const key = (req.url ?? '/').replace(/^\//, '');
      const payload = books.get(key);
      if (!payload) {
        res.writeHead(404, { 'Access-Control-Allow-Origin': '*' });
        res.end('Not found');
        return;
      }
      res.writeHead(200, {
        'Access-Control-Allow-Origin': '*',
        'Content-Type': 'application/epub+zip',
        'Content-Length': String(payload.byteLength),
      });
      res.end(Buffer.from(payload));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = '';
    restoreDom = installEpubJsdomEnvironment();
  });

  afterEach(async () => {
    for (const instance of mountedComponents) {
      await unmount(instance);
    }
    mountedComponents = [];
    setLocalePreference('system');
    restoreDom?.();
    restoreDom = null;
  });

  it('persists repaired highlight CFIs to local storage and reports disappeared highlights without deleting notes', async () => {
    books.set(
      'reader-edition-v2.epub',
      buildTestEpub([
        {
          id: 'ch1',
          href: 'chapter-1.xhtml',
          title: 'Chapter One',
          body: [
            '<p data-page="0">Added foreword paragraph in revised edition.</p>',
            '<p data-page="0">Anchor quote preserved in chapter one.</p>',
          ].join('\n'),
        },
        {
          id: 'ch2',
          href: 'chapter-2.xhtml',
          title: 'Chapter Two',
          body: '<p data-page="0">Remaining text in chapter two.</p>',
        },
      ]),
    );

    const bookId = 'book-highlights-1';
    const initialAnnotations: StoredAnnotation[] = [
      {
        id: 'shifted-1',
        // Originally at /4/2 before the foreword paragraph was inserted
        cfi: 'epubcfi(/6/2!/4/2,/1:0,/1:38)',
        excerpt: 'Anchor quote preserved in chapter one.',
        note: 'Important theme note',
        createdAt: '2026-01-01T00:00:00.000Z',
        href: 'chapter-1.xhtml',
      },
      {
        id: 'deleted-2',
        cfi: 'epubcfi(/6/4!/4/6,/1:0,/1:28)',
        excerpt: 'Passage removed from chapter two.',
        note: 'User note that must never be deleted',
        createdAt: '2026-01-02T00:00:00.000Z',
        href: 'chapter-2.xhtml',
      },
    ];

    await setPreferences(
      new Map([[`readerAnnotations:${bookId}`, JSON.stringify(initialAnnotations)]]),
    );

    const host = document.createElement('div');
    document.body.appendChild(host);
    const relocated: ReaderLocation[] = [];
    const instance = mount(Reader, {
      target: host,
      props: {
        bookUrl: `${baseUrl}/reader-edition-v2.epub`,
        bookId,
        title: 'Revised Edition',
        onBack: () => {},
        onRelocated: (loc: ReaderLocation) => relocated.push(loc),
      },
    });
    mountedComponents.push(instance);

    // Wait for chapter 1 highlight to re-anchor and persist its repaired CFI
    await waitForCondition(() => {
      const rects = host.querySelectorAll('svg g.turnleaf-highlight rect');
      return rects.length > 0;
    });

    await waitForCondition(() => {
      const raw = localStorage.getItem('turnleaf_browser_database_v1') ?? '';
      return raw.includes('/4/4');
    });

    const savedPrefs = await getPreferences([`readerAnnotations:${bookId}`]);
    const persisted = parseAnnotations(savedPrefs.get(`readerAnnotations:${bookId}`) ?? null);
    expect(persisted).toHaveLength(2);
    expect(persisted[0]?.id).toBe('shifted-1');
    expect(persisted[0]?.cfi).toContain('/4/4');
    expect(persisted[0]?.note).toBe('Important theme note');
    expect(persisted[1]?.id).toBe('deleted-2');
    expect(persisted[1]?.note).toBe('User note that must never be deleted');

    // Open controls and open the Highlights & Notes dialog
    const showControlsBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Show reading controls"]',
    );
    showControlsBtn?.click();
    await waitForCondition(() =>
      Boolean(host.querySelector('button[aria-controls="reader-annotations"]')),
    );

    host.querySelector<HTMLButtonElement>('button[aria-controls="reader-annotations"]')?.click();
    await waitForCondition(() => Boolean(host.querySelector('#reader-annotations')));

    // Click the unanchored highlight ("Passage removed from chapter two.")
    const highlightButtons = [
      ...host.querySelectorAll<HTMLButtonElement>('#reader-annotations article > button'),
    ];
    const deletedButton = highlightButtons.find((btn) =>
      btn.textContent?.includes('Passage removed from chapter two.'),
    );
    expect(deletedButton).toBeDefined();
    deletedButton!.click();

    await waitForCondition(() => {
      const panelText = host.querySelector('#reader-annotations')?.textContent ?? '';
      return panelText.includes('no longer available in the current EPUB');
    });

    // Verify user's note was NOT deleted and fallback chapter-2 navigated cleanly without hanging
    const prefsAfterClick = await getPreferences([`readerAnnotations:${bookId}`]);
    const stillSaved = parseAnnotations(prefsAfterClick.get(`readerAnnotations:${bookId}`) ?? null);
    expect(stillSaved).toHaveLength(2);
    expect(stillSaved.find((a) => a.id === 'deleted-2')?.note).toBe(
      'User note that must never be deleted',
    );
    await waitForCondition(() =>
      Boolean(relocated[relocated.length - 1]?.href.includes('chapter-2.xhtml')),
    );
  });

  it('falls back to saved href and percentage when selecting stale bookmarks in Reader.svelte', async () => {
    books.set(
      'bookmarks-v2.epub',
      buildTestEpub([
        {
          id: 'ch1',
          href: 'chapter-1.xhtml',
          title: 'Chapter One',
          body: '<p data-page="0">Chapter one text.</p>',
        },
        {
          id: 'ch2',
          href: 'chapter-2.xhtml',
          title: 'Chapter Two',
          body: '<p data-page="0">Chapter two text.</p>',
        },
        {
          id: 'ch3',
          href: 'chapter-3-renamed.xhtml',
          title: 'Chapter Three',
          body: '<p data-page="0">Chapter three after file rename.</p>',
        },
      ]),
    );

    const bookId = 'book-bookmarks-1';
    const bookmarks: StoredReaderLocation[] = [
      {
        id: 'stale-href-bm',
        cfi: 'epubcfi(/6/4!/4/99/1:15)',
        href: 'chapter-2.xhtml',
        percentage: 0.4,
        label: 'Chapter Two Stale CFI',
        savedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'stale-pct-bm',
        cfi: 'epubcfi(/6/99!/4/99/1:15)',
        href: 'old-chapter-3.xhtml',
        percentage: 0.85,
        label: 'Chapter Three Renamed File',
        savedAt: '2026-01-02T00:00:00.000Z',
      },
      {
        id: 'unresolvable-bm',
        cfi: 'epubcfi(/6/99!/4/99/1:15)',
        href: 'deleted-appendix.xhtml',
        percentage: -1,
        label: 'Removed Appendix Bookmark',
        savedAt: '2026-01-03T00:00:00.000Z',
      },
    ];

    await setPreferences(new Map([[`readerBookmarks:${bookId}`, JSON.stringify(bookmarks)]]));

    const host = document.createElement('div');
    document.body.appendChild(host);
    const relocated: ReaderLocation[] = [];
    const instance = mount(Reader, {
      target: host,
      props: {
        bookUrl: `${baseUrl}/bookmarks-v2.epub`,
        bookId,
        title: 'Bookmarks Edition',
        onBack: () => {},
        onRelocated: (loc: ReaderLocation) => relocated.push(loc),
      },
    });
    mountedComponents.push(instance);

    await waitForCondition(() => Boolean(host.querySelector('iframe')));

    // Open Bookmarks panel and click the first stale bookmark -> falls back to chapter-2.xhtml via href
    host.querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')?.click();
    await waitForCondition(() =>
      Boolean(host.querySelector('button[aria-controls="reader-bookmarks"]')),
    );
    host.querySelector<HTMLButtonElement>('button[aria-controls="reader-bookmarks"]')?.click();
    await waitForCondition(() => Boolean(host.querySelector('#reader-bookmarks')));

    const firstBmButton = [
      ...host.querySelectorAll<HTMLButtonElement>('#reader-bookmarks button'),
    ].find((btn) => btn.textContent?.includes('Chapter Two Stale CFI'));
    expect(firstBmButton).toBeDefined();
    firstBmButton!.click();

    await waitForCondition(() =>
      Boolean(relocated[relocated.length - 1]?.href.includes('chapter-2.xhtml')),
    );

    // Reopen Bookmarks panel and click the second stale bookmark (both CFI and href invalid -> falls back to percentage -> chapter-3-renamed.xhtml)
    await waitForCondition(() =>
      Boolean(host.querySelector('button[aria-controls="reader-bookmarks"]')),
    );
    host.querySelector<HTMLButtonElement>('button[aria-controls="reader-bookmarks"]')?.click();
    await waitForCondition(() => Boolean(host.querySelector('#reader-bookmarks')));

    const secondBmButton = [
      ...host.querySelectorAll<HTMLButtonElement>('#reader-bookmarks button'),
    ].find((btn) => btn.textContent?.includes('Chapter Three Renamed File'));
    expect(secondBmButton).toBeDefined();
    secondBmButton!.click();

    await waitForCondition(() =>
      Boolean(relocated[relocated.length - 1]?.href.includes('chapter-3-renamed.xhtml')),
    );

    // Reopen Bookmarks panel and click the unresolvable bookmark -> shows dismissible runtime alertdialog without fatal startup screen
    await waitForCondition(() =>
      Boolean(host.querySelector('button[aria-controls="reader-bookmarks"]')),
    );
    host.querySelector<HTMLButtonElement>('button[aria-controls="reader-bookmarks"]')?.click();
    await waitForCondition(() => Boolean(host.querySelector('#reader-bookmarks')));

    const thirdBmButton = [
      ...host.querySelectorAll<HTMLButtonElement>('#reader-bookmarks button'),
    ].find((btn) => btn.textContent?.includes('Removed Appendix Bookmark'));
    expect(thirdBmButton).toBeDefined();
    thirdBmButton!.click();

    await waitForCondition(() => {
      const dialogText = host.querySelector('[role="alertdialog"]')?.textContent ?? '';
      return dialogText.includes('no longer available in the current EPUB');
    });
    const errorDialog = host.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(errorDialog).not.toBeNull();
    expect(errorDialog!.textContent).not.toContain('Unable to open book');
    const dismissButton = [...errorDialog!.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === 'Dismiss',
    );
    expect(dismissButton).toBeDefined();
    dismissButton!.click();
    await waitForCondition(() => host.querySelector('[role="alertdialog"]') === null);
    expect(host.querySelector('#reader-bookmarks')).not.toBeNull();

    // Clicking a bookmark and resizing while its display is in flight aborts cleanly
    // without misfiring fallbacks or opening an error dialog, preserving the current CFI.
    const cfiBeforeAbortedJump = relocated.at(-1)?.cfi;
    const currentfirstBm = [
      ...host.querySelectorAll<HTMLButtonElement>('#reader-bookmarks button'),
    ].find((btn) => btn.textContent?.includes('Chapter Two Stale CFI'))!;
    currentfirstBm.click();
    const viewportEl = host.querySelector<HTMLElement>('.reader-viewport')!;
    triggerTestViewportResize(viewportEl, 480, 720);
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(relocated.at(-1)?.href).toContain('chapter-3-renamed.xhtml');
    expect(relocated.at(-1)?.cfi).toBe(cfiBeforeAbortedJump);
  });

  it('localizes unanchored highlight notices, badges, and error styling in Simplified Chinese (zh-Hans)', async () => {
    setLocalePreference('zh-Hans');
    books.set(
      'reader-zh-v2.epub',
      buildTestEpub([
        {
          id: 'ch1',
          href: 'chapter-1.xhtml',
          title: '第一章',
          body: '<p data-page="0">保留的第一章正文。</p>',
        },
      ]),
    );

    const bookId = 'book-zh-403';
    const initialAnnotations: StoredAnnotation[] = [
      {
        id: 'deleted-zh-1',
        cfi: 'epubcfi(/6/2!/4/10,/1:0,/1:6)',
        excerpt: '已删除的旧版段落',
        href: 'chapter-1.xhtml',
        note: '仍然保留的中文笔记',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    await setPreferences(
      new Map([[`readerAnnotations:${bookId}`, JSON.stringify(initialAnnotations)]]),
    );

    const host = document.createElement('div');
    document.body.appendChild(host);
    const instance = mount(Reader, {
      target: host,
      props: {
        bookId,
        bookUrl: `${baseUrl}/reader-zh-v2.epub`,
        title: '中文测试书籍',
        onBack: () => {},
        onRelocated: () => {},
      },
    });
    mountedComponents.push(instance);

    await waitForCondition(() => {
      const statusText = [...host.querySelectorAll('[role="status"]')]
        .map((el) => el.textContent ?? '')
        .join(' ');
      return statusText.includes('已有 1 条保存的高亮不再匹配此 EPUB 中的文本');
    });

    const noticeBanner = [...host.querySelectorAll<HTMLElement>('[role="status"]')].find((el) =>
      el.textContent?.includes('已有 1 条保存的高亮不再匹配此 EPUB 中的文本'),
    );
    expect(noticeBanner?.querySelector('button')?.textContent?.trim()).toBe('关闭');

    host.querySelector<HTMLButtonElement>('button[aria-label="显示阅读控件"]')?.click();
    await waitForCondition(() =>
      Boolean(host.querySelector('button[aria-controls="reader-annotations"]')),
    );
    host.querySelector<HTMLButtonElement>('button[aria-controls="reader-annotations"]')?.click();
    await waitForCondition(() => Boolean(host.querySelector('#reader-annotations')));

    const panel = host.querySelector<HTMLElement>('#reader-annotations')!;
    expect(panel.textContent).toContain('此版本中已不包含该高亮文本。');

    const highlightBtn = panel.querySelector<HTMLButtonElement>('article > button')!;
    highlightBtn.click();

    await waitForCondition(() =>
      (panel.textContent ?? '').includes('当前 EPUB 中已无法找到此高亮文本'),
    );
    const statusMessage = [...panel.querySelectorAll<HTMLElement>('p[role="status"]')].find((el) =>
      el.textContent?.includes('当前 EPUB 中已无法找到此高亮文本'),
    );
    expect(statusMessage?.className).toContain('text-error-700-300');
  });

  it('keeps persisted progress, CFI, and location history unchanged when an aborted display completes late', async () => {
    books.set(
      'reader-delayed-abort.epub',
      buildTestEpub([
        {
          id: 'ch1',
          href: 'chapter-1.xhtml',
          title: 'Chapter One',
          body: '<p data-page="0">Opening chapter steady anchor text.</p>',
        },
        {
          id: 'ch2',
          href: 'chapter-2.xhtml',
          title: 'Chapter Two',
          body: '<p data-page="0">Committed chapter two progress text.</p>',
        },
        {
          id: 'ch3',
          href: 'chapter-3.xhtml',
          title: 'Chapter Three',
          body: '<p data-page="0">Late chapter three stale target text.</p>',
        },
      ]),
    );

    const bookId = 'book-delayed-abort-1';
    const bookRecord: BookRecord = {
      id: bookId,
      serverId: 'srv-1',
      libraryId: 1,
      seriesId: 10,
      volumeId: 20,
      chapterId: 30,
      title: 'Delayed Abort Book',
      author: 'Test Author',
      series: null,
      descriptionHtml: null,
      format: 'EPUB',
      pages: 30,
      pagesRead: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: '/books/delayed.epub',
      downloadStatus: 'downloaded',
      fileSize: 4096,
    };

    const bookmarks: StoredReaderLocation[] = [
      {
        id: 'epubcfi(/6/4!/4/2/1:0)|chapter-2.xhtml',
        cfi: 'epubcfi(/6/4!/4/2/1:0)',
        href: 'chapter-2.xhtml',
        percentage: 0.4,
        label: 'Chapter Two Committed',
        savedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'epubcfi(/6/6!/4/2/1:0)|chapter-3.xhtml',
        cfi: 'epubcfi(/6/6!/4/2/1:0)',
        href: 'chapter-3.xhtml',
        percentage: 0.8,
        label: 'Chapter Three Delayed',
        savedAt: '2026-01-02T00:00:00.000Z',
      },
    ];
    await reconcileBooks(bookRecord.serverId, [bookRecord]);
    await setPreferences(new Map([[`readerBookmarks:${bookId}`, JSON.stringify(bookmarks)]]));

    const sessions: ReaderSession[] = [];
    const openPromises: Array<Promise<void>> = [];
    const origOpen = ReaderSession.prototype.open;
    const openSpy = vi.spyOn(ReaderSession.prototype, 'open').mockImplementation(function (
      this: ReaderSession,
      ...args
    ) {
      sessions.push(this);
      const promise = origOpen.apply(this, args);
      openPromises.push(promise);
      return promise;
    });

    try {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const instance = mount(Reader, {
        target: host,
        props: {
          bookUrl: `${baseUrl}/reader-delayed-abort.epub`,
          bookId,
          title: bookRecord.title,
          onBack: () => {},
          onRelocated: (loc: ReaderLocation) => {
            void saveLocalProgress(bookRecord, loc.cfi, loc.xpath, loc.percentage, loc.spineIndex);
          },
        },
      });
      mountedComponents.push(instance);

      await waitForCondition(() => openPromises.length > 0);
      await openPromises[0];

      // Navigate to Chapter 2 so persisted progress and history record Chapter 2.
      host.querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')?.click();
      await waitForCondition(() =>
        Boolean(host.querySelector('button[aria-controls="reader-bookmarks"]')),
      );
      host.querySelector<HTMLButtonElement>('button[aria-controls="reader-bookmarks"]')?.click();
      await waitForCondition(() => Boolean(host.querySelector('#reader-bookmarks')));

      const ch2Btn = [...host.querySelectorAll<HTMLButtonElement>('#reader-bookmarks button')].find(
        (btn) => btn.textContent?.includes('Chapter Two Committed'),
      )!;
      ch2Btn.click();

      await waitForCondition(() => {
        const frameDoc = host.querySelector('iframe')?.contentDocument;
        return Boolean(frameDoc?.body?.textContent?.includes('Committed chapter two'));
      });
      await vi.waitFor(async () => {
        const saved = await getReadingState(bookId);
        expect(saved?.cfi).toContain('/6/4!');
      });

      const committedState = await getReadingState(bookId);
      expect(committedState?.cfi).toContain('/6/4!');
      const committedCfi = committedState!.cfi;
      const committedXPath = committedState!.xpath;
      const committedPercentage = committedState!.percentage;

      // Delay rendition.display for Chapter 3 so it completes AFTER abort (both resize and standalone AbortSignal).
      const activeSession = sessions[0]!;
      const internalRendition = (
        activeSession as unknown as {
          rendition: {
            display: (target?: string) => Promise<unknown>;
          };
        }
      ).rendition;
      const realDisplay = internalRendition.display.bind(internalRendition);
      let releaseDelayedCh3: (() => void) | null = null;
      let delayedCh3Promise: Promise<unknown> | null = null;
      vi.spyOn(internalRendition, 'display').mockImplementation((target?: string) => {
        if (
          typeof target === 'string' &&
          (target.includes('/6/6!') || target.includes('chapter-3'))
        ) {
          delayedCh3Promise = new Promise<void>((resolve) => {
            releaseDelayedCh3 = resolve;
          }).then(() => realDisplay(target));
          return delayedCh3Promise;
        }
        return realDisplay(target);
      });

      // Case A: Open Bookmarks panel, click Chapter Three Delayed, then abort via resize while in flight.
      await waitForCondition(() =>
        Boolean(host.querySelector('button[aria-controls="reader-bookmarks"]')),
      );
      host.querySelector<HTMLButtonElement>('button[aria-controls="reader-bookmarks"]')?.click();
      await waitForCondition(() => Boolean(host.querySelector('#reader-bookmarks')));
      const ch3Btn = [...host.querySelectorAll<HTMLButtonElement>('#reader-bookmarks button')].find(
        (btn) => btn.textContent?.includes('Chapter Three Delayed'),
      )!;
      ch3Btn.click();

      await waitForCondition(() => releaseDelayedCh3 !== null);
      const viewportEl = host.querySelector<HTMLElement>('.reader-viewport')!;
      triggerTestViewportResize(viewportEl, 480, 720);

      // Let the underlying rendition.display('chapter-3') run and finish LATE after resize abort.
      releaseDelayedCh3!();
      await delayedCh3Promise;
      await new Promise<void>((resolve) => setTimeout(resolve, 80));

      let stateAfterLateCompletion = await getReadingState(bookId);
      expect(stateAfterLateCompletion?.cfi).toBe(committedCfi);
      expect(stateAfterLateCompletion?.xpath).toBe(committedXPath);
      expect(stateAfterLateCompletion?.percentage).toBe(committedPercentage);

      // Case B: Standalone AbortSignal cancellation on session.display() followed by late completion.
      releaseDelayedCh3 = null;
      delayedCh3Promise = null;
      const controller = new AbortController();
      const pendingStandalone = activeSession.display('chapter-3.xhtml', controller.signal);
      await waitForCondition(() => releaseDelayedCh3 !== null);
      controller.abort();
      await expect(pendingStandalone).resolves.toBeUndefined();

      releaseDelayedCh3!();
      await delayedCh3Promise;
      await new Promise<void>((resolve) => setTimeout(resolve, 80));

      stateAfterLateCompletion = await getReadingState(bookId);
      expect(stateAfterLateCompletion?.cfi).toBe(committedCfi);
      expect(stateAfterLateCompletion?.xpath).toBe(committedXPath);
      expect(stateAfterLateCompletion?.percentage).toBe(committedPercentage);

      // Case C: Real underlying epubjs section.render / IframeView.display in flight during TOC session.display(),
      // aborted via cancelNavigationRequest (turn) and via superseding TOC click while section.render resolves late.
      vi.mocked(internalRendition.display).mockRestore();
      const spineCh3 = (
        internalRendition as unknown as {
          book: {
            spine: {
              get: (target: string) => {
                render: (request?: unknown) => Promise<string>;
              };
            };
          };
        }
      ).book.spine.get('chapter-3.xhtml');
      const realSectionRender = spineCh3.render.bind(spineCh3);
      let releaseSectionRender: (() => void) | null = null;
      let delayedSectionRenderPromise: Promise<string> | null = null;
      const renderSpy = vi.spyOn(spineCh3, 'render').mockImplementation((request?: unknown) => {
        delayedSectionRenderPromise = new Promise<void>((resolve) => {
          releaseSectionRender = resolve;
        }).then(() => realSectionRender(request));
        return delayedSectionRenderPromise;
      });

      try {
        // Trigger TOC jump (Reader.svelte openTocHref -> session.display(href, signal)) then supersede with Chapter Two.
        if (!host.querySelector('button[aria-controls="reader-contents"]')) {
          host
            .querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')
            ?.click();
        }
        await waitForCondition(() =>
          Boolean(host.querySelector('button[aria-controls="reader-contents"]')),
        );
        host.querySelector<HTMLButtonElement>('button[aria-controls="reader-contents"]')?.click();
        await waitForCondition(() => Boolean(host.querySelector('#reader-contents')));
        const tocCh3Btn = [
          ...host.querySelectorAll<HTMLButtonElement>('#reader-contents button'),
        ].find((btn) => btn.textContent?.includes('Chapter Three'))!;
        tocCh3Btn.click();

        await waitForCondition(() => releaseSectionRender !== null);
        // Supersede the in-flight Chapter Three TOC display with Chapter Two (which resolves rendition.displaying early in epubjs).
        await activeSession.display('chapter-2.xhtml');
        await waitForCondition(() => {
          const frameDoc = host.querySelector('iframe')?.contentDocument;
          return Boolean(frameDoc?.body?.textContent?.includes('Committed chapter two'));
        });

        // Now let Chapter Three's slow section.render resolve AFTER Chapter Two is already displayed and persisted.
        releaseSectionRender!();
        await delayedSectionRenderPromise;
        await new Promise<void>((resolve) => setTimeout(resolve, 80));

        stateAfterLateCompletion = await getReadingState(bookId);
        expect(stateAfterLateCompletion?.cfi).toBe(committedCfi);
        expect(stateAfterLateCompletion?.xpath).toBe(committedXPath);
        expect(stateAfterLateCompletion?.percentage).toBe(committedPercentage);

        // Also verify standalone AbortSignal on session.display() while section.render is in flight restores view & keeps persisted CFI.
        releaseSectionRender = null;
        delayedSectionRenderPromise = null;
        const midRenderAbort = new AbortController();
        const midRenderDisplay = activeSession.display('chapter-3.xhtml', midRenderAbort.signal);
        await waitForCondition(() => releaseSectionRender !== null);
        midRenderAbort.abort();
        await expect(midRenderDisplay).resolves.toBeUndefined();

        releaseSectionRender!();
        await delayedSectionRenderPromise;
        await new Promise<void>((resolve) => setTimeout(resolve, 80));

        stateAfterLateCompletion = await getReadingState(bookId);
        expect(stateAfterLateCompletion?.cfi).toBe(committedCfi);
        expect(stateAfterLateCompletion?.xpath).toBe(committedXPath);
        expect(stateAfterLateCompletion?.percentage).toBe(committedPercentage);
      } finally {
        renderSpy.mockRestore();
      }

      const prefsAfter = await getPreferences([`readerHistory:${bookId}`]);
      const historyAfter = parseLocationHistory(prefsAfter.get(`readerHistory:${bookId}`) ?? null);
      expect(historyAfter.some((entry) => entry.href.includes('chapter-3'))).toBe(false);

      await waitForCondition(() => {
        const frameDoc = host.querySelector('iframe')?.contentDocument;
        return Boolean(frameDoc?.body?.textContent?.includes('Committed chapter two'));
      });
    } finally {
      openSpy.mockRestore();
    }
  });

  it('preserves annotation identity, notes, context, and unanchored notes across reload after excerpt re-anchoring', async () => {
    const longSentence = 'Long scholarly passage retained across editions without truncation. ';
    const fullLongPassage = longSentence.repeat(10).trim();
    expect(fullLongPassage.length).toBeGreaterThan(550);
    const truncatedStoredExcerpt = fullLongPassage.slice(0, 500);

    books.set(
      'reader-reload-reanchor.epub',
      buildTestEpub([
        {
          id: 'frontmatter',
          href: 'preface.xhtml',
          title: 'New Preface',
          body: '<p data-page="0">Newly inserted edition preface shifting spine indices.</p>',
        },
        {
          id: 'ch1',
          href: 'chapter-1.xhtml',
          title: 'Chapter One',
          body: [
            '<p data-page="0">Lead-in alpha. Recurring motif sentence in chapter one. Trail alpha.</p>',
            '<p data-page="0">Inserted commentary paragraph shifting later nodes.</p>',
            '<p data-page="0">Lead-in beta. Recurring motif sentence in chapter one. Trail beta.</p>',
          ].join('\n'),
        },
        {
          id: 'ch2',
          href: 'chapter-2.xhtml',
          title: 'Chapter Two',
          body: `<p data-page="0">${fullLongPassage}</p>`,
        },
      ]),
    );

    const bookId = 'book-reload-reanchor-1';
    const fullLongOldSpineCfi = `epubcfi(/6/4!/4/2,/1:0,/1:${fullLongPassage.length})`;
    const initialAnnotations: StoredAnnotation[] = [
      {
        id: 'intact-dup-1',
        // Still valid at /4/2 in chapter-1 (spine shifted from /6/2! to /6/4! by preface, resolved in Pass 1 via href)
        cfi: 'epubcfi(/6/2!/4/2,/1:15,/1:55)',
        excerpt: 'Recurring motif sentence in chapter one.',
        note: 'First occurrence note',
        createdAt: '2026-01-01T00:00:00.000Z',
        href: 'chapter-1.xhtml',
        prefix: 'Lead-in alpha. ',
        suffix: ' Trail alpha.',
      },
      {
        id: 'shifted-dup-2',
        // Originally at /4/4 before commentary paragraph was inserted; now at /4/6
        cfi: 'epubcfi(/6/2!/4/4,/1:14,/1:54)',
        excerpt: 'Recurring motif sentence in chapter one.',
        note: 'Second occurrence note',
        createdAt: '2026-01-02T00:00:00.000Z',
        href: 'chapter-1.xhtml',
        prefix: 'Lead-in beta. ',
        suffix: ' Trail beta.',
      },
      {
        id: 'long-500-3',
        // >500-char highlight shifted from /6/4! to /6/6! by preface: DOM spine-shift repair preserves full length!
        cfi: fullLongOldSpineCfi,
        excerpt: truncatedStoredExcerpt,
        note: 'Long passage seminar note',
        createdAt: '2026-01-03T00:00:00.000Z',
        href: 'chapter-2.xhtml',
      },
      {
        id: 'deleted-4',
        cfi: 'epubcfi(/6/4!/4/12,/1:0,/1:31)',
        excerpt: 'Excised paragraph from draft one.',
        note: 'Keep this margin note forever',
        createdAt: '2026-01-04T00:00:00.000Z',
        href: 'chapter-2.xhtml',
      },
    ];

    await setPreferences(
      new Map([[`readerAnnotations:${bookId}`, JSON.stringify(initialAnnotations)]]),
    );

    // Session 1: Open on Chapter 1 so both duplicate-excerpt highlights re-anchor and render via marks-pane.
    const host1 = document.createElement('div');
    document.body.appendChild(host1);
    const instance1 = mount(Reader, {
      target: host1,
      props: {
        bookUrl: `${baseUrl}/reader-reload-reanchor.epub`,
        bookId,
        title: 'Reload Reanchor Edition',
        initialXPath: '//body/DocFragment[2]/body/p[1]',
        onBack: () => {},
        onRelocated: () => {},
      },
    });
    mountedComponents.push(instance1);

    await waitForCondition(() => {
      const groups = host1.querySelectorAll('svg g.turnleaf-highlight');
      return groups.length >= 2;
    });

    await waitForCondition(() => {
      const raw = localStorage.getItem('turnleaf_browser_database_v1') ?? '';
      return raw.includes('/6/4!/4/6');
    });

    const afterSession1Prefs = await getPreferences([`readerAnnotations:${bookId}`]);
    const afterSession1 = parseAnnotations(
      afterSession1Prefs.get(`readerAnnotations:${bookId}`) ?? null,
    );
    expect(afterSession1).toHaveLength(4);
    const repairedFirst = afterSession1.find((a) => a.id === 'intact-dup-1')!;
    const repairedSecond = afterSession1.find((a) => a.id === 'shifted-dup-2')!;
    expect(repairedFirst.cfi).toContain('/6/4!/4/2');
    expect(repairedSecond.cfi).toContain('/6/4!/4/6');
    expect(repairedFirst.cfi).not.toBe(repairedSecond.cfi);
    expect(repairedSecond).toMatchObject({
      id: 'shifted-dup-2',
      excerpt: 'Recurring motif sentence in chapter one.',
      note: 'Second occurrence note',
      createdAt: '2026-01-02T00:00:00.000Z',
      href: 'chapter-1.xhtml',
      prefix: 'Lead-in beta. ',
      suffix: ' Trail beta.',
    });

    // Unmount Session 1 and mount Session 2 (cold reload) from persisted preferences alone.
    await unmount(instance1);
    mountedComponents = mountedComponents.filter((item) => item !== instance1);
    host1.remove();

    const host2 = document.createElement('div');
    document.body.appendChild(host2);
    const reloadedLocations: ReaderLocation[] = [];
    const instance2 = mount(Reader, {
      target: host2,
      props: {
        bookUrl: `${baseUrl}/reader-reload-reanchor.epub`,
        bookId,
        title: 'Reload Reanchor Edition',
        initialCfi: repairedSecond.cfi,
        onBack: () => {},
        onRelocated: (loc: ReaderLocation) => reloadedLocations.push(loc),
      },
    });
    mountedComponents.push(instance2);

    await waitForCondition(() => {
      const groups = host2.querySelectorAll('svg g.turnleaf-highlight');
      return groups.length >= 2;
    });

    // Navigate to the >500-char highlight in Chapter 2 via Highlights & Notes to verify full CFI preservation on reload.
    host2.querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')?.click();
    await waitForCondition(() =>
      Boolean(host2.querySelector('button[aria-controls="reader-annotations"]')),
    );
    host2.querySelector<HTMLButtonElement>('button[aria-controls="reader-annotations"]')?.click();
    await waitForCondition(() => Boolean(host2.querySelector('#reader-annotations')));

    const longBtn = [
      ...host2.querySelectorAll<HTMLButtonElement>('#reader-annotations article > button'),
    ].find((btn) => btn.textContent?.includes('Long scholarly passage'))!;
    longBtn.click();

    await waitForCondition(() =>
      reloadedLocations.some((loc) => loc.href.includes('chapter-2.xhtml')),
    );
    await waitForCondition(() => {
      const raw = localStorage.getItem('turnleaf_browser_database_v1') ?? '';
      return raw.includes(`/6/6!/4/2,/1:0,/1:${fullLongPassage.length}`);
    });

    const afterReloadPrefs = await getPreferences([`readerAnnotations:${bookId}`]);
    const afterReload = parseAnnotations(
      afterReloadPrefs.get(`readerAnnotations:${bookId}`) ?? null,
    );
    expect(afterReload).toHaveLength(4);
    expect(afterReload.find((a) => a.id === 'intact-dup-1')?.cfi).toBe(repairedFirst.cfi);
    expect(afterReload.find((a) => a.id === 'shifted-dup-2')).toEqual(repairedSecond);
    expect(afterReload.find((a) => a.id === 'long-500-3')).toMatchObject({
      id: 'long-500-3',
      cfi: `epubcfi(/6/6!/4/2,/1:0,/1:${fullLongPassage.length})`,
      excerpt: truncatedStoredExcerpt,
      note: 'Long passage seminar note',
      createdAt: '2026-01-03T00:00:00.000Z',
    });
    expect(afterReload.find((a) => a.id === 'deleted-4')).toMatchObject({
      id: 'deleted-4',
      note: 'Keep this margin note forever',
      createdAt: '2026-01-04T00:00:00.000Z',
    });
  });

  it('cancels and guards queued preserveCfi corrections at dequeue on the real rendition queue when a page turn starts and keeps final visible and persisted CFI after delayed completion', async () => {
    books.set(
      'reader-preserve-dequeue.epub',
      buildTestEpub([
        {
          id: 'ch1',
          href: 'chapter-1.xhtml',
          title: 'Chapter One',
          body: '<p data-page="0">Chapter one baseline anchor text.</p>',
        },
        {
          id: 'ch2',
          href: 'chapter-2.xhtml',
          title: 'Chapter Two',
          body: '<p data-page="0">Chapter two active view text.</p>',
        },
        {
          id: 'ch3',
          href: 'chapter-3.xhtml',
          title: 'Chapter Three',
          body: '<p data-page="0">Chapter three turned destination text.</p>',
        },
        {
          id: 'ch4',
          href: 'chapter-4.xhtml',
          title: 'Chapter Four',
          body: '<p data-page="0">Chapter four delayed aborted target text.</p>',
        },
      ]),
    );

    const bookId = 'book-preserve-dequeue-1';
    const bookRecord: BookRecord = {
      id: bookId,
      serverId: 'srv-1',
      libraryId: 1,
      seriesId: 10,
      volumeId: 20,
      chapterId: 31,
      title: 'Preserve Dequeue Book',
      author: 'Test Author',
      series: null,
      descriptionHtml: null,
      format: 'EPUB',
      pages: 40,
      pagesRead: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: '/books/preserve-dequeue.epub',
      downloadStatus: 'downloaded',
      fileSize: 4096,
    };

    await reconcileBooks(bookRecord.serverId, [bookRecord]);

    const sessions: ReaderSession[] = [];
    const openPromises: Array<Promise<void>> = [];
    const origOpen = ReaderSession.prototype.open;
    const openSpy = vi.spyOn(ReaderSession.prototype, 'open').mockImplementation(function (
      this: ReaderSession,
      ...args
    ) {
      sessions.push(this);
      const promise = origOpen.apply(this, args);
      openPromises.push(promise);
      return promise;
    });

    try {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const instance = mount(Reader, {
        target: host,
        props: {
          bookUrl: `${baseUrl}/reader-preserve-dequeue.epub`,
          bookId,
          title: bookRecord.title,
          onBack: () => {},
          onRelocated: (loc: ReaderLocation) => {
            void saveLocalProgress(bookRecord, loc.cfi, loc.xpath, loc.percentage, loc.spineIndex);
          },
        },
      });
      mountedComponents.push(instance);

      await waitForCondition(() => openPromises.length > 0);
      await openPromises[0];
      await waitForCondition(() => {
        const frameDoc = host.querySelector('iframe')?.contentDocument;
        return Boolean(frameDoc?.body?.textContent?.includes('Chapter one baseline'));
      });

      const activeSession = sessions[0]!;
      const internalRendition = (
        activeSession as unknown as {
          rendition: {
            q: { _q: Array<{ task?: (...args: unknown[]) => unknown }> };
            book: {
              spine: {
                get: (target: string) => {
                  render: (request?: unknown) => Promise<string>;
                };
              };
            };
          };
        }
      ).rendition;

      // 1. Advance to Chapter 2; before reportLocation's rAF settles, start & abort a jump to Chapter 4
      // or enqueue a correction for an earlier state, then immediately turn page to Chapter 3.
      await activeSession.next();
      expect(
        host
          .querySelector('iframe')
          ?.contentDocument?.body?.textContent?.includes('Chapter two active view'),
      ).toBe(true);

      // Force a stale preserveCfi correction for Chapter 1 onto the real rendition.q while manager is already on Chapter 2
      // (simulating an already-queued correction from an earlier aborted display/reflow sitting in rendition.q._q).
      const sessionWithInternals = activeSession as unknown as {
        locationGeneration: number;
        turnSequence: number;
        resolvedTurnSequence: number;
        preserveCfi: (cfi: string, generation: number) => void;
      };
      const savedResolvedTurnSequence = sessionWithInternals.resolvedTurnSequence;
      sessionWithInternals.resolvedTurnSequence = sessionWithInternals.turnSequence;
      sessionWithInternals.preserveCfi(
        'epubcfi(/6/2!/4/2/1:0)',
        sessionWithInternals.locationGeneration,
      );
      sessionWithInternals.resolvedTurnSequence = savedResolvedTurnSequence;
      expect(internalRendition.q._q.length).toBeGreaterThan(0);

      // Immediately start a new page turn (Chapter 2 -> Chapter 3) BEFORE rendition.q dequeues the queued preserveCfi.
      await activeSession.next();

      await waitForCondition(() => {
        const frameDoc = host.querySelector('iframe')?.contentDocument;
        return Boolean(frameDoc?.body?.textContent?.includes('Chapter three turned destination'));
      });
      await vi.waitFor(async () => {
        const saved = await getReadingState(bookId);
        expect(saved?.cfi).toContain('/6/6!');
      });

      // 2. Real delayed section.render on Chapter 4: abort mid-render (which queues preserveCfi on real rendition.q),
      // immediately start a page turn (Chapter 3 -> Chapter 2 via previous()) BEFORE rendition.q dequeues preserveCfi,
      // and then let Chapter 4's delayed section.render finish late.
      const spineCh4 = internalRendition.book.spine.get('chapter-4.xhtml');
      const realRenderCh4 = spineCh4.render.bind(spineCh4);
      let releaseCh4Render: (() => void) | null = null;
      let delayedCh4RenderPromise: Promise<string> | null = null;
      const renderCh4Spy = vi.spyOn(spineCh4, 'render').mockImplementation((request?: unknown) => {
        delayedCh4RenderPromise = new Promise<void>((resolve) => {
          releaseCh4Render = resolve;
        }).then(() => realRenderCh4(request));
        return delayedCh4RenderPromise;
      });

      try {
        const abortCh4 = new AbortController();
        const jumpCh4 = activeSession.display('chapter-4.xhtml', abortCh4.signal);
        await waitForCondition(() => releaseCh4Render !== null);

        // Abort mid-render and flush microtask so registerAbort enqueues preserveCfi onto real rendition.q._q.
        abortCh4.abort();
        await expect(jumpCh4).resolves.toBeUndefined();
        await Promise.resolve();
        expect(internalRendition.q._q.length).toBeGreaterThan(0);

        // Before rAF dequeues that preserveCfi correction, start a page turn (Chapter 3 -> Chapter 2).
        const turnBackToCh2 = activeSession.previous();

        // Let Chapter 4's delayed section.render resolve while/after the page turn runs.
        releaseCh4Render!();
        await turnBackToCh2;
        await delayedCh4RenderPromise;
        await new Promise<void>((resolve) => setTimeout(resolve, 80));

        await waitForCondition(() => {
          const frameDoc = host.querySelector('iframe')?.contentDocument;
          return Boolean(frameDoc?.body?.textContent?.includes('Chapter two active view'));
        });
        const stateAfterTurnAndLateRender = await getReadingState(bookId);
        expect(stateAfterTurnAndLateRender?.cfi).toContain('/6/4!');

        // 3. Also verify superseding a slow mid-render Chapter 4 display with a DIFFERENT chapter (Chapter 1)
        // does not suppress Chapter 1's reportLocation, and late Chapter 4 completion keeps Chapter 1 persisted.
        releaseCh4Render = null;
        delayedCh4RenderPromise = null;
        const slowCh4 = activeSession.display('chapter-4.xhtml');
        await waitForCondition(() => releaseCh4Render !== null);

        await activeSession.display('chapter-1.xhtml');
        await expect(slowCh4).resolves.toBeUndefined();

        await waitForCondition(() => {
          const frameDoc = host.querySelector('iframe')?.contentDocument;
          return Boolean(frameDoc?.body?.textContent?.includes('Chapter one baseline'));
        });
        await vi.waitFor(async () => {
          const saved = await getReadingState(bookId);
          expect(saved?.cfi).toContain('/6/2!');
        });

        releaseCh4Render!();
        await delayedCh4RenderPromise;
        await new Promise<void>((resolve) => setTimeout(resolve, 80));

        expect(
          host
            .querySelector('iframe')
            ?.contentDocument?.body?.textContent?.includes('Chapter one baseline'),
        ).toBe(true);
        const finalState = await getReadingState(bookId);
        expect(finalState?.cfi).toContain('/6/2!');
      } finally {
        renderCh4Spy.mockRestore();
      }
    } finally {
      openSpy.mockRestore();
    }
  });

  it('guards pending reportedLocation rAF callbacks, same-chapter fragment aborts before page turns, and superseded mid-render page turns through final persisted CFI', async () => {
    books.set(
      'reader-raf-and-turn-guards.epub',
      buildTestEpub([
        {
          id: 'ch1',
          href: 'chapter-1.xhtml',
          title: 'Chapter One',
          body: [
            '<p id="p0" data-page="0">Chapter one page zero baseline.</p>',
            '<p id="p1" data-page="1">Chapter one page one expected turn target.</p>',
            '<p id="p2" data-page="2">Chapter one page two aborted fragment target.</p>',
          ].join('\n'),
        },
        {
          id: 'ch2',
          href: 'chapter-2.xhtml',
          title: 'Chapter Two',
          body: '<p data-page="0">Chapter two active chapter.</p>',
        },
        {
          id: 'ch3',
          href: 'chapter-3.xhtml',
          title: 'Chapter Three',
          body: '<p data-page="0">Chapter three slow next render.</p>',
        },
        {
          id: 'ch4',
          href: 'chapter-4.xhtml',
          title: 'Chapter Four',
          body: '<p data-page="0">Chapter four rAF aborted target.</p>',
        },
      ]),
    );

    const bookId = 'book-raf-turn-guards-1';
    const bookRecord: BookRecord = {
      id: bookId,
      serverId: 'srv-1',
      libraryId: 1,
      seriesId: 10,
      volumeId: 20,
      chapterId: 32,
      title: 'RAF and Turn Guards Book',
      author: 'Test Author',
      series: null,
      descriptionHtml: null,
      format: 'EPUB',
      pages: 40,
      pagesRead: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: '/books/raf-turn-guards.epub',
      downloadStatus: 'downloaded',
      fileSize: 4096,
    };

    await reconcileBooks(bookRecord.serverId, [bookRecord]);

    const sessions: ReaderSession[] = [];
    const openPromises: Array<Promise<void>> = [];
    const relocatedEvents: ReaderLocation[] = [];
    const origOpen = ReaderSession.prototype.open;
    const openSpy = vi.spyOn(ReaderSession.prototype, 'open').mockImplementation(function (
      this: ReaderSession,
      ...args
    ) {
      sessions.push(this);
      const promise = origOpen.apply(this, args);
      openPromises.push(promise);
      return promise;
    });

    try {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const instance = mount(Reader, {
        target: host,
        props: {
          bookUrl: `${baseUrl}/reader-raf-and-turn-guards.epub`,
          bookId,
          title: bookRecord.title,
          onBack: () => {},
          onRelocated: (loc: ReaderLocation) => {
            relocatedEvents.push(loc);
            void saveLocalProgress(bookRecord, loc.cfi, loc.xpath, loc.percentage, loc.spineIndex);
          },
        },
      });
      mountedComponents.push(instance);

      await waitForCondition(() => openPromises.length > 0);
      await openPromises[0];
      await waitForCondition(() => {
        const frameDoc = host.querySelector('iframe')?.contentDocument;
        return Boolean(frameDoc?.body?.textContent?.includes('Chapter one page zero baseline'));
      });

      const activeSession = sessions[0]!;
      // Commit baseline Chapter 1 page 0 ('/6/2!/4/2') into persisted reading_state via user navigation.
      await activeSession.next();
      await activeSession.previous();
      await vi.waitFor(async () => {
        const saved = await getReadingState(bookId);
        expect(saved?.cfi).toContain('/6/2!/4/2');
      });

      const internalRendition = (
        activeSession as unknown as {
          rendition: {
            q: { _q: Array<{ task?: (...args: unknown[]) => unknown }> };
            book: {
              spine: {
                get: (target: string) => {
                  render: (request?: unknown) => Promise<string>;
                };
              };
            };
          };
        }
      ).rendition;

      // 1. Hold window.requestAnimationFrame callbacks so Chapter 4's reportedLocation dequeues from
      // rendition.q._q and queues reportedLocationAfterRAF in heldRafCallbacks while manager shows Chapter 4.
      // Then supersede with display('chapter-2.xhtml') and fire Chapter 4's stale rAF callback FIRST
      // while manager STILL shows Chapter 4 before rendition.q dequeues Chapter 2.
      const realRaf = window.requestAnimationFrame.bind(window);
      const heldRafCallbacks: FrameRequestCallback[] = [];
      let holdRaf = true;
      const rafSpy = vi
        .spyOn(window, 'requestAnimationFrame')
        .mockImplementation((cb: FrameRequestCallback) => {
          if (holdRaf) {
            heldRafCallbacks.push(cb);
            return heldRafCallbacks.length;
          }
          return realRaf(cb);
        });

      try {
        relocatedEvents.length = 0;
        await activeSession.display('chapter-4.xhtml');

        // Wait until rendition.q has dequeued reportedLocation so reportedLocationAfterRAF is sitting
        // in heldRafCallbacks while the iframe currently holds Chapter 4.
        await waitForCondition(
          () =>
            Boolean(
              host
                .querySelector('iframe')
                ?.contentDocument?.body?.textContent?.includes('Chapter four rAF aborted target'),
            ) &&
            internalRendition.q._q.length === 0 &&
            heldRafCallbacks.length > 0,
        );

        // Supersede with Chapter 2 BEFORE Chapter 4's pending reportedLocationAfterRAF fires.
        // At this instant, Chapter 2 is still queued on rendition.q._q and manager STILL shows Chapter 4!
        const jumpToCh2 = activeSession.display('chapter-2.xhtml');
        expect(
          host
            .querySelector('iframe')
            ?.contentDocument?.body?.textContent?.includes('Chapter four rAF aborted target'),
        ).toBe(true);

        // Fire Chapter 4's already-scheduled reportedLocationAfterRAF callback FIRST while manager still
        // shows Chapter 4 — it must be suppressed and must not consume Chapter 2's userNavigationPending!
        holdRaf = false;
        for (const cb of heldRafCallbacks.splice(0, heldRafCallbacks.length)) {
          cb(performance.now());
        }
        await jumpToCh2;
      } finally {
        holdRaf = false;
        rafSpy.mockRestore();
      }

      await waitForCondition(() =>
        Boolean(
          host
            .querySelector('iframe')
            ?.contentDocument?.body?.textContent?.includes('Chapter two active chapter'),
        ),
      );
      await vi.waitFor(async () => {
        const saved = await getReadingState(bookId);
        expect(saved?.cfi).toContain('/6/4!');
      });
      expect(relocatedEvents.some((loc) => loc.href.includes('chapter-4'))).toBe(false);

      // Return cleanly to Chapter 1 page 0 for test 2.
      await activeSession.display('chapter-1.xhtml');
      await waitForCondition(() =>
        Boolean(
          host
            .querySelector('iframe')
            ?.contentDocument?.body?.textContent?.includes('Chapter one page zero baseline'),
        ),
      );
      await vi.waitFor(async () => {
        const saved = await getReadingState(bookId);
        expect(saved?.cfi).toContain('/6/2!/4/2');
      });

      // 2. Same-chapter #fragment jump ('chapter-1.xhtml#p2') scrolls manager to page 2 (scrollLeft = 1200)
      // while manager.display is still in flight, then aborts and immediately calls next() BEFORE preserveCfi dequeues.
      // Must restore baseline page 0 before turning forward to page 1 (/6/2!/4/4), NOT Chapter 2!
      const internalManager = (
        internalRendition as unknown as {
          manager: { display: (section: unknown, target?: unknown) => Promise<unknown> };
        }
      ).manager;
      const realManagerDisplay = internalManager.display.bind(internalManager);
      let releaseFragManagerDisplay: (() => void) | null = null;
      let delayedFragManagerPromise: Promise<unknown> | null = null;
      let interceptNextFrag = true;
      const managerDisplaySpy = vi
        .spyOn(internalManager, 'display')
        .mockImplementation((section: unknown, target?: unknown) => {
          const raw = realManagerDisplay(section, target);
          if (interceptNextFrag && typeof target === 'string' && target.includes('#p2')) {
            interceptNextFrag = false;
            delayedFragManagerPromise = new Promise<void>((resolve) => {
              releaseFragManagerDisplay = resolve;
            }).then(() => raw);
            return delayedFragManagerPromise;
          }
          return raw;
        });

      const stagePageWidth = Math.round(
        (host.querySelector('.epub-container') as HTMLElement | null)?.getBoundingClientRect()
          .width ?? 600,
      );
      expect(stagePageWidth).toBeGreaterThan(0);

      try {
        relocatedEvents.length = 0;
        const abortFrag = new AbortController();
        const jumpFrag = activeSession.display('chapter-1.xhtml#p2', abortFrag.signal);

        await waitForCondition(
          () =>
            releaseFragManagerDisplay !== null &&
            ((host.querySelector('.epub-container') as HTMLElement | null)?.scrollLeft ?? 0) >=
              stagePageWidth * 2,
        );

        // Abort while in flight after scrollLeft already moved to page 2, flush microtask so preserveCfi
        // queues on rendition.q._q, and immediately start next() BEFORE preserveCfi dequeues.
        abortFrag.abort();
        await expect(jumpFrag).resolves.toBeUndefined();
        await Promise.resolve();
        const turnFromRestoredPageZero = activeSession.next();

        releaseFragManagerDisplay!();
        await delayedFragManagerPromise;
        await turnFromRestoredPageZero;
      } finally {
        managerDisplaySpy.mockRestore();
      }

      await vi.waitFor(async () => {
        const saved = await getReadingState(bookId);
        expect(saved?.cfi).toContain('/6/2!/4/4');
      });
      expect((host.querySelector('.epub-container') as HTMLElement | null)?.scrollLeft).toBe(
        stagePageWidth,
      );
      expect(relocatedEvents.some((loc) => loc.href.includes('chapter-2'))).toBe(false);

      // 3. Supersede an in-flight session.next() (rendering Chapter 3) with session.display('chapter-1.xhtml'),
      // then let Chapter 3's delayed section.render resolve late — Chapter 1 must remain visible and persisted.
      await activeSession.display('chapter-2.xhtml');
      await waitForCondition(() =>
        Boolean(
          host
            .querySelector('iframe')
            ?.contentDocument?.body?.textContent?.includes('Chapter two active chapter'),
        ),
      );

      const spineCh3 = internalRendition.book.spine.get('chapter-3.xhtml');
      const realRenderCh3 = spineCh3.render.bind(spineCh3);
      let releaseCh3Render: (() => void) | null = null;
      let delayedCh3Promise: Promise<string> | null = null;
      const renderCh3Spy = vi.spyOn(spineCh3, 'render').mockImplementation((request?: unknown) => {
        delayedCh3Promise = new Promise<void>((resolve) => {
          releaseCh3Render = resolve;
        }).then(() => realRenderCh3(request));
        return delayedCh3Promise;
      });

      try {
        relocatedEvents.length = 0;
        const supersededNext = activeSession.next();
        await waitForCondition(() => releaseCh3Render !== null);

        await activeSession.display('chapter-1.xhtml');
        await expect(supersededNext).resolves.toBeUndefined();
        await waitForCondition(() =>
          Boolean(
            host
              .querySelector('iframe')
              ?.contentDocument?.body?.textContent?.includes('Chapter one page zero baseline'),
          ),
        );
        await vi.waitFor(async () => {
          const saved = await getReadingState(bookId);
          expect(saved?.cfi).toContain('/6/2!/4/2');
        });

        releaseCh3Render!();
        await delayedCh3Promise;
        await new Promise<void>((resolve) => setTimeout(resolve, 80));

        expect(
          host
            .querySelector('iframe')
            ?.contentDocument?.body?.textContent?.includes('Chapter one page zero baseline'),
        ).toBe(true);
        const finalPersisted = await getReadingState(bookId);
        expect(finalPersisted?.cfi).toContain('/6/2!/4/2');
        expect(relocatedEvents.some((loc) => loc.href.includes('chapter-3'))).toBe(false);
      } finally {
        renderCh3Spy.mockRestore();
      }
    } finally {
      openSpy.mockRestore();
    }
  });

  it('keeps final visible and persisted CFI on the Reader UI path when a page turn wins over an aborted correction and delayed completion', async () => {
    books.set(
      'reader-ui-turn-wins.epub',
      buildTestEpub([
        {
          id: 'ch1',
          href: 'chapter-1.xhtml',
          title: 'Chapter One',
          body: '<p data-page="0">Chapter one opening page.</p>',
        },
        {
          id: 'ch2',
          href: 'chapter-2.xhtml',
          title: 'Chapter Two',
          body: '<p data-page="0">Chapter two active reading page.</p>',
        },
        {
          id: 'ch3',
          href: 'chapter-3.xhtml',
          title: 'Chapter Three',
          body: '<p data-page="0">Chapter three winning page turn destination.</p>',
        },
        {
          id: 'ch4',
          href: 'chapter-4.xhtml',
          title: 'Chapter Four',
          body: '<p data-page="0">Chapter four slow aborted TOC target.</p>',
        },
      ]),
    );

    const bookId = 'book-reader-ui-turn-wins-1';
    const bookRecord: BookRecord = {
      id: bookId,
      serverId: 'srv-1',
      libraryId: 1,
      seriesId: 10,
      volumeId: 20,
      chapterId: 33,
      title: 'Reader UI Turn Wins Book',
      author: 'Test Author',
      series: null,
      descriptionHtml: null,
      format: 'EPUB',
      pages: 40,
      pagesRead: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: null,
      downloadPath: '/books/reader-ui-turn-wins.epub',
      downloadStatus: 'downloaded',
      fileSize: 4096,
    };

    const staleBookmarks = [
      {
        id: 'deleted-edition-bm',
        cfi: 'epubcfi(/6/99!/4/2/1:0)',
        href: 'deleted-chapter.xhtml',
        percentage: -1,
        label: 'Deleted Edition Bookmark',
        savedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    await reconcileBooks(bookRecord.serverId, [bookRecord]);
    await setPreferences(new Map([[`readerBookmarks:${bookId}`, JSON.stringify(staleBookmarks)]]));

    const sessions: ReaderSession[] = [];
    const openPromises: Array<Promise<void>> = [];
    const origOpen = ReaderSession.prototype.open;
    const openSpy = vi.spyOn(ReaderSession.prototype, 'open').mockImplementation(function (
      this: ReaderSession,
      ...args
    ) {
      sessions.push(this);
      const promise = origOpen.apply(this, args);
      openPromises.push(promise);
      return promise;
    });

    try {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const instance = mount(Reader, {
        target: host,
        props: {
          bookUrl: `${baseUrl}/reader-ui-turn-wins.epub`,
          bookId,
          title: bookRecord.title,
          onBack: () => {},
          onRelocated: (loc: ReaderLocation) => {
            void saveLocalProgress(bookRecord, loc.cfi, loc.xpath, loc.percentage, loc.spineIndex);
          },
        },
      });
      mountedComponents.push(instance);

      await waitForCondition(() => openPromises.length > 0);
      await openPromises[0];
      await waitForCondition(() => {
        const frameDoc = host.querySelector('iframe')?.contentDocument;
        return Boolean(frameDoc?.body?.textContent?.includes('Chapter one opening page'));
      });

      // Turn to Chapter 2 using Reader.svelte's Next page tap-zone button.
      host.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
      await waitForCondition(() => {
        const frameDoc = host.querySelector('iframe')?.contentDocument;
        return Boolean(frameDoc?.body?.textContent?.includes('Chapter two active reading page'));
      });
      await vi.waitFor(async () => {
        const saved = await getReadingState(bookId);
        expect(saved?.cfi).toContain('/6/4!');
      });

      const internalRendition = (
        sessions[0]! as unknown as {
          rendition: {
            q: { _q: Array<{ task?: (...args: unknown[]) => unknown }> };
            book: {
              spine: {
                get: (target: string) => {
                  render: (request?: unknown) => Promise<string>;
                };
              };
            };
          };
        }
      ).rendition;

      const spineCh4 = internalRendition.book.spine.get('chapter-4.xhtml');
      const realRenderCh4 = spineCh4.render.bind(spineCh4);
      let releaseCh4Render: (() => void) | null = null;
      let delayedCh4RenderPromise: Promise<string> | null = null;
      const renderCh4Spy = vi.spyOn(spineCh4, 'render').mockImplementation((request?: unknown) => {
        delayedCh4RenderPromise = new Promise<void>((resolve) => {
          releaseCh4Render = resolve;
        }).then(() => realRenderCh4(request));
        return delayedCh4RenderPromise;
      });

      const openTocAndClickChapterFour = async () => {
        if (!host.querySelector('button[aria-controls="reader-contents"]')) {
          host
            .querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')
            ?.click();
        }
        await waitForCondition(() =>
          Boolean(host.querySelector('button[aria-controls="reader-contents"]')),
        );
        host.querySelector<HTMLButtonElement>('button[aria-controls="reader-contents"]')?.click();
        await waitForCondition(() => Boolean(host.querySelector('#reader-contents')));
        const tocCh4Btn = [
          ...host.querySelectorAll<HTMLButtonElement>('#reader-contents button'),
        ].find((btn) => btn.textContent?.includes('Chapter Four'))!;
        tocCh4Btn.click();
        await waitForCondition(() => releaseCh4Render !== null);
        host
          .querySelector<HTMLButtonElement>('button[aria-label="Close table of contents"]')
          ?.click();
        await waitForCondition(() => !host.querySelector('#reader-contents'));
      };

      try {
        // 1. Reader UI TOC jump to Chapter Four -> aborted mid-render by Reader UI "Next page" button (Chapter 2 -> Chapter 3) -> delayed Chapter Four render completes late.
        await openTocAndClickChapterFour();
        await waitForCondition(() => releaseCh4Render !== null);

        host.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
        await waitForCondition(() => {
          const frameDoc = host.querySelector('iframe')?.contentDocument;
          return Boolean(
            frameDoc?.body?.textContent?.includes('Chapter three winning page turn destination'),
          );
        });

        releaseCh4Render!();
        await delayedCh4RenderPromise;
        await new Promise<void>((resolve) => setTimeout(resolve, 80));

        expect(
          host
            .querySelector('iframe')
            ?.contentDocument?.body?.textContent?.includes(
              'Chapter three winning page turn destination',
            ),
        ).toBe(true);
        expect(host.textContent).toContain('Chapter Three');
        let persisted = await getReadingState(bookId);
        expect(persisted?.cfi).toContain('/6/6!');
        expect(persisted?.xpath).toContain('DocFragment[3]');

        // 2. Reader UI TOC jump to Chapter Four -> superseded by missing Bookmark click in Reader UI (which aborts Chapter Four and queues preserveCfi(ch3Cfi) onto real rendition.q._q)
        // -> before rendition.q's next frame dequeues that queued preserveCfi(ch3Cfi) correction, user clicks Reader UI "Previous page" (Chapter 3 -> Chapter 2) -> delayed Chapter Four render finishes late.
        releaseCh4Render = null;
        delayedCh4RenderPromise = null;
        await openTocAndClickChapterFour();
        await waitForCondition(() => releaseCh4Render !== null);

        if (!host.querySelector('button[aria-controls="reader-bookmarks"]')) {
          flushSync(() => {
            host
              .querySelector<HTMLButtonElement>('button[aria-label="Show reading controls"]')
              ?.click();
          });
        }
        flushSync(() => {
          host
            .querySelector<HTMLButtonElement>('button[aria-controls="reader-bookmarks"]')
            ?.click();
        });
        const missingBookmarkBtn = [
          ...host.querySelectorAll<HTMLButtonElement>('#reader-bookmarks button'),
        ].find((btn) => btn.textContent?.includes('Deleted Edition Bookmark'))!;
        missingBookmarkBtn.click();

        // Missing bookmark aborts Chapter Four, opens alertdialog, and queues preserveCfi(ch3Cfi) on real rendition.q._q!
        await waitForCondition(
          () =>
            Boolean(host.querySelector('[role="alertdialog"]')) &&
            internalRendition.q._q.length > 0,
        );
        flushSync(() => {
          host.querySelector<HTMLButtonElement>('[role="alertdialog"] button')?.click();
        });
        if (host.querySelector('#reader-bookmarks')) {
          flushSync(() => {
            host
              .querySelector<HTMLButtonElement>('button[aria-controls="reader-bookmarks"]')
              ?.click();
          });
        }
        expect(internalRendition.q._q.length).toBeGreaterThan(0);

        // Click Reader UI "Previous page" BEFORE rendition.q dequeues preserveCfi(ch3Cfi)!
        flushSync(() => {
          host.querySelector<HTMLButtonElement>('button[aria-label="Previous page"]')?.click();
        });

        releaseCh4Render!();
        await delayedCh4RenderPromise;
        await waitForCondition(() => {
          const frameDoc = host.querySelector('iframe')?.contentDocument;
          return Boolean(frameDoc?.body?.textContent?.includes('Chapter two active reading page'));
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 80));

        expect(
          host
            .querySelector('iframe')
            ?.contentDocument?.body?.textContent?.includes('Chapter two active reading page'),
        ).toBe(true);
        expect(host.textContent).toContain('Chapter Two');
        persisted = await getReadingState(bookId);
        expect(persisted?.cfi).toContain('/6/4!');
        expect(persisted?.xpath).toContain('DocFragment[2]');

        // 3. Reader UI TOC jump to Chapter Four -> viewport resize aborts it and Rendition.onResized queues _display(ch2Cfi) onto real rendition.q._q
        // -> before rendition.q dequeues onResized's correction, user clicks Reader UI "Next page" (Chapter 2 -> Chapter 3) -> delayed Chapter Four render finishes late.
        releaseCh4Render = null;
        delayedCh4RenderPromise = null;
        await openTocAndClickChapterFour();
        await waitForCondition(() => releaseCh4Render !== null);

        const viewportEl = host.querySelector<HTMLElement>('.reader-viewport')!;
        triggerTestViewportResize(viewportEl, 640, 720);
        expect(internalRendition.q._q.length).toBeGreaterThan(0);

        flushSync(() => {
          host.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
        });

        releaseCh4Render!();
        await delayedCh4RenderPromise;
        await waitForCondition(() => {
          const frameDoc = host.querySelector('iframe')?.contentDocument;
          return Boolean(
            frameDoc?.body?.textContent?.includes('Chapter three winning page turn destination'),
          );
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 80));

        expect(
          host
            .querySelector('iframe')
            ?.contentDocument?.body?.textContent?.includes(
              'Chapter three winning page turn destination',
            ),
        ).toBe(true);
        expect(host.textContent).toContain('Chapter Three');
        persisted = await getReadingState(bookId);
        expect(persisted?.cfi).toContain('/6/6!');
        expect(persisted?.xpath).toContain('DocFragment[3]');

        const prefsAfter = await getPreferences([`readerHistory:${bookId}`]);
        const historyAfter = parseLocationHistory(
          prefsAfter.get(`readerHistory:${bookId}`) ?? null,
        );
        expect(historyAfter[0]?.href).toContain('chapter-3.xhtml');
        expect(historyAfter.some((entry) => entry.href.includes('chapter-4'))).toBe(false);
      } finally {
        renderCh4Spy.mockRestore();
      }
    } finally {
      openSpy.mockRestore();
    }
  });
});
