// @vitest-environment jsdom

import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type LocationPayload = {
  cfi: string;
  href: string;
  xpath: string | null;
  percentage: number;
  spineIndex: number;
  pageIndex: number;
  pageCount: number;
};

const sessionBridge = vi.hoisted(() => {
  type SelectionPayload = { cfi: string; text: string } | null;
  type IllustrationPayload = {
    src: string;
    alt: string;
    caption: string;
    naturalWidth: number;
    naturalHeight: number;
    revokeOnClose?: boolean;
  };
  let onLocationHandler:
    | ((
        loc: LocationPayload,
        origin: 'restore' | 'navigation' | 'link',
        returnTarget?: { cfi: string; href: string },
      ) => void)
    | null = null;
  let onSelectionHandler: ((sel: SelectionPayload) => void) | null = null;
  let onIllustrationHandler:
    ((illustration: IllustrationPayload, opener: HTMLElement | null) => void) | null = null;
  let nextImpl: () => Promise<void> = async () => {};

  return {
    reset() {
      onLocationHandler = null;
      onSelectionHandler = null;
      onIllustrationHandler = null;
      nextImpl = async () => {};
    },
    setHandlers(
      onLocation: typeof onLocationHandler,
      onSelection?: typeof onSelectionHandler,
      onIllustration?: typeof onIllustrationHandler,
    ) {
      onLocationHandler = onLocation;
      onSelectionHandler = onSelection ?? null;
      onIllustrationHandler = onIllustration ?? null;
    },
    emitLocation(loc: LocationPayload, origin: 'restore' | 'navigation' | 'link' = 'navigation') {
      onLocationHandler?.(loc, origin);
    },
    emitSelection(selection: SelectionPayload) {
      onSelectionHandler?.(selection);
    },
    emitIllustration(illustration: IllustrationPayload, opener: HTMLElement | null) {
      onIllustrationHandler?.(illustration, opener);
    },
    setNextImpl(fn: () => Promise<void>) {
      nextImpl = fn;
    },
    runNext: () => nextImpl(),
  };
});

vi.mock('@capacitor/app', () => ({
  App: { addListener: vi.fn(async () => ({ remove: async () => {} })) },
}));

vi.mock('@capacitor/status-bar', () => ({
  Animation: { None: 'NONE' },
  StatusBar: { hide: vi.fn(async () => {}), show: vi.fn(async () => {}) },
}));

vi.mock('../database/database', () => ({
  getPreferences: vi.fn(async () => new Map()),
  setPreferences: vi.fn(async () => {}),
}));

vi.mock('../reader/session', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    ReaderSession: class MockReaderSession {
      async open(
        viewport: HTMLElement,
        _initialCfi: string | null,
        _initialXPath: string | null,
        _initialPercentage: number | null,
        _appearance: unknown,
        onLocation: (loc: LocationPayload, origin: 'restore' | 'navigation' | 'link') => void,
        _onTap: (zone: 'previous' | 'center' | 'next') => void,
        onSelection?: (selection: { cfi: string; text: string } | null) => void,
        _onKeydown?: (event: KeyboardEvent) => void,
        onIllustration?: (
          illustration: {
            src: string;
            alt: string;
            caption: string;
            naturalWidth: number;
            naturalHeight: number;
            revokeOnClose?: boolean;
          },
          opener: HTMLElement | null,
        ) => void,
      ): Promise<void> {
        sessionBridge.setHandlers(onLocation, onSelection ?? null, onIllustration ?? null);
        const container = document.createElement('div');
        container.className = 'epub-container';
        const iframe = document.createElement('iframe');
        iframe.tabIndex = 0;
        container.append(iframe);
        viewport.append(container);
        onLocation(
          {
            cfi: 'epubcfi(/6/2!/4/2:0)',
            href: 'chapter-1.xhtml',
            xpath: '/body/p[1]',
            percentage: 0.25,
            spineIndex: 0,
            pageIndex: 0,
            pageCount: 4,
          },
          'restore',
        );
      }
      tableOfContents = () => [{ label: 'Chapter 1', href: 'chapter-1.xhtml', children: [] }];
      getVisiblePassages = () => [];
      clearTextSelection(): void {}
      updateHighlights(): void {}
      applyAppearance(): void {}
      display = async () => true;
      displayCfi = async () => true;
      displayServerLocation = async () => true;
      displayServerPercentage = async () => true;
      next = () => sessionBridge.runNext();
      previous = async () => {};
      search = async () => [];
      destroy(): void {}
    },
  };
});

