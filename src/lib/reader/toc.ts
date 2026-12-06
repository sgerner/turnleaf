import type { VirtualWindow } from '../components/library-virtualization';

export interface TocItem {
  label: string;
  href: string;
  children: TocItem[];
}

export interface FlatTocItem {
  index: number;
  label: string;
  displayLabel: string;
  href: string;
  sectionHref: string;
  fragmentId: string;
  depth: number;
  level: number;
  posInSet: number;
  setSize: number;
  parentIndex: number;
  firstChildIndex: number;
}

export interface IndexedTocNode {
  index: number;
  label: string;
  displayLabel: string;
  href: string;
  sectionHref: string;
  depth: number;
  level: number;
  posInSet: number;
  setSize: number;
  parentIndex: number;
  firstChildIndex: number;
  children: IndexedTocNode[];
}

export interface IndexedToc {
  items: FlatTocItem[];
  tree: IndexedTocNode[];
  labels: Map<string, string>;
  firstRowBySectionHref: Map<string, number>;
  rowsBySectionHref: Map<string, number[]>;
  nodeIndices: Map<TocItem, number>;
  canonicalSpineHrefs: readonly string[];
  spinePositionsBySectionHref: Map<string, number>;
  precedingRowBySpineIndex: Int32Array;
  precedingLabelBySpineIndex: readonly (string | null)[];
}

export interface ActiveTocTarget {
  href: string;
  spineIndex?: number | undefined;
  passedAnchors?: readonly string[] | undefined;
  spineHrefs?: readonly string[] | undefined;
}

export const TOC_VIRTUALIZATION_THRESHOLD = 100;
export const TOC_ROW_HEIGHT_PX = 48;
export const TOC_OVERSCAN_ROWS = 4;
export const TOC_FALLBACK_VIEWPORT_HEIGHT_PX = TOC_ROW_HEIGHT_PX * 8;
export const MAX_TOC_VISUAL_DEPTH = 4;

// .reader-settings buttons enforce 2.75rem min-height plus 0.25rem row spacing (3rem = 48px at 16px),
// and Skeleton scales button typography and block padding with --text-scaling.
const TOC_BASE_ROW_REM = 3;

export function tocRowHeightFor(rootFontPx = 16, textScaling = 1): number {
  const rem = Number.isFinite(rootFontPx) && rootFontPx > 0 ? rootFontPx : 16;
  const scale = Number.isFinite(textScaling) && textScaling > 0 ? textScaling : 1;
  return Math.max(1, Math.ceil(rem * TOC_BASE_ROW_REM * Math.max(1, scale)));
}

const SCHEME_PATTERN = /^[a-z][a-z\d+.-]*:/i;

export function splitEpubHref(href: string): { path: string; fragment: string } {
  const trimmed = href.trim();
  const hashIndex = trimmed.indexOf('#');
  if (hashIndex < 0) return { path: trimmed, fragment: '' };
  return {
    path: trimmed.slice(0, hashIndex),
    fragment: trimmed.slice(hashIndex),
  };
}

export function stripHrefFragment(href: string): string {
  return splitEpubHref(href).path;
}

export function decodeHrefFragment(href: string): string {
  const { fragment } = splitEpubHref(href);
  if (!fragment || fragment === '#') return '';
  return safeDecodeEpubPath(fragment.slice(1)).trim();
}

export function safeDecodeEpubPath(value: string): string {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    try {
      return decodeURI(value);
    } catch {
      return value;
    }
  }
}

export function normalizeEpubPath(
  rawPath: string,
  baseDirSegments: readonly string[] = [],
): string {
  const normalizedSlashes = rawPath.trim().replace(/\\/g, '/');
  if (!normalizedSlashes) return '';
  const segments = normalizedSlashes.startsWith('/') ? [] : [...baseDirSegments];
  for (const segment of normalizedSlashes.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length > 0) segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join('/');
}

export function directorySegments(filePath: string): string[] {
  const trimmed = filePath.trim().replace(/\\/g, '/');
  if (!trimmed) return [];
  const normalized = normalizeEpubPath(trimmed);
  if (!normalized) return [];
  const parts = normalized.split('/');
  if (!trimmed.endsWith('/')) parts.pop();
  return parts;
}

