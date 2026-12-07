// @vitest-environment jsdom

import { flushSync, mount, tick, unmount } from 'svelte';
import { compile, parse, type AST } from 'svelte/compiler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DatabaseModule from '../database/database';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as SessionModule from '../reader/session';
import type {
  ReaderLocation,
  ReaderLocationOrigin,
  ReaderSelection,
  TocItem,
} from '../reader/session';
import { annotationsPreferenceKey, bookmarksPreferenceKey } from '../reader/notes-backup';
import librarySource from './Library.svelte?raw';
import readerSource from './Reader.svelte?raw';

const mocks = vi.hoisted(() => {
  type OpenHandlers = {
    onRelocated: (location: ReaderLocation, origin: ReaderLocationOrigin) => void;
    onZoneTap: (zone: 'previous' | 'center' | 'next') => void;
    onSelection: (selection: ReaderSelection | null) => void;
    onKeydown: (event: KeyboardEvent) => void;
  };

  let latestHandlers: OpenHandlers | null = null;
  let tocItems: TocItem[] = [{ label: 'Chapter 1', href: 'ch1.xhtml', children: [] }];
  let visiblePassagesItems: ReaderSelection[] = [
    { cfi: 'epubcfi(/6/2!/4/2)', text: 'Opening passage on the current page.' },
  ];
  const displayImpl = vi.fn<(target?: string) => Promise<void>>(() => Promise.resolve());
  const getPreferencesMock = vi.fn<(keys: string[]) => Promise<Map<string, string>>>(() =>
    Promise.resolve(new Map()),
  );
  const setPreferencesMock = vi.fn<(entries: ReadonlyMap<string, string>) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const getBooksMock = vi.fn<() => Promise<DatabaseModule.BookRecord[]>>(async () => []);
  const getReadingStateMock = vi.fn<
    (bookId: string) => Promise<DatabaseModule.StoredReadingState | null>
  >(async () => null);
  const getSyncStatusMock = vi.fn(async () => ({
    pendingCount: 0,
    failedCount: 0,
    lastError: null,
    lastUpdatedAt: null,
  }));
  const verifyDownloadedEpubMock = vi.fn(async (path: string) => ({
    relativePath: path,
    webViewUrl: `blob:${path}`,
  }));

  class MockReaderSession {
    open = vi.fn(
      async (
        _container: HTMLElement,
        _initialCfi: string | null,
        _initialXPath: string | null,
        _initialPercentage: number | null,
        _appearance: unknown,
        onRelocated: OpenHandlers['onRelocated'],
        onZoneTap: OpenHandlers['onZoneTap'],
        onSelection: OpenHandlers['onSelection'],
        onKeydown: OpenHandlers['onKeydown'],
      ) => {
        latestHandlers = { onRelocated, onZoneTap, onSelection, onKeydown };
      },
    );
    destroy = vi.fn();
    next = vi.fn(() => Promise.resolve());
    previous = vi.fn(() => Promise.resolve());
    display = (target?: string) => displayImpl(target);
    displayCfi = vi.fn(() => Promise.resolve(true));
    displayServerLocation = vi.fn(() => Promise.resolve(true));
    displayServerPercentage = vi.fn(() => Promise.resolve(true));
    applyAppearance = vi.fn();
    updateHighlights = vi.fn();
    clearTextSelection = vi.fn();
    getVisiblePassages = vi.fn<() => ReaderSelection[]>(() => visiblePassagesItems);
    tableOfContents = vi.fn<() => TocItem[]>(() => tocItems);
    search = vi.fn(async () => [
      {
        cfi: 'epubcfi(/6/2!/4/2)',
        href: 'ch1.xhtml',
        spineIndex: 0,
        excerpt: 'Matching sentence inside chapter one.',
      },
    ]);
  }

  return {
    MockReaderSession,
    displayImpl,
    getPreferencesMock,
    setPreferencesMock,
    getBooksMock,
    getReadingStateMock,
    getSyncStatusMock,
    verifyDownloadedEpubMock,
    getHandlers: () => latestHandlers,
    setTocItems: (next: TocItem[]) => {
      tocItems = next;
    },
    setVisiblePassages: (next: ReaderSelection[]) => {
      visiblePassagesItems = next;
    },
  };
});

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({ connected: true, connectionType: 'wifi' })),
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
    exitApp: vi.fn(async () => undefined),
  },
}));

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
    getBooks: mocks.getBooksMock,
    getReadingState: mocks.getReadingStateMock,
    getSyncStatus: mocks.getSyncStatusMock,
  };
});

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    ...actual,
    bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
    cacheCover: vi.fn(async () => 'cover'),
    clearCoverCache: vi.fn(async () => undefined),
    clearDownloadedBooks: vi.fn(async () => undefined),
    cleanupInterruptedEpubDownloads: vi.fn(async () => undefined),
    deleteDownloadedEpub: vi.fn(async () => undefined),
    downloadEpub: vi.fn(async () => ({ relativePath: 'books/book-1.epub', size: 1024 })),
    listDownloadedEpubs: vi.fn(async () => null),
    verifyDownloadedEpub: (path: string) => mocks.verifyDownloadedEpubMock(path),
  };
});

import Library from './Library.svelte';
import Reader from './Reader.svelte';

type ExpectedPanelSpec = {
  panelId: string;
  titleId: string;
  heading: string;
  closeLabel: string;
  closeAriaText: string;
  closeHandler:
    | 'closeSettings'
    | 'closeToc'
    | 'closeJump'
    | 'closeSearch'
    | 'closeBookmarks'
    | 'closeAnnotations';
};

