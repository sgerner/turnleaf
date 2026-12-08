export const BOOKMARK_ESTIMATED_HEIGHT_PX = 60;
export const ANNOTATION_ESTIMATED_HEIGHT_PX = 132;
export const SEARCH_RESULT_ESTIMATED_HEIGHT_PX = 88;
export const PANEL_LIST_GAP_PX = 8;
export const PANEL_OVERSCAN_ITEMS = 3;
export const PANEL_FALLBACK_VIEWPORT_HEIGHT_PX = 384;
export const ANNOTATION_ARIA_EXCERPT_LIMIT = 60;

const HEIGHT_EPSILON_PX = 0.5;

export interface VariableHeightLayout {
  offsets: number[];
  heights: number[];
  totalHeight: number;
}

export interface VariableHeightWindow {
  startIndex: number;
  endIndex: number;
}

export interface MeasuredHeightChange {
  id: string;
  previousCachedHeight: number | undefined;
  nextHeight: number;
}

export interface ScrollAnchorParams {
  items: readonly { id: string }[];
  changes: readonly MeasuredHeightChange[];
  heightCache: Pick<ItemHeightCache, 'get'>;
  estimatedHeightPx: number;
  gapPx?: number;
  listOffsetTop: number;
  scrollTop: number;
  focusedIndex?: number;
  suppressAnchoring?: boolean;
}

export type PanelScrollAlignment = 'nearest' | 'start' | 'end';

export type VirtualListSegment<T> =
  | {
      kind: 'item';
      key: string;
      index: number;
      item: T;
    }
  | {
      kind: 'spacer';
      key: string;
      startIndex: number;
      endIndex: number;
      height: number;
    };

function typographyScaleFactor(rootFontPx = 16, textScaling = 1): number {
  const rem = Number.isFinite(rootFontPx) && rootFontPx > 0 ? rootFontPx : 16;
  const scale = Number.isFinite(textScaling) && textScaling > 0 ? textScaling : 1;
  return (rem * Math.max(1, scale)) / 16;
}

export function bookmarkEstimatedHeightFor(rootFontPx = 16, textScaling = 1): number {
  return Math.max(
    BOOKMARK_ESTIMATED_HEIGHT_PX,
    Math.ceil(BOOKMARK_ESTIMATED_HEIGHT_PX * typographyScaleFactor(rootFontPx, textScaling)),
  );
}

export function annotationEstimatedHeightFor(rootFontPx = 16, textScaling = 1): number {
  return Math.max(
    ANNOTATION_ESTIMATED_HEIGHT_PX,
    Math.ceil(ANNOTATION_ESTIMATED_HEIGHT_PX * typographyScaleFactor(rootFontPx, textScaling)),
  );
}

export function searchResultEstimatedHeightFor(rootFontPx = 16, textScaling = 1): number {
  return Math.max(
    SEARCH_RESULT_ESTIMATED_HEIGHT_PX,
    Math.ceil(SEARCH_RESULT_ESTIMATED_HEIGHT_PX * typographyScaleFactor(rootFontPx, textScaling)),
  );
}

export class ItemHeightCache {
  private readonly heights = new Map<string, number>();

  get(id: string): number | undefined {
    return this.heights.get(id);
  }

  set(id: string, rawHeight: number): boolean {
    if (!id || !Number.isFinite(rawHeight) || rawHeight <= 0) return false;
    const nextHeight = Math.round(rawHeight * 2) / 2;
    const previous = this.heights.get(id);
    if (previous !== undefined && Math.abs(previous - nextHeight) < HEIGHT_EPSILON_PX) {
      return false;
    }
    this.heights.set(id, nextHeight);
    return true;
  }

  prune(activeIds: Iterable<string>): void {
    const keep = new Set(activeIds);
    for (const key of this.heights.keys()) {
      if (!keep.has(key)) this.heights.delete(key);
    }
  }