function canonicalizeEpubPath(path: string): string {
  return path ? safeDecodeEpubPath(normalizeEpubPath(path)) : '';
}

export function canonicalSectionHref(href: string): string {
  return canonicalizeEpubPath(stripHrefFragment(href));
}

function* spineLookupKeys(rawPath: string): Generator<string> {
  const trimmed = rawPath.trim();
  if (!trimmed) return;
  yield trimmed;
  const normalized = normalizeEpubPath(trimmed);
  if (!normalized) return;
  yield normalized;
  const decoded = safeDecodeEpubPath(normalized);
  if (decoded) yield decoded;
  try {
    const encoded = encodeURI(decoded);
    if (encoded) yield encoded;
  } catch {
    // Malformed surrogate sequences keep their raw and normalized keys.
  }
}

export function createSpineHrefLookup(spineHrefs: Iterable<string>): Map<string, string> {
  const lookup = new Map<string, string>();
  for (const rawHref of spineHrefs) {
    const href = rawHref.trim();
    if (!href) continue;
    for (const key of spineLookupKeys(href)) {
      if (!lookup.has(key)) lookup.set(key, href);
    }
  }
  return lookup;
}

export function matchSpineHref(
  candidatePath: string,
  spineLookup: ReadonlyMap<string, string>,
): string | null {
  for (const key of spineLookupKeys(candidatePath)) {
    const matched = spineLookup.get(key);
    if (matched !== undefined) return matched;
  }
  return null;
}

interface ResolveHrefOptions {
  blankFallback: string;
  currentHref?: string | null | undefined;
  preferDirectMatch: boolean;
  fallbackToNavBase: boolean;
}

function resolveHref(
  rawHref: string,
  navBasePath: string,
  spineLookup: ReadonlyMap<string, string>,
  options: ResolveHrefOptions,
): string {
  const trimmed = rawHref.trim();
  if (!trimmed) return options.blankFallback;
  if (trimmed.startsWith('epubcfi(') || SCHEME_PATTERN.test(trimmed)) return trimmed;

  const { path, fragment } = splitEpubHref(trimmed);
  if (!path) {
    if (options.currentHref) {
      const currentSection = stripHrefFragment(options.currentHref);
      if (currentSection) {
        const matchedCurrent = matchSpineHref(currentSection, spineLookup) ?? currentSection;
        return `${matchedCurrent}${fragment}`;
      }
    }
    if (navBasePath) {
      const navSpineHref = matchSpineHref(navBasePath, spineLookup);
      if (navSpineHref !== null) return `${navSpineHref}${fragment}`;
    }
    return fragment;
  }

  if (options.preferDirectMatch) {
    const matchedDirect = matchSpineHref(path, spineLookup);
    if (matchedDirect !== null) return `${matchedDirect}${fragment}`;
  }

  const baseDir = navBasePath ? directorySegments(navBasePath) : [];
  const resolvedFromNav = baseDir.length > 0 ? normalizeEpubPath(path, baseDir) : null;
  if (resolvedFromNav !== null) {
    const matchedFromNav = matchSpineHref(resolvedFromNav, spineLookup);
    if (matchedFromNav !== null) return `${matchedFromNav}${fragment}`;
  }

  const normalizedRaw = normalizeEpubPath(path);
  if (!options.preferDirectMatch) {
    const matchedRaw = matchSpineHref(normalizedRaw || path, spineLookup);
    if (matchedRaw !== null) return `${matchedRaw}${fragment}`;
  }

  if (options.fallbackToNavBase && resolvedFromNav !== null) {
    return `${resolvedFromNav}${fragment}`;
  }
  return `${normalizedRaw || path}${fragment}`;
}

export function resolveTocHref(
  rawHref: string,
  navBasePath: string,
  spineLookup: ReadonlyMap<string, string>,
): string {
  return resolveHref(rawHref, navBasePath, spineLookup, {
    blankFallback: '',
    preferDirectMatch: false,
    fallbackToNavBase: true,
  });
}

