import type { VirtualWindow } from '../components/library-virtualization';

export interface TocItem {
  label: string;
  href: string;
  children: TocItem[];
}

export interface FlatTocItem {
  index: number;
  label: string;
  href: string;
  sectionHref: string;
  fragmentId: string;
  depth: number;
}

export interface IndexedToc {
  items: FlatTocItem[];
  labels: Map<string, string>;
  firstRowBySectionHref: Map<string, number>;
  rowsBySectionHref: Map<string, number[]>;
  nodeIndices: Map<TocItem, number>;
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

export function canonicalSectionHref(href: string): string {
  const path = stripHrefFragment(href);
  if (!path) return '';
  return safeDecodeEpubPath(normalizeEpubPath(path));
}

function registerSpineLookupKey(lookup: Map<string, string>, key: string, target: string): void {
  if (key && !lookup.has(key)) lookup.set(key, target);
}

export function createSpineHrefLookup(spineHrefs: Iterable<string>): Map<string, string> {
  const lookup = new Map<string, string>();
  for (const rawHref of spineHrefs) {
    const href = rawHref.trim();
    if (!href) continue;
    registerSpineLookupKey(lookup, href, href);
    const normalized = normalizeEpubPath(href);
    registerSpineLookupKey(lookup, normalized, href);
    const decoded = safeDecodeEpubPath(normalized || href);
    registerSpineLookupKey(lookup, decoded, href);
    try {
      registerSpineLookupKey(lookup, encodeURI(decoded), href);
    } catch {
      // Malformed surrogate sequences keep their raw and normalized keys.
    }
  }
  return lookup;
}

export function matchSpineHref(
  candidatePath: string,
  spineLookup: ReadonlyMap<string, string>,
): string | null {
  const trimmed = candidatePath.trim();
  if (!trimmed) return null;
  const direct = spineLookup.get(trimmed);
  if (direct !== undefined) return direct;
  const normalized = normalizeEpubPath(trimmed);
  if (normalized) {
    const byNormalized = spineLookup.get(normalized);
    if (byNormalized !== undefined) return byNormalized;
    const decoded = safeDecodeEpubPath(normalized);
    const byDecoded = spineLookup.get(decoded);
    if (byDecoded !== undefined) return byDecoded;
    try {
      const byEncoded = spineLookup.get(encodeURI(decoded));
      if (byEncoded !== undefined) return byEncoded;
    } catch {
      // Ignore malformed URI sequences.
    }
  }
  return null;
}

export function resolveTocHref(
  rawHref: string,
  navBasePath: string,
  spineLookup: ReadonlyMap<string, string>,
): string {
  const trimmed = rawHref.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('epubcfi(') || SCHEME_PATTERN.test(trimmed)) return trimmed;

  const { path, fragment } = splitEpubHref(trimmed);
  if (!path) {
    if (navBasePath) {
      const navSpineHref = matchSpineHref(navBasePath, spineLookup);
      if (navSpineHref !== null) return `${navSpineHref}${fragment}`;
    }
    return fragment;
  }

  const baseDir = navBasePath ? directorySegments(navBasePath) : [];
  if (baseDir.length > 0) {
    const resolvedFromNav = normalizeEpubPath(path, baseDir);
    const matchedFromNav = matchSpineHref(resolvedFromNav, spineLookup);
    if (matchedFromNav !== null) return `${matchedFromNav}${fragment}`;
  }

  const normalizedRaw = normalizeEpubPath(path);
  const matchedRaw = matchSpineHref(normalizedRaw || path, spineLookup);
  if (matchedRaw !== null) return `${matchedRaw}${fragment}`;

  if (baseDir.length > 0) {
    return `${normalizeEpubPath(path, baseDir)}${fragment}`;
  }
  return `${normalizedRaw || path}${fragment}`;
}

