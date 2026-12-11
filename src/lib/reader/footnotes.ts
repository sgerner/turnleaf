import { canonicalSectionHref, directorySegments, normalizeEpubPath, splitEpubHref } from './toc';

export const EPUB_OPS_NS = 'http://www.idpf.org/2007/ops';

const FOOTNOTE_REF_EPUB_TYPES = new Set(['noteref']);
const FOOTNOTE_REF_ROLES = new Set(['doc-noteref']);
const FOOTNOTE_TARGET_EPUB_TYPES = new Set(['footnote', 'endnote', 'rearnote']);
const FOOTNOTE_TARGET_ROLES = new Set(['doc-footnote', 'doc-endnote']);
const FOOTNOTE_BACKLINK_EPUB_TYPES = new Set(['backlink']);
const FOOTNOTE_BACKLINK_ROLES = new Set(['doc-backlink']);
const FOOTNOTE_CONTAINER_EPUB_TYPES = new Set(['footnotes', 'endnotes', 'rearnotes']);
const FOOTNOTE_CONTAINER_ROLES = new Set(['doc-endnotes']);
const SINGLE_NOTE_TAGS = new Set(['aside', 'li', 'p', 'dd']);
const DISALLOWED_POPOVER_TAGS = new Set([
  'base',
  'embed',
  'form',
  'iframe',
  'link',
  'meta',
  'object',
  'script',
  'style',
  'title',
]);

export interface FootnoteAnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface ReaderFootnotePopover {
  id: number;
  html: string;
  label: string;
  anchor: FootnoteAnchorRect;
  jump: () => void;
}

export interface FootnoteViewportBounds {
  width: number;
  height: number;
  insetTop: number;
  insetRight: number;
  insetBottom: number;
  insetLeft: number;
}

export interface FootnotePopoverLayout {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  placement: 'below' | 'above';
  caretLeft: number;
}

export interface StripBacklinksOptions {
  sourceLinkId?: string | undefined;
  sourceSectionHref?: string | undefined;
  targetSectionHref?: string | undefined;
}

const POPOVER_EDGE_MARGIN_PX = 12;
const POPOVER_TOP_MARGIN_PX = 8;
const POPOVER_ANCHOR_GAP_PX = 10;
const POPOVER_MAX_WIDTH_PX = 360;
const POPOVER_MIN_WIDTH_PX = 180;
const POPOVER_MAX_HEIGHT_PX = 260;
const POPOVER_MIN_HEIGHT_PX = 110;
const POPOVER_ESTIMATED_HEIGHT_PX = 176;
const POPOVER_CARET_EDGE_INSET_PX = 18;

function readAttributeTokens(element: Element, name: string, namespaceUri?: string): string[] {
  const values: string[] = [];
  if (namespaceUri && typeof element.getAttributeNS === 'function') {
    const nsValue = element.getAttributeNS(namespaceUri, name);
    if (nsValue) values.push(nsValue);
  }
  const directValue = element.getAttribute(namespaceUri ? `epub:${name}` : name);
  if (directValue) values.push(directValue);
  if (values.length === 0) return [];
  const tokens: string[] = [];
  for (const raw of values) {
    for (const part of raw.trim().toLowerCase().split(/\s+/)) {
      if (part) tokens.push(part);
    }
  }
  return tokens;
}

function hasAnyToken(tokens: string[], expected: ReadonlySet<string>): boolean {
  for (const token of tokens) {
    if (expected.has(token)) return true;
  }
  return false;
}

export function isFootnoteRefElement(element: Element): boolean {
  const epubTypes = readAttributeTokens(element, 'type', EPUB_OPS_NS);
  if (hasAnyToken(epubTypes, FOOTNOTE_REF_EPUB_TYPES)) return true;
  const roles = readAttributeTokens(element, 'role');
  return hasAnyToken(roles, FOOTNOTE_REF_ROLES);
}

export function isFootnoteTargetElement(element: Element): boolean {
  const epubTypes = readAttributeTokens(element, 'type', EPUB_OPS_NS);
  if (hasAnyToken(epubTypes, FOOTNOTE_TARGET_EPUB_TYPES)) return true;
  const roles = readAttributeTokens(element, 'role');
  return hasAnyToken(roles, FOOTNOTE_TARGET_ROLES);
}

function isPluralFootnoteContainer(element: Element): boolean {
  const epubTypes = readAttributeTokens(element, 'type', EPUB_OPS_NS);
  if (hasAnyToken(epubTypes, FOOTNOTE_CONTAINER_EPUB_TYPES)) return true;
  const roles = readAttributeTokens(element, 'role');
  return hasAnyToken(roles, FOOTNOTE_CONTAINER_ROLES);
}

function hasMeaningfulNoteContent(element: Element): boolean {
  if ((element.textContent ?? '').trim().length > 0) return true;
  return Boolean(element.querySelector('img, svg'));
}