  clear(): void {
    this.heights.clear();
  }

  get size(): number {
    return this.heights.size;
  }
}

export function createCardSizeTracker(
  cache: ItemHeightCache,
  onHeightChanged: (changes: readonly MeasuredHeightChange[]) => void,
): {
  observe: (
    node: HTMLElement,
    id: string,
  ) => { update: (nextId: string) => void; destroy: () => void };
  disconnect: () => void;
} {
  const idsByElement = new WeakMap<Element, string>();
  const recordHeight = (id: string, measured: number): MeasuredHeightChange | null => {
    const previousCachedHeight = cache.get(id);
    if (!cache.set(id, measured)) return null;
    const nextHeight = cache.get(id);
    if (nextHeight === undefined) return null;
    return { id, previousCachedHeight, nextHeight };
  };

  const observer =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver((entries) => {
          const changes: MeasuredHeightChange[] = [];
          for (const entry of entries) {
            const id = idsByElement.get(entry.target);
            if (!id) continue;
            const borderBoxHeight = entry.borderBoxSize?.[0]?.blockSize;
            const measured =
              typeof borderBoxHeight === 'number' && borderBoxHeight > 0
                ? borderBoxHeight
                : entry.contentRect.height > 0
                  ? entry.contentRect.height
                  : (entry.target as HTMLElement).offsetHeight;
            const change = recordHeight(id, measured);
            if (change) changes.push(change);
          }
          if (changes.length > 0) onHeightChanged(changes);
        })
      : null;

  return {
    observe(node: HTMLElement, initialId: string) {
      let currentId = initialId;
      idsByElement.set(node, currentId);
      const initialHeight = node.getBoundingClientRect().height || node.offsetHeight;
      const initialChange = recordHeight(currentId, initialHeight);
      if (initialChange) {
        onHeightChanged([initialChange]);
      }
      observer?.observe(node);

      return {
        update(nextId: string) {
          if (nextId === currentId) return;
          currentId = nextId;
          idsByElement.set(node, currentId);
          const height = node.getBoundingClientRect().height || node.offsetHeight;
          const change = recordHeight(currentId, height);
          if (change) {
            onHeightChanged([change]);
          }
        },
        destroy() {
          observer?.unobserve(node);
          idsByElement.delete(node);
        },
      };
    },
    disconnect() {
      observer?.disconnect();
    },
  };
}

export function anchorPanelScrollTop({
  items,
  changes,
  heightCache,
  estimatedHeightPx,
  gapPx = PANEL_LIST_GAP_PX,
  listOffsetTop,
  scrollTop,
  focusedIndex = -1,
  suppressAnchoring = false,
}: ScrollAnchorParams): number {
  const safeScrollTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0);
  if (suppressAnchoring || items.length === 0 || changes.length === 0) return safeScrollTop;

  const fallbackHeight = Math.max(1, Number.isFinite(estimatedHeightPx) ? estimatedHeightPx : 1);
  const safeGap = Math.max(0, Number.isFinite(gapPx) ? gapPx : 0);
  const safeListTop = Math.max(0, Number.isFinite(listOffsetTop) ? listOffsetTop : 0);
  const hasFocusedItem =
    Number.isInteger(focusedIndex) && focusedIndex >= 0 && focusedIndex < items.length;

  const changeById = new Map<string, MeasuredHeightChange>();
  for (const change of changes) {
    const existing = changeById.get(change.id);
    if (existing) {
      changeById.set(change.id, {
        id: change.id,
        previousCachedHeight: existing.previousCachedHeight,
        nextHeight: change.nextHeight,
      });
    } else {
      changeById.set(change.id, change);
    }
  }
  if (changeById.size === 0) return safeScrollTop;

  let prevCursor = 0;
  let scrollDelta = 0;

  for (let index = 0; index < items.length; index += 1) {
    const id = items[index]!.id;
    const change = changeById.get(id);
    const cachedAfter = heightCache.get(id);
    const heightAfter = cachedAfter !== undefined && cachedAfter > 0 ? cachedAfter : fallbackHeight;
    const prevHeight = change
      ? change.previousCachedHeight !== undefined && change.previousCachedHeight > 0
        ? change.previousCachedHeight
        : fallbackHeight
      : heightAfter;
    const prevTopInPanel = safeListTop + prevCursor;
    const prevBottomInPanel = prevTopInPanel + prevHeight;

    const isAboveViewport = safeScrollTop > 0 && prevBottomInPanel <= safeScrollTop;
    const isAboveFocused = hasFocusedItem && index < focusedIndex;

    if (change && (isAboveViewport || isAboveFocused)) {
      scrollDelta += change.nextHeight - prevHeight;
    }

    prevCursor += prevHeight + (index < items.length - 1 ? safeGap : 0);
  }

  if (scrollDelta === 0) return safeScrollTop;
  return Math.max(0, Math.round((safeScrollTop + scrollDelta) * 2) / 2);
}

