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
  depth: number;
}

export interface IndexedToc {
  items: FlatTocItem[];
  labels: Map<string, string>;
  firstRowBySectionHref: Map<string, number>;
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
  precomputed?: { rawSectionHref: string; sectionHref: string },
): Generator<string> {
  const trimmed = href.trim();
  if (!trimmed) return;
  yield trimmed;
  const rawSectionHref = precomputed?.rawSectionHref ?? stripHrefFragment(trimmed);
  const sectionHref = precomputed?.sectionHref ?? canonicalizeEpubPath(rawSectionHref);
  const canonicalKey = canonicalLookupKey(trimmed, sectionHref);
  if (canonicalKey) yield canonicalKey;
  if (rawSectionHref) yield rawSectionHref;
  if (sectionHref) yield sectionHref;
}

export function indexToc(toc: readonly TocItem[]): IndexedToc {
  const items: FlatTocItem[] = [];
  const labels = new Map<string, string>();
  const firstRowBySectionHref = new Map<string, number>();

  const visit = (nodes: readonly TocItem[], depth: number) => {
    for (const node of nodes) {
      const rawSectionHref = stripHrefFragment(node.href);
      const sectionHref = canonicalizeEpubPath(rawSectionHref);
      const index = items.length;
      items.push({
        index,
        label: node.label,
        href: node.href,
        sectionHref,
        depth,
      });

      if (sectionHref && !firstRowBySectionHref.has(sectionHref)) {
        firstRowBySectionHref.set(sectionHref, index);
      }
      if (rawSectionHref && !firstRowBySectionHref.has(rawSectionHref)) {
        firstRowBySectionHref.set(rawSectionHref, index);
      }

      if (node.label.trim()) {
        for (const key of labelLookupKeys(node.href, { rawSectionHref, sectionHref })) {
          if (!labels.has(key)) labels.set(key, node.label);
        }
      }

      if (node.children.length > 0) {
        visit(node.children, depth + 1);
      }
    }
  };

  visit(toc, 0);
  return { items, labels, firstRowBySectionHref };
}

export function sectionLabelForHref(
  labels: ReadonlyMap<string, string>,
  href: string,
  spineIndex: number,
  fallbackLabel: (spineIndex: number) => string = (index) => `Section ${index + 1}`,
): string {
  for (const key of labelLookupKeys(href)) {
    const label = labels.get(key);
    if (label) return label;
  }
  return fallbackLabel(spineIndex);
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