const EXPECTED_PANELS: readonly ExpectedPanelSpec[] = [
  {
    panelId: 'reader-appearance',
    titleId: 'reader-appearance-title',
    heading: "t('reader.appearance.title')",
    closeLabel: "t('reader.appearance.closeAriaLabel')",
    closeAriaText: 'Close reading appearance',
    closeHandler: 'closeSettings',
  },
  {
    panelId: 'reader-contents',
    titleId: 'reader-contents-title',
    heading: "t('reader.toc.title')",
    closeLabel: "t('reader.toc.closeAriaLabel')",
    closeAriaText: 'Close table of contents',
    closeHandler: 'closeToc',
  },
  {
    panelId: 'reader-jump',
    titleId: 'reader-jump-title',
    heading: "t('reader.jump.title')",
    closeLabel: "t('reader.jump.closeAriaLabel')",
    closeAriaText: 'Close go to page or percentage',
    closeHandler: 'closeJump',
  },
  {
    panelId: 'reader-search',
    titleId: 'reader-search-title',
    heading: "t('reader.search.title')",
    closeLabel: "t('reader.search.closeAriaLabel')",
    closeAriaText: 'Close book search',
    closeHandler: 'closeSearch',
  },
  {
    panelId: 'reader-bookmarks',
    titleId: 'reader-bookmarks-title',
    heading: "t('reader.bookmarks.title')",
    closeLabel: "t('reader.bookmarks.closeAriaLabel')",
    closeAriaText: 'Close bookmarks and history',
    closeHandler: 'closeBookmarks',
  },
  {
    panelId: 'reader-annotations',
    titleId: 'reader-annotations-title',
    heading: "t('reader.annotations.title')",
    closeLabel: "t('reader.annotations.closeAriaLabel')",
    closeAriaText: 'Close highlights and notes',
    closeHandler: 'closeAnnotations',
  },
];

function collectTemplateNodes(
  nodes: AST.Fragment['nodes'],
  visit: (node: AST.SvelteNode) => void,
): void {
  for (const node of nodes) {
    visit(node);
    if ('fragment' in node && node.fragment) {
      collectTemplateNodes(node.fragment.nodes, visit);
    }
    if (node.type === 'IfBlock') {
      collectTemplateNodes(node.consequent.nodes, visit);
      if (node.alternate) {
        collectTemplateNodes(node.alternate.nodes, visit);
      }
    } else if (node.type === 'EachBlock') {
      collectTemplateNodes(node.body.nodes, visit);
      if (node.fallback) {
        collectTemplateNodes(node.fallback.nodes, visit);
      }
    }
  }
}

function getStaticAttribute(
  element: AST.RegularElement | AST.Component,
  name: string,
): string | null {
  for (const attr of element.attributes) {
    if (attr.type === 'Attribute' && attr.name === name && Array.isArray(attr.value)) {
      const textChunk = attr.value[0];
      if (attr.value.length === 1 && textChunk?.type === 'Text') {
        return textChunk.data;
      }
    }
  }
  return null;
}

function significantNodes(nodes: AST.Fragment['nodes']): AST.Fragment['nodes'] {
  return nodes.filter((node) => !(node.type === 'Text' && node.data.trim() === ''));
}

async function settle(): Promise<void> {
  for (let index = 0; index < 12; index += 1) {
    await Promise.resolve();
  }
  await tick();
  flushSync();
}

function ensureElementAnimate(): void {
  if (typeof Element.prototype.animate !== 'function') {
    Element.prototype.animate = (() => {
      let canceled = false;
      const animation = {
        currentTime: 0,
        playState: 'finished',
        effect: null,
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
        cancel() {
          canceled = true;
        },
        finish() {},
      };
      queueMicrotask(() => {
        if (!canceled) animation.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
      });
      return animation as unknown as Animation;
    }) as typeof Element.prototype.animate;
  }
}