export function resolveDisplayHref(
  targetHref: string,
  navBasePath: string,
  spineLookup: ReadonlyMap<string, string>,
  currentHref?: string | null,
): string {
  const trimmed = targetHref.trim();
  if (!trimmed) return targetHref;
  if (trimmed.startsWith('epubcfi(') || SCHEME_PATTERN.test(trimmed)) return trimmed;

  const { path, fragment } = splitEpubHref(trimmed);
  if (!path) {
    if (currentHref) {
      const currentSection = stripHrefFragment(currentHref);
      if (currentSection) {
        const matchedCurrent = matchSpineHref(currentSection, spineLookup) ?? currentSection;
        return `${matchedCurrent}${fragment}`;
      }
    }
    if (navBasePath) {
      const navSpineHref = matchSpineHref(navBasePath, spineLookup);
      if (navSpineHref !== null) return `${navSpineHref}${fragment}`;
    }
    return trimmed;
  }

  const matchedDirect = matchSpineHref(path, spineLookup);
  if (matchedDirect !== null) return `${matchedDirect}${fragment}`;

  if (navBasePath) {
    const baseDir = directorySegments(navBasePath);
    if (baseDir.length > 0) {
      const resolvedFromNav = normalizeEpubPath(path, baseDir);
      const matchedFromNav = matchSpineHref(resolvedFromNav, spineLookup);
      if (matchedFromNav !== null) return `${matchedFromNav}${fragment}`;
    }
  }

  const normalized = normalizeEpubPath(path);
  return `${normalized || path}${fragment}`;
}

function canonicalLookupKey(href: string): string {
  const { path, fragment } = splitEpubHref(href);
  if (!path) return fragment;
  const canonicalPath = safeDecodeEpubPath(normalizeEpubPath(path));
  return `${canonicalPath}${fragment}`;
}

export function indexToc(toc: readonly TocItem[]): IndexedToc {
  const items: FlatTocItem[] = [];
  const labels = new Map<string, string>();
  const firstRowBySectionHref = new Map<string, number>();
  const rowsBySectionHref = new Map<string, number[]>();
  const nodeIndices = new Map<TocItem, number>();

  const registerLabel = (key: string, label: string) => {
    if (key && !labels.has(key)) labels.set(key, label);
  };

  const registerRow = (key: string, index: number) => {
    const existing = rowsBySectionHref.get(key);
    if (existing) existing.push(index);
    else rowsBySectionHref.set(key, [index]);
  };

  const visit = (nodes: readonly TocItem[], depth: number) => {
    for (const node of nodes) {
      const sectionHref = canonicalSectionHref(node.href);
      const rawSectionHref = stripHrefFragment(node.href);
      const fragmentId = decodeHrefFragment(node.href);
      const index = items.length;
      nodeIndices.set(node, index);
      items.push({
        index,
        label: node.label,
        href: node.href,
        sectionHref,
        fragmentId,
        depth,
      });

      if (sectionHref || fragmentId) {
        registerRow(sectionHref, index);
      }

      if (sectionHref && !firstRowBySectionHref.has(sectionHref)) {
        firstRowBySectionHref.set(sectionHref, index);
      }
      if (rawSectionHref && !firstRowBySectionHref.has(rawSectionHref)) {
        firstRowBySectionHref.set(rawSectionHref, index);
      }

      if (node.label.trim()) {
        const trimmedHref = node.href.trim();
        registerLabel(trimmedHref, node.label);
        registerLabel(canonicalLookupKey(trimmedHref), node.label);
        if (fragmentId) {
          registerLabel(
            sectionHref ? `${sectionHref}#${fragmentId}` : `#${fragmentId}`,
            node.label,
          );
        }
        registerLabel(rawSectionHref, node.label);
        registerLabel(sectionHref, node.label);
      }

      if (node.children.length > 0) {
        visit(node.children, depth + 1);
      }
    }
  };

  visit(toc, 0);
  return { items, labels, firstRowBySectionHref, rowsBySectionHref, nodeIndices };
}