export function resolveDisplayHref(
  targetHref: string,
  navBasePath: string,
  spineLookup: ReadonlyMap<string, string>,
  currentHref?: string | null,
): string {
  return resolveHref(targetHref, navBasePath, spineLookup, {
    blankFallback: targetHref,
    currentHref,
    preferDirectMatch: true,
    fallbackToNavBase: false,
  });
}

function canonicalLookupKey(href: string, canonicalPath?: string): string {
  const { path, fragment } = splitEpubHref(href);
  if (!path) return fragment;
  return `${canonicalPath ?? canonicalizeEpubPath(path)}${fragment}`;
}

function* labelLookupKeys(
  href: string,
  precomputed?: { rawSectionHref: string; sectionHref: string; fragmentId?: string },
): Generator<string> {
  const trimmed = href.trim();
  if (!trimmed) return;
  yield trimmed;
  const rawSectionHref = precomputed?.rawSectionHref ?? stripHrefFragment(trimmed);
  const sectionHref = precomputed?.sectionHref ?? canonicalizeEpubPath(rawSectionHref);
  const fragmentId = precomputed?.fragmentId ?? decodeHrefFragment(trimmed);
  const canonicalKey = canonicalLookupKey(trimmed, sectionHref);
  if (canonicalKey) yield canonicalKey;
  if (fragmentId) {
    yield sectionHref ? `${sectionHref}#${fragmentId}` : `#${fragmentId}`;
  }
  if (rawSectionHref) yield rawSectionHref;
  if (sectionHref) yield sectionHref;
}