describe('Unified DialogShell headers, scroll containers, and focus behavior', () => {
  let target: HTMLDivElement;
  let mounted: Record<string, unknown> | null = null;

  beforeEach(() => {
    ensureElementAnimate();
    mocks.displayImpl.mockReset().mockResolvedValue(undefined);
    mocks.getPreferencesMock.mockReset().mockResolvedValue(new Map());
    mocks.setPreferencesMock.mockReset().mockResolvedValue(undefined);
    mocks.getBooksMock.mockReset().mockResolvedValue([]);
    mocks.getReadingStateMock.mockReset().mockResolvedValue(null);
    mocks.getSyncStatusMock.mockReset().mockResolvedValue({
      pendingCount: 0,
      failedCount: 0,
      lastError: null,
      lastUpdatedAt: null,
    });
    mocks.verifyDownloadedEpubMock.mockReset().mockImplementation(async (path: string) => ({
      relativePath: path,
      webViewUrl: `blob:${path}`,
    }));
    mocks.setTocItems([{ label: 'Chapter 1', href: 'ch1.xhtml', children: [] }]);
    mocks.setVisiblePassages([
      { cfi: 'epubcfi(/6/2!/4/2)', text: 'Opening passage on the current page.' },
    ]);
    target = document.createElement('div');
    document.body.replaceChildren(target);
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    target.remove();
    vi.restoreAllMocks();
  });

  it('compiles Reader.svelte and Library.svelte on DialogShell with flex headers and leaves alertdialogs untouched', () => {
    const readerAst = parse(readerSource, { filename: 'Reader.svelte', modern: true });
    const snippets: AST.SnippetBlock[] = [];
    const readerShells: AST.Component[] = [];
    const rawReaderDialogs: AST.RegularElement[] = [];

    collectTemplateNodes(readerAst.fragment.nodes, (node) => {
      if (node.type === 'SnippetBlock' && node.expression.name === 'readerPanelHeader') {
        snippets.push(node);
      }
      if (node.type === 'Component' && node.name === 'DialogShell') {
        readerShells.push(node);
      }
      if (
        node.type === 'RegularElement' &&
        node.name === 'div' &&
        getStaticAttribute(node, 'role') === 'dialog'
      ) {
        rawReaderDialogs.push(node);
      }
    });

    expect(snippets).toHaveLength(1);
    expect(rawReaderDialogs).toHaveLength(0);
    expect(readerShells).toHaveLength(EXPECTED_PANELS.length);

    const snippetBlock = snippets[0]!;
    const snippetSource = readerSource.slice(snippetBlock.start, snippetBlock.end);
    const paramNames = snippetBlock.parameters.map((param) =>
      param.type === 'Identifier' ? param.name : '',
    );
    expect(paramNames).toEqual(['titleId', 'heading', 'closeLabel', 'onClose']);

    const snippetChildren = significantNodes(snippetBlock.body.nodes);
    expect(snippetChildren).toHaveLength(1);
    const headerRow = snippetChildren[0] as AST.RegularElement;
    expect(headerRow.type).toBe('RegularElement');
    expect(headerRow.name).toBe('div');
    expect(getStaticAttribute(headerRow, 'class')).toContain('flex');
    expect(getStaticAttribute(headerRow, 'class')).toContain('justify-between');
    expect(
      significantNodes(headerRow.fragment.nodes).map((node) =>
        node.type === 'RegularElement' ? node.name : node.type,
      ),
    ).toEqual(['h2', 'button']);

    expect(snippetSource).not.toContain('absolute');
    expect(snippetSource).toContain('min-w-0 flex-1');
    expect(snippetSource).toContain('[overflow-wrap:anywhere]');
    expect(snippetSource).toContain('h-11 w-11 shrink-0');
    expect(snippetSource).toContain('onclick={onClose}');
    expect(snippetSource).toContain('aria-label={closeLabel}');
    expect(snippetSource).toContain("title={t('common.close')}");

    expect(readerShells.map((shell) => getStaticAttribute(shell, 'id'))).toEqual(
      EXPECTED_PANELS.map((panel) => panel.panelId),
    );

    for (const [index, spec] of EXPECTED_PANELS.entries()) {
      const shell = readerShells[index]!;
      const shellSource = readerSource.slice(shell.start, shell.end);
      expect(getStaticAttribute(shell, 'variant')).toBe('reader-sheet');
      expect(getStaticAttribute(shell, 'labelledBy')).toBe(spec.titleId);
      expect(shellSource).toContain(`onClose={${spec.closeHandler}}`);
      expect(shellSource).toContain('onOutroEnd={syncInteractiveReaderFocus}');
      expect(shellSource).toContain('readerPanelHeader');
      expect(shellSource).toContain(`'${spec.titleId}'`);
      expect(shellSource).toContain(spec.heading);
      expect(shellSource).toContain(spec.closeLabel);
    }

    const contentsShellSource = readerSource.slice(readerShells[1]!.start, readerShells[1]!.end);
    expect(contentsShellSource).toContain('bind:bodyElement={tocScrollContainer}');
    expect(contentsShellSource).toContain('scrollableBodyFocus={false}');
    expect(contentsShellSource).toContain('onBodyScroll={scheduleTocVirtualWindow}');
    expect(contentsShellSource).not.toContain('max-h-[55dvh]');

    const searchShellSource = readerSource.slice(readerShells[3]!.start, readerShells[3]!.end);
    expect(searchShellSource).toContain('bind:bodyElement={searchScrollContainer}');
    expect(searchShellSource).toContain('scrollableBodyFocus={false}');

    const bookmarksShellSource = readerSource.slice(readerShells[4]!.start, readerShells[4]!.end);
    expect(bookmarksShellSource).toContain('bind:bodyElement={bookmarksScrollContainer}');
    expect(bookmarksShellSource).toContain('scrollableBodyFocus={bookmarks.length === 0}');
    expect(bookmarksShellSource).toContain('onDialogFocusIn={handleBookmarksPanelFocusIn}');

    const annotationsShellSource = readerSource.slice(readerShells[5]!.start, readerShells[5]!.end);
    expect(annotationsShellSource).toContain('bind:bodyElement={annotationsScrollContainer}');
    expect(annotationsShellSource).toContain('scrollableBodyFocus={annotations.length === 0}');
    expect(annotationsShellSource).toContain('onDialogFocusIn={handleAnnotationsPanelFocusIn}');

    expect(readerSource).not.toContain('.reader-settings');

    const libraryAst = parse(librarySource, { filename: 'Library.svelte', modern: true });
    const libraryShells: AST.Component[] = [];
    const rawLibraryDialogs: AST.RegularElement[] = [];

    collectTemplateNodes(libraryAst.fragment.nodes, (node) => {
      if (node.type === 'Component' && node.name === 'DialogShell') {
        libraryShells.push(node);
      }
      if (
        node.type === 'RegularElement' &&
        node.name === 'div' &&
        getStaticAttribute(node, 'role') === 'dialog'
      ) {
        rawLibraryDialogs.push(node);
      }
    });

    expect(rawLibraryDialogs).toHaveLength(0);
    expect(libraryShells.map((shell) => getStaticAttribute(shell, 'labelledBy'))).toEqual([
      'book-actions-title',
      'sync-conflict-title',
      'library-settings-title',
    ]);
    expect(getStaticAttribute(libraryShells[1]!, 'width')).toBe('sm');
    expect(getStaticAttribute(libraryShells[1]!, 'ariaDescribedBy')).toBe(
      'sync-conflict-description',
    );

    expect(() =>
      compile(readerSource, { filename: 'Reader.svelte', generate: 'client' }),
    ).not.toThrow();
    expect(() =>
      compile(librarySource, { filename: 'Library.svelte', generate: 'client' }),
    ).not.toThrow();
    expect(readerSource).toContain('role="alertdialog"');
    expect(readerSource).toContain('id="reader-sync-confirm-title"');
  }, 20_000);

  it('mounts all five Reader panels inside .reader-overlay with pinned headers, single TOC scroll body, and virtualized Tab navigation', async () => {
    const virtualChapters: TocItem[] = Array.from({ length: 120 }, (_, idx) => ({
      label: `Chapter ${idx + 1}: Long Section Title`,
      href: `ch${idx + 1}.xhtml`,
      children: [],
    }));
    mocks.setTocItems(virtualChapters);
    mocks.getPreferencesMock.mockResolvedValue(
      new Map([
        [
          'readerBookmarks:book-panels',
          JSON.stringify([
            {
              id: 'epubcfi(/6/2!/4/2)|ch1.xhtml',
              cfi: 'epubcfi(/6/2!/4/2)',
              href: 'ch1.xhtml',
              percentage: 0.1,
              label: 'Saved bookmark 1',
              savedAt: '2026-11-20T00:00:00.000Z',
            },
          ]),
        ],
        [
          'readerAnnotations:book-panels',
          JSON.stringify([
            {
              id: 'ann-1',
              cfi: 'epubcfi(/6/2!/4/2)',
              excerpt: 'Highlighted excerpt text',
              note: 'Reader note',
              createdAt: '2026-11-20T00:00:00.000Z',
              updatedAt: '2026-11-20T00:00:00.000Z',
            },
          ]),
        ],
      ]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-book',
        bookId: 'book-panels',
        title: 'Panel Reflow Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    mocks.getHandlers()?.onRelocated(
      {
        cfi: 'epubcfi(/6/2!/4/2)',
        xpath: '/body/DocFragment[1]/body/p[1]',
        href: 'ch1.xhtml',
        percentage: 0.05,
        spineIndex: 0,
        pageIndex: 0,
        pageCount: 10,
      },
      'restore',
    );
    await settle();

    target
      .querySelector<HTMLButtonElement>('.reader-top-reveal[aria-label="Show reading controls"]')!
      .click();
    await settle();

    for (const spec of EXPECTED_PANELS) {
      const opener = target.querySelector<HTMLButtonElement>(`[aria-controls="${spec.panelId}"]`)!;
      expect(opener).not.toBeNull();
      opener.focus();
      opener.click();
      await settle();

      const overlay = target.querySelector<HTMLElement>('.reader-overlay')!;
      const dialog = overlay.querySelector<HTMLElement>(`#${spec.panelId}[role="dialog"]`)!;
      expect(dialog).not.toBeNull();
      expect(dialog.getAttribute('aria-labelledby')).toBe(spec.titleId);
      expect(dialog.classList.contains('dialog-card-reader-sheet')).toBe(true);

      const header = dialog.querySelector<HTMLElement>(':scope > .dialog-header')!;
      const body = dialog.querySelector<HTMLElement>(':scope > .dialog-body')!;
      expect(header.classList.contains('shrink-0')).toBe(true);
      expect(body.classList.contains('overflow-y-auto')).toBe(true);

      const heading = header.querySelector<HTMLElement>(`#${spec.titleId}`)!;
      const closeButton = header.querySelector<HTMLButtonElement>(
        `button[aria-label="${spec.closeAriaText}"]`,
      )!;
      expect(heading).not.toBeNull();
      expect(closeButton).not.toBeNull();
      expect(heading.parentElement).toBe(closeButton.parentElement);
      expect(heading.className).toContain('min-w-0');
      expect(heading.className).toContain('[overflow-wrap:anywhere]');
      expect(closeButton.classList.contains('absolute')).toBe(false);
      expect(closeButton.classList.contains('h-11')).toBe(true);
      expect(closeButton.classList.contains('w-11')).toBe(true);
      expect(closeButton.classList.contains('shrink-0')).toBe(true);
      if (spec.panelId === 'reader-contents') {
        expect(document.activeElement).toBe(
          body.querySelector<HTMLButtonElement>('[data-toc-index="0"][aria-current="location"]'),
        );
      } else {
        expect(document.activeElement).toBe(closeButton);
      }

      // Scrolling the body never moves the header controls inside the scroll container
      body.scrollTop = 240;
      body.dispatchEvent(new Event('scroll'));
      await settle();
      expect(body.contains(closeButton)).toBe(false);
      expect(body.contains(heading)).toBe(false);

      if (spec.panelId === 'reader-contents') {
        const nestedScrollables = body.querySelectorAll('.overflow-auto, .overflow-y-auto');
        expect(nestedScrollables).toHaveLength(0);

        Object.defineProperty(body, 'clientHeight', { configurable: true, value: 240 });
        body.scrollTop = 0;
        body.dispatchEvent(new Event('scroll'));
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        await settle();

        const initialRendered = body.querySelectorAll<HTMLButtonElement>('[data-toc-index]');
        expect(initialRendered.length).toBeLessThan(30);
        expect(body.querySelector('[data-toc-index="0"]')).not.toBeNull();
        expect(body.querySelector('[data-toc-index="119"]')).toBeNull();

        // Focus chapter 3 (index 2), scroll far down via .dialog-body so chapter 4 (index 3) unmounts
        // while chapter 3 stays pinned, then press ArrowDown to scroll & focus index 3 and Tab to wrap to Close.
        const focusedButton = body.querySelector<HTMLButtonElement>('[data-toc-index="2"]')!;
        focusedButton.focus();
        await settle();

        body.scrollTop = 2400;
        body.dispatchEvent(new Event('scroll'));
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        await settle();

        expect(document.activeElement).toBe(focusedButton);
        expect(body.querySelector('[data-toc-index="50"]')).not.toBeNull();
        expect(body.querySelector('[data-toc-index="3"]')).toBeNull();

        const arrowNext = new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        });
        focusedButton.dispatchEvent(arrowNext);
        await settle();

        expect(arrowNext.defaultPrevented).toBe(true);
        const nextRowButton = body.querySelector<HTMLButtonElement>('[data-toc-index="3"]');
        expect(nextRowButton).not.toBeNull();
        expect(document.activeElement).toBe(nextRowButton);
        expect(body.scrollTop).toBeLessThan(2400);

        const tabToClose = new KeyboardEvent('keydown', {
          key: 'Tab',
          bubbles: true,
          cancelable: true,
        });
        nextRowButton!.dispatchEvent(tabToClose);
        expect(tabToClose.defaultPrevented).toBe(true);
        expect(document.activeElement).toBe(closeButton);
      }

      closeButton.click();
      await settle();
      expect(target.querySelector(`#${spec.panelId}`)).toBeNull();
      expect(document.activeElement).toBe(opener);
    }
  });

  it('mounts Library actionMenuDialog and conflictDialog through DialogShell with pinned close headers and ARIA descriptions', async () => {
    const server = {
      id: 'server-1',
      displayName: 'Kavita',
      baseUrl: 'https://kavita.example',
      credentialRef: 'cred-1',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-09-01T00:00:00.000Z',
    };
    const removedDownloadedBook = {
      id: 'server-1:1:10',
      serverId: server.id,
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 10,
      title: 'Removed Offline Book With A Long Wrapping Title',
      author: 'Ursula K. Le Guin',
      series: null,
      descriptionHtml: null,
      format: 'epub' as const,
      pages: 100,
      pagesRead: 25,
      createdAt: '2026-09-01T00:00:00.000Z',
      lastReadAt: '2026-09-02T00:00:00.000Z',
      downloadPath: 'books/removed.epub',
      downloadStatus: 'available' as const,
      fileSize: 2048,
      remoteAvailable: false,
    };
    const conflictBook = {
      ...removedDownloadedBook,
      id: 'server-1:1:11',
      chapterId: 11,
      title: 'Diverged Reading Position Book',
      remoteAvailable: true,
    };

    mocks.getBooksMock.mockResolvedValue([removedDownloadedBook, conflictBook]);
    mocks.getReadingStateMock.mockImplementation(async (bookId: string) =>
      bookId === conflictBook.id
        ? {
            cfi: 'epubcfi(/6/4!/4/2)',
            xpath: '//body/p[2]',
            percentage: 0.25,
            localUpdatedAt: '2026-09-05T00:00:00.000Z',
            syncedLocalUpdatedAt: '2026-09-01T00:00:00.000Z',
            serverUpdatedAt: '2026-09-01T00:00:00.000Z',
            pendingSync: true,
            syncRevision: 3,
          }
        : null,
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        return new Response(
          JSON.stringify({
            libraryId: 1,
            seriesId: 1,
            volumeId: 1,
            chapterId: 11,
            pageNum: 80,
            bookScrollId: '//body/p[80]',
            lastModifiedUtc: '2026-09-08T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/Series/v2') {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    mounted = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerChange: vi.fn(),
        onServerDeleted: vi.fn(),
      },
    });
    await vi.waitFor(() => {
      expect(target.querySelectorAll('[data-book-actions]').length).toBeGreaterThanOrEqual(2);
    });
    await settle();

    // 1. Verify actionMenuDialog renders through DialogShell with pinned header and aria-describedby
    const removedActionsBtn = target.querySelector<HTMLButtonElement>(
      `[data-book-id="${removedDownloadedBook.id}"] [data-book-actions]`,
    )!;
    removedActionsBtn.focus();
    removedActionsBtn.click();
    await settle();

    const actionDialog = target.querySelector<HTMLElement>(
      '[role="dialog"][aria-labelledby="book-actions-title"]',
    )!;
    expect(actionDialog).not.toBeNull();
    expect(actionDialog.getAttribute('aria-describedby')).toBe('book-actions-removed-warning');
    expect(actionDialog.querySelector(':scope > .dialog-header.shrink-0')).not.toBeNull();
    expect(actionDialog.querySelector(':scope > .dialog-body.overflow-y-auto')).not.toBeNull();

    const closeActionMenuBtn = actionDialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Close book actions"]',
    )!;
    expect(document.activeElement).toBe(closeActionMenuBtn);
    closeActionMenuBtn.click();
    await settle();
    expect(target.querySelector('[aria-labelledby="book-actions-title"]')).toBeNull();

    // 2. Verify conflictDialog renders through DialogShell with width="sm" and pinned close button
    const conflictOpenBtn = target.querySelector<HTMLButtonElement>(
      `[data-book-id="${conflictBook.id}"] [data-book-open]`,
    )!;
    conflictOpenBtn.focus();
    conflictOpenBtn.click();
    await vi.waitFor(() => {
      expect(
        target.querySelector('[role="dialog"][aria-labelledby="sync-conflict-title"]'),
      ).not.toBeNull();
    });
    await settle();

    const conflictDialog = target.querySelector<HTMLElement>(
      '[role="dialog"][aria-labelledby="sync-conflict-title"]',
    )!;
    expect(conflictDialog.classList.contains('max-w-sm')).toBe(true);
    expect(conflictDialog.getAttribute('aria-describedby')).toBe('sync-conflict-description');
    const conflictHeader = conflictDialog.querySelector<HTMLElement>(':scope > .dialog-header')!;
    const conflictBody = conflictDialog.querySelector<HTMLElement>(':scope > .dialog-body')!;
    expect(conflictHeader.classList.contains('shrink-0')).toBe(true);
    expect(conflictBody.classList.contains('overflow-y-auto')).toBe(true);
    expect(conflictBody.querySelector('#sync-conflict-description')).not.toBeNull();

    const closeConflictBtn = conflictHeader.querySelector<HTMLButtonElement>(
      'button[aria-label="Close"]',
    )!;
    expect(closeConflictBtn).not.toBeNull();
    expect(document.activeElement).toBe(closeConflictBtn);

    closeConflictBtn.click();
    await settle();
    expect(target.querySelector('[aria-labelledby="sync-conflict-title"]')).toBeNull();
    expect(document.activeElement).toBe(conflictOpenBtn);
  });

  it('carries initiating opener through delayed Actions-to-conflict handoff, preserves newer focus when moved while opening, and falls back when virtualized out', async () => {
    const server = {
      id: 'server-1',
      displayName: 'Kavita',
      baseUrl: 'https://kavita.example',
      credentialRef: 'cred-1',
      kavitaVersion: '0.8.4',
      lastConnectedAt: '2026-09-01T00:00:00.000Z',
    };
    const catalogBooks: DatabaseModule.BookRecord[] = Array.from({ length: 60 }, (_, index) => ({
      id: `server-1:1:${index + 1}`,
      serverId: server.id,
      libraryId: 1,
      seriesId: index + 1,
      volumeId: index + 1,
      chapterId: index + 1,
      title: `Catalog Book ${String(index + 1).padStart(2, '0')}`,
      author: 'Ursula K. Le Guin',
      series: null,
      descriptionHtml: null,
      format: 'epub',
      pages: 100,
      pagesRead: index === 0 ? 25 : 0,
      createdAt: '2026-09-01T00:00:00.000Z',
      lastReadAt: index === 0 ? '2026-09-02T00:00:00.000Z' : null,
      downloadPath: index < 2 ? `books/book-${index + 1}.epub` : null,
      downloadStatus: index < 2 ? 'available' : 'none',
      fileSize: index < 2 ? 2048 : null,
      remoteAvailable: true,
    }));
    const conflictBook = catalogBooks[0]!;

    mocks.getBooksMock.mockResolvedValue(catalogBooks);
    mocks.getReadingStateMock.mockImplementation(async (bookId: string) =>
      bookId === conflictBook.id
        ? {
            cfi: 'epubcfi(/6/4!/4/2)',
            xpath: '//body/p[2]',
            percentage: 0.25,
            localUpdatedAt: '2026-09-05T00:00:00.000Z',
            syncedLocalUpdatedAt: '2026-09-01T00:00:00.000Z',
            serverUpdatedAt: '2026-09-01T00:00:00.000Z',
            pendingSync: true,
            syncRevision: 3,
          }
        : null,
    );

    const createDeferred = <T>() => {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const pendingProgressQueue: Array<ReturnType<typeof createDeferred<Response>>> = [];
    const resolveConflictProgress = () => {
      pendingProgressQueue.shift()?.resolve(
        new Response(
          JSON.stringify({
            libraryId: 1,
            seriesId: 1,
            volumeId: 1,
            chapterId: 1,
            pageNum: 80,
            bookScrollId: '//body/p[80]',
            lastModifiedUtc: '2026-09-08T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        const next = createDeferred<Response>();
        pendingProgressQueue.push(next);
        return next.promise;
      }
      if (url.pathname === '/api/Series/v2') {
        return Promise.resolve(
          new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });

    target.classList.add('app-stage');
    Object.defineProperty(target, 'clientHeight', { value: 500, configurable: true });

    mounted = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerChange: vi.fn(),
        onServerDeleted: vi.fn(),
      },
    });
    await vi.waitFor(() => {
      expect(target.querySelector('[data-book-index="0"] [data-book-actions]')).not.toBeNull();
    });
    await settle();

    // 1. Delayed Actions -> Open -> Conflict with unchanged focus restores the initiating Actions opener
    const firstActionsBtn = target.querySelector<HTMLButtonElement>(
      '[data-book-index="0"] [data-book-actions]',
    )!;
    firstActionsBtn.focus();
    firstActionsBtn.click();
    await settle();

    let openMenuBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"][aria-labelledby="book-actions-title"] button',
      ),
    ).find((button) => button.textContent?.includes('Open book'))!;
    openMenuBtn.focus();
    openMenuBtn.click();
    await settle();

    expect(target.querySelector('[aria-labelledby="book-actions-title"]')).toBeNull();
    await vi.waitFor(() => {
      expect(pendingProgressQueue.length).toBe(1);
    });
    expect(target.querySelector('[aria-labelledby="sync-conflict-title"]')).toBeNull();

    resolveConflictProgress();
    await vi.waitFor(() => {
      expect(
        target.querySelector('[role="dialog"][aria-labelledby="sync-conflict-title"]'),
      ).not.toBeNull();
    });
    await settle();

    target
      .querySelector<HTMLButtonElement>(
        '[role="dialog"][aria-labelledby="sync-conflict-title"] button[aria-label="Close"]',
      )!
      .click();
    await settle();
    expect(document.activeElement).toBe(firstActionsBtn);

    // 2. Delayed Actions -> Open -> Conflict when user moves focus while opening preserves newer focus
    const secondOpenBtn = target.querySelector<HTMLButtonElement>(
      '[data-book-index="1"] [data-book-open]',
    )!;
    firstActionsBtn.focus();
    firstActionsBtn.click();
    await settle();

    openMenuBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"][aria-labelledby="book-actions-title"] button',
      ),
    ).find((button) => button.textContent?.includes('Open book'))!;
    openMenuBtn.focus();
    openMenuBtn.click();

    // Move focus immediately while menu close + async open are in flight
    secondOpenBtn.focus();
    await settle();
    expect(document.activeElement).toBe(secondOpenBtn);
    await vi.waitFor(() => {
      expect(pendingProgressQueue.length).toBe(1);
    });

    resolveConflictProgress();
    await vi.waitFor(() => {
      expect(
        target.querySelector('[role="dialog"][aria-labelledby="sync-conflict-title"]'),
      ).not.toBeNull();
    });
    await settle();

    target
      .querySelector<HTMLButtonElement>(
        '[role="dialog"][aria-labelledby="sync-conflict-title"] button[aria-label="Close"]',
      )!
      .click();
    await settle();
    expect(document.activeElement).toBe(secondOpenBtn);

    // 3. Delayed Actions -> Open failure when user moves focus while opening preserves newer focus
    const searchInput = target.querySelector<HTMLInputElement>('#library-search')!;
    const verifyDeferred = createDeferred<{ relativePath: string; webViewUrl: string }>();
    mocks.verifyDownloadedEpubMock.mockImplementationOnce(() => verifyDeferred.promise);

    firstActionsBtn.focus();
    firstActionsBtn.click();
    await settle();

    openMenuBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"][aria-labelledby="book-actions-title"] button',
      ),
    ).find((button) => button.textContent?.includes('Open book'))!;
    openMenuBtn.focus();
    openMenuBtn.click();
    await settle();

    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);
    await vi.waitFor(() => {
      expect(pendingProgressQueue.length).toBe(1);
    });

    verifyDeferred.reject(new Error('corrupt epub'));
    pendingProgressQueue.shift()?.resolve(new Response('{}', { status: 500 }));
    await settle();
    expect(document.activeElement).toBe(searchInput);

    // 4. Delayed Actions -> Open -> Conflict when opener is removed by virtualization falls back to #library-results
    const virtualizedActionsBtn = target.querySelector<HTMLButtonElement>(
      '[data-book-index="0"] [data-book-actions]',
    )!;
    virtualizedActionsBtn.focus();
    virtualizedActionsBtn.click();
    await settle();

    openMenuBtn = Array.from(
      target.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"][aria-labelledby="book-actions-title"] button',
      ),
    ).find((button) => button.textContent?.includes('Open book'))!;
    openMenuBtn.focus();
    openMenuBtn.click();
    await settle();
    await vi.waitFor(() => {
      expect(pendingProgressQueue.length).toBe(1);
    });

    // Scroll far down so row 0 is virtualized out of the DOM while open is still pending
    const feed = target.querySelector<HTMLElement>('#library-results')!;
    expect(feed).not.toBeNull();
    vi.spyOn(feed, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, -target.scrollTop, 800, 12_000),
    );
    target.scrollTop = 9000;
    target.dispatchEvent(new Event('scroll'));
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    await settle();
    expect(virtualizedActionsBtn.isConnected).toBe(false);
    expect(target.querySelector('[data-book-index="0"]')).toBeNull();

    resolveConflictProgress();
    await vi.waitFor(() => {
      expect(
        target.querySelector('[role="dialog"][aria-labelledby="sync-conflict-title"]'),
      ).not.toBeNull();
    });
    await settle();

    target
      .querySelector<HTMLButtonElement>(
        '[role="dialog"][aria-labelledby="sync-conflict-title"] button[aria-label="Close"]',
      )!
      .click();
    await settle();
    expect(document.activeElement).toBe(feed);
    expect(document.activeElement?.id).toBe('library-results');
  });

  it('keeps #reader-contents .dialog-body non-tabbable while making empty overflowing #reader-annotations and long Book actions .dialog-body keyboard-focusable at scrollTop === 0', async () => {
    mocks.setTocItems(
      Array.from({ length: 40 }, (_, idx) => ({
        label: `Chapter ${idx + 1}`,
        href: `ch${idx + 1}.xhtml`,
        children: [],
      })),
    );
    mocks.setVisiblePassages([]);
    mocks.getPreferencesMock.mockResolvedValue(new Map());

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-empty-notes',
        bookId: 'book-empty-notes',
        title: 'Overflow Modal Test Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await settle();

    // 1. #reader-contents keeps scrollableBodyFocus={false} so .dialog-body adds zero Tab stops
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-contents"]')!.click();
    await settle();
    const tocBody = target.querySelector<HTMLElement>('#reader-contents .dialog-body')!;
    Object.defineProperty(tocBody, 'clientHeight', { value: 180, configurable: true });
    Object.defineProperty(tocBody, 'scrollHeight', { value: 960, configurable: true });
    window.dispatchEvent(new Event('resize'));
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    await settle();
    expect(tocBody.hasAttribute('tabindex')).toBe(false);
    expect(tocBody.hasAttribute('role')).toBe(false);
    target.querySelector<HTMLButtonElement>('[aria-label="Close table of contents"]')!.click();
    await settle();

    // 2. Empty #reader-annotations ("No highlights yet.") overflowing on a short viewport alternates Tab between Close and .dialog-body and scrolls via keyboard
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();
    const notesDialog = target.querySelector<HTMLElement>('#reader-annotations')!;
    const notesBody = notesDialog.querySelector<HTMLElement>('.dialog-body')!;
    const closeNotesBtn = notesDialog.querySelector<HTMLButtonElement>(
      '[aria-label="Close highlights and notes"]',
    )!;
    expect(
      notesBody.querySelectorAll(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href]',
      ),
    ).toHaveLength(0);

    Object.defineProperty(notesBody, 'clientHeight', { value: 90, configurable: true });
    Object.defineProperty(notesBody, 'scrollHeight', { value: 260, configurable: true });
    notesBody.scrollTop = 0;
    window.dispatchEvent(new Event('resize'));
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    await settle();

    expect(notesBody.getAttribute('tabindex')).toBe('0');
    expect(notesBody.getAttribute('role')).toBe('region');
    expect(notesBody.getAttribute('aria-labelledby')).toBe('reader-annotations-title');

    closeNotesBtn.focus();
    const shiftTabToBody = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    closeNotesBtn.dispatchEvent(shiftTabToBody);
    expect(shiftTabToBody.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(notesBody);

    const spaceOnBody = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    });
    notesBody.dispatchEvent(spaceOnBody);
    expect(spaceOnBody.defaultPrevented).toBe(true);
    expect(notesBody.scrollTop).toBe(79);

    const tabBackToClose = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    notesBody.dispatchEvent(tabBackToClose);
    expect(tabBackToClose.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeNotesBtn);

    await unmount(mounted);
    mounted = null;
    target.replaceChildren();

    // 3. Library Book actions with a long synopsis exposes .dialog-body immediately after Close book actions at scrollTop === 0 before Open book
    mocks.getBooksMock.mockResolvedValue([
      {
        id: 'server-1:1:100',
        serverId: 'server-1',
        libraryId: 1,
        seriesId: 10,
        volumeId: 10,
        chapterId: 100,
        title: 'Long Synopsis Volume',
        author: 'Ursula K. Le Guin',
        series: 'Hainish Cycle',
        descriptionHtml: `<p>${Array.from(
          { length: 20 },
          (_, idx) =>
            `Paragraph ${idx + 1}: Detailed archival synopsis text that overflows the modal body.`,
        ).join(' ')}</p>`,
        format: 'epub',
        pages: 320,
        pagesRead: 40,
        createdAt: '2026-11-20T00:00:00.000Z',
        downloadPath: 'books/long-synopsis.epub',
        downloadStatus: 'available',
        fileSize: 4096,
        lastReadAt: '2026-11-20T00:00:00.000Z',
        remoteAvailable: true,
      },
    ]);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    mounted = mount(Library, {
      target,
      props: {
        server: {
          id: 'server-1',
          displayName: 'Home Library',
          baseUrl: 'https://kavita.example.test',
          credentialRef: 'server_1_key',
          kavitaVersion: '0.8.4',
          lastConnectedAt: '2026-11-20T00:00:00.000Z',
        },
        apiKey: 'api-key',
        theme: 'cerberus',
        mode: 'light',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerChange: vi.fn(),
        onServerDeleted: vi.fn(),
      },
    });
    await vi.waitFor(() => {
      expect(target.querySelector('[data-book-actions]')).not.toBeNull();
    });
    await settle();

    target.querySelector<HTMLButtonElement>('[data-book-actions]')!.click();
    await settle();

    const bookActionsDialog = target.querySelector<HTMLElement>(
      '[role="dialog"][aria-labelledby="book-actions-title"]',
    )!;
    const bookActionsBody = bookActionsDialog.querySelector<HTMLElement>('.dialog-body')!;
    const closeBookActionsBtn = bookActionsDialog.querySelector<HTMLButtonElement>(
      'button[aria-label="Close book actions"]',
    )!;
    const openBookBtn = Array.from(
      bookActionsDialog.querySelectorAll<HTMLButtonElement>('button'),
    ).find((btn) => btn.textContent?.includes('Open book'))!;

    Object.defineProperty(bookActionsBody, 'clientHeight', { value: 220, configurable: true });
    Object.defineProperty(bookActionsBody, 'scrollHeight', { value: 780, configurable: true });
    bookActionsBody.scrollTop = 0;
    window.dispatchEvent(new Event('resize'));
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    await settle();

    expect(bookActionsBody.getAttribute('tabindex')).toBe('0');
    expect(bookActionsBody.getAttribute('role')).toBe('region');
    expect(bookActionsBody.getAttribute('aria-labelledby')).toBe('book-actions-title');
    expect(bookActionsBody.scrollTop).toBe(0);

    const focusables = Array.from(
      bookActionsDialog.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    );
    expect(focusables[0]).toBe(closeBookActionsBtn);
    expect(focusables[1]).toBe(bookActionsBody);
    expect(focusables[2]).toBe(openBookBtn);
  });

  it('omits .dialog-body tabindex on #reader-search and populated #reader-bookmarks / #reader-annotations while keeping empty #reader-bookmarks focusable', async () => {
    const bookId = 'book-populated-sheets';
    mocks.setVisiblePassages([]);
    mocks.getPreferencesMock.mockResolvedValue(
      new Map([
        [
          bookmarksPreferenceKey(bookId),
          JSON.stringify([
            {
              id: 'bm-1',
              cfi: 'epubcfi(/6/2!/4/2)',
              href: 'ch1.xhtml',
              percentage: 0.12,
              label: 'Chapter 1 bookmark',
              savedAt: '2026-11-20T00:00:00.000Z',
            },
          ]),
        ],
        [
          annotationsPreferenceKey(bookId),
          JSON.stringify([
            {
              id: 'note-1',
              cfi: 'epubcfi(/6/2!/4/2)',
              excerpt: 'Archived highlight passage',
              note: 'Saved note',
              href: 'ch1.xhtml',
              chapter: 'Chapter 1',
              percentage: 0.12,
              createdAt: '2026-11-20T00:00:00.000Z',
              updatedAt: '2026-11-20T00:00:00.000Z',
            },
          ]),
        ],
      ]),
    );

    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-populated-sheets',
        bookId,
        title: 'Virtualized Sheets Test Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await settle();

    // #reader-search keeps scrollableBodyFocus={false}
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-search"]')!.click();
    await settle();
    const searchBody = target.querySelector<HTMLElement>('#reader-search .dialog-body')!;
    Object.defineProperty(searchBody, 'clientHeight', { value: 160, configurable: true });
    Object.defineProperty(searchBody, 'scrollHeight', { value: 640, configurable: true });
    window.dispatchEvent(new Event('resize'));
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    await settle();
    expect(searchBody.hasAttribute('tabindex')).toBe(false);
    expect(searchBody.hasAttribute('role')).toBe(false);
    expect(searchBody.hasAttribute('data-scrollable-region')).toBe(false);
    target.querySelector<HTMLButtonElement>('[aria-label="Close book search"]')!.click();
    await settle();

    // Populated #reader-bookmarks omits .dialog-body tabindex
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await settle();
    const bookmarksBody = target.querySelector<HTMLElement>('#reader-bookmarks .dialog-body')!;
    Object.defineProperty(bookmarksBody, 'clientHeight', { value: 160, configurable: true });
    Object.defineProperty(bookmarksBody, 'scrollHeight', { value: 640, configurable: true });
    window.dispatchEvent(new Event('resize'));
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    await settle();
    expect(bookmarksBody.hasAttribute('tabindex')).toBe(false);
    expect(bookmarksBody.hasAttribute('role')).toBe(false);
    expect(bookmarksBody.hasAttribute('data-scrollable-region')).toBe(false);
    target.querySelector<HTMLButtonElement>('[aria-label="Close bookmarks and history"]')!.click();
    await settle();

    // Populated #reader-annotations omits .dialog-body tabindex even when filtered to zero visible matches
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-annotations"]')!.click();
    await settle();
    const annotationsBody = target.querySelector<HTMLElement>('#reader-annotations .dialog-body')!;
    Object.defineProperty(annotationsBody, 'clientHeight', { value: 160, configurable: true });
    Object.defineProperty(annotationsBody, 'scrollHeight', { value: 640, configurable: true });
    window.dispatchEvent(new Event('resize'));
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    await settle();
    expect(annotationsBody.hasAttribute('tabindex')).toBe(false);
    expect(annotationsBody.hasAttribute('role')).toBe(false);
    expect(annotationsBody.hasAttribute('data-scrollable-region')).toBe(false);

    const filterInput = target.querySelector<HTMLInputElement>('#reader-annotations-search')!;
    expect(filterInput).not.toBeNull();
    filterInput.value = 'unmatched-filter-query';
    filterInput.dispatchEvent(new Event('input', { bubbles: true }));
    window.dispatchEvent(new Event('resize'));
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    await settle();
    expect(annotationsBody.hasAttribute('tabindex')).toBe(false);
    expect(annotationsBody.hasAttribute('data-scrollable-region')).toBe(false);

    await unmount(mounted);
    mounted = null;
    target.replaceChildren();

    // Empty overflowing #reader-bookmarks remains keyboard-focusable
    mocks.getPreferencesMock.mockResolvedValue(new Map());
    mounted = mount(Reader, {
      target,
      props: {
        bookUrl: 'blob:test-empty-bookmarks',
        bookId: 'book-empty-bookmarks',
        title: 'Empty Bookmarks Test Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    target.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await settle();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-bookmarks"]')!.click();
    await settle();
    const emptyBookmarksBody = target.querySelector<HTMLElement>('#reader-bookmarks .dialog-body')!;
    Object.defineProperty(emptyBookmarksBody, 'clientHeight', { value: 90, configurable: true });
    Object.defineProperty(emptyBookmarksBody, 'scrollHeight', { value: 260, configurable: true });
    window.dispatchEvent(new Event('resize'));
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    await settle();
    expect(emptyBookmarksBody.getAttribute('tabindex')).toBe('0');
    expect(emptyBookmarksBody.getAttribute('role')).toBe('region');
    expect(emptyBookmarksBody.getAttribute('aria-labelledby')).toBe('reader-bookmarks-title');
  });
});