export function resolveFootnoteTargetElement(
  fragmentElement: Element,
  refHasSemantic: boolean,
): Element | null {
  const fragmentTag = (fragmentElement.localName || fragmentElement.tagName).toLowerCase();
  if (fragmentTag === 'body' || fragmentTag === 'html') return null;

  const fragmentHasSemantic = isFootnoteTargetElement(fragmentElement);
  const fragmentHasContent = hasMeaningfulNoteContent(fragmentElement);

  if (fragmentHasContent) {
    if (refHasSemantic || fragmentHasSemantic) {
      return fragmentElement;
    }
    const parent = fragmentElement.parentElement;
    if (
      parent &&
      isFootnoteTargetElement(parent) &&
      !isPluralFootnoteContainer(parent) &&
      (parent.localName || parent.tagName).toLowerCase() !== 'body'
    ) {
      return parent;
    }
    return null;
  }

  // Empty anchor target (e.g. <p><a id="fn1"></a>Note text.</p>)
  const parent = fragmentElement.parentElement;
  if (!parent) return null;
  const parentTag = (parent.localName || parent.tagName).toLowerCase();
  if (parentTag === 'body' || parentTag === 'html' || isPluralFootnoteContainer(parent)) {
    return null;
  }
  const parentHasSemantic = isFootnoteTargetElement(parent);
  if (!refHasSemantic && !fragmentHasSemantic && !parentHasSemantic) {
    return null;
  }
  if ((parentHasSemantic || SINGLE_NOTE_TAGS.has(parentTag)) && hasMeaningfulNoteContent(parent)) {
    return parent;
  }
  return null;
}

