// @vitest-environment jsdom

import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { focusModal } from '../a11y/modal-focus';
import { SUPPORTED_LOCALES, setLocalePreference, syncDocumentLang, t } from '../i18n/index.svelte';
import type { ReaderIllustration } from '../reader/session';
import ReaderImageViewer from './ReaderImageViewer.svelte';
import viewerSource from './ReaderImageViewer.svelte?raw';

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

interface CssViewportEnv {
  vw: number;
  vh: number;
  rem: number;
}

function splitTopLevelCssArgs(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(expr.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts.filter(Boolean);
}

function evaluateCssLength(raw: string | undefined, env: CssViewportEnv, fallback: number): number {
  if (!raw) return fallback;
  const value = raw.trim();
  if (!value || value.startsWith('env(') || value.startsWith('var(')) return 0;
  if (value.startsWith('clamp(') && value.endsWith(')')) {
    const [minArg, preferredArg, maxArg] = splitTopLevelCssArgs(value.slice(6, -1));
    const minPx = evaluateCssLength(minArg, env, fallback);
    const prefPx = evaluateCssLength(preferredArg, env, fallback);
    const maxPx = evaluateCssLength(maxArg, env, fallback);
    return Math.min(maxPx, Math.max(minPx, prefPx));
  }
  if (value.startsWith('max(') && value.endsWith(')')) {
    const args = splitTopLevelCssArgs(value.slice(4, -1));
    return Math.max(...args.map((arg) => evaluateCssLength(arg, env, 0)));
  }
  if (value.startsWith('min(') && value.endsWith(')')) {
    const args = splitTopLevelCssArgs(value.slice(4, -1));
    return Math.min(...args.map((arg) => evaluateCssLength(arg, env, fallback)));
  }
  const remMatch = value.match(/^(-?\d+(?:\.\d+)?)rem$/);
  if (remMatch) return Number.parseFloat(remMatch[1]!) * env.rem;
  const dvhMatch = value.match(/^(-?\d+(?:\.\d+)?)d?vh$/);
  if (dvhMatch) return (Number.parseFloat(dvhMatch[1]!) / 100) * env.vh;
  const dvwMatch = value.match(/^(-?\d+(?:\.\d+)?)d?vw$/);
  if (dvwMatch) return (Number.parseFloat(dvwMatch[1]!) / 100) * env.vw;
  const pxMatch = value.match(/^(-?\d+(?:\.\d+)?)px$/);
  if (pxMatch) return Number.parseFloat(pxMatch[1]!);
  if (value === '0') return 0;
  return fallback;
}

function collectViewerRuleDeclarations(env: CssViewportEnv): Map<string, Map<string, string>> {
  const map = new Map<string, Map<string, string>>();
  const applyDeclarations = (selectorGroup: string, body: string) => {
    for (const rawSelector of selectorGroup.split(',')) {
      const cleanSelector = rawSelector
        .replace(/\.svelte-[A-Za-z0-9_-]+/g, '')
        .replace(/:where\(([^)]+)\)/g, '$1')
        .trim();
      if (!cleanSelector.startsWith('.')) continue;
      let decls = map.get(cleanSelector);
      if (!decls) {
        decls = new Map();
        map.set(cleanSelector, decls);
      }
      for (const stmt of body.split(';')) {
        const colon = stmt.indexOf(':');
        if (colon <= 0) continue;
        const prop = stmt.slice(0, colon).trim().toLowerCase();
        const val = stmt.slice(colon + 1).trim();
        if (prop && val) decls.set(prop, val);
      }
    }
  };

  const parseCssRules = (cssText: string) => {
    const cleaned = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
    let i = 0;
    while (i < cleaned.length) {
      while (i < cleaned.length && /\s/.test(cleaned[i]!)) i += 1;
      if (i >= cleaned.length) break;
      const openBrace = cleaned.indexOf('{', i);
      if (openBrace < 0) break;
      const prelude = cleaned.slice(i, openBrace).trim();
      let depth = 1;
      let cursor = openBrace + 1;
      while (cursor < cleaned.length && depth > 0) {
        if (cleaned[cursor] === '{') depth += 1;
        else if (cleaned[cursor] === '}') depth -= 1;
        cursor += 1;
      }
      const blockBody = cleaned.slice(openBrace + 1, cursor - 1);
      i = cursor;

      if (prelude.startsWith('@media')) {
        const maxW = prelude.match(/max-width:\s*(\d+)px/);
        const maxH = prelude.match(/max-height:\s*(\d+)px/);
        const matches =
          (maxW !== null && env.vw <= Number.parseInt(maxW[1]!, 10)) ||
          (maxH !== null && env.vh <= Number.parseInt(maxH[1]!, 10));
        if (matches) {
          parseCssRules(blockBody);
        }
      } else if (!prelude.startsWith('@')) {
        applyDeclarations(prelude, blockBody);
      }
    }
  };

  const styleMatch = viewerSource.match(/<style>([\s\S]*?)<\/style>/);
  if (styleMatch?.[1]) {
    parseCssRules(styleMatch[1]);
  }
  for (const styleEl of document.head.querySelectorAll('style')) {
    const text = styleEl.textContent ?? '';
    if (text.includes('viewer-toolbar')) {
      parseCssRules(text);
    }
  }
  return map;
}

