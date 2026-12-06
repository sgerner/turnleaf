// @vitest-environment jsdom

import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReaderIllustration } from '../reader/session';
import ReaderImageViewer from './ReaderImageViewer.svelte';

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

function parsePanTransform(transform: string): { x: number; y: number } {
  const match = transform.match(
    /translate3d\(calc\(-50%\s*([+-])\s*(-?\d+(?:\.\d+)?)px\),\s*calc\(-50%\s*([+-])\s*(-?\d+(?:\.\d+)?)px\),\s*0(?:px)?\)/,
  );
  if (!match) throw new Error(`Unexpected transform format: ${transform}`);
  const xSign = match[1] === '-' ? -1 : 1;
  const ySign = match[3] === '-' ? -1 : 1;
  return {
    x: xSign * Number.parseFloat(match[2]!) || 0,
    y: ySign * Number.parseFloat(match[4]!) || 0,
  };
}

describe('ReaderImageViewer', () => {
  let target: HTMLDivElement;
  let mounted: ReturnType<typeof mount> | null = null;

  beforeEach(() => {
    document.body.innerHTML = '';
    target = document.createElement('div');
    document.body.appendChild(target);
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 844,
    });
  });

  afterEach(() => {
    if (mounted) {
      unmount(mounted);
      mounted = null;
    }
    vi.restoreAllMocks();
  });

  it('zooms to 100% and beyond, pans to all four corners, supports pinch zoom, and renders plain-text captions', async () => {
    const onClose = vi.fn();
    const illustration: ReaderIllustration = {
      src: 'blob:test-illustration',
      alt: 'Detailed schematic of the main gearbox assembly',
      caption: 'Figure 4.3: Main gearbox assembly.',
      naturalWidth: 1600,
      naturalHeight: 1200,
      revokeOnClose: true,
    };

    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList?.contains('viewer-stage')) {
        return new DOMRect(0, 60, 390, 660);
      }
      return originalGetBoundingClientRect.call(this);
    });

    mounted = mount(ReaderImageViewer, {
      target,
      props: {
        illustration,
        onClose,
      },
    });
    await tick();
    flushSync();

    const dialog = target.querySelector<HTMLElement>('#reader-image-viewer[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('aria-modal')).toBe('true');

    // Caption and alt text rendered as plain strings
    const captionFooter = target.querySelector<HTMLElement>('#reader-image-viewer-caption');
    expect(captionFooter).not.toBeNull();
    expect(captionFooter!.textContent).toContain('Figure 4.3: Main gearbox assembly.');
    expect(captionFooter!.textContent).toContain('Detailed schematic of the main gearbox assembly');

    const img = target.querySelector<HTMLImageElement>('.viewer-image')!;
    const stage = target.querySelector<HTMLDivElement>('.viewer-stage')!;
    const fitBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Fit illustration to screen"]',
    )!;
    const actualBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Show illustration at 100% actual size"]',
    )!;
    const zoomInBtn = target.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!;
    const closeBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Close illustration viewer"]',
    )!;

    // Initial Fit state: 390 / 1600 = 0.24375 (~24%), rendered width = 390px
    expect(fitBtn.getAttribute('aria-pressed')).toBe('true');
    expect(actualBtn.getAttribute('aria-pressed')).toBe('false');
    expect(Number.parseFloat(img.style.width)).toBeCloseTo(390, 1);

    // Zoom to 100% natural size (1600x1200)
    actualBtn.click();
    flushSync();
    expect(actualBtn.getAttribute('aria-pressed')).toBe('true');
    expect(fitBtn.getAttribute('aria-pressed')).toBe('false');
    expect(img.style.width).toBe('1600px');
    expect(img.style.height).toBe('1200px');
    expect(target.querySelector('[role="status"]')?.textContent?.trim()).toBe('100%');

    // Pan to all four corners at 100% (maxPanX = (1600 - 390)/2 = 605, maxPanY = (1200 - 660)/2 = 270)
    const dragBy = (dx: number, dy: number) => {
      const down = new Event('pointerdown', { bubbles: true });
      Object.assign(down, {
        pointerId: 1,
        pointerType: 'touch',
        button: 0,
        clientX: 200,
        clientY: 300,
      });
      stage.dispatchEvent(down);
      const move = new Event('pointermove', { bubbles: true });
      Object.assign(move, {
        pointerId: 1,
        pointerType: 'touch',
        button: 0,
        clientX: 200 + dx,
        clientY: 300 + dy,
      });
      stage.dispatchEvent(move);
      const up = new Event('pointerup', { bubbles: true });
      Object.assign(up, {
        pointerId: 1,
        pointerType: 'touch',
        button: 0,
        clientX: 200 + dx,
        clientY: 300 + dy,
      });
      stage.dispatchEvent(up);
      flushSync();
    };

    // Top-left corner (+605, +270)
    dragBy(1000, 1000);
    expect(parsePanTransform(img.style.transform)).toEqual({ x: 605, y: 270 });

    // Top-right corner (-605, +270)
    dragBy(-2000, 200);
    expect(parsePanTransform(img.style.transform)).toEqual({ x: -605, y: 270 });

    // Bottom-right corner (-605, -270)
    dragBy(-200, -1000);
    expect(parsePanTransform(img.style.transform)).toEqual({ x: -605, y: -270 });

    // Bottom-left corner (+605, -270)
    dragBy(2000, -200);
    expect(parsePanTransform(img.style.transform)).toEqual({ x: 605, y: -270 });

    // Zoom in further via toolbar button
    zoomInBtn.click();
    flushSync();
    expect(Number.parseFloat(img.style.width)).toBeGreaterThan(1600);

    // Reset to Fit, then two-finger pinch-to-zoom
    fitBtn.click();
    flushSync();
    expect(fitBtn.getAttribute('aria-pressed')).toBe('true');

    const p1Down = new Event('pointerdown', { bubbles: true });
    Object.assign(p1Down, { pointerId: 10, pointerType: 'touch', clientX: 145, clientY: 390 });
    const p2Down = new Event('pointerdown', { bubbles: true });
    Object.assign(p2Down, { pointerId: 11, pointerType: 'touch', clientX: 245, clientY: 390 });
    stage.dispatchEvent(p1Down);
    stage.dispatchEvent(p2Down);

    // Spread fingers 3x wider (100px -> 300px)
    const p1Move = new Event('pointermove', { bubbles: true });
    Object.assign(p1Move, { pointerId: 10, pointerType: 'touch', clientX: 45, clientY: 390 });
    const p2Move = new Event('pointermove', { bubbles: true });
    Object.assign(p2Move, { pointerId: 11, pointerType: 'touch', clientX: 345, clientY: 390 });
    stage.dispatchEvent(p1Move);
    stage.dispatchEvent(p2Move);
    flushSync();

    expect(Number.parseFloat(img.style.width)).toBeCloseTo(390 * 3, 0);

    const p1Up = new Event('pointerup', { bubbles: true });
    Object.assign(p1Up, { pointerId: 10, pointerType: 'touch', clientX: 45, clientY: 390 });
    const p2Up = new Event('pointerup', { bubbles: true });
    Object.assign(p2Up, { pointerId: 11, pointerType: 'touch', clientX: 345, clientY: 390 });
    stage.dispatchEvent(p1Up);
    stage.dispatchEvent(p2Up);

    // Focus trap & Escape dismissal
    closeBtn.focus();
    dialog!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('backs dark-mode diagrams with >= 3:1 contrast across all 23 themes and toggles the Paper matte', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { skeletonThemes } = await import('../themes/themes');
    const { contrastRatio, formatHexColor, parseCssColor } =
      await import('../reader/color-contrast');

    const onClose = vi.fn();
    const illustration: ReaderIllustration = {
      src: 'blob:dark-diagram',
      alt: 'Circuit schematic',
      caption: '',
      naturalWidth: 800,
      naturalHeight: 600,
      revokeOnClose: true,
      preferLightSurface: true,
    };

    const prevDatasetTheme = document.documentElement.dataset.theme;
    const prevDatasetMode = document.documentElement.dataset.mode;
    const rootStyle = document.documentElement.style;

    try {
      document.documentElement.dataset.mode = 'dark';
      mounted = mount(ReaderImageViewer, {
        target,
        props: {
          illustration,
          onClose,
        },
      });
      await tick();
      flushSync();

      const img = target.querySelector<HTMLImageElement>('.viewer-image')!;
      const paperBtn = target.querySelector<HTMLButtonElement>(
        '[aria-label="Paper background for transparent illustrations"]',
      )!;
      const fitBtn = target.querySelector<HTMLButtonElement>(
        '[aria-label="Fit illustration to screen"]',
      )!;
      const actualBtn = target.querySelector<HTMLButtonElement>(
        '[aria-label="Show illustration at 100% actual size"]',
      )!;

      expect(paperBtn.getAttribute('aria-pressed')).toBe('true');
      expect(paperBtn.hasAttribute('data-pressed-indicator')).toBe(true);
      expect(paperBtn.className).toContain('preset-filled-primary-700-300');
      expect(paperBtn.classList.contains('active-mode')).toBe(false);
      expect(fitBtn.hasAttribute('data-pressed-indicator')).toBe(true);
      expect(fitBtn.className).toContain('preset-filled-primary-700-300');
      expect(fitBtn.classList.contains('active-mode')).toBe(false);
      expect(actualBtn.hasAttribute('data-pressed-indicator')).toBe(true);
      expect(img.classList.contains('viewer-image-light-surface')).toBe(true);

      const darkStrokeInk: [number, number, number] = [34, 34, 34];
      for (const theme of skeletonThemes) {
        const cssPath =
          theme === 'eink'
            ? join(process.cwd(), 'src/lib/themes/eink.css')
            : join(process.cwd(), 'node_modules/@skeletonlabs/skeleton/src/themes', `${theme}.css`);
        const css = readFileSync(cssPath, 'utf8');
        document.documentElement.dataset.theme = theme;
        for (const token of ['--color-surface-50', '--color-surface-950']) {
          const match = css.match(new RegExp(`${token}\\s*:\\s*([^;]+);`));
          rootStyle.setProperty(token, match?.[1]?.trim() ?? '');
        }

        const matteBg = parseCssColor(window.getComputedStyle(img).backgroundColor);
        expect(matteBg, `${theme} matte background color`).not.toBeNull();
        expect(
          contrastRatio(darkStrokeInk, matteBg!),
          `${theme} dark-ink diagram contrast on matte`,
        ).toBeGreaterThanOrEqual(3);
        if (theme === 'eink') {
          expect(formatHexColor(matteBg!)).toBe('#ffffff');
        }
      }

      // Toggle Paper off for white-ink transparent artwork
      paperBtn.click();
      flushSync();
      expect(paperBtn.getAttribute('aria-pressed')).toBe('false');
      expect(paperBtn.className).not.toContain('preset-filled-primary-700-300');
      expect(img.classList.contains('viewer-image-light-surface')).toBe(false);

      // Toggle Paper back on
      paperBtn.click();
      flushSync();
      expect(paperBtn.getAttribute('aria-pressed')).toBe('true');
      expect(img.classList.contains('viewer-image-light-surface')).toBe(true);
    } finally {
      rootStyle.removeProperty('--color-surface-50');
      rootStyle.removeProperty('--color-surface-950');
      if (prevDatasetTheme === undefined) delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = prevDatasetTheme;
      if (prevDatasetMode === undefined) delete document.documentElement.dataset.mode;
      else document.documentElement.dataset.mode = prevDatasetMode;
    }
  });

  it('zooms in on double-click and touch double-tap without shrinking fitScale >= 1 figures, deduplicates synthesized dblclick, and closes on backdrop taps', async () => {
    const onClose = vi.fn();
    const smallFigure: ReaderIllustration = {
      src: 'blob:small-figure',
      alt: 'Inline glyph diagram',
      caption: '',
      naturalWidth: 280,
      naturalHeight: 200,
      revokeOnClose: true,
    };

    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList?.contains('viewer-stage')) {
        return new DOMRect(0, 60, 390, 660);
      }
      return originalGetBoundingClientRect.call(this);
    });

    mounted = mount(ReaderImageViewer, {
      target,
      props: {
        illustration: smallFigure,
        onClose,
      },
    });
    await tick();
    flushSync();

    const img = target.querySelector<HTMLImageElement>('.viewer-image')!;
    const stage = target.querySelector<HTMLDivElement>('.viewer-stage')!;
    const fitBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Fit illustration to screen"]',
    )!;

    // Initial fitScale = 390 / 280 ≈ 1.3929 -> renderedWidth = 390px, renderedHeight ≈ 278.57px
    // Centered at (195, 390), so image occupies y = [250.71..529.29]
    expect(Number.parseFloat(img.style.width)).toBeCloseTo(390, 1);
    expect(fitBtn.getAttribute('aria-pressed')).toBe('true');

    // Double-click inside image zooms IN 2x (to 780px) instead of shrinking to 100% (280px)
    stage.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 195, clientY: 390 }));
    flushSync();
    expect(Number.parseFloat(img.style.width)).toBeCloseTo(780, 1);
    expect(fitBtn.getAttribute('aria-pressed')).toBe('false');

    // Second double-click resets back to Fit (390px)
    stage.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 195, clientY: 390 }));
    flushSync();
    expect(Number.parseFloat(img.style.width)).toBeCloseTo(390, 1);
    expect(fitBtn.getAttribute('aria-pressed')).toBe('true');

    // Single-finger touch double-tap inside .viewer-image (including lostpointercapture) zooms in
    let nowMs = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    const dispatchTouchTap = (pointerId: number, x: number, y: number) => {
      const down = new Event('pointerdown', { bubbles: true });
      Object.assign(down, { pointerId, pointerType: 'touch', button: 0, clientX: x, clientY: y });
      stage.dispatchEvent(down);
      const up = new Event('pointerup', { bubbles: true });
      Object.assign(up, { pointerId, pointerType: 'touch', button: 0, clientX: x, clientY: y });
      stage.dispatchEvent(up);
      const lost = new Event('lostpointercapture', { bubbles: true });
      Object.assign(lost, { pointerId, pointerType: 'touch', button: 0, clientX: x, clientY: y });
      stage.dispatchEvent(lost);
      flushSync();
    };

    dispatchTouchTap(21, 195, 390);
    // Single tap inside image neither zooms nor closes
    expect(Number.parseFloat(img.style.width)).toBeCloseTo(390, 1);
    expect(onClose).not.toHaveBeenCalled();

    nowMs += 180;
    dispatchTouchTap(22, 200, 392);
    expect(Number.parseFloat(img.style.width)).toBeCloseTo(780, 1);

    // Synthesized dblclick within 400 ms of touch double-tap is ignored (does not reset back to Fit)
    nowMs += 120;
    stage.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 200, clientY: 392 }));
    flushSync();
    expect(Number.parseFloat(img.style.width)).toBeCloseTo(780, 1);

    // Double-tap again after cooldown resets back to Fit
    nowMs += 500;
    dispatchTouchTap(23, 195, 390);
    nowMs += 150;
    dispatchTouchTap(24, 195, 390);
    expect(Number.parseFloat(img.style.width)).toBeCloseTo(390, 1);

    // Drag starting outside .viewer-image does NOT close the viewer
    nowMs += 500;
    const dragDown = new Event('pointerdown', { bubbles: true });
    Object.assign(dragDown, { pointerId: 30, pointerType: 'touch', clientX: 195, clientY: 100 });
    stage.dispatchEvent(dragDown);
    const dragMove = new Event('pointermove', { bubbles: true });
    Object.assign(dragMove, { pointerId: 30, pointerType: 'touch', clientX: 195, clientY: 140 });
    stage.dispatchEvent(dragMove);
    const dragUp = new Event('pointerup', { bubbles: true });
    Object.assign(dragUp, { pointerId: 30, pointerType: 'touch', clientX: 195, clientY: 140 });
    stage.dispatchEvent(dragUp);
    flushSync();
    expect(onClose).not.toHaveBeenCalled();

    // Clean single-pointer tap outside .viewer-image within .viewer-stage calls onClose once
    nowMs += 500;
    dispatchTouchTap(31, 195, 100);
    stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 195, clientY: 100 }));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Clean mouse click outside .viewer-image after deduplication window also calls onClose
    nowMs += 500;
    stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 195, clientY: 650 }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('uses native disabled on zoom limit buttons, skips them during Tab trapping, and moves focus to .viewer-stage at limits', async () => {
    const onClose = vi.fn();
    const illustration: ReaderIllustration = {
      src: 'blob:focus-limits',
      alt: 'Focus test diagram',
      caption: '',
      naturalWidth: 1600,
      naturalHeight: 1200,
      revokeOnClose: true,
    };

    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList?.contains('viewer-stage')) {
        return new DOMRect(0, 60, 390, 660);
      }
      return originalGetBoundingClientRect.call(this);
    });

    mounted = mount(ReaderImageViewer, {
      target,
      props: {
        illustration,
        onClose,
      },
    });
    await tick();
    flushSync();

    const dialog = target.querySelector<HTMLElement>('#reader-image-viewer[role="dialog"]')!;
    const stage = target.querySelector<HTMLDivElement>('.viewer-stage')!;
    const zoomOutBtn = target.querySelector<HTMLButtonElement>('[aria-label="Zoom out"]')!;
    const zoomInBtn = target.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!;

    // At initial minScale (Fit = 0.24375), Zoom out is natively disabled without aria-disabled
    expect(zoomOutBtn.disabled).toBe(true);
    expect(zoomOutBtn.hasAttribute('aria-disabled')).toBe(false);
    expect(zoomInBtn.disabled).toBe(false);
    expect(zoomInBtn.hasAttribute('aria-disabled')).toBe(false);

    // Shift+Tab from first enabled button (Zoom in) wraps to last focusable (stage), skipping disabled Zoom out
    zoomInBtn.focus();
    expect(document.activeElement).toBe(zoomInBtn);
    dialog.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Tab',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement).toBe(stage);

    // Clicking Zoom in repeatedly while focused moves focus to .viewer-stage when hitting maxScale
    zoomInBtn.focus();
    let guard = 0;
    while (!zoomInBtn.disabled && guard < 25) {
      zoomInBtn.click();
      flushSync();
      guard += 1;
    }
    expect(zoomInBtn.disabled).toBe(true);
    expect(document.activeElement).toBe(stage);

    // Clicking Zoom out repeatedly while focused moves focus to .viewer-stage when hitting minScale
    zoomOutBtn.focus();
    expect(document.activeElement).toBe(zoomOutBtn);
    guard = 0;
    while (!zoomOutBtn.disabled && guard < 25) {
      zoomOutBtn.click();
      flushSync();
      guard += 1;
    }
    expect(zoomOutBtn.disabled).toBe(true);
    expect(document.activeElement).toBe(stage);
  });

  it('pans zoomed illustrations to every stage bound via single-pointer toolbar buttons and updates aria-disabled without losing focus', async () => {
    const illustration: ReaderIllustration = {
      src: 'blob:test-pan-buttons',
      alt: 'Engine cross-section',
      caption: '',
      naturalWidth: 1600,
      naturalHeight: 1200,
      revokeOnClose: false,
    };

    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList?.contains('viewer-stage')) {
        return new DOMRect(0, 60, 390, 660);
      }
      return originalGetBoundingClientRect.call(this);
    });

    mounted = mount(ReaderImageViewer, {
      target,
      props: {
        illustration,
        onClose: vi.fn(),
      },
    });
    await tick();
    flushSync();

    const img = target.querySelector<HTMLImageElement>('.viewer-image')!;
    const fitBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Fit illustration to screen"]',
    )!;
    const actualBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Show illustration at 100% actual size"]',
    )!;
    const panLeftBtn = target.querySelector<HTMLButtonElement>('[aria-label="Pan left"]')!;
    const panUpBtn = target.querySelector<HTMLButtonElement>('[aria-label="Pan up"]')!;
    const panDownBtn = target.querySelector<HTMLButtonElement>('[aria-label="Pan down"]')!;
    const panRightBtn = target.querySelector<HTMLButtonElement>('[aria-label="Pan right"]')!;
    const helpCopy = target.querySelector<HTMLElement>('#reader-image-viewer-help');

    expect(panLeftBtn.classList.contains('viewer-btn')).toBe(true);
    expect(panUpBtn.classList.contains('viewer-btn')).toBe(true);
    expect(panDownBtn.classList.contains('viewer-btn')).toBe(true);
    expect(panRightBtn.classList.contains('viewer-btn')).toBe(true);
    expect(helpCopy?.textContent).toContain('pan buttons');

    // At Fit scale, all four directional pan controls report aria-disabled="true" and remain focusable
    for (const btn of [panLeftBtn, panUpBtn, panDownBtn, panRightBtn]) {
      expect(btn.disabled).toBe(false);
      expect(btn.getAttribute('aria-disabled')).toBe('true');
      btn.click();
      flushSync();
    }
    expect(parsePanTransform(img.style.transform)).toEqual({ x: 0, y: 0 });

    // Zoom to 100% natural size: maxPanX = 605, maxPanY = 270
    actualBtn.click();
    flushSync();
    for (const btn of [panLeftBtn, panUpBtn, panDownBtn, panRightBtn]) {
      expect(btn.getAttribute('aria-disabled')).toBe('false');
    }

    // Pan left via single clicks until left stage bound (+605)
    panLeftBtn.focus();
    for (let i = 0; i < 12; i += 1) {
      panLeftBtn.click();
      flushSync();
    }
    expect(parsePanTransform(img.style.transform).x).toBe(605);
    expect(panLeftBtn.getAttribute('aria-disabled')).toBe('true');
    expect(panRightBtn.getAttribute('aria-disabled')).toBe('false');
    expect(document.activeElement).toBe(panLeftBtn);

    // Pan up via single clicks until top stage bound (+270)
    panUpBtn.focus();
    for (let i = 0; i < 6; i += 1) {
      panUpBtn.click();
      flushSync();
    }
    expect(parsePanTransform(img.style.transform)).toEqual({ x: 605, y: 270 });
    expect(panUpBtn.getAttribute('aria-disabled')).toBe('true');
    expect(panDownBtn.getAttribute('aria-disabled')).toBe('false');
    expect(document.activeElement).toBe(panUpBtn);

    // Pan right via single clicks until right stage bound (-605)
    panRightBtn.focus();
    for (let i = 0; i < 20; i += 1) {
      panRightBtn.click();
      flushSync();
    }
    expect(parsePanTransform(img.style.transform)).toEqual({ x: -605, y: 270 });
    expect(panRightBtn.getAttribute('aria-disabled')).toBe('true');
    expect(panLeftBtn.getAttribute('aria-disabled')).toBe('false');
    expect(document.activeElement).toBe(panRightBtn);

    // Pan down via single clicks until bottom stage bound (-270)
    panDownBtn.focus();
    for (let i = 0; i < 10; i += 1) {
      panDownBtn.click();
      flushSync();
    }
    expect(parsePanTransform(img.style.transform)).toEqual({ x: -605, y: -270 });
    expect(panDownBtn.getAttribute('aria-disabled')).toBe('true');
    expect(panUpBtn.getAttribute('aria-disabled')).toBe('false');
    expect(document.activeElement).toBe(panDownBtn);

    // Returning to Fit resets pan and disables all directional pan controls again
    fitBtn.click();
    flushSync();
    for (const btn of [panLeftBtn, panUpBtn, panDownBtn, panRightBtn]) {
      expect(btn.getAttribute('aria-disabled')).toBe('true');
    }
  });
});