export function indexToc(
  toc: readonly TocItem[],
  spineHrefs: Iterable<string> = [],
  fallbackLabel?: (spineIndex: number) => string,
): IndexedToc {
  const items: FlatTocItem[] = [];
  const labels = new Map<string, string>();
  const firstRowBySectionHref = new Map<string, number>();
  const rowsBySectionHref = new Map<string, number[]>();
  const nodeIndices = new Map<TocItem, number>();

  const registerRow = (key: string, index: number) => {
    const existing = rowsBySectionHref.get(key);
    if (existing) existing.push(index);
    else rowsBySectionHref.set(key, [index]);
  };

  const rawSpineList: string[] = [];
  const canonicalSpineHrefs: string[] = [];
  const spinePositionsBySectionHref = new Map<string, number>();
  const spineList: string[] = [];
  const spineIndexes = new Map<string, number>();
  let rawSpineIndex = 0;
  for (const rawHref of spineHrefs) {
    rawSpineList.push(rawHref);
    const canonical = canonicalSectionHref(rawHref);
    canonicalSpineHrefs.push(canonical);
    if (canonical && !spinePositionsBySectionHref.has(canonical)) {
      spinePositionsBySectionHref.set(canonical, rawSpineIndex);
    }
    const trimmed = rawHref.trim();
    if (trimmed) {
      if (!spineIndexes.has(trimmed)) spineIndexes.set(trimmed, rawSpineIndex);
      spineList.push(trimmed);
    }
    rawSpineIndex += 1;
  }
  const spineLookup = createSpineHrefLookup(spineList);

  const allTreeNodes: IndexedTocNode[] = [];

  const visit = (
    nodes: readonly TocItem[],
    depth: number,
    parentIndex: number,
  ): IndexedTocNode[] => {
    const branch: IndexedTocNode[] = [];
    const setSize = nodes.length;
    for (let siblingIndex = 0; siblingIndex < setSize; siblingIndex += 1) {
      const node = nodes[siblingIndex]!;
      const rawSectionHref = stripHrefFragment(node.href);
      const sectionHref = canonicalizeEpubPath(rawSectionHref);
      const fragmentId = decodeHrefFragment(node.href);
      const index = items.length;
      const level = depth + 1;
      const posInSet = siblingIndex + 1;
      nodeIndices.set(node, index);
      const flatItem: FlatTocItem = {
        index,
        label: node.label,
        displayLabel: '',
        href: node.href,
        sectionHref,
        fragmentId,
        depth,
        level,
        posInSet,
        setSize,
        parentIndex,
        firstChildIndex: -1,
      };
      items.push(flatItem);

      if (sectionHref || fragmentId) {
        registerRow(sectionHref, index);
      }

      const treeNode: IndexedTocNode = {
        index,
        label: node.label,
        displayLabel: '',
        href: node.href,
        sectionHref,
        depth,
        level,
        posInSet,
        setSize,
        parentIndex,
        firstChildIndex: -1,
        children: [],
      };
      allTreeNodes.push(treeNode);

      if (sectionHref && !firstRowBySectionHref.has(sectionHref)) {
        firstRowBySectionHref.set(sectionHref, index);
      }
      if (rawSectionHref && !firstRowBySectionHref.has(rawSectionHref)) {
        firstRowBySectionHref.set(rawSectionHref, index);
      }

      if (node.label.trim()) {
        for (const key of labelLookupKeys(node.href, {
          rawSectionHref,
          sectionHref,
          fragmentId,
        })) {
          if (!labels.has(key)) labels.set(key, node.label);
        }
      }

      if (node.children.length > 0) {
        treeNode.children = visit(node.children, depth + 1, index);
        const firstChild = treeNode.children[0]?.index ?? -1;
        flatItem.firstChildIndex = firstChild;
        treeNode.firstChildIndex = firstChild;
      }
      branch.push(treeNode);
    }
    return branch;
  };

  const tree = visit(toc, 0, -1);

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const trimmedLabel = item.label.trim();
    let displayLabel: string;
    if (trimmedLabel) {
      displayLabel = trimmedLabel;
    } else {
      const rawPath = stripHrefFragment(item.href);
      const matchedSpine = rawPath ? matchSpineHref(rawPath, spineLookup) : null;
      const spineIndex =
        matchedSpine !== null ? (spineIndexes.get(matchedSpine) ?? item.index) : item.index;
      displayLabel = sectionLabelForHref(labels, item.href, spineIndex, fallbackLabel);
    }
    item.displayLabel = displayLabel;
    allTreeNodes[i]!.displayLabel = displayLabel;
  }

  const precedingRowBySpineIndex = new Int32Array(canonicalSpineHrefs.length);
  const precedingLabelBySpineIndex: Array<string | null> = new Array(canonicalSpineHrefs.length);
  let latestPrecedingRow = -1;
  let latestPrecedingLabel: string | null = null;
  for (let idx = 0; idx < canonicalSpineHrefs.length; idx += 1) {
    precedingRowBySpineIndex[idx] = latestPrecedingRow;
    precedingLabelBySpineIndex[idx] = latestPrecedingLabel;
    const sectionHref = canonicalSpineHrefs[idx]!;
    if (sectionHref) {
      const sectionRows = rowsBySectionHref.get(sectionHref);
      if (sectionRows && sectionRows.length > 0) {
        latestPrecedingRow = lastCompletedSectionRowFromItems(items, sectionRows);
      }
    }
    const directLabel = lookupSectionLabel(labels, rawSpineList[idx] ?? '');
    if (directLabel !== null) {
      latestPrecedingLabel = directLabel;
    }
  }

  const indexed: IndexedToc = {
    items,
    tree,
    labels,
    firstRowBySectionHref,
    rowsBySectionHref,
    nodeIndices,
    canonicalSpineHrefs,
    spinePositionsBySectionHref,
    precedingRowBySpineIndex,
    precedingLabelBySpineIndex,
  };
  if (Array.isArray(spineHrefs)) {
    sourceSpineHrefsByIndexed.set(indexed, spineHrefs);
  }
  indexedByLabelsMap.set(labels, indexed);
  return indexed;
}

interface PrecomputedSpinePositions {
  rawSpineHrefs: readonly string[];
  canonicalSpineHrefs: readonly string[];
  spinePositionsBySectionHref: Map<string, number>;
  precedingRowsByIndexed: WeakMap<IndexedToc, Int32Array>;
  precedingLabelsByMap: WeakMap<
    ReadonlyMap<string, string>,
    { size: number; values: readonly (string | null)[] }
  >;
}

