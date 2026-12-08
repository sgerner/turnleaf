// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANNOTATION_ARIA_EXCERPT_LIMIT,
  ANNOTATION_ESTIMATED_HEIGHT_PX,
  BOOKMARK_ESTIMATED_HEIGHT_PX,
  ItemHeightCache,
  PANEL_LIST_GAP_PX,
  SEARCH_RESULT_ESTIMATED_HEIGHT_PX,
  anchorPanelScrollTop,
  annotationEstimatedHeightFor,
  bookmarkEstimatedHeightFor,
  buildVirtualListSegments,
  calculateVariableHeightWindow,
  clipAnnotationAriaExcerpt,
  computeVariableHeightLayout,
  createCardSizeTracker,
  getRenderedPanelIndices,
  searchResultEstimatedHeightFor,
  targetScrollTopForControlBounds,
  targetScrollTopForPanelItem,
} from './panel-virtualization';

describe('panel-virtualization', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('scales unmeasured bookmark, annotation, and search height estimates with root font size and text scaling', () => {
    expect(bookmarkEstimatedHeightFor(16, 1)).toBe(BOOKMARK_ESTIMATED_HEIGHT_PX);
    expect(annotationEstimatedHeightFor(16, 1)).toBe(ANNOTATION_ESTIMATED_HEIGHT_PX);
    expect(searchResultEstimatedHeightFor(16, 1)).toBe(SEARCH_RESULT_ESTIMATED_HEIGHT_PX);

    expect(bookmarkEstimatedHeightFor(32, 1)).toBe(BOOKMARK_ESTIMATED_HEIGHT_PX * 2);
    expect(annotationEstimatedHeightFor(32, 1)).toBe(ANNOTATION_ESTIMATED_HEIGHT_PX * 2);
    expect(searchResultEstimatedHeightFor(32, 1)).toBe(SEARCH_RESULT_ESTIMATED_HEIGHT_PX * 2);

    expect(bookmarkEstimatedHeightFor(32, 1.25)).toBe(
      Math.ceil(BOOKMARK_ESTIMATED_HEIGHT_PX * 2 * 1.25),
    );
    expect(annotationEstimatedHeightFor(32, 1.25)).toBe(
      Math.ceil(ANNOTATION_ESTIMATED_HEIGHT_PX * 2 * 1.25),
    );
    expect(searchResultEstimatedHeightFor(32, 1.25)).toBe(
      Math.ceil(SEARCH_RESULT_ESTIMATED_HEIGHT_PX * 2 * 1.25),
    );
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

  it('mounts contiguous item windows without sentinels and builds at most one top and one bottom spacer', () => {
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
    const rendered = getRenderedPanelIndices(items.length, window);

    expect(rendered).not.toContain(0);
    expect(rendered).not.toContain(199);
    expect(rendered).toContain(50);
    expect(rendered).toContain(51);
    expect(rendered.length).toBeLessThan(15);
    for (let i = 1; i < rendered.length; i += 1) {
      expect(rendered[i]).toBe(rendered[i - 1]! + 1);
    }

    const segments = buildVirtualListSegments(items, layout, rendered, PANEL_LIST_GAP_PX);
    const spacers = segments.filter((segment) => segment.kind === 'spacer');
    expect(spacers).toHaveLength(2);
    expect(segments[0]?.kind).toBe('spacer');
    expect(segments.at(-1)?.kind).toBe('spacer');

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

  it('anchors scrollTop when measured item heights change above the viewport or above focusedIndex', () => {
    const items = Array.from({ length: 10 }, (_, index) => ({ id: `card-${index}` }));
    const cache = new ItemHeightCache();
    cache.set('card-1', 240);
    cache.set('card-4', 280);
    cache.set('card-7', 300);

    // Item 1 (previous estimated 100 -> 240, +140) is strictly above scrollTop=350 (listOffsetTop=50 => bottom=258 <= 350).
    // Item 4 is intersecting/below scrollTop=350 and focusedIndex=-1, so only item 1 shifts scrollTop.
    const anchoredByViewport = anchorPanelScrollTop({
      items,
      changes: [
        { id: 'card-1', previousCachedHeight: undefined, nextHeight: 240 },
        { id: 'card-4', previousCachedHeight: undefined, nextHeight: 280 },
        { id: 'card-7', previousCachedHeight: undefined, nextHeight: 300 },
      ],
      heightCache: cache,
      estimatedHeightPx: 100,
      gapPx: 8,
      listOffsetTop: 50,
      scrollTop: 350,
      focusedIndex: -1,
    });
    expect(anchoredByViewport).toBe(350 + 140);

    // When focusedIndex=6, both card-1 (+140) and card-4 (+180) are above focusedIndex=6, while card-7 is below it.
    const anchoredByFocus = anchorPanelScrollTop({
      items,
      changes: [
        { id: 'card-1', previousCachedHeight: undefined, nextHeight: 240 },
        { id: 'card-4', previousCachedHeight: undefined, nextHeight: 280 },
        { id: 'card-7', previousCachedHeight: undefined, nextHeight: 300 },
      ],
      heightCache: cache,
      estimatedHeightPx: 100,
      gapPx: 8,
      listOffsetTop: 50,
      scrollTop: 350,
      focusedIndex: 6,
    });
    expect(anchoredByFocus).toBe(350 + 140 + 180);
  });

  it('computes scroll targets accounting for list offsetTop, end alignment, and tall-card control bounds', () => {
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

    // Taller than viewport: nearest aligns top, while 'end' aligns bottom so trailing Delete action is visible
    expect(targetScrollTopForPanelItem(layout, 10, listOffsetTop, 0, viewportHeight)).toBe(
      listOffsetTop + layout.offsets[10]!,
    );
    expect(targetScrollTopForPanelItem(layout, 10, listOffsetTop, 0, viewportHeight, 'end')).toBe(
      listOffsetTop + layout.offsets[10]! + layout.heights[10]! - viewportHeight,
    );

    // Control bounds helper keeps a trailing Delete button on a 620px card 100% inside a 320px dialog-body
    const deleteControlTop = 2400;
    const deleteControlHeight = 48;
    const aligned = targetScrollTopForControlBounds(
      deleteControlTop,
      deleteControlHeight,
      1900,
      320,
    );
    expect(deleteControlTop).toBeGreaterThanOrEqual(aligned);
    expect(deleteControlTop + deleteControlHeight).toBeLessThanOrEqual(aligned + 320);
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

  it('pins focused and editing indices outside the virtual window while preserving overscan bounds and total height', () => {
    const items = Array.from({ length: 200 }, (_, index) => ({ id: `note-${index}` }));
    const cache = new ItemHeightCache();
    cache.set('note-5', 220);
    cache.set('note-190', 260);
    const layout = computeVariableHeightLayout(
      items,
      cache,
      ANNOTATION_ESTIMATED_HEIGHT_PX,
      PANEL_LIST_GAP_PX,
    );
    const midWindow = calculateVariableHeightWindow(layout, layout.offsets[100]!, 360, 2);

    const rendered = getRenderedPanelIndices(items.length, midWindow, [190, 5, -1, 5, 100, 999]);
    expect(rendered[0]).toBe(5);
    expect(rendered.at(-1)).toBe(190);
    expect(rendered).toContain(100);
    // Unpinned offscreen items remain unmounted
    expect(rendered).not.toContain(0);
    expect(rendered).not.toContain(40);
    expect(rendered).not.toContain(150);
    expect(rendered).not.toContain(199);
    // Strictly ascending with no duplicates
    for (let i = 1; i < rendered.length; i += 1) {
      expect(rendered[i]!).toBeGreaterThan(rendered[i - 1]!);
    }

    const segments = buildVirtualListSegments(items, layout, rendered, PANEL_LIST_GAP_PX);
    const sumHeights = segments.reduce(
      (sum, segment) =>
        sum + (segment.kind === 'spacer' ? segment.height : layout.heights[segment.index]!),
      0,
    );
    const totalRenderedHeight = sumHeights + Math.max(0, segments.length - 1) * PANEL_LIST_GAP_PX;
    expect(totalRenderedHeight).toBe(layout.totalHeight);
  });

  it('suppresses anchorPanelScrollTop overrides while a programmatic scroll target settles', () => {
    const items = Array.from({ length: 10 }, (_, index) => ({ id: `card-${index}` }));
    const cache = new ItemHeightCache();
    cache.set('card-1', 240);
    cache.set('card-4', 280);

    const suppressed = anchorPanelScrollTop({
      items,
      changes: [
        { id: 'card-1', previousCachedHeight: undefined, nextHeight: 240 },
        { id: 'card-4', previousCachedHeight: undefined, nextHeight: 280 },
      ],
      heightCache: cache,
      estimatedHeightPx: 100,
      gapPx: 8,
      listOffsetTop: 50,
      scrollTop: 350,
      focusedIndex: 6,
      suppressAnchoring: true,
    });
    expect(suppressed).toBe(350);
  });

  it('clips annotation aria-label excerpts to 60 characters with normalized whitespace', () => {
    expect(clipAnnotationAriaExcerpt('  Short   passage  ')).toBe('Short passage');
    const longExcerpt = 'A'.repeat(500);
    const clipped = clipAnnotationAriaExcerpt(longExcerpt);
    expect(clipped.length).toBeLessThanOrEqual(ANNOTATION_ARIA_EXCERPT_LIMIT);
    expect(clipped).toBe(`${'A'.repeat(59)}…`);
  });
});