export function extractFootnoteLabel(link: Element): string {
  const raw = (link.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const stripped = raw.replace(/^[[\]()†*]+|[[\]()]+$/g, '').trim();
  const candidate = stripped || raw;
  return candidate.length <= 16 ? candidate : '';
}

function isBacklinkHrefTargetingSource(href: string, options: StripBacklinksOptions): boolean {
  const sourceLinkId = options.sourceLinkId?.trim();
  if (!sourceLinkId) return false;
  const trimmed = href.trim();
  if (!trimmed) return false;
  const { path, fragment } = splitEpubHref(trimmed);
  if (!fragment) return false;
  let decodedFragment = fragment.slice(1);
  try {
    decodedFragment = decodeURIComponent(decodedFragment);
  } catch {
    // Keep raw fragment if malformed percent-encoding.
  }
  if (decodedFragment !== sourceLinkId && fragment.slice(1) !== sourceLinkId) {
    return false;
  }
  if (!path) {
    if (!options.sourceSectionHref || !options.targetSectionHref) return true;
    return (
      canonicalSectionHref(options.sourceSectionHref) ===
      canonicalSectionHref(options.targetSectionHref)
    );
  }
  if (!options.sourceSectionHref) return false;
  const canonicalSource = canonicalSectionHref(options.sourceSectionHref);
  const targetDir = options.targetSectionHref ? directorySegments(options.targetSectionHref) : [];
  const normalizedPath = normalizeEpubPath(path, targetDir);
  if (!normalizedPath) return false;
  return (
    canonicalSectionHref(normalizedPath) === canonicalSource ||
    canonicalSource.endsWith(`/${canonicalSectionHref(normalizedPath)}`)
  );
}

function isBacklinkElement(anchor: Element, options: StripBacklinksOptions): boolean {
  const epubTypes = readAttributeTokens(anchor, 'type', EPUB_OPS_NS);
  if (hasAnyToken(epubTypes, FOOTNOTE_BACKLINK_EPUB_TYPES)) return true;
  const roles = readAttributeTokens(anchor, 'role');
  if (hasAnyToken(roles, FOOTNOTE_BACKLINK_ROLES)) return true;
  const href = anchor.getAttribute('href') ?? '';
  return isBacklinkHrefTargetingSource(href, options);
}

function pruneEmptyAncestorWrappers(start: Element | null, boundary: Element): void {
  let current = start;
  while (current && current !== boundary) {
    const text = (current.textContent ?? '').replace(/[\s\u00a0[\]()↩↵↑]+/g, '');
    if (text.length > 0 || current.querySelector('img, svg')) break;
    const parent = current.parentElement;
    current.remove();
    current = parent;
  }
}

export function stripFootnoteBacklinks(root: Element, options: StripBacklinksOptions): void {
  const anchors = [...root.querySelectorAll('a')];
  for (const anchor of anchors) {
    if (!anchor.isConnected) continue;
    if (!isBacklinkElement(anchor, options)) continue;
    const parent = anchor.parentElement;
    anchor.remove();
    pruneEmptyAncestorWrappers(parent, root);
  }
}

export function cloneFootnoteTargetIntoBody(targetElement: Element, targetDoc: Document): void {
  const tag = (targetElement.localName || targetElement.tagName).toLowerCase();
  const unwrapContainer =
    tag === 'li' || tag === 'aside' || tag === 'section' || tag === 'div' || tag === 'dd';
  if (unwrapContainer) {
    for (const child of [...targetElement.childNodes]) {
      targetDoc.body.appendChild(targetDoc.importNode(child, true));
    }
    return;
  }
  targetDoc.body.appendChild(targetDoc.importNode(targetElement, true));
}

export function finalizeFootnoteFragment(
  root: HTMLElement,
  isSafeReference: (value: string, kind: 'link' | 'resource' | 'media') => boolean,
): { html: string; text: string } | null {
  for (const element of [...root.querySelectorAll('*')]) {
    if (!element.isConnected) continue;
    const tag = (element.localName || element.tagName).toLowerCase();
    if (DISALLOWED_POPOVER_TAGS.has(tag)) {
      element.remove();
      continue;
    }
    element.removeAttribute('id');
    if (tag === 'a' || tag === 'area') {
      const span = root.ownerDocument.createElement('span');
      span.className = 'reader-footnote-inline-ref';
      while (element.firstChild) {
        span.appendChild(element.firstChild);
      }
      element.replaceWith(span);
      continue;
    }
    if (tag === 'img') {
      const src = (element.getAttribute('src') ?? '').trim();
      const lower = src.toLowerCase();
      const isResolvedHostSafe =
        (lower.startsWith('blob:') || lower.startsWith('data:')) &&
        isSafeReference(src, 'resource');
      if (!isResolvedHostSafe) {
        element.remove();
      }
    }
  }

  const text = (root.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (!text && !root.querySelector('img, svg')) {
    return null;
  }
  return {
    html: root.innerHTML.trim(),
    text,
  };
}

export function computeFootnotePopoverLayout(
  anchor: FootnoteAnchorRect,
  bounds: FootnoteViewportBounds,
  measuredHeight?: number,
): FootnotePopoverLayout {
  const safeLeft = Math.max(POPOVER_EDGE_MARGIN_PX, bounds.insetLeft);
  const safeRight = Math.max(POPOVER_EDGE_MARGIN_PX, bounds.insetRight);
  const safeTop = Math.max(POPOVER_TOP_MARGIN_PX, bounds.insetTop);
  const safeBottom = Math.max(POPOVER_EDGE_MARGIN_PX, bounds.insetBottom);

  const availableWidth = Math.max(POPOVER_MIN_WIDTH_PX, bounds.width - safeLeft - safeRight);
  const width = Math.min(POPOVER_MAX_WIDTH_PX, availableWidth);

  const anchorCenterX = anchor.left + anchor.width / 2;
  const maxLeft = Math.max(safeLeft, bounds.width - safeRight - width);
  const left = Math.round(Math.min(maxLeft, Math.max(safeLeft, anchorCenterX - width / 2)));
  const caretLeft = Math.round(
    Math.min(
      Math.max(POPOVER_CARET_EDGE_INSET_PX, anchorCenterX - left),
      Math.max(POPOVER_CARET_EDGE_INSET_PX, width - POPOVER_CARET_EDGE_INSET_PX),
    ),
  );

  const spaceBelow = bounds.height - safeBottom - (anchor.bottom + POPOVER_ANCHOR_GAP_PX);
  const spaceAbove = anchor.top - POPOVER_ANCHOR_GAP_PX - safeTop;
  const targetHeight =
    measuredHeight !== undefined && measuredHeight > 0
      ? Math.min(measuredHeight, POPOVER_MAX_HEIGHT_PX)
      : POPOVER_ESTIMATED_HEIGHT_PX;

  const placement: 'below' | 'above' =
    spaceBelow >= targetHeight || spaceBelow >= spaceAbove ? 'below' : 'above';

  if (placement === 'below') {
    const availableBelow = Math.max(0, Math.floor(spaceBelow));
    const maxHeight = Math.min(
      POPOVER_MAX_HEIGHT_PX,
      Math.max(POPOVER_MIN_HEIGHT_PX, availableBelow),
    );
    const effectiveHeight = Math.min(targetHeight, maxHeight);
    const maxTop = Math.max(safeTop, bounds.height - safeBottom - effectiveHeight);
    const top = Math.round(
      Math.min(maxTop, Math.max(safeTop, anchor.bottom + POPOVER_ANCHOR_GAP_PX)),
    );
    return { left, top, width: Math.round(width), maxHeight, placement, caretLeft };
  }

  const availableAbove = Math.max(0, Math.floor(spaceAbove));
  const maxHeight = Math.min(
    POPOVER_MAX_HEIGHT_PX,
    Math.max(POPOVER_MIN_HEIGHT_PX, availableAbove),
  );
  const effectiveHeight = Math.min(targetHeight, maxHeight);
  const top = Math.round(Math.max(safeTop, anchor.top - POPOVER_ANCHOR_GAP_PX - effectiveHeight));
  return { left, top, width: Math.round(width), maxHeight, placement, caretLeft };
}