interface ComputedViewerLayout {
  rects: Map<Element, DOMRect>;
  captionClientHeight: number;
  captionScrollHeight: number;
}

function measureGlyphRunWidth(text: string, fontSizePx: number): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0x2e80) {
      units += 1.0;
    } else {
      units += 0.58;
    }
  }
  return Math.ceil(units * fontSizePx);
}

function computeViewerLayout(dialog: HTMLElement): ComputedViewerLayout {
  const vw = window.innerWidth || 390;
  const vh = window.innerHeight || 844;
  const rootFontRaw = document.documentElement.style.fontSize || '16px';
  const rem = Number.parseFloat(rootFontRaw) || 16;
  const env: CssViewportEnv = { vw, vh, rem };
  const rules = collectViewerRuleDeclarations(env);
  const rects = new Map<Element, DOMRect>();

  rects.set(dialog, new DOMRect(0, 0, vw, vh));

  const toolbar = dialog.querySelector<HTMLElement>('.viewer-toolbar');
  const toolbarDecls = rules.get('.viewer-toolbar');
  const btnDecls = rules.get('.viewer-btn');
  const readoutDecls = rules.get('.viewer-zoom-readout');
  const stageDecls = rules.get('.viewer-stage');
  const captionDecls = rules.get('.viewer-caption');
  const primaryDecls = rules.get('.viewer-caption-primary');
  const secondaryDecls = rules.get('.viewer-caption-secondary');

  let toolbarHeight = 0;
  if (toolbar) {
    const padTop = evaluateCssLength(toolbarDecls?.get('padding-top'), env, 8);
    const padBottom = evaluateCssLength(toolbarDecls?.get('padding-bottom'), env, 8);
    const padLeft = evaluateCssLength(toolbarDecls?.get('padding-left'), env, 12);
    const padRight = evaluateCssLength(toolbarDecls?.get('padding-right'), env, 12);
    const gap = evaluateCssLength(toolbarDecls?.get('gap'), env, 6);
    const btnMinW = evaluateCssLength(btnDecls?.get('min-width'), env, 48);
    const btnMinH = evaluateCssLength(btnDecls?.get('min-height'), env, 48);
    const btnFont = evaluateCssLength(btnDecls?.get('font-size'), env, 14);
    const paddingParts = (btnDecls?.get('padding') ?? '6px 10px').split(/\s+/);
    const btnPadY = evaluateCssLength(paddingParts[0], env, 6);
    const btnPadX = evaluateCssLength(paddingParts[1] ?? paddingParts[0], env, 10);
    const readoutMinW = evaluateCssLength(readoutDecls?.get('min-width'), env, 42);
    const readoutFont = evaluateCssLength(readoutDecls?.get('font-size'), env, 13);

    const items: Array<{ el: HTMLElement; w: number; h: number; autoPush: boolean }> = [];
    const controlsWrapper = toolbar.querySelector<HTMLElement>('.viewer-controls');
    const children =
      rules.get('.viewer-controls')?.get('display') === 'contents' && controlsWrapper
        ? [
            ...Array.from(controlsWrapper.children),
            ...Array.from(toolbar.children).filter((child) => child !== controlsWrapper),
          ]
        : Array.from(toolbar.querySelectorAll<HTMLElement>('.viewer-btn, .viewer-zoom-readout'));

    for (const raw of children) {
      if (!(raw instanceof HTMLElement)) continue;
      if (raw.classList.contains('viewer-zoom-readout')) {
        const text = (raw.textContent ?? '').trim();
        const w = Math.max(readoutMinW, measureGlyphRunWidth(text, readoutFont) + 4);
        const h = Math.ceil(readoutFont * 1.2);
        items.push({ el: raw, w, h, autoPush: false });
      } else if (raw.classList.contains('viewer-btn')) {
        const hasIcon = raw.querySelector('svg') !== null;
        const text = (raw.textContent ?? '').trim();
        const contentW = hasIcon ? 20 : measureGlyphRunWidth(text, btnFont);
        const w = Math.max(btnMinW, contentW + btnPadX * 2 + 2);
        const h = Math.max(btnMinH, Math.ceil(btnFont * 1.2) + btnPadY * 2 + 2);
        items.push({
          el: raw,
          w,
          h,
          autoPush: raw.classList.contains('viewer-close-btn'),
        });
      }
    }

    const innerWidth = Math.max(1, vw - padLeft - padRight);
    const rows: Array<typeof items> = [];
    let currentRow: typeof items = [];
    let currentRowWidth = 0;
    for (const item of items) {
      const needed = currentRow.length === 0 ? item.w : currentRowWidth + gap + item.w;
      if (currentRow.length > 0 && needed > innerWidth) {
        rows.push(currentRow);
        currentRow = [item];
        currentRowWidth = item.w;
      } else {
        currentRow.push(item);
        currentRowWidth = needed;
      }
    }
    if (currentRow.length > 0) rows.push(currentRow);

    let y = padTop;
    for (const row of rows) {
      const rowHeight = Math.max(...row.map((item) => item.h));
      const usedWidth =
        row.reduce((sum, item) => sum + item.w, 0) + Math.max(0, row.length - 1) * gap;
      const spare = Math.max(0, innerWidth - usedWidth);
      let x = padLeft;
      for (const item of row) {
        if (item.autoPush) {
          x += spare;
        }
        const itemTop = y + (rowHeight - item.h) / 2;
        rects.set(item.el, new DOMRect(x, itemTop, item.w, item.h));
        x += item.w + gap;
      }
      y += rowHeight + gap;
    }
    toolbarHeight = (rows.length > 0 ? y - gap : padTop) + padBottom + 1;
    rects.set(toolbar, new DOMRect(0, 0, vw, toolbarHeight));
  }

  const stage = dialog.querySelector<HTMLElement>('.viewer-stage');
  const caption = dialog.querySelector<HTMLElement>('.viewer-caption');
  const stageMinH = evaluateCssLength(stageDecls?.get('min-height'), env, 0);

  let captionClientHeight = 0;
  let captionScrollHeight = 0;
  if (caption) {
    const capPadTop = evaluateCssLength(captionDecls?.get('padding-top'), env, 8);
    const capPadBottom = evaluateCssLength(captionDecls?.get('padding-bottom'), env, 10);
    const capPadLeft = evaluateCssLength(captionDecls?.get('padding-left'), env, 12);
    const capPadRight = evaluateCssLength(captionDecls?.get('padding-right'), env, 12);
    const capMaxH = evaluateCssLength(captionDecls?.get('max-height'), env, vh);
    const primaryFont = evaluateCssLength(primaryDecls?.get('font-size'), env, 14);
    const secondaryFont = evaluateCssLength(secondaryDecls?.get('font-size'), env, 13);

    const innerCapW = Math.max(40, vw - capPadLeft - capPadRight);
    const primaryText = caption.querySelector('.viewer-caption-primary')?.textContent?.trim() ?? '';
    const secondaryText =
      caption.querySelector('.viewer-caption-secondary')?.textContent?.trim() ?? '';
    const primaryLines = primaryText
      ? Math.max(1, Math.ceil(measureGlyphRunWidth(primaryText, primaryFont) / innerCapW))
      : 0;
    const secondaryLines = secondaryText
      ? Math.max(1, Math.ceil(measureGlyphRunWidth(secondaryText, secondaryFont) / innerCapW))
      : 0;
    const contentH =
      primaryLines * Math.ceil(primaryFont * 1.4) +
      (secondaryLines > 0 ? 4 + secondaryLines * Math.ceil(secondaryFont * 1.35) : 0);
    captionScrollHeight = Math.ceil(capPadTop + capPadBottom + 1 + contentH);
    const clampedBase = Math.min(captionScrollHeight, capMaxH);
    const remainingAfterStageFloor = Math.max(0, vh - toolbarHeight - stageMinH);
    captionClientHeight = Math.min(clampedBase, remainingAfterStageFloor);
  }

  const stageHeight = Math.max(stageMinH, vh - toolbarHeight - captionClientHeight);
  if (stage) {
    rects.set(stage, new DOMRect(0, toolbarHeight, vw, stageHeight));
  }
  if (caption) {
    rects.set(caption, new DOMRect(0, toolbarHeight + stageHeight, vw, captionClientHeight));
  }

  return { rects, captionClientHeight, captionScrollHeight };
}