const sourceSpineHrefsByIndexed = new WeakMap<IndexedToc, readonly string[]>();
const indexedByLabelsMap = new WeakMap<ReadonlyMap<string, string>, IndexedToc>();
const precomputedSpineCache = new WeakMap<readonly string[], PrecomputedSpinePositions>();

function getPrecomputedSpinePositions(spineHrefs: readonly string[]): PrecomputedSpinePositions {
  const cached = precomputedSpineCache.get(spineHrefs);
  if (cached && cached.rawSpineHrefs.length === spineHrefs.length) {
    return cached;
  }
  const canonicalSpineHrefs: string[] = new Array(spineHrefs.length);
  const spinePositionsBySectionHref = new Map<string, number>();
  for (let index = 0; index < spineHrefs.length; index += 1) {
    const canonical = canonicalSectionHref(spineHrefs[index] ?? '');
    canonicalSpineHrefs[index] = canonical;
    if (canonical && !spinePositionsBySectionHref.has(canonical)) {
      spinePositionsBySectionHref.set(canonical, index);
    }
  }
  const precomputed: PrecomputedSpinePositions = {
    rawSpineHrefs: spineHrefs,
    canonicalSpineHrefs,
    spinePositionsBySectionHref,
    precedingRowsByIndexed: new WeakMap(),
    precedingLabelsByMap: new WeakMap(),
  };
  precomputedSpineCache.set(spineHrefs, precomputed);
  return precomputed;
}

function resolveSpinePosition(
  href: string,
  spineIndex: number | undefined,
  canonicalSpineHrefs: readonly string[],
  spinePositionsBySectionHref: ReadonlyMap<string, number>,
): number {
  const targetSection = canonicalSectionHref(href);
  if (!targetSection) return -1;
  const validSpineIndex =
    typeof spineIndex === 'number' &&
    Number.isInteger(spineIndex) &&
    spineIndex >= 0 &&
    spineIndex < canonicalSpineHrefs.length;
  if (validSpineIndex && canonicalSpineHrefs[spineIndex] === targetSection) {
    return spineIndex;
  }
  const mappedIndex = spinePositionsBySectionHref.get(targetSection);
  if (mappedIndex !== undefined) {
    return mappedIndex;
  }
  if (validSpineIndex && canonicalSpineHrefs[spineIndex]!.endsWith(`/${targetSection}`)) {
    return spineIndex;
  }
  return -1;
}

function lastCompletedSectionRowFromItems(
  items: readonly FlatTocItem[],
  rows: readonly number[],
): number {
  for (let idx = rows.length - 1; idx >= 0; idx -= 1) {
    const rowIndex = rows[idx]!;
    if (items[rowIndex]?.fragmentId) return rowIndex;
  }
  return rows[0] ?? -1;
}

function getPrecedingRowsForSpine(
  indexed: IndexedToc,
  precomputed: PrecomputedSpinePositions,
): Int32Array {
  const existing = precomputed.precedingRowsByIndexed.get(indexed);
  if (existing && existing.length === precomputed.canonicalSpineHrefs.length) {
    return existing;
  }
  const rows = new Int32Array(precomputed.canonicalSpineHrefs.length);
  let latestRow = -1;
  for (let idx = 0; idx < precomputed.canonicalSpineHrefs.length; idx += 1) {
    rows[idx] = latestRow;
    const sectionHref = precomputed.canonicalSpineHrefs[idx]!;
    if (sectionHref) {
      const sectionRows = indexed.rowsBySectionHref.get(sectionHref);
      if (sectionRows && sectionRows.length > 0) {
        latestRow = lastCompletedSectionRowFromItems(indexed.items, sectionRows);
      }
    }
  }
  precomputed.precedingRowsByIndexed.set(indexed, rows);
  return rows;
}

