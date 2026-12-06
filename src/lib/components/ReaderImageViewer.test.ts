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