describe('ReaderImageViewer', () => {
  let target: HTMLDivElement;
  let mounted: ReturnType<typeof mount> | null = null;
  const originalClientHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight');
  const originalClientWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth');
  const originalScrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight');

  function setViewportAndScale(width: number, height: number, rootFontPx = 16): void {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: width,
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: height,
    });
    document.documentElement.style.fontSize = `${rootFontPx}px`;
    window.dispatchEvent(new Event('resize'));
  }

  function installRealLayoutEngine(): void {
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const dialog = this.closest<HTMLElement>('#reader-image-viewer');
      if (dialog) {
        const layout = computeViewerLayout(dialog);
        const computed = layout.rects.get(this);
        if (computed) return computed;
      }
      return originalGetBoundingClientRect.call(this);
    });

    Object.defineProperty(Element.prototype, 'clientWidth', {
      configurable: true,
      get(this: Element) {
        const dialog = this.closest?.('#reader-image-viewer') as HTMLElement | null;
        if (dialog) {
          const rect = computeViewerLayout(dialog).rects.get(this);
          if (rect) return Math.round(rect.width);
        }
        return originalClientWidth?.get ? originalClientWidth.get.call(this) : 0;
      },
    });

    Object.defineProperty(Element.prototype, 'clientHeight', {
      configurable: true,
      get(this: Element) {
        const dialog = this.closest?.('#reader-image-viewer') as HTMLElement | null;
        if (dialog) {
          const layout = computeViewerLayout(dialog);
          if (this.id === 'reader-image-viewer-caption') {
            return Math.round(layout.captionClientHeight);
          }
          const rect = layout.rects.get(this);
          if (rect) return Math.round(rect.height);
        }
        return originalClientHeight?.get ? originalClientHeight.get.call(this) : 0;
      },
    });

    Object.defineProperty(Element.prototype, 'scrollHeight', {
      configurable: true,
      get(this: Element) {
        const dialog = this.closest?.('#reader-image-viewer') as HTMLElement | null;
        if (dialog && this.id === 'reader-image-viewer-caption') {
          return Math.round(computeViewerLayout(dialog).captionScrollHeight);
        }
        return originalScrollHeight?.get ? originalScrollHeight.get.call(this) : 0;
      },
    });
  }

  beforeEach(async () => {
    await setLocalePreference('en');
    document.body.innerHTML = '';
    target = document.createElement('div');
    document.body.appendChild(target);
    setViewportAndScale(390, 844, 16);
    installRealLayoutEngine();
  });

  afterEach(async () => {
    if (mounted) {
      unmount(mounted);
      mounted = null;
    }
    if (originalClientWidth) {
      Object.defineProperty(Element.prototype, 'clientWidth', originalClientWidth);
    }
    if (originalClientHeight) {
      Object.defineProperty(Element.prototype, 'clientHeight', originalClientHeight);
    }
    if (originalScrollHeight) {
      Object.defineProperty(Element.prototype, 'scrollHeight', originalScrollHeight);
    }
    document.documentElement.style.fontSize = '';
    await setLocalePreference('en');
    syncDocumentLang('en');
    vi.restoreAllMocks();
  });

  it('zooms to 100% and beyond, pans to all four corners, supports pinch zoom, and focuses Zoom in when fitScale <= 1', async () => {
    const onClose = vi.fn();
    const illustration: ReaderIllustration = {
      src: 'blob:test-illustration',
      alt: 'Detailed schematic of the main gearbox assembly',
      caption: 'Figure 4.3: Main gearbox assembly.',
      naturalWidth: 1600,
      naturalHeight: 1200,
      revokeOnClose: true,
    };

    let dialogEl: HTMLElement | null = null;
    mounted = mount(ReaderImageViewer, {
      target,
      props: {
        illustration,
        onClose,
        get dialogElement() {
          return dialogEl;
        },
        set dialogElement(val: HTMLElement | null) {
          dialogEl = val;
        },
      },
    });
    await tick();
    flushSync();

    const dialog = target.querySelector<HTMLElement>('#reader-image-viewer[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute('aria-modal')).toBe('true');

    // Initial modal focus skips natively disabled Zoom out when fitScale <= 1 and lands on Zoom in
    focusModal(
      () => dialog,
      (container) =>
        container.querySelector<HTMLElement>(
          '[data-viewer-action="zoom-out"]:not([disabled]):not([aria-disabled="true"]), [data-viewer-action="zoom-in"]:not([disabled]):not([aria-disabled="true"]), [data-viewer-action="close"]:not([disabled]):not([aria-disabled="true"])',
        ),
    );
    await tick();

    const zoomOutBtn = target.querySelector<HTMLButtonElement>('[data-viewer-action="zoom-out"]')!;
    const zoomInBtn = target.querySelector<HTMLButtonElement>('[data-viewer-action="zoom-in"]')!;
    const closeBtn = target.querySelector<HTMLButtonElement>('[data-viewer-action="close"]')!;
    expect(zoomOutBtn.disabled).toBe(true);
    expect(zoomOutBtn.hasAttribute('aria-disabled')).toBe(false);
    expect(document.activeElement).toBe(zoomInBtn);

    // Standard 390x844 viewport buttons keep >= 48px target size
    for (const btn of dialog.querySelectorAll<HTMLElement>('.viewer-btn')) {
      const rect = btn.getBoundingClientRect();
      expect(rect.width).toBeGreaterThanOrEqual(48);
      expect(rect.height).toBeGreaterThanOrEqual(48);
    }

    // Caption and alt text rendered as plain strings; short caption is not keyboard-tabbable
    const captionFooter = target.querySelector<HTMLElement>('#reader-image-viewer-caption')!;
    expect(captionFooter).not.toBeNull();
    expect(captionFooter.textContent).toContain('Figure 4.3: Main gearbox assembly.');
    expect(captionFooter.textContent).toContain('Detailed schematic of the main gearbox assembly');
    expect(captionFooter.hasAttribute('tabindex')).toBe(false);

    const img = target.querySelector<HTMLImageElement>('.viewer-image')!;
    const stage = target.querySelector<HTMLDivElement>('.viewer-stage')!;
    const stageRect = stage.getBoundingClientRect();
    expect(stageRect.width).toBe(390);
    expect(stageRect.height).toBeGreaterThan(600);

    const fitBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Fit illustration to screen"]',
    )!;
    const actualBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Show illustration at 100% actual size"]',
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

    const expectedMaxPanX = (1600 - stageRect.width) / 2;
    const expectedMaxPanY = (1200 - stageRect.height) / 2;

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

    dragBy(1000, 1000);
    expect(parsePanTransform(img.style.transform)).toEqual({
      x: expectedMaxPanX,
      y: expectedMaxPanY,
    });

    dragBy(-2000, 200);
    expect(parsePanTransform(img.style.transform)).toEqual({
      x: -expectedMaxPanX,
      y: expectedMaxPanY,
    });

    dragBy(-200, -1000);
    expect(parsePanTransform(img.style.transform)).toEqual({
      x: -expectedMaxPanX,
      y: -expectedMaxPanY,
    });

    dragBy(2000, -200);
    expect(parsePanTransform(img.style.transform)).toEqual({
      x: expectedMaxPanX,
      y: -expectedMaxPanY,
    });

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

    // Escape dismissal
    closeBtn.focus();
    dialog.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('maintains >= 120px stage floor, >= 44px compact buttons, unclipped Close across all 8 locales at 32px root font on 320x568 and 568x320, and scrolls overflowing captions by keyboard', async () => {
    const longCaption = Array.from(
      { length: 14 },
      (_, idx) =>
        `Clause ${idx + 1}: Hydraulic manifold pressure routing and thermal relief valve telemetry notes.`,
    ).join(' ');
    const illustration: ReaderIllustration = {
      src: 'blob:compact-diagram',
      alt: 'Detailed multi-stage hydraulic manifold and relief circuit diagram',
      caption: longCaption,
      naturalWidth: 2400,
      naturalHeight: 1600,
      revokeOnClose: true,
    };

    let dialogEl: HTMLElement | null = null;
    mounted = mount(ReaderImageViewer, {
      target,
      props: {
        illustration,
        onClose: vi.fn(),
        get dialogElement() {
          return dialogEl;
        },
        set dialogElement(val: HTMLElement | null) {
          dialogEl = val;
        },
      },
    });
    await tick();
    flushSync();

    const dialog = target.querySelector<HTMLElement>('#reader-image-viewer')!;
    const stage = dialog.querySelector<HTMLElement>('.viewer-stage')!;
    const caption = dialog.querySelector<HTMLElement>('#reader-image-viewer-caption')!;
    const closeBtn = dialog.querySelector<HTMLButtonElement>('[data-viewer-action="close"]')!;
    const zoomInBtn = dialog.querySelector<HTMLButtonElement>('[data-viewer-action="zoom-in"]')!;

    for (const [vw, vh] of [
      [320, 568],
      [568, 320],
    ] as const) {
      setViewportAndScale(vw, vh, 32);
      for (const { code } of SUPPORTED_LOCALES) {
        await setLocalePreference(code);
        await tick();
        flushSync();
        window.dispatchEvent(new Event('resize'));
        await Promise.resolve();
        flushSync();

        expect(closeBtn.getAttribute('aria-label')).toBe(t('reader.imageViewer.closeAriaLabel'));

        const stageRect = stage.getBoundingClientRect();
        expect(stageRect.height).toBeGreaterThanOrEqual(120);

        const closeRect = closeBtn.getBoundingClientRect();
        expect(closeRect.left).toBeGreaterThanOrEqual(0);
        expect(closeRect.top).toBeGreaterThanOrEqual(0);
        expect(closeRect.right).toBeLessThanOrEqual(vw);
        expect(closeRect.bottom).toBeLessThanOrEqual(vh);

        for (const btn of dialog.querySelectorAll<HTMLElement>('.viewer-btn')) {
          const btnRect = btn.getBoundingClientRect();
          expect(btnRect.width).toBeGreaterThanOrEqual(44);
          expect(btnRect.height).toBeGreaterThanOrEqual(44);
          expect(btnRect.height).toBeLessThan(96);
        }
      }
    }

    // Overflowing caption exposes tabindex="0", sits in the modal Tab ring, and scrolls via ArrowDown / PageDown
    await setLocalePreference('en');
    setViewportAndScale(568, 320, 32);
    await tick();
    flushSync();

    expect(caption.scrollHeight).toBeGreaterThan(caption.clientHeight);
    expect(caption.getAttribute('tabindex')).toBe('0');

    // Tab wrapping from caption (last focusable element) wraps to Zoom in (first enabled control)
    caption.focus();
    const wrapForward = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    caption.dispatchEvent(wrapForward);
    expect(wrapForward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(zoomInBtn);

    // Shift+Tab from Zoom in wraps back to the overflowing caption
    const wrapBackward = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    zoomInBtn.dispatchEvent(wrapBackward);
    expect(wrapBackward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(caption);

    // ArrowDown and PageDown advance caption.scrollTop without panning the stage
    caption.scrollTop = 0;
    const arrowDown = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
      cancelable: true,
    });
    caption.dispatchEvent(arrowDown);
    expect(arrowDown.defaultPrevented).toBe(true);
    const afterArrowDown = caption.scrollTop;
    expect(afterArrowDown).toBeGreaterThan(0);

    const pageDown = new KeyboardEvent('keydown', {
      key: 'PageDown',
      bubbles: true,
      cancelable: true,
    });
    caption.dispatchEvent(pageDown);
    expect(pageDown.defaultPrevented).toBe(true);
    expect(caption.scrollTop).toBeGreaterThan(afterArrowDown);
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

    vi.restoreAllMocks();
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

    vi.restoreAllMocks();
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

    vi.restoreAllMocks();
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

  it('applies source language and direction tags to zoomed captions and descriptions while keeping toolbar controls in the UI locale', async () => {
    await setLocalePreference('ja');
    expect(document.documentElement.lang).toBe('ja');

    const illustration: ReaderIllustration = {
      src: 'blob:multilingual-illustration',
      alt: 'Plan détaillé du port nord',
      altLang: 'fr',
      altDir: 'ltr',
      caption: 'شكل ٢-١: خريطة أعماق الميناء الشمالي.',
      captionLang: 'ar',
      captionDir: 'rtl',
      naturalWidth: 1400,
      naturalHeight: 1000,
      revokeOnClose: false,
    };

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
    const primary = target.querySelector<HTMLParagraphElement>('.viewer-caption-primary')!;
    const secondary = target.querySelector<HTMLParagraphElement>('.viewer-caption-secondary')!;
    const closeBtn = target.querySelector<HTMLButtonElement>('.viewer-toolbar > button')!;

    expect(img.getAttribute('alt')).toBe('Plan détaillé du port nord');
    expect(img.getAttribute('lang')).toBe('fr');
    expect(img.getAttribute('dir')).toBe('ltr');

    expect(primary.textContent?.trim()).toBe('شكل ٢-١: خريطة أعماق الميناء الشمالي.');
    expect(primary.getAttribute('lang')).toBe('ar');
    expect(primary.getAttribute('dir')).toBe('rtl');

    expect(secondary.textContent?.trim()).toBe('Plan détaillé du port nord');
    expect(secondary.getAttribute('lang')).toBe('fr');
    expect(secondary.getAttribute('dir')).toBe('ltr');

    // Outer viewer buttons inherit the active Japanese UI locale without book-language overrides
    expect(closeBtn.hasAttribute('lang')).toBe(false);
    expect(document.documentElement.lang).toBe('ja');
  });

  it('uses caption language on the image when alt is empty, and keeps the fallback image label in the active UI locale when book text is absent', async () => {
    await setLocalePreference('fr');
    expect(document.documentElement.lang).toBe('fr');

    const captionOnly: ReaderIllustration = {
      src: 'blob:caption-only',
      alt: '',
      caption: 'Abb. 4: Querschnitt der Dampfturbine.',
      captionLang: 'de',
      captionDir: 'ltr',
      naturalWidth: 1200,
      naturalHeight: 800,
      revokeOnClose: false,
    };

    mounted = mount(ReaderImageViewer, {
      target,
      props: {
        illustration: captionOnly,
        onClose: vi.fn(),
      },
    });
    await tick();
    flushSync();

    let img = target.querySelector<HTMLImageElement>('.viewer-image')!;
    const primary = target.querySelector<HTMLParagraphElement>('.viewer-caption-primary')!;
    expect(img.getAttribute('alt')).toBe('Abb. 4: Querschnitt der Dampfturbine.');
    expect(img.getAttribute('lang')).toBe('de');
    expect(img.getAttribute('dir')).toBe('ltr');
    expect(primary.getAttribute('lang')).toBe('de');
    expect(primary.getAttribute('dir')).toBe('ltr');
    expect(target.querySelector('.viewer-caption-secondary')).toBeNull();

    unmount(mounted);
    mounted = null;

    await setLocalePreference('ja');
    expect(document.documentElement.lang).toBe('ja');

    const unlabelled: ReaderIllustration = {
      src: 'blob:unlabelled',
      alt: '',
      altLang: 'de',
      altDir: 'ltr',
      caption: '',
      captionLang: 'de',
      captionDir: 'ltr',
      naturalWidth: 800,
      naturalHeight: 600,
      revokeOnClose: false,
    };

    mounted = mount(ReaderImageViewer, {
      target,
      props: {
        illustration: unlabelled,
        onClose: vi.fn(),
      },
    });
    await tick();
    flushSync();

    img = target.querySelector<HTMLImageElement>('.viewer-image')!;
    expect(img.getAttribute('alt')).toBe('書籍の挿絵');
    expect(img.hasAttribute('lang')).toBe(false);
    expect(img.hasAttribute('dir')).toBe(false);
    expect(target.querySelector('#reader-image-viewer-caption')).toBeNull();
  });

  it('exposes localized role="region" and aria-label on overflowing captions across all 8 locales, leaves non-panning keys uncancelled, and scrolls captions from 0 to maxScrollTop without panning when zoomed', async () => {
    const longCaption = Array.from(
      { length: 24 },
      (_, idx) => `Segment ${idx + 1}: Extended archival plate transcription for keyboard review.`,
    ).join(' ');
    const illustration: ReaderIllustration = {
      src: 'blob:caption-landmark-locales',
      alt: 'Archival plate diagram',
      caption: longCaption,
      naturalWidth: 1600,
      naturalHeight: 1200,
      revokeOnClose: false,
    };

    const captionClientH = 120;
    let captionScrollH = 120; // Initially non-overflowing
    vi.restoreAllMocks();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList?.contains('viewer-stage')) {
        return new DOMRect(0, 56, 390, 560);
      }
      return new DOMRect(0, 0, 390, 844);
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.id === 'reader-image-viewer-caption') return captionClientH;
      if (this.classList?.contains('viewer-stage')) return 560;
      return 48;
    });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.id === 'reader-image-viewer-caption') return captionScrollH;
      return 48;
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

    const stage = target.querySelector<HTMLElement>('.viewer-stage')!;
    const caption = target.querySelector<HTMLElement>('#reader-image-viewer-caption')!;
    const img = target.querySelector<HTMLImageElement>('.viewer-image')!;
    const zoomInBtn = target.querySelector<HTMLButtonElement>('[data-viewer-action="zoom-in"]')!;

    // Short caption omits tabindex, role, and aria-label
    expect(caption.hasAttribute('tabindex')).toBe(false);
    expect(caption.hasAttribute('role')).toBe(false);
    expect(caption.hasAttribute('aria-label')).toBe(false);

    // At fit zoom (canPan === false), ArrowUp, ArrowDown, PageUp, PageDown, and Space on stage are not cancelled
    stage.focus();
    for (const key of ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', ' ']) {
      const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      stage.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(parsePanTransform(img.style.transform)).toEqual({ x: 0, y: 0 });

    // Overflowing caption sets tabindex="0", role="region", and localized aria-label across all 8 locales
    captionScrollH = 520;
    window.dispatchEvent(new Event('resize'));
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    await tick();
    flushSync();

    for (const locale of SUPPORTED_LOCALES) {
      await setLocalePreference(locale.code);
      await tick();
      flushSync();
      expect(caption.getAttribute('tabindex')).toBe('0');
      expect(caption.getAttribute('role')).toBe('region');
      expect(caption.getAttribute('aria-label')).toBe(t('reader.imageViewer.captionAriaLabel'));
      expect(caption.getAttribute('aria-label')?.trim().length).toBeGreaterThan(0);
    }
    await setLocalePreference('en');
    await tick();
    flushSync();

    // Sequential order places .viewer-stage directly before #reader-image-viewer-caption, which wraps to zoomInBtn
    expect(Boolean(stage.compareDocumentPosition(caption) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
      true,
    );
    stage.focus();
    const tabFromStage = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    stage.dispatchEvent(tabFromStage);
    expect(tabFromStage.defaultPrevented).toBe(false);

    caption.focus();
    const tabFromCaption = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    caption.dispatchEvent(tabFromCaption);
    expect(tabFromCaption.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(zoomInBtn);

    // Zoom in so canPan is true, pan slightly, then focus caption and verify Arrow/Page/Space/Home/End scroll caption from 0 to maxScrollTop without panning
    zoomInBtn.click();
    zoomInBtn.click();
    flushSync();
    stage.focus();
    const panRightKey = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      bubbles: true,
      cancelable: true,
    });
    stage.dispatchEvent(panRightKey);
    expect(panRightKey.defaultPrevented).toBe(true);
    const panBeforeCaptionKeys = parsePanTransform(img.style.transform);

    const maxScrollTop = captionScrollH - captionClientH;
    caption.scrollTop = 0;
    caption.focus();

    const dispatchCaptionKey = (key: string, shiftKey = false): KeyboardEvent => {
      const ev = new KeyboardEvent('keydown', {
        key,
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      caption.dispatchEvent(ev);
      return ev;
    };

    expect(dispatchCaptionKey('ArrowDown').defaultPrevented).toBe(true);
    expect(caption.scrollTop).toBe(40);

    expect(dispatchCaptionKey('ArrowUp').defaultPrevented).toBe(true);
    expect(caption.scrollTop).toBe(0);

    expect(dispatchCaptionKey(' ').defaultPrevented).toBe(true);
    expect(caption.scrollTop).toBe(105);

    expect(dispatchCaptionKey(' ', true).defaultPrevented).toBe(true);
    expect(caption.scrollTop).toBe(0);

    expect(dispatchCaptionKey('PageDown').defaultPrevented).toBe(true);
    expect(caption.scrollTop).toBe(105);

    expect(dispatchCaptionKey('PageUp').defaultPrevented).toBe(true);
    expect(caption.scrollTop).toBe(0);

    expect(dispatchCaptionKey('End').defaultPrevented).toBe(true);
    expect(caption.scrollTop).toBe(maxScrollTop);

    expect(dispatchCaptionKey('Home').defaultPrevented).toBe(true);
    expect(caption.scrollTop).toBe(0);

    // Focusing a toolbar button still routes PageDown/PageUp to the overflowing caption
    zoomInBtn.focus();
    const toolbarPageDown = new KeyboardEvent('keydown', {
      key: 'PageDown',
      bubbles: true,
      cancelable: true,
    });
    zoomInBtn.dispatchEvent(toolbarPageDown);
    expect(toolbarPageDown.defaultPrevented).toBe(true);
    expect(caption.scrollTop).toBe(105);

    const toolbarPageUp = new KeyboardEvent('keydown', {
      key: 'PageUp',
      bubbles: true,
      cancelable: true,
    });
    zoomInBtn.dispatchEvent(toolbarPageUp);
    expect(toolbarPageUp.defaultPrevented).toBe(true);
    expect(caption.scrollTop).toBe(0);

    expect(parsePanTransform(img.style.transform)).toEqual(panBeforeCaptionKeys);
  });

  it('scopes single-character zoom and reset shortcuts (+, =, -, _, 0, 1) to focused .viewer-stage', async () => {
    const longCaption = Array.from(
      { length: 24 },
      (_, idx) => `Segment ${idx + 1}: Extended archival plate transcription for keyboard review.`,
    ).join(' ');
    const illustration: ReaderIllustration = {
      src: 'blob:stage-character-shortcuts',
      alt: 'Archival plate diagram',
      caption: longCaption,
      naturalWidth: 1600,
      naturalHeight: 1200,
      revokeOnClose: false,
    };

    const onClose = vi.fn();
    vi.restoreAllMocks();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList?.contains('viewer-stage')) {
        return new DOMRect(0, 56, 390, 560);
      }
      return new DOMRect(0, 0, 390, 844);
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.id === 'reader-image-viewer-caption') return 120;
      if (this.classList?.contains('viewer-stage')) return 560;
      return 48;
    });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.id === 'reader-image-viewer-caption') return 520;
      return 48;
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
    const stage = target.querySelector<HTMLElement>('.viewer-stage')!;
    const caption = target.querySelector<HTMLElement>('#reader-image-viewer-caption')!;
    const img = target.querySelector<HTMLImageElement>('.viewer-image')!;
    const zoomInBtn = target.querySelector<HTMLButtonElement>('[data-viewer-action="zoom-in"]')!;
    const closeBtn = target.querySelector<HTMLButtonElement>('[data-viewer-action="close"]')!;
    const fitBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Fit illustration to screen"]',
    )!;
    const actualBtn = target.querySelector<HTMLButtonElement>(
      '[aria-label="Show illustration at 100% actual size"]',
    )!;

    const dispatchKey = (el: HTMLElement, key: string): KeyboardEvent => {
      const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      flushSync();
      return ev;
    };

    const charKeys = ['+', '=', '-', '_', '0', '1'] as const;

    // When .viewer-stage has focus, all six character shortcuts trigger zoom/reset and call preventDefault()
    stage.focus();
    expect(document.activeElement).toBe(stage);

    const fitWidth = Number.parseFloat(img.style.width);
    expect(fitBtn.getAttribute('aria-pressed')).toBe('true');

    const plusEv = dispatchKey(stage, '+');
    expect(plusEv.defaultPrevented).toBe(true);
    const widthAfterPlus = Number.parseFloat(img.style.width);
    expect(widthAfterPlus).toBeGreaterThan(fitWidth);

    const equalsEv = dispatchKey(stage, '=');
    expect(equalsEv.defaultPrevented).toBe(true);
    const widthAfterEquals = Number.parseFloat(img.style.width);
    expect(widthAfterEquals).toBeGreaterThan(widthAfterPlus);

    const minusEv = dispatchKey(stage, '-');
    expect(minusEv.defaultPrevented).toBe(true);
    const widthAfterMinus = Number.parseFloat(img.style.width);
    expect(widthAfterMinus).toBeLessThan(widthAfterEquals);

    const underscoreEv = dispatchKey(stage, '_');
    expect(underscoreEv.defaultPrevented).toBe(true);
    const widthAfterUnderscore = Number.parseFloat(img.style.width);
    expect(widthAfterUnderscore).toBeLessThan(widthAfterMinus);

    const actualEv = dispatchKey(stage, '1');
    expect(actualEv.defaultPrevented).toBe(true);
    expect(actualBtn.getAttribute('aria-pressed')).toBe('true');
    expect(img.style.width).toBe('1600px');

    const fitEv = dispatchKey(stage, '0');
    expect(fitEv.defaultPrevented).toBe(true);
    expect(fitBtn.getAttribute('aria-pressed')).toBe('true');
    expect(Number.parseFloat(img.style.width)).toBeCloseTo(fitWidth, 1);

    // Zoom in once so every shortcut (+, =, -, _, 0, 1) would noticeably change state if it fired
    zoomInBtn.click();
    flushSync();
    const midWidth = img.style.width;
    expect(fitBtn.getAttribute('aria-pressed')).toBe('false');
    expect(actualBtn.getAttribute('aria-pressed')).toBe('false');

    // On toolbar buttons, character shortcuts neither change zoom nor call preventDefault()
    for (const btn of [zoomInBtn, closeBtn]) {
      btn.focus();
      expect(document.activeElement).toBe(btn);
      for (const key of charKeys) {
        const btnEv = dispatchKey(btn, key);
        expect(btnEv.defaultPrevented).toBe(false);
        expect(img.style.width).toBe(midWidth);

        // Events dispatched directly on #reader-image-viewer while toolbar button has focus are also ignored
        const dialogEv = dispatchKey(dialog, key);
        expect(dialogEv.defaultPrevented).toBe(false);
        expect(img.style.width).toBe(midWidth);

        // Events targeting .viewer-stage while focus remains on toolbar button are also ignored
        const stageEv = dispatchKey(stage, key);
        expect(stageEv.defaultPrevented).toBe(false);
        expect(img.style.width).toBe(midWidth);
      }
    }

    // On #reader-image-viewer-caption, character shortcuts neither change zoom nor call preventDefault()
    window.dispatchEvent(new Event('resize'));
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    await tick();
    flushSync();
    caption.focus();
    expect(document.activeElement).toBe(caption);
    for (const key of charKeys) {
      const captionEv = dispatchKey(caption, key);
      expect(captionEv.defaultPrevented).toBe(false);
      expect(img.style.width).toBe(midWidth);
    }

    // When syncDisabledZoomFocus moves focus from a disabled zoom button to .viewer-stage, stage shortcuts work
    zoomInBtn.focus();
    let guard = 0;
    while (!zoomInBtn.disabled && guard < 25) {
      zoomInBtn.click();
      flushSync();
      guard += 1;
    }
    expect(zoomInBtn.disabled).toBe(true);
    expect(document.activeElement).toBe(stage);
    const maxWidth = Number.parseFloat(img.style.width);

    const stageMinusAfterLimit = dispatchKey(stage, '-');
    expect(stageMinusAfterLimit.defaultPrevented).toBe(true);
    expect(Number.parseFloat(img.style.width)).toBeLessThan(maxWidth);

    const stageResetAfterLimit = dispatchKey(stage, '0');
    expect(stageResetAfterLimit.defaultPrevented).toBe(true);
    expect(fitBtn.getAttribute('aria-pressed')).toBe('true');

    // Escape still closes when a toolbar button has focus
    closeBtn.focus();
    const escEv = dispatchKey(closeBtn, 'Escape');
    expect(escEv.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
  });
});