export function computeVariableHeightLayout(
  items: readonly { id: string }[],
  heightCache: Pick<ItemHeightCache, 'get'>,
  estimatedHeightPx: number,
  gapPx = PANEL_LIST_GAP_PX,
): VariableHeightLayout {
  const count = items.length;
  if (count === 0) {
    return { offsets: [], heights: [], totalHeight: 0 };
  }

  const fallbackHeight = Math.max(1, Number.isFinite(estimatedHeightPx) ? estimatedHeightPx : 1);
  const gap = Math.max(0, Number.isFinite(gapPx) ? gapPx : 0);
  const offsets = new Array<number>(count);
  const heights = new Array<number>(count);
  let cursor = 0;

  for (let index = 0; index < count; index += 1) {
    const cached = heightCache.get(items[index]!.id);
    const height = cached !== undefined && cached > 0 ? cached : fallbackHeight;
    offsets[index] = cursor;
    heights[index] = height;
    cursor += height + (index < count - 1 ? gap : 0);
  }

  return {
    offsets,
    heights,
    totalHeight: cursor,
  };
}

function findFirstIndexIntersectingTop(layout: VariableHeightLayout, scrollTop: number): number {
  const count = layout.offsets.length;
  if (count === 0) return 0;
  let low = 0;
  let high = count - 1;
  let result = count - 1;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    const itemBottom = layout.offsets[mid]! + layout.heights[mid]!;
    if (itemBottom > scrollTop) {
      result = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return result;
}

function findLastIndexIntersectingBottom(
  layout: VariableHeightLayout,
  visibleBottom: number,
): number {
  const count = layout.offsets.length;
  if (count === 0) return -1;
  let low = 0;
  let high = count - 1;
  let result = 0;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (layout.offsets[mid]! < visibleBottom) {
      result = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return result;
}

export function calculateVariableHeightWindow(
  layout: VariableHeightLayout,
  scrollTop: number,
  viewportHeight: number,
  overscanItems = PANEL_OVERSCAN_ITEMS,
): VariableHeightWindow {
  const count = layout.offsets.length;
  if (count === 0) {
    return { startIndex: 0, endIndex: 0 };
  }

  const top = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0);
  const viewport = Math.max(0, Number.isFinite(viewportHeight) ? viewportHeight : 0);
  const overscan = Math.max(0, Math.floor(Number.isFinite(overscanItems) ? overscanItems : 0));
  const visibleBottom = Math.max(top + 1, top + viewport);

  const firstVisible = findFirstIndexIntersectingTop(layout, top);
  const lastVisible = Math.max(
    firstVisible,
    findLastIndexIntersectingBottom(layout, visibleBottom),
  );

  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(count, lastVisible + 1 + overscan);

  return { startIndex, endIndex };
}

export function getRenderedPanelIndices(
  itemCount: number,
  window: VariableHeightWindow,
  pinnedIndices?: readonly number[],
): number[] {
  const count = Math.max(0, Math.floor(Number.isFinite(itemCount) ? itemCount : 0));
  if (count === 0) return [];

  const rawStart = Number.isFinite(window.startIndex) ? Math.floor(window.startIndex) : 0;
  const rawEnd = Number.isFinite(window.endIndex) ? Math.floor(window.endIndex) : count;
  const start = Math.min(count - 1, Math.max(0, rawStart));
  const end = Math.min(count, Math.max(start + 1, rawEnd));

  if (!pinnedIndices || pinnedIndices.length === 0) {
    const indices = new Array<number>(end - start);
    for (let index = start; index < end; index += 1) {
      indices[index - start] = index;
    }
    return indices;
  }

  const validPinned: number[] = [];
  for (const pinned of pinnedIndices) {
    if (Number.isInteger(pinned) && pinned >= 0 && pinned < count) {
      validPinned.push(pinned);
    }
  }
  if (validPinned.length === 0) {
    const indices = new Array<number>(end - start);
    for (let index = start; index < end; index += 1) {
      indices[index - start] = index;
    }
    return indices;
  }
  if (validPinned.length > 1) {
    validPinned.sort((left, right) => left - right);
  }

  const indices: number[] = [];
  const push = (index: number) => {
    if (indices.length === 0 || indices[indices.length - 1]! < index) {
      indices.push(index);
    }
  };

  let pinnedCursor = 0;
  while (pinnedCursor < validPinned.length && validPinned[pinnedCursor]! < start) {
    push(validPinned[pinnedCursor]!);
    pinnedCursor += 1;
  }
  for (let index = start; index < end; index += 1) {
    push(index);
  }
  while (pinnedCursor < validPinned.length) {
    const pinned = validPinned[pinnedCursor]!;
    if (pinned >= end) {
      push(pinned);
    }
    pinnedCursor += 1;
  }

  return indices;
}

export function buildVirtualListSegments<T extends { id: string }>(
  items: readonly T[],
  layout: VariableHeightLayout,
  renderedIndices: readonly number[],
  gapPx = PANEL_LIST_GAP_PX,
): VirtualListSegment<T>[] {
  if (items.length === 0 || renderedIndices.length === 0) return [];
  const gap = Math.max(0, Number.isFinite(gapPx) ? gapPx : 0);
  const validIndices: number[] = [];
  for (const index of renderedIndices) {
    if (Number.isInteger(index) && index >= 0 && index < items.length) {
      validIndices.push(index);
    }
  }
  if (validIndices.length === 0) return [];

  const segments: VirtualListSegment<T>[] = [];
  const firstIndex = validIndices[0]!;
  if (firstIndex > 0) {
    const topSpacerHeight = Math.max(0, layout.offsets[firstIndex]! - gap);
    segments.push({
      kind: 'spacer',
      key: `spacer-0-${firstIndex - 1}`,
      startIndex: 0,
      endIndex: firstIndex,
      height: topSpacerHeight,
    });
  }

  for (let pos = 0; pos < validIndices.length; pos += 1) {
    const index = validIndices[pos]!;
    const item = items[index];
    if (!item) continue;

    if (pos > 0) {
      const prevIndex = validIndices[pos - 1]!;
      if (index > prevIndex + 1) {
        const prevBottom = layout.offsets[prevIndex]! + layout.heights[prevIndex]!;
        const nextTop = layout.offsets[index]!;
        const spacerHeight = Math.max(0, nextTop - prevBottom - 2 * gap);
        segments.push({
          kind: 'spacer',
          key: `spacer-${prevIndex + 1}-${index - 1}`,
          startIndex: prevIndex + 1,
          endIndex: index,
          height: spacerHeight,
        });
      }
    }

    segments.push({
      kind: 'item',
      key: item.id,
      index,
      item,
    });
  }

  const lastIndex = validIndices[validIndices.length - 1]!;
  if (lastIndex < items.length - 1) {
    const lastBottom = layout.offsets[lastIndex]! + layout.heights[lastIndex]!;
    const bottomSpacerHeight = Math.max(0, layout.totalHeight - lastBottom - gap);
    segments.push({
      kind: 'spacer',
      key: `spacer-${lastIndex + 1}-${items.length - 1}`,
      startIndex: lastIndex + 1,
      endIndex: items.length,
      height: bottomSpacerHeight,
    });
  }

  return segments;
}

export function targetScrollTopForPanelItem(
  layout: VariableHeightLayout,
  index: number,
  listOffsetTop: number,
  currentScrollTop: number,
  viewportHeight: number,
  align: PanelScrollAlignment = 'nearest',
): number {
  if (index < 0 || index >= layout.offsets.length) return Math.max(0, currentScrollTop);
  const safeListTop = Math.max(0, Number.isFinite(listOffsetTop) ? listOffsetTop : 0);
  const safeScrollTop = Math.max(0, Number.isFinite(currentScrollTop) ? currentScrollTop : 0);
  const safeViewport =
    Number.isFinite(viewportHeight) && viewportHeight > 0
      ? viewportHeight
      : PANEL_FALLBACK_VIEWPORT_HEIGHT_PX;

  const itemTop = safeListTop + layout.offsets[index]!;
  const itemHeight = layout.heights[index]!;
  const itemBottom = itemTop + itemHeight;

  if (align === 'start') {
    return Math.max(0, itemTop);
  }
  if (align === 'end') {
    if (itemHeight >= safeViewport || itemBottom > safeScrollTop + safeViewport) {
      return Math.max(0, itemBottom - safeViewport);
    }
    if (itemTop < safeScrollTop) {
      return Math.max(0, itemTop);
    }
    return safeScrollTop;
  }

  if (itemHeight >= safeViewport || itemTop < safeScrollTop) {
    return Math.max(0, itemTop);
  }
  if (itemBottom > safeScrollTop + safeViewport) {
    return Math.max(0, itemBottom - safeViewport);
  }
  return safeScrollTop;
}

export function targetScrollTopForControlBounds(
  controlTop: number,
  controlHeight: number,
  currentScrollTop: number,
  viewportHeight: number,
  marginPx = 8,
): number {
  const safeTop = Math.max(0, Number.isFinite(controlTop) ? controlTop : 0);
  const safeHeight = Math.max(0, Number.isFinite(controlHeight) ? controlHeight : 0);
  const safeScrollTop = Math.max(0, Number.isFinite(currentScrollTop) ? currentScrollTop : 0);
  const safeViewport =
    Number.isFinite(viewportHeight) && viewportHeight > 0
      ? viewportHeight
      : PANEL_FALLBACK_VIEWPORT_HEIGHT_PX;

  if (safeHeight >= safeViewport) {
    return safeTop;
  }

  const rawMargin = Number.isFinite(marginPx) ? Math.max(0, marginPx) : 0;
  const maxMargin = Math.max(0, Math.floor((safeViewport - safeHeight) / 2));
  const pad = Math.min(rawMargin, maxMargin);
  const paddedTop = Math.max(0, safeTop - pad);
  const paddedBottom = safeTop + safeHeight + pad;

  if (paddedTop < safeScrollTop) {
    return paddedTop;
  }
  if (paddedBottom > safeScrollTop + safeViewport) {
    return Math.max(0, paddedBottom - safeViewport);
  }
  return safeScrollTop;
}

export function clipAnnotationAriaExcerpt(
  excerpt: string,
  limit = ANNOTATION_ARIA_EXCERPT_LIMIT,
): string {
  const normalized = excerpt.replace(/\s+/g, ' ').trim();
  const maxLength = Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 1));
  if (normalized.length <= maxLength) return normalized;
  if (maxLength === 1) return '…';
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}