function getPrecedingLabelsForSpine(
  labels: ReadonlyMap<string, string>,
  precomputed: PrecomputedSpinePositions,
): readonly (string | null)[] {
  const existing = precomputed.precedingLabelsByMap.get(labels);
  if (
    existing &&
    existing.size === labels.size &&
    existing.values.length === precomputed.rawSpineHrefs.length
  ) {
    return existing.values;
  }
  const values: Array<string | null> = new Array(precomputed.rawSpineHrefs.length);
  let latestLabel: string | null = null;
  for (let idx = 0; idx < precomputed.rawSpineHrefs.length; idx += 1) {
    values[idx] = latestLabel;
    const direct = lookupSectionLabel(labels, precomputed.rawSpineHrefs[idx] ?? '');
    if (direct !== null) {
      latestLabel = direct;
    }
  }
  precomputed.precedingLabelsByMap.set(labels, { size: labels.size, values });
  return values;
}

export function resolveActiveTocIndex(
  indexed: IndexedToc,
  target: ActiveTocTarget | null | undefined,
): number {
  if (!target || indexed.items.length === 0) return -1;
  const trimmedHref = target.href.trim();
  if (!trimmedHref) return -1;

  const sectionHref = canonicalSectionHref(trimmedHref);
  const explicitFragment = decodeHrefFragment(trimmedHref);
  const sectionRows = sectionHref ? indexed.rowsBySectionHref.get(sectionHref) : undefined;
  const fragmentOnlyRows = indexed.rowsBySectionHref.get('');

  if (explicitFragment) {
    for (const rowIndex of sectionRows ?? []) {
      if (indexed.items[rowIndex]?.fragmentId === explicitFragment) return rowIndex;
    }
    for (const rowIndex of fragmentOnlyRows ?? []) {
      if (indexed.items[rowIndex]?.fragmentId === explicitFragment) return rowIndex;
    }
  }

  const buildPassedSet = (anchors: readonly string[]): Set<string> => {
    const set = new Set<string>();
    for (const raw of anchors) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      set.add(trimmed);
      const decoded = safeDecodeEpubPath(trimmed).trim();
      if (decoded) set.add(decoded);
    }
    return set;
  };

  if (sectionRows && sectionRows.length > 0) {
    if (target.passedAnchors !== undefined) {
      const passedSet = buildPassedSet(target.passedAnchors);
      let firstBareRow = -1;
      let lastMatchedFragmentRow = -1;
      for (const rowIndex of sectionRows) {
        const item = indexed.items[rowIndex];
        if (!item) continue;
        if (!item.fragmentId) {
          if (firstBareRow < 0) firstBareRow = rowIndex;
        } else if (passedSet.has(item.fragmentId)) {
          lastMatchedFragmentRow = rowIndex;
        }
      }
      if (lastMatchedFragmentRow < 0 && fragmentOnlyRows) {
        for (const rowIndex of fragmentOnlyRows) {
          const item = indexed.items[rowIndex];
          if (item?.fragmentId && passedSet.has(item.fragmentId)) {
            lastMatchedFragmentRow = rowIndex;
          }
        }
      }
      if (lastMatchedFragmentRow >= 0) return lastMatchedFragmentRow;
      if (firstBareRow >= 0) return firstBareRow;
    } else {
      return sectionRows[0]!;
    }
  } else if (!sectionHref && fragmentOnlyRows && target.passedAnchors !== undefined) {
    const passedSet = buildPassedSet(target.passedAnchors);
    let lastMatched = -1;
    for (const rowIndex of fragmentOnlyRows) {
      const item = indexed.items[rowIndex];
      if (item?.fragmentId && passedSet.has(item.fragmentId)) {
        lastMatched = rowIndex;
      }
    }
    if (lastMatched >= 0) return lastMatched;
  }

  if (target.spineHrefs !== undefined) {
    if (target.spineHrefs.length > 0) {
      const sourceSpine = sourceSpineHrefsByIndexed.get(indexed);
      if (
        sourceSpine === target.spineHrefs &&
        indexed.canonicalSpineHrefs.length === target.spineHrefs.length
      ) {
        const currentSpinePos = resolveSpinePosition(
          trimmedHref,
          target.spineIndex,
          indexed.canonicalSpineHrefs,
          indexed.spinePositionsBySectionHref,
        );
        if (currentSpinePos > 0) {
          return indexed.precedingRowBySpineIndex[currentSpinePos] ?? -1;
        }
      } else {
        const precomputed = getPrecomputedSpinePositions(target.spineHrefs);
        const currentSpinePos = resolveSpinePosition(
          trimmedHref,
          target.spineIndex,
          precomputed.canonicalSpineHrefs,
          precomputed.spinePositionsBySectionHref,
        );
        if (currentSpinePos > 0) {
          return getPrecedingRowsForSpine(indexed, precomputed)[currentSpinePos] ?? -1;
        }
      }
    }
  } else if (indexed.canonicalSpineHrefs.length > 0) {
    const currentSpinePos = resolveSpinePosition(
      trimmedHref,
      target.spineIndex,
      indexed.canonicalSpineHrefs,
      indexed.spinePositionsBySectionHref,
    );
    if (currentSpinePos > 0) {
      return indexed.precedingRowBySpineIndex[currentSpinePos] ?? -1;
    }
  }

  return -1;
}

