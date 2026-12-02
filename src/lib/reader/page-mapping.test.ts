// @vitest-environment jsdom

import { Layout, Rendition } from 'epubjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPageMappingController,
  patchPageMapping,
  type EpubCfiPair,
  type EpubMappingContentsLike,
  type EpubMappingLike,
} from './page-mapping';

interface DefaultViewManagerInstance {
  mapping: EpubMappingLike;
  layout: Layout;
  settings: { direction: string; axis: string };
  setLayout: (layout: Layout) => void;
  updateAxis: (axis: string, force?: boolean) => void;
}

type DefaultViewManagerConstructor = new (options: {
  settings: { direction: string; axis: string };
}) => DefaultViewManagerInstance;

const DefaultViewManager = (
  Rendition.prototype as unknown as {
    requireManager: (name: string) => DefaultViewManagerConstructor;
  }
).requireManager('default');

function createEpubMapping(options: {
  columnWidth?: number;
  height?: number;
  direction?: 'ltr' | 'rtl';
  axis?: 'horizontal' | 'vertical';
}): EpubMappingLike {
  const columnWidth = options.columnWidth ?? 300;
  const height = options.height ?? 400;
  const direction = options.direction ?? 'ltr';
  const axis = options.axis ?? 'horizontal';
  const layout = new Layout({
    layout: 'reflowable',
    spread: 'none',
    minSpreadWidth: 800,
    evenSpreads: false,
  });
  layout.flow(axis === 'vertical' ? 'scrolled-doc' : 'paginated');
  layout.calculate(columnWidth, height, 0);
  const manager = new DefaultViewManager({ settings: { direction, axis } });
  manager.layout = layout;
  manager.setLayout(layout);
  return manager.mapping;
}

interface NodeBoxGeometry {
  columnStart: number;
  columnSpan?: number;
  inlineOffset?: number;
  inlineWidth?: number;
  blockTop?: number;
  blockHeight?: number;
  zeroRect?: boolean;
}

interface SimulatedLayoutConfig {
  mode: 'ltr' | 'rtl' | 'vertical';
  columnSize: number;
  totalColumns: number;
  getNodeGeometry: (element: HTMLElement, textNode: Text) => NodeBoxGeometry;
}

function installSimulatedRangeGeometry(configRef: { current: SimulatedLayoutConfig }): {
  getCallCount: () => number;
  resetCallCount: () => void;
  restore: () => void;
} {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    Range.prototype,
    'getBoundingClientRect',
  );
  let callCount = 0;

  const computeRect = function (this: Range): DOMRect {
    callCount += 1;
    const { mode, columnSize, totalColumns, getNodeGeometry } = configRef.current;
    const container = this.startContainer;
    if (container.nodeType !== Node.TEXT_NODE) {
      return new DOMRect(0, 0, columnSize * totalColumns, 400);
    }
    const textNode = container as Text;
    const parent = textNode.parentElement;
    if (
      !parent ||
      parent.hasAttribute('hidden') ||
      parent.style.display === 'none' ||
      parent.closest('[hidden], [style*="display: none"], [style*="display:none"]')
    ) {
      return new DOMRect(0, 0, 0, 0);
    }
    const geom = getNodeGeometry(parent, textNode);
    if (geom.zeroRect) {
      return new DOMRect(0, 0, 0, 0);
    }

    const fullLength = Math.max(1, textNode.data.length);
    const startRatio = Math.max(0, Math.min(1, this.startOffset / fullLength));
    const endRatio = Math.max(startRatio, Math.min(1, this.endOffset / fullLength));
    const span = Math.max(1, geom.columnSpan ?? 1);

    if (mode === 'vertical') {
      const baseTop = geom.columnStart * columnSize + (geom.blockTop ?? 12);
      const totalHeight =
        span > 1 ? (span - 1) * columnSize + (geom.blockHeight ?? 48) : (geom.blockHeight ?? 36);
      const top = baseTop + totalHeight * startRatio;
      const bottom = baseTop + totalHeight * endRatio;
      return new DOMRect(16, top, 268, Math.max(1, bottom - top));
    }

    if (mode === 'rtl') {
      // Column 0 in reading order is rightmost: [(totalColumns - 1) * W, totalColumns * W]
      const firstColRight =
        (totalColumns - geom.columnStart) * columnSize - (geom.inlineOffset ?? 16);
      const lastColLeft = (totalColumns - (geom.columnStart + span - 1) - 1) * columnSize + 16;
      const totalSpanWidth = Math.max(8, firstColRight - lastColLeft);
      const right = firstColRight - totalSpanWidth * startRatio;
      const left = firstColRight - totalSpanWidth * endRatio;
      return new DOMRect(
        left,
        geom.blockTop ?? 20,
        Math.max(1, right - left),
        geom.blockHeight ?? 22,
      );
    }

    // Horizontal LTR
    if (geom.inlineWidth !== undefined) {
      const baseLeft = geom.columnStart * columnSize + (geom.inlineOffset ?? 16);
      const left = baseLeft + geom.inlineWidth * startRatio;
      const right = baseLeft + geom.inlineWidth * endRatio;
      return new DOMRect(
        left,
        geom.blockTop ?? 20,
        Math.max(1, right - left),
        geom.blockHeight ?? 22,
      );
    }
    const baseLeft = geom.columnStart * columnSize + (geom.inlineOffset ?? 16);
    const lastRight = (geom.columnStart + span) * columnSize - 16;
    const totalSpanWidth = Math.max(8, lastRight - baseLeft);
    const left = baseLeft + totalSpanWidth * startRatio;
    const right = baseLeft + totalSpanWidth * endRatio;
    return new DOMRect(
      left,
      geom.blockTop ?? 20,
      Math.max(1, right - left),
      geom.blockHeight ?? 22,
    );
  };

  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    writable: true,
    value: computeRect,
  });

  return {
    getCallCount: () => callCount,
    resetCallCount: () => {
      callCount = 0;
    },
    restore: () => {
      if (originalDescriptor) {
        Object.defineProperty(Range.prototype, 'getBoundingClientRect', originalDescriptor);
      } else {
        Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
      }
    },
  };
}

