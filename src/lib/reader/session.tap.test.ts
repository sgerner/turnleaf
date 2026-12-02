// @vitest-environment jsdom

import type { Contents } from 'epubjs';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAppearance } from './appearance';

const mocks = vi.hoisted(() => {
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
    hooks: { content: { register: vi.fn() } },
    on: vi.fn(),
    off: vi.fn(),
    started: Promise.resolve(),
    location: undefined as { start: { cfi: string } } | undefined,
    themes: { register: vi.fn(), select: vi.fn() },
    annotations: { highlight: vi.fn(), remove: vi.fn() },
    display: vi.fn(async () => {}),
    next: vi.fn(async () => {}),
    prev: vi.fn(async () => {}),
    getContents: vi.fn((): unknown[] => []),
    resize: vi.fn(),
    destroy: vi.fn(),
    settings: {} as { gap?: number },
    manager: { settings: {} as { gap?: number }, updateLayout: vi.fn() },
  };
  const book = {
    renderTo: vi.fn(() => rendition),
    destroy: vi.fn(),
    packaging: { navPath: '' as string | false, ncxPath: '' as string | false },
    spine: {
      hooks: { content: createMockSpineContentHook() },
      each: vi.fn(),
    },
    navigation: { toc: [] },
  };
  const getPreferencesMock = vi.fn<() => Promise<Map<string, string>>>(() =>
    Promise.resolve(new Map()),
  );
  const setPreferencesMock = vi.fn<() => Promise<void>>(() => Promise.resolve());

  return {
    createMockSpineContentHook,
    rendition,
    book,
    getPreferencesMock,
    setPreferencesMock,
  };
});

vi.mock('epubjs', async (importOriginal) => ({
  ...(await importOriginal()),
  default: vi.fn(() => mocks.book),
}));

vi.mock('../database/database', () => ({
  getPreferences: mocks.getPreferencesMock,
  setPreferences: mocks.setPreferencesMock,
}));

import Reader from '../components/Reader.svelte';
import {
  ReaderSession,
  getReaderColumnCapPx,
  resolveReaderSurfaceTapZone,
  resolveReaderTapZone,
} from './session';

if (typeof Element.prototype.animate !== 'function') {
  Element.prototype.animate = function animateStub() {
    let canceled = false;
    let finishHandler: ((event: AnimationPlaybackEvent) => void) | null = null;
    const animation = {
      currentTime: 0,
      cancel() {
        canceled = true;
      },
      finish() {
        if (!canceled) finishHandler?.(new Event('finish') as AnimationPlaybackEvent);
      },
      get onfinish() {
        return finishHandler;
      },
      set onfinish(handler: ((event: AnimationPlaybackEvent) => void) | null) {
        finishHandler = handler;
        if (handler) {
          queueMicrotask(() => {
            if (!canceled && finishHandler === handler) {
              handler(new Event('finish') as AnimationPlaybackEvent);
            }
          });
        }
      },
    };
    return animation as unknown as Animation;
  };
}

function getClickListener(): (event: MouseEvent, contents: Contents) => void {
  const listener = mocks.rendition.on.mock.calls.find(([name]) => name === 'click')?.[1];
  if (typeof listener !== 'function') {
    throw new Error('Expected rendition click listener');
  }
  return listener as (event: MouseEvent, contents: Contents) => void;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve();
  }
  await tick();
  flushSync();
}