function resolveSpinePosition(
  href: string,
  spineIndex: number | undefined,
  spineHrefs: readonly string[],
): number {
  const targetSection = canonicalSectionHref(href);
  if (!targetSection) return -1;
  if (
    typeof spineIndex === 'number' &&
    Number.isInteger(spineIndex) &&
    spineIndex >= 0 &&
    spineIndex < spineHrefs.length &&
    canonicalSectionHref(spineHrefs[spineIndex] ?? '') === targetSection
  ) {
    return spineIndex;
  }
  for (let index = 0; index < spineHrefs.length; index += 1) {
    if (canonicalSectionHref(spineHrefs[index] ?? '') === targetSection) {
      return index;
    }
  }
  if (
    typeof spineIndex === 'number' &&
    Number.isInteger(spineIndex) &&
    spineIndex >= 0 &&
    spineIndex < spineHrefs.length &&
    canonicalSectionHref(spineHrefs[spineIndex] ?? '').endsWith(`/${targetSection}`)
  ) {
    return spineIndex;
  }
  return -1;
}

function lastCompletedSectionRow(indexed: IndexedToc, rows: readonly number[]): number {
  for (let idx = rows.length - 1; idx >= 0; idx -= 1) {
    const rowIndex = rows[idx]!;
    if (indexed.items[rowIndex]?.fragmentId) return rowIndex;
  }
  return rows[0] ?? -1;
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

  if (target.spineHrefs && target.spineHrefs.length > 0) {
    const currentSpinePos = resolveSpinePosition(trimmedHref, target.spineIndex, target.spineHrefs);
    for (let idx = currentSpinePos - 1; idx >= 0; idx -= 1) {
      const prevSectionHref = canonicalSectionHref(target.spineHrefs[idx] ?? '');
      if (!prevSectionHref) continue;
      const prevRows = indexed.rowsBySectionHref.get(prevSectionHref);
      if (prevRows && prevRows.length > 0) {
        return lastCompletedSectionRow(indexed, prevRows);
      }
    }
  }

  return -1;
}

function lookupSectionLabel(labels: ReadonlyMap<string, string>, href: string): string | null {
  const trimmed = href.trim();
  if (!trimmed) return null;
  const direct = labels.get(trimmed) ?? labels.get(canonicalLookupKey(trimmed));
  if (direct) return direct;
  const fragmentId = decodeHrefFragment(trimmed);
  const rawSection = stripHrefFragment(trimmed);
  const canonicalSection = rawSection ? canonicalSectionHref(rawSection) : '';
  if (fragmentId) {
    const byDecodedFragment = labels.get(
      canonicalSection ? `${canonicalSection}#${fragmentId}` : `#${fragmentId}`,
    );
    if (byDecodedFragment) return byDecodedFragment;
  }
  if (rawSection) {
    const byRawSection = labels.get(rawSection);
    if (byRawSection) return byRawSection;
    if (canonicalSection) {
      const byCanonicalSection = labels.get(canonicalSection);
      if (byCanonicalSection) return byCanonicalSection;
    }
  }
  return null;
}

export function sectionLabelForHref(
  labels: ReadonlyMap<string, string>,
  href: string,
  spineIndex: number,
  spineHrefs?: readonly string[],
): string {
  const direct = lookupSectionLabel(labels, href);
  if (direct !== null) return direct;

  if (spineHrefs && spineHrefs.length > 0 && href.trim()) {
    const currentSpinePos = resolveSpinePosition(href, spineIndex, spineHrefs);
    for (let idx = currentSpinePos - 1; idx >= 0; idx -= 1) {
      const fallback = lookupSectionLabel(labels, spineHrefs[idx] ?? '');
      if (fallback !== null) return fallback;
    }
  }

  return `Section ${spineIndex + 1}`;
}

export function getRenderedTocIndices(
  itemCount: number,
  window: VirtualWindow,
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

  push(0);
  if (focusedIndex < window.startIndex) push(focusedIndex);
  const start = Math.max(0, window.startIndex);
  const end = Math.min(count, window.endIndex);
  for (let index = start; index < end; index += 1) {
    push(index);
  }
  if (focusedIndex >= window.endIndex) push(focusedIndex);
  push(count - 1);

  return indices;
}