function lookupSectionLabel(labels: ReadonlyMap<string, string>, href: string): string | null {
  for (const key of labelLookupKeys(href)) {
    const label = labels.get(key);
    if (label) return label;
  }
  return null;
}

export type SectionFallbackLabel = (spineIndex: number) => string;

const defaultSectionFallback: SectionFallbackLabel = (index) => `Section ${index + 1}`;

export function sectionLabelForHref(
  labels: ReadonlyMap<string, string>,
  href: string,
  spineIndex: number,
  spineHrefsOrFallback?: readonly string[] | SectionFallbackLabel,
  fallbackLabel?: SectionFallbackLabel,
): string {
  const spineHrefs = typeof spineHrefsOrFallback === 'function' ? undefined : spineHrefsOrFallback;
  const resolveFallback =
    typeof spineHrefsOrFallback === 'function'
      ? spineHrefsOrFallback
      : (fallbackLabel ?? defaultSectionFallback);
  const direct = lookupSectionLabel(labels, href);
  if (direct !== null) return direct;

  if (spineHrefs && spineHrefs.length > 0 && href.trim()) {
    const ownerIndexed = indexedByLabelsMap.get(labels);
    if (
      ownerIndexed &&
      sourceSpineHrefsByIndexed.get(ownerIndexed) === spineHrefs &&
      ownerIndexed.canonicalSpineHrefs.length === spineHrefs.length
    ) {
      const currentSpinePos = resolveSpinePosition(
        href,
        spineIndex,
        ownerIndexed.canonicalSpineHrefs,
        ownerIndexed.spinePositionsBySectionHref,
      );
      if (currentSpinePos > 0) {
        const fallback = ownerIndexed.precedingLabelBySpineIndex[currentSpinePos] ?? null;
        if (fallback !== null) return fallback;
      }
    } else {
      const precomputed = getPrecomputedSpinePositions(spineHrefs);
      const currentSpinePos = resolveSpinePosition(
        href,
        spineIndex,
        precomputed.canonicalSpineHrefs,
        precomputed.spinePositionsBySectionHref,
      );
      if (currentSpinePos > 0) {
        const fallback = getPrecedingLabelsForSpine(labels, precomputed)[currentSpinePos] ?? null;
        if (fallback !== null) return fallback;
      }
    }
  }

  return resolveFallback(spineIndex);
}

export function getRenderedTocIndices(
  itemCount: number,
  window: Pick<VirtualWindow, 'startIndex' | 'endIndex'>,
  focusedIndex = -1,
): number[] {
  const count = Math.max(0, Math.floor(Number.isFinite(itemCount) ? itemCount : 0));
  if (count === 0) return [];

  const indices: number[] = [];
  const push = (index: number) => {
    if (!Number.isInteger(index) || index < 0 || index >= count) return;
    if (indices.length === 0 || indices[indices.length - 1]! < index) {
      indices.push(index);
    }
  };

  if (focusedIndex < window.startIndex) push(focusedIndex);
  const start = Math.max(0, window.startIndex);
  const end = Math.min(count, window.endIndex);
  for (let index = start; index < end; index += 1) {
    push(index);
  }
  if (focusedIndex >= window.endIndex) push(focusedIndex);

  return indices;
}
