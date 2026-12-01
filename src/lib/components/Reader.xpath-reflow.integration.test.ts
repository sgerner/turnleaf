// @vitest-environment jsdom

import type { Contents as EpubContents, Location } from 'epubjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { parseAppearance } from '../reader/appearance';
import type * as ThemesModule from '../themes/themes';
import {
  getPendingSync,
  getPreferences,
  getReadingState,
  reconcileBooks,
  saveServer,
  type BookRecord,
  type ServerConfig,
} from '../database/database';

const NON_RENDERED_TAGS = new Set([
  'title',
  'desc',
  'metadata',
  'defs',
  'symbol',
  'style',
  'script',
  'template',
]);

type ChapterFixture = {
  href: string;
  index: number;
  html: string;
  pagesAtDefault: number;
  pagesAtLarge: number;
  targets: Record<
    string,
    {
      xpath: string;
      pageAtDefault: number;
      pageAtLarge: number;
      svgOnlyPage?: boolean;
    }
  >;
};

const { epubHarness } = vi.hoisted(() => {
  const PAGE_WIDTH = 320;
  let chapters: ChapterFixture[] = [];
  let activeIndex = -1;
  let activePage = 1;
  let activeTotalPages = 1;
  let activeTargetCfi = '';
  let contentHooks: Array<(contents: EpubContents) => Promise<void> | void> = [];
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const mountedFrames: HTMLIFrameElement[] = [];
  const sectionStates = new Map<
    number,
    {
      loadedContents?: Element;
      loadedDoc?: Document;
      loadCalls: number;
      unloadCalls: number;
    }
  >();
  let activeView: {
    contents: EpubContents;
    displayed: boolean;
    expand: ReturnType<typeof vi.fn>;
    pane: { render: ReturnType<typeof vi.fn> };
    sectionIndex: number;
  } | null = null;

  const isLargeLayout = (doc: Document): boolean => {
    const css = doc.getElementById('epubjs-inserted-css-turnleaf')?.textContent ?? '';
    const sizeMatch = css.match(/font-size:\s*(\d+)px/);
    const fontSize = sizeMatch?.[1] ? Number(sizeMatch[1]) : 18;
    return fontSize >= 28;
  };

  const computeTotalPages = (doc: Document, chapter: ChapterFixture): number =>
    isLargeLayout(doc) ? chapter.pagesAtLarge : chapter.pagesAtDefault;

  const computePageForCfi = (doc: Document, chapter: ChapterFixture, cfi: string): number => {
    const entry = chapter.targets[cfi];
    if (!entry) return 1;
    return isLargeLayout(doc) ? entry.pageAtLarge : entry.pageAtDefault;
  };

  const cfiForNode = (chapter: ChapterFixture, node: Node): string => {
    const element =
      node.nodeType === 1 ? (node as Element) : ((node as Text).parentElement ?? null);
    if (!element) return `epubcfi(/6/${(chapter.index + 1) * 2}!/4)`;
    const id = element.getAttribute('id') ?? element.parentElement?.getAttribute('id') ?? '';
    for (const [cfi, meta] of Object.entries(chapter.targets)) {
      if (id && cfi.includes(`[${id}]`)) return cfi;
      if (element.tagName.toLowerCase() === 'p') {
        const siblings = [...(element.parentElement?.children ?? [])].filter(
          (sibling) => sibling.localName.toLowerCase() === 'p',
        );
        const pIdx = siblings.indexOf(element) + 1;
        if (meta.xpath.endsWith(`/p[${pIdx}]`)) return cfi;
      }
    }
    return `epubcfi(/6/${(chapter.index + 1) * 2}!/4)`;
  };

  const nodeForCfi = (doc: Document, chapter: ChapterFixture, cfi: string): Element | null => {
    const idMatch = cfi.match(/\[([A-Za-z0-9_-]+)\]/);
    if (idMatch?.[1]) {
      const byId = doc.getElementById(idMatch[1]);
      if (byId) return byId;
    }
    const meta = chapter.targets[cfi];
    if (meta) {
      const pMatch = meta.xpath.match(/\/p\[(\d+)\]$/);
      if (pMatch?.[1]) {
        const paragraphs = doc.querySelectorAll('section > p, body > p');
        return paragraphs[Number(pMatch[1]) - 1] ?? null;
      }
    }
    return doc.body;
  };

  const emit = (event: string, ...args: unknown[]) => {
    for (const callback of listeners.get(event) ?? []) {
      callback(...args);
    }
  };

  const emitRelocated = (chapter: ChapterFixture, requestedCfi?: string) => {
    const sectionRootCfi = `epubcfi(/6/${(chapter.index + 1) * 2}!/4)`;
    let startCfi = sectionRootCfi;
    if (requestedCfi && chapter.targets[requestedCfi]) {
      startCfi = chapter.targets[requestedCfi].svgOnlyPage ? sectionRootCfi : requestedCfi;
    } else {
      const matchingEntry = Object.entries(chapter.targets).find(([cfi, entry]) => {
        if (entry.svgOnlyPage) return false;
        const page = activeView?.contents.document
          ? computePageForCfi(activeView.contents.document, chapter, cfi)
          : entry.pageAtDefault;
        return page === activePage;
      });
      if (matchingEntry) startCfi = matchingEntry[0];
    }
    const loc = {
      start: {
        cfi: startCfi,
        href: chapter.href,
        index: chapter.index,
        percentage: (activePage - 1) / Math.max(1, activeTotalPages),
        displayed: {
          page: activePage,
          total: activeTotalPages,
        },
      },
    } as Location;
    rendition.location = loc;
    emit('relocated', loc);
  };

  const mountChapterView = async (chapter: ChapterFixture) => {
    activeView = null;
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    mountedFrames.push(frame);
    const doc = frame.contentDocument!;
    doc.open();
    doc.write(chapter.html);
    doc.close();

    const resizeCheck = vi.fn(() => {
      if (activeView?.sectionIndex === chapter.index) {
        activeTotalPages = computeTotalPages(doc, chapter);
      }
    });

    const contents = {
      document: doc,
      window: frame.contentWindow!,
      sectionIndex: chapter.index,
      resizeCheck,
      cfiFromRange: vi.fn((range: Range) => {
        const start = range.startContainer;
        let cur: Element | null = start.nodeType === 1 ? (start as Element) : start.parentElement;
        while (cur && cur !== doc.body) {
          if (NON_RENDERED_TAGS.has(cur.localName.toLowerCase())) {
            return 'epubcfi(/6/99!/invalid-non-rendered)';
          }
          cur = cur.parentElement;
        }
        return cfiForNode(chapter, start);
      }),
      cfiFromNode: vi.fn((node: Node) => cfiForNode(chapter, node)),
      range: vi.fn((cfi: string) => {
        if (cfi.includes('invalid-non-rendered')) return null;
        const sectionPrefix = `epubcfi(/6/${(chapter.index + 1) * 2}!`;
        if (!cfi.startsWith(sectionPrefix)) return null;
        const targetEl = nodeForCfi(doc, chapter, cfi);
        if (!targetEl) return null;
        const range = doc.createRange();
        if (targetEl === doc.body) {
          range.selectNodeContents(doc.body);
        } else {
          range.setStart(targetEl, 0);
          range.collapse(true);
        }
        return range;
      }),
      locationOf: vi.fn(async (cfi: string) => ({
        left: (computePageForCfi(doc, chapter, cfi) - 1) * PAGE_WIDTH,
        top: 0,
      })),
    } as unknown as EpubContents;

    activeView = {
      contents,
      displayed: true,
      expand: vi.fn(() => {
        activeTotalPages = computeTotalPages(doc, chapter);
      }),
      pane: { render: vi.fn() },
      sectionIndex: chapter.index,
    };

    for (const hook of contentHooks) {
      await hook(contents);
    }
    activeTotalPages = computeTotalPages(doc, chapter);
  };

  const viewsCollection = {
    forEach(callback: (view: NonNullable<typeof activeView>) => void) {
      if (activeView) callback(activeView);
    },
  };

  const rendition = {
    location: undefined as Location | undefined,
    hooks: {
      content: {
        register: vi.fn((hook: (contents: EpubContents) => Promise<void> | void) => {
          contentHooks.push(hook);
        }),
      },
      unloaded: {
        register: vi.fn(),
      },
    },
    on: vi.fn((event: string, callback: (...args: unknown[]) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(callback);
      listeners.set(event, set);
    }),
    off: vi.fn((event: string, callback: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(callback);
    }),
    started: Promise.resolve(),
    themes: { register: vi.fn(), select: vi.fn() },
    annotations: { highlight: vi.fn(), remove: vi.fn() },
    views: vi.fn(() => viewsCollection),
    getContents: vi.fn(() => (activeView ? [activeView.contents] : [])),
    getRange: vi.fn((cfi: string) => {
      const range = activeView?.contents.range(cfi);
      if (!range) throw new Error(`Unresolved CFI: ${cfi}`);
      return range;
    }),
    currentLocation: vi.fn(() => rendition.location),
    display: vi.fn(async (target?: string) => {
      if (!target) {
        const first = chapters[0]!;
        activeIndex = 0;
        await mountChapterView(first);
        activePage = 1;
        activeTargetCfi = '';
        emitRelocated(first);
        return;
      }
      const byHref = chapters.find((chapter) => chapter.href === target);
      if (byHref) {
        if (activeIndex !== byHref.index || !activeView) {
          activeIndex = byHref.index;
          await mountChapterView(byHref);
        }
        activeTotalPages = computeTotalPages(activeView!.contents.document, byHref);
        activePage = 1;
        activeTargetCfi = '';
        emitRelocated(byHref);
        return;
      }
      if (target.startsWith('epubcfi(')) {
        const spineMatch = target.match(/^epubcfi\(\/6\/(\d+)/);
        const chapterIdx = spineMatch?.[1] ? Number(spineMatch[1]) / 2 - 1 : activeIndex;
        const chapter = chapters[chapterIdx];
        if (!chapter) throw new Error(`Unknown CFI chapter: ${target}`);
        if (activeIndex !== chapter.index || !activeView) {
          activeIndex = chapter.index;
          await mountChapterView(chapter);
        }
        activeTotalPages = computeTotalPages(activeView!.contents.document, chapter);
        activePage = computePageForCfi(activeView!.contents.document, chapter, target);
        activeTargetCfi = target;
        emitRelocated(chapter, target);
      }
    }),
    next: vi.fn(async () => {
      const current = chapters[activeIndex];
      if (!current || !activeView) return;
      activeTotalPages = computeTotalPages(activeView.contents.document, current);
      if (activePage < activeTotalPages) {
        activePage += 1;
        activeTargetCfi = '';
        emitRelocated(current);
      } else if (activeIndex + 1 < chapters.length) {
        const nextChapter = chapters[activeIndex + 1]!;
        activeIndex = nextChapter.index;
        await mountChapterView(nextChapter);
        activePage = 1;
        activeTargetCfi = '';
        emitRelocated(nextChapter);
      }
    }),
    prev: vi.fn(async () => {
      const current = chapters[activeIndex];
      if (!current || !activeView) return;
      if (activePage > 1) {
        activePage -= 1;
        activeTargetCfi = '';
        emitRelocated(current);
      }
    }),
    resize: vi.fn((_width: number, _height: number, epubcfi?: string) => {
      const current = chapters[activeIndex];
      if (!current || !activeView) return;
      activeTotalPages = computeTotalPages(activeView.contents.document, current);
      const cfiToKeep = epubcfi ?? activeTargetCfi;
      if (cfiToKeep) {
        activePage = computePageForCfi(activeView.contents.document, current, cfiToKeep);
      }
      emit('resized', { width: _width, height: _height }, epubcfi);
      emitRelocated(current, cfiToKeep || undefined);
    }),
    destroy: vi.fn(() => {
      contentHooks = [];
      activeView = null;
      activeIndex = -1;
      rendition.location = undefined;
    }),
  };

  const book = {
    renderTo: vi.fn(() => rendition),
    destroy: vi.fn(),
    load: vi.fn(async (url: string): Promise<Document> => {
      const found = chapters.find((chapter) => chapter.href === url);
      if (!found) throw new Error(`Unknown section url: ${url}`);
      return new DOMParser().parseFromString(found.html, 'application/xhtml+xml');
    }),
    spine: {
      each: vi.fn((visit: (section: Record<string, unknown>) => void) => {
        for (const chapter of chapters) {
          let state = sectionStates.get(chapter.index);
          if (!state) {
            state = { loadCalls: 0, unloadCalls: 0 };
            sectionStates.set(chapter.index, state);
          }
          const sectionState = state;
          visit({
            href: chapter.href,
            index: chapter.index,
            get contents() {
              return sectionState.loadedContents;
            },
            get document() {
              return sectionState.loadedDoc;
            },
            load: async (request: (url: string) => Promise<Document>) => {
              sectionState.loadCalls += 1;
              const xml = await request(chapter.href);
              sectionState.loadedDoc = xml;
              sectionState.loadedContents = xml.documentElement;
              return xml.documentElement;
            },
            unload: () => {
              sectionState.unloadCalls += 1;
              delete sectionState.loadedContents;
              delete sectionState.loadedDoc;
            },
          });
        }
      }),
    },
    navigation: {
      toc: [
        { label: 'Chapter 1', href: 'chapter-1.xhtml' },
        { label: 'Chapter 2', href: 'chapter-2.xhtml' },
      ],
    },
  };

  return {
    epubHarness: {
      book,
      rendition,
      getActiveDocument: () => activeView?.contents.document ?? null,
      getSectionStats: (index: number) =>
        sectionStates.get(index) ?? { loadCalls: 0, unloadCalls: 0 },
      configure(nextChapters: ChapterFixture[]) {
        chapters = nextChapters;
        activeIndex = -1;
        activePage = 1;
        activeTotalPages = 1;
        activeTargetCfi = '';
        contentHooks = [];
        listeners.clear();
        sectionStates.clear();
        activeView = null;
        rendition.location = undefined;
        rendition.display.mockClear();
        rendition.resize.mockClear();
        book.load.mockClear();
      },
      cleanupFrames() {
        for (const frame of mountedFrames.splice(0)) {
          frame.remove();
        }
      },
    },
  };
});

vi.mock('epubjs', () => ({ default: vi.fn(() => epubHarness.book) }));

let networkConnected = true;
const networkListeners = new Set<
  (status: { connected: boolean; connectionType: string }) => void
>();

function setNetworkConnected(connected: boolean): void {
  networkConnected = connected;
  const status = {
    connected,
    connectionType: connected ? 'wifi' : 'none',
  };
  for (const listener of networkListeners) {
    listener(status);
  }
  window.dispatchEvent(new Event(connected ? 'online' : 'offline'));
}

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: networkConnected,
      connectionType: networkConnected ? 'wifi' : 'none',
    })),
    addListener: vi.fn(
      async (
        event: string,
        listener: (status: { connected: boolean; connectionType: string }) => void,
      ) => {
        if (event === 'networkStatusChange') networkListeners.add(listener);
        return {
          remove: async () => {
            networkListeners.delete(listener);
          },
        };
      },
    ),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({
      remove: async () => {},
    })),
    exitApp: vi.fn(async () => {}),
  },
}));

