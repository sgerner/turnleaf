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
  onHeightChanged: () => void,
): {
  observe: (
    node: HTMLElement,
    id: string,
  ) => { update: (nextId: string) => void; destroy: () => void };
  disconnect: () => void;
} {
  const idsByElement = new WeakMap<Element, string>();
  const observer =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver((entries) => {
          let changed = false;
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
            if (cache.set(id, measured)) changed = true;
          }
          if (changed) onHeightChanged();
        })
      : null;

  return {
    observe(node: HTMLElement, initialId: string) {
      let currentId = initialId;
      idsByElement.set(node, currentId);
      const initialHeight = node.getBoundingClientRect().height || node.offsetHeight;
      if (cache.set(currentId, initialHeight)) {
        onHeightChanged();
      }
      observer?.observe(node);

      return {
        update(nextId: string) {
          if (nextId === currentId) return;
          currentId = nextId;
          idsByElement.set(node, currentId);
          const height = node.getBoundingClientRect().height || node.offsetHeight;
          if (cache.set(currentId, height)) {
            onHeightChanged();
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
  pinnedIndices: readonly number[] = [],
): number[] {
  const count = Math.max(0, Math.floor(Number.isFinite(itemCount) ? itemCount : 0));
  if (count === 0) return [];

  const unique = new Set<number>();
  const add = (index: number) => {
    if (Number.isInteger(index) && index >= 0 && index < count) {
      unique.add(index);
    }
  };

  add(0);
  for (const pinned of pinnedIndices) {
    add(pinned);
  }
  const start = Math.max(0, window.startIndex);
  const end = Math.min(count, window.endIndex);
  for (let index = start; index < end; index += 1) {
    add(index);
  }
  add(count - 1);

  return [...unique].sort((a, b) => a - b);
}

export function buildVirtualListSegments<T extends { id: string }>(
  items: readonly T[],
  layout: VariableHeightLayout,
  renderedIndices: readonly number[],
  gapPx = PANEL_LIST_GAP_PX,
): VirtualListSegment<T>[] {
  if (items.length === 0 || renderedIndices.length === 0) return [];
  const gap = Math.max(0, Number.isFinite(gapPx) ? gapPx : 0);
  const segments: VirtualListSegment<T>[] = [];

  for (let pos = 0; pos < renderedIndices.length; pos += 1) {
    const index = renderedIndices[pos]!;
    const item = items[index];
    if (!item) continue;

    if (pos > 0) {
      const prevIndex = renderedIndices[pos - 1]!;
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

  return segments;
}

export function targetScrollTopForPanelItem(
  layout: VariableHeightLayout,
  index: number,
  listOffsetTop: number,
  currentScrollTop: number,
  viewportHeight: number,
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

  if (itemHeight >= safeViewport || itemTop < safeScrollTop) {
    return Math.max(0, itemTop);
  }
  if (itemBottom > safeScrollTop + safeViewport) {
    return Math.max(0, itemBottom - safeViewport);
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
