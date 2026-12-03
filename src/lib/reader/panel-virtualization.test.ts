// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANNOTATION_ARIA_EXCERPT_LIMIT,
  ANNOTATION_ESTIMATED_HEIGHT_PX,
  ItemHeightCache,
  PANEL_LIST_GAP_PX,
  buildVirtualListSegments,
  calculateVariableHeightWindow,
  clipAnnotationAriaExcerpt,
  computeVariableHeightLayout,
  createCardSizeTracker,
  getRenderedPanelIndices,
  targetScrollTopForPanelItem,
} from './panel-virtualization';

describe('panel-virtualization', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('computes variable-height offsets with cached overrides and exact total height', () => {
    const items = Array.from({ length: 5 }, (_, index) => ({ id: `card-${index}` }));
    const cache = new ItemHeightCache();
    expect(cache.set('card-1', 220)).toBe(true);
    expect(cache.set('card-1', 220.1)).toBe(false);
    expect(cache.set('card-3', 310)).toBe(true);

    const layout = computeVariableHeightLayout(items, cache, 100, 8);
    expect(layout.heights).toEqual([100, 220, 100, 310, 100]);
    expect(layout.offsets).toEqual([0, 108, 336, 444, 762]);
    expect(layout.totalHeight).toBe(862);

    cache.prune(['card-1']);
    expect(cache.size).toBe(1);
    expect(cache.get('card-3')).toBeUndefined();
  });

  it('selects visible windows, keeps boundary and pinned rows, and builds exact normal-flow spacers', () => {
    const items = Array.from({ length: 200 }, (_, index) => ({ id: `note-${index}` }));
    const cache = new ItemHeightCache();
    cache.set('note-50', 280);
    cache.set('note-51', 260);

    const layout = computeVariableHeightLayout(
      items,
      cache,
      ANNOTATION_ESTIMATED_HEIGHT_PX,
      PANEL_LIST_GAP_PX,
    );
    const midScrollTop = layout.offsets[50]!;
    const window = calculateVariableHeightWindow(layout, midScrollTop, 360, 2);
    const rendered = getRenderedPanelIndices(items.length, window, [120]);

    expect(rendered[0]).toBe(0);
    expect(rendered.at(-1)).toBe(199);
    expect(rendered).toContain(50);
    expect(rendered).toContain(51);
    expect(rendered).toContain(120);
    expect(rendered.length).toBeLessThan(15);

    const segments = buildVirtualListSegments(items, layout, rendered, PANEL_LIST_GAP_PX);
    // Verify total vertical span of items + spacers + grid gaps equals full unvirtualized height
    const segmentCount = segments.length;
    const sumHeights = segments.reduce(
      (sum, segment) =>
        sum + (segment.kind === 'spacer' ? segment.height : layout.heights[segment.index]!),
      0,
    );
    const totalRenderedHeight = sumHeights + Math.max(0, segmentCount - 1) * PANEL_LIST_GAP_PX;
    expect(totalRenderedHeight).toBe(layout.totalHeight);
  });

  it('computes scroll targets accounting for list offsetTop and tall editors', () => {
    const items = Array.from({ length: 20 }, (_, index) => ({ id: `item-${index}` }));
    const cache = new ItemHeightCache();
    cache.set('item-10', 520);
    const layout = computeVariableHeightLayout(items, cache, 100, 8);
    const listOffsetTop = 180;
    const viewportHeight = 400;

    // Below viewport: scrolls so item bottom aligns with viewport bottom
    const belowTarget = targetScrollTopForPanelItem(layout, 8, listOffsetTop, 0, viewportHeight);
    expect(belowTarget).toBe(
      listOffsetTop + layout.offsets[8]! + layout.heights[8]! - viewportHeight,
    );

    // Already visible: leaves scrollTop unchanged
    expect(targetScrollTopForPanelItem(layout, 8, listOffsetTop, belowTarget, viewportHeight)).toBe(
      belowTarget,
    );

    // Above viewport: scrolls up to item top
    expect(targetScrollTopForPanelItem(layout, 1, listOffsetTop, 900, viewportHeight)).toBe(
      listOffsetTop + layout.offsets[1]!,
    );

    // Taller than viewport: aligns top of tall editor with top of viewport
    expect(targetScrollTopForPanelItem(layout, 10, listOffsetTop, 0, viewportHeight)).toBe(
      listOffsetTop + layout.offsets[10]!,
    );
  });

  it('tracks card height changes via ResizeObserver', () => {
    const callbacks: ResizeObserverCallback[] = [];
    const unobserve = vi.fn();
    const disconnect = vi.fn();
    class FakeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        callbacks.push(callback);
      }
      observe(): void {}
      unobserve = unobserve;
      disconnect = disconnect;
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const cache = new ItemHeightCache();
    const onChanged = vi.fn();
    const tracker = createCardSizeTracker(cache, onChanged);

    const card = document.createElement('li');
    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue({ height: 140 } as DOMRect);
    const action = tracker.observe(card, 'note-1');
    expect(cache.get('note-1')).toBe(140);
    expect(onChanged).toHaveBeenCalledTimes(1);

    callbacks[0]?.(
      [
        {
          target: card,
          borderBoxSize: [{ blockSize: 264, inlineSize: 320 }],
          contentRect: { height: 240 } as DOMRectReadOnly,
        } as unknown as ResizeObserverEntry,
      ],
      {} as ResizeObserver,
    );
    expect(cache.get('note-1')).toBe(264);
    expect(onChanged).toHaveBeenCalledTimes(2);

    action.destroy();
    expect(unobserve).toHaveBeenCalledWith(card);
    tracker.disconnect();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it('clips annotation aria-label excerpts to 60 characters with normalized whitespace', () => {
    expect(clipAnnotationAriaExcerpt('  Short   passage  ')).toBe('Short passage');
    const longExcerpt = 'A'.repeat(500);
    const clipped = clipAnnotationAriaExcerpt(longExcerpt);
    expect(clipped.length).toBeLessThanOrEqual(ANNOTATION_ARIA_EXCERPT_LIMIT);
    expect(clipped).toBe(`${'A'.repeat(59)}…`);
  });
});