describe('Reader shell and centered viewport tap zones', () => {
  let host: HTMLDivElement;
  let mounted: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rendition.settings = {};
    mocks.rendition.manager.settings = {};
    mocks.book.spine.hooks.content = mocks.createMockSpineContentHook();
    mocks.getPreferencesMock.mockResolvedValue(new Map());
    mocks.setPreferencesMock.mockResolvedValue(undefined);
    host = document.createElement('div');
    document.body.append(host);
  });

  afterEach(() => {
    if (mounted) {
      unmount(mounted);
      mounted = null;
    }
    host.remove();
  });

  it('resolves 10%, 50%, and 90% shell positions to previous, center, and next', () => {
    const shellRect = new DOMRect(0, 0, 1280, 800);
    expect(resolveReaderSurfaceTapZone(1280 * 0.1, 400, shellRect)).toBe('previous');
    expect(resolveReaderSurfaceTapZone(1280 * 0.5, 400, shellRect)).toBe('center');
    expect(resolveReaderSurfaceTapZone(1280 * 0.9, 400, shellRect)).toBe('next');
    expect(resolveReaderSurfaceTapZone(1280 * 0.1, 400, shellRect, 'rtl')).toBe('next');
    expect(resolveReaderSurfaceTapZone(1280 * 0.9, 400, shellRect, 'rtl')).toBe('previous');
    expect(resolveReaderSurfaceTapZone(100, 400, new DOMRect(0, 0, 0, 800))).toBeNull();
    expect(resolveReaderTapZone(0.1, 0.5)).toBe('previous');
    expect(resolveReaderTapZone(0.5, 0.5)).toBe('center');
    expect(resolveReaderTapZone(0.9, 0.5)).toBe('next');
  });

  it('resolves EPUB iframe clicks against full .reader-shell width when .reader-viewport is centered', async () => {
    const shellWidth = 915;
    const viewportWidth = getReaderColumnCapPx({ fontSize: 26 }); // 728px centered in 915px
    const viewportLeft = (shellWidth - viewportWidth) / 2; // 93.5px..821.5px

    const shell = document.createElement('main');
    shell.className = 'reader-shell';
    const viewport = document.createElement('div');
    viewport.className = 'reader-viewport';
    const frame = document.createElement('iframe');
    viewport.append(frame);
    shell.append(viewport);
    host.append(shell);

    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, shellWidth, 412));
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(viewportLeft, 8, viewportWidth, 388),
    );
    const frameRect = vi.spyOn(frame, 'getBoundingClientRect');

    const onTap = vi.fn();
    const session = new ReaderSession('book.epub');
    await session.open(
      viewport,
      null,
      null,
      null,
      { ...defaultAppearance, fontSize: 26 },
      vi.fn(),
      onTap,
    );

    const click = getClickListener();
    const contents = {
      window: {
        frameElement: frame,
        getSelection: () => ({ isCollapsed: true }),
      },
    } as unknown as Contents;

    for (const pageIndex of [0, 1, 2]) {
      const scrollOffset = pageIndex * viewportWidth;
      frameRect.mockReturnValue(
        new DOMRect(viewportLeft - scrollOffset, 8, viewportWidth * 3, 388),
      );

      for (const ratio of [0.1, 0.5, 0.9]) {
        const screenX = shellWidth * ratio;
        const iframeClientX = screenX - (viewportLeft - scrollOffset);
        click(new MouseEvent('click', { clientX: iframeClientX }), contents);
      }
    }

    expect(onTap.mock.calls).toEqual([
      ['previous'],
      ['center'],
      ['next'],
      ['previous'],
      ['center'],
      ['next'],
      ['previous'],
      ['center'],
      ['next'],
    ]);

    session.destroy();
  });

  it('triggers previous, center, and next at 10%, 50%, and 90% of .reader-shell width both inside and outside .reader-viewport', async () => {
    const shellWidth = 1280;
    const shellHeight = 800;
    const viewportWidth = getReaderColumnCapPx(defaultAppearance); // 504px at 18px font
    const viewportLeft = (shellWidth - viewportWidth) / 2; // 388px..892px

    mounted = mount(Reader, {
      target: host,
      props: {
        bookUrl: 'blob:wide-book',
        bookId: 'book-wide',
        title: 'Wide Viewport Novel',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    const shell = host.querySelector<HTMLElement>('.reader-shell')!;
    const viewport = host.querySelector<HTMLElement>('.reader-viewport')!;
    expect(shell).not.toBeNull();
    expect(viewport).not.toBeNull();

    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, shellWidth, shellHeight),
    );
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(viewportLeft, 8, viewportWidth, shellHeight - 24),
    );

    // 1. Taps OUTSIDE .reader-viewport in blank left/right side margins (10% = 128px, 90% = 1152px)
    // and shell center (50% = 640px).
    shell.dispatchEvent(
      new MouseEvent('click', { bubbles: true, clientX: shellWidth * 0.1, clientY: 400 }),
    );
    await settle();
    expect(mocks.rendition.prev).toHaveBeenCalledTimes(1);
    expect(mocks.rendition.next).not.toHaveBeenCalled();

    expect(host.querySelector('.reader-overlay')).toBeNull();
    shell.dispatchEvent(
      new MouseEvent('click', { bubbles: true, clientX: shellWidth * 0.5, clientY: 400 }),
    );
    await settle();
    expect(host.querySelector('.reader-overlay')).not.toBeNull();

    shell.dispatchEvent(
      new MouseEvent('click', { bubbles: true, clientX: shellWidth * 0.9, clientY: 400 }),
    );
    await settle();
    expect(mocks.rendition.next).toHaveBeenCalledTimes(1);

    // Hide controls again via 50% shell tap
    shell.dispatchEvent(
      new MouseEvent('click', { bubbles: true, clientX: shellWidth * 0.5, clientY: 400 }),
    );
    await settle();
    expect(host.querySelector('.reader-overlay')).toBeNull();

    // 2. Taps INSIDE .reader-viewport via EPUB iframe click callback at 10%, 50%, and 90% of .reader-shell width
    const frame = document.createElement('iframe');
    viewport.append(frame);
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(viewportLeft, 8, viewportWidth, shellHeight - 24),
    );
    const click = getClickListener();
    const contents = {
      window: {
        frameElement: frame,
        getSelection: () => ({ isCollapsed: true }),
      },
    } as unknown as Contents;

    mocks.rendition.prev.mockClear();
    mocks.rendition.next.mockClear();

    click(
      new MouseEvent('click', { clientX: shellWidth * 0.1 - viewportLeft, clientY: 400 }),
      contents,
    );
    await settle();
    expect(mocks.rendition.prev).toHaveBeenCalledTimes(1);

    click(
      new MouseEvent('click', { clientX: shellWidth * 0.5 - viewportLeft, clientY: 400 }),
      contents,
    );
    await settle();
    expect(host.querySelector('.reader-overlay')).not.toBeNull();

    click(
      new MouseEvent('click', { clientX: shellWidth * 0.9 - viewportLeft, clientY: 400 }),
      contents,
    );
    await settle();
    expect(mocks.rendition.next).toHaveBeenCalledTimes(1);

    // 3. Accessible .tap-zones button clicks do not double-fire through handleShellClick
    mocks.rendition.next.mockClear();
    const centerZoneButton = host.querySelectorAll<HTMLButtonElement>('.tap-zones button')[1]!;
    centerZoneButton.click();
    await settle();
    expect(host.querySelector('.reader-overlay')).toBeNull();

    const nextZoneButton = host.querySelector<HTMLButtonElement>('[aria-label="Next page"]')!;
    nextZoneButton.click();
    await settle();
    expect(mocks.rendition.next).toHaveBeenCalledTimes(1);
  });
});