vi.mock('../downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: class EpubTransferError extends Error {},
  bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
  cacheCover: vi.fn(async () => 'cover'),
  clearCoverCache: vi.fn(async () => {}),
  clearDownloadedBooks: vi.fn(async () => {}),
  cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
  deleteDownloadedEpub: vi.fn(async () => {}),
  downloadEpub: vi.fn(async () => ({ relativePath: 'books/book-1.epub', size: 2048 })),
  listDownloadedEpubs: vi.fn(async () => null),
  verifyDownloadedEpub: vi.fn(async (path: string) => ({
    relativePath: path,
    webViewUrl: `blob:${path}`,
  })),
}));

vi.mock('../native/credentials', () => ({
  saveApiKey: vi.fn(async () => {}),
  removeApiKey: vi.fn(async () => {}),
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length(): number {
    return this.values.size;
  }
  clear(): void {
    this.values.clear();
  }
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

const server: ServerConfig = {
  id: 'server-1',
  displayName: 'Kavita',
  baseUrl: 'https://kavita.example',
  credentialRef: 'cred-1',
  kavitaVersion: '0.8.0',
  lastConnectedAt: '2026-09-01T00:00:00.000Z',
};

const seededBook: BookRecord = {
  id: 'server-1:1:10',
  serverId: server.id,
  libraryId: 1,
  seriesId: 1,
  volumeId: 1,
  chapterId: 10,
  title: 'Illustrated Atlas',
  author: 'Turnleaf Press',
  series: 'Atlas Series',
  descriptionHtml: null,
  format: 'epub',
  pages: 10,
  pagesRead: 0,
  createdAt: '2026-09-01T00:00:00.000Z',
  lastReadAt: null,
  downloadPath: 'books/book-1.epub',
  downloadStatus: 'available',
  fileSize: 2048,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function waitForCondition(check: () => boolean | Promise<boolean>, timeoutMs = 2_500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(await check()).toBe(true);
}

describe('Integrated Library + Reader + ReaderSession XPath restore and #291 appearance reflow persistence', () => {
  const mountedInstances: Array<Record<string, unknown>> = [];
  const containers: HTMLElement[] = [];

  beforeEach(async () => {
    networkConnected = true;
    networkListeners.clear();
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: new MemoryStorage(),
    });
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      get: () => networkConnected,
    });
    if (typeof Element.prototype.animate !== 'function') {
      Element.prototype.animate = (() => {
        const anim = {
          currentTime: 0,
          playState: 'running',
          effect: null,
          onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
          cancel() {
            anim.playState = 'idle';
          },
          finish() {
            anim.playState = 'finished';
          },
        };
        queueMicrotask(() => {
          if (anim.playState !== 'idle') {
            anim.playState = 'finished';
            anim.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
          }
        });
        return anim as unknown as Animation;
      }) as typeof Element.prototype.animate;
    }

    epubHarness.configure([
      {
        href: 'chapter-1.xhtml',
        index: 0,
        pagesAtDefault: 3,
        pagesAtLarge: 5,
        html: `<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body>
          <section>
            <p id="ch1-p1">Chapter one opening prose.</p>
            <p id="ch1-p2">Chapter one middle prose.</p>
            <figure id="map-plate">
              <svg viewBox="0 0 200 120">
                <title>World Map Metadata Title</title>
                <desc>World Map Metadata Description</desc>
                <rect width="200" height="120" />
              </svg>
            </figure>
          </section>
        </body></html>`,
        targets: {
          'epubcfi(/6/2!/4/2/2[ch1-p1])': {
            xpath: '//body/DocFragment[1]/body/section[1]/p[1]',
            pageAtDefault: 1,
            pageAtLarge: 1,
          },
          'epubcfi(/6/2!/4/2/4[ch1-p2])': {
            xpath: '//body/DocFragment[1]/body/section[1]/p[2]',
            pageAtDefault: 2,
            pageAtLarge: 3,
          },
          'epubcfi(/6/2!/4/2/6[map-plate])': {
            xpath: '//body/DocFragment[1]/body/section[1]/figure[1]',
            pageAtDefault: 3,
            pageAtLarge: 5,
            svgOnlyPage: true,
          },
        },
      },
      {
        href: 'chapter-2.xhtml',
        index: 1,
        pagesAtDefault: 2,
        pagesAtLarge: 4,
        html: `<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body>
          <section>
            <p id="ch2-p1">Chapter two opening passage.</p>
            <p id="ch2-p2">Chapter two reflowed second passage.</p>
          </section>
        </body></html>`,
        targets: {
          'epubcfi(/6/4!/4/2/2[ch2-p1])': {
            xpath: '//body/DocFragment[2]/body/section[1]/p[1]',
            pageAtDefault: 1,
            pageAtLarge: 1,
          },
          'epubcfi(/6/4!/4/2/4[ch2-p2])': {
            xpath: '//body/DocFragment[2]/body/section[1]/p[2]',
            pageAtDefault: 2,
            pageAtLarge: 2,
          },
        },
      },
    ]);

    await saveServer(server);
    await reconcileBooks(server.id, [seededBook]);
  });

  afterEach(async () => {
    while (mountedInstances.length > 0) {
      const instance = mountedInstances.pop();
      if (instance) await unmount(instance);
    }
    while (containers.length > 0) {
      containers.pop()?.remove();
    }
    epubHarness.cleanupFrames();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('restores rendered-node XPath anchors, preflights broken sync XPaths, reflows through #291 coalesced appearance controls, and persists local progress offline', async () => {
    const resizeObservers: Array<{
      callback: ResizeObserverCallback;
      elements: Set<Element>;
    }> = [];
    class TestResizeObserver {
      private readonly record: { callback: ResizeObserverCallback; elements: Set<Element> };
      constructor(callback: ResizeObserverCallback) {
        this.record = { callback, elements: new Set() };
        resizeObservers.push(this.record);
      }
      observe(element: Element): void {
        this.record.elements.add(element);
      }
      unobserve(element: Element): void {
        this.record.elements.delete(element);
      }
      disconnect(): void {
        this.record.elements.clear();
      }
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    let remotePayload = {
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 10,
      pageNum: 0,
      bookScrollId: '//body/DocFragment[1]/body/section[1]/figure[1]',
      lastModifiedUtc: '2026-09-10T00:00:00.000Z',
    };
    const progressUploads: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Reader/get-progress') {
        return jsonResponse(remotePayload);
      }
      if (url.pathname === '/api/Reader/progress') {
        if (typeof init?.body === 'string') {
          progressUploads.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse([
          { id: 1, libraryId: 1, name: seededBook.title, format: 3, pages: 10, pagesRead: 0 },
        ]);
      }
      if (url.pathname === '/api/Series/series-detail') {
        return jsonResponse({
          volumes: [
            {
              id: 1,
              chapters: [
                {
                  id: 10,
                  volumeId: 1,
                  title: seededBook.title,
                  titleName: seededBook.title,
                  pages: 10,
                  pagesRead: 0,
                  format: 3,
                  files: [{ id: 1, format: 3, extension: '.epub', bytes: 2048 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Image/series-cover') {
        return new Response(new Blob(['cover']), { status: 200 });
      }
      return jsonResponse({});
    });

    const Library = (await import('./Library.svelte')).default;
    const target = document.createElement('div');
    target.className = 'app-stage';
    document.body.appendChild(target);
    containers.push(target);

    const instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'light',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onChangeServerAddress: vi.fn(),
      },
    });
    mountedInstances.push(instance);

    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    // 1. Open book from remote SVG <figure> XPath: skips <title>/<desc>, anchors on <figure> (page 3 of 3),
    // and persists resolved local CFI without queueing an upload.
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('.reader-shell')));
    await waitForCondition(async () => {
      const state = await getReadingState(seededBook.id);
      return state?.cfi === 'epubcfi(/6/2!/4/2/6[map-plate])' && !state.pendingSync;
    });

    expect(await getPendingSync(server.id)).toEqual([]);
    expect(progressUploads).toEqual([]);
    expect(
      epubHarness.getActiveDocument()?.querySelectorAll('#epubjs-inserted-css-turnleaf'),
    ).toHaveLength(1);

    // 2. Coalesced #291 appearance slider burst + publisherStyles toggle + margin resize preserves the
    // rendered <figure> XPath anchor as Chapter 1 reflows from 3 pages to 5 pages (page 5 of 5).
    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')!.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    flushSync();

    const fontSizeInput = target.querySelector<HTMLInputElement>(
      '#reader-appearance input[aria-label="Text size"]',
    )!;
    const lineHeightInput = target.querySelector<HTMLInputElement>(
      '#reader-appearance input[aria-label="Line height"]',
    )!;
    const marginInput = target.querySelector<HTMLInputElement>(
      '#reader-appearance input[aria-label="Page margins"]',
    )!;
    const paragraphSpacingInput = target.querySelector<HTMLInputElement>(
      '#reader-appearance input[aria-label="Paragraph spacing"]',
    )!;

    for (const size of [22, 28, 34]) {
      fontSizeInput.value = String(size);
      fontSizeInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    lineHeightInput.value = '2.0';
    lineHeightInput.dispatchEvent(new Event('input', { bubbles: true }));
    marginInput.value = '44';
    marginInput.dispatchEvent(new Event('input', { bubbles: true }));
    paragraphSpacingInput.value = '1.0';
    paragraphSpacingInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const publisherCheckbox = Array.from(
      target.querySelectorAll<HTMLLabelElement>('#reader-appearance label'),
    )
      .find((label) => label.textContent?.includes('Respect publisher formatting'))!
      .querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    publisherCheckbox.checked = false;
    publisherCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    expect(
      target.querySelector<HTMLElement>('.reader-shell')?.style.getPropertyValue('--reader-margin'),
    ).toBe('44px');
    expect(
      epubHarness.getActiveDocument()?.querySelectorAll('#epubjs-inserted-css-turnleaf'),
    ).toHaveLength(1);
    expect(
      epubHarness.getActiveDocument()?.getElementById('epubjs-inserted-css-turnleaf')?.textContent,
    ).toContain('font-size: 34px !important;');

    // Simulate outer --reader-margin ResizeObserver firing on the viewport
    const viewportEl = target.querySelector<HTMLElement>('.reader-viewport')!;
    const readerResizeObserver = resizeObservers.find((entry) => entry.elements.has(viewportEl));
    readerResizeObserver?.callback(
      [{ contentRect: { width: 292, height: 640 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    expect(epubHarness.rendition.resize).toHaveBeenLastCalledWith(
      292,
      640,
      'epubcfi(/6/2!/4/2/6[map-plate])',
    );
    await waitForCondition(() => document.title.includes('Chapter 1 · page 5'));
    expect(await getReadingState(seededBook.id)).toMatchObject({
      cfi: 'epubcfi(/6/2!/4/2/6[map-plate])',
      pendingSync: false,
    });

    // Close appearance subpanel, close reader, and verify offline reopen restores the persisted
    // XPath-anchored CFI on Chapter 1 · page 5 directly under the #291 34px / 44px margin layout.
    target.querySelector<HTMLButtonElement>('.reader-panel-backdrop')!.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    setNetworkConnected(false);
    flushSync();
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('.reader-shell')));
    await waitForCondition(() => document.title.includes('Chapter 1 · page 5'));
    expect(
      target.querySelector<HTMLElement>('.reader-shell')?.style.getPropertyValue('--reader-margin'),
    ).toBe('44px');
    expect(
      epubHarness.getActiveDocument()?.getElementById('epubjs-inserted-css-turnleaf')?.textContent,
    ).toContain('font-size: 34px !important;');
    setNetworkConnected(true);
    flushSync();

    // 3. Mid-session sync with a broken Chapter 2 XPath preflights and unloads Chapter 2 without
    // calling rendition.display('chapter-2.xhtml'), keeping Page 5 of Chapter 1 and saved local CFI.
    remotePayload = {
      ...remotePayload,
      pageNum: 0,
      bookScrollId: '//body/DocFragment[2]/body/section[1]/p[99]',
      lastModifiedUtc: '2026-09-11T00:00:00.000Z',
    };
    epubHarness.rendition.display.mockClear();

    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Sync latest reading position"]')!.click();
    await waitForCondition(() =>
      Boolean(target.querySelector('[role="alertdialog"]')?.textContent?.includes('Go to latest')),
    );
    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((button) => button.textContent?.includes('Go to latest position'))!
      .click();

    await waitForCondition(() =>
      Boolean(
        target
          .querySelector('[role="alertdialog"]')
          ?.textContent?.includes('Kavita’s latest reading position could not be opened.'),
      ),
    );
    expect(epubHarness.getSectionStats(1)).toEqual({ loadCalls: 1, unloadCalls: 1 });
    expect(epubHarness.rendition.display).not.toHaveBeenCalled();
    expect(await getReadingState(seededBook.id)).toMatchObject({
      cfi: 'epubcfi(/6/2!/4/2/6[map-plate])',
      pendingSync: false,
    });

    Array.from(target.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
      .find((button) => button.textContent?.trim() === 'Dismiss')!
      .click();
    flushSync();

    // 4. Turn pages forward into Chapter 2 prose under the #291 34px layout (4 pages in Chapter 2),
    // adjust Text size slider (34 -> 30 via deferred input), close reader, and reopen offline.
    setNetworkConnected(false);
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Next page"]')!.click();
    await waitForCondition(() => document.title.includes('Chapter 2 · page 1'));

    target.querySelector<HTMLButtonElement>('[aria-label="Next page"]')!.click();
    await waitForCondition(() => document.title.includes('Chapter 2 · page 2'));

    target.querySelector<HTMLButtonElement>('[aria-label="Show reading controls"]')?.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-controls="reader-appearance"]')!.click();
    flushSync();
    const reopenedFontInput = target.querySelector<HTMLInputElement>(
      '#reader-appearance input[aria-label="Text size"]',
    )!;
    reopenedFontInput.value = '30';
    reopenedFontInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    target.querySelector<HTMLButtonElement>('.reader-panel-backdrop')!.click();
    flushSync();
    target.querySelector<HTMLButtonElement>('[aria-label="Back to library"]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('[data-book-open]')));

    const savedAfterReflowNav = await getReadingState(seededBook.id);
    expect(savedAfterReflowNav).toMatchObject({
      cfi: 'epubcfi(/6/4!/4/2/4[ch2-p2])',
      xpath: '//body/DocFragment[2]/body/section[1]/p[2]',
      pendingSync: true,
    });
    expect(savedAfterReflowNav?.percentage).toBeCloseTo((1 + 1 / 4) / 2, 5);

    const prefs = await getPreferences(['appearance']);
    expect(parseAppearance(prefs.get('appearance') ?? '')).toMatchObject({
      fontSize: 30,
      lineHeight: 2,
      margin: 44,
      paragraphSpacing: 1,
      publisherStyles: false,
    });

    // Reopen offline: restores both persisted #291 appearance (30px, 44px margin) and exact Chapter 2 page 2 CFI
    target.querySelector<HTMLButtonElement>('[data-book-open]')!.click();
    await waitForCondition(() => Boolean(target.querySelector('.reader-shell')));
    await waitForCondition(() => document.title.includes('Chapter 2 · page 2'));
    expect(
      target.querySelector<HTMLElement>('.reader-shell')?.style.getPropertyValue('--reader-margin'),
    ).toBe('44px');
    expect(
      epubHarness.getActiveDocument()?.getElementById('epubjs-inserted-css-turnleaf')?.textContent,
    ).toContain('font-size: 30px !important;');

    // Reconnect online: flushes queued offline reading progress with the reflowed Chapter 2 XPath
    setNetworkConnected(true);
    await waitForCondition(async () => {
      const state = await getReadingState(seededBook.id);
      return state?.pendingSync === false && progressUploads.length > 0;
    });
    expect(progressUploads.at(-1)).toMatchObject({
      chapterId: 10,
      pageNum: 2,
      bookScrollId: '//body/DocFragment[2]/body/section[1]/p[2]',
    });
  });
});