import Reader from './Reader.svelte';

if (typeof Element !== 'undefined' && !Element.prototype.animate) {
  Element.prototype.animate = () => {
    const animation = {
      onfinish: null as (() => void) | null,
      cancel() {},
      finished: Promise.resolve(),
    };
    queueMicrotask(() => animation.onfinish?.());
    return animation as unknown as Animation;
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await tick();
  }
}

describe('Reader modal isolation and focus restoration across panels and selection changes', () => {
  let mountedComponent: Record<string, unknown> | null = null;

  beforeEach(() => {
    sessionBridge.reset();
    document.body.innerHTML = '';
  });

  afterEach(async () => {
    if (mountedComponent) {
      await unmount(mountedComponent);
      mountedComponent = null;
    }
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('isolates releaseBanner, viewport, iframe, progress bar, backdrop, footer, and progress-reveal for all reader modals and restores opener focus on every close path', async () => {
    const stage = document.createElement('div');
    stage.className = 'app-stage';
    const releaseBanner = document.createElement('div');
    releaseBanner.setAttribute('data-release-banner', '');
    const bannerButton = document.createElement('button');
    bannerButton.textContent = 'Dismiss';
    releaseBanner.append(bannerButton);
    stage.append(releaseBanner);
    document.body.append(stage);

    const backState: { handler: (() => boolean) | null } = { handler: null };

    mountedComponent = mount(Reader, {
      target: stage,
      props: {
        bookUrl: 'blob:test-epub',
        bookId: 'book-1',
        title: 'Test EPUB',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onSyncLatest: vi.fn(async () => ({
          xpath: '/body/p[12]',
          percentage: 0.75,
          accept: async () => {},
        })),
        registerBackHandler: (handler) => {
          backState.handler = handler;
          return () => {
            if (backState.handler === handler) backState.handler = null;
          };
        },
      },
    });
    await settle();

    // Verify progress-reveal is interactive before controls open, then reveal footer and controls.
    const progressReveal = stage.querySelector<HTMLElement>('.reader-progress-reveal')!;
    expect(progressReveal.inert).toBe(false);
    progressReveal.click();
    await settle();
    expect(stage.querySelector('.reader-bottom-overlays footer')).not.toBeNull();

    stage.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await settle();

    const viewport = stage.querySelector<HTMLElement>('.reader-viewport')!;
    const epubFrame = viewport.querySelector<HTMLIFrameElement>('iframe')!;
    const cornerBookmark = stage.querySelector<HTMLButtonElement>('.reader-bookmark-corner')!;
    const progress = stage.querySelector<HTMLElement>('.reader-progress')!;
    const bottomOverlays = stage.querySelector<HTMLElement>('.reader-bottom-overlays')!;
    const footer = stage.querySelector<HTMLElement>('.reader-controls-bottom')!;
    const tapZones = stage.querySelector<HTMLElement>('.tap-zones')!;
    const overlay = stage.querySelector<HTMLElement>('.reader-overlay')!;
    const toolbar = stage.querySelector<HTMLElement>('.reader-bar.reader-top')!;

    expect(viewport).not.toBeNull();
    expect(epubFrame).not.toBeNull();
    expect(cornerBookmark).not.toBeNull();
    expect(progress).not.toBeNull();
    expect(bottomOverlays).not.toBeNull();
    expect(footer).not.toBeNull();
    expect(progressReveal).not.toBeNull();
    // While controlsVisible is true (#333), progressReveal is already inert and snapshotModalBackground preserves that pre-modal state.
    expect(progressReveal.inert).toBe(true);

    const assertBackgroundIsolated = (expectOverlayBackdrop = true) => {
      expect(releaseBanner.hasAttribute('inert')).toBe(true);
      expect(releaseBanner.getAttribute('aria-hidden')).toBe('true');
      expect(viewport.inert).toBe(true);
      expect(viewport.hasAttribute('inert')).toBe(true);
      expect(viewport.getAttribute('aria-hidden')).toBe('true');
      expect(epubFrame.hasAttribute('inert')).toBe(true);
      expect(epubFrame.getAttribute('aria-hidden')).toBe('true');
      expect(epubFrame.getAttribute('tabindex')).toBe('-1');
      expect(cornerBookmark.inert).toBe(true);
      expect(cornerBookmark.hasAttribute('inert')).toBe(true);
      expect(cornerBookmark.getAttribute('aria-hidden')).toBe('true');
      expect(progress.hasAttribute('inert')).toBe(true);
      expect(progress.getAttribute('aria-hidden')).toBe('true');
      expect(bottomOverlays.inert).toBe(true);
      expect(bottomOverlays.hasAttribute('inert')).toBe(true);
      expect(bottomOverlays.getAttribute('aria-hidden')).toBe('true');
      expect(footer.inert).toBe(true);
      expect(progressReveal.inert).toBe(true);
      expect(progressReveal.hasAttribute('inert')).toBe(true);
      expect(progressReveal.getAttribute('aria-hidden')).toBe('true');
      expect(tapZones.inert).toBe(true);
      expect(tapZones.hasAttribute('inert')).toBe(true);

      if (expectOverlayBackdrop) {
        expect(toolbar.inert).toBe(true);
        expect(toolbar.hasAttribute('inert')).toBe(true);
        expect(footer.hasAttribute('inert')).toBe(true);
        expect(footer.getAttribute('aria-hidden')).toBe('true');
        const backdrop = stage.querySelector<HTMLElement>('.reader-panel-backdrop');
        expect(backdrop).not.toBeNull();
        expect(backdrop?.getAttribute('aria-hidden')).toBe('true');
        expect(backdrop?.tagName).toBe('DIV');
      } else {
        expect(overlay.inert).toBe(true);
        expect(overlay.hasAttribute('inert')).toBe(true);
        expect(overlay.getAttribute('aria-hidden')).toBe('true');
        expect(footer.closest('[inert]')).toBe(overlay);
      }
    };

    const assertBackgroundReleased = () => {
      expect(releaseBanner.hasAttribute('inert')).toBe(false);
      expect(viewport.inert).toBe(false);
      expect(viewport.hasAttribute('inert')).toBe(false);
      expect(epubFrame.hasAttribute('inert')).toBe(false);
      expect(epubFrame.getAttribute('tabindex')).toBe('0');
      expect(cornerBookmark.inert).toBe(false);
      expect(cornerBookmark.hasAttribute('inert')).toBe(false);
      expect(cornerBookmark.getAttribute('aria-hidden')).toBeNull();
      expect(progress.hasAttribute('inert')).toBe(false);
      expect(bottomOverlays.inert).toBe(false);
      expect(bottomOverlays.hasAttribute('inert')).toBe(false);
      expect(footer.inert).toBe(false);
      expect(footer.hasAttribute('inert')).toBe(false);
      expect(footer.closest('[inert]')).toBeNull();
      expect(progressReveal.inert).toBe(true);
      expect(progressReveal.hasAttribute('inert')).toBe(false);
      expect(progressReveal.hasAttribute('aria-hidden')).toBe(false);
      expect(tapZones.inert).toBe(false);
      expect(tapZones.hasAttribute('inert')).toBe(false);
      expect(overlay.inert).toBe(false);
      expect(overlay.hasAttribute('inert')).toBe(false);
      expect(toolbar.inert).toBe(false);
      expect(toolbar.hasAttribute('inert')).toBe(false);
    };

    const panelSpecs = [
      [
        '[aria-controls="reader-contents"]',
        '#reader-contents',
        '[aria-label="Close table of contents"]',
      ],
      [
        '[aria-controls="reader-appearance"]',
        '#reader-appearance',
        '[aria-label="Close reading appearance"]',
      ],
      [
        '[aria-controls="reader-bookmarks"]',
        '#reader-bookmarks',
        '[aria-label="Close bookmarks and history"]',
      ],
      [
        '[aria-controls="reader-annotations"]',
        '#reader-annotations',
        '[aria-label="Close highlights and notes"]',
      ],
      ['[aria-controls="reader-search"]', '#reader-search', '[aria-label="Close book search"]'],
      [
        '[aria-controls="reader-jump"]',
        '#reader-jump',
        '[aria-label="Close go to page or percentage"]',
      ],
    ] as const;

    for (const [openerSelector, panelSelector, closeSelector] of panelSpecs) {
      const opener = stage.querySelector<HTMLButtonElement>(openerSelector)!;

      // Close button path
      opener.focus();
      opener.click();
      await settle();
      expect(stage.querySelector(panelSelector)).not.toBeNull();
      assertBackgroundIsolated(true);
      stage.querySelector<HTMLButtonElement>(closeSelector)!.click();
      await settle();
      assertBackgroundReleased();
      expect(document.activeElement).toBe(opener);

      // Backdrop click path
      opener.click();
      await settle();
      assertBackgroundIsolated(true);
      stage.querySelector<HTMLElement>('.reader-panel-backdrop')!.click();
      await settle();
      assertBackgroundReleased();
      expect(document.activeElement).toBe(opener);

      // Escape key path
      opener.click();
      await settle();
      assertBackgroundIsolated(true);
      stage
        .querySelector<HTMLElement>(panelSelector)!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
      await settle();
      assertBackgroundReleased();
      expect(document.activeElement).toBe(opener);

      // Android Back path
      opener.click();
      await settle();
      assertBackgroundIsolated(true);
      expect(backState.handler?.()).toBe(true);
      await settle();
      assertBackgroundReleased();
      expect(document.activeElement).toBe(opener);
    }

    // 6th modal: Decoupled z-40 Sync confirmation alertdialog
    const syncOpener = stage.querySelector<HTMLButtonElement>(
      '[aria-label="Sync latest reading position"]',
    )!;
    syncOpener.focus();
    syncOpener.click();
    await settle();

    const syncDialog = stage.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(syncDialog).not.toBeNull();
    assertBackgroundIsolated(false);

    // Close sync confirmation via Stay here button
    Array.from(syncDialog!.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Stay here')!
      .click();
    await settle();
    assertBackgroundReleased();
    expect(document.activeElement).toBe(syncOpener);

    // Reopen sync confirmation and close via Android Back
    syncOpener.click();
    await settle();
    assertBackgroundIsolated(false);
    expect(backState.handler?.()).toBe(true);
    await settle();
    assertBackgroundReleased();
    expect(document.activeElement).toBe(syncOpener);

    // 7th modal: Decoupled z-40 runtime Error alertdialog
    sessionBridge.setNextImpl(async () => {
      throw new Error('Page failed to render.');
    });
    const nextPageBtn = stage.querySelector<HTMLButtonElement>('[aria-label="Next page"]')!;
    nextPageBtn.focus();
    nextPageBtn.click();
    await settle();

    const errorDialog = stage.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(errorDialog).not.toBeNull();
    assertBackgroundIsolated(false);

    Array.from(errorDialog!.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Dismiss')!
      .click();
    await settle();
    assertBackgroundReleased();
    expect(document.activeElement).toBe(nextPageBtn);

    // Hiding reading controls restores progressReveal to interactive (inert === false) while keeping footer details visible.
    stage.querySelector<HTMLButtonElement>('[aria-label="Hide reading controls"]')!.click();
    await settle();
    expect(progressReveal.inert).toBe(false);
    expect(stage.querySelector('.reader-bottom-overlays footer')?.closest('[inert]')).toBeNull();
  });

  it('restores focus to the EPUB iframe when active selection clears and preserves annotationDrafts across panel close', async () => {
    Object.assign(navigator, {
      clipboard: { writeText: vi.fn(async () => {}) },
    });

    const stage = document.createElement('div');
    stage.className = 'app-stage';
    document.body.append(stage);

    mountedComponent = mount(Reader, {
      target: stage,
      props: {
        bookUrl: 'blob:test-epub',
        bookId: 'book-selection',
        title: 'Selection Test Book',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
      },
    });
    await settle();

    const epubFrame = stage.querySelector<HTMLIFrameElement>('.reader-viewport iframe')!;
    expect(epubFrame).not.toBeNull();

    // 1. Selection clears via external collapse (onSelection(null)) while focus is inside Selected text group
    sessionBridge.emitSelection({ cfi: 'epubcfi(/6/2!/4/2/1:0,/1:5)', text: 'First quote' });
    await settle();
    let group = stage.querySelector<HTMLElement>('[role="group"][aria-label="Selected text"]')!;
    expect(group).not.toBeNull();
    const highlightBtn = Array.from(group.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Highlight',
    )!;
    highlightBtn.focus();
    expect(document.activeElement).toBe(highlightBtn);

    sessionBridge.emitSelection(null);
    await settle();
    expect(stage.querySelector('[role="group"][aria-label="Selected text"]')).toBeNull();
    expect(document.activeElement).toBe(epubFrame);

    // 2. Selection clears via page relocation while focus is inside Selected text group
    sessionBridge.emitSelection({ cfi: 'epubcfi(/6/2!/4/4/1:0,/1:6)', text: 'Second quote' });
    await settle();
    group = stage.querySelector<HTMLElement>('[role="group"][aria-label="Selected text"]')!;
    Array.from(group.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Copy text')!
      .focus();

    sessionBridge.emitLocation(
      {
        cfi: 'epubcfi(/6/2!/4/8:0)',
        href: 'chapter-1.xhtml',
        xpath: '/body/p[4]',
        percentage: 0.5,
        spineIndex: 0,
        pageIndex: 1,
        pageCount: 4,
      },
      'navigation',
    );
    await settle();
    expect(stage.querySelector('[role="group"][aria-label="Selected text"]')).toBeNull();
    expect(document.activeElement).toBe(epubFrame);

    // 3. Copy text and Escape restore focus to EPUB iframe
    sessionBridge.emitSelection({ cfi: 'epubcfi(/6/2!/4/6/1:0,/1:5)', text: 'Copied quote' });
    await settle();
    group = stage.querySelector<HTMLElement>('[role="group"][aria-label="Selected text"]')!;
    const copyBtn = Array.from(group.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Copy text',
    )!;
    copyBtn.focus();
    copyBtn.click();
    await settle();
    expect(document.activeElement).toBe(epubFrame);

    sessionBridge.emitSelection({ cfi: 'epubcfi(/6/2!/4/10/1:0,/1:5)', text: 'Escaped quote' });
    await settle();
    group = stage.querySelector<HTMLElement>('[role="group"][aria-label="Selected text"]')!;
    Array.from(group.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Highlight')!
      .focus();
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await settle();
    expect(document.activeElement).toBe(epubFrame);

    // 4. Add note opens annotations panel, focuses editor, retains unsaved annotationDrafts across close/reopen, and restores focus to Notes button when selection group unmounted
    sessionBridge.emitSelection({ cfi: 'epubcfi(/6/2!/4/12/1:0,/1:9)', text: 'Annotated quote' });
    await settle();
    group = stage.querySelector<HTMLElement>('[role="group"][aria-label="Selected text"]')!;
    const addNoteBtn = Array.from(group.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Add note',
    )!;
    addNoteBtn.focus();
    addNoteBtn.click();
    await settle();

    const editor = stage.querySelector<HTMLTextAreaElement>(
      '#reader-annotations [data-reader-focus="annotation-editor"]',
    );
    expect(editor).not.toBeNull();
    expect(document.activeElement).toBe(editor);

    editor!.value = 'Draft note kept across panel close';
    editor!.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();

    stage.querySelector<HTMLButtonElement>('[aria-label="Close highlights and notes"]')!.click();
    await settle();

    const notesToolbarBtn = stage.querySelector<HTMLButtonElement>(
      '[aria-controls="reader-annotations"]',
    )!;
    expect(document.activeElement).toBe(notesToolbarBtn);

    notesToolbarBtn.click();
    await settle();
    const reopenedEditor = stage.querySelector<HTMLTextAreaElement>(
      '#reader-annotations [data-reader-focus="annotation-editor"]',
    );
    expect(reopenedEditor?.value).toBe('Draft note kept across panel close');
    stage.querySelector<HTMLButtonElement>('[aria-label="Close highlights and notes"]')!.click();
    await settle();

    // 5. Sync confirmation stacked behind runtime error alertdialog unwinds error -> sync confirmation -> sync toolbar button.
    const disabledSyncOpener = stage.querySelector<HTMLButtonElement>(
      '[data-reader-focus="sync-latest"]',
    );
    expect(disabledSyncOpener?.disabled).toBe(true);
    await unmount(mountedComponent);
    stage.innerHTML = '';

    let resolveSyncLatest!: (value: {
      xpath: string | null;
      percentage: number | null;
      accept: () => Promise<void>;
    }) => void;
    const stackedBackState: { handler: (() => boolean) | null } = { handler: null };
    mountedComponent = mount(Reader, {
      target: stage,
      props: {
        bookUrl: 'blob:test-epub',
        bookId: 'book-1',
        title: 'Test EPUB',
        onBack: vi.fn(),
        onRelocated: vi.fn(),
        onSyncLatest: vi.fn(
          () =>
            new Promise<{
              xpath: string | null;
              percentage: number | null;
              accept: () => Promise<void>;
            }>((resolve) => {
              resolveSyncLatest = resolve;
            }),
        ),
        registerBackHandler: (handler) => {
          stackedBackState.handler = handler;
          return () => {
            if (stackedBackState.handler === handler) stackedBackState.handler = null;
          };
        },
      },
    });
    await settle();

    stage.querySelector<HTMLButtonElement>('.reader-top-reveal')!.click();
    await settle();

    const syncBtn = stage.querySelector<HTMLButtonElement>('[data-reader-focus="sync-latest"]')!;
    syncBtn.focus();
    syncBtn.click();
    await settle();

    // While sync request is in flight, a page-turn runtime error opens the error alertdialog.
    sessionBridge.setNextImpl(async () => {
      throw new Error('Could not render next page');
    });
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
    );
    await settle();

    const errorDialog = stage.querySelector<HTMLElement>(
      '[role="alertdialog"][aria-labelledby="reader-error-title"]',
    )!;
    expect(errorDialog).not.toBeNull();
    expect(errorDialog.contains(document.activeElement)).toBe(true);

    // Sync resolves while errorDialog is active: syncDialog mounts inert underneath without stealing focus.
    resolveSyncLatest({
      xpath: '/body/p[12]',
      percentage: 0.75,
      accept: async () => {},
    });
    await settle();

    const syncDialog = stage.querySelector<HTMLElement>(
      '[role="alertdialog"][aria-labelledby="reader-sync-confirm-title"]',
    )!;
    expect(syncDialog).not.toBeNull();
    expect(syncDialog.closest('[inert]')).not.toBeNull();
    expect(errorDialog.contains(document.activeElement)).toBe(true);

    expect(stackedBackState.handler?.()).toBe(true);
    await settle();
    expect(
      stage.querySelector('[role="alertdialog"][aria-labelledby="reader-error-title"]'),
    ).toBeNull();
    expect(syncDialog.closest('[inert]')).toBeNull();
    expect(syncDialog.contains(document.activeElement)).toBe(true);

    expect(stackedBackState.handler?.()).toBe(true);
    await settle();
    expect(
      stage.querySelector('[role="alertdialog"][aria-labelledby="reader-sync-confirm-title"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(syncBtn);

    // 6. Full-screen illustration viewer (#426) isolates viewport + EPUB iframe and restores tabindex/inert/aria-hidden on close.
    const stackedViewport = stage.querySelector<HTMLElement>('.reader-viewport')!;
    const stackedFrame = stackedViewport.querySelector<HTMLIFrameElement>('iframe')!;
    stackedFrame.focus();
    sessionBridge.emitIllustration(
      {
        src: 'https://kavita.example/diagram.png',
        alt: 'Diagram',
        caption: 'Figure 1',
        naturalWidth: 1200,
        naturalHeight: 800,
      },
      stackedFrame,
    );
    await settle();

    const imageViewer = stage.querySelector<HTMLElement>('#reader-image-viewer[role="dialog"]');
    expect(imageViewer).not.toBeNull();
    expect(imageViewer!.contains(document.activeElement)).toBe(true);
    expect(stackedViewport.inert).toBe(true);
    expect(stackedViewport.getAttribute('aria-hidden')).toBe('true');
    expect(stackedFrame.getAttribute('tabindex')).toBe('-1');

    stage.querySelector<HTMLButtonElement>('[aria-label="Close illustration viewer"]')!.click();
    await settle();

    expect(stage.querySelector('#reader-image-viewer')).toBeNull();
    expect(stackedViewport.inert).toBe(false);
    expect(stackedViewport.hasAttribute('aria-hidden')).toBe(false);
    expect(stackedFrame.getAttribute('tabindex')).toBe('0');
    expect(document.activeElement).toBe(stackedFrame);
  });
});