describe('page-mapping indexed binary search', () => {
  let restoreRange: (() => void) | null = null;

  beforeEach(() => {
    restoreRange = null;
  });

  afterEach(() => {
    restoreRange?.();
    restoreRange = null;
    vi.restoreAllMocks();
  });

  it('preserves exact start and end CFIs across LTR multi-column paragraphs and drop caps', () => {
    const doc = document.implementation.createHTMLDocument('ltr-chapter');
    const columnSize = 300;
    const paragraphCount = 120;
    const paragraphsPerColumn = 4;
    const totalColumns = Math.ceil(paragraphCount / paragraphsPerColumn) + 2;

    for (let i = 0; i < paragraphCount; i += 1) {
      const p = doc.createElement('p');
      p.dataset.idx = String(i);
      if (i % 15 === 0) {
        const dropCap = doc.createElement('span');
        dropCap.className = 'dropcap';
        dropCap.dataset.idx = String(i);
        dropCap.textContent = 'W';
        p.append(dropCap, doc.createTextNode(`ord ${i} begins a decorated paragraph with prose`));
      } else {
        p.textContent = `Paragraph ${i} carries steady prose across multiple words in column layout`;
      }
      doc.body.append(p);
    }

    const configRef: { current: SimulatedLayoutConfig } = {
      current: {
        mode: 'ltr',
        columnSize,
        totalColumns,
        getNodeGeometry: (element) => {
          const idx = Number(element.dataset.idx ?? element.parentElement?.dataset.idx ?? '0');
          const col = Math.floor(idx / paragraphsPerColumn);
          if (element.classList.contains('dropcap')) {
            // Simulated floated/shifted drop-cap box near right side of column
            return { columnStart: col, inlineOffset: 220, inlineWidth: 28, blockTop: 24 };
          }
          // Every 7th paragraph spans across two columns
          const columnSpan = idx % 7 === 3 ? 2 : 1;
          return {
            columnStart: col,
            columnSpan,
            inlineOffset: 16,
            blockTop: 20 + (idx % paragraphsPerColumn) * 60,
          };
        },
      },
    };
    const spy = installSimulatedRangeGeometry(configRef);
    restoreRange = spy.restore;

    const baseline = createEpubMapping({
      columnWidth: columnSize,
      direction: 'ltr',
      axis: 'horizontal',
    });
    const controller = createPageMappingController();
    const optimized = controller.patchMapping(
      createEpubMapping({ columnWidth: columnSize, direction: 'ltr', axis: 'horizontal' }),
    );
    const contents: EpubMappingContentsLike = { document: doc };
    const cfiBase = '/6/4[chap01]';

    for (let col = 0; col < totalColumns; col += 1) {
      const start = col * columnSize;
      const end = start + columnSize;
      const expected = baseline.page(contents, cfiBase, start, end);
      const actual = optimized.page(contents, cfiBase, start, end);
      expect(actual, `column ${col} (${start}..${end})`).toEqual(expected);
    }

    controller.dispose();
  });

  it('preserves exact CFIs across RTL chapters and scans from index 0 when hidden zero-rect elements exist', () => {
    const doc = document.implementation.createHTMLDocument('rtl-chapter');
    const columnSize = 320;
    const paragraphCount = 160;
    const paragraphsPerColumn = 4;
    const totalColumns = Math.ceil(paragraphCount / paragraphsPerColumn);

    for (let i = 0; i < paragraphCount; i += 1) {
      const p = doc.createElement('p');
      p.dataset.idx = String(i);
      p.textContent = `فقرة رقم ${i} تحتوي على كلمات متعددة في فصل عربي متصل`;
      doc.body.append(p);
    }

    const configRef: { current: SimulatedLayoutConfig } = {
      current: {
        mode: 'rtl',
        columnSize,
        totalColumns,
        getNodeGeometry: (element) => {
          const idx = Number(element.dataset.idx ?? '0');
          const col = Math.floor(idx / paragraphsPerColumn);
          return {
            columnStart: col,
            columnSpan: idx % 9 === 4 && col + 1 < totalColumns ? 2 : 1,
          };
        },
      },
    };
    const spy = installSimulatedRangeGeometry(configRef);
    restoreRange = spy.restore;

    const baseline = createEpubMapping({
      columnWidth: columnSize,
      direction: 'rtl',
      axis: 'horizontal',
    });
    const controller = createPageMappingController();
    const optimized = controller.patchMapping(
      createEpubMapping({ columnWidth: columnSize, direction: 'rtl', axis: 'horizontal' }),
    );
    const contents: EpubMappingContentsLike = { document: doc };
    const cfiBase = '/6/6[rtl01]';

    for (let col = 0; col < totalColumns; col += 1) {
      const end = (totalColumns - col) * columnSize;
      const start = end - columnSize;
      expect(optimized.page(contents, cfiBase, start, end)).toEqual(
        baseline.page(contents, cfiBase, start, end),
      );
    }

    // Tail page in RTL (leftmost column, col = totalColumns - 1) uses logarithmic probes
    spy.resetCallCount();
    const tailPair = optimized.page(contents, cfiBase, 0, columnSize);
    const rtlTailCalls = spy.getCallCount();
    expect(tailPair).toBeDefined();
    expect(rtlTailCalls).toBeLessThan(80);

    // Inject a hidden zero-rect element early in DOM order (via stylesheet display: none)
    const style = doc.createElement('style');
    style.textContent = '.rtl-hidden-note { display: none; }';
    doc.head.append(style);
    const hiddenNote = doc.createElement('aside');
    hiddenNote.className = 'rtl-hidden-note';
    hiddenNote.textContent = 'ملاحظة مخفية';
    doc.body.insertBefore(hiddenNote, doc.body.children[3] ?? null);

    // Explicitly mark `.rtl-hidden-note` as zero-rect in simulated geometry as well
    const baseGetGeom = configRef.current.getNodeGeometry;
    configRef.current.getNodeGeometry = (el, node) =>
      el.classList.contains('rtl-hidden-note')
        ? { columnStart: 0, zeroRect: true }
        : baseGetGeom(el, node);

    for (let col = 0; col < totalColumns; col += 1) {
      const end = (totalColumns - col) * columnSize;
      const start = end - columnSize;
      expect(optimized.page(contents, cfiBase, start, end)).toEqual(
        baseline.page(contents, cfiBase, start, end),
      );
    }

    controller.dispose();
  });

  it('preserves exact CFIs across vertical axis chapters and viewport resizes', () => {
    const doc = document.implementation.createHTMLDocument('vertical-and-resize');
    const paragraphCount = 100;
    for (let i = 0; i < paragraphCount; i += 1) {
      const p = doc.createElement('p');
      p.dataset.idx = String(i);
      p.textContent = `Section line ${i} flows cleanly across vertical and resized pages`;
      doc.body.append(p);
    }

    const configRef: { current: SimulatedLayoutConfig } = {
      current: {
        mode: 'vertical',
        columnSize: 400,
        totalColumns: 25,
        getNodeGeometry: (el) => {
          const idx = Number(el.dataset.idx ?? '0');
          return {
            columnStart: Math.floor(idx / 4),
            columnSpan: idx % 11 === 5 ? 2 : 1,
            blockTop: (idx % 4) * 90 + 10,
            blockHeight: 70,
          };
        },
      },
    };
    const spy = installSimulatedRangeGeometry(configRef);
    restoreRange = spy.restore;

    const controller = createPageMappingController();
    const baselineVertical = createEpubMapping({ height: 400, direction: 'ltr', axis: 'vertical' });
    const optimizedVertical = controller.patchMapping(
      createEpubMapping({ height: 400, direction: 'ltr', axis: 'vertical' }),
    );
    const contents: EpubMappingContentsLike = { document: doc };
    const cfiBase = '/6/8[vert01]';

    for (let slice = 0; slice < 25; slice += 1) {
      const start = slice * 400;
      const end = start + 400;
      expect(optimizedVertical.page(contents, cfiBase, start, end)).toEqual(
        baselineVertical.page(contents, cfiBase, start, end),
      );
    }

    spy.resetCallCount();
    optimizedVertical.page(contents, cfiBase, 23 * 400, 24 * 400);
    expect(spy.getCallCount()).toBeLessThan(70);

    // Reflow to horizontal LTR at 300px, then resize to 500px with fewer columns without mutating DOM
    const walkerSpy = vi.spyOn(doc, 'createTreeWalker');
    const baseline300 = createEpubMapping({
      columnWidth: 300,
      direction: 'ltr',
      axis: 'horizontal',
    });
    const baseline500 = createEpubMapping({
      columnWidth: 500,
      direction: 'ltr',
      axis: 'horizontal',
    });
    const optimizedResizable = controller.patchMapping(
      createEpubMapping({ columnWidth: 300, direction: 'ltr', axis: 'horizontal' }),
    );

    configRef.current = {
      mode: 'ltr',
      columnSize: 300,
      totalColumns: 25,
      getNodeGeometry: (el) => ({
        columnStart: Math.floor(Number(el.dataset.idx ?? '0') / 4),
      }),
    };
    expect(optimizedResizable.page(contents, cfiBase, 12 * 300, 13 * 300)).toEqual(
      baseline300.page(contents, cfiBase, 12 * 300, 13 * 300),
    );

    // Simulate viewport resize to 500px where 8 paragraphs fit per column
    optimizedResizable.layout = { columnWidth: 500, pageWidth: 500, width: 500, height: 600 };
    configRef.current = {
      mode: 'ltr',
      columnSize: 500,
      totalColumns: 13,
      getNodeGeometry: (el) => ({
        columnStart: Math.floor(Number(el.dataset.idx ?? '0') / 8),
      }),
    };
    for (let col = 0; col < 13; col += 1) {
      expect(optimizedResizable.page(contents, cfiBase, col * 500, (col + 1) * 500)).toEqual(
        baseline500.page(contents, cfiBase, col * 500, (col + 1) * 500),
      );
    }
    // Cached Text node index was reused across the vertical + resized calls without re-walking DOM
    expect(walkerSpy).not.toHaveBeenCalled();

    controller.dispose();
  });

  it('matches epub.js Mapping on zero-text chapters and leading, mid-chapter, and trailing image-only columns', () => {
    const columnSize = 300;
    const configRef: { current: SimulatedLayoutConfig } = {
      current: {
        mode: 'ltr',
        columnSize,
        totalColumns: 6,
        getNodeGeometry: (el) => ({
          columnStart: Number(el.dataset.col ?? '0'),
        }),
      },
    };
    const spy = installSimulatedRangeGeometry(configRef);
    restoreRange = spy.restore;

    const baseline = createEpubMapping({
      columnWidth: columnSize,
      direction: 'ltr',
      axis: 'horizontal',
    });
    const optimized = patchPageMapping(
      createEpubMapping({ columnWidth: columnSize, direction: 'ltr', axis: 'horizontal' }),
    );
    const cfiBase = '/6/2[illus]';

    // 1. Zero-text chapter (full-bleed cover illustration + whitespace)
    const coverDoc = document.implementation.createHTMLDocument('cover');
    coverDoc.body.innerHTML = '   <figure><img src="cover.jpg" alt="Cover" /></figure>\n  ';
    expect(optimized.page({ document: coverDoc }, cfiBase, 0, columnSize)).toEqual(
      baseline.page({ document: coverDoc }, cfiBase, 0, columnSize),
    );

    // 2. Chapter with leading image (col 0), text (col 1), mid-chapter image (col 2), text (col 3..4), trailing image (col 5)
    const mixedDoc = document.implementation.createHTMLDocument('mixed');
    mixedDoc.body.innerHTML = [
      '<figure data-col="0"><img src="frontispiece.jpg" alt="Frontispiece" /></figure>',
      '<p data-col="1">First spoken passage before the full page plate</p>',
      '<p data-col="1">Second paragraph concluding the first text page</p>',
      '<figure data-col="2"><img src="plate.jpg" alt="Mid-chapter plate" /></figure>',
      '<p data-col="3">Captionless prose resuming right after the illustration column</p>',
      '<p data-col="4">Final prose paragraph before the closing ornament</p>',
      '<figure data-col="5"><img src="tailpiece.jpg" alt="Tailpiece" /></figure>',
    ].join('');

    for (let col = 0; col < 6; col += 1) {
      const start = col * columnSize;
      const end = start + columnSize;
      const expected: EpubCfiPair | undefined = baseline.page(
        { document: mixedDoc },
        cfiBase,
        start,
        end,
      );
      const actual: EpubCfiPair | undefined = optimized.page(
        { document: mixedDoc },
        cfiBase,
        start,
        end,
      );
      expect(actual, `mixed chapter column ${col}`).toEqual(expected);
    }
  });

  it('skips hidden zero-rect nodes during binary search and invalidates index on DOM mutations', async () => {
    const doc = document.implementation.createHTMLDocument('hidden-and-mutations');
    const columnSize = 300;
    const paragraphCount = 2500;
    const paragraphsPerColumn = 8;
    const totalColumns = Math.ceil(paragraphCount / paragraphsPerColumn);

    for (let i = 0; i < paragraphCount; i += 1) {
      const p = doc.createElement('p');
      p.dataset.idx = String(i);
      if (i % 97 === 50 || (i >= 1800 && i < 1815)) {
        p.setAttribute('hidden', '');
      }
      p.textContent = `Chapter paragraph ${i} with fifteen distinct words to exercise range splitting accurately now`;
      doc.body.append(p);
    }

    const configRef: { current: SimulatedLayoutConfig } = {
      current: {
        mode: 'ltr',
        columnSize,
        totalColumns,
        getNodeGeometry: (el) => ({
          columnStart: Math.floor(Number(el.dataset.idx ?? '0') / paragraphsPerColumn),
        }),
      },
    };
    const spy = installSimulatedRangeGeometry(configRef);
    restoreRange = spy.restore;

    const baseline = createEpubMapping({
      columnWidth: columnSize,
      direction: 'ltr',
      axis: 'horizontal',
    });
    const controller = createPageMappingController();
    const optimized = controller.patchMapping(
      createEpubMapping({ columnWidth: columnSize, direction: 'ltr', axis: 'horizontal' }),
    );
    const contents: EpubMappingContentsLike = { document: doc };
    const cfiBase = '/6/10[long]';

    const targetCol = Math.floor(totalColumns * 0.95);
    const start = targetCol * columnSize;
    const end = start + columnSize;

    spy.resetCallCount();
    const expected = baseline.page(contents, cfiBase, start, end);
    const baselineCalls = spy.getCallCount();

    const walkerSpy = vi.spyOn(doc, 'createTreeWalker');
    spy.resetCallCount();
    const actual = optimized.page(contents, cfiBase, start, end);
    const optimizedFirstCalls = spy.getCallCount();

    spy.resetCallCount();
    const actualSecond = optimized.page(contents, cfiBase, start, end);
    const optimizedSecondCalls = spy.getCallCount();

    expect(actual).toEqual(expected);
    expect(actualSecond).toEqual(expected);
    expect(walkerSpy).toHaveBeenCalledOnce();
    expect(baselineCalls).toBeGreaterThan(4500);
    expect(optimizedFirstCalls).toBeLessThan(150);
    expect(optimizedSecondCalls).toBeLessThan(150);

    // Synchronous DOM edit invalidates cached index immediately via observer.takeRecords()
    const appended = doc.createElement('p');
    appended.dataset.idx = String(targetCol * paragraphsPerColumn);
    appended.textContent = 'Synchronously injected passage on target column';
    doc.body.insertBefore(appended, doc.body.children[targetCol * paragraphsPerColumn] ?? null);

    expect(optimized.page(contents, cfiBase, start, end)).toEqual(
      baseline.page(contents, cfiBase, start, end),
    );
    expect(walkerSpy).toHaveBeenCalledTimes(2);

    // Async characterData edit invalidates cached index as well
    appended.firstChild!.nodeValue = 'Updated passage words after microtask delivery';
    await Promise.resolve();
    expect(optimized.page(contents, cfiBase, start, end)).toEqual(
      baseline.page(contents, cfiBase, start, end),
    );
    expect(walkerSpy).toHaveBeenCalledTimes(3);

    controller.disconnectDocument(doc);
    controller.dispose();
  });
});
