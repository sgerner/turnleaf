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
  depth: number;
  level: number;
  posInSet: number;
  setSize: number;
}

export interface IndexedTocNode {
  index: number;
  label: string;
  displayLabel: string;
  href: string;
  sectionHref: string;
  children: IndexedTocNode[];
}

export interface IndexedToc {
  items: FlatTocItem[];
  tree: IndexedTocNode[];
  labels: Map<string, string>;
  firstRowBySectionHref: Map<string, number>;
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

export function indexToc(toc: readonly TocItem[], spineHrefs: Iterable<string> = []): IndexedToc {
  const items: FlatTocItem[] = [];
  const labels = new Map<string, string>();
  const firstRowBySectionHref = new Map<string, number>();

  const spineList: string[] = [];
  const spineIndexes = new Map<string, number>();
  let rawSpineIndex = 0;
  for (const rawHref of spineHrefs) {
    const trimmed = rawHref.trim();
    if (trimmed) {
      if (!spineIndexes.has(trimmed)) spineIndexes.set(trimmed, rawSpineIndex);
      spineList.push(trimmed);
    }
    rawSpineIndex += 1;
  }
  const spineLookup = createSpineHrefLookup(spineList);

  const registerLabel = (key: string, label: string) => {
    if (key && !labels.has(key)) labels.set(key, label);
  };

  const allTreeNodes: IndexedTocNode[] = [];

  const visit = (nodes: readonly TocItem[], depth: number): IndexedTocNode[] => {
    const branch: IndexedTocNode[] = [];
    const setSize = nodes.length;
    for (let siblingIndex = 0; siblingIndex < setSize; siblingIndex += 1) {
      const node = nodes[siblingIndex]!;
      const sectionHref = canonicalSectionHref(node.href);
      const rawSectionHref = stripHrefFragment(node.href);
      const index = items.length;
      items.push({
        index,
        label: node.label,
        displayLabel: '',
        href: node.href,
        sectionHref,
        depth,
        level: depth + 1,
        posInSet: siblingIndex + 1,
        setSize,
      });

      const treeNode: IndexedTocNode = {
        index,
        label: node.label,
        displayLabel: '',
        href: node.href,
        sectionHref,
        children: [],
      };
      allTreeNodes.push(treeNode);

      if (sectionHref && !firstRowBySectionHref.has(sectionHref)) {
        firstRowBySectionHref.set(sectionHref, index);
      }
      if (rawSectionHref && !firstRowBySectionHref.has(rawSectionHref)) {
        firstRowBySectionHref.set(rawSectionHref, index);
      }

      const trimmedLabel = node.label.trim();
      if (trimmedLabel) {
        const trimmedHref = node.href.trim();
        registerLabel(trimmedHref, trimmedLabel);
        registerLabel(canonicalLookupKey(trimmedHref), trimmedLabel);
        registerLabel(rawSectionHref, trimmedLabel);
        registerLabel(sectionHref, trimmedLabel);
      }

      if (node.children.length > 0) {
        treeNode.children = visit(node.children, depth + 1);
      }
      branch.push(treeNode);
    }
    return branch;
  };

  const tree = visit(toc, 0);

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
      displayLabel = sectionLabelForHref(labels, item.href, spineIndex);
    }
    item.displayLabel = displayLabel;
    allTreeNodes[i]!.displayLabel = displayLabel;
  }

  return { items, tree, labels, firstRowBySectionHref };
}

export function sectionLabelForHref(
  labels: ReadonlyMap<string, string>,
  href: string,
  spineIndex: number,
): string {
  const trimmed = href.trim();
  if (trimmed) {
    const direct = labels.get(trimmed) ?? labels.get(canonicalLookupKey(trimmed));
    if (direct) return direct;
    const rawSection = stripHrefFragment(trimmed);
    if (rawSection) {
      const byRawSection = labels.get(rawSection);
      if (byRawSection) return byRawSection;
      const canonicalSection = canonicalSectionHref(rawSection);
      if (canonicalSection) {
        const byCanonicalSection = labels.get(canonicalSection);
        if (byCanonicalSection) return byCanonicalSection;
      }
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

  if (focusedIndex < window.startIndex) push(focusedIndex);
  const start = Math.max(0, window.startIndex);
  const end = Math.min(count, window.endIndex);
  for (let index = start; index < end; index += 1) {
    push(index);
  }
  if (focusedIndex >= window.endIndex) push(focusedIndex);

  return indices;
}
